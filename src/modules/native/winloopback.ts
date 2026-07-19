import { createRequire } from "node:module";
import path from "node:path";

import { app, type WebFrameMain } from "electron";
import pc from "picocolors";

// GoofCord's Windows per-process audio loopback bridge.
//
// Wraps the native `winloopback` addon (WASAPI process loopback). It captures
// audio for a target process *tree* in one of two modes:
//   - "exclude": everything the machine plays EXCEPT GoofCord itself. This is the
//     fix for the bug where viewers heard GoofCord's own notifications/voice.
//   - "include": only the chosen application's audio.
// Captured PCM (48kHz / stereo / float32) is streamed to the Discord renderer
// frame, which turns it into a MediaStreamTrack and swaps it into the share.

export interface WinAudioSession {
	processId: number;
	displayName: string;
}

type NativeModule = {
	enumerateSessions: () => WinAudioSession[];
	start: (
		opts: { mode: "exclude" | "include"; pid: number },
		onData: (buf: Buffer) => void,
		onError: (msg: string) => void,
	) => { sampleRate: number; channels: number };
	stop: () => void;
};

const require = createRequire(import.meta.url);

function candidatePaths(): string[] {
	// Packaged: extraResources copies the .node to resources/winloopback/.
	// Dev: it sits in the repo under native/winloopback/build/Release/.
	const appPath = app.getAppPath();
	return [
		path.join(process.resourcesPath, "winloopback", "winloopback.node"),
		path.join(appPath, "native", "winloopback", "build", "Release", "winloopback.node"),
		path.join(appPath, "..", "native", "winloopback", "build", "Release", "winloopback.node"),
	];
}

let native: NativeModule | undefined;
export let hasWinLoopback = false;

function loadNative(): NativeModule | undefined {
	if (native) return native;
	if (process.platform !== "win32" || process.argv.includes("--no-winloopback")) return undefined;

	for (const p of candidatePaths()) {
		try {
			native = require(p) as NativeModule;
			hasWinLoopback = true;
			console.log(pc.cyan("[Screenshare]"), "Loaded winloopback native addon from", pc.dim(p));
			return native;
		} catch {
			/* try next */
		}
	}
	console.warn(pc.yellow("[Screenshare]"), "winloopback native addon not found; Windows per-app audio disabled.");
	return undefined;
}

/** Initialize early so hasWinLoopback is known before the picker opens. */
export function initWinLoopback(): void {
	loadNative();
}

/** List processes that currently have an audio session (for "share this app" mode). */
export function winLoopbackList(): WinAudioSession[] {
	const mod = loadNative();
	if (!mod) return [];
	try {
		const ownPid = process.pid;
		return mod.enumerateSessions().filter((s) => s.processId !== ownPid);
	} catch (e) {
		console.error(pc.red("[Screenshare] winLoopbackList failed:"), e);
		return [];
	}
}

let capturing = false;

/**
 * Start capturing and stream PCM to the given renderer frame.
 * @param mode "system" -> exclude GoofCord's own audio, "app" -> only targetPids
 * @param targetPids app PIDs to include (first one is used; see README on multi-app)
 * @param frame the Discord renderer WebFrameMain that requested the share
 */
export function startWinLoopback(mode: "system" | "app", targetPids: number[], frame: WebFrameMain): boolean {
	const mod = loadNative();
	if (!mod) return false;
	if (capturing) stopWinLoopback(frame);

	const nativeMode: "exclude" | "include" = mode === "system" ? "exclude" : "include";
	// exclude mode targets GoofCord's own process tree; include targets the app.
	const pid = mode === "system" ? process.pid : targetPids[0];

	if (mode === "app" && !pid) {
		console.warn(pc.yellow("[Screenshare]"), "App audio mode selected but no PID chosen; skipping audio.");
		return false;
	}

	console.log(
		pc.cyan("[Screenshare]"),
		`Starting winloopback: mode=${nativeMode} pid=${pid}${mode === "app" ? ` (app "${targetPids.join(",")}")` : " (GoofCord's own tree, excluded)"}`,
	);

	const send = (channel: string, ...args: unknown[]) => {
		try {
			frame.send(channel, ...args);
		} catch {
			/* frame gone; capture will be stopped on STREAM_CLOSE */
		}
	};

	try {
		const format = mod.start(
			{ mode: nativeMode, pid },
			(buf) => send("winLoopback:data", buf),
			(msg) => {
				console.error(pc.red("[Screenshare] winloopback capture error:"), msg);
				send("winLoopback:stop");
			},
		);
		capturing = true;
		send("winLoopback:start", { sampleRate: format.sampleRate, channels: format.channels, mode: nativeMode });
		console.log(pc.cyan("[Screenshare]"), `winloopback capturing at ${format.sampleRate}Hz x${format.channels}`);
		return true;
	} catch (e) {
		console.error(pc.red("[Screenshare] Failed to start winloopback:"), e);
		capturing = false;
		return false;
	}
}

export function stopWinLoopback(frame?: WebFrameMain): void {
	const mod = native;
	if (!mod || !capturing) return;
	capturing = false;
	try {
		mod.stop();
	} catch (e) {
		console.error(pc.red("[Screenshare] Failed to stop winloopback:"), e);
	}
	if (frame) {
		try {
			frame.send("winLoopback:stop");
		} catch {
			/* ignore */
		}
	}
	console.log(pc.cyan("[Screenshare]"), "winloopback stopped.");
}

app.on("before-quit", () => stopWinLoopback());

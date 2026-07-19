import path from "node:path";

import { hasPipewirePulse, patchcordList, patchcordStartApp, patchcordStartSystem } from "@root/src/modules/native/patchcord.ts";
import { hasWinLoopback, initWinLoopback, startWinLoopback, stopWinLoopback, winLoopbackList } from "@root/src/modules/native/winloopback.ts";
import { BrowserWindow, desktopCapturer, ipcMain, session } from "electron";
import type { ShareableNode } from "patchcord";

import { dirname, isWayland, relToAbs } from "../../utils.ts";
import html from "./renderer/screenshare.html";

const isWindows = process.platform === "win32";

interface ActiveRequest {
	callback: (res: any) => void;
	window: BrowserWindow;
	frame: any;
	initialPromise?: Promise<any>;
}

const activeRequests = new Map<number, ActiveRequest>();

async function fetchScreenshareData(isRefresh = false) {
	// If it's a manual refresh AND we are on Wayland, skip fetching video sources to prevent re-triggering the OS portal.
	const skipSources = isRefresh && isWayland;

	const [rawSources, audioNodes] = await Promise.all([skipSources ? null : desktopCapturer.getSources({ types: ["screen", "window"], thumbnailSize: { width: 320, height: 180 } }), process.platform === "linux" ? patchcordList().catch(() => [] as ShareableNode[]) : []]);

	// Windows: list processes with an active audio session for "share only this app" mode.
	const winAudioSessions = isWindows ? winLoopbackList() : [];

	return {
		sources:
			rawSources?.map((s) => ({
				id: s.id,
				name: s.name || "unknown",
				thumbnail: s.thumbnail.toDataURL(),
			})) ?? null,
		audioNodes,
		isPatchcord: hasPipewirePulse,
		winAudioSessions,
		isWinLoopback: isWindows && hasWinLoopback,
	};
}

export function registerScreenshareHandler() {
	if (isWindows) initWinLoopback();

	ipcMain.removeHandler("refreshScreenshareSources");
	ipcMain.removeHandler("selectScreenshareSource");
	ipcMain.removeHandler("showScreenshareWindow");
	ipcMain.removeHandler("winLoopback:stopCapture");

	// Renderer calls this when the stream closes so we tear down the WASAPI capture.
	ipcMain.handle("winLoopback:stopCapture", () => {
		stopWinLoopback();
	});

	ipcMain.handle("refreshScreenshareSources", async (event) => {
		const req = activeRequests.get(event.sender.id);

		if (req?.initialPromise) {
			const res = await req.initialPromise;
			req.initialPromise = undefined;
			return res;
		}

		return fetchScreenshareData(true);
	});

	ipcMain.handle("selectScreenshareSource", async (event, id, name, audioConfig, contentHint, resolution, framerate) => {
		const req = activeRequests.get(event.sender.id);
		if (!req) return;

		activeRequests.delete(event.sender.id);
		const { callback, window, frame } = req;

		if (!id) {
			try { callback({}); } catch { /* Ignore missing video error */ }
			if (!window.isDestroyed()) window.close();
			return;
		}

		if (frame) {
			frame.executeJavaScript(`window.screenshareSettings = ${JSON.stringify({ resolution, framerate, contentHint })};`).catch(() => {});
		}

		const result: any = { video: { id, name, width: 9999, height: 9999 } };

		// desktopCapturer ids look like "screen:0:0" or "window:1234:0"
		const sourceType = id.split(":")[0];
		const isWindowSource = sourceType === "window";
		console.log(`[Screenshare] Selected source id="${id}" type="${sourceType}" name="${name}" audioMode="${audioConfig.mode}"`);

		if (audioConfig.mode !== "none") {
			if (hasPipewirePulse && process.platform === "linux") {
				try {
					await (audioConfig.mode === "system" ? patchcordStartSystem : patchcordStartApp)(audioConfig.pids);
				} catch (err) {
					console.error("[Screenshare] Failed to start patchcord node:", err);
				}
			} else if (isWindows && hasWinLoopback) {
				// Windows per-process WASAPI loopback. "system" excludes GoofCord's own
				// process tree (so notifications/incoming voice never leak to viewers);
				// "app" captures only the chosen application. The PCM is streamed to the
				// renderer frame and injected as an audio track there, so we deliberately
				// leave result.audio unset (Chromium's "loopback" is the whole system mix
				// and is exactly the bug we are removing).
				const started = startWinLoopback(audioConfig.mode === "app" ? "app" : "system", audioConfig.pids ?? [], frame);
				if (!started) console.warn("[Screenshare] winloopback did not start; sharing without audio.");
			} else {
				// Fallback for macOS, or Windows without the native addon built: Chromium's
				// system-wide loopback. This still leaks GoofCord's own audio - build the
				// winloopback addon to get the real per-process fix.
				result.audio = "loopback";
				console.log("[Screenshare] Attaching Chromium system loopback (no per-process capture available on this platform/build).");
			}
		}

		console.log("[Screenshare] Returning to getDisplayMedia:", { video: result.video, audio: result.audio ?? "<none>" });

		callback(result);
		if (!window.isDestroyed()) window.close();
	});

	ipcMain.handle("showScreenshareWindow", (event) => {
		const req = activeRequests.get(event.sender.id);
		if (req && !req.window.isDestroyed()) {
			req.window.show();
			req.window.focus();
		}
	});

	session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
		const capturerWindow = new BrowserWindow({
			width: 800,
			height: 800,
			minWidth: 600,
			minHeight: 500,
			resizable: true,
			frame: true,
			autoHideMenuBar: true,
			backgroundColor: "#27292e",
			show: false,
			webPreferences: {
				sandbox: true,
				preload: path.join(dirname(), "windows/screenshare/preload/preload.js"),
			},
		});

		const wcId = capturerWindow.webContents.id;

		const initialPromise = fetchScreenshareData(false);
		initialPromise.catch(() => {
			// Close and clean up if getSources errors
			if (!capturerWindow.isDestroyed()) capturerWindow.close();
		});

		activeRequests.set(wcId, { callback, window: capturerWindow, frame: request.frame, initialPromise });

		capturerWindow.once("closed", () => {
			if (activeRequests.has(wcId)) {
				activeRequests.delete(wcId);
				try { callback({}); } catch { /* Ignore missing video error */ }
			}
		});

		capturerWindow.center();
		void capturerWindow.loadFile(relToAbs(html.index));
	});
}

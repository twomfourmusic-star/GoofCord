interface LoopbackFormat {
	sampleRate: number;
	channels: number;
	mode: string;
}

// Turns the PCM stream coming from the native Windows loopback capture (48kHz,
// interleaved float32) into a live MediaStreamTrack we can add to the share.
// Uses a ScriptProcessorNode fed by a bounded ring buffer (no AudioWorklet module
// URL, which Discord's CSP would block).
class WinLoopbackSink {
	private ctx: AudioContext;
	private node: ScriptProcessorNode;
	private dest: MediaStreamAudioDestinationNode;
	private silentGain: GainNode;
	private ring: Float32Array;
	private readPos = 0;
	private writePos = 0;
	private filled = 0;
	private readonly channels: number;
	private readonly capacity: number;
	private destroyed = false;

	// --- diagnostics (surfaced via the [SS-DIAG] periodic log) ---
	private packetsIn = 0;
	private samplesIn = 0;
	private framesRendered = 0;
	private underflows = 0;
	private peakIn = 0;
	private diagTimer: ReturnType<typeof setInterval> | undefined;
	private nudgeTimer: ReturnType<typeof setInterval> | undefined;
	private gestureHandler: (() => void) | undefined;

	constructor(format: LoopbackFormat) {
		this.channels = format.channels || 2;
		this.ctx = new AudioContext({ sampleRate: format.sampleRate || 48000 });
		// Bound buffered audio to ~0.5s so A/V latency can't grow unbounded.
		this.capacity = Math.floor((this.ctx.sampleRate / 2) * this.channels);
		this.ring = new Float32Array(this.capacity);

		this.dest = this.ctx.createMediaStreamDestination();
		this.node = this.ctx.createScriptProcessor(4096, 0, this.channels);
		this.node.onaudioprocess = (e) => this.render(e.outputBuffer);
		this.node.connect(this.dest);

		// Belt-and-suspenders: also drive the node through a MUTED gain into the
		// hardware output. gain=0 means the streamer hears nothing locally, but it
		// gives the graph a hardware-clocked sink so rendering keeps running even if
		// the MediaStreamDestination alone wouldn't keep a just-resumed context pulling.
		this.silentGain = this.ctx.createGain();
		this.silentGain.gain.value = 0;
		this.node.connect(this.silentGain);
		this.silentGain.connect(this.ctx.destination);

		// The sink is created from a winLoopback:start IPC callback, NOT a user
		// gesture, so Chromium's autoplay policy can leave the AudioContext
		// "suspended" -> onaudioprocess never fires -> the injected track is live but
		// silent. Resume aggressively: immediately, on state change, on a short nudge
		// timer, and on the next user interaction in this window.
		this.ctx.onstatechange = () => {
			console.log(`[SS-DIAG] AudioContext state -> ${this.ctx.state}`);
			this.ensureRunning();
		};
		this.ensureRunning();

		this.gestureHandler = () => this.ensureRunning();
		window.addEventListener("pointerdown", this.gestureHandler, true);
		window.addEventListener("keydown", this.gestureHandler, true);

		let nudges = 0;
		this.nudgeTimer = setInterval(() => {
			this.ensureRunning();
			if (++nudges >= 20 || this.ctx.state === "running") {
				if (this.nudgeTimer) clearInterval(this.nudgeTimer);
				this.nudgeTimer = undefined;
			}
		}, 250);

		this.diagTimer = setInterval(() => this.logDiag(), 3000);

		console.log(`[SS-DIAG] WinLoopbackSink created (${this.ctx.sampleRate}Hz x${this.channels}, mode=${format.mode}), ctx.state=${this.ctx.state}`);
	}

	private ensureRunning() {
		if (this.destroyed) return;
		if (this.ctx.state !== "running") void this.ctx.resume().catch(() => {});
	}

	/** Public nudge — call from a user-gesture context (e.g. when the share starts). */
	kick() {
		this.ensureRunning();
	}

	private logDiag() {
		const t = this.track;
		console.log(
			`[SS-DIAG] ctx=${this.ctx.state} packetsIn=${this.packetsIn} samplesIn=${this.samplesIn} ` +
				`peakIn=${this.peakIn.toFixed(3)} framesRendered=${this.framesRendered} underflowCbs=${this.underflows} ` +
				`filled=${this.filled} track=${t ? t.readyState : "none"} muted=${t?.muted} enabled=${t?.enabled}`,
		);
	}

	get track(): MediaStreamTrack | undefined {
		return this.dest.stream.getAudioTracks()[0];
	}

	push(chunk: Uint8Array | Float32Array) {
		if (this.destroyed) return;
		const f32 = chunk instanceof Float32Array ? chunk : new Float32Array(chunk.buffer, chunk.byteOffset, Math.floor(chunk.byteLength / 4));
		this.packetsIn++;
		this.samplesIn += f32.length;
		for (let i = 0; i < f32.length; i++) {
			const a = Math.abs(f32[i]);
			if (a > this.peakIn) this.peakIn = a;
			if (this.filled >= this.capacity) {
				// Overflow: drop the oldest whole frame to keep latency bounded and
				// preserve L/R alignment (dropping single samples would flip channels).
				this.readPos = (this.readPos + this.channels) % this.capacity;
				this.filled -= this.channels;
			}
			this.ring[this.writePos] = f32[i];
			this.writePos = (this.writePos + 1) % this.capacity;
			this.filled++;
		}
		// Data is flowing; make sure the context is (and stays) running.
		this.ensureRunning();
	}

	private render(output: AudioBuffer) {
		const frames = output.length;
		const chans: Float32Array[] = [];
		for (let c = 0; c < output.numberOfChannels; c++) chans.push(output.getChannelData(c));

		this.framesRendered += frames;
		let hadUnderflow = false;

		for (let f = 0; f < frames; f++) {
			for (let c = 0; c < output.numberOfChannels; c++) {
				const src = c < this.channels ? c : 0;
				if (this.filled >= this.channels) {
					chans[c][f] = this.ring[(this.readPos + src) % this.capacity];
				} else {
					chans[c][f] = 0; // underflow -> silence
				}
			}
			if (this.filled >= this.channels) {
				this.readPos = (this.readPos + this.channels) % this.capacity;
				this.filled -= this.channels;
			} else {
				hadUnderflow = true;
			}
		}

		if (hadUnderflow) this.underflows++;
	}

	destroy() {
		if (this.destroyed) return;
		this.destroyed = true;
		if (this.diagTimer) clearInterval(this.diagTimer);
		if (this.nudgeTimer) clearInterval(this.nudgeTimer);
		if (this.gestureHandler) {
			window.removeEventListener("pointerdown", this.gestureHandler, true);
			window.removeEventListener("keydown", this.gestureHandler, true);
		}
		try {
			this.node.disconnect();
			this.node.onaudioprocess = null;
			this.silentGain.disconnect();
		} catch { /* ignore */ }
		try {
			for (const t of this.dest.stream.getAudioTracks()) t.stop();
		} catch { /* ignore */ }
		void this.ctx.close().catch(() => {});
	}
}

export function patchScreenshare() {
	const original = navigator.mediaDevices.getDisplayMedia;

	// --- Windows per-process loopback plumbing ---
	let sink: WinLoopbackSink | null = null;
	let startWaiters: Array<() => void> = [];
	const isWindows = navigator.userAgent.includes("Windows");

	function teardownSink() {
		sink?.destroy();
		sink = null;
	}

	GoofCord.winLoopback?.onStart((format: LoopbackFormat) => {
		console.log("[SS-DIAG] winLoopback:start", format);
		teardownSink();
		sink = new WinLoopbackSink(format);
		for (const w of startWaiters.splice(0)) w();
	});
	GoofCord.winLoopback?.onData((chunk: Uint8Array) => sink?.push(chunk));
	GoofCord.winLoopback?.onStop(() => {
		console.log("[SS-DIAG] winLoopback:stop");
		teardownSink();
	});

	// Resolve once a sink exists, or after a grace period (covers the race where
	// getDisplayMedia resolves a hair before the winLoopback:start IPC). Generous
	// timeout: main sends winLoopback:start *before* it resolves getDisplayMedia, so
	// the sink is essentially always ready well within this window.
	function waitForSink(timeoutMs: number): Promise<WinLoopbackSink | null> {
		if (sink || !isWindows) return Promise.resolve(sink);
		return new Promise((resolve) => {
			const fn = () => {
				clearTimeout(timer);
				resolve(sink);
			};
			const timer = setTimeout(() => {
				const i = startWaiters.indexOf(fn);
				if (i >= 0) startWaiters.splice(i, 1);
				resolve(sink);
			}, timeoutMs);
			startWaiters.push(fn);
		});
	}

	async function getVirtmic() {
		try {
			const devices = await navigator.mediaDevices.enumerateDevices();
			let audioDevice;
			// @ts-expect-error
			if (GoofCord.stopVenmic) {
				audioDevice = devices.find(({ label }) => label === "vencord-screen-share");
			} else {
				audioDevice = devices.find(({ label, kind }) => {
					return kind === "audioinput" && label.includes("GoofCord-Virtual-Mic");
				});
			}
			return audioDevice?.deviceId;
		} catch (error) {
			return null;
		}
	}

	function logAudioTracks(stage: string, s: MediaStream) {
		const tracks = s.getAudioTracks();
		console.log(`[Screenshare] ${stage}: ${tracks.length} audio track(s)`);
		for (const t of tracks) {
			console.log(`[Screenshare] ${stage}: audio track label="${t.label}" id="${t.id}" enabled=${t.enabled}`, t.getSettings());
		}
	}

	navigator.mediaDevices.getDisplayMedia = async function (opts) {
		const stream = await original.call(this, opts);
		console.log("Setting stream's content hint and audio device");

		const videoLabel = stream.getVideoTracks()[0]?.label;
		console.log(`[Screenshare] getDisplayMedia resolved. video track label="${videoLabel}"`);
		logAudioTracks("after getDisplayMedia", stream);

		const settings = window.screenshareSettings;
		settings.width = Math.round(settings.resolution * (screen.width / screen.height));

		const videoTrack = stream.getVideoTracks()[0];
		videoTrack.contentHint = settings.contentHint || "motion";

		const constraints = {
			...videoTrack.getConstraints(),
			frameRate: { min: settings.framerate, ideal: settings.framerate },
			width: { min: 640, ideal: settings.width, max: settings.width },
			height: { min: 480, ideal: settings.resolution, max: settings.resolution },
			advanced: [{ width: settings.width, height: settings.resolution }],
			resizeMode: "none",
		};

		videoTrack
			.applyConstraints(constraints)
			.then(() => {
				console.log("Applied constraints successfully. New constraints: ", videoTrack.getConstraints());
			})
			.catch((e) => console.error("Failed to apply constraints.", e));

		// Default audio sharing
		const audioTrack = stream.getAudioTracks()[0];
		if (audioTrack) audioTrack.contentHint = "music";

		// Patchcord
		const id = await getVirtmic();
		if (id) {
			const audio = await navigator.mediaDevices.getUserMedia({
				audio: {
					deviceId: {
						exact: id,
					},
					autoGainControl: false,
					echoCancellation: false,
					noiseSuppression: false,
					channelCount: 2,
					sampleRate: 48000,
					sampleSize: 16,
				},
			});

			for (const t of stream.getAudioTracks()) {
				t.stop();
				stream.removeTrack(t);
			}

			stream.addTrack(audio.getAudioTracks()[0]);
		}

		// Windows per-process loopback: replace any audio with our filtered capture.
		const loopbackSink = await waitForSink(2000);
		const loopbackTrack = loopbackSink?.track;
		if (loopbackTrack) {
			for (const t of stream.getAudioTracks()) {
				t.stop();
				stream.removeTrack(t);
			}
			loopbackTrack.contentHint = "music";
			stream.addTrack(loopbackTrack);
			// A user gesture just happened (the share was initiated), so this is the
			// best moment to make sure the sink's context is actually running.
			loopbackSink?.kick();
			console.log(`[SS-DIAG] Injected winloopback audio track label="${loopbackTrack.label}" state=${loopbackTrack.readyState}`, loopbackTrack.getSettings());
		} else if (isWindows) {
			console.warn("[SS-DIAG] No winloopback sink at getDisplayMedia time — share will have NO audio. (winLoopback:start never arrived within 2000ms?)");
		}

		logAudioTracks("final stream", stream);

		return stream;
	};

	Common.FluxDispatcher.subscribe("STREAM_CLOSE", ({ streamKey }: { streamKey: string }) => {
		const owner = streamKey.split(":").at(-1);

		if (owner !== Common.UserStore.getCurrentUser().id) {
			return;
		}

		// Tear down Windows loopback capture if it was running.
		teardownSink();
		void GoofCord.winLoopback?.stopCapture();

		// @ts-expect-error
		if (GoofCord.stopVenmic) {
			// @ts-expect-error
			void GoofCord.stopVenmic();
		} else {
			void GoofCord.stopPatchcord();
		}
	});
}

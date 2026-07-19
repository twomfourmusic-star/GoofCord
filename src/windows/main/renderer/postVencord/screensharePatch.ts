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
	private ring: Float32Array;
	private readPos = 0;
	private writePos = 0;
	private filled = 0;
	private readonly channels: number;
	private readonly capacity: number;
	private destroyed = false;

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
		void this.ctx.resume();

		console.log(`[Screenshare] WinLoopbackSink ready (${this.ctx.sampleRate}Hz x${this.channels}, mode=${format.mode})`);
	}

	get track(): MediaStreamTrack | undefined {
		return this.dest.stream.getAudioTracks()[0];
	}

	push(chunk: Uint8Array | Float32Array) {
		if (this.destroyed) return;
		const f32 = chunk instanceof Float32Array ? chunk : new Float32Array(chunk.buffer, chunk.byteOffset, Math.floor(chunk.byteLength / 4));
		for (let i = 0; i < f32.length; i++) {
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
	}

	private render(output: AudioBuffer) {
		const frames = output.length;
		const chans: Float32Array[] = [];
		for (let c = 0; c < output.numberOfChannels; c++) chans.push(output.getChannelData(c));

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
			}
		}
	}

	destroy() {
		if (this.destroyed) return;
		this.destroyed = true;
		try {
			this.node.disconnect();
			this.node.onaudioprocess = null;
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
		console.log("[Screenshare] winLoopback:start", format);
		teardownSink();
		sink = new WinLoopbackSink(format);
		for (const w of startWaiters.splice(0)) w();
	});
	GoofCord.winLoopback?.onData((chunk: Uint8Array) => sink?.push(chunk));
	GoofCord.winLoopback?.onStop(() => {
		console.log("[Screenshare] winLoopback:stop");
		teardownSink();
	});

	// Resolve once a sink exists, or after a short grace period (covers the race
	// where getDisplayMedia resolves a hair before the winLoopback:start IPC).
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
		const loopbackSink = await waitForSink(400);
		const loopbackTrack = loopbackSink?.track;
		if (loopbackTrack) {
			for (const t of stream.getAudioTracks()) {
				t.stop();
				stream.removeTrack(t);
			}
			loopbackTrack.contentHint = "music";
			stream.addTrack(loopbackTrack);
			console.log(`[Screenshare] Injected winloopback audio track label="${loopbackTrack.label}"`, loopbackTrack.getSettings());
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

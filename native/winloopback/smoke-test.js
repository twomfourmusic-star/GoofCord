"use strict";

// Standalone sanity check for the native addon (run with plain Node, not Electron):
//   cd native/winloopback && npm install && node smoke-test.js
//
// It prints active audio sessions, then captures ~3s of "everything except this
// Node process" and reports how much non-silent audio arrived. Play something
// (a browser video) while it runs and you should see a non-zero peak.

const winloopback = require("./index.js");

console.log("Active audio sessions:");
for (const s of winloopback.enumerateSessions()) {
  console.log(`  pid=${s.processId}  ${s.displayName}`);
}

let frames = 0;
let peak = 0;

const fmt = winloopback.start(
  { mode: "exclude", pid: process.pid },
  (buf) => {
    // buf is a Buffer backed by Float32 interleaved stereo samples.
    const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    frames += f32.length / 2;
    for (let i = 0; i < f32.length; i++) {
      const a = Math.abs(f32[i]);
      if (a > peak) peak = a;
    }
  },
  (err) => console.error("capture error:", err),
);

console.log(`\nCapturing for 3s at ${fmt.sampleRate}Hz x${fmt.channels}. Play some audio...`);

setTimeout(() => {
  winloopback.stop();
  console.log(`\nDone. frames=${frames}  peak=${peak.toFixed(4)}`);
  console.log(peak > 0.0001 ? "OK: received real audio." : "No audio detected (was anything playing?).");
  process.exit(0);
}, 3000);

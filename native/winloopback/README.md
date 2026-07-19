# winloopback

Native Windows addon that captures **per-process** system audio using WASAPI
process loopback (`ActivateAudioInterfaceAsync` with
`AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK`). Requires **Windows 10 build
20348+ or Windows 11**.

GoofCord uses it to fix screen-share audio leaking its own sounds:

- **exclude** mode — capture everything the machine plays **except GoofCord's own
  process tree**. Viewers hear the shared movie/app, never GoofCord's
  notifications or incoming voice. (Default "Everything except GoofCord".)
- **include** mode — capture **only** a chosen application's process tree.
  ("Only a chosen app".)

Output to JS: **48 kHz, 2 channel, 32-bit float, interleaved** `Buffer`s.

Modeled on Microsoft's official
[ApplicationLoopback sample](https://github.com/microsoft/Windows-classic-samples/tree/main/Samples/ApplicationLoopback).

## API

```js
const winloopback = require("winloopback");

// [{ processId, displayName }] for processes with an active audio session
winloopback.enumerateSessions();

// start capturing; onData(Buffer) fires ~50x/sec, onError(string) on failure
const { sampleRate, channels } = winloopback.start(
  { mode: "exclude" | "include", pid: number },
  (buf) => { /* Float32 interleaved */ },
  (msg) => { /* error */ },
);

winloopback.stop();
```

`mode: "exclude"` with `pid = GoofCord's own PID` gives the "everything except
GoofCord" behavior. `mode: "include"` with an app PID gives "only that app".

## Building

Needs Python 3, and on Windows the MSVC build tools + Windows SDK (≥ 10.0.20348).

Against **plain Node** (for `smoke-test.js`):

```sh
npm install          # runs node-gyp rebuild
node smoke-test.js   # prints sessions, captures 3s, reports peak level
```

Against the **Electron ABI** (what GoofCord actually loads — Electron 43.1.1):

```sh
npm install --ignore-scripts
npx node-gyp rebuild --runtime=electron --target=43.1.1 \
  --dist-url=https://electronjs.org/headers --arch=x64
```

The resulting `build/Release/winloopback.node` is what `electron-builder` copies
into `resources/winloopback/` (see `win.extraResources` in `electron-builder.ts`).

CI does all of this on a Windows runner: `.github/workflows/winloopback.yml`.

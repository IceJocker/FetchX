# Development guide

## Architecture

1. `electron/main.cjs` starts the local service and owns the dashboard, Save To dialog, tray and individual progress windows. `electron/desktop.cjs` exposes desktop commands to the UI.
2. `public/` contains the dashboard and progress UI. `src/server.js` receives HTTP requests and pushes updates over WebSocket.
3. `src/engine/QueueManager.js` schedules tasks and persists their state. `Categories.js` uses the shared rules in `native_host/file-types.cjs`.
4. `src/engine/Downloader.js` probes direct links, assigns byte ranges, retries failures and checks the completed file. `Media.js` runs media tools; `media_progress.py` observes fragment transfers.
5. For optional browser handoff, `native_host/host.cjs` handles native messages. `player.cjs` tracks player geometry and `FetchXPlayer.cs` draws the Windows button. An explicit quality selection opens Save To.

## How transfers adapt

| File size | Starting workers | Policy ceiling |
| --- | ---: | ---: |
| Below 2 MiB | 1 | 1 |
| 2 to under 20 MiB | 2–4 | 4 |
| 20 to under 100 MiB | 4 | 8 |
| 100 MiB to under 1 GiB | 4–6 | 16 |
| 1 GiB and up | 8 | 16 |

The configured maximum also applies. A speed limit can lower the starting count. Non-range sources use one stream. When enough work remains, FetchX can try more workers and roll back an increase if the measured gain is below 6%. Workers can share unrequested tails. HTTP 429 and 503 responses reduce concurrency and trigger backoff.

For native HLS and DASH, the provider defines fragments. FetchX uses up to eight fragment workers within the configured ceiling, or one with a media speed limit. Pause and resume media to apply a changed limit. The map shows fragment order; the combined progress bar uses bytes. An approximation sign indicates an estimate.

## Build on Windows

Use Node.js 24 LTS with npm. The optional player helper needs the .NET Framework C# compiler. Close any running helper before rebuilding.

```powershell
npm ci
& "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:winexe /out:native_host\FetchXPlayer.exe native_host\FetchXPlayer.cs
npm run build:exe
```

The output is `dist\FetchX-win32-x64\FetchX.exe`. Keep its supporting files together. The build overwrites the output directory. Back up existing application data first. Build distributable packages only from a clean checkout: Electron Packager can include local files that Git ignores. Inspect `resources\app` before sharing a release.

## Tests

Run from the repository root after `npm ci`. The media suite needs [media tools](SETUP.md#optional-video-and-subtitle-support). The desktop suite opens test windows and needs an interactive Windows session.

```powershell
$env:FETCHX_DISABLE_NATIVE_HOST_SYNC = '1'
node test/engine_smoke.cjs
node test/ranges_smoke.cjs
node test/server_smoke.cjs
node test/bridge_smoke.cjs
node test/media_smoke.cjs
.\node_modules\electron\dist\electron.exe test\windows_smoke.cjs
```

The suites cover exact file contents, range coverage, retry and resume, API behavior, simulated browser messages, local media conversion and desktop window behavior. Test live browser compatibility separately.

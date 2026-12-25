# FetchX

**A Windows download manager with adaptive connections, resumable transfers and live progress for each file.**

<p align="center">
  <a href="https://github.com/IceJocker/FetchX/releases/download/v1.0.0/FetchX-v1.0.0-Windows-x64.zip"><img src="docs/download-windows.svg" width="440" alt="Download FetchX for Windows x64"></a>
  <br>
  <strong>Windows x64 · v1.0.0 · 154 MiB ZIP</strong>
  <br>
  <a href="https://github.com/IceJocker/FetchX/releases/tag/v1.0.0">Release notes and SHA-256 checksum</a>
</p>

Choose **Extract All** and double-click **Start FetchX.cmd**. The ZIP includes the Windows app and its runtime. No Node.js installation is required. The build is unsigned. Browser integration and media tools are optional.

FetchX lets you paste a file URL, choose a destination and watch the transfer in its own window. You can close that window, leave the download running in the tray and reopen it from the manager. A Windows ping signals completion.

Created by [IceJocker](https://github.com/IceJocker) · Electron and Node.js

**[Windows installation guide](docs/SETUP.md)** · [Browser setup](docs/SETUP.md#optional-browser-integration) · [Video and subtitles](docs/SETUP.md#optional-video-and-subtitle-support)

## Screenshots

![FetchX download manager showing two active transfers, a paused video and file categories](docs/screenshots/manager.png)

| Live transfer details | Video download options |
| --- | --- |
| [![Transfer speed graph, byte ranges and connection details](docs/screenshots/progress.png)](docs/screenshots/progress.png) | [![Save location, preferred quality and optional subtitles](docs/screenshots/save-video.png)](docs/screenshots/save-video.png) |

Captured in the Windows app with sample downloads, paths and subtitle options. Select an image for the full-size view.

## Browser extension

FetchX uses the **original IDM Integration Module** for browser download capture and the on-player video button. Install it separately from the official store for your browser:

- [Chrome and Brave — Chrome Web Store](https://chromewebstore.google.com/detail/idm-integration-module/ngpampappnmepgilojfohadhhmbhlaek)
- [Microsoft Edge — Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/idm-integration-module/llbjbkhnmlidjebalopleeepgdfgcpec)

The extension also needs the [FetchX Windows bridge](docs/SETUP.md#optional-browser-integration). Enabling it can redirect downloads away from IDM. FetchX is independent of the extension publisher. **Add URL** works without an extension.

## What can it replace?

| If you currently use… | FetchX can handle… | Important limits |
| --- | --- | --- |
| Your browser's downloads panel | A persistent queue, folders by file type, speed limits and per-file progress | A browser-only `blob:` URL is not a direct file link. |
| Internet Download Manager (IDM) | Common tasks such as segmented HTTP downloads, retries, resume and browser handoff | FetchX is independent of IDM. Optional browser integration uses a separately installed third-party extension and changes its native host. |
| Command-line media tools | Choosing a video quality and saving an optional subtitle file through a Windows dialog | This feature uses yt-dlp and FFmpeg. Availability depends on the source. |

## Features

- **Adaptive transfers:** FetchX adjusts request sizes and connection counts as it measures throughput and response time. A small file can use one connection, even with a maximum of eight.
- **Recovery and integrity:** Retries interrupted requests, checks byte ranges and calculates SHA-256. A matching server-provided full-file digest is required for a verified result.
- **Progress you can inspect:** See active connections, byte ranges, speed history and the overall percentage. A minimized window returns on completion; a closed one stays closed.
- **File organization:** Choose a folder or use categories for archives, programs, documents, images, audio, video and other files.
- **Optional media downloads:** Select quality for supported pages, HLS or DASH. Choose **Detect subtitles** to save a provided or automatic caption track as `name.language.srt`. The video is kept if captions fail.

## Try it from source

Use Windows x64, Node.js 24 LTS with npm, and PowerShell. Download the repository ZIP, extract it and open PowerShell in the folder containing `package.json`.

```powershell
npm ci
$env:FETCHX_DISABLE_NATIVE_HOST_SYNC = '1'
npm run app
```

Choose **Add URL**, paste a direct HTTPS file link you have permission to download, choose a folder and start. No browser extension or Python installation is needed for this example.

> **Windows integration:** Keep the environment setting above when running from source. A fresh Windows ZIP starts in standalone mode. The optional installer enables browser integration, which can replace the current user's `com.tonec.idm` registration on startup and periodically while running. Read [Setup and browser integration](docs/SETUP.md) before installing.

## Built with

| Component | Technology |
| --- | --- |
| Desktop windows, tray, dialogs and completion sound | Electron |
| Dashboard and progress displays | JavaScript, HTML, CSS, Canvas and SVG |
| Local API and live task updates | Node.js, Express and WebSocket (`ws`) |
| Transfer engine | Node.js HTTP/HTTPS, streams, filesystem and crypto APIs |
| Optional browser bridge and player button | Chromium native messaging, Node.js, C# and Windows Forms |
| Optional media processing | Python, yt-dlp, FFmpeg via imageio-ffmpeg |
| Installation and packaging | PowerShell, npm and Electron Packager |

## Documentation

- [Installation, usage, troubleshooting and removal](docs/SETUP.md)
- [Architecture, transfer strategy, building and tests](docs/DEVELOPMENT.md)
- [Privacy and reporting security issues](SECURITY.md)
- [Creator, development tools and third-party credits](CREDITS.md)

Download only material you have permission to save. FetchX makes no guarantee of faster transfers on every connection. No IDM software or extension is bundled.

## License

Original FetchX code is available under the [MIT License](LICENSE) © 2026 IceJocker. Third-party components retain their own licenses. See [Credits](CREDITS.md).

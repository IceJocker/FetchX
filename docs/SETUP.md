# Windows installation and usage

Start with the standalone app. Add [media tools](#optional-video-and-subtitle-support) for video pages and subtitles, and [browser integration](#optional-browser-integration) for the player button and browser handoff.

## Windows ZIP — no build required

1. Open [FetchX Releases](https://github.com/IceJocker/FetchX/releases/latest) and download **FetchX-v1.0.0-Windows-x64.zip** under Assets. The automatically generated source archives require a build.
2. The Windows package is unsigned. Compare `Get-FileHash .\FetchX-v1.0.0-Windows-x64.zip -Algorithm SHA256` with the release checksum before running it.
3. Select **Extract All** into a writable folder. Keep the extracted folders together. Exit any other FetchX instance from its tray menu.
4. Double-click **Start FetchX.cmd** or open `dist\FetchX-win32-x64\FetchX.exe`. A fresh ZIP starts without changing browser registrations.
5. Choose **Add URL** for a direct download. For optional media tools or the browser button, follow the sections below from the extracted folder. The ZIP already contains both the player helper and desktop build.

## Standalone desktop app from source

1. On 64-bit Windows, install [Node.js 24 LTS](https://nodejs.org/en/download) with npm.
2. In the FetchX GitHub repository, select **Code → Download ZIP**. Extract the ZIP to a writable folder you plan to keep. The source ZIP requires the build steps below to produce an EXE.
3. Exit other FetchX instances from the tray. Open the extracted folder containing `package.json` in File Explorer, type `powershell` in the address bar and press Enter.
4. Run these commands in order. The first downloads dependencies. The second keeps FetchX from changing the browser's native host during this session.

```powershell
npm ci
$env:FETCHX_DISABLE_NATIVE_HOST_SYNC = '1'
npm run app
```

The manager should open with an empty queue on first launch. Choose **Add URL** to try a direct file link. The local service uses `127.0.0.1:6789` by default.

![FetchX manager with the Add URL button at the top and sample downloads in the queue](screenshots/manager.png)

### Build a Windows executable

Exit FetchX from the tray. For browser integration, [compile the player helper first](DEVELOPMENT.md#build-on-windows). From the project folder, run:

```powershell
npm run build:exe
```

Keep the entire `dist\FetchX-win32-x64` folder together. Back up any existing application data before rebuilding because the build replaces the output folder.

To run a local build without changing browser registrations, launch it from PowerShell with:

```powershell
$env:FETCHX_DISABLE_NATIVE_HOST_SYNC = '1'
.\dist\FetchX-win32-x64\FetchX.exe
```

This option prevents synchronization for that launch. It does not undo existing registry changes. The installer writes registry entries separately.

## Managing files

1. Use **Add URL** for direct HTTP or HTTPS links. Confirm the name and location.
2. Set the maximum connections per file and the number of simultaneous tasks in Settings. A maximum is a ceiling; active workers and saved segments can have different counts.
3. Pause or resume from the manager. Double-click a task to reopen its progress window. Closing the window leaves the task running.
4. Use the tray menu to exit completely. Keep the data directory and partial files if you plan to resume later.

![A sample download with the speed graph and file segment table expanded](screenshots/progress.png)

Use **Show Details** to inspect ranges and **Show Graph** to see recent speed. The active count can briefly exceed a lower automatic target while existing requests finish.

If a server ignores range requests, FetchX starts a clean single stream. A source that cannot be validated after restart may need to start over. For an expired signed link, obtain a fresh link from the provider.

## Optional video and subtitle support

Install [Python 3.10 or later](https://www.python.org/downloads/windows/) with the Windows `py` launcher. From the project root, review and run:

```powershell
.\install-media.ps1
```

The script installs pinned versions of yt-dlp and imageio-ffmpeg into `%LOCALAPPDATA%\FetchX\media` and copies FFmpeg into its `Scripts` directory. The Python packages must be available for your platform.

For a supported YouTube page or stream manifest, choose a quality and destination. **Detect subtitles** checks available languages on demand. Select one track or leave **No subtitles** selected. A plain MP4 link may have no caption listing. Sign-in requirements, live streams, DRM and site changes can limit support.

![Download File Info showing a sample 720p selection and an automatic Hindi subtitle track](screenshots/save-video.png)

Choose **Start Download** to begin, or **Download Later** to save the task. The example uses sample caption choices. Actual languages depend on the video.

## Optional browser integration

FetchX uses the **original IDM Integration Module**, published for Internet Download Manager. It is a separate third-party extension. FetchX supplies the Windows bridge and player button. Review the extension's terms and permissions before installing.

**Before enabling:** FetchX and IDM can compete for the same native host. If you want IDM to keep handling browser downloads, use standalone mode. The following instructions are for a new installation where FetchX should handle browser downloads.

### Step 1: Install the original extension

Open the store link in the browser profile that you use for downloads. If the module is already installed, check that it is enabled instead of installing another copy.

| Browser | Official download | Installation |
| --- | --- | --- |
| Chrome | [IDM Integration Module on Chrome Web Store](https://chromewebstore.google.com/detail/idm-integration-module/ngpampappnmepgilojfohadhhmbhlaek) | Click **Add to Chrome**, review permissions and select **Add extension**. |
| Brave | [IDM Integration Module on Chrome Web Store](https://chromewebstore.google.com/detail/idm-integration-module/ngpampappnmepgilojfohadhhmbhlaek) | Open the listing in Brave, choose the add button and confirm. |
| Edge | [IDM Integration Module on Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/idm-integration-module/llbjbkhnmlidjebalopleeepgdfgcpec) | Click **Get**, review permissions and select **Add extension**. |

Use the direct links to avoid similarly named extensions. See [IDM's official Chrome installation instructions](https://www.internetdownloadmanager.com/register/new_faq/chrome_extension.html) for the publisher's guidance. Open your browser's **Extensions → Manage extensions → IDM Integration Module → Details** and allow access to the sites where you want capture.

### Step 2: Connect the extension to FetchX

1. [Build the helper and app](DEVELOPMENT.md#build-on-windows) in a permanent, writable location if you have not already built both. Finish active downloads and exit FetchX. Back up existing browser native-host registrations before the first launch with synchronization enabled.
2. In a fresh PowerShell session, review `install.ps1`. It registers `fetchx://`, adds login startup and shortcuts, backs up current user browser registrations once, registers FetchX for Chrome, Edge and Brave, stops existing FetchX processes and launches the packaged app. Run `.\install.ps1` only if you want all these changes. Keep `native_host/registry_backup.json` private and available for removal.

### Step 3: Check the integration

With FetchX running, refresh the tab. With a supported video playing in the foreground outside fullscreen, choose **Download this video** and a quality. Confirm the destination to start. Playback alone should leave the manager closed.

If the button is missing, check the active browser profile, site access, helper build, and whether another app has changed the registration. Browser and extension updates may affect compatibility.

## Removal

For an installer-based setup, finish transfers and exit FetchX from the tray. Review and run `.\uninstall.ps1` from the same project folder. It stops FetchX, removes its startup entry, shortcuts and protocol registration, and attempts to restore the saved native-host values. Without a backup it cannot recover prior values. Verify the result before removing the project. Keep any downloads, settings and history you need. Optional media tools live separately under `%LOCALAPPDATA%\FetchX\media`.

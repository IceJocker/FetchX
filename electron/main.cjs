const fs = require('fs');
const { app, BrowserWindow, Tray, Menu, dialog, nativeImage, ipcMain, screen, shell } = require('electron');
const path = require('path');
const http = require('http');
const { pathToFileURL } = require('url');

const BACKEND_PORT = Number(process.env.PORT) || 6789;
const BACKEND_HOST = '127.0.0.1';
const BACKEND_URL = `http://${BACKEND_HOST}:${BACKEND_PORT}`;

function log(msg) {
  try {
    const logFile = path.join(app.getPath('userData'), 'fetchx_app.log');
    const line = `[${new Date().toISOString()}] ${msg}\n`;
    fs.appendFileSync(logFile, line);
  } catch (e) {
    // logging must never crash the app
  }
}

let mainWindow = null;
let tray = null;
let isQuitting = false;

const isHidden = process.argv.includes('--hidden') || process.argv.includes('--minimized') ||
  process.argv.some(arg => arg.startsWith('fetchx://'));
const progressWindows = new Map();
const preload = path.join(__dirname, 'desktop.cjs');

function desktopWindow(options) {
  const win = new BrowserWindow({
    show: false, backgroundColor: '#0f141c', autoHideMenuBar: true,
    webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false },
    ...options
  });
  win.removeMenu();
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (win === mainWindow && url === 'https://github.com/IceJocker') {
      shell.openExternal(url).catch(err => log('Could not open creator profile:', err.message));
    }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', event => event.preventDefault());
  return win;
}

global.showProgress = (id, starting = false) => {
  const task = global.downloadState?.(id);
  if (!task) return;
  if (starting && mainWindow?.isVisible()) mainWindow.hide();
  const existing = progressWindows.get(id);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    return;
  }
  const win = desktopWindow({ width: task.media ? 660 : 750, height: task.media ? 315 : 540, minWidth: 570, minHeight: 300, title: 'FetchX • Download' });
  progressWindows.set(id, win);
  win.on('closed', () => progressWindows.delete(id));
  win.on('restore', () => {
    const task = global.downloadState(id);
    if (task) global.updateProgress(task);
  });
  win.once('ready-to-show', () => win.show());
  win.loadURL(`${BACKEND_URL}/progress.html`);
};

global.updateProgress = task => {
  const win = progressWindows.get(task.id);
  if (!win || win.isDestroyed()) return;
  if (task.status === 'canceled') return win.close();
  win.setProgressBar(['completed', 'error'].includes(task.status) ? -1 :
    task.totalBytes ? Math.min(1, task.downloadedBytes / task.totalBytes) : 2,
    { mode: task.status === 'paused' ? 'paused' : 'normal' });
  if (!win.isMinimized()) win.webContents.send('transfer', task);
};

global.showCompletion = task => {
  if (isQuitting) return;
  shell.beep();
  const win = progressWindows.get(task.id);
  if (win && !win.isFocused()) showDownloadWindow(win);
};

function showDownloadWindow(win) {
  // The browser's non-activating quality menu can leave Chrome in front.
  // Raise only the requested window, never the hidden manager.
  if (win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  if (process.platform !== 'win32') {
    win.show();
    win.focus();
    return;
  }
  let timer;
  const release = () => {
    clearTimeout(timer);
    win.off('focus', focused);
    win.off('blur', release);
    win.off('minimize', release);
    win.off('closed', release);
    if (!win.isDestroyed()) win.setAlwaysOnTop(false);
  };
  const focused = () => {
    clearTimeout(timer);
    timer = setTimeout(release, 180);
  };
  win.once('focus', focused);
  win.once('blur', release);
  win.once('minimize', release);
  win.once('closed', release);
  timer = setTimeout(release, 2500);
  win.setAlwaysOnTop(true, 'pop-up-menu');
  win.show();
  win.moveTop();
  win.focus();
}

global.showDownloadPrompt = data => {
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const width = Math.min(660, area.width);
  const height = Math.min(600, area.height);
  const win = desktopWindow({ width, height, minWidth: 565, minHeight: 475,
    x: area.x + Math.round((area.width - width) / 2),
    y: area.y + Math.round((area.height - height) / 2), title: 'Download File Info' });
  win.webContents.once('did-finish-load', () => {
    win.webContents.send('prompt', data);
    showDownloadWindow(win);
  });
  win.loadURL(`${BACKEND_URL}/?prompt`);
};

ipcMain.handle('desktop', ({ sender }, command, value) => {
  const win = BrowserWindow.fromWebContents(sender);
  if (!win || new URL(sender.getURL()).origin !== BACKEND_URL) return;
  if (command === 'manager') return global.focusFetchXWindow();
  if (command === 'progress') return global.showProgress(value);
  if (command === 'minimize') return win.minimize();
  if (command === 'close') return win.close();
  if (command === 'browse') return dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'] });
  for (const [id, panel] of progressWindows) {
    if (panel !== win) continue;
    if (command === 'state') return global.downloadState(id);
    if (command === 'height' && Number.isFinite(value) && !panel.isMaximized()) {
      const area = screen.getDisplayMatching(panel.getBounds()).workArea;
      const height = Math.min(area.height, Math.max(300, Math.ceil(value)));
      panel.setBounds({ height, y: Math.max(area.y, Math.min(panel.getBounds().y, area.y + area.height - height)) });
    }
  }
});

// Single instance lock (prevent duplicate processes)
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
  process.exit(0);
}

// A fresh portable build must not redirect an existing IDM or FetchX installation.
// The installer writes the backup before enabling browser integration.
const installed = fs.existsSync(path.resolve(path.dirname(process.execPath),
  '..', '..', 'native_host', 'registry_backup.json'));
if (app.isPackaged && !installed) process.env.FETCHX_DISABLE_NATIVE_HOST_SYNC = '1';
if (process.env.FETCHX_DISABLE_NATIVE_HOST_SYNC === '1') {
  // Standalone mode leaves protocol and browser registrations alone.
} else if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('fetchx', process.execPath, [path.resolve(process.argv[1])]);
  }
} else {
  app.setAsDefaultProtocolClient('fetchx');
}

// Expose globals for backend integration
global.electronDialog = dialog;
global.electronMainWindow = null;

global.focusFetchXWindow = () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.setAlwaysOnTop(true);
    mainWindow.focus();
    mainWindow.setAlwaysOnTop(false);
  }
};

async function startBackend() {
  try {
    const serverPath = path.join(__dirname, '..', 'src', 'server.js');
    log(`Starting backend server from: ${serverPath}`);
    const serverUrl = pathToFileURL(serverPath).href;
    await import(serverUrl);
    log('FetchX backend server started successfully inside Electron.');
  } catch (err) {
    log(`Failed to start backend server: ${err && err.stack ? err.stack : err}`);
  }
}

// Poll the backend until it answers (instead of a fixed sleep that can race on slow machines)
function waitForBackend(timeoutMs = 15000) {
  const started = Date.now();
  return new Promise((resolve) => {
    const attempt = () => {
      let settled = false;
      const retry = () => {
        if (settled) return;
        settled = true;
        if (Date.now() - started >= timeoutMs) return resolve(false);
        setTimeout(attempt, 150);
      };
      const req = http.get(`${BACKEND_URL}/api/settings`, (res) => {
        res.resume();
        if (settled) return;
        settled = true;
        resolve(true);
      });
      req.on('error', retry);
      req.setTimeout(1000, () => {
        req.destroy();
        retry();
      });
    };
    attempt();
  });
}

function handleProtocolUrl(rawUrl) {
  try {
    if (!rawUrl || !rawUrl.startsWith('fetchx://')) return;
    const clean = rawUrl.replace('fetchx://', 'http://dummy.com/');
    const parsed = new URL(clean);
    const targetUrl = parsed.searchParams.get('url');
    const filename = parsed.searchParams.get('filename') || '';

    if (targetUrl) {
      setTimeout(() => {
        const postData = JSON.stringify({ url: targetUrl, filename });
        const req = http.request(`${BACKEND_URL}/api/intercept`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(postData)
          }
        });
        req.on('error', () => {});
        req.write(postData);
        req.end();
      }, 1000);
    }
  } catch (e) {
    log(`Error handling protocol URL: ${e && e.message ? e.message : e}`);
  }
}

function createWindow() {
  mainWindow = desktopWindow({
    width: 1180,
    height: 750,
    minWidth: 800,
    minHeight: 550,
    title: 'FetchX Download Accelerator',
    backgroundColor: '#0f141c',
    show: !isHidden, // Don't show if started with --hidden at Windows boot
    autoHideMenuBar: true
  });

  global.electronMainWindow = mainWindow;

  waitForBackend().then((ready) => {
    if (!mainWindow) return;
    if (!ready) log('Backend did not respond in time; loading UI anyway.');
    mainWindow.loadURL(BACKEND_URL);
  });

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();
      return false;
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    global.electronMainWindow = null;
  });
}

function createTray() {
  try {
    const iconPath = path.join(__dirname, '..', 'assets', 'icon.png');
    const icon = nativeImage.createFromPath(iconPath);
    if (icon.isEmpty()) throw new Error(`tray icon is missing or not a valid image: ${iconPath}`);
    tray = new Tray(icon);
    tray.setToolTip('FetchX Download Accelerator (Active in Background)');

    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Open FetchX',
        click: () => {
          global.focusFetchXWindow();
        }
      },
      {
        label: 'Pause All Downloads',
        click: () => {
          http.request(`${BACKEND_URL}/api/tasks/pause-all`, { method: 'POST' }).on('error', () => {}).end();
        }
      },
      {
        label: 'Resume All Downloads',
        click: () => {
          http.request(`${BACKEND_URL}/api/tasks/resume-all`, { method: 'POST' }).on('error', () => {}).end();
        }
      },
      { type: 'separator' },
      {
        label: 'Exit FetchX',
        click: () => {
          isQuitting = true;
          app.quit();
        }
      }
    ]);

    tray.setContextMenu(contextMenu);
    tray.on('double-click', () => {
      global.focusFetchXWindow();
    });
  } catch (e) {
    log(`Tray init error: ${e && e.message ? e.message : e}`);
  }
}

// Second instance triggered (e.g. from fetchx:// protocol from Chrome)
app.on('second-instance', (event, commandLine) => {
  const protocolArg = commandLine.find(arg => arg.startsWith('fetchx://'));
  if (protocolArg) {
    handleProtocolUrl(protocolArg);
  } else if (!commandLine.includes('--hidden')) global.focusFetchXWindow();
});

app.whenReady().then(async () => {
  await startBackend();
  createWindow();
  createTray();

  // Check if launched directly with protocol in argv
  const protocolArg = process.argv.find(arg => arg.startsWith('fetchx://'));
  if (protocolArg) {
    handleProtocolUrl(protocolArg);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else if (mainWindow) {
      mainWindow.show();
    }
  });
});

app.on('before-quit', () => {
  isQuitting = true;
  global.persistDownloads?.();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

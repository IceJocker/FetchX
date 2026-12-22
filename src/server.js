import express from 'express';
import http from 'http';
import fs from 'fs';
import { WebSocketServer, WebSocket } from 'ws';
import path from 'path';
import { fileURLToPath } from 'url';
import open from 'open';
import { exec } from 'child_process';
import { QueueManager } from './engine/QueueManager.js';
import { mediaSource, detectSubtitles } from './engine/Media.js';
import { syncNativeHostRegistration } from './nativeHost.js';
import { probeUrl, sanitizeFilename, sanitizeRequestHeaders } from './engine/Downloader.js';
import { getDefaultDownloadDir, getCategoryDir, detectCategory, CATEGORIES } from './engine/Categories.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const dataDir = process.env.FETCHX_DATA_DIR ? path.resolve(process.env.FETCHX_DATA_DIR) : path.join(rootDir, 'data');
try {
  fs.mkdirSync(dataDir, { recursive: true });
} catch (e) {
  // ignore
}

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

// ---------------------------------------------------------------------------
// Settings (persisted to <dataDir>/settings.json)
// ---------------------------------------------------------------------------
const settingsFile = path.join(dataDir, 'settings.json');
const settings = {
  downloadDir: getDefaultDownloadDir(),
  defaultThreads: 8,
  maxConcurrent: 3,
  speedLimit: 0 // global speed limit in KB/s (0 = unlimited)
};

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function loadSettings() {
  try {
    if (!fs.existsSync(settingsFile)) return;
    const raw = JSON.parse(fs.readFileSync(settingsFile, 'utf-8'));
    if (raw && typeof raw === 'object') {
      if (typeof raw.downloadDir === 'string' && raw.downloadDir.trim()) settings.downloadDir = raw.downloadDir.trim();
      settings.defaultThreads = clampInt(raw.defaultThreads, 1, 32, settings.defaultThreads);
      settings.maxConcurrent = clampInt(raw.maxConcurrent, 1, 10, settings.maxConcurrent);
      settings.speedLimit = clampInt(raw.speedLimit, 0, 1048576, settings.speedLimit);
    }
  } catch (e) {
    console.error('Failed to load settings:', e.message);
  }
}

function saveSettings() {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2), 'utf-8');
  } catch (e) {
    console.error('Failed to save settings:', e.message);
  }
}

loadSettings();

const queueManager = new QueueManager({
  storagePath: path.join(dataDir, 'downloads.json'),
  maxConcurrent: settings.maxConcurrent
});

// ---------------------------------------------------------------------------
// Local-only access control
// The API is only meant for the FetchX UI, the browser extension and the native
// messaging bridge. Reject foreign web origins and non-local Host headers so a
// random website or DNS-rebinding trick cannot queue/read downloads.
// ---------------------------------------------------------------------------
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const EXTENSION_PROTOCOLS = /^(chrome|edge|brave|opera|moz|safari-web)-extension:$/;

function isLocalHostname(hostname) {
  return LOCAL_HOSTNAMES.has(String(hostname || '').toLowerCase());
}

function isAllowedOrigin(origin) {
  if (!origin) return true; // non-browser clients (native host, curl) or same-origin navigation
  let parsed;
  try {
    parsed = new URL(origin);
  } catch (e) {
    return false;
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    return isLocalHostname(parsed.hostname);
  }
  return EXTENSION_PROTOCOLS.test(parsed.protocol);
}

app.disable('x-powered-by');

// DNS-rebinding protection: Host must be loopback/localhost
app.use((req, res, next) => {
  const hostHeader = req.headers.host || '';
  const hostname = hostHeader.replace(/:\d+$/, '');
  if (hostname && !isLocalHostname(hostname)) {
    return res.status(403).json({ error: 'Forbidden host' });
  }
  next();
});

// Origin allow-list + CORS headers for the UI and browser extensions only
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    if (!isAllowedOrigin(origin)) {
      return res.status(403).json({ error: 'Forbidden origin' });
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(rootDir, 'public')));

// WebSocket broadcasting
function broadcast(type, payload) {
  const msg = JSON.stringify({ type, payload });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(msg);
    }
  }
}

global.downloadState = id => queueManager.getTask(id);
global.persistDownloads = () => queueManager.pauseAll();
queueManager.on('taskUpdate', data => {
  global.updateProgress?.(data);
  broadcast('taskUpdate', data);
});
queueManager.on('taskComplete', data => {
  global.showCompletion?.(data);
  broadcast('taskComplete', data);
});
queueManager.on('taskError', (data) => broadcast('taskError', data));

wss.on('connection', (ws, req) => {
  if (!isAllowedOrigin(req.headers.origin)) {
    try { ws.close(1008, 'Forbidden origin'); } catch (e) { /* ignore */ }
    return;
  }
  // Send initial state
  ws.send(JSON.stringify({
    type: 'initial',
    payload: {
      tasks: queueManager.getAllTasks(),
      settings,
      categories: Object.keys(CATEGORIES)
    }
  }));
});

// ---------------------------------------------------------------------------
// REST API
// ---------------------------------------------------------------------------
app.get('/api/tasks', (req, res) => {
  res.json(queueManager.getAllTasks());
});

app.post('/api/tasks', async (req, res) => {
  try {
    const { url, filename, category, destinationDir, threads, speedLimit, headers, autoStart } = req.body || {};
    if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      return res.status(400).json({ error: 'A valid http:// or https:// URL is required' });
    }

    // The native player's quality selection precedes the desktop Save To prompt.
    // The confirmed form posts a normal task without showProgress.
    if (global.showDownloadPrompt && req.body.showProgress === true && autoStart !== false) {
      return promptDownload(req, res);
    }
    // Per-task speed limit from the UI is in KB/s; 0/blank means "use the global limit"
    const customKb = clampInt(speedLimit, 0, 1048576, 0);
    const isCustomLimit = customKb > 0;
    const effectiveKb = isCustomLimit ? customKb : settings.speedLimit;

    const task = await queueManager.addTask({
      url: url.trim(),
      filename: typeof filename === 'string' && filename.trim() ? sanitizeFilename(filename.trim()) : undefined,
      category: (category && CATEGORIES[category]) ? category : undefined,
      destinationDir: typeof destinationDir === 'string' && destinationDir.trim() ? destinationDir.trim()
        : req.body.showProgress === true ? getCategoryDir('Videos', settings.downloadDir) : undefined,
      threads: clampInt(threads, 1, 32, settings.defaultThreads),
      speedLimit: effectiveKb * 1024, // bytes/sec
      speedLimitIsCustom: isCustomLimit,
      headers: sanitizeRequestHeaders(headers),
      media: req.body.media === true,
      quality: req.body.quality,
      subtitle: req.body.subtitle,
      autoStart: autoStart !== false
    });

    if (global.showProgress && autoStart !== false) {
      global.showProgress(task.id, true);
    } else if (req.body.showProgress === true && autoStart !== false) {
      broadcast('showDownloadProgress', task);
    }
    res.json(task);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tasks/:id/pause', (req, res) => {
  const success = queueManager.pauseTask(req.params.id);
  res.json({ success });
});

app.post('/api/tasks/:id/resume', (req, res) => {
  const success = queueManager.resumeTask(req.params.id);
  if (success && !req.body?.silent) global.showProgress?.(req.params.id);
  res.json({ success });
});

app.post('/api/tasks/:id/limit', (req, res) => {
  const task = queueManager.tasks.get(req.params.id);
  if (!task) return res.sendStatus(404);
  const kb = clampInt(req.body?.speedLimit, 0, 1048576, 0);
  task.speedLimitIsCustom = kb > 0;
  task.speedLimit = (kb || settings.speedLimit) * 1024;
  task.emit('update', task.toJSON());
  res.json({ success: true });
});

app.post('/api/tasks/:id/restart', (req, res) => {
  const success = queueManager.restartTask(req.params.id);
  res.json({ success });
});

app.delete('/api/tasks/:id', (req, res) => {
  const deleteFiles = req.query.deleteFiles === 'true';
  const success = queueManager.cancelTask(req.params.id, deleteFiles);
  res.json({ success });
});

app.post('/api/tasks/pause-all', (req, res) => {
  queueManager.pauseAll();
  res.json({ success: true });
});

app.post('/api/tasks/resume-all', (req, res) => {
  queueManager.resumeAll();
  res.json({ success: true });
});

app.post('/api/subtitles', async (req,res) => {
  const url = typeof req.body?.url === 'string' && mediaSource(req.body.url,true);
  if (!url) return res.status(400).json({error:'Invalid media URL'});
  const controller = new AbortController();
  res.once('close', () => { if (!res.writableEnded) controller.abort(); });
  try {
    const headers = sanitizeRequestHeaders(req.body.headers || {});
    res.json({languages:await detectSubtitles(url,headers.Referer,controller.signal)});
  } catch {
    if (!controller.signal.aborted) res.status(502).json({error:'Could not check subtitles'});
  }
});

app.post('/api/probe', async (req, res) => {
  try {
    const { url, headers } = req.body || {};
    if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      return res.status(400).json({ error: 'A valid http:// or https:// URL is required' });
    }
    if (mediaSource(url, req.body.media)) {
      return res.json({ media:true, category:'Videos', contentType:'Video • MP4', totalBytes:0 });
    }
    const info = await probeUrl(url, sanitizeRequestHeaders(headers));
    info.category = detectCategory(info.filename);
    res.json(info);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// IDM-Style Intercept: Probes URL, focuses FetchX window, and pops up the "Download File Info" modal
app.post('/api/intercept', promptDownload);
async function promptDownload(req, res) {
  try {
    const { url, filename, headers } = req.body || {};
    if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
      return res.status(400).json({ error: 'A valid http:// or https:// URL is required' });
    }

    // The native bridge forwards the browser's Cookie/Referer/UA headers so
    // authenticated or hotlink-protected downloads can be probed and fetched.
    const media = Boolean(mediaSource(url, req.body.media));
    const requestHeaders = sanitizeRequestHeaders(headers);

    let info = { filename: filename || 'download', totalBytes: 0, supportsRange: false, contentType: '' };
    try {
      info = media
        ? { filename: 'video.mp4', contentType: 'Video • MP4' }
        : await probeUrl(url, requestHeaders);
    } catch (e) {
      // Continue even if probe timed out
    }

    const providedName = typeof filename === 'string' && filename.trim() ? sanitizeFilename(filename.trim()) : '';
    const detectedName = providedName || sanitizeFilename(info.filename || 'download');
    const category = detectCategory(detectedName);
    const destinationDir = getCategoryDir(category, settings.downloadDir);

    const promptData = {
      url,
      media,
      quality: req.body.quality,
      filename: detectedName,
      totalBytes: info.totalBytes || 0,
      supportsRange: info.supportsRange || false,
      contentType: info.contentType || 'Binary',
      category,
      destinationDir,
      threads: settings.defaultThreads || 8,
      headers: requestHeaders
    };

    // Broadcast WebSocket event to immediately open the "Download File Info" modal in UI
    if (global.showDownloadPrompt) global.showDownloadPrompt(promptData);
    else broadcast('showDownloadDialog', promptData);

    res.json({ success: true, promptData });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}

// Native Folder Browser Dialog
app.post('/api/browse-folder', async (req, res) => {
  // If running inside Electron, use native Electron dialog
  if (global.electronDialog && global.electronMainWindow) {
    try {
      const result = await global.electronDialog.showOpenDialog(global.electronMainWindow, {
        title: 'Select Download Folder',
        defaultPath: settings.downloadDir,
        properties: ['openDirectory', 'createDirectory', 'promptToCreate']
      });
      if (result.canceled || !result.filePaths.length) {
        return res.json({ canceled: true });
      }
      return res.json({ selectedPath: result.filePaths[0] });
    } catch (e) {
      // fallback below
    }
  }

  // Windows PowerShell Fallback for native folder browser dialog
  const psCmd = `powershell -NoProfile -Command "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Select Download Folder'; if ($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $f.SelectedPath }"`;
  exec(psCmd, (err, stdout) => {
    if (err || !stdout.trim()) {
      return res.json({ canceled: true });
    }
    res.json({ selectedPath: stdout.trim() });
  });
});

app.post('/api/tasks/:id/open-file', async (req, res) => {
  const task = queueManager.getTask(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });
  try {
    await open(task.filePath);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/tasks/:id/open-folder', async (req, res) => {
  const task = queueManager.getTask(req.params.id);
  if (!task) return res.status(404).json({ error: 'Task not found' });
  try {
    await open(task.destinationDir);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/settings', (req, res) => {
  res.json(settings);
});

app.post('/api/settings', (req, res) => {
  const body = req.body || {};

  if (typeof body.downloadDir === 'string' && body.downloadDir.trim()) {
    settings.downloadDir = body.downloadDir.trim();
    try {
      fs.mkdirSync(settings.downloadDir, { recursive: true });
    } catch (e) {
      // ignore invalid/unwritable folder; task creation will surface errors
    }
  }
  if (body.defaultThreads !== undefined) {
    settings.defaultThreads = clampInt(body.defaultThreads, 1, 32, settings.defaultThreads);
  }
  if (body.maxConcurrent !== undefined) {
    settings.maxConcurrent = clampInt(body.maxConcurrent, 1, 10, settings.maxConcurrent);
    queueManager.maxConcurrent = settings.maxConcurrent;
  }
  if (body.speedLimit !== undefined) {
    settings.speedLimit = clampInt(body.speedLimit, 0, 1048576, settings.speedLimit);
    queueManager.applyGlobalSpeedLimit(settings.speedLimit);
  }

  saveSettings();
  res.json(settings);
});

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 6789;
const HOST = process.env.HOST || '127.0.0.1';

// IDM can take the native-messaging host registration back whenever IDMan.exe
// starts. Re-assert FetchX's registration at startup and while resident.
let nativeHostSyncInFlight = false;
function syncNativeHost() {
  if (process.platform !== 'win32' || process.env.FETCHX_DISABLE_NATIVE_HOST_SYNC === '1') return;
  if (nativeHostSyncInFlight) return;
  nativeHostSyncInFlight = true;
  syncNativeHostRegistration({ rootDir, log: (msg) => console.log(msg) })
    .catch((err) => console.error('Native host registration sync failed:', err && err.message ? err.message : err))
    .finally(() => { nativeHostSyncInFlight = false; });
}

server.on('error', (err) => {
  console.error('FetchX Server Socket Error:', err);
});

const flushAndExit = () => {
  try { queueManager.flushState(); } catch (e) { /* ignore */ }
  process.exit(0);
};
process.on('SIGINT', flushAndExit);
process.on('SIGTERM', flushAndExit);
process.on('exit', () => {
  try { queueManager.flushState(); } catch (e) { /* ignore */ }
});

server.listen(PORT, HOST, async () => {
  console.log(`=======================================================`);
  console.log(`🚀 FetchX Download Accelerator is running on:`);
  console.log(`   http://localhost:${PORT}`);
  console.log(`=======================================================`);

  syncNativeHost();
  const nativeHostSyncTimer = setInterval(syncNativeHost, 30 * 1000);
  if (typeof nativeHostSyncTimer.unref === 'function') nativeHostSyncTimer.unref();

  if (process.argv.includes('--open')) {
    try {
      await open(`http://localhost:${PORT}`);
    } catch (e) {
      // ignore
    }
  }
});

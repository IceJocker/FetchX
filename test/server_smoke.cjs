/*
 * FetchX server smoke tests. Spawns src/server.js with a temporary data dir and port.
 * Run with the packaged Electron binary acting as Node:
 *   PowerShell: $env:ELECTRON_RUN_AS_NODE='1'; .\dist\FetchX-win32-x64\FetchX.exe test\server_smoke.cjs
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { spawn } = require('child_process');
const WebSocket = require('ws');

const PORT = 6797;
const ROOT = path.resolve(__dirname, '..');
const SERVER_SCRIPT = path.join(ROOT, 'src', 'server.js');

function makeData(size) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 17 + (i >> 9) + 3) & 0xff;
  return buf;
}

function request(method, urlPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request({
      host: '127.0.0.1',
      port: PORT,
      path: urlPath,
      method,
      headers: {
        ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) { /* non-json */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function waitFor(predicate, timeoutMs = 20000, label = 'condition') {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        if (await predicate()) return resolve();
      } catch (e) { /* keep polling */ }
      if (Date.now() - started > timeoutMs) return reject(new Error(`Timed out waiting for ${label}`));
      setTimeout(tick, 100);
    };
    tick();
  });
}

function startServer(dataDir) {
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    cwd: ROOT,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PORT: String(PORT), HOST: '127.0.0.1', FETCHX_DATA_DIR: dataDir, FETCHX_DISABLE_NATIVE_HOST_SYNC: '1' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  child.stdout.on('data', d => { output += d.toString(); });
  child.stderr.on('data', d => { output += d.toString(); });
  const stop = () => new Promise((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill();
    setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} resolve(); }, 3000);
  });
  return { child, stop, getOutput: () => output };
}

function startMockDownloadServer(data) {
  const server = http.createServer((req, res) => {
    if (req.url === '/protected.bin' && (req.headers.cookie !== 'sid=secret' || req.headers.referer !== 'https://site.example/watch')) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('forbidden');
    }
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    if (m) {
      const start = parseInt(m[1], 10);
      const end = m[2] === '' ? data.length - 1 : Math.min(parseInt(m[2], 10), data.length - 1);
      if (start > end || start >= data.length) { res.writeHead(416, { 'Content-Range': `bytes */${data.length}` }); return res.end(); }
      const slice = data.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Type': 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
        'Content-Length': slice.length
      });
      return res.end(slice);
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'Content-Length': data.length });
    res.end(data);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

function wsProbe(origin) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: origin ? { Origin: origin } : {} });
    const result = { gotInitial: false, closed: false, code: null };
    const timer = setTimeout(() => { try { ws.terminate(); } catch (e) {} resolve(result); }, 2500);
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'initial') result.gotInitial = true;
      } catch (e) {}
    });
    ws.on('close', (code) => { result.closed = true; result.code = code; clearTimeout(timer); resolve(result); });
    ws.on('error', () => { result.closed = true; clearTimeout(timer); resolve(result); });
  });
}

(async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fetchx-srv-test-'));
  const dataDir = path.join(tmpRoot, 'data');
  const customDownloads = path.join(tmpRoot, 'downloads-home');
  const destDir = path.join(tmpRoot, 'explicit-dest');
  fs.mkdirSync(destDir, { recursive: true });

  const PAYLOAD = makeData(256 * 1024);
  const { server: dlServer, port: dlPort } = await startMockDownloadServer(PAYLOAD);
  const dlBase = `http://127.0.0.1:${dlPort}`;

  let srv = startServer(dataDir);
  const results = [];
  const test = async (name, fn) => {
    const t0 = Date.now();
    await fn();
    results.push({ name, ms: Date.now() - t0 });
    console.log(`  PASS  ${name} (${Date.now() - t0} ms)`);
  };

  try {
    await waitFor(async () => (await request('GET', '/api/settings')).status === 200, 15000, 'server to start');

    await test('local UI requests (no Origin) are allowed with default settings', async () => {
      const r = await request('GET', '/api/settings');
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.json.defaultThreads, 8);
      assert.strictEqual(r.json.maxConcurrent, 3);
      assert.strictEqual(r.json.speedLimit, 0);
      assert.ok(typeof r.json.downloadDir === 'string' && r.json.downloadDir.length > 0);
      const html = await request('GET', '/');
      assert.strictEqual(html.status, 200);
      assert.ok(html.text.includes('FetchX'));
    });

    await test('foreign web origins and non-local Host headers are rejected', async () => {
      const evil = await request('GET', '/api/settings', { headers: { Origin: 'https://evil.example' } });
      assert.strictEqual(evil.status, 403);
      const evilPost = await request('POST', '/api/settings', { headers: { Origin: 'https://evil.example' }, body: { speedLimit: 1 } });
      assert.strictEqual(evilPost.status, 403);
      const evilPre = await request('OPTIONS', '/api/settings', { headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
      assert.strictEqual(evilPre.status, 403);
      const badHost = await request('GET', '/api/settings', { headers: { Host: 'evil.example' } });
      assert.strictEqual(badHost.status, 403);
      const tasks = await request('GET', '/api/tasks', { headers: { Origin: 'http://192.168.1.50:6789' } });
      assert.strictEqual(tasks.status, 403);
    });

    await test('extension and loopback origins are allowed with echoed CORS headers', async () => {
      const ext = await request('GET', '/api/settings', { headers: { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } });
      assert.strictEqual(ext.status, 200);
      assert.strictEqual(ext.headers['access-control-allow-origin'], 'chrome-extension://abcdefghijklmnopabcdefghijklmnop');
      const loc = await request('GET', '/api/settings', { headers: { Origin: `http://127.0.0.1:${PORT}` } });
      assert.strictEqual(loc.status, 200);
      assert.strictEqual(loc.headers['access-control-allow-origin'], `http://127.0.0.1:${PORT}`);
      const pre = await request('OPTIONS', '/api/tasks', { headers: { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop', 'Access-Control-Request-Method': 'POST' } });
      assert.strictEqual(pre.status, 204);
    });

    await test('settings are validated, applied and written to settings.json', async () => {
      const r = await request('POST', '/api/settings', { body: { downloadDir: customDownloads, defaultThreads: 99, maxConcurrent: 2, speedLimit: 256 } });
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.json.defaultThreads, 32, 'threads must be clamped');
      assert.strictEqual(r.json.maxConcurrent, 2);
      assert.strictEqual(r.json.speedLimit, 256);
      assert.strictEqual(r.json.downloadDir, customDownloads);
      assert.ok(fs.existsSync(customDownloads), 'downloadDir should be created');
      const onDisk = JSON.parse(fs.readFileSync(path.join(dataDir, 'settings.json'), 'utf8'));
      assert.strictEqual(onDisk.speedLimit, 256);
      assert.strictEqual(onDisk.downloadDir, customDownloads);
      // restore sane values for the remaining tests
      const r2 = await request('POST', '/api/settings', { body: { defaultThreads: 4, speedLimit: 256 } });
      assert.strictEqual(r2.json.defaultThreads, 4);
    });

    await test('POST /api/tasks honors destinationDir, sanitizes filename and converts KB/s', async () => {
      const r = await request('POST', '/api/tasks', {
        body: { url: `${dlBase}/file.bin`, filename: '..\\..\\evil.bin', destinationDir: destDir, threads: 4, speedLimit: 4096 }
      });
      assert.strictEqual(r.status, 200);
      const task = r.json;
      assert.strictEqual(task.filename, 'evil.bin');
      assert.strictEqual(task.destinationDir, destDir);
      assert.strictEqual(task.threads, 4);
      assert.strictEqual(task.speedLimit, 4096 * 1024, 'per-task speed limit must be stored in bytes/sec');
      assert.strictEqual(task.speedLimitIsCustom, true);

      await waitFor(async () => {
        const list = await request('GET', '/api/tasks');
        const t = list.json.find(x => x.id === task.id);
        return t && t.status === 'completed';
      }, 20000, 'task to complete');

      const expected = path.join(destDir, 'evil.bin');
      assert.ok(fs.existsSync(expected), 'file must be in explicit destinationDir');
      assert.ok(fs.readFileSync(expected).equals(PAYLOAD));
      assert.ok(!fs.existsSync(path.join(tmpRoot, 'evil.bin')), 'filename must not escape destinationDir');
      const list = await request('GET', '/api/tasks');
      const done = list.json.find(x => x.id === task.id);
      assert.strictEqual(done.finalPath, expected);
      assert.strictEqual(done.filePath, expected);
    });

    await test('player selection starts a task and shows progress without a file-info dialog', async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
      try {
        const messages = [];
        ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
        await waitFor(() => messages.length > 0, 3000, 'initial state');
        const r = await request('POST', '/api/tasks', { body: {
          url: `${dlBase}/file.bin`, filename: 'clip.mp4', showProgress: true, speedLimit: 4096
        } });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json.destinationDir, path.join(customDownloads, 'Videos'));
        await waitFor(() => messages.some(m => m.type === 'taskComplete' && m.payload.id === r.json.id), 5000, 'download');
        assert.ok(messages.some(m => m.type === 'showDownloadProgress' && m.payload.id === r.json.id));
        assert.ok(!messages.some(m => m.type === 'showDownloadDialog'));
      } finally { ws.close(); }
    });

    await test('explicit YouTube interception opens a video dialog without probing HTML', async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
      try {
        const messages = [];
        ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
        await waitFor(() => messages.length > 0, 3000, 'initial state');
        const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
        const r = await request('POST', '/api/intercept', { body: { url } });
        assert.strictEqual(r.status, 200);
        await waitFor(() => messages.some(m => m.type === 'showDownloadDialog'), 3000, 'video dialog');
        const { payload } = messages.find(m => m.type === 'showDownloadDialog');
        assert.strictEqual(payload.url, url);
        assert.strictEqual(payload.media, true);
        assert.strictEqual(payload.category, 'Videos');
        assert.strictEqual(payload.filename, 'video.mp4');
      } finally { ws.close(); }
    });

    await test('/api/intercept forwards sanitized browser headers and probes with them', async () => {
      const r = await request('POST', '/api/intercept', {
        body: {
          url: `${dlBase}/protected.bin`,
          filename: 'protected.bin',
          headers: {
            Cookie: 'sid=secret',
            Referer: 'https://site.example/watch',
            'User-Agent': 'BrowserAgent/1.0',
            'X-Evil': '1'
          }
        }
      });
      assert.strictEqual(r.status, 200);
      const prompt = r.json.promptData;
      assert.strictEqual(prompt.url, `${dlBase}/protected.bin`);
      assert.strictEqual(prompt.filename, 'protected.bin');
      assert.strictEqual(prompt.headers.Cookie, 'sid=secret');
      assert.strictEqual(prompt.headers.Referer, 'https://site.example/watch');
      assert.strictEqual(prompt.headers['User-Agent'], 'BrowserAgent/1.0');
      assert.strictEqual(prompt.headers['X-Evil'], undefined);
      // The probe must have used the headers, otherwise the mock server returns 403.
      assert.strictEqual(prompt.totalBytes, PAYLOAD.length);
      assert.strictEqual(prompt.supportsRange, true);
    });

    await test('POST /api/tasks replays captured headers for protected downloads', async () => {
      const r = await request('POST', '/api/tasks', {
        body: {
          url: `${dlBase}/protected.bin`,
          filename: 'protected.bin',
          destinationDir: destDir,
          headers: {
            Cookie: 'sid=secret',
            Referer: 'https://site.example/watch',
            'X-Evil': '1'
          }
        }
      });
      assert.strictEqual(r.status, 200);
      const task = r.json;
      assert.strictEqual(task.headers.Cookie, 'sid=secret');
      assert.strictEqual(task.headers.Referer, 'https://site.example/watch');
      assert.strictEqual(task.headers['X-Evil'], undefined);

      await waitFor(async () => {
        const list = await request('GET', '/api/tasks');
        const t = list.json.find(x => x.id === task.id);
        return t && (t.status === 'completed' || t.status === 'error');
      }, 20000, 'protected task to finish');

      const list = (await request('GET', '/api/tasks')).json;
      const done = list.find(x => x.id === task.id);
      assert.strictEqual(done.status, 'completed', `protected download failed: ${done.errorMessage}`);
      const expected = path.join(destDir, 'protected.bin');
      assert.ok(fs.existsSync(expected));
      assert.ok(fs.readFileSync(expected).equals(PAYLOAD));
    });

    await test('global speed limit applies immediately to non-custom tasks only', async () => {
      const custom = await request('POST', '/api/tasks', { body: { url: `${dlBase}/file.bin`, filename: 'custom.bin', destinationDir: destDir, autoStart: false, speedLimit: 2048 } });
      const globalTask = await request('POST', '/api/tasks', { body: { url: `${dlBase}/file.bin`, filename: 'global.bin', destinationDir: destDir, autoStart: false } });
      assert.strictEqual(custom.json.speedLimit, 2048 * 1024);
      assert.strictEqual(globalTask.json.speedLimit, 256 * 1024, 'should inherit global 256 KB/s');

      const upd = await request('POST', '/api/settings', { body: { speedLimit: 512 } });
      assert.strictEqual(upd.json.speedLimit, 512);
      const list = (await request('GET', '/api/tasks')).json;
      assert.strictEqual(list.find(t => t.id === custom.json.id).speedLimit, 2048 * 1024, 'custom limit must be preserved');
      assert.strictEqual(list.find(t => t.id === globalTask.json.id).speedLimit, 512 * 1024, 'global limit must update existing task');
    });

    await test('invalid task URLs are rejected', async () => {
      const r1 = await request('POST', '/api/tasks', { body: { url: 'file:///C:/Windows/win.ini' } });
      assert.strictEqual(r1.status, 400);
      const r2 = await request('POST', '/api/tasks', { body: {} });
      assert.strictEqual(r2.status, 400);
    });

    await test('WebSocket accepts allowed origins and rejects foreign ones', async () => {
      const ok = await wsProbe(`http://127.0.0.1:${PORT}`);
      assert.strictEqual(ok.gotInitial, true, 'allowed origin should receive initial state');
      const ext = await wsProbe('chrome-extension://abcdefghijklmnopabcdefghijklmnop');
      assert.strictEqual(ext.gotInitial, true, 'extension origin should receive initial state');
      const evil = await wsProbe('https://evil.example');
      assert.strictEqual(evil.gotInitial, false, 'foreign origin must not receive state');
      assert.strictEqual(evil.closed, true, 'foreign origin should be disconnected');
    });

    await test('state survives a server restart (settings + task history)', async () => {
      await srv.stop();
      assert.ok(fs.existsSync(path.join(dataDir, 'downloads.json')), 'downloads.json should exist');
      const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'downloads.json'), 'utf8'));
      const completed = saved.find(t => t.filename === 'evil.bin');
      assert.ok(completed && completed.status === 'completed' && completed.finalPath, 'completed task should be persisted');
      const protectedTask = saved.find(t => t.filename === 'protected.bin');
      assert.ok(protectedTask, 'protected task should be persisted');
      assert.strictEqual(protectedTask.headers.Cookie, 'sid=secret');
      assert.strictEqual(protectedTask.headers['X-Evil'], undefined);
      const inFlight = saved.find(t => t.filename === 'global.bin');
      assert.ok(inFlight);

      srv = startServer(dataDir);
      await waitFor(async () => (await request('GET', '/api/settings')).status === 200, 15000, 'server restart');
      const settings = (await request('GET', '/api/settings')).json;
      assert.strictEqual(settings.speedLimit, 512, 'speed limit should be restored');
      assert.strictEqual(settings.downloadDir, customDownloads, 'downloadDir should be restored');
      assert.strictEqual(settings.defaultThreads, 4);
      const list = (await request('GET', '/api/tasks')).json;
      assert.strictEqual(list.find(t => t.filename === 'evil.bin').status, 'completed');
    });

    console.log(`\nAll ${results.length} server tests passed.`);
  } catch (err) {
    console.error('\nTEST FAILURE:', err && err.stack ? err.stack : err);
    console.error('--- server output ---\n' + srv.getOutput());
    process.exitCode = 1;
  } finally {
    try { await srv.stop(); } catch (e) {}
    dlServer.close();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
  }
})();

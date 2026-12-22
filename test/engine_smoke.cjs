/*
 * FetchX engine smoke tests.
 * Run with the packaged Electron binary acting as Node:
 *   PowerShell: $env:ELECTRON_RUN_AS_NODE='1'; .\dist\FetchX-win32-x64\FetchX.exe test\engine_smoke.cjs
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

function makeData(size) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i++) buf[i] = (i * 31 + (i >> 8) + 7) & 0xff;
  return buf;
}

function startMockServer(data) {
  const stats = { requests: 0 };
  const server = http.createServer((req, res) => {
    stats.requests++;
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname;
    const payload = route === '/cd'
      ? data
      : data;
    if (route === '/auth' && (req.headers.cookie !== 'sid=secret' || req.headers.referer !== 'https://site.example/watch')) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      return res.end('forbidden');
    }

    const headers = {
      'Content-Type': 'application/octet-stream',
      'Accept-Ranges': route === '/trick' ? 'bytes' : (route === '/plain' ? 'none' : 'bytes')
    };
    if (route === '/cd') {
      headers['Content-Disposition'] = 'attachment; filename="..\\\\..\\\\evil.bin"';
    }

    const range = req.headers.range;
    const m = range && /^bytes=(\d+)-(\d*)$/.exec(range);

    if (route === '/trick') {
      // Probe (bytes=0-0) claims Range support; every real chunk request ignores Range and sends 200.
      const isProbe = m && m[1] === '0' && m[2] === '0';
      if (isProbe) {
        const total = payload.length;
        res.writeHead(206, { ...headers, 'Content-Range': `bytes 0-0/${total}`, 'Content-Length': 1 });
        return res.end(Buffer.from([payload[0]]));
      }
      res.writeHead(200, { ...headers, 'Content-Length': payload.length });
      return res.end(payload);
    }

    if (route === '/plain') {
      res.writeHead(200, { ...headers, 'Content-Length': payload.length });
      return res.end(payload);
    }

    // Normal Range-capable route
    if (m) {
      const start = parseInt(m[1], 10);
      const end = m[2] === '' ? payload.length - 1 : Math.min(parseInt(m[2], 10), payload.length - 1);
      if (start >= payload.length || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` });
        return res.end();
      }
      const slice = payload.subarray(start, end + 1);
      res.writeHead(206, {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': slice.length
      });
      return res.end(slice);
    }
    res.writeHead(200, { ...headers, 'Content-Length': payload.length });
    res.end(payload);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, stats, port: server.address().port }));
  });
}

function waitFor(predicate, timeoutMs = 20000, label = 'condition') {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      let ok = false;
      try { ok = predicate(); } catch (e) { return reject(e); }
      if (ok) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error(`Timed out waiting for ${label}`));
      setTimeout(tick, 50);
    };
    tick();
  });
}

function runToCompletion(task) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Task ${task.filename} timed out (status=${task.status})`)), 30000);
    task.once('complete', (info) => { clearTimeout(timer); resolve(info); });
    task.once('error', (err) => { clearTimeout(timer); reject(err); });
    task.start().catch(reject);
  });
}

(async () => {
  const { DownloadTask, probeUrl, sanitizeFilename, sanitizeRequestHeaders } = await import('../src/engine/Downloader.js');
  const { QueueManager } = await import('../src/engine/QueueManager.js');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fetchx-test-'));
  const dest = path.join(tmpRoot, 'dest');
  fs.mkdirSync(dest, { recursive: true });

  const SIZE = 1024 * 1024; // 1 MiB
  const data = makeData(SIZE);
  const { server, stats, port } = await startMockServer(data);
  const base = `http://127.0.0.1:${port}`;
  const results = [];
  const test = async (name, fn) => {
    const t0 = Date.now();
    await fn();
    const ms = Date.now() - t0;
    results.push({ name, ms });
    console.log(`  PASS  ${name} (${ms} ms)`);
  };

  try {
    await test('sanitizeFilename strips traversal and illegal characters', async () => {
      assert.strictEqual(sanitizeFilename('../../evil.exe'), 'evil.exe');
      assert.strictEqual(sanitizeFilename('..\\..\\Windows\\system32\\bad.dll'), 'bad.dll');
      assert.strictEqual(sanitizeFilename('a<b>c:d"e|f?g*h.txt'), 'abcdefgh.txt');
      assert.strictEqual(sanitizeFilename('CON'), '_CON');
      assert.strictEqual(sanitizeFilename('nul.txt'), '_nul.txt');
      assert.strictEqual(sanitizeFilename('trailing. . .'), 'trailing');
      assert.strictEqual(sanitizeFilename(''), 'download');
      assert.strictEqual(sanitizeFilename('..'), 'download');
      assert.strictEqual(sanitizeFilename('../'), 'download');
    });

    await test('probeUrl detects Range support, size and sanitizes Content-Disposition', async () => {
      const info = await probeUrl(`${base}/file.bin`);
      assert.strictEqual(info.supportsRange, true);
      assert.strictEqual(info.totalBytes, SIZE);
      assert.strictEqual(info.filename, 'file.bin');

      const cd = await probeUrl(`${base}/cd`);
      assert.strictEqual(cd.filename, 'evil.bin');
    });

    await test('direct files keep their extension, category and exact contents', async () => {
      for (const [ext,category] of Object.entries({DOCX:'Documents',xlsx:'Documents',csv:'Documents',msix:'Programs',apk:'Programs',iso:'Compressed',zip:'Compressed',avif:'Images',pdf:'Documents',unknown:'General'})) {
        const name = `sample.${ext}`;
        const task = new DownloadTask({id:`sample-${ext}`,url:`${base}/${name}`,destinationDir:dest,threads:2});
        const result = await runToCompletion(task);
        assert.equal(task.media,false);
        assert.equal(task.category,category);
        assert.equal(path.basename(result.path),name);
        assert.ok(fs.readFileSync(result.path).equals(data));
      }
    });

    await test('request headers are sanitized and replayed for protected downloads', async () => {
      assert.deepStrictEqual(sanitizeRequestHeaders({
        Cookie: 'sid=secret',
        referer: 'https://site.example/watch',
        'User-Agent': 'Agent/1.0\r\nX-Injected: yes',
        'X-Evil': '1',
        Accept: 123,
        Origin: ''
      }), {
        Cookie: 'sid=secret',
        Referer: 'https://site.example/watch',
        'User-Agent': 'Agent/1.0 X-Injected: yes'
      });

      const headers = { Cookie: 'sid=secret', Referer: 'https://site.example/watch' };
      const info = await probeUrl(`${base}/auth`, headers);
      assert.strictEqual(info.supportsRange, true);
      assert.strictEqual(info.totalBytes, SIZE);

      const task = new DownloadTask({
        id: 't-auth', url: `${base}/auth`, filename: 'auth.bin', destinationDir: dest,
        threads: 4, headers
      });
      const result = await runToCompletion(task);
      assert.ok(fs.readFileSync(result.path).equals(data), 'protected download differs from source');
      assert.strictEqual(task.headers.Cookie, 'sid=secret');
      assert.strictEqual(task.toJSON().headers.Referer, 'https://site.example/watch');
    });

    await test('1 MiB uses one data request plus a probe and remains byte-exact', async () => {
      const before = stats.requests;
      const task = new DownloadTask({ id: 't-multi', url: `${base}/file.bin`, filename: 'multi.bin', destinationDir: dest, threads: 8 });
      const info = await runToCompletion(task);
      assert.strictEqual(fs.readFileSync(info.path).length, SIZE);
      assert.ok(fs.readFileSync(info.path).equals(data), 'multi-part file differs from source');
      assert.strictEqual(task.chunks.length, 1);
      assert.strictEqual(stats.requests-before,2);
      assert.strictEqual(task.supportsRange, true);
      assert.ok(task.chunks.every(c => c.status === 'completed'));
      assert.strictEqual(task.tempDir && fs.readdirSync(task.tempDir).filter(f => f.startsWith('t-multi_')).length, 0);
    });

    await test('server ignoring Range falls back to a clean single stream (no corruption)', async () => {
      const task = new DownloadTask({ id: 't-trick', url: `${base}/trick`, filename: 'trick.bin', destinationDir: dest, threads: 8 });
      const info = await runToCompletion(task);
      const got = fs.readFileSync(info.path);
      assert.strictEqual(got.length, SIZE, `expected ${SIZE} bytes, got ${got.length}`);
      assert.ok(got.equals(data), 'fallback file differs from source');
      assert.strictEqual(task.supportsRange, false);
      assert.strictEqual(task.chunks.length, 1);
      assert.strictEqual(task.status, 'completed');
    });

    await test('plain non-range server downloads as single stream', async () => {
      const task = new DownloadTask({ id: 't-plain', url: `${base}/plain`, filename: 'plain.bin', destinationDir: dest, threads: 8 });
      const info = await runToCompletion(task);
      assert.ok(fs.readFileSync(info.path).equals(data));
      assert.strictEqual(task.chunks.length, 1);
      assert.strictEqual(task.status, 'completed');
    });

    await test('speed limiter actually throttles throughput', async () => {
      const limitBytes = 200 * 1024; // 200 KB/s
      const task = new DownloadTask({
        id: 't-throttle', url: `${base}/file.bin`, filename: 'throttle.bin', destinationDir: dest,
        threads: 1, speedLimit: limitBytes
      });
      const t0 = Date.now();
      const info = await runToCompletion(task);
      const elapsed = Date.now() - t0;
      assert.ok(fs.readFileSync(info.path).equals(data), 'throttled file differs from source');
      // 1 MiB at 200 KB/s must take well over 3 seconds (allowing for the initial socket buffer burst)
      assert.ok(elapsed >= 3000, `expected throttling, but finished in ${elapsed} ms`);
      assert.ok(elapsed < 15000, `throttled download took unexpectedly long: ${elapsed} ms`);
    });

    await test('pause then resume keeps all bytes and finishes correctly', async () => {
      const task = new DownloadTask({
        id: 't-pause', url: `${base}/file.bin`, filename: 'paused.bin', destinationDir: dest,
        threads: 4, speedLimit: 300 * 1024
      });
      let completed = null;
      task.once('complete', (info) => { completed = info; });
      const run = task.start();
      await waitFor(() => task.downloadedBytes > 100 * 1024, 10000, 'download to make progress');
      task.pause();
      assert.strictEqual(task.status, 'paused');
      await waitFor(() => task._runPromise === null, 5000, 'paused run to settle');
      const atPause = task.downloadedBytes;
      assert.ok(atPause > 0 && atPause < SIZE, `unexpected paused byte count ${atPause}`);
      await new Promise(r => setTimeout(r, 250));
      assert.strictEqual(task.downloadedBytes, atPause, 'no bytes should arrive after pause settled');

      const resumePromise = task.start();
      await waitFor(() => completed !== null, 30000, 'resumed download to complete');
      await resumePromise;
      assert.strictEqual(task.status, 'completed');
      assert.ok(fs.readFileSync(completed.path).equals(data), 'resumed file differs from source');
      await run.catch(() => {});
    });

    await test('cancel only deletes the file the task itself produced', async () => {
      const keepPath = path.join(dest, 'keep.bin');
      fs.writeFileSync(keepPath, 'USERDATA');
      const task = new DownloadTask({ id: 't-cancel', url: `${base}/file.bin`, filename: 'keep.bin', destinationDir: dest, threads: 4 });
      const info = await runToCompletion(task);
      assert.strictEqual(path.basename(info.path), 'keep (1).bin');
      assert.strictEqual(fs.readFileSync(keepPath, 'utf8'), 'USERDATA');
      assert.strictEqual(task.filename, 'keep (1).bin');
      assert.strictEqual(task.toJSON().filePath, info.path);

      task.cancel(true);
      assert.ok(!fs.existsSync(info.path), 'produced file should be deleted');
      assert.strictEqual(fs.readFileSync(keepPath, 'utf8'), 'USERDATA', 'pre-existing file must survive');
      task.cancel(true); // idempotent
    });

    await test('QueueManager sanitizes names, honors destinationDir and persists state', async () => {
      const storeDir = path.join(tmpRoot, 'store');
      const customDest = path.join(tmpRoot, 'custom-dest');
      const qm = new QueueManager({ storagePath: path.join(storeDir, 'downloads.json') });
      const before = stats.requests;
      const added = await qm.addTask({
        url: `${base}/file.bin`,
        filename: '..\\..\\evil.bin',
        category: 'NotACategory',
        destinationDir: customDest,
        threads: 4,
        speedLimit: 0,
        headers: { Cookie: 'sid=abc', Referer: 'https://site.example/page', 'X-Evil': '1' },
        autoStart: true
      });
      assert.strictEqual(added.filename, 'evil.bin');
      assert.strictEqual(added.destinationDir, customDest);

      await waitFor(() => qm.getAllTasks()[0].status === 'completed', 20000, 'queued task to complete');
      assert.ok(stats.requests > before);
      const expected = path.join(customDest, 'evil.bin');
      assert.ok(fs.existsSync(expected), 'expected file in custom destination dir');
      assert.ok(fs.readFileSync(expected).equals(data));
      assert.ok(!fs.existsSync(path.join(tmpRoot, 'evil.bin')), 'must not escape destinationDir');

      qm.flushState();
      const saved = JSON.parse(fs.readFileSync(path.join(storeDir, 'downloads.json'), 'utf8'));
      assert.strictEqual(saved.length, 1);
      assert.strictEqual(saved[0].finalPath, expected);
      assert.strictEqual(saved[0].status, 'completed');
      assert.strictEqual(saved[0].headers.Cookie, 'sid=abc');
      assert.strictEqual(saved[0].headers.Referer, 'https://site.example/page');
      assert.strictEqual(saved[0].headers['X-Evil'], undefined);

      // Global speed limit updates non-custom tasks only
      const paused = await qm.addTask({ url: `${base}/file.bin`, filename: 'later.bin', destinationDir: customDest, autoStart: false, speedLimit: 500 * 1024, speedLimitIsCustom: true });
      assert.strictEqual(paused.speedLimit, 500 * 1024);
      qm.applyGlobalSpeedLimit(128);
      const laterTask = qm.tasks.get(paused.id);
      assert.strictEqual(laterTask.speedLimit, 500 * 1024, 'custom per-task limit must be preserved');
      const plain = await qm.addTask({ url: `${base}/file.bin`, filename: 'plain2.bin', destinationDir: customDest, autoStart: false });
      qm.applyGlobalSpeedLimit(64);
      assert.strictEqual(qm.tasks.get(plain.id).speedLimit, 64 * 1024);

      // Reload from disk: completed task keeps finalPath; in-flight ones come back paused
      qm.tasks.get(plain.id).status = 'downloading';
      qm.flushState();
      const qm2 = new QueueManager({ storagePath: path.join(storeDir, 'downloads.json') });
      const restoredCompleted = qm2.getAllTasks().find(t => t.id === added.id);
      const restoredInflight = qm2.getAllTasks().find(t => t.id === plain.id);
      assert.strictEqual(restoredCompleted.status, 'completed');
      assert.strictEqual(restoredCompleted.finalPath, expected);
      assert.strictEqual(restoredCompleted.headers.Cookie, 'sid=abc');
      assert.strictEqual(restoredInflight.status, 'paused');
    });

    await test('tiny files are not split into empty chunks', async () => {
      const small = makeData(3);
      const srv = http.createServer((req, res) => {
        const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
        if (m) {
          const s = parseInt(m[1], 10);
          const e = m[2] === '' ? small.length - 1 : Math.min(parseInt(m[2], 10), small.length - 1);
          if (s > e || s >= small.length) { res.writeHead(416, { 'Content-Range': `bytes */${small.length}` }); return res.end(); }
          res.writeHead(206, { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${s}-${e}/${small.length}`, 'Content-Length': e - s + 1 });
          return res.end(small.subarray(s, e + 1));
        }
        res.writeHead(200, { 'Content-Length': small.length });
        res.end(small);
      });
      await new Promise(r => srv.listen(0, '127.0.0.1', r));
      try {
        const task = new DownloadTask({ id: 't-tiny', url: `http://127.0.0.1:${srv.address().port}/tiny.bin`, filename: 'tiny.bin', destinationDir: dest, threads: 8 });
        const info = await runToCompletion(task);
        assert.strictEqual(task.chunks.length, 1);
        assert.ok(fs.readFileSync(info.path).equals(small));
      } finally {
        srv.close();
      }
    });

    console.log(`\nAll ${results.length} engine tests passed.`);
  } catch (err) {
    console.error('\nTEST FAILURE:', err && err.stack ? err.stack : err);
    process.exitCode = 1;
  } finally {
    server.close();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
  }
})();

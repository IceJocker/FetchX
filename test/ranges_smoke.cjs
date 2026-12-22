const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const delay = ms => new Promise(r => setTimeout(r, ms));
const hash = b => createHash('sha256').update(b).digest('hex');

(async () => {
  const { DownloadTask } = await import('../src/engine/Downloader.js');
  const { QueueManager } = await import('../src/engine/QueueManager.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'fetchx-ranges-'));
  const storagePath = path.join(dir,'history.json');
  const data = Buffer.alloc(48 * 1024 * 1024 + 29);
  for (let i=0; i<data.length; i++) data[i] = (i * 13 + (i >> 18)) % 251;
  const expected = hash(data);
  const digest = Buffer.from(expected, 'hex').toString('base64');
  let failures = 0;
  let busy = true;
  const requests = [];
  const server = http.createServer((req,res) => {
    const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (!match) return res.writeHead(400).end();
    const a = +match[1], b = +match[2], probe = !a && !b;
    const kind = req.url.slice(1);
    if (!probe) requests.push({kind,a,b,ifRange:req.headers['if-range']});
    const headers = {
      ETag: !probe && kind === 'changed' ? '"new"' : '"version1"',
      'Content-Range':`bytes ${!probe && kind === 'bad' ? a+1 : a}-${b}/${data.length}`,
      'Content-Length': b-a+1,
      'Repr-Digest':`sha-256=:${kind === 'digest' ? Buffer.alloc(32).toString('base64') : digest}:`
    };
    const slice = data.subarray(a,b+1);
    if (kind === 'busy' && busy && !probe) return res.writeHead(429,{'Retry-After':'10'}).end();
    if (kind === 'retry' && !probe && failures < 2) {
      if (++failures === 2) return res.writeHead(503,{'Retry-After':'1'}).end();
      res.writeHead(206,headers);
      res.write(slice.subarray(0,65000));
      return setTimeout(() => res.destroy(),15);
    }
    res.writeHead(206,headers);
    if (kind === 'adaptive' && !probe) {
      // Fixed per-connection rate: new workers should add measurable throughput.
      let offset = 0;
      const tick = setInterval(() => {
        res.write(slice.subarray(offset,offset+65536));
        offset += 65536;
        if (offset >= slice.length) { clearInterval(tick); res.end(); }
      }, 35);
      res.on('close', () => clearInterval(tick));
      return;
    }
    if (kind === 'split' && !probe && !a) {
      res.write(slice.subarray(0,65536));
      return setTimeout(() => res.end(slice.subarray(65536)),650);
    }
    res.end(slice);
  });
  await new Promise(r => server.listen(0,'127.0.0.1',r));
  const config = name => ({ id:name, filename:`${name}.bin`, destinationDir:dir, threads:3,
    url:`http://127.0.0.1:${server.address().port}/${name}` });
  async function run(name) {
    const task = new DownloadTask(config(name));
    task.on('error',()=>{});
    await task.start();
    return task;
  }
  try {
    const unit = 1024*1024;
    const policy = new DownloadTask({...config('policy'),threads:16});
    policy.supportsRange = true;
    for (const [mib,parts] of [[1,1],[2,2],[6,2],[12,4],[20,4],[99,4],[100,4],[256,6],[1024,8]]) {
      policy.totalBytes = mib*unit;
      policy.initChunks();
      assert.equal(policy.chunks.length,parts);
      assert.equal(policy.chunks.reduce((n,c)=>n+c.total,0),policy.totalBytes);
    }
    policy.speedLimit = 128*1024;
    policy.initChunks();
    assert.equal(policy.chunks.length,1);
    console.log('PASS adaptive connection tiers from 1 MiB to 1 GiB and low rate cap');
    const adaptive = new DownloadTask({...config('adaptive'),threads:6});
    const limits = new Set();
    let peak = 0;
    adaptive.on('update', s => {if (s.workerLimit) limits.add(s.workerLimit);});
    adaptive.on('update', s => {
      peak = Math.max(peak,s.chunks.filter(c => c.status === 'downloading').length);
    });
    adaptive.on('error',()=>{});
    await adaptive.start();
    assert.equal(adaptive.status,'completed',adaptive.errorMessage);
    assert.equal(adaptive.sha256,expected);
    assert.deepEqual([...limits],[4,6]);
    assert.equal(peak,6);
    assert.ok(adaptive.chunks.every(c => c.worker < 6));
    assert.equal(adaptive.requestSize({total:20*unit, rate:unit, latency:0},20*unit),2*unit);
    assert.equal(adaptive.requestSize({total:20*unit, rate:unit, latency:250},20*unit),4*unit);
    assert.equal(adaptive.requestSize({total:20*unit, rate:100*unit, latency:0},20*unit),8*unit);
    console.log('PASS live expansion 4 -> 6 workers, adaptive request sizes, checksum and manual ceiling');
    const flat = new DownloadTask({...config('flat'),threads:8});
    Object.assign(flat,{plan:{max:8},workerLimit:4,totalBytes:100*unit,downloadedBytes:0,
      speed:unit,nextAdjustment:0,expandWorkers:()=>{},chunks:[{status:'idle'}]});
    flat.adjustWorkers(2000);
    assert.equal(flat.workerLimit,6);
    flat.adjustWorkers(4000);
    assert.equal(flat.workerLimit,4);
    flat.adjustWorkers(6000);
    assert.equal(flat.workerLimit,4);
    console.log('PASS flat throughput rolls back extra workers and delays the next trial');
    const [split,retry] = await Promise.all([run('split'),run('retry')]);
    for (const task of [split,retry]) {
      assert.equal(task.status,'completed',task.errorMessage);
      assert.equal(task.sha256,expected);
      assert.equal(hash(fs.readFileSync(task.finalPath)),expected);
      assert.ok(task.chunks.every(c => c.httpStatus === 206 && c.ip === '127.0.0.1' && c.protocol === 'HTTP/1.1'));
    }
    assert.ok(split.chunks.length > split.threads);
    const count = requests.filter(r => r.kind === 'split').length;
    assert.ok(count < 24, `expected fewer requests than fixed 2 MiB blocks, saw ${count}`);
    assert.equal(retry.workerLimit,1);
    console.log(`PASS slow worker assisted with ${count} total range requests; concurrency reduced on 503`);
    assert.equal(retry.chunks.reduce((n,c) => n + (c.retries || 0), 0), 2);
    const interrupted = requests.find(r => r.kind === 'retry');
    assert.ok(requests.some(r => r.kind === 'retry' && r.a === interrupted.a + 65000), 'retry starts at the first missing byte');
    let next = 0;
    for (const {a,b} of requests.filter(r => r.kind === 'split').sort((x,y)=>x.a-y.a)) {
      assert.equal(a,next);
      next = b+1;
    }
    assert.equal(next,data.length);
    console.log(`PASS concurrent 48 MiB transfers, ${split.chunks.length} segments, exact coverage, disconnect, HTTP 503, retries and hashes`);
    const throttled = new DownloadTask(config('busy'));
    throttled.on('error',()=>{});
    const running = throttled.start();
    for (let i=0;i<100 && !throttled.retryAfter;i++) await delay(20);
    assert.ok(throttled.retryAfter > Date.now()+5000);
    await delay(750);
    assert.ok(requests.filter(r => r.kind === 'busy').length <= 3);
    const pausedAt = Date.now();
    throttled.pause();
    await running;
    assert.ok(Date.now()-pausedAt < 1500);
    assert.equal(throttled.status,'paused');
    busy = false;
    await throttled.start();
    assert.equal(throttled.sha256,expected);
    console.log('PASS HTTP 429 Retry-After, immediate pause during backoff, clean resume');
    for (const [name, pattern] of [['bad',/Content-Range/],['changed',/validator/],['digest',/SHA-256/]]) {
      const t = await run(name);
      assert.equal(t.status,'error');
      assert.match(t.errorMessage,pattern);
      assert.equal(fs.existsSync(t.getFilePath()),false);
      console.log(`PASS refused ${name} without publishing a file`);
    }
    const first = new QueueManager({storagePath});
    const added = await first.addTask({...config('resume'),speedLimit:1024*1024});
    const original = first.tasks.get(added.id);
    for (let i=0;i<200 && original.downloadedBytes < 128000;i++) await delay(25);
    first.pauseTask(added.id);
    await original._runPromise;
    assert.ok(original.downloadedBytes > 0);
    first.flushState();
    const restored = new QueueManager({storagePath}).tasks.get(added.id);
    assert.equal(restored.status,'paused');
    const previous = requests.length;
    restored.speedLimit = 0;
    await restored.start();
    assert.equal(restored.status,'completed',restored.errorMessage);
    const remaining = requests.slice(previous);
    assert.ok(remaining.every(r => r.ifRange === '"version1"'));
    assert.equal(remaining.reduce((sum,r) => sum+r.b-r.a+1,0),data.length-original.downloadedBytes);
    assert.equal(hash(fs.readFileSync(restored.finalPath)),expected);
    console.log('PASS restored ranges from disk, downloaded only remaining bytes, matched SHA-256');
  } finally {
    server.close();
    fs.rmSync(dir,{recursive:true,force:true});
  }
})().catch(err => {console.error(err); process.exitCode = 1;});

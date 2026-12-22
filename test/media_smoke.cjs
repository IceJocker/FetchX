// Requires install-media.ps1. Generates and downloads a local test pattern.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

(async () => {
  const { DownloadTask } = await import('../src/engine/Downloader.js');
  const { mediaProgress, detectSubtitles, subtitleChoice } = await import('../src/engine/Media.js');
  assert.equal(subtitleChoice({code:'../all'}),null);
  assert.equal(subtitleChoice({code:'all'}),null);
  const sample = new DownloadTask({id:'tracks', filename:'tracks.mp4',destinationDir:os.tmpdir(),url:'https://example.org/test.m3u8'});
  sample.status = 'connecting';
  const line = mediaProgress(sample);
  line('FXMETA [{"format_id":"616","tbr":4245.703,"acodec":"none"},{"format_id":"140","filesize":7543254,"vcodec":"none"}]|{"duration":466,"filesize_approx":7543254}');
  line('FXFRAG ["616",86,0,2,200,200,true]');
  line('FXFRAG ["616",86,0,1,50,100,false]');
  line('FX 712 NA 1525 712 0 86 downloading 616');
  assert.deepEqual(sample.mediaTracks[0].completed,[2]);
  assert.equal(sample.mediaTracks[0].active[0].bytes,50);
  assert.equal(sample.mediaTracks[1].label,'Audio');
  assert.ok(sample.totalBytes > 240000000 && sample.toJSON().estimated);
  line('FX 80000000 NA 3000000 200000000 34 86 downloading 616');
  assert.equal(sample.totalBytes,207543254);
  assert.ok(sample.eta && sample.toJSON().mediaStep.includes('34/86'));
  line('FX 201000000 201000000 NA NA NA NA finished 616');
  line('FX 1024 7543254 NA NA NA NA downloading 140');
  assert.equal(sample.downloadedBytes,201001024);
  assert.equal(sample.totalBytes,208543254);
  assert.equal(sample.estimated,false);
  console.log('PASS combined video/audio estimates, fragment progress and track transition');
  const ffmpeg = path.join(process.env.LOCALAPPDATA, 'FetchX/media/Scripts/ffmpeg.exe');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fetchx-media-'));
  let active = 0, peak = 0;
  const server = http.createServer((req, res) => {
    const file = path.join(tmp, path.basename(req.url));
    if (!fs.existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : file.endsWith('.vtt') ? 'text/vtt' : 'video/mp2t' });
    if (!file.endsWith('.ts')) return res.end(fs.readFileSync(file));
    peak = Math.max(peak, ++active);
    const content = fs.readFileSync(file);
    res.write(content.subarray(0,1024));
    setTimeout(() => { active--; res.end(content.subarray(1024)); }, 120);
  });
  try {
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '24', '-c:v', 'libx264', '-g', '10',
      '-c:a', 'aac', '-hls_time', '1', '-hls_list_size', '0', '-f', 'hls', 'index.m3u8'], { cwd: tmp });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const task = new DownloadTask({ id: 'sample', filename: 'result.mp4', destinationDir: tmp,
      url: `http://127.0.0.1:${server.address().port}/index.m3u8` });
    task.on('error', () => {});
    const updates = [];
    task.on('update', state => { if (state.status === 'downloading') updates.push(state); });
    const start = Date.now();
    await task.start();
    const parallelTime = Date.now() - start, parallelPeak = peak;
    assert.equal(task.status, 'completed', task.errorMessage);
    assert.ok(updates.some(s => s.downloadedBytes && s.totalBytes));
    assert.ok(peak > 1 && peak <= 8, `peak fragment requests: ${peak}`);
    const observed = Math.max(...updates.map(s => s.mediaTracks?.[0]?.active.length || 0));
    console.log('Observed concurrent fragment progress:', observed);
    assert.ok(observed > 1 && observed <= 8);
    assert.equal(task.mediaTracks[0].prefix,24);
    for (const [id,threads,speedLimit] of [['serial',1,0],['limited',8,1024*1024]]) {
      peak = 0;
      const other = new DownloadTask({id,threads,speedLimit,filename:`${id}.mp4`,destinationDir:tmp,url:task.url});
      other.on('error',()=>{});
      const then = Date.now();
      await other.start();
      assert.equal(other.status,'completed',other.errorMessage);
      assert.equal(peak,1);
      assert.ok(fs.readFileSync(task.finalPath).equals(fs.readFileSync(other.finalPath)));
      console.log(`PASS ${id} ${Date.now()-then} ms vs parallel ${parallelTime} ms (peak ${parallelPeak}), identical MP4`);
    }
    execFileSync(ffmpeg, ['-v', 'error', '-xerror', '-i', task.finalPath, '-map', '0:v', '-map', '0:a', '-f', 'null', '-']);
    console.log('PASS: local HLS playlist -> playable MP4 with video and audio');
    fs.writeFileSync(path.join(tmp,'sub.vtt'),'WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nFetchX test caption\n\n');
    fs.writeFileSync(path.join(tmp,'master.m3u8'),`#EXTM3U
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="sub.vtt"
#EXT-X-STREAM-INF:BANDWIDTH=250000,RESOLUTION=160x120,SUBTITLES="subs"
index.m3u8
`);
    const url = task.url.replace('index.m3u8','master.m3u8');
    const languages = await detectSubtitles(url);
    assert.ok(languages.some(l => l.code === 'en' && !l.auto),JSON.stringify(languages));
    const video = new DownloadTask({id:'caption',filename:'caption.mp4',destinationDir:tmp,url,metadata:{subtitle:{code:'en'}}});
    video.on('error',()=>{});
    await video.start();
    assert.equal(video.status,'completed',video.errorMessage);
    assert.equal(video.subtitlePath,path.join(tmp,'caption.en.srt'),video.subtitleMessage);
    assert.match(fs.readFileSync(video.subtitlePath,'utf8'),/FetchX test caption/);
    console.log('PASS local subtitle discovery, VTT conversion and matching SRT');
  } finally {
    server.close();
    fs.rmSync(tmp, { force: true, recursive: true });
  }
})().catch(err => { console.error(err); process.exitCode = 1; });

// Run with Electron, not Node. Never register a URL handler or touch production data.
const { app, BrowserWindow, session, screen, shell } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fetchx-windows-'));
app.setPath('userData', tmp);
app.setAsDefaultProtocolClient = () => false;
process.env.FETCHX_DATA_DIR = tmp;
process.env.FETCHX_DISABLE_NATIVE_HOST_SYNC = '1';
process.argv.push('--hidden');
const wait = ms => new Promise(r => setTimeout(r,ms));
async function until(fn, description) {
  for (let i=0;i<150;i++) {
    const value = await fn();
    if (value) return value;
    await wait(80);
  }
  throw new Error(`Timeout: ${description}`);
}
const windows = () => BrowserWindow.getAllWindows();
const panels = () => windows().filter(w => w.webContents.getURL().endsWith('progress.html'));
const js = (win, code) => win.webContents.executeJavaScript(code);
const data = Buffer.alloc(4*1024*1024, 42);
const server = http.createServer((req,res) => {
  const [,a,b] = /bytes=(\d+)-(\d+)/.exec(req.headers.range);
  const bytes = data.subarray(+a,+b+1);
  res.writeHead(206, {'Content-Range':`bytes ${a}-${b}/${data.length}`, 'Content-Length':bytes.length, ETag:'"stable"'});
  res.end(bytes);
});
(async () => {
  await app.whenReady();
  let pings = 0;
  shell.beep = () => { pings++; };
  session.defaultSession.webRequest.onBeforeRequest((details, done) => done({cancel: !/^(http|ws):\/\/127\.0\.0\.1:/.test(details.url)}));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const probe = http.createServer();
  await new Promise(r => probe.listen(0, '127.0.0.1', r));
  process.env.PORT = String(probe.address().port);
  await new Promise(r => probe.close(r));
  // Load the app in this isolated instance after Electron is ready.
  require('../electron/main.cjs');
  const base = `http://127.0.0.1:${process.env.PORT}`;
  const post = async (route, body={}) => (await fetch(base + '/api/' + route, {
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)
  })).json();
  const dashboard = await until(() => windows().find(w => w.webContents.getURL() === base + '/'), 'dashboard');
  assert.equal(dashboard.isVisible(),false);
  await post('settings',{downloadDir:tmp});
  const other = new BrowserWindow({width:800,height:650,show:true});
  other.focus();
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const selection = await post('tasks',{url:'https://www.youtube.com/watch?v=dxTmPbhjsLw',
    filename:'Video.mp4',media:true,quality:720,showProgress:true});
  assert.ok(selection.promptData);
  const save = await until(() => windows().find(w => w.isVisible() && w.webContents.getURL().includes('?prompt')), 'video save prompt');
  assert.equal(screen.getDisplayMatching(save.getBounds()).id,display.id);
  await until(() => save.isFocused() && !save.isAlwaysOnTop(),'save prompt in foreground with normal stacking');
  assert.equal(dashboard.isVisible(),false);
  other.destroy();
  console.log('PASS save prompt takes focus above another window and releases always-on-top');
  assert.equal(await js(save,'infoQuality.value'),'720');
  assert.equal(await js(save,`document.getElementById('subtitle-group').hidden`),false);
  await js(save,`{
    const normalFetch=window.fetch;
    window.fetch=(url,options)=>url==='/api/subtitles'
      ? Promise.resolve(Response.json({languages:[{name:'English',code:'en',auto:false},{name:'Hindi',code:'hi',auto:true}]}))
      : normalFetch(url,options);
    detectButton.click();
  }`);
  await until(() => js(save,`subtitleSelect.options.length===3`),'subtitle language options');
  await js(save,'subtitleSelect.selectedIndex=2');
  await js(save,`new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`);
  assert.ok(await js(save,`detectButton.getBoundingClientRect().bottom < innerHeight && getComputedStyle(infoModal).opacity === '1'`));
  if (process.env.FETCHX_TEST_SCREEN) fs.writeFileSync(process.env.FETCHX_TEST_SCREEN+'.save.png',(await save.capturePage()).toPNG());
  assert.equal(await js(save,'infoRangeBadge.textContent'),'Up to 8 fragments');
  assert.equal(await js(save,`infoSpeedLimit.value=500;infoSpeedLimit.dispatchEvent(new Event('input'));infoRangeBadge.textContent`),'1 media worker');
  await js(save,`infoSpeedLimit.value='';infoSpeedLimit.dispatchEvent(new Event('input'))`);
  assert.equal(panels().length,0);
  await js(save,`infoDestDir.value=${JSON.stringify(tmp)}; submitDownloadTask(false)`);
  await until(() => save.isDestroyed(),'save confirmed');
  const [entry] = await (await fetch(base+'/api/tasks')).json();
  assert.equal(entry.destinationDir,tmp);
  assert.equal(entry.quality,720);
  assert.deepEqual(entry.subtitle,{code:'hi',auto:true});
  global.showProgress(entry.id);
  const video = await until(() => panels().find(w => w.isVisible()),'compact media window');
  await until(() => js(video,'task?.media && el("extra").hidden'), 'no empty segment area');
  await js(video,`update({...task,status:'downloading',estimated:true,downloadedBytes:80000000,totalBytes:207543254,mediaStep:'Track 1/2 · Fragment 34/86',speed:3000000,eta:43,
    mediaTracks:[{label:'Video',bytes:80000000,size:200000000,count:86,prefix:33,completed:[35],
      active:[{n:34,bytes:800,total:1000},{n:36,bytes:600,total:1000}]},
      {label:'Audio',bytes:0,size:7543254,exact:true,count:0,active:[],completed:[]}]})`);
  await wait(250);
  assert.ok(video.getSize()[1] < 390);
  assert.ok(await js(video,`el('type').textContent.includes('2 active fragments') && el('tracks').width > 100 && document.querySelectorAll('main > canvas').length === 1`));
  assert.ok(await js(video,`el('fileIcon').textContent.includes('MP4') && el('percent').textContent.includes('38.5%') && document.body.scrollWidth <= innerWidth && document.body.scrollHeight <= innerHeight+1`));
  if (process.env.FETCHX_TEST_SCREEN) fs.writeFileSync(process.env.FETCHX_TEST_SCREEN+'.media.png',(await video.capturePage()).toPNG());
  video.close();
  console.log('PASS video save prompt, quality, custom directory, media icon, compact panel and estimated progress');
  const url = `http://127.0.0.1:${server.address().port}/package.iso`;
  await post('intercept',{url});
  const prompt = await until(() => windows().find(w => w.isVisible() && w.webContents.getURL().includes('?prompt')), 'file info');
  assert.equal(await js(prompt, 'document.querySelector("#info-url").value'),url);
  assert.equal(await js(prompt,`document.getElementById('subtitle-group').hidden`),true);
  assert.equal(dashboard.isVisible(),false);
  await js(prompt, 'document.querySelector("#info-speed-limit").value=320; submitDownloadTask(true)');
  const first = await until(() => panels().find(w => w.isVisible()), 'first panel');
  await until(() => js(first,'document.querySelectorAll("tbody tr").length === 2 && task.threads === 8'), 'two initial workers with eight allowed');
  assert.equal(first.getParentWindow(),null);
  assert.equal(dashboard.isVisible(),false);
  const id = await js(first,'task.id');
  assert.ok(await js(first,`(() => {
    const original = task;
    update({...original, totalBytes:0, status:'downloading'});
    const unknown = el('overall').classList.contains('unknown') && !el('overall').hasAttribute('aria-valuenow');
    update({...original, status:'paused', downloadedBytes:100, totalBytes:400});
    const quarter = Math.abs(el('fill').offsetWidth / el('overall').offsetWidth - .25) < .002;
    update({...original, status:'completed', totalBytes:0});
    const full = el('fill').offsetWidth === el('overall').offsetWidth;
    update(original);
    return unknown && quarter && full && el('overall').offsetHeight === 13 && document.body.scrollWidth <= innerWidth;
  })()`));
  await js(first,'document.querySelector("#limit").value=256; document.querySelector("#limiter").requestSubmit()');
  await until(() => global.downloadState(id).speedLimit === 256 * 1024,'live speed limit');
  assert.ok(await js(first,'[...document.querySelectorAll("#map div")].every((node,i) => Math.abs(parseFloat(node.style.left) - task.chunks[i].start * 100 / task.totalBytes) < 0.001)'));
  await js(first,'document.querySelector("#graph").click()');
  await wait(750);
  if (process.env.FETCHX_TEST_SCREEN) fs.writeFileSync(process.env.FETCHX_TEST_SCREEN,(await first.capturePage()).toPNG());
  await js(first,'document.querySelector("#details").click()');
  assert.ok(await js(first,'document.querySelector("#extra").hidden'));
  await js(first,'document.querySelector("#pause").click()');
  await until(() => js(first,'task.status === "paused"'), 'pause');
  await js(first,'document.querySelector("#pause").click()');
  await until(() => js(first,'task.status === "downloading"'), 'resume');
  first.minimize();
  await until(() => first.isMinimized(), 'minimized');
  first.close();
  await until(() => panels().length === 0,'panel closed');
  const before = global.downloadState(id).downloadedBytes;
  await until(() => global.downloadState(id).downloadedBytes > before,'background activity');
  global.showProgress(id);
  global.showProgress(id);
  const second = await post('tasks',{url,filename:'second.bin',destinationDir:tmp,threads:2,speedLimit:420});
  await until(() => panels().length === 2 && panels().every(w => w.isVisible()), 'two unique panels');
  assert.equal(dashboard.isVisible(),false);
  await js(panels()[0],'document.querySelector("#manager").click()');
  await until(() => dashboard.isVisible(),'open manager');
  await until(() => js(dashboard,`document.querySelector('.file-cell svg[aria-label="MP4 Videos"]') !== null`),'manager file icon');
  dashboard.close();
  assert.ok(!dashboard.isVisible());
  const target = panels().find(w => w.getTitle().includes('package.iso'));
  assert.ok(target);
  await js(target,'window.confirm=()=>true; document.querySelector("#cancel").click()');
  await until(() => !global.downloadState(id) && panels().length === 1,'cancel just one task');
  const existing = panels()[0];
  assert.equal(pings,0);
  existing.minimize();
  await until(() => existing.isMinimized(),'second minimized');
  await post(`tasks/${second.id}/limit`,{speedLimit:0});
  await until(() => existing.isFocused() && !existing.isMinimized() && !existing.isAlwaysOnTop() &&
    js(existing,`task.status==='completed' && el('pause').textContent==='Open File'`),'original window restored on completion');
  assert.equal(windows().length,2);
  assert.equal(pings,1);
  assert.ok(!dashboard.isVisible());
  existing.close();
  await until(() => existing.isDestroyed(),'progress closed');
  global.showCompletion(global.downloadState(second.id));
  assert.equal(pings,2);
  console.log('PASS native completion ping with minimized and closed windows');
  assert.equal(windows().length,1);
  console.log('PASS completion raises the original window only; closed windows stay closed');
  console.log('PASS independent prompt, progress, graph, details, pause/resume, minimize, close, reopen, deduplication, simultaneous tasks, manager');
  app.exit(0);
})().catch(err => { console.error(err); app.exit(1); });

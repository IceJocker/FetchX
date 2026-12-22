'use strict';
const el = id => document.getElementById(id);
const run = window.desktop.run;
const labels = { queued:'Queued', idle:'Pending', connecting:'Connecting', downloading:'Receiving data',
  assembling:'Verifying and assembling', completed:'Completed', error:'Failed', retrying:'Retrying', paused:'Paused' };
const colors = { completed:'green', downloading:'blue', connecting:'blue', paused:'paused', retrying:'retry', error:'error' };
const color = status => `var(--${colors[status] || 'muted'})`;
const bytes = n => {
  if (!Number.isFinite(n)) return '—';
  const i = Math.min(5, Math.floor(Math.log2(Math.max(n, 1)) / 10));
  return `${(n / 1024 ** i).toFixed(i ? 2 : 0)} ${['B','KiB','MiB','GiB','TiB','PiB'][i]}`;
};
const duration = seconds => [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, Math.floor(seconds) % 60]
  .map(v => String(v).padStart(2, '0')).join(':');
const integer = n => n.toLocaleString('en-US');
function text(node, value) {
  if (typeof node === 'string') node = el(node);
  if (node.textContent !== value) node.textContent = value;
}
let task, selected, lastLimit, lastUpdate;
const views = new Map();
const samples = [];

function drawTracks() {
  const tracks = task.mediaTracks || [];
  const canvas = el('tracks');
  const hidden = !tracks.some(f => f.count);
  const changed = canvas.hidden !== hidden;
  canvas.hidden = hidden;
  if (hidden) return changed;
  const fullWidth = canvas.width = Math.round(canvas.clientWidth * devicePixelRatio);
  const height = canvas.height = Math.round(canvas.clientHeight * devicePixelRatio);
  const ctx = canvas.getContext('2d');
  const hue = task.status === 'paused' ? '#b9a4f9' : task.status === 'error' ? '#ff7777' : '#43afff';
  // A single manifest map; use byte weights only when every size is known.
  const known = tracks.every(f => f.size > 0);
  const weights = tracks.map(f => known ? f.size : f.count || 1);
  const sum = weights.reduce((a,b) => a+b,0);
  let offset = 0;
  const spans = [];
  tracks.forEach((track, i) => {
    const { count, prefix, active, completed, finished, size } = track;
    const width = fullWidth * weights[i] / sum;
    spans.push({offset,width,track});
    ctx.setTransform(1,0,0,1,offset,0);
    offset += width;
    const pct = finished ? 100 : size ? Math.min(99.9, track.bytes / size * 100) : 0;
    if (!count) {
      ctx.fillStyle = finished ? '#43d6a1' : hue;
      ctx.fillRect(0,0,width*pct/100,height);
      return;
    }
    // Fragments occupy equal slots in manifest order. The Total bar uses bytes.
    const unit = width / count;
    ctx.fillStyle = '#43d6a1';
    ctx.fillRect(0,0,unit*prefix,height);
    for (const n of completed) ctx.fillRect((n-1)*unit,0,unit,height);
    for (const part of active) {
      const left = (part.n-1)*unit;
      ctx.fillStyle = '#24506f';
      ctx.fillRect(left,0,unit,height);
      ctx.fillStyle = hue;
      if (part.total) ctx.fillRect(left,0,unit*Math.min(1,part.bytes/part.total),height);
      else ctx.fillRect(left,0,unit,2);
    }
    ctx.fillStyle = '#0f141c';
    if (unit >= 3) for (let n=1;n<count;n++) ctx.fillRect(Math.floor(n*unit),0,1,height);
  });
  canvas.onmousemove = event => {
    const x = event.offsetX * fullWidth / canvas.clientWidth;
    const span = spans.find(s => x < s.offset+s.width) || spans.at(-1);
    const {count,active,prefix,completed,bytes:received,size} = span.track;
    if (!count) {
      canvas.title = `${bytes(received)} / ${size ? bytes(size) : 'unknown'}`;
      return;
    }
    const n = Math.min(count,1+Math.floor((x-span.offset)*count/span.width));
    const part = active.find(p => p.n === n);
    const detail = part ? `${bytes(part.bytes)}${part.total ? ' / '+bytes(part.total) : ''}` :
      n <= prefix || completed.includes(n) ? 'Received' : 'Pending';
    canvas.title = `Fragment ${n}/${count} · ${detail}`;
  };
  return changed;
}

function connections(t) {
  const list = t.chunks;
  el('grid').hidden = el('inspect').hidden = !!t.media || !list.length;
  el('map').hidden = document.querySelector('.legend').hidden = !t.totalBytes || !list.length;
  el('empty').hidden = !!list.length && !!t.totalBytes;
  text('empty', list.length ? 'The server has not supplied a file size. A byte map will appear when the size is known.' : 'Waiting for file metadata…');
  const active = list.filter(c => ['connecting','downloading'].includes(c.status)).length;
  const completed = list.filter(c => c.status === 'completed').length;
  const target = t.workerLimit ? ` · Auto target: ${t.workerLimit}` : '';
  text('count', t.media ? '' : `${active} active${target} · ${t.threads} max · ${completed} / ${list.length} complete`);
  const ids = new Set(list.map(c => c.id));
  for (const [id, view] of views) if (!ids.has(id)) {
    view.row.remove(); view.bar.remove(); views.delete(id);
  }
  if (!ids.has(selected)) selected = list[0]?.id;
  for (const c of list) {
    if (!views.has(c.id)) {
      const row = el('rows').insertRow();
      for (let i = 0; i < 9; i++) row.insertCell();
      const bar = el('map').appendChild(document.createElement('div'));
      bar.appendChild(document.createElement('i'));
      row.tabIndex = 0;
      row.onclick = bar.onclick = () => { selected = c.id; connections(task); };
      row.onkeydown = e => { if (e.key === 'Enter') row.click(); };
      views.set(c.id, { row, bar });
    }
    const { row, bar } = views.get(c.id);
    const pct = c.total ? Math.min(100, c.downloaded / c.total * 100) : 0;
    const status = c.status;
    const host = c.host || new URL(t.url).host;
    const span = `${integer(c.start)} – ${c.total ? integer(c.end) : 'unknown'}`;
    const request = c.requestEnd != null && t.supportsRange ? ` · Request: ${integer(c.requestStart)}–${integer(c.requestEnd)}` : '';
    const detail = `Worker ${(c.worker ?? c.id) + 1} · Segment ${c.id + 1} · ${host} · ${c.ip || 'IP unavailable'} · ${c.protocol || 'Awaiting response'} ${c.httpStatus || ''} · Retries: ${c.retries || 0}${request}${c.message ? ' · ' + c.message : ''}`;
    const cells = [`${(c.worker ?? c.id) + 1}.${c.id + 1}`, host, integer(c.start), c.total ? integer(c.end) : '—',
      bytes(c.downloaded), c.total ? bytes(c.total) : '—', c.total ? pct.toFixed(1) + '%' : '—',
      c.speed ? bytes(c.speed) + '/s' : '—', labels[status] || status];
    if (!el('extra').hidden) cells.forEach((value, i) => text(row.cells[i], value));
    row.title = detail;
    row.cells[8].style.color = color(status);
    row.classList.toggle('selected', c.id === selected);
    if (c.id === selected) text('inspect', detail);
    if (!t.totalBytes) continue;
    bar.title = `${span} bytes · ${cells[6]} · ${cells[8]}`;
    bar.style.left = 100 * c.start / t.totalBytes + '%';
    bar.style.width = 100 * c.total / t.totalBytes + '%';
    bar.style.background = ['paused','retrying','error'].includes(status) ? color(status) : 'var(--pending)';
    bar.firstChild.style.width = `${pct}%`;
    bar.firstChild.style.background = ['downloading','connecting'].includes(status) ? color(status) : 'var(--green)';
  }
}

function draw() {
  if (el('chart').hidden || !task) return;
  const canvas = el('history'), w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = w * devicePixelRatio; canvas.height = h * devicePixelRatio;
  const ctx = canvas.getContext('2d');
  ctx.scale(devicePixelRatio, devicePixelRatio);
  const max = Math.max(1, task.averageSpeed || 0, ...samples.map(s => s.speed));
  const y = speed => h - 2 - speed / max * (h - 5);
  ctx.strokeStyle = '#2a394a';
  ctx.fillStyle = '#253143';
  for (let i = 0; i <= 4; i++) ctx.fillRect(0, i * (h - 1) / 4, w, 1);
  ctx.beginPath();
  for (const s of samples) ctx.lineTo(w - (samples.at(-1).time - s.time) * w / 60000, y(s.speed));
  ctx.strokeStyle = '#43afff'; ctx.lineWidth = 2; ctx.stroke();
  ctx.beginPath(); ctx.setLineDash([5,4]); ctx.strokeStyle = '#43d6a1'; ctx.lineWidth = 1;
  ctx.moveTo(0, y(task.averageSpeed || 0)); ctx.lineTo(w, y(task.averageSpeed || 0)); ctx.stroke();
  text('peak', `60 s  ·  Dashed: average  ·  Peak ${bytes(task.peakSpeed || 0)}/s`);
}

function update(t) {
  if (!t) return;
  lastUpdate = Date.now();
  const done = t.status === 'completed';
  const initial = !task;
  if (task?.filename !== t.filename || initial) el('fileIcon').innerHTML = fileIcon(t);
  if (initial && t.media) el('details').hidden = el('extra').hidden = true;
  const approx = t.estimated && !done ? '≈ ' : '';
  const total = t.totalBytes || (done ? t.downloadedBytes : 0);
  const ratio = done ? 100 : total ? Math.max(0, Math.min(approx ? 99.9 : 100, 100 * t.downloadedBytes / total)) : 0;
  const percent = done ? '100%' : !total ? '—' : ratio > 0 && ratio < .1 ? '<0.1%' : approx +
    `${Math.min(ratio < 100 ? 99.9 : 100, ratio).toFixed(1)}%`;
  const overall = el('overall');
  const unknown = !total && ['connecting','downloading'].includes(t.status);
  overall.classList.toggle('unknown', unknown);
  if (total || done) overall.setAttribute('aria-valuenow', ratio);
  else overall.removeAttribute('aria-valuenow');
  overall.setAttribute('aria-valuetext', total || done ? percent : 'Size unknown');
  el('fill').style.background = unknown ? '' : color(t.status);
  el('fill').style.width = unknown ? '' : `${ratio}%`;
  task = t;
  document.title = `${percent}  ${t.filename} — FetchX`;
  for (const [key, value] of Object.entries({ name:t.filename, url:t.url, path:t.filePath })) {
    text(key, value); el(key).title = value;
  }
  const active = t.mediaTracks?.reduce((n,f) => n+f.active.length,0);
  const ext = t.filename.split('.').pop().toUpperCase();
  text('type', t.media ? ['MP4', active && t.status === 'downloading' ? `${active} active fragments` : ''].filter(Boolean).join(' · ') :
    t.contentType && t.contentType !== 'application/octet-stream' ? t.contentType : t.filename.includes('.') ? ext : 'File');
  const step = t.mediaStep === 'Finalizing MP4' ? 'Finalizing file' :
    t.mediaStep === 'Downloading subtitles' ? t.mediaStep : '';
  text('status', step && t.status === 'downloading' ? step : labels[t.status] || t.status);
  el('status').style.color = color(t.status);
  text('percent', percent);
  text('received', bytes(t.downloadedBytes)); text('size', total || done ? approx + bytes(total) : 'Unknown');
  el('received').title = `${integer(t.downloadedBytes)} bytes`;
  el('size').title = total || done ? `${approx}${integer(total)} bytes` : 'Unknown';
  text('left', total || done ? approx + bytes(Math.max(0,total - t.downloadedBytes)) : '—');
  text('rate', bytes(t.speed) + '/s'); text('avg', bytes(t.averageSpeed || 0) + '/s');
  text('eta', t.eta ? duration(t.eta) : '—'); text('elapsed', duration((t.elapsedMs || 0) / 1000));
  text('resume', t.media ? 'Source dependent' : t.supportsRange ? 'Supported' : t.chunks.length ? 'Restart only' : '—');
  if (t.media) el('limiter').title = 'Speed limit changes apply on resume';
  const note = t.errorMessage || t.subtitleMessage || (done && t.sha256 ? `SHA-256${t.expectedHash ? ' verified' : ''}: ${t.sha256}` : '');
  el('note').hidden = !note; text('note', note);
  if (lastLimit !== t.speedLimit && document.activeElement !== el('limit')) {
    lastLimit = t.speedLimit;
    el('limit').value = t.speedLimitIsCustom ? t.speedLimit / 1024 : '';
    el('limit').placeholder = t.speedLimit ? `${t.speedLimit / 1024}` : 'Unlimited';
  }
  text('pause', done ? 'Open File' : t.status === 'error' ? 'Retry' : t.status === 'paused' ? 'Resume' : 'Pause');
  text('cancel', done ? 'Close' : 'Cancel');
  el('pause').disabled = el('cancel').disabled = t.status === 'assembling';
  const tracksChanged = t.media && drawTracks();
  if (!t.media) connections(t);
  const time = Date.now();
  if (!samples.length || time - samples.at(-1).time >= 300) samples.push({ time, speed:t.speed });
  while (samples.length && time - samples[0].time > 60000) samples.shift();
  draw();
  if (t.media && (initial || tracksChanged || note)) fitPanel();
}

async function action(path, body, method = 'POST') {
  const response = await fetch(`/api/tasks/${task.id}${path}`, {
    method, headers:{'Content-Type':'application/json'}, body:body && JSON.stringify(body)
  });
  if (!response.ok || !(await response.json()).success) {
    el('note').hidden = false;
    text('note', 'This action is unavailable. Check the download manager.');
  }
}
el('manager').onclick = () => run('manager');
el('folder').onclick = () => action('/open-folder');
el('pause').onclick = () => task.status === 'completed' ? action('/open-file') :
  ['paused','error'].includes(task.status) ? action('/resume', {silent:true}) : action('/pause');
el('cancel').onclick = () => {
  if (task.status === 'completed') return run('close');
  if (confirm('Cancel this download and remove its partial files?')) action('?deleteFiles=true', null, 'DELETE');
};
el('limiter').onsubmit = event => {
  event.preventDefault();
  action('/limit', { speedLimit:Number(el('limit').value) });
};
function fitPanel() {
  const controls = document.querySelector('.actions').getBoundingClientRect().bottom + scrollY;
  run('height', controls + outerHeight - innerHeight + 10 +
    (el('extra').hidden ? 0 : 235) + (el('chart').hidden ? 0 : el('chart').offsetHeight + 8));
}
function toggle(button, section, label) {
  el(button).onclick = () => {
    const panel = el(section);
    panel.hidden = !panel.hidden;
    el(button).setAttribute('aria-expanded', String(!panel.hidden));
    text(button, `${panel.hidden ? 'Show' : 'Hide'} ${label}`);
    if (task && !el('extra').hidden) connections(task);
    draw();
    fitPanel();
  };
}
toggle('details','extra','Details');
toggle('graph','chart','Graph');
window.addEventListener('resize', () => { draw(); if (task?.media) drawTracks(); });
setInterval(() => {
  if (!document.hidden && task && ['connecting','downloading','assembling'].includes(task.status)) {
    text('elapsed', duration(((task.elapsedMs || 0) + Date.now() - lastUpdate) / 1000));
  }
}, 1000);
window.desktop.onTransfer(update);
window.addEventListener('focus', () => run('state').then(update));
run('state').then(update);

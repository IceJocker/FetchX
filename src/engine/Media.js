import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import youtube from '../../native_host/youtube.cjs';

const tools = path.join(process.env.LOCALAPPDATA || '', 'FetchX', 'media', 'Scripts');
const python = path.join(tools, 'python.exe');
const captionArgs = ['-I','-m','yt_dlp','--ignore-config','--no-plugin-dirs','--no-playlist',
  '--playlist-items','1','--no-cache-dir','--ffmpeg-location',tools,'--socket-timeout','10','--retries','1'];
const run = promisify(execFile);
const validCode = code => typeof code === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/.test(code)
  && !['all','live_chat'].includes(code);

export function subtitleChoice(value) {
  return validCode(value?.code) ? {code:value.code, auto:value.auto === true} : null;
}

function captionSource(url, referer) {
  return referer && !youtube.youtubeVideo(url) ? ['--referer',referer,'--',url] : ['--',url];
}

export async function detectSubtitles(url, referer, signal) {
  const { stdout } = await run(python, [...captionArgs,'--simulate','--print','%(subtitles)j',
    '--print','%(automatic_captions)j',...captionSource(url,referer)],
    { windowsHide:true, timeout:30000, maxBuffer:16*1024*1024, signal });
  const languages = [];
  const lines = stdout.trim().split(/\r?\n/);
  for (const [index,line] of lines.slice(0,2).entries()) {
    if (!line || line === 'NA') continue;
    for (const [code,formats] of Object.entries(JSON.parse(line) || {})) {
      if (!validCode(code) || !Array.isArray(formats) || !formats.length) continue;
      const name = formats.find(f => typeof f.name === 'string')?.name;
      languages.push({code,auto:index === 1,name:name?.slice(0,100) || code});
    }
  }
  return languages;
}

async function fetchSubtitle(task, prefix) {
  const {code,auto} = task.subtitle;
  const output = path.join(task.tempDir,`${prefix}.${code}.srt`);
  const request = run(python,[...captionArgs,'--skip-download',auto ? '--write-auto-subs' : '--write-subs',
    '--sub-langs',code,'--sub-format','srt/vtt/best','--convert-subs','srt',
    '--output',`${prefix}.%(ext)s`,...captionSource(task.url,task.headers.Referer)],
    { cwd:task.tempDir,windowsHide:true,timeout:60000 });
  task.mediaProcess = request.child;
  await request;
  if (!fs.statSync(output).size) throw new Error('Missing subtitle');
  return output;
}

export function mediaSource(url, requested = false) {
  const video = youtube.youtubeVideo(url);
  if (video) return video.url;
  try {
    const parsed = new URL(url);
    if (/^https?:$/.test(parsed.protocol) &&
        (requested === true || /\.(m3u8|mpd|f4m)$/i.test(parsed.pathname))) return url;
  } catch { /* invalid URL */ }
  return null;
}

// yt-dlp reports each selected stream separately. A combined filesize_approx
// can contain only the audio size, so account for each format independently.
export function mediaProgress(task) {
  let tracks = [];
  let previous = task.downloadedBytes;
  let lastUpdate = 0;
  function publish(force = false) {
    if (!force && Date.now() - lastUpdate < 200) return;
    lastUpdate = Date.now();
    task.mediaTracks = tracks.map(f => ({
      label:f.label, bytes:f.bytes, size:f.size, exact:f.exact, finished:f.finished,
      count:f.count || 0, prefix:f.prefix || 0, completed:[...f.complete], active:[...f.active.values()]
    }));
    task.emit('update', task.toJSON());
  }
  const makeTrack = (f, duration, i) => ({
    id:f.format_id, bytes:0, exact:!!f.filesize, active:new Map(), complete:new Set(),
    label:f.vcodec === 'none' ? 'Audio' : f.acodec === 'none' ? 'Video' : `Track ${i+1}`,
    size:f.filesize || f.filesize_approx || Math.round(f.tbr * duration * 125) || 0
  });
  return line => {
    if (!['connecting', 'downloading'].includes(task.status)) return;
    if (line.startsWith('FXFRAG ')) {
      let data;
      try { data = JSON.parse(line.slice(7)); } catch { return; }
      if (!Array.isArray(data)) return;
      const [id,count,resumed,n,bytes,total,finished] = data;
      const track = tracks.find(f => f.id === id) || (tracks.length === 1 && tracks[0]);
      if (!track || track.finished || ![count,resumed,n,bytes,total].every(v => Number.isSafeInteger(v) && v >= 0)
          || !n || n > count || resumed > count) return;
      track.count = count;
      track.prefix = Math.max(track.prefix || 0,resumed);
      if (n <= track.prefix || track.complete.has(n)) return;
      if (finished) {
        track.active.delete(n);
        track.complete.add(n);
        while (track.complete.delete(track.prefix + 1)) track.prefix++;
      } else {
        track.active.set(n, {n,bytes,total});
      }
      if (task.status === 'downloading') publish();
      return;
    }
    if (line.startsWith('FXMETA ')) {
      try {
        const [formats, file] = line.slice(7).split('|').map(s => JSON.parse(s === 'NA' ? 'null' : s));
        tracks = (formats?.length ? formats : [file]).map((f,i) => makeTrack(f,file.duration,i));
      } catch { tracks = []; }
      return;
    }
    if (!line.startsWith('FX ')) return;
    const [, bytes, total, speed, estimate, index, count, state, id] = line.split(' ');
    let track = tracks.find(f => f.id === id);
    if (!track) {
      if (!tracks.length) tracks.push(makeTrack({format_id:id},0,0));
      track = tracks.find(f => !f.finished) || tracks.at(-1);
    }
    track.bytes = Number(bytes) || 0;
    track.finished = state === 'finished';
    if (track.finished) {
      track.active.clear();
      track.complete.clear();
      track.prefix = track.count || 0;
    }
    if (+total || track.finished) {
      track.size = track.finished ? track.bytes : +total;
      track.exact = true;
    } else if (!track.exact) {
      // Initial HLS fragments can be tiny initialization headers.
      if (+estimate > track.bytes && (!+count || +index >= 4)) track.size = Math.round(+estimate);
      if (+index > 0 && +count > +index && (!track.size || track.size <= track.bytes)) {
        track.size = Math.round(track.bytes * +count / +index);
      }
    }
    task.status = 'downloading';
    task.downloadedBytes = tracks.reduce((n,f) => n + f.bytes, 0);
    task.transferred += Math.max(0, task.downloadedBytes - previous);
    previous = task.downloadedBytes;
    task.totalBytes = tracks.every(f => f.size > 0) ? tracks.reduce((n,f) => n + f.size, 0) : 0;
    task.estimated = !!task.totalBytes && tracks.some(f => !f.exact);
    task.mediaStep = tracks.every(f => f.finished) ? 'Finalizing MP4' :
      [tracks.length > 1 ? `Track ${tracks.indexOf(track)+1}/${tracks.length}` : '',
        +count ? `Fragment ${+index || 0}/${count}` : ''].filter(Boolean).join(' · ');
    task.speed = track.finished ? 0 : Number(speed) || 0;
    task.peakSpeed = Math.max(task.speed, task.peakSpeed);
    task.eta = task.speed ? Math.max(0, Math.round((task.totalBytes - task.downloadedBytes) / task.speed)) : 0;
    publish(true);
  };
}

// Resolve signed URLs at start/resume time. Only the confirmed page or
// manifest is passed to yt-dlp, never the browser's cookies or authorization.
export async function downloadMedia(task) {
  if (!path.isAbsolute(tools) || !fs.existsSync(python) || !fs.existsSync(path.join(tools, 'ffmpeg.exe'))) {
    throw new Error('Run install-media.ps1 to enable video downloads.');
  }
  const prefix = `${task.id}_chunk_video`;
  task.subtitleMessage = '';
  task.mediaTracks = [];
  const helper = fileURLToPath(new URL('./media_progress.py', import.meta.url));
  const args = ['-I', '-u', helper, '--ignore-config', '--no-plugin-dirs', '--no-playlist',
    '--playlist-items', '1', '--no-cache-dir', '--ffmpeg-location', tools,
    '--abort-on-unavailable-fragments', '--match-filter', '!is_live',
    '--format', 'bv[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv+ba/b',
    '--merge-output-format', 'mp4', '--remux-video', 'mp4',
    '--newline', '--no-color', '--progress-delta', '0.5',
    '--no-simulate', '--progress',
    '--print', 'before_dl:FXMETA %(requested_formats.:.{format_id,filesize,filesize_approx,tbr,vcodec,acodec})j|%(.{format_id,filesize,filesize_approx,tbr,duration,vcodec,acodec})j',
    '--progress-template', 'download:FX %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.speed)s %(progress.total_bytes_estimate)s %(progress.fragment_index)s %(progress.fragment_count)s %(progress.status)s %(info.format_id)s',
    '--output', `${prefix}.%(ext)s`];
  // yt-dlp applies --limit-rate per fragment worker. Keep one worker when
  // capped so a parallel transfer cannot multiply the requested limit.
  args.push('--concurrent-fragments', String(task.speedLimit ? 1 : Math.min(8, task.threads)));
  if (task.quality) args.push('--format-sort', `res:${task.quality}`);
  if (task.speedLimit) args.push('--limit-rate', String(task.speedLimit));
  if (task.headers.Referer && !youtube.youtubeVideo(task.url)) args.push('--referer', task.headers.Referer);
  args.push('--', task.url);
  fs.mkdirSync(task.tempDir, { recursive: true });
  const child = spawn(python, args, { cwd: task.tempDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  task.mediaProcess = child;
  let error = '';
  const progress = mediaProgress(task);
  createInterface({ input: child.stderr }).on('line', line => {
    if (line.startsWith('FXFRAG ')) progress(line);
    else if (line.trim()) error = line.slice(-1000);
  });
  createInterface({ input: child.stdout }).on('line', progress);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (task.status === 'paused' || task.status === 'canceled') return;
    const output = path.join(task.tempDir, `${prefix}.mp4`);
    if (code !== 0 || !fs.existsSync(output) || !fs.statSync(output).size) {
      throw new Error(error.trim().split('\n').pop() || 'No supported on-demand video found.');
    }
    task.totalBytes = task.downloadedBytes = fs.statSync(output).size;
    task.estimated = false;
    let caption;
    if (task.subtitle) {
      task.status = 'downloading';
      task.mediaStep = 'Downloading subtitles';
      task.speed = task.eta = 0;
      task.emit('update',task.toJSON());
      try { caption = await fetchSubtitle(task,prefix); }
      catch { task.subtitleMessage = 'Subtitle unavailable. The video was saved without it.'; }
      if (task.status === 'paused' || task.status === 'canceled') return;
    }
    task.mediaStep = '';
    const target = task.getUniqueFilePath();
    fs.renameSync(output, target);
    task.finalPath = target;
    if (caption) {
      const base = target.slice(0,-4);
      let file = `${base}.${task.subtitle.code}.srt`;
      for (let n=1;fs.existsSync(file);n++) file = `${base} (${n}).${task.subtitle.code}.srt`;
      try {
        fs.copyFileSync(caption,file,fs.constants.COPYFILE_EXCL);
        task.subtitlePath = file;
        task.subtitleMessage = `Subtitles saved: ${path.basename(file)}`;
      } catch { task.subtitleMessage = 'Video saved. Could not save the subtitle file.'; }
    }
    task.status = 'completed';
    task.finishClock();
    task.speed = task.eta = 0;
    task.emit('update', task.toJSON());
    task.emit('complete', { path: target, filename: task.filename });
  } finally {
    task.mediaProcess = null;
    if (task.status === 'canceled' || task.status === 'completed') task.cleanupChunkFiles();
  }
}

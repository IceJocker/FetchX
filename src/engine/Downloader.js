import http from 'http';
import https from 'https';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'events';
import { parse as parseContentDisposition } from 'content-disposition';
import mime from 'mime-types';
import { mediaSource, downloadMedia, subtitleChoice } from './Media.js';
import { detectCategory, getCategoryDir, CATEGORIES } from './Categories.js';

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 FetchX/1.0';
const MAX_FILENAME_LENGTH = 180;
const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const MAX_CHUNK_RETRIES = 4;
const MIN_SPLIT = 1024 * 1024;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

// Sizes are in MiB. The user's connection setting is always an upper bound.
function transferPlan(size, supportsRange, threads, limit) {
  const mib = size / MIN_SPLIT;
  if (!supportsRange || mib < 2 || threads === 1) return { start:1, max:1 };
  let start, max, minBlock, maxBlock;
  if (mib < 20) {
    start = mib < 8 ? 2 : 4;
    max = 4; minBlock = 1; maxBlock = 4;
  } else if (mib < 100) {
    start = 4; max = 8; minBlock = 2; maxBlock = 8;
  } else if (mib < 1024) {
    start = mib < 256 ? 4 : 6;
    max = 16; minBlock = 4; maxBlock = 16;
  } else {
    start = 8; max = 16; minBlock = 8; maxBlock = 64;
  }
  max = Math.min(max, threads);
  const cappedStart = limit ? Math.max(1, Math.ceil(limit / (256 * 1024))) : start;
  return { start:Math.min(start,max,cappedStart), max,
    minBlock:minBlock * MIN_SPLIT, maxBlock:maxBlock * MIN_SPLIT };
}

function validator(headers) {
  const tag = headers.etag;
  return tag && !/^W\//i.test(tag) ? tag : headers['last-modified'] || '';
}

function validLayout(chunks, size) {
  let offset = 0;
  const ids = new Set();
  for (const c of [...chunks].sort((a,b) => a.start - b.start)) {
    if (!Number.isInteger(c.id) || c.id < 0 || c.id >= chunks.length || ids.has(c.id) || c.start !== offset ||
        !Number.isSafeInteger(c.total) || c.total <= 0 || c.end !== c.start + c.total - 1) return false;
    ids.add(c.id);
    offset += c.total;
  }
  return offset === size && size > 0;
}
const MAX_HEADER_VALUE_LENGTH = 16384;

/**
 * Request headers the browser extension is allowed to hand over when it
 * captures a download. Only this small set is ever replayed by the engine, so
 * a captured page cannot smuggle arbitrary headers into our requests.
 */
const ALLOWED_REQUEST_HEADERS = new Map([
  ['cookie', 'Cookie'],
  ['referer', 'Referer'],
  ['origin', 'Origin'],
  ['user-agent', 'User-Agent'],
  ['authorization', 'Authorization'],
  ['accept', 'Accept'],
  ['accept-language', 'Accept-Language']
]);

/**
 * Normalizes a header object coming from the UI or the extension bridge.
 * Drops unknown headers, non-string values, empty values and CR/LF sequences
 * (header injection) and caps the value length.
 */
export function sanitizeRequestHeaders(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [name, rawValue] of Object.entries(input)) {
    const canonical = ALLOWED_REQUEST_HEADERS.get(String(name).trim().toLowerCase());
    if (!canonical || typeof rawValue !== 'string') continue;
    const value = rawValue.replace(/[\r\n]+/g, ' ').trim();
    if (!value) continue;
    out[canonical] = value.length > MAX_HEADER_VALUE_LENGTH
      ? value.slice(0, MAX_HEADER_VALUE_LENGTH)
      : value;
  }
  return out;
}

/**
 * Makes a filename safe to use inside the destination directory.
 * Strips directory components, control characters and characters that are
 * invalid on Windows, and guards reserved device names.
 */
export function sanitizeFilename(rawName, fallback = 'download') {
  if (typeof rawName !== 'string') return fallback;
  let name = rawName.split(/[\\/]/).pop() || '';
  name = name.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').trim();
  // Windows disallows trailing dots and spaces
  name = name.replace(/[. ]+$/g, '');
  if (!name || name === '.' || name === '..') return fallback;
  if (RESERVED_WIN_NAMES.test(name)) name = `_${name}`;
  if (name.length > MAX_FILENAME_LENGTH) {
    const ext = path.extname(name).slice(0, 20);
    name = name.slice(0, MAX_FILENAME_LENGTH - ext.length) + ext;
  }
  return name || fallback;
}

/**
 * Resolves redirects and probes URL for filename, size, and Range support.
 */
export async function probeUrl(targetUrl, customHeaders = {}) {
  if (mediaSource(targetUrl)) {
    return { filename: 'video.mp4', contentType: 'Video stream', supportsRange: false, totalBytes: 0 };
  }
  if (!targetUrl || (!targetUrl.startsWith('http://') && !targetUrl.startsWith('https://'))) {
    throw new Error('Only "http://" and "https://" web URLs are supported. Browser-internal "blob:" or "data:" URLs cannot be downloaded externally.');
  }

  let currentUrl = targetUrl;
  let redirects = 0;
  const maxRedirects = 10;
  const extraHeaders = sanitizeRequestHeaders(customHeaders);

  while (redirects < maxRedirects) {
    const parsed = new URL(currentUrl);
    const isHttps = parsed.protocol === 'https:';
    const client = isHttps ? https : http;
    const agent = isHttps ? httpsAgent : httpAgent;

    const headers = {
      'User-Agent': USER_AGENT,
      'Accept': '*/*',
      'Accept-Encoding': 'identity',
      'Range': 'bytes=0-0', // Request 1 byte to verify Range support reliably even if HEAD is blocked
      ...extraHeaders
    };

    const result = await new Promise((resolve, reject) => {
      const req = client.request(currentUrl, {
        method: 'GET',
        headers,
        agent,
        timeout: 15000
      }, (res) => {
        // Drain a bounded one-byte probe so the agent can reuse its socket.
        // Never drain a full file when the server ignores Range.
        if (res.statusCode === 206 && res.headers['content-length'] === '1') {
          res.on('error', reject);
          res.resume();
        } else req.destroy();

        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const nextUrl = new URL(res.headers.location, currentUrl).toString();
          return resolve({ redirect: nextUrl });
        }

        let supportsRange = false;
        let totalBytes = 0;

        if (res.statusCode === 206) {
          const match = /^bytes 0-0\/(\d+)$/i.exec(res.headers['content-range'] || '');
          if (!match || !Number.isSafeInteger(+match[1]) || +match[1] < 1 ||
              (res.headers['content-length'] && res.headers['content-length'] !== '1')) {
            return reject(new Error('Invalid Content-Range from probe'));
          }
          totalBytes = +match[1];
          supportsRange = true;
        }

        if (!totalBytes && res.headers['content-length']) {
          totalBytes = parseInt(res.headers['content-length'], 10) || 0;
        }

        // Determine filename
        let filename = 'download';
        const cd = res.headers['content-disposition'];
        if (cd) {
          try {
            const parsedCd = parseContentDisposition(cd);
            if (parsedCd && parsedCd.parameters && parsedCd.parameters.filename) {
              filename = sanitizeFilename(parsedCd.parameters.filename, 'download');
            }
          } catch (e) {
            // fallback
          }
        }

        if (filename === 'download') {
          try {
            const base = path.basename(parsed.pathname);
            if (base && base !== '/' && !base.includes('?')) {
              filename = sanitizeFilename(decodeURIComponent(base), 'download');
            }
          } catch (e) {
            // malformed percent-encoding or bad path: keep fallback
          }
        }

        // If filename has no extension, try mime-type
        if (!path.extname(filename)) {
          const ct = res.headers['content-type'];
          if (ct) {
            const cleanCt = ct.split(';')[0].trim();
            const ext = mime.extension(cleanCt);
            if (ext) {
              filename = sanitizeFilename(`${filename}.${ext}`, 'download');
            }
          }
        }

        resolve({
          finalUrl: currentUrl,
          statusCode: res.statusCode,
          headers: res.headers,
          supportsRange,
          totalBytes,
          filename,
          contentType: res.headers['content-type'] || 'application/octet-stream'
        });
      });

      req.on('error', reject);
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Connection timed out while probing URL'));
      });
      req.end();
    });

    if (result.redirect) {
      if (new URL(result.redirect).origin !== parsed.origin) {
        delete extraHeaders.Authorization;
        delete extraHeaders.Cookie;
      }
      currentUrl = result.redirect;
      redirects++;
    } else {
      return result;
    }
  }

  throw new Error('Too many redirects');
}

/**
 * Represents a single download task with multi-part segmented downloading
 */
export class DownloadTask extends EventEmitter {
  constructor({
    id,
    url,
    filename,
    destinationDir,
    category,
    threads = 8,
    speedLimit = 0, // bytes/sec, 0 = unlimited
    speedLimitIsCustom = false,
    headers = {},
    metadata = {}
  }) {
    super();
    this.id = id;
    const source = mediaSource(url, metadata?.media);
    this.url = source || url;
    this.media = Boolean(source);
    this.subtitle = this.media ? subtitleChoice(metadata?.subtitle) : null;
    this.quality = [360, 480, 720, 1080, 2160].includes(metadata?.quality) ? metadata.quality : 0;
    this.filename = sanitizeFilename(filename || 'download');
    if (this.media && !/\.mp4$/i.test(this.filename)) this.filename = sanitizeFilename(`${this.filename}.mp4`);
    this._customDestDir = Boolean(destinationDir);
    this.category = (category && CATEGORIES[category]) ? category : detectCategory(this.filename);
    this.destinationDir = destinationDir || getCategoryDir(this.category);
    this.threads = Math.max(1, Math.min(32, parseInt(threads, 10) || 1));
    this.speedLimit = Math.max(0, Number(speedLimit) || 0);
    this.speedLimitIsCustom = Boolean(speedLimitIsCustom);
    this.headers = sanitizeRequestHeaders(headers);
    this.metadata = metadata;

    this.status = 'queued'; // queued, connecting, downloading, paused, assembling, completed, error, canceled
    this.totalBytes = 0;
    this.downloadedBytes = 0;
    this.supportsRange = false;
    this.chunks = [];
    this.activeRequests = [];
    this.errorMessage = null;
    this.finalPath = null;

    this.speed = 0; // bytes/sec
    this.eta = 0; // seconds
    this.lastBytes = 0;
    this.lastTime = Date.now();
    this.speedTimer = null;

    // Internal run state
    this._runPromise = null;
    this._needSingleStream = false;
    this._nextSendTime = 0;
    this.elapsedMs = 0;
    this.peakSpeed = 0;
    this.transferred = 0;

    this.tempDir = path.join(this.destinationDir, '.fetchx_temp');
    if (!fs.existsSync(this.tempDir)) {
      try {
        fs.mkdirSync(this.tempDir, { recursive: true });
      } catch (e) {
        // ignore
      }
    }
  }

  getFilePath() {
    return path.join(this.destinationDir, this.filename);
  }

  getChunkFilePath(chunkIndex) {
    return path.join(this.tempDir, `${this.id}_chunk_${chunkIndex}.part`);
  }

  toJSON() {
    const elapsedMs = this.elapsedMs + (this.startedAt ? Date.now() - this.startedAt : 0);
    return {
      id: this.id,
      url: this.url,
      media: this.media,
      estimated: this.estimated, mediaStep: this.mediaStep,
      mediaTracks: this.mediaTracks,
      quality: this.quality,
      subtitle:this.subtitle, subtitlePath:this.subtitlePath, subtitleMessage:this.subtitleMessage,
      filename: this.filename,
      filePath: this.finalPath || this.getFilePath(),
      finalPath: this.finalPath || null,
      destinationDir: this.destinationDir,
      category: this.category,
      threads: this.threads,
      workerLimit: this.status === 'downloading' && !this.media ? this.workerLimit : undefined,
      speedLimit: this.speedLimit,
      speedLimitIsCustom: this.speedLimitIsCustom,
      headers: this.headers,
      status: this.status,
      totalBytes: this.totalBytes,
      downloadedBytes: this.downloadedBytes,
      supportsRange: this.supportsRange,
      elapsedMs, transferred: this.transferred,
      averageSpeed: elapsedMs ? Math.round(this.transferred * 1000 / elapsedMs) : 0,
      peakSpeed: Math.max(this.peakSpeed, this.speed),
      validator: this.validator,
      contentType: this.contentType,
      sha256: this.sha256,
      expectedHash: this.expectedHash,
      speed: this.speed,
      eta: this.eta,
      errorMessage: this.errorMessage,
      chunks: this.chunks.map(c => ({
        id: c.id,
        worker: c.worker ?? c.id, host: c.host, ip: c.ip, protocol: c.protocol,
        requestStart: c.requestStart, requestEnd: c.requestEnd,
        httpStatus: c.httpStatus, retries: c.retries || 0, message: c.message,
        start: c.start,
        end: c.end,
        total: c.total,
        downloaded: c.downloaded,
        speed: c.status === 'downloading' ? c.speed || 0 : 0,
        status: c.status
      })),
      percent: this.status === 'completed' ? 100 : this.totalBytes > 0 ? Number(((this.downloadedBytes / this.totalBytes) * 100).toFixed(2)) : 0,
      createdAt: this.metadata.createdAt || new Date().toISOString()
    };
  }

  async start() {
    const busy = ['downloading', 'connecting', 'assembling', 'completed', 'canceled'];
    if (busy.includes(this.status)) return;
    // If a previous run was just paused, wait for its sockets/streams to settle before resuming
    if (this._runPromise) {
      try { await this._runPromise; } catch (e) { /* already handled inside _run */ }
    }
    if (busy.includes(this.status)) return;

    this._runPromise = this._run();
    try {
      await this._runPromise;
    } finally {
      this._runPromise = null;
    }
  }

  async _run() {
    if (!this.url || (!this.url.startsWith('http://') && !this.url.startsWith('https://'))) {
      this.status = 'error';
      this.errorMessage = 'Only "http://" and "https://" web URLs are supported. Browser-internal "blob:" or "data:" URLs cannot be downloaded externally.';
      this.emit('update', this.toJSON());
      this.emit('error', new Error(this.errorMessage));
      return;
    }

    this.status = 'connecting';
    this.startedAt = Date.now();
    this.failedRun = false;
    this.errorMessage = null;
    this._needSingleStream = false;
    this.emit('update', this.toJSON());

    try {
      if (this.media) {
        await downloadMedia(this);
        return;
      }
      // Revalidate on every resume before opening any saved parts.
      {
        let info;
        for (let attempt = 0; this.status === 'connecting'; attempt++) {
          try {
            info = await probeUrl(this.url, this.headers);
            if (info.statusCode >= 500 || [408,429].includes(info.statusCode)) throw new Error(`Probe HTTP ${info.statusCode}`);
            break;
          } catch (err) {
            if (attempt >= MAX_CHUNK_RETRIES || this.status !== 'connecting') throw err;
            await wait(400 * 2 ** attempt);
          }
        }
        if (this.status !== 'connecting') return; // paused or canceled while probing
        if (![200,206].includes(info.statusCode) && !(info.statusCode === 416 && info.headers['content-range'] === 'bytes */0')) {
          throw new Error(`Probe HTTP ${info.statusCode}`);
        }
        if (info.statusCode === 416) info.totalBytes = 0;
        const identity = validator(info.headers);
        const digest = /sha-256\s*=\s*:?([A-Za-z0-9+/]{43}=)/i.exec(info.headers['repr-digest'] || info.headers.digest || '');
        const expectedHash = digest ? Buffer.from(digest[1], 'base64').toString('hex') : '';
        const reuse = info.supportsRange && this.supportsRange && this.totalBytes === info.totalBytes &&
          this.validator === identity && this.expectedHash === expectedHash &&
          (!this.restored || !!identity || !!expectedHash) && validLayout(this.chunks, info.totalBytes);
        this.restored = false;
        this.validator = identity;
        this.contentType = info.contentType;
        this.expectedHash = expectedHash;
        this.sha256 = undefined;
        this.supportsRange = info.supportsRange;
        this.totalBytes = info.totalBytes;
        if (info.finalUrl && new URL(info.finalUrl).origin !== new URL(this.url).origin) {
          delete this.headers.Cookie;
          delete this.headers.Authorization;
        }
        if (info.finalUrl) this.url = info.finalUrl; // pin redirects / signed URLs for all chunk requests

        if (!this.filename || this.filename === 'download') {
          this.filename = sanitizeFilename(info.filename, 'download');
          this.category = detectCategory(this.filename);
          if (!this._customDestDir) {
            this.destinationDir = getCategoryDir(this.category);
            this.tempDir = path.join(this.destinationDir, '.fetchx_temp');
          }
          if (!fs.existsSync(this.tempDir)) {
            fs.mkdirSync(this.tempDir, { recursive: true });
          }
        }

        if (!reuse) {
          this.cleanupChunkFiles();
          this.initChunks();
        } else {
          // A crash can leave a split's part on disk before its layout was saved.
          this.cleanupChunkFiles(this.chunks.map(c => c.id));
        }
        for (const c of this.chunks) {
          c.status = 'idle';
          c.speed = c.rate = c.latency = 0;
          c.requestStart = c.requestEnd = null;
          if (!reuse) await fs.promises.rm(this.getChunkFilePath(c.id), {force:true});
          try { c.downloaded = fs.statSync(this.getChunkFilePath(c.id)).size; }
          catch { c.downloaded = 0; }
          if (c.downloaded > c.total) c.downloaded = 0;
          c.lastDownloaded = c.downloaded;
        }
        this.recalculateTotalDownloaded();
      }

      if (this.status !== 'connecting') return;
      this.status = 'downloading';
      this.lastBytes = this.transferred;
      this.lastTime = Date.now();
      this._nextSendTime = 0;
      this.startSpeedMonitor();
      this.emit('update', this.toJSON());

      // Start all chunks
      await this.runWorkers();

      // A Range request got a full 200 reply: restart the file as one clean stream so
      // duplicate bytes from parallel chunks can never be concatenated into a corrupt file.
      if (this._needSingleStream && this.status === 'downloading') {
        this._needSingleStream = false;
        this.supportsRange = false;
        this.initChunks();
        this.cleanupChunkFiles();
        this._nextSendTime = 0;
        this.emit('update', this.toJSON());
        await this.runWorkers();
      }

      if (this.status === 'downloading') {
        await this.assembleFiles();
      }
    } catch (err) {
      if (this.status !== 'paused' && this.status !== 'canceled') {
        this.status = 'error';
        this.speed = this.eta = 0;
        this.finishClock();
        this.errorMessage = err && err.message ? err.message : String(err);
        this.stopSpeedMonitor();
        this.emit('error', err instanceof Error ? err : new Error(this.errorMessage));
        this.emit('update', this.toJSON());
      }
    } finally {
      this.finishClock();
      if (this.status === 'canceled' && this.removeParts) this.cleanupChunkFiles();
    }
  }

  finishClock() {
    if (this.startedAt) this.elapsedMs += Date.now() - this.startedAt;
    this.startedAt = 0;
  }

  async runWorkers() {
    this.plan = transferPlan(this.totalBytes, this.supportsRange, this.threads, this.speedLimit);
    this.workerLimit = Math.min(this.plan.start, this.chunks.length);
    this.nextAdjustment = Date.now() + 1500;
    this.sampleRate = 0;
    this.trial = null;
    this.retryAfter = 0;
    this.waiters = [];
    const waiting = this.chunks.filter(c => c.downloaded < c.total || !c.total)
      .sort((a,b) => (b.total-b.downloaded) - (a.total-a.downloaded));
    for (const c of this.chunks) if (c.total && c.downloaded === c.total) c.status = 'completed';
    const worker = async workerId => {
      while (this.status === 'downloading' && !this._needSingleStream && !this.failedRun) {
        let chunk = waiting.shift();
        // Split only unrequested bytes. Never shorten a range already on the wire.
        if (!chunk && this.workerLimit > 1 && this.chunks.length < this.plan.max * 8 &&
            this.downloadedBytes + 2 * MIN_SPLIT <= this.totalBytes) {
          let donor, largest, longest = 0;
          for (const c of this.chunks) {
            if (!['downloading','connecting','retrying'].includes(c.status) || c.requestEnd == null) continue;
            const available = c.end - c.requestEnd;
            if (available < 2 * MIN_SPLIT || available < (c.rate || 0) * .35) continue;
            // Prioritize the longest estimated tail, using the mean worker
            // rate until the first measurement is available.
            const seconds = available / Math.max(1, c.speed || c.rate || this.speed / this.workerLimit);
            if (seconds > longest) { donor = c; largest = available; longest = seconds; }
          }
          if (donor) {
            const total = Math.floor(largest / 2);
            const target = this.getChunkFilePath(this.chunks.length);
            if (fs.existsSync(target)) fs.unlinkSync(target);
            chunk = { id: this.chunks.length, start: donor.end - total + 1, end: donor.end,
              total, downloaded: 0, lastDownloaded: 0, speed: 0, status: 'idle' };
            donor.end -= total;
            donor.total -= total;
            this.chunks.push(chunk);
          }
        }
        if (!chunk) return;
        chunk.worker = workerId;
        try { await this.downloadChunk(chunk); }
        catch (err) {
          chunk.status = 'error';
          chunk.message = err.message;
          throw err;
        }
      }
    };
    // A throughput trial may start new workers after the first batch launched.
    // Join every batch before assembling or releasing this run's part files.
    const busy = new Set(), jobs = [];
    let failure;
    this.expandWorkers = () => {
      for (let id=0; id<this.workerLimit && !this.failedRun; id++) {
        if (busy.has(id)) continue;
        busy.add(id);
        jobs.push(worker(id).catch(err => {
          failure ??= err;
          this.failedRun = true;
          this._abortActiveRequests(null, true);
        }).finally(() => busy.delete(id)));
      }
    };
    this.expandWorkers();
    while (jobs.length) await Promise.all(jobs.splice(0));
    this.expandWorkers = null;
    if (failure) throw failure;
  }

  initChunks() {
    this.chunks = [];
    const parts = transferPlan(this.totalBytes, this.supportsRange, this.threads, this.speedLimit).start;
    this.workerLimit = parts;

    if (parts > 1) {
      const chunkSize = Math.floor(this.totalBytes / parts);
      for (let i = 0; i < parts; i++) {
        const start = i * chunkSize;
        const end = (i === parts - 1) ? this.totalBytes - 1 : (start + chunkSize - 1);
        this.chunks.push({
          id: i,
          start,
          end,
          total: (end - start) + 1,
          downloaded: 0,
          speed: 0,
          lastDownloaded: 0,
          status: 'idle'
        });
      }
    } else {
      this.chunks.push({
        id: 0,
        start: 0,
        end: this.totalBytes > 0 ? this.totalBytes - 1 : 0,
        total: this.totalBytes,
        downloaded: 0,
        speed: 0,
        lastDownloaded: 0,
        status: 'idle'
      });
    }
    this.recalculateTotalDownloaded();
  }

  /**
   * Shared token-bucket style pacing for all chunks of this task.
   * Reserves `bytes` worth of time at the task's total speedLimit (bytes/sec).
   */
  async throttle(bytes, run = this.startedAt) {
    if (!this.speedLimit || this.speedLimit <= 0) return;
    const now = Date.now();
    if (this._nextSendTime < now) this._nextSendTime = now;
    const limit = this.speedLimit;
    this._nextSendTime += (bytes / this.speedLimit) * 1000;
    const due = this._nextSendTime;
    while (due > Date.now() && this.startedAt === run && this.status === 'downloading' && !this.failedRun && !this._needSingleStream) {
      if (limit !== this.speedLimit) { this._nextSendTime = 0; break; }
      await wait(Math.min(150, due - Date.now()));
    }
  }

  _abortActiveRequests(except = null, mark = false) {
    this.wakeWorkers();
    const remaining = [];
    for (const r of this.activeRequests) {
      if (!r) continue;
      if (r === except) {
        remaining.push(r);
        continue;
      }
      if (mark) r._fetchxAborted = true;
      try { r.destroy(); } catch (e) { /* ignore */ }
    }
    this.activeRequests = remaining;
  }

  cleanupChunkFiles(keepIndexes = []) {
    try {
      if (!fs.existsSync(this.tempDir)) return;
      const keep = new Set(keepIndexes.map(String));
      const prefix = `${this.id}_chunk_`;
      for (const file of fs.readdirSync(this.tempDir)) {
        if (!file.startsWith(prefix)) continue;
        const idx = file.slice(prefix.length).replace(/\.part$/, '');
        if (keep.has(idx)) continue;
        try { fs.unlinkSync(path.join(this.tempDir, file)); } catch (e) { /* ignore */ }
      }
    } catch (e) {
      // ignore
    }
  }

  wakeWorkers() {
    for (const wake of this.waiters?.splice(0) || []) wake();
  }

  adjustWorkers(now) {
    if (!this.expandWorkers || this.plan.max === 1 || this._needSingleStream || this.failedRun) return;
    this.sampleRate = this.sampleRate ? .5 * (this.sampleRate + this.speed) : this.speed;
    if (now < this.nextAdjustment) return;
    this.nextAdjustment = now + 2000;
    if (this.speedLimit && this.sampleRate >= this.speedLimit * .93) {
      this.workerLimit = Math.max(1, this.workerLimit - 1);
      this.trial = null;
      return;
    }
    if (this.trial) {
      // Revert an unproductive increase and wait before probing again.
      const { limit, rate } = this.trial;
      this.trial = null;
      if (this.sampleRate < rate * 1.06) {
        this.workerLimit = limit;
        this.nextAdjustment = now + 8000;
        return;
      }
    }
    const remaining = this.totalBytes - this.downloadedBytes;
    if (!this.sampleRate || this.workerLimit >= this.plan.max ||
        remaining < Math.max(2 * MIN_SPLIT, this.sampleRate * 2)) return;
    const work = this.chunks.some(c => c.status === 'idle' ||
      (c.status === 'downloading' && c.end - c.requestEnd >= 2 * MIN_SPLIT));
    if (!work) return;
    this.trial = { limit:this.workerLimit, rate:this.sampleRate };
    this.workerLimit = Math.min(this.plan.max, this.workerLimit + Math.ceil(this.workerLimit / 2));
    this.wakeWorkers();
    this.expandWorkers();
  }

  requestSize(chunk, remaining) {
    const {max,minBlock,maxBlock} = this.plan;
    if (max === 1 || remaining <= minBlock || (maxBlock === 4 * MIN_SPLIT && remaining <= maxBlock)) return remaining;
    // Aim for ~2 seconds of useful transfer, amortizing slow response headers.
    const seconds = Math.min(6, 2 + (chunk.latency || 0) * .008);
    const target = chunk.rate ? chunk.rate * seconds : chunk.total / 4;
    const block = Math.min(maxBlock, Math.max(minBlock, Math.ceil(target / MIN_SPLIT) * MIN_SPLIT));
    return remaining - block < MIN_SPLIT ? remaining : block;
  }

  async downloadChunk(chunk, attempt = 0) {
    const active = () => this.chunks.filter(c => c.status === 'connecting' || c.status === 'downloading').length;
    chunk.status = attempt ? 'retrying' : 'idle';
    while (this.status === 'downloading' && !this.failedRun && !this._needSingleStream) {
      const delay = this.retryAfter - Date.now();
      if (delay > 0) await wait(Math.min(150, delay));
      else if (active() >= this.workerLimit) await new Promise(wake => this.waiters.push(wake));
      else break;
    }
    return new Promise((resolve, reject) => {
      if (this.status !== 'downloading' || this.failedRun || this._needSingleStream) {
        if (this.status === 'paused' || this.status === 'canceled') chunk.status = 'paused';
        return resolve();
      }

      const chunkPath = this.getChunkFilePath(chunk.id);
      let existingBytes = 0;
      if (fs.existsSync(chunkPath)) {
        try {
          existingBytes = fs.statSync(chunkPath).size;
        } catch (e) {
          existingBytes = 0;
        }
      }

      // A .part file larger than its chunk is stale/corrupt -> start this chunk over
      if (!this.supportsRange || (chunk.total > 0 && existingBytes > chunk.total)) {
        try { fs.unlinkSync(chunkPath); } catch (e) { /* ignore */ }
        existingBytes = 0;
      }

      // Already finished
      if (chunk.total > 0 && existingBytes >= chunk.total) {
        chunk.downloaded = chunk.total;
        chunk.status = 'completed';
        this.recalculateTotalDownloaded();
        this.wakeWorkers();
        return resolve();
      }

      chunk.downloaded = existingBytes;
      this.recalculateTotalDownloaded();

      const currentStart = chunk.start + existingBytes;
      // Use a Range request for every known-size chunk (including 1-byte chunks that end at byte 0).
      // Only an unknown-size single stream (total === 0) must be fetched without Range.
      const useRange = this.supportsRange && (this.chunks.length > 1 || chunk.total > 0);
      const headers = {
        'User-Agent': USER_AGENT,
        'Accept-Encoding': 'identity',
        ...this.headers
      };
      const requestedAt = Date.now();
      const requestEnd = useRange ? currentStart + this.requestSize(chunk, chunk.end-currentStart+1) - 1 : chunk.end;
      chunk.requestStart = currentStart;
      chunk.requestEnd = requestEnd;
      if (useRange) {
        headers['Range'] = `bytes=${currentStart}-${requestEnd}`;
        if (this.validator) headers['If-Range'] = this.validator;
      }

      let parsed;
      try {
        parsed = new URL(this.url);
      } catch (e) {
        chunk.status = 'error';
        return reject(new Error(`Invalid URL: ${this.url}`));
      }
      const isHttps = parsed.protocol === 'https:';
      const client = isHttps ? https : http;
      const agent = isHttps ? httpsAgent : httpAgent;
      Object.assign(chunk, { host: parsed.host, ip: null, protocol: null, httpStatus: null });

      // `settled` means the outcome of this attempt has been decided (promise may still
      // be resolving asynchronously while a file stream flushes and closes).
      let settled = false;
      let responseEnded = false;
      let fileStream = null;
      let req = null;

      const isStopped = () => this.status === 'paused' || this.status === 'canceled';
      const isRunAborted = () => isStopped() || this.failedRun || this._needSingleStream || Boolean(req && req._fetchxAborted);

      const closeStream = (flush) => new Promise((doneClose) => {
        const s = fileStream;
        fileStream = null;
        if (!s) return doneClose();
        if (s.closed) return doneClose();
        let called = false;
        const onDone = () => {
          if (called) return;
          called = true;
          doneClose();
        };
        s.once('close', onDone);
        try { if (flush) s.end(); else s.destroy(); } catch (e) { onDone(); }
      });

      const finish = (err) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      // Transport error / premature close / our own abort: resolve, retry, or fail the run.
      const handleFailure = (err) => {
        if (settled || responseEnded) return;
        settled = true;

        if (isRunAborted()) {
          const stopped = isStopped();
          closeStream(stopped).then(() => {
            chunk.status = stopped ? 'paused' : 'idle';
            resolve();
          });
          return;
        }

        if (attempt < MAX_CHUNK_RETRIES && this.status === 'downloading') {
          chunk.status = 'retrying';
          chunk.retries = (chunk.retries || 0) + 1;
          chunk.message = err?.message || 'Connection interrupted';
          closeStream(true).then(async () => {
            const retryAt = Date.now() + 500 * 2 ** attempt;
            while (!isRunAborted() && Date.now() < retryAt) await wait(Math.min(150, retryAt - Date.now()));
            if (isRunAborted()) {
              chunk.status = isStopped() ? 'paused' : 'idle';
              return resolve();
            }
            this.downloadChunk(chunk, attempt + 1).then(resolve, reject);
          });
          return;
        }

        // Final failure for this chunk: stop sibling chunks so the whole task fails fast
        chunk.status = 'error';
        this._abortActiveRequests(req, true);
        closeStream(false).then(() => {
          reject(err instanceof Error ? err : new Error(`Connection closed before chunk ${chunk.id} finished`));
        });
      };

      chunk.status = 'connecting';

      req = client.request(this.url, { method: 'GET', headers, agent }, (res) => {
        chunk.latency = Date.now() - requestedAt;
        const status = res.statusCode || 0;
        chunk.ip = res.socket?.remoteAddress;
        chunk.httpStatus = status;
        chunk.protocol = `${isHttps ? 'HTTPS' : 'HTTP'}/${res.httpVersion}`;
        const failResponse = message => {
          finish(new Error(message));
          res.destroy();
        };
        if ([408, 429, 500, 502, 503, 504].includes(status)) {
          if (status === 429 || status === 503) {
            this.trial = null;
            const after = res.headers['retry-after'];
            const delay = /^\d+$/.test(after) ? +after * 1000 : Date.parse(after) - Date.now();
            if (Date.now() >= this.retryAfter) this.workerLimit = Math.max(1, Math.floor(this.workerLimit / 2));
            this.retryAfter = Math.max(this.retryAfter, Date.now() + Math.max(500, Number.isFinite(delay) ? delay : 0));
            this.nextAdjustment = this.retryAfter + 2000;
          }
          handleFailure(new Error(`HTTP ${status}`));
          res.destroy();
          return;
        }
        if (status === 206 || status === 200) {
          if (this.validator && validator(res.headers) !== this.validator) {
            return failResponse('Remote file changed or validator missing. Retry to recheck the file.');
          }
          if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') {
            return failResponse('Unexpected content encoding');
          }
          const length = res.headers['content-length'];
          if (status === 206) {
            const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(res.headers['content-range'] || '');
            if (!useRange || !match || +match[1] !== currentStart || +match[2] !== requestEnd ||
                +match[3] !== this.totalBytes || (length != null && +length !== requestEnd - currentStart + 1)) {
              return failResponse('Invalid Content-Range or segment length');
            }
          } else if (length != null && this.totalBytes && +length !== this.totalBytes) {
            return failResponse('Remote file size changed');
          }
        }

        // --- Server ignored our Range header and replied with the full body (200) ---
        if (useRange && status === 200) {
          res.destroy();
          try { req.destroy(); } catch (e) { /* ignore */ }

          settled = true;
          this._needSingleStream = true;
          chunk.status = 'idle';
          this._abortActiveRequests(req, true);
          return resolve();

        } else if (status !== 200 && status !== 206) {
          res.resume();
          chunk.status = 'error';
          this._abortActiveRequests(req, true);
          finish(new Error(`Server returned HTTP ${status} for chunk ${chunk.id}`));
          return;
        }

        if (this.status !== 'downloading' || isRunAborted()) {
          settled = true;
          const stopped = isStopped();
          res.destroy();
          resolve();
          if (stopped) chunk.status = 'paused';
          else chunk.status = 'idle';
          return;
        }

        fileStream = fs.createWriteStream(chunkPath, { flags: existingBytes > 0 ? 'a' : 'w', highWaterMark: 256 * 1024 });
        chunk.status = 'downloading';
        chunk.message = '';
        fileStream.on('error', err => {
          if (settled || responseEnded) return;
          finish(err);
          res.destroy();
        });

        const streamFailed = (err) => {
          if (settled || responseEnded) return;
          handleFailure(err);
        };

        res.on('data', (buffer) => {
          if (settled) {
            res.destroy();
            return;
          }
          if (this.status !== 'downloading' || isRunAborted() || !fileStream) {
            settled = true;
            const stopped = isStopped();
            res.destroy();
            closeStream(stopped).then(() => {
              chunk.status = stopped ? 'paused' : 'idle';
              resolve();
            });
            return;
          }

          if (chunk.total && chunk.start + chunk.downloaded + buffer.length > requestEnd + 1) {
            settled = true;
            res.destroy();
            closeStream(false).then(() => reject(new Error('Response exceeded assigned range')));
            return;
          }
          const writable = fileStream.write(buffer);
          chunk.downloaded += buffer.length;
          this.downloadedBytes += buffer.length;
          this.transferred += buffer.length;

          if (!writable || this.speedLimit > 0) {
            res.pause();
            const drained = writable ? null : new Promise(done => {
              const stream = fileStream;
              const finishDrain = () => {
                stream.off('drain', finishDrain);
                stream.off('close', finishDrain);
                done();
              };
              stream.once('drain', finishDrain);
              stream.once('close', finishDrain);
            });
            Promise.all([drained, this.throttle(buffer.length)]).then(() => {
              if (!settled && this.status === 'downloading' && !isRunAborted() && fileStream) {
                res.resume();
              }
            });
          }
        });

        res.on('end', () => {
          responseEnded = true;
          if (settled) return;

          if (this.status !== 'downloading' || isRunAborted() || !fileStream) {
            settled = true;
            const stopped = isStopped();
            closeStream(stopped).then(() => {
              chunk.status = stopped ? 'paused' : 'idle';
              resolve();
            });
            return;
          }

          const short = chunk.total > 0 && chunk.start + chunk.downloaded < requestEnd + 1;
          const s = fileStream;
          fileStream = null;
          s.once('error', (err) => {
            if (settled) return;
            settled = true;
            if (isRunAborted()) {
              chunk.status = isStopped() ? 'paused' : 'idle';
              return resolve();
            }
            chunk.status = 'error';
            this._abortActiveRequests(req, true);
            reject(err);
          });
          s.once('close', () => {
            if (settled) return;
            settled = true;

            if (short) {
              // Server closed the range early: resume the remainder of this chunk
              if (attempt < MAX_CHUNK_RETRIES && this.status === 'downloading') {
                chunk.status = 'retrying';
                chunk.retries = (chunk.retries || 0) + 1;
                return this.downloadChunk(chunk, attempt + 1).then(resolve, reject);
              }
              chunk.status = 'error';
              this._abortActiveRequests(req, true);
              return reject(new Error(`Incomplete response for chunk ${chunk.id}`));
            }

            if (useRange && requestEnd < chunk.end) {
              const rate = (requestEnd - currentStart + 1) * 1000 / Math.max(1, Date.now() - requestedAt);
              chunk.rate = chunk.rate ? (chunk.rate + rate) / 2 : rate;
              return this.downloadChunk(chunk).then(resolve, reject);
            }
            if (!chunk.total) {
              this.totalBytes = chunk.total = chunk.downloaded;
              chunk.end = chunk.total - 1;
            }
            chunk.status = 'completed';
            this.wakeWorkers();
            resolve();
          });
          s.end();
        });

        res.on('error', (err) => streamFailed(err));
        res.on('close', () => {
          if (responseEnded || settled) return;
          streamFailed(null); // connection dropped before the response finished
        });
      });

      req.on('error', (err) => handleFailure(err));
      req.setTimeout(30000, () => {
        if (!settled && !responseEnded && !req.res?.isPaused()) req.destroy(new Error('Connection timed out'));
      });
      req.once('close', () => {
        const index = this.activeRequests.indexOf(req);
        if (index >= 0) this.activeRequests.splice(index, 1);
        if (!responseEnded && !settled && !fileStream) handleFailure(new Error('Connection closed'));
      });

      this.activeRequests.push(req);
      req.end();
    });
  }

  recalculateTotalDownloaded() {
    let total = 0;
    for (const c of this.chunks) {
      total += c.downloaded || 0;
    }
    this.downloadedBytes = total;
  }

  async assembleFiles() {
    this.status = 'assembling';
    this.stopSpeedMonitor();
    this.speed = this.eta = 0;
    if (Date.now() > this.lastTime) {
      this.peakSpeed = Math.max(this.peakSpeed, Math.round((this.transferred - this.lastBytes) * 1000 / (Date.now() - this.lastTime)));
    }
    this.emit('update', this.toJSON());

    const ordered = [...this.chunks].sort((a,b) => a.start - b.start);
    if (this.totalBytes && !validLayout(ordered, this.totalBytes)) throw new Error('Incomplete or overlapping file ranges');
    const hash = createHash('sha256');
    const single = ordered.length === 1;
    const temporary = single ? this.getChunkFilePath(ordered[0].id) :
      path.join(this.tempDir, `${this.id}_chunk_assembly.part`);
    const task = this;
    async function* parts() {
      for (const c of ordered) {
        const file = task.getChunkFilePath(c.id);
        if (c.status !== 'completed' || (await fs.promises.stat(file)).size !== c.total) {
          throw new Error(`Missing or incomplete segment ${c.id + 1}`);
        }
        for await (const buffer of fs.createReadStream(file, { highWaterMark: 512 * 1024 })) {
          if (task.status !== 'assembling') throw new Error('Assembly stopped');
          hash.update(buffer);
          yield buffer;
        }
      }
    }
    let finalPath;
    try {
      if (single) {
        // Verify in place and publish the existing part without another write.
        for await (const buffer of parts()) { /* hash computed by parts() */ }
      } else {
        await pipeline(parts(), fs.createWriteStream(temporary, { highWaterMark: 1024 * 1024 }));
      }
      if ((await fs.promises.stat(temporary)).size !== this.totalBytes) throw new Error('Assembled size mismatch');
      this.sha256 = hash.digest('hex');
      if (this.expectedHash && this.expectedHash !== this.sha256) {
        this.chunks = [];
        this.cleanupChunkFiles();
        throw new Error('SHA-256 verification failed');
      }
      if (this.status !== 'assembling') return;
      finalPath = this.getUniqueFilePath();
      // Publish only a verified, complete file. Never overwrite another task.
      try { await fs.promises.link(temporary, finalPath); }
      catch (err) {
        if (err.code === 'EEXIST') throw err;
        await fs.promises.copyFile(temporary, finalPath, fs.constants.COPYFILE_EXCL);
      }
    } finally {
      if (!single) await fs.promises.rm(temporary, { force: true }).catch(() => {});
    }

    this.cleanupChunkFiles();
    if (this.status === 'canceled') {
      if (this.removeParts) await fs.promises.rm(finalPath, {force:true});
      return;
    }
    this.finalPath = finalPath;
    this.status = 'completed';
    this.finishClock();
    this.speed = 0;
    this.eta = 0;
    this.downloadedBytes = this.totalBytes || this.downloadedBytes;
    this.emit('update', this.toJSON());
    this.emit('complete', { path: finalPath, filename: this.filename });
  }

  getUniqueFilePath() {
    let target = this.getFilePath();
    if (!fs.existsSync(target)) return target;

    const parsed = path.parse(target);
    let counter = 1;
    while (fs.existsSync(target)) {
      target = path.join(parsed.dir, `${parsed.name} (${counter})${parsed.ext}`);
      counter++;
    }
    this.filename = path.basename(target);
    return target;
  }

  pause() {
    if (!['downloading', 'connecting', 'queued'].includes(this.status)) return;
    this.status = 'paused';
    this.finishClock();
    this.mediaProcess?.kill();
    this.stopSpeedMonitor();
    for (const c of this.chunks) {
      if (c.status !== 'completed') c.status = 'paused';
    }
    // Destroying the requests makes each chunk flush its part file and resolve
    this._abortActiveRequests();
    this.activeRequests = [];
    this.speed = 0;
    this.eta = 0;
    this.emit('update', this.toJSON());
  }

  resume() {
    if (this.status === 'paused' || this.status === 'error') {
      this.start();
    }
  }

  cancel(deleteFiles = true) {
    this.removeParts = deleteFiles;
    this.pause();
    this.status = 'canceled';
    this.stopSpeedMonitor();

    if (deleteFiles) {
      this.cleanupChunkFiles();
      // Only ever delete the file this task actually produced (never a pre-existing file
      // that merely shares the target name)
      if (this.finalPath && fs.existsSync(this.finalPath)) {
        try { fs.unlinkSync(this.finalPath); } catch (e) { /* ignore */ }
      }
      if (this.subtitlePath) {
        try { fs.unlinkSync(this.subtitlePath); } catch { /* already removed */ }
      }
    }
    this.finalPath = null;
    this.subtitlePath = null;

    this.emit('update', this.toJSON());
  }

  startSpeedMonitor() {
    this.stopSpeedMonitor();
    this.speedTimer = setInterval(() => {
      const now = Date.now();
      const elapsed = (now - this.lastTime) / 1000;
      if (elapsed > 0) {
        const bytesDiff = Math.max(0, this.transferred - this.lastBytes);
        this.speed = Math.round(bytesDiff / elapsed);
        this.adjustWorkers(now);
        this.peakSpeed = Math.max(this.peakSpeed, this.speed);
        this.lastBytes = this.transferred;
        this.lastTime = now;

        // Calculate chunk speeds
        for (const c of this.chunks) {
          if (c.status === 'downloading') {
            const cDiff = Math.max(0, c.downloaded - (c.lastDownloaded || 0));
            c.speed = Math.round(cDiff / elapsed);
            c.lastDownloaded = c.downloaded;
          } else {
            c.speed = 0;
          }
        }

        // Calculate ETA
        if (this.totalBytes > 0 && this.speed > 0) {
          const remaining = Math.max(0, this.totalBytes - this.downloadedBytes);
          this.eta = Math.round(remaining / this.speed);
        } else {
          this.eta = 0;
        }

        this.emit('update', this.toJSON());
      }
    }, 500);
  }

  stopSpeedMonitor() {
    if (this.speedTimer) {
      clearInterval(this.speedTimer);
      this.speedTimer = null;
    }
  }
}

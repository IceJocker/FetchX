import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { v4 as uuidv4 } from 'uuid';
import { DownloadTask, probeUrl, sanitizeRequestHeaders } from './Downloader.js';
import { getDefaultDownloadDir, detectCategory, CATEGORIES } from './Categories.js';

export class QueueManager extends EventEmitter {
  constructor({ storagePath, maxConcurrent = 3 } = {}) {
    super();
    this.storagePath = storagePath || path.join(process.cwd(), 'data', 'downloads.json');
    this.maxConcurrent = maxConcurrent;
    this.tasks = new Map(); // id -> DownloadTask
    this.history = []; // serialized completed/cancelled task snapshots
    this._saveTimer = null;
    this.ensureStorage();
    this.loadState();
  }

  ensureStorage() {
    const dir = path.dirname(this.storagePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  loadState() {
    if (fs.existsSync(this.storagePath)) {
      try {
        const raw = fs.readFileSync(this.storagePath, 'utf-8');
        const data = JSON.parse(raw);
        if (Array.isArray(data)) {
          for (const item of data) {
            if (!item || !item.id || !item.url) continue;
            // Restore task
            const task = new DownloadTask({
              id: item.id,
              url: item.url,
              filename: item.filename,
              destinationDir: item.destinationDir,
              category: item.category,
              threads: item.threads,
              speedLimit: item.speedLimit,
              speedLimitIsCustom: item.speedLimitIsCustom,
              headers: sanitizeRequestHeaders(item.headers),
              metadata: { createdAt: item.createdAt, media: item.media, quality: item.quality, subtitle:item.subtitle }
            });

            task.totalBytes = item.totalBytes || 0;
            task.restored = true;
            for (const key of ['validator','expectedHash','contentType','sha256','elapsedMs','transferred','peakSpeed','estimated','mediaStep','mediaTracks']) {
              if (item[key] != null) task[key] = item[key];
            }
            task.downloadedBytes = item.downloadedBytes || 0;
            task.supportsRange = item.supportsRange || false;
            // Anything that was in flight when the app closed comes back paused
            const restoredStatus = ['downloading', 'connecting', 'assembling', 'queued'].includes(item.status)
              ? 'paused'
              : item.status;
            task.status = restoredStatus || 'paused';
            task.errorMessage = item.errorMessage || null;
            task.finalPath = item.finalPath || null;
            task.subtitlePath = item.subtitlePath || null;
            task.subtitleMessage = item.subtitleMessage || '';
            task.chunks = Array.isArray(item.chunks) ? item.chunks : [];
            if (task.status === 'paused') {
              for (const c of task.chunks) if (c.status !== 'completed') c.status = 'paused';
            }

            this.bindTaskEvents(task);
            this.tasks.set(task.id, task);
          }
        }
      } catch (e) {
        console.error('Failed to load tasks state:', e);
      }
    }
  }

  /**
   * High-frequency task updates (speed ticks every 500ms) only mark the state dirty;
   * the actual disk write is coalesced into one write per second.
   */
  scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flushState();
    }, 1000);
    if (this._saveTimer.unref) this._saveTimer.unref();
  }

  flushState() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    try {
      const serialized = Array.from(this.tasks.values()).map(t => t.toJSON());
      const tmp = this.storagePath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(serialized), 'utf-8');
      fs.renameSync(tmp, this.storagePath);
    } catch (e) {
      console.error('Failed to save tasks state:', e);
    }
  }

  // Backwards-compatible alias
  saveState() {
    this.flushState();
  }

  bindTaskEvents(task) {
    task.on('update', (data) => {
      this.emit('taskUpdate', data);
      this.scheduleSave();
    });

    task.on('complete', () => {
      this.emit('taskComplete', task.toJSON());
      this.processQueue();
      this.flushState();
    });

    task.on('error', (err) => {
      this.emit('taskError', { id: task.id, error: err.message });
      this.processQueue();
      this.flushState();
    });
  }

  async addTask({
    url,
    filename,
    category,
    destinationDir,
    threads = 8,
    speedLimit = 0,
    speedLimitIsCustom = false,
    headers = {},
    media = false,
    quality = 0,
    subtitle = null,
    autoStart = true
  }) {
    const id = uuidv4();
    let detectedName = filename;
    let resolvedCategory = (category && CATEGORIES[category]) ? category : undefined;
    const requestHeaders = sanitizeRequestHeaders(headers);

    // Try probe if filename or category not provided
    try {
      if (!detectedName) detectedName = media ? 'video.mp4' : (await probeUrl(url, requestHeaders)).filename;
      if (!resolvedCategory) resolvedCategory = detectCategory(detectedName);
    } catch (e) {
      // proceed with defaults
      if (!resolvedCategory) resolvedCategory = detectCategory(detectedName || '');
    }

    const task = new DownloadTask({
      id,
      url,
      filename: detectedName,
      category: resolvedCategory,
      destinationDir,
      threads,
      speedLimit,
      speedLimitIsCustom,
      headers: requestHeaders,
      metadata: { createdAt: new Date().toISOString(), media, quality, subtitle }
    });

    if (!autoStart) task.status = 'paused';
    this.bindTaskEvents(task);
    this.tasks.set(id, task);
    this.flushState();

    if (autoStart) {
      this.startTask(id);
    }
    if (!autoStart) this.emit('taskUpdate', task.toJSON());

    return task.toJSON();
  }

  /**
   * Applies the global speed limit (KB/s) to every task that does not have its own
   * per-task limit. Tasks created with an explicit limit keep it.
   */
  applyGlobalSpeedLimit(kbPerSec) {
    const bytesPerSec = Math.max(0, Number(kbPerSec) || 0) * 1024;
    for (const task of this.tasks.values()) {
      if (!task.speedLimitIsCustom) {
        task.speedLimit = bytesPerSec;
      }
    }
    this.flushState();
  }

  startTask(id) {
    const task = this.tasks.get(id);
    if (!task) return false;
    if (!['paused', 'error', 'queued'].includes(task.status)) return false;

    const activeCount = this.getActiveCount();
    if (activeCount >= this.maxConcurrent) {
      task.status = 'queued';
      this.emit('taskUpdate', task.toJSON());
      this.scheduleSave();
      return true;
    }

    task.start();
    return true;
  }

  pauseTask(id) {
    const task = this.tasks.get(id);
    if (!task) return false;
    task.pause();
    this.processQueue();
    return true;
  }

  resumeTask(id) {
    const task = this.tasks.get(id);
    if (!task) return false;
    return this.startTask(id);
  }

  restartTask(id) {
    const task = this.tasks.get(id);
    if (!task || task._runPromise) return false;
    task.cancel(true);
    task.elapsedMs = task.transferred = task.peakSpeed = 0;
    task.downloadedBytes = 0;
    task.totalBytes = 0;
    task.chunks = [];
    task.errorMessage = null;
    task.status = 'queued';
    return this.startTask(id);
  }

  cancelTask(id, deleteFiles = false) {
    const task = this.tasks.get(id);
    if (!task) return false;
    task.cancel(deleteFiles);
    this.tasks.delete(id);
    this.flushState();
    this.processQueue();
    return true;
  }

  pauseAll() {
    for (const task of this.tasks.values()) {
      if (task.status === 'downloading' || task.status === 'connecting' || task.status === 'queued') {
        task.pause();
      }
    }
    this.flushState();
  }

  resumeAll() {
    for (const task of this.tasks.values()) {
      if (task.status === 'paused') {
        this.startTask(task.id);
      }
    }
  }

  getActiveCount() {
    let count = 0;
    for (const task of this.tasks.values()) {
      if (task.status === 'downloading' || task.status === 'connecting' || task.status === 'assembling') {
        count++;
      }
    }
    return count;
  }

  processQueue() {
    const active = this.getActiveCount();
    if (active >= this.maxConcurrent) return;

    for (const task of this.tasks.values()) {
      if (task.status === 'queued') {
        task.start();
        if (this.getActiveCount() >= this.maxConcurrent) break;
      }
    }
  }

  getAllTasks() {
    return Array.from(this.tasks.values()).map(t => t.toJSON());
  }

  getTask(id) {
    const task = this.tasks.get(id);
    return task ? task.toJSON() : null;
  }
}

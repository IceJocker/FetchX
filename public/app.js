// FetchX Frontend Core Application
let tasks = [];
let selectedTaskId = null;
let inspectedTaskId = null;
let currentActiveModalTaskId = null;
let currentFilter = 'all';
let currentCategory = null;
let settings = {};
let ws = null;
// Cookie/Referer/User-Agent captured by the browser extension for the URL
// currently shown in the "Download File Info" modal (empty for manual URLs).
let pendingRequestHeaders = {};
let pendingMediaUrl = '';

// Audio Chime Synthesizer
function playSuccessChime() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.type = 'sine';
    osc.frequency.setValueAtTime(587.33, ctx.currentTime); // D5
    osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.15); // A5
    gain.gain.setValueAtTime(0.15, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.35);
    osc.start();
    osc.stop(ctx.currentTime + 0.35);
  } catch (e) {
    // Audio context not allowed or supported
  }
}

// Utility: format bytes
function formatBytes(bytes, decimals = 1) {
  if (!bytes || bytes <= 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
}

// Utility: format speed
function formatSpeed(bytesPerSec) {
  if (!bytesPerSec || bytesPerSec <= 0) return '0 KB/s';
  return formatBytes(bytesPerSec) + '/s';
}

// Utility: format ETA seconds
function formatEta(seconds) {
  if (!seconds || seconds <= 0 || !isFinite(seconds)) return '--';
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m`;
}

const standalonePrompt = location.search === '?prompt' && !!window.desktop;
if (standalonePrompt) {
  document.body.classList.add('standalone-prompt');
  window.desktop.onPrompt(openDownloadInfoModalWithData);
}
// Initialize WebSocket Connection
function initWebSocket() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}/ws`;
  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    console.log('Connected to FetchX Core Engine');
  };

  ws.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      handleWsMessage(data);
    } catch (e) {
      console.error('WebSocket parse error:', e);
    }
  };

  ws.onclose = () => {
    console.log('WebSocket disconnected. Reconnecting in 2s...');
    setTimeout(initWebSocket, 2000);
  };
}

function handleWsMessage(msg) {
  if (msg.type === 'initial') {
    tasks = msg.payload.tasks || [];
    settings = msg.payload.settings || {};
    syncSettingsUI();
    renderTasks();
  } else if (msg.type === 'taskUpdate') {
    const updated = msg.payload;
    if (updated.status === 'canceled') {
      tasks = tasks.filter(t => t.id !== updated.id);
      if (selectedTaskId === updated.id) selectedTaskId = null;
      renderTasks();
      return;
    }
    const index = tasks.findIndex(t => t.id === updated.id);
    if (index >= 0) {
      tasks[index] = updated;
    } else {
      tasks.push(updated);
    }
    renderTasks();
    if (inspectedTaskId === updated.id) {
      renderSegmentInspector(updated);
    }
    if (currentActiveModalTaskId === updated.id) {
      updateActiveDownloadModal(updated);
    }
  } else if (msg.type === 'taskComplete') {
    if (standalonePrompt) return;
    const completed = msg.payload;
    if (!window.desktop) {
      showToast(`Download Complete: ${completed.filename}`, 'success');
      playSuccessChime();
    }
    if (currentActiveModalTaskId === completed.id) {
      updateActiveDownloadModal(completed);
    }
  } else if (msg.type === 'taskError') {
    showToast(`Download Error: ${msg.payload.error}`, 'error');
  } else if (msg.type === 'showDownloadProgress') {
    if (!tasks.some(t => t.id === msg.payload.id)) tasks.unshift(msg.payload);
    renderTasks();
    openActiveDownloadModal(msg.payload.id);
  } else if (msg.type === 'showDownloadDialog') {
    openDownloadInfoModalWithData(msg.payload);
  }
}

// Sync Settings UI
function syncSettingsUI() {
  document.getElementById('setting-dir').value = settings.downloadDir || '';
  document.getElementById('setting-threads').value = settings.defaultThreads || 8;
  document.getElementById('setting-concurrent').value = settings.maxConcurrent || 3;

  const speedToggle = document.getElementById('toggle-speed-limit');
  const speedInput = document.getElementById('input-speed-limit');
  if (pendingMediaUrl) showMediaMode();
  if (settings.speedLimit > 0) {
    speedToggle.checked = true;
    speedInput.disabled = false;
    speedInput.value = settings.speedLimit;
  } else {
    speedToggle.checked = false;
    speedInput.disabled = true;
  }
}

// Keep background windows idle while retaining the latest task snapshots.
document.addEventListener('visibilitychange', () => { if (!document.hidden) renderTasks(); });
function escapeText(value) {
  return String(value).replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[c]);
}
function renderTasks() {
  if (standalonePrompt || document.hidden) return;
  const tbody = document.getElementById('downloads-tbody');
  const emptyState = document.getElementById('empty-state');

  // Filter tasks
  let filtered = tasks.filter(t => {
    if (currentCategory && t.category !== currentCategory) return false;
    if (currentFilter === 'downloading') return t.status === 'downloading' || t.status === 'connecting' || t.status === 'assembling';
    if (currentFilter === 'completed') return t.status === 'completed';
    if (currentFilter === 'paused') return t.status === 'paused';
    return true;
  });

  // Update counts
  updateCounts();

  if (filtered.length === 0) {
    tbody.innerHTML = '';
    emptyState.classList.remove('hidden');
    return;
  }

  emptyState.classList.add('hidden');

  tbody.innerHTML = filtered.map(t => {
    const isSelected = selectedTaskId === t.id;
    const percent = Math.min(t.estimated ? 99.9 : 100, t.percent || 0);
    const speedStr = (t.status === 'downloading' && t.speed > 0) ? formatSpeed(t.speed) : '--';
    const etaStr = (t.status === 'downloading' && t.eta > 0) ? formatEta(t.eta) : '--';

    let actionBtnHtml = '';
    if (t.status === 'downloading' || t.status === 'connecting') {
      actionBtnHtml = `<button class="action-btn" onclick="pauseTask('${t.id}')" title="Pause"><i class="fa-solid fa-pause"></i></button>`;
    } else if (t.status === 'paused' || t.status === 'error') {
      actionBtnHtml = `<button class="action-btn" onclick="resumeTask('${t.id}')" title="Resume"><i class="fa-solid fa-play"></i></button>`;
    } else if (t.status === 'completed') {
      actionBtnHtml = `
        <button class="action-btn" onclick="openFile('${t.id}')" title="Open File"><i class="fa-solid fa-arrow-up-right-from-square"></i></button>
        <button class="action-btn" onclick="openFolder('${t.id}')" title="Open Folder"><i class="fa-solid fa-folder"></i></button>
      `;
    }

    return `
      <tr data-task="${t.id}" class="${isSelected ? 'selected' : ''}" onclick="selectTask('${t.id}')" ondblclick="openActiveDownloadModal('${t.id}')">
        <td><input type="checkbox" ${isSelected ? 'checked' : ''} onclick="event.stopPropagation(); selectTask('${t.id}')"></td>
        <td>
          <div class="file-cell">
            ${fileIcon(t)}
            <div>
              <div class="file-name-title" title="${escapeText(t.filename)}">${escapeText(t.filename)}</div>
              <div class="file-url-sub" title="${escapeText(t.url)}">${escapeText(t.url)}</div>
            </div>
          </div>
        </td>
        <td>${t.estimated ? '≈ ' : ''}${formatBytes(t.totalBytes)}</td>
        <td>
          <div class="progress-container">
            <div class="progress-bar-bg">
              <div class="progress-bar-fill" style="width: ${percent}%;"></div>
            </div>
            <div class="progress-text">
              <span>${t.estimated ? '≈ ' : ''}${percent}%</span>
              <span>${formatBytes(t.downloadedBytes)}</span>
            </div>
          </div>
        </td>
        <td><span class="status-pill ${t.status}">${t.status}</span></td>
        <td style="font-family: var(--font-mono);">${speedStr}</td>
        <td style="font-family: var(--font-mono);">${etaStr}</td>
        <td><span class="badge ${t.chunks.length > 1 ? 'badge-accent' : ''}">${t.media ? 'Media' : t.chunks.length ? `${t.chunks.length} parts` : '—'}</span></td>
        <td>
          <div class="table-actions">
            ${actionBtnHtml}
            <button class="action-btn btn-inspect" onclick="event.stopPropagation(); inspectSegments('${t.id}')" title="Inspect IDM Segments">
              <i class="fa-solid fa-chart-simple"></i>
            </button>
            <button class="action-btn" onclick="event.stopPropagation(); deleteTask('${t.id}')" title="Delete">
              <i class="fa-solid fa-trash"></i>
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

// Update Badge Counts & Global Stats
function updateCounts() {
  const allCount = tasks.length;
  const downCount = tasks.filter(t => t.status === 'downloading' || t.status === 'connecting' || t.status === 'assembling').length;
  const compCount = tasks.filter(t => t.status === 'completed').length;
  const pauseCount = tasks.filter(t => t.status === 'paused').length;

  document.getElementById('count-all').innerText = allCount;
  document.getElementById('count-downloading').innerText = downCount;
  document.getElementById('count-completed').innerText = compCount;
  document.getElementById('count-paused').innerText = pauseCount;

  // Categories
  const categories = ['Compressed', 'Programs', 'Videos', 'Audio', 'Documents', 'Images', 'General'];
  categories.forEach(cat => {
    const el = document.getElementById(`count-cat-${cat.toLowerCase()}`);
    if (el) {
      el.innerText = tasks.filter(t => t.category === cat).length;
    }
  });

  // Global speed
  let totalSpeed = 0;
  let totalThreads = 0;
  tasks.forEach(t => {
    if (t.status === 'downloading') {
      totalSpeed += (t.speed || 0);
      totalThreads += t.chunks.filter(c => ['connecting','downloading'].includes(c.status)).length;
    }
  });
  document.getElementById('global-speed').innerText = formatSpeed(totalSpeed);
  document.getElementById('global-threads').innerText = totalThreads;
}

// Select Task
function selectTask(id) {
  selectedTaskId = (selectedTaskId === id) ? null : id;
  for (const row of document.querySelectorAll('#downloads-tbody tr[data-task]')) {
    const selected = row.dataset.task === selectedTaskId;
    row.classList.toggle('selected', selected);
    row.querySelector('input').checked = selected;
  }
}

// REST Actions
async function pauseTask(id) {
  await fetch(`/api/tasks/${id}/pause`, { method: 'POST' });
}

async function resumeTask(id) {
  await fetch(`/api/tasks/${id}/resume`, { method: 'POST' });
}

async function deleteTask(id) {
  if (confirm('Are you sure you want to delete this download?')) {
    await fetch(`/api/tasks/${id}?deleteFiles=true`, { method: 'DELETE' });
    tasks = tasks.filter(t => t.id !== id);
    if (selectedTaskId === id) selectedTaskId = null;
    if (inspectedTaskId === id) closeSegmentsModal();
    renderTasks();
  }
}

async function openFile(id) {
  await fetch(`/api/tasks/${id}/open-file`, { method: 'POST' });
}

async function openFolder(id) {
  await fetch(`/api/tasks/${id}/open-folder`, { method: 'POST' });
}

// Toolbar Action Listeners
document.getElementById('btn-add-url').addEventListener('click', openDownloadInfoModal);

document.getElementById('btn-resume-selected').addEventListener('click', () => {
  if (selectedTaskId) resumeTask(selectedTaskId);
  else showToast('Please select a download first', 'info');
});

document.getElementById('btn-pause-selected').addEventListener('click', () => {
  if (selectedTaskId) pauseTask(selectedTaskId);
  else showToast('Please select a download first', 'info');
});

document.getElementById('btn-delete-selected').addEventListener('click', () => {
  if (selectedTaskId) deleteTask(selectedTaskId);
  else showToast('Please select a download first', 'info');
});

document.getElementById('btn-resume-all').addEventListener('click', async () => {
  await fetch('/api/tasks/resume-all', { method: 'POST' });
  showToast('Resuming all paused downloads', 'info');
});

document.getElementById('btn-pause-all').addEventListener('click', async () => {
  await fetch('/api/tasks/pause-all', { method: 'POST' });
  showToast('Paused all active downloads', 'info');
});

// Speed Limiter Switch
const speedSwitch = document.getElementById('toggle-speed-limit');
const speedInput = document.getElementById('input-speed-limit');

speedSwitch.addEventListener('change', async () => {
  const enabled = speedSwitch.checked;
  speedInput.disabled = !enabled;
  const limitVal = enabled ? parseInt(speedInput.value || 1024, 10) : 0;
  await fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ speedLimit: limitVal })
  });
  showToast(enabled ? `Speed limit set to ${limitVal} KB/s` : 'Speed limiter disabled', 'info');
});

speedInput.addEventListener('change', async () => {
  if (speedSwitch.checked) {
    const limitVal = parseInt(speedInput.value || 1024, 10);
    await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ speedLimit: limitVal })
    });
  }
});

// Sidebar Navigation Filters
document.querySelectorAll('.sidebar-menu .menu-item').forEach(item => {
  item.addEventListener('click', () => {
    document.querySelectorAll('.sidebar-menu .menu-item').forEach(m => m.classList.remove('active'));
    item.classList.add('active');

    if (item.dataset.filter) {
      currentFilter = item.dataset.filter;
      currentCategory = null;
    } else if (item.dataset.category) {
      currentFilter = 'all';
      currentCategory = item.dataset.category;
    }
    renderTasks();
  });
});

// IDM DOWNLOAD FILE INFO POPUP CONTROLLER
const infoModal = document.getElementById('modal-download-info');
const infoUrl = document.getElementById('info-url');
const infoFilename = document.getElementById('info-filename');
const infoCategory = document.getElementById('info-category');
const infoDestDir = document.getElementById('info-destination-dir');
const infoThreads = document.getElementById('info-threads');
const infoQuality = document.getElementById('info-quality');
const subtitleSelect = document.getElementById('info-subtitle');
const detectButton = document.getElementById('detect-subtitles');
let subtitleRequest;
function resetSubtitles() {
  subtitleRequest?.abort();
  subtitleRequest = null;
  subtitleSelect.replaceChildren(new Option('No subtitles',''));
  subtitleSelect.disabled = true;
  detectButton.disabled = false;
  detectButton.textContent = 'Detect subtitles';
}
detectButton.addEventListener('click', async () => {
  resetSubtitles();
  const request = subtitleRequest = new AbortController();
  detectButton.disabled = true;
  detectButton.textContent = 'Checking…';
  try {
    const result = await fetch('/api/subtitles', {
      method:'POST', headers:{'Content-Type':'application/json'}, signal:request.signal,
      body:JSON.stringify({url:pendingMediaUrl,headers:{Referer:pendingRequestHeaders.Referer}})
    });
    if (!result.ok) throw new Error('Subtitle lookup failed');
    const {languages} = await result.json();
    if (request.signal.aborted) return;
    if (!languages.length) subtitleSelect.options[0].text = 'No subtitles found';
    for (const auto of [false,true]) {
      const group = document.createElement('optgroup');
      group.label = auto ? 'Automatic captions and translations' : 'Provided subtitles';
      for (const lang of languages.filter(l => l.auto === auto).sort((a,b) => a.name.localeCompare(b.name))) {
        group.append(new Option(`${lang.name} (${lang.code})${auto ? ' · auto' : ''}`,
          JSON.stringify({code:lang.code,auto})));
      }
      if (group.childElementCount) subtitleSelect.append(group);
    }
    subtitleSelect.disabled = !languages.length;
  } catch {
    if (!request.signal.aborted) subtitleSelect.options[0].text = 'Could not check subtitles';
  } finally {
    if (!request.signal.aborted) {
      detectButton.disabled = false;
      detectButton.textContent = 'Check again';
    }
  }
});
function setMediaSource(url = '') {
  resetSubtitles();
  document.getElementById('subtitle-group').hidden = !url;
  pendingMediaUrl = url;
  infoThreads.closest('.form-group').style.display = url ? 'none' : '';
  infoQuality.parentElement.style.display = url ? '' : 'none';
  infoQuality.value = '0';
}
const infoThreadsVal = document.getElementById('info-threads-val');
const infoSpeedLimit = document.getElementById('info-speed-limit');
const infoFileSize = document.getElementById('info-file-size');
const infoRangeBadge = document.getElementById('info-range-badge');
const infoContentType = document.getElementById('info-content-type');
function showMediaMode() {
  const limited = Number(infoSpeedLimit.value) > 0 || settings.speedLimit > 0;
  const max = limited ? 1 : Math.min(8, Number(infoThreads.value) || 8);
  infoRangeBadge.textContent = max === 1 ? '1 media worker' : `Up to ${max} fragments`;
  infoRangeBadge.title = 'Parallel fragments for supported HLS and DASH streams. Other sources may use one connection.';
}
infoSpeedLimit.addEventListener('input', () => { if (pendingMediaUrl) showMediaMode(); });

infoThreads.addEventListener('input', () => {
  infoThreadsVal.innerText = `Up to ${infoThreads.value}`;
});

// Editing the URL invalidates the headers captured for the original request.
infoUrl.addEventListener('input', () => {
  setMediaSource();
  pendingRequestHeaders = {};
});

function openDownloadInfoModal() {
  setMediaSource();
  infoCategory.value = 'General';
  pendingRequestHeaders = {};
  infoModal.classList.add('active');
  infoUrl.value = '';
  infoFilename.value = '';
  infoDestDir.value = settings.downloadDir || '';
  infoThreads.value = settings.defaultThreads || 8;
  infoThreadsVal.innerText = `Up to ${infoThreads.value}`;
  infoSpeedLimit.value = '';
  infoFileSize.innerText = 'Paste URL to probe';
  infoRangeBadge.innerHTML = '--';
  infoContentType.innerText = '--';

  // Auto-check clipboard
  if (navigator.clipboard && navigator.clipboard.readText) {
    navigator.clipboard.readText().then(text => {
      if (text && (text.startsWith('http://') || text.startsWith('https://'))) {
        infoUrl.value = text;
        triggerInfoProbe(text);
      }
    }).catch(() => {});
  }
  infoUrl.focus();
}

function openDownloadInfoModalWithData(data) {
  setMediaSource(data.media ? data.url : '');
  if (data.media && [360,480,720,1080,2160].includes(data.quality)) infoQuality.value = String(data.quality);
  pendingRequestHeaders = (data.headers && typeof data.headers === 'object' && !Array.isArray(data.headers))
    ? data.headers
    : {};
  infoModal.classList.add('active');
  infoUrl.value = data.url || '';
  infoFilename.value = data.filename || '';
  infoCategory.value = data.category || 'General';
  infoDestDir.value = data.destinationDir || settings.downloadDir || '';
  infoThreads.value = data.threads || settings.defaultThreads || 8;
  infoThreadsVal.innerText = `Up to ${infoThreads.value}`;
  infoSpeedLimit.value = '';

  infoFileSize.innerText = data.totalBytes > 0 ? formatBytes(data.totalBytes) : 'Unknown (Stream)';
  infoRangeBadge.title = '';
  if (data.media) showMediaMode();
  else if (data.supportsRange) {
    infoRangeBadge.textContent = 'Adaptive';
  } else {
    infoRangeBadge.innerHTML = '<span style="color:var(--warning)">Single Stream</span>';
  }
  infoContentType.innerText = data.contentType || 'Binary';

  infoFilename.focus();
}

function closeDownloadInfoModal() {
  resetSubtitles();
  if (standalonePrompt) window.desktop.run('close');
  pendingMediaUrl = '';
  infoModal.classList.remove('active');
}

// Category change auto-updates folder path
infoCategory.addEventListener('change', () => {
  const cat = infoCategory.value;
  const base = settings.downloadDir || '';
  if (base) {
    const sep = base.includes('\\') ? '\\' : '/';
    infoDestDir.value = `${base}${sep}${cat}`;
  }
});

// Browse Folder Button
document.getElementById('btn-browse-folder').addEventListener('click', async () => {
  try {
    if (window.desktop) {
      const result = await window.desktop.run('browse');
      if (result.filePaths[0]) infoDestDir.value = result.filePaths[0];
      return;
    }
    const res = await fetch('/api/browse-folder', { method: 'POST' });
    const data = await res.json();
    if (data.selectedPath) {
      infoDestDir.value = data.selectedPath;
    }
  } catch (err) {
    showToast('Could not open folder browser', 'error');
  }
});

// Probe Button
document.getElementById('btn-info-probe').addEventListener('click', () => {
  const url = infoUrl.value.trim();
  if (url) triggerInfoProbe(url);
});

async function triggerInfoProbe(url) {
  if (url.startsWith('blob:') || url.startsWith('data:')) {
    showToast('Blob/data URLs are browser memory objects and cannot be accessed externally.', 'error');
    return;
  }

  infoFileSize.innerText = 'Checking server...';
  infoRangeBadge.innerHTML = 'Probing...';
  infoContentType.innerText = 'Analyzing...';

  try {
    const res = await fetch('/api/probe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, headers: pendingRequestHeaders, media: pendingMediaUrl === url })
    });
    const info = await res.json();
    if (infoUrl.value.trim() !== url) return;

    if (info.error) {
      infoFileSize.innerText = 'Unavailable';
      infoRangeBadge.innerHTML = '<span style="color:var(--danger)">Failed</span>';
      return;
    }

    infoFileSize.innerText = info.totalBytes > 0 ? formatBytes(info.totalBytes) : 'Unknown (Stream)';
    infoRangeBadge.title = '';
    if (info.media) {
      if (pendingMediaUrl !== url) setMediaSource(url);
      showMediaMode();
    } else if (info.supportsRange) {
      infoRangeBadge.textContent = 'Adaptive';
    } else {
      infoRangeBadge.innerHTML = '<span style="color:var(--warning)">Single Stream</span>';
    }
    infoContentType.innerText = info.contentType || 'Binary';

    if (info.filename && !infoFilename.value) {
      infoFilename.value = info.filename;
    }
    if (info.category && infoCategory.value === 'General' && infoDestDir.value === settings.downloadDir) {
      infoCategory.value = info.category;
      infoCategory.dispatchEvent(new Event('change'));
    }
  } catch (err) {
    infoFileSize.innerText = 'Error probing URL';
  }
}

// Start Download (Now)
document.getElementById('btn-start-now').addEventListener('click', () => {
  submitDownloadTask(true);
});

// Download Later (Queue)
document.getElementById('btn-download-later').addEventListener('click', () => {
  submitDownloadTask(false);
});

async function submitDownloadTask(autoStart = true) {
  const url = infoUrl.value.trim();
  if (!url) {
    showToast('Please enter a valid URL', 'error');
    return;
  }

  if (url.startsWith('blob:') || url.startsWith('data:')) {
    showToast('Blob/data URLs are browser-internal memory objects.', 'error');
    return;
  }

  const filename = infoFilename.value.trim();
  const category = infoCategory.value;
  const destinationDir = infoDestDir.value.trim();
  const threads = parseInt(infoThreads.value, 10);
  const speedLimit = parseInt(infoSpeedLimit.value || 0, 10);

  try {
    const res = await fetch('/api/tasks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, filename, category, destinationDir, threads, speedLimit,
        headers: pendingRequestHeaders, media: url === pendingMediaUrl, quality: Number(infoQuality.value),
        subtitle: url === pendingMediaUrl && subtitleSelect.value ? JSON.parse(subtitleSelect.value) : null, autoStart })
    });
    const task = await res.json();
    if (!res.ok) throw new Error(task.error || 'Could not add download');
    if (!tasks.some(t => t.id === task.id)) tasks.unshift(task);
    renderTasks();
    closeDownloadInfoModal();
    if (autoStart) {
      if (!window.desktop) openActiveDownloadModal(task.id);
      showToast(`Started downloading: ${task.filename}`, 'success');
    } else {
      showToast(`Added to queue (Download Later): ${task.filename}`, 'info');
    }
  } catch (err) {
    showToast('Failed to queue download', 'error');
  }
}

// IDM-STYLE SEGMENT INSPECTOR MODAL
function inspectSegments(id) {
  if (window.desktop) return window.desktop.run('progress', id);
  const task = tasks.find(t => t.id === id);
  if (!task) return;
  inspectedTaskId = id;
  document.getElementById('modal-segments').classList.add('active');
  renderSegmentInspector(task);
}

function closeSegmentsModal() {
  inspectedTaskId = null;
  document.getElementById('modal-segments').classList.remove('active');
}

function renderSegmentInspector(task) {
  document.getElementById('segment-modal-title').innerText = task.filename;
  document.getElementById('segment-modal-status').innerText = task.status.toUpperCase();
  document.getElementById('segment-modal-status').className = `badge status-pill ${task.status}`;

  document.getElementById('seg-total-size').innerText = formatBytes(task.totalBytes);
  document.getElementById('seg-downloaded').innerText = `${formatBytes(task.downloadedBytes)} (${task.percent || 0}%)`;
  document.getElementById('seg-speed').innerText = formatSpeed(task.speed);
  document.getElementById('seg-eta').innerText = formatEta(task.eta);
  document.getElementById('seg-thread-count').innerText = task.threads;

  // Render Composite Graphic Bar (IDM Style!)
  const compositeBar = document.getElementById('composite-bar');
  if (task.chunks && task.chunks.length > 0) {
    compositeBar.innerHTML = [...task.chunks].sort((a,b) => a.start - b.start).map(chunk => {
      const chunkPct = chunk.total > 0 ? ((chunk.downloaded / chunk.total) * 100).toFixed(1) : 0;
      const flexWeight = chunk.total > 0 ? chunk.total : 1;
      return `
        <div class="composite-chunk ${chunk.status}" style="flex: ${flexWeight};" title="Part #${chunk.id + 1}: ${chunkPct}%">
          <div class="composite-chunk-fill" style="width: ${chunkPct}%;"></div>
        </div>
      `;
    }).join('');
  } else {
    compositeBar.innerHTML = `
      <div class="composite-chunk" style="flex: 1;">
        <div class="composite-chunk-fill" style="width: ${task.percent || 0}%;"></div>
      </div>
    `;
  }

  // Render Chunks Table
  const tbody = document.getElementById('chunks-tbody');
  if (task.chunks && task.chunks.length > 0) {
    tbody.innerHTML = task.chunks.map(chunk => {
      const pct = chunk.total > 0 ? ((chunk.downloaded / chunk.total) * 100).toFixed(1) : 0;
      const speedStr = chunk.speed > 0 ? formatSpeed(chunk.speed) : '--';
      return `
        <tr>
          <td><span class="badge badge-accent">#${chunk.id + 1}</span></td>
          <td>${chunk.start} - ${chunk.end}</td>
          <td>${formatBytes(chunk.total)}</td>
          <td>${formatBytes(chunk.downloaded)} (${pct}%)</td>
          <td class="chunk-progress-cell">
            <div class="chunk-progress-bar">
              <div class="chunk-progress-bar-fill" style="width: ${pct}%;"></div>
            </div>
          </td>
          <td>${speedStr}</td>
          <td><span class="status-pill ${chunk.status}">${chunk.status}</span></td>
        </tr>
      `;
    }).join('');
  } else {
    tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; color: var(--text-dim);">Single-stream download (No Range partitioning)</td></tr>`;
  }
}

// SETTINGS MODAL
document.getElementById('btn-settings').addEventListener('click', () => {
  document.getElementById('modal-settings').classList.add('active');
});

function closeSettingsModal() {
  document.getElementById('modal-settings').classList.remove('active');
}

document.getElementById('btn-save-settings').addEventListener('click', async () => {
  const downloadDir = document.getElementById('setting-dir').value.trim();
  const defaultThreads = parseInt(document.getElementById('setting-threads').value, 10);
  const maxConcurrent = parseInt(document.getElementById('setting-concurrent').value, 10);

  await fetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ downloadDir, defaultThreads, maxConcurrent })
  });

  closeSettingsModal();
  showToast('Settings saved successfully', 'success');
});

// ACTIVE DOWNLOAD & COMPLETION MODAL CONTROLLER
const activeModal = document.getElementById('modal-active-download');
const activeTitle = document.getElementById('active-dialog-title');
const activeStatusBadge = document.getElementById('active-dialog-status-badge');
const activeFilename = document.getElementById('active-filename');
const activeFilepath = document.getElementById('active-filepath');
const activePercent = document.getElementById('active-percent');
const activeBytes = document.getElementById('active-bytes');
const activeBarFill = document.getElementById('active-bar-fill');
const activeSpeed = document.getElementById('active-speed');
const activeEta = document.getElementById('active-eta');
const activeThreads = document.getElementById('active-threads');
const activeResume = document.getElementById('active-resume');
const activeSegmentsBar = document.getElementById('active-segments-bar');
const activeCompletionBanner = document.getElementById('active-completion-banner');
const activeCompleteMsg = document.getElementById('active-complete-message');
const activeDownloadingBtns = document.getElementById('active-downloading-btns');
const activeCompletedBtns = document.getElementById('active-completed-btns');
const btnActivePauseToggle = document.getElementById('btn-active-pause-toggle');

function openActiveDownloadModal(taskId) {
  if (window.desktop) return window.desktop.run('progress', taskId);
  currentActiveModalTaskId = taskId;
  activeModal.classList.add('active');
  const task = tasks.find(t => t.id === taskId);
  if (task) {
    updateActiveDownloadModal(task);
  }
}

function closeActiveDownloadModal() {
  currentActiveModalTaskId = null;
  activeModal.classList.remove('active');
}

function updateActiveDownloadModal(task) {
  if (!task) return;

  const isCompleted = task.status === 'completed';

  if (isCompleted) {
    activeTitle.innerHTML = '<i class="fa-solid fa-circle-check text-success" style="color:var(--success)"></i> Download Complete!';
    activeStatusBadge.innerText = 'FINISHED';
    activeStatusBadge.className = 'badge status-pill completed';
    activeDownloadingBtns.classList.add('hidden');
    activeCompletedBtns.classList.remove('hidden');
    activeCompletionBanner.classList.remove('hidden');
    activeCompleteMsg.innerText = `File has been assembled and saved to: ${task.filePath || task.destinationDir}`;
  } else {
    activeTitle.innerHTML = '<i class="fa-solid fa-arrow-down-long text-accent"></i> Downloading File';
    activeStatusBadge.innerText = task.status.toUpperCase();
    activeStatusBadge.className = `badge status-pill ${task.status}`;
    activeDownloadingBtns.classList.remove('hidden');
    activeCompletedBtns.classList.add('hidden');
    activeCompletionBanner.classList.add('hidden');

    if (task.status === 'paused') {
      btnActivePauseToggle.innerHTML = '<i class="fa-solid fa-play"></i> Resume';
    } else {
      btnActivePauseToggle.innerHTML = '<i class="fa-solid fa-pause"></i> Pause';
    }
  }

  activeFilename.innerText = task.filename || 'download';
  activeFilepath.innerText = `Save Location: ${task.filePath || task.destinationDir}`;
  const pct = task.percent || 0;
  activePercent.innerText = `${pct}%`;
  activeBytes.innerText = `${formatBytes(task.downloadedBytes)} of ${formatBytes(task.totalBytes)}`;
  activeBarFill.style.width = `${pct}%`;

  activeSpeed.innerText = task.status === 'downloading' ? formatSpeed(task.speed) : '--';
  activeEta.innerText = task.status === 'downloading' ? formatEta(task.eta) : '--';
  activeThreads.innerText = `${task.threads || 1} parts`;
  activeResume.innerText = task.supportsRange ? 'Supported' : 'Single Stream';

  // Render active segment blocks
  if (task.chunks && task.chunks.length > 0) {
    activeSegmentsBar.innerHTML = [...task.chunks].sort((a,b) => a.start - b.start).map(chunk => {
      const chunkPct = chunk.total > 0 ? ((chunk.downloaded / chunk.total) * 100).toFixed(1) : 0;
      const flexWeight = chunk.total > 0 ? chunk.total : 1;
      return `
        <div class="composite-chunk ${chunk.status}" style="flex: ${flexWeight};" title="Part #${chunk.id + 1}: ${chunkPct}%">
          <div class="composite-chunk-fill" style="width: ${chunkPct}%;"></div>
        </div>
      `;
    }).join('');
  } else {
    activeSegmentsBar.innerHTML = `
      <div class="composite-chunk" style="flex: 1;">
        <div class="composite-chunk-fill" style="width: ${pct}%;"></div>
      </div>
    `;
  }
}

// Active Modal Button Listeners
btnActivePauseToggle.addEventListener('click', () => {
  if (!currentActiveModalTaskId) return;
  const task = tasks.find(t => t.id === currentActiveModalTaskId);
  if (task) {
    if (task.status === 'downloading' || task.status === 'connecting') {
      pauseTask(currentActiveModalTaskId);
    } else {
      resumeTask(currentActiveModalTaskId);
    }
  }
});

document.getElementById('btn-active-cancel').addEventListener('click', () => {
  if (currentActiveModalTaskId) {
    deleteTask(currentActiveModalTaskId);
    closeActiveDownloadModal();
  }
});

document.getElementById('btn-active-open-media').addEventListener('click', () => {
  if (currentActiveModalTaskId) {
    openFile(currentActiveModalTaskId);
  }
});

document.getElementById('btn-active-open-folder').addEventListener('click', () => {
  if (currentActiveModalTaskId) {
    openFolder(currentActiveModalTaskId);
  }
});

// Toast notification helper
function showToast(text, type = 'info') {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  let icon = 'fa-circle-info';
  if (type === 'success') icon = 'fa-circle-check';
  if (type === 'error') icon = 'fa-triangle-exclamation';

  toast.innerHTML = `<i class="fa-solid ${icon}"></i> <span></span>`;
  toast.querySelector('span').textContent = text;
  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transition = 'opacity 0.3s ease';
    setTimeout(() => toast.remove(), 300);
  }, 3500);
}

// On start
initWebSocket();

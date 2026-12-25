'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const { createInterface } = require('node:readline');

// The official extension tracks DOM players. MSG 12 requests a player lookup;
// its ACK identifies the browser window, element and tab. MSG 9 follows with
// viewport-relative CSS coordinates and the current device pixel ratio.
function createPlayer({ send, display, log }) {
  const pending = new Map();
  const windows = new Map();
  const players = new Map();
  const latest = new Map();
  function retry(candidate) {
    if (latest.get(candidate.tab) !== candidate || candidate.retries >= 4) return;
    const delay = 600 * 2 ** candidate.retries++;
    setTimeout(() => {
      if (latest.get(candidate.tab) === candidate) locate(candidate);
    }, delay).unref();
  }
  const active = new Map();
  const earlyBounds = new Map();
  function hide(id) {
    const windowId = players.get(id)?.windowId;
    if (active.get(windowId) === id) {
      active.delete(windowId);
      display(null, windowId);
    }
  }
  function render(id) {
    const player = players.get(id);
    if (!player?.bounds || !player.visible) return hide(id);
    const win = windows.get(player.windowId);
    if (win) win.playerId = id;
    if (!win || win.hidden || ![win.x,win.y,win.width,win.height].every(Number.isFinite)) return hide(id);
    active.set(player.windowId, id);
    display({ ...player, window: win }, player.windowId);
  }
  function locate(candidate) {
    const { tab, port, payload } = candidate;
    if (!(tab > 0)) return;
    candidate.retries ??= 0;
    latest.delete(tab);
    latest.set(tab, candidate);
    if (latest.size > 128) latest.delete(latest.keys().next().value);
    const seq = send(12, 1, 1, [0, 0, port, 0, 1, 4, tab, 0, 0],
      { 6: payload.url, 7: payload.pageUrl || payload.url });
    pending.set(seq, candidate);
    setTimeout(() => { if (pending.delete(seq)) retry(candidate); }, 3500).unref();
    if (pending.size > 64) pending.delete(pending.keys().next().value);
    log(`Requested player position seq=${seq} tab=${tab}`);
  }
  function handle({ type, flags, args, seq, kv }) {
    const [id, a, b, c, d, e, f] = args;
    if (type === 6) {
      windows.set(id, { ...windows.get(id), x: d, y: e, width: b, height: c, scale:f || 1, hidden: !!(flags & 512) });
      // The extension requires a nonzero window token before looking up players.
      if (flags & 1) send(1, 1, 0, [seq, id, 1]);
      const win = windows.get(id);
      if (win.playerId != null && players.get(win.playerId)?.windowId === id) render(win.playerId);
    } else if (type === 7) {
      const win = windows.get(id) || {};
      windows.set(id, win);
      Object.assign(win, { left: a, top: b, right: c, bottom: d, hidden: !!(flags & (128 | 512)) });
      if (win.playerId != null && players.get(win.playerId)?.windowId === id) render(win.playerId);
    } else if (type === 5) {
      windows.delete(id);
      for (const [key, player] of players) {
        if (player.windowId === id) { hide(key); players.delete(key); }
      }
    } else if (type === 1 && pending.has(id)) {
      const candidate = pending.get(id);
      pending.delete(id);
      if (latest.get(candidate.tab) !== candidate) return true;
      log(`Player lookup seq=${id} result=${a} flags=${flags} element=${c}`);
      if (a !== 2 || d !== candidate.tab || !c || (flags & 512)) {
        // The document can arrive before the player is ready.
        retry(candidate);
        return true;
      }
      const title = typeof kv?.[101] === 'string' ? kv[101] : '';
      const payload = { ...candidate.payload };
      if (payload.media && title) payload.filename = title.replace(/[\\/]/g, '-').slice(0, 160) + '.mp4';
      const previous = players.get(c);
      if (!windows.has(b)) windows.set(b, {});
      if (previous && previous.windowId !== b) hide(c);
      const early = earlyBounds.get(c);
      earlyBounds.delete(c);
      const bounds = previous?.tab === d ? previous.bounds :
        early && Date.now() - early.time < 3500 ? early.bounds : undefined;
      players.set(c, { id: c, windowId: b, tab: d, payload, bounds, promptKey:candidate.promptKey, visible: !(flags & 64) });
      if (bounds) render(c);
      else if (!(flags & 64)) {
        const player = players.get(c);
        setTimeout(() => {
          if (players.get(c) === player && player.visible && !player.bounds) retry(candidate);
        },1500).unref();
      }
      if (players.size > 128) {
        const oldest = players.keys().next().value;
        hide(oldest);
        players.delete(oldest);
      }
    } else if (type === 9) {
      const player = players.get(id);
      const bounds = [a,b,c,d].every(Number.isFinite) ? [a,b,c,d,e || f || 1] : null;
      if (!player && bounds && pending.size) {
        earlyBounds.set(id, { bounds, time:Date.now() });
        if (earlyBounds.size > 64) earlyBounds.delete(earlyBounds.keys().next().value);
      }
      if (player) {
        if (bounds) player.bounds = bounds;
        if (flags & 128) player.visible = true;
        if (flags & 64) player.visible = false;
        render(id);
      }
    } else if (type === 8) {
      if (flags & 32) earlyBounds.delete(id);
      const player = players.get(id);
      if (player) {
        if (flags & 32) { hide(id); players.delete(id); }
        else if (flags & 64) { player.visible = false; hide(id); }
        else if (flags & 128) { player.visible = true; render(id); }
      }
    } else return false;
    if (type !== 6 && (flags & 1)) send(1, 1, 0, [seq]);
    return true;
  }
  return { locate, handle, promptKey: id => players.get(id)?.promptKey };
}

// Only numeric geometry and a selection token cross into the UI
// helper. URLs and captured headers stay in the native host until selection.
function createDisplay(start, log) {
  // Each browser window can have a visible tab. A background lookup must
  // never replace the foreground window's menu or its download target.
  const panels = new Map();
  return (player, windowId = player?.windowId) => {
    if (windowId == null) {
      for (const panel of panels.values()) panel.show(null);
      return;
    }
    let panel = panels.get(windowId);
    if (!panel && player) {
      panel = createPanel(start, log);
      panels.set(windowId, panel);
    }
    if (!panel) return;
    clearTimeout(panel.idle);
    panel.show(player);
    if (!player) panel.idle = setTimeout(() => {
      panel.close();
      panels.delete(windowId);
    }, 30000).unref();
  };
}

function createPanel(start, log) {
  let child, current, token = 0, previous, lastSelection = 0, restarts = 0;
  function launch() {
    const proc = spawn(path.join(__dirname, 'FetchXPlayer.exe'), [],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    proc.stdin.on('error', () => {});
    proc.stderr.on('data', data => log('Player UI:', String(data).slice(0, 240)));
    proc.on('error', err => log('Player UI error:', err.message));
    proc.on('close', () => {
      if (child !== proc) return;
      child = null;
      previous = null;
      if (current && restarts++ < 3) setTimeout(() => {
        if (!child && current) show(current);
      }, 500 * restarts).unref();
    });
    createInterface({ input: proc.stdout }).on('line', line => {
      const [selection, quality] = line.split(' ').map(Number);
      if (child !== proc || !current || selection !== token || ![0, 360, 480, 720, 1080, 2160].includes(quality)) return;
      const payload = current.payload;
      if (Date.now() - lastSelection < 600) return;
      lastSelection = Date.now();
      start({ ...payload, quality, showProgress: true }).then(ok => log('Player download accepted:', ok));
    });
    return proc;
  }
  function show(player) {
    if (!player) {
      current = null;
      previous = null;
      child?.stdin.write('hide\n');
      return;
    }
    if (current?.id !== player.id || current.payload.url !== player.payload.url) {
      token++;
      restarts = 0;
    }
    current = player;
    const win = player.window;
    const values = [token, Number(!!player.payload.media), win.x, win.y, win.width, win.height,
      win.left || 0, win.top || 0, win.right || win.width, win.bottom || win.height, ...player.bounds, win.scale || 1];
    if (!values.every(Number.isFinite)) return;
    if (!child) child = launch();
    const message = values.join(' ') + '\n';
    if (previous !== message) child.stdin.write(message);
    previous = message;
  }
  return { show, close: () => child?.stdin.end() };
}

module.exports = { createPlayer, createDisplay };

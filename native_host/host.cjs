/**
 * FetchX Native Messaging Host for Tonec IDM Extension (com.tonec.idm)
 * Bridges the official IDM Chrome/Edge extension directly into FetchX.
 *
 * Wire protocol (reverse engineered from IDM extension 6.43.x):
 *   MSG#<seq>#<type>#<subType>#<flags>[:arg1:arg2...][,<key>=<value>...];
 * Strings are encoded as "<utf8ByteLength>:<text>", numbers as plain digits.
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const DEBUG = process.env.FETCHX_HOST_DEBUG === '1';
const LOG_FILE = process.env.FETCHX_HOST_LOG || path.join(__dirname, 'native_host.log');
const MAX_LOG_BYTES = 1024 * 1024; // keep the log bounded (1 MB)

function log(...args) {
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) {
      fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
    }
    fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${args.join(' ')}\n`);
  } catch (e) { /* logging must never break the bridge */ }
}

function truncate(str, max = 200) {
  const s = String(str == null ? '' : str);
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

// Extension version advertised to the browser extension. Must be >= 0x062B0A00
// (6.43.10.0) so the extension disables its legacy update check / idmdwnlmfva://
// URL rewriting, but stays below the next real IDM release.
const IDM_PROTOCOL_VERSION = 114;
const IDM_COMPAT_VERSION = 0x062B1200; // 6.43.18.0

const FETCHX_HOST = '127.0.0.1';
const FETCHX_PORT = Number(process.env.FETCHX_PORT) || 6789;
// Must stay above the server's probe timeout (15s): the browser download stays
// paused until this request answers, and timing out early would let the browser
// keep downloading while FetchX also opens its dialog for the same URL.
const FETCHX_INTERCEPT_TIMEOUT_MS = 17000;
const INTERCEPT_DEDUPE_MS = 1500;
// Video/audio sniff candidates arrive in bursts (video + audio streams, range
// retries, HLS segments). Collect them briefly per tab before locating a player.
const { createPlayer, createDisplay } = require('./player.cjs');
const { youtubeVideo } = require('./youtube.cjs');
const MEDIA_BATCH_MS = Number(process.env.FETCHX_MEDIA_BATCH_MS) || 450;
const MEDIA_PROMPT_COOLDOWN_MS = Number(process.env.FETCHX_MEDIA_PROMPT_COOLDOWN_MS) || 8000;

// ---------------------------------------------------------------------------
// Wire format (encoder / parser)
// ---------------------------------------------------------------------------

function utf8Length(str) {
  return Buffer.byteLength(String(str), 'utf8');
}

function formatKvValue(value) {
  if (typeof value === 'string') return `${utf8Length(value)}:${value}`;
  if (typeof value === 'number') return String(Number.isFinite(value) ? value : 0);
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (Array.isArray(value)) {
    const joined = value.map(v => (v == null ? '' : String(v))).join('');
    return `${utf8Length(joined)}:${joined}`;
  }
  const str = String(value);
  return `${utf8Length(str)}:${str}`;
}

/**
 * Builds an IDM extension wire message. Mirrors the extension's rb encoder:
 * numeric args are appended with ':', kv pairs with ',' where strings are
 * length-prefixed using their UTF-8 byte length.
 */
function formatIdmMessage(seq, type, subType, flags, args = [], kv = {}) {
  let msg = `MSG#${Math.trunc(Number(seq) || 0)}#${Math.trunc(Number(type) || 0)}#${Math.trunc(Number(subType) || 0)}#${Math.trunc(Number(flags) || 0)}`;
  if (Array.isArray(args)) {
    for (const arg of args) {
      const num = Number(arg);
      msg += ':' + (Number.isFinite(num) ? num : 0);
    }
  }
  if (kv && typeof kv === 'object') {
    for (const [key, value] of Object.entries(kv)) {
      const keyNum = parseInt(key, 10);
      if (!keyNum || value == null || value === '') continue;
      // The extension parser treats a zero-length string value ("key=0:")
      // as malformed and drops the native port, so empty values are omitted.
      if (Array.isArray(value) && value.every(v => v == null || String(v) === '')) continue;
      msg += `,${keyNum}=${formatKvValue(value)}`;
    }
  }
  return msg + ';';
}

/**
 * Parses one or more IDM wire messages. Mirrors the extension's rb parser,
 * which operates on UTF-8 bytes: header fields are separated by '#', args by
 * ':', kv entries by ',' and string kv values are prefixed by their UTF-8
 * byte length followed by ':'.
 */
function parseIdmMessages(input) {
  const messages = [];
  if (typeof input !== 'string' || input.length === 0) return messages;

  const buf = Buffer.from(input, 'utf8');
  const len = buf.length;
  const COLON = 0x3a;
  const COMMA = 0x2c;
  const SEMI = 0x3b;
  const EQ = 0x3d;
  const isDigit = (b) => b >= 0x30 && b <= 0x39;

  const findStop = (from, stops) => {
    for (let i = from; i < len; i++) {
      const b = buf[i];
      for (let s = 0; s < stops.length; s++) if (b === stops[s]) return i;
    }
    return -1;
  };

  let pos = 0;
  while (pos < len) {
    const start = buf.indexOf('MSG#', pos, 'ascii');
    if (start < 0) break;
    let p = start + 4;

    const headerEnd = findStop(p, [COLON, COMMA, SEMI]);
    if (headerEnd < 0) break; // truncated header

    const fields = buf.toString('latin1', p, headerEnd).split('#');
    if (fields.length !== 4 || !fields.every(f => /^-?\d+$/.test(f))) {
      pos = headerEnd + 1;
      continue;
    }

    const seq = parseInt(fields[0], 10) || 0;
    const type = parseInt(fields[1], 10) || 0;
    const subType = parseInt(fields[2], 10) || 0;
    const flags = parseInt(fields[3], 10) || 0;
    const args = [];
    const kv = {};
    let delim = buf[headerEnd];
    p = headerEnd + 1;
    let status = 'ok'; // 'ok' | 'malformed' | 'truncated'

    if (delim === COLON) {
      const argEnd = findStop(p, [COMMA, SEMI]);
      if (argEnd < 0) {
        status = 'truncated';
      } else {
        const argStr = buf.toString('latin1', p, argEnd);
        if (argStr.length > 0) {
          for (const piece of argStr.split(':')) {
            if (piece === '') {
              args.push(0);
              continue;
            }
            const num = piece.includes('.') ? parseFloat(piece) : parseInt(piece, 10);
            args.push(Number.isNaN(num) ? 0 : num);
          }
        }
        delim = buf[argEnd];
        p = argEnd + 1;
      }
    }

    while (status === 'ok' && delim === COMMA) {
      const keyStart = p;
      while (p < len && isDigit(buf[p])) p++;
      if (p === keyStart) {
        status = 'malformed';
        break;
      }
      if (p >= len) {
        status = 'truncated';
        break;
      }
      if (buf[p] !== EQ) {
        status = 'malformed';
        break;
      }
      const key = parseInt(buf.toString('latin1', keyStart, p), 10);
      p++; // skip '='

      // Value starts with a number: either a byte length ("<len>:<text>")
      // or a plain numeric kv value (optionally negative).
      let neg = false;
      if (p < len && buf[p] === 0x2d) {
        neg = true;
        p++;
      }
      const numStart = p;
      while (p < len && isDigit(buf[p])) p++;
      if (p === numStart) {
        status = p >= len ? 'truncated' : 'malformed';
        break;
      }
      if (p >= len) {
        status = 'truncated';
        break;
      }
      const rawNum = parseInt(buf.toString('latin1', numStart, p), 10);
      const d = buf[p];

      // Native protocol 99+ uses <length>%<base64> for binary POST bodies
      // and mixed header arrays. Consume exactly the encoded byte count;
      // never retain request bodies or interpret them as wire messages.
      const binary = d === 0x25;
      if (d === COLON || binary) {
        if (neg) {
          status = 'malformed';
          break;
        }
        const textStart = p + 1;
        const textEnd = textStart + rawNum;
        if (textEnd > len) {
          status = 'truncated';
          break;
        }
        if (binary) {
          if (key === 11 || key === 13) {
            kv[key] = Buffer.from(buf.toString('ascii', textStart, textEnd), 'base64').toString('latin1');
          }
        } else if (key) kv[key] = buf.toString('utf8', textStart, textEnd);
        p = textEnd;
        if (p >= len) {
          status = 'truncated';
          break;
        }
        const next = buf[p];
        if (next === COMMA) {
          p++;
          delim = COMMA;
          continue;
        }
        if (next === SEMI) {
          p++;
          delim = SEMI;
          break;
        }
        status = 'malformed';
        break;
      }

      if (d === COMMA || d === SEMI) {
        if (key) kv[key] = neg ? -rawNum : rawNum;
        p++;
        delim = d;
        continue;
      }

      // Unsupported value encoding.
      status = 'malformed';
      break;
    }

    if (status === 'truncated') break;
    if (status === 'malformed') {
      const semi = buf.indexOf(SEMI, p);
      if (semi < 0) break;
      pos = semi + 1;
      continue;
    }

    messages.push({ seq, type, subType, flags, args, kv });
    pos = p;
  }

  return messages;
}

// ---------------------------------------------------------------------------
// Rules sent in MSG 4 (activate extension + generic capture rules)
// ---------------------------------------------------------------------------
// These are IDM wildcard patterns (converted to regexes by the extension's Rb()
// helper, which escapes '.', treats '*' as '.*?', and anchors with ^(?:...)$).
const fileTypes = require('./file-types.cjs');
const CAPTURE_RULES = Object.freeze({
  // 1: generic downloadable file extensions
  '1': Object.values(fileTypes).join(' ').replaceAll(' ', '|'),
  // 2: image extensions (ignored for object/image requests)
  '2': fileTypes.Images.replaceAll(' ', '|'),
  // 3: video extensions
  '3': fileTypes.Videos.replaceAll(' ', '|'),
  // 4: audio extensions
  '4': fileTypes.Audio.replaceAll(' ', '|'),
  // Matching rule 10 disables extension inference from MIME on XHR/media.
  '10': 'application/octet-stream|application/pdf|application/zip',
  // 12: site wildcard list for "download all links" (any http/https/ftp URL)
  '12': '*'
  // Omitted keys (9, 11, 17, 18, 19, 20, 21, 23) default to never-match inside
  // the extension, which is what we want: no host/URL exclusions, no DNR
  // redirect rules and no legacy content-script injection.
});

// MSG 4 feature flags:
//   64   capture browser downloads (downloads.onCreated/onDeterminingFilename)
//   32   enable context-menu / link capture flow
//   256  "download link" context menu items
//   512  "download all/selected links" context menu items
// (864 is the same flag set IDM itself sends to Chrome.)
const MSG4_FLAGS = 64 | 32 | 256 | 512;

// ---------------------------------------------------------------------------
// Capture payload extraction
// ---------------------------------------------------------------------------

const ALLOWED_REQUEST_HEADERS = new Map([
  ['cookie', 'Cookie'],
  ['referer', 'Referer'],
  ['origin', 'Origin'],
  ['user-agent', 'User-Agent'],
  ['authorization', 'Authorization'],
  ['accept', 'Accept'],
  ['accept-language', 'Accept-Language']
]);

function cleanHeaderValue(value, maxLen = 16384) {
  if (typeof value !== 'string') return '';
  const s = value.replace(/[\r\n]+/g, ' ').trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function sanitizeHeaders(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [name, value] of Object.entries(obj)) {
    const canonical = ALLOWED_REQUEST_HEADERS.get(String(name).trim().toLowerCase());
    if (!canonical) continue;
    const val = cleanHeaderValue(value);
    if (val) out[canonical] = val;
  }
  return out;
}

function parseHeaderBlock(raw) {
  const headers = {};
  if (Array.isArray(raw)) raw = raw.join('');
  if (typeof raw !== 'string' || !raw) return headers;
  for (const line of raw.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = cleanHeaderValue(line.slice(idx + 1));
    if (name && value && !(name in headers)) headers[name] = value;
  }
  return headers;
}

function kvString(kv, key) {
  const value = kv && kv[key];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(v => (v == null ? '' : String(v))).join('');
  return '';
}

/**
 * Turns a type 13/14 message from the extension into the JSON body expected by
 * FetchX's /api/intercept endpoint.
 */
function buildInterceptPayload(parsed) {
  const kv = (parsed && parsed.kv) || {};
  const args = (parsed && parsed.args) || [];

  let url = kvString(kv, 6).trim();
  if (!/^https?:\/\//i.test(url)) {
    const alt = kvString(kv, 17).trim();
    url = /^https?:\/\//i.test(alt) ? alt : '';
  }

  // kv[100] is the suggested filename (Content-Disposition / download item).
  // kv[4] is only the file extension and must not be used as a filename.
  const filename = cleanHeaderValue(kvString(kv, 100), 512);
  const pageUrl = kvString(kv, 7).trim();
  let referrer = kvString(kv, 50).trim();
  if (!/^https?:\/\//i.test(referrer)) referrer = /^https?:\/\//i.test(pageUrl) ? pageUrl : '';
  const mime = cleanHeaderValue(kvString(kv, 127), 256);

  const headers = {};
  const parsedHeaders = parseHeaderBlock(kv[11]);
  for (const [lower, canonical] of ALLOWED_REQUEST_HEADERS) {
    if (parsedHeaders[lower]) headers[canonical] = parsedHeaders[lower];
  }

  const cookie = cleanHeaderValue(kvString(kv, 51));
  if (cookie) headers.Cookie = cookie;

  const ua = cleanHeaderValue(kvString(kv, 54));
  if (ua && !headers['User-Agent']) headers['User-Agent'] = ua;

  if (referrer && !headers.Referer) headers.Referer = referrer;

  const payload = { url, headers };
  if (filename) payload.filename = filename;
  if (referrer) payload.referrer = referrer;
  if (pageUrl) payload.pageUrl = pageUrl;
  if (mime) payload.mime = mime;
  if (args.length) payload.requestId = args[0];
  return payload;
}

const VIDEO_EXTENSIONS = new Set(fileTypes.Videos.split(' '));
const AUDIO_EXTENSIONS = new Set(fileTypes.Audio.split(' '));
const STREAM_MANIFEST_EXTENSIONS = new Set(['M3U8', 'MPD', 'F4M']);
const STREAM_SEGMENT_EXTENSIONS = new Set(['TS', 'M4S', 'F4F']);

function urlExtension(url) {
  try {
    const base = new URL(url).pathname.split('/').pop() || '';
    const m = /\.([a-z0-9]{2,5})$/i.exec(base);
    return m ? m[1].toUpperCase() : '';
  } catch (e) {
    return '';
  }
}

/**
 * Classifies a webRequest-sniffed media candidate (type 13, phases > 3).
 * Returns null for HTML pages, images, HLS/DASH segments and non-media files.
 */
function classifyMediaCandidate(parsed) {
  if (!parsed || parsed.type !== 13) return null;
  const kv = parsed.kv || {};
  const payload = buildInterceptPayload(parsed);
  if (!payload.url) return null;

  const phase = Number(parsed.args?.[5]);
  if (![4, 5, 6].includes(phase)) return null;
  const video = (phase === 5 && (parsed.flags & 2048) && youtubeVideo(payload.url))
    || youtubeVideo(payload.pageUrl);
  if (video) {
    // A redirect (phase 6) may be the only notification with the tab URL.
    // Its request headers and resource URL belong to an unrelated server.
    return { url: video.url, kind: 'video', size: 0, score: 5e15,
      payload: { url: video.url, pageUrl: video.url, headers: {}, media: true, filename: `YouTube-${video.id}.mp4` } };
  }
  if (phase === 6) return null;
  const response = parseHeaderBlock(kv[13]);
  const mime = String(response['content-type'] || payload.mime || '').split(';')[0].trim().toLowerCase();
  if (mime) payload.mime = mime;
  if (/^(?:text\/html|image\/)/.test(mime)) return null;
  // A single Google Video request can be just one fragment or a POST.
  if (/^https?:\/\/(?:[\w-]+\.)*googlevideo\.com\/videoplayback\b/i.test(payload.url)) return null;
  let ext = kvString(kv, 4).trim().toUpperCase();
  if (!/^[A-Z0-9]{1,8}$/.test(ext)) ext = urlExtension(payload.url);
  if (STREAM_SEGMENT_EXTENSIONS.has(ext)) return null;

  const manifest = STREAM_MANIFEST_EXTENSIONS.has(ext) || /mpegurl|dash\+xml/.test(mime);
  if (manifest) {
    payload.media = true;
    payload.filename = 'video.mp4';
    payload.headers = payload.headers.Referer ? { Referer: payload.headers.Referer } : {};
  }
  let kind = '';
  if (manifest) kind = 'manifest';
  else if (mime.startsWith('video/') || VIDEO_EXTENSIONS.has(ext)) kind = 'video';
  else if (mime.startsWith('audio/') || AUDIO_EXTENSIONS.has(ext)) kind = 'audio';
  else return null;

  if (!payload.filename && !urlExtension(payload.url) && VIDEO_EXTENSIONS.has(ext)) {
    payload.filename = `video.${ext.toLowerCase()}`;
  }
  let size = Number(kv[103]) || Number(response['content-length']) || 0;
  try {
    const clen = Number(new URL(payload.url).searchParams.get('clen'));
    if (Number.isFinite(clen) && clen > size) size = clen;
  } catch (e) { /* ignore */ }

  // Prefer a directly downloadable video stream, then a manifest, then audio;
  // within the same kind prefer the largest stream (usually the best quality).
  const rank = kind === 'video' ? 3 : kind === 'manifest' ? 2 : 1;
  return { url: payload.url, payload, kind, size, score: rank * 1e15 + Math.min(Math.max(size, 0), 1e15) };
}

// ---------------------------------------------------------------------------
// Bridge state machine (testable without process stdio)
// ---------------------------------------------------------------------------

function createBridge({
  send,
  intercept,
  display = () => {},
  locate,
  logFn = () => {},
  rules = CAPTURE_RULES,
  versionInt = IDM_COMPAT_VERSION,
  mediaBatchMs = MEDIA_BATCH_MS,
  mediaPromptCooldownMs = MEDIA_PROMPT_COOLDOWN_MS
} = {}) {
  const recent = new Map(); // url -> { at, promise }
  const mediaGroups = new Map(); // tab/page key -> pending batch
  const mediaPrompted = new Map(); // prompt key -> last popup time
  let hostSeq = 0;
  let linkGroupSize = 0;
  let linkGroupSeen = 0;

  const nextSeq = () => {
    hostSeq = (hostSeq + 1) & 0x7fffffff;
    if (hostSeq === 0) hostSeq = 1;
    return hostSeq;
  };

  const player = createPlayer({
    display, log: logFn,
    send(type, sub, flags, args, kv) {
      const seq = nextSeq();
      send(formatIdmMessage(seq, type, sub, flags, args, kv));
      return seq;
    }
  });

  function sendAck(seq, action) {
    const args = action === undefined ? [seq] : [seq, action];
    send(formatIdmMessage(nextSeq(), 1, 1, 0, args, {}));
  }

  function sendHandshake() {
    // MSG 3: protocol version, scale factors (96/100 -> 1.0) and IDM version.
    send(formatIdmMessage(nextSeq(), 3, 1, 0, [IDM_PROTOCOL_VERSION, 0, 0, 0, 96, versionInt, 0, 0, 100], {}));
    // MSG 4: capture rules + flags that activate the toolbar icon and listeners.
    send(formatIdmMessage(nextSeq(), 4, 1, MSG4_FLAGS, [0, 0, versionInt, 0], rules));
    // Notify on watch-page HTML and extensionless playback responses.
    // Scope the site handler to the CDN; no page script is required.
    send(formatIdmMessage(nextSeq(), 18, 1, 0, [1, 0], {
      101: '~googlevideo.com',
      102: '(?:(?:www|m|music)\\.)?youtube\\.com/(?:watch\\?|shorts/)',
      111: '^/videoplayback(?:\\?|$)'
    }));
    logFn(`Sent MSG 3 + MSG 4 (protocol=${IDM_PROTOCOL_VERSION}, version=${versionInt}, flags=${MSG4_FLAGS}, rules=${Object.keys(rules).join(',')})`);
  }

  function pruneRecent(now) {
    for (const [url, entry] of recent) {
      if (now - entry.at > INTERCEPT_DEDUPE_MS * 4) recent.delete(url);
    }
    while (recent.size > 64) {
      const oldest = recent.keys().next().value;
      recent.delete(oldest);
    }
  }

  function interceptOnce(payload) {
    const now = Date.now();
    const prev = recent.get(payload.url);
    if (prev && now - prev.at < INTERCEPT_DEDUPE_MS) {
      logFn('Suppressing duplicate intercept for', truncate(payload.url));
      return prev.promise;
    }
    const promise = Promise.resolve()
      .then(() => intercept(payload))
      .then(ok => Boolean(ok))
      .catch((err) => {
        logFn('Intercept failed:', err && err.message ? err.message : err);
        return false;
      });
    recent.set(payload.url, { at: now, promise });
    pruneRecent(now);
    return promise;
  }

  function pruneMediaPrompted(now) {
    for (const [key, at] of mediaPrompted) {
      if (now - at > mediaPromptCooldownMs) mediaPrompted.delete(key);
    }
    while (mediaPrompted.size > 128) {
      const oldest = mediaPrompted.keys().next().value;
      mediaPrompted.delete(oldest);
    }
  }

  function flushMediaGroup(groupKey) {
    const group = mediaGroups.get(groupKey);
    if (!group) return;
    mediaGroups.delete(groupKey);

    const candidates = Array.from(group.candidates.values()).sort((a, b) => b.score - a.score);
    const chosen = candidates[0];
    if (!chosen) return;

    const now = Date.now();
    const last = mediaPrompted.get(group.promptKey);
    if (last && now - last < mediaPromptCooldownMs) {
      if (DEBUG) logFn(`Suppressing repeated media popup for ${truncate(chosen.url, 200)}`);
      return;
    }
    mediaPrompted.set(group.promptKey, now);
    pruneMediaPrompted(now);
    // Passive detection never calls /api/intercept or starts a task.
    chosen.promptKey = group.promptKey;
    (locate || player.locate)(chosen);
  }

  function scheduleMediaCandidate(msg) {
    const candidate = classifyMediaCandidate(msg);
    if (!candidate) return;

    const tabId = Number.isInteger(msg.args && msg.args[6]) ? msg.args[6] : -1;
    candidate.tab = tabId;
    candidate.port = msg.args[1] || 0;
    let pageUrl = candidate.payload.pageUrl || '';
    try { pageUrl = pageUrl.split('#')[0]; } catch (e) { /* ignore */ }
    const promptKey = `${tabId >= 0 ? tabId : 'x'}|${pageUrl || candidate.url}`;
    const groupKey = promptKey;

    const now = Date.now();
    pruneMediaPrompted(now);
    const last = mediaPrompted.get(promptKey);
    if (last && now - last < mediaPromptCooldownMs) {
      if (DEBUG) logFn(`Suppressing repeated media candidate for ${truncate(candidate.url, 200)}`);
      return;
    }

    let group = mediaGroups.get(groupKey);
    if (!group) {
      group = { candidates: new Map(), promptKey, timer: null };
      group.timer = setTimeout(() => flushMediaGroup(groupKey), mediaBatchMs);
      if (group.timer && typeof group.timer.unref === 'function') group.timer.unref();
      mediaGroups.set(groupKey, group);
    }
    const prev = group.candidates.get(candidate.url);
    if (!prev || candidate.score > prev.score) group.candidates.set(candidate.url, candidate);
    if (DEBUG) logFn(`Media candidate kind=${candidate.kind} mime=${candidate.payload.mime || '-'} size=${candidate.size} url=${truncate(candidate.url, 240)}`);
  }

  async function handleMessage(msg) {
    if (!msg) return;
    const { seq, type, subType, flags, args, kv } = msg;

    if (type === 2) {
      logFn(`Handshake from extension (sub=${subType}, flags=${flags}) -> sending MSG 3 + MSG 4`);
      sendHandshake();
      return;
    }

    // Type 15 precedes a grouped "download all links" batch (args[0] = count).
    if (type === 15) {
      linkGroupSize = Number(args[0]) || 0;
      linkGroupSeen = 0;
      if (DEBUG) logFn(`Link group header count=${linkGroupSize}`);
      if (flags & 1) sendAck(seq);
      return;
    }

    // Explicit "download with IDM" commands (context menu, download item, ...).
    // Type 14 subtype 1 = single URL, subtype 2 = link from a grouped batch.
    if (type === 14) {
      const groupIndex = Number(args[2]) || 0;
      const isGrouped = subType === 2 || (flags & 16) !== 0;
      if (isGrouped && linkGroupSize > 0) {
        // Count the batch items instead of trusting the index (the extension
        // uses 0-based indexes in some builds and 1-based in others).
        linkGroupSeen++;
      }
      if (isGrouped && linkGroupSize > 1) {
        // FetchX's dialog handles one URL at a time; don't open it N times.
        logFn(`Skipping grouped link ${linkGroupSeen}/${linkGroupSize} (index ${groupIndex})`);
      } else {
        const payload = buildInterceptPayload(msg);
        if (payload.url) {
          logFn(`Capture type=14 sub=${subType} flags=${flags} url=${truncate(payload.url, 240)}${payload.filename ? ` file=${truncate(payload.filename, 80)}` : ''}`);
          await interceptOnce(payload);
        } else {
          logFn(`Capture type=14 ignored (no http/https URL)`);
        }
      }
      // Reset after the whole batch has arrived, or when a standalone command
      // interrupts a partially delivered batch.
      if (isGrouped) {
        if (linkGroupSize > 0 && linkGroupSeen >= linkGroupSize) {
          linkGroupSize = 0;
          linkGroupSeen = 0;
        }
      } else {
        linkGroupSize = 0;
        linkGroupSeen = 0;
      }
      if (flags & 1) sendAck(seq);
      return;
    }

    if (type === 13) {
      const phase = Number(args[5]) || 0;
      // Bit 128 is only set by the browser-download takeover flow (phases 2/3).
      const isDownloadFlow = (flags & 128) !== 0 && (phase === 2 || phase === 3);
      let accepted = false;

      if (isDownloadFlow) {
        // Bit 128 means the extension paused a browser download and waits for
        // our ACK: action 3 cancels it (FetchX takes over), 0 resumes it.
        const payload = buildInterceptPayload(msg);
        if (payload.url) {
          logFn(`Download capture flags=${flags} phase=${phase} url=${truncate(payload.url, 240)}${payload.filename ? ` file=${truncate(payload.filename, 80)}` : ''}`);
          accepted = await interceptOnce(payload);
        } else {
          logFn(`Capture type=13 ignored (no http/https URL)`);
        }
      } else {
        // Leave playback alone; ask the extension for player coordinates.
        scheduleMediaCandidate(msg);
      }

      if (flags & 1) {
        const action = isDownloadFlow && accepted && phase <= 3 ? 3 : 0;
        sendAck(seq, action);
        if (isDownloadFlow || DEBUG) {
          logFn(`ACK seq=${seq} action=${action}${action === 3 ? ' (browser download cancelled)' : isDownloadFlow ? ' (browser download kept)' : ''}`);
        }
      }
      return;
    }

    if (type === 8 && flags & 32) {
      const key = player.promptKey(args[0]);
      if (key) mediaPrompted.delete(key);
    }
    if (player.handle(msg)) return;

    if (DEBUG || flags & 1) {
      logFn(`Extension message type=${type} sub=${subType} flags=${flags} args=[${args.join(',')}]`);
    }
    if (flags & 1) sendAck(seq);
  }

  return { handleMessage, interceptOnce, sendHandshake, getHostSeq: () => hostSeq };
}

// ---------------------------------------------------------------------------
// Chrome native messaging transport
// ---------------------------------------------------------------------------

function sendChromeMessage(text) {
  try {
    // Chrome native messaging requires every host -> browser message to be a
    // JSON-serialized value; the extension sends/receives the wire message as
    // a JSON string.
    const msgBuf = Buffer.from(JSON.stringify(String(text)), 'utf8');
    const frame = Buffer.allocUnsafe(4 + msgBuf.length);
    frame.writeUInt32LE(msgBuf.length, 0);
    msgBuf.copy(frame, 4);
    process.stdout.write(frame);
    if (DEBUG) log('Sent host message len:', msgBuf.length, 'preview:', truncate(text, 300));
  } catch (e) {
    log('stdout write failed:', e.message);
  }
}

function postIntercept(payload, endpoint = '/api/intercept', wake = false) {
  return new Promise((resolve) => {
    if (!payload || !payload.url) return resolve(false);
    const body = JSON.stringify(payload);
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    let req;
    try {
      req = http.request({
        hostname: FETCHX_HOST,
        port: FETCHX_PORT,
        path: endpoint,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'Connection': 'close'
        }
      }, (res) => {
        res.resume();
        res.on('end', () => {
          const ok = res.statusCode >= 200 && res.statusCode < 300;
          log(`FetchX ${endpoint} responded with status:`, res.statusCode);
          finish(ok);
        });
        res.on('error', () => finish(false));
      });
    } catch (e) {
      log('FetchX request setup error:', e.message);
      return finish(false);
    }

    req.setTimeout(FETCHX_INTERCEPT_TIMEOUT_MS, () => {
      req.destroy(new Error('FetchX intercept request timed out'));
    });
    req.on('error', (err) => {
      log('FetchX connect error:', err.message);
      // Only retry a refused connection: a timeout may already have created a prompt.
      if (wake && err.code === 'ECONNREFUSED' && !settled && process.env.FETCHX_EXE &&
          process.execPath.toLowerCase() === process.env.FETCHX_EXE.toLowerCase()) {
        const env = {...process.env};
        delete env.ELECTRON_RUN_AS_NODE;
        const app = require('node:child_process').spawn(process.execPath, ['--hidden'], {
          env, detached:true, windowsHide:true, stdio:'ignore'
        });
        app.once('error', () => finish(false));
        app.unref();
        const deadline = Date.now() + 10000;
        const check = () => {
          if (settled) return;
          const ping = http.get({hostname:FETCHX_HOST,port:FETCHX_PORT,path:'/api/settings',timeout:1500}, res => {
            res.resume();
            if (res.statusCode !== 200) return finish(false);
            postIntercept(payload,endpoint).then(finish);
          });
          ping.on('timeout', () => ping.destroy());
          ping.on('error', () => Date.now() < deadline ? setTimeout(check,250) : finish(false));
        };
        setTimeout(check,300);
        return;
      }
      finish(false);
    });
    req.end(body);
  });
}

function main() {
  log('Native messaging host started. PID:', process.pid);

  let pending = 0;
  let stdinEnded = false;
  let exiting = false;

  const maybeExit = () => {
    if (exiting || !stdinEnded || pending > 0) return;
    exiting = true;
    log('Stdin closed and no pending work. Exiting.');
    process.exit(0);
  };

  const bridge = createBridge({
    send: sendChromeMessage,
    intercept: postIntercept,
    display: createDisplay(payload => postIntercept(payload, '/api/tasks', true), log),
    logFn: log
  });

  let inputBuffer = Buffer.alloc(0);

  process.stdin.on('data', (chunk) => {
    inputBuffer = Buffer.concat([inputBuffer, chunk]);

    while (inputBuffer.length >= 4) {
      const msgLen = inputBuffer.readUInt32LE(0);
      if (msgLen > 64 * 1024 * 1024) {
        log('Incoming native message too large:', msgLen, '- resetting buffer');
        inputBuffer = Buffer.alloc(0);
        break;
      }
      if (inputBuffer.length < 4 + msgLen) break;

      const msgBytes = inputBuffer.subarray(4, 4 + msgLen);
      inputBuffer = inputBuffer.subarray(4 + msgLen);

      let rawMessage;
      try {
        rawMessage = JSON.parse(msgBytes.toString('utf8'));
      } catch (e) {
        log('JSON parse error:', e.message);
        continue;
      }

      let messages = [];
      if (typeof rawMessage === 'string') {
        messages = parseIdmMessages(rawMessage);
        if (!messages.length) {
          log('Unparseable IDM message:', rawMessage.split(',', 1)[0].slice(0, 90), 'length:', rawMessage.length);
        } else if (DEBUG) {
          log('Received:', truncate(rawMessage, 500));
        }
      } else {
        log('Unexpected native message type:', typeof rawMessage);
      }

      for (const msg of messages) {
        pending++;
        Promise.resolve()
          .then(() => bridge.handleMessage(msg))
          .catch((err) => log('Message handling error:', err && err.stack ? err.stack : err))
          .finally(() => {
            pending--;
            maybeExit();
          });
      }
    }
  });

  process.stdin.on('end', () => {
    stdinEnded = true;
    maybeExit();
  });
  process.stdin.on('error', () => {
    stdinEnded = true;
    maybeExit();
  });
  process.stdout.on('error', () => {
    log('stdout error (browser disconnected). Exiting.');
    process.exit(0);
  });

  process.on('uncaughtException', (err) => {
    log('Uncaught exception:', err && err.stack ? err.stack : err);
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  IDM_PROTOCOL_VERSION,
  IDM_COMPAT_VERSION,
  MSG4_FLAGS,
  CAPTURE_RULES,
  formatIdmMessage,
  parseIdmMessages,
  parseHeaderBlock,
  sanitizeHeaders,
  cleanHeaderValue,
  buildInterceptPayload,
  createBridge,
  log
};

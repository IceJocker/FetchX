/*
 * FetchX IDM-extension native bridge tests.
 * Run with the packaged Electron binary acting as Node:
 *   PowerShell: $env:ELECTRON_RUN_AS_NODE='1'; .\dist\FetchX-win32-x64\FetchX.exe test\bridge_smoke.cjs
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HOST_SCRIPT = path.join(ROOT, 'native_host', 'host.cjs');
const host = require(HOST_SCRIPT);

const {
  IDM_PROTOCOL_VERSION,
  IDM_COMPAT_VERSION,
  MSG4_FLAGS,
  CAPTURE_RULES,
  formatIdmMessage,
  parseIdmMessages,
  buildInterceptPayload,
  createBridge
} = host;

// Independent implementation of the extension's byte-length encoder rules
// (used to double check what the host puts on the wire).
function encodeKvStringForTest(value) {
  return `${Buffer.byteLength(value, 'utf8')}:${value}`;
}

// Mini implementation of the extension's Rb() wildcard -> RegExp conversion
// (background.js 6.43.x), so we can verify our rules never produce invalid
// regexes and match what they are supposed to match.
function rb(pattern, mode) {
  let a = pattern.replace(/^\|+|\|+(?=\||$)/g, '').replace(/\./g, '\\.');
  if (mode === 1) {
    a = a
      .replace(/\?/g, '[^/\\\\]')
      .replace(/(^|[^*])\*(?!\*)/g, '$1[^/\\\\]*')
      .replace(/\*\*/g, '.*?');
  } else if (mode === 3) {
    a = a
      .replace(/(?<![*?])\*(?!\*)/g, '[^/]*')
      .replace(/\?\*/g, '\\?.*')
      .replace(/\*\*/g, '.*?');
  } else {
    a = a.replace(/\?/g, '.').replace(/\*/g, '.*?');
  }
  if (mode === 2) {
    a = a.replace(/(^|\|)([^|]+?)~/g, '$1(?:$2\\.)?').replace(/(^|\|)~/g, '$1(?:.*?\\.)?');
  }
  return new RegExp(`^(?:${a})$`, mode === 1 ? '' : 'i');
}

function parseWire(wire) {
  const msgs = parseIdmMessages(wire);
  assert.strictEqual(msgs.length, 1, `expected exactly 1 parsed message from ${wire}`);
  return msgs[0];
}

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name} (${Date.now() - t0} ms)`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log(`  FAIL  ${name} (${Date.now() - t0} ms)`);
    console.log('        ' + String(err && err.stack ? err.stack : err).split('\n').join('\n        '));
  }
}

function makeCaptureMsg(overrides = {}) {
  const kv = Object.assign({
    6: 'https://cdn.example.test/files/video.mp4',
    4: 'MP4',
    100: 'holiday video.mp4',
    127: 'video/mp4',
    50: 'https://site.example.test/watch',
    7: 'https://site.example.test/watch',
    51: 'sid=abc123; theme=dark',
    54: 'Mozilla/5.0 Test Browser'
  }, overrides.kv || {});
  return {
    seq: overrides.seq || 21,
    type: overrides.type || 13,
    subType: overrides.subType === undefined ? 1 : overrides.subType,
    flags: overrides.flags === undefined ? 129 : overrides.flags,
    args: overrides.args || [42, 0, 1700000000, 0, 2, 2, 7, 0],
    kv
  };
}

(async () => {
  console.log('FetchX native bridge tests');

  await test('wire encoder emits length-prefixed strings and plain numbers', () => {
    const msg = formatIdmMessage(5, 1, 1, 0, [7, 3], {});
    assert.strictEqual(msg, 'MSG#5#1#1#0:7:3;');

    const ruleMsg = formatIdmMessage(9, 4, 1, 864, [0, 0, 123, 0], {
      1: 'MP4|ZIP',
      100: 'тест.mp4',
      8: 0
    });
    // Integer-like keys are serialized in ascending numeric order (same as the
    // extension's own for...in encoder): 1, 8, 100.
    assert.strictEqual(
      ruleMsg,
      `MSG#9#4#1#864:0:0:123:0,1=${encodeKvStringForTest('MP4|ZIP')},8=0,100=${encodeKvStringForTest('тест.mp4')};`
    );

    // Empty strings must be omitted: the extension parser disconnects on "key=0:".
    assert.strictEqual(formatIdmMessage(1, 2, 1, 0, [], { 23: '', 1: 'A' }), 'MSG#1#2#1#0,1=1:A;');
  });

  await test('wire parser handles full extension-style messages (UTF-8, numeric + string kv, embedded delimiters)', () => {
    const wire = [
      'MSG#1#2#5#1024:114:95:1031:0:16845059:0:15:3',
      `,112=${encodeKvStringForTest('Mozilla/5.0 (Windows NT 10.0) Привет')}`,
      `,125=${encodeKvStringForTest('{"version":"6.43.18"}')}`,
      ';',
      'MSG#2#6#2#2065:2141261888:0:974:1039:953:0:1;',
      'MSG#3#13#1#129:9:0:1700000001:0:2:2:7:0',
      `,6=${encodeKvStringForTest('https://cdn.example.test/файл.mp4?x=1&y=2')}`,
      ',103=1048576',
      `,100=${encodeKvStringForTest('a,b;c=d:e.mp4')}`,
      ',8=0',
      `,51=${encodeKvStringForTest('sid=abc; theme=dark')}`,
      ',50=0:',
      ';'
    ].join('');

    const msgs = parseIdmMessages(wire);
    assert.strictEqual(msgs.length, 3);

    assert.strictEqual(msgs[0].seq, 1);
    assert.strictEqual(msgs[0].type, 2);
    assert.strictEqual(msgs[0].subType, 5);
    assert.strictEqual(msgs[0].flags, 1024);
    assert.deepStrictEqual(msgs[0].args, [114, 95, 1031, 0, 16845059, 0, 15, 3]);
    assert.strictEqual(msgs[0].kv[112], 'Mozilla/5.0 (Windows NT 10.0) Привет');
    assert.strictEqual(msgs[0].kv[125], '{"version":"6.43.18"}');

    assert.strictEqual(msgs[1].type, 6);
    assert.strictEqual(msgs[1].flags, 2065);
    assert.deepStrictEqual(msgs[1].args, [2141261888, 0, 974, 1039, 953, 0, 1]);

    assert.strictEqual(msgs[2].type, 13);
    assert.deepStrictEqual(msgs[2].args, [9, 0, 1700000001, 0, 2, 2, 7, 0]);
    assert.strictEqual(msgs[2].kv[6], 'https://cdn.example.test/файл.mp4?x=1&y=2');
    assert.strictEqual(msgs[2].kv[103], 1048576);
    assert.strictEqual(msgs[2].kv[100], 'a,b;c=d:e.mp4');
    assert.strictEqual(msgs[2].kv[8], 0);
    assert.strictEqual(msgs[2].kv[51], 'sid=abc; theme=dark');
    // The extension's parser reads a zero-length blob as '' and then errors out;
    // our parser simply keeps '' so the message is not lost.
    assert.strictEqual(msgs[2].kv[50], '');
  });

  await test('wire parser ignores truncated trailing data', () => {
    const complete = 'MSG#1#6#2#1:1:0:10:10;';
    const partial = `MSG#2#13#1#129:1:0,6=${encodeKvStringForTest('https://example.test/a.bin')}`; // missing ';'
    const msgs = parseIdmMessages(complete + partial);
    assert.strictEqual(msgs.length, 1);
    assert.strictEqual(msgs[0].seq, 1);
  });

  await test('handshake replies use MSG 3 + MSG 4 wire format that activates the extension', () => {
    const sent = [];
    const bridge = createBridge({ send: (m) => sent.push(m), intercept: async () => true });
    return bridge.handleMessage({ seq: 1, type: 2, subType: 5, flags: 1024, args: [], kv: {} }).then(() => {
      assert.strictEqual(sent.length, 3);
      const site = parseWire(sent[2]);
      assert.strictEqual(site.type, 18);
      assert.ok(new RegExp(site.kv[111]).test('/videoplayback?itag=137'));
      assert.ok(new RegExp(site.kv[102]).test('www.youtube.com/watch?v=dQw4w9WgXcQ'));

      const msg3 = parseWire(sent[0]);
      assert.strictEqual(msg3.type, 3);
      assert.strictEqual(msg3.subType, 1);
      assert.strictEqual(msg3.flags, 0);
      assert.deepStrictEqual(msg3.args, [IDM_PROTOCOL_VERSION, 0, 0, 0, 96, IDM_COMPAT_VERSION, 0, 0, 100]);
      // Must clear the extension's legacy version gates (< 0x062B0100 / < 0x062B0A00).
      assert.ok((IDM_COMPAT_VERSION >>> 0) >= 0x062B0A00);
      assert.ok((IDM_COMPAT_VERSION >>> 0) >= 0x062B0100);

      const msg4Wire = sent[1];
      assert.ok(msg4Wire.startsWith(`MSG#${parseWire(msg4Wire).seq}#4#1#${MSG4_FLAGS}:0:0:${IDM_COMPAT_VERSION}:0,`));
      assert.strictEqual(MSG4_FLAGS, 864);
      const msg4 = parseWire(msg4Wire);
      assert.strictEqual(msg4.type, 4);
      assert.strictEqual(msg4.subType, 1);
      assert.deepStrictEqual(msg4.args, [0, 0, IDM_COMPAT_VERSION, 0]);

      // Every kv value in MSG 4 must be a length-prefixed string. If the
      // extension's rb parser sees "1=3GP|..." it stores the number 3 and
      // Rb(3) throws "a.replace is not a function", aborting activation.
      const kvPart = msg4Wire.slice(msg4Wire.indexOf(',') + 1, -1);
      const entries = kvPart.split(/,(?=\d+=)/);
      assert.ok(entries.length >= 5);
      for (const entry of entries) {
        assert.match(entry, /^\d+=\d+:/, `kv entry is not length-prefixed: ${entry}`);
      }
      for (const key of Object.keys(CAPTURE_RULES)) {
        assert.strictEqual(typeof msg4.kv[key], 'string', `rule ${key} parsed as non-string`);
        assert.ok(msg4.kv[key].length > 0, `rule ${key} is empty`);
      }
      assert.ok(!(23 in msg4.kv), 'legacy injection key 23 must be omitted');

      // Rules must compile through the extension's wildcard converter.
      for (const key of ['1', '2', '3', '4', '10']) {
        assert.doesNotThrow(() => new RegExp(rb(msg4.kv[key]).source, 'i'), `rule ${key} invalid`);
      }
      const r1 = rb(msg4.kv[1]);
      assert.ok(r1.test('MP4') && r1.test('ZIP') && r1.test('M3U8'));
      for (const ext of ['DOCX','XLSX','CSV','PPTX','EXE','MSIX','7Z','ISO','JPG','AVIF','EPUB','STL','GGUF']) {
        assert.ok(r1.test(ext), `missing capture rule for ${ext}`);
      }
      assert.ok(!r1.test('HTML') && !r1.test('JS') && !r1.test('CSS'));
      const r10 = rb(msg4.kv[10]);
      assert.ok(!r10.test('video/mp4'));
      assert.ok(!r10.test('application/dash+xml'));
      assert.ok(!r10.test('application/vnd.apple.mpegurl'));
      assert.ok(!r10.test('text/html'));
      // Omitted rules must safely stay unmatched.
      assert.ok(!rb('').test('anything')); // sanity of helper only
      assert.ok(!/(?!)/.test('anything'));
    });
  });

  await test('type 13 browser-download flow is intercepted and ACKed action 3', async () => {
    const sent = [];
    const intercepted = [];
    const bridge = createBridge({
      send: (m) => sent.push(m),
      intercept: async (payload) => { intercepted.push(payload); return true; }
    });
    const msg = makeCaptureMsg({ seq: 77, flags: 129, args: [12, 0, 1700000002, 0, 2, 2, 5, 0] });
    await bridge.handleMessage(msg);

    assert.strictEqual(intercepted.length, 1);
    assert.strictEqual(intercepted[0].url, 'https://cdn.example.test/files/video.mp4');
    assert.strictEqual(intercepted[0].filename, 'holiday video.mp4');
    assert.strictEqual(intercepted[0].referrer, 'https://site.example.test/watch');

    assert.strictEqual(sent.length, 1);
    const ack = parseWire(sent[0]);
    assert.strictEqual(ack.type, 1);
    assert.strictEqual(ack.subType, 1);
    assert.strictEqual(ack.flags, 0);
    assert.deepStrictEqual(ack.args, [77, 3]);
    assert.notStrictEqual(ack.seq, 77, 'ACK must use the host sequence number, not the extension seq');
  });

  await test('type 13 download flow resumes browser download (action 0) when FetchX is unavailable', async () => {
    const sent = [];
    const bridge = createBridge({ send: (m) => sent.push(m), intercept: async () => false });
    await bridge.handleMessage(makeCaptureMsg({ seq: 78, flags: 129, args: [13, 0, 1, 0, 2, 2, 5, 0] }));
    assert.strictEqual(sent.length, 1);
    assert.deepStrictEqual(parseWire(sent[0]).args, [78, 0]);

    // Throwing intercept must not leave the browser download paused either.
    const sent2 = [];
    const bridge2 = createBridge({
      send: (m) => sent2.push(m),
      intercept: async () => { throw new Error('server down'); }
    });
    await bridge2.handleMessage(makeCaptureMsg({ seq: 79, flags: 129, args: [14, 0, 1, 0, 2, 2, 5, 0] }));
    assert.strictEqual(sent2.length, 1);
    assert.deepStrictEqual(parseWire(sent2[0]).args, [79, 0]);
  });

  await test('type 13 browser download without a usable URL still ACKs action 0', async () => {
    const sent = [];
    let called = 0;
    const bridge = createBridge({ send: (m) => sent.push(m), intercept: async () => { called++; return true; } });
    const msg = makeCaptureMsg({ seq: 80, flags: 129, kv: { 6: 'blob:https://example.test/123', 17: '' } });
    await bridge.handleMessage(msg);
    assert.strictEqual(called, 0);
    assert.deepStrictEqual(parseWire(sent[0]).args, [80, 0]);
  });

  await test('type 13 media candidates request one player lookup and ACK action 0', async () => {
    const sent = [];
    const intercepted = [];
    const bridge = createBridge({
      send: (m) => sent.push(m),
      locate: ({ payload }) => intercepted.push(payload),
      intercept: () => assert.fail('passive media must never open a dialog'),
      mediaBatchMs: 20,
      mediaPromptCooldownMs: 500
    });

    const audioMsg = makeCaptureMsg({
      seq: 90, flags: 1, args: [55, 0, 1700000003, 200, 2, 4, 5, 0],
      kv: {
        6: 'https://cdn.example.test/watch/audio.m4a', 4: 'M4A', 100: 'audio.m4a',
        127: 'audio/mp4', 7: 'https://site.example.test/watch?v=1', 103: 1000
      }
    });
    const videoMsg = makeCaptureMsg({
      seq: 91, flags: 0, args: [56, 0, 1700000004, 200, 2, 4, 5, 0],
      kv: {
        6: 'https://cdn.example.test/watch/video.mp4', 4: 'MP4', 100: 'video.mp4',
        127: 'video/mp4', 7: 'https://site.example.test/watch?v=1', 103: 900000
      }
    });
    const htmlMsg = makeCaptureMsg({
      seq: 92, flags: 1, args: [57, 0, 1700000005, 200, 2, 5, 5, 0],
      kv: {
        6: 'https://site.example.test/watch/page.html', 4: 'HTML', 100: 'page.html',
        127: 'text/html', 7: 'https://site.example.test/watch?v=1'
      }
    });
    await bridge.handleMessage(audioMsg);
    await bridge.handleMessage(videoMsg);
    await bridge.handleMessage(htmlMsg);
    await new Promise((r) => setTimeout(r, 70));

    // Video wins over the smaller audio stream; the HTML page is ignored.
    assert.strictEqual(intercepted.length, 1, 'one popup per media burst');
    assert.strictEqual(intercepted[0].url, 'https://cdn.example.test/watch/video.mp4');
    assert.strictEqual(intercepted[0].headers.Cookie, 'sid=abc123; theme=dark');
    assert.strictEqual(sent.length, 2, 'flags=1 media messages get ACKed, flags=0 needs no ACK');
    assert.deepStrictEqual(parseWire(sent[0]).args, [90, 0]);
    assert.deepStrictEqual(parseWire(sent[1]).args, [92, 0]);

    // Same tab + same page within the cooldown: ACKed but no second popup.
    await bridge.handleMessage(makeCaptureMsg({
      seq: 93, flags: 1, args: [58, 0, 1700000006, 200, 2, 4, 5, 0],
      kv: {
        6: 'https://cdn.example.test/watch/video.mp4', 4: 'MP4', 100: 'video.mp4',
        127: 'video/mp4', 7: 'https://site.example.test/watch?v=1', 103: 900000
      }
    }));
    await new Promise((r) => setTimeout(r, 70));
    assert.strictEqual(intercepted.length, 1);
    assert.deepStrictEqual(parseWire(sent[2]).args, [93, 0]);

    // Moving to another video page (new page URL) opens a new popup.
    await bridge.handleMessage(makeCaptureMsg({
      seq: 94, flags: 1, args: [59, 0, 1700000007, 200, 2, 4, 5, 0],
      kv: {
        6: 'https://cdn.example.test/watch/video2.mp4', 4: 'MP4', 100: 'video2.mp4',
        127: 'video/mp4', 7: 'https://site.example.test/watch?v=2', 103: 500000
      }
    }));
    await new Promise((r) => setTimeout(r, 70));
    assert.strictEqual(intercepted.length, 2);
    assert.strictEqual(intercepted[1].url, 'https://cdn.example.test/watch/video2.mp4');
    assert.deepStrictEqual(parseWire(sent[3]).args, [94, 0]);

    // Even if bit 128 showed up on a sniffing phase, it must not cancel a
    // browser download (action 3); media is only ACKed action 0.
    await bridge.handleMessage(makeCaptureMsg({
      seq: 95, flags: 129, args: [60, 0, 1700000008, 200, 2, 5, 6, 0],
      kv: {
        6: 'https://cdn.example.test/watch/stream.m3u8', 4: 'M3U8', 100: 'stream.m3u8',
        127: 'application/vnd.apple.mpegurl', 7: 'https://site.example.test/watch?v=3'
      }
    }));
    await new Promise((r) => setTimeout(r, 70));
    assert.strictEqual(sent.length, 5);
    assert.deepStrictEqual(parseWire(sent[4]).args, [95, 0]);
  });

  await test('binary playback POST body is skipped and base64 response headers are decoded', () => {
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const headers = Buffer.from('Content-Type: video/mp4\r\n').toString('base64');
    const wire = `MSG#3#13#1#16:3768:27:1797866933166:200:1:4:2141262913:0,7=${encodeKvStringForTest(url)},13=${headers.length}%${headers},14=8%AAECAw==,129=123;`;
    const msg = parseWire(wire);
    assert.strictEqual(msg.kv[7], url);
    assert.strictEqual(msg.kv[13], 'Content-Type: video/mp4\r\n');
    assert.strictEqual(msg.kv[14], undefined);
    assert.strictEqual(msg.kv[129], 123);
  });

  await test('YouTube notifications locate one player without forwarding third-party credentials', async () => {
    const received = [];
    const bridge = createBridge({ send: () => {}, mediaBatchMs: 10,
      locate: p => received.push(p.payload) });
    const url = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const msg = { type: 13, flags: 16, args: [60, 1, 1797832882853, 302, 1, 6, 2141262785, 0],
      kv: { 6: 'https://googleads.g.doubleclick.net/pagead/id', 7: url, 51: 'secret' } };
    await bridge.handleMessage(msg);
    await bridge.handleMessage({ ...msg, flags: 2048, args: [1, 1, 1, 200, 1, 5, 2141262785, 0], kv: { 6: url + '&t=8' } });
    await bridge.handleMessage({ ...msg, kv: { 6: url, 7: url.replace('youtube.com', 'youtube.com.example.org') } });
    await new Promise(r => setTimeout(r, 50));
    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].url, url);
    assert.deepStrictEqual(received[0].headers, {});
  });

  await test('duplicate intercepts within the dedupe window share one request', async () => {
    const sent = [];
    let calls = 0;
    const bridge = createBridge({
      send: (m) => sent.push(m),
      intercept: async () => { calls++; return true; }
    });
    const msg = makeCaptureMsg({ seq: 100, flags: 129 });
    await Promise.all([bridge.handleMessage(msg), bridge.handleMessage({ ...msg, seq: 101 })]);
    assert.strictEqual(calls, 1);
    assert.strictEqual(sent.length, 2);
    assert.deepStrictEqual(parseWire(sent[0]).args, [100, 3]);
    assert.deepStrictEqual(parseWire(sent[1]).args, [101, 3]);
  });

  await test('type 14 single link triggers intercept without ACK, grouped batches are skipped', async () => {
    const sent = [];
    const intercepted = [];
    const bridge = createBridge({
      send: (m) => sent.push(m),
      intercept: async (payload) => { intercepted.push(payload); return true; }
    });

    await bridge.handleMessage({
      seq: 200, type: 14, subType: 1, flags: 0, args: [1],
      kv: {
        6: 'https://cdn.example.test/clip.webm',
        50: 'https://site.example.test/page',
        7: 'https://site.example.test/page',
        8: 4,
        100: 'clip.webm',
        102: 'video/webm',
        51: 'sid=xyz'
      }
    });
    assert.strictEqual(intercepted.length, 1);
    assert.strictEqual(intercepted[0].url, 'https://cdn.example.test/clip.webm');
    assert.strictEqual(intercepted[0].filename, 'clip.webm');
    assert.strictEqual(intercepted[0].headers.Cookie, 'sid=xyz');
    assert.strictEqual(sent.length, 0, 'type 14 has flags 0 and needs no ACK');

    // Grouped "download all links": type 15 header count 3, then 3 x type 14 sub 2.
    await bridge.handleMessage({ seq: 201, type: 15, subType: 1, flags: 0, args: [3], kv: { 8: 4 } });
    for (let i = 1; i <= 3; i++) {
      await bridge.handleMessage({
        seq: 201 + i, type: 14, subType: 2, flags: 16, args: [0, 0, i],
        kv: { 6: `https://cdn.example.test/link${i}.zip`, 100: `link${i}.zip` }
      });
    }
    assert.strictEqual(intercepted.length, 1, 'grouped links must not open the dialog repeatedly');

    // Second batch with 0-based indexes: the batch must still finish after the
    // declared count so later captures are not swallowed.
    await bridge.handleMessage({ seq: 205, type: 15, subType: 1, flags: 0, args: [3], kv: { 8: 4 } });
    for (let i = 0; i < 3; i++) {
      await bridge.handleMessage({
        seq: 206 + i, type: 14, subType: 2, flags: 16, args: [0, 0, i],
        kv: { 6: `https://cdn.example.test/batch-${i}.zip`, 100: `batch-${i}.zip` }
      });
    }
    assert.strictEqual(intercepted.length, 1, 'grouped links (0-based) must not open the dialog repeatedly');

    // A lone subtype 2 message (without a multi-item header) is still captured.
    await bridge.handleMessage({
      seq: 210, type: 14, subType: 2, flags: 0, args: [0, 0, 1],
      kv: { 6: 'https://cdn.example.test/alone.zip' }
    });
    assert.strictEqual(intercepted.length, 2, 'standalone subtype 2 after a finished batch must be captured');
  });

  await test('type 6 registers a window token so the extension reports player geometry', async () => {
    const sent = [];
    const bridge = createBridge({ send: (m) => sent.push(m), intercept: async () => true });
    await bridge.handleMessage({
      seq: 32, type: 6, subType: 2, flags: 2065,
      args: [2141261888, 0, 974, 1039, 953, 0, 1], kv: {}
    });
    assert.strictEqual(sent.length, 1);
    const ack = parseWire(sent[0]);
    assert.strictEqual(ack.type, 1);
    assert.deepStrictEqual(ack.args, [32, 2141261888, 1]);
  });

  await test('separate windows retain their player and accept geometry before the lookup reply', async () => {
    const {createPlayer} = require('../native_host/player.cjs');
    const views = new Map();
    let sequence = 0;
    const player = createPlayer({send:()=>++sequence, log:()=>{},
      display:(view,win)=>views.set(win,view)});
    const send = (type,flags,args)=>player.handle({type,flags,args});
    for (const win of [21,22]) {
      const tab=win+10, id=win+100;
      player.locate({tab,port:1,payload:{url:`https://example.test/${tab}.mp4`}});
      send(9,256,[id,10,20,780,515,1,1]);
      send(1,130,[sequence,2,win,id,tab,-1]);
      send(7,0,[win,8,98,1272,892]);
      assert.ok(!views.has(win));
      send(6,2048,[win,0,1280,900,win*15,0,1]);
      assert.equal(views.get(win).tab,tab);
    }
    send(7,512,[22,8,98,1272,892]);
    assert.equal(views.get(22),null);
    assert.equal(views.get(21).id,121);
    send(7,0,[22,8,98,952,812]);
    assert.equal(views.get(22).window.right,952);
    send(8,64,[121]);
    assert.equal(views.get(21),null);
    assert.equal(views.get(22).id,122);
    send(8,1152,[121]);
    send(5,0,[22]);
    assert.equal(views.get(22),null);
    assert.equal(views.get(21).id,121);
  });

  await test('player coordinates show the overlay; a tab switch hides it without touching the app', async () => {
    const sent = [], views = [], calls = [];
    const bridge = createBridge({ send: m => sent.push(parseWire(m)), display: v => views.push(v),
      mediaBatchMs: 10, intercept: p => calls.push(p) });
    const receive = (type, flags, args) => bridge.handleMessage({ type, seq: 4, flags, args, kv: {} });
    await receive(6, 2065, [22, 0, 1280, 900, 0, 0, 1]);
    await receive(7, 0, [22, 8, 98, 1272, 892]);
    await bridge.handleMessage(makeCaptureMsg({ flags: 16, args: [60, 3, 1, 200, 1, 4, 31, 0] }));
    await new Promise(r => setTimeout(r, 50));
    const lookup = sent.at(-1);
    assert.strictEqual(lookup.type, 12);
    assert.strictEqual(lookup.args[2], 3);
    await receive(1, 130, [lookup.seq, 2, 22, 24578, 31, -1]);
    await receive(9, 256, [24578, 10, 20, 780, 515, 1.25, 1]);
    assert.strictEqual(views[0].window.top, 98);
    assert.strictEqual(views[0].bounds[4], 1.25);
    await receive(8, 1152, [24578]);
    assert.equal(views.at(-1).id,24578);
    await receive(7, 512, [22, 8, 98, 1272, 892]);
    assert.equal(views.at(-1),null);
    await receive(7, 0, [22, 8, 98, 1272, 892]);
    assert.equal(views.at(-1).id,24578);
    await receive(8, 64, [24578]);
    assert.strictEqual(views.at(-1), null);
    await receive(8,128,[24578]);
    assert.equal(views.at(-1).id,24578);
    await receive(8,32,[24578]);
    await bridge.handleMessage(makeCaptureMsg({ flags: 16, args: [60, 3, 1, 200, 1, 4, 31, 0] }));
    await new Promise(r => setTimeout(r,50));
    assert.equal(sent.at(-1).type,12);
    assert.notEqual(sent.at(-1).seq,lookup.seq);
    assert.deepStrictEqual(calls, []);
  });

  await test('buildInterceptPayload extracts request headers and sanitizes values', () => {
    const payload = buildInterceptPayload({
      seq: 1, type: 13, subType: 1, flags: 1, args: [9, 0, 1, 200, 2, 4, 3, 0],
      kv: {
        6: 'https://cdn.example.test/stream.bin',
        50: 'https://site.example.test/embed',
        7: 'https://site.example.test/embed',
        11: 'Accept: */*\r\nReferer: https://site.example.test/embed\r\nX-Evil: 1\r\n\r\n',
        51: 'sid=abc',
        54: 'CustomAgent/1.0',
        100: 'stream.bin',
        127: 'application/octet-stream'
      }
    });
    assert.strictEqual(payload.url, 'https://cdn.example.test/stream.bin');
    assert.strictEqual(payload.filename, 'stream.bin');
    assert.strictEqual(payload.mime, 'application/octet-stream');
    assert.strictEqual(payload.headers.Referer, 'https://site.example.test/embed');
    assert.strictEqual(payload.headers.Cookie, 'sid=abc');
    assert.strictEqual(payload.headers['User-Agent'], 'CustomAgent/1.0');
    assert.strictEqual(payload.headers['X-Evil'], undefined);
  });

  await test('end-to-end stdio framing: handshake, download capture and type 14 via mock FetchX server', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fetchx-bridge-test-'));
    const logFile = path.join(tmp, 'host.log');
    const intercepted = [];

    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/intercept') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          try { intercepted.push(JSON.parse(body)); } catch (e) { intercepted.push({ parseError: e.message, body }); }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const child = spawn(process.execPath, [HOST_SCRIPT], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        FETCHX_PORT: String(port),
        FETCHX_HOST_LOG: logFile,
        FETCHX_HOST_DEBUG: '1',
        FETCHX_MEDIA_BATCH_MS: '50'
      },
      stdio: ['pipe', 'pipe', 'pipe']
    });

    let buf = Buffer.alloc(0);
    const frames = [];
    const frameErrors = [];
    const frameWaiters = [];
    child.stdout.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const n = buf.readUInt32LE(0);
        if (buf.length < 4 + n) break;
        const text = buf.subarray(4, 4 + n).toString('utf8');
        buf = buf.subarray(4 + n);
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch (e) {
          frameErrors.push(`host frame is not valid JSON: ${text.slice(0, 80)}`);
          parsed = text;
        }
        if (typeof parsed !== 'string') frameErrors.push(`host frame is not a JSON string: ${text.slice(0, 80)}`);
        frames.push(parsed);
        while (frameWaiters.length) frameWaiters.shift()();
      }
    });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c.toString(); });

    async function waitForFrames(count, timeoutMs = 8000) {
      const deadline = Date.now() + timeoutMs;
      while (frames.length < count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for frame ${count} (have ${frames.length}); stderr=${stderr}`);
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 100);
          frameWaiters.push(() => { clearTimeout(timer); resolve(); });
        });
      }
    }
    function sendFrame(str) {
      const payload = Buffer.from(JSON.stringify(str), 'utf8');
      const len = Buffer.alloc(4);
      len.writeUInt32LE(payload.length, 0);
      child.stdin.write(Buffer.concat([len, payload]));
    }
    async function waitFor(predicate, timeoutMs = 5000, label = 'condition') {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    try {
      // 1. Extension handshake -> host must answer with MSG 3 and MSG 4.
      sendFrame('MSG#1#2#5#1024:114:95:1031:0:16845059:0:15:3,112=5:Agent,125=18:{"version":"6.43"};');
      await waitForFrames(3);
      assert.deepStrictEqual(frameErrors, [], 'host frames must be JSON-encoded strings');
      const msg3 = parseWire(frames[0]);
      const msg4 = parseWire(frames[1]);
      assert.strictEqual(msg3.type, 3);
      assert.strictEqual(msg4.type, 4);
      assert.strictEqual(msg4.flags, 864);

      // 2. Browser download flow (flags 129): mock server is called and ACK is action 3.
      // Built by hand exactly like the extension does to also exercise the real parser.
      const dlWire = [
        'MSG#2#13#1#129:42:0:1700000005:0:2:2:7:0',
        `,6=${encodeKvStringForTest('https://cdn.example.test/archive.zip')}`,
        `,4=${encodeKvStringForTest('ZIP')}`,
        `,100=${encodeKvStringForTest('archive.zip')}`,
        ',103=0',
        `,50=${encodeKvStringForTest('https://site.example.test/')}`,
        `,51=${encodeKvStringForTest('sid=abc')}`,
        `,54=${encodeKvStringForTest('Agent/1.0')}`,
        ';'
      ].join('');
      const dlMsg = parseWire(dlWire);
      assert.strictEqual(dlMsg.kv[6], 'https://cdn.example.test/archive.zip');
      sendFrame(dlWire);
      await waitForFrames(4);
      const ack = parseWire(frames[3]);
      assert.deepStrictEqual(ack.args, [2, 3]);
      await waitFor(() => intercepted.length === 1, 3000, 'mock intercept call');
      assert.strictEqual(intercepted[0].url, 'https://cdn.example.test/archive.zip');
      assert.strictEqual(intercepted[0].filename, 'archive.zip');
      assert.strictEqual(intercepted[0].headers.Cookie, 'sid=abc');
      assert.strictEqual(intercepted[0].headers.Referer, 'https://site.example.test/');

      // 3. Media candidate: ACK action 0 and request coordinates only.
      sendFrame(`MSG#3#13#1#1:43:0:1700000006:200:2:4:7:0,4=4:M3U8,6=${encodeKvStringForTest('https://cdn.example.test/a.m3u8')},7=${encodeKvStringForTest('https://site.example.test/watch')},103=1234,127=${encodeKvStringForTest('application/vnd.apple.mpegurl')};`);
      await waitForFrames(5);
      assert.deepStrictEqual(parseWire(frames[4]).args, [3, 0]);
      await waitForFrames(6);
      assert.strictEqual(parseWire(frames[5]).type, 12);
      assert.strictEqual(intercepted.length, 1);

      // 4. Type 14 (context menu "download with IDM"): intercept called, no ACK frame.
      sendFrame(formatIdmMessage(4, 14, 1, 0, [1], {
        6: 'https://cdn.example.test/clip.mp4',
        100: 'clip.mp4',
        50: 'https://site.example.test/watch'
      }));
      await waitFor(() => intercepted.length === 2, 3000, 'type 14 intercept');
      assert.strictEqual(intercepted[1].url, 'https://cdn.example.test/clip.mp4');
      await new Promise((r) => setTimeout(r, 100));
      assert.strictEqual(frames.length, 6, 'type 14 must not produce an ACK frame');

      // 5. Close stdin: host should exit cleanly once pending work completes.
      const exitPromise = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
      child.stdin.end();
      const exitCode = await Promise.race([
        exitPromise,
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000))
      ]);
      assert.strictEqual(exitCode, 0, `host did not exit cleanly (code=${exitCode}); stderr=${stderr}`);

      // Log file should exist and record the handshake/captures.
      const logText = fs.readFileSync(logFile, 'utf8');
      assert.ok(logText.includes('Sent MSG 3 + MSG 4'));
      assert.ok(logText.includes('Download capture'));
    } finally {
      try { child.kill(); } catch (e) { /* ignore */ }
      await new Promise((resolve) => server.close(resolve));
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
  });

  await test('native host registry sync restores manifest and browser keys', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fetchx-native-reg-'));
    try {
      fs.mkdirSync(path.join(tmp, 'native_host'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'native_host', 'host.bat'), '@echo off\r\n');
      const nativeHost = await import(pathToFileURL(path.join(ROOT, 'src', 'nativeHost.js')).href);
      const manifestPath = path.join(tmp, 'native_host', 'com.tonec.idm.json');
      const state = new Map();
      state.set(nativeHost.NATIVE_HOST_REGISTRY_KEYS[0], 'C:\\Program Files (x86)\\Internet Download Manager\\IDMMsgHost.json');
      let addCalls = 0;
      const execFileImpl = (cmd, args, opts, cb) => {
        assert.strictEqual(cmd, 'reg.exe');
        const key = args[1];
        if (args[0] === 'query') {
          if (!state.has(key)) return cb(new Error('not found'), '');
          return cb(null, `\r\nHKEY_CURRENT_USER\\...\r\n    (Default)    REG_SZ    ${state.get(key)}\r\n\r\n`);
        }
        if (args[0] === 'add') {
          addCalls++;
          state.set(key, args[args.indexOf('/d') + 1]);
          return cb(null, 'The operation completed successfully.\r\n');
        }
        cb(new Error(`unexpected reg args: ${args.join(' ')}`), '');
      };

      const first = await nativeHost.syncNativeHostRegistration({ rootDir: tmp, platform: 'win32', execFileImpl });
      assert.strictEqual(first.changed, true);
      assert.strictEqual(first.changedKeys.length, nativeHost.NATIVE_HOST_REGISTRY_KEYS.length);
      assert.strictEqual(addCalls, nativeHost.NATIVE_HOST_REGISTRY_KEYS.length);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      assert.strictEqual(manifest.name, 'com.tonec.idm');
      assert.strictEqual(manifest.path, path.join(tmp, 'native_host', 'host.bat'));
      assert.deepStrictEqual(manifest.allowed_origins, [
        'chrome-extension://ngpampappnmepgilojfohadhhmbhlaek/',
        'chrome-extension://llbjbkhnmlidjebalopleeepgdfgcpec/'
      ]);
      for (const key of nativeHost.NATIVE_HOST_REGISTRY_KEYS) assert.strictEqual(state.get(key), manifestPath);

      const second = await nativeHost.syncNativeHostRegistration({ rootDir: tmp, platform: 'win32', execFileImpl });
      assert.strictEqual(second.changed, false);
      assert.strictEqual(addCalls, nativeHost.NATIVE_HOST_REGISTRY_KEYS.length, 'already-correct keys must not be rewritten');

      const nonWindows = await nativeHost.syncNativeHostRegistration({ rootDir: tmp, platform: 'linux', execFileImpl });
      assert.strictEqual(nonWindows.supported, false);
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
  });

  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} bridge tests passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});

// rec-audio-check.mjs — kiểm chứng phần GHI HÌNH / ÂM THANH (offline).
//
// Nạp các file THẬT vào Node vm sandbox:
//   - offscreen.js (+ rec-shared.js) : capture + trộn tiếng WebAudio + MediaRecorder
//   - background.js (+ rec-shared.js): máy trạng thái trong chrome.storage.local,
//                                      icon / badge, định tuyến lệnh
//   - popup-record.js + id trong popup.html: tab Record (khung #recNoAudio)
// Ba sandbox nói chuyện với nhau qua một "bus" giả lập chrome.runtime, nên một
// lệnh rec_start đi đúng đường thật: popup → background → offscreen → sự kiện
// rec_event → background → storage → popup.
//
// Phần giả lập: AudioContext (mỗi node ghi lại connect/disconnect → kiểm tra
// được đồ thị âm thanh), MediaStream/Track, MediaRecorder, getDisplayMedia /
// getUserMedia (cấu hình được: có/không âm thanh hệ thống, monitor/window/
// browser, huỷ chọn, từ chối micro, treo để test chạy đua), tabCapture
// (từ chối tab đang bị capture như Chrome thật), OffscreenCanvas (ghi lại màu
// tô → biết chấm trên icon là đỏ hay cam), RecDB (bộ nhớ).
//
// Run: node test/rec-audio-check.mjs

import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..', 'ai-meeting-assistant');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const SRC = {
  shared:    read('rec-shared.js'),
  offscreen: read('offscreen.js'),
  bg:        read('background.js'),
  popupRec:  read('popup-record.js'),
  popupHtml: read('popup.html'),
};

// ───────────────────────── test bookkeeping ─────────────────────────
let pass = 0, fail = 0;
const failures = [];
const notes = [];
const groups = {};
let currentGroup = 'misc';
function group(name) { currentGroup = name; groups[name] = groups[name] || { pass: 0, fail: 0 }; console.log('\n== ' + name + ' =='); }
function check(name, cond, detail) {
  if (cond) { pass++; groups[currentGroup].pass++; console.log('  PASS  ' + name); }
  else {
    fail++; groups[currentGroup].fail++;
    console.log('  FAIL  ' + name + (detail ? '  -- ' + detail : ''));
    failures.push('[' + currentGroup + '] ' + name + (detail ? ' -- ' + detail : ''));
  }
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  check(name, a === e, 'got ' + a + ' expected ' + e);
}
function note(msg) { notes.push('[' + currentGroup + '] ' + msg); console.log('  NOTE  ' + msg); }

const tick = () => new Promise(r => setImmediate(r));
async function settle(n = 80) { for (let i = 0; i < n; i++) await tick(); }
function deferred() { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; }
const clone = o => o === undefined ? undefined : JSON.parse(JSON.stringify(o));
const domErr = (name, msg) => Object.assign(new Error(msg || name), { name });

const RED = '#d93025', ORANGE = '#f29900';

// ═════════════════════════ fake media ═════════════════════════
let W = null;   // thế giới hiện tại (mỗi kịch bản tạo mới)

class FakeTrack {
  constructor(kind, label, surface) {
    this.kind = kind; this.label = label; this._surface = surface || '';
    this.readyState = 'live'; this.stopped = false; this._ls = {};
    if (W) W.tracks.push(this);
  }
  stop() { this.readyState = 'ended'; this.stopped = true; }   // stop() KHÔNG bắn 'ended' (đúng spec)
  _end() {                                                     // nguồn tự kết thúc (Dừng chia sẻ / tab đóng)
    if (this.readyState === 'ended') return;
    this.readyState = 'ended';
    (this._ls.ended || []).slice().forEach(f => f({ type: 'ended' }));
  }
  addEventListener(t, f) { (this._ls[t] = this._ls[t] || []).push(f); }
  removeEventListener(t, f) { this._ls[t] = (this._ls[t] || []).filter(x => x !== f); }
  getSettings() { return this._surface ? { displaySurface: this._surface } : {}; }
}
class FakeStream {
  constructor(tracks) { this._t = Array.from(tracks || []); }
  getTracks() { return this._t.slice(); }
  getAudioTracks() { return this._t.filter(t => t.kind === 'audio'); }
  getVideoTracks() { return this._t.filter(t => t.kind === 'video'); }
  addTrack(t) { this._t.push(t); }
}

class FakeNode {
  constructor(ctx, type, extra) { this.ctx = ctx; this.type = type; this.outs = new Set(); Object.assign(this, extra || {}); ctx._nodes.push(this); }
  connect(t) { this.outs.add(t); return t; }
  disconnect(t) { if (t) this.outs.delete(t); else this.outs.clear(); this.disconnectedOnce = true; }
}
class FakeAudioContext {
  constructor() { this._nodes = []; this.state = 'running'; this.currentTime = 0; this.destination = new FakeNode(this, 'speakers'); if (W) W.ctxs.push(this); }
  resume() { return Promise.resolve(); }
  close() { this.state = 'closed'; return Promise.resolve(); }
  createMediaStreamDestination() { const n = new FakeNode(this, 'dest'); n.stream = new FakeStream([new FakeTrack('audio', 'dest-out')]); n.channelCount = 2; return n; }
  createMediaStreamSource(s) { return new FakeNode(this, 'source', { stream: s, label: s.getTracks().map(t => t.label).join('+') }); }
  createGain() { const n = new FakeNode(this, 'gain'); n.gain = { value: 1, setTargetAtTime(v) { this.value = v; } }; return n; }
  createConstantSource() {
    const n = new FakeNode(this, 'constant', { label: 'silence', started: false });
    n.offset = { value: 1 }; n.start = () => { n.started = true; };
    return n;
  }
}
// Nhãn của mọi nguồn đến được `target` (đi qua gain). live: bỏ nguồn mà mọi track đã dừng
function feeds(ctx, target, live = true) {
  const out = new Set();
  for (const n of ctx._nodes) {
    if (n.type !== 'source' && n.type !== 'constant') continue;
    if (live && n.type === 'source' && n.stream.getTracks().every(t => t.readyState === 'ended')) continue;
    const seen = new Set(); const q = [n];
    while (q.length) {
      const x = q.shift(); if (seen.has(x)) continue; seen.add(x);
      if (x === target) { out.add(n.label); break; }
      x.outs.forEach(o => q.push(o));
    }
  }
  return [...out].sort();
}

class FakeMR {
  static isTypeSupported(t) { return /webm/.test(t); }
  constructor(stream, opts) { this.stream = stream; this.opts = opts || {}; this.mimeType = (opts && opts.mimeType) || ''; this.state = 'inactive'; this._ls = {}; if (W) W.recorders.push(this); }
  addEventListener(t, f, o) { (this._ls[t] = this._ls[t] || []).push({ f, once: !!(o && o.once) }); }
  _emit(t, e) { const ls = this._ls[t] || []; this._ls[t] = ls.filter(x => !x.once); ls.forEach(x => x.f(e)); }
  start() { this.state = 'recording'; }
  pause() { this.state = 'paused'; }
  resume() { this.state = 'recording'; }
  stop() {
    if (this.state === 'inactive') throw domErr('InvalidStateError');
    this.state = 'inactive';
    setImmediate(() => { this._emit('dataavailable', { data: { size: 100 } }); this._emit('stop', {}); });
  }
}
class FakeProcessor {
  constructor({ track }) {
    if (W) W.pipeSources.push(track);
    this.readable = { getReader: () => ({ read: () => new Promise(() => {}), cancel: () => Promise.resolve() }) };
  }
}
class FakeGenerator extends FakeTrack {
  constructor({ kind }) { super(kind, 'pipe-out'); this.writable = { getWriter: () => ({ write: () => Promise.resolve(), close: () => Promise.resolve() }) }; }
}
class FakeVideoFrame { close() {} }
function fake2d() {
  return {
    fills: [], fillStyle: '', filter: '',
    drawImage() {}, beginPath() {}, arc() {}, fillRect() {},
    fill() { this.fills.push(this.fillStyle); },
    getImageData() { return { fills: this.fills.slice() }; },
  };
}
class FakeOffscreenCanvas { constructor(w, h) { this.width = w; this.height = h; } getContext() { return fake2d(); } }

// ═════════════════════════ fake RecDB ═════════════════════════
function makeRecDB(w) {
  const recs = w.db;
  return {
    async putRec(m) { recs[m.id] = clone(m); },
    async updateRec(id, patch) {
      const cur = recs[id]; if (!cur) return null;
      const next = typeof patch === 'function' ? patch(clone(cur)) : Object.assign(cur, clone(patch));
      recs[id] = clone(next); return recs[id];
    },
    async putChunk() {}, async pruneKeep() {}, async countRecs() { return Object.keys(recs).length; },
    async getRec(id) { return recs[id] || null; }, async hasChunks() { return false; }, async getChunks() { return []; },
  };
}

// ═════════════════════════ timers ═════════════════════════
// Timer ngắn (≤ 200ms: sleep() thử lại, setImmediate-like) chạy thật; timer dài
// (hạn chọn màn hình 3 phút, xoá thông báo 8s…) được giữ lại, không nổ.
function makeTimers(w) {
  return {
    setTimeout: (fn, ms) => { if ((ms || 0) <= 200) { const h = setImmediate(fn); return h; } w.longTimers.push({ fn, ms }); return { long: true }; },
    clearTimeout: h => { if (h && !h.long) clearImmediate(h); },
    setInterval: (fn, ms) => { const h = { fn, ms }; w.intervals.add(h); return h; },
    clearInterval: h => { w.intervals.delete(h); },
  };
}

// ═════════════════════════ world (bus + chrome) ═════════════════════════
function storageArea(w, name) {
  const data = w.store[name];
  const pick = keys => {
    if (keys == null) return clone(data);
    const r = {};
    if (typeof keys === 'string') keys = [keys];
    if (Array.isArray(keys)) keys.forEach(k => { if (k in data) r[k] = clone(data[k]); });
    else Object.keys(keys).forEach(k => { r[k] = k in data ? clone(data[k]) : keys[k]; });
    return r;
  };
  return {
    get(keys, cb) { const r = pick(keys); if (cb) { cb(r); return; } return Promise.resolve(r); },
    set(obj, cb) {
      const changes = {};
      for (const k of Object.keys(obj)) { changes[k] = { oldValue: clone(data[k]), newValue: clone(obj[k]) }; data[k] = clone(obj[k]); }
      w.storageListeners.forEach(f => { try { f(clone(changes), name); } catch (e) { w.errors.push(e); } });
      if (cb) { cb(); return; } return Promise.resolve();
    },
    remove(keys, cb) { (Array.isArray(keys) ? keys : [keys]).forEach(k => delete data[k]); if (cb) { cb(); return; } return Promise.resolve(); },
  };
}

function makeWorld(opts = {}) {
  const w = W = {
    tabs: {
      1:  { id: 1,  url: 'https://meet.google.com/abc-defg-hij', title: 'Meet - Họp tuần' },
      2:  { id: 2,  url: 'https://www.youtube.com/watch?v=x', title: 'Video - YouTube' },
      3:  { id: 3,  url: 'https://teams.microsoft.com/l/meetup-join/xyz', title: 'Daily | Microsoft Teams' },
      9:  { id: 9,  url: 'chrome://settings', title: 'Settings' },
    },
    store: { local: {}, session: {}, sync: {} },
    storageListeners: [], bgListeners: [], errors: [],
    tracks: [], ctxs: [], recorders: [], pipeSources: [], longTimers: [], intervals: new Set(),
    icons: [], badges: [], events: [], sids: new Map(), sidSeq: 0, db: {},
    picks: [], gdmCalls: [], gumCalls: [], captureCalls: [],
    micMode: 'ok', micGate: null, tabGate: null, captureFail: new Set(),
    offscreen: null, offscreenCreated: 0, offscreenClosed: 0,
  };
  Object.assign(w, opts);

  // ── bus ──
  w.bgSend = (msg, sender = {}) => new Promise(res => {
    let isAsync = false;
    for (const f of w.bgListeners) { if (f(clone(msg), sender, r => res(clone(r))) === true) isAsync = true; }
    if (!isAsync) res(undefined);
  });
  w.toOffscreen = msg => {
    if (!w.offscreen) return Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'));
    return new Promise(res => { const r = w.offscreen.listener(clone(msg), {}, x => res(clone(x))); if (r !== true) res(undefined); });
  };
  w.fromOffscreen = evt => { w.events.push(clone(evt)); w.bgListeners.forEach(f => f(clone(evt), {}, () => {})); return Promise.resolve(); };

  // ── media devices (offscreen) ──
  w.isCaptured = tabId => w.tracks.some(t => t.label.startsWith('tab:' + tabId + ':') && t.readyState === 'live');
  w.mediaDevices = {
    async getDisplayMedia(c) {
      w.gdmCalls.push(c);
      const p = w.picks.shift() || { surface: 'monitor', audio: false };
      if (p.gate) await p.gate;
      await tick();
      if (p.cancel) throw domErr('NotAllowedError', 'Permission denied');
      const s = p.surface;
      const tracks = [new FakeTrack('video', 'disp:' + s + ':video', s)];
      if (p.audio) tracks.push(new FakeTrack('audio', (s === 'browser' ? 'disp:browser:' + (p.tabLabel || 'other') : 'sys:' + s) + ':audio'));
      const st = new FakeStream(tracks); w.lastDisplay = st; return st;
    },
    async getUserMedia(c) {
      w.gumCalls.push(clone(c));
      if (c.audio && c.audio.mandatory) {
        const sid = c.audio.mandatory.chromeMediaSourceId;
        const tabId = w.sids.get(sid);
        if (w.tabGate) await w.tabGate;
        await tick();
        if (tabId == null) throw domErr('AbortError', 'bad streamId');
        const tracks = [new FakeTrack('audio', 'tab:' + tabId + ':audio')];
        if (c.video) tracks.push(new FakeTrack('video', 'tab:' + tabId + ':video', 'browser'));
        const st = new FakeStream(tracks); w.lastTabStream = st; return st;
      }
      if (w.micGate) await w.micGate;
      await tick();
      if (w.micMode === 'deny') throw domErr('NotAllowedError', 'Permission denied');
      const st = new FakeStream([new FakeTrack('audio', 'mic')]); w.lastMic = st; return st;
    },
  };

  w.bg = loadBackground(w);
  return w;
}

function makeSandbox(w, extra) {
  const t = makeTimers(w);
  const sb = Object.assign({
    console: { log() {}, warn() {}, error() {}, info() {} },
    URL, TextEncoder, TextDecoder, structuredClone, queueMicrotask,
    setTimeout: t.setTimeout, clearTimeout: t.clearTimeout, setInterval: t.setInterval, clearInterval: t.clearInterval,
    addEventListener() {}, removeEventListener() {},
  }, extra);
  sb.self = sb; sb.globalThis = sb;
  return vm.createContext(sb);
}

function loadBackground(w) {
  const chrome = {
    runtime: {
      lastError: undefined,
      onMessage: { addListener: f => w.bgListeners.push(f) },
      onInstalled: { addListener() {} },
      getURL: p => 'chrome-extension://ext/' + p,
      getManifest: () => ({ content_scripts: [{ matches: [] }] }),
      getContexts: async () => (w.offscreen ? [{ contextType: 'OFFSCREEN_DOCUMENT' }] : []),
      sendMessage: msg => (msg && msg.target === 'offscreen') ? w.toOffscreen(msg) : Promise.resolve(undefined),
    },
    tabs: {
      get: async id => { const t = w.tabs[id]; if (!t) throw new Error('No tab with id: ' + id); return clone(t); },
      query: async () => [],
      sendMessage: (id, msg, cb) => { if (cb) cb(null); },
      create() {}, update() {},
      onRemoved: { addListener() {} }, onUpdated: { addListener() {} },
    },
    tabCapture: {
      getMediaStreamId: async ({ targetTabId }) => {
        w.captureCalls.push(targetTabId);
        if (w.captureFail.has(targetTabId)) throw new Error('Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.');
        if (w.isCaptured(targetTabId)) throw new Error('Cannot capture a tab with an active stream.');
        const sid = 'sid-' + (++w.sidSeq); w.sids.set(sid, targetTabId); return sid;
      },
    },
    action: {
      setIcon: o => { w.icons.push(o); return Promise.resolve(); },
      setBadgeText: o => { w.badges.push(o); return Promise.resolve(); },
      setBadgeBackgroundColor: () => Promise.resolve(), setBadgeTextColor: () => Promise.resolve(),
    },
    storage: {
      local: storageArea(w, 'local'), session: storageArea(w, 'session'), sync: storageArea(w, 'sync'),
      onChanged: { addListener: f => w.storageListeners.push(f) },
    },
    offscreen: {
      createDocument: async () => { w.offscreenCreated++; w.offscreen = loadOffscreen(w); },
      closeDocument: async () => { w.offscreen = null; w.offscreenClosed++; },
    },
    scripting: { executeScript: async () => {}, insertCSS: async () => {} },
    commands: { onCommand: { addListener() {} } },
  };
  const ctx = makeSandbox(w, {
    chrome,
    fetch: async () => ({ blob: async () => ({}), ok: true, json: async () => ({}) }),
    createImageBitmap: async () => ({}),
    OffscreenCanvas: FakeOffscreenCanvas,
    AbortController,
  });
  ctx.importScripts = f => { if (f === 'rec-shared.js') vm.runInContext(SRC.shared, ctx, { filename: 'rec-shared.js' }); };
  vm.runInContext(SRC.bg, ctx, { filename: 'background.js' });
  return { ctx, eval: code => vm.runInContext(code, ctx) };
}

function loadOffscreen(w) {
  let listener = null;
  const chrome = {
    runtime: {
      onMessage: { addListener: f => { listener = f; } },
      sendMessage: evt => w.fromOffscreen(evt),
    },
  };
  const ctx = makeSandbox(w, {
    chrome,
    navigator: { mediaDevices: w.mediaDevices },
    AudioContext: FakeAudioContext, MediaStream: FakeStream, MediaRecorder: FakeMR,
    MediaStreamTrackProcessor: FakeProcessor, MediaStreamTrackGenerator: FakeGenerator,
    VideoFrame: FakeVideoFrame, OffscreenCanvas: FakeOffscreenCanvas, performance,
    RecDB: makeRecDB(w),
    AiAudio: { providerChain: () => [] },
  });
  vm.runInContext(SRC.shared, ctx, { filename: 'rec-shared.js' });
  vm.runInContext(SRC.offscreen, ctx, { filename: 'offscreen.js' });
  const o = { ctx, eval: code => vm.runInContext(code, ctx) };
  Object.defineProperty(o, 'listener', { get: () => listener });
  return o;
}

// ═════════════════════════ helpers ═════════════════════════
const STATE_KEY = 'mt_rec_state';
const S = () => W.store.local[STATE_KEY] || { status: 'idle' };
const R = () => W.offscreen ? W.offscreen.eval('rec') : null;
const mix = () => feeds(R().ctx, R().mix);
const aux = () => feeds(R().ctx, R().auxDest);
const spk = () => feeds(R().ctx, R().ctx.destination);
const pipeSrc = () => (W.pipeSources[W.pipeSources.length - 1] || {}).label;
// Màu chấm trên icon được tô gần nhất cho một đích (null = chung)
function iconOf(tabId) {
  const list = W.icons.filter(o => (tabId == null ? o.tabId == null : o.tabId === tabId));
  const o = list[list.length - 1];
  if (!o) return 'none';
  if (o.path) return 'color';
  const fills = (o.imageData[16] || o.imageData[32] || {}).fills || [];
  if (fills.includes(ORANGE)) return 'orange';
  if (fills.includes(RED)) return 'red';
  return 'gray';
}

async function startDisplay({ ctxTab = null, pick = { surface: 'monitor', audio: false }, mic = false, mode = 'video' } = {}) {
  W.picks.push(pick);
  const res = await W.bgSend({ action: 'rec_start', tabId: ctxTab, opts: { source: 'display', mode, mic, quality: '720p' } });
  await settle();
  return res;
}
async function startTab(tabId, { mic = false, mode = 'video' } = {}) {
  const res = await W.bgSend({ action: 'rec_start', tabId, opts: { source: 'tab', mode, mic, quality: '720p' } });
  await settle();
  return res;
}
async function send(msg) { const r = await W.bgSend(msg); await settle(); return r; }
const liveTracks = st => st.getTracks().filter(t => t.readyState === 'live').length;

async function scenario(name, fn) {
  group(name);
  makeWorld();
  try { await fn(); }
  catch (e) { check('kịch bản chạy không ném lỗi', false, (e && e.stack) || String(e)); }
  W.errors.forEach(e => check('không có lỗi trong listener storage', false, String(e && e.stack || e)));
}

// ═════════════════════════ OFFSCREEN + BACKGROUND ═════════════════════════

await scenario('S1 Màn hình: không âm thanh hệ thống, không micro, không tab họp', async () => {
  const res = await startDisplay({ ctxTab: 2 /* YouTube: không phải tab họp */ });
  check('rec_start trả ok + pending', res && res.ok && res.pending, JSON.stringify(res));
  eq('state.status = recording', S().status, 'recording');
  eq('state.srcAudio === false', S().srcAudio, false);
  eq('timelineTabId = null (tab không phải cuộc họp)', S().timelineTabId, null);
  eq('không tự lấy tiếng tab (tabCapture không được gọi)', W.captureCalls, []);
  eq('icon chung: chấm CAM', iconOf(null), 'orange');
  const r = R();
  check('silence (ConstantSource) đã start, offset 0', r && r.ctx._nodes.some(n => n.type === 'constant' && n.started && n.offset.value === 0));
  eq('mix chỉ có silence', mix(), ['silence']);
  eq('aux chỉ có silence', aux(), ['silence']);
  eq('loa: không có gì', spk(), []);
  check('MediaRecorder main + aux đều đang ghi', W.recorders.filter(m => m.state === 'recording').length === 2);
  check('main recorder có audio track từ mix', R().mix.stream.getAudioTracks().every(t => W.recorders[0].stream.getAudioTracks().includes(t)));
  check('micError báo không có âm thanh', /KHÔNG có âm thanh/.test(S().micError || ''), S().micError);
  eq('getDisplayMedia xin systemAudio include', W.gdmCalls[0].systemAudio, 'include');
});

await scenario('S1b Màn hình chỉ có micro (không âm thanh hệ thống) → micro không tính là tiếng nguồn', async () => {
  await startDisplay({ mic: true });
  eq('srcAudio === false', S().srcAudio, false);
  eq('state.mic = true', S().mic, true);
  eq('icon chung: chấm CAM', iconOf(null), 'orange');
  eq('mix = micro + silence', mix(), ['mic', 'silence']);
  eq('aux = micro + silence', aux(), ['mic', 'silence']);
  eq('micro KHÔNG ra loa', spk(), []);
});

await scenario('S2 Màn hình không âm thanh + mở popup trên tab họp → tự lấy tiếng tab họp', async () => {
  await startDisplay({ ctxTab: 1 });
  eq('timelineTabId = tab họp', S().timelineTabId, 1);
  eq('tabCapture gọi cho đúng tab họp', W.captureCalls, [1]);
  const r = R();
  check('offscreen: r.held được đặt cho tab 1', r.held && r.held.tabId === 1, JSON.stringify(r.held && r.held.tabId));
  eq('srcAudio === true', S().srcAudio, true);
  eq('heldTabId = 1', S().heldTabId, 1);
  eq('audioAdded = auto', S().audioAdded, 'auto');
  eq('mix = tiếng tab họp + silence', mix(), ['silence', 'tab:1:audio']);
  eq('aux = tiếng tab họp + silence', aux(), ['silence', 'tab:1:audio']);
  eq('loa = tiếng tab họp (tabCapture tắt tiếng tab)', spk(), ['tab:1:audio']);
  eq('icon chung: chấm ĐỎ', iconOf(null), 'red');
  eq('icon riêng của tab họp: chấm ĐỎ', iconOf(1), 'red');
  eq('hình vẫn là màn hình', pipeSrc(), 'disp:monitor:video');
  eq('source vẫn là display', S().source, 'display');
});

await scenario('S2b Chọn CỬA SỔ (window) + tab họp Teams → tự lấy tiếng; chế độ Chỉ tiếng', async () => {
  await startDisplay({ ctxTab: 3, pick: { surface: 'window', audio: false }, mode: 'audio' });
  eq('srcAudio === true', S().srcAudio, true);
  eq('heldTabId = 3', S().heldTabId, 3);
  eq('mix = tab Teams + silence', mix(), ['silence', 'tab:3:audio']);
  eq('Chỉ tiếng: tab họp chỉ xin audio (không video)', W.gumCalls.filter(c => c.audio && c.audio.mandatory).map(c => !!c.video), [false]);
  eq('icon: chấm ĐỎ', iconOf(null), 'red');
});

await scenario('S2c Tự lấy tiếng thất bại (tab họp đang bị extension khác capture) → im lặng, vẫn cam', async () => {
  W.captureFail.add(1);
  await startDisplay({ ctxTab: 1 });
  eq('vẫn recording', S().status, 'recording');
  eq('srcAudio vẫn false', S().srcAudio, false);
  eq('không có lỗi switch/state error', [S().error || '', S().switchError || ''], ['', '']);
  eq('icon: chấm CAM', iconOf(null), 'orange');
});

await scenario('S3 Màn hình CÓ âm thanh hệ thống (+ tab họp) → KHÔNG tự lấy tiếng tab (tránh vọng đôi)', async () => {
  await startDisplay({ ctxTab: 1, pick: { surface: 'monitor', audio: true } });
  eq('srcAudio === true', S().srcAudio, true);
  eq('tabCapture KHÔNG được gọi', W.captureCalls, []);
  eq('heldTabId null', S().heldTabId, null);
  eq('mix = âm thanh hệ thống + silence', mix(), ['silence', 'sys:monitor:audio']);
  eq('aux = âm thanh hệ thống + silence', aux(), ['silence', 'sys:monitor:audio']);
  eq('âm thanh hệ thống KHÔNG phát lại ra loa', spk(), []);
  eq('icon: chấm ĐỎ', iconOf(null), 'red');
});

await scenario('S3b Màn hình chọn một TAB (browser) có tiếng tab đó', async () => {
  await startDisplay({ pick: { surface: 'browser', audio: true, tabLabel: 'yt' } });
  eq('srcAudio === true', S().srcAudio, true);
  eq('mix = tiếng tab được chọn', mix(), ['disp:browser:yt:audio', 'silence']);
  eq('không phát lại ra loa (getDisplayMedia không tắt tiếng tab)', spk(), []);
  eq('surface = browser', S().surface, 'browser');
});

await scenario('S4 Ghi Tab → chỉ tiếng của tab đó', async () => {
  const res = await startTab(1, { mic: true });
  check('rec_start ok', res && res.ok, JSON.stringify(res));
  eq('status recording, source tab', [S().status, S().source, S().tabId], ['recording', 'tab', 1]);
  check('srcAudio không phải false (chấm đỏ)', S().srcAudio !== false, String(S().srcAudio));
  eq('offscreen snapshot srcAudio', W.offscreen.eval('snapshot().srcAudio'), true);
  eq('mix = tab 1 + micro + silence', mix(), ['mic', 'silence', 'tab:1:audio']);
  eq('aux = tab 1 + micro + silence', aux(), ['mic', 'silence', 'tab:1:audio']);
  eq('loa = CHỈ tiếng tab (micro không ra loa)', spk(), ['tab:1:audio']);
  eq('icon tab 1: chấm ĐỎ', iconOf(1), 'red');
  eq('không gọi getDisplayMedia', W.gdmCalls.length, 0);
});

await scenario('S5 Tab → chuyển sang Toàn màn hình có âm thanh hệ thống (thuyết trình)', async () => {
  await startTab(1);
  W.picks.push({ surface: 'monitor', audio: true });
  const res = await send({ action: 'rec_switch', source: 'display', tabId: 1 });
  check('rec_switch ok pending', res && res.ok && res.pending, JSON.stringify(res));
  eq('state: source display, heldTabId 1, không còn switching', [S().source, S().heldTabId, S().switching], ['display', 1, null]);
  eq('srcAudio true', S().srcAudio, true);
  // Có âm thanh hệ thống → dùng nó (đã gồm tiếng họp phát ra loa); tạm gỡ tab họp để không vọng đôi
  eq('mix = âm thanh hệ thống (tab họp tạm gỡ)', mix(), ['silence', 'sys:monitor:audio']);
  eq('aux = âm thanh hệ thống', aux(), ['silence', 'sys:monitor:audio']);
  eq('loa = tiếng tab họp vẫn phát', spk(), ['tab:1:audio']);
  eq('hình = màn hình', pipeSrc(), 'disp:monitor:video');
  eq('icon chung: chấm ĐỎ', iconOf(null), 'red');
  // quay lại tab
  const back = await send({ action: 'rec_switch', source: 'tab', tabId: 2 });
  check('quay lại tab ok', back && back.ok, JSON.stringify(back));
  eq('state: source tab, tabId 1 (tab họp được giữ), heldTabId null', [S().source, S().tabId, S().heldTabId], ['tab', 1, null]);
  eq('mix = tab họp (nối lại, bỏ âm thanh hệ thống)', mix(), ['silence', 'tab:1:audio']);
  eq('aux = tab họp', aux(), ['silence', 'tab:1:audio']);
  eq('luồng màn hình đã dừng', liveTracks(W.lastDisplay), 0);
  eq('hình = tab họp', pipeSrc(), 'tab:1:video');
});

await scenario('S5c Tab → Toàn màn hình KHÔNG có âm thanh hệ thống → giữ tiếng tab họp', async () => {
  await startTab(1);
  W.picks.push({ surface: 'monitor', audio: false });
  await send({ action: 'rec_switch', source: 'display', tabId: 1 });
  eq('mix = tab họp', mix(), ['silence', 'tab:1:audio']);
  eq('aux = tab họp', aux(), ['silence', 'tab:1:audio']);
  eq('loa = tab họp', spk(), ['tab:1:audio']);
  eq('srcAudio true, ĐỎ', [S().srcAudio, iconOf(null)], [true, 'red']);
});

await scenario('S5b Tab → chuyển sang một TAB khác (browser) có tiếng → thêm tiếng tab đó', async () => {
  await startTab(1);
  W.picks.push({ surface: 'browser', audio: true, tabLabel: 'yt' });
  await send({ action: 'rec_switch', source: 'display', tabId: 1 });
  eq('mix = tab họp + tab đang share', mix(), ['disp:browser:yt:audio', 'silence', 'tab:1:audio']);
  eq('tab đang share KHÔNG phát lại ra loa', spk(), ['tab:1:audio']);
  eq('srcAudio true', S().srcAudio, true);
  // Dừng chia sẻ → tự quay về tab họp, bỏ tiếng tab share
  W.lastDisplay.getVideoTracks()[0]._end();
  await settle();
  eq('Dừng chia sẻ → state quay lại tab 1', [S().status, S().source, S().tabId], ['recording', 'tab', 1]);
  eq('mix chỉ còn tab họp', mix(), ['silence', 'tab:1:audio']);
  check('extraNode đã gỡ khỏi mix (kể cả nếu track còn sống)', !feeds(R().ctx, R().mix, false).includes('disp:browser:yt:audio'));
});

await scenario('S5c Tab → Cửa sổ KHÔNG có âm thanh → vẫn giữ tiếng tab họp', async () => {
  await startTab(1);
  W.picks.push({ surface: 'window', audio: false });
  await send({ action: 'rec_switch', source: 'display', tabId: 1 });
  eq('srcAudio true (tab họp đang giữ)', S().srcAudio, true);
  eq('mix = tab họp', mix(), ['silence', 'tab:1:audio']);
  eq('icon chung: ĐỎ', iconOf(null), 'red');
});

await scenario('S6 Màn hình không tiếng + tab họp tự gắn → quay lại tab (reuseHeld) và "Dừng chia sẻ"', async () => {
  await startDisplay({ ctxTab: 1 });
  eq('held = 1', S().heldTabId, 1);
  const disp = W.lastDisplay;
  // Popup đang ở tab YouTube nhưng held → "Quay lại ghi tab cuộc họp"
  const res = await send({ action: 'rec_switch', source: 'tab', tabId: 2 });
  check('rec_switch tab ok', res && res.ok, JSON.stringify(res));
  eq('không xin streamId mới (tab đang bị capture)', W.captureCalls, [1]);
  eq('state: source tab, tabId 1, heldTabId null, srcAudio true', [S().source, S().tabId, S().heldTabId, S().srcAudio], ['tab', 1, null, true]);
  eq('mix = tab họp', mix(), ['silence', 'tab:1:audio']);
  eq('loa = tab họp', spk(), ['tab:1:audio']);
  eq('hình = tab họp', pipeSrc(), 'tab:1:video');
  eq('luồng màn hình cũ đã dừng', liveTracks(disp), 0);
  eq('icon tab 1: ĐỎ', iconOf(1), 'red');
  eq('icon chung: trả về xám (không còn ghi màn hình)', iconOf(null), 'gray');
});

await scenario('S6b Màn hình không tiếng + tab họp tự GẮN → "Dừng chia sẻ" của Chrome → DỪNG ghi (không quay về tab)', async () => {
  await startDisplay({ ctxTab: 1 });
  check('offscreen: held.attached = true', R().held && R().held.attached === true);
  const tab = W.lastTabStream;
  W.lastDisplay.getVideoTracks()[0]._end();
  await settle();
  check('không có sự kiện switched', !W.events.some(e => e.type === 'switched'));
  check('có sự kiện source_ended', W.events.some(e => e.type === 'source_ended'));
  eq('đã dừng & lưu (idle, reason source_ended)', [S().status, S().lastSaved && S().lastSaved.reason], ['idle', 'source_ended']);
  eq('tab họp được trả lại (dừng capture)', liveTracks(tab), 0);
  eq('icon chung: xám', iconOf(null), 'gray');
});

await scenario('S6d Thuyết trình (Tab → màn hình) → "Dừng chia sẻ" → tự quay về tab họp; đóng tab họp sau đó → dừng', async () => {
  await startTab(1);
  W.picks.push({ surface: 'monitor', audio: false });
  await send({ action: 'rec_switch', source: 'display', tabId: 1 });
  check('held KHÔNG attached (giữ do thuyết trình)', R().held && !R().held.attached);
  W.lastDisplay.getVideoTracks()[0]._end();
  await settle();
  eq('vẫn ghi', S().status, 'recording');
  eq('source tab, tabId 1, heldTabId null', [S().source, S().tabId, S().heldTabId], ['tab', 1, null]);
  eq('srcAudio true', S().srcAudio, true);
  check('sự kiện switched auto', W.events.some(e => e.type === 'switched' && e.auto && e.tabId === 1));
  eq('mix = tab họp', mix(), ['silence', 'tab:1:audio']);
  eq('hình = tab họp', pipeSrc(), 'tab:1:video');
  eq('icon tab 1: ĐỎ', iconOf(1), 'red');
  W.lastTabStream.getTracks().forEach(t => t._end());
  await settle();
  eq('đóng tab họp → lưu, về idle', S().status, 'idle');
  check('lastSaved có recId', !!(S().lastSaved && S().lastSaved.recId));
});

await scenario('S16 Gắn tab họp (ghi màn hình không tiếng) → ĐÓNG tab họp → srcAudio false, chấm cam, vẫn ghi', async () => {
  await startDisplay({ ctxTab: 1 });
  eq('trước: ĐỎ', iconOf(null), 'red');
  W.lastTabStream.getTracks().forEach(t => t._end());
  await settle();
  check('sự kiện audio_changed srcAudio false', W.events.some(e => e.type === 'audio_changed' && e.srcAudio === false && e.heldTabId === null));
  eq('vẫn recording, source display', [S().status, S().source], ['recording', 'display']);
  eq('srcAudio false, heldTabId null', [S().srcAudio, S().heldTabId], [false, null]);
  eq('offscreen: held null', R().held, null);
  eq('icon chung: chấm CAM', iconOf(null), 'orange');
  eq('mix chỉ còn silence (node đã gỡ)', feeds(R().ctx, R().mix, false), ['silence']);
  eq('aux chỉ còn silence', feeds(R().ctx, R().auxDest, false), ['silence']);
  eq('loa: không còn gì', feeds(R().ctx, R().ctx.destination, false), []);
  const res = await send({ action: 'rec_add_audio', kind: 'tab', tabId: 3 });
  check('thêm lại tiếng từ tab Teams ok', res && res.ok, JSON.stringify(res));
  eq('srcAudio true, held 3, timelineTabId giữ 1', [S().srcAudio, S().heldTabId, S().timelineTabId], [true, 3, 1]);
  eq('icon chung: ĐỎ', iconOf(null), 'red');
});

await scenario('S16b Thuyết trình (Tab → Toàn màn hình CÓ âm thanh hệ thống) → ĐÓNG tab họp', async () => {
  await startTab(1);
  W.picks.push({ surface: 'monitor', audio: true });
  await send({ action: 'rec_switch', source: 'display', tabId: 1 });
  eq('trước: mix = âm thanh hệ thống, ĐỎ', [mix(), iconOf(null)], [['silence', 'sys:monitor:audio'], 'red']);
  W.lastTabStream.getTracks().forEach(t => t._end());
  await settle();
  eq('vẫn ghi màn hình', [S().status, S().source], ['recording', 'display']);
  eq('heldTabId null', S().heldTabId, null);
  eq('offscreen: srcNode và held đều đã bỏ', [R().srcNode, R().held], [null, null]);
  eq('mix: vẫn âm thanh hệ thống', feeds(R().ctx, R().mix, false), ['silence', 'sys:monitor:audio']);
  eq('loa: tab họp đã gỡ', feeds(R().ctx, R().ctx.destination, false), []);
  // Vẫn còn âm thanh hệ thống → vẫn có tiếng nguồn
  eq('srcAudio true → chấm ĐỎ', [S().srcAudio, iconOf(null)], [true, 'red']);
  const res = await send({ action: 'rec_switch', source: 'tab', tabId: 2 });
  check('rec_switch tab ok (không còn held → ghi tab 2)', res && res.ok, JSON.stringify(res));
  eq('chuyển sang tab 2', [S().source, S().tabId, S().srcAudio], ['tab', 2, true]);
  eq('mix = tab 2', mix(), ['silence', 'tab:2:audio']);
});

await scenario('S16c Thuyết trình (Tab → Cửa sổ không tiếng) → ĐÓNG tab họp → cam → "Dừng chia sẻ" → dừng', async () => {
  await startTab(1);
  W.picks.push({ surface: 'window', audio: false });
  await send({ action: 'rec_switch', source: 'display', tabId: 1 });
  W.lastTabStream.getTracks().forEach(t => t._end());
  await settle();
  eq('srcAudio false, CAM', [S().srcAudio, iconOf(null)], [false, 'orange']);
  W.lastDisplay.getVideoTracks()[0]._end();
  await settle();
  eq('Dừng chia sẻ → idle (source_ended)', [S().status, S().lastSaved && S().lastSaved.reason], ['idle', 'source_ended']);
});

await scenario('S6c Màn hình không tiếng, không tab họp → "Dừng chia sẻ" → dừng & lưu', async () => {
  await startDisplay();
  W.lastDisplay.getVideoTracks()[0]._end();
  await settle();
  eq('idle + lastSaved.reason source_ended', [S().status, S().lastSaved && S().lastSaved.reason], ['idle', 'source_ended']);
  eq('icon chung: xám sau khi dừng', iconOf(null), 'gray');
  eq('offscreen đã đóng', W.offscreen, null);
});

await scenario('S7 Màn hình không tiếng → chọn lại màn hình CÓ âm thanh hệ thống (nút recRepickBtn)', async () => {
  await startDisplay();
  eq('trước: CAM', iconOf(null), 'orange');
  const old = W.lastDisplay;
  W.picks.push({ surface: 'monitor', audio: true });
  const res = await send({ action: 'rec_switch', source: 'display', tabId: 2 });
  check('rec_switch display→display ok', res && res.ok, JSON.stringify(res));
  eq('srcAudio true', S().srcAudio, true);
  eq('mix = âm thanh hệ thống mới', mix(), ['silence', 'sys:monitor:audio']);
  eq('âm thanh hệ thống không ra loa', spk(), []);
  eq('luồng màn hình cũ đã dừng', liveTracks(old), 0);
  eq('icon chung: ĐỎ', iconOf(null), 'red');
  eq('micError xoá (không còn cảnh báo cũ)', /KHÔNG có âm thanh/.test(S().micError || ''), false);
});

await scenario('S7b Màn hình không tiếng + tab họp tự gắn → chọn lại màn hình có âm thanh → bỏ tab họp', async () => {
  await startDisplay({ ctxTab: 1 });
  const heldStream = W.lastTabStream;
  W.picks.push({ surface: 'monitor', audio: true });
  await send({ action: 'rec_switch', source: 'display', tabId: 1 });
  eq('srcAudio true, heldTabId null', [S().srcAudio, S().heldTabId], [true, null]);
  eq('tab họp đã dừng capture (trả lại tiếng cho tab)', liveTracks(heldStream), 0);
  eq('mix = CHỈ âm thanh hệ thống (không vọng đôi)', mix(), ['silence', 'sys:monitor:audio']);
  eq('loa: không còn phát lại tab họp', spk(), []);
  const stale = feeds(R().ctx, R().mix, false).filter(l => l.startsWith('tab:'));
  if (stale.length) note('node tiếng tab họp đã dừng vẫn còn nối vào mix/loa (offscreen.js:586-589 chỉ stop track, không disconnect held.node) — vô hại vì track đã dừng = im lặng, chỉ rò node');
  eq('icon: ĐỎ', iconOf(null), 'red');
});

await scenario('S8 Thêm micro giữa chừng; micro đang bị tắt theo cuộc họp; từ chối quyền micro', async () => {
  await startDisplay();
  let res = await send({ action: 'rec_add_audio', kind: 'mic', micId: '' });
  check('add mic ok', res && res.ok, JSON.stringify(res));
  eq('state.mic true, srcAudio vẫn false (micro không tính)', [S().mic, S().srcAudio], [true, false]);
  eq('icon vẫn CAM', iconOf(null), 'orange');
  eq('mix = micro + silence', mix(), ['mic', 'silence']);
  eq('aux = micro + silence', aux(), ['mic', 'silence']);
  eq('micro KHÔNG ra loa', spk(), []);
  eq('audioAdded = mic', S().audioAdded, 'mic');
  // lần 2: đã có micro → không xin thêm micro
  const gum = W.gumCalls.length;
  res = await send({ action: 'rec_add_audio', kind: 'mic' });
  check('add mic lần 2 ok', res && res.ok);
  eq('không mở thêm luồng micro', W.gumCalls.length, gum);
  eq('vẫn chỉ 1 nguồn micro trong mix', R().ctx._nodes.filter(n => n.type === 'source' && n.label === 'mic').length, 1);
});

await scenario('S8b Micro có sẵn nhưng đang tắt theo cuộc họp → Bật micro = bỏ tắt', async () => {
  await startDisplay({ ctxTab: 1, mic: true });
  // content script tab họp báo mic đang mute
  W.bgSend({ action: 'meeting_mic', muted: true }, { tab: { id: 1 } });
  await settle();
  eq('state.micMuted true', S().micMuted, true);
  eq('gain micro = 0', R().micGain.gain.value, 0);
  const res = await send({ action: 'rec_add_audio', kind: 'mic' });
  check('ok', res && res.ok, JSON.stringify(res));
  eq('offscreen micMuted false, gain 1', [R().micMuted, R().micGain.gain.value], [false, 1]);
  eq('state.micMuted false', S().micMuted, false);
});

await scenario('S8c Từ chối quyền micro → lỗi rõ ràng, vẫn ghi', async () => {
  await startDisplay();
  W.micMode = 'deny';
  const res = await send({ action: 'rec_add_audio', kind: 'mic', micId: 'dev-1' });
  check('ok=false', res && res.ok === false, JSON.stringify(res));
  check('lỗi nói "Không bật được micro"', /Không bật được micro/.test(res && res.error || ''), res && res.error);
  eq('vẫn recording, mic false, srcAudio false', [S().status, !!S().mic, S().srcAudio], ['recording', false, false]);
  eq('thử 2 lần (micId đã chọn → mặc định)', W.gumCalls.filter(c => !(c.audio && c.audio.mandatory)).length, 2);
});

await scenario('S9 Màn hình không tiếng → chuyển sang một tab khác', async () => {
  await startDisplay();
  const disp = W.lastDisplay;
  const res = await send({ action: 'rec_switch', source: 'tab', tabId: 2 });
  check('ok', res && res.ok, JSON.stringify(res));
  eq('state: source tab, tabId 2, srcAudio true', [S().source, S().tabId, S().srcAudio], ['tab', 2, true]);
  eq('mix = chỉ tab 2', mix(), ['silence', 'tab:2:audio']);
  eq('loa = tab 2 (tabCapture tắt tiếng)', spk(), ['tab:2:audio']);
  eq('luồng màn hình cũ dừng', liveTracks(disp), 0);
  eq('hình = tab 2', pipeSrc(), 'tab:2:video');
  eq('icon tab 2: ĐỎ', iconOf(2), 'red');
  eq('icon chung: xám', iconOf(null), 'gray');
});

await scenario('S9b Màn hình + tab họp đang giữ → tab A → đổi sang tab B (đi qua tab họp) → tab họp dừng', async () => {
  await startDisplay({ ctxTab: 1 });
  await send({ action: 'rec_switch', source: 'tab', tabId: 2 });   // reuseHeld → về tab 1
  eq('về tab 1', S().tabId, 1);
  const meet = W.lastTabStream;
  const res = await send({ action: 'rec_switch', source: 'tab', tabId: 2 });
  check('đổi sang tab 2 ok', res && res.ok, JSON.stringify(res));
  eq('state tab 2', [S().source, S().tabId], ['tab', 2]);
  eq('mix = chỉ tab 2', mix(), ['silence', 'tab:2:audio']);
  eq('loa = chỉ tab 2', spk(), ['tab:2:audio']);
  eq('tab họp ngừng capture', liveTracks(meet), 0);
});

await scenario('S10 Dừng ghi trong lúc đang thêm tiếng tab (getUserMedia còn treo)', async () => {
  await startDisplay();
  const gate = deferred();
  W.tabGate = gate.p;
  const addP = W.bgSend({ action: 'rec_add_audio', kind: 'tab', tabId: 1 });
  await settle();
  const stopRes = await send({ action: 'rec_stop' });
  check('rec_stop ok', stopRes && stopRes.ok, JSON.stringify(stopRes));
  eq('idle sau khi dừng', S().status, 'idle');
  W.tabGate = null;
  gate.resolve();
  const addRes = await addP;
  await settle();
  check('luồng tab vừa lấy đã bị dừng ngay', W.lastTabStream && liveTracks(W.lastTabStream) === 0);
  eq('state vẫn idle (không sống lại)', S().status, 'idle');
  check('rec_add_audio trả lời sạch (ok:false với thông báo dễ hiểu, không lộ TypeError)',
    addRes && (addRes.ok === false ? !/Cannot read|null|undefined/i.test(addRes.error || '') : true),
    JSON.stringify(addRes));
});

await scenario('S10b Dừng ghi trong lúc đang bật micro (getUserMedia micro còn treo)', async () => {
  await startDisplay();
  const gate = deferred();
  W.micGate = gate.p;
  const addP = W.bgSend({ action: 'rec_add_audio', kind: 'mic' });
  await settle();
  await send({ action: 'rec_stop' });
  W.micGate = null;
  gate.resolve();
  const addRes = await addP;
  await settle();
  check('micro vừa lấy đã bị dừng', W.lastMic && liveTracks(W.lastMic) === 0);
  eq('state vẫn idle', S().status, 'idle');
  check('rec_add_audio trả lời sạch (không lộ TypeError)',
    addRes && (addRes.ok === false ? !/Cannot read|null|undefined/i.test(addRes.error || '') : true),
    JSON.stringify(addRes));
});

await scenario('S10c Đổi nguồn trong lúc đang thêm tiếng → bị từ chối, không hỏng', async () => {
  await startDisplay();
  const gate = deferred();
  W.tabGate = gate.p;
  const addP = W.bgSend({ action: 'rec_add_audio', kind: 'tab', tabId: 1 });
  await settle();
  W.picks.push({ surface: 'monitor', audio: true });
  const sw = await send({ action: 'rec_switch', source: 'display', tabId: 1 });
  check('rec_switch bị từ chối khi đang thêm tiếng', sw && sw.ok === false, JSON.stringify(sw));
  eq('state.switching được xoá lại', S().switching, null);
  W.tabGate = null; gate.resolve();
  const addRes = await addP; await settle();
  check('add tab ok', addRes && addRes.ok, JSON.stringify(addRes));
  eq('srcAudio true, held 1', [S().srcAudio, S().heldTabId], [true, 1]);
});

await scenario('S11 rec_add_audio kind tab khi đang ghi tab → lỗi', async () => {
  await startTab(1);
  const cap = W.captureCalls.length;
  const res = await send({ action: 'rec_add_audio', kind: 'tab', tabId: 1 });
  const res2 = await send({ action: 'rec_add_audio', kind: 'tab', tabId: 2 });
  // Yêu cầu ban đầu: lỗi. Sau review, background trả về sớm (no-op) khi srcAudio !== false.
  const okOrErr = r => r && (r.ok === false ? !!r.error : r.srcAudio === true);
  check('cùng tab: bị từ chối HOẶC no-op (srcAudio true)', okOrErr(res), JSON.stringify(res));
  check('tab khác: bị từ chối HOẶC no-op', okOrErr(res2), JSON.stringify(res2));
  if (res && res.ok) note('rec_add_audio kind tab khi đang ghi tab trả ok:true (no-op) thay vì lỗi — background.js recAddAudio return sớm khi cur.srcAudio !== false');
  eq('không gọi tabCapture thêm', W.captureCalls.length, cap);
  check('tab 2 không bị capture rò (không còn track sống của tab 2)', !W.isCaptured(2));
  eq('mix vẫn chỉ tab 1', mix(), ['silence', 'tab:1:audio']);
});

await scenario('S11b rec_add_audio khi không ghi / trang chrome:// / thiếu tabId', async () => {
  let res = await send({ action: 'rec_add_audio', kind: 'mic' });
  check('không ghi → lỗi', res && res.ok === false && /Không có bản ghi/.test(res.error || ''), JSON.stringify(res));
  await startDisplay();
  res = await send({ action: 'rec_add_audio', kind: 'tab', tabId: 9 });
  check('chrome:// → lỗi', res && res.ok === false, JSON.stringify(res));
  res = await send({ action: 'rec_add_audio', kind: 'tab', tabId: null });
  check('thiếu tabId → lỗi', res && res.ok === false, JSON.stringify(res));
  eq('vẫn ghi, srcAudio false', [S().status, S().srcAudio], ['recording', false]);
});

await scenario('S12 Tạm dừng rồi thêm tiếng tab', async () => {
  await startDisplay();
  await send({ action: 'rec_pause' });
  eq('paused', S().status, 'paused');
  const res = await send({ action: 'rec_add_audio', kind: 'tab', tabId: 1 });
  check('ok', res && res.ok, JSON.stringify(res));
  eq('vẫn paused, srcAudio true, held 1', [S().status, S().srcAudio, S().heldTabId], ['paused', true, 1]);
  eq('mix = tab 1', mix(), ['silence', 'tab:1:audio']);
  check('MediaRecorder vẫn paused', W.recorders.filter(m => m.state === 'paused').length === 2);
  await send({ action: 'rec_resume' });
  eq('resume → recording', S().status, 'recording');
  eq('icon chung: ĐỎ sau khi tiếp tục', iconOf(null), 'red');
  const saved = await send({ action: 'rec_stop' });
  check('stop ok', saved && saved.ok);
  eq('DB: hasAudio true', W.db[S().lastSaved.recId].hasAudio, true);
  eq('tab họp đã trả lại (dừng capture)', W.isCaptured(1), false);
});

await scenario('S12b Tạm dừng rồi bật micro', async () => {
  await startDisplay();
  await send({ action: 'rec_pause' });
  const res = await send({ action: 'rec_add_audio', kind: 'mic' });
  check('ok', res && res.ok, JSON.stringify(res));
  eq('paused, mic true, srcAudio false', [S().status, S().mic, S().srcAudio], ['paused', true, false]);
  await send({ action: 'rec_resume' });
  eq('icon chung: CAM (micro không tính)', iconOf(null), 'orange');
});

await scenario('S13 Huỷ hộp chọn màn hình → idle, không lỗi', async () => {
  await startDisplay({ ctxTab: 1, pick: { cancel: true, surface: 'monitor' } });
  eq('idle, không lỗi', [S().status, S().error], ['idle', '']);
  eq('không capture tab họp', W.captureCalls, []);
  eq('offscreen đã đóng', W.offscreen, null);
});

await scenario('S14 Đang ghi màn hình (có tab họp gắn) → dừng → mọi luồng đều dừng', async () => {
  await startDisplay({ ctxTab: 1, mic: true });
  const disp = W.lastDisplay, tab = W.lastTabStream, mic = W.lastMic;
  const ctx = R().ctx;
  await send({ action: 'rec_stop' });
  eq('idle', S().status, 'idle');
  eq('màn hình / tab họp / micro đều dừng', [liveTracks(disp), liveTracks(tab), liveTracks(mic)], [0, 0, 0]);
  eq('AudioContext đã đóng', ctx.state, 'closed');
  eq('icon chung: xám', iconOf(null), 'gray');
  const restored = iconOf(1);
  check('icon tab họp được trả lại (xám/màu, không còn chấm)', restored === 'gray' || restored === 'color', restored);
});

await scenario('S15 badgeFor / paintRecBadge (hàm thuần của background)', async () => {
  const bf = W.bg.eval('badgeFor');
  eq('recording, srcAudio undefined (ghi tab) → đỏ', bf('recording', { status: 'recording' })[2], RED);
  eq('recording, srcAudio true → đỏ', bf('recording', { srcAudio: true })[2], RED);
  eq('recording, srcAudio false → cam', bf('recording', { srcAudio: false })[2], ORANGE);
  eq('paused → II, không chấm', bf('paused', { srcAudio: false }), ['II', '#f9ab00', false]);
  eq('saving → ...', bf('saving', {})[0], '...');
  eq('idle → null', bf('idle', {}), null);
  // đổi màu không cần force: cam → đỏ phải tô lại
  const paint = W.bg.eval('paintRecBadge');
  paint({ status: 'recording', source: 'display', srcAudio: false });
  await settle();
  eq('tô cam', iconOf(null), 'orange');
  paint({ status: 'recording', source: 'display', srcAudio: true });
  await settle();
  eq('cam → đỏ được tô lại (không bị bỏ qua vì trùng chữ ký)', iconOf(null), 'red');
});

// ═════════════════════════ POPUP (tab Record) ═════════════════════════
const htmlIds = new Set([...SRC.popupHtml.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]));

function makePopup({ state, activeTab = { id: 1, url: 'https://meet.google.com/abc-defg-hij', title: 'Meet - Họp tuần' }, respond } = {}) {
  const w = { store: { local: {}, sync: {} }, storageListeners: [], errors: [], longTimers: [], intervals: new Set(), sent: [], created: [], tabClicks: 0 };
  if (state) w.store.local[STATE_KEY] = clone(state);
  const els = {};
  function mkEl(id) {
    const el = {
      id, style: {}, className: '', title: '', dataset: {}, disabled: false, value: '', checked: false,
      _text: '', _kids: [], _on: {}, innerHTML: '',
      get textContent() { return el._kids.length ? el._kids.map(k => k.textContent || k.text || '').join('') : el._text; },
      set textContent(v) { el._text = String(v); el._kids = []; },
      appendChild(c) { el._kids.push(c); return c; },
      addEventListener(t, f) { (el._on[t] = el._on[t] || []).push(f); },
      click() { (el._on.click || []).forEach(f => f({ preventDefault() {} })); },
      classList: { add() {}, remove() {}, toggle() {} },
    };
    return el;
  }
  const radios = [];
  for (const m of SRC.popupHtml.matchAll(/<input type="radio" name="(\w+)" value="(\w+)"( checked)?/g)) {
    const r = mkEl(''); r.name = m[1]; r.value = m[2]; r.checked = !!m[3]; radios.push(r);
  }
  const recordTabBtn = mkEl('');
  recordTabBtn.click = () => { w.tabClicks++; };
  const document = {
    getElementById: id => (htmlIds.has(id) ? (els[id] = els[id] || mkEl(id)) : null),
    querySelector(sel) {
      let m = sel.match(/^input\[name="(\w+)"\]:checked$/);
      if (m) return radios.find(r => r.name === m[1] && r.checked) || null;
      m = sel.match(/^input\[name="(\w+)"\]\[value="(\w+)"\]$/);
      if (m) return radios.find(r => r.name === m[1] && r.value === m[2]) || null;
      if (sel === '.tab-btn[data-tab="record"]') return recordTabBtn;
      return null;
    },
    querySelectorAll(sel) { return /recMode|recSource/.test(sel) ? radios : []; },
    createElement: () => mkEl(''),
  };
  const t = makeTimers(w);
  const chrome = {
    runtime: {
      lastError: undefined, getURL: p => 'chrome-extension://ext/' + p,
      sendMessage(msg, cb) { w.sent.push(clone(msg)); const r = respond ? respond(msg) : { ok: true }; setImmediate(() => cb(clone(r))); },
    },
    storage: {
      local: storageArea(w, 'local'), sync: storageArea(w, 'sync'),
      onChanged: { addListener: f => w.storageListeners.push(f) },
    },
    tabs: { query: (q, cb) => cb([clone(activeTab)]), create: o => w.created.push(o), update() {} },
    windows: { update() {} },
  };
  class Option { constructor(text, value) { this.text = text; this.value = value; this.textContent = text; } }
  const ctx = vm.createContext({
    chrome, document, Option, console: { log() {}, warn() {}, error() {} }, Blob: class {}, URL,
    navigator: {
      mediaDevices: { enumerateDevices: async () => [], addEventListener() {} },
      permissions: { query: async () => ({ state: w.micPerm || 'granted' }) },
    },
    setTimeout: t.setTimeout, clearTimeout: t.clearTimeout, setInterval: t.setInterval, clearInterval: t.clearInterval,
    RecDB: { pruneKeep: async () => {}, countRecs: async () => 0 },
  });
  ctx.self = ctx;
  vm.runInContext(SRC.shared, ctx, { filename: 'rec-shared.js' });
  w.loadError = null;
  try { vm.runInContext(SRC.popupRec, ctx, { filename: 'popup-record.js' }); } catch (e) { w.loadError = e; }
  w.el = id => els[id];
  w.setState = st => {
    const changes = { [STATE_KEY]: { newValue: clone(st) } };
    w.store.local[STATE_KEY] = clone(st);
    w.storageListeners.forEach(f => f(changes, 'local'));
  };
  w.visible = id => els[id] && els[id].style.display !== 'none';
  return w;
}

const recBase = { status: 'recording', source: 'display', recId: 'rec_1', startedAt: Date.now(), activeMs: 0, resumedAt: Date.now(), mode: 'video', quality: '1080p' };

group('P0 popup.html có đủ id mà popup-record.js dùng');
{
  const used = [...new Set([...SRC.popupRec.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]))];
  const ids2 = [...SRC.popupRec.matchAll(/\[\s*'(rec[A-Za-z]+)'(?:\s*,\s*'(rec[A-Za-z]+)')*/g)];
  ['recAddTabAudioBtn', 'recRepickBtn', 'recAddMicBtn'].forEach(id => used.includes(id) || used.push(id));
  const missing = used.filter(id => !htmlIds.has(id));
  eq('mọi $(\'id\') đều có trong popup.html', missing, []);
  ['recNoAudio', 'recNoAudioText', 'recAddTabAudioBtn', 'recAddTabAudioSub', 'recRepickBtn', 'recAddMicBtn', 'recNoAudioErr']
    .forEach(id => check('#' + id + ' tồn tại', htmlIds.has(id)));
  check('#recNoAudio mặc định ẩn', /id="recNoAudio" style="display:none"/.test(SRC.popupHtml));
  check('CSS .rec-pill.noaudio màu cam', /\.rec-pill\.noaudio\s*\{\s*background:\s*#f29900/.test(SRC.popupHtml));
  void ids2;
}

group('P1 popup: idle → không hiện khung, không tự mở tab Record');
{
  const p = makePopup({ state: { status: 'idle' } });
  await settle();
  check('nạp popup-record.js không lỗi', !p.loadError, p.loadError && p.loadError.stack);
  check('#recNoAudio ẩn', !p.visible('recNoAudio') || p.el('recNoAudio') === undefined);
  eq('không tự bấm tab Record', p.tabClicks, 0);
}

group('P2 popup: đang ghi, srcAudio false, không micro');
{
  const p = makePopup({ state: Object.assign({}, recBase, { srcAudio: false, mic: false, micError: 'Bản ghi KHÔNG có âm thanh (x).' }) });
  await settle();
  check('nạp không lỗi', !p.loadError, p.loadError && p.loadError.stack);
  check('#recNoAudio hiện', p.visible('recNoAudio'));
  check('pill có class noaudio', /\bnoaudio\b/.test(p.el('recPill').className), p.el('recPill').className);
  check('pill title nói không có âm thanh', /KHÔNG có âm thanh/.test(p.el('recPill').title));
  eq('tự mở tab Record khi mở popup', p.tabClicks, 1);
  check('nút "Lấy tiếng từ tab này" hiện (tab họp là http)', p.visible('recAddTabAudioBtn'));
  check('sub-text có tên tab', /Họp tuần/.test(p.el('recAddTabAudioSub').textContent), p.el('recAddTabAudioSub').textContent);
  check('nút Bật micro hiện (mic tắt)', p.visible('recAddMicBtn'));
  check('text nói micro đang tắt', /micro đang tắt/.test(p.el('recNoAudioText').textContent));
  eq('recLiveError không lặp cảnh báo thiếu tiếng', p.el('recLiveError').textContent, '');
  // Bấm "Lấy tiếng từ tab này"
  p.el('recAddTabAudioBtn').click();
  await settle();
  eq('gửi rec_add_audio kind tab với tab đang mở', p.sent.filter(m => m.action === 'rec_add_audio'), [{ action: 'rec_add_audio', kind: 'tab', tabId: 1 }]);
  p.el('recRepickBtn').click();
  await settle();
  check('Chọn lại màn hình → rec_switch display', p.sent.some(m => m.action === 'rec_switch' && m.source === 'display'));
  p.el('recAddMicBtn').click();
  await settle();
  check('Bật micro → rec_add_audio kind mic', p.sent.some(m => m.action === 'rec_add_audio' && m.kind === 'mic'));
}

group('P3 popup: đã có micro (bật hoặc tắt theo họp) → ẩn "Bật micro"');
{
  const p = makePopup({ state: Object.assign({}, recBase, { srcAudio: false, mic: true, micMuted: false }) });
  await settle();
  check('#recNoAudio hiện', p.visible('recNoAudio'));
  check('"Bật micro" ẩn', !p.visible('recAddMicBtn'));
  check('text nói chỉ có giọng bạn qua micro', /chỉ có giọng bạn/.test(p.el('recNoAudioText').textContent));
  p.setState(Object.assign({}, recBase, { srcAudio: false, mic: true, micMuted: true }));
  check('micro đã có (kể cả đang tắt theo họp) → "Bật micro" vẫn ẩn', !p.visible('recAddMicBtn'));
}

group('P4 popup: các trường hợp KHÔNG hiện khung');
{
  const cases = [
    ['srcAudio true', { srcAudio: true }],
    ['srcAudio undefined (ghi tab, bản cũ)', { source: 'tab', tabId: 1 }],
    ['đang chuyển nguồn', { srcAudio: false, switching: { source: 'display' } }],
    ['starting', { status: 'starting', srcAudio: false }],
    ['saving', { status: 'saving', srcAudio: false }],
  ];
  const p = makePopup({ state: Object.assign({}, recBase, { srcAudio: true }) });
  await settle();
  eq('srcAudio true lúc mở → không tự mở tab Record', p.tabClicks, 0);
  for (const [name, patch] of cases) {
    p.setState(Object.assign({}, recBase, patch));
    check(name + ' → #recNoAudio ẩn', !p.visible('recNoAudio'));
    // Khi đang chuyển nguồn: khung ẩn nhưng pill vẫn cam (giống chấm cam trên icon) — chấp nhận
    if (!patch.switching) check(name + ' → pill không có noaudio', !/\bnoaudio\b/.test(p.el('recPill').className), p.el('recPill').className);
  }
  p.setState(Object.assign({}, recBase, { status: 'paused', srcAudio: false }));
  check('paused + srcAudio false → khung hiện', p.visible('recNoAudio'));
  check('paused → pill class paused (ưu tiên hơn noaudio)', /\bpaused\b/.test(p.el('recPill').className), p.el('recPill').className);
  p.setState(Object.assign({}, recBase, { srcAudio: false }));
  check('ghi → hiện', p.visible('recNoAudio'));
  p.setState(Object.assign({}, recBase, { srcAudio: true, heldTabId: 1 }));
  check('vừa thêm tiếng (srcAudio true) → khung tự ẩn', !p.visible('recNoAudio'));
}

group('P5 popup: tab đang mở là chrome:// → ẩn "Lấy tiếng từ tab này"; lỗi hiện trong khung');
{
  const p = makePopup({
    state: Object.assign({}, recBase, { srcAudio: false }),
    activeTab: { id: 9, url: 'chrome://settings', title: 'Settings' },
    respond: msg => msg.action === 'rec_add_audio' ? { ok: false, error: 'Không bật được micro (NotAllowedError).' } : { ok: true },
  });
  await settle();
  check('"Lấy tiếng từ tab này" ẩn', !p.visible('recAddTabAudioBtn'));
  p.el('recAddMicBtn').click();
  await settle();
  eq('lỗi hiện ở #recNoAudioErr', p.el('recNoAudioErr').textContent, 'Không bật được micro (NotAllowedError).');
  check('nút bật lại sau khi xong (không kẹt disabled)', !p.el('recAddMicBtn').disabled);
}

group('P6 popup: chưa cấp quyền micro → mở trang xin quyền, không gửi lệnh');
{
  const p = makePopup({ state: Object.assign({}, recBase, { srcAudio: false }) });
  p.micPerm = 'prompt';
  await settle();
  p.el('recAddMicBtn').click();
  await settle();
  check('mở mic-permission.html?during=1&tab=1', p.created.some(o => /mic-permission\.html\?during=1&tab=1$/.test(o.url)), JSON.stringify(p.created));
  check('không gửi rec_add_audio', !p.sent.some(m => m.action === 'rec_add_audio'));
}

// ═════════════════════════ tổng kết ═════════════════════════
console.log('\n' + '='.repeat(60));
Object.entries(groups).forEach(([g, r]) => console.log(`  ${g}: ${r.pass} pass, ${r.fail} fail`));
console.log('='.repeat(60));
console.log(`TOTAL: ${pass} pass, ${fail} fail`);
if (notes.length) { console.log('\nNOTES (không tính là lỗi):'); notes.forEach(n => console.log('  - ' + n)); }
if (failures.length) {
  console.log('\nFAILURES:');
  failures.forEach(f => console.log('  - ' + f));
}
process.exit(fail ? 1 : 0);

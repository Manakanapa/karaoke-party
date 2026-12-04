// Karaoke Party server: Express + Socket.IO + the queue state machine.
'use strict';

const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');
const youtube = require('./lib/youtube');
const checks = require('./lib/checks');
const store = require('./lib/store');

// ---------------------------------------------------------------------------
// Settings (.env)
// ---------------------------------------------------------------------------
try {
  process.loadEnvFile(path.join(__dirname, '.env'));
} catch (err) {
  if (err.code !== 'ENOENT') console.warn(`Couldn't read .env: ${err.message}`);
}

/** Read an env var, dropping any trailing "# comment" left by the .env parser. */
function env(name) {
  const raw = process.env[name];
  if (raw == null) return '';
  return String(raw).replace(/(^|\s+)#.*$/, '').trim();
}

const PORT = parseInt(env('PORT'), 10) || 3000;
const MAX_PER_GUEST = 2;
const HOLD_MIN = 10;
const HOLD_MAX = 600;
const MESSAGE_MS = 6000;
const PIN_MAX_FAILS = 5;
const PIN_LOCK_MS = 60_000;
const TEST_TIMEOUT_MS = 15_000;          // TV gives up on a test after this
const TEST_SERVER_TIMEOUT_MS = 25_000;   // server gives up if the TV never answers
const TEST_QUIET_BEFORE_PLAY_MS = 15_000; // no new tests in the last 15 s of holding
const REFERRER_POLICY = 'strict-origin-when-cross-origin'; // YouTube needs a Referer (Error 153)

let ADMIN_PIN = env('ADMIN_PIN');
let pinIsTemporary = false;
if (!ADMIN_PIN || ADMIN_PIN === 'change-me') {
  ADMIN_PIN = String(crypto.randomInt(1000, 10000));
  pinIsTemporary = true;
} else if (!/^\d{4,8}$/.test(ADMIN_PIN)) {
  console.warn('⚠️  ADMIN_PIN should be 4–8 digits. Using it anyway.');
}

function clampHold(n, fallback = 120) {
  n = Math.round(Number(n));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(HOLD_MAX, Math.max(HOLD_MIN, n));
}

// ---------------------------------------------------------------------------
// Networking: work out the guest URL
// ---------------------------------------------------------------------------
function findLanAddress() {
  const virtual = /vethernet|virtualbox|vmware|hyper-v|wsl|docker|loopback|tailscale|zerotier|vpn|bluetooth|pseudo/i;
  const candidates = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.')) continue;
      let score = 0;
      if (!virtual.test(name)) score += 10;
      if (a.address.startsWith('192.168.')) score += 3;
      else if (a.address.startsWith('10.')) score += 2;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) score += 1;
      candidates.push({ address: a.address, score });
    }
  }
  candidates.sort((x, y) => y.score - x.score);
  return candidates[0]?.address || 'localhost';
}

const LAN_IP = findLanAddress();
const GUEST_URL = (env('PUBLIC_URL') || `http://${LAN_IP}:${PORT}`).replace(/\/+$/, '');

/**
 * SUGGESTED_CHANNELS: comma-separated, each "Label|https://link" or just a link.
 * Only http(s) links are kept; without a label we use the @handle or the host.
 */
function parseChannels(raw) {
  const out = [];
  for (const part of raw.split(',')) {
    const item = part.trim();
    if (!item) continue;
    const bar = item.lastIndexOf('|');
    let label = bar >= 0 ? item.slice(0, bar).trim() : '';
    const link = (bar >= 0 ? item.slice(bar + 1) : item).trim();
    let url;
    try { url = new URL(link); } catch { url = null; }
    if (!url || !/^https?:$/.test(url.protocol)) {
      console.warn(`SUGGESTED_CHANNELS: skipping "${item}" (not an http(s) link)`);
      continue;
    }
    if (!label) label = url.pathname.match(/\/(@[^/]+)/)?.[1] || url.hostname.replace(/^www\./, '');
    out.push({ label: label.slice(0, 40), url: url.href });
  }
  return out;
}
const SUGGESTED_CHANNELS = parseChannels(env('SUGGESTED_CHANNELS'));

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  phase: 'waiting',
  current: null,
  queue: [],
  history: [],
  holdSeconds: clampHold(env('HOLD_SECONDS') || 120),
  testMode: false,
  holdingEndsAt: null,
  pausedRemainingMs: null,
  pausedFrom: null,
  message: null,
  messageAt: null,
  removed: [],       // songs the playback test removed tonight, with reasons
  setupError: null,  // epoch ms of the last Error 153 (our Referer setup is broken)
};

let holdTimer = null;
let messageTimer = null;
const displaySockets = new Set();

function restoreState() {
  const saved = store.load();
  if (!saved) return;
  const isEntry = (e) => e && typeof e.id === 'string' && youtube.ID_RE.test(e.videoId || '');
  state.queue = Array.isArray(saved.queue) ? saved.queue.filter(isEntry) : [];
  state.history = Array.isArray(saved.history) ? saved.history.filter(isEntry) : [];
  state.removed = Array.isArray(saved.removed) ? saved.removed.filter(isEntry) : [];
  // Anything not confirmed OK gets tested again on the TV PC.
  for (const e of state.queue) {
    if (e.check !== 'ok' && e.check !== 'unchecked') {
      e.check = 'pending';
      e.checkCode = null;
      e.checkReason = null;
    }
  }
  if (saved.holdSeconds != null) state.holdSeconds = clampHold(saved.holdSeconds, state.holdSeconds);
  state.testMode = !!saved.testMode;
  if (isEntry(saved.current)) state.queue.unshift(saved.current);

  // Never auto-start after a restart: if there's anything queued, wait paused.
  if (state.queue.length) {
    state.phase = 'paused';
    state.pausedFrom = 'holding';
    state.pausedRemainingMs = state.holdSeconds * 1000;
  }
}

/** The state as clients see it: no clientIds, optional per-socket `mine` flag. */
function publicState(clientId) {
  const clean = (e) => {
    if (!e) return null;
    const { clientId: owner, ...rest } = e;
    if (clientId !== undefined) rest.mine = !!clientId && owner === clientId;
    return rest;
  };
  return {
    phase: state.phase,
    current: clean(state.current),
    queue: state.queue.map(clean),
    history: state.history.map(clean),
    removed: state.removed.map(clean),
    setupError: state.setupError,
    testing: testing ? testing.entryId : null,
    holdSeconds: state.holdSeconds,
    testMode: state.testMode,
    holdingEndsAt: state.holdingEndsAt,
    pausedRemainingMs: state.pausedRemainingMs,
    pausedFrom: state.pausedFrom,
    message: state.message,
    messageAt: state.messageAt,
    displayConnected: displaySockets.size > 0,
    maxPerGuest: MAX_PER_GUEST,
    serverTime: Date.now(),
  };
}

function persist() {
  store.save({
    phase: state.phase,
    current: state.current,
    queue: state.queue,
    history: state.history,
    removed: state.removed,
    holdSeconds: state.holdSeconds,
    testMode: state.testMode,
  });
}

/** Broadcast the state to every socket and save it. Call after every change. */
function changed() {
  for (const socket of io.of('/').sockets.values()) {
    socket.emit('state', publicState(socket.data.clientId || null));
  }
  persist();
}

function setMessage(text) {
  state.message = text;
  state.messageAt = Date.now();
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => {
    state.message = null;
    state.messageAt = null;
    changed();
  }, MESSAGE_MS);
}

function clearHoldTimer() {
  clearTimeout(holdTimer);
  holdTimer = null;
}

function armHoldTimer() {
  clearHoldTimer();
  holdTimer = setTimeout(startPlaying, Math.max(0, state.holdingEndsAt - Date.now()));
}

function goWaiting() {
  clearHoldTimer();
  state.phase = 'waiting';
  state.holdingEndsAt = null;
  state.pausedFrom = null;
  state.pausedRemainingMs = null;
}

/** Start (or restart) the holding countdown for queue[0]. */
function startHolding(ms = state.holdSeconds * 1000) {
  if (!state.queue.length) return goWaiting();
  state.phase = 'holding';
  state.pausedFrom = null;
  state.pausedRemainingMs = null;
  state.holdingEndsAt = Date.now() + ms;
  armHoldTimer();
  setImmediate(pumpTests);
}

/** Countdown done: move queue[0] to current and play it. */
function startPlaying() {
  clearHoldTimer();
  if (!state.queue.length) {
    goWaiting();
    return changed();
  }
  state.current = state.queue.shift();
  state.phase = 'playing';
  state.holdingEndsAt = null;
  state.pausedFrom = null;
  state.pausedRemainingMs = null;
  console.log(`▶  Now playing: ${state.current.name} — ${state.current.title}`);
  pumpTests();
  changed();
}

/** Move the current song to history and go to holding/waiting. Respects pause. */
function finishCurrent(flags = {}) {
  if (!state.current) return;
  state.history.push({ ...state.current, ...flags, playedAt: Date.now() });
  state.current = null;
  if (state.phase === 'paused') {
    if (state.queue.length) {
      state.pausedFrom = 'holding';
      state.pausedRemainingMs = state.holdSeconds * 1000;
    } else {
      goWaiting();
    }
  } else {
    startHolding();
  }
}

/** Fix up the phase after the queue was edited (add/remove/move/clear). */
function queueChanged() {
  if (state.queue.length === 0) {
    if (state.phase === 'holding') goWaiting();
    else if (state.phase === 'paused' && state.pausedFrom === 'holding') goWaiting();
  } else if (state.phase === 'waiting') {
    startHolding();
  }
}

// ---------------------------------------------------------------------------
// Admin actions
// ---------------------------------------------------------------------------
const effectivePhase = () => (state.phase === 'paused' ? state.pausedFrom : state.phase);

const admin = {
  skip() {
    const phase = effectivePhase();
    if (phase === 'playing' && state.current) {
      console.log(`⏭  Skipped: ${state.current.name} — ${state.current.title}`);
      if (state.phase !== 'paused') io.emit('display:command', { action: 'stop' });
      finishCurrent({ skipped: true });
    } else if (phase === 'holding' && state.queue.length) {
      const dropped = state.queue.shift();
      console.log(`⏭  Dropped up-next: ${dropped.name} — ${dropped.title}`);
      state.history.push({ ...dropped, skipped: true, playedAt: Date.now() });
      if (state.phase === 'paused') {
        if (state.queue.length) state.pausedRemainingMs = state.holdSeconds * 1000;
        else goWaiting();
      } else {
        startHolding();
      }
    }
  },
  startNow() {
    if (effectivePhase() === 'holding') startPlaying();
  },
  addTime({ seconds } = {}) {
    const s = Math.round(Number(seconds));
    if (!Number.isFinite(s) || s === 0 || Math.abs(s) > 600) return;
    if (state.phase === 'holding') {
      state.holdingEndsAt = Math.max(Date.now() + 1000, state.holdingEndsAt + s * 1000);
      armHoldTimer();
    } else if (state.phase === 'paused' && state.pausedFrom === 'holding') {
      state.pausedRemainingMs = Math.max(1000, state.pausedRemainingMs + s * 1000);
    }
  },
  pause() {
    if (state.phase === 'holding') {
      clearHoldTimer();
      state.pausedRemainingMs = Math.max(1000, state.holdingEndsAt - Date.now());
      state.holdingEndsAt = null;
      state.pausedFrom = 'holding';
      state.phase = 'paused';
    } else if (state.phase === 'playing') {
      state.pausedFrom = 'playing';
      state.phase = 'paused';
      io.emit('display:command', { action: 'pause' });
    }
  },
  resume() {
    if (state.phase !== 'paused') return;
    if (state.pausedFrom === 'holding') {
      startHolding(state.pausedRemainingMs ?? state.holdSeconds * 1000);
    } else if (state.pausedFrom === 'playing' && state.current) {
      state.phase = 'playing';
      state.pausedFrom = null;
      io.emit('display:command', { action: 'play' });
    } else {
      goWaiting();
      queueChanged();
    }
  },
  remove({ id } = {}) {
    const i = state.queue.findIndex((e) => e.id === id);
    if (i === -1) return;
    state.queue.splice(i, 1);
    queueChanged();
  },
  move({ id, toIndex } = {}) {
    const i = state.queue.findIndex((e) => e.id === id);
    const to = Math.round(Number(toIndex));
    if (i === -1 || !Number.isFinite(to)) return;
    const [entry] = state.queue.splice(i, 1);
    state.queue.splice(Math.min(Math.max(0, to), state.queue.length), 0, entry);
  },
  setHoldSeconds({ seconds } = {}) {
    state.holdSeconds = clampHold(seconds, state.holdSeconds);
  },
  setTestMode({ on } = {}) {
    state.testMode = !!on;
    console.log(`🧪 Test mode ${state.testMode ? 'ON — no song limits, duplicates allowed' : 'OFF — normal party rules'}`);
  },
  clearQueue() {
    state.queue = [];
    queueChanged();
  },
  clearSetupError() {
    state.setupError = null;
  },
};

// ---------------------------------------------------------------------------
// Playback test on the TV PC (plan 7.3–7.4)
// ---------------------------------------------------------------------------
let testing = null;                 // { entryId, videoId, socketId, timer }
const testAttempts = new Map();     // entryId -> attempts so far
const retryAt = new Map();          // entryId -> epoch ms before which it mustn't be retried
const resultCache = new Map();      // videoId -> classification (only "ok" and "remove")
let pumpTimer = null;

function testSocket() {
  let last = null;
  for (const s of displaySockets) last = s; // most recently connected TV
  return last;
}

/** Start the next test if nothing's running. Safe to call any time. */
function pumpTests() {
  clearTimeout(pumpTimer);
  pumpTimer = null;
  if (testing && !state.queue.some((e) => e.id === testing.entryId)) {
    // The song under test was removed/skipped/started: don't wait for its result.
    clearTimeout(testing.timer);
    testing = null;
  }
  if (testing) return;
  const sock = testSocket();
  if (!sock) return; // songs stay pending until a TV connects

  const now = Date.now();
  if (state.phase === 'holding' && state.holdingEndsAt - now < TEST_QUIET_BEFORE_PLAY_MS) return; // startPlaying() pumps

  const pending = state.queue.filter((e) => e.check === 'pending');
  const ready = pending.filter((e) => !(retryAt.get(e.id) > now));
  if (!ready.length) {
    if (pending.length) {
      const soonest = Math.min(...pending.map((e) => retryAt.get(e.id) || now));
      pumpTimer = setTimeout(pumpTests, Math.max(50, soonest - now));
    }
    return;
  }

  // Up-next song first if we're counting down to it, otherwise oldest first.
  const upNext = state.queue[0];
  const holdingish = state.phase === 'holding' || (state.phase === 'paused' && state.pausedFrom === 'holding');
  const entry = holdingish && ready.includes(upNext) ? upNext : ready.reduce((a, b) => (b.addedAt < a.addedAt ? b : a));

  testing = {
    entryId: entry.id,
    videoId: entry.videoId,
    socketId: sock.id,
    timer: setTimeout(() => {
      // The TV never answered at all: treat it like a timeout.
      if (testing?.entryId === entry.id) onTestResult({ entryId: entry.id, videoId: entry.videoId, result: 'timeout', code: 'timeout' });
    }, TEST_SERVER_TIMEOUT_MS),
  };
  sock.emit('display:test', { entryId: entry.id, videoId: entry.videoId, timeoutMs: TEST_TIMEOUT_MS });
  changed();
}

function findEntry(id) {
  if (state.current?.id === id) return state.current;
  return state.queue.find((e) => e.id === id) || null;
}

function searchUrl(title) {
  const words = checks.searchTitle(title);
  return 'https://www.youtube.com/results?search_query=' + encodeURIComponent(`${words ? words + ' ' : ''}karaoke`);
}

function logCheck(entry, result, code, verdict) {
  const what = result === 'ok' ? 'PLAYING' : result === 'timeout' ? 'timeout' : `error ${code}`;
  const oembed = entry.oembedStatus ?? 'failed';
  console.log(`[check] ${entry.name} · "${entry.title}" · ${entry.videoId} → ${what} (oEmbed ${oembed}) → ${verdict}`);
}

/** Apply a classification to one queued entry: mark it, or remove it and tell the guest. */
function applyCheck(entry, cls, code) {
  if (cls.action === 'ok') {
    entry.check = 'ok';
    entry.checkCode = null;
    entry.checkReason = cls.reason;
    const position = state.queue.indexOf(entry) + 1;
    sendNotice(entry.clientId, {
      kind: 'ok', entryId: entry.id, title: entry.title, reason: cls.reason, position,
      message: position ? `Tested and ready! You're #${position} in line.` : 'Tested and ready!',
    });
    return;
  }

  if (cls.action === 'remove' && entry !== state.current) {
    const i = state.queue.indexOf(entry);
    if (i === -1) return;
    const wasUpNext = i === 0;
    state.queue.splice(i, 1);
    state.removed.push({ ...entry, check: 'removed', checkCode: code ?? null, checkReason: cls.reason, removedAt: Date.now() });
    sendNotice(entry.clientId, {
      kind: 'removed', entryId: entry.id, title: entry.title, reason: cls.reason,
      headline: cls.headline, detail: cls.detail, searchUrl: cls.showSearch ? searchUrl(entry.title) : null,
    });
    // If it was the song being counted down to, move on to the next one.
    if (wasUpNext && state.phase === 'holding') startHolding();
    else if (wasUpNext && state.phase === 'paused' && state.pausedFrom === 'holding') state.pausedRemainingMs = state.holdSeconds * 1000;
    queueChanged();
    return;
  }

  // Kept but not verified (or it's already playing: the TV's own error handling takes over).
  entry.check = 'unchecked';
  entry.checkCode = code ?? null;
  entry.checkReason = cls.reason;
  sendNotice(entry.clientId, {
    kind: 'warning', entryId: entry.id, title: entry.title, reason: cls.reason,
    message: cls.warning || checks.COULDNT_TEST,
  });
}

function onTestResult({ entryId, videoId, result, code } = {}) {
  if (!testing || testing.entryId !== entryId) return; // late result from an old test
  clearTimeout(testing.timer);
  testing = null;
  if (!['ok', 'error', 'timeout'].includes(result)) result = 'error';

  const entry = findEntry(entryId);
  if (!entry || entry.check !== 'pending') {
    pumpTests();
    return changed();
  }

  let cls = checks.classify(result, code, entry.oembedStatus ?? null);
  if (cls.setupError) {
    state.setupError = Date.now();
    console.error('⚠️  YouTube Error 153: the Referer header is missing. Check Referrer-Policy (plan 7.0).');
  }

  if (cls.action === 'retry') {
    const attempts = (testAttempts.get(entryId) || 0) + 1;
    testAttempts.set(entryId, attempts);
    if (attempts < 2) {
      logCheck(entry, result, code, `RETRY in ${cls.retryDelayMs / 1000} s: ${cls.reason.charAt(0).toLowerCase() + cls.reason.slice(1)}`);
      retryAt.set(entryId, Date.now() + cls.retryDelayMs);
      pumpTests();
      return changed();
    }
    cls = { ...cls, action: 'unchecked' };
  }
  testAttempts.delete(entryId);
  retryAt.delete(entryId);

  const verdict = cls.action === 'ok' ? 'OK' : cls.action === 'remove' ? 'REMOVED' : 'KEPT (unchecked)';
  const lc = (s) => s.charAt(0).toLowerCase() + s.slice(1);
  logCheck(entry, result, code, cls.action === 'ok' ? verdict : `${verdict}: ${lc(cls.reason)}`);

  if (cls.action === 'ok' || cls.action === 'remove') resultCache.set(entry.videoId, cls);

  // The same video may be queued more than once (test mode): settle them all.
  const same = state.queue.filter((e) => e.videoId === entry.videoId && e.check === 'pending' && e !== entry);
  for (const e of [entry, ...same]) applyCheck(e, cls, code);

  pumpTests();
  changed();
}

// ---------------------------------------------------------------------------
// Guest notices (plan 7.4). "removed" notices are kept until the guest
// dismisses them, so a phone that was locked still sees them later.
// ---------------------------------------------------------------------------
const pendingNotices = new Map(); // clientId -> [notice]

function sendNotice(clientId, notice) {
  if (!clientId) return;
  notice = { ...notice, at: Date.now() };
  if (notice.kind === 'removed') {
    const list = pendingNotices.get(clientId) || [];
    list.push(notice);
    pendingNotices.set(clientId, list.slice(-10));
  }
  for (const s of io.of('/').sockets.values()) {
    if (s.data.clientId === clientId) s.emit('guest:notice', notice);
  }
}

// ---------------------------------------------------------------------------
// PIN checks with per-IP lockout
// ---------------------------------------------------------------------------
const pinFails = new Map(); // ip -> { count, lockedUntil }

function pinMatches(pin) {
  const a = crypto.createHash('sha256').update(String(pin ?? '')).digest();
  const b = crypto.createHash('sha256').update(ADMIN_PIN).digest();
  return crypto.timingSafeEqual(a, b);
}

function checkPin(ip, pin) {
  const now = Date.now();
  const rec = pinFails.get(ip) || { count: 0, lockedUntil: 0 };
  if (rec.lockedUntil > now) {
    return { ok: false, locked: true, retryIn: Math.ceil((rec.lockedUntil - now) / 1000) };
  }
  if (pinMatches(pin)) {
    pinFails.delete(ip);
    return { ok: true };
  }
  rec.count += 1;
  if (rec.count >= PIN_MAX_FAILS) {
    rec.count = 0;
    rec.lockedUntil = now + PIN_LOCK_MS;
    pinFails.set(ip, rec);
    console.warn(`🔒 Too many wrong admin PINs from ${ip}. Locked for 60 s.`);
    return { ok: false, locked: true, retryIn: PIN_LOCK_MS / 1000 };
  }
  pinFails.set(ip, rec);
  return { ok: false, triesLeft: PIN_MAX_FAILS - rec.count };
}

// ---------------------------------------------------------------------------
// Song validation
// ---------------------------------------------------------------------------
function cleanName(name) {
  return String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
}

function limitError(videoId, clientId) {
  if (state.testMode) return null;
  if (state.current?.videoId === videoId || state.queue.some((e) => e.videoId === videoId)) {
    return 'That song is already in the queue!';
  }
  if (clientId && state.queue.filter((e) => e.clientId === clientId).length >= MAX_PER_GUEST) {
    return `You've got ${MAX_PER_GUEST} songs queued already. Wait until one's been sung.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.disable('x-powered-by');
// YouTube refuses embeds without a Referer ("Error 153"). Set this on every page
// and don't add middleware (e.g. helmet) that overrides it with no-referrer.
app.use((req, res, next) => {
  res.setHeader('Referrer-Policy', REFERRER_POLICY);
  next();
});
app.use(express.json({ limit: '10kb' }));

const page = (file) => (req, res) => res.sendFile(path.join(__dirname, 'public', file));
app.get('/', page('index.html'));
app.get('/display', page('display.html'));
app.get('/admin', page('admin.html'));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

app.get('/api/state', (req, res) => res.json(publicState()));
app.get('/api/info', (req, res) => res.json({ guestUrl: GUEST_URL, channels: SUGGESTED_CHANNELS }));

let qrCache = null;
app.get('/api/qr.png', async (req, res) => {
  try {
    qrCache ||= await QRCode.toBuffer(GUEST_URL, { width: 600, margin: 1, errorCorrectionLevel: 'M' });
    res.type('png').set('Cache-Control', 'public, max-age=3600').send(qrCache);
  } catch (err) {
    res.status(500).send('QR error');
  }
});

app.get('/api/lookup', async (req, res) => {
  const videoId = youtube.extractVideoId(String(req.query.url || ''));
  if (!videoId) return res.status(400).json({ error: youtube.MESSAGES.notLink });
  const r = await youtube.lookup(videoId);
  if (!r.ok) return res.status(r.status).json({ error: r.error });
  const { ok, ...details } = r;
  res.json(details);
});

app.post('/api/songs', async (req, res) => {
  const { url, clientId: rawClientId } = req.body || {};
  const name = cleanName(req.body?.name);
  const clientId = typeof rawClientId === 'string' ? rawClientId.slice(0, 64) : '';

  if (!name) return res.status(400).json({ error: 'Please enter your name.' });
  if (name.length > 30) return res.status(400).json({ error: 'Name must be 30 characters or fewer.' });
  const videoId = youtube.extractVideoId(String(url || ''));
  if (!videoId) return res.status(400).json({ error: youtube.MESSAGES.notLink });

  // Already removed by the playback test earlier tonight? Say why straight away.
  const known = resultCache.get(videoId);
  if (known?.action === 'remove') {
    const prev = state.removed.findLast((e) => e.videoId === videoId);
    return res.status(400).json({
      error: `${known.headline} ${known.detail}`.trim(),
      searchUrl: known.showSearch ? searchUrl(prev?.title) : null,
    });
  }

  let err = limitError(videoId, clientId);
  if (err) return res.status(400).json({ error: err });

  const info = await youtube.lookup(videoId);
  if (!info.ok) return res.status(400).json({ error: info.error });

  // Re-check after the await in case something changed meanwhile.
  err = limitError(videoId, clientId);
  if (err) return res.status(400).json({ error: err });

  const entry = {
    id: crypto.randomUUID(),
    name,
    videoId,
    title: info.title,
    author: info.author || '',
    thumbnail: info.thumbnail,
    clientId,
    addedAt: Date.now(),
    oembedStatus: info.oembedStatus ?? null,
    check: 'pending',
    checkCode: null,
    checkReason: null,
  };
  if (resultCache.get(videoId)?.action === 'ok') {
    entry.check = 'ok';
    entry.checkReason = 'Tested OK (earlier tonight)';
  }
  state.queue.push(entry);
  console.log(`➕ ${name} added "${entry.title}"${entry.check === 'ok' ? ' (already tested OK)' : ''}`);
  queueChanged();
  pumpTests();
  changed();

  const { clientId: _omit, ...publicEntry } = entry;
  res.status(201).json({ ...publicEntry, position: state.queue.indexOf(entry) + 1 });
});

app.delete('/api/songs/:id', (req, res) => {
  const clientId = req.body?.clientId;
  const i = state.queue.findIndex((e) => e.id === req.params.id);
  if (i === -1) return res.status(404).json({ error: "That song isn't in the queue any more." });
  if (!clientId || state.queue[i].clientId !== clientId) {
    return res.status(403).json({ error: 'You can only remove your own songs.' });
  }
  const [removed] = state.queue.splice(i, 1);
  console.log(`➖ ${removed.name} removed "${removed.title}"`);
  queueChanged();
  changed();
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Sockets
// ---------------------------------------------------------------------------
io.on('connection', (socket) => {
  const auth = socket.handshake.auth || {};
  socket.data.clientId = typeof auth.clientId === 'string' ? auth.clientId.slice(0, 64) : null;
  socket.data.isAdmin = false;
  const ip = socket.handshake.address;

  socket.emit('state', publicState(socket.data.clientId));

  socket.on('guest:hello', ({ clientId } = {}) => {
    if (typeof clientId !== 'string' || !clientId) return;
    socket.data.clientId = clientId.slice(0, 64);
    socket.emit('state', publicState(socket.data.clientId));
    for (const n of pendingNotices.get(socket.data.clientId) || []) socket.emit('guest:notice', n);
  });

  socket.on('guest:dismiss', ({ entryId } = {}) => {
    const list = pendingNotices.get(socket.data.clientId);
    if (list) pendingNotices.set(socket.data.clientId, list.filter((n) => n.entryId !== entryId));
  });

  socket.on('display:hello', () => {
    if (socket.data.isDisplay) return;
    socket.data.isDisplay = true;
    displaySockets.add(socket);
    console.log('📺 TV display connected');
    pumpTests(); // work through any backlog
    changed();
  });

  socket.on('display:testResult', (payload = {}) => {
    if (!socket.data.isDisplay || testing?.socketId !== socket.id) return;
    onTestResult(payload);
  });

  socket.on('display:ended', ({ entryId } = {}) => {
    if (!state.current || entryId !== state.current.id || state.phase !== 'playing') return;
    console.log(`✔  Finished: ${state.current.name} — ${state.current.title}`);
    finishCurrent();
    changed();
  });

  socket.on('display:error', ({ entryId, code, playerState, time, loaded } = {}) => {
    if (!state.current || entryId !== state.current.id || state.phase !== 'playing') return;
    const entry = state.current;
    const cls = checks.classify(code === 'timeout' ? 'timeout' : 'error', code, entry.oembedStatus ?? null);
    if (cls.setupError) {
      state.setupError = Date.now();
      console.error('⚠️  YouTube Error 153 on the TV: the Referer header is missing. Check Referrer-Policy (plan 7.0).');
    }
    if (cls.action === 'remove') resultCache.set(entry.videoId, cls);
    const diag = code === 'timeout'
      ? ` [player state ${Number(playerState)}, at ${Number(time) || 0}s, loaded ${Math.round((Number(loaded) || 0) * 100)}%]`
      : '';
    console.warn(`✖  Couldn't play "${entry.title}" (${code === 'timeout' ? 'it never started' : `YouTube error ${code}`}): ${cls.reason}${diag}`);
    setMessage(`Skipped ${entry.title}: ${cls.short}`);
    finishCurrent({ error: String(code ?? 'unknown'), checkReason: cls.reason });
    changed();
  });

  socket.on('admin:auth', ({ pin } = {}, reply) => {
    const r = checkPin(ip, pin);
    socket.data.isAdmin = r.ok;
    if (r.ok) console.log(`🔑 Admin logged in from ${ip}`);
    if (typeof reply === 'function') reply(r);
  });

  for (const [name, fn] of Object.entries(admin)) {
    socket.on(`admin:${name}`, (payload) => {
      if (!socket.data.isAdmin) {
        console.warn(`Ignored admin:${name} from unauthenticated socket (${ip})`);
        return;
      }
      fn(payload || {});
      pumpTests();
      changed();
    });
  }

  socket.on('disconnect', () => {
    if (socket.data.isDisplay) {
      displaySockets.delete(socket);
      console.log('📺 TV display disconnected');
      if (testing?.socketId === socket.id) {
        // The test was lost with the TV: try it again (not counted as an attempt).
        clearTimeout(testing.timer);
        testing = null;
        pumpTests();
      }
      changed();
    }
  });
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
restoreState();

server.listen(PORT, '0.0.0.0', () => {
  const line = '─'.repeat(60);
  console.log(`\n${line}\n  🎤 Karaoke Party is running\n${line}`);
  console.log(`  Guests:  ${GUEST_URL}`);
  console.log(`  TV:      http://localhost:${PORT}/display`);
  console.log(`  Admin:   ${GUEST_URL}/admin   (PIN: ${ADMIN_PIN})`);
  console.log(line);
  if (pinIsTemporary) {
    console.warn(`  ⚠️  No ADMIN_PIN set — using temporary PIN ${ADMIN_PIN} for this run. Set one in .env.`);
  }
  if (state.testMode) console.warn('  🧪 Test mode is ON (no song limits). Turn it off on /admin before the party.');
  if (state.phase === 'paused') {
    console.log(`  ⏸  Restored ${state.queue.length} queued song(s). Press Resume on /admin to continue.`);
  }
  console.log(`  Hold time between songs: ${state.holdSeconds} s\n`);
});

function shutdown() {
  store.flush();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

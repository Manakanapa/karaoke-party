// Live YouTube search fallback (plan 7.7), limited to ~100 searches a day.
// Counts searches against the US Pacific date (Google's quota day) and caches
// results by normalised query for 7 days in data/ytsearch.json.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const yt = require('./ytapi');
const { normalise, cleanTitle } = require('./catalog');

const FILE = path.join(__dirname, '..', 'data', 'ytsearch.json');
const CACHE_MS = 7 * 86_400_000;
const PER_CLIENT_MS = 10_000;
const MAX_RESULTS = 10;

const MESSAGES = {
  usedUp: "Today's YouTube searches are used up — paste a link instead",
  tooFast: 'Hang on a few seconds before searching YouTube again.',
  notSetUp: "YouTube search isn't set up on this party — paste a link instead",
  failed: "YouTube search didn't work just now — try again, or paste a link instead",
  tooShort: 'Type at least 2 letters to search.',
};

let key = '';
let limit = 95;
let data = { day: null, used: 0, cache: {} };
const lastByClient = new Map(); // clientId → epoch ms of their last live search
const inflight = new Map();     // normalised query → Promise (two phones, same search)
const byVideo = new Map();      // videoId → result, from everything cached

/** Today's date in US Pacific time, as YYYY-MM-DD. Quota resets at midnight there. */
function pacificDay(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

function rollDay() {
  const today = pacificDay();
  if (data.day !== today) {
    data.day = today;
    data.used = 0;
  }
}

function prune() {
  const now = Date.now();
  byVideo.clear();
  for (const [q, c] of Object.entries(data.cache)) {
    if (!c || !Array.isArray(c.results) || !(now - c.at < CACHE_MS)) {
      delete data.cache[q];
      continue;
    }
    for (const r of c.results) byVideo.set(r.videoId, r);
  }
}

function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(data));
    fs.renameSync(FILE + '.tmp', FILE);
  } catch (err) {
    console.error(`Couldn't save ${path.basename(FILE)}: ${err.message}`);
  }
}

function init(opts = {}) {
  key = opts.apiKey || '';
  const n = parseInt(opts.dailyLimit, 10);
  limit = Number.isFinite(n) && n >= 0 ? Math.min(n, 100) : 95;
  try {
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    data = {
      day: typeof saved.day === 'string' ? saved.day : null,
      used: Number(saved.used) || 0,
      cache: saved.cache && typeof saved.cache === 'object' ? saved.cache : {},
    };
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`Couldn't read ${FILE}: ${err.message}. Starting fresh.`);
  }
  rollDay();
  prune();
}

function status() {
  rollDay();
  return { enabled: !!key, limit, used: data.used, remaining: key ? Math.max(0, limit - data.used) : 0 };
}

const fail = (status, error, extra = {}) => ({ ok: false, status, error, ...extra });

/**
 * Run (or serve from cache) a live search.
 * Resolves to { ok: true, results, remaining, cached } or { ok: false, status, error, ... }.
 */
async function search(query, clientId) {
  const q = String(query ?? '').trim().slice(0, 100);
  const norm = normalise(q);
  if (norm.replace(/\s/g, '').length < 2) return fail(400, MESSAGES.tooShort);
  rollDay();

  // Repeats are free for 7 days and don't count toward the limit.
  const hit = data.cache[norm];
  if (hit && Date.now() - hit.at < CACHE_MS) {
    return { ok: true, results: hit.results, remaining: status().remaining, cached: true };
  }
  if (!key) return fail(503, MESSAGES.notSetUp, { usedUp: true });
  if (inflight.has(norm)) return inflight.get(norm);
  if (data.used >= limit) return fail(429, MESSAGES.usedUp, { usedUp: true, remaining: 0 });

  const who = clientId || 'anon';
  const last = lastByClient.get(who) || 0;
  if (Date.now() - last < PER_CLIENT_MS) {
    return fail(429, MESSAGES.tooFast, { rateLimited: true, retryIn: Math.ceil((PER_CLIENT_MS - (Date.now() - last)) / 1000), remaining: status().remaining });
  }
  lastByClient.set(who, Date.now());

  const p = runSearch(q, norm).finally(() => inflight.delete(norm));
  inflight.set(norm, p);
  return p;
}

async function runSearch(q, norm) {
  // Count it before the call: Google charges for the attempt even if it fails.
  data.used += 1;
  save();
  const query = norm.split(' ').includes('karaoke') ? q : `${q} karaoke`;
  try {
    const r = await yt.get(key, 'search', { part: 'snippet', type: 'video', maxResults: MAX_RESULTS, q: query });
    const items = (r.items || []).filter((it) => it.id?.videoId && it.snippet);
    let durations = new Map();
    try {
      durations = await yt.durations(key, items.map((it) => it.id.videoId)); // 1 unit, not a "search"
    } catch { /* durations are for display only */ }
    const results = items.map((it) => {
      const videoId = it.id.videoId;
      const title = yt.decodeEntities(it.snippet.title);
      const channel = yt.decodeEntities(it.snippet.channelTitle || '');
      return {
        videoId,
        title,
        cleanTitle: cleanTitle(title, channel),
        channel,
        channelId: it.snippet.channelId || null,
        thumbnail: yt.pickThumbnail(it.snippet, videoId),
        duration: durations.get(videoId) ?? null,
      };
    });
    data.cache[norm] = { at: Date.now(), results };
    prune();
    save();
    const s = status();
    console.log(`🔎 Live YouTube search "${q}" → ${results.length} result${results.length === 1 ? '' : 's'} (${s.remaining} / ${s.limit} left today)`);
    return { ok: true, results, remaining: s.remaining, cached: false };
  } catch (err) {
    if (err.reason === 'quotaExceeded') {
      data.used = limit; // Google says we're out: stop asking until tomorrow
      save();
      console.warn('🔎 YouTube says the search quota is used up for today.');
      return fail(429, MESSAGES.usedUp, { usedUp: true, remaining: 0 });
    }
    console.warn(`🔎 Live YouTube search failed: ${err.message}`);
    return fail(502, MESSAGES.failed, { remaining: status().remaining });
  }
}

/** A video seen in a cached live search, or null. */
const get = (videoId) => byVideo.get(videoId) || null;

module.exports = { init, search, status, get, pacificDay, MESSAGES };

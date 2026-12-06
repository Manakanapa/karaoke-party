// Song catalogue (plan 7.6): load data/catalog.json and search it in memory.
// No YouTube calls happen here.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', 'data', 'catalog.json');
const MAX_RESULTS = 20;
const STALE_DAYS = 30;

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

/** Lowercase, strip accents, & → and, drop punctuation, then apostrophes ("don't" → "dont"). */
function normalise(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[‘’ʼ`´]/g, "'")
    .replace(/[^a-z0-9'\s]+/g, ' ')
    .replace(/'/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const words = (text) => normalise(text).split(' ').filter(Boolean);

// Karaoke boilerplate (plan 7.6). "Strong" phrases only ever appear as
// boilerplate, so they're removed anywhere. "Weak" words (lower, male,
// version…) are also real words in song names ("Higher Love"), so they're
// only removed after the first strong phrase, or inside a bracketed tag.
const STRONG = [
  '& original key', 'and original key', 'with lyrics', 'backing vocals', 'backing track',
  'no lead vocals?', 'lower key', 'higher key', 'original key', 'male key', 'female key',
  'karaoke', 'instrumental', 'lyrics', 'hd', '4k',
];
const WEAK = ['version', 'official', 'lower', 'higher', 'male', 'female', 'with', '&', 'and', 'key'];

const phraseRe = (list) => new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${list.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === '?' ? c : '\\' + c)).replace(/ /g, '\\s+')).join('|')})(?![\\p{L}\\p{N}])`,
  'giu',
);
const STRONG_RE = phraseRe(STRONG);
const ALL_RE = phraseRe([...STRONG, ...WEAK]);

function stripAll(s) {
  return s.replace(ALL_RE, ' ');
}

const isEmptyish = (s) => !/[\p{L}\p{N}]/u.test(s);

/**
 * "Wham! - Last Christmas Karaoke Instrumental Lower Higher Female & Original Key"
 *   → "Wham! - Last Christmas"
 */
function cleanTitle(title, channel = '') {
  let s = String(title ?? '');

  // Bracketed tags that are nothing but boilerplate: "(Karaoke Version)", "[HD]".
  s = s.replace(/[(\[{]([^)\]}]*)[)\]}]/g, (all, inner) => (isEmptyish(stripAll(inner)) ? ' ' : all));

  // " | Sing King" style suffixes naming the channel, or left empty by the above.
  const ch = normalise(channel);
  s = s
    .split(/\s+[|│｜]\s+/)
    .filter((part, i) => i === 0 || (!isEmptyish(stripAll(part)) && (!ch || normalise(part) !== ch && normalise(stripAll(part)) !== ch)))
    .join(' | ');

  // Everything from the first strong phrase on: drop all boilerplate.
  STRONG_RE.lastIndex = 0;
  const m = STRONG_RE.exec(s);
  if (m) s = s.slice(0, m.index) + stripAll(s.slice(m.index));

  s = s
    .replace(/[(\[{]\s*[)\]}]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-–—|:,/&]+|[\s\-–—|:,/&]+$/g, '')
    .trim();
  return s || String(title ?? '').trim();
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/** True if a and b differ by at most one insert, delete or substitution. */
function withinOneEdit(a, b) {
  if (a === b) return true;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < la && j < lb) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (la > lb) i++;
    else if (lb > la) j++;
    else { i++; j++; }
  }
  return edits + (la - i) + (lb - j) <= 1;
}

const STOP = new Set(['karaoke', 'the', 'a', 'an', 'by', 'and']);

const EXACT = 3;
const PREFIX = 2;
const TYPO = 1;

/** How well query word q matches token t: EXACT, PREFIX, TYPO or 0. */
function matchWord(q, t) {
  if (t === q) return EXACT;
  if (t.startsWith(q)) return PREFIX;
  if (q.length >= 4 && withinOneEdit(q, t)) return TYPO;
  return 0;
}

function bestMatch(q, tokens) {
  let best = 0;
  for (const t of tokens) {
    const m = matchWord(q, t);
    if (m > best && (best = m) === EXACT) break;
  }
  return best;
}

function indexVideo(v) {
  const clean = cleanTitle(v.title, v.channel);
  const cleanNorm = normalise(clean);
  // Plan 7.6: the song-name part is before " - ", the artist part after it.
  const dash = clean.search(/\s[-–—]\s/);
  const songPart = dash >= 0 ? clean.slice(0, dash) : clean;
  const tokens = [...new Set([...words(clean), ...words(v.title), ...words(v.channel)])];
  const publishedAt = Date.parse(v.publishedAt) || 0;
  return {
    videoId: v.videoId,
    title: v.title,
    cleanTitle: clean,
    channel: v.channel || '',
    thumbnail: v.thumbnail || `https://i.ytimg.com/vi/${v.videoId}/mqdefault.jpg`,
    duration: Number.isFinite(v.duration) ? v.duration : null,
    publishedAt,
    _cleanNorm: ' ' + cleanNorm,
    _songTokens: new Set(words(songPart)),
    _tokens: tokens,
  };
}

/** Search an index (array from indexVideo). Exported separately for tests. */
function searchIndex(index, query, limit = MAX_RESULTS) {
  const all = words(query).filter((w) => w !== 'karaoke');
  let qWords = all.filter((w) => !STOP.has(w));
  if (!qWords.length) qWords = all; // e.g. a search for just "the"
  if (!qWords.length) return [];
  const phrase = ' ' + all.join(' ');

  const hits = [];
  for (const doc of index) {
    let exact = 0;
    let prefix = 0;
    let song = 0;
    let ok = true;
    for (const q of qWords) {
      const m = bestMatch(q, doc._tokens);
      if (!m) { ok = false; break; }
      if (m === EXACT) exact++;
      else if (m === PREFIX) prefix++;
      if (bestMatch(q, doc._songTokens)) song++;
    }
    if (!ok) continue;
    hits.push({ doc, phrase: doc._cleanNorm.includes(phrase) ? 1 : 0, exact, prefix, song });
  }

  hits.sort((a, b) => (
    b.phrase - a.phrase
    || b.exact - a.exact
    || b.prefix - a.prefix
    || b.song - a.song
    || a.doc.cleanTitle.length - b.doc.cleanTitle.length
    || b.doc.publishedAt - a.doc.publishedAt
  ));
  return hits.slice(0, limit).map(({ doc }) => publicVideo(doc));
}

function publicVideo(doc) {
  return {
    videoId: doc.videoId,
    title: doc.title,
    cleanTitle: doc.cleanTitle,
    channel: doc.channel,
    thumbnail: doc.thumbnail,
    duration: doc.duration,
  };
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------
let index = [];
let byId = new Map();
let meta = null; // { builtAt, channels }

function load({ quiet = false } = {}) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (err) {
    index = [];
    byId = new Map();
    meta = null;
    if (!quiet) {
      if (err.code === 'ENOENT') console.log('  Catalogue: not set up yet. Run `npm run catalog` to download the song list.');
      else console.warn(`  Catalogue: couldn't read ${FILE}: ${err.message}`);
    }
    return false;
  }
  const t0 = Date.now();
  const videos = Array.isArray(raw.videos) ? raw.videos.filter((v) => v && /^[A-Za-z0-9_-]{11}$/.test(v.videoId) && v.title) : [];
  index = videos.map(indexVideo);
  byId = new Map(index.map((d) => [d.videoId, d]));
  meta = {
    builtAt: raw.builtAt || null,
    channels: Array.isArray(raw.channels) ? raw.channels.map((c) => ({ id: c.id || null, title: String(c.title || c.handle || c.id || ''), handle: c.handle || null, count: Number(c.count) || 0 })) : [],
  };
  const days = ageDays();
  const age = days == null ? 'unknown age' : days === 0 ? 'built today' : `built ${days} day${days === 1 ? '' : 's'} ago`;
  console.log(`  Catalogue: ${index.length.toLocaleString('en-GB')} songs from ${meta.channels.length} channel${meta.channels.length === 1 ? '' : 's'} (${age}, indexed in ${Date.now() - t0} ms)`);
  if (days != null && days > STALE_DAYS) console.warn(`  ⚠️  Song list is ${days} days old — run \`npm run catalog\``);
  return true;
}

function ageDays() {
  const t = Date.parse(meta?.builtAt);
  return Number.isFinite(t) ? Math.max(0, Math.floor((Date.now() - t) / 86_400_000)) : null;
}

/** Reload when `npm run catalog` writes a new file (no restart needed). */
function watch(onChange) {
  fs.watchFile(FILE, { interval: 5000 }, (cur, prev) => {
    if (cur.mtimeMs === prev.mtimeMs) return;
    console.log('📚 catalog.json changed: reloading the song list…');
    load();
    onChange?.();
  });
}

const search = (query) => searchIndex(index, query);
const get = (videoId) => {
  const d = byId.get(videoId);
  return d ? publicVideo(d) : null;
};

function info() {
  return {
    ready: index.length > 0,
    count: index.length,
    builtAt: meta?.builtAt || null,
    ageDays: ageDays(),
    stale: (ageDays() ?? 0) > STALE_DAYS,
    channels: meta?.channels || [],
  };
}

module.exports = {
  load, watch, search, get, info,
  normalise, cleanTitle, indexVideo, searchIndex, withinOneEdit,
  FILE, STALE_DAYS,
};

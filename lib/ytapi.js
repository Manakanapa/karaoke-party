// Tiny YouTube Data API v3 client (plain fetch, no Google library). Plan 7.6–7.7.
// The API key is sent in the X-Goog-Api-Key header, never in a URL, and is
// scrubbed from every error message, so it can't leak into logs or responses.
'use strict';

const BASE = 'https://www.googleapis.com/youtube/v3/';

class YouTubeApiError extends Error {
  constructor(message, { status = 0, reason = '' } = {}) {
    super(message);
    this.name = 'YouTubeApiError';
    this.status = status;
    this.reason = reason; // e.g. quotaExceeded, keyInvalid, forbidden
  }
}

function scrub(text, key) {
  let s = String(text ?? '');
  if (key) s = s.split(key).join('***');
  return s;
}

/**
 * GET an API endpoint, e.g. get(key, 'channels', { part: 'snippet', forHandle: '@x' }).
 * Resolves to the parsed JSON, or throws a YouTubeApiError with a safe message.
 */
async function get(key, endpoint, params, { timeoutMs = 15000 } = {}) {
  if (!key) throw new YouTubeApiError('No YouTube API key set', { reason: 'noKey' });
  const url = new URL(endpoint, BASE);
  for (const [k, v] of Object.entries(params || {})) {
    if (v != null && v !== '') url.searchParams.set(k, String(v));
  }
  let res;
  try {
    res = await fetch(url, {
      headers: { 'X-Goog-Api-Key': key, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const what = err.name === 'TimeoutError' ? 'timed out' : 'network error';
    throw new YouTubeApiError(`YouTube API ${what}`, { reason: 'network' });
  }
  let body = null;
  try { body = await res.json(); } catch { /* handled below */ }
  if (!res.ok) {
    const e = body?.error || {};
    const reason = e.errors?.[0]?.reason || e.status || '';
    const msg = scrub(e.message || `HTTP ${res.status}`, key);
    throw new YouTubeApiError(`YouTube API error ${res.status}${reason ? ` (${reason})` : ''}: ${msg}`, { status: res.status, reason });
  }
  if (!body) throw new YouTubeApiError('YouTube API sent an unreadable reply', { status: res.status });
  return body;
}

/** ISO 8601 duration ("PT1H2M3S") → seconds, or null. */
function parseDuration(iso) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(iso || ''));
  if (!m) return null;
  const [, d, h, min, s] = m.map((x) => Number(x) || 0);
  const total = d * 86400 + h * 3600 + min * 60 + s;
  return total || null; // P0D = live/upcoming
}

/** Decode the HTML entities search.list puts in titles ("Don&#39;t"). */
function decodeEntities(s) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
  return String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, ent) => {
    if (ent[0] === '#') {
      const n = ent[1].toLowerCase() === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all;
    }
    return named[ent.toLowerCase()] ?? all;
  });
}

/** Best thumbnail from a snippet, preferring the 320×180 one (light on phones). */
function pickThumbnail(snippet, videoId) {
  const t = snippet?.thumbnails || {};
  return t.medium?.url || t.high?.url || t.default?.url || `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;
}

/** Durations for up to 50 IDs per call (1 unit each). Returns Map videoId → seconds. */
async function durations(key, ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const r = await get(key, 'videos', { part: 'contentDetails', id: batch.join(','), maxResults: 50 });
    for (const v of r.items || []) out.set(v.id, parseDuration(v.contentDetails?.duration));
  }
  return out;
}

module.exports = { get, durations, parseDuration, decodeEntities, pickThumbnail, YouTubeApiError };

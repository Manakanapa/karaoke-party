// YouTube URL parsing and oEmbed lookup.
'use strict';

const ID_RE = /^[A-Za-z0-9_-]{11}$/;
const YT_HOSTS = new Set([
  'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtube-nocookie.com', 'www.youtube-nocookie.com',
]);

/** Return the 11-char video ID from a YouTube link or bare ID, or null. */
function extractVideoId(input) {
  if (typeof input !== 'string') return null;
  const s = input.trim();
  if (!s) return null;
  if (ID_RE.test(s)) return s;

  let url;
  try {
    url = new URL(/^[a-z]+:\/\//i.test(s) ? s : 'https://' + s);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  let id = null;

  if (host === 'youtu.be' || host === 'www.youtu.be') {
    id = url.pathname.split('/')[1] || null;
  } else if (YT_HOSTS.has(host)) {
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] === 'watch') id = url.searchParams.get('v');
    else if (['shorts', 'embed', 'live', 'v'].includes(parts[0])) id = parts[1] || null;
  }
  return id && ID_RE.test(id) ? id : null;
}

const MESSAGES = {
  notLink: "That doesn't look like a YouTube link. In YouTube, tap Share → Copy link.",
  notFound: "Can't find that video. It may have been deleted or made private.",
  blocked: 'The uploader has turned off playing outside YouTube. Try another version!',
};

function thumbnailFor(id) {
  return `https://img.youtube.com/vi/${id}/hqdefault.jpg`;
}

/**
 * oEmbed lookup. Resolves to one of:
 *  { ok: true, videoId, title, author, thumbnail, oembedStatus, lookupFailed? }
 *  { ok: false, status: 404|422, error }
 */
async function lookup(videoId, timeoutMs = 4000) {
  const watch = `https://www.youtube.com/watch?v=${videoId}`;
  const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(watch)}&format=json`;
  const base = { videoId, thumbnail: thumbnailFor(videoId) };
  let res;
  try {
    res = await fetch(endpoint, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return { ok: true, ...base, title: 'YouTube video', author: '', oembedStatus: null, lookupFailed: true };
  }
  if (res.ok) {
    try {
      const j = await res.json();
      return { ok: true, ...base, title: String(j.title || 'YouTube video').slice(0, 200), author: String(j.author_name || '').slice(0, 100), oembedStatus: 200 };
    } catch {
      return { ok: true, ...base, title: 'YouTube video', author: '', oembedStatus: 200, lookupFailed: true };
    }
  }
  if (res.status === 401 || res.status === 403) return { ok: false, status: 422, error: MESSAGES.blocked, oembedStatus: res.status };
  if (res.status === 404 || res.status === 400) return { ok: false, status: 404, error: MESSAGES.notFound, oembedStatus: res.status };
  return { ok: true, ...base, title: 'YouTube video', author: '', oembedStatus: null, lookupFailed: true };
}

module.exports = { extractVideoId, lookup, thumbnailFor, MESSAGES, ID_RE };

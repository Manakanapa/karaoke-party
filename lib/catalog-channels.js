// The CATALOG_CHANNELS setting in .env: parse it, and add a channel to it
// from the admin page. Shared by server.js and scripts/build-catalog.js.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ENV_FILE = path.join(__dirname, '..', '.env');
const KEY = 'CATALOG_CHANNELS';

/** "@handle", "https://www.youtube.com/@handle/videos", ".../channel/UC…" → { handle } | { id } | { error } */
function parseChannel(raw) {
  const s = raw.trim();
  if (/^@[\w.\-·]{3,100}$/u.test(s)) return { handle: s };
  if (/^UC[\w-]{22}$/.test(s)) return { id: s };
  let url;
  try { url = new URL(/^[a-z]+:\/\//i.test(s) ? s : 'https://' + s); } catch { return { error: "isn't a channel link or @handle" }; }
  if (!/(^|\.)youtube\.com$/i.test(url.hostname)) return { error: "isn't a youtube.com link" };
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (parts[0]?.startsWith('@')) return { handle: parts[0] };
  if (parts[0] === 'channel' && /^UC[\w-]{22}$/.test(parts[1] || '')) return { id: parts[1] };
  if (parts[0] === 'c' || parts[0] === 'user') {
    return { error: `is an old-style /${parts[0]}/ link. Open the channel on YouTube and use its @handle instead (it's shown under the channel name)` };
  }
  return { error: "isn't a channel link. Use the channel's @handle, e.g. @SomeKaraokeChannel" };
}

const LINE_RE = new RegExp(`^(\\s*(?:export\\s+)?${KEY}\\s*=)[ \\t]*(.*)$`);

/** Split the text after "KEY=" into { value, quote, comment }. */
function splitValue(rest) {
  const q = rest[0];
  if (q === '"' || q === "'") {
    const end = rest.indexOf(q, 1);
    if (end > 0) return { value: rest.slice(1, end), quote: q, comment: rest.slice(end + 1) };
  }
  const i = rest.search(/(^|\s)#/);
  return i < 0
    ? { value: rest.trim(), quote: '', comment: '' }
    : { value: rest.slice(0, i).trim(), quote: '', comment: rest.slice(i) };
}

/** The comma-separated entries of CATALOG_CHANNELS in .env text. */
function listFromText(text) {
  for (const line of String(text).split(/\r?\n/)) {
    const m = LINE_RE.exec(line);
    if (m) return splitValue(m[2]).value.split(',').map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

/** .env text with `entry` appended to CATALOG_CHANNELS (the line is added if missing). */
function addToText(text, entry) {
  const src = String(text);
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const lines = src.split(/\r?\n/);
  const i = lines.findIndex((l) => LINE_RE.test(l));
  if (i < 0) {
    const body = src && !/\r?\n$/.test(src) ? src + eol : src;
    return `${body}${KEY}=${entry}${eol}`;
  }
  const [, prefix, rest] = LINE_RE.exec(lines[i]);
  const { value, quote, comment } = splitValue(rest);
  const next = value ? `${value},${entry}` : entry;
  const tail = comment.trim() ? `   ${comment.trim()}` : '';
  lines[i] = `${prefix}${quote}${next}${quote}${tail}`;
  return lines.join(eol);
}

function readEnv() {
  try {
    return fs.readFileSync(ENV_FILE, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

/** The channels in .env right now (re-read every time: it may have been edited). */
function current() {
  return listFromText(readEnv()).map(parseChannel).filter((p) => !p.error);
}

/** Append a channel link to CATALOG_CHANNELS in .env. */
function add(entry) {
  const tmp = `${ENV_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, addToText(readEnv(), entry));
  fs.renameSync(tmp, ENV_FILE);
}

module.exports = { parseChannel, listFromText, addToText, current, add, ENV_FILE };

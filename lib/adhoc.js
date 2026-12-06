// Channels behind songs guests picked from live YouTube search (plan 7.7).
// Lets the host spot good karaoke channels and add them to the catalogue.
// Saved to data/adhoc-channels.json so the list builds up across parties.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', 'data', 'adhoc-channels.json');
const CHANNEL_ID_RE = /^UC[\w-]{22}$/;

let channels = {}; // channelId → { id, title, queued, ok, blocked, lastAt, lastSong }

function load() {
  try {
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    channels = saved && typeof saved.channels === 'object' ? saved.channels : {};
  } catch (err) {
    channels = {};
    if (err.code !== 'ENOENT') console.warn(`Couldn't read ${FILE}: ${err.message}. Starting fresh.`);
  }
}

function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify({ channels }, null, 2));
    fs.renameSync(FILE + '.tmp', FILE);
  } catch (err) {
    console.error(`Couldn't save ${path.basename(FILE)}: ${err.message}`);
  }
}

function touch(id, title) {
  if (!CHANNEL_ID_RE.test(id || '')) return null;
  const c = channels[id] ||= { id, title: '', queued: 0, ok: 0, blocked: 0, lastAt: 0, lastSong: '' };
  if (title) c.title = String(title).slice(0, 100);
  return c;
}

/** A guest queued a song found by live YouTube search. */
function recordQueued(channelId, channelTitle, songTitle) {
  const c = touch(channelId, channelTitle);
  if (!c) return;
  c.queued += 1;
  c.lastAt = Date.now();
  c.lastSong = String(songTitle || '').slice(0, 200);
  save();
}

/** The TV PC playback test finished for one of those songs: 'ok' or 'blocked'. */
function recordTest(channelId, outcome) {
  const c = channels[channelId];
  if (!c || (outcome !== 'ok' && outcome !== 'blocked')) return;
  c[outcome] += 1;
  save();
}

/** Remember the channel's @handle (looked up when it's added to the library). */
function setHandle(channelId, handle) {
  const c = channels[channelId];
  if (!c) return;
  c.handle = String(handle).slice(0, 100);
  save();
}

/** Most recently used first. */
function list() {
  return Object.values(channels).sort((a, b) => b.lastAt - a.lastAt);
}

module.exports = { load, recordQueued, recordTest, setHandle, list, CHANNEL_ID_RE, FILE };

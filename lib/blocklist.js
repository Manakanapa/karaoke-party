// Channel block list: channels whose videos never play on the TV (they block
// playing outside YouTube). Their songs are hidden from search and refused when
// queued. Managed from /admin; saved to data/blocked-channels.json.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '..', 'data', 'blocked-channels.json');

let channels = {}; // channelId → { id, title, blockedAt }

const norm = (s) => String(s || '').trim().toLowerCase();

function load() {
  try {
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    channels = saved && typeof saved.channels === 'object' ? saved.channels : {};
  } catch (err) {
    channels = {};
    if (err.code !== 'ENOENT') console.warn(`Couldn't read ${FILE}: ${err.message}. Starting with an empty block list.`);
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

function block(id, title) {
  channels[id] = { id, title: String(title || '').slice(0, 100), blockedAt: Date.now() };
  save();
}

function unblock(id) {
  if (!channels[id]) return;
  delete channels[id];
  save();
}

/**
 * Is this channel blocked? Matches the channel ID when known (search results),
 * otherwise the channel name (pasted links only give the name, via oEmbed).
 */
function has(id, title) {
  if (id && channels[id]) return true;
  const t = norm(title);
  return !!t && Object.values(channels).some((c) => norm(c.title) === t);
}

const list = () => Object.values(channels);

module.exports = { load, block, unblock, has, list, FILE };

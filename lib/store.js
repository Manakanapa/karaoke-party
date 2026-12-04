// Load/save the app state to data/state.json (debounced, atomic write).
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const FILE = path.join(DATA_DIR, 'state.json');
const TMP = FILE + '.tmp';

function load() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`Couldn't read ${FILE}: ${err.message}. Starting fresh.`);
    return null;
  }
}

let timer = null;
let pending = null;

function writeNow() {
  timer = null;
  if (!pending) return;
  const json = JSON.stringify(pending, null, 2);
  pending = null;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(TMP, json);
    fs.renameSync(TMP, FILE);
  } catch (err) {
    console.error(`Couldn't save state: ${err.message}`);
  }
}

/** Queue a save. `snapshot` must be a plain object (it's serialized later). */
function save(snapshot) {
  pending = snapshot;
  if (!timer) timer = setTimeout(writeNow, 200);
}

/** Write any pending save immediately (used on shutdown). */
function flush() {
  if (timer) clearTimeout(timer);
  writeNow();
}

module.exports = { load, save, flush, FILE };

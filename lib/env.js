// Load .env (plan 6.2) and read settings from it. Shared by server.js and scripts/.
'use strict';

const path = require('node:path');

let loaded = false;

function loadEnv() {
  if (loaded) return;
  loaded = true;
  try {
    process.loadEnvFile(path.join(__dirname, '..', '.env'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn(`Couldn't read .env: ${err.message}`);
  }
}

/** Read an env var, dropping any trailing "# comment" left by the .env parser. */
function env(name) {
  loadEnv();
  const raw = process.env[name];
  if (raw == null) return '';
  return String(raw).replace(/(^|\s+)#.*$/, '').trim();
}

module.exports = { loadEnv, env };

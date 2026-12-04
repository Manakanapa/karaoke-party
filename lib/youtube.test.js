'use strict';
const assert = require('node:assert/strict');
const { extractVideoId } = require('./youtube');

const ID = 'dQw4w9WgXcQ';
const good = [
  `https://www.youtube.com/watch?v=${ID}`,
  `https://www.youtube.com/watch?v=${ID}&t=30s&list=PL123`,
  `https://www.youtube.com/watch?feature=share&v=${ID}`,
  `https://m.youtube.com/watch?v=${ID}`,
  `https://music.youtube.com/watch?v=${ID}&si=abc`,
  `https://youtu.be/${ID}?si=xyz123`,
  `https://youtu.be/${ID}`,
  `https://youtu.be/${ID}?is=AbC123xyz`,
  `https://youtu.be/${ID}?t=30&feature=shared&newparam=1`,
  `https://www.youtube.com/watch?v=${ID}&si=q&is=r&pp=ygU`,
  `https://www.youtube.com/shorts/${ID}`,
  `https://www.youtube.com/embed/${ID}`,
  `https://www.youtube.com/live/${ID}?feature=share`,
  `youtube.com/watch?v=${ID}`,
  `  ${ID}  `,
  ID,
];
const bad = [
  '', 'hello there', 'https://example.com/watch?v=' + ID,
  'https://www.youtube.com/playlist?list=PL1234567890',
  'https://www.youtube.com/watch?list=PL1234567890',
  'https://www.youtube.com/watch?v=short',
  'https://youtu.be/', 'dQw4w9WgXc', 'dQw4w9WgXcQQ', null, 42,
];

let n = 0;
for (const u of good) { assert.equal(extractVideoId(u), ID, `should accept: ${u}`); n++; }
for (const u of bad) { assert.equal(extractVideoId(u), null, `should reject: ${u}`); n++; }
const { classify, searchTitle } = require('./checks');
const c = (r, code, o) => classify(r, code, o);
assert.equal(c('ok').action, 'ok');
assert.equal(c('error', 150, 200).reason, 'Copyright block (likely)');
assert.equal(c('error', 101, 200).action, 'remove');
assert.equal(c('error', 150, 403).reason, 'Embedding turned off by uploader');
assert.equal(c('error', 100, 200).reason, 'Removed or private');
assert.equal(c('error', 2, 200).action, 'remove');
assert.equal(c('error', 153, 200).setupError, true);
assert.equal(c('error', 153, 200).action, 'unchecked');
assert.equal(c('error', 5, 200).action, 'retry');
assert.equal(c('timeout', null, 200).action, 'retry');
assert.equal(c('error', 999, 200).reason, 'Unknown error 999');
assert.equal(searchTitle('Patient Zero (Karaoke Version) - Lower Key'), 'Patient Zero');
assert.equal(searchTitle('Adele - Hello (Official Music Video)'), 'Adele - Hello');
n += 13;
console.log(`youtube.test.js: ${n} checks passed`);

// node lib/catalog-channels.test.js
'use strict';

const assert = require('node:assert/strict');
const { addToText, listFromText, parseChannel } = require('./catalog-channels');

const A = 'https://www.youtube.com/@NewChannel';

// Empty value with an inline comment (as in .env.example): comment kept.
assert.equal(
  addToText('X=1\nCATALOG_CHANNELS=           # comma-separated\n# more\n', A),
  `X=1\nCATALOG_CHANNELS=${A}   # comma-separated\n# more\n`,
);

// Existing values: appended with a comma.
assert.equal(addToText('CATALOG_CHANNELS=@One,@Two\n', A), `CATALOG_CHANNELS=@One,@Two,${A}\n`);

// CRLF line endings preserved.
assert.equal(addToText('A=1\r\nCATALOG_CHANNELS=@One\r\nB=2\r\n', A), `A=1\r\nCATALOG_CHANNELS=@One,${A}\r\nB=2\r\n`);

// Quoted value.
assert.equal(addToText('CATALOG_CHANNELS="@One" # c\n', A), `CATALOG_CHANNELS="@One,${A}"   # c\n`);

// A commented-out line is not the setting; the line is appended when missing.
assert.equal(addToText('# CATALOG_CHANNELS=@x\nA=1', A), `# CATALOG_CHANNELS=@x\nA=1\nCATALOG_CHANNELS=${A}\n`);
assert.equal(addToText('', A), `CATALOG_CHANNELS=${A}\n`);

// Reading it back.
assert.deepEqual(listFromText('CATALOG_CHANNELS=@One, https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv  # hi\n'),
  ['@One', 'https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv']);
assert.deepEqual(listFromText('CATALOG_CHANNELS=   # nothing yet\n'), []);
assert.deepEqual(listFromText(addToText('CATALOG_CHANNELS=@One # c\n', A)), ['@One', A]);

// Links we write parse back to a channel.
assert.deepEqual(parseChannel(A), { handle: '@NewChannel' });
assert.deepEqual(parseChannel('https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv'), { id: 'UCabcdefghijklmnopqrstuv' });

console.log('catalog-channels tests passed');

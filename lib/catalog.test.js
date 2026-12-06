// Quick checks for the song catalogue: `node lib/catalog.test.js`
'use strict';

const assert = require('node:assert/strict');
const { cleanTitle, normalise, indexVideo, searchIndex, withinOneEdit } = require('./catalog');

let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    console.log(`  ✗ ${name}\n    ${err.message.split('\n').join('\n    ')}`);
  }
}

console.log('normalise');
check('accents, &, punctuation, apostrophes', () => {
  assert.equal(normalise("Beyoncé & JAY-Z — Don't Stop!"), 'beyonce and jay z dont stop');
  assert.equal(normalise('Don’t'), 'dont');
});

console.log('cleanTitle');
const cases = [
  ['Wham! - Last Christmas Karaoke Instrumental Lower Higher Female & Original Key', 'Wham! - Last Christmas'],
  ['Wham! - Last Christmas (Karaoke Version)', 'Wham! - Last Christmas'],
  ['Mariah Carey - All I Want For Christmas Is You [HD] (Karaoke with Lyrics)', 'Mariah Carey - All I Want For Christmas Is You'],
  ['Ed Sheeran - Perfect (Karaoke Version) | Sing King', 'Ed Sheeran - Perfect', 'Sing King'],
  ['Steve Winwood - Higher Love (Karaoke Version)', 'Steve Winwood - Higher Love'],
  ['The Rolling Stones - (I Can\'t Get No) Satisfaction - Karaoke', 'The Rolling Stones - (I Can\'t Get No) Satisfaction'],
  ['Adele - Hello (Lower Key) Karaoke', 'Adele - Hello'],
  ['Queen - Bohemian Rhapsody Karaoke Instrumental Backing Vocals', 'Queen - Bohemian Rhapsody'],
  ['Karaoke', 'Karaoke'], // nothing left: keep the original
];
for (const [input, want, channel] of cases) {
  check(JSON.stringify(input), () => assert.equal(cleanTitle(input, channel), want));
}

console.log('withinOneEdit');
check('typos', () => {
  assert.ok(withinOneEdit('chrismas', 'christmas'));
  assert.ok(withinOneEdit('christmsa'.slice(0, 8), 'christms'));
  assert.ok(withinOneEdit('wahm', 'wham') === false); // a swap is 2 edits
  assert.ok(withinOneEdit('helo', 'hello'));
  assert.ok(!withinOneEdit('hell', 'hello!!'));
});

console.log('search');
const videos = [
  { videoId: 'aaaaaaaaaa1', title: 'Wham! - Last Christmas Karaoke Instrumental Lower Higher Female & Original Key', channel: 'Karaoke All Keys', publishedAt: '2020-01-01T00:00:00Z' },
  { videoId: 'aaaaaaaaaa2', title: 'Mariah Carey - All I Want For Christmas Is You (Karaoke Version)', channel: 'Sing King', publishedAt: '2021-01-01T00:00:00Z' },
  { videoId: 'aaaaaaaaaa3', title: 'Taylor Swift - Last Christmas (Karaoke Version)', channel: 'Sing King', publishedAt: '2019-01-01T00:00:00Z' },
  { videoId: 'aaaaaaaaaa4', title: 'Wham! - Wake Me Up Before You Go-Go (Karaoke Version)', channel: 'Sing King', publishedAt: '2018-01-01T00:00:00Z' },
  { videoId: 'aaaaaaaaaa5', title: 'Chris Rea - Driving Home For Christmas (Karaoke)', channel: 'Sing King', publishedAt: '2018-01-01T00:00:00Z' },
  { videoId: 'aaaaaaaaaa6', title: 'Lasting Lover - Sigala (Karaoke)', channel: 'Sing King', publishedAt: '2018-01-01T00:00:00Z' },
];
const index = videos.map(indexVideo);
const ids = (q) => searchIndex(index, q).map((r) => r.videoId);

for (const q of ['last christmas', 'christmas last', 'chrismas wham', 'wham', 'WHAM last', 'last christmas karaoke', 'wham! last-christmas', 'la chri']) {
  check(`"${q}" finds Wham! - Last Christmas`, () => assert.ok(ids(q).includes('aaaaaaaaaa1'), `got ${ids(q).join(', ')}`));
}
check('"last christmas" ranks both Last Christmas songs first', () => {
  assert.deepEqual(ids('last christmas').slice(0, 2).sort(), ['aaaaaaaaaa1', 'aaaaaaaaaa3']);
});
check('"wham" finds only Wham! songs', () => assert.deepEqual(ids('wham').sort(), ['aaaaaaaaaa1', 'aaaaaaaaaa4']));
check('every word must match', () => assert.deepEqual(ids('christmas zebra'), []));
check('short words need a prefix, not a typo', () => assert.deepEqual(ids('xha'), []));
check('channel name matches', () => assert.equal(ids('sing king').length, 5));
check('"the" alone still searches', () => assert.doesNotThrow(() => ids('the')));
check('results carry the clean title', () => {
  const r = searchIndex(index, 'wham last')[0];
  assert.equal(r.cleanTitle, 'Wham! - Last Christmas');
  assert.ok(!('_tokens' in r));
});

check('10,000 titles search in well under 50 ms', () => {
  const big = [];
  for (let i = 0; i < 10_000; i++) {
    const v = videos[i % videos.length];
    big.push(indexVideo({ ...v, videoId: `b${String(i).padStart(10, '0')}`, title: `${v.title} ${i}` }));
  }
  const t0 = performance.now();
  for (const q of ['last christmas', 'chrismas wham', 'mariah', 'xyz']) searchIndex(big, q);
  const ms = (performance.now() - t0) / 4;
  assert.ok(ms < 50, `${ms.toFixed(1)} ms per search`);
  console.log(`    (${ms.toFixed(1)} ms per search)`);
});

if (failed) {
  console.log(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log('\nAll catalogue checks passed');

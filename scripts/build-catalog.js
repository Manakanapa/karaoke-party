#!/usr/bin/env node
// `npm run catalog`: download the full video list of the CATALOG_CHANNELS (plan 7.6)
// into data/catalog.json. No filtering: the TV PC playback test checks each song
// when it's added. Only "Private video" / "Deleted video" placeholders are skipped.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { env } = require('../lib/env');
const yt = require('../lib/ytapi');
const { parseChannel } = require('../lib/catalog-channels');

const FILE = path.join(__dirname, '..', 'data', 'catalog.json');
const KEY = env('YOUTUBE_API_KEY');
// --verbose / -v: log every API call and every progress step on its own line
const VERBOSE = process.argv.includes('--verbose') || process.argv.includes('-v');
const log = (...a) => { if (VERBOSE) console.log('  ·', ...a); };

const KEY_STEPS = `
No YouTube API key set. To get one (one-time, free):

  1. Go to https://console.cloud.google.com and create a project (e.g. "karaoke").
  2. APIs & Services → Library → enable "YouTube Data API v3".
  3. APIs & Services → Credentials → Create credentials → API key.
  4. Edit the key: under "API restrictions", restrict it to YouTube Data API v3.
  5. Put it in .env as   YOUTUBE_API_KEY=your-key-here

Also set the channels to download in .env, e.g.
     CATALOG_CHANNELS=https://www.youtube.com/@SomeKaraokeChannel,@AnotherChannel
`;

let units = 0;
const fmt = (n) => n.toLocaleString('en-GB');

async function api(endpoint, params) {
  const shown = Object.entries(params).filter(([k]) => k !== 'part').map(([k, v]) => `${k}=${v}`).join(' ');
  log(`GET ${endpoint} ${shown}`);
  const t = Date.now();
  const r = await yt.get(KEY, endpoint, params);
  units += 1; // channels / playlistItems / videos.list all cost 1 unit
  log(`  → ${r.items?.length ?? 0} item(s) in ${Date.now() - t} ms · ${fmt(units)} unit(s) used so far`);
  return r;
}

function progress(text) {
  if (VERBOSE) console.log(`  ${text}`);
  else if (process.stdout.isTTY) process.stdout.write(`\r  ${text}\x1b[K`);
}
function progressDone(text) {
  if (VERBOSE) console.log(`  ${text}`);
  else if (process.stdout.isTTY) process.stdout.write(`\r  ${text}\x1b[K\n`);
  else console.log(`  ${text}`);
}

async function fetchChannel(ref) {
  const r = await api('channels', {
    part: 'snippet,contentDetails',
    ...(ref.handle ? { forHandle: ref.handle } : { id: ref.id }),
  });
  const ch = r.items?.[0];
  if (!ch) throw new Error(`Channel ${ref.handle || ref.id} not found. Check the @handle.`);
  const uploads = ch.contentDetails?.relatedPlaylists?.uploads;
  if (!uploads) throw new Error(`Channel ${ref.handle || ref.id} has no uploads playlist.`);
  const title = ch.snippet?.title || ref.handle || ch.id;
  const handle = ch.snippet?.customUrl || ref.handle || null;
  log(`Channel "${title}" (${handle || 'no handle'}) id=${ch.id} uploads=${uploads}`);

  // 1 unit per 50 videos
  const items = [];
  let skipped = 0;
  let total = 0;
  let pageToken;
  do {
    const page = await api('playlistItems', {
      part: 'snippet,contentDetails',
      playlistId: uploads,
      maxResults: 50,
      pageToken,
    });
    total = page.pageInfo?.totalResults || total;
    for (const it of page.items || []) {
      const videoId = it.contentDetails?.videoId || it.snippet?.resourceId?.videoId;
      const t = it.snippet?.title || '';
      if (!videoId || !t || t === 'Private video' || t === 'Deleted video') {
        log(`  skip ${videoId || '(no id)'}: ${t || '(no title)'}`);
        skipped++;
        continue;
      }
      items.push({
        videoId,
        title: yt.decodeEntities(t),
        channel: title,
        thumbnail: yt.pickThumbnail(it.snippet, videoId),
        duration: null,
        publishedAt: it.contentDetails?.videoPublishedAt || it.snippet?.publishedAt || null,
      });
    }
    progress(`${title}: ${fmt(items.length + skipped)} / ${fmt(Math.max(total, items.length + skipped))} videos…`);
    pageToken = page.nextPageToken;
  } while (pageToken);

  // Durations, for display only: 1 unit per 50 videos. Never drop anything based on them.
  for (let i = 0; i < items.length; i += 50) {
    const batch = items.slice(i, i + 50);
    log(`GET videos (durations) for ${batch.length} id(s)`);
    const t = Date.now();
    const d = await yt.durations(KEY, batch.map((v) => v.videoId));
    units += 1;
    log(`  → ${d.size} duration(s) in ${Date.now() - t} ms · ${fmt(units)} unit(s) used so far`);
    for (const v of batch) v.duration = d.get(v.videoId) ?? null;
    progress(`${title}: durations ${fmt(Math.min(i + 50, items.length))} / ${fmt(items.length)}…`);
  }

  progressDone(`${title}: ${fmt(items.length)} videos${skipped ? ` (${fmt(skipped)} private/deleted skipped)` : ''}`);
  return { channel: { id: ch.id, handle, title, count: items.length }, items };
}

function explain(err) {
  if (err instanceof yt.YouTubeApiError) {
    if (err.reason === 'quotaExceeded') return "Today's YouTube API quota is used up. Try again after midnight US Pacific time (08:00 UK).";
    if (['keyInvalid', 'API_KEY_INVALID', 'badRequest'].includes(err.reason) && /key/i.test(err.message)) return 'The YOUTUBE_API_KEY in .env was rejected. Check it was copied correctly.';
    if (err.reason === 'accessNotConfigured' || /has not been used|is disabled/i.test(err.message)) return 'YouTube Data API v3 isn\'t enabled for this key\'s project. Enable it under APIs & Services → Library.';
    if (err.reason === 'forbidden' || err.status === 403) return `YouTube refused the request: ${err.message}`;
  }
  return err.message;
}

async function main() {
  console.log('\n📚 Building the song catalogue (plan 7.6)\n');
  if (!KEY) {
    console.log(KEY_STEPS);
    process.exit(1);
  }

  const raw = env('CATALOG_CHANNELS').split(',').map((s) => s.trim()).filter(Boolean);
  if (!raw.length) {
    console.log('No channels set. Add them to .env, comma-separated, e.g.\n');
    console.log('  CATALOG_CHANNELS=https://www.youtube.com/@SomeKaraokeChannel,@AnotherChannel\n');
    process.exit(1);
  }
  log(`Channels from .env: ${raw.join(', ')}`);
  const refs = [];
  let bad = false;
  for (const r of raw) {
    const p = parseChannel(r);
    if (p.error) { console.error(`  ✖ "${r}" ${p.error}.`); bad = true; } else refs.push(p);
  }
  if (bad) {
    console.error('\nFix CATALOG_CHANNELS in .env and try again. data/catalog.json was not changed.\n');
    process.exit(1);
  }

  const started = Date.now();
  const channels = [];
  const seen = new Set();
  const videos = [];
  let dupes = 0;
  for (const ref of refs) {
    const { channel, items } = await fetchChannel(ref);
    channels.push(channel);
    for (const v of items) {
      if (seen.has(v.videoId)) { log(`  duplicate ${v.videoId}: ${v.title}`); dupes++; continue; }
      seen.add(v.videoId);
      videos.push(v);
    }
  }

  const catalog = { builtAt: new Date().toISOString(), channels, videos };
  // Atomic write: a half-written catalog.json is never left behind.
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(catalog));
  fs.renameSync(tmp, FILE);
  log(`Wrote ${FILE} (${fmt(fs.statSync(FILE).size)} bytes)`);

  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`\n✅ Saved ${fmt(videos.length)} songs from ${channels.length} channel${channels.length === 1 ? '' : 's'} to data/catalog.json`);
  if (dupes) console.log(`   ${fmt(dupes)} duplicate${dupes === 1 ? '' : 's'} across channels kept once`);
  console.log(`   YouTube API units used: ${fmt(units)} (of 10,000 a day) · took ${secs} s`);
  console.log('   A running server picks up the new list within a few seconds.\n');
}

main().catch((err) => {
  if (process.stdout.isTTY) process.stdout.write('\n');
  console.error(`\n✖ ${explain(err)}`);
  if (VERBOSE && err.stack) console.error(err.stack);
  console.error(`  API units used before stopping: ${fmt(units)}. data/catalog.json was not changed.\n`);
  process.exit(1);
});

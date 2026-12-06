# Karaoke Queue App — Build Plan

A small web app that runs on the karaoke PC. Guests use their phones on the home
Wi-Fi to add their name and a YouTube link. The TV shows the current song in the
middle and the running order down the right side. A 2-minute holding screen runs
between songs.

---

## 0. How to use this file with Claude Code

1. On the karaoke PC, install **Node.js LTS** (v20 or newer) from nodejs.org.
2. Install Claude Code.
3. Make an empty folder, e.g. `C:\karaoke`, and put this file in it.
4. Open a terminal in that folder, run `claude`, and say:
   > Read KARAOKE_PLAN.md and build the app it describes, step by step.
   > After each milestone, tell me how to test it.
5. Work through the milestones in section 10 in order. Test each one before moving on.
6. After milestone 1, copy `.env.example` to `.env` and set your own `ADMIN_PIN`.
   Before milestone 8, add your `YOUTUBE_API_KEY` and `CATALOG_CHANNELS` (see 7.6).
   Never commit `.env`.

---

## 1. Hardware & audio context (already working, do not change)

- PC → TV over HDMI. The TV is only the picture, so keep it muted.
- PC audio output is set to the **Behringer UMC202HD** (not HDMI).
- Two mics go into the UMC202HD with **Direct Monitor** on, so the mics never pass
  through the PC (no latency).
- UMC202HD headphone out goes to the Logitech speakers.
- The app only needs to play YouTube videos in Chrome. Audio follows the Windows
  default output device.

---

## 2. Tech stack (keep it minimal)

- **Node.js + Express** to serve the pages and a small JSON API
- **Socket.IO** for live updates to every screen
- **qrcode** (npm) to generate the join QR code
- **YouTube IFrame Player API** on the TV page
- Plain HTML/CSS/vanilla JS on the front end. No build step, no framework.
- Node's built-in `fetch` for YouTube oEmbed title lookups
- No database. Keep state in memory and save it to a JSON file.

- **YouTube Data API v3** (plain HTTPS calls with `fetch`, no Google client library) for
  the song catalogue and the live search fallback (7.6–7.7)

Dependencies: `express`, `socket.io`, `qrcode`. Optionally `minisearch` for song search
(7.6). Nothing else unless truly needed. Add `"catalog": "node scripts/build-catalog.js"`
to the `scripts` in `package.json`.

---

## 3. File structure

```
karaoke/
├── KARAOKE_PLAN.md
├── .gitignore             # see 6.3
├── .env.example           # committed template (see 6.2)
├── .env                   # real settings, git-ignored, never committed
├── package.json
├── server.js              # Express + Socket.IO + state machine
├── lib/
│   ├── youtube.js         # URL parsing, oEmbed lookup
│   ├── store.js           # load/save state.json
│   ├── catalog.js         # load catalog.json, in-memory song search (7.6)
│   └── ytsearch.js        # live YouTube search fallback + daily counter (7.7)
├── scripts/
│   └── build-catalog.js   # `npm run catalog`: downloads the channel catalogues (7.6)
├── data/
│   ├── state.json         # created at runtime
│   ├── catalog.json       # created by `npm run catalog`
│   └── ytsearch.json      # live-search cache + today's usage count
├── public/
│   ├── index.html         # guest phone page
│   ├── guest.js
│   ├── display.html       # TV page
│   ├── display.js
│   ├── admin.html         # host control page
│   ├── admin.js
│   └── style.css          # shared styles (festive theme)
└── start-karaoke.bat      # one-click launch on Windows
```

---

## 4. Data model (server-side, single source of truth)

```js
entry = {
  id: "uuid",            // crypto.randomUUID()
  name: "Sarah",         // singer name, 1–30 chars, trimmed
  videoId: "dQw4w9WgXcQ",
  title: "Song title from oEmbed (fallback: 'YouTube video')",
  thumbnail: "https://img.youtube.com/vi/<id>/hqdefault.jpg",
  clientId: "random id stored in the phone's localStorage",
  addedAt: 1733000000000,
  check: "pending" | "ok" | "unchecked",  // playback test on the TV PC (see 7.3)
  checkCode: number|string|null,           // raw YouTube error code or "timeout", for logs/admin
  checkReason: string|null                 // short human reason, e.g. "Copyright block (likely)"
}

state = {
  phase: "waiting" | "holding" | "playing" | "paused",
  current: entry | null,      // the song being played right now (null otherwise)
  queue: [entry, ...],        // upcoming songs, in order
  history: [entry, ...],      // songs already played (for the night's recap)
  holdSeconds: 120,           // configurable from admin
  testMode: false,            // admin switch: no song limits, duplicates allowed (see 6.1)
  holdingEndsAt: number|null, // epoch ms when the countdown finishes
  pausedRemainingMs: number|null,
  pausedFrom: "holding" | "playing" | null,
  message: string|null        // short banner, e.g. "Couldn't play that video — skipped"
}
```

Note: during **holding**, `current` is `null` and the "up next" song is `queue[0]`.
When holding ends, the server shifts `queue[0]` into `current` and sets phase `playing`.

---

## 5. State machine (all transitions happen on the server)

```
waiting  --(song added)-------------------------> holding
holding  --(countdown hits 0 / admin "start now")> playing   (shift queue[0] -> current)
playing  --(video ended / error / admin skip)----> holding if queue not empty, else waiting
holding  --(queue becomes empty)-----------------> waiting
any      --(admin pause)-------------------------> paused  (remember where we were)
paused   --(admin resume)------------------------> back to previous phase
```

Rules:
- Use a single server-side `setTimeout` for the holding countdown. Clients only
  display `holdingEndsAt - Date.now()`, so every screen shows the same time.
- Pausing during holding stores `pausedRemainingMs`. Resuming sets a new
  `holdingEndsAt = now + pausedRemainingMs`.
- Pausing during playing tells the TV to pause the video. Resuming tells it to play.
- `display:ended` and `display:error` carry the `entryId`. The server **ignores** the
  event if it doesn't match `state.current.id`. This prevents double-advances.
- After every change: broadcast the full `state` to all sockets and save it to disk.

---

## 6. Server API

### REST
| Method | Path | Body / notes |
|---|---|---|
| GET | `/` | guest page |
| GET | `/display` | TV page |
| GET | `/admin` | admin page |
| GET | `/api/state` | current state (minus clientIds) |
| GET | `/api/lookup?url=...` | parse + oEmbed only, adds nothing: `{ videoId, title, author, thumbnail }` or 400/404/422 with a friendly `error` (see 7.2) |
| GET | `/api/search?q=...` | search the local catalogue (7.6) → up to 20 results `{ videoId, title, cleanTitle, channel, thumbnail, duration }`. No YouTube calls. |
| GET | `/api/ytsearch?q=...` | live YouTube search fallback (7.7) → up to 10 results in the same shape, plus `{ remaining }`. Returns 429 with a friendly `error` when today's searches are used up. |
| POST | `/api/songs` | `{ name, clientId }` plus **either** `url` (pasted link) **or** `videoId` (from search results) → 201 with the entry (`check: "pending"`), or 400 with a friendly `error` string |
| DELETE | `/api/songs/:id` | `{ clientId }`: a guest can remove their **own** queued song |
| GET | `/api/qr.png` | QR code PNG of the guest URL |
| GET | `/api/info` | `{ guestUrl }` |

### Validation for POST /api/songs
- Name: required, trimmed, 1–30 characters.
- Must give a valid 11-character video ID, either parsed from `url` (section 7.1) or
  sent directly as `videoId`.
- Max **2 queued songs per clientId** (constant `MAX_PER_GUEST`). Skipped when `testMode` is on.
- Reject if the same `videoId` is already queued or currently playing. Skipped when `testMode` is on.
- If the video is in the catalogue (or the live-search cache), take its title from
  there and skip oEmbed. Otherwise run the same oEmbed lookup as `/api/lookup` (section
  7.2) and reject on the same errors. Don't rely on the guest page having called
  `/api/lookup` first.
- New entries get `check: "pending"` and go into the TV PC's test queue (section 7.3).
- If the same `videoId` already passed the test earlier tonight, mark it `ok` straight
  away. Keep a small in-memory cache of `videoId → result`. Don't cache `unchecked`.

### Socket.IO events
Server → all clients:
- `state`: the full sanitized state object (strip `clientId`, but include a boolean
  `mine` computed per guest socket if easy; otherwise the guest page can compare ids it
  saved locally).

Guest → server:
- `guest:hello` `{ clientId }`: so the server can send that phone its own notices

Server → one guest:
- `guest:notice` `{ kind: "ok" | "removed" | "warning", entryId, title, reason, position }`
  (see 7.4)

TV → server:
- `display:hello`: the TV page registers (the server tracks whether a display is connected)
- `display:ended` `{ entryId }`
- `display:error` `{ entryId, code }`
- `display:testResult` `{ entryId, videoId, result: "ok" | "error" | "timeout", code }`

Server → TV only:
- `display:test` `{ entryId, videoId }`: test-play this song in the hidden test player

Admin → server (only accepted if the socket authenticated with the PIN):
- `admin:auth` `{ pin }` → reply `{ ok }`
- `admin:skip`: works in every phase.
  - **Playing:** the TV stops the video at once. The song goes into history marked
    `skipped: true`, and the server moves on (holding if anything is queued, otherwise waiting).
  - **Holding:** drops the up-next song (`queue[0]`) and restarts the countdown for the
    following one, or goes to waiting if the queue is now empty.
  - **Paused:** applies the same as above to the phase it was paused from, and stays paused.
- `admin:setTestMode` `{ on: boolean }` (see 6.1)
- `admin:startNow`: end the holding countdown immediately
- `admin:addTime` `{ seconds }`: add to the holding countdown (e.g. +30)
- `admin:pause` / `admin:resume`
- `admin:remove` `{ id }`
- `admin:move` `{ id, toIndex }`
- `admin:setHoldSeconds` `{ seconds }` (range 10–600)
- `admin:clearQueue` (asks for confirmation on the client)

### 6.1 Test mode
A simple on/off switch on the admin page, for testing before the party.
- **On:** anyone can queue unlimited songs, and the same video can be queued more than
  once. Every other check still runs (link parsing, oEmbed, the playback test on the TV PC),
  because those are what you're testing.
- **Off (default):** normal party rules.
- It's saved in `state.json`, so it survives restarts. Log a line in the console whenever
  it changes.
- While it's on, the TV shows a small orange **TEST MODE** badge in the top-left corner,
  and the guest page shows a thin orange "Test mode — no limits" bar at the top. That way
  it's obvious if you forget to turn it off before guests arrive.

### 6.2 Secrets and settings (`.env`)
The repo is on GitHub, so **no secrets go in the code**.
- Settings live in a `.env` file in the project root. It is git-ignored and never committed.
- Load it with Node's built-in `process.loadEnvFile()` (Node 20.12+), wrapped in
  try/catch so a missing file is fine. No `dotenv` dependency is needed.
- Commit a **`.env.example`** with placeholder values and a comment on each line:
  ```
  # Copy this file to .env and change the values
  ADMIN_PIN=change-me        # PIN for /admin (4–8 digits)
  PORT=3000
  PUBLIC_URL=                # optional, e.g. http://192.168.1.50:3000
  HOLD_SECONDS=120
  YOUTUBE_API_KEY=           # YouTube Data API v3 key (see 7.6). Needed for search.
  CATALOG_CHANNELS=          # comma-separated channel links or @handles, e.g.
                             # https://www.youtube.com/@SomeKaraokeChannel,@AnotherChannel
  YTSEARCH_DAILY_LIMIT=95    # live searches allowed per day (Google's limit is 100)
  ```
- **The YouTube API key** is a secret like the PIN. It's only used on the server: never
  send it to a browser or include it in error messages or logs.
- **The admin PIN:**
  - If `ADMIN_PIN` is missing or still `change-me`, the server generates a random
    4-digit PIN at startup and prints a clear warning: "No ADMIN_PIN set — using
    temporary PIN 4821 for this run. Set one in .env."
  - Never hard-code a default PIN.
  - Print the PIN in the server console at startup. That's fine because only the PC shows it.
  - Never send the PIN to any client, and don't put it in URLs.
- **PIN checks:**
  - Compare PINs with `crypto.timingSafeEqual`, using buffers of equal length.
  - After 5 wrong PINs from the same IP, block that IP from admin for 60 seconds.
    This stops a guest from guessing a 4-digit PIN.
- Every `admin:*` socket event checks that the socket has authenticated. The server
  ignores the event and logs it otherwise.

### 6.3 `.gitignore`
Start from GitHub's standard **Node** template, then add:
```
# Karaoke app runtime data (live queue, guest names)
data/

# Local settings and secrets
.env

# Chrome profile for an optional future "YouTube mode" (contains YouTube login)
chrome-profile/

# Windows clutter
Thumbs.db
desktop.ini
```
`.env` is already in the Node template. Listing it again is harmless and makes it obvious.

Server → TV only:
- `display:command` `{ action: "pause" | "play" }`

---

## 7. YouTube handling

Every link goes through three checks:
1. The server parses the URL.
2. The server does an oEmbed lookup.
3. After the song is queued, **the TV PC test-plays it** in a hidden player, in the
   same Chrome that will play it for real.

The guest's phone gets the result and the reason within a few seconds. The TV's error
handling stays as the last line of defense.

> **Why not test on the phone?** An earlier version did, and ~90% of good videos
> failed. Phone browsers block autoplay in small or hidden players, so the test
> said nothing about whether the song would play on the TV. Don't move it back.

### 7.0 Required: YouTube's Referer rule (Error 153)
YouTube refuses to play embedded videos unless the page sends an HTTP `Referer`.
Without it, the player shows **"Error 153 · Video player configuration error"**.
- Send `Referrer-Policy: strict-origin-when-cross-origin` on every page. Check that
  no middleware (e.g. `helmet`) overrides it with `no-referrer` or `same-origin`.
- Add `referrerpolicy="strict-origin-when-cross-origin"` to every YouTube iframe.
- Pass `origin: location.origin` in `playerVars`.
- If **153** shows up in the logs, it means our setup is broken, not the video. Show
  a red banner on the admin page: "YouTube setup error (153) — check Referrer-Policy".

### 7.1 Extract the video ID (`lib/youtube.js`)
Accept all of these:
- `https://www.youtube.com/watch?v=ID` (with extra params like `&t=30s&list=...`)
- `https://m.youtube.com/watch?v=ID`
- `https://music.youtube.com/watch?v=ID`
- `https://youtu.be/ID?si=...` (ignore any query params: `si=`, `is=`, `t=`, `feature=` and new ones YouTube adds)
- `https://www.youtube.com/shorts/ID`
- `https://www.youtube.com/embed/ID`
- `https://www.youtube.com/live/ID`
- A bare 11-character ID

The ID must match `/^[A-Za-z0-9_-]{11}$/`. Ignore playlist links that have no `v=`.
Write a few quick unit checks (a simple `node lib/youtube.test.js` is fine).

### 7.2 Server check: oEmbed lookup (fast, runs first)
`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=ID&format=json`
→ use `title` and `author_name`. Use a 4-second timeout.

| oEmbed result | Meaning | Response |
|---|---|---|
| 200 | Exists and is public | return the details; the TV PC test runs after queuing |
| 401 / 403 | Uploader disabled embedding, or the video is private | 422 "blocked" message (7.4) |
| 404 / 400 | Deleted, never existed, or a typo | 404 "not found" message |
| timeout / network error | Can't tell | return `{ videoId, title: "YouTube video", lookupFailed: true }` and let the TV PC test decide |

oEmbed does **not** catch everything. Music-label (copyright) restrictions,
age-restricted videos and some region blocks still pass oEmbed but fail in
the player. That's why the TV PC test below exists.

Keep the oEmbed status and pass it to the TV PC test result (7.4 uses it to explain
failures).

### 7.3 Playback test on the TV PC
The display page keeps a **second, hidden test player** next to the main one.

1. **Test player:**
   - 200×200 px, positioned off-screen (`left: -9999px`), **not** `display:none`.
   - Always muted, and it never touches the main player.
   - `playerVars: { autoplay: 1, mute: 1, controls: 0, playsinline: 1, origin: location.origin }`,
     plus the Referer rules from 7.0.
2. **Test queue (on the server):** pending songs are tested **one at a time**, oldest
   first, by sending `display:test` to the TV page. If the up-next song is still
   pending when holding starts, test it first.
3. **Running a test:**
   - The TV page calls `loadVideoById` on the test player.
   - Reaching **PLAYING** → `result: "ok"`, then immediately `stopVideo()`.
   - `onError` → `result: "error"` plus the code.
   - Nothing after **15 s** → `result: "timeout"`.
   - Tag each test with its `entryId` and ignore late events from earlier tests.
4. **After the result:** the server updates the entry and sends the guest a notice
   (7.4). It also logs one line, e.g.:
   `[check] Sarah · "Patient Zero Karaoke" · PahiEQmDYIk → error 150 (oEmbed 200) → REMOVED: copyright block (likely)`
5. **No TV page connected:** songs stay `pending`. When the TV connects, it works
   through the backlog. If a pending song reaches the front of the queue, it just plays.
   The TV's error handling still catches failures.
6. **While a song is playing:** keep testing. The test player is muted and tiny, and this
   PC handles two streams easily. Pause the test queue during the last 15 seconds of
   holding so the next song's start isn't slowed down.

### 7.4 Results, reasons and what the guest sees
YouTube's error codes don't say "copyright" directly. Combine the error code with the
oEmbed result to give the most likely reason, and say "likely" when it's a best guess.

| Test result | oEmbed | `checkReason` (admin + log) | What happens | Guest's phone shows |
|---|---|---|---|---|
| PLAYING | any | `Tested OK` | `check: "ok"` | ✅ "Tested and ready! You're #3 in line." |
| error 150 / 101 | 200 | `Copyright block (likely)`: the music label or rights owner doesn't allow this song outside YouTube. Age or region limits are less common causes. | **removed** | ❌ "**Blocked for copyright (likely).** The music label won't let this one play outside YouTube. Try another karaoke version!" + **Find a karaoke version** button |
| error 150 / 101 | 401 / 403 | `Embedding turned off by uploader` | **removed** | ❌ "**The uploader has turned off playing outside YouTube.** Try another version!" + button |
| error 100 | any | `Removed or private` | **removed** | ❌ "**This video has been removed or made private.**" + button |
| error 2 | any | `Invalid video ID` | **removed** | ❌ "**That link doesn't work.** Try copying it again from YouTube's Share button." |
| error 153 | any | `Setup problem (153, Referer)` | kept, `unchecked` + admin banner (7.0) | ⚠️ "Added! We couldn't test it yet." |
| error 5 | any | `Player glitch (5)` | retry once after 5 s, then kept as `unchecked` | ⚠️ "Added! We couldn't test it, but it'll probably work." |
| timeout | any | `No response in 15 s` | retry once, then kept as `unchecked` | ⚠️ same as above |
| (any other code) | any | `Unknown error <code>` | kept as `unchecked` | ⚠️ same as above |

Rules:
- **Removed** songs leave the queue, and every screen updates. Send a `guest:notice` with
  `kind: "removed"` and the reason to that guest's phone. The phone shows it as a card
  that stays until the guest dismisses it. It's not a toast, because they may have
  locked their phone.
- If a removed song had already reached the front (holding), the countdown moves on to
  the next song.
- The guest page shows a small status next to each of the guest's own songs:
  ⏳ Checking… / ✅ Ready / ⚠️ Not tested.
- The **admin page** shows each song's ✅/⏳/⚠️ icon. Tapping it shows the `checkReason`
  and raw code. Also add a **"Removed tonight"** list with the reasons, so you can see
  what got blocked and why.
- The "Find a karaoke version" button opens
  `https://www.youtube.com/results?search_query=<title> karaoke` in a new tab.
  Strip words like "Karaoke", "Instrumental" and "Lower Key" from the title first.

### Guest page feedback before submitting
Show these before the song is queued:

| Situation | Status shown | Add button |
|---|---|---|
| not a link | ❌ "That doesn't look like a YouTube link. In YouTube, tap Share → Copy link." | disabled |
| not found (oEmbed 404) | ❌ "Can't find that video. It may have been deleted or made private." | disabled |
| embedding off (oEmbed 401/403) | ❌ "The uploader has turned off playing outside YouTube. Try another version!" + button | disabled |
| looking up | ⏳ "Looking it up…" | disabled |
| found | Preview card (thumbnail, title, channel) | enabled |
| duplicate (not checked in test mode) | ❌ "That song is already in the queue!" | disabled |
| guest at limit (not checked in test mode) | ❌ "You've got 2 songs queued already. Wait until one's been sung." | disabled |

After a successful add, clear the URL field and keep the name. Show "Added! Checking it
plays on the TV… ⏳", which updates to the ✅/❌/⚠️ result from the table above.

### 7.5 Playback on the TV (`display.js`)
- Load the IFrame API. Create one player that fills the video area.
  - playerVars: `autoplay: 1, controls: 0, rel: 0, modestbranding: 1, playsinline: 1, iv_load_policy: 3`
- When state becomes `playing` with a new `current.id`, call `loadVideoById`.
- `onStateChange` with `YT.PlayerState.ENDED` → emit `display:ended`.
- Apply the Referer rules from 7.0 to the main player too.
- `onError` (any code) → emit `display:error` with the code. The server uses the reason
  table in 7.4 for the banner (e.g. "Skipped <title>: blocked for copyright (likely)")
  and advances.
- **Safety net:** if a video hasn't reached PLAYING within 15 seconds, treat it as an
  error. Many embed-blocked videos fail silently.
- Autoplay with sound is blocked until the user interacts with the page. Show a big
  "🎤 Start the show" overlay on first load. Clicking it unlocks audio and hides the
  overlay. (The kiosk launch flag in section 9 removes the need for this, but keep the
  overlay as a fallback.)
- If the TV page reloads mid-song, it reloads the current video from the start.
  That's acceptable.

### 7.6 Song catalogue: search without leaving the app
Switching between the YouTube app and the karaoke page is the most annoying part for
guests. To fix it, download the **full video list of one or two karaoke channels** in
advance and search it locally.

**No filtering.** Keep every video from the chosen channels. Don't pre-check embedding,
region or anything else: the TV PC playback test (7.3) still checks each song when
it's added. The only things skipped are "Private video" and "Deleted video"
placeholders, because they have no title or ID to show.

#### Getting a YouTube API key (one-time, done by the host)
1. Go to console.cloud.google.com and create a project (e.g. "karaoke").
2. **APIs & Services → Library →** enable **YouTube Data API v3**.
3. **APIs & Services → Credentials → Create credentials → API key.**
4. Edit the key: under **API restrictions**, restrict it to **YouTube Data API v3**.
5. Put it in `.env` as `YOUTUBE_API_KEY=...`.

Claude Code: print these steps if `npm run catalog` is run without a key.

#### `scripts/build-catalog.js` (`npm run catalog`)
- Read `CATALOG_CHANNELS` from `.env`. Accept channel URLs (`/@handle`, `/channel/UC…`,
  `/c/name` → tell the user to use the @handle instead) or bare `@handles`.
- For each channel:
  1. `channels.list?part=snippet,contentDetails&forHandle=@handle` (or `id=UC…`) to get
     the channel title and its **uploads playlist ID**
     (`contentDetails.relatedPlaylists.uploads`).
  2. Page through `playlistItems.list?part=snippet,contentDetails&playlistId=<uploads>&maxResults=50`
     until there's no `nextPageToken`.
  3. Get durations in batches of 50 IDs with `videos.list?part=contentDetails&id=...`.
     This is for display only. Don't drop anything based on it.
- Costs: about **1 quota unit per 50 videos** for each of steps 2 and 3, from the
  10,000-units-a-day budget. This is separate from the 100-searches-a-day limit. A
  5,000-video channel costs about 200 units.
- Print progress (`Sing King: 1,250 / 4,980 videos…`), the total units used, and a
  summary at the end.
- Write `data/catalog.json` atomically (temp file, then rename):
  ```js
  {
    builtAt: "2026-12-19T18:00:00Z",
    channels: [{ id, handle, title, count }],
    videos: [{ videoId, title, channel, thumbnail, duration /* seconds */, publishedAt }]
  }
  ```
- If the script fails partway, keep the old `catalog.json`. Never leave a half-written file.
- If two channels have the same video, keep it once.

#### Loading and searching (`lib/catalog.js`)
- Load `data/catalog.json` at startup. If it's missing, the app still works: the search
  box shows "Song list not set up yet" and the live search and paste-a-link fallbacks
  still work. Log the count, e.g. `Catalogue: 9,412 songs from 2 channels (built 3 days ago)`.
- Build a search index **once** at startup:
  - **Normalise:** lowercase, remove accents, `&` → `and`, drop punctuation except
    apostrophes, then drop apostrophes too ("don't" → "dont").
  - **`cleanTitle`** for display: remove karaoke boilerplate (case-insensitive):
    "karaoke", "instrumental", "version", "lyrics", "with lyrics", "official",
    "lower key", "higher key", "original key", "male key", "female key", "lower",
    "higher", "male", "female", "& original key", "backing vocals", "no lead vocal",
    "HD", "4K", plus bracketed tags like "(Karaoke Version)" and "[HD]". Trim leftover
    dashes and spaces. So "Wham! - Last Christmas Karaoke Instrumental Lower Higher
    Female & Original Key" becomes "Wham! - Last Christmas".
  - Keep the full title too. Search matches against the normalised clean title, the
    full title and the channel name.
- **Matching** (no external library needed; MiniSearch is allowed if it's simpler):
  - Split the query into words. **Every** query word must match a word in the title,
    either as a **prefix** ("chri" matches "christmas") or, for words of 4+ letters,
    with **one typo** (Levenshtein distance ≤ 1, e.g. "chrismas").
  - Word order doesn't matter ("christmas last" finds "Last Christmas").
  - Ignore words like "karaoke", "the", "a" and "by" in the query.
- **Ranking:**
  1. The query appears as an exact phrase in the clean title
  2. Words matched exactly, ahead of prefix matches, ahead of typo matches
  3. Matches in the song-name part, ahead of the artist part (the text after " - ")
  4. Shorter clean titles, then newer uploads
- Return the top 20. Searching ~10,000 titles this way takes well under 50 ms, so no
  caching is needed.
- The admin page shows the catalogue's age and size. If it's **older than 30 days**,
  show a warning: "Song list is X days old — run `npm run catalog`". YouTube's API
  policies expect stored data to be refreshed regularly. A fresh pull also drops
  deleted videos.

### 7.7 Live YouTube search fallback (limited)
For songs that aren't in the catalogue.
- `GET /api/ytsearch?q=` calls `search.list?part=snippet&type=video&maxResults=10&q=<query> karaoke`.
  Add "karaoke" only if the query doesn't already contain it. No other filters.
- **Daily limit:** Google allows **100 searches a day**, resetting at **midnight US
  Pacific time** (08:00 UK time). Count searches in `data/ytsearch.json` against the
  current Pacific-time date. Stop at `YTSEARCH_DAILY_LIMIT` (default 95) to leave a margin.
- **Cache** results by normalised query, saved in `data/ytsearch.json`. A repeated search
  is free, and doesn't count toward the limit, for 7 days.
- Only search when the guest **taps the button**, never while they type.
- Rate-limit each `clientId` to 1 live search per 10 seconds.
- When the limit is reached, return 429 "Today's YouTube searches are used up — paste a
  link instead". The guest page then hides the button and opens the paste-a-link section.
- The admin page shows "YouTube searches left today: 63 / 95".
- Durations: one `videos.list` call for the 10 IDs (1 unit) is fine, and doesn't count
  toward the search limit.

---

## 8. Page designs

### 8.1 TV display (`/display`), 1920×1080, fullscreen
```
┌───────────────────────────────────────┬──────────────────┐
│                                       │  NOW SINGING     │
│                                       │  Sarah           │
│        VIDEO (16:9, ~75% width)       │  Song title      │
│        or HOLDING SCREEN              │──────────────────│
│        or WAITING SCREEN              │  UP NEXT         │
│                                       │  1. Tom — ...    │
│                                       │  2. Priya — ...  │
│                                       │  3. ...          │
│                                       │──────────────────│
│                                       │  [QR]  Add a song│
│                                       │  192.168.x.x:3000│
└───────────────────────────────────────┴──────────────────┘
```
- **Sidebar** (~25% width): Now singing, then the queue (show up to ~8, then "+N more"),
  and the QR code with the URL pinned at the bottom.
- **Holding screen** (center area):
  - "Up next" in small caps, then the **singer name** huge and the song title below it
  - Song thumbnail
  - Big countdown `1:47`, which turns red and pulses in the last 10 seconds
  - "Grab the mic!" when ≤ 15 s
  - A large QR code with "Scan to add your song"
- **Waiting screen** (empty queue): a big QR code with "Scan to add a song 🎄" and the URL.
- **Paused**: a dimmed overlay reading "Paused".
- **Banner messages** (errors/skips) slide in at the top for 6 seconds.
- Theme: dark background, festive accents (deep green, red, gold), large readable
  fonts. Optionally a light CSS snowfall on holding/waiting screens only (never over
  the video).
- Hide the mouse cursor on this page.

### 8.2 Guest phone page (`/`)
- Mobile-first, big touch targets.
- **Your name** field at the top (remembered in localStorage).
- **Search is the main way to add a song.** Show a big search box: "🔎 Search for a
  song or artist".
  - Results appear **as you type**: debounce 200 ms, minimum 2 characters, using
    `/api/search`.
  - Each result is a row with the thumbnail, the **clean title** (large), the channel and
    duration (small), and a big **Add** button.
  - If the name is empty when Add is tapped, focus the name field with "Add your name
    first 🙂". Keep the chosen song so they don't have to search again.
  - The current guest's own queued songs show "Already in the queue" instead of Add.
  - No results: "No matches in our song list."
- Below the results: a **"Not here? Search all of YouTube"** button, showing "(63 left
  today)". It runs `/api/ytsearch` with the same query and shows results in the same
  format, labelled "From YouTube". It's hidden when the limit is used up.
- At the bottom, a collapsed **"Paste a YouTube link instead"** section with the original
  link box. Tip: "In YouTube, tap Share → Copy link." When a link is pasted, call
  `/api/lookup` and show a **preview card** with the thumbnail, title and channel, plus
  its own Add button. There's **no playback test on the phone** (see 7.3). Messages are
  in 7.4 under "Guest page feedback before submitting".
- After adding, show "Added! Checking it plays on the TV… ⏳". It updates live to the
  ✅ / ❌ (with the reason) / ⚠️ result from the 7.4 table.
- The guest page sends `guest:hello` with its `clientId` when it connects, so
  `guest:notice` messages reach it.
- Below: the live running order (Now singing / Up next list). Highlight the guest's own
  songs and give each of them a "Remove" button.
- A `clientId` is generated once with `crypto.randomUUID()` and stored in localStorage.

### 8.3 Admin (`/admin`)
- PIN prompt first. Save the PIN in sessionStorage after it succeeds.
- Status line: phase, countdown, and current song.
- A **Test mode** toggle switch at the top, labelled "Test mode: unlimited songs,
  duplicates allowed". It turns orange when on.
- A big red **Skip song** button that's always visible, even when scrolled (sticky footer
  on phones). No confirmation, because it needs to be quick.
- Buttons: **Start now**, **+30 s**, **Pause/Resume**, plus a hold-time setting
  (default 120 s).
- Queue list with ↑ / ↓ / ✕ for each entry.
- "Clear queue" button with confirmation.
- History list of songs played tonight.
- **Song list** panel: catalogue size, channels, age (with the 30-day warning from 7.6),
  and "YouTube searches left today: 63 / 95".
- Make it usable on the host's phone.

---

## 9. Networking & running it

- The server listens on `0.0.0.0`, port `3000` (env `PORT`).
- At startup, find the LAN IPv4 address (`os.networkInterfaces()`, skip internal and
  virtual adapters where possible) and print:
  ```
  Guests:  http://192.168.1.50:3000
  TV:      http://localhost:3000/display
  Admin:   http://192.168.1.50:3000/admin   (PIN from .env)
  ```
- Allow `PUBLIC_URL` as an env override in case the wrong adapter is picked. The QR
  code uses this guest URL.
- **Windows firewall:** on the first run, Windows asks whether to allow Node.js. Allow it on
  **Private** networks. Make sure the PC's Wi-Fi/Ethernet network profile is set to
  **Private** (Settings → Network → properties).
- Phones must be on the **same** Wi-Fi as the PC. Guest Wi-Fi networks often isolate
  devices, so use the main network.
- Ideally, give the PC a fixed IP (DHCP reservation in the router) so the address
  doesn't change on party night.

### `start-karaoke.bat`
1. `cd` to the app folder
2. Start the server in its own window: `start "Karaoke Server" cmd /k node server.js`
3. Wait ~2 seconds, then open Chrome in kiosk mode on the TV page:
   `start chrome --kiosk --autoplay-policy=no-user-gesture-required http://localhost:3000/display`

(If the TV is a second display rather than mirrored, drag the window over to it or use
`--window-position=1920,0` to start it there. Press Alt+F4 to exit kiosk mode.)

### Persistence
- Save the state to `data/state.json` after every change (debounced ~200 ms, write
  to a temp file then rename).
- On startup, load it. If the saved phase was `playing` or `holding`, put `current` (if
  any) back at the front of the queue and start in **`paused`**, so the host
  resumes deliberately.

---

## 10. Milestones (build and test in this order)

1. **Skeleton:** `package.json`, the `.gitignore` and `.env.example` (6.2–6.3), `.env`
   loading, Express serving `public/`, and the startup banner with the LAN URL and PIN.
   Check that `git status` doesn't list `.env` or `data/` before the first commit.
   *Test:* open the guest URL on a phone.
2. **Queue + guest form:** POST /api/songs with validation, URL parsing + tests,
   oEmbed titles, Socket.IO `state` broadcasts, and the guest page's live list.
   *Test:* add songs from two phones. Both lists update instantly.
3. **TV page + playback:** layout, sidebar, YouTube player, the start overlay, and
   ended/error events.
   *Test:* a song plays, then the next one starts when it ends.
4. **Link checks:** the Referer rules (7.0), `/api/lookup`, the preview card, the
   hidden test player on the TV page, the test queue, failure reasons, guest notices
   and the server log line (sections 7.0–7.4).
   *Test:* use the "Link check" items in section 11. Watch the server console for the
   `[check]` lines.
5. **Holding screen + state machine:** server countdown, the waiting screen, and
   transitions. Use `HOLD_SECONDS=15` while testing.
   *Test:* the full loop runs on its own across 3 songs.
6. **Admin page:** auth, the test mode switch, the Skip button, controls,
   reorder/remove, pause/resume, the ✅/⏳/⚠️ check icons with reasons, the "Removed
   tonight" list, and the Error 153 setup banner.
   (Tip: build the test mode switch first. It makes testing every later step easier.)
7. **Polish:** QR codes, persistence/restart recovery, error banners, the 15 s
   no-play safety net, the festive theme, `start-karaoke.bat`.
8. **Song search:** `npm run catalog` (7.6), catalogue loading and search, the
   `/api/search` endpoint, the live YouTube fallback with its daily counter and cache
   (7.7), the new guest page layout (8.2), and the admin "Song list" panel.
   *Test:* the "Song search" items in section 11.
9. **Rehearsal:** run through the checklist below.

---

## 11. Test checklist

- [ ] Every URL format in section 7 is accepted, and junk text and playlist-only links are rejected
- [ ] A third song from the same phone is rejected with a friendly message
- [ ] A duplicate song is rejected
- [ ] A private, deleted or embed-blocked video is skipped with a banner and the show continues

**Link check:** find your own test links. Specific videos change over time, so don't
hard-code them.
- [ ] **No `153` codes appear in the `[check]` log lines at all.** If any do, fix 7.0 first
- [ ] 10 karaoke-channel videos (e.g. Sing King, Karaoke All Keys) → most show ✅ within
      a few seconds, and the phone updates from ⏳ to ✅
- [ ] An official music video from a major label (VEVO) → usually ❌ "Blocked for
      copyright (likely)", removed from the queue, with the "Find a karaoke version" button
- [ ] A made-up ID (e.g. `https://youtu.be/aaaaaaaaaaa`) → ❌ not found before submitting
- [ ] Random text or a non-YouTube URL → ❌ not a link, instantly, with no network call
- [ ] Links with extra params all parse: `?si=`, `?is=`, `&t=30s`, `&list=`
- [ ] Pasting a second link quickly after the first shows only the second link's preview
- [ ] A removed-song card stays on the guest's phone after locking and unlocking it
- [ ] With the TV page closed, songs stay ⏳. Opening it works through the backlog
- [ ] Testing runs while a song plays, with no sound or stutter on the TV
- [ ] The admin page shows each song's check icon and reason, and the "Removed tonight" list
- [ ] Calling `POST /api/songs` directly with a bad link (e.g. with curl) is still
      rejected by the server
- [ ] A song added while the screen is "waiting" starts the holding countdown
- [ ] Removing the only queued song during holding → back to waiting
- [ ] Pause and resume work in both holding and playing
- [ ] Skip, Start now and +30 s all work
- [ ] Reordering on admin shows up on the TV and phones instantly
- [ ] Killing and restarting the server keeps the queue (starts paused)
- [ ] Reloading the TV page mid-song recovers
- [ ] `git status` never shows `.env`, `data/` or `chrome-profile/`
- [ ] With no `.env`, the server starts with a random temporary PIN and a warning
- [ ] 5 wrong PINs → admin locked for 60 s from that device. Other devices are unaffected
- [ ] Admin socket events sent without logging in are ignored
- [ ] A name like `<script>alert(1)</script>` shows as plain text (always use
      `textContent`, never `innerHTML`, for user input)
- [ ] The phone layout looks right on both iPhone and Android
- [ ] The countdown matches across the TV, admin and phone
- [ ] Test mode on: one phone can queue 5+ songs, including the same video twice. The TV
      badge and the guest-page bar both appear
- [ ] Test mode off: the 2-song limit and duplicate check are back, and the badges disappear
- [ ] Test mode survives a server restart
- [ ] Skip while playing stops the video right away and moves on. Skip during holding
      drops the up-next song. Skip with an empty queue → waiting screen

**Song search:**
- [ ] `npm run catalog` without a key prints the API-key setup steps instead of crashing
- [ ] `npm run catalog` downloads every video from each channel. The counts match the
      channel pages roughly, and the units used are printed
- [ ] Killing the script halfway leaves the previous `catalog.json` untouched
- [ ] "last christmas", "christmas last", "chrismas wham" and "wham" all find Wham! - Last Christmas
- [ ] Clean titles drop the karaoke boilerplate ("Lower Higher Female & Original Key" etc.)
- [ ] Results appear while typing, in under half a second on a phone
- [ ] Adding from search → ⏳ → ✅, exactly like a pasted link
- [ ] The live YouTube search runs only on a tap, the counter goes down by 1, and repeating
      the same search doesn't use another one
- [ ] With the limit set to 2 in `.env`: the third search shows the "used up" message and
      the paste-a-link section opens
- [ ] With `catalog.json` deleted, the app still starts and live search and paste-a-link work
- [ ] The API key never appears in the browser (check page source and network responses)
      or in logs

---

## 12. Party-day checklist

- [ ] PC on the main Wi-Fi/Ethernet, network profile set to Private, and IP checked
- [ ] Windows sound output = UMC202HD, Direct Monitor on, 48V off (dynamic mics)
- [ ] Mic gain set just below the clip light, speakers facing away from the mics
- [ ] Signed into YouTube Premium in Chrome if available (no ads between songs)
- [ ] Windows sleep/screensaver turned off. Notifications and Focus Assist set to silent
- [ ] Run `start-karaoke.bat` and check that the QR code works from a guest's phone
- [ ] Admin page open on your own phone
- [ ] `.env` has your real `ADMIN_PIN` (not `change-me`)
- [ ] **About a week before:** run `npm run catalog` so the song list is fresh. The admin
      page should show it's less than 30 days old
- [ ] **Test mode OFF** (no orange badge on the TV), and the queue cleared of test songs
- [ ] Queue a "warm-up" song yourself to kick things off

---

## 13. Optional extras (only after everything above works)

- Quiet background music on the holding screen (a local MP3 folder, volume slider in admin)
- Round-robin ordering so people who haven't sung yet move ahead of repeat singers
- An applause button on guest phones that shows emoji floating up on the TV
- An end-of-night recap screen listing everyone who sang

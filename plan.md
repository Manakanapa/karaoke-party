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

Dependencies: `express`, `socket.io`, `qrcode`. Nothing else unless truly needed.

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
│   └── store.js           # load/save state.json
├── data/
│   └── state.json         # created at runtime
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
  addedAt: 1733000000000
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
| POST | `/api/songs` | `{ name, url, clientId, check }` → 201 with the entry, or 400 with a friendly `error` string. `check` is the phone's playback-test result: `"ok"`, `"blocked"` or `"unknown"` (see 7.3) |
| DELETE | `/api/songs/:id` | `{ clientId }`: a guest can remove their **own** queued song |
| GET | `/api/qr.png` | QR code PNG of the guest URL |
| GET | `/api/info` | `{ guestUrl }` |

### Validation for POST /api/songs
- Name: required, trimmed, 1–30 characters.
- URL must give a valid 11-character video ID (see section 7).
- Max **2 queued songs per clientId** (constant `MAX_PER_GUEST`). Skipped when `testMode` is on.
- Reject if the same `videoId` is already queued or currently playing. Skipped when `testMode` is on.
- Run the same oEmbed lookup as `/api/lookup` (section 7.2) and reject on the same
  errors, because guests could skip the phone check.
- If `check === "blocked"`, reject with the "blocked" message from 7.4. The phone
  should never send this, but don't trust it.
- Save `check` on the entry (`entry.check`) so the admin page can show a ⚠️ next to
  songs that couldn't be verified.

### Socket.IO events
Server → all clients:
- `state`: the full sanitized state object (strip `clientId`, but include a boolean
  `mine` computed per guest socket if easy; otherwise the guest page can compare ids it
  saved locally).

TV → server:
- `display:hello`: the TV page registers (the server tracks whether a display is connected)
- `display:ended` `{ entryId }`
- `display:error` `{ entryId, code }`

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
  once. Every other check still runs (link parsing, oEmbed, the phone playback test),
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
  ```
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

Every link goes through three checks: (1) the server parses the URL, (2) the server
does an oEmbed lookup, and (3) the guest's phone tries playing it in a hidden embedded
player. The guest only gets an "Add" button once the link passes. The TV's error
handling stays as the last line of defense.

### 7.1 Extract the video ID (`lib/youtube.js`)
Accept all of these:
- `https://www.youtube.com/watch?v=ID` (with extra params like `&t=30s&list=...`)
- `https://m.youtube.com/watch?v=ID`
- `https://music.youtube.com/watch?v=ID`
- `https://youtu.be/ID?si=...`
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
| 200 | Exists and is public | return the details, continue to the phone check |
| 401 / 403 | Uploader disabled embedding, or the video is private | 422 "blocked" message (7.4) |
| 404 / 400 | Deleted, never existed, or a typo | 404 "not found" message |
| timeout / network error | Can't tell | return `{ videoId, title: "YouTube video", lookupFailed: true }` and let the phone check decide |

oEmbed does **not** catch everything. Music-label (VEVO) restrictions,
age-restricted videos and some region blocks still pass oEmbed but fail in
the player. That's why the phone check below exists.

### 7.3 Phone check: real playback test on the guest's phone
The only reliable test is to try playing the video in an embedded player. The guest
page does this before the song can be submitted:

1. When the URL field changes (debounce 400 ms), parse the ID client-side using the
   same rules as 7.1 (share the regexes; a copy in `guest.js` is fine). If it isn't a
   YouTube link, show the "not a link" message right away.
2. Call `/api/lookup`. If it errors, show the message and stop.
3. Show a preview card with the thumbnail, title and channel, and the status
   "Checking it plays…" with a spinner.
4. Create a **hidden, muted** YouTube IFrame player (1×1 px, off-screen but not
   `display:none`, because some browsers won't load hidden iframes) with
   `playerVars: { autoplay: 1, mute: 1, playsinline: 1, controls: 0 }` and the video ID.
   Reuse one player and call `loadVideoById` for later checks.
5. Decide the result:
   - `onStateChange` reaches **PLAYING (1)** → result **`ok`**. Then immediately
     `stopVideo()`.
   - `onError` with **101 or 150** → **`blocked`** (embedding not allowed, including
     label and age restrictions).
   - `onError` with **100** → **`blocked`** (removed or private).
   - `onError` with **2 or 5** → **`unknown`**.
   - Nothing within **10 seconds** → **`unknown`**. Some phones (iOS Low Power Mode,
     data saver) refuse even muted autoplay.
6. Ignore late events from a previous check by tagging each check with the video ID
   and discarding events that don't match the current one.
7. Load the IFrame API lazily, the first time someone pastes a link, so the page
   opens fast.

### 7.4 Feedback shown to the guest
Show a status line under the preview card and enable or disable the button to match:

| Result | Status shown | Add button |
|---|---|---|
| not a link | ❌ "That doesn't look like a YouTube link. In YouTube, tap Share → Copy link." | disabled |
| not found | ❌ "Can't find that video. It may have been deleted or made private." | disabled |
| blocked | ❌ "YouTube won't let this video play outside YouTube. Try a karaoke-channel version!" + a **"Find a karaoke version"** button that opens `https://www.youtube.com/results?search_query=<title> karaoke` in a new tab | disabled |
| checking | ⏳ "Checking it plays…" | disabled |
| ok | ✅ "Good to go!" | enabled |
| unknown | ⚠️ "Couldn't test it on your phone, but it'll probably work. We'll skip it if not." | enabled |
| duplicate (from the state already on the phone; not checked in test mode) | ❌ "That song is already in the queue!" | disabled |
| guest at limit (not checked in test mode) | ❌ "You've got 2 songs queued already. Wait until one's been sung." | disabled |

After a successful add, clear the URL field, keep the name, and show "You're #3 in line!"

### 7.5 Playback on the TV (`display.js`)
- Load the IFrame API. Create one player that fills the video area.
  - playerVars: `autoplay: 1, controls: 0, rel: 0, modestbranding: 1, playsinline: 1, iv_load_policy: 3`
- When state becomes `playing` with a new `current.id`, call `loadVideoById`.
- `onStateChange` with `YT.PlayerState.ENDED` → emit `display:ended`.
- `onError` (codes 2, 5, 100, 101, 150) → emit `display:error`. The server sets the
  `message` banner "Couldn't play <title> — YouTube blocks it outside YouTube.
  Try a karaoke-channel version!" and advances.
- **Safety net:** if a video hasn't reached PLAYING within 15 seconds, treat it as an
  error. Many embed-blocked videos fail silently.
- Autoplay with sound is blocked until the user interacts with the page. Show a big
  "🎤 Start the show" overlay on first load. Clicking it unlocks audio and hides the
  overlay. (The kiosk launch flag in section 9 removes the need for this, but keep the
  overlay as a fallback.)
- If the TV page reloads mid-song, it reloads the current video from the start.
  That's acceptable.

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
- Form: **Your name** (remembered in localStorage) and **YouTube link** (paste) → **Add my song**.
- Tip under the URL field: "Search YouTube for '<song> karaoke' and use the Share → Copy link button."
- When a link is pasted, show a **preview card** below the field with the thumbnail,
  title and channel, then the check status from 7.4. Run the check in sections 7.2–7.3.
- The **Add my song** button is only enabled when the result is ✅ or ⚠️ and the
  name is filled in.
- On success, show "You're #3 in line!" On error, show the server's friendly message.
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
4. **Link check on phones:** `/api/lookup`, the preview card, the hidden-player
   playback test, the status messages and the button logic (sections 7.2–7.4).
   *Test:* use the "Link check" test links in section 11 on both an iPhone and an
   Android phone.
5. **Holding screen + state machine:** server countdown, the waiting screen, and
   transitions. Use `HOLD_SECONDS=15` while testing.
   *Test:* the full loop runs on its own across 3 songs.
6. **Admin page:** auth, the test mode switch, the Skip button, controls,
   reorder/remove, pause/resume, and ⚠️ markers for unverified songs.
   (Tip: build the test mode switch first. It makes testing every later step easier.)
7. **Polish:** QR codes, persistence/restart recovery, error banners, the 15 s
   no-play safety net, the festive theme, `start-karaoke.bat`.
8. **Rehearsal:** run through the checklist below.

---

## 11. Test checklist

- [ ] Every URL format in section 7 is accepted, and junk text and playlist-only links are rejected
- [ ] A third song from the same phone is rejected with a friendly message
- [ ] A duplicate song is rejected
- [ ] A private, deleted or embed-blocked video is skipped with a banner and the show continues

**Link check:** find your own test links. Specific videos change over time, so don't
hard-code them.
- [ ] A normal karaoke-channel video (e.g. Sing King) → ✅ and Add is enabled
- [ ] An official music video from a major label (VEVO) → usually ❌ blocked, with the
      "Find a karaoke version" button. If it shows ✅, check that it really plays on the TV.
- [ ] An age-restricted video → ❌ blocked
- [ ] A made-up ID (e.g. `https://youtu.be/aaaaaaaaaaa`) → ❌ not found
- [ ] Random text or a non-YouTube URL → ❌ not a link, instantly, with no network call
- [ ] Pasting a second link quickly after the first shows only the second link's result
- [ ] Turning on iOS Low Power Mode → ⚠️ unknown after 10 s, and Add is still enabled
- [ ] Calling `POST /api/songs` directly with a blocked video's link (e.g. with curl)
      is still rejected by the server's oEmbed check where possible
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
- [ ] **Test mode OFF** (no orange badge on the TV), and the queue cleared of test songs
- [ ] Queue a "warm-up" song yourself to kick things off

---

## 13. Optional extras (only after everything above works)

- Quiet background music on the holding screen (a local MP3 folder, volume slider in admin)
- A "Song search" box on the guest page (would need a YouTube Data API key, so skip unless wanted)
- Round-robin ordering so people who haven't sung yet move ahead of repeat singers
- An applause button on guest phones that shows emoji floating up on the TV
- An end-of-night recap screen listing everyone who sang

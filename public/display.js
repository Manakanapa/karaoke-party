// TV display: plays the current song, shows holding/waiting screens and the queue.
'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const fmt = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

  const SAFETY_MS = 15_000;         // first check that the song has started
  const SAFETY_RECHECK_MS = 5_000;  // then, if it's still loading/buffering, check again…
  const SAFETY_MAX_MS = 45_000;     // …until this long before skipping
  const BANNER_MS = 6_000;
  const SIDEBAR_MAX = 8;

  let state = null;
  let clockOffset = 0;
  let unlocked = false;

  // ---------- Guest URL ----------
  fetch('/api/info').then((r) => r.json()).then(({ guestUrl }) => {
    const short = guestUrl.replace(/^https?:\/\//, '');
    document.querySelectorAll('.guest-url').forEach((n) => { n.textContent = short; });
  }).catch(() => {});

  // ---------- Snow ----------
  const snow = $('snow');
  for (let i = 0; i < 60; i++) {
    const f = el('i');
    const size = 0.4 + Math.random() * 0.9;
    f.style.left = `${Math.random() * 100}%`;
    f.style.width = f.style.height = `${size}vh`;
    f.style.opacity = String(0.3 + Math.random() * 0.6);
    f.style.animationDuration = `${8 + Math.random() * 12}s`;
    f.style.animationDelay = `${-Math.random() * 20}s`;
    f.style.setProperty('--drift', `${(Math.random() - 0.5) * 12}vw`);
    snow.append(f);
  }

  // ---------- Start overlay / audio unlock ----------
  function unlock() {
    if (unlocked) return;
    unlocked = true;
    $('start-overlay').classList.add('hidden');
    try { player?.unMute(); player?.setVolume(100); } catch { /* not ready */ }
    if (state) sync();
  }
  $('start-overlay').addEventListener('click', unlock);
  $('start-btn').addEventListener('click', unlock);
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') unlock(); });

  // If Chrome was started with --autoplay-policy=no-user-gesture-required,
  // audio is already allowed and the overlay isn't needed.
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    if (ctx.state === 'running') unlock();
    ctx.close?.();
  } catch { /* ignore */ }

  // ---------- YouTube player ----------
  let player = null;
  let playerReady = false;
  let loadedId = null;      // entry id currently loaded in the player
  let reachedPlaying = false;
  let safetyTimer = null;

  // Build the iframe ourselves so it carries referrerpolicy from its very first
  // load. Without a Referer YouTube shows "Error 153" (plan 7.0).
  function makeYouTubeIframe(id, vars, width, height) {
    const params = new URLSearchParams({ ...vars, enablejsapi: 1, origin: location.origin });
    const f = document.createElement('iframe');
    f.id = id;
    f.width = width;
    f.height = height;
    f.setAttribute('frameborder', '0');
    f.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
    f.allow = 'autoplay; encrypted-media; picture-in-picture';
    f.src = 'https://www.youtube.com/embed/?' + params;
    $(id).replaceWith(f);
    return f;
  }

  window.onYouTubeIframeAPIReady = () => {
    setupTestPlayer();
    const frame = makeYouTubeIframe('player',
      { autoplay: 1, controls: 0, rel: 0, modestbranding: 1, playsinline: 1, iv_load_policy: 3, disablekb: 1, fs: 0 },
      '100%', '100%');
    player = new YT.Player(frame, {
      events: {
        onReady: () => {
          playerReady = true;
          if (unlocked) { player.unMute(); player.setVolume(100); }
          if (state) sync();
        },
        onStateChange: (ev) => {
          if (!loadedId) return;
          if (ev.data === YT.PlayerState.PLAYING) {
            reachedPlaying = true;
            clearSafety();
            if (isPaused()) player.pauseVideo();
          } else if (ev.data === YT.PlayerState.ENDED) {
            socket.emit('display:ended', { entryId: loadedId });
          }
        },
        onError: (ev) => {
          if (!loadedId) return;
          clearSafety();
          socket.emit('display:error', { entryId: loadedId, code: ev.data });
        },
      },
    });
  };
  const api = document.createElement('script');
  api.src = 'https://www.youtube.com/iframe_api';
  document.head.appendChild(api);

  // ---------- Hidden test player (plan 7.3) ----------
  // Muted, 200×200, off-screen. Never touches the main player.
  let testPlayer = null;
  let testReady = false;
  let test = null;        // { entryId, videoId, timeoutMs, timer }
  let queuedTest = null;  // a test that arrived before the test player was ready

  function setupTestPlayer() {
    const frame = makeYouTubeIframe('test-player', { autoplay: 1, mute: 1, controls: 0, playsinline: 1 }, 200, 200);
    testPlayer = new YT.Player(frame, {
      events: {
        onReady: () => {
          testReady = true;
          testPlayer.mute();
          if (queuedTest) { const t = queuedTest; queuedTest = null; runTest(t); }
        },
        onStateChange: (ev) => {
          if (!test || ev.data !== YT.PlayerState.PLAYING) return;
          if (!isCurrentTest(ev)) return;
          reportTest('ok', null);
        },
        onError: (ev) => {
          if (!test || !isCurrentTest(ev)) return;
          reportTest('error', ev.data);
        },
      },
    });
  }

  /** Ignore late events from an earlier test (tagged by video id). */
  function isCurrentTest(ev) {
    let vid = null;
    try { vid = ev.target.getVideoData()?.video_id || null; } catch { /* ignore */ }
    return !vid || vid === test.videoId;
  }

  function runTest({ entryId, videoId, timeoutMs }) {
    if (test) clearTimeout(test.timer); // a new test replaces any old one
    if (!testReady) { queuedTest = { entryId, videoId, timeoutMs }; return; }
    test = { entryId, videoId };
    test.timer = setTimeout(() => reportTest('timeout', 'timeout'), timeoutMs || 15_000);
    try {
      testPlayer.mute();
      testPlayer.loadVideoById(videoId);
    } catch {
      reportTest('error', 'load');
    }
  }

  function reportTest(result, code) {
    const t = test;
    if (!t) return;
    clearTimeout(t.timer);
    test = null;
    try { testPlayer.stopVideo(); } catch { /* ignore */ }
    socket.emit('display:testResult', { entryId: t.entryId, videoId: t.videoId, result, code });
  }

  function clearSafety() {
    clearTimeout(safetyTimer);
    safetyTimer = null;
  }
  // The PLAYING event alone isn't trusted: it can be missed (or held back while
  // YouTube shows an ad), and a song that's audibly playing must never be skipped.
  // So when the timer fires, ask the player directly before giving up.
  function startSafety() {
    clearSafety();
    if (!unlocked) return; // don't skip songs just because nobody clicked "Start"
    const id = loadedId;
    const startedAt = Date.now();
    const check = () => {
      safetyTimer = null;
      if (loadedId !== id || reachedPlaying || isPaused()) return;
      let ps = null, t = 0, loaded = 0;
      try {
        ps = player.getPlayerState();
        t = player.getCurrentTime() || 0;
        loaded = player.getVideoLoadedFraction() || 0;
      } catch { /* treat as no sign of life */ }
      const S = YT.PlayerState;
      if (ps === S.PLAYING || ps === S.ENDED || t > 0) { reachedPlaying = true; return; }
      // Buffering or loading something (e.g. an ad): give it longer, up to the limit.
      const alive = ps === S.BUFFERING || loaded > 0;
      if (alive && Date.now() - startedAt < SAFETY_MAX_MS) {
        safetyTimer = setTimeout(check, SAFETY_RECHECK_MS);
        return;
      }
      socket.emit('display:error', { entryId: id, code: 'timeout', playerState: ps, time: t, loaded });
    };
    safetyTimer = setTimeout(check, SAFETY_MS);
  }

  const isPaused = () => state?.phase === 'paused';
  const wantsVideo = () =>
    !!state?.current && (state.phase === 'playing' || (state.phase === 'paused' && state.pausedFrom === 'playing'));

  /** Make the player match the server state. */
  function sync() {
    const want = wantsVideo();
    $('player-wrap').classList.toggle('offstage', !want);
    snow.classList.toggle('hidden', want);
    if (!playerReady) return;

    if (want) {
      const cur = state.current;
      if (loadedId !== cur.id) {
        loadedId = cur.id;
        reachedPlaying = false;
        if (isPaused()) player.cueVideoById(cur.videoId);
        else { player.loadVideoById(cur.videoId); startSafety(); }
      } else if (isPaused()) {
        clearSafety();
        player.pauseVideo();
      } else {
        const ps = player.getPlayerState?.();
        if (ps !== YT.PlayerState.PLAYING && ps !== YT.PlayerState.ENDED) player.playVideo();
        if (!reachedPlaying && !safetyTimer) startSafety();
      }
    } else if (loadedId) {
      loadedId = null;
      clearSafety();
      player.stopVideo();
    }
  }

  // ---------- Rendering ----------
  let lastMessageAt = null;
  let bannerTimer = null;

  function showBanner(text) {
    const b = $('banner');
    b.textContent = text;
    b.classList.add('show');
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => b.classList.remove('show'), BANNER_MS);
  }

  function render() {
    $('test-badge').classList.toggle('hidden', !state.testMode);
    document.body.classList.toggle('test-mode', state.testMode);

    const pausedFrom = state.phase === 'paused' ? state.pausedFrom : null;
    const showHolding = (state.phase === 'holding' || pausedFrom === 'holding') && state.queue.length > 0;
    const showWaiting = !showHolding && !wantsVideo();
    $('holding').classList.toggle('hidden', !showHolding);
    $('waiting').classList.toggle('hidden', !showWaiting);
    $('paused').classList.toggle('hidden', state.phase !== 'paused');

    if (showHolding) {
      const next = state.queue[0];
      $('h-singer').textContent = next.name;
      $('h-song').textContent = next.title;
      $('h-thumb').src = next.thumbnail;
    }

    // Sidebar
    $('sb-who').textContent = state.current ? state.current.name : '—';
    $('sb-what').textContent = state.current ? state.current.title : (showHolding ? 'Getting ready…' : '');
    const list = $('sb-list');
    list.textContent = '';
    state.queue.slice(0, SIDEBAR_MAX).forEach((e, i) => {
      const li = el('li');
      const info = el('div', 'info');
      info.append(el('div', 'who', e.name), el('div', 'what', e.title));
      li.append(el('span', 'n', String(i + 1)), info);
      list.append(li);
    });
    const extra = state.queue.length - SIDEBAR_MAX;
    $('sb-more').textContent = extra > 0 ? `+${extra} more` : state.queue.length ? '' : 'Nobody yet — scan the code!';

    if (state.message && state.messageAt && state.messageAt !== lastMessageAt) {
      lastMessageAt = state.messageAt;
      showBanner(state.message);
    }
    tick();
  }

  function tick() {
    if (!state) return;
    let remaining = null;
    if (state.phase === 'holding' && state.holdingEndsAt) remaining = state.holdingEndsAt - (Date.now() + clockOffset);
    else if (state.phase === 'paused' && state.pausedFrom === 'holding') remaining = state.pausedRemainingMs;
    if (remaining == null) return;
    const c = $('h-count');
    c.textContent = fmt(remaining);
    const live = state.phase === 'holding';
    c.classList.toggle('final', live && remaining <= 10_000);
    $('h-grab').classList.toggle('hidden', !(remaining <= 15_000));
  }
  setInterval(tick, 200);

  // ---------- Socket ----------
  const socket = io();
  socket.on('connect', () => {
    socket.emit('display:hello');
    $('tv-status').classList.add('hidden');
  });
  socket.on('disconnect', () => $('tv-status').classList.remove('hidden'));
  socket.on('state', (s) => {
    state = s;
    clockOffset = s.serverTime - Date.now();
    render();
    sync();
  });
  socket.on('display:test', (t) => { if (t?.entryId && t?.videoId) runTest(t); });
  socket.on('display:command', ({ action } = {}) => {
    if (!playerReady || !loadedId) return;
    if (action === 'pause') { clearSafety(); player.pauseVideo(); }
    else if (action === 'stop') { clearSafety(); loadedId = null; player.stopVideo(); $('player-wrap').classList.add('offstage'); }
    // "play" is handled by sync() when the new state arrives.
  });
})();

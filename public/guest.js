// Guest phone page (plan 8.2): search the song list (or YouTube, or paste a
// link), add a song, see the running order and the TV's playback-test result.
// There's deliberately no playback test on the phone (plan 7.3): phones block
// autoplay in small/hidden players, so it said nothing about the TV.
'use strict';

(() => {
  // ---------- Helpers ----------
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text; // always textContent for user input
    return n;
  };

  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  };

  // crypto.randomUUID needs HTTPS; getRandomValues works on plain http too.
  function makeId() {
    if (window.crypto?.randomUUID && window.isSecureContext) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  let clientId = store.get('karaoke.clientId');
  if (!clientId) {
    clientId = makeId();
    store.set('karaoke.clientId', clientId);
  }

  // ---------- Suggested channels (SUGGESTED_CHANNELS in .env) ----------
  fetch('/api/info')
    .then((r) => r.json())
    .then(({ channels = [] }) => {
      const box = $('channel-links');
      for (const c of channels) {
        if (!/^https?:\/\//i.test(c.url)) continue;
        const a = el('a', '', c.label);
        a.href = c.url;
        a.target = '_blank';
        a.rel = 'noopener';
        box.append(a);
      }
      $('channels').classList.toggle('hidden', !box.children.length);
    })
    .catch(() => { /* no links is fine */ });

  // Same rules as lib/youtube.js
  const ID_RE = /^[A-Za-z0-9_-]{11}$/;
  const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
    'youtube-nocookie.com', 'www.youtube-nocookie.com']);
  function extractVideoId(input) {
    const s = String(input || '').trim();
    if (!s) return null;
    if (ID_RE.test(s)) return s;
    let url;
    try { url = new URL(/^[a-z]+:\/\//i.test(s) ? s : 'https://' + s); } catch { return null; }
    const host = url.hostname.toLowerCase();
    let id = null;
    if (host === 'youtu.be' || host === 'www.youtu.be') id = url.pathname.split('/')[1] || null;
    else if (YT_HOSTS.has(host)) {
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] === 'watch') id = url.searchParams.get('v');
      else if (['shorts', 'embed', 'live', 'v'].includes(parts[0])) id = parts[1] || null;
    }
    return id && ID_RE.test(id) ? id : null;
  }

  const MSG = {
    notLink: "That doesn't look like a YouTube link. In YouTube, tap Share → Copy link.",
    lookingUp: 'Looking it up…',
    duplicate: 'That song is already in the queue!',
    offline: "Couldn't reach the karaoke server. Are you on the party Wi-Fi?",
    noMatches: 'No matches in our song list.',
    notSetUp: 'Song list not set up yet.',
  };
  const limitMsg = (n) => `You've got ${n} songs queued already. Wait until one's been sung.`;

  const fmt = (ms) => {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  function fmtDuration(sec) {
    if (!Number.isFinite(sec) || sec <= 0) return '';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = String(sec % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }

  function karaokeSearchUrl(title) {
    const words = String(title || '')
      .replace(/\b(karaoke|instrumental|lower key|higher key|backing track|with lyrics|lyrics|version|official (music )?video|official audio|hd|4k)\b/gi, ' ')
      .replace(/[([{]\s*[)\]}]/g, ' ')
      .replace(/\s*[-|–—:]\s*$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return 'https://www.youtube.com/results?search_query=' + encodeURIComponent(`${words ? words + ' ' : ''}karaoke`);
  }

  function searchButton(url) {
    const a = el('a', 'btn btn-gold', '🔎 Find a karaoke version');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener';
    return a;
  }

  // ---------- Elements ----------
  const nameInput = $('name');
  const urlInput = $('url');
  const addBtn = $('add-btn');
  const resultEl = $('result');
  const statusBox = $('status');
  const statusText = $('status-text');
  const karaokeBtn = $('karaoke-btn');
  const qInput = $('q');
  const ytBtn = $('yt-btn');
  const paste = $('paste');

  nameInput.value = store.get('karaoke.name') || '';

  // ---------- State ----------
  let state = null;
  let clockOffset = 0; // serverTime - local time
  let submitting = false;
  let token = 0;               // increments per input so late lookups are ignored
  let link = { kind: 'none' }; // none|notLink|notFound|blocked|looking|found|error
  let lastAdded = null;        // { id, title } of the song this phone just added

  /** Every queued (or playing) song with this video ID. */
  const queuedWith = (videoId) => (state ? [state.current, ...state.queue].filter((e) => e && e.videoId === videoId) : []);

  // ---------- Link status (before submitting) ----------
  function ruleError(videoId) {
    if (!state || state.testMode || !videoId) return null;
    if (queuedWith(videoId).length) return MSG.duplicate;
    const mine = state.queue.filter((e) => e.mine).length;
    if (mine >= state.maxPerGuest) return limitMsg(state.maxPerGuest);
    return null;
  }

  function renderStatus() {
    const rule = link.kind === 'found' ? ruleError(link.videoId) : null;
    let cls = '';
    let text = '';
    let showKaraoke = false;

    if (rule) { cls = 'bad'; text = '❌ ' + rule; }
    else switch (link.kind) {
      case 'notLink': cls = 'bad'; text = '❌ ' + MSG.notLink; break;
      case 'notFound':
      case 'error': cls = 'bad'; text = '❌ ' + link.error; break;
      case 'blocked': cls = 'bad'; text = '❌ ' + link.error; showKaraoke = true; break;
    }

    const showBox = link.kind === 'looking' || !!text;
    statusBox.className = `status ${cls}${showBox ? '' : ' hidden'}`;
    statusText.textContent = '';
    if (link.kind === 'looking') statusText.append(el('span', 'spinner'), ' ' + MSG.lookingUp);
    else statusText.textContent = text;

    if (showKaraoke) karaokeBtn.href = karaokeSearchUrl(link.title);
    karaokeBtn.classList.toggle('hidden', !showKaraoke);

    addBtn.disabled = !(link.kind === 'found' && !rule) || !nameInput.value.trim() || submitting;
  }

  function showPreview(info) {
    const pv = $('preview');
    if (!info) { pv.classList.add('hidden'); return; }
    $('pv-thumb').src = info.thumbnail || '';
    $('pv-title').textContent = info.title || 'YouTube video';
    $('pv-channel').textContent = info.author || '';
    pv.classList.remove('hidden');
  }

  /**
   * The message after adding a song. kind: ok | bad | warn | pending.
   * `anchor` moves it next to where the song was added (search box or link form).
   */
  function setResult(kind, text, extra, anchor) {
    if (anchor) anchor.after(resultEl);
    resultEl.textContent = '';
    if (!text) { resultEl.className = 'result hidden'; return; }
    resultEl.className = `result ${kind}`;
    if (kind === 'pending') resultEl.append(text + ' ', el('span', 'spinner'));
    else resultEl.textContent = text;
    if (extra) resultEl.append(extra);
  }

  // ---------- Adding a song (search result or pasted link) ----------
  let addingVideoId = null;

  /** POST /api/songs. `song` is { videoId } or { url }. Returns true if it was added. */
  async function addSong(song, anchor) {
    const name = nameInput.value.trim();
    if (!name || submitting) return false;
    submitting = true;
    addingVideoId = song.videoId || null;
    updateResultButtons();
    renderStatus();
    try {
      const res = await fetch('/api/songs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, clientId, ...song }),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        lastAdded = { id: body.id, title: body.title };
        if (body.check === 'ok') setResult('ok', `✅ Tested and ready! You're #${body.position} in line.`, null, anchor);
        else setResult('pending', 'Added! Checking it plays on the TV…', null, anchor);
        resultEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        return true;
      }
      setResult('bad', '❌ ' + (body.error || 'Something went wrong. Try again.'), body.searchUrl ? searchButton(body.searchUrl) : null, anchor);
      resultEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch {
      setResult('bad', '❌ ' + MSG.offline, null, anchor);
    } finally {
      submitting = false;
      addingVideoId = null;
      updateResultButtons();
      renderStatus();
    }
    return false;
  }

  // ---------- "Add your name first 🙂" (keeps the chosen song) ----------
  let pendingSong = null; // a search result waiting for the guest's name

  function renderNameHint() {
    const hint = $('name-hint');
    hint.classList.toggle('hidden', !pendingSong);
    if (!pendingSong) return;
    const go = $('name-go');
    go.textContent = `Add “${pendingSong.cleanTitle || pendingSong.title}”`;
    go.disabled = !nameInput.value.trim() || submitting;
  }

  async function addPending() {
    if (!pendingSong || !nameInput.value.trim()) return;
    const song = pendingSong;
    pendingSong = null;
    renderNameHint();
    nameInput.blur();
    await addSong({ videoId: song.videoId }, qInput);
  }

  $('name-go').addEventListener('click', addPending);
  nameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && pendingSong) { e.preventDefault(); addPending(); }
  });

  function onResultAdd(r) {
    if (!nameInput.value.trim()) {
      pendingSong = r;
      renderNameHint();
      nameInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
      nameInput.focus({ preventScroll: true });
      return;
    }
    addSong({ videoId: r.videoId }, qInput);
  }

  // ---------- Search results ----------
  const resultButtons = { results: [], 'yt-results': [] }; // list id → [{ videoId, btn }]

  function buttonState(videoId) {
    const queued = queuedWith(videoId);
    if (queued.some((e) => e.mine)) return { label: 'Already in the queue', disabled: true, cls: 'queued' };
    if (queued.length && state && !state.testMode) return { label: 'In the queue', disabled: true, cls: 'queued' };
    if (addingVideoId === videoId) return { label: 'Adding…', disabled: true, cls: '' };
    return { label: 'Add', disabled: submitting, cls: '' };
  }

  function updateResultButtons() {
    for (const { videoId, btn } of Object.values(resultButtons).flat()) {
      const s = buttonState(videoId);
      btn.textContent = s.label;
      btn.disabled = s.disabled;
      btn.classList.toggle('queued', s.cls === 'queued');
      btn.classList.toggle('btn-primary', s.cls !== 'queued');
    }
  }

  function renderResultList(list, results) {
    const buttons = resultButtons[list.id] = [];
    list.textContent = '';
    for (const r of results) {
      const li = el('li', 'result-row');
      const img = el('img');
      img.src = r.thumbnail || `https://i.ytimg.com/vi/${r.videoId}/mqdefault.jpg`;
      img.alt = '';
      img.loading = 'lazy';
      const meta = el('div', 'meta');
      const title = el('div', 'title', r.cleanTitle || r.title);
      if (r.cleanTitle && r.cleanTitle !== r.title) title.title = r.title;
      const sub = [r.channel, fmtDuration(r.duration)].filter(Boolean).join(' · ');
      meta.append(title, el('div', 'sub', sub));
      const btn = el('button', 'btn btn-primary add', 'Add');
      btn.type = 'button';
      btn.addEventListener('click', () => onResultAdd(r));
      buttons.push({ videoId: r.videoId, btn });
      li.append(img, meta, btn);
      list.append(li);
    }
    updateResultButtons();
  }

  // ---------- Catalogue search (as you type) ----------
  let query = '';          // the query the catalogue results are for
  let searchToken = 0;
  let searchTimer = null;
  let catalogReady = true;
  let searched = false;     // got catalogue results for `query`
  let ytQuery = null;       // the query the YouTube results are for
  let ytUsedUp = false;
  let ytBusy = false;

  function setMsg(id, text) {
    const p = $(id);
    p.textContent = text || '';
    p.classList.toggle('hidden', !text);
  }

  function renderSearchChrome() {
    const long = query.length >= 2;
    const yt = state?.search?.youtube;
    const ytAvailable = !!yt?.enabled && !ytUsedUp && (yt.remaining ?? 0) > 0;

    if (!long) setMsg('search-msg', '');
    else if (!catalogReady) setMsg('search-msg', MSG.notSetUp);
    else if (searched && !$('results').children.length) setMsg('search-msg', MSG.noMatches);
    else setMsg('search-msg', '');

    ytBtn.classList.toggle('hidden', !(long && ytAvailable && ytQuery !== query));
    ytBtn.disabled = ytBusy;
    $('yt-left').textContent = ytBusy ? '' : `(${yt?.remaining ?? 0} left today)`;
    ytBtn.firstChild.textContent = ytBusy ? 'Searching YouTube… ' : 'Not here? Search all of YouTube ';

    const showYt = ytQuery === query && long;
    $('yt-heading').classList.toggle('hidden', !showYt);
    $('yt-results').classList.toggle('hidden', !showYt);
  }

  async function runSearch() {
    const q = query;
    const t = ++searchToken;
    if (q.length < 2) {
      searched = false;
      renderResultList($('results'), []);
      return renderSearchChrome();
    }
    try {
      const res = await fetch('/api/search?q=' + encodeURIComponent(q));
      const body = await res.json();
      if (t !== searchToken) return; // the guest kept typing
      catalogReady = body.catalogReady !== false;
      searched = true;
      renderResultList($('results'), body.results || []);
    } catch {
      if (t !== searchToken) return;
      searched = false;
      setMsg('search-msg', MSG.offline);
      return;
    }
    renderSearchChrome();
  }

  qInput.addEventListener('input', () => {
    query = qInput.value.trim();
    if (ytQuery !== query) setMsg('yt-msg', '');
    clearTimeout(searchTimer);
    if (query.length < 2) { runSearch(); return; }
    searchTimer = setTimeout(runSearch, 200);
  });
  qInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); clearTimeout(searchTimer); runSearch(); qInput.blur(); }
  });

  // ---------- Live YouTube search (only on a tap, plan 7.7) ----------
  function ytUsedUpNow(message) {
    ytUsedUp = true;
    setMsg('yt-msg', message || "Today's YouTube searches are used up — paste a link instead");
    paste.open = true;
    renderSearchChrome();
    paste.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  ytBtn.addEventListener('click', async () => {
    const q = query;
    if (q.length < 2 || ytBusy) return;
    ytBusy = true;
    setMsg('yt-msg', '');
    renderSearchChrome();
    try {
      const res = await fetch(`/api/ytsearch?q=${encodeURIComponent(q)}&clientId=${encodeURIComponent(clientId)}`);
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        if (q === query) {
          ytQuery = q;
          renderResultList($('yt-results'), body.results || []);
          if (!body.results?.length) setMsg('yt-msg', 'YouTube found nothing for that. Try different words?');
        }
      } else if (body.usedUp) {
        ytUsedUpNow(body.error);
      } else {
        setMsg('yt-msg', body.error || "YouTube search didn't work just now — try again.");
      }
    } catch {
      setMsg('yt-msg', MSG.offline);
    } finally {
      ytBusy = false;
      renderSearchChrome();
    }
  });

  // ---------- Link lookup ----------
  let debounce = null;

  function resetLink() {
    token++;
    link = { kind: 'none' };
    showPreview(null);
    renderStatus();
  }

  async function checkLink() {
    const raw = urlInput.value.trim();
    const t = ++token;
    if (!raw) return resetLink();

    const videoId = extractVideoId(raw);
    if (!videoId) {
      link = { kind: 'notLink' };
      showPreview(null);
      return renderStatus(); // instant, no network call
    }

    link = { kind: 'looking', videoId };
    showPreview(null);
    renderStatus();

    try {
      const res = await fetch('/api/lookup?url=' + encodeURIComponent(raw));
      const body = await res.json().catch(() => ({}));
      if (t !== token) return; // a newer link was pasted meanwhile
      if (!res.ok) {
        const kind = res.status === 422 ? 'blocked' : res.status === 404 ? 'notFound' : res.status === 400 ? 'notLink' : 'error';
        link = { kind, videoId, error: body.error || 'Something went wrong. Try again.' };
        return renderStatus();
      }
      link = { kind: 'found', videoId, title: body.title };
      showPreview(body);
      renderStatus();
    } catch {
      if (t !== token) return;
      link = { kind: 'error', videoId, error: MSG.offline };
      renderStatus();
    }
  }

  urlInput.addEventListener('input', () => {
    clearTimeout(debounce);
    if (!urlInput.value.trim()) { resetLink(); return; }
    debounce = setTimeout(checkLink, 400);
  });

  nameInput.addEventListener('input', () => {
    store.set('karaoke.name', nameInput.value.trim());
    renderStatus();
    renderNameHint();
  });

  $('song-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (addBtn.disabled) return;
    addBtn.textContent = 'Adding…';
    const added = await addSong({ url: urlInput.value.trim() }, $('result-anchor'));
    addBtn.textContent = 'Add my song';
    if (added) {
      urlInput.value = '';
      resetLink();
    }
  });

  // ---------- Removed-song cards (stay until dismissed) ----------
  const NOTICE_KEY = 'karaoke.removedNotices';
  let removedNotices = [];
  try { removedNotices = JSON.parse(store.get(NOTICE_KEY) || '[]'); } catch { removedNotices = []; }

  function saveNotices() { store.set(NOTICE_KEY, JSON.stringify(removedNotices.slice(-10))); }

  function renderNotices() {
    const box = $('notices');
    box.textContent = '';
    for (const n of removedNotices) {
      const card = el('div', 'card notice-card');
      card.append(el('div', 'notice-title', `❌ "${n.title}" was taken out of the queue`));
      const p = el('p', 'notice-text');
      p.append(el('strong', '', n.headline || 'It won\'t play on the TV.'));
      if (n.detail) p.append(' ' + n.detail);
      card.append(p);
      const actions = el('div', 'notice-actions');
      if (n.searchUrl) actions.append(searchButton(n.searchUrl));
      const ok = el('button', 'btn', 'OK');
      ok.type = 'button';
      ok.addEventListener('click', () => {
        removedNotices = removedNotices.filter((x) => x.entryId !== n.entryId);
        saveNotices();
        socket.emit('guest:dismiss', { entryId: n.entryId });
        renderNotices();
      });
      actions.append(ok);
      card.append(actions);
      box.append(card);
    }
  }

  function onNotice(n) {
    if (!n?.entryId) return;
    const isLast = lastAdded?.id === n.entryId;
    if (n.kind === 'removed') {
      if (!removedNotices.some((x) => x.entryId === n.entryId)) {
        removedNotices.push(n);
        saveNotices();
        renderNotices();
      }
      if (isLast) { setResult('', ''); lastAdded = null; }
      $('notices').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else if (isLast && n.kind === 'ok') {
      setResult('ok', '✅ ' + n.message);
    } else if (isLast && n.kind === 'warning') {
      setResult('warn', '⚠️ ' + n.message);
    }
  }

  // ---------- Running order ----------
  async function removeSong(id, btn) {
    btn.disabled = true;
    try {
      const res = await fetch('/api/songs/' + encodeURIComponent(id), {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setResult('bad', '❌ ' + (body.error || "Couldn't remove that song."));
        btn.disabled = false;
      } else if (lastAdded?.id === id) {
        setResult('', '');
        lastAdded = null;
      }
    } catch {
      btn.disabled = false;
    }
  }

  const CHECK_LABEL = { pending: '⏳ Checking…', ok: '✅ Ready', unchecked: '⚠️ Not tested' };

  function renderQueue() {
    $('test-bar').classList.toggle('hidden', !state.testMode);

    const now = $('now');
    now.textContent = '';
    if (state.current) {
      const img = el('img'); img.src = state.current.thumbnail; img.alt = '';
      const info = el('div');
      info.append(el('div', 'who', state.current.name), el('div', 'what', state.current.title));
      now.append(img, info);
      now.className = 'now';
    } else {
      now.className = '';
      now.append(el('p', 'empty', state.phase === 'holding' || (state.phase === 'paused' && state.queue.length)
        ? 'Getting ready for the next singer…'
        : 'Nobody right now.'));
    }

    const list = $('queue');
    list.textContent = '';
    state.queue.forEach((e, i) => {
      const li = el('li', e.mine ? 'mine' : '');
      const info = el('div', 'info');
      const who = el('div', 'who', e.name + (e.mine ? ' (you)' : ''));
      if (e.mine) who.append(' ', el('span', `check-badge check-${e.check}`, CHECK_LABEL[e.check] || ''));
      info.append(who, el('div', 'what', e.title));
      li.append(el('span', 'pos', String(i + 1)), info);
      if (e.mine) {
        const actions = el('div', 'actions');
        const btn = el('button', 'btn btn-small', 'Remove');
        btn.type = 'button';
        btn.addEventListener('click', () => removeSong(e.id, btn));
        actions.append(btn);
        li.append(actions);
      }
      list.append(li);
    });
    $('queue-empty').classList.toggle('hidden', state.queue.length > 0);

    // If we missed the notice for the song we just added (e.g. reconnect), catch up from state.
    if (lastAdded) {
      const e = state.queue.find((x) => x.id === lastAdded.id);
      if (e && e.check === 'ok' && !resultEl.classList.contains('ok')) {
        setResult('ok', `✅ Tested and ready! You're #${state.queue.indexOf(e) + 1} in line.`);
      } else if (e && e.check === 'unchecked' && !resultEl.classList.contains('warn')) {
        setResult('warn', "⚠️ Added! We couldn't test it, but it'll probably work.");
      }
    }
    tick();
  }

  function tick() {
    const c = $('next-countdown');
    if (!state) return;
    if (state.phase === 'holding' && state.holdingEndsAt) {
      c.textContent = 'in ' + fmt(state.holdingEndsAt - (Date.now() + clockOffset));
    } else if (state.phase === 'paused') {
      c.textContent = '(paused)';
    } else {
      c.textContent = '';
    }
  }
  setInterval(tick, 250);

  // ---------- Socket ----------
  let firstState = true;
  const socket = io({ auth: { clientId } });
  socket.on('connect', () => socket.emit('guest:hello', { clientId }));
  socket.on('state', (s) => {
    state = s;
    clockOffset = s.serverTime - Date.now();
    const search = s.search || {};
    catalogReady = !!search.catalog?.ready;
    if (firstState) {
      firstState = false;
      // No song list and no YouTube search: the link box is the only way in.
      if (!catalogReady && !search.youtube?.enabled) paste.open = true;
    }
    renderQueue();
    renderStatus();       // limits/duplicates may have changed
    updateResultButtons(); // "Already in the queue"
    renderSearchChrome();
  });
  socket.on('guest:notice', onNotice);
  socket.on('connect_error', () => {
    $('now').textContent = "Can't reach the karaoke server. Check you're on the party Wi-Fi.";
  });

  renderNotices();
  renderStatus();
  renderSearchChrome();
})();

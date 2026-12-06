// Host control page.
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
  const session = {
    get(k) { try { return sessionStorage.getItem(k); } catch { return null; } },
    set(k, v) { try { sessionStorage.setItem(k, v); } catch { /* ignore */ } },
    del(k) { try { sessionStorage.removeItem(k); } catch { /* ignore */ } },
  };

  let state = null;
  let clockOffset = 0;
  let authed = false;

  const socket = io();

  // ---------- Auth ----------
  function auth(pin, fromSaved) {
    socket.emit('admin:auth', { pin }, (r = {}) => {
      if (r.ok) {
        authed = true;
        session.set('karaoke.adminPin', pin);
        $('pin-view').classList.add('hidden');
        $('admin-view').classList.remove('hidden');
        $('pin-error').textContent = '';
        if (state) render();
        return;
      }
      authed = false;
      session.del('karaoke.adminPin');
      $('admin-view').classList.add('hidden');
      $('pin-view').classList.remove('hidden');
      if (r.locked) $('pin-error').textContent = `Too many wrong PINs. Try again in ${r.retryIn} s.`;
      else if (!fromSaved) $('pin-error').textContent = `Wrong PIN. ${r.triesLeft} ${r.triesLeft === 1 ? 'try' : 'tries'} left.`;
    });
  }

  $('pin-view').addEventListener('submit', (e) => {
    e.preventDefault();
    const pin = $('pin').value.trim();
    if (pin) auth(pin, false);
    $('pin').value = '';
  });

  // Re-authenticate on every (re)connect: the server forgets on disconnect.
  socket.on('connect', () => {
    const saved = session.get('karaoke.adminPin');
    if (saved) auth(saved, true);
  });

  const send = (event, payload) => {
    if (!authed) return;
    socket.emit('admin:' + event, payload);
  };

  // ---------- Controls ----------
  $('skip').addEventListener('click', () => send('skip'));
  $('start-now').addEventListener('click', () => send('startNow'));
  $('add-time').addEventListener('click', () => send('addTime', { seconds: 30 }));
  $('pause').addEventListener('click', () => send(state?.phase === 'paused' ? 'resume' : 'pause'));
  $('clear').addEventListener('click', () => {
    if (!state?.queue.length) return;
    if (confirm(`Remove all ${state.queue.length} queued songs?`)) send('clearQueue');
  });
  $('hold-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = Number($('hold').value);
    if (Number.isFinite(v)) send('setHoldSeconds', { seconds: v });
    $('hold').blur();
  });

  const toggle = $('test-toggle');
  const flipTest = () => send('setTestMode', { on: !state?.testMode });
  toggle.addEventListener('click', flipTest);
  toggle.addEventListener('keydown', (e) => {
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); flipTest(); }
  });

  $('setup-dismiss').addEventListener('click', () => send('clearSetupError'));

  // ---------- Rendering ----------
  const CHECK_ICON = { ok: '✅', pending: '⏳', unchecked: '⚠️', removed: '❌' };
  const openDetails = new Set(); // entry ids whose check reason is expanded

  function checkText(e) {
    if (e.check === 'pending') return state.testing === e.id ? 'Testing on the TV PC now…' : 'Waiting to be tested on the TV PC.';
    const code = e.checkCode != null ? ` · code ${e.checkCode}` : '';
    return `${e.checkReason || 'No result'}${code}`;
  }

  function songInfo(e, opts = {}) {
    const info = el('div', 'info');
    const who = el('div', 'who', e.name);
    if (opts.checkIcon && e.check) {
      const b = el('button', 'check-icon', CHECK_ICON[e.check] || '❔');
      b.type = 'button';
      b.title = 'Show playback-test result';
      b.setAttribute('aria-label', `Playback test: ${checkText(e)}`);
      b.addEventListener('click', () => {
        if (openDetails.has(e.id)) openDetails.delete(e.id); else openDetails.add(e.id);
        render();
      });
      who.append(' ', b);
      if (state.testing === e.id) who.append(' ', el('span', 'testing-now', 'testing…'));
    }
    info.append(who, el('div', 'what', e.title));
    if (opts.reason) info.append(el('div', 'check-detail', opts.reason));
    else if (opts.checkIcon && openDetails.has(e.id)) info.append(el('div', 'check-detail', checkText(e)));
    return info;
  }

  function iconBtn(label, title, onClick, disabled) {
    const b = el('button', 'btn btn-icon', label);
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.disabled = !!disabled;
    b.addEventListener('click', onClick);
    return b;
  }

  function render() {
    if (!authed || !state) return;
    const { phase } = state;

    $('setup-banner').classList.toggle('hidden', !state.setupError);
    toggle.classList.toggle('on', state.testMode);
    toggle.setAttribute('aria-checked', String(state.testMode));

    const phaseLabel = phase === 'paused' ? `paused (${state.pausedFrom || '—'})` : phase;
    $('phase').textContent = phaseLabel;
    $('phase').className = `phase phase-${phase}`;
    $('tv-state').textContent = state.displayConnected ? '📺 TV connected' : '📺 TV not connected';
    $('tv-state').classList.toggle('off', !state.displayConnected);

    const cur = $('current');
    cur.textContent = '';
    if (state.current) {
      cur.append(el('strong', '', 'Now: '), `${state.current.name} — ${state.current.title}`);
    } else if (state.queue[0] && (phase === 'holding' || state.pausedFrom === 'holding')) {
      cur.append(el('strong', '', 'Up next: '), `${state.queue[0].name} — ${state.queue[0].title}`);
    } else {
      cur.append(el('span', 'empty', 'Nothing playing.'));
    }

    const effective = phase === 'paused' ? state.pausedFrom : phase;
    $('pause').textContent = phase === 'paused' ? '▶ Resume' : '⏸ Pause';
    $('pause').disabled = !(phase === 'paused' || phase === 'holding' || phase === 'playing');
    $('start-now').disabled = effective !== 'holding';
    $('add-time').disabled = effective !== 'holding';
    $('skip').disabled = !(effective === 'playing' || (effective === 'holding' && state.queue.length));
    if (document.activeElement !== $('hold')) $('hold').value = state.holdSeconds;

    // Queue
    const q = $('queue');
    q.textContent = '';
    state.queue.forEach((e, i) => {
      const li = el('li');
      const actions = el('div', 'actions');
      actions.append(
        iconBtn('↑', 'Move up', () => send('move', { id: e.id, toIndex: i - 1 }), i === 0),
        iconBtn('↓', 'Move down', () => send('move', { id: e.id, toIndex: i + 1 }), i === state.queue.length - 1),
        iconBtn('✕', 'Remove', () => send('remove', { id: e.id })),
      );
      li.append(el('span', 'pos', String(i + 1)), songInfo(e, { checkIcon: true }), actions);
      q.append(li);
    });

    // Removed tonight (newest first)
    const rm = $('removed');
    rm.textContent = '';
    [...state.removed].reverse().forEach((e) => {
      const li = el('li');
      const code = e.checkCode != null ? ` (code ${e.checkCode})` : '';
      li.append(el('span', 'pos', '❌'), songInfo(e, { reason: `${e.checkReason || 'Removed'}${code}` }));
      rm.append(li);
    });
    $('removed-count').textContent = state.removed.length;
    $('removed-empty').classList.toggle('hidden', state.removed.length > 0);
    $('queue-count').textContent = state.queue.length;
    $('queue-empty').classList.toggle('hidden', state.queue.length > 0);
    $('clear').disabled = state.queue.length === 0;

    // History (newest first)
    const h = $('history');
    h.textContent = '';
    [...state.history].reverse().forEach((e, i) => {
      const li = el('li', e.error ? 'flag-error' : e.skipped ? 'flag-skipped' : '');
      li.append(el('span', 'pos', String(state.history.length - i)), songInfo(e));
      h.append(li);
    });
    $('history-count').textContent = state.history.length;
    $('history-empty').classList.toggle('hidden', state.history.length > 0);

    renderSongList();
    tick();
  }

  // Song list panel (plan 7.6–7.7, 8.3)
  function renderSongList() {
    const box = $('songlist');
    box.textContent = '';
    const cat = state.search?.catalog || {};
    const yt = state.search?.youtube || {};
    const code = (t) => el('code', '', t);

    if (cat.ready) {
      box.append(el('div', 'big', `${cat.count.toLocaleString()} songs`));
      const chans = (cat.channels || []).map((c) => `${c.title} (${Number(c.count).toLocaleString()})`).join(' · ');
      if (chans) box.append(el('div', 'songlist-channels', chans));
      const days = cat.ageDays;
      const age = days == null ? 'Age unknown' : days === 0 ? 'Downloaded today' : `Downloaded ${days} day${days === 1 ? '' : 's'} ago`;
      box.append(el('div', '', age));
      if (cat.stale) {
        const w = el('div', 'songlist-warn', `Song list is ${days} days old — run `);
        w.append(code('npm run catalog'));
        box.append(w);
      }
    } else {
      const w = el('div', 'songlist-warn', 'No song list yet. Guests can only paste links or use live YouTube search. Run ');
      w.append(code('npm run catalog'), ' on the PC.');
      box.append(w);
    }

    box.append(el('div', yt.enabled ? 'big' : '', yt.enabled
      ? `YouTube searches left today: ${yt.remaining} / ${yt.limit}`
      : 'Live YouTube search is off (no YOUTUBE_API_KEY in .env).'));
  }

  // Channels behind live YouTube search picks, with "Add channel to library"
  let channels = [];
  const adding = new Map(); // channelId → error text, or '' while the request runs
  const blocking = new Set(); // channelIds with a block/unblock request running

  function renderChannels() {
    const list = $('channels');
    list.textContent = '';
    for (const c of channels) {
      const li = el('li');
      const info = el('div', 'info');
      const name = el('a', 'who', c.title || c.id);
      name.href = c.handle ? `https://www.youtube.com/${c.handle}` : `https://www.youtube.com/channel/${c.id}`;
      name.target = '_blank';
      name.rel = 'noopener';
      const stats = [`${c.queued} song${c.queued === 1 ? '' : 's'} picked`];
      if (c.ok) stats.push(`✅ ${c.ok} played OK`);
      if (c.blocked) stats.push(`❌ ${c.blocked} blocked`);
      info.append(name, el('div', 'what', stats.join(' · ')));
      if (c.lastSong) info.append(el('div', 'check-detail', `Last: ${c.lastSong}`));
      if (c.onBlockList) {
        info.append(el('div', 'check-detail', '🚫 Blocked: hidden from search, and guests can’t queue its songs.'));
      } else if (c.blocked >= 2 && !c.ok) {
        info.append(el('div', 'songlist-warn', 'Its songs have never played on the TV. Block it?'));
      }
      const err = adding.get(c.id);
      if (err) info.append(el('div', 'songlist-warn', err));

      const actions = el('div', 'actions');
      const blockBtn = el('button', c.onBlockList ? 'btn btn-small' : 'btn btn-small btn-danger',
        blocking.has(c.id) ? '…' : c.onBlockList ? 'Unblock' : 'Block');
      blockBtn.type = 'button';
      blockBtn.disabled = blocking.has(c.id);
      blockBtn.addEventListener('click', () => {
        if (!authed) return;
        blocking.add(c.id);
        adding.delete(c.id);
        renderChannels();
        socket.timeout(10000).emit('admin:blockChannel', { channelId: c.id, block: !c.onBlockList }, (timeoutErr, r = {}) => {
          blocking.delete(c.id);
          if (timeoutErr || !r.ok) adding.set(c.id, timeoutErr ? 'No reply from the server. Try again.' : r.error || "Couldn't change it.");
          renderChannels();
        });
      });

      if (c.onBlockList) {
        // A blocked channel can't be added to the library: unblock it first.
      } else if (c.status === 'library') {
        actions.append(el('span', 'channel-status', '📚 In library'));
      } else if (c.status === 'added') {
        const s = el('span', 'channel-status', '✔ Added — run ');
        s.append(el('code', '', 'npm run catalog'));
        actions.append(s);
      } else {
        const b = el('button', 'btn btn-small', adding.get(c.id) === '' ? 'Adding…' : 'Add channel to library');
        b.type = 'button';
        b.disabled = adding.get(c.id) === '';
        b.addEventListener('click', () => {
          if (!authed) return;
          adding.set(c.id, '');
          renderChannels();
          socket.timeout(20000).emit('admin:addCatalogChannel', { channelId: c.id }, (timeoutErr, r = {}) => {
            if (timeoutErr || !r.ok) adding.set(c.id, timeoutErr ? 'No reply from the server. Try again.' : r.error || "Couldn't add it.");
            else adding.delete(c.id);
            renderChannels();
          });
        });
        actions.append(b);
      }
      actions.append(blockBtn);
      li.append(info, actions);
      list.append(li);
    }
    $('channels-count').textContent = channels.length;
    $('channels-empty').classList.toggle('hidden', channels.length > 0);
  }

  socket.on('admin:channels', (list) => {
    channels = Array.isArray(list) ? list : [];
    renderChannels();
  });

  function tick() {
    if (!state || !authed) return;
    const c = $('count');
    let remaining = null;
    if (state.phase === 'holding' && state.holdingEndsAt) remaining = state.holdingEndsAt - (Date.now() + clockOffset);
    else if (state.phase === 'paused' && state.pausedFrom === 'holding') remaining = state.pausedRemainingMs;
    c.classList.toggle('hidden', remaining == null);
    if (remaining != null) c.textContent = fmt(remaining);
  }
  setInterval(tick, 250);

  socket.on('state', (s) => {
    state = s;
    clockOffset = s.serverTime - Date.now();
    render();
  });

  $('pin').focus();
})();

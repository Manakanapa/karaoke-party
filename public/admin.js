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

    tick();
  }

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

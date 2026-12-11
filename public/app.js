// Music dashboard client. No framework; everything user-supplied goes through textContent.
'use strict';

const $ = (id) => document.getElementById(id);
const TOKEN_KEY = 'musicbot-token';

let token = null;
let ws = null;
let state = null;
let stateAt = 0; // local time the state arrived
let rid = 0;
const waiting = new Map();
let retry = 0;
let seeking = false;
let volumeDragging = false;
let lastResults = [];

// ------------------------------------------------------------------ helpers

function fmt(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children) if (c) e.append(c);
  return e;
}

const safeImg = (url) => (typeof url === 'string' && url.startsWith('https://') ? url : null);

function toast(text, type = 'info') {
  const t = el('div', { class: `toast ${type}`, text });
  $('toasts').append(t);
  setTimeout(() => t.classList.add('out'), type === 'error' ? 6000 : 3500);
  setTimeout(() => t.remove(), type === 'error' ? 6600 : 4100);
}

function gate(text) {
  $('app').hidden = true;
  $('gate').hidden = false;
  $('gate-text').textContent = text;
}

// ------------------------------------------------------------------ connection

function readToken() {
  const m = location.hash.match(/[#&]t=([\w.-]+)/);
  if (m) {
    localStorage.setItem(TOKEN_KEY, m[1]);
    history.replaceState(null, '', location.pathname);
    return m[1];
  }
  return localStorage.getItem(TOKEN_KEY);
}

function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws`);
  ws.onopen = () => ws.send(JSON.stringify({ op: 'auth', token }));
  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.type === 'auth') {
      if (!msg.ok) {
        localStorage.removeItem(TOKEN_KEY);
        token = null;
        gate(msg.error);
        return;
      }
      retry = 0;
      $('conn').className = 'dot on';
      $('me-name').textContent = msg.user.name;
      const av = safeImg(msg.user.avatar);
      $('me-avatar').hidden = !av;
      if (av) $('me-avatar').src = av;
      $('gate').hidden = true;
      $('app').hidden = false;
    } else if (msg.type === 'state') {
      state = msg.state;
      stateAt = Date.now();
      render();
    } else if (msg.type === 'result') {
      const w = waiting.get(msg.rid);
      if (w) {
        waiting.delete(msg.rid);
        msg.ok ? w.resolve(msg.data) : w.reject(new Error(msg.error));
      }
    } else if (msg.type === 'notice') {
      toast(msg.notice.text.replace(/\*\*/g, ''), msg.notice.type);
    }
  };
  ws.onclose = () => {
    $('conn').className = 'dot';
    for (const w of waiting.values()) w.reject(new Error('Connection lost.'));
    waiting.clear();
    if (!token) return;
    const delay = Math.min(15000, 1000 * 2 ** retry++);
    setTimeout(connect, delay);
  };
}

function op(name, args = {}) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return reject(new Error('Not connected.'));
    const id = ++rid;
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify({ op: name, rid: id, ...args }));
    setTimeout(() => {
      if (waiting.delete(id)) reject(new Error('No answer from the bot.'));
    }, 60000);
  });
}

const act = (name, args) => op(name, args).catch((e) => toast(e.message, 'error'));

// ------------------------------------------------------------------ rendering

function position() {
  const c = state?.current;
  if (!c) return 0;
  let p = c.position || 0;
  if (state.status === 'playing') p += (Date.now() - stateAt) / 1000;
  return c.duration ? Math.min(p, c.duration) : p;
}

function trackMeta(t) {
  const bits = [];
  const who = t.artist || t.channel;
  if (who) bits.push(who);
  bits.push(t.isLive ? 'LIVE' : t.duration ? fmt(t.duration) : '?:??');
  if (t.autoplay) bits.push('autoplay');
  else if (t.requestedBy) bits.push(`by ${t.requestedBy}`);
  return bits.join(' · ');
}

function render() {
  const s = state;
  if (!s) return;
  $('guild-name').textContent = s.guildName;
  const gi = safeImg(s.guildIcon);
  $('guild-icon').hidden = !gi;
  if (gi) $('guild-icon').src = gi;
  $('voice').textContent = s.voiceChannel ? `🔊 ${s.voiceChannel.name}` : 'Not in a voice channel';
  document.title = s.current ? `${s.current.title} · Music` : 'Music';

  // Now playing
  const c = s.current;
  const art = safeImg(c?.thumbnail);
  $('art').hidden = !art;
  $('art-empty').hidden = Boolean(art);
  if (art && $('art').src !== art) $('art').src = art;
  const statusText = {
    idle: 'Nothing playing',
    loading: 'Loading…',
    playing: 'Now playing',
    paused: s.pausedBy === 'alone' ? 'Paused · everyone left' : 'Paused',
  }[s.status];
  $('now-status').textContent = statusText;
  $('now-title').textContent = c ? c.title : 'Add a song to get started';
  if (c?.url) $('now-title').href = c.url;
  else $('now-title').removeAttribute('href');
  $('now-sub').textContent = c ? trackMeta(c) : '';
  const note = c?.substitute
    ? `Playing a different upload (“${c.substitute.title}”${c.substitute.channel ? ` by ${c.substitute.channel}` : ''}) because the original ${c.substitute.reason || 'would not play'}.`
    : '';
  $('now-note').hidden = !note;
  $('now-note').textContent = note;

  const seekable = Boolean(c?.seekable && c.duration);
  $('seek').disabled = !seekable;
  $('seek').max = String(c?.duration || 100);
  $('dur').textContent = c ? (c.isLive ? 'LIVE' : fmt(c.duration)) : '0:00';
  tick();

  const has = Boolean(c);
  $('btn-toggle').textContent = s.status === 'playing' || s.status === 'loading' ? '⏸' : '▶';
  $('btn-toggle').disabled = !has || s.status === 'loading';
  $('btn-skip').disabled = !has && s.status !== 'loading';
  $('btn-back').disabled = !has && !s.history.length;
  $('btn-stop').disabled = !has && !s.voiceChannel;

  $('btn-loop').textContent = { off: '🔁 Loop: off', track: '🔂 Loop: song', queue: '🔁 Loop: queue' }[s.loop];
  $('btn-loop').classList.toggle('active', s.loop !== 'off');
  $('btn-autoplay').classList.toggle('active', s.autoplay);
  $('btn-autoplay').textContent = s.autoplay ? '📻 Autoplay: on' : '📻 Autoplay: off';
  $('btn-shuffle').disabled = s.queue.length < 2;
  if (!volumeDragging) {
    $('volume').value = String(s.volume);
    $('vol-val').textContent = `${s.volume}%`;
  }
  $('vol-icon').textContent = s.volume === 0 ? '🔇' : s.volume < 50 ? '🔉' : '🔊';

  renderQueue();
  renderHistory();
}

function tick() {
  if (!state) return;
  const p = position();
  $('pos').textContent = fmt(p);
  if (!seeking) $('seek').value = String(Math.floor(p));
  const pct = state.current?.duration ? (p / state.current.duration) * 100 : 0;
  $('seek').style.setProperty('--pct', `${pct}%`);
}

function renderQueue() {
  const q = state.queue;
  const list = $('queue');
  list.replaceChildren();
  const total = q.reduce((a, t) => a + (t.duration || 0), 0);
  $('queue-count').textContent = q.length ? `${q.length} song${q.length === 1 ? '' : 's'} · ${fmt(total)}` : '';
  $('queue-empty').hidden = q.length > 0;
  $('btn-clear').hidden = q.length === 0;

  q.forEach((t, i) => {
    const li = el(
      'li',
      { class: `item${t.autoplay ? ' auto' : ''}`, draggable: 'true', 'data-id': t.id },
      el('span', { class: 'handle', title: 'Drag to reorder', text: '⋮⋮' }),
      el('span', { class: 'idx', text: String(i + 1) }),
      thumb(t),
      el('div', { class: 'meta' }, el('div', { class: 'title', text: t.title, title: t.title }), el('div', { class: 'muted small', text: trackMeta(t) })),
      el(
        'div',
        { class: 'actions' },
        el('button', { class: 'ghost', title: 'Play now', 'aria-label': 'Play now', text: '▶', onclick: () => act('jump', { id: t.id }) }),
        i > 0 ? el('button', { class: 'ghost', title: 'Play next', 'aria-label': 'Play next', text: '⤒', onclick: () => act('playnext', { id: t.id }) }) : null,
        el('button', { class: 'ghost', title: 'Remove', 'aria-label': 'Remove', text: '✕', onclick: () => act('remove', { id: t.id }) }),
      ),
    );
    li.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/plain', t.id);
      e.dataTransfer.effectAllowed = 'move';
      li.classList.add('dragging');
    });
    li.addEventListener('dragend', () => li.classList.remove('dragging'));
    li.addEventListener('dragover', (e) => {
      e.preventDefault();
      li.classList.add('over');
    });
    li.addEventListener('dragleave', () => li.classList.remove('over'));
    li.addEventListener('drop', (e) => {
      e.preventDefault();
      li.classList.remove('over');
      const id = e.dataTransfer.getData('text/plain');
      if (id && id !== t.id) act('move', { id, to: i });
    });
    list.append(li);
  });
}

function renderHistory() {
  const h = state.history;
  const list = $('history');
  list.replaceChildren();
  $('history-empty').hidden = h.length > 0;
  for (const t of h) {
    list.append(
      el(
        'li',
        { class: 'item' },
        thumb(t),
        el('div', { class: 'meta' }, el('div', { class: 'title', text: t.title, title: t.title }), el('div', { class: 'muted small', text: trackMeta(t) })),
        el(
          'div',
          { class: 'actions' },
          el('button', {
            class: 'ghost',
            title: 'Add to the queue again',
            'aria-label': 'Add again',
            text: '＋',
            onclick: () => addQuery(t.url, false),
          }),
        ),
      ),
    );
  }
}

function thumb(t) {
  const src = safeImg(t.thumbnail);
  return src ? el('img', { class: 'thumb', src, alt: '', loading: 'lazy' }) : el('div', { class: 'thumb empty', text: '♪' });
}

// ------------------------------------------------------------------ adding songs

async function addQuery(query, next) {
  try {
    const data = await op('add', { query, next });
    toast(data?.text || 'Added.');
    return true;
  } catch (e) {
    toast(e.message, 'error');
    return false;
  }
}

function showResults(results) {
  lastResults = results;
  const list = $('results');
  list.replaceChildren();
  list.hidden = false;
  if (!results.length) {
    list.append(el('li', { class: 'muted small empty', text: 'No results.' }));
    return;
  }
  results.forEach((r) => {
    const add = async (next) => {
      try {
        const data = await op('add', { result: r, next });
        toast(data?.text || 'Added.');
      } catch (e) {
        toast(e.message, 'error');
      }
    };
    list.append(
      el(
        'li',
        { class: 'item' },
        thumb(r),
        el('div', { class: 'meta' }, el('div', { class: 'title', text: r.title, title: r.title }), el('div', { class: 'muted small', text: [r.channel, r.isLive ? 'LIVE' : fmt(r.duration)].filter(Boolean).join(' · ') })),
        el(
          'div',
          { class: 'actions' },
          el('button', { class: 'ghost', title: 'Play next', text: 'Next', onclick: () => add(true) }),
          el('button', { class: 'primary small', title: 'Add to the end', text: 'Add', onclick: () => add(false) }),
        ),
      ),
    );
  });
}

// ------------------------------------------------------------------ wiring

function wire() {
  $('btn-toggle').onclick = () => act('toggle');
  $('btn-skip').onclick = () => act('skip');
  $('btn-back').onclick = () => act('back');
  $('btn-stop').onclick = () => {
    if (confirm('Stop, clear the queue and leave the voice channel?')) act('stop');
  };
  $('btn-loop').onclick = () => act('loop');
  $('btn-autoplay').onclick = () => act('autoplay', { enabled: !state?.autoplay });
  $('btn-shuffle').onclick = () => act('shuffle');
  $('btn-clear').onclick = () => {
    if (confirm('Remove every song from the queue?')) act('clear');
  };

  const seek = $('seek');
  seek.addEventListener('input', () => {
    seeking = true;
    $('pos').textContent = fmt(Number(seek.value));
  });
  seek.addEventListener('change', () => {
    seeking = false;
    act('seek', { seconds: Number(seek.value) });
  });

  const vol = $('volume');
  let volTimer = null;
  vol.addEventListener('input', () => {
    volumeDragging = true;
    $('vol-val').textContent = `${vol.value}%`;
    clearTimeout(volTimer);
    volTimer = setTimeout(() => act('volume', { volume: Number(vol.value) }), 150);
  });
  vol.addEventListener('change', () => {
    volumeDragging = false;
  });

  $('add-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('add-input');
    const q = input.value.trim();
    if (!q) return;
    input.disabled = true;
    const ok = await addQuery(q, $('add-next').checked);
    input.disabled = false;
    if (ok) {
      input.value = '';
      $('results').hidden = true;
    }
    input.focus();
  });

  $('btn-search').addEventListener('click', async () => {
    const q = $('add-input').value.trim();
    if (!q) return $('add-input').focus();
    if (/^https?:\/\//i.test(q)) return $('add-form').requestSubmit();
    $('btn-search').disabled = true;
    $('btn-search').textContent = 'Searching…';
    try {
      const data = await op('search', { query: q });
      showResults(data.results);
    } catch (e) {
      toast(e.message, 'error');
    } finally {
      $('btn-search').disabled = false;
      $('btn-search').textContent = 'Search';
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, button')) return;
    if (e.code === 'Space') {
      e.preventDefault();
      act('toggle');
    } else if (e.key === 'ArrowRight' && e.shiftKey) act('skip');
    else if (e.key === 'ArrowLeft' && e.shiftKey) act('back');
  });

  setInterval(() => {
    if (state?.status === 'playing') tick();
  }, 500);
}

// ------------------------------------------------------------------ start

token = readToken();
wire();
if (!token) gate('Open your personal link: type /dashboard in Discord.');
else connect();

// Shared helpers for player and dealer pages: API + polling, in-app sheets, the table, the action buttons.
const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (n) => Number(n).toLocaleString();
const STREET_NAME = { preflop: 'Preflop', flop: 'Flop', turn: 'Turn', river: 'River', showdown: 'Showdown', done: 'Hand over' };

// PWA: service workers only work in secure contexts (HTTPS / localhost); stay quiet elsewhere.
if ('serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

async function api(path, body) {
  const headers = { 'content-type': 'application/json' };
  const pin = localStorage.getItem('dealerPin');
  if (pin) headers['x-dealer-pin'] = pin;
  const opts = body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) };
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || res.statusText);
    err.status = res.status;
    throw err;
  }
  return data;
}

let toastTimer;
function toast(msg, isError) {
  let el = $('#toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  el.className = 'show' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = ''), 2500);
}

// Poll /api/state every second; onState is only called when something changed.
let lastStateJson = '';
let stateHandler = () => {};
let currentState = null;
function applyState(s) {
  const json = JSON.stringify(s);
  if (json === lastStateJson) return;
  lastStateJson = json;
  currentState = s;
  stateHandler(s);
}
function rerender() { if (currentState) stateHandler(currentState); }
function startPolling(onState) {
  stateHandler = onState;
  const tick = async () => {
    try {
      applyState(await api('/api/state'));
      document.body.classList.remove('offline');
    } catch {
      document.body.classList.add('offline');
    }
    setTimeout(tick, 1000);
  };
  tick();
}

// POST an action, show errors as a toast, and apply the returned state right away.
async function act(path, body, okMsg) {
  try {
    const r = await api(path, body);
    if (r.state) applyState(r.state);
    if (okMsg) toast(okMsg);
    return r;
  } catch (e) {
    if (e.status === 401 && typeof onUnauthorized === 'function') onUnauthorized();
    toast(e.message, true);
    return null;
  }
}

// ---------- in-app sheets (replace alert / confirm / prompt) ----------
// sheet.confirm({title, body, ok, cancel, danger}) -> Promise<boolean>
// sheet.choose({title, body, options: [{label, value, cls, sub, disabled}], empty}) -> Promise<value | null>
// sheet.amount({title, body, value, min, max, step, presets: [{label, value}], ok: string | (v) => string}) -> Promise<number | null>
const sheet = (() => {
  let closeCurrent = null;
  function open(cls, html, wire) {
    if (closeCurrent) closeCurrent(null);
    return new Promise((resolve) => {
      const back = document.createElement('div');
      back.className = 'sheet-back';
      back.innerHTML = `<div class="sheet ${cls}" role="dialog" aria-modal="true">${html}</div>`;
      const box = back.firstElementChild;
      const ctl = { box, key: null };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); done(null); } else if (ctl.key) ctl.key(e);
      };
      function done(v) {
        if (closeCurrent !== done) return;
        closeCurrent = null;
        document.removeEventListener('keydown', onKey, true);
        back.remove();
        resolve(v);
      }
      ctl.done = done;
      back.addEventListener('click', (e) => { if (e.target === back) done(null); });
      document.addEventListener('keydown', onKey, true);
      closeCurrent = done;
      document.body.appendChild(back);
      wire(ctl);
    });
  }
  const head = (o) => `<h2>${esc(o.title || '')}</h2>${o.body ? `<p>${esc(o.body)}</p>` : ''}`;

  function confirm(o) {
    return open('small', `${head(o)}
      <div class="sheet-btns">
        <button type="button" data-v="0">${esc(o.cancel || 'Cancel')}</button>
        <button type="button" data-v="1" class="${o.danger ? 'danger' : 'primary'}">${esc(o.ok || 'OK')}</button>
      </div>`, (c) => {
      c.box.addEventListener('click', (e) => { const b = e.target.closest('[data-v]'); if (b) c.done(b.dataset.v === '1'); });
      c.key = (e) => { if (e.key === 'Enter') { e.preventDefault(); c.done(true); } };
    }).then((v) => v === true);
  }

  function choose(o) {
    const opts = o.options || [];
    return open('choose', `${head(o)}
      ${opts.length ? `<div class="sheet-opts">${opts.map((x, i) => `<button type="button" data-i="${i}" class="${x.cls || ''}"${x.disabled ? ' disabled' : ''}>${esc(x.label)}${x.sub ? `<small>${esc(x.sub)}</small>` : ''}</button>`).join('')}</div>` : ''}
      ${o.empty && !opts.length ? `<p>${esc(o.empty)}</p>` : ''}
      <div class="sheet-btns"><button type="button" data-close>${esc(o.cancel || 'Close')}</button></div>`, (c) => {
      c.box.addEventListener('click', (e) => {
        if (e.target.closest('[data-close]')) return c.done(null);
        const b = e.target.closest('[data-i]');
        if (b && !b.disabled) c.done(opts[Number(b.dataset.i)].value);
      });
    });
  }

  // sheet.text({title, body, value, placeholder, max, ok}) -> Promise<string | null> (trimmed, never empty)
  function text(o) {
    return open('small', `<form data-f>${head(o)}
      <input data-t maxlength="${o.max || 20}" placeholder="${esc(o.placeholder || '')}" autocomplete="off" required>
      <div class="sheet-btns">
        <button type="button" data-close>${esc(o.cancel || 'Cancel')}</button>
        <button type="submit" class="primary">${esc(o.ok || 'OK')}</button>
      </div></form>`, (c) => {
      const input = $('[data-t]', c.box);
      input.value = o.value || '';
      $('[data-close]', c.box).addEventListener('click', () => c.done(null));
      $('[data-f]', c.box).addEventListener('submit', (e) => {
        e.preventDefault();
        const v = input.value.replace(/\s+/g, ' ').trim();
        if (v) c.done(v);
      });
      setTimeout(() => input.focus(), 50);
    });
  }

  function amount(o) {
    const min = o.min ?? 0, max = o.max ?? Infinity, step = o.step || 1;
    let v = Math.max(min, Math.min(max, o.value ?? min));
    let fresh = true; // the first digit typed replaces the shown value
    const presets = o.presets || [];
    const okText = () => (typeof o.ok === 'function' ? o.ok(v) : o.ok || 'OK');
    return open('amount', `
      <div class="amt-l">
        ${head(o)}
        <div class="amt-v"><button type="button" data-k="-" aria-label="Less">−</button><b data-v></b><button type="button" data-k="+" aria-label="More">+</button></div>
        <div class="amt-err" data-err></div>
        ${presets.length ? `<div class="amt-p">${presets.map((p, i) => `<button type="button" data-p="${i}">${esc(p.label)}</button>`).join('')}</div>` : ''}
        <div class="sheet-btns"><button type="button" data-close>Cancel</button><button type="button" data-ok class="${o.cls || (o.danger ? 'danger' : 'primary')}"></button></div>
      </div>
      <div class="keypad">${['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫'].map((key) => `<button type="button" data-k="${key}">${key}</button>`).join('')}</div>`, (c) => {
      const show = () => {
        $('[data-v]', c.box).textContent = fmt(v);
        $('[data-err]', c.box).textContent = '';
        $('[data-ok]', c.box).textContent = okText();
        c.box.querySelectorAll('[data-p]').forEach((b) => b.classList.toggle('on', presets[Number(b.dataset.p)].value === v));
      };
      const press = (key) => {
        if (key === '+') { v = Math.min(max, v + step); fresh = true; }
        else if (key === '-') { v = Math.max(min, v - step); fresh = true; }
        else if (key === 'C') { v = 0; fresh = false; }
        else if (key === '⌫') { v = fresh ? 0 : Math.floor(v / 10); fresh = false; }
        else { const next = (fresh ? 0 : v) * 10 + Number(key); if (next <= 1e9) v = next; fresh = false; }
        show();
      };
      const ok = () => {
        if (v < min || v > max) {
          $('[data-err]', c.box).textContent = v < min ? `At least ${fmt(min)}` : `At most ${fmt(max)}`;
          return;
        }
        c.done(v);
      };
      c.box.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        if (b.dataset.close !== undefined) return c.done(null);
        if (b.dataset.ok !== undefined) return ok();
        if (b.dataset.p !== undefined) { v = presets[Number(b.dataset.p)].value; fresh = true; return show(); }
        if (b.dataset.k) press(b.dataset.k);
      });
      c.key = (e) => {
        if (/^[0-9]$/.test(e.key)) press(e.key);
        else if (e.key === 'Backspace') press('⌫');
        else if (e.key === 'Enter') ok();
        else return;
        e.preventDefault();
      };
      show();
    });
  }
  return { confirm, choose, amount, text };
})();

// ---------- avatars ----------
const AV_COLORS = ['#e0675a', '#d9973a', '#c9b33b', '#5fae5c', '#3fa59a', '#4b8fd6', '#7c6fe0', '#b15fcf', '#d65f98', '#8a8f99'];
function avColor(name) {
  let h = 0;
  for (const ch of String(name).toLowerCase()) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return AV_COLORS[h % AV_COLORS.length];
}
const initial = (name) => esc([...String(name).trim()][0] || '?').toUpperCase();
const avatar = (name, cls = '') => `<span class="av ${cls}" style="--c:${avColor(name)}">${initial(name)}</span>`;

// ---------- table ----------
// Seated players are spread evenly along a stadium-shaped path (the rail) in seat order, starting at
// the bottom centre with o.meId (or the first seat) and going clockwise. Positions are computed in
// pixels from the real size of the table and the seats, and recomputed when the table resizes.
function renderTable(el, s, o = {}) {
  const h = s.hand;
  const active = !!(h && h.active);
  const inHand = new Map((h ? h.players : []).map((p) => [p.id, p]));
  const seated = s.players.filter((p) => p.seat !== null).sort((a, b) => a.seat - b.seat);
  const meIdx = seated.findIndex((p) => p.id === o.meId);
  const order = meIdx > 0 ? [...seated.slice(meIdx), ...seated.slice(0, meIdx)] : seated;
  const won = {};
  if (h && h.street === 'done' && h.pots) {
    for (const pot of h.pots) for (const [id, a] of Object.entries(pot.shares || {})) won[id] = (won[id] || 0) + a;
  }

  let html = '<div class="rail"><div class="felt"></div></div>';
  order.forEach((p, k) => {
    const x = inHand.get(p.id);
    const live = active && !!x;
    const out = (active && !x) || (!active && p.balance === 0);
    const cls = ['seat',
      active && h.toAct === p.id && 'toact', live && x.folded && 'folded', live && x.allIn && 'allin', out && 'out',
      p.id === o.meId && 'me', !active && won[p.id] && 'won',
    ].filter(Boolean).join(' ');
    const badge = live && x.allIn ? 'All-in' : live && x.folded ? 'Fold' : !active && won[p.id] ? `+${fmt(won[p.id])}` : out ? (p.balance ? 'Out' : 'No chips') : '';
    html += `<div class="${cls}" data-k="${k}" data-id="${p.id}">
      ${avatar(p.name)}
      <div class="pill"><span class="nm">${esc(p.name)}</span><span class="st"><i class="ci"></i>${fmt(live ? x.stack : p.balance)}</span></div>
      ${badge ? `<span class="badge">${esc(badge)}</span>` : ''}
    </div>`;
    if (live && x.bet > 0) html += `<div class="bet" data-k="${k}"><i class="ci"></i>${fmt(x.bet)}</div>`;
    if (s.button === p.seat) html += `<i class="dbtn" data-k="${k}" title="Dealer button">D</i>`;
  });

  let center;
  if (!seated.length) {
    center = `<div class="street">Waiting for players</div>`;
  } else if (!h) {
    center = `<div class="street">${s.handNo ? `Next: hand #${s.handNo + 1}` : 'No hand yet'}</div>
      <div class="pot">Blinds ${fmt(s.settings.smallBlind)} / ${fmt(s.settings.bigBlind)}</div>`;
  } else if (!active) {
    center = `<div class="street">Hand #${h.no} over</div>
      ${(h.result || []).slice(0, 3).map((r) => `<div class="res">${esc(r)}</div>`).join('')}`;
  } else {
    const pots = (h.potsView || []).filter((p) => !p.winners); // returned pots are back in stacks
    center = `<div class="street">${STREET_NAME[h.street]}</div>
      <div class="pot">Pot <b>${fmt(h.middle)}</b></div>
      ${pots.length > 1 ? `<div class="sides">${pots.map((p, i) => `<span>${i ? `Side ${i}` : 'Main'} ${fmt(p.amount)}</span>`).join('')}</div>` : ''}
      ${h.last ? `<div class="last">${esc(h.last)}</div>` : ''}`;
  }
  html += `<div class="center">${center}</div>`;
  el.innerHTML = html;
  el.dataset.n = order.length;
  el.classList.toggle('many', order.length > 6);
  layoutTable(el);
  if (!el._ro && window.ResizeObserver) {
    el._ro = new ResizeObserver(() => layoutTable(el));
    el._ro.observe(el);
  }
}

// Point at arc length t along a stadium path of size W x H centred at (cx, cy), starting at the
// bottom centre and going clockwise on screen (bottom, left, top, right).
function stadiumPoint(W, H, cx, cy, t) {
  const r = Math.min(W, H) / 2, sx = W - 2 * r, sy = H - 2 * r;
  const arc = (ax, ay, a0) => (len) => { const a = a0 + len / r; return [ax + r * Math.cos(a), ay + r * Math.sin(a)]; };
  const segs = [
    [sx / 2, (d) => [cx - d, cy + sy / 2 + r]],
    [(Math.PI / 2) * r, arc(cx - sx / 2, cy + sy / 2, Math.PI / 2)],
    [sy, (d) => [cx - sx / 2 - r, cy + sy / 2 - d]],
    [(Math.PI / 2) * r, arc(cx - sx / 2, cy - sy / 2, Math.PI)],
    [sx, (d) => [cx - sx / 2 + d, cy - sy / 2 - r]],
    [(Math.PI / 2) * r, arc(cx + sx / 2, cy - sy / 2, (3 * Math.PI) / 2)],
    [sy, (d) => [cx + sx / 2 + r, cy - sy / 2 + d]],
    [(Math.PI / 2) * r, arc(cx + sx / 2, cy + sy / 2, 0)],
    [sx / 2, (d) => [cx + sx / 2 - d, cy + sy / 2 + r]],
  ];
  const L = segs.reduce((a, [len]) => a + len, 0);
  let rest = ((t % L) + L) % L;
  for (const [len, at] of segs) {
    if (rest <= len) return at(rest);
    rest -= len;
  }
  return [cx, cy + H / 2];
}
const stadiumLength = (W, H) => { const r = Math.min(W, H) / 2; return 2 * (W - 2 * r) + 2 * (H - 2 * r) + 2 * Math.PI * r; };

function layoutTable(el) {
  const W0 = el.clientWidth, H0 = el.clientHeight;
  if (!W0 || !H0) return;
  const seats = [...el.querySelectorAll('.seat')];
  const n = seats.length;
  const sw = n ? seats[0].offsetWidth : 90, sh = n ? seats[0].offsetHeight : 60;
  // Seat centres run along the rail; the rail is inset so every seat stays inside the table box.
  const W = Math.max(40, W0 - sw), H = Math.max(40, H0 - sh);
  const cx = W0 / 2, cy = H0 / 2;
  const rail = $('.rail', el);
  const rw = 14; // rail thickness either side of the seat path
  Object.assign(rail.style, { left: `${cx - W / 2 - rw}px`, top: `${cy - H / 2 - rw}px`, width: `${W + 2 * rw}px`, height: `${H + 2 * rw}px` });
  const L = stadiumLength(W, H);
  const pts = seats.map((_, k) => stadiumPoint(W, H, cx, cy, (k * L) / n));
  seats.forEach((seat, k) => { seat.style.left = `${pts[k][0]}px`; seat.style.top = `${pts[k][1]}px`; });
  // Bets (and the dealer button) sit on the felt between each seat and the centre, just clear of the seat box.
  const inward = (k, w, h) => {
    const [x, y] = pts[k];
    const dx = cx - x, dy = cy - y, d = Math.hypot(dx, dy) || 1;
    const ux = dx / d, uy = dy / d;
    const toEdge = Math.min(Math.abs(ux) > 1e-6 ? sw / 2 / Math.abs(ux) : Infinity, Math.abs(uy) > 1e-6 ? sh / 2 / Math.abs(uy) : Infinity);
    const off = Math.min(toEdge + Math.abs(ux) * w / 2 + Math.abs(uy) * h / 2 + 8, d * 0.62);
    return { x: x + ux * off, y: y + uy * off, ux, uy };
  };
  const put = (node, x, y) => { node.style.left = `${x}px`; node.style.top = `${y}px`; };
  const betW = {};
  el.querySelectorAll('.bet').forEach((b) => {
    const k = Number(b.dataset.k);
    const p = inward(k, b.offsetWidth, b.offsetHeight);
    betW[k] = b.offsetWidth;
    put(b, p.x, p.y);
  });
  // The button goes beside the bet (to the seat's left as seen from the centre), or in its place.
  el.querySelectorAll('.dbtn').forEach((dbtn) => {
    const k = Number(dbtn.dataset.k);
    const size = dbtn.offsetWidth;
    const p = inward(k, betW[k] ? 30 : size, size);
    const shift = betW[k] ? betW[k] / 2 + size / 2 + 6 : 0;
    put(dbtn, p.x - p.uy * shift, p.y + p.ux * shift);
  });
  // The pot block goes in the middle unless seats or chips are there (e.g. 4 or 8 seats in portrait):
  // then it moves up or down to the clearest spot.
  const center = $('.center', el);
  if (center) {
    const cw = center.offsetWidth, ch = center.offsetHeight;
    const boxes = pts.map(([x, y]) => [x, y, sw, sh]);
    el.querySelectorAll('.bet, .dbtn').forEach((b) => boxes.push([parseFloat(b.style.left), parseFloat(b.style.top), b.offsetWidth, b.offsetHeight]));
    const clash = (y) => boxes.reduce((a, [bx, by, bw, bh]) =>
      a + Math.max(0, Math.min(cx + cw / 2 + 6, bx + bw / 2) - Math.max(cx - cw / 2 - 6, bx - bw / 2))
        * Math.max(0, Math.min(y + ch / 2 + 4, by + bh / 2) - Math.max(y - ch / 2 - 4, by - bh / 2)), 0);
    let bestY = cy, best = clash(cy);
    for (const f of [-0.12, 0.12, -0.2, 0.2, -0.28, 0.28]) {
      const y = cy + f * H, c = clash(y);
      if (c < best - 1) { best = c; bestY = y; }
    }
    center.style.top = `${bestY}px`;
  }
}

// ---------- action buttons ----------
// Exactly three big buttons: Fold / Check or Call / Bet or Raise (the amount is chosen in a sheet).
// Built once; update(state) only changes labels and visibility. o.line(state, legal) gives the text
// line shown above the buttons (or instead of them when it is not this player's turn).
function mountActions(root, { getId, endpoint, line }) {
  root.classList.add('actions');
  root.innerHTML = `
    <div class="actline" data-k="line"></div>
    <div class="acts">
      <button type="button" class="act fold" data-a="fold">Fold</button>
      <button type="button" class="act call" data-a="call">Call</button>
      <button type="button" class="act raise" data-a="raise">Raise</button>
    </div>`;
  const btn = (a) => root.querySelector(`[data-a="${a}"]`);
  let L = null, s = null, sig = '', busy = false;

  const send = async (action, amount) => {
    if (busy || !L) return;
    busy = true;
    try { await act(endpoint, { player_id: L.playerId, action, amount, seq: s.hand.seq }); }
    finally { busy = false; }
  };

  root.addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-a]');
    if (!b || !L || b.disabled) return;
    const a = b.dataset.a;
    if (a === 'fold') {
      if (L.canCheck && !(await sheet.confirm({ title: 'Fold?', body: 'Checking is free.', ok: 'Fold anyway', cancel: 'Keep playing', danger: true }))) return;
      return send('fold');
    }
    if (a === 'call') return send(L.canCheck ? 'check' : 'call');
    if (a === 'raise') {
      const mySig = sig, l = L;
      const potAfterCall = l.pot + (l.currentBet - l.bet);
      const clamp = (v) => Math.max(l.minTo, Math.min(l.maxTo, v));
      const word = l.raiseWord === 'Bet' ? 'Bet' : 'Raise to';
      const presets = [
        { label: 'Min', value: l.minTo },
        { label: '½ Pot', value: clamp(l.currentBet + Math.floor(potAfterCall / 2)) },
        { label: 'Pot', value: clamp(l.currentBet + potAfterCall) },
        { label: 'All-in', value: l.maxTo },
      ];
      const v = await sheet.amount({
        title: l.raiseWord === 'Bet' ? 'Bet' : 'Raise',
        body: `${fmt(l.minTo)} to ${fmt(l.maxTo)} (all-in)`,
        value: l.minTo, min: l.minTo, max: l.maxTo, step: Math.max(1, s.hand.bigBlind), presets,
        ok: (x) => (x === l.maxTo ? `All-in ${fmt(x)}` : `${word} ${fmt(x)}`), cls: 'raise',
      });
      if (v === null) return;
      if (sig !== mySig) return toast('The table moved on; check and try again', true);
      return v === l.maxTo ? send('allin') : send('raise', v);
    }
  });

  return function update(state) {
    s = state;
    const h = s.hand;
    const id = getId();
    L = id && h && h.active && h.legal && h.legal.playerId === id ? h.legal : null;
    sig = L ? `${h.no}:${h.seq}:${L.playerId}` : '';
    root.classList.toggle('on', !!L);
    const text = line ? line(s, L) : '';
    $('[data-k="line"]', root).innerHTML = text;
    $('[data-k="line"]', root).classList.toggle('hidden', !text);
    if (L) {
      btn('call').textContent = L.canCheck ? 'Check' : L.callIsAllIn ? `All-in ${fmt(L.toCall)}` : `Call ${fmt(L.toCall)}`;
      btn('raise').textContent = L.raiseWord;
      btn('raise').classList.toggle('hidden', !L.canRaise);
    }
    return !!L;
  };
}

// What a player should know when it isn't their turn: a main line and an optional quieter one.
function waitingLine(s, id) {
  const p = s.players.find((x) => x.id === id);
  if (!p) return '';
  const two = (a, b) => `<span>${a}</span>${b ? `<small>${b}</small>` : ''}`;
  const h = s.hand;
  if (p.seat === null) return two('Waiting to be seated', `You have ${fmt(p.balance)} chips`);
  if (!h || !h.active) return p.balance === 0 ? two('Out of chips', 'Ask the dealer for a top-up') : two('Waiting for the next hand');
  const x = h.players.find((q) => q.id === id);
  if (!x) return two('Sitting out this hand');
  if (h.street === 'showdown') return two('Showdown', x.folded ? '' : 'Show your cards');
  const who = h.players.find((q) => q.id === h.toAct);
  const wait = who ? `Waiting for <b>${esc(who.name)}</b>` : 'Waiting';
  if (x.folded) return two(wait, 'You folded');
  if (x.allIn) return two(wait, "You're all-in");
  return two(wait);
}

// TEMP diagnostics: report viewport measurements so the bottom-gap bug can be fixed from real numbers.
(() => {
  const probe = (unit) => { const d = document.createElement('div'); d.style.cssText = `position:fixed;top:0;left:0;width:0;height:${unit};visibility:hidden`; document.body.appendChild(d); const h = d.getBoundingClientRect().height; d.remove(); return h; };
  const inset = (side) => { const d = document.createElement('div'); d.style.cssText = `position:fixed;top:0;left:0;width:0;height:env(safe-area-inset-${side});visibility:hidden`; document.body.appendChild(d); const h = d.getBoundingClientRect().height; d.remove(); return h; };
  let n = 0;
  const report = (why) => {
    if (n++ > 40) return;
    const vv = window.visualViewport, app = document.querySelector('.app'), r = app && app.getBoundingClientRect();
    const m = {
      why, t: new Date().toISOString(), page: location.pathname, ua: navigator.userAgent,
      standalone: matchMedia('(display-mode: standalone)').matches, navStandalone: navigator.standalone,
      screen: [screen.width, screen.height], inner: [innerWidth, innerHeight],
      client: [document.documentElement.clientWidth, document.documentElement.clientHeight],
      vv: vv && { w: vv.width, h: vv.height, top: vv.offsetTop, pageTop: vv.pageTop, scale: vv.scale },
      scrollY, docScrollH: document.documentElement.scrollHeight,
      vh: probe('100vh'), dvh: probe('100dvh'), svh: probe('100svh'), lvh: probe('100lvh'), pct: probe('100%'),
      safe: { top: inset('top'), bottom: inset('bottom'), left: inset('left'), right: inset('right') },
      app: r && { top: r.top, bottom: r.bottom, h: r.height },
      active: document.activeElement && document.activeElement.tagName,
    };
    fetch('/api/diag', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(m) }).catch(() => {});
  };
  window.addEventListener('load', () => { report('load'); setTimeout(() => report('load+1s'), 1000); setTimeout(() => report('load+4s'), 4000); });
  window.addEventListener('resize', () => report('resize'));
  window.visualViewport && visualViewport.addEventListener('resize', () => report('vv-resize'));
  document.addEventListener('focusin', () => setTimeout(() => report('focusin'), 600));
  document.addEventListener('focusout', () => setTimeout(() => report('focusout'), 600));
  document.addEventListener('visibilitychange', () => report('visibility-' + document.visibilityState));
})();

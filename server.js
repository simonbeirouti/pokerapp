'use strict';
// Poker chip tracker: zero-dependency Node server (node:http + node:sqlite).
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT) || 3949;
const DB_FILE = path.resolve(__dirname, process.env.DB_FILE || 'poker.db');
const DEALER_PIN = process.env.DEALER_PIN || '';
const PUBLIC = path.join(__dirname, 'public');

const E = require('./engine.js');

const SEATS = 10;

// ---------- database ----------
const db = new DatabaseSync(DB_FILE);

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

const PLAYERS_SQL = `CREATE TABLE IF NOT EXISTS players (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  name    TEXT NOT NULL UNIQUE COLLATE NOCASE,
  balance INTEGER NOT NULL CHECK (balance >= 0),
  seat    INTEGER UNIQUE CHECK (seat BETWEEN 0 AND ${SEATS - 1}) -- NULL = in the lobby
)`;

db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value)');
// Migration from the free-for-all version: players keep their balance (plus any chips they had
// in an unfinished pot) and land in the lobby; old hand state is dropped.
const oldCols = db.prepare('PRAGMA table_info(players)').all().map((c) => c.name);
if (oldCols.includes('contrib')) {
  tx(() => {
    const active = Number(db.prepare("SELECT value FROM meta WHERE key = 'hand_active'").get()?.value || 0);
    db.exec(PLAYERS_SQL.replace('players', 'players_new'));
    db.exec(`INSERT INTO players_new (id, name, balance, seat)
             SELECT id, name, balance + ${active ? 'contrib' : '0'}, NULL FROM players`);
    db.exec('DROP TABLE players');
    db.exec('ALTER TABLE players_new RENAME TO players');
    db.exec("DELETE FROM meta WHERE key = 'hand_active'");
  });
  console.log('Migrated database to the seated table schema');
}
db.exec(`
${PLAYERS_SQL};
CREATE TABLE IF NOT EXISTS hand_history (id INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, msg TEXT NOT NULL);
INSERT OR IGNORE INTO meta VALUES ('starting_stack', 1000), ('hand_no', 0),
  ('last_button', NULL), ('button_set', NULL), ('hand', NULL);
`);
{
  const stack = Number(db.prepare("SELECT value FROM meta WHERE key = 'starting_stack'").get().value);
  const bb = Math.max(2, Math.round(stack / 100));
  db.prepare("INSERT OR IGNORE INTO meta VALUES ('big_blind', ?), ('small_blind', ?)").run(bb, Math.floor(bb / 2));
}

const q = {
  getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
  setMeta: db.prepare('UPDATE meta SET value = ? WHERE key = ?'),
  player: db.prepare('SELECT * FROM players WHERE id = ?'),
  playerByName: db.prepare('SELECT * FROM players WHERE name = ?'),
  playerAtSeat: db.prepare('SELECT * FROM players WHERE seat = ?'),
  players: db.prepare('SELECT id, name, balance, seat FROM players ORDER BY id'),
  setBalance: db.prepare('UPDATE players SET balance = ? WHERE id = ?'),
  setSeat: db.prepare('UPDATE players SET seat = ? WHERE id = ?'),
  addLog: db.prepare('INSERT INTO log (ts, msg) VALUES (?, ?)'),
  log: db.prepare('SELECT id, ts, msg FROM log ORDER BY id DESC LIMIT 30'),
  pushHistory: db.prepare('INSERT INTO hand_history (json) VALUES (?)'),
  lastHistory: db.prepare('SELECT id, json FROM hand_history ORDER BY id DESC LIMIT 1'),
  dropHistory: db.prepare('DELETE FROM hand_history WHERE id = ?'),
  historyCount: db.prepare('SELECT COUNT(*) AS n FROM hand_history'),
};
const meta = (k) => q.getMeta.get(k).value;
const metaInt = (k) => { const v = meta(k); return v === null ? null : Number(v); };
const setMeta = (k, v) => q.setMeta.run(v, k);
const log = (msg) => q.addLog.run(Date.now(), msg);
const clearHistory = () => db.exec('DELETE FROM hand_history');

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function int(v, label, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new HttpError(400, `${label} must be a whole number${min > -Infinity ? ` of at least ${min}` : ''}`);
  }
  return n;
}

function getPlayer(id) {
  const p = q.player.get(int(id, 'player_id', 1));
  if (!p) throw new HttpError(404, 'Player not found');
  return p;
}

// ---------- hand persistence ----------
// While a hand runs, players.balance always equals that player's stack in the hand,
// so balances + chips in the middle is the chip total at every moment.
const loadHand = () => { const j = meta('hand'); return j ? JSON.parse(j) : null; };
const isActive = (h) => !!h && h.street !== 'done';
const inHand = (h, id) => isActive(h) && h.players.some((p) => p.id === id);
function saveHand(h) {
  setMeta('hand', h ? JSON.stringify(h) : null);
  if (h) for (const p of h.players) q.setBalance.run(p.stack, p.id);
}
function requireActive() {
  const h = loadHand();
  if (!isActive(h)) throw new HttpError(409, 'No hand in progress');
  return h;
}
// Dealer changes between hands make the finished hand un-undoable.
function betweenHandsChange() {
  if (!isActive(loadHand())) clearHistory();
}

function eligibleSeats() {
  return q.players.all().filter((p) => p.seat !== null && p.balance > 0).map((p) => p.seat);
}

function state() {
  const h = loadHand();
  const players = q.players.all().map((p) => ({ ...p }));
  const middle = E.chipsInMiddle(h);
  const active = isActive(h);
  return {
    settings: { startingStack: metaInt('starting_stack'), smallBlind: metaInt('small_blind'), bigBlind: metaInt('big_blind') },
    seats: SEATS,
    handNo: metaInt('hand_no'),
    players,
    totalChips: players.reduce((s, p) => s + p.balance, 0) + middle,
    button: active ? h.button : E.chooseButton(eligibleSeats(), metaInt('last_button'), metaInt('button_set')),
    hand: h && {
      ...h,
      active,
      legal: E.legalActions(h),
      potsView: E.displayPots(h),
      middle,
      instruction: E.instruction(h),
    },
    canUndo: q.historyCount.get().n > 0,
    log: q.log.all().map((r) => ({ ...r })),
    pinRequired: !!DEALER_PIN,
  };
}

// ---------- lobby / players ----------
function cleanName(name) {
  name = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!name || name.length > 20) throw new HttpError(400, 'Name must be 1-20 characters');
  return name;
}
function createPlayer(name, by) {
  const stack = metaInt('starting_stack');
  const r = db.prepare('INSERT INTO players (name, balance) VALUES (?, ?)').run(name, stack);
  const p = q.player.get(r.lastInsertRowid);
  log(`${p.name} ${by ? 'added to the lobby by the dealer' : 'joined the lobby'} with ${stack}`);
  return p;
}

// Players joining from their own phone: an existing name resumes that player.
function join({ name }) {
  name = cleanName(name);
  return tx(() => {
    const p = q.playerByName.get(name) || createPlayer(name, false);
    return { player: { id: p.id, name: p.name } };
  });
}

// The dealer adding someone (including themselves): a name already in use is an error, not a resume.
function addPlayer({ name }) {
  name = cleanName(name);
  return tx(() => {
    const taken = q.playerByName.get(name);
    if (taken) throw new HttpError(409, `${taken.name} is already in the game`);
    const p = createPlayer(name, true);
    return { player: { id: p.id, name: p.name } };
  });
}

function seat({ player_id, seat }) {
  return tx(() => {
    const h = loadHand();
    const p = getPlayer(player_id);
    if (inHand(h, p.id)) throw new HttpError(409, `${p.name} is in this hand; move them after it`);
    if (seat === null || seat === undefined || seat === '') {
      if (p.seat === null) throw new HttpError(409, `${p.name} is already in the lobby`);
      q.setSeat.run(null, p.id);
      log(`${p.name} left seat ${p.seat + 1} for the lobby`);
    } else {
      const s = int(seat, 'Seat', 0, SEATS - 1);
      const other = q.playerAtSeat.get(s);
      if (other && other.id === p.id) throw new HttpError(400, 'No change');
      if (other && inHand(h, other.id)) throw new HttpError(409, `${other.name} is in this hand`);
      q.setSeat.run(null, p.id);
      if (other) q.setSeat.run(p.seat, other.id);
      q.setSeat.run(s, p.id);
      log(other
        ? `${p.name} and ${other.name} swapped seats`
        : `${p.name} ${p.seat === null ? 'sat down in' : 'moved to'} seat ${s + 1}`);
    }
    betweenHandsChange();
    return {};
  });
}

function adjust({ player_id, delta, balance }) {
  return tx(() => {
    const p = getPlayer(player_id);
    if (inHand(loadHand(), p.id)) throw new HttpError(409, `${p.name} is in this hand; adjust after it`);
    const next = balance !== undefined && balance !== null && balance !== ''
      ? int(balance, 'Balance', 0)
      : p.balance + int(delta, 'Adjustment', -Infinity);
    if (next < 0) throw new HttpError(409, `${p.name} only has ${p.balance}; balance cannot go negative`);
    if (next === p.balance) throw new HttpError(400, 'No change');
    q.setBalance.run(next, p.id);
    const d = next - p.balance;
    log(`Dealer adjusted ${p.name}: ${d > 0 ? '+' : ''}${d} (${p.balance} → ${next})`);
    betweenHandsChange();
    return {};
  });
}

function removePlayer({ player_id }) {
  return tx(() => {
    const p = getPlayer(player_id);
    if (inHand(loadHand(), p.id)) throw new HttpError(409, `${p.name} is in this hand; finish or cancel it first`);
    db.prepare('DELETE FROM players WHERE id = ?').run(p.id);
    log(`Dealer removed ${p.name} (had ${p.balance})`);
    betweenHandsChange();
    return {};
  });
}

// ---------- settings ----------
function settings({ small_blind, big_blind, starting_stack }) {
  return tx(() => {
    if (isActive(loadHand())) throw new HttpError(409, 'Change settings between hands');
    const sb = int(small_blind ?? metaInt('small_blind'), 'Small blind', 1);
    const bb = int(big_blind ?? metaInt('big_blind'), 'Big blind', 1);
    if (bb < sb) throw new HttpError(400, 'Big blind must be at least the small blind');
    const stack = int(starting_stack ?? metaInt('starting_stack'), 'Starting stack', 1);
    setMeta('small_blind', sb); setMeta('big_blind', bb); setMeta('starting_stack', stack);
    log(`Settings: blinds ${sb}/${bb}, starting stack ${stack}`);
    betweenHandsChange();
    return {};
  });
}

function newGame({ starting_stack, clear_players }) {
  const stack = int(starting_stack, 'Starting stack', 1);
  return tx(() => {
    if (clear_players) db.exec('DELETE FROM players');
    db.prepare('UPDATE players SET balance = ?').run(stack);
    setMeta('starting_stack', stack);
    setMeta('hand', null);
    setMeta('hand_no', 0);
    setMeta('last_button', null);
    setMeta('button_set', null);
    clearHistory();
    log(`New game: everyone reset to ${stack}${clear_players ? ' (players cleared)' : ''}`);
    return {};
  });
}

function setButton({ seat }) {
  return tx(() => {
    if (isActive(loadHand())) throw new HttpError(409, 'Move the button between hands');
    const s = int(seat, 'Seat', 0, SEATS - 1);
    const p = q.playerAtSeat.get(s);
    if (!p || p.balance <= 0) throw new HttpError(409, 'Put the button on a seated player with chips');
    setMeta('button_set', s);
    log(`Button moved to ${p.name} (seat ${s + 1})`);
    betweenHandsChange();
    return {};
  });
}

// The dealer's Players list: `player_ids` is the seated order (order of action). Between hands seats
// are compacted to 0..n-1 in that order and everyone not listed goes to the lobby; the button stays
// with the same player. During a hand the current order must stay as it is; new players may only be
// appended at the end.
function order({ player_ids }) {
  if (!Array.isArray(player_ids)) throw new HttpError(400, 'player_ids must be a list');
  return tx(() => {
    const ids = player_ids.map((id) => int(id, 'player id', 1));
    if (new Set(ids).size !== ids.length) throw new HttpError(400, 'A player is listed twice');
    if (ids.length > SEATS) throw new HttpError(409, `The table has ${SEATS} seats`);
    const all = q.players.all();
    const byId = new Map(all.map((p) => [p.id, p]));
    for (const id of ids) if (!byId.has(id)) throw new HttpError(404, 'Player not found');
    const h = loadHand();
    const name = (id) => byId.get(id).name;
    if (isActive(h)) {
      const current = all.filter((p) => p.seat !== null).sort((a, b) => a.seat - b.seat).map((p) => p.id);
      const same = current.every((id, i) => ids[i] === id);
      if (!same) throw new HttpError(409, 'Change the seating order after this hand');
      let next = current.length ? Math.max(...all.filter((p) => p.seat !== null).map((p) => p.seat)) + 1 : 0;
      for (const id of ids.slice(current.length)) {
        while (next < SEATS && q.playerAtSeat.get(next)) next++;
        if (next >= SEATS) throw new HttpError(409, 'No free seat until this hand ends');
        q.setSeat.run(next, id);
        log(`${name(id)} sits down`);
      }
      return {};
    }
    const newSeat = new Map(ids.map((id, i) => [id, i]));
    const follow = (seat) => {
      if (seat === null) return null;
      const p = all.find((x) => x.seat === seat);
      return p && newSeat.has(p.id) ? newSeat.get(p.id) : null;
    };
    const lastHolder = follow(metaInt('last_button'));
    setMeta('last_button', lastHolder === null ? null : lastHolder);
    setMeta('button_set', follow(metaInt('button_set')));
    db.exec('UPDATE players SET seat = NULL');
    ids.forEach((id, i) => q.setSeat.run(i, id));
    log(`Seating order: ${ids.map(name).join(', ') || 'nobody seated'}`);
    betweenHandsChange();
    return {};
  });
}

// ---------- hand ----------
function startHand() {
  return tx(() => {
    if (isActive(loadHand())) throw new HttpError(409, 'A hand is already in progress');
    const seated = q.players.all().filter((p) => p.seat !== null && p.balance > 0);
    if (seated.length < 2) throw new HttpError(409, 'Seat at least two players with chips first');
    const button = E.chooseButton(seated.map((p) => p.seat), metaInt('last_button'), metaInt('button_set'));
    const n = metaInt('hand_no') + 1;
    const h = E.startHand({
      players: seated.map((p) => ({ id: p.id, name: p.name, seat: p.seat, stack: p.balance })),
      button, smallBlind: metaInt('small_blind'), bigBlind: metaInt('big_blind'), handNo: n,
    });
    clearHistory();
    saveHand(h);
    setMeta('hand_no', n);
    setMeta('last_button', button);
    setMeta('button_set', null);
    const name = (seat) => h.players.find((p) => p.seat === seat).name;
    log(`Hand #${n} started: button ${name(h.button)}, blinds ${name(h.sbSeat)} / ${name(h.bbSeat)}`);
    return {};
  });
}

// A betting action. Players may only act for themselves on their turn; the dealer acts for
// whoever is to act. `seq` (optional) rejects taps made against an out-of-date screen.
function action(body, byDealer) {
  return tx(() => {
    const h = requireActive();
    if (h.toAct === null) throw new HttpError(409, 'No one is to act');
    const who = h.players.find((p) => p.id === h.toAct);
    const pid = body.player_id === undefined || body.player_id === null ? null : int(body.player_id, 'player_id', 1);
    if (!byDealer && pid === null) throw new HttpError(400, 'player_id is required');
    if (pid !== null && pid !== h.toAct) {
      throw new HttpError(409, byDealer ? `It is now ${who.name}'s turn` : `Not your turn: waiting for ${who.name}`);
    }
    if (body.seq !== undefined && body.seq !== null && Number(body.seq) !== h.seq) {
      throw new HttpError(409, 'The table moved on; check and try again');
    }
    const { hand, msg } = E.applyAction(h, h.toAct, String(body.action || ''), body.amount);
    q.pushHistory.run(JSON.stringify(h));
    saveHand(hand);
    log(`#${h.no} ${msg}${byDealer ? ' (by dealer)' : ''}`);
    if (hand.street !== h.street) log(`#${h.no} ${hand.street === 'done' ? hand.result.join('; ') : hand.street}`);
    return {};
  });
}

function award({ pot, winner_ids, seq }) {
  return tx(() => {
    const h = requireActive();
    if (seq !== undefined && seq !== null && Number(seq) !== h.seq) throw new HttpError(409, 'The table moved on; check and try again');
    if (!Array.isArray(winner_ids)) throw new HttpError(400, 'Pick at least one winner');
    const ids = winner_ids.map((id) => int(id, 'winner id', 1));
    const { hand, msg } = E.awardPot(h, int(pot ?? 0, 'pot', 0), ids);
    q.pushHistory.run(JSON.stringify(h));
    saveHand(hand);
    log(`#${h.no} ${msg}`);
    if (hand.street === 'done') log(`#${h.no} ${hand.result.join('; ')}`);
    return {};
  });
}

function undo() {
  return tx(() => {
    const row = q.lastHistory.get();
    if (!row) throw new HttpError(409, 'Nothing to undo');
    const cur = loadHand();
    const prev = JSON.parse(row.json);
    if (!cur || cur.no !== prev.no) throw new HttpError(409, 'Nothing to undo');
    q.dropHistory.run(row.id);
    saveHand(prev);
    log(`#${cur.no} Undo: ${cur.last}`);
    return { undone: cur.last };
  });
}

function cancelHand() {
  return tx(() => {
    const h = requireActive();
    const { hand, refunded } = E.cancelHand(h);
    for (const p of hand.players) q.setBalance.run(p.stack, p.id);
    setMeta('hand', null);
    clearHistory();
    log(`Hand #${h.no} cancelled; ${refunded} refunded`);
    return {};
  });
}

// ---------- http ----------
const routes = {
  'POST /api/join': join,
  'POST /api/act': (b) => action(b, false),
  'POST /api/dealer/auth': () => ({}),
  'POST /api/dealer/add-player': addPlayer,
  'POST /api/dealer/act': (b) => action(b, true),
  'POST /api/dealer/undo': undo,
  'POST /api/dealer/award': award,
  'POST /api/dealer/start-hand': startHand,
  'POST /api/dealer/cancel-hand': cancelHand,
  'POST /api/dealer/seat': seat,
  'POST /api/dealer/order': order,
  'POST /api/dealer/button': setButton,
  'POST /api/dealer/adjust': adjust,
  'POST /api/dealer/remove': removePlayer,
  'POST /api/dealer/settings': settings,
  'POST /api/dealer/new-game': newGame,
};

const files = {
  '/': ['index.html', 'text/html'],
  '/dealer': ['dealer.html', 'text/html'],
  '/style.css': ['style.css', 'text/css'],
  '/shared.js': ['shared.js', 'text/javascript'],
  '/sw.js': ['sw.js', 'text/javascript'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/dealer.webmanifest': ['dealer.webmanifest', 'application/manifest+json'],
};
for (const f of fs.readdirSync(path.join(PUBLIC, 'icons'))) {
  if (f.endsWith('.png')) files[`/icons/${f}`] = [`icons/${f}`, 'image/png'];
}

function send(res, status, body, type = 'application/json') {
  const ct = type === 'image/png' ? type : `${type}; charset=utf-8`;
  res.writeHead(status, { 'content-type': ct, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e5) { reject(new HttpError(413, 'Body too large')); req.destroy(); }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new HttpError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (req.method === 'GET' && files[p]) {
      const [file, type] = files[p];
      return send(res, 200, fs.readFileSync(path.join(PUBLIC, file)), type);
    }
    if (req.method === 'GET' && p === '/api/state') return send(res, 200, state());
    // TEMP diagnostics: phones report their viewport measurements (remove once the layout bug is fixed).
    if (req.method === 'POST' && p === '/api/diag') {
      fs.appendFileSync('/tmp/poker-diag.log', JSON.stringify(await readBody(req)) + '\n');
      return send(res, 200, { ok: true });
    }
    const handler = routes[`${req.method} ${p}`];
    if (!handler) throw new HttpError(404, 'Not found');
    if (p.startsWith('/api/dealer/') && DEALER_PIN && req.headers['x-dealer-pin'] !== DEALER_PIN) {
      throw new HttpError(401, 'Dealer PIN required');
    }
    const body = await readBody(req);
    const result = handler(body && typeof body === 'object' ? body : {});
    send(res, 200, { ok: true, ...result, state: state() });
  } catch (e) {
    const status = e instanceof HttpError ? e.status : e instanceof E.EngineError ? 409 : 500;
    if (status === 500) console.error(e);
    send(res, status, { error: status === 500 ? 'Server error' : e.message });
  }
});

// Listen on localhost plus each network address separately rather than 0.0.0.0:
// Tailscale Serve holds <tailnet-ip>:PORT for HTTPS, which makes a wildcard bind fail.
const hosts = process.env.HOST
  ? [process.env.HOST]
  : ['127.0.0.1', ...Object.values(os.networkInterfaces()).flat()
      .filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address)];
const handler = server.listeners('request')[0];
hosts.forEach((host, i) => {
  const s = i === 0 ? server : http.createServer(handler);
  s.on('error', (e) => console.log(`Not listening on ${host}:${PORT} (${e.code})`));
  s.listen(PORT, host, () => console.log(`Poker chips on http://${host}:${PORT}  (dealer: /dealer${DEALER_PIN ? ', PIN required' : ''})`));
});
console.log(`Database: ${DB_FILE}`);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { server.close(); db.close(); process.exit(0); });
}

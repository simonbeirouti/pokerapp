'use strict';
// HTTP-level tests: spawn server.js on a spare port against a throwaway database.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SERVER = path.join(__dirname, '..', 'server.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poker-test-'));
let port = 41000 + Math.floor(Math.random() * 2000);

function startServer(dbFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], {
      env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DB_FILE: dbFile, DEALER_PIN: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; if (out.includes('Poker chips on')) resolve(child); });
    child.stderr.on('data', (d) => { out += d; });
    child.on('exit', (code) => reject(new Error(`server exited ${code}: ${out}`)));
  });
}
function stopServer(child) {
  return new Promise((resolve) => { child.removeAllListeners('exit'); child.on('exit', resolve); child.kill('SIGTERM'); });
}
async function call(p, body) {
  const res = await fetch(`http://127.0.0.1:${port}${p}`, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) { const e = new Error(data.error); e.status = res.status; throw e; }
  return data;
}
const st = () => call('/api/state');
async function toAct(action, amount) {
  const s = await st();
  return call('/api/act', { player_id: s.hand.toAct, action, amount, seq: s.hand.seq });
}
const total = (s) => s.players.reduce((a, p) => a + p.balance, 0) + (s.hand ? s.hand.middle : 0);

test('migrates an old database: players kept in the lobby, unfinished pot refunded', async () => {
  const file = path.join(dir, 'old.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value);
    CREATE TABLE players (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      balance INTEGER NOT NULL CHECK (balance >= 0), contrib INTEGER NOT NULL DEFAULT 0 CHECK (contrib >= 0), folded INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, msg TEXT NOT NULL);
    INSERT INTO meta VALUES ('starting_stack', 1000), ('hand_active', 1.0), ('hand_no', 2.0);
    INSERT INTO players (name, balance, contrib) VALUES ('simon', 1000, 50), ('Vasu', 950, 0);`);
  old.close();
  const srv = await startServer(file);
  try {
    const s = await st();
    assert.deepEqual(s.players.map((p) => [p.name, p.balance, p.seat]), [['simon', 1050, null], ['Vasu', 950, null]]);
    assert.equal(s.hand, null);
    assert.equal(s.handNo, 2);
    assert.deepEqual(s.settings, { startingStack: 1000, smallBlind: 5, bigBlind: 10 });
    const j = await call('/api/join', { name: 'New' });
    assert.equal(j.player.id, 3);
  } finally { await stopServer(srv); }
});

test('full hands over HTTP: seating, turn enforcement, side pots, split, undo, restart mid-hand', async () => {
  const file = path.join(dir, 'fresh.db');
  let srv = await startServer(file);
  try {
    await call('/api/dealer/settings', { small_blind: 5, big_blind: 10, starting_stack: 1000 });
    const ids = {};
    for (const n of ['Ann', 'Bob', 'Cat', 'Dan']) ids[n] = (await call('/api/join', { name: n })).player.id;
    await assert.rejects(call('/api/dealer/start-hand', {}), /two players/);
    await call('/api/dealer/seat', { player_id: ids.Ann, seat: 0 });
    await call('/api/dealer/seat', { player_id: ids.Bob, seat: 2 });
    await call('/api/dealer/seat', { player_id: ids.Cat, seat: 5 });
    await call('/api/dealer/seat', { player_id: ids.Dan, seat: 7 });
    await call('/api/dealer/seat', { player_id: ids.Dan, seat: 0 }); // swap with Ann
    let s = await st();
    assert.equal(s.players.find((p) => p.name === 'Dan').seat, 0);
    assert.equal(s.players.find((p) => p.name === 'Ann').seat, 7);
    // Give stacks different sizes for side pots.
    await call('/api/dealer/adjust', { player_id: ids.Bob, balance: 301 });
    await call('/api/dealer/adjust', { player_id: ids.Cat, balance: 600 });
    s = await st();
    const T = total(s);
    assert.equal(s.button, 0);

    // Hand 1: button Dan(0), SB Bob(2), BB Cat(5), UTG Ann(7).
    await call('/api/dealer/start-hand', {});
    s = await st();
    assert.equal(s.hand.toAct, ids.Ann);
    await assert.rejects(call('/api/act', { player_id: ids.Bob, action: 'call' }), /Not your turn/);
    await assert.rejects(call('/api/act', { player_id: ids.Ann, action: 'raise', amount: 15 }), /Minimum raise/);
    await assert.rejects(call('/api/act', { player_id: ids.Ann, action: 'call', seq: 99 }), /moved on/);
    await assert.rejects(call('/api/dealer/adjust', { player_id: ids.Ann, delta: 5 }), /in this hand/);
    await toAct('raise', 30); // Ann
    await toAct('call'); // Dan
    await toAct('fold'); // Bob, then undo it
    await call('/api/dealer/undo', {});
    s = await st();
    assert.equal(s.hand.toAct, ids.Bob);
    await call('/api/dealer/act', { player_id: ids.Bob, action: 'call' }); // dealer acts for Bob
    await toAct('call'); // Cat calls 20 more
    s = await st();
    assert.equal(s.hand.street, 'flop');
    assert.equal(s.hand.middle, 120);
    assert.equal(s.hand.toAct, ids.Bob); // first left of the button postflop
    // Restart the server mid-hand: everything resumes.
    const before = JSON.stringify((await st()).hand);
    await stopServer(srv);
    srv = await startServer(file);
    assert.equal(JSON.stringify((await st()).hand), before);
    // Flop: Bob all-in 271, Cat all-in 570, Ann calls (all-in? no, Ann has 970), Dan folds.
    await toAct('allin'); // Bob
    await toAct('allin'); // Cat
    await toAct('call'); // Ann
    await toAct('fold'); // Dan
    s = await st();
    assert.equal(s.hand.street, 'showdown');
    assert.equal(s.hand.runout, 'turn');
    assert.deepEqual(s.hand.pots.map((p) => p.amount), [30 + 301 * 3, 299 * 2]);
    assert.equal(total(s), T);
    await assert.rejects(call('/api/dealer/award', { pot: 1, winner_ids: [ids.Bob] }), /not in this pot/);
    await call('/api/dealer/award', { pot: 0, winner_ids: [ids.Bob, ids.Ann] }); // 933 split, odd chip
    s = await st();
    // Left of button (seat 0): Bob (seat 2) before Ann (seat 7), so Bob gets the odd chip.
    assert.deepEqual(s.hand.pots[0].shares, { [ids.Bob]: 467, [ids.Ann]: 466 });
    await call('/api/dealer/award', { pot: 1, winner_ids: [ids.Cat] });
    s = await st();
    assert.equal(s.hand.street, 'done');
    assert.equal(s.hand.active, false);
    assert.equal(total(s), T);
    assert.equal(s.button, 2); // next hand's button moves to Bob

    // Hand 2: everyone folds to the big blind; then cancel/refund on hand 3.
    await call('/api/dealer/start-hand', {});
    s = await st();
    assert.equal(s.hand.button, 2);
    while ((await st()).hand.active) await toAct('fold');
    s = await st();
    assert.equal(s.hand.result.length, 1);
    assert.equal(total(s), T);
    // Undo the fold that ended the hand: the hand is live again with chips back in the middle.
    assert.equal(s.canUndo, true);
    await call('/api/dealer/undo', {});
    let u = await st();
    assert.equal(u.hand.active, true);
    assert.ok(u.hand.middle > 0);
    assert.equal(total(u), T);
    await toAct('fold');
    // Any between-hands dealer change makes the finished hand final.
    await call('/api/dealer/settings', { small_blind: 5, big_blind: 10 });
    u = await st();
    assert.equal(u.canUndo, false);
    await assert.rejects(call('/api/dealer/undo', {}), /Nothing to undo/);
    s = u;
    await call('/api/dealer/start-hand', {});
    await toAct('raise', 50);
    await call('/api/dealer/cancel-hand', {});
    const after = await st();
    assert.equal(after.hand, null);
    assert.deepEqual(after.players.map((p) => p.balance), s.players.map((p) => p.balance));
    assert.equal(total(after), T);
  } finally { await stopServer(srv); }
});

test('players list order: compacts seats, appends mid-hand only, button follows its player', async () => {
  const file = path.join(dir, 'order.db');
  port += 1;
  const srv = await startServer(file);
  try {
    const id = {};
    for (const n of ['A', 'B', 'C', 'D']) id[n] = (await call('/api/join', { name: n })).player.id;
    await call('/api/dealer/order', { player_ids: [id.C, id.A, id.B] });
    let s = await st();
    const seatOf = (n) => s.players.find((p) => p.name === n).seat;
    assert.deepEqual(['C', 'A', 'B', 'D'].map(seatOf), [0, 1, 2, null]);
    await assert.rejects(call('/api/dealer/order', { player_ids: [id.A, id.A] }), /twice/);
    await call('/api/dealer/start-hand', {});
    s = await st();
    assert.equal(s.hand.button, 0); // C
    await assert.rejects(call('/api/dealer/order', { player_ids: [id.A, id.C, id.B, id.D] }), /after this hand/);
    await assert.rejects(call('/api/dealer/order', { player_ids: [id.C, id.A] }), /after this hand/);
    await call('/api/dealer/order', { player_ids: [id.C, id.A, id.B, id.D] }); // append D mid-hand
    s = await st();
    assert.equal(seatOf('D'), 3);
    assert.ok(!s.hand.players.some((p) => p.id === id.D)); // sits out this hand
    while ((await st()).hand.active) await toAct('fold');
    // Reorder between hands: C (last button) moves to seat 1, so the next button is the player after C.
    await call('/api/dealer/order', { player_ids: [id.B, id.C, id.A, id.D] });
    s = await st();
    assert.deepEqual(['B', 'C', 'A', 'D'].map(seatOf), [0, 1, 2, 3]);
    assert.equal(s.button, seatOf('A'));
    await call('/api/dealer/order', { player_ids: [id.B, id.C] }); // A and D to the lobby
    s = await st();
    assert.deepEqual(['A', 'D'].map(seatOf), [null, null]);
  } finally { await stopServer(srv); }
});

test('dealer adds players by name; duplicates are rejected, unlike join which resumes', async () => {
  const file = path.join(dir, 'add.db');
  port += 1;
  const srv = await startServer(file);
  try {
    const a = await call('/api/dealer/add-player', { name: '  Dealer   Dan ' });
    assert.equal(a.player.name, 'Dealer Dan');
    assert.equal(a.state.players.find((p) => p.id === a.player.id).seat, null);
    assert.equal(a.state.players.find((p) => p.id === a.player.id).balance, a.state.settings.startingStack);
    await assert.rejects(call('/api/dealer/add-player', { name: 'dealer dan' }), (e) => e.status === 409 && /already in the game/.test(e.message));
    await assert.rejects(call('/api/dealer/add-player', { name: '   ' }), /1-20 characters/);
    const j = await call('/api/join', { name: 'DEALER DAN' });
    assert.equal(j.player.id, a.player.id); // the phone page still resumes by name
  } finally { await stopServer(srv); }
});

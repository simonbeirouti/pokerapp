'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../engine.js');

// stacks[i] sits in seat i with id i+1 and name P<i>.
function deal(stacks, { button = 0, sb = 5, bb = 10 } = {}) {
  const players = stacks.map((stack, seat) => ({ id: seat + 1, name: `P${seat}`, seat, stack }));
  return E.startHand({ players, button, smallBlind: sb, bigBlind: bb });
}
const seatOf = (h, id = h.toAct) => h.players.find((p) => p.id === id).seat;
const P = (h, seat) => h.players.find((p) => p.seat === seat);
function act(h, action, amount) { return E.applyAction(h, h.toAct, action, amount).hand; }
function chips(h) { return h.players.reduce((s, p) => s + p.stack, 0) + E.chipsInMiddle(h); }
// Record the seat order of who acts while everyone calls/checks through a street.
function passStreet(h) {
  const street = h.street, order = [];
  while (h.street === street) {
    order.push(seatOf(h));
    const L = E.legalActions(h);
    h = act(h, L.canCheck ? 'check' : 'call');
  }
  return { h, order };
}

test('heads-up: button posts small blind, acts first preflop and second after', () => {
  let h = deal([1000, 1000], { button: 0 });
  assert.equal(h.sbSeat, 0);
  assert.equal(h.bbSeat, 1);
  assert.equal(P(h, 0).bet, 5);
  assert.equal(P(h, 1).bet, 10);
  let r = passStreet(h);
  assert.deepEqual(r.order, [0, 1]); // button calls, BB checks option
  assert.equal(r.h.street, 'flop');
  r = passStreet(r.h);
  assert.deepEqual(r.order, [1, 0]);
  r = passStreet(r.h);
  assert.deepEqual(r.order, [1, 0]);
  r = passStreet(r.h);
  assert.deepEqual(r.order, [1, 0]);
  assert.equal(r.h.street, 'showdown');
});

test('three players: order preflop and postflop', () => {
  let r = passStreet(deal([1000, 1000, 1000], { button: 0 }));
  assert.deepEqual(r.order, [0, 1, 2]);
  r = passStreet(r.h);
  assert.equal(r.h.street, 'turn');
  assert.deepEqual(r.order, [1, 2, 0]);
});

test('six players: UTG first preflop, first left of button after; button rotation', () => {
  let h = deal([1000, 1000, 1000, 1000, 1000, 1000], { button: 2 });
  assert.equal(h.sbSeat, 3);
  assert.equal(h.bbSeat, 4);
  let r = passStreet(h);
  assert.deepEqual(r.order, [5, 0, 1, 2, 3, 4]);
  r = passStreet(r.h);
  assert.deepEqual(r.order, [3, 4, 5, 0, 1, 2]);
  // Postflop first-to-act skips folded players.
  h = r.h; // turn, seat 3 first
  h = act(h, 'fold'); // seat 3 folds
  h = act(h, 'check');
  assert.equal(seatOf(h), 5);
  assert.equal(E.chooseButton([0, 1, 2, 3, 4, 5], 2, null), 3);
  assert.equal(E.chooseButton([0, 1, 4], 1, null), 4);
  assert.equal(E.chooseButton([0, 1, 4], 4, null), 0);
  assert.equal(E.chooseButton([0, 3, 4], 1, 2), 3);
  assert.equal(E.chooseButton([2, 5], null, null), 2);
});

test('big blind gets the option when called around', () => {
  let h = deal([1000, 1000, 1000], { button: 0 });
  h = act(h, 'call'); // button
  h = act(h, 'call'); // SB completes
  assert.equal(h.street, 'preflop');
  assert.equal(seatOf(h), 2);
  const L = E.legalActions(h);
  assert.ok(L.canCheck);
  assert.ok(L.canRaise);
  assert.equal(L.minTo, 20);
  h = act(h, 'raise', 40);
  assert.equal(h.street, 'preflop');
  assert.equal(seatOf(h), 0); // action back around
  h = act(h, 'call');
  h = act(h, 'call');
  assert.equal(h.street, 'flop');
  assert.equal(E.chipsInMiddle(h), 120);
});

test('minimum raise is enforced and tracks the last full raise', () => {
  let h = deal([1000, 1000, 1000], { button: 0 });
  assert.throws(() => act(h, 'raise', 15), /Minimum raise is to 20/);
  assert.throws(() => act(h, 'raise', 10), /Minimum raise/);
  assert.throws(() => act(h, 'raise', 1001), /only has/);
  assert.throws(() => act(h, 'check'), /must call/);
  h = act(h, 'raise', 35); // raise of 25
  assert.equal(E.legalActions(h).minTo, 60);
  assert.throws(() => act(h, 'raise', 59), /Minimum raise is to 60/);
  h = act(h, 'raise', 60);
  assert.equal(h.currentBet, 60);
  // Postflop opening bet must be at least the big blind.
  h = act(h, 'call'); // BB
  h = act(h, 'call'); // button
  assert.equal(h.street, 'flop');
  assert.equal(E.legalActions(h).raiseWord, 'Bet');
  assert.throws(() => act(h, 'bet', 9), /Minimum bet is to 10/);
  // Acting out of turn is rejected.
  const notToAct = h.players.find((p) => p.id !== h.toAct).id;
  assert.throws(() => E.applyAction(h, notToAct, 'check'), /turn/);
});

test('short all-in does not reopen betting for players who already acted', () => {
  // Flop: seat1 bets 100, seat2 all-in 150 (short raise), seat0 calls; seat1 may only call or fold.
  let h = deal([1000, 1000, 160], { button: 0 });
  h = act(h, 'call'); h = act(h, 'call'); h = act(h, 'check'); // to the flop, 10 in each
  assert.equal(h.street, 'flop');
  h = act(h, 'bet', 100); // seat 1
  h = act(h, 'allin'); // seat 2: 150 total, short raise
  assert.equal(h.currentBet, 150);
  assert.equal(h.minRaise, 100);
  let L = E.legalActions(h); // seat 0 has not acted: may raise, min to 250
  assert.equal(seatOf(h), 0);
  assert.ok(L.canRaise);
  assert.equal(L.minTo, 250);
  h = act(h, 'call');
  L = E.legalActions(h); // seat 1 already acted at 100, faces only a 50 short raise
  assert.equal(seatOf(h), 1);
  assert.equal(L.canRaise, false);
  assert.throws(() => act(h, 'raise', 400), /only call or fold/);
  assert.throws(() => act(h, 'allin'), /only call or fold/);
  h = act(h, 'call');
  assert.equal(h.street, 'turn');
});

test('cumulative short all-ins that add up to a full raise do reopen', () => {
  let h = deal([2000, 2000, 170, 230], { button: 0 }); // seats 1 SB, 2 BB, 3 UTG
  h = act(h, 'call'); h = act(h, 'call'); h = act(h, 'call'); h = act(h, 'check');
  assert.equal(h.street, 'flop'); // seat 1 first
  h = act(h, 'bet', 100); // seat 1
  h = act(h, 'allin'); // seat 2: 160
  h = act(h, 'allin'); // seat 3: 220 (60 over 160: short, but 120 over seat 1's 100)
  h = act(h, 'call'); // seat 0
  assert.equal(seatOf(h), 1);
  assert.ok(E.legalActions(h).canRaise);
});

test('everyone folds: last player takes the pot and the hand ends', () => {
  let h = deal([1000, 1000, 1000, 1000], { button: 0 });
  h = act(h, 'raise', 30); // seat 3
  h = act(h, 'fold'); h = act(h, 'fold'); h = act(h, 'fold');
  assert.equal(h.street, 'done');
  assert.equal(P(h, 3).stack, 1015);
  assert.equal(P(h, 1).stack, 995);
  assert.equal(P(h, 2).stack, 990);
  assert.deepEqual(h.result, ['P3 wins 45']);
  assert.equal(E.chipsInMiddle(h), 0);
  assert.equal(chips(h), 4000);
});

test('all-in side pots with 5 players, a split with an odd chip and eligibility', () => {
  // Seat 1 posts SB 5 then folds. Others all-in for 100 / 250 / 400 / 400.
  let h = deal([400, 1000, 100, 250, 400], { button: 0 });
  h = act(h, 'allin'); // seat 3: 250
  h = act(h, 'allin'); // seat 4: 400
  h = act(h, 'call'); // seat 0: 400 (all-in)
  h = act(h, 'fold'); // seat 1
  h = act(h, 'call'); // seat 2 (BB): all-in 100
  assert.equal(h.street, 'showdown');
  assert.equal(h.runout, 'flop');
  assert.match(E.instruction(h), /flop, turn and river/);
  const ids = (seats) => seats.map((s) => s + 1);
  assert.deepEqual(h.pots.map((p) => [p.amount, p.eligible]), [
    [405, ids([0, 2, 3, 4])],
    [450, ids([0, 3, 4])],
    [300, ids([0, 4])],
  ]);
  assert.throws(() => E.awardPot(h, 2, [3]), /not in this pot/); // seat 2 only in the main pot
  assert.throws(() => E.awardPot(h, 0, []), /at least one/);
  // Split the main pot between seat 2 and seat 4: seat 2 is first left of the button, gets the odd chip.
  h = E.awardPot(h, 0, [5, 3]).hand;
  assert.deepEqual(h.pots[0].shares, { 3: 203, 5: 202 });
  assert.throws(() => E.awardPot(h, 0, [1]), /already awarded/);
  h = E.awardPot(h, 1, [4]).hand;
  assert.equal(h.street, 'showdown');
  h = E.awardPot(h, 2, [1]).hand;
  assert.equal(h.street, 'done');
  assert.equal(P(h, 2).stack, 203);
  assert.equal(P(h, 4).stack, 202);
  assert.equal(P(h, 3).stack, 450);
  assert.equal(P(h, 0).stack, 300);
  assert.equal(P(h, 1).stack, 995);
  assert.equal(chips(h), 2150);
  assert.equal(h.result.length, 3);
});

test('uncalled excess is returned automatically as a single-player pot', () => {
  let h = deal([1000, 300], { button: 0 });
  h = act(h, 'allin'); // button 1000
  h = act(h, 'call'); // BB all-in 300
  assert.equal(h.street, 'showdown');
  assert.equal(h.pots.length, 2);
  assert.deepEqual(h.pots[1].winners, [1]);
  assert.equal(P(h, 0).stack, 700);
  assert.equal(E.chipsInMiddle(h), 600);
  h = E.awardPot(h, 0, [2]).hand;
  assert.equal(h.street, 'done');
  assert.equal(P(h, 1).stack, 600);
});

test('short blinds post what they have; others still owe the full big blind', () => {
  let h = deal([1000, 3, 6], { button: 0 });
  assert.ok(P(h, 1).allIn);
  assert.ok(P(h, 2).allIn);
  assert.equal(P(h, 1).bet, 3);
  assert.equal(P(h, 2).bet, 6);
  assert.equal(seatOf(h), 0);
  const L = E.legalActions(h);
  assert.equal(L.toCall, 10);
  assert.equal(L.canRaise, false); // nobody left who could respond
  h = act(h, 'call');
  assert.equal(h.street, 'showdown');
  assert.deepEqual(h.pots.map((p) => p.amount), [9, 6, 4]);
  assert.deepEqual(h.pots[2].winners, [1]); // the 4 nobody matched comes back
  // Heads-up: short big blind; button still owes the full blind and may only call or fold.
  h = deal([500, 8], { button: 0 });
  assert.equal(seatOf(h), 0);
  assert.equal(E.legalActions(h).toCall, 5);
  // Short small blind heads-up, BB covered: nothing left to decide, straight to showdown.
  h = deal([4, 500], { button: 0 });
  assert.equal(h.street, 'showdown');
  assert.equal(h.pots[0].amount, 8);
});

test('engine never mutates its input (undo by snapshot) and cancel refunds everything', () => {
  const h0 = deal([1000, 800, 600], { button: 0 });
  const snap = JSON.stringify(h0);
  const h1 = act(h0, 'raise', 50);
  assert.equal(JSON.stringify(h0), snap);
  const snap1 = JSON.stringify(h1);
  const h2 = act(h1, 'call');
  assert.equal(JSON.stringify(h1), snap1); // a stored snapshot is exactly the earlier state
  let { hand, refunded } = E.cancelHand(h2);
  assert.equal(refunded, 110);
  assert.deepEqual(hand.players.map((p) => p.stack), [1000, 800, 600]);
  assert.equal(E.chipsInMiddle(hand), 0);
  // Cancel at showdown after a pot was awarded also restores starting stacks.
  let h = deal([100, 200, 300], { button: 0 });
  h = act(h, 'allin'); h = act(h, 'allin'); h = act(h, 'call');
  h = E.awardPot(h, 0, [1]).hand;
  ({ hand } = E.cancelHand(h));
  assert.deepEqual(hand.players.map((p) => p.stack), [100, 200, 300]);
  assert.throws(() => E.cancelHand({ ...hand, street: 'done' }), /No hand/);
});

test('chip conservation across randomized legal action sequences', () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  let hands = 0, showdowns = 0, sidePots = 0;
  for (let game = 0; game < 400; game++) {
    const n = 2 + Math.floor(rnd() * 9);
    const stacks = Array.from({ length: n }, () => (rnd() < 0.2 ? 1 + Math.floor(rnd() * 30) : 50 + Math.floor(rnd() * 2000)));
    const total = stacks.reduce((a, b) => a + b, 0);
    let h = deal(stacks, { button: Math.floor(rnd() * n), sb: 5, bb: 10 });
    hands++;
    let steps = 0;
    while (h.street !== 'done') {
      assert.ok(++steps < 500, 'hand did not terminate');
      assert.equal(chips(h), total);
      for (const p of h.players) assert.ok(p.stack >= 0);
      if (h.street === 'showdown') {
        showdowns++;
        if (h.pots.length > 1) sidePots++;
        const i = h.pots.findIndex((p) => !p.winners);
        const el = h.pots[i].eligible;
        const ws = el.filter(() => rnd() < 0.5);
        h = E.awardPot(h, i, ws.length ? ws : [pick(el)]).hand;
        continue;
      }
      const L = E.legalActions(h);
      const opts = ['fold'];
      if (L.canCheck) opts.push('check', 'check');
      if (L.canCall) opts.push('call', 'call', 'call');
      if (L.canRaise) opts.push('raise', 'allin');
      const a = pick(opts);
      const amt = a === 'raise' ? L.minTo + Math.floor(rnd() * (L.maxTo - L.minTo + 1)) : undefined;
      h = E.applyAction(h, h.toAct, a, amt).hand;
    }
    assert.equal(chips(h), total);
    assert.equal(E.chipsInMiddle(h), 0);
  }
  assert.ok(showdowns > 50 && sidePots > 20, `coverage: ${showdowns} showdowns, ${sidePots} with side pots`);
});

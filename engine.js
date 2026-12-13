'use strict';
// No-Limit Hold'em betting engine. Pure functions over a plain JSON "hand" object:
// every function that changes a hand returns a new object and never touches its input.
// Cards stay physical; this only tracks chips, turn order and amounts.

const STREETS = ['preflop', 'flop', 'turn', 'river'];

class EngineError extends Error {}
const fail = (msg) => { throw new EngineError(msg); };
const clone = (h) => structuredClone(h);

// ---------- helpers ----------
function isInt(n, min = 0) { return Number.isSafeInteger(n) && n >= min; }

// Seats are numbers 0..N-1, sorted. Button for the next hand: the requested seat if eligible
// (else the next eligible clockwise from it), otherwise the next eligible seat after the last button.
function chooseButton(seats, lastButton, requested) {
  if (!seats.length) return null;
  const s = [...seats].sort((a, b) => a - b);
  if (requested !== null && requested !== undefined) return s.find((x) => x >= requested) ?? s[0];
  if (lastButton === null || lastButton === undefined) return s[0];
  return s.find((x) => x > lastButton) ?? s[0];
}

// Players in seat order starting with the first seat strictly after `seat` (wrapping).
function clockwiseFrom(h, seat) {
  const after = h.players.filter((p) => p.seat > seat);
  const before = h.players.filter((p) => p.seat <= seat);
  return [...after, ...before];
}

const canBet = (p) => !p.folded && !p.allIn;

function needsToAct(h, p) {
  if (!canBet(p)) return false;
  if (p.bet < h.currentBet) return true;
  if (p.actedAt !== null) return false;
  // Matched but hasn't acted yet: only matters if someone else could still respond.
  return h.players.some((o) => o !== p && canBet(o));
}

function nextToAct(h, afterSeat) {
  return clockwiseFrom(h, afterSeat).find((p) => needsToAct(h, p)) || null;
}

const byId = (h, id) => h.players.find((p) => p.id === id);

// Main and side pots from per-player contributions. Levels come from players still in the hand;
// folded chips above the top level (rare) join the last pot.
function computePots(players, amountOf = (p) => p.total) {
  const live = players.filter((p) => !p.folded && amountOf(p) > 0);
  const levels = [...new Set(live.map(amountOf))].sort((a, b) => a - b);
  const pots = [];
  let prev = 0;
  for (const L of levels) {
    const amount = players.reduce((s, p) => s + Math.min(amountOf(p), L) - Math.min(amountOf(p), prev), 0);
    const eligible = live.filter((p) => amountOf(p) >= L).map((p) => p.id);
    if (amount > 0) pots.push({ amount, eligible });
    prev = L;
  }
  const leftover = players.reduce((s, p) => s + Math.max(0, amountOf(p) - prev), 0);
  if (leftover > 0) {
    if (pots.length) pots[pots.length - 1].amount += leftover;
    else pots.push({ amount: leftover, eligible: live.map((p) => p.id) });
  }
  return pots;
}

// ---------- start ----------
// players: [{id, name, seat, stack}] seated with stack > 0. button: a seat among them.
function startHand({ players, button, smallBlind, bigBlind, handNo = 1 }) {
  if (!isInt(smallBlind, 0) || !isInt(bigBlind, 1) || smallBlind > bigBlind) fail('Invalid blinds');
  const ps = players.filter((p) => p.stack > 0).sort((a, b) => a.seat - b.seat);
  if (ps.length < 2) fail('Need at least two seated players with chips');
  if (new Set(ps.map((p) => p.seat)).size !== ps.length) fail('Two players share a seat');
  const bi = ps.findIndex((p) => p.seat === button);
  if (bi < 0) fail('The button must be on a seated player with chips');
  const n = ps.length;
  const sbI = n === 2 ? bi : (bi + 1) % n;
  const bbI = (sbI + 1) % n;
  const h = {
    no: handNo, smallBlind, bigBlind, button,
    sbSeat: ps[sbI].seat, bbSeat: ps[bbI].seat,
    players: ps.map((p) => ({
      id: p.id, name: p.name, seat: p.seat, stack: p.stack,
      bet: 0, total: 0, folded: false, allIn: false, actedAt: null, last: null,
    })),
    street: 'preflop', toAct: null, currentBet: bigBlind, minRaise: bigBlind,
    seq: 0, runout: null, pots: null, result: null, last: null,
  };
  const post = (p, amt) => {
    const a = Math.min(amt, p.stack);
    p.stack -= a; p.bet += a; p.total += a;
    if (p.stack === 0) p.allIn = true;
    return a;
  };
  const sbP = h.players[sbI], bbP = h.players[bbI];
  const sbA = post(sbP, smallBlind), bbA = post(bbP, bigBlind);
  h.last = `Blinds ${sbA}/${bbA}`;
  const first = nextToAct(h, h.bbSeat);
  if (first) h.toAct = first.id; else endStreet(h);
  return h;
}

// ---------- legal actions ----------
function legalActions(h) {
  if (!h || !STREETS.includes(h.street) || h.toAct === null) return null;
  const p = byId(h, h.toAct);
  const owe = h.currentBet - p.bet;
  const toCall = Math.min(owe, p.stack);
  const maxTo = p.bet + p.stack;
  const othersCanBet = h.players.some((o) => o !== p && canBet(o));
  const reopened = p.actedAt === null || h.currentBet - p.actedAt >= h.minRaise;
  const canRaise = othersCanBet && reopened && maxTo > h.currentBet;
  const fullTo = h.currentBet + h.minRaise;
  return {
    playerId: p.id,
    stack: p.stack, bet: p.bet, currentBet: h.currentBet,
    toCall, callIsAllIn: owe > 0 && p.stack <= owe,
    canCheck: owe <= 0, canCall: owe > 0,
    canRaise, raiseWord: h.currentBet === 0 ? 'Bet' : 'Raise',
    minTo: canRaise ? Math.min(fullTo, maxTo) : null,
    maxTo: canRaise ? maxTo : null,
    pot: chipsInMiddle(h),
  };
}

// ---------- actions ----------
// action: fold | check | call | bet | raise (amount = total "to" for this street) | allin
function applyAction(hand, playerId, action, amount) {
  const h = clone(hand);
  if (!STREETS.includes(h.street)) fail('No betting in progress');
  if (h.toAct !== playerId) {
    const who = byId(h, h.toAct);
    fail(who ? `It is ${who.name}'s turn` : 'Nobody is to act');
  }
  const L = legalActions(h);
  const p = byId(h, playerId);
  const put = (to) => {
    const a = to - p.bet;
    p.stack -= a; p.bet = to; p.total += a;
    if (p.stack === 0) p.allIn = true;
  };
  let msg;
  if (action === 'allin') {
    if (p.bet + p.stack <= h.currentBet) action = 'call';
    else if (L.canRaise) { action = 'raise'; amount = L.maxTo; }
    else fail(L.canCall ? `${p.name} can only call or fold` : `${p.name} can only check or fold`);
  }
  if (action === 'bet') action = 'raise';
  switch (action) {
    case 'fold':
      p.folded = true; p.last = 'Fold'; msg = `${p.name} folds`;
      break;
    case 'check':
      if (!L.canCheck) fail(`${p.name} must call ${L.toCall} or fold`);
      p.actedAt = h.currentBet; p.last = 'Check'; msg = `${p.name} checks`;
      break;
    case 'call': {
      if (!L.canCall) fail('Nothing to call; check instead');
      put(p.bet + L.toCall);
      p.actedAt = h.currentBet;
      p.last = p.allIn ? 'All-in' : 'Call';
      msg = `${p.name} calls ${L.toCall}${p.allIn ? ' (all-in)' : ''}`;
      break;
    }
    case 'raise': {
      if (!L.canRaise) fail(L.canCall ? `${p.name} can only call or fold` : `${p.name} can only check or fold`);
      const to = typeof amount === 'string' && amount.trim() !== '' ? Number(amount) : amount;
      if (!isInt(to, 1)) fail('Amount must be a whole number');
      if (to > L.maxTo) fail(`${p.name} only has ${L.maxTo} in total`);
      if (to < L.minTo) fail(`Minimum ${L.raiseWord.toLowerCase()} is to ${L.minTo}`);
      const word = L.raiseWord;
      const increment = to - h.currentBet;
      put(to);
      if (increment >= h.minRaise) h.minRaise = increment; // full raise; short all-ins don't change it
      h.currentBet = to;
      p.actedAt = to;
      p.last = p.allIn ? 'All-in' : word === 'Bet' ? 'Bet' : 'Raise';
      msg = `${p.name} ${word === 'Bet' ? 'bets' : 'raises to'} ${to}${p.allIn ? ' (all-in)' : ''}`;
      break;
    }
    default:
      fail('Unknown action');
  }
  h.seq++;
  h.last = msg;
  const live = h.players.filter((x) => !x.folded);
  if (live.length === 1) winUncontested(h, live[0]);
  else {
    const next = nextToAct(h, p.seat);
    if (next) h.toAct = next.id; else endStreet(h);
  }
  return { hand: h, msg };
}

function endStreet(h) {
  for (const p of h.players) { p.bet = 0; p.actedAt = null; }
  h.currentBet = 0;
  h.minRaise = h.bigBlind;
  h.toAct = null;
  const i = STREETS.indexOf(h.street);
  const able = h.players.filter(canBet);
  if (i === STREETS.length - 1) return showdown(h, null);
  if (able.length <= 1) return showdown(h, STREETS[i + 1]);
  h.street = STREETS[i + 1];
  for (const p of h.players) if (!p.folded) p.last = p.allIn ? 'All-in' : null;
  h.toAct = nextToAct(h, h.button).id;
}

function winUncontested(h, w) {
  const amount = h.players.reduce((s, p) => s + p.total, 0);
  for (const p of h.players) p.bet = 0;
  w.stack += amount;
  h.toAct = null;
  h.street = 'done';
  h.pots = [{ amount, eligible: [w.id], winners: [w.id], shares: { [w.id]: amount } }];
  h.result = [`${w.name} wins ${amount}`];
  h.last = `${w.name} wins ${amount} uncontested`;
}

function showdown(h, runout) {
  h.street = 'showdown';
  h.toAct = null;
  h.runout = runout;
  h.pots = computePots(h.players).map((p) => ({ ...p, winners: null, shares: null }));
  h.pots.forEach((pot, i) => { if (pot.eligible.length === 1) settle(h, i, pot.eligible); });
  finishIfDone(h);
}

// Odd chips go one each to winners in clockwise order starting left of the button.
function settle(h, potIndex, winnerIds) {
  const pot = h.pots[potIndex];
  const order = (id) => (byId(h, id).seat - h.button - 1 + 1000) % 1000;
  const ws = [...winnerIds].sort((a, b) => order(a) - order(b));
  const share = Math.floor(pot.amount / ws.length);
  let rem = pot.amount - share * ws.length;
  pot.winners = ws;
  pot.shares = {};
  for (const id of ws) {
    const amt = share + (rem-- > 0 ? 1 : 0);
    pot.shares[id] = amt;
    byId(h, id).stack += amt;
  }
}

function finishIfDone(h) {
  if (!h.pots.every((p) => p.winners)) return;
  h.street = 'done';
  const contested = h.pots.filter((p) => p.eligible.length > 1);
  const name = (id) => byId(h, id).name;
  h.result = h.pots.map((pot, i) => {
    if (pot.eligible.length === 1) return `${name(pot.winners[0])} gets ${pot.amount} back`;
    const label = contested.length > 1 ? (i === 0 ? 'Main pot: ' : `Side pot ${i}: `) : '';
    return pot.winners.length === 1
      ? `${label}${name(pot.winners[0])} wins ${pot.amount}`
      : `${label}${pot.winners.map(name).join(' & ')} split ${pot.amount}`;
  });
}

function awardPot(hand, potIndex, winnerIds) {
  const h = clone(hand);
  if (h.street !== 'showdown') fail('Not at showdown');
  const pot = h.pots[potIndex];
  if (!pot) fail('No such pot');
  if (pot.winners) fail('That pot is already awarded');
  if (!Array.isArray(winnerIds) || !winnerIds.length) fail('Pick at least one winner');
  const ids = [...new Set(winnerIds)];
  for (const id of ids) if (!pot.eligible.includes(id)) fail(`${byId(h, id)?.name || 'That player'} is not in this pot`);
  settle(h, potIndex, ids);
  const names = pot.winners.map((id) => `${byId(h, id).name} ${pot.shares[id]}`).join(', ');
  const label = potIndex === 0 ? 'Main pot' : `Side pot ${potIndex}`;
  const msg = `${label} (${pot.amount}): ${names}`;
  h.seq++;
  h.last = msg;
  finishIfDone(h);
  return { hand: h, msg };
}

// Refund every contribution and return the hand as "cancelled" (stacks restored).
function cancelHand(hand) {
  const h = clone(hand);
  if (!h || h.street === 'done') fail('No hand in progress');
  if (h.street === 'showdown') {
    // Undo any awards already made, then refund contributions.
    for (const pot of h.pots) if (pot.shares) for (const [id, a] of Object.entries(pot.shares)) byId(h, Number(id)).stack -= a;
  }
  const refunded = h.players.reduce((s, p) => s + p.total, 0);
  for (const p of h.players) { p.stack += p.total; p.total = 0; p.bet = 0; }
  h.street = 'cancelled';
  h.toAct = null;
  h.pots = null;
  return { hand: h, refunded };
}

// Chips that are not in anyone's stack right now.
function chipsInMiddle(h) {
  if (!h || h.street === 'done' || h.street === 'cancelled') return 0;
  if (h.street === 'showdown') return h.pots.filter((p) => !p.winners).reduce((s, p) => s + p.amount, 0);
  return h.players.reduce((s, p) => s + p.total, 0);
}

// Pots to show in the middle of the table: during betting, chips gathered from earlier streets
// (this street's bets are shown in front of each player).
function displayPots(h) {
  if (!h) return [];
  if (STREETS.includes(h.street)) return computePots(h.players, (p) => p.total - p.bet);
  return h.pots || [];
}

function instruction(h) {
  if (!h) return '';
  switch (h.street) {
    case 'preflop': return 'Deal two cards each';
    case 'flop': return 'Deal the flop';
    case 'turn': return 'Deal the turn';
    case 'river': return 'Deal the river';
    case 'showdown': {
      const rest = { flop: 'flop, turn and river', turn: 'turn and river', river: 'river' }[h.runout];
      return rest ? `All in: deal the ${rest}, then show hands` : 'Showdown: players show their cards';
    }
    case 'done': return 'Hand over';
    default: return '';
  }
}

module.exports = {
  STREETS, EngineError, chooseButton, startHand, legalActions, applyAction, awardPot,
  cancelHand, chipsInMiddle, displayPots, computePots, instruction,
};

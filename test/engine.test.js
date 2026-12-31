'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../public/game-engine');

function createState() {
  return {
    players: [],
    deck: [],
    discard: [],
    currentColor: 'red',
    currentIdx: 0,
    direction: 1,
    pendingDraw: 0,
    minStackVal: 0,
    gameOver: false,
    ticker: '',
    winnerTitle: '',
    winnerDesc: '',
    cardUid: 1
  };
}

function makePlayer(id, name, hand = [], opts = {}) {
  return {
    id,
    name,
    avatar: '😎',
    isHuman: opts.isHuman ?? true,
    eliminated: opts.eliminated ?? false,
    unoSaid: opts.unoSaid ?? false,
    disconnected: opts.disconnected ?? false,
    hand
  };
}

test('buildDeck creates 140 cards with valid colors and unique IDs', () => {
  const s = createState();
  const deck = engine.buildDeck(s);
  assert.equal(deck.length, 140);
  const ids = new Set(deck.map(c => c.id));
  assert.equal(ids.size, 140);
  const wilds = deck.filter(c => c.color === 'wild');
  assert.equal(wilds.length, 16);
});

test('stacking allows equal or greater draw values and blocks non-draw/smaller cards', () => {
  const s = createState();
  s.pendingDraw = 4;
  s.minStackVal = 4;
  const top = { id: 1, color: 'red', value: '+4' };

  assert.equal(engine.isPlayable(s, { id: 2, color: 'red', value: '+2' }, top), false);
  assert.equal(engine.isPlayable(s, { id: 3, color: 'red', value: 'skip' }, top), false);
  assert.equal(engine.isPlayable(s, { id: 4, color: 'blue', value: '+4' }, top), true);
  assert.equal(engine.isPlayable(s, { id: 5, color: 'wild', value: 'rev+4' }, top), true);
  assert.equal(engine.isPlayable(s, { id: 6, color: 'wild', value: '+6' }, top), true);
  assert.equal(engine.isPlayable(s, { id: 7, color: 'wild', value: '+10' }, top), true);
});

test('discard_all with 2 matching cards wins immediately without UNO penalty', () => {
  const s = createState();
  const da = { id: 1, color: 'red', value: 'discard_all' };
  const r5 = { id: 2, color: 'red', value: '5' };
  const p0 = makePlayer(0, 'A', [da, r5], { unoSaid: false });
  const p1 = makePlayer(1, 'B', [{ id: 3, color: 'blue', value: '2' }]);
  s.players = [p0, p1];
  s.discard = [{ id: 9, color: 'red', value: '1' }];
  s.deck = [{ id: 10, color: 'red', value: '8' }, { id: 11, color: 'red', value: '9' }];

  const res = engine.applyPlayCard(s, p0, da);
  assert.equal(p0.hand.length, 0);
  assert.equal(res.actorId, 0);
  assert.equal(res.playedCards.length, 2);
  assert.ok(res.winner);
  assert.equal(res.winner.winner.id, 0);
});

test('discard_all reducing 3 cards to 1 applies UNO penalty AFTER discarding', () => {
  const s = createState();
  const da = { id: 1, color: 'red', value: 'discard_all' };
  const r5 = { id: 2, color: 'red', value: '5' };
  const b9 = { id: 3, color: 'blue', value: '9' };
  const p0 = makePlayer(0, 'A', [da, r5, b9], { unoSaid: false });
  const p1 = makePlayer(1, 'B', [{ id: 4, color: 'green', value: '2' }]);
  s.players = [p0, p1];
  s.discard = [{ id: 9, color: 'red', value: '1' }];
  // Even if penalty cards are red, they must NOT be swept away by discard_all!
  s.deck = [{ id: 10, color: 'red', value: '8' }, { id: 11, color: 'red', value: '9' }];

  const res = engine.applyPlayCard(s, p0, da);
  assert.equal(res.winner, null);
  assert.equal(p0.hand.length, 3); // b9 + 2 penalty red cards kept intact
  assert.equal(res.sfx, 'boom');
  assert.ok(res.toasts.some(t => t.text.includes('UNO চাপেননি')));
});

test('discard_all reducing 3 cards to 1 with unoSaid=true triggers no penalty', () => {
  const s = createState();
  const da = { id: 1, color: 'red', value: 'discard_all' };
  const p0 = makePlayer(0, 'A', [da, { id: 2, color: 'red', value: '5' }, { id: 3, color: 'blue', value: '9' }], { unoSaid: true });
  const p1 = makePlayer(1, 'B', [{ id: 4, color: 'green', value: '2' }]);
  s.players = [p0, p1];
  s.discard = [{ id: 9, color: 'red', value: '1' }];
  s.deck = [{ id: 10, color: 'green', value: '8' }];

  const res = engine.applyPlayCard(s, p0, da);
  assert.equal(p0.hand.length, 1);
  assert.equal(p0.unoSaid, false);
  assert.equal(res.sfx, 'uno');
});

test('playing 7 as last card wins immediately instead of swapping empty hand', () => {
  const s = createState();
  const card7 = { id: 1, color: 'yellow', value: '7' };
  const p0 = makePlayer(0, 'A', [card7]);
  const p1 = makePlayer(1, 'B', [{ id: 2, color: 'blue', value: '3' }, { id: 3, color: 'red', value: '4' }]);
  s.players = [p0, p1];
  s.discard = [{ id: 9, color: 'yellow', value: '2' }];

  const res = engine.applyPlayCard(s, p0, card7, null, p1);
  assert.ok(res.winner);
  assert.equal(res.winner.winner.id, 0);
  assert.equal(p0.hand.length, 0);
  assert.equal(p1.hand.length, 2);
});

test('roulette eliminating victim advances to next active player without extra skip', () => {
  const s = createState();
  const rCard = { id: 1, color: 'wild', value: 'roulette' };
  const p0 = makePlayer(0, 'A', [rCard, { id: 2, color: 'red', value: '1' }], { unoSaid: true });
  const p1 = makePlayer(1, 'B', Array.from({ length: 24 }, (_, i) => ({ id: 100 + i, color: 'green', value: '1' })));
  const p2 = makePlayer(2, 'C', [{ id: 3, color: 'yellow', value: '2' }]);
  s.players = [p0, p1, p2];
  s.discard = [{ id: 9, color: 'red', value: '5' }];
  // Top card is blue, chosen color is red -> draws 1 card -> hits 25 -> Mercy KO!
  s.deck = [{ id: 200, color: 'blue', value: '9' }];

  const res = engine.applyPlayCard(s, p0, rCard, 'red');
  assert.equal(p1.eliminated, true);
  assert.equal(res.victimEliminated, true);
  assert.equal(res.winner, null);
  // MUST advance to Player 2 (C), NOT skip C and wrap back to Player 0 (A)!
  assert.equal(s.currentIdx, 2);
});

test('roulette without elimination still skips the victim', () => {
  const s = createState();
  const rCard = { id: 1, color: 'wild', value: 'roulette' };
  const p0 = makePlayer(0, 'A', [rCard, { id: 2, color: 'red', value: '1' }], { unoSaid: true });
  const p1 = makePlayer(1, 'B', [{ id: 3, color: 'green', value: '1' }]);
  const p2 = makePlayer(2, 'C', [{ id: 4, color: 'yellow', value: '2' }]);
  const p3 = makePlayer(3, 'D', [{ id: 5, color: 'blue', value: '3' }]);
  s.players = [p0, p1, p2, p3];
  s.discard = [{ id: 9, color: 'red', value: '5' }];
  s.deck = [{ id: 200, color: 'red', value: '9' }];

  const res = engine.applyPlayCard(s, p0, rCard, 'red');
  assert.equal(p1.eliminated, false);
  assert.equal(res.victimEliminated, false);
  assert.equal(s.currentIdx, 2); // P1 drew & was skipped -> P2 plays
});

test('0 card rotates hands clockwise skipping eliminated players', () => {
  const s = createState();
  const zero = { id: 1, color: 'red', value: '0' };
  const p0 = makePlayer(0, 'A', [zero, { id: 10, color: 'red', value: '1' }], { unoSaid: true });
  const p1 = makePlayer(1, 'B', [], { eliminated: true });
  const p2 = makePlayer(2, 'C', [{ id: 20, color: 'blue', value: '2' }]);
  const p3 = makePlayer(3, 'D', [{ id: 30, color: 'green', value: '3' }]);
  s.players = [p0, p1, p2, p3];
  s.discard = [{ id: 9, color: 'red', value: '5' }];

  engine.applyPlayCard(s, p0, zero);
  // Active order: p0 -> p2 -> p3
  assert.equal(p2.hand[0].id, 10);
  assert.equal(p3.hand[0].id, 20);
  assert.equal(p0.hand[0].id, 30);
});

test('pickUniqueBotName avoids duplicate bot names', () => {
  const used = [];
  for (let i = 0; i < 6; i++) {
    const name = engine.pickUniqueBotName(used);
    assert.equal(used.includes(name), false);
    used.push(name);
  }
});

test('compareCards orders +2 before +4 before +10', () => {
  const cards = [
    { color: 'wild', value: '+10' },
    { color: 'red', value: '+4' },
    { color: 'red', value: '+2' },
    { color: 'red', value: '9' },
    { color: 'red', value: '2' },
    { color: 'wild', value: '+6' }
  ];
  cards.sort(engine.compareCards);
  assert.deepEqual(cards.map(c => c.value), ['2', '9', '+2', '+4', '+6', '+10']);
});

test('takeStackedPenalty eliminates player at 25+ cards and declares last survivor winner', () => {
  const s = createState();
  const p0 = makePlayer(0, 'A', [{ id: 1, color: 'red', value: '1' }]);
  const p1 = makePlayer(1, 'B', Array.from({ length: 20 }, (_, i) => ({ id: 50 + i, color: 'blue', value: '1' })));
  s.players = [p0, p1];
  s.pendingDraw = 6;
  s.minStackVal = 6;
  s.currentIdx = 1;
  s.deck = Array.from({ length: 10 }, (_, i) => ({ id: 200 + i, color: 'green', value: '2' }));

  const res = engine.takeStackedPenalty(s, p1);
  assert.equal(res.eliminated, true);
  assert.equal(p1.eliminated, true);
  assert.ok(res.winner);
  assert.equal(res.winner.winner.id, 0);
  assert.equal(res.sfx, 'ko');
});

test('drawOne recycles discard safely when deck is empty', () => {
  const s = createState();
  s.deck = [];
  s.discard = [
    { id: 1, color: 'red', value: '1' },
    { id: 2, color: 'blue', value: '2' },
    { id: 3, color: 'green', value: '3' }
  ];
  const drawn = engine.drawOne(s);
  assert.ok([1, 2].includes(drawn.id));
  assert.equal(s.discard.length, 1);
  assert.equal(s.discard[0].id, 3);
});

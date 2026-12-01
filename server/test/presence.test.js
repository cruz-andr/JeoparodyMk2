/**
 * The picker's pointer: who may point, at what, and how often.
 * Run with: node server/test/presence.test.js
 */
import assert from 'node:assert/strict';
import { GameStateManager } from '../socket/GameStateManager.js';
import { createGameActions } from '../socket/actions.js';
import { pointerFor, createPointBudget, POINT_BURST } from '../socket/presence.js';

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed += 1; } catch (err) { failures.push({ name, err }); }
}

const grid = () => Array.from({ length: 3 }, (_, c) => Array.from({ length: 2 }, (_, r) => ({
  category: `C${c}`, points: (r + 1) * 200, answer: `clue ${c}-${r}`, question: `response ${c}-${r}`, revealed: false,
})));

/** A room mid game, with alice holding the pick. */
function mkRoom({ type = 'multiplayer' } = {}) {
  return {
    type,
    hostId: type === 'host' ? 'host' : 'alice',
    players: new Map([['alice', {}], ['bob', {}]]),
    gameState: { phase: 'playing', questions: grid(), currentPickerId: 'alice', currentQuestion: null },
  };
}

test('the picker may point at a live tile, a category, or nothing', () => {
  const room = mkRoom();
  assert.deepEqual(pointerFor(room, 'alice', 1, 0), { playerId: 'alice', categoryIndex: 1, pointIndex: 0 });
  assert.deepEqual(pointerFor(room, 'alice', 2, null), { playerId: 'alice', categoryIndex: 2, pointIndex: null });
  assert.deepEqual(pointerFor(room, 'alice', null, null), { playerId: 'alice', categoryIndex: null, pointIndex: null });
});

test('nobody but the picker may point', () => {
  const room = mkRoom();
  assert.equal(pointerFor(room, 'bob', 1, 0), null, 'another player');
  assert.equal(pointerFor(room, 'mallory', 1, 0), null, 'a stranger');
  assert.equal(pointerFor(room, null, 1, 0), null, 'nobody at all');
  assert.equal(pointerFor(room, 'bob', null, null), null, 'not even to clear it');
  room.gameState.currentPickerId = 'bob';
  assert.equal(pointerFor(room, 'alice', 1, 0), null, 'the pick moved on');
  assert.ok(pointerFor(room, 'bob', 1, 0), 'and the new picker has it');
});

test('a hosted room\'s board is the host\'s to point at', () => {
  const room = mkRoom({ type: 'host' });
  room.gameState.currentPickerId = 'host';
  assert.ok(pointerFor(room, 'host', 0, 0));
  room.gameState.currentPickerId = 'alice'; // whatever the picker field says
  assert.equal(pointerFor(room, 'alice', 0, 0), null);
  assert.ok(pointerFor(room, 'host', 0, 0));
});

test('no pointing while a clue is up, between rounds, or with no board', () => {
  const room = mkRoom();
  room.gameState.currentQuestion = { categoryIndex: 0, pointIndex: 0 };
  assert.equal(pointerFor(room, 'alice', 1, 0), null, 'a clue is up');
  room.gameState.currentQuestion = null;
  for (const phase of ['roundEnd', 'finalJeopardy', 'finished']) {
    room.gameState.phase = phase;
    assert.equal(pointerFor(room, 'alice', 1, 0), null, phase);
  }
  assert.equal(pointerFor({ ...mkRoom(), gameState: { currentPickerId: 'alice' } }, 'alice', 0, 0), null, 'no board');
  assert.equal(pointerFor(undefined, 'alice', 0, 0), null, 'no room');
});

test('only a live tile on the board, named by whole numbers', () => {
  const room = mkRoom();
  room.gameState.questions[1][0].revealed = true;
  assert.equal(pointerFor(room, 'alice', 1, 0), null, 'a played clue');
  for (const [c, r] of [[3, 0], [-1, 0], [0, 2], [0, -1], [0.5, 0], [0, 1.5], ['0', 0], [0, '1'], [{}, 0]]) {
    assert.equal(pointerFor(room, 'alice', c, r), null, `${JSON.stringify([c, r])}`);
  }
});

test('the pointer goes to everyone else and the room is left alone', () => {
  const gm = new GameStateManager();
  const told = [];
  const actions = createGameActions({
    gameManager: gm,
    emitRoom: (code, event) => told.push({ code, event, to: 'room' }),
    emitOthers: (code, playerId, event, payload) => told.push({ code, event, payload, except: playerId }),
    archiveRoom: () => {},
  });
  const room = mkRoom();
  gm.rooms.set('ABCD', room);
  const before = JSON.stringify(room.gameState);

  assert.ok(actions.pointAt('alice', 'ABCD', 2, 1));
  assert.deepEqual(told, [{
    code: 'ABCD', event: 'game:picker-pointer', except: 'alice',
    payload: { playerId: 'alice', categoryIndex: 2, pointIndex: 1 },
  }]);
  assert.equal(actions.pointAt('bob', 'ABCD', 2, 1), null, 'refused');
  assert.equal(actions.pointAt('alice', 'NOPE', 2, 1), null, 'no such room');
  assert.equal(told.length, 1, 'and nothing was relayed for either');
  assert.equal(JSON.stringify(room.gameState), before, 'the game is untouched');
});

test('a turning phone wheel may say where it is, and nothing else rides along', () => {
  const room = mkRoom();
  const cats = room.gameState.questions.length;
  assert.deepEqual(pointerFor(room, 'alice', 2, null, 2.4567), { playerId: 'alice', categoryIndex: 2, pointIndex: null, spin: 2.46 });
  assert.deepEqual(pointerFor(room, 'alice', 0, null, 0), { playerId: 'alice', categoryIndex: 0, pointIndex: null, spin: 0 });
  for (const bad of [-0.5, cats, cats + 3, NaN, Infinity, '1.5', { x: 1 }, null, undefined]) {
    assert.deepEqual(pointerFor(room, 'alice', 2, null, bad), { playerId: 'alice', categoryIndex: 2, pointIndex: null }, `spin ${String(bad)} is dropped`);
  }
  assert.deepEqual(pointerFor(room, 'alice', 1, 0, 1.5), { playerId: 'alice', categoryIndex: 1, pointIndex: 0 }, 'a tile carries no spin');
  assert.equal(pointerFor(room, 'bob', 2, null, 2.5), null, 'and only the picker may spin');
});

test('a socket may burst a little and is then held to a trickle', () => {
  const budget = createPointBudget();
  let allowed = 0;
  for (let i = 0; i < 50; i++) if (budget.allow(1000)) allowed += 1;
  assert.equal(allowed, POINT_BURST, 'a flood in one instant gets the burst');
  assert.equal(budget.allow(1050), false, 'fifty ms later, under one token back');
  assert.equal(budget.allow(1100), true, 'a hundred ms later, one');
  /* Ten a second, which is what the page sends at most, is never refused. */
  const steady = createPointBudget();
  let refused = 0;
  for (let t = 0; t < 10_000; t += 100) if (!steady.allow(t)) refused += 1;
  assert.equal(refused, 0);
});

console.log(`\n${passed} passed, ${failures.length} failed\n`);
for (const { name, err } of failures) {
  console.log(`  FAIL  ${name}`);
  console.log(`        ${err.message.split('\n').slice(0, 3).join('\n        ')}`);
}
process.exit(failures.length ? 1 : 0);

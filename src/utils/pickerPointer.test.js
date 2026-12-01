/**
 * The picker's pointer on the page: the throttle out and the filter in.
 * Run with: node src/utils/pickerPointer.test.js
 */
import assert from 'node:assert/strict';
import { createPointerSender, pointerView, seatColor, SEAT_COLORS, POINT_GAP_MS } from './pickerPointer.js';

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed += 1; } catch (err) { failures.push(`${name}\n    ${err.message}`); }
}

function mkSender() {
  let t = 0;
  const due = new Map();
  let seq = 0;
  const sent = [];
  const sender = createPointerSender({
    send: (c, r) => sent.push([c, r]),
    now: () => t,
    schedule: (fn, ms) => { const id = ++seq; due.set(id, { at: t + ms, fn }); return id; },
    cancel: (id) => due.delete(id),
  });
  const advance = (ms) => {
    t += ms;
    for (const [id, d] of [...due]) if (d.at <= t) { due.delete(id); d.fn(); }
  };
  return { sender, sent, advance };
}

test('the first point goes at once, and a repeat does not go at all', () => {
  const { sender, sent, advance } = mkSender();
  sender.point(1, 2);
  assert.deepEqual(sent, [[1, 2]]);
  advance(500);
  sender.point(1, 2);
  advance(500);
  assert.deepEqual(sent, [[1, 2]]);
});

test('a sweep across the board sends at most one per gap, ending where it stopped', () => {
  const { sender, sent, advance } = mkSender();
  for (let i = 0; i < 30; i++) {
    sender.point(i % 6, Math.floor(i / 6));
    advance(10); // a mouse crossing a tile every 10ms
  }
  advance(POINT_GAP_MS);
  assert.ok(sent.length <= 4, `${sent.length} sent for 300ms of movement`);
  assert.deepEqual(sent[sent.length - 1], [29 % 6, 4], 'the last tile is the one the room sees');
});

test('wandering off and back inside the gap sends nothing new', () => {
  const { sender, sent, advance } = mkSender();
  sender.point(0, 0);
  sender.point(3, 3);
  sender.point(0, 0);
  advance(POINT_GAP_MS);
  assert.deepEqual(sent, [[0, 0]]);
});

test('a category alone, and clearing, are pointers too', () => {
  const { sender, sent, advance } = mkSender();
  sender.point(4, null);
  advance(POINT_GAP_MS);
  sender.point(null, 3); // no category means nothing, whatever the row says
  assert.deepEqual(sent, [[4, null], [null, null]]);
});

test('reset forgets the last pointer and drops anything held', () => {
  const { sender, sent, advance } = mkSender();
  sender.point(2, 2);
  sender.point(3, 3); // held
  sender.reset();
  advance(POINT_GAP_MS * 2);
  assert.deepEqual(sent, [[2, 2]], 'the held one never went');
  sender.point(2, 2);
  assert.deepEqual(sent, [[2, 2], [2, 2]], 'and a new turn sends even what was sent before');
});

const players = [{ id: 'a', displayName: 'Ada' }, { id: 'b', displayName: 'Bo' }];
const base = { holderId: 'a', myId: 'b', active: true, players, revealed: new Set() };

test('the holder\'s pointer is drawn on somebody else\'s screen, named and coloured', () => {
  assert.deepEqual(pointerView({ playerId: 'a', categoryIndex: 1, pointIndex: 3 }, base), {
    playerId: 'a', categoryIndex: 1, pointIndex: 3, name: 'Ada', color: SEAT_COLORS[0],
  });
  assert.equal(pointerView({ playerId: 'a', categoryIndex: 2, pointIndex: null }, base).pointIndex, null);
});

test('nothing is drawn that is stale, cleared, played or your own', () => {
  const p = { playerId: 'a', categoryIndex: 1, pointIndex: 3 };
  assert.equal(pointerView(p, { ...base, active: false }), null, 'a clue is up');
  assert.equal(pointerView(p, { ...base, holderId: 'b' }), null, 'the pick moved on');
  assert.equal(pointerView(p, { ...base, myId: 'a' }), null, 'my own');
  assert.equal(pointerView({ ...p, categoryIndex: null }, base), null, 'cleared');
  assert.equal(pointerView(p, { ...base, revealed: new Set(['1-3']) }), null, 'played since');
  assert.equal(pointerView(null, base), null);
});

test('each seat has its own colour', () => {
  assert.equal(seatColor(players, 'a'), SEAT_COLORS[0]);
  assert.equal(seatColor(players, 'b'), SEAT_COLORS[1]);
  assert.equal(seatColor(players, 'nobody'), SEAT_COLORS[0]);
});

console.log(`\n${passed} passed, ${failures.length} failed\n`);
failures.forEach((f) => console.log(`  FAIL  ${f}`));
process.exit(failures.length ? 1 : 0);

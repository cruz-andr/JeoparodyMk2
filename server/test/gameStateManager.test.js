/**
 * Verification harness for GameStateManager.
 * Run with: node server/test/gameStateManager.test.js
 *
 * No framework — plain assertions so it runs anywhere with zero install.
 */
import assert from 'node:assert/strict';
import { GameStateManager, placeDailyDoubles, finalSketch, FINAL_SKETCH_MAX } from '../socket/GameStateManager.js';

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    failures.push({ name, err });
  }
}

// --- helpers -------------------------------------------------------------

let socketSeq = 0;
const mkSocket = (sessionId) => ({
  id: `socket-${socketSeq++}`,
  sessionId: sessionId || `session-${socketSeq}`,
});

// Builds a 6x5 board where every clue is worth (pointIndex+1)*200.
const mkBoard = (categories = 6, rows = 5) =>
  Array.from({ length: categories }, (_, c) =>
    Array.from({ length: rows }, (_, r) => ({
      category: `CAT${c}`,
      points: (r + 1) * 200,
      answer: `clue ${c}-${r}`,
      question: `What is answer ${c}-${r}?`,
      revealed: false,
    }))
  );

/** Room with `count` players mid-game, first player holding the pick. */
function mkGame({ count = 3, type = 'multiplayer', settings = {} } = {}) {
  const gm = new GameStateManager();
  const sockets = Array.from({ length: count }, () => mkSocket());
  const room = gm.createRoom(type, sockets[0], { enableDailyDouble: false, ...settings });
  sockets.forEach((s, i) => gm.joinRoom(s, room.code, `Player${i}`));
  gm.setQuestions(room.code, mkBoard(), ['A', 'B', 'C', 'D', 'E', 'F'], sockets[0].sessionId);
  return { gm, room, sockets, code: room.code };
}

// =========================================================================
// 1. Buzzer deadlock
// =========================================================================

test('recordBuzz rejects a buzz when no window is open', () => {
  const { gm, code, sockets } = mkGame();
  gm.selectQuestion(sockets[0], code, 0, 0);
  // selectQuestion does not open the window; the handler does.
  assert.equal(gm.recordBuzz(code, sockets[1].sessionId, 10), false);
});

test('recordBuzz accepts the first eligible buzz and marks buzzReceived', () => {
  const { gm, code, sockets, room } = mkGame();
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  assert.equal(gm.recordBuzz(code, sockets[1].sessionId, 10), true);
  assert.equal(room.gameState.buzzReceived, true);
});

/* Every buzz inside the 500ms collection window was marked as having had its
   shot, so the players who lost the race were locked out of a clue they never
   answered. On the show only the one who answered is. */
test('a player who lost the buzz race can buzz again after a wrong answer', () => {
  const { gm, code, sockets } = mkGame({ count: 2 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  gm.recordBuzz(code, sockets[0].sessionId, 10);
  gm.recordBuzz(code, sockets[1].sessionId, 20);
  assert.equal(gm.determineBuzzerWinner(code).playerId, sockets[0].sessionId);

  const result = gm.handleAnswer(code, sockets[0].sessionId, false);
  assert.equal(result.canBuzzAgain, true, 'the runner-up still gets a go');
  gm.startBuzzWindow(code);
  assert.equal(gm.recordBuzz(code, sockets[1].sessionId, 30), true);
  assert.equal(gm.recordBuzz(code, sockets[0].sessionId, 30), false, 'the one who answered is out');
});

test('one buzz per player per window', () => {
  const { gm, code, sockets, room } = mkGame({ count: 2 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  assert.equal(gm.recordBuzz(code, sockets[1].sessionId, 10), true);
  assert.equal(gm.recordBuzz(code, sockets[1].sessionId, 5), false);
  assert.equal(Object.keys(room.gameState.buzzes).length, 1);
});

/* Skips were taken after someone had buzzed. The others skipping inside the
   collection window counted everyone out, the buzz timeout fired, and the
   buzzer's answer was thrown away. */
test('nobody can skip a clue someone has buzzed in on', () => {
  const { gm, code, sockets } = mkGame({ count: 3 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  gm.recordBuzz(code, sockets[0].sessionId, 10);
  assert.equal(gm.playerSkipped(code, sockets[1].sessionId), null, 'inside the collection window');
  gm.determineBuzzerWinner(code);
  assert.equal(gm.playerSkipped(code, sockets[2].sessionId), null, 'while they answer');
});

test('a skip is taken again once a wrong answer reopens the clue', () => {
  const { gm, code, sockets } = mkGame({ count: 3 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  gm.recordBuzz(code, sockets[0].sessionId, 10);
  gm.determineBuzzerWinner(code);
  gm.handleAnswer(code, sockets[0].sessionId, false);
  gm.startBuzzWindow(code);
  assert.ok(gm.playerSkipped(code, sockets[1].sessionId));
});

test('a re-buzz from a player who already answered is rejected and leaves buzzReceived false', () => {
  const { gm, code, sockets, room } = mkGame();
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);

  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);
  const result = gm.handleAnswer(code, sockets[1].sessionId, false);
  assert.equal(result.canBuzzAgain, true, 'two other players remain');

  // New window for the remaining players.
  gm.startBuzzWindow(code);
  assert.equal(room.gameState.buzzReceived, false, 'window resets the flag');

  // The player who already had their shot buzzes again.
  assert.equal(gm.recordBuzz(code, sockets[1].sessionId, 5), false, 'rejected');
  assert.equal(
    room.gameState.buzzReceived,
    false,
    'a rejected buzz must not suppress the timeout — this was the deadlock'
  );
});

test('a second buzz after a winner is locked in is rejected', () => {
  const { gm, code, sockets } = mkGame();
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);
  assert.equal(gm.recordBuzz(code, sockets[2].sessionId, 20), false);
});

// =========================================================================
// 2. Server-authoritative scoring
// =========================================================================

test('handleAnswer scores from the board, ignoring any client value', () => {
  const { gm, code, sockets, room } = mkGame();
  gm.selectQuestion(sockets[0], code, 2, 3); // (3+1)*200 = 800
  gm.startBuzzWindow(code);
  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);

  const res = gm.handleAnswer(code, sockets[1].sessionId, true, 999999);
  assert.equal(res.newScore, 800);
  assert.equal(room.players.get(sockets[1].sessionId).score, 800);
});

test('a wrong answer deducts the board value', () => {
  const { gm, code, sockets } = mkGame();
  gm.selectQuestion(sockets[0], code, 0, 0); // 200
  gm.startBuzzWindow(code);
  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);
  assert.equal(gm.handleAnswer(code, sockets[1].sessionId, false).newScore, -200);
});

test('a player who did not buzz cannot submit an answer', () => {
  const { gm, code, sockets } = mkGame();
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);
  assert.equal(gm.handleAnswer(code, sockets[2].sessionId, true), null);
});

// =========================================================================
// 3. Wager clamping
// =========================================================================

test('a Daily Double wager is capped at the board maximum when the score is low', () => {
  const { gm, code, sockets, room } = mkGame({ settings: { enableDailyDouble: true } });
  room.gameState.dailyDoubles = [{ categoryIndex: 0, pointIndex: 0 }];
  gm.selectQuestion(sockets[0], code, 0, 0);
  // Round 1 board max is 1000 and the picker has $0.
  assert.equal(gm.handleDailyDoubleWager(code, sockets[0].sessionId, 999999).wager, 1000);
});

test('a Daily Double wager is capped at the score when the score is high', () => {
  const { gm, code, sockets, room } = mkGame({ settings: { enableDailyDouble: true } });
  room.players.get(sockets[0].sessionId).score = 5000;
  room.gameState.dailyDoubles = [{ categoryIndex: 0, pointIndex: 0 }];
  gm.selectQuestion(sockets[0], code, 0, 0);
  assert.equal(gm.handleDailyDoubleWager(code, sockets[0].sessionId, 99999).wager, 5000);
});

test('a negative Daily Double wager is floored at $5', () => {
  const { gm, code, sockets, room } = mkGame({ settings: { enableDailyDouble: true } });
  room.gameState.dailyDoubles = [{ categoryIndex: 0, pointIndex: 0 }];
  gm.selectQuestion(sockets[0], code, 0, 0);
  assert.equal(gm.handleDailyDoubleWager(code, sockets[0].sessionId, -5000).wager, 5);
});

test('only the picker may wager on a Daily Double', () => {
  const { gm, code, sockets, room } = mkGame({ settings: { enableDailyDouble: true } });
  room.gameState.dailyDoubles = [{ categoryIndex: 0, pointIndex: 0 }];
  gm.selectQuestion(sockets[0], code, 0, 0);
  assert.equal(gm.handleDailyDoubleWager(code, sockets[1].sessionId, 500), null);
});

/* The confirmed wager carries the clue, so a second wager was a wager made
   after reading it. And an answer was taken with no wager at all, at $0. */
test('a Daily Double wager is locked once the clue is shown', () => {
  const { gm, code, sockets, room } = mkGame({ settings: { enableDailyDouble: true } });
  room.gameState.dailyDoubles = [{ categoryIndex: 0, pointIndex: 0 }];
  gm.selectQuestion(sockets[0], code, 0, 0);
  assert.equal(gm.handleDailyDoubleWager(code, sockets[0].sessionId, 5).wager, 5);
  assert.equal(gm.handleDailyDoubleWager(code, sockets[0].sessionId, 1000), null);
  assert.equal(room.gameState.dailyDoubleWager, 5);
});

test('a Daily Double answer needs a wager first', () => {
  const { gm, code, sockets, room } = mkGame({ settings: { enableDailyDouble: true } });
  room.gameState.dailyDoubles = [{ categoryIndex: 0, pointIndex: 0 }];
  gm.selectQuestion(sockets[0], code, 0, 0);
  assert.equal(gm.handleDailyDoubleAnswer(code, sockets[0].sessionId, false), null);
  assert.ok(room.gameState.currentQuestion, 'the Daily Double is still up');
});

test('a Daily Double answer cannot end an ordinary clue', () => {
  const { gm, code, sockets, room } = mkGame();
  gm.selectQuestion(sockets[0], code, 0, 0);
  assert.equal(gm.handleDailyDoubleAnswer(code, sockets[0].sessionId, true), null);
  assert.ok(room.gameState.currentQuestion, 'the clue is still up for the others');
});

/* selectQuestion only checked whose turn it was, so the picker could open a
   new clue on top of a live one: wiping another player's buzz, or walking
   away from a Daily Double after reading it. */
test('the picker cannot open a clue while one is live', () => {
  const { gm, code, sockets, room } = mkGame();
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);

  assert.equal(gm.selectQuestion(sockets[0], code, 1, 0), null);
  assert.equal(room.gameState.buzzedPlayerId, sockets[1].sessionId, 'the buzz stands');
  assert.equal(room.gameState.questions[1][0].revealed, false);
});

test('the picker cannot walk away from a Daily Double', () => {
  const { gm, code, sockets, room } = mkGame({ settings: { enableDailyDouble: true } });
  room.gameState.dailyDoubles = [{ categoryIndex: 0, pointIndex: 0 }];
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.handleDailyDoubleWager(code, sockets[0].sessionId, 1000);
  assert.equal(gm.selectQuestion(sockets[0], code, 1, 0), null);
  assert.equal(room.gameState.isDailyDouble, true);
});

test('the picker can open the next clue once the last one is settled', () => {
  const { gm, code, sockets } = mkGame();
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  gm.recordBuzz(code, sockets[0].sessionId, 10);
  gm.determineBuzzerWinner(code);
  gm.handleAnswer(code, sockets[0].sessionId, true);
  assert.ok(gm.selectQuestion(sockets[0], code, 1, 0));
});

test('a Final Jeopardy wager cannot exceed the player score', () => {
  const { gm, code, sockets, room } = mkGame();
  room.players.get(sockets[0].sessionId).score = 1200;
  gm.startFinalJeopardy(code);
  gm.submitFJWager(code, sockets[0].sessionId, 99999);
  assert.equal(room.gameState.finalJeopardy.wagers.get(sockets[0].sessionId), 1200);
});

test('a negative Final Jeopardy wager is floored at zero', () => {
  const { gm, code, sockets, room } = mkGame();
  room.players.get(sockets[0].sessionId).score = 1200;
  gm.startFinalJeopardy(code);
  gm.submitFJWager(code, sockets[0].sessionId, -500);
  assert.equal(room.gameState.finalJeopardy.wagers.get(sockets[0].sessionId), 0);
});

// =========================================================================
// 4. Multiple choice
// =========================================================================

// ---------------------------------------------------- daily doubles

test('a host can place the Daily Double themselves', () => {
  const { gm, room, code, sockets } = mkGame({ type: 'host', settings: { enableDailyDouble: true } });
  gm.setHostQuestions(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId,
    [{ categoryIndex: 4, pointIndex: 3 }]);
  assert.deepEqual(room.gameState.dailyDoubles, [{ categoryIndex: 4, pointIndex: 3 }]);
});

test('a placement off the board is ignored rather than trusted', () => {
  // It arrives from a client, so it is checked before it is believed.
  const { gm, room, code, sockets } = mkGame({ type: 'host', settings: { enableDailyDouble: true } });
  gm.setHostQuestions(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId,
    [{ categoryIndex: 99, pointIndex: 99 }]);
  assert.equal(room.gameState.dailyDoubles.length, 1, 'topped up at random');
  const [dd] = room.gameState.dailyDoubles;
  assert.ok(dd.categoryIndex >= 0 && dd.categoryIndex < 6);
  assert.ok(dd.pointIndex >= 0 && dd.pointIndex < 5);
});

test('two placements on one cell do not become one Daily Double', () => {
  // Round two wants two. A duplicate would place one and silently lose the
  // other, so the second is topped up somewhere else.
  const { gm, room, code, sockets } = mkGame({ type: 'host', settings: { enableDailyDouble: true } });
  gm.startRound2(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId,
    [{ categoryIndex: 2, pointIndex: 2 }, { categoryIndex: 2, pointIndex: 2 }]);

  assert.equal(room.gameState.dailyDoubles.length, 2);
  const keys = room.gameState.dailyDoubles.map((d) => `${d.categoryIndex}:${d.pointIndex}`);
  assert.equal(new Set(keys).size, 2, 'two different cells');
  assert.ok(keys.includes('2:2'), 'the one they chose is kept');
});

test('a host who marks one of two still gets two', () => {
  const { gm, room, code, sockets } = mkGame({ type: 'host', settings: { enableDailyDouble: true } });
  gm.startRound2(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId,
    [{ categoryIndex: 0, pointIndex: 4 }]);
  assert.equal(room.gameState.dailyDoubles.length, 2);
  assert.ok(room.gameState.dailyDoubles.some((d) => d.categoryIndex === 0 && d.pointIndex === 4));
});

/* On the show the two Double Jeopardy Daily Doubles are never in one
   category. Placements were de-duplicated by cell alone, so a host's two picks
   in one column both stood, and the random top-up could join one of them. */
test('Double Jeopardy Daily Doubles land in two different categories', () => {
  const { gm, room, code, sockets } = mkGame({ type: 'host', settings: { enableDailyDouble: true } });
  gm.startRound2(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId,
    [{ categoryIndex: 3, pointIndex: 1 }, { categoryIndex: 3, pointIndex: 4 }]);
  const [first, second] = room.gameState.dailyDoubles;
  assert.deepEqual(first, { categoryIndex: 3, pointIndex: 1 }, 'the first pick stands');
  assert.notEqual(second.categoryIndex, 3, 'the second goes elsewhere');
});

test('a topped-up Daily Double never joins the host\'s category', () => {
  for (let i = 0; i < 200; i++) {
    const { gm, room, code, sockets } = mkGame({ type: 'host', settings: { enableDailyDouble: true } });
    gm.startRound2(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId,
      [{ categoryIndex: 0, pointIndex: 4 }]);
    const categories = room.gameState.dailyDoubles.map((d) => d.categoryIndex);
    assert.equal(new Set(categories).size, 2, `run ${i}: ${JSON.stringify(room.gameState.dailyDoubles)}`);
  }
});

/* On the show the trailing player picks first in Double Jeopardy. The client
   chose at random and the server took whatever it was sent. */
test('Double Jeopardy opens with the lowest score in control, whoever the client named', () => {
  const { gm, room, code, sockets } = mkGame({ count: 3 });
  room.players.get(sockets[0].sessionId).score = 2000;
  room.players.get(sockets[1].sessionId).score = -400;
  room.players.get(sockets[2].sessionId).score = 600;
  const picker = gm.startRound2(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId);
  assert.equal(picker, sockets[1].sessionId);
  assert.equal(room.gameState.currentPickerId, sockets[1].sessionId);
});

test('a tie for last keeps the client\'s pick if it is one of the tied', () => {
  const { gm, room, code, sockets } = mkGame({ count: 3 });
  room.players.get(sockets[0].sessionId).score = 2000;
  room.players.get(sockets[1].sessionId).score = 200;
  room.players.get(sockets[2].sessionId).score = 200;
  assert.equal(gm.startRound2(code, mkBoard(), ['A','B','C','D','E','F'], sockets[2].sessionId), sockets[2].sessionId);
});

test('a hosted room keeps the host picking in Double Jeopardy', () => {
  const { gm, room, code, sockets } = mkGame({ type: 'host' });
  room.players.get(sockets[1].sessionId).score = -400;
  assert.equal(gm.startRound2(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId), sockets[0].sessionId);
});

test('handing the board over a second time keeps the placements', () => {
  /* The lobby's Start sends the board again through setQuestions. Without the
     placements travelling with it, that call replaced the cells the host had
     marked with random ones and the marking feature did nothing at all. */
  const { gm, room, code, sockets } = mkGame({ type: 'host', settings: { enableDailyDouble: true } });
  const chosen = [{ categoryIndex: 4, pointIndex: 3 }];
  gm.setHostQuestions(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId, chosen);
  gm.setQuestions(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId, chosen);
  assert.deepEqual(room.gameState.dailyDoubles, chosen);
});

test('placing none still places them at random', () => {
  const { gm, room, code, sockets } = mkGame({ type: 'host', settings: { enableDailyDouble: true } });
  gm.setHostQuestions(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId, null);
  assert.equal(room.gameState.dailyDoubles.length, 1);
});

test('with Daily Doubles off, a placement is ignored entirely', () => {
  const { gm, room, code, sockets } = mkGame({ type: 'host', settings: { enableDailyDouble: false } });
  gm.setHostQuestions(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId,
    [{ categoryIndex: 1, pointIndex: 1 }]);
  assert.deepEqual(room.gameState.dailyDoubles ?? [], []);
});

test('turning Daily Doubles off clears placements already made', () => {
  /* Emptied rather than left alone: the two non-host paths do this, and a
     stale placement would make a clue a Daily Double in a game that is not
     supposed to have any. */
  const { gm, room, code, sockets } = mkGame({ type: 'host', settings: { enableDailyDouble: true } });
  gm.setHostQuestions(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId,
    [{ categoryIndex: 1, pointIndex: 1 }]);
  assert.equal(room.gameState.dailyDoubles.length, 1);

  room.settings.enableDailyDouble = false;
  gm.setHostQuestions(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId, null);
  assert.deepEqual(room.gameState.dailyDoubles, []);
});

test('a marked cell is the one that plays as a Daily Double', () => {
  /* The end of the chain: the row a host clicked in the editor has to be the
     cell that opens as a Daily Double in the game. Everything above this checks
     the placement was stored; this checks it is honoured. */
  const { gm, room, code, sockets } = mkGame({ type: 'host', settings: { enableDailyDouble: true } });
  gm.setHostQuestions(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId,
    [{ categoryIndex: 3, pointIndex: 1 }]);
  room.gameState.phase = 'playing';

  gm.selectQuestionHostMode(sockets[0], code, 3, 1);
  assert.equal(room.gameState.phase, 'dailyDouble');
  assert.equal(room.gameState.isDailyDouble, true);
});

test('an unmarked cell is an ordinary clue', () => {
  const { gm, room, code, sockets } = mkGame({ type: 'host', settings: { enableDailyDouble: true } });
  gm.setHostQuestions(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId,
    [{ categoryIndex: 3, pointIndex: 1 }]);
  room.gameState.phase = 'playing';

  gm.selectQuestionHostMode(sockets[0], code, 0, 0);
  assert.equal(room.gameState.isDailyDouble, false);
  assert.notEqual(room.gameState.phase, 'dailyDouble');
});

// ------------------------------------------------- a wrong answer rebounds

/** A host-run game mid clue, with the buzzer open and one player on it. */
function mkBuzzed({ count = 4, answerMode = 'verbal' } = {}) {
  const { gm, room, code, sockets } = mkGame({ count, type: 'host', settings: { answerMode } });
  gm.setHostQuestions(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId);
  room.gameState.phase = 'playing';
  gm.selectQuestionHostMode(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  return { gm, room, code, sockets };
}

test('a wrong answer leaves the clue up for whoever has not buzzed', () => {
  /* The show does not move on because the first person got it wrong, and a
     host who wanted to would use "nobody got it, move on". */
  const { gm, room, code, sockets } = mkBuzzed();
  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);

  const out = gm.hostJudgeAnswer(code, sockets[0].sessionId, sockets[1].sessionId, false);
  assert.equal(out.correct, false);
  assert.equal(out.canBuzzAgain, true);
  assert.equal(out.questionClosed, false);
  assert.ok(room.gameState.currentQuestion, 'the clue is still up');
  assert.equal(room.gameState.buzzWindowOpen, true, 'and the buzzer is open again');
  assert.equal(room.gameState.buzzedPlayerId, null, 'with nobody on it');
});

test('the player who was wrong cannot buzz again', () => {
  const { gm, code, sockets } = mkBuzzed();
  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);
  gm.hostJudgeAnswer(code, sockets[0].sessionId, sockets[1].sessionId, false);

  assert.equal(gm.recordBuzz(code, sockets[1].sessionId, 10), false, 'they had their shot');
  assert.equal(gm.recordBuzz(code, sockets[2].sessionId, 10), true, 'somebody else has not');
});

test('somebody else can then be judged on the same clue', () => {
  // judgedPlayers refuses a second payout per player; it must not refuse the
  // second player.
  const { gm, room, code, sockets } = mkBuzzed();
  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);
  gm.hostJudgeAnswer(code, sockets[0].sessionId, sockets[1].sessionId, false);

  gm.recordBuzz(code, sockets[2].sessionId, 10);
  gm.determineBuzzerWinner(code);
  const out = gm.hostJudgeAnswer(code, sockets[0].sessionId, sockets[2].sessionId, true);
  assert.equal(out.correct, true);
  assert.equal(out.questionClosed, true);
  assert.equal(room.players.get(sockets[2].sessionId).score, 200);
});

test('the last player left wrong ends the clue', () => {
  /* Three players, all wrong: there is nobody to reopen it for, so the clue
     closes rather than waiting on a buzz that can never arrive. */
  const { gm, room, code, sockets } = mkBuzzed({ count: 4 });
  let out = null;
  for (const socket of [sockets[1], sockets[2], sockets[3]]) {
    gm.recordBuzz(code, socket.sessionId, 10);
    gm.determineBuzzerWinner(code);
    out = gm.hostJudgeAnswer(code, sockets[0].sessionId, socket.sessionId, false);
  }
  assert.equal(out.canBuzzAgain, false);
  assert.equal(out.questionClosed, true);
  assert.equal(room.gameState.currentQuestion, null);
});

test('a right answer still ends the clue at once', () => {
  const { gm, room, code, sockets } = mkBuzzed();
  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);

  const out = gm.hostJudgeAnswer(code, sockets[0].sessionId, sockets[1].sessionId, true);
  assert.equal(out.canBuzzAgain, false);
  assert.equal(out.questionClosed, true);
  assert.equal(room.gameState.currentQuestion, null);
});

test('the host is never one of the people left to buzz', () => {
  /* With one player, a wrong answer must end the clue. Counting the host as
     somebody who could still buzz would hold it open for good. */
  const { gm, room, code, sockets } = mkBuzzed({ count: 2 });
  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);

  const out = gm.hostJudgeAnswer(code, sockets[0].sessionId, sockets[1].sessionId, false);
  assert.equal(out.canBuzzAgain, false);
  assert.equal(room.gameState.currentQuestion, null);
});

test('a typed round does not rebound, because everybody already answered', () => {
  // There is no buzzer to reopen: the host works down the submissions.
  const { gm, room, code, sockets } = mkBuzzed({ answerMode: 'typed' });
  gm.submitTypedAnswer(code, sockets[1].sessionId, 'a guess');
  assert.equal(room.gameState.typedAnswers.size, 1, 'the answer was actually recorded');

  const out = gm.hostJudgeAnswer(code, sockets[0].sessionId, sockets[1].sessionId, false);
  assert.equal(out.canBuzzAgain, false);
  assert.equal(out.questionClosed, true);
});

// ------------------------------------- a Daily Double in a hosted room

/** A hosted game sitting on an open Daily Double. */
function mkDaily({ count = 3 } = {}) {
  const { gm, room, code, sockets } = mkGame({ count, type: 'host', settings: { enableDailyDouble: true } });
  gm.setHostQuestions(code, mkBoard(), ['A','B','C','D','E','F'], sockets[0].sessionId,
    [{ categoryIndex: 0, pointIndex: 0 }]);
  room.gameState.phase = 'playing';
  gm.selectQuestionHostMode(sockets[0], code, 0, 0);
  return { gm, room, code, sockets };
}

test('a hosted Daily Double opens as one', () => {
  const { room } = mkDaily();
  assert.equal(room.gameState.isDailyDouble, true);
  assert.equal(room.gameState.phase, 'dailyDouble');
});

test('the host names who it belongs to and enters their wager', () => {
  /* Every other path scores whoever picked the clue. The host picks every clue
     and has no score, so there has to be somebody else to land on. */
  const { gm, room, code, sockets } = mkDaily();
  const out = gm.hostDailyDoubleWager(code, sockets[0].sessionId, sockets[1].sessionId, 600);
  assert.equal(out.playerId, sockets[1].sessionId);
  assert.equal(out.wager, 600);
  assert.equal(room.gameState.dailyDoubleOwnerId, sockets[1].sessionId);
  assert.equal(room.gameState.phase, 'dailyDoubleQuestion');
});

test('the wager pays out to the player, not the host', () => {
  const { gm, room, code, sockets } = mkDaily();
  gm.hostDailyDoubleWager(code, sockets[0].sessionId, sockets[1].sessionId, 600);
  const out = gm.hostDailyDoubleAnswer(code, sockets[0].sessionId, true);

  assert.equal(out.playerId, sockets[1].sessionId);
  assert.equal(out.wager, 600);
  assert.equal(room.players.get(sockets[1].sessionId).score, 600);
  assert.equal(room.players.get(sockets[0].sessionId).score || 0, 0, 'the host is not paid');
});

test('a wrong Daily Double takes the wager away', () => {
  const { gm, room, code, sockets } = mkDaily();
  gm.hostDailyDoubleWager(code, sockets[0].sessionId, sockets[1].sessionId, 400);
  gm.hostDailyDoubleAnswer(code, sockets[0].sessionId, false);
  assert.equal(room.players.get(sockets[1].sessionId).score, -400);
});

test('the clue is over either way, because nobody else was offered it', () => {
  const { gm, room, code, sockets } = mkDaily();
  gm.hostDailyDoubleWager(code, sockets[0].sessionId, sockets[1].sessionId, 400);
  gm.hostDailyDoubleAnswer(code, sockets[0].sessionId, false);
  assert.equal(room.gameState.currentQuestion, null);
  assert.equal(room.gameState.isDailyDouble, false);
  assert.equal(room.gameState.phase, 'playing');
});

test('the wager is clamped, not trusted', () => {
  // It comes from a client like any other number.
  const { gm, room, code, sockets } = mkDaily();
  const out = gm.hostDailyDoubleWager(code, sockets[0].sessionId, sockets[1].sessionId, 999999);
  assert.ok(out.wager <= 1000, `clamped to the board, got ${out.wager}`);
  assert.equal(room.gameState.dailyDoubleWager, out.wager);
});

test('the host cannot give the Daily Double to themselves', () => {
  const { gm, code, sockets } = mkDaily();
  assert.equal(gm.hostDailyDoubleWager(code, sockets[0].sessionId, sockets[0].sessionId, 400), null);
});

test('somebody who is not the host cannot set the wager', () => {
  const { gm, code, sockets } = mkDaily();
  assert.equal(gm.hostDailyDoubleWager(code, sockets[1].sessionId, sockets[1].sessionId, 400), null);
});

test('judging a Daily Double nobody was given does nothing', () => {
  // Rather than paying out a wager to undefined.
  const { gm, code, sockets } = mkDaily();
  assert.equal(gm.hostDailyDoubleAnswer(code, sockets[0].sessionId, true), null);
});

test('a second verdict on the same Daily Double pays nothing twice', () => {
  const { gm, room, code, sockets } = mkDaily();
  gm.hostDailyDoubleWager(code, sockets[0].sessionId, sockets[1].sessionId, 400);
  gm.hostDailyDoubleAnswer(code, sockets[0].sessionId, true);
  assert.equal(gm.hostDailyDoubleAnswer(code, sockets[0].sessionId, true), null);
  assert.equal(room.players.get(sockets[1].sessionId).score, 400);
});

test('Final Jeopardy plays the clue the host wrote', () => {
  // It used to always pick from five hardcoded clues, so a game about the Cold
  // War ended with a question about Moby Dick.
  const { gm, room, code } = mkGame({ type: 'host' });
  // A positive score, because Final Jeopardy needs one to be playable at all.
  for (const player of room.players.values()) player.score = 1000;

  const fj = gm.startFinalJeopardy(code, {
    category: 'THE COLD WAR',
    answer: 'Signed in 1968, this treaty has been ratified by more countries than any other.',
    question: 'What is the Non-Proliferation Treaty?',
  });

  assert.equal(fj.category, 'THE COLD WAR');
  assert.match(fj.clue, /1968/);
});

test("the host's Final Jeopardy picture or clip plays with it, and only once the clue is shown", () => {
  const { gm, room, code, sockets } = mkGame({ type: 'host', count: 2 });
  for (const player of room.players.values()) player.score = 1000;

  const fj = gm.startFinalJeopardy(code, {
    category: 'NO-SHAVE NOVEMBER', answer: 'This moustache', question: "Who is Tarzan's dad?",
    mediaType: 'youtube', mediaData: 'u4YFjksxPg0', youtubeStart: 1067, youtubeEnd: 1090, audioOnly: false, altText: null,
  });
  assert.deepEqual(fj.media, {
    mediaType: 'youtube', mediaData: 'u4YFjksxPg0', youtubeStart: 1067, youtubeEnd: 1090, audioOnly: false, altText: null,
  });

  // A player coming back before the wagers are in sees neither the clue nor its picture.
  const player = [...room.players.keys()].find((id) => id !== room.hostId) ?? sockets[1].sessionId;
  assert.equal(gm.publicGameState(room, player).finalJeopardy.media, undefined);
  room.gameState.finalJeopardy.clueShown = true;
  assert.equal(gm.publicGameState(room, player).finalJeopardy.media.mediaData, 'u4YFjksxPg0');
});

test('a Final Jeopardy without media has none', () => {
  const { gm, room, code } = mkGame({ type: 'host' });
  for (const player of room.players.values()) player.score = 1000;
  const fj = gm.startFinalJeopardy(code, { category: 'RIVERS', answer: 'The longest', question: 'What is the Nile?' });
  assert.equal(fj.media, null);
  assert.equal(gm.startFinalJeopardy(code).media, null, 'nor does a stock one');
});

test('a half-written final is ignored rather than played', () => {
  // A clue with no answer waiting at the end of a game is worse than a stock
  // one, so an incomplete hand-off falls back to something playable.
  const { gm, room, code } = mkGame({ type: 'host' });
  // A positive score, because Final Jeopardy needs one to be playable at all.
  for (const player of room.players.values()) player.score = 1000;

  const fj = gm.startFinalJeopardy(code, { category: 'THE COLD WAR', answer: '', question: '' });
  assert.notEqual(fj.category, 'THE COLD WAR');
  assert.ok(fj.category && fj.clue && fj.answer, 'still a playable clue');
});

test('no hand-off at all still yields a clue', () => {
  const { gm, room, code } = mkGame({ type: 'host' });
  // A positive score, because Final Jeopardy needs one to be playable at all.
  for (const player of room.players.values()) player.score = 1000;

  const fj = gm.startFinalJeopardy(code);
  assert.ok(fj.category && fj.clue && fj.answer);
});

test('multiple-choice options are shuffled and the correct index tracked', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const room = gm.createRoom('host', host, {});
  const board = mkBoard(1, 1);
  board[0][0].options = ['RIGHT', 'wrong1', 'wrong2', 'wrong3'];
  gm.setHostQuestions(room.code, board, ['A'], host.sessionId);

  // Over many deals the answer must not always land on A.
  const positions = new Set();
  for (let i = 0; i < 60; i++) {
    board[0][0].revealed = false;
    const res = gm.selectQuestionHostMode(host, room.code, 0, 0);
    assert.equal(res.question.options[room.gameState.mcCorrectIndex], 'RIGHT');
    assert.equal(res.question.options.length, 4);
    positions.add(room.gameState.mcCorrectIndex);
  }
  assert.ok(positions.size > 1, 'correct answer must move around, not always be A');
});

test('MC scoring uses the shuffled index and reports it', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const player = mkSocket();
  const room = gm.createRoom('host', host, {});
  gm.joinRoom(host, room.code, 'Host');
  gm.joinRoom(player, room.code, 'Player');

  const board = mkBoard(1, 1);
  board[0][0].options = ['RIGHT', 'w1', 'w2', 'w3'];
  gm.setHostQuestions(room.code, board, ['A'], host.sessionId);
  gm.selectQuestionHostMode(host, room.code, 0, 0);

  const correct = room.gameState.mcCorrectIndex;
  gm.submitMCSelection(room.code, player.sessionId, correct);
  const out = gm.scoreMCAnswers(room.code);

  assert.equal(out.correctIndex, correct);
  assert.equal(out.nextPickerId, host.sessionId);
  assert.equal(out.results[0].correct, true);
  assert.equal(out.results[0].newScore, 200);
});

test('a wrong MC pick scores zero, not negative', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const player = mkSocket();
  const room = gm.createRoom('host', host, {});
  gm.joinRoom(host, room.code, 'Host');
  gm.joinRoom(player, room.code, 'Player');
  const board = mkBoard(1, 1);
  board[0][0].options = ['RIGHT', 'w1', 'w2', 'w3'];
  gm.setHostQuestions(room.code, board, ['A'], host.sessionId);
  gm.selectQuestionHostMode(host, room.code, 0, 0);

  const wrong = (room.gameState.mcCorrectIndex + 1) % 4;
  gm.submitMCSelection(room.code, player.sessionId, wrong);
  const out = gm.scoreMCAnswers(room.code);
  assert.equal(out.results[0].correct, false);
  assert.equal(out.results[0].newScore, 0);
});

// =========================================================================
// 5. Disconnected / ineligible players must not stall the board
// =========================================================================

test('canBuzzAgain ignores disconnected players', () => {
  const { gm, code, sockets, room } = mkGame({ count: 3 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);

  // Two of three drop out; the third buzzes and misses.
  room.players.get(sockets[0].sessionId).isConnected = false;
  room.players.get(sockets[2].sessionId).isConnected = false;

  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);
  const res = gm.handleAnswer(code, sockets[1].sessionId, false);
  assert.equal(res.canBuzzAgain, false, 'nobody left who can actually buzz');
  assert.ok(res.correctAnswer, 'the answer is revealed when the clue closes');
});

test('canBuzzAgain ignores players who already skipped', () => {
  const { gm, code, sockets } = mkGame({ count: 3 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  gm.playerSkipped(code, sockets[0].sessionId);
  gm.playerSkipped(code, sockets[2].sessionId);

  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);
  assert.equal(gm.handleAnswer(code, sockets[1].sessionId, false).canBuzzAgain, false);
});

test('canBuzzAgain stays true while an eligible player remains', () => {
  const { gm, code, sockets } = mkGame({ count: 3 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);
  assert.equal(gm.handleAnswer(code, sockets[1].sessionId, false).canBuzzAgain, true);
});

test('playerContinued does not wait on a disconnected player', () => {
  const { gm, code, sockets, room } = mkGame({ count: 3 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.handleBuzzTimeout(code);
  room.players.get(sockets[2].sessionId).isConnected = false;

  assert.equal(gm.playerContinued(code, sockets[0].sessionId), false);
  assert.equal(
    gm.playerContinued(code, sockets[1].sessionId),
    true,
    'the two connected players are enough to advance'
  );
});

test('playerContinued does not wait on a late joiner still queued', () => {
  const { gm, code, sockets, room } = mkGame({ count: 2 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  const latecomer = mkSocket();
  gm.joinRoom(latecomer, code, 'Late');
  assert.equal(room.players.get(latecomer.sessionId).waitingToJoin, true);

  gm.handleBuzzTimeout(code);
  gm.playerContinued(code, sockets[0].sessionId);
  assert.equal(gm.playerContinued(code, sockets[1].sessionId), true);
});

test('the host of a hosted room is not counted as a buzzing player', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const room = gm.createRoom('host', host, { enableDailyDouble: false });
  gm.joinRoom(host, room.code, 'Host');
  gm.joinRoom(p1, room.code, 'P1');
  gm.setQuestions(room.code, mkBoard(), ['A'], host.sessionId);

  gm.selectQuestionHostMode(host, room.code, 0, 0);
  gm.startBuzzWindow(room.code);
  gm.recordBuzz(room.code, p1.sessionId, 10);
  gm.determineBuzzerWinner(room.code);

  assert.equal(
    gm.handleAnswer(room.code, p1.sessionId, false).canBuzzAgain,
    false,
    'the host never buzzes, so the clue is over'
  );
});

test('playerSkipped counts only eligible active players', () => {
  const { gm, code, sockets, room } = mkGame({ count: 3 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  room.players.get(sockets[2].sessionId).isConnected = false;

  assert.deepEqual(gm.playerSkipped(code, sockets[0].sessionId), {
    allSkipped: false, skippedCount: 1, totalEligible: 2,
  });
  assert.deepEqual(gm.playerSkipped(code, sockets[1].sessionId), {
    allSkipped: true, skippedCount: 2, totalEligible: 2,
  });
});

test('a clue closes when the last eligible player skips after a wrong answer', () => {
  // Ordering matters here: handleAnswer reads skippedPlayers, and the handler
  // only calls startBuzzWindow (which clears that set) afterwards.
  const { gm, code, sockets } = mkGame({ count: 3 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);

  gm.playerSkipped(code, sockets[0].sessionId);
  gm.playerSkipped(code, sockets[2].sessionId);

  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);
  const res = gm.handleAnswer(code, sockets[1].sessionId, false);

  assert.equal(res.canBuzzAgain, false, 'everyone else already passed');
  assert.ok(res.correctAnswer, 'so the answer is revealed');
});

test('skips reset for each new buzz window', () => {
  const { gm, code, sockets, room } = mkGame({ count: 3 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);

  gm.playerSkipped(code, sockets[0].sessionId);

  // Someone buzzes and misses, reopening the window for the rest.
  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);
  assert.equal(gm.handleAnswer(code, sockets[1].sessionId, false).canBuzzAgain, true);
  gm.startBuzzWindow(code);

  assert.equal(room.gameState.skippedPlayers.size, 0, 'a fresh window, a fresh pass');

  // The two who have not answered can now each pass, which ends the clue.
  assert.equal(gm.playerSkipped(code, sockets[0].sessionId).allSkipped, false);
  const last = gm.playerSkipped(code, sockets[2].sessionId);
  assert.equal(last.totalEligible, 2, 'the player who already buzzed is excluded');
  assert.equal(last.allSkipped, true);
});

test('a player cannot skip twice', () => {
  const { gm, code, sockets } = mkGame({ count: 3 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  gm.playerSkipped(code, sockets[0].sessionId);
  assert.equal(gm.playerSkipped(code, sockets[0].sessionId), null);
});

test('typed answers wait only on connected non-host players', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const p2 = mkSocket();
  const room = gm.createRoom('host', host, {});
  [host, p1, p2].forEach((s, i) => gm.joinRoom(s, room.code, `N${i}`));
  gm.setHostQuestions(room.code, mkBoard(1, 1), ['A'], host.sessionId);
  gm.selectQuestionHostMode(host, room.code, 0, 0);

  // The host never types an answer, so two submissions must be enough.
  assert.equal(gm.submitTypedAnswer(room.code, p1.sessionId, 'a').allAnswered, false);
  assert.equal(gm.submitTypedAnswer(room.code, p2.sessionId, 'b').allAnswered, true);
});

test('a disconnected player does not block the typed-answer round', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const p2 = mkSocket();
  const room = gm.createRoom('host', host, {});
  [host, p1, p2].forEach((s, i) => gm.joinRoom(s, room.code, `N${i}`));
  gm.setHostQuestions(room.code, mkBoard(1, 1), ['A'], host.sessionId);
  gm.selectQuestionHostMode(host, room.code, 0, 0);
  room.players.get(p2.sessionId).isConnected = false;

  assert.equal(gm.submitTypedAnswer(room.code, p1.sessionId, 'a').allAnswered, true);
});

test('MC selection waits only on connected non-host players', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const room = gm.createRoom('host', host, {});
  [host, p1].forEach((s, i) => gm.joinRoom(s, room.code, `N${i}`));
  const board = mkBoard(1, 1);
  board[0][0].options = ['RIGHT', 'w1', 'w2', 'w3'];
  gm.setHostQuestions(room.code, board, ['A'], host.sessionId);
  gm.selectQuestionHostMode(host, room.code, 0, 0);

  assert.equal(gm.submitMCSelection(room.code, p1.sessionId, 0).allSelected, true);
});

test('a late joiner still queued does not block the typed-answer round', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const room = gm.createRoom('host', host, {});
  [host, p1].forEach((s, i) => gm.joinRoom(s, room.code, `N${i}`));
  gm.setHostQuestions(room.code, mkBoard(1, 1), ['A'], host.sessionId);
  room.status = 'in_progress';
  gm.selectQuestionHostMode(host, room.code, 0, 0);

  const latecomer = mkSocket();
  gm.joinRoom(latecomer, room.code, 'Late');
  assert.equal(room.players.get(latecomer.sessionId).waitingToJoin, true);

  assert.equal(
    gm.submitTypedAnswer(room.code, p1.sessionId, 'a').allAnswered,
    true,
    'the latecomer never saw this clue, so must not be waited on'
  );
});

test('getTypedAnswers returns every answer with its grade attached', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const p2 = mkSocket();
  const room = gm.createRoom('host', host, {});
  [host, p1, p2].forEach((s, i) => gm.joinRoom(s, room.code, `N${i}`));

  const board = mkBoard(1, 1);
  board[0][0].question = 'What is Mars?';
  gm.setHostQuestions(room.code, board, ['A'], host.sessionId);
  gm.selectQuestionHostMode(host, room.code, 0, 0);

  gm.submitTypedAnswer(room.code, p1.sessionId, 'Mars');
  gm.submitTypedAnswer(room.code, p2.sessionId, 'Venus');
  gm.autoGradeAnswers(room.code);

  const answers = gm.getTypedAnswers(room.code);
  assert.equal(answers.length, 2);

  const byId = Object.fromEntries(answers.map(a => [a.playerId, a]));
  assert.equal(byId[p1.sessionId].answer, 'Mars');
  assert.equal(byId[p1.sessionId].autoGradeResult.isCorrect, true);
  assert.equal(byId[p2.sessionId].autoGradeResult.isCorrect, false);
  assert.ok(byId[p1.sessionId].playerName, 'the host needs a name to judge against');
});

test('answering before any clue is selected is refused, not fatal', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const room = gm.createRoom('host', host, { answerMode: 'typed' });
  [host, p1].forEach((s, i) => gm.joinRoom(s, room.code, `N${i}`));
  // Board set through the ordinary path, which never builds the host-mode maps.
  gm.setQuestions(room.code, mkBoard(1, 1), ['A'], host.sessionId);

  // A client can emit these at any time; they must not take the server down.
  assert.doesNotThrow(() => gm.submitTypedAnswer(room.code, p1.sessionId, 'early'));
  assert.doesNotThrow(() => gm.submitMCSelection(room.code, p1.sessionId, 0));
  assert.doesNotThrow(() => gm.getTypedAnswers(room.code));
  assert.doesNotThrow(() => gm.autoGradeAnswers(room.code));
  assert.doesNotThrow(() => gm.hostJudgeAnswer(room.code, host.sessionId, p1.sessionId, true));
});

test('a player cannot submit a typed answer twice', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const room = gm.createRoom('host', host, {});
  [host, p1].forEach((s, i) => gm.joinRoom(s, room.code, `N${i}`));
  gm.setHostQuestions(room.code, mkBoard(1, 1), ['A'], host.sessionId);
  gm.selectQuestionHostMode(host, room.code, 0, 0);

  assert.equal(gm.submitTypedAnswer(room.code, p1.sessionId, 'a').success, true);
  assert.equal(gm.submitTypedAnswer(room.code, p1.sessionId, 'b').success, false);
});

test('judging a second player still awards the full clue value', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const p2 = mkSocket();
  const room = gm.createRoom('host', host, { answerMode: 'typed' });
  [host, p1, p2].forEach((s, i) => gm.joinRoom(s, room.code, `N${i}`));

  const board = mkBoard(1, 1); // single clue worth 200
  gm.setHostQuestions(room.code, board, ['A'], host.sessionId);
  gm.selectQuestionHostMode(host, room.code, 0, 0);
  gm.submitTypedAnswer(room.code, p1.sessionId, 'a');
  gm.submitTypedAnswer(room.code, p2.sessionId, 'b');

  assert.equal(gm.hostJudgeAnswer(room.code, host.sessionId, p1.sessionId, true).newScore, 200);
  assert.equal(
    gm.hostJudgeAnswer(room.code, host.sessionId, p2.sessionId, true).newScore,
    200,
    'the clue must not evaporate after the first judgement'
  );
});

test('judging ignores a client-supplied point value', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const room = gm.createRoom('host', host, { answerMode: 'verbal' });
  [host, p1].forEach((s, i) => gm.joinRoom(s, room.code, `N${i}`));
  gm.setHostQuestions(room.code, mkBoard(1, 1), ['A'], host.sessionId);
  gm.selectQuestionHostMode(host, room.code, 0, 0);

  assert.equal(
    gm.hostJudgeAnswer(room.code, host.sessionId, p1.sessionId, true, 999999).newScore,
    200
  );
});

test('a wrong judgement deducts the clue value', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const room = gm.createRoom('host', host, { answerMode: 'verbal' });
  [host, p1].forEach((s, i) => gm.joinRoom(s, room.code, `N${i}`));
  gm.setHostQuestions(room.code, mkBoard(1, 1), ['A'], host.sessionId);
  gm.selectQuestionHostMode(host, room.code, 0, 0);

  assert.equal(gm.hostJudgeAnswer(room.code, host.sessionId, p1.sessionId, false).newScore, -200);
});

test('verbal mode closes the clue as soon as the buzzer winner is judged', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const room = gm.createRoom('host', host, { answerMode: 'verbal' });
  [host, p1].forEach((s, i) => gm.joinRoom(s, room.code, `N${i}`));
  gm.setHostQuestions(room.code, mkBoard(1, 1), ['A'], host.sessionId);
  gm.selectQuestionHostMode(host, room.code, 0, 0);

  const res = gm.hostJudgeAnswer(room.code, host.sessionId, p1.sessionId, true);
  assert.equal(res.questionClosed, true);
  assert.equal(room.gameState.currentQuestion, null);
});

test('typed mode closes the clue once every answer has been judged', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const p2 = mkSocket();
  const room = gm.createRoom('host', host, { answerMode: 'typed' });
  [host, p1, p2].forEach((s, i) => gm.joinRoom(s, room.code, `N${i}`));
  gm.setHostQuestions(room.code, mkBoard(1, 1), ['A'], host.sessionId);
  gm.selectQuestionHostMode(host, room.code, 0, 0);
  gm.submitTypedAnswer(room.code, p1.sessionId, 'a');
  gm.submitTypedAnswer(room.code, p2.sessionId, 'b');

  assert.equal(gm.hostJudgeAnswer(room.code, host.sessionId, p1.sessionId, true).questionClosed, false);
  assert.ok(room.gameState.currentQuestion, 'still judging');

  const last = gm.hostJudgeAnswer(room.code, host.sessionId, p2.sessionId, false);
  assert.equal(last.questionClosed, true);
  assert.equal(room.gameState.currentQuestion, null);
});

test('the same player cannot be judged twice for one clue', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const room = gm.createRoom('host', host, { answerMode: 'typed' });
  [host, p1].forEach((s, i) => gm.joinRoom(s, room.code, `N${i}`));
  gm.setHostQuestions(room.code, mkBoard(1, 1), ['A'], host.sessionId);
  gm.selectQuestionHostMode(host, room.code, 0, 0);
  gm.submitTypedAnswer(room.code, p1.sessionId, 'a');

  assert.equal(gm.hostJudgeAnswer(room.code, host.sessionId, p1.sessionId, true).newScore, 200);
  assert.equal(
    gm.hostJudgeAnswer(room.code, host.sessionId, p1.sessionId, true),
    null,
    'a double-click must not pay out twice'
  );
});

test('only the host may judge', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const room = gm.createRoom('host', host, { answerMode: 'verbal' });
  [host, p1].forEach((s, i) => gm.joinRoom(s, room.code, `N${i}`));
  gm.setHostQuestions(room.code, mkBoard(1, 1), ['A'], host.sessionId);
  gm.selectQuestionHostMode(host, room.code, 0, 0);

  assert.equal(gm.hostJudgeAnswer(room.code, p1.sessionId, p1.sessionId, true), null);
});

// =========================================================================
// 6. Final Jeopardy rules
// =========================================================================

test('only players with a positive score are eligible for Final Jeopardy', () => {
  const { gm, code, sockets, room } = mkGame({ count: 3 });
  room.players.get(sockets[0].sessionId).score = 1000;
  room.players.get(sockets[1].sessionId).score = 0;
  room.players.get(sockets[2].sessionId).score = -400;

  gm.startFinalJeopardy(code);
  const eligible = room.gameState.finalJeopardy.eligiblePlayers;
  assert.equal(eligible.size, 1);
  assert.ok(eligible.has(sockets[0].sessionId));
});

test('getFJResults is idempotent and does not double-apply wagers', () => {
  const { gm, code, sockets, room } = mkGame({ count: 2 });
  room.players.get(sockets[0].sessionId).score = 1000;
  room.players.get(sockets[1].sessionId).score = 1000;

  gm.startFinalJeopardy(code);
  const answer = room.gameState.finalJeopardy.answer;
  gm.submitFJWager(code, sockets[0].sessionId, 500);
  gm.submitFJWager(code, sockets[1].sessionId, 500);
  gm.submitFJAnswer(code, sockets[0].sessionId, answer);
  gm.submitFJAnswer(code, sockets[1].sessionId, 'nonsense');

  const first = gm.getFJResults(code);
  const second = gm.getFJResults(code);
  assert.deepEqual(first, second);
  assert.equal(room.players.get(sockets[0].sessionId).score, 1500);
  assert.equal(room.players.get(sockets[1].sessionId).score, 500);
});

/* A drawing rides along with a Final response and comes back on that
   player's result, to be shown on their podium. Only a small image data URL
   is kept: it goes to everyone in the room. */
test('a Final Jeopardy drawing is kept with the response, and only a real, small image', () => {
  const { gm, code, sockets, room } = mkGame({ count: 3 });
  for (const s of sockets) room.players.get(s.sessionId).score = 1000;
  gm.startFinalJeopardy(code);
  for (const s of sockets) gm.submitFJWager(code, s.sessionId, 100);
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  gm.submitFJAnswer(code, sockets[0].sessionId, 'x', png);
  gm.submitFJAnswer(code, sockets[1].sessionId, 'y', 'javascript:alert(1)');
  gm.submitFJAnswer(code, sockets[2].sessionId, 'z');
  const by = Object.fromEntries(gm.getFJResults(code).map((r) => [r.playerId, r.sketch]));
  assert.equal(by[sockets[0].sessionId], png);
  assert.equal(by[sockets[1].sessionId], null);
  assert.equal(by[sockets[2].sessionId], null);
  assert.equal(finalSketch(`data:image/png;base64,${'A'.repeat(FINAL_SKETCH_MAX)}`), null);
  assert.equal(finalSketch('data:image/svg+xml;base64,PHN2Zz4='), null);
  assert.equal(finalSketch({ src: png }), null);
});

/* A pass is not a lock-out: a player who passed can still buzz in, which
   takes the pass back, and the clue only ends once everyone who could still
   buzz has passed. */
test('a player who passed can still buzz in, and the buzz takes the pass back', () => {
  const { gm, code, sockets, room } = mkGame({ count: 3 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  const [a, b] = sockets.map((s) => s.sessionId);
  assert.equal(gm.playerSkipped(code, a).allSkipped, false);
  assert.equal(gm.playerSkipped(code, b).skippedCount, 2);
  assert.deepEqual(gm.publicGameState(room, a).passedIds.sort(), [a, b].sort());
  assert.equal(gm.recordBuzz(code, a, 10), true);
  assert.equal(room.gameState.skippedPlayers.has(a), false);
  assert.equal(gm.skipCount(room).skippedCount, 1);
});

test('an ineligible player cannot wager or answer in Final Jeopardy', () => {
  const { gm, code, sockets, room } = mkGame({ count: 2 });
  room.players.get(sockets[0].sessionId).score = 1000;
  room.players.get(sockets[1].sessionId).score = -100;
  gm.startFinalJeopardy(code);
  assert.equal(gm.submitFJWager(code, sockets[1].sessionId, 50), false);
  assert.equal(gm.submitFJAnswer(code, sockets[1].sessionId, 'x'), false);
});

/* On the show a wager is locked in before the clue is seen. A second wager
   used to overwrite the first, so a player could raise it once the clue was
   on screen and they knew they had it. */
test('a Final Jeopardy wager is locked once placed, and none is taken after the clue', () => {
  const { gm, code, sockets, room } = mkGame({ count: 2 });
  room.players.get(sockets[0].sessionId).score = 1000;
  room.players.get(sockets[1].sessionId).score = 1000;
  gm.startFinalJeopardy(code);
  const fj = room.gameState.finalJeopardy;

  assert.equal(gm.submitFJWager(code, sockets[0].sessionId, 100), false);
  assert.equal(gm.submitFJWager(code, sockets[0].sessionId, 900), false);
  assert.equal(fj.wagers.get(sockets[0].sessionId), 100, 'the first wager stands');

  assert.equal(gm.submitFJWager(code, sockets[1].sessionId, 200), true, 'all in: the clue is shown');
  assert.equal(gm.submitFJWager(code, sockets[1].sessionId, 1000), false);
  assert.equal(fj.wagers.get(sockets[1].sessionId), 200);
});

test('no Final Jeopardy answer is taken before the clue is shown', () => {
  const { gm, code, sockets, room } = mkGame({ count: 2 });
  room.players.get(sockets[0].sessionId).score = 1000;
  room.players.get(sockets[1].sessionId).score = 1000;
  gm.startFinalJeopardy(code);
  const fj = room.gameState.finalJeopardy;

  gm.submitFJWager(code, sockets[0].sessionId, 100);
  assert.equal(gm.submitFJAnswer(code, sockets[0].sessionId, fj.answer), false);
  assert.equal(fj.answers.has(sockets[0].sessionId), false);
});

/* A reconnect or a late join used to hand over room.gameState whole: the
   Final Jeopardy clue and response before anyone had wagered, and where the
   Daily Doubles were hidden on the board. */
test('a reconnecting player is not sent the hidden Final Jeopardy clue or the Daily Doubles', () => {
  const { gm, code, sockets, room } = mkGame({ count: 2 });
  room.gameState.dailyDoubles = [{ categoryIndex: 2, pointIndex: 3 }];
  room.players.get(sockets[0].sessionId).score = 1000;
  gm.startFinalJeopardy(code);

  const back = gm.reconnectPlayer(sockets[1], code);
  assert.equal(back.gameState.dailyDoubles, undefined);
  assert.equal(back.gameState.finalJeopardy.category, room.gameState.finalJeopardy.category);
  assert.equal(back.gameState.finalJeopardy.clue, undefined);
  assert.equal(back.gameState.finalJeopardy.answer, undefined);
  assert.equal(room.gameState.dailyDoubles.length, 1, 'the room itself keeps them');
});

test('a late joiner is not sent where the Daily Doubles are', () => {
  const { gm, code, room } = mkGame({ count: 2 });
  room.status = 'in_progress';
  room.gameState.dailyDoubles = [{ categoryIndex: 2, pointIndex: 3 }];
  const late = gm.joinRoom(mkSocket(), code, 'Late');
  assert.ok(late.gameState.questions, 'the board still comes with it');
  assert.equal(late.gameState.dailyDoubles, undefined);
});

// =========================================================================
// 6b. Answer grading
// =========================================================================

const grader = new GameStateManager();
const grade = (given, correct) => grader.fuzzyMatchAnswer(given, correct).isCorrect;

test('an exact answer is correct', () => {
  assert.equal(grade('Mars', 'Mars'), true);
});

test('the Jeopardy question form is accepted', () => {
  assert.equal(grade('What is Mars?', 'Mars'), true);
  assert.equal(grade('Mars', 'What is Mars?'), true);
  assert.equal(grade('who was Beethoven', 'Beethoven'), true);
});

test('a small typo is forgiven', () => {
  assert.equal(grade('Beethovan', 'Beethoven'), true);
  assert.equal(grade('Missisippi', 'Mississippi'), true);
});

test('a leading article is ignored', () => {
  assert.equal(grade('Colossus of Rhodes', 'The Colossus of Rhodes'), true);
});

test('a single stray letter is NOT correct', () => {
  assert.equal(grade('e', 'Beethoven'), false, 'substring matching used to pass this');
  assert.equal(grade('a', 'Mars'), false);
});

test('a fragment of a long answer is NOT correct', () => {
  assert.equal(grade('Rhodes', 'The Colossus of Rhodes'), false);
});

test('an empty answer is NOT correct', () => {
  assert.equal(grade('', 'Mars'), false);
  assert.equal(grade('   ', 'Mars'), false);
});

test('a different answer is NOT correct', () => {
  assert.equal(grade('Venus', 'Mars'), false);
  assert.equal(grade('Mozart', 'Beethoven'), false);
});

test('grading is case and punctuation insensitive', () => {
  assert.equal(grade('MOBY-DICK!', 'Moby Dick'), true);
});

test('Final Jeopardy grading tolerates the question form and typos', () => {
  const { gm, code, sockets, room } = mkGame({ count: 1 });
  room.players.get(sockets[0].sessionId).score = 1000;
  gm.startFinalJeopardy(code);
  const answer = room.gameState.finalJeopardy.answer;

  gm.submitFJWager(code, sockets[0].sessionId, 1000);
  gm.submitFJAnswer(code, sockets[0].sessionId, `What is ${answer}?`);
  assert.equal(gm.getFJResults(code)[0].correct, true);
});

// =========================================================================
// 7. Daily Double placement
// =========================================================================

test('Double Jeopardy places two Daily Doubles in different categories', () => {
  for (let i = 0; i < 200; i++) {
    const dds = placeDailyDoubles(6, 2);
    assert.equal(dds.length, 2);
    assert.notEqual(dds[0].categoryIndex, dds[1].categoryIndex);
  }
});

test('Daily Doubles never land on the top (cheapest) row', () => {
  for (let i = 0; i < 200; i++) {
    for (const dd of placeDailyDoubles(6, 2)) {
      assert.ok(dd.pointIndex >= 1 && dd.pointIndex <= 4);
    }
  }
});

test('round 1 places exactly one Daily Double', () => {
  for (let i = 0; i < 50; i++) {
    assert.equal(placeDailyDoubles(6, 1).length, 1);
  }
});

test('Daily Doubles stay on the board when it has fewer than five rows', () => {
  // An imported or hand-built board can be any height; a Daily Double placed on
  // a row that does not exist simply never triggers.
  for (const rows of [1, 2, 3, 4, 6]) {
    for (let i = 0; i < 60; i++) {
      for (const dd of placeDailyDoubles(6, 2, rows)) {
        assert.ok(
          dd.pointIndex >= 0 && dd.pointIndex < rows,
          `row ${dd.pointIndex} is off a ${rows}-row board`
        );
      }
    }
  }
});

test('a single-row board still gets its Daily Double', () => {
  const dds = placeDailyDoubles(6, 1, 1);
  assert.equal(dds.length, 1);
  assert.equal(dds[0].pointIndex, 0);
});

test('placement terminates on a board narrower than the Daily Double count', () => {
  assert.equal(placeDailyDoubles(1, 2).length, 1, 'must not loop forever');
});

test('a quickplay match identifies players the way every other event does', () => {
  const gm = new GameStateManager();
  const sockets = [mkSocket(), mkSocket(), mkSocket()];
  sockets.forEach((s, i) => gm.joinMatchmakingQueue(s, `P${i}`));

  const { match } = gm.tryCreateMatch();
  assert.ok(match, 'three players is a match');

  const room = gm.rooms.get(match.roomCode);
  for (const player of match.players) {
    assert.ok(
      room.players.has(player.id),
      'the id in the payload must be the key the room stores'
    );
  }
});

/* A matchmaker on a clock we control. Real time would make these tests take
   a minute each. The house players are off unless a test turns them on: the
   pair-or-give-up rules below are what a server without them runs. */
function mkMatchmaker({
  pairAfterMs = 20000, giveUpAfterMs = 45000, botFillAfterMs = 20000,
  botFillJitterMs = 0, fillWithBots = false, random = Math.random,
} = {}) {
  let t = 1_000_000;
  const gm = new GameStateManager({
    now: () => t, pairAfterMs, giveUpAfterMs, botFillAfterMs, botFillJitterMs, fillWithBots, random,
  });
  const advance = (ms) => { t += ms; };
  return { gm, advance };
}

const NOTHING = { match: null, noMatchFor: null };

test('an empty queue settles nothing', () => {
  const { gm } = mkMatchmaker();
  assert.deepEqual(gm.tryCreateMatch(), NOTHING);
});

test('three in the queue match at once', () => {
  const { gm } = mkMatchmaker();
  const sockets = [mkSocket(), mkSocket(), mkSocket()];
  sockets.forEach((s, i) => gm.joinMatchmakingQueue(s, `P${i}`));

  const { match, noMatchFor } = gm.tryCreateMatch();
  assert.ok(match);
  assert.equal(noMatchFor, null);
  assert.equal(match.players.length, 3);
  assert.equal(gm.matchmakingQueue.length, 0);
  assert.equal(gm.rooms.get(match.roomCode).settings.maxPlayers, 3);
});

test('two in the queue wait for a third until the pairing threshold', () => {
  const { gm, advance } = mkMatchmaker();
  gm.joinMatchmakingQueue(mkSocket(), 'A');
  advance(5000);
  gm.joinMatchmakingQueue(mkSocket(), 'B');

  assert.deepEqual(gm.tryCreateMatch(), NOTHING, 'two fresh players keep waiting');
  advance(14_999);
  assert.deepEqual(gm.tryCreateMatch(), NOTHING, 'still under 20s for the first player');
  advance(1);

  const { match } = gm.tryCreateMatch();
  assert.ok(match, 'the first player has waited 20s, so two will do');
  assert.deepEqual(match.players.map(p => p.displayName), ['A', 'B']);
  assert.equal(gm.matchmakingQueue.length, 0);
  assert.equal(gm.rooms.get(match.roomCode).players.size, 2);
});

test('a third arrival before the pairing threshold makes a full match', () => {
  const { gm, advance } = mkMatchmaker();
  gm.joinMatchmakingQueue(mkSocket(), 'A');
  gm.joinMatchmakingQueue(mkSocket(), 'B');
  advance(10_000);
  assert.deepEqual(gm.tryCreateMatch(), NOTHING);
  gm.joinMatchmakingQueue(mkSocket(), 'C');
  assert.equal(gm.tryCreateMatch().match.players.length, 3);
});

test('a player alone past the give-up threshold is named for release and leaves the queue', () => {
  const { gm, advance } = mkMatchmaker();
  const lone = mkSocket();
  gm.joinMatchmakingQueue(lone, 'A');

  advance(44_999);
  assert.deepEqual(gm.tryCreateMatch(), NOTHING, 'nothing before 45s');
  assert.equal(gm.matchmakingQueue.length, 1);

  advance(1);
  assert.deepEqual(gm.tryCreateMatch(), { match: null, noMatchFor: lone });
  assert.equal(gm.matchmakingQueue.length, 0, 'out of the queue');

  advance(60_000);
  assert.deepEqual(gm.tryCreateMatch(), NOTHING, 'not named twice');
});

test('a player who leaves mid-wait is not matched', () => {
  const { gm, advance } = mkMatchmaker();
  const quitter = mkSocket();
  const stayer = mkSocket();
  gm.joinMatchmakingQueue(quitter, 'Q');
  gm.joinMatchmakingQueue(stayer, 'S');
  advance(10_000);
  gm.leaveMatchmakingQueue(quitter);
  advance(15_000);

  assert.deepEqual(gm.tryCreateMatch(), NOTHING, 'one player left, no pair to make');
  assert.equal(gm.matchmakingQueue.length, 1);
  assert.equal(gm.matchmakingQueue[0].socket.id, stayer.id);

  const third = mkSocket();
  gm.joinMatchmakingQueue(third, 'T');
  const { match } = gm.tryCreateMatch();
  assert.ok(match, 'the stayer has waited 25s, so the newcomer pairs with them');
  assert.ok(!match.players.some(p => p.id === quitter.sessionId));
});

test('a disconnect mid-wait leaves the queue the same way', () => {
  const { gm, advance } = mkMatchmaker();
  const gone = mkSocket();
  gm.joinMatchmakingQueue(gone, 'G');
  gm.handleDisconnect(gone);
  advance(50_000);
  assert.deepEqual(gm.tryCreateMatch(), NOTHING, 'nobody is named for a queue they already left');
});

test('a reconnected player who asks again is back on a fresh clock', () => {
  // The transport drops the old socket; the client comes back on a new one
  // with the same session and asks to queue again. That must be a normal
  // join, not a ghost of the old wait.
  const { gm, advance } = mkMatchmaker();
  const before = mkSocket('same-session');
  gm.joinMatchmakingQueue(before, 'R');
  advance(30_000);
  gm.handleDisconnect(before);

  const after = mkSocket('same-session');
  gm.joinMatchmakingQueue(after, 'R');
  assert.equal(gm.matchmakingQueue.length, 1, 'one entry, not two for one person');
  assert.equal(gm.matchmakingQueue[0].socket.id, after.id);

  advance(44_999);
  assert.deepEqual(gm.tryCreateMatch(), NOTHING, 'the old 30s do not count');
  advance(1);
  assert.deepEqual(gm.tryCreateMatch(), { match: null, noMatchFor: after });
});

test('rejoining the queue restarts the wait', () => {
  const { gm, advance } = mkMatchmaker();
  const a = mkSocket();
  gm.joinMatchmakingQueue(a, 'A');
  advance(30_000);
  gm.joinMatchmakingQueue(a, 'A');
  gm.joinMatchmakingQueue(mkSocket(), 'B');
  assert.deepEqual(gm.tryCreateMatch(), NOTHING, 'the rejoin is fresh, so two do not yet do');
  assert.equal(gm.matchmakingQueue.length, 2);
});

test('the thresholds are what the client is told', () => {
  const { gm } = mkMatchmaker({ pairAfterMs: 1234, giveUpAfterMs: 5678, botFillAfterMs: 999, botFillJitterMs: 7, fillWithBots: true });
  assert.deepEqual(gm.matchmakingTimings(), {
    pairAfterMs: 1234, giveUpAfterMs: 5678, fillAfterMs: 999, fillJitterMs: 7, fillWithBots: true,
  });
});

test('the moment the game fills is drawn from a window, not a constant', () => {
  // A game that always starts at exactly twenty seconds tells everybody the
  // other players were never real.
  const rolls = [0, 0.5, 1];
  const drawn = rolls.map((r) => {
    const { gm } = mkMatchmaker({ fillWithBots: true, botFillJitterMs: 2000, random: () => r });
    gm.joinMatchmakingQueue(mkSocket(), 'A');
    return gm.matchmakingQueue[0].fillAt - gm.matchmakingQueue[0].queuedAt;
  });
  assert.deepEqual(drawn, [20000, 21000, 22000]);
  assert.ok(drawn.every((ms) => ms >= 20000 && ms <= 22000), 'inside the window');
});

test('two people waiting together are not filled on the same tick', () => {
  const seq = [0, 0.5, 0.2, 0.7, 0.4];
  let i = 0;
  const { gm, advance } = mkMatchmaker({ fillWithBots: true, botFillJitterMs: 2000, random: () => seq[i++ % seq.length] });
  gm.joinMatchmakingQueue(mkSocket(), 'A');   // draws 20000
  gm.joinMatchmakingQueue(mkSocket(), 'B');   // draws 21000
  assert.notEqual(gm.matchmakingQueue[0].fillAt, gm.matchmakingQueue[1].fillAt);
  advance(19_999);
  assert.deepEqual(gm.tryCreateMatch(), NOTHING);
  advance(1);
  assert.ok(gm.tryCreateMatch().match, 'the longest waiter\'s own moment is the one that counts');
});

// --- the house fills the table -------------------------------------------

test('alone past the fill threshold, a player is seated with two house players', () => {
  const { gm, advance } = mkMatchmaker({ fillWithBots: true });
  const lone = mkSocket();
  gm.joinMatchmakingQueue(lone, 'Ada');

  advance(19_999);
  assert.deepEqual(gm.tryCreateMatch(), NOTHING, 'nothing before 20s');
  advance(1);

  const { match, noMatchFor } = gm.tryCreateMatch();
  assert.ok(match, 'the table is seated');
  assert.equal(noMatchFor, null, 'nobody is turned away');
  assert.equal(match.players.length, 3);
  assert.equal(match.players.filter((p) => p.isBot).length, 2, 'two of the three are house players');
  assert.equal(match.players[0].id, lone.sessionId, 'the person is seated first');
  assert.equal(gm.matchmakingQueue.length, 0);

  const room = gm.rooms.get(match.roomCode);
  assert.equal(room.players.size, 3);
  assert.equal([...room.players.values()].filter((p) => p.isBot).length, 2, 'the room knows which seats are the house');
  assert.equal(match.seats.filter((s) => s.isBot).every((s) => s.profile), true, 'the director gets their temperaments');
});

test('two waiting past the fill threshold get one house player, not a second wait', () => {
  const { gm, advance } = mkMatchmaker({ fillWithBots: true });
  gm.joinMatchmakingQueue(mkSocket(), 'A');
  advance(12_000);
  gm.joinMatchmakingQueue(mkSocket(), 'B');
  advance(8_000);

  const { match } = gm.tryCreateMatch();
  assert.ok(match, 'the first player has waited 20s');
  assert.deepEqual(match.players.map((p) => p.isBot), [false, false, true]);
});

test('three people never see a house player', () => {
  const { gm } = mkMatchmaker({ fillWithBots: true });
  [mkSocket(), mkSocket(), mkSocket()].forEach((s, i) => gm.joinMatchmakingQueue(s, `P${i}`));
  const { match } = gm.tryCreateMatch();
  assert.equal(match.players.filter((p) => p.isBot).length, 0);
});

test('a house player never takes a name already at the table', () => {
  const { gm, advance } = mkMatchmaker({ fillWithBots: true });
  gm.joinMatchmakingQueue(mkSocket(), 'Priya');
  advance(20_000);
  const { match } = gm.tryCreateMatch();
  const names = match.players.map((p) => p.displayName.toLowerCase());
  assert.equal(new Set(names).size, 3, `names must differ: ${names}`);
});

test('the table plays by the longest waiter\'s preset', () => {
  const { gm, advance } = mkMatchmaker({ fillWithBots: true });
  gm.joinMatchmakingQueue(mkSocket(), 'A', null, 'speed');
  advance(20_000);
  const { match } = gm.tryCreateMatch();
  assert.equal(match.settings.questionTimeLimit, 15000);
  assert.equal(match.settings.enableFinalJeopardy, false);
  assert.equal(gm.rooms.get(match.roomCode).settings.maxPlayers, 3);
});

test('an unknown preset is the standard table', () => {
  const { gm, advance } = mkMatchmaker({ fillWithBots: true });
  gm.joinMatchmakingQueue(mkSocket(), 'A', null, 'nonsense');
  advance(20_000);
  const { match } = gm.tryCreateMatch();
  assert.equal(match.settings.questionTimeLimit, 30000);
  assert.equal(match.settings.enableFinalJeopardy, true);
});

test('with the house players on, nobody is ever told nobody else is looking', () => {
  const { gm, advance } = mkMatchmaker({ fillWithBots: true });
  gm.joinMatchmakingQueue(mkSocket(), 'A');
  advance(60_000);
  const { match, noMatchFor } = gm.tryCreateMatch();
  assert.ok(match);
  assert.equal(noMatchFor, null);
});

test('a quickplay table is cleared when its last person leaves, bots or not', () => {
  const { gm, advance } = mkMatchmaker({ fillWithBots: true });
  const person = mkSocket();
  gm.joinMatchmakingQueue(person, 'A');
  advance(20_000);
  const { match } = gm.tryCreateMatch();
  assert.ok(gm.rooms.has(match.roomCode));
  gm.leaveRoom(person, match.roomCode);
  assert.equal(gm.rooms.has(match.roomCode), false, 'two house players are not a room');
});

test('house players do not keep a stale room alive', () => {
  const { gm, advance } = mkMatchmaker({ fillWithBots: true });
  const person = mkSocket();
  gm.joinMatchmakingQueue(person, 'A');
  advance(20_000);
  const { match } = gm.tryCreateMatch();
  const room = gm.rooms.get(match.roomCode);
  gm.handleDisconnect(person);
  room.lastActiveAt = Date.now() - 31 * 60 * 1000;
  gm.cleanupStaleRooms();
  assert.equal(gm.rooms.has(match.roomCode), false, 'a table of bots alone for half an hour is gone');
});

// =========================================================================
// 8. Room lifecycle
// =========================================================================

test('rejoining with the same session keeps the score', () => {
  const { gm, code, sockets, room } = mkGame({ count: 2 });
  room.players.get(sockets[1].sessionId).score = 2400;

  const rejoinSocket = { id: 'new-socket', sessionId: sockets[1].sessionId };
  gm.joinRoom(rejoinSocket, code, 'Player1');
  assert.equal(room.players.get(sockets[1].sessionId).score, 2400);
});

test('a full room still admits a player who is already in it', () => {
  const gm = new GameStateManager();
  const a = mkSocket();
  const b = mkSocket();
  const room = gm.createRoom('multiplayer', a, { maxPlayers: 2 });
  gm.joinRoom(a, room.code, 'A');
  gm.joinRoom(b, room.code, 'B');
  assert.throws(() => gm.joinRoom(mkSocket(), room.code, 'C'), /full/);
  assert.doesNotThrow(() => gm.joinRoom({ id: 'x', sessionId: a.sessionId }, room.code, 'A'));
});

test('the pick passes on when the current picker leaves', () => {
  const { gm, code, sockets, room } = mkGame({ count: 3 });
  assert.equal(room.gameState.currentPickerId, sockets[0].sessionId);
  gm.leaveRoom(sockets[0], code);
  assert.ok(room.gameState.currentPickerId);
  assert.notEqual(room.gameState.currentPickerId, sockets[0].sessionId);
});

test('kicking the current picker hands the pick to someone else', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const p1 = mkSocket();
  const room = gm.createRoom('multiplayer', host, {});
  gm.joinRoom(host, room.code, 'Host');
  gm.joinRoom(p1, room.code, 'P1');
  gm.setQuestions(room.code, mkBoard(), ['A'], p1.sessionId);

  const res = gm.kickPlayer(room.code, host.sessionId, p1.sessionId);
  assert.equal(res.nextPickerId, host.sessionId);
  assert.equal(room.gameState.currentPickerId, host.sessionId);
});

test('an abandoned in-progress room is eventually reaped', () => {
  const { gm, code, room } = mkGame({ count: 2 });
  for (const p of room.players.values()) p.isConnected = false;

  gm.cleanupStaleRooms();
  assert.ok(gm.rooms.has(code), 'still inside the grace period');

  room.lastActiveAt = Date.now() - 31 * 60 * 1000;
  gm.cleanupStaleRooms();
  assert.equal(gm.rooms.has(code), false, 'reaped after the grace period');
  assert.equal(gm.sessionRooms.size, 0, 'session mappings released too');
});

test('a room with someone connected is never reaped', () => {
  const { gm, code, room } = mkGame({ count: 2 });
  room.createdAt = Date.now() - 48 * 60 * 60 * 1000;
  gm.cleanupStaleRooms();
  assert.ok(gm.rooms.has(code));
});

// =========================================================================
// The archive's ledger: who a player is, and how they answered
// =========================================================================

test('a player carries the account behind the socket, or null', () => {
  const gm = new GameStateManager();
  const host = { ...mkSocket(), userId: 'u-host' };
  const room = gm.createRoom('multiplayer', host);
  gm.joinRoom(host, room.code, 'Host');
  gm.joinRoom(mkSocket(), room.code, 'Visitor');
  const [h, v] = [...room.players.values()];
  assert.equal(h.userId, 'u-host');
  assert.equal(v.userId, null);
});

test('a rejoin keeps the account and the tally along with the score', () => {
  const gm = new GameStateManager();
  const s = { ...mkSocket(), userId: 'u-ada' };
  const room = gm.createRoom('multiplayer', s);
  gm.joinRoom(s, room.code, 'Ada');
  const p = room.players.get(s.sessionId);
  p.score = 600; p.correct = 2; p.answered = 3;
  gm.joinRoom({ id: 'socket-new', sessionId: s.sessionId }, room.code, 'Ada');
  const again = room.players.get(s.sessionId);
  assert.equal(again.score, 600);
  assert.equal(again.userId, 'u-ada');
  assert.equal(again.correct, 2);
  assert.equal(again.answered, 3);
});

test('every judged answer is tallied, right or wrong', () => {
  const { gm, code, sockets, room } = mkGame();
  gm.selectQuestion(sockets[0], code, 0, 0);
  room.gameState.buzzWindowOpen = true;
  gm.recordBuzz(code, sockets[1].sessionId, 10);
  room.gameState.buzzedPlayerId = sockets[1].sessionId;
  gm.handleAnswer(code, sockets[1].sessionId, false);
  const p1 = room.players.get(sockets[1].sessionId);
  assert.equal(p1.answered, 1);
  assert.equal(p1.correct, 0);

  room.gameState.buzzedPlayerId = sockets[2].sessionId;
  gm.handleAnswer(code, sockets[2].sessionId, true);
  const p2 = room.players.get(sockets[2].sessionId);
  assert.equal(p2.answered, 1);
  assert.equal(p2.correct, 1);
});

test('a hosted room tallies every answer the host judges', () => {
  // Reviewer repro: hostJudgeAnswer moved the score and left the tally at 0,
  // so every hosted game was archived as 0 of 0.
  const gm = new GameStateManager();
  const sockets = [mkSocket(), mkSocket(), mkSocket()];
  const room = gm.createRoom('host', sockets[0], { answerMode: 'verbal' });
  const code = room.code;
  sockets.forEach((s, i) => gm.joinRoom(s, code, `N${i}`));
  gm.setHostQuestions(code, mkBoard(), ['A', 'B', 'C', 'D', 'E', 'F'], sockets[0].sessionId);
  room.gameState.phase = 'playing';
  const host = sockets[0].sessionId;
  const p = room.players.get(sockets[1].sessionId);

  const buzzIn = (categoryIndex, pointIndex) => {
    gm.selectQuestionHostMode(sockets[0], code, categoryIndex, pointIndex);
    gm.startBuzzWindow(code);
    gm.recordBuzz(code, p.id, 10);
    gm.determineBuzzerWinner(code);
  };

  buzzIn(0, 1);
  assert.ok(gm.hostJudgeAnswer(code, host, p.id, true));
  assert.equal(p.score, 400);
  assert.equal(p.answered, 1);
  assert.equal(p.correct, 1);

  buzzIn(1, 0);
  assert.ok(gm.hostJudgeAnswer(code, host, p.id, false));
  assert.equal(p.score, 200);
  assert.equal(p.answered, 2);
  assert.equal(p.correct, 1);

  // A double-clicked judge button is still one answer.
  assert.equal(gm.hostJudgeAnswer(code, host, p.id, false), null);
  assert.equal(p.answered, 2);
});

test('the legacy answer path tallies too', () => {
  const gm = new GameStateManager();
  const s = mkSocket();
  const room = gm.createRoom('multiplayer', s);
  gm.joinRoom(s, room.code, 'Solo');
  room.status = 'waiting';
  gm.startGame(room.code);
  room.gameState.currentQuestion = { points: 600, question: 'What is Paris?' };
  room.gameState.buzzedPlayerId = s.sessionId;
  gm.submitAnswer(s, room.code, 'paris');
  const p = room.players.get(s.sessionId);
  assert.equal(p.score, 600);
  assert.equal(p.answered, 1);
  assert.equal(p.correct, 1);
});

test('players go out to the room without the account id or the tally', () => {
  const gm = new GameStateManager();
  const s = { ...mkSocket(), userId: 'u-ada' };
  const room = gm.createRoom('multiplayer', s);
  const joined = gm.joinRoom(s, room.code, 'Ada');
  const other = gm.joinRoom(mkSocket(), room.code, 'Bob');
  for (const payload of [joined, other]) {
    for (const p of payload.players) {
      assert.ok(!('userId' in p), 'userId must not leave the server');
      assert.ok(!('correct' in p));
      assert.ok(!('answered' in p));
      assert.equal(typeof p.displayName, 'string');
      assert.equal(typeof p.score, 'number');
    }
  }
  // The server's own copy keeps them, for the archive.
  assert.equal(room.players.get(s.sessionId).userId, 'u-ada');

  // A rejoin and the legacy start both carry players and go through the same door.
  const back = gm.joinRoom({ id: 'socket-back', sessionId: s.sessionId }, room.code, 'Ada');
  assert.ok(back.players.every((p) => !('userId' in p)));
  room.status = 'waiting';
  const started = gm.startGame(room.code);
  assert.ok(started.players.every((p) => !('userId' in p)));
});

test('a clue nobody answered is counted against nobody', () => {
  const { gm, code, sockets, room } = mkGame();
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.handleBuzzTimeout(code);
  for (const p of room.players.values()) assert.equal(p.answered || 0, 0);
});

/* Every room records its creator as hostId, so checking hostId alone gave the
   creator of an ordinary game the host's powers over the people they were
   playing against: set any score, judge anyone, skip any clue. */
test('host-only moves are refused in a room that is not hosted', () => {
  const { gm, code, sockets, room } = mkGame();
  gm.selectQuestion(sockets[0], code, 0, 0);
  const creator = sockets[0].sessionId;

  assert.equal(gm.overridePlayerScore(code, creator, creator, 99999, 'mine'), null);
  assert.equal(room.players.get(creator).score, 0);
  assert.equal(gm.hostJudgeAnswer(code, creator, sockets[1].sessionId, false), null);
  assert.equal(gm.skipQuestion(code, creator), null);
  assert.ok(room.gameState.currentQuestion, 'the clue is still up');
  assert.equal(gm.setHostQuestions(code, mkBoard(), ['A', 'B', 'C', 'D', 'E', 'F'], creator), null);
});

/* A suggestion used to read gameState.questions and gameState.suggestions
   blind. A hosted board never set suggestions, and a room between
   set-categories and its questions has no questions yet; either threw, and a
   throw in a socket handler took the whole process down. */
test('a suggestion in a hosted room is recorded rather than throwing', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const player = mkSocket();
  const room = gm.createRoom('host', host, { enableDailyDouble: false });
  gm.joinRoom(player, room.code, 'Player');
  gm.setHostQuestions(room.code, mkBoard(), ['A', 'B', 'C', 'D', 'E', 'F'], host.sessionId);

  const suggestions = gm.handleSuggestion(room.code, player.sessionId, 0, 0);
  assert.deepEqual(suggestions, { [player.sessionId]: { categoryIndex: 0, pointIndex: 0 } });
});

test('a suggestion before the questions arrive is refused rather than throwing', () => {
  const gm = new GameStateManager();
  const host = mkSocket();
  const player = mkSocket();
  const room = gm.createRoom('multiplayer', host, { enableDailyDouble: false });
  gm.joinRoom(player, room.code, 'Player');
  gm.setCategories(room.code, ['A', 'B', 'C', 'D', 'E', 'F']);

  assert.equal(gm.handleSuggestion(room.code, player.sessionId, 0, 0), null);
});

// =========================================================================
// 9. Coming back
// =========================================================================

test('rejoining a game in progress by its code is a return, not a second seat', () => {
  const { gm, code, sockets, room } = mkGame({ count: 2 });
  room.players.get(sockets[1].sessionId).score = 400;
  gm.handleDisconnect(sockets[1]);

  const result = gm.joinRoom({ id: 'socket-again', sessionId: sockets[1].sessionId }, code, 'Player1');
  assert.equal(result.isRejoin, true);
  assert.equal(result.isLateJoin, false);
  assert.ok(result.gameState?.questions, 'the board comes with it, so the page is not the lobby');
  assert.equal(room.players.size, 2, 'still two players');
  assert.equal(room.players.get(sockets[1].sessionId).score, 400);
});

test('a reconnect carries the room status, so a page can tell a lobby from a game', () => {
  const { gm, code, sockets } = mkGame({ count: 2 });
  const result = gm.reconnectPlayer({ id: 'x', sessionId: sockets[1].sessionId }, code);
  assert.equal(result.status, 'in_progress');
});

test('a reconnect tells a player where they were in Final Jeopardy', () => {
  const { gm, code, sockets, room } = mkGame({ count: 2 });
  for (const p of room.players.values()) p.score = 1000;
  gm.startFinalJeopardy(code, null);
  gm.submitFJWager(code, sockets[0].sessionId, 300);

  const mine = gm.reconnectPlayer({ id: 'x', sessionId: sockets[0].sessionId }, code).gameState;
  assert.deepEqual(mine.you.fj, { eligible: true, wager: 300, answered: false });
  const theirs = gm.reconnectPlayer({ id: 'y', sessionId: sockets[1].sessionId }, code).gameState;
  assert.deepEqual(theirs.you.fj, { eligible: true, wager: null, answered: false });
  assert.equal(theirs.finalJeopardy.clue, undefined, 'the clue is still hidden');
});

test('a reconnect after the Final Jeopardy reveal brings the results', () => {
  const { gm, code, sockets, room } = mkGame({ count: 2 });
  for (const p of room.players.values()) p.score = 1000;
  gm.startFinalJeopardy(code, null);
  sockets.forEach((s) => gm.submitFJWager(code, s.sessionId, 100));
  sockets.forEach((s) => gm.submitFJAnswer(code, s.sessionId, 'nope'));
  gm.getFJResults(code);

  const gs = gm.reconnectPlayer({ id: 'x', sessionId: sockets[1].sessionId }, code).gameState;
  assert.equal(gs.finalJeopardy.results.length, 2);
  assert.ok(gs.finalJeopardy.answer);
});

test('a reconnect during a timed-out clue says whether this player pressed Continue', () => {
  const { gm, code, sockets } = mkGame({ count: 2 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  gm.handleBuzzTimeout(code);
  gm.playerContinued(code, sockets[0].sessionId);

  const mine = gm.reconnectPlayer({ id: 'x', sessionId: sockets[0].sessionId }, code).gameState;
  assert.equal(mine.awaitingContinue, true);
  assert.equal(mine.you.continued, true);
  const theirs = gm.reconnectPlayer({ id: 'y', sessionId: sockets[1].sessionId }, code).gameState;
  assert.equal(theirs.you.continued, false);
});

test('a reconnect says whether this player has already had their go at the clue', () => {
  const { gm, code, sockets } = mkGame({ count: 3 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  gm.startBuzzWindow(code);
  gm.recordBuzz(code, sockets[1].sessionId, 10);
  gm.determineBuzzerWinner(code);
  gm.handleAnswer(code, sockets[1].sessionId, false);
  gm.playerSkipped(code, sockets[2].sessionId);

  const view = (s) => gm.reconnectPlayer({ id: `r-${s.sessionId}`, sessionId: s.sessionId }, code).gameState.you;
  assert.equal(view(sockets[1]).buzzed, true);
  assert.equal(view(sockets[2]).skipped, true);
  assert.equal(view(sockets[0]).buzzed, false);
});

test('Continue is refused when no clue has timed out', () => {
  const { gm, code, sockets } = mkGame({ count: 2 });
  gm.selectQuestion(sockets[0], code, 0, 0);
  assert.equal(gm.playerContinued(code, sockets[0].sessionId), false);
  assert.equal(gm.playerContinued(code, sockets[1].sessionId), false);
});

test('leaveRoom says who holds the pick when the leaver had it', () => {
  const { gm, code, sockets } = mkGame({ count: 3 });
  const { nextPickerId } = gm.leaveRoom(sockets[0], code);
  assert.ok([sockets[1].sessionId, sockets[2].sessionId].includes(nextPickerId));
  const bystander = sockets.slice(1).find((s) => s.sessionId !== nextPickerId);
  assert.equal(gm.leaveRoom(bystander, code).nextPickerId, null, 'not the picker: nothing changes');
});

test('leaveRoom from a socket not seated in the room changes nothing, its own seat elsewhere included', () => {
  const { gm, code, sockets } = mkGame({ count: 2 });
  const stranger = mkSocket();
  // Seated at another table, under the same manager.
  const other = gm.createRoom('multiplayer', stranger);
  gm.joinRoom(stranger, other.code, 'Stranger');
  assert.equal(gm.leaveRoom(stranger, code), null);
  assert.equal(gm.rooms.get(code).players.size, sockets.length);
  assert.equal(gm.sessionRooms.get(stranger.sessionId), other.code, 'still seated where they are');
});

test('the host of a hosted game gets back the rounds they wrote; a player does not', () => {
  const gm = new GameStateManager();
  const host = mkSocket('the-host');
  const player = mkSocket('a-player');
  const room = gm.createRoom('host', host, {});
  gm.joinRoom(host, room.code, 'Host');
  gm.joinRoom(player, room.code, 'Player');
  const plan = { round2: { categories: ['X'], questions: [[{ answer: 'a', question: 'q' }]] }, finalJeopardy: { category: 'F', answer: 'c', question: 'r' } };
  gm.setHostQuestions(room.code, mkBoard(), ['A', 'B', 'C', 'D', 'E', 'F'], host.sessionId, null, plan);

  const forHost = gm.reconnectPlayer({ id: 'h2', sessionId: host.sessionId }, room.code);
  assert.deepEqual(forHost.hostPlan.round2, plan.round2);
  assert.deepEqual(forHost.hostPlan.finalJeopardy, plan.finalJeopardy);
  const forPlayer = gm.reconnectPlayer({ id: 'p2', sessionId: player.sessionId }, room.code);
  assert.equal(forPlayer.hostPlan, undefined);
});

// --- report --------------------------------------------------------------

console.log(`\n${passed} passed, ${failures.length} failed\n`);
for (const { name, err } of failures) {
  console.log(`  FAIL  ${name}`);
  console.log(`        ${err.message.split('\n')[0]}`);
}
process.exit(failures.length ? 1 : 0);

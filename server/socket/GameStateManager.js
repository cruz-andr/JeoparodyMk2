import { v4 as uuidv4 } from 'uuid';
import { seatBots } from './bots.js';
import { gradeAnswer } from '../shared/answerMatch.js';
import { clueMedia } from '../shared/boardFormat.js';
import { boardSummary } from '../services/roomBoards.js';

/* How long the matchmaker holds out for a full table before the house fills
   the empty seats.

   Three players is the game as designed. A queue that insisted on three at the
   same instant, with no clock, left a lone player on the spinner forever: the
   second person to arrive had usually given up before the third existed.

   About twenty seconds is the wait. Nielsen's limit for holding someone's
   attention on one thing is around ten seconds, so this is two of those, with
   a clock counting up and a cancel the whole way. Any longer and the people
   who arrived alone leave; any shorter and two people who arrived a few
   seconds apart never meet.

   It is a window rather than a number, drawn fresh for each person who
   starts waiting. A game that always begins at exactly twenty seconds tells
   everybody the other players were never real, and the client shows a clock
   counting up precisely so there is no mark to notice it landing on.

   The two older thresholds remain for a server that turns the house players
   off: two waiting players start after PAIR_AFTER_MS, and a player alone
   past GIVE_UP_AFTER_MS is told so and released. */
export const BOT_FILL_AFTER_MS = 20000;
export const BOT_FILL_JITTER_MS = 2000;
export const PAIR_AFTER_MS = 20000;
export const GIVE_UP_AFTER_MS = 45000;

/* The two tables quickplay offers. Chosen on the quickplay screen and carried
   into the queue; the table plays by the rules of whoever has waited longest,
   which is the person the others were seated with.

   The answer clock is longer than a spoken game's: quickplay answers are
   typed, and five or seven seconds is the show's time to say a response,
   not to type one on a phone. */
export const QUICKPLAY_PRESETS = {
  standard: {
    questionTimeLimit: 30000,
    answerTimeLimit: 12000,
    finalJeopardyTimeLimit: 30000,
    enableDoubleJeopardy: true,
    enableDailyDouble: true,
    enableFinalJeopardy: true,
  },
  speed: {
    questionTimeLimit: 15000,
    answerTimeLimit: 9000,
    finalJeopardyTimeLimit: 20000,
    enableDoubleJeopardy: false,
    enableDailyDouble: true,
    enableFinalJeopardy: false,
  },
};

/* A Final Jeopardy drawing, as the browser exports it: a small PNG or JPEG
   data URL. It is sent to everyone in the room at the reveal, so anything
   else, or anything bigger than a sketch has any need to be, is dropped. */
export const FINAL_SKETCH_MAX = 150_000;
export function finalSketch(value) {
  if (typeof value !== 'string' || value.length > FINAL_SKETCH_MAX) return null;
  return /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null;
}

export class GameStateManager {
  constructor({
    now = () => Date.now(),
    pairAfterMs = PAIR_AFTER_MS,
    giveUpAfterMs = GIVE_UP_AFTER_MS,
    botFillAfterMs = BOT_FILL_AFTER_MS,
    botFillJitterMs = BOT_FILL_JITTER_MS,
    fillWithBots = true,
    random = Math.random,
  } = {}) {
    this.rooms = new Map(); // roomCode -> GameRoom
    this.playerRooms = new Map(); // socketId -> roomCode (legacy, kept for cleanup)
    this.sessionRooms = new Map(); // sessionId -> roomCode (for reconnection)
    this.matchmakingQueue = []; // Array of { socket, displayName, signature, preset, queuedAt }
    /* Injectable so a test can move the clock instead of waiting on it. */
    this.now = now;
    this.pairAfterMs = pairAfterMs;
    this.giveUpAfterMs = giveUpAfterMs;
    this.botFillAfterMs = botFillAfterMs;
    this.botFillJitterMs = botFillJitterMs;
    this.fillWithBots = fillWithBots;
    this.random = random;
  }

  // Room Management
  createRoom(type, creatorSocket, settings = {}) {
    const roomCode = this.generateRoomCode();
    const room = {
      id: uuidv4(),
      code: roomCode,
      type,
      hostId: creatorSocket.sessionId,
      status: 'waiting',
      players: new Map(),
      settings: {
        maxPlayers: type === 'host' ? 30 : 6,
        questionTimeLimit: 30000,
        ...settings,
      },
      gameState: null,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    };

    this.rooms.set(roomCode, room);
    return room;
  }

  joinRoom(socket, roomCode, displayName, signature = null) {
    const room = this.rooms.get(roomCode.toUpperCase());

    if (!room) {
      throw new Error('Room not found');
    }

    const playerId = socket.sessionId;
    const existing = room.players.get(playerId);

    // Block new players during Final Jeopardy. Someone already playing it
    // who comes back by the code is let back in to finish it.
    if (!existing && room.status === 'in_progress' && room.gameState?.phase === 'finalJeopardy') {
      throw new Error('Game is in Final Jeopardy, cannot join');
    }

    if (!existing && room.players.size >= room.settings.maxPlayers) {
      throw new Error('Room is full');
    }

    const started = room.status !== 'waiting';
    const isLateJoin = started && !existing;
    /* A player already seated who joins again by the code, after closing the
       tab say, is coming back, not arriving. They used to be sent no game
       state and land in the lobby of a game that was half over. */
    const isRejoin = started && Boolean(existing);
    const player = {
      id: playerId,
      socketId: socket.id,
      displayName,
      signature,
      // Someone rejoining with the same session keeps what they earned —
      // re-joining used to silently reset their score to zero.
      score: existing?.score || 0,
      isReady: existing?.isReady ?? (isLateJoin ? true : false),
      isConnected: true,
      isHost: playerId === room.hostId,
      waitingToJoin: isLateJoin && !!room.gameState?.currentQuestion,
      /* The account behind the session, when there is one, so the archive
         can be written to it when the game ends. Server-side only: every
         payload that carries players goes through publicPlayers(), which
         drops it along with the tally below. displayName and signature are
         what the others see. */
      userId: socket.userId || existing?.userId || null,
      // How they played, for the archive. Kept across a rejoin like the score.
      correct: existing?.correct || 0,
      answered: existing?.answered || 0,
    };

    room.players.set(playerId, player);
    this.playerRooms.set(socket.id, roomCode);
    this.sessionRooms.set(socket.sessionId, roomCode);

    const result = {
      roomId: room.id,
      roomCode: room.code,
      type: room.type,
      players: this.publicPlayers(room),
      settings: room.settings,
      isHost: player.isHost,
      isLateJoin,
      isRejoin,
      status: room.status,
      board: room.board?.summary ?? null,
    };

    // Late joiners and returning players need the game state to render the board
    if (isLateJoin || isRejoin) {
      result.gameState = this.publicGameState(room, playerId);
    }

    return result;
  }

  /* Null for a room the socket is not seated in: nothing changes, the
     socket's own seat elsewhere included, and the caller tells nobody. */
  leaveRoom(socket, roomCode) {
    const room = this.rooms.get(roomCode);
    if (!room) return null;

    const playerId = socket.sessionId;
    if (!room.players.has(playerId)) return null;
    room.players.delete(playerId);
    this.playerRooms.delete(socket.id);
    this.sessionRooms.delete(socket.sessionId);

    // If the leaver held the pick, hand it to someone who is still here so the
    // board does not sit waiting on a player who has gone. Returned, because
    // the room has to be told: changing it here alone left every screen, and
    // the house players, waiting on the one who left.
    const nextPickerId = this.reassignPickerIfNeeded(room, playerId);

    // If room is empty, delete it. A quickplay table whose last person has
    // left is empty too, however many house players are still sitting at it.
    if (room.players.size === 0 || !this.hasHuman(room)) {
      this.destroyRoom(roomCode);
    }
    return { nextPickerId };
  }

  /** Whether anybody at the table is a person, connected or not. */
  hasHuman(room) {
    return [...room.players.values()].some((p) => !p.isBot);
  }

  // If the player who left/was removed was the current picker, pass control on.
  reassignPickerIfNeeded(room, departedId) {
    if (!room.gameState || room.gameState.currentPickerId !== departedId) return null;

    const next = room.type === 'host'
      ? room.hostId
      : this.getActivePlayerIds(room)[0] || null;

    room.gameState.currentPickerId = next;
    return next;
  }

  /* Returns whether anything changed hands: false for a room the socket is
     not seated in, so the room is not told about a stranger. The flag is
     kept a plain true or false, whatever the client sent, because it goes
     out to every screen in the room. */
  setPlayerReady(socket, roomCode, ready) {
    const room = this.rooms.get(roomCode);
    if (!room) return false;

    const player = room.players.get(socket.sessionId);
    if (!player) return false;
    player.isReady = Boolean(ready);
    return true;
  }

  updateRoomSettings(socket, roomCode, settings) {
    const room = this.rooms.get(roomCode);
    if (!room) return null;

    // Only host can update settings
    const playerId = socket.sessionId;
    if (playerId !== room.hostId) {
      return null;
    }

    // Only update while waiting (not during game)
    if (room.status !== 'waiting') {
      return null;
    }

    room.settings = { ...room.settings, ...settings };
    return room.settings;
  }

  // Game Logic - Multiplayer Setup

  setCategories(roomCode, categories) {
    const room = this.rooms.get(roomCode);
    if (room) {
      room.gameState = room.gameState || {};
      room.gameState.categories = categories;
    }
  }

  /**
   * Daily Doubles a host chose, checked before they are trusted.
   *
   * They arrive from a client, so they are filtered to cells that exist and
   * de-duplicated: a pair pointing at the same cell would place one Daily
   * Double and silently lose the other. Anything short of what the round wants
   * is topped up at random, so a host who marked one of two still gets two.
   */
  resolveDailyDoubles(chosen, categoryCount, rowCount, round) {
    const wanted = round === 2 ? 2 : 1;
    /* One per category, as on the show. De-duplicating by cell alone let a
       host's two picks in one column both stand. */
    const usedCategories = new Set();
    const kept = [];

    for (const spot of Array.isArray(chosen) ? chosen : []) {
      const c = Number(spot?.categoryIndex);
      const r = Number(spot?.pointIndex);
      if (!Number.isInteger(c) || !Number.isInteger(r)) continue;
      if (c < 0 || c >= categoryCount || r < 0 || r >= rowCount) continue;
      if (usedCategories.has(c)) continue;
      usedCategories.add(c);
      kept.push({ categoryIndex: c, pointIndex: r });
      if (kept.length === wanted) break;
    }

    /* Top up at random, in categories nobody has used yet. placeDailyDoubles
       keeps its own picks apart but knows nothing of the host's, so it is
       asked until it lands somewhere free. */
    for (let attempt = 0; kept.length < wanted && attempt < 50; attempt++) {
      for (const spot of placeDailyDoubles(categoryCount, round, rowCount)) {
        if (usedCategories.has(spot.categoryIndex)) continue;
        usedCategories.add(spot.categoryIndex);
        kept.push(spot);
        if (kept.length === wanted) break;
      }
    }
    return kept;
  }

  setQuestions(roomCode, questions, categories, firstPickerId, dailyDoubles = null) {
    const room = this.rooms.get(roomCode);
    if (room) {
      room.status = 'in_progress';
      room.gameState = room.gameState || {};
      room.gameState.questions = questions;
      room.gameState.categories = categories;
      room.gameState.currentPickerId = firstPickerId;
      room.gameState.phase = 'playing';
      room.gameState.buzzes = {};
      room.gameState.buzzedPlayerId = null;
      room.gameState.currentQuestion = null;
      room.gameState.playersWhoBuzzed = new Set();
      room.gameState.currentRound = 1;

      // Placed by the host if they chose to, at random if they did not.
      if (room.settings.enableDailyDouble) {
        room.gameState.dailyDoubles = this.resolveDailyDoubles(
          dailyDoubles, questions.length, questions[0]?.length || 5, 1
        );
      } else {
        room.gameState.dailyDoubles = [];
      }

      // Daily Double state
      room.gameState.isDailyDouble = false;
      room.gameState.dailyDoubleWager = 0;

      // Suggestion state
      room.gameState.suggestions = {};
    }
  }

  /** Lend a room a community board, or take it back (null). Returns what the
      lobby is shown of it; the clues stay here until the game is dealt. */
  setRoomBoard(roomCode, found) {
    const room = this.rooms.get(roomCode);
    if (!room) return null;
    room.board = found ? { ...found, summary: boardSummary(found) } : null;
    return room.board?.summary ?? null;
  }

  placeDailyDoubles(categoryCount, round, rowCount) {
    return placeDailyDoubles(categoryCount, round, rowCount);
  }

  selectQuestion(socket, roomCode, categoryIndex, pointIndex) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState) return null;

    const playerId = socket.sessionId;
    // Allow selection if they are the current picker
    if (room.gameState.currentPickerId !== playerId) {
      return null; // Not their turn
    }

    // One clue at a time. The picker keeps currentPickerId for the whole clue,
    // so without this they could open another on top of a live one, wiping
    // the buzz of whoever was answering, or walk away from a Daily Double.
    if (room.gameState.currentQuestion) return null;

    const question = room.gameState.questions[categoryIndex]?.[pointIndex];
    if (!question || question.revealed) return null;

    question.revealed = true;
    room.gameState.currentQuestion = { ...question, categoryIndex, pointIndex };
    this.resetBuzzState(room.gameState);

    // Check if this is a Daily Double
    const isDailyDouble = room.gameState.dailyDoubles?.some(
      dd => dd.categoryIndex === categoryIndex && dd.pointIndex === pointIndex
    );

    if (isDailyDouble) {
      room.gameState.phase = 'dailyDouble';
      room.gameState.isDailyDouble = true;
    } else {
      room.gameState.phase = 'questionActive';
      room.gameState.isDailyDouble = false;
    }

    return {
      categoryIndex,
      pointIndex,
      question: {
        ...question,
        revealed: undefined,
      },
      isDailyDouble,
      pickerId: playerId,
    };
  }

  startBuzzWindow(roomCode) {
    const room = this.rooms.get(roomCode);
    if (room && room.gameState) {
      room.gameState.buzzes = {};
      room.gameState.buzzWindowOpen = true;
      room.gameState.buzzReceived = false;
      // Preserve playersWhoBuzzed across re-buzz windows so wrong-answer
      // players can't buzz again. Only initialize if not already set.
      room.gameState.playersWhoBuzzed = room.gameState.playersWhoBuzzed || new Set();
      room.gameState.skippedPlayers = new Set();
      /* The manager's own clock, not the wall clock. Reaction times are the
         one place game logic read Date.now() directly, which made who won a
         buzz depend on real milliseconds even when every timer around it was
         under test control. */
      room.gameState.buzzWindowStartTime = this.now();
    }
  }

  clearBuzzTimeout(roomCode) {
    const room = this.rooms.get(roomCode);
    if (room?.buzzTimeout) {
      clearTimeout(room.buzzTimeout);
      room.buzzTimeout = null;
    }
  }

  clearAnswerTimeout(roomCode) {
    const room = this.rooms.get(roomCode);
    if (room?.answerTimeout) {
      clearTimeout(room.answerTimeout);
      room.answerTimeout = null;
    }
  }

  startAnswerWindow(roomCode) {
    const room = this.rooms.get(roomCode);
    if (room && room.gameState) {
      room.gameState.answerWindowStartTime = this.now();
    }
  }

  // Players who can actually act on a question: connected, not the host of a
  // hosted room, and not a late joiner still waiting to be dealt in. Anything
  // that waits on "everyone" must use this, otherwise a disconnected or
  // waiting player stalls the room forever.
  getActivePlayerIds(room) {
    if (!room) return [];
    const ids = [];
    for (const [id, player] of room.players) {
      if (!player.isConnected) continue;
      if (player.waitingToJoin) continue;
      if (room.type === 'host' && id === room.hostId) continue;
      ids.push(id);
    }
    return ids;
  }

  countActivePlayers(roomCode) {
    return this.getActivePlayerIds(this.rooms.get(roomCode)).length;
  }

  recordBuzz(roomCode, playerId, reactionTime) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState) return false;

    // Reject buzzes that arrive outside an open window, or from a player who
    // already had their shot at this clue. Rejected buzzes must NOT mark the
    // question as answered — doing so used to suppress the buzz timeout and
    // freeze the room with no winner and no timer.
    if (!room.gameState.buzzWindowOpen) return false;
    if (room.gameState.buzzedPlayerId) return false;
    if (room.gameState.playersWhoBuzzed?.has(playerId)) return false;
    // One buzz per player per window.
    if (Object.prototype.hasOwnProperty.call(room.gameState.buzzes || {}, playerId)) return false;

    // Timed server-side, so a client cannot claim a faster thumb than it had.
    const serverReactionTime = room.gameState.buzzWindowStartTime
      ? this.now() - room.gameState.buzzWindowStartTime
      : reactionTime;

    // Only the winner is marked as having had their shot, in
    // determineBuzzerWinner. Marking every buzz in the window locked out the
    // players who lost the race from a clue they never got to answer.
    room.gameState.buzzes = room.gameState.buzzes || {};
    room.gameState.buzzes[playerId] = serverReactionTime;
    // Buzzing in takes back a pass: a pass is "I'm out unless I think of it".
    room.gameState.skippedPlayers?.delete(playerId);

    // Mark that a valid buzz was received (guards against stale timeout callbacks)
    room.gameState.buzzReceived = true;
    return true;
  }

  determineBuzzerWinner(roomCode) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState) return null;

    const buzzes = room.gameState.buzzes;
    if (!buzzes || Object.keys(buzzes).length === 0) return null;

    // Find fastest reaction time (lowest ms)
    const sorted = Object.entries(buzzes).sort((a, b) => a[1] - b[1]);
    const winner = sorted[0];

    room.gameState.buzzedPlayerId = winner[0];
    room.gameState.buzzWindowOpen = false;
    room.gameState.playersWhoBuzzed = room.gameState.playersWhoBuzzed || new Set();
    room.gameState.playersWhoBuzzed.add(winner[0]);

    return {
      playerId: winner[0],
      reactionTime: winner[1],
    };
  }

  /**
   * One line in the archive's ledger: a clue this player was judged on.
   *
   * Called wherever a score moves for an answer, and nowhere else. A clue
   * nobody buzzed on is not an answer, so it is not counted against anyone.
   */
  /* The players as the room may see them. A player's account id and their
     running tally are the archive's business, not the room's: sent raw, any
     player could pull another's user id out of room:joined and read that
     account's totals by id. */
  publicPlayers(room) {
    return Array.from(room.players.values()).map((player) => {
      const shown = { ...player };
      delete shown.userId;
      delete shown.correct;
      delete shown.answered;
      return shown;
    });
  }

  tally(player, correct) {
    if (!player) return;
    player.answered = (player.answered || 0) + 1;
    if (correct) player.correct = (player.correct || 0) + 1;
  }

  handleAnswer(roomCode, playerId, correct) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState) return null;

    // Verify this player buzzed
    if (room.gameState.buzzedPlayerId !== playerId) {
      return null;
    }

    const player = room.players.get(playerId);
    if (!player) return null;

    // Points come from the board, never from the client — a client-supplied
    // value let any player award themselves an arbitrary score.
    const points = room.gameState.currentQuestion?.points || 0;

    // Capture correct answer before potentially clearing state
    const correctAnswer = room.gameState.currentQuestion?.question;

    if (correct) {
      player.score = (player.score || 0) + points;
      this.tally(player, true);
      // Correct answer - they get to pick next
      room.gameState.currentPickerId = playerId;
      room.gameState.currentQuestion = null;
      room.gameState.buzzedPlayerId = null;
      room.gameState.buzzes = {};
      room.gameState.playersWhoBuzzed = new Set();

      return {
        playerId,
        correct: true,
        newScore: player.score,
        nextPickerId: playerId,
        canBuzzAgain: false,
        correctAnswer,
      };
    } else {
      player.score = (player.score || 0) - points;
      this.tally(player, false);

      // Check if others can still buzz. Only players who can actually act count:
      // counting disconnected players (or the host of a hosted room) here left
      // the clue open forever waiting on a buzz that could never arrive.
      const activeIds = this.getActivePlayerIds(room);
      const buzzed = room.gameState.playersWhoBuzzed || new Set();
      const skipped = room.gameState.skippedPlayers || new Set();
      const canBuzzAgain = activeIds.some(
        id => !buzzed.has(id) && !skipped.has(id)
      );

      if (!canBuzzAgain) {
        // No one left to buzz - move on, keep same picker
        room.gameState.currentQuestion = null;
        room.gameState.buzzedPlayerId = null;
        room.gameState.buzzes = {};
        room.gameState.playersWhoBuzzed = new Set();
      } else {
        // Others can try
        room.gameState.buzzedPlayerId = null;
        room.gameState.buzzes = {};
      }

      return {
        playerId,
        correct: false,
        newScore: player.score,
        nextPickerId: room.gameState.currentPickerId,
        canBuzzAgain,
        correctAnswer: canBuzzAgain ? null : correctAnswer,
      };
    }
  }

  handleBuzzTimeout(roomCode) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState) return null;

    // Close buzz window - but DON'T clear currentQuestion yet
    // Keep it visible so all players can see the answer
    room.gameState.buzzedPlayerId = null;
    room.gameState.buzzes = {};
    room.gameState.buzzWindowOpen = false;
    room.gameState.playersWhoBuzzed = new Set();
    room.gameState.continuedPlayers = new Set(); // Reset for this question
    // The room now waits on everyone's Continue, and only now: a Continue is
    // an answer to a timed-out clue, and taken at any other time it closed
    // whatever clue was up.
    room.gameState.awaitingContinue = true;

    // Keep the same picker (they get to pick again since no one answered)
    return {
      nextPickerId: room.gameState.currentPickerId,
      question: room.gameState.currentQuestion, // Include question so clients can show answer
    };
  }

  // Track when a player clicks Continue after timeout
  playerContinued(roomCode, playerId) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState?.awaitingContinue) return false;

    room.gameState.continuedPlayers = room.gameState.continuedPlayers || new Set();
    room.gameState.continuedPlayers.add(playerId);

    const activeIds = this.getActivePlayerIds(room);
    if (activeIds.length === 0) {
      room.gameState.awaitingContinue = false;
      return true;
    }
    return this.everyoneContinued(roomCode);
  }

  /* Whether every player who can act has pressed Continue, closing the wait
     if so. A disconnected player will never press it, so this is asked again
     whenever somebody drops. */
  everyoneContinued(roomCode) {
    const room = this.rooms.get(roomCode);
    const gs = room?.gameState;
    if (!gs?.awaitingContinue) return false;
    const activeIds = this.getActivePlayerIds(room);
    const done = activeIds.length > 0 && activeIds.every((id) => gs.continuedPlayers?.has(id));
    if (done) gs.awaitingContinue = false;
    return done;
  }

  // Reset continue tracking (called when new question is selected)
  resetContinuedPlayers(roomCode) {
    const room = this.rooms.get(roomCode);
    if (room && room.gameState) {
      room.gameState.continuedPlayers = new Set();
    }
  }

  // Get current picker ID
  getCurrentPicker(roomCode) {
    const room = this.rooms.get(roomCode);
    return room?.gameState?.currentPickerId || null;
  }

  // Clear question after all players continued
  clearCurrentQuestion(roomCode) {
    const room = this.rooms.get(roomCode);
    if (room && room.gameState) {
      room.gameState.currentQuestion = null;
      room.gameState.awaitingContinue = false;
    }
  }

  /**
   * The player holding the buzz has left the room. Nobody is going to answer,
   * so the clue goes back to whoever has not had a go at it, or ends if that
   * is nobody. Nobody is scored: the leaver never answered. Without this the
   * clue waited on them for good.
   */
  releaseBuzz(roomCode, playerId) {
    const room = this.rooms.get(roomCode);
    const gs = room?.gameState;
    if (!gs?.currentQuestion || !playerId || gs.buzzedPlayerId !== playerId) return null;

    const correctAnswer = gs.currentQuestion.question;
    const canBuzzAgain = this.someoneCanStillBuzz(room);
    gs.buzzedPlayerId = null;
    gs.buzzes = {};

    if (!canBuzzAgain) {
      gs.currentQuestion = null;
      gs.phase = 'playing';
      this.resetBuzzState(gs);
    }
    return {
      playerId,
      correct: false,
      left: true,
      canBuzzAgain,
      nextPickerId: gs.currentPickerId,
      correctAnswer: canBuzzAgain ? null : correctAnswer,
    };
  }

  /** Whether anyone who can act has yet to buzz on, or pass on, this clue. */
  someoneCanStillBuzz(room) {
    const gs = room.gameState;
    const buzzed = gs.playersWhoBuzzed || new Set();
    const skipped = gs.skippedPlayers || new Set();
    return this.getActivePlayerIds(room).some((id) => !buzzed.has(id) && !skipped.has(id));
  }

  /**
   * A Daily Double whose player has gone. It is theirs alone, so nobody else
   * can answer it: it is put away unplayed, and nobody's score moves.
   */
  abandonDailyDouble(roomCode) {
    const room = this.rooms.get(roomCode);
    const gs = room?.gameState;
    if (!gs?.isDailyDouble || !gs.currentQuestion) return null;

    const playerId = gs.dailyDoubleOwnerId || gs.currentPickerId;
    gs.isDailyDouble = false;
    gs.dailyDoubleWager = 0;
    gs.dailyDoubleOwnerId = null;
    gs.currentQuestion = null;
    gs.phase = 'playing';
    this.resetBuzzState(gs);

    return {
      playerId,
      correct: false,
      wager: 0,
      newScore: room.players.get(playerId)?.score || 0,
      nextPickerId: gs.currentPickerId,
    };
  }

  handleDailyDoubleWager(roomCode, playerId, wager) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState) return null;

    // Verify this is the picker and the wager is still open. The confirmed
    // wager carries the clue, so a second one would be made after reading it.
    if (room.gameState.currentPickerId !== playerId) return null;
    if (!room.gameState.isDailyDouble || room.gameState.phase !== 'dailyDouble') return null;

    const clamped = this.clampDailyDoubleWager(room, playerId, wager);
    room.gameState.dailyDoubleWager = clamped;
    room.gameState.phase = 'dailyDoubleQuestion';

    return {
      playerId,
      wager: clamped,
      question: room.gameState.currentQuestion,
    };
  }

  /**
   * A Daily Double in a host-run room.
   *
   * Every other path ties a Daily Double to whoever picked the clue and scores
   * them. In a hosted room the host picks every clue and has no score, so there
   * is nobody for that rule to land on: the host names the player it belongs
   * to, and that player is the one who is scored.
   */
  hostDailyDoubleWager(roomCode, hostId, playerId, wager) {
    const room = this.rooms.get(roomCode);
    if (!this.isHostOf(room, hostId)) return null;
    if (!room.gameState?.isDailyDouble) return null;

    const player = room.players.get(playerId);
    if (!player || playerId === hostId) return null;

    const clamped = this.clampDailyDoubleWager(room, playerId, wager);
    room.gameState.dailyDoubleOwnerId = playerId;
    room.gameState.dailyDoubleWager = clamped;
    room.gameState.phase = 'dailyDoubleQuestion';

    return {
      playerId,
      playerName: player.displayName || player.name,
      wager: clamped,
      question: room.gameState.currentQuestion,
    };
  }

  /** The verdict on a Daily Double, which pays the wager rather than the clue. */
  hostDailyDoubleAnswer(roomCode, hostId, correct) {
    const room = this.rooms.get(roomCode);
    if (!this.isHostOf(room, hostId)) return null;
    if (!room.gameState?.isDailyDouble) return null;

    const playerId = room.gameState.dailyDoubleOwnerId;
    const player = playerId && room.players.get(playerId);
    if (!player) return null;

    const wager = room.gameState.dailyDoubleWager || 0;
    player.score = (player.score || 0) + (correct ? wager : -wager);
    this.tally(player, correct);

    room.gameState.isDailyDouble = false;
    room.gameState.dailyDoubleWager = 0;
    room.gameState.dailyDoubleOwnerId = null;
    room.gameState.currentQuestion = null;
    room.gameState.phase = 'playing';
    this.resetBuzzState(room.gameState);

    return {
      playerId,
      playerName: player.displayName || player.name,
      correct,
      wager,
      newScore: player.score,
      // The host picks next in a hosted room, as they do after every clue.
      nextPickerId: hostId,
    };
  }

  // Jeopardy rule: a Daily Double wager is at least $5 and at most the greater
  // of the player's score and the highest clue value on the current board.
  clampDailyDoubleWager(room, playerId, wager) {
    const player = room.players.get(playerId);
    const score = player?.score || 0;
    const maxBoardValue = (room.gameState?.currentRound || 1) === 1 ? 1000 : 2000;
    const max = Math.max(score, maxBoardValue, 5);
    const requested = Number.isFinite(Number(wager)) ? Math.floor(Number(wager)) : 5;
    return Math.min(Math.max(requested, 5), max);
  }

  handleDailyDoubleAnswer(roomCode, playerId, correct) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState) return null;

    // Verify this is the picker, on a Daily Double they have wagered on.
    // Without the second check the answer was taken at $0 with no wager, and
    // sent during an ordinary clue it ended that clue for everyone.
    if (room.gameState.currentPickerId !== playerId) return null;
    if (!room.gameState.isDailyDouble || room.gameState.phase !== 'dailyDoubleQuestion') return null;

    const player = room.players.get(playerId);
    if (!player) return null;

    const wager = room.gameState.dailyDoubleWager || 0;
    // Captured before the clue is cleared, so the room can be shown it.
    const correctAnswer = room.gameState.currentQuestion?.question;

    if (correct) {
      player.score = (player.score || 0) + wager;
    } else {
      player.score = (player.score || 0) - wager;
    }
    this.tally(player, correct);

    // Reset Daily Double state
    room.gameState.isDailyDouble = false;
    room.gameState.dailyDoubleWager = 0;
    room.gameState.currentQuestion = null;
    room.gameState.phase = 'playing';

    // Picker keeps control regardless of answer
    return {
      playerId,
      correct,
      wager,
      newScore: player.score,
      nextPickerId: playerId,
      correctAnswer,
    };
  }

  /**
   * Who opens Double Jeopardy: on the show, the player in last place. The
   * client used to choose at random and the server took its word. A tie keeps
   * the client's pick if it is one of the tied. In a hosted room the host picks
   * every clue, so their pick stands.
   */
  trailingPlayer(room, preferred) {
    if (room.type === 'host') return preferred;
    const ids = this.getActivePlayerIds(room);
    if (ids.length === 0) return preferred;
    const scoreOf = (id) => room.players.get(id)?.score || 0;
    const lowest = Math.min(...ids.map(scoreOf));
    const tied = ids.filter((id) => scoreOf(id) === lowest);
    return tied.includes(preferred) ? preferred : tied[0];
  }

  /* The break between rounds and the end of the game, recorded on the room so
     that a page reloaded during either comes back to it rather than to a
     cleared board. */
  endRound(roomCode) {
    const gs = this.rooms.get(roomCode)?.gameState;
    if (gs) gs.phase = 'roundEnd';
  }

  finishGame(roomCode) {
    const room = this.rooms.get(roomCode);
    if (!room) return;
    room.status = 'finished';
    if (room.gameState) room.gameState.phase = 'finished';
  }

  /** Returns who picks first, which may not be who the client asked for. */
  startRound2(roomCode, questions, categories, firstPickerId, dailyDoubles = null) {
    const room = this.rooms.get(roomCode);
    if (!room) return null;

    room.gameState = room.gameState || {};
    room.gameState.questions = questions;
    room.gameState.categories = categories;
    room.gameState.currentPickerId = this.trailingPlayer(room, firstPickerId);
    room.gameState.phase = 'playing';
    room.gameState.buzzes = {};
    room.gameState.buzzedPlayerId = null;
    room.gameState.currentQuestion = null;
    room.gameState.playersWhoBuzzed = new Set();
    room.gameState.currentRound = 2;

    // Two in Double Jeopardy, placed by the host if they chose to.
    if (room.settings.enableDailyDouble) {
      room.gameState.dailyDoubles = this.resolveDailyDoubles(
        dailyDoubles, questions.length, questions[0]?.length || 5, 2
      );
    } else {
      room.gameState.dailyDoubles = [];
    }

    room.gameState.isDailyDouble = false;
    room.gameState.dailyDoubleWager = 0;
    return room.gameState.currentPickerId;
  }

  /**
   * Final Jeopardy.
   *
   * A host writes their own now and hands it over when the game starts, so the
   * last round is about the game that was just played. The list below is only
   * reached when nobody wrote one: a room made before hosts could, or a mode
   * that has no author. It used to be the only path, which meant a game about
   * the Cold War ended with a question about Moby Dick.
   */
  startFinalJeopardy(roomCode, written = null) {
    const room = this.rooms.get(roomCode);
    if (!room) return null;

    const fjCategories = [
      { category: 'WORLD HISTORY', clue: 'This ancient wonder was completed around 280 BC on the island of Rhodes.', answer: 'The Colossus of Rhodes' },
      { category: 'SCIENCE', clue: 'This element, with atomic number 79, has been prized by humans for millennia.', answer: 'Gold' },
      { category: 'LITERATURE', clue: 'This 1851 novel begins with the words "Call me Ishmael."', answer: 'Moby Dick' },
      { category: 'GEOGRAPHY', clue: 'This is the only country that borders both the Atlantic and Indian Oceans.', answer: 'South Africa' },
      { category: 'MUSIC', clue: 'This composer wrote his Ninth Symphony while completely deaf.', answer: 'Beethoven' },
    ];

    /* Written by the host, in the board format: `answer` is the clue shown and
       `question` is the correct response, which is the show's convention and
       the one the whole codebase uses. */
    const usable = written
      && String(written.category ?? '').trim()
      && String(written.answer ?? '').trim()
      && String(written.question ?? '').trim();

    const randomFJ = usable
      ? {
          category: String(written.category).trim(),
          clue: String(written.answer).trim(),
          answer: String(written.question).trim(),
          // A picture or a clip, shown with the clue and held back with it.
          media: clueMedia(written),
        }
      : fjCategories[Math.floor(Math.random() * fjCategories.length)];

    room.gameState = room.gameState || {};
    room.gameState.phase = 'finalJeopardy';
    room.gameState.finalJeopardy = {
      category: randomFJ.category,
      clue: randomFJ.clue,
      answer: randomFJ.answer,
      media: randomFJ.media ?? null,
      wagers: new Map(),
      answers: new Map(),
      // What each player drew on their podium screen, beside the typed response.
      sketches: new Map(),
      eligiblePlayers: new Set(),
    };

    // Jeopardy rule: you need a positive score to play Final Jeopardy.
    // Only players who can actually answer are counted, so a disconnected
    // player never blocks the reveal.
    for (const playerId of this.getActivePlayerIds(room)) {
      const player = room.players.get(playerId);
      if ((player.score || 0) > 0) {
        room.gameState.finalJeopardy.eligiblePlayers.add(playerId);
      }
    }

    return {
      category: randomFJ.category,
      clue: randomFJ.clue,
      answer: randomFJ.answer,
      media: randomFJ.media ?? null,
      // Zero means nobody can play, and the round must be skipped rather than
      // left waiting on wagers that can never arrive.
      eligibleCount: room.gameState.finalJeopardy.eligiblePlayers.size,
    };
  }

  // Eligible players who are still here. A player who drops out after the
  // eligibility snapshot must not hold the round open for everyone else.
  getFJParticipants(room) {
    const fj = room.gameState?.finalJeopardy;
    if (!fj) return [];
    return Array.from(fj.eligiblePlayers).filter(
      id => room.players.get(id)?.isConnected
    );
  }

  submitFJWager(roomCode, playerId, wager) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState?.finalJeopardy) return false;

    const fj = room.gameState.finalJeopardy;

    // Only eligible players can wager
    if (!fj.eligiblePlayers.has(playerId)) return false;

    // A wager is locked in before the clue is seen, as on the show. Taking a
    // second one let a player raise it once they had read the clue.
    if (fj.clueShown || fj.wagers.has(playerId)) return false;

    // Jeopardy rule: you can wager anything from $0 up to your own score.
    const score = room.players.get(playerId)?.score || 0;
    const requested = Number.isFinite(Number(wager)) ? Math.floor(Number(wager)) : 0;
    fj.wagers.set(playerId, Math.min(Math.max(requested, 0), Math.max(score, 0)));

    // Check if everyone still playing has wagered; if so, the clue goes up
    const participants = this.getFJParticipants(room);
    const allIn = participants.length > 0 && participants.every(id => fj.wagers.has(id));
    if (allIn) fj.clueShown = true;
    return allIn;
  }

  submitFJAnswer(roomCode, playerId, answer, sketch = null) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState?.finalJeopardy) return false;

    const fj = room.gameState.finalJeopardy;

    // Only eligible players can answer, and only to a clue they have been shown
    if (!fj.eligiblePlayers.has(playerId)) return false;
    if (!fj.clueShown) return false;

    fj.answers.set(playerId, answer);
    const drawn = finalSketch(sketch);
    if (drawn) fj.sketches.set(playerId, drawn);

    // Check if everyone still playing has answered
    const participants = this.getFJParticipants(room);
    return participants.length > 0 && participants.every(id => fj.answers.has(id));
  }

  /**
   * Whether Final Jeopardy can move on now: 'clue' when everyone still here
   * has wagered (the clue is marked shown), 'reveal' when everyone still here
   * has answered, null while it is still waiting. Asked when a player drops,
   * since the wager or answer they owed is never coming.
   */
  finalJeopardyNext(roomCode) {
    const room = this.rooms.get(roomCode);
    const fj = room?.gameState?.finalJeopardy;
    if (!fj || fj.results || room.gameState.phase !== 'finalJeopardy') return null;

    const participants = this.getFJParticipants(room);
    if (participants.length === 0) return null;
    if (!fj.clueShown) {
      if (!participants.every((id) => fj.wagers.has(id))) return null;
      fj.clueShown = true;
      return 'clue';
    }
    return participants.every((id) => fj.answers.has(id)) ? 'reveal' : null;
  }

  /* `accepted`: the players whose answer the answer judge
     (services/answerJudge.js) ruled right though the letters did not. */
  getFJResults(roomCode, accepted = new Set()) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState?.finalJeopardy) return [];

    const fj = room.gameState.finalJeopardy;

    // Scoring mutates player totals, so only ever run it once per game.
    if (fj.results) return fj.results;

    const results = [];

    for (const playerId of fj.eligiblePlayers) {
      const player = room.players.get(playerId);
      if (!player) continue;

      const wager = fj.wagers.get(playerId) || 0;
      const answer = fj.answers.get(playerId) || '';

      // Graded the same way as every other answer, so a typo or the question
      // form ("What is ...?") does not cost someone the game.
      const correct = this.fuzzyMatchAnswer(answer, fj.answer).isCorrect || accepted.has(playerId);

      // Calculate final score
      const previousScore = player.score || 0;
      const finalScore = correct ? previousScore + wager : previousScore - wager;

      // Update player score
      player.score = finalScore;
      this.tally(player, correct);

      results.push({
        playerId,
        playerName: player.displayName || player.name,
        wager,
        answer,
        // Shown on their podium at the reveal; never graded.
        sketch: fj.sketches?.get(playerId) ?? null,
        correct,
        finalScore,
      });
    }

    // Sort by final score (highest first)
    results.sort((a, b) => b.finalScore - a.finalScore);

    fj.results = results;
    return results;
  }

  // Legacy Game Logic (keep for backward compatibility)
  startGame(roomCode) {
    const room = this.rooms.get(roomCode);
    if (!room || room.status !== 'waiting') return null;

    room.status = 'in_progress';
    room.gameState = {
      round: 1,
      phase: 'playing',
      currentTurnPlayerId: this.getRandomPlayer(room),
      categories: [],
      questions: [],
      buzzerActive: false,
      buzzedPlayerId: null,
      currentQuestion: null,
    };

    return {
      status: room.status,
      gameState: room.gameState,
      players: this.publicPlayers(room),
    };
  }

  playerBuzz(socket, roomCode) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState || !room.gameState.buzzerActive) {
      return { success: false };
    }

    const playerId = socket.sessionId;
    if (room.gameState.buzzedPlayerId) {
      return { success: false }; // Someone already buzzed
    }

    room.gameState.buzzedPlayerId = playerId;
    room.gameState.buzzerActive = false;

    return {
      success: true,
      playerId,
    };
  }

  submitAnswer(socket, roomCode, answer) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState) return null;

    const playerId = socket.sessionId;
    if (room.gameState.buzzedPlayerId !== playerId) {
      return null; // They didn't buzz
    }

    const question = room.gameState.currentQuestion;
    // Simple answer validation (in production, use AI validation)
    const isCorrect = this.validateAnswer(answer, question.question);

    const player = room.players.get(playerId);
    if (isCorrect) {
      player.score += question.points;
      room.gameState.currentTurnPlayerId = playerId;
    } else {
      player.score -= question.points;
    }
    this.tally(player, isCorrect);

    room.gameState.currentQuestion = null;
    room.gameState.buzzedPlayerId = null;
    room.gameState.phase = 'playing';

    return {
      playerId,
      isCorrect,
      correctAnswer: question.question,
      newScore: player.score,
      nextTurnPlayerId: room.gameState.currentTurnPlayerId,
    };
  }

  validateAnswer(playerAnswer, correctAnswer) {
    return this.fuzzyMatchAnswer(playerAnswer, correctAnswer).isCorrect;
  }

  // Matchmaking
  joinMatchmakingQueue(socket, displayName, signature = null, preset = 'standard') {
    // Remove if already in queue
    this.leaveMatchmakingQueue(socket);

    const queuedAt = this.now();
    this.matchmakingQueue.push({
      socket,
      displayName,
      signature,
      preset: QUICKPLAY_PRESETS[preset] ? preset : 'standard',
      queuedAt,
      /* This player's own moment, somewhere in the window. Drawn on the way
         in rather than checked against a constant, so two people waiting
         together are not both filled on the same tick. */
      fillAt: queuedAt + this.botFillAfterMs + Math.round(this.random() * this.botFillJitterMs),
    });
  }

  leaveMatchmakingQueue(socket) {
    this.matchmakingQueue = this.matchmakingQueue.filter(
      p => p.socket.id !== socket.id
    );
  }

  /** The thresholds a waiting client shows, so its copy and the server agree. */
  matchmakingTimings() {
    return {
      pairAfterMs: this.pairAfterMs,
      giveUpAfterMs: this.giveUpAfterMs,
      fillAfterMs: this.botFillAfterMs,
      fillJitterMs: this.botFillJitterMs,
      fillWithBots: this.fillWithBots,
    };
  }

  /* Three if three are here. Otherwise, once the longest wait has passed the
     fill threshold, whoever is waiting is seated with house players making up
     the three. With the house players turned off the older rules apply: two
     once the longest wait has passed the pairing threshold, and nobody once
     the one person left has waited alone past the give-up threshold: they
     leave the queue, so the next tick does not name them again. Returns what
     happened rather than telling anyone; the socket layer does the talking,
     the way it does for every other event here. */
  tryCreateMatch() {
    const queue = this.matchmakingQueue;
    const result = { match: null, noMatchFor: null };
    if (queue.length === 0) return result;

    if (queue.length >= 3) {
      result.match = this.buildMatch(queue.splice(0, 3));
      return result;
    }

    const waited = this.now() - queue[0].queuedAt;

    if (this.fillWithBots) {
      /* The longest waiter's own moment, not a shared threshold. */
      if (this.now() >= queue[0].fillAt) {
        const people = queue.splice(0, queue.length);
        const bots = seatBots(3 - people.length, {
          taken: people.map((p) => p.displayName),
          random: this.random,
        });
        result.match = this.buildMatch([...people, ...bots]);
      }
      return result;
    }

    if (queue.length === 2) {
      if (waited >= this.pairAfterMs) result.match = this.buildMatch(queue.splice(0, 2));
      return result;
    }

    if (waited >= this.giveUpAfterMs) {
      result.noMatchFor = queue.shift().socket;
    }
    return result;
  }

  buildMatch(matchedPlayers) {
    // Create room. The rules are the longest waiter's preset: they are the
    // person everyone else was seated with. House players carry no preset.
    const preset = matchedPlayers.find((p) => !p.isBot)?.preset;
    const roomCode = this.generateRoomCode();
    const room = {
      id: uuidv4(),
      code: roomCode,
      type: 'quickplay',
      hostId: null,
      status: 'waiting',
      players: new Map(),
      settings: {
        maxPlayers: 3,
        ...(QUICKPLAY_PRESETS[preset] || QUICKPLAY_PRESETS.standard),
      },
      gameState: null,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    };

    // Add players to room
    matchedPlayers.forEach(({ socket, displayName, signature, isBot }) => {
      const playerId = socket.sessionId;
      room.players.set(playerId, {
        id: playerId,
        socketId: socket.id,
        displayName,
        signature,
        score: 0,
        isReady: false,
        isConnected: true,
        isHost: false,
        isBot: Boolean(isBot),
        userId: socket.userId || null,
        correct: 0,
        answered: 0,
      });
      this.playerRooms.set(socket.id, roomCode);
      this.sessionRooms.set(socket.sessionId, roomCode);
    });

    this.rooms.set(roomCode, room);

    return {
      roomCode,
      settings: room.settings,
      players: matchedPlayers.map(p => ({
        // The session id is how the server keys players everywhere else, so it
        // has to travel with the match. Clients that keyed off socketId never
        // matched a score update or a turn.
        id: p.socket.sessionId,
        socketId: p.socket.id,
        displayName: p.displayName,
        signature: p.signature,
        isBot: Boolean(p.isBot),
      })),
      /* The seats as the matchmaker held them, house players' temperaments
         included. For the quickplay director; never sent to a client. */
      seats: matchedPlayers,
    };
  }

  // Disconnection
  /* Returns true when the player was marked away, so the room can be told. */
  handleDisconnect(socket) {
    // Remove from matchmaking queue
    this.leaveMatchmakingQueue(socket);

    // Handle room disconnection - mark as disconnected but keep in room for reconnection
    let away = false;
    const roomCode = this.sessionRooms.get(socket.sessionId);
    if (roomCode) {
      const room = this.rooms.get(roomCode);
      if (room) {
        const playerId = socket.sessionId;
        const player = room.players.get(playerId);
        /* Only the socket the player is sitting on now. A phone that comes
           back on a new connection before the server has given up on the old
           one is already reconnected when the old one finally times out, and
           marking them away then showed a player who was right there as gone. */
        if (player && player.socketId === socket.id) {
          player.isConnected = false;
          away = true;
          // Keep sessionRooms mapping so player can reconnect
          // Only remove playerRooms (socket.id mapping)
        }
      }
      this.playerRooms.delete(socket.id);
    }
    return away;
  }

  // Reconnect a player to their room
  reconnectPlayer(socket, roomCode) {
    const sessionId = socket.sessionId;
    const room = this.rooms.get(roomCode);

    if (!room) {
      return { success: false, error: 'Room not found' };
    }

    const player = room.players.get(sessionId);
    if (!player) {
      return { success: false, error: 'Player not found in room' };
    }

    // Restore player connection
    player.isConnected = true;
    player.socketId = socket.id;
    // Someone who signed in between dropping and coming back gets their
    // account attached; someone already attached keeps it.
    if (socket.userId && !player.userId) player.userId = socket.userId;

    // Update mappings
    this.playerRooms.set(socket.id, roomCode);
    this.sessionRooms.set(sessionId, roomCode);

    return {
      success: true,
      roomCode,
      type: room.type,  // Include room type for host mode detection
      players: this.publicPlayers(room),
      settings: room.settings,
      gameState: this.publicGameState(room, sessionId),
      status: room.status,
      isHost: player.isHost,
      displayName: player.displayName,
      board: room.board?.summary ?? null,
      /* The rounds the host wrote and has not played yet. Only the host's
         page held them, so a host who reloaded lost Double Jeopardy, their
         Final Jeopardy and their Daily Double placements. */
      ...(this.isHostOf(room, sessionId) && room.hostPlan ? { hostPlan: room.hostPlan } : {}),
    };
  }

  /**
   * Whether this session runs a hosted room. Every room records its creator as
   * hostId, so hostId alone also matched the creator of an ordinary game, who
   * then got the host's judging and scoring powers over the people they were
   * playing against. Kicking is the one host power an ordinary room keeps.
   */
  isHostOf(room, sessionId) {
    return room?.type === 'host' && room.hostId === sessionId;
  }

  /* Rooms whose players are judged by somebody else, the host or the server,
     and so are never sent a response before the clue is over. In a hosted
     room the host judges; in quickplay the players type and the server
     grades, because the players are strangers and their word on whether
     they were right is not worth taking. */
  answersAreTyped(room) {
    return room?.type === 'host' || room?.type === 'quickplay' || room?.type === 'multiplayer';
  }

  /** A room whose players type their response and the server grades it. */
  gradesTyped(room) {
    return room?.type === 'quickplay' || room?.type === 'multiplayer';
  }

  /**
   * A quickplay response, graded. 'close' is handed back once per player per
   * clue, to ask for the spelling again without saying what the answer is;
   * a second close is wrong.
   */
  gradeResponse(roomCode, playerId, text) {
    const gs = this.rooms.get(roomCode)?.gameState;
    if (!gs?.currentQuestion) return null;
    const { verdict } = this.fuzzyMatchAnswer(text, gs.currentQuestion.question);
    gs.retried = gs.retried || new Set();
    if (verdict === 'close' && !gs.retried.has(playerId)) {
      gs.retried.add(playerId);
      return 'close';
    }
    return verdict === 'correct' ? 'correct' : 'wrong';
  }

  /**
   * The game state as one viewer may see it. room.gameState also holds what
   * the room has not been shown yet: where the Daily Doubles are, and the Final
   * Jeopardy clue and response. Handing it over whole on a reconnect or a late
   * join let anyone read those. In a hosted room the players also get the board
   * without its responses. The host of a hosted room wrote the board, so they
   * get it all.
   */
  publicGameState(room, viewerId) {
    const gs = room.gameState;
    if (!gs || (room.type === 'host' && viewerId === room.hostId)) return gs;

    const { dailyDoubles: _dailyDoubles, finalJeopardy: fj, ...shown } = gs;
    if (this.answersAreTyped(room)) {
      shown.questions = playerBoard(gs.questions);
      shown.currentQuestion = playerClue(gs.currentQuestion);
    }
    if (fj) {
      shown.finalJeopardy = {
        category: fj.category,
        ...(fj.clueShown ? { clue: fj.clue, media: fj.media ?? null } : {}),
        ...(fj.results ? { answer: fj.answer, results: fj.results } : {}),
      };
    }
    /* Who has passed on the clue and who has had their shot at it, for a page
       coming back mid-clue to draw the room's pass row. The sets themselves do
       not survive being sent. */
    shown.passedIds = [...(gs.skippedPlayers ?? [])];
    shown.answeredIds = [...(gs.playersWhoBuzzed ?? [])];
    shown.you = this.viewerState(room, viewerId);
    return shown;
  }

  /* Where this one player stands in whatever the room is waiting on. The
     sets that hold it do not survive being sent, so a page reloaded during a
     wager, a Continue or a buzz came back with no controls, or with the
     wrong ones. */
  viewerState(room, viewerId) {
    const gs = room.gameState;
    const fj = gs.finalJeopardy;
    return {
      buzzed: Boolean(gs.playersWhoBuzzed?.has(viewerId)),
      skipped: Boolean(gs.skippedPlayers?.has(viewerId)),
      continued: Boolean(gs.continuedPlayers?.has(viewerId)),
      submitted: Boolean(gs.typedAnswers?.has(viewerId) || gs.mcSelections?.has(viewerId)),
      // A late joiner sits the current clue out.
      waiting: Boolean(room.players.get(viewerId)?.waitingToJoin),
      ...(fj ? {
        fj: {
          eligible: fj.eligiblePlayers.has(viewerId),
          wager: fj.wagers.has(viewerId) ? fj.wagers.get(viewerId) : null,
          answered: fj.answers.has(viewerId),
        },
      } : {}),
    };
  }

  // Utilities
  generateRoomCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code;
    do {
      code = '';
      for (let i = 0; i < 6; i++) {
        code += chars.charAt(Math.floor(Math.random() * chars.length));
      }
    } while (this.rooms.has(code));
    return code;
  }

  getRandomPlayer(room) {
    const players = Array.from(room.players.keys());
    return players[Math.floor(Math.random() * players.length)];
  }

  cleanupStaleRooms() {
    const now = Date.now();
    const maxAge = 24 * 60 * 60 * 1000; // 24 hours
    const emptyRoomGrace = 30 * 60 * 1000; // 30 minutes with nobody connected

    for (const [code, room] of this.rooms) {
      // House players are always "connected"; only a person keeps a room alive.
      const anyoneConnected = Array.from(room.players.values()).some(p => p.isConnected && !p.isBot);

      if (anyoneConnected) {
        room.lastActiveAt = now;
        continue;
      }

      // An abandoned in-progress game used to live forever, holding its
      // players, questions and pending timers in memory.
      const idleSince = room.lastActiveAt || room.createdAt;
      const expired = now - room.createdAt > maxAge || now - idleSince > emptyRoomGrace;
      if (expired) this.destroyRoom(code);
    }
  }

  destroyRoom(roomCode) {
    const room = this.rooms.get(roomCode);
    if (!room) return;

    if (room.buzzTimeout) clearTimeout(room.buzzTimeout);
    if (room.answerTimeout) clearTimeout(room.answerTimeout);
    if (room.autoOpenTimer) clearTimeout(room.autoOpenTimer);

    for (const [playerId, player] of room.players) {
      if (this.sessionRooms.get(playerId) === roomCode) {
        this.sessionRooms.delete(playerId);
      }
      if (player.socketId) this.playerRooms.delete(player.socketId);
    }

    this.rooms.delete(roomCode);
  }

  // =====================
  // HOST MODE METHODS
  // =====================

  // Set custom questions from host
  setHostQuestions(roomCode, questions, categories, hostId, dailyDoubles = null, plan = null) {
    const room = this.rooms.get(roomCode);
    if (!this.isHostOf(room, hostId)) return null;

    /* The rest of what the host wrote, kept with the room for the host alone
       (see reconnectPlayer). Never part of gameState, which players are sent. */
    room.hostPlan = {
      round2: plan?.round2 ?? null,
      finalJeopardy: plan?.finalJeopardy ?? null,
      dailyDoubles: dailyDoubles ?? null,
    };

    room.gameState = room.gameState || {};
    room.gameState.questions = questions;
    room.gameState.categories = categories;
    room.gameState.customQuestions = true;

    /* A host who marked their own Daily Doubles. setQuestions places them for
       every other path; this one hands the board over separately, so it has to
       place them too or a hosted game would quietly get random ones. */
    if (room.settings.enableDailyDouble) {
      room.gameState.dailyDoubles = this.resolveDailyDoubles(
        dailyDoubles, questions.length, questions[0]?.length || 5, 1
      );
    } else {
      /* Emptied rather than left alone, the way the other two paths do it. A
         host who turned Daily Doubles off after a board was already handed
         over would otherwise keep the placements from the first one. */
      room.gameState.dailyDoubles = [];
    }

    // Initialize host mode tracking
    room.gameState.suggestions = {};
    room.gameState.typedAnswers = new Map();
    room.gameState.mcSelections = new Map();
    room.gameState.autoGradeResults = new Map();
    room.gameState.answerWindowOpen = false;

    return { success: true };
  }

  // Everything that must not survive from one clue to the next. recordBuzz
  // refuses a buzz while buzzedPlayerId is set, so leaving it behind used to
  // kill the buzzer for the rest of the game.
  resetBuzzState(gameState) {
    gameState.buzzedPlayerId = null;
    gameState.buzzes = {};
    gameState.buzzWindowOpen = false;
    gameState.buzzReceived = false;
    gameState.playersWhoBuzzed = new Set();
    gameState.skippedPlayers = new Set();
    gameState.continuedPlayers = new Set();
    gameState.awaitingContinue = false;
    gameState.retried = new Set();
  }

  // Host-mode answer tracking is created when a clue is dealt, but clients can
  // emit an answer at any moment. Touching these maps before they exist threw a
  // TypeError inside the socket handler, which took the whole server down.
  ensureAnswerState(room) {
    const gs = room.gameState;
    if (!gs) return null;

    gs.typedAnswers = gs.typedAnswers || new Map();
    gs.mcSelections = gs.mcSelections || new Map();
    gs.autoGradeResults = gs.autoGradeResults || new Map();
    gs.judgedPlayers = gs.judgedPlayers || new Set();
    return gs;
  }

  // Multiple-choice options are authored with the correct answer first, so they
  // must be shuffled before players ever see them — otherwise the answer is
  // always "A". The shuffled index is kept server-side for scoring.
  prepareMultipleChoice(room, question) {
    if (!Array.isArray(question?.options) || question.options.length === 0) {
      room.gameState.mcCorrectIndex = null;
      return question;
    }

    const options = question.options.slice(0, 4);
    const correct = options[0];
    for (let i = options.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [options[i], options[j]] = [options[j], options[i]];
    }

    room.gameState.mcCorrectIndex = options.indexOf(correct);
    return { ...question, options };
  }

  // Host-only question selection
  selectQuestionHostMode(socket, roomCode, categoryIndex, pointIndex) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState) return null;

    const playerId = socket.sessionId;

    // Only host can select in host mode
    if (room.type === 'host' && playerId !== room.hostId) {
      return null;
    }

    const question = room.gameState.questions[categoryIndex]?.[pointIndex];
    if (!question || question.revealed) return null;

    question.revealed = true;
    const served = this.prepareMultipleChoice(room, question);
    room.gameState.currentQuestion = { ...served, categoryIndex, pointIndex };

    // Clear previous answer tracking
    room.gameState.typedAnswers = new Map();
    room.gameState.mcSelections = new Map();
    room.gameState.autoGradeResults = new Map();
    room.gameState.judgedPlayers = new Set();
    room.gameState.allAnswersIn = false;
    this.resetBuzzState(room.gameState);

    // Check if this is a Daily Double
    const isDailyDouble = room.gameState.dailyDoubles?.some(
      dd => dd.categoryIndex === categoryIndex && dd.pointIndex === pointIndex
    );

    if (isDailyDouble) {
      room.gameState.phase = 'dailyDouble';
      room.gameState.isDailyDouble = true;
    } else {
      room.gameState.phase = 'questionActive';
      room.gameState.isDailyDouble = false;
    }

    return {
      categoryIndex,
      pointIndex,
      question: {
        ...served,
        revealed: undefined,
      },
      isDailyDouble,
      pickerId: playerId,
    };
  }

  // Record typed answer from player
  submitTypedAnswer(roomCode, playerId, answer) {
    const room = this.rooms.get(roomCode);
    if (!this.ensureAnswerState(room)) return null;

    // Prevent duplicate submissions
    if (room.gameState.typedAnswers.has(playerId)) {
      return { success: false, error: 'Already submitted' };
    }

    room.gameState.typedAnswers.set(playerId, {
      answer,
      submittedAt: Date.now(),
    });

    // Wait only on players who can actually answer this clue — a disconnected
    // player or a late joiner still queued would otherwise never submit.
    const expected = this.countActivePlayers(roomCode);
    const allAnswered = room.gameState.typedAnswers.size >= expected;

    return { success: true, allAnswered };
  }

  // Record MC selection from player
  submitMCSelection(roomCode, playerId, optionIndex) {
    const room = this.rooms.get(roomCode);
    if (!this.ensureAnswerState(room)) return null;

    if (room.gameState.mcSelections.has(playerId)) {
      return { success: false, error: 'Already selected' };
    }

    room.gameState.mcSelections.set(playerId, optionIndex);

    // Same eligibility rule as typed answers: only players who can act count.
    const expected = this.countActivePlayers(roomCode);
    const allSelected = room.gameState.mcSelections.size >= expected;

    return { success: true, allSelected };
  }

  // Auto-score MC answers
  scoreMCAnswers(roomCode) {
    const room = this.rooms.get(roomCode);
    if (!room?.gameState) return [];

    const question = room.gameState.currentQuestion;
    const correctIndex = room.gameState.mcCorrectIndex ?? 0;
    const points = question?.points || 0;
    const results = [];

    for (const [playerId, selectedIndex] of room.gameState.mcSelections) {
      const correct = selectedIndex === correctIndex;
      const player = room.players.get(playerId);

      if (player) {
        player.score = (player.score || 0) + (correct ? points : 0);
        this.tally(player, correct);
        results.push({
          playerId,
          playerName: player.displayName || player.name,
          selectedIndex,
          correct,
          points: correct ? points : 0,
          newScore: player.score,
        });
      }
    }

    // The clue is done; clear it so a reconnect lands back on the board.
    room.gameState.currentQuestion = null;
    room.gameState.phase = 'playing';

    return { results, correctIndex, nextPickerId: room.hostId };
  }

  /* Auto-grade typed answers. `accepted`: the players whose answer the answer
     judge ruled right though the letters did not. */
  autoGradeAnswers(roomCode, accepted = new Set()) {
    const room = this.rooms.get(roomCode);
    if (!this.ensureAnswerState(room)) return [];

    const question = room.gameState.currentQuestion;
    const correctAnswer = question?.question || '';
    const results = [];

    for (const [playerId, { answer }] of room.gameState.typedAnswers) {
      const byLetters = this.fuzzyMatchAnswer(answer, correctAnswer);
      const gradeResult = !byLetters.isCorrect && accepted.has(playerId)
        ? { verdict: 'correct', isCorrect: true, confidence: 0.8, reason: 'Accepted by the judge' }
        : byLetters;
      room.gameState.autoGradeResults.set(playerId, gradeResult);

      const player = room.players.get(playerId);
      results.push({
        playerId,
        playerName: player?.displayName || player?.name || 'Unknown',
        answer,
        ...gradeResult,
      });
    }

    return results;
  }

  /* Graded by the shared matcher (server/shared/answerMatch.js), which the
     daily pages use too, so a response is right or wrong the same way
     everywhere. */
  fuzzyMatchAnswer(playerAnswer, correctAnswer) {
    return gradeAnswer(playerAnswer, correctAnswer);
  }

  // Host judges an answer
  hostJudgeAnswer(roomCode, hostId, playerId, correct) {
    const room = this.rooms.get(roomCode);
    if (!this.isHostOf(room, hostId)) return null;
    if (!this.ensureAnswerState(room)) return null;

    const player = room.players.get(playerId);
    if (!player) return null;

    // One payout per player per clue — a double-clicked judge button used to
    // award the points twice.
    const judged = room.gameState.judgedPlayers;
    if (judged.has(playerId)) return null;
    judged.add(playerId);

    // Value comes from the board, not the client (see handleAnswer).
    const points = room.gameState.currentQuestion?.points || 0;
    const pointsToApply = correct ? points : -points;
    player.score = (player.score || 0) + pointsToApply;
    /* Hosted rooms judge every answer through here, verbal, typed or
       multiple choice, and this path moved the score without counting the
       answer. Every hosted game was archived as 0 of 0. */
    this.tally(player, correct);

    /* In typed and multiple-choice modes the host works through every
       submission, and clearing the clue after the first judgement dropped its
       point value to zero for everyone judged afterwards. */
    const answerMode = room.settings?.answerMode || 'verbal';
    const windowed = answerMode !== 'verbal';

    /* Verbal, and they were wrong: the clue is not over. Whoever has not had a
       shot at it yet gets one, the way the show works. Only players who can
       actually act count, so a disconnected player cannot leave the clue open
       forever waiting on a buzz that will never arrive. */
    let canBuzzAgain = false;
    if (!windowed && !correct) {
      const activeIds = this.getActivePlayerIds(room);
      const buzzed = room.gameState.playersWhoBuzzed || new Set();
      const skipped = room.gameState.skippedPlayers || new Set();
      canBuzzAgain = activeIds.some((id) => !buzzed.has(id) && !skipped.has(id));
    }

    const submitted = windowed
      ? new Set([
          ...room.gameState.typedAnswers.keys(),
          ...room.gameState.mcSelections.keys(),
        ])
      : null;
    const questionClosed = canBuzzAgain
      ? false
      : (submitted === null || Array.from(submitted).every(id => judged.has(id)));

    if (questionClosed) {
      room.gameState.currentQuestion = null;
      room.gameState.phase = 'playing';
      this.resetBuzzState(room.gameState);
    } else if (canBuzzAgain) {
      /* The window reopens for the others. playersWhoBuzzed deliberately
         survives, so the person who just got it wrong cannot buzz again, and
         a fresh judgement is allowed for whoever comes next. */
      room.gameState.buzzedPlayerId = null;
      room.gameState.buzzes = {};
      room.gameState.buzzWindowOpen = true;
      room.gameState.buzzReceived = false;
      room.gameState.buzzWindowStartTime = Date.now();
    }

    return {
      playerId,
      playerName: player.displayName || player.name,
      correct,
      points: pointsToApply,
      newScore: player.score,
      questionClosed,
      canBuzzAgain,
      // Host always picks next in host mode
      nextPickerId: hostId,
    };
  }

  // Host overrides player score
  overridePlayerScore(roomCode, hostId, playerId, newScore, reason) {
    const room = this.rooms.get(roomCode);
    if (!this.isHostOf(room, hostId)) return null;

    const player = room.players.get(playerId);
    if (!player) return null;

    const oldScore = player.score || 0;
    player.score = newScore;

    // Log override
    room.gameState = room.gameState || {};
    room.gameState.scoreOverrides = room.gameState.scoreOverrides || [];
    room.gameState.scoreOverrides.push({
      playerId,
      oldScore,
      newScore,
      reason,
      timestamp: Date.now(),
    });

    return { playerId, oldScore, newScore, reason };
  }

  // Host skips current question
  skipQuestion(roomCode, hostId) {
    const room = this.rooms.get(roomCode);
    if (!this.isHostOf(room, hostId)) return null;
    if (!this.ensureAnswerState(room)) return null;

    // Clear current question state
    room.gameState.currentQuestion = null;
    room.gameState.typedAnswers = new Map();
    room.gameState.mcSelections = new Map();
    room.gameState.autoGradeResults = new Map();
    room.gameState.judgedPlayers = new Set();
    room.gameState.phase = 'playing';
    room.gameState.isDailyDouble = false;
    this.resetBuzzState(room.gameState);

    return { success: true };
  }

  // Host kicks a player
  kickPlayer(roomCode, hostId, playerId) {
    const room = this.rooms.get(roomCode);
    if (!room || room.hostId !== hostId) return null;
    if (playerId === hostId) return null; // Can't kick self

    const player = room.players.get(playerId);
    if (!player) return null;

    const socketId = player.socketId;
    room.players.delete(playerId);
    this.sessionRooms.delete(playerId);
    if (socketId) {
      this.playerRooms.delete(socketId);
    }

    const nextPickerId = this.reassignPickerIfNeeded(room, playerId);

    return { playerId, socketId, nextPickerId };
  }

  // Get all typed answers for host view
  getTypedAnswers(roomCode) {
    const room = this.rooms.get(roomCode);
    if (!this.ensureAnswerState(room)) return [];

    const results = [];
    for (const [playerId, data] of room.gameState.typedAnswers) {
      const player = room.players.get(playerId);
      results.push({
        playerId,
        playerName: player?.displayName || player?.name || 'Unknown',
        answer: data.answer,
        submittedAt: data.submittedAt,
        autoGradeResult: room.gameState.autoGradeResults.get(playerId),
      });
    }

    return results;
  }

  // Open answer window for host mode
  openHostAnswerWindow(roomCode) {
    const room = this.rooms.get(roomCode);
    if (!this.ensureAnswerState(room)) return;

    room.gameState.answerWindowOpen = true;
    room.gameState.answerWindowStartTime = Date.now();
    room.gameState.typedAnswers = new Map();
    room.gameState.mcSelections = new Map();
    room.gameState.allAnswersIn = false;
  }

  // Close answer window
  closeHostAnswerWindow(roomCode) {
    const room = this.rooms.get(roomCode);
    if (room && room.gameState) {
      room.gameState.answerWindowOpen = false;
    }
  }

  // Handle question suggestion from non-picker
  handleSuggestion(roomCode, playerId, categoryIndex, pointIndex) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState) return null;

    // Don't allow current picker to suggest
    if (room.gameState.currentPickerId === playerId) return null;

    // Don't allow suggesting revealed questions, or any before the board exists
    const question = room.gameState.questions?.[categoryIndex]?.[pointIndex];
    if (!question || question.revealed) return null;

    // A hosted board arrives through setHostQuestions, which has no suggestions yet
    room.gameState.suggestions = room.gameState.suggestions || {};

    // Toggle off if same suggestion
    const existing = room.gameState.suggestions[playerId];
    if (existing && existing.categoryIndex === categoryIndex && existing.pointIndex === pointIndex) {
      delete room.gameState.suggestions[playerId];
    } else {
      // Set or replace suggestion (one per player)
      room.gameState.suggestions[playerId] = { categoryIndex, pointIndex };
    }

    return { ...room.gameState.suggestions };
  }

  clearSuggestions(roomCode) {
    const room = this.rooms.get(roomCode);
    if (room && room.gameState) {
      room.gameState.suggestions = {};
    }
  }

  playerSkipped(roomCode, playerId) {
    const room = this.rooms.get(roomCode);
    if (!room || !room.gameState) return null;

    // Nothing to skip without a live clue, and nobody skips once someone has
    // buzzed in: skips inside the collection window used to count everyone
    // out, fire the timeout, and throw the buzzer's answer away.
    if (!room.gameState.currentQuestion) return null;
    if (room.gameState.buzzedPlayerId || Object.keys(room.gameState.buzzes || {}).length) return null;

    // Can't skip if already buzzed (they had their chance)
    if (room.gameState.playersWhoBuzzed?.has(playerId)) return null;
    // Can't skip if already skipped
    if (room.gameState.skippedPlayers?.has(playerId)) return null;

    room.gameState.skippedPlayers = room.gameState.skippedPlayers || new Set();
    room.gameState.skippedPlayers.add(playerId);
    return this.skipCount(room);
  }

  // Players who already buzzed are excluded from skip eligibility
  skipCount(room) {
    const buzzed = room.gameState.playersWhoBuzzed || new Set();
    const eligibleIds = this.getActivePlayerIds(room).filter(id => !buzzed.has(id));
    const skippedSet = room.gameState.skippedPlayers || new Set();
    const skipped = eligibleIds.filter(id => skippedSet.has(id)).length;
    return {
      allSkipped: eligibleIds.length > 0 && skipped >= eligibleIds.length,
      skippedCount: skipped,
      totalEligible: eligibleIds.length,
    };
  }

  /* Whether everyone still here has passed on a clue nobody has buzzed on.
     Asked when somebody drops: the pass they owed is never coming. */
  everyoneSkipped(roomCode) {
    const room = this.rooms.get(roomCode);
    const gs = room?.gameState;
    if (!gs?.currentQuestion || !gs.buzzWindowOpen || gs.buzzedPlayerId) return false;
    if (Object.keys(gs.buzzes || {}).length) return false;
    return this.skipCount(room).allSkipped;
  }

  // Clear waitingToJoin flag for late joiners when a question resolves
  activateWaitingPlayers(roomCode) {
    const room = this.rooms.get(roomCode);
    if (!room) return [];
    const activated = [];
    for (const [id, player] of room.players) {
      if (player.waitingToJoin) {
        player.waitingToJoin = false;
        activated.push(id);
      }
    }
    return activated;
  }
}

/* What the players of a hosted room may see of a clue and of the board. The
   host judges them, so they never need the response (`question`), and the
   board's multiple-choice options are in written order, correct one first. A
   clue's options are sent, shuffled, only when it is opened. */
export const playerClue = (clue) => {
  if (!clue) return clue;
  const { question: _response, ...shown } = clue;
  return shown;
};
export const playerBoard = (questions) => (Array.isArray(questions)
  ? questions.map((column) => (Array.isArray(column)
    ? column.map((clue) => {
      const { options: _options, ...shown } = playerClue(clue) || {};
      return shown;
    })
    : column))
  : questions);

// Weighted Daily Double placement. Rows are weighted toward the harder (higher
// value) clues, and — as on the show — Double Jeopardy's two Daily Doubles
// never land in the same category.
//
// rowCount is taken from the board rather than assumed to be five: an imported
// or hand-built board with fewer rows used to have its Daily Double placed on a
// row that does not exist, so it never triggered.
export function placeDailyDoubles(categoryCount, round, rowCount = 5) {
  const count = round === 1 ? 1 : 2;
  if (categoryCount < 1 || rowCount < 1) return [];

  // Weight by row index, so the cheapest row is skipped and the dearest row is
  // likeliest. On a standard five-row board that is 10/20/30/40%.
  const weights = Array.from({ length: rowCount }, (_, i) => i);
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  const pickRow = () => {
    if (totalWeight === 0) return 0; // single-row board
    let random = Math.random() * totalWeight;
    for (let i = 0; i < rowCount; i++) {
      random -= weights[i];
      if (random <= 0 && weights[i] > 0) return i;
    }
    return rowCount - 1;
  };

  const available = Array.from({ length: categoryCount }, (_, i) => i);
  const dailyDoubles = [];

  while (dailyDoubles.length < count && available.length > 0) {
    const pick = Math.floor(Math.random() * available.length);
    const [categoryIndex] = available.splice(pick, 1);
    dailyDoubles.push({ categoryIndex, pointIndex: pickRow() });
  }

  return dailyDoubles;
}

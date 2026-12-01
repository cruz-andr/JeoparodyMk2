import { verifyToken } from '../middleware/auth.js';
import { getDatabase } from '../config/database.js';
import { recordRoomGame } from '../services/gameHistory.js';
import { GameStateManager, playerBoard } from './GameStateManager.js';
import { createGameActions, buzzWindowMs } from './actions.js';
import { createBoardSource, createQuickplayDirector } from './quickplay.js';
import { roomBoards, roomRound } from '../services/roomBoards.js';
import { createEpisodeBoards } from '../services/episodeBoards.js';
import { canPlayDate, isValidDateString } from '../shared/archiveWindow.js';
import { createSessionClaims } from './sessionClaims.js';
import { createWatchRooms } from './watchRooms.js';
import { createPointBudget } from './presence.js';
import { info as logInfo, error as logError } from '../utils/log.js';
import { getAnswerJudge } from '../services/answerJudge.js';

const NO_MATCH_MESSAGE = 'Nobody else is looking right now.';

// Debug flag - set DEBUG_GAME=true in .env to enable game debugging logs
const DEBUG_GAME = process.env.DEBUG_GAME === 'true';

/**
 * Quickplay's knobs, from the environment.
 *
 * QUICKPLAY_BOTS=false turns the house players off and brings back the older
 * pair-or-give-up wait. QUICKPLAY_FILL_AFTER_MS moves the fill threshold.
 * QUICKPLAY_BOARDS=static deals the written board instead of scraping an
 * episode, which is what the test runs want: nothing they do should reach
 * another site.
 */
export function quickplayOptions(env = process.env) {
  const fill = Number(env.QUICKPLAY_FILL_AFTER_MS);
  return {
    fillWithBots: env.QUICKPLAY_BOTS !== 'false',
    botFillAfterMs: Number.isFinite(fill) && fill > 0 ? fill : undefined,
    boardMode: env.QUICKPLAY_BOARDS === 'static' || env.NODE_ENV === 'test' ? 'static' : 'archive',
  };
}

export function initializeSocketHandlers(io, { env = process.env, boards = roomBoards, episodes = null } = {}) {
  const knobs = quickplayOptions(env);
  /* Real episodes for private rooms: a day from the archive, or a random one. */
  const episodeBoards = episodes ?? createEpisodeBoards({ mode: knobs.boardMode, log: (m) => logInfo({ msg: m }) });
  const gameManager = new GameStateManager({
    fillWithBots: knobs.fillWithBots,
    ...(knobs.botFillAfterMs ? { botFillAfterMs: knobs.botFillAfterMs } : {}),
  });

  /* Write the finished room to every signed-in player's archive. Never throws:
     a game that was played but could not be filed is a log line, not a reason
     to hold back the standings from the people who just played it. */
  function archiveRoom(roomCode) {
    const room = gameManager.rooms.get(roomCode);
    if (!room) return;
    try {
      const written = recordRoomGame(getDatabase(), room);
      if (written.length) console.log(`Archived room ${roomCode} for ${written.length} player(s)`);
    } catch (err) {
      console.error(`Could not archive room ${roomCode}:`, err.message);
    }
  }

  /* The one door out to a room. Everything the room is told goes through
     here, so the quickplay director hears it too and can play the house seats. */
  let director = null;
  function emitRoom(roomCode, event, payload) {
    if (payload === undefined) io.to(roomCode).emit(event);
    else io.to(roomCode).emit(event, payload);
    director?.onRoomEvent(roomCode, event, payload);
  }

  /* The same event in two versions: the host's socket gets one, the rest of
     the room the other. A hosted room's players must not be sent the
     responses the host judges them against. */
  function emitSplit(roomCode, event, forHost, forPlayers) {
    const room = gameManager.rooms.get(roomCode);
    const hostSocketId = room?.players.get(room.hostId)?.socketId;
    if (hostSocketId) {
      io.to(roomCode).except(hostSocketId).emit(event, forPlayers);
      io.to(hostSocketId).emit(event, forHost);
    } else {
      io.to(roomCode).emit(event, forPlayers);
    }
    director?.onRoomEvent(roomCode, event, forHost);
  }

  /* One player's socket alone. */
  function emitPlayer(roomCode, playerId, event, payload) {
    const socketId = gameManager.rooms.get(roomCode)?.players.get(playerId)?.socketId;
    if (socketId) io.to(socketId).emit(event, payload);
  }

  /* Who is in the room, the whole list, to everyone in it. Sent after every
     change to who is here or how they stand (an arrival, a return, a ready,
     a leave, a kick, a dropped connection), so a screen that missed one of
     the single events, because it was still loading the game page when the
     next friend walked in, say, is put right by the next change rather than
     showing the room as it was until somebody reloads. */
  function sendRoster(roomCode) {
    const room = gameManager.rooms.get(roomCode);
    if (!room) return;
    io.to(roomCode).emit('room:players', { roomCode, players: gameManager.publicPlayers(room) });
  }

  /* Everyone in the room but one player, for what that player already knows
     because they did it (where they are pointing on the board). Not volatile:
     socket.io drops a volatile message whenever a socket is mid-write, and the
     one dropped could be the last place the picker settled on. */
  function emitOthers(roomCode, playerId, event, payload) {
    const socketId = gameManager.rooms.get(roomCode)?.players.get(playerId)?.socketId;
    const room = io.to(roomCode);
    (socketId ? room.except(socketId) : room).emit(event, payload);
  }

  /* One judge for every typed response on the site (services/answerJudge.js). */
  const answerJudge = getAnswerJudge({ log: (m) => logInfo({ msg: m }) });
  const actions = createGameActions({
    gameManager, emitRoom, emitSplit, emitPlayer, emitOthers, archiveRoom, answerJudge,
  });

  /* Quickplay and private rooms type their response and the server grades
     it; a player's own word on whether they were right is not taken. The
     house players move through actions directly, so this only shuts the
     socket door. */
  const selfJudged = (roomCode) => !gameManager.gradesTyped(gameManager.rooms.get(roomCode));

  const boardSource = createBoardSource({ mode: knobs.boardMode, log: (m) => logInfo({ msg: m }) });
  director = createQuickplayDirector({
    gameManager, actions, boardSource, log: (m) => logInfo({ msg: m }),
  });

  // One place for what the matchmaker decided, whether a join or the tick asked.
  // A match goes to everyone seated; a player released after waiting alone is
  // told so once, and only here: the manager never touches a socket itself.
  function settleMatchmaking() {
    const { match, noMatchFor } = gameManager.tryCreateMatch();
    if (match) {
      const seated = match.players.map(({ id, socketId, displayName, signature, isBot }) =>
        ({ id, socketId, displayName, signature, isBot }));
      match.players.forEach(player => {
        if (player.isBot) return;
        /* Into the socket.io room now, not when the game page loads: the
           board is dealt a few seconds from here and a socket that is not in
           the room does not hear it. */
        io.sockets.sockets.get(player.socketId)?.join(match.roomCode);
        io.to(player.socketId).emit('quickplay:match-found', {
          roomCode: match.roomCode,
          players: seated,
          settings: match.settings,
        });
      });
      director.onMatch(match);
    }
    if (noMatchFor) {
      io.to(noMatchFor.id).emit('quickplay:no-match', { message: NO_MATCH_MESSAGE });
    }
  }

  // Lifecycle events (setting the board, ending rounds, starting Final Jeopardy)
  // change the game for everyone, so only the room's host may fire them. In
  // quickplay rooms there is no host and the server runs the game itself.
  function isRoomController(roomCode, sessionId) {
    const room = gameManager.rooms.get(roomCode);
    if (!room) return false;
    if (room.hostId) return room.hostId === sessionId;
    return room.type !== 'quickplay' && room.players.has(sessionId);
  }

  // Push the current typed answers to the host alone. Answers must never be
  // broadcast to the room — the other players have not answered yet.
  function sendTypedAnswersToHost(roomCode) {
    const room = gameManager.rooms.get(roomCode);
    const hostSocketId = room?.players.get(room.hostId)?.socketId;
    if (!hostSocketId) return;

    io.to(hostSocketId).emit('host:typed-answers-update', {
      answers: gameManager.getTypedAnswers(roomCode),
    });
  }

  /* Every typed answer a hosted clue is waiting on is in: tell the room, and
     grade them if the room grades itself. Once per clue. */
  function announceAllAnswers(roomCode) {
    const room = gameManager.rooms.get(roomCode);
    if (!room?.gameState || room.gameState.allAnswersIn) return;
    room.gameState.allAnswersIn = true;
    io.to(roomCode).emit('game:all-answers-in');

    if (room.settings?.answerMode === 'auto_grade') {
      /* Those the letters marked wrong go to the judge first; each was put
         to it as it was typed, so the verdicts are usually waiting. */
      const question = room.gameState.currentQuestion;
      const ids = [...room.gameState.typedAnswers.keys()];
      const items = ids.map((id) => typedItem(question, room.gameState.typedAnswers.get(id)?.answer));
      const publish = (accepted) => {
        if (gameManager.rooms.get(roomCode)?.gameState?.currentQuestion !== question) return;
        const gradeResults = gameManager.autoGradeAnswers(roomCode, accepted);
        io.to(roomCode).emit('game:auto-grade-results', { results: gradeResults });
        // Refresh so the panel shows each answer with its grade attached.
        sendTypedAnswersToHost(roomCode);
      };
      if (!items.some(answerJudge.wouldAsk)) publish(new Set());
      else answerJudge.judge(items).then((verdicts) => publish(new Set(ids.filter((_, i) => verdicts[i]))));
    }
  }

  const typedItem = (question, answer) => ({
    category: question?.category ?? '', clue: question?.answer ?? '', correct: question?.question ?? '', response: answer ?? '',
  });

  /* A hosted clue waits on an answer from every player who can give one.
     Asked again when a player goes, since theirs is never coming. */
  function settleHostedAnswers(roomCode) {
    const room = gameManager.rooms.get(roomCode);
    const gs = room?.gameState;
    if (room?.type !== 'host' || !gs?.currentQuestion) return;
    const expected = gameManager.countActivePlayers(roomCode);
    if (expected === 0) return;
    if (gs.typedAnswers?.size && gs.typedAnswers.size >= expected) announceAllAnswers(roomCode);
    if (gs.mcSelections?.size && gs.mcSelections.size >= expected) {
      io.to(roomCode).emit('game:mc-results', gameManager.scoreMCAnswers(roomCode));
    }
  }

  const sessionClaims = createSessionClaims();

  /* Watching one of the show's episodes together, each on their own device:
     a room of its own, apart from the game rooms (see watchRooms.js). */
  const watchRoom = (code) => `watch:${code}`;
  const watching = createWatchRooms({
    loadBoard: async (slug) => {
      const row = getDatabase().prepare(
        "SELECT data, watch FROM boards WHERE slug = ? AND visibility IN ('public', 'unlisted')"
      ).get(String(slug ?? ''));
      return row ? { board: JSON.parse(row.data), watch: row.watch ? JSON.parse(row.watch) : null } : null;
    },
    emitState: (code, state) => io.to(watchRoom(code)).emit('watch:state', state),
    answerJudge,
  });

  // Authentication middleware
  io.use((socket, next) => {
    const token = socket.handshake.auth.token;
    const sessionId = socket.handshake.auth.sessionId;

    // Session ID is the primary identifier for reconnection. It is also the
    // player's public id, so it only counts with the key that claimed it.
    if (sessionId) {
      const id = String(sessionId).slice(0, 128);
      const verdict = sessionClaims.admit(id, socket.handshake.auth.sessionKey, {
        seated: gameManager.sessionRooms.has(id),
      });
      if (verdict !== 'ok') {
        return next(new Error(verdict === 'taken' ? 'session-taken' : 'session-key-required'));
      }
      socket.sessionId = id;
    } else {
      socket.sessionId = socket.id;
    }

    if (token) {
      try {
        const decoded = verifyToken(token);
        socket.userId = decoded.userId;
        socket.isGuest = decoded.isGuest;
        next();
      } catch (err) {
        // Allow connection without auth for initial connection
        socket.userId = null;
        socket.isGuest = true;
        next();
      }
    } else {
      socket.userId = null;
      socket.isGuest = true;
      next();
    }
  });

  io.on('connection', (socket) => {
    logInfo({
      msg: 'Socket connected',
      socketId: socket.id,
      sessionId: socket.sessionId,
      userId: socket.userId || 'anonymous',
    });

    // Send connection confirmation
    socket.emit('connected', {
      socketId: socket.id,
      userId: socket.userId,
      isGuest: socket.isGuest,
    });

    /* Every client event comes in through here. A client can send anything or
       nothing: a missing payload becomes {}, a missing callback a no-op, and a
       handler that throws or rejects is a log line. Without this, one bare
       emit threw inside socket.io's dispatch, and the uncaughtException
       handler in server/index.js took every room on the machine down with it. */
    const on = (event, handler) => socket.on(event, (...args) => {
      const callback = typeof args[args.length - 1] === 'function' ? args.pop() : () => {};
      const payload = args[0] ?? {};
      const fail = (err) => logError({ msg: 'Socket handler failed', event, socketId: socket.id }, err);
      try {
        Promise.resolve(handler(payload, callback)).catch(fail);
      } catch (err) {
        fail(err);
      }
    });

    // Watching an episode together
    const me = (name) => ({ id: socket.sessionId, name });
    on('watch:create', async ({ slug, name }, callback) => {
      try {
        const code = await watching.create({ slug, player: me(name) });
        socket.join(watchRoom(code));
        socket.watchCode = code;
        callback({ code, state: watching.view(code) });
      } catch (error) {
        callback({ error: error.message });
      }
    });
    on('watch:join', ({ code, name }, callback) => {
      try {
        const joined = watching.join({ code, player: me(name) });
        socket.join(watchRoom(joined));
        socket.watchCode = joined;
        callback({ code: joined, state: watching.view(joined) });
      } catch (error) {
        callback({ error: error.message });
      }
    });
    on('watch:control', ({ action, t, column, row }) => {
      if (socket.watchCode) watching.control({ code: socket.watchCode, playerId: socket.sessionId, action, t, column, row });
    });
    on('watch:buzz', ({ key }, callback) => {
      callback(socket.watchCode ? watching.buzz({ code: socket.watchCode, playerId: socket.sessionId, key }) : false);
    });
    on('watch:answer', ({ key, given, wager }, callback) => {
      /* A promise when the answer judge has been asked. */
      Promise.resolve(socket.watchCode ? watching.answer({ code: socket.watchCode, playerId: socket.sessionId, key, given, wager }) : null)
        .then(callback);
    });
    on('watch:pass', ({ key }) => {
      if (socket.watchCode) watching.pass({ code: socket.watchCode, playerId: socket.sessionId, key });
    });
    on('watch:overrule', ({ key }) => {
      if (socket.watchCode) watching.overrule({ code: socket.watchCode, playerId: socket.sessionId, key });
    });
    // The server's time, for a device to set its video by the room's clock.
    on('watch:time', (_, callback) => callback({ now: Date.now() }));
    socket.on('disconnect', () => {
      if (socket.watchCode) watching.leave({ code: socket.watchCode, playerId: socket.sessionId });
    });

    // Room events
    on('room:create', async ({ type, settings }, callback) => {
      try {
        const room = gameManager.createRoom(type, socket, settings);
        console.log(`Room created: ${room.code} by ${socket.id}`);
        callback({ success: true, roomCode: room.code, roomId: room.id });
      } catch (error) {
        callback({ success: false, error: error.message });
      }
    });

    on('room:join', async ({ roomCode, displayName, signature }, callback) => {
      try {
        const result = await gameManager.joinRoom(socket, roomCode, displayName, signature);
        /* The room's own code, not the one typed: the room is found whatever
           the case it was typed in, and its channel has to be the one every
           broadcast to it goes to. */
        const code = result.roomCode;
        socket.join(code);
        callback({ success: true, ...result });

        // Notify others in room (include signature). A player coming back
        // by the code is a return: announcing them as new put a second copy
        // of them on everybody else's screen.
        if (result.isRejoin) {
          socket.to(code).emit('room:player-reconnected', {
            playerId: socket.sessionId,
            displayName,
          });
        } else {
          socket.to(code).emit('room:player-joined', {
            playerId: socket.sessionId,
            displayName,
            signature,
          });
        }
        sendRoster(code);
      } catch (error) {
        callback({ success: false, error: error.message });
      }
    });

    on('room:leave', ({ roomCode } = {}) => {
      /* Only a player seated in the room is anybody's news: a stranger who
         knew the code could otherwise have every screen in it sent the whole
         list again, as often as they liked (as room:ready below). */
      const room = gameManager.rooms.get(roomCode);
      socket.leave(roomCode);
      if (!room?.players.has(socket.sessionId)) return;

      /* The host of a hosted game is the one running it, so their leaving
         ends it: archived, and the players sent to the standings, rather than
         left looking at a clue nobody is ever going to judge. */
      if (gameManager.isHostOf(room, socket.sessionId) && room.status === 'in_progress') {
        actions.endGame(roomCode);
      }

      const left = gameManager.leaveRoom(socket, roomCode);

      socket.to(roomCode).emit('room:player-left', {
        playerId: socket.sessionId,
      });
      sendRoster(roomCode);
      actions.playerLeft(roomCode, socket.sessionId, left ?? {});
      settleHostedAnswers(roomCode);
      director.onPlayerGone(roomCode);
    });

    on('room:ready', ({ roomCode, ready }) => {
      /* Only a player seated in the room, and only true or false: a stranger
         who knew the code could otherwise have every screen in it sent the
         whole list again, as often as they liked. */
      if (!gameManager.setPlayerReady(socket, roomCode, ready)) return;

      io.to(roomCode).emit('room:player-ready', {
        playerId: socket.sessionId,
        ready: Boolean(ready),
      });
      sendRoster(roomCode);
    });

    /* The room's list as it stands, for a screen that has just started
       listening: the game page subscribes when it loads, and anyone who
       arrived while it was loading was announced to nobody. Only a player
       seated in the room is told who else is in it. */
    on('room:roster', ({ roomCode }, callback) => {
      const room = gameManager.rooms.get(String(roomCode ?? '').toUpperCase());
      if (!room || !room.players.has(socket.sessionId)) {
        callback({ success: false, error: 'Not in this room' });
        return;
      }
      callback({ success: true, roomCode: room.code, players: gameManager.publicPlayers(room) });
    });

    // Player reconnects to room after page reload
    on('room:reconnect', ({ roomCode }, callback) => {
      console.log(`Reconnect attempt: session ${socket.sessionId} to room ${roomCode}`);

      const result = gameManager.reconnectPlayer(socket, roomCode);

      if (result.success) {
        // Rejoin socket to room
        socket.join(roomCode);

        console.log(`Player ${result.displayName} reconnected to room ${roomCode}`);

        // Notify others
        socket.to(roomCode).emit('room:player-reconnected', {
          playerId: socket.sessionId,
          displayName: result.displayName,
        });

        callback(result);
        sendRoster(roomCode);
      } else {
        console.log(`Reconnect failed: ${result.error}`);
        callback(result);
      }
    });

    // Host updates room settings
    on('room:update-settings', ({ roomCode, settings }) => {
      const result = gameManager.updateRoomSettings(socket, roomCode, settings);
      if (result) {
        // Broadcast to all players in the room (including sender)
        io.to(roomCode).emit('room:settings-updated', { settings });
        console.log(`Room ${roomCode} settings updated:`, settings);
      }
    });

    // Game events

    // Host starts game setup
    on('game:start-setup', ({ roomCode }) => {
      if (!isRoomController(roomCode, socket.sessionId)) return;
      console.log(`Game setup started for room ${roomCode}`);
      io.to(roomCode).emit('game:setup-started');
    });

    /* A board for a private room, chosen in the lobby: a community board by
       its slug, or a real episode, `episode` being 'random' or { date } for a
       day from the archive. The server reads or scrapes it rather than taking
       a grid from the host's page, so the clues reach the room as they were
       written or aired. Sent with neither, the room goes back to questions
       written for it. */
    on('room:set-board', async ({ roomCode, slug, episode }, callback = () => {}) => {
      const allowed = () => {
        const room = gameManager.rooms.get(roomCode);
        if (!room || room.type !== 'multiplayer' || !isRoomController(roomCode, socket.sessionId)) {
          return 'Only the host of a private room can choose its board.';
        }
        return room.status === 'waiting' ? null : 'The game has already started.';
      };
      const refused = allowed();
      if (refused) return callback({ success: false, error: refused });

      let found = null;
      if (episode) {
        const date = episode === 'random' ? null : episode?.date;
        if (date !== null) {
          /* The same gate as the archive page: today and the free days for
             anybody, the rest of the window for an account. */
          if (!isValidDateString(date) || !canPlayDate({ date, format: 'board', isAuthenticated: Boolean(socket.userId) })) {
            return callback({ success: false, error: 'That day is not open. Sign in to play the whole archive.' });
          }
        }
        try {
          found = date ? await episodeBoards.forDate(date) : await episodeBoards.random();
        } catch (err) {
          logError('Could not deal an episode to a room', { roomCode, date, error: err.message });
          return callback({ success: false, error: 'The archive could not be reached. Try again in a moment.' });
        }
        // The host may have left, or started, while the episode was fetched.
        const late = allowed();
        if (late) return callback({ success: false, error: late });
      } else if (slug) {
        try {
          found = boards.find(slug);
        } catch (err) {
          logError('Could not read a board for a room', { roomCode, slug, error: err.message });
        }
        if (!found) return callback({ success: false, error: 'That board cannot be played in a room.' });
      }
      const board = gameManager.setRoomBoard(roomCode, found);
      callback({ success: true, board });
      socket.to(roomCode).emit('room:board-set', { board });
    });

    // The room's board, dealt: its first round now, the rest as it is cleared.
    on('game:start-board', ({ roomCode }) => {
      const room = gameManager.rooms.get(roomCode);
      if (!room?.board || room.status !== 'waiting' || !isRoomController(roomCode, socket.sessionId)) return;
      const { categories, questions } = roomRound(room.board, 0);
      actions.setQuestions(roomCode, {
        questions, categories, firstPickerId: gameManager.getRandomPlayer(room), dailyDoubles: null,
      });
      if (!room.board.slug) return; // an episode: nothing in the boards table to count
      try {
        boards.counted(room.board.slug);
      } catch (err) {
        logError('Could not count a room play', { roomCode, slug: room.board.slug, error: err.message });
      }
    });

    // Host sets categories
    on('game:set-categories', ({ roomCode, categories }) => {
      if (!isRoomController(roomCode, socket.sessionId)) return;
      console.log(`Categories set for room ${roomCode}:`, categories);
      gameManager.setCategories(roomCode, categories);
      io.to(roomCode).emit('game:categories-set', { categories });
    });

    // Host selected a genre (sync to other players for viewing)
    on('game:genre-selected', ({ roomCode, genre }) => {
      if (!isRoomController(roomCode, socket.sessionId)) return;
      console.log(`Genre selected for room ${roomCode}: ${genre}`);
      io.to(roomCode).emit('game:genre-selected', { genre });
    });

    // Host edits a category in real-time (sync to other players)
    on('game:category-edited', ({ roomCode, index, value }) => {
      if (!isRoomController(roomCode, socket.sessionId)) return;
      // Broadcast to others (not back to sender)
      socket.to(roomCode).emit('game:category-edited', { index, value });
    });

    // Host sets questions and starts game
    on('game:set-questions', ({ roomCode, questions, categories, firstPickerId, dailyDoubles }) => {
      if (!isRoomController(roomCode, socket.sessionId)) return;
      console.log(`Questions set for room ${roomCode}, first picker: ${firstPickerId}`);
      actions.setQuestions(roomCode, { questions, categories, firstPickerId, dailyDoubles });
    });

    // Player buzzes in with reaction time
    on('game:buzz-in', ({ roomCode, reactionTime }) => {
      console.log(`Player ${socket.sessionId} buzzed with reaction time ${reactionTime}ms`);
      actions.buzz(socket.sessionId, roomCode, reactionTime);
    });

    // Player submits answer
    on('game:submit-answer', ({ roomCode, correct }) => {
      if (!selfJudged(roomCode)) return;
      // `points` deliberately ignored if sent — the board is the only source.
      actions.submitAnswer(socket.sessionId, roomCode, correct);
    });

    // A typed response, graded by the server (quickplay)
    on('game:submit-response', ({ roomCode, answer }) => {
      actions.submitResponse(socket.sessionId, roomCode, answer);
    });

    // Player reveals the answer (broadcast to all)
    on('game:reveal-answer', ({ roomCode }) => {
      if (!selfJudged(roomCode)) return;
      actions.revealAnswer(socket.sessionId, roomCode);
    });

    // Buzz timer expired - no one buzzed in time (legacy client event - server now handles this)
    on('game:buzz-timeout', ({ roomCode }) => {
      // The server owns the buzz timer. This legacy client event is kept only
      // so old clients do not error; honouring it let any player kill a live
      // clue for everyone.
      if (DEBUG_GAME) {
        console.log(`Ignoring client-triggered buzz timeout for room ${roomCode}`);
      }
    });

    // Player clicks Continue after timeout - wait for all players
    on('game:timeout-continue', ({ roomCode }) => {
      if (DEBUG_GAME) {
        console.log(`[GAME] Player ${socket.sessionId} clicked Continue in room ${roomCode}`);
      }
      actions.timeoutContinue(socket.sessionId, roomCode);
    });

    // Daily Double wager submitted
    on('game:daily-double-wager', ({ roomCode, wager }) => {
      console.log(`Daily Double wager ${wager} from ${socket.sessionId} in room ${roomCode}`);
      actions.dailyDoubleWager(socket.sessionId, roomCode, wager);
    });

    // Daily Double answer submitted
    on('game:daily-double-answer', ({ roomCode, correct }) => {
      if (!selfJudged(roomCode)) return;
      console.log(`Daily Double answer (correct: ${correct}) from ${socket.sessionId} in room ${roomCode}`);
      actions.dailyDoubleAnswer(socket.sessionId, roomCode, correct);
    });

    // Round 1 ended - transition to Double Jeopardy
    on('game:round-end', ({ roomCode, round }) => {
      if (!isRoomController(roomCode, socket.sessionId)) return;
      // A community board is the one round its author wrote; an episode has two.
      const lent = gameManager.rooms.get(roomCode)?.board;
      if (lent && !roomRound(lent, 1)) return;
      console.log(`Round ${round} ended for room ${roomCode}`);
      actions.roundEnd(roomCode, round);
    });

    // Start Round 2 (Double Jeopardy)
    on('game:start-round-2', ({ roomCode, questions, categories, firstPickerId, dailyDoubles }) => {
      if (!isRoomController(roomCode, socket.sessionId)) return;
      /* A room playing an episode gets the episode's own second round,
         whatever the page sent. */
      const lent = gameManager.rooms.get(roomCode)?.board;
      if (lent) {
        const second = roomRound(lent, 1);
        if (!second) return;
        actions.startRound2(roomCode, { ...second, firstPickerId, dailyDoubles: null });
        return;
      }
      console.log(`Starting Round 2 for room ${roomCode}`);
      actions.startRound2(roomCode, { questions, categories, firstPickerId, dailyDoubles });
    });

    // Start Final Jeopardy
    on('game:start-final-jeopardy', ({ roomCode, finalJeopardy }) => {
      if (!isRoomController(roomCode, socket.sessionId)) return;
      /* A community board's own Final, whatever the page sent; and none at
         all when it has none, rather than a stock clue in its author's name. */
      const lent = gameManager.rooms.get(roomCode)?.board;
      if (lent && !lent.finalJeopardy) return;
      console.log(`Starting Final Jeopardy for room ${roomCode}`);
      const fjData = actions.startFinalJeopardy(roomCode, lent ? lent.finalJeopardy : finalJeopardy);
      if (fjData?.eligibleCount === 0) {
        console.log(`No eligible players for Final Jeopardy in ${roomCode}, ending game`);
      }
    });

    // Final Jeopardy wager submitted
    on('game:fj-wager', ({ roomCode, wager }) => {
      console.log(`FJ wager ${wager} from ${socket.sessionId} in room ${roomCode}`);
      actions.fjWager(socket.sessionId, roomCode, wager);
    });

    // Final Jeopardy answer submitted
    on('game:fj-answer', ({ roomCode, answer, sketch }) => {
      console.log(`FJ answer from ${socket.sessionId} in room ${roomCode}`);
      actions.fjAnswer(socket.sessionId, roomCode, answer, sketch);
    });

    // Game ends
    on('game:end', ({ roomCode }) => {
      if (!isRoomController(roomCode, socket.sessionId)) return;
      console.log(`Game ended for room ${roomCode}`);
      actions.endGame(roomCode);
    });

    // Legacy game events (keep for backward compatibility)
    on('game:start', ({ roomCode }) => {
      const gameState = gameManager.startGame(roomCode);
      if (gameState) {
        io.to(roomCode).emit('game:started', gameState);
      }
    });

    on('game:buzz', ({ roomCode }) => {
      const result = gameManager.playerBuzz(socket, roomCode);
      if (result.success) {
        io.to(roomCode).emit('game:player-buzzed', {
          playerId: socket.sessionId,
        });
      }
    });

    on('game:answer', ({ roomCode, answer }) => {
      const result = gameManager.submitAnswer(socket, roomCode, answer);
      if (result) {
        io.to(roomCode).emit('game:answer-result', result);
      }
    });

    // Quickplay matchmaking
    on('quickplay:join-queue', ({ displayName, signature, preset }) => {
      gameManager.joinMatchmakingQueue(socket, displayName, signature, preset);
      // The thresholds travel with the ack so the waiting screen and the
      // matchmaker never disagree about when the table fills.
      socket.emit('quickplay:queue-joined', gameManager.matchmakingTimings());
      // Somebody is about to need a board. Start fetching one now so the table
      // is not kept waiting on another site when it is seated.
      boardSource.prepare().catch(() => {});

      // Check if we can make a match
      settleMatchmaking();
    });

    on('quickplay:leave-queue', () => {
      gameManager.leaveMatchmakingQueue(socket);
      socket.emit('quickplay:queue-left');
    });

    // =====================
    // HOST MODE EVENTS
    // =====================

    // Host sets custom questions
    on('host:set-custom-questions', ({ roomCode, questions, categories, dailyDoubles, round2, finalJeopardy }, callback) => {
      const result = gameManager.setHostQuestions(
        roomCode, questions, categories, socket.sessionId, dailyDoubles, { round2, finalJeopardy }
      );

      if (result?.success) {
        // The host already has the board; the players are told it is set, not what it says.
        io.to(roomCode).emit('host:questions-set', { questions: playerBoard(questions), categories });
        if (callback) callback({ success: true });
      } else {
        if (callback) callback({ success: false, error: 'Failed to set questions' });
      }
    });

    // Question selection, for host-run rooms and player-run ones alike
    on('game:select-question', ({ roomCode, categoryIndex, pointIndex }) => {
      actions.selectQuestion(socket.sessionId, roomCode, categoryIndex, pointIndex);
    });

    /* Where the player with the board is pointing, for the rest of the room
       to see. Checked and relayed, never kept (presence.js). */
    const pointBudget = createPointBudget();
    on('game:point', ({ roomCode, categoryIndex = null, pointIndex = null, spin = null }) => {
      if (!pointBudget.allow(Date.now())) return;
      actions.pointAt(socket.sessionId, roomCode, categoryIndex, pointIndex, spin);
    });

    // Non-picker suggests a question
    on('game:suggest-question', ({ roomCode, categoryIndex, pointIndex }) => {
      const playerId = socket.sessionId;
      const suggestions = gameManager.handleSuggestion(roomCode, playerId, categoryIndex, pointIndex);
      if (suggestions) {
        io.to(roomCode).emit('game:question-suggested', { suggestions });
      }
    });

    // Player skips question (I don't know)
    on('game:skip-question', ({ roomCode }) => {
      actions.skipQuestion(socket.sessionId, roomCode);
    });

    // Player submits typed answer (host mode)
    on('player:submit-typed-answer', ({ roomCode, answer }) => {
      const playerId = socket.sessionId;
      const result = gameManager.submitTypedAnswer(roomCode, playerId, answer);

      if (result?.success) {
        const room = gameManager.rooms.get(roomCode);
        const player = room?.players.get(playerId);

        // Notify all that player submitted (without revealing answer)
        io.to(roomCode).emit('player:answer-submitted', {
          playerId,
          playerName: player?.displayName || player?.name,
        });

        // Feed the answer through to the host's control panel as it lands.
        sendTypedAnswersToHost(roomCode);

        /* Put to the judge as it is typed, so auto-grading finds the verdict
           waiting when the last answer is in. */
        if (room?.settings?.answerMode === 'auto_grade') {
          const item = typedItem(room.gameState?.currentQuestion, String(answer ?? ''));
          if (answerJudge.wouldAsk(item)) answerJudge.judge([item]);
        }

        // If all answered, notify host
        if (result.allAnswered) announceAllAnswers(roomCode);
      }
    });

    // Player selects MC option (host mode)
    on('player:select-mc-option', ({ roomCode, optionIndex }) => {
      const playerId = socket.sessionId;
      const result = gameManager.submitMCSelection(roomCode, playerId, optionIndex);

      if (result?.success) {
        io.to(roomCode).emit('player:mc-selected', {
          playerId,
          hasSelected: true,
        });

        if (result.allSelected) {
          // Auto-score MC answers. The payload carries correctIndex and
          // nextPickerId — the client needs both to highlight the right option
          // and to keep the host holding the pick.
          io.to(roomCode).emit('game:mc-results', gameManager.scoreMCAnswers(roomCode));
        }
      }
    });

    // Host judges answer
    on('host:judge-answer', ({ roomCode, playerId, correct }) => {
      // `points` deliberately ignored if sent — the board is the only source.
      const result = gameManager.hostJudgeAnswer(roomCode, socket.sessionId, playerId, correct);

      if (result) {
        io.to(roomCode).emit('host:answer-judged', result);

        /* Wrong, and somebody else has not had a go: the clue stays up and the
           buzzer reopens for them. hostJudgeAnswer has already reopened the
           window on the server, so this only tells the room. */
        if (result.canBuzzAgain) {
          io.to(roomCode).emit('host:buzzer-opened');
        }
      }
    });

    /* A Daily Double in a hosted room. The host names the player it belongs to
       and enters their wager, because the host picked the clue and has no score
       of their own for the usual rule to land on. */
    on('host:daily-double-wager', ({ roomCode, playerId, wager }) => {
      // Sent through actions, so the players are not sent the response with it.
      actions.hostDailyDoubleWager(socket.sessionId, roomCode, playerId, wager);
    });

    on('host:daily-double-answer', ({ roomCode, correct }) => {
      const result = gameManager.hostDailyDoubleAnswer(roomCode, socket.sessionId, correct);
      if (result) io.to(roomCode).emit('game:daily-double-result', result);
    });

    // Host overrides score
    on('host:override-score', ({ roomCode, playerId, newScore, reason }) => {
      const result = gameManager.overridePlayerScore(roomCode, socket.sessionId, playerId, newScore, reason);

      if (result) {
        io.to(roomCode).emit('host:score-overridden', result);
      }
    });

    // Host skips question
    on('host:skip-question', ({ roomCode }) => {
      const room = gameManager.rooms.get(roomCode);

      const result = gameManager.skipQuestion(roomCode, socket.sessionId);

      if (result) {
        // Abandoning a clue must also abandon its timers, or a stale one fires
        // against whatever clue happens to be open when it lands. Only once the
        // host has skipped: clearing them first let any player strand a clue
        // with no timer left to end it.
        gameManager.clearBuzzTimeout(roomCode);
        gameManager.clearAnswerTimeout(roomCode);
        if (room?.autoOpenTimer) { clearTimeout(room.autoOpenTimer); room.autoOpenTimer = null; }

        // Host always picks next in host mode
        io.to(roomCode).emit('host:question-skipped', {
          nextPickerId: room?.hostId,
        });
      }
    });

    // Host reveals typed answers
    on('host:reveal-answers', ({ roomCode }) => {
      const room = gameManager.rooms.get(roomCode);
      if (!gameManager.isHostOf(room, socket.sessionId)) return;

      const answers = gameManager.getTypedAnswers(roomCode);
      // Revealing is deliberate, so this one does go to the whole room.
      io.to(roomCode).emit('host:answers-revealed', { answers });
      sendTypedAnswersToHost(roomCode);
    });

    // Host kicks player
    on('host:kick-player', ({ roomCode, playerId }) => {
      const result = gameManager.kickPlayer(roomCode, socket.sessionId, playerId);

      if (result) {
        io.to(roomCode).emit('host:player-kicked', { playerId: result.playerId });

        // Disconnect the kicked player's socket
        if (result.socketId) {
          io.to(result.socketId).emit('kicked', { reason: 'Removed by host' });
          /* Out of the room's channel too, or the player who was removed
             went on hearing every clue and every buzz. */
          io.in(result.socketId).socketsLeave(roomCode);
        }
        sendRoster(roomCode);
        actions.playerLeft(roomCode, result.playerId, { nextPickerId: result.nextPickerId });
        settleHostedAnswers(roomCode);
      }
    });

    // Host opens buzzer (verbal mode) — manual override
    on('host:open-buzzer', ({ roomCode }) => {
      const room = gameManager.rooms.get(roomCode);
      if (!gameManager.isHostOf(room, socket.sessionId)) return;

      // Clear auto-open timer since host is manually controlling
      if (room.autoOpenTimer) { clearTimeout(room.autoOpenTimer); room.autoOpenTimer = null; }

      gameManager.startBuzzWindow(roomCode);
      io.to(roomCode).emit('host:buzzer-opened');
    });

    // Host closes buzzer
    on('host:close-buzzer', ({ roomCode }) => {
      const room = gameManager.rooms.get(roomCode);
      if (!gameManager.isHostOf(room, socket.sessionId)) return;

      gameManager.clearBuzzTimeout(roomCode);
      if (room.gameState) {
        room.gameState.buzzWindowOpen = false;
      }
      io.to(roomCode).emit('host:buzzer-closed');
    });

    // Host opens answer window (typed/MC mode) — manual override
    on('host:open-answer-window', ({ roomCode }) => {
      const room = gameManager.rooms.get(roomCode);
      if (!gameManager.isHostOf(room, socket.sessionId)) return;

      // Clear auto-open timer since host is manually controlling
      if (room.autoOpenTimer) { clearTimeout(room.autoOpenTimer); room.autoOpenTimer = null; }

      gameManager.openHostAnswerWindow(roomCode);
      io.to(roomCode).emit('host:answer-window-opened', {
        duration: buzzWindowMs(room),
      });
    });

    // Host controls media playback (synced to all players)
    on('host:media-control', ({ roomCode, action }) => {
      const room = gameManager.rooms.get(roomCode);
      if (room?.hostId !== socket.sessionId) return;
      // action: 'play' | 'pause' | 'replay'
      socket.to(roomCode).emit('host:media-control', { action });
    });

    // Host closes answer window
    on('host:close-answer-window', ({ roomCode }) => {
      const room = gameManager.rooms.get(roomCode);
      if (!gameManager.isHostOf(room, socket.sessionId)) return;

      gameManager.closeHostAnswerWindow(roomCode);
      io.to(roomCode).emit('host:answer-window-closed');
    });

    // Disconnect handling
    socket.on('disconnect', (reason) => {
      logInfo({ msg: 'Socket disconnected', socketId: socket.id, reason });
      sessionClaims.touch(socket.sessionId);
      const roomCode = gameManager.sessionRooms.get(socket.sessionId);
      const away = gameManager.handleDisconnect(socket);
      if (!roomCode) return;
      /* Everyone else sees them as away, and back when they return; and
         whatever they were pointing at, they are not any more (screens only
         clear it if it was theirs). Both only when this was the connection
         they were on: an old one timing out after they came back on a new one
         would otherwise wipe the pointer they are moving right now. */
      if (away) {
        sendRoster(roomCode);
        io.to(roomCode).emit('game:picker-pointer', { playerId: socket.sessionId, categoryIndex: null, pointIndex: null });
      }
      actions.playerDropped(roomCode, socket.sessionId);
      settleHostedAnswers(roomCode);
      director.onPlayerGone(roomCode);
    });
  });

  // Periodic tasks
  const tick = setInterval(() => {
    // Clean up stale rooms, then the claims of anyone long gone
    gameManager.cleanupStaleRooms();
    sessionClaims.sweep((id) => gameManager.sessionRooms.has(id));

    // Update matchmaking queue
    settleMatchmaking();
  }, 5000);
  /* A timer that keeps the process alive is a timer a test run cannot exit
     past. The server does not care; the suites do. */
  tick.unref?.();

  return { gameManager, actions, director };
}

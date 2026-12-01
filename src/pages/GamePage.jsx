import { useState, useEffect, useCallback, useRef } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { motion, AnimatePresence } from 'framer-motion';
import { useRoom, useAudio } from '../hooks';
import { usePageTitle } from '../hooks/usePageTitle';
import { useRoomStore, useGameStore, useUserStore, useSettingsStore } from '../stores';
import { socketClient } from '../services/socket/socketClient';
import * as aiService from '../services/api/aiService';
import GenreSelector from '../components/setup/GenreSelector';
import CategoryEditor from '../components/setup/CategoryEditor';
import GameBoard from '../components/game/GameBoard';
import BoardWheel from '../components/game/BoardWheel';
import { BoardHeader, Money, WheelHeader, WheelPodium, PodiumScore } from '../components/game/BoardChrome';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { usePickerPresence } from '../hooks/usePickerPresence';
import DailyDoubleModal from '../components/game/DailyDoubleModal';
import { TypedAnswerForm, TypedVerdict } from '../components/game/TypedAnswer';
import { CLOSE_NOTE } from '../utils/typedClue';
import { answerWindowFor, clipWaitMs, DAILY_DOUBLE_READ_MS } from '@shared/answerClock.js';
import Timer from '../components/common/Timer';
import HostControlPanel from '../components/host/HostControlPanel';
import HostLiveScreen from '../components/host/HostLiveScreen';
import ClueScreen from '../components/game/ClueScreen';
import ControllerView from '../components/player/ControllerView';
import AnswerFeedback from '../components/player/AnswerFeedback';
import PlayerBuzzer from '../components/player/PlayerBuzzer';
import AnswerInput from '../components/player/AnswerInput';
import MultipleChoiceSelector from '../components/player/MultipleChoiceSelector';
import { mockBoard, isTestModeEnabled } from '../data/mockQuestions';
import { resumeView } from '../utils/resumeGame';
import Lobby from '../components/game/Lobby';
import {
  FinalStage, FinalStep, FinalTitleCard, FinalCategory, FinalWager, FinalClue,
  FinalResponse, FinalWaiting, FinalRoll, FinalTruth, FinalActions,
} from '../components/game/final/FinalParts';
import { money } from '../components/game/final/money';
import { clampFinalWager, finalWagerLimit, wagerEntry } from '../utils/wagers';
import { AI_BOARDS } from '../config/features';
import PassRow from '../components/game/PassRow';
import '../components/studio/studio.css';
import './GamePage.css';
import '../components/common/SignatureCanvas.css';

// Format reaction time: show seconds for >= 1000ms, otherwise ms
const formatReactionTime = (ms) => {
  if (ms >= 1000) {
    return `${(ms / 1000).toPrecision(2)}s`;
  }
  return `${Math.round(ms)}ms`;
};

export default function GamePage() {
  const { roomCode } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  usePageTitle(`Room ${roomCode}`);
  const { leaveRoom, setReady, subscribe, isConnected } = useRoom(roomCode);
  const { players, isHost, resetRoom, settings, updateSettings, roomType, clearHostModeAnswers, board: roomBoard } = useRoomStore();
  // No field of gameStore is read here any more, but the lint pass is not
  // allowed to change behaviour, and dropping the hook would drop this
  // page's subscription to the store. Kept as a bare call for that reason.
  useGameStore();
  const sessionId = useUserStore((s) => s.sessionId);
  const updateStats = useUserStore((s) => s.updateStats);
  const addHighscore = useUserStore((s) => s.addHighscore);
  const isAuthenticated = useUserStore((s) => s.isAuthenticated);
  const currentPlayerId = sessionId || socketClient.getSocketId();
  // The host dealing the room an episode, and what went wrong if it did.
  const [pickingBoard, setPickingBoard] = useState(false);
  const [boardError, setBoardError] = useState(null);

  // Held in a ref so toggling sound does not tear down and rebuild every
  // socket subscription in the effect below.
  const audio = useAudio();
  // Only the host generates the board, so the difficulty asked for is the
  // host's own setting.
  const difficulty = useSettingsStore((s) => s.difficulty);
  const audioRef = useRef(audio);
  audioRef.current = audio;

  // Same trick for the board: the socket effect needs the latest questions to
  // merge media fields onto an incoming clue, but adding `questions` to its
  // dependency list would tear down and rebuild ~30 listeners every round.
  const questionsRef = useRef([]);

  // Game phases: 'lobby' | 'setup' | 'categoryEdit' | 'generating' | 'playing' | 'finished'
  const [phase, setPhase] = useState('lobby');
  const [isReady, setIsReady] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [isReconnecting, setIsReconnecting] = useState(false);

  // Setup state (host only)
  const [genre, setGenre] = useState('');
  const [categories, setLocalCategories] = useState([]);
  const [questions, setLocalQuestions] = useState([]);
  const [questionsReady, setQuestionsReady] = useState(false);
  /* A hosted game carries its own second round and its own final clue. */
  const hostRound2 = useRef(null);
  const hostFinal = useRef(null); // True when host mode questions are pre-loaded
  const hostDailyDoubles = useRef(null); // Cells the host marked, if they did
  questionsRef.current = questions;

  // Game state (shared)
  const [currentPickerId, setCurrentPickerId] = useState(null);
  const [currentQuestion, setCurrentQuestion] = useState(null);
  // A phone plays on the wheel, as solo and the daily board do.
  const isPhone = useMediaQuery('(max-width: 768px)');
  // What the clue was worth, for the verdict the socket handlers draw.
  const currentQuestionRef = useRef(null);
  currentQuestionRef.current = currentQuestion;
  const [showAnswer, setShowAnswer] = useState(false);
  const [canBuzz, setCanBuzz] = useState(false);
  const [signalArrivedTime, setSignalArrivedTime] = useState(null);
  const [buzzerWinnerId, setBuzzerWinnerId] = useState(null);
  const [buzzerWinnerReactionTime, setBuzzerWinnerReactionTime] = useState(null);
  const [revealedQuestions, setRevealedQuestions] = useState(new Set());
  const [buzzTimerKey, setBuzzTimerKey] = useState(0); // Key to reset timer on new question
  const [answerTimerKey, setAnswerTimerKey] = useState(0); // Key for answer phase timer
  const [buzzTimedOut, setBuzzTimedOut] = useState(false); // Show timeout view with answer
  const [hasContinued, setHasContinued] = useState(false); // Player clicked Continue
  const [_waitingForOthers, setWaitingForOthers] = useState(false); // Waiting for other players to continue
  const [correctAnswerReveal, setCorrectAnswerReveal] = useState(null); // Show correct answer to all after scoring
  const [hasSkipped, setHasSkipped] = useState(false); // Player clicked "I Don't Know"
  /* The room's pass row: who has passed on this clue since the buzzers last
     opened, and who has already had their shot at it. */
  const [passedIds, setPassedIds] = useState([]);
  const [answeredIds, setAnsweredIds] = useState([]);
  const [hasAlreadyBuzzed, setHasAlreadyBuzzed] = useState(false); // Player already buzzed (wrong answer) this question
  /* A typed response the server called close: one more go. And the last
     response typed, which the room is shown with its verdict. */
  const [answerClose, setAnswerClose] = useState(0); // close verdicts this turn
  const [saidNote, setSaidNote] = useState(null); // { playerId, said, correct, timeout, points }
  const [ddTimerKey, setDdTimerKey] = useState(0);
  // The Daily Double clock's length once it has restarted; null is the first go.
  const [ddClockMs, setDdClockMs] = useState(null);
  // A clip is playing, and the buzzer opens when it has.
  const [buzzWaiting, setBuzzWaiting] = useState(false);
  const hasAlreadyBuzzedRef = useRef(false);

  // Category re-roll state
  const [remainingRolls, setRemainingRolls] = useState(5);
  const [regeneratingIndex, setRegeneratingIndex] = useState(null);

  // Question suggestion state (non-pickers)
  const [suggestions, setSuggestions] = useState({});

  // Daily Double state
  const [isDailyDouble, setIsDailyDouble] = useState(false);
  const [dailyDoubleWager, setDailyDoubleWager] = useState(0);
  const [dailyDoublePhase, setDailyDoublePhase] = useState(null); // 'wager' | 'question' | null
  const [dailyDoubleOwnerId, setDailyDoubleOwnerId] = useState(null);
  const [currentRound, setCurrentRound] = useState(1);

  // Final Jeopardy state
  const [finalJeopardyData, setFinalJeopardyData] = useState(null); // { category, clue, answer }
  const [fjPhase, setFjPhase] = useState(null); // 'category' | 'wager' | 'clue' | 'reveal' | null
  const [fjWager, setFjWager] = useState(0);
  const [fjAnswer, setFjAnswer] = useState('');
  // The podium drawing that goes with it: shown to the room at the reveal, never graded.
  const [fjSketch, setFjSketch] = useState(null);
  const [fjWagerSubmitted, setFjWagerSubmitted] = useState(false);
  const [fjAnswerSubmitted, setFjAnswerSubmitted] = useState(false);
  const [fjResults, setFjResults] = useState(null); // Array of { playerId, playerName, wager, answer, correct, finalScore }

  // Host Mode state (for hosted games where roomType === 'host')
  const [hostBuzzerOpen, setHostBuzzerOpen] = useState(false);
  const [hostAnswerWindowOpen, setHostAnswerWindowOpen] = useState(false);
  const [playerHasSubmitted, setPlayerHasSubmitted] = useState(false);
  const [mcCorrectIndex, setMcCorrectIndex] = useState(null);
  const [typedAnswersForHost, setTypedAnswersForHost] = useState([]);
  const [submittedPlayerIds, setSubmittedPlayerIds] = useState([]); // who has answered this clue
  const [answerFeedbackResult, setAnswerFeedbackResult] = useState(null); // true=correct, false=incorrect, null=hidden

  /* The few seconds a response stays up once a clue is settled, and the
     Final Jeopardy category's moment on screen. Held so a new clue, a new
     round or leaving the page can cancel them: left running, a reveal's
     timer cleared whatever clue had come up in the meantime. */
  const revealTimer = useRef(null);
  const fjIntroTimer = useRef(null);
  const cancelReveal = useCallback(() => {
    clearTimeout(revealTimer.current);
    revealTimer.current = null;
  }, []);
  const afterReveal = useCallback((fn) => {
    clearTimeout(revealTimer.current);
    revealTimer.current = setTimeout(() => {
      revealTimer.current = null;
      fn();
    }, 3000);
  }, []);
  useEffect(() => () => {
    clearTimeout(revealTimer.current);
    clearTimeout(fjIntroTimer.current);
  }, []);

  /* Put the screen back the way the room has it, after a reload, a dropped
     connection, a late join or a rejoin by the code. What that means is
     worked out in resumeGame.js; this only applies it. */
  const applyResume = useCallback((result) => {
    const view = resumeView(result);
    if (result.hostPlan) {
      hostRound2.current = result.hostPlan.round2 ?? null;
      hostFinal.current = result.hostPlan.finalJeopardy ?? null;
      hostDailyDoubles.current = result.hostPlan.dailyDoubles ?? null;
    }
    if (view.categories) setLocalCategories(view.categories);
    if (view.questions) {
      setLocalQuestions(view.questions);
      setRevealedQuestions(new Set(view.revealed));
      // A host whose board was handed over can still start the game.
      if (view.phase === 'lobby' && result.isHost) setQuestionsReady(true);
    }
    /* The lobby is also where a page starts, and the steps of setting a game
       up are not kept by the server, so a reconnect that says "not started"
       leaves the screen where it is. */
    if (view.phase === 'lobby') return;

    cancelReveal();
    setCorrectAnswerReveal(null);
    if (view.currentPickerId) setCurrentPickerId(view.currentPickerId);
    setCurrentRound(view.currentRound);
    setCurrentQuestion(view.currentQuestion);
    setShowAnswer(false);
    setBuzzerWinnerId(view.buzzerWinnerId);
    setHostBuzzerOpen(view.hostBuzzerOpen);
    setHostAnswerWindowOpen(view.hostAnswerWindowOpen);
    setPlayerHasSubmitted(view.hasSubmitted);
    setHasAlreadyBuzzed(view.hasAlreadyBuzzed);
    hasAlreadyBuzzedRef.current = view.hasAlreadyBuzzed;
    setHasSkipped(view.hasSkipped);
    setPassedIds(view.passedIds ?? []);
    setAnsweredIds(view.answeredIds ?? []);
    setBuzzTimedOut(view.buzzTimedOut);
    setHasContinued(view.hasContinued);
    setCanBuzz(view.canBuzz);
    if (view.canBuzz) {
      setSignalArrivedTime(Date.now());
      setBuzzTimerKey((k) => k + 1);
    }
    setIsDailyDouble(view.dailyDouble.phase !== null);
    setDailyDoublePhase(view.dailyDouble.phase);
    setDailyDoubleWager(view.dailyDouble.wager);
    setDailyDoubleOwnerId(view.dailyDouble.ownerId);
    if (view.finalJeopardy) {
      setFinalJeopardyData(view.finalJeopardy.data);
      setFjPhase(view.finalJeopardy.phase);
      setFjWager(view.finalJeopardy.wager);
      setFjWagerSubmitted(view.finalJeopardy.wagerSubmitted);
      setFjAnswerSubmitted(view.finalJeopardy.answerSubmitted);
      setFjResults(view.finalJeopardy.results);
    }
    setPhase(view.phase);
  }, [cancelReveal]);

  const isHostMode = roomType === 'host';

  /* Where the player with the board is pointing: theirs to report, everyone
     else's to see (hooks/usePickerPresence.js). In a hosted room the board
     is the host's. */
  const { pointer: pickerPointer, point: pointAtBoard } = usePickerPresence({
    roomCode,
    subscribe,
    isConnected,
    holderId: isHostMode ? (players.find((p) => p.isHost)?.id ?? null) : currentPickerId,
    myId: currentPlayerId,
    active: phase === 'playing' && !currentQuestion,
    players,
    revealed: revealedQuestions,
  });
  // Read inside the socket effect, which deliberately does not re-subscribe on
  // every render.
  const isHostModeRef = useRef(isHostMode);
  isHostModeRef.current = isHostMode;
  const answerMode = settings?.answerMode || 'verbal';
  const projectorMode = settings?.projectorMode || false;

  // Handle settings change (host only)
  const handleSettingsChange = (newSettings) => {
    if (!isHost) return;
    updateSettings(newSettings);
    socketClient.emit('room:update-settings', { roomCode, settings: newSettings });
  };

  // Store room code for reconnection on page reload
  useEffect(() => {
    if (roomCode) {
      localStorage.setItem('jeopardy_current_room', roomCode);
    }
  }, [roomCode]);

  // Handle navigation state from HostPage (pre-set questions)
  useEffect(() => {
    if (location.state?.hostModeQuestions) {
      const {
        categories: hostCategories, questions: hostQuestions,
        round2, finalJeopardy, dailyDoubles,
      } = location.state.hostModeQuestions;
      setLocalCategories(hostCategories);
      setLocalQuestions(hostQuestions);
      /* The host wrote these too. Held so Double Jeopardy is not commissioned
         from a model halfway through somebody's game, and Final Jeopardy is
         not one of five hardcoded clues about Moby Dick. */
      hostRound2.current = round2 ?? null;
      hostFinal.current = finalJeopardy ?? null;
      hostDailyDoubles.current = dailyDoubles ?? null;
      setQuestionsReady(true);
      // Clear the state to prevent re-triggering on refresh
      window.history.replaceState({}, document.title);
    }
  }, [location.state]);

  // Handle a late join or a rejoin — restore game state from navigation state
  useEffect(() => {
    if (location.state?.lateJoin && location.state?.gameState) {
      const { gameState, status } = location.state;
      applyResume({ gameState, status: status ?? 'in_progress' });
      window.history.replaceState({}, document.title);
    }
  }, [location.state, applyResume]);

  /* Rejoin the room on every connect while this page is up: after a reload,
     and after a dropped connection too. A connection that comes back is a new
     socket the room has never heard of, and the page used to rejoin only when
     it had no players yet, i.e. after a reload. Anyone whose connection
     blipped mid-game carried on looking at a game that had stopped talking
     to them. */
  useEffect(() => {
    if (!isConnected || !roomCode) return;

    // Skip the first one after a fresh join: the join flow has already
    // seated the socket and set the players in the store.
    const freshJoin = sessionStorage.getItem('jeopardy_fresh_join');
    if (freshJoin) {
      sessionStorage.removeItem('jeopardy_fresh_join');
      return;
    }
    if (localStorage.getItem('jeopardy_current_room') !== roomCode) return;

    let current = true;
    setIsReconnecting(true);
    socketClient.reconnectToRoom(roomCode)
      .then((result) => {
        if (!current) return;
        const room = useRoomStore.getState();
        if (result.players) room.setPlayers(result.players);
        if (result.settings) room.updateSettings(result.settings);
        if (result.isHost !== undefined) room.setIsHost(result.isHost);
        if (result.type) room.setRoomType(result.type);
        room.setBoard(result.board);
        applyResume(result);
      })
      .catch((err) => {
        console.log('Reconnection failed:', err.message);
        // Clear stored room if reconnection failed
        if (current) localStorage.removeItem('jeopardy_current_room');
      })
      .finally(() => setIsReconnecting(false));
    return () => { current = false; };
  }, [isConnected, roomCode, applyResume]);

  // Subscribe to game events
  useEffect(() => {
    if (!isConnected || !roomCode) return;

    // Settings updated by host
    const unsubSettingsUpdated = subscribe('room:settings-updated', ({ settings: newSettings }) => {
      updateSettings(newSettings);
    });

    // The host chose a community board for the room, or put it back.
    const unsubBoardSet = subscribe('room:board-set', ({ board } = {}) => {
      useRoomStore.getState().setBoard(board);
    });

    // Player reconnected after page reload
    const unsubPlayerReconnected = subscribe('room:player-reconnected', ({ playerId, displayName }) => {
      console.log(`Player ${displayName} reconnected`);
      // Update player's connected status
      useRoomStore.getState().updatePlayer(playerId, { isConnected: true });
    });

    // Host starts setup - everyone sees the setup screen
    const unsubSetupStarted = subscribe('game:setup-started', () => {
      setPhase('setup');
    });

    // Host selected a genre - sync to non-hosts
    const unsubGenreSelected = subscribe('game:genre-selected', ({ genre }) => {
      setGenre(genre);
    });

    // Categories set by host - everyone moves to category edit phase
    const unsubCategoriesSet = subscribe('game:categories-set', ({ categories }) => {
      setLocalCategories(categories);
      setPhase('categoryEdit');
    });

    // Host edits a category - sync to non-hosts in real-time
    const unsubCategoryEdited = subscribe('game:category-edited', ({ index, value }) => {
      setLocalCategories(prev => {
        const updated = [...prev];
        updated[index] = value;
        return updated;
      });
    });

    // Questions ready, game starting
    const unsubQuestionsReady = subscribe('game:questions-ready', ({ questions, categories, firstPickerId }) => {
      setLocalCategories(categories);
      setLocalQuestions(questions);
      setCurrentPickerId(firstPickerId);
      setPhase('playing');
    });

    // Question selected by picker
    const unsubQuestionSelected = subscribe('game:question-selected', ({ categoryIndex, pointIndex, question, isDailyDouble: isDD }) => {
      // Merge with local question data to preserve media fields if server didn't send them
      const localQuestion = questionsRef.current[categoryIndex]?.[pointIndex];
      // The last clue's response is done with: its timer must not clear this one.
      cancelReveal();
      setCorrectAnswerReveal(null);
      setAnswerClose(0);
      setSaidNote(null);
      setCurrentQuestion({ ...localQuestion, ...question, categoryIndex, pointIndex });
      setRevealedQuestions(prev => new Set([...prev, `${categoryIndex}-${pointIndex}`]));
      setShowAnswer(false);
      setSuggestions({});
      // Reset continue states for new question
      setHasContinued(false);
      setWaitingForOthers(false);
      setBuzzTimedOut(false);
      setHasSkipped(false);
      setPassedIds([]);
      setAnsweredIds([]);
      setHasAlreadyBuzzed(false);
      hasAlreadyBuzzedRef.current = false;
      setTypedAnswersForHost([]);
      setSubmittedPlayerIds([]);
      setPlayerHasSubmitted(false);
      setMcCorrectIndex(null);

      if (isDD) {
        // Daily Double - show wager modal to picker, announcement to others
        setIsDailyDouble(true);
        setDailyDoublePhase('wager');
        setCanBuzz(false);
        setBuzzerWinnerId(null);
        // TTS will be triggered when wager is confirmed
      } else {
        setIsDailyDouble(false);
        setDailyDoublePhase(null);
        setBuzzerWinnerId(null);
        setBuzzTimerKey(prev => prev + 1);

        // In a host-run room the buzzer stays shut until the host opens it, so
        // the clue can be read aloud first. Arming it here let a player buzz
        // early: the server rejected the buzz, but the client had already
        // marked them as having used their turn, locking them out of the clue.
        /* And in any room, a clip plays before anyone rings in: the server
           holds the buzzer shut until it has, and says when it opens. */
        if (!isHostModeRef.current && clipWaitMs({ ...localQuestion, ...question })) {
          setCanBuzz(false);
          setBuzzWaiting(true);
        } else if (!isHostModeRef.current) {
          setBuzzWaiting(false);
          setSignalArrivedTime(Date.now());
          setCanBuzz(true);
        } else {
          setCanBuzz(false);
        }
      }
    });

    // Someone passed: the whole room sees it on the pass row.
    const unsubPlayerSkipped = subscribe('game:player-skipped', ({ playerId }) => {
      setPassedIds((ids) => (ids.includes(playerId) ? ids : [...ids, playerId]));
    });

    // The clip has played: the buzzer is open, and its clock starts now.
    const unsubBuzzerOpened = subscribe('game:buzzer-opened', () => {
      setBuzzWaiting(false);
      setSignalArrivedTime(Date.now());
      setCanBuzz(!hasAlreadyBuzzedRef.current);
      setBuzzTimerKey((k) => k + 1);
    });

    // Someone buzzed first
    const unsubBuzzerWinner = subscribe('game:buzzer-winner', ({ playerId, reactionTime }) => {
      // Their buzz took back any pass, and this clue is theirs to answer now.
      setAnsweredIds((ids) => (ids.includes(playerId) ? ids : [...ids, playerId]));
      setPassedIds((ids) => ids.filter((id) => id !== playerId));
      if (playerId === currentPlayerId) setHasSkipped(false);
      setAnswerClose(0);
      setSaidNote(null);
      setBuzzerWinnerId(playerId);
      setBuzzerWinnerReactionTime(reactionTime);  // Store reaction time to display
      setCanBuzz(false);
      setBuzzTimedOut(false);  // Server is authoritative — clear any local timeout
      /* Buzzing in and losing the race is not a turn: the server only counts
         the winner as having had their shot. This page used to keep the loser
         marked as buzzed, so when the winner missed, the server opened the
         clue to them again and their buzzer stayed off. */
      if (playerId !== currentPlayerId) {
        setHasAlreadyBuzzed(false);
        hasAlreadyBuzzedRef.current = false;
      }
      // Reset answer timer for buzzer winner
      setAnswerTimerKey(prev => prev + 1);
    });

    // Answer result
    const unsubAnswerResult = subscribe('game:answer-result', ({ playerId, correct, newScore, nextPickerId, canBuzzAgain, correctAnswer, said, timeout }) => {
      /* The verdict, for everyone in the room at once: who, what they said
         (or that the clock ran out), and what it was worth. */
      if (said !== undefined || timeout) {
        setSaidNote({
          playerId, said: said ?? '', correct, timeout: Boolean(timeout),
          points: currentQuestionRef.current?.points ?? 0,
        });
      }
      // Update player score in room store
      if (playerId) {
        useRoomStore.getState().updatePlayerScore(playerId, newScore);
      }

      // Everyone hears the outcome, the way the studio does; running out of
      // time has its own sound rather than a wrong answer's.
      if (correct) {
        audioRef.current.playCorrect();
      } else if (timeout) {
        audioRef.current.playTimeUp();
      } else {
        audioRef.current.playWrong();
      }

      if (correct) {
        setBuzzerWinnerId(null);
        setCanBuzz(false);
        // Show correct answer to all for 3 seconds before returning to board
        if (correctAnswer) {
          setCorrectAnswerReveal(correctAnswer);
          afterReveal(() => {
            setCorrectAnswerReveal(null);
            setCurrentPickerId(nextPickerId);
            setCurrentQuestion(null);
          });
        } else {
          setCurrentPickerId(nextPickerId);
          setCurrentQuestion(null);
        }
      } else if (canBuzzAgain) {
        // Wrong answer, others can buzz (but not the player who already buzzed)
        setBuzzerWinnerId(null);
        setSignalArrivedTime(Date.now());
        setCanBuzz(!hasAlreadyBuzzedRef.current); // Use ref for current value (closure would be stale)
        setShowAnswer(false);
        // The buzzers open again, and the server starts the passes over with them.
        setHasSkipped(false);
        setPassedIds([]);
        setBuzzTimerKey(prev => prev + 1);
      } else {
        // No one left to buzz, show correct answer then move on
        setBuzzerWinnerId(null);
        if (correctAnswer) {
          setCorrectAnswerReveal(correctAnswer);
          afterReveal(() => {
            setCorrectAnswerReveal(null);
            setCurrentPickerId(nextPickerId);
            setCurrentQuestion(null);
          });
        } else {
          setCurrentPickerId(nextPickerId);
          setCurrentQuestion(null);
        }
      }
    });

    // The typed response was nearly right: one more go.
    // With a fresh clock for the second go, which the server set too.
    const unsubAnswerClose = subscribe('game:answer-close', () => {
      setAnswerClose((n) => n + 1);
      setAnswerTimerKey((k) => k + 1);
      setDdTimerKey((k) => k + 1);
    });

    /* The pick moved because whoever held it left, or dropped and did not
       come back in time. */
    const unsubPickerChanged = subscribe('game:picker-changed', ({ nextPickerId }) => {
      setCurrentPickerId(nextPickerId);
    });

    // Question suggestions from non-pickers
    const unsubQuestionSuggested = subscribe('game:question-suggested', ({ suggestions: newSuggestions }) => {
      setSuggestions(newSuggestions);
    });

    // Buzz timeout - no one buzzed in time (server-driven)
    const unsubBuzzTimeout = subscribe('game:buzz-timeout-result', ({ nextPickerId, question }) => {
      /* The clue is over, so the response comes with it. A room whose players
         were never sent it has nothing else to show. */
      if (question?.question) setCurrentQuestion((q) => q && { ...q, question: question.question });
      // Don't clear currentQuestion yet - show timeout view with answer first
      setBuzzerWinnerId(null);
      setCanBuzz(false);
      setBuzzTimedOut(true);
      setHasContinued(false);
      setWaitingForOthers(false);
      setCurrentPickerId(nextPickerId);
    });

    // All players clicked Continue - return to board
    const unsubAllContinued = subscribe('game:all-continued', ({ nextPickerId }) => {
      setBuzzTimedOut(false);
      setCurrentQuestion(null);
      setHasContinued(false);
      setWaitingForOthers(false);
      setCurrentPickerId(nextPickerId);
    });

    // Answer revealed by buzzer winner (broadcast to all players)
    const unsubAnswerRevealed = subscribe('game:answer-revealed', () => {
      setShowAnswer(true);
    });

    // Daily Double wager confirmed - show question to everyone
    const unsubDDWagerConfirmed = subscribe('game:daily-double-wager-confirmed', ({ wager, playerId }) => {
      setDailyDoubleWager(wager);
      setDailyDoublePhase('question');
      /* Who it belongs to. In a hosted room the host names them, so this is the
         only way the screens learn whose wager is riding on the clue. */
      if (playerId) setDailyDoubleOwnerId(playerId);
      setDdClockMs(null);
    });

    /* The Daily Double's clock started again (a close spelling gets a fresh
       go), on every screen in the room, so they all show the same time left. */
    const unsubDDClock = subscribe('game:daily-double-clock', ({ ms }) => {
      setDdClockMs(ms);
      setDdTimerKey((k) => k + 1);
    });

    // Daily Double result - update scores and reset
    const unsubDDResult = subscribe('game:daily-double-result', ({ playerId, correct, newScore, nextPickerId, correctAnswer, said, wager, timeout }) => {
      if (correct) {
        audioRef.current.playCorrect();
      } else if (timeout) {
        audioRef.current.playTimeUp();
      } else {
        audioRef.current.playWrong();
      }
      // Update player score
      useRoomStore.getState().updatePlayerScore(playerId, newScore);

      /* The response, for the three seconds a clue's is shown: only the
         player with the Daily Double saw it otherwise, and in quickplay not
         even they did. A hosted room's host judges aloud and moves on. */
      if (correctAnswer && !isHostModeRef.current) {
        if (said !== undefined || timeout) {
          setSaidNote({ playerId, said: said ?? '', correct, timeout: Boolean(timeout), points: wager ?? 0 });
        }
        setIsDailyDouble(false);
        setDailyDoublePhase(null);
        setDailyDoubleWager(0);
        setDailyDoubleOwnerId(null);
        setCorrectAnswerReveal(correctAnswer);
        afterReveal(() => {
          setCorrectAnswerReveal(null);
          setCurrentQuestion(null);
          setCurrentPickerId(nextPickerId);
        });
        return;
      }
      // Reset Daily Double state
      setIsDailyDouble(false);
      setDailyDoublePhase(null);
      setDailyDoubleWager(0);
      setDailyDoubleOwnerId(null);
      setCurrentQuestion(null);
      setCurrentPickerId(nextPickerId);
    });

    // Round 1 ended - show transition screen
    const unsubRoundEnd = subscribe('game:round-ended', () => {
      setPhase('roundEnd');
    });

    // Round 2 starting - new questions
    const unsubRound2Start = subscribe('game:round-2-started', ({ questions: newQuestions, categories: newCategories, firstPickerId }) => {
      cancelReveal();
      setCorrectAnswerReveal(null);
      setLocalCategories(newCategories);
      setLocalQuestions(newQuestions);
      setCurrentPickerId(firstPickerId);
      setCurrentRound(2);
      setRevealedQuestions(new Set());
      setCurrentQuestion(null);
      setPhase('playing');
    });

    // Final Jeopardy - Category reveal. The clue and the response arrive
    // later, with the events that show them.
    const unsubFJStart = subscribe('game:final-jeopardy-started', ({ category }) => {
      setFinalJeopardyData({ category, clue: null, answer: null, media: null });
      setFjPhase('category');
      setFjWager(0);
      setFjAnswer('');
      setFjSketch(null);
      setFjWagerSubmitted(false);
      setFjAnswerSubmitted(false);
      setFjResults(null);
      setPhase('finalJeopardy');

      // Auto-transition to wager phase after 3 seconds, unless the round has
      // already moved past it by then.
      clearTimeout(fjIntroTimer.current);
      fjIntroTimer.current = setTimeout(() => {
        setFjPhase((current) => (current === 'category' ? 'wager' : current));
      }, 3000);
    });

    // Final Jeopardy - Show clue (all wagers in)
    const unsubFJShowClue = subscribe('game:fj-show-clue', ({ clue, media } = {}) => {
      setFinalJeopardyData((fj) => fj && { ...fj, clue, media: media ?? null });
      setFjPhase('clue');
    });

    // Final Jeopardy - Reveal results
    const unsubFJReveal = subscribe('game:fj-reveal', ({ results, answer }) => {
      setFinalJeopardyData((fj) => fj && { ...fj, answer });
      setFjResults(results);
      setFjPhase('reveal');
      // Update all player scores
      results.forEach(result => {
        useRoomStore.getState().updatePlayerScore(result.playerId, result.finalScore);
      });
    });

    // Game ended
    const unsubGameEnded = subscribe('game:ended', () => {
      setPhase('finished');
    });

    // HOST MODE EVENTS

    // Host opened buzzer (verbal mode)
    const unsubHostBuzzerOpened = subscribe('host:buzzer-opened', (payload) => {
      setHostBuzzerOpen(true);
      setPlayerHasSubmitted(false);
      setSignalArrivedTime(Date.now());
      /* handleBuzz, which the projector controller rings through, will not
         send without canBuzz, and nothing set it in a hosted room: on a
         projector with spoken answers nobody could ever buzz. Not for a
         player who has already had their go at this clue. */
      setCanBuzz(!hasAlreadyBuzzedRef.current);
      // The player holding the buzz left; nobody holds it now.
      if (payload?.buzzReleased) {
        setBuzzerWinnerId(null);
        setBuzzerWinnerReactionTime(null);
      }
    });

    // Host closed buzzer
    const unsubHostBuzzerClosed = subscribe('host:buzzer-closed', () => {
      setHostBuzzerOpen(false);
      setCanBuzz(false);
    });

    // Host opened answer window (typed/MC modes)
    const unsubHostAnswerWindowOpened = subscribe('host:answer-window-opened', () => {
      setHostAnswerWindowOpen(true);
      setPlayerHasSubmitted(false);
    });

    // Host closed answer window
    const unsubHostAnswerWindowClosed = subscribe('host:answer-window-closed', () => {
      setHostAnswerWindowOpen(false);
    });

    // Host judged an answer
    const unsubHostAnswerJudged = subscribe('host:answer-judged', ({ playerId, correct, newScore, nextPickerId, questionClosed, canBuzzAgain }) => {
      useRoomStore.getState().updatePlayerScore(playerId, newScore);
      // Show full-screen feedback if this judgment is about the current player
      if (playerId === currentPlayerId) {
        setAnswerFeedbackResult(correct);
      }
      // Drop the judged player from the host's pending list.
      setTypedAnswersForHost(prev => prev.filter(a => a.playerId !== playerId));

      // In typed/MC modes the host judges each submission in turn, so the clue
      // stays up until the server says every answer has been handled.
      if (questionClosed) {
        setCurrentQuestion(null);
        setBuzzerWinnerId(null);
        setBuzzerWinnerReactionTime(null);  // Reset reaction time for next question
        setPlayerHasSubmitted(false);  // Reset player's "you buzzed" state for next question
        setHostAnswerWindowOpen(false);
        setTypedAnswersForHost([]);
        setSubmittedPlayerIds([]);
        clearHostModeAnswers();
      }
      /* Wrong in verbal mode, with people left who have not buzzed: the clue
         stays up and the buzzer reopens for them. Only the person who just
         answered is cleared, so the host's screen goes back to waiting rather
         than sitting on a verdict about somebody already judged. */
      if (canBuzzAgain) {
        setBuzzerWinnerId(null);
        setBuzzerWinnerReactionTime(null);
        setHostBuzzerOpen(true);
        setPlayerHasSubmitted(false);
      }

      if (correct && nextPickerId) {
        setCurrentPickerId(nextPickerId);
      }
    });

    /* Host corrected a score by hand. Nothing listened for this, so an
       adjustment reached the server and changed nothing on screen until the
       next judged answer happened to redraw the number. */
    const unsubHostScoreOverridden = subscribe('host:score-overridden', ({ playerId, newScore }) => {
      useRoomStore.getState().updatePlayerScore(playerId, newScore);
    });

    // Host skipped question
    const unsubHostQuestionSkipped = subscribe('host:question-skipped', ({ nextPickerId }) => {
      setCurrentQuestion(null);
      setCurrentPickerId(nextPickerId);
      setBuzzerWinnerId(null);
      setBuzzerWinnerReactionTime(null);  // Reset reaction time for next question
      setPlayerHasSubmitted(false);  // Reset player's "you buzzed" state for next question
      setHostAnswerWindowOpen(false);
      setTypedAnswersForHost([]);
      setSubmittedPlayerIds([]);
      clearHostModeAnswers();
    });

    // Typed answers update for host view
    const unsubTypedAnswersUpdate = subscribe('host:typed-answers-update', ({ answers }) => {
      setTypedAnswersForHost(answers);
    });

    // A player locked in an answer. The answer itself stays private; this is
    // only so the host can see who is still outstanding.
    const markSubmitted = ({ playerId }) => {
      setSubmittedPlayerIds(prev => (prev.includes(playerId) ? prev : [...prev, playerId]));
    };
    const unsubAnswerSubmitted = subscribe('player:answer-submitted', markSubmitted);
    const unsubMCSelected = subscribe('player:mc-selected', markSubmitted);

    // MC results (auto-scored)
    const unsubMCResults = subscribe('game:mc-results', ({ results, correctIndex, nextPickerId }) => {
      setMcCorrectIndex(correctIndex);
      // Update all player scores and show feedback for current player
      results.forEach(result => {
        useRoomStore.getState().updatePlayerScore(result.playerId, result.newScore);
        if (result.playerId === currentPlayerId) {
          setAnswerFeedbackResult(result.correct);
        }
      });
      // After a delay, clear and move on
      afterReveal(() => {
        setMcCorrectIndex(null);
        setCurrentQuestion(null);
        setCurrentPickerId(nextPickerId);
        setHostAnswerWindowOpen(false);
        clearHostModeAnswers();
      });
    });

    // Auto-grade results
    const unsubAutoGradeResults = subscribe('game:auto-grade-results', ({ results }) => {
      // Store results for host to review
      results.forEach(result => {
        useRoomStore.getState().setAutoGradeResult(result.playerId, {
          isCorrect: result.isCorrect,
          confidence: result.confidence
        });
      });
    });

    // Player was kicked
    // Host media playback control (synced to players)
    const unsubMediaControl = subscribe('host:media-control', ({ action }) => {
      // Dispatch a custom DOM event that MediaClueDisplay/YouTubePlayer can listen to
      window.dispatchEvent(new CustomEvent('media-control', { detail: { action } }));
    });

    const unsubPlayerKicked = subscribe('host:player-kicked', ({ playerId }) => {
      useRoomStore.getState().removePlayer(playerId);
      // If current player was kicked, redirect to menu
      if (playerId === currentPlayerId) {
        navigate('/menu');
      }
    });

    return () => {
      unsubSettingsUpdated();
      unsubPlayerReconnected();
      unsubSetupStarted();
      unsubBoardSet();
      unsubBuzzerOpened();
      unsubPlayerSkipped();
      unsubGenreSelected();
      unsubCategoriesSet();
      unsubCategoryEdited();
      unsubQuestionsReady();
      unsubQuestionSelected();
      unsubBuzzerWinner();
      unsubAnswerResult();
      unsubPickerChanged();
      unsubAnswerClose();
      unsubQuestionSuggested();
      unsubBuzzTimeout();
      unsubAllContinued();
      unsubAnswerRevealed();
      unsubDDWagerConfirmed();
      unsubDDClock();
      unsubDDResult();
      unsubRoundEnd();
      unsubRound2Start();
      unsubFJStart();
      unsubFJShowClue();
      unsubFJReveal();
      unsubGameEnded();
      // Host mode unsubscribes
      unsubHostBuzzerOpened();
      unsubHostBuzzerClosed();
      unsubHostAnswerWindowOpened();
      unsubHostAnswerWindowClosed();
      unsubHostAnswerJudged();
      unsubHostScoreOverridden();
      unsubHostQuestionSkipped();
      unsubTypedAnswersUpdate();
      unsubAnswerSubmitted();
      unsubMCSelected();
      unsubMCResults();
      unsubAutoGradeResults();
      unsubPlayerKicked();
      unsubMediaControl();
    };
  }, [isConnected, roomCode, subscribe, updateSettings, currentPlayerId, navigate, clearHostModeAnswers, afterReveal, cancelReveal]);

  // Check if all questions revealed - handle round transition
  // Only check when no question is currently active (so last question can be played)
  useEffect(() => {
    /* A quickplay table is run by the server, which moves the game on itself
       when the board is cleared. Nobody at the table is host, so the guarded
       branches below never fired, but the unguarded game:end did: every
       player ended the game the moment the last clue closed, before Final
       Jeopardy could start. */
    if (roomType === 'quickplay') return;
    if (phase === 'playing' && questions.length > 0 && !currentQuestion) {
      const totalQuestions = questions.length * (questions[0]?.length || 0);
      if (revealedQuestions.size >= totalQuestions) {
        // Check if we should go to round 2
        /* A community board is the one round its author wrote, and its own
           Final or none: no Double Jeopardy, and no stock clue in its name. */
        /* An episode has its own Double Jeopardy round, which the server deals. */
        const oneRound = Boolean(roomBoard) && !(roomBoard.rounds > 1);
        if (currentRound === 1 && settings?.enableDoubleJeopardy && isHost && !oneRound) {
          // Host triggers round 2
          socketClient.emit('game:round-end', { roomCode, round: 1 });
        } else if (currentRound === 2 || !settings?.enableDoubleJeopardy || oneRound) {
          // Game over - check for Final Jeopardy
          if (settings?.enableFinalJeopardy && isHost && (!roomBoard || roomBoard.hasFinal)) {
            socketClient.emit('game:start-final-jeopardy', {
              roomCode,
              /* The host's own final, when they wrote one. Without it the
                 server falls back to five hardcoded clues that have nothing
                 to do with the game just played. */
              finalJeopardy: hostFinal.current ?? undefined,
            });
          } else {
            socketClient.emit('game:end', { roomCode });
          }
        }
      }
    }
  }, [revealedQuestions, questions, phase, roomCode, currentRound, settings, isHost, currentQuestion, roomType, roomBoard]);

  /* The local record of a room game, written once when the standings appear.

     The archive itself is written by the server at game:end from its own
     scores, for every player who is signed in; nothing here posts a score, so
     nothing here can post a better one. This is the copy a visitor without an
     account keeps, and the number the pages fall back to when the server is
     out of reach. The host of a hosted room ran the game rather than playing
     it and has nothing to record. */
  const recorded = useRef(false);
  useEffect(() => {
    if (phase !== 'finished' || recorded.current) return;
    if (isHostMode && isHost) return;
    const me = players.find((p) => p.id === currentPlayerId);
    if (!me) return;
    recorded.current = true;

    const scores = players
      .filter((p) => !(isHostMode && p.isHost))
      .map((p) => p.score || 0);
    const top = scores.length ? Math.max(...scores) : 0;
    const myScore = me.score || 0;

    updateStats({ score: myScore, won: myScore === top, questionsCorrect: 0, questionsTotal: 0 });
    addHighscore({
      score: myScore,
      genre: genre || null,
      categories: categories.map((c) => (typeof c === 'string' ? c : c?.name)).filter(Boolean),
      mode: roomType || 'multiplayer',
      rounds: currentRound,
    });
  }, [phase, players, currentPlayerId, isHostMode, isHost, genre, categories, roomType, currentRound, updateStats, addHighscore]);

  const handleLeave = () => {
    // Clear stored room so we don't try to reconnect
    localStorage.removeItem('jeopardy_current_room');
    leaveRoom(roomCode);
    resetRoom();
    navigate('/menu');
  };

  /* "End the game" on the host's screen ends it for everyone: the room is
     told and the game archived, then the host leaves. It used to only leave,
     and the players were left looking at a clue nobody would ever judge. */
  const handleEndHostedGame = () => {
    socketClient.emit('game:end', { roomCode });
    handleLeave();
  };

  const handleKickPlayer = (playerId) => {
    if (confirm('Are you sure you want to remove this player?')) {
      socketClient.emit('host:kick-player', { roomCode, playerId });
    }
  };

  const handleToggleReady = () => {
    const newReady = !isReady;
    setIsReady(newReady);
    setReady(roomCode, newReady);
  };

  // Host starts setup
  const handleStartSetup = () => {
    socketClient.emit('game:start-setup', { roomCode });
    setPhase('setup');
  };

  // Host deals the community board the room was lent. The server has it.
  const handleStartBoard = () => {
    socketClient.emit('game:start-board', { roomCode });
  };

  // Host deals the room a real episode: a day from the archive, or a random one.
  const handlePickEpisode = (episode) => {
    if (pickingBoard) return;
    setPickingBoard(true);
    setBoardError(null);
    socketClient.setRoomEpisode(roomCode, episode)
      .then(({ board }) => useRoomStore.getState().setBoard(board))
      .catch((err) => setBoardError(err.message || 'Could not deal that episode.'))
      .finally(() => setPickingBoard(false));
  };

  // Host puts the room back to questions written for it.
  const handleClearBoard = () => {
    socketClient.setRoomBoard(roomCode, null)
      .then(({ board }) => useRoomStore.getState().setBoard(board))
      .catch((err) => setError(err.message));
  };

  // Host starts game directly (when questions are pre-loaded from HostPage)
  const handleStartHostGame = () => {
    // Broadcast questions to all players and start game directly
    socketClient.emit('game:set-questions', {
      roomCode,
      questions,
      categories,
      firstPickerId: currentPlayerId, // Host picks first in host mode
      /* Where the host marked them while writing the board. Without this the
         server placed round one's at random here, overwriting the ones the
         host had already sent. */
      dailyDoubles: hostDailyDoubles.current,
    });
    setCurrentPickerId(currentPlayerId);
    /* The buzzer is deliberately NOT opened here. There is no clue yet, so
       there is nothing to buzz on, and the server closes the buzz window again
       the moment one is picked. Opening it at the start left the host's screen
       claiming the buzzer was open while the server refused every buzz, for
       the whole first clue of every game. The server opens it a few seconds
       after each clue goes up, and the host can open it early. */
    setPhase('playing');
  };

  // Host generates categories
  const handleGenerateCategories = async (selectedGenre) => {
    setLoading(true);
    setError(null);
    setGenre(selectedGenre);

    // Sync genre to other players immediately (they'll see it while AI generates)
    socketClient.emit('game:genre-selected', { roomCode, genre: selectedGenre });

    try {
      const generatedCategories = await aiService.generateCategories(selectedGenre);
      setLocalCategories(generatedCategories);
      setRemainingRolls(5);

      // Broadcast to all players
      socketClient.emit('game:set-categories', { roomCode, categories: generatedCategories });
      setPhase('categoryEdit');
    } catch (err) {
      console.error('Error generating categories:', err);
      setError(err.message || 'Failed to generate categories');
    } finally {
      setLoading(false);
    }
  };

  // Host edits a category
  const handleCategoryEdit = (index, newValue) => {
    // Sync edit to other players in real-time
    socketClient.emit('game:category-edited', { roomCode, index, value: newValue });

    const updated = [...categories];
    updated[index] = newValue;
    setLocalCategories(updated);
  };

  // Host re-rolls a single category
  const handleRegenerateCategory = async (index) => {
    if (remainingRolls <= 0 || regeneratingIndex !== null) return;
    setRegeneratingIndex(index);
    try {
      const newCategory = await aiService.regenerateCategory(genre, categories, index);
      const updated = [...categories];
      updated[index] = newCategory;
      setLocalCategories(updated);
      socketClient.emit('game:category-edited', { roomCode, index, value: newCategory });
      setRemainingRolls(prev => prev - 1);
    } catch (err) {
      setError('Failed to regenerate category.');
    } finally {
      setRegeneratingIndex(null);
    }
  };

  // Host uses test board (no AI credits)
  const handleUseTestBoard = () => {
    const { categories: testCategories, questions: testQuestions } = mockBoard;

    // Pick random first player
    const playerIds = players.map(p => p.id);
    const firstPickerId = playerIds[Math.floor(Math.random() * playerIds.length)];

    // Broadcast to all players via socket
    socketClient.emit('game:set-categories', { roomCode, categories: testCategories });
    socketClient.emit('game:set-questions', {
      roomCode,
      questions: testQuestions,
      categories: testCategories,
      firstPickerId,
    });

    setLocalCategories(testCategories);
    setLocalQuestions(testQuestions);
    setCurrentPickerId(firstPickerId);
    setPhase('playing');
  };

  // Host generates questions and starts game
  const handleGenerateQuestions = async () => {
    setLoading(true);
    setError(null);
    setPhase('generating');

    try {
      const pointValues = [200, 400, 600, 800, 1000];
      const result = await aiService.generateQuestions(categories, pointValues, 1, difficulty);

      const questionGrid = result.categories.map((cat) => {
        return cat.questions.map((q) => ({
          category: cat.name,
          points: q.points,
          answer: q.answer,
          question: q.question,
          revealed: false,
        }));
      });

      setLocalQuestions(questionGrid);

      // Pick random first player
      const playerIds = players.map(p => p.id);
      const firstPickerId = playerIds[Math.floor(Math.random() * playerIds.length)];

      // Broadcast to all players
      socketClient.emit('game:set-questions', {
        roomCode,
        questions: questionGrid,
        categories,
        firstPickerId,
      });

      setCurrentPickerId(firstPickerId);
      setPhase('playing');
    } catch (err) {
      console.error('Error generating questions:', err);
      setError(err.message || 'Failed to generate questions');
      setPhase('categoryEdit');
    } finally {
      setLoading(false);
    }
  };

  // Host starts Double Jeopardy (Round 2)
  const handleStartRound2 = async () => {
    /* An episode's second round is on the server already; it deals it. */
    if (roomBoard) {
      const playerIds = players.map((p) => p.id);
      socketClient.emit('game:start-round-2', {
        roomCode,
        firstPickerId: playerIds[Math.floor(Math.random() * playerIds.length)],
      });
      return;
    }

    setLoading(true);
    setError(null);

    try {
      /* A host wrote a second board, so play it. Asking a model for six fresh
         categories mid-game gave a host who uploaded a file or wrote thirty
         clues by hand a round two they had never seen, and on the upload path
         there was no genre at all so it generated from an empty string. */
      if (hostRound2.current) {
        const playerIds = players.map((p) => p.id);
        socketClient.emit('game:start-round-2', {
          roomCode,
          questions: hostRound2.current.questions,
          categories: hostRound2.current.categories,
          firstPickerId: playerIds[Math.floor(Math.random() * playerIds.length)],
          /* Where the host marked them while writing the board. Absent means
             the server places them at random, as it always has. */
          dailyDoubles: hostRound2.current.dailyDoubles ?? null,
        });
        return;
      }

      // Generate new categories
      const newCategories = await aiService.generateCategories(genre);

      // Generate questions with doubled point values
      const pointValues = [400, 800, 1200, 1600, 2000];
      const result = await aiService.generateQuestions(newCategories, pointValues, 2, difficulty);

      const questionGrid = result.categories.map((cat) => {
        return cat.questions.map((q) => ({
          category: cat.name,
          points: q.points,
          answer: q.answer,
          question: q.question,
          revealed: false,
        }));
      });

      // Pick random first player for round 2
      const playerIds = players.map(p => p.id);
      const firstPickerId = playerIds[Math.floor(Math.random() * playerIds.length)];

      // Broadcast round 2 start
      socketClient.emit('game:start-round-2', {
        roomCode,
        questions: questionGrid,
        categories: newCategories,
        firstPickerId,
      });
    } catch (err) {
      console.error('Error starting round 2:', err);
      setError(err.message || 'Failed to start Double Jeopardy');
    } finally {
      setLoading(false);
    }
  };

  // Current picker selects a question
  const handleQuestionSelect = (categoryIndex, pointIndex) => {
    // In host mode, only host can select. In regular mode, only current picker.
    if (isHostMode) {
      if (!isHost) return; // Only host can select in host mode
    } else {
      if (currentPickerId !== currentPlayerId) return; // Not my turn
    }
    if (revealedQuestions.has(`${categoryIndex}-${pointIndex}`)) return; // Already revealed

    // Optimistically set buzz state for responsive UI
    // Server is still authoritative for determining buzz winner
    const question = questions[categoryIndex]?.[pointIndex];
    if (question) {
      setCurrentQuestion({ ...question, categoryIndex, pointIndex });
      setRevealedQuestions(prev => new Set([...prev, `${categoryIndex}-${pointIndex}`]));

      /* The server resets the buzz window for the new clue, so the host's
         screen has to follow it down or it will show the last clue's state. */
      if (isHostMode) {
        setHostBuzzerOpen(false);
        setHostAnswerWindowOpen(false);
        setBuzzerWinnerId(null);
        setBuzzerWinnerReactionTime(null);
      }

      // In host mode, host controls buzzer via control panel, not auto-buzz
      if (!isHostMode) {
        // Not while its clip plays: the server says when the buzzer opens.
        const clipFirst = Boolean(clipWaitMs(question));
        setBuzzWaiting(clipFirst);
        if (!clipFirst) {
          setSignalArrivedTime(Date.now());
          setCanBuzz(true);
        }
        setBuzzerWinnerId(null);
        setBuzzTimedOut(false);
        setBuzzTimerKey(prev => prev + 1);
      }
    }

    socketClient.emit('game:select-question', {
      roomCode,
      categoryIndex,
      pointIndex,
    });
  };

  // Non-picker suggests a question
  const handleSuggestQuestion = (categoryIndex, pointIndex) => {
    socketClient.emit('game:suggest-question', { roomCode, categoryIndex, pointIndex });
  };

  // Player buzzes in
  const handleBuzz = useCallback(() => {
    if (!canBuzz || !signalArrivedTime) return;

    const reactionTime = Date.now() - signalArrivedTime;
    socketClient.emit('game:buzz-in', { roomCode, reactionTime });
    // Buzzing in takes back a pass, here as on the server.
    setHasSkipped(false);
    setPassedIds((ids) => ids.filter((id) => id !== currentPlayerId));
    audioRef.current.playBuzz();
    setCanBuzz(false);
    setHasAlreadyBuzzed(true);
    hasAlreadyBuzzedRef.current = true;
  }, [canBuzz, signalArrivedTime, roomCode, currentPlayerId]);

  // Keyboard shortcut for buzzing in (Space/Enter)
  useEffect(() => {
    if (!canBuzz || buzzerWinnerId || buzzTimedOut) return;
    const handleKeyDown = (e) => {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if (e.code === 'Space' || e.code === 'Enter') {
        e.preventDefault();
        handleBuzz();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [canBuzz, buzzerWinnerId, buzzTimedOut, handleBuzz]);

  // Player clicks "I Don't Know" to skip the question
  const handleSkipQuestion = useCallback(() => {
    setHasSkipped(true);
    setPassedIds((ids) => (ids.includes(currentPlayerId) ? ids : [...ids, currentPlayerId]));
    socketClient.emit('game:skip-question', { roomCode });
  }, [roomCode, currentPlayerId]);

  // Buzz timer expired - no one buzzed in time
  const handleBuzzTimeUp = useCallback(() => {
    audioRef.current.playTimeUp();
    setCanBuzz(false);
    setBuzzTimedOut(true);  // Show timeout display with answer and Continue button
    // Server may also emit 'game:buzz-timeout-result' if it started its timer
  }, []);

  // Continue after timeout - notify server, wait for all players
  const handleTimeoutContinue = useCallback(() => {
    setHasContinued(true);
    setWaitingForOthers(true);
    socketClient.emit('game:timeout-continue', { roomCode });
  }, [roomCode]);

  // Answer timer expired - buzzer winner took too long
  // Note: Server now handles timeout, this just updates local UI
  const handleAnswerTimeUp = useCallback(() => {
    // Server will emit 'game:answer-result' with timeout: true
    setShowAnswer(false);
  }, []);

  // Daily Double wager confirmed
  const handleDailyDoubleWager = useCallback((wager) => {
    socketClient.emit('game:daily-double-wager', {
      roomCode,
      wager,
    });
  }, [roomCode]);

  // Final Jeopardy wager submitted
  const handleFJWagerSubmit = useCallback(() => {
    const myScore = players.find(p => p.id === currentPlayerId)?.score || 0;
    const maxWager = Math.max(myScore, 0);
    const validWager = Math.min(Math.max(0, fjWager), maxWager);

    socketClient.emit('game:fj-wager', {
      roomCode,
      wager: validWager,
    });
    setFjWagerSubmitted(true);
  }, [roomCode, fjWager, players, currentPlayerId]);

  // Final Jeopardy answer submitted
  const handleFJAnswerSubmit = useCallback(() => {
    socketClient.emit('game:fj-answer', {
      roomCode,
      answer: fjAnswer,
      sketch: fjSketch,
    });
    setFjAnswerSubmitted(true);
  }, [roomCode, fjAnswer, fjSketch]);

  // Final Jeopardy timeout handlers
  const handleFJWagerTimeUp = useCallback(() => {
    if (!fjWagerSubmitted) {
      // Auto-submit $0 wager
      socketClient.emit('game:fj-wager', {
        roomCode,
        wager: 0,
      });
      setFjWagerSubmitted(true);
    }
  }, [roomCode, fjWagerSubmitted]);

  const handleFJAnswerTimeUp = useCallback(() => {
    if (!fjAnswerSubmitted) {
      /* Out of time, what was written counts, as on the show and in solo
         play. This used to send a blank, throwing away a typed response. */
      socketClient.emit('game:fj-answer', {
        roomCode,
        answer: fjAnswer,
        sketch: fjSketch,
      });
      setFjAnswerSubmitted(true);
    }
  }, [roomCode, fjAnswerSubmitted, fjAnswer, fjSketch]);

  // A typed response, for the server to grade
  const handleSubmitResponse = (answer) => {
    setAnswerClose(0);
    socketClient.emit('game:submit-response', { roomCode, answer });
  };

  const allPlayersReady = players.length >= 2 &&
    players.every(p => p.isReady || p.isHost);

  const isMyTurn = currentPickerId === currentPlayerId;
  const iAmBuzzerWinner = buzzerWinnerId === currentPlayerId;
  const currentPicker = players.find(p => p.id === currentPickerId);
  const buzzerWinner = players.find(p => p.id === buzzerWinnerId);

  // Helper to render player name (signature image or text fallback)
  const renderPlayerName = (player, className = 'player-name') => {
    if (player?.signature) {
      return <img src={player.signature} alt={player.displayName || player.name} className="player-signature" />;
    }
    return <span className={className}>{player?.displayName || player?.name}</span>;
  };

  /* The players a clue's passes are counted over, as the server counts them:
     connected, seated, and not the host of a hosted room. */
  const passPlayers = players.filter((p) => p.isConnected !== false && !p.waitingToJoin && !(isHostMode && p.isHost));

  const passStillIn = passPlayers.filter((p) => !answeredIds.includes(p.id));
  const everyonePassed = passStillIn.length > 0 && passStillIn.every((p) => passedIds.includes(p.id));

  /* Final Jeopardy's podiums, revealed as the show does: from the lowest
     score going in to the highest. Scores have already moved to where they
     ended, so where each started is worked back from the wager. */
  const fjMyScore = players.find(p => p.id === currentPlayerId)?.score || 0;
  const fjMyLimit = finalWagerLimit(fjMyScore);
  const fjRoll = (fjResults || [])
    .map((result) => {
      const player = players.find(p => p.id === result.playerId);
      const wager = result.wager || 0;
      return {
        key: result.playerId,
        name: player ? renderPlayerName(player) : result.playerName,
        response: result.answer,
        sketch: result.sketch ?? null,
        correct: Boolean(result.correct),
        wager,
        before: result.finalScore - (result.correct ? wager : -wager),
        after: result.finalScore,
      };
    })
    .sort((a, b) => a.before - b.before);
  /* Four beats a podium, kept short enough that quickplay's whole reveal
     plays well inside the 14 seconds before its standings. */
  const fjBeat = Math.max(300, Math.min(750, Math.floor(8000 / Math.max(1, fjRoll.length * 4))));

  /* What the board's header and podium show: the board's name, where the
     game is (the room, and whose pick it is), and everyone's money. */
  const boardTitle = roomBoard?.title || (currentRound === 2 ? 'Double Jeoparody!' : 'Jeoparody!');
  const scorePlayers = isHostMode
    ? [...players].filter((p) => !p.isHost).sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, 3)
    : players;
  const roomLine = (
    <>
      {roomType !== 'quickplay' && <>Room {roomCode}</>}
      {roomType !== 'quickplay' && !currentQuestion && <> &middot; </>}
      {!currentQuestion && (
        <span className="turn-indicator-subtle">
          {isHostMode ? (
            isHost ? 'Select a question' : 'Waiting for the host'
          ) : currentPicker ? (
            isMyTurn ? 'Your turn to pick' : <>{renderPlayerName(currentPicker)}&rsquo;s turn to pick</>
          ) : 'Waiting'}
        </span>
      )}
    </>
  );
  // Leaving mid-game is one tap from the header, so it asks first.
  const confirmLeave = () => {
    if (window.confirm('Leave the game? You can come back with the room code.')) handleLeave();
  };

  // Projector Mode: non-host players get controller-only UI
  if (isHostMode && projectorMode && !isHost) {
    const myPlayer = players.find(p => p.id === currentPlayerId);
    const myScore = myPlayer?.score || 0;
    return (
      <>
      <AnswerFeedback
        result={answerFeedbackResult}
        onDismiss={() => setAnswerFeedbackResult(null)}
      />
      <ControllerView
        answerMode={answerMode}
        currentQuestion={currentQuestion}
        canBuzz={canBuzz}
        buzzerWinnerId={buzzerWinnerId}
        iAmBuzzerWinner={buzzerWinnerId === currentPlayerId}
        buzzTimedOut={buzzTimedOut}
        hasSkipped={hasSkipped}
        hasAlreadyBuzzed={hasAlreadyBuzzed}
        hostBuzzerOpen={hostBuzzerOpen}
        hostAnswerWindowOpen={hostAnswerWindowOpen}
        mcOptions={currentQuestion?.options}
        onBuzz={handleBuzz}
        onSkip={handleSkipQuestion}
        onSubmitTypedAnswer={(answer) => socketClient.emit('player:submit-typed-answer', { roomCode, answer })}
        onSelectMCOption={(idx) => socketClient.emit('player:select-mc-option', { roomCode, optionIndex: idx })}
        score={myScore}
      />
      </>
    );
  }

  /* The host is not a player: no score, no buzzer, nothing to answer. They used
     to get the player screen with a draggable panel floating over the board,
     which covered whatever was underneath and put every control on screen at
     once. This is their own screen instead. Everything below stays exactly as
     it was for players. */
  if (isHostMode && isHost && phase === 'playing') {
    return (
      <HostLiveScreen
        roomCode={roomCode}
        players={players}
        categories={categories}
        questions={questions}
        revealedQuestions={revealedQuestions}
        currentRound={currentRound}
        currentQuestion={currentQuestion}
        answerMode={answerMode}
        projectorMode={projectorMode}
        buzzerOpen={hostBuzzerOpen}
        answerWindowOpen={hostAnswerWindowOpen}
        buzzedPlayerId={buzzerWinnerId}
        buzzedReactionTime={buzzerWinnerReactionTime}
        answers={typedAnswersForHost}
        submittedPlayerIds={submittedPlayerIds}
        isDailyDouble={isDailyDouble}
        dailyDoublePhase={dailyDoublePhase}
        dailyDoubleWager={dailyDoubleWager}
        dailyDoubleOwnerId={dailyDoubleOwnerId}
        showAnswer={showAnswer}
        onQuestionSelect={handleQuestionSelect}
        onPoint={pointAtBoard}
        onLeave={handleEndHostedGame}
      />
    );
  }

  return (
    <div className="game-page">
      {/* Full-screen answer feedback (correct/incorrect flash) */}
      <AnswerFeedback
        result={answerFeedbackResult}
        onDismiss={() => setAnswerFeedbackResult(null)}
      />

      {/* Loading Overlay */}
      <AnimatePresence>
        {(loading || isReconnecting) && (
          <motion.div
            className="loading-overlay"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
          >
            <div className="spinner" />
            <p>
              {isReconnecting
                ? (roomType === 'quickplay' ? 'Joining the game' : 'Reconnecting to game...')
                : phase === 'generating'
                  ? 'Generating questions...'
                  : 'The AI is thinking...'}
            </p>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Header. During play the room's own header is the one row, as solo's
          is: the wordmark, the scores and the code, then the board. Two
          headers stacked pushed the board's bottom rows off the screen. */}
      {phase !== 'playing' && (
      <header className="game-header">
        <h1>
          {phase === 'playing' || phase === 'roundEnd'
            ? (currentRound === 2 ? 'Double Jeoparody!' : 'Jeoparody!')
            : (roomType === 'quickplay' ? 'Quickplay' : 'Multiplayer')}
        </h1>
        {/* The lobby draws the code itself, in the board's own cells, and a
            quickplay game has nobody to read a code to. */}
        {roomType !== 'quickplay' && phase !== 'lobby' && (
          <div className="room-code-badge">
            Room: <span>{roomCode}</span>
          </div>
        )}
      </header>
      )}

      {/* THE ROOM BEFORE THE GAME. A private room shows its code and waits on
          the people the host invited; a quickplay game was filled by the
          matchmaker and only has to say that the board is coming. */}
      {phase === 'lobby' && (
        <Lobby
          roomType={roomType}
          roomCode={roomCode}
          players={players}
          youId={currentPlayerId}
          isHost={isHost}
          isReady={isReady}
          settings={settings}
          canEditSettings={isHost}
          onSettingsChange={handleSettingsChange}
          board={roomBoard}
          onClearBoard={isHost ? handleClearBoard : null}
          clearBoardLabel={AI_BOARDS ? undefined : 'Pick a different board'}
          /* A private room picks a real episode; with AI boards on it may
             still write its own questions instead. */
          onPickEpisode={isHostMode ? null : handlePickEpisode}
          pickingBoard={pickingBoard}
          boardError={boardError}
          isAuthenticated={isAuthenticated}
          onStart={isHostMode && questionsReady ? handleStartHostGame : roomBoard ? handleStartBoard : handleStartSetup}
          onToggleReady={handleToggleReady}
          onKick={isHost ? handleKickPlayer : null}
          onLeave={handleLeave}
          isHostMode={isHostMode}
          startLabel={isHostMode
            ? (questionsReady ? 'Start the game' : 'Set up the game')
            : roomBoard ? 'Start the game' : AI_BOARDS ? 'Set up the game' : 'Start the game'}
          canStart={isHostMode ? isHost : allPlayersReady && (Boolean(roomBoard) || AI_BOARDS)}
          waitingFor={!isHostMode && !roomBoard && !AI_BOARDS
            ? 'Pick a board to play'
            : players.length < 2
              ? 'Needs one more player'
              : 'Waiting for everyone to say they are ready'}
        />
      )}

      {/* SETUP PHASE (everyone sees, only host can interact) */}
      {phase === 'setup' && (
        <div className="setup-container">
          <GenreSelector
            onSubmit={handleGenerateCategories}
            error={error}
            readOnly={!isHost}
            selectedGenre={genre}
          />
          {isHost && isTestModeEnabled() && (
            <button className="btn-ghost test-board-btn" onClick={handleUseTestBoard}>
              Use Test Board (No AI)
            </button>
          )}
        </div>
      )}

      {/* CATEGORY EDIT PHASE (everyone sees, only host can edit) */}
      {phase === 'categoryEdit' && (
        <CategoryEditor
          categories={categories}
          onEdit={handleCategoryEdit}
          onBack={() => setPhase('setup')}
          onNext={handleGenerateQuestions}
          error={error}
          readOnly={!isHost}
          onRegenerate={isHost ? handleRegenerateCategory : undefined}
          remainingRolls={remainingRolls}
          regeneratingIndex={regeneratingIndex}
        />
      )}

      {/* GENERATING PHASE */}
      {phase === 'generating' && (
        <motion.div
          className="generating-phase"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
        >
          <div className="spinner" />
          <h2>Generating Questions...</h2>
          <p>The AI is creating {categories.length * 5} questions.</p>
        </motion.div>
      )}

      {/* ROUND END PHASE - Transition to Double Jeopardy */}
      {phase === 'roundEnd' && (
        <motion.div
          className="round-end-phase"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
        >
          <motion.div
            className="round-end-content"
            initial={{ scale: 0.8 }}
            animate={{ scale: 1 }}
            transition={{ type: 'spring', damping: 15 }}
          >
            <h2>Round 1 Complete!</h2>
            <div className="round-standings">
              <h3>Current Standings</h3>
              {[...players]
                .sort((a, b) => (b.score || 0) - (a.score || 0))
                .map((player, index) => (
                  <div key={player.id} className={`standing-row ${index === 0 ? 'leader' : ''}`}>
                    <span className="standing-rank">#{index + 1}</span>
                    <span className="standing-name">{renderPlayerName(player)}</span>
                    <span className="standing-score"><Money value={player.score || 0} /></span>
                  </div>
                ))}
            </div>

            {isHost ? (
              <motion.button
                className="btn-primary btn-large"
                onClick={handleStartRound2}
                disabled={loading}
                whileHover={{ scale: 1.02 }}
                whileTap={{ scale: 0.98 }}
              >
                {loading ? 'Generating...' : 'Start Double Jeopardy!'}
              </motion.button>
            ) : (
              <p className="waiting-text">
                {roomType === 'quickplay' ? 'Double Jeopardy is coming up.' : 'Waiting for host to start Double Jeopardy...'}
              </p>
            )}
          </motion.div>
        </motion.div>
      )}

      {/* PLAYING PHASE */}
      {phase === 'playing' && (
        <div className="multiplayer-game">
          {/* Around the board, as The Board draws it: the way out on the
              left, the title and where the game is under it, and the money,
              cream until it goes below zero, with whoever has the pick
              underlined in gold. */}
          {!(isPhone && !isHostMode) && (
            <BoardHeader title={boardTitle} sub={roomLine} onBack={confirmLeave} backLabel="Leave the game">
              {scorePlayers.map((player) => (
                <div key={player.id} className={`player-chip ${player.id === currentPickerId ? 'current-picker' : ''}`}>
                  {renderPlayerName(player, 'chip-name')}
                  <span className="chip-score"><Money value={player.score || 0} /></span>
                </div>
              ))}
            </BoardHeader>
          )}

          {/* Game Board - always visible, question overlays on top. On a
              phone, the wheel solo plays on, rather than the desktop grid
              squeezed to fit. A played clue reads as played: the room's
              board does not keep who got which, so it is not marked right or
              wrong. */}
          {isPhone && !isHostMode ? (
            <div className="wheel-stage room-wheel">
              <WheelHeader state={roomLine} onClose={confirmLeave} closeLabel="Leave the game" />
              <BoardWheel
                categories={categories}
                answers={questions.flatMap((category, c) => category.map((_, r) => {
                  const played = revealedQuestions.has(`${c}-${r}`);
                  return { revealed: played, passed: played, correct: false };
                }))}
                pointValues={currentRound === 1 ? [200, 400, 600, 800, 1000] : [400, 800, 1200, 1600, 2000]}
                onSelect={handleQuestionSelect}
                pointer={pickerPointer}
                onPoint={pointAtBoard}
              />
              {/* A podium each, as on the show, with whoever has the pick lit. */}
              <WheelPodium meta={<span>{boardTitle}</span>}>
                {scorePlayers.map((player) => (
                  <PodiumScore
                    key={player.id}
                    name={renderPlayerName(player, 'chip-name')}
                    value={player.score || 0}
                    active={player.id === currentPickerId}
                    dim={player.id !== currentPickerId}
                  />
                ))}
              </WheelPodium>
            </div>
          ) : (
          <GameBoard
            categories={categories}
            questions={questions}
            pointValues={currentRound === 1 ? [200, 400, 600, 800, 1000] : [400, 800, 1200, 1600, 2000]}
            onQuestionSelect={handleQuestionSelect}
            disabled={isHostMode ? !isHost : !isMyTurn}
            revealedQuestions={revealedQuestions}
            onSuggest={!isMyTurn && !isHostMode ? handleSuggestQuestion : undefined}
            suggestions={suggestions}
            players={players}
            suggestMode={!isMyTurn && !isHostMode}
            pointer={pickerPointer}
            onPoint={pointAtBoard}
          />
          )}

          {/* Daily Double - Wager Phase (overlay) */}
          {isDailyDouble && dailyDoublePhase === 'wager' && currentQuestion && (
            isMyTurn ? (
              <DailyDoubleModal
                question={currentQuestion}
                currentScore={players.find(p => p.id === currentPlayerId)?.score || 0}
                currentRound={currentRound}
                onWagerConfirm={handleDailyDoubleWager}
              />
            ) : (
              <div className="mp-question-overlay">
                <motion.div
                  className="mp-question-content"
                  initial={{ scale: 0 }}
                  animate={{ scale: 1 }}
                  transition={{ type: 'spring', damping: 15 }}
                >
                  <div className="dd-top">
                    <h2 className="daily-double-badge">DAILY DOUBLE!</h2>
                    <div className="question-header">
                      <span className="question-category">{currentQuestion.category}</span>
                    </div>
                  </div>
                  <p className="dd-stake">
                    {renderPlayerName(currentPicker)} is placing a wager. Their score:{' '}
                    <b>${(currentPicker?.score || 0).toLocaleString()}</b>
                  </p>
                </motion.div>
              </div>
            )
          )}

          {/* Daily Double - Question Phase (overlay) */}
          {isDailyDouble && dailyDoublePhase === 'question' && currentQuestion && (
            <motion.div
              className="mp-question-overlay"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
            >
              {/* The same screen for the whole room: whose wager and how much,
                  the category, the clue, and the time left. Only the answer
                  box is the player's own. */}
              <div className="mp-question-content">
                <div className="dd-top">
                  <div className="daily-double-badge">DAILY DOUBLE</div>
                  <p className="dd-stake">
                    {isMyTurn ? 'You' : renderPlayerName(currentPicker)} wagered{' '}
                    <b>${dailyDoubleWager.toLocaleString()}</b>
                  </p>
                  <div className="question-header">
                    <span className="question-category">{currentQuestion.category}</span>
                  </div>
                </div>
                <ClueScreen clue={currentQuestion} text={currentQuestion.answer} />

                {/* The same clock the server runs: reading, then typing, and
                    a fresh go after a close spelling. Top right, where every
                    clue's clock is; the header above keeps clear of it. */}
                {settings?.answerTimeLimit && (
                  <div className="question-timer answer-timer">
                    <Timer
                      key={`dd-${ddTimerKey}`}
                      duration={ddClockMs
                        ?? (answerClose
                          ? answerWindowFor(roomType, settings.answerTimeLimit)
                          : DAILY_DOUBLE_READ_MS + answerWindowFor(roomType, settings.answerTimeLimit))}
                      autoStart={true}
                      size="small"
                    />
                  </div>
                )}

                {isMyTurn && (
                  <TypedAnswerForm
                    onSubmit={handleSubmitResponse}
                    awaiting
                    note={answerClose ? CLOSE_NOTE : null}
                    retry={answerClose}
                  />
                )}

                {!isMyTurn && (
                  <p className="waiting-for-answer dd-waiting">Waiting for {renderPlayerName(currentPicker)}'s answer...</p>
                )}
              </div>
            </motion.div>
          )}

          {/* Regular Question - Full Screen Overlay (matches single player style) */}
          <AnimatePresence>
            {currentQuestion && !isDailyDouble && !isHostMode && (
              <motion.div
                className="mp-question-overlay"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
              >
                <motion.div
                  className="mp-question-content"
                  initial={{ scale: 0.9, opacity: 0 }}
                  animate={{ scale: 1, opacity: 1 }}
                  exit={{ scale: 0.9, opacity: 0 }}
                  transition={{ type: 'spring', damping: 25, stiffness: 300 }}
                >
                  {/* Timer */}
                  {canBuzz && !buzzerWinnerId && !buzzTimedOut && settings?.questionTimeLimit && (
                    <div className="question-timer">
                      <Timer
                        key={`buzz-${buzzTimerKey}`}
                        duration={settings.questionTimeLimit}
                        onTimeUp={handleBuzzTimeUp}
                        autoStart={true}
                        size="small"
                      />
                    </div>
                  )}

                  {/* Answer Timer for buzzer winner — a short clock, as on the show */}
                  {buzzerWinnerId && iAmBuzzerWinner && !showAnswer && settings?.answerTimeLimit && (
                    <div className="question-timer answer-timer">
                      <Timer
                        key={`answer-${answerTimerKey}`}
                        duration={answerWindowFor(roomType, settings.answerTimeLimit)}
                        onTimeUp={handleAnswerTimeUp}
                        autoStart={true}
                        size="small"
                      />
                    </div>
                  )}

                  <div className="question-header">
                    <span className="question-category">{currentQuestion.category}</span>
                    <span className="question-points">${Number(currentQuestion.points).toLocaleString()}</span>
                  </div>

                  <div className="question-content">
                    <ClueScreen clue={currentQuestion} text={currentQuestion.answer} />
                  </div>

                  {/* Buzzer + Pass. A pass is not a lock-out: the buzzer stays
                      up, and buzzing in takes the pass back. */}
                  {canBuzz && !buzzerWinnerId && !buzzTimedOut && (
                    <div className={`buzz-actions${hasSkipped ? ' has-passed' : ''}`}>
                      <motion.button
                        className="buzzer-button"
                        onClick={handleBuzz}
                        whileHover={{ scale: 1.05 }}
                        whileTap={{ scale: 0.95 }}
                        initial={{ scale: 0 }}
                        animate={{ scale: 1 }}
                      >
                        BUZZ IN!
                      </motion.button>
                      <span className="keyboard-hint">Press SPACE to buzz</span>
                      {!hasSkipped ? (
                        /* Pass, as solo and The Board call it. */
                        <button type="button" className="skip-link" onClick={handleSkipQuestion}>Pass</button>
                      ) : (
                        <p className="skip-status">You passed. Buzz in if it comes to you.</p>
                      )}
                    </div>
                  )}

                  {buzzWaiting && !buzzerWinnerId && (
                    <p className="waiting-for-answer">Buzzers open when the clip ends</p>
                  )}

                  {/* Buzzer Winner */}
                  {buzzerWinnerId && (
                    <div className="buzzer-winner-display">
                      <p className="buzzer-winner-text">
                        {iAmBuzzerWinner ? 'You buzzed first!' : <>{renderPlayerName(buzzerWinner)} buzzed first!</>}
                      </p>

                      {iAmBuzzerWinner && (
                        <TypedAnswerForm
                          onSubmit={handleSubmitResponse}
                          awaiting
                          note={answerClose ? CLOSE_NOTE : null}
                          retry={answerClose}
                        />
                      )}

                      {!iAmBuzzerWinner && (
                        <p className="waiting-for-answer">Waiting for their answer...</p>
                      )}
                    </div>
                  )}

                  {/* The verdict, the same card as The Board's, on every screen in
                      the room at once: who answered, what they said, what it
                      was worth, and the response once the clue is over. */}
                  {(saidNote || correctAnswerReveal) && !buzzerWinnerId && !buzzTimedOut && (
                    <TypedVerdict
                      tone={saidNote ? (saidNote.correct ? 'correct' : 'incorrect') : 'passed'}
                      label={saidNote
                        ? (saidNote.correct
                          ? `Correct +$${saidNote.points.toLocaleString()}`
                          : `Incorrect -$${saidNote.points.toLocaleString()}`)
                        : 'Nobody got it'}
                      said={saidNote && (
                        <>
                          {saidNote.playerId === currentPlayerId ? 'You' : renderPlayerName(players.find((p) => p.id === saidNote.playerId))}
                          {saidNote.timeout
                            ? ' ran out of time.'
                            : <>{' said: '}<span>{saidNote.said || 'nothing'}</span></>}
                        </>
                      )}
                      truth={correctAnswerReveal}
                    />
                  )}

                  {/* Already had their shot and missed: out of this clue. */}
                  {hasAlreadyBuzzed && !buzzerWinnerId && !buzzTimedOut && !canBuzz && !correctAnswerReveal && (
                    <p className="waiting-for-answer">You&rsquo;ve had your shot at this one.</p>
                  )}

                  {/* Who has passed, while the buzzers are open. */}
                  {!buzzerWinnerId && !buzzTimedOut && !correctAnswerReveal && !buzzWaiting && (
                    <PassRow
                      players={passPlayers}
                      passedIds={passedIds}
                      answeredIds={answeredIds}
                      currentPlayerId={currentPlayerId}
                      name={(p) => renderPlayerName(p)}
                    />
                  )}

                  {/* Nobody (else) rang in: the response, then everyone moves on
                      together. Said as it happened: on passes or on the clock,
                      and after a miss or with nobody trying. */}
                  {buzzTimedOut && (
                    <TypedVerdict
                      tone="passed"
                      label={everyonePassed ? 'Everyone passed' : 'Time\'s up'}
                      said={answeredIds.length ? 'Nobody else rang in.' : 'Nobody rang in. No points either way.'}
                      truth={currentQuestion.question}
                    >
                      {!hasContinued ? (
                        <button type="button" className="typed-continue" onClick={handleTimeoutContinue}>Continue</button>
                      ) : (
                        <p className="waiting-text">Waiting for the others&hellip;</p>
                      )}
                    </TypedVerdict>
                  )}
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* HOST MODE - Question Display (Both Host and Players see this) */}
          {isHostMode && currentQuestion && !isDailyDouble && (
            <motion.div
              className="mp-question-overlay"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
            >
              <motion.div
                className="mp-question-content"
                initial={{ scale: 0.9, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0.9, opacity: 0 }}
                transition={{ type: 'spring', damping: 25, stiffness: 300 }}
              >
                <div className="question-header">
                  <span className="question-category">{currentQuestion.category}</span>
                  <span className="question-points">${Number(currentQuestion.points).toLocaleString()}</span>
                </div>

                <div className="question-content">
                  <ClueScreen
                    clue={currentQuestion}
                    text={currentQuestion.answer}
                    hostControls={isHost}
                    roomCode={roomCode}
                  />
                </div>

                {/* Show buzzer status for players */}
                {!isHost && hostBuzzerOpen && !buzzerWinnerId && (
                  <p className="buzzer-status-text">Buzzer is open!</p>
                )}
                {!isHost && buzzerWinnerId && (
                  <p className="buzzer-winner-text">
                    {buzzerWinnerId === currentPlayerId
                      ? 'You buzzed first!'
                      : `${players.find(p => p.id === buzzerWinnerId)?.displayName || players.find(p => p.id === buzzerWinnerId)?.name} buzzed first!`}
                    {buzzerWinnerReactionTime && (
                      <span className="reaction-time-display"> ({formatReactionTime(buzzerWinnerReactionTime)})</span>
                    )}
                  </p>
                )}
              </motion.div>
            </motion.div>
          )}

          {/* HOST MODE - Control Panel (Host Only) */}
          {isHostMode && isHost && (
            <HostControlPanel
              roomCode={roomCode}
              currentQuestion={currentQuestion}
              buzzedPlayer={buzzerWinnerId ? {
                ...players.find(p => p.id === buzzerWinnerId),
                reactionTime: buzzerWinnerReactionTime
              } : null}
              typedAnswers={typedAnswersForHost}
              submittedPlayerIds={submittedPlayerIds}
              players={players}
              answerMode={answerMode}
              buzzerOpen={hostBuzzerOpen}
              answerWindowOpen={hostAnswerWindowOpen}
            />
          )}

          {/* HOST MODE - Player Answer UI (Players Only) */}
          {isHostMode && !isHost && currentQuestion && !isDailyDouble && (
            <div className="host-mode-player-answer-area">
              {/* Verbal mode - show buzzer */}
              {answerMode === 'verbal' && (
                <PlayerBuzzer
                  roomCode={roomCode}
                  isEnabled={hostBuzzerOpen && !buzzerWinnerId}
                  hasBuzzed={playerHasSubmitted}
                  buzzedPlayerName={buzzerWinnerId && buzzerWinnerId !== currentPlayerId
                    ? players.find(p => p.id === buzzerWinnerId)?.displayName || players.find(p => p.id === buzzerWinnerId)?.name
                    : null}
                  onBuzz={() => setPlayerHasSubmitted(true)}
                />
              )}

              {/* Typed mode - show text input */}
              {(answerMode === 'typed' || answerMode === 'auto_grade') && (
                <AnswerInput
                  roomCode={roomCode}
                  isEnabled={hostAnswerWindowOpen}
                  timeLimit={settings?.questionTimeLimit ? settings.questionTimeLimit / 1000 : 30}
                  hasSubmitted={playerHasSubmitted}
                  onSubmit={() => setPlayerHasSubmitted(true)}
                />
              )}

              {/* Multiple choice mode - show options */}
              {answerMode === 'multiple_choice' && currentQuestion.options && (
                <MultipleChoiceSelector
                  roomCode={roomCode}
                  options={currentQuestion.options}
                  isEnabled={hostAnswerWindowOpen}
                  hasSelected={playerHasSubmitted}
                  correctIndex={mcCorrectIndex}
                  onSelect={() => setPlayerHasSubmitted(true)}
                />
              )}
            </div>
          )}
        </div>
      )}

      {/* FINAL JEOPARDY PHASE: the show's stage over the whole screen. The
          clock sits in the bar beside the title, never on the category or
          the clue, and only while there is something left to write. */}
      {phase === 'finalJeopardy' && finalJeopardyData && (
        <FinalStage
          bar={fjPhase !== 'category'}
          wide={fjPhase === 'reveal' || (fjPhase === 'clue' && Boolean(finalJeopardyData.media?.mediaType))}
          className="final-jeopardy-container"
          clock={!settings?.finalJeopardyTimeLimit ? null : (
            fjPhase === 'wager' && !fjWagerSubmitted ? (
              <span className="fj-timer">
                <Timer key="fj-wager" duration={settings.finalJeopardyTimeLimit} onTimeUp={handleFJWagerTimeUp} autoStart size="small" />
              </span>
            ) : fjPhase === 'clue' && !fjAnswerSubmitted ? (
              <span className="fj-timer">
                <Timer key="fj-answer" duration={settings.finalJeopardyTimeLimit} onTimeUp={handleFJAnswerTimeUp} autoStart size="small" />
              </span>
            ) : null
          )}
        >
          <AnimatePresence mode="wait" initial={false}>
            {fjPhase === 'category' && (
              <FinalStep key="category" className="fj-category-phase">
                <FinalTitleCard category={finalJeopardyData.category} />
              </FinalStep>
            )}

            {/* Written at the podium knowing only the category. */}
            {fjPhase === 'wager' && (
              <FinalStep key="wager" className="fj-wager-phase" split>
                <FinalCategory category={finalJeopardyData.category} label="The category" />
                {!fjWagerSubmitted ? (
                  <FinalWager
                    score={fjMyScore}
                    limit={fjMyLimit}
                    value={fjWager ? Number(fjWager).toLocaleString('en-US') : ''}
                    onChange={(text) => setFjWager(clampFinalWager(wagerEntry(text), fjMyScore))}
                    onSubmit={handleFJWagerSubmit}
                    chips={fjMyLimit > 0 ? [
                      { label: '25%', value: Math.floor(fjMyLimit * 0.25) },
                      { label: 'Half', value: Math.floor(fjMyLimit * 0.5) },
                      { label: '75%', value: Math.floor(fjMyLimit * 0.75) },
                      { label: 'All in', value: fjMyLimit },
                    ] : []}
                    autoFocus={!isPhone}
                    inputClassName="fj-wager-input"
                    submitClassName="fj-submit-btn"
                  />
                ) : (
                  <div className="room-final-side">
                    <FinalWaiting title="Wager locked in" detail="Waiting for the other players to write theirs." />
                    <p className="final-wager-note">Your wager <strong>{money(fjWager)}</strong></p>
                  </div>
                )}
              </FinalStep>
            )}

            {/* The clue, and the podium screen to write on under it. */}
            {fjPhase === 'clue' && (
              <FinalStep key="clue" className="fj-clue-phase" split>
                <FinalClue
                  category={finalJeopardyData.category}
                  clue={finalJeopardyData.clue}
                  media={finalJeopardyData.media}
                  compact={!fjAnswerSubmitted}
                  screenClassName="fj-clue-card"
                />
                <div className="room-final-side">
                  <p className="final-wager-note">Your wager <strong>{money(fjWager)}</strong></p>
                  {!fjAnswerSubmitted ? (
                    <FinalResponse
                      value={fjAnswer}
                      onChange={setFjAnswer}
                      onSubmit={handleFJAnswerSubmit}
                      onSketch={setFjSketch}
                      autoFocus={!isPhone}
                      inputClassName="fj-answer-input"
                      submitClassName="fj-submit-btn"
                    />
                  ) : (
                    <FinalWaiting title="Response locked in" detail="Waiting for the other players to finish writing." />
                  )}
                </div>
              </FinalStep>
            )}

            {/* Podium by podium, then the correct response on its own. */}
            {fjPhase === 'reveal' && fjResults && (
              <FinalStep key="reveal" className="fj-reveal-phase">
                <FinalRoll entries={fjRoll} beat={fjBeat}>
                  <FinalTruth response={finalJeopardyData.answer} className="is-card" />
                  {roomType === 'quickplay' ? (
                    <p className="final-wager-note">The final standings are coming up.</p>
                  ) : (
                    <FinalActions>
                      <button
                        type="button"
                        className="final-go"
                        onClick={() => {
                          setPhase('finished');
                          socketClient.emit('game:end', { roomCode });
                        }}
                      >
                        See Final Standings
                      </button>
                    </FinalActions>
                  )}
                </FinalRoll>
              </FinalStep>
            )}
          </AnimatePresence>
        </FinalStage>
      )}

      {/* FINISHED PHASE */}
      {phase === 'finished' && (
        <div className="game-finished">
          <h2>Game Over!</h2>
          <div className="final-standings">
            <h3>Final Standings</h3>
            {[...players]
              .sort((a, b) => (b.score || 0) - (a.score || 0))
              .map((player, index) => (
                <div key={player.id} className={`standing-row ${index === 0 ? 'winner' : ''}`}>
                  <span className="standing-rank">#{index + 1}</span>
                  <span className="standing-name">{renderPlayerName(player)}</span>
                  <span className="standing-score"><Money value={player.score || 0} /></span>
                </div>
              ))}
          </div>
          <div className="finished-actions">
            <button className="btn-primary" onClick={handleLeave}>
              Back to Menu
            </button>
          </div>
        </div>
      )}

      {error && (
        <motion.p
          className="error-message"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
        >
          {error}
        </motion.p>
      )}
    </div>
  );
}

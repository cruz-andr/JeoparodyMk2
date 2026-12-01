import { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import Timer from '../common/Timer';
import { useAudio } from '../../hooks';
import { useMediaQuery, usePrefersReducedMotion } from '../../hooks/useMediaQuery';
import { finalWagerLimit, clampFinalWager, wagerEntry } from '../../utils/wagers';
import { checkAnswer } from '../../services/answerChecker';
import { judgeResponse } from '../../services/api/judgeService';
import { afterRevealBeat } from './revealBeat';
import {
  FinalStage, FinalStep, FinalTitleCard, FinalCategory, FinalWager, FinalClue,
  FinalResponse, FinalReveal, FinalTruth, FinalActions,
} from './final/FinalParts';
import { money } from './final/money';
import './FinalJeopardyModal.css';

const WAGER_TIME = 30000; // 30 seconds for wager
const ANSWER_TIME = 30000; // 30 seconds for answer
const REVEAL_BEAT = 750; // between the parts of the reveal, as FinalReveal paces it

export default function FinalJeopardyModal({
  category,
  clue,
  correctAnswer,
  currentScore,
  onComplete,
  // The Final's picture or clip, when it has one: { mediaType, mediaData, ... }.
  media = null,
}) {
  const [phase, setPhase] = useState('category'); // 'category' | 'wager' | 'clue' | 'answer' | 'reveal'
  const [wager, setWager] = useState(0);
  const [playerAnswer, setPlayerAnswer] = useState('');
  // What they drew on the podium beside it. Shown at the reveal, never graded.
  const [sketch, setSketch] = useState(null);
  const [result, setResult] = useState(null);
  const judged = useRef(false);
  const grading = useRef(false);
  const [awaiting, setAwaiting] = useState(false);
  const [showTimer, setShowTimer] = useState(false);
  const { playCorrect, playWrong } = useAudio();
  /* Autofocus is a desktop convenience. On a phone it throws the keyboard up
     over the category before it has been read. */
  const isPhone = useMediaQuery('(max-width: 768px)');
  const still = usePrefersReducedMotion();

  // $0 up to the score. It used to invent a $1,000 limit for a score of $0;
  // a player at $0 is no longer offered Final Jeopardy at all.
  const maxWager = finalWagerLimit(currentScore);

  // Handle category reveal (auto-advance after 3 seconds)
  useEffect(() => {
    if (phase === 'category') {
      const timer = setTimeout(() => {
        setPhase('wager');
        setShowTimer(true);
      }, 3000);
      return () => clearTimeout(timer);
    }
  }, [phase]);

  // Whatever is typed, held between $0 and the score as it is typed.
  const handleWagerChange = (text) => {
    setWager(Math.min(maxWager, Math.max(0, parseInt(wagerEntry(text), 10) || 0)));
  };

  // $0 is a real wager: standing pat is a common Final Jeopardy play.
  const handleWagerSubmit = () => {
    if (wager >= 0 && wager <= maxWager) {
      setShowTimer(false);
      setPhase('clue');
    }
  };

  /* Out of time, the wager is whatever was in the box. It used to become the
     whole score, betting everything for a player who had typed something
     smaller or had decided to wager nothing. */
  const handleWagerTimeUp = () => {
    setWager((w) => clampFinalWager(w, currentScore));
    setShowTimer(false);
    setPhase('clue');
  };

  const handleClueReveal = () => {
    setPhase('answer');
    setShowTimer(true);
  };

  /* Graded the moment the answer is locked in, by the same grader as every
     typed clue. Final Jeopardy has no second go at the spelling: the answer
     is written once, against the clock, as it is in a room. */
  /* One the letters missed goes to the judge, and every ruling waits the
     same beat (see revealBeat.js); the answer holds, greyed out, meanwhile. */
  const grade = async () => {
    if (grading.current) return;
    grading.current = true;
    setShowTimer(false);
    const given = playerAnswer.trim();
    let isCorrect = false;
    if (given) {
      setAwaiting(true);
      isCorrect = await afterRevealBeat(checkAnswer(given, correctAnswer).isCorrect || judgeResponse({
        category, clue, correct: correctAnswer, response: given,
      }));
      setAwaiting(false);
    }
    setPhase('reveal');
    if (isCorrect) playCorrect();
    else playWrong();
    const pointsChange = isCorrect ? wager : -wager;
    setResult({ isCorrect, pointsChange, newScore: currentScore + pointsChange });
  };

  const handleAnswerSubmit = () => grade();

  const handleAnswerTimeUp = () => grade();

  // The grader is fuzzy, so the player has the last word, as on every clue.
  const handleOverride = () => {
    playCorrect();
    setResult({ isCorrect: true, pointsChange: wager, newScore: currentScore + wager });
  };

  const handleFinish = () => {
    /* One finish. A double click used to file the same game twice; a ref,
       because the second click lands before a re-render. */
    if (judged.current || !result) return;
    judged.current = true;
    onComplete({
      isCorrect: result.isCorrect,
      wager,
      playerAnswer,
      pointsChange: result.pointsChange,
      finalScore: result.newScore,
    });
  };

  // The clock sits in the bar, beside the title, never over the category.
  let clock = null;
  if (showTimer && phase === 'wager') {
    clock = <span className="fj-timer"><Timer key="fj-wager" duration={WAGER_TIME} onTimeUp={handleWagerTimeUp} size="small" /></span>;
  } else if (showTimer && phase === 'answer') {
    clock = <span className="fj-timer"><Timer key="fj-answer" duration={ANSWER_TIME} onTimeUp={handleAnswerTimeUp} size="small" /></span>;
  }

  // The correct response is read out after the ruling; Continue after the score.
  const after = (steps) => (still ? 0 : (REVEAL_BEAT * (steps + 0.6)) / 1000);

  return (
    <motion.div
      className="final-jeopardy"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
    >
      <FinalStage
        bar={phase !== 'category'}
        clock={clock}
        wide={Boolean(media?.mediaType)}
        className="final-jeopardy-overlay"
        innerClassName="final-jeopardy-modal"
      >
        <AnimatePresence mode="wait" initial={false}>
          {phase === 'category' && (
            <FinalStep key="category" className="fj-category-phase">
              <FinalTitleCard category={category} />
            </FinalStep>
          )}

          {phase === 'wager' && (
            <FinalStep key="wager" className="fj-wager-phase" split>
              <FinalCategory category={category} label="The category" />
              <FinalWager
                score={currentScore}
                limit={maxWager}
                value={wager ? wager.toLocaleString('en-US') : ''}
                onChange={handleWagerChange}
                onSubmit={handleWagerSubmit}
                chips={[
                  { label: '25%', value: Math.floor(maxWager * 0.25) },
                  { label: 'Half', value: Math.floor(maxWager * 0.5) },
                  { label: '75%', value: Math.floor(maxWager * 0.75) },
                  { label: 'All in', value: maxWager },
                ]}
                disabled={wager < 0 || wager > maxWager}
                autoFocus={!isPhone}
                inputClassName="fj-wager-input"
                submitClassName="fj-submit-btn"
              />
            </FinalStep>
          )}

          {phase === 'clue' && (
            <FinalStep key="clue" className="fj-clue-phase is-fill">
              <FinalClue category={category} clue={clue} media={media} screenClassName="fj-clue-card" />
              <p className="final-wager-note">Your wager <strong>{money(wager)}</strong></p>
              <button type="button" className="final-go fj-submit-btn" onClick={handleClueReveal}>
                I&apos;m Ready to Answer
              </button>
            </FinalStep>
          )}

          {/* Still in front of them while they write: a picture clue is
              answered from the picture. */}
          {phase === 'answer' && (
            <FinalStep key="answer" className="fj-answer-phase" split>
              <FinalClue category={category} clue={clue} media={media} compact screenClassName="fj-clue-card fj-clue-small" />
              <FinalResponse
                value={playerAnswer}
                onChange={setPlayerAnswer}
                onSubmit={handleAnswerSubmit}
                onSketch={setSketch}
                awaiting={awaiting}
                disabled={!playerAnswer.trim()}
                autoFocus={!isPhone}
                inputClassName="fj-answer-input"
                submitClassName="fj-submit-btn"
              />
            </FinalStep>
          )}

          {/* The show's order: the response, the ruling, the wager, the score. */}
          {result && (
            <FinalStep key="result" className="fj-result-phase fj-answers-compare" split>
              <div className="final-jeopardy-reveal">
                <FinalReveal
                  response={playerAnswer}
                  sketch={sketch}
                  correct={result.isCorrect}
                  wager={wager}
                  before={currentScore}
                  after={result.newScore}
                  beat={REVEAL_BEAT}
                  rulingClassName={`fj-result-badge ${result.isCorrect ? 'correct' : 'incorrect'}`}
                />
              </div>
              <div className="final-jeopardy-after">
                <motion.div
                  className="final-jeopardy-truth"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={{ delay: after(1) }}
                >
                  <FinalTruth response={correctAnswer} className="is-card" />
                </motion.div>
                <motion.div
                  className="final-jeopardy-next"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  transition={{ delay: after(3) }}
                >
                  <FinalActions className="fj-judgment-buttons">
                    {!result.isCorrect && playerAnswer.trim() && (
                      <button type="button" className="quiet-action" onClick={handleOverride}>
                        I was right
                      </button>
                    )}
                    <button type="button" className="final-go fj-submit-btn" onClick={handleFinish}>
                      Continue
                    </button>
                  </FinalActions>
                </motion.div>
              </div>
            </FinalStep>
          )}
        </AnimatePresence>
      </FinalStage>
    </motion.div>
  );
}

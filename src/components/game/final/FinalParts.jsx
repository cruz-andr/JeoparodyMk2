import { useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import ClueScreen from '../ClueScreen';
import { usePrefersReducedMotion } from '../../../hooks/useMediaQuery';
import { money, signedMoney } from './money';
import FinalSketch from './FinalSketch';
import './Final.css';

/**
 * Final Jeopardy as the show stages it, in parts both Finals are drawn from:
 * solo play (FinalJeopardyModal) and a room (GamePage). Nothing in here knows
 * a rule. Wager limits, clocks and grading stay with whoever renders them;
 * these only take what to show and say what was pressed.
 */

/* Lucide's check and x, drawn here rather than added to Icon so the ruling
   carries its own marks. Same grid and stroke as every other icon. */
function Mark({ ok }) {
  return (
    <svg className="final-mark" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {ok ? <path d="M20 6 9 17l-5-5" /> : <><path d="M18 6 6 18" /><path d="m6 6 12 12" /></>}
    </svg>
  );
}

/**
 * The whole screen, in the studio's blue. `clock` goes in the top bar beside
 * the title, in its own column, so it can never sit on the category or the
 * clue. `bar` false drops the bar (the title card is its own title). `inline`
 * renders it in the page's flow instead of over it, for a page that already
 * owns the screen.
 */
export function FinalStage({
  children, clock = null, bar = true, inline = false, wide = false,
  className = '', innerClassName = '',
}) {
  return (
    <div className={`final-stage${inline ? ' is-inline' : ''}${wide ? ' is-wide' : ''} ${className}`.trim()}>
      <div className={`final-stage-inner ${innerClassName}`.trim()}>
        {bar && (
          <div className="final-stage-bar">
            <FinalWordmark />
            {clock && <div className="final-clock">{clock}</div>}
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

/**
 * One phase under the bar, faded in as it changes. Inside AnimatePresence,
 * give each phase its own `key`. `split` lays a phone on its side out in two
 * columns, the first child beside the rest.
 */
export function FinalStep({ split = false, className = '', children }) {
  return (
    <motion.div
      className={`final-step${split ? ' is-split' : ''} ${className}`.trim()}
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: -10 }}
      transition={{ duration: 0.3 }}
    >
      {children}
    </motion.div>
  );
}

/** FINAL JEOPARDY! in the board's face. `hero` is the title card's size. */
export function FinalWordmark({ hero = false }) {
  const Tag = hero ? 'h1' : 'p';
  return <Tag className={`final-wordmark${hero ? ' is-hero' : ''}`}>Final Jeopardy!</Tag>;
}

/**
 * The category on one board tile, as the show lights it before the wagers.
 * `label` is a small line above the tile ("The category").
 */
export function FinalCategory({ category, hero = false, label = null, className = '' }) {
  return (
    <div className={`final-category ${className}`.trim()}>
      {label && <p className="final-kicker">{label}</p>}
      <div className={`final-tile${hero ? ' is-hero' : ''}`}>
        <span className="final-tile-name">{category}</span>
      </div>
    </div>
  );
}

/** The title card, then the category turning over on its tile. */
export function FinalTitleCard({ category, className = '' }) {
  return (
    <div className={`final-title-card ${className}`.trim()}>
      <motion.div
        initial={{ opacity: 0, scale: 0.85 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.5, ease: [0.16, 1, 0.3, 1] }}
      >
        <FinalWordmark hero />
      </motion.div>
      {category && (
        <motion.div
          initial={{ opacity: 0, rotateX: -90 }}
          animate={{ opacity: 1, rotateX: 0 }}
          transition={{ delay: 0.7, duration: 0.55, ease: [0.16, 1, 0.3, 1] }}
          style={{ transformPerspective: 900 }}
        >
          <FinalCategory category={category} hero label="The category is" />
        </motion.div>
      )}
    </div>
  );
}

/**
 * Where a wager is written. `value` is what the box shows and `onChange` gets
 * the raw text; the caller clamps it. `chips` are quick amounts as
 * [{ label, value }]. Enter, or the button, calls `onSubmit`.
 */
export function FinalWager({
  score, limit, value, onChange, onSubmit, chips = [], submitLabel = 'Lock In Wager',
  disabled = false, autoFocus = false, inputClassName = '', submitClassName = '', className = '',
}) {
  const form = useRef(null);
  const shown = String(value ?? '');
  // A comma is about half a digit wide; the box keeps to the figure either way.
  const digits = Math.max(1, shown.replace(/\D/g, '').length + (shown.match(/,/g) || []).length * 0.5);
  return (
    <form
      ref={form}
      className={`final-wager ${className}`.trim()}
      noValidate
      onSubmit={(e) => { e.preventDefault(); if (!disabled) onSubmit?.(); }}
    >
      {/* The limit is the score whenever the score is above $0, and two
          columns of the same figure read as a mistake. */}
      {limit === score ? (
        <p className="final-wager-note">Wager up to your score <strong>{money(score)}</strong></p>
      ) : (
        <dl className="final-wager-facts">
          <div><dt>Your score</dt><dd>{money(score)}</dd></div>
          <div><dt>Wager up to</dt><dd>{money(limit)}</dd></div>
        </dl>
      )}
      <label className="final-wager-entry">
        <span className="final-wager-dollar" aria-hidden="true">$</span>
        <input
          type="text"
          inputMode="numeric"
          pattern="[0-9,]*"
          autoComplete="off"
          enterKeyHint="done"
          aria-label="Your wager in dollars"
          className={`final-wager-input ${inputClassName}`.trim()}
          value={value}
          style={{ '--digits': digits }}
          placeholder="0"
          onChange={(e) => onChange?.(e.target.value)}
          onFocus={() => keepInView(form.current)}
          autoFocus={autoFocus}
        />
      </label>
      {chips.length > 0 && (
        <div className="final-chips" style={{ '--chips': chips.length }}>
          {chips.map((c) => (
            <button
              key={c.label}
              type="button"
              className={`final-chip${Number(shown.replace(/\D/g, '') || 0) === c.value ? ' is-on' : ''}`}
              onClick={() => onChange?.(String(c.value))}
            >
              {c.label}
            </button>
          ))}
        </div>
      )}
      <button type="submit" className={`final-go ${submitClassName}`.trim()} disabled={disabled}>
        {submitLabel}
      </button>
    </form>
  );
}

/* The phone keyboard comes up over the lower half of the screen; the box and
   its button are scrolled clear of it once it has. */
function keepInView(el) {
  setTimeout(() => el?.scrollIntoView?.({ block: 'end' }), 320);
}

/**
 * The clue on its blue screen, the category above it. `compact` gives up
 * size once there is a response to write under it. `screenClassName` lands
 * on the screen itself.
 */
// Past this many letters a clue is set smaller, so it and its button share a phone.
const LONG_CLUE = 180;

export function FinalClue({ category, clue, media = null, compact = false, className = '', screenClassName = '' }) {
  return (
    <section className={`final-clue${compact ? ' is-compact' : ''}${String(clue ?? '').length > LONG_CLUE ? ' is-long' : ''} ${className}`.trim()}>
      {category && <p className="final-clue-category">{category}</p>}
      <div className={`final-clue-screen ${screenClassName}`.trim()}>
        <ClueScreen clue={media} text={clue} textClassName="final-clue-text" />
      </div>
    </section>
  );
}

/**
 * The podium's screen, written on by hand. `awaiting` holds what was written,
 * greyed, while the ruling is out.
 */
export function FinalResponse({
  value, onChange, onSubmit, awaiting = false, disabled = false, submitLabel = 'Submit Answer',
  label = 'Your response', placeholder = 'What is…', autoFocus = false,
  inputClassName = '', submitClassName = '', className = '',
  // Given, the podium also has a drawing screen beside the typed one.
  onSketch = null,
}) {
  const form = useRef(null);
  const input = useRef(null);
  const [mode, setMode] = useState('type');
  const drawing = onSketch && mode === 'draw';
  const pick = (next) => {
    setMode(next);
    if (next === 'type') setTimeout(() => input.current?.focus(), 0);
  };
  return (
    <form
      ref={form}
      className={`final-response${awaiting ? ' is-awaiting' : ''}${drawing ? ' is-drawing' : ''} ${className}`.trim()}
      aria-busy={awaiting}
      onSubmit={(e) => { e.preventDefault(); if (!disabled && !awaiting) onSubmit?.(); }}
    >
      {onSketch && (
        <div className="final-response-modes" role="tablist" aria-label="Write or draw">
          {[['type', 'Type'], ['draw', 'Draw']].map(([id, text]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={mode === id}
              className={`final-response-mode${mode === id ? ' is-on' : ''}`}
              onClick={() => pick(id)}
            >
              {text}
            </button>
          ))}
        </div>
      )}
      {/* Both screens stay mounted, so switching never loses a drawing. */}
      <label className="final-response-screen" hidden={drawing}>
        <span className="final-kicker">{label}</span>
        <input
          ref={input}
          type="text"
          className={`final-response-input ${inputClassName}`.trim()}
          value={value}
          onChange={(e) => onChange?.(e.target.value)}
          onFocus={() => keepInView(form.current)}
          placeholder={placeholder}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck="false"
          enterKeyHint="done"
          maxLength={200}
          readOnly={awaiting}
          autoFocus={autoFocus}
        />
      </label>
      {onSketch && (
        <div className="final-response-screen is-sketch" hidden={!drawing}>
          <span className="final-kicker">Draw anything</span>
          <FinalSketch onChange={onSketch} disabled={awaiting} />
          {/* The typed response is the one that counts; say so where they draw. */}
          <p className="final-sketch-note">
            {value.trim()
              ? <>Graded: <span className="final-sketch-typed">{value.trim()}</span></>
              : <>Your typed response is the one that gets graded. <button type="button" className="final-sketch-link" onClick={() => pick('type')}>Type it</button></>}
          </p>
        </div>
      )}
      <button type="submit" className={`final-go ${submitClassName}`.trim()} disabled={disabled || awaiting}>
        {submitLabel}
      </button>
    </form>
  );
}

/** A locked-in line while the others write: "Wager locked in", and why we wait. */
export function FinalWaiting({ title, detail = null, className = '' }) {
  return (
    <div className={`final-waiting ${className}`.trim()} role="status">
      <p className="final-waiting-title">{title}</p>
      {detail && <p className="final-waiting-detail">{detail}</p>}
    </div>
  );
}

const STEPS = 4; // response, ruling, wager, new score

/**
 * One contestant's reveal, in the show's order: the response, the ruling, the
 * wager, the new score. `step` (0 to 4) says how far along it is, for a room
 * that paces it; left out, the card plays itself through at `beat` ms a step,
 * or all at once for anyone who asked for less motion. `before` is shown on
 * the score until the last step turns it over to `after`. `correct` null is
 * a ruling not yet made. `name` may be a drawn signature. `sketch` is what
 * they drew on the podium, shown above what they typed.
 */
export function FinalReveal({
  name = null, response, correct, wager, before = null, after, sketch = null,
  step = null, beat = 750, className = '', rulingClassName = '',
}) {
  const still = usePrefersReducedMotion();
  const [played, setPlayed] = useState(still ? STEPS : 0);
  useEffect(() => {
    if (step != null || still) return undefined;
    const timers = Array.from({ length: STEPS }, (_, i) => setTimeout(() => setPlayed(i + 1), beat * (i + 0.6)));
    return () => timers.forEach(clearTimeout);
  }, [step, still, beat]);
  const at = step != null ? step : (still ? STEPS : played);
  const shown = (n) => ({ 'data-shown': at >= n, 'aria-hidden': at >= n ? undefined : true });
  const tone = correct == null ? '' : correct ? ' is-right' : ' is-wrong';
  const given = (response || '').trim();
  const score = at >= 4 || before == null ? after : before;

  return (
    <article className={`final-reveal${tone} ${className}`.trim()} aria-live="polite">
      <div className="final-reveal-screen" {...shown(1)}>
        {name && <div className="final-reveal-name">{name}</div>}
        {sketch && <img className="final-reveal-sketch" src={sketch} alt="" />}
        <p className={`final-reveal-response${given ? '' : ' is-blank'}${sketch ? ' has-sketch' : ''}`}>{given || 'No response'}</p>
      </div>
      <div className={`final-reveal-ruling ${rulingClassName}`.trim()} {...shown(2)}>
        {correct != null && <Mark ok={correct} />}
        <span>{correct == null ? 'Ruling to come' : correct ? 'Correct' : 'Incorrect'}</span>
      </div>
      <div className="final-reveal-wager" {...shown(3)}>
        <span className="final-reveal-label">Wager</span>
        {/* Nothing won or lost on a $0 wager, so no sign on it either. */}
        <strong className={wager ? '' : 'is-even'}>{correct == null || !wager ? money(wager) : signedMoney(correct ? wager : -wager)}</strong>
      </div>
      <div className={`final-reveal-score${at >= 4 ? ' is-new' : ''}`} {...(before == null ? shown(4) : {})}>
        <span className="final-reveal-label">{at >= 4 ? 'Final score' : 'Going in'}</span>
        <strong className={score < 0 ? 'is-negative' : ''}>{money(score)}</strong>
      </div>
    </article>
  );
}

/** Several reveals side by side on a wide screen, stacked on a phone. */
export function FinalPodiums({ children, className = '' }) {
  return <div className={`final-podiums ${className}`.trim()}>{children}</div>;
}

/** The correct response, once it is out. */
export function FinalTruth({ response, label = 'The correct response', className = '' }) {
  return (
    <div className={`final-truth ${className}`.trim()}>
      <p className="final-kicker">{label}</p>
      <p className="final-truth-text">{response}</p>
    </div>
  );
}

/** The row of what comes next under a reveal: the one gold button, and quiet ones beside it. */
export function FinalActions({ children, className = '' }) {
  return <div className={`final-actions ${className}`.trim()}>{children}</div>;
}

/**
 * A room's reveal: every podium stands from the start with its name and the
 * score going in, and the show goes down them one at a time, each played
 * through before the next. `entries` come in the order to reveal them, as
 * FinalReveal's props plus a `key`. `children` (the correct response, what
 * comes next) come up once the last podium has played. On a phone, where the
 * podiums stack, the one being revealed is scrolled into view.
 */
export function FinalRoll({ entries, beat = 750, children = null, className = '' }) {
  const still = usePrefersReducedMotion();
  const total = entries.length * STEPS;
  const [tick, setTick] = useState(0);
  const box = useRef(null);
  const rest = useRef(null);
  useEffect(() => {
    if (still) return undefined;
    const timers = Array.from({ length: total }, (_, i) => setTimeout(() => setTick(i + 1), beat * (i + 0.6)));
    return () => timers.forEach(clearTimeout);
  }, [still, beat, total]);
  const at = still ? total : tick;
  const done = at >= total;
  const live = done ? -1 : Math.floor(at / STEPS);

  useEffect(() => {
    if (still) return;
    const el = done ? rest.current : box.current?.children[live];
    el?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }, [still, done, live]);

  return (
    <>
      <div ref={box} className={`final-podiums final-roll ${className}`.trim()}>
        {entries.map(({ key, ...reveal }, i) => {
          const step = Math.min(Math.max(at - i * STEPS, 0), STEPS);
          const state = step === 0 ? ' is-next' : step < STEPS ? ' is-live' : '';
          return <FinalReveal key={key} {...reveal} step={step} className={`is-standing${state}`} />;
        })}
      </div>
      {children && done && (
        <motion.div
          ref={rest}
          className="final-roll-after"
          initial={still ? false : { opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
        >
          {children}
        </motion.div>
      )}
    </>
  );
}

import { useEffect, useRef } from 'react';
import { motion } from 'framer-motion';
import { usePrefersReducedMotion } from '../../hooks/useMediaQuery';
import './GameBoard.css';

/* A viewer who has touched, scrolled or keyed the page this recently is
   reading something, and the board does not scroll out from under them to
   follow the picker. */
const FOLLOW_IDLE_MS = 2500;
/* And the picker has to rest on a tile this long before the page goes to it. */
const FOLLOW_SETTLE_MS = 300;

/* The picker's name on the tile they are pointing at. */
function PickerTag({ name }) {
  return <span className="picker-tag" aria-hidden="true">{name}</span>;
}

export default function GameBoard({
  categories,
  questions,
  pointValues,
  onQuestionSelect,
  onNewGame,
  disabled = false,
  revealedQuestions = null, // Set() for multiplayer, null for single player
  onSuggest,
  suggestions = {},
  players = [],
  suggestMode = false,
  /* Where the player with the board is pointing, drawn for everyone else:
     { categoryIndex, pointIndex (null for a whole category), name, color }. */
  pointer = null,
  /* Given to the player with the board: called with the tile under their
     mouse or finger, a category, or (null, null) when they leave the board. */
  onPoint,
}) {
  const boardRef = useRef(null);
  const reduceMotion = usePrefersReducedMotion();

  /* On a screen too small for the whole board, keep the picker's tile in
     view, unless the viewer is busy with the page themselves. */
  /* Watched for the whole time the board is up, not only while something is
     pointed at: a viewer who scrolled while the picker was off the board is
     still busy when the picker comes back to it. */
  const lastOwnMove = useRef(0);
  useEffect(() => {
    const mark = () => { lastOwnMove.current = Date.now(); };
    const events = ['touchstart', 'wheel', 'keydown'];
    events.forEach((e) => window.addEventListener(e, mark, { passive: true }));
    return () => events.forEach((e) => window.removeEventListener(e, mark));
  }, []);
  /* Followed by where it points, not by the object, which is rebuilt
     whenever a score or a name changes. */
  const followCategory = pointer?.categoryIndex ?? null;
  const followPoint = pointer?.pointIndex ?? null;
  useEffect(() => {
    if (followCategory === null || !boardRef.current) return undefined;
    // A desktop shows the whole board; only a phone or a tablet needs to follow.
    if (!window.matchMedia?.('(hover: none), (max-width: 768px)').matches) return undefined;
    /* Only once the pointer has rested, as the wheel does: a mouse sweeping
       a desktop board would otherwise scroll a phone's page back and forth. */
    const timer = setTimeout(() => {
      if (Date.now() - lastOwnMove.current < FOLLOW_IDLE_MS) return;
      const selector = followPoint === null
        ? `.category-header[data-category="${followCategory}"]`
        : `.question-cell[data-category="${followCategory}"][data-point="${followPoint}"]`;
      const node = boardRef.current?.querySelector(selector);
      if (!node?.getBoundingClientRect) return;
      const box = node.getBoundingClientRect();
      const offscreen = box.top < 0 || box.bottom > window.innerHeight || box.left < 0 || box.right > window.innerWidth;
      if (offscreen) node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: reduceMotion ? 'auto' : 'smooth' });
    }, FOLLOW_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [followCategory, followPoint, reduceMotion]);

  const isPointed = (categoryIndex, pointIndex) => Boolean(pointer)
    && pointer.categoryIndex === categoryIndex && pointer.pointIndex === pointIndex;
  const pointerStyle = pointer ? { '--picker-color': pointer.color } : undefined;
  /* A mouse says where it is by hovering; a finger by pressing. */
  const hover = (categoryIndex, pointIndex) => (e) => {
    if (onPoint && e.pointerType !== 'touch') onPoint(categoryIndex, pointIndex);
  };
  const press = (categoryIndex, pointIndex) => () => onPoint?.(categoryIndex, pointIndex);

  // Helper to check if question is revealed
  const isQuestionRevealed = (categoryIndex, pointIndex) => {
    // For multiplayer, use the revealedQuestions Set
    if (revealedQuestions) {
      return revealedQuestions.has(`${categoryIndex}-${pointIndex}`);
    }
    // For single player, check the question object
    const question = questions[categoryIndex]?.[pointIndex];
    return question?.revealed;
  };

  const getSuggestionsForCell = (catIdx, ptIdx) => {
    return Object.entries(suggestions)
      .filter(([, s]) => s && s.categoryIndex === catIdx && s.pointIndex === ptIdx)
      .map(([playerId]) => playerId);
  };

  const handleCellClick = (categoryIndex, pointIndex) => {
    if (isQuestionRevealed(categoryIndex, pointIndex)) return;
    if (suggestMode && onSuggest) {
      onSuggest(categoryIndex, pointIndex);
      return;
    }
    if (disabled) return;
    onQuestionSelect(categoryIndex, pointIndex);
  };

  return (
    <div
      ref={boardRef}
      className={`game-board ${disabled && !suggestMode ? 'disabled' : ''}`}
      // Six columns, or the board's own count: a Disney board may have five.
      style={{ '--board-cols': categories.length || 6 }}
      onPointerLeave={onPoint ? (e) => { if (e.pointerType !== 'touch') onPoint(null, null); } : undefined}
    >
      {/* Category Headers */}
      <div className="categories-row">
        {categories.map((category, index) => (
          <motion.div
            key={index}
            className={`category-header ${isPointed(index, null) ? 'is-pointed' : ''}`}
            data-category={index}
            style={isPointed(index, null) ? pointerStyle : undefined}
            onPointerEnter={hover(index, null)}
            onPointerDown={press(index, null)}
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: index * 0.1 }}
          >
            {category}
            {isPointed(index, null) && <PickerTag name={pointer.name} />}
          </motion.div>
        ))}
      </div>

      {/* Questions Grid */}
      <div className="questions-grid">
        {pointValues.map((points, pointIndex) => (
          <div key={pointIndex} className="question-row">
            {categories.map((_, categoryIndex) => {
              const isRevealed = isQuestionRevealed(categoryIndex, pointIndex);
              const isClickable = !isRevealed && (!disabled || suggestMode);
              const cellSuggestions = getSuggestionsForCell(categoryIndex, pointIndex);
              const pointed = !isRevealed && isPointed(categoryIndex, pointIndex);
              // The picker is on this cell's category as a whole (a phone's wheel).
              const inColumn = !isRevealed && Boolean(pointer)
                && pointer.pointIndex === null && pointer.categoryIndex === categoryIndex;
              /* A played tile is not a pick, so pointing at one points at
                 its category. */
              const pointAt = isRevealed ? null : pointIndex;

              return (
                <motion.div
                  key={categoryIndex}
                  className={`question-cell ${isRevealed ? 'revealed' : ''} ${disabled && !suggestMode && !isRevealed ? 'not-my-turn' : ''} ${suggestMode && !isRevealed ? 'suggest-mode' : ''} ${pointed ? 'is-pointed' : ''} ${inColumn ? 'in-pointed-column' : ''}`}
                  data-category={categoryIndex}
                  data-point={pointIndex}
                  style={pointed || inColumn ? pointerStyle : undefined}
                  onClick={() => handleCellClick(categoryIndex, pointIndex)}
                  onPointerEnter={hover(categoryIndex, pointAt)}
                  onPointerDown={press(categoryIndex, pointAt)}
                  initial={{ opacity: 0, scale: 0.9 }}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={{ delay: (pointIndex * 6 + categoryIndex) * 0.02 }}
                  whileHover={isClickable ? { scale: 1.02, backgroundColor: suggestMode ? '#2a1080' : '#1a2080' } : {}}
                  whileTap={isClickable ? { scale: 0.98 } : {}}
                >
                  {isRevealed ? '' : `$${points}`}
                  {pointed && <PickerTag name={pointer.name} />}
                  {cellSuggestions.length > 0 && !isRevealed && (
                    <div className="suggestion-indicators">
                      {cellSuggestions.map(pid => {
                        const player = players.find(p => p.id === pid);
                        const name = player?.displayName || player?.name || '?';
                        return (
                          <span key={pid} className="suggestion-dot" title={name}>
                            {name.charAt(0).toUpperCase()}
                          </span>
                        );
                      })}
                    </div>
                  )}
                </motion.div>
              );
            })}
          </div>
        ))}
      </div>

      {/* New Game Button - only show if onNewGame provided */}
      {onNewGame && (
        <motion.button
          className="new-game-button"
          onClick={onNewGame}
          whileHover={{ scale: 1.02 }}
          whileTap={{ scale: 0.98 }}
        >
          Back to Menu
        </motion.button>
      )}
    </div>
  );
}

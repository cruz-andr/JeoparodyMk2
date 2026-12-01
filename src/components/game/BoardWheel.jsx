import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { usePrefersReducedMotion } from '../../hooks/useMediaQuery';
import { answerMark } from '../../stores/dailyLogic';
import './BoardWheel.css';

/**
 * The board as a wheel, for phones.
 *
 * A six by five grid needs about 600px to be legible and a phone gives about
 * 360, which is why the flat board renders its category names at 8px. Here the
 * board turns: one category per row, five rows on screen, and the middle three
 * are playable.
 *
 * It loops: past the last category comes the first again, so there is no top
 * or bottom to hit and every category is reachable in either direction. The
 * position is an unbounded number and each row reads its category through a
 * modulo, which is why nothing here clamps.
 *
 * The wheel tracks your thumb 1:1 and coasts on release, rather than stepping
 * one category per swipe. It does this by hand because CSS scroll snap cannot:
 * on iOS, snapping disables momentum outright, so a native scroller would give
 * exactly the one-category-per-flick stiffness this is here to avoid.
 * See https://bugs.webkit.org/show_bug.cgi?id=243582
 */

/* Held for as long as the wheel is on screen and released on the way out, so
   every other page keeps scrolling normally. Owned here rather than by the
   page, because forgetting it does not look like a missing class, it looks
   like the board is broken. */
function useHeldDocument() {
  useEffect(() => {
    document.body.classList.add('wheel-locked');
    return () => document.body.classList.remove('wheel-locked');
  }, []);
}

const VISIBLE_RADIUS = 3; // rows kept in the DOM either side of centre
const PLAYABLE_RADIUS = 1; // rows that can be tapped either side of centre
const SLOT = 150; // px per category, matching the band spacing
const DRAG_SLOP = 10; // past this, the gesture is a swipe and not a tap
const COAST_MS = 190; // how far a flick's velocity is allowed to carry
const MIN_SETTLE_MS = 340;
const MAX_SETTLE_MS = 1100;
const SETTLE_BASE_MS = 380; // the cost of moving at all
const SETTLE_PER_ROW_MS = 150; // and of each category crossed
const VELOCITY_WINDOW_MS = 90; // only the end of the drag decides the throw
/* Following the player with the board. A viewer who has touched the wheel
   this recently is choosing for themselves and is not turned away from it;
   and a pointer has to rest this long before the wheel goes after it, so a
   mouse sweeping a desktop board does not spin every phone in the room. */
const FOLLOW_IDLE_MS = 2500;
const FOLLOW_SETTLE_MS = 300;
/* While the picker's own phone wheel is turning it says where it is about
   ten times a second (spin), and every other wheel eases to each report in
   this long, so it turns with theirs instead of waiting for it to stop. A
   little longer than the gap between reports keeps it moving, not stepping. */
const LIVE_FOLLOW_MS = 160;

/* Tilt, scale and fade read off four stops by distance from centre. The old
   version switched between three fixed tiers, so a row changed size in one
   jump as it crossed; interpolating means there is nothing to pop between. */
const TILT = [0, 20, 46, 62];
const SCALE = [1, 0.74, 0.48, 0.33];
const FADE = [1, 0.72, 0.2, 0];

function stopAt(distance, stops) {
  const d = Math.min(Math.abs(distance), stops.length - 1);
  const low = Math.floor(d);
  const high = Math.min(low + 1, stops.length - 1);
  return stops[low] + (stops[high] - stops[low]) * (d - low);
}

/* Cubic, not quintic. A quintic ease out covers roughly four fifths of the
   distance in the first third of its duration, which reads as a snap followed
   by a crawl: the rows you flicked past are gone before you can see them, and
   the wheel looks sped up however long the duration is. Cubic starts at three
   times the average speed rather than five, so the travel stays legible. */
const easeOut = (t) => 1 - (1 - t) ** 3;

export default function BoardWheel({
  categories = [],
  answers = [],
  pointValues = [],
  onSelect,
  /* Where the player with the board is pointing, for everyone else:
     { categoryIndex, pointIndex (null for a whole category), spin, name, color }.
     The wheel turns with it, unless the viewer is using it. */
  pointer = null,
  /* Given to the player with the board: told the category the wheel has
     turned to, where it is while it turns, and the tile under a finger as
     it presses. */
  onPoint,
}) {
  useHeldDocument();
  const [settled, setSettled] = useState(0);
  const reduceMotion = usePrefersReducedMotion();

  const wheelRef = useRef(null);
  const trackRef = useRef(null);
  const bandRefs = useRef(new Map());

  const offset = useRef(0); // fractional category position, the whole state of the wheel
  const settledRef = useRef(0);
  const frame = useRef(null);
  const glide = useRef(null); // { from, to, start, duration }
  const drag = useRef(null); // { startY, startOffset, samples }
  const moved = useRef(false);
  const pending = useRef(null); // what to run once the wheel stops
  const lastOwnMove = useRef(-Infinity); // when this viewer last touched the wheel

  const count = categories.length;
  const rowCount = pointValues.length;

  // Rows are addressed by an unbounded "slot" that can run past either end or
  // go negative; this is the category it actually shows.
  const wrap = useCallback(
    (slot) => (count > 0 ? ((slot % count) + count) % count : 0),
    [count]
  );
  const answerAt = (categoryIndex, pointIndex) =>
    answers[categoryIndex * rowCount + pointIndex];

  /* Transforms are written straight to the DOM rather than through state: at
     60fps a re-render per frame would cost more than the motion is worth.
     React only hears about the wheel when the centred category changes. */
  const paint = useCallback(() => {
    const at = offset.current;
    if (trackRef.current) {
      trackRef.current.style.transform = `translate3d(0, ${-at * SLOT}px, 0)`;
    }
    bandRefs.current.forEach((node, index) => {
      if (!node) return;
      const d = index - at;
      const tilt = -Math.sign(d) * stopAt(d, TILT);
      node.style.transform = `rotateX(${tilt}deg) scale(${stopAt(d, SCALE)})`;
      node.style.opacity = stopAt(d, FADE);
    });
  }, []);

  const syncSettled = useCallback(() => {
    const next = Math.round(offset.current);
    if (next !== settledRef.current) {
      settledRef.current = next;
      setSettled(next);
    }
  }, []);

  /* Spinning one way for long enough would otherwise walk the slot number up
     for ever. At rest, slide both the position and the window back by whole
     turns: the same categories sit in the same places, so nothing moves. */
  const rebase = useCallback(() => {
    if (count === 0) return;
    const turns = Math.floor(settledRef.current / count) * count;
    if (turns === 0) return;
    offset.current -= turns;
    settledRef.current -= turns;
    setSettled(settledRef.current);
  }, [count]);

  const tick = useCallback(() => {
    /* Turning by a swipe or a glide, not a finger resting on a tile (that one
       is showing the room the tile, from onTouchStart). */
    const turning = Boolean(glide.current || (drag.current && moved.current));
    const run = glide.current;
    if (run) {
      const t = Math.min(1, (performance.now() - run.start) / run.duration);
      offset.current = run.from + (run.to - run.from) * easeOut(t);
      if (t >= 1) {
        offset.current = run.to;
        glide.current = null;
      }
    }

    paint();
    syncSettled();
    if (turning) report.current?.(true);

    if (glide.current || drag.current) {
      frame.current = requestAnimationFrame(tick);
      return;
    }
    frame.current = null;
    rebase();
    if (turning) report.current?.(false);
    const after = pending.current;
    pending.current = null;
    if (after) after();
  }, [paint, rebase, syncSettled]);

  const startLoop = useCallback(() => {
    if (frame.current === null) frame.current = requestAnimationFrame(tick);
  }, [tick]);

  /** Animate to a whole category, then run `after` once it has actually landed. */
  const glideTo = useCallback(
    (target, after) => {
      const to = target;
      const from = offset.current;
      const distance = Math.abs(to - from);

      if (reduceMotion || distance < 0.002) {
        offset.current = to;
        paint();
        syncSettled();
        if (after) after();
        return;
      }

      glide.current = {
        from,
        to,
        start: performance.now(),
        // longer throws take longer, but not proportionally: a five category
        // flick should feel fast, not five times the length of a one.
        duration: Math.min(
          MAX_SETTLE_MS,
          Math.max(MIN_SETTLE_MS, SETTLE_BASE_MS + distance * SETTLE_PER_ROW_MS)
        ),
      };
      pending.current = after || null;
      startLoop();
    },
    [paint, reduceMotion, startLoop, syncSettled]
  );

  /** Ease quickly to a fractional position: following a wheel that is still turning. */
  const glideLive = useCallback(
    (target) => {
      const run = glide.current;
      if (run && Math.abs(run.to - target) < 0.01) return; // already on its way there
      if (!run && Math.abs(offset.current - target) < 0.002) return; // already there
      if (reduceMotion) {
        offset.current = target;
        paint();
        syncSettled();
        return;
      }
      glide.current = { from: offset.current, to: target, start: performance.now(), duration: LIVE_FOLLOW_MS };
      pending.current = null;
      startLoop();
    },
    [paint, reduceMotion, startLoop, syncSettled]
  );

  const onTouchStart = (e) => {
    glide.current = null; // catching a moving wheel stops it, as it should
    pending.current = null;
    moved.current = false;
    lastOwnMove.current = performance.now();
    /* The tile under the finger, for the room to see before it is let go. */
    const tile = e.target?.closest?.('.wheel-tile');
    if (onPoint && tile && !tile.disabled) {
      onPoint(Number(tile.dataset.category), Number(tile.dataset.point));
    }
    const y = e.touches[0]?.clientY ?? 0;
    drag.current = {
      startY: y,
      startOffset: offset.current,
      samples: [{ t: performance.now(), y }],
    };
    startLoop();
  };

  const onTouchMove = (e) => {
    const held = drag.current;
    if (!held) return;
    // Nothing here scrolls, and touch-action alone does not stop iOS starting
    // a rubber band, so the gesture has to be claimed outright.
    e.preventDefault();

    const y = e.touches[0]?.clientY ?? 0;
    const dy = y - held.startY;
    if (Math.abs(dy) > DRAG_SLOP) moved.current = true;

    offset.current = held.startOffset - dy / SLOT;

    const now = performance.now();
    held.samples.push({ t: now, y });
    while (held.samples.length > 2 && now - held.samples[0].t > VELOCITY_WINDOW_MS) {
      held.samples.shift();
    }
  };

  const onTouchEnd = () => {
    const held = drag.current;
    if (!held) return;
    drag.current = null;

    const first = held.samples[0];
    const last = held.samples[held.samples.length - 1];
    const elapsed = last.t - first.t;
    // px/ms of thumb, converted to categories/ms. Negative dy raises the offset.
    const velocity = elapsed > 0 ? -((last.y - first.y) / elapsed) / SLOT : 0;

    // A throw stops one short of a full turn. Allowing the whole turn means the
    // hardest possible flick lands exactly where it started, which reads as the
    // wheel having ignored you.
    const coast = velocity * COAST_MS;
    const limit = Math.max(1, count - 1);
    glideTo(Math.round(offset.current + Math.max(-limit, Math.min(limit, coast))));
  };

  /* Registered by hand because React's touchmove is passive and so can never
     preventDefault. Held in a ref so the listeners bind once and still see
     current state. */
  const handlers = useRef(null);
  handlers.current = { onTouchStart, onTouchMove, onTouchEnd };

  useEffect(() => {
    const node = wheelRef.current;
    if (!node) return undefined;

    const start = (e) => handlers.current.onTouchStart(e);
    const move = (e) => handlers.current.onTouchMove(e);
    const end = () => handlers.current.onTouchEnd();

    node.addEventListener('touchstart', start, { passive: true });
    node.addEventListener('touchmove', move, { passive: false });
    node.addEventListener('touchend', end, { passive: true });
    node.addEventListener('touchcancel', end, { passive: true });
    return () => {
      node.removeEventListener('touchstart', start);
      node.removeEventListener('touchmove', move);
      node.removeEventListener('touchend', end);
      node.removeEventListener('touchcancel', end);
    };
  }, []);

  // A frame or a pending open that outlives the page would run into a screen
  // that no longer exists.
  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      pending.current = null;
    },
    []
  );

  useLayoutEffect(() => {
    paint();
  });

  /**
   * A tap on the centre row opens straight away. A tap on a neighbour rolls it
   * in first, then opens: the second beat is what makes an angled target feel
   * deliberate rather than lucky.
   */
  const handleTile = (slot, pointIndex) => {
    lastOwnMove.current = performance.now();
    if (moved.current) return; // this click is the tail of a swipe
    if (drag.current) return;
    const categoryIndex = wrap(slot);
    if (answerAt(categoryIndex, pointIndex)?.revealed) return;

    if (Math.abs(slot - settled) > PLAYABLE_RADIUS) {
      glideTo(slot); // context row: just bring it in
      return;
    }
    glideTo(slot, () => onSelect(categoryIndex, pointIndex));
  };

  /** The nearest slot showing `categoryIndex`, in whichever direction is shorter. */
  const nearestSlot = (categoryIndex) => {
    const here = Math.round(offset.current);
    const ahead = wrap(categoryIndex - here);
    return here + (ahead > count / 2 ? ahead - count : ahead);
  };

  const onKeyDown = (e) => {
    const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    const jump = { Home: 0, End: count - 1 }[e.key];
    if (step === undefined && jump === undefined) return;

    e.preventDefault();
    lastOwnMove.current = performance.now();
    // Focus lives on the container while arrowing. A tile that scrolls out to
    // a context row becomes disabled, and the browser would drop focus to the
    // body, after which no further arrow key reaches the wheel at all.
    wheelRef.current?.focus();
    glideTo(
      step !== undefined ? Math.round(offset.current) + step : nearestSlot(jump)
    );
  };

  /* The player with the board: the room sees the category their wheel is on,
     as it turns, and from the moment the pick is theirs. While it is turning
     it also says exactly where it is (spin, 0 up to the number of
     categories), so the other phones turn with it; once it stops, the
     category alone, which the other wheels settle on. */
  const report = useRef(null);
  report.current = (turning) => {
    if (!onPoint || count === 0) return;
    const categoryIndex = wrap(Math.round(offset.current));
    if (!turning) {
      onPoint(categoryIndex, null);
      return;
    }
    let spin = Math.round((((offset.current % count) + count) % count) * 100) / 100;
    if (spin >= count) spin = 0;
    onPoint(categoryIndex, null, spin);
  };
  const centred = wrap(settled);
  /* And stops seeing it when the wheel goes: a phone turned sideways swaps
     it for the flat board, which says nothing until it is pointed at, and
     the room was left watching a category the picker had left. */
  useEffect(() => {
    if (!onPoint) return undefined;
    return () => onPoint(null, null);
  }, [onPoint]);
  useEffect(() => {
    if (!onPoint || count === 0) return;
    // Mid-turn, the frame loop is already saying where it is, spin and all.
    if (glide.current || (drag.current && moved.current)) return;
    onPoint(centred, null);
  }, [centred, onPoint, count]);

  /* Everyone else: the wheel turns with the picker's. While their phone
     wheel is turning it follows each report as it comes; when they rest on
     a category (or point at one on a desktop board) it settles there, once
     the pointer has rested a moment. A viewer who has touched their own
     wheel in the last couple of seconds is left alone, then brought back,
     which is why where this wheel is (settled) is asked about as well. */
  const followCategory = pointer?.categoryIndex ?? null;
  const followSpin = typeof pointer?.spin === 'number' ? pointer.spin : null;
  useEffect(() => {
    if (followCategory === null || count === 0) return undefined;
    let timer = null;
    /* The slot showing that position nearest this wheel, either way round. */
    const nearest = (position) => {
      const here = offset.current;
      let ahead = (((position - here) % count) + count) % count;
      if (ahead > count / 2) ahead -= count;
      return here + ahead;
    };
    const follow = () => {
      timer = null;
      const idleFor = drag.current ? 0 : performance.now() - lastOwnMove.current;
      if (idleFor < FOLLOW_IDLE_MS) {
        timer = setTimeout(follow, FOLLOW_IDLE_MS - idleFor);
        return;
      }
      if (followSpin !== null) {
        glideLive(nearest(followSpin));
        return;
      }
      const target = Math.round(nearest(followCategory));
      if (Math.abs(target - offset.current) < 0.002) return; // already there
      if (glide.current && glide.current.to === target) return;
      glideTo(target);
    };
    if (followSpin !== null) follow();
    else timer = setTimeout(follow, FOLLOW_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [followCategory, followSpin, settled, count, glideTo, glideLive]);

  if (count === 0) return null;

  // The rows on screen are a window that slides with the wheel, not the
  // category list: the same category can legitimately appear at both edges
  // when there are fewer categories than slots, which is what a wheel does.
  const slots = [];
  for (let slot = settled - VISIBLE_RADIUS; slot <= settled + VISIBLE_RADIUS; slot += 1) {
    slots.push(slot);
  }

  return (
    <div
      ref={wheelRef}
      className={`wheel ${reduceMotion ? 'no-motion' : ''}`}
      onKeyDown={onKeyDown}
      tabIndex={0}
      role="group"
      aria-label={`Game board, category ${wrap(settled) + 1} of ${count}, ${
        categories[wrap(settled)] ?? ''
      }. Use up and down arrows to change category.`}
    >
      <div className="wheel-track" ref={trackRef}>
        {slots.map((slot) => {
          const categoryIndex = wrap(slot);
          const name = categories[categoryIndex];
          const distance = Math.abs(slot - settled);
          const playable = distance <= PLAYABLE_RADIUS;
          const pointedHere = pointer?.categoryIndex === categoryIndex;
          const wholeBand = pointedHere && pointer.pointIndex === null;

          return (
            <div
              key={slot}
              ref={(node) => {
                if (node) bandRefs.current.set(slot, node);
                else bandRefs.current.delete(slot);
              }}
              className={`wheel-band d${Math.min(distance, 2)} ${
                playable ? 'playable' : 'context'
              }${wholeBand ? ' is-pointed' : ''}`}
              style={{
                top: `${slot * SLOT}px`,
                '--name-len': Math.max(String(name ?? '').length, 1),
                ...(pointedHere ? { '--picker-color': pointer.color } : {}),
              }}
            >
              <button
                type="button"
                className="wheel-name"
                onClick={() => !moved.current && glideTo(slot)}
                aria-label={`${name}, bring to centre`}
              >
                {name}
                {wholeBand && <span className="wheel-picker-tag" aria-hidden="true">{pointer.name}</span>}
              </button>

              <div className="wheel-row">
                {pointValues.map((points, pointIndex) => {
                  const answer = answerAt(categoryIndex, pointIndex);
                  const done = Boolean(answer?.revealed);
                  const mark = answerMark(answer);
                  const pointed = !done && pointedHere && pointer.pointIndex === pointIndex;

                  return (
                    <button
                      type="button"
                      key={pointIndex}
                      className={`wheel-tile ${done ? 'done' : ''}${pointed ? ' is-pointed' : ''}`}
                      data-category={categoryIndex}
                      data-point={pointIndex}
                      onClick={() => handleTile(slot, pointIndex)}
                      disabled={done || !playable}
                      aria-label={
                        done
                          ? `${name}, $${points}, ${
                              mark === 'correct' ? 'got it' : mark === 'passed' ? 'passed' : 'missed'
                            }`
                          : `${name}, $${points}`
                      }
                    >
                      {done ? (
                        <span
                          className={`mark ${
                            mark === 'correct' ? 'ok' : mark === 'passed' ? 'pass' : 'miss'
                          }`}
                        >
                          {mark === 'correct' ? '✓' : mark === 'passed' ? '–' : '✗'}
                        </span>
                      ) : (
                        <span className="wheel-value">${points}</span>
                      )}
                      {pointed && <span className="wheel-picker-tag on-tile" aria-hidden="true">{pointer.name}</span>}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      <div className="wheel-fade top" aria-hidden="true" />
      <div className="wheel-fade bottom" aria-hidden="true" />
    </div>
  );
}

import { useCallback, useRef, useState } from 'react';

/* The pad's own size, whatever size it is shown at. Small on purpose: the
   drawing is sent to everyone in a room at the reveal, and white strokes on
   nothing at this size come to a few kilobytes. The server takes up to
   150,000 characters (FINAL_SKETCH_MAX); one that somehow outgrows that is
   not sent rather than refused. */
const W = 480;
const H = 240;
const MAX_URL = 150_000;
const INK = '#ffffff';

function paint(ctx, strokes) {
  ctx.clearRect(0, 0, W, H);
  ctx.strokeStyle = INK;
  ctx.fillStyle = INK;
  ctx.lineWidth = 5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const pts of strokes) {
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0], pts[0][1], 2.5, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
  }
}

/**
 * The podium's drawing screen: whatever the player wants to draw beside
 * their typed response, as on the show's light pen. It is never graded.
 * `onChange` gets a transparent PNG data URL after each stroke, undo or
 * clear, or null once the pad is empty again. `disabled` stops drawing,
 * for a response being graded.
 */
export default function FinalSketch({ onChange, disabled = false }) {
  const canvas = useRef(null);
  const strokes = useRef([]);
  const live = useRef(null);
  const [count, setCount] = useState(0);

  const redraw = useCallback(() => {
    const ctx = canvas.current?.getContext('2d');
    if (ctx) paint(ctx, strokes.current);
  }, []);

  const publish = () => {
    setCount(strokes.current.length);
    if (!strokes.current.length) { onChange?.(null); return; }
    const url = canvas.current.toDataURL('image/png');
    onChange?.(url.length <= MAX_URL ? url : null);
  };

  const at = (e) => {
    const r = canvas.current.getBoundingClientRect();
    return [
      Math.round(((e.clientX - r.left) / r.width) * W * 10) / 10,
      Math.round(((e.clientY - r.top) / r.height) * H * 10) / 10,
    ];
  };

  const down = (e) => {
    if (disabled || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    // Keeps a stroke that wanders off the pad; a pointer the browser no longer tracks throws.
    try { canvas.current.setPointerCapture?.(e.pointerId); } catch { /* drawn without capture */ }
    live.current = [at(e)];
    strokes.current = [...strokes.current, live.current];
    redraw();
  };

  const move = (e) => {
    if (!live.current) return;
    e.preventDefault();
    live.current.push(at(e));
    redraw();
  };

  const up = () => {
    if (!live.current) return;
    live.current = null;
    publish();
  };

  const undo = () => {
    strokes.current = strokes.current.slice(0, -1);
    redraw();
    publish();
  };

  const clear = () => {
    strokes.current = [];
    redraw();
    publish();
  };

  return (
    <div className={`final-sketch${disabled ? ' is-awaiting' : ''}`}>
      <canvas
        ref={canvas}
        className="final-sketch-pad"
        width={W}
        height={H}
        role="img"
        aria-label={count ? 'Your drawing' : 'Drawing pad, empty'}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
        onLostPointerCapture={up}
      />
      {!count && <p className="final-sketch-hint" aria-hidden="true">Draw here</p>}
      <div className="final-sketch-tools">
        <button type="button" className="quiet-action" onClick={undo} disabled={disabled || !count}>Undo</button>
        <button type="button" className="quiet-action" onClick={clear} disabled={disabled || !count}>Clear</button>
      </div>
    </div>
  );
}

/**
 * Where the player with the board is pointing.
 *
 * In a room only one person can pick, and everyone else used to stare at a
 * still board until a clue jumped open. Now the picker's screen says which
 * tile is under their mouse (or their finger, or which category their phone's
 * wheel has turned to) and the rest of the room sees it outlined with their
 * name on it, the way you watch somebody across the table reach for a card.
 *
 * It is presence and nothing else. A pointer is never stored on the room and
 * never read by anything that decides the game: it is checked here, relayed,
 * and forgotten. A client can only point while it holds the board, so it
 * cannot be used to scribble on other people's screens, and only at a tile
 * that is still live.
 */

/* Phases with no board to point at. */
const NO_BOARD = new Set(['roundEnd', 'finalJeopardy', 'finished']);

const isIndex = (n, length) => Number.isInteger(n) && n >= 0 && n < length;
const blank = (v) => v === null || v === undefined;

/**
 * The pointer as the rest of the room is told it, or null when this player
 * may not point there. Whoever can pick a clue can point: the current picker,
 * or in a hosted room the host. Not while a clue is up, which is when a pick
 * cannot happen either. `categoryIndex` alone (pointIndex null) is a whole
 * category, which is what a phone's wheel shows; both null clears it.
 *
 * `spin` is where a phone's wheel is while it is turning: a fractional
 * category position, 0 up to the number of categories, so the other phones
 * in the room can turn their wheels with it rather than jumping once it
 * stops. Anything else in that place is dropped, not refused, so a pointer
 * from an older page still goes through.
 */
export function pointerFor(room, playerId, categoryIndex, pointIndex, spin = null) {
  const gs = room?.gameState;
  const board = gs?.questions;
  if (!Array.isArray(board) || board.length === 0) return null;
  const holder = room.type === 'host' ? room.hostId : gs.currentPickerId;
  if (!playerId || holder !== playerId) return null;
  if (gs.currentQuestion || NO_BOARD.has(gs.phase)) return null;

  if (blank(categoryIndex)) return { playerId, categoryIndex: null, pointIndex: null };
  if (!isIndex(categoryIndex, board.length)) return null;
  if (blank(pointIndex)) {
    const turning = typeof spin === 'number' && Number.isFinite(spin) && spin >= 0 && spin < board.length;
    return turning
      ? { playerId, categoryIndex, pointIndex: null, spin: Math.round(spin * 100) / 100 }
      : { playerId, categoryIndex, pointIndex: null };
  }
  const column = board[categoryIndex];
  if (!Array.isArray(column) || !isIndex(pointIndex, column.length)) return null;
  if (column[pointIndex]?.revealed) return null;
  return { playerId, categoryIndex, pointIndex };
}

/* The client sends at most ten a second, and only on a change. The server
   allows a little more, in bursts, so a few messages bunched up by the
   network are not dropped (the one dropped would be the newest, leaving the
   room looking at the wrong tile), while a client that floods is held to a
   trickle. */
export const POINT_RATE_PER_S = 12;
export const POINT_BURST = 6;

/** A per-socket allowance: allow(now) is true while it has budget left. */
export function createPointBudget({ rate = POINT_RATE_PER_S, burst = POINT_BURST } = {}) {
  let tokens = burst;
  let at = null;
  return {
    allow(now) {
      if (at !== null) tokens = Math.min(burst, tokens + ((now - at) / 1000) * rate);
      at = now;
      if (tokens < 1) return false;
      tokens -= 1;
      return true;
    },
  };
}

/**
 * Where the player with the board is pointing, as a room's screens handle it.
 *
 * The picker's page sends the tile under their mouse, the tile under their
 * finger, or the category their phone's wheel has turned to; everyone else's
 * page outlines it in the picker's colour with their name on it. The server
 * checks the sender holds the board and relays it (server/socket/presence.js).
 * This file is the part of that with no React in it: the throttle on the way
 * out and the decision on the way in about whether a pointer is still worth
 * drawing.
 */

/* At most ten a second. A mouse crossing the board fires far more than that,
   and nobody watching can follow faster anyway. */
export const POINT_GAP_MS = 100;

/* Seat colours, gold first because the first seat is usually whoever opened
   the room and gold is the board's own colour. Each is light enough to read
   on the board's navy and dark enough that navy text reads on it. */
export const SEAT_COLORS = ['#E8B35A', '#6CC6F0', '#F2896E', '#7ED69C', '#C9A2F2', '#F0D35E'];

export function seatColor(players, playerId) {
  const index = Math.max(0, (players ?? []).findIndex((p) => p.id === playerId));
  return SEAT_COLORS[index % SEAT_COLORS.length];
}

const same = (a, b) => a && b && a.categoryIndex === b.categoryIndex && a.pointIndex === b.pointIndex
  && a.spin === b.spin;

/**
 * The outgoing side. point(c, r, spin) says where the picker is now (spin is
 * a phone wheel's position while it turns, see server/socket/presence.js); it is sent
 * only when it differs from what was last sent, and no more often than every
 * `gapMs`. A change inside the gap is held and sent when the gap is up, so
 * the last place the picker settled on is always the one the room sees.
 * reset() forgets what was sent, for a new turn, and drops anything held.
 */
export function createPointerSender({
  send, gapMs = POINT_GAP_MS, now = () => Date.now(),
  schedule = (fn, ms) => setTimeout(fn, ms), cancel = (t) => clearTimeout(t),
}) {
  let sent = null; // the last pointer sent
  let sentAt = -Infinity;
  let held = null; // a change waiting for the gap
  let timer = null;

  function flush() {
    timer = null;
    if (!held) return;
    const next = held;
    held = null;
    if (same(next, sent)) return;
    sent = next;
    sentAt = now();
    send(next.categoryIndex, next.pointIndex, next.spin);
  }

  return {
    point(categoryIndex = null, pointIndex = null, spin = null) {
      const none = categoryIndex === null || categoryIndex === undefined;
      const next = {
        categoryIndex: categoryIndex ?? null,
        pointIndex: none ? null : pointIndex ?? null,
        spin: none || (pointIndex ?? null) !== null || typeof spin !== 'number' ? null : Math.round(spin * 100) / 100,
      };
      held = next;
      if (timer !== null) return;
      const wait = sentAt + gapMs - now();
      if (wait <= 0) flush();
      else timer = schedule(flush, wait);
    },
    reset() {
      if (timer !== null) cancel(timer);
      timer = null;
      held = null;
      sent = null;
      sentAt = -Infinity;
    },
  };
}

/**
 * The incoming side: what to draw, or null.
 *
 * A pointer counts only while the board is up, only from whoever holds it
 * now (so one left over from the last picker never lingers), never on the
 * holder's own screen, and never on a tile that has since been played.
 */
export function pointerView(pointer, { holderId, myId, active, players = [], revealed = null }) {
  if (!active || !pointer || pointer.categoryIndex === null || pointer.categoryIndex === undefined) return null;
  if (!holderId || pointer.playerId !== holderId || pointer.playerId === myId) return null;
  const { categoryIndex } = pointer;
  const pointIndex = pointer.pointIndex ?? null;
  if (pointIndex !== null && revealed?.has(`${categoryIndex}-${pointIndex}`)) return null;
  const player = players.find((p) => p.id === pointer.playerId);
  return {
    playerId: pointer.playerId,
    categoryIndex,
    pointIndex,
    spin: pointIndex === null && typeof pointer.spin === 'number' ? pointer.spin : null,
    name: player?.displayName || player?.name || 'Picking',
    color: seatColor(players, pointer.playerId),
  };
}

import { useCallback, useEffect, useMemo, useState } from 'react';
import { socketClient } from '../services/socket/socketClient';
import { createPointerSender, pointerView } from '../utils/pickerPointer';

/* Anything that ends a turn or swaps the board ends the pointer with it. */
const CLEARED_BY = [
  'game:question-selected', 'game:picker-changed', 'game:questions-ready',
  'game:round-2-started', 'game:round-ended',
];

/**
 * The room's view of where the player with the board is pointing, and the
 * way for that player to say so (utils/pickerPointer.js has the why).
 *
 * `holderId` is whoever may pick: the picker, or in a hosted room the host.
 * `active` is whether the board is up to pick from. Returns `pointer`, what
 * this screen should draw (null on the holder's own), and `point(c, r)`,
 * which is undefined unless this screen holds the board: a board handed it
 * reports where it is pointing, and a board without it cannot.
 */
export function usePickerPresence({
  roomCode, subscribe, isConnected, holderId, myId, active, players, revealed,
}) {
  const [heard, setHeard] = useState(null);

  useEffect(() => {
    if (!isConnected || !roomCode) return undefined;
    const offs = [subscribe('game:picker-pointer', (p) => {
      if (!p?.playerId) return;
      if (p.categoryIndex === null || p.categoryIndex === undefined) {
        // Only the one pointing can take their pointer away.
        setHeard((prev) => (prev?.playerId === p.playerId ? null : prev));
      } else {
        setHeard(p);
      }
    })];
    for (const event of CLEARED_BY) offs.push(subscribe(event, () => setHeard(null)));
    return () => offs.forEach((off) => off());
  }, [isConnected, roomCode, subscribe]);

  const sender = useMemo(() => createPointerSender({
    send: (categoryIndex, pointIndex, spin) => socketClient.emitQuiet('game:point', {
      roomCode, categoryIndex, pointIndex, ...(typeof spin === 'number' ? { spin } : {}),
    }),
  }), [roomCode]);

  const canPoint = Boolean(myId) && holderId === myId && active;
  /* A new turn starts from nothing sent, so the first place pointed at goes
     out even if it is where the last turn ended. */
  useEffect(() => {
    if (!canPoint) sender.reset();
  }, [canPoint, sender]);
  useEffect(() => () => sender.reset(), [sender]);

  const point = useCallback(
    (categoryIndex, pointIndex, spin) => sender.point(categoryIndex, pointIndex, spin),
    [sender]
  );

  /* Held steady between renders, so a board that moves to follow it moves
     when it changes and not on every render. */
  const pointer = useMemo(
    () => pointerView(heard, { holderId, myId, active, players, revealed }),
    [heard, holderId, myId, active, players, revealed]
  );

  return { pointer, point: canPoint ? point : undefined };
}

export default usePickerPresence;

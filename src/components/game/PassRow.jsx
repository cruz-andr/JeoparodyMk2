/**
 * Who has passed on a room's clue, under the buzzer: one tag a player, each
 * saying where they stand. The clue only ends on passes once everyone who can
 * still buzz has passed, so the row says how many that is, and the players
 * who have already had their shot sit at the end, out of the count.
 *
 * `players` are the ones who can act on the clue (connected, seated, not the
 * host of a hosted room). `name(player)` draws a name, a signature included.
 */
export default function PassRow({ players, passedIds, answeredIds, currentPlayerId, name }) {
  const passed = new Set(passedIds);
  const answered = new Set(answeredIds);
  const deciding = players.filter((p) => !answered.has(p.id));
  const done = players.filter((p) => answered.has(p.id));
  const passCount = deciding.filter((p) => passed.has(p.id)).length;
  if (!deciding.length || (!passCount && !done.length)) return null;

  const tag = (p, state, word) => (
    <li key={p.id} className={`pass-tag is-${state}${p.id === currentPlayerId ? ' is-you' : ''}`}>
      <span className="pass-tag-name">{p.id === currentPlayerId ? 'You' : name(p)}</span>
      <span className="pass-tag-state">{word}</span>
    </li>
  );

  return (
    <div className="pass-row" role="status" aria-live="polite">
      <p className="pass-row-count">
        <strong>{passCount}</strong> of {deciding.length} passed
      </p>
      <ul className="pass-row-tags">
        {deciding.map((p) => (passed.has(p.id) ? tag(p, 'passed', 'Passed') : tag(p, 'in', 'Still in')))}
        {done.map((p) => tag(p, 'answered', 'Answered'))}
      </ul>
    </div>
  );
}

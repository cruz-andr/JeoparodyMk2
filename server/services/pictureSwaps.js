/**
 * No clue that tells a player to look at nothing.
 *
 * "Seen here is Rufus the hawk, assigned to pigeon control at this British
 * sporting event": the archive lost the picture, and services/cluePictures.js
 * looks hard for a free one to stand in. When it decides there is none, the
 * clue is not shown as words pointing at an empty space, and its words are
 * not rewritten either (they are the show's). It is swapped for clues the
 * show really aired that read whole:
 *
 *   The Sixer   another clue from the same category of the same episode,
 *               the next one up the column. A category has five; the Sixer
 *               uses one.
 *   A round     (The Board, a room's rounds, quickplay's) uses all five of
 *               every category, so there is no spare clue in the episode.
 *               The whole column is swapped for a column from another
 *               episode's same round, which plays at the same values. A
 *               lone clue from another episode would sit under a category
 *               it was never written for.
 *
 * Only a clue decided to have no picture is swapped, never one that is just
 * undecided because the model is off or slow, so a board does not change on
 * a hiccup. The decisions are remembered, and the spares are tried in a fixed
 * order, so the daily boards, which everyone on a date shares, come out the
 * same on every build.
 *
 * A hiccup (the model or Wikipedia not answering, a spare episode that would
 * not load) is counted as `unsettled` instead. A build with any is served,
 * but not kept as the day's: services/jarchiveScraper.js builds it again a
 * little later, when the clue may be decided after all, and that build is the
 * one every later build matches. A spare column with an unsettled clue is
 * passed over, as one with a missing picture is, so no swap brings in a fresh
 * clue pointing at nothing.
 */
import { BOARD_ROWS, buildSixer } from './dailyBuilder.js';

const columnOf = (round, c, rows) => round.questions.slice(c * rows, (c + 1) * rows);

/**
 * Settle one round's picture clues, in place. `round` is buildBoard's shape:
 * { categories, questions } with the questions flat and category-major.
 * `spares` are functions, each giving another round of the same kind (or
 * null), tried in order only as far as needed. Returns how many columns were
 * swapped, how many could not be and play as text, and how many hiccups the
 * build met (unsettled, above), any of which makes it not final.
 */
export async function settleRound(round, { pictures, spares = [], rows = BOARD_ROWS, log = () => {} } = {}) {
  const { missing, unsettled: own } = await pictures.attach(round.questions);
  let unsettled = own.length;
  const short = [...new Set(missing.map((q) => Math.floor(round.questions.indexOf(q) / rows)))].sort((a, b) => a - b);
  if (!short.length) return { swapped: 0, unswapped: 0, unsettled };

  const names = new Set(round.categories);
  let swapped = 0;
  for (const spare of spares) {
    if (!short.length) break;
    let other = null;
    try {
      other = await spare();
    } catch (err) {
      unsettled += 1;
      log(`picture swaps: a spare round: ${err?.message ?? err}`);
    }
    if (!other?.categories?.length) continue;
    for (let c = 0; c < other.categories.length && short.length; c++) {
      if (names.has(other.categories[c])) continue;
      const column = columnOf(other, c, rows);
      if (column.length < rows) continue;
      // Its own picture clues settled first; a column with one missing is no better.
      const { missing: alsoMissing, unsettled: alsoUnsettled } = await pictures.attach(column);
      unsettled += alsoUnsettled.length;
      if (alsoMissing.length || alsoUnsettled.length) continue;
      const at = short.shift();
      const was = round.categories[at];
      round.categories[at] = other.categories[c];
      round.questions.splice(at * rows, rows, ...column.map((q, r) => ({
        ...q,
        category: other.categories[c],
        points: round.questions[at * rows + r].points,
      })));
      names.add(other.categories[c]);
      swapped += 1;
      log(`picture swaps: ${was} has a clue pointing at a picture there is none of; played ${other.categories[c]} in its place`);
    }
  }
  if (short.length) log(`picture swaps: no spare column for ${short.map((c) => round.categories[c]).join(', ')}; played as text`);
  return { swapped, unswapped: short.length, unsettled };
}

/**
 * Settle the Sixer's picture clues, in place on `challenge.sixer`. A clue
 * with no picture is set aside and the Sixer built again without it, which
 * takes the next clue in that category and leaves the other five as they
 * were. Gives up (keeping what it has) if the round runs out of clues.
 * Returns { unsettled }: how many of the Sixer's clues met a hiccup, any of
 * which makes the build not final.
 */
export async function settleSixer(challenge, roundClues, { pictures, seed, rows }) {
  const sixerShape = { clueOf: (q) => q.clue, responseOf: (q) => q.answer };
  const setAside = new Set();
  let unsettled = 0;
  for (let i = 0; i <= roundClues.length; i++) {
    const found = await pictures.attach(challenge.sixer.questions, sixerShape);
    // Each building is a whole new six, so only the last one's hiccups count.
    unsettled = found.unsettled.length;
    if (!found.missing.length) break;
    for (const q of found.missing) setAside.add(q.clue);
    const again = buildSixer(roundClues.filter((c) => !setAside.has(c.clue)), seed, rows);
    if (!again) break;
    challenge.sixer = again;
  }
  return { unsettled };
}

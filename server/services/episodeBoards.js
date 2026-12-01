/**
 * Real episodes for private rooms: the boards a room can play without anyone
 * writing them, and without a model to write them either.
 *
 *   forDate(date)  the episode a day from the archive was drawn from: its
 *                  Jeopardy round is that day's Board, then its Double
 *                  Jeopardy round when J-Archive has all of it, and its Final.
 *   random()       a random episode, the way quickplay deals one, or the house
 *                  board when the archive cannot be reached.
 */
import { fetchGameById, getDailyChallenge, getDailySeed, spareRounds } from './jarchiveScraper.js';
import { toDateString } from '../shared/archiveWindow.js';
import { buildBoard, DOUBLE_ROW_VALUES } from './dailyBuilder.js';
import { createBoardSource, toGrid } from '../socket/quickplay.js';
import { episodeRoomBoard } from './roomBoards.js';
import { getCluePictures } from './cluePictures.js';
import { settleRound } from './pictureSwaps.js';

/* A day's rounds, as far as it has them. Round one is that day's Board
   itself, copied, so the room plays exactly what the Board does (including a
   column swapped in for a clue whose picture is gone). Some aired Double
   Jeopardy rounds are missing clues J-Archive never recorded, and the day
   still plays: one round and the Final, as a community board does. */
async function gameFromDay(challenge, episode, { pictures, fetchGame, log }) {
  const first = JSON.parse(JSON.stringify(challenge.board));
  const clues = episode?.clues ?? [];
  const second = buildBoard(clues.filter((c) => c.round === 'double_jeopardy'), { values: DOUBLE_ROW_VALUES });
  let unsettled = 0;
  if (second) {
    // Stand-in pictures (services/cluePictures.js), and none pointing at nothing.
    ({ unsettled } = await settleRound(second, {
      pictures,
      spares: spareRounds({
        seed: getDailySeed(challenge.date), after: challenge.gameId, round: 'double_jeopardy', fetchGame, values: DOUBLE_ROW_VALUES,
      }),
      log,
    }));
  }
  return {
    settled: challenge.settled !== false && !unsettled,
    round1: { categories: first.categories, questions: toGrid(first) },
    round2: second ? { categories: second.categories, questions: toGrid(second) } : null,
    final: episode?.final
      ? { category: episode.final.category, answer: episode.final.clue, question: episode.final.answer }
      : null,
  };
}

/* What a room's board is called. A day from the archive is named for the day
   picked, the way the archive names it ("Today's Board", "Thu, Nov 26"), not
   for when its episode aired, which would read as the date it was picked. A
   random episode has no day picked, so it goes by its air date instead:
   "March 5, 2019 Board". */
const pickedDayTitle = (date, today = toDateString()) => (date === today
  ? "Today's Board"
  : new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC',
  }));

const airedTitle = (airDate) => (airDate
  ? `${new Date(`${airDate}T12:00:00Z`).toLocaleDateString('en-US', {
    month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  })} Board`
  : 'A random Board');

/* A day's game, once settled, is the same for every room that picks the day,
   so it is built once (like the day's Board, jarchiveScraper.js) rather than
   scraping the episode and its spares again for each room. Held against the
   Board it was built from, so a Board built again (one that was not final)
   builds this again too. Bounded the same way, oldest out first. */
const DAY_GAMES_LIMIT = 24;

export function createEpisodeBoards({
  fetchGame = fetchGameById, mode = 'archive', random = Math.random, log = () => {}, pictures = getCluePictures(),
} = {}) {
  const source = createBoardSource({ mode, fetchGame, random, log, pictures });
  const dayGames = new Map(); // date -> { challenge, game }

  return {
    async forDate(date) {
      const challenge = await getDailyChallenge({ date, fetchGame, pictures });
      let game = dayGames.get(date)?.challenge === challenge ? dayGames.get(date).game : null;
      if (!game) {
        game = await gameFromDay(challenge, await fetchGame(challenge.gameId), { pictures, fetchGame, log });
        dayGames.delete(date);
        if (game.settled) {
          dayGames.set(date, { challenge, game });
          while (dayGames.size > DAY_GAMES_LIMIT) dayGames.delete(dayGames.keys().next().value);
        }
      }
      // A copy: the room's board is its own to play on.
      return episodeRoomBoard(structuredClone(game), { title: pickedDayTitle(date) });
    },

    async random() {
      const game = await source.take();
      const real = String(game.source ?? '').startsWith('j-archive:');
      return episodeRoomBoard(game, { title: real ? airedTitle(game.airDate) : 'The house board' });
    },
  };
}

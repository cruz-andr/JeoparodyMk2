/**
 * No clue tells a player to look at a picture that is not there.
 * Run with: node server/test/pictureSwaps.test.js
 *
 * Nothing here reaches another site: the archive, the model and Wikipedia
 * are all stubs.
 */
import assert from 'node:assert/strict';
import { createCluePictures } from '../services/cluePictures.js';
import { settleRound, settleSixer } from '../services/pictureSwaps.js';
import { buildBoard, buildSixer, sixerRows, DOUBLE_ROW_VALUES } from '../services/dailyBuilder.js';
import { getDailyChallenge, _clearDailyCache, candidateGameIds, getDailySeed, RECHECK_MS } from '../services/jarchiveScraper.js';
import { createEpisodeBoards } from '../services/episodeBoards.js';
import { createBoardSource } from '../socket/quickplay.js';

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed += 1; } catch (err) { failures.push(`${name}\n    ${err.stack}`); }
}

const memoryStore = () => { const m = new Map(); return { get: (k) => (m.has(k) ? m.get(k) : undefined), set: (k, v) => m.set(k, v), m }; };
const PIC = { url: 'https://upload.wikimedia.org/rufus.jpg', width: 800, height: 600, credit: { author: 'A', license: 'CC BY-SA 4.0', source: 'https://commons.wikimedia.org/wiki/File:R.jpg' } };

/* The model and Wikipedia, as they would answer: Rufus has a photo, and the
   lost "seen here" clues named LOST do not. */
function fakePictures() {
  const asked = [];
  const pictures = createCluePictures({
    plan: async (item) => {
      asked.push(item.clue);
      if (/Rufus/.test(item.clue)) return { shows: 'other', articles: [{ title: 'Rufus the Hawk', spoils: false }] };
      return { shows: 'other', articles: [] };
    },
    picture: async (title) => (title === 'Rufus the Hawk' ? PIC : null),
    store: memoryStore(),
    retryDelayMs: 0,
  });
  return Object.assign(pictures, { asked });
}

/* A scraped episode: both rounds, J-Archive's row-major order. `lost` puts a
   "seen here" clue with no picture to be had at [round, column, row]. */
function episode(id, { lost = [], rufus = null } = {}) {
  const clues = [];
  for (const [round, prefix, base] of [['jeopardy', 'J', 200], ['double_jeopardy', 'DJ', 400]]) {
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 6; c++) {
        const here = (spot) => spot && spot[0] === round && spot[1] === c && spot[2] === r;
        const clue = {
          category: `G${id} ${prefix}${c}`,
          clue: `Game ${id} ${prefix} clue ${c}.${r}`,
          answer: `answer ${id}.${prefix}.${c}.${r}`,
          value: base * (r + 1),
          round,
        };
        if (lost.some(here)) {
          clue.clue = `Seen here is the lost thing ${id}.${prefix}.${c}.${r}`;
          clue.media = { kind: 'image', link: 'here' };
        }
        if (here(rufus)) {
          clue.clue = 'Seen here is Rufus the hawk, assigned to pigeon control at this British sporting event in 2018';
          clue.answer = 'Wimbledon';
          clue.media = { kind: 'image', link: 'here' };
        }
        clues.push(clue);
      }
    }
  }
  return { gameId: id, airDate: '2019-01-25', clues, final: { category: 'F', clue: 'final clue', answer: 'final answer' } };
}

const jeopardyOf = (ep) => buildBoard(ep.clues.filter((c) => c.round === 'jeopardy'));
const column = (round, c) => round.questions.slice(c * 5, (c + 1) * 5);

// ------------------------------------------------------------ one round

await test('a column with a lost picture is swapped whole for a column from a spare round', async () => {
  const round = jeopardyOf(episode(1, { lost: [['jeopardy', 3, 2]] }));
  const before = JSON.stringify(round.questions.filter((_, i) => Math.floor(i / 5) !== 3));
  let fetched = 0;
  const spare = jeopardyOf(episode(2, { lost: [['jeopardy', 0, 4]] }));
  const result = await settleRound(round, {
    pictures: fakePictures(),
    spares: [async () => { fetched++; return spare; }, async () => { fetched++; throw new Error('never reached'); }],
  });
  assert.deepEqual(result, { swapped: 1, unswapped: 0, unsettled: 0 });
  assert.equal(fetched, 1, 'a spare is fetched only as far as needed');
  // Its first column has a lost picture too, so the next one is taken.
  assert.equal(round.categories[3], 'G2 J1');
  assert.deepEqual(column(round, 3).map((q) => q.category), Array(5).fill('G2 J1'));
  assert.deepEqual(column(round, 3).map((q) => q.points), [200, 400, 600, 800, 1000]);
  assert.ok(!round.questions.some((q) => /Seen here/.test(q.answer)), 'no clue points at nothing');
  assert.equal(JSON.stringify(round.questions.filter((_, i) => Math.floor(i / 5) !== 3)), before, 'the other five columns are untouched');
  assert.equal(round.questions.length, 30);
});

await test('a round with nothing lost fetches no spare, and a found picture stays put', async () => {
  const round = jeopardyOf(episode(1, { rufus: ['jeopardy', 3, 2] }));
  let fetched = 0;
  const result = await settleRound(round, { pictures: fakePictures(), spares: [async () => { fetched++; return null; }] });
  assert.deepEqual(result, { swapped: 0, unswapped: 0, unsettled: 0 });
  assert.equal(fetched, 0);
  const rufus = round.questions[3 * 5 + 2];
  assert.equal(rufus.question, 'Wimbledon');
  assert.equal(rufus.mediaData, PIC.url);
  assert.equal(rufus.mediaWidth, 800);
});

await test('with no spare to be had the clue plays as text rather than the round going', async () => {
  const round = jeopardyOf(episode(1, { lost: [['jeopardy', 3, 2]] }));
  const result = await settleRound(round, { pictures: fakePictures(), spares: [async () => { throw new Error('archive down'); }] });
  assert.deepEqual(result, { swapped: 0, unswapped: 1, unsettled: 1 }, 'the archive being down is a hiccup, so not final');
  assert.equal(round.questions.length, 30);
});

await test('an undecided clue (the model is off) is never swapped', async () => {
  const round = jeopardyOf(episode(1, { lost: [['jeopardy', 3, 2]] }));
  let fetched = 0;
  const off = createCluePictures({ plan: null, store: memoryStore() });
  const result = await settleRound(round, { pictures: off, spares: [async () => { fetched++; return null; }] });
  assert.deepEqual(result, { swapped: 0, unswapped: 0, unsettled: 0 });
  assert.equal(fetched, 0);
});

await test('a spare column whose own picture clue met a hiccup is passed over, and the round is not final', async () => {
  const lost = () => jeopardyOf(episode(1, { lost: [['jeopardy', 2, 2]] }));
  const spare = () => jeopardyOf(episode(2, { lost: [['jeopardy', 0, 1]] }));
  const build = async (wikipediaUp) => {
    const round = lost();
    const pictures = createCluePictures({
      plan: async (item) => ({ shows: 'other', articles: [{ title: /thing 1\./.test(item.clue) ? 'Main' : 'Spare', spoils: false }] }),
      // The main board's clue has no picture; Wikipedia hiccups on the spare's.
      picture: async (title) => { if (title === 'Spare' && !wikipediaUp) throw new Error('wikipedia 503'); return null; },
      store: memoryStore(),
      retryDelayMs: 0,
    });
    const result = await settleRound(round, { pictures, spares: [async () => spare()] });
    return { result, round };
  };
  const hiccup = await build(false);
  assert.equal(hiccup.round.categories[2], 'G2 J1', 'not G2 J0, whose "seen here" clue is undecided');
  assert.ok(!column(hiccup.round, 2).some((q) => /Seen here/.test(q.answer)), 'no swap brings in a fresh clue pointing at nothing');
  assert.ok(hiccup.result.unsettled > 0, 'and the build says it is not final');
  const steady = await build(true);
  assert.equal(steady.round.categories[2], 'G2 J1');
  assert.equal(steady.result.unsettled, 0);
});

// ------------------------------------------------------------ the Sixer

await test('the Sixer takes the next clue in the same category in place of a lost picture', async () => {
  const ep = episode(1);
  const dj = ep.clues.filter((c) => c.round === 'double_jeopardy');
  const rows = sixerRows('2026-12-01');
  const plain = buildSixer(dj, 7, rows);
  // Lose the picture of whichever clue the Sixer takes from its third category.
  const third = plain.questions[2];
  const lost = dj.find((c) => c.clue === third.clue);
  lost.clue = `Seen here is ${lost.clue}`;
  lost.media = { kind: 'image', link: 'here' };
  const challenge = { sixer: buildSixer(dj, 7, rows) };
  await settleSixer(challenge, dj, { pictures: fakePictures(), seed: 7, rows });
  const after = challenge.sixer.questions;
  assert.equal(after.length, 6);
  assert.ok(!after.some((q) => /Seen here/.test(q.clue)), 'no clue points at nothing');
  const swapped = after.find((q) => q.category === third.category);
  assert.ok(swapped, 'the category stays in the Sixer');
  assert.notEqual(swapped.clue, third.clue);
  assert.ok(swapped.clue.startsWith('Game 1 DJ clue'), 'with a clue of its own from the same episode');
  const others = (qs) => qs.filter((q) => q.category !== third.category).map((q) => q.clue);
  assert.deepEqual(others(after), others(plain.questions), 'the other five are unchanged');
});

await test('a Sixer clue whose lookup failed is kept as it is, and the Sixer says it is not final', async () => {
  const dj = episode(1).clues.filter((c) => c.round === 'double_jeopardy');
  const rows = sixerRows('2026-12-01');
  const plain = buildSixer(dj, 7, rows);
  const pick = dj.find((c) => c.clue === plain.questions[2].clue);
  pick.clue = `Seen here is ${pick.clue}`;
  pick.media = { kind: 'image', link: 'here' };
  const challenge = { sixer: buildSixer(dj, 7, rows) };
  const down = createCluePictures({ plan: async () => { throw new Error('groq 429'); }, store: memoryStore(), retryDelayMs: 0 });
  const { unsettled } = await settleSixer(challenge, dj, { pictures: down, seed: 7, rows });
  assert.equal(unsettled, 1);
  assert.equal(challenge.sixer.questions[2].clue, pick.clue, 'not set aside on a hiccup');
});

// ------------------------------------------------------------ the daily boards

const DATE = '2026-12-01';
const ids = candidateGameIds(getDailySeed(DATE));

function archive(games) {
  const fetched = [];
  return {
    fetched,
    fetchGame: async (id) => {
      fetched.push(id);
      if (!games[id]) throw new Error(`no game ${id}`);
      return JSON.parse(JSON.stringify(games[id]));
    },
  };
}

await test('the Board: Rufus gets his picture, a lost one is swapped, and every build agrees', async () => {
  const games = {
    [ids[0]]: episode(ids[0], { rufus: ['jeopardy', 3, 2], lost: [['jeopardy', 5, 0]] }),
    [ids[1]]: episode(ids[1]),
  };
  const pictures = fakePictures();
  _clearDailyCache();
  const one = await getDailyChallenge({ date: DATE, fetchGame: archive(games).fetchGame, pictures });
  assert.equal(one.gameId, ids[0], 'the day keeps its own game');
  const rufus = one.board.questions[3 * 5 + 2];
  assert.equal(rufus.question, 'Wimbledon');
  assert.equal(rufus.mediaType, 'image');
  assert.equal(rufus.mediaData, PIC.url);
  assert.equal(one.board.categories[5], `G${ids[1]} J0`, 'the lost column comes from the day\'s next game');
  assert.ok(!one.board.questions.some((q) => /lost thing/.test(q.answer)));

  // A later build (a restart) asks nobody, and comes out the same.
  const askedBefore = pictures.asked.length;
  _clearDailyCache();
  const two = await getDailyChallenge({ date: DATE, fetchGame: archive(games).fetchGame, pictures });
  assert.equal(pictures.asked.length, askedBefore, 'decisions are remembered');
  assert.deepEqual(two, one);
  _clearDailyCache();
});

await test('a room on that day plays the Board as the Board has it, and its second round is settled too', async () => {
  const games = {
    [ids[0]]: episode(ids[0], { lost: [['jeopardy', 5, 0], ['double_jeopardy', 1, 3]] }),
    [ids[1]]: episode(ids[1]),
  };
  const pictures = fakePictures();
  const { fetchGame } = archive(games);
  _clearDailyCache();
  const daily = await getDailyChallenge({ date: DATE, fetchGame, pictures });
  const room = await createEpisodeBoards({ fetchGame, pictures }).forDate(DATE);
  assert.deepEqual(room.rounds[0].categories, daily.board.categories);
  assert.deepEqual(room.rounds[0].questions.flat().map((q) => q.answer), daily.board.questions.map((q) => q.answer));
  assert.notEqual(room.rounds[0].questions[0][0], daily.board.questions[0], 'a copy: a room revealing a clue does not reveal it on the Board');
  assert.equal(room.rounds[1].categories[1], `G${ids[1]} DJ0`);
  assert.deepEqual(room.rounds[1].questions[1].map((q) => q.points), DOUBLE_ROW_VALUES);
  assert.ok(!room.rounds.flatMap((r) => r.questions.flat()).some((q) => /lost thing/.test(q.answer)));
  _clearDailyCache();
});

await test('a Board built while the model failed is not kept: a later request builds it again, as every later build has it', async () => {
  const games = { [ids[0]]: episode(ids[0], { rufus: ['jeopardy', 3, 2] }), [ids[1]]: episode(ids[1]) };
  let modelUp = false;
  let clock = 0;
  const store = memoryStore();
  const pictures = createCluePictures({
    plan: async () => {
      if (!modelUp) throw new Error('groq 429: rate limited');
      return { shows: 'other', articles: [{ title: 'Rufus the Hawk', spoils: false }] };
    },
    picture: async (title) => (title === 'Rufus the Hawk' ? PIC : null),
    store, retryDelayMs: 0, now: () => clock,
  });
  const { fetchGame } = archive(games);
  const ask = () => getDailyChallenge({ date: DATE, fetchGame, pictures, now: () => clock });
  _clearDailyCache();
  const first = await ask();
  const rufusOf = (c) => c.board.questions.find((q) => q.question === 'Wimbledon');
  assert.equal(first.settled, false, 'it says it is not final');
  assert.equal(rufusOf(first).mediaType, undefined);
  assert.equal(await ask(), first, 'served from memory meanwhile');

  modelUp = true;
  clock += RECHECK_MS + 1;
  assert.equal(await ask(), first, 'the request that finds it due still gets an answer at once');
  let later = first;
  for (let i = 0; i < 100 && later === first; i++) {
    await new Promise((r) => setTimeout(r, 2));
    later = await ask();
  }
  assert.notEqual(later, first, 'and the build after it is the day\'s');
  assert.equal(later.settled, undefined);
  assert.equal(rufusOf(later).mediaData, PIC.url, 'Rufus has his picture');
  clock += RECHECK_MS * 100;
  assert.equal(await ask(), later, 'a final build is kept');

  // Every build from here (a restart) comes out the same.
  _clearDailyCache();
  assert.deepEqual(await ask(), later);
  _clearDailyCache();
});

await test('a room on a day reuses the day\'s settled game rather than scraping the episode and its spares again', async () => {
  const games = {
    [ids[0]]: episode(ids[0], { lost: [['double_jeopardy', 1, 3]] }),
    [ids[1]]: episode(ids[1]),
  };
  const pictures = fakePictures();
  const { fetchGame, fetched } = archive(games);
  _clearDailyCache();
  const boards = createEpisodeBoards({ fetchGame, pictures });
  const one = await boards.forDate(DATE);
  const before = fetched.length;
  const two = await boards.forDate(DATE);
  assert.equal(fetched.length, before, 'nothing fetched the second time');
  assert.deepEqual(two, one);
  two.rounds[0].questions[0][0].revealed = true;
  assert.equal(one.rounds[0].questions[0][0].revealed, false, 'each room gets its own copy');
  assert.equal((await boards.forDate(DATE)).rounds[0].questions[0][0].revealed, false);
  _clearDailyCache();
});

// ------------------------------------------------------------ quickplay

await test('quickplay swaps a lost column from another random episode, fetched only then', async () => {
  const games = { 1000: episode(1000, { lost: [['double_jeopardy', 2, 1]] }), 5000: episode(5000) };
  const rolls = [0, 0.5];
  const { fetchGame, fetched } = archive(games);
  const source = createBoardSource({ mode: 'archive', fetchGame, random: () => rolls.shift() ?? 0.99, pictures: fakePictures() });
  const game = await source.take();
  assert.equal(game.source, 'j-archive:1000');
  assert.equal(game.round2.categories[2], 'G5000 DJ0');
  assert.deepEqual(game.round2.questions[2].map((q) => q.points), DOUBLE_ROW_VALUES);
  assert.deepEqual(game.round1.categories, episode(1000).clues.slice(0, 6).map((c) => c.category.toUpperCase()));
  assert.deepEqual(fetched.slice(0, 2), [1000, 5000]);
});

console.log(`\n${passed} passed, ${failures.length} failed\n`);
for (const f of failures) console.log(`  FAIL  ${f}`);
process.exit(failures.length ? 1 : 0);

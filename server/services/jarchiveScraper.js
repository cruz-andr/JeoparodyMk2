import * as cheerio from 'cheerio';
import { buildBoard, buildDailyChallenge, sixerRows } from './dailyBuilder.js';
import { settleRound, settleSixer } from './pictureSwaps.js';
import { getCluePictures, SEEN_HERE } from './cluePictures.js';
import { info as logInfo } from '../utils/log.js';

const JARCHIVE_BASE = 'https://www.j-archive.com';

/**
 * The seed for a given day, the same for everyone worldwide.
 *
 * Takes the day rather than reading the clock, because the archive asks this
 * question about days that are not today. The whole build below it is pure in
 * the date: the same string always picks the same game and the same clues,
 * which is what makes an archive possible at all without storing a thing.
 */
export function getDailySeed(dateString = getTodayDateString()) {
  const day = new Date(`${dateString}T00:00:00Z`);
  return (
    day.getUTCFullYear() * 10000 +
    (day.getUTCMonth() + 1) * 100 +
    day.getUTCDate()
  );
}

// Get today's date string in YYYY-MM-DD format
export function getTodayDateString() {
  const today = new Date();
  return today.toISOString().split('T')[0];
}

/* How long one page from the archive is waited on. It is somebody else's
   site: without a limit a page that never finished held up every quickplay
   deal and daily build waiting behind it. */
const FETCH_TIMEOUT_MS = 8000;

// Fetch a game by its ID
export async function fetchGameById(gameId, { fetch: fetchPage = fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const url = `${JARCHIVE_BASE}/showgame.php?game_id=${gameId}`;
  const response = await fetchPage(url, { signal: AbortSignal.timeout(timeoutMs) });

  if (!response.ok) {
    throw new Error(`Failed to fetch game ${gameId}`);
  }

  const html = await response.text();
  return parseGamePage(html, gameId);
}

/* The response held in an older page's mouseover script. It is read to the
   end of its <em>, tags and all, and the tags then dropped: reading only up
   to the first tag emptied every response with a title in italics, about one
   in eleven, and the clue went with it. */
function responseInToggle(mouseover) {
  const match = String(mouseover ?? '').match(/correct_response[^>]*>([\s\S]*?)<\/em>/);
  return match ? cheerio.load(`<div>${match[1]}</div>`)('div').text().replace(/\\/g, '').trim() : '';
}

const MEDIA_KINDS = [
  [/\.(jpe?g|png|gif|webp)$/i, 'image'],
  [/\.(mp4|mov|wmv|m4v|webm)$/i, 'video'],
  [/\.(mp3|wav|m4a|ogg)$/i, 'audio'],
];

/**
 * A clue's text, and what it showed on the night.
 *
 * Picture, video and audio clues link their media inside the text ("Check
 * out the 130-foot <a>Rain Vortex</a>..."). J-Archive no longer serves those
 * files, but the link's words still say what the picture was of, which is
 * what services/cluePictures.js finds a free picture from. The link is read
 * as words with a space either side: reading the cell's text alone ran them
 * into their neighbours ("the Faberge eggseen herewas made"). A stage
 * direction ("(Sarah of the Clue Crew presents...)", "(Travis Stork presents
 * the clue.)") is dropped, and its link with it: the clip of the presenter
 * is gone, a photo of them is not the clue, and the clue reads whole without.
 */
const STAGE_DIRECTION = /^\s*\(([^)]*(?:clue crew|presents|gives the clue|delivers the clue|reports from|reads the clue)[^)]*)\)\s*/i;

export function readClue($, $cell) {
  const $copy = $cell.clone();
  const links = [];
  $copy.find('a').each((_, a) => {
    const href = $(a).attr('href') || '';
    const words = $(a).text().trim();
    if (/\/media\//.test(href)) {
      const kind = MEDIA_KINDS.find(([re]) => re.test(href))?.[1] ?? 'image';
      links.push({ kind, words });
    }
    $(a).replaceWith(` ${words} `);
  });
  $copy.find('br').replaceWith(' ');
  const raw = $copy.text().replace(/\s+/g, ' ');
  const stage = raw.match(STAGE_DIRECTION)?.[1] ?? '';
  const text = raw
    .replace(STAGE_DIRECTION, '')
    .replace(/\s+([,.;:!?'’)])/g, '$1')
    .replace(/\(\s+/g, '(')
    .trim();
  // The presenter's own link went with the stage direction.
  const kept = links.filter((l) => l.words && !(stage && stage.includes(l.words.replace(/[.\s]+$/, ''))));
  /* "Seen here" with no link: the archive lost the link along with the
     picture, and the clue still sends the player to look at one. */
  if (!kept.length) return { text, media: SEEN_HERE.test(text) ? { kind: 'image', link: '' } : null };
  return {
    text,
    media: { kind: kept[0].kind, link: kept.map((l) => l.words).join(' | ') },
  };
}

// Parse the game page HTML to extract clues
function parseGamePage(html, gameId) {
  const $ = cheerio.load(html);

  const categories = [];
  const clues = [];

  // Get Jeopardy round categories
  $('#jeopardy_round .category_name').each((i, el) => {
    categories.push($(el).text().trim());
  });

  // Get Jeopardy round clues
  $('#jeopardy_round .clue').each((i, el) => {
    const $clue = $(el);
    // Filter out response elements (IDs ending in _r) - they also have class clue_text
    const $clueText = $clue.find('.clue_text').filter(function() {
      const id = $(this).attr('id') || '';
      return !id.endsWith('_r');
    }).first();

    if ($clueText.length === 0) return;

    // Get clue ID to find the correct response
    const clueId = $clueText.attr('id');
    if (!clueId) return;

    // The clue element contains only the clue text (response is in separate _r element)
    const { text: clueText, media } = readClue($, $clueText);
    if (!clueText) return;

    // Find the corresponding answer
    // Answers are in elements with id like "clue_J_1_1_r" (clue response)
    const responseId = clueId + '_r';
    const $response = $(`#${responseId}`);

    let answer = '';
    if ($response.length > 0) {
      // Answer is in <em class="correct_response">
      answer = $response.find('.correct_response').text().trim();
    }

    // If answer not found in response element, try finding it in the toggle
    if (!answer) {
      const $toggle = $clue.find('[onmouseover]');
      if ($toggle.length > 0) {
        // Extract answer from the toggle script
        answer = responseInToggle($toggle.attr('onmouseover'));
      }
    }

    // Get the value from the clue header
    const $valueEl = $clue.find('.clue_value, .clue_value_daily_double');
    let value = 200;
    if ($valueEl.length > 0) {
      const valueText = $valueEl.text().replace(/[$,DD:\s]/g, '');
      value = parseInt(valueText, 10) || 200;
    }

    // Determine category index based on clue position
    const categoryIndex = i % 6;

    if (clueText && categoryIndex < categories.length) {
      clues.push({
        category: categories[categoryIndex] || 'UNKNOWN',
        clue: clueText,
        answer: cleanAnswer(answer),
        value,
        round: 'jeopardy',
        ...(media ? { media } : {}),
      });
    }
  });

  // Also try to get Double Jeopardy clues
  const djCategories = [];
  $('#double_jeopardy_round .category_name').each((i, el) => {
    djCategories.push($(el).text().trim());
  });

  $('#double_jeopardy_round .clue').each((i, el) => {
    const $clue = $(el);
    // Filter out response elements (IDs ending in _r) - they also have class clue_text
    const $clueText = $clue.find('.clue_text').filter(function() {
      const id = $(this).attr('id') || '';
      return !id.endsWith('_r');
    }).first();

    if ($clueText.length === 0) return;

    const clueId = $clueText.attr('id');
    if (!clueId) return;

    // The clue element contains only the clue text (response is in separate _r element)
    const { text: clueText, media } = readClue($, $clueText);
    if (!clueText) return;

    const responseId = clueId + '_r';
    const $response = $(`#${responseId}`);

    let answer = '';
    if ($response.length > 0) {
      answer = $response.find('.correct_response').text().trim();
    }

    if (!answer) {
      const $toggle = $clue.find('[onmouseover]');
      if ($toggle.length > 0) {
        answer = responseInToggle($toggle.attr('onmouseover'));
      }
    }

    const $valueEl = $clue.find('.clue_value, .clue_value_daily_double');
    let value = 400;
    if ($valueEl.length > 0) {
      const valueText = $valueEl.text().replace(/[$,DD:\s]/g, '');
      value = parseInt(valueText, 10) || 400;
    }

    const categoryIndex = i % 6;

    if (clueText && categoryIndex < djCategories.length) {
      clues.push({
        category: djCategories[categoryIndex] || 'UNKNOWN',
        clue: clueText,
        answer: cleanAnswer(answer),
        value,
        round: 'double_jeopardy',
        ...(media ? { media } : {}),
      });
    }
  });

  /* Final Jeopardy, when the page has one. The clue and its response live in
     the same pair of elements the rounds use, under the final round's id.
     Optional: a game without a readable final still makes a usable pair of
     rounds, and quickplay falls back to a written one. */
  let final = null;
  const fjCategory = $('#final_jeopardy_round .category_name').first().text().trim();
  const fjClue = $('#clue_FJ').text().trim();
  const fjAnswer = cleanAnswer($('#clue_FJ_r .correct_response').text().trim());
  if (fjCategory && fjClue && fjAnswer) {
    final = { category: fjCategory, clue: fjClue, answer: fjAnswer };
  }

  /* When it aired, from the page's title: "Show #7842, aired 2018-10-16". */
  const airDate = $('title').text().match(/aired (\d{4}-\d{2}-\d{2})/)?.[1] ?? null;

  return {
    gameId,
    airDate,
    categories: [...categories, ...djCategories],
    clues,
    final,
  };
}

// Clean answer text
function cleanAnswer(answer) {
  if (!answer) return '';
  return answer
    .replace(/<[^>]*>/g, '') // Remove HTML tags
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\\/g, '')
    .replace(/^(a |an |the )/i, '') // Remove leading articles for matching
    .trim();
}

// How many J-Archive games to try before giving up. Many ids in the range are
// missing or non-standard, and a game that cannot produce a complete pair is
// skipped rather than served short.
const CANDIDATE_ATTEMPTS = 6;

// A deterministic spread of game ids for a given day. The stride is coprime
// with the range so the candidates never repeat within an attempt.
export function candidateGameIds(seed, attempts = CANDIDATE_ATTEMPTS) {
  const ids = [];
  for (let i = 0; i < attempts; i++) {
    ids.push(((seed + i * 977) % 8000) + 1000);
  }
  return ids;
}

// The challenge is identical for everybody all day, so it is built once and
// held in memory. Without this, every visitor would re-scrape J-Archive up to
// CANDIDATE_ATTEMPTS times for a board that never changes, which is both
// pointless and a good way to get the server blocked.
/* Keyed by date, because the archive asks for days other than today. Bounded,
   because it is no longer one entry that turns over at midnight: ninety days
   of boards left in memory forever is a leak with a calendar attached. Oldest
   out first, which for this access pattern is close enough to least used. */
const CACHE_LIMIT = 24;
/* A build that met a hiccup over its pictures (the model or Wikipedia not
   answering; services/pictureSwaps.js) is served, but built again once this
   has passed, by when the model has had its rest (cluePictures.js REST_MS).
   Kept for good, it left "Seen here is Rufus the hawk" pointing at nothing
   for the whole day after one 429. */
export const RECHECK_MS = 2 * 60 * 1000;
const dailyCache = new Map(); // date -> { challenge, recheckAt }
const dailyInFlight = new Map(); // date -> promise

// Exposed for tests; there is no reason to call this in normal operation.
export function _clearDailyCache() {
  dailyCache.clear();
  dailyInFlight.clear();
}

function remember(dateString, challenge, now) {
  dailyCache.delete(dateString);
  dailyCache.set(dateString, {
    challenge,
    recheckAt: challenge.settled === false ? now + RECHECK_MS : Infinity,
  });
  while (dailyCache.size > CACHE_LIMIT) {
    dailyCache.delete(dailyCache.keys().next().value);
  }
}

/**
 * Rounds a column can be swapped in from, should a clue in one point at a
 * picture there is none of (services/pictureSwaps.js): the same round of the
 * day's later candidate games, in their fixed order, so every build of a day
 * swaps in the same column. Each is fetched only if it is reached.
 */
export function spareRounds({ seed, after, round, fetchGame = fetchGameById, values, limit = 3 }) {
  const ids = candidateGameIds(seed);
  const from = ids.indexOf(after) + 1;
  return ids.slice(from, from + limit).map((id) => async () => (
    buildBoard((await fetchGame(id))?.clues?.filter((c) => c.round === round) ?? [], values ? { values } : {})
  ));
}

async function buildChallengeFor(fetchGame, dateString, pictures) {
  const seed = getDailySeed(dateString);
  const problems = [];

  for (const gameId of candidateGameIds(seed)) {
    try {
      const gameData = await fetchGame(gameId);
      const challenge = buildDailyChallenge(gameData.clues, {
        seed,
        date: dateString,
        gameId,
      });

      if (!challenge) {
        problems.push(`${gameId}: incomplete rounds`);
        continue;
      }
      /* Stand-in pictures for its picture clues (services/cluePictures.js),
         and none that point at nothing (services/pictureSwaps.js). */
      const board = await settleRound(challenge.board, {
        pictures,
        spares: spareRounds({ seed, after: gameId, round: 'jeopardy', fetchGame }),
        log: (msg) => logInfo({ msg, date: dateString }),
      });
      const sixer = await settleSixer(challenge, gameData.clues.filter((c) => c.round === 'double_jeopardy'), {
        pictures, seed, rows: sixerRows(dateString),
      });
      /* Not final: built again later on the server, and not kept by the
         browser (src/services/api/jeopardyService.js). */
      if (board.unsettled || sixer.unsettled) challenge.settled = false;
      return challenge;
    } catch (error) {
      problems.push(`${gameId}: ${error.message}`);
    }
  }

  // Returning a short or empty board would be cached by the client for the
  // rest of the day, so fail loudly instead.
  throw new Error(`Could not build a daily challenge. Tried ${problems.join('; ')}`);
}

/**
 * The deterministic pair of boards for a day, today by default.
 *
 * Callers above this have already decided the day is one they are willing to
 * serve; this will happily build any date it is handed.
 */
export async function getDailyChallenge({
  fetchGame = fetchGameById, date, pictures = getCluePictures(), now = Date.now,
} = {}) {
  const dateString = date ?? getTodayDateString();
  const held = dailyCache.get(dateString);

  if (held && now() < held.recheckAt) return held.challenge;

  // Share one build across everyone who asks while it is still running, so a
  // burst of visitors does not become a burst of scrapes.
  if (!dailyInFlight.has(dateString)) {
    const promise = buildChallengeFor(fetchGame, dateString, pictures)
      .then((challenge) => {
        remember(dateString, challenge, now());
        return challenge;
      })
      .finally(() => {
        // A failure must not be cached: the next request should try again.
        if (dailyInFlight.get(dateString) === promise) dailyInFlight.delete(dateString);
      });
    dailyInFlight.set(dateString, promise);
  }
  const building = dailyInFlight.get(dateString);

  /* A build that was not final is still the day's until a better one is
     done: whoever asks meanwhile gets it at once rather than waiting on the
     model, and if the new build fails outright it is kept for another while. */
  if (held) {
    building.catch(() => {
      if (dailyCache.get(dateString) === held) held.recheckAt = now() + RECHECK_MS;
    });
    return held.challenge;
  }
  return building;
}

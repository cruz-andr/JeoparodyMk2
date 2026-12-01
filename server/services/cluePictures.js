/**
 * Pictures for the archive's picture clues.
 *
 * About one clue in ten on the show came with a picture ("Check out the
 * 130-foot Rain Vortex..."), and J-Archive no longer serves any of them: its
 * media links all answer 404, and the Internet Archive kept only a few. What
 * is left is the clue's own words, which say what the picture was of. So for
 * each picture clue:
 *
 *   1. A model (Groq, the answer judge's) reads the clue, the linked words and
 *      the response, and names the English Wikipedia article whose main photo
 *      best stands in for the picture, or none. It also says whether that
 *      photo would give the response away when the clue is not asking the
 *      player to identify the picture: a picture of the answer is the clue
 *      for "This funny man...", and a spoiler for "the egg seen here was
 *      made for his coronation".
 *   2. Wikipedia gives that article's lead image, free licences only, and
 *      Wikimedia Commons its author and licence, which are shown with it.
 *
 * Decided once per clue and remembered (the clue_pictures table), so a board
 * costs this only the first time anybody is dealt it.
 *
 * Some clues cannot be read without their picture: "Seen here is Rufus the
 * hawk, assigned to pigeon control at this British sporting event". For
 * those (pointsAtPicture) the lookup tries harder: the model names a few
 * articles, best first, a title Wikipedia spells with other capitals is found
 * by a search, and if still nothing has a free photo the model is asked once
 * more, told what failed. A clue like that which ends with no picture is
 * reported back as missing, and the boards swap it out rather than tell a
 * player to look at nothing (services/pictureSwaps.js). Any other picture
 * clue with no picture found plays as text, as it did before.
 *
 * Audio clues are not asked about, and nor is a video clue unless its words
 * point at something to be seen: a still photo does not stand in for a clip,
 * and most clip clues read whole without one. Off without GROQ_API_KEY, under
 * NODE_ENV=test, and with CLUE_PICTURES=off; what was decided before is still
 * used then.
 */
import { createHash } from 'node:crypto';
import { getDatabase } from '../config/database.js';

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const MODEL = 'openai/gpt-oss-120b';
/* Wikimedia asks automated clients to say who they are. */
const WIKI_HEADERS = { 'User-Agent': 'JeoparodyBot/1.0 (https://jeoparody.app)' };
const PLAN_MS = 5000;
const WIKI_MS = 4000;
const PICTURE_WIDTH = 800;

// ---------------------------------------------------------------- the model

/*
 * Whether a clue's own words send the player to its picture: "seen here",
 * "shown here", "pictured", "check out", "this image", "on the monitor".
 * Such a clue cannot be read whole without one. A picture clue that only
 * links "this sporty car" to a photo reads fine as words, and is not one.
 */
/* "Seen here", "shown on the monitor": said only of something on screen. */
export const SEEN_HERE = /\b(?:seen|shown|pictured|depicted|displayed|featured|photographed)\s+(?:here|on (?:the|our) (?:monitor|screen|video wall))\b/i;

const LOOKS = [
  SEEN_HERE,
  /(?:^|[.!?;:]\s+|\(\s*)here(?:'s|\u2019s|\s+(?:is|are|we see|you see))\b/i,
  /\bpictured\b/i,
  /\b(?:this|these|our) (?:image|photo|photograph|snapshot)s?\b/i,
  /\b(?:check out|take a look at|you see here|we see here)\b/i,
  /\bon the (?:monitor|screen|video wall)\b/i,
  /\bthe clue crew\b/i,
];

/** Whether a picture clue's words send the player to the picture. */
export function pointsAtPicture(text) {
  const words = String(text ?? '');
  return LOOKS.some((re) => re.test(words));
}

export function picturePrompt({ category, clue, link, response, tried = [] }) {
  const already = tried.length
    ? `\nAlready tried, with no article or no free photo: ${tried.slice(0, 6).map((t) => `"${String(t).slice(0, 100)}"`).join(', ')}. Do not name these again.\n`
    : '';
  return `A Jeopardy! clue was shown on the show with a picture that is no longer available. Name the English Wikipedia articles whose main photo would best stand in for that picture.

Category: ${String(category ?? '').slice(0, 80)}
Clue: ${String(clue ?? '').slice(0, 400)}
The words in the clue that linked to the picture: ${String(link ?? '').slice(0, 120)}
Correct response: ${String(response ?? '').slice(0, 120)}
${already}
Step 1. What did the picture show? Read the whole clue, not only the linked words.
- "response": the picture showed the correct response itself, and recognising it is the clue ("This man", "she", "this bird", "It's the type of performer seen here", "this plant").
- "other": the picture showed something else the clue names or describes (a building, a sculpture, an object, an animal, a person mentioned in the clue). "Seen here is Rufus the hawk, assigned to pigeon control at this British sporting event" showed Rufus the hawk, not the event. "Seen here, Jean Smart's Charlene left ... this show" showed Jean Smart, not the show.

Step 2. Name up to three articles, best first.
- First the article about exactly that thing: a particular person, place, building, artwork, object or animal ("Rufus the Hawk", "Jean Smart").
- Then, in case that one has no photo, articles about the same kind of thing that would look the same in a photo: its species or breed, its make and model, the actor who played the part ("Harris's hawk").
- Never a broad topic standing in for one particular thing (not "Bird", not "Footwear" for one pair of shoes, not "Portrait" for one painting).
- Give each title exactly as Wikipedia spells it, capitals included. If no article fits, give an empty list.

Step 3. For each article, "spoils" is true only if:
- its photo would probably show the correct response written out (a title on a book cover or poster, a sign, a label, a flag or logo spelling it), or
- the picture was "other" but the article is about the correct response itself, or something that names it.
A photo of the correct response for a "response" clue does not spoil it.

Reply with ONLY a JSON object, no other text:
{"shows": "response" or "other", "articles": [{"title": "<exact English Wikipedia article title>", "spoils": true or false}]}`;
}

/** The plan out of the model's reply, or null if it is not one:
    { shows, articles: [{ title, spoils }], article, spoils }, the last two
    being the first article's, for a reply in the older one-article shape. */
export function planFrom(reply) {
  const text = String(reply ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(?:json)?/g, '');
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]);
    const titled = (t) => (typeof t === 'string' && t.trim() ? t.trim().slice(0, 200) : null);
    const listed = Array.isArray(parsed.articles)
      ? parsed.articles.map((a) => (typeof a === 'string'
        ? { title: titled(a), spoils: false }
        : { title: titled(a?.title), spoils: a?.spoils === true }))
      : [{ title: titled(parsed.article), spoils: parsed.spoils === true }];
    const articles = listed.filter((a) => a.title).slice(0, 3);
    return {
      article: articles[0]?.title ?? null,
      spoils: articles[0]?.spoils ?? parsed.spoils === true,
      shows: parsed.shows === 'other' ? 'other' : 'response',
      articles,
    };
  } catch {
    return null;
  }
}

/* The words that pointed at the picture to ask what it is: "This", "here",
   and the archive's usual link, "this bird", "these flowers". A phrase that
   names something else ("needle pen", "Arizona teachers") is not one. */
const POINTING = /^(?:(?:this|these|that|those)(?:\s+[\w'\u2019-]+){0,3}|here|it|she|he|they|him|her|(?:seen|shown|pictured) here)$/i;
const wordsOf = (text) => String(text ?? '').toLowerCase().replace(/\([^)]*\)/g, ' ').match(/[a-z0-9]+/g) ?? [];
const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'for']);

/** Whether an article is, near enough, about the correct response: "Inch" for
    inch, "Tattoo" for tattooing, "Red" for red. */
export function aboutTheResponse(article, response) {
  const said = wordsOf(response).filter((w) => !STOP.has(w));
  const title = wordsOf(article).filter((w) => !STOP.has(w));
  return said.some((r) => title.some((t) => t === r || (t.length >= 4 && r.length >= 4 && (r.startsWith(t) || t.startsWith(r)))));
}

/* One article of a plan, checked. It is told not to stand the correct
   response in for a picture of something else, and mostly does not; when it
   does anyway ("Inch" for the Le Pouce sculpture, "Tattoo" for Edison's
   needle pen), that is caught here rather than shown. A picture of the
   response is only kept where the clue pointed at the picture to ask what it
   is. */
function keepArticle({ title, spoils }, shows, item) {
  if (!title || spoils) return false;
  if (!aboutTheResponse(title, item.response)) return true;
  const pointed = String(item.link ?? '').split('|').some((w) => POINTING.test(w.trim()));
  return pointed && shows === 'response';
}

/** The plan's first pick, checked (see keepArticle). */
export function keepPlan(plan, item) {
  return Boolean(plan) && keepArticle({ title: plan.article, spoils: plan.spoils }, plan.shows, item);
}

/** Every article of a plan worth looking up, best first. */
export function articlesToTry(plan, item) {
  const listed = plan?.articles ?? (plan?.article ? [{ title: plan.article, spoils: plan.spoils }] : []);
  return listed.filter((a) => keepArticle(a, plan.shows, item)).map((a) => a.title);
}

export async function askGroqForPicture(item, { apiKey, model = MODEL, timeoutMs = PLAN_MS, fetch: get = fetch }) {
  const res = await get(GROQ_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      temperature: 0,
      ...(model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low' } : {}),
      messages: [{ role: 'user', content: picturePrompt(item) }],
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`groq ${res.status}: ${data?.error?.message ?? 'no reason given'}`);
  const plan = planFrom(data?.choices?.[0]?.message?.content);
  if (!plan) throw new Error('groq: no plan in the reply');
  return plan;
}

// ---------------------------------------------------------------- Wikipedia

const stripTags = (html) => String(html ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

/* Commons' author field is free text: often a link, sometimes a paragraph,
   sometimes the same words twice ("Unknown authorUnknown author"). The
   credit line wants a name, so it gets the first short, whole phrase. */
export function authorOf(html) {
  let text = stripTags(html);
  const half = text.length / 2;
  if (Number.isInteger(half) && text.slice(0, half) === text.slice(half)) text = text.slice(0, half);
  text = text.replace(/^(.{3,}?) \1$/, '$1');
  if (/unknown author/i.test(text)) return 'Unknown author';
  if (text.length <= 60) return text || 'Unknown author';
  const cut = text.slice(0, 60);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 20)).replace(/[,;:\s]+$/, '')}…`;
}

async function wikiQuery(host, params, { fetch: get, timeoutMs }) {
  const url = new URL(`https://${host}/w/api.php`);
  for (const [k, v] of Object.entries({ action: 'query', format: 'json', ...params })) url.searchParams.set(k, v);
  const res = await get(url, { headers: WIKI_HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`wikipedia ${res.status}`);
  /* A refusal (maxlag, a rate limit) can come back as a 200 with an error in
     it. That is a failure, not "no picture": a clue decided to have none is
     swapped off its board for good. */
  const data = await res.json();
  if (data?.error) throw new Error(`wikipedia: ${data.error.code ?? 'error'}`);
  return data;
}

/* A title as words to compare: no case, accents, punctuation or "the". So
   "Rufus the hawk" is "Rufus the Hawk", and "Rufus (hawk)" is too. */
const titleWords = (title) => (String(title ?? '')
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .toLowerCase().match(/[a-z0-9]+/g) ?? [])
  .filter((w) => !STOP.has(w)).sort().join(' ');

/** Whether a page Wikipedia found is the article that was asked for. */
export function sameArticle(asked, found) {
  const want = titleWords(asked);
  if (!want) return false;
  return want === titleWords(found) || want === titleWords(String(found ?? '').replace(/\s*\([^)]*\)\s*$/, ''));
}

/* The article's page, by its exact title, or failing that by a search: the
   model names "Rufus the hawk" and Wikipedia's article is "Rufus the Hawk",
   which an exact lookup calls missing. Only a page whose title is the same
   words is taken, so a search never wanders off to some other article. */
async function findPage(article, { fetch: get, timeoutMs }) {
  const asked = { prop: 'pageimages', piprop: 'name', pilicense: 'free', redirects: '1' };
  const exact = Object.values((await wikiQuery('en.wikipedia.org', { ...asked, titles: article }, { fetch: get, timeoutMs }))?.query?.pages ?? {})[0];
  if (exact && exact.missing === undefined && exact.invalid === undefined) return exact;
  const found = Object.values((await wikiQuery('en.wikipedia.org', {
    ...asked, generator: 'search', gsrsearch: article, gsrlimit: '5', gsrnamespace: '0',
  }, { fetch: get, timeoutMs }))?.query?.pages ?? {})
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return found.find((p) => sameArticle(article, p.title)) ?? null;
}

/**
 * An article's lead photo, freely licensed, with what showing it requires:
 * { url, width, height, credit: { author, license, source } }, or null when
 * it has none. The size is the picture's as served, so a clue screen can hold
 * its room before it arrives.
 */
export async function wikipediaPicture(article, { fetch: get = fetch, timeoutMs = WIKI_MS } = {}) {
  const page = await findPage(article, { fetch: get, timeoutMs });
  const file = page?.pageimage;
  if (!file) return null;

  // Free files nearly all live on Commons; a few are on Wikipedia itself.
  for (const host of ['commons.wikimedia.org', 'en.wikipedia.org']) {
    const info = Object.values((await wikiQuery(host, {
      titles: `File:${file}`, prop: 'imageinfo', iiprop: 'url|size|extmetadata', iiurlwidth: String(PICTURE_WIDTH),
    }, { fetch: get, timeoutMs }))?.query?.pages ?? {})[0]?.imageinfo?.[0];
    if (!info) continue;
    const meta = info.extmetadata ?? {};
    const license = stripTags(meta.LicenseShortName?.value);
    if (!license) return null;
    const width = Number(info.thumbwidth || info.width) || 0;
    const height = Number(info.thumbheight || info.height) || 0;
    return {
      url: info.thumburl || info.url,
      ...(width && height ? { width, height } : {}),
      credit: {
        author: authorOf(meta.Artist?.value),
        license,
        source: info.descriptionurl,
      },
    };
  }
  return null;
}

// ---------------------------------------------------------------- memory

/** Decisions kept in SQLite (the clue_pictures table, config/database.js),
    or in memory if the database is not there. */
export function cluePictureStore(getDb = getDatabase) {
  const memory = new Map();
  const db = () => { try { return getDb(); } catch { return null; } };
  return {
    get(key) {
      if (memory.has(key)) return memory.get(key);
      try {
        const row = db()?.prepare('SELECT data FROM clue_pictures WHERE key = ?').get(key);
        if (!row) return undefined;
        const value = JSON.parse(row.data);
        memory.set(key, value);
        return value;
      } catch {
        return undefined;
      }
    },
    set(key, value) {
      memory.set(key, value);
      try {
        db()?.prepare('INSERT OR REPLACE INTO clue_pictures (key, data) VALUES (?, ?)').run(key, JSON.stringify(value));
      } catch { /* remembered in memory, which is enough until a restart */ }
    },
  };
}

// ---------------------------------------------------------------- the whole

const keyOf = (item) => createHash('sha256')
  .update([item.category, item.clue, item.response].map((s) => String(s ?? '').trim().toLowerCase()).join('\u0000'))
  .digest('hex');

/* What is remembered for a clue with no picture to be had. The first version
   of this remembered a bare null, after asking for one article and reading
   "Seen here is Rufus the hawk" as a picture of the response; a null is asked
   about again, once, by this one. */
const NONE = { none: 2 };
/* How long the model is left alone after failing twice running. */
const REST_MS = 60000;

/**
 * plan(item) -> { shows, articles: [{ title, spoils }] } (throws on failure);
 *   item.tried lists the articles already tried, on a second asking;
 * picture(article) -> { url, width?, height?, credit } | null (throws on failure).
 */
export function createCluePictures({
  plan = null, picture = wikipediaPicture, store = cluePictureStore(), log = () => {}, concurrency = 2,
  retryDelayMs = 1500, now = Date.now,
} = {}) {
  /* The model once more after a pause, when it failed: Groq answers a burst
     with 429s, and a picture missed while a board is built stays missed for
     everyone dealt that board. */
  let restingUntil = 0;
  async function ask(item) {
    /* Failed twice running: it is down, not busy. The rest of the board is
       left undecided for a minute rather than each clue waiting out its own
       two timeouts in front of whoever asked for the board. */
    if (now() < restingUntil) throw new Error('the model failed a moment ago; not asked');
    try {
      return await plan(item);
    } catch (err) {
      log(`clue pictures: ${err?.message ?? err}, asking again`);
      await new Promise((r) => setTimeout(r, retryDelayMs));
      try {
        return await plan(item);
      } catch (again) {
        restingUntil = now() + REST_MS;
        throw again;
      }
    }
  }

  /* One asking: the first of the model's articles with a free photo, or null.
     Every title it named goes on `tried`, for the next asking to avoid. */
  async function oneRound(item, tried) {
    const decided = await ask(tried.length ? { ...item, tried: [...tried] } : item);
    const named = (decided?.articles ?? []).map((a) => a.title);
    for (const title of articlesToTry(decided, item)) {
      if (tried.some((t) => sameArticle(t, title))) continue;
      tried.push(title);
      const found = await picture(title);
      if (found) return found;
    }
    for (const title of named) if (!tried.some((t) => sameArticle(t, title))) tried.push(title);
    return null;
  }

  /* One clue's picture, and whether that is decided: { picture, decided,
     failed }. A decision (a picture, or none to be had) is remembered; a
     failure is not, so the clue is asked about again later. `failed` tells a
     failure (the model or Wikipedia did not answer) from a clue nobody asks
     about (audio, or the model is off), which will not be decided later. */
  async function decide(item) {
    const undecided = { picture: null, decided: false, failed: false };
    const needs = pointsAtPicture(item.clue);
    if (item.kind === 'audio' || (item.kind === 'video' && !needs)) return undecided;
    const key = keyOf(item);
    // Decided before, with or without the model to hand now.
    const known = store.get(key);
    if (known?.url) return { picture: known, decided: true };
    if (known?.none) return { picture: null, decided: true };
    if (!plan) return undecided;
    try {
      const tried = [];
      /* A clue that cannot be read without its picture is worth a second
         asking, told what came to nothing. Asked the same thing twice, the
         model says the same thing twice. */
      let found = await oneRound(item, tried);
      if (!found && needs && tried.length) found = await oneRound(item, tried);
      store.set(key, found ?? NONE);
      return { picture: found, decided: true };
    } catch (err) {
      log(`clue pictures: ${err?.message ?? err}`);
      return { ...undecided, failed: true };
    }
  }

  /** One clue's picture, or null. */
  async function resolve(item) {
    return (await decide(item)).picture;
  }

  /**
   * Fill in the picture clues among `questions`, in place: mediaType,
   * mediaData, altText and mediaCredit, the fields every clue screen already
   * draws a picture from. The marker the scraper left (sourceMedia) is taken
   * off either way. clueOf and responseOf read a question of either shape:
   * the board's (answer is the clue) or the Sixer's (clue is the clue).
   *
   * Returns { missing, unsettled }. `missing` are the questions whose words
   * send the player to a picture (pointsAtPicture) that, it is decided, there
   * is none of. The caller swaps those out (services/pictureSwaps.js). A clue
   * that is only undecided is not among them, so a board never changes on a
   * hiccup. `unsettled` are the questions whose lookup failed this time (the
   * model or Wikipedia did not answer): asked about again, they may yet get a
   * picture or be decided to have none, so whatever was built from them is
   * not to be kept as final.
   */
  async function attach(questions, { clueOf = (q) => q.answer, responseOf = (q) => q.question } = {}) {
    const todo = (questions ?? []).filter((q) => q?.sourceMedia);
    const missing = [];
    const unsettled = [];
    let next = 0;
    async function worker() {
      while (next < todo.length) {
        const q = todo[next++];
        const { picture: found, decided, failed } = await decide({
          kind: q.sourceMedia.kind, link: q.sourceMedia.link,
          category: q.category, clue: clueOf(q), response: responseOf(q),
        });
        if (found) {
          q.mediaType = 'image';
          q.mediaData = found.url;
          q.altText = 'The picture for this clue';
          q.mediaCredit = found.credit;
          if (found.width && found.height) {
            q.mediaWidth = found.width;
            q.mediaHeight = found.height;
          }
        } else if (decided && pointsAtPicture(clueOf(q))) {
          missing.push(q);
        } else if (failed) {
          unsettled.push(q);
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
    for (const q of todo) delete q.sourceMedia;
    // In the order given, whichever worker got there first.
    const inOrder = (a, b) => questions.indexOf(a) - questions.indexOf(b);
    missing.sort(inOrder);
    unsettled.sort(inOrder);
    return { missing, unsettled };
  }

  return { attach, resolve, enabled: Boolean(plan) };
}

let shared = null;

/** The site's, made on first use so the environment is loaded by then. */
export function getCluePictures({ env = process.env, log } = {}) {
  if (shared) return shared;
  const on = env.NODE_ENV !== 'test' && env.CLUE_PICTURES !== 'off' && Boolean(env.GROQ_API_KEY);
  shared = createCluePictures({
    plan: on ? (item) => askGroqForPicture(item, { apiKey: env.GROQ_API_KEY }) : null,
    log,
  });
  return shared;
}

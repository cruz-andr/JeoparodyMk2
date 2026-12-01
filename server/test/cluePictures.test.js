/**
 * Stand-in pictures for the archive's picture clues.
 * Run with: node server/test/cluePictures.test.js
 *
 * Nothing here reaches another site: the model and Wikipedia are stubs.
 */
import assert from 'node:assert/strict';
import * as cheerio from 'cheerio';
import { readClue } from '../services/jarchiveScraper.js';
import {
  createCluePictures, planFrom, picturePrompt, wikipediaPicture, cluePictureStore, authorOf, keepPlan, aboutTheResponse,
  pointsAtPicture, articlesToTry, sameArticle,
} from '../services/cluePictures.js';
import { buildBoard } from '../services/dailyBuilder.js';

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed += 1; } catch (err) { failures.push(`${name}\n    ${err.stack}`); }
}

const cell = (html) => { const $ = cheerio.load(`<table><tr><td class="clue_text">${html}</td></tr></table>`); return readClue($, $('td.clue_text')); };
const memoryStore = () => { const m = new Map(); return { get: (k) => (m.has(k) ? m.get(k) : undefined), set: (k, v) => m.set(k, v), m }; };

// ------------------------------------------------------------ reading a clue

await test('a picture clue keeps its words, spaced, and says what the link was', () => {
  const read = cell('Check out the 130-foot <a href="https://www.j-archive.com/media/2019-12-18_J_07.jpg" target="_blank">Rain Vortex</a> at Changi Airport');
  assert.equal(read.text, 'Check out the 130-foot Rain Vortex at Changi Airport');
  assert.deepEqual(read.media, { kind: 'image', link: 'Rain Vortex' });
});

await test('a link run into its neighbours is read with spaces, and an apostrophe stays put', () => {
  assert.equal(cell('The Faberge egg<a href="/media/x.jpg">seen here</a>was made').text, 'The Faberge egg seen here was made');
  assert.equal(cell('<a href="/media/x.jpg">Here</a>\'s a building').text, "Here's a building");
});

await test('a stage direction is dropped with its link, and a clip is a video', () => {
  const crew = cell('(<a href="https://www.j-archive.com/media/2010-11-10_DJ_23.mp4">Jimmy of the Clue Crew shows a film.</a>) The speed needed to break free');
  assert.equal(crew.text, 'The speed needed to break free');
  assert.equal(crew.media, null, 'the presenter is not the picture');
  const host = cell('(<a href="/media/x.jpg">Travis Stork presents the clue.</a>) Athletes get these injuries');
  assert.equal(host.text, 'Athletes get these injuries');
  assert.equal(host.media, null);
  const both = cell('(<a href="/media/k.jpg">Kelly of the Clue Crew presents from Edison Labs.</a>) Edison spoke into <a href="/media/k2.jpg">this</a> device');
  assert.deepEqual(both.media, { kind: 'image', link: 'this' });
  assert.equal(cell('Watch <a href="/media/a.mp4">this</a> clip').media.kind, 'video');
  assert.equal(cell('Song <a href="/media/a.mp3">here</a>').media.kind, 'audio');
});

await test('a clue with no media link has none, and other links do not count', () => {
  assert.equal(cell('Plain clue').media, null);
  assert.equal(cell('See <a href="https://en.wikipedia.org/wiki/X">X</a>').media, null);
});

await test('the builder carries the marker to the question it makes', () => {
  const clues = Array.from({ length: 30 }, (_, i) => ({ category: `C${i % 6}`, clue: `clue ${i}`, answer: `a${i}`, value: 200, round: 'jeopardy' }));
  clues[7].media = { kind: 'image', link: 'here' };
  const board = buildBoard(clues);
  const marked = board.questions.filter((q) => q.sourceMedia);
  assert.equal(marked.length, 1);
  assert.equal(marked[0].answer, 'clue 7');
});

// ------------------------------------------------------------ the model's plan

await test('the plan is read from a reply, fences, thinking and all', () => {
  assert.deepEqual(planFrom('<think>hm</think>```json\n{"shows": "other", "article": "Jewel Changi Airport", "spoils": false}\n```'), {
    article: 'Jewel Changi Airport', spoils: false, shows: 'other', articles: [{ title: 'Jewel Changi Airport', spoils: false }],
  });
  assert.deepEqual(planFrom('{"article": null, "spoils": false}'), { article: null, spoils: false, shows: 'response', articles: [] });
  assert.equal(planFrom('no idea'), null);
  assert.match(picturePrompt({ category: 'C', clue: 'x', link: 'Rain Vortex', response: 'Singapore' }), /Rain Vortex[\s\S]*Singapore/);
});

await test('a pick about the response is kept only where the clue pointed at the picture', () => {
  const item = (link, response) => ({ link, response });
  assert.equal(aboutTheResponse('Inch', 'inch'), true);
  assert.equal(aboutTheResponse('Tattoo', 'tattooing'), true);
  assert.equal(aboutTheResponse('Jewel Changi Airport', 'Singapore'), false);
  // The picture was of something else, and the pick is the response: dropped.
  assert.equal(keepPlan({ article: 'Inch', shows: 'other', spoils: false }, item('sculpture', 'inch')), false);
  assert.equal(keepPlan({ article: 'Tattoo', shows: 'response', spoils: false }, item('needle pen', 'tattooing')), false);
  assert.equal(keepPlan({ article: 'Red', shows: 'response', spoils: false }, item('Arizona teachers', 'red')), false);
  // "This bird": the picture was the response, and recognising it is the clue.
  assert.equal(keepPlan({ article: 'Pelican', shows: 'response', spoils: false }, item('This', 'pelican')), true);
  assert.equal(keepPlan({ article: 'Pelican', shows: 'other', spoils: false }, item('This', 'pelican')), false);
  /* The archive's usual link is the phrase, not the one word. "This bird
     seen here is the national bird..." asked the real model on 1 Dec 2026
     came back "Bald eagle", shows "response", and was thrown away, and the
     clue then counted as having no picture and lost its whole column. */
  assert.equal(keepPlan({ article: 'Bald eagle', shows: 'response', spoils: false }, item('this bird', 'the bald eagle')), true);
  assert.equal(keepPlan({ article: 'Tulip', shows: 'response', spoils: false }, item('these flowers', 'tulips')), true);
  assert.equal(keepPlan({ article: 'Bald eagle', shows: 'response', spoils: false }, item('seen here', 'the bald eagle')), true);
  assert.equal(keepPlan({ article: 'Bald eagle', shows: 'other', spoils: false }, item('this bird', 'the bald eagle')), false);
  // Something named in the clue, not the response: kept.
  assert.equal(keepPlan({ article: 'Jewel Changi Airport', shows: 'other', spoils: false }, item('Rain Vortex', 'Singapore')), true);
  assert.equal(keepPlan({ article: 'X', shows: 'other', spoils: true }, item('Rain Vortex', 'Singapore')), false);
  assert.equal(keepPlan({ article: null, shows: 'other', spoils: false }, item('here', 'x')), false);
});

// ------------------------------------------------------------ the whole

const RAIN = { category: 'CITIES', answer: 'Check out the Rain Vortex', question: 'Singapore', sourceMedia: { kind: 'image', link: 'Rain Vortex' } };
const PIC = { url: 'https://upload.wikimedia.org/x.jpg', credit: { author: 'A. Photographer', license: 'CC BY-SA 4.0', source: 'https://commons.wikimedia.org/wiki/File:X.jpg' } };

await test('a picture clue gets the picture, with its credit, and loses the marker', async () => {
  const asked = [];
  const pictures = createCluePictures({
    plan: async (item) => { asked.push(item); return { article: 'Jewel Changi Airport', spoils: false, shows: 'other' }; },
    picture: async (article) => (article === 'Jewel Changi Airport' ? PIC : null),
    store: memoryStore(),
  });
  const qs = [{ ...RAIN }, { category: 'CITIES', answer: 'plain', question: 'x' }];
  await pictures.attach(qs);
  assert.equal(qs[0].mediaType, 'image');
  assert.equal(qs[0].mediaData, PIC.url);
  assert.deepEqual(qs[0].mediaCredit, PIC.credit);
  assert.equal(qs[0].sourceMedia, undefined);
  assert.equal(qs[1].mediaType, undefined);
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0], { kind: 'image', link: 'Rain Vortex', category: 'CITIES', clue: 'Check out the Rain Vortex', response: 'Singapore' });
});

await test('the Sixer shape is read through clueOf and responseOf', async () => {
  let seen = null;
  const pictures = createCluePictures({ plan: async (item) => { seen = item; return { article: 'A', spoils: false }; }, picture: async () => PIC, store: memoryStore() });
  const q = { category: 'C', clue: 'the clue', answer: 'the response', sourceMedia: { kind: 'image', link: 'this' } };
  await pictures.attach([q], { clueOf: (x) => x.clue, responseOf: (x) => x.answer });
  assert.equal(seen.clue, 'the clue');
  assert.equal(seen.response, 'the response');
  assert.equal(q.mediaData, PIC.url);
});

await test('a spoiler, no article, or no free picture leaves the clue as text', async () => {
  for (const decided of [{ article: 'Nicholas II', spoils: true }, { article: null, spoils: false }, { article: 'ALF', spoils: false }]) {
    const pictures = createCluePictures({ plan: async () => decided, picture: async (a) => (a === 'ALF' ? null : PIC), store: memoryStore() });
    const q = { ...RAIN };
    await pictures.attach([q]);
    assert.equal(q.mediaType, undefined, JSON.stringify(decided));
    assert.equal(q.sourceMedia, undefined);
  }
});

await test('an audio clue is never asked about, nor a clip that points at nothing to see', async () => {
  let asked = 0;
  const pictures = createCluePictures({ plan: async () => { asked++; return { article: 'A', spoils: false }; }, picture: async () => PIC, store: memoryStore() });
  const plainClip = { category: 'C', answer: 'This dance began in Argentina', question: 'tango' };
  await pictures.attach([{ ...plainClip, sourceMedia: { kind: 'video', link: 'this' } }, { ...RAIN, sourceMedia: { kind: 'audio', link: 'song' } }]);
  assert.equal(asked, 0);
  // A clip of something "seen here" is a thing to see, and a still stands in for it.
  const seen = { category: 'C', answer: 'The dance seen here began in Argentina', question: 'tango', sourceMedia: { kind: 'video', link: 'seen here' } };
  await pictures.attach([seen]);
  assert.equal(asked, 1);
  assert.equal(seen.mediaData, PIC.url);
});

await test('a decision is remembered, a failure is not', async () => {
  const store = memoryStore();
  let calls = 0;
  let fail = true;
  let clock = 0;
  const pictures = createCluePictures({
    plan: async () => { calls++; if (fail) throw new Error('slow'); return { article: 'A', spoils: false }; },
    picture: async () => PIC, store, retryDelayMs: 0, now: () => clock,
  });
  const rain = { ...RAIN };
  const { missing, unsettled } = await pictures.attach([rain]);
  assert.equal(calls, 2, 'asked once more straight after a failure');
  assert.equal(store.m.size, 0, 'a failure is not remembered');
  assert.deepEqual(missing, [], 'and an undecided clue is not missing its picture, only waiting on it');
  assert.deepEqual(unsettled, [rain], 'it is reported as unsettled, so what was built from it is not kept as final');
  // Failed twice running, it is left alone for a minute: the next clue does not wait on it.
  fail = false;
  await pictures.attach([{ ...RAIN, answer: 'Check out another thing' }]);
  assert.equal(calls, 2, 'not asked while it rests');
  clock += 60001;
  await pictures.attach([{ ...RAIN }]);
  await pictures.attach([{ ...RAIN }]);
  assert.equal(calls, 3, 'asked again after the failure, then answered from memory');
});

await test('a failure answered on the second asking is a picture', async () => {
  let calls = 0;
  const pictures = createCluePictures({
    plan: async () => { calls++; if (calls === 1) throw new Error('groq 429'); return { article: 'A', spoils: false }; },
    picture: async () => PIC, store: memoryStore(), retryDelayMs: 0,
  });
  const q = { ...RAIN };
  await pictures.attach([q]);
  assert.equal(q.mediaData, PIC.url);
});

await test('off (no model) it only takes the marker off', async () => {
  const pictures = createCluePictures({ plan: null, store: memoryStore() });
  const q = { ...RAIN };
  await pictures.attach([q]);
  assert.equal(q.sourceMedia, undefined);
  assert.equal(q.mediaType, undefined);
  assert.equal(pictures.enabled, false);
});

await test('the SQLite store keeps a decision across instances, and copes without a database', async () => {
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(':memory:');
  db.exec('CREATE TABLE clue_pictures (key TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT)');
  cluePictureStore(() => db).set('k', PIC);
  assert.deepEqual(cluePictureStore(() => db).get('k'), PIC);
  cluePictureStore(() => db).set('none', null);
  assert.equal(cluePictureStore(() => db).get('none'), null);
  const broken = cluePictureStore(() => { throw new Error('no db'); });
  broken.set('k', PIC);
  assert.deepEqual(broken.get('k'), PIC);
});

// ------------------------------------------------------------ Wikipedia

await test('Wikipedia: the lead free image, and Commons for its author and licence', async () => {
  const calls = [];
  const stub = async (url) => {
    calls.push(String(url));
    const u = new URL(url);
    if (u.hostname === 'en.wikipedia.org') {
      assert.equal(u.searchParams.get('pilicense'), 'free');
      return { ok: true, json: async () => ({ query: { pages: { 1: { title: 'Jewel Changi Airport', pageimage: 'Rain_Vortex.jpg' } } } }) };
    }
    return {
      ok: true,
      json: async () => ({ query: { pages: { '-1': { imageinfo: [{
        thumburl: 'https://upload.wikimedia.org/thumb/800px-Rain_Vortex.jpg',
        descriptionurl: 'https://commons.wikimedia.org/wiki/File:Rain_Vortex.jpg',
        extmetadata: { Artist: { value: '<a href="/wiki/User:Someone">Someone</a>' }, LicenseShortName: { value: 'CC BY-SA 4.0' } },
      }] } } } }),
    };
  };
  const found = await wikipediaPicture('Jewel Changi Airport', { fetch: stub });
  assert.deepEqual(found, {
    url: 'https://upload.wikimedia.org/thumb/800px-Rain_Vortex.jpg',
    credit: { author: 'Someone', license: 'CC BY-SA 4.0', source: 'https://commons.wikimedia.org/wiki/File:Rain_Vortex.jpg' },
  });
  assert.equal(calls.length, 2);
});

// ------------------------------------------------------------ clues that send you to the picture

/* Today's (1 Dec 2026) Board: J-Archive game 6201, PEST CONTROL for $600. */
const RUFUS = {
  category: 'PEST CONTROL',
  answer: 'Seen here is Rufus the hawk, assigned to pigeon control at this British sporting event in 2018',
  question: 'Wimbledon',
  sourceMedia: { kind: 'image', link: 'here' },
};

await test('a clue that sends the player to its picture is told apart from one that reads whole', () => {
  for (const said of [
    RUFUS.answer,
    "Seen here, Jean Smart's Charlene left Atlanta's Sugarbaker & Associates, & this show, in 1991",
    "It's the type of performer seen here",
    'Check out the 130-foot Rain Vortex at Changi Airport',
    "Here's a building designed by I.M. Pei",
    'The bird pictured is the state bird of Louisiana',
    'Shown on the monitor, this bridge spans the Golden Horn',
    'This image from 1969 shows the first footprint',
  ]) assert.equal(pointsAtPicture(said), true, said);
  for (const said of [
    'Toyota has plans to bring back this sporty car that drove into the sunset in 2002',
    "Some of Russia's most important ports lie on this body of water named for another country",
    'Oscar Wilde wrote "The Picture of Dorian Gray"',
    'This 1939 picture won Best Picture',
    'You can check books out of this place',
    'Wimbledon is held here every summer',
  ]) assert.equal(pointsAtPicture(said), false, said);
});

await test('"seen here" with its link lost is still a picture clue', () => {
  assert.deepEqual(cell('Seen here, Jean Smart\'s Charlene left the show').media, { kind: 'image', link: '' });
  assert.equal(cell('Wimbledon is held here every summer').media, null);
});

await test('the prompt reads "Seen here is Rufus" as a picture of Rufus, and lists what was tried', () => {
  const prompt = picturePrompt({ ...RUFUS, clue: RUFUS.answer, response: 'Wimbledon', tried: ['Wimbledon Championships'] });
  assert.match(prompt, /Seen here is Rufus the hawk[^\n]*showed Rufus the hawk, not the event/);
  assert.match(prompt, /Already tried[^\n]*"Wimbledon Championships"/);
  assert.match(prompt, /"articles"/);
});

await test('a plan names several articles, best first, each checked on its own', () => {
  const plan = planFrom('{"shows": "other", "articles": [{"title": "Rufus the Hawk", "spoils": false}, {"title": "Wimbledon Championships", "spoils": false}, {"title": "Harris\'s hawk", "spoils": false}, {"title": "Bird", "spoils": false}]}');
  assert.equal(plan.articles.length, 3, 'three at most');
  const item = { link: 'here', response: 'Wimbledon' };
  // The event is the response, and the picture was of something else: dropped.
  assert.deepEqual(articlesToTry(plan, item), ['Rufus the Hawk', "Harris's hawk"]);
  assert.deepEqual(articlesToTry(planFrom('{"shows": "other", "articles": ["A", "B"]}'), item), ['A', 'B'], 'plain titles are read too');
  assert.deepEqual(articlesToTry(planFrom('{"shows": "other", "articles": [{"title": "A", "spoils": true}]}'), item), []);
});

await test('the Wimbledon clue falls back to the next article when the first has no photo', async () => {
  const looked = [];
  const pictures = createCluePictures({
    plan: async () => ({ shows: 'other', articles: [{ title: 'Rufus the Hawk', spoils: false }, { title: 'Rufus (hawk)', spoils: false }, { title: "Harris's hawk", spoils: false }] }),
    picture: async (a) => { looked.push(a); return a === "Harris's hawk" ? PIC : null; },
    store: memoryStore(),
  });
  const q = { ...RUFUS };
  const { missing } = await pictures.attach([q]);
  assert.deepEqual(looked, ['Rufus the Hawk', "Harris's hawk"], 'the same article spelled twice is looked up once');
  assert.equal(q.mediaData, PIC.url);
  assert.deepEqual(missing, []);
});

await test('a clue that needs its picture is asked about twice, the second time told what failed', async () => {
  const asked = [];
  const pictures = createCluePictures({
    plan: async (item) => {
      asked.push(item.tried ?? []);
      return item.tried?.length
        ? { shows: 'other', articles: [{ title: 'Rufus the Hawk', spoils: false }] }
        // What the first version of this did: the response's own article, which has no free photo.
        : { shows: 'response', articles: [{ title: 'Wimbledon Championships', spoils: false }] };
    },
    picture: async (a) => (a === 'Rufus the Hawk' ? PIC : null),
    store: memoryStore(),
  });
  const q = { ...RUFUS };
  await pictures.attach([q]);
  assert.deepEqual(asked, [[], ['Wimbledon Championships']]);
  assert.equal(q.mediaData, PIC.url);
});

await test('a clue that reads whole without its picture is asked once', async () => {
  let asked = 0;
  const pictures = createCluePictures({
    plan: async () => { asked++; return { shows: 'other', articles: [{ title: 'Toyota Supra', spoils: true }] }; },
    picture: async () => PIC, store: memoryStore(),
  });
  const q = { category: 'CARS', answer: 'Toyota has plans to bring back this sporty car', question: 'Supra', sourceMedia: { kind: 'image', link: 'this' } };
  const { missing } = await pictures.attach([q]);
  assert.equal(asked, 1);
  assert.equal(q.mediaType, undefined);
  assert.deepEqual(missing, [], 'it plays as text, which is fine');
});

await test('a clue pointing at a picture there is none of is reported missing, and that is remembered', async () => {
  const store = memoryStore();
  let asked = 0;
  const pictures = createCluePictures({
    plan: async () => { asked++; return { shows: 'other', articles: [{ title: 'Nothing', spoils: false }] }; },
    picture: async () => null, store,
  });
  const first = { ...RUFUS };
  assert.deepEqual((await pictures.attach([first])).missing, [first]);
  assert.equal(asked, 2, 'asked twice: once, then told what failed');
  // Decided: the next board with this clue knows without asking, model or not.
  const again = { ...RUFUS };
  const off = createCluePictures({ plan: null, store });
  assert.deepEqual((await off.attach([again])).missing, [again]);
  assert.equal(asked, 2);
});

await test('a bare null from the first version is asked about again; its pictures are kept', async () => {
  const store = memoryStore();
  let asked = 0;
  const pictures = createCluePictures({
    plan: async () => { asked++; return { shows: 'other', articles: [{ title: 'Rufus the Hawk', spoils: false }] }; },
    picture: async () => PIC, store,
  });
  await pictures.attach([{ ...RUFUS }]); // decided now, and remembered
  const key = [...store.m.keys()][0];
  store.m.set(key, null);
  const again = { ...RUFUS };
  await pictures.attach([again]);
  assert.equal(asked, 2, 'a stale "none" is not trusted');
  assert.equal(again.mediaData, PIC.url);
  const kept = { ...RUFUS };
  await pictures.attach([kept]);
  assert.equal(asked, 2, 'a picture is');
  assert.equal(kept.mediaData, PIC.url);
});

await test('the picture carries its size, so the screen can hold its room', async () => {
  const pictures = createCluePictures({
    plan: async () => ({ shows: 'other', articles: [{ title: 'A', spoils: false }] }),
    picture: async () => ({ ...PIC, width: 800, height: 533 }), store: memoryStore(),
  });
  const q = { ...RUFUS };
  await pictures.attach([q]);
  assert.equal(q.mediaWidth, 800);
  assert.equal(q.mediaHeight, 533);
});

await test('a title is the same article whatever its capitals, "the" or disambiguator', () => {
  assert.equal(sameArticle('Rufus the hawk', 'Rufus the Hawk'), true);
  assert.equal(sameArticle('Rufus (hawk)', 'Rufus the Hawk'), true);
  assert.equal(sameArticle('Skye terrier', 'Skye Terrier (dog)'), true);
  assert.equal(sameArticle('Rufus', 'Rufus the Hawk'), false);
  assert.equal(sameArticle('Harris hawk', 'Rufus the Hawk'), false);
  assert.equal(sameArticle('', 'Anything'), false);
});

await test('Wikipedia: a title it spells differently is found by a search, and only that title', async () => {
  const asked = [];
  const stub = async (url) => {
    const u = new URL(url);
    asked.push(Object.fromEntries(u.searchParams));
    if (u.hostname === 'en.wikipedia.org' && u.searchParams.get('titles') === 'Rufus the hawk') {
      return { ok: true, json: async () => ({ query: { pages: { '-1': { title: 'Rufus the hawk', missing: '' } } } }) };
    }
    if (u.hostname === 'en.wikipedia.org' && u.searchParams.get('generator') === 'search') {
      return { ok: true, json: async () => ({ query: { pages: {
        607259: { title: "Harris's hawk", index: 1, pageimage: 'Harris.jpg' },
        40290843: { title: 'Rufus the Hawk', index: 2, pageimage: 'Rufus-hawk-wimbledon.jpg' },
      } } }) };
    }
    return { ok: true, json: async () => ({ query: { pages: { '-1': { imageinfo: [{
      thumburl: `https://upload.wikimedia.org/thumb/${u.searchParams.get('titles').slice(5)}`, thumbwidth: 800, thumbheight: 600,
      descriptionurl: 'https://commons.wikimedia.org/wiki/File:X.jpg',
      extmetadata: { Artist: { value: 'Someone' }, LicenseShortName: { value: 'CC BY-SA 4.0' } },
    }] } } } }) };
  };
  const found = await wikipediaPicture('Rufus the hawk', { fetch: stub });
  assert.equal(found.url, 'https://upload.wikimedia.org/thumb/Rufus-hawk-wimbledon.jpg', 'not the first hit, the one with the same title');
  assert.equal(found.width, 800);
  assert.equal(found.height, 600);
  assert.equal(asked[1].gsrsearch, 'Rufus the hawk');
  assert.equal(asked[1].pilicense, 'free');

  const none = await wikipediaPicture('Rufus the hawk', {
    fetch: async (url) => {
      const u = new URL(url);
      if (u.searchParams.get('generator')) return { ok: true, json: async () => ({ query: { pages: { 1: { title: "Harris's hawk", index: 1, pageimage: 'H.jpg' } } } }) };
      return { ok: true, json: async () => ({ query: { pages: { '-1': { missing: '' } } } }) };
    },
  });
  assert.equal(none, null, 'a search that finds some other article is no picture');
});

await test('a credit gets a short name out of whatever Commons says', () => {
  assert.equal(authorOf('<a href="/wiki/User:Someone">Someone</a>'), 'Someone');
  assert.equal(authorOf('<span>Unknown author</span><span>Unknown author</span>'), 'Unknown author');
  assert.equal(authorOf('Gage Skidmore'), 'Gage Skidmore');
  const long = authorOf('Original work: ancient Greek sculptor Original photographer: Met museum Uploader of original image and of cropped version');
  assert.ok(long.length <= 61 && long.endsWith('…') && !/\s…$/.test(long), long);
  assert.equal(authorOf(''), 'Unknown author');
});

await test('Wikipedia: no free lead image is no picture', async () => {
  const stub = async () => ({ ok: true, json: async () => ({ query: { pages: { 1: { title: 'ALF (TV series)' } } } }) });
  assert.equal(await wikipediaPicture('ALF', { fetch: stub }), null);
});

await test('Wikipedia: a refusal sent as a 200 is a failure, not "no picture"', async () => {
  const stub = async () => ({ ok: true, json: async () => ({ error: { code: 'maxlag', info: 'Waiting for a database server' } }) });
  await assert.rejects(wikipediaPicture('Rufus the Hawk', { fetch: stub }), /maxlag/);
  /* So the clue stays undecided and is asked about again, rather than being
     remembered as having no picture and swapped off its board. */
  const store = memoryStore();
  const pictures = createCluePictures({
    plan: async () => ({ shows: 'other', articles: [{ title: 'Rufus the Hawk', spoils: false }] }),
    picture: (t) => wikipediaPicture(t, { fetch: stub }), store, retryDelayMs: 0,
  });
  const { missing, unsettled } = await pictures.attach([{ ...RUFUS }]);
  assert.deepEqual(missing, []);
  assert.equal(unsettled.length, 1);
  assert.equal(store.m.size, 0);
});

await test('a clue nobody asks about (the model is off, or audio) is not unsettled: asking later changes nothing', async () => {
  const off = createCluePictures({ plan: null, store: memoryStore() });
  assert.deepEqual(await off.attach([{ ...RUFUS }]), { missing: [], unsettled: [] });
});

console.log(`\n${passed} passed, ${failures.length} failed\n`);
for (const f of failures) console.log(`  FAIL  ${f}`);
process.exit(failures.length ? 1 : 0);

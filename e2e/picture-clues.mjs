/**
 * A picture clue, drawn so the picture can be looked at.
 *
 * Today's Board (1 Dec 2026) has "Seen here is Rufus the hawk, assigned to
 * pigeon control at this British sporting event in 2018". Its stand-in
 * picture is a tall photo, 800 by 1287, and the screen used to stretch every
 * picture's box to the full column, so a tall one sat small in the middle of
 * a wide shadowed box. The frame now takes the picture's own shape, holds its
 * room before it loads, carries the credit its licence asks for, and says so
 * plainly when a picture cannot load. Checked on a desktop, a small phone, a
 * large phone and a phone on its side.
 *
 * The clues are seeded into the Sixer's saved run, so no archive or model is
 * reached, and the pictures are drawn inline at the real photo's size.
 */
import { launch } from './driver.mjs';
const APP = 'http://localhost:5100';

let bad = 0;
const check = (n, ok, d = '') => { if (!ok) bad++; console.log(`${ok ? '  ok  ' : ' FAIL '} ${n}${d ? '  ' + d : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const svg = (w, h, fill) => `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="${fill}"/><circle cx="${w / 2}" cy="${h / 3}" r="${Math.min(w, h) / 4}" fill="#e8c35a"/></svg>`,
)}`;
const CREDIT = { author: 'Catherine Wright', license: 'CC BY-SA 2.0', source: 'https://commons.wikimedia.org/wiki/File:Rufus-hawk-wimbledon.jpg' };

const today = new Date().toISOString().split('T')[0];
const clues = [
  // The stand-in comes with its size, as the server sends it.
  { category: 'PEST CONTROL', clue: 'Seen here is Rufus the hawk, assigned to pigeon control at this British sporting event in 2018', answer: 'Wimbledon', value: 400,
    mediaType: 'image', mediaData: svg(800, 1287, '#5b3a1e'), altText: 'The picture for this clue', mediaCredit: CREDIT, mediaWidth: 800, mediaHeight: 1287 },
  // A picture with no size given is measured when it arrives.
  { category: 'CITIES', clue: 'Check out the 130-foot Rain Vortex at this city\'s airport', answer: 'Singapore', value: 400,
    mediaType: 'image', mediaData: svg(1200, 600, '#1f4f7a'), altText: 'The picture for this clue', mediaCredit: { ...CREDIT, author: 'Someone With A Very Long Name Indeed, Uploaded By Another Long Name' } },
  // One that never arrives.
  { category: 'BROKEN', clue: 'The building seen here is in this city', answer: 'Paris', value: 800,
    mediaType: 'image', mediaData: 'http://127.0.0.1:3995/no-such-picture.jpg', altText: 'The picture for this clue' },
  ...[['NOVELS', 'Melville wrote it', 'Moby Dick', 800], ['HEROES', 'Gotham\'s caped crusader', 'Batman', 1200], ['PLANETS', 'Closest to the Sun', 'Mercury', 1200]]
    .map(([category, clue, answer, value]) => ({ category, clue, answer, value })),
];
const run = {
  date: today,
  questions: clues,
  categories: null,
  currentIndex: 0,
  answers: clues.map(() => ({ correct: null, revealed: false, passed: false, playerAnswer: '' })),
  userAnswers: clues.map(() => ''),
  isComplete: false,
  timing: { elapsedMs: 0, startedAt: null },
};
const seed = JSON.stringify(JSON.stringify({ state: { sixer: run }, version: 3 }));

const measure = `(() => {
  const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }; };
  const frame = document.querySelector('.media-picture');
  return {
    frame: r(frame), img: r(document.querySelector('.media-picture img')),
    state: frame?.dataset.state ?? null,
    credit: r(document.querySelector('.media-credit')),
    creditText: document.querySelector('.media-credit')?.textContent ?? '',
    creditLink: document.querySelector('.media-credit a')?.href ?? '',
    text: r(document.querySelector('.clue-screen .clue-text')),
    input: r(document.querySelector('.typed-input')),
    column: r(document.querySelector('.clue-screen-media')),
    lost: document.querySelector('.media-picture-lost')?.textContent ?? null,
    again: !!document.querySelector('.media-picture-lost button'),
    screen: r(document.querySelector('.clue-screen')),
    sideBySide: !!document.querySelector('.clue-screen.has-media'),
    scrolled: document.querySelector('.question-modal-overlay')?.scrollTop ?? null,
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    vw: window.innerWidth, vh: window.innerHeight,
  };
})()`;

const near = (a, b, tolerance = 0.03) => Math.abs(a - b) / b <= tolerance;

/* Pass sits below the fold on a short screen; the clue layer scrolls to it. */
const reach = (b, sel) => b.evaluate(`document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({ block: 'center' })`);

async function pass(b) {
  await reach(b, '.close-button');
  await sleep(200);
  await b.click('.close-button');
  await sleep(300);
  await b.until("!!document.querySelector('.typed-continue')", { timeout: 5000 });
  await reach(b, '.typed-continue');
  await sleep(200);
  await b.click('.typed-continue');
  await sleep(600);
}

const sizes = [
  { name: 'desktop', width: 1280, height: 800, dpr: 1 },
  { name: 'small phone', width: 320, height: 568, dpr: 2 },
  { name: 'phone', width: 393, height: 852, dpr: 3 },
  { name: 'phone on its side', width: 844, height: 390, dpr: 3 },
];

for (const size of sizes) {
  const b = await launch(size);
  const tag = size.name.replace(/\s+/g, '-');
  try {
    await b.onNewDocument(`localStorage.setItem('jeoparody-daily', ${seed});`);
    await b.goto(`${APP}/daily`);
    await b.until("document.querySelector('.media-picture')?.dataset.state === 'ready'", { timeout: 15000 });
    await sleep(500);

    // 1. Rufus: tall, with its size known.
    const tall = await b.evaluate(measure);
    console.log(`  ${size.name}: ${JSON.stringify({ frame: tall.frame, text: tall.text, input: tall.input })}`);
    check(`${size.name}: the frame takes the tall photo's shape`, near(tall.frame.width / tall.frame.height, 800 / 1287),
      `${Math.round(tall.frame.width)}x${Math.round(tall.frame.height)}`);
    check(`${size.name}: the picture fills its frame, shadow and corners on the photo`,
      Math.abs(tall.img.width - tall.frame.width) < 1 && Math.abs(tall.img.height - tall.frame.height) < 1);
    check(`${size.name}: it is a picture worth looking at`, tall.frame.height >= Math.min(150, tall.vh * 0.25), `${Math.round(tall.frame.height)}px tall`);
    check(`${size.name}: inside its column and the screen`, tall.frame.left >= tall.column.left - 1 && tall.frame.right <= tall.column.right + 1 && tall.frame.right <= tall.vw);
    check(`${size.name}: no sideways scroll`, tall.overflow <= 0, `${tall.overflow}px`);
    check(`${size.name}: the credit names the photographer, the licence and the source`,
      tall.creditText.includes('Catherine Wright') && tall.creditText.includes('CC BY-SA 2.0') && tall.creditLink.includes('commons.wikimedia.org'));
    check(`${size.name}: the credit sits under the picture`, tall.credit.top >= tall.frame.bottom - 1);
    check(`${size.name}: the clue's words are on screen`, tall.text.top >= 0 && tall.text.bottom <= tall.vh + 1, JSON.stringify(tall.text));
    await b.shot(`picture-clues-${tag}-tall.png`);
    await pass(b);

    // 2. A wide picture with no size given: measured on arrival.
    await b.until("document.querySelector('.media-picture')?.dataset.state === 'ready'", { timeout: 10000 });
    await sleep(400);
    const wide = await b.evaluate(measure);
    check(`${size.name}: a picture with no size given takes its shape once it arrives`, near(wide.frame.width / wide.frame.height, 2),
      `${Math.round(wide.frame.width)}x${Math.round(wide.frame.height)}`);
    check(`${size.name}: the next clue opens at the top of the clue layer, not where the last one was scrolled to`,
      wide.scrolled === 0, `scrollTop ${wide.scrolled}`);
    check(`${size.name}: a long credit wraps rather than pushing the page sideways`,
      wide.overflow <= 0 && wide.credit.right <= wide.vw && wide.credit.left >= 0);
    await b.shot(`picture-clues-${tag}-wide.png`);
    await pass(b);

    // 3. A picture that cannot load says so, with no broken image.
    await b.until("!!document.querySelector('.media-picture-lost')", { timeout: 10000 });
    const lost = await b.evaluate(measure);
    check(`${size.name}: a picture that cannot load says so plainly`, /did not load/.test(lost.lost ?? '') && !lost.img, lost.lost);
    check(`${size.name}: and the clue still reads`, !!lost.text);
    check(`${size.name}: with a way to ask for the picture again`, lost.again);
    // Beside a picture they had well under half; on their own, their usual measure.
    check(`${size.name}: the clue's words get the whole width back`,
      !lost.sideBySide && lost.text && lost.screen && lost.text.width >= lost.screen.width * 0.6,
      JSON.stringify({ text: lost.text?.width, screen: lost.screen?.width }));
    await b.shot(`picture-clues-${tag}-lost.png`);
  } catch (err) {
    bad++;
    console.log(` THREW (${size.name})`, err.message);
    try { await b.shot(`picture-clues-${tag}-threw.png`); } catch { /* the browser is gone */ }
  } finally {
    b.kill();
  }
}

console.log(bad ? `\n${bad} failed` : '\nall passed');
process.exit(bad ? 1 : 0);

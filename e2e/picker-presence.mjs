/**
 * Seeing where the player with the board is pointing.
 *
 * Two people in a private room. Whoever has the pick moves their mouse over
 * the board and the other screen outlines the tile they are on, with their
 * name on it; it follows them, clears when they leave the board, and is gone
 * once they open a clue. On a phone the other player's wheel turns to keep
 * the picker's tile in view, and a picker on a phone shows the room the
 * category their wheel is on and the tile under their finger.
 */
import { launch } from './driver.mjs';
const STAMP = String(Date.now()).slice(-7);
const APP = process.env.E2E_APP ?? 'http://localhost:5100';
const API = process.env.E2E_API ?? 'http://127.0.0.1:3995';

const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

async function account(name) {
  const { token, user } = await (await fetch(`${API}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `${name}-${STAMP}@x.com`, password: 'hunter2hunter2', displayName: name, username: `${name}${STAMP}` }),
  })).json();
  // A name already drawn, so neither screen asks for one.
  await fetch(`${API}/api/auth/signature`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ signature: PIXEL }),
  });
  return { token, user: { ...user, signature: PIXEL } };
}
const host = await account('Opener');
const guest = await account('Joiner');

const A = (p, o = {}) => fetch(`${API}/api/boards${p}`, {
  ...o, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${host.token}`, ...o.headers },
}).then((r) => r.json());
const POINTS = [200, 400, 600, 800, 1000];
const NAMES = ['RIVERS', 'PLANETS', 'OPERAS', 'KNOTS', 'BIRDS', 'METALS'];
const board = {
  version: 1,
  categories: NAMES.map((name) => ({
    name,
    questions: POINTS.map((points) => ({ points, answer: `${name} clue ${points}`, question: `What is ${name}?` })),
  })),
  finalJeopardy: { category: 'LAST', answer: 'The last clue', question: 'What is last?' },
};
const { slug } = await A('/', { method: 'POST', body: JSON.stringify({ title: `Pointing ${STAMP}` }) });
await A(`/${slug}`, { method: 'PUT', body: JSON.stringify({ board, topic: 'everything-else' }) });
await A(`/${slug}/visibility`, { method: 'PUT', body: JSON.stringify({ visibility: 'public' }) });

let bad = 0;
const check = (n, ok, d = '') => { if (!ok) bad++; console.log(`${ok ? '  ok  ' : ' FAIL '} ${n}${d ? '  ' + d : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const signIn = (b, who) => b.onNewDocument(`localStorage.setItem('jeopardy-user-storage', ${JSON.stringify(
  JSON.stringify({ state: { token: who.token, user: who.user, isAuthenticated: true, isGuest: false }, version: 0 })
)});`);
const press = (b, re) => b.evaluate(`[...document.querySelectorAll('button')].find((e) => ${re}.test(e.textContent) && !e.disabled)?.click()`);
const cell = (c, r) => `.question-cell[data-category="${c}"][data-point="${r}"]`;
/* What a screen is drawing for the picker: the outlined tile or header, and the name on it. */
const drawn = (b) => b.evaluate(`(() => {
  const tile = document.querySelector('.question-cell.is-pointed');
  const head = document.querySelector('.category-header.is-pointed');
  const wheel = document.querySelector('.wheel-tile.is-pointed');
  const band = document.querySelector('.wheel-band.is-pointed');
  const at = (e, ...keys) => e && keys.map((k) => e.dataset[k]).join('-');
  return {
    tile: at(tile, 'category', 'point'), head: at(head, 'category'), wheel: at(wheel, 'category', 'point'),
    band: band ? band.querySelector('.wheel-tile')?.dataset.category : null,
    tag: document.querySelector('.picker-tag, .wheel-picker-tag')?.textContent ?? null,
    color: (tile || head || wheel) ? getComputedStyle(tile || head || wheel).getPropertyValue('--picker-color').trim() : null,
  };
})()`);

/* A slow drag up the wheel by `px`, held still at the end so it lands where
   the finger left it rather than coasting on. */
async function swipe(b, px) {
  const y = await b.evaluate("document.querySelector('.wheel-band.d0 .wheel-name').getBoundingClientRect().top + 10");
  await b.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 195, y }] });
  for (let i = 1; i <= 6; i++) {
    await b.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 195, y: y - (px * i) / 6 }] });
    await sleep(40);
  }
  await sleep(150);
  await b.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

const DESK = { width: 1280, height: 800, dpr: 1 };
const PHONE = { width: 390, height: 844, dpr: 3 };
const h = await launch(DESK);
const g = await launch(DESK);
try {
  await signIn(h, host);
  await signIn(g, guest);
  await h.onNewDocument(`localStorage.setItem('jeopardy-settings-storage', JSON.stringify({ state: { enableDailyDouble: false }, version: 0 }));`);

  // ---------- a room, two players, the board dealt ----------
  await h.goto(`${APP}/boards/${slug}`);
  await h.until("!!document.querySelector('.board-play-friends')", { timeout: 15000 });
  await h.click('.board-play-friends');
  await h.until("!!document.querySelector('.mp-open-btn') && !document.querySelector('.mp-open-btn').disabled", { timeout: 15000 });
  await h.click('.mp-open-btn');
  await h.until("document.querySelectorAll('.st-code .st-money').length === 6", { timeout: 15000 });
  const roomCode = (await h.evaluate("[...document.querySelectorAll('.st-code .st-money')].map((e) => e.textContent).join('')")).trim();

  await g.goto(`${APP}/join/${roomCode}`);
  await g.until("!!document.querySelector('.join-form .btn-primary') && !document.querySelector('.join-form .btn-primary').disabled", { timeout: 15000 });
  await g.click('.join-form .btn-primary');
  await g.until("!!document.querySelector('.lobby-board-title')", { timeout: 15000 });
  await press(g, '/I am ready/');
  await h.until("!![...document.querySelectorAll('button')].find((e) => /^\\s*Start the game\\s*$/.test(e.textContent) && !e.disabled)", { timeout: 15000 });
  await press(h, '/^\\s*Start the game\\s*$/');
  for (const b of [h, g]) await b.until(`!!document.querySelector('${cell(5, 4)}')`, { timeout: 15000 });
  await sleep(1200); // the board's tiles animate in

  // Whoever was dealt the pick points; the other watches.
  await h.until("!!document.querySelector('.turn-indicator-subtle')", { timeout: 8000 });
  const hostPicks = await h.evaluate("/Your turn to pick/.test(document.querySelector('.turn-indicator-subtle').textContent)");
  const [P, V] = hostPicks ? [h, g] : [g, h];
  const pickerName = hostPicks ? 'Opener' : 'Joiner';
  console.log(`  (${pickerName} has the pick)`);

  // ---------- desktop: a mouse over the board ----------
  await P.hover(cell(2, 1));
  await V.until("!!document.querySelector('.question-cell.is-pointed')", { timeout: 5000 });
  let seen = await drawn(V);
  check('the other player sees the tile the picker is on', seen.tile === '2-1', JSON.stringify(seen));
  check('with the picker\'s name on it', seen.tag === pickerName, seen.tag);
  check('in the picker\'s seat colour', /^#[0-9a-f]{6}$/i.test(seen.color ?? ''), seen.color);
  await V.shot('presence-desktop-viewer.png');
  check('the picker\'s own board draws nothing over the tile', (await drawn(P)).tile === null);

  await P.hover(cell(4, 3));
  await V.until(`document.querySelector('.question-cell.is-pointed')?.dataset.category === '4'`, { timeout: 5000 });
  seen = await drawn(V);
  check('and it follows them to the next tile', seen.tile === '4-3', JSON.stringify(seen));

  // Off the board, into the page around it.
  await P.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5, buttons: 0 });
  await V.until("!document.querySelector('.question-cell.is-pointed')", { timeout: 5000 });
  check('and goes when the picker leaves the board', true);

  // The viewer's own hover is theirs: it shows nobody anything.
  await V.hover(cell(1, 1));
  await sleep(600);
  check('a player without the pick cannot point', (await drawn(P)).tile === null);

  // ---------- a phone watching: its wheel turns to the picker ----------
  await V.resize(PHONE);
  await V.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await V.until("!!document.querySelector('.wheel .wheel-tile')", { timeout: 8000 });
  await sleep(600);
  const centred = async (b) => b.evaluate("document.querySelector('.wheel-band.d0 .wheel-tile')?.dataset.category");
  const before = Number(await centred(V));
  const far = (before + 3) % 6; // as far round the wheel as it goes
  await P.hover(cell(far, 2));
  await V.until(`!!document.querySelector('.wheel-tile.is-pointed[data-category="${far}"][data-point="2"]')`, { timeout: 5000 });
  await V.until(`(() => { const c = Number(document.querySelector('.wheel-band.d0 .wheel-tile')?.dataset.category);
    return c === ${far}; })()`, { timeout: 5000 });
  check('a phone watching turns its wheel to the picker\'s tile', true, `from category ${before} to ${await centred(V)}`);
  const onPhone = await drawn(V);
  check('and rings it, with the picker\'s name', onPhone.wheel === `${far}-2` && onPhone.tag === pickerName, JSON.stringify(onPhone));
  const tagBox = await V.evaluate(`(() => { const t = document.querySelector('.wheel-picker-tag.on-tile').getBoundingClientRect();
    const tile = document.querySelector('.wheel-tile.is-pointed').getBoundingClientRect();
    return t.left >= tile.left - 1 && t.right <= tile.right + 1 && t.width > 8; })()`);
  check('the name fits inside the tile', tagBox);
  await V.shot('presence-phone-viewer.png');

  /* A viewer who turns their own wheel away from the picker is left where
     they are while they use it, and brought back once they leave it alone. */
  const apart = (a, b) => { const d = Math.abs(Number(a) - Number(b)) % 6; return Math.min(d, 6 - d); };
  await swipe(V, 300); // two categories on
  await sleep(500);
  const turnedTo = await centred(V);
  check('a viewer can turn their own wheel away from the picker', apart(turnedTo, far) > 1, `${far} -> ${turnedTo}`);
  await sleep(900);
  check('and is left there while they are using it', (await centred(V)) === turnedTo, `${turnedTo} -> ${await centred(V)}`);
  await V.until(`(() => { const c = Number(document.querySelector('.wheel-band.d0 .wheel-tile')?.dataset.category);
    return c === ${far}; })()`, { timeout: 6000 });
  check('then turned back to the picker once they have left it alone a moment', true);

  // ---------- the picker on a phone ----------
  await V.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await V.resize(DESK);
  await P.resize(PHONE);
  await P.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await P.until("!!document.querySelector('.wheel .wheel-tile')", { timeout: 8000 });
  await V.until("!!document.querySelector('.category-header.is-pointed')", { timeout: 6000 });
  const pickerOn = await centred(P);
  seen = await drawn(V);
  check('a picker on a phone shows the room the category their wheel is on', seen.head === pickerOn, `${seen.head} vs ${pickerOn}`);
  await V.shot('presence-desktop-sees-wheel.png');

  // Turn the wheel one category: the room sees it go.
  await swipe(P, 150);
  await sleep(700);
  const nowOn = await centred(P);
  await V.until(`document.querySelector('.category-header.is-pointed')?.dataset.category === '${nowOn}'`, { timeout: 5000 });
  check('and the category it turns to', nowOn !== pickerOn, `${pickerOn} -> ${nowOn}`);

  // A finger on a tile, before it lets go.
  const tile = await P.evaluate(`(() => { const t = document.querySelectorAll('.wheel-band.d0 .wheel-tile')[3].getBoundingClientRect();
    return { x: t.x + t.width / 2, y: t.y + t.height / 2 }; })()`);
  await P.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [tile] });
  await V.until(`!!document.querySelector('${cell(nowOn, 3)}.is-pointed')`, { timeout: 5000 });
  check('a finger on a tile shows the room that tile', true);
  await P.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });

  // ---------- two phones: the watcher's wheel turns with the picker's ----------
  await V.resize(PHONE);
  await V.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await V.until("!!document.querySelector('.wheel .wheel-tile')", { timeout: 8000 });
  const pickerAt = await centred(P);
  await V.until(`document.querySelector('.wheel-band.d0 .wheel-tile')?.dataset.category === '${pickerAt}'`, { timeout: 6000 });
  check('a phone watching a phone settles on exactly the picker\'s category', true, pickerAt);
  /* Where a wheel is, in categories, read off its track. */
  const wheelAt = (b) => b.evaluate(`(() => { const m = /translate3d\\(0px, (-?[\\d.]+)px/.exec(document.querySelector('.wheel-track')?.style.transform ?? '');
    return m ? -Number(m[1]) / 150 : null; })()`);
  const startAt = await wheelAt(V);
  /* The picker drags slowly and keeps their finger down; the watcher is
     sampled all the while, before anything is let go. */
  const y0 = await P.evaluate("document.querySelector('.wheel-band.d0 .wheel-name').getBoundingClientRect().top + 10");
  await P.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 195, y: y0 }] });
  const during = [];
  for (let i = 1; i <= 12; i++) {
    await P.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 195, y: y0 - 25 * i }] });
    await sleep(100);
    during.push(await wheelAt(V));
  }
  const moves = new Set(during.map((v) => v?.toFixed(2))).size;
  const travelled = Math.max(...during.map((v) => Math.abs(v - startAt)));
  check('while the picker is still dragging, the watcher\'s wheel turns with it', moves >= 4 && travelled >= 1.5,
    `${moves} positions, ${travelled.toFixed(2)} categories: ${during.map((v) => v?.toFixed(2)).join(' ')}`);
  await P.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(1200);
  const pickerLanded = await centred(P);
  await V.until(`document.querySelector('.wheel-band.d0 .wheel-tile')?.dataset.category === '${pickerLanded}'`, { timeout: 5000 });
  const settledGap = Math.abs((await wheelAt(V)) - Math.round(await wheelAt(V)));
  check('and comes to rest on the same category, square', settledGap < 0.01, `${pickerAt} -> ${pickerLanded}, off by ${settledGap}`);
  await V.shot('presence-phone-follows-phone.png');
  await V.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await V.resize(DESK);
  await V.until(`!!document.querySelector('${cell(0, 0)}')`, { timeout: 8000 });

  // ---------- picking clears it ----------
  await P.resize(DESK);
  await P.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await P.until(`!!document.querySelector('${cell(0, 0)}')`, { timeout: 8000 });
  /* The phone turned sideways: the wheel gives way to the flat board, which
     is pointing at nothing yet, so the room stops seeing the wheel's place. */
  const dropped = await V.until("!document.querySelector('.category-header.is-pointed, .question-cell.is-pointed')", { timeout: 5000 })
    .then(() => true, () => false);
  check('when the picker\'s wheel gives way to the flat board, the room stops seeing its place', dropped, JSON.stringify(await drawn(V)));
  await P.hover(cell(0, 0));
  await V.until(`!!document.querySelector('${cell(0, 0)}.is-pointed')`, { timeout: 5000 });
  await P.click(cell(0, 0));
  await V.until("!!document.querySelector('.mp-question-overlay, .clue-screen')", { timeout: 8000 });
  check('opening the clue takes the pointer away', (await drawn(V)).tile === null && (await drawn(V)).head === null);
} catch (err) {
  bad++;
  console.log(' THREW', err.message);
  try { await h.shot('presence-threw-host.png'); await g.shot('presence-threw-guest.png'); } catch { /* the browser is gone */ }
} finally {
  h.kill();
  g.kill();
}
console.log(bad ? `\n${bad} failed` : '\nall passed');
process.exit(bad ? 1 : 0);

/**
 * A private room's lobby, kept the same on every screen while people come
 * and go.
 *
 * The host opens a room, one friend joins by the code, then a second. The
 * first friend has to see the second arrive without reloading, which they did
 * not when the second walked in while the first friend's game page was still
 * loading: the arrival went to a screen with nobody listening yet, and
 * nothing ever told it again. Then a ready, a leave, a kick and a dropped
 * connection have to land on every screen still in the room.
 *
 * WIDTH=390 runs it at phone width.
 */
import { launch } from './driver.mjs';
const STAMP = String(Date.now()).slice(-7);
const APP = 'http://localhost:5100';
const API = 'http://127.0.0.1:3995';

// One blue pixel, as a drawn name.
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

async function account(name) {
  const { token, user } = await (await fetch(`${API}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `${name}-${STAMP}@x.com`, password: 'hunter2hunter2', displayName: `${name}${STAMP}`, username: `${name}${STAMP}` }),
  })).json();
  await fetch(`${API}/api/auth/signature`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ signature: PIXEL }),
  });
  return { token, user: { ...user, signature: PIXEL } };
}

let bad = 0;
const check = (n, ok, d = '') => { if (!ok) bad++; console.log(`${ok ? '  ok  ' : ' FAIL '} ${n}${d ? '  ' + d : ''}`); };
const signIn = (b, who) => b.onNewDocument(`localStorage.setItem('jeopardy-user-storage', ${JSON.stringify(
  JSON.stringify({ state: { token: who.token, user: who.user, isAuthenticated: true, isGuest: false }, version: 0 })
)});`);
const press = (b, re) => b.evaluate(`[...document.querySelectorAll('button')].find((e) => ${re}.test(e.textContent) && !e.disabled)?.click()`);
// How many seats in the lobby have somebody in them.
const SEATED = "[...document.querySelectorAll('.lobby .st-roster .st-row')].filter((r) => r.querySelector('.st-status')?.textContent !== 'Empty').length";
const seated = (b) => b.evaluate(SEATED);
/* The names seated in the lobby. A signed player's name is their drawn
   signature, so it is read from the picture's alt, not the page's text. */
const names = (b) => b.evaluate("[...document.querySelectorAll('.lobby .st-roster .st-plate:not(.is-open)')].map((p) => p.querySelector('img')?.alt ?? p.querySelector('.st-name')?.textContent ?? '')");
const sees = (b, n) => b.until(`${SEATED} === ${n}`, { timeout: 8000 })
  .then(() => true, () => false);

const people = { host: await account('keeper'), one: await account('first'), two: await account('second') };

async function joinByCode(b, code) {
  await b.goto(`${APP}/join/${code}`);
  await b.until("!!document.querySelector('.join-form .btn-primary') && !document.querySelector('.join-form .btn-primary').disabled", { timeout: 20000 });
  await b.click('.join-form .btn-primary');
  await b.until("!!document.querySelector('.lobby')", { timeout: 15000 });
}

const width = Number(process.env.WIDTH ?? 1280);
const size = width < 600 ? { width, height: 800, dpr: 2 } : { width, height: 800, dpr: 1 };
const h = await launch(size);
const p1 = await launch(size);
const p2 = await launch(size);
try {
  await signIn(h, people.host);
  await signIn(p1, people.one);
  await signIn(p2, people.two);

  // ---------- the host opens a room ----------
  await h.goto(`${APP}/multiplayer`);
  await h.until("!!document.querySelector('.mp-open-btn') && !document.querySelector('.mp-open-btn').disabled", { timeout: 20000 });
  await h.click('.mp-open-btn');
  await h.until("document.querySelectorAll('.st-code .st-money').length === 6", { timeout: 15000 });
  const code = (await h.evaluate("[...document.querySelectorAll('.st-code .st-money')].map((e) => e.textContent).join('')")).trim();
  check('the host has a room code', /^[A-Z0-9]{6}$/.test(code), code);

  /* ---------- two friends join at once, the first on a slow phone ----------
     The first friend's join goes through, then their game page is still
     coming down the wire when the second friend walks in. That arrival was
     announced to a screen with nobody listening yet, and the first friend
     never saw the second until they reloaded. Pages are slowed, the socket
     is not: it is the page load the arrival falls into. */
  await p1.goto(`${APP}/join/${code}`);
  await p1.until("!!document.querySelector('.join-form .btn-primary') && !document.querySelector('.join-form .btn-primary').disabled", { timeout: 20000 });
  await p1.send('Network.enable');
  await p1.send('Network.setCacheDisabled', { cacheDisabled: true });
  await p1.send('Network.emulateNetworkConditions', { offline: false, latency: 1500, downloadThroughput: -1, uploadThroughput: -1 });
  await p1.click('.join-form .btn-primary');
  await h.until(`${SEATED} === 2`, { timeout: 15000 });
  await joinByCode(p2, code);
  const p1WasLoading = !(await p1.evaluate("!!document.querySelector('.lobby')"));
  check("the second friend arrived while the first friend's lobby was still loading", p1WasLoading);
  await p1.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await p1.until("!!document.querySelector('.lobby')", { timeout: 60000 });

  check('the second friend sees all three', await sees(p2, 3), `${await seated(p2)} seated`);
  check('the host sees both friends', await sees(h, 3), `${await seated(h)} seated`);
  check('the first friend sees the second friend, without a reload', await sees(p1, 3), `${await seated(p1)} seated`);
  check('by name', (await names(p1)).includes(`second${STAMP}`), (await names(p1)).join(', '));
  await p1.shot(`lobby-live-joins-${width}.png`);

  // ---------- ready shows on every screen ----------
  await press(p2, '/I am ready/');
  const readyOn = (b) => b.until("[...document.querySelectorAll('.lobby .st-roster .st-status')].some((s) => s.textContent === 'Ready')", { timeout: 8000 }).then(() => true, () => false);
  check("a friend saying they are ready shows on the other friend's screen", await readyOn(p1));
  check("and on the host's", await readyOn(h));

  // ---------- a leave shows on every screen ----------
  await press(p2, '/^\\s*Leave the room/');
  check('the first friend sees the second leave', await sees(p1, 2), `${await seated(p1)} seated`);
  check('the host sees the second leave', await sees(h, 2), `${await seated(h)} seated`);
  const after = await names(p1);
  check('and the name is gone, the others still there',
    !after.includes(`second${STAMP}`) && after.includes(`first${STAMP}`) && after.includes(`keeper${STAMP}`), after.join(', '));

  // ---------- back again, then the host removes them ----------
  await joinByCode(p2, code);
  check('a friend who comes back is seen by the first friend again', await sees(p1, 3), `${await seated(p1)} seated`);
  await h.evaluate('window.confirm = () => true');
  await press(h, `/Remove second${STAMP}/`);
  check('a friend the host removes is gone from the other friend\'s screen', await sees(p1, 2), `${await seated(p1)} seated`);
  check('and the removed friend is sent out of the room',
    await p2.until("!document.querySelector('.lobby')", { timeout: 8000 }).then(() => true, () => false));

  // ---------- a dropped connection shows as away ----------
  p1.kill();
  check("a friend whose phone drops off shows as away on the host's screen",
    await h.until("[...document.querySelectorAll('.lobby .st-roster .st-status')].some((s) => s.textContent === 'Away')", { timeout: 8000 }).then(() => true, () => false));
} catch (err) {
  bad++;
  console.log(' THREW', err.message);
  try {
    await h.shot('lobby-live-threw-host.png');
    await p1.shot('lobby-live-threw-one.png');
    await p2.shot('lobby-live-threw-two.png');
  } catch { /* the browser is gone */ }
} finally {
  h.kill();
  p1.kill();
  p2.kill();
}
console.log(bad ? `\n${bad} failed` : '\nall passed');
process.exit(bad ? 1 : 0);

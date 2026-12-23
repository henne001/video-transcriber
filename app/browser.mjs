// The browser inside the container: open a page, find every video on it, play one at a time.
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const PROFILE = process.env.PROFILE_DIR || '/profile';
const CHROMIUM = process.env.CHROMIUM || '/usr/bin/chromium';
// After the last new video, keep looking this long: players that load later are found too.
const QUIET_MS = 8000;
// Enough for a very long page; stops on pages that keep growing.
const MAX_SCROLLS = 40;
const FIND_TIMEOUT_MS = 90 * 1000;
const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
const AWAY_MS = 6000;
const STALL_MS = 60 * 1000;

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Wait at most `ms`. A frame that has not loaded yet never answers at all.
function quick(promise, fallback = null, ms = 3000) {
  let timer;
  const late = new Promise((r) => { timer = setTimeout(r, ms, fallback); });
  return Promise.race([promise.catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

let launching = null;

export function getBrowser() {
  launching ??= launch().catch((err) => { launching = null; throw err; });
  return launching;
}

async function launch() {
  // Left behind when the container was replaced; Chromium would refuse to start.
  for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) fs.rmSync(path.join(PROFILE, f), { force: true });
  const browser = await puppeteer.launch({
    executablePath: CHROMIUM,
    headless: false,
    userDataDir: PROFILE,
    defaultViewport: null,
    ignoreDefaultArgs: ['--mute-audio', '--enable-automation'],
    args: [
      // Docker's default rules block Chromium's own sandbox. The container is the boundary here.
      '--no-sandbox', '--test-type', '--hide-crash-restore-bubble',
      '--window-position=0,0', '--window-size=1280,800', '--start-maximized',
      '--no-first-run', '--no-default-browser-check', '--password-store=basic',
      '--autoplay-policy=no-user-gesture-required',
      // Keep playing at full speed when a tab is not in front.
      '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
      '--disable-features=Translate,MediaRouter',
    ],
  });
  browser.on('disconnected', () => { launching = null; });
  return browser;
}

export async function closeBrowser() {
  const b = launching;
  launching = null;
  await (await b?.catch(() => null))?.close().catch(() => {});
}

// Forget every login: throw the whole browser profile away.
export async function resetBrowser() {
  await closeBrowser();
  for (const f of fs.readdirSync(PROFILE)) fs.rmSync(path.join(PROFILE, f), { recursive: true, force: true });
  await getBrowser();
}

// ------------------------------------------------------------------ finding videos ---

// Runs inside every frame. Starts all players muted, because many only create their video after
// a click on play. Clicks happen in the page itself, not with the mouse.
function wakePlayers() {
  const roots = [document];
  for (const root of roots) for (const el of root.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  const all = (sel) => roots.flatMap((r) => [...r.querySelectorAll(sel)]);
  const hasSource = (v) => !!(v.currentSrc || v.src || v.srcObject);

  for (const v of all('video')) {
    if (!hasSource(v)) continue;
    v.muted = true;
    if (v.paused && !v.ended) v.play().catch(() => {});
  }
  const playClass = /(^|[-_\s])play([-_\s]?(btn|button|icon|video|overlay))?($|[-_\s])/i;
  const other = /playlist|playback|replay|autoplay|display/i;
  for (const el of all('button, [role="button"], a, div, span')) {
    const label = `${el.getAttribute('aria-label') || el.title || ''}`.trim();
    const cls = typeof el.className === 'string' ? el.className.split(/\s+/).filter((c) => !other.test(c)).join(' ') : '';
    if (!/^play\b(?!list|back)/i.test(label) && !playClass.test(cls)) continue;
    // Never follow a link or submit a form.
    if (el.closest('a[href]:not([href^="#"]):not([href^="javascript:"])') || (el.form && el.type === 'submit')) continue;
    // This player already has its video; clicking again would only pause it.
    let box = el;
    for (let i = 0; i < 6 && box && !box.querySelector?.('video'); i++) box = box.parentElement;
    const v = box?.querySelector?.('video');
    if (v && hasSource(v)) continue;
    el.__clicks = (el.__clicks || 0) + 1;
    if (el.__clicks <= 3) el.click();
  }
  // Scroll everything down one screen per pass, so players that load on sight do load.
  let scrolled = false;
  for (const el of [document.scrollingElement, ...all('div, main, section')]) {
    if (!el || el.scrollHeight <= el.clientHeight + 50 || el.clientHeight <= 200) continue;
    const before = el.scrollTop;
    el.scrollTo({ top: before + el.clientHeight * 0.8, behavior: 'instant' });
    if (el.scrollTop > before + 5) scrolled = true;
  }
  return scrolled;
}

async function eachFrame(page, fn, ...args) {
  return Promise.all(page.frames().map((f) => quick(f.evaluate(fn, ...args))));
}

// Every <video> with a source, in all frames, including players embedded from other sites.
async function listVideos(page) {
  const found = [];
  const seen = new Set();
  const perFrame = await Promise.all(page.frames().map(async (frame) => [frame, await quick(frame.$$('pierce/video'), [])]));
  for (const [frame, handles] of perFrame) {
    for (const handle of handles) {
      const info = await handle.evaluate((v) => ({
        src: v.currentSrc || v.src || (v.srcObject ? 'stream' : ''),
        // Silent looping clips are decoration.
        decoration: v.loop && v.hasAttribute('autoplay') && v.hasAttribute('muted'),
      })).catch(() => null);
      if (!info?.src || info.decoration) continue;
      // The same file twice on a page is one video. blob: addresses are always unique.
      if (/^https?:/.test(info.src)) { if (seen.has(info.src)) continue; seen.add(info.src); }
      found.push({ handle, frame });
    }
  }
  return found;
}

// Where the video sits: element positions from the outer page inwards, and the outermost heading
// above it, which is the page's own text rather than the player's.
async function locate(handle, frame, pageTitle) {
  const position = [];
  let heading = null;
  let el = handle;
  let f = frame;
  try {
    while (el) {
      const info = await el.evaluate((node) => {
        while (node.getRootNode() instanceof ShadowRoot) node = node.getRootNode().host;
        let text = null;
        for (const h of document.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
          if (h.contains(node)) continue;
          if (!(h.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
          text = h.innerText.replace(/\s+/g, ' ').trim() || text;
        }
        return { index: [...document.querySelectorAll('*')].indexOf(node), text };
      });
      position.unshift(info.index);
      if (info.text && info.text !== pageTitle) heading = info.text;
      if (!f.parentFrame()) break;
      el = await f.frameElement();
      f = f.parentFrame();
    }
  } catch { /* the frame went away; keep what was found */ }
  return { position, heading };
}

export function comparePositions(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

// Is this a login? `awayMs` is how long we have been on another site than the one asked for.
// A login often starts with only buttons ("choose how to log in"), so staying on another site
// without finding a video counts too. Once a login has begun, it lasts until we are back.
export function looksLikeLogin({ away, awayMs, password, textField, already }) {
  if (!away) return password;
  return already || password || textField || awayMs > AWAY_MS;
}

async function visible(page, selector) {
  return (await eachFrame(page, (sel) => [...document.querySelectorAll(sel)].some((i) => i.offsetParent !== null), selector)).includes(true);
}

// Different site, or same site but redirected to another page.
export function movedAway(wanted, now) {
  try {
    const a = new URL(wanted); const b = new URL(now);
    const bare = (u) => u.host.replace(/^www\./, '');
    const host = bare(a) !== bare(b);
    return { host, page: host || a.pathname !== b.pathname };
  } catch { return { host: false, page: false }; }
}

// Open `url` and return { page, title, videos: [{ handle, frame, heading }] } in page order.
let leftOpen = null; // the last page without a video, kept open so the user can look at it

export async function openPage(url, { log, onLogin, signal }) {
  const browser = await getBrowser();
  const page = await browser.newPage();
  await leftOpen?.close().catch(() => {});
  leftOpen = null;
  try {
    page.on('dialog', (d) => d.accept().catch(() => {}));
    await page.bringToFront();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((err) => {
      if (/ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ERR_INTERNET|ERR_CERT/.test(err.message)) {
        throw new Error(`the page did not open (${err.message.split('\n')[0].replace(/^net::/, '')})`);
      }
    });
    let deadline = Date.now() + FIND_TIMEOUT_MS;
    const loginDeadline = Date.now() + LOGIN_TIMEOUT_MS;
    let login = false;
    let count = 0;
    let lastNew = 0;
    let passes = 0;
    let awaySince = null;
    let lastUrl = '';
    for (;;) {
      signal.throwIfAborted();
      if (page.isClosed()) throw new Error('the browser tab was closed');
      const now = Date.now();
      const here = page.url();
      const settled = here === lastUrl; // not in the middle of a chain of redirects
      lastUrl = here;
      const { host: away } = movedAway(url, here);
      if (!away) awaySince = null; else awaySince ??= now;
      const isLogin = count === 0 && looksLikeLogin({
        away, awayMs: away ? now - awaySince : 0, already: login,
        password: await visible(page, 'input[type="password"]'),
        textField: await visible(page, 'input[type="text"], input[type="email"], input:not([type])'),
      });
      if (isLogin || (login && !settled)) {
        if (!login) { login = true; onLogin(true); log('Log in on the page shown in the browser panel'); }
        if (now > loginDeadline) throw new Error('nobody logged in within 15 minutes');
        deadline = now + FIND_TIMEOUT_MS;
      } else if (login) {
        login = false;
        onLogin(false);
        log('Logged in');
        // Some sites land on a start page after a login instead of the page that was asked for.
        if (movedAway(url, page.url()).page) await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      }
      // Do not click or scroll on a page where the user is logging in.
      const scrolled = !login && (await eachFrame(page, wakePlayers)).includes(true);
      if (scrolled && passes++ < MAX_SCROLLS) lastNew = Date.now(); // not at the bottom yet
      const n = (await listVideos(page)).length;
      if (n > count) { count = n; lastNew = Date.now(); log(`Found ${n} video${n > 1 ? 's' : ''}`); }
      if (count > 0 && Date.now() - lastNew >= QUIET_MS) break;
      if (count === 0 && now > deadline) {
        leftOpen = page;
        throw new Error('no video found on this page. It is still open in the browser on this page (press Show). If it asks you to log in, do that there and press Retry');
      }
      await sleep(1500);
    }
    const title = await page.evaluate(() => document.querySelector('h1')?.innerText.trim() || document.title).catch(() => '');
    const videos = [];
    for (const v of await listVideos(page)) videos.push({ ...v, ...(await locate(v.handle, v.frame, title)) });
    videos.sort((a, b) => comparePositions(a.position, b.position));
    await silenceAll(page);
    return { page, title, videos };
  } catch (err) {
    if (page !== leftOpen) await page.close().catch(() => {});
    throw err;
  }
}

function pauseAll() {
  const roots = [document];
  for (const root of roots) for (const el of root.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  for (const r of roots) for (const m of r.querySelectorAll('video, audio')) if (!m.__recording) { m.muted = true; m.pause(); }
}

async function silenceAll(page) { await eachFrame(page, pauseAll); }

// ------------------------------------------------------------------ playing a video ---

export async function videoDuration(handle) {
  for (let i = 0; i < 60; i++) {
    const d = await handle.evaluate((v) => { if (v.readyState === 0) v.load(); return v.duration === Infinity ? 'live' : v.duration; });
    if (d === 'live') throw new Error('this is a live stream, which cannot be captured');
    if (d > 0) return d;
    await sleep(500);
  }
  throw new Error('the video did not load');
}

// Rewind, unmute and play one video from start to end at `speed`, with all others silent.
// onStart is called when the first sound can be heard.
export async function playThrough(page, handle, { speed, length, onStart, onProgress, isDead, signal }) {
  await handle.evaluate((v) => { v.__recording = true; });
  try {
    await silenceAll(page);
    await handle.evaluate(async (v, rate) => {
      v.pause();
      v.__ended = false;
      v.addEventListener('ended', () => { v.__ended = true; });
      v.scrollIntoView({ block: 'center' });
      if (v.currentTime > 0) {
        const seeked = new Promise((r) => { v.addEventListener('seeked', r, { once: true }); setTimeout(r, 10000); });
        v.currentTime = 0;
        await seeked;
      }
      v.__ended = false;
      v.muted = false;
      v.volume = 1;
      v.preservesPitch = true;
      v.playbackRate = rate;
      await Promise.race([v.play().catch(() => {}), new Promise((r) => { setTimeout(r, 10000); })]);
    }, speed);
    onStart();
    let last = -1;
    let moved = Date.now();
    let stalled = 0;
    for (let i = 0; ; i++) {
      signal.throwIfAborted();
      if (isDead()) throw new Error('the recorder stopped unexpectedly');
      const s = await handle.evaluate((v, rate) => {
        if (!v.isConnected) return { gone: true };
        const ended = v.ended || v.__ended;
        if (!ended) {
          if (v.playbackRate !== rate) v.playbackRate = rate;
          if (v.muted) v.muted = false;
          if (v.volume < 1) v.volume = 1;
          if (v.paused) v.play().catch(() => {});
        }
        return { ended, t: v.currentTime };
      }, speed).catch(() => ({ gone: true }));
      if (s.gone) throw new Error('the page removed the video while it was playing');
      // Some players jump to the next video in a list instead of ending.
      if (s.ended || (last > length - 5 && s.t < last - 5)) break;
      const now = Date.now();
      if (s.t > last + 0.05) { last = s.t; moved = now; } else stalled += 1;
      if (now - moved > STALL_MS) throw new Error(`the video stopped at ${Math.round(s.t)} s and did not continue`);
      if (i % 4 === 0) onProgress(Math.min(99, Math.round((s.t / length) * 100)), (length - s.t) / speed);
      if (i % 20 === 0) await silenceAll(page);
      await sleep(500);
    }
    await sleep(500); // the last sound
    return { stalledSec: stalled * 0.5 };
  } finally {
    await handle.evaluate((v) => { v.__recording = false; v.muted = true; v.pause(); }).catch(() => {});
  }
}

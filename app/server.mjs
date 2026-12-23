// The web page, its small API, live updates, and the view of the browser in the container.
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { closeBrowser, getBrowser, resetBrowser } from './browser.mjs';
import { dialogResult, helperRunning, keepAlive, openDialog, pickedPath } from './folders.mjs';
import { addPages, listPages, onChange, removePage, retryPage, saveAgain, transcriptFile } from './jobs.mjs';
import { findServer } from './transcribe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = 4780;
const VNC_PORT = 5900;
const STATIC = [
  ['/novnc/', path.join(HERE, 'node_modules/@novnc/novnc/')],
  ['/', path.join(HERE, 'public/')],
];
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

// The browser view shows logged-in sites, so other websites must not be able to reach this server
// through the user's browser: only accept the names of this computer, and only our own page.
export function allowed(headers) {
  let host;
  try { host = new URL(`http://${headers.host}`); } catch { return false; }
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host.hostname)) return false;
  return !headers.origin || headers.origin === `http://${headers.host}`;
}

const clients = new Set();
const send = (type, data) => { for (const c of clients) c.write(`data: ${JSON.stringify({ type, data })}\n\n`); };
onChange(send);

function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let body = '';
  for await (const d of req) { body += d; if (body.length > 1e6) throw new Error('too much data'); }
  return JSON.parse(body || '{}');
}

export function parseSubmission(body) {
  const items = (Array.isArray(body.items) ? body.items : [])
    .map((i) => ({ url: String(i?.url ?? '').trim(), folder: i?.folder ? String(i.folder) : null }))
    .filter((i) => i.url);
  if (!items.length) throw new Error('Paste at least one address.');
  for (const { url: l } of items) {
    let ok = false;
    try { ok = /^https?:$/.test(new URL(l).protocol); } catch { /* not an address */ }
    if (!ok) throw new Error(`Not a web address: ${l.slice(0, 80)}`);
  }
  const speed = Number(body.speed ?? 2);
  if (!(speed >= 1 && speed <= 3)) throw new Error('The speed must be between 1 and 3.');
  const language = String(body.language ?? 'en');
  if (!/^(auto|[a-z]{2,3})$/.test(language)) throw new Error('The language must be a code like en, or auto.');
  const unique = new Map(items.map((i) => [JSON.stringify([i.url, i.folder]), i]));
  return { items: [...unique.values()], options: { speed, language } };
}

async function api(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  if (route === 'GET /api/status') {
    const s = await findServer();
    return json(res, 200, { speech: s && { kind: s.kind, model: s.model }, folders: helperRunning() });
  }
  if (route === 'GET /api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ type: 'all', data: listPages() })}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return undefined;
  }
  if (route === 'POST /api/pages') {
    let sub;
    try {
      sub = parseSubmission(await readJson(req));
      if (sub.items.some((i) => i.folder && !pickedPath(i.folder))) throw new Error('The app was restarted. Choose the folder again.');
    } catch (err) { return json(res, 400, { error: err.message }); }
    addPages(sub.items, sub.options);
    return json(res, 200, {});
  }
  if (route === 'POST /api/folder') {
    try { return json(res, 200, { id: openDialog() }); } catch (err) { return json(res, 409, { error: err.message }); }
  }
  const pick = /^\/api\/folder\/([0-9a-f-]{36})$/.exec(url.pathname);
  if (pick && req.method === 'GET') {
    try { return json(res, 200, dialogResult(pick[1])); } catch (err) { return json(res, 409, { error: err.message }); }
  }
  if (route === 'POST /api/browser/reset') {
    if (listPages().some((p) => ['opening', 'login', 'capturing'].includes(p.status))) {
      return json(res, 409, { error: 'Wait until the running capture is finished, or remove it first.' });
    }
    await resetBrowser();
    return json(res, 200, {});
  }
  const m = /^\/api\/pages\/([\w-]+)(?:\/(retry|save|transcript\/(\d+)))?$/.exec(url.pathname);
  if (m && req.method === 'DELETE' && !m[2]) return json(res, removePage(m[1]) ? 200 : 404, {});
  if (m && req.method === 'POST' && m[2] === 'retry') return json(res, retryPage(m[1]) ? 200 : 409, {});
  if (m && req.method === 'POST' && m[2] === 'save') {
    const { folder } = await readJson(req);
    if (folder && !pickedPath(folder)) return json(res, 409, { error: 'Choose the folder again.' });
    return json(res, await saveAgain(m[1], folder) ? 200 : 404, {});
  }
  if (m && req.method === 'GET' && m[3]) {
    const file = transcriptFile(m[1], Number(m[3]));
    if (file && fs.existsSync(file)) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return fs.createReadStream(file).pipe(res);
    }
  }
  return json(res, 404, { error: 'not found' });
}

function serveStatic(res, pathname) {
  for (const [prefix, dir] of STATIC) {
    if (!pathname.startsWith(prefix)) continue;
    const file = path.join(dir, pathname.slice(prefix.length) || 'index.html');
    if (file.startsWith(dir) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
      return fs.createReadStream(file).pipe(res);
    }
    break;
  }
  res.writeHead(404);
  return res.end('not found');
}

export function createServer() {
  const server = http.createServer(async (req, res) => {
    if (!allowed(req.headers)) { res.writeHead(403); res.end('forbidden'); return; }
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) await api(req, res, url);
      else serveStatic(res, decodeURIComponent(url.pathname));
    } catch (err) {
      console.error(err);
      if (!res.headersSent) json(res, 500, { error: err.message }); else res.end();
    }
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (!allowed(req.headers) || !req.headers.origin || req.url !== '/screen') { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const vnc = net.connect(VNC_PORT, '127.0.0.1');
      vnc.on('data', (d) => ws.send(d));
      ws.on('message', (d) => vnc.write(d));
      const end = () => { vnc.destroy(); ws.close(); };
      vnc.on('close', end); vnc.on('error', end); ws.on('close', end); ws.on('error', end);
    });
  });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  keepAlive();
  createServer().listen(PORT, () => console.log('The web page is ready.'));
  getBrowser().catch((err) => console.error(`The browser did not start: ${err.message}`));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await closeBrowser(); process.exit(0); });
}

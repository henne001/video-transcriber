import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { atempo } from '../app/audio.mjs';
import { comparePositions, looksLikeLogin, movedAway } from '../app/browser.mjs';
import { freePath, sanitizeName, videoTitle } from '../app/names.mjs';
import { allowed, createServer, parseSubmission } from '../app/server.mjs';
import { planChunks, score, stamp, transcribe, unstick } from '../app/transcribe.mjs';

test('names are safe, and numbered only when a page has several videos', () => {
  assert.equal(sanitizeName('📄 a/b: "c"  ..'), 'a b c');
  assert.equal(sanitizeName('../../etc'), 'etc');
  assert.equal(videoTitle({ pageTitle: 'My page', heading: null, index: 0, count: 1 }), 'My page');
  assert.equal(videoTitle({ pageTitle: 'My page', heading: 'Intro', index: 1, count: 3 }), '02 - My page - Intro');
  assert.equal(videoTitle({ pageTitle: '', heading: '', index: 0, count: 1 }), 'Video');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-'));
  fs.writeFileSync(path.join(dir, 'x - transcript.txt'), '');
  assert.equal(path.basename(freePath(dir, 'x')), 'x (2) - transcript.txt');
  fs.rmSync(dir, { recursive: true });
});

test('chunks cover the whole file and prefer silences', () => {
  assert.deepEqual(planChunks(800, []), [{ start: 0, span: 800 }]);
  const chunks = planChunks(2000, [590, 700, 1185]);
  assert.deepEqual(chunks.map((c) => c.start), [0, 590, 1185]);
  assert.equal(chunks.reduce((n, c) => n + c.span, 0), 2000);
});

test('loops and strange speaking rates are rejected', () => {
  const good = Array.from({ length: 10 }, (_, i) => ({ text: `sentence number ${i} has exactly eight words here` }));
  assert.ok(score(good, 35).ok);
  assert.ok(!score(Array(10).fill({ text: 'the same words again and again here now' }), 35).ok);
  assert.ok(!score(good, 600).ok);
  const stuck = `and then ${Array(12).fill('word').join(', ')}`;
  assert.ok(!score([...good, { text: stuck }], 35).ok);
  assert.equal(unstick(stuck), 'and then word [...]');
  assert.equal(unstick('you know, you know, you know, right'), 'you know, you know, you know, right');
});

test('times, tempo and page order', () => {
  assert.equal(stamp(75.9), '[01:15]');
  assert.equal(stamp(3675), '[1:01:15]');
  assert.equal(atempo(0.5), 'atempo=0.5');
  assert.equal(atempo(1 / 3), 'atempo=0.5,atempo=0.666667');
  assert.ok(comparePositions([3, 9], [4]) < 0);
  assert.deepEqual(movedAway('https://a.org/x', 'https://www.a.org/x'), { host: false, page: false });
  assert.deepEqual(movedAway('https://a.org/x', 'https://login.b.org/'), { host: true, page: true });
});

test('logins are recognised, ordinary redirects are not', () => {
  const page = { away: true, awayMs: 0, password: false, textField: false, already: false };
  assert.ok(!looksLikeLogin(page)); // just redirected: a video may still appear
  assert.ok(looksLikeLogin({ ...page, awayMs: 9000 })); // only buttons to choose a login
  assert.ok(looksLikeLogin({ ...page, textField: true }));
  assert.ok(looksLikeLogin({ ...page, already: true }));
  assert.ok(looksLikeLogin({ ...page, away: false, password: true }));
  assert.ok(!looksLikeLogin({ ...page, away: false, textField: true })); // a search box
});

test('input is checked', () => {
  const [a, b] = [{ url: 'https://a.org/1', folder: 'x' }, { url: 'https://a.org/1', folder: null }];
  assert.deepEqual(parseSubmission({ items: [a, a, { url: ' https://a.org/1 ' }, { url: '' }] }).items, [a, b]);
  for (const bad of [{}, { items: [{ url: 'file:///etc/passwd' }] }, { items: [{ url: 'x' }] }, { items: [b], speed: 9 }, { items: [b], language: '../' }]) {
    assert.throws(() => parseSubmission(bad));
  }
});

test('other websites cannot reach the server', async () => {
  assert.ok(allowed({ host: 'localhost:4780', origin: 'http://localhost:4780' }));
  assert.ok(allowed({ host: '127.0.0.1:4780' }));
  assert.ok(!allowed({ host: 'localhost:4780', origin: 'https://evil.example' }));
  assert.ok(!allowed({ host: 'evil.example:4780' }));
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => { server.once('listening', r); });
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/`)).status, 200);
  assert.equal((await fetch(`${base}/novnc/..%2f..%2f..%2fserver.mjs`)).status, 404);
  assert.equal((await fetch(`${base}/api/pages`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' })).status, 403);
  server.close();
});

test('a bad part is tried again, and a transcript with a hole is never returned', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-'));
  const file = path.join(dir, 'a.mp3');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=d=12', file]);
  const used = [];
  let mode = 'loop first';
  const stub = http.createServer((req, res) => {
    if (req.method === 'GET') { res.end('{}'); return; }
    let body = '';
    req.on('data', (d) => { body += d.toString('latin1'); });
    req.on('end', () => {
      const model = /name="model"\r\n\r\n(\S+)/.exec(body)[1];
      used.push(model);
      if (mode === 'broken') { res.statusCode = 500; res.end('no memory'); return; }
      const segments = model === 'main'
        ? Array(9).fill({ start: 0, text: 'again and again' })
        : [{ start: 1.5, text: 'one two three four five six seven eight nine ten' }, { start: 6, text: 'and then five more words follow, the end of it' }];
      res.end(JSON.stringify({ segments }));
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => { stub.once('listening', r); });
  const server = { url: `http://127.0.0.1:${stub.address().port}/v1`, model: 'main', fallback: 'other' };
  const { text, warnings } = await transcribe(file, { server, workDir: dir });
  assert.deepEqual(used, ['main', 'other']);
  assert.deepEqual(warnings, []);
  assert.match(text, /^\[00:01\] one two .*\n\[00:06\] and then/);
  mode = 'broken';
  await assert.rejects(transcribe(file, { server, workDir: dir }), /500/);
  stub.close();
  fs.rmSync(dir, { recursive: true });
});

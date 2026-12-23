// Audio file -> timestamped lines, through an OpenAI-style speech server.
//
// Long audio is cut into ~10 minute chunks at silences, because a long decode can fall into a
// loop that repeats one sentence to the end of the file. Every chunk is scored, and a bad one is
// tried again with other settings.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { cut, duration, silences } from './audio.mjs';

const CHUNK_SEC = 600;
const ATTEMPTS = 3;

const BUNDLED = [
  { url: 'http://speech-gpu:8000/v1', kind: 'GPU',
    model: 'Systran/faster-whisper-large-v2', fallback: 'deepdml/faster-whisper-large-v3-turbo-ct2' },
  { url: 'http://speech-cpu:8000/v1', kind: 'CPU',
    model: 'Systran/faster-whisper-medium', fallback: 'Systran/faster-whisper-small' },
];

// The speech server that answers right now, or null.
export async function findServer(env = process.env) {
  const candidates = env.TRANSCRIBE_SERVER
    ? [{ ...BUNDLED[0], url: env.TRANSCRIBE_SERVER.replace(/\/$/, ''), kind: 'own server' }] : BUNDLED;
  for (const c of candidates) {
    try {
      const r = await fetch(`${c.url}/models`, { signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        return { ...c, model: env.TRANSCRIBE_MODEL || c.model, fallback: env.TRANSCRIBE_FALLBACK || c.fallback };
      }
    } catch { /* try the next one */ }
  }
  return null;
}

// Plain http instead of fetch: fetch gives up after 5 minutes without an answer, and a CPU can
// need longer than that for one chunk or for a model download.
export function request(url, { method = 'GET', headers = {}, body, signal, timeoutMs = 3 * 3600 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? https : http).request(url, { method, headers, signal }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(parts).toString('utf8') }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('the speech server took too long')));
    req.on('error', reject);
    req.end(body);
  });
}

const ready = new Set();
export async function ensureModel(server, model, { log, signal }) {
  const key = `${server.url} ${model}`;
  if (ready.has(key)) return;
  const have = await request(`${server.url}/models/${model}`, { signal, timeoutMs: 20000 });
  if (have.status === 404) {
    log(`Downloading the speech model ${model} (once, a few GB)`);
    const r = await request(`${server.url}/models/${model}`, { method: 'POST', signal });
    // Servers without this download route answer 404 or 405; the transcription itself then decides.
    if (r.status >= 400 && r.status !== 404 && r.status !== 405) {
      throw new Error(`could not download the speech model ${model}: ${r.text.slice(0, 200)}`);
    }
  }
  ready.add(key);
}

export function planChunks(total, quiet, want = CHUNK_SEC) {
  const chunks = [];
  let start = 0;
  while (total - start > want * 1.5) {
    const target = start + want;
    const near = quiet.filter((s) => Math.abs(s - target) <= want * 0.25);
    const end = near.length ? near.reduce((a, b) => (Math.abs(b - target) < Math.abs(a - target) ? b : a)) : target;
    chunks.push({ start, span: end - start });
    start = end;
  }
  chunks.push({ start, span: total - start });
  return chunks;
}

// The same few words eight times in a row, inside one line: the model got stuck, often in a silence.
const STUCK = /(\b[^\s,.]+(?:[\s,.]+[^\s,.]+){0,3}?)(?:[\s,.]+\1(?![^\s,.])){7,}/gi;
export const isStuck = (text) => text.search(STUCK) >= 0;
export const unstick = (text) => text.replace(STUCK, '$1 [...]');

// The longest run of identical lines shows a loop; a strange speaking rate shows padding or gaps.
export function score(lines, span) {
  let run = 0; let longest = 0; let prev = null;
  for (const l of lines) { run = l.text === prev ? run + 1 : 1; prev = l.text; longest = Math.max(longest, run); }
  if (lines.some((l) => isStuck(l.text))) longest = Math.max(longest, 8);
  const words = lines.reduce((n, l) => n + l.text.split(/\s+/).length, 0);
  const wpm = span > 0 ? words / (span / 60) : 0;
  return { ok: longest < 6 && wpm >= 40 && wpm <= 230, badness: longest * 1000 + Math.abs(wpm - 140), longest, wpm };
}

export function stamp(sec) {
  const s = Math.floor(sec);
  const two = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return h ? `[${h}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}]` : `[${two(Math.floor(s / 60))}:${two(s % 60)}]`;
}

async function askServer(server, file, { model, temperature, language, signal }) {
  const form = new FormData();
  form.set('file', new Blob([fs.readFileSync(file)], { type: 'audio/mpeg' }), 'audio.mp3');
  form.set('model', model);
  form.set('response_format', 'verbose_json');
  form.set('temperature', String(temperature));
  if (language && language !== 'auto') form.set('language', language);
  const encoded = new Response(form);
  const body = Buffer.from(await encoded.arrayBuffer());
  const r = await request(`${server.url}/audio/transcriptions`, {
    method: 'POST', body, signal,
    headers: { 'Content-Type': encoded.headers.get('content-type'), 'Content-Length': body.length },
  });
  if (r.status !== 200) throw new Error(`the speech server answered ${r.status}: ${r.text.slice(0, 200)}`);
  const data = JSON.parse(r.text);
  const lines = (data.segments || []).map((s) => ({ start: Number(s.start) || 0, text: (s.text || '').trim() }))
    .filter((l) => l.text);
  if (!lines.length && data.text?.trim()) lines.push({ start: 0, text: data.text.trim() });
  return lines;
}

// Returns { text, warnings }. Throws when a chunk gets no usable answer at all, so a transcript
// with a hole in it is never written.
export async function transcribe(file, { server, language = 'en', workDir, log = () => {}, onProgress = () => {}, signal }) {
  await ensureModel(server, server.model, { log, signal });
  const total = await duration(file);
  const chunks = planChunks(total, total > CHUNK_SEC * 1.5 ? await silences(file) : []);
  const out = [];
  const warnings = [];
  for (const [i, c] of chunks.entries()) {
    let piece = file;
    if (chunks.length > 1) {
      piece = path.join(workDir, 'chunk.mp3');
      await cut(file, piece, c.start, c.span);
    }
    let best = null;
    let lastError = null;
    // Each attempt must differ: the same request at temperature 0 gives the same answer.
    const tries = [
      { model: server.model, temperature: 0 },
      { model: server.fallback, temperature: 0 },
      { model: server.model, temperature: 0.2 },
    ].slice(0, ATTEMPTS);
    for (const t of tries) {
      signal?.throwIfAborted();
      try {
        await ensureModel(server, t.model, { log, signal });
        const lines = await askServer(server, piece, { ...t, language, signal });
        if (!lines.length) { lastError = new Error('no speech was recognised'); continue; }
        const s = score(lines, c.span);
        if (!best || s.badness < best.s.badness) best = { lines, s };
        if (s.ok) { best = { lines, s }; break; }
        log(`Part ${i + 1} looks wrong (${s.longest} repeats, ${Math.round(s.wpm)} words/min), trying other settings`);
      } catch (err) {
        if (signal?.aborted) throw err;
        lastError = err;
        log(`Part ${i + 1}: ${err.message}`);
      }
    }
    if (!best) throw lastError;
    if (!best.s.ok) warnings.push(`check the part from ${stamp(c.start)}: ${best.s.longest} repeats, ${Math.round(best.s.wpm)} words/min`);
    for (const l of best.lines) out.push(`${stamp(l.start + c.start)} ${unstick(l.text)}`);
    onProgress(Math.round(((i + 1) / chunks.length) * 100));
  }
  return { text: `${out.join('\n')}\n`, warnings };
}

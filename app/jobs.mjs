// The work list. One page (URL) holds one or more videos. Capturing goes one video at a time,
// in real time; transcribing runs next to it, so the next capture does not wait.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Recording, isSilent, toSpeechMp3 } from './audio.mjs';
import { openPage, playThrough, videoDuration } from './browser.mjs';
import { pickedPath, saveInFolder } from './folders.mjs';
import { findServer, transcribe } from './transcribe.mjs';
import { freePath, sanitizeName, videoTitle } from './names.mjs';

const OUT = process.env.TRANSCRIPTS_PATH || '/transcripts';
const WORK = process.env.WORK_DIR || '/work';

const pages = new Map(); // id -> page, as sent to the web page
const control = new Map(); // id -> AbortController
const captureQueue = [];
const transcribeQueue = [];
let capturing = false;
let transcribing = false;
let notify = () => {};

export function onChange(fn) { notify = fn; }
export function listPages() { return [...pages.values()]; }

function changed(page) { if (pages.has(page.id)) notify('page', page); }

function log(page, line) {
  page.log.push(line);
  if (page.log.length > 100) page.log.shift();
  changed(page);
}

// Every transcript is written to transcripts/<page title>. `folder` is the number of a folder the
// user picked, or null; a copy goes there.
export function addPages(items, { speed, language }) {
  for (const { url, folder } of items) {
    const page = {
      id: randomUUID(), url, title: null, folder, folderPath: pickedPath(folder), saveError: null, speed, language,
      status: 'queued', error: null, videos: [], log: [],
    };
    pages.set(page.id, page);
    control.set(page.id, new AbortController());
    captureQueue.push(page.id);
    changed(page);
  }
  captureLoop();
}

export function removePage(id) {
  if (!pages.has(id)) return false;
  control.get(id).abort(new Error('cancelled'));
  pages.delete(id);
  control.delete(id);
  fs.rmSync(path.join(WORK, id), { recursive: true, force: true });
  notify('remove', { id });
  return true;
}

const BUSY = new Set(['queued', 'opening', 'login', 'capturing']);

// Do only what failed: transcribe again when the audio is still there, otherwise capture again.
export function retryPage(id) {
  const page = pages.get(id);
  if (!page || BUSY.has(page.status)) return false;
  let capture = page.videos.length === 0;
  for (const v of page.videos) {
    if (v.status !== 'failed') continue;
    v.error = null;
    v.progress = 0;
    v.status = 'waiting';
    if (fs.existsSync(audioPath(page, v))) queueTranscription(page, v);
    else capture = true;
  }
  if (capture) {
    page.status = 'queued';
    page.error = null;
    captureQueue.push(id);
    captureLoop();
  }
  changed(page);
  return true;
}

function audioPath(page, video) { return path.join(WORK, page.id, `${video.index}.mp3`); }

// ---------------------------------------------------------------------- capture ---

async function captureLoop() {
  if (capturing) return;
  capturing = true;
  while (captureQueue.length) {
    const page = pages.get(captureQueue.shift());
    if (!page) continue;
    const { signal } = control.get(page.id);
    try {
      await capturePage(page, signal);
      page.status = 'captured';
    } catch (err) {
      page.status = 'failed';
      page.error = err.message;
    }
    changed(page);
  }
  capturing = false;
}

async function capturePage(page, signal) {
  page.status = 'opening';
  page.error = null;
  log(page, 'Opening the page');
  const opened = await openPage(page.url, {
    signal, log: (l) => log(page, l),
    onLogin: (on) => { page.status = on ? 'login' : 'opening'; changed(page); },
  });
  // Closing the tab also stops a playback that is waiting inside the page.
  const close = () => opened.page.close().catch(() => {});
  signal.addEventListener('abort', close, { once: true });
  try {
    if (page.videos.length === 0) {
      page.title = sanitizeName(opened.title) || 'Video';
      page.videos = opened.videos.map((v, index) => ({
        index, title: videoTitle({ pageTitle: page.title, heading: v.heading, index, count: opened.videos.length }),
        status: 'waiting', progress: 0, eta: null, error: null, file: null, saved: false, warnings: [],
      }));
    } else if (page.videos.length !== opened.videos.length) {
      throw new Error(`the page now shows ${opened.videos.length} videos instead of ${page.videos.length}; remove it and add it again`);
    }
    page.status = 'capturing';
    changed(page);
    for (const video of page.videos) {
      if (video.status !== 'waiting') continue;
      signal.throwIfAborted();
      try {
        await captureVideo(page, video, opened, signal);
        queueTranscription(page, video);
      } catch (err) {
        if (signal.aborted) throw err;
        video.status = 'failed';
        video.error = err.message;
        changed(page);
      }
    }
  } finally {
    signal.removeEventListener('abort', close);
    await close();
  }
}

async function captureVideo(page, video, opened, signal) {
  video.status = 'capturing';
  changed(page);
  const { handle } = opened.videos[video.index];
  const length = await videoDuration(handle);
  const dir = path.join(WORK, page.id);
  fs.mkdirSync(dir, { recursive: true });
  const wav = path.join(dir, `${video.index}.wav`);
  const rec = new Recording(wav);
  try {
    const before = await rec.started();
    const t0 = Date.now();
    let lead = 0;
    const { stalledSec } = await playThrough(opened.page, handle, {
      speed: page.speed, length, signal,
      onStart: () => { lead = before + (Date.now() - t0) / 1000; },
      onProgress: (p, eta) => { video.progress = p; video.eta = Math.max(0, Math.round(eta)); changed(page); },
      isDead: () => rec.died,
    });
    await rec.stop();
    if (await isSilent(wav)) throw new Error('the recording is silent: the video has no sound, or it is protected (DRM)');
    video.warnings = stalledSec > 10 ? [`playback paused for ${Math.round(stalledSec)} s to load, so later times are shifted`] : [];
    const mp3 = audioPath(page, video);
    await toSpeechMp3(wav, `${mp3}.part.mp3`, { speed: page.speed, lead });
    signal.throwIfAborted();
    fs.renameSync(`${mp3}.part.mp3`, mp3);
  } finally {
    await rec.stop();
    fs.rmSync(wav, { force: true });
    if (signal.aborted) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------- transcribe ---

function queueTranscription(page, video) {
  video.status = 'queued';
  video.progress = 0;
  video.eta = null;
  transcribeQueue.push([page.id, video]);
  changed(page);
  transcribeLoop();
}

async function transcribeLoop() {
  if (transcribing) return;
  transcribing = true;
  while (transcribeQueue.length) {
    const [id, video] = transcribeQueue.shift();
    const page = pages.get(id);
    if (!page) continue;
    const { signal } = control.get(id);
    try {
      await transcribeVideo(page, video, signal);
    } catch (err) {
      video.status = 'failed';
      video.error = err.message;
    }
    changed(page);
  }
  transcribing = false;
}

async function transcribeVideo(page, video, signal) {
  video.status = 'transcribing';
  changed(page);
  const server = await findServer();
  if (!server) throw new Error('the speech server is not running. Start it with ./start, then press Retry');
  const mp3 = audioPath(page, video);
  const { text, warnings } = await transcribe(mp3, {
    server, language: page.language, workDir: path.dirname(mp3), signal,
    log: (l) => log(page, l),
    onProgress: (p) => { video.progress = p; changed(page); },
  });
  signal.throwIfAborted();
  const dir = path.join(OUT, page.title);
  fs.mkdirSync(dir, { recursive: true });
  const file = freePath(dir, video.title);
  fs.writeFileSync(`${file}.part`, text);
  fs.renameSync(`${file}.part`, file);
  fs.rmSync(mp3, { force: true });
  video.warnings = [...video.warnings, ...warnings];
  video.file = path.relative(OUT, file);
  video.status = 'done';
  video.progress = 100;
  await saveCopies(page);
}

// Copy finished transcripts to the picked folder. A problem here never loses the transcript.
async function saveCopies(page) {
  if (!page.folder) return;
  page.saveError = null;
  for (const video of page.videos) {
    if (video.status !== 'done' || video.saved) continue;
    try {
      await saveInFolder(page.folder, video.file);
      video.saved = true;
    } catch (err) { page.saveError = err.message; }
  }
  changed(page);
}

// Try saving again, in another folder if one is given.
export async function saveAgain(id, folder) {
  const page = pages.get(id);
  if (!page) return false;
  if (folder) { page.folder = folder; page.folderPath = pickedPath(folder); }
  await saveCopies(page);
  return true;
}

export function transcriptFile(id, index) {
  const file = pages.get(id)?.videos[index]?.file;
  return file ? path.join(OUT, file) : null;
}

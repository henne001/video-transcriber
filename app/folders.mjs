// Asks folder-helper.sh, which runs on the user's computer, to open the folder dialog or to copy a
// transcript to a chosen folder. Requests and answers are small files in a shared folder.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const BOX = process.env.FOLDERS_PATH || '/folders';
const NOT_RUNNING = 'The folder helper is not running. Run ./start again.';
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

export function helperRunning() {
  try { return Date.now() - fs.statSync(path.join(BOX, 'helper-alive')).mtimeMs < 10000; } catch { return false; }
}

// Lets the helper stop when the app is gone.
export function keepAlive() {
  const file = path.join(BOX, 'app-alive');
  const touch = () => { try { fs.writeFileSync(file, ''); } catch { /* shown as "not running" */ } };
  touch();
  setInterval(touch, 60000).unref();
}

function ask(...lines) {
  if (!helperRunning()) throw new Error(NOT_RUNNING);
  if (lines.some((l) => /[\r\n]/.test(l))) throw new Error('unexpected name');
  const id = randomUUID();
  const file = path.join(BOX, 'requests', id);
  fs.writeFileSync(`${file}.part`, `${lines.join('\n')}\n`);
  fs.renameSync(`${file}.part`, file);
  return id;
}

// null while there is no answer yet.
function answerTo(id) {
  const file = path.join(BOX, 'answers', id);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { if (!helperRunning()) throw new Error(NOT_RUNNING); return null; }
  fs.rmSync(file, { force: true });
  const [status, value] = text.split('\n');
  if (status === 'error') throw new Error(value);
  return { status, value };
}

// The dialog can stay open for long, so opening it and getting the answer are two steps.
const picks = new Map(); // id -> path of the chosen folder
export function openDialog() { return ask('pick', '', ''); }
export function dialogResult(id) {
  const a = answerTo(id);
  if (!a) return { waiting: true };
  if (a.status !== 'ok') return { cancelled: true };
  picks.set(id, a.value);
  return { id, path: a.value };
}
export function pickedPath(id) { return picks.get(id) ?? null; }

export async function saveInFolder(id, file) {
  const request = ask('save', id, file);
  for (let i = 0; i < 300; i++) {
    await wait(100);
    if (answerTo(request)) return;
  }
  throw new Error('The folder helper does not answer.');
}

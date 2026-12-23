// Record the virtual speaker with ffmpeg, and prepare the recording for transcription.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';

const run = promisify(execFile);
const MONITOR = 'capture.monitor';
// Below this mean volume a recording holds no speech at all.
const SILENCE_DB = -60;

export class Recording {
  constructor(file) {
    this.file = file;
    this.stopping = false;
    this.exited = false;
    this.stderr = '';
    // Lossless while recording; toSpeechMp3 makes the small file.
    this.child = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
      // Small blocks, written at once, so we can see exactly when recording has begun.
      '-f', 'pulse', '-fragment_size', '9600', '-i', MONITOR,
      '-ac', '1', '-ar', '24000', '-flush_packets', '1', '-f', 'wav', file],
    { stdio: ['pipe', 'ignore', 'pipe'] });
    this.child.stdin.on('error', () => {});
    this.child.stderr.on('data', (d) => { if (this.stderr.length < 2000) this.stderr += d; });
    this.done = new Promise((resolve) => {
      const end = () => { this.exited = true; resolve(); };
      this.child.on('error', end);
      this.child.on('exit', end);
    });
  }

  get died() { return this.exited && !this.stopping; }

  // Resolves when ffmpeg is really writing sound, with the seconds recorded so far.
  async started() {
    for (let i = 0; i < 100 && !this.exited; i++) {
      const size = fs.existsSync(this.file) ? fs.statSync(this.file).size : 0;
      if (size > 1000) return size / 48000; // 24 kHz, 2 bytes per sample
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`the recorder did not start: ${this.stderr.trim() || 'no message'}`);
  }

  async stop() {
    this.stopping = true;
    if (this.exited) return;
    this.child.stdin.write('q');
    const t = setTimeout(() => this.child.kill('SIGKILL'), 10000);
    await this.done;
    clearTimeout(t);
  }
}

export async function duration(file) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  return Number(stdout) || 0;
}

export async function isSilent(file) {
  const { stderr } = await run('ffmpeg', ['-nostdin', '-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'],
    { maxBuffer: 1 << 24 });
  const m = /mean_volume:\s*(-?[\d.]+|-inf) dB/.exec(stderr);
  return !m || m[1] === '-inf' || Number(m[1]) < SILENCE_DB;
}

// Slow the recording back to normal speed, so timestamps match the original video,
// and drop the silent lead before playback started. Mono 16 kHz mp3, enough for speech.
export async function toSpeechMp3(wav, mp3, { speed, lead }) {
  const args = ['-nostdin', '-loglevel', 'error', '-y', '-ss', Math.max(0, lead).toFixed(3), '-i', wav];
  if (speed !== 1) args.push('-af', atempo(1 / speed));
  await run('ffmpeg', [...args, '-ac', '1', '-ar', '16000', '-b:a', '48k', mp3], { maxBuffer: 1 << 24 });
}

// ffmpeg's atempo sounds best between 0.5 and 2, so chain steps outside that range.
export function atempo(factor) {
  const steps = [];
  while (factor < 0.5) { steps.push('atempo=0.5'); factor /= 0.5; }
  steps.push(`atempo=${Number(factor.toFixed(6))}`);
  return steps.join(',');
}

export async function silences(file) {
  const { stderr } = await run('ffmpeg', ['-nostdin', '-hide_banner', '-i', file,
    '-af', 'silencedetect=noise=-35dB:d=0.6', '-f', 'null', '-'], { maxBuffer: 1 << 26 });
  return [...stderr.matchAll(/silence_start: ([\d.]+)/g)].map((m) => Number(m[1]));
}

export async function cut(file, out, start, span) {
  await run('ffmpeg', ['-nostdin', '-loglevel', 'error', '-y', '-ss', String(start), '-t', String(span),
    '-i', file, '-ac', '1', '-ar', '16000', '-b:a', '48k', out]);
}

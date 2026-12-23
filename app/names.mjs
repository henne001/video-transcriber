// File and folder names for the transcripts.
import fs from 'node:fs';
import path from 'node:path';

export const SUFFIX = ' - transcript.txt';

export function sanitizeName(name, max = 100) {
  return String(name ?? '')
    .replace(/^[\p{Extended_Pictographic}\uFE0F\u200D\s]+/u, '') // some sites put an emoji before titles
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+/, '')
    .slice(0, max)
    .replace(/[.\s]+$/, '');
}

// "[NN - ]<page title>[ - <heading above the video>]". The number is the position on the page,
// and is only added when the page has several videos.
export function videoTitle({ pageTitle, heading, index, count }) {
  const parts = [sanitizeName(pageTitle) || 'Video'];
  const h = sanitizeName(heading);
  if (h && !parts.includes(h)) parts.push(h);
  const name = parts.join(' - ');
  if (count <= 1) return name;
  const width = Math.max(2, String(count).length);
  return `${String(index + 1).padStart(width, '0')} - ${name}`;
}

// A free path: "name - transcript.txt", then "name (2) - transcript.txt", ...
export function freePath(dir, name, suffix = SUFFIX) {
  for (let n = 1; ; n++) {
    const file = path.join(dir, `${name}${n > 1 ? ` (${n})` : ''}${suffix}`);
    if (!fs.existsSync(file)) return file;
  }
}

import RFB from './novnc/core/rfb.js';

const $ = (id) => document.getElementById(id);
const pages = new Map();

// ------------------------------------------------------------------- the list ---

// Everything shown comes from web pages, so it is only ever set as text.
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
}

const time = (s) => (s >= 60 ? `${Math.round(s / 60)} min left` : `${s} s left`);
const PAGE_STATE = { queued: 'Waiting for its turn', opening: 'Looking for videos', login: 'Waiting for you to log in' };
function videoState(v) {
  switch (v.status) {
    case 'waiting': return 'Waiting';
    case 'capturing': return `Recording ${v.progress}%${v.eta != null ? `, ${time(v.eta)}` : ''}`;
    case 'queued': return 'Waiting for transcription';
    case 'transcribing': return 'Transcribing';
    case 'done': return 'Done';
    default: return 'Failed';
  }
}

function videoRow(page, v) {
  const name = v.status === 'done'
    ? el('a', { href: `/api/pages/${page.id}/transcript/${v.index}`, target: '_blank', textContent: v.title }) : v.title;
  return el('li', { className: v.status },
    el('span', { className: 'name' }, name),
    el('span', { className: 'state', textContent: videoState(v) }),
    ['capturing', 'transcribing'].includes(v.status)
      ? el('progress', { max: 100, ...(v.status === 'transcribing' && !v.progress ? {} : { value: v.progress }) }) : null,
    v.error ? el('span', { className: 'note', textContent: v.error }) : null,
    ...v.warnings.map((w) => el('span', { className: 'note', textContent: `Note: ${w}` })));
}

function render(page) {
  const busy = ['queued', 'opening', 'login', 'capturing'].includes(page.status);
  const failed = page.status === 'failed' || page.videos.some((v) => v.status === 'failed');
  const finished = page.videos.length > 0 && page.videos.every((v) => v.status === 'done');
  const old = $(`p-${page.id}`);
  const article = el('article', { id: `p-${page.id}` },
    el('div', { className: 'bar' },
      el('h3', { textContent: page.title || page.url }),
      el('span', { className: 'grow' }),
      failed && !busy ? el('button', { textContent: 'Retry', onclick: () => call('POST', `/api/pages/${page.id}/retry`) }) : null,
      el('button', { textContent: finished ? 'Clear' : 'Remove', onclick: () => call('DELETE', `/api/pages/${page.id}`) })),
    page.title ? el('p', { className: 'url', textContent: page.url }) : null,
    PAGE_STATE[page.status] ? el('p', { textContent: PAGE_STATE[page.status] }) : null,
    page.error ? el('p', { className: 'error', textContent: page.error }) : null,
    savedLine(page),
    page.videos.length ? el('ul', {}, ...page.videos.map((v) => videoRow(page, v))) : null,
    page.log.length ? el('details', { open: !!old?.querySelector('details')?.open },
      el('summary', { textContent: 'Details' }), el('pre', { textContent: page.log.join('\n') })) : null);
  if (old) old.replaceWith(article); else $('pages').prepend(article);
}

function refresh() {
  $('empty').hidden = pages.size > 0;
  const login = [...pages.values()].some((p) => p.status === 'login');
  if (login && $('loginHint').hidden) showScreen(true);
  $('loginHint').hidden = !login;
}

const events = new EventSource('/api/events');
events.onmessage = ({ data: raw }) => {
  const { type, data } = JSON.parse(raw);
  if (type === 'all') {
    pages.clear();
    $('pages').replaceChildren();
    for (const p of data) { pages.set(p.id, p); render(p); }
  } else if (type === 'page') { pages.set(data.id, data); render(data); } else {
    pages.delete(data.id);
    $(`p-${data.id}`)?.remove();
  }
  refresh();
};

async function call(method, url, body) {
  const r = await fetch(url, { method, body: body && JSON.stringify(body) });
  const answer = await r.json().catch(() => ({}));
  if (!r.ok && answer.error) throw new Error(answer.error);
  return answer;
}

// ------------------------------------------------------------- folders on this computer ---

// Opens the folder dialog of the system. Gives { id, path }, or null when cancelled.
async function pickFolder(button) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Choose in the dialog…';
  try {
    const { id } = await call('POST', '/api/folder');
    for (;;) {
      await new Promise((r) => { setTimeout(r, 400); });
      const answer = await call('GET', `/api/folder/${id}`);
      if (answer.cancelled) return null;
      if (answer.path) return answer;
    }
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

async function saveAgain(page, folder) {
  try { await call('POST', `/api/pages/${page.id}/save`, { folder }); } catch (err) { alert(err.message); }
}

function savedLine(page) {
  const done = page.videos.filter((v) => v.status === 'done');
  if (!done.length) return null;
  const copy = `transcripts/${page.title}`;
  if (page.saveError) {
    return el('div', { className: 'save' },
      el('p', { className: 'error', textContent: `Not saved in the chosen folder. ${page.saveError} There is a copy in ${copy}.` }),
      el('button', { textContent: 'Try again', onclick: () => saveAgain(page) }),
      el('button', {
        textContent: 'Choose another folder',
        onclick: async (e) => {
          try { const f = await pickFolder(e.target); if (f) saveAgain(page, f.id); } catch (err) { alert(err.message); }
        },
      }));
  }
  const saved = page.folderPath && done.every((v) => v.saved);
  return el('p', { className: 'url', textContent: `Saved in ${saved ? `${page.folderPath}, with a copy in ${copy}` : copy}` });
}

// ------------------------------------------------------------------- the form ---

const KEEP = ['speed', 'language'];
for (const k of KEEP) if (localStorage[k]) $(k).value = localStorage[k];

// One row per page: its address and the folder for its transcripts (null = the default folder).
function addRow(url = '', folder = null) {
  const row = el('div', { className: 'row' });
  const input = el('input', { value: url, placeholder: 'https://…', autocomplete: 'off', ariaLabel: 'Address of a page with videos' });
  const button = el('button', { type: 'button', className: 'folder' });
  const setFolder = (dir) => {
    row.folder = dir;
    button.textContent = dir ? `Folder: ${dir.path.split('/').pop() || '/'}` : 'Choose folder';
    button.title = dir ? dir.path : 'Without a choice, transcripts go to the transcripts folder of video-transcriber';
  };
  setFolder(folder);
  button.onclick = async () => {
    $('error').textContent = '';
    try { const dir = await pickFolder(button); if (dir) setFolder(dir); } catch (err) { $('error').textContent = err.message; }
  };
  // Pasting a list gives every address its own row.
  input.onpaste = (e) => {
    const urls = e.clipboardData.getData('text').split(/\s+/).filter(Boolean);
    if (urls.length < 2) return;
    e.preventDefault();
    if (input.value.trim()) urls.unshift(input.value.trim());
    input.value = urls.shift();
    for (const u of urls) addRow(u, row.folder);
  };
  row.address = input;
  row.append(input, button, el('button', {
    type: 'button', textContent: 'Remove', ariaLabel: 'Remove this row',
    onclick: () => { row.remove(); if (!$('rows').children.length) addRow(); },
  }));
  $('rows').append(row);
  return row;
}
addRow();
$('addRow').onclick = () => {
  const last = $('rows').lastElementChild;
  addRow('', last.folder).address.focus();
};

$('form').onsubmit = async (e) => {
  e.preventDefault();
  for (const k of KEEP) localStorage[k] = $(k).value;
  $('error').textContent = '';
  try {
    await call('POST', '/api/pages', {
      items: [...$('rows').children].map((r) => ({ url: r.address.value, folder: r.folder?.id })),
      speed: $('speed').value, language: $('language').value,
    });
    $('rows').replaceChildren();
    addRow();
  } catch (err) { $('error').textContent = err.message; }
};

async function checkSpeech() {
  const s = await fetch('/api/status').then((r) => r.json()).catch(() => null);
  $('speech').className = s?.speech ? 'ok' : 'bad';
  $('speech').textContent = !s ? 'The app does not answer. Is it still running?'
    : s.speech ? `Speech server ready (${s.speech.kind}, ${s.speech.model.split('/').pop()})`
      : 'The speech server is not running yet. It can take a minute after the start.';
}
checkSpeech();
setInterval(checkSpeech, 10000);

// ------------------------------------------------- the browser in the container ---

let rfb = null;
function showScreen(open) {
  $('screen').classList.toggle('closed', !open);
  $('toggle').textContent = open ? 'Hide' : 'Show';
  $('toggle').setAttribute('aria-expanded', open);
  $('paste').hidden = $('forget').hidden = !open;
  if (open && !rfb) {
    rfb = new RFB($('view'), `ws://${location.host}/screen`);
    rfb.scaleViewport = true;
    rfb.addEventListener('disconnect', () => { rfb = null; $('view').replaceChildren(); if (!$('screen').classList.contains('closed')) setTimeout(() => showScreen(true), 2000); });
  } else if (!open) rfb?.disconnect();
}
$('toggle').onclick = () => showScreen($('screen').classList.contains('closed'));

$('paste').onclick = () => { $('pasteText').value = ''; $('pasteDialog').returnValue = ''; $('pasteDialog').showModal(); };
$('pasteCancel').onclick = () => $('pasteDialog').close('cancel');
$('pasteDialog').onclose = () => {
  if ($('pasteDialog').returnValue === 'ok' && rfb) {
    // X key codes: Latin-1 characters are themselves, everything else is 0x01000000 + code point.
    for (const ch of $('pasteText').value) {
      const c = ch.codePointAt(0);
      rfb.sendKey(c < 0x100 ? c : 0x01000000 + c, null);
    }
    rfb.focus();
  }
  $('pasteText').value = '';
};
$('forget').onclick = async () => {
  if (!confirm('Remove all logins and cookies from this browser?')) return;
  try { await call('POST', '/api/browser/reset'); } catch (err) { alert(err.message); }
};

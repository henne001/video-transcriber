// Runs the real folder-helper.sh with a stand-in for the system dialog.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('the folder helper opens the dialog and only saves transcripts in picked folders', async (t) => {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lt-')));
  const at = (...p) => path.join(top, ...p);
  for (const d of ['bin', '.folders/requests', '.folders/answers', 'transcripts/My page', "my 'own' $HOME é"]) fs.mkdirSync(at(d), { recursive: true });
  const chosen = at("my 'own' $HOME é");
  fs.copyFileSync(fileURLToPath(new URL('../folder-helper.sh', import.meta.url)), at('folder-helper.sh'));
  // The stand-in answers with the content of the file "choice"; "slow" keeps the dialog open.
  for (const n of ['kdialog', 'uname']) {
    fs.writeFileSync(at('bin', n), n === 'uname' ? '#!/bin/sh\necho Linux\n'
      : `#!/bin/sh\nwhile [ -e '${at('slow')}' ]; do sleep 0.1; done\ncat '${at('choice')}'\n`, { mode: 0o755 });
  }
  const helper = spawn('bash', [at('folder-helper.sh'), at('transcripts')], {
    env: { ...process.env, PATH: `${at('bin')}:${process.env.PATH}`, XDG_CURRENT_DESKTOP: 'KDE' }, stdio: 'inherit',
  });
  t.after(() => { helper.kill(); fs.rmSync(top, { recursive: true, force: true }); });
  process.env.FOLDERS_PATH = at('.folders');
  const f = await import('../app/folders.mjs');
  const until = async (fn) => {
    for (let i = 0; i < 100; i++) { const v = fn(); if (v) return v; await new Promise((r) => { setTimeout(r, 50); }); }
    throw new Error('took too long');
  };
  const result = (id) => until(() => { const a = f.dialogResult(id); return a.waiting ? null : a; });
  await until(f.helperRunning);

  fs.writeFileSync(at('choice'), `${chosen}\n`);
  const picked = await result(f.openDialog());
  assert.equal(picked.path, chosen);
  assert.equal(f.pickedPath(picked.id), chosen);

  const file = 'My page/a - transcript.txt';
  fs.writeFileSync(at('transcripts', file), 'one');
  await f.saveInFolder(picked.id, file);
  await f.saveInFolder(picked.id, file); // the same again: nothing new
  assert.deepEqual(fs.readdirSync(chosen), ['a - transcript.txt']);
  fs.writeFileSync(at('transcripts', file), 'two');
  await f.saveInFolder(picked.id, file);
  assert.equal(fs.readFileSync(path.join(chosen, 'a - transcript.txt'), 'utf8'), 'one');
  assert.equal(fs.readFileSync(path.join(chosen, 'a (2) - transcript.txt'), 'utf8'), 'two');

  // What a misbehaving app could try.
  fs.writeFileSync(at('secret - transcript.txt'), 'secret');
  fs.writeFileSync(at('transcripts', 'other.txt'), 'x');
  fs.symlinkSync(at('secret - transcript.txt'), at('transcripts', 'link - transcript.txt'));
  fs.symlinkSync(top, at('transcripts', 'up'));
  for (const bad of ['../secret - transcript.txt', 'link - transcript.txt', 'up/secret - transcript.txt', 'other.txt', 'none - transcript.txt']) {
    await assert.rejects(f.saveInFolder(picked.id, bad), /not found/, bad);
  }
  for (const id of ['../../transcripts/other.txt', '00000000-0000-0000-0000-000000000000', '']) {
    await assert.rejects(f.saveInFolder(id, file), /Choose it again/, id);
  }
  assert.equal(fs.readdirSync(chosen).length, 2);

  fs.writeFileSync(at('choice'), '');
  assert.deepEqual(await result(f.openDialog()), { cancelled: true });
  fs.writeFileSync(at('slow'), '');
  const first = f.openDialog();
  await until(() => !fs.existsSync(at('.folders/requests', first))); // its dialog is open now
  await assert.rejects(result(f.openDialog()), /already open/);
  await f.saveInFolder(picked.id, file); // saving goes on while a dialog is open
  fs.rmSync(at('slow'));
  assert.deepEqual(await result(first), { cancelled: true });

  fs.rmSync(chosen, { recursive: true });
  await assert.rejects(f.saveInFolder(picked.id, file), /does not exist any more/);
  helper.kill();
});

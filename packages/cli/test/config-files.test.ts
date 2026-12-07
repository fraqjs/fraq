import { type ConfigWorkspace, ControlError, MAX_CONFIG_BYTES } from '@fraqjs/cli-protocol';

import { ConfigEditor } from '../src/config/editor';

import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

const originalCwd = process.cwd();
const header = 'configVersion: 1\nfraqVersion: 1.0.0\n';
const isCode = (expected: string) => (e: unknown) => e instanceof ControlError && e.code === expected;

function fixture(t: TestContext, main: string, filename = 'fraq.yml') {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'fraq-config-files-')));
  mkdirSync(path.join(root, 'project'));
  mkdirSync(path.join(root, 'project-other'));
  process.chdir(path.join(root, 'project'));
  writeFileSync(filename, main);
  t.after(() => {
    process.chdir(originalCwd);
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function change(ws: ConfigWorkspace, name: string, content: string) {
  const file = ws.files.find((f) => f.name === name);
  assert.ok(file, `Missing ${name}`);
  return { id: file.id, content };
}

test('single-file save preserves raw text/format, validates references, and rejects stale revisions', (t) => {
  const original = `# keep\n${header}milky:\n  url: http://localhost:3000\n  accessToken: \${{ text:token.txt }}\n`;
  fixture(t, original);
  writeFileSync('token.txt', 'SECRET');
  const editor = new ConfigEditor();
  const doc = editor.read();
  assert.equal(doc.content, original);
  assert.equal(doc.content.includes('SECRET'), false);

  const next = original.replace('3000', '4000');
  const saved = editor.save(next, doc.revision);
  assert.equal(readFileSync('fraq.yml', 'utf8'), next);
  assert.throws(() => editor.save(original, doc.revision), isCode('conflict'));

  for (const invalid of [
    '[broken YAML',
    next.replace('configVersion: 1', 'configVersion: 99'),
    next.replace('token.txt', 'missing.txt'),
    next.replace('token.txt', 'fraq.yml').replace('text:', 'tree:'),
  ]) {
    assert.throws(() => editor.save(invalid, saved.revision), isCode('invalid'));
    assert.equal(readFileSync('fraq.yml', 'utf8'), next);
  }
  writeFileSync('fraq.yml', `${next}\n# external`);
  assert.throws(() => editor.save(original, saved.revision), isCode('conflict'));

  // JSON format enforcement
  const jsonContent = '{"configVersion":1,"fraqVersion":"1.0.0","milky":{"url":"http://localhost:3000"}}';
  fixture(t, jsonContent, 'fraq.json');
  const jsonEditor = new ConfigEditor();
  assert.throws(() => jsonEditor.save(original, jsonEditor.read().revision));
  assert.equal(jsonEditor.save(`${jsonContent}\n`, jsonEditor.read().revision).format, 'json');
});

test('enforces workspace boundary, deduplicates symlinks, hides outside secrets, and blocks binary/oversize files', (t) => {
  fixture(
    t,
    `${header}milky: \${{ tree:sub/milky.yml }}\nplugins:\n  ex:\n    s: \${{ text:../project-other/private.txt }}\n    a: \${{ text:alias.txt }}\n    bin: \${{ text:bin }}\n    bad: \${{ text:enc }}\n    big: \${{ text:large }}\n`,
  );
  mkdirSync('sub');
  writeFileSync('sub/milky.yml', 'url: http://localhost:3000\naccessToken: ${{ text:../token.txt }}\n');
  writeFileSync('token.txt', '\ufeffLOCAL\r\n');
  writeFileSync('../project-other/private.txt', 'OUTSIDE_SECRET');
  writeFileSync('unreferenced.txt', 'IGNORED');
  writeFileSync('bin', Buffer.from([0, 1, 2]));
  writeFileSync('enc', Buffer.from([0xff]));
  writeFileSync('large', Buffer.alloc(MAX_CONFIG_BYTES + 1, 65));
  symlinkSync('token.txt', 'alias.txt');

  const editor = new ConfigEditor();
  const ws = editor.list();
  assert.deepEqual(
    ws.files.map((f) => f.name),
    ['fraq.yml', 'sub/milky.yml', 'token.txt', '../project-other/private.txt', 'bin', 'enc', 'large'],
  );
  assert.equal(JSON.stringify(ws).includes('OUTSIDE_SECRET'), false);
  const token = ws.files.find((f) => f.name === 'token.txt');
  assert.ok(token?.editable && token.format === 'text' && token.content === '\ufeffLOCAL\r\n');

  for (const roName of ['../project-other/private.txt', 'bin', 'enc', 'large']) {
    const entry = ws.files.find((f) => f.name === roName);
    assert.ok(entry && !entry.editable && !('content' in entry));
    assert.throws(
      () => editor.saveFiles({ revision: ws.revision, files: [{ id: entry.id, content: 'x' }] }),
      isCode('invalid'),
    );
  }
  assert.equal(readFileSync('../project-other/private.txt', 'utf8'), 'OUTSIDE_SECRET');

  // Outside YAML parse error must not leak excerpts
  fixture(t, `${header}milky: \${{ tree:../project-other/private.yml }}\n`);
  writeFileSync('../project-other/private.yml', '{ PRIVATE_SECRET: [');
  const secEditor = new ConfigEditor();
  const secWs = secEditor.list();
  assert.equal(JSON.stringify(secWs).includes('PRIVATE_SECRET'), false);
  assert.throws(
    () =>
      secEditor.saveFiles({
        revision: secWs.revision,
        files: [change(secWs, 'fraq.yml', `# c\n${header}milky: \${{ tree:../project-other/private.yml }}\n`)],
      }),
    (e: unknown) => e instanceof ControlError && e.code === 'invalid' && !e.message.includes('PRIVATE_SECRET'),
  );
});

test('validates multi-file drafts atomically, preserves mode, rolls back rename failure, and rejects combined oversize/binary', (t) => {
  const main = `${header}milky: \${{ tree:milky.yml }}\n`;
  const ref = '# orig\nurl: http://localhost:3000\n';
  fixture(t, main);
  writeFileSync('milky.yml', ref);
  chmodSync('milky.yml', 0o660);
  const editor = new ConfigEditor();
  const ws = editor.list();
  const nextMain = `${header}milky:\n  url: \${{ tree:milky.yml }}\n`;
  const nextRef = '# kept\n"http://localhost:4000"\n';
  const pair = [change(ws, 'fraq.yml', nextMain), change(ws, 'milky.yml', nextRef)];

  for (const single of pair) {
    assert.throws(() => editor.saveFiles({ revision: ws.revision, files: [single] }), isCode('invalid'));
  }
  const saved = editor.saveFiles({ revision: ws.revision, files: pair });
  assert.equal(saved.error, undefined);
  assert.equal(readFileSync('fraq.yml', 'utf8'), nextMain);
  assert.equal(statSync('milky.yml').mode & 0o777, 0o660);
  assert.deepEqual(readdirSync('.').sort(), ['fraq.yml', 'milky.yml']);

  // Atomic rollback on rename failure
  let renames = 0;
  const failing = new ConfigEditor((from, to) => {
    if (++renames === 2) throw new Error('rename fail');
    renameSync(from, to);
  });
  const ws2 = failing.list();
  assert.throws(
    () =>
      failing.saveFiles({
        revision: ws2.revision,
        files: [change(ws2, 'fraq.yml', `# x\n${nextMain}`), change(ws2, 'milky.yml', nextRef.replace('4000', '5000'))],
      }),
    isCode('internal'),
  );
  assert.equal(readFileSync('fraq.yml', 'utf8'), nextMain);
  assert.equal(readFileSync('milky.yml', 'utf8'), nextRef);

  // Reject binary replacement and combined oversize drafts
  const refs = Array.from({ length: 4 }, (_, i) => `    f${i}: \${{ text:f${i}.txt }}\n`).join('');
  fixture(t, `${header}milky:\n  url: http://localhost:3000\nplugins:\n  ex:\n${refs}`);
  for (let i = 0; i < 4; i++) writeFileSync(`f${i}.txt`, 'orig');
  const bulkEditor = new ConfigEditor();
  const bulkWs = bulkEditor.list();
  assert.throws(
    () => bulkEditor.saveFiles({ revision: bulkWs.revision, files: [change(bulkWs, 'f0.txt', '\0bin')] }),
    isCode('invalid'),
  );
  assert.throws(
    () =>
      bulkEditor.saveFiles({
        revision: bulkWs.revision,
        files: Array.from({ length: 4 }, (_, i) => change(bulkWs, `f${i}.txt`, 'a'.repeat(MAX_CONFIG_BYTES))),
      }),
    isCode('invalid'),
  );
  assert.equal(readFileSync('f0.txt', 'utf8'), 'orig');
});

test('detects dependency/symlink conflicts, keeps broken refs repairable, and resolves real root through main symlink', (t) => {
  // Dependency edit & symlink retarget conflict
  fixture(t, `${header}milky:\n  url: http://localhost:3000\n  accessToken: \${{ text:alias.txt }}\n`);
  writeFileSync('token.txt', 'first');
  writeFileSync('../project-other/token.txt', 'outside');
  symlinkSync('token.txt', 'alias.txt');
  const editor = new ConfigEditor();
  const ws = editor.list();
  const editMain = [change(ws, 'fraq.yml', `${header}milky:\n  url: http://localhost:4000\n`)];
  writeFileSync('token.txt', 'external');
  assert.throws(() => editor.saveFiles({ revision: ws.revision, files: editMain }), isCode('conflict'));
  const beforeSwap = editor.list();
  unlinkSync('alias.txt');
  symlinkSync('../project-other/token.txt', 'alias.txt');
  assert.throws(() => editor.saveFiles({ revision: beforeSwap.revision, files: editMain }), isCode('conflict'));
  const outside = editor.list().files.find((f) => f.name.startsWith('../'));
  assert.ok(outside && !outside.editable && !('content' in outside));

  // Broken & missing refs stay visible and repairable
  fixture(
    t,
    `${header}milky: \${{ tree:broken.yml }}\nplugins:\n  ex:\n    t: \${{ text:missing.txt }} \${{ text:valid.txt }}\n`,
  );
  writeFileSync('broken.yml', '[invalid YAML');
  writeFileSync('valid.txt', 'ok');
  const brokenEditor = new ConfigEditor();
  const brokenWs = brokenEditor.list();
  assert.ok(brokenWs.error);
  assert.deepEqual(
    brokenWs.files.map((f) => [f.name, f.editable]),
    [
      ['fraq.yml', true],
      ['broken.yml', true],
      ['missing.txt', false],
      ['valid.txt', true],
    ],
  );
  const fixed = brokenEditor.saveFiles({
    revision: brokenWs.revision,
    files: [
      change(brokenWs, 'fraq.yml', `${header}milky: \${{ tree:broken.yml }}\n`),
      change(brokenWs, 'broken.yml', 'url: http://localhost:3000\n'),
    ],
  });
  assert.equal(fixed.error, undefined);

  // Real main config directory boundary via symlink
  const root = fixture(t, `${header}milky:\n  url: http://localhost:3000\n`);
  mkdirSync('../launcher');
  const actual = path.join(root, 'project', 'fraq.yml');
  writeFileSync(
    actual,
    `${header}milky:\n  url: http://localhost:3000\n  accessToken: \${{ text:${path.join(root, 'project', 'token.txt')} }}\n`,
  );
  writeFileSync('token.txt', 'local');
  symlinkSync('../project/fraq.yml', '../launcher/fraq.yml');
  process.chdir('../launcher');
  const linkedEditor = new ConfigEditor();
  const linkedWs = linkedEditor.list();
  assert.equal(linkedWs.root, path.join(root, 'project'));
  linkedEditor.saveFiles({ revision: linkedWs.revision, files: [change(linkedWs, 'token.txt', 'updated')] });
  assert.equal(realpathSync('fraq.yml'), actual);
  assert.equal(readFileSync('../project/token.txt', 'utf8'), 'updated');
});

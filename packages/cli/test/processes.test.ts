import { LogRegistry } from '../src/app/logs';
import { ProcessRegistry, spawnAppProcess } from '../src/app/processes';

import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

async function tempAppDir(t: TestContext, prefix: string) {
  const prev = process.cwd();
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  await mkdir(path.join(root, 'app'), { recursive: true });
  process.chdir(root);
  t.after(async () => {
    process.chdir(prev);
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

test('installs via spaced PM path preserving args and returns generated app exit code', async (t) => {
  const root = await tempAppDir(t, 'fraq proc ');
  const isWin = process.platform === 'win32';
  const bin = path.join(root, 'bin with spaces');
  const cmd = path.join(bin, `npm${isWin ? '.cmd' : ''}`);
  const argsFile = path.join(root, 'args.json');
  const recorder = path.join(root, 'rec.cjs');
  await mkdir(bin, { recursive: true });
  await writeFile(
    recorder,
    `require('node:fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));`,
  );
  await writeFile(
    cmd,
    isWin
      ? `@echo off\r\n"${process.execPath}" "${recorder}" %*\r\n`
      : `#!/bin/sh\n'${process.execPath}' '${recorder}' "$@"\n`,
  );
  if (!isWin) await chmod(cmd, 0o755);

  const reg = new ProcessRegistry();
  assert.equal(await reg.install({ name: 'npm', installed: true, commandPath: cmd, allCommandPaths: [cmd] }), 0);
  assert.deepEqual(JSON.parse(await readFile(argsFile, 'utf8')), ['install', '--legacy-peer-deps']);

  await writeFile(path.join(root, 'app/index.js'), 'process.exitCode = 7;\n');
  assert.equal(await reg.run(), 7);
});

test('enforces versioned readiness, filters invalid IPC, tees logs, and handles early exit or startup timeout', async (t) => {
  const root = await tempAppDir(t, 'fraq-ipc-');
  const script = path.join(root, 'child.cjs');
  await writeFile(
    script,
    `
    console.log('app output');
    process.send(null);
    process.send('noise');
    process.send({ type: 'fraq:ready', version: 0 });
    process.send({ type: 'fraq:control:response', version: 1, id: 'r' });
    process.send({ type: 'fraq:control:request', version: 0, id: 'old', method: 'hello' });
    process.send({ type: 'fraq:control:request', version: 1, id: 42, method: 'hello' });
    process.send({ type: 'fraq:control:request', version: 1, id: 'ok', method: 'hello' });
    process.on('message', (m) => {
      if (m.type !== 'fraq:control:response') return;
      console.log('v' + m.result.version);
      process.stderr.write('unterminated err');
      process.send({ type: 'fraq:ready', version: 1 }, () => process.exit(9));
    });
  `,
  );

  const logs = new LogRegistry();
  const ids: string[] = [];
  let ready = false;
  let readyAtBarrier: boolean | undefined;
  const child = spawnAppProcess(script, 5_000, {
    logs,
    async onRequest(req) {
      await Promise.resolve();
      readyAtBarrier = ready;
      ids.push(req.id);
      return { type: 'fraq:control:response', version: 1, id: req.id, result: { version: 1 } };
    },
  });
  await child.ready.then(() => (ready = true));
  assert.equal(readyAtBarrier, false);
  assert.equal(await child.exit, 9);
  assert.deepEqual(ids, ['ok']);
  assert.deepEqual(
    logs
      .read()
      .entries.filter((e) => e.stream === 'stdout')
      .map((e) => e.text),
    ['app output', 'v1'],
  );
  assert.equal(logs.read().entries.find((e) => e.stream === 'stderr')?.text, 'unterminated err');

  await writeFile(script, 'process.exit(3);');
  const exited = spawnAppProcess(script);
  await assert.rejects(exited.ready, /before becoming ready/);
  assert.equal(await exited.exit, 3);

  await writeFile(script, 'setInterval(() => {}, 1000);');
  const hung = spawnAppProcess(script, 100);
  try {
    await assert.rejects(hung.ready, /within 100ms/);
  } finally {
    hung.kill('SIGKILL');
    await hung.exit;
  }
});

test('terminates install and app together, escalates to SIGKILL, and rejects launches during shutdown', async () => {
  const makeChild = () => {
    let finish!: (code: number) => void;
    const signals: NodeJS.Signals[] = [];
    return {
      exit: new Promise<number>((r) => (finish = r)),
      ready: Promise.resolve(),
      signals,
      kill(signal: NodeJS.Signals) {
        signals.push(signal);
        if (signal === 'SIGKILL') finish(137);
        return true;
      },
    };
  };
  const app = makeChild();
  const install = makeChild();
  let unexpected = 0;
  const reg = new ProcessRegistry(
    { spawn: () => app, install: () => install },
    undefined,
    undefined,
    () => void unexpected++,
  );

  await reg.launch('/test/index.mjs');
  const installing = reg.install({ name: 'npm', installed: true, commandPath: '/test/npm', allCommandPaths: [] });
  reg.shutdown('SIGTERM');
  const closing = reg.close();
  await assert.rejects(reg.launch('/test/other.mjs'), /stopping/);
  reg.shutdown('SIGKILL');
  reg.shutdown('SIGKILL');
  await closing;

  assert.equal(await installing, 137);
  assert.deepEqual(app.signals, ['SIGTERM', 'SIGKILL']);
  assert.deepEqual(install.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(unexpected, 0);
  assert.equal(reg.running, false);
});

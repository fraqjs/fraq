import { detectPackageManager, type PackageManagerName } from '../src/package-manager';

import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

async function writeShim(dir: string, name: PackageManagerName, behavior: 'fail' | 'hang' | string) {
  await mkdir(dir, { recursive: true });
  const isWin = process.platform === 'win32';
  const cmd = path.join(dir, `${name}${isWin ? '.cmd' : ''}`);
  const body = isWin
    ? behavior === 'fail'
      ? '@echo off\r\nexit /b 1\r\n'
      : behavior === 'hang'
        ? '@echo off\r\n"%SystemRoot%\\System32\\ping.exe" 127.0.0.1 -n 30 >nul\r\n'
        : `@echo off\r\necho ${behavior}\r\n`
    : behavior === 'fail'
      ? '#!/bin/sh\nexit 1\n'
      : behavior === 'hang'
        ? '#!/bin/sh\n/bin/sleep 30\n'
        : `#!/bin/sh\nprintf '${behavior}\\n'\n`;
  await writeFile(cmd, body);
  if (!isWin) await chmod(cmd, 0o755);
  return cmd;
}

async function withPath<T>(dirs: string[], fn: () => Promise<T>) {
  const prevPath = process.env.PATH;
  const prevExt = process.env.PATHEXT;
  process.env.PATH = dirs.join(path.delimiter);
  if (process.platform === 'win32') process.env.PATHEXT = '.CMD';
  try {
    return await fn();
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevExt === undefined) delete process.env.PATHEXT;
    else process.env.PATHEXT = prevExt;
  }
}

test('detects PMs with spaces in PATH, skips broken shims, and times out hung shims', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fraq pm '));
  t.after(() => rm(root, { recursive: true, force: true }));

  const spaced = await writeShim(path.join(root, 'bin with spaces'), 'npm', '10.9.2');
  const npmRes = await withPath([path.dirname(spaced)], () => detectPackageManager('npm'));
  assert.deepEqual([npmRes.installed, npmRes.commandPath, npmRes.version], [true, spaced, '10.9.2']);

  const broken = await writeShim(path.join(root, 'broken'), 'pnpm', 'fail');
  const goodPnpm = await writeShim(path.join(root, 'good-pnpm'), 'pnpm', '9.15.0');
  const pnpmRes = await withPath([path.dirname(broken), path.dirname(goodPnpm)], () => detectPackageManager('pnpm'));
  assert.equal(pnpmRes.commandPath, goodPnpm);
  assert.deepEqual(pnpmRes.allCommandPaths, [broken, goodPnpm]);

  const hung = await writeShim(path.join(root, 'hung'), 'yarn', 'hang');
  const goodYarn = await writeShim(path.join(root, 'good-yarn'), 'yarn', '1.22.22');
  const yarnRes = await withPath([path.dirname(hung), path.dirname(goodYarn)], () => detectPackageManager('yarn'));
  assert.deepEqual([yarnRes.installed, yarnRes.commandPath, yarnRes.version], [true, goodYarn, '1.22.22']);
});

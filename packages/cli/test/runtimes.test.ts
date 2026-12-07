import { AppLifecycle } from '../src/app';
import { spawnAppProcess } from '../src/app/processes';
import { RuntimeRegistry } from '../src/app/runtimes';
import type { Config } from '../src/config';
import { loadConfig } from '../src/config';
import { getConfigPaths } from '../src/config/shared';

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

const pm = { name: 'npm' as const, commandPath: '/test/npm', installed: true, allCommandPaths: ['/test/npm'] };
const makeConfig = (url = 'http://localhost:3000'): Config => ({
  configVersion: 1,
  fraqVersion: '1.0.0',
  milky: { url, connectEvent: true },
  logging: { minLevel: 'info' },
  versions: {},
});

function workspace(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'fraq-runtimes-')));
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  return root;
}

test('caches isolated runtime deps, rebases local file: deps, cleans up failed installs, and removes session on close', async (t) => {
  const root = workspace(t);
  writeFileSync('fraq.yml', 'configVersion: 1');
  mkdirSync('plugin');
  writeFileSync('plugin/package.json', JSON.stringify({ name: 'fraq-plugin-local', main: 'index.mjs' }));

  const dirs: string[] = [];
  let manifest: { dependencies: Record<string, string> } | undefined;
  let exitCode = 0;
  const reg = new RuntimeRegistry(path.join(root, 'app'), async (_pm, dir = '') => {
    dirs.push(dir);
    manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    writeFileSync(path.join(dir, 'marker'), 'ok');
    return exitCode;
  });

  const cfg: Config = {
    ...makeConfig(),
    plugins: { local: {} },
    workspacePlugins: { local: './plugin' },
    additionalDependencies: { extra: 'file:../extra' },
  };
  const first = await reg.prepare(cfg, pm, { refresh: false });
  const second = await reg.prepare({ ...cfg, milky: { url: 'http://localhost:4000', connectEvent: true } }, pm, {
    refresh: false,
  });
  assert.equal(first.directory, second.directory);
  assert.notEqual(first.entryPoint, second.entryPoint);
  assert.equal(dirs.length, 1);
  assert.equal(
    path.resolve(first.directory, (manifest?.dependencies['fraq-plugin-local'] ?? '').slice(5)),
    path.join(root, 'plugin'),
  );
  assert.equal(manifest?.dependencies.extra, `file:${path.join(root, 'extra')}`);
  if (process.platform !== 'win32') assert.equal(statSync(first.entryPoint).mode & 0o777, 0o600);

  exitCode = 1;
  await assert.rejects(reg.prepare({ ...cfg, fraqVersion: '2.0.0' }, pm, { refresh: false }), /install failed/);
  assert.equal(existsSync(dirs[1] ?? ''), false);
  assert.equal(existsSync(path.join(first.directory, 'marker')), true);

  reg.close();
  assert.equal(existsSync(first.directory), false);
  assert.equal(existsSync(path.join(root, 'app/last-success.json')), false);
});

test('watch reload falls back to resolved runtime in-session but a fresh session does not recover', async (t) => {
  const root = workspace(t);
  const appPath = path.join(root, 'app');
  const reg = new RuntimeRegistry(appPath, async (_pm, dir = '') => {
    for (const [name, src] of [
      [
        '@fraqjs/fraq',
        'export const filter={};export const Context={fromUrl(u){let id;return{logger:{info(){},error(){}},async start(){if(u.includes("4000"))throw new Error("bad");id=setInterval(()=>{},1000);},async stop(){clearInterval(id);}};}};',
      ],
      ['@fraqjs/color-log', 'export const createColoredLogHandler = () => {};'],
    ] as const) {
      const p = path.join(dir, 'node_modules', name);
      mkdirSync(p, { recursive: true });
      writeFileSync(path.join(p, 'package.json'), JSON.stringify({ type: 'module', main: './index.js' }));
      writeFileSync(path.join(p, 'index.js'), src);
    }
    return 0;
  });
  writeFileSync(
    'fraq.yml',
    'configVersion: 1\nfraqVersion: 1.0.0\nmilky:\n  url: http://localhost:3000\n  accessToken: ${{ text:token.txt }}\n',
  );
  writeFileSync('token.txt', 'original-token\n');

  const launched: string[] = [];
  const makeLifecycle = () =>
    AppLifecycle.create({
      initialFiles: getConfigPaths(),
      prepare: async (files) => ({
        config: await loadConfig({
          resolveAllReferences: true,
          throwOnValidationError: true,
          onFileAccess: (f) => files.add(f),
        }),
        packageManager: pm,
      }),
      dependencies: {
        createRuntimes: () => reg,
        createSources: () => ({ update() {}, async close() {} }),
        spawn(entry) {
          launched.push(entry ?? '');
          return spawnAppProcess(entry);
        },
      },
    });

  const first = makeLifecycle();
  t.after(() => first.shutdown('SIGKILL'));
  await first.start();
  const saved = launched[0];
  assert.ok(saved && readFileSync(saved, 'utf8').includes('original-token'));

  writeFileSync('fraq.yml', JSON.stringify(makeConfig('http://localhost:4000')));
  await first.reconcile();
  assert.equal(launched.length, 3);
  assert.equal(launched[2], saved);
  await first.shutdown();
  assert.equal(existsSync(saved), false);

  writeFileSync('fraq.yml', '[bad YAML');
  rmSync('token.txt');
  const second = makeLifecycle();
  t.after(() => second.shutdown('SIGKILL'));
  await second.start();
  assert.equal(await second.waitForExit(), 1);
  assert.equal(launched.length, 3);
  await second.shutdown();
});

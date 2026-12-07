import pkg from '../package.json';
import { syncVersions } from '../src/app/configuration';
import { generateAppPackageJson } from '../src/app/package-json';
import { loadProjectConfig } from '../src/config';
import {
  applyVersionUpdates,
  checkOutdatedVersions,
  checkVersionsCompleteness,
  completeAndSyncVersions,
} from '../src/versions';

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const originalCwd = process.cwd();
const originalFetch = globalThis.fetch;
const testRoot = mkdtempSync(path.join(realpathSync(tmpdir()), 'fraq-cli-versions-'));

after(() => {
  process.chdir(originalCwd);
  globalThis.fetch = originalFetch;
  rmSync(testRoot, { recursive: true, force: true });
});

test('checks outdated versions and collects registry errors while skipping cli-integration', async () => {
  process.chdir(testRoot);
  const urls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    const map: Record<string, string> = {
      'https://registry.npmjs.org/@fraqjs/fraq/latest': '2.0.0',
      'https://registry.npmjs.org/fraq-plugin-current/latest': '1.0.0',
      'https://registry.npmjs.org/fraq-plugin-old/latest': '1.2.0',
    };
    return url in map ? Response.json({ version: map[url] }) : new Response(null, { status: 503 });
  };

  const res = await checkOutdatedVersions('1.0.0', {
    current: '1.0.0',
    old: '1.0.0',
    broken: '1.0.0',
    'fraqjs/cli-integration': pkg.version,
  });
  assert.deepEqual(res.outdated, [
    { type: 'fraq', name: 'Fraq', current: '1.0.0', latest: '2.0.0' },
    { type: 'plugin', name: 'old', current: '1.0.0', latest: '1.2.0' },
  ]);
  assert.deepEqual(
    res.errors.map((e) => e.name),
    ['broken'],
  );
  assert.equal(
    urls.some((u) => u.includes('cli-integration')),
    false,
  );
});

test('binds cli-integration to CLI version without registry fetch and allows workspace override', async () => {
  const plugin = 'fraqjs/cli-integration';
  const cfg = {
    configVersion: 1,
    fraqVersion: '0.14.0',
    milky: { url: 'http://localhost:3000' },
    forks: { mgmt: { plugins: { [plugin]: {} } } },
  };
  globalThis.fetch = async () => assert.fail('Must not query registry');

  assert.deepEqual(checkVersionsCompleteness(cfg, {}), { status: 'ok' });
  assert.deepEqual(await completeAndSyncVersions(cfg, { [plugin]: '0.0.1' }), { [plugin]: pkg.version });

  const dir = mkdtempSync(path.join(testRoot, 'bind-'));
  process.chdir(dir);
  const original = JSON.stringify(cfg);
  writeFileSync('fraq.json', original);
  writeFileSync('versions.yml', `${plugin}: 0.0.1\n`);

  const loaded = await loadProjectConfig({ resolveAllReferences: true });
  assert.equal(loaded.versions[plugin], pkg.version);
  assert.equal(generateAppPackageJson(loaded).dependencies['@fraqjs/plugin-cli-integration'], pkg.version);
  assert.equal(readFileSync('versions.yml', 'utf8'), `${plugin}: 0.0.1\n`);

  assert.equal(await syncVersions({ silent: true }), true);
  assert.equal(readFileSync('versions.yml', 'utf8'), `${plugin}: ${pkg.version}\n`);
  assert.equal(await syncVersions({ silent: true }), false);
  assert.equal(readFileSync('fraq.json', 'utf8'), original);

  const wsCfg = { ...cfg, workspacePlugins: { [plugin]: '../cli-integration' } };
  assert.deepEqual(await completeAndSyncVersions(wsCfg, { [plugin]: '0.0.1' }), {});
  writeFileSync('fraq.json', JSON.stringify(wsCfg));
  const local = await loadProjectConfig({ resolveAllReferences: true });
  assert.equal(
    generateAppPackageJson(local).dependencies['@fraqjs/plugin-cli-integration'],
    'file:../../cli-integration',
  );
});

test('updates YAML version scalars in place preserving comments and refuses referenced versions node', () => {
  const dir = mkdtempSync(path.join(testRoot, 'upd-'));
  process.chdir(dir);
  writeFileSync(
    'fraq.yml',
    '# head\nconfigVersion: 1\nfraqVersion: "0.14.0" # pin\nmilky:\n  url: http://localhost:3000\nversions:\n  local: \'1.0.0\' # a\n  shared: 1.0.0 # b\n',
  );
  writeFileSync('versions.yml', '# lock\nlocked: 1.0.0 # l\nshared: "1.0.0" # s\n');

  const changed = applyVersionUpdates({
    fraqVersion: '0.15.0',
    pluginVersions: { local: '1.1.0', locked: '2.0.0', shared: '1.2.0' },
  });
  assert.deepEqual(changed, [path.join(dir, 'fraq.yml'), path.join(dir, 'versions.yml')]);
  assert.equal(
    readFileSync('fraq.yml', 'utf8'),
    '# head\nconfigVersion: 1\nfraqVersion: "0.15.0" # pin\nmilky:\n  url: http://localhost:3000\nversions:\n  local: \'1.1.0\' # a\n  shared: 1.2.0 # b\n',
  );
  assert.equal(readFileSync('versions.yml', 'utf8'), '# lock\nlocked: 2.0.0 # l\nshared: "1.2.0" # s\n');

  const refCfg =
    'configVersion: 1\nfraqVersion: 0.14.0\nmilky:\n  url: http://localhost:3000\nversions: ${{ tree:v.yml }}\n';
  writeFileSync('fraq.yml', refCfg);
  assert.throws(() => applyVersionUpdates({ pluginVersions: { ex: '2.0.0' } }), /declared through a reference/);
  assert.equal(readFileSync('fraq.yml', 'utf8'), refCfg);
});

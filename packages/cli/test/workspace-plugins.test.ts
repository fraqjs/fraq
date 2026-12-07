import { generateAppPackageJson } from '../src/app/package-json';
import type { Config } from '../src/config';
import { ConfigV1 } from '../src/config/v1';
import { getPluginDependencyDiagnostic, normalizePluginName } from '../src/dependency';
import { checkVersionsCompleteness, completeAndSyncVersions } from '../src/versions';
import { getWorkspacePluginEntryPoint } from '../src/workspace-plugins';
import { runGeneratedApp } from './generated-app';

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const originalCwd = process.cwd();
const testRoot = mkdtempSync(path.join(tmpdir(), 'fraq-cli-workspace-plugins-'));

after(() => {
  process.chdir(originalCwd);
  rmSync(testRoot, { recursive: true, force: true });
});

const makeConfig = (options: Partial<Config> = {}): Config => ({
  configVersion: 1,
  fraqVersion: '1.0.0',
  milky: { url: 'http://localhost:3000', connectEvent: true },
  logging: { minLevel: 'info' },
  versions: {},
  ...options,
});

function writePkg(root: string, dir: string, pkg: Record<string, unknown>) {
  const full = path.join(root, dir);
  mkdirSync(full, { recursive: true });
  writeFileSync(path.join(full, 'package.json'), JSON.stringify(pkg));
  return full;
}

test('trims workspace paths, installs via file:, and excludes workspace plugins from version lock', async () => {
  const parsed = ConfigV1.safeParse({
    configVersion: 1,
    fraqVersion: '1.0.0',
    milky: { url: 'http://localhost:3000' },
    workspacePlugins: { local: ' ../plugin-local ' },
  });
  assert.ok(parsed.success && parsed.data.workspacePlugins?.local === '../plugin-local');

  const dir = mkdtempSync(path.join(testRoot, 'install-'));
  writeFileSync(path.join(dir, 'fraq.yml'), '{}\n');
  process.chdir(dir);

  const cfg = makeConfig({
    plugins: { local: {}, remote: {} },
    versions: { local: '9.9.9', remote: '1.2.3' },
    workspacePlugins: { local: 'plugins/local' },
  });
  const deps = generateAppPackageJson(cfg).dependencies;
  assert.equal(deps[normalizePluginName('local')], 'file:../plugins/local');
  assert.equal(deps[normalizePluginName('remote')], '1.2.3');
  assert.deepEqual(checkVersionsCompleteness(cfg, {}), { status: 'missing', missingPlugins: ['remote'] });
  assert.deepEqual(await completeAndSyncVersions(cfg, { local: '9.9.9', remote: '1.2.3' }), { remote: '1.2.3' });
});

test('reads workspace peer metadata, rejects name mismatches, and resolves publishConfig entry for watch', async (t) => {
  const dir = mkdtempSync(path.join(testRoot, 'meta-'));
  writeFileSync(path.join(dir, 'fraq.yml'), '{}\n');
  process.chdir(dir);

  writePkg(dir, 'plugins/consumer', {
    name: normalizePluginName('consumer'),
    peerDependencies: { [normalizePluginName('provider')]: 'workspace:^' },
  });
  const provPkg = normalizePluginName('provider');
  mkdirSync(path.join(dir, 'cache/package-json'), { recursive: true });
  writeFileSync(
    path.join(dir, `cache/package-json/${provPkg}@1.0.0.json`),
    JSON.stringify({ name: provPkg, version: '1.0.0' }),
  );

  const accessed = new Set<string>();
  const diag = await getPluginDependencyDiagnostic(
    makeConfig({
      plugins: { consumer: {}, provider: {} },
      versions: { provider: '1.0.0' },
      workspacePlugins: { consumer: 'plugins/consumer' },
    }),
    { onFileAccess: (f) => accessed.add(f) },
  );
  assert.deepEqual(diag, { status: 'ok' });
  assert.deepEqual(accessed, new Set([path.resolve('plugins/consumer/package.json')]));

  // Mismatched package name
  writePkg(dir, 'plugins/bad', { name: 'unexpected-package-name' });
  await assert.rejects(
    getPluginDependencyDiagnostic(makeConfig({ plugins: { bad: {} }, workspacePlugins: { bad: 'plugins/bad' } })),
    /Workspace plugin "bad" must use package name "fraq-plugin-bad"/,
  );

  // Published entry resolution & generated app import
  const localDir = writePkg(dir, 'plugins/local', {
    name: normalizePluginName('local'),
    main: 'src/index.ts',
    publishConfig: { main: 'dist/index.mjs' },
  });
  mkdirSync(path.join(localDir, 'dist'));
  mkdirSync(path.join(localDir, 'src'));
  writeFileSync(path.join(localDir, 'src/index.ts'), 'export default { name: "wrong" };');
  writeFileSync(path.join(localDir, 'dist/index.mjs'), 'export default { name: "published" };');
  const localCfg = makeConfig({ plugins: { local: {} }, workspacePlugins: { local: 'plugins/local' } });
  assert.equal(
    getWorkspacePluginEntryPoint(localCfg, 'local', normalizePluginName('local')),
    path.resolve('plugins/local/dist/index.mjs'),
  );
  const res = await runGeneratedApp(t, localCfg, {
    modules: { [normalizePluginName('local')]: path.resolve('plugins/local') },
  });
  assert.deepEqual(res.plugins, ['published']);
});

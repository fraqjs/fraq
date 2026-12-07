import type { Config } from '../src/config';
import { getPluginDependencyDiagnostic, normalizePluginName } from '../src/dependency';

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const originalCwd = process.cwd();
const testRoot = mkdtempSync(path.join(tmpdir(), 'fraq-cli-dependency-'));

after(() => {
  process.chdir(originalCwd);
  rmSync(testRoot, { recursive: true, force: true });
});

function cachePackage(
  name: string,
  version: string,
  peerDependencies?: Record<string, string>,
  peerDependenciesMeta?: Record<string, { optional?: boolean }>,
) {
  const pkg = normalizePluginName(name);
  const file = path.join(testRoot, 'cache', 'package-json', `${pkg}@${version}.json`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ name: pkg, version, peerDependencies, peerDependenciesMeta }));
}

function makeConfig(context: Pick<Config, 'plugins' | 'forks'>, versions: Record<string, string>): Config {
  return {
    configVersion: 1,
    fraqVersion: '0.1.0',
    milky: { url: 'http://localhost:3000', connectEvent: true },
    logging: { minLevel: 'info' },
    versions,
    ...context,
  };
}

async function inRoot<T>(run: () => Promise<T>): Promise<T> {
  process.chdir(testRoot);
  try {
    return await run();
  } finally {
    process.chdir(originalCwd);
  }
}

test('resolves same-context & parent peers, ignores optional/non-plugin peers, and reports missing peers & versions', async () => {
  const optPeer = normalizePluginName('optional-provider');
  cachePackage('provider', '2.0.0');
  cachePackage(
    'consumer',
    '1.0.0',
    { [normalizePluginName('provider')]: '^2.0.0', react: '^19.0.0', [optPeer]: '*' },
    { [optPeer]: { optional: true } },
  );
  cachePackage('scope/child-consumer', '1.0.0', { [normalizePluginName('provider')]: '*' });

  const ok = await inRoot(() =>
    getPluginDependencyDiagnostic(
      makeConfig(
        { plugins: { consumer: {}, provider: {} }, forks: { child: { plugins: { 'scope/child-consumer': {} } } } },
        { consumer: '1.0.0', provider: '2.0.0', 'scope/child-consumer': '1.0.0' },
      ),
    ),
  );
  assert.deepEqual(ok, { status: 'ok' });

  // Cross-branch / child-to-parent / missing peers
  cachePackage('root-consumer', '1.0.0', { [normalizePluginName('child-provider')]: '*' });
  cachePackage(
    'alpha-consumer',
    '1.0.0',
    {
      [normalizePluginName('root-provider')]: '*',
      [normalizePluginName('beta-provider')]: '*',
      [normalizePluginName('missing-alpha')]: '*',
      [optPeer]: '*',
    },
    { [optPeer]: { optional: true } },
  );
  cachePackage('root-provider', '1.0.0');
  cachePackage('child-provider', '1.0.0');
  cachePackage('nested-consumer', '1.0.0', { [normalizePluginName('child-provider')]: '*' });
  cachePackage('beta-provider', '1.0.0');

  const missing = await inRoot(() =>
    getPluginDependencyDiagnostic(
      makeConfig(
        {
          plugins: { 'root-consumer': {}, 'root-provider': {} },
          forks: {
            alpha: {
              plugins: { 'alpha-consumer': {}, 'child-provider': {} },
              forks: { nested: { plugins: { 'nested-consumer': {} } } },
            },
            beta: { plugins: { 'beta-provider': {} } },
          },
        },
        Object.fromEntries(
          [
            'root-consumer',
            'root-provider',
            'alpha-consumer',
            'child-provider',
            'nested-consumer',
            'beta-provider',
          ].map((k) => [k, '1.0.0']),
        ),
      ),
    ),
  );
  assert.equal(missing.status, 'missing');
  assert.equal(missing.message.length, 3);
  for (const parts of [
    ['root-consumer', 'root', 'child-provider'],
    ['alpha-consumer', 'alpha', 'beta-provider'],
    ['alpha-consumer', 'alpha', 'missing-alpha'],
  ]) {
    assert.ok(missing.message.some((m) => parts.every((p) => m.includes(p))));
  }
  assert.ok(missing.message.every((m) => !m.includes('optional-provider')));

  await assert.rejects(
    inRoot(() => getPluginDependencyDiagnostic(makeConfig({ plugins: { unversioned: {} } }, {}))),
    /Plugin "unversioned" in context "root" has no version declared/,
  );
});

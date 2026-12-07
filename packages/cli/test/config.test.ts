import * as YAML from 'yaml';

import { loadConfig } from '../src/config';
import { parseConfigReferences } from '../src/config/references';
import { ActivationConfigInputV1, ConfigV1 } from '../src/config/v1';

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const originalCwd = process.cwd();
const testRoot = mkdtempSync(path.join(tmpdir(), 'fraq-cli-config-'));
const parseResolved = (filePath: string) => parseConfigReferences(filePath, true);

after(() => {
  process.chdir(originalCwd);
  rmSync(testRoot, { recursive: true, force: true });
});

function withEnv<T>(entries: Record<string, string | undefined>, fn: () => T): T {
  const saved = Object.fromEntries(Object.keys(entries).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(entries)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('validates activation schema strictly and normalizes shorthands', () => {
  for (const invalid of [
    { defualt: 'mention' },
    { default: { type: 'mention', prefex: '/' } },
    { overrides: [{ match: { plugn: 'help' }, rule: 'mention' }] },
    { overrides: [{ match: { plugin: 'help' }, rule: 'mention', priority: 1 }] },
  ]) {
    assert.equal(ActivationConfigInputV1.safeParse(invalid).success, false);
  }
  assert.deepEqual(ActivationConfigInputV1.parse('mention'), { default: [{ type: 'mention' }] });
  assert.deepEqual(
    ActivationConfigInputV1.parse({
      default: { type: 'prefix', prefix: '/' },
      overrides: [
        { match: { plugin: 'help', tag: ['public', 'utility'] }, rule: ['direct', { type: 'mention', prefix: '/' }] },
      ],
    }),
    {
      default: [{ type: 'prefix', prefix: '/' }],
      overrides: [
        {
          match: { plugin: ['help'], tag: ['public', 'utility'] },
          rule: [{ type: 'direct' }, { type: 'mention', prefix: '/' }],
        },
      ],
    },
  );
});

test('resolves env/text/tree references without double-evaluation, tracks accessed files, and preserves types for schema validation', () => {
  const dir = mkdtempSync(path.join(testRoot, 'resolve-'));
  const parts = path.join(dir, 'parts');
  mkdirSync(parts);
  const absText = path.join(dir, 'abs secret.txt');
  writeFileSync(path.join(dir, 'secret.txt'), 'a\nb\n\n');
  writeFileSync(absText, 'abs\r\n');
  writeFileSync(path.join(dir, 'literal.txt'), '${{ env:DO_NOT_READ }}\n');
  writeFileSync(path.join(parts, 'note.txt'), 'nested\n');
  writeFileSync(
    path.join(parts, 'opts.json'),
    JSON.stringify({ ok: true, n: 2, empty: null, label: '${{ env:FRAQ_T_HOST }}' }),
  );
  writeFileSync(
    path.join(parts, 'plugins.yaml'),
    YAML.stringify({ p: { opts: '${{ tree:opts.json }}', note: '${{ text:note.txt }}' } }),
  );
  const configPath = path.join(dir, 'fraq.yml');
  writeFileSync(
    configPath,
    YAML.stringify({
      endpoint: 'https://${{ env:FRAQ_T_HOST }}/api',
      empty: '${{ env:FRAQ_T_EMPTY }}',
      secret: '${{ text:secret.txt }}',
      abs: `v=\${{ text:${absText} }}`,
      literal: '${{ text:literal.txt }}',
      escaped: '$${{ env:DO_NOT_READ }}',
      '${{ env:FRAQ_T_KEY }}': 'key unchanged',
      plugins: '${{ tree:parts/plugins.yaml }}',
    }),
  );

  const accessed = new Set<string>();
  const resolved = withEnv({ FRAQ_T_HOST: 'localhost:3000', FRAQ_T_EMPTY: '' }, () =>
    parseConfigReferences(configPath, true, (f) => accessed.add(f)),
  );
  assert.deepEqual(resolved, {
    endpoint: 'https://localhost:3000/api',
    empty: '',
    secret: 'a\nb\n',
    abs: 'v=abs',
    literal: '${{ env:DO_NOT_READ }}',
    escaped: '${{ env:DO_NOT_READ }}',
    '${{ env:FRAQ_T_KEY }}': 'key unchanged',
    plugins: { p: { opts: { ok: true, n: 2, empty: null, label: 'localhost:3000' }, note: 'nested' } },
  });
  assert.ok(
    accessed.has(configPath) &&
      accessed.has(path.join(parts, 'opts.json')) &&
      accessed.has(path.join(parts, 'note.txt')),
  );

  // Stringified env reference still fails numeric schema validation
  const schemaPath = path.join(dir, 'schema.yml');
  writeFileSync(
    schemaPath,
    YAML.stringify({
      configVersion: '${{ env:FRAQ_T_VER }}',
      fraqVersion: '0.14.0',
      milky: { url: 'http://localhost:3000' },
    }),
  );
  withEnv({ FRAQ_T_VER: '1' }, () => {
    const out = parseResolved(schemaPath) as { configVersion: unknown };
    assert.equal(out.configVersion, '1');
    assert.equal(ConfigV1.safeParse(out).success, false);
  });
});

test('reports source locations, chains, and attempted reads for invalid, missing, malformed, and circular references', () => {
  const dir = mkdtempSync(path.join(testRoot, 'err-'));
  const write = (name: string, content: string) => {
    const p = path.join(dir, name);
    writeFileSync(p, content);
    return p;
  };

  const missingEnv = write('env.yml', YAML.stringify({ nested: { value: '${{ env:FRAQ_T_MISSING }}' } }));
  assert.throws(
    () => parseResolved(missingEnv),
    (e: unknown) =>
      e instanceof Error &&
      /not defined/.test(e.message) &&
      e.message.includes(`Source: ${missingEnv} at $.nested.value`) &&
      e.message.includes(`Reference chain: ${missingEnv}`),
  );

  for (const [val, pattern] of [
    ['${{ secret:name }}', /Unknown reference type "secret"/],
    ['${{ env:BAD-NAME }}', /Invalid environment variable name/],
    ['${{ env }}', /expected a type followed by ':'/],
    ['${{ text: }}', /target cannot be empty/],
    ['${{ env:NAME', /Unclosed reference expression/],
    ['prefix-${{ tree:child.yml }}', /must occupy the entire configuration value/],
    ['${{ tree:missing.yml }}', /Failed to resolve structured file/],
    ['${{ text:missing.txt }}', /Failed to read text reference/],
    ['${{ tree:child.txt }}', /Unsupported structured file extension/],
  ] as const) {
    const p = write('case.yml', YAML.stringify({ value: val }));
    assert.throws(() => parseResolved(p), pattern);
  }

  // Attempted file tracking even on missing read
  const attempted = new Set<string>();
  const missText = write('miss.yml', 'value: ${{ text:nope.txt }}\n');
  assert.throws(() => parseConfigReferences(missText, true, (f) => attempted.add(f)), /Failed to read text reference/);
  assert.deepEqual(attempted, new Set([missText, path.join(dir, 'nope.txt')]));

  // Malformed JSON & circular tree & YAML alias cycle
  const badJson = write('bad.json', '{ invalid');
  const badRef = write('bad.yml', YAML.stringify({ value: '${{ tree:bad.json }}' }));
  assert.throws(
    () => parseResolved(badRef),
    (e: unknown) =>
      e instanceof Error &&
      /Failed to parse structured file/.test(e.message) &&
      e.message.includes(`${badRef} -> ${badJson}`),
  );

  const c1 = write('c1.yml', YAML.stringify({ nested: '${{ tree:c2.yml }}' }));
  const c2 = write('c2.yml', YAML.stringify({ root: '${{ tree:c1.yml }}' }));
  assert.throws(
    () => parseResolved(c1),
    (e: unknown) =>
      e instanceof Error && /Circular tree reference/.test(e.message) && e.message.includes(`${c1} -> ${c2} -> ${c1}`),
  );

  const alias = write('alias.yml', 'value: &v\n  self: *v\n');
  assert.throws(() => parseResolved(alias), /Circular YAML value detected at \$\.value\.self/);
});

test('resolves non-structural references only when resolveAllReferences is enabled', async () => {
  const dir = mkdtempSync(path.join(testRoot, 'mode-'));
  writeFileSync(path.join(dir, 'plugins.yml'), YAML.stringify({ ex: { endpoint: '${{ env:FRAQ_T_URL }}' } }));
  writeFileSync(
    path.join(dir, 'fraq.yml'),
    YAML.stringify({
      configVersion: 1,
      fraqVersion: '0.14.0',
      milky: { url: '${{ env:FRAQ_T_URL }}' },
      plugins: '${{ tree:plugins.yml }}',
      versions: { ex: '1.0.0' },
    }),
  );

  process.chdir(dir);
  try {
    const depConfig = await withEnv({ FRAQ_T_URL: undefined }, () => loadConfig());
    assert.deepEqual(depConfig.plugins, { ex: { endpoint: '${{ env:FRAQ_T_URL }}' } });
    assert.equal('milky' in depConfig, false);

    const runtimeConfig = await withEnv({ FRAQ_T_URL: 'http://localhost:3000' }, () =>
      loadConfig({ resolveAllReferences: true }),
    );
    assert.equal(runtimeConfig.milky.url, 'http://localhost:3000');
    assert.deepEqual(runtimeConfig.plugins, { ex: { endpoint: 'http://localhost:3000' } });
  } finally {
    process.chdir(originalCwd);
  }
});

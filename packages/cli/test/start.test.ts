import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cliPath = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const tsxPath = import.meta.resolve('tsx');

function runCli(root: string, args: string[]) {
  return new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', tsxPath, cliPath, ...args], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'pipe'],
      timeout: 10_000,
    });
    let stderr = '';
    child.stderr.on('data', (c) => (stderr += c.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

test('normal and initial watch startup propagate exit codes and never fall back to stale sessions', {
  timeout: 30_000,
}, async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'fraq-cli-start-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, src] of [
    [
      '@fraqjs/fraq',
      'export const filter={};export const Context={fromUrl(u){return{logger:{info(){},error(){}},async start(){if(u.includes("4000"))throw new Error("bad");setTimeout(()=>process.exit(7),50);},async stop(){}};}};',
    ],
    ['@fraqjs/color-log', 'export const createColoredLogHandler = () => {};'],
  ] as const) {
    const dir = path.join(root, 'app/node_modules', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module', main: './index.js' }));
    writeFileSync(path.join(dir, 'index.js'), src);
  }
  const cfg = {
    configVersion: 1,
    packageManager: 'npm',
    fraqVersion: '1.0.0',
    milky: { url: 'http://localhost:3000' },
  };
  const cfgPath = path.join(root, 'fraq.json');
  const savedPath = path.join(root, 'app/last-success.json');
  writeFileSync(cfgPath, JSON.stringify(cfg));

  const ok = await runCli(root, ['start', '--no-install', '--frozen-lockfile']);
  assert.equal(ok.code, 7, ok.stderr);
  assert.equal(existsSync(savedPath), false);

  const stale = JSON.stringify({ version: 1, directory: '.', entryPoint: 'old.mjs', fingerprint: '', sources: [] });
  writeFileSync(path.join(root, 'app/old.mjs'), readFileSync(path.join(root, 'app/index.js')));
  writeFileSync(savedPath, stale);

  writeFileSync(cfgPath, '{bad JSON');
  for (const args of [['start'], ['start', '--watch']]) {
    const r = await runCli(root, args);
    assert.equal(r.code, 1, r.stderr);
    assert.doesNotMatch(r.stderr, /Falling back|waiting for a configuration change/);
  }
  rmSync(cfgPath);
  assert.equal((await runCli(root, ['start'])).code, 1);

  writeFileSync(cfgPath, JSON.stringify({ ...cfg, milky: { url: 'http://localhost:4000' } }));
  const bad = await runCli(root, ['start', '--no-install', '--frozen-lockfile']);
  assert.equal(bad.code, 1, bad.stderr);
  assert.doesNotMatch(bad.stderr, /Falling back/);
  assert.equal(readFileSync(savedPath, 'utf8'), stale);
});

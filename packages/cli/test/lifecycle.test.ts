import { AppLifecycle, type AppLifecycleOptions } from '../src/app';
import type { RunningAppProcess } from '../src/app/processes';
import { dependencyFingerprint, type Runtime, type RuntimeOptions, type RuntimeStore } from '../src/app/runtimes';
import { buildStartScript } from '../src/app/start-script';
import type { Config } from '../src/config';

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

const pm = { name: 'pnpm' as const, installed: true, commandPath: '/test/pnpm', allCommandPaths: ['/test/pnpm'] };
const configPath = path.resolve('fraq.yml');
const entryPoint = path.resolve('plugin/dist/index.mjs');

const makeConfig = (url = 'http://localhost:3000'): Config => ({
  configVersion: 1,
  fraqVersion: '1.0.0',
  milky: { url, connectEvent: true },
  logging: { minLevel: 'info' },
  versions: {},
});

const makeRuntime = (cfg = makeConfig()): Runtime => ({
  directory: '/test/runtime',
  entryPoint: `/test/runtime/${new URL(cfg.milky.url).port}.mjs`,
  startScript: buildStartScript(cfg),
  fingerprint: dependencyFingerprint(cfg, pm),
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function harness(t: TestContext) {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const state = {
    config: makeConfig(),
    prepareError: undefined as Error | undefined,
    stageError: undefined as Error | undefined,
    reference: path.resolve('reference.yml'),
    staged: [] as RuntimeOptions[],
    watched: [] as Set<string>[],
    beforeStage: undefined as (() => Promise<void>) | undefined,
    ready: (() => Promise.resolve()) as () => Promise<void>,
    killExits: true,
    prepareCount: 0,
    closeCount: 0,
  };
  let notifyChange = (_files: ReadonlySet<string>) => {};
  const processes: Array<RunningAppProcess & { signals: NodeJS.Signals[]; entry: string; finish(code: number): void }> =
    [];
  const store: RuntimeStore = {
    async prepare(cfg, _pm, options) {
      state.staged.push(options);
      await state.beforeStage?.();
      if (state.stageError) throw state.stageError;
      return makeRuntime(cfg);
    },
    close() {},
  };
  const opts: AppLifecycleOptions = {
    initialFiles: [configPath],
    async prepare(accessed) {
      state.prepareCount++;
      accessed.add(state.reference);
      if (state.prepareError) throw state.prepareError;
      return { config: state.config, packageManager: pm, restartFiles: [entryPoint] };
    },
    dependencies: {
      createSources(o) {
        notifyChange = o.onChange;
        return { update: (f) => void state.watched.push(new Set(f)), close: async () => void state.closeCount++ };
      },
      createRuntimes: () => store,
      spawn(entry = '') {
        const exit = deferred<number>();
        const stopped = deferred<void>();
        const proc = {
          exit: exit.promise,
          ready: Promise.race([state.ready(), stopped.promise]),
          entry,
          signals: [] as NodeJS.Signals[],
          finish: exit.resolve,
          kill(signal: NodeJS.Signals) {
            this.signals.push(signal);
            if (state.killExits || signal === 'SIGKILL') {
              stopped.reject(new Error('Process stopped before readiness'));
              exit.resolve(signal === 'SIGKILL' ? 137 : 0);
            }
            return true;
          },
        };
        processes.push(proc);
        return proc;
      },
    },
  };
  const lifecycle = AppLifecycle.create(opts);
  t.after(() => lifecycle.shutdown('SIGKILL'));
  return { state, processes, lifecycle, notify: (files: string[]) => notifyChange(new Set(files)) };
}

test('keeps current process on validation/install failure, rolls back candidate once to latest good runtime, and does not roll back post-ready exits', async (t) => {
  const { state, processes, lifecycle } = harness(t);
  await lifecycle.start();

  // Validation & install failure keep current process and watch failed refs
  state.prepareError = new Error('invalid ref');
  state.reference = path.resolve('missing.yml');
  await lifecycle.reconcile();
  assert.deepEqual(processes[0]?.signals, []);
  assert.ok(state.watched.at(-1)?.has(state.reference));
  assert.equal(lifecycle.status().fallback, true);
  assert.equal(lifecycle.status().error, 'invalid ref');

  state.prepareError = undefined;
  state.config = makeConfig('http://localhost:4000');
  state.stageError = new Error('install failed');
  await lifecycle.reconcile();
  assert.deepEqual(processes[0]?.signals, []);

  // Successful reload updates latest good runtime
  state.stageError = undefined;
  await lifecycle.reconcile();
  const latestGood = makeRuntime(state.config).entryPoint;
  assert.equal(processes.length, 2);
  assert.deepEqual(processes[0]?.signals, ['SIGTERM']);

  // Candidate readiness failure rolls back once to latestGood
  state.config = makeConfig('http://localhost:5000');
  const candidateReady = deferred<void>();
  const candidateSpawned = deferred<void>();
  let failOnce = true;
  state.ready = () => {
    if (!failOnce) return Promise.resolve();
    failOnce = false;
    candidateSpawned.resolve();
    return candidateReady.promise;
  };
  const reload = lifecycle.reconcile();
  await candidateSpawned.promise;
  assert.equal(lifecycle.status().state, 'restarting');
  candidateReady.reject(new Error('candidate failed'));
  await reload;
  assert.equal(processes.length, 4);
  assert.equal(processes[3]?.entry, latestGood);
  assert.deepEqual(processes[2]?.signals, ['SIGTERM']);

  // Stops retrying if fallback itself fails, and post-ready crash does not roll back
  state.config = makeConfig('http://localhost:6000');
  state.ready = () => Promise.reject(new Error('all failed'));
  await lifecycle.reconcile();
  assert.equal(processes.length, 6);
  assert.equal(processes[5]?.entry, latestGood);

  const postReady = harness(t);
  await postReady.lifecycle.start();
  postReady.processes[0]?.finish(1);
  await new Promise<void>((r) => setImmediate(r));
  assert.equal(postReady.processes.length, 1);

  const immediateExit = harness(t);
  immediateExit.state.ready = () => {
    queueMicrotask(() => immediateExit.processes.at(-1)?.finish(0));
    return Promise.resolve();
  };
  await immediateExit.lifecycle.start();
  assert.equal(immediateExit.lifecycle.status().state, 'stopped');
});

test('first watch startup exits 1 on configuration, installation, or readiness failure and ignores queued repairs', async (t) => {
  for (const phase of ['configuration', 'installation', 'readiness'] as const) {
    const { state, processes, lifecycle, notify } = harness(t);
    const err = new Error('first failed');
    if (phase === 'configuration') state.prepareError = err;
    if (phase === 'installation') state.stageError = err;
    if (phase === 'readiness') state.ready = () => Promise.reject(err);
    await lifecycle.start();
    assert.equal(await lifecycle.waitForExit(), 1);
    assert.equal(processes.length, phase === 'readiness' ? 1 : 0);
    const prevPrepares = state.prepareCount;
    state.prepareError = state.stageError = undefined;
    state.ready = () => Promise.resolve();
    notify([configPath]);
    await lifecycle.reconcile();
    assert.equal(state.prepareCount, prevPrepares);
  }
});

test('coalesces restarts, serializes newer configs during staging, and refreshes workspace entries including during readiness', async (t) => {
  const { state, processes, lifecycle, notify } = harness(t);
  await lifecycle.start();
  assert.equal(lifecycle.status().generation, 1);

  // Coalesce explicit restarts + watcher notification
  lifecycle.restart();
  lifecycle.restart();
  state.config = makeConfig('http://localhost:4000');
  notify([configPath]);
  await lifecycle.reconcile();
  assert.equal(processes.length, 2);
  assert.equal(lifecycle.status().generation, 2);

  // Newer config during staging serializes to final config
  const staging = deferred<void>();
  const release = deferred<void>();
  state.beforeStage = () => {
    state.beforeStage = undefined;
    staging.resolve();
    return release.promise;
  };
  state.config = makeConfig('http://localhost:5000');
  const reload = lifecycle.reconcile();
  await staging.promise;
  state.config = makeConfig('http://localhost:6000');
  notify([configPath]);
  release.resolve();
  await reload;
  assert.equal(processes.at(-1)?.entry, makeRuntime(state.config).entryPoint);

  // Entry change during readiness triggers another refresh
  const spawned = deferred<void>();
  const ready = deferred<void>();
  state.ready = () => {
    state.ready = () => Promise.resolve();
    spawned.resolve();
    return ready.promise;
  };
  notify([entryPoint]);
  const refresh = lifecycle.reconcile();
  await spawned.promise;
  notify([entryPoint]);
  ready.resolve();
  await refresh;
  assert.equal(state.staged.at(-1)?.refresh, true);
});

test('handles shutdown races: SIGKILL escalation, no rollback on readiness shutdown, start race, install cancel, and teardown order', async (t) => {
  // SIGKILL escalation
  const esc = harness(t);
  esc.state.killExits = false;
  await esc.lifecycle.start();
  const graceful = esc.lifecycle.shutdown('SIGTERM');
  await Promise.all([graceful, esc.lifecycle.shutdown('SIGKILL')]);
  assert.deepEqual(esc.processes[0]?.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(esc.state.closeCount, 1);

  // Shutdown during readiness does not roll back
  const midReady = harness(t);
  const spawned = deferred<void>();
  midReady.state.ready = () => {
    spawned.resolve();
    return new Promise(() => {});
  };
  const startup = midReady.lifecycle.start();
  await spawned.promise;
  await Promise.all([startup, midReady.lifecycle.shutdown()]);
  assert.equal(midReady.processes.length, 1);

  // Shutdown racing initial start skips prepare
  const race = harness(t);
  await Promise.all([race.lifecycle.start(), race.lifecycle.shutdown()]);
  assert.equal(race.state.prepareCount, 0);
  assert.equal(race.processes.length, 0);

  // Control closes before process exit; runtimes close & signal listeners detach after exit
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  let request: NonNullable<Parameters<typeof import('../src/app/processes').spawnAppProcess>[2]>['onRequest'];
  let finish!: (code: number) => void;
  let exited = false;
  let runtimeClosed = false;
  const session = AppLifecycle.create({
    initialFiles: [configPath],
    prepare: async () => ({ config: makeConfig(), packageManager: pm }),
    dependencies: {
      createSources: () => ({ update() {}, async close() {} }),
      createRuntimes: () => ({
        prepare: async () => makeRuntime(),
        close: () => {
          assert.equal(exited, true);
          runtimeClosed = true;
        },
      }),
      spawn(_e, _t, o) {
        request = o?.onRequest;
        return {
          exit: new Promise<number>((r) => {
            finish = r;
          }),
          ready: Promise.resolve(),
          kill: () => true,
        };
      },
    },
  });
  const baseListeners = process.listenerCount('SIGTERM');
  await session.start();
  const stopping = session.shutdown();
  assert.equal(
    (await request?.({ type: 'fraq:control:request', version: 1, id: 's', method: 'status', input: undefined }))?.error
      ?.code,
    'unavailable',
  );
  assert.equal(runtimeClosed, false);
  exited = true;
  finish(0);
  await stopping;
  assert.equal(runtimeClosed, true);
  assert.equal(process.listenerCount('SIGTERM'), baseListeners);

  // Shutdown cancels in-flight install before spawn
  const root = mkdtempSync(path.join(tmpdir(), 'fraq-install-shutdown-'));
  const cwd = process.cwd();
  process.chdir(root);
  const installing = deferred<void>();
  const installExit = deferred<number>();
  const signals: NodeJS.Signals[] = [];
  let didSpawn = false;
  const installSession = AppLifecycle.create({
    initialFiles: [],
    prepare: async () => ({ config: makeConfig(), packageManager: pm }),
    dependencies: {
      createSources: () => ({ update() {}, async close() {} }),
      install() {
        installing.resolve();
        return {
          exit: installExit.promise,
          kill(s) {
            signals.push(s);
            installExit.resolve(143);
            return true;
          },
        };
      },
      spawn() {
        didSpawn = true;
        return { exit: Promise.resolve(0), ready: Promise.resolve(), kill: () => true };
      },
    },
  });
  try {
    const startP = installSession.start();
    await installing.promise;
    await Promise.all([startP, installSession.shutdown()]);
    assert.deepEqual(signals, ['SIGTERM']);
    assert.equal(didSpawn, false);
    assert.deepEqual(readdirSync(path.join(root, 'app/runtimes')), []);
  } finally {
    await installSession.shutdown('SIGKILL');
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
});

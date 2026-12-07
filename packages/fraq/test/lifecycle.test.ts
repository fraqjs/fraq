import { createMockContext, type MockService } from '@fraqjs/plugin-mock';

import { type Context, type Disposable, definePlugin, type LogMessage, serviceToken } from '../src';

import assert from 'node:assert/strict';
import test from 'node:test';

function makeDisposable(key: string) {
  return class implements Disposable {
    static readonly token = serviceToken<Disposable>(key);
    constructor(
      private readonly name: string,
      private readonly calls: string[],
    ) {}
    dispose() {
      this.calls.push(this.name);
    }
  };
}

const ParentSvc = makeDisposable('fraqjs/test/lifecycle/Parent');
const ChildSvcA = makeDisposable('fraqjs/test/lifecycle/ChildA');
const ChildSvcB = makeDisposable('fraqjs/test/lifecycle/ChildB');
const ScopedSvc = makeDisposable('fraqjs/test/lifecycle/Scoped');

const flushTimers = () => new Promise<void>((r) => setTimeout(r, 0));

function createSlowStoppingClient(): { ctx: Context; stopStarted: Promise<void>; resolveStopped: () => void } {
  const ctx = createMockContext();
  let resolveStopStarted!: () => void;
  let resolveStopped!: () => void;
  const stopStarted = new Promise<void>((r) => {
    resolveStopStarted = r;
  });
  const stopped = new Promise<void>((r) => {
    resolveStopped = r;
  });
  (ctx.mock as unknown as { start: MockService['start'] }).start = async () => ({
    closed: stopped,
    async stop() {
      resolveStopStarted();
      await stopped;
    },
  });
  return { ctx, stopStarted, resolveStopped };
}

test('applies full tree before starting, disposes children/scoped/services in reverse, and ignores post-stop events', async () => {
  const calls: string[] = [];
  const parent = createMockContext();
  const child = parent.fork('child');

  let events = 0;
  const off = parent.on('message_receive', () => void events++);
  parent.provide(ParentSvc, new ParentSvc('parent', calls));
  child.provide(ChildSvcA, new ChildSvcA('childA', calls));
  child.provide(ChildSvcB, new ChildSvcB('childB', calls));
  parent.install(
    definePlugin({
      name: 'p',
      provides: [ScopedSvc],
      apply(ctx) {
        calls.push('p-apply');
        ctx.provide(ScopedSvc, (scope) => new ScopedSvc(`scoped:${scope.plugin}`, calls));
      },
      start: () => void calls.push('p-start'),
    }),
  );
  parent.install(definePlugin({ name: 'p-consumer', inject: { s: ScopedSvc }, apply: () => {} }));
  child.install(
    definePlugin({
      name: 'c',
      inject: { s: ScopedSvc },
      apply: () => void calls.push('c-apply'),
      start: () => void calls.push('c-start'),
    }),
  );

  await parent.start();
  await parent.mock.receiveFriend({ userId: 1 }, []);
  off();
  await parent.mock.receiveFriend({ userId: 1 }, []);
  parent.on('message_receive', () => void events++);
  await parent.stop();
  await parent.mock.receiveFriend({ userId: 1 }, []);

  assert.equal(events, 1);
  assert.deepEqual(calls, [
    'p-apply',
    'c-apply',
    'p-start',
    'c-start',
    'scoped:c',
    'childB',
    'childA',
    'scoped:p-consumer',
    'parent',
  ]);
});

test('timers stop across parent/child, reject while stopping/stopped, ignore queued callbacks, and log errors', async () => {
  const { ctx: parent, stopStarted, resolveStopped } = createSlowStoppingClient();
  const child = parent.fork('child');
  const logs: LogMessage[] = [];
  parent.logBus.on('log', (m) => logs.push(m));

  let queuedCalls = 0;
  let childCalls = 0;
  let stopPromise: Promise<void> | undefined;
  const boom = new Error('boom');

  await parent.start();
  parent.timeout(0, () => {
    throw boom;
  });
  await flushTimers();
  assert.ok(logs.some((m) => m.level === 'error' && m.error === boom));

  parent.timeout(0, () => {
    stopPromise = parent.stop();
  });
  parent.timeout(0, () => void queuedCalls++);
  child.interval(0, () => void childCalls++);

  await stopStarted;
  assert.throws(() => parent.timeout(0, () => {}), /while it is stopping/);
  assert.throws(() => parent.interval(0, () => {}), /while it is stopping/);
  await flushTimers();
  resolveStopped();
  await stopPromise;

  assert.equal(queuedCalls, 0);
  assert.equal(childCalls, 0);
  assert.throws(() => parent.timeout(0, () => {}), /after it has stopped/);
  assert.throws(() => parent.interval(0, () => {}), /after it has stopped/);
});

test('recovers parent context state when a child context fails to start', async () => {
  const parent = createMockContext();
  const child = parent.fork('child');
  let applyCalls = 0;
  let shouldThrow = true;

  child.install(
    definePlugin({
      name: 'flaky-child',
      apply() {
        applyCalls += 1;
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error('boom');
        }
      },
    }),
  );

  await assert.rejects(() => parent.start(), /boom/);
  await child.start();
  await parent.start();
  assert.equal(applyCalls, 2);
  assert.equal(parent.mock.startEventCalls, 1);
});

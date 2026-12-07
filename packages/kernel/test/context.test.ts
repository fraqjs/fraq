import {
  type ContextOf,
  createPluginFactory,
  type Disposable,
  defineContext,
  type ServiceClass,
  type ServiceToken,
  serviceToken,
} from '../src';

import assert from 'node:assert/strict';
import test from 'node:test';

class ValueService implements Disposable {
  static readonly token = serviceToken<ValueService>('kernel/test/value');
  constructor(
    readonly value: string,
    private readonly onDispose?: () => void,
  ) {}
  dispose() {
    this.onDispose?.();
  }
}

interface RootOptions {
  calls: string[];
  label: string;
  failActivate?: (label: string) => boolean;
}
interface ForkOptions {
  label?: string;
}
interface Subsystems {
  calls: string[];
  inheritedLabel: string;
  failActivate?: (label: string) => boolean;
}
interface Builtins {
  readonly label: string;
  readonly pluginLabel: string;
}

const Runtime = defineContext<RootOptions, ForkOptions>()
  .subsystems<Subsystems>(({ rootOptions, forkOptions, parent, subsystem }) => {
    const calls = rootOptions?.calls ?? parent?.systems.calls;
    if (!calls) throw new Error('Missing calls');
    const inheritedLabel = rootOptions?.label ?? forkOptions?.label ?? parent?.systems.inheritedLabel ?? 'unknown';
    const failActivate = rootOptions?.failActivate ?? parent?.systems.failActivate;
    subsystem({
      name: 'resource',
      create: () => calls,
      start: (v) => void v.push(`start:${inheritedLabel}`),
      activate(v) {
        if (failActivate?.(inheritedLabel)) throw new Error(`activate failed:${inheritedLabel}`);
        v.push(`activate:${inheritedLabel}`);
      },
      suspend: (v) => void v.push(`suspend:${inheritedLabel}`),
      deactivate: (v) => void v.push(`deactivate:${inheritedLabel}`),
      stop: (v) => void v.push(`stop:${inheritedLabel}`),
    });
    return { calls, inheritedLabel, failActivate };
  })
  .builtins<Builtins>(({ systems }) => ({ label: systems.inheritedLabel, pluginLabel: 'context' }))
  .plugins({
    create: ({ plugin }) => ({ pluginLabel: `plugin:${plugin.name}` }),
    applying: ({ systems, plugin }) => void systems.calls.push(`apply:${plugin.name}`),
    starting: ({ systems, plugin }) => void systems.calls.push(`starting:${plugin.name}`),
  })
  .wire(({ systems }) => {
    systems.calls.push(`wire:${systems.inheritedLabel}`);
    return () => void systems.calls.push(`unwire:${systems.inheritedLabel}`);
  })
  .build();

type Context = ContextOf<typeof Runtime>;
const definePlugin = createPluginFactory<Context>();
const defineServicePlugin = createPluginFactory<{
  provide<T extends object>(service: ServiceClass<T>, instance: T): void;
  resolve<T extends object>(service: ServiceClass<T> | ServiceToken<T>): T;
}>();

test('assembles builtins, shares logBus across forks, and orders plugin/subsystem lifecycle', async () => {
  const calls: string[] = [];
  const logs: string[] = [];
  const parent = Runtime.create({ calls, label: 'parent' });
  const child = parent.fork('child', { label: 'child' });

  // @ts-expect-error Subsystems stay internal to assembly callbacks.
  void parent.systems;
  assert.deepEqual(child.path, ['root', 'child']);
  assert.equal(child.label, 'child');
  assert.equal(parent.logBus, child.logBus);
  assert.throws(() => parent.fork('child', { label: 'other' }), /already exists/);

  parent.logBus.on('log', (m) => logs.push(`${m.module}:${m.message}`));
  parent.logger.info('p');
  child.logger.info('c');

  const seenPluginLabels: string[] = [];
  parent.install(
    definePlugin({
      name: 'consumer',
      inject: { value: ValueService },
      apply(ctx) {
        seenPluginLabels.push(ctx.pluginLabel);
        calls.push(`consumer:${ctx.value.value}`);
        ctx.logger.info('hi');
      },
      start(ctx) {
        seenPluginLabels.push(ctx.pluginLabel);
        calls.push(`consumer-start:${ctx.value.value}`);
      },
    }),
  );
  parent.install(
    defineServicePlugin({
      name: 'provider',
      provides: [ValueService],
      apply(ctx, value: string) {
        ctx.provide(ValueService, new ValueService(value));
      },
    }),
    'ready',
  );

  await parent.start();
  assert.equal(child.resolve(ValueService).value, 'ready');
  assert.deepEqual(seenPluginLabels, ['plugin:consumer', 'plugin:consumer']);
  assert.equal(parent.pluginLabel, 'context');
  assert.deepEqual(logs, ['context:root:p', 'context:child:c', 'plugin:root/consumer:hi']);

  await parent.stop();
  assert.deepEqual(calls, [
    'wire:parent',
    'wire:child',
    'start:parent',
    'apply:provider',
    'apply:consumer',
    'consumer:ready',
    'start:child',
    'starting:consumer',
    'consumer-start:ready',
    'activate:parent',
    'activate:child',
    'suspend:parent',
    'suspend:child',
    'deactivate:child',
    'unwire:child',
    'stop:child',
    'deactivate:parent',
    'unwire:parent',
    'stop:parent',
  ]);
});

test('child start() and stop() wait for an in-flight parent.start() without corrupting child state', async () => {
  const parent = Runtime.create({ calls: [], label: 'parent' });
  const child = parent.fork('child', { label: 'child' });
  let enteredApply!: () => void;
  let releaseApply!: () => void;
  const inApply = new Promise<void>((r) => {
    enteredApply = r;
  });
  const gate = new Promise<void>((r) => {
    releaseApply = r;
  });
  let applyFinished = false;

  child.install(
    definePlugin({
      name: 'slow-child',
      async apply() {
        enteredApply();
        await gate;
        applyFinished = true;
      },
    }),
  );

  const parentStart = parent.start();
  await inApply;

  let childStartSettled = false;
  let childStopSettled = false;
  const childStart = child.start().then(() => {
    childStartSettled = true;
    assert.equal(applyFinished, true);
  });
  const childStop = child.stop().then(() => {
    childStopSettled = true;
  });

  await new Promise((r) => setTimeout(r, 0));
  assert.equal(childStartSettled, false);
  assert.equal(childStopSettled, false);

  releaseApply();
  await Promise.all([parentStart, childStart, childStop]);
  assert.equal(child.state, 'stopped');
  await parent.stop();
});

test('concurrent stop() still tears down and reaches stopped when start() rejects', async () => {
  const calls: string[] = [];
  const ctx = Runtime.create({ calls, label: 'root' });
  let disposed = false;
  ctx.provide(
    ValueService,
    new ValueService('x', () => {
      disposed = true;
    }),
  );

  let entered!: () => void;
  let rejectApply!: (err: Error) => void;
  const inApply = new Promise<void>((r) => {
    entered = r;
  });
  const gate = new Promise<void>((_r, rej) => {
    rejectApply = rej;
  });
  ctx.install(
    definePlugin({
      name: 'failing',
      async apply() {
        entered();
        await gate;
      },
    }),
  );

  const startPromise = ctx.start();
  await inApply;
  const stopPromise = ctx.stop();
  rejectApply(new Error('boom'));

  await assert.rejects(startPromise, /boom/);
  await stopPromise;
  assert.equal(ctx.state, 'stopped');
  assert.equal(disposed, true);
  assert.ok(calls.includes('unwire:root'));
  assert.ok(calls.includes('stop:root'));
});

test('failed start() avoids re-applying plugins on retry and deactivates already-activated subsystems', async () => {
  // Retry after child apply failure must not re-apply parent provider or duplicate subsystem start
  const calls: string[] = [];
  const parent = Runtime.create({ calls, label: 'parent' });
  const child = parent.fork('child', { label: 'child' });
  let parentApplies = 0;
  let parentStarts = 0;
  let failChild = true;

  parent.install(
    definePlugin({
      name: 'provider',
      provides: [ValueService],
      apply(ctx) {
        parentApplies += 1;
        ctx.provide(ValueService, new ValueService('ok'));
      },
      start() {
        parentStarts += 1;
      },
    }),
  );
  child.install(
    definePlugin({
      name: 'flaky',
      apply() {
        if (failChild) {
          failChild = false;
          throw new Error('child apply boom');
        }
      },
    }),
  );

  await assert.rejects(() => parent.start(), /child apply boom/);
  await parent.start();
  assert.equal(parentApplies, 1);
  assert.equal(parentStarts, 1);
  assert.equal(calls.filter((c) => c === 'start:parent').length, 1);
  await parent.stop();

  // Child activate failure must deactivate already-activated parent subsystem
  const actCalls: string[] = [];
  let failChildActivate = true;
  const parent2 = Runtime.create({
    calls: actCalls,
    label: 'parent',
    failActivate: (label) => {
      if (label === 'child' && failChildActivate) {
        failChildActivate = false;
        return true;
      }
      return false;
    },
  });
  parent2.fork('child', { label: 'child' });

  await assert.rejects(() => parent2.start(), /activate failed:child/);
  assert.equal(parent2.state, 'idle');
  assert.ok(actCalls.includes('activate:parent'));
  assert.ok(actCalls.includes('deactivate:parent'));
  await parent2.stop();
});

test('stopping a child context detaches it from its parent so parent can start and re-fork the same name', async () => {
  const parent = Runtime.create({ calls: [], label: 'parent' });
  const firstChild = parent.fork('child', { label: 'first' });

  await firstChild.stop();
  assert.equal(firstChild.state, 'stopped');

  await parent.start();
  assert.equal(parent.state, 'started');

  const secondChild = parent.fork('child', { label: 'second' });
  assert.notEqual(secondChild, firstChild);
  assert.equal(secondChild.label, 'second');
  assert.equal(secondChild.state, 'idle');
  await parent.stop();
});

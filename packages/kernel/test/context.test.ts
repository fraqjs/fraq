import {
  type ContextOf,
  createPluginFactory,
  defineContext,
  type ServiceClass,
  type ServiceToken,
  serviceToken,
} from '../src';

import assert from 'node:assert/strict';
import test from 'node:test';

class ValueService {
  static readonly token = serviceToken<ValueService>('kernel/test/value');
  constructor(readonly value: string) {}
}

interface RootOptions {
  calls: string[];
  label: string;
}
interface ForkOptions {
  label?: string;
}
interface Subsystems {
  calls: string[];
  inheritedLabel: string;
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
    subsystem({
      name: 'resource',
      create: () => calls,
      start: (v) => void v.push(`start:${inheritedLabel}`),
      activate: (v) => void v.push(`activate:${inheritedLabel}`),
      suspend: (v) => void v.push(`suspend:${inheritedLabel}`),
      deactivate: (v) => void v.push(`deactivate:${inheritedLabel}`),
      stop: (v) => void v.push(`stop:${inheritedLabel}`),
    });
    return { calls, inheritedLabel };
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

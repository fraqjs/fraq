import { createMockContext } from '@fraqjs/plugin-mock';

import { definePlugin, type ServiceScope, serviceToken } from '../src';

import assert from 'node:assert/strict';
import test from 'node:test';

class Alpha {
  static readonly token = serviceToken<Alpha>('fraqjs/test/service/Alpha');
  readonly tag = 'alpha';
}
class AlternateAlpha {
  static readonly token = serviceToken<AlternateAlpha>('fraqjs/test/service/Alpha');
  readonly tag = 'alt';
}
class Beta {
  static readonly token = serviceToken<Beta>('fraqjs/test/service/Beta');
  constructor(readonly alpha: Alpha) {}
}
class Scoped {
  static readonly token = serviceToken<Scoped>('fraqjs/test/service/Scoped');
  constructor(readonly scope: ServiceScope) {}
}

test('resolves by token, rejects duplicates, and supports child overrides without mutating parent', () => {
  const parent = createMockContext();
  const child = parent.fork('child');
  const token = serviceToken<Alpha>('fraqjs/test/service/Alpha');
  const pAlpha = new Alpha();
  const cAlpha = new Alpha();

  assert.throws(() => parent.resolve(Alpha), /Alpha/);
  assert.equal(parent.tryResolve(Alpha), undefined);
  assert.equal(parent.isProvided(Alpha), false);

  parent.provide(Alpha, pAlpha);
  assert.equal(parent.resolve(token), pAlpha);
  assert.equal(parent.isProvided(token), true);
  assert.throws(() => parent.provide(Alpha, new Alpha()), /already been provided/);
  assert.throws(() => parent.provide(AlternateAlpha, new AlternateAlpha()), /already been provided/);

  child.provide(Alpha, cAlpha);
  assert.equal(parent.resolve(Alpha), pAlpha);
  assert.equal(child.resolve(Alpha), cAlpha);
});

test('orders plugins by required & optional injections, breaks optional cycles, and preserves install order', async () => {
  const ctx = createMockContext();
  const calls: string[] = [];

  ctx.install(
    definePlugin({
      name: 'beta',
      inject: { alpha: Alpha },
      optionalInject: { missing: serviceToken<Beta>('missing') },
      provides: [Beta],
      apply(pctx) {
        calls.push('beta');
        assert.equal(pctx.missing, undefined);
        pctx.provide(Beta, new Beta(pctx.alpha));
      },
    }),
  );
  ctx.install(
    definePlugin({
      name: 'alpha',
      provides: [Alpha],
      apply(pctx) {
        calls.push('alpha');
        pctx.provide(Alpha, new Alpha());
      },
    }),
  );
  ctx.install(definePlugin({ name: 'tail', apply: () => void calls.push('tail') }));

  await ctx.start();
  assert.deepEqual(calls, ['alpha', 'beta', 'tail']);
  assert.equal(ctx.resolve(Beta).alpha, ctx.resolve(Alpha));

  // Optional cycle breaks in install order
  const cyclic = createMockContext();
  const cycleCalls: string[] = [];
  cyclic.install(
    definePlugin({
      name: 'a',
      optionalInject: { b: Beta.token },
      provides: [Alpha],
      apply(pctx) {
        cycleCalls.push('a');
        pctx.provide(Alpha, new Alpha());
      },
    }),
  );
  cyclic.install(
    definePlugin({
      name: 'b',
      optionalInject: { a: Alpha.token },
      provides: [Beta],
      apply(pctx) {
        cycleCalls.push('b');
        assert.ok(pctx.a);
        pctx.provide(Beta, new Beta(pctx.a));
      },
    }),
  );
  await cyclic.start();
  assert.deepEqual(cycleCalls, ['a', 'b']);
});

test('rejects missing services, duplicate providers, dependency cycles, unprovided declarations, and plugin errors', async () => {
  const missing = createMockContext();
  missing.install(definePlugin({ name: 'x', inject: { a: Alpha }, apply: () => {} }));
  await assert.rejects(() => missing.start(), /Alpha.*no installed plugin provides it/);

  const dup = createMockContext();
  dup.install(definePlugin({ name: 'a1', provides: [Alpha], apply: (c) => c.provide(Alpha, new Alpha()) }));
  dup.install(definePlugin({ name: 'a2', provides: [Alpha], apply: (c) => c.provide(Alpha, new Alpha()) }));
  await assert.rejects(() => dup.start(), /Alpha.*multiple plugins/);

  const cycle = createMockContext();
  cycle.install(
    definePlugin({ name: 'a', inject: { b: Beta }, provides: [Alpha], apply: (c) => c.provide(Alpha, new Alpha()) }),
  );
  cycle.install(
    definePlugin({
      name: 'b',
      inject: { a: Alpha },
      provides: [Beta],
      apply: (c) => c.provide(Beta, new Beta(c.a)),
    }),
  );
  await assert.rejects(() => cycle.start(), /dependency cycle/);

  const parent = createMockContext();
  parent.provide(Alpha, new Alpha());
  const child = parent.fork('child');
  child.install(definePlugin({ name: 'liar', provides: [Alpha], apply: () => {} }));
  await assert.rejects(() => child.start(), /declares service Alpha but did not provide it/);

  const failing = createMockContext();
  const ran: string[] = [];
  failing.install(
    definePlugin({
      name: 'boom',
      apply() {
        ran.push('boom');
        throw new Error('boom');
      },
    }),
  );
  failing.install(definePlugin({ name: 'later', apply: () => void ran.push('later') }));
  await assert.rejects(() => failing.start(), /boom/);
  assert.deepEqual(ran, ['boom']);
});

test('scoped services create and cache one instance per plugin, child plugin, and root context scope', async () => {
  const parent = createMockContext();
  const child = parent.fork('child');
  const seen: Scoped[] = [];

  parent.install(
    definePlugin({
      name: 'provider',
      provides: [Scoped],
      apply: (c) => c.provide(Scoped, (scope) => new Scoped(scope)),
    }),
  );
  for (const name of ['p1', 'p2']) {
    parent.install(
      definePlugin({
        name,
        inject: { s: Scoped },
        apply(c) {
          assert.equal(c.s, c.resolve(Scoped));
          assert.equal(c.s.scope.context, c);
          seen.push(c.s);
        },
        start(c) {
          assert.equal(c.s, seen[name === 'p1' ? 0 : 1]);
        },
      }),
    );
  }
  child.install(
    definePlugin({
      name: 'c1',
      inject: { s: Scoped },
      apply: (c) => void seen.push(c.s),
    }),
  );

  await parent.start();
  const rootScoped = parent.resolve(Scoped);
  assert.equal(parent.tryResolve(Scoped), rootScoped);
  assert.equal(new Set([...seen, rootScoped]).size, 4);
  assert.deepEqual(
    [...seen, rootScoped].map(({ scope: { contextPath, plugin } }) => ({ contextPath, plugin })),
    [
      { contextPath: ['root'], plugin: 'p1' },
      { contextPath: ['root'], plugin: 'p2' },
      { contextPath: ['root', 'child'], plugin: 'c1' },
      { contextPath: ['root'], plugin: undefined },
    ],
  );
});

import { createMockInbox, inmsg, inseg } from '@fraqjs/plugin-mock';

import { type milky, param, type RouteDescriptor, Router, type Session } from '../src';

import assert from 'node:assert/strict';
import test from 'node:test';

const inbox = createMockInbox();
const msgOf = (segments: readonly milky.IncomingSegment_ZodInput[] | readonly milky.IncomingSegment[]) =>
  inbox.friend({ userId: 1 }, segments);
const sessionOf = (raw: milky.IncomingMessage): Session => ({
  selfId: 10001,
  raw,
  reply: async () => ({ messageSeq: 0 }),
  reaction: async () => {},
});
const dispatch = (
  router: Router,
  segments: readonly milky.IncomingSegment_ZodInput[] | readonly milky.IncomingSegment[],
  senderId?: number,
) => {
  const base = msgOf(segments);
  const raw = senderId === undefined ? base : { ...base, sender_id: senderId };
  return router.dispatch(sessionOf(raw), raw);
};

test('dispatches commands, typed/refined/greedy/catchAll/segment params, and falls back across routes', async () => {
  const router = new Router();
  const calls: unknown[] = [];
  const target = inseg.mention(42, 'alice');

  router
    .command('add')
    .arg('count', param.num())
    .arg('label', param.str())
    .execute((_s, p) => void calls.push(p));
  router.command({
    name: 'pick',
    pattern: {
      value: param.num().refine((n): n is number & { readonly __pos: true } => n > 0),
    },
    execute(_s, p) {
      const positive: number & { readonly __pos: true } = p.value;
      // @ts-expect-error refined value keeps numeric type
      const wrong: string = p.value;
      void wrong;
      calls.push(positive);
    },
  });
  router.command({ name: 'pick', pattern: { value: param.str() }, execute: (_s, p) => void calls.push(p.value) });
  router.command({
    name: 'say',
    pattern: { content: param.greedy(), target: param.segment('mention') },
    execute: (_s, p) => void calls.push(p),
  });
  router.command({ name: 'say', pattern: { content: param.greedy() }, execute: (_s, p) => void calls.push(p.content) });
  router.command({
    name: 'reply',
    pattern: { content: param.catchAll() },
    execute: (_s, p) => void calls.push(p.content),
  });

  // Whitespace variants & trailing token rejection
  for (const ws of [' ', '\t', '\n', '\r', '\v', '\f', '\u00A0', '\u3000']) {
    assert.equal(await dispatch(router, [inseg.text(`add${ws}3${ws}apples`)]), true);
  }
  assert.equal(await dispatch(router, inmsg`add 3 apples extra`), false);

  // Refine + fallback + match without executing
  assert.equal(await dispatch(router, inmsg`pick 7`), true);
  assert.equal(await dispatch(router, inmsg`pick -5`), true);
  const rawPick = msgOf(inmsg`pick blue`);
  assert.equal(router.match(sessionOf(rawPick), rawPick)?.type, 'command');

  // Greedy segment boundary + catchAll
  assert.equal(await dispatch(router, [inseg.text('say hello   world'), target]), true);
  assert.equal(await dispatch(router, inmsg`say hello   world`), true);
  assert.equal(await dispatch(router, inmsg`reply`), false);
  assert.equal(await dispatch(router, [inseg.text('reply hi  '), target]), true);

  assert.deepEqual(calls.slice(8), [
    7,
    '-5',
    { content: 'hello   world', target },
    'hello   world',
    [inseg.text('hi  '), target],
  ]);
});

test('requires complete text tokens and rejects empty or whitespace-containing names', async () => {
  const router = new Router().setActivationResolver(() => [{ type: 'prefix', prefix: '/' }]);
  router
    .group('admin')
    .command('ping')
    .alias('p')
    .execute(() => {});

  for (const bad of ['/administrator ping', '/admin pingpong', '/admin pong', '/admin p\u2003']) {
    assert.equal(await dispatch(router, [inseg.text(bad)]), false);
  }
  for (const ok of ['/admin ping', '/admin p', '/admin\u3000p\u00A0']) {
    assert.equal(await dispatch(router, [inseg.text(ok)]), true);
  }
  assert.equal(await dispatch(router, [inseg.text('/admin pin'), inseg.text('g')]), false);
  assert.equal(await dispatch(router, [inseg.text('/admin'), inseg.text('ping')]), true);

  for (const badName of ['', 'two words', 'two\twords']) {
    const cmdRouter = new Router();
    cmdRouter.command(badName).execute(() => {});
    assert.equal(await dispatch(cmdRouter, [inseg.text(badName)]), false);

    const aliasRouter = new Router();
    aliasRouter
      .command('ok')
      .alias(badName)
      .execute(() => {});
    assert.equal(await dispatch(aliasRouter, [inseg.text(badName)]), false);

    const groupRouter = new Router();
    groupRouter
      .group(badName)
      .command('ok')
      .execute(() => {});
    assert.equal(await dispatch(groupRouter, [inseg.text(`${badName} ok`)]), false);
  }
});

test('handles groups, filters, short-circuiting, hidden commands, and scoped route metadata', async () => {
  const router = new Router();
  const descriptors: RouteDescriptor[] = [];
  let laterFilterChecked = false;
  const calls: string[] = [];

  router.setActivationResolver((route) => {
    descriptors.push(route);
    return route.meta?.plugin === 'alpha' && route.meta.tags?.includes('ops')
      ? [{ type: 'prefix', prefix: '/' }]
      : [{ type: 'direct' }];
  });
  router
    .withMeta({ plugin: 'alpha' })
    .group('admin')
    .command('ping')
    .tag('ops')
    .execute(() => void calls.push('ping'));
  router
    .group('admin')
    .command('second')
    .execute(() => void calls.push('second'));
  router
    .command('secret')
    .hide()
    .execute(() => void calls.push('secret'));
  router
    .filter((s) => {
      laterFilterChecked = true;
      return s.raw.sender_id === 7;
    })
    .command('vip')
    .execute(() => void calls.push('vip'));

  assert.equal(await dispatch(router, inmsg`admin ping`), false);
  laterFilterChecked = false;
  assert.equal(await dispatch(router, inmsg`/admin ping`), true);
  assert.equal(laterFilterChecked, false);
  assert.equal(await dispatch(router, inmsg`admin second`), true);
  assert.equal(await dispatch(router, inmsg`secret`), true);
  assert.equal(await dispatch(router, inmsg`vip`, 1), false);
  assert.equal(await dispatch(router, inmsg`vip`, 7), true);
  assert.deepEqual(calls, ['ping', 'second', 'secret', 'vip']);
  assert.deepEqual(descriptors[0], {
    type: 'command',
    path: ['admin'],
    name: 'ping',
    meta: { plugin: 'alpha', tags: ['ops'] },
  });

  const visible = router
    .branches(sessionOf({ ...msgOf(inmsg`x`), sender_id: 7 }))
    .flatMap((b) => (b.type === 'command' ? [`${b.path.join('/')}:${b.command.name}`] : []));
  assert.deepEqual(visible, ['admin:ping', 'admin:second', ':vip']);
});

test('activation policies cover commands, entry-local groups, and raw patterns with or without literals', async () => {
  const botMention = inseg.mention(10001, 'bot');
  const otherMention = inseg.mention(42, 'alice');
  const reply = inseg.reply(msgOf(inmsg`orig`));

  // Entry-local activation + mention/prefix/combined/empty
  const root = new Router().setActivationResolver(() => [{ type: 'mention' }, { type: 'mention', prefix: '/' }]);
  const admin = root.group('admin').setActivationResolver(() => [{ type: 'prefix', prefix: '/' }]);
  admin.command('ping').execute(() => {});

  assert.equal(await dispatch(root, [botMention, inseg.text(' admin ping')]), true);
  assert.equal(await dispatch(root, [botMention, inseg.text(' /admin ping')]), true);
  assert.equal(await dispatch(root, [otherMention, inseg.text(' admin ping')]), false);
  assert.equal(await dispatch(root, inmsg`/admin ping`), false);
  assert.equal(await dispatch(admin, inmsg`/ping`), true);
  assert.equal(await dispatch(admin, [botMention, inseg.text(' ping')]), false);

  const disabled = new Router().setActivationResolver(() => []);
  disabled.command('ping').execute(() => {});
  assert.equal(await dispatch(disabled, inmsg`ping`), false);

  // Raw pattern without literal ignores activation at root, but applies before group path
  let rootRawResolverCalled = false;
  const rawRoot = new Router().setActivationResolver(() => {
    rootRawResolverCalled = true;
    return [];
  });
  rawRoot
    .rawPattern()
    .arg('all', param.catchAll())
    .execute(() => {});
  assert.equal(await dispatch(rawRoot, inmsg`anything ${otherMention}`), true);
  assert.equal(rootRawResolverCalled, false);

  const rawGrouped = new Router().setActivationResolver(() => [{ type: 'prefix', prefix: '/' }, { type: 'mention' }]);
  rawGrouped
    .group('tp')
    .rawPattern()
    .arg('loc', param.str())
    .execute(() => {});
  assert.equal(await dispatch(rawGrouped, inmsg`/tp A`), true);
  assert.equal(await dispatch(rawGrouped, [botMention, inseg.text(' tp B')]), true);
  assert.equal(await dispatch(rawGrouped, inmsg`tp C`), false);

  // Raw pattern with literal applies activation right before the first literal
  const rawLit = new Router().setActivationResolver(() => [
    { type: 'prefix', prefix: '/' },
    { type: 'mention' },
    { type: 'mention', prefix: '/' },
  ]);
  rawLit
    .rawPattern()
    .arg('reply', param.segment('reply'))
    .arg('cmd', param.literal('ddd'))
    .arg('action', param.literal('run'))
    .arg('rest', param.greedy())
    .execute(() => {});
  assert.equal(await dispatch(rawLit, inmsg`${reply} ddd run x`), false);
  assert.equal(await dispatch(rawLit, inmsg`/${reply} ddd run x`), false);
  assert.equal(await dispatch(rawLit, inmsg`${reply} /ddd /run x`), false);
  assert.equal(await dispatch(rawLit, inmsg`${reply} /ddd run x`), true);
  assert.equal(await dispatch(rawLit, inmsg`${reply}${botMention} ddd run x`), true);
  assert.equal(await dispatch(rawLit, inmsg`${reply}${botMention} /ddd run x`), true);
});

test('resolves alias conflicts deterministically, scopes aliasesOf locally, and validates patterns', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const router = new Router();
  const calls: string[] = [];

  router.command({
    name: 'first',
    aliases: ['f', 'common', 'shared'],
    pattern: {},
    execute: () => void calls.push('first'),
  });
  router.command('common').execute(() => void calls.push('common'));
  router.command({
    name: 'second',
    aliases: ['common', 'shared', 's'],
    pattern: {},
    execute: () => void calls.push('second'),
  });
  router.group('g').command({ name: 'sub', aliases: ['x'], pattern: {}, execute: () => {} });

  assert.deepEqual(router.aliasesOf('first'), ['f']);
  assert.deepEqual(router.aliasesOf('second'), ['shared', 's']);
  assert.deepEqual(router.aliasesOf('sub'), []);
  assert.deepEqual(router.group('g').aliasesOf('sub'), ['x']);
  assert.ok(warn.mock.callCount() >= 3);

  for (const input of ['common', 'f', 'shared', 's']) {
    assert.equal(await dispatch(router, [inseg.text(input)]), true);
  }
  assert.deepEqual(calls, ['common', 'first', 'second', 'second']);

  assert.throws(() => router.rawPattern({ pattern: {}, execute() {} }), /at least one parameter/);
  assert.throws(() => router.rawPattern().execute(() => {}), /at least one parameter/);
  assert.throws(
    () =>
      router
        .command('bad')
        .arg('a', param.catchAll())
        .arg('b', param.str())
        .execute(() => {}),
    /Catch-all parameters must be the last parameter/,
  );
  assert.throws(
    () =>
      router
        .rawPattern()
        .arg('a', param.catchAll())
        .arg('b', param.str())
        .execute(() => {}),
    /Catch-all parameters must be the last parameter/,
  );
});

import { createMockContext, inmsg, inseg } from '@fraqjs/plugin-mock';

import { Context, definePlugin, filter, type milky, type RouteDescriptor } from '../src';

import assert from 'node:assert/strict';
import test from 'node:test';

test('fork filters reject omitted event types, forward matching events, and inherit activation resolver & client', async () => {
  const ctx = createMockContext({ routing: { activationResolver: () => [{ type: 'mention' }] } });
  const child = ctx.fork('child', filter.define({ message_receive: () => true }));
  let recallEvents = 0;
  let routedCalls = 0;

  child.on('message_recall', () => void recallEvents++);
  child.router.command('ping').execute(() => void routedCalls++);

  await ctx.start();
  await ctx.mock.emitEvent({
    event_type: 'message_recall',
    time: 1,
    self_id: 1,
    data: { message_scene: 'friend', peer_id: 1, message_seq: 1, sender_id: 1, operator_id: 1, display_suffix: '' },
  });
  await ctx.mock.receiveGroup({ groupId: 10, userId: 1 }, inmsg`ping`);
  await ctx.mock.receiveGroup({ groupId: 10, userId: 1 }, inmsg`${inseg.mention(10000)} ping`);
  await child.client.get_friend_info({ user_id: 1, no_cache: false });
  await ctx.stop();

  assert.equal(recallEvents, 0);
  assert.equal(routedCalls, 1);
  assert.deepEqual(ctx.mock.apiCalls.at(-1), { endpoint: 'get_friend_info', params: { user_id: 1, no_cache: false } });
});

test('plugin routes receive plugin metadata and session.reply prepends quote/mention without mutating input', async () => {
  const ctx = createMockContext();
  const descriptors: RouteDescriptor[] = [];
  const replySegments: milky.OutgoingSegment_ZodInput[] = Object.freeze([
    { type: 'text', data: { text: 'pong' } },
  ]) as milky.OutgoingSegment_ZodInput[];

  ctx.router.setActivationResolver((route) => {
    descriptors.push(route);
    return route.meta?.plugin === 'meta-plugin' ? [{ type: 'prefix', prefix: '/' }] : [];
  });
  ctx.install(
    definePlugin({
      name: 'meta-plugin',
      apply(pctx) {
        pctx.router.command('hello').execute(async (session) => {
          await session.reply(replySegments, { withQuote: true, withMention: true });
        });
      },
    }),
  );

  await ctx.start();
  await ctx.mock.receiveGroup({ groupId: 123, userId: 456 }, inmsg`hello`);
  const message = await ctx.mock.receiveGroup({ groupId: 123, userId: 456 }, inmsg`/hello`);
  await new Promise((r) => setTimeout(r, 0));
  await ctx.stop();

  assert.deepEqual(descriptors.at(-1), {
    type: 'command',
    path: [],
    name: 'hello',
    meta: { context: 'root', plugin: 'meta-plugin' },
  });
  assert.deepEqual(ctx.mock.apiCalls, [
    {
      endpoint: 'send_group_message',
      params: {
        group_id: 123,
        message: [
          { type: 'reply', data: { message_seq: message.message_seq } },
          { type: 'mention', data: { user_id: 456 } },
          ...replySegments,
        ],
      },
    },
  ]);
});

test('fromUrl normalizes trailing slash and sends bearer access token', async (t) => {
  const requests: Request[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return Response.json({ status: 'ok', retcode: 0, data: { uin: 123, nickname: 'bot' } });
  });
  const ctx = Context.fromUrl(new URL('http://localhost:30001/'), { accessToken: 'token', installEventSource: false });
  t.after(() => ctx.stop());

  assert.deepEqual(await ctx.client.get_login_info({}), { uin: 123, nickname: 'bot' });
  assert.equal(requests[0]?.url, 'http://localhost:30001/api/get_login_info');
  assert.equal(requests[0]?.headers.get('Authorization'), 'Bearer token');
});

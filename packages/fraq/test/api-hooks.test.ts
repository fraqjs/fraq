import { createMockContext } from '@fraqjs/plugin-mock';

import type { milky } from '../src';

import assert from 'node:assert/strict';
import test from 'node:test';

function friendInfo(userId: number, nickname: string): milky.GetFriendInfoOutput {
  return {
    friend: {
      user_id: userId,
      nickname,
      sex: 'unknown',
      qid: `qid_${userId}`,
      remark: '',
      category: { category_id: 1, category_name: 'General' },
    },
  };
}

test('hooks chain child-before-parent, rewrite params, and can short-circuit base calls', async () => {
  const ctx = createMockContext();
  const child = ctx.fork('child');
  const order: string[] = [];

  ctx.hookApi('get_friend_info', async (params, next) => {
    order.push('parent');
    const res = await next({ ...params, user_id: params.user_id + 1 });
    return { friend: { ...res.friend, nickname: `parent:${res.friend.nickname}` } };
  });
  child.hookApi('get_friend_info', async (params, next) => {
    order.push('child');
    const res = await next(params);
    return { friend: { ...res.friend, nickname: `child:${res.friend.nickname}` } };
  });

  const chained = await child.client.get_friend_info({ user_id: 10001, no_cache: false });
  assert.deepEqual(order, ['child', 'parent']);
  assert.equal(chained.friend.user_id, 10002);
  assert.match(chained.friend.nickname, /^child:parent:/);
  assert.deepEqual(ctx.mock.apiCalls, [{ endpoint: 'get_friend_info', params: { user_id: 10002, no_cache: false } }]);

  const unhookOverride = child.hookApi('get_friend_info', (p) => friendInfo(p.user_id, 'Override'));
  assert.equal((await child.client.get_friend_info({ user_id: 1, no_cache: false })).friend.nickname, 'Override');
  assert.equal(ctx.mock.apiCalls.length, 1);
  unhookOverride();
  unhookOverride();
  await ctx.stop();
  assert.doesNotThrow(() => unhookOverride());
});

test('global hooks snapshot in reverse order, preserve params on empty next(), and reject duplicate next()', async () => {
  const ctx = createMockContext();
  const calls: string[] = [];

  ctx.hookApi((_call, next) => next());
  ctx.hookApi((_call, next) => next(undefined));
  const removeFirst = ctx.hookApi('get_friend_info', (params, next) => {
    calls.push('first');
    return next({ ...params, user_id: 10002 });
  });
  ctx.hookApi((_call, next) => {
    calls.push('second');
    removeFirst();
    return next();
  });

  const firstResult = await ctx.client.get_friend_info({ user_id: 10001 });
  const secondResult = await ctx.client.get_friend_info({ user_id: 10001 });
  assert.equal(firstResult.friend.user_id, 10002);
  assert.equal(secondResult.friend.user_id, 10001);
  assert.deepEqual(calls, ['second', 'first', 'second']);

  ctx.hookApi(async (_call, next) => {
    await next();
    return next();
  });
  await assert.rejects(ctx.client.get_friend_info({ user_id: 1 }), /called next\(\) multiple times/);
  await ctx.stop();
});

import { compileActivationResolver } from '../src/app/activation';
import type { Config } from '../src/config';
import { runGeneratedApp } from './generated-app';

import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const baseConfig = (extra: Partial<Config> = {}): Config => ({
  configVersion: 1,
  fraqVersion: '0.13.0',
  milky: { url: 'http://localhost:3000', connectEvent: true },
  logging: { minLevel: 'info' },
  versions: {},
  ...extra,
});

test('generated forks preserve recursive filters and wire compiled activation resolver into Context', async (t) => {
  const events = [
    ['group', 123456, 'member'],
    ['group', 987654, 'member'],
    ['group', 123456, 'admin'],
    ['group', 111111, 'member'],
    ['friend', 456789, 'member'],
    ['friend', 111111, 'member'],
  ].map(([scene, peer, role]) => ({
    event_type: 'message_receive',
    data: { message_scene: scene, peer_id: peer, group_member: { role } },
  }));

  const res = await runGeneratedApp(
    t,
    baseConfig({
      activation: {
        default: [{ type: 'mention' }],
        overrides: [{ match: { command: ['help'] }, rule: [{ type: 'prefix', prefix: '/' }] }],
      },
      forks: {
        audience: {
          filter: { and: [{ or: [{ groups: [123456, 987654] }, { friends: [456789] }] }, { not: 'admin' }] },
          forks: { unfiltered: {} },
        },
        friends: { filter: 'allFriends' },
        groups: { filter: 'allGroups' },
        everyone: { filter: 'allPass' },
      },
    }),
    {
      events,
      routes: [
        { type: 'command', name: 'ping' },
        { type: 'command', name: 'help' },
      ],
    },
  );
  const scopes = new Map(res.contexts.map((s) => [s.path.join('/'), s.accepts]));
  assert.deepEqual(scopes.get('root/audience'), [true, true, false, false, true, false]);
  assert.deepEqual(scopes.get('root/audience/unfiltered'), scopes.get('root/audience'));
  assert.deepEqual(scopes.get('root/friends'), [false, false, false, false, true, true]);
  assert.deepEqual(scopes.get('root/groups'), [true, true, true, true, false, false]);
  assert.deepEqual(
    scopes.get('root/everyone'),
    events.map(() => true),
  );
  assert.deepEqual(res.activations, [[{ type: 'mention' }], [{ type: 'prefix', prefix: '/' }]]);
});

test('compiles activation overrides with precedence and defaults to direct when omitted', () => {
  const resolver = runInNewContext(
    `(${compileActivationResolver({
      default: [{ type: 'direct' }],
      overrides: [
        {
          match: { plugin: ['help', 'admin'], context: ['root'], tag: ['protected'], command: ['ban', 'kick'] },
          rule: [{ type: 'mention', prefix: '/' }],
        },
        { match: { plugin: ['help'] }, rule: [{ type: 'prefix', prefix: '/' }] },
      ],
    })})`,
  ) as (route: object) => unknown;
  const run = (route: object) => JSON.parse(JSON.stringify(resolver(route)));

  assert.deepEqual(
    run({ type: 'command', name: 'ban', meta: { plugin: 'help', context: 'root', tags: ['protected'] } }),
    [{ type: 'mention', prefix: '/' }],
  );
  assert.deepEqual(
    run({ type: 'command', name: 'ban', meta: { plugin: 'help', context: 'other', tags: ['protected'] } }),
    [{ type: 'prefix', prefix: '/' }],
  );
  assert.deepEqual(run({ type: 'rawPattern', path: [], meta: { plugin: 'other' } }), [{ type: 'direct' }]);

  const fallback = runInNewContext(`(${compileActivationResolver({})})`) as (route: object) => unknown;
  assert.equal(JSON.stringify(fallback({ type: 'command', name: 'ping' })), '[{"type":"direct"}]');
});

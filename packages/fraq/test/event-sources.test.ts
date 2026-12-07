import { createMockContext } from '@fraqjs/plugin-mock';

import { Context, type LogMessage } from '../src';

import assert from 'node:assert/strict';
import test from 'node:test';

test('retries failed event source startup and delivers events after reconnecting', async (t) => {
  const logs: LogMessage[] = [];
  const startError = new Error('boom');
  const ctx = createMockContext({
    reconnect: { initialDelayMs: 0, maxDelayMs: 0 },
    logHandler: (m) => logs.push(m),
  });
  t.after(() => ctx.stop());

  let received = 0;
  ctx.on('message_receive', () => void received++);
  ctx.mock.failNextStart(startError);

  await ctx.start();
  await new Promise((r) => setTimeout(r, 0));
  await ctx.mock.receiveFriend({ userId: 1 }, []);
  assert.equal(ctx.mock.startEventCalls, 2);
  assert.equal(received, 1);
  assert.ok(logs.some((m) => m.level === 'error' && m.error === startError));
});

test('event sources installed after start run once, deliver events, and stop with context', async () => {
  const ctx = createMockContext();
  let startCalls = 0;
  let stopCalls = 0;
  let received = 0;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => {
    resolveClosed = r;
  });
  const source = {
    name: 'manual',
    async start(onEvent: (event: never) => void | Promise<void>) {
      startCalls += 1;
      await onEvent({ event_type: 'bot_offline', time: 1, self_id: 1, data: { reason: 'test' } } as never);
      return {
        closed,
        stop() {
          stopCalls += 1;
          resolveClosed();
        },
      };
    },
  };

  ctx.on('bot_offline', () => void received++);
  await ctx.start();
  ctx.installEventSource(source);
  ctx.installEventSource(source);
  await ctx.stop();

  assert.equal(startCalls, 1);
  assert.equal(stopCalls, 1);
  assert.equal(received, 1);
});

test('fromUrl installs websocket event source by default and respects opt-out', async () => {
  const originalWebSocket = globalThis.WebSocket;
  const urls: string[] = [];

  class FakeWebSocket {
    private readonly listeners = new Map<string, Array<(e: unknown) => void>>();
    constructor(url: string) {
      urls.push(url);
      queueMicrotask(() => this.emit('open'));
    }
    addEventListener(type: string, fn: (e: unknown) => void): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    }
    close(): void {
      this.emit('close');
    }
    private emit(type: string): void {
      for (const fn of this.listeners.get(type) ?? []) void fn({});
    }
  }

  // @ts-expect-error test-only WebSocket shim
  globalThis.WebSocket = FakeWebSocket;
  try {
    const withDefault = Context.fromUrl(new URL('http://localhost:30001/'));
    const withoutSource = Context.fromUrl(new URL('http://localhost:30002/'), { installEventSource: false });
    await withDefault.start();
    await withDefault.stop();
    await withoutSource.start();
    await withoutSource.stop();
    assert.deepEqual(urls, ['ws://localhost:30001/event']);
  } finally {
    globalThis.WebSocket = originalWebSocket;
  }
});

import { MAX_LOG_BYTES, MAX_LOG_LINE_BYTES, MAX_LOG_LINES } from '@fraqjs/cli-protocol';

import { LogRegistry } from '../src/app/logs';

import assert from 'node:assert/strict';
import { finished } from 'node:stream/promises';
import test from 'node:test';

test('decodes split UTF-8, ANSI, CRLF, and unterminated streams with monotonic sequences', async () => {
  const logs = new LogRegistry();
  const stdout = logs.output('app', 'stdout');
  for (const byte of Buffer.from('\u001b[32m你好\u001b[0m\r\nsecond\rlast')) stdout.write(Buffer.from([byte]));
  stdout.end();
  await finished(stdout);
  const stderr = logs.output('install', 'stderr');
  stderr.end('error');
  await finished(stderr);

  const entries = logs.read().entries;
  assert.deepEqual(
    entries.map((e) => [e.sequence, e.text]),
    [
      [1, '你好'],
      [2, 'second'],
      [3, 'last'],
      [4, 'error'],
    ],
  );
  assert.equal(entries[3]?.source, 'install');
  assert.equal(entries[3]?.stream, 'stderr');
});

test('enforces line/byte/count caps, cursor gaps, and encoded IPC paging', async () => {
  const logs = new LogRegistry();
  const out = logs.output('app', 'stdout');
  out.write(`${'x'.repeat(MAX_LOG_LINE_BYTES)}\n`);
  assert.equal(logs.read().entries[0]?.truncated, false);
  out.write(`${'界'.repeat(MAX_LOG_LINE_BYTES)}\n`);
  assert.equal(logs.read().entries[1]?.truncated, true);
  assert.ok((logs.read().entries[1]?.bytes ?? Infinity) <= MAX_LOG_LINE_BYTES);

  const cursor = logs.read().cursor;
  for (let i = 0; i <= Math.ceil(MAX_LOG_BYTES / MAX_LOG_LINE_BYTES); i++)
    out.write(`${'\\'.repeat(MAX_LOG_LINE_BYTES)}\n`);
  const batch = logs.read({ session: logs.session, after: cursor });
  assert.equal(batch.gap, true);
  assert.ok(batch.entries.reduce((s, e) => s + e.bytes, 0) <= MAX_LOG_BYTES);
  assert.equal(logs.read({ session: logs.session, after: batch.cursor }).entries.length, 0);
  assert.equal(logs.read({ session: 'old', after: batch.cursor }).gap, true);
  assert.equal(logs.read({ session: logs.session, after: batch.cursor + 1 }).gap, true);

  const page1 = logs.read({}, 256 * 1024);
  assert.ok(page1.entries.length < logs.read().entries.length);
  assert.ok(Buffer.byteLength(JSON.stringify(page1)) < 260 * 1024);
  assert.equal(
    logs.read({ session: logs.session, after: page1.cursor }, 256 * 1024).entries[0]?.sequence,
    page1.cursor + 1,
  );

  for (let i = 0; i < MAX_LOG_LINES + 10; i++) out.write(`${i}\n`);
  out.end();
  await finished(out);
  assert.equal(logs.read().entries.length, MAX_LOG_LINES);
  assert.equal(logs.read().entries[0]?.text, '10');
});

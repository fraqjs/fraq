import { msg, seg } from '../src';

import assert from 'node:assert/strict';
import test from 'node:test';

test('msg trims boundary whitespace while preserving inner segment spacing', () => {
  const face = seg.face(1);
  const padded = '  hello  ';
  assert.deepEqual(msg`  hello   world  `, [{ type: 'text', data: { text: 'hello   world' } }]);
  assert.deepEqual(msg`  ${face}  `, [face]);
  assert.deepEqual(msg`foo ${face} bar`, [
    { type: 'text', data: { text: 'foo ' } },
    face,
    { type: 'text', data: { text: ' bar' } },
  ]);
  assert.deepEqual(msg`${face} hello `, [face, { type: 'text', data: { text: ' hello' } }]);
  assert.deepEqual(msg`${padded}`, [{ type: 'text', data: { text: 'hello' } }]);
});

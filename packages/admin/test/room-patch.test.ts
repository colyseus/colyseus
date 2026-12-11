import assert from 'node:assert';
import { describe, it } from 'node:test';
import { Room } from '@colyseus/core';
import '../src-backend/rooms/room-patch.ts';

const edit = (state: any, path: any[], value: any) => (Room.prototype as any)._editStateProperty.call({ state }, path, value);
const del = (state: any, path: any[]) => (Room.prototype as any)._deleteStateProperty.call({ state }, path);

describe('room state patch', () => {
  it('edits and deletes plain properties', async () => {
    const state = { a: { b: 1 } };
    await edit(state, ['a', 'b'], 2);
    assert.equal(state.a.b, 2);
    await del(state, ['a', 'b']);
    assert.equal(state.a.b, undefined);
  });

  it('never reaches a prototype', async () => {
    for (const path of [['__proto__', 'polluted'], ['a', '__proto__', 'polluted'], ['constructor', 'prototype', 'polluted'], ['__proto__']]) {
      await edit({ a: {} }, path, 'x');
      assert.ok(!('polluted' in {}), `edit ${path.join('.')}`);
      await del({ a: {} }, path);
      assert.ok(!('polluted' in {}), `delete ${path.join('.')}`);
    }
  });
});

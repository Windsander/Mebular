import assert from 'node:assert/strict';
import test from 'node:test';

import { EncryptedCache } from '../src/core/encryptedCache';
import { clockAt, MemoryKeyValueStore, random } from './helpers';

test('encrypted cache round-trips and never stores plaintext', async () => {
  const store = new MemoryKeyValueStore();
  const clock = clockAt(1_700_000_000_000);
  const cache = new EncryptedCache(store, new Uint8Array(32).fill(7), random, clock, 'test.cache');
  await cache.write('tasks', { intent: 'secret task text', result: 'secret result' });
  const raw = [...store.values.values()].join('\n');
  assert.equal(raw.includes('secret task text'), false);
  assert.equal(raw.includes('secret result'), false);
  const value = await cache.read<{ intent: string }>('tasks');
  assert.equal(value?.intent, 'secret task text');

  await cache.clear();
  assert.equal(await cache.read('tasks'), null);
});

test('encrypted cache expires and drops tampered entries', async () => {
  const store = new MemoryKeyValueStore();
  const clock = clockAt(1_700_000_000_000);
  const cache = new EncryptedCache(store, new Uint8Array(32).fill(3), random, clock, 'test.cache');
  await cache.write('access', { name: 'requester' }, 1000);
  assert.equal((await cache.read<{ name: string }>('access'))?.name, 'requester');
  clock.advance(1001);
  assert.equal(await cache.read('access'), null);

  await cache.write('access', { name: 'requester' });
  const key = [...store.values.keys()].find((entry) => entry.includes('access'));
  assert.ok(key !== undefined);
  store.values.set(key!, '{"v":1,"iv":"bad","data":"bad"}');
  assert.equal(await cache.read('access'), null);
});

test('different cache keys cannot read each other', async () => {
  const store = new MemoryKeyValueStore();
  const clock = clockAt(1_700_000_000_000);
  const a = new EncryptedCache(store, new Uint8Array(32).fill(1), random, clock, 'a');
  const b = new EncryptedCache(store, new Uint8Array(32).fill(2), random, clock, 'a');
  await a.write('x', { value: 1 });
  assert.equal(await b.read('x'), null);
});

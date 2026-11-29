import assert from 'node:assert/strict';
import test from 'node:test';

import { Outbox, retryDelayMs } from '../src/core/outbox';
import { clockAt, MemoryJsonStore } from './helpers';

test('outbox dedupes by idempotency key and supports retry/backoff', async () => {
  const clock = clockAt(1_700_000_000_000);
  const outbox = new Outbox<{ value: string }>(new MemoryJsonStore(), 'queue', clock);
  const first = await outbox.add({
    key: 'task:1',
    networkId: 'net',
    payload: { value: 'one' },
    createdAt: clock.now(),
  });
  assert.equal(first.added, true);
  const duplicate = await outbox.add({
    key: 'task:1',
    networkId: 'net',
    payload: { value: 'two' },
    createdAt: clock.now(),
  });
  assert.equal(duplicate.added, false);
  assert.equal(duplicate.entry.payload.value, 'one');

  let due = await outbox.due('net');
  assert.equal(due.length, 1);
  await outbox.markAttempt('task:1', true);
  due = await outbox.due('net');
  assert.equal(due.length, 0);
  clock.advance(retryDelayMs(1));
  due = await outbox.due('net');
  assert.equal(due.length, 1);
  assert.equal(due[0]?.attempts, 1);

  await outbox.makeDue('task:1');
  due = await outbox.due('net');
  assert.equal(due.length, 1);
  await outbox.remove('task:1');
  assert.equal((await outbox.list()).length, 0);
});

test('outbox expires commands and can remove a network queue', async () => {
  const clock = clockAt(1_700_000_000_000);
  const outbox = new Outbox<unknown>(new MemoryJsonStore(), 'queue', clock);
  await outbox.add({
    key: 'access:1',
    networkId: 'net-a',
    payload: {},
    createdAt: clock.now(),
    expiresAt: clock.now() + 10,
  });
  await outbox.add({
    key: 'task:2',
    networkId: 'net-a',
    payload: {},
    createdAt: clock.now(),
  });
  await outbox.add({
    key: 'task:3',
    networkId: 'net-b',
    payload: {},
    createdAt: clock.now(),
  });
  clock.advance(11);
  const expired = await outbox.pruneExpired();
  assert.equal(expired.length, 1);
  assert.equal(expired[0]?.key, 'access:1');
  const removed = await outbox.removeForNetwork('net-a');
  assert.equal(removed.length, 1);
  const remaining = await outbox.list();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0]?.networkId, 'net-b');
});

test('retry delay is bounded', () => {
  assert.equal(retryDelayMs(0), 1000);
  assert.equal(retryDelayMs(3), 8000);
  assert.equal(retryDelayMs(99), 60_000);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { MobileError, ReplayCache, SequenceReplayGuard, envelopeDedupeKey, nonceDedupeKey } from '../src/index.js';

test('replay cache rejects duplicates and expires by ttl', () => {
  let now = 1000;
  const cache = new ReplayCache({ ttlMs: 100, now: () => now });
  assert.equal(cache.checkAndAdd('a'), true);
  assert.equal(cache.checkAndAdd('a'), false);
  now = 1200;
  assert.equal(cache.checkAndAdd('a'), true);
});

test('replay cache refuses overflow instead of evicting fresh entries', () => {
  let now = 1000;
  const cache = new ReplayCache({ ttlMs: 1000, maxEntries: 2, now: () => now });
  assert.equal(cache.checkAndAdd('a'), true);
  now += 1;
  assert.equal(cache.checkAndAdd('b'), true);
  now += 1;
  assert.throws(
    () => cache.checkAndAdd('c'),
    (error: unknown) => error instanceof MobileError && error.code === 'REPLAY',
  );
  assert.equal(cache.size(), 2);
});

test('dedupe keys are scoped', () => {
  assert.equal(envelopeDedupeKey({ id: 'x' }), 'id:x');
  assert.equal(nonceDedupeKey({ from: { id: 'm' }, nonce: 'n' }), 'nonce:m:n');
});


test('sequence guard reserves atomically per sender and releases failures', () => {
  let now = 1000;
  const guard = new SequenceReplayGuard({ ttlMs: 10_000, now: () => now });
  const first = guard.reserve('sender', 'nonce-1', 1, now);
  assert.throws(
    () => guard.reserve('sender', 'nonce-2', 1, now),
    (error: unknown) => error instanceof MobileError && error.code === 'REPLAY',
  );
  first.commit('envelope-1');
  assert.throws(
    () => guard.reserve('sender', 'nonce-2', 1, now),
    (error: unknown) => error instanceof MobileError && error.code === 'REPLAY',
  );
  const second = guard.reserve('sender', 'nonce-2', 2, now);
  second.release();
  const retry = guard.reserve('sender', 'nonce-2', 2, now);
  retry.commit('envelope-2');
  assert.throws(
    () => guard.reserve('sender', 'nonce-2', 3, now),
    (error: unknown) => error instanceof MobileError && error.code === 'REPLAY',
  );
  const third = guard.reserve('sender', 'nonce-3', 3, now);
  third.commit('envelope-3');
  now += 20_000;
  assert.doesNotThrow(() => guard.reserve('sender', 'nonce-3', 4, now));
});

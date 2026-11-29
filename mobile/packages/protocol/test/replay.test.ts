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

test('duplicate envelope id fails before mutating sequence state', () => {
  let now = 1000;
  const guard = new SequenceReplayGuard({ ttlMs: 10_000, now: () => now });
  const first = guard.reserve('sender', 'nonce-1', 1, now);
  first.commit('envelope-1');

  const duplicate = guard.reserve('sender', 'nonce-2', 2, now);
  assert.throws(
    () => duplicate.commit('envelope-1'),
    (error: unknown) => error instanceof MobileError && error.code === 'REPLAY',
  );
  // The failed commit must not advance the high-water mark or consume seq 2.
  duplicate.release();
  const retry = guard.reserve('sender', 'nonce-2', 2, now);
  retry.commit('envelope-2');
  assert.throws(
    () => guard.reserve('sender', 'nonce-3', 2, now),
    (error: unknown) => error instanceof MobileError && error.code === 'REPLAY',
  );
});

test('sequence guard bounds senders and per-sender entries fail closed', () => {
  let now = 1000;
  const senders = new SequenceReplayGuard({ ttlMs: 10_000, now: () => now, maxSenders: 1 });
  senders.reserve('sender-a', 'nonce-a', 1, now).commit('envelope-a');
  assert.throws(
    () => senders.reserve('sender-b', 'nonce-b', 1, now),
    (error: unknown) => error instanceof MobileError && error.code === 'REPLAY',
  );

  const entries = new SequenceReplayGuard({ ttlMs: 10_000, now: () => now, maxEntriesPerSender: 2 });
  entries.reserve('sender', 'nonce-1', 1, now).commit('envelope-1');
  entries.reserve('sender', 'nonce-2', 2, now).commit('envelope-2');
  assert.throws(
    () => entries.reserve('sender', 'nonce-3', 3, now),
    (error: unknown) => error instanceof MobileError && error.code === 'REPLAY',
  );
});

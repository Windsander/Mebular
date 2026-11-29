import assert from 'node:assert/strict';
import test from 'node:test';
import { ReplayCache, envelopeDedupeKey, nonceDedupeKey } from '../src/index.js';

test('replay cache rejects duplicates and expires by ttl', () => {
  let now = 1000;
  const cache = new ReplayCache({ ttlMs: 100, now: () => now });
  assert.equal(cache.checkAndAdd('a'), true);
  assert.equal(cache.checkAndAdd('a'), false);
  now = 1200;
  assert.equal(cache.checkAndAdd('a'), true);
});

test('replay cache prunes to max entries', () => {
  let now = 1000;
  const cache = new ReplayCache({ ttlMs: 1000, maxEntries: 2, now: () => now });
  assert.equal(cache.checkAndAdd('a'), true);
  now += 1;
  assert.equal(cache.checkAndAdd('b'), true);
  now += 1;
  assert.equal(cache.checkAndAdd('c'), true);
  assert.equal(cache.size(), 2);
});

test('dedupe keys are scoped', () => {
  assert.equal(envelopeDedupeKey({ id: 'x' }), 'id:x');
  assert.equal(nonceDedupeKey({ from: { id: 'm' }, nonce: 'n' }), 'nonce:m:n');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { bytesToBase64Url, uuidv4, type Envelope } from '@mebular/mobile-protocol';

import { AppError } from '../src/core/errors';
import { ReplayGuard } from '../src/core/replay';
import { clockAt, MemoryJsonStore, random } from './helpers';

function envelope(overrides: Partial<Envelope> = {}): Envelope {
  return {
    v: 1,
    id: uuidv4(),
    kind: 'task.update',
    from: { role: 'mas', id: 'mas-a', signPublicKey: 'a', encPublicKey: 'b' },
    to: { role: 'controller', id: 'controller', signPublicKey: 'c', encPublicKey: 'd' },
    seq: 1,
    ts: 1_700_000_000_000,
    nonce: bytesToBase64Url(random.bytes(16)),
    enc: { alg: 'P256-HKDF-SHA256-A256GCM', epk: 'e', iv: 'f', tag: 'g' },
    ciphertext: 'h',
    sigAlg: 'P256-SHA256',
    sig: 'i',
    ...overrides,
  };
}

test('replay guard dedupes id, rejects nonce replay and seq regression', async () => {
  const clock = clockAt(1_700_000_000_000);
  const guard = new ReplayGuard(new MemoryJsonStore(), 'replay', clock);
  const first = envelope({ seq: 1 });
  assert.equal(await guard.begin(first), true);
  assert.equal(await guard.begin(first), false);
  await guard.complete(first);
  assert.equal(await guard.begin(first), false);

  const nonceReuse = envelope({ seq: 2, nonce: first.nonce, id: uuidv4() });
  await assert.rejects(
    () => guard.begin(nonceReuse),
    (error: unknown) => error instanceof AppError && error.code === 'REPLAY',
  );

  const oldSeq = envelope({ seq: 1, id: uuidv4(), nonce: bytesToBase64Url(random.bytes(16)) });
  await assert.rejects(
    () => guard.begin(oldSeq),
    (error: unknown) => error instanceof AppError && error.code === 'REPLAY',
  );

  const next = envelope({ seq: 2, id: uuidv4(), nonce: bytesToBase64Url(random.bytes(16)) });
  assert.equal(await guard.begin(next), true);
  await guard.complete(next);
  assert.equal(await guard.highWaterSeq('mas-a'), 2);
});

test('releasing an unauthenticated envelope does not poison the replay cache', async () => {
  const clock = clockAt(1_700_000_000_000);
  const guard = new ReplayGuard(new MemoryJsonStore(), 'replay', clock);
  const candidate = envelope({ seq: 1 });
  assert.equal(await guard.begin(candidate), true);
  guard.release(candidate.id);
  assert.equal(await guard.begin(candidate), true);
  await guard.complete(candidate);
});

test('envelope outside the clock window is rejected as CLOCK_SKEW', async () => {
  const clock = clockAt(1_700_000_000_000);
  const guard = new ReplayGuard(new MemoryJsonStore(), 'replay', clock);
  await assert.rejects(
    () => guard.begin(envelope({ ts: clock.now() - 10 * 60_000, seq: 1 })),
    (error: unknown) => error instanceof AppError && error.code === 'CLOCK_SKEW',
  );
});

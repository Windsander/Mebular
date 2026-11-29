import assert from 'node:assert/strict';
import test from 'node:test';

import { base32Decode, base32Encode } from '../src/core/encoding';
import { hotp, totp, verifyTotp } from '../src/core/totp';

const RFC_SECRET = base32Encode(new TextEncoder().encode('12345678901234567890'));

test('RFC 6238 HOTP/TOTP vectors', () => {
  assert.equal(RFC_SECRET, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.equal(hotp(base32Decode(RFC_SECRET), 0, 8), '84755224');
  const vectors: Array<[number, string]> = [
    [59_000, '94287082'],
    [1_111_111_109_000, '07081804'],
    [1_111_111_111_000, '14050471'],
    [1_234_567_890_000, '89005924'],
    [2_000_000_000_000, '69279037'],
    [20_000_000_000_000, '65353130'],
  ];
  for (const [time, expected] of vectors) {
    assert.equal(totp(RFC_SECRET, time, 30, 8), expected);
  }
});

test('verifyTotp accepts one step of drift and rejects wrong codes', () => {
  const time = 1_111_111_111_000;
  const current = totp(RFC_SECRET, time);
  assert.equal(verifyTotp(RFC_SECRET, current, time), true);
  assert.equal(verifyTotp(RFC_SECRET, totp(RFC_SECRET, time + 30_000), time), true);
  assert.equal(verifyTotp(RFC_SECRET, totp(RFC_SECRET, time - 30_000), time), true);
  assert.equal(verifyTotp(RFC_SECRET, totp(RFC_SECRET, time + 90_000), time), false);
  assert.equal(verifyTotp(RFC_SECRET, '000000', time), false);
  assert.equal(verifyTotp(RFC_SECRET, 'abcdef', time), false);
});

test('base32 round trip', () => {
  const bytes = new Uint8Array([0, 1, 2, 3, 250, 251, 252, 253, 254, 255]);
  const encoded = base32Encode(bytes);
  assert.deepEqual(base32Decode(encoded), bytes);
});

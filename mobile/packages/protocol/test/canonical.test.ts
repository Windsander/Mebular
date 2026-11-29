import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalJson,
  bytesToBase64Url,
  base64UrlToBytes,
  bytesToBase64,
  base64ToBytes,
  hexToBytes,
  bytesToHex,
  uuidv4,
} from '../src/index.js';

test('canonicalJson sorts keys and omits undefined', () => {
  assert.equal(canonicalJson({ b: 1, a: 2, c: undefined }), '{"a":2,"b":1}');
});

test('canonicalJson preserves array order', () => {
  assert.equal(canonicalJson({ z: [3, 1, 2] }), '{"z":[3,1,2]}');
});

test('canonicalJson rejects floats', () => {
  assert.throws(() => canonicalJson({ n: 1.5 }), /safe integers/);
});

test('canonicalJson rejects non-plain objects and sparse arrays', () => {
  assert.throws(() => canonicalJson({ d: new Date() }), /plain objects/);
  assert.throws(() => canonicalJson({ m: new Map() }), /plain objects/);
  const sparse = new Array(2);
  sparse[1] = 'x';
  assert.throws(() => canonicalJson({ a: sparse }), /sparse arrays/);
});

test('canonicalJson escapes strings deterministically', () => {
  assert.equal(canonicalJson({ s: 'a"b\n' }), '{"s":"a\\"b\\n"}');
});

test('base64url round trip', () => {
  const bytes = Uint8Array.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
  assert.deepEqual(base64UrlToBytes(bytesToBase64Url(bytes)), bytes);
});

test('base64url rejects padding, standard alphabet, bad lengths and trailing bits', () => {
  for (const value of ['AA==', 'AA=', 'a+b0', 'a/b0', 'A', 'AB', 'AAB']) {
    assert.throws(() => base64UrlToBytes(value), /base64url/, value);
  }
  for (const bytes of [
    new Uint8Array(),
    Uint8Array.from([0]),
    Uint8Array.from([1]),
    Uint8Array.from([0, 0]),
    Uint8Array.from([255, 255, 255]),
    Uint8Array.from([0, 1, 2, 250, 251, 252, 253, 254, 255]),
  ]) {
    const encoded = bytesToBase64Url(bytes);
    assert.deepEqual(base64UrlToBytes(encoded), bytes);
  }
});

test('standard base64 padding is correct and round-trips', () => {
  for (const length of [1, 2, 3, 4, 63, 64]) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 7 + 3) & 0xff);
    const encoded = bytesToBase64(bytes);
    assert.equal(encoded.length % 4, 0);
    assert.deepEqual(base64ToBytes(encoded), bytes);
  }
});

test('hex round trip', () => {
  const bytes = Uint8Array.from([0, 15, 16, 255]);
  assert.deepEqual(hexToBytes(bytesToHex(bytes)), bytes);
});

test('uuidv4 format', () => {
  assert.match(uuidv4(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

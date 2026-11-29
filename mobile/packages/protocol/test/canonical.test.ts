import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalJson,
  bytesToBase64Url,
  base64UrlToBytes,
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

test('canonicalJson escapes strings deterministically', () => {
  assert.equal(canonicalJson({ s: 'a"b\n' }), '{"s":"a\\"b\\n"}');
});

test('base64url round trip', () => {
  const bytes = Uint8Array.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
  assert.deepEqual(base64UrlToBytes(bytesToBase64Url(bytes)), bytes);
});

test('hex round trip', () => {
  const bytes = Uint8Array.from([0, 15, 16, 255]);
  assert.deepEqual(hexToBytes(bytesToHex(bytes)), bytes);
});

test('uuidv4 format', () => {
  assert.match(uuidv4(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

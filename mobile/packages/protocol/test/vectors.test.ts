import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { canonicalJson, hkdf, mobileTaskId, sha256, utf8 } from '../src/index.js';

const vectorUrl = new URL('./vectors/core.json', import.meta.url);

test('fixed canonical JSON vectors', async () => {
  const vector = JSON.parse(await readFile(vectorUrl, 'utf8')) as {
    canonical: Array<{ input: unknown; expected: string }>;
  };
  for (const entry of vector.canonical) assert.equal(canonicalJson(entry.input), entry.expected);
});

test('fixed HKDF vector', async () => {
  const vector = JSON.parse(await readFile(vectorUrl, 'utf8')) as {
    kdf: { label: string; networkId: string; shared: string; kind: string; from: string; to: string; salt: string; info: string; key: string };
  };
  const { kdf } = vector;
  const shared = Uint8Array.from(Buffer.from(kdf.shared, 'hex'));
  const saltBytes = await sha256(utf8(`${kdf.label}|${kdf.networkId}`));
  const info = utf8(`${kdf.label}|${kdf.kind}|${kdf.from}|${kdf.to}`);
  const key = await hkdf(shared, saltBytes, info, 32);
  assert.equal(Buffer.from(saltBytes).toString('hex'), kdf.salt);
  assert.equal(Buffer.from(info).toString('utf8'), kdf.info);
  assert.equal(Buffer.from(key).toString('hex'), kdf.key);
});

test('fixed mobile task id vector', async () => {
  const vector = JSON.parse(await readFile(vectorUrl, 'utf8')) as {
    task: { networkId: string; clientRequestId: string; taskId: string };
  };
  assert.equal(await mobileTaskId(vector.task.networkId, vector.task.clientRequestId), vector.task.taskId);
});

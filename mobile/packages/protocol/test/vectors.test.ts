import assert from 'node:assert/strict';
import type { webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  MobileError,
  SequenceReplayGuard,
  accessRequestHash,
  canonicalJson,
  hkdf,
  mobileTaskId,
  openEnvelope,
  sha256,
  utf8,
  verifyAccessApproval,
  verifyAccessApprovalSignature,
  verifyAccessRequestSignature,
  verifyControllerGrant,
  type AccessApproval,
  type AccessRequestPayload,
  type ControllerGrant,
  type ControllerScope,
  type Envelope,
  type SecurityTier,
} from '../src/index.js';

const vectorUrl = new URL('./vectors/core.json', import.meta.url);

interface StoredKey {
  name: string;
  alg: 'Ed25519' | 'P-256-SHA256' | 'P-256-ECDH';
  testOnly: boolean;
  publicKey: string;
  privateKeyJwk: webcrypto.JsonWebKey;
}

interface TestKeysVector {
  testOnly: boolean;
  network: { id: string; name: string; masterPublicKey: string };
  keys: Record<string, StoredKey>;
}

interface EnvelopeVector {
  name: string;
  kind: Envelope['kind'];
  now: number;
  recipientKey: string;
  envelope: Envelope;
  payload: unknown;
}

interface EnvelopeVectorDocument {
  testOnly: boolean;
  vectors: EnvelopeVector[];
}

interface GrantCase {
  name: string;
  grant: string;
  requiredScope?: ControllerScope;
  requiredTier?: SecurityTier;
  revokedGrantIds?: string[];
  expected: { ok: boolean; reason?: string };
}

interface GrantVectorDocument {
  testOnly: boolean;
  now: number;
  masterPublicKey: string;
  grants: Record<string, ControllerGrant>;
  cases: GrantCase[];
}

interface AccessApprovalVectorDocument {
  testOnly: boolean;
  now: number;
  grant: string;
  request: AccessRequestPayload;
  approval: AccessApproval;
  expected: { requestHash: string; requestSignature: boolean; approvalSignature: boolean };
}

interface ReplayVectorDocument {
  testOnly: boolean;
  now: number;
  envelope: string;
  recipientKey: string;
  nonce: string;
  seq: number;
}

async function readVector<T>(name: string): Promise<T> {
  return JSON.parse(await readFile(new URL(`./vectors/${name}`, import.meta.url), 'utf8')) as T;
}

async function importP256EcdhPrivateKey(jwk: webcrypto.JsonWebKey): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveBits'],
  );
}

function mutateBase64Url(value: string): string {
  const index = Math.floor(value.length / 2);
  return `${value.slice(0, index)}${value[index] === 'A' ? 'B' : 'A'}${value.slice(index + 1)}`;
}

function mobileError(code?: string) {
  return (error: unknown): boolean => error instanceof MobileError
    && (code === undefined || error.code === code);
}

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

test('fixed envelope vectors open to the expected payloads and reject tampering', async () => {
  const keys = await readVector<TestKeysVector>('test-keys.json');
  const document = await readVector<EnvelopeVectorDocument>('envelope.json');
  assert.equal(keys.testOnly, true);
  assert.equal(document.testOnly, true);
  assert.ok(document.vectors.length >= 2, 'controller->MAS and MAS->device envelope vectors');

  for (const entry of document.vectors) {
    const stored = keys.keys[entry.recipientKey];
    assert.ok(stored !== undefined, `${entry.name}: recipient key ${entry.recipientKey}`);
    const recipientEncPrivateKey = await importP256EcdhPrivateKey(stored.privateKeyJwk);
    const options = {
      recipientEncPrivateKey,
      networkId: keys.network.id,
      recipientParty: entry.envelope.to,
      now: entry.now,
    };

    const opened = await openEnvelope(entry.envelope, options);
    assert.deepEqual(opened.payload, entry.payload, entry.name);
    assert.equal(opened.envelope.kind, entry.kind, entry.name);

    const tamperedCiphertext = {
      ...entry.envelope,
      ciphertext: mutateBase64Url(entry.envelope.ciphertext),
    };
    await assert.rejects(
      () => openEnvelope(tamperedCiphertext, options),
      mobileError('AUTH_INVALID'),
      `${entry.name}: tampered ciphertext`,
    );

    const tamperedTag = {
      ...entry.envelope,
      enc: { ...entry.envelope.enc, tag: mutateBase64Url(entry.envelope.enc.tag) },
    };
    await assert.rejects(
      () => openEnvelope(tamperedTag, options),
      mobileError('AUTH_INVALID'),
      `${entry.name}: tampered tag`,
    );

    await assert.rejects(
      () => openEnvelope(entry.envelope, { ...options, recipientParty: entry.envelope.from }),
      mobileError('AUTH_INVALID'),
      `${entry.name}: recipient party mismatch`,
    );

    const alternateKeyName = Object.keys(keys.keys).find(
      (name) => name !== entry.recipientKey && keys.keys[name]?.alg === 'P-256-ECDH',
    );
    assert.ok(alternateKeyName !== undefined, 'a second P-256 ECDH test key exists');
    const alternateKey = await importP256EcdhPrivateKey(keys.keys[alternateKeyName]!.privateKeyJwk);
    await assert.rejects(
      () => openEnvelope(entry.envelope, { ...options, recipientEncPrivateKey: alternateKey }),
      mobileError('AUTH_INVALID'),
      `${entry.name}: wrong recipient private key`,
    );
  }
});

test('fixed grant vectors verify with the expected results', async () => {
  const keys = await readVector<TestKeysVector>('test-keys.json');
  const document = await readVector<GrantVectorDocument>('grant.json');
  assert.equal(document.testOnly, true);
  assert.equal(document.masterPublicKey, keys.network.masterPublicKey);
  assert.ok(document.cases.length >= 5, 'valid, expired, scope, tier and revoked cases');

  for (const entry of document.cases) {
    const grant = document.grants[entry.grant];
    assert.ok(grant !== undefined, `${entry.name}: grant ${entry.grant}`);
    const result = await verifyControllerGrant(grant, {
      masterPublicKey: document.masterPublicKey,
      now: document.now,
      expectedSubjectSignPublicKey: keys.keys.controllerSign!.publicKey,
      ...(entry.requiredScope !== undefined ? { requiredScope: entry.requiredScope } : {}),
      ...(entry.requiredTier !== undefined ? { requiredTier: entry.requiredTier } : {}),
      ...(entry.revokedGrantIds !== undefined
        ? { revokedGrantIds: new Set(entry.revokedGrantIds) }
        : {}),
    });
    assert.equal(result.ok, entry.expected.ok, entry.name);
    if (!result.ok) assert.equal(result.reason, entry.expected.reason, entry.name);
  }

  const tampered = { ...document.grants.valid!, maxSecurityTier: 'low' as SecurityTier };
  const tamperedResult = await verifyControllerGrant(tampered, {
    masterPublicKey: document.masterPublicKey,
    now: document.now,
  });
  assert.equal(tamperedResult.ok, false);
  if (!tamperedResult.ok) assert.equal(tamperedResult.reason, 'signature');
});

test('fixed access approval vector binds request hash, signatures and grant', async () => {
  const keys = await readVector<TestKeysVector>('test-keys.json');
  const grantDocument = await readVector<GrantVectorDocument>('grant.json');
  const document = await readVector<AccessApprovalVectorDocument>('access-approval.json');
  assert.equal(keys.testOnly, true);
  assert.equal(document.testOnly, true);
  const grant = grantDocument.grants[document.grant];
  assert.ok(grant !== undefined, `grant ${document.grant}`);

  assert.equal(await accessRequestHash(document.request), document.expected.requestHash);
  assert.equal(await verifyAccessRequestSignature(document.request), document.expected.requestSignature);
  assert.equal(
    await verifyAccessApprovalSignature(document.approval, grant),
    document.expected.approvalSignature,
  );
  await verifyAccessApproval(document.approval, document.request, grant, {
    now: document.now,
    requiredTier: 'high',
    allowedNamespace: (namespace) => namespace === 'default',
  });

  const tamperedRequest = {
    ...document.request,
    device: { ...document.request.device, name: 'Tampered Device' },
  };
  assert.notEqual(await accessRequestHash(tamperedRequest), document.expected.requestHash);
  assert.equal(await verifyAccessRequestSignature(tamperedRequest), false);
  await assert.rejects(
    () => verifyAccessApproval(document.approval, tamperedRequest, grant, { now: document.now }),
    mobileError('AUTH_INVALID'),
    'tampered request',
  );

  const tamperedApproval = { ...document.approval, namespace: 'tampered' };
  await assert.rejects(
    () => verifyAccessApproval(tamperedApproval, document.request, grant, { now: document.now }),
    mobileError('AUTH_INVALID'),
    'tampered approval',
  );

  const tamperedSignature = {
    ...document.approval,
    signature: mutateBase64Url(document.approval.signature),
  };
  await assert.rejects(
    () => verifyAccessApproval(tamperedSignature, document.request, grant, { now: document.now }),
    mobileError('AUTH_INVALID'),
    'tampered approval signature',
  );
});

test('fixed replay/seq vector rejects a second open with SequenceReplayGuard', async () => {
  const keys = await readVector<TestKeysVector>('test-keys.json');
  const envelopes = await readVector<EnvelopeVectorDocument>('envelope.json');
  const replay = await readVector<ReplayVectorDocument>('replay.json');
  assert.equal(replay.testOnly, true);
  const entry = envelopes.vectors.find((candidate) => candidate.name === replay.envelope);
  assert.ok(entry !== undefined, replay.envelope);
  assert.equal(entry.envelope.nonce, replay.nonce);
  assert.equal(entry.envelope.seq, replay.seq);

  const stored = keys.keys[replay.recipientKey];
  assert.ok(stored !== undefined, replay.recipientKey);
  const recipientEncPrivateKey = await importP256EcdhPrivateKey(stored.privateKeyJwk);
  const guard = new SequenceReplayGuard({ now: () => replay.now });
  const options = {
    recipientEncPrivateKey,
    networkId: keys.network.id,
    recipientParty: entry.envelope.to,
    replayGuard: guard,
    now: replay.now,
  };

  const opened = await openEnvelope(entry.envelope, options);
  assert.deepEqual(opened.payload, entry.payload);
  await assert.rejects(
    () => openEnvelope(entry.envelope, options),
    mobileError('REPLAY'),
    'second open of the same nonce/seq',
  );
});

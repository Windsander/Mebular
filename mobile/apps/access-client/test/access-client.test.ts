import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  bytesToBase64,
  bytesToBase64Url,
  encodePairingPayload,
  canonicalDeviceCertificateData,
  decodeAccessRequestPayload,
  generateEd25519KeyPair,
  generateP256EcdhKeyPair,
  generateP256SignKeyPair,
  hexToBytes,
  partyIdFromP256SignKey,
  sealEnvelope,
  sha256Hex,
  signEd25519,
  signP256,
  signPairingPayload,
  utf8,
  uuidv4,
  verifyAccessRequestSignature,
  type AccessDenied,
  type AccessGranted,
  type DeviceCertificate,
  type Envelope,
  type PartyRef,
  type SecurityTier,
} from '@mebular/mobile-protocol';
import {
  AccessClientError,
  createAccessRequest,
  decideAccessEnvelope,
  installAccessGrant,
  loadPendingRequest,
  masterPublicKeyHex,
  publishAccessRequestEnvelope,
  readPairingContext,
  resolveJoinHelper,
  savePendingRequest,
  selectFleetJoinHelper,
  verifyAccessGranted,
  waitForAccessDecision,
  verifyPendingRequest,
  type AccessGrantedWithApproval,
  type PendingAccessRequest,
  type SecurityApproval,
} from '../src/index.js';

interface Fixture {
  pending: PendingAccessRequest;
  granted: AccessGrantedWithApproval;
  networkId: string;
  masId: string;
  masSign: Awaited<ReturnType<typeof generateP256SignKeyPair>>;
  masEnc: Awaited<ReturnType<typeof generateP256EcdhKeyPair>>;
  masterPublicKey: string;
}

async function createPending(topicId = 'abcdefghijklmnopqrstuvwx'): Promise<PendingAccessRequest> {
  const created = await createAccessRequest({
    deviceName: 'New Mac',
    platform: 'darwin',
    relayUrl: 'https://ntfy.example',
    allowedRelayUrls: ['https://ntfy.example'],
    topicId,
    ttlMs: 600_000,
  });
  return created.pending;
}

async function buildFixture(options: {
  securityApproval?: SecurityApproval;
  issuedAt?: number;
  pending?: PendingAccessRequest;
  tier?: SecurityTier;
} = {}): Promise<Fixture> {
  const pending = options.pending ?? await createPending();
  const master = await generateEd25519KeyPair();
  const issuer = await generateEd25519KeyPair();
  const masterPublicKey = bytesToBase64Url(hexToBytes(master.publicKey));
  const networkId = await sha256Hex(hexToBytes(master.publicKey));

  const rootUnsigned: DeviceCertificate = {
    deviceId: 'issuer-device',
    devicePublicKey: issuer.publicKey,
    createdAt: 1,
    metadata: { name: 'issuer' },
    signature: '',
  };
  const root: DeviceCertificate = {
    ...rootUnsigned,
    signature: bytesToBase64(await signEd25519(master.privateKey, utf8(canonicalDeviceCertificateData(rootUnsigned)))),
  };
  const leafUnsigned: DeviceCertificate = {
    deviceId: pending.deviceId,
    devicePublicKey: pending.devicePublicKeyHex,
    createdAt: pending.createdAt,
    metadata: { name: pending.deviceName },
    issuer: { deviceId: root.deviceId, publicKey: root.devicePublicKey },
    signature: '',
  };
  const leaf: DeviceCertificate = {
    ...leafUnsigned,
    signature: bytesToBase64(await signEd25519(issuer.privateKey, utf8(canonicalDeviceCertificateData(leafUnsigned)))),
  };

  const granted: AccessGrantedWithApproval = {
    requestId: pending.request.requestId,
    network: { id: networkId, name: 'Home Network', masterPublicKey },
    namespace: 'tasks',
    tier: options.tier ?? 'low',
    identity: { deviceId: pending.deviceId, certificate: leaf, certificateChain: [leaf, root] },
    inviter: { deviceId: 'issuer-device', multiaddrs: ['/ip4/192.168.1.10/tcp/4001'] },
    issuedAt: options.issuedAt ?? pending.createdAt + 1_000,
    ...(options.securityApproval !== undefined ? { securityApproval: options.securityApproval } : {}),
  };
  const masSign = await generateP256SignKeyPair();
  const masEnc = await generateP256EcdhKeyPair();
  const masId = await partyIdFromP256SignKey(masSign.publicKey);
  return { pending, granted, networkId, masId, masSign, masEnc, masterPublicKey };
}

function masParty(id: string, signPublicKey: string, encPublicKey: string): PartyRef {
  return { role: 'mas', id, signPublicKey, encPublicKey };
}

function deviceParty(pending: PendingAccessRequest): PartyRef {
  return {
    role: 'device',
    id: pending.deviceId,
    signPublicKey: pending.devicePublicKeyHex,
    encPublicKey: pending.responsePublicKey,
  };
}

async function sealGrant(fixture: Fixture, payload: AccessGranted | AccessDenied, kind: 'access.granted' | 'access.denied'): Promise<Envelope> {
  return await sealEnvelope({
    kind,
    from: masParty(fixture.masId, fixture.masSign.publicKey, fixture.masEnc.publicKey),
    to: deviceParty(fixture.pending),
    networkId: fixture.networkId,
    payload,
    seq: 1,
    signer: {
      alg: 'P256-SHA256',
      publicKey: fixture.masSign.publicKey,
      sign: (data) => signP256(fixture.masSign.privateKey, data),
    },
    now: Date.now(),
  });
}

test('access request QR carries a signed Ed25519 request and P-256 response key', async () => {
  const created = await createAccessRequest({
    deviceName: 'QR Device',
    relayUrl: 'https://ntfy.example/',
    allowedRelayUrls: ['https://ntfy.example'],
    topicId: 'abcdefghijklmnopqrstuvwx',
    ttlMs: 60_000,
    networkHint: { id: 'a'.repeat(64), name: 'Test Network' },
  });
  assert.match(created.uri, /^mebular:\/\/access\?d=/);
  assert.equal(created.pending.relayUrl, 'https://ntfy.example');
  const decoded = await decodeAccessRequestPayload(created.uri);
  assert.equal(decoded.device.id, await sha256Hex(hexToBytes(decoded.device.publicKey)));
  assert.equal(decoded.device.publicKey, created.pending.devicePublicKeyHex);
  assert.equal(decoded.response.publicKey, created.pending.responsePublicKey);
  assert.equal(decoded.response.topicId, 'abcdefghijklmnopqrstuvwx');
  assert.equal(decoded.type, 'access');
  assert.equal(decoded.sigAlg, 'Ed25519');
  assert.equal(await verifyAccessRequestSignature(decoded), true);
  const responseKey = Buffer.from(decoded.response.publicKey.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  assert.equal(responseKey.length, 65, 'P-256 uncompressed public key');
  assert.match(created.pending.devicePrivateKeyPkcs8, /^[A-Za-z0-9+/]+=*$/);
});

test('access request state is written 0600 and reloads with signature verification', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mebular-access-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const pending = await createPending();
  await savePendingRequest(dir, pending);
  const loaded = await loadPendingRequest(dir);
  assert.ok(loaded !== null);
  assert.equal(loaded.deviceId, pending.deviceId);
  assert.equal(loaded.uri, pending.uri);
  if (process.platform !== 'win32') {
    const mode = (await stat(join(dir, 'access-client', 'pending.json'))).mode & 0o777;
    assert.equal(mode, 0o600);
  }
  const tampered = { ...loaded, devicePublicKeyHex: 'f'.repeat(64) };
  await assert.rejects(
    () => savePendingRequest(dir, tampered),
    (error: unknown) => error instanceof AccessClientError && error.code === 'STATE_INVALID',
  );
});

test('grant verification accepts a valid chain and rejects tampering', async () => {
  const fixture = await buildFixture();
  const verified = await verifyAccessGranted(fixture.granted, fixture.pending, fixture.networkId);
  assert.equal(verified.masterPublicKeyHex, Buffer.from(fixture.masterPublicKey.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('hex'));
  assert.equal(verified.masterPublicKeyHex, masterPublicKeyHex(fixture.masterPublicKey));

  const wrongNetwork = { ...fixture.granted, network: { ...fixture.granted.network, id: 'b'.repeat(64) } };
  await assert.rejects(
    () => verifyAccessGranted(wrongNetwork, fixture.pending, fixture.networkId),
    (error: unknown) => error instanceof AccessClientError && error.code === 'GRANT_INVALID',
  );

  const tamperedChain = {
    ...fixture.granted,
    identity: {
      ...fixture.granted.identity,
      certificateChain: [fixture.granted.identity.certificateChain[0]!, {
        ...fixture.granted.identity.certificateChain[1]!,
        devicePublicKey: 'f'.repeat(64),
      }],
    },
  };
  await assert.rejects(
    () => verifyAccessGranted(tamperedChain, fixture.pending, fixture.networkId),
    (error: unknown) => error instanceof AccessClientError && error.code === 'CERT_INVALID',
  );

  const badInviter = {
    ...fixture.granted,
    inviter: { deviceId: 'issuer-device', multiaddrs: ['https://evil.example'] },
  };
  await assert.rejects(
    () => verifyAccessGranted(badInviter, fixture.pending, fixture.networkId),
    (error: unknown) => error instanceof AccessClientError && error.code === 'GRANT_INVALID',
  );
});

test('grant verification enforces the tier signal and high-tier approval proof', async () => {
  const pending = await createPending();
  const highWithoutProof = await buildFixture({ pending, tier: 'high' });
  await assert.rejects(
    () => verifyAccessGranted(highWithoutProof.granted, pending, highWithoutProof.networkId),
    (error: unknown) => error instanceof AccessClientError && error.code === 'GRANT_INVALID',
  );

  const wrongInitiator = await buildFixture({
    pending,
    tier: 'high',
    securityApproval: {
      approvalId: 'approval-high',
      nonce: 'nonce-high',
      initiator: 'another-device',
      cosign: { approvalId: 'approval-high' },
    },
  });
  await assert.rejects(
    () => verifyAccessGranted(wrongInitiator.granted, pending, wrongInitiator.networkId),
    (error: unknown) => error instanceof AccessClientError && error.code === 'GRANT_INVALID',
  );

  const missingCosign = await buildFixture({
    pending,
    tier: 'high',
    securityApproval: {
      approvalId: 'approval-high',
      nonce: 'nonce-high',
      initiator: pending.deviceId,
      cosign: {},
    },
  });
  await assert.rejects(
    () => verifyAccessGranted(missingCosign.granted, pending, missingCosign.networkId),
    (error: unknown) => error instanceof AccessClientError && error.code === 'GRANT_INVALID',
  );

  const withProof = await buildFixture({
    pending,
    tier: 'high',
    securityApproval: {
      approvalId: 'approval-high',
      nonce: 'nonce-high',
      initiator: pending.deviceId,
      cosign: { approvalId: 'approval-high', approver: 'issuer-device' },
    },
  });
  await verifyAccessGranted(withProof.granted, pending, withProof.networkId);

  const lowWithoutProof = await buildFixture({ pending, tier: 'low' });
  await verifyAccessGranted(lowWithoutProof.granted, pending, lowWithoutProof.networkId);

  const missingTier = { ...lowWithoutProof.granted, tier: undefined as unknown as SecurityTier };
  await assert.rejects(
    () => verifyAccessGranted(missingTier, pending, lowWithoutProof.networkId),
    (error: unknown) => error instanceof AccessClientError && error.code === 'GRANT_INVALID',
  );
  const missingNetwork = { ...lowWithoutProof.granted, network: null as unknown as typeof lowWithoutProof.granted.network };
  await assert.rejects(
    () => verifyAccessGranted(missingNetwork, pending, lowWithoutProof.networkId),
    (error: unknown) => error instanceof AccessClientError && error.code === 'GRANT_INVALID',
  );
  const badNetworkName = {
    ...lowWithoutProof.granted,
    network: { ...lowWithoutProof.granted.network, name: '' },
  };
  await assert.rejects(
    () => verifyAccessGranted(badNetworkName, pending, lowWithoutProof.networkId),
    (error: unknown) => error instanceof AccessClientError && error.code === 'GRANT_INVALID',
  );
});

test('decideAccessEnvelope returns a granted decision with securityApproval intact', async () => {
  const pending = await createPending();
  const fixture = await buildFixture({ pending, tier: 'high' });
  const securityApproval: SecurityApproval = {
    approvalId: 'approval-1',
    nonce: 'nonce-1',
    initiator: pending.deviceId,
    cosign: {
      v: 1,
      op: 'join',
      approver: 'issuer-device',
      approverCertificateChain: fixture.granted.identity.certificateChain,
      approvalId: 'approval-1',
      digest: 'a'.repeat(64),
      pairingCode: 'ABCD-EFGH',
      issuedAt: 1,
      expiresAt: 2,
      signature: 'AAAA',
    },
  };
  fixture.granted.securityApproval = securityApproval;
  const envelope = await sealGrant(fixture, fixture.granted, 'access.granted');
  const decision = await decideAccessEnvelope({
    envelope,
    pending: fixture.pending,
    networkIds: [fixture.networkId],
    now: Date.now(),
  });
  assert.ok(decision !== null);
  assert.equal(decision.kind, 'granted');
  if (decision.kind === 'granted') {
    assert.deepEqual(decision.granted.securityApproval, securityApproval);
  }
});

test('decideAccessEnvelope returns deny reasons and ignores wrong recipients', async () => {
  const fixture = await buildFixture();
  const deniedPayload: AccessDenied = { requestId: fixture.pending.request.requestId, reason: 'user-denied' };
  const envelope = await sealGrant(fixture, deniedPayload, 'access.denied');
  const decision = await decideAccessEnvelope({
    envelope,
    pending: fixture.pending,
    networkIds: [fixture.networkId],
  });
  assert.ok(decision !== null);
  assert.equal(decision.kind, 'denied');
  if (decision.kind === 'denied') assert.equal(decision.denied.reason, 'user-denied');

  const otherPending = await createPending('zyxwvutsrqponmlkjihgfedc');
  const ignored = await decideAccessEnvelope({
    envelope,
    pending: otherPending,
    networkIds: [fixture.networkId],
  });
  assert.equal(ignored, null);
});

test('install forwards hex master key, PKCS8 device key and securityApproval to join helper', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mebular-access-install-spy-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const securityApproval: SecurityApproval = {
    approvalId: 'approval-high',
    nonce: 'nonce-high',
    initiator: 'issuer-device',
    cosign: { approvalId: 'approval-high' },
  };
  const fixture = await buildFixture({ securityApproval });
  const calls: Array<Record<string, unknown>> = [];
  const declared: Array<Record<string, unknown>> = [];
  const result = await installAccessGrant({
    dir,
    pending: fixture.pending,
    granted: fixture.granted,
    networkId: fixture.networkId,
    joinWithIssuedCertificate: async (input) => {
      calls.push(input as unknown as Record<string, unknown>);
      return {
        device: input.device,
        alreadyJoined: false,
      };
    },
    declareSubscription: async (input) => {
      declared.push(input as unknown as Record<string, unknown>);
    },
  });

  assert.equal(calls.length, 1);
  const input = calls[0]!;
  assert.match(input.masterPublicKey as string, /^[0-9a-f]{64}$/);
  assert.equal(input.masterPublicKey, Buffer.from(fixture.masterPublicKey.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('hex'));
  assert.equal(input.devicePrivateKeyPkcs8, fixture.pending.devicePrivateKeyPkcs8);
  assert.deepEqual(input.securityApproval, securityApproval);
  assert.equal(input.namespace, 'tasks');
  assert.equal(input.device, fixture.pending.deviceId);
  assert.equal(input.inviterDeviceId, 'issuer-device');
  assert.deepEqual(input.inviterMultiaddrs, ['/ip4/192.168.1.10/tcp/4001']);
  assert.equal((input.certificate as DeviceCertificate).devicePublicKey, fixture.pending.devicePublicKeyHex);
  assert.equal(declared.length, 1);
  assert.equal(declared[0]!.devicePrivateKeyPkcs8, fixture.pending.devicePrivateKeyPkcs8);
  assert.deepEqual(declared[0]!.securityApproval, securityApproval);
  assert.equal(result.subscriptionDeclared, true);
  assert.equal(result.securityApprovalStored, true);
  assert.equal(result.joinHelper, 'injected');
  const handoff = JSON.parse(await readFile(join(dir, 'access-client', 'subscription-approval.json'), 'utf-8')) as Record<string, unknown>;
  assert.deepEqual(handoff.securityApproval, securityApproval);
});

test('local install writes Mebular identity/config/master key/peers in the expected shape', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mebular-access-install-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const securityApproval: SecurityApproval = { approvalId: 'approval-1', nonce: 'nonce-1', initiator: 'issuer-device' };
  const fixture = await buildFixture({ securityApproval });
  const result = await installAccessGrant({
    dir,
    pending: fixture.pending,
    granted: fixture.granted,
    networkId: fixture.networkId,
    joinWithIssuedCertificate: undefined,
  });

  const identity = JSON.parse(await readFile(result.identityPath, 'utf-8')) as Record<string, any>;
  assert.equal(identity.deviceId, fixture.pending.deviceId);
  assert.equal(identity.deviceName, fixture.pending.deviceName);
  assert.equal(identity.publicKeyHex, fixture.pending.devicePublicKeyHex);
  assert.equal(identity.privateKeyPkcs8, fixture.pending.devicePrivateKeyPkcs8);
  assert.equal(identity.certificateChain.length, 2);

  const config = JSON.parse(await readFile(result.configPath, 'utf-8')) as Record<string, any>;
  assert.equal(config.deviceId, fixture.pending.deviceId);
  assert.equal(config.identity.mode, 'delegated');
  assert.equal(config.encryption.level, 'none');
  assert.equal(config.encryption.userMasterPublicKeyFile, result.masterPublicKeyPath);
  assert.equal(config.network.enabled, true);
  assert.equal(config.network.libp2p.peers[0].device, 'issuer-device');
  assert.deepEqual(config.sync.namespaces, ['tasks']);

  const master = JSON.parse(await readFile(result.masterPublicKeyPath, 'utf-8')) as Record<string, unknown>;
  assert.equal(master.alg, 'Ed25519');
  assert.equal(typeof master.publicKey, 'string');
  assert.equal('privateKeyPkcs8' in master, false);

  const peers = JSON.parse(await readFile(result.peersPath, 'utf-8')) as Record<string, any[]>;
  assert.equal(peers['issuer-device']![0]!.kind, 'lan');
  assert.equal(peers['issuer-device']![0]!.source, 'paired');

  assert.equal(result.securityApprovalStored, true);
  assert.equal(result.subscriptionDeclared, false);
  assert.equal(result.joinHelper, 'local-fallback');
  if (process.platform !== 'win32') {
    assert.equal((await stat(result.identityPath)).mode & 0o777, 0o600);
    assert.equal((await stat(result.configPath)).mode & 0o777, 0o600);
  }

  // Re-installing the same key/certificate is idempotent.
  const again = await installAccessGrant({
    dir,
    pending: fixture.pending,
    granted: fixture.granted,
    networkId: fixture.networkId,
  });
  assert.equal(again.alreadyInstalled, true);
});

test('install refuses a different existing identity and mismatched master key', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mebular-access-conflict-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const fixture = await buildFixture();
  await writeFile(`${join(dir, 'store.jsonl')}.identity.json`, JSON.stringify({
    deviceId: fixture.pending.deviceId,
    deviceName: 'other',
    publicKeyHex: 'f'.repeat(64),
    certificate: fixture.granted.identity.certificate,
    certificateChain: fixture.granted.identity.certificateChain,
    createdAt: 1,
    privateKeyPkcs8: fixture.pending.devicePrivateKeyPkcs8,
  }), { mode: 0o600 });
  await assert.rejects(
    () => installAccessGrant({ dir, pending: fixture.pending, granted: fixture.granted, networkId: fixture.networkId }),
    (error: unknown) => error instanceof AccessClientError && error.code === 'INSTALL_CONFLICT',
  );

  const dir2 = await mkdtemp(join(tmpdir(), 'mebular-access-trust-'));
  t.after(async () => rm(dir2, { recursive: true, force: true }));
  await mkdir(dir2, { recursive: true });
  await writeFile(join(dir2, 'user-master-key.json'), JSON.stringify({ v: 1, alg: 'Ed25519', publicKey: Buffer.from('f'.repeat(32)).toString('base64') }), { mode: 0o600 });
  await assert.rejects(
    () => installAccessGrant({ dir: dir2, pending: fixture.pending, granted: fixture.granted, networkId: fixture.networkId }),
    (error: unknown) => error instanceof AccessClientError && error.code === 'INSTALL_TRUST_ROOT_CONFLICT',
  );
});

test('install rejects a grant issued after the request expired', async () => {
  const pending = await createPending();
  const fixture = await buildFixture({ pending, issuedAt: pending.expiresAt + 10 * 60_000 });
  await assert.rejects(
    () => verifyAccessGranted(fixture.granted, pending, fixture.networkId),
    (error: unknown) => error instanceof AccessClientError && error.code === 'ACCESS_EXPIRED',
  );
});

test('H-06: device id is always sha256(device public key)', async () => {
  const created = await createAccessRequest({
    deviceName: 'Derived Device',
    relayUrl: 'https://ntfy.example',
    allowedRelayUrls: ['https://ntfy.example'],
    topicId: 'abcdefghijklmnopqrstuvwx',
  });
  const expected = await sha256Hex(hexToBytes(created.pending.devicePublicKeyHex));
  assert.equal(created.pending.deviceId, expected);
  assert.equal(created.pending.request.device.id, expected);
  await assert.rejects(
    () => createAccessRequest({
      deviceId: 'manual-id',
      deviceName: 'Bad Device',
      relayUrl: 'https://ntfy.example',
      allowedRelayUrls: ['https://ntfy.example'],
      topicId: 'abcdefghijklmnopqrstuvwx',
    }),
    (error: unknown) => error instanceof AccessClientError && error.code === 'USAGE',
  );
});

test('H-05: access relay allowlist, URL normalisation and topic format are enforced', async () => {
  await assert.rejects(
    () => createAccessRequest({
      deviceName: 'Relay Test',
      relayUrl: 'https://evil.example',
      allowedRelayUrls: ['https://ntfy.example'],
      topicId: 'abcdefghijklmnopqrstuvwx',
    }),
    (error: unknown) => error instanceof AccessClientError && error.code === 'USAGE',
  );
  await assert.rejects(
    () => createAccessRequest({
      deviceName: 'Relay Test',
      relayUrl: 'https://ntfy.example/?next=https://evil.example',
      allowedRelayUrls: ['https://ntfy.example'],
      topicId: 'abcdefghijklmnopqrstuvwx',
    }),
    (error: unknown) => error instanceof AccessClientError && error.code === 'USAGE',
  );
  await assert.rejects(
    () => createAccessRequest({
      deviceName: 'Relay Test',
      relayUrl: 'http://ntfy.example',
      allowedRelayUrls: ['http://ntfy.example'],
      topicId: 'abcdefghijklmnopqrstuvwx',
    }),
    (error: unknown) => error instanceof AccessClientError && error.code === 'USAGE',
  );
  await assert.rejects(
    () => createAccessRequest({
      deviceName: 'Relay Test',
      relayUrl: 'https://ntfy.example',
      allowedRelayUrls: ['https://ntfy.example'],
      topicId: '../path-injection',
    }),
    (error: unknown) => error instanceof AccessClientError && error.code === 'USAGE',
  );
  await assert.rejects(
    () => createAccessRequest({
      deviceName: 'Relay Test',
      relayUrl: 'https://ntfy.example',
      allowedRelayUrls: ['https://ntfy.example'],
      topicId: 'short',
    }),
    (error: unknown) => error instanceof AccessClientError && error.code === 'USAGE',
  );

  const created = await createAccessRequest({
    deviceName: 'Token Test',
    relayUrl: 'https://ntfy.example',
    allowedRelayUrls: ['https://ntfy.example'],
    topicId: 'abcdefghijklmnopqrstuvwx',
    topicToken: 'access-topic-token',
  });
  assert.equal(created.pending.request.response.topicToken, 'access-topic-token');
  const decoded = await decodeAccessRequestPayload(created.uri);
  assert.equal(decoded.response.topicToken, 'access-topic-token');
  assert.equal(decoded.response.relayUrl.includes('access-topic-token'), false);
  await assert.rejects(
    () => createAccessRequest({
      deviceName: 'Token Test',
      relayUrl: 'https://ntfy.example',
      allowedRelayUrls: ['https://ntfy.example'],
      topicId: 'abcdefghijklmnopqrstuvwx',
      topicToken: 'short',
    }),
    (error: unknown) => error instanceof AccessClientError && error.code === 'USAGE',
  );
});

test('H-07: request TTL/nonce and granted requestId are bound to the request', async () => {
  await assert.rejects(
    () => createAccessRequest({
      deviceName: 'TTL Test',
      relayUrl: 'https://ntfy.example',
      allowedRelayUrls: ['https://ntfy.example'],
      topicId: 'abcdefghijklmnopqrstuvwx',
      ttlMs: 11 * 60_000,
    }),
    (error: unknown) => error instanceof AccessClientError && error.code === 'USAGE',
  );

  const pending = await createPending();
  const shortNonce = { ...pending, request: { ...pending.request, nonce: 'AAAA' } };
  await assert.rejects(
    () => verifyPendingRequest(shortNonce),
    (error: unknown) => error instanceof AccessClientError && error.code === 'STATE_INVALID',
  );

  const fixture = await buildFixture({ pending });
  const wrongRequestId = { ...fixture.granted, requestId: uuidv4() };
  await assert.rejects(
    () => verifyAccessGranted(wrongRequestId, pending, fixture.networkId),
    (error: unknown) => error instanceof AccessClientError && error.code === 'GRANT_INVALID',
  );
});

test('denied decisions with a mismatched requestId are ignored', async () => {
  const fixture = await buildFixture();
  const deniedPayload: AccessDenied = { requestId: uuidv4(), reason: 'policy' };
  const envelope = await sealGrant(fixture, deniedPayload, 'access.denied');
  const decision = await decideAccessEnvelope({
    envelope,
    pending: fixture.pending,
    networkIds: [fixture.networkId],
  });
  assert.equal(decision, null);
});

test('join helper resolution prefers fleet and marks the local fallback explicitly', async () => {
  const fleetHelper = async () => ({
    device: 'device-test',
    alreadyJoined: false,
  });
  assert.equal(selectFleetJoinHelper({ joinWithIssuedCertificate: fleetHelper }), fleetHelper);
  assert.equal(selectFleetJoinHelper({ default: { joinWithIssuedCertificate: fleetHelper } }), fleetHelper);
  assert.equal(selectFleetJoinHelper({}), null);

  const fleet = await resolveJoinHelper({ fleetModule: { joinWithIssuedCertificate: fleetHelper } });
  assert.equal(fleet.source, 'fleet');
  assert.equal(fleet.helper, fleetHelper);

  const injected = await resolveJoinHelper({ joinWithIssuedCertificate: fleetHelper });
  assert.equal(injected.source, 'injected');

  const fallback = await resolveJoinHelper({ fleetModule: {} });
  assert.equal(fallback.source, 'local-fallback');
});

test('access client uses the shared ClientTransport topic-scoped subscribe', async () => {
  const fixture = await buildFixture();
  const envelope = await sealGrant(fixture, fixture.granted, 'access.granted');
  let subscribedTopic: string | undefined;
  let closed = false;
  const transport: import('@mebular/mobile-protocol').ClientTransport = {
    name: 'fake',
    publish: async () => ({ relayUrl: 'https://ntfy.example' }),
    subscribe: async (topicId, handler) => {
      subscribedTopic = topicId;
      queueMicrotask(() => {
        void handler(envelope, { relayUrl: 'https://ntfy.example', relayMessageId: 'm1' });
      });
      return () => {
        closed = true;
      };
    },
    health: async () => 'healthy',
    close: async () => {
      closed = true;
    },
  };
  const decision = await waitForAccessDecision({
    pending: fixture.pending,
    networkIds: [fixture.networkId],
    transportFactory: () => transport,
    timeoutMs: 2_000,
  });
  assert.equal(subscribedTopic, fixture.pending.topicId);
  assert.equal(decision.kind, 'granted');
  assert.equal(decision.granted.requestId, fixture.granted.requestId);
  assert.equal(closed, true);
});

test('publishAccessRequestEnvelope is topic-scoped and rejects other kinds', async () => {
  const published: Array<{ topicId: string; id: string }> = [];
  const transport: import('@mebular/mobile-protocol').ClientTransport = {
    name: 'fake',
    publish: async (topicId, envelope) => {
      published.push({ topicId, id: envelope.id });
      return { relayUrl: 'https://ntfy.example' };
    },
    subscribe: async () => () => undefined,
    health: async () => 'healthy',
    close: async () => undefined,
  };
  const fixture = await buildFixture();
  const requestEnvelope = {
    ...(await sealGrant(fixture, fixture.granted, 'access.granted')),
    kind: 'access.request' as const,
  };
  await publishAccessRequestEnvelope(transport, 'device-topic-0001', requestEnvelope);
  assert.equal(published.length, 1);
  assert.equal(published[0]!.topicId, 'device-topic-0001');
  assert.equal(published[0]!.id, requestEnvelope.id);
  await assert.rejects(
    () => publishAccessRequestEnvelope(transport, 'device-topic-0001', { ...requestEnvelope, kind: 'task.submit' }),
    (error: unknown) => error instanceof AccessClientError && error.code === 'USAGE',
  );
});

test('access client parses PairingPayload additionalMas/topicToken for network hints', async () => {
  const master = await generateEd25519KeyPair();
  const networkId = await sha256Hex(hexToBytes(master.publicKey));
  const masSign = await generateP256SignKeyPair();
  const masEnc = await generateP256EcdhKeyPair();
  const extraSign = await generateP256SignKeyPair();
  const extraEnc = await generateP256EcdhKeyPair();
  const now = Date.now();
  const issuer = await generateEd25519KeyPair();
  const unsignedCert: DeviceCertificate = {
    deviceId: 'issuer-device',
    devicePublicKey: issuer.publicKey,
    createdAt: 1,
    metadata: {},
    signature: '',
  };
  const certificate: DeviceCertificate = {
    ...unsignedCert,
    signature: bytesToBase64(await signEd25519(
      master.privateKey,
      utf8(canonicalDeviceCertificateData(unsignedCert)),
    )),
  };
  const payload = await signPairingPayload({
    payload: {
      v: 1 as const,
      type: 'pair' as const,
      network: {
        id: networkId,
        name: 'Home Network',
        masterPublicKey: bytesToBase64Url(hexToBytes(master.publicKey)),
        fingerprint: networkId.slice(0, 32).match(/.{4}/g)!.join('-'),
      },
      mas: {
        id: await partyIdFromP256SignKey(masSign.publicKey),
        signPublicKey: masSign.publicKey,
        encPublicKey: masEnc.publicKey,
        relayUrls: ['https://ntfy.example'],
        topicId: 'abcdefghijklmnopqrstuvwx',
        topicToken: 'main-topic-token',
      },
      additionalMas: [{
        id: await partyIdFromP256SignKey(extraSign.publicKey),
        signPublicKey: extraSign.publicKey,
        encPublicKey: extraEnc.publicKey,
        relayUrls: ['https://relay2.example'],
        topicId: 'zyxwvutsrqponmlkjihgfedc',
        topicToken: 'extra-topic-token',
      }],
      session: {
        id: uuidv4(),
        secret: bytesToBase64Url(hexToBytes('a'.repeat(64))),
        expiresAt: now + 60_000,
      },
      issuedAt: now,
    },
    issuer: { deviceId: 'issuer-device', privateKey: issuer.privateKey, certificateChain: [certificate] },
  });
  const uri = encodePairingPayload(payload);
  const context = await readPairingContext(uri, now);
  assert.deepEqual(context.networkHint, { id: networkId, name: 'Home Network' });
  assert.deepEqual(context.relayUrls.sort(), ['https://ntfy.example', 'https://relay2.example']);
  assert.deepEqual(context.topicTokens.map((entry) => entry.token).sort(), ['extra-topic-token', 'main-topic-token']);
  assert.equal(context.payload.additionalMas?.length, 1);
});

test('install reuses a fleet helper module when present', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mebular-access-fleet-'));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const fixture = await buildFixture();
  const inputs: Array<Record<string, unknown>> = [];
  const result = await installAccessGrant({
    dir,
    pending: fixture.pending,
    granted: fixture.granted,
    networkId: fixture.networkId,
    fleetModule: {
      joinWithIssuedCertificate: async (input: Record<string, unknown>) => {
        inputs.push(input);
        return { device: input.device, alreadyJoined: false };
      },
    },
  });
  assert.equal(result.joinHelper, 'fleet');
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0]!.masterPublicKey, masterPublicKeyHex(fixture.masterPublicKey));
  assert.equal(inputs[0]!.devicePrivateKeyPkcs8, fixture.pending.devicePrivateKeyPkcs8);
  assert.equal(inputs[0]!.inviterDeviceId, 'issuer-device');
});

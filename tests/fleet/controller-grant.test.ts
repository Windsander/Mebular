// Mobile v1 · ControllerGrant（main PR 1）：canonical/sign/verify、pairing 一次性/过期、revoke 事件。

import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager } from '@mebular/core';
import {
  DEFAULT_CONTROLLER_GRANT_SCOPES,
  appendControllerGrantRecord,
  appendControllerRevoke,
  base64urlToBytes,
  bytesToBase64url,
  canonicalControllerGrantJson,
  consumeControllerPairingSession,
  controllerAccessApprovalSigningBytes,
  controllerAccessRequestHash,
  controllerGrantSigningBytes,
  controllerNetworkFingerprint,
  controllerPairingPath,
  controllerPairRequestProofSigningBytes,
  controllerRevocationSets,
  controllerRevokedIssuerDeviceIds,
  signControllerPairingPayload,
  verifyControllerPairingPayload,
  createControllerPairingSession,
  findControllerGrant,
  issueControllerGrant,
  listControllerGrants,
  listControllerRevokes,
  readControllerPairingSessions,
  validateAccessResponseTarget,
  verifyControllerAccessApproval,
  verifyControllerGrant,
  verifyControllerPairRequestProof,
  type ControllerAccessApproval,
  type ControllerAccessRequest,
  type ControllerGrant,
  type ControllerPairRequestProofInput,
} from '../../packages/fleet/src/controller-grant.js';
import type { PolicyEvent, SecurityApp } from '../../packages/fleet/src/security.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();
const DAY_MS = 24 * 60 * 60_000;

function memoryApp(deviceId = 'device-A'): SecurityApp & { events: PolicyEvent[] } {
  const events: PolicyEvent[] = [];
  const app = {
    deviceId,
    events,
    eventLog: {
      append: async (input: Record<string, unknown>) => {
        const event = {
          id: `ev-${events.length + 1}`,
          timestamp: Date.now(),
          author: deviceId,
          ...input,
        } as PolicyEvent;
        events.push(event);
        return event;
      },
      listEvents: async () => events,
    },
  };
  return app;
}

async function controllerKeys(): Promise<{
  signPrivateKey: CryptoKey;
  signPublicKey: string;
  encPublicKey: string;
}> {
  const sign = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const enc = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return {
    signPrivateKey: sign.privateKey,
    signPublicKey: bytesToBase64url(new Uint8Array(await crypto.subtle.exportKey('raw', sign.publicKey))),
    encPublicKey: bytesToBase64url(new Uint8Array(await crypto.subtle.exportKey('raw', enc.publicKey))),
  };
}

async function masRefFixture() {
  const keys = await controllerKeys();
  return {
    id: createHash('sha256').update(base64urlToBytes(keys.signPublicKey)).digest('hex'),
    signPublicKey: keys.signPublicKey,
    encPublicKey: keys.encPublicKey,
    relayUrls: ['https://relay.example'],
    topicId: 'topic_0123456789abcdef',
    topicToken: 'topic-token-0123456789',
  };
}

async function pairingFixture() {
  const { device, masterPublicKey, masterPublicKeyRaw } = await fixture();
  const mas = await masRefFixture();
  const networkId = createHash('sha256').update(masterPublicKeyRaw).digest('hex');
  const now = Date.now();
  const session = {
    id: randomUUID(),
    secret: bytesToBase64url(new Uint8Array(32).fill(9)),
    expiresAt: now + 5 * 60_000,
  };
  const payload = await signControllerPairingPayload({
    network: {
      id: networkId,
      name: 'Test Cloud',
      masterPublicKey,
      fingerprint: controllerNetworkFingerprint(networkId),
    },
    mas,
    session,
    issuedAt: now,
    issuer: {
      deviceId: 'device-A',
      privateKey: device.privateKey,
      certificateChain: device.certificateChain ?? [device.certificate!],
    },
  });
  return { payload, device, masterPublicKey, masterPublicKeyRaw, networkId, mas, now };
}

async function pairProofFixture(
  keys: Awaited<ReturnType<typeof controllerKeys>>,
  overrides: Partial<ControllerPairRequestProofInput> = {},
): Promise<ControllerPairRequestProofInput> {
  const request: ControllerPairRequestProofInput = {
    sessionId: 'session-1',
    networkId: 'a'.repeat(64),
    masId: 'd'.repeat(64),
    controller: {
      id: createHash('sha256').update(base64urlToBytes(keys.signPublicKey)).digest('hex'),
      signPublicKey: keys.signPublicKey,
      encPublicKey: keys.encPublicKey,
      platform: 'ios',
      name: 'Phone',
      appVersion: '1.0.0',
      protocolVersion: 1,
    },
    controllerProof: { sigAlg: 'P256-SHA256', signature: '' },
    ...overrides,
  };
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    keys.signPrivateKey,
    new Uint8Array(controllerPairRequestProofSigningBytes(request)),
  );
  request.controllerProof = { sigAlg: 'P256-SHA256', signature: bytesToBase64url(new Uint8Array(signature)) };
  return request;
}

async function accessApprovalFixture(
  grant: ControllerGrant,
  keys: Awaited<ReturnType<typeof controllerKeys>>,
) {
  const device = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const devicePublicKey = Buffer.from(new Uint8Array(await crypto.subtle.exportKey('raw', device.publicKey))).toString('hex');
  const now = Date.now();
  const request: ControllerAccessRequest = {
    v: 1,
    type: 'access',
    requestId: 'request-1',
    device: {
      id: createHash('sha256').update(Buffer.from(devicePublicKey, 'hex')).digest('hex'),
      publicKey: devicePublicKey,
      name: 'Device',
    },
    response: {
      publicKey: keys.encPublicKey,
      relayUrl: 'https://relay.example',
      topicId: 'topic_0123456789abcdef',
    },
    nonce: bytesToBase64url(new Uint8Array(16).fill(3)),
    issuedAt: now,
    expiresAt: now + 10 * 60_000,
    sigAlg: 'Ed25519',
    signature: '',
  };
  const { signature: _signature, ...unsigned } = request;
  request.signature = bytesToBase64url(new Uint8Array(await crypto.subtle.sign(
    { name: 'Ed25519' },
    device.privateKey,
    new TextEncoder().encode(canonicalControllerGrantJson(unsigned)),
  )));
  const approval: ControllerAccessApproval = {
    grantId: grant.grantId,
    requestHash: controllerAccessRequestHash(request),
    decision: 'approve',
    tier: 'high',
    namespace: 'tasks',
    nonce: bytesToBase64url(new Uint8Array(16).fill(4)),
    ts: now,
    sigAlg: 'P256-SHA256',
    signature: '',
  };
  approval.signature = bytesToBase64url(new Uint8Array(await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    keys.signPrivateKey,
    new Uint8Array(controllerAccessApprovalSigningBytes(approval)),
  )));
  return { request, approval, now };
}

async function fixture() {
  const identity = new IdentityManager();
  await identity.generateUserMasterKey('test-network');
  await identity.generateDeviceKey('device-A', 'Device A');
  await identity.issueDeviceCertificate('device-A');
  const device = identity.getDeviceKey('device-A')!;
  const masterPublicKeyRaw = identity.getUserMasterPublicKey()!;
  const keys = await controllerKeys();
  return {
    device,
    masterPublicKey: bytesToBase64url(masterPublicKeyRaw),
    masterPublicKeyRaw,
    keys,
  };
}

describe('ControllerGrant canonical/sign/verify', () => {
  test('canonical JSON 与移动端契约一致（排序/数组顺序/拒绝浮点）', () => {
    expect(canonicalControllerGrantJson({ b: 1, a: 2, c: undefined })).toBe('{"a":2,"b":1}');
    expect(canonicalControllerGrantJson({ z: [3, 1, 2] })).toBe('{"z":[3,1,2]}');
    expect(canonicalControllerGrantJson({ s: 'a"b\n' })).toBe('{"s":"a\\"b\\n"}');
    expect(() => canonicalControllerGrantJson({ n: 1.5 })).toThrow(/safe integers/);
    expect(() => canonicalControllerGrantJson({ n: Number.MAX_SAFE_INTEGER + 1 })).toThrow(/safe integers/);
    expect(() => canonicalControllerGrantJson(undefined)).toThrow(/undefined/);
  });

  test('默认 scope/tier/TTL，subject.id 与签名可验证', async () => {
    const { device, masterPublicKey, keys } = await fixture();
    const now = 1_000_000;
    const grant = await issueControllerGrant({
      issuer: {
        deviceId: 'device-A',
        privateKey: device.privateKey,
        certificateChain: device.certificateChain ?? [device.certificate!],
      },
      masterPublicKey,
      networkName: 'Test Cloud',
      subject: { ...keys, platform: 'ios', name: 'Phone' },
      now,
      grantId: 'grant-1',
    });

    expect(grant.v).toBe(1);
    expect(grant.grantId).toBe('grant-1');
    expect(grant.scope).toEqual([...DEFAULT_CONTROLLER_GRANT_SCOPES]);
    expect(grant.maxSecurityTier).toBe('high');
    expect(grant.issuedAt).toBe(now);
    expect(grant.expiresAt).toBe(now + 30 * DAY_MS);
    expect(grant.subject.id).toBe(createHash('sha256').update(base64urlToBytes(keys.signPublicKey)).digest('hex'));
    expect(grant.issuer.certificateChain[0]?.deviceId).toBe('device-A');
    expect(base64urlToBytes(grant.nonce)).toHaveLength(16);
    expect(grant.signature.length).toBeGreaterThan(0);

    const verified = await verifyControllerGrant(grant, {
      masterPublicKey,
      now: now + 1,
      requiredScope: 'access.approve',
      requiredTier: 'high',
      expectedSubjectSignPublicKey: keys.signPublicKey,
      isIssuerAdmitted: (deviceId) => deviceId === 'device-A',
    });
    expect(verified).toEqual({ ok: true, grant });
  });

  test('grant TTL 默认 30 天、上限 90 天（rev2 §7）', async () => {
    const { device, masterPublicKey, keys } = await fixture();
    const input = {
      issuer: {
        deviceId: 'device-A',
        privateKey: device.privateKey,
        certificateChain: device.certificateChain ?? [device.certificate!],
      },
      masterPublicKey,
      networkName: 'Test Cloud',
      subject: { ...keys, platform: 'ios' as const, name: 'Phone' },
      now: 5_000_000,
    };
    const defaultGrant = await issueControllerGrant(input);
    expect(defaultGrant.expiresAt - defaultGrant.issuedAt).toBe(30 * DAY_MS);
    const capped = await issueControllerGrant({ ...input, ttlMs: 365 * DAY_MS });
    expect(capped.expiresAt - capped.issuedAt).toBe(90 * DAY_MS);
    const tooLong = { ...capped, expiresAt: capped.issuedAt + 91 * DAY_MS, signature: '' };
    const signature = await crypto.subtle.sign(
      { name: 'Ed25519' },
      device.privateKey,
      new Uint8Array(controllerGrantSigningBytes(tooLong)),
    );
    tooLong.signature = Buffer.from(new Uint8Array(signature)).toString('base64');
    expect(await verifyControllerGrant(tooLong, { masterPublicKey, now: 5_000_001 })).toEqual({ ok: false, reason: 'expired' });
  });

  test('签发前拒绝不是 65 字节未压缩 P-256 的 controller 公钥', async () => {
    const { device, masterPublicKey, keys } = await fixture();
    const base = {
      issuer: {
        deviceId: 'device-A',
        privateKey: device.privateKey,
        certificateChain: device.certificateChain ?? [device.certificate!],
      },
      masterPublicKey,
      networkName: 'Test Cloud',
      subject: { ...keys, platform: 'ios' as const, name: 'Phone' },
    };
    await expect(issueControllerGrant({
      ...base,
      subject: { ...base.subject, signPublicKey: bytesToBase64url(new Uint8Array(32)) },
    })).rejects.toThrow(/P-256/);
    await expect(issueControllerGrant({
      ...base,
      subject: { ...base.subject, encPublicKey: bytesToBase64url(new Uint8Array(65)) },
    })).rejects.toThrow(/P-256/);
  });

  test('network/chain/issuer/signature/subject/scope/tier/expiry/revoke 失败分支', async () => {
    const { device, masterPublicKey, keys } = await fixture();
    const now = 2_000_000;
    const base = await issueControllerGrant({
      issuer: {
        deviceId: 'device-A',
        privateKey: device.privateKey,
        certificateChain: device.certificateChain ?? [device.certificate!],
      },
      masterPublicKey,
      networkName: 'Test Cloud',
      subject: { ...keys, platform: 'android', name: 'Phone' },
      scope: ['task.read'],
      maxSecurityTier: 'medium',
      now,
      grantId: 'grant-2',
    });

    expect((await verifyControllerGrant(base, { masterPublicKey: bytesToBase64url(new Uint8Array(32).fill(9)), now })).ok).toBe(false);
    expect(await verifyControllerGrant(base, { masterPublicKey, now, requiredScope: 'task.submit' })).toEqual({ ok: false, reason: 'scope' });
    expect(await verifyControllerGrant(base, { masterPublicKey, now, requiredTier: 'high' })).toEqual({ ok: false, reason: 'tier' });
    expect(await verifyControllerGrant(base, { masterPublicKey, now: base.expiresAt })).toEqual({ ok: false, reason: 'expired' });
    expect(await verifyControllerGrant(base, {
      masterPublicKey,
      now,
      expectedSubjectSignPublicKey: (await controllerKeys()).signPublicKey,
    })).toEqual({ ok: false, reason: 'subject' });
    expect(await verifyControllerGrant(base, {
      masterPublicKey,
      now,
      isIssuerAdmitted: () => false,
    })).toEqual({ ok: false, reason: 'not-admitted' });
    expect(await verifyControllerGrant(base, {
      masterPublicKey,
      now,
      revokedGrantIds: new Set(['grant-2']),
    })).toEqual({ ok: false, reason: 'revoked' });
    expect(await verifyControllerGrant(base, {
      masterPublicKey,
      now,
      revokedSubjects: new Set([base.subject.id]),
    })).toEqual({ ok: false, reason: 'revoked' });

    const tampered: ControllerGrant = { ...base, scope: ['task.read', 'task.submit'] };
    expect(await verifyControllerGrant(tampered, { masterPublicKey, now })).toEqual({ ok: false, reason: 'signature' });

    const badChain: ControllerGrant = {
      ...base,
      issuer: { ...base.issuer, certificateChain: [{ ...base.issuer.certificateChain[0]!, signature: 'AAAA' }] },
    };
    expect(await verifyControllerGrant(badChain, { masterPublicKey, now })).toEqual({ ok: false, reason: 'chain' });

    const wrongIssuer: ControllerGrant = { ...base, issuer: { ...base.issuer, deviceId: 'device-B' } };
    expect(await verifyControllerGrant(wrongIssuer, { masterPublicKey, now })).toEqual({ ok: false, reason: 'issuer' });
  });

  test('签名输入排除 signature 本身', async () => {
    const { device, masterPublicKey, keys } = await fixture();
    const grant = await issueControllerGrant({
      issuer: {
        deviceId: 'device-A',
        privateKey: device.privateKey,
        certificateChain: device.certificateChain ?? [device.certificate!],
      },
      masterPublicKey,
      networkName: 'Test Cloud',
      subject: { ...keys, platform: 'ios', name: 'Phone' },
    });
    const parsed = JSON.parse(new TextDecoder().decode(controllerGrantSigningBytes(grant))) as Record<string, unknown>;
    expect(parsed.signature).toBeUndefined();
    expect(parsed.sigAlg).toBe('Ed25519');
  });
});

describe('Controller pairing payload signing (C-03)', () => {
  test('signed pairing payload binds network/MAS/relay/topic/session and verifies', async () => {
    const { payload, masterPublicKey, networkId, mas, now } = await pairingFixture();
    expect(payload.network.id).toBe(networkId);
    expect(payload.network.fingerprint).toBe(controllerNetworkFingerprint(networkId));
    expect(payload.mas.id).toBe(mas.id);
    expect(payload.issuer.deviceId).toBe('device-A');
    expect(payload.signature.length).toBeGreaterThan(0);
    expect(await verifyControllerPairingPayload(payload, masterPublicKey, now + 1)).toEqual({ ok: true, payload });
  });

  test('tampered MAS/relay/topic/session fails signature verification', async () => {
    const { payload, masterPublicKey, now } = await pairingFixture();
    const tampered = structuredClone(payload);
    tampered.mas.relayUrls = ['https://attacker.example'];
    const result = await verifyControllerPairingPayload(tampered, masterPublicKey, now + 1);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('signature');

    const sessionTampered = structuredClone(payload);
    sessionTampered.session.secret = bytesToBase64url(new Uint8Array(32).fill(8));
    const sessionResult = await verifyControllerPairingPayload(sessionTampered, masterPublicKey, now + 1);
    expect(sessionResult.ok).toBe(false);
    if (!sessionResult.ok) expect(sessionResult.reason).toBe('signature');
  });

  test('network/issuer/session/signature failures are fail-closed', async () => {
    const { payload, masterPublicKey, now } = await pairingFixture();
    expect((await verifyControllerPairingPayload(null as never, masterPublicKey, now)).ok).toBe(false);
    expect((await verifyControllerPairingPayload({ ...payload, v: 2 } as never, masterPublicKey, now)).ok).toBe(false);

    const wrongNetwork = structuredClone(payload);
    wrongNetwork.network.id = 'f'.repeat(64);
    const networkResult = await verifyControllerPairingPayload(wrongNetwork, masterPublicKey, now + 1);
    expect(networkResult.ok).toBe(false);
    if (!networkResult.ok) expect(networkResult.reason).toBe('network');

    const wrongFingerprint = structuredClone(payload);
    wrongFingerprint.network.fingerprint = '0000-0000-0000-0000-0000-0000-0000-0000';
    const fingerprintResult = await verifyControllerPairingPayload(wrongFingerprint, masterPublicKey, now + 1);
    expect(fingerprintResult.ok).toBe(false);
    if (!fingerprintResult.ok) expect(fingerprintResult.reason).toBe('network');

    const expired = structuredClone(payload);
    expired.issuedAt = now - 10 * 60_000;
    expired.session.expiresAt = now - 1;
    const expiredResult = await verifyControllerPairingPayload(expired, masterPublicKey, now);
    expect(expiredResult.ok).toBe(false);
    if (!expiredResult.ok) expect(expiredResult.reason).toBe('expired');

    const badSignature = structuredClone(payload);
    badSignature.signature = Buffer.from(new Uint8Array(64).fill(1)).toString('base64');
    const signatureResult = await verifyControllerPairingPayload(badSignature, masterPublicKey, now + 1);
    expect(signatureResult.ok).toBe(false);
    if (!signatureResult.ok) expect(signatureResult.reason).toBe('signature');

    const badChain = structuredClone(payload);
    badChain.issuer.certificateChain = [{ ...badChain.issuer.certificateChain[0]!, signature: 'AAAA' }];
    const chainResult = await verifyControllerPairingPayload(badChain, masterPublicKey, now + 1);
    expect(chainResult.ok).toBe(false);
    if (!chainResult.ok) expect(chainResult.reason).toBe('issuer');
  });

  test('signing rejects invalid network/MAS/session inputs', async () => {
    const { payload, masterPublicKey, device } = await pairingFixture();
    const issuer = {
      deviceId: 'device-A',
      privateKey: device.privateKey,
      certificateChain: device.certificateChain ?? [device.certificate!],
    };
    const base = {
      network: payload.network,
      mas: payload.mas,
      session: payload.session,
      issuedAt: payload.issuedAt,
      issuer,
    };
    await expect(signControllerPairingPayload({ ...base, network: { ...base.network, id: 'f'.repeat(64) } }))
      .rejects.toThrow(/network.id/);
    await expect(signControllerPairingPayload({ ...base, network: { ...base.network, fingerprint: '0000' } }))
      .rejects.toThrow(/fingerprint/);
    await expect(signControllerPairingPayload({ ...base, session: { ...base.session, secret: 'short' } }))
      .rejects.toThrow(/session.secret|base64url/);
    await expect(signControllerPairingPayload({ ...base, session: { ...base.session, expiresAt: base.issuedAt + 11 * 60_000 } }))
      .rejects.toThrow(/pairing window/);
    await expect(signControllerPairingPayload({ ...base, mas: { ...base.mas, id: 'f'.repeat(64) } }))
      .rejects.toThrow(/sha256/);
    await expect(signControllerPairingPayload({ ...base, mas: { ...base.mas, relayUrls: ['http://attacker.example'] } }))
      .rejects.toThrow(/https\/wss/);
    await expect(signControllerPairingPayload({ ...base, mas: { ...base.mas, topicToken: 'bad token!' } }))
      .rejects.toThrow(/topicToken/);
    expect(masterPublicKey).toBe(payload.network.masterPublicKey);
  });

  test('issuer device revocations are collected separately from controller revokes', () => {
    const events = [
      { type: 'device_revoke', data: { deviceRevoke: { subject: 'device-B' } } },
      { type: 'controller_revoke', data: { controllerRevoke: { subject: 'controller-subject' } } },
    ];
    expect([...controllerRevokedIssuerDeviceIds(events as never)]).toEqual(['device-B']);
  });
});

describe('pair request controllerProof / AccessApproval', () => {
  test('controllerProof 绑定 session/network/MAS/controller 公钥', async () => {
    const keys = await controllerKeys();
    const proof = await pairProofFixture(keys);
    expect(await verifyControllerPairRequestProof(proof, {
      expectedSessionId: 'session-1',
      expectedNetworkId: 'a'.repeat(64),
      expectedMasId: 'd'.repeat(64),
    })).toEqual({ ok: true, controllerId: proof.controller.id });
    expect(await verifyControllerPairRequestProof(proof, { expectedSessionId: 'session-2' })).toEqual({ ok: false, reason: 'session' });
    expect(await verifyControllerPairRequestProof(proof, { expectedNetworkId: 'b'.repeat(64) })).toEqual({ ok: false, reason: 'network' });
    expect(await verifyControllerPairRequestProof(proof, { expectedMasId: 'e'.repeat(64) })).toEqual({ ok: false, reason: 'mas' });
    const other = await controllerKeys();
    expect(await verifyControllerPairRequestProof({
      ...proof,
      controller: { ...proof.controller, signPublicKey: other.signPublicKey },
    })).toEqual({ ok: false, reason: 'controller' });
    expect(await verifyControllerPairRequestProof({
      ...proof,
      controllerProof: { sigAlg: 'P256-SHA256', signature: bytesToBase64url(new Uint8Array(64).fill(7)) },
    })).toEqual({ ok: false, reason: 'proof' });
  });

  test('AccessRequest relay/topic 目标校验（H-05 的 daemon 侧 allowlist 原语）', async () => {
    const { keys } = await fixture();
    const base = { publicKey: keys.encPublicKey, relayUrl: 'https://relay.example', topicId: 'topic_0123456789abcdef' };
    expect(validateAccessResponseTarget(base)).toEqual({ ok: true });
    expect(validateAccessResponseTarget({ ...base, relayUrl: 'http://relay.example' })).toEqual({ ok: false, reason: 'relay' });
    expect(validateAccessResponseTarget({ ...base, relayUrl: 'https://user:pass@relay.example' })).toEqual({ ok: false, reason: 'relay' });
    expect(validateAccessResponseTarget({ ...base, relayUrl: 'https://relay.example/path?token=x' })).toEqual({ ok: false, reason: 'relay' });
    expect(validateAccessResponseTarget(base, { relayAllowlist: ['https://other.example'] })).toEqual({ ok: false, reason: 'relay' });
    expect(validateAccessResponseTarget({ ...base, topicId: 'short' })).toEqual({ ok: false, reason: 'topic' });
    expect(validateAccessResponseTarget({ ...base, publicKey: bytesToBase64url(new Uint8Array(32)) })).toEqual({ ok: false, reason: 'key' });
  });

  test('AccessApproval 校验 grant scope/tier、requestHash、namespace、签名', async () => {
    const { device, masterPublicKey, keys } = await fixture();
    const grant = await issueControllerGrant({
      issuer: {
        deviceId: 'device-A',
        privateKey: device.privateKey,
        certificateChain: device.certificateChain ?? [device.certificate!],
      },
      masterPublicKey,
      networkName: 'Test Cloud',
      subject: { ...keys, platform: 'ios', name: 'Phone' },
    });
    const { request, approval, now } = await accessApprovalFixture(grant, keys);
    expect(await verifyControllerAccessApproval(grant, request, approval, {
      masterPublicKey,
      now,
      expectedNamespace: 'tasks',
      isIssuerAdmitted: (id) => id === 'device-A',
    })).toMatchObject({ ok: true, requestHash: approval.requestHash });

    expect(await verifyControllerAccessApproval(grant, request, {
      ...approval,
      signature: bytesToBase64url(new Uint8Array(64).fill(9)),
    }, { masterPublicKey, now })).toEqual({ ok: false, reason: 'signature' });
    expect(await verifyControllerAccessApproval(grant, request, {
      ...approval,
      requestHash: '0'.repeat(64),
    }, { masterPublicKey, now })).toEqual({ ok: false, reason: 'request-hash' });
    expect(await verifyControllerAccessApproval(grant, request, approval, {
      masterPublicKey,
      now,
      expectedNamespace: 'other',
    })).toEqual({ ok: false, reason: 'namespace' });
    expect(await verifyControllerAccessApproval(grant, request, approval, {
      masterPublicKey,
      now,
      revokedGrantIds: new Set([grant.grantId]),
    })).toEqual({ ok: false, reason: 'grant' });

    const mediumGrant = await issueControllerGrant({
      issuer: {
        deviceId: 'device-A',
        privateKey: device.privateKey,
        certificateChain: device.certificateChain ?? [device.certificate!],
      },
      masterPublicKey,
      networkName: 'Test Cloud',
      subject: { ...keys, platform: 'ios', name: 'Phone' },
      maxSecurityTier: 'medium',
      now,
    });
    const mediumFixture = await accessApprovalFixture(mediumGrant, keys);
    expect(await verifyControllerAccessApproval(mediumGrant, mediumFixture.request, mediumFixture.approval, {
      masterPublicKey,
      now: mediumFixture.now,
    })).toEqual({ ok: false, reason: 'grant' });
  });
});

describe('controller pairing session', () => {
  test('文件 0600、只存 sha256、一次性消费', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controller-pairing-'));
    try {
      const now = 10_000;
      const session = await createControllerPairingSession(dir, {
        now,
        networkId: 'c'.repeat(64),
        masId: 'd'.repeat(64),
      });
      expect(base64urlToBytes(session.secret)).toHaveLength(32);
      expect(session.expiresAt).toBe(now + 10 * 60_000);
      expect(session.networkId).toBe('c'.repeat(64));
      expect(session.masId).toBe('d'.repeat(64));

      const path = controllerPairingPath(dir);
      if (process.platform !== 'win32') {
        expect((await stat(path)).mode & 0o777).toBe(0o600);
      }
      const raw = await readFile(path, 'utf-8');
      expect(raw).not.toContain(session.secret);
      const stored = JSON.parse(raw) as { v: number; sessions: Array<Record<string, unknown>> };
      expect(stored.v).toBe(1);
      expect(stored.sessions[0]?.secretSha256).toBe(createHash('sha256').update(session.secret).digest('hex'));
      expect(stored.sessions[0]?.consumedAt).toBeUndefined();

      const first = await consumeControllerPairingSession(dir, {
        sessionId: session.sessionId,
        secret: session.secret,
        now,
      });
      expect(first.ok).toBe(true);
      expect((await readControllerPairingSessions(dir, now))[0]?.consumedAt).toBe(now);
      expect(await consumeControllerPairingSession(dir, {
        sessionId: session.sessionId,
        secret: session.secret,
        now: now + 1,
      })).toEqual({ ok: false, reason: 'PAIRING_CONSUMED' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('错误 secret 不消费；过期会话拒绝；TTL 上限 10 分钟；secret 必须 32 字节', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controller-pairing-ttl-'));
    try {
      await expect(createControllerPairingSession(dir, {
        secret: bytesToBase64url(new Uint8Array(16)),
      })).rejects.toThrow(/32 字节/);
      const session = await createControllerPairingSession(dir, { now: 1_000, ttlMs: 9_999_999 });
      expect(session.expiresAt).toBe(1_000 + 10 * 60_000);
      expect(await consumeControllerPairingSession(dir, {
        sessionId: session.sessionId,
        secret: `${session.secret}x`,
        now: 1_001,
      })).toEqual({ ok: false, reason: 'PAIRING_SECRET_INVALID' });
      expect((await consumeControllerPairingSession(dir, {
        sessionId: session.sessionId,
        secret: session.secret,
        now: 1_002,
      })).ok).toBe(true);

      const expiring = await createControllerPairingSession(dir, { now: 2_000, ttlMs: 10 });
      expect(await consumeControllerPairingSession(dir, {
        sessionId: expiring.sessionId,
        secret: expiring.secret,
        now: 2_011,
      })).toEqual({ ok: false, reason: 'PAIRING_EXPIRED' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('进程内并发消费只成功一次', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'controller-pairing-race-'));
    try {
      const session = await createControllerPairingSession(dir, { now: 5_000 });
      const results = await Promise.all([
        consumeControllerPairingSession(dir, { sessionId: session.sessionId, secret: session.secret, now: 5_001 }),
        consumeControllerPairingSession(dir, { sessionId: session.sessionId, secret: session.secret, now: 5_001 }),
      ]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      expect(results.filter((result) => !result.ok && result.reason === 'PAIRING_CONSUMED')).toHaveLength(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('controller grant policy events', () => {
  test('controller_grant / controller_revoke 写入 __policy__ 并可读回', async () => {
    const { device, masterPublicKey, keys } = await fixture();
    const app = memoryApp();
    const grant = await issueControllerGrant({
      issuer: {
        deviceId: 'device-A',
        privateKey: device.privateKey,
        certificateChain: device.certificateChain ?? [device.certificate!],
      },
      masterPublicKey,
      networkName: 'Test Cloud',
      subject: { ...keys, platform: 'ios', name: 'Phone' },
      grantId: 'grant-event',
    });
    const grantEvent = await appendControllerGrantRecord(app, grant);
    const revoked = await appendControllerRevoke(app, {
      grantId: 'grant-event',
      subject: grant.subject.id,
      issuedAt: Date.now(),
      note: 'test revoke',
    });

    expect(app.events[0]?.type).toBe('controller_grant');
    expect(app.events[0]?.data?.controllerGrant?.grantId).toBe('grant-event');
    expect(app.events[1]?.type).toBe('controller_revoke');
    expect(app.events[1]?.data?.controllerRevoke?.grantId).toBe('grant-event');
    expect(app.events.every((event) => (event as PolicyEvent & { namespace?: string }).namespace === '__policy__')).toBe(true);

    expect(await listControllerGrants(app)).toEqual([grant]);
    expect(await listControllerRevokes(app)).toHaveLength(1);
    expect(findControllerGrant(app.events, 'grant-event')?.subject.id).toBe(grant.subject.id);
    expect(grantEvent.id).toBe('ev-1');
    expect(revoked.id).toBe('ev-2');

    const sets = controllerRevocationSets(await listControllerRevokes(app));
    expect(await verifyControllerGrant(grant, {
      masterPublicKey,
      now: Date.now(),
      revokedGrantIds: sets.grantIds,
      revokedSubjects: sets.subjects,
    })).toEqual({ ok: false, reason: 'revoked' });
  });
});

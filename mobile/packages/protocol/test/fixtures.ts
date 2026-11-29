import { bytesToBase64, bytesToBase64Url, uuidv4 } from '../src/index.js';
import type {
  AccessApproval,
  AccessRequestPayload,
  ControllerGrant,
  DeviceCertificate,
  EnvelopeKind,
} from '../src/index.js';

export const NETWORK_ID = 'a'.repeat(64);
export const DEVICE_ID = 'b'.repeat(64);
export const CONTROLLER_ID = 'c'.repeat(64);
export const SESSION_ID = '00000000-0000-4000-8000-000000000010';
export const REQUEST_ID = '00000000-0000-4000-8000-000000000011';
export const CLIENT_REQUEST_ID = '00000000-0000-4000-8000-000000000012';
export const NFD_NAME = 'e\u0301';

function p256Key(seed: number): string {
  const bytes = new Uint8Array(65);
  bytes[0] = 0x04;
  bytes.fill(seed, 1);
  return bytesToBase64Url(bytes);
}

export const MASTER_PUBLIC_KEY = bytesToBase64Url(new Uint8Array(32).fill(7));

export function certificate(deviceId = 'issuer-device'): DeviceCertificate {
  return {
    deviceId,
    devicePublicKey: 'd'.repeat(64),
    createdAt: 1,
    metadata: { name: 'issuer' },
    signature: bytesToBase64(new Uint8Array([1, 2, 3])),
  };
}

export function controllerGrant(): ControllerGrant {
  return {
    v: 1,
    grantId: 'grant-1',
    network: { id: NETWORK_ID, name: 'Home', masterPublicKey: MASTER_PUBLIC_KEY },
    subject: {
      id: CONTROLLER_ID,
      signPublicKey: p256Key(1),
      encPublicKey: p256Key(2),
      platform: 'ios',
      name: 'Phone',
    },
    issuer: { deviceId: 'issuer-device', certificateChain: [certificate()] },
    scope: ['access.approve', 'task.submit'],
    maxSecurityTier: 'high',
    issuedAt: 1,
    expiresAt: 2,
    nonce: 'nonce',
    sigAlg: 'Ed25519',
    signature: bytesToBase64(new Uint8Array([4, 5, 6])),
  };
}

export function accessRequestPayload(): AccessRequestPayload {
  return {
    v: 1,
    type: 'access',
    requestId: REQUEST_ID,
    device: { id: DEVICE_ID, publicKey: 'e'.repeat(64), name: 'Device', platform: 'macos' },
    response: {
      publicKey: p256Key(3),
      relayUrl: 'https://relay.example',
      topicId: 'device-response-topic',
      topicToken: 'topic-token-0123456789',
    },
    networkHint: { id: NETWORK_ID, name: 'Home' },
    nonce: 'nonce-0123456789',
    issuedAt: 1,
    expiresAt: 2,
    sigAlg: 'Ed25519',
    signature: 'signature',
  };
}

export function accessApproval(): AccessApproval {
  return {
    grantId: 'grant-1',
    requestHash: 'f'.repeat(64),
    decision: 'approve',
    tier: 'high',
    namespace: 'default',
    nonce: 'approval-nonce',
    ts: 1,
    sigAlg: 'P256-SHA256',
    signature: 'signature',
  };
}

export function validPayloads(): Record<EnvelopeKind, unknown> {
  const request = accessRequestPayload();
  const approval = accessApproval();
  const cert = certificate();
  return {
    'session.hello': {
      protocolVersion: 1,
      appVersion: '0.4.0',
      platform: 'ios',
      capabilities: ['pair.v1', 'task.submit.v1'],
      networkId: NETWORK_ID,
      sentAt: 1,
      serverTime: 2,
    },
    'session.ack': { ackId: uuidv4(), inReplyTo: uuidv4() },
    'pair.request': {
      sessionId: SESSION_ID,
      secret: 'secret',
      networkId: NETWORK_ID,
      masId: 'mas-1',
      controller: {
        id: CONTROLLER_ID,
        signPublicKey: p256Key(1),
        encPublicKey: p256Key(2),
        platform: 'ios',
        name: 'Phone',
        appVersion: '0.4.0',
        protocolVersion: 1,
      },
      controllerProof: { sigAlg: 'P256-SHA256', signature: 'signature' },
    },
    'pair.response': { sessionId: SESSION_ID, grant: controllerGrant() },
    'access.request': { request, approval },
    'access.granted': {
      requestId: REQUEST_ID,
      network: { id: NETWORK_ID, name: 'Home', masterPublicKey: MASTER_PUBLIC_KEY },
      namespace: 'default',
      tier: 'high',
      identity: { deviceId: DEVICE_ID, certificate: cert, certificateChain: [cert] },
      securityApproval: {
        approvalId: 'approval-1',
        nonce: 'security-nonce',
        initiator: DEVICE_ID,
        cosign: {
          v: 1,
          op: 'join',
          approver: 'issuer-device',
          approverCertificateChain: [cert],
          approvalId: 'approval-1',
          digest: 'digest',
          pairingCode: 'ABCD-EFGH',
          nonce: 'cosign-nonce',
          issuedAt: 1,
          expiresAt: 2,
          signature: 'signature',
        },
      },
      inviter: { deviceId: 'issuer-device', multiaddrs: ['/ip4/127.0.0.1/tcp/4001'] },
      issuedAt: 1,
    },
    'access.denied': { requestId: REQUEST_ID, reason: 'user-denied' },
    'access.list': { state: 'pending', limit: 50 },
    'access.list.response': {
      requests: [{ requestId: REQUEST_ID, state: 'pending', updatedAt: 1 }],
    },
    'access.status': { requestId: REQUEST_ID, state: 'pending', updatedAt: 1 },
    'task.submit': {
      clientRequestId: CLIENT_REQUEST_ID,
      intent: 'run the tests',
      capability: 'test',
      priority: 'normal',
      deadline: 10,
    },
    'task.accepted': { clientRequestId: CLIENT_REQUEST_ID, taskId: 'mob-abc', deduped: true },
    'task.update': { taskId: 'mob-abc', state: 'running', summary: 'running', updatedAt: 1 },
    'task.result': {
      taskId: 'mob-abc',
      state: 'succeeded',
      result: 'ok',
      artifacts: [{ name: 'out.txt', mimeType: 'text/plain', size: 2, ref: 'artifact-1' }],
      completedAt: 1,
    },
    'task.list': { state: 'running', since: 1, limit: 10 },
    'task.list.response': {
      tasks: [{
        taskId: 'mob-abc',
        clientRequestId: CLIENT_REQUEST_ID,
        state: 'running',
        intent: 'run the tests',
        updatedAt: 1,
      }],
    },
    'task.cancel': { taskId: 'mob-abc', reason: 'user cancelled' },
    'task.retry': { taskId: 'mob-abc', clientRequestId: CLIENT_REQUEST_ID },
    'mas.announce': {
      mas: {
        id: 'mas-1',
        signPublicKey: p256Key(4),
        encPublicKey: p256Key(5),
        relayUrls: ['https://relay.example'],
        topicId: 'mas-topic',
      },
      issuedAt: 1,
      signature: 'signature',
    },
    error: { code: 'BAD_REQUEST', message: 'bad', retryable: false, details: { reason: 'x' } },
  };
}

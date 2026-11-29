import {
  MobileError,
  base64UrlToBytes,
  canonicalJson,
  sha256Hex,
  utf8,
  type Envelope,
  type PairRequest,
  type PairResponse,
} from '@mebular/mobile-protocol';
import type { DaemonAdminClient, ControllerProof } from './daemon/client.js';
import type { PolicySnapshot } from './daemon/policy.js';
import type { ControllerStore } from './controllers.js';
import type { GrantVerifier } from './grants.js';
import { assertP256PublicKey } from './identity.js';

export interface PairingContext {
  envelope: Envelope;
  payload: PairRequest;
  policy: PolicySnapshot;
}

export class PairingService {
  constructor(
    private readonly daemon: DaemonAdminClient,
    private readonly grants: GrantVerifier,
    private readonly controllers: ControllerStore,
  ) {}

  async handle(context: PairingContext): Promise<{ grant: PairResponse['grant']; controllerId: string; sessionId: string }> {
    const { envelope, payload, policy } = context;
    if (envelope.from.role !== 'controller') throw new MobileError('AUTH_INVALID', 'pairing requires a controller envelope');
    if (payload === null || typeof payload !== 'object') throw new MobileError('BAD_REQUEST', 'invalid pairing request');
    if (typeof payload.sessionId !== 'string' || payload.sessionId.length === 0 || payload.sessionId.length > 128) {
      throw new MobileError('BAD_REQUEST', 'pairing sessionId is required');
    }
    if (typeof payload.secret !== 'string' || !isBase64UrlLength(payload.secret, 32)) {
      throw new MobileError('BAD_REQUEST', 'pairing secret must be 32 bytes base64url');
    }
    const controller = payload.controller;
    if (controller === null || typeof controller !== 'object') throw new MobileError('BAD_REQUEST', 'pairing controller is required');
    if (controller.protocolVersion !== 1) throw new MobileError('VERSION_UNSUPPORTED', 'controller protocol version is unsupported');
    if (controller.platform !== 'ios' && controller.platform !== 'android') {
      throw new MobileError('BAD_REQUEST', 'controller platform is invalid');
    }
    if (typeof controller.name !== 'string' || controller.name.trim().length === 0 || controller.name.length > 128) {
      throw new MobileError('BAD_REQUEST', 'controller name is invalid');
    }
    if (typeof controller.appVersion !== 'string' || controller.appVersion.length === 0 || controller.appVersion.length > 64) {
      throw new MobileError('BAD_REQUEST', 'controller appVersion is invalid');
    }
    if (controller.id !== envelope.from.id || controller.signPublicKey !== envelope.from.signPublicKey || controller.encPublicKey !== envelope.from.encPublicKey) {
      throw new MobileError('AUTH_INVALID', 'pairing controller does not match the envelope sender');
    }
    assertP256(controller.signPublicKey, 'controller.signPublicKey');
    assertP256(controller.encPublicKey, 'controller.encPublicKey');
    const expectedId = await sha256Hex(base64UrlToBytes(controller.signPublicKey));
    if (controller.id !== expectedId) throw new MobileError('AUTH_INVALID', 'controller id does not match its signing key');

    const controllerProof = await buildControllerProof(envelope, payload);

    const grant = await this.daemon.grantController({
      sessionId: payload.sessionId,
      secret: payload.secret,
      controller: {
        id: controller.id,
        signPublicKey: controller.signPublicKey,
        encPublicKey: controller.encPublicKey,
        platform: controller.platform,
        name: controller.name,
        appVersion: controller.appVersion,
        protocolVersion: 1,
      },
      controllerProof,
    });

    // Verify the daemon-issued grant before handing it to the phone. The MAS
    // never mints grants and never repairs an invalid one.
    const verified = await this.grants.verify(grant, envelope.from, policy);
    if (verified.subject.id !== controller.id || verified.subject.signPublicKey !== controller.signPublicKey) {
      throw new MobileError('AUTH_INVALID', 'daemon grant subject does not match the pairing controller');
    }
    if (verified.subject.encPublicKey !== controller.encPublicKey) {
      throw new MobileError('AUTH_INVALID', 'daemon grant encryption key does not match the pairing controller');
    }
    await this.controllers.upsert(verified);
    return { grant: verified, controllerId: verified.subject.id, sessionId: payload.sessionId };
  }
}

function isBase64UrlLength(value: string, length: number): boolean {
  try {
    return base64UrlToBytes(value).length === length;
  } catch {
    return false;
  }
}

async function buildControllerProof(envelope: Envelope, payload: PairRequest): Promise<ControllerProof> {
  const wireEnvelope: Record<string, unknown> = {
    v: envelope.v,
    id: envelope.id,
    kind: envelope.kind,
    from: envelope.from,
    to: envelope.to,
    seq: envelope.seq,
    ts: envelope.ts,
    nonce: envelope.nonce,
    enc: envelope.enc,
    ciphertext: envelope.ciphertext,
    ...(envelope.auth !== undefined ? { auth: envelope.auth } : {}),
    sigAlg: envelope.sigAlg,
    sig: envelope.sig,
  };
  const proof: ControllerProof = {
    v: 1,
    sessionId: payload.sessionId,
    controllerId: payload.controller.id,
    envelope: wireEnvelope,
  };
  const supplied = (payload as PairRequest & { controllerProof?: unknown }).controllerProof;
  if (supplied === undefined) return proof;
  if (supplied === null || typeof supplied !== 'object' || Array.isArray(supplied)) {
    throw new MobileError('AUTH_INVALID', 'controller proof is invalid');
  }
  const record = supplied as Record<string, unknown>;
  if (record.v !== 1 || record.sessionId !== payload.sessionId || record.controllerId !== payload.controller.id) {
    throw new MobileError('AUTH_INVALID', 'controller proof is not bound to this pairing session');
  }
  if (canonicalJson(record.envelope) !== canonicalJson(wireEnvelope)) {
    throw new MobileError('AUTH_INVALID', 'controller proof does not match the authenticated envelope');
  }
  return proof;
}

function assertP256(value: string, label: string): void {
  try {
    assertP256PublicKey(value, label);
  } catch {
    throw new MobileError('BAD_REQUEST', `${label} must be an uncompressed P-256 public key`);
  }
}

import { join } from 'node:path';
import {
  MobileError,
  accessRequestHash,
  base64UrlToBytes,
  hexToBytes,
  sha256Hex,
  utf8,
  verifyAccessApprovalSignature,
  verifyAccessRequestSignature,
  verifyDeviceCertificateChain,
  type AccessApproval,
  type AccessGranted,
  type AccessRequestMessage,
  type AccessRequestPayload,
  type AccessStatus,
  type ControllerGrant,
  type Envelope,
  type SecurityTier,
} from '@mebular/mobile-protocol';
import type { MasConfig } from './config.js';
import type { DaemonAdminClient } from './daemon/client.js';
import { requestJoin } from './daemon/client.js';
import type { PolicySnapshot } from './daemon/policy.js';
import type { GrantVerifier } from './grants.js';
import { isP256PublicKey, type MasIdentity, type NetworkIdentity } from './identity.js';
import type { OutboundMessage } from './outbound.js';
import type { AuditLog, ReplayGuard } from './state.js';
import { JsonStore } from './state.js';
import type { TransportRoute } from './transport/types.js';

export type AccessState = AccessStatus['state'];

export type DeliveredAccessGrant = AccessGranted & {
  /** Present for high-tier joins; the device uses it to declare the subscription. */
  securityApproval?: unknown;
};

interface AccessRecord {
  requestId: string;
  controllerId: string;
  grantId: string;
  requestHash: string;
  deviceId: string;
  devicePublicKey: string;
  responsePublicKey: string;
  deviceName: string;
  namespace: string;
  tier: SecurityTier;
  state: AccessState;
  reason?: 'user-denied' | 'expired' | 'policy';
  approvalNonce: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  route: TransportRoute;
  granted?: DeliveredAccessGrant;
}

interface AccessStateFile {
  v: 1;
  requests: Record<string, AccessRecord>;
}

class AccessStore {
  private readonly store: JsonStore<AccessStateFile>;

  constructor(stateDir: string) {
    this.store = new JsonStore<AccessStateFile>(join(stateDir, 'access.json'), () => ({ v: 1, requests: {} }));
  }

  async load(): Promise<void> {
    await this.store.load();
  }

  get(requestId: string): AccessRecord | null {
    return this.store.current.requests[requestId] ?? null;
  }

  async put(record: AccessRecord): Promise<void> {
    await this.store.update((state) => {
      state.requests[record.requestId] = record;
    });
  }

  list(controllerId: string, limit = 50): AccessRecord[] {
    return Object.values(this.store.current.requests)
      .filter((record) => record.controllerId === controllerId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  }

  async prune(now = Date.now(), retentionMs = 24 * 60 * 60_000): Promise<void> {
    await this.store.update((state) => {
      for (const [id, record] of Object.entries(state.requests)) {
        if (record.updatedAt + retentionMs < now) delete state.requests[id];
      }
    });
  }
}

export interface AccessContext {
  envelope: Envelope;
  payload: AccessRequestMessage;
  policy: PolicySnapshot;
  route: TransportRoute;
}

export interface AccessDependencies {
  config: MasConfig;
  network: NetworkIdentity;
  identity: MasIdentity;
  daemon: DaemonAdminClient;
  grants: GrantVerifier;
  replay: ReplayGuard;
  audit: AuditLog;
  now?: () => number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX32_RE = /^[0-9a-f]{64}$/i;

export function deriveAccessRequestId(request: AccessRequestPayload): Promise<string> {
  return sha256Hex(utf8(`${request.device.publicKey}:${request.nonce}`));
}

export function accessStatus(record: AccessRecord): AccessStatus {
  return {
    requestId: record.requestId,
    state: record.state,
    ...(record.reason !== undefined ? { reason: record.reason } : {}),
    updatedAt: record.updatedAt,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validNamespace(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 128 && !/[\u0000-\u001f/\\]/.test(value);
}

function isBase64UrlLength(value: unknown, length: number): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false;
  try {
    return base64UrlToBytes(value).length === length;
  } catch {
    return false;
  }
}

/** Network ingress for access requests. The device never selects a MAS or relay. */
export class AccessService {
  private readonly store: AccessStore;
  private readonly inflight = new Map<string, Promise<OutboundMessage[]>>();
  private readonly now: () => number;

  constructor(private readonly deps: AccessDependencies) {
    this.store = new AccessStore(deps.config.stateDir);
    this.now = deps.now ?? Date.now;
  }

  async load(): Promise<void> {
    await this.store.load();
  }

  async handle(context: AccessContext): Promise<OutboundMessage[]> {
    const now = this.now();
    const payload = context.payload;
    if (!isRecord(payload) || !isRecord(payload.request) || !isRecord(payload.approval)) {
      throw new MobileError('BAD_REQUEST', 'invalid access request message');
    }
    const request = payload.request as unknown as AccessRequestPayload;
    const approval = payload.approval as unknown as AccessApproval;
    await this.validateRequestShape(request);
    this.validateApprovalShape(approval);

    const verifiedGrant = await this.deps.grants.verify(context.envelope.auth?.grant, context.envelope.from, context.policy, {
      scope: 'access.approve',
      tier: approval.tier,
      now,
    });

    const requestHash = await accessRequestHash(request);
    if (approval.grantId !== verifiedGrant.grantId) {
      throw new MobileError('AUTH_INVALID', 'access approval is bound to a different controller grant');
    }
    if (approval.requestHash !== requestHash) {
      throw new MobileError('AUTH_INVALID', 'access approval does not match the device request');
    }
    const approvalFresh = Math.abs(now - approval.ts) <= this.deps.config.access.clockSkewMs
      && approval.ts >= request.issuedAt - this.deps.config.access.clockSkewMs
      && approval.ts <= now + 60_000;
    if (!approvalFresh) throw new MobileError('ACCESS_EXPIRED', 'access approval is outside the allowed time window');
    if (!(await verifyAccessApprovalSignature(approval, verifiedGrant))) {
      throw new MobileError('AUTH_INVALID', 'access approval signature is invalid');
    }

    const requestId = await deriveAccessRequestId(request);
    await this.deps.replay.checkApprovalNonce(verifiedGrant.grantId, approval.nonce, requestId);
    const existing = this.store.get(requestId);
    if (existing !== null && (existing.requestHash !== requestHash || existing.devicePublicKey !== request.device.publicKey)) {
      throw new MobileError('ACCESS_DENIED', 'access request id collision');
    }
    if (!(await verifyAccessRequestSignature(request))) {
      throw new MobileError('AUTH_INVALID', 'device access request signature is invalid');
    }

    const lockKey = requestId;
    const prior = this.inflight.get(lockKey);
    if (prior !== undefined) return prior;

    const operation = this.process({
      context,
      request,
      approval,
      grant: verifiedGrant,
      requestId,
      requestHash,
      now,
    }).finally(() => {
      this.inflight.delete(lockKey);
    });
    this.inflight.set(lockKey, operation);
    return operation;
  }

  async list(context: {
    envelope: Envelope;
    payload: Record<string, unknown>;
    policy: PolicySnapshot;
    route: TransportRoute;
  }): Promise<OutboundMessage[]> {
    const verified = await this.deps.grants.verify(context.envelope.auth?.grant, context.envelope.from, context.policy, {
      scope: 'access.approve',
      now: this.now(),
    });
    const records = this.store.list(verified.subject.id, 50).map((record) => ({
      ...accessStatus(record),
      deviceName: record.deviceName,
      tier: record.tier,
      namespace: record.namespace,
    }));
    await this.deps.audit.append({
      kind: 'access.list',
      result: 'ok',
      grantId: verified.grantId,
      controllerId: verified.subject.id,
    });
    return [{
      kind: 'session.ack',
      to: context.envelope.from,
      payload: { requests: records },
      route: context.route,
    }];
  }

  private async validateRequestShape(request: AccessRequestPayload): Promise<void> {
    if (request.v !== 1 || request.type !== 'access') throw new MobileError('BAD_REQUEST', 'invalid access request payload');
    if (!isRecord(request.device) || !isRecord(request.response)) throw new MobileError('BAD_REQUEST', 'invalid access request payload');
    if (typeof request.device.id !== 'string' || !HEX32_RE.test(request.device.id)) {
      throw new MobileError('BAD_REQUEST', 'access request device id must be sha256(device.publicKey)');
    }
    if (typeof request.device.publicKey !== 'string' || !HEX32_RE.test(request.device.publicKey)) {
      throw new MobileError('BAD_REQUEST', 'access request device public key must be 32-byte hex');
    }
    const expectedDeviceId = await sha256Hex(hexToBytes(request.device.publicKey));
    if (request.device.id.toLowerCase() !== expectedDeviceId) {
      throw new MobileError('BAD_REQUEST', 'access request device id does not match its public key');
    }
    if (typeof request.device.name !== 'string' || request.device.name.trim().length === 0 || request.device.name.length > 256) {
      throw new MobileError('BAD_REQUEST', 'access request device name is invalid');
    }
    if (typeof request.response.publicKey !== 'string' || !isP256PublicKey(request.response.publicKey)) {
      throw new MobileError('BAD_REQUEST', 'access response key must be an uncompressed P-256 ECDH key');
    }
    if (typeof request.response.relayUrl !== 'string') {
      throw new MobileError('BAD_REQUEST', 'access response relayUrl is invalid');
    }
    let relayUrl: URL;
    try {
      relayUrl = new URL(request.response.relayUrl);
    } catch {
      throw new MobileError('BAD_REQUEST', 'access response relayUrl is invalid');
    }
    if (relayUrl.username !== '' || relayUrl.password !== '') {
      throw new MobileError('BAD_REQUEST', 'access response relayUrl must not contain credentials');
    }
    const loopbackHost = relayUrl.hostname === 'localhost' || relayUrl.hostname === '127.0.0.1' || relayUrl.hostname === '::1';
    if (relayUrl.protocol !== 'https:' && !(relayUrl.protocol === 'http:' && loopbackHost)) {
      throw new MobileError('BAD_REQUEST', 'access response relayUrl must be https');
    }
    const configuredOrigins = this.deps.config.access.allowedRelayOrigins.length > 0
      ? this.deps.config.access.allowedRelayOrigins
      : this.deps.config.relay.urls.flatMap((value) => {
          try {
            return [new URL(value).origin];
          } catch {
            return [];
          }
        });
    if (configuredOrigins.length > 0 && !configuredOrigins.includes(relayUrl.origin)) {
      throw new MobileError('ACCESS_DENIED', 'access response relay is not in the configured allowlist');
    }
    if (typeof request.response.topicId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(request.response.topicId)) {
      throw new MobileError('BAD_REQUEST', 'access response topicId is invalid');
    }
    if (typeof request.nonce !== 'string' || !isBase64UrlLength(request.nonce, 16)) {
      throw new MobileError('BAD_REQUEST', 'access request nonce must be 16 bytes base64url');
    }
    if (!Number.isSafeInteger(request.issuedAt) || !Number.isSafeInteger(request.expiresAt) || request.expiresAt <= request.issuedAt) {
      throw new MobileError('BAD_REQUEST', 'access request timestamps are invalid');
    }
    if (request.expiresAt - request.issuedAt > this.deps.config.access.requestMaxTtlMs + this.deps.config.access.clockSkewMs) {
      throw new MobileError('BAD_REQUEST', 'access request TTL exceeds the configured maximum');
    }
    if (request.sigAlg !== 'Ed25519') throw new MobileError('VERSION_UNSUPPORTED', 'access request signature algorithm is unsupported');
    if (typeof request.signature !== 'string' || request.signature.length === 0) {
      throw new MobileError('BAD_REQUEST', 'access request signature is missing');
    }
  }

  private validateApprovalShape(approval: AccessApproval): void {
    if (typeof approval.grantId !== 'string' || approval.grantId.length === 0) {
      throw new MobileError('BAD_REQUEST', 'access approval grantId is invalid');
    }
    if (typeof approval.requestHash !== 'string' || !HEX32_RE.test(approval.requestHash)) {
      throw new MobileError('BAD_REQUEST', 'access approval requestHash is invalid');
    }
    if (approval.decision !== 'approve' && approval.decision !== 'deny') {
      throw new MobileError('BAD_REQUEST', 'access approval decision is invalid');
    }
    if (approval.tier !== 'low' && approval.tier !== 'medium' && approval.tier !== 'high') {
      throw new MobileError('BAD_REQUEST', 'access approval tier is invalid');
    }
    if (!validNamespace(approval.namespace)) throw new MobileError('BAD_REQUEST', 'access approval namespace is invalid');
    if (!isBase64UrlLength(approval.nonce, 16)) {
      throw new MobileError('BAD_REQUEST', 'access approval nonce must be 16 bytes base64url');
    }
    if (!Number.isSafeInteger(approval.ts) || approval.ts <= 0) {
      throw new MobileError('BAD_REQUEST', 'access approval timestamp is invalid');
    }
    if (approval.sigAlg !== 'P256-SHA256') {
      throw new MobileError('VERSION_UNSUPPORTED', 'access approval signature algorithm is unsupported');
    }
    if (typeof approval.signature !== 'string' || approval.signature.length === 0) {
      throw new MobileError('BAD_REQUEST', 'access approval signature is missing');
    }
  }

  private async process(input: {
    context: AccessContext;
    request: AccessRequestPayload;
    approval: AccessApproval;
    grant: ControllerGrant;
    requestId: string;
    requestHash: string;
    now: number;
  }): Promise<OutboundMessage[]> {
    const { context, request, approval, grant, requestId, requestHash, now } = input;
    const deviceRoute: TransportRoute = {
      relayUrl: new URL(request.response.relayUrl).origin,
      topicId: request.response.topicId,
    };
    const existing = this.store.get(requestId);
    if (existing !== null) {
      if (existing.state === 'denied') {
        return this.deniedOutbound(existing, context, deviceRoute);
      }
      if (existing.state === 'issued' && existing.granted !== undefined) {
        await this.deps.audit.append({
          kind: 'access.request',
          result: 'ok',
          code: 'IDEMPOTENT',
          requestId,
          grantId: grant.grantId,
          controllerId: grant.subject.id,
        });
        return [
          {
            kind: 'access.granted',
            to: this.deviceParty(request),
            payload: existing.granted,
            route: deviceRoute,
          },
          this.ack(context, existing),
        ];
      }
    }

    if (request.networkHint?.id !== undefined && request.networkHint.id !== this.deps.network.id) {
      const record = this.record(input, 'denied', 'policy');
      await this.store.put(record);
      return this.deniedOutbound(record, context, deviceRoute);
    }
    const requestExpired = request.expiresAt <= now || request.issuedAt > now + this.deps.config.access.clockSkewMs;
    if (requestExpired) {
      const record = this.record(input, 'denied', 'expired');
      await this.store.put(record);
      return this.deniedOutbound(record, context, deviceRoute);
    }

    if (approval.decision === 'deny') {
      const record = this.record(input, 'denied', 'user-denied');
      await this.store.put(record);
      await this.deps.audit.append({
        kind: 'access.request',
        result: 'denied',
        code: 'USER_DENIED',
        requestId,
        grantId: grant.grantId,
        controllerId: grant.subject.id,
      });
      return this.deniedOutbound(record, context, deviceRoute);
    }

    const pending = this.record(input, 'pending');
    await this.store.put(pending);
    const needsApproval = approval.tier === 'high' || context.policy.level === 'high';
    let approvalId: string | undefined;
    try {
      if (needsApproval) {
        const created = await this.deps.daemon.createJoinApproval({
          namespace: approval.namespace,
          initiator: request.device.id,
          device: { id: request.device.id, publicKey: request.device.publicKey },
          request,
          approval,
          grant,
          note: 'mobile access',
        });
        approvalId = created.approvalId;
        try {
          await this.deps.daemon.approveJoinApproval(created.approvalId);
        } catch (error) {
          await this.deps.daemon.denyJoinApproval(created.approvalId);
          throw error;
        }
      }

      const ttlMs = Math.max(10_000, Math.min(this.deps.config.access.inviteTtlMs, request.expiresAt - now));
      const invite = await this.deps.daemon.createInvite({
        namespace: approval.namespace,
        ttlMs,
        ...(approvalId !== undefined ? { approvalId } : {}),
      });
      const joined = await requestJoin({
        endpoint: invite.endpoint,
        token: invite.token,
        deviceId: request.device.id,
        devicePublicKeyHex: request.device.publicKey,
      });
      if (joined.namespace !== approval.namespace) {
        throw new MobileError('ACCESS_DENIED', 'join service issued a certificate for a different namespace');
      }
      if (
        joined.certificate.deviceId !== request.device.id
        || joined.certificate.devicePublicKey.toLowerCase() !== request.device.publicKey.toLowerCase()
      ) {
        throw new MobileError('ACCESS_DENIED', 'join service certificate does not match the access request');
      }
      if (!(await verifyDeviceCertificateChain(joined.chain, this.deps.network.masterPublicKey))) {
        throw new MobileError('ACCESS_DENIED', 'join service returned an untrusted certificate chain');
      }
      if (needsApproval) {
        const securityApproval = joined.securityApproval;
        if (
          securityApproval === undefined
          || securityApproval.approvalId !== approvalId
          || typeof securityApproval.nonce !== 'string'
          || securityApproval.nonce.length === 0
          || securityApproval.initiator !== request.device.id
          || securityApproval.cosign === undefined
        ) {
          throw new MobileError(
            'ACCESS_DENIED',
            'join service did not return the high-tier security approval (approvalId, nonce, initiator, cosign)',
          );
        }
      }

      const granted: DeliveredAccessGrant = {
        requestId,
        network: {
          id: this.deps.network.id,
          name: this.deps.network.name,
          masterPublicKey: this.deps.network.masterPublicKey,
        },
        namespace: joined.namespace,
        identity: {
          deviceId: joined.certificate.deviceId,
          certificate: joined.certificate,
          certificateChain: joined.chain,
        },
        inviter: {
          deviceId: joined.inviterDeviceId,
          multiaddrs: joined.inviterMultiaddrs,
        },
        issuedAt: now,
        ...(joined.securityApproval !== undefined ? { securityApproval: joined.securityApproval } : {}),
      };
      const issued = this.record(input, 'issued');
      issued.granted = granted;
      await this.store.put(issued);
      await this.deps.audit.append({
        kind: 'access.request',
        result: 'ok',
        code: 'ISSUED',
        requestId,
        grantId: grant.grantId,
        controllerId: grant.subject.id,
        ...(approvalId !== undefined ? { approvalId } : {}),
      });
      return [
        {
          kind: 'access.granted',
          to: this.deviceParty(request),
          payload: granted,
          route: deviceRoute,
        },
        this.ack(context, issued),
      ];
    } catch (error) {
      const failed = this.record(input, 'failed');
      await this.store.put(failed);
      await this.deps.audit.append({
        kind: 'access.request',
        result: 'error',
        code: 'ACCESS_FAILED',
        requestId,
        grantId: grant.grantId,
        controllerId: grant.subject.id,
      });
      throw error;
    }
  }

  private record(
    input: { context: AccessContext; request: AccessRequestPayload; approval: AccessApproval; grant: ControllerGrant; requestId: string; requestHash: string; now: number },
    state: AccessState,
    reason?: AccessRecord['reason'],
  ): AccessRecord {
    const existing = this.store.get(input.requestId);
    return {
      requestId: input.requestId,
      controllerId: input.grant.subject.id,
      grantId: input.grant.grantId,
      requestHash: input.requestHash,
      deviceId: input.request.device.id,
      devicePublicKey: input.request.device.publicKey,
      responsePublicKey: input.request.response.publicKey,
      deviceName: input.request.device.name,
      namespace: input.approval.namespace,
      tier: input.approval.tier,
      state,
      ...(reason !== undefined ? { reason } : {}),
      approvalNonce: input.approval.nonce,
      createdAt: existing?.createdAt ?? input.now,
      updatedAt: input.now,
      expiresAt: input.request.expiresAt,
      route: {
        relayUrl: new URL(input.request.response.relayUrl).origin,
        topicId: input.request.response.topicId,
      },
      ...(existing?.granted !== undefined ? { granted: existing.granted } : {}),
    };
  }

  private deniedOutbound(
    record: AccessRecord,
    context: AccessContext,
    deviceRoute: TransportRoute,
  ): OutboundMessage[] {
    return [
      {
        kind: 'access.denied',
        to: this.devicePartyFromRecord(record),
        payload: { requestId: record.requestId, reason: record.reason ?? 'policy' },
        route: deviceRoute,
      },
      this.ack(context, record),
    ];
  }

  private ack(context: AccessContext, record: AccessRecord): OutboundMessage {
    return {
      kind: 'session.ack',
      to: context.envelope.from,
      payload: accessStatus(record),
      route: context.route,
    };
  }

  private deviceParty(request: AccessRequestPayload): import('@mebular/mobile-protocol').PartyRef {
    return {
      role: 'device',
      id: request.device.id,
      signPublicKey: request.device.publicKey,
      encPublicKey: request.response.publicKey,
    };
  }

  private devicePartyFromRecord(record: AccessRecord): import('@mebular/mobile-protocol').PartyRef {
    return {
      role: 'device',
      id: record.deviceId,
      signPublicKey: record.devicePublicKey,
      encPublicKey: record.responsePublicKey,
    };
  }
}

export { UUID_RE };

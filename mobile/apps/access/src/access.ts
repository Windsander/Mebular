import { join } from 'node:path';
import {
  MobileError,
  accessRequestHash,
  base64UrlToBytes,
  tierAtMost,
  validateAccessRequestPayload,
  verifyAccessApproval,
  verifyAccessApprovalSignature,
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
import type { PolicySnapshot } from './daemon/policy.js';
import type { GrantVerifier } from './grants.js';
import type { MasIdentity, NetworkIdentity } from './identity.js';
import type { OutboundMessage } from './outbound.js';
import type { AuditLog, ReplayGuard } from './state.js';
import { JsonStore } from './state.js';
import type { TransportRoute } from './transport/types.js';

export type AccessState = AccessStatus['state'];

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
  granted?: AccessGranted;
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

  private static key(controllerId: string, requestId: string): string {
    return `${controllerId}\u0000${requestId}`;
  }

  get(controllerId: string, requestId: string): AccessRecord | null {
    return this.store.current.requests[AccessStore.key(controllerId, requestId)] ?? null;
  }

  async put(record: AccessRecord): Promise<void> {
    await this.store.update((state) => {
      state.requests[AccessStore.key(record.controllerId, record.requestId)] = record;
    });
  }

  list(controllerId: string, limit = 50): AccessRecord[] {
    return Object.values(this.store.current.requests)
      .filter((record) => record.controllerId === controllerId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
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
    this.validateApprovalBasics(approval);

    let requestExpired = false;
    try {
      await validateAccessRequestPayload(request, now);
    } catch (error) {
      if ((error as { code?: string }).code === 'ACCESS_EXPIRED') {
        try {
          // Re-run at issuedAt so shape/signature are still checked; expiry is
          // handled explicitly so the device receives access.denied{expired}.
          await validateAccessRequestPayload(request, request.issuedAt);
          requestExpired = true;
        } catch (shapeError) {
          throw shapeError instanceof MobileError ? shapeError : new MobileError('BAD_REQUEST', 'invalid access request');
        }
      } else if (error instanceof MobileError) {
        throw error;
      } else {
        throw new MobileError('BAD_REQUEST', 'invalid access request');
      }
    }

    const relayUrl = this.validateRelay(request);
    const verifiedGrant = await this.deps.grants.verify(context.envelope.auth?.grant, context.envelope.from, context.policy, {
      scope: 'access.approve',
      tier: approval.tier,
      now,
    });

    const requestHash = await accessRequestHash(request);
    if (approval.decision === 'approve') {
      await verifyAccessApproval(approval, request, verifiedGrant, {
        now,
        requiredTier: context.policy.level,
        allowedNamespace: (namespace) => namespace === this.deps.config.access.namespace,
      });
    } else {
      await this.verifyDenyApproval(approval, requestHash, verifiedGrant, now);
    }

    const requestId = request.requestId;
    const controllerId = verifiedGrant.subject.id;
    const requestKey = `${controllerId}\u0000${requestId}`;
    await this.deps.replay.checkApprovalNonce(verifiedGrant.grantId, approval.nonce, requestId);
    const existing = this.store.get(controllerId, requestId);
    if (existing !== null && (existing.requestHash !== requestHash || existing.devicePublicKey !== request.device.publicKey)) {
      throw new MobileError('ACCESS_DENIED', 'access request id collision');
    }

    const prior = this.inflight.get(requestKey);
    if (prior !== undefined) return prior;
    const operation = this.process({
      context,
      request,
      approval,
      grant: verifiedGrant,
      requestId,
      requestHash,
      relayUrl,
      requestExpired,
      now,
    }).finally(() => {
      this.inflight.delete(requestKey);
    });
    this.inflight.set(requestKey, operation);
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
    const state = typeof context.payload.state === 'string' ? context.payload.state : undefined;
    const limit = typeof context.payload.limit === 'number' && Number.isSafeInteger(context.payload.limit)
      ? Math.min(Math.max(context.payload.limit, 1), 50)
      : 50;
    const requests = this.store.list(verified.subject.id, limit)
      .filter((record) => state === undefined || record.state === state)
      .map(accessStatus);
    await this.deps.audit.append({
      kind: 'access.list',
      result: 'ok',
      grantId: verified.grantId,
      controllerId: verified.subject.id,
    });
    return [{
      kind: 'access.list.response',
      to: context.envelope.from,
      payload: { requests },
      route: context.route,
    }];
  }

  private validateApprovalBasics(approval: AccessApproval): void {
    if (approval.decision !== 'approve' && approval.decision !== 'deny') {
      throw new MobileError('BAD_REQUEST', 'access approval decision is invalid');
    }
    if (approval.tier !== 'low' && approval.tier !== 'medium' && approval.tier !== 'high') {
      throw new MobileError('BAD_REQUEST', 'access approval tier is invalid');
    }
    if (!validNamespace(approval.namespace)) throw new MobileError('BAD_REQUEST', 'access approval namespace is invalid');
  }

  private async verifyDenyApproval(
    approval: AccessApproval,
    requestHash: string,
    grant: ControllerGrant,
    now: number,
  ): Promise<void> {
    if (approval.decision !== 'deny') throw new MobileError('ACCESS_DENIED', 'approval decision is not deny');
    if (approval.grantId !== grant.grantId) throw new MobileError('AUTH_INVALID', 'approval grantId does not match');
    if (approval.requestHash !== requestHash) throw new MobileError('AUTH_INVALID', 'approval requestHash does not match');
    if (!tierAtMost(approval.tier, grant.maxSecurityTier)) {
      throw new MobileError('TIER_DENIED', 'approval tier exceeds grant');
    }
    if (!isBase64UrlLength(approval.nonce, 16)) throw new MobileError('BAD_REQUEST', 'approval nonce must be 16 bytes');
    if (!Number.isSafeInteger(approval.ts) || Math.abs(now - approval.ts) > 60_000) {
      throw new MobileError('AUTH_INVALID', 'approval timestamp is outside the allowed window');
    }
    if (!(await verifyAccessApprovalSignature(approval, grant))) {
      throw new MobileError('AUTH_INVALID', 'approval signature is invalid');
    }
  }

  private validateRelay(request: AccessRequestPayload): string {
    const relayUrl = new URL(request.response.relayUrl);
    const configuredOrigins = this.deps.config.access.allowedRelayOrigins.length > 0
      ? this.deps.config.access.allowedRelayOrigins
      : this.deps.config.relay.urls.flatMap((value) => {
          try {
            return [new URL(value).origin];
          } catch {
            return [];
          }
        });
    if (configuredOrigins.length > 0) {
      if (!configuredOrigins.includes(relayUrl.origin)) {
        throw new MobileError('ACCESS_DENIED', 'access response relay is not in the configured allowlist');
      }
      return relayUrl.origin;
    }
    if (this.deps.config.relay.token !== undefined) {
      throw new MobileError('ACCESS_DENIED', 'access response relay requires an explicit allowlist when a relay token is configured');
    }
    const hostname = relayUrl.hostname.toLowerCase();
    if (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '[::1]' && hostname !== '::1') {
      throw new MobileError('ACCESS_DENIED', 'access response relay must be loopback when no allowlist is configured');
    }
    return relayUrl.origin;
  }

  private async process(input: {
    context: AccessContext;
    request: AccessRequestPayload;
    approval: AccessApproval;
    grant: ControllerGrant;
    requestId: string;
    requestHash: string;
    relayUrl: string;
    requestExpired: boolean;
    now: number;
  }): Promise<OutboundMessage[]> {
    const { context, request, approval, grant, requestId, requestHash, relayUrl, requestExpired, now } = input;
    const deviceRoute: TransportRoute = { relayUrl, topicId: request.response.topicId };
    const existing = this.store.get(grant.subject.id, requestId);
    if (existing !== null) {
      if (existing.state === 'denied') return this.deniedOutbound(existing, context, deviceRoute);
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
          this.statusMessage(context, existing),
        ];
      }
    }

    if (request.networkHint?.id !== undefined && request.networkHint.id !== this.deps.network.id) {
      const record = this.record(input, 'denied', 'policy');
      await this.store.put(record);
      return this.deniedOutbound(record, context, deviceRoute);
    }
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
    try {
      const result = await this.deps.daemon.mobileAccess({
        grant,
        request,
        approval,
        namespace: approval.namespace,
        tier: approval.tier,
      });
      if (result.requestId !== requestId) throw new MobileError('ACCESS_DENIED', 'daemon returned a different access request id');
      if (result.namespace !== approval.namespace) {
        throw new MobileError('ACCESS_DENIED', 'daemon issued a certificate for a different namespace');
      }
      if (result.identity.deviceId !== request.device.id) {
        throw new MobileError('ACCESS_DENIED', 'daemon identity does not match the access request device');
      }
      if (
        result.identity.certificate.deviceId !== request.device.id
        || result.identity.certificate.devicePublicKey.toLowerCase() !== request.device.publicKey.toLowerCase()
      ) {
        throw new MobileError('ACCESS_DENIED', 'daemon certificate does not match the access request device');
      }
      if (!(await verifyDeviceCertificateChain(result.identity.certificateChain, this.deps.network.masterPublicKey))) {
        throw new MobileError('ACCESS_DENIED', 'daemon returned an untrusted certificate chain');
      }
      if (result.inviter === undefined) {
        throw new MobileError('ACCESS_DENIED', 'daemon did not return the inviter identity');
      }
      const needsApproval = approval.tier === 'high' || context.policy.level === 'high';
      if (needsApproval) {
        const securityApproval = result.securityApproval;
        if (
          securityApproval === undefined
          || typeof securityApproval.approvalId !== 'string'
          || securityApproval.approvalId.length === 0
          || typeof securityApproval.nonce !== 'string'
          || securityApproval.nonce.length === 0
          || securityApproval.initiator !== request.device.id
          || securityApproval.cosign === null
          || typeof securityApproval.cosign !== 'object'
          || Array.isArray(securityApproval.cosign)
          || Object.keys(securityApproval.cosign).length === 0
        ) {
          throw new MobileError(
            'ACCESS_DENIED',
            'daemon did not return the high-tier security approval (approvalId, nonce, initiator, cosign)',
          );
        }
      }
      const granted: AccessGranted = {
        requestId,
        network: {
          id: this.deps.network.id,
          name: this.deps.network.name,
          masterPublicKey: this.deps.network.masterPublicKey,
        },
        namespace: result.namespace,
        tier: approval.tier,
        identity: {
          deviceId: result.identity.deviceId,
          certificate: result.identity.certificate,
          certificateChain: result.identity.certificateChain,
        },
        inviter: result.inviter,
        issuedAt: now,
        ...(result.securityApproval !== undefined ? { securityApproval: result.securityApproval } : {}),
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
      });
      return [
        {
          kind: 'access.granted',
          to: this.deviceParty(request),
          payload: granted,
          route: deviceRoute,
        },
        this.statusMessage(context, issued),
      ];
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === 'ACCESS_DENIED' || code === 'ACCESS_EXPIRED') {
        const denied = this.record(input, 'denied', code === 'ACCESS_EXPIRED' ? 'expired' : 'policy');
        await this.store.put(denied);
        await this.deps.audit.append({
          kind: 'access.request',
          result: 'denied',
          code,
          requestId,
          grantId: grant.grantId,
          controllerId: grant.subject.id,
        });
        return this.deniedOutbound(denied, context, deviceRoute);
      }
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
    input: {
      request: AccessRequestPayload;
      approval: AccessApproval;
      grant: ControllerGrant;
      requestId: string;
      requestHash: string;
      now: number;
    },
    state: AccessState,
    reason?: AccessRecord['reason'],
  ): AccessRecord {
    const existing = this.store.get(input.grant.subject.id, input.requestId);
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

  private deniedOutbound(record: AccessRecord, context: AccessContext, deviceRoute: TransportRoute): OutboundMessage[] {
    return [
      {
        kind: 'access.denied',
        to: this.devicePartyFromRecord(record),
        payload: { requestId: record.requestId, reason: record.reason ?? 'policy' },
        route: deviceRoute,
      },
      this.statusMessage(context, record),
    ];
  }

  private statusMessage(context: AccessContext, record: AccessRecord): OutboundMessage {
    return {
      kind: 'access.status',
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

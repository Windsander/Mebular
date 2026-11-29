import type { AccessApproval, AccessRequestPayload, ControllerGrant } from '@mebular/mobile-protocol';
import { MobileError } from '@mebular/mobile-protocol';
import { DaemonHttpError, DaemonHttpClient } from './http.js';
import { internal } from '../errors.js';

export interface DaemonController {
  id: string;
  signPublicKey: string;
  encPublicKey: string;
  platform: 'ios' | 'android';
  name: string;
  appVersion: string;
  protocolVersion: 1;
}

export interface ControllerProof {
  v: 1;
  sessionId: string;
  controllerId: string;
  envelope: Record<string, unknown>;
}

export interface GrantControllerInput {
  sessionId: string;
  secret: string;
  controller: DaemonController;
  controllerProof: ControllerProof;
}

export interface SecurityApproval {
  approvalId: string;
  op: 'join' | 'kick' | 'tier' | 'restore';
  decision: 'request' | 'approve' | 'deny';
  namespace?: string;
  initiator?: string;
  nonce?: string;
  cosign?: Record<string, unknown>;
  expiresAt?: number;
}

export interface InviteResult {
  token: string;
  endpoint: string;
  namespace: string;
  expiresAt?: number;
  securityApproval?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Calls the additive main endpoints. PR1 is not merged in this branch, so a
 * missing controller grant endpoint is reported as a capability error; the MAS
 * never mints a ControllerGrant itself.
 */
export class DaemonAdminClient {
  constructor(readonly http: DaemonHttpClient) {}

  async grantController(input: GrantControllerInput): Promise<ControllerGrant> {
    try {
      const body = await this.http.postAdmin<unknown>('/admin/api/controllers/grant', {
        sessionId: input.sessionId,
        secret: input.secret,
        controller: input.controller,
        controllerProof: input.controllerProof,
      });
      const grant = isRecord(body) && isRecord(body.grant) ? body.grant : body;
      if (!isRecord(grant)) throw internal('daemon returned no controller grant');
      return grant as unknown as ControllerGrant;
    } catch (error) {
      if (error instanceof DaemonHttpError && error.notFound) {
        throw internal(
          'daemon does not expose the controller grant endpoint (requires additive main PR 1); pairing cannot complete',
          { details: { capability: 'controller.grant', httpStatus: error.status } },
        );
      }
      if (error instanceof DaemonHttpError) {
        const code = error.code ?? '';
        if (/pairing_expired/i.test(code)) throw new MobileError('PAIRING_EXPIRED', 'pairing session expired');
        if (/pairing_consumed|consumed/i.test(code)) throw new MobileError('PAIRING_CONSUMED', 'pairing session already consumed');
        if (/pairing_secret|secret_invalid|invalid_secret/i.test(code)) {
          throw new MobileError('PAIRING_SECRET_INVALID', 'pairing secret is invalid');
        }
        if (error.status === 410) throw new MobileError('PAIRING_EXPIRED', 'pairing session expired');
        throw internal('daemon rejected the pairing session', {
          details: { capability: 'controller.grant', httpStatus: error.status },
        });
      }
      throw error;
    }
  }

  async createJoinApproval(input: {
    namespace: string;
    initiator: string;
    device: { id: string; publicKey: string };
    request: AccessRequestPayload;
    approval: AccessApproval;
    grant: ControllerGrant;
    note?: string;
  }): Promise<SecurityApproval> {
    try {
      const body = await this.http.postAdmin<unknown>('/admin/api/security/approvals', {
        op: 'join',
        namespace: input.namespace,
        // PR1: join approvals accept an optional initiator. It is the new
        // device's id, not the local daemon identity, so the daemon can approve
        // without tripping the existing self-approval guard.
        initiator: input.initiator,
        // The daemon must validate the phone's approval before cosigning. The
        // MAS forwards the signed approval, the device request, and the public
        // controller grant; it never fabricates an approval or a cosign.
        device: input.device,
        deviceRequest: input.request,
        accessApproval: input.approval,
        controllerGrant: input.grant,
        requestHash: input.approval.requestHash,
        ...(input.note !== undefined ? { note: input.note } : {}),
      });
      if (!isRecord(body) || typeof body.approvalId !== 'string') {
        throw internal('daemon returned an invalid security approval');
      }
      return body as unknown as SecurityApproval;
    } catch (error) {
      if (error instanceof DaemonHttpError) {
        throw internal('daemon security approval request failed', {
          details: { capability: 'security.approval', httpStatus: error.status },
        });
      }
      throw error;
    }
  }

  async approveJoinApproval(approvalId: string): Promise<void> {
    try {
      await this.http.postAdmin(`/admin/api/security/approvals/${encodeURIComponent(approvalId)}/approve`, {});
    } catch (error) {
      if (error instanceof DaemonHttpError && (error.code === 'self_approval' || error.status === 403)) {
        throw new MobileError(
          'ACCESS_DENIED',
          'daemon security policy rejects self-approval for high-tier access; a second approver is required',
          { details: { capability: 'security.approval', httpStatus: error.status } },
        );
      }
      if (error instanceof DaemonHttpError) {
        throw internal('daemon security approval failed', {
          details: { capability: 'security.approval', httpStatus: error.status },
        });
      }
      throw error;
    }
  }

  async denyJoinApproval(approvalId: string): Promise<void> {
    try {
      await this.http.postAdmin(`/admin/api/security/approvals/${encodeURIComponent(approvalId)}/deny`, {});
    } catch {
      // best effort: denial must not be undone by a failed audit write here
    }
  }

  async createInvite(input: {
    namespace: string;
    ttlMs: number;
    approvalId?: string;
  }): Promise<InviteResult> {
    try {
      const body = await this.http.postAdmin<unknown>('/admin/api/invite', {
        namespace: input.namespace,
        ttlMs: input.ttlMs,
        ...(input.approvalId !== undefined ? { approvalId: input.approvalId } : {}),
      });
      if (!isRecord(body) || typeof body.token !== 'string' || typeof body.endpoint !== 'string') {
        throw internal('daemon returned an invalid join invite');
      }
      return {
        token: body.token,
        endpoint: body.endpoint,
        namespace: typeof body.namespace === 'string' ? body.namespace : input.namespace,
        ...(typeof body.expiresAt === 'number' ? { expiresAt: body.expiresAt } : {}),
        ...(body.securityApproval !== undefined ? { securityApproval: body.securityApproval } : {}),
      };
    } catch (error) {
      if (error instanceof DaemonHttpError) {
        throw internal('daemon invite generation failed', {
          details: { capability: 'invite', httpStatus: error.status },
        });
      }
      throw error;
    }
  }
}

export interface JoinSecurityApproval {
  approvalId: string;
  nonce: string;
  initiator?: string;
  cosign?: Record<string, unknown>;
}

export async function requestJoin(input: {
  endpoint: string;
  token: string;
  deviceId: string;
  devicePublicKeyHex: string;
  timeoutMs?: number;
}): Promise<{
  certificate: import('@mebular/mobile-protocol').DeviceCertificate;
  chain: import('@mebular/mobile-protocol').DeviceCertificate[];
  namespace: string;
  inviterDeviceId: string;
  inviterMultiaddrs: string[];
  securityApproval?: JoinSecurityApproval;
}> {
  const url = new URL('/mebular/join', input.endpoint);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 15_000);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: input.token,
        deviceId: input.deviceId,
        devicePublicKey: input.devicePublicKeyHex,
      }),
      signal: controller.signal,
    });
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
    if (response.status !== 200 || !isRecord(parsed) || parsed.ok !== true) {
      throw internal('local join service rejected the invite', {
        details: { capability: 'join.request', httpStatus: response.status },
      });
    }
    if (
      !isRecord(parsed.certificate)
      || !Array.isArray(parsed.chain)
      || typeof parsed.namespace !== 'string'
      || typeof parsed.inviterDeviceId !== 'string'
    ) {
      throw internal('local join service returned an invalid certificate');
    }
    return {
      certificate: parsed.certificate as unknown as import('@mebular/mobile-protocol').DeviceCertificate,
      chain: parsed.chain as unknown as import('@mebular/mobile-protocol').DeviceCertificate[],
      namespace: parsed.namespace,
      inviterDeviceId: parsed.inviterDeviceId,
      inviterMultiaddrs: Array.isArray(parsed.inviterMultiaddrs)
        ? parsed.inviterMultiaddrs.filter((entry): entry is string => typeof entry === 'string')
        : [],
      ...(isRecord(parsed.securityApproval)
        && typeof parsed.securityApproval.approvalId === 'string'
        && typeof parsed.securityApproval.nonce === 'string'
        ? {
            securityApproval: {
              approvalId: parsed.securityApproval.approvalId,
              nonce: parsed.securityApproval.nonce,
              ...(typeof parsed.securityApproval.initiator === 'string'
                ? { initiator: parsed.securityApproval.initiator }
                : {}),
              ...(isRecord(parsed.securityApproval.cosign)
                ? { cosign: parsed.securityApproval.cosign }
                : {}),
            } satisfies JoinSecurityApproval,
          }
        : {}),
    };
  } catch (error) {
    if (error instanceof MobileError) throw error;
    if ((error as Error).name === 'AbortError') throw internal('local join service timed out', { retryable: true });
    throw internal('local join service unavailable', { retryable: true });
  } finally {
    clearTimeout(timer);
  }
}

import type {
  AccessApproval,
  AccessRequestPayload,
  ControllerGrant,
  DeviceCertificate,
  JoinCosignProof,
  JoinSecurityApproval,
} from '@mebular/mobile-protocol';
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

export interface GrantControllerInput {
  sessionId: string;
  secret: string;
  networkId: string;
  masId: string;
  controller: DaemonController;
  controllerProof: {
    sigAlg: 'P256-SHA256';
    signature: string;
  };
}

export interface MobileAccessIdentity {
  deviceId: string;
  certificate: DeviceCertificate;
  certificateChain: DeviceCertificate[];
}

export type MobileAccessSecurityApproval = JoinSecurityApproval;

export interface MobileAccessResult {
  requestId: string;
  namespace: string;
  identity: MobileAccessIdentity;
  securityApproval?: MobileAccessSecurityApproval;
  inviter?: { deviceId: string; multiaddrs: string[] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Calls the additive main controller endpoints. PR1/PR3 own the implementation;
 * the MAS never mints grants/approvals/certificates itself and holds no full
 * admin credential.
 */
export class DaemonAdminClient {
  constructor(readonly http: DaemonHttpClient) {}

  async grantController(input: GrantControllerInput): Promise<ControllerGrant> {
    try {
      const body = await this.http.postController<unknown>('/admin/api/controllers/grant', {
        sessionId: input.sessionId,
        secret: input.secret,
        networkId: input.networkId,
        masId: input.masId,
        controller: input.controller,
        controllerProof: input.controllerProof,
      });
      const grant = isRecord(body) && isRecord(body.grant) ? body.grant : body;
      if (!isRecord(grant)) throw internal('daemon returned no controller grant');
      return grant as unknown as ControllerGrant;
    } catch (error) {
      if (error instanceof DaemonHttpError && error.notFound) {
        throw new MobileError(
          'CAPABILITY_MISSING',
          'daemon does not expose the controller grant endpoint (requires additive main PR 1)',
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
        if (error.status === 401 || error.status === 403) {
          throw internal('daemon rejected the controller credential', {
            details: { capability: 'controller.grant', httpStatus: error.status },
          });
        }
        throw internal('daemon rejected the pairing session', {
          details: { capability: 'controller.grant', httpStatus: error.status },
        });
      }
      throw error;
    }
  }

  async mobileAccess(input: {
    grant: ControllerGrant;
    request: AccessRequestPayload;
    approval: AccessApproval;
    namespace: string;
    tier: AccessApproval['tier'];
  }): Promise<MobileAccessResult> {
    try {
      const body = await this.http.postController<unknown>('/admin/api/controllers/mobile-access', {
        grant: input.grant,
        request: input.request,
        approval: input.approval,
        namespace: input.namespace,
        tier: input.tier,
      });
      if (!isRecord(body) || !isRecord(body.identity)) throw internal('daemon returned an invalid access identity');
      const identity = body.identity as Record<string, unknown>;
      if (
        typeof identity.deviceId !== 'string'
        || !isRecord(identity.certificate)
        || !Array.isArray(identity.certificateChain)
      ) {
        throw internal('daemon returned an invalid access identity');
      }
      const requestId = typeof body.requestId === 'string' ? body.requestId : input.request.requestId;
      const namespace = typeof body.namespace === 'string' ? body.namespace : input.namespace;
      const inviter = isRecord(body.inviter)
        && typeof body.inviter.deviceId === 'string'
        && Array.isArray(body.inviter.multiaddrs)
        ? {
            deviceId: body.inviter.deviceId,
            multiaddrs: body.inviter.multiaddrs.filter((entry): entry is string => typeof entry === 'string'),
          }
        : undefined;
      const rawApproval = body.securityApproval;
      let cosign: JoinCosignProof | undefined;
      if (isRecord(rawApproval) && isRecord(rawApproval.cosign)
        && rawApproval.cosign.v === 1
        && rawApproval.cosign.op === 'join'
        && typeof rawApproval.cosign.signature === 'string') {
        cosign = rawApproval.cosign as unknown as JoinCosignProof;
      }
      const approval = isRecord(rawApproval)
        && typeof rawApproval.approvalId === 'string'
        && typeof rawApproval.nonce === 'string'
        && typeof rawApproval.initiator === 'string'
        ? {
            approvalId: rawApproval.approvalId,
            nonce: rawApproval.nonce,
            initiator: rawApproval.initiator,
            ...(cosign !== undefined ? { cosign } : {}),
          }
        : undefined;
      return {
        requestId,
        namespace,
        identity: {
          deviceId: identity.deviceId,
          certificate: identity.certificate as unknown as DeviceCertificate,
          certificateChain: identity.certificateChain as unknown as DeviceCertificate[],
        },
        ...(inviter !== undefined ? { inviter } : {}),
        ...(approval !== undefined ? { securityApproval: approval } : {}),
      };
    } catch (error) {
      if (error instanceof DaemonHttpError) {
        if (error.notFound) {
          throw new MobileError(
            'CAPABILITY_MISSING',
            'daemon does not expose the mobile-access endpoint (requires additive main PR 1)',
            { details: { capability: 'controller.mobile-access', httpStatus: error.status } },
          );
        }
        if (/access_expired|expired/i.test(error.code ?? '')) {
          throw new MobileError('ACCESS_EXPIRED', 'access request expired');
        }
        if (/access_denied|approval|denied|policy/i.test(error.code ?? '')) {
          throw new MobileError('ACCESS_DENIED', 'daemon denied the access request', {
            details: { capability: 'controller.mobile-access', httpStatus: error.status },
          });
        }
        if (error.status === 401 || error.status === 403) {
          throw new MobileError('ACCESS_DENIED', 'daemon rejected the mobile access credential', {
            details: { capability: 'controller.mobile-access', httpStatus: error.status },
          });
        }
        throw internal('daemon mobile-access failed', {
          details: { capability: 'controller.mobile-access', httpStatus: error.status },
        });
      }
      throw error;
    }
  }
}

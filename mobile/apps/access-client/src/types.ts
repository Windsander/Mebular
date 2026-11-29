import type {
  AccessDenied,
  AccessGranted,
  AccessRequestPayload,
  DeviceCertificate,
  Envelope,
} from '@mebular/mobile-protocol';

export type AccessClientErrorCode =
  | 'USAGE'
  | 'REQUEST_PENDING'
  | 'REQUEST_EXPIRED'
  | 'NO_PENDING_REQUEST'
  | 'STATE_INVALID'
  | 'NETWORK_UNKNOWN'
  | 'ACCESS_DENIED'
  | 'ACCESS_EXPIRED'
  | 'GRANT_INVALID'
  | 'CERT_INVALID'
  | 'INSTALL_CONFLICT'
  | 'INSTALL_TRUST_ROOT_CONFLICT'
  | 'INSTALL_INVALID'
  | 'TRANSPORT';

export class AccessClientError extends Error {
  constructor(
    readonly code: AccessClientErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AccessClientError';
  }
}

export interface NetworkHint {
  id?: string;
  name?: string;
}

/**
 * High-tier join proof delivered in access.granted. The shape mirrors the
 * existing Mebular join token / subscription declaration fields.
 */
export interface SecurityApproval {
  approvalId: string;
  nonce: string;
  initiator?: string;
  cosign?: unknown;
}

export type AccessGrantedWithApproval = AccessGranted & {
  securityApproval?: SecurityApproval;
};

export interface PendingAccessRequest {
  v: 1;
  requestId: string;
  deviceId: string;
  deviceName: string;
  platform?: string;
  createdAt: number;
  expiresAt: number;
  devicePublicKeyHex: string;
  devicePrivateKeyPkcs8: string;
  responsePublicKey: string;
  responsePrivateKeyPkcs8: string;
  relayUrl: string;
  topicId: string;
  topicToken?: string;
  networkHint?: NetworkHint;
  request: AccessRequestPayload;
  uri: string;
}

export interface CreateAccessRequestOptions {
  /** Optional legacy hint; must equal sha256(device public key) if supplied. */
  deviceId?: string;
  deviceName: string;
  platform?: string;
  relayUrl: string;
  /** Relay allowlist. When supplied, relayUrl must match one entry exactly. */
  allowedRelayUrls?: string[];
  topicId?: string;
  topicToken?: string;
  networkHint?: NetworkHint;
  /** Default/maximum 10 minutes, matching MOBILE_CONTRACT.md §8.4. */
  ttlMs?: number;
  now?: number;
}

export interface CreatedAccessRequest {
  pending: PendingAccessRequest;
  uri: string;
}

export type AccessDecision =
  | { kind: 'granted'; envelope: Envelope; granted: AccessGrantedWithApproval }
  | { kind: 'denied'; envelope: Envelope; denied: AccessDenied };

export interface AccessSessionLogger {
  (event: {
    type: 'subscribed' | 'ignored' | 'invalid-grant' | 'denied' | 'granted' | 'transport';
    messageId?: string;
    reason?: string;
  }): void;
}

export interface InstallAccessGrantOptions {
  dir: string;
  pending: PendingAccessRequest;
  granted: AccessGrantedWithApproval;
  /** Network id used to decrypt/verify the grant envelope. */
  networkId: string;
  namespace?: string;
  storagePath?: string;
  now?: number;
  /** Injectable main PR2 helper. Defaults to @mebular/fleet when available. */
  joinWithIssuedCertificate?: JoinWithIssuedCertificate;
  /** Test seam for selecting a fleet module without a real install. */
  fleetModule?: unknown;
  /** Optional alternate module specifier (default @mebular/fleet). */
  fleetSpecifier?: string;
  /** Optional subscription declarer for high-tier cosign; receives PKCS8 key. */
  declareSubscription?: DeclareSubscription;
  logger?: (event: { type: 'install'; file: string }) => void;
}

export interface JoinWithIssuedCertificateInput {
  dir: string;
  /** Existing Mebular join convention: device id (derived from the public key). */
  device: string;
  deviceName?: string;
  namespace: string;
  certificate: DeviceCertificate;
  certificateChain: DeviceCertificate[];
  /** Existing Mebular convention: 32-byte Ed25519 master public key as hex. */
  masterPublicKey: string;
  /** Device private key as base64 PKCS8 (not hex, not PEM). */
  devicePrivateKeyPkcs8?: string;
  inviterDeviceId: string;
  inviterMultiaddrs?: string[];
  securityApproval?: SecurityApproval;
  /** Local fallback only; the fleet helper uses <dir>/store.jsonl. */
  storagePath?: string;
}

export interface JoinWithIssuedCertificateResult {
  device?: string;
  fingerprint?: string;
  alreadyJoined?: boolean;
  [key: string]: unknown;
}

export type JoinWithIssuedCertificate = (
  input: JoinWithIssuedCertificateInput,
) => Promise<JoinWithIssuedCertificateResult>;

export interface DeclareSubscriptionInput {
  dir: string;
  deviceId: string;
  namespace: string;
  devicePrivateKeyPkcs8: string;
  securityApproval?: SecurityApproval;
}

export type DeclareSubscription = (input: DeclareSubscriptionInput) => Promise<void>;

export interface InstallAccessGrantResult {
  deviceId: string;
  networkId: string;
  networkName: string;
  fingerprint: string;
  namespace: string;
  storagePath: string;
  identityPath: string;
  configPath: string;
  masterPublicKeyPath: string;
  peersPath: string;
  alreadyInstalled: boolean;
  securityApprovalStored: boolean;
  subscriptionDeclared: boolean;
  /** Which join implementation handled the certificate write. */
  joinHelper: 'fleet' | 'injected' | 'local-fallback';
}

// Wire types for Mebular Mobile v1. See docs/MOBILE_CONTRACT.md.

export type PartyRole = 'controller' | 'mas' | 'device';

export interface PartyRef {
  role: PartyRole;
  id: string;
  /** P-256 base64url for controller/MAS; Ed25519 hex for device. */
  signPublicKey: string;
  /** P-256 base64url ECDH public key for the recipient. */
  encPublicKey: string;
}

export type EnvelopeKind =
  | 'pair.request'
  | 'pair.response'
  | 'session.hello'
  | 'session.ack'
  | 'access.request'
  | 'access.granted'
  | 'access.denied'
  | 'access.list'
  | 'task.submit'
  | 'task.accepted'
  | 'task.update'
  | 'task.result'
  | 'task.list'
  | 'task.cancel'
  | 'task.retry'
  | 'mas.announce'
  | 'error';

export interface EnvelopeEncryption {
  alg: 'P256-HKDF-SHA256-A256GCM';
  /** base64url uncompressed P-256 ephemeral public key (65 bytes). */
  epk: string;
  /** base64url 12-byte IV. */
  iv: string;
  /** base64url 16-byte GCM tag. */
  tag: string;
}

export interface Envelope {
  v: 1;
  id: string;
  kind: EnvelopeKind;
  from: PartyRef;
  to: PartyRef;
  seq: number;
  ts: number;
  nonce: string;
  enc: EnvelopeEncryption;
  ciphertext: string;
  auth?: { grant: ControllerGrant };
  sigAlg: 'P256-SHA256' | 'Ed25519';
  sig: string;
}

export interface NetworkRef {
  id: string;
  name: string;
  /** base64url Ed25519 master public key. */
  masterPublicKey: string;
}

export interface DelegationIssuer {
  deviceId: string;
  publicKey: string; // hex Ed25519
}

export interface DeviceCertificate {
  deviceId: string;
  devicePublicKey: string; // hex Ed25519
  createdAt: number;
  metadata?: Record<string, unknown>;
  signature: string; // base64
  issuer?: DelegationIssuer;
}

export type ControllerScope =
  | 'access.approve'
  | 'access.invite'
  | 'task.submit'
  | 'task.read'
  | 'controller.self.revoke';

export type SecurityTier = 'low' | 'medium' | 'high';

export interface ControllerGrant {
  v: 1;
  grantId: string;
  network: NetworkRef;
  subject: {
    id: string;
    signPublicKey: string; // base64url P-256
    encPublicKey: string;  // base64url P-256
    platform: 'ios' | 'android';
    name: string;
  };
  issuer: {
    deviceId: string;
    certificateChain: DeviceCertificate[]; // leaf -> root
  };
  scope: ControllerScope[];
  maxSecurityTier: SecurityTier;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  sigAlg: 'Ed25519';
  signature: string; // base64
}

export interface ControllerRevokeRecord {
  grantId: string;
  subject: string;
  issuedAt: number;
  note?: string;
}

export interface PairingPayload {
  v: 1;
  type: 'pair';
  network: NetworkRef & { fingerprint: string };
  mas: {
    id: string;
    signPublicKey: string; // base64url P-256
    encPublicKey: string;  // base64url P-256
    relayUrls: string[];
    topicId: string;
  };
  session: {
    id: string;
    secret: string; // base64url 32 bytes
    expiresAt: number;
  };
  issuedAt: number;
}

export interface PairRequest {
  sessionId: string;
  secret: string;
  controller: {
    id: string;
    signPublicKey: string;
    encPublicKey: string;
    platform: 'ios' | 'android';
    name: string;
    appVersion: string;
    protocolVersion: 1;
  };
}

export interface PairResponse {
  grant: ControllerGrant;
}

export interface AccessRequestPayload {
  v: 1;
  type: 'access';
  device: {
    id: string;
    publicKey: string; // hex Ed25519
    name: string;
    platform?: string;
  };
  response: {
    publicKey: string; // base64url P-256
    relayUrl: string;
    topicId: string;
  };
  networkHint?: {
    id?: string;
    name?: string;
  };
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  sigAlg: 'Ed25519';
  signature: string; // base64url
}

export interface AccessApproval {
  grantId: string;
  requestHash: string;
  decision: 'approve' | 'deny';
  tier: SecurityTier;
  namespace: string;
  nonce: string;
  ts: number;
  sigAlg: 'P256-SHA256';
  signature: string; // base64url
}

export interface AccessRequestMessage {
  request: AccessRequestPayload;
  approval: AccessApproval;
}

export interface AccessGranted {
  requestId: string;
  network: NetworkRef;
  namespace: string;
  identity: {
    deviceId: string;
    certificate: DeviceCertificate;
    certificateChain: DeviceCertificate[];
  };
  /** High-tier join proof returned by requestJoin; the device must declare its subscription with it. */
  securityApproval?: {
    approvalId: string;
    nonce: string;
    initiator?: string;
    cosign?: unknown;
  };
  inviter: {
    deviceId: string;
    multiaddrs: string[];
  };
  issuedAt: number;
}

export interface AccessDenied {
  requestId: string;
  reason: 'user-denied' | 'expired' | 'policy';
}

export interface AccessStatus {
  requestId: string;
  state: 'pending' | 'approved' | 'denied' | 'issued' | 'joined' | 'failed';
  reason?: string;
  updatedAt: number;
}

export interface AccessListRequest {
  state?: AccessStatus['state'];
  limit?: number;
}

export interface AccessListResponse {
  requests: AccessStatus[];
}


export type TaskState =
  | 'submitted'
  | 'accepted'
  | 'running'
  | 'blocked'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

export interface TaskSubmit {
  clientRequestId: string;
  intent: string;
  capability?: string;
  priority?: 'low' | 'normal' | 'high';
  deadline?: number;
}

export interface TaskAccepted {
  clientRequestId: string;
  taskId: string;
}

export interface TaskUpdate {
  taskId: string;
  state: TaskState;
  summary?: string;
  updatedAt: number;
}

export interface TaskResult {
  taskId: string;
  state: TaskState;
  result: string;
  artifacts?: Array<{ name: string; mimeType: string; size: number; ref: string }>;
  completedAt: number;
}

export interface TaskListItem {
  taskId: string;
  clientRequestId: string;
  state: TaskState;
  intent: string;
  updatedAt: number;
}

export interface TaskListRequest {
  state?: TaskState;
  since?: number;
  limit?: number;
}

export interface TaskListResponse {
  tasks: TaskListItem[];
}

export interface SessionAck {
  ackId: string;
}

export interface MasAnnouncement {
  mas: {
    id: string;
    signPublicKey: string;
    encPublicKey: string;
    relayUrls: string[];
    topicId: string;
  };
  issuedAt: number;
  signature: string;
}


export interface SessionHello {
  protocolVersion: 1;
  appVersion: string;
  platform: 'ios' | 'android' | 'mas';
  capabilities: string[];
  networkId: string;
  sentAt: number;
}

export type ErrorCode =
  | 'BAD_REQUEST'
  | 'VERSION_UNSUPPORTED'
  | 'AUTH_INVALID'
  | 'GRANT_EXPIRED'
  | 'GRANT_REVOKED'
  | 'SCOPE_DENIED'
  | 'TIER_DENIED'
  | 'REPLAY'
  | 'PAIRING_EXPIRED'
  | 'PAIRING_CONSUMED'
  | 'PAIRING_SECRET_INVALID'
  | 'ACCESS_EXPIRED'
  | 'ACCESS_DENIED'
  | 'NO_TARGET'
  | 'NETWORK_UNREACHABLE'
  | 'NOT_FOUND'
  | 'INTERNAL';

export interface MobileErrorPayload {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

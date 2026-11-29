import type {
  AccessApproval,
  AccessRequestPayload,
  ControllerGrant,
  PairingMasRef,
  TaskState,
  TaskSubmit,
} from '@mebular/mobile-protocol';

export interface PairedNetwork {
  id: string;
  name: string;
  fingerprint: string;
  masterPublicKey: string;
  /** Internal transport details; never rendered. */
  mas: PairingMasRef;
  /** Pinned failover entries from the pairing QR; never rendered. */
  additionalMas: PairingMasRef[];
  grant: ControllerGrant;
  pairedAt: number;
  lastSyncAt?: number;
  outboundSeq: number;
  revokedAt?: number;
}

/** The only network shape a screen may receive. No transport details. */
export interface NetworkView {
  id: string;
  name: string;
  fingerprint: string;
  masterPublicKey: string;
  grant: ControllerGrant;
  pairedAt: number;
  lastSyncAt?: number;
}

export interface TaskRecord {
  localId: string;
  networkId: string;
  clientRequestId: string;
  taskId?: string;
  intent: string;
  capability?: string;
  priority?: TaskSubmit['priority'];
  deadline?: number;
  state: TaskState;
  summary?: string;
  result?: string;
  artifacts?: Array<{ name: string; mimeType: string; size: number; ref: string }>;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  pendingSync: boolean;
  causedBy?: string;
  errorCode?: string;
}

export type AccessUiState =
  | 'approving'
  | 'submitted'
  | 'issued'
  | 'joined'
  | 'denied'
  | 'expired'
  | 'policy'
  | 'network_unreachable'
  | 'failed';

export interface AccessRecord {
  requestId: string;
  networkId: string;
  requesterName: string;
  fingerprint: string;
  devicePublicKey: string;
  nonce: string;
  tier: 'low' | 'medium' | 'high';
  namespace: string;
  decision: 'approve' | 'deny';
  state: AccessUiState;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  pendingSync: boolean;
  approval?: AccessApproval;
  /** Kept encrypted so a MAS tier rejection can retry without a re-scan. */
  request?: import('@mebular/mobile-protocol').AccessRequestPayload;
  errorCode?: string;
}

export type LanguageSetting = 'system' | 'en' | 'zh';
export type ThemeSetting = 'system' | 'light' | 'dark';

export interface AppSettings {
  language: LanguageSetting;
  theme: ThemeSetting;
  controllerName: string;
  notificationsEnabled: boolean;
  biometricApprovals: boolean;
  biometricKeyProtection: boolean;
  activeNetworkId?: string;
  totpConfigured: boolean;
  cacheTtlHours: number;
}

export const DEFAULT_SETTINGS: AppSettings = {
  language: 'system',
  theme: 'system',
  controllerName: '',
  notificationsEnabled: false,
  biometricApprovals: false,
  biometricKeyProtection: false,
  totpConfigured: false,
  cacheTtlHours: 24,
};

export interface PairingReview {
  uri: string;
  payload: import('@mebular/mobile-protocol').PairingPayload;
}

export interface AccessReview {
  uri: string;
  payload: AccessRequestPayload;
  fingerprint: string;
  requesterName: string;
  expiresAt: number;
  networkHint?: { id?: string; name?: string };
}

export interface PushStatus {
  state: 'idle' | 'requesting' | 'denied' | 'registered' | 'pending-network' | 'error';
  platform?: 'ios' | 'android';
  tokenKind?: 'apns' | 'fcm';
  message?: string;
}

export interface DiagnosticSummary {
  appVersion: string;
  buildNumber: string;
  protocolVersion: 1;
  coreCompatibility: string;
  hardwareKeyAvailable: boolean;
  hardwareKeyMessage?: string;
  biometricAvailable: boolean;
  totpConfigured: boolean;
  push: PushStatus;
}

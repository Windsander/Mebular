// Push sidecar types. Push is a wake channel only: a provider receives a
// generic title/body plus an opaque messageId. It is never a trust anchor and
// must never see intent, results, names, network names, device ids or topics.

export type PushPlatform = 'ios' | 'android';

export interface PushTarget {
  platform: PushPlatform;
  token: string;
  /** Opaque ntfy/controller topic used only for local token routing. */
  topicId: string;
  updatedAt: number;
}

export interface PushMessage {
  /** Generic, content-free strings. */
  title: string;
  body: string;
  /** Opaque UUID v4 used by the app to fetch the envelope after wake. */
  messageId: string;
}

export interface PushSendResult {
  ok: boolean;
  provider: string;
  messageId: string;
  /** Stable error code only; never a token or payload. */
  error?: string;
  retryable?: boolean;
}

export interface PushProvider {
  readonly name: string;
  send(target: PushTarget, message: PushMessage): Promise<PushSendResult>;
}

export interface PushHint {
  messageId: string;
  topicId: string;
}

export interface PushDispatchResult {
  messageId: string;
  delivered: number;
  failed: number;
  skipped: number;
  deduped: boolean;
}

export type PushLogger = (event: {
  type: 'hint' | 'sent' | 'failed' | 'skipped' | 'error' | 'config';
  messageId?: string;
  topicId?: string;
  platform?: PushPlatform;
  provider?: string;
  error?: string;
}) => void;

// Generic push hint sender. The push sidecar turns a hint into an APNs/FCM
// notification with only an opaque messageId; the app fetches the envelope.
// This module never sends task/access content or device/network names.

import { MobileError, assertUuid } from '@mebular/mobile-protocol';

export interface PushHintConfig {
  hintUrl: string;
  token?: string;
  timeoutMs?: number;
}

export class PushHintSender {
  private readonly config: Required<PushHintConfig>;

  constructor(config: PushHintConfig) {
    if (typeof config.hintUrl !== 'string' || config.hintUrl.length === 0) {
      throw new Error('push hintUrl is required');
    }
    this.config = {
      hintUrl: config.hintUrl.replace(/\/$/, ''),
      token: config.token ?? '',
      timeoutMs: config.timeoutMs ?? 5_000,
    };
  }

  async send(messageId: string, topicId: string): Promise<void> {
    assertUuid(messageId, 'push messageId');
    if (typeof topicId !== 'string' || topicId.length < 16 || topicId.length > 256) {
      throw new MobileError('BAD_REQUEST', 'push topicId is invalid');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    try {
      const response = await fetch(`${this.config.hintUrl}/v1/push/hint`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.config.token.length > 0 ? { authorization: `Bearer ${this.config.token}` } : {}),
        },
        body: JSON.stringify({ v: 1, messageId, topicId }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new MobileError('NETWORK_UNREACHABLE', `push hint rejected (HTTP ${response.status})`, { retryable: true });
      }
    } catch (error) {
      if (error instanceof MobileError) throw error;
      throw new MobileError('NETWORK_UNREACHABLE', 'push hint failed', { retryable: true });
    } finally {
      clearTimeout(timer);
    }
  }
}

// Inbound push hints. A hint is generic routing metadata only:
// { v:1, type:"push.hint", messageId: uuid, topicId: opaque }.
// Any other field is dropped before it can reach a provider.

import { assertUuid } from '@mebular/mobile-protocol';
import {
  NtfyRelaySubscriber,
  type BackoffOptions,
  type NtfyRelayConfig,
  type RelayHealth,
  type NtfyLogger,
} from '@mebular/mobile-transport-ntfy';
import type { PushHint, PushLogger } from './types.js';

export function parsePushHint(value: unknown, fallbackTopicId?: string): PushHint | null {
  let record: unknown = value;
  if (typeof value === 'string') {
    try {
      record = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return null;
  const hint = record as Record<string, unknown>;
  if (hint.v !== 1) return null;
  if (hint.type !== undefined && hint.type !== 'push.hint' && hint.type !== 'push') return null;
  if (typeof hint.messageId !== 'string') return null;
  try {
    assertUuid(hint.messageId, 'messageId');
  } catch {
    return null;
  }
  const topicId = typeof hint.topicId === 'string' && hint.topicId.length > 0
    ? hint.topicId
    : fallbackTopicId;
  if (topicId === undefined || topicId.length === 0 || topicId.length > 256) return null;
  return { messageId: hint.messageId, topicId };
}

export interface NtfyPushHintSourceOptions {
  relay: NtfyRelayConfig;
  /** Topic used when a hint omits topicId (single-topic deployments). */
  fallbackTopicId?: string;
  onHint: (hint: PushHint) => void | Promise<void>;
  backoff?: BackoffOptions;
  logger?: NtfyLogger;
  pushLogger?: PushLogger;
}

/**
 * Subscribe to an ntfy topic and forward only well-formed generic push hints.
 * The raw ntfy message content is never logged.
 */
export class NtfyPushHintSource {
  private readonly subscriber: NtfyRelaySubscriber;

  constructor(options: NtfyPushHintSourceOptions) {
    this.subscriber = new NtfyRelaySubscriber({
      relay: options.relay,
      ...(options.backoff !== undefined ? { backoff: options.backoff } : {}),
      ...(options.logger !== undefined ? { logger: options.logger } : {}),
      onMessage: async (message) => {
        if (message.event !== 'message' || typeof message.message !== 'string') return;
        const hint = parsePushHint(message.message, options.fallbackTopicId);
        if (hint === null) {
          options.pushLogger?.({ type: 'skipped', error: 'MALFORMED_PUSH_HINT' });
          return;
        }
        await options.onHint(hint);
      },
    });
  }

  start(): void {
    this.subscriber.start();
  }

  async stop(): Promise<void> {
    await this.subscriber.stop();
  }

  health(): RelayHealth {
    return this.subscriber.health();
  }
}

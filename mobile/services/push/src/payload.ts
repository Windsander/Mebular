// Generic push payload builders. There is intentionally no parameter for
// intent, result, names, devices, networks or topics.

import { assertUuid } from '@mebular/mobile-protocol';
import type { PushMessage } from './types.js';

export const PUSH_TITLE = 'Mebular';
export const PUSH_BODY = 'You have a new secure message.';

const FORBIDDEN_KEY = /intent|result|summary|device|network|relay|topic|request|controller|grant|task|certificate|secret|name/i;

export function buildPushMessage(messageId: string): PushMessage {
  assertUuid(messageId, 'messageId');
  return { title: PUSH_TITLE, body: PUSH_BODY, messageId };
}

/** APNs payload: aps alert + a single opaque messageId extension. */
export function buildApnsPayload(messageId: string): Record<string, unknown> {
  const message = buildPushMessage(messageId);
  return {
    aps: {
      alert: { title: message.title, body: message.body },
      'content-available': 1,
      'mutable-content': 0,
    },
    mebular: { messageId: message.messageId },
  };
}

/**
 * FCM HTTP v1 body. `token` is the provider destination token, required by FCM;
 * application content is limited to the generic notification and messageId.
 */
export function buildFcmMessage(token: string, messageId: string): Record<string, unknown> {
  if (typeof token !== 'string' || token.length === 0) throw new Error('FCM token is required');
  const message = buildPushMessage(messageId);
  return {
    message: {
      token,
      notification: { title: message.title, body: message.body },
      data: { messageId: message.messageId },
      android: { priority: 'high' },
      apns: {
        payload: {
          aps: { 'content-available': 1 },
          mebular: { messageId: message.messageId },
        },
      },
    },
  };
}

/**
 * Defense-in-depth assertion for tests and provider adapters. Rejects object
 * keys that would indicate application content leaked into a push payload.
 */
export function assertNoSensitivePushFields(value: unknown, path = '$'): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      assertNoSensitivePushFields(value[index], `${path}[${index}]`);
    }
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEY.test(key)) {
      throw new Error(`push payload contains forbidden field at ${path}.${key}`);
    }
    assertNoSensitivePushFields(child, `${path}.${key}`);
  }
}

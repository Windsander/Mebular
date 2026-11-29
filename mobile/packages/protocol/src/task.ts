// Task wire validation and the deterministic mobile task id.
// See docs/MOBILE_CONTRACT.md §9.

import { MobileError } from './errors.js';
import { assertUuid, sha256Hex, utf8 } from './encoding.js';
import type { TaskState, TaskSubmit } from './types.js';

export const MOBILE_TASK_PREFIX = 'mob-';

export async function mobileTaskId(networkId: string, clientRequestId: string): Promise<string> {
  assertUuid(clientRequestId, 'clientRequestId');
  // UUIDs are case-insensitive on the wire; hash the canonical lowercase form
  // so the same request cannot create two reserved task ids.
  const digest = await sha256Hex(utf8(`${networkId}:${clientRequestId.toLowerCase()}`));
  return `${MOBILE_TASK_PREFIX}${digest.slice(0, 32)}`;
}

export function isMobileTaskId(taskId: string): boolean {
  return /^mob-[0-9a-f]{32}$/.test(taskId);
}

export function validateTaskSubmit(input: TaskSubmit): void {
  assertUuid(input.clientRequestId, 'clientRequestId');
  if (typeof input.intent !== 'string' || input.intent.trim().length === 0) {
    throw new MobileError('BAD_REQUEST', 'task intent is required');
  }
  if (input.intent.length > 8000) throw new MobileError('BAD_REQUEST', 'task intent too long');
  if (input.capability !== undefined && !/^[a-z][a-z0-9._-]{0,63}$/.test(input.capability)) {
    throw new MobileError('BAD_REQUEST', 'invalid capability tag');
  }
  if (input.priority !== undefined && !['low', 'normal', 'high'].includes(input.priority)) {
    throw new MobileError('BAD_REQUEST', 'invalid task priority');
  }
  if (input.deadline !== undefined && (!Number.isSafeInteger(input.deadline) || input.deadline <= 0)) {
    throw new MobileError('BAD_REQUEST', 'invalid deadline');
  }
}

export function isTerminalTaskState(state: TaskState): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled';
}

import type { TaskState } from '@mebular/mobile-protocol';

import type { AccessRecord, AccessUiState, TaskRecord } from './models';
import type { ConnectionState } from './types';
import { formatRelativeTime, t, type Locale, type MessageKey } from '../i18n';

const TASK_STATE_KEYS: Readonly<Record<string, MessageKey>> = {
  submitted: 'taskState.submitted',
  accepted: 'taskState.accepted',
  running: 'taskState.running',
  blocked: 'taskState.blocked',
  succeeded: 'taskState.succeeded',
  failed: 'taskState.failed',
  cancelled: 'taskState.cancelled',
};

const ACCESS_STATE_KEYS: Readonly<Record<string, MessageKey>> = {
  approving: 'accessState.approving',
  submitted: 'accessState.submitted',
  issued: 'accessState.issued',
  joined: 'accessState.joined',
  denied: 'accessState.denied',
  expired: 'accessState.expired',
  policy: 'accessState.policy',
  failed: 'accessState.failed',
  network_unreachable: 'accessState.network_unreachable',
};

/**
 * v1 has no inbound request inbox: a request exists only after this person
 * scans it. Nothing can be waiting for a decision before that scan, so the tab
 * badge stays empty instead of pretending there is an inbox.
 */
export function actionableAccess(_records: readonly AccessRecord[]): AccessRecord[] {
  return [];
}

/** Approvals already sent or waiting to send; shown as status, not as a task. */
export function awaitingAccess(records: readonly AccessRecord[]): AccessRecord[] {
  return records
    .filter(
      (record) =>
        record.decision === 'approve' &&
        (record.state === 'submitted' ||
          record.state === 'approving' ||
          record.state === 'network_unreachable'),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Finished approvals that need a fresh QR code stay visible on Home. */
export function accessUpdates(records: readonly AccessRecord[]): AccessRecord[] {
  return records
    .filter(
      (record) =>
        record.decision === 'approve' &&
        (record.state === 'submitted' ||
          record.state === 'approving' ||
          record.state === 'network_unreachable' ||
          record.state === 'failed' ||
          record.state === 'expired'),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function accessNeedsNewCode(state: AccessUiState): boolean {
  return state === 'failed' || state === 'expired';
}

export function taskStateLabel(locale: Locale, state: TaskState | string): string {
  return t(locale, TASK_STATE_KEYS[state] ?? 'common.processing');
}

export function accessStateLabel(locale: Locale, state: AccessUiState | string): string {
  return t(locale, ACCESS_STATE_KEYS[state] ?? 'common.processing');
}

export function taskStatusText(
  locale: Locale,
  task: TaskRecord,
  connectionState: ConnectionState = 'healthy',
  now = Date.now(),
): string {
  if (task.pendingSync) {
    return t(locale, connectionState === 'unreachable' ? 'tasks.queued' : 'tasks.sending');
  }
  if (task.state === 'submitted') return t(locale, 'tasks.waitingAcceptance');
  return formatRelativeTime(locale, task.updatedAt, now);
}

export function shortTaskId(task: TaskRecord): string | undefined {
  const value = task.taskId;
  if (value === undefined || value.length === 0) return undefined;
  return value.length <= 12 ? value : value.slice(0, 8);
}

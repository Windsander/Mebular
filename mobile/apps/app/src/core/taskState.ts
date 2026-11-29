import type { TaskAccepted, TaskResult, TaskState, TaskUpdate } from '@mebular/mobile-protocol';

import type { TaskRecord } from './models';

const PHASE: Record<TaskState, number> = {
  submitted: 0,
  accepted: 1,
  running: 2,
  blocked: 2,
  succeeded: 3,
  failed: 3,
  cancelled: 3,
};

export function isTerminal(state: TaskState): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled';
}

export function isActive(state: TaskState): boolean {
  return !isTerminal(state);
}

export function taskStateLabelKey(state: TaskState): string {
  return `taskState.${state}`;
}

export function applyTaskAccepted(record: TaskRecord, accepted: TaskAccepted, at: number): TaskRecord {
  if (record.clientRequestId !== accepted.clientRequestId) return record;
  return {
    ...record,
    taskId: accepted.taskId,
    state: PHASE[record.state] >= PHASE.accepted ? record.state : 'accepted',
    pendingSync: false,
    updatedAt: at,
    errorCode: undefined,
  };
}

/** Reject stale updates so a delayed relay packet cannot move a task backwards. */
export function applyTaskUpdate(record: TaskRecord, update: TaskUpdate): TaskRecord {
  if (record.taskId !== undefined && record.taskId !== update.taskId) return record;
  if (isTerminal(record.state)) return record;
  if (!isTerminal(update.state) && PHASE[update.state] < PHASE[record.state]) return record;
  return {
    ...record,
    taskId: update.taskId,
    state: update.state,
    summary: update.summary ?? record.summary,
    updatedAt: Math.max(record.updatedAt, update.updatedAt),
    pendingSync: false,
    errorCode: undefined,
  };
}

export function applyTaskResult(record: TaskRecord, result: TaskResult): TaskRecord {
  if (record.taskId !== undefined && record.taskId !== result.taskId) return record;
  return {
    ...record,
    taskId: result.taskId,
    state: result.state,
    result: result.result,
    artifacts: result.artifacts,
    completedAt: result.completedAt,
    updatedAt: Math.max(record.updatedAt, result.completedAt),
    pendingSync: false,
    errorCode: undefined,
  };
}

export function markTaskSent(record: TaskRecord, at: number): TaskRecord {
  return { ...record, pendingSync: false, updatedAt: Math.max(record.updatedAt, at) };
}

export function markTaskRejected(record: TaskRecord, code: string, at: number): TaskRecord {
  if (isTerminal(record.state)) {
    return { ...record, errorCode: code, updatedAt: Math.max(record.updatedAt, at) };
  }
  return {
    ...record,
    state: 'failed',
    pendingSync: false,
    errorCode: code,
    updatedAt: Math.max(record.updatedAt, at),
  };
}

export function markTaskCancelledLocally(record: TaskRecord, at: number): TaskRecord {
  return {
    ...record,
    state: 'cancelled',
    pendingSync: false,
    updatedAt: Math.max(record.updatedAt, at),
    completedAt: record.completedAt ?? at,
  };
}

export function sortTasksNewest(records: readonly TaskRecord[]): TaskRecord[] {
  return [...records].sort((a, b) => b.createdAt - a.createdAt);
}

export function activeTasks(records: readonly TaskRecord[]): TaskRecord[] {
  return sortTasksNewest(records.filter((record) => isActive(record.state)));
}

export function recentResults(records: readonly TaskRecord[], limit = 5): TaskRecord[] {
  return records
    .filter((record) => isTerminal(record.state) && record.result !== undefined)
    .sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt))
    .slice(0, limit);
}

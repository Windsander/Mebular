import { join } from 'node:path';
import {
  MobileError,
  isTerminalTaskState,
  mobileTaskId,
  validateTaskSubmit,
  type Envelope,
  type TaskAccepted,
  type TaskListItem,
  type TaskListResponse,
  type TaskResult,
  type TaskState,
  type TaskSubmit,
  type TaskUpdate,
} from '@mebular/mobile-protocol';
import type { MasConfig } from './config.js';
import type { PolicySnapshot } from './daemon/policy.js';
import type { McpHttpClient } from './daemon/mcp.js';
import type { GrantVerifier } from './grants.js';
import type { NetworkIdentity } from './identity.js';
import type { OutboundMessage } from './outbound.js';
import { Redactor } from './redactor.js';
import type { AuditLog } from './state.js';
import { JsonStore } from './state.js';
import type { TransportRoute } from './transport/types.js';

interface TaskTarget {
  device: string;
  agent: string;
  kind?: string;
  executable?: boolean;
  capacity?: number;
  concurrency?: number;
  health?: { status?: string };
  reason?: string;
  capabilities?: string[];
  online?: boolean;
}

interface TaskCard {
  device?: unknown;
  agent?: unknown;
  capabilities?: unknown;
  online?: unknown;
  inflight?: unknown;
}

interface TaskRecord {
  clientRequestId: string;
  taskId: string;
  expectedTaskId: string;
  controllerId: string;
  controller: import('@mebular/mobile-protocol').PartyRef;
  grantId: string;
  route: TransportRoute;
  target: { device: string; agent: string };
  state: TaskState;
  terminal: boolean;
  lastEventId?: string;
  lastSummary?: string;
  resultSent: boolean;
  createdAt: number;
  updatedAt: number;
  submittedAt: number;
}

interface TaskStateFile {
  v: 1;
  tasks: Record<string, TaskRecord>;
}

class TaskStore {
  private readonly store: JsonStore<TaskStateFile>;

  constructor(stateDir: string) {
    this.store = new JsonStore<TaskStateFile>(join(stateDir, 'tasks.json'), () => ({ v: 1, tasks: {} }));
  }

  async load(): Promise<void> {
    await this.store.load();
  }

  getByClientRequestId(clientRequestId: string): TaskRecord | null {
    return this.store.current.tasks[clientRequestId] ?? null;
  }

  getByTaskId(taskId: string): TaskRecord | null {
    return Object.values(this.store.current.tasks).find((record) => record.taskId === taskId) ?? null;
  }

  listForController(controllerId: string): TaskRecord[] {
    return Object.values(this.store.current.tasks)
      .filter((record) => record.controllerId === controllerId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  active(now: number, maxAgeMs: number): TaskRecord[] {
    return Object.values(this.store.current.tasks)
      .filter((record) => !record.terminal && now - record.submittedAt <= maxAgeMs)
      .sort((a, b) => a.updatedAt - b.updatedAt);
  }

  async put(record: TaskRecord): Promise<void> {
    await this.store.update((state) => {
      state.tasks[record.clientRequestId] = record;
    });
  }
}

export interface TaskContext {
  envelope: Envelope;
  payload: TaskSubmit;
  policy: PolicySnapshot;
  route: TransportRoute;
}

export interface TaskDependencies {
  config: MasConfig;
  network: NetworkIdentity;
  mcp: McpHttpClient;
  grants: GrantVerifier;
  audit: AuditLog;
  now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mapDaemonStatus(raw: unknown, reason: unknown): TaskState {
  const status = typeof raw === 'string' ? raw : '';
  if (status === 'failed') {
    return typeof reason === 'string' && reason.toUpperCase() === 'CANCELLED' ? 'cancelled' : 'failed';
  }
  if (status === 'done' || status === 'succeeded') return 'succeeded';
  if (status === 'cancelled' || status === 'canceled') return 'cancelled';
  if (status === 'running') return 'running';
  if (status === 'blocked') return 'blocked';
  if (status === 'queued' || status === 'claimed' || status === 'accepted' || status === 'submitted') return 'accepted';
  return 'running';
}

function targetFrom(value: unknown): TaskTarget | null {
  if (!isRecord(value)) return null;
  if (typeof value.device !== 'string' || value.device.length === 0) return null;
  if (typeof value.agent !== 'string' || value.agent.length === 0) return null;
  return value as unknown as TaskTarget;
}

/** Deterministic target selection; target IDs never leave the MAS. */
export function chooseTaskTarget(
  targetsResult: Record<string, unknown>,
  capability: string | undefined,
): TaskTarget | null {
  const rawTargets = Array.isArray(targetsResult.targets) ? targetsResult.targets : [];
  const targets = rawTargets.map(targetFrom).filter((target): target is TaskTarget => target !== null);
  const rawCards = Array.isArray(targetsResult.cards) ? targetsResult.cards : [];
  const cards = new Map<string, TaskCard>();
  for (const rawCard of rawCards) {
    if (!isRecord(rawCard)) continue;
    const card = rawCard as TaskCard;
    if (typeof card.device === 'string' && typeof card.agent === 'string') cards.set(`${card.device}\u0000${card.agent}`, card);
  }

  const enriched = targets.map((target) => {
    const card = cards.get(`${target.device}\u0000${target.agent}`);
    const capabilities = Array.isArray(target.capabilities)
      ? target.capabilities.filter((entry): entry is string => typeof entry === 'string')
      : Array.isArray(card?.capabilities)
        ? card!.capabilities.filter((entry): entry is string => typeof entry === 'string')
        : [];
    const online = typeof card?.online === 'boolean' ? card.online : target.online;
    const inflight = typeof card?.inflight === 'number' && Number.isFinite(card.inflight) ? Math.max(0, Math.trunc(card.inflight)) : 0;
    return { target, capabilities, online, inflight };
  });

  const withCapabilityMetadata = capability !== undefined && enriched.some((entry) => entry.capabilities.length > 0);
  const candidates = enriched.filter((entry) => {
    const { target, capabilities, online, inflight } = entry;
    if (target.executable === false) return false;
    if (target.health?.status === 'unavailable') return false;
    if (target.reason !== undefined && /unavailable|not-executable|disabled/i.test(target.reason)) return false;
    if (online === false) return false;
    if (withCapabilityMetadata && !capabilities.includes(capability)) return false;
    const capacity = target.capacity ?? target.concurrency;
    if (capacity !== undefined && Number.isFinite(capacity) && capacity > 0 && inflight >= capacity) return false;
    return true;
  });
  if (candidates.length === 0) return null;

  const scored = candidates.map((entry) => {
    let score = 0;
    if (entry.online === true) score += 100;
    if (entry.target.health?.status === 'ok') score += 30;
    else if (entry.target.health?.status === 'degraded') score += 10;
    if (capability !== undefined && entry.capabilities.includes(capability)) score += 20;
    score -= entry.inflight * 5;
    return { ...entry, score };
  });
  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    if (a.target.device !== b.target.device) return a.target.device < b.target.device ? -1 : 1;
    return a.target.agent < b.target.agent ? -1 : a.target.agent > b.target.agent ? 1 : 0;
  });
  return scored[0]!.target;
}

export class TaskService {
  private readonly store: TaskStore;
  private readonly redactor: Redactor;
  private readonly now: () => number;

  constructor(private readonly deps: TaskDependencies) {
    this.store = new TaskStore(deps.config.stateDir);
    this.redactor = new Redactor(deps.config.task.maxResultBytes);
    this.now = deps.now ?? Date.now;
  }

  async load(): Promise<void> {
    await this.store.load();
  }

  async submit(context: TaskContext): Promise<OutboundMessage[]> {
    validateTaskSubmit(context.payload);
    const grant = await this.deps.grants.verify(context.envelope.auth?.grant, context.envelope.from, context.policy, {
      scope: 'task.submit',
      now: this.now(),
    });
    const existing = this.store.getByClientRequestId(context.payload.clientRequestId);
    if (existing !== null) {
      await this.deps.audit.append({
        kind: 'task.submit',
        result: 'ok',
        code: 'IDEMPOTENT',
        taskId: existing.taskId,
        clientRequestId: existing.clientRequestId,
        grantId: grant.grantId,
        controllerId: grant.subject.id,
      });
      return [this.accepted(context, existing, true)];
    }

    const expectedTaskId = await mobileTaskId(this.deps.network.id, context.payload.clientRequestId);
    const targets = await this.deps.mcp.callTool('task_targets', {});
    if (targets.ok !== true) throw new MobileError('NO_TARGET', 'no network target can accept this task', { retryable: true });
    const target = chooseTaskTarget(targets, context.payload.capability);
    if (target === null) throw new MobileError('NO_TARGET', 'no network target can accept this task', { retryable: true });

    const submit = await this.deps.mcp.callTool('task_submit', {
      intent: context.payload.intent,
      to: { device: target.device, agent: target.agent },
      // PR3: the daemon derives/validates the mobile task id and uses `taskId`
      // for actual dedupe. `clientRequestId` is carried for correlation.
      taskId: expectedTaskId,
      clientRequestId: context.payload.clientRequestId,
      ...(context.payload.deadline !== undefined ? { expiresAt: context.payload.deadline } : {}),
    });
    if (submit.ok !== true || typeof submit.taskId !== 'string' || submit.taskId.length === 0) {
      throw new MobileError('NO_TARGET', 'no network target can accept this task', { retryable: true });
    }
    const now = this.now();
    const record: TaskRecord = {
      clientRequestId: context.payload.clientRequestId,
      taskId: submit.taskId,
      expectedTaskId,
      controllerId: grant.subject.id,
      controller: context.envelope.from,
      grantId: grant.grantId,
      route: context.route,
      target: { device: target.device, agent: target.agent },
      state: 'accepted',
      terminal: false,
      resultSent: false,
      createdAt: now,
      updatedAt: now,
      submittedAt: now,
    };
    await this.store.put(record);
    await this.deps.audit.append({
      kind: 'task.submit',
      result: 'ok',
      code: submit.deduped === true ? 'DEDUPED' : 'ACCEPTED',
      taskId: record.taskId,
      clientRequestId: record.clientRequestId,
      grantId: grant.grantId,
      controllerId: grant.subject.id,
    });
    return [this.accepted(context, record, submit.deduped === true)];
  }

  async list(context: {
    envelope: Envelope;
    payload: Record<string, unknown>;
    policy: PolicySnapshot;
    route: TransportRoute;
  }): Promise<OutboundMessage[]> {
    const grant = await this.deps.grants.verify(context.envelope.auth?.grant, context.envelope.from, context.policy, {
      scope: 'task.read',
      now: this.now(),
    });
    const records = this.store.listForController(grant.subject.id);
    let daemonTasks: unknown[] = [];
    try {
      const list = await this.deps.mcp.callTool('task_list', {});
      if (list.ok === true && Array.isArray(list.tasks)) daemonTasks = list.tasks;
    } catch {
      daemonTasks = [];
    }
    const byId = new Map<string, Record<string, unknown>>();
    for (const entry of daemonTasks) {
      if (isRecord(entry) && typeof entry.taskId === 'string') byId.set(entry.taskId, entry);
    }
    const tasks: TaskListItem[] = records.map((record) => {
      const daemonTask = byId.get(record.taskId);
      const daemonState = daemonTask?.state ?? daemonTask?.status;
      const state = typeof daemonState === 'string'
        ? mapDaemonStatus(daemonState, daemonTask?.reason)
        : record.state;
      const intent = typeof daemonTask?.intent === 'string'
        ? this.redactor.redact(daemonTask.intent, [record.target.device, record.target.agent]).slice(0, 2_000)
        : '';
      return {
        taskId: record.taskId,
        clientRequestId: record.clientRequestId,
        state,
        intent,
        updatedAt: record.updatedAt,
      };
    });
    await this.deps.audit.append({
      kind: 'task.list',
      result: 'ok',
      grantId: grant.grantId,
      controllerId: grant.subject.id,
    });
    return [{
      kind: 'task.list.response',
      to: context.envelope.from,
      payload: { tasks } satisfies TaskListResponse,
      route: context.route,
    }];
  }

  async cancel(context: {
    envelope: Envelope;
    payload: Record<string, unknown>;
    policy: PolicySnapshot;
    route: TransportRoute;
  }): Promise<OutboundMessage[]> {
    const grant = await this.deps.grants.verify(context.envelope.auth?.grant, context.envelope.from, context.policy, {
      scope: 'task.submit',
      now: this.now(),
    });
    const taskId = typeof context.payload.taskId === 'string' ? context.payload.taskId : '';
    if (taskId === '') throw new MobileError('BAD_REQUEST', 'taskId is required');
    const record = this.store.getByTaskId(taskId);
    if (record === null || record.controllerId !== grant.subject.id) throw new MobileError('NOT_FOUND', 'task not found');
    if (record.terminal) return [this.update(record)];
    const result = await this.deps.mcp.callTool('task_cancel', { taskId, reason: 'CANCELLED' });
    if (result.ok !== true && result.reason !== 'already-terminal') {
      throw new MobileError('INTERNAL', 'network task cancel failed', { retryable: true });
    }
    if (result.reason === 'already-terminal') {
      const status = await this.deps.mcp.callTool('task_status', { taskId });
      if (status.ok === true && isRecord(status.state)) {
        record.state = mapDaemonStatus(status.state.status, status.state.reason);
        record.terminal = isTerminalTaskState(record.state);
        record.updatedAt = this.now();
        await this.store.put(record);
        return [this.update(record)];
      }
    }
    const now = this.now();
    record.state = 'cancelled';
    record.terminal = true;
    record.updatedAt = now;
    record.resultSent = false;
    await this.store.put(record);
    await this.deps.audit.append({
      kind: 'task.cancel',
      result: 'ok',
      taskId,
      clientRequestId: record.clientRequestId,
      grantId: grant.grantId,
      controllerId: grant.subject.id,
    });
    return [this.update(record)];
  }

  async retry(context: {
    envelope: Envelope;
    payload: Record<string, unknown>;
    policy: PolicySnapshot;
    route: TransportRoute;
  }): Promise<OutboundMessage[]> {
    const grant = await this.deps.grants.verify(context.envelope.auth?.grant, context.envelope.from, context.policy, {
      scope: 'task.submit',
      now: this.now(),
    });
    const oldTaskId = typeof context.payload.taskId === 'string' ? context.payload.taskId : '';
    const clientRequestId = typeof context.payload.clientRequestId === 'string' ? context.payload.clientRequestId : '';
    if (oldTaskId === '') throw new MobileError('BAD_REQUEST', 'taskId is required');
    if (clientRequestId === '') throw new MobileError('BAD_REQUEST', 'clientRequestId is required');
    const existing = this.store.getByClientRequestId(clientRequestId);
    if (existing !== null) return [this.accepted(context, existing, true)];
    const old = this.store.getByTaskId(oldTaskId);
    if (old === null || old.controllerId !== grant.subject.id) throw new MobileError('NOT_FOUND', 'task not found');

    const oldStatus = await this.deps.mcp.callTool('task_status', { taskId: oldTaskId });
    const oldState = isRecord(oldStatus.state) ? oldStatus.state : {};
    const intent = typeof oldState.intent === 'string' ? oldState.intent : '';
    if (intent.trim() === '') throw new MobileError('NOT_FOUND', 'task not found');
    const expectedTaskId = await mobileTaskId(this.deps.network.id, clientRequestId);
    const submit = await this.deps.mcp.callTool('task_submit', {
      intent,
      to: { device: old.target.device, agent: old.target.agent },
      taskId: expectedTaskId,
      clientRequestId,
      causedBy: oldTaskId,
    });
    if (submit.ok !== true || typeof submit.taskId !== 'string' || submit.taskId.length === 0) {
      throw new MobileError('NO_TARGET', 'no network target can accept this task', { retryable: true });
    }
    const now = this.now();
    const record: TaskRecord = {
      clientRequestId,
      taskId: submit.taskId,
      expectedTaskId,
      controllerId: grant.subject.id,
      controller: context.envelope.from,
      grantId: grant.grantId,
      route: context.route,
      target: { ...old.target },
      state: 'accepted',
      terminal: false,
      resultSent: false,
      createdAt: now,
      updatedAt: now,
      submittedAt: now,
    };
    await this.store.put(record);
    await this.deps.audit.append({
      kind: 'task.retry',
      result: 'ok',
      taskId: record.taskId,
      clientRequestId,
      grantId: grant.grantId,
      controllerId: grant.subject.id,
    });
    return [this.accepted(context, record, submit.deduped === true)];
  }

  /** Poll non-terminal tasks; returns task.update/task.result envelopes. */
  async pollDue(): Promise<OutboundMessage[]> {
    const now = this.now();
    const active = this.store.active(now, this.deps.config.task.pollMaxAgeMs).slice(0, this.deps.config.task.maxPollTasks);
    const out: OutboundMessage[] = [];
    for (const record of active) {
      let status: Record<string, unknown>;
      try {
        status = await this.deps.mcp.callTool('task_status', { taskId: record.taskId });
      } catch {
        continue;
      }
      if (status.ok !== true || !isRecord(status.state)) continue;
      const daemonState = status.state;
      const reason = daemonState.reason;
      const state = mapDaemonStatus(daemonState.status, reason);
      const lastEventId = typeof daemonState.lastEventId === 'string' ? daemonState.lastEventId : undefined;
      const changed = state !== record.state || lastEventId !== record.lastEventId;
      if (!changed) continue;
      record.state = state;
      record.lastEventId = lastEventId;
      record.updatedAt = now;
      if (isTerminalTaskState(state)) {
        record.terminal = true;
        if (!record.resultSent) {
          record.resultSent = true;
          const result = this.redactor.redact(daemonState.resultRef ?? reason ?? '', [
            record.target.device,
            record.target.agent,
          ]);
          const payload: TaskResult = {
            taskId: record.taskId,
            state,
            result,
            completedAt: now,
          };
          out.push({
            kind: 'task.result',
            to: record.controller,
            payload,
            route: record.route,
          });
          await this.deps.audit.append({
            kind: 'task.result',
            result: 'ok',
            taskId: record.taskId,
            clientRequestId: record.clientRequestId,
            grantId: record.grantId,
            controllerId: record.controllerId,
          });
        }
      } else {
        const payload: TaskUpdate = {
          taskId: record.taskId,
          state,
          ...(state === 'blocked' ? { summary: this.redactor.summary(state, reason, [record.target.device, record.target.agent]) } : { summary: state }),
          updatedAt: now,
        };
        out.push({
          kind: 'task.update',
          to: record.controller,
          payload,
          route: record.route,
        });
        await this.deps.audit.append({
          kind: 'task.update',
          result: 'ok',
          taskId: record.taskId,
          clientRequestId: record.clientRequestId,
          grantId: record.grantId,
          controllerId: record.controllerId,
        });
      }
      await this.store.put(record);
    }
    return out;
  }

  hasActiveTasks(): boolean {
    return this.store.active(this.now(), this.deps.config.task.pollMaxAgeMs).length > 0;
  }

  private accepted(context: { envelope: Envelope; route: TransportRoute }, record: TaskRecord, deduped = false): OutboundMessage {
    const payload: TaskAccepted = {
      clientRequestId: record.clientRequestId,
      taskId: record.taskId,
      ...(deduped ? { deduped: true } : {}),
    };
    return { kind: 'task.accepted', to: context.envelope.from, payload, route: context.route };
  }

  private update(record: TaskRecord): OutboundMessage {
    const payload: TaskUpdate = { taskId: record.taskId, state: record.state, updatedAt: record.updatedAt };
    return {
      kind: 'task.update',
      to: record.controller,
      payload,
      route: record.route,
    };
  }
}

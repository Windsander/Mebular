// Outbox re-intent（C2.1）状态机与 durable 文件原语。
//
// 本模块不写记忆图：只操作 outbox/lineage/reconcile 本地元数据（IDs/hashes/enums/
// timestamps，不保存正文副本；active intent 在终态归档后删除 raw）。调用方负责持有
// LCK-5/LCK-6 并用 fence.assert() 做维护 session fencing；本模块在每次持久写前调用
// fence（若提供）。

import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readJsonFile, writeJsonAtomic } from '../atomic-json.js';
import { canonicalJson, fsyncParentDirectory, sha256Hex } from '../safe-lock.js';
import { isOutboxItem } from './codec.js';
import type { OutboxHost } from './host.js';
import type { OutboxItem, OutboxReconcileHold, OutboxReintentIntentRef } from './types.js';
import { LocalLayerError } from './types.js';

export const REINTENT_DIR = 'reintent';
export const REINTENT_TERMINAL_DIR = 'reintent-terminal';
export const REINTENT_DONE_DIR = 'done';
export const REINTENT_KEY_RE = /^[0-9a-f]{64}$/;

export const REINTENT_STATUSES = [
  'prepared',
  'old-retired',
  'ab-committed',
  'new-active',
  'rolled_back',
  'conflict_terminal',
  'authority_committed',
] as const;

export type ReintentStatus = (typeof REINTENT_STATUSES)[number];
export type ReintentS0Stage = 'initial' | 'installing' | 'installed';
export type ReintentReason =
  | 'ambiguous_not_committed'
  | 'replay_unavailable'
  | 'state_unknown'
  | 'generation_exhausted'
  | 'reconcile_conflict'
  | 'policy';

export interface ReintentOldLeafInfo {
  lineageRootId: string;
  leafId: string;
  requestId: string;
  leafStateBefore: 'active' | 'dead';
  memberIds: string[];
  capabilityScope?: {
    v: 1;
    scopeHash: string;
    route: string;
    requestId: string;
    bodyHash: string;
    tokenId?: string;
  };
  oldScopeHash?: string;
  oldRequestId?: string;
  oldSnapshot?: OutboxItem;
}

export interface ReintentNewDefinition {
  id: string;
  requestId: string;
  endpoint: string;
  method: 'GET' | 'POST';
  body: unknown;
  bodyHash: string;
  createdAt: number;
  expiresAt: number;
  meta?: OutboxItem['meta'] & {
    supersedesLineageRootId?: string;
    reintentOf?: string;
    reintentKey?: string;
  };
}

export interface ReintentSupersedes {
  oldLineageRootId: string;
  oldLeafId: string;
  oldRequestId: string;
  oldRecordIds?: string[];
}

export interface ReintentAbRecord {
  scopeHash: string;
  requestHash: string;
  opId: string;
  committed: boolean;
}

export interface ReintentBoundWorker {
  ownerToken: string;
  epoch: number;
  sessionId: string;
  pid: number;
  startTime: number;
  workerTokenHash: string;
}

/** 普通 S0 / step3 占位：只有 installNonce，不含 holdToken/scopeHash/evidenceHash/outcome。 */
export interface ReintentSettlementHoldInstalling {
  phase: 'installing';
  installNonce: string;
  oldRequestId: string;
  reintentKey: string;
  oldLineageRootId: string;
  oldRoot: string;
  attempt: number;
  updatedAt: number;
}

/** 最终 settlementHold：daemon install/adopt 返回完整 proof 绑定后才持久化。 */
export interface ReintentSettlementHoldFinal {
  holdToken: string;
  scopeHash: string;
  oldRequestId: string;
  evidenceHash: string;
  outcome: 'committed' | 'not_committed';
  phase:
    | 'reintent-prepare'
    | 'reintent-old-retired'
    | 'reintent-ab-committed'
    | 'reintent-authority-committed'
    | 'terminal';
  reintentKey: string;
  oldLineageRootId: string;
  oldRoot: string;
  attempt: number;
  boundWorker: ReintentBoundWorker;
  updatedAt: number;
}

/** installing 占位与 final settlementHold 判别 union（按 phase 收窄）。 */
export type ReintentSettlementHold = ReintentSettlementHoldInstalling | ReintentSettlementHoldFinal;

export interface ReintentIntent {
  version: 1;
  kind: 'reintent';
  oldLineageRootId: string;
  reintentKey: string;
  status: ReintentStatus;
  s0Stage?: ReintentS0Stage;
  createdAt: number;
  updatedAt: number;
  attempts: number;
  reason: ReintentReason;
  old: ReintentOldLeafInfo;
  new: ReintentNewDefinition;
  supersedes: ReintentSupersedes;
  ab?: ReintentAbRecord;
  settlementHold?: ReintentSettlementHold;
  lastError?: { code: string; at: number; retryable: boolean };
}

export interface ReintentTerminalSummary {
  version: 1;
  kind: 'reintent_terminal_summary';
  reintentKey: string;
  oldLineageRootId: string;
  oldLeafId: string;
  oldLeafStateBefore: 'active' | 'dead';
  newId: string;
  status: 'conflict_terminal';
  reason: string;
  opId?: string;
  terminalAt: number;
  protectionUntil: number;
  hashes: {
    oldSnapshotHash: string;
    newBodyHash: string;
    definitionDigest: string;
  };
}

export type ReintentOutboxHost = Pick<OutboxHost, 'root' | 'reconcileRoot'>;

export interface ReintentRecoveryReport {
  recovered: number;
  blocked: number;
  errors: Array<{ reintentKey: string; error: string }>;
}

export interface ReintentFence {
  assert(): Promise<void>;
}

export interface ReintentWriteOptions {
  now?: number;
  fence?: ReintentFence;
  fault?: (phase: string) => void | Promise<void>;
}

export interface ReintentDoneSummary {
  version: 1;
  kind: 'reintent_done';
  reintentKey: string;
  outcome: 'completed' | 'rolled_back' | 'conflict_terminal' | 'authority_committed';
  status: string;
  oldLineageRootId: string;
  oldLeafId: string;
  oldLeafStateBefore: 'active' | 'dead';
  newId: string;
  newRequestId?: string;
  opId?: string;
  reason?: string;
  settledCommitted?: boolean;
  auditDigest?: string;
  evidenceHash?: string;
  terminalAt: number;
  protectionUntil?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ReintentProtectedRecord {
  version: 1;
  oldId: string;
  lineageRootId: string;
  reintentKey: string;
  deadAt: number;
  terminalAt: number;
  protectionUntil: number;
}

export interface ReintentOpData {
  v: 1;
  opId: string;
  op: 'reintent';
  scopeHash: string;
  requestHash: string;
  at: number;
  from: { lineageRootId: string; leafId: string; requestId: string };
  to: { lineageRootId: string; id: string; requestId: string };
  oldScopeHash: string;
  oldRequestId: string;
  newBodyHash: string;
  supersedes: true;
}

export const REINTENT_TERMINAL_MAX_FILES = 1000;
export const REINTENT_TERMINAL_MAX_BYTES = 4 * 1024 * 1024;
export const REINTENT_TERMINAL_SUMMARY_MAX_BYTES = 4096;
export const REINTENT_TERMINAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const REINTENT_TERMINAL_MIN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const REINTENT_PROTECTION_MS = 30 * 24 * 60 * 60 * 1000;
export const REINTENT_DONE_RETENTION_MS = 37 * 24 * 60 * 60 * 1000;
const OUTBOX_QUEUE_MS = 30 * 24 * 60 * 60 * 1000;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

async function assertFence(options?: ReintentWriteOptions): Promise<void> {
  if (options?.fence) await options.fence.assert();
}

async function writeJsonDurable(path: string, value: unknown): Promise<void> {
  await writeJsonAtomic(path, value);
  await fsyncParentDirectory(path);
}

async function removeDurable(path: string): Promise<void> {
  await rm(path, { force: true });
  await fsyncParentDirectory(path);
}

function sha256Canonical(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function outboxBodyDigest(body: unknown): string {
  return sha256Canonical(body);
}

export interface OutboxDefinitionProjection {
  v: 1;
  id: string;
  requestId: string;
  endpoint: string;
  method: 'GET' | 'POST';
  bodyHash: string;
}

export function outboxDefinitionProjection(
  item: Pick<OutboxItem, 'id' | 'requestId' | 'endpoint' | 'method' | 'body'>,
): OutboxDefinitionProjection {
  return {
    v: 1,
    id: item.id,
    requestId: item.requestId,
    endpoint: item.endpoint,
    method: item.method,
    bodyHash: outboxBodyDigest(item.body),
  };
}

export function definitionDigestOf(
  item: Pick<OutboxItem, 'id' | 'requestId' | 'endpoint' | 'method' | 'body'>,
): string {
  return sha256Canonical(outboxDefinitionProjection(item));
}

export function stripReintentMeta(meta: OutboxItem['meta'] | undefined): Record<string, unknown> {
  if (!isObject(meta)) return {};
  const copy: Record<string, unknown> = { ...meta };
  delete copy.reintentRetired;
  delete copy.reintentIntent;
  delete copy.reintentPrepared;
  delete copy.reintentCommittedSettled;
  delete copy.deadSettlement;
  delete copy.reintentOf;
  delete copy.supersedesLineageRootId;
  delete copy.reintentKey;
  return copy;
}

export function oldSnapshotHashOf(item: OutboxItem): string {
  return sha256Canonical({
    v: 1,
    kind: 'reintent_old_snapshot',
    projection: outboxDefinitionProjection(item),
    bodyHash: outboxBodyDigest(item.body),
    meta: stripReintentMeta(item.meta),
  });
}

export function newDefinitionDigestOf(input: {
  oldLineageRootId: string;
  endpoint: string;
  method: 'GET' | 'POST';
  bodyHash: string;
}): string {
  return sha256Canonical({
    v: 1,
    kind: 'reintent_new_definition',
    oldLineageRootId: input.oldLineageRootId,
    endpoint: input.endpoint,
    method: input.method,
    bodyHash: input.bodyHash,
  });
}

export function reintentKeyOf(input: {
  oldLineageRootId: string;
  newDefinitionDigest: string;
  reason: ReintentReason;
}): string {
  return sha256Canonical({
    v: 1,
    kind: 'reintent_key',
    oldLineageRootId: input.oldLineageRootId,
    newDefinitionDigest: input.newDefinitionDigest,
    reason: input.reason,
  });
}

export function expectedReintentIntent(intent: ReintentIntent): OutboxReintentIntentRef {
  return {
    version: 1,
    reintentKey: intent.reintentKey,
    accepted: true,
    parentId: intent.oldLineageRootId,
    lineageRootId: intent.oldLineageRootId,
    generation: 0,
    newId: intent.new.id,
    newRequestId: intent.new.requestId,
    newBodyHash: intent.new.bodyHash,
    createdAt: intent.createdAt,
  };
}

export function isReintentIntentRef(value: unknown): value is OutboxReintentIntentRef {
  if (!isObject(value)) return false;
  return value.version === 1
    && value.accepted === true
    && typeof value.reintentKey === 'string'
    && REINTENT_KEY_RE.test(value.reintentKey)
    && typeof value.parentId === 'string'
    && typeof value.lineageRootId === 'string'
    && value.generation === 0
    && typeof value.newId === 'string'
    && typeof value.newRequestId === 'string'
    && typeof value.newBodyHash === 'string'
    && typeof value.createdAt === 'number';
}

export function isReconcileHold(value: unknown): value is OutboxReconcileHold {
  if (!isObject(value)) return false;
  const worker = value.boundWorker;
  return value.version === 1
    && typeof value.holdToken === 'string' && value.holdToken.length > 0
    && typeof value.scopeHash === 'string'
    && typeof value.oldRequestId === 'string'
    && typeof value.requestId === 'string'
    && (value.oldState === 'active' || value.oldState === 'pending'
      || value.oldState === 'dead' || value.oldState === 'replaced')
    && typeof value.definitionDigest === 'string'
    && typeof value.latchSnapshot === 'string'
    && typeof value.attempt === 'number'
    && isObject(worker)
    && typeof worker.ownerToken === 'string'
    && typeof worker.epoch === 'number'
    && typeof worker.sessionId === 'string'
    && typeof worker.pid === 'number'
    && typeof worker.startTime === 'number'
    && typeof worker.workerTokenHash === 'string'
    && typeof value.holdExpiresAt === 'number'
    && typeof value.heartbeatAt === 'number'
    && typeof value.createdAt === 'number'
    && typeof value.updatedAt === 'number';
}

export function isReintentIntent(value: unknown): value is ReintentIntent {
  if (!isObject(value)) return false;
  return value.version === 1
    && value.kind === 'reintent'
    && typeof value.oldLineageRootId === 'string'
    && typeof value.reintentKey === 'string' && REINTENT_KEY_RE.test(value.reintentKey)
    && typeof value.status === 'string'
    && REINTENT_STATUSES.includes(value.status as ReintentStatus)
    && typeof value.createdAt === 'number'
    && typeof value.updatedAt === 'number'
    && typeof value.attempts === 'number'
    && typeof value.reason === 'string'
    && isObject(value.old)
    && isObject(value.new)
    && isObject(value.supersedes);
}

export function reintentIntentDir(outboxRoot: string): string {
  return join(outboxRoot, REINTENT_DIR);
}

export function reintentIntentFilename(oldLineageRootId: string): string {
  const hash = createHash('sha256').update(oldLineageRootId, 'utf8').digest('hex');
  return `${hash}.json`;
}

export function reintentIntentPath(outboxRoot: string, oldLineageRootId: string): string {
  return join(reintentIntentDir(outboxRoot), reintentIntentFilename(oldLineageRootId));
}

export function reintentTerminalDir(outboxRoot: string): string {
  return join(outboxRoot, REINTENT_TERMINAL_DIR);
}

export function reintentTerminalSummaryPath(outboxRoot: string, reintentKey: string): string {
  if (!REINTENT_KEY_RE.test(reintentKey)) {
    throw new Error('invalid reintentKey');
  }
  return join(reintentTerminalDir(outboxRoot), `${reintentKey}.json`);
}

export function reintentDonePath(outbox: Pick<OutboxHost, 'reconcileRoot'>, reintentKey: string): string {
  if (!REINTENT_KEY_RE.test(reintentKey)) {
    throw new Error('invalid reintentKey');
  }
  return join(outbox.reconcileRoot, REINTENT_DONE_DIR, `reintent-${reintentKey}.json`);
}

export function protectedRecordPath(reconcileRoot: string, oldId: string): string {
  return join(reconcileRoot, 'protected', `${oldId}.json`);
}

export function conflictMarkerDir(dataDir: string): string {
  return join(dataDir, 'reconcile', 'conflicts');
}

export function terminalArchiveFullMarkerPath(host: ReintentOutboxHost): string {
  return join(host.reconcileRoot, 'terminal-archive-full.json');
}

async function markTerminalArchiveFull(host: ReintentOutboxHost, stats: { files: number; bytes: number }, now: number): Promise<void> {
  try {
    await writeJsonDurable(terminalArchiveFullMarkerPath(host), {
      version: 1,
      kind: 'terminal_archive_full',
      files: stats.files,
      bytes: stats.bytes,
      limitFiles: REINTENT_TERMINAL_MAX_FILES,
      limitBytes: REINTENT_TERMINAL_MAX_BYTES,
      at: now,
    });
  } catch {
    // marker 写入失败仍由容量检查返回 terminal_archive_full
  }
}

async function clearTerminalArchiveFullMarker(host: ReintentOutboxHost): Promise<void> {
  try {
    const path = terminalArchiveFullMarkerPath(host);
    const raw = await readJsonFile<unknown>(path);
    if (raw !== null) await removeDurable(path);
  } catch {
    // ignore
  }
}

export async function isTerminalArchiveFull(host: ReintentOutboxHost): Promise<boolean> {
  const marker = await readJsonFile<unknown>(terminalArchiveFullMarkerPath(host));
  if (marker !== null) return true;
  const stat = await summarizeTerminalDir(host.root);
  return stat.files >= REINTENT_TERMINAL_MAX_FILES
    || stat.bytes + REINTENT_TERMINAL_SUMMARY_MAX_BYTES > REINTENT_TERMINAL_MAX_BYTES;
}

export async function cleanupTerminalArchive(host: OutboxHost, now: number, options?: ReintentWriteOptions): Promise<void> {
  await cleanupTerminalSummaries(host, now, options);
  const stat = await summarizeTerminalDir(host.root);
  if (stat.files < REINTENT_TERMINAL_MAX_FILES
    && stat.bytes + REINTENT_TERMINAL_SUMMARY_MAX_BYTES <= REINTENT_TERMINAL_MAX_BYTES) {
    await clearTerminalArchiveFullMarker(host);
  }
}

export function maintenanceLockPathForOutbox(outboxRoot: string): string {
  return join(dirname(outboxRoot), 'reconcile', 'maintenance.lock');
}

export function buildNewItemFromIntent(intent: ReintentIntent): OutboxItem {
  const item: OutboxItem = {
    version: 1,
    id: intent.new.id,
    requestId: intent.new.requestId,
    endpoint: intent.new.endpoint,
    method: intent.new.method,
    body: cloneJson(intent.new.body),
    createdAt: intent.new.createdAt,
    expiresAt: intent.new.expiresAt,
    attempts: 0,
    lastAttemptAt: null,
    lastError: null,
    lineageRootId: intent.new.id,
    generation: 0,
    splitDepth: 0,
    parentId: null,
    state: 'active',
  };
  const meta: OutboxItem['meta'] = {
    ...(intent.new.meta ? cloneJson(intent.new.meta) : {}),
    reintentOf: intent.oldLineageRootId,
    supersedesLineageRootId: intent.oldLineageRootId,
    reintentKey: intent.reintentKey,
  };
  if (Object.keys(meta).length > 0) item.meta = meta;
  return item;
}

export interface PlanReintentInput {
  oldItem: OutboxItem;
  oldRoot?: string;
  reason: ReintentReason;
  now: number;
  leafStateBefore?: 'active' | 'dead';
  capabilityScope?: ReintentOldLeafInfo['capabilityScope'];
  newCapabilityScope?: NonNullable<OutboxItem['meta']>['capabilityScope'];
  newEndpoint?: string;
  newMethod?: 'GET' | 'POST';
  newBody?: unknown;
  newMeta?: OutboxItem['meta'];
  expiresAt?: number;
  memberIds?: string[];
  oldRecordIds?: string[];
}

export function capabilityRouteForItem(item: Pick<OutboxItem, 'endpoint' | 'body' | 'meta'>): string | null {
  const endpoint = item.endpoint;
  if (endpoint === '/write' || endpoint === '/update' || endpoint === '/retire'
    || endpoint === '/archive' || endpoint === '/delete' || endpoint === '/sync') {
    return endpoint.slice(1);
  }
  if (endpoint === '/internal-object') return 'internal-object';
  if (endpoint === '/detail') {
    const op = isObject(item.body) && typeof item.body.op === 'string' ? item.body.op : 'write';
    return `detail:${op}`;
  }
  const fallback = item.meta?.capabilityScope?.route;
  return typeof fallback === 'string' && fallback.length > 0 && fallback !== 'reconcile' ? fallback : null;
}

export function rebaseCapabilityScope(input: {
  oldScope?: ReintentOldLeafInfo['capabilityScope'];
  route: string | null;
  requestId: string;
  body: unknown;
}): NonNullable<OutboxItem['meta']>['capabilityScope'] | undefined {
  const tokenId = input.oldScope?.tokenId;
  if (typeof tokenId !== 'string' || !/^tok_[0-9a-f]{16,64}$/.test(tokenId)) return undefined;
  if (typeof input.route !== 'string' || !input.route) return undefined;
  const bodyHash = outboxBodyDigest(input.body);
  const scopeHash = sha256Hex(canonicalJson({
    v: 1, scope: 'capability-idempotency', tokenId, route: input.route, key: input.requestId,
  }));
  return {
    v: 1,
    scopeHash,
    route: input.route,
    requestId: input.requestId,
    bodyHash,
    tokenId,
  };
}

export function planReintentIntent(input: PlanReintentInput): ReintentIntent {
  const oldItem = input.oldItem;
  const oldRoot = input.oldRoot ?? oldItem.lineageRootId ?? oldItem.id;
  const endpoint = input.newEndpoint ?? oldItem.endpoint;
  const method = input.newMethod ?? oldItem.method;
  const body = cloneJson(input.newBody === undefined ? oldItem.body : input.newBody);
  const bodyHash = outboxBodyDigest(body);
  const newDefDigest = newDefinitionDigestOf({
    oldLineageRootId: oldRoot,
    endpoint,
    method,
    bodyHash,
  });
  const reintentKey = reintentKeyOf({
    oldLineageRootId: oldRoot,
    newDefinitionDigest: newDefDigest,
    reason: input.reason,
  });
  const newId = `ob_r_${reintentKey.slice(0, 24)}`;
  const newRequestId = `req_${reintentKey.slice(0, 24)}`;
  const snapshot = cloneJson(oldItem);
  // oldSnapshot 只保留归属字段与定义；不把 reconcileHold/reintent 临时字段带入。
  delete snapshot.reconcileHold;
  delete snapshot.reintentIntent;
  delete snapshot.reintentPrepared;
  const leafStateBefore = input.leafStateBefore
    ?? (oldItem.state === 'dead' ? 'dead' : 'active');
  const capabilityScope = input.capabilityScope ?? oldItem.meta?.capabilityScope;
  const newCapabilityScope = input.newCapabilityScope
    ?? rebaseCapabilityScope({
      oldScope: capabilityScope,
      route: capabilityRouteForItem({ endpoint, body, meta: oldItem.meta }),
      requestId: newRequestId,
      body,
    });
  const oldSnapshotHash = oldSnapshotHashOf(snapshot);
  void oldSnapshotHash;
  const expiresAt = Math.min(
    input.now + OUTBOX_QUEUE_MS,
    typeof input.expiresAt === 'number' && input.expiresAt > 0
      ? input.expiresAt
      : Number.POSITIVE_INFINITY,
  );
  return {
    version: 1,
    kind: 'reintent',
    oldLineageRootId: oldRoot,
    reintentKey,
    status: 'prepared',
    s0Stage: 'initial',
    createdAt: input.now,
    updatedAt: input.now,
    attempts: 0,
    reason: input.reason,
    old: {
      lineageRootId: oldRoot,
      leafId: oldItem.id,
      requestId: oldItem.requestId,
      leafStateBefore,
      memberIds: input.memberIds ? [...input.memberIds] : [oldItem.id],
      ...(capabilityScope ? { capabilityScope: cloneJson(capabilityScope) } : {}),
      ...(capabilityScope?.scopeHash ? { oldScopeHash: capabilityScope.scopeHash } : {}),
      oldRequestId: oldItem.requestId,
      oldSnapshot: snapshot,
    },
    new: {
      id: newId,
      requestId: newRequestId,
      endpoint,
      method,
      body,
      bodyHash,
      createdAt: input.now,
      expiresAt,
      meta: (() => {
        const baseMeta = stripReintentMeta(oldItem.meta);
        delete baseMeta.capabilityScope;
        const merged: Record<string, unknown> = {
          ...baseMeta,
          ...(input.newMeta ? cloneJson(input.newMeta) : {}),
          reintentOf: oldRoot,
          supersedesLineageRootId: oldRoot,
          reintentKey,
        };
        if (newCapabilityScope) merged.capabilityScope = cloneJson(newCapabilityScope);
        else delete merged.capabilityScope;
        return merged;
      })(),
    },
    supersedes: {
      oldLineageRootId: oldRoot,
      oldLeafId: oldItem.id,
      oldRequestId: oldItem.requestId,
      ...(input.oldRecordIds ? { oldRecordIds: [...input.oldRecordIds] } : {}),
    },
  };
}

export function itemMatchesOldSnapshot(item: OutboxItem, snapshot: OutboxItem): boolean {
  return definitionDigestOf(item) === definitionDigestOf(snapshot)
    && outboxBodyDigest(item.body) === outboxBodyDigest(snapshot.body)
    && oldSnapshotHashOf(item) === oldSnapshotHashOf(snapshot);
}

export function itemMatchesIntendedNew(item: OutboxItem, intent: ReintentIntent): boolean {
  const expected = buildNewItemFromIntent(intent);
  return item.id === expected.id
    && item.requestId === expected.requestId
    && item.endpoint === expected.endpoint
    && item.method === expected.method
    && outboxBodyDigest(item.body) === outboxBodyDigest(expected.body)
    && item.lineageRootId === expected.lineageRootId
    && (item.generation ?? 0) === 0
    && (item.splitDepth ?? 0) === 0
    && (item.parentId ?? null) === null
    && (item.state === undefined || item.state === 'active')
    && item.meta?.reintentOf === intent.oldLineageRootId
    && item.meta?.supersedesLineageRootId === intent.oldLineageRootId;
}

export function reintentOpDataForIntent(intent: ReintentIntent, at: number): ReintentOpData {
  const oldScopeHash = intent.old.oldScopeHash
    ?? (intent.settlementHold && intent.settlementHold.phase !== 'installing'
      ? intent.settlementHold.scopeHash
      : undefined)
    ?? intent.old.capabilityScope?.scopeHash;
  if (!oldScopeHash || !/^[0-9a-f]{64}$/.test(oldScopeHash)) {
    throw new LocalLayerError('recovery_blocked', 'old_scope_unresolvable');
  }
  const oldRequestId = intent.old.oldRequestId
    ?? (intent.settlementHold && intent.settlementHold.phase !== 'installing'
      ? intent.settlementHold.oldRequestId
      : undefined)
    ?? intent.old.requestId;
  const from = {
    lineageRootId: intent.oldLineageRootId,
    leafId: intent.old.leafId,
    requestId: intent.old.requestId,
  };
  const to = {
    lineageRootId: intent.new.id,
    id: intent.new.id,
    requestId: intent.new.requestId,
  };
  const scopeHash = sha256Canonical({ v: 1, kind: 'reintent', oldLineageRootId: from.lineageRootId });
  const requestHash = sha256Canonical({
    from,
    to,
    newBodyHash: intent.new.bodyHash,
    supersedes: true,
    oldScopeHash,
    oldRequestId,
  });
  return {
    v: 1,
    opId: `op_r_${intent.reintentKey.slice(0, 24)}`,
    op: 'reintent',
    scopeHash,
    requestHash,
    at,
    from,
    to,
    oldScopeHash,
    oldRequestId,
    newBodyHash: intent.new.bodyHash,
    supersedes: true,
  };
}

export async function readReintentIntent(outboxRoot: string, oldLineageRootId: string): Promise<ReintentIntent | null> {
  const raw = await readJsonFile<unknown>(reintentIntentPath(outboxRoot, oldLineageRootId));
  return isReintentIntent(raw) ? raw : null;
}

export async function listReintentIntents(outboxRoot: string): Promise<ReintentIntent[]> {
  const entries = await readdir(reintentIntentDir(outboxRoot), { withFileTypes: true }).catch(() => []);
  const intents: ReintentIntent[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const raw = await readJsonFile<unknown>(join(reintentIntentDir(outboxRoot), entry.name));
    if (isReintentIntent(raw)) intents.push(raw);
  }
  intents.sort((left, right) => left.createdAt - right.createdAt || left.reintentKey.localeCompare(right.reintentKey));
  return intents;
}

export async function readReintentDone(
  outbox: Pick<OutboxHost, 'reconcileRoot'>,
  reintentKey: string,
): Promise<ReintentDoneSummary | null> {
  const raw = await readJsonFile<unknown>(reintentDonePath(outbox, reintentKey));
  if (!isObject(raw)) return null;
  if (raw.version !== 1 || raw.kind !== 'reintent_done') return null;
  if (raw.reintentKey !== reintentKey) return null;
  return raw as unknown as ReintentDoneSummary;
}

export async function writeReintentDone(
  outbox: Pick<OutboxHost, 'reconcileRoot'>,
  summary: ReintentDoneSummary,
  options?: ReintentWriteOptions,
): Promise<void> {
  await assertFence(options);
  const path = reintentDonePath(outbox, summary.reintentKey);
  await writeJsonDurable(path, summary);
  await options?.fault?.('after-done');
}

export async function writeProtectedRecord(
  host: ReintentOutboxHost,
  record: ReintentProtectedRecord,
  options?: ReintentWriteOptions,
): Promise<void> {
  await assertFence(options);
  const path = protectedRecordPath(host.reconcileRoot, record.oldId);
  await writeJsonDurable(path, record);
  await options?.fault?.('after-protected');
}

export async function readProtectedRecord(
  reconcileRoot: string,
  oldId: string,
): Promise<ReintentProtectedRecord | null> {
  const raw = await readJsonFile<unknown>(protectedRecordPath(reconcileRoot, oldId));
  if (!isObject(raw) || raw.version !== 1) return null;
  if (typeof raw.oldId !== 'string' || typeof raw.protectionUntil !== 'number') return null;
  return raw as unknown as ReintentProtectedRecord;
}

/**
 * 同 LCK-5/6 临界区写 prepared intent + 转换旧 leaf。
 * 先写 intent 并 fsync，再原子写旧 leaf（active→pending+reintentIntent；
 * dead 保持 dead 位置并附加 reintentIntent+reintentPrepared）。dead 旧项同时写 protected。
 */
export async function writePreparedReintentIntent(
  host: OutboxHost,
  input: PlanReintentInput,
  options?: ReintentWriteOptions,
): Promise<ReintentIntent> {
  const now = options?.now ?? input.now;
  await assertFence(options);
  const intentPath = reintentIntentPath(host.root, input.oldRoot ?? input.oldItem.lineageRootId ?? input.oldItem.id);
  const existing = await readJsonFile<unknown>(intentPath);
  if (existing !== null) {
    if (!isReintentIntent(existing)) {
      throw new LocalLayerError('outbox_conflict', 'reintent intent 文件损坏，拒绝覆盖');
    }
    const planned = planReintentIntent({ ...input, now: existing.createdAt });
    if (planned.reintentKey !== existing.reintentKey) {
      throw new LocalLayerError('outbox_conflict', '同一旧 root 已存在不同 re-intent intent');
    }
    return existing;
  }
  if (input.oldItem.reconcileHold?.version === 1) {
    throw new LocalLayerError('rebuild_blocked_ambiguous', '旧 leaf 存在 reconcileHold，S0 拒绝新建');
  }
  if (input.oldItem.ambiguousUnresolved?.possibleCommit === true) {
    throw new LocalLayerError('rebuild_blocked_ambiguous', 'possibleCommit latch 未清除，禁止 re-intent');
  }
  if (input.oldItem.rotationIntent || input.oldItem.replacementIntent) {
    throw new LocalLayerError('outbox_conflict', '旧 leaf 存在未收口 C1 intent，禁止 re-intent');
  }
  const activePath = host.pathFor(input.oldItem.id);
  const deadPath = host.deadPathFor(input.oldItem.id);
  const replacedPath = host.replacedPathFor(input.oldItem.id);
  const activeCurrent = await readJsonFile<OutboxItem>(activePath);
  const deadCurrent = await readJsonFile<OutboxItem>(deadPath);
  const replacedCurrent = await readJsonFile<OutboxItem>(replacedPath);
  if (replacedCurrent) {
    throw new LocalLayerError('outbox_conflict', '旧 leaf 已在 replaced，拒绝新建 intent');
  }
  const leafStateBefore = input.leafStateBefore
    ?? (isOutboxItem(deadCurrent) && !isOutboxItem(activeCurrent) || input.oldItem.state === 'dead'
      ? 'dead' : 'active');
  if (leafStateBefore === 'active' && (!isOutboxItem(activeCurrent) || !itemMatchesOldSnapshot(activeCurrent, input.oldItem))) {
    throw new LocalLayerError('outbox_conflict', '旧 active leaf 缺失或定义已变化');
  }
  if (leafStateBefore === 'dead' && (!isOutboxItem(deadCurrent) || !itemMatchesOldSnapshot(deadCurrent, input.oldItem))) {
    throw new LocalLayerError('outbox_conflict', '旧 dead leaf 缺失或定义已变化');
  }
  const intent = planReintentIntent({ ...input, now, leafStateBefore });
  const existingSame = await readJsonFile<unknown>(reintentIntentPath(host.root, intent.oldLineageRootId));
  if (existingSame !== null) {
    if (isReintentIntent(existingSame) && existingSame.reintentKey === intent.reintentKey) {
      return existingSame;
    }
    throw new LocalLayerError('outbox_conflict', '同一旧 root 存在不同 re-intent intent');
  }
  await writeJsonDurable(intentPath, intent);
  await options?.fault?.('after-intent');
  const expected = expectedReintentIntent(intent);
  if (leafStateBefore === 'active') {
    const converted: OutboxItem = {
      ...cloneJson(activeCurrent!),
      state: 'pending',
      reintentIntent: expected,
      meta: { ...stripReintentMeta(activeCurrent!.meta), ...(activeCurrent!.meta?.capabilityScope ? { capabilityScope: activeCurrent!.meta.capabilityScope } : {}) },
    };
    delete (converted as { reconcileHold?: unknown }).reconcileHold;
    delete (converted as { reintentPrepared?: unknown }).reintentPrepared;
    await writeJsonDurable(activePath, converted);
    await options?.fault?.('after-old-converted');
  } else {
    const deadCurrentValue = deadCurrent!;
    const converted: OutboxItem = {
      ...cloneJson(deadCurrentValue),
      state: 'dead',
      reintentIntent: expected,
      reintentPrepared: { reintentKey: intent.reintentKey, updatedAt: now },
      meta: { ...deadCurrentValue.meta },
    };
    delete (converted as { reconcileHold?: unknown }).reconcileHold;
    await writeJsonDurable(deadPath, converted);
    await options?.fault?.('after-old-converted');
    const deadAt = typeof deadCurrentValue.deadAt === 'number' ? deadCurrentValue.deadAt : now;
    const protection: ReintentProtectedRecord = {
      version: 1,
      oldId: deadCurrentValue.id,
      lineageRootId: intent.oldLineageRootId,
      reintentKey: intent.reintentKey,
      deadAt,
      terminalAt: 0,
      protectionUntil: deadAt + REINTENT_PROTECTION_MS,
    };
    await writeProtectedRecord(host, protection, options);
    await options?.fault?.('after-protected-s0');
  }
  await options?.fault?.('after-s0');
  return intent;
}

export interface ReintentIntentUpdateInput {
  expectedStatus?: ReintentStatus;
  expectedReintentKey?: string;
  expectedInstallNonce?: string;
  now?: number;
  fence?: ReintentFence;
  fault?: (phase: string) => void | Promise<void>;
}

async function readIntentOrThrow(outboxRoot: string, oldLineageRootId: string): Promise<ReintentIntent> {
  const intent = await readReintentIntent(outboxRoot, oldLineageRootId);
  if (!intent) throw new LocalLayerError('outbox_not_found', 'reintent intent 不存在');
  return intent;
}

export async function setReintentInstallingHold(
  host: OutboxHost,
  oldLineageRootId: string,
  input: { installNonce: string; attempt?: number; now?: number },
  options?: ReintentIntentUpdateInput,
): Promise<ReintentIntent> {
  await assertFence(options);
  const intentPath = reintentIntentPath(host.root, oldLineageRootId);
  const intent = await readIntentOrThrow(host.root, oldLineageRootId);
  if (intent.status !== 'prepared') {
    throw new LocalLayerError('outbox_conflict', '仅 prepared intent 可写 installing 占位');
  }
  if (intent.settlementHold) return intent;
  if (options?.expectedReintentKey && options.expectedReintentKey !== intent.reintentKey) {
    throw new LocalLayerError('outbox_conflict', 'reintentKey 不一致');
  }
  const now = options?.now ?? input.now ?? Date.now();
  const hold: ReintentSettlementHoldInstalling = {
    phase: 'installing',
    installNonce: input.installNonce,
    oldRequestId: intent.old.oldRequestId ?? intent.old.requestId,
    reintentKey: intent.reintentKey,
    oldLineageRootId: intent.oldLineageRootId,
    oldRoot: intent.oldLineageRootId,
    attempt: input.attempt ?? 1,
    updatedAt: now,
  };
  const next: ReintentIntent = {
    ...intent,
    s0Stage: 'installing',
    settlementHold: hold,
    updatedAt: now,
  };
  await writeJsonDurable(intentPath, next);
  await options?.fault?.('after-installing-placeholder');
  return next;
}

export async function installReintentFinalHold(
  host: OutboxHost,
  oldLineageRootId: string,
  input: {
    settlementHold: ReintentSettlementHoldFinal;
    oldScopeHash: string;
    oldRequestId?: string;
    s0Stage?: ReintentS0Stage;
  },
  options?: ReintentIntentUpdateInput,
): Promise<ReintentIntent> {
  await assertFence(options);
  const intentPath = reintentIntentPath(host.root, oldLineageRootId);
  const intent = await readIntentOrThrow(host.root, oldLineageRootId);
  if (intent.status !== 'prepared') {
    throw new LocalLayerError('outbox_conflict', '仅 prepared intent 可写最终 settlementHold');
  }
  if (options?.expectedReintentKey && options.expectedReintentKey !== intent.reintentKey) {
    throw new LocalLayerError('outbox_conflict', 'reintentKey 不一致');
  }
  if (options?.expectedInstallNonce && intent.settlementHold?.phase === 'installing'
    && intent.settlementHold.installNonce !== options.expectedInstallNonce) {
    throw new LocalLayerError('outbox_conflict', 'installNonce 不一致');
  }
  if (intent.settlementHold && intent.settlementHold.phase !== 'installing') {
    const existing = intent.settlementHold;
    if (existing.holdToken === input.settlementHold.holdToken
      && existing.scopeHash === input.settlementHold.scopeHash
      && existing.attempt === input.settlementHold.attempt) {
      return intent;
    }
    throw new LocalLayerError('outbox_conflict', 'settlementHold 已存在且不一致');
  }
  const now = options?.now ?? input.settlementHold.updatedAt;
  const finalHold: ReintentSettlementHoldFinal = {
    ...input.settlementHold,
    oldRequestId: input.oldRequestId ?? input.settlementHold.oldRequestId,
    oldRoot: input.settlementHold.oldRoot || intent.oldLineageRootId,
    updatedAt: now,
  };
  const next: ReintentIntent = {
    ...intent,
    s0Stage: input.s0Stage ?? 'installed',
    old: {
      ...intent.old,
      oldScopeHash: input.oldScopeHash,
      oldRequestId: finalHold.oldRequestId,
    },
    settlementHold: finalHold,
    updatedAt: now,
  };
  await writeJsonDurable(intentPath, next);
  await options?.fault?.('after-final-hold');
  return next;
}

export async function updateReintentIntent(
  host: OutboxHost,
  oldLineageRootId: string,
  mutator: (intent: ReintentIntent) => ReintentIntent,
  options?: ReintentIntentUpdateInput,
): Promise<ReintentIntent> {
  await assertFence(options);
  const intentPath = reintentIntentPath(host.root, oldLineageRootId);
  const intent = await readIntentOrThrow(host.root, oldLineageRootId);
  if (options?.expectedReintentKey && options.expectedReintentKey !== intent.reintentKey) {
    throw new LocalLayerError('outbox_conflict', 'reintentKey 不一致');
  }
  if (options?.expectedStatus && intent.status !== options.expectedStatus) {
    throw new LocalLayerError('outbox_conflict', 'reintent intent 状态不一致');
  }
  const next = mutator(cloneJson(intent));
  next.updatedAt = options?.now ?? next.updatedAt;
  await writeJsonDurable(intentPath, next);
  return next;
}

function stripOldLeafTransient(item: OutboxItem): OutboxItem {
  const copy = cloneJson(item);
  delete copy.reconcileHold;
  delete copy.reintentIntent;
  delete copy.reintentPrepared;
  delete copy.reintentPrepared;
  return copy;
}

/**
 * S1：原子退休旧 lineage（active→replaced 或 dead 更新 intent）。调用方已持 LCK-5/6。
 */
/**
 * C1p/C1i：intent 已有最终 settlementHold 但旧 leaf 仍缺 pending+reintentIntent / dead markers 时，
 * 由 coordinator 在同一 LCK-5/6 临界区补齐转换，随后 S1 才能继续。
 */
export async function ensurePreparedOldLeafConverted(
  host: OutboxHost,
  oldLineageRootId: string,
  options?: ReintentWriteOptions & { expectedReintentKey?: string },
): Promise<boolean> {
  await assertFence(options);
  const intent = await readIntentOrThrow(host.root, oldLineageRootId);
  if (intent.status !== 'prepared' || !intent.settlementHold || intent.settlementHold.phase === 'installing') return false;
  if (options?.expectedReintentKey && intent.reintentKey !== options.expectedReintentKey) {
    throw new LocalLayerError('outbox_conflict', 'reintentKey 不一致');
  }
  const oldSnapshot = intent.old.oldSnapshot;
  if (!oldSnapshot) throw new LocalLayerError('outbox_conflict', 'intent 缺少 oldSnapshot');
  const expected = expectedReintentIntent(intent);
  const now = options?.now ?? Date.now();
  if (intent.old.leafStateBefore === 'active') {
    const activePath = host.pathFor(intent.old.leafId);
    const active = await readJsonFile<OutboxItem>(activePath);
    const replacedPath = host.replacedPathFor(intent.old.leafId);
    if (await readJsonFile<OutboxItem>(replacedPath)) return false;
    if (!isOutboxItem(active)) {
      throw new LocalLayerError('outbox_conflict', '旧 active leaf 缺失且 replaced 不存在');
    }
    if (!itemMatchesOldSnapshot(active, oldSnapshot)) {
      throw new LocalLayerError('outbox_conflict', '旧 active leaf 定义与 oldSnapshot 不一致');
    }
    const already = active.state === 'pending'
      && active.reconcileHold === undefined
      && active.reintentIntent !== undefined
      && canonicalJson(active.reintentIntent) === canonicalJson(expected);
    if (already) return false;
    const capabilityScope = intent.old.capabilityScope ?? active.meta?.capabilityScope;
    const converted: OutboxItem = {
      ...cloneJson(active),
      state: 'pending',
      reintentIntent: expected,
      meta: {
        ...stripReintentMeta(active.meta),
        ...(capabilityScope ? { capabilityScope } : {}),
      },
    };
    delete converted.reconcileHold;
    delete converted.reintentPrepared;
    await writeJsonDurable(activePath, converted);
    await options?.fault?.('after-old-converted');
    return true;
  }
  if (intent.old.leafStateBefore === 'dead') {
    const deadPath = host.deadPathFor(intent.old.leafId);
    const dead = await readJsonFile<OutboxItem>(deadPath);
    if (!isOutboxItem(dead) || dead.state !== 'dead' || !itemMatchesOldSnapshot(dead, oldSnapshot)) {
      throw new LocalLayerError('outbox_conflict', '旧 dead leaf 缺失或定义不一致');
    }
    const already = dead.reconcileHold === undefined
      && dead.reintentIntent !== undefined
      && canonicalJson(dead.reintentIntent) === canonicalJson(expected)
      && dead.reintentPrepared !== undefined;
    if (already) return false;
    const converted: OutboxItem = {
      ...cloneJson(dead),
      state: 'dead',
      reintentIntent: expected,
      reintentPrepared: {
        reintentKey: intent.reintentKey,
        holdToken: intent.settlementHold.holdToken,
        attempt: intent.settlementHold.attempt,
        updatedAt: now,
      },
      meta: { ...(dead.meta ?? {}) },
    };
    delete converted.reconcileHold;
    await writeJsonDurable(deadPath, converted);
    await options?.fault?.('after-old-converted');
    return true;
  }
  return false;
}

export async function runReintentS1(
  host: OutboxHost,
  oldLineageRootId: string,
  options?: ReintentWriteOptions & { expectedReintentKey?: string },
): Promise<{ intent: ReintentIntent; status: ReintentStatus }> {
  await assertFence(options);
  const intentPath = reintentIntentPath(host.root, oldLineageRootId);
  const intent = await readIntentOrThrow(host.root, oldLineageRootId);
  if (options?.expectedReintentKey && intent.reintentKey !== options.expectedReintentKey) {
    throw new LocalLayerError('outbox_conflict', 'reintentKey 不一致');
  }
  if (intent.status === 'old-retired' || intent.status === 'ab-committed'
    || intent.status === 'new-active' || intent.status === 'authority_committed') {
    return { intent, status: intent.status };
  }
  if (intent.status !== 'prepared') {
    throw new LocalLayerError('outbox_conflict', 'S1 要求 prepared intent');
  }
  if (!intent.settlementHold || intent.settlementHold.phase === 'installing') {
    throw new LocalLayerError('recovery_blocked', 'S1 前必须持久最终 settlementHold');
  }
  if (intent.settlementHold.reintentKey !== intent.reintentKey
    || intent.settlementHold.oldLineageRootId !== intent.oldLineageRootId) {
    throw new LocalLayerError('outbox_conflict', 'settlementHold 与 intent 不一致');
  }
  const oldSnapshot = intent.old.oldSnapshot;
  if (!oldSnapshot) throw new LocalLayerError('outbox_conflict', 'intent 缺少 oldSnapshot');
  const expected = expectedReintentIntent(intent);
  const now = options?.now ?? Date.now();
  const activePath = host.pathFor(intent.old.leafId);
  const deadPath = host.deadPathFor(intent.old.leafId);
  const replacedPath = host.replacedPathFor(intent.old.leafId);
  if (intent.old.leafStateBefore === 'active') {
    const active = await readJsonFile<OutboxItem>(activePath);
    const replaced = await readJsonFile<OutboxItem>(replacedPath);
    if (isOutboxItem(active)) {
      if (active.reconcileHold?.version === 1) {
        throw new LocalLayerError('outbox_conflict', 'S1 旧 leaf 仍带 reconcileHold');
      }
      if (!itemMatchesOldSnapshot(active, oldSnapshot)) {
        throw new LocalLayerError('outbox_conflict', 'S1 旧 leaf 定义与 oldSnapshot 不一致');
      }
      if (active.state !== 'pending' || canonicalJson(active.reintentIntent) !== canonicalJson(expected)) {
        throw new LocalLayerError('outbox_conflict', 'S1 旧 leaf 未处于 pending+reintentIntent');
      }
      if (replaced) {
        throw new LocalLayerError('outbox_conflict', 'replaced 与 active 同时存在');
      }
      await rename(activePath, replacedPath);
      await fsyncParentDirectory(activePath);
      await fsyncParentDirectory(replacedPath);
      await options?.fault?.('after-rename-old');
      const retired: OutboxItem = {
        ...stripOldLeafTransient(oldSnapshot),
        state: 'replaced',
        meta: {
          ...(oldSnapshot.meta ?? {}),
          reintentRetired: { at: now, byLineageRootId: intent.new.id, reason: intent.reason },
        },
        reintentIntent: expected,
      };
      delete retired.reconcileHold;
      delete retired.reintentPrepared;
      // 保留 oldSnapshot 原始 meta 中非复发字段；replaced 绝不携带 reconcileHold。
      await writeJsonDurable(replacedPath, retired);
      await options?.fault?.('after-write-replaced');
    } else if (isOutboxItem(replaced)) {
      // C3/C4：rename 后崩溃或已升级；校验并补写 retired 形状。
      if (replaced.reconcileHold?.version === 1) {
        throw new LocalLayerError('outbox_conflict', 'replaced 不得携带 reconcileHold');
      }
      if (!itemMatchesOldSnapshot(replaced, oldSnapshot)) {
        throw new LocalLayerError('outbox_conflict', 'replaced 与 intent oldSnapshot 不一致');
      }
      const isRetired = replaced.state === 'replaced'
        && isObject(replaced.meta?.reintentRetired)
        && (replaced.meta?.reintentRetired as { byLineageRootId?: string }).byLineageRootId === intent.new.id;
      if (!isRetired) {
        const retired: OutboxItem = {
          ...stripOldLeafTransient(replaced),
          state: 'replaced',
          meta: {
            ...stripReintentMeta(replaced.meta),
            reintentRetired: { at: now, byLineageRootId: intent.new.id, reason: intent.reason },
          },
          reintentIntent: expected,
        };
        delete retired.reconcileHold;
        delete retired.reintentPrepared;
        await writeJsonDurable(replacedPath, retired);
        await options?.fault?.('after-write-replaced');
      }
    } else {
      throw new LocalLayerError('outbox_conflict', 'S1 旧 leaf 缺失且 replaced 不存在');
    }
    const next: ReintentIntent = {
      ...intent,
      status: 'old-retired',
      settlementHold: { ...intent.settlementHold, phase: 'reintent-old-retired', updatedAt: now },
      updatedAt: now,
    };
    await writeJsonDurable(intentPath, next);
    await options?.fault?.('after-intent-old-retired');
    return { intent: next, status: 'old-retired' };
  }
  // dead old leaf: 保持 dead 位置，只更新 intent。
  const dead = await readJsonFile<OutboxItem>(deadPath);
  const active = await readJsonFile<OutboxItem>(activePath);
  const replaced = await readJsonFile<OutboxItem>(replacedPath);
  if (active || replaced) {
    throw new LocalLayerError('outbox_conflict', 'dead 旧项出现 active/replaced 冲突');
  }
  if (!isOutboxItem(dead) || dead.state !== 'dead' || !itemMatchesOldSnapshot(dead, oldSnapshot)) {
    throw new LocalLayerError('outbox_conflict', 'dead 旧项缺失或定义不一致');
  }
  if (dead.reconcileHold?.version === 1) {
    throw new LocalLayerError('outbox_conflict', 'dead 旧项仍带 reconcileHold');
  }
  const next: ReintentIntent = {
    ...intent,
    status: 'old-retired',
    settlementHold: { ...intent.settlementHold, phase: 'reintent-old-retired', updatedAt: now },
    updatedAt: now,
  };
  await writeJsonDurable(intentPath, next);
  await options?.fault?.('after-intent-old-retired');
  return { intent: next, status: 'old-retired' };
}

export async function markReintentAbCommitted(
  host: OutboxHost,
  oldLineageRootId: string,
  input: { opId: string; scopeHash: string; requestHash: string },
  options?: ReintentWriteOptions & { expectedReintentKey?: string },
): Promise<ReintentIntent> {
  await assertFence(options);
  const intentPath = reintentIntentPath(host.root, oldLineageRootId);
  const intent = await readIntentOrThrow(host.root, oldLineageRootId);
  if (options?.expectedReintentKey && intent.reintentKey !== options.expectedReintentKey) {
    throw new LocalLayerError('outbox_conflict', 'reintentKey 不一致');
  }
  if (intent.status === 'ab-committed' || intent.status === 'new-active' || intent.status === 'authority_committed') {
    return intent;
  }
  if (intent.status !== 'old-retired') {
    throw new LocalLayerError('outbox_conflict', 'S2 要求 old-retired intent');
  }
  const now = options?.now ?? Date.now();
  const finalHold = intent.settlementHold && intent.settlementHold.phase !== 'installing'
    ? { ...intent.settlementHold, phase: 'reintent-ab-committed' as const, updatedAt: now }
    : undefined;
  const next: ReintentIntent = {
    ...intent,
    status: 'ab-committed',
    ab: {
      scopeHash: input.scopeHash,
      requestHash: input.requestHash,
      opId: input.opId,
      committed: true,
    },
    ...(finalHold ? { settlementHold: finalHold } : {}),
    updatedAt: now,
  };
  await writeJsonDurable(intentPath, next);
  await options?.fault?.('after-intent-ab-committed');
  return next;
}

/**
 * S3：写新 active root（新 root gen0，不同旧 lineage）。容量检查排除旧 retired 项。
 */
export async function runReintentS3(
  host: OutboxHost,
  oldLineageRootId: string,
  options?: ReintentWriteOptions & { expectedReintentKey?: string },
): Promise<{ intent: ReintentIntent; item: OutboxItem }> {
  await assertFence(options);
  const intentPath = reintentIntentPath(host.root, oldLineageRootId);
  const intent = await readIntentOrThrow(host.root, oldLineageRootId);
  if (options?.expectedReintentKey && intent.reintentKey !== options.expectedReintentKey) {
    throw new LocalLayerError('outbox_conflict', 'reintentKey 不一致');
  }
  if (intent.status !== 'ab-committed' && intent.status !== 'new-active') {
    throw new LocalLayerError('outbox_conflict', 'S3 要求 ab-committed intent');
  }
  const expectedItem = buildNewItemFromIntent(intent);
  const newPath = host.pathFor(intent.new.id);
  const existing = await readJsonFile<OutboxItem>(newPath);
  const now = options?.now ?? Date.now();
  if (isOutboxItem(existing)) {
    if (!itemMatchesIntendedNew(existing, intent)) {
      throw new LocalLayerError('outbox_conflict', '新 active 占位定义不一致');
    }
    if (intent.status !== 'new-active') {
      const next: ReintentIntent = {
        ...intent,
        status: 'new-active',
        settlementHold: intent.settlementHold && intent.settlementHold.phase !== 'installing'
          ? { ...intent.settlementHold, phase: 'new-active' as never, updatedAt: now }
          : intent.settlementHold,
        updatedAt: now,
      };
      // settlementHold.phase 不包含 new-active（限定联合）；保持 reintent-ab-committed。
      next.settlementHold = intent.settlementHold;
      await writeJsonDurable(intentPath, next);
      await options?.fault?.('after-intent-new-active');
      return { intent: next, item: existing };
    }
    return { intent, item: existing };
  }
  if (intent.status === 'new-active') {
    throw new LocalLayerError('outbox_conflict', 'new-active intent 对应 active 文件缺失');
  }
  const activeItems = await host.readItems();
  const deadItems = await host.readRawItems(host.deadRoot);
  const replacedItems = await host.readReplacedItems();
  const items = activeItems.length;
  let bytes = 0;
  for (const item of activeItems) bytes += Buffer.byteLength(JSON.stringify(item), 'utf8');
  void deadItems;
  void replacedItems;
  const newBytes = Buffer.byteLength(JSON.stringify(expectedItem), 'utf8');
  if (items + 1 > host.maxItems || bytes + newBytes > host.maxBytes) {
    throw new LocalLayerError('outbox_full', 'outbox 容量不足，新 active 未发布');
  }
  void items;
  await options?.fault?.('before-new-active-write');
  await writeJsonDurable(newPath, expectedItem);
  await options?.fault?.('after-new-active');
  const next: ReintentIntent = {
    ...intent,
    status: 'new-active',
    updatedAt: now,
  };
  await writeJsonDurable(intentPath, next);
  await options?.fault?.('after-intent-new-active');
  return { intent: next, item: expectedItem };
}

export function protectionUntilOf(deadAt: number, terminalAt: number): number {
  return Math.max(deadAt, terminalAt) + REINTENT_PROTECTION_MS;
}

/**
 * S4：固定顺序 done（含 terminalAt/protectionUntil）→ 更新 protected（old dead）→ 删 raw intent。
 */
export async function runReintentS4(
  host: OutboxHost,
  oldLineageRootId: string,
  options?: ReintentWriteOptions & { expectedReintentKey?: string; terminalAt?: number },
): Promise<ReintentDoneSummary> {
  await assertFence(options);
  const intentPath = reintentIntentPath(host.root, oldLineageRootId);
  const intent = await readIntentOrThrow(host.root, oldLineageRootId);
  if (options?.expectedReintentKey && intent.reintentKey !== options.expectedReintentKey) {
    throw new LocalLayerError('outbox_conflict', 'reintentKey 不一致');
  }
  const now = options?.now ?? Date.now();
  const terminalAt = options?.terminalAt ?? now;
  const oldId = intent.old.leafId;
  const deadPath = host.deadPathFor(oldId);
  const deadItem = await readJsonFile<OutboxItem & { deadAt?: number }>(deadPath);
  const oldDeadExists = intent.old.leafStateBefore === 'dead' || isOutboxItem(deadItem);
  const deadAt = oldDeadExists
    ? (typeof deadItem?.deadAt === 'number'
      ? deadItem.deadAt
      : typeof intent.old.oldSnapshot?.deadAt === 'number'
        ? intent.old.oldSnapshot.deadAt
        : intent.createdAt)
    : 0;
  const protectionUntil = oldDeadExists ? protectionUntilOf(deadAt, terminalAt) : undefined;
  let done = await readReintentDone(host, intent.reintentKey);
  const activeNew = await readJsonFile<OutboxItem>(host.pathFor(intent.new.id));
  if (!isOutboxItem(activeNew) || !itemMatchesIntendedNew(activeNew, intent)) {
    throw new LocalLayerError('outbox_conflict', 'S4 新 active 缺失或定义不一致');
  }
  if (!done) {
    done = {
      version: 1,
      kind: 'reintent_done',
      reintentKey: intent.reintentKey,
      outcome: 'completed',
      status: 'completed',
      oldLineageRootId: intent.oldLineageRootId,
      oldLeafId: oldId,
      oldLeafStateBefore: intent.old.leafStateBefore,
      newId: intent.new.id,
      newRequestId: intent.new.requestId,
      ...(intent.ab?.opId ? { opId: intent.ab.opId } : {}),
      terminalAt,
      ...(protectionUntil !== undefined ? { protectionUntil } : {}),
      createdAt: now,
      updatedAt: now,
    };
    await writeReintentDone(host, done, options);
  }
  const doneTerminalAt = typeof done.terminalAt === 'number' ? done.terminalAt : terminalAt;
  const doneProtectionUntil = typeof done.protectionUntil === 'number'
    ? done.protectionUntil
    : (oldDeadExists ? protectionUntilOf(deadAt, doneTerminalAt) : undefined);
  if (oldDeadExists) {
    const existingProtected = await readProtectedRecord(host.reconcileRoot, oldId);
    const nextProtectionUntil = Math.max(
      existingProtected?.protectionUntil ?? 0,
      doneProtectionUntil ?? 0,
    );
    const existingTerminal = existingProtected?.terminalAt ?? 0;
    if (!existingProtected
      || existingProtected.protectionUntil !== nextProtectionUntil
      || existingProtected.terminalAt < doneTerminalAt
      || existingProtected.deadAt !== deadAt) {
      const record: ReintentProtectedRecord = {
        version: 1,
        oldId,
        lineageRootId: intent.oldLineageRootId,
        reintentKey: intent.reintentKey,
        deadAt,
        terminalAt: Math.max(existingTerminal, doneTerminalAt),
        protectionUntil: nextProtectionUntil,
      };
      await writeProtectedRecord(host, record, options);
    }
  }
  const latestIntent = await readJsonFile<unknown>(intentPath);
  if (latestIntent !== null) {
    if (!isReintentIntent(latestIntent) || latestIntent.reintentKey !== intent.reintentKey) {
      throw new LocalLayerError('outbox_conflict', 'S4 删除 intent 前发现 intent 已变');
    }
    await assertFence(options);
    await removeDurable(intentPath);
    await options?.fault?.('after-intent-delete');
  }
  return { ...done, ...(doneProtectionUntil !== undefined ? { protectionUntil: doneProtectionUntil } : {}) };
}

export function buildTerminalSummary(
  intent: ReintentIntent,
  input: { reason: string; opId?: string; terminalAt: number },
): ReintentTerminalSummary {
  const snapshot = intent.old.oldSnapshot;
  if (!snapshot) throw new LocalLayerError('outbox_conflict', 'intent 缺少 oldSnapshot');
  const deadAt = typeof snapshot.deadAt === 'number' ? snapshot.deadAt : input.terminalAt;
  const protectionUntil = protectionUntilOf(
    intent.old.leafStateBefore === 'dead' ? deadAt : input.terminalAt,
    input.terminalAt,
  );
  return {
    version: 1,
    kind: 'reintent_terminal_summary',
    reintentKey: intent.reintentKey,
    oldLineageRootId: intent.oldLineageRootId,
    oldLeafId: intent.old.leafId,
    oldLeafStateBefore: intent.old.leafStateBefore,
    newId: intent.new.id,
    status: 'conflict_terminal',
    reason: String(input.reason).slice(0, 128),
    ...(input.opId ? { opId: input.opId } : {}),
    terminalAt: input.terminalAt,
    protectionUntil,
    hashes: {
      oldSnapshotHash: oldSnapshotHashOf(snapshot),
      newBodyHash: intent.new.bodyHash,
      definitionDigest: definitionDigestOf(snapshot),
    },
  };
}

export function isReintentTerminalSummary(value: unknown): value is ReintentTerminalSummary {
  if (!isObject(value)) return false;
  return value.version === 1
    && value.kind === 'reintent_terminal_summary'
    && typeof value.reintentKey === 'string' && REINTENT_KEY_RE.test(value.reintentKey)
    && typeof value.oldLineageRootId === 'string'
    && typeof value.oldLeafId === 'string'
    && (value.oldLeafStateBefore === 'active' || value.oldLeafStateBefore === 'dead')
    && typeof value.newId === 'string'
    && value.status === 'conflict_terminal'
    && typeof value.reason === 'string'
    && typeof value.terminalAt === 'number'
    && typeof value.protectionUntil === 'number'
    && isObject(value.hashes)
    && typeof value.hashes.oldSnapshotHash === 'string'
    && typeof value.hashes.newBodyHash === 'string'
    && typeof value.hashes.definitionDigest === 'string';
}

/**
 * 归档 sanitized terminal 摘要（≤4KiB，1000 文件/4MiB 硬上限，30d 保留/7d 最旧清理）。
 * 返回 ok:false + terminal_archive_full 时不写摘要/不删 raw。
 */
export async function archiveReintentTerminalSummary(
  host: OutboxHost,
  intent: ReintentIntent,
  input: { reason: string; opId?: string; terminalAt?: number },
  options?: ReintentWriteOptions,
): Promise<
  | { ok: true; summary: ReintentTerminalSummary; path: string; bytes: number; files: number }
  | { ok: false; code: 'terminal_archive_full'; bytes: number; files: number }
> {
  await assertFence(options);
  const now = options?.now ?? Date.now();
  const terminalAt = input.terminalAt ?? now;
  const summary = buildTerminalSummary(intent, {
    reason: input.reason,
    ...(input.opId ? { opId: input.opId } : {}),
    terminalAt,
  });
  const text = JSON.stringify(summary);
  const bytes = Buffer.byteLength(text, 'utf8');
  const path = reintentTerminalSummaryPath(host.root, intent.reintentKey);
  if (bytes > REINTENT_TERMINAL_SUMMARY_MAX_BYTES) {
    throw new LocalLayerError('storage_full', 'terminal summary 超过 4KiB');
  }
  const existingRaw = await readJsonFile<unknown>(path);
  if (existingRaw !== null) {
    if (!isReintentTerminalSummary(existingRaw) || existingRaw.reintentKey !== intent.reintentKey) {
      throw new LocalLayerError('outbox_conflict', 'terminal summary 冲突');
    }
    if (existingRaw.terminalAt === summary.terminalAt
      && existingRaw.reason === summary.reason
      && canonicalJson(existingRaw) === canonicalJson(summary)) {
      const stat = await summarizeTerminalDir(host.root);
      return { ok: true, summary: existingRaw, path, bytes, files: stat.files };
    }
    if (existingRaw.reason !== summary.reason) {
      throw new LocalLayerError('outbox_conflict', 'terminal summary 已存在且内容不同');
    }
    const stat = await summarizeTerminalDir(host.root);
    return { ok: true, summary: existingRaw, path, bytes: stat.bytes - Buffer.byteLength(JSON.stringify(existingRaw), 'utf8'), files: stat.files };
  }
  await cleanupTerminalSummaries(host, now, options);
  const stat = await summarizeTerminalDir(host.root);
  if (stat.files + 1 > REINTENT_TERMINAL_MAX_FILES
    || stat.bytes + bytes > REINTENT_TERMINAL_MAX_BYTES) {
    await markTerminalArchiveFull(host, stat, now);
    return { ok: false, code: 'terminal_archive_full', bytes: stat.bytes, files: stat.files };
  }
  await assertFence(options);
  await writeJsonDurable(path, summary);
  await clearTerminalArchiveFullMarker(host);
  await options?.fault?.('after-terminal-summary');
  return { ok: true, summary, path, bytes, files: stat.files + 1 };
}

async function summarizeTerminalDir(outboxRoot: string): Promise<{ files: number; bytes: number; entries: Array<{ path: string; terminalAt: number; bytes: number }> }> {
  const dir = reintentTerminalDir(outboxRoot);
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  let files = 0;
  let bytes = 0;
  const items: Array<{ path: string; terminalAt: number; bytes: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.') || entry.name.includes('.tmp-')) continue;
    const path = join(dir, entry.name);
    let raw: unknown = null;
    try {
      const content = await readFile(path, 'utf8');
      raw = JSON.parse(content) as unknown;
      const size = Buffer.byteLength(content, 'utf8');
      files += 1;
      bytes += size;
      if (isReintentTerminalSummary(raw)) {
        items.push({ path, terminalAt: raw.terminalAt, bytes: size });
      }
    } catch {
      // 损坏文件不计数但保留审计；清理只按可解析摘要时间。
    }
  }
  items.sort((left, right) => left.terminalAt - right.terminalAt || left.path.localeCompare(right.path));
  return { files, bytes, entries: items };
}

async function cleanupTerminalSummaries(
  host: OutboxHost,
  now: number,
  options?: ReintentWriteOptions,
): Promise<void> {
  const dir = reintentTerminalDir(host.root);
  const stat = await summarizeTerminalDir(host.root);
  const dataDir = dirname(host.root);
  const auditExistsFor = async (summary: ReintentTerminalSummary): Promise<boolean> => {
    // conflict marker 30d 保留或任一 done/protected 审计文件存在；不依赖 24h 过期 job done。
    const conflictDir = conflictMarkerDir(dataDir);
    const conflictEntries = await readdir(conflictDir, { withFileTypes: true }).catch(() => []);
    for (const entry of conflictEntries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const marker = await readJsonFile<Record<string, unknown>>(join(conflictDir, entry.name));
      if (!marker || marker.state !== 'conflict_terminal') continue;
      if ((Array.isArray(marker.sideIds) && marker.sideIds.includes(summary.oldLeafId))
        || marker.keyHash === sha256Hex(summary.oldLineageRootId)) return true;
    }
    const donePaths = [
      reintentDonePath(host, summary.reintentKey),
      protectedRecordPath(host.reconcileRoot, summary.oldLeafId),
    ];
    for (const p of donePaths) {
      const raw = await readJsonFile<unknown>(p);
      if (raw !== null) return true;
    }
    return false;
  };
  const removeSummary = async (path: string): Promise<void> => {
    await assertFence(options);
    await removeDurable(path);
  };
  // ① 清理 terminalAt+30d<=now 且无审计前提/审计已过期；保守要求 marker 不存在时仅删除。
  for (const item of stat.entries) {
    const raw = await readJsonFile<unknown>(item.path);
    if (!isReintentTerminalSummary(raw)) continue;
    if (item.terminalAt + REINTENT_TERMINAL_RETENTION_MS > now) continue;
    const conflictDir = conflictMarkerDir(dataDir);
    const conflictEntries = await readdir(conflictDir, { withFileTypes: true }).catch(() => []);
    let markerAt = null;
    for (const entry of conflictEntries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const marker = await readJsonFile<Record<string, unknown>>(join(conflictDir, entry.name));
      if (!marker || marker.state !== 'conflict_terminal') continue;
      if ((Array.isArray(marker.sideIds) && marker.sideIds.includes(raw.oldLeafId))
        || marker.keyHash === sha256Hex(raw.oldLineageRootId)) {
        markerAt = typeof marker.createdAt === 'number' ? marker.createdAt : 0;
        break;
      }
    }
    if (markerAt === null || markerAt + REINTENT_TERMINAL_RETENTION_MS <= now) {
      await removeSummary(item.path);
    }
  }
  // ② 若超容量，删最旧且 terminalAt+7d<=now 且存在审计证据的摘要。
  let current = await summarizeTerminalDir(host.root);
  for (const item of current.entries) {
    if (current.files <= REINTENT_TERMINAL_MAX_FILES
      && current.bytes <= REINTENT_TERMINAL_MAX_BYTES - 4096) break;
    if (item.terminalAt + REINTENT_TERMINAL_MIN_RETENTION_MS > now) continue;
    const raw = await readJsonFile<unknown>(item.path);
    if (!isReintentTerminalSummary(raw)) continue;
    if (!(await auditExistsFor(raw))) continue;
    await removeSummary(item.path);
    current = await summarizeTerminalDir(host.root);
  }
  if (current.files < REINTENT_TERMINAL_MAX_FILES
    && current.bytes + REINTENT_TERMINAL_SUMMARY_MAX_BYTES <= REINTENT_TERMINAL_MAX_BYTES) {
    await clearTerminalArchiveFullMarker(host);
  }
  void dir;
}

export async function deleteReintentRawIntent(
  host: OutboxHost,
  intent: ReintentIntent,
  options?: ReintentWriteOptions & { allowOldRetiredCommit?: boolean },
): Promise<void> {
  await assertFence(options);
  const path = reintentIntentPath(host.root, intent.oldLineageRootId);
  const raw = await readJsonFile<ReintentIntent>(path);
  if (!raw) return;
  if (!isReintentIntent(raw) || raw.reintentKey !== intent.reintentKey) {
    throw new LocalLayerError('outbox_conflict', '删除 raw intent 时 reintentKey 不一致');
  }
  // P0-1/P1-2：可恢复 S2/S3 证据的 raw intent 绝不能被删除（仅终态/已提交可清理）。
  // 例外：settleReconcileHold 已写入 authority_committed done 审计并显式允许时，
  // prepared/old-retired intent 可在同一临界区删除；ab-committed 仍禁止。
  let authorityCommittedDone = false;
  if (options?.allowOldRetiredCommit === true && (raw.status === 'prepared' || raw.status === 'old-retired')) {
    const done = await readJsonFile<Record<string, unknown>>(reintentDonePath(host, intent.reintentKey));
    authorityCommittedDone = done !== null
      && done.version === 1 && done.kind === 'reintent_done'
      && done.reintentKey === intent.reintentKey
      && done.outcome === 'authority_committed'
      && done.settledCommitted === true;
  }
  if (raw.status === 'ab-committed'
    || ((raw.status === 'prepared' || raw.status === 'old-retired') && !authorityCommittedDone)) {
    throw new LocalLayerError('outbox_conflict', `禁止删除未终态 raw intent (${raw.status})`);
  }
  await removeDurable(path);
  await options?.fault?.('after-raw-delete');
}

export async function maintenanceLeaseFreshForOutbox(outboxRoot: string, now: number): Promise<boolean> {
  const dataDir = dirname(outboxRoot);
  const lock = await readMaintenanceLock(dataDir);
  return maintenanceLeaseFresh(lock, now);
}

async function readMaintenanceLock(dataDir: string): Promise<Record<string, unknown> | null> {
  const raw = await readJsonFile<unknown>(join(dataDir, 'reconcile', 'maintenance.lock'));
  return isObject(raw) ? raw : null;
}

function maintenanceLeaseFresh(lock: Record<string, unknown> | null, now: number): boolean {
  if (!lock) return false;
  if (lock.version !== 1) return false;
  if (lock.fenced === true || lock.revokedAt !== null && lock.revokedAt !== undefined) return false;
  return typeof lock.leaseUntil === 'number' && now < lock.leaseUntil;
}

/**
 * Sidecar 启动 recovery 末尾调用（同在 LCK-5 内；调用方无需 LCK-3）。
 * 仅执行普通 S0 S0-initial prepared 的 C1/C2/C1d 本地回滚；存在 live maintenance
 * lease / reconcileHold / 不可本地回滚 intent 时 return blocked（调用方置 recoveryBlocked）。
 */
async function terminalSummaryStateValid(
  host: OutboxHost,
  summary: ReintentTerminalSummary,
): Promise<boolean> {
  const activeOld = await readJsonFile<OutboxItem>(host.pathFor(summary.oldLeafId));
  const activeNew = await readJsonFile<OutboxItem>(host.pathFor(summary.newId));
  if (activeOld || activeNew) return false;
  const replaced = await readJsonFile<OutboxItem>(host.replacedPathFor(summary.oldLeafId));
  const dead = await readJsonFile<OutboxItem>(host.deadPathFor(summary.oldLeafId));
  if (summary.oldLeafStateBefore === 'dead') {
    if (!isOutboxItem(dead) || dead.state !== 'dead') return false;
    return oldSnapshotHashOf(dead) === summary.hashes.oldSnapshotHash;
  }
  const candidate = isOutboxItem(replaced) && replaced.state === 'replaced'
    ? replaced
    : (isOutboxItem(dead) && dead.state === 'dead' ? dead : null);
  if (!candidate) return false;
  return oldSnapshotHashOf(candidate) === summary.hashes.oldSnapshotHash;
}

export async function recoverReintentsUnderMutationLock(
  host: ReintentOutboxHost,
  now: number,
): Promise<ReintentRecoveryReport> {
  const fullHost = host as unknown as OutboxHost;
  const outboxRoot = host.root;
  const dataDir = dirname(outboxRoot);
  const report: ReintentRecoveryReport = { recovered: 0, blocked: 0, errors: [] };
  const reasonHost = fullHost as unknown as { recoveryBlockedReason?: string };
  let hasReconcileHold = false;
  let hasTerminalFull = false;
  const maintLock = await readMaintenanceLock(dataDir);
  if (maintenanceLeaseFresh(maintLock, now)) {
    report.blocked += 1;
    reasonHost.recoveryBlockedReason = 'maintenance_active';
    return report;
  }
  const scanHold = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const item = await readJsonFile<OutboxItem>(join(dir, entry.name));
      if (isOutboxItem(item) && item.reconcileHold?.version === 1) {
        report.blocked += 1;
        hasReconcileHold = true;
      }
    }
  };
  await scanHold(fullHost.root);
  if (typeof fullHost.deadRoot === 'string') await scanHold(fullHost.deadRoot);
  if (typeof fullHost.replacedRoot === 'string') await scanHold(fullHost.replacedRoot);

  const intents = await listReintentIntents(outboxRoot);
  const rawIntentKeys = new Set<string>();
  for (const intent of intents) {
    try {
      if (intent.status === 'conflict_terminal') {
        rawIntentKeys.add(intent.reintentKey);
        const summaryRaw = await readJsonFile<unknown>(reintentTerminalSummaryPath(outboxRoot, intent.reintentKey));
        if (isReintentTerminalSummary(summaryRaw)
          && summaryRaw.reintentKey === intent.reintentKey
          && summaryRaw.oldLineageRootId === intent.oldLineageRootId
          && await terminalSummaryStateValid(fullHost, summaryRaw)) {
          // 已有 sanitized summary 且旧 leaf 为合法 replaced/dead 终态、新旧 active 均未发布。
          continue;
        }
        report.blocked += 1;
        if (summaryRaw === null && await isTerminalArchiveFull(fullHost)) {
          hasTerminalFull = true;
        }
        continue;
      }
      const ordinaryInitial = intent.status === 'prepared'
        && !intent.settlementHold
        && (intent.s0Stage === undefined || intent.s0Stage === 'initial');
      if (!ordinaryInitial) {
        report.blocked += 1;
        continue;
      }
      const snapshot = intent.old.oldSnapshot;
      if (!snapshot) {
        report.blocked += 1;
        report.errors.push({ reintentKey: intent.reintentKey, error: 'old_snapshot_missing' });
        continue;
      }
      const expected = expectedReintentIntent(intent);
      const activePath = fullHost.pathFor(intent.old.leafId);
      const deadPath = fullHost.deadPathFor(intent.old.leafId);
      const replacedPath = fullHost.replacedPathFor(intent.old.leafId);
      const intentPath = reintentIntentPath(outboxRoot, intent.oldLineageRootId);
      const owner = `reintent_recovery_${randomUUID()}`;
      const outcome = await fullHost.withLineageLocks(
        [intent.oldLineageRootId, intent.new.id],
        owner,
        now,
        async (): Promise<'recovered' | 'blocked'> => {
          if (intent.old.leafStateBefore === 'active') {
            const active = await readJsonFile<OutboxItem>(activePath);
            const replaced = await readJsonFile<OutboxItem>(replacedPath);
            if (replaced) return 'blocked';
            if (!isOutboxItem(active) || !itemMatchesOldSnapshot(active, snapshot)) return 'blocked';
            if (active.state === 'pending' || active.reintentIntent !== undefined) {
              if (canonicalJson(active.reintentIntent) !== canonicalJson(expected)) return 'blocked';
            }
            const restored: OutboxItem = stripOldLeafTransient(snapshot);
            if (restored.state === 'pending' || restored.state === 'dead' || restored.state === 'replaced') {
              restored.state = 'active';
            } else if (restored.state === undefined) {
              restored.state = 'active';
            }
            delete restored.reconcileHold;
            delete restored.reintentIntent;
            delete restored.reintentPrepared;
            await writeJsonAtomic(activePath, restored);
            await fsyncParentDirectory(activePath);
            const done: ReintentDoneSummary = {
              version: 1,
              kind: 'reintent_done',
              reintentKey: intent.reintentKey,
              outcome: 'rolled_back',
              status: 'rolled_back',
              oldLineageRootId: intent.oldLineageRootId,
              oldLeafId: intent.old.leafId,
              oldLeafStateBefore: intent.old.leafStateBefore,
              newId: intent.new.id,
              terminalAt: now,
              createdAt: now,
              updatedAt: now,
            };
            await writeJsonDurable(reintentDonePath(fullHost, intent.reintentKey), done);
            await removeDurable(intentPath);
            return 'recovered';
          }
          if (intent.old.leafStateBefore === 'dead') {
            const active = await readJsonFile<OutboxItem>(activePath);
            const replaced = await readJsonFile<OutboxItem>(replacedPath);
            const dead = await readJsonFile<OutboxItem>(deadPath);
            if (active || replaced) return 'blocked';
            if (!isOutboxItem(dead) || !itemMatchesOldSnapshot(dead, snapshot)) return 'blocked';
            if (dead.reintentIntent !== undefined && canonicalJson(dead.reintentIntent) !== canonicalJson(expected)) {
              return 'blocked';
            }
            const restored: OutboxItem = stripOldLeafTransient(snapshot);
            restored.state = 'dead';
            delete restored.reconcileHold;
            delete restored.reintentIntent;
            delete restored.reintentPrepared;
            await writeJsonAtomic(deadPath, restored);
            await fsyncParentDirectory(deadPath);
            const done: ReintentDoneSummary = {
              version: 1,
              kind: 'reintent_done',
              reintentKey: intent.reintentKey,
              outcome: 'rolled_back',
              status: 'rolled_back',
              oldLineageRootId: intent.oldLineageRootId,
              oldLeafId: intent.old.leafId,
              oldLeafStateBefore: intent.old.leafStateBefore,
              newId: intent.new.id,
              terminalAt: now,
              createdAt: now,
              updatedAt: now,
            };
            await writeJsonDurable(reintentDonePath(fullHost, intent.reintentKey), done);
            await removeDurable(intentPath);
            return 'recovered';
          }
          return 'blocked';
        },
      );
      if (outcome === 'recovered') report.recovered += 1;
      else report.blocked += 1;
    } catch (error) {
      report.blocked += 1;
      report.errors.push({
        reintentKey: intent.reintentKey,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const terminalDir = reintentTerminalDir(outboxRoot);
  const terminalEntries = await readdir(terminalDir, { withFileTypes: true }).catch(() => []);
  for (const entry of terminalEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) continue;
    const raw = await readJsonFile<unknown>(join(terminalDir, entry.name));
    if (!isReintentTerminalSummary(raw)) continue;
    if (rawIntentKeys.has(raw.reintentKey)) continue;
    if (await terminalSummaryStateValid(fullHost, raw)) continue;
    report.blocked += 1;
  }
  if (report.blocked > 0) {
    reasonHost.recoveryBlockedReason = hasReconcileHold
      ? 'reconcile_hold'
      : hasTerminalFull
        ? 'terminal_archive_full'
        : 'reintent_pending';
  } else {
    reasonHost.recoveryBlockedReason = undefined;
  }
  return report;
}

export interface DeadCleanupProtection {
  protected: boolean;
  protectionUntil?: number;
  reason?: string;
}

/**
 * cleanupDead 在同一 LCK-5/6 临界区内的保护判定（不释放锁）。
 * protected 缺失/落后时用 done completed 摘要的 protectionUntil 兜底并修正 protected。
 */
export async function deadCleanupProtection(
  host: OutboxHost,
  item: OutboxItem,
  now: number,
): Promise<DeadCleanupProtection> {
  if (item.reconcileHold?.version === 1) return { protected: true, reason: 'reconcile_hold' };
  const oldId = item.id;
  const deadAt = typeof item.deadAt === 'number' ? item.deadAt : item.createdAt;
  let protectionUntil = 0;
  let reason: string | undefined;
  const protectedRaw = await readProtectedRecord(host.reconcileRoot, oldId);
  if (protectedRaw) {
    protectionUntil = Math.max(protectionUntil, protectedRaw.protectionUntil);
    reason = 'protected';
  }
  // done/reintent-* 摘要（completed / authority_committed）保护兜底
  const doneDir = join(host.reconcileRoot, REINTENT_DONE_DIR);
  const doneEntries = await readdir(doneDir, { withFileTypes: true }).catch(() => []);
  for (const entry of doneEntries) {
    if (!entry.isFile() || !entry.name.startsWith('reintent-') || !entry.name.endsWith('.json')) continue;
    const raw = await readJsonFile<Record<string, unknown>>(join(doneDir, entry.name));
    if (!raw || raw.kind !== 'reintent_done') continue;
    if (raw.oldLeafId !== oldId && raw.oldLineageRootId !== oldId) continue;
    if (raw.outcome !== 'completed' && raw.outcome !== 'authority_committed') continue;
    const doneProtection = typeof raw.protectionUntil === 'number'
      ? raw.protectionUntil
      : typeof raw.terminalAt === 'number'
        ? protectionUntilOf(deadAt, raw.terminalAt)
        : 0;
    if (doneProtection > protectionUntil) {
      protectionUntil = doneProtection;
      reason = 'done_protection';
      const terminalAt = typeof raw.terminalAt === 'number' ? raw.terminalAt : now;
      if (!protectedRaw || protectedRaw.protectionUntil < doneProtection) {
        const record: ReintentProtectedRecord = {
          version: 1,
          oldId,
          lineageRootId: item.lineageRootId ?? oldId,
          reintentKey: typeof raw.reintentKey === 'string' ? raw.reintentKey : '',
          deadAt,
          terminalAt,
          protectionUntil: doneProtection,
        };
        await writeJsonAtomic(protectedRecordPath(host.reconcileRoot, oldId), record).catch(() => undefined);
        await fsyncParentDirectory(protectedRecordPath(host.reconcileRoot, oldId)).catch(() => undefined);
      }
    }
  }
  // active reintent intents 引用
  const intents = await listReintentIntents(host.root);
  for (const intent of intents) {
    if (intent.oldLineageRootId === oldId || intent.old.leafId === oldId || intent.old.oldSnapshot?.id === oldId) {
      if (intent.status !== 'rolled_back' && intent.status !== 'conflict_terminal') {
        return { protected: true, reason: 'active_reintent', protectionUntil: Math.max(protectionUntil, now + 1) };
      }
    }
  }
  // terminal summaries 引用
  const termDir = reintentTerminalDir(host.root);
  const termEntries = await readdir(termDir, { withFileTypes: true }).catch(() => []);
  for (const entry of termEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const raw = await readJsonFile<unknown>(join(termDir, entry.name));
    if (!isReintentTerminalSummary(raw)) continue;
    if (raw.oldLeafId !== oldId && raw.oldLineageRootId !== oldId) continue;
    const until = Math.max(raw.protectionUntil, raw.terminalAt + REINTENT_TERMINAL_RETENTION_MS);
    if (until > protectionUntil) {
      protectionUntil = until;
      reason = 'terminal_summary';
    }
  }
  // conflict markers 引用（30d 保留）
  const conflictDir = conflictMarkerDir(dirname(host.root));
  const conflictEntries = await readdir(conflictDir, { withFileTypes: true }).catch(() => []);
  for (const entry of conflictEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const raw = await readJsonFile<Record<string, unknown>>(join(conflictDir, entry.name));
    if (!raw) continue;
    const sideIds = Array.isArray(raw.sideIds) ? raw.sideIds.filter((v): v is string => typeof v === 'string') : [];
    if (!sideIds.includes(oldId) && raw.oldLeafId !== oldId) continue;
    const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : raw.createdAt;
    if (typeof updatedAt === 'number') {
      const until = updatedAt + REINTENT_TERMINAL_RETENTION_MS;
      if (until > protectionUntil) {
        protectionUntil = until;
        reason = 'conflict_marker';
      }
    }
  }
  if (protectionUntil > now) {
    return { protected: true, protectionUntil, ...(reason ? { reason } : {}) };
  }
  return { protected: false };
}

/** 只读 sanitized summary 校验（sidecar/coordinator 均不读取 raw body）。 */
export async function readReintentTerminalSummary(
  outboxRoot: string,
  reintentKey: string,
): Promise<ReintentTerminalSummary | null> {
  const raw = await readJsonFile<unknown>(reintentTerminalSummaryPath(outboxRoot, reintentKey));
  return isReintentTerminalSummary(raw) ? raw : null;
}

/** 供测试/诊断：返回 intent 状态摘要（不含 body/oldSnapshot）。 */
export function summaryOfIntent(intent: ReintentIntent): Record<string, unknown> {
  return {
    oldLineageRootId: intent.oldLineageRootId,
    reintentKey: intent.reintentKey,
    status: intent.status,
    s0Stage: intent.s0Stage ?? 'initial',
    reason: intent.reason,
    oldLeafId: intent.old.leafId,
    oldLeafStateBefore: intent.old.leafStateBefore,
    newId: intent.new.id,
    createdAt: intent.createdAt,
    updatedAt: intent.updatedAt,
    attempts: intent.attempts,
  };
}

// Outbox re-intent（C2.1）模块边界/类型骨架。
//
// 本模块只固定 C2.1 接入所需的路径与数据契约；不实现 graph reconcile、
// re-intent 状态机或任何自动维护业务（后续 C2.1 在此填充）。
// C2.1 逻辑不得写回 local-layer.ts / main.ts / memory-capability.mjs。

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { OutboxHost } from './host.js';
import type { OutboxItem } from './types.js';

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

/**
 * C2.1 recovery 入口占位：最小骨架不执行任何读写/恢复；C2.1 在同名模块填充。
 * 调用方必须已持有 outbox mutation lock（LCK-5）。
 */
export async function recoverReintentsUnderMutationLock(
  _host: ReintentOutboxHost,
  _now: number,
): Promise<ReintentRecoveryReport> {
  return { recovered: 0, blocked: 0, errors: [] };
}

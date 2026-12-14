// Outbox lineage / rotation 的稳定数据形状（C1）。
//
// 本模块只定义磁盘格式、路径与纯函数，不读图/事件日志，也不导入 local-layer，
// 避免 rotation 协议与 outbox 实现形成运行时循环依赖。
//
// 磁盘布局（相对 `<dataDir>/outbox`）：
//   <id>.json                  活动根；旧 reader 只执行 state 缺省/active 的叶子
//   replaced/<id>.json         已退休父项；永不重放，只用于 lineage 审计
//   readers/<instanceId>.json  C1 reader 心跳；arm/recovery 据此判断是否有活跃 reader
//   rotation.armed             operator 显式确认旧 reader 已停止后的 TTL 窗口
//   rotation.lock              mutation lock（跨进程串行 rotation）
//   locks/lineage/<hash>.json  lineage lock（同一 lineage 串行 rotation）
//   intents/<id>.json          rotation intent 的独立镜像（可选审计；权威 intent 在父项上）

import { createHash } from 'node:crypto';

export type OutboxState = 'active' | 'dead' | 'replaced' | 'pending';

export interface OutboxAmbiguity {
  code: string;
  at: number;
  /** timeout/partial 等可能已提交：粘滞，直到 C2 或人工 resolve 清除。 */
  possibleCommit: boolean;
}

/**
 * 父项上的 durability intent。`accepted:false` 表示尚未通过 lease 检查；
 * 只有 `accepted:true` 才允许 recovery 继续 rename/写 child。
 * 这样被拒绝的 rotation 不会被 recovery 误执行。
 */
export interface OutboxRotationIntent<TChild = unknown> {
  version: 1;
  accepted: boolean;
  reason: string;
  createdAt: number;
  owner: string;
  parentId: string;
  lineageRootId: string;
  generation: number;
  child: TChild;
  childBodyHash: string;
  childRequestId: string;
}

export interface OutboxReaderHeartbeat {
  version: string;
  instanceId: string;
  pid: number;
  processStartTime: number;
  startedAt: number;
  heartbeatAt: number;
  leaseUntil: number;
  readOnly: boolean;
  /** readOnly 身份绑定到具体 arm；arm 过期/更换后失效。 */
  armId?: string;
  armGeneration?: number;
  armExpiresAt?: number;
}

export interface OutboxRotationArm {
  version: 1;
  id: string;
  generation: number;
  armedAt: number;
  expiresAt: number;
  readersStopped: true;
}

export interface OutboxRotationLockRecord {
  version: 1;
  owner: string;
  pid: number;
  processStartTime: number;
  acquiredAt: number;
  leaseUntil: number;
  heartbeatAt: number;
  kind: 'mutation' | 'lineage';
  lineageRootId?: string;
}

/** stale lock 回收 guard：同一时刻只允许一个进程 rename/delete stale lock。 */
export interface OutboxRotationReclaimGuard {
  version: 1;
  owner: string;
  pid: number;
  processStartTime: number;
  acquiredAt: number;
  leaseUntil: number;
  heartbeatAt: number;
}

export const OUTBOX_REPLACED_DIR = 'replaced';
export const OUTBOX_READERS_DIR = 'readers';
export const OUTBOX_LOCKS_DIR = 'locks';
export const OUTBOX_LINEAGE_LOCKS_DIR = 'locks/lineage';
export const OUTBOX_ROTATION_ARM_FILE = 'rotation.armed';
export const OUTBOX_ROTATION_LOCK_FILE = 'rotation.lock';
export const OUTBOX_ROTATION_RECLAIM_FILE = 'rotation.reclaim';
export const OUTBOX_ROTATION_ARM_TTL_MS = 10 * 60 * 1000;
export const OUTBOX_READER_HEARTBEAT_MS = 15_000;
export const OUTBOX_READER_LEASE_MS = 60_000;
export const OUTBOX_ROTATION_LOCK_LEASE_MS = 30_000;
export const OUTBOX_ROTATION_RECLAIM_LEASE_MS = 5_000;
export const OUTBOX_MAX_GENERATION = 5;
export const OUTBOX_FAILURE_HISTORY_MAX = 20;

const ROTATION_BODY_HASH_KEYS = new Set(['lineageRootId', 'generation', 'parentId', 'state']);

function stableStringify(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([key, entry]) => entry !== undefined && !ROTATION_BODY_HASH_KEYS.has(key))
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`);
  return `{${entries.join(',')}}`;
}

/** 只用于 rotation intent 的 body 校验；忽略 rotation 自身注入的 lineage 字段。 */
export function outboxBodyHash(body: unknown): string {
  return createHash('sha256').update(stableStringify(body), 'utf8').digest('hex');
}

export function lineageLockName(lineageRootId: string): string {
  return `${createHash('sha256').update(lineageRootId, 'utf8').digest('hex')}.json`;
}

/** 旧 reader 与 C1 replay 共用的可执行判定：state 缺省或 active 才可执行。 */
export function isExecutableOutboxState(value: unknown): boolean {
  return value === undefined || value === 'active';
}

export function isRotationIntent(value: unknown): value is OutboxRotationIntent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const intent = value as Partial<OutboxRotationIntent>;
  return intent.version === 1
    && typeof intent.accepted === 'boolean'
    && typeof intent.reason === 'string'
    && typeof intent.createdAt === 'number'
    && typeof intent.owner === 'string'
    && typeof intent.parentId === 'string'
    && typeof intent.lineageRootId === 'string'
    && typeof intent.generation === 'number'
    && typeof intent.childBodyHash === 'string'
    && typeof intent.childRequestId === 'string'
    && intent.child !== undefined;
}

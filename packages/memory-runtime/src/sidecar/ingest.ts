// 记忆沉降：ingest → 本地 staging（非权威）→ 候选 → capability `/write`
// → capability `/detail` → 忆云。
//
// 0.3 范围：
// - 请求/chunk/candidate 校验与大小/数量限制；
// - requestId / Idempotency-Key 幂等；chunk 内容 hash 与 (threadId,messageId) 去重；
// - 沉浸式总是按域采集：chunk 先写 `<home>/memory-runtime/staging`，成功沉降后删除；
// - 宿主候选直接写；无候选时确定性 heuristic；全非法 422；
// - 域路由与 provenance；禁止跨 Agent 写入；
// - 记录写入成功后按目标 domain 写 DetailRecord；同一文本多域按域复制；
// - 详情写入失败进有界 outbox；staging 只保留到 TTL；没有可链接记录时不写详情；
// - capability 暂不可用时记录进 outbox，成功即删；不做第二权威。
//
// 不实现 checkpoint 读取；不 import @mebular/core，不打开 GraphStore/EventLog，
// 所有持久记忆与详情只经 capability client 写入。

import { reconcileDeletionReplacements } from './outbox/intents-replacement.js';
import type { OutboxHost } from './outbox/host.js';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import * as deletionCore from './outbox/types.js';
import {
  classifyDeletionBatchItems,
  filterB1WriteEvidence,
  filterDetailSpanEntries,
  type DeletionBatchAuditEntry,
} from './outbox/codec.js';
import {
  buildB1EvidenceChunks,
  evaluateB1NormalizedCandidate,
  extractionMetaForRequest,
  heuristicEvidenceForCandidate,
  prepareModelCandidateForB1,
  sortAndTrimDetailItems,
} from './b1-ingest.js';
import {
  MAX_EVIDENCE_CANDIDATES_PER_BATCH,
  type EvidenceChunk,
  type EvidenceMeta,
} from './evidence.js';
import {
  B1_NORMALIZATION_UNICODE_VERSION,
  B1_NORMALIZATION_VERSION,
} from './normalization.js';
import { resolveB1RuntimeContext, type B1RuntimeContext } from './b1-release-gate.js';
import { isModelExtractor } from './role-policy.js';
import {
  buildDetailAttestationBody,
  buildWriteAttestationBody,
  computeDetailItemDigests,
  computeWriteItemDigests,
  sortDetailSpans,
} from './provenance-attestation.js';
import type { B1CandidateExtractionMeta } from './candidates.js';
import {
  finalizeB1DetailProvenance,
  finalizeB1WriteProvenance,
  type B1WriteIdentity,
} from './b1-ingest.js';
import {
  CapabilityClient,
  CapabilityClientError,
  type CapabilityDetailRecord,
  type CapabilityDetailWriteItem,
} from './capability-client.js';
import { SIDECAR_RUNTIME_VERSION, type SidecarConfig } from './config.js';
import {
  agentDomain,
  isValidAgentId,
  isValidThreadId,
  normalizeDomain,
  type SidecarPolicy,
} from './domains.js';
import {
  canonicalJson,
  clientItemIdFor,
  normalizeCandidate,
  routeCandidate,
  sha256Hex,
  toWriteItem,
  validateCandidates,
  type CandidateInput,
  type CapabilityWriteItem,
  type RoutedCandidate,
} from './candidates.js';
import { SidecarSettlementError } from './errors.js';
import { heuristicCandidates } from './heuristic.js';
import type { LifecycleGate } from './lifecycle-gate.js';
import {
  LocalLayerError,
  type OutboxCommitted,
  type OutboxFailureView,
  type OutboxFinalizeMarker,
  type OutboxItem,
  type OutboxReplayCompletion,
  type SidecarLocalLayer,
} from './local-layer.js';
import type {
  InferenceExtractionResult,
  InferenceSourceSelection,
  SidecarInferenceProvider,
} from './inference-provider.js';
import { redactText } from './text.js';
import type {
  DeletionLedgerState,
  DetailRetentionClass,
  ExtractionBatchLedgerEntry,
  ExtractionBatchLedgerOptions,
  ExtractionBatchLedgerPendingView,
  ExtractionBatchLedgerRow,
  ExtractionBatchLedgerStats,
  RawChunk,
  RuntimeDetailKind,
  SidecarDeletionMirrorOptions,
  SidecarDeletionMirrorStats,
} from '../runtime/types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
export const MAX_INGEST_CHUNKS = 100;
export const MAX_DETAIL_ITEMS_PER_WRITE = 100;
/** 与 core `MAX_DETAIL_RECORD_IDS` 一致；超限显式失败，绝不截断。 */
export const MAX_DETAIL_RECORD_IDS = 200;
export const IDEMPOTENCY_TTL_MS = DAY_MS;
export const EXTRACTION_TTL_MS = DAY_MS;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const EXTRACTION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const RAW_CHUNK_ID_RE = /^rc_[A-Za-z0-9]{8,}$/;
const ROLES = ['user', 'assistant', 'system', 'tool'] as const;
const MIMES = ['text/plain', 'text/markdown', 'application/json'] as const;
const EXTRACTORS = ['auto', 'heuristic', 'local', 'host', 'api'] as const;
const DETAIL_KINDS = ['raw_chunk', 'message', 'tool_output', 'document_slice'] as const;
const SENSITIVE_FIELD_RE = /^(?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|credential|private[-_]?key)$/i;
const SAFE_REDACTION_RULE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const DETAIL_RETENTION_DAYS: Record<Exclude<DetailRetentionClass, 'pinned'>, number> = {
  conversation: 30,
  tool_output: 7,
  document_slice: 90,
};

export type IngestExtractor = (typeof EXTRACTORS)[number];
export type IngestExtractorKind = 'heuristic' | 'local' | 'api' | 'host';

export interface IngestChunkInput {
  id?: string;
  role?: (typeof ROLES)[number];
  detailKind?: RuntimeDetailKind;
  /** pinned 只能走 user/system 治理；普通 ingest 不允许借此延长保留。 */
  retentionClass?: DetailRetentionClass;
  text: string;
  mime?: (typeof MIMES)[number];
  at?: number;
  messageId?: string;
  turn?: number;
  chunkIndex?: number;
  contentHash?: string;
  redaction?: { applied: boolean; rules: string[] };
  expiresAt?: number;
}

export interface IngestRequest {
  requestId?: string;
  agentId: string;
  agentName?: string;
  /** 旧适配器兼容别名；只能与顶层 agentId 一致。 */
  actor?: { type?: string; agentId?: string };
  threadId?: string;
  domain?: string;
  /** @deprecated 不再控制行为；出现时只记 legacy_capture_ignored。 */
  capture?: unknown;
  extractor?: IngestExtractor;
  allowRemote?: boolean;
  chunks?: IngestChunkInput[];
  candidates?: unknown[];
  [key: string]: unknown;
}

export interface IngestRecordView {
  id: string;
  /** 内部证据映射键；不是 Detail ID，也不是前向图引用。 */
  clientItemId?: string;
  type?: string;
  kind: string;
  domain: string;
  status?: string;
  duplicate?: boolean;
  /** 本次写入替代的旧事实 id（记录级修正）。 */
  superseded?: string[];
}

export interface IngestDetailView {
  /** 成功写入/复用的 DetailRecord id。 */
  ids: string[];
  written: number;
  duplicates: number;
  /** 已进入 outbox 等待重试的详情条数。 */
  queued: number;
  failed: number;
}

export interface IngestExtractionView {
  id: string;
  status: 'pending' | 'completed' | 'failed';
  extractor: IngestExtractorKind;
  model?: string;
  records: IngestRecordView[];
  detailIds: string[];
  warnings: string[];
  degraded: boolean;
  expiresAt?: number;
}

export interface IngestResult {
  accepted: { chunks: number; records: number };
  /** 本地 staging chunk id；不是权威，只用于排障。 */
  stagingChunkIds: string[];
  /** @deprecated 兼容别名；等于 stagingChunkIds。 */
  rawChunkIds: string[];
  /** 已确认写入的 DetailRecord id。 */
  detailIds: string[];
  detail: IngestDetailView;
  records: IngestRecordView[];
  extraction: IngestExtractionView;
  queued: boolean;
  duplicate: boolean;
  degraded: boolean;
  warnings: string[];
}

export interface IngestHttpResult {
  status: 200 | 202;
  data: IngestResult;
  warnings: string[];
  degraded: boolean;
}

export interface IngestExtractionResult {
  extraction: IngestExtractionView;
  queued: boolean;
  degraded: boolean;
  warnings: string[];
}

export interface IngestErrorView {
  code: string;
  message: string;
  at: number;
}

export interface IngestStatsSnapshot {
  ingested: number;
  settled: number;
  failed: number;
  queued: number;
  degraded: boolean;
  lastError: IngestErrorView | null;
  finalizePending: number;
  finalizeExhausted: number;
}

export interface OutboxReplaySummary {
  settled: number;
  retried: number;
  dead: number;
  remaining: number;
  errors: IngestErrorView[];
}

export interface IngestServiceOptions {
  config: SidecarConfig;
  local: SidecarLocalLayer;
  client: CapabilityClient | null;
  identity: {
    cloudId: string | null;
    profileId: string | null;
    hostId: string | null;
    userId?: string | null;
  };
  policy?: SidecarPolicy | null;
  inference?: SidecarInferenceProvider | null;
  lifecycle?: LifecycleGate | null;
  /** Hidden code-level test/embedding dependencies (never config/env/UI). */
  dependencies?: {
    b1ReleaseGate?: boolean;
    releaseGate?: boolean;
    runtimeUnicodeSupported?: boolean;
    runtimeUnicodeVersion?: string;
    [key: string]: unknown;
  };
  /** Hidden code-level aliases for test/embedding injection only. */
  b1ReleaseGate?: boolean;
  runtimeUnicodeSupported?: boolean;
  runtimeUnicodeVersion?: string;
  now?: () => number;
  idempotencyTtlMs?: number;
  extractionTtlMs?: number;
  /** S2：删除 mirror/batch ledger 所在数据目录；缺省 local.root。 */
  deletionDataDir?: string;
}

interface StoredExtraction {
  version: 1;
  id: string;
  status: 'pending' | 'completed' | 'failed';
  extractor: IngestExtractorKind;
  model?: string;
  records: IngestRecordView[];
  detailIds: string[];
  warnings: string[];
  /** 结构化 Detail 失败；retryable=false 才阻止 extraction completed。 */
  detailFailures?: Array<{ code: string; retryable: boolean }>;
  /** record 永久失败的内部事实；即使 retry child 仍活动，extraction 也已 failed。 */
  permanentFailures?: PermanentFailure[];
  degraded: boolean;
  expiresAt: number;
  createdAt: number;
  agentId: string;
  agentName?: string;
  threadId?: string;
  domain?: string;
  stagingChunkIds: string[];
  /** @deprecated 旧字段兼容；等于 stagingChunkIds。 */
  rawChunkIds: string[];
  messageIds: string[];
  /** 属于该 extraction 的 outbox 依赖；用于双向重放与终态收口。 */
  outboxIds?: string[];
  extractionMeta?: B1CandidateExtractionMeta;
  originCreatedAt?: number;
  originExplicit?: boolean;
}

interface IdempotencyEntry {
  version: 1;
  at: number;
  bodyHash: string;
  status: 200 | 202;
  data: IngestResult;
}

interface PermanentFailure {
  code: string;
  retryable: false;
}

type ReplaySettlement = boolean | { outcome: 'dead'; failure: OutboxFailureView };

interface SettlementOutcome {
  records: IngestRecordView[];
  queued: boolean;
  failed: number;
  permanentFailures: PermanentFailure[];
  degraded: boolean;
  warnings: string[];
  status: 'completed' | 'pending' | 'failed';
}

interface ReplayRecordClassification {
  records: IngestRecordView[];
  retryableItems: CapabilityWriteItem[];
  permanentFailures: PermanentFailure[];
  failure: OutboxFailureView | null;
}

interface DetailResponseClassification {
  resultByClientItemId: Map<string, Record<string, unknown>>;
  failures: Array<{ code: string; retryable: boolean }>;
  permanentFailure: OutboxFailureView | null;
}

interface DetailSettlementOutcome {
  ids: string[];
  /** 缺项/响应不一致/回读异常：record 原批不得 split 或 dead。 */
  unknown: boolean;
  written: number;
  duplicates: number;
  queued: number;
  failed: number;
  warnings: string[];
  queuedRequestIds: string[];
  failures: Array<{ code: string; retryable: boolean }>;
}

interface CandidateEvidence {
  stagingChunkIds: string[];
  messageIds: string[];
  b1Evidence?: EvidenceMeta[];
}

interface CandidateContext {
  agentId: string;
  agentName?: string;
  threadId: string | null;
  messageIds: string[];
  stagingChunkIds: string[];
  /** 本次沉降的稳定 extraction id；无 staging 的 candidate-only ingest 也用它关联 outbox。 */
  extractionId?: string;
  extractor: IngestExtractorKind;
  model: string | null;
  source: 'runtime' | 'host';
  evidenceByClientItemId?: Map<string, CandidateEvidence>;
  b1?: B1RuntimeContext;
  b1Extraction?: B1CandidateExtractionMeta;
  receivedAt?: number;
  /** W2 S2：最早合法 origin 时间与显式标志（仅显式 true 为真），随 outbox meta 持久化。 */
  originCreatedAt?: number;
  originExplicit?: boolean;
}

interface FactIdentity {
  subject: string;
  predicate: string;
  object: string;
}

/** 候选/记录的统一同键三元组（preference 兼容 entity/preferenceType/value 形状）。 */
function factIdentityOf(content: unknown, kind: string): FactIdentity | null {
  if (!isObject(content) || (kind !== 'fact' && kind !== 'preference')) return null;
  const subject = typeof content.subject === 'string'
    ? content.subject
    : typeof content.entity === 'string' ? content.entity : null;
  const predicate = typeof content.predicate === 'string'
    ? content.predicate
    : typeof content.preferenceType === 'string' ? content.preferenceType : null;
  const object = typeof content.object === 'string'
    ? content.object
    : typeof content.value === 'string' ? content.value : null;
  if (subject === null || predicate === null || object === null) return null;
  return { subject, predicate, object };
}

function factIdentityOfRecord(record: Record<string, unknown>): FactIdentity | null {
  const kind = typeof record.kind === 'string' ? record.kind : (record.type === 'fact' ? 'fact' : '');
  if (kind !== 'fact' && kind !== 'preference' && record.type !== 'fact') return null;
  return factIdentityOf(record.content, kind === 'preference' ? 'preference' : 'fact');
}

/** fact 是否仍为当前事实；缺失/0/null 视为开放窗口。 */
function recordIsCurrent(record: Record<string, unknown>, now: number): boolean {
  if (record.deletedAt !== undefined && record.deletedAt !== null) return false;
  const validFrom = typeof record.validFrom === 'number' ? record.validFrom : null;
  if (validFrom !== null && validFrom > now) return false;
  const validTo = typeof record.validTo === 'number' ? record.validTo : null;
  return validTo === null || validTo === 0 || validTo > now;
}

/**
 * 本地预筛：明显由其他 Agent / user / system 写入的旧记录不自动附加 supersedes，
 * 避免 capability 因权限拒绝整个新事实写入；最终权限仍由 capability 强制。
 * provenance 缺失时交给 capability 判定。
 */
function mayAutoSupersede(record: Record<string, unknown>, agentId: string): boolean {
  const provenance = isObject(record.provenance) ? record.provenance : {};
  const writerType = typeof provenance.writerType === 'string' ? provenance.writerType : null;
  const writerId = typeof provenance.writerId === 'string' ? provenance.writerId : null;
  if (writerType === 'user' || writerType === 'system') return false;
  if (writerType === 'agent' && writerId !== null && writerId !== agentId) return false;
  return true;
}

function capabilityScopeFor(
  client: CapabilityClient | null,
  route: string,
  key: string,
  body: unknown,
): OutboxItem['meta'] {
  const tokenId = client?.tokenId?.() ?? null;
  if (!tokenId) return undefined;
  const scopeHash = sha256Hex(canonicalJson({ v: 1, scope: 'capability-idempotency', tokenId, route, key }));
  return {
    capabilityScope: {
      v: 1,
      scopeHash,
      route,
      requestId: key,
      bodyHash: sha256Hex(canonicalJson(body)),
      tokenId,
    },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function earliestSafeTime(...values: unknown[]): number | undefined {
  let min: number | undefined;
  for (const value of values) {
    if (!deletionCore.isSafeTime(value)) continue;
    const at = value as number;
    if (min === undefined || at < min) min = at;
  }
  return min;
}

/** ingest 的统一最小化边界：候选、staging、模型输入与 outbox 共用相同脱敏规则。 */
function minimizeValue(value: unknown, key?: string): unknown {
  if (typeof value === 'string') {
    if (key && SENSITIVE_FIELD_RE.test(key)) return '[redacted]';
    return redactText(value).text;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => minimizeValue(entry));
  const out: Record<string, unknown> = {};
  for (const [entryKey, entryValue] of Object.entries(value as Record<string, unknown>)) {
    if (entryValue !== undefined) out[entryKey] = minimizeValue(entryValue, entryKey);
  }
  return out;
}

/** Idempotency body hash explicitly excludes `at` fields (never part of identity). */
function bodyHashInputOf(input: Record<string, unknown>): Record<string, unknown> {
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map((entry) => strip(entry));
    if (!isObject(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === 'at') continue;
      out[key] = strip(entry);
    }
    return out;
  };
  return strip(input) as Record<string, unknown>;
}

function safeRedactionRules(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((rule): rule is string =>
    typeof rule === 'string' && SAFE_REDACTION_RULE_RE.test(rule)))].slice(0, 64);
}

/** 幂等哈希、staging、模型和 capability/outbox 必须使用同一份规范化输入。 */
function normalizeIngestRequest(input: Record<string, unknown>): Record<string, unknown> {
  const normalized = minimizeValue(input) as Record<string, unknown>;
  if (Array.isArray(normalized.chunks)) {
    normalized.chunks = normalized.chunks.map((value) => {
      if (!isObject(value) || !isObject(value.redaction)) return value;
      return {
        ...value,
        redaction: {
          ...value.redaction,
          rules: safeRedactionRules(value.redaction.rules),
        },
      };
    });
  }
  return normalized;
}

function safeErrorMessage(error: unknown): string {
  return redactText(String((error as Error)?.message ?? error ?? 'sidecar 内部错误')).text.slice(0, 512);
}

function candidateEvidenceKey(candidate: {
  kind: string;
  content: Record<string, unknown>;
  domainHint?: string | null;
  validFrom?: number;
  validTo?: number;
}): string {
  return [
    candidate.kind,
    candidate.domainHint ?? '',
    canonicalJson(candidate.content),
    candidate.validFrom ?? '',
    candidate.validTo ?? '',
  ].join('\u0000');
}

function stringEvidence(value: unknown, max = 100): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0))]
    .slice(0, max);
}

function invalid(message: string, details?: unknown): never {
  throw new SidecarSettlementError('invalid_request', message, { status: 400, details });
}

function requireObject(value: unknown, name: string): Record<string, unknown> {
  if (!isObject(value)) invalid(`${name} 必须是对象`);
  return value;
}

function enumValue<T extends string>(value: unknown, values: readonly T[], name: string, fallback: T): T {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string' && (values as readonly string[]).includes(value)) return value as T;
  throw new SidecarSettlementError('invalid_request', `${name} 不是合法取值`, {
    status: 400,
    details: { field: name },
  });
}

function optionalText(value: unknown, field: string, maxChars: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > maxChars) {
    throw new SidecarSettlementError('invalid_request', `${field} 必须是 1–${maxChars} 字符的字符串`, {
      status: 400,
      details: { field },
    });
  }
  return value;
}

function optionalPositiveNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new SidecarSettlementError('invalid_request', `${field} 必须是非负有限数字`, {
      status: 400,
      details: { field },
    });
  }
  return value;
}

function optionalNonNegativeInt(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new SidecarSettlementError('invalid_request', `${field} 必须是非负整数`, {
      status: 400,
      details: { field },
    });
  }
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') {
    throw new SidecarSettlementError('invalid_request', `${field} 必须是布尔值`, { status: 400 });
  }
  return value;
}

function nowView(at: number, code: string, message: string): IngestErrorView {
  return { code, message, at };
}

function appendWarnings(target: string[], values: readonly string[]): void {
  for (const value of values) {
    if (value.length > 0 && !target.includes(value)) target.push(value);
  }
}

function errorView(error: unknown, at: number): IngestErrorView {
  if (error instanceof SidecarSettlementError) {
    return nowView(at, error.code, safeErrorMessage(error));
  }
  if (error instanceof CapabilityClientError) {
    return nowView(at, error.code, safeErrorMessage(error));
  }
  if (error instanceof LocalLayerError) {
    return nowView(at, error.code, safeErrorMessage(error));
  }
  return nowView(at, 'internal', safeErrorMessage(error));
}

function retryableCapabilityError(error: unknown): boolean {
  if (error instanceof CapabilityClientError) {
    // 撤销/模式不一致是生命周期信号：保留既有 queued 项，但绝不新建 outbox。
    if (error.code === 'capability_disabled' || error.code === 'mode_mismatch') return false;
    if (error.retryable) return true;
    // token 轮换/网络可能在恢复后成功；保留在 outbox 中等待重放。
    if (error.status === 401 || error.status === 0) return true;
    if (error.status === 429 || error.status >= 500) return true;
    return false;
  }
  // 非 capability 的未知网络错误按暂时失败处理，不丢已接收数据。
  return true;
}

/**
 * 只有完整、无歧义的逐项响应才能分类/拆分。任何 unknown/malformed 都返回 null，
 * 调用方必须保留原 requestId 和原批次 retry，不能用可识别的子集提前结算。
 */
function classifyRecordResponse(
  items: readonly CapabilityWriteItem[],
  data: unknown,
  at: number,
): ReplayRecordClassification | null {
  if (!isObject(data) || !Array.isArray(data.results)) return null;
  if (items.length === 0 || data.results.length !== items.length) return null;
  if (typeof data.failed !== 'number' || !Number.isInteger(data.failed) || data.failed < 0) return null;

  const requestItems = [...items];
  const requestByClientItemId = new Map<string, CapabilityWriteItem>();
  for (const value of requestItems) {
    if (!isObject(value) || typeof value.clientItemId !== 'string' || value.clientItemId.length === 0
      || typeof value.domain !== 'string' || value.domain.length === 0
      || requestByClientItemId.has(value.clientItemId)) return null;
    requestByClientItemId.set(value.clientItemId, value);
  }

  const recordsByClientItemId = new Map<string, IngestRecordView>();
  const retryableByClientItemId = new Map<string, CapabilityWriteItem>();
  const permanentByClientItemId = new Map<string, PermanentFailure>();
  let failure: OutboxFailureView | null = null;
  let failed = 0;
  const seen = new Set<string>();
  for (const value of data.results) {
    if (!isObject(value) || typeof value.clientItemId !== 'string' || value.clientItemId.length === 0
      || seen.has(value.clientItemId)) return null;
    seen.add(value.clientItemId);
    const requestItem = requestByClientItemId.get(value.clientItemId);
    if (!requestItem || value.domain !== requestItem.domain) return null;
    const status = value.status;
    if (status === 'created' || status === 'duplicate') {
      if (typeof value.id !== 'string' || value.id.length === 0) return null;
      recordsByClientItemId.set(requestItem.clientItemId, {
        id: value.id,
        clientItemId: requestItem.clientItemId,
        ...(typeof value.type === 'string' ? { type: value.type } : {}),
        kind: typeof value.kind === 'string' ? value.kind : requestItem.kind,
        domain: requestItem.domain,
        status,
        ...(status === 'duplicate' ? { duplicate: true } : {}),
        ...(Array.isArray(value.superseded)
          ? { superseded: value.superseded.filter((id): id is string => typeof id === 'string') }
          : {}),
      });
      continue;
    }
    if (status !== 'failed' && status !== 'rejected') return null;
    if (typeof value.code !== 'string' || value.code.trim().length === 0
      || value.code.length > 128 || /\s/.test(value.code) || typeof value.retryable !== 'boolean') return null;
    failed += 1;
    if (value.retryable) {
      retryableByClientItemId.set(requestItem.clientItemId, requestItem);
      continue;
    }
    const permanent = { code: value.code, retryable: false as const };
    permanentByClientItemId.set(requestItem.clientItemId, permanent);
    if (!failure) {
      failure = {
        code: value.code,
        message: typeof value.message === 'string' ? safeErrorMessage(value.message) : '候选写入永久失败',
        at,
        retryable: false,
        disposition: 'permanent',
        stage: 'settle',
      };
    }
  }
  if (seen.size !== requestItems.length || data.failed !== failed) return null;
  return {
    records: requestItems.map((requestItem) => recordsByClientItemId.get(requestItem.clientItemId))
      .filter((record): record is IngestRecordView => record !== undefined),
    retryableItems: requestItems.filter((requestItem) => retryableByClientItemId.has(requestItem.clientItemId)),
    permanentFailures: requestItems.map((requestItem) => permanentByClientItemId.get(requestItem.clientItemId))
      .filter((entry): entry is PermanentFailure => entry !== undefined),
    failure,
  };
}

function classifyReplayedRecordResponse(
  item: OutboxItem,
  data: unknown,
  at: number,
): ReplayRecordClassification | null {
  const body = isObject(item.body) ? item.body : {};
  return Array.isArray(body.items)
    ? classifyRecordResponse(body.items as CapabilityWriteItem[], data, at)
    : null;
}

/** direct /detail replay 与初次/record settleDetails 共用同一完整响应边界。 */
function classifyDetailResponse(
  items: readonly CapabilityDetailWriteItem[],
  data: unknown,
  at: number,
): DetailResponseClassification | null {
  if (!isObject(data) || !Array.isArray(data.results) || items.length === 0
    || data.results.length !== items.length || typeof data.failed !== 'number'
    || !Number.isInteger(data.failed) || data.failed < 0) return null;
  const requestByClientItemId = new Map<string, CapabilityDetailWriteItem>();
  for (const item of items) {
    if (!isObject(item) || typeof item.clientItemId !== 'string' || item.clientItemId.length === 0
      || typeof item.domain !== 'string' || item.domain.length === 0
      || requestByClientItemId.has(item.clientItemId)) return null;
    requestByClientItemId.set(item.clientItemId, item);
  }
  const resultByClientItemId = new Map<string, Record<string, unknown>>();
  const failures: DetailResponseClassification['failures'] = [];
  let permanentFailure: OutboxFailureView | null = null;
  for (const value of data.results) {
    if (!isObject(value) || typeof value.clientItemId !== 'string' || value.clientItemId.length === 0
      || resultByClientItemId.has(value.clientItemId)) return null;
    const requestItem = requestByClientItemId.get(value.clientItemId);
    if (!requestItem || value.domain !== requestItem.domain) return null;
    resultByClientItemId.set(value.clientItemId, value);
    if (value.status === 'created' || value.status === 'duplicate') {
      if (typeof value.id !== 'string' || value.id.length === 0) return null;
      continue;
    }
    if (value.status !== 'failed' && value.status !== 'rejected') return null;
    if (typeof value.code !== 'string' || value.code.trim().length === 0 || value.code.length > 128
      || /\s/.test(value.code) || typeof value.retryable !== 'boolean') return null;
    failures.push({ code: value.code, retryable: value.retryable });
    if (!value.retryable && !permanentFailure) {
      permanentFailure = {
        code: value.code,
        message: typeof value.message === 'string' ? safeErrorMessage(value.message) : 'Detail 写入永久失败',
        at,
        retryable: false,
        disposition: 'permanent',
        stage: 'settle',
      };
    }
  }
  if (resultByClientItemId.size !== items.length || data.failed !== failures.length) return null;
  return { resultByClientItemId, failures, permanentFailure };
}

/** unknown 批仅允许披露可识别 success；failure 一律不进入该 map，也不作 permanent 判定。 */
function parseableDetailSuccesses(
  items: readonly CapabilityDetailWriteItem[],
  data: unknown,
): Map<string, Record<string, unknown>> {
  const result = new Map<string, Record<string, unknown>>();
  if (!isObject(data) || !Array.isArray(data.results)) return result;
  const requestById = new Map(items.map((item) => [item.clientItemId, item]));
  for (const value of data.results) {
    if (!isObject(value) || typeof value.clientItemId !== 'string' || result.has(value.clientItemId)) continue;
    const request = requestById.get(value.clientItemId);
    if (!request || value.domain !== request.domain) continue;
    if ((value.status !== 'created' && value.status !== 'duplicate')
      || typeof value.id !== 'string' || value.id.length === 0) continue;
    result.set(value.clientItemId, value);
  }
  return result;
}

export class IngestService {
  readonly config: SidecarConfig;
  readonly local: SidecarLocalLayer;
  readonly identity: IngestServiceOptions['identity'];
  /** S2 只读删除账本镜像与 extraction 删除批账本（同 dataDir）。 */
  readonly deletionMirror: SidecarDeletionMirrorStore;
  readonly extractionBatchLedger: ExtractionDeletionBatchLedger;

  private readonly client: CapabilityClient | null;
  private readonly models: SidecarInferenceProvider | null;
  private readonly lifecycle: LifecycleGate | null;
  private policy: SidecarPolicy | null;
  private readonly b1Dependencies: IngestServiceOptions['dependencies'] | null;
  private b1WriteIdentityPromise: Promise<B1WriteIdentity> | null = null;
  private readonly now: () => number;
  private readonly idempotencyTtlMs: number;
  private readonly extractionTtlMs: number;
  private tail: Promise<void> = Promise.resolve();

  private ingested = 0;
  private settled = 0;
  private failed = 0;
  private queued = 0;
  private degraded = false;
  private lastError: IngestErrorView | null = null;
  private finalizeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private finalizePending = 0;
  private finalizeExhausted = 0;
  private stopped = false;
  private stopGeneration = 0;

  constructor(options: IngestServiceOptions) {
    this.config = options.config;
    this.local = options.local;
    this.client = options.client;
    this.models = options.inference ?? null;
    this.lifecycle = options.lifecycle ?? null;
    this.identity = options.identity;
    this.policy = options.policy ?? null;
    this.b1Dependencies = {
      ...(options.dependencies ?? {}),
      ...(typeof options.b1ReleaseGate === 'boolean' ? { b1ReleaseGate: options.b1ReleaseGate } : {}),
      ...(typeof options.runtimeUnicodeSupported === 'boolean' ? { runtimeUnicodeSupported: options.runtimeUnicodeSupported } : {}),
      ...(typeof options.runtimeUnicodeVersion === 'string' ? { runtimeUnicodeVersion: options.runtimeUnicodeVersion } : {}),
    };
    if (Object.keys(this.b1Dependencies).length === 0) this.b1Dependencies = null;
    this.now = options.now ?? Date.now;
    this.idempotencyTtlMs = options.idempotencyTtlMs ?? IDEMPOTENCY_TTL_MS;
    this.extractionTtlMs = options.extractionTtlMs ?? EXTRACTION_TTL_MS;
    const deletionDataDir = typeof options.deletionDataDir === 'string' && options.deletionDataDir.length > 0
      ? options.deletionDataDir
      : options.local.root;
    this.deletionMirror = createSidecarDeletionMirror({ dataDir: deletionDataDir, now: this.now });
    this.extractionBatchLedger = openExtractionDeletionBatchLedger({ dataDir: deletionDataDir, now: this.now });
    try { this.deletionMirror.refreshIfFileChanged(); } catch { /* fail-closed evaluated on read */ }
    // putStagingChunk 已在 ingest chain 内；只能使用 unlocked 变体避免 self-chain 死锁。
    this.local.setStagingDependencyHandler((ids) => this.expireStagingDependenciesUnlocked(ids));
    this.local.setMaintenanceDependencyHandler((ids) => this.expireStagingDependencies(ids));
    this.local.setDeadLetterHandler(async (item) => {
      await this.finalizeReplayedOutbox(item, 'dead');
    });
    this.local.setStagingDeadLetterHandler(async (item) => {
      await this.finalizeReplayedItemDirect(item, 'dead');
    });
  }

  get isDegraded(): boolean {
    return this.degraded;
  }

  get lastErrorView(): IngestErrorView | null {
    return this.lastError ? { ...this.lastError } : null;
  }

  stats(): IngestStatsSnapshot {
    return {
      ingested: this.ingested,
      settled: this.settled,
      failed: this.failed,
      queued: this.queued,
      degraded: this.degraded,
      lastError: this.lastError ? { ...this.lastError } : null,
      finalizePending: this.finalizePending,
      finalizeExhausted: this.finalizeExhausted,
    };
  }

  reconciliationStatus(): {
    pending: number;
    exhausted: number;
    timerActive: boolean;
    stopped: boolean;
    lastError: IngestErrorView | null;
  } {
    return {
      pending: this.finalizePending,
      exhausted: this.finalizeExhausted,
      timerActive: this.finalizeRetryTimer !== null,
      stopped: this.stopped,
      lastError: this.lastError ? { ...this.lastError } : null,
    };
  }

  /** 停止后台收口定时器；停止后不再调度或执行新的收口写入。 */
  stop(): void {
    this.stopped = true;
    this.stopGeneration += 1;
    this.clearFinalizeRetryTimer();
  }

  private clearFinalizeRetryTimer(): void {
    if (!this.finalizeRetryTimer) return;
    clearTimeout(this.finalizeRetryTimer);
    this.finalizeRetryTimer = null;
  }

  // ------------------------------------------------------------------
  // W2 S2：deletions/query（capability 权威优先 + Q7 transport-only mirror 回落）
  // ------------------------------------------------------------------

  async queryDeletionsForHttp(body: unknown): Promise<{
    status: number;
    data: unknown;
    warnings: string[];
    degraded: boolean;
  }> {
    if (this.client) {
      try {
        const response = await this.client.queryDeletions<Record<string, unknown>>(body);
        const data = isObject(response.data) ? response.data : null;
        if (response.status >= 200 && response.status < 300 && data && data.status === 'ok') {
          return {
            status: 200,
            data,
            warnings: response.warnings,
            degraded: response.degraded,
          };
        }
        // 任何已收到的权威 HTTP 响应（200 unavailable / 4xx / 5xx / 畸形 body）绝不回落本地 mirror。
        return {
          status: 503,
          data: {
            status: 'unavailable',
            code: 'deletion_ledger_unavailable',
            ledgerState: 'unavailable',
            blocked: true,
            retryable: true,
          },
          warnings: [],
          degraded: true,
        };
      } catch (error) {
        if (error instanceof CapabilityClientError
          && error.status === 0
          && (error.code === 'network_error' || error.code === 'timeout')) {
          return this.queryDeletionsOffline(body);
        }
        // 401 重读后仍失败 / 其他权威 HTTP 错误信封 / 非 JSON 响应：统一 503，不调 mirror。
        return {
          status: 503,
          data: {
            status: 'unavailable',
            code: 'deletion_ledger_unavailable',
            ledgerState: 'unavailable',
            blocked: true,
            retryable: true,
          },
          warnings: [],
          degraded: true,
        };
      }
    }
    return this.queryDeletionsOffline(body);
  }

  private queryDeletionsOffline(body: unknown): {
    status: number;
    data: unknown;
    warnings: string[];
    degraded: boolean;
  } {
    try {
      const result = querySidecarDeletionViewsOffline(this.deletionMirror, body);
      const httpStatus = typeof result.httpStatus === 'number' ? result.httpStatus : 200;
      if (httpStatus >= 400) {
        return {
          status: httpStatus,
          data: result,
          warnings: [],
          degraded: true,
        };
      }
      return {
        status: httpStatus,
        data: result,
        warnings: ['deletion_mirror_offline'],
        degraded: true,
      };
    } catch (error) {
      if ((error as { code?: string })?.code === 'validation_failed') {
        throw new SidecarSettlementError(
          'validation_failed',
          String((error as Error)?.message ?? 'validation failed'),
          { status: 422, retryable: false },
        );
      }
      return {
        status: 503,
        data: {
          status: 'unavailable',
          code: 'deletion_ledger_unavailable',
          ledgerState: 'unavailable',
          blocked: true,
          retryable: true,
        },
        warnings: [],
        degraded: true,
      };
    }
  }

  /**
   * §3.3 strict staging 清理：protected = 其它 active outbox staging/evidence
   * ∪ status==='pending' extraction staging；local.clearStaging 失败已回滚内存；
   * 回读断言 0 残留，否则 503 staging_cleanup_failed。
   */
  async clearStagingForDeletionStrict(
    ids: readonly string[],
    options: {
      excludeOutboxIds?: readonly string[];
      excludeExtractionIds?: readonly string[];
    } = {},
  ): Promise<{ purged: string[] }> {
    const targets = new Set(ids.filter((id) => typeof id === 'string' && id.length > 0));
    if (targets.size === 0) return { purged: [] };
    try {
      const excludeOutbox = new Set(options.excludeOutboxIds ?? []);
      const excludeExtractions = new Set(options.excludeExtractionIds ?? []);
      const protectedIds = new Set<string>();
      const outboxHostRef = this.local.outbox as unknown as OutboxHost;
      const rawActiveOutboxItems = await outboxHostRef.exclusive(() => outboxHostRef.readRawItems(outboxHostRef.root));
      for (const entry of rawActiveOutboxItems) {
        if (excludeOutbox.has(entry.id)) continue;
        for (const id of entry.meta?.stagingChunkIds ?? []) protectedIds.add(id);
        for (const evidence of Object.values(entry.meta?.evidence ?? {})) {
          for (const id of evidence.stagingChunkIds ?? []) protectedIds.add(id);
        }
      }
      const extractions = await this.local.cache.list<StoredExtraction>('extraction:v1:');
      for (const { value } of extractions) {
        if (!value || value.status !== 'pending' || excludeExtractions.has(value.id)) continue;
        for (const id of value.stagingChunkIds ?? []) protectedIds.add(id);
      }
      const purge = [...targets].filter((id) => !protectedIds.has(id));
      if (purge.length === 0) return { purged: [] };
      await this.local.clearStaging(purge);
      const remaining = await this.local.store.listStagingChunks({ includeExpired: true });
      const purgeSet = new Set(purge);
      const residual = remaining.filter((chunk) => purgeSet.has(chunk.id));
      if (residual.length > 0) {
        throw new SidecarSettlementError('staging_cleanup_failed', 'staging 清理后仍有残留', {
          status: 503,
          retryable: true,
          details: { residual: residual.length },
        });
      }
      return { purged: purge };
    } catch (error) {
      if (error instanceof SidecarSettlementError) throw error;
      throw new SidecarSettlementError('staging_cleanup_failed', 'staging 清理失败', {
        status: 503,
        retryable: true,
        details: { reason: safeErrorMessage(error) },
      });
    }
  }

  private outboxStagingIdsOf(item: OutboxItem): string[] {
    const ids = new Set<string>();
    for (const id of item.meta?.stagingChunkIds ?? []) ids.add(id);
    for (const evidence of Object.values(item.meta?.evidence ?? {})) {
      for (const id of evidence.stagingChunkIds ?? []) ids.add(id);
    }
    return [...ids];
  }

  private async updatePendingExtractionForDeletion(
    extractionId: string,
    update: (extraction: StoredExtraction) => StoredExtraction | null,
    reason = 'deletion_rebatch',
  ): Promise<void> {
    const extraction = await this.loadExtraction(extractionId);
    if (!extraction || extraction.status !== 'pending') return;
    const next = update(extraction);
    if (!next) return;
    const ttlMs = next.expiresAt - this.now();
    if (ttlMs <= 0) {
      await this.local.cache.delete(this.extractionCacheKey(next.id));
    } else {
      await this.local.cache.set(this.extractionCacheKey(next.id), next, { ttlMs });
    }
    this.recordExtractionBatch(next, reason);
  }

  /** outbox replay 全删 409 收口：strict 清理 staging + extraction/BatchLedger 非 fallback 终态。 */
  async finalizeDeletedOutbox(item: OutboxItem): Promise<void> {
    const stagingIds = this.outboxStagingIdsOf(item);
    const extractionIds = item.meta?.extractionIds ?? [];
    await this.clearStagingForDeletionStrict(stagingIds, {
      excludeOutboxIds: [item.id],
      excludeExtractionIds: extractionIds,
    });
    for (const extractionId of extractionIds) {
      const extraction = await this.loadExtraction(extractionId);
      if (extraction && extraction.status === 'pending') {
        const failed: StoredExtraction = {
          ...extraction,
          status: 'failed',
          warnings: [...extraction.warnings, 'deleted_target_skipped'],
          permanentFailures: [
            ...(extraction.permanentFailures ?? []),
            { code: 'deleted_target_skipped', retryable: false },
          ],
          stagingChunkIds: extraction.stagingChunkIds.filter((id) => !stagingIds.includes(id)),
          rawChunkIds: extraction.stagingChunkIds.filter((id) => !stagingIds.includes(id)),
          degraded: true,
        };
        const ttlMs = failed.expiresAt - this.now();
        if (ttlMs > 0) {
          await this.local.cache.set(this.extractionCacheKey(failed.id), failed, { ttlMs });
        } else {
          await this.local.cache.delete(this.extractionCacheKey(failed.id));
        }
      }
      this.markExtractionBatchDeleted(extractionId, 'deleted_target_skipped');
    }
    if (extractionIds.length === 0) {
      this.markExtractionBatchDeleted(item.requestId, 'deleted_target_skipped');
    }
  }

  private buildDeletionRebatchJob(
    parent: Pick<OutboxItem, 'id'> & { meta?: OutboxItem['meta'] },
    children: readonly DeletionRebatchChildLike[],
    removedStagingIds: readonly string[],
  ): DeletionStagingCleanupJob | null {
    const extractionIds = [...new Set(parent.meta?.extractionIds ?? [])];
    const childIds = children.map((child) => child.id);
    const survivingStaging = new Set<string>();
    for (const child of children) {
      for (const id of child.meta?.stagingChunkIds ?? []) survivingStaging.add(id);
    }
    const stagingIds = [...new Set(removedStagingIds)];
    if (stagingIds.length === 0 && extractionIds.length === 0) return null;
    const extractionRecons: DeletionExtractionReconcile[] = extractionIds.map((extractionId) => ({
      extractionId,
      parentId: parent.id,
      childIds,
      survivingStagingIds: [...survivingStaging],
    }));
    const jobKey = [...stagingIds].sort().concat(extractionIds.slice().sort(), childIds.slice().sort()).join('\u0000');
    const jobId = `cl_${parent.id}_${deletionCore.sha256Hex(jobKey).slice(0, 16)}`;
    return {
      id: jobId,
      parentId: parent.id,
      childIds,
      stagingIds,
      excludeOutboxIds: [parent.id],
      excludeExtractionIds: [],
      extractionRecons,
      createdAt: this.now(),
    };
  }

  /** R4：replaceForDeletion 之前持久化 cleanup/extraction 对账 job（写失败则抛错，父项保持 active 可重试）。 */
  async persistDeletionRebatchJob(
    parent: Pick<OutboxItem, 'id'> & { meta?: OutboxItem['meta'] },
    children: readonly DeletionRebatchChildLike[],
    removedStagingIds: readonly string[],
  ): Promise<void> {
    const job = this.buildDeletionRebatchJob(parent, children, removedStagingIds);
    if (!job) return;
    const jobs = this.loadDeletionStagingCleanupJobs().filter((entry) => entry.id !== job.id);
    jobs.push(job);
    this.saveDeletionStagingCleanupJobs(jobs);
  }

  /** R4：replaceForDeletion 失败且父项仍 active 时撤回预持久化 job（幂等；stale job 亦由 retry 状态校验回收）。 */
  async abortDeletionRebatchJob(parentId: string): Promise<void> {
    if (!parentId) return;
    const jobs = this.loadDeletionStagingCleanupJobs();
    const remaining = jobs.filter((job) => job.parentId !== parentId
      && !(job.extractionRecons ?? []).some((entry) => entry.parentId === parentId));
    if (remaining.length !== jobs.length) {
      this.saveDeletionStagingCleanupJobs(remaining);
    }
  }

  /** outbox replay 部分 409 rebatch 后：应用已持久化 job（更新 extraction + strict 清理已删 staging），完成后收敛 marker。 */
  async applyDeletionRebatch(
    parent: OutboxItem,
    children: readonly OutboxItem[],
    removedStagingIds: readonly string[],
  ): Promise<void> {
    const job = this.buildDeletionRebatchJob(parent, children, removedStagingIds);
    if (!job) return;
    const activeParent = await this.local.outbox.get(parent.id).catch(() => null);
    if (activeParent) {
      // 兼容旧单回调接线：replace 前先调用 applyDeletionRebatch 时只持久化 marker（prepare 阶段）。
      const jobs = this.loadDeletionStagingCleanupJobs().filter((entry) => entry.id !== job.id);
      jobs.push(job);
      this.saveDeletionStagingCleanupJobs(jobs);
      return;
    }
    const existing = this.loadDeletionStagingCleanupJobs();
    if (!existing.some((entry) => entry.id === job.id)) {
      // 直接调用/极端丢失 marker 时补持久化，仍保持任何 mutation 之前落盘。
      const jobs = existing.filter((entry) => entry.id !== job.id);
      jobs.push(job);
      this.saveDeletionStagingCleanupJobs(jobs);
    }
    await this.reconcileDeletionExtractions(job.extractionRecons ?? []);
    if (job.stagingIds.length > 0) {
      await this.clearStagingForDeletionStrict(job.stagingIds, {
        excludeOutboxIds: job.parentId ? [job.parentId] : [],
        excludeExtractionIds: [],
      });
    }
    this.saveDeletionStagingCleanupJobs(
      this.loadDeletionStagingCleanupJobs().filter((entry) => entry.id !== job.id),
    );
  }

  private async reconcileDeletionExtractions(
    entries: readonly DeletionExtractionReconcile[],
  ): Promise<void> {
    for (const entry of entries) {
      const surviving = new Set(entry.survivingStagingIds);
      await this.updatePendingExtractionForDeletion(entry.extractionId, (extraction) => {
        const nextStaging = extraction.stagingChunkIds.filter((id) => surviving.has(id));
        return {
          ...extraction,
          outboxIds: [
            ...new Set([
              ...(extraction.outboxIds ?? []).filter((id) => id !== entry.parentId),
              ...entry.childIds,
            ]),
          ],
          stagingChunkIds: nextStaging,
          rawChunkIds: nextStaging,
        };
      });
    }
  }

  private deletionStagingCleanupMarkerPath(): string {
    return join(this.local.root, 'deletion-staging-cleanup.json');
  }

  private loadDeletionStagingCleanupJobs(): DeletionStagingCleanupJob[] {
    const file = this.deletionStagingCleanupMarkerPath();
    if (!existsSync(file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      if (!isObject(parsed) || !Array.isArray(parsed.jobs)) return [];
      const jobs: DeletionStagingCleanupJob[] = [];
      for (const raw of parsed.jobs) {
        if (!isObject(raw)) continue;
        if (typeof raw.id !== 'string' || raw.id.length === 0) continue;
        const stagingIds = Array.isArray(raw.stagingIds)
          ? raw.stagingIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : [];
        const extractionRecons: DeletionExtractionReconcile[] = [];
        if (Array.isArray(raw.extractionRecons)) {
          for (const candidate of raw.extractionRecons) {
            if (!isObject(candidate)) continue;
            const extractionId = typeof candidate.extractionId === 'string' && candidate.extractionId.length > 0
              ? candidate.extractionId
              : '';
            const parentId = typeof candidate.parentId === 'string' && candidate.parentId.length > 0
              ? candidate.parentId
              : '';
            if (!extractionId || !parentId) continue;
            extractionRecons.push({
              extractionId,
              parentId,
              childIds: Array.isArray(candidate.childIds)
                ? candidate.childIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
                : [],
              survivingStagingIds: Array.isArray(candidate.survivingStagingIds)
                ? candidate.survivingStagingIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
                : [],
            });
          }
        }
        if (stagingIds.length === 0 && extractionRecons.length === 0) continue;
        const parentId = typeof raw.parentId === 'string' && raw.parentId.length > 0
          ? raw.parentId
          : extractionRecons[0]?.parentId;
        const childIds = Array.isArray(raw.childIds)
          ? raw.childIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
          : (extractionRecons[0]?.childIds ?? []);
        jobs.push({
          id: raw.id,
          ...(parentId !== undefined ? { parentId } : {}),
          ...(childIds.length > 0 ? { childIds } : {}),
          stagingIds: [...new Set(stagingIds)],
          excludeOutboxIds: Array.isArray(raw.excludeOutboxIds)
            ? raw.excludeOutboxIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
            : [],
          excludeExtractionIds: Array.isArray(raw.excludeExtractionIds)
            ? raw.excludeExtractionIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
            : [],
          extractionRecons,
          createdAt: deletionCore.isSafeTime(raw.createdAt) ? raw.createdAt as number : this.now(),
        });
      }
      return jobs;
    } catch {
      return [];
    }
  }

  private saveDeletionStagingCleanupJobs(jobs: readonly DeletionStagingCleanupJob[]): void {
    const file = this.deletionStagingCleanupMarkerPath();
    if (jobs.length === 0) {
      rmSync(file, { force: true });
      return;
    }
    batchLedgerAtomicWrite(file, `${JSON.stringify({ version: 1, jobs }, null, 2)}\n`);
  }

  /** 三态前置判定：activeParent 在 reconcile 后仍存在=替换未提交 → discard；committed replaced/子项存在 → apply；全无 → discard。 */
  private async deletionRebatchJobDisposition(job: DeletionStagingCleanupJob): Promise<'apply' | 'discard'> {
    const parentId = job.parentId ?? job.extractionRecons?.[0]?.parentId ?? '';
    const childIds = job.childIds ?? job.extractionRecons?.[0]?.childIds ?? [];
    if (!parentId || childIds.length === 0) return 'discard';
    const activeParent = await this.local.outbox.get(parentId).catch(() => null);
    if (activeParent) return 'discard';
    if (existsSync(join(this.local.root, 'outbox', 'replaced', `${parentId}.json`))) return 'apply';
    for (const childId of childIds) {
      const child = await this.local.outbox.get(childId).catch(() => null);
      if (child) return 'apply';
    }
    return 'discard';
  }

  /** §3.3/§3.5：已删独占 staging 清理失败后的可重试/可恢复收口（init 已在调用前完成 outbox 替换 reconcile）。 */
  async retryPendingDeletionStagingCleanup(): Promise<number> {
    const jobs = this.loadDeletionStagingCleanupJobs();
    if (jobs.length === 0) return 0;
    const remaining: DeletionStagingCleanupJob[] = [];
    let cleaned = 0;
    for (const job of jobs) {
      let disposition: 'apply' | 'discard' = 'discard';
      try {
        disposition = await this.deletionRebatchJobDisposition(job);
      } catch {
        remaining.push(job);
        continue;
      }
      if (disposition === 'discard') continue;
      try {
        if ((job.extractionRecons?.length ?? 0) > 0) {
          await this.reconcileDeletionExtractions(job.extractionRecons ?? []);
        }
        if (job.stagingIds.length > 0) {
          await this.clearStagingForDeletionStrict(job.stagingIds, {
            excludeOutboxIds: job.parentId ? [job.parentId] : [],
            excludeExtractionIds: [],
          });
        }
        cleaned += 1;
      } catch (error) {
        remaining.push(job);
        this.degraded = true;
        this.lastError = nowView(this.now(), 'staging_cleanup_failed', '已删 staging/对账清理重试失败');
        void error;
      }
    }
    this.saveDeletionStagingCleanupJobs(remaining);
    return cleaned;
  }

  private async classifyOnlineDeletionBatch(
    endpoint: 'write' | 'detail',
    items: Record<string, unknown>[],
    body: Record<string, unknown>,
    requestId: string,
    meta: Record<string, unknown>,
  ): Promise<DeletionBatchPlan> {
    const now = this.now();
    const pseudoItem: OutboxItem = {
      version: 1,
      id: 'online',
      requestId,
      endpoint: `/${endpoint}`,
      method: 'POST',
      body,
      createdAt: now,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      meta: meta as OutboxItem['meta'],
    };
    return classifyDeletionBatch(this.deletionMirror, endpoint, items, pseudoItem, now);
  }

  private async markPendingExtractionFailedDeleted(
    extractionId: string,
    removedStagingIds: readonly string[],
  ): Promise<void> {
    const extraction = await this.loadExtraction(extractionId);
    if (!extraction || extraction.status !== 'pending') {
      this.markExtractionBatchDeleted(extractionId, 'deleted_target_skipped');
      return;
    }
    const removed = new Set(removedStagingIds);
    const failed: StoredExtraction = {
      ...extraction,
      status: 'failed',
      warnings: [...extraction.warnings, 'deleted_target_skipped'],
      permanentFailures: [
        ...(extraction.permanentFailures ?? []),
        { code: 'deleted_target_skipped', retryable: false },
      ],
      stagingChunkIds: extraction.stagingChunkIds.filter((id) => !removed.has(id)),
      rawChunkIds: extraction.stagingChunkIds.filter((id) => !removed.has(id)),
      degraded: true,
    };
    const ttlMs = failed.expiresAt - this.now();
    if (ttlMs > 0) {
      await this.local.cache.set(this.extractionCacheKey(failed.id), failed, { ttlMs });
    } else {
      await this.local.cache.delete(this.extractionCacheKey(failed.id));
    }
    this.markExtractionBatchDeleted(extractionId, 'deleted_target_skipped');
  }

  private recordOnlineDeletionAudit(parentId: string, audit: readonly DeletionBatchAuditEntry[]): void {
    if (audit.length === 0) return;
    try {
      const file = join(this.deletionMirror.dataDir, 'deletion-rebatch-audit.jsonl');
      appendFileSync(file, `${JSON.stringify({
        at: this.now(),
        parentId,
        entries: audit.map((entry) => ({
          index: entry.index,
          clientItemId: entry.clientItemId,
          reason: entry.reason,
        })),
      })}\n`, { encoding: 'utf8', mode: 0o600 });
      try { chmodSync(file, 0o600); } catch { /* ignore */ }
    } catch {
      // 审计写失败不阻断在线失败收口；warnings 仍记录剔除计数。
    }
  }

  private scopeGuardFailureFor(error?: unknown): OutboxFailureView {
    const now = this.now();
    const message = error instanceof Error && error.message.length > 0
      ? error.message
      : '目标 scope 删除守卫不完整（incomplete/unproven）';
    return {
      code: 'scope_guard_incomplete',
      message: redactText(message).text.slice(0, 256),
      at: now,
      status: 409,
      retryable: false,
      disposition: 'permanent',
      stage: 'replay',
    };
  }

  private async isolateOnlineWriteScopeGuardIncomplete(params: {
    items: CapabilityWriteItem[];
    requestId: string;
    actor: Record<string, unknown>;
    context: CandidateContext;
    warnings: string[];
    error?: unknown;
  }): Promise<SettlementOutcome> {
    const { items, requestId, actor, context, warnings, error } = params;
    this.lifecycle?.assertAccepting('ingest.write.outbox');
    const id = `ob_${sha256Hex(requestId).slice(0, 40)}`;
    await this.enqueueWriteSafe(requestId, actor, items, context);
    const failure = this.scopeGuardFailureFor(error);
    const moved = await this.local.outbox.deadLetter(id, 'scope_guard_incomplete', failure).catch(() => false);
    if (moved) {
      await this.local.outbox.clearFinalizeMarker(id, { owner: undefined }).catch(() => false);
    }
    if (context.extractionId) {
      this.markExtractionBatchDeleted(context.extractionId, 'scope_guard_incomplete');
    }
    this.noteFailed({
      code: 'scope_guard_incomplete',
      message: '目标 scope 删除守卫不完整（incomplete/unproven）',
    });
    return {
      records: [],
      queued: false,
      failed: Math.max(1, items.length),
      permanentFailures: Array.from({ length: Math.max(1, items.length) }, () => ({
        code: 'scope_guard_incomplete',
        retryable: false as const,
      })),
      degraded: true,
      warnings: [...warnings, 'scope_guard_incomplete', 'scope_guard_isolated'],
      status: 'failed',
    };
  }

  private async isolateOnlineDetailScopeGuardIncomplete(params: {
    batch: CapabilityDetailWriteItem[];
    batchStagingIds: string[];
    requestId: string;
    actor: Record<string, unknown>;
    outcome: DetailSettlementOutcome;
    extractionIds: readonly string[];
    context: CandidateContext;
    error?: unknown;
  }): Promise<void> {
    const { batch, batchStagingIds, requestId, actor, outcome, extractionIds, context, error } = params;
    this.lifecycle?.assertAccepting('ingest.detail.outbox');
    const body = detailRequestBody(requestId, actor, batch);
    const id = `ob_${sha256Hex(`${requestId}\u0000detail`).slice(0, 40)}`;
    const detailDeadlines = batch
      .map((item) => item.expiresAt)
      .filter((value): value is number => typeof value === 'number' && value > 0);
    const operationExpiresAt = detailDeadlines.length > 0 ? Math.min(...detailDeadlines) : undefined;
    const meta = {
      kind: 'detail',
      ...(batch[0]?.domain ? { domain: batch[0].domain } : {}),
      stagingChunkIds: [...batchStagingIds],
      ...(extractionIds.length > 0 ? { extractionIds: [...new Set(extractionIds)] } : {}),
      ...(context.originCreatedAt !== undefined ? { originCreatedAt: context.originCreatedAt } : {}),
      originExplicit: context.b1?.releaseGate === true ? false : context.originExplicit === true,
      ...(capabilityScopeFor(this.client, 'detail:write', requestId, body) ?? {}),
    } as unknown as OutboxItem['meta'];
    try {
      await this.local.outbox.enqueue({
        id,
        requestId,
        endpoint: '/detail',
        method: 'POST',
        body,
        createdAt: this.now(),
        ...(operationExpiresAt !== undefined ? { expiresAt: operationExpiresAt } : {}),
        meta,
      });
    } catch (enqueueError) {
      if (enqueueError instanceof LocalLayerError) {
        throw new SidecarSettlementError(
          enqueueError.code === 'outbox_full' ? 'outbox_full' : 'storage_full',
          safeErrorMessage(enqueueError),
          { status: 503, retryable: true },
        );
      }
      throw enqueueError;
    }
    const failure = this.scopeGuardFailureFor(error);
    const moved = await this.local.outbox.deadLetter(id, 'scope_guard_incomplete', failure).catch(() => false);
    if (moved) {
      await this.local.outbox.clearFinalizeMarker(id, { owner: undefined }).catch(() => false);
    }
    for (const extractionId of new Set(extractionIds)) {
      this.markExtractionBatchDeleted(extractionId, 'scope_guard_incomplete');
    }
    appendWarnings(outcome.warnings, ['scope_guard_incomplete', 'scope_guard_isolated']);
    outcome.failures.push({ code: 'scope_guard_incomplete', retryable: false });
    outcome.failed += batch.length;
    this.noteFailed({
      code: 'scope_guard_incomplete',
      message: '目标 scope 删除守卫不完整（incomplete/unproven）',
    });
  }

  private prepareOnlineWriteSurvivor(
    raw: CapabilityWriteItem,
    removedSourceIds: ReadonlySet<string>,
    context: CandidateContext,
    actor: Record<string, unknown>,
    retryRequestId: string,
  ): CapabilityWriteItem {
    const copy = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
    const prov = isObject(copy.provenance) ? copy.provenance as Record<string, unknown> : {};
    copy.provenance = prov;
    const isB1 = prov.evidenceVersion === 1;
    if (isB1) {
      const evidence = filterB1WriteEvidence(prov.evidence, removedSourceIds).map((entry) => JSON.parse(JSON.stringify(entry)) as Record<string, unknown>);
      if (evidence.length === 0) {
        throw new SidecarSettlementError('validation_failed', 'B1 write evidence 过滤后为空', { status: 422 });
      }
      prov.evidence = evidence;
      for (const field of ['sourceChunkIds', 'rawChunkIds']) {
        if (Array.isArray(prov[field])) {
          prov[field] = (prov[field] as unknown[]).filter((id) => typeof id === 'string' && !removedSourceIds.has(id));
        }
      }
      prov.messageIds = deletionCore.uniqSorted(
        evidence.map((entry) => entry.messageId).filter((id) => typeof id === 'string'),
        256,
      );
      const oldExtraction = isObject(prov.extraction) ? { ...(prov.extraction as Record<string, unknown>) } : {};
      oldExtraction.schemaVersion = 'b1';
      if (typeof oldExtraction.batchId !== 'string') {
        const fallbackBatch = context.b1Extraction?.batchId ?? null;
        if (typeof fallbackBatch === 'string') oldExtraction.batchId = fallbackBatch;
      }
      delete oldExtraction.requestId;
      prov.extraction = oldExtraction;
      delete prov.requestId;
      const at = deletionCore.isSafeTime(prov.at)
        ? prov.at as number
        : (context.originCreatedAt ?? this.now());
      const actorObj = isObject(actor) ? actor : {};
      const finalized = finalizeB1WriteProvenance({
        kind: typeof copy.kind === 'string' ? copy.kind : '',
        confirmation: typeof prov.confirmation === 'string' ? prov.confirmation : 'none',
        evidence,
        evidenceStatus: prov.evidenceStatus ?? 'summary_only',
        trustScore: prov.trustScore ?? 'unverified',
        extraction: oldExtraction,
        source: typeof prov.source === 'string' ? prov.source : context.source,
        extractor: typeof prov.extractor === 'string' ? prov.extractor : context.extractor,
        model: typeof prov.model === 'string' ? prov.model : context.model,
        agentId: typeof prov.agentId === 'string'
          ? prov.agentId
          : (typeof actorObj.agentId === 'string' ? actorObj.agentId : context.agentId),
        agentName: typeof prov.agentName === 'string'
          ? prov.agentName
          : (typeof actorObj.displayName === 'string'
            ? actorObj.displayName
            : context.agentName ?? null),
        threadId: typeof prov.threadId === 'string'
          ? prov.threadId
          : (typeof copy.threadId === 'string' ? copy.threadId : context.threadId ?? null),
        messageIds: prov.messageIds as string[],
        rawChunkIds: Array.isArray(prov.rawChunkIds) ? prov.rawChunkIds as string[] : [],
        at,
        identity: {
          hostId: typeof prov.hostId === 'string' ? prov.hostId : null,
          deviceId: typeof prov.deviceId === 'string' ? prov.deviceId : null,
        },
        validFrom: typeof copy.validFrom === 'number' ? copy.validFrom : undefined,
      } as any);
      prov.evidence = finalized.evidence;
      prov.evidenceStatus = finalized.evidenceStatus;
      prov.trustScore = finalized.trustScore;
      prov.trustPolicyVersion = finalized.trustPolicyVersion;
      if (at !== undefined) prov.at = at;
      if (finalized.validFrom !== undefined) copy.validFrom = finalized.validFrom;
      copy.requestId = retryRequestId;
      if (typeof oldExtraction.batchId === 'string') copy.batchId = oldExtraction.batchId;
      const digests = computeWriteItemDigests(copy);
      copy.provenanceDigest = digests.provenanceDigest;
      copy.evidenceDigest = digests.evidenceDigest;
    } else {
      for (const field of ['sourceChunkIds', 'rawChunkIds']) {
        if (Array.isArray(prov[field])) {
          prov[field] = (prov[field] as unknown[]).filter((id) => typeof id === 'string' && !removedSourceIds.has(id));
        }
      }
      if (isObject(prov.extraction)) {
        delete (prov.extraction as Record<string, unknown>).batchId;
        delete (prov.extraction as Record<string, unknown>).requestId;
      }
      delete prov.batchId;
      delete prov.requestId;
      delete copy.provenanceDigest;
      delete copy.evidenceDigest;
    }
    return copy as unknown as CapabilityWriteItem;
  }

  private prepareOnlineDetailSurvivor(
    raw: CapabilityDetailWriteItem,
    liveParents: readonly string[],
    removedSourceIds: ReadonlySet<string>,
    context: CandidateContext,
    actor: Record<string, unknown>,
  ): CapabilityDetailWriteItem {
    const copy = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
    const prov = isObject(copy.provenance) ? copy.provenance as Record<string, unknown> : {};
    copy.provenance = prov;
    copy.recordIds = [...liveParents];
    const liveSet = new Set(liveParents);
    const isB1 = prov.evidenceVersion === 1;
    if (isB1) {
      const detailSource = typeof prov.sourceChunkId === 'string' ? prov.sourceChunkId : undefined;
      if (detailSource !== undefined && removedSourceIds.has(detailSource)) {
        throw new SidecarSettlementError('validation_failed', 'B1 detail sourceChunkId 已删', { status: 422 });
      }
      let spans = filterDetailSpanEntries(prov.spans, liveSet, removedSourceIds)
        .map((entry) => JSON.parse(JSON.stringify(entry)) as Record<string, unknown>);
      let refs = filterDetailSpanEntries(prov.evidenceRefs, liveSet, removedSourceIds)
        .map((entry) => JSON.parse(JSON.stringify(entry)) as Record<string, unknown>);
      spans = sortDetailSpans(spans) as Array<Record<string, unknown>>;
      refs = sortDetailSpans(refs) as Array<Record<string, unknown>>;
      const at = deletionCore.isSafeTime(prov.at)
        ? prov.at as number
        : (context.originCreatedAt ?? this.now());
      const actorObj = isObject(actor) ? actor : {};
      const finalized = finalizeB1DetailProvenance({
        provenance: { ...prov, spans, evidenceRefs: refs, at },
        agentId: typeof prov.agentId === 'string'
          ? prov.agentId
          : (typeof actorObj.agentId === 'string' ? actorObj.agentId : context.agentId),
        agentName: typeof prov.agentName === 'string'
          ? prov.agentName
          : (typeof actorObj.displayName === 'string'
            ? actorObj.displayName
            : context.agentName ?? null),
        threadId: typeof prov.threadId === 'string'
          ? prov.threadId
          : (typeof copy.threadId === 'string' ? copy.threadId : context.threadId ?? null),
        source: typeof prov.source === 'string' ? prov.source : context.source,
        extractor: typeof prov.extractor === 'string' ? prov.extractor : context.extractor,
        model: typeof prov.model === 'string' ? prov.model : context.model,
        confirmation: typeof prov.confirmation === 'string' ? prov.confirmation : 'none',
        spans,
        evidenceRefs: refs,
        at,
        identity: {
          hostId: typeof prov.hostId === 'string' ? prov.hostId : null,
          deviceId: typeof prov.deviceId === 'string' ? prov.deviceId : null,
        },
      } as any);
      prov.spans = finalized.spans;
      prov.evidenceRefs = finalized.evidenceRefs;
      prov.at = at;
      delete prov.extraction;
      delete prov.contentHash;
      delete prov.requestId;
      const digests = computeDetailItemDigests(copy);
      if (Object.prototype.hasOwnProperty.call(copy, 'provenanceDigest')) {
        copy.provenanceDigest = digests.provenanceDigest;
      }
      if (Object.prototype.hasOwnProperty.call(copy, 'evidenceDigest')) {
        copy.evidenceDigest = digests.evidenceDigest;
      }
    } else {
      for (const field of ['spans', 'evidenceRefs']) {
        if (Array.isArray(prov[field])) {
          prov[field] = filterDetailSpanEntries(prov[field], liveSet, removedSourceIds);
        }
      }
      if (isObject(prov.extraction)) {
        delete (prov.extraction as Record<string, unknown>).batchId;
        delete (prov.extraction as Record<string, unknown>).requestId;
      }
      delete prov.batchId;
      delete prov.requestId;
      delete copy.provenanceDigest;
      delete copy.evidenceDigest;
    }
    return copy as unknown as CapabilityDetailWriteItem;
  }

  private async handleOnlineDetailDeletion409(params: {
    batch: CapabilityDetailWriteItem[];
    batchStagingIds: string[];
    requestId: string;
    actor: Record<string, unknown>;
    outcome: DetailSettlementOutcome;
    extractionIds: readonly string[];
    context: CandidateContext;
    detailChunkIds: Map<string, string>;
    error?: unknown;
  }): Promise<'all' | 'partial' | 'none' | 'mirror_unavailable' | 'isolated' | 'schema_invalid'> {
    const { batch, batchStagingIds, requestId, actor, outcome, extractionIds, context, detailChunkIds, error } = params;
    const body = detailRequestBody(requestId, actor, batch);
    const meta: Record<string, unknown> = {
      ...(context.originCreatedAt !== undefined ? { originCreatedAt: context.originCreatedAt } : {}),
      originExplicit: context.b1?.releaseGate === true ? false : context.originExplicit === true,
      ...(context.b1Extraction ? { b1Extraction: { batchId: context.b1Extraction.batchId ?? null } } : {}),
    };
    const plan = await this.classifyOnlineDeletionBatch(
      'detail',
      batch as unknown as Record<string, unknown>[],
      body,
      requestId,
      meta,
    );
    if (plan.mirrorUnavailable) return 'mirror_unavailable';
    if (plan.scopeGuardIncomplete) {
      await this.isolateOnlineDetailScopeGuardIncomplete({
        batch,
        batchStagingIds,
        requestId,
        actor,
        outcome,
        extractionIds,
        context,
        error,
      });
      return 'isolated';
    }
    const auditWarning = plan.audit.length > 0
      ? [`deletion_schema_invalid_dropped:${plan.audit.length}`]
      : [];
    if (auditWarning.length > 0) appendWarnings(outcome.warnings, auditWarning);
    if (plan.audit.length > 0) this.recordOnlineDeletionAudit(`detail:${requestId}`, plan.audit);
    if (plan.removed.length === 0 && plan.prunedDetailIndices.length === 0 && plan.audit.length === 0) {
      return 'none';
    }
    const removedCIs = plan.removed
      .map((index) => batch[index]?.clientItemId)
      .filter((value): value is string => typeof value === 'string');
    const removedStaging = new Set<string>();
    for (const ci of removedCIs) {
      const id = detailChunkIds.get(ci);
      if (id) removedStaging.add(id);
    }
    for (const keptIndex of plan.kept) {
      const keptCi = batch[keptIndex]?.clientItemId;
      const keptId = typeof keptCi === 'string' ? detailChunkIds.get(keptCi) : undefined;
      if (keptId) removedStaging.delete(keptId);
    }
    const origin = {
      ...(context.originCreatedAt !== undefined ? { originCreatedAt: context.originCreatedAt } : {}),
      originExplicit: context.originExplicit === true,
      b1: context.b1?.releaseGate === true,
    };
    if (plan.kept.length === 0) {
      if (plan.removed.length === 0 || plan.audit.length > 0) {
        // schema 坏项逐项剔除并记审计：不伪造 deleted_target_skipped、不清存活 staging。
        if (removedStaging.size > 0) {
          const purgeList = [...removedStaging];
          await this.clearStagingForDeletionStrict(purgeList, { excludeExtractionIds: extractionIds });
          const purgeSet = new Set(purgeList);
          for (let i = context.stagingChunkIds.length - 1; i >= 0; i -= 1) {
            if (purgeSet.has(context.stagingChunkIds[i]!)) context.stagingChunkIds.splice(i, 1);
          }
          for (const extractionId of extractionIds) {
            await this.updatePendingExtractionForDeletion(extractionId, (extraction) => ({
              ...extraction,
              stagingChunkIds: extraction.stagingChunkIds.filter((id) => !purgeSet.has(id)),
              rawChunkIds: extraction.stagingChunkIds.filter((id) => !purgeSet.has(id)),
            }));
          }
        }
        for (const extractionId of extractionIds) {
          this.markExtractionBatchDeleted(extractionId, 'deletion_schema_invalid');
        }
        return 'schema_invalid';
      }
      this.lifecycle?.assertAccepting('ingest.detail.settle');
      const cleanupIds = plan.audit.length === 0
        ? batchStagingIds
        : [...removedStaging];
      await this.clearStagingForDeletionStrict(cleanupIds, { excludeExtractionIds: extractionIds });
      const purgeSet = new Set(cleanupIds);
      for (let i = context.stagingChunkIds.length - 1; i >= 0; i -= 1) {
        if (purgeSet.has(context.stagingChunkIds[i]!)) context.stagingChunkIds.splice(i, 1);
      }
      for (const extractionId of extractionIds) {
        await this.markPendingExtractionFailedDeleted(extractionId, cleanupIds);
      }
      appendWarnings(outcome.warnings, ['deleted_target_skipped']);
      outcome.failures.push({ code: 'deleted_target_skipped', retryable: false });
      outcome.failed += batch.length;
      return 'all';
    }
    const purgeList = [...removedStaging];
    if (purgeList.length > 0) {
      await this.clearStagingForDeletionStrict(purgeList, { excludeExtractionIds: extractionIds });
      const purgeSet = new Set(purgeList);
      for (let i = context.stagingChunkIds.length - 1; i >= 0; i -= 1) {
        if (purgeSet.has(context.stagingChunkIds[i]!)) context.stagingChunkIds.splice(i, 1);
      }
      for (const extractionId of extractionIds) {
        await this.updatePendingExtractionForDeletion(extractionId, (extraction) => ({
          ...extraction,
          stagingChunkIds: extraction.stagingChunkIds.filter((id) => !purgeSet.has(id)),
          rawChunkIds: extraction.stagingChunkIds.filter((id) => !purgeSet.has(id)),
        }));
      }
    }
    const keptItems: CapabilityDetailWriteItem[] = [];
    for (const index of plan.kept) {
      const item = batch[index];
      if (!item) continue;
      const liveParents = plan.liveParentIds.get(item.clientItemId) ?? item.recordIds;
      keptItems.push(this.prepareOnlineDetailSurvivor(
        item,
        liveParents,
        plan.removedSourceIds,
        context,
        actor,
      ));
    }
    if (keptItems.length > 0) {
      const retryRequestId = this.detailRequestId(keptItems);
      const survivingStaging = [...new Set(keptItems
        .map((item) => detailChunkIds.get(item.clientItemId))
        .filter((id): id is string => typeof id === 'string'))];
      await this.enqueueDetail(
        retryRequestId,
        actor,
        keptItems,
        survivingStaging,
        outcome,
        keptItems.length,
        extractionIds,
        origin,
      );
      const childId = `ob_${sha256Hex(`${retryRequestId}\u0000detail`).slice(0, 40)}`;
      for (const extractionId of extractionIds) {
        await this.updatePendingExtractionForDeletion(extractionId, (extraction) => ({
          ...extraction,
          outboxIds: [...new Set([...(extraction.outboxIds ?? []), childId])],
        }));
      }
      appendWarnings(outcome.warnings, ['deleted_409_partial_rebatch']);
    }
    return 'partial';
  }

  private async handleOnlineWriteDeletion409(params: {
    items: CapabilityWriteItem[];
    requestBody: Record<string, unknown>;
    requestId: string;
    actor: Record<string, unknown>;
    context: CandidateContext;
    warnings: string[];
    error?: unknown;
  }): Promise<SettlementOutcome | null> {
    const { items, requestBody, requestId, actor, context, warnings, error } = params;
    const meta: Record<string, unknown> = {
      ...(context.originCreatedAt !== undefined ? { originCreatedAt: context.originCreatedAt } : {}),
      originExplicit: context.b1?.releaseGate === true ? false : context.originExplicit === true,
      ...(context.b1Extraction ? { b1Extraction: { batchId: context.b1Extraction.batchId ?? null } } : {}),
    };
    const plan = await this.classifyOnlineDeletionBatch(
      'write',
      items as unknown as Record<string, unknown>[],
      requestBody,
      requestId,
      meta,
    );
    if (plan.mirrorUnavailable) {
      throw new SidecarSettlementError('deletion_ledger_unavailable', '删除账本不可用', {
        status: 503,
        retryable: true,
      });
    }
    if (plan.scopeGuardIncomplete) {
      return this.isolateOnlineWriteScopeGuardIncomplete({
        items,
        requestId,
        actor,
        context,
        warnings,
        error,
      });
    }
    const auditWarnings = plan.audit.length > 0
      ? [`deletion_schema_invalid_dropped:${plan.audit.length}`]
      : [];
    if (auditWarnings.length > 0) appendWarnings(warnings, auditWarnings);
    if (plan.audit.length > 0) this.recordOnlineDeletionAudit(`write:${requestId}`, plan.audit);
    if (plan.removed.length === 0 && plan.audit.length === 0) return null;
    const removedCis = plan.removed
      .map((index) => (items[index] as unknown as Record<string, unknown>)?.clientItemId)
      .filter((value): value is string => typeof value === 'string');
    const removedStaging = new Set<string>();
    for (const ci of removedCis) {
      const evidence = context.evidenceByClientItemId?.get(ci);
      for (const id of evidence?.stagingChunkIds ?? []) removedStaging.add(id);
    }
    for (const keptIndex of plan.kept) {
      const keptItem = items[keptIndex] as unknown as { clientItemId?: unknown } | undefined;
      const keptCi = typeof keptItem?.clientItemId === 'string' ? keptItem.clientItemId : '';
      const keptEv = keptCi ? context.evidenceByClientItemId?.get(keptCi) : undefined;
      for (const id of keptEv?.stagingChunkIds ?? []) removedStaging.delete(id);
    }
    const excludeExtractionIds = context.extractionId ? [context.extractionId] : [];
    if (plan.kept.length === 0) {
      if (plan.removed.length === 0 || plan.audit.length > 0) {
        if (removedStaging.size > 0) {
          const purgeList = [...removedStaging];
          await this.clearStagingForDeletionStrict(purgeList, { excludeExtractionIds });
          const purgeSet = new Set(purgeList);
          for (let i = context.stagingChunkIds.length - 1; i >= 0; i -= 1) {
            if (purgeSet.has(context.stagingChunkIds[i]!)) context.stagingChunkIds.splice(i, 1);
          }
          for (const ci of removedCis) context.evidenceByClientItemId?.delete(ci);
          if (context.extractionId) {
            await this.updatePendingExtractionForDeletion(context.extractionId, (extraction) => ({
              ...extraction,
              stagingChunkIds: extraction.stagingChunkIds.filter((id) => !purgeSet.has(id)),
              rawChunkIds: extraction.stagingChunkIds.filter((id) => !purgeSet.has(id)),
            }));
          }
        }
        if (context.extractionId) {
          this.markExtractionBatchDeleted(context.extractionId, 'deletion_schema_invalid');
        }
        this.noteFailed({ code: 'validation_failed', message: 'deletion rebatch 剔除 schema 非法项' });
        return {
          records: [],
          queued: false,
          failed: Math.max(1, items.length),
          permanentFailures: [{ code: 'validation_failed', retryable: false }],
          degraded: true,
          warnings: [...warnings],
          status: 'failed',
        };
      }
      const allStaging = [...new Set([...context.stagingChunkIds, ...removedStaging])];
      await this.clearStagingForDeletionStrict(allStaging, { excludeExtractionIds });
      const purgeSet = new Set(allStaging);
      for (let i = context.stagingChunkIds.length - 1; i >= 0; i -= 1) {
        if (purgeSet.has(context.stagingChunkIds[i]!)) context.stagingChunkIds.splice(i, 1);
      }
      if (context.extractionId) {
        await this.markPendingExtractionFailedDeleted(context.extractionId, allStaging);
      }
      this.noteFailed({ code: 'deleted_target_skipped', message: '目标已删除，跳过写入' });
      return {
        records: [],
        queued: false,
        failed: Math.max(1, items.length),
        permanentFailures: [{ code: 'deleted_target_skipped', retryable: false }],
        degraded: true,
        warnings: [...warnings, 'deleted_target_skipped'],
        status: 'failed',
      };
    }
    const purgeList = [...removedStaging];
    if (purgeList.length > 0) {
      await this.clearStagingForDeletionStrict(purgeList, { excludeExtractionIds });
      const purgeSet = new Set(purgeList);
      for (let i = context.stagingChunkIds.length - 1; i >= 0; i -= 1) {
        if (purgeSet.has(context.stagingChunkIds[i]!)) context.stagingChunkIds.splice(i, 1);
      }
      for (const ci of removedCis) context.evidenceByClientItemId?.delete(ci);
      if (context.extractionId) {
        await this.updatePendingExtractionForDeletion(context.extractionId, (extraction) => ({
          ...extraction,
          stagingChunkIds: extraction.stagingChunkIds.filter((id) => !purgeSet.has(id)),
          rawChunkIds: extraction.stagingChunkIds.filter((id) => !purgeSet.has(id)),
        }));
      }
    }
    const estimatorRequestId = this.writeRequestId(
      context.agentId,
      plan.kept.map((index) => items[index]!).filter(Boolean),
    );
    const keptItems = plan.kept
      .map((index) => items[index])
      .filter((item): item is CapabilityWriteItem => Boolean(item))
      .map((item) => this.prepareOnlineWriteSurvivor(
        item,
        plan.removedSourceIds,
        context,
        actor,
        estimatorRequestId,
      ));
    await this.enqueueWriteSafe(estimatorRequestId, actor, keptItems, context);
    if (context.extractionId) {
      const childId = `ob_${sha256Hex(estimatorRequestId).slice(0, 40)}`;
      await this.updatePendingExtractionForDeletion(context.extractionId, (extraction) => ({
        ...extraction,
        outboxIds: [...new Set([...(extraction.outboxIds ?? []), childId])],
      }));
    }
    this.noteQueued({ code: 'deleted_409_partial_rebatch', message: '部分候选已删除，存活项进入 outbox' });
    return {
      records: [],
      queued: true,
      failed: 0,
      permanentFailures: [],
      degraded: true,
      warnings: [...warnings, 'deleted_409_partial_rebatch', 'queued_outbox'],
      status: 'pending',
    };
  }

  /** 启动后调用：已有 outbox 视为仍需重放的降级状态。 */
  async init(): Promise<void> {
    this.stopped = false;
    await reconcileDeletionReplacements(this.local.outbox as unknown as OutboxHost, this.now()).catch(() => undefined);
    await this.reconcileReplayFinalizations().catch(() => 0);
    await this.retryPendingDeletionStagingCleanup().catch(() => 0);
    const outbox = await this.local.outbox.stats();
    if (outbox.items > 0) {
      this.degraded = true;
      const specificFinalizeError = this.lastError?.code === 'finalize_failed'
        || this.lastError?.code === 'finalize_exhausted'
        || this.lastError?.code === 'finalize_cleanup_failed';
      if (!specificFinalizeError) {
        this.lastError = nowView(this.now(), 'outbox_pending', '存在待重放的沉降请求');
      }
    }
    // Track A §9.1 对齐：删除替换类栅栏已在前面 reconcile 中清除；任何仍残留的 lineageNormalizationError
    // 真实损坏栅栏项绝不静默隐藏——显式标 degraded 与 typed lastError 供运维/doctor 告警（不擅自清除非替换真实损坏）。
    try {
      const hostRef = this.local.outbox as unknown as OutboxHost;
      const rawActiveForFenceAudit = await hostRef.exclusive(() => hostRef.readRawItems(hostRef.root));
      const fencedCount = rawActiveForFenceAudit.filter((entry) => typeof entry.meta?.lineageNormalizationError === 'string').length;
      if (fencedCount > 0) {
        this.degraded = true;
        this.lastError = nowView(this.now(), 'outbox_lineage_fenced_items', `outbox 存在 ${fencedCount} 个带 lineageNormalizationError 栅栏的活动项待审计`);
      }
    } catch {
      this.degraded = true;
    }
  }

  /** policy.json 热加载后更新本地写域约束。 */
  setPolicy(policy: SidecarPolicy | null): void {
    this.policy = policy;
  }

  noteSettled(count: number): void {
    if (count > 0) this.settled += count;
  }

  noteQueued(error: unknown): void {
    this.queued += 1;
    this.degraded = true;
    this.lastError = errorView(error, this.now());
  }

  noteFailed(error: unknown): void {
    this.failed += 1;
    this.degraded = true;
    this.lastError = errorView(error, this.now());
  }

  noteSettlementError(error: unknown): void {
    this.degraded = true;
    this.lastError = errorView(error, this.now());
  }

  /**
   * capability 成功返回后再次校验生命周期：drain 期间晚到的 200 仍是“含糊成功”，
   * 不得提交 Detail/记录/outbox，且本次禁用不得报告 clean。
   */
  private assertLifecycleAfterSuccess(operation: string): void {
    if (!this.lifecycle || this.lifecycle.acceptsWork()) return;
    this.lifecycle.noteAmbiguousSuccess(operation);
    throw new SidecarSettlementError(
      'mode_mismatch',
      'Memory Runtime 已休眠：晚到的成功不再提交',
      { status: 409, retryable: false, details: { operation, phase: this.lifecycle.currentPhase } },
    );
  }

  applyReplaySummary(summary: OutboxReplaySummary): void {
    this.settled += Math.max(0, summary.settled);
    if (summary.errors.length > 0) {
      this.degraded = true;
      this.lastError = { ...summary.errors[summary.errors.length - 1]! };
    } else if (summary.remaining === 0) {
      this.degraded = false;
      this.lastError = null;
    }
    if (summary.dead > 0) this.failed += summary.dead;
  }

  // ------------------------------------------------------------------
  // B1 internal pipeline helpers
  // ------------------------------------------------------------------

  private b1Context(): B1RuntimeContext {
    return resolveB1RuntimeContext({ dependencies: this.b1Dependencies });
  }

  private b1ChunksOf(
    chunks: RawChunk[],
    agentId: string,
    threadId: string,
  ): { chunks: EvidenceChunk[]; ambiguous: boolean } {
    return buildB1EvidenceChunks(chunks.map((chunk) => ({
      ...(chunk.sourceChunkId !== undefined ? { sourceChunkId: chunk.sourceChunkId } : {}),
      ...(chunk.messageId !== undefined ? { messageId: chunk.messageId } : {}),
      role: chunk.role,
      chunkIndex: chunk.chunkIndex ?? 0,
      contentHash: chunk.contentHash,
      text: chunk.text,
      at: chunk.at,
      ...(chunk.atValid !== undefined ? { atValid: chunk.atValid } : {}),
      ...(chunk.transcriptVisibleChars !== undefined ? { transcriptVisibleChars: chunk.transcriptVisibleChars } : {}),
      ...(chunk.transcriptTruncated !== undefined ? { transcriptTruncated: chunk.transcriptTruncated } : {}),
      ...(chunk.detailKind !== undefined ? { detailKind: chunk.detailKind } : {}),
    })), { agentId, threadId });
  }

  private b1EvidenceCandidate(
    routed: RoutedCandidate,
    chunks: RawChunk[],
    b1Chunks: EvidenceChunk[],
  ): CandidateEvidence {
    const sourceIds = new Set((routed.b1?.evidence ?? []).map((entry) => entry.sourceChunkId));
    const stagingChunkIds: string[] = [];
    for (let index = 0; index < b1Chunks.length; index += 1) {
      if (sourceIds.has(b1Chunks[index]!.sourceChunkId) && chunks[index]) stagingChunkIds.push(chunks[index]!.id);
    }
    const messageIds = [...new Set((routed.b1?.evidence ?? []).map((entry) => entry.messageId))];
    return {
      stagingChunkIds,
      messageIds,
      b1Evidence: routed.b1?.evidence ?? [],
    };
  }

  private evaluateB1CandidateBatch(input: {
    rawCandidates: unknown[];
    chunks: RawChunk[];
    b1Chunks: EvidenceChunk[];
    agentId: string;
    threadId: string;
    receivedAt: number;
    runtimeUnicodeSupported: boolean;
    modelExtractor: 'host' | 'local' | 'api' | null;
    extractorName: string;
    extraction: B1CandidateExtractionMeta;
  }): {
    routed: RoutedCandidate[];
    evidenceByClientItemId: Map<string, CandidateEvidence>;
    warnings: string[];
    allRejected: boolean;
  } {
    const routed: RoutedCandidate[] = [];
    const evidenceByClientItemId = new Map<string, CandidateEvidence>();
    const warnings: string[] = [];
    if (!Array.isArray(input.rawCandidates)) return { routed, evidenceByClientItemId, warnings, allRejected: false };
    if (input.rawCandidates.length > MAX_EVIDENCE_CANDIDATES_PER_BATCH) {
      throw new SidecarSettlementError('validation_failed', `每批最多 ${MAX_EVIDENCE_CANDIDATES_PER_BATCH} 条候选`, {
        status: 422,
        details: { field: 'candidates', maxCandidates: MAX_EVIDENCE_CANDIDATES_PER_BATCH },
      });
    }
    const seenKeys = new Set<string>();
    let rejected = 0;
    for (let index = 0; index < input.rawCandidates.length; index += 1) {
      const raw = input.rawCandidates[index];
      const prepared = input.modelExtractor
        ? prepareModelCandidateForB1(raw, input.modelExtractor)
        : {
          sanitized: isObject(raw) ? { ...raw } : {},
          rawEvidence: isObject(raw) ? raw.evidence : undefined,
          warnings: [] as string[],
        };
      appendWarnings(warnings, prepared.warnings);
      let normalized;
      try {
        normalized = normalizeCandidate(
          prepared.sanitized,
          input.modelExtractor ? { extractor: input.modelExtractor } : undefined,
        );
      } catch (error) {
        rejected += 1;
        const message = error instanceof SidecarSettlementError ? error.message : '候选非法';
        appendWarnings(warnings, [`invalid_candidate:${index}:${message}`]);
        continue;
      }
      const key = [
        normalized.kind,
        canonicalJson(normalized.content),
      ].join('\u0000');
      if (seenKeys.has(key)) {
        appendWarnings(warnings, [`duplicate_candidate:${index}`]);
        continue;
      }
      seenKeys.add(key);
      const result = evaluateB1NormalizedCandidate({
        kind: normalized.kind,
        content: normalized.content,
        rawEvidence: prepared.rawEvidence,
        chunks: input.b1Chunks,
        agentId: input.agentId,
        threadId: input.threadId,
        extractor: input.extractorName,
        modelExtractor: input.modelExtractor,
        receivedAt: input.receivedAt,
        runtimeUnicodeSupported: input.runtimeUnicodeSupported,
        extraction: {
          ...input.extraction,
          extractor: input.extractorName,
        },
      });
      appendWarnings(warnings, result.warnings);
      if (!result.ok) {
        rejected += 1;
        appendWarnings(warnings, [result.reason]);
        continue;
      }
      const candidate = result.routed;
      appendWarnings(warnings, candidate.warnings);
      routed.push(candidate);
      evidenceByClientItemId.set(
        clientItemIdFor(candidate, input.agentId),
        this.b1EvidenceCandidate(candidate, input.chunks, input.b1Chunks),
      );
    }
    return {
      routed,
      evidenceByClientItemId,
      warnings,
      allRejected: input.rawCandidates.length > 0 && routed.length === 0 && rejected > 0,
    };
  }

  private evaluateB1HeuristicBatch(input: {
    chunks: RawChunk[];
    b1Chunks: EvidenceChunk[];
    agentId: string;
    threadId: string;
    receivedAt: number;
    runtimeUnicodeSupported: boolean;
    extraction: B1CandidateExtractionMeta;
  }): {
    routed: RoutedCandidate[];
    evidenceByClientItemId: Map<string, CandidateEvidence>;
    warnings: string[];
  } {
    const routed: RoutedCandidate[] = [];
    const evidenceByClientItemId = new Map<string, CandidateEvidence>();
    const warnings: string[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < input.chunks.length; index += 1) {
      const chunk = input.chunks[index]!;
      const b1Chunk = input.b1Chunks[index];
      if (!b1Chunk) continue;
      const heuristic = heuristicCandidates([{
        role: chunk.role,
        text: chunk.text,
        at: chunk.at,
        threadId: input.threadId,
      }]);
      for (const candidate of heuristic.candidates) {
        const rawEvidence = heuristicEvidenceForCandidate(candidate.kind, candidate.content, b1Chunk);
        const result = evaluateB1NormalizedCandidate({
          kind: candidate.kind as 'fact' | 'preference' | 'episode',
          content: candidate.content,
          rawEvidence,
          chunks: input.b1Chunks,
          agentId: input.agentId,
          threadId: input.threadId,
          extractor: 'heuristic',
          modelExtractor: null,
          receivedAt: input.receivedAt,
          runtimeUnicodeSupported: input.runtimeUnicodeSupported,
          extraction: { ...input.extraction, extractor: 'heuristic' },
        });
        if (!result.ok) {
          appendWarnings(warnings, [result.reason]);
          continue;
        }
        const key = [
          result.routed.kind,
          result.routed.domain,
          canonicalJson(result.routed.content),
        ].join('\u0000');
        if (seen.has(key)) continue;
        seen.add(key);
        appendWarnings(warnings, result.warnings);
        routed.push(result.routed);
        evidenceByClientItemId.set(clientItemIdFor(result.routed, input.agentId), {
          stagingChunkIds: [chunk.id],
          messageIds: chunk.messageId ? [chunk.messageId] : [],
          b1Evidence: result.routed.b1?.evidence ?? [],
        });
      }
    }
    return { routed, evidenceByClientItemId, warnings };
  }

  // ------------------------------------------------------------------
  // ingest
  // ------------------------------------------------------------------

  async ingest(
    request: unknown,
    options: { idempotencyKey?: string | null; signal?: AbortSignal; deadlineAt?: number } = {},
  ): Promise<IngestHttpResult> {
    this.lifecycle?.assertAccepting('ingest');
    return this.chain(() => this.ingestLocked(request, options));
  }

  private async ingestLocked(
    request: unknown,
    options: { idempotencyKey?: string | null; signal?: AbortSignal; deadlineAt?: number },
  ): Promise<IngestHttpResult> {
    const input = normalizeIngestRequest(requireObject(request, 'ingest 请求'));
    const idempotencyKey = this.idempotencyKeyOf(options.idempotencyKey, input.requestId);
    const bodyHash = sha256Hex(canonicalJson(bodyHashInputOf(input)));
    const idempotencyCacheKey = idempotencyKey ? this.idempotencyCacheKey(idempotencyKey) : null;

    if (idempotencyCacheKey) {
      const cached = await this.local.cache.get<IdempotencyEntry>(idempotencyCacheKey);
      if (cached && cached.version === 1) {
        if (cached.bodyHash !== bodyHash) {
          throw new SidecarSettlementError('idempotency_conflict', '同一 Idempotency-Key 对应了不同请求体', {
            status: 409,
          });
        }
        const data: IngestResult = {
          ...cached.data,
          duplicate: true,
          degraded: cached.data.degraded || this.degraded,
          warnings: [...cached.data.warnings],
        };
        return { status: cached.status, data, warnings: data.warnings, degraded: data.degraded };
      }
    }

    const agentId = this.agentIdOf(input);
    const agentName = optionalText(input.agentName, 'agentName', 128);
    const explicitThreadId = this.threadIdOf(input.threadId);
    const extractor = enumValue(input.extractor, EXTRACTORS, 'extractor', 'auto');
    const allowRemote = optionalBoolean(input.allowRemote, 'allowRemote');
    const requestDomain = this.domainOf(input.domain);
    const warnings: string[] = [];
    if (input.capture !== undefined || input.rawCapture !== undefined) {
      // 旧宿主可能仍发送 capture；忽略，绝不再控制采集行为。
      appendWarnings(warnings, ['legacy_capture_ignored']);
    }

    const receivedAt = this.now();
    const b1 = this.b1Context();
    if (b1.releaseGate && !b1.provenanceAvailable) {
      throw new SidecarSettlementError('provenance_attestation_unavailable', 'provenance attestation secret 不可用，B1 ingest fail-closed', {
        status: 503,
        retryable: true,
      });
    }
    const b1GateOn = b1.releaseGate === true;
    const chunks = this.buildChunks(input.chunks, { agentId, b1: b1GateOn });
    const threadId = explicitThreadId ?? this.deriveThreadId(agentId, chunks);
    const b1ChunkInfo = b1GateOn && chunks.length > 0
      ? this.b1ChunksOf(chunks, agentId, threadId)
      : null;
    const b1ChunkList: EvidenceChunk[] = b1ChunkInfo?.chunks ?? [];

    let routedHost: RoutedCandidate[] = [];
    let explicitEvidence = new Map<string, CandidateEvidence>();
    let b1HostEvidence = new Map<string, CandidateEvidence>();
    const inputCandidates = input.candidates;
    const candidatesFieldProvided = Array.isArray(inputCandidates);
    const hostCandidatesProvided = candidatesFieldProvided && inputCandidates.length > 0;
    let b1HostAllRejected = false;
    let b1HostEmptyValid = false;
    if (b1GateOn) {
      const rawCandidates = minimizeValue(input.candidates);
      if (Array.isArray(rawCandidates) && rawCandidates.length > 0) {
        const hostModelExtractor: 'host' | 'local' | 'api' | null = isModelExtractor(extractor)
          ? extractor
          : (extractor === 'auto' ? 'host' : null);
        const hostExtraction = extractionMetaForRequest(input, {
          extractor: hostModelExtractor ?? extractor,
          degraded: false,
          fallbackReason: null,
        });
        const evaluated = this.evaluateB1CandidateBatch({
          rawCandidates,
          chunks,
          b1Chunks: b1ChunkList,
          agentId,
          threadId,
          receivedAt,
          runtimeUnicodeSupported: b1.runtimeUnicodeSupported,
          modelExtractor: hostModelExtractor,
          extractorName: hostModelExtractor ?? extractor,
          extraction: hostExtraction,
        });
        appendWarnings(warnings, evaluated.warnings);
        routedHost = evaluated.routed;
        b1HostEvidence = evaluated.evidenceByClientItemId;
        b1HostAllRejected = evaluated.allRejected;
      } else if (candidatesFieldProvided && inputCandidates.length === 0 && extractor !== 'heuristic') {
        // Explicit empty host/model candidates: legal empty_valid terminal
        // (no pending, no heuristic overwrite).
        b1HostEmptyValid = true;
        appendWarnings(warnings, ['empty_valid']);
      }
    } else {
      const rawCandidates = minimizeValue(input.candidates);
      explicitEvidence = this.explicitEvidence(rawCandidates, chunks);
      const candidateCheck = validateCandidates(rawCandidates);
      warnings.push(...candidateCheck.warnings);
      if (Array.isArray(rawCandidates) && rawCandidates.length > 0 && candidateCheck.candidates.length === 0) {
        throw new SidecarSettlementError('validation_failed', '候选记录全部非法', {
          status: 422,
          details: { warnings: [...warnings] },
        });
      }
      routedHost = candidateCheck.candidates.map((candidate) => routeCandidate(candidate, {
        agentId,
        threadId: explicitThreadId,
        requestDomain,
        policy: this.policy,
      }));
      for (const candidate of routedHost) warnings.push(...candidate.warnings);
    }

    this.ingested += 1;
    const extractionId = `ext_${randomUUID().replace(/-/g, '')}`;

    // 宿主明确要求 host 抽取但没有候选（或配置来源就是 host）：
    // 不偷偷换模型，返回 pending。
    const hostPending = !hostCandidatesProvided && !b1HostEmptyValid && routedHost.length === 0 && (
      extractor === 'host'
      || (extractor === 'auto' && this.config.model.source === 'host')
    );
    if (hostPending) {
      this.lifecycle?.assertAccepting('ingest.staging');
      const stagingChunkIds = await this.stageChunks({
        agentId,
        threadId,
        chunks,
        warnings,
      });
      await this.assertStagingComplete(chunks, stagingChunkIds, true);
      const extraction = await this.saveExtraction({
        id: extractionId,
        status: 'pending',
        extractor: 'host',
        records: [],
        detailIds: [],
        warnings,
        degraded: false,
        agentId,
        ...(agentName ? { agentName } : {}),
        ...(explicitThreadId ? { threadId: explicitThreadId } : {}),
        ...(requestDomain ? { domain: requestDomain } : {}),
        stagingChunkIds,
        messageIds: this.messageIdsOf(chunks),
        ...(b1GateOn ? { extractionMeta: extractionMetaForRequest(input, {
          extractor: 'host', degraded: false, fallbackReason: null,
        }) } : {}),
      });
      const data: IngestResult = {
        accepted: { chunks: chunks.length, records: 0 },
        stagingChunkIds,
        rawChunkIds: stagingChunkIds,
        detailIds: [],
        detail: { ids: [], written: 0, duplicates: 0, queued: 0, failed: 0 },
        records: [],
        extraction: this.extractionView(extraction),
        queued: false,
        duplicate: false,
        degraded: false,
        warnings: [...warnings],
      };
      await this.rememberIdempotent(idempotencyCacheKey ?? '', bodyHash, 202, data);
      return { status: 202, data, warnings: data.warnings, degraded: false };
    }

    // 先写本地 staging，确保模型失败/超时不会丢原始材料；staging 不是权威。
    this.lifecycle?.assertAccepting('ingest.staging');
    const stagingChunkIds = await this.stageChunks({
      agentId,
      threadId,
      chunks,
      warnings,
    });
    await this.assertStagingComplete(chunks, stagingChunkIds, false);

    let routed: RoutedCandidate[] = routedHost;
    let evidenceByClientItemId = b1GateOn
      ? b1HostEvidence
      : this.evidenceForRouted(
        routedHost,
        chunks,
        explicitEvidence,
        agentId,
      );
    let resolvedExtractor: IngestExtractorKind = 'host';
    let model: string | null = routedHost.length > 0 ? 'host-provided' : null;
    let degraded = false;
    let fallbackReason: string | null = null;
    let modelSucceeded = false;

    const skipExtractionFallback = b1GateOn && (b1HostAllRejected || b1HostEmptyValid);
    if (b1HostAllRejected) {
      // Host/model candidates were supplied and every one was rejected: keep
      // t9 strict (no same-request heuristic fallback / new user fact), differ
      // from legal empty_valid and from a real heuristic-only request.
      resolvedExtractor = isModelExtractor(extractor) ? extractor : 'host';
      appendWarnings(warnings, ['no_extractable_memory']);
    } else if (b1HostEmptyValid) {
      resolvedExtractor = isModelExtractor(extractor) ? extractor : 'host';
      model = 'host-provided';
    } else if (routedHost.length > 0) {
      this.models?.noteHostCandidates();
    } else if (extractor !== 'heuristic' && !skipExtractionFallback) {
      this.lifecycle?.assertAccepting('ingest.model');
      const selection = await this.selectExtractionSource(extractor, allowRemote);
      appendWarnings(warnings, selection.warnings);
      degraded = selection.degraded;

      if (selection.source === 'local' || selection.source === 'api') {
        let outcome: InferenceExtractionResult;
        try {
          outcome = this.models
            ? await (() => {
              const controller = new AbortController();
              const budgetMs = Math.max(1, Math.min(
                this.config.limits.maxContextTokens > 0 ? 30_000 : 30_000,
                options.deadlineAt !== undefined
                  ? Math.max(1, options.deadlineAt - this.now())
                  : 30_000,
              ));
              const deadlineAt = options.deadlineAt ?? this.now() + budgetMs;
              const timer = setTimeout(() => controller.abort('model_timeout'), budgetMs);
              timer.unref?.();
              const onParentAbort = () => controller.abort('cancelled');
              if (options.signal?.aborted) onParentAbort();
              else options.signal?.addEventListener('abort', onParentAbort, { once: true });
              return this.models!.extractCandidates({
                source: selection.source,
                chunks: chunks.map((chunk) => ({
                  text: chunk.text,
                  ...(chunk.role ? { role: chunk.role } : {}),
                  ...(chunk.messageId ? { messageId: chunk.messageId } : {}),
                  ...(typeof chunk.at === 'number' ? { at: chunk.at } : {}),
                })),
                domain: requestDomain ?? agentDomain(agentId),
                agentId,
                ...(explicitThreadId ? { threadId: explicitThreadId } : {}),
                allowRemote,
              }, {
                kind: 'extraction',
                priority: 'normal',
                deadlineAt,
                timeoutMs: budgetMs,
                signal: controller.signal,
              }).finally(() => {
                clearTimeout(timer);
                options.signal?.removeEventListener('abort', onParentAbort);
              });
            })()
            : {
              ok: false,
              candidates: [],
              extractor: selection.source,
              degraded: true,
              reason: 'model_unavailable',
              warnings: ['model_unavailable'],
              latencyMs: 0,
            };
        } catch {
          // 模型层异常不能让 ingest 失败，也不能丢 staging。
          outcome = {
            ok: false,
            candidates: [],
            extractor: selection.source,
            degraded: true,
            reason: 'model_unavailable',
            warnings: ['model_unavailable'],
            latencyMs: 0,
          };
        }

        if (outcome.ok) {
          if (b1GateOn) {
            const modelCandidates = minimizeValue(outcome.candidates);
            const modelExtraction = extractionMetaForRequest(input, {
              extractor: selection.source,
              degraded: outcome.degraded,
              fallbackReason: null,
            });
            const evaluated = this.evaluateB1CandidateBatch({
              rawCandidates: Array.isArray(modelCandidates) ? modelCandidates : [],
              chunks,
              b1Chunks: b1ChunkList,
              agentId,
              threadId,
              receivedAt,
              runtimeUnicodeSupported: b1.runtimeUnicodeSupported,
              modelExtractor: selection.source,
              extractorName: selection.source,
              extraction: modelExtraction,
            });
            appendWarnings(warnings, evaluated.warnings);
            routed = evaluated.routed;
            evidenceByClientItemId = evaluated.evidenceByClientItemId;
            resolvedExtractor = selection.source;
            model = outcome.model ?? null;
            const modelCandidateCount = Array.isArray(modelCandidates) ? modelCandidates.length : 0;
            if (modelCandidateCount > 0 && evaluated.allRejected) {
              // Model returned candidates but B1 rejected every one: degraded
              // invalid output; no heuristic fallback (t9: no new user fact).
              degraded = true;
              fallbackReason = 'model_invalid_candidates';
              modelSucceeded = true;
              appendWarnings(warnings, ['model_invalid_candidates', 'model_unavailable', 'no_extractable_memory']);
              this.models?.noteFailure(selection.source, 'model_invalid_candidates', [
                'model_invalid_candidates',
                'model_unavailable',
              ]);
            } else {
              degraded = outcome.degraded;
              modelSucceeded = true;
              if (routed.length === 0) {
                appendWarnings(warnings, modelCandidateCount === 0
                  ? ['empty_valid', 'no_extractable_memory']
                  : ['no_extractable_memory']);
              }
              this.models?.clearFailure(selection.source);
            }
          } else {
          const modelCandidates = minimizeValue(outcome.candidates);
          const modelEvidence = this.explicitEvidence(modelCandidates, chunks);
          const checked = validateCandidates(modelCandidates);
          appendWarnings(warnings, checked.warnings);
          if (outcome.candidates.length > 0 && checked.candidates.length === 0) {
            // 模型输出不可信：全部非法时回退 heuristic，绝不把原始形状写图。
            appendWarnings(warnings, ['model_invalid_candidates', 'model_unavailable']);
            degraded = true;
            fallbackReason = 'model_invalid_candidates';
            this.models?.noteFailure(selection.source, 'model_invalid_candidates', [
              'model_invalid_candidates',
              'model_unavailable',
            ]);
          } else {
            routed = checked.candidates.map((candidate) => routeCandidate(candidate, {
              agentId,
              threadId: explicitThreadId,
              requestDomain,
              policy: this.policy,
            }));
            evidenceByClientItemId = this.evidenceForRouted(routed, chunks, modelEvidence, agentId);
            for (const candidate of routed) appendWarnings(warnings, candidate.warnings);
            resolvedExtractor = selection.source;
            model = outcome.model ?? null;
            degraded = outcome.degraded;
            modelSucceeded = true;
            if (routed.length === 0) appendWarnings(warnings, ['no_extractable_memory']);
            this.models?.clearFailure(selection.source);
          }
          }
        } else {
          degraded = true;
          fallbackReason = outcome.reason ?? 'model_unavailable';
          appendWarnings(warnings, outcome.warnings);
          if (outcome.reason) appendWarnings(warnings, [outcome.reason]);
          this.models?.noteFailure(
            selection.source,
            outcome.reason ?? 'model_unavailable',
            outcome.warnings.length > 0 ? outcome.warnings : ['model_unavailable'],
          );
        }
      }
    }

    if (!modelSucceeded && routed.length === 0 && !skipExtractionFallback) {
      if (b1GateOn) {
        const heuristicExtraction = extractionMetaForRequest(input, {
          extractor: 'heuristic',
          degraded: degraded || fallbackReason !== null,
          fallbackReason,
        });
        const evaluated = this.evaluateB1HeuristicBatch({
          chunks,
          b1Chunks: b1ChunkList,
          agentId,
          threadId,
          receivedAt,
          runtimeUnicodeSupported: b1.runtimeUnicodeSupported,
          extraction: heuristicExtraction,
        });
        appendWarnings(warnings, evaluated.warnings);
        routed = evaluated.routed;
        evidenceByClientItemId = evaluated.evidenceByClientItemId;
      } else {
      const heuristicInputs: CandidateInput[] = [];
      const heuristicEvidence = new Map<string, CandidateEvidence>();
      const heuristicKeys = new Set<string>();
      for (const chunk of chunks) {
        const heuristic = heuristicCandidates([{
          role: chunk.role,
          text: chunk.text,
          at: chunk.at,
          threadId,
        }]);
        for (const candidate of heuristic.candidates) {
          const input: CandidateInput = {
            kind: candidate.kind,
            content: candidate.content,
            domainHint: null,
            tags: candidate.tags ?? [],
            relatedTo: [],
            confirmation: candidate.confirmation,
          };
          const key = candidateEvidenceKey(input);
          if (!heuristicKeys.has(key)) {
            heuristicKeys.add(key);
            heuristicInputs.push(input);
          }
          const previous = heuristicEvidence.get(key) ?? { stagingChunkIds: [], messageIds: [] };
          previous.stagingChunkIds = [...new Set([...previous.stagingChunkIds, chunk.id])];
          previous.messageIds = [...new Set([
            ...previous.messageIds,
            ...(chunk.messageId ? [chunk.messageId] : []),
          ])];
          heuristicEvidence.set(key, previous);
        }
      }
      routed = heuristicInputs.map((candidate) => routeCandidate(candidate, {
        agentId,
        threadId: explicitThreadId,
        requestDomain,
        policy: this.policy,
      }));
      evidenceByClientItemId = this.evidenceForRouted(routed, chunks, heuristicEvidence, agentId);
      }
      if (routed.length === 0) appendWarnings(warnings, ['no_extractable_memory']);
      for (const candidate of routed) appendWarnings(warnings, candidate.warnings);
      resolvedExtractor = 'heuristic';
      model = null;
    }
    if (b1GateOn) {
      const finalExtraction = extractionMetaForRequest(input, {
        extractor: resolvedExtractor,
        degraded: degraded || fallbackReason !== null,
        fallbackReason,
      });
      for (const candidate of routed) {
        if (candidate.b1) {
          candidate.b1 = {
            ...candidate.b1,
            extraction: { ...finalExtraction, extractor: resolvedExtractor },
          };
        }
      }
    }

    const contextOriginAt = earliestSafeTime(
      deletionCore.isSafeTime(input.originCreatedAt) ? input.originCreatedAt as number : undefined,
      receivedAt,
      ...chunks.map((chunk) => chunk.at),
    );
    const context: CandidateContext = {
      agentId,
      ...(agentName ? { agentName } : {}),
      threadId: explicitThreadId,
      messageIds: this.messageIdsOf(chunks),
      stagingChunkIds,
      extractionId,
      extractor: resolvedExtractor,
      model,
      source: resolvedExtractor === 'host' ? 'host' : 'runtime',
      evidenceByClientItemId,
      ...(contextOriginAt !== undefined ? { originCreatedAt: contextOriginAt } : {}),
      originExplicit: input.originExplicit === true,
      ...(b1GateOn ? { b1, b1Extraction: extractionMetaForRequest(input, {
        extractor: resolvedExtractor,
        degraded: degraded || fallbackReason !== null,
        fallbackReason,
      }), receivedAt } : {}),
    };

    const outcome = await this.settle(routed, context);
    warnings.push(...outcome.warnings);

    // 记录成功后才写详情：详情必须链接同域记录；没有记录只保留 staging 到 TTL。
    this.lifecycle?.assertAccepting('ingest.detail');
    const detailOutcome = await this.settleDetails({
      chunks,
      records: outcome.records,
      threadId,
      context,
      warnings,
      extractionIds: [extractionId],
    });
    // 记录/详情可能已在 drain 前提交；晚到成功只能 409，绝不再清理 staging 或写 completed。
    this.assertLifecycleAfterSuccess('ingest.detail.settled');
    const queued = outcome.queued || detailOutcome.queued > 0;
    const permanent = outcome.permanentFailures.length > 0
      || (!detailOutcome.unknown && detailOutcome.failures.some((failure) => !failure.retryable));
    const extractionStatus = permanent
      ? 'failed'
      : detailOutcome.unknown || queued
        ? 'pending'
        : outcome.status === 'failed' || detailOutcome.failed > 0
          ? 'failed'
          : outcome.records.length > 0
            ? 'completed'
            : routed.length > 0 ? 'failed' : 'completed';
    if (extractionStatus === 'completed' && outcome.records.length > 0 && !outcome.queued
      && outcome.failed === 0 && detailOutcome.queued === 0 && detailOutcome.failed === 0
      && stagingChunkIds.length > 0) {
      await this.clearStaging(stagingChunkIds, warnings);
    } else if (extractionStatus === 'completed' && outcome.records.length === 0 && !outcome.queued
      && detailOutcome.queued === 0 && stagingChunkIds.length > 0) {
      // 只有 completed 且无后续用途时才清理；failed 证据保留到 TTL。
      await this.clearStaging(stagingChunkIds, warnings);
    }

    const extraction = await this.saveExtraction({
      id: extractionId,
      status: extractionStatus,
      extractor: resolvedExtractor,
      ...(model ? { model } : {}),
      records: outcome.records,
      detailIds: detailOutcome.ids,
      warnings: sanitizeUnknownDetailWarnings(warnings, detailOutcome.unknown),
      degraded: degraded || outcome.degraded,
      ...(!detailOutcome.unknown && detailOutcome.failures.length > 0
        ? { detailFailures: detailOutcome.failures }
        : {}),
      ...(outcome.permanentFailures.length > 0 ? { permanentFailures: outcome.permanentFailures } : {}),
      agentId,
      ...(agentName ? { agentName } : {}),
      ...(explicitThreadId ? { threadId: explicitThreadId } : {}),
      ...(requestDomain ? { domain: requestDomain } : {}),
      stagingChunkIds,
      messageIds: this.messageIdsOf(chunks),
      ...(contextOriginAt !== undefined ? { originCreatedAt: contextOriginAt } : {}),
      originExplicit: input.originExplicit === true,
    });
    await this.linkExtractionToOutbox(stagingChunkIds, extraction.id);

    const resultDegraded = degraded || outcome.degraded || detailOutcome.queued > 0
      || detailOutcome.failed > 0 || this.degraded;
    const data: IngestResult = {
      accepted: { chunks: chunks.length, records: outcome.records.length },
      stagingChunkIds,
      rawChunkIds: stagingChunkIds,
      detailIds: detailOutcome.ids,
      detail: {
        ids: detailOutcome.ids,
        written: detailOutcome.written,
        duplicates: detailOutcome.duplicates,
        queued: detailOutcome.queued,
        failed: detailOutcome.failed,
      },
      records: outcome.records,
      extraction: this.extractionView(extraction),
      queued,
      duplicate: false,
      degraded: resultDegraded,
      warnings: [...warnings],
    };
    const status: 200 | 202 = queued ? 202 : 200;
    await this.rememberIdempotent(idempotencyCacheKey ?? '', bodyHash, status, data);
    return { status, data, warnings: data.warnings, degraded: resultDegraded };
  }

  // ------------------------------------------------------------------
  // extraction follow-up（host 候选回填）
  // ------------------------------------------------------------------

  async getExtraction(id: string): Promise<IngestExtractionView | null> {
    if (!EXTRACTION_ID_RE.test(id)) return null;
    const stored = await this.loadExtraction(id);
    return stored ? this.extractionView(stored) : null;
  }

  async completeExtraction(id: string, candidates: unknown): Promise<IngestExtractionResult> {
    this.lifecycle?.assertAccepting('ingest.extraction');
    return this.chain(async () => {
      if (!EXTRACTION_ID_RE.test(id)) {
        throw new SidecarSettlementError('not_found', '抽取任务不存在或已过期', { status: 404 });
      }
      const extraction = await this.loadExtraction(id);
      if (!extraction) {
        throw new SidecarSettlementError('not_found', '抽取任务不存在或已过期', { status: 404 });
      }
      if ((extraction.status === 'completed' && extraction.records.length > 0)
        || extraction.status === 'failed') {
        return {
          extraction: this.extractionView(extraction),
          queued: false,
          degraded: this.degraded || extraction.status === 'failed',
          warnings: [...extraction.warnings],
        };
      }
      const staged = await this.stagedChunksFor(extraction.stagingChunkIds);
      if (staged.length === 0 || staged.length !== new Set(extraction.stagingChunkIds).size) {
        const failed = await this.failExtraction(extraction, 'retention_expired');
        return {
          extraction: this.extractionView(failed),
          queued: false,
          degraded: true,
          warnings: [...failed.warnings],
        };
      }
      const safeCandidates = minimizeValue(candidates);
      const b1 = this.b1Context();
      if (b1.releaseGate && !b1.provenanceAvailable) {
        throw new SidecarSettlementError('provenance_attestation_unavailable', 'provenance attestation secret 不可用，B1 extraction fail-closed', {
          status: 503,
          retryable: true,
        });
      }
      const b1GateOn = b1.releaseGate === true;
      const extractionThreadId = extraction.threadId ?? this.deriveThreadId(extraction.agentId, staged);
      const b1ChunkInfo = b1GateOn ? this.b1ChunksOf(staged, extraction.agentId, extractionThreadId) : null;
      const warnings: string[] = [];
      let routed: RoutedCandidate[];
      let evidenceByClientItemId: Map<string, CandidateEvidence>;
      const extractionMeta = extractionMetaForRequest(
        isObject(extraction.extractionMeta) ? extraction.extractionMeta as Record<string, unknown> : {},
        { extractor: 'host', degraded: extraction.degraded, fallbackReason: null },
      );
      if (b1GateOn) {
        const evaluated = this.evaluateB1CandidateBatch({
          rawCandidates: Array.isArray(safeCandidates) ? safeCandidates : [],
          chunks: staged,
          b1Chunks: b1ChunkInfo?.chunks ?? [],
          agentId: extraction.agentId,
          threadId: extractionThreadId,
          receivedAt: extraction.createdAt,
          runtimeUnicodeSupported: b1.runtimeUnicodeSupported,
          modelExtractor: 'host',
          extractorName: 'host',
          extraction: { ...extractionMeta, extractor: 'host' },
        });
        appendWarnings(warnings, evaluated.warnings);
        routed = evaluated.routed;
        evidenceByClientItemId = evaluated.evidenceByClientItemId;
      } else {
        const explicitEvidence = this.explicitEvidence(safeCandidates, staged);
        const checked = validateCandidates(safeCandidates);
        if (checked.candidates.length === 0) {
          throw new SidecarSettlementError('validation_failed', '候选记录全部非法', {
            status: 422,
            details: { warnings: checked.warnings },
          });
        }
        warnings.push(...checked.warnings);
        routed = checked.candidates.map((candidate) => routeCandidate(candidate, {
          agentId: extraction.agentId,
          threadId: extraction.threadId ?? null,
          requestDomain: extraction.domain ?? null,
          policy: this.policy,
        }));
        for (const candidate of routed) warnings.push(...candidate.warnings);
        evidenceByClientItemId = this.evidenceForRouted(
          routed,
          staged,
          explicitEvidence,
          extraction.agentId,
        );
      }
      this.models?.noteHostCandidates();

      const extractionOriginAt = earliestSafeTime(
        extraction.originCreatedAt,
        extraction.createdAt,
        ...staged.map((chunk) => chunk.at),
      );
      const baseContext: CandidateContext = {
        agentId: extraction.agentId,
        ...(extraction.agentName ? { agentName: extraction.agentName } : {}),
        threadId: b1GateOn ? extractionThreadId : extraction.threadId ?? null,
        messageIds: extraction.messageIds,
        stagingChunkIds: extraction.stagingChunkIds,
        extractionId: extraction.id,
        extractor: 'host',
        model: 'host-provided',
        source: 'host',
        evidenceByClientItemId,
        ...(extractionOriginAt !== undefined ? { originCreatedAt: extractionOriginAt } : {}),
        originExplicit: extraction.originExplicit === true,
        ...(b1GateOn ? { b1, b1Extraction: { ...extractionMeta, extractor: 'host' }, receivedAt: extraction.createdAt } : {}),
      };
      const outcome = await this.settle(routed, baseContext);
      warnings.push(...outcome.warnings);

      const detailOutcome = await this.settleDetails({
        chunks: staged,
        records: outcome.records,
        threadId: b1GateOn ? extractionThreadId : extraction.threadId ?? this.deriveThreadId(extraction.agentId, staged),
        context: baseContext,
        warnings,
        extractionIds: [extraction.id],
      });
      this.assertLifecycleAfterSuccess('ingest.extraction.detail.settled');
      const queued = outcome.queued || detailOutcome.queued > 0;
      const permanentFailures = [...(extraction.permanentFailures ?? []), ...outcome.permanentFailures];
      // valid 完整 Detail 响应对旧 pending Detail 诊断是 replacement，而非继续叠加 legacy permanent。
      const permanent = permanentFailures.length > 0 || (!detailOutcome.unknown
        && detailOutcome.failures.some((failure) => !failure.retryable));
      const nextStatus = permanent ? 'failed' : detailOutcome.unknown || queued ? 'pending'
        : outcome.status === 'failed' || detailOutcome.failed > 0 ? 'failed' : 'completed';
      if (nextStatus === 'completed' && outcome.records.length > 0 && !outcome.queued
        && outcome.failed === 0 && detailOutcome.queued === 0 && detailOutcome.failed === 0
        && extraction.stagingChunkIds.length > 0) {
        await this.clearStaging(extraction.stagingChunkIds, warnings, {
          excludeExtractionIds: [extraction.id],
        });
      } else if (nextStatus === 'completed' && outcome.records.length === 0 && !outcome.queued
        && detailOutcome.queued === 0 && extraction.stagingChunkIds.length > 0) {
        await this.clearStaging(extraction.stagingChunkIds, warnings, {
          excludeExtractionIds: [extraction.id],
        });
      }
      const updated = await this.saveExtraction({
        ...extraction,
        status: nextStatus,
        extractor: 'host',
        model: 'host-provided',
        records: outcome.records,
        detailIds: detailOutcome.ids.length > 0 ? detailOutcome.ids : extraction.detailIds,
        warnings: sanitizeUnknownDetailWarnings(warnings, detailOutcome.unknown),
        // unknown 观察同时迁移旧 cache：清除 legacy permanent Detail 证据，等待完整重试。
        detailFailures: detailOutcome.unknown ? [] : [...detailOutcome.failures],
        permanentFailures,
        degraded: outcome.degraded || detailOutcome.queued > 0 || detailOutcome.failed > 0,
      });
      await this.linkExtractionToOutbox(extraction.stagingChunkIds, updated.id);
      return {
        extraction: this.extractionView(updated),
        queued,
        degraded: outcome.degraded || this.degraded || queued || detailOutcome.failed > 0,
        warnings,
      };
    });
  }

  // ------------------------------------------------------------------
  // internals
  // ------------------------------------------------------------------

  private chain<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.tail.then(operation, operation);
    this.tail = run.then(() => undefined, () => undefined);
    return run;
  }

  /** outbox 重放成功后的本地清理/缓存回填。返回 false 表示仍需重试。 */
  async applyReplayedOutbox(item: OutboxItem, data: unknown): Promise<ReplaySettlement> {
    // drain/resume 竞态：晚到的 capability 成功不得提交 Detail/记录或删除 pending。
    if (this.lifecycle && !this.lifecycle.acceptsWork()) {
      this.lifecycle.noteAmbiguousSuccess('replay.apply_late_success');
      return false;
    }
    await this.retryPendingDeletionStagingCleanup().catch(() => 0);
    if (item.endpoint !== '/detail') {
      if (item.meta?.kind === 'record') {
        return this.applyReplayedRecord(item, data);
      }
      return true;
    }
    if (!this.client) return false;
    // deletion rebatch 子项在 capability HTTP 200 成功之后：confirmDetail/cacheDetail 只用 detailGet 权威回读与 body.items，
    // 不读本地 staging，绝不在服务端已提交后抛 410 retention_expired 把已创建 Detail 判 dead；非 rebatch 项保留既有显式 dead 契约。
    if ((item.meta as Record<string, unknown> | undefined)?.rebatch !== true) {
      const requiredStaging = item.meta?.stagingChunkIds ?? [];
      if (requiredStaging.length > 0) {
        const staged = await this.stagedChunksFor(requiredStaging);
        if (staged.length !== new Set(requiredStaging).size) {
          throw new CapabilityClientError('retention_expired', '重放所需 staging 已缺失', {
            status: 410,
            retryable: false,
          });
        }
      }
    }
    const body: Record<string, unknown> = isObject(item.body) ? item.body : {};
    const items = (Array.isArray(body.items) ? body.items.filter(isObject) : []) as unknown as CapabilityDetailWriteItem[];
    if (items.length === 0) return false;
    const bodyActor = isObject(body.actor) ? body.actor : {};
    if (bodyActor.type !== 'agent' || typeof bodyActor.agentId !== 'string') return false;
    const actor = {
      type: 'agent' as const,
      agentId: bodyActor.agentId,
      ...(typeof bodyActor.displayName === 'string' ? { displayName: bodyActor.displayName } : {}),
    };
    const classified = classifyDetailResponse(items, data, this.now());
    if (!classified) {
      const marked = await this.local.outbox.markCommitted(item.id, {}, {
        owner: item.replayLeaseOwner,
        detailUnknown: true,
      }).catch(() => false);
      if (!marked) return false;
      await this.finalizeReplayedOutbox(item, 'retry');
      return false;
    }
    const resultByClientItemId = classified.resultByClientItemId;
    const committedDetails: Array<{
      id: string;
      clientItemId?: string;
      status?: string;
      domain?: string;
      kind?: string;
    }> = [];
    try {
      for (const detailItem of items) {
        if (this.lifecycle && !this.lifecycle.acceptsWork()) {
          this.lifecycle.noteAmbiguousSuccess('replay.detail.commit_after_drain');
          return false;
        }
        const result = resultByClientItemId.get(detailItem.clientItemId);
        if (!result) continue;
        const status = result.status;
        const id = typeof result.id === 'string' ? result.id : '';
        if (status !== 'created' && status !== 'duplicate') continue;
        await this.renewReplayLease(item).catch(() => false);
        const authoritative = await this.confirmDetail(id, detailItem, actor);
        committedDetails.push({
          id,
          clientItemId: detailItem.clientItemId,
          status,
          ...(authoritative.domain ? { domain: authoritative.domain } : {}),
          ...(authoritative.detailKind ?? detailItem.detailKind
            ? { kind: authoritative.detailKind ?? detailItem.detailKind }
            : {}),
        });
        // created/duplicate 都用权威回读更新本地 cache（duplicate 已合并 recordIds）。
        await this.cacheDetail(id, result, items, authoritative);
      }
    } catch (error) {
      const retryable = retryableCapabilityError(error);
      const code = error instanceof CapabilityClientError ? error.code : 'detail_confirmation_failed';
      const persisted = await this.local.outbox.markCommitted(item.id, { details: committedDetails }, {
        owner: item.replayLeaseOwner,
        detailUnknown: retryable,
        // 永久回读失败不是 unknown；记录真实 code，retryable readback 则保留旧诊断但不作为终态。
        ...(retryable ? {} : { detailFailures: [{ code, retryable: false }] }),
      }).catch(() => false);
      if (!persisted) throw new Error('detail committed 持久化失败，保持原项 retry');
      throw error;
    }
    const persisted = await this.local.outbox.markCommitted(item.id, { details: committedDetails }, {
      owner: item.replayLeaseOwner,
      detailUnknown: false,
      detailFailures: classified.failures,
    }).catch(() => false);
    if (!persisted) return false;
    if (classified.permanentFailure) {
      return { outcome: 'dead', failure: classified.permanentFailure };
    }
    if (classified.failures.length > 0) {
      await this.finalizeReplayedOutbox(item, 'retry');
      return false;
    }
    const finalized = await this.finalizeReplayedOutbox(item, 'settled');
    if (item.meta?.stagingChunkIds && item.meta.stagingChunkIds.length > 0
      && await this.canClearSettledReplay(item, finalized)) {
      try {
        await this.clearStagingAfterReplay(item.meta.stagingChunkIds, item.id, {
          excludeExtractionIds: item.meta.extractionIds ?? [],
        });
      } catch {
        // 清理失败只保留 staging 到 TTL，不影响已沉降详情。
      }
    }
    return true;
  }

  private async applyReplayedRecord(item: OutboxItem, data: unknown): Promise<ReplaySettlement> {
    if (this.lifecycle && !this.lifecycle.acceptsWork()) {
      this.lifecycle.noteAmbiguousSuccess('replay.record.late_success');
      return false;
    }
    const classified = classifyReplayedRecordResponse(item, data, this.now());
    if (!classified) return false;
    const { records, retryableItems, permanentFailures } = classified;

    // 所有 capability 已确认对象必须先落入 committed；持久化失败只能保持原批 retry/unknown。
    if (records.length > 0) {
      const committed = await this.local.outbox.markCommitted(item.id, {
        records: records.map((record) => ({
          id: record.id,
          ...(record.clientItemId ? { clientItemId: record.clientItemId } : {}),
          ...(record.status ? { status: record.status } : {}),
          ...(record.domain ? { domain: record.domain } : {}),
          ...(record.kind ? { kind: record.kind } : {}),
        })),
      }, { owner: item.replayLeaseOwner }).catch(() => false);
      if (!committed) return false;
    }

    const body: Record<string, unknown> = isObject(item.body) ? item.body : {};
    const actor: Record<string, unknown> = isObject(body.actor) ? body.actor : {};
    const items = Array.isArray(body.items) ? body.items.filter(isObject) : [];
    const first = items[0] ?? {};
    const provenance: Record<string, unknown> = isObject(first.provenance) ? first.provenance : {};
    const agentId = typeof actor.agentId === 'string' ? actor.agentId : 'runtime';
    const stagingChunkIds = item.meta?.stagingChunkIds ?? [];
    let detailOutcome: DetailSettlementOutcome = {
      ids: [], unknown: false, written: 0, duplicates: 0, queued: 0, failed: 0,
      warnings: [], queuedRequestIds: [], failures: [],
    };
    if (records.length > 0) {
      const chunks = await this.stagedChunksFor(stagingChunkIds);
      const missingStagingPostCommit = stagingChunkIds.length > 0 && chunks.length !== new Set(stagingChunkIds).size;
      if (missingStagingPostCommit && (item.meta as Record<string, unknown> | undefined)?.rebatch !== true) {
        throw new CapabilityClientError('retention_expired', '重放所需 staging 已缺失', {
          status: 410,
          retryable: false,
        });
      }
      const threadId = typeof provenance.threadId === 'string' ? provenance.threadId : null;
      const warnings: string[] = [];
      const evidenceByClientItemId = new Map<string, CandidateEvidence>(
        Object.entries(item.meta?.evidence ?? {}).map(([key, value]) => [key, {
          stagingChunkIds: [...value.stagingChunkIds],
          messageIds: [...value.messageIds],
          ...(Array.isArray(value.b1Evidence)
            ? { b1Evidence: value.b1Evidence as EvidenceMeta[] } : {}),
        }]),
      );
      const storedB1 = isObject(item.meta?.b1)
        ? {
          releaseGate: item.meta.b1.releaseGate === true,
          runtimeUnicodeSupported: item.meta.b1.runtimeUnicodeSupported === true,
          runtimeUnicodeVersion: typeof item.meta.b1.runtimeUnicodeVersion === 'string'
            ? item.meta.b1.runtimeUnicodeVersion : '',
          provenanceAvailable: item.meta.b1.provenanceAvailable !== false,
          active: item.meta.b1.active === true,
        } satisfies B1RuntimeContext
        : null;
      const storedExtraction = isObject(item.meta?.b1Extraction)
        ? {
          batchId: typeof item.meta.b1Extraction.batchId === 'string' ? item.meta.b1Extraction.batchId : null,
          promptVersion: typeof item.meta.b1Extraction.promptVersion === 'string' ? item.meta.b1Extraction.promptVersion : null,
          schemaVersion: typeof item.meta.b1Extraction.schemaVersion === 'string' ? item.meta.b1Extraction.schemaVersion : 'b1',
          extractor: typeof item.meta.b1Extraction.extractor === 'string' ? item.meta.b1Extraction.extractor : 'host',
          degraded: item.meta.b1Extraction.degraded === true,
          fallbackReason: typeof item.meta.b1Extraction.fallbackReason === 'string'
            ? item.meta.b1Extraction.fallbackReason : null,
        } satisfies B1CandidateExtractionMeta
        : null;
      detailOutcome = missingStagingPostCommit ? {
        ids: [], unknown: false, written: 0, duplicates: 0, queued: 0, failed: 0,
        warnings: ['detail_derivation_skipped_missing_staging_post_commit'], queuedRequestIds: [], failures: [],
      } : await this.settleDetails({
        chunks,
        records,
        threadId: threadId ?? this.deriveThreadId(agentId, chunks),
        context: {
          agentId,
          ...(typeof actor.displayName === 'string' ? { agentName: actor.displayName } : {}),
          threadId,
          messageIds: this.messageIdsOf(chunks),
          stagingChunkIds,
          extractor: provenance.extractor === 'local' || provenance.extractor === 'host'
            || provenance.extractor === 'api' ? provenance.extractor : 'heuristic',
          model: typeof provenance.model === 'string' ? provenance.model : null,
          source: provenance.source === 'host' ? 'host' : 'runtime',
          evidenceByClientItemId,
          ...(storedB1 ? { b1: storedB1 } : {}),
          ...(storedExtraction ? { b1Extraction: storedExtraction } : {}),
        },
        warnings,
        extractionIds: item.meta?.extractionIds ?? [],
        touchLease: () => this.renewReplayLease(item).then(() => undefined),
      });
    }

    if (detailOutcome.unknown) {
      // unknown 可以披露已回读确认的 detail IDs，但绝不持久化/推断其 failure 为 permanent。
      const committed = await this.local.outbox.markCommitted(item.id, {
        ...(detailOutcome.ids.length > 0
          ? { details: detailOutcome.ids.map((id) => ({ id, status: 'created', kind: 'detail_record' })) }
          : {}),
      }, {
        owner: item.replayLeaseOwner,
        detailUnknown: true,
      }).catch(() => false);
      if (!committed) return false;
      await this.finalizeReplayedOutbox(item, 'retry');
      return false;
    }
    // 每个 valid record attempt 都重置 Detail 诊断；无 Detail items 也不能留下旧 unknown。
    const committed = await this.local.outbox.markCommitted(item.id, {
      ...(detailOutcome.ids.length > 0
        ? { details: detailOutcome.ids.map((id) => ({ id, status: 'created', kind: 'detail_record' })) }
        : {}),
    }, {
      owner: item.replayLeaseOwner,
      detailUnknown: false,
      detailFailures: detailOutcome.failures,
    }).catch(() => false);
    if (!committed) return false;

    const permanentDetail = detailOutcome.failures.find((failure) => !failure.retryable);
    const permanentFailure = classified.failure ?? (permanentDetail ? {
      code: permanentDetail.code,
      message: 'Detail 写入永久失败',
      at: this.now(),
      retryable: false,
      disposition: 'permanent',
      stage: 'settle',
    } satisfies OutboxFailureView : null);
    if ((permanentFailures.length > 0 || permanentDetail) && permanentFailure) {
      if (retryableItems.length > 0) {
        const retryRequestId = this.writeRequestId(agentId, retryableItems);
        const retryBody = { ...body, requestId: retryRequestId, items: retryableItems };
        const replacement = await this.local.outbox.replaceWithRetryChild(item.id, {
          id: `ob_${sha256Hex(retryRequestId).slice(0, 40)}`,
          requestId: retryRequestId,
          endpoint: item.endpoint,
          method: item.method,
          body: retryBody,
          createdAt: item.createdAt,
          ...(item.expiresAt !== undefined ? { expiresAt: item.expiresAt } : {}),
          meta: {
            kind: 'record',
            ...(item.meta?.domain ? { domain: item.meta.domain } : {}),
            stagingChunkIds: [...stagingChunkIds],
            ...(item.meta?.extractionIds ? { extractionIds: [...item.meta.extractionIds] } : {}),
            ...(item.meta?.evidence ? { evidence: item.meta.evidence } : {}),
            ...(item.meta?.b1 ? { b1: item.meta.b1 } : {}),
            ...(item.meta?.b1Extraction ? { b1Extraction: item.meta.b1Extraction } : {}),
            ...(capabilityScopeFor(this.client, 'write', retryRequestId, retryBody) ?? {}),
          },
        }, {
          owner: item.replayLeaseOwner,
          now: this.now(),
          error: permanentFailure.code,
          failure: permanentFailure,
        });
        if (replacement.outcome !== 'dead') return false;
        return { outcome: 'dead', failure: replacement.failure ?? permanentFailure };
      }
      return { outcome: 'dead', failure: permanentFailure };
    }

    // 纯 retryable / detail unknown 都保留原 requestId 和原批；只有无失败时才 settled。
    const settled = retryableItems.length === 0
      && detailOutcome.queued === 0 && detailOutcome.failed === 0;
    if (settled) {
      const finalized = await this.finalizeReplayedOutbox(item, 'settled');
      if (await this.canClearSettledReplay(item, finalized)) {
        await this.clearStagingAfterReplay(stagingChunkIds, item.id, {
          excludeExtractionIds: item.meta?.extractionIds ?? [],
        }).catch(() => 0);
      }
    } else {
      await this.finalizeReplayedOutbox(item, 'retry');
    }
    return settled;
  }

  /**
   * 修正检测：同域、同 subject/predicate、不同 object 的新事实，若旧键只有一个当前值，
   * 则把旧记录作为被替代候选；多值（可能是多个合法事实）不自动替代。
   *
   * 只通过 capability `/query` 读取旧记录，不直接访问 core/fleet，也不在本地建第二套索引。
   */
  private async resolveSupersedes(
    candidates: RoutedCandidate[],
    context: CandidateContext,
    warnings: string[],
  ): Promise<Map<number, string[]>> {
    const result = new Map<number, string[]>();
    const client = this.client;
    if (!client || candidates.length === 0) return result;

    interface Group {
      domain: string;
      identity: FactIdentity;
      indexes: number[];
      objects: Set<string>;
      candidateValidFrom: number;
    }
    const groups = new Map<string, Group>();
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]!;
      const identity = factIdentityOf(candidate.content, candidate.kind);
      if (!identity) continue;
      const key = `${candidate.domain}\u0000${identity.subject}\u0000${identity.predicate}`;
      const group = groups.get(key) ?? {
        domain: candidate.domain,
        identity,
        indexes: [],
        objects: new Set<string>(),
        candidateValidFrom: candidate.validFrom ?? this.now(),
      };
      group.indexes.push(index);
      group.objects.add(identity.object);
      groups.set(key, group);
    }

    const now = this.now();
    for (const group of groups.values()) {
      if (group.objects.size > 1) {
        // 同一批候选出现多个 object：可能是多个合法事实，不自动择一替代。
        appendWarnings(warnings, ['supersede_ambiguous_candidates']);
        continue;
      }
      const candidateObject = group.identity.object;
      const query = `${group.identity.subject} ${group.identity.predicate}`.trim().slice(0, 2000);
      if (query.length === 0) continue;
      let records: Record<string, unknown>[];
      try {
        const response = await client.query<Record<string, unknown>>({
          actor: { type: 'agent', agentId: context.agentId },
          query,
          types: ['fact', 'preference'],
          domains: [group.domain],
          filters: { entity: group.identity.subject },
          limit: 50,
          offset: 0,
          includeHistory: false,
        });
        records = Array.isArray(response.data?.records)
          ? response.data.records.filter(isObject)
          : [];
      } catch {
        appendWarnings(warnings, ['supersede_lookup_failed']);
        continue;
      }

      const active: Array<{ id: string; object: string }> = [];
      for (const record of records) {
        if (typeof record.id !== 'string' || record.id.length === 0) continue;
        if (typeof record.domain === 'string' && record.domain !== group.domain) continue;
        if (!recordIsCurrent(record, now)) continue;
        if (!mayAutoSupersede(record, context.agentId)) continue;
        const recordValidFrom = typeof record.validFrom === 'number' ? record.validFrom : 0;
        // 后写的旧时间事实（回填）不能反向替代更晚的当前值。
        if (group.candidateValidFrom < recordValidFrom) continue;
        const identity = factIdentityOfRecord(record);
        if (!identity) continue;
        if (identity.subject !== group.identity.subject || identity.predicate !== group.identity.predicate) continue;
        active.push({ id: record.id, object: identity.object });
      }
      if (active.length === 0) continue;

      const objects = new Set(active.map((entry) => entry.object));
      let targets: string[] = [];
      if (objects.size === 1 && !objects.has(candidateObject)) {
        // 唯一旧值 → 新值视为明确修正。
        targets = active.map((entry) => entry.id);
      } else if (objects.has(candidateObject)) {
        // 新值已存在（写入重试）：只关闭唯一一个不同的旧值。
        const others = [...objects].filter((object) => object !== candidateObject);
        if (others.length === 1) {
          targets = active
            .filter((entry) => entry.object === others[0])
            .map((entry) => entry.id);
        } else if (others.length > 1) {
          appendWarnings(warnings, ['supersede_ambiguous_existing_values']);
        }
      } else {
        // 同键已有多个不同当前值：不自动选边。
        appendWarnings(warnings, ['supersede_ambiguous_existing_values']);
      }
      const uniqueTargets = [...new Set(targets)].slice(0, 16);
      if (uniqueTargets.length === 0) continue;
      for (const index of group.indexes) result.set(index, uniqueTargets);
      appendWarnings(warnings, ['supersede_detected']);
    }
    return result;
  }

  private cloudKey(): string {
    return this.identity.cloudId ?? 'cl_local';
  }

  private async selectExtractionSource(
    extractor: IngestExtractor,
    allowRemote: boolean,
  ): Promise<InferenceSourceSelection> {
    if (!this.models) {
      if (extractor === 'local' || extractor === 'api') {
        return {
          source: 'heuristic',
          warnings: ['model_unavailable'],
          degraded: true,
          reason: 'model_unavailable',
        };
      }
      return { source: 'heuristic', warnings: [], degraded: false };
    }
    return this.models.selectExtractionSource(extractor, allowRemote);
  }

  private idempotencyCacheKey(key: string): string {
    return `ingest:v1:${this.cloudKey()}:${key}`;
  }

  private idempotencyKeyOf(header: string | null | undefined, bodyRequestId: unknown): string | null {
    const candidate = typeof header === 'string' && header.length > 0 ? header : bodyRequestId;
    if (candidate === undefined || candidate === null || candidate === '') return null;
    if (typeof candidate !== 'string' || !IDEMPOTENCY_KEY_RE.test(candidate)) {
      throw new SidecarSettlementError('invalid_request', 'requestId/Idempotency-Key 格式非法', {
        status: 400,
        details: { field: 'requestId' },
      });
    }
    return candidate;
  }

  private agentIdOf(input: Record<string, unknown>): string {
    if (!isValidAgentId(input.agentId)) {
      throw new SidecarSettlementError('invalid_request', 'agentId 格式非法', {
        status: 400,
        details: { field: 'agentId' },
      });
    }
    if (input.actor !== undefined) {
      if (!isObject(input.actor) || input.actor.type !== 'agent') invalid('actor 只支持 {type:"agent", agentId}');
      if (input.actor.agentId !== input.agentId) invalid('actor.agentId 与顶层 agentId 不一致');
    }
    return input.agentId;
  }

  private threadIdOf(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    if (!isValidThreadId(value)) {
      throw new SidecarSettlementError('invalid_request', 'threadId 格式非法', {
        status: 400,
        details: { field: 'threadId' },
      });
    }
    return value;
  }

  private domainOf(value: unknown): string | null {
    if (value === undefined || value === null) return null;
    const domain = normalizeDomain(value);
    if (domain === null) {
      throw new SidecarSettlementError('domain_invalid', 'domain 非法', {
        status: 400,
        details: { field: 'domain' },
      });
    }
    return domain;
  }

  private deriveThreadId(agentId: string, chunks: RawChunk[]): string {
    const seed = chunks.length > 0
      ? chunks.map((chunk) => `${chunk.messageId ?? ''}:${chunk.contentHash}:${chunk.chunkIndex ?? 0}`).join('\u0000')
      : `empty:${this.now()}`;
    return `th_${sha256Hex(`${agentId}\u0000${seed}`).slice(0, 24)}`;
  }

  private messageIdsOf(chunks: RawChunk[]): string[] {
    return [...new Set(chunks
      .map((chunk) => chunk.messageId)
      .filter((value): value is string => typeof value === 'string' && value.length > 0))].slice(0, 64);
  }

  private explicitEvidence(rawCandidates: unknown, chunks: RawChunk[]): Map<string, CandidateEvidence> {
    const result = new Map<string, CandidateEvidence>();
    if (!Array.isArray(rawCandidates)) return result;
    const chunkIds = new Set(chunks.map((chunk) => chunk.id));
    // provenance 的 64 条展示上限不能截断 100 个 chunk 的证据校验。
    const messageIds = new Set(chunks
      .map((chunk) => chunk.messageId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0));
    for (const raw of rawCandidates) {
      if (!isObject(raw)) continue;
      let normalized: ReturnType<typeof normalizeCandidate>;
      try {
        normalized = normalizeCandidate(raw);
      } catch {
        continue;
      }
      const provenance = isObject(raw.provenance) ? raw.provenance : {};
      const evidence = isObject(raw.evidence) ? raw.evidence : {};
      const hasExplicit = raw.sourceChunkIds !== undefined || raw.sourceMessageIds !== undefined
        || raw.stagingChunkIds !== undefined || raw.messageIds !== undefined
        || provenance.sourceChunkIds !== undefined || provenance.sourceMessageIds !== undefined
        || provenance.stagingChunkIds !== undefined || provenance.messageIds !== undefined
        || Object.keys(evidence).length > 0;
      if (!hasExplicit) continue;
      const requestedChunks = stringEvidence(
        raw.sourceChunkIds ?? raw.stagingChunkIds ?? evidence.stagingChunkIds ?? evidence.chunkIds
          ?? provenance.sourceChunkIds ?? provenance.stagingChunkIds,
      ).filter((id) => chunkIds.has(id));
      const requestedMessages = stringEvidence(
        raw.sourceMessageIds ?? raw.messageIds ?? evidence.messageIds
          ?? provenance.sourceMessageIds ?? provenance.messageIds,
      ).filter((id) => messageIds.has(id));
      const key = candidateEvidenceKey(normalized);
      const previous = result.get(key) ?? { stagingChunkIds: [], messageIds: [] };
      result.set(key, {
        stagingChunkIds: [...new Set([...previous.stagingChunkIds, ...requestedChunks])],
        messageIds: [...new Set([...previous.messageIds, ...requestedMessages])],
      });
    }
    return result;
  }

  private inferredEvidence(candidate: RoutedCandidate, chunks: RawChunk[]): CandidateEvidence {
    if (chunks.length === 1) {
      const chunk = chunks[0]!;
      return {
        stagingChunkIds: [chunk.id],
        messageIds: chunk.messageId ? [chunk.messageId] : [],
      };
    }
    const content = candidate.content;
    const primary = candidate.kind === 'fact'
      ? content.object
      : candidate.kind === 'preference'
        ? content.value
        : candidate.kind === 'observation' || candidate.kind === 'episode'
          ? content.content
          : candidate.kind === 'entity' || candidate.kind === 'skill'
            ? content.name
            : undefined;
    if (typeof primary !== 'string' || primary.trim().length < 2) {
      return { stagingChunkIds: [], messageIds: [] };
    }
    const needle = primary.trim();
    const supporting = chunks.filter((chunk) => chunk.text.includes(needle));
    return {
      stagingChunkIds: supporting.map((chunk) => chunk.id),
      messageIds: this.messageIdsOf(supporting),
    };
  }

  private evidenceForRouted(
    routed: RoutedCandidate[],
    chunks: RawChunk[],
    explicit: Map<string, CandidateEvidence>,
    agentId: string,
  ): Map<string, CandidateEvidence> {
    const result = new Map<string, CandidateEvidence>();
    for (const candidate of routed) {
      const explicitMatch = explicit.get(candidateEvidenceKey(candidate));
      const inferred = explicitMatch ?? this.inferredEvidence(candidate, chunks);
      const existing = result.get(clientItemIdFor(candidate, agentId));
      if (!existing) {
        result.set(clientItemIdFor(candidate, agentId), {
          stagingChunkIds: [...inferred.stagingChunkIds],
          messageIds: [...inferred.messageIds],
        });
      } else {
        existing.stagingChunkIds = [...new Set([...existing.stagingChunkIds, ...inferred.stagingChunkIds])];
        existing.messageIds = [...new Set([...existing.messageIds, ...inferred.messageIds])];
      }
    }
    return result;
  }

  private buildChunks(raw: unknown, context: { agentId: string; b1?: boolean }): RawChunk[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) invalid('chunks 必须是数组', { field: 'chunks' });
    if (raw.length > MAX_INGEST_CHUNKS) {
      throw new SidecarSettlementError('payload_too_large', `chunks 不能超过 ${MAX_INGEST_CHUNKS} 条`, {
        status: 413,
      });
    }

    const chunks: RawChunk[] = [];
    for (const [index, value] of raw.entries()) {
      const input = requireObject(value, `chunks[${index}]`);
      if (typeof input.text !== 'string' || input.text.trim().length === 0) {
        invalid(`chunks[${index}].text 必须是非空字符串`, { field: `chunks[${index}].text` });
      }
      const originalText = input.text;
      if (Buffer.byteLength(originalText, 'utf8') > this.config.limits.maxChunkBytes) {
        throw new SidecarSettlementError('payload_too_large', `chunks[${index}] 超过 maxChunkBytes`, {
          status: 413,
          details: { maxChunkBytes: this.config.limits.maxChunkBytes },
        });
      }
      const role = enumValue(input.role, ROLES, `chunks[${index}].role`, 'user');
      const requestedKind = enumValue(
        input.detailKind,
        DETAIL_KINDS,
        `chunks[${index}].detailKind`,
        role === 'tool' ? 'tool_output' : 'raw_chunk',
      );
      if (role === 'tool' && requestedKind === 'document_slice') {
        invalid(`chunks[${index}] 不能同时是 tool role 与 document_slice`, {
          field: `chunks[${index}].detailKind`,
        });
      }
      // 与 capability/core 的 role↔detailKind 校验保持一致：在写任何记录前拒绝矛盾组合，
      // 避免先提交 MemoryRecord 后才永久 422。
      if (requestedKind === 'tool_output' && role !== 'tool') {
        invalid(`chunks[${index}] 的 tool_output 只能用于 tool role`, {
          field: `chunks[${index}].detailKind`,
        });
      }
      const detailKind: RuntimeDetailKind = role === 'tool' ? 'tool_output' : requestedKind;
      const retentionClass: DetailRetentionClass = detailKind === 'tool_output'
        ? 'tool_output'
        : detailKind === 'document_slice' ? 'document_slice' : 'conversation';
      if (input.retentionClass !== undefined && input.retentionClass !== retentionClass) {
        invalid(`chunks[${index}].retentionClass 必须由 role/detailKind 决定，且普通 ingest 不允许 pinned`, {
          field: `chunks[${index}].retentionClass`,
        });
      }
      const mime = enumValue(input.mime, MIMES, `chunks[${index}].mime`, 'text/plain');
      const hostAt = context.b1 === true
        ? (typeof input.at === 'number' && Number.isFinite(input.at) && input.at > 0 ? input.at : undefined)
        : optionalPositiveNumber(input.at, `chunks[${index}].at`);
      const at = hostAt ?? this.now();
      const atValid = typeof hostAt === 'number' && Number.isFinite(hostAt) && hostAt > 0;
      const visibleChars = input.transcriptVisibleChars === undefined
        ? undefined
        : optionalNonNegativeInt(input.transcriptVisibleChars, `chunks[${index}].transcriptVisibleChars`);
      const transcriptTruncated = input.transcriptTruncated === undefined
        ? undefined
        : optionalBoolean(input.transcriptTruncated, `chunks[${index}].transcriptTruncated`);
      const wireSourceChunkId = typeof input.sourceChunkId === 'string' ? input.sourceChunkId : undefined;
      // 调用方 hash 仍校验其输入文本；之后只保留/发送脱敏文本及其新 hash。
      this.contentHashOf(input.contentHash, sha256Hex(originalText), index);
      const redacted = redactText(originalText);
      const text = redacted.text;
      const contentHash = sha256Hex(text);
      const priorRedaction = isObject(input.redaction) && typeof input.redaction.applied === 'boolean'
        ? {
          applied: input.redaction.applied,
          rules: safeRedactionRules(input.redaction.rules),
        }
        : { applied: false, rules: [] as string[] };
      const rules = [...priorRedaction.rules];
      if (redacted.redacted && !rules.includes('builtin_secret')) rules.push('builtin_secret');
      const redaction = { applied: priorRedaction.applied || redacted.redacted, rules };
      const rawMessageId = optionalText(input.messageId, `chunks[${index}].messageId`, 200);
      const messageId = rawMessageId === undefined ? undefined : redactText(rawMessageId).text;
      const turn = optionalNonNegativeInt(input.turn, `chunks[${index}].turn`);
      const chunkIndex = optionalNonNegativeInt(input.chunkIndex, `chunks[${index}].chunkIndex`);
      const id = typeof input.id === 'string' && RAW_CHUNK_ID_RE.test(input.id)
        ? input.id
        : `rc_${sha256Hex([
          context.agentId,
          contentHash,
          chunkIndex ?? -1,
          messageId ?? '',
        ].join('\u0000')).slice(0, 32)}`;
      const expiresAt = optionalPositiveNumber(input.expiresAt, `chunks[${index}].expiresAt`)
        ?? nowPlusHours(this.now(), this.config.detail.stagingHours);

      chunks.push({
        schema: 1,
        id,
        // 真实 threadId 在 stageChunks 前由 deriveThreadId 提供；此处占位，
        // stageChunks 会按最终 threadId 重写。
        threadId: '',
        agentId: context.agentId,
        hostId: this.identity.hostId ?? 'h_local',
        role,
        detailKind,
        retentionClass,
        text,
        mime,
        at,
        ...(messageId !== undefined ? { messageId } : {}),
        ...(turn !== undefined ? { turn } : {}),
        ...(chunkIndex !== undefined ? { chunkIndex } : {}),
        contentHash,
        redaction,
        expiresAt,
        ...(wireSourceChunkId !== undefined ? { sourceChunkId: wireSourceChunkId } : {}),
        atValid,
        ...(visibleChars !== undefined ? { transcriptVisibleChars: visibleChars } : {}),
        ...(transcriptTruncated !== undefined ? { transcriptTruncated } : {}),
      });
    }
    return chunks;
  }

  private contentHashOf(value: unknown, actual: string, index: number): string {
    if (value === undefined || value === null) return actual;
    if (typeof value !== 'string') invalid(`chunks[${index}].contentHash 必须是字符串`);
    const normalized = value.startsWith('sha256:') ? value.slice('sha256:'.length) : value;
    if (!/^[a-f0-9]{64}$/i.test(normalized)) invalid(`chunks[${index}].contentHash 必须是 sha256`);
    if (normalized.toLowerCase() !== actual) {
      throw new SidecarSettlementError('content_hash_mismatch', `chunks[${index}] 的 contentHash 与文本不一致`, {
        status: 400,
      });
    }
    return actual;
  }

  /**
   * 写本地 staging（非权威）。同 thread/message/contentHash 复用已有 id；
   * 写失败只 warning，不阻断记录沉降；成功沉降后由调用方删除。
   */
  private async stageChunks({
    agentId,
    threadId,
    chunks,
    warnings,
  }: {
    agentId: string;
    threadId: string;
    chunks: RawChunk[];
    warnings: string[];
  }): Promise<string[]> {
    if (chunks.length === 0) return [];
    const cloudId = this.cloudKey();
    const existing = await this.local.store.listStagingChunks({ cloudId, agentId, threadId });
    const byMessage = new Map<string, RawChunk>();
    for (const chunk of existing) {
      if (typeof chunk.messageId === 'string' && chunk.messageId.length > 0) {
        byMessage.set(`${chunk.messageId}\u0000${chunk.chunkIndex ?? -1}`, chunk);
      }
    }

    const ids: string[] = [];
    for (const source of chunks) {
      this.lifecycle?.assertAccepting('ingest.staging.chunk');
      const chunk: RawChunk = { ...source, threadId };
      if (chunk.messageId) {
        const previous = byMessage.get(`${chunk.messageId}\u0000${chunk.chunkIndex ?? -1}`);
        if (previous && previous.contentHash === chunk.contentHash) {
          ids.push(previous.id);
          continue;
        }
      }
      try {
        const stored = await this.local.putStagingChunk(cloudId, chunk);
        if (this.lifecycle && !this.lifecycle.acceptsWork()) {
          // 写盘期间 drain 开始：只撤销本次新建的 chunk；duplicate 指向既有 staging，必须保留。
          if (!stored.duplicate) await this.local.clearStaging([stored.chunk.id]).catch(() => 0);
          this.lifecycle.assertAccepting('ingest.staging.chunk.settled');
        }
        ids.push(stored.chunk.id);
        if (stored.duplicate) appendWarnings(warnings, ['duplicate_staging_chunk']);
      } catch (error) {
        if (error instanceof SidecarSettlementError) throw error;
        if ((error as { code?: string })?.code === 'content_hash_mismatch') {
          throw new SidecarSettlementError('content_hash_mismatch', '相同内容哈希对应了不同文本', {
            status: 400,
          });
        }
        throw new SidecarSettlementError('staging_write_failed', '所需 staging 未能持久化', {
          status: 503,
          retryable: true,
        });
      }
    }
    return ids;
  }

  private async assertStagingComplete(
    chunks: RawChunk[],
    stagingChunkIds: string[],
    requireEvidence: boolean,
  ): Promise<void> {
    const persisted = await this.stagedChunksFor(stagingChunkIds);
    if (persisted.length !== chunks.length || persisted.length !== stagingChunkIds.length
      || (requireEvidence && chunks.length === 0)) {
      throw new SidecarSettlementError('staging_write_failed', 'pending 所需的 staging 未完整持久化', {
        status: 503,
        retryable: true,
      });
    }
  }

  private async stagedChunksFor(ids: readonly string[]): Promise<RawChunk[]> {
    const chunks: RawChunk[] = [];
    for (const id of ids.slice(0, MAX_INGEST_CHUNKS)) {
      const chunk = await this.local.store.getStagingChunk(id);
      if (chunk) chunks.push(chunk);
    }
    return chunks.sort((a, b) => a.at - b.at || (a.chunkIndex ?? 0) - (b.chunkIndex ?? 0));
  }

  /** 续租必须沿用取得时的 lease 时长与 owner，禁止回落到 60s 默认值。 */
  private renewReplayLease(item: OutboxItem): Promise<boolean> {
    return this.local.outbox.renewReplayLease(item.id, {
      owner: item.replayLeaseOwner,
      leaseMs: item.replayLeaseMs,
      now: this.now(),
    });
  }

  /** settled 清理前再次确认同一活动项/owner/lease，旧 attempt 或收口失败不得删除证据。 */
  private async canClearSettledReplay(item: OutboxItem, finalized: boolean): Promise<boolean> {
    if (!finalized) return false;
    const active = await this.local.outbox.get(item.id);
    if (!active || active.replayLeaseOwner !== item.replayLeaseOwner) return false;
    if (item.replayLeaseOwner === undefined) return true;
    return typeof active.replayLeaseUntil === 'number' && active.replayLeaseUntil > this.now();
  }

  /** 重放结果收口入口：与 completeExtraction 共享 chain，避免 pending/completed 读改写竞态。 */
  async finalizeReplayedOutbox(
    item: OutboxItem,
    outcome: OutboxReplayCompletion = 'settled',
  ): Promise<boolean> {
    return this.chain(() => this.finalizeReplayedItem(item, outcome));
  }

  /** 已在 ingest chain 内（如 putStagingChunk 依赖淘汰）时直接收口，不能再进入 chain。 */
  private finalizeReplayedItemDirect(
    item: OutboxItem,
    outcome: OutboxReplayCompletion,
  ): Promise<boolean> {
    return this.finalizeReplayedItem(item, outcome);
  }

  private async finalizeReplayedItem(
    item: OutboxItem,
    outcome: OutboxReplayCompletion,
  ): Promise<boolean> {
    await this.retryPendingDeletionStagingCleanup().catch(() => 0);
    const generation = this.stopGeneration;
    if (this.stopped || (this.lifecycle && !this.lifecycle.acceptsWork())) {
      const marker = await this.local.outbox.markNeedsFinalize(item.id, true, {
        outcome,
        owner: item.replayLeaseOwner,
        item,
      }).catch(() => null);
      this.failed += 1;
      this.degraded = true;
      if (!this.lastError || isFinalizeError(this.lastError.code)) {
        this.lastError = nowView(
          this.now(),
          marker?.exhausted ? 'finalize_exhausted' : 'finalize_failed',
          '进程停止时保留待收口 marker',
        );
      }
      await this.refreshFinalizeState();
      return false;
    }
    let cleanupFailed = false;
    try {
      await this.finalizeReplayedExtractionsUnlocked(item, outcome, generation);
      const cleared = await this.local.outbox.clearFinalizeMarker(item.id, {
        owner: item.replayLeaseOwner,
      });
      if (!cleared) {
        cleanupFailed = true;
        throw new Error('finalize_marker_cleanup_failed');
      }
      await this.refreshFinalizeState();
      return true;
    } catch {
      const marker = await this.local.outbox.markNeedsFinalize(item.id, true, {
        outcome,
        owner: item.replayLeaseOwner,
        item,
      }).catch(() => null);
      this.degraded = true;
      this.failed += 1;
      this.lastError = nowView(
        this.now(),
        cleanupFailed
          ? 'finalize_cleanup_failed'
          : marker?.exhausted ? 'finalize_exhausted' : 'finalize_failed',
        cleanupFailed
          ? 'extraction 已收口但 marker 清理失败，保留重试'
          : marker?.exhausted
            ? 'extraction 收口多次失败，等待重启或维护扫描'
            : 'extraction 收口失败，等待重试',
      );
      await this.refreshFinalizeState();
      return false;
    }
  }

  /** 每次失败/成功都重新扫描 marker，独立计算 pending/exhausted 与 timer。 */
  private async refreshFinalizeState(): Promise<void> {
    const pending = await this.local.outbox.listNeedsFinalize().catch(() => null);
    if (!pending) return;
    this.finalizePending = pending.length;
    this.finalizeExhausted = pending.filter((entry) => entry.exhausted).length;
    if (pending.length === 0) {
      this.clearFinalizeRetryTimer();
      if (this.lastError && isFinalizeError(this.lastError.code)) this.lastError = null;
      const outbox = await this.local.outbox.stats().catch(() => null);
      if (outbox?.items === 0 && this.lastError === null) this.degraded = false;
      return;
    }
    this.degraded = true;
    const exhausted = pending.every((entry) => entry.exhausted);
    if (exhausted) {
      this.clearFinalizeRetryTimer();
      if (!this.lastError || this.lastError.code === 'finalize_failed') {
        this.lastError = nowView(this.now(), 'finalize_exhausted', 'extraction 收口多次失败，等待维护扫描');
      }
      return;
    }
    this.scheduleFinalizeRetry(pending);
  }

  /** 重启/后台有界重试：读取持久化的 needsFinalize 项继续收口。 */
  async reconcileReplayFinalizations(): Promise<number> {
    // drain/dormant 期间不重试收口：marker 已持久化，恢复后再执行。
    if (this.stopped || (this.lifecycle && !this.lifecycle.acceptsWork())) return 0;
    const pending = await this.local.outbox.listNeedsFinalize();
    this.finalizePending = pending.length;
    this.finalizeExhausted = pending.filter((entry) => entry.exhausted).length;
    if (pending.length === 0) {
      await this.refreshFinalizeState();
      return 0;
    }
    let finalized = 0;
    for (const entry of pending) {
      await this.finalizeReplayedOutbox(entry.item, entry.outcome);
      finalized += 1;
    }
    await this.refreshFinalizeState();
    return finalized;
  }

  private scheduleFinalizeRetry(pending: readonly OutboxFinalizeMarker[]): void {
    if (this.stopped || this.finalizeRetryTimer) return;
    const retryable = pending.filter((entry) => !entry.exhausted);
    if (retryable.length === 0) return;
    const minAttempts = Math.min(...retryable.map((entry) => entry.attempts));
    const delay = Math.min(5_000, 100 * 2 ** Math.max(0, Math.min(2, minAttempts - 1)));
    const timer = setTimeout(() => {
      this.finalizeRetryTimer = null;
      void this.reconcileReplayFinalizations().catch(() => undefined);
    }, delay);
    timer.unref?.();
    this.finalizeRetryTimer = timer;
  }

  /**
   * 按所有必需 outbox 依赖的真实状态收口 extraction：
   * - 合并 committed records/detailIds/warnings；
   * - 任一依赖 dead/failed 则 failed；
   * - 仍有 retry/活动依赖则 pending，但已完成状态绝不因旧尝试回退为 pending。
   */
  private async finalizeReplayedExtractionsUnlocked(
    item: OutboxItem,
    outcome: OutboxReplayCompletion,
    generation: number,
  ): Promise<void> {
    const extractionIds = item.meta?.extractionIds ?? [];
    if (extractionIds.length === 0) return;
    const [active, dead] = await Promise.all([
      this.local.outbox.list(),
      this.local.outbox.listDead(),
    ]);
    const current = await this.local.outbox.get(item.id)
      ?? await this.local.outbox.getDead(item.id)
      ?? item;
    if (item.replayLeaseOwner !== undefined
      && current.replayLeaseOwner !== item.replayLeaseOwner) {
      return;
    }
    for (const extractionId of extractionIds) {
        const key = this.extractionCacheKey(extractionId);
        const stored = await this.local.cache.get<StoredExtraction>(key);
        if (!stored || stored.expiresAt <= this.now()) continue;

        const dependencyIds = new Set<string>(stored.outboxIds ?? []);
        for (const entry of [...active, ...dead]) {
          if (entry.meta?.extractionIds?.includes(extractionId)) dependencyIds.add(entry.id);
        }
        dependencyIds.add(current.id);

        // active 优先；同 id 的旧 dead 副本不得覆盖新 attempt。当前成功 attempt
        // 即使 cleanup 已留下 dead 副本，也不能被算作失败依赖。
        const activeById = new Map(active.map((entry) => [entry.id, entry]));
        const deadById = new Map(dead.map((entry) => [entry.id, entry]));
        const effective = new Map<string, { item: OutboxItem; dead: boolean; current: boolean }>();
        for (const id of dependencyIds) {
          if (id === current.id) {
            if (outcome === 'settled') {
              effective.set(id, { item: current, dead: false, current: true });
            } else {
              const activeEntry = activeById.get(id);
              if (activeEntry) {
                effective.set(id, { item: activeEntry, dead: false, current: true });
              } else {
                const deadEntry = deadById.get(id);
                if (deadEntry) effective.set(id, { item: deadEntry, dead: true, current: true });
              }
            }
            continue;
          }
          const activeEntry = activeById.get(id);
          if (activeEntry) {
            effective.set(id, { item: activeEntry, dead: false, current: false });
            continue;
          }
          const deadEntry = deadById.get(id);
          if (deadEntry) effective.set(id, { item: deadEntry, dead: true, current: false });
        }

        const sources = new Map<string, OutboxItem>();
        for (const [id, entry] of effective) sources.set(id, entry.item);
        if (item.committed) {
          sources.set(item.id, {
            ...(sources.get(item.id) ?? item),
            committed: mergeCommittedSources(sources.get(item.id)?.committed, item.committed),
          });
        }
        const otherActive = [...effective.values()].filter((entry) =>
          !entry.current && !entry.dead);
        const deadDeps = [...effective.values()].filter((entry) =>
          !(entry.current && outcome === 'settled') && entry.dead);
        const hasDead = deadDeps.length > 0 || outcome === 'dead';
        const hasActive = outcome === 'retry' || otherActive.length > 0;

        // current 是刚完成 markCommitted 后的磁盘状态；旧 leased snapshot 不得覆盖新 valid attempt。
        const detailUnknown = current.detailUnknown === true;
        const validDetailRecovery = current.detailUnknown === false && stored.status === 'pending';
        const permanentDetailFailure = !detailUnknown && (
          (!validDetailRecovery && hasPermanentDetailFailure(stored))
          || [...sources.values()].some((source) =>
            source.detailFailures?.some((failure) => failure.retryable === false)));
        const permanentRecordFailure = (stored.permanentFailures?.length ?? 0) > 0;
        let status: StoredExtraction['status'];
        if (stored.status === 'completed') status = 'completed';
        else if (permanentRecordFailure) status = 'failed';
        // dead 是更高优先级终态，任何 current.detailUnknown 都不得覆盖。
        else if (hasDead || permanentDetailFailure) status = 'failed';
        else if (stored.status === 'failed') status = 'failed';
        else if (hasActive) status = 'pending';
        else if (detailUnknown) status = stored.status; // 无 active 时不产生新的 unknown 转移。
        else status = 'completed';

        const records = new Map<string, IngestRecordView>();
        for (const record of stored.records) records.set(record.id, { ...record });
        const detailIds = new Set(stored.detailIds);
        const detailFailures = new Map<string, { code: string; retryable: boolean }>();
        if (!detailUnknown && !validDetailRecovery) {
          for (const failure of stored.detailFailures ?? []) {
            detailFailures.set(`${failure.code}\u0000${failure.retryable}`, { ...failure });
          }
        }
        const warnings = new Set(sanitizeUnknownDetailWarnings(
          stored.warnings,
          detailUnknown || validDetailRecovery,
        ));
        for (const source of sources.values()) {
          if (!detailUnknown) {
            for (const failure of source.detailFailures ?? []) {
              detailFailures.set(`${failure.code}\u0000${failure.retryable}`, { ...failure });
            }
          }
          for (const record of source.committed?.records ?? []) {
            if (typeof record.id !== 'string' || record.id.length === 0) continue;
            const previous = records.get(record.id);
            records.set(record.id, {
              ...(previous ?? {}),
              id: record.id,
              ...(record.clientItemId ? { clientItemId: record.clientItemId } : {}),
              kind: record.kind ?? previous?.kind ?? 'observation',
              domain: record.domain ?? previous?.domain ?? stored.domain ?? '',
              ...(record.status ? { status: record.status } : {}),
              ...(record.status === 'duplicate' ? { duplicate: true } : {}),
            });
          }
          for (const detail of source.committed?.details ?? []) {
            if (typeof detail.id === 'string' && detail.id.length > 0) detailIds.add(detail.id);
          }
        }
        if (status === 'pending') warnings.add('replay_dependency_pending');
        else warnings.delete('replay_dependency_pending');
        if (hasDead) warnings.add('replay_dead_dependency');
        else warnings.delete('replay_dead_dependency');
        const realWarnings = [...warnings].filter((warning) =>
          warning !== 'replay_dependency_pending' && warning !== 'replay_dead_dependency');
        const permanentFailures = new Map<string, PermanentFailure>();
        for (const failure of stored.permanentFailures ?? []) {
          permanentFailures.set(failure.code, { code: failure.code, retryable: false });
        }
        const failedDependencies = [
          ...(outcome === 'dead' ? [{ item: current, dead: true, current: true }] : []),
          ...deadDeps,
        ];
        if (!detailUnknown) {
          for (const dependency of failedDependencies) {
            const code = dependency.item.lastFailure?.code ?? dependency.item.error;
            if (typeof code === 'string' && code.length > 0) {
              permanentFailures.set(code, { code, retryable: false });
            }
          }
        }
        if (permanentFailures.has('scope_guard_incomplete')) {
          warnings.add('scope_guard_incomplete');
        }

        const ttlMs = stored.expiresAt - this.now();
        // stop/drain 后已执行中的 finalize 不得再写/删 cache；留下 marker 供恢复重试。
        if (this.stopped || generation !== this.stopGeneration
          || (this.lifecycle && !this.lifecycle.acceptsWork())) {
          throw new Error('finalize_interrupted_by_stop');
        }
        if (ttlMs <= 0) {
          await this.local.cache.delete(key);
          continue;
        }
        const nextStored: StoredExtraction = {
          ...stored,
          status,
          records: [...records.values()],
          detailIds: [...detailIds],
          warnings: [...warnings],
          // unknown/valid recovery 都清除旧值；valid 当前若确有新 permanent，则保留当前诊断。
          ...(detailUnknown || (validDetailRecovery && detailFailures.size === 0)
            ? { detailFailures: [] }
            : detailFailures.size > 0 ? { detailFailures: [...detailFailures.values()] } : {}),
          ...(permanentFailures.size > 0
            ? { permanentFailures: [...permanentFailures.values()] }
            : {}),
          degraded: status !== 'completed' || (stored.degraded && realWarnings.length > 0),
          outboxIds: [...dependencyIds],
        };
        await this.local.cache.set<StoredExtraction>(key, nextStored, { ttlMs });
        if (status === 'failed') {
          const failureCodes = new Set(permanentFailures.keys());
          if (failureCodes.has('scope_guard_incomplete')) {
            this.recordExtractionBatch(nextStored, 'scope_guard_incomplete');
          } else if (failureCodes.has('deleted_target_skipped')) {
            this.recordExtractionBatch(nextStored, 'deleted_target_skipped');
          }
        }
    }
  }

  /** 把 outbox 项与 extraction store 双向关联；不依赖 staging，candidate-only ingest 也适用。 */
  private async linkExtractionToOutbox(
    stagingChunkIds: readonly string[],
    extractionId: string,
  ): Promise<void> {
    const wanted = new Set(stagingChunkIds);
    const outboxIds = new Set<string>();
    try {
      for (const item of await this.local.outbox.list()) {
        const linkedByMeta = item.meta?.extractionIds?.includes(extractionId) === true;
        const linkedByStaging = wanted.size > 0
          && (item.meta?.stagingChunkIds ?? []).some((id) => wanted.has(id));
        if (!linkedByMeta && !linkedByStaging) continue;
        await this.local.outbox.linkExtraction(item.id, extractionId);
        outboxIds.add(item.id);
      }
      const key = this.extractionCacheKey(extractionId);
      const stored = await this.local.cache.get<StoredExtraction>(key);
      if (!stored) return;
      const merged = [...new Set([...(stored.outboxIds ?? []), ...outboxIds])];
      if (merged.length === (stored.outboxIds ?? []).length) return;
      const ttlMs = stored.expiresAt - this.now();
      if (ttlMs <= 0) return;
      await this.local.cache.set(key, { ...stored, outboxIds: merged }, { ttlMs });
    } catch {
      // 关联失败只影响后续清理时机，不影响已持久化工作。
    }
  }

  /** 仍在活动 outbox/pending extraction 依赖中的 staging 证据。 */
  private async stagingIdsInUse({
    excludeOutboxId,
    excludeExtractionIds = [],
  }: {
    excludeOutboxId?: string;
    excludeExtractionIds?: readonly string[];
  } = {}): Promise<Set<string>> {
    const inUse = new Set<string>();
    const outboxHostRef = this.local.outbox as unknown as OutboxHost;
    const rawActiveOutboxItems = await outboxHostRef.exclusive(() => outboxHostRef.readRawItems(outboxHostRef.root));
    for (const entry of rawActiveOutboxItems) {
      if (entry.id === excludeOutboxId) continue;
      for (const id of entry.meta?.stagingChunkIds ?? []) inUse.add(id);
      for (const evidence of Object.values(entry.meta?.evidence ?? {})) {
        for (const id of evidence.stagingChunkIds ?? []) inUse.add(id);
      }
    }
    const excluded = new Set(excludeExtractionIds);
    const extractions = await this.local.cache.list<StoredExtraction>('extraction:v1:');
    for (const { value } of extractions) {
      // §3.3：只有 pending extraction 钉 staging；failed/completed 不保护。
      if (!value || value.status !== 'pending' || excluded.has(value.id)) continue;
      for (const id of value.stagingChunkIds ?? []) inUse.add(id);
    }
    return inUse;
  }

  private async clearStaging(
    ids: readonly string[],
    warnings: string[],
    options: { excludeExtractionIds?: readonly string[] } = {},
  ): Promise<void> {
    try {
      const inUse = await this.stagingIdsInUse({
        ...(options.excludeExtractionIds ? { excludeExtractionIds: options.excludeExtractionIds } : {}),
      });
      const removable = [...new Set(ids.filter((id) => !inUse.has(id)))];
      if (removable.length === 0) return;
      await this.local.clearStaging(removable);
    } catch {
      appendWarnings(warnings, ['staging_cleanup_failed']);
    }
  }

  /** record/detail 共享证据只有在所有活动 outbox/extraction 依赖结束后才能清理。 */
  private async clearStagingAfterReplay(
    ids: readonly string[],
    excludeItemId: string,
    options: { excludeExtractionIds?: readonly string[]; warnings?: string[] } = {},
  ): Promise<void> {
    try {
      for (const extractionId of options.excludeExtractionIds ?? []) {
        const extraction = await this.loadExtraction(extractionId);
        if (extraction?.status === 'failed') return;
      }
      const inUse = await this.stagingIdsInUse({
        excludeOutboxId: excludeItemId,
        ...(options.excludeExtractionIds ? { excludeExtractionIds: options.excludeExtractionIds } : {}),
      });
      const removable = [...new Set(ids.filter((id) => !inUse.has(id)))];
      if (removable.length > 0) await this.local.clearStaging(removable);
    } catch {
      if (options.warnings) appendWarnings(options.warnings, ['staging_cleanup_failed']);
    }
  }

  private async confirmDetail(
    id: string,
    item: CapabilityDetailWriteItem,
    actor: { type: 'agent'; agentId: string; displayName?: string },
  ): Promise<CapabilityDetailRecord> {
    const response = await this.client!.detailGet({
      actor,
      id,
      includeText: false,
      maxBytes: 1,
      ...(item.threadId ? { threadId: item.threadId } : {}),
    });
    const detail = isObject(response.data) && isObject(response.data.detail)
      ? response.data.detail as CapabilityDetailRecord
      : null;
    if (!detail) {
      throw new CapabilityClientError('detail_confirmation_failed', 'Detail 写入后权威回读为空', {
        status: 502,
        retryable: true,
      });
    }
    const recordIds = Array.isArray(detail.recordIds) ? detail.recordIds : [];
    const expired = typeof detail.expiresAt === 'number' && detail.expiresAt > 0 && detail.expiresAt <= this.now();
    const available = detail.deletedAt === undefined || detail.deletedAt === null
      ? !expired && (!Array.isArray(detail.availability) || detail.availability.includes('available'))
      : false;
    const expectedHash = item.contentHash ?? `sha256:${sha256Hex(item.text)}`;
    if (detail.domain !== item.domain
      || detail.detailKind !== item.detailKind
      || (typeof detail.contentHash === 'string' && detail.contentHash !== expectedHash)
      || !item.recordIds.every((recordId) => recordIds.includes(recordId))
      || !available) {
      throw new CapabilityClientError('detail_association_mismatch', 'Detail 权威关联与本次证据不一致', {
        status: 409,
        retryable: false,
        details: { id },
      });
    }
    return detail;
  }

  /**
   * 记录写入成功后写 DetailRecord：
   * - 每个目标 domain 一份（同一文本跨域复制，contentHash 相同、ID 不同）；
   * - `recordIds` 只链接同域、已确认写入的记录；没有可链接记录时不写；
   * - 失败项进入 outbox（`/detail`），不丢记录、不把 staging 当权威；
   * - 成功写/复用后缓存只读详情，供离线展开。
   */
  private async settleDetails({
    chunks,
    records,
    threadId,
    context,
    warnings,
    extractionIds = [],
    touchLease,
  }: {
    chunks: RawChunk[];
    records: IngestRecordView[];
    threadId: string;
    context: CandidateContext;
    warnings: string[];
    extractionIds?: readonly string[];
    touchLease?: () => Promise<void>;
  }): Promise<DetailSettlementOutcome> {
    const linked = records.filter((record) => typeof record.id === 'string' && record.id.length > 0);
    if (chunks.length === 0 || linked.length === 0) {
      return {
        ids: [], unknown: false, written: 0, duplicates: 0, queued: 0, failed: 0,
        warnings: [], queuedRequestIds: [], failures: [],
      };
    }
    interface DomainChunkEntry {
      chunk: RawChunk;
      recordIds: string[];
      spans: Array<Record<string, unknown>>;
      evidenceRefs: Array<Record<string, unknown>>;
    }
    const byDomain = new Map<string, Map<string, DomainChunkEntry>>();
    let unresolved = false;
    const b1Enabled = context.b1?.releaseGate === true;
    for (const record of linked) {
      const domain = record.domain || context.agentId;
      const evidence = record.clientItemId
        ? context.evidenceByClientItemId?.get(record.clientItemId)
        : undefined;
      const fallback = !evidence && chunks.length === 1
        ? {
          stagingChunkIds: [chunks[0]!.id],
          messageIds: chunks[0]!.messageId ? [chunks[0]!.messageId] : [],
        }
        : evidence;
      const chunkIds = new Set(fallback?.stagingChunkIds ?? []);
      const messageIds = new Set(fallback?.messageIds ?? []);
      const supporting = chunks.filter((chunk) => chunkIds.has(chunk.id)
        || (chunk.messageId !== undefined && messageIds.has(chunk.messageId))
        || (b1Enabled && (fallback?.b1Evidence ?? []).some((entry) => entry.sourceChunkId === chunk.sourceChunkId)));
      if (supporting.length === 0) {
        unresolved = true;
        continue;
      }
      const domainChunks = byDomain.get(domain) ?? new Map<string, DomainChunkEntry>();
      for (const chunk of supporting) {
        const entry = domainChunks.get(chunk.id) ?? {
          chunk,
          recordIds: [],
          spans: [],
          evidenceRefs: [],
        };
        if (!entry.recordIds.includes(record.id)) entry.recordIds.push(record.id);
        if (b1Enabled && chunk.sourceChunkId) {
          const matching = (fallback?.b1Evidence ?? []).filter((value) => value.sourceChunkId === chunk.sourceChunkId);
          for (const evidenceMeta of matching) {
            if (evidenceMeta.quoteKind === 'quote' && evidenceMeta.verification === 'verified') {
              const span = {
                recordId: record.id,
                sourceChunkId: evidenceMeta.sourceChunkId,
                messageId: evidenceMeta.messageId,
                role: evidenceMeta.role,
                spanStart: evidenceMeta.spanStart,
                spanEnd: evidenceMeta.spanEnd,
                quoteLength: evidenceMeta.quoteLength,
                quoteHash: evidenceMeta.quoteHash,
                normalizationVersion: evidenceMeta.normalizationVersion,
                unicodeVersion: evidenceMeta.unicodeVersion,
              };
              if (!entry.spans.some((existing) => canonicalJson(existing) === canonicalJson(span))) {
                entry.spans.push(span);
              }
              const ref = {
                recordId: record.id,
                sourceChunkId: evidenceMeta.sourceChunkId,
                messageId: evidenceMeta.messageId,
                role: evidenceMeta.role,
                quoteHash: evidenceMeta.quoteHash,
                quoteLength: evidenceMeta.quoteLength,
              };
              if (!entry.evidenceRefs.some((existing) => canonicalJson(existing) === canonicalJson(ref))) {
                entry.evidenceRefs.push(ref);
              }
            }
          }
        }
        domainChunks.set(chunk.id, entry);
      }
      byDomain.set(domain, domainChunks);
    }
    if (unresolved) appendWarnings(warnings, ['detail_evidence_unresolved']);

    const b1DetailIdentity = b1Enabled ? await this.resolveB1WriteIdentity() : null;
    const items: CapabilityDetailWriteItem[] = [];
    const detailChunkIds = new Map<string, string>();
    let oversized = 0;
    for (const [domain, domainChunks] of byDomain) {
      for (const { chunk, recordIds, spans, evidenceRefs } of domainChunks.values()) {
        if (recordIds.length > MAX_DETAIL_RECORD_IDS) {
          // core/capability 的上限是 200；超限必须显式失败，不能静默截断关联。
          oversized += 1;
          appendWarnings(warnings, ['detail_record_ids_exceeded']);
          continue;
        }
        const redacted = redactText(chunk.text);
        const rules = [...chunk.redaction.rules];
        if (redacted.redacted && !rules.includes('builtin_secret')) rules.push('builtin_secret');
        const detailKind = chunk.detailKind ?? (chunk.role === 'tool' ? 'tool_output' : 'raw_chunk');
        const retentionClass = chunk.retentionClass ?? (detailKind === 'tool_output'
          ? 'tool_output'
          : detailKind === 'document_slice' ? 'document_slice' : 'conversation');
        const expiresAt = retentionClass === 'pinned'
          ? 0
          : this.now() + DETAIL_RETENTION_DAYS[retentionClass] * DAY_MS;
        const clientItemId = detailClientItemId(domain, chunk);
        detailChunkIds.set(clientItemId, chunk.id);
        const b1Detail = b1Enabled && chunk.sourceChunkId
          && (chunk.role === 'user' || chunk.role === 'assistant');
        const trimmedSpans = sortAndTrimDetailItems(spans);
        const trimmedRefs = sortAndTrimDetailItems(evidenceRefs);
        if (trimmedSpans.truncated || trimmedRefs.truncated) appendWarnings(warnings, ['evidence_truncated']);
        let finalSpans = trimmedSpans.items;
        let finalRefs = trimmedRefs.items;
        const provenanceBase: Record<string, unknown> = {
          source: context.source,
          extractor: context.extractor,
          ...(context.model ? { model: context.model } : {}),
          agentId: context.agentId,
          ...(context.agentName ? { agentName: context.agentName } : {}),
          ...(threadId ? { threadId } : {}),
          messageIds: chunk.messageId ? [chunk.messageId] : [],
          confirmation: domain === 'user' ? 'explicit' : 'none',
          ...(this.identity.hostId ? { hostId: this.identity.hostId } : {}),
          ...(this.identity.userId ? { userId: this.identity.userId } : {}),
        };
        if (b1Detail && b1DetailIdentity) {
          const finalDetail = finalizeB1DetailProvenance({
            provenance: {
              ...provenanceBase,
              evidenceVersion: 1,
              sourceChunkId: chunk.sourceChunkId,
              messageId: chunk.messageId ?? '',
              role: chunk.role,
              normalizationVersion: B1_NORMALIZATION_VERSION,
              unicodeVersion: B1_NORMALIZATION_UNICODE_VERSION,
              spans: finalSpans,
              evidenceRefs: finalRefs,
            },
            agentId: context.agentId,
            agentName: context.agentName ?? null,
            threadId: threadId ?? null,
            source: context.source,
            extractor: context.extractor,
            model: context.model ?? null,
            confirmation: domain === 'user' ? 'explicit' : 'none',
            spans: finalSpans,
            evidenceRefs: finalRefs,
            at: this.now(),
            identity: b1DetailIdentity,
          });
          finalSpans = finalDetail.spans;
          finalRefs = finalDetail.evidenceRefs;
          appendWarnings(warnings, finalDetail.warnings);
        }
        const firstSpan = finalSpans[0] as Record<string, unknown> | undefined;
        items.push({
          clientItemId,
          domain,
          detailKind,
          ...(threadId ? { threadId } : {}),
          recordIds: [...recordIds],
          role: chunk.role,
          text: redacted.text,
          mime: chunk.mime,
          ...(chunk.messageId ? { messageId: chunk.messageId } : {}),
          ...(typeof chunk.chunkIndex === 'number' ? { chunkIndex: chunk.chunkIndex } : {}),
          ...(typeof chunk.turn === 'number' ? { turn: chunk.turn } : {}),
          contentHash: `sha256:${sha256Hex(redacted.text)}`,
          redaction: { applied: chunk.redaction.applied || redacted.redacted, rules },
          retentionClass,
          expiresAt,
          provenance: {
            ...provenanceBase,
            ...(b1Detail ? {
              evidenceVersion: 1,
              sourceChunkId: chunk.sourceChunkId,
              messageId: chunk.messageId ?? '',
              role: chunk.role,
              quoteHash: typeof firstSpan?.quoteHash === 'string' ? firstSpan.quoteHash : null,
              normalizationVersion: B1_NORMALIZATION_VERSION,
              unicodeVersion: B1_NORMALIZATION_UNICODE_VERSION,
              spans: finalSpans,
              evidenceRefs: finalRefs,
            } : {}),
          } as Record<string, unknown>,
        } as CapabilityDetailWriteItem);
      }
    }

    const outcome: DetailSettlementOutcome = {
      ids: [],
      unknown: false,
      written: 0,
      duplicates: 0,
      queued: 0,
      failed: oversized,
      warnings: [],
      queuedRequestIds: [],
      failures: Array.from({ length: oversized }, () => ({
        code: 'detail_record_ids_exceeded',
        retryable: false,
      })),
    };
    const actor = {
      type: 'agent' as const,
      agentId: context.agentId,
      ...(context.agentName ? { displayName: context.agentName } : {}),
    };

    for (let offset = 0; offset < items.length; offset += MAX_DETAIL_ITEMS_PER_WRITE) {
      const batch = items.slice(offset, offset + MAX_DETAIL_ITEMS_PER_WRITE);
      const batchStagingIds = [...new Set(batch
        .map((item) => detailChunkIds.get(item.clientItemId))
        .filter((id): id is string => typeof id === 'string'))];
      const requestId = this.detailRequestId(batch);
      if (!this.client) {
        await this.enqueueDetail(requestId, actor, batch, batchStagingIds, outcome, batch.length, extractionIds, {
          ...(context.originCreatedAt !== undefined ? { originCreatedAt: context.originCreatedAt } : {}),
          originExplicit: context.originExplicit === true,
          b1: context.b1?.releaseGate === true,
        });
        continue;
      }
      try {
        this.lifecycle?.assertAccepting('ingest.detail.request');
        await touchLease?.();
        const detailBody = detailRequestBody(requestId, actor, batch);
        const response = await this.client.detailWrite(
          detailBody,
          { idempotencyKey: requestId },
        );
        this.assertLifecycleAfterSuccess('ingest.detail.write');
        const data: Record<string, unknown> = isObject(response.data) ? response.data : {};
        const evictedIds = new Set<string>();
        if (Array.isArray(data.evicted)) {
          for (const id of data.evicted) {
            if (typeof id === 'string') evictedIds.add(id);
          }
        }
        // 兼容旧 capability 的结构化 warning；新版以 data.evicted 穿过精简 client。
        const capabilityWarnings = response.warnings as unknown as unknown[];
        for (const warning of capabilityWarnings) {
          if (typeof warning === 'string') {
            appendWarnings(outcome.warnings, [warning]);
            continue;
          }
          if (!isObject(warning) || warning.code !== 'detail_quota_evicted' || !Array.isArray(warning.ids)) continue;
          for (const id of warning.ids) {
            if (typeof id === 'string') evictedIds.add(id);
          }
        }
        for (const id of evictedIds) {
          await this.local.invalidateCachedDetail(id).catch(() => false);
        }
        const classified = classifyDetailResponse(batch, data, this.now());
        const resultByClientItemId = classified?.resultByClientItemId
          ?? parseableDetailSuccesses(batch, data);
        if (!classified) {
          outcome.unknown = true;
          appendWarnings(outcome.warnings, ['detail_write_result_inconsistent']);
        }
        const failedItems: CapabilityDetailWriteItem[] = [];
        for (const item of batch) {
          const result = resultByClientItemId.get(item.clientItemId);
          if (!result) {
            outcome.unknown = true;
            failedItems.push(item);
            outcome.failures.push({ code: 'detail_write_result_missing', retryable: true });
            appendWarnings(outcome.warnings, ['detail_write_result_missing']);
            continue;
          }
          const status = typeof result.status === 'string' ? result.status : 'failed';
          const id = typeof result.id === 'string' ? result.id : '';
          if ((status === 'created' || status === 'duplicate') && id.length > 0) {
            try {
              await touchLease?.();
              const authoritative = await this.confirmDetail(id, item, actor);
              if (!outcome.ids.includes(id)) outcome.ids.push(id);
              if (status === 'created') {
                outcome.written += 1;
              } else {
                outcome.duplicates += 1;
              }
              // created/duplicate 都使用权威回读更新 cache；duplicate 的 recordIds 已合并。
              await this.cacheDetail(id, result, batch, authoritative);
            } catch (error) {
              const code = error instanceof CapabilityClientError ? error.code : 'detail_confirmation_failed';
              const retryable = retryableCapabilityError(error);
              if (retryable) outcome.unknown = true;
              appendWarnings(outcome.warnings, [`detail_write_failed:${code}`]);
              outcome.failures.push({ code, retryable });
              if (retryable) failedItems.push(item);
              else outcome.failed += 1;
            }
            continue;
          }
          const code = typeof result.code === 'string' ? result.code : 'detail_write_failed';
          if (code === 'capability_disabled' || code === 'mode_mismatch') {
            throw new SidecarSettlementError(
              'mode_mismatch',
              'capability 已撤销：详情写入未提交',
              { status: 409, retryable: false, details: { reason: code } },
            );
          }
          const retryable = result.retryable === true || code === 'detail_quota_exceeded'
            || (status !== 'failed' && status !== 'rejected');
          appendWarnings(outcome.warnings, [`detail_write_failed:${code}`]);
          outcome.failures.push({ code, retryable });
          if (retryable) {
            failedItems.push(item);
          } else {
            outcome.failed += 1;
          }
        }
        if (failedItems.length > 0 || outcome.unknown) {
          // unknown 没有可信任的子集边界：无论是否解析出失败项，都重试原完整 Detail 批次。
          await this.enqueueDetail(
            requestId, actor, batch, batchStagingIds, outcome,
            outcome.unknown ? batch.length : failedItems.length,
            extractionIds,
            {
              ...(context.originCreatedAt !== undefined ? { originCreatedAt: context.originCreatedAt } : {}),
              originExplicit: context.originExplicit === true,
              b1: context.b1?.releaseGate === true,
            },
          );
        }
      } catch (error) {
        const code = error instanceof CapabilityClientError ? error.code : 'internal';
        if ((error instanceof CapabilityClientError
            && (error.code === 'capability_disabled' || error.code === 'mode_mismatch'))
          || (this.lifecycle && !this.lifecycle.acceptsWork())) {
          // 生命周期撤销不是详情部分失败：记录已提交也不能把禁用写成 200 partial。
          throw new SidecarSettlementError(
            'mode_mismatch',
            'capability 已撤销：详情写入未提交',
            { status: 409, retryable: false, details: { reason: code } },
          );
        }
        if (error instanceof CapabilityClientError
          && error.status === 409
          && error.code === 'scope_guard_incomplete') {
          await this.isolateOnlineDetailScopeGuardIncomplete({
            batch,
            batchStagingIds,
            requestId,
            actor,
            outcome,
            extractionIds,
            context,
            error,
          });
          continue;
        }
        if (error instanceof CapabilityClientError
          && error.status === 409
          && isDeletionConflictCode(error.code)) {
          const handled = await this.handleOnlineDetailDeletion409({
            batch,
            batchStagingIds,
            requestId,
            actor,
            outcome,
            extractionIds,
            context,
            detailChunkIds,
            error,
          });
          if (handled === 'all' || handled === 'partial' || handled === 'isolated') continue;
          if (handled === 'schema_invalid') {
            outcome.failures.push({ code: 'validation_failed', retryable: false });
            outcome.failed += batch.length;
            continue;
          }
          if (handled === 'mirror_unavailable') {
            appendWarnings(outcome.warnings, ['detail_write_failed:deletion_ledger_unavailable']);
            outcome.failures.push({ code: 'deletion_ledger_unavailable', retryable: true });
            outcome.unknown = true;
            await this.enqueueDetail(requestId, actor, batch, batchStagingIds, outcome, batch.length, extractionIds, {
              ...(context.originCreatedAt !== undefined ? { originCreatedAt: context.originCreatedAt } : {}),
              originExplicit: context.originExplicit === true,
              b1: context.b1?.releaseGate === true,
            });
            continue;
          }
        }
        const retryable = retryableCapabilityError(error) || code === 'detail_quota_exceeded';
        if (retryable) outcome.unknown = true;
        appendWarnings(outcome.warnings, [`detail_write_failed:${code}`]);
        outcome.failures.push({ code, retryable });
        if (retryable) {
          await this.enqueueDetail(requestId, actor, batch, batchStagingIds, outcome, batch.length, extractionIds, {
            ...(context.originCreatedAt !== undefined ? { originCreatedAt: context.originCreatedAt } : {}),
            originExplicit: context.originExplicit === true,
            b1: context.b1?.releaseGate === true,
          });
        } else {
          outcome.failed += batch.length;
        }
      }
    }
    if (outcome.ids.length > 0 && (outcome.queued > 0 || outcome.failed > 0)) {
      appendWarnings(outcome.warnings, ['detail_partial_settlement']);
    }
    appendWarnings(warnings, outcome.warnings);
    return outcome;
  }

  private async cacheDetail(
    id: string,
    result: Record<string, unknown>,
    batch: CapabilityDetailWriteItem[],
    authoritative: CapabilityDetailRecord,
  ): Promise<void> {
    // drain 后晚到的详情成功不得继续写本地 cache。
    if (this.lifecycle && !this.lifecycle.acceptsWork()) return;
    const clientItemId = typeof result.clientItemId === 'string' ? result.clientItemId : null;
    const item = clientItemId ? batch.find((entry) => entry.clientItemId === clientItemId) : undefined;
    if (!item) return;
    const retentionClass = authoritative.retentionClass ?? item.retentionClass ?? 'conversation';
    const expiresAt = typeof authoritative.expiresAt === 'number' ? authoritative.expiresAt : 0;
    await this.local.putCachedDetail(id, {
      detail: {
        id,
        type: 'detail_record',
        kind: 'detail_record',
        detailKind: authoritative.detailKind ?? item.detailKind,
        domain: authoritative.domain ?? item.domain,
        role: authoritative.role ?? item.role ?? null,
        text: item.text,
        recordIds: [...(authoritative.recordIds ?? item.recordIds)],
        threadId: authoritative.threadId ?? item.threadId ?? null,
        messageId: authoritative.messageId ?? item.messageId ?? null,
        chunkIndex: authoritative.chunkIndex ?? item.chunkIndex ?? 0,
        turn: authoritative.turn ?? item.turn ?? null,
        retentionClass,
        contentHash: authoritative.contentHash ?? item.contentHash ?? `sha256:${sha256Hex(item.text)}`,
        redacted: authoritative.redacted ?? item.redaction?.applied === true,
        expiresAt,
        availability: ['available'],
        provenance: authoritative.provenance ?? item.provenance ?? {},
      },
    }, this.config.detail.cacheDays * DAY_MS);
  }

  private async enqueueDetail(
    requestId: string,
    actor: Record<string, unknown>,
    items: CapabilityDetailWriteItem[],
    stagingChunkIds: string[],
    outcome: DetailSettlementOutcome,
    queuedCount = items.length,
    extractionIds: readonly string[] = [],
    origin: { originCreatedAt?: number; originExplicit?: boolean; b1?: boolean } = {},
  ): Promise<void> {
    this.lifecycle?.assertAccepting('ingest.detail.outbox');
    const body = detailRequestBody(requestId, actor, items);
    const id = `ob_${sha256Hex(`${requestId}\u0000detail`).slice(0, 40)}`;
    const detailDeadlines = items
      .map((item) => item.expiresAt)
      .filter((value): value is number => typeof value === 'number' && value > 0);
    const operationExpiresAt = detailDeadlines.length > 0 ? Math.min(...detailDeadlines) : undefined;
    const meta = {
      kind: 'detail',
      ...(items[0]?.domain ? { domain: items[0].domain } : {}),
      stagingChunkIds: [...stagingChunkIds],
      ...(extractionIds.length > 0 ? { extractionIds: [...new Set(extractionIds)] } : {}),
      ...(origin.originCreatedAt !== undefined ? { originCreatedAt: origin.originCreatedAt } : {}),
      originExplicit: origin.b1 === true ? false : origin.originExplicit === true,
      ...(capabilityScopeFor(this.client, 'detail:write', requestId, body) ?? {}),
    } as unknown as OutboxItem['meta'];
    try {
      await this.local.outbox.enqueue({
        id,
        requestId,
        endpoint: '/detail',
        method: 'POST',
        body,
        createdAt: this.now(),
        ...(operationExpiresAt !== undefined ? { expiresAt: operationExpiresAt } : {}),
        meta,
      });
      outcome.queued += queuedCount;
      outcome.queuedRequestIds.push(requestId);
      appendWarnings(outcome.warnings, ['detail_queued', 'queued_outbox']);
      this.noteQueued({ code: 'detail_queued', message: '详情写入失败，已进入 outbox' });
    } catch (error) {
      if (error instanceof LocalLayerError) {
        if (error.code === 'lifecycle_blocked') {
          throw new SidecarSettlementError(
            'mode_mismatch',
            'Memory Runtime 已休眠：详情未入队',
            { status: 409, retryable: false },
          );
        }
        this.noteSettlementError(error);
        throw new SidecarSettlementError(
          error.code === 'outbox_full' ? 'outbox_full' : 'storage_full',
          safeErrorMessage(error),
          { status: 503, retryable: true },
        );
      }
      throw error;
    }
  }

  private async resolveB1WriteIdentity(): Promise<B1WriteIdentity> {
    if (!this.b1WriteIdentityPromise) {
      this.b1WriteIdentityPromise = (async () => {
        const fallbackDevice = (this.identity as { deviceId?: string | null }).deviceId ?? null;
        const fallback: B1WriteIdentity = {
          hostId: this.identity.hostId ?? null,
          userId: this.identity.userId ?? null,
          deviceId: fallbackDevice,
          version: SIDECAR_RUNTIME_VERSION,
        };
        if (!this.client) return fallback;
        try {
          const response = await this.client.getStatus({
            actor: JSON.stringify({ type: 'user' }),
            includeCounts: 'false',
          });
          const data = isObject(response.data) ? response.data : {};
          const identity = isObject(data.identity) ? data.identity : {};
          return {
            hostId: typeof identity.hostId === 'string' ? identity.hostId : fallback.hostId,
            userId: typeof identity.userId === 'string' ? identity.userId : fallback.userId,
            deviceId: typeof identity.deviceId === 'string' ? identity.deviceId : fallback.deviceId,
            version: SIDECAR_RUNTIME_VERSION,
          };
        } catch {
          return fallback;
        }
      })();
    }
    return this.b1WriteIdentityPromise;
  }

  private async settle(candidates: RoutedCandidate[], context: CandidateContext): Promise<SettlementOutcome> {
    if (candidates.length === 0) {
      return {
        records: [], queued: false, failed: 0, permanentFailures: [],
        degraded: false, warnings: [], status: 'completed',
      };
    }
    this.lifecycle?.assertAccepting('ingest.write');
    const b1FinalizeWarnings: string[] = [];
    const b1Identity = context.b1?.releaseGate ? await this.resolveB1WriteIdentity() : null;
    const items = candidates.map((candidate) => toWriteItem(candidate, {
      agentId: context.agentId,
      threadId: context.threadId,
      messageIds: context.messageIds,
      provenance: {
        source: context.source,
        extractor: context.extractor,
        model: context.model,
        ...(context.agentName ? { agentName: context.agentName } : {}),
        messageIds: [],
      },
      ...(b1Identity ? {
        b1Finalize: {
          identity: b1Identity,
          at: this.now(),
          warnings: b1FinalizeWarnings,
        },
      } : {}),
    }));
    const warnings: string[] = [...b1FinalizeWarnings];
    if (!context.b1?.releaseGate) {
      const supersedes = await this.resolveSupersedes(candidates, context, warnings);
      for (const [index, ids] of supersedes) {
        const item = items[index];
        if (item && ids.length > 0) item.supersedes = ids;
      }
    }
    const actor = {
      type: 'agent' as const,
      agentId: context.agentId,
      ...(context.agentName ? { displayName: context.agentName } : {}),
    };
    const requestId = this.writeRequestId(context.agentId, items);
    const requestBody = this.writeRequestBody(requestId, actor, items, context);

    if (!this.client) {
      await this.enqueueWriteSafe(requestId, actor, items, context);
      this.noteQueued({ code: 'capability_unavailable', message: 'capability API 不可用，已进入 outbox' });
      return {
        records: [],
        queued: true,
        failed: 0,
        permanentFailures: [],
        degraded: true,
        warnings: [...warnings, 'capability_unavailable', 'queued_outbox'],
        status: 'pending',
      };
    }

    let data: Record<string, unknown>;
    try {
      this.lifecycle?.assertAccepting('ingest.write.request');
      const response = await this.client.write<Record<string, unknown>>(
        requestBody,
        { idempotencyKey: requestId },
      );
      this.assertLifecycleAfterSuccess('ingest.write');
      data = isObject(response.data) ? response.data : {};
      for (const warning of response.warnings) {
        if (typeof warning === 'string') appendWarnings(warnings, [warning]);
      }
    } catch (error) {
      if (this.lifecycle && !this.lifecycle.acceptsWork()) {
        throw new SidecarSettlementError(
          'mode_mismatch',
          'Memory Runtime 已休眠：写入未结算',
          { status: 409, retryable: false, details: { phase: this.lifecycle.currentPhase } },
        );
      }
      if (error instanceof CapabilityClientError
        && (error.code === 'capability_disabled' || error.code === 'mode_mismatch')) {
        throw new SidecarSettlementError(
          'mode_mismatch',
          'capability 已撤销：写入不再入队',
          { status: 409, retryable: false, details: { reason: error.code } },
        );
      }
      if (error instanceof CapabilityClientError
        && error.status === 409
        && error.code === 'scope_guard_incomplete') {
        return await this.isolateOnlineWriteScopeGuardIncomplete({
          items,
          requestId,
          actor,
          context,
          warnings,
          error,
        });
      }
      if (error instanceof CapabilityClientError
        && error.status === 409
        && isDeletionConflictCode(error.code)) {
        const handled = await this.handleOnlineWriteDeletion409({
          items,
          requestBody,
          requestId,
          actor,
          context,
          warnings,
          error,
        });
        if (handled) return handled;
      }
      if (retryableCapabilityError(error)) {
        await this.enqueueWriteSafe(requestId, actor, items, context);
        this.noteQueued(error);
        return {
          records: [],
          queued: true,
          failed: 0,
          permanentFailures: [],
          degraded: true,
          warnings: [...warnings, 'capability_unavailable', 'queued_outbox'],
          status: 'pending',
        };
      }
      this.noteFailed(error);
      const code = error instanceof CapabilityClientError ? error.code : 'internal';
      return {
        records: [],
        queued: false,
        failed: Math.max(1, items.length),
        permanentFailures: Array.from({ length: Math.max(1, items.length) }, () => ({
          code, retryable: false as const,
        })),
        degraded: true,
        warnings: [...warnings, `candidate_write_failed:${code}`],
        status: 'failed',
      };
    }

    const classified = classifyRecordResponse(items, data, this.now());
    if (!classified) {
      // 初次与 replay 共用同一严格边界：畸形响应不得披露 records/permanent 或拆子批。
      await this.enqueueWriteSafe(requestId, actor, items, context);
      this.noteQueued({ code: 'candidate_write_result_malformed', message: '写入响应不完整，原批次已进入 outbox' });
      return {
        records: [],
        queued: true,
        failed: 0,
        permanentFailures: [],
        degraded: true,
        warnings: [...warnings, 'candidate_write_result_malformed', 'queued_outbox'],
        status: 'pending',
      };
    }

    const { records, retryableItems, permanentFailures } = classified;
    for (const failure of permanentFailures) {
      appendWarnings(warnings, [`candidate_write_failed:${failure.code}`]);
    }
    const queued = retryableItems.length > 0;
    if (records.length > 0 && (queued || permanentFailures.length > 0)) warnings.push('partial_settlement');
    if (permanentFailures.length > 0) {
      this.noteFailed({ code: permanentFailures[0]!.code, message: '部分候选永久失败' });
    }
    this.noteSettled(records.length);
    if (queued) {
      const retryRequestId = this.writeRequestId(context.agentId, retryableItems);
      try {
        await this.enqueueWriteSafe(retryRequestId, actor, retryableItems, context);
      } catch (error) {
        // 入队错误不再落入 capability catch 重排全批；已知 permanent/records 先留审计证据。
        this.noteSettlementError(error);
        if (permanentFailures.length > 0 && context.extractionId) {
          await this.saveExtraction({
            id: context.extractionId,
            status: 'failed',
            extractor: context.extractor,
            ...(context.model ? { model: context.model } : {}),
            records,
            detailIds: [],
            warnings: [...warnings, 'retry_child_enqueue_failed'],
            permanentFailures,
            degraded: true,
            agentId: context.agentId,
            ...(context.agentName ? { agentName: context.agentName } : {}),
            ...(context.threadId ? { threadId: context.threadId } : {}),
            stagingChunkIds: context.stagingChunkIds,
            messageIds: context.messageIds,
          }).catch(() => undefined);
        }
        throw error;
      }
      warnings.push('queued_outbox');
      this.noteQueued({ code: 'capability_unavailable', message: '部分候选已进入 outbox' });
    }
    if (!queued && permanentFailures.length === 0) await this.markHealthyIfOutboxEmpty();
    return {
      records,
      queued,
      failed: permanentFailures.length,
      permanentFailures,
      degraded: queued || permanentFailures.length > 0 || this.degraded,
      warnings,
      status: permanentFailures.length > 0 ? 'failed' : queued ? 'pending' : records.length > 0 ? 'completed' : 'failed',
    };
  }

  private writeRequestId(agentId: string, items: CapabilityWriteItem[]): string {
    const hash = sha256Hex(`${agentId}\u0000${canonicalJson(items)}`).slice(0, 40);
    return `req_${hash}`;
  }

  private writeRequestBody(
    requestId: string,
    actor: Record<string, unknown>,
    items: CapabilityWriteItem[],
    context: CandidateContext,
  ): Record<string, unknown> {
    if (!context.b1?.releaseGate) return { requestId, actor, items };
    return buildWriteAttestationBody({
      requestId,
      actor: actor as { type: string; agentId?: string; displayName?: string },
      items: items as unknown as Array<Record<string, unknown>>,
      batchId: context.b1Extraction?.batchId ?? null,
    });
  }

  private detailRequestId(items: CapabilityDetailWriteItem[]): string {
    const hash = sha256Hex(canonicalJson(items)).slice(0, 40);
    return `req_det_${hash}`;
  }

  private async enqueueWrite(
    requestId: string,
    actor: Record<string, unknown>,
    items: CapabilityWriteItem[],
    context: CandidateContext,
  ): Promise<void> {
    this.lifecycle?.assertAccepting('ingest.write.outbox');
    const id = `ob_${sha256Hex(requestId).slice(0, 40)}`;
    const evidence = context.evidenceByClientItemId
      ? Object.fromEntries([...context.evidenceByClientItemId.entries()].map(([key, value]) => [key, {
        stagingChunkIds: [...value.stagingChunkIds],
        messageIds: [...value.messageIds],
        ...(value.b1Evidence ? { b1Evidence: [...value.b1Evidence] } : {}),
      }]))
      : undefined;
    const body = this.writeRequestBody(requestId, actor, items, context);
    const meta = {
      kind: 'record',
      stagingChunkIds: [...context.stagingChunkIds],
      ...(context.extractionId ? { extractionIds: [context.extractionId] } : {}),
      ...(evidence ? { evidence } : {}),
      ...(context.b1 ? {
        b1: {
          releaseGate: context.b1.releaseGate === true,
          runtimeUnicodeSupported: context.b1.runtimeUnicodeSupported === true,
          runtimeUnicodeVersion: context.b1.runtimeUnicodeVersion,
          provenanceAvailable: context.b1.provenanceAvailable !== false,
          active: context.b1.active === true,
        },
      } : {}),
      ...(context.b1Extraction ? {
        b1Extraction: {
          batchId: context.b1Extraction.batchId ?? null,
          promptVersion: context.b1Extraction.promptVersion ?? null,
          schemaVersion: context.b1Extraction.schemaVersion,
          extractor: context.b1Extraction.extractor,
          degraded: context.b1Extraction.degraded === true,
          fallbackReason: context.b1Extraction.fallbackReason ?? null,
        },
      } : {}),
      ...(context.threadId ? { domain: context.threadId } : {}),
      ...(context.originCreatedAt !== undefined ? { originCreatedAt: context.originCreatedAt } : {}),
      originExplicit: context.b1?.releaseGate === true ? false : context.originExplicit === true,
      ...(capabilityScopeFor(this.client, 'write', requestId, body) ?? {}),
    } as unknown as OutboxItem['meta'];
    await this.local.outbox.enqueue({
      id,
      requestId,
      endpoint: '/write',
      method: 'POST',
      body,
      createdAt: this.now(),
      meta,
    });
  }

  /** outbox 满/磁盘满必须给宿主明确 503，而不是 500。 */
  private async enqueueWriteSafe(
    requestId: string,
    actor: Record<string, unknown>,
    items: CapabilityWriteItem[],
    context: CandidateContext,
  ): Promise<void> {
    try {
      await this.enqueueWrite(requestId, actor, items, context);
    } catch (error) {
      if (error instanceof LocalLayerError) {
        if (error.code === 'lifecycle_blocked') {
          throw new SidecarSettlementError(
            'mode_mismatch',
            'Memory Runtime 已休眠：写入未入队',
            { status: 409, retryable: false },
          );
        }
        throw new SidecarSettlementError(
          error.code === 'outbox_full' ? 'outbox_full' : 'storage_full',
          error.message,
          { status: 503, retryable: true },
        );
      }
      throw error;
    }
  }

  /** 一次成功沉降后，若 outbox 已清空则恢复健康并清除 lastError。 */
  private async markHealthyIfOutboxEmpty(): Promise<void> {
    const stats = await this.local.outbox.stats();
    if (stats.items === 0) {
      this.degraded = false;
      this.lastError = null;
    }
  }

  private async rememberIdempotent(
    cacheKey: string,
    bodyHash: string,
    status: 200 | 202,
    data: IngestResult,
  ): Promise<void> {
    if (!cacheKey) return;
    try {
      await this.local.cache.set<IdempotencyEntry>(cacheKey, {
        version: 1,
        at: this.now(),
        bodyHash,
        status,
        data,
      }, { ttlMs: this.idempotencyTtlMs });
    } catch {
      // 幂等账本失败不影响已接收数据；内容 hash/clientItemId 仍可防重。
    }
  }

  private extractionCacheKey(id: string): string {
    return `extraction:v1:${id}`;
  }

  private async failExtraction(extraction: StoredExtraction, code: string): Promise<StoredExtraction> {
    // drain 后不覆盖 cache；恢复后由 staging 缺失重新显式失败。
    if (this.lifecycle && !this.lifecycle.acceptsWork()) return extraction;
    const warnings = [...extraction.warnings];
    appendWarnings(warnings, [code]);
    const failed: StoredExtraction = {
      ...extraction,
      status: 'failed',
      records: extraction.records.map((record) => ({ ...record })),
      detailIds: [...extraction.detailIds],
      warnings,
      degraded: true,
    };
    const ttlMs = extraction.expiresAt - this.now();
    if (ttlMs <= 0) {
      await this.local.cache.delete(this.extractionCacheKey(extraction.id));
    } else {
      await this.local.cache.set(this.extractionCacheKey(extraction.id), failed, { ttlMs });
    }
    this.markExtractionBatchDeleted(extraction.id, code);
    this.noteFailed({ code, message: '抽取依赖的 staging 已过期' });
    return failed;
  }

  /** 外部维护与 completeExtraction 串行，不能在 I/O 中途删除证据或覆盖最终状态。 */
  async expireStagingDependencies(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.chain(() => this.expireStagingDependenciesUnlocked(ids));
  }

  /** ingest chain 内的配额淘汰使用；调用方已经持有顺序保证。 */
  private async expireStagingDependenciesUnlocked(ids: readonly string[]): Promise<void> {
    const expired = new Set(ids);
    const entries = await this.local.cache.list<StoredExtraction>('extraction:v1:');
    for (const entry of entries) {
      const extraction = entry.value;
      if (!extraction || extraction.status !== 'pending') continue;
      if (!extraction.stagingChunkIds.some((id) => expired.has(id))) continue;
      await this.failExtraction(extraction, 'retention_expired');
    }
  }

  private async saveExtraction(input: {
    id?: string;
    status: 'pending' | 'completed' | 'failed';
    extractor: IngestExtractorKind;
    model?: string;
    records: IngestRecordView[];
    detailIds: string[];
    warnings: string[];
    degraded: boolean;
    agentId: string;
    agentName?: string;
    threadId?: string;
    domain?: string;
    stagingChunkIds: string[];
    messageIds: string[];
    outboxIds?: readonly string[];
    detailFailures?: ReadonlyArray<{ code: string; retryable: boolean }>;
    permanentFailures?: readonly PermanentFailure[];
    extractionMeta?: B1CandidateExtractionMeta;
    originCreatedAt?: number;
    originExplicit?: boolean;
  }): Promise<StoredExtraction> {
    // drain 后晚到的 ingest/finalize 流程不得再写 extraction cache。
    this.lifecycle?.assertAccepting('ingest.extraction.save');
    const now = this.now();
    const extraction: StoredExtraction = {
      version: 1,
      id: input.id ?? `ext_${randomUUID().replace(/-/g, '')}`,
      status: input.status,
      extractor: input.extractor,
      ...(input.model ? { model: input.model } : {}),
      records: input.records.map((record) => ({ ...record })),
      detailIds: [...input.detailIds],
      warnings: [...input.warnings],
      ...(input.detailFailures && input.detailFailures.length > 0
        ? { detailFailures: input.detailFailures.map((failure) => ({ ...failure })) }
        : {}),
      ...(input.permanentFailures && input.permanentFailures.length > 0
        ? { permanentFailures: input.permanentFailures.map((failure) => ({ ...failure })) }
        : {}),
      degraded: input.degraded,
      expiresAt: now + this.extractionTtlMs,
      createdAt: now,
      agentId: input.agentId,
      ...(input.agentName ? { agentName: input.agentName } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.domain ? { domain: input.domain } : {}),
      stagingChunkIds: [...input.stagingChunkIds],
      rawChunkIds: [...input.stagingChunkIds],
      messageIds: [...input.messageIds],
      ...(input.outboxIds && input.outboxIds.length > 0
        ? { outboxIds: [...new Set(input.outboxIds)] }
        : {}),
      ...(input.extractionMeta ? { extractionMeta: input.extractionMeta } : {}),
      ...(input.originCreatedAt !== undefined ? { originCreatedAt: input.originCreatedAt } : {}),
      ...(input.originExplicit !== undefined ? { originExplicit: input.originExplicit } : {}),
    };
    await this.local.cache.set(this.extractionCacheKey(extraction.id), extraction, {
      ttlMs: this.extractionTtlMs,
    });
    this.recordExtractionBatch(extraction);
    return extraction;
  }

  /** S2：extraction 批账本 upsert（正文零落盘；失败不阻断正常沉降但记 degraded）。 */
  private recordExtractionBatch(extraction: StoredExtraction, reason?: string): void {
    try {
      const existing = this.extractionBatchLedger.latest(extraction.id);
      if (existing && existing.status !== 'pending' && extraction.status === existing.status) {
        // 终态已记录（如 deleted_target_skipped）：后续同终态保存不得覆盖非 fallback 原因。
        if (reason === undefined || reason === existing.reason) return;
      }
      if (existing
        && existing.status === extraction.status
        && existing.reason === reason
        && existing.updatedAt === this.now()) {
        return;
      }
      this.extractionBatchLedger.upsertBatch({
        batchId: extraction.id,
        extractionId: extraction.id,
        status: extraction.status,
        createdAt: extraction.createdAt,
        updatedAt: this.now(),
        ...(reason !== undefined ? { reason } : {}),
        ...(extraction.outboxIds && extraction.outboxIds.length > 0 ? { requestIds: extraction.outboxIds } : {}),
        ...(extraction.stagingChunkIds.length > 0 ? { stagingChunkIds: extraction.stagingChunkIds } : {}),
      });
    } catch (error) {
      this.noteSettlementError(error);
    }
  }

  /** S2：全删 409 终态 —— extraction 批账本记录非 fallback 失败原因（deleted_target_skipped）。 */
  private markExtractionBatchDeleted(extractionId: string, reason = 'deleted_target_skipped'): void {
    try {
      const existing = this.extractionBatchLedger.latest(extractionId);
      this.extractionBatchLedger.upsertBatch({
        batchId: extractionId,
        ...(existing?.extractionId ? { extractionId: existing.extractionId } : { extractionId }),
        status: 'failed',
        createdAt: existing?.createdAt ?? this.now(),
        updatedAt: this.now(),
        reason,
        ...(existing?.requestIds ? { requestIds: existing.requestIds } : {}),
        ...(existing?.stagingChunkIds ? { stagingChunkIds: existing.stagingChunkIds } : {}),
      });
    } catch (error) {
      this.noteSettlementError(error);
    }
  }

  private async loadExtraction(id: string): Promise<StoredExtraction | null> {
    const stored = await this.local.cache.get<StoredExtraction>(this.extractionCacheKey(id));
    if (!stored || stored.version !== 1 || typeof stored.expiresAt !== 'number') return null;
    if (stored.expiresAt <= this.now()) {
      await this.local.cache.delete(this.extractionCacheKey(id));
      return null;
    }
    return stored;
  }

  private extractionView(extraction: StoredExtraction): IngestExtractionView {
    return {
      id: extraction.id,
      status: extraction.status,
      extractor: extraction.extractor,
      ...(extraction.model ? { model: extraction.model } : {}),
      records: extraction.records.map((record) => ({ ...record })),
      detailIds: [...(extraction.detailIds ?? [])],
      warnings: [...extraction.warnings],
      degraded: extraction.degraded,
      expiresAt: extraction.expiresAt,
    };
  }
}

function isFinalizeError(code: string): boolean {
  return code === 'finalize_failed'
    || code === 'finalize_exhausted'
    || code === 'finalize_cleanup_failed';
}

function sanitizeUnknownDetailWarnings(warnings: readonly string[], unknown: boolean): string[] {
  if (!unknown) return [...warnings];
  // 这些 warning 在旧 cache 中会被推断为 permanent；unknown 批次不得留下这种权威语义。
  return warnings.filter((warning) => !warning.startsWith('detail_write_failed:')
    && warning !== 'detail_record_ids_exceeded');
}

function hasPermanentDetailFailure(stored: StoredExtraction): boolean {
  const structuredPermanent = Array.isArray(stored.detailFailures)
    && stored.detailFailures.some((failure) => failure.retryable === false);
  if (structuredPermanent) return true;
  const temporaryCodes = new Set([
    'capability_unavailable',
    'timeout',
    'network_error',
    'http_401',
    'http_408',
    'http_429',
    'capability_token_invalid',
    'detail_confirmation_failed',
    'detail_quota_exceeded',
    'outbox_full',
    'storage_full',
    'internal',
  ]);
  for (const warning of stored.warnings) {
    if (warning === 'detail_record_ids_exceeded') return true;
    const match = /^detail_write_failed:(.+)$/.exec(warning);
    if (!match) continue;
    const code = match[1]!;
    if (temporaryCodes.has(code) || /^http_5\d\d$/.test(code)) continue;
    return true;
  }
  return false;
}

function mergeCommittedSources(
  existing: OutboxCommitted | undefined,
  update: OutboxCommitted | undefined,
): OutboxCommitted | undefined {
  if (!existing) return update;
  if (!update) return existing;
  const merge = (
    current: NonNullable<OutboxCommitted['records']> | undefined,
    next: NonNullable<OutboxCommitted['records']> | undefined,
  ) => {
    const merged = new Map<string, NonNullable<OutboxCommitted['records']>[number]>();
    for (const entry of current ?? []) merged.set(entry.id, { ...entry });
    for (const entry of next ?? []) merged.set(entry.id, { ...merged.get(entry.id), ...entry });
    return [...merged.values()];
  };
  return {
    ...(existing.records || update.records ? { records: merge(existing.records, update.records) } : {}),
    ...(existing.details || update.details ? { details: merge(existing.details, update.details) } : {}),
    ...(existing.objects || update.objects ? { objects: merge(existing.objects, update.objects) } : {}),
  };
}

function nowPlusHours(now: number, hours: number): number {
  return now + Math.max(0, hours) * HOUR_MS;
}

function detailRequestBody(
  requestId: string,
  actor: Record<string, unknown>,
  items: CapabilityDetailWriteItem[],
): Record<string, unknown> {
  const hasB1 = items.some((item) => isObject(item.provenance) && item.provenance.evidenceVersion === 1);
  if (!hasB1) return { requestId, actor, op: 'write', items };
  return buildDetailAttestationBody({
    requestId,
    actor: actor as { type: string; agentId?: string; displayName?: string },
    items: items as unknown as Array<Record<string, unknown>>,
  });
}

function detailClientItemId(domain: string, chunk: RawChunk): string {
  const hash = sha256Hex([
    domain,
    chunk.contentHash,
    chunk.chunkIndex ?? -1,
    chunk.messageId ?? '',
  ].join('\u0000')).slice(0, 40);
  return `det_${hash}`;
}

// ---------------------------------------------------------------------------
// S2 deletion mirror（只读，0600 账本/guard-state，stat 缓存）与 offline 视图
// ---------------------------------------------------------------------------

const DELETION_LEDGER_FILE_NAME = 'deletion-ledger.jsonl';
const DELETION_GUARD_STATE_FILE_NAME = 'deletion-guard-state.json';
const MIRROR_FORBIDDEN_CONTENT_KEYS = new Set([
  'content', 'text', 'quote', 'path', 'credential', 'credentials', 'token', 'password', 'secret',
  'prompt', 'body', 'message', 'raw', 'bodyText', 'contentText', 'quoteText',
]);
const MIRROR_META_KEYS = new Set([
  'event', 'recordType', 'ledgerVersion', 'schema', 'seq', 'prevHash', 'checksum', 'createdAt',
]);
const MIRROR_DATA_KEYS = new Set([
  'event', 'recordType', 'ledgerVersion', 'seq', 'prevHash', 'checksum', 'scopeId', 'operationId',
  'tombstoneId', 'scope', 'targetType', 'domain', 'threadId', 'actor', 'origin', 'deleteRequestId',
  'reason', 'deletedBy', 'deletionEpoch', 'deletedAt', 'requestedAt', 'originIncomplete', 'recordId',
  'detailId', 'recordIds', 'clientItemId', 'sourceChunkIds', 'batchIds', 'requestIds', 'contentHash',
  'hashKind', 'targets',
]);
const MIRROR_EVENTS = new Set(['delete_intent', 'committed', 'aborted']);
const MAX_MIRROR_LINE_BYTES = 64 * 1024;

function mirrorStatSignature(filePath: string): string {
  try {
    const st = statSync(filePath, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === 'ENOENT' ? 'missing' : `stat_error:${String(code ?? 'unknown')}`;
  }
}

function mirrorHasForbiddenKey(row: Record<string, unknown>): boolean {
  for (const key of Object.keys(row)) {
    if (MIRROR_FORBIDDEN_CONTENT_KEYS.has(key)) return true;
  }
  if (Array.isArray(row.targets)) {
    for (const target of row.targets) {
      if (!deletionCore.isPlainObject(target)) continue;
      for (const key of Object.keys(target as Record<string, unknown>)) {
        if (MIRROR_FORBIDDEN_CONTENT_KEYS.has(key)) return true;
      }
    }
  }
  return false;
}

function mirrorValidActor(actor: unknown): boolean {
  if (!deletionCore.isPlainObject(actor)) return false;
  if (!deletionCore.ACTOR_TYPES.includes((actor as Record<string, unknown>).type)) return false;
  const a = actor as Record<string, unknown>;
  if (a.agentId !== undefined && deletionCore.safeStr(a.agentId, 160) === undefined) return false;
  if (a.userId !== undefined && deletionCore.safeStr(a.userId, 160) === undefined) return false;
  return true;
}

function mirrorValidTargets(targets: unknown): boolean {
  if (!Array.isArray(targets)) return false;
  for (const target of targets) {
    if (!deletionCore.isPlainObject(target)) return false;
    const t = target as Record<string, unknown>;
    if (t.targetType !== 'record' && t.targetType !== 'detail') return false;
    if (deletionCore.safeStr(t.targetId, 256) === undefined) return false;
    if (t.origin !== undefined && !deletionCore.isPlainObject(t.origin)) return false;
  }
  return true;
}

function validateMirrorLedgerRow(row: unknown, previous: Record<string, unknown> | null, index: number): string[] {
  const errors: string[] = [];
  if (!deletionCore.isPlainObject(row)) return ['row_not_object'];
  const r = row as Record<string, unknown>;
  if (r.recordType !== 'deletion') errors.push('recordType_invalid');
  if (r.ledgerVersion !== 1) errors.push('ledgerVersion_invalid');
  if (mirrorHasForbiddenKey(r)) errors.push('forbidden_content_key');
  if (index === 0) {
    if (r.event !== 'meta') errors.push('meta_event_required');
    if (r.seq !== 0) errors.push('meta_seq_must_be_zero');
    if (r.prevHash !== '0'.repeat(64)) errors.push('meta_prevhash_must_be_zero');
    if (r.schema !== 1 && r.schema !== 2) errors.push('meta_schema_invalid');
    for (const key of Object.keys(r)) if (!MIRROR_META_KEYS.has(key)) errors.push(`meta_unknown_key:${key}`);
    if (r.createdAt !== undefined && !deletionCore.isSafeTime(r.createdAt)) errors.push('meta_created_at_invalid');
    return errors;
  }
  if (!previous) return ['missing_previous_row'];
  for (const key of Object.keys(r)) if (!MIRROR_DATA_KEYS.has(key)) errors.push(`unknown_key:${key}`);
  if (!MIRROR_EVENTS.has(String(r.event))) errors.push('event_invalid');
  if (r.seq !== (previous.seq as number) + 1) errors.push('seq_not_incremental');
  if (r.prevHash !== previous.checksum) errors.push('prevHash_chain_mismatch');
  if (deletionCore.safeStr(r.operationId, 160) === undefined) errors.push('operationId_invalid');
  if (deletionCore.safeStr(r.tombstoneId, 160) === undefined) errors.push('tombstoneId_invalid');
  if (deletionCore.normalizeDomainValue(r.domain) === undefined) errors.push('domain_invalid');
  if (!deletionCore.SCOPES.includes(r.scope)) errors.push('scope_invalid');
  if (r.reason !== undefined && !deletionCore.REASONS.includes(r.reason)) errors.push('reason_invalid');
  if (r.event === 'committed') {
    if (!deletionCore.isSafeTime(r.deletedAt)) errors.push('committed_deletedAt_invalid');
    if (r.requestedAt !== undefined) errors.push('committed_requestedAt_forbidden');
  } else if (r.event === 'delete_intent') {
    if (!deletionCore.isSafeTime(r.requestedAt)) errors.push('intent_requestedAt_invalid');
    if (r.deletedAt !== undefined) errors.push('intent_deletedAt_forbidden');
  } else if (r.event === 'aborted') {
    if (r.requestedAt !== undefined) errors.push('requestedAt_only_intent');
    if (r.deletedAt !== undefined) errors.push('aborted_deletedAt_forbidden');
  }
  if (r.threadId !== undefined && deletionCore.safeStr(r.threadId, 160) === undefined) errors.push('threadId_invalid');
  if (r.actor !== undefined && !mirrorValidActor(r.actor)) errors.push('actor_invalid');
  if (r.deletionEpoch !== undefined && !deletionCore.isSafeTime(r.deletionEpoch)) errors.push('deletionEpoch_invalid');
  if (r.originIncomplete !== undefined && typeof r.originIncomplete !== 'boolean') errors.push('originIncomplete_invalid');
  if (r.recordId !== undefined && deletionCore.safeStr(r.recordId, 256) === undefined) errors.push('recordId_invalid');
  if (r.detailId !== undefined && deletionCore.safeStr(r.detailId, 256) === undefined) errors.push('detailId_invalid');
  if (r.recordIds !== undefined && !Array.isArray(r.recordIds)) errors.push('recordIds_invalid');
  if (r.clientItemId !== undefined && deletionCore.safeStr(r.clientItemId, 256) === undefined) errors.push('clientItemId_invalid');
  for (const field of ['sourceChunkIds', 'batchIds', 'requestIds']) {
    const value = r[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((v) => deletionCore.safeStr(v, 256) === undefined)) errors.push(`${field}_invalid`);
  }
  if (r.contentHash !== undefined && typeof r.contentHash !== 'string') errors.push('contentHash_invalid');
  if (r.hashKind !== undefined && typeof r.hashKind !== 'string') errors.push('hashKind_invalid');
  if (r.targets !== undefined && !mirrorValidTargets(r.targets)) errors.push('targets_invalid');
  if (r.targetType !== undefined && r.targetType !== 'record' && r.targetType !== 'detail') errors.push('targetType_invalid');
  if (r.scopeId !== undefined && deletionCore.safeStr(r.scopeId, 160) === undefined) errors.push('scopeId_invalid');
  return errors;
}

function validateMirrorLedgerRows(rows: unknown[]): { ok: boolean; errors: string[] } {
  if (!Array.isArray(rows) || rows.length === 0) return { ok: false, errors: ['empty_ledger'] };
  const errors: string[] = [];
  let previous: Record<string, unknown> | null = null;
  const opStates = new Map<unknown, Set<unknown>>();
  const opTombstones = new Map<unknown, unknown>();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    for (const err of validateMirrorLedgerRow(row, previous, i)) errors.push(`row${i}:${err}`);
    if (i > 0 && deletionCore.isPlainObject(row)) {
      const r = row as Record<string, unknown>;
      const op = r.operationId;
      const state = opStates.get(op) ?? new Set<unknown>();
      const isTerminal = r.event === 'committed' || r.event === 'aborted';
      if (isTerminal && state.has(r.event)) errors.push(`row${i}:duplicate_terminal_event`);
      state.add(r.event);
      opStates.set(op, state);
      if (state.has('committed') && state.has('aborted')) errors.push(`row${i}:operation_committed_and_aborted`);
      if (isTerminal) {
        const prevTomb = opTombstones.get(op);
        if (prevTomb !== undefined && prevTomb !== r.tombstoneId) errors.push(`row${i}:op_tombstone_mismatch`);
        if (prevTomb === undefined) opTombstones.set(op, r.tombstoneId);
      }
    }
    previous = deletionCore.isPlainObject(row) ? row as Record<string, unknown> : null;
  }
  return { ok: errors.length === 0, errors };
}

function parseMirrorLedgerLine(line: string): { ok: boolean; row?: Record<string, unknown>; reason?: string } {
  if (typeof line !== 'string' || line.length === 0) return { ok: false, reason: 'empty_line' };
  if (line.includes('\n') || line.includes('\r')) return { ok: false, reason: 'line_contains_newline' };
  if (Buffer.byteLength(line, 'utf8') > MAX_MIRROR_LINE_BYTES) return { ok: false, reason: 'line_too_long' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  if (!deletionCore.isPlainObject(parsed)) return { ok: false, reason: 'line_not_object' };
  const row = parsed as Record<string, unknown>;
  if (!deletionCore.isSafeTime(row.seq)) return { ok: false, reason: 'seq_invalid' };
  if (typeof row.prevHash !== 'string' || !/^[0-9a-f]{64}$/.test(row.prevHash)) return { ok: false, reason: 'prev_hash_invalid' };
  if (typeof row.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(row.checksum)) return { ok: false, reason: 'checksum_invalid' };
  let canonical: string;
  try {
    canonical = deletionCore.canonicalJsonStrict(row);
  } catch {
    return { ok: false, reason: 'canonical_invalid' };
  }
  if (canonical !== line) return { ok: false, reason: 'not_canonical_line' };
  const withoutChecksum: Record<string, unknown> = { ...row };
  delete withoutChecksum.checksum;
  let expected: string;
  try {
    expected = deletionCore.sha256Hex(deletionCore.canonicalJsonStrict(withoutChecksum));
  } catch {
    return { ok: false, reason: 'checksum_input_invalid' };
  }
  if (expected !== row.checksum) return { ok: false, reason: 'checksum_mismatch' };
  return { ok: true, row };
}

function parseMirrorLedgerBytes(buffer: Buffer): {
  ok: boolean;
  rows: Record<string, unknown>[];
  reason?: string;
  tornTail: boolean;
} {
  if (buffer.length === 0) return { ok: false, rows: [], reason: 'empty', tornTail: false };
  const chunks: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0x0a) {
      chunks.push(buffer.subarray(start, i));
      start = i + 1;
    }
  }
  const tail = buffer.subarray(start);
  if (tail.length > 0) {
    // mirror 对非 \n 尾 fail-closed；截断/修复后 stat 变化恢复。
    return { ok: false, rows: [], reason: 'non_newline_tail', tornTail: true };
  }
  const rows: Record<string, unknown>[] = [];
  for (const chunk of chunks) {
    const text = chunk.toString('utf8');
    if (Buffer.compare(Buffer.from(text, 'utf8'), chunk) !== 0) {
      return { ok: false, rows: [], reason: 'invalid_utf8', tornTail: false };
    }
    const parsed = parseMirrorLedgerLine(text);
    if (!parsed.ok || !parsed.row) return { ok: false, rows: [], reason: parsed.reason ?? 'invalid_line', tornTail: false };
    rows.push(parsed.row);
  }
  const validation = validateMirrorLedgerRows(rows);
  if (!validation.ok) {
    return { ok: false, rows: [], reason: `validation_failed:${validation.errors.slice(0, 5).join(';')}`, tornTail: false };
  }
  return { ok: true, rows, tornTail: false };
}

function mirrorRowsToViews(rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const views: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (!deletionCore.isPlainObject(row) || row.event !== 'committed') continue;
    const view = deletionCore.normalizeEntryView(row) as Record<string, unknown>;
    views.push(deletionCore.omitUndefinedKeys(view));
  }
  return views;
}

function mirrorPendingViews(rows: readonly Record<string, unknown>[]): Record<string, unknown>[] {
  const abortedOps = new Set(
    rows
      .filter((row) => deletionCore.isPlainObject(row) && row.event === 'aborted' && typeof row.operationId === 'string')
      .map((row) => row.operationId),
  );
  const committed = rows.filter((row) => deletionCore.isPlainObject(row) && row.event === 'committed');
  const committedTombstones = new Set(committed.map((row) => row.tombstoneId));
  const committedTargetKeys = new Set<string>();
  for (const row of committed) {
    if (!deletionCore.isPlainObject(row) || row.scope === 'domain' || row.scope === 'thread') continue;
    const targetType = row.targetType ?? (row.detailId ? 'detail' : 'record');
    const targetId = row.recordId ?? row.detailId;
    if (typeof targetId === 'string') committedTargetKeys.add(`${String(targetType)}:${targetId}`);
  }
  const resolved = { tombstoneIds: [...committedTombstones], targetKeys: [...committedTargetKeys] };
  const out: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (!deletionCore.isPlainObject(row) || row.event !== 'delete_intent') continue;
    if (typeof row.operationId === 'string' && abortedOps.has(row.operationId)) continue;
    for (const view of deletionCore.pendingViewsForIntent(row, resolved)) {
      out.push(view as Record<string, unknown>);
    }
  }
  return out;
}

function mirrorEmptyGuardState(): Record<string, unknown> {
  return { version: 1, initializedAt: 0, incompleteNamespaces: {}, scopeGuardWatermark: {} };
}

function mirrorParseGuardState(filePath: string): {
  ok: boolean;
  missing: boolean;
  state: Record<string, unknown>;
  reason: string | null;
} {
  if (!existsSync(filePath)) return { ok: true, missing: true, state: mirrorEmptyGuardState(), reason: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return { ok: false, missing: false, state: mirrorEmptyGuardState(), reason: 'guard_state_invalid_json' };
  }
  if (!deletionCore.isPlainObject(parsed)) {
    return { ok: false, missing: false, state: mirrorEmptyGuardState(), reason: 'guard_state_invalid' };
  }
  const raw = parsed as Record<string, unknown>;
  const incomplete = raw.incompleteNamespaces;
  if (incomplete !== undefined && !deletionCore.isPlainObject(incomplete)) {
    return { ok: false, missing: false, state: mirrorEmptyGuardState(), reason: 'guard_state_invalid_incomplete' };
  }
  const watermark = raw.scopeGuardWatermark;
  if (watermark !== undefined && !deletionCore.isPlainObject(watermark)) {
    return { ok: false, missing: false, state: mirrorEmptyGuardState(), reason: 'guard_state_invalid_watermark' };
  }
  return {
    ok: true,
    missing: false,
    reason: null,
    state: {
      version: 1,
      initializedAt: deletionCore.isSafeTime(raw.initializedAt) ? raw.initializedAt : 0,
      incompleteNamespaces: incomplete ?? {},
      scopeGuardWatermark: watermark ?? {},
    },
  };
}

/**
 * Sidecar 只读删除账本镜像：同步读取 `<dataDir>/deletion-ledger.jsonl` 与
 * `deletion-guard-state.json`，stat 缓存 key `${ino}:${size}:${mtimeNs}:${ctimeNs}`，
 * 绝不写入 ledger/guard-state。显式不可用（ENOENT/坏链/非 \n 尾/guard-state 坏）fail-closed。
 */
export class SidecarDeletionMirrorStore {
  readonly dataDir: string;
  readonly ledgerPath: string;
  readonly guardStatePath: string;
  private readonly nowFn: () => number;
  private loaded = false;
  private ledgerStatKey = 'uninitialized';
  private guardStatKey = 'uninitialized';
  private availableFlag = false;
  private missingFlag = true;
  private reasonFlag: string | null = 'not_loaded';
  private tornTailFlag = false;
  private rowsFlag: Record<string, unknown>[] = [];
  private viewsFlag: Record<string, unknown>[] = [];
  private pendingViewsFlag: Record<string, unknown>[] = [];
  private indexFlag: Record<string, unknown> = deletionCore.indexViews([]);
  private incompleteFlag: Record<string, unknown> = {};
  private watermarkFlag: Record<string, unknown> = {};
  private stateFlag: DeletionLedgerState = 'unavailable';
  private refreshCountFlag = 0;

  constructor(options: string | SidecarDeletionMirrorOptions) {
    const opts = typeof options === 'string' ? { dataDir: options } : options;
    if (!opts || typeof opts.dataDir !== 'string' || opts.dataDir.length === 0) {
      throw new Error('SidecarDeletionMirrorStore requires dataDir');
    }
    this.dataDir = opts.dataDir;
    this.ledgerPath = join(opts.dataDir, DELETION_LEDGER_FILE_NAME);
    this.guardStatePath = join(opts.dataDir, DELETION_GUARD_STATE_FILE_NAME);
    this.nowFn = opts.now ?? Date.now;
  }

  /** O(1) stat 检查；账本或 guard-state stat 变化才重读。返回是否发生 reload。 */
  refreshIfFileChanged(): boolean {
    const ledgerKey = mirrorStatSignature(this.ledgerPath);
    const guardKey = mirrorStatSignature(this.guardStatePath);
    if (this.loaded && ledgerKey === this.ledgerStatKey && guardKey === this.guardStatKey) return false;
    this.loaded = true;
    this.ledgerStatKey = ledgerKey;
    this.guardStatKey = guardKey;
    this.refreshCountFlag += 1;
    this.resetUnavailable(null);
    if (ledgerKey === 'missing') {
      this.resetUnavailable('missing');
      this.availableFlag = false;
      this.missingFlag = true;
      return true;
    }
    if (ledgerKey.startsWith('stat_error:')) {
      this.resetUnavailable(ledgerKey);
      return true;
    }
    let buffer: Buffer;
    try {
      buffer = readFileSync(this.ledgerPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      this.resetUnavailable(code === 'ENOENT' ? 'missing' : `read_error:${String(code ?? 'unknown')}`);
      return true;
    }
    const parsed = parseMirrorLedgerBytes(buffer);
    if (!parsed.ok) {
      this.resetUnavailable(parsed.reason ?? 'ledger_unavailable');
      this.tornTailFlag = parsed.tornTail === true;
      return true;
    }
    const guard = mirrorParseGuardState(this.guardStatePath);
    if (!guard.ok) {
      this.resetUnavailable(guard.reason ?? 'guard_state_invalid');
      this.rowsFlag = parsed.rows;
      return true;
    }
    const views = mirrorRowsToViews(parsed.rows);
    const pending = mirrorPendingViews(parsed.rows);
    const combined = [...views, ...pending];
    this.rowsFlag = parsed.rows;
    this.viewsFlag = views;
    this.pendingViewsFlag = pending;
    this.indexFlag = deletionCore.indexViews(combined) as Record<string, unknown>;
    this.incompleteFlag = (guard.state.incompleteNamespaces as Record<string, unknown>) ?? {};
    this.watermarkFlag = (guard.state.scopeGuardWatermark as Record<string, unknown>) ?? {};
    this.missingFlag = false;
    this.availableFlag = true;
    this.reasonFlag = null;
    this.stateFlag = Object.keys(this.incompleteFlag).length > 0
      ? 'incomplete_scope_guard'
      : parsed.rows.some((row) => deletionCore.isPlainObject(row)
        && row.event === 'committed' && row.originIncomplete === true)
        ? 'origin_incomplete'
        : 'healthy';
    return true;
  }

  private resetUnavailable(reason: string | null): void {
    this.availableFlag = false;
    this.missingFlag = false;
    this.reasonFlag = reason;
    this.tornTailFlag = false;
    this.rowsFlag = [];
    this.viewsFlag = [];
    this.pendingViewsFlag = [];
    this.indexFlag = deletionCore.indexViews([]) as Record<string, unknown>;
    this.incompleteFlag = {};
    this.watermarkFlag = {};
    this.stateFlag = 'unavailable';
  }

  get available(): boolean {
    this.refreshIfFileChanged();
    return this.availableFlag;
  }

  get missing(): boolean {
    this.refreshIfFileChanged();
    return this.missingFlag;
  }

  get reason(): string | null {
    this.refreshIfFileChanged();
    return this.reasonFlag;
  }

  get tornTail(): boolean {
    this.refreshIfFileChanged();
    return this.tornTailFlag;
  }

  get rows(): Record<string, unknown>[] {
    this.refreshIfFileChanged();
    return this.rowsFlag.slice();
  }

  get views(): Record<string, unknown>[] {
    this.refreshIfFileChanged();
    return this.viewsFlag.slice();
  }

  get pendingViews(): Record<string, unknown>[] {
    this.refreshIfFileChanged();
    return this.pendingViewsFlag.slice();
  }

  get index(): Record<string, unknown> {
    this.refreshIfFileChanged();
    return this.indexFlag;
  }

  get incompleteNamespaces(): Record<string, unknown> {
    this.refreshIfFileChanged();
    return { ...this.incompleteFlag };
  }

  get scopeGuardWatermark(): Record<string, unknown> {
    this.refreshIfFileChanged();
    return JSON.parse(JSON.stringify(this.watermarkFlag)) as Record<string, unknown>;
  }

  private computeLedgerState(): DeletionLedgerState {
    return this.availableFlag ? this.stateFlag : 'unavailable';
  }

  get ledgerState(): DeletionLedgerState {
    this.refreshIfFileChanged();
    return this.computeLedgerState();
  }

  stats(): SidecarDeletionMirrorStats {
    this.refreshIfFileChanged();
    return {
      available: this.availableFlag,
      missing: this.missingFlag,
      reason: this.reasonFlag,
      ledgerState: this.computeLedgerState(),
      ledgerPath: this.ledgerPath,
      guardStatePath: this.guardStatePath,
      rows: this.rowsFlag.length,
      views: this.viewsFlag.length,
      pendingViews: this.pendingViewsFlag.length,
      statKey: this.ledgerStatKey,
      guardStatKey: this.guardStatKey,
      refreshCount: this.refreshCountFlag,
    };
  }

  /** 本地共享 evaluateDeletion（与 capability 同纯函数），不依赖列表 query。 */
  evaluateDeletion(rawOrigin: unknown, guardCtx: Record<string, unknown> = {}): Record<string, unknown> {
    this.refreshIfFileChanged();
    if (!this.availableFlag) {
      return {
        action: 'unavailable',
        code: 'deletion_ledger_unavailable',
        httpStatus: 503,
        state: 'unavailable',
        ledgerState: 'unavailable',
        retryable: true,
      };
    }
    const state = this.computeLedgerState();
    return deletionCore.evaluateDeletion(this.indexFlag, rawOrigin, {
      ...guardCtx,
      ledgerState: state,
      incompleteNs: { ...this.incompleteFlag, ...(deletionCore.isPlainObject(guardCtx.incompleteNs) ? guardCtx.incompleteNs as Record<string, unknown> : {}) },
      externalTombstoneViews: [],
    }) as Record<string, unknown>;
  }

  /** 与 capability queryDeletionService 同语义的镜像/离线查询。 */
  query(query: unknown): Record<string, unknown> {
    this.refreshIfFileChanged();
    const state = this.computeLedgerState();
    const combined = [...this.viewsFlag, ...this.pendingViewsFlag];
    if (state === 'unavailable') {
      return deletionCore.queryDeletionService(query, {
        ledgerState: 'unavailable',
        views: [],
        index: deletionCore.indexViews([]),
        pendingIntents: [],
        guardCtx: { ledgerState: 'unavailable', incompleteNs: {} },
      }) as Record<string, unknown>;
    }
    return deletionCore.queryDeletionService(query, {
      ledgerState: state,
      views: combined,
      index: deletionCore.indexViews(combined),
      pendingIntents: this.pendingViewsFlag,
      guardCtx: { ledgerState: state, incompleteNs: this.incompleteFlag },
    }) as Record<string, unknown>;
  }

  /** 供测试/诊断读取的当前时钟；不写盘。 */
  now(): number {
    return this.nowFn();
  }
}

export function createSidecarDeletionMirror(
  options: string | SidecarDeletionMirrorOptions,
): SidecarDeletionMirrorStore {
  return new SidecarDeletionMirrorStore(options);
}

/** 写前预检：本地 mirror evaluateDeletion，返回统一 allow/block/unavailable 结构。 */
export function evaluateSidecarDeletionPreflight(
  mirror: SidecarDeletionMirrorStore,
  rawOrigin: unknown,
  guardCtx: Record<string, unknown> = {},
): Record<string, unknown> {
  const evaluation = mirror.evaluateDeletion(rawOrigin, guardCtx);
  return {
    ...evaluation,
    allow: evaluation.action === 'allow',
    blocked: evaluation.action !== 'allow',
  };
}

/**
 * Q7 transport-only 离线视图：仅在本地 mirror healthy 时返回 status:'ok',
 * ledgerState:'mirror_offline', degraded:true；incomplete/unavailable/异常 → 503。
 */
export function querySidecarDeletionViewsOffline(
  mirror: SidecarDeletionMirrorStore,
  query: unknown,
): Record<string, unknown> {
  let result: Record<string, unknown>;
  try {
    mirror.refreshIfFileChanged();
    const state = mirror.ledgerState;
    if (state !== 'healthy') {
      return {
        httpStatus: 503,
        status: 'unavailable',
        code: 'deletion_ledger_unavailable',
        mode: 'list',
        ledgerState: state,
        matches: [],
        committed: [],
        pendingIntents: [],
        blocked: true,
        retryable: true,
      };
    }
    result = mirror.query(query);
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === 'validation_failed') throw error;
    return {
      httpStatus: 503,
      status: 'unavailable',
      code: 'deletion_ledger_unavailable',
      mode: 'list',
      ledgerState: 'unavailable',
      matches: [],
      committed: [],
      pendingIntents: [],
      blocked: true,
      retryable: true,
    };
  }
  if (result.httpStatus === 503 || result.status === 'unavailable') {
    return {
      ...result,
      httpStatus: 503,
      status: 'unavailable',
      code: 'deletion_ledger_unavailable',
      ledgerState: 'unavailable',
      blocked: true,
      retryable: true,
    };
  }
  return {
    ...result,
    ledgerState: 'mirror_offline',
    degraded: true,
  };
}

// ---------------------------------------------------------------------------
// S2 extraction-deletion batch ledger（0600 JSONL 链式 checksum / migrateV1 / pending 视图）
// ---------------------------------------------------------------------------

const EXTRACTION_BATCH_LEDGER_FILE_NAME = 'extraction-batch-ledger.jsonl';
const EXTRACTION_BATCH_LEDGER_SCHEMA = 2;
const MAX_BATCH_LEDGER_LINE_BYTES = 64 * 1024;

function batchLedgerError(message: string, code = 'extraction_batch_ledger_unavailable'): Error {
  const error: Error & { code?: string } = new Error(message);
  error.code = code;
  return error;
}

function batchLedgerFsyncDir(dirPath: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(dirPath, 'r');
    fsyncSync(fd);
  } catch {
    // 某些文件系统不支持目录 fsync；文件 fsync + rename 仍为持久边界。
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function batchLedgerAtomicWrite(filePath: string, text: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const fdDir = openSync(dir, 'r');
    try {
      // best effort chmod via fs.chmod unavailable in sync import list; use mode at mkdir/open.
      void fdDir;
    } finally {
      closeSync(fdDir);
    }
  } catch { /* ignore */ }
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, 'wx', 0o600);
    const buffer = Buffer.from(text, 'utf8');
    writeSync(fd, buffer, 0, buffer.length, 0);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tmpPath, filePath);
    batchLedgerFsyncDir(dir);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

function batchLedgerAppendDurable(filePath: string, line: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'a', 0o600);
    const buffer = Buffer.from(line, 'utf8');
    writeSync(fd, buffer);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    batchLedgerFsyncDir(dir);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    throw error;
  }
}

function batchLedgerComputeChecksum(rowWithoutChecksum: Record<string, unknown>): string {
  return deletionCore.sha256Hex(deletionCore.canonicalJsonStrict(rowWithoutChecksum));
}

function batchLedgerEncodeLine(
  payload: Record<string, unknown>,
  seq: number,
  prevHash: string,
): { line: string; row: ExtractionBatchLedgerRow } {
  const body: Record<string, unknown> = { ...payload, seq, prevHash };
  for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
  const checksum = batchLedgerComputeChecksum(body);
  const row = { ...body, checksum } as unknown as ExtractionBatchLedgerRow;
  const line = deletionCore.canonicalJsonStrict(row);
  if (Buffer.byteLength(line, 'utf8') > MAX_BATCH_LEDGER_LINE_BYTES) {
    throw batchLedgerError('batch ledger line exceeds 64KiB', 'extraction_batch_ledger_invalid');
  }
  return { line: `${line}\n`, row };
}

function batchLedgerValidateEntryShape(entry: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if (entry.recordType !== 'extraction_batch') errors.push('recordType_invalid');
  if (entry.ledgerVersion !== 1) errors.push('ledgerVersion_invalid');
  if (deletionCore.safeStr(entry.batchId, 160) === undefined) errors.push('batchId_invalid');
  if (entry.extractionId !== undefined && deletionCore.safeStr(entry.extractionId, 160) === undefined) errors.push('extractionId_invalid');
  if (entry.status !== 'pending' && entry.status !== 'completed' && entry.status !== 'failed') errors.push('status_invalid');
  if (!deletionCore.isSafeTime(entry.createdAt)) errors.push('createdAt_invalid');
  if (!deletionCore.isSafeTime(entry.updatedAt)) errors.push('updatedAt_invalid');
  if (entry.reason !== undefined && deletionCore.safeStr(entry.reason, 128) === undefined) errors.push('reason_invalid');
  for (const field of ['requestIds', 'stagingChunkIds']) {
    const value = entry[field];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((v) => deletionCore.safeStr(v, 256) === undefined)) errors.push(`${field}_invalid`);
  }
  for (const key of Object.keys(entry)) {
    if (MIRROR_FORBIDDEN_CONTENT_KEYS.has(key)) errors.push(`forbidden_key:${key}`);
  }
  return errors;
}

function batchLedgerValidateRow(row: unknown, previous: Record<string, unknown> | null, index: number): string[] {
  if (!deletionCore.isPlainObject(row)) return ['row_not_object'];
  const r = row as Record<string, unknown>;
  if (index === 0) {
    const errors: string[] = [];
    if (r.recordType !== 'extraction_batch') errors.push('recordType_invalid');
    if (r.ledgerVersion !== 1) errors.push('ledgerVersion_invalid');
    if (r.event !== 'meta') errors.push('meta_event_required');
    if (r.seq !== 0) errors.push('meta_seq_must_be_zero');
    if (r.prevHash !== '0'.repeat(64)) errors.push('meta_prevhash_must_be_zero');
    if (r.schema !== 1 && r.schema !== 2) errors.push('meta_schema_invalid');
    if (r.createdAt !== undefined && !deletionCore.isSafeTime(r.createdAt)) errors.push('meta_created_at_invalid');
    for (const key of Object.keys(r)) {
      if (!['event', 'recordType', 'ledgerVersion', 'schema', 'seq', 'prevHash', 'checksum', 'createdAt'].includes(key)) {
        errors.push(`meta_unknown_key:${key}`);
      }
    }
    return errors;
  }
  if (!previous) return ['missing_previous_row'];
  const errors = batchLedgerValidateEntryShape(r);
  if (r.event !== 'batch_upsert' && r.event !== 'batch_settled' && r.event !== 'batch_failed') errors.push('event_invalid');
  if (r.seq !== (previous.seq as number) + 1) errors.push('seq_not_incremental');
  if (r.prevHash !== previous.checksum) errors.push('prevHash_chain_mismatch');
  return errors;
}

function batchLedgerValidateRows(rows: unknown[]): { ok: boolean; errors: string[]; schema: number | null } {
  if (!Array.isArray(rows) || rows.length === 0) return { ok: false, errors: ['empty_ledger'], schema: null };
  const errors: string[] = [];
  let previous: Record<string, unknown> | null = null;
  for (let i = 0; i < rows.length; i += 1) {
    for (const err of batchLedgerValidateRow(rows[i], previous, i)) errors.push(`row${i}:${err}`);
    previous = deletionCore.isPlainObject(rows[i]) ? rows[i] as Record<string, unknown> : null;
  }
  const schema = deletionCore.isPlainObject(rows[0]) && typeof (rows[0] as Record<string, unknown>).schema === 'number'
    ? (rows[0] as Record<string, unknown>).schema as number
    : null;
  return { ok: errors.length === 0, errors, schema };
}

function batchLedgerParseLine(line: string): { ok: boolean; row?: Record<string, unknown>; reason?: string } {
  if (typeof line !== 'string' || line.length === 0) return { ok: false, reason: 'empty_line' };
  if (Buffer.byteLength(line, 'utf8') > MAX_BATCH_LEDGER_LINE_BYTES) return { ok: false, reason: 'line_too_long' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  if (!deletionCore.isPlainObject(parsed)) return { ok: false, reason: 'line_not_object' };
  const row = parsed as Record<string, unknown>;
  if (!deletionCore.isSafeTime(row.seq)) return { ok: false, reason: 'seq_invalid' };
  if (typeof row.prevHash !== 'string' || !/^[0-9a-f]{64}$/.test(row.prevHash)) return { ok: false, reason: 'prev_hash_invalid' };
  if (typeof row.checksum !== 'string' || !/^[0-9a-f]{64}$/.test(row.checksum)) return { ok: false, reason: 'checksum_invalid' };
  let canonical: string;
  try {
    canonical = deletionCore.canonicalJsonStrict(row);
  } catch {
    return { ok: false, reason: 'canonical_invalid' };
  }
  if (canonical !== line) return { ok: false, reason: 'not_canonical_line' };
  const withoutChecksum: Record<string, unknown> = { ...row };
  delete withoutChecksum.checksum;
  let expected: string;
  try {
    expected = batchLedgerComputeChecksum(withoutChecksum);
  } catch {
    return { ok: false, reason: 'checksum_input_invalid' };
  }
  if (expected !== row.checksum) return { ok: false, reason: 'checksum_mismatch' };
  return { ok: true, row };
}

function batchLedgerParseChainBytes(buffer: Buffer): {
  ok: boolean;
  rows: Record<string, unknown>[];
  schema: number | null;
  reason?: string;
  tornTail: boolean;
} {
  if (buffer.length === 0) return { ok: false, rows: [], schema: null, reason: 'empty', tornTail: false };
  const chunks: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0x0a) {
      chunks.push(buffer.subarray(start, i));
      start = i + 1;
    }
  }
  const tail = buffer.subarray(start);
  if (tail.length > 0) return { ok: false, rows: [], schema: null, reason: 'non_newline_tail', tornTail: true };
  const rows: Record<string, unknown>[] = [];
  for (const chunk of chunks) {
    const text = chunk.toString('utf8');
    if (Buffer.compare(Buffer.from(text, 'utf8'), chunk) !== 0) {
      return { ok: false, rows: [], schema: null, reason: 'invalid_utf8', tornTail: false };
    }
    const parsed = batchLedgerParseLine(text);
    if (!parsed.ok || !parsed.row) {
      return { ok: false, rows: [], schema: null, reason: parsed.reason ?? 'invalid_line', tornTail: false };
    }
    rows.push(parsed.row);
  }
  const validation = batchLedgerValidateRows(rows);
  if (!validation.ok) {
    return { ok: false, rows: [], schema: null, reason: `validation_failed:${validation.errors.slice(0, 5).join(';')}`, tornTail: false };
  }
  return { ok: true, rows, schema: validation.schema, tornTail: false };
}

/** Legacy v1（无链式 metadata 的行）解析；只接受稳定字段白名单。 */
function batchLedgerParseLegacyV1(buffer: Buffer): {
  ok: boolean;
  entries: ExtractionBatchLedgerEntry[];
  reason?: string;
} {
  if (buffer.length === 0) return { ok: false, entries: [], reason: 'empty' };
  const chunks: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0x0a) {
      chunks.push(buffer.subarray(start, i));
      start = i + 1;
    }
  }
  if (buffer.subarray(start).length > 0) return { ok: false, entries: [], reason: 'non_newline_tail' };
  const entries: ExtractionBatchLedgerEntry[] = [];
  for (const chunk of chunks) {
    const text = chunk.toString('utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { ok: false, entries: [], reason: 'legacy_invalid_json' };
    }
    if (!deletionCore.isPlainObject(parsed)) return { ok: false, entries: [], reason: 'legacy_not_object' };
    const row = parsed as Record<string, unknown>;
    // 链式账本损坏时绝不能降级当成 legacy v1：出现任何链式字段即拒。
    if (row.seq !== undefined || row.prevHash !== undefined || row.checksum !== undefined
      || (typeof row.event === 'string' && row.event.startsWith('batch_'))) {
      return { ok: false, entries: [], reason: 'legacy_chain_like_row' };
    }
    if (row.event === 'meta') continue;
    if (row.recordType !== 'extraction_batch' || row.ledgerVersion !== 1) {
      return { ok: false, entries: [], reason: 'legacy_header_invalid' };
    }
    const entryCandidate: Record<string, unknown> = {
      recordType: 'extraction_batch',
      ledgerVersion: 1,
      batchId: row.batchId,
      ...(row.extractionId !== undefined ? { extractionId: row.extractionId } : {}),
      status: row.status,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt ?? row.createdAt,
      ...(row.reason !== undefined ? { reason: row.reason } : {}),
      ...(row.requestIds !== undefined ? { requestIds: row.requestIds } : {}),
      ...(row.stagingChunkIds !== undefined ? { stagingChunkIds: row.stagingChunkIds } : {}),
    };
    const errors = batchLedgerValidateEntryShape(entryCandidate);
    if (errors.length > 0) return { ok: false, entries: [], reason: `legacy_validation_failed:${errors.slice(0, 5).join(';')}` };
    entries.push({
      batchId: String(entryCandidate.batchId),
      ...(typeof entryCandidate.extractionId === 'string' ? { extractionId: entryCandidate.extractionId } : {}),
      status: entryCandidate.status as ExtractionBatchLedgerEntry['status'],
      createdAt: Number(entryCandidate.createdAt),
      updatedAt: Number(entryCandidate.updatedAt),
      ...(typeof entryCandidate.reason === 'string' ? { reason: entryCandidate.reason } : {}),
      ...(Array.isArray(entryCandidate.requestIds) ? { requestIds: [...entryCandidate.requestIds as string[]] } : {}),
      ...(Array.isArray(entryCandidate.stagingChunkIds) ? { stagingChunkIds: [...entryCandidate.stagingChunkIds as string[]] } : {}),
    });
  }
  return { ok: true, entries };
}

function batchLedgerSerializeRows(
  entries: readonly ExtractionBatchLedgerEntry[],
  createdAt = 0,
  schema = EXTRACTION_BATCH_LEDGER_SCHEMA,
): { text: string; rows: ExtractionBatchLedgerRow[] } {
  const metaBase = {
    event: 'meta',
    recordType: 'extraction_batch',
    ledgerVersion: 1,
    schema,
    createdAt: deletionCore.isSafeTime(createdAt) ? createdAt : 0,
  };
  const meta = batchLedgerEncodeLine(metaBase, 0, '0'.repeat(64));
  const rows: ExtractionBatchLedgerRow[] = [meta.row];
  let prevHash = meta.row.checksum;
  let seq = 1;
  for (const entry of entries) {
    const event = entry.status === 'pending' ? 'batch_upsert' : entry.status === 'completed' ? 'batch_settled' : 'batch_failed';
    const payload: Record<string, unknown> = {
      recordType: 'extraction_batch',
      ledgerVersion: 1,
      event,
      batchId: entry.batchId,
      ...(entry.extractionId !== undefined ? { extractionId: entry.extractionId } : {}),
      status: entry.status,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
      ...(entry.requestIds !== undefined ? { requestIds: [...entry.requestIds] } : {}),
      ...(entry.stagingChunkIds !== undefined ? { stagingChunkIds: [...entry.stagingChunkIds] } : {}),
    };
    const line = batchLedgerEncodeLine(payload, seq, prevHash);
    rows.push(line.row);
    prevHash = line.row.checksum;
    seq += 1;
  }
  const text = `${rows.map((row) => deletionCore.canonicalJsonStrict(row)).join('\n')}\n`;
  return { text, rows };
}

/**
 * Sidecar extraction 删除批账本：0600 JSONL、链式 seq/prevHash/checksum、
 * migrateV1 原子升级、pending 视图与 corruption fail-closed（不建第二权威）。
 */
export class ExtractionDeletionBatchLedger {
  readonly dataDir: string | null;
  readonly filePath: string;
  private readonly nowFn: () => number;
  private loaded = false;
  private statKey = 'uninitialized';
  private availableFlag = false;
  private missingFlag = true;
  private reasonFlag: string | null = 'not_loaded';
  private legacyV1Flag = false;
  private schemaFlag: number | null = null;
  private rowsFlag: Record<string, unknown>[] = [];
  private entriesFlag: Map<string, ExtractionBatchLedgerEntry> = new Map();
  private refreshCountFlag = 0;

  constructor(options: string | ExtractionBatchLedgerOptions) {
    const opts = typeof options === 'string' ? { dataDir: options } : options;
    const dataDir = typeof opts.dataDir === 'string' && opts.dataDir.length > 0 ? opts.dataDir : null;
    const filePath = typeof opts.filePath === 'string' && opts.filePath.length > 0
      ? opts.filePath
      : dataDir ? join(dataDir, EXTRACTION_BATCH_LEDGER_FILE_NAME) : null;
    if (!filePath) throw batchLedgerError('ExtractionDeletionBatchLedger requires dataDir or filePath', 'extraction_batch_ledger_invalid');
    this.dataDir = dataDir;
    this.filePath = filePath;
    this.nowFn = opts.now ?? Date.now;
  }

  refreshIfFileChanged(): boolean {
    const key = mirrorStatSignature(this.filePath);
    if (this.loaded && key === this.statKey) return false;
    this.loaded = true;
    this.statKey = key;
    this.refreshCountFlag += 1;
    this.availableFlag = false;
    this.missingFlag = false;
    this.reasonFlag = null;
    this.legacyV1Flag = false;
    this.schemaFlag = null;
    this.rowsFlag = [];
    this.entriesFlag = new Map();
    if (key === 'missing') {
      this.missingFlag = true;
      this.availableFlag = true;
      this.reasonFlag = null;
      return true;
    }
    if (key.startsWith('stat_error:')) {
      this.reasonFlag = key;
      return true;
    }
    let buffer: Buffer;
    try {
      buffer = readFileSync(this.filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        this.missingFlag = true;
        this.availableFlag = true;
        this.reasonFlag = null;
      } else {
        this.reasonFlag = `read_error:${String(code ?? 'unknown')}`;
      }
      return true;
    }
    const chain = batchLedgerParseChainBytes(buffer);
    if (chain.ok) {
      this.rowsFlag = chain.rows;
      this.schemaFlag = chain.schema;
      this.availableFlag = true;
      this.rebuildEntries();
      return true;
    }
    const legacy = batchLedgerParseLegacyV1(buffer);
    if (legacy.ok) {
      const latest = new Map<string, ExtractionBatchLedgerEntry>();
      for (const entry of legacy.entries) latest.set(entry.batchId, entry);
      this.entriesFlag = latest;
      this.rowsFlag = [];
      this.legacyV1Flag = true;
      this.schemaFlag = 1;
      this.availableFlag = true;
      return true;
    }
    this.reasonFlag = chain.reason ?? legacy.reason ?? 'batch_ledger_unavailable';
    return true;
  }

  private rebuildEntries(): void {
    const latest = new Map<string, ExtractionBatchLedgerEntry>();
    for (const row of this.rowsFlag) {
      if (row.event === 'meta') continue;
      const entry: ExtractionBatchLedgerEntry = {
        batchId: String(row.batchId),
        ...(typeof row.extractionId === 'string' ? { extractionId: row.extractionId } : {}),
        status: row.status as ExtractionBatchLedgerEntry['status'],
        createdAt: Number(row.createdAt),
        updatedAt: Number(row.updatedAt),
        ...(typeof row.reason === 'string' ? { reason: row.reason } : {}),
        ...(Array.isArray(row.requestIds) ? { requestIds: [...row.requestIds as string[]] } : {}),
        ...(Array.isArray(row.stagingChunkIds) ? { stagingChunkIds: [...row.stagingChunkIds as string[]] } : {}),
      };
      latest.set(entry.batchId, entry);
    }
    this.entriesFlag = latest;
  }

  private requireAvailable(): void {
    this.refreshIfFileChanged();
    if (!this.availableFlag) {
      throw batchLedgerError(`extraction batch ledger unavailable: ${String(this.reasonFlag)}`);
    }
  }

  get available(): boolean {
    this.refreshIfFileChanged();
    return this.availableFlag;
  }

  get missing(): boolean {
    this.refreshIfFileChanged();
    return this.missingFlag;
  }

  get reason(): string | null {
    this.refreshIfFileChanged();
    return this.reasonFlag;
  }

  get legacyV1(): boolean {
    this.refreshIfFileChanged();
    return this.legacyV1Flag;
  }

  get schema(): number | null {
    this.refreshIfFileChanged();
    return this.schemaFlag;
  }

  stats(): ExtractionBatchLedgerStats {
    this.refreshIfFileChanged();
    const entries = [...this.entriesFlag.values()];
    return {
      available: this.availableFlag,
      missing: this.missingFlag,
      reason: this.reasonFlag,
      filePath: this.filePath,
      rows: this.rowsFlag.length,
      batches: entries.length,
      pending: entries.filter((entry) => entry.status === 'pending').length,
      statKey: this.statKey,
      refreshCount: this.refreshCountFlag,
    };
  }

  entries(): ExtractionBatchLedgerEntry[] {
    this.refreshIfFileChanged();
    if (!this.availableFlag) throw batchLedgerError(`extraction batch ledger unavailable: ${String(this.reasonFlag)}`);
    return [...this.entriesFlag.values()].map((entry) => ({
      ...entry,
      ...(entry.requestIds ? { requestIds: [...entry.requestIds] } : {}),
      ...(entry.stagingChunkIds ? { stagingChunkIds: [...entry.stagingChunkIds] } : {}),
    }));
  }

  latest(batchId: string): ExtractionBatchLedgerEntry | null {
    this.refreshIfFileChanged();
    if (!this.availableFlag) throw batchLedgerError(`extraction batch ledger unavailable: ${String(this.reasonFlag)}`);
    const entry = this.entriesFlag.get(batchId);
    return entry ? { ...entry, ...(entry.requestIds ? { requestIds: [...entry.requestIds] } : {}) } : null;
  }

  pendingViews(): ExtractionBatchLedgerPendingView[] {
    this.refreshIfFileChanged();
    if (!this.availableFlag) throw batchLedgerError(`extraction batch ledger unavailable: ${String(this.reasonFlag)}`);
    return [...this.entriesFlag.values()]
      .filter((entry) => entry.status === 'pending')
      .map((entry) => ({
        batchId: entry.batchId,
        ...(entry.extractionId !== undefined ? { extractionId: entry.extractionId } : {}),
        status: 'pending' as const,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
        ...(entry.requestIds !== undefined ? { requestIds: [...entry.requestIds] } : {}),
        ...(entry.stagingChunkIds !== undefined ? { stagingChunkIds: [...entry.stagingChunkIds] } : {}),
      }));
  }

  nonTerminalCount(): number {
    return this.pendingViews().length;
  }

  /** migrateV1：原子把 legacy 无链行或 schema:1 链式账本升级为 schema:2 链式账本。 */
  migrateV1(): { migrated: boolean; schema: number; batches: number } {
    this.requireAvailable();
    if (!this.legacyV1Flag && this.schemaFlag === EXTRACTION_BATCH_LEDGER_SCHEMA) {
      return { migrated: false, schema: EXTRACTION_BATCH_LEDGER_SCHEMA, batches: this.entriesFlag.size };
    }
    if (!this.legacyV1Flag && this.schemaFlag !== 1) {
      if (this.missingFlag) return { migrated: false, schema: EXTRACTION_BATCH_LEDGER_SCHEMA, batches: 0 };
      throw batchLedgerError('unsupported extraction batch ledger schema', 'extraction_batch_ledger_invalid');
    }
    const entries = [...this.entriesFlag.values()];
    const { text, rows } = batchLedgerSerializeRows(entries, this.nowFn(), EXTRACTION_BATCH_LEDGER_SCHEMA);
    const validation = batchLedgerValidateRows(rows);
    if (!validation.ok) throw batchLedgerError('batch ledger migration validation failed', 'extraction_batch_ledger_invalid');
    batchLedgerAtomicWrite(this.filePath, text);
    this.statKey = 'uninitialized';
    this.loaded = false;
    this.refreshIfFileChanged();
    if (!this.availableFlag || this.schemaFlag !== EXTRACTION_BATCH_LEDGER_SCHEMA) {
      throw batchLedgerError('batch ledger migration readback failed');
    }
    return { migrated: true, schema: this.schemaFlag, batches: this.entriesFlag.size };
  }

  private appendEntry(entry: ExtractionBatchLedgerEntry): ExtractionBatchLedgerEntry {
    this.requireAvailable();
    const normalizedEntry: ExtractionBatchLedgerEntry = {
      batchId: entry.batchId,
      ...(entry.extractionId !== undefined ? { extractionId: entry.extractionId } : {}),
      status: entry.status,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
      ...(entry.requestIds !== undefined ? { requestIds: deletionCore.uniqSorted(entry.requestIds, 256) } : {}),
      ...(entry.stagingChunkIds !== undefined ? { stagingChunkIds: deletionCore.uniqSorted(entry.stagingChunkIds, 256) } : {}),
    };
    const normalized: Record<string, unknown> = {
      recordType: 'extraction_batch',
      ledgerVersion: 1,
      ...normalizedEntry,
    };
    const errors = batchLedgerValidateEntryShape(normalized);
    if (errors.length > 0) throw batchLedgerError(`invalid batch ledger entry: ${errors.join(';')}`, 'extraction_batch_ledger_invalid');
    if (this.legacyV1Flag || this.schemaFlag === 1) this.migrateV1();
    this.requireAvailable();
    if (this.missingFlag || this.rowsFlag.length === 0) {
      const { text, rows } = batchLedgerSerializeRows([normalizedEntry], normalizedEntry.createdAt, EXTRACTION_BATCH_LEDGER_SCHEMA);
      const validation = batchLedgerValidateRows(rows);
      if (!validation.ok) throw batchLedgerError('batch ledger initial row invalid', 'extraction_batch_ledger_invalid');
      batchLedgerAtomicWrite(this.filePath, text);
    } else {
      const last = this.rowsFlag[this.rowsFlag.length - 1]!;
      const event = normalizedEntry.status === 'pending' ? 'batch_upsert' : normalizedEntry.status === 'completed' ? 'batch_settled' : 'batch_failed';
      const payload: Record<string, unknown> = {
        recordType: 'extraction_batch',
        ledgerVersion: 1,
        event,
        ...normalizedEntry,
      };
      const encoded = batchLedgerEncodeLine(payload, Number(last.seq) + 1, String(last.checksum));
      const candidate = [...this.rowsFlag, encoded.row];
      const validation = batchLedgerValidateRows(candidate);
      if (!validation.ok) throw batchLedgerError(`batch ledger row invalid: ${validation.errors.join(';')}`, 'extraction_batch_ledger_invalid');
      batchLedgerAppendDurable(this.filePath, encoded.line);
      try { chmodSync(this.filePath, 0o600); } catch { /* ignore */ }
    }
    this.statKey = 'uninitialized';
    this.loaded = false;
    this.refreshIfFileChanged();
    const stored = this.entriesFlag.get(normalizedEntry.batchId);
    if (!stored) throw batchLedgerError('batch ledger write readback failed');
    return stored;
  }

  /** Upsert 批状态；终态（completed/failed）不得回退 pending，禁止覆盖已完成同键为不同终态。 */
  upsertBatch(input: {
    batchId: string;
    extractionId?: string;
    status: 'pending' | 'completed' | 'failed';
    createdAt: number;
    updatedAt?: number;
    reason?: string;
    requestIds?: readonly string[];
    stagingChunkIds?: readonly string[];
  }): ExtractionBatchLedgerEntry {
    this.requireAvailable();
    if (!deletionCore.safeStr(input.batchId, 160)) {
      throw batchLedgerError('batchId invalid', 'extraction_batch_ledger_invalid');
    }
    for (const key of Object.keys(input as Record<string, unknown>)) {
      if (MIRROR_FORBIDDEN_CONTENT_KEYS.has(key)) {
        throw batchLedgerError(`invalid batch ledger entry: forbidden_key:${key}`, 'extraction_batch_ledger_invalid');
      }
    }
    const existing = this.entriesFlag.get(input.batchId);
    const now = typeof input.updatedAt === 'number' && deletionCore.isSafeTime(input.updatedAt)
      ? input.updatedAt
      : this.nowFn();
    if (existing && existing.status !== 'pending' && input.status === 'pending') {
      throw batchLedgerError('terminal extraction batch cannot regress to pending', 'extraction_batch_ledger_invalid');
    }
    if (existing && existing.status !== 'pending' && existing.status !== input.status) {
      throw batchLedgerError('terminal extraction batch status conflict', 'extraction_batch_ledger_invalid');
    }
    if (existing && existing.status === input.status && existing.reason === input.reason
      && existing.updatedAt === now) {
      return { ...existing };
    }
    return this.appendEntry({
      batchId: input.batchId,
      ...(input.extractionId !== undefined ? { extractionId: input.extractionId } : existing?.extractionId !== undefined ? { extractionId: existing.extractionId } : {}),
      status: input.status,
      createdAt: existing?.createdAt ?? input.createdAt,
      updatedAt: now,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.requestIds !== undefined ? { requestIds: [...input.requestIds] } : existing?.requestIds ? { requestIds: [...existing.requestIds] } : {}),
      ...(input.stagingChunkIds !== undefined ? { stagingChunkIds: [...input.stagingChunkIds] } : existing?.stagingChunkIds ? { stagingChunkIds: [...existing.stagingChunkIds] } : {}),
    });
  }

  settleBatch(
    batchId: string,
    status: 'completed' | 'failed',
    reason?: string,
    options: { extractionId?: string; requestIds?: readonly string[]; stagingChunkIds?: readonly string[]; createdAt?: number } = {},
  ): ExtractionBatchLedgerEntry {
    const now = this.nowFn();
    return this.upsertBatch({
      batchId,
      ...(options.extractionId !== undefined ? { extractionId: options.extractionId } : {}),
      status,
      createdAt: options.createdAt ?? now,
      updatedAt: now,
      ...(reason !== undefined ? { reason } : {}),
      ...(options.requestIds !== undefined ? { requestIds: options.requestIds } : {}),
      ...(options.stagingChunkIds !== undefined ? { stagingChunkIds: options.stagingChunkIds } : {}),
    });
  }
}

export function openExtractionDeletionBatchLedger(
  options: string | ExtractionBatchLedgerOptions,
): ExtractionDeletionBatchLedger {
  const ledger = new ExtractionDeletionBatchLedger(options);
  ledger.refreshIfFileChanged();
  return ledger;
}

// ---------------------------------------------------------------------------
// S2 deletion batch classification helpers（online 409 / outbox replay 共用语义）
// ---------------------------------------------------------------------------

interface DeletionExtractionReconcile {
  extractionId: string;
  parentId: string;
  childIds: string[];
  survivingStagingIds: string[];
}

interface DeletionRebatchChildLike {
  id: string;
  meta?: { stagingChunkIds?: string[] };
}

interface DeletionStagingCleanupJob {
  id: string;
  parentId?: string;
  childIds?: string[];
  stagingIds: string[];
  excludeOutboxIds: string[];
  excludeExtractionIds: string[];
  extractionRecons?: DeletionExtractionReconcile[];
  createdAt: number;
}

function isDeletionConflictCode(code: string): boolean {
  // 精确区分：scope_guard_incomplete 走本地终结隔离，不按已删目标清理。
  return code === 'deleted_tombstone_prevents_resurrection';
}

interface DeletionBatchPlan {
  mirrorUnavailable: boolean;
  scopeGuardIncomplete: boolean;
  removed: number[];
  kept: number[];
  liveParentIds: Map<string, string[]>;
  audit: DeletionBatchAuditEntry[];
  removedSourceIds: Set<string>;
  prunedDetailIndices: number[];
  removedStagingIds: string[];
}

function classifyDeletionBatch(
  mirror: SidecarDeletionMirrorStore,
  endpoint: 'write' | 'detail',
  items: readonly Record<string, unknown>[],
  item: OutboxItem,
  now: number = Date.now(),
): DeletionBatchPlan {
  mirror.refreshIfFileChanged();
  const classification = classifyDeletionBatchItems({
    endpoint,
    items,
    item,
    now,
    mirror: {
      available: mirror.available,
      ledgerState: mirror.ledgerState,
      index: mirror.index,
      incompleteNamespaces: mirror.incompleteNamespaces,
    },
  });
  return {
    mirrorUnavailable: classification.mirrorUnavailable,
    scopeGuardIncomplete: classification.scopeGuardIncomplete,
    removed: classification.removed,
    kept: classification.kept,
    liveParentIds: classification.liveParentIds,
    audit: classification.audit,
    removedSourceIds: classification.removedSourceIds,
    prunedDetailIndices: classification.prunedDetailIndices,
    removedStagingIds: classification.removedStagingIds,
  };
}

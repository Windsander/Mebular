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

import { randomUUID } from 'node:crypto';
import {
  buildB1EvidenceChunks,
  evaluateB1NormalizedCandidate,
  extractionMetaForRequest,
  heuristicEvidenceForCandidate,
  prepareModelCandidateForB1,
  sortAndTrimDetailItems,
} from './b1-ingest.js';
import {
  B1_MAX_CANDIDATES_PER_BATCH,
  computeB1SourceChunkId,
  type B1EvidenceChunk,
  type B1EvidenceMeta,
} from './evidence.js';
import {
  B1_NORMALIZATION_UNICODE_VERSION,
  B1_NORMALIZATION_VERSION,
} from './normalization.js';
import { resolveB1RuntimeContext, type B1RuntimeContext } from './b1-release-gate.js';
import { isB1ModelExtractor } from './role-policy.js';
import {
  buildDetailAttestationBody,
  buildWriteAttestationBody,
  computeDetailItemDigests,
  computeWriteItemDigests,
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
import {
  LocalDeletionMirror,
  deletionEntryMatches,
  findDeletionMatchIndexed,
  type DeletionMirrorEntry,
  type DeletionMirrorIndex,
} from './deletion-mirror.js';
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
import type { DiagnosticLog } from './diagnostic-log.js';
import {
  ExtractionBatchLedger,
  type ExtractionBatchMode,
  type ExtractionBatchTerminalOutcome,
} from './extraction-batch-ledger.js';
import type {
  DetailRetentionClass,
  RawChunk,
  RuntimeDetailKind,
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
  deletedTargetSkipped: number;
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
  /** Durable write-ahead extraction batch ledger; defaults to local.root. */
  batchLedger?: ExtractionBatchLedger | null;
  /** Optional diagnostic log sink for safe deletion-exclusion audit events. */
  diagnostics?: DiagnosticLog | null;
}

interface LedgerBatchContext {
  batchId: string;
  requestId: string;
  mode: ExtractionBatchMode;
  bodyHash: string;
  sourceChunkIds?: string[];
  domain?: string;
  threadId?: string;
  createdAt?: number;
}

interface DeletionOriginContext {
  batchId?: string | null;
  requestId?: string | null;
  domain?: string | null;
  threadId?: string | null;
  createdAt?: number | null;
  b1?: boolean;
  explicit?: boolean;
}

export interface IngestBatchQueryOptions {
  since?: number | null;
  requestIds?: string[];
  clientItemIds?: string[];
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
  /** Durable batch ledger linkage for pending extractions. */
  ledgerBatch?: { batchId: string; requestId: string; mode: ExtractionBatchMode };
  /** Earliest trusted request/chunk time and authoritative route domain. */
  receivedAt?: number;
  requestId?: string;
  batchId?: string;
  originCreatedAt?: number;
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
  skipped?: boolean;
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
  b1Evidence?: B1EvidenceMeta[];
}

interface CandidateContext {
  agentId: string;
  agentName?: string;
  threadId: string | null;
  messageIds: string[];
  stagingChunkIds: string[];
  /** Resolved request identity for outgoing writes/details and deletion-origin proof. */
  requestId?: string;
  /** Resolved sidecar/B1 batch identity for deletion-origin proof and outbox meta. */
  batchId?: string;
  /** Per-candidate supporting sourceChunkIds (mapped from evidence staging ids). */
  sourceChunkIdsByItem?: Map<string, string[]>;
  /** 本次沉降的稳定 extraction id；无 staging 的 candidate-only ingest 也用它关联 outbox。 */
  extractionId?: string;
  extractor: IngestExtractorKind;
  model: string | null;
  source: 'runtime' | 'host';
  evidenceByClientItemId?: Map<string, CandidateEvidence>;
  b1?: B1RuntimeContext;
  b1Extraction?: B1CandidateExtractionMeta;
  ledgerBatch?: { batchId: string; requestId: string; mode: ExtractionBatchMode };
  receivedAt?: number;
  originCreatedAt?: number;
  domain?: string;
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

  private readonly client: CapabilityClient | null;
  private readonly models: SidecarInferenceProvider | null;
  private readonly lifecycle: LifecycleGate | null;
  private policy: SidecarPolicy | null;
  private readonly b1Dependencies: IngestServiceOptions['dependencies'] | null;
  private b1WriteIdentityPromise: Promise<B1WriteIdentity> | null = null;
  private readonly now: () => number;
  private readonly idempotencyTtlMs: number;
  private readonly extractionTtlMs: number;
  private readonly batchLedger: ExtractionBatchLedger;
  private readonly diagnostics: DiagnosticLog | null;
  private readonly deletionMirrorCache: LocalDeletionMirror;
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
  private deletedTargetSkipped = 0;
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
    this.batchLedger = options.batchLedger
      ?? new ExtractionBatchLedger({ dataDir: options.local.root, now: () => this.now() });
    this.diagnostics = options.diagnostics ?? null;
    this.deletionMirrorCache = new LocalDeletionMirror(options.local.root);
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
      deletedTargetSkipped: this.deletedTargetSkipped,
    };
  }

  private emitDeletionExcluded(kind: string, skipped: number, action: string, endpoint?: string, itemId?: string): void {
    try {
      void this.diagnostics?.append('info', 'deletion_target_excluded', {
        kind,
        skipped,
        action,
        ...(endpoint ? { endpoint } : {}),
        ...(itemId ? { itemId } : {}),
      }).catch(() => undefined);
    } catch {
      // Diagnostics must never block deletion cleanup.
    }
  }

  private async clearStagingForDeletionStrict(ids: readonly string[]): Promise<void> {
    const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))];
    if (unique.length === 0) return;
    const fail = () => new SidecarSettlementError('staging_cleanup_failed', '删除命中目标后清理 staging 失败，保留重试', {
      status: 503,
      retryable: true,
    });
    try {
      await this.local.clearStaging(unique);
      const remaining = await this.local.store.listStagingChunks({ includeExpired: true });
      const present = new Set(remaining.map((chunk) => chunk.id));
      for (const id of unique) {
        if (present.has(id)) throw fail();
      }
    } catch (error) {
      if (error instanceof SidecarSettlementError && error.code === 'staging_cleanup_failed') throw error;
      throw fail();
    }
  }

  private loadDeletionEntriesOrThrow(): { entries: DeletionMirrorEntry[]; index: DeletionMirrorIndex } {
    const { load, index } = this.deletionMirrorCache.loadWithIndex();
    if (!load.available) {
      throw new SidecarSettlementError(
        'deletion_ledger_unavailable',
        'deletion ledger 不可用，拒绝 staging/outbox 重放（fail-closed）',
        { status: 503, retryable: true, details: { reason: load.reason } },
      );
    }
    return { entries: load.entries, index };
  }

  private static recordTargetHit(index: DeletionMirrorIndex, recordIds: readonly string[]): boolean {
    for (const id of recordIds) {
      const bucket = index.byRecordId.get(id);
      if (bucket === undefined) continue;
      const entries = Array.isArray(bucket) ? bucket : [bucket];
      for (const entry of entries) {
        if (deletionEntryMatches(entry, { recordId: id })) return true;
      }
    }
    return false;
  }

  private earliestTrustedTime(...values: Array<number | null | undefined>): number | undefined {
    let earliest: number | undefined;
    for (const value of values) {
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        if (earliest === undefined || value < earliest) earliest = value;
      }
    }
    return earliest;
  }

  private sourceChunkIdOfChunk(
    chunk: RawChunk,
    agentId?: string | null,
    threadId?: string | null,
  ): string {
    const wire = (chunk as unknown as { sourceChunkId?: unknown }).sourceChunkId;
    if (typeof wire === 'string' && wire.length > 0) return wire;
    return computeB1SourceChunkId({
      agentId: chunk.agentId || agentId || '',
      threadId: chunk.threadId || threadId || '',
      messageId: chunk.messageId ?? '',
      role: chunk.role,
      chunkIndex: chunk.chunkIndex ?? 0,
      contentHash: chunk.contentHash,
    });
  }

  private sourceChunkIdsByClientItem(
    evidenceByClientItemId: Map<string, CandidateEvidence> | undefined,
    chunks: readonly RawChunk[],
    agentId: string,
    threadId: string | null,
  ): Map<string, string[]> {
    const sourceByStaging = new Map<string, string>();
    for (const chunk of chunks) {
      sourceByStaging.set(chunk.id, this.sourceChunkIdOfChunk(chunk, agentId, threadId));
    }
    const out = new Map<string, string[]>();
    if (!evidenceByClientItemId) return out;
    for (const [clientItemId, evidence] of evidenceByClientItemId) {
      const ids = new Set<string>();
      for (const stagingId of evidence.stagingChunkIds ?? []) {
        const sourceId = sourceByStaging.get(stagingId);
        if (sourceId) ids.add(sourceId);
      }
      if (ids.size > 0) out.set(clientItemId, [...ids]);
    }
    return out;
  }

  private deletionOriginContextOf(context: CandidateContext): DeletionOriginContext {
    const createdAt = this.earliestTrustedTime(context.originCreatedAt, context.receivedAt);
    const batchId = context.batchId
      ?? context.b1Extraction?.batchId
      ?? context.ledgerBatch?.batchId
      ?? null;
    return {
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(batchId ? { batchId } : {}),
      ...(context.requestId ? { requestId: context.requestId } : {}),
      ...(context.domain ? { domain: context.domain } : {}),
      ...(context.threadId ? { threadId: context.threadId } : {}),
      b1: true,
      explicit: false,
    };
  }

  private deletionOriginForChunk(
    chunk: RawChunk,
    ledger?: (LedgerBatchContext & DeletionOriginContext) | DeletionOriginContext | null,
    extra: DeletionOriginContext = {},
  ) {
    const ctx: DeletionOriginContext = ledger && typeof ledger === 'object' ? ledger as DeletionOriginContext : {};
    const createdAt = this.earliestTrustedTime(
      typeof (chunk as unknown as { at?: unknown }).at === 'number' ? (chunk as unknown as { at: number }).at : undefined,
      typeof ctx.createdAt === 'number' ? ctx.createdAt : undefined,
      extra.createdAt,
    );
    // RawChunk has no inherent domain; only trusted route/extraction domain is used.
    const domain = typeof extra.domain === 'string' && extra.domain.length > 0
      ? extra.domain
      : (typeof ctx.domain === 'string' && ctx.domain.length > 0 ? ctx.domain : undefined);
    const threadId = (typeof chunk.threadId === 'string' && chunk.threadId.length > 0 ? chunk.threadId : undefined)
      ?? (typeof ctx.threadId === 'string' && ctx.threadId.length > 0 ? ctx.threadId : undefined)
      ?? (typeof extra.threadId === 'string' && extra.threadId.length > 0 ? extra.threadId : undefined);
    const batchIds = [
      ...(typeof chunk.batchId === 'string' ? [chunk.batchId] : []),
      ...(typeof ctx.batchId === 'string' && ctx.batchId.length > 0 ? [ctx.batchId] : []),
      ...(typeof extra.batchId === 'string' && extra.batchId.length > 0 ? [extra.batchId] : []),
    ];
    const requestIds = [
      ...(typeof chunk.requestId === 'string' ? [chunk.requestId] : []),
      ...(typeof ctx.requestId === 'string' && ctx.requestId.length > 0 ? [ctx.requestId] : []),
      ...(typeof extra.requestId === 'string' && extra.requestId.length > 0 ? [extra.requestId] : []),
    ];
    return {
      sourceChunkIds: [this.sourceChunkIdOfChunk(chunk, undefined, threadId ?? null)],
      batchIds: [...new Set(batchIds)],
      requestIds: [...new Set(requestIds)],
      contentHash: typeof chunk.contentHash === 'string' ? chunk.contentHash : undefined,
      hashKind: 'chunk_text' as const,
      ...(domain ? { domain } : {}),
      ...(threadId ? { threadId } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      b1: true,
      explicit: false,
    };
  }

  private deletionOriginForWriteItem(
    item: CapabilityWriteItem,
    batchId?: string | null,
    fallbackRequestId?: string | null,
    context: DeletionOriginContext = {},
  ) {
    const raw = item as unknown as Record<string, unknown>;
    const provenance = isObject(raw.provenance) ? raw.provenance : {};
    const extraction = isObject(raw.extraction) ? raw.extraction : {};
    const provExtraction = isObject(provenance.extraction) ? provenance.extraction : {};
    const batchIds = [
      ...(typeof raw.batchId === 'string' ? [raw.batchId] : []),
      ...(typeof extraction.batchId === 'string' ? [extraction.batchId] : []),
      ...(typeof provExtraction.batchId === 'string' ? [provExtraction.batchId] : []),
      ...(typeof provenance.batchId === 'string' ? [provenance.batchId] : []),
      ...(typeof batchId === 'string' && batchId.length > 0 ? [batchId] : []),
      ...(typeof context.batchId === 'string' && context.batchId.length > 0 ? [context.batchId] : []),
    ];
    const sourceChunkIds: unknown[] = [];
    if (typeof provenance.sourceChunkId === 'string') sourceChunkIds.push(provenance.sourceChunkId);
    if (Array.isArray(provenance.sourceChunkIds)) sourceChunkIds.push(...provenance.sourceChunkIds);
    if (Array.isArray(raw.sourceChunkIds)) sourceChunkIds.push(...raw.sourceChunkIds);
    for (const field of ['evidence', 'spans', 'evidenceRefs']) {
      if (!Array.isArray(provenance[field])) continue;
      for (const entry of provenance[field] as unknown[]) {
        if (isObject(entry) && typeof entry.sourceChunkId === 'string') sourceChunkIds.push(entry.sourceChunkId);
      }
    }
    const requestIds = [
      ...(typeof raw.requestId === 'string' ? [raw.requestId] : []),
      ...(typeof provenance.requestId === 'string' ? [provenance.requestId] : []),
      ...(typeof fallbackRequestId === 'string' && fallbackRequestId.length > 0 ? [fallbackRequestId] : []),
      ...(typeof context.requestId === 'string' && context.requestId.length > 0 ? [context.requestId] : []),
    ];
    const domain = typeof raw.domain === 'string' && raw.domain.length > 0
      ? raw.domain
      : (typeof context.domain === 'string' && context.domain.length > 0 ? context.domain : undefined);
    const threadId = typeof raw.threadId === 'string' && raw.threadId.length > 0
      ? raw.threadId
      : (typeof provenance.threadId === 'string' && provenance.threadId.length > 0
        ? provenance.threadId
        : (typeof context.threadId === 'string' && context.threadId.length > 0 ? context.threadId : undefined));
    const provenanceAt = typeof provenance.at === 'number' && Number.isSafeInteger(provenance.at) && provenance.at >= 0
      ? provenance.at : undefined;
    const createdAt = this.earliestTrustedTime(context.createdAt, provenanceAt);
    const contentHash = typeof raw.contentHash === 'string' && raw.contentHash.length > 0
      ? raw.contentHash
      : (typeof provenance.contentHash === 'string' && provenance.contentHash.length > 0
        ? provenance.contentHash : undefined);
    return {
      clientItemId: typeof raw.clientItemId === 'string' ? raw.clientItemId : null,
      ...(contentHash ? { contentHash, hashKind: 'record_semantic' as const } : {}),
      batchIds: [...new Set(batchIds)],
      sourceChunkIds: [...new Set(sourceChunkIds.filter((value): value is string => typeof value === 'string' && value.length > 0))],
      requestIds: [...new Set(requestIds)],
      ...(domain ? { domain } : {}),
      ...(threadId ? { threadId } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      b1: context.b1 !== false,
      explicit: context.explicit === true,
    };
  }

  private deletionOriginForDetailItem(
    item: CapabilityDetailWriteItem,
    batchId?: string | null,
    fallbackRequestId?: string | null,
    context: DeletionOriginContext = {},
  ) {
    const raw = item as unknown as Record<string, unknown>;
    const provenance = isObject(raw.provenance) ? raw.provenance : {};
    const sourceChunkIds: string[] = [];
    if (Array.isArray(raw.sourceChunkIds)) {
      for (const value of raw.sourceChunkIds) if (typeof value === 'string' && value.length > 0) sourceChunkIds.push(value);
    }
    if (typeof provenance.sourceChunkId === 'string') sourceChunkIds.push(provenance.sourceChunkId);
    if (typeof provenance.sourceChunkIds === 'string') sourceChunkIds.push(provenance.sourceChunkIds);
    if (Array.isArray(provenance.sourceChunkIds)) {
      for (const value of provenance.sourceChunkIds) if (typeof value === 'string') sourceChunkIds.push(value);
    }
    for (const field of ['spans', 'evidenceRefs', 'evidence']) {
      if (!Array.isArray(provenance[field])) continue;
      for (const entry of provenance[field] as unknown[]) {
        if (isObject(entry) && typeof entry.sourceChunkId === 'string') sourceChunkIds.push(entry.sourceChunkId);
      }
    }
    const recordIds = Array.isArray(raw.recordIds)
      ? raw.recordIds.filter((value): value is string => typeof value === 'string' && value.length > 0)
      : [];
    const requestIds = [
      ...(typeof raw.requestId === 'string' ? [raw.requestId] : []),
      ...(typeof provenance.requestId === 'string' ? [provenance.requestId] : []),
      ...(typeof fallbackRequestId === 'string' && fallbackRequestId.length > 0 ? [fallbackRequestId] : []),
      ...(typeof context.requestId === 'string' && context.requestId.length > 0 ? [context.requestId] : []),
    ];
    const domain = typeof raw.domain === 'string' && raw.domain.length > 0
      ? raw.domain
      : (typeof context.domain === 'string' && context.domain.length > 0 ? context.domain : undefined);
    const threadId = typeof raw.threadId === 'string' && raw.threadId.length > 0
      ? raw.threadId
      : (typeof provenance.threadId === 'string' && provenance.threadId.length > 0
        ? provenance.threadId
        : (typeof context.threadId === 'string' && context.threadId.length > 0 ? context.threadId : undefined));
    const provenanceAt = typeof provenance.at === 'number' && Number.isSafeInteger(provenance.at) && provenance.at >= 0
      ? provenance.at : undefined;
    const createdAt = this.earliestTrustedTime(context.createdAt, provenanceAt);
    const text = typeof raw.text === 'string' ? raw.text : null;
    const contentHash = text !== null
      ? `sha256:${sha256Hex(text)}`
      : (typeof raw.contentHash === 'string' && raw.contentHash.length > 0 ? raw.contentHash : undefined);
    const batchIds = [
      ...(typeof batchId === 'string' && batchId.length > 0 ? [batchId] : []),
      ...(typeof raw.batchId === 'string' && raw.batchId.length > 0 ? [raw.batchId] : []),
      ...(typeof provenance.batchId === 'string' && provenance.batchId.length > 0 ? [provenance.batchId] : []),
      ...(typeof context.batchId === 'string' && context.batchId.length > 0 ? [context.batchId] : []),
    ];
    return {
      clientItemId: typeof raw.clientItemId === 'string' ? raw.clientItemId : null,
      recordIds,
      ...(contentHash ? { contentHash, hashKind: 'detail_text' as const } : {}),
      batchIds: [...new Set(batchIds)],
      sourceChunkIds: [...new Set(sourceChunkIds)],
      requestIds: [...new Set(requestIds)],
      ...(domain ? { domain } : {}),
      ...(threadId ? { threadId } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      b1: context.b1 !== false,
      explicit: context.explicit === true,
    };
  }

  private isValidB1WriteProvenanceShape(provenance: unknown): boolean {
    if (!isObject(provenance)) return false;
    if (provenance.evidenceVersion !== 1) return false;
    if (provenance.trustPolicyVersion !== 'b1-trust-v1') return false;
    if (typeof provenance.trustScore !== 'string' || !/^[0-9]+\.[0-9]{4}$/.test(provenance.trustScore)) return false;
    if (!['explicit', 'policy', 'none'].includes(String(provenance.confirmation))) return false;
    if (!['verified', 'partial', 'summary_only', 'legacy_unverified', 'unverified_external'].includes(String(provenance.evidenceStatus))) return false;
    if (!Array.isArray(provenance.evidence) || provenance.evidence.length === 0) return false;
    const extraction = provenance.extraction;
    if (!isObject(extraction) || extraction.schemaVersion !== 'b1'
      || !['host', 'local', 'api', 'heuristic'].includes(String(extraction.extractor))
      || typeof extraction.degraded !== 'boolean') return false;
    for (const entry of provenance.evidence) {
      if (!isObject(entry)) return false;
      if (typeof entry.sourceChunkId !== 'string' || !/^c_[0-9a-f]{40}$/.test(entry.sourceChunkId)) return false;
      if (typeof entry.messageId !== 'string' || entry.messageId.length === 0) return false;
      if (!['user', 'assistant', 'tool', 'system'].includes(String(entry.role))) return false;
      if (typeof entry.contentHash !== 'string' || !/^[0-9a-f]{64}$/.test(entry.contentHash)) return false;
      if (typeof entry.quoteKind !== 'string' || typeof entry.verification !== 'string') return false;
      if (!isObject(entry.detailRef)) return false;
      const ref = entry.detailRef;
      if (typeof ref.detailDomain !== 'string' || ref.detailDomain.length === 0
        || typeof ref.detailKind !== 'string' || ref.detailKind.length === 0
        || typeof ref.threadId !== 'string' || ref.threadId.length === 0
        || ref.sourceChunkId !== entry.sourceChunkId || ref.messageId !== entry.messageId
        || ref.role !== entry.role || ref.contentHash !== entry.contentHash
        || !Number.isSafeInteger(ref.chunkIndex as number) || (ref.chunkIndex as number) < 0) return false;
    }
    return true;
  }

  private isValidB1DetailProvenanceShape(provenance: unknown): boolean {
    if (!isObject(provenance)) return false;
    if (provenance.evidenceVersion !== 1) return false;
    if (typeof provenance.sourceChunkId !== 'string' || !/^c_[0-9a-f]{40}$/.test(provenance.sourceChunkId)) return false;
    if (typeof provenance.messageId !== 'string' || provenance.messageId.length === 0) return false;
    if (!['user', 'assistant', 'tool', 'system'].includes(String(provenance.role))) return false;
    if (provenance.normalizationVersion !== B1_NORMALIZATION_VERSION) return false;
    if (provenance.unicodeVersion !== B1_NORMALIZATION_UNICODE_VERSION) return false;
    if (!Array.isArray(provenance.spans) || !Array.isArray(provenance.evidenceRefs)) return false;
    for (const entry of [...provenance.spans, ...provenance.evidenceRefs]) {
      if (!isObject(entry)) return false;
      if (typeof entry.recordId !== 'string' || entry.recordId.length === 0) return false;
      if (typeof entry.sourceChunkId !== 'string' || entry.sourceChunkId.length === 0) return false;
    }
    return true;
  }

  private filterChunksForDeletion(
    chunks: RawChunk[],
    warnings: string[],
    ledger?: (LedgerBatchContext & DeletionOriginContext) | DeletionOriginContext | null,
    extra: DeletionOriginContext = {},
  ): RawChunk[] {
    if (chunks.length === 0) return chunks;
    const { index } = this.loadDeletionEntriesOrThrow();
    let skipped = 0;
    const kept: RawChunk[] = [];
    for (const chunk of chunks) {
      const origin = this.deletionOriginForChunk(chunk, ledger, extra);
      const match = findDeletionMatchIndexed(index, origin);
      if (match) skipped += 1;
      else kept.push(chunk);
    }
    if (skipped > 0) {
      this.deletedTargetSkipped += skipped;
      appendWarnings(warnings, ['deleted_target_skipped']);
      this.emitDeletionExcluded('chunk', skipped, 'skipped', '/ingest');
    }
    return kept;
  }

  private filterWriteItemsForDeletion(
    items: CapabilityWriteItem[],
    context: CandidateContext,
    warnings: string[],
    fallbackRequestId?: string | null,
  ): CapabilityWriteItem[] {
    if (items.length === 0) return items;
    const { index } = this.loadDeletionEntriesOrThrow();
    const batchId = context.batchId ?? context.b1Extraction?.batchId ?? context.ledgerBatch?.batchId ?? null;
    const originContext = this.deletionOriginContextOf(context);
    let skipped = 0;
    const kept: CapabilityWriteItem[] = [];
    for (const item of items) {
      const origin = this.deletionOriginForWriteItem(item, batchId, fallbackRequestId ?? null, originContext);
      const match = findDeletionMatchIndexed(index, origin);
      if (match) skipped += 1;
      else kept.push(item);
    }
    if (skipped > 0) {
      this.deletedTargetSkipped += skipped;
      appendWarnings(warnings, ['deleted_target_skipped']);
      this.emitDeletionExcluded('write', skipped, 'skipped', '/write');
    }
    return kept;
  }

  private filterDetailItemsForDeletion(
    items: CapabilityDetailWriteItem[],
    context: CandidateContext,
    warnings: string[],
    fallbackRequestId?: string | null,
  ): CapabilityDetailWriteItem[] {
    if (items.length === 0) return items;
    const { index } = this.loadDeletionEntriesOrThrow();
    const batchId = context.batchId ?? context.b1Extraction?.batchId ?? context.ledgerBatch?.batchId ?? null;
    const originContext = this.deletionOriginContextOf(context);
    let skipped = 0;
    const kept: CapabilityDetailWriteItem[] = [];
    for (const item of items) {
      const origin = this.deletionOriginForDetailItem(item, batchId, fallbackRequestId ?? null, originContext);
      const recordMatched = IngestService.recordTargetHit(index, origin.recordIds ?? []);
      const match = recordMatched ? true : Boolean(findDeletionMatchIndexed(index, origin));
      if (match) skipped += 1;
      else kept.push(item);
    }
    if (skipped > 0) {
      this.deletedTargetSkipped += skipped;
      appendWarnings(warnings, ['deleted_target_skipped']);
      this.emitDeletionExcluded('detail', skipped, 'skipped', '/detail');
    }
    return kept;
  }

  /** Capability 409 tombstone race on replay: clear staging and audit skip, never dead/retry body residue. */
  async handleDeletionRaceSkip(item: OutboxItem): Promise<void> {
    const meta = isObject(item.meta) ? item.meta : {};
    const staleStagingIds = Array.isArray(meta.stagingChunkIds)
      ? meta.stagingChunkIds.filter((value): value is string => typeof value === 'string' && value.length > 0)
      : [];
    if (staleStagingIds.length > 0) {
      await this.clearStagingForDeletionStrict(staleStagingIds);
    }
    const body = isObject(item.body) ? item.body : {};
    const items = Array.isArray(body.items) ? body.items.filter(isObject) : [];
    const skipped = Math.max(1, items.length);
    this.deletedTargetSkipped += skipped;
    this.emitDeletionExcluded('outbox-race', skipped, 'skipped', item.endpoint, item.id);
  }

  async prepareOutboxReplayForDeletion(
    item: OutboxItem,
  ): Promise<{ action: 'allow' | 'settled' | 'dead'; reason?: string }> {
    if (item.endpoint === '/internal-object') {
      const body = isObject(item.body) ? item.body : {};
      if (body.op === 'get' || body.op === 'list') return { action: 'allow' };
      const { index } = this.loadDeletionEntriesOrThrow();
      const meta = isObject(item.meta) ? item.meta : {};
      const refIds = new Set<string>();
      for (const field of ['id', 'recordIds', 'detailIds', 'sourceIds']) {
        const value = body[field];
        if (typeof value === 'string' && value.length > 0) refIds.add(value);
        if (Array.isArray(value)) {
          for (const id of value) if (typeof id === 'string' && id.length > 0) refIds.add(id);
        }
      }
      const itemStagingIds = Array.isArray(meta.stagingChunkIds)
        ? meta.stagingChunkIds.filter((value): value is string => typeof value === 'string' && value.length > 0)
        : [];
      let blocked = false;
      if (refIds.size > 0) {
        for (const id of refIds) {
          if (index.byRecordId.get(id) !== undefined || index.byDetailId.get(id) !== undefined) {
            blocked = true;
            break;
          }
        }
      }
      if (!blocked) {
        const createdAt = this.earliestTrustedTime(
          typeof meta.originCreatedAt === 'number' ? meta.originCreatedAt : undefined,
          typeof body.createdAt === 'number' ? body.createdAt : undefined,
          typeof item.createdAt === 'number' ? item.createdAt : undefined,
        );
        const kind = typeof body.kind === 'string' ? body.kind : '';
        const domain = typeof body.domain === 'string' && body.domain.length > 0
          ? body.domain
          : (kind === 'self_record' && typeof body.agentId === 'string' && body.agentId.length > 0
            ? `agent:${body.agentId}` : undefined);
        const origin = {
          requestIds: [item.requestId, typeof body.requestId === 'string' ? body.requestId : null]
            .filter((value): value is string => typeof value === 'string' && value.length > 0),
          ...(typeof body.batchId === 'string' && body.batchId.length > 0 ? { batchIds: [body.batchId] } : {}),
          ...(domain ? { domain } : {}),
          ...(typeof body.threadId === 'string' && body.threadId.length > 0 ? { threadId: body.threadId } : {}),
          ...(createdAt !== undefined ? { createdAt } : {}),
          b1: false,
          explicit: true,
        };
        blocked = Boolean(findDeletionMatchIndexed(index, origin));
      }
      if (!blocked) return { action: 'allow' };
      if (itemStagingIds.length > 0) await this.clearStagingForDeletionStrict(itemStagingIds);
      this.deletedTargetSkipped += 1;
      this.emitDeletionExcluded('outbox-internal-object', 1, 'skipped', item.endpoint, item.id);
      return { action: 'settled' };
    }
    if (item.endpoint !== '/write' && item.endpoint !== '/detail') return { action: 'allow' };
    const body = isObject(item.body) ? item.body : {};
    const items = Array.isArray(body.items) ? body.items.filter(isObject) : [];
    if (items.length === 0) return { action: 'allow' };
    const { entries, index } = this.loadDeletionEntriesOrThrow();
    const meta = isObject(item.meta) ? item.meta : {};
    const b1Extraction = isObject(meta.b1Extraction) ? meta.b1Extraction : null;
    const bodyExtraction = isObject(body.extraction) ? body.extraction : null;
    const batchId = typeof b1Extraction?.batchId === 'string' && b1Extraction.batchId.length > 0
      ? b1Extraction.batchId
      : (typeof body.batchId === 'string' && body.batchId.length > 0
        ? body.batchId
        : (typeof meta.batchId === 'string' && meta.batchId.length > 0
          ? meta.batchId
          : (typeof meta.ledgerBatchId === 'string' && meta.ledgerBatchId.length > 0
            ? meta.ledgerBatchId
            : (typeof bodyExtraction?.batchId === 'string' && bodyExtraction.batchId.length > 0
              ? bodyExtraction.batchId : null))));
    const metaThreadId = typeof meta.threadId === 'string' && meta.threadId.length > 0 ? meta.threadId : null;
    let metaDomain = typeof meta.domain === 'string' && meta.domain.length > 0 ? meta.domain : null;
    const bodyThreadId = typeof body.threadId === 'string' && body.threadId.length > 0 ? body.threadId : null;
    const bodyDomain = typeof body.domain === 'string' && body.domain.length > 0
      ? body.domain
      : (typeof items[0]?.domain === 'string' && items[0].domain.length > 0 ? items[0].domain : null);
    // Legacy enqueueWrite mistakenly stored threadId in meta.domain; prefer the
    // authoritative item domain and recover the thread id instead of treating it as domain.
    const legacyDomainAsThread = Boolean(metaDomain && !metaThreadId && bodyDomain && metaDomain !== bodyDomain);
    if (metaDomain && metaThreadId && metaDomain === metaThreadId) metaDomain = null;
    const recoveredLegacyThread = legacyDomainAsThread ? metaDomain : null;
    if (legacyDomainAsThread) metaDomain = null;
    const threadId = metaThreadId ?? bodyThreadId ?? recoveredLegacyThread;
    const domain = metaDomain ?? bodyDomain;
    const metaOriginAt = typeof meta.originCreatedAt === 'number'
      && Number.isSafeInteger(meta.originCreatedAt) && meta.originCreatedAt >= 0
      ? meta.originCreatedAt : undefined;
    const bodyCreatedAt = typeof body.createdAt === 'number'
      && Number.isSafeInteger(body.createdAt) && body.createdAt >= 0 ? body.createdAt : undefined;
    const itemCreatedAt = typeof item.createdAt === 'number'
      && Number.isSafeInteger(item.createdAt) && item.createdAt >= 0 ? item.createdAt : undefined;
    const originCreatedAt = metaOriginAt !== undefined
      ? this.earliestTrustedTime(metaOriginAt, bodyCreatedAt, itemCreatedAt)
      : bodyCreatedAt;
    const originContext: DeletionOriginContext = {
      ...(batchId ? { batchId } : {}),
      ...(item.requestId ? { requestId: item.requestId } : {}),
      ...(domain ? { domain } : {}),
      ...(threadId ? { threadId } : {}),
      ...(originCreatedAt !== undefined ? { createdAt: originCreatedAt } : {}),
      b1: true,
      explicit: false,
    };
    const isDetail = item.endpoint === '/detail';
    const kept: Record<string, unknown>[] = [];
    const removedClientIds = new Set<string>();
    const removedOriginSourceIds = new Set<string>();
    for (const raw of items) {
      const origin = isDetail
        ? this.deletionOriginForDetailItem(
          raw as unknown as CapabilityDetailWriteItem, batchId, item.requestId, originContext,
        )
        : this.deletionOriginForWriteItem(
          raw as unknown as CapabilityWriteItem, batchId, item.requestId, originContext,
        );
      const originRecordIds = isDetail
        ? ((origin as { recordIds?: string[] }).recordIds ?? [])
        : [];
      const matched = isDetail
        ? (IngestService.recordTargetHit(index, originRecordIds)
          || Boolean(findDeletionMatchIndexed(index, origin)))
        : Boolean(findDeletionMatchIndexed(index, origin));
      if (matched) {
        if (typeof raw.clientItemId === 'string' && raw.clientItemId.length > 0) removedClientIds.add(raw.clientItemId);
        for (const id of origin.sourceChunkIds ?? []) {
          if (typeof id === 'string' && id.length > 0) removedOriginSourceIds.add(id);
        }
        continue;
      }
      kept.push(raw);
    }
    const skipped = items.length - kept.length;
    if (skipped === 0) return { action: 'allow' };
    // P1-B: immediately and physically purge deleted staging bodies before any
    // settled/rebatched/dead return. Deletion wins over in-use references.
    const allStagingIds = Array.isArray(meta.stagingChunkIds)
      ? meta.stagingChunkIds.filter((value): value is string => typeof value === 'string' && value.length > 0)
      : [];
    const evidence = isObject(meta.evidence) ? meta.evidence : {};
    const removedEvidenceIds = new Set<string>();
    const keptEvidenceIds = new Set<string>();
    const removedEvidenceMessageIds = new Set<string>();
    for (const [key, value] of Object.entries(evidence)) {
      if (!isObject(value) || !Array.isArray(value.stagingChunkIds)) continue;
      const removed = removedClientIds.has(key);
      const target = removed ? removedEvidenceIds : keptEvidenceIds;
      for (const id of value.stagingChunkIds) {
        if (typeof id === 'string' && id.length > 0) target.add(id);
      }
      if (removed && Array.isArray(value.messageIds)) {
        for (const id of value.messageIds) {
          if (typeof id === 'string' && id.length > 0) removedEvidenceMessageIds.add(id);
        }
      }
    }
    const chunks = allStagingIds.length > 0 ? await this.stagedChunksFor(allStagingIds) : [];
    const chunkById = new Map(chunks.map((chunk) => [chunk.id, chunk]));
    const sourceOfStaging = new Map<string, string>();
    for (const chunk of chunks) {
      sourceOfStaging.set(chunk.id, this.sourceChunkIdOfChunk(chunk, undefined, threadId ?? null));
    }
    const matchedChunkIds = new Set<string>();
    const matchedSourceChunkIds = new Set<string>(removedOriginSourceIds);
    const chunkOriginCtx: DeletionOriginContext = {
      ...originContext,
      requestId: item.requestId,
    };
    for (const chunk of chunks) {
      const origin = this.deletionOriginForChunk(chunk, chunkOriginCtx);
      if (findDeletionMatchIndexed(index, origin)) {
        matchedChunkIds.add(chunk.id);
        const sourceId = this.sourceChunkIdOfChunk(chunk, undefined, threadId ?? null);
        if (sourceId.length > 0) matchedSourceChunkIds.add(sourceId);
        if (typeof chunk.sourceChunkId === 'string' && chunk.sourceChunkId.length > 0) {
          matchedSourceChunkIds.add(chunk.sourceChunkId);
        }
      }
    }
    const deleteStagingIds = new Set<string>();
    if (kept.length === 0) {
      for (const id of allStagingIds) deleteStagingIds.add(id);
      for (const id of removedEvidenceIds) deleteStagingIds.add(id);
    } else {
      for (const id of matchedChunkIds) deleteStagingIds.add(id);
      for (const id of removedEvidenceIds) if (!keptEvidenceIds.has(id) && !matchedChunkIds.has(id)) {
        deleteStagingIds.add(id);
      }
    }
    if (deleteStagingIds.size > 0) {
      await this.clearStagingForDeletionStrict([...deleteStagingIds]);
    }
    this.deletedTargetSkipped += skipped;
    this.emitDeletionExcluded(
      'outbox',
      skipped,
      kept.length === 0 ? 'settled' : 'rebatched',
      item.endpoint,
      item.id,
    );
    if (kept.length === 0) return { action: 'settled' };
    // Fresh requestId/batchId must not embed the old requestId/batchId (old-origin leakage).
    const newRequestId = `req_reb_${sha256Hex(canonicalJson({ requestId: item.requestId, items: kept })).slice(0, 32)}`;
    const keptOldClientIds = kept
      .map((raw) => (typeof raw.clientItemId === 'string' ? raw.clientItemId : ''))
      .filter((id) => id.length > 0);
    const newBatchId = `b_rb_${sha256Hex(`${newRequestId}\u0000${keptOldClientIds.join('\u0000')}`).slice(0, 32)}`;
    const clientIdMap = new Map<number, string>();
    const isWriteB1 = !isDetail && items.some((raw) => (
      isObject(raw.provenance) && raw.provenance.evidenceVersion === 1
    ));
    const isDetailB1 = isDetail && items.some((raw) => (
      isObject(raw.provenance) && raw.provenance.evidenceVersion === 1
    ));
    const deletedRecordIds = new Set(entries
      .filter((entry) => entry.targetType === 'record' && entry.recordId)
      .map((entry) => entry.recordId as string));
    const rebatchInvalid = async (reason: string) => {
      // Dead outcome keeps no staging body residue; cleanup failure must surface (retry/dead stays blocked).
      await this.clearStagingForDeletionStrict(allStagingIds);
      this.emitDeletionExcluded('outbox', kept.length, `dead:${reason}`, item.endpoint, item.id);
      return { action: 'dead' as const, reason };
    };
    const deletedChunkMessageIds = new Set<string>(removedEvidenceMessageIds);
    for (const id of deleteStagingIds) {
      const chunk = chunkById.get(id);
      if (chunk && typeof chunk.messageId === 'string' && chunk.messageId.length > 0) {
        deletedChunkMessageIds.add(chunk.messageId);
      }
    }
    const keptMessageIds = new Set<string>();
    for (const chunk of chunks) {
      if (deleteStagingIds.has(chunk.id)) continue;
      const sourceId = sourceOfStaging.get(chunk.id) ?? '';
      if (matchedSourceChunkIds.has(sourceId)) continue;
      if (typeof chunk.messageId === 'string' && chunk.messageId.length > 0) {
        keptMessageIds.add(chunk.messageId);
      }
    }
    const evidencePlan = kept.map((raw) => {
      const oldKey = typeof raw.clientItemId === 'string' ? raw.clientItemId : null;
      const value = oldKey && isObject(evidence[oldKey]) ? evidence[oldKey] as Record<string, unknown> : null;
      const rawStaging = Array.isArray(value?.stagingChunkIds)
        ? (value!.stagingChunkIds as unknown[]).filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      const rawMessages = Array.isArray(value?.messageIds)
        ? (value!.messageIds as unknown[]).filter((id): id is string => typeof id === 'string' && id.length > 0)
        : [];
      const rawB1 = Array.isArray(value?.b1Evidence) ? value!.b1Evidence as unknown[] : [];
      const retainedStaging = rawStaging.filter((id) => {
        if (deleteStagingIds.has(id)) return false;
        const sourceId = sourceOfStaging.get(id);
        return !(sourceId && matchedSourceChunkIds.has(sourceId));
      });
      const retainedB1 = rawB1.filter((entry) => {
        if (!isObject(entry)) return true;
        const sourceChunkId = entry.sourceChunkId;
        return !(typeof sourceChunkId === 'string' && matchedSourceChunkIds.has(sourceChunkId));
      });
      for (const entry of retainedB1) {
        if (isObject(entry) && typeof entry.messageId === 'string' && entry.messageId.length > 0) {
          keptMessageIds.add(entry.messageId);
        }
      }
      return { oldKey, value, rawMessages, retainedStaging, retainedB1 };
    });
    const shouldKeepMessageId = (id: string): boolean => (
      !deletedChunkMessageIds.has(id) || keptMessageIds.has(id)
    );
    const preservedOriginAt = metaOriginAt ?? originCreatedAt ?? itemCreatedAt ?? this.now();
    const normalizedKept: Record<string, unknown>[] = [];
    for (let index = 0; index < kept.length; index += 1) {
      const raw = kept[index]!;
      const newClientItemId = `ci_${sha256Hex(`${newRequestId}:${index}:${String(raw.clientItemId ?? '')}`).slice(0, 24)}`;
      clientIdMap.set(index, newClientItemId);
      const copy: Record<string, unknown> = { ...raw, clientItemId: newClientItemId, batchId: newBatchId };
      delete copy.requestId;
      if (Array.isArray(copy.sourceChunkIds)) {
        const remaining = [...new Set(copy.sourceChunkIds.filter((id): id is string => (
          typeof id === 'string' && id.length > 0 && !matchedSourceChunkIds.has(id)
        )))];
        if (remaining.length > 0) copy.sourceChunkIds = remaining;
        else delete copy.sourceChunkIds;
      }
      if (isObject(copy.extraction)) {
        const nextExtraction = { ...copy.extraction };
        delete nextExtraction.batchId;
        delete nextExtraction.requestId;
        copy.extraction = nextExtraction;
      }
      const provenance = isObject(copy.provenance) ? { ...copy.provenance } : null;
      let filteredMessageIds: string[] = [];
      let filteredRawChunkIds: string[] = [];
      if (provenance) {
        if (isObject(provenance.extraction)) {
          const nextProvExtraction: Record<string, unknown> = {
            ...(provenance.extraction as Record<string, unknown>),
            batchId: newBatchId,
          };
          delete nextProvExtraction.requestId;
          provenance.extraction = nextProvExtraction;
        }
        delete provenance.requestId;
        if (Array.isArray(provenance.messageIds)) {
          filteredMessageIds = provenance.messageIds.filter((id): id is string => (
            typeof id === 'string' && shouldKeepMessageId(id)
          ));
          provenance.messageIds = filteredMessageIds;
        }
        if (Array.isArray(provenance.rawChunkIds)) {
          filteredRawChunkIds = provenance.rawChunkIds.filter((id): id is string => (
            typeof id === 'string'
            && !deleteStagingIds.has(id)
            && !matchedSourceChunkIds.has(id)
          ));
          provenance.rawChunkIds = filteredRawChunkIds;
        }
        if (Array.isArray(provenance.sourceChunkIds)) {
          provenance.sourceChunkIds = provenance.sourceChunkIds.filter((id) => (
            typeof id !== 'string' || !matchedSourceChunkIds.has(id)
          ));
        }
        if (typeof provenance.sourceChunkId === 'string' && matchedSourceChunkIds.has(provenance.sourceChunkId)) {
          delete provenance.sourceChunkId;
        }
        if (Array.isArray(provenance.evidence)) {
          provenance.evidence = (provenance.evidence as unknown[]).filter((entry) => {
            if (!isObject(entry)) return true;
            if (typeof entry.sourceChunkId === 'string' && matchedSourceChunkIds.has(entry.sourceChunkId)) return false;
            if (typeof entry.recordId === 'string' && deletedRecordIds.has(entry.recordId)) return false;
            if (isObject(entry.detailRef) && typeof entry.detailRef.sourceChunkId === 'string'
              && matchedSourceChunkIds.has(entry.detailRef.sourceChunkId)) return false;
            return true;
          });
        }
        for (const field of ['spans', 'evidenceRefs']) {
          if (!Array.isArray(provenance[field])) continue;
          provenance[field] = (provenance[field] as unknown[]).filter((entry) => {
            if (!isObject(entry)) return true;
            if (typeof entry.sourceChunkId === 'string' && matchedSourceChunkIds.has(entry.sourceChunkId)) return false;
            if (typeof entry.recordId === 'string' && deletedRecordIds.has(entry.recordId)) return false;
            return true;
          });
        }
        copy.provenance = provenance;
      }
      if (!isDetail && isWriteB1) {
        if (!provenance || !this.isValidB1WriteProvenanceShape(provenance)) {
          return await rebatchInvalid('partial_rebatch_provenance_invalid');
        }
        try {
          const extraction = isObject(provenance.extraction) ? provenance.extraction as Record<string, unknown> : {};
          const finalized = finalizeB1WriteProvenance({
            kind: (typeof copy.kind === 'string' ? copy.kind : 'observation') as never,
            confirmation: (typeof provenance.confirmation === 'string' ? provenance.confirmation : 'none') as never,
            evidence: Array.isArray(provenance.evidence) ? provenance.evidence as B1EvidenceMeta[] : [],
            evidenceStatus: (typeof provenance.evidenceStatus === 'string'
              ? provenance.evidenceStatus : 'legacy_unverified') as never,
            trustScore: typeof provenance.trustScore === 'string' ? provenance.trustScore : '0.0000',
            extraction: {
              batchId: newBatchId,
              promptVersion: typeof extraction.promptVersion === 'string' ? extraction.promptVersion : null,
              schemaVersion: 'b1',
              extractor: typeof extraction.extractor === 'string'
                ? extraction.extractor as never : 'host',
              degraded: extraction.degraded === true,
              fallbackReason: typeof extraction.fallbackReason === 'string' ? extraction.fallbackReason : null,
            },
            source: typeof provenance.source === 'string' ? provenance.source : 'runtime',
            extractor: typeof provenance.extractor === 'string' ? provenance.extractor : 'host',
            model: typeof provenance.model === 'string' ? provenance.model : null,
            agentId: typeof provenance.writerId === 'string'
              ? provenance.writerId
              : (typeof provenance.agentId === 'string' ? provenance.agentId : 'opencode'),
            agentName: typeof provenance.agentName === 'string' ? provenance.agentName : null,
            threadId: typeof provenance.threadId === 'string' ? provenance.threadId : null,
            messageIds: filteredMessageIds,
            rawChunkIds: filteredRawChunkIds,
            at: typeof provenance.at === 'number' ? provenance.at : preservedOriginAt,
            identity: {
              hostId: typeof provenance.hostId === 'string' ? provenance.hostId : null,
              userId: null,
              deviceId: typeof provenance.deviceId === 'string' ? provenance.deviceId : null,
              version: typeof provenance.version === 'string' ? provenance.version : '0.3.9',
            },
            ...(typeof copy.validFrom === 'number' ? { validFrom: copy.validFrom } : {}),
          });
          provenance.evidence = finalized.evidence;
          provenance.evidenceStatus = finalized.evidenceStatus;
          provenance.trustScore = finalized.trustScore;
          provenance.trustPolicyVersion = finalized.trustPolicyVersion;
          provenance.extraction = {
            ...(isObject(provenance.extraction) ? provenance.extraction : {}),
            batchId: newBatchId,
          };
          if (finalized.validFrom !== undefined) copy.validFrom = finalized.validFrom;
        } catch {
          return await rebatchInvalid('partial_rebatch_provenance_invalid');
        }
        const digests = computeWriteItemDigests(copy);
        copy.provenanceDigest = digests.provenanceDigest;
        copy.evidenceDigest = digests.evidenceDigest;
      } else if (isDetail && isDetailB1) {
        if (!provenance || !this.isValidB1DetailProvenanceShape(provenance)) {
          return await rebatchInvalid('partial_rebatch_provenance_invalid');
        }
        try {
          const finalized = finalizeB1DetailProvenance({
            provenance,
            agentId: typeof provenance.writerId === 'string'
              ? provenance.writerId
              : (typeof provenance.agentId === 'string' ? provenance.agentId : 'opencode'),
            agentName: typeof provenance.agentName === 'string' ? provenance.agentName : null,
            threadId: typeof provenance.threadId === 'string' ? provenance.threadId : null,
            source: typeof provenance.source === 'string' ? provenance.source : 'runtime',
            extractor: typeof provenance.extractor === 'string' ? provenance.extractor : 'host',
            model: typeof provenance.model === 'string' ? provenance.model : null,
            confirmation: typeof provenance.confirmation === 'string' ? provenance.confirmation : 'none',
            spans: Array.isArray(provenance.spans) ? provenance.spans as Array<Record<string, unknown>> : [],
            evidenceRefs: Array.isArray(provenance.evidenceRefs)
              ? provenance.evidenceRefs as Array<Record<string, unknown>> : [],
            at: typeof provenance.at === 'number' ? provenance.at : preservedOriginAt,
            identity: {
              hostId: typeof provenance.hostId === 'string' ? provenance.hostId : null,
              userId: null,
              deviceId: typeof provenance.deviceId === 'string' ? provenance.deviceId : null,
              version: typeof provenance.version === 'string' ? provenance.version : '0.3.9',
            },
          });
          provenance.spans = finalized.spans;
          provenance.evidenceRefs = finalized.evidenceRefs;
          if (isObject(provenance.extraction)) {
            provenance.extraction = { ...provenance.extraction, batchId: newBatchId };
          }
        } catch {
          return await rebatchInvalid('partial_rebatch_provenance_invalid');
        }
        const digests = computeDetailItemDigests(copy);
        copy.provenanceDigest = digests.provenanceDigest;
        copy.evidenceDigest = digests.evidenceDigest;
      } else {
        delete copy.provenanceDigest;
        delete copy.evidenceDigest;
      }
      normalizedKept.push(copy);
    }
    const actor = isObject(body.actor) ? body.actor as { type: string; agentId?: string; displayName?: string } : { type: 'agent' };
    let newBody: Record<string, unknown>;
    if (!isDetail && isWriteB1) {
      newBody = buildWriteAttestationBody({
        requestId: newRequestId, actor, items: normalizedKept, batchId: newBatchId,
      });
    } else if (isDetail && isDetailB1) {
      newBody = buildDetailAttestationBody({
        requestId: newRequestId, actor, items: normalizedKept, batchId: newBatchId,
      });
    } else {
      newBody = { ...body, items: normalizedKept, requestId: newRequestId, batchId: newBatchId };
      delete newBody.provenanceDigest;
      delete newBody.evidenceDigest;
    }
    delete newBody.clientItemId;
    delete newBody.clientItemIds;
    if (isObject(newBody.extraction)) {
      const nextExtraction = { ...newBody.extraction };
      delete nextExtraction.batchId;
      delete nextExtraction.requestId;
      newBody.extraction = nextExtraction;
    }
    const nextMeta: Record<string, unknown> = { ...meta };
    delete nextMeta.requestId;
    delete nextMeta.clientItemId;
    delete nextMeta.batchId;
    delete nextMeta.ledgerBatchId;
    delete nextMeta.ledgerRequestId;
    delete nextMeta.extractionBatchId;
    delete nextMeta.capabilityScope;
    delete nextMeta.replacementOf;
    nextMeta.originCreatedAt = preservedOriginAt;
    nextMeta.originExplicit = false;
    nextMeta.rebatch = true;
    nextMeta.batchId = newBatchId;
    if (domain) nextMeta.domain = domain;
    if (threadId) nextMeta.threadId = threadId;
    nextMeta.clientItemIds = normalizedKept
      .map((raw) => raw.clientItemId)
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    const nextEvidence: Record<string, unknown> = {};
    for (let index = 0; index < kept.length; index += 1) {
      const plan = evidencePlan[index]!;
      const newClientItemId = clientIdMap.get(index)!;
      if (!plan.value) {
        nextEvidence[newClientItemId] = { stagingChunkIds: [], messageIds: [] };
        continue;
      }
      const filteredMessages = plan.rawMessages.filter((id) => shouldKeepMessageId(id));
      const nextValue: Record<string, unknown> = {
        ...plan.value,
        stagingChunkIds: plan.retainedStaging,
        messageIds: filteredMessages,
      };
      if (Array.isArray(plan.value.b1Evidence)) {
        nextValue.b1Evidence = plan.retainedB1;
      }
      nextEvidence[newClientItemId] = nextValue;
    }
    if (Object.keys(evidence).length > 0) nextMeta.evidence = nextEvidence;
    const keptStagingIds = [...new Set([
      ...allStagingIds.filter((id) => !deleteStagingIds.has(id)),
      ...Object.values(nextEvidence).flatMap((value) => (
        isObject(value) && Array.isArray(value.stagingChunkIds) ? value.stagingChunkIds : []
      )),
    ])].filter((id): id is string => typeof id === 'string' && id.length > 0 && !deleteStagingIds.has(id));
    if (keptStagingIds.length > 0) nextMeta.stagingChunkIds = keptStagingIds;
    else delete nextMeta.stagingChunkIds;
    if (isObject(nextMeta.b1Extraction)) {
      nextMeta.b1Extraction = { ...nextMeta.b1Extraction, batchId: newBatchId };
    }
    Object.assign(
      nextMeta,
      capabilityScopeFor(this.client, isDetail ? 'detail:write' : 'write', newRequestId, newBody) ?? {},
    );
    const id = `ob_${sha256Hex(`${newRequestId}\u0000${item.endpoint}`).slice(0, 40)}`;
    await this.local.outbox.enqueue({
      id,
      requestId: newRequestId,
      endpoint: item.endpoint,
      method: item.method,
      body: newBody,
      createdAt: item.createdAt,
      ...(typeof item.expiresAt === 'number' ? { expiresAt: item.expiresAt } : {}),
      meta: nextMeta as OutboxItem['meta'],
    });
    const extractionIds = Array.isArray(meta.extractionIds)
      ? meta.extractionIds.filter((value): value is string => typeof value === 'string' && value.length > 0)
      : [];
    for (const extractionId of extractionIds) {
      try { await this.linkExtractionToOutbox(keptStagingIds, extractionId); } catch { /* non-fatal */ }
    }
    return { action: 'settled' };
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

  /** 启动后调用：已有 outbox 视为仍需重放的降级状态。 */
  async init(): Promise<void> {
    this.stopped = false;
    await this.batchLedger.init().catch(() => undefined);
    if (!this.batchLedger.available) {
      this.degraded = true;
      this.lastError = nowView(
        this.now(),
        'extraction_batch_ledger_unavailable',
        'extraction batch ledger 不可用，B1 批次查询与写入 fail-closed',
      );
    }
    await this.reconcileReplayFinalizations().catch(() => 0);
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
  ): { chunks: B1EvidenceChunk[]; ambiguous: boolean } {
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
    b1Chunks: B1EvidenceChunk[],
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
    b1Chunks: B1EvidenceChunk[];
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
    if (input.rawCandidates.length > B1_MAX_CANDIDATES_PER_BATCH) {
      throw new SidecarSettlementError('validation_failed', `每批最多 ${B1_MAX_CANDIDATES_PER_BATCH} 条候选`, {
        status: 422,
        details: { field: 'candidates', maxCandidates: B1_MAX_CANDIDATES_PER_BATCH },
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
    b1Chunks: B1EvidenceChunk[];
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
  // durable extraction batch ledger helpers
  // ------------------------------------------------------------------

  batchLedgerStatus() {
    return {
      ...this.batchLedger.status(),
      available: this.batchLedger.available,
    };
  }

  batchLedgerHealthy(): boolean {
    return this.batchLedger.isInitialized && this.batchLedger.available;
  }

  private ledgerUnavailableError(): SidecarSettlementError {
    this.degraded = true;
    return new SidecarSettlementError(
      'ledger_unavailable',
      'extraction batch ledger 不可用，B1 请求 fail-closed',
      { status: 503, retryable: true },
    );
  }

  private ledgerBatchOf(
    input: Record<string, unknown>,
    bodyHash: string,
    idempotencyKey: string | null,
  ): LedgerBatchContext | null {
    const extraction = isObject(input.extraction) ? input.extraction : null;
    const rawBatchId = typeof extraction?.batchId === 'string' ? extraction.batchId : null;
    if (!rawBatchId || !/^[A-Za-z0-9_.:-]{1,160}$/u.test(rawBatchId)) return null;
    let requestId = typeof input.requestId === 'string' && input.requestId.length > 0
      ? input.requestId
      : idempotencyKey;
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/u.test(requestId)) {
      requestId = `auto_${sha256Hex(`${rawBatchId}\u0000${bodyHash}`).slice(0, 32)}_h`;
    }
    const mode: ExtractionBatchMode = requestId.endsWith('_fb') ? 'fallback' : 'host';
    const sourceChunkIds: string[] = [];
    if (Array.isArray(input.chunks)) {
      for (const chunk of input.chunks) {
        if (!isObject(chunk)) continue;
        if (typeof chunk.sourceChunkId === 'string'
          && /^c_[0-9a-f]{40}$/u.test(chunk.sourceChunkId)
          && !sourceChunkIds.includes(chunk.sourceChunkId)) {
          sourceChunkIds.push(chunk.sourceChunkId);
        }
        if (sourceChunkIds.length >= 100) break;
      }
    }
    return {
      batchId: rawBatchId,
      requestId,
      mode,
      bodyHash,
      ...(sourceChunkIds.length > 0 ? { sourceChunkIds } : {}),
    };
  }

  private async recordLedgerReceivedOrThrow(ctx: LedgerBatchContext): Promise<void> {
    try {
      await this.batchLedger.recordReceived({
        batchId: ctx.batchId,
        requestId: ctx.requestId,
        mode: ctx.mode,
        immutableBodyHash: ctx.bodyHash,
        ...(ctx.sourceChunkIds ? { sourceChunkIds: ctx.sourceChunkIds } : {}),
        receivedAt: this.now(),
      });
    } catch {
      throw this.ledgerUnavailableError();
    }
  }

  private async recordLedgerStagingOrThrow(ctx: LedgerBatchContext, stagingRef: string): Promise<void> {
    try {
      await this.batchLedger.recordStaging({
        batchId: ctx.batchId,
        requestId: ctx.requestId,
        mode: ctx.mode,
        stagingRef,
        at: this.now(),
      });
    } catch {
      throw this.ledgerUnavailableError();
    }
  }

  private async recordLedgerIngestingOrThrow(
    ctx: LedgerBatchContext,
    refs: { stagingRef?: string | null; outboxRef?: string | null; bodyHash?: string } = {},
  ): Promise<void> {
    try {
      await this.batchLedger.recordIngesting({
        batchId: ctx.batchId,
        requestId: ctx.requestId,
        mode: ctx.mode,
        bodyHash: refs.bodyHash ?? ctx.bodyHash,
        ...(refs.stagingRef !== undefined ? { stagingRef: refs.stagingRef } : {}),
        ...(refs.outboxRef !== undefined ? { outboxRef: refs.outboxRef } : {}),
        at: this.now(),
      });
    } catch {
      throw this.ledgerUnavailableError();
    }
  }

  private async recordLedgerPendingOrThrow(ctx: LedgerBatchContext, pendingExtractionId: string): Promise<void> {
    try {
      await this.batchLedger.recordPending({
        batchId: ctx.batchId,
        requestId: ctx.requestId,
        mode: ctx.mode,
        pendingExtractionId,
        at: this.now(),
      });
    } catch {
      throw this.ledgerUnavailableError();
    }
  }

  private async recordLedgerTerminalOrThrow(
    ctx: LedgerBatchContext,
    outcome: ExtractionBatchTerminalOutcome | 'failed',
    extra: { recordsCount?: number; detailCount?: number; queued?: boolean; reason?: string | null } = {},
  ): Promise<void> {
    try {
      await this.batchLedger.recordTerminal({
        batchId: ctx.batchId,
        requestId: ctx.requestId,
        mode: ctx.mode,
        outcome,
        ...(typeof extra.recordsCount === 'number' ? { recordsCount: extra.recordsCount } : {}),
        ...(typeof extra.detailCount === 'number' ? { detailCount: extra.detailCount } : {}),
        ...(extra.queued !== undefined ? { queued: extra.queued } : {}),
        ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
        at: this.now(),
      });
    } catch {
      throw this.ledgerUnavailableError();
    }
  }

  private async notePrewriteRejected(ctx: LedgerBatchContext, error: unknown): Promise<void> {
    if (!(error instanceof SidecarSettlementError)) return;
    if (!Number.isFinite(error.status) || error.status < 400 || error.status >= 500) return;
    if (error.code === 'ledger_unavailable') return;
    try {
      const result = await this.batchLedger.recordPrewriteRejected({
        batchId: ctx.batchId,
        requestId: ctx.requestId,
        mode: ctx.mode,
        reason: error.code,
        at: this.now(),
      });
      if (result.recorded) {
        const existing = isObject(error.details) ? { ...error.details } : {};
        (error as unknown as { details?: unknown }).details = {
          ...existing,
          attemptOutcome: 'prewrite_rejected',
          fallbackEligible: true,
          batchId: ctx.batchId,
          requestId: ctx.requestId,
        };
        return;
      }
      await this.batchLedger.recordTerminal({
        batchId: ctx.batchId,
        requestId: ctx.requestId,
        mode: ctx.mode,
        outcome: 'terminal_failed',
        reason: error.code,
        at: this.now(),
      }).catch(() => undefined);
    } catch {
      throw this.ledgerUnavailableError();
    }
  }

  private async localBatchEvidence(
    batchId: string,
    requestIds: readonly string[],
    clientItemIds: readonly string[],
  ): Promise<{ staging: boolean; outbox: boolean; pendingExtraction: boolean }> {
    let staging = false;
    let outbox = false;
    let pendingExtraction = false;
    try {
      const chunks = await this.local.store.listStagingChunks({ includeExpired: true });
      staging = chunks.some((chunk) => chunk.batchId === batchId
        || (typeof chunk.requestId === 'string' && requestIds.includes(chunk.requestId)));
    } catch {
      // Local staging unreadable/uncertain: fail closed (treated as present).
      staging = true;
    }
    try {
      const items = [...await this.local.outbox.list(), ...await this.local.outbox.listDead()];
      outbox = items.some((item) => {
        const meta = isObject(item.meta) ? item.meta : {};
        if (meta.batchId === batchId || meta.ledgerBatchId === batchId || meta.extractionBatchId === batchId) return true;
        if (typeof meta.ledgerRequestId === 'string' && requestIds.includes(meta.ledgerRequestId)) return true;
        if (requestIds.includes(item.requestId)) return true;
        const scope = isObject(meta.capabilityScope) ? meta.capabilityScope : null;
        if (scope && typeof scope.requestId === 'string' && requestIds.includes(scope.requestId)) return true;
        const metaClientItemIds = (meta as Record<string, unknown>).clientItemIds;
        if (Array.isArray(metaClientItemIds)
          && metaClientItemIds.some((id) => typeof id === 'string' && clientItemIds.includes(id))) return true;
        if (isObject(meta.evidence)
          && Object.keys(meta.evidence).some((id) => clientItemIds.includes(id))) return true;
        const body = isObject(item.body) ? item.body : {};
        const bodyItems = Array.isArray(body.items) ? body.items : [];
        if (bodyItems.some((entry) => isObject(entry)
          && typeof entry.clientItemId === 'string' && clientItemIds.includes(entry.clientItemId))) return true;
        return false;
      });
    } catch {
      outbox = true;
    }
    try {
      const extractions = await this.local.cache.list<StoredExtraction>('extraction:v1:');
      pendingExtraction = extractions.some((entry) => {
        const value = entry.value;
        if (!value || (value.status !== 'pending' && value.status !== 'failed')) return false;
        if (value.ledgerBatch?.batchId === batchId) return true;
        if (value.ledgerBatch?.requestId && requestIds.includes(value.ledgerBatch.requestId)) return true;
        return false;
      });
    } catch {
      pendingExtraction = true;
    }
    return { staging, outbox, pendingExtraction };
  }

  /**
   * GET /memory-runtime/v1/batches/:batchId
   * - terminal/pending summaries come from the durable ledger;
   * - `not_found` (status 404) only under the joint non-receipt proof:
   *   healthy ledger + no local staging/outbox/pending + capability receipt `none`
   *   for explicit since=batch.createdAt (and compaction boundary strictly passed).
   * - any missing/unavailable/seen/unknown component returns state=unknown.
   */
  async getBatch(
    batchId: string,
    options: IngestBatchQueryOptions = {},
  ): Promise<{ status: 200 | 404; data: Record<string, unknown>; warnings: string[]; degraded: boolean }> {
    const normalizedId = typeof batchId === 'string' ? batchId.trim() : '';
    const base = {
      batchId: normalizedId,
      outcomes: {},
      terminalOutcome: null as ExtractionBatchTerminalOutcome | null,
      pendingExtractionId: null as string | null,
      terminal: false,
      inflight: false,
    };
    if (!/^[A-Za-z0-9_.:-]{1,160}$/u.test(normalizedId)) {
      return {
        status: 200,
        data: { ...base, state: 'unknown', ledgerState: 'healthy', jointNonReceiptProof: false, reason: 'invalid_batch_id' },
        warnings: [],
        degraded: false,
      };
    }
    if (!this.batchLedger.isInitialized) {
      await this.batchLedger.init().catch(() => undefined);
    }
    if (!this.batchLedger.available) {
      return {
        status: 200,
        data: {
          ...base,
          state: 'unknown',
          ledgerState: 'unavailable',
          reason: 'ledger_unavailable',
        },
        warnings: ['wal_ledger_unavailable'],
        degraded: true,
      };
    }
    const summary = this.batchLedger.getSummary(normalizedId);
    if (summary) {
      if (summary.terminal) {
        return {
          status: 200,
          data: {
            batchId: summary.batchId,
            state: 'terminal',
            terminal: true,
            inflight: false,
            terminalOutcome: summary.terminalOutcome,
            terminalRequestId: summary.terminalRequestId,
            pendingExtractionId: summary.pendingExtractionId,
            outcomes: summary.outcomes,
            createdAt: summary.createdAt,
            updatedAt: summary.updatedAt,
            expiresAt: summary.expiresAt,
            ledgerState: 'healthy',
          },
          warnings: [],
          degraded: false,
        };
      }
      if (summary.state === 'pending') {
        return {
          status: 200,
          data: {
            batchId: summary.batchId,
            state: 'pending',
            terminal: false,
            inflight: true,
            pendingExtractionId: summary.pendingExtractionId,
            outcomes: summary.outcomes,
            createdAt: summary.createdAt,
            updatedAt: summary.updatedAt,
            expiresAt: null,
            ledgerState: 'healthy',
          },
          warnings: [],
          degraded: false,
        };
      }
      return {
        status: 200,
        data: {
          batchId: summary.batchId,
          state: 'unknown',
          terminal: false,
          inflight: true,
          intentState: summary.hasIngesting
            ? 'ingesting'
            : summary.hasStaging
              ? 'staging'
              : summary.hasReceived ? 'received' : 'unknown',
          pendingExtractionId: summary.pendingExtractionId,
          outcomes: summary.outcomes,
          createdAt: summary.createdAt,
          updatedAt: summary.updatedAt,
          expiresAt: null,
          ledgerState: 'healthy',
        },
        warnings: [],
        degraded: false,
      };
    }
    const requestIds = Array.isArray(options.requestIds)
      ? options.requestIds.filter((value): value is string => typeof value === 'string' && value.length > 0)
      : [];
    const clientItemIds = Array.isArray(options.clientItemIds)
      ? options.clientItemIds.filter((value): value is string => typeof value === 'string' && value.length > 0)
      : [];
    const localEvidence = await this.localBatchEvidence(normalizedId, requestIds, clientItemIds);
    if (localEvidence.staging || localEvidence.outbox || localEvidence.pendingExtraction) {
      return {
        status: 200,
        data: {
          ...base,
          state: 'unknown',
          inflight: true,
          ledgerState: 'healthy',
          reason: localEvidence.staging
            ? 'staging_present'
            : localEvidence.outbox ? 'outbox_present' : 'pending_extraction_present',
        },
        warnings: [],
        degraded: false,
      };
    }
    const since = typeof options.since === 'number' && Number.isSafeInteger(options.since) && options.since >= 0
      ? options.since
      : null;
    if (since === null) {
      return {
        status: 200,
        data: { ...base, state: 'unknown', ledgerState: 'healthy', reason: 'joint_proof_requires_since' },
        warnings: [],
        degraded: false,
      };
    }
    if (!this.client) {
      return {
        status: 200,
        data: { ...base, state: 'unknown', ledgerState: 'healthy', reason: 'capability_unavailable' },
        warnings: [],
        degraded: true,
      };
    }
    try {
      const response = await this.client.receiptsQuery({
        requestIds,
        clientItemIds,
        batchIds: [normalizedId],
        since,
      });
      const data = isObject(response.data) ? response.data : {};
      const receiptStatus = typeof data.status === 'string' ? data.status : 'unknown';
      const queryWindow = isObject(data.queryWindow) ? data.queryWindow : null;
      if (receiptStatus !== 'none') {
        this.degraded = true;
        return {
          status: 200,
          data: {
            ...base,
            state: 'unknown',
            ledgerState: 'healthy',
            reason: `receipt_${receiptStatus}`,
            receiptStatus,
            ...(queryWindow ? { queryWindow } : {}),
            ...(Array.isArray(data.pins) ? { pins: data.pins } : {}),
          },
          warnings: [`receipt_${receiptStatus}`],
          degraded: true,
        };
      }
      const effectiveSince = queryWindow && typeof queryWindow.effectiveSince === 'number' ? queryWindow.effectiveSince : null;
      const coverageStart = queryWindow && typeof queryWindow.coverageStart === 'number' ? queryWindow.coverageStart : null;
      const hasCompaction = queryWindow?.hasCompaction === true;
      const compactedBeforeCreatedAt = typeof queryWindow?.compactedBeforeCreatedAt === 'number'
        ? queryWindow.compactedBeforeCreatedAt
        : null;
      if (effectiveSince === null || coverageStart === null || effectiveSince < coverageStart
        || (hasCompaction && (compactedBeforeCreatedAt === null || effectiveSince <= compactedBeforeCreatedAt))) {
        return {
          status: 200,
          data: {
            ...base,
            state: 'unknown',
            ledgerState: 'healthy',
            reason: 'receipt_coverage_insufficient',
            receiptStatus,
            ...(queryWindow ? { queryWindow } : {}),
          },
          warnings: [],
          degraded: false,
        };
      }
      return {
        status: 404,
        data: {
          batchId: normalizedId,
          state: 'not_found',
          jointNonReceiptProof: true,
          ledgerState: 'healthy',
          stagingAbsent: true,
          outboxAbsent: true,
          receiptStatus: 'none',
          since,
          queryWindow,
        },
        warnings: [],
        degraded: false,
      };
    } catch (error) {
      this.degraded = true;
      const code = error instanceof CapabilityClientError ? error.code : 'capability_unavailable';
      return {
        status: 200,
        data: {
          ...base,
          state: 'unknown',
          ledgerState: 'healthy',
          reason: 'receipt_query_failed',
          capabilityError: code,
        },
        warnings: ['receipt_query_failed'],
        degraded: true,
      };
    }
  }

  private capabilityProxyError(error: unknown): SidecarSettlementError {
    if (error instanceof SidecarSettlementError) return error;
    if (error instanceof CapabilityClientError) {
      const status = error.status >= 400 && error.status < 600 ? error.status : 503;
      return new SidecarSettlementError(error.code || 'capability_unavailable', error.message, {
        status,
        retryable: error.retryable === true || status === 503,
        details: error.details,
      });
    }
    return new SidecarSettlementError('capability_unavailable', 'capability 代理不可用', {
      status: 503,
      retryable: true,
    });
  }

  async proxyReceiptsQuery(
    body: unknown,
  ): Promise<{ status: number; data: unknown; warnings: string[]; degraded: boolean }> {
    if (!this.client) {
      throw new SidecarSettlementError('capability_unavailable', 'capability 不可用', { status: 503, retryable: true });
    }
    if (!isObject(body)) {
      throw new SidecarSettlementError('invalid_request', '请求体必须是 JSON 对象', { status: 400 });
    }
    try {
      const response = await this.client.receiptsQuery(body);
      return {
        status: 200,
        data: response.data,
        warnings: Array.isArray(response.warnings) ? [...response.warnings] : [],
        degraded: response.degraded === true,
      };
    } catch (error) {
      throw this.capabilityProxyError(error);
    }
  }

  async proxyReceiptsPin(
    body: unknown,
  ): Promise<{ status: number; data: unknown; warnings: string[]; degraded: boolean }> {
    if (!this.client) {
      throw new SidecarSettlementError('capability_unavailable', 'capability 不可用', { status: 503, retryable: true });
    }
    if (!isObject(body)) {
      throw new SidecarSettlementError('invalid_request', '请求体必须是 JSON 对象', { status: 400 });
    }
    try {
      const response = await this.client.receiptsPin(body);
      return {
        status: 200,
        data: response.data,
        warnings: Array.isArray(response.warnings) ? [...response.warnings] : [],
        degraded: response.degraded === true,
      };
    } catch (error) {
      throw this.capabilityProxyError(error);
    }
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

    const ledgerCtx = this.ledgerBatchOf(input, bodyHash, idempotencyKey);
    if (ledgerCtx) {
      if (!this.batchLedger.isInitialized) await this.batchLedger.init().catch(() => undefined);
      if (!this.batchLedger.available) throw this.ledgerUnavailableError();
      const existingSummary = this.batchLedger.getSummary(ledgerCtx.batchId);
      if (existingSummary?.terminal) {
        const terminalOutcome = existingSummary.terminalOutcome;
        const terminalRequestId = existingSummary.terminalRequestId
          ?? existingSummary.requests[existingSummary.requests.length - 1]?.requestId
          ?? '';
        const warningsOut = ['batch_outcome_already_recorded'];
        const data: IngestResult = {
          accepted: { chunks: 0, records: 0 },
          stagingChunkIds: [],
          rawChunkIds: [],
          detailIds: [],
          detail: { ids: [], written: 0, duplicates: 0, queued: 0, failed: 0 },
          records: [],
          extraction: {
            id: `batch_${existingSummary.batchId}`,
            status: terminalOutcome === 'terminal_failed' ? 'failed' : 'completed',
            extractor: terminalRequestId.endsWith('_fb') ? 'heuristic' : 'host',
            records: [],
            detailIds: [],
            warnings: [...warningsOut],
            degraded: false,
          },
          queued: terminalOutcome === 'queued',
          duplicate: true,
          degraded: false,
          warnings: [...warningsOut],
        };
        return {
          status: terminalOutcome === 'queued' ? 202 : 200,
          data,
          warnings: data.warnings,
          degraded: false,
        };
      }
    }
    if (ledgerCtx) await this.recordLedgerReceivedOrThrow(ledgerCtx);

    const validatedInit = await (async () => {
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
    const builtChunks = this.buildChunks(input.chunks, { agentId, b1: b1GateOn });
    const threadId = explicitThreadId ?? this.deriveThreadId(agentId, builtChunks);
    const originCreatedAt = this.earliestTrustedTime(
      ...builtChunks.map((chunk) => (typeof (chunk as unknown as { at?: unknown }).at === 'number'
        ? (chunk as unknown as { at: number }).at : undefined)),
    ) ?? receivedAt;
    const builtSourceChunkIds = [...new Set(
      builtChunks.map((chunk) => this.sourceChunkIdOfChunk(chunk, agentId, threadId)),
    )].sort();
    const resolvedRequestId = idempotencyKey
      ?? (typeof input.requestId === 'string' && input.requestId.length > 0 ? input.requestId : null)
      ?? ledgerCtx?.requestId
      ?? `op_${sha256Hex(canonicalJson({
        v: 1,
        agentId,
        threadId,
        domain: requestDomain ?? null,
        sourceChunkIds: builtSourceChunkIds,
      })).slice(0, 40)}`;
    const requestExtraction = isObject(input.extraction) ? input.extraction : null;
    const requestBatchId = typeof requestExtraction?.batchId === 'string' && requestExtraction.batchId.length > 0
      ? requestExtraction.batchId : null;
    const resolvedBatchId = requestBatchId
      ?? ledgerCtx?.batchId
      ?? `b_sidecar_${sha256Hex(canonicalJson([
        agentId, threadId ?? '', originCreatedAt, builtSourceChunkIds,
      ])).slice(0, 32)}`;
    const deletionOriginCtx: DeletionOriginContext = {
      ...(ledgerCtx ?? {}),
      ...(requestDomain ? { domain: requestDomain } : {}),
      createdAt: originCreatedAt,
      threadId,
      batchId: resolvedBatchId,
      requestId: resolvedRequestId,
      b1: true,
      explicit: false,
    };
    const chunks = this.filterChunksForDeletion(builtChunks, warnings, deletionOriginCtx);
    const deletionChunksSkipped = builtChunks.length - chunks.length;
    const b1ChunkInfo = b1GateOn && chunks.length > 0
      ? this.b1ChunksOf(chunks, agentId, threadId)
      : null;
    const b1ChunkList: B1EvidenceChunk[] = b1ChunkInfo?.chunks ?? [];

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
        const hostModelExtractor: 'host' | 'local' | 'api' | null = isB1ModelExtractor(extractor)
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
    return {
      agentId, agentName, explicitThreadId, extractor, allowRemote, requestDomain, warnings,
      receivedAt, originCreatedAt, resolvedRequestId, resolvedBatchId, b1, b1GateOn, chunks, threadId,
      b1ChunkList, routedHost, explicitEvidence, b1HostEvidence, b1HostAllRejected, b1HostEmptyValid,
      hostCandidatesProvided, deletionChunksSkipped,
    };
    })().catch(async (error) => {
      if (ledgerCtx) await this.notePrewriteRejected(ledgerCtx, error);
      throw error;
    });
    const {
      agentId, agentName, explicitThreadId, extractor, allowRemote, requestDomain, warnings,
      receivedAt, originCreatedAt, resolvedRequestId, resolvedBatchId, b1, b1GateOn, chunks, threadId,
      b1ChunkList, routedHost, explicitEvidence, b1HostEvidence, b1HostAllRejected, b1HostEmptyValid,
      hostCandidatesProvided, deletionChunksSkipped,
    } = validatedInit;

    this.ingested += 1;
    const extractionId = `ext_${randomUUID().replace(/-/g, '')}`;

    if (chunks.length === 0 && deletionChunksSkipped > 0) {
      const extraction = await this.saveExtraction({
        id: extractionId,
        status: 'completed',
        extractor: this.b1Context().releaseGate === true ? 'host' : 'heuristic',
        records: [],
        detailIds: [],
        warnings,
        degraded: false,
        agentId,
        ...(agentName ? { agentName } : {}),
        ...(explicitThreadId ? { threadId: explicitThreadId } : {}),
        ...(requestDomain ? { domain: requestDomain } : {}),
        createdAt: receivedAt,
        receivedAt,
        stagingChunkIds: [],
        messageIds: this.messageIdsOf(chunks),
      });
      if (ledgerCtx) {
        await this.recordLedgerTerminalOrThrow(ledgerCtx, 'completed', { recordsCount: 0, detailCount: 0 });
      }
      const data: IngestResult = {
        accepted: { chunks: 0, records: 0 },
        stagingChunkIds: [],
        rawChunkIds: [],
        detailIds: [],
        detail: { ids: [], written: 0, duplicates: 0, queued: 0, failed: 0 },
        records: [],
        extraction: this.extractionView(extraction),
        queued: false,
        duplicate: false,
        degraded: false,
        warnings: [...warnings],
      };
      await this.rememberIdempotent(idempotencyCacheKey ?? '', bodyHash, 200, data);
      return { status: 200, data, warnings: data.warnings, degraded: false };
    }

    // 宿主明确要求 host 抽取但没有候选（或配置来源就是 host）：
    // 不偷偷换模型，返回 pending。
    const hostPending = !hostCandidatesProvided && !b1HostEmptyValid && routedHost.length === 0 && (
      extractor === 'host'
      || (extractor === 'auto' && this.config.model.source === 'host')
    );
    if (hostPending) {
      this.lifecycle?.assertAccepting('ingest.staging');
      const pendingStagingRef = `stg_${sha256Hex(`${ledgerCtx?.batchId ?? ''}\u0000${extractionId}`).slice(0, 24)}`;
      if (ledgerCtx) await this.recordLedgerStagingOrThrow(ledgerCtx, pendingStagingRef);
      const stagingChunkIds = await this.stageChunks({
        agentId,
        threadId,
        chunks,
        warnings,
        ledger: ledgerCtx,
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
        createdAt: receivedAt,
        receivedAt,
        requestId: resolvedRequestId,
        batchId: resolvedBatchId,
        originCreatedAt,
        stagingChunkIds,
        messageIds: this.messageIdsOf(chunks),
        ...(ledgerCtx ? { ledgerBatch: { batchId: ledgerCtx.batchId, requestId: ledgerCtx.requestId, mode: ledgerCtx.mode } } : {}),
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
      if (ledgerCtx) await this.recordLedgerPendingOrThrow(ledgerCtx, extraction.id);
      await this.rememberIdempotent(idempotencyCacheKey ?? '', bodyHash, 202, data);
      return { status: 202, data, warnings: data.warnings, degraded: false };
    }

    // 先写本地 staging，确保模型失败/超时不会丢原始材料；staging 不是权威。
    this.lifecycle?.assertAccepting('ingest.staging');
    const stagingRef = `stg_${sha256Hex(`${ledgerCtx?.batchId ?? ''}\u0000${extractionId}`).slice(0, 24)}`;
    if (ledgerCtx) await this.recordLedgerStagingOrThrow(ledgerCtx, stagingRef);
    const stagingChunkIds = await this.stageChunks({
      agentId,
      threadId,
      chunks,
      warnings,
      ledger: ledgerCtx,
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
      resolvedExtractor = isB1ModelExtractor(extractor) ? extractor : 'host';
      appendWarnings(warnings, ['no_extractable_memory']);
    } else if (b1HostEmptyValid) {
      resolvedExtractor = isB1ModelExtractor(extractor) ? extractor : 'host';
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

    const context: CandidateContext = {
      agentId,
      ...(agentName ? { agentName } : {}),
      threadId: explicitThreadId,
      messageIds: this.messageIdsOf(chunks),
      stagingChunkIds,
      extractionId,
      requestId: resolvedRequestId,
      batchId: resolvedBatchId,
      sourceChunkIdsByItem: this.sourceChunkIdsByClientItem(evidenceByClientItemId, chunks, agentId, threadId),
      extractor: resolvedExtractor,
      model,
      source: resolvedExtractor === 'host' ? 'host' : 'runtime',
      evidenceByClientItemId,
      receivedAt,
      originCreatedAt,
      ...(requestDomain ? { domain: requestDomain } : {}),
      ...(ledgerCtx ? { ledgerBatch: { batchId: ledgerCtx.batchId, requestId: ledgerCtx.requestId, mode: ledgerCtx.mode } } : {}),
      ...(b1GateOn ? { b1, b1Extraction: extractionMetaForRequest(input, {
        extractor: resolvedExtractor,
        degraded: degraded || fallbackReason !== null,
        fallbackReason,
      }) } : {}),
    };

    if (ledgerCtx) {
      await this.recordLedgerIngestingOrThrow(ledgerCtx, {
        stagingRef,
        outboxRef: stagingChunkIds.length > 0 ? stagingChunkIds[0] ?? null : null,
      });
    }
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
    const extractionStatus = outcome.skipped === true
      ? 'completed'
      : permanent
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
      createdAt: receivedAt,
      receivedAt,
      stagingChunkIds,
      messageIds: this.messageIdsOf(chunks),
    });
    await this.linkExtractionToOutbox(stagingChunkIds, extraction.id);
    if (ledgerCtx) {
      if (queued) {
        await this.recordLedgerTerminalOrThrow(ledgerCtx, 'queued', {
          recordsCount: outcome.records.length,
          detailCount: detailOutcome.ids.length,
          queued: true,
        });
      } else if (permanent || extractionStatus === 'failed') {
        await this.recordLedgerTerminalOrThrow(ledgerCtx, 'terminal_failed', {
          recordsCount: outcome.records.length,
          detailCount: detailOutcome.ids.length,
          reason: permanent ? 'permanent_failure' : 'failed',
        });
      } else if (extractionStatus === 'completed') {
        await this.recordLedgerTerminalOrThrow(ledgerCtx, 'completed', {
          recordsCount: outcome.records.length,
          detailCount: detailOutcome.ids.length,
        });
      } else {
        await this.recordLedgerPendingOrThrow(ledgerCtx, extraction.id);
      }
    }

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
      const extractionOriginAt = extraction.receivedAt ?? extraction.createdAt;
      const ledgerCtx: LedgerBatchContext | null = extraction.ledgerBatch
        ? {
          batchId: extraction.ledgerBatch.batchId,
          requestId: extraction.ledgerBatch.requestId,
          mode: extraction.ledgerBatch.mode,
          bodyHash: sha256Hex(canonicalJson({ batchId: extraction.ledgerBatch.batchId, requestId: extraction.ledgerBatch.requestId, extractionId: extraction.id })),
          ...(extraction.domain ? { domain: extraction.domain } : {}),
          ...(extraction.threadId ? { threadId: extraction.threadId } : {}),
          createdAt: extractionOriginAt,
        }
        : null;
      if ((extraction.status === 'completed' && extraction.records.length > 0)
        || extraction.status === 'failed') {
        if (ledgerCtx) {
          if (extraction.status === 'completed') {
            await this.recordLedgerTerminalOrThrow(ledgerCtx, 'completed', {
              recordsCount: extraction.records.length,
              detailCount: extraction.detailIds.length,
            });
          } else {
            await this.recordLedgerTerminalOrThrow(ledgerCtx, 'terminal_failed', {
              recordsCount: extraction.records.length,
              detailCount: extraction.detailIds.length,
              reason: 'extraction_failed',
            });
          }
        }
        return {
          extraction: this.extractionView(extraction),
          queued: false,
          degraded: this.degraded || extraction.status === 'failed',
          warnings: [...extraction.warnings],
        };
      }
      const stagedAll = await this.stagedChunksFor(extraction.stagingChunkIds);
      if (stagedAll.length === 0 || stagedAll.length !== new Set(extraction.stagingChunkIds).size) {
        const failed = await this.failExtraction(extraction, 'retention_expired');
        if (ledgerCtx) {
          await this.recordLedgerTerminalOrThrow(ledgerCtx, 'terminal_failed', {
            recordsCount: 0,
            detailCount: failed.detailIds.length,
            reason: 'retention_expired',
          });
        }
        return {
          extraction: this.extractionView(failed),
          queued: false,
          degraded: true,
          warnings: [...failed.warnings],
        };
      }
      const deletionWarnings: string[] = [];
      const stagedTrustedAt = this.earliestTrustedTime(
        ...stagedAll.map((chunk) => (typeof (chunk as unknown as { at?: unknown }).at === 'number'
          ? (chunk as unknown as { at: number }).at : undefined)),
        extractionOriginAt,
      );
      const extractionRequestId = extraction.requestId
        ?? ledgerCtx?.requestId
        ?? `op_ext_${sha256Hex(extraction.id).slice(0, 40)}`;
      const extractionMetaBatchId = isObject(extraction.extractionMeta)
        && typeof extraction.extractionMeta.batchId === 'string'
        && extraction.extractionMeta.batchId.length > 0 ? extraction.extractionMeta.batchId : null;
      const extractionBatchId = extraction.batchId
        ?? ledgerCtx?.batchId
        ?? extractionMetaBatchId
        ?? `b_ext_${sha256Hex(extraction.id).slice(0, 32)}`;
      const extractionOriginCtx: DeletionOriginContext = {
        ...(ledgerCtx ?? {
          ...(extraction.ledgerBatch ? { batchId: extraction.ledgerBatch.batchId, requestId: extraction.ledgerBatch.requestId } : {}),
        }),
        ...(extraction.domain ? { domain: extraction.domain } : {}),
        ...(extraction.threadId ? { threadId: extraction.threadId } : {}),
        createdAt: stagedTrustedAt,
        batchId: extractionBatchId,
        requestId: extractionRequestId,
        b1: true,
        explicit: false,
      };
      const staged = this.filterChunksForDeletion(stagedAll, deletionWarnings, extractionOriginCtx);
      const keptStagingIds = staged.map((chunk) => chunk.id);
      const keptStagingIdSet = new Set(keptStagingIds);
      const deletedStagingIds = stagedAll
        .filter((chunk) => !keptStagingIdSet.has(chunk.id))
        .map((chunk) => chunk.id);
      if (deletedStagingIds.length > 0) {
        // P1-B: physically purge matched staging bodies before failed/settled return.
        await this.clearStagingForDeletionStrict(deletedStagingIds);
        this.emitDeletionExcluded('extraction-staging', deletedStagingIds.length, 'cleared', '/extraction', extraction.id);
      }
      if (staged.length === 0 && deletionWarnings.length > 0) {
        const failed = await this.failExtraction(extraction, 'deleted_target_skipped', { stagingChunkIds: [] });
        if (ledgerCtx) {
          await this.recordLedgerTerminalOrThrow(ledgerCtx, 'terminal_failed', {
            recordsCount: 0,
            detailCount: failed.detailIds.length,
            reason: 'deleted_target_skipped',
          });
        }
        return {
          extraction: this.extractionView(failed),
          queued: false,
          degraded: true,
          warnings: [...new Set([...failed.warnings, ...deletionWarnings])],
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
      const warnings: string[] = [...deletionWarnings];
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
          receivedAt: extractionOriginAt,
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

      const baseContext: CandidateContext = {
        agentId: extraction.agentId,
        ...(extraction.agentName ? { agentName: extraction.agentName } : {}),
        threadId: b1GateOn ? extractionThreadId : extraction.threadId ?? null,
        messageIds: extraction.messageIds,
        stagingChunkIds: keptStagingIds,
        extractionId: extraction.id,
        requestId: extractionRequestId,
        batchId: extractionBatchId,
        sourceChunkIdsByItem: this.sourceChunkIdsByClientItem(
          evidenceByClientItemId,
          staged,
          extraction.agentId,
          b1GateOn ? extractionThreadId : extraction.threadId ?? this.deriveThreadId(extraction.agentId, staged),
        ),
        extractor: 'host',
        model: 'host-provided',
        source: 'host',
        evidenceByClientItemId,
        receivedAt: extractionOriginAt,
        originCreatedAt: this.earliestTrustedTime(
          ...staged.map((chunk) => (typeof (chunk as unknown as { at?: unknown }).at === 'number'
            ? (chunk as unknown as { at: number }).at : undefined)),
          extractionOriginAt,
        ) ?? extractionOriginAt,
        ...(extraction.domain ? { domain: extraction.domain } : {}),
        ...(ledgerCtx ? { ledgerBatch: { batchId: ledgerCtx.batchId, requestId: ledgerCtx.requestId, mode: ledgerCtx.mode } } : {}),
        ...(b1GateOn ? { b1, b1Extraction: { ...extractionMeta, extractor: 'host' } } : {}),
      };
      if (ledgerCtx) {
        await this.recordLedgerIngestingOrThrow(ledgerCtx, {
          stagingRef: extraction.id,
          outboxRef: keptStagingIds[0] ?? null,
        });
      }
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
        && keptStagingIds.length > 0) {
        await this.clearStaging(keptStagingIds, warnings, {
          excludeExtractionIds: [extraction.id],
        });
      } else if (nextStatus === 'completed' && outcome.records.length === 0 && !outcome.queued
        && detailOutcome.queued === 0 && keptStagingIds.length > 0) {
        await this.clearStaging(keptStagingIds, warnings, {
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
        stagingChunkIds: keptStagingIds,
        messageIds: extraction.messageIds,
        createdAt: extraction.createdAt,
        receivedAt: extractionOriginAt,
        ...(extraction.domain ? { domain: extraction.domain } : {}),
      });
      await this.linkExtractionToOutbox(keptStagingIds, updated.id);
      if (ledgerCtx) {
        if (queued) {
          await this.recordLedgerTerminalOrThrow(ledgerCtx, 'queued', {
            recordsCount: outcome.records.length,
            detailCount: detailOutcome.ids.length,
            queued: true,
          });
        } else if (permanent || nextStatus === 'failed') {
          await this.recordLedgerTerminalOrThrow(ledgerCtx, 'terminal_failed', {
            recordsCount: outcome.records.length,
            detailCount: detailOutcome.ids.length,
            reason: permanent ? 'permanent_failure' : 'failed',
          });
        } else if (nextStatus === 'completed') {
          await this.recordLedgerTerminalOrThrow(ledgerCtx, 'completed', {
            recordsCount: outcome.records.length,
            detailCount: detailOutcome.ids.length,
          });
        } else {
          await this.recordLedgerPendingOrThrow(ledgerCtx, updated.id);
        }
      }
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
    if (item.endpoint !== '/detail') {
      if (item.meta?.kind === 'record') {
        return this.applyReplayedRecord(item, data);
      }
      return true;
    }
    if (!this.client) return false;
    // 依赖 staging 的 Detail 重放在证据过期时必须显式 dead，不得静默确认。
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
      if (chunks.length !== new Set(stagingChunkIds).size) {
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
            ? { b1Evidence: value.b1Evidence as B1EvidenceMeta[] } : {}),
        }]),
      );
      const replayMetaOriginAt = typeof item.meta?.originCreatedAt === 'number'
        && Number.isSafeInteger(item.meta.originCreatedAt) && item.meta.originCreatedAt >= 0
        ? item.meta.originCreatedAt : undefined;
      const replayBatchId = typeof item.meta?.batchId === 'string' && item.meta.batchId.length > 0
        ? item.meta.batchId
        : (typeof item.meta?.b1Extraction?.batchId === 'string' && item.meta.b1Extraction.batchId.length > 0
          ? item.meta.b1Extraction.batchId
          : (typeof item.meta?.ledgerBatchId === 'string' && item.meta.ledgerBatchId.length > 0
            ? item.meta.ledgerBatchId : undefined));
      const replayRequestId = item.requestId
        ?? (typeof item.meta?.requestId === 'string' && item.meta.requestId.length > 0 ? item.meta.requestId : undefined);
      const replayThreadId = threadId ?? this.deriveThreadId(agentId, chunks);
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
      detailOutcome = await this.settleDetails({
        chunks,
        records,
        threadId: replayThreadId,
        context: {
          agentId,
          ...(typeof actor.displayName === 'string' ? { agentName: actor.displayName } : {}),
          threadId,
          messageIds: this.messageIdsOf(chunks),
          stagingChunkIds,
          ...(replayRequestId ? { requestId: replayRequestId } : {}),
          ...(replayBatchId ? { batchId: replayBatchId } : {}),
          sourceChunkIdsByItem: this.sourceChunkIdsByClientItem(
            evidenceByClientItemId, chunks, agentId, replayThreadId,
          ),
          extractor: provenance.extractor === 'local' || provenance.extractor === 'host'
            || provenance.extractor === 'api' ? provenance.extractor : 'heuristic',
          model: typeof provenance.model === 'string' ? provenance.model : null,
          source: provenance.source === 'host' ? 'host' : 'runtime',
          evidenceByClientItemId,
          ...(typeof item.meta?.domain === 'string' && item.meta.domain.length > 0 ? { domain: item.meta.domain } : {}),
          ...(replayMetaOriginAt !== undefined ? {
            originCreatedAt: replayMetaOriginAt,
            receivedAt: replayMetaOriginAt,
          } : {}),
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
            ...(item.meta?.threadId ? { threadId: item.meta.threadId } : {}),
            ...(typeof item.meta?.originCreatedAt === 'number'
              ? { originCreatedAt: item.meta.originCreatedAt } : {}),
            originExplicit: false,
            requestId: retryRequestId,
            ...(item.meta?.batchId ? { batchId: item.meta.batchId } : {}),
            ...(item.meta?.ledgerBatchId ? { ledgerBatchId: item.meta.ledgerBatchId } : {}),
            ...(item.meta?.ledgerRequestId ? { ledgerRequestId: item.meta.ledgerRequestId } : {}),
            stagingChunkIds: [...stagingChunkIds],
            ...(item.meta?.extractionIds ? { extractionIds: [...item.meta.extractionIds] } : {}),
            ...(item.meta?.evidence ? { evidence: item.meta.evidence } : {}),
            ...(item.meta?.clientItemIds ? { clientItemIds: [...item.meta.clientItemIds] } : {}),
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
    ledger,
  }: {
    agentId: string;
    threadId: string;
    chunks: RawChunk[];
    warnings: string[];
    ledger?: LedgerBatchContext | null;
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
      const chunk: RawChunk = {
        ...source,
        threadId,
        ...(ledger ? { batchId: ledger.batchId, requestId: ledger.requestId } : {}),
      };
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
        await this.local.cache.set<StoredExtraction>(key, {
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
        }, { ttlMs });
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
    for (const entry of await this.local.outbox.list()) {
      if (entry.id === excludeOutboxId) continue;
      for (const id of entry.meta?.stagingChunkIds ?? []) inUse.add(id);
    }
    const excluded = new Set(excludeExtractionIds);
    const extractions = await this.local.cache.list<StoredExtraction>('extraction:v1:');
    for (const { value } of extractions) {
      if (!value || (value.status !== 'pending' && value.status !== 'failed') || excluded.has(value.id)) continue;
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
              at: chunk.at,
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
          sourceChunkIds: [this.sourceChunkIdOfChunk(chunk, context.agentId, threadId)],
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
              at: chunk.at,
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

    const keptDetailItems: CapabilityDetailWriteItem[] = [];
    for (let offset = 0; offset < items.length; offset += MAX_DETAIL_ITEMS_PER_WRITE) {
      const preSlice = items.slice(offset, offset + MAX_DETAIL_ITEMS_PER_WRITE);
      const preSliceRequestId = this.detailRequestId(preSlice);
      keptDetailItems.push(...this.filterDetailItemsForDeletion(
        preSlice, context, warnings, preSliceRequestId,
      ));
    }
    items.splice(0, items.length, ...keptDetailItems);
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
        await this.enqueueDetail(requestId, actor, batch, batchStagingIds, outcome, batch.length, extractionIds, context);
        continue;
      }
      try {
        this.lifecycle?.assertAccepting('ingest.detail.request');
        await touchLease?.();
        const detailBody = detailRequestBody(
          requestId, actor, batch,
          context.b1Extraction?.batchId ?? context.batchId ?? context.ledgerBatch?.batchId ?? null,
        );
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
            extractionIds, context,
          );
        }
      } catch (error) {
        const code = error instanceof CapabilityClientError ? error.code : 'internal';
        if (error instanceof CapabilityClientError
          && error.code === 'deleted_tombstone_prevents_resurrection') {
          if (batchStagingIds.length > 0) {
            await this.clearStagingForDeletionStrict(batchStagingIds);
          }
          this.deletedTargetSkipped += Math.max(1, batch.length);
          appendWarnings(outcome.warnings, ['deleted_target_skipped']);
          this.emitDeletionExcluded('detail-race', Math.max(1, batch.length), 'skipped', '/detail');
          continue;
        }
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
        const retryable = retryableCapabilityError(error) || code === 'detail_quota_exceeded';
        if (retryable) outcome.unknown = true;
        appendWarnings(outcome.warnings, [`detail_write_failed:${code}`]);
        outcome.failures.push({ code, retryable });
        if (retryable) {
          await this.enqueueDetail(requestId, actor, batch, batchStagingIds, outcome, batch.length, extractionIds, context);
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
    context: CandidateContext | null = null,
  ): Promise<void> {
    this.lifecycle?.assertAccepting('ingest.detail.outbox');
    const detailBatchId = context?.b1Extraction?.batchId
      ?? context?.batchId
      ?? context?.ledgerBatch?.batchId
      ?? null;
    const body = detailRequestBody(requestId, actor, items, detailBatchId);
    const id = `ob_${sha256Hex(`${requestId}\u0000detail`).slice(0, 40)}`;
    const detailDeadlines = items
      .map((item) => item.expiresAt)
      .filter((value): value is number => typeof value === 'number' && value > 0);
    const operationExpiresAt = detailDeadlines.length > 0 ? Math.min(...detailDeadlines) : undefined;
    try {
      await this.local.outbox.enqueue({
        id,
        requestId,
        endpoint: '/detail',
        method: 'POST',
        body,
        createdAt: this.now(),
        ...(operationExpiresAt !== undefined ? { expiresAt: operationExpiresAt } : {}),
        meta: {
          kind: 'detail',
          ...((items[0]?.domain ?? context?.domain) ? { domain: items[0]?.domain ?? context?.domain } : {}),
          ...(context?.threadId ? { threadId: context.threadId } : {}),
          originCreatedAt: this.earliestTrustedTime(context?.originCreatedAt, context?.receivedAt) ?? this.now(),
          originExplicit: false,
          requestId,
          ...(context?.batchId ? { batchId: context.batchId } : {}),
          ...(items[0]?.clientItemId ? { clientItemId: items[0].clientItemId } : {}),
          ...(items.length > 0
            ? { clientItemIds: items.map((item) => item.clientItemId).filter((id): id is string => typeof id === 'string' && id.length > 0) }
            : {}),
          stagingChunkIds: [...stagingChunkIds],
          ...(extractionIds.length > 0 ? { extractionIds: [...new Set(extractionIds)] } : {}),
          ...(context?.b1 ? {
            b1: {
              releaseGate: context.b1.releaseGate === true,
              runtimeUnicodeSupported: context.b1.runtimeUnicodeSupported === true,
              runtimeUnicodeVersion: context.b1.runtimeUnicodeVersion,
              provenanceAvailable: context.b1.provenanceAvailable !== false,
              active: context.b1.active === true,
            },
          } : {}),
          ...(context?.b1Extraction ? {
            b1Extraction: {
              batchId: context.b1Extraction.batchId ?? context.batchId ?? null,
              promptVersion: context.b1Extraction.promptVersion ?? null,
              schemaVersion: context.b1Extraction.schemaVersion,
              extractor: context.b1Extraction.extractor,
              degraded: context.b1Extraction.degraded === true,
              fallbackReason: context.b1Extraction.fallbackReason ?? null,
            },
          } : {}),
          ...(capabilityScopeFor(this.client, 'detail:write', requestId, body) ?? {}),
        },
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
    const itemBuiltAt = this.now();
    const b1Identity = context.b1?.releaseGate ? await this.resolveB1WriteIdentity() : null;
    const initialItems = candidates.map((candidate) => toWriteItem(candidate, {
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
          at: itemBuiltAt,
          warnings: b1FinalizeWarnings,
        },
      } : {}),
    }));
    for (const item of initialItems) {
      const provenance = (item.provenance ?? {}) as unknown as Record<string, unknown>;
      const isB1Item = provenance.evidenceVersion === 1;
      if (isB1Item) {
        provenance.at = itemBuiltAt;
      } else {
        const sourceIds = context.sourceChunkIdsByItem?.get(item.clientItemId) ?? [];
        if (sourceIds.length > 0) {
          (item as unknown as Record<string, unknown>).sourceChunkIds = [...sourceIds];
        }
      }
    }
    const warnings: string[] = [...b1FinalizeWarnings];
    if (!context.b1?.releaseGate) {
      const supersedes = await this.resolveSupersedes(candidates, context, warnings);
      for (const [index, ids] of supersedes) {
        const item = initialItems[index];
        if (item && ids.length > 0) item.supersedes = ids;
      }
    }
    const prefilterRequestId = this.writeRequestId(context.agentId, initialItems);
    const items = this.filterWriteItemsForDeletion(initialItems, context, warnings, prefilterRequestId);
    if (items.length === 0) {
      return {
        records: [], queued: false, failed: 0, permanentFailures: [],
        degraded: false, warnings, status: 'completed',
      };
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
        && error.code === 'deleted_tombstone_prevents_resurrection') {
        if (context.stagingChunkIds.length > 0) {
          await this.clearStagingForDeletionStrict(context.stagingChunkIds);
        }
        this.deletedTargetSkipped += Math.max(1, items.length);
        appendWarnings(warnings, ['deleted_target_skipped']);
        this.emitDeletionExcluded('write-race', Math.max(1, items.length), 'skipped', '/write');
        return {
          records: [], queued: false, failed: 0, permanentFailures: [], degraded: false,
          warnings: [...warnings, 'deleted_target_skipped'],
          status: 'completed',
          skipped: true,
        };
      }
      if (error instanceof CapabilityClientError
        && (error.code === 'capability_disabled' || error.code === 'mode_mismatch')) {
        throw new SidecarSettlementError(
          'mode_mismatch',
          'capability 已撤销：写入不再入队',
          { status: 409, retryable: false, details: { reason: error.code } },
        );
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
            ...(context.domain ? { domain: context.domain } : {}),
            ...(context.receivedAt !== undefined ? { createdAt: context.receivedAt, receivedAt: context.receivedAt } : {}),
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
    const stableItems = bodyHashInputOf({ items } as Record<string, unknown>).items;
    const hash = sha256Hex(`${agentId}\u0000${canonicalJson(stableItems)}`).slice(0, 40);
    return `req_${hash}`;
  }

  private writeRequestBody(
    requestId: string,
    actor: Record<string, unknown>,
    items: CapabilityWriteItem[],
    context: CandidateContext,
  ): Record<string, unknown> {
    if (!context.b1?.releaseGate) {
      return {
        requestId,
        actor,
        items,
        ...(context.batchId ? { batchId: context.batchId } : {}),
      };
    }
    return buildWriteAttestationBody({
      requestId,
      actor: actor as { type: string; agentId?: string; displayName?: string },
      items: items as unknown as Array<Record<string, unknown>>,
      batchId: context.b1Extraction?.batchId ?? context.batchId ?? null,
    });
  }

  private detailRequestId(items: CapabilityDetailWriteItem[]): string {
    const stableItems = bodyHashInputOf({ items } as Record<string, unknown>).items;
    const hash = sha256Hex(canonicalJson(stableItems)).slice(0, 40);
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
    const itemDomain = typeof items[0]?.domain === 'string' && items[0].domain.length > 0
      ? items[0].domain
      : context.domain;
    const originCreatedAt = this.earliestTrustedTime(context.originCreatedAt, context.receivedAt) ?? this.now();
    const resolvedBatchId = context.batchId
      ?? context.b1Extraction?.batchId
      ?? context.ledgerBatch?.batchId
      ?? null;
    await this.local.outbox.enqueue({
      id,
      requestId,
      endpoint: '/write',
      method: 'POST',
      body,
      createdAt: this.now(),
      meta: {
        kind: 'record',
        ...(itemDomain ? { domain: itemDomain } : {}),
        ...(context.threadId ? { threadId: context.threadId } : {}),
        originCreatedAt,
        originExplicit: false,
        requestId,
        ...(resolvedBatchId ? { batchId: resolvedBatchId } : {}),
        ...(typeof items[0]?.clientItemId === 'string' ? { clientItemId: items[0].clientItemId } : {}),
        stagingChunkIds: [...context.stagingChunkIds],
        ...(context.extractionId ? { extractionIds: [context.extractionId] } : {}),
        ...(evidence ? { evidence } : {}),
        ...(evidence ? { clientItemIds: Object.keys(evidence) } : {}),
        ...(!evidence && items.length > 0
          ? { clientItemIds: items.map((item) => item.clientItemId).filter((id): id is string => typeof id === 'string' && id.length > 0) }
          : {}),
        ...(context.ledgerBatch ? {
          ledgerBatchId: context.ledgerBatch.batchId,
          ledgerRequestId: context.ledgerBatch.requestId,
        } : {}),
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
            batchId: context.b1Extraction.batchId ?? resolvedBatchId ?? null,
            promptVersion: context.b1Extraction.promptVersion ?? null,
            schemaVersion: context.b1Extraction.schemaVersion,
            extractor: context.b1Extraction.extractor,
            degraded: context.b1Extraction.degraded === true,
            fallbackReason: context.b1Extraction.fallbackReason ?? null,
          },
        } : {}),
        ...(capabilityScopeFor(this.client, 'write', requestId, body) ?? {}),
      },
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

  private async failExtraction(
    extraction: StoredExtraction,
    code: string,
    options: { stagingChunkIds?: string[] } = {},
  ): Promise<StoredExtraction> {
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
      ...(options.stagingChunkIds !== undefined
        ? { stagingChunkIds: [...options.stagingChunkIds], rawChunkIds: [...options.stagingChunkIds] }
        : {}),
    };
    const ttlMs = extraction.expiresAt - this.now();
    if (ttlMs <= 0) {
      await this.local.cache.delete(this.extractionCacheKey(extraction.id));
    } else {
      await this.local.cache.set(this.extractionCacheKey(extraction.id), failed, { ttlMs });
    }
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
    ledgerBatch?: { batchId: string; requestId: string; mode: ExtractionBatchMode };
    createdAt?: number;
    receivedAt?: number;
    requestId?: string;
    batchId?: string;
    originCreatedAt?: number;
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
      createdAt: input.createdAt ?? now,
      receivedAt: input.receivedAt ?? input.createdAt ?? now,
      ...(input.requestId ? { requestId: input.requestId } : {}),
      ...(input.batchId ? { batchId: input.batchId } : {}),
      ...(input.originCreatedAt !== undefined ? { originCreatedAt: input.originCreatedAt } : {}),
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
      ...(input.ledgerBatch ? { ledgerBatch: { ...input.ledgerBatch } } : {}),
    };
    await this.local.cache.set(this.extractionCacheKey(extraction.id), extraction, {
      ttlMs: this.extractionTtlMs,
    });
    return extraction;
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
  batchId?: string | null,
): Record<string, unknown> {
  const hasB1 = items.some((item) => isObject(item.provenance) && item.provenance.evidenceVersion === 1);
  if (!hasB1) {
    return {
      requestId, actor, op: 'write', items,
      ...(typeof batchId === 'string' && batchId.length > 0 ? { batchId } : {}),
    };
  }
  return buildDetailAttestationBody({
    requestId,
    actor: actor as { type: string; agentId?: string; displayName?: string },
    items: items as unknown as Array<Record<string, unknown>>,
    batchId: typeof batchId === 'string' && batchId.length > 0 ? batchId : null,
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

// Memory Runtime sidecar host API（`/memory-runtime/v1`）。
//
// W3a 骨架只提供：
// - GET /health   （无 token；仅 loopback，最小信息）
// - GET /version  （host token）
// - GET /status   （host token）
// 其余 ingest/recall/context/checkpoint/compact/self 等业务端点返回 501，
// 由 W4 实现；不得在骨架里伪造记忆读写。
//
// 安全基线（sidecar 契约 §4、§8、§11）：
// - 只监听 loopback；拒绝非 loopback Host/Origin；无 CORS、无 cookie；
// - 除 /health 外全部要求 Bearer host token；
// - 统一信封 {ok, requestId, apiVersion, data, warnings, degraded}；
// - 响应不包含 token，错误只给稳定 code + 短句。

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import {
  SIDECAR_API_PREFIX,
  SIDECAR_API_VERSION,
  SIDECAR_CAPABILITY_API_VERSION,
  SIDECAR_MAX_MCP_VERSION,
  SIDECAR_MIN_MCP_VERSION,
  SIDECAR_RUNTIME_VERSION,
  formatHostForUrl,
  isLoopbackHost,
  type SidecarConfig,
} from './config.js';
import type { SidecarMode, SidecarState } from './discovery.js';
import {
  resolveEffectiveIntervention,
  type EffectiveInterventionMode,
  type EffectiveInterventionPlanner,
  type EffectiveInterventionResolution,
  type InterventionPlannerSource,
} from './effective.js';
import type {
  IngestExtractionResult,
  IngestExtractionView,
  IngestHttpResult,
} from './ingest.js';
import type { SidecarObjectsApi } from './internal-objects.js';
import { SidecarSettlementError } from './errors.js';
import { sidecarB1VersionCapabilities } from './b1-release-gate.js';
import type { NamespacesView } from './settlement.js';
import {
  InferenceError,
  type InferenceApi,
  type InferenceStatusView,
} from './inference/types.js';
import type { InterventionPlannerTrace } from '../runtime/types.js';
import type { InterventionPlannerQueueMetrics } from './intervention-queue.js';
import { normalizeReconcilePlanInput, utf8ByteLength } from '../planner/reconcile-relation.js';

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const UNIMPLEMENTED_ROUTES = new Set([
  'mode',
  'config',
  'metrics',
]);

export type SidecarServerErrorCode = 'bind_not_loopback' | 'bind_failed' | 'not_listening';

export class SidecarServerError extends Error {
  readonly code: SidecarServerErrorCode;

  constructor(code: SidecarServerErrorCode, message: string) {
    super(message);
    this.name = 'SidecarServerError';
    this.code = code;
  }
}

export interface SidecarStatusIdentity {
  cloudId: string | null;
  profileId: string | null;
  hostId: string | null;
}

export interface SidecarStatusCapability {
  reachable: boolean;
  version: number | null;
  lastOkAt: number | null;
  error: string | null;
}

export interface SidecarStatusModel {
  configured: string;
  active: string;
  degraded: boolean;
  reason: string | null;
  /** 可选的模型告警；不包含密钥、prompt 或响应体。 */
  warnings?: string[];
  /** 只报告 credential 是否存在与来源，不报告 keyRef 或密钥。 */
  credential?: {
    configured: boolean;
    source: 'env' | 'file' | 'keychain' | null;
  };
  /** 本设备当前可用的模型来源。 */
  sources?: string[];
}

/**
 * 0.4.0 介入 effective mode 的只读诊断视图。
 * 只含枚举/布尔/稳定 warning code；不含 token、keyRef、endpoint 或配置正文。
 */
export interface SidecarStatusIntervention {
  /** 实际生效的介入模式；shadow 仅内部 diagnostic。 */
  mode: EffectiveInterventionMode;
  /** recall 使用的 planner。 */
  planner: EffectiveInterventionPlanner;
  /** 归一化后的 model.source（缺失时为默认 heuristic，但由 sourcePresent 区分）。 */
  source: InterventionPlannerSource;
  /** model.source 是否显式存在；false 表示 0.3 baseline/off。 */
  sourcePresent: boolean;
  /** 仅由 source presence/source 推导的 production 模式。 */
  derivedMode: EffectiveInterventionPlanner;
  legacyModePresent: boolean;
  legacyModeIgnored: boolean;
  legacyModeConflict: boolean;
  diagnosticShadow: boolean;
  /** W5：`/context` 单次绝对 deadline（毫秒）；已按 [200,1500] clamp。 */
  deadline: number;
  warnings: string[];
}

export interface SidecarStatusCounts {
  /** 本地 staging chunk 数（未沉降，非权威）。 */
  stagingChunks: number;
  localStagingChunks: number;
  traces: number;
  cachedRecords: number;
  /** 详情只读缓存条目数。 */
  detailCacheEntries: number;
  /** 详情只读缓存字节数。 */
  detailCacheBytes: number;
  outbox: number;
  deadLetter: number;
  /** 本地 Trace 数量。 */
  localTraces: number;
  /** 已接受的 ingest 请求数（不含幂等重放）。 */
  ingested: number;
  /** 已成功沉降到 capability 的记录数（含重复确认）。 */
  settled: number;
  /** 召回请求数（/recall）。 */
  recalls?: number;
  /** 上下文组装请求数（/context）。 */
  contexts?: number;
  /** 召回反馈数。 */
  feedback?: number;
  /** 沉默的召回/上下文次数。 */
  recallSilent?: number;
  /** 已确认写入/复用的 Compact 数。 */
  compacts?: number;
  /** 已确认写入的 ContextCheckpoint 数。 */
  checkpoints?: number;
  /** 已确认写入的 SelfRecord 数。 */
  selfRecords?: number;
  /** 进入 outbox 的对象写请求数。 */
  objectWritesQueued?: number;
  /** 永久失败的对象写请求数。 */
  objectWritesFailed?: number;
}

export interface SidecarStatusOutbox {
  items: number;
  bytes: number;
  oldestAt: number | null;
  /** 最老活动项年龄（毫秒）；不包含正文。 */
  oldestAgeMs?: number | null;
  deadItems?: number;
  deadBytes?: number;
  deadOldestAt?: number | null;
  deadOldestAgeMs?: number | null;
  /** 按操作类型/endpoint 聚合的活动与 dead 数量、最老年龄和最近失败。 */
  byOperation?: SidecarOutboxOperationView[];
  /** 按 endpoint 聚合（与 byOperation 同一批数据，便于兼容现有诊断习惯）。 */
  byEndpoint?: SidecarOutboxOperationView[];
  /** 每种 dead 稳定原因的数量。 */
  deadReasons?: Array<{ reason: string; count: number }>;
  /** 最近一次 revision/lease 冲突；不包含正文。 */
  lastConflict?: SidecarOutboxConflictView | null;
  /** timeout/partial 等可能已提交、需要权威回读对账的逻辑项；绝不伪造 committed。 */
  ambiguous?: SidecarOutboxAmbiguousView[];
}

export interface SidecarOutboxConflictView {
  code: string;
  at: number;
  endpoint: string;
  operation: string;
  requestId: string;
  status?: number;
  stage?: string;
  currentRevision?: number;
  expectedRevision?: number;
  hostId?: string;
  until?: number;
}

export interface SidecarOutboxOperationView {
  operation: string;
  endpoint: string;
  active: number;
  dead: number;
  oldestAgeMs: number | null;
  deadOldestAgeMs: number | null;
  lastFailure: {
    code: string;
    at: number;
    stage?: string;
    disposition?: string;
  } | null;
}

export interface SidecarOutboxAmbiguousView {
  requestId: string;
  endpoint: string;
  operation: string;
  stage?: string;
  reason: string;
  at: number;
  ageMs: number;
  possiblyCommitted: true;
  hint: 'may_have_been_committed';
  reconciliation: 'read_authoritative_objects';
  committedObjects?: {
    records: string[];
    details: string[];
    objects: string[];
  };
}

export interface SidecarStatusLimits {
  maxChunkBytes: number;
  maxContextTokens: number;
  maxRecall: number;
}

/** 详情能力/配额/保留诊断；不包含正文与 token。 */
export interface SidecarStatusDetails {
  /** capability `/detail` 是否可用（sidecar 已装配）。 */
  available: boolean;
  staging: {
    chunks: number;
    hours: number;
    maxBytes: number;
  };
  cache: {
    entries: number;
    bytes: number;
    days: number;
    maxBytes: number;
  };
  outbox: {
    items: number;
    bytes: number;
  };
  quota: {
    bytesPerDomain: number;
    bytesCloud: number;
    /** capability 报告的当前详情字节数（若可用）。 */
    usedBytes: number | null;
    /** capability 报告的配额（若可用）。 */
    bytes: number | null;
  };
  retentionDays: {
    conversation: number;
    tool_output: number;
    document_slice: number;
  };
  /** 脱敏运维诊断：日志、磁盘与本地队列聚合；不含路径/token/正文。 */
  diagnostics?: {
    logs: {
      files: number;
      bytes: number;
      latestAt: number | null;
    };
    disk: {
      stagingBytes: number;
      traceBytes: number;
      cacheBytes: number;
      detailCacheBytes: number;
      outboxBytes: number;
      deadBytes: number;
      logsBytes: number;
      totalBytes: number;
    };
    outbox: {
      active: number;
      dead: number;
      oldestAgeMs: number | null;
      deadOldestAgeMs: number | null;
      byOperation: SidecarOutboxOperationView[];
      deadReasons: Array<{ reason: string; count: number }>;
      lastConflict: SidecarOutboxConflictView | null;
      ambiguous: SidecarOutboxAmbiguousView[];
    };
    restartReason?: string | null;
  };
}

export interface SidecarStatusError {
  code: string;
  message: string;
  at: number;
}

export interface SidecarStatusSnapshot {
  mode: SidecarMode;
  identity: SidecarStatusIdentity;
  capability: SidecarStatusCapability;
  model: SidecarStatusModel;
  /** 0.4.0 effective intervention；旧 intervention.mode 不参与推导。 */
  intervention?: SidecarStatusIntervention;
  counts: SidecarStatusCounts;
  details: SidecarStatusDetails;
  outbox: SidecarStatusOutbox;
  limits: SidecarStatusLimits;
  warnings: string[];
  /** 最近的沉降错误；不包含正文/token。 */
  lastError: SidecarStatusError | null;
  /** 0.4.0 本机策略统计只读状态；不包含路径/token。 */
  policy?: {
    degraded: boolean;
    lastError: { code: string; at: number } | null;
    /** 最近一次介入 planner 诊断；只含枚举/计时/model id。 */
    planner?: {
      last: InterventionPlannerTrace | null;
      /** W5：独立 planner 队列只读指标。 */
      queue?: InterventionPlannerQueueMetrics;
      /** C2.3 reconcile planner status (counts/enums only, no fingerprint/content). */
      reconcile?: {
        gate: 'off' | 'heuristic' | 'model';
        source: string;
        sourcePresent: boolean;
        admission: unknown;
        stuck: boolean;
        restartAttempts?: number;
        restartInProgress?: boolean;
        degraded?: boolean;
        plannerCircuit?: unknown;
        fallback?: number;
      };
    };
  };
  /** 模型安装/引擎/推荐状态；不包含 token/path。 */
  inference?: InferenceStatusView;
}

export interface SidecarStatus extends SidecarStatusSnapshot {
  state: SidecarState;
  degraded: boolean;
  pid: number;
  startedAt: number;
  uptimeMs: number;
}

export interface SidecarIngestApi {
  handleIngest(request: unknown, options: { idempotencyKey?: string | null; signal?: AbortSignal; deadlineAt?: number }): Promise<IngestHttpResult>;
  getExtraction(id: string): Promise<IngestExtractionView | null>;
  completeExtraction(id: string, candidates: unknown): Promise<IngestExtractionResult>;
  getBatch?(
    batchId: string,
    options?: { since?: number | null; requestIds?: string[]; clientItemIds?: string[] },
  ): Promise<{ status: 200 | 404; data: Record<string, unknown>; warnings: string[]; degraded: boolean }>;
  proxyReceiptsQuery?(body: unknown): Promise<{ status: number; data: unknown; warnings: string[]; degraded: boolean }>;
  proxyReceiptsPin?(body: unknown): Promise<{ status: number; data: unknown; warnings: string[]; degraded: boolean }>;
  proxyDeletionsQuery?(body: unknown): Promise<{ status: number; data: unknown; warnings: string[]; degraded: boolean }>;
}

export interface SidecarNamespacesApi {
  getNamespaces(agentId: string | null): Promise<NamespacesView>;
}

/** 0.4.0 介入策略运维面（Console reset）。 */
export interface SidecarInterventionApi {
  resetInterventionPolicy(): Promise<{
    reset: true;
    policyVersion: string;
    removedDomains: number;
  }>;
}

/** 召回/上下文/trace 的 host API；由 RecallService 实现。 */
export interface SidecarRecallApi {
  handleRecall(request: unknown, options?: { signal?: AbortSignal; deadlineAt?: number }): Promise<{
    status: 200;
    data: unknown;
    warnings: string[];
    degraded: boolean;
  }>;
  /** `hostToken` 只用于签发 outcome binding；不进入响应正文。 */
  handleContext(request: unknown, hostToken?: string, options?: { signal?: AbortSignal; deadlineAt?: number }): Promise<{
    status: 200;
    data: unknown;
    warnings: string[];
    degraded: boolean;
  }>;
  getTraces(query: {
    limit?: number | string | null;
    agentId?: string | null;
    threadId?: string | null;
  }): Promise<{
    traces: unknown[];
    total: number;
    warnings: string[];
    degraded: boolean;
  }>;
  getTrace(id: string): Promise<unknown | null>;
  expandRecall(recallId: string, request: unknown): Promise<{
    status: 200;
    data: unknown;
    warnings: string[];
    degraded: boolean;
  }>;
  getDetail(id: string): Promise<{
    status: 200;
    data: unknown;
    warnings: string[];
    degraded: boolean;
  }>;
  submitFeedback(traceId: string, body: unknown): Promise<{
    traceId: string;
    feedback: { useful: boolean; reason?: string; at: number };
    quarantined: string[];
    warnings: string[];
    degraded: boolean;
  }>;
  submitOutcome(traceId: string, body: unknown, auth?: {
    hostToken?: string;
    console?: boolean;
    internal?: boolean;
  }): Promise<{
    traceId: string;
    outcome: unknown | null;
    duplicate: boolean;
    recorded: boolean;
    withinWindow: boolean | null;
    warnings: string[];
    degraded: boolean;
  }>;
}

export interface SidecarServerOptions {
  config: SidecarConfig;
  hostToken: string;
  /**
   * 0.4.0 W4：MCP admin 代理持有的独立 secret，只用于 `source=console`。
   * 不写 discovery/磁盘/日志；缺省或与 hostToken 相同时 console 通道关闭。
   */
  adminToken?: string;
  identity?: Partial<SidecarStatusIdentity>;
  getStatus?: () => SidecarStatusSnapshot | Promise<SidecarStatusSnapshot>;
  /** `/version` 的模型状态；缺省从 getStatus().model 读取。 */
  getModelStatus?: () => SidecarStatusModel | Promise<SidecarStatusModel>;
  /** 测试/嵌入式覆盖；生产不传，按当前 config 动态推导。 */
  effectiveIntervention?: EffectiveInterventionResolution;
  /** main 解析的 internal diagnostic shadow（config 或 env）；缺省读 config。 */
  diagnosticShadow?: boolean;
  ingest?: SidecarIngestApi;
  namespaces?: SidecarNamespacesApi;
  recall?: SidecarRecallApi;
  objects?: SidecarObjectsApi;
  intervention?: SidecarInterventionApi;
  /** inference host API；缺省时 /models 返回 501。 */
  inference?: InferenceApi;
  /** 动态降级标记（沉降/outbox）；与显式 degraded 取或。 */
  getDegraded?: () => boolean;
  state?: SidecarState;
  degraded?: boolean;
  now?: () => number;
  startedAt?: number;
  runtimeVersion?: string;
  apiVersion?: number;
  capabilityApiVersion?: number;
  minMcpVersion?: string;
  maxMcpVersion?: string;
}

export interface SidecarListenResult {
  host: string;
  port: number;
  url: string;
  healthUrl: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 只暴露枚举/布尔/稳定 code；绝不把 config 正文带进状态面。 */
export function interventionStatusView(
  resolution: EffectiveInterventionResolution,
  deadlineMs: number,
): SidecarStatusIntervention {
  return {
    mode: resolution.mode,
    planner: resolution.planner,
    source: resolution.source,
    sourcePresent: resolution.sourcePresent,
    derivedMode: resolution.derivedMode,
    legacyModePresent: resolution.legacyModePresent,
    legacyModeIgnored: resolution.legacyModeIgnored,
    legacyModeConflict: resolution.legacyModeConflict,
    diagnosticShadow: resolution.diagnosticShadow,
    deadline: deadlineMs,
    warnings: [...resolution.warnings],
  };
}

function requestIdOf(req: IncomingMessage): string {
  const incoming = req.headers['x-request-id'];
  return typeof incoming === 'string' && REQUEST_ID_RE.test(incoming) ? incoming : `req_${randomUUID()}`;
}

function safeTokenEqual(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return left.length === right.length && timingSafeEqual(left, right);
}

/** capability / sidecar 只接受这三个 loopback 地址（含 IPv4-mapped IPv6）。 */
export function isLoopbackAddress(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

interface ParsedHost {
  hostname: string;
  port: number | null;
}

export function parseHostHeader(header: string | undefined): ParsedHost | null {
  if (typeof header !== 'string' || header.trim().length === 0) return null;
  const value = header.trim();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end < 0) return null;
    const hostname = value.slice(1, end);
    const rest = value.slice(end + 1);
    if (rest === '') return { hostname, port: null };
    if (!rest.startsWith(':')) return null;
    const port = Number(rest.slice(1));
    return Number.isInteger(port) && port > 0 ? { hostname, port } : null;
  }
  const colon = value.lastIndexOf(':');
  if (colon < 0) return { hostname: value, port: null };
  const hostname = value.slice(0, colon);
  if (hostname.includes(':')) return { hostname: value, port: null };
  const port = Number(value.slice(colon + 1));
  if (!Number.isInteger(port) || port <= 0) return null;
  return { hostname, port };
}

/** Host 头必须是 loopback；若带端口，必须与本地监听端口一致。 */
export function isLoopbackHostHeader(header: string | undefined, localPort?: number): boolean {
  const parsed = parseHostHeader(header);
  if (!parsed || !isLoopbackHost(parsed.hostname)) return false;
  if (parsed.port !== null && typeof localPort === 'number' && Number.isInteger(localPort) && localPort > 0 && parsed.port !== localPort) {
    return false;
  }
  return true;
}

/** 存在 Origin 时必须指向本机 loopback；不存在则允许（纯 bearer 调用）。 */
export function isLoopbackOrigin(origin: string | undefined, localPort?: number): boolean {
  if (origin === undefined || origin === '') return true;
  if (origin === 'null') return false;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username.length > 0 || url.password.length > 0) return false;
  if (!isLoopbackHost(url.hostname)) return false;
  if (url.port && typeof localPort === 'number' && Number.isInteger(localPort) && localPort > 0 && Number(url.port) !== localPort) {
    return false;
  }
  return true;
}

/**
 * 读取 JSON 请求体；超过 2 MiB 返回 413，不无限缓冲。
 * 超限后继续排空请求，避免客户端收到连接重置而不是错误信封。
 */
async function readJsonBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    if (!tooLarge) chunks.push(buffer);
  }
  if (tooLarge) {
    throw new SidecarSettlementError('payload_too_large', '请求体超过 2 MiB', { status: 413 });
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim().length === 0) {
    throw new SidecarSettlementError('invalid_request', '请求体必须是 JSON 对象', { status: 400 });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new SidecarSettlementError('invalid_request', '请求体不是合法 JSON', { status: 400 });
  }
  if (!isObject(parsed)) {
    throw new SidecarSettlementError('invalid_request', '请求体必须是 JSON 对象', { status: 400 });
  }
  return parsed;
}

export class SidecarServer {
  readonly config: SidecarConfig;
  readonly hostToken: string;
  readonly startedAt: number;
  readonly runtimeVersion: string;
  readonly apiVersion: number;
  readonly capabilityApiVersion: number;
  readonly minMcpVersion: string;
  readonly maxMcpVersion: string;

  state: SidecarState;
  degraded: boolean;
  mode: SidecarMode = 'immersive';

  private readonly identity: SidecarStatusIdentity;
  /** 独立 admin secret；host token 永远不能冒充 console。 */
  private readonly adminToken: string | null;
  private readonly effectiveInterventionOverride?: EffectiveInterventionResolution;
  private readonly diagnosticShadowOverride?: boolean;

  private get diagnosticShadow(): boolean {
    return this.diagnosticShadowOverride
      ?? (this.config.intervention.diagnosticShadow === true);
  }
  private readonly getStatus?: () => SidecarStatusSnapshot | Promise<SidecarStatusSnapshot>;

  /** 动态推导，保证 model.source 热切换后 /status、/version 立即反映。 */
  private get effectiveIntervention(): EffectiveInterventionResolution {
    return this.effectiveInterventionOverride ?? resolveEffectiveIntervention({
      source: this.config.model.source,
      sourcePresent: this.config.model.sourcePresent,
      legacyMode: this.config.intervention.mode,
      legacyModePresent: this.config.intervention.legacyModePresent,
      diagnosticShadow: this.diagnosticShadow,
      queryPlan: this.config.recall.queryPlan,
    });
  }
  private readonly getModelStatus?: () => SidecarStatusModel | Promise<SidecarStatusModel>;
  private readonly ingest?: SidecarIngestApi;
  private readonly namespaces?: SidecarNamespacesApi;
  private readonly recall?: SidecarRecallApi;
  private readonly objects?: SidecarObjectsApi;
  private readonly intervention?: SidecarInterventionApi;
  private readonly inference?: InferenceApi;
  private readonly getDegraded?: () => boolean;
  private readonly now: () => number;
  private server: Server | null = null;
  private host = '';
  private port = 0;
  private stopping = false;
  private closePromise: Promise<void> | null = null;
  private activeImmersiveRequests = 0;
  private readonly immersiveIdleWaiters = new Set<() => void>();
  private readonly requestControllers = new Set<AbortController>();
  private readonly pendingPlannerPromises = new Set<Promise<unknown>>();

  constructor(options: SidecarServerOptions) {
    this.config = options.config;
    this.hostToken = options.hostToken;
    // fail closed：缺省、空值或与 host token 相同都不提供 console 通道。
    this.adminToken = typeof options.adminToken === 'string'
      && options.adminToken.length > 0
      && !safeTokenEqual(options.adminToken, options.hostToken)
      ? options.adminToken
      : null;
    this.identity = {
      cloudId: options.identity?.cloudId ?? null,
      profileId: options.identity?.profileId ?? null,
      hostId: options.identity?.hostId ?? null,
    };
    this.effectiveInterventionOverride = options.effectiveIntervention;
    this.diagnosticShadowOverride = options.diagnosticShadow;
    this.getStatus = options.getStatus;
    this.getModelStatus = options.getModelStatus;
    this.ingest = options.ingest;
    this.namespaces = options.namespaces;
    this.recall = options.recall;
    this.objects = options.objects;
    this.intervention = options.intervention;
    this.inference = options.inference;
    this.getDegraded = options.getDegraded;
    this.state = options.state ?? 'starting';
    this.degraded = options.degraded === true;
    this.now = options.now ?? Date.now;
    this.startedAt = options.startedAt ?? this.now();
    this.runtimeVersion = options.runtimeVersion ?? SIDECAR_RUNTIME_VERSION;
    this.apiVersion = options.apiVersion ?? SIDECAR_API_VERSION;
    this.capabilityApiVersion = options.capabilityApiVersion ?? SIDECAR_CAPABILITY_API_VERSION;
    this.minMcpVersion = options.minMcpVersion ?? SIDECAR_MIN_MCP_VERSION;
    this.maxMcpVersion = options.maxMcpVersion ?? SIDECAR_MAX_MCP_VERSION;
  }

  /** 当前降级状态：显式标记、休眠、沉降/outbox 或 stuck reconcile provider。 */
  currentDegraded(): boolean {
    if (this.mode !== 'immersive' || this.degraded || this.getDegraded?.() === true) return true;
    try {
      return this.inference?.getReconcilePlannerStatus?.().admission?.plannerProviderStuck === true;
    } catch {
      return false;
    }
  }

  private plannerStatusView(): {
    gate: 'off' | 'heuristic' | 'model'; source: string; sourcePresent: boolean;
    admission: { plannerProviderStuck?: boolean } & Record<string, unknown>;
    stuck: boolean;
    degraded: boolean;
    restartAttempts: number;
    restartInProgress: boolean;
    plannerCircuit: unknown;
  } | null {
    const inference = this.inference;
    if (!inference || typeof inference.getReconcilePlannerStatus !== 'function') return null;
    try {
      const status = inference.getReconcilePlannerStatus();
      const stuck = status.admission.plannerProviderStuck === true;
      return {
        gate: status.gate,
        source: status.source,
        sourcePresent: status.sourcePresent,
        admission: status.admission as { plannerProviderStuck?: boolean } & Record<string, unknown>,
        stuck,
        degraded: stuck,
        restartAttempts: typeof (status as unknown as { restartAttempts?: unknown }).restartAttempts === 'number'
          ? Math.max(0, (status as unknown as { restartAttempts: number }).restartAttempts) : 0,
        restartInProgress: (status as unknown as { restartInProgress?: unknown }).restartInProgress === true,
        plannerCircuit: status.plannerCircuit,
      };
    } catch {
      return null;
    }
  }

  get isListening(): boolean {
    return this.server !== null;
  }

  get listenedHost(): string {
    return this.host;
  }

  get listenedPort(): number {
    return this.port;
  }

  get url(): string {
    return `http://${formatHostForUrl(this.host)}:${this.port}${SIDECAR_API_PREFIX}`;
  }

  get healthUrl(): string {
    return `${this.url}/health`;
  }

  private candidatePorts(configured: number): number[] {
    if (configured === 0) return [0];
    if (configured === 7341) {
      return [7341, 7342, 7343, 7344, 7345, 7346, 7347, 7348, 7349, 7350, 0];
    }
    return [configured, 0];
  }

  private async bind(port: number): Promise<void> {
    if (!isLoopbackHost(this.config.http.host)) {
      throw new SidecarServerError('bind_not_loopback', 'sidecar HTTP 只允许绑定 loopback 地址');
    }
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, this.config.http.host);
    }).catch((error: NodeJS.ErrnoException) => {
      server.close(() => undefined);
      throw error;
    });
    const address = server.address();
    if (address && typeof address === 'object') {
      this.host = address.address;
      this.port = address.port;
    } else {
      this.host = this.config.http.host;
      this.port = port;
    }
    this.server = server;
  }

  /** 监听；默认端口占用时按 7341–7350 → 临时端口回退。 */
  async listen(): Promise<SidecarListenResult> {
    if (this.server) {
      return { host: this.host, port: this.port, url: this.url, healthUrl: this.healthUrl };
    }
    let lastError: unknown = null;
    for (const port of this.candidatePorts(this.config.http.port)) {
      try {
        await this.bind(port);
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') continue;
        break;
      }
    }
    if (this.server === null) {
      const code = (lastError as NodeJS.ErrnoException)?.code;
      throw new SidecarServerError(
        'bind_failed',
        code === 'EACCES' ? 'sidecar 端口无权限绑定' : 'sidecar HTTP 监听失败',
      );
    }
    if (this.state === 'starting') this.state = 'ready';
    return { host: this.host, port: this.port, url: this.url, healthUrl: this.healthUrl };
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.stopping = true;
    this.state = 'stopping';
    this.closePromise = (async () => {
      const server = this.server;
      this.server = null;
      if (!server) {
        this.state = 'stopped';
        return;
      }
      await new Promise<void>((resolve) => {
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          resolve();
        };
        // 即使连接关闭回调异常/缺失，也不能让进程退出无限等待。
        const timer = setTimeout(() => {
          server.closeAllConnections?.();
          finish();
        }, 2000);
        timer.unref?.();
        try {
          server.close(finish);
          server.closeAllConnections?.();
        } catch {
          finish();
        }
      });
      this.state = 'stopped';
    })();
    return this.closePromise;
  }

  setState(state: SidecarState): void {
    this.state = state;
  }

  setDegraded(degraded: boolean): void {
    this.degraded = degraded;
  }

  /**
   * 立即撤销沉浸式准入，并有界等待已接受请求退出。
   * false 表示仍有工作未静默完成；调用方必须报告 incomplete/degraded。
   */
  private immersiveIdle(): boolean {
    return this.activeImmersiveRequests === 0 && this.pendingPlannerPromises.size === 0;
  }

  async setMode(mode: SidecarMode, { timeoutMs = 2000 }: { timeoutMs?: number } = {}): Promise<boolean> {
    this.mode = mode;
    if (mode === 'immersive' || this.immersiveIdle()) return true;
    await new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.immersiveIdleWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(() => {
        for (const controller of [...this.requestControllers]) {
          try { controller.abort('server_stopping'); } catch { /* ignore */ }
        }
        finish();
      }, Math.max(0, timeoutMs));
      timer.unref?.();
      this.immersiveIdleWaiters.add(finish);
      if (this.immersiveIdle()) finish();
    });
    return this.immersiveIdle();
  }

  private envelope(requestId: string, data: unknown, warnings: string[] = [], degraded = false) {
    return {
      ok: true,
      requestId,
      apiVersion: this.apiVersion,
      data,
      warnings,
      degraded,
    };
  }

  private errorEnvelope(
    requestId: string,
    code: string,
    message: string,
    details?: unknown,
    retryable = false,
  ) {
    return {
      ok: false,
      requestId,
      apiVersion: this.apiVersion,
      error: {
        code,
        message,
        retryable,
        ...(details !== undefined ? { details } : {}),
      },
    };
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    if (res.writableEnded) return;
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-mebular-degraded', String(this.currentDegraded()));
    res.end(JSON.stringify(body));
  }

  private sendError(
    res: ServerResponse,
    status: number,
    requestId: string,
    code: string,
    message: string,
    details?: unknown,
    retryable = false,
  ): void {
    if (status === 401) res.setHeader('www-authenticate', 'Bearer');
    this.send(res, status, this.errorEnvelope(requestId, code, message, details, retryable));
  }

  private authorize(req: IncomingMessage): { ok: true } | { ok: false; code: string } {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      return { ok: false, code: 'unauthorized' };
    }
    const token = header.slice('Bearer '.length).trim();
    if (token.length === 0) return { ok: false, code: 'unauthorized' };
    if (!safeTokenEqual(token, this.hostToken)) return { ok: false, code: 'invalid_token' };
    return { ok: true };
  }

  private async modelPayload(): Promise<SidecarStatusModel> {
    let model: SidecarStatusModel | null = null;
    if (this.getModelStatus) {
      const provided = await this.getModelStatus();
      if (isObject(provided)) model = provided as SidecarStatusModel;
    } else if (this.getStatus) {
      const snapshot = await this.getStatus();
      if (isObject(snapshot?.model)) model = snapshot.model as SidecarStatusModel;
    }
    const configured = typeof model?.configured === 'string' ? model.configured : 'heuristic';
    const active = typeof model?.active === 'string' ? model.active : 'heuristic';
    const credential = isObject(model?.credential)
      ? {
        configured: model.credential.configured === true,
        source: model.credential.source === 'env' || model.credential.source === 'file'
          || model.credential.source === 'keychain'
          ? model.credential.source
          : null,
      }
      : { configured: false, source: null as 'env' | 'file' | 'keychain' | null };
    return {
      configured,
      active,
      degraded: model?.degraded === true,
      reason: typeof model?.reason === 'string' ? model.reason : null,
      warnings: Array.isArray(model?.warnings)
        ? model.warnings.filter((warning): warning is string => typeof warning === 'string')
        : [],
      credential,
      sources: Array.isArray(model?.sources)
        ? model.sources.filter((source): source is string => typeof source === 'string')
        : ['heuristic', 'host'],
    };
  }

  private async statusPayload(): Promise<SidecarStatus> {
    const fallback: SidecarStatusSnapshot = {
      mode: 'immersive',
      identity: { ...this.identity },
      capability: { reachable: false, version: null, lastOkAt: null, error: null },
      model: {
        configured: 'heuristic',
        active: 'heuristic',
        degraded: false,
        reason: null,
        warnings: [],
        credential: { configured: false, source: null },
        sources: ['heuristic', 'host'],
      },
      intervention: interventionStatusView(this.effectiveIntervention, this.config.context.deadlineMs),
      counts: {
        stagingChunks: 0,
        localStagingChunks: 0,
        traces: 0,
        cachedRecords: 0,
        detailCacheEntries: 0,
        detailCacheBytes: 0,
        outbox: 0,
        deadLetter: 0,
        localTraces: 0,
        ingested: 0,
        settled: 0,
        recalls: 0,
        contexts: 0,
        feedback: 0,
        recallSilent: 0,
        compacts: 0,
        checkpoints: 0,
        selfRecords: 0,
        objectWritesQueued: 0,
        objectWritesFailed: 0,
      },
      details: {
        available: Boolean(this.recall),
        staging: {
          chunks: 0,
          hours: this.config.detail.stagingHours,
          maxBytes: this.config.detail.stagingBytes,
        },
        cache: {
          entries: 0,
          bytes: 0,
          days: this.config.detail.cacheDays,
          maxBytes: this.config.detail.cacheBytes,
        },
        outbox: { items: 0, bytes: 0 },
        quota: {
          bytesPerDomain: this.config.detail.quotaBytesPerDomain,
          bytesCloud: this.config.detail.quotaBytesCloud,
          usedBytes: null,
          bytes: null,
        },
        retentionDays: { conversation: 30, tool_output: 7, document_slice: 90 },
      },
      outbox: { items: 0, bytes: 0, oldestAt: null },
      limits: {
        maxChunkBytes: this.config.limits.maxChunkBytes,
        maxContextTokens: this.config.limits.maxContextTokens,
        maxRecall: this.config.limits.maxRecall,
      },
      warnings: [],
      lastError: null,
    };
    let snapshot = fallback;
    if (this.getStatus) {
      const provided = await this.getStatus();
      if (isObject(provided)) snapshot = provided as SidecarStatusSnapshot;
    }
    const plannerReconcile = this.plannerStatusView();
    const warnings = [...new Set([
      ...(snapshot.warnings ?? []),
      ...this.effectiveIntervention.warnings,
      ...(plannerReconcile?.stuck ? ['planner_provider_stuck'] : []),
    ])];
    const basePolicy = snapshot.policy && typeof snapshot.policy === 'object' ? snapshot.policy : undefined;
    const policy = plannerReconcile
      ? {
          degraded: basePolicy?.degraded === true || plannerReconcile.degraded,
          lastError: basePolicy?.lastError ?? null,
          ...(basePolicy?.planner ? { planner: basePolicy.planner } : {}),
          planner: {
            last: basePolicy?.planner?.last ?? null,
            ...(basePolicy?.planner?.queue ? { queue: basePolicy.planner.queue } : {}),
            ...(plannerReconcile ? { reconcile: plannerReconcile } : {}),
          },
        }
      : basePolicy;
    return {
      ...snapshot,
      mode: this.mode,
      model: { ...fallback.model, ...(snapshot.model ?? {}) },
      intervention: {
        ...(fallback.intervention ?? interventionStatusView(this.effectiveIntervention, this.config.context.deadlineMs)),
        ...(snapshot.intervention ?? {}),
      },
      counts: { ...fallback.counts, ...(snapshot.counts ?? {}) },
      details: { ...fallback.details, ...(snapshot.details ?? {}) },
      ...(policy ? { policy } : {}),
      warnings,
      state: this.state,
      degraded: this.currentDegraded(),
      pid: process.pid,
      startedAt: this.startedAt,
      uptimeMs: Math.max(0, this.now() - this.startedAt),
    };
  }

  private diagnosticRequest(req: IncomingMessage): boolean {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') return false;
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (!pathname.startsWith(`${SIDECAR_API_PREFIX}/`)) return true;
    const relative = pathname.slice(SIDECAR_API_PREFIX.length).replace(/^\/+/, '');
    if (['health', 'version', 'status', 'inference', 'models', 'traces'].includes(relative)) return true;
    if (relative.startsWith('traces/')) return true;
    if (/^models\/[^/]+(?:\/(?:status|get))?$/.test(relative)) return true;
    return /^installs\/[^/]+$/.test(relative);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const diagnostic = this.diagnosticRequest(req);
    if (!diagnostic) this.activeImmersiveRequests += 1;
    const requestController = new AbortController();
    this.requestControllers.add(requestController);
    const onAborted = () => {
      if (!res.writableEnded) {
        try { requestController.abort('request_aborted'); } catch { /* ignore */ }
      }
    };
    const onResClose = () => {
      if (!res.writableEnded) {
        try { requestController.abort('request_aborted'); } catch { /* ignore */ }
      }
    };
    req.on('aborted', onAborted);
    res.on('close', onResClose);
    try {
      await this.handleRequest(req, res, requestController.signal);
    } finally {
      req.removeListener('aborted', onAborted);
      res.removeListener('close', onResClose);
      this.requestControllers.delete(requestController);
      if (!diagnostic) {
        this.activeImmersiveRequests = Math.max(0, this.activeImmersiveRequests - 1);
        if (this.immersiveIdle()) {
          for (const resolve of [...this.immersiveIdleWaiters]) resolve();
        }
      }
    }
  }

  private sendPlannerError(
    res: ServerResponse,
    requestId: string,
    status: number,
    code: string,
    retryable = false,
    sourceClass: string | null = null,
  ): void {
    if (res.writableEnded || res.destroyed) return;
    let effectiveSource = typeof sourceClass === 'string' && ['local', 'api', 'host'].includes(sourceClass)
      ? sourceClass : null;
    if (effectiveSource === null) {
      try {
        const meta = this.inference?.getReconcilePlannerMeta?.();
        if (meta && ['local', 'api', 'host'].includes(meta.source)) effectiveSource = meta.source;
      } catch { /* ignore */ }
    }
    const body = {
      ok: false,
      requestId,
      apiVersion: this.apiVersion,
      error: {
        code,
        retryable,
        ...(effectiveSource ? { sourceClass: effectiveSource } : {}),
      },
      data: null,
      warnings: [],
      degraded: true,
    };
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    requestSignal?: AbortSignal,
  ): Promise<void> {
    const requestId = requestIdOf(req);
    res.setHeader('x-request-id', requestId);
    try {
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        this.sendError(res, 403, requestId, 'loopback_required', '仅允许本机回环调用');
        return;
      }
      const localPort = req.socket.localPort;
      if (!isLoopbackHostHeader(req.headers.host, localPort)) {
        this.sendError(res, 403, requestId, 'loopback_required', 'Host 头必须是本机回环地址');
        return;
      }
      if (!isLoopbackOrigin(req.headers.origin, localPort)) {
        this.sendError(res, 403, requestId, 'forbidden_origin', 'Origin 必须是本机回环地址');
        return;
      }

      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = req.method ?? 'GET';
      const isGet = method === 'GET' || method === 'HEAD';
      const isPost = method === 'POST';
      const isPut = method === 'PUT';

      if (pathname === `${SIDECAR_API_PREFIX}/health`) {
        if (!isGet) {
          this.sendError(res, 405, requestId, 'method_not_allowed', 'health 仅接受 GET');
          return;
        }
        this.send(res, 200, {
          ok: true,
          requestId,
          apiVersion: this.apiVersion,
          state: this.state,
          mode: this.mode,
          ready: this.state === 'ready' && this.mode === 'immersive' && !this.stopping,
          degraded: this.currentDegraded(),
          pid: process.pid,
          runtimeVersion: this.runtimeVersion,
          capabilityApiVersion: this.capabilityApiVersion,
          uptimeMs: Math.max(0, this.now() - this.startedAt),
          cloudId: this.identity.cloudId,
          profileId: this.identity.profileId,
        });
        return;
      }

      if (!pathname.startsWith(`${SIDECAR_API_PREFIX}/`) && pathname !== SIDECAR_API_PREFIX) {
        req.resume();
        this.sendError(res, 404, requestId, 'not_found', '未知路径');
        return;
      }

      const authorization = this.authorize(req);
      if (!authorization.ok) {
        req.resume();
        this.sendError(res, 401, requestId, authorization.code, '缺少或无效的 host token');
        return;
      }

      const relative = pathname.slice(SIDECAR_API_PREFIX.length).replace(/^\/+/, '');
      if (relative === 'version') {
        if (!isGet) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'version 仅接受 GET');
          return;
        }
        const model = await this.modelPayload();
        const modelCapabilities = this.inference?.capabilities() ?? {
          install: false,
          activate: false,
          catalog: false,
          engine: false,
        };
        this.send(res, 200, this.envelope(requestId, {
          runtimeVersion: this.runtimeVersion,
          apiVersion: this.apiVersion,
          capabilityApiVersion: this.capabilityApiVersion,
          minMcpVersion: this.minMcpVersion,
          maxMcpVersion: this.maxMcpVersion,
          state: this.state,
          mode: this.mode,
          degraded: this.currentDegraded(),
          pid: process.pid,
          startedAt: this.startedAt,
          model,
          capabilities: {
            ...sidecarB1VersionCapabilities(),
            ingest: this.mode === 'immersive' && Boolean(this.ingest),
            recall: this.mode === 'immersive' && Boolean(this.recall),
            context: this.mode === 'immersive' && Boolean(this.recall),
            feedback: this.mode === 'immersive' && Boolean(this.recall),
            traces: Boolean(this.recall),
            details: this.mode === 'immersive' && Boolean(this.recall),
            checkpoint: this.mode === 'immersive' && Boolean(this.objects),
            compact: this.mode === 'immersive' && Boolean(this.objects),
            self: this.mode === 'immersive' && Boolean(this.objects),
            intervention: {
              decision: this.mode === 'immersive' && Boolean(this.recall),
              outcome: this.mode === 'immersive' && Boolean(this.recall),
              shadow: Boolean(this.recall),
              reset: this.mode === 'immersive' && Boolean(this.intervention),
              // 0.4.0：mode 是 effective；旧 intervention.mode 只作为诊断。
              mode: this.effectiveIntervention.mode,
              // W3：host plan 只由 adapter 显式上报；这里仅声明 /context 契约。
              hostPlan: this.mode === 'immersive' && Boolean(this.recall),
              hostPlanScopes: ['session', 'turn'],
              hostPlanTtlMs: 60_000,
              configuredSource: this.effectiveIntervention.source,
              sourcePresent: this.effectiveIntervention.sourcePresent,
              planner: this.effectiveIntervention.planner,
              legacyModeIgnored: this.effectiveIntervention.legacyModeIgnored,
              legacyModeConflict: this.effectiveIntervention.legacyModeConflict,
              diagnosticShadow: this.effectiveIntervention.diagnosticShadow,
              deadline: this.config.context.deadlineMs,
              warnings: [...this.effectiveIntervention.warnings],
            },
            models: {
              install: this.mode === 'immersive' && modelCapabilities.install,
              activate: this.mode === 'immersive' && modelCapabilities.activate,
              catalog: modelCapabilities.catalog,
            },
            inference: {
              engine: this.mode === 'immersive' && modelCapabilities.engine,
              sources: model.sources ?? ['heuristic', 'host'],
            },
          },
          details: {
            stagingHours: this.config.detail.stagingHours,
            cacheDays: this.config.detail.cacheDays,
            quotaBytesPerDomain: this.config.detail.quotaBytesPerDomain,
            quotaBytesCloud: this.config.detail.quotaBytesCloud,
            retentionDays: { conversation: 30, tool_output: 7, document_slice: 90 },
          },
        }, [...this.effectiveIntervention.warnings], this.currentDegraded()));
        return;
      }

      if (relative === 'status') {
        if (!isGet) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'status 仅接受 GET');
          return;
        }
        const status = await this.statusPayload();
        this.send(res, 200, this.envelope(
          requestId,
          status,
          Array.isArray(status.warnings) ? status.warnings : [],
          status.degraded,
        ));
        return;
      }

      // 休眠不是“进程健康但继续工作”：除脱敏诊断只读面外，旧 URL/token
      // 也只能得到既有 mode_mismatch，不得触发 ingest/recall/object/model 工作。
      if (this.mode !== 'immersive' && !this.diagnosticRequest(req)) {
        req.resume();
        this.sendError(res, 409, requestId, 'mode_mismatch', 'Memory Runtime 已休眠：沉浸式能力未启用', undefined, false);
        return;
      }

      if (relative === 'planner/reconcile/meta') {
        if (!isGet) {
          req.resume();
          this.sendPlannerError(res, requestId, 405, 'method_not_allowed', false);
          return;
        }
        const inference = this.inference;
        if (!inference || typeof inference.getReconcilePlannerMeta !== 'function') {
          req.resume();
          this.sendPlannerError(res, requestId, 409, 'planner_unavailable', true);
          return;
        }
        let meta;
        try {
          meta = inference.getReconcilePlannerMeta();
        } catch {
          this.sendPlannerError(res, requestId, 409, 'planner_unavailable', true);
          return;
        }
        if (!meta || typeof meta !== 'object') {
          this.sendPlannerError(res, requestId, 409, 'planner_unavailable', true);
          return;
        }
        const data = {
          v: 1,
          gate: meta.gate,
          source: meta.source,
          sourcePresent: meta.sourcePresent === true,
          configFingerprint: meta.configFingerprint,
        };
        const envelope = this.envelope(requestId, data);
        if (utf8ByteLength(JSON.stringify(envelope)) > 1024) {
          this.sendPlannerError(res, requestId, 409, 'planner_response_too_large', false);
          return;
        }
        this.send(res, 200, envelope);
        return;
      }

      if (relative === 'planner/reconcile') {
        if (!isPost) {
          req.resume();
          this.sendPlannerError(res, requestId, 405, 'method_not_allowed', false);
          return;
        }
        const inference = this.inference;
        if (!inference || typeof inference.planReconcile !== 'function') {
          req.resume();
          this.sendPlannerError(res, requestId, 409, 'planner_unavailable', true);
          return;
        }
        if (this.state === 'stopping') {
          req.resume();
          this.sendPlannerError(res, requestId, 409, 'planner_unavailable', true);
          return;
        }
        let body: unknown;
        try {
          body = await readJsonBody(req, 12288);
        } catch (error) {
          if (error instanceof SidecarSettlementError) {
            const status = error.status === 413 ? 413 : 400;
            const code = error.status === 413 ? 'payload_too_large' : 'planner_input_invalid';
            this.sendPlannerError(res, requestId, status, code, false);
            return;
          }
          throw error;
        }
        if (!isObject(body)) {
          this.sendPlannerError(res, requestId, 400, 'planner_input_invalid', false);
          return;
        }
        const allowed = new Set(['v', 'requestId', 'deadlineAt', 'timeoutMs', 'expectedGateFingerprint', 'input']);
        for (const key of Object.keys(body)) {
          if (!allowed.has(key)) {
            this.sendPlannerError(res, requestId, 400, 'planner_input_invalid', false);
            return;
          }
        }
        const nowMs = this.now();
        if (body.v !== 1
          || typeof body.deadlineAt !== 'number' || !Number.isFinite(body.deadlineAt)
          || body.deadlineAt <= nowMs || body.deadlineAt > nowMs + 2000
          || typeof body.timeoutMs !== 'number' || !Number.isFinite(body.timeoutMs)
          || body.timeoutMs < 1 || body.timeoutMs > 2000
          || typeof body.expectedGateFingerprint !== 'string'
          || !/^[0-9a-f]{64}$/.test(body.expectedGateFingerprint)) {
          this.sendPlannerError(res, requestId, 400, 'validation_error', false);
          return;
        }
        if (body.requestId !== undefined
          && (typeof body.requestId !== 'string' || !REQUEST_ID_RE.test(body.requestId))) {
          this.sendPlannerError(res, requestId, 400, 'validation_error', false);
          return;
        }
        let input;
        try {
          input = normalizeReconcilePlanInput(body.input, { maxInputSides: 16 });
        } catch {
          this.sendPlannerError(res, requestId, 400, 'planner_input_invalid', false);
          return;
        }
        const liveMeta = inference.getReconcilePlannerMeta?.();
        if (!liveMeta || liveMeta.gate !== 'model'
          || liveMeta.configFingerprint !== body.expectedGateFingerprint) {
          this.sendPlannerError(res, requestId, 409, 'planner_gate_changed', false);
          return;
        }
        const deadlineAt = body.deadlineAt;
        const routeAbort = new AbortController();
        const onOuterAbort = () => { try { routeAbort.abort('cancelled'); } catch { /* ignore */ } };
        if (requestSignal?.aborted) onOuterAbort();
        else requestSignal?.addEventListener('abort', onOuterAbort, { once: true });
        let planPromise: Promise<Awaited<ReturnType<NonNullable<typeof inference.planReconcile>>>>;
        try {
          planPromise = Promise.resolve(inference.planReconcile(input, {
            deadlineAt,
            timeoutMs: Math.min(body.timeoutMs, Math.max(1, deadlineAt - nowMs)),
            signal: routeAbort.signal,
            expectedGateFingerprint: body.expectedGateFingerprint,
          }));
        } catch {
          planPromise = Promise.resolve({ ok: false as const, code: 'planner_unavailable', retryable: true });
        }
        this.pendingPlannerPromises.add(planPromise);
        const releasePlanner = () => {
          if (this.pendingPlannerPromises.delete(planPromise) && this.immersiveIdle()) {
            for (const resolve of [...this.immersiveIdleWaiters]) resolve();
          }
          if (requestSignal) {
            try { requestSignal.removeEventListener('abort', onOuterAbort); } catch { /* ignore */ }
          }
        };
        planPromise.then(releasePlanner, releasePlanner);
        let waitTimer: ReturnType<typeof setTimeout> | null = null;
        const timedOutResult = new Promise<{ __timeout: true }>((resolve) => {
          waitTimer = setTimeout(() => resolve({ __timeout: true }), Math.max(1, deadlineAt - this.now()));
          waitTimer.unref?.();
        });
        let result: Awaited<ReturnType<NonNullable<typeof inference.planReconcile>>> | { __timeout: true };
        try {
          result = await Promise.race([
            planPromise.catch(() => ({ ok: false as const, code: 'planner_unavailable', retryable: true })),
            timedOutResult,
          ]);
        } finally {
          if (waitTimer) clearTimeout(waitTimer);
        }
        if (requestSignal?.aborted || res.writableEnded || res.destroyed) {
          if (!res.writableEnded && !res.destroyed) {
            this.sendPlannerError(res, requestId, 409, 'cancelled', false);
          }
          return;
        }
        if ('__timeout' in result) {
          try { routeAbort.abort('deadline'); } catch { /* ignore */ }
          this.sendPlannerError(res, requestId, 409, 'planner_timeout', true);
          return;
        }
        if (!result.ok) {
          const code = result.code;
          const status = code === 'planner_input_invalid' || code === 'validation_error'
            ? 400
            : code === 'payload_too_large'
              ? 413
              : code === 'barrier_corrupt' || code === 'planner_paused'
                ? 503
                : code === 'cancelled' || code === 'planner_gate_changed'
                  ? 409
                  : 409;
          this.sendPlannerError(res, requestId, status, code, result.retryable === true,
            typeof result.sourceClass === 'string' ? result.sourceClass : null);
          return;
        }
        const envelope = this.envelope(requestId, {
          plan: result.plan,
          meta: { sourceClass: result.meta.sourceClass, latencyMs: result.meta.latencyMs },
        });
        if (utf8ByteLength(JSON.stringify(envelope)) > 4096) {
          this.sendPlannerError(res, requestId, 409, 'planner_response_too_large', false);
          return;
        }
        this.send(res, 200, envelope);
        return;
      }

      if (relative === 'inference') {
        if (!isGet) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'inference 仅接受 GET');
          return;
        }
        if (!this.inference) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'inference 尚未启用');
          return;
        }
        const settings = await this.inference.settings();
        this.send(
          res,
          200,
          this.envelope(
            requestId,
            settings,
            settings.warnings,
            settings.active.engine.state === 'crashed' || settings.active.engine.state === 'circuit_open',
          ),
        );
        return;
      }

      if (relative === 'inference/settings') {
        if (!isPost) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'inference settings 仅接受 POST');
          return;
        }
        if (!this.inference) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'inference 尚未启用');
          return;
        }
        if (this.state === 'stopping') {
          req.resume();
          this.sendError(res, 503, requestId, 'stopping', 'sidecar 正在停止', undefined, true);
          return;
        }
        const body = await readJsonBody(req);
        const settings = await this.inference.updateSettings(body as { source: 'heuristic' | 'host' | 'api' | 'auto' });
        this.send(res, 200, this.envelope(requestId, settings, settings.warnings, false));
        return;
      }

      if (relative === 'models') {
        if (!isGet) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'models 仅接受 GET');
          return;
        }
        if (!this.inference) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'inference 尚未启用');
          return;
        }
        const catalog = await this.inference.listModels();
        this.send(res, 200, this.envelope(
          requestId,
          catalog,
          catalog.warnings,
          catalog.active.engine.state === 'crashed' || catalog.active.engine.state === 'circuit_open',
        ));
        return;
      }

      if (relative.startsWith('models/')) {
        if (!this.inference) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'inference 尚未启用');
          return;
        }
        const parts = relative.split('/');
        if (parts.length < 2 || parts.length > 3) {
          req.resume();
          this.sendError(res, 404, requestId, 'not_found', '未知模型路径');
          return;
        }
        let packId: string;
        try {
          packId = decodeURIComponent(parts[1] ?? '');
        } catch {
          req.resume();
          this.sendError(res, 400, requestId, 'invalid_request', '模型包 id 非法');
          return;
        }
        if (packId.length === 0 || packId.includes('/')) {
          req.resume();
          this.sendError(res, 404, requestId, 'not_found', '未知模型包');
          return;
        }
        const action = parts[2] ?? 'status';
        if (action !== 'status' && this.state === 'stopping') {
          req.resume();
          this.sendError(res, 503, requestId, 'stopping', 'sidecar 正在停止', undefined, true);
          return;
        }
        if (action === 'status' || action === 'get') {
          if (!isGet) {
            req.resume();
            this.sendError(res, 405, requestId, 'method_not_allowed', '模型状态仅接受 GET');
            return;
          }
          const view = await this.inference.getModelStatus(packId);
          if (!view) {
            this.sendError(res, 404, requestId, 'unknown_pack', '未知模型包');
            return;
          }
          this.send(res, 200, this.envelope(requestId, view, view.warnings, false));
          return;
        }
        if (!isPost) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', '模型操作仅接受 POST');
          return;
        }
        req.resume();
        if (action === 'install') {
          const force = url.searchParams.get('force') === 'true' || url.searchParams.get('force') === '1';
          const job = await this.inference.install(packId, { force });
          this.send(res, 202, this.envelope(requestId, job, job.warnings, false));
          return;
        }
        if (action === 'activate') {
          const result = await this.inference.activate(packId);
          this.send(res, 200, this.envelope(requestId, result, result.warnings, !result.activated));
          return;
        }
        if (action === 'deactivate') {
          const result = await this.inference.deactivate(packId);
          this.send(res, 200, this.envelope(requestId, result, result.warnings, false));
          return;
        }
        if (action === 'start') {
          const result = await this.inference.startEngine(packId);
          this.send(res, 200, this.envelope(requestId, result, result.warnings, false));
          return;
        }
        if (action === 'stop') {
          const result = await this.inference.stopEngine(packId);
          this.send(res, 200, this.envelope(requestId, result, result.warnings, false));
          return;
        }
        if (action === 'remove') {
          const result = await this.inference.removeModel(packId);
          this.send(res, 200, this.envelope(requestId, result, result.warnings, false));
          return;
        }
        this.sendError(res, 404, requestId, 'not_found', '未知模型操作');
        return;
      }

      if (relative.startsWith('installs/')) {
        if (!this.inference) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'inference 尚未启用');
          return;
        }
        const parts = relative.split('/');
        if (parts.length < 2 || parts.length > 3) {
          req.resume();
          this.sendError(res, 404, requestId, 'not_found', '未知安装任务路径');
          return;
        }
        let jobId: string;
        try {
          jobId = decodeURIComponent(parts[1] ?? '');
        } catch {
          req.resume();
          this.sendError(res, 400, requestId, 'invalid_request', '安装任务 id 非法');
          return;
        }
        if (jobId.length === 0 || jobId.includes('/')) {
          req.resume();
          this.sendError(res, 404, requestId, 'install_not_found', '安装任务不存在');
          return;
        }
        if (parts.length === 2) {
          if (!isGet) {
            req.resume();
            this.sendError(res, 405, requestId, 'method_not_allowed', '安装任务仅接受 GET');
            return;
          }
          const job = await this.inference.getInstall(jobId);
          if (!job) {
            this.sendError(res, 404, requestId, 'install_not_found', '安装任务不存在或已被替换');
            return;
          }
          this.send(res, 200, this.envelope(requestId, job, job.warnings, false));
          return;
        }
        if (parts[2] !== 'cancel') {
          req.resume();
          this.sendError(res, 404, requestId, 'not_found', '未知安装任务操作');
          return;
        }
        if (!isPost) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', '取消安装仅接受 POST');
          return;
        }
        req.resume();
        const job = await this.inference.cancelInstall(jobId);
        this.send(res, 200, this.envelope(requestId, job, job.warnings, false));
        return;
      }

      if (relative === 'intervention/reset') {
        if (!isPost) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'intervention/reset 仅接受 POST');
          return;
        }
        if (!this.intervention) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'intervention 尚未启用');
          return;
        }
        if (this.state === 'stopping') {
          req.resume();
          this.sendError(res, 503, requestId, 'stopping', 'sidecar 正在停止', undefined, true);
          return;
        }
        req.resume();
        const result = await this.intervention.resetInterventionPolicy();
        this.send(res, 200, this.envelope(requestId, result, [], false));
        return;
      }

      if (relative === 'ingest') {
        if (!isPost) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'ingest 仅接受 POST');
          return;
        }
        if (this.state === 'stopping') {
          req.resume();
          this.sendError(res, 503, requestId, 'stopping', 'sidecar 正在停止', undefined, true);
          return;
        }
        if (!this.ingest) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'ingest 尚未启用');
          return;
        }
        const body = await readJsonBody(req);
        const header = req.headers['idempotency-key'];
        const idempotencyKey = typeof header === 'string'
          ? header
          : Array.isArray(header) ? header[0] ?? null : null;
        const result = await this.ingest.handleIngest(body, {
          idempotencyKey,
          ...(requestSignal ? { signal: requestSignal } : {}),
        });
        this.send(res, result.status, this.envelope(requestId, result.data, result.warnings, result.degraded));
        return;
      }

      if (relative.startsWith('extractions/')) {
        const id = relative.slice('extractions/'.length);
        if (id.length === 0 || id.includes('/')) {
          req.resume();
          this.sendError(res, 404, requestId, 'not_found', '未知抽取任务');
          return;
        }
        if (!this.ingest) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'extractions 尚未启用');
          return;
        }
        if (isGet) {
          const extraction = await this.ingest.getExtraction(id);
          if (!extraction) {
            this.sendError(res, 404, requestId, 'not_found', '抽取任务不存在或已过期');
            return;
          }
          this.send(res, 200, this.envelope(requestId, extraction, extraction.warnings, extraction.degraded));
          return;
        }
        if (!isPost) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'extractions 仅接受 GET/POST');
          return;
        }
        if (this.state === 'stopping') {
          req.resume();
          this.sendError(res, 503, requestId, 'stopping', 'sidecar 正在停止', undefined, true);
          return;
        }
        const body = await readJsonBody(req);
        const candidates = isObject(body) ? body.candidates : undefined;
        if (!Array.isArray(candidates)) {
          this.sendError(res, 400, requestId, 'invalid_request', 'candidates 必须是数组');
          return;
        }
        const result = await this.ingest.completeExtraction(id, candidates);
        this.send(
          res,
          result.queued ? 202 : 200,
          this.envelope(requestId, result, result.warnings, result.degraded),
        );
        return;
      }

      if (relative.startsWith('batches/')) {
        if (!isGet) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'batches 仅接受 GET');
          return;
        }
        if (!this.ingest?.getBatch) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'batches 尚未启用');
          return;
        }
        let batchId: string;
        try {
          batchId = decodeURIComponent(relative.slice('batches/'.length));
        } catch {
          req.resume();
          this.sendError(res, 400, requestId, 'invalid_request', 'batchId 非法');
          return;
        }
        if (batchId.length === 0 || batchId.includes('/')) {
          req.resume();
          this.sendError(res, 400, requestId, 'invalid_request', 'batchId 非法');
          return;
        }
        const sinceRaw = url.searchParams.get('since');
        const since = sinceRaw !== null && /^\d+$/u.test(sinceRaw) ? Number(sinceRaw) : null;
        const collect = (name: string): string[] => url.searchParams.getAll(name)
          .flatMap((value) => value.split(','))
          .map((value) => value.trim())
          .filter((value) => value.length > 0);
        const requestIds = [...new Set([...collect('requestIds'), ...collect('requestId'), ...collect('requestH'), ...collect('requestFb')])];
        const clientItemIds = [...new Set(collect('clientItemIds'))];
        const result = await this.ingest.getBatch(batchId, { since, requestIds, clientItemIds });
        if (result.status === 404) {
          this.sendError(
            res,
            404,
            requestId,
            'not_found',
            '抽取批次不存在（joint non-receipt proof）',
            result.data,
          );
          return;
        }
        this.send(res, 200, this.envelope(requestId, result.data, result.warnings, result.degraded));
        return;
      }

      if (relative === 'receipts/query') {
        if (!isPost) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'receipts/query 仅接受 POST');
          return;
        }
        if (!this.ingest?.proxyReceiptsQuery) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'receipts/query 尚未启用');
          return;
        }
        const body = await readJsonBody(req);
        const result = await this.ingest.proxyReceiptsQuery(body);
        this.send(res, result.status, this.envelope(requestId, result.data, result.warnings, result.degraded));
        return;
      }

      if (relative === 'receipts/pin') {
        if (!isPost) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'receipts/pin 仅接受 POST');
          return;
        }
        if (!this.ingest?.proxyReceiptsPin) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'receipts/pin 尚未启用');
          return;
        }
        const body = await readJsonBody(req);
        const result = await this.ingest.proxyReceiptsPin(body);
        this.send(res, result.status, this.envelope(requestId, result.data, result.warnings, result.degraded));
        return;
      }

      if (relative === 'deletions/query') {
        if (!isPost) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'deletions/query 仅接受 POST');
          return;
        }
        if (!this.ingest?.proxyDeletionsQuery) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'deletions/query 尚未启用');
          return;
        }
        const body = await readJsonBody(req);
        const result = await this.ingest.proxyDeletionsQuery(body);
        this.send(res, result.status, this.envelope(requestId, result.data, result.warnings, result.degraded));
        return;
      }

      if (relative === 'compact') {
        if (!isPost) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'compact 仅接受 POST');
          return;
        }
        if (!this.objects) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'compact 尚未启用');
          return;
        }
        if (this.state === 'stopping') {
          req.resume();
          this.sendError(res, 503, requestId, 'stopping', 'sidecar 正在停止', undefined, true);
          return;
        }
        const body = await readJsonBody(req);
        const result = await this.objects.handleCompact(body, {
          ...(requestSignal ? { signal: requestSignal } : {}),
        });
        this.send(res, result.status, this.envelope(requestId, result.data, result.warnings, result.degraded));
        return;
      }

      if (relative.startsWith('compacts/')) {
        if (!isGet) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'compacts 仅接受 GET');
          return;
        }
        if (!this.objects) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'compacts 尚未启用');
          return;
        }
        const id = relative.slice('compacts/'.length);
        if (id.length === 0 || id.includes('/')) {
          req.resume();
          this.sendError(res, 404, requestId, 'not_found', 'compact 不存在');
          return;
        }
        const result = await this.objects.getCompact(id);
        this.send(res, result.status, this.envelope(requestId, result.data, result.warnings, result.degraded));
        return;
      }

      if (relative.startsWith('checkpoints/')) {
        if (!this.objects) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'checkpoints 尚未启用');
          return;
        }
        const threadId = relative.slice('checkpoints/'.length);
        if (threadId.length === 0 || threadId.includes('/')) {
          req.resume();
          this.sendError(res, 404, requestId, 'not_found', 'checkpoint 不存在');
          return;
        }
        const agentId = url.searchParams.get('agentId') ?? url.searchParams.get('agent');
        const sync = url.searchParams.get('sync');
        const domain = url.searchParams.get('domain');
        if (isGet) {
          const result = await this.objects.getCheckpoint(threadId, { agentId, sync, domain });
          this.send(res, result.status, this.envelope(requestId, result.data, result.warnings, result.degraded));
          return;
        }
        if (method === 'DELETE') {
          if (this.state === 'stopping') {
            req.resume();
            this.sendError(res, 503, requestId, 'stopping', 'sidecar 正在停止', undefined, true);
            return;
          }
          const result = await this.objects.deleteCheckpoint(threadId, { agentId, sync, domain });
          this.send(res, result.status, this.envelope(requestId, result.data, result.warnings, result.degraded));
          return;
        }
        if (!isPut) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'checkpoints 仅接受 GET/PUT/DELETE');
          return;
        }
        if (this.state === 'stopping') {
          req.resume();
          this.sendError(res, 503, requestId, 'stopping', 'sidecar 正在停止', undefined, true);
          return;
        }
        const body = await readJsonBody(req);
        if (agentId && isObject(body) && typeof body.agentId === 'string' && body.agentId !== agentId) {
          this.sendError(res, 403, requestId, 'forbidden_scope', 'Agent 不能写入其他 Agent 的 checkpoint');
          return;
        }
        const result = await this.objects.putCheckpoint(threadId, body);
        this.send(res, result.status, this.envelope(requestId, result.data, result.warnings, result.degraded));
        return;
      }

      if (relative.startsWith('self/')) {
        if (!this.objects) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'self 尚未启用');
          return;
        }
        const agentId = relative.slice('self/'.length);
        if (agentId.length === 0 || agentId.includes('/')) {
          req.resume();
          this.sendError(res, 404, requestId, 'not_found', 'SelfRecord 不存在');
          return;
        }
        if (url.searchParams.has('sync')) {
          req.resume();
          this.sendError(res, 400, requestId, 'legacy_sync_unsupported', '不再支持 sync / checkpoint.sync / self.sync');
          return;
        }
        if (isGet) {
          const result = await this.objects.getSelf(agentId);
          this.send(res, result.status, this.envelope(requestId, result.data, result.warnings, result.degraded));
          return;
        }
        if (!isPut) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'self 仅接受 GET/PUT');
          return;
        }
        if (this.state === 'stopping') {
          req.resume();
          this.sendError(res, 503, requestId, 'stopping', 'sidecar 正在停止', undefined, true);
          return;
        }
        const body = await readJsonBody(req);
        const result = await this.objects.putSelf(agentId, body);
        this.send(res, result.status, this.envelope(requestId, result.data, result.warnings, result.degraded));
        return;
      }

      if (relative === 'namespaces') {
        if (!isGet) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'namespaces 仅接受 GET');
          return;
        }
        if (!this.namespaces) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'namespaces 尚未启用');
          return;
        }
        const agentId = url.searchParams.get('agentId');
        const view = await this.namespaces.getNamespaces(agentId && agentId.length > 0 ? agentId : null);
        this.send(res, 200, this.envelope(requestId, view, view.warnings, view.degraded));
        return;
      }

      if (relative === 'recall') {
        if (!isPost) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'recall 仅接受 POST');
          return;
        }
        if (!this.recall) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'recall 尚未启用');
          return;
        }
        if (this.state === 'stopping') {
          req.resume();
          this.sendError(res, 503, requestId, 'stopping', 'sidecar 正在停止', undefined, true);
          return;
        }
        const body = await readJsonBody(req);
        const result = await this.recall.handleRecall(body, {
          ...(requestSignal ? { signal: requestSignal } : {}),
        });
        this.send(res, result.status, this.envelope(requestId, result.data, result.warnings, result.degraded));
        return;
      }

      if (relative === 'context') {
        if (!isPost) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'context 仅接受 POST');
          return;
        }
        if (!this.recall) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'context 尚未启用');
          return;
        }
        if (this.state === 'stopping') {
          req.resume();
          this.sendError(res, 503, requestId, 'stopping', 'sidecar 正在停止', undefined, true);
          return;
        }
        const body = await readJsonBody(req);
        // W3：host identity 只接受显式 header。body 里的 hostApp/hostInstanceId
        // 一律丢弃，防止普通请求体伪造来源。
        const hostAppHeader = req.headers['x-mebular-host-app'];
        const hostInstanceHeader = req.headers['x-mebular-host-instance'];
        const hostApp = typeof hostAppHeader === 'string' ? hostAppHeader.trim() : '';
        const hostInstanceId = typeof hostInstanceHeader === 'string'
          ? hostInstanceHeader.trim()
          : '';
        const contextBody = isObject(body) ? { ...body } : body;
        if (isObject(contextBody)) {
          delete contextBody.hostApp;
          delete contextBody.hostInstanceId;
          if (hostApp.length > 0) contextBody.hostApp = hostApp;
          if (hostInstanceId.length > 0) contextBody.hostInstanceId = hostInstanceId;
        }
        // W4：host token 只作为 outcome binding 的 HMAC key；不进入响应正文。
        const result = await this.recall.handleContext(contextBody, this.hostToken, {
          ...(requestSignal ? { signal: requestSignal } : {}),
        });
        this.send(res, result.status, this.envelope(requestId, result.data, result.warnings, result.degraded));
        return;
      }

      if (relative.startsWith('recall/')) {
        const parts = relative.split('/');
        if (parts.length !== 3
          || (parts[2] !== 'feedback' && parts[2] !== 'expand' && parts[2] !== 'outcome')) {
          req.resume();
          this.sendError(res, 404, requestId, 'not_found', '未知召回路径');
          return;
        }
        if (!isPost) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'feedback/expand/outcome 仅接受 POST');
          return;
        }
        if (!this.recall) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'recall 扩展尚未启用');
          return;
        }
        if (this.state === 'stopping') {
          req.resume();
          this.sendError(res, 503, requestId, 'stopping', 'sidecar 正在停止', undefined, true);
          return;
        }
        const traceId = parts[1] ?? '';
        if (traceId.length === 0) {
          req.resume();
          this.sendError(res, 404, requestId, 'not_found', 'trace 不存在');
          return;
        }
        const body = await readJsonBody(req);
        if (parts[2] === 'expand') {
          const result = await this.recall.expandRecall(traceId, body);
          this.send(res, 200, this.envelope(requestId, result.data, result.warnings, result.degraded));
          return;
        }
        if (parts[2] === 'outcome') {
          // W4：host 通道用 host token 验 bindingToken。console 只允许持有独立
          // admin secret 的 MCP admin 代理；客户端 header 本身不是凭据，宿主
          // 仅凭 host token 不能自报 console。`heuristic` 永不从 HTTP 放行。
          const adminHeader = req.headers['x-mebular-admin-token'];
          const adminVerified = typeof adminHeader === 'string'
            && this.adminToken !== null
            && safeTokenEqual(adminHeader.trim(), this.adminToken);
          const result = await this.recall.submitOutcome(traceId, body, {
            hostToken: this.hostToken,
            console: adminVerified,
          });
          this.send(res, 200, this.envelope(requestId, result, result.warnings, result.degraded));
          return;
        }
        const result = await this.recall.submitFeedback(traceId, body);
        this.send(res, 200, this.envelope(requestId, result, result.warnings, result.degraded));
        return;
      }

      if (relative.startsWith('details/')) {
        if (!isGet) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'details 仅接受 GET');
          return;
        }
        if (!this.recall) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'details 尚未启用');
          return;
        }
        const id = relative.slice('details/'.length);
        if (id.length === 0 || id.includes('/')) {
          req.resume();
          this.sendError(res, 404, requestId, 'not_found', '详情不存在');
          return;
        }
        const result = await this.recall.getDetail(id);
        this.send(res, 200, this.envelope(requestId, result.data, result.warnings, result.degraded));
        return;
      }

      if (relative === 'traces') {
        if (!isGet) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'traces 仅接受 GET');
          return;
        }
        if (!this.recall) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'traces 尚未启用');
          return;
        }
        const result = await this.recall.getTraces({
          limit: url.searchParams.get('limit'),
          agentId: url.searchParams.get('agentId'),
          threadId: url.searchParams.get('threadId'),
        });
        this.send(res, 200, this.envelope(requestId, result, result.warnings, result.degraded));
        return;
      }

      if (relative.startsWith('traces/')) {
        if (!isGet) {
          req.resume();
          this.sendError(res, 405, requestId, 'method_not_allowed', 'traces 仅接受 GET');
          return;
        }
        if (!this.recall) {
          req.resume();
          this.sendError(res, 501, requestId, 'not_implemented', 'traces 尚未启用');
          return;
        }
        const id = relative.slice('traces/'.length);
        if (id.length === 0 || id.includes('/')) {
          req.resume();
          this.sendError(res, 404, requestId, 'not_found', 'trace 不存在');
          return;
        }
        const trace = await this.recall.getTrace(id);
        if (!trace) {
          this.sendError(res, 404, requestId, 'not_found', 'trace 不存在或已过期');
          return;
        }
        this.send(res, 200, this.envelope(requestId, trace));
        return;
      }

      const head = relative.split('/')[0] ?? '';
      if (UNIMPLEMENTED_ROUTES.has(head)) {
        req.resume();
        this.sendError(
          res,
          501,
          requestId,
          'not_implemented',
          '该端点属于 W4 记忆业务，W3a sidecar 骨架未实现',
          { endpoint: head, plannedIn: 'W4' },
        );
        return;
      }

      req.resume();
      this.sendError(res, 404, requestId, 'not_found', '未知路径');
    } catch (error) {
      if (error instanceof SidecarSettlementError) {
        if (!res.headersSent) {
          this.sendError(
            res,
            error.status,
            requestId,
            error.code,
            error.message,
            error.details,
            error.retryable,
          );
        } else if (!res.writableEnded) {
          res.destroy();
        }
        return;
      }
      if (error instanceof InferenceError) {
        if (!res.headersSent) {
          this.sendError(
            res,
            error.status,
            requestId,
            error.code,
            error.message,
            error.options.details,
            error.retryable,
          );
        } else if (!res.writableEnded) {
          res.destroy();
        }
        return;
      }
      if (!res.headersSent) {
        this.sendError(res, 500, requestId, 'internal', 'sidecar 内部错误');
      } else if (!res.writableEnded) {
        res.destroy();
      }
    }
  }
}

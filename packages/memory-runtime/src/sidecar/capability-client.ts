// MCP Memory Capability API 客户端（`/internal/memory/v1`）。
//
// 只允许 Memory Runtime sidecar 使用；所有持久记忆读写都从这里进入 MCP，
// 不 import @mebular/core、GraphStore、EventLog、MemoryService 或 MCP 内部模块。
//
// 职责：
// - Bearer capability token（env/文件由调用方提供，收到 401 时重读一次）；
// - 请求超时与有限重试（网络/429/5xx）；
// - 统一信封解析与错误映射（保留稳定 code/retryable/details）；
// - 覆盖 version/status/namespaces/query/search/history/profile/skills/graph/
//   write/update/delete/archive/internal-object/detail/sync。

import { createHash, randomUUID } from 'node:crypto';
import { normalizeCapabilityBaseUrl } from './config.js';
import { readCapabilityToken } from './token.js';
import {
  PROVENANCE_ATTESTATION_HEADER,
  PROVENANCE_ATTESTATION_KEY_SLOT_CURRENT,
  PROVENANCE_INTERNAL_HEADER,
  PROVENANCE_INTERNAL_HEADER_VALUE,
  createAttestationNonce,
  readProvenanceAttestationSecretFile,
  resolveProvenanceAttestationSecretPath,
  signProvenanceAttestation,
} from './provenance-attestation.js';

export const CAPABILITY_API_PREFIX = '/internal/memory/v1';
export const CAPABILITY_CLIENT_VERSION = 1;

/** Q6 legacy outbox replay 内部头（仅 loopback 已认证 sidecar 通道采信）。 */
export const OUTBOX_REPLAY_HEADER = 'x-mebular-outbox-replay';
export const OUTBOX_ORIGIN_CREATED_AT_HEADER = 'x-mebular-origin-created-at';
export const OUTBOX_ORIGIN_EXPLICIT_HEADER = 'x-mebular-origin-explicit';

export interface CapabilityOutboxHeaderOptions {
  originCreatedAt?: number;
  originExplicit?: boolean;
}

export type CapabilityQueryValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | Record<string, unknown>
  | unknown[];
export type CapabilityQuery = Record<string, CapabilityQueryValue>;

export interface CapabilityEnvelope<T> {
  ok: true;
  requestId: string;
  capabilityVersion: number;
  data: T;
  warnings: string[];
  degraded: boolean;
  status: number;
}

export interface CapabilityVersionInfo {
  capabilityApiVersion: number;
  schemaVersion: number;
  mcpVersion: string;
  coreVersion?: string;
  features?: Record<string, unknown>;
  limits?: Record<string, number>;
  domains?: Record<string, unknown>;
}

export interface CapabilityIdentity {
  cloudId?: string | null;
  cloudTrustId?: string | null;
  userId?: string | null;
  profileId?: string | null;
  deviceId?: string | null;
  hostId?: string | null;
}

export interface CapabilityStatusInfo {
  initialized?: boolean;
  identity?: CapabilityIdentity;
  counts?: Record<string, number>;
  domains?: unknown[];
  sync?: Record<string, unknown>;
  limits?: Record<string, number>;
  detailQuota?: Record<string, number>;
  detailRetentionDays?: Record<string, number>;
  [key: string]: unknown;
}

export interface CapabilityDetailWriteItem {
  clientItemId: string;
  domain: string;
  detailKind: string;
  threadId?: string;
  recordIds: string[];
  role?: string;
  text: string;
  mime?: string;
  messageId?: string;
  chunkIndex?: number;
  turn?: number;
  contentHash?: string;
  redaction?: { applied: boolean; rules: string[] };
  retentionClass?: 'conversation' | 'tool_output' | 'document_slice' | 'pinned';
  expiresAt?: number;
  provenance?: Record<string, unknown>;
}

export interface CapabilityDetailWriteResult {
  clientItemId?: string;
  status: 'created' | 'duplicate' | 'failed' | string;
  id?: string;
  domain?: string;
  detailKind?: string;
  contentHash?: string;
  code?: string;
  retryable?: boolean;
  message?: string;
}

export interface CapabilityDetailWriteResponse {
  results: CapabilityDetailWriteResult[];
  created: number;
  duplicates: number;
  failed: number;
  partial: boolean;
}

export interface CapabilityDetailRecord {
  id: string;
  type?: string;
  kind?: string;
  detailKind?: string;
  domain: string;
  ownerType?: string;
  ownerId?: string;
  role?: string;
  text?: string;
  truncated?: boolean;
  redacted?: boolean;
  contentHash?: string;
  recordIds?: string[];
  threadId?: string;
  messageId?: string;
  chunkIndex?: number;
  turn?: number;
  retentionClass?: string;
  expiresAt?: number;
  deletedAt?: number;
  availability?: string[];
  provenance?: Record<string, unknown>;
}

export interface CapabilityDetailListResponse {
  details: CapabilityDetailRecord[];
  total?: number;
  offset?: number;
  limit?: number;
  hasMore?: boolean;
}

export interface CapabilityClientErrorOptions {
  status?: number;
  retryable?: boolean;
  details?: unknown;
  requestId?: string;
}

export class CapabilityClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: unknown;
  readonly requestId?: string;

  constructor(code: string, message: string, options: CapabilityClientErrorOptions = {}) {
    super(message);
    this.name = 'CapabilityClientError';
    this.code = code;
    this.status = options.status ?? 0;
    this.retryable = options.retryable === true;
    this.details = options.details;
    this.requestId = options.requestId;
  }
}

export interface CapabilityClientOptions {
  /** 例如 http://127.0.0.1:7331/internal/memory/v1；只允许 loopback。 */
  baseUrl: string;
  /** 初始 Bearer token；也可只提供 readToken。 */
  token?: string | null;
  /** 401 时重读 token（token 轮换）。返回 null 表示不可用。 */
  readToken?: () => string | null | Promise<string | null>;
  timeoutMs?: number;
  /** 可重试失败后的额外重试次数；默认 2。 */
  retries?: number;
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** 明确 mode/capability 撤销观察；不得用来新增控制协议。 */
  onCapabilityRevoked?: (error: CapabilityClientError) => void;
  /** 生命周期门闩：draining/dormant 时拒绝新的写请求，并观察晚到的成功。 */
  lifecycle?: CapabilityLifecycleHooks;
  /** Hidden test/embedding dependency injection (never config/env/UI). */
  dependencies?: { b1ReleaseGate?: boolean; releaseGate?: boolean; runtimeUnicodeSupported?: boolean; runtimeUnicodeVersion?: string };
  b1ReleaseGate?: boolean;
  enableProvenanceAttestation?: boolean;
  dataDir?: string;
  attestationSecretPath?: string;
  provenanceAttestationSecretPath?: string;
}

export interface CapabilityLifecycleHooks {
  acceptsWork(): boolean;
  generation(): number;
  noteAmbiguousSuccess(reason: string): void;
}

const MUTATING_CAPABILITY_PATHS = new Set([
  '/write',
  '/update',
  '/delete',
  '/archive',
  '/internal-object',
  '/detail',
  '/sync',
]);

function isMutatingCapabilityCall(path: string, method: string): boolean {
  if (method === 'GET' || method === 'HEAD') return false;
  const normalized = path.startsWith('/') ? path : `/${path}`;
  const head = normalized.split('/')[1] ?? '';
  return MUTATING_CAPABILITY_PATHS.has(`/${head}`);
}

export interface CapabilityRequestOptions {
  method?: 'GET' | 'POST';
  query?: CapabilityQuery;
  body?: unknown;
  idempotencyKey?: string;
  /** 覆盖客户端默认重试次数。 */
  retries?: number;
  /** 透传受限自定义头（仅 x-mebular-*；Q6 三头供 outbox replay 使用）。 */
  headers?: Record<string, string>;
  /** S2 Q6：outbox replay 三头快捷构造（replay:1 + origin-created-at + origin-explicit）。 */
  outbox?: CapabilityOutboxHeaderOptions;
  /** capability /deletions/query 等原始响应体（无 ok 包裹）按 2xx 原始对象透传。 */
  allowUnwrappedSuccess?: boolean;
  /** 内部 rebatch legacy 子批专用：即使客户端启用 attestation，也不对非 B1 请求附 attestation 头（走 §3.6 Q6 legacy 通道）。 */
  skipProvenanceAttestation?: boolean;
}

interface DecodedResponse {
  status: number;
  body: unknown;
  text: string;
  retryAfterMs: number | null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 5000);
  const at = Date.parse(value);
  if (Number.isFinite(at)) return Math.min(Math.max(0, at - Date.now()), 5000);
  return null;
}

function retryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

export class CapabilityClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly retries: number;
  readonly retryDelayMs: number;

  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly readToken?: () => string | null | Promise<string | null>;
  private readonly onCapabilityRevoked?: (error: CapabilityClientError) => void;
  private readonly lifecycle?: CapabilityLifecycleHooks;
  private readonly attestationEnabled: boolean;
  private readonly attestationSecretPath: string | null;
  private attestationSecret: Buffer | null = null;
  private readonly now: () => number;
  private token: string | null;

  constructor(options: CapabilityClientOptions) {
    try {
      this.baseUrl = normalizeCapabilityBaseUrl(options.baseUrl, { appendSuffix: true });
    } catch (error) {
      throw new CapabilityClientError('invalid_base_url', 'capability 基地址不合法', {
        details: { reason: (error as Error)?.message ?? 'invalid_url' },
      });
    }
    this.token = typeof options.token === 'string' && options.token.length > 0 ? options.token : null;
    const tokenDataDir = typeof options.dataDir === 'string' && options.dataDir.length > 0
      ? options.dataDir : null;
    this.readToken = options.readToken
      ?? (tokenDataDir
        ? async () => {
          const record = await readCapabilityToken({ dataDir: tokenDataDir, env: {}, now: this.now() });
          return record && !record.expired ? record.token : null;
        }
        : undefined);
    this.onCapabilityRevoked = options.onCapabilityRevoked;
    this.lifecycle = options.lifecycle;
    this.timeoutMs = Number.isFinite(options.timeoutMs) && (options.timeoutMs ?? 0) > 0
      ? Math.floor(options.timeoutMs as number)
      : 5000;
    this.retries = Number.isInteger(options.retries) && (options.retries as number) >= 0
      ? (options.retries as number)
      : 2;
    this.retryDelayMs = Number.isFinite(options.retryDelayMs) && (options.retryDelayMs ?? 0) >= 0
      ? Math.floor(options.retryDelayMs as number)
      : 100;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
    const gate = typeof options.dependencies?.b1ReleaseGate === 'boolean'
      ? options.dependencies.b1ReleaseGate
      : typeof options.dependencies?.releaseGate === 'boolean'
        ? options.dependencies.releaseGate
        : options.b1ReleaseGate === true;
    const explicitPath = options.attestationSecretPath ?? options.provenanceAttestationSecretPath ?? null;
    this.attestationEnabled = options.enableProvenanceAttestation === true || gate === true || explicitPath !== null;
    this.attestationSecretPath = explicitPath
      ?? (options.dataDir ? resolveProvenanceAttestationSecretPath(options.dataDir) : null);
  }

  private async loadAttestationSecret(refresh = false): Promise<Buffer | null> {
    if (!this.attestationEnabled || !this.attestationSecretPath) return null;
    if (this.attestationSecret && !refresh) return this.attestationSecret;
    const read = await readProvenanceAttestationSecretFile(this.attestationSecretPath);
    if (!read.ok) {
      this.attestationSecret = null;
      throw new CapabilityClientError('provenance_attestation_unavailable', 'provenance attestation secret 不可用', {
        status: 0,
        retryable: false,
        details: { reason: read.reason },
      });
    }
    this.attestationSecret = read.secret;
    return read.secret;
  }

  private attestationRouteOf(path: string, body: unknown): '/write' | '/detail' | null {
    if (!this.attestationEnabled) return null;
    if (!isObject(body) || !Array.isArray(body.items) || body.items.length === 0) return null;
    // 仅对纯 B1 写请求自动附 attestation 头；非 B1/legacy 写若误带签名头会被 capability 当 attested provenance 422 拒收。
    const allB1 = body.items.every((entry) => isObject(entry)
      && isObject(entry.provenance) && entry.provenance.evidenceVersion === 1);
    if (!allB1) return null;
    if (path === '/write') return '/write';
    if (path === '/detail' && body.op === 'write') return '/detail';
    return null;
  }

  /** 更新内存中的 token（由调用方在轮换后主动同步）。 */
  setToken(token: string | null): void {
    this.token = typeof token === 'string' && token.length > 0 ? token : null;
  }

  /** 与 MCP capability 同源的可持久化 tokenId（不可逆 hash 前缀，不暴露 token 明文）。 */
  tokenId(): string | null {
    if (typeof this.token !== 'string' || this.token.length === 0) return null;
    return `tok_${createHash('sha256').update(this.token).digest('hex').slice(0, 16)}`;
  }

  private async currentToken({ refresh = false }: { refresh?: boolean } = {}): Promise<string> {
    if (refresh && this.readToken) {
      this.token = await this.readToken();
    }
    if (this.token) return this.token;
    if (this.readToken) {
      this.token = await this.readToken();
      if (this.token) return this.token;
    }
    throw new CapabilityClientError('capability_token_missing', '缺少 capability token');
  }

  private buildUrl(path: string, query?: CapabilityQuery): string {
    const suffix = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.baseUrl}${suffix}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) continue;
        if (typeof value === 'object') {
          url.searchParams.set(key, JSON.stringify(value));
        } else {
          url.searchParams.set(key, String(value));
        }
      }
    }
    return url.toString();
  }

  private async fetchOnce(
    url: string,
    init: RequestInit,
  ): Promise<DecodedResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new CapabilityClientError('timeout', 'capability 请求超时', { retryable: true });
      }
      throw new CapabilityClientError('network_error', '无法连接 capability API', {
        retryable: true,
        details: { reason: (error as Error)?.name ?? 'network_error' },
      });
    } finally {
      clearTimeout(timer);
    }

    let text = '';
    try {
      text = await response.text();
    } catch {
      throw new CapabilityClientError('invalid_response', '读取 capability 响应失败', {
        status: response.status,
      });
    }
    let body: unknown = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        throw new CapabilityClientError('invalid_response', 'capability 响应不是合法 JSON', {
          status: response.status,
        });
      }
    }
    return {
      status: response.status,
      body,
      text,
      retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
    };
  }

  private errorFromResponse(decoded: DecodedResponse, requestId: string): CapabilityClientError {
    const envelope = isObject(decoded.body) ? decoded.body : null;
    const error = isObject(envelope?.error) ? envelope.error : null;
    const code = typeof error?.code === 'string' && error.code.length > 0
      ? error.code
      : `http_${decoded.status}`;
    const message = typeof error?.message === 'string' && error.message.length > 0
      ? error.message
      : 'capability 请求失败';
    const retryable = typeof error?.retryable === 'boolean'
      ? error.retryable
      : retryableStatus(decoded.status);
    return new CapabilityClientError(code, message, {
      status: decoded.status,
      retryable,
      details: error?.details,
      requestId,
    });
  }

  /** 底层调用；返回统一信封。未知端点/字段由调用方按字符串处理。 */
  async call<T>(path: string, options: CapabilityRequestOptions = {}): Promise<CapabilityEnvelope<T>> {
    const method = options.method ?? (options.body === undefined ? 'GET' : 'POST');
    const requestId = `req_${randomUUID()}`;
    const maxAttempts = Math.max(0, options.retries ?? this.retries) + 1;
    const mutating = isMutatingCapabilityCall(path, method);
    const lifecycleGeneration = this.lifecycle?.generation();
    let attempt = 0;
    let tokenRefreshed = false;

    if (mutating && this.lifecycle && !this.lifecycle.acceptsWork()) {
      throw new CapabilityClientError('mode_mismatch', 'Memory Runtime 已休眠：拒绝新的 capability 写入', {
        status: 409,
        retryable: false,
      });
    }

    // 额外一次迭代留给 401 token 轮换后的一次重试。
    for (let iteration = 0; iteration < maxAttempts + 2; iteration += 1) {
      if (mutating && this.lifecycle && !this.lifecycle.acceptsWork()) {
        throw new CapabilityClientError('mode_mismatch', 'Memory Runtime 已休眠：拒绝新的 capability 写入', {
          status: 409,
          retryable: false,
        });
      }
      const token = await this.currentToken();
      const headers: Record<string, string> = {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        'x-request-id': requestId,
        'x-mebular-capability-version': String(CAPABILITY_CLIENT_VERSION),
      };
      if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
      if (options.headers) {
        for (const [key, value] of Object.entries(options.headers)) {
          const lower = key.toLowerCase();
          if (!lower.startsWith('x-mebular-') || typeof value !== 'string') continue;
          if (lower === 'x-mebular-capability-version') continue;
          headers[lower] = value;
        }
      }
      if (options.outbox) {
        headers[OUTBOX_REPLAY_HEADER] = '1';
        if (typeof options.outbox.originCreatedAt === 'number'
          && Number.isSafeInteger(options.outbox.originCreatedAt)
          && options.outbox.originCreatedAt >= 0) {
          headers[OUTBOX_ORIGIN_CREATED_AT_HEADER] = String(options.outbox.originCreatedAt);
        }
        headers[OUTBOX_ORIGIN_EXPLICIT_HEADER] = options.outbox.originExplicit === true ? '1' : '0';
      }
      let bodyText: string | undefined;
      if (options.body !== undefined) {
        headers['content-type'] = 'application/json';
        try {
          bodyText = JSON.stringify(options.body);
        } catch {
          throw new CapabilityClientError('invalid_request', '请求体不可序列化');
        }
      }
      const attestedRoute = options.skipProvenanceAttestation === true ? null : this.attestationRouteOf(path, options.body);
      if (attestedRoute && bodyText !== undefined && isObject(options.body)) {
        const bodyActor = isObject(options.body.actor) ? options.body.actor : null;
        const actorType = typeof bodyActor?.type === 'string' ? bodyActor.type : '';
        const serverDerivedActor = actorType === 'agent' && typeof bodyActor?.agentId === 'string'
          ? `agent:${bodyActor.agentId}`
          : actorType === 'user' ? 'user' : actorType === 'system' ? 'system' : '';
        const requestIdValue = options.idempotencyKey
          ?? (typeof options.body.requestId === 'string' ? options.body.requestId : null);
        if (serverDerivedActor && requestIdValue) {
          const secret = await this.loadAttestationSecret();
          if (!secret) {
            throw new CapabilityClientError('provenance_attestation_unavailable', 'provenance attestation secret 不可用', {
              status: 0,
              retryable: false,
            });
          }
          const signed = signProvenanceAttestation({
            secret,
            keySlot: PROVENANCE_ATTESTATION_KEY_SLOT_CURRENT,
            timestamp: this.now(),
            nonce: createAttestationNonce(),
            route: attestedRoute,
            serverDerivedActor,
            requestId: requestIdValue,
            idempotencyKeyHeader: requestIdValue,
            batchId: typeof options.body.batchId === 'string' ? options.body.batchId : null,
            rawBody: bodyText,
            payload: options.body,
          });
          headers[PROVENANCE_INTERNAL_HEADER] = PROVENANCE_INTERNAL_HEADER_VALUE;
          headers[PROVENANCE_ATTESTATION_HEADER] = signed.header;
        }
      }

      let decoded: DecodedResponse;
      try {
        decoded = await this.fetchOnce(this.buildUrl(path, options.query), {
          method,
          headers,
          ...(bodyText !== undefined ? { body: bodyText } : {}),
        });
      } catch (error) {
        const clientError = error instanceof CapabilityClientError
          ? error
          : new CapabilityClientError('network_error', 'capability 请求失败', { retryable: true });
        if (clientError.retryable && attempt + 1 < maxAttempts) {
          attempt += 1;
          await this.sleep(this.retryDelayMs * 2 ** (attempt - 1));
          continue;
        }
        throw clientError;
      }

      // 401：按契约重读一次 token + attestation secret，用新鲜 timestamp/nonce
      // 重签同 Idempotency-Key/body 重试一次；仍失败进入 degraded。
      if (decoded.status === 401 && !tokenRefreshed && (this.readToken || attestedRoute !== null)) {
        tokenRefreshed = true;
        try {
          if (this.readToken) await this.currentToken({ refresh: true });
          if (attestedRoute !== null) await this.loadAttestationSecret(true);
          continue;
        } catch {
          throw new CapabilityClientError('capability_token_invalid', 'capability token 已失效', {
            status: 401,
            requestId,
          });
        }
      }

      const envelope = isObject(decoded.body) ? decoded.body : null;
      const unwrappedOk = options.allowUnwrappedSuccess === true
        && decoded.status >= 200
        && decoded.status < 300
        && envelope !== null
        && !Object.prototype.hasOwnProperty.call(envelope, 'ok');
      if (decoded.status >= 200 && decoded.status < 300 && (envelope?.ok === true || unwrappedOk)) {
        if (mutating && this.lifecycle
          && (!this.lifecycle.acceptsWork() || this.lifecycle.generation() !== lifecycleGeneration)) {
          // 请求发出后生命周期已切换：成功结果不能再当作新提交结算。
          this.lifecycle.noteAmbiguousSuccess('in_flight_write_after_drain');
          throw new CapabilityClientError('mode_mismatch', 'capability 写入在休眠后返回，结果不再并入本次结算', {
            status: 409,
            retryable: false,
          });
        }
        return {
          ok: true,
          requestId: typeof envelope?.requestId === 'string' ? envelope.requestId : requestId,
          capabilityVersion: typeof envelope?.capabilityVersion === 'number'
            ? envelope.capabilityVersion
            : CAPABILITY_CLIENT_VERSION,
          data: (unwrappedOk ? envelope : envelope?.data) as T,
          warnings: stringArray(envelope?.warnings),
          degraded: envelope?.degraded === true,
          status: decoded.status,
        };
      }

      const error = this.errorFromResponse(decoded, requestId);
      if (error.code === 'capability_disabled' || error.code === 'mode_mismatch') {
        // 撤销/模式不一致是生命周期信号，不是可重试的写失败：
        // 保留既有 queued 项，但绝不因本次失败新建 outbox。
        const revoked = new CapabilityClientError(error.code, error.message, {
          status: error.status,
          retryable: false,
          details: error.details,
          requestId,
        });
        try {
          this.onCapabilityRevoked?.(revoked);
        } catch {
          // 生命周期观察器不能改写 capability 响应语义。
        }
        throw revoked;
      }
      if (error.retryable && attempt + 1 < maxAttempts) {
        attempt += 1;
        const delay = decoded.retryAfterMs ?? this.retryDelayMs * 2 ** (attempt - 1);
        await this.sleep(delay);
        continue;
      }
      throw error;
    }
    throw new CapabilityClientError('internal', 'capability 请求未能完成', { requestId });
  }

  async get<T>(path: string, query?: CapabilityQuery): Promise<CapabilityEnvelope<T>> {
    return this.call<T>(path, { method: 'GET', query });
  }

  async post<T>(path: string, body: unknown, options: Omit<CapabilityRequestOptions, 'method' | 'body'> = {}): Promise<CapabilityEnvelope<T>> {
    return this.call<T>(path, { ...options, method: 'POST', body });
  }

  getVersion(): Promise<CapabilityEnvelope<CapabilityVersionInfo>> {
    return this.get<CapabilityVersionInfo>('/version');
  }

  getStatus(query?: CapabilityQuery): Promise<CapabilityEnvelope<CapabilityStatusInfo>> {
    return this.get<CapabilityStatusInfo>('/status', query);
  }

  getNamespaces(query?: CapabilityQuery): Promise<CapabilityEnvelope<Record<string, unknown>>> {
    return this.get<Record<string, unknown>>('/namespaces', query);
  }

  query<T = Record<string, unknown>>(body: unknown): Promise<CapabilityEnvelope<T>> {
    return this.post<T>('/query', body);
  }

  search<T = Record<string, unknown>>(body: unknown): Promise<CapabilityEnvelope<T>> {
    return this.post<T>('/search', body);
  }

  history<T = Record<string, unknown>>(body: unknown): Promise<CapabilityEnvelope<T>> {
    return this.post<T>('/history', body);
  }

  profile<T = Record<string, unknown>>(body: unknown): Promise<CapabilityEnvelope<T>> {
    return this.post<T>('/profile', body);
  }

  skills<T = Record<string, unknown>>(body: unknown): Promise<CapabilityEnvelope<T>> {
    return this.post<T>('/skills', body);
  }

  graph<T = Record<string, unknown>>(body: unknown): Promise<CapabilityEnvelope<T>> {
    return this.post<T>('/graph', body);
  }

  write<T = Record<string, unknown>>(body: unknown, options: { idempotencyKey?: string } = {}): Promise<CapabilityEnvelope<T>> {
    return this.post<T>('/write', body, options);
  }

  update<T = Record<string, unknown>>(body: unknown, options: { idempotencyKey?: string } = {}): Promise<CapabilityEnvelope<T>> {
    return this.post<T>('/update', body, options);
  }

  /** 墓碑删除；端点名固定为 `/delete`。 */
  delete<T = Record<string, unknown>>(body: unknown, options: { idempotencyKey?: string } = {}): Promise<CapabilityEnvelope<T>> {
    return this.post<T>('/delete', body, options);
  }

  archive<T = Record<string, unknown>>(body: unknown, options: { idempotencyKey?: string } = {}): Promise<CapabilityEnvelope<T>> {
    return this.post<T>('/archive', body, options);
  }

  internalObject<T = Record<string, unknown>>(body: unknown, options: { idempotencyKey?: string } = {}): Promise<CapabilityEnvelope<T>> {
    return this.post<T>('/internal-object', body, options);
  }

  /**
   * 详情内部端点（`POST /detail`，单端点分 op）。
   * 只允许 sidecar 使用；不新增公共 MCP 工具。
   */
  detailWrite(body: unknown, options: { idempotencyKey?: string } = {}): Promise<CapabilityEnvelope<CapabilityDetailWriteResponse>> {
    return this.post<CapabilityDetailWriteResponse>('/detail', { ...(isObject(body) ? body : {}), op: 'write' }, options);
  }

  detailGet(body: unknown, options: { idempotencyKey?: string } = {}): Promise<CapabilityEnvelope<{ detail: CapabilityDetailRecord | null }>> {
    return this.post<{ detail: CapabilityDetailRecord | null }>('/detail', { ...(isObject(body) ? body : {}), op: 'get' }, options);
  }

  detailList(body: unknown, options: { idempotencyKey?: string } = {}): Promise<CapabilityEnvelope<CapabilityDetailListResponse>> {
    return this.post<CapabilityDetailListResponse>('/detail', { ...(isObject(body) ? body : {}), op: 'list' }, options);
  }

  detailDelete(body: unknown, options: { idempotencyKey?: string } = {}): Promise<CapabilityEnvelope<Record<string, unknown>>> {
    return this.post<Record<string, unknown>>('/detail', { ...(isObject(body) ? body : {}), op: 'delete' }, options);
  }

  getSync(query?: CapabilityQuery): Promise<CapabilityEnvelope<Record<string, unknown>>> {
    return this.get<Record<string, unknown>>('/sync', query);
  }

  sync<T = Record<string, unknown>>(body: unknown, options: { idempotencyKey?: string } = {}): Promise<CapabilityEnvelope<T>> {
    return this.post<T>('/sync', body, options);
  }

  /**
   * S2 §4.3 `/deletions/query`（raw body，无统一 ok 包裹）。
   * 保留 401 token 重读、信封错误映射与重试语义；2xx 原始响应对象放入 data。
   */
  queryDeletions<T = Record<string, unknown>>(body: unknown): Promise<CapabilityEnvelope<T>> {
    return this.call<T>('/deletions/query', {
      method: 'POST',
      body,
      allowUnwrappedSuccess: true,
    });
  }
}

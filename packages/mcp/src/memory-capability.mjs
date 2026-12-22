// MCP Memory Capability API（0.3.0 contract v2 §7.1 / capability-api §1–§6）
//
// 内部接口：`/internal/memory/v1`，运行在 MCP daemon 内，只允许本机 memory-runtime
// sidecar 调用。不是公共 MCP 工具面（29 工具不变）。
//
// 端点：
//   GET  /version
//   GET  /status
//   GET  /namespaces
//   POST /query /search /history /profile /skills /graph
//   POST /write /update /delete /archive /internal-object /detail
//   GET/POST /sync
//
// 约束：
// - 只调用 MemoryService / Mebular 公共方法；不直接打开 GraphStore 文件、不 append
//   事件、不新增事件类型或同步协议。普通 MemoryRecord 的读写只经 MemoryService；
//   只有 internal-object（compact/self_record/context_checkpoint）与 detail
//   （detail_record）允许受控的内部对象写入，且都经统一图/事件/同步。
// - 读取（query/search/history/profile/skills/graph）、状态/域统计与同步状态都由
//   MemoryService 统一执行；capability 只负责授权域、owner/provenance 投影与响应信封。
// - 内部对象（metadata.internal / __*）默认不返回；graph 不遍历内部对象。
// - capability token 不进入日志、status、错误详情；响应使用统一信封。
// - 本模块不 import @mebular/memory-runtime 的业务实现。

import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { domainOfNamespace, normalizeEntityKey, semanticKindOf, IdempotencyL2Store, l2ScopeHash, namespaceHashOf, normalizeNamespace, computeDeleteScopeHash, computeDeleteRequestHash, computeDeleteTargetDigest, IdempotencyMarkerIndex, OpIndex, SupersessionIndex } from '@mebular/core';
import { DEFAULT_DETAIL_QUOTA_LIMITS, DETAIL_DELETE_REASONS, DETAIL_KINDS, DETAIL_RETENTION_CLASSES, DETAIL_RETENTION_DAYS, MAX_DETAIL_BATCH_ITEMS, MAX_DETAIL_DOMAINS, MAX_DETAIL_GET_BYTES, MAX_DETAIL_LIST_LIMIT, MAX_DETAIL_RECORD_IDS, MAX_DETAIL_TEXT_BYTES, detailContentHash, detailTextBytes, isDetailDeleteReason, isDetailKind, isDetailMime, isDetailRetentionClass, isDetailRole, resolveDetailExpiresAt } from '@mebular/core';
import { ensureCapabilityToken, removeCapabilityToken, verifyCapabilityToken } from './memory-runtime-token.mjs';
import { APP_VERSION } from './version.mjs';
import { openCapabilityBarrier } from './reconcile-barrier.mjs';
import { createFactRuntime } from './fact-runtime.mjs';
import { createCapabilityReceiptRuntime, resolveCapabilityRequestCreatedAt } from './capability-ledgers.mjs';
import { applyL1OnlyDisclosure as applyL1OnlyDisclosureWithMode, idempotencyL2ErrorCodeOf, resolveIdempotencyL1OnlyReason } from './idempotency-l1-reason.mjs';
import { B1_MAX_CANDIDATES_PER_BATCH, ProvenanceAttestationKeyring, ProvenanceAuthorityError, ProvenanceReplayCache, appendRequestWarnings, buildLegacyRecordProvenance as buildProvenance, buildWriteProvenance, isB1CapabilityGateRequired, prepareProvenanceKeyringForGate, replayReceiptWarnings, detectB1PrivilegedFields, parseProvenanceInput as parseLegacyProvenanceInput, prepareAttestedRouteRequest, rejectUnsupportedAttestationHeaders, stripAttestationTimeFieldsForIdempotency, validateAndFinalizeAttestedDetailProvenance, validateAttestedWriteProvenance } from './provenance-authority.mjs';

export { domainOfNamespace };

export const CAPABILITY_API_PREFIX = '/internal/memory/v1';
export const CAPABILITY_API_VERSION = 1;
export const CAPABILITY_SCHEMA_VERSION = 1;

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_QUERY_BYTES = 8 * 1024;
const MAX_DOMAINS = 16;
const MAX_LIMIT = 50;
const MAX_DEPTH = 5;
const DEFAULT_LIMIT = 10;
const MAX_TAGS = 32;
const MAX_TAG_CHARS = 128;
const MAX_BATCH_ITEMS = 100;
const MAX_CONTENT_BYTES = 256 * 1024;
const MAX_PROVENANCE_BYTES = 8 * 1024;
const MAX_COMPACT_SUMMARY_BYTES = 64 * 1024;
const MAX_CHECKPOINT_STATE_BYTES = 256 * 1024;
const MAX_COMPACT_SOURCES = 200;
const MAX_CHECKPOINT_GOAL_BYTES = 2 * 1024;
const MAX_CHECKPOINT_CONSTRAINTS = 32;
const MAX_CHECKPOINT_DECISIONS = 50;
const MAX_CHECKPOINT_PROGRESS = 50;
const MAX_CHECKPOINT_NEXT_STEPS = 32;
const MAX_CHECKPOINT_FILES = 100;
const MAX_CHECKPOINT_QUESTIONS = 32;
const MAX_CHECKPOINT_REFERENCES = 200;
const MAX_CHECKPOINT_URLS = 64;
const MAX_CHECKPOINT_ITEM_BYTES = 1024;
const MAX_CHECKPOINT_FILE_BYTES = 512;
const MAX_CHECKPOINT_DECISION_BYTES = 2 * 1024;
const MAX_CHECKPOINT_ID_CHARS = 128;
const MAX_CHECKPOINT_URL_BYTES = 2 * 1024;
const DEFAULT_CHECKPOINT_LEASE_MS = 60_000;
const MAX_RELATED = 32;
const MAX_SUPERSEDES = 16;
const MAX_JSON_FIELD_BYTES = 16 * 1024;
const OPEN_VALID_TO = 9999999999999;
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_MAINTENANCE_INTERVAL_MS = 60_000;
const MAX_SYNC_WAIT_MS = 30_000;

const AGENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const CLIENT_ITEM_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const RESERVED_DOMAINS = new Set(['user', 'default', 'shared', 'system']);
const ALLOWED_TYPES = new Set(['fact', 'preference', 'episode', 'observation', 'skill', 'entity', 'meta']);
const DEFAULT_TYPES = ['fact', 'preference', 'episode', 'observation', 'skill', 'entity'];
const WRITE_ENDPOINTS = new Set(['write', 'update', 'retire', 'delete', 'archive', 'internal-object', 'sync']);
const INTERNAL_OBJECT_KINDS = ['compact', 'self_record', 'context_checkpoint'];
const WRITE_KINDS = new Set(['fact', 'preference', 'episode', 'observation', 'skill', 'entity']);
const RECORD_NODE_TYPES = new Set(['fact', 'preference', 'episode', 'observation', 'skill', 'entity', 'meta']);
const EPISODE_KINDS = new Set(['conversation', 'task', 'decision', 'error', 'observation', 'other']);
const ENTITY_KINDS = new Set(['user', 'project', 'tool', 'concept', 'organization', 'location', 'other']);
const PROTECTED_METADATA_KEYS = new Set([
  'mebularEnvelope', 'mebularProvenanceAuthority',
  'internal',
  'internalObject',
  'provenance',
  'owner',
  'ownerType',
  'ownerId',
  'archivedAt',
  'domain',
  'namespace',
  'kind',
  'contentHash',
  'contentHashValidFrom',
  'clientItemId',
  'updatedBy',
  'supersededBy',
  'supersededAt',
  'supersededReason',
  'supersededByActor',
  'previousValidTo',
  'lifecycleState',
  'mergedInto',
  'mergedAt',
  'retiredAt',
  'retiredBy',
  'retiredReason',
  'sourceIds',
  'extractorVersion',
  'observedAt',
  'recordedAt',
]);
const PATCH_KEYS = new Set(['content', 'tags', 'validFrom', 'validTo', 'metadata']);

export const CAPABILITY_LIMITS = Object.freeze({
  maxBodyBytes: MAX_BODY_BYTES,
  maxBatchItems: MAX_BATCH_ITEMS,
  maxContentBytes: MAX_CONTENT_BYTES,
  maxProvenanceBytes: MAX_PROVENANCE_BYTES,
  maxDomains: MAX_DOMAINS,
  maxLimit: MAX_LIMIT,
  maxGraphDepth: MAX_DEPTH,
  maxCheckpointStateBytes: MAX_CHECKPOINT_STATE_BYTES,
  maxCheckpointGoalBytes: MAX_CHECKPOINT_GOAL_BYTES,
  maxCheckpointConstraints: MAX_CHECKPOINT_CONSTRAINTS,
  maxCheckpointDecisions: MAX_CHECKPOINT_DECISIONS,
  maxCheckpointProgress: MAX_CHECKPOINT_PROGRESS,
  maxCheckpointNextSteps: MAX_CHECKPOINT_NEXT_STEPS,
  maxCheckpointFiles: MAX_CHECKPOINT_FILES,
  maxCheckpointQuestions: MAX_CHECKPOINT_QUESTIONS,
  maxCheckpointReferences: MAX_CHECKPOINT_REFERENCES,
  maxCheckpointUrls: MAX_CHECKPOINT_URLS,
  maxCompactSummaryBytes: MAX_COMPACT_SUMMARY_BYTES,
  maxCompactSources: MAX_COMPACT_SOURCES,
  maxDetailTextBytes: MAX_DETAIL_TEXT_BYTES,
  maxDetailBatchItems: MAX_DETAIL_BATCH_ITEMS,
  maxDetailGetBytes: MAX_DETAIL_GET_BYTES,
  maxDetailListLimit: MAX_DETAIL_LIST_LIMIT,
  maxDetailDomains: MAX_DETAIL_DOMAINS,
  maxSupersedes: MAX_SUPERSEDES,
  detailDomainQuotaBytes: DEFAULT_DETAIL_QUOTA_LIMITS.domainBytes,
  detailCloudQuotaBytes: DEFAULT_DETAIL_QUOTA_LIMITS.cloudBytes,
  detailThreadQuotaBytes: DEFAULT_DETAIL_QUOTA_LIMITS.threadBytes,
  idempotencyTtlMs: IDEMPOTENCY_TTL_MS,
});

class CapabilityError extends Error {
  constructor(status, code, message, details, retryable = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryable = retryable;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasValue(value) {
  return value !== undefined && value !== null;
}

/** 仅当 MCP 配置 `memoryRuntime.enabled=true` 时挂载能力端点。 */
export function isMemoryRuntimeEnabled(config) {
  return config?.memoryRuntime?.enabled === true;
}

export function isMemoryCapabilityPath(path) {
  return typeof path === 'string'
    && (path === CAPABILITY_API_PREFIX || path.startsWith(`${CAPABILITY_API_PREFIX}/`));
}

/** 服务端只接受这三个 loopback 地址（含 IPv4-mapped IPv6）。 */
export function isLoopbackRemoteAddress(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

export function isLoopbackHostname(hostname) {
  let normalized = String(hostname ?? '').toLowerCase();
  if (normalized.startsWith('[') && normalized.endsWith(']')) normalized = normalized.slice(1, -1);
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

/** 解析 Host 头；IPv6 用 `[::1]:port`。 */
export function parseHostHeader(header) {
  if (typeof header !== 'string' || header.length === 0) return null;
  const value = header.trim();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end === -1) return null;
    const hostname = value.slice(1, end);
    const rest = value.slice(end + 1);
    if (rest === '') return { hostname, port: null };
    if (!rest.startsWith(':')) return null;
    return { hostname, port: rest.slice(1) };
  }
  const colon = value.lastIndexOf(':');
  if (colon === -1) return { hostname: value, port: null };
  // 裸 IPv6（无方括号）不是合法 Host；这里只在恰好一个冒号时按 host:port 解析。
  if (value.indexOf(':') !== colon) return null;
  return { hostname: value.slice(0, colon), port: value.slice(colon + 1) };
}

function portMatches(port, localPort) {
  if (!hasValue(localPort)) return true;
  if (port === null || port === '') return false;
  return String(port) === String(localPort);
}

export function hostHeaderAllowed(header, localPort) {
  const parsed = parseHostHeader(header);
  if (!parsed || !isLoopbackHostname(parsed.hostname)) return false;
  return portMatches(parsed.port, localPort);
}

export function originAllowed(origin, localPort) {
  if (!hasValue(origin) || origin === '') return true;
  if (typeof origin !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (!isLoopbackHostname(parsed.hostname)) return false;
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  return portMatches(port, localPort);
}

/** agentId 语法（contract v2 §4.2）。 */
export function isValidAgentId(agentId) {
  return typeof agentId === 'string' && AGENT_ID_RE.test(agentId);
}

/** 记忆域语法；非法返回 null。 */
export function normalizeDomain(value) {
  if (typeof value !== 'string') return null;
  const domain = value.trim();
  if (domain.length === 0 || domain.length > 128) return null;
  // `__policy__` 与所有 `__*` 保留域不是记忆域。
  if (domain.startsWith('__')) return null;
  if (RESERVED_DOMAINS.has(domain)) return domain;
  if (domain.startsWith('agent:')) {
    return isValidAgentId(domain.slice('agent:'.length)) ? domain : null;
  }
  if (domain.startsWith('task:')) {
    return THREAD_ID_RE.test(domain.slice('task:'.length)) ? domain : null;
  }
  // 0.2 任意 namespace = Other 显式域；保留原值，不迁移、不改名。
  if (/[\u0000-\u001f\u007f/\\]/.test(domain)) return null;
  return domain;
}

/** 域 → 归属（服务端推导，客户端不能伪造）。 */
export function deriveOwner(domain, { userId = 'user' } = {}) {
  if (domain === 'user') return { ownerType: 'user', ownerId: userId };
  if (domain.startsWith('agent:')) return { ownerType: 'agent', ownerId: domain.slice('agent:'.length) };
  return { ownerType: 'other', ownerId: domain };
}

/** core 的通用内部可见性约定（contract v2 §5.3 / §9.2）。 */
export function isInternalNode(node) {
  if (!node) return false;
  if (node.metadata?.internal === true) return true;
  const namespace = node.namespace;
  return typeof namespace === 'string' && namespace.startsWith('__') && namespace !== '__policy__';
}

function isArchivedNode(node) {
  return typeof node?.metadata?.archivedAt === 'number';
}

// ---------- 写路径通用工具（W2b） ----------

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((entry) => canonicalize(entry));
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalize(value[key]);
  }
  return out;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function byteSize(value) {
  return Buffer.byteLength(typeof value === 'string' ? value : canonicalJson(value), 'utf-8');
}

function jsonClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function validationError(index, field, message, extra) {
  return new CapabilityError(422, 'validation_failed', message, {
    ...(Number.isInteger(index) ? { index } : {}),
    field,
    ...(extra ?? {}),
  });
}

function nonEmptyString(value, field, index) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw validationError(index, field, `${field} 必须是非空字符串`);
  }
  return value;
}

function optionalString(value, field, index, maxChars = 4096) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > maxChars) {
    throw validationError(index, field, `${field} 必须是字符串且不超过 ${maxChars} 字符`);
  }
  return value;
}

function optionalNumber(value, field, index) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw validationError(index, field, `${field} 必须是有限数字`);
  }
  return value;
}

function optionalConfidence(value, field, index) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw validationError(index, field, `${field} 必须在 [0,1] 区间`);
  }
  return value;
}

function stringArray(value, field, index, { maxItems = MAX_TAGS, maxChars = MAX_TAG_CHARS } = {}) {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw validationError(index, field, `${field} 必须是字符串数组`);
  if (value.length > maxItems) throw validationError(index, field, `${field} 最多 ${maxItems} 项`);
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > maxChars) {
      throw validationError(index, field, `${field} 每项需为 1–${maxChars} 字符`);
    }
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

function normalizeTags(value, index) {
  const tags = stringArray(value, 'tags', index) ?? [];
  for (const tag of tags) {
    if (tag.startsWith('mebular:runtime:')) {
      throw validationError(index, 'tags', '不得使用 mebular:runtime:* 保留标签', { tag });
    }
  }
  return tags;
}

function normalizeRelatedTo(value, index) {
  const related = stringArray(value, 'relatedTo', index, { maxItems: MAX_RELATED, maxChars: 128 }) ?? [];
  return related;
}

function normalizeSupersedes(value, index) {
  if (value === undefined || value === null) return [];
  const ids = stringArray(value, 'supersedes', index, { maxItems: MAX_SUPERSEDES, maxChars: 128 }) ?? [];
  return ids;
}

/** fact/preference 内容 → 同键判定用三元组（preference 兼容 entity/preferenceType/value）。 */
function factTriple(content) {
  if (!isObject(content)) return null;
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

function parseProvenanceInput(value, index) {
  return parseLegacyProvenanceInput(value, index, validationError);
}

function domainWriteForbidden(message, details) {
  return new CapabilityError(403, 'domain_write_forbidden', message, details);
}

/**
 * 写权限矩阵（contract v2 §6.2 / capability-api §5.2）。
 * actor/domain 由服务端推导 owner；客户端只能在 item 里回传校验。
 */
function assertDomainWrite(actor, domain, provenanceInput, requestThreadId = null) {
  if (actor.type === 'system') return;
  if (actor.type === 'user') {
    // capability token 具备 memory.admin，user/system 可按治理矩阵写入。
    return;
  }
  if (domain === 'user') {
    if (provenanceInput?.confirmation !== 'explicit' || typeof provenanceInput?.source !== 'string'
      || provenanceInput.source.length === 0) {
      throw domainWriteForbidden('Agent 写入 user 域需要用户明确确认', {
        domain,
        actor: actor.agentId,
        allowedDomain: `agent:${actor.agentId}`,
      });
    }
    return;
  }
  if (domain === 'system') {
    throw domainWriteForbidden('Agent 不能写入 system 域', { domain, actor: actor.agentId });
  }
  if (domain.startsWith('agent:')) {
    if (domain !== `agent:${actor.agentId}`) {
      throw domainWriteForbidden('Agent 不能写入其他 Agent 的记忆域', {
        domain,
        actor: actor.agentId,
        allowedDomain: `agent:${actor.agentId}`,
      });
    }
    return;
  }
  if (domain.startsWith('task:')) {
    const threadId = domain.slice('task:'.length);
    const claimed = provenanceInput?.threadId ?? requestThreadId;
    if (claimed !== threadId) {
      throw domainWriteForbidden('Agent 只能写入自己参与且 threadId 匹配的任务域', {
        domain,
        actor: actor.agentId,
        threadId: claimed ?? null,
      });
    }
  }
}

/** 治理动作：user/system 全部；agent 只能治理自己域内、自己写入的记录。 */
function canGovernNode(actor, node) {
  if (actor.type === 'user' || actor.type === 'system') return true;
  if (actor.type !== 'agent') return false;
  const domain = domainOfNamespace(node?.namespace);
  if (domain !== `agent:${actor.agentId}`) return false;
  const provenance = isObject(node?.metadata?.provenance) ? node.metadata.provenance : {};
  return provenance.writerId === actor.agentId;
}

/** 更新：agent 只能更新自己域内、自己写入的记录。 */
function canUpdateNode(actor, node) {
  return canGovernNode(actor, node);
}

/**
 * 修正/替代权限：常规更新权限之外，Agent 可替代自己在可写域（如 user/default）
 * 写入的旧事实；不能替代其他 Agent 或 user/system 写入的记录。
 */
function canSupersedeNode(actor, node, domain) {
  if (canUpdateNode(actor, node)) return true;
  if (actor.type !== 'agent' || domain === 'system') return false;
  const provenance = isObject(node?.metadata?.provenance) ? node.metadata.provenance : {};
  if (provenance.writerType !== 'agent' || provenance.writerId !== actor.agentId) return false;
  if (domain === 'user' && provenance.confirmation !== 'explicit') return false;
  return true;
}

function factExtras(raw, index) {
  const confidence = optionalConfidence(raw.confidence, 'content.confidence', index);
  const source = optionalString(raw.source, 'content.source', index);
  return {
    ...(confidence !== undefined ? { confidence } : {}),
    ...(source !== undefined ? { source } : {}),
  };
}

function normalizeWriteContent(kind, raw, index) {
  if (!isObject(raw)) throw validationError(index, 'content', 'content 必须是非空对象');
  if (byteSize(raw) > MAX_CONTENT_BYTES) {
    throw new CapabilityError(413, 'payload_too_large', `content 超过 ${MAX_CONTENT_BYTES} 字节`, { index });
  }
  switch (kind) {
    case 'fact':
      return {
        nodeType: 'fact',
        content: {
          subject: nonEmptyString(raw.subject, 'content.subject', index),
          predicate: nonEmptyString(raw.predicate, 'content.predicate', index),
          object: nonEmptyString(raw.object, 'content.object', index),
          ...factExtras(raw, index),
        },
        tags: [],
      };
    case 'preference':
      return {
        nodeType: 'fact',
        content: {
          subject: nonEmptyString(raw.entity, 'content.entity', index),
          predicate: nonEmptyString(raw.preferenceType, 'content.preferenceType', index),
          object: nonEmptyString(raw.value, 'content.value', index),
          ...factExtras(raw, index),
        },
        tags: ['preference'],
      };
    case 'observation':
      // 与公共 memory_write 一致：observation 是 episode（episodeType=observation），不是 fact。
      return {
        nodeType: 'episode',
        content: {
          episodeType: 'observation',
          content: nonEmptyString(raw.content, 'content.content', index),
        },
        tags: [],
      };
    case 'episode': {
      const episodeType = nonEmptyString(raw.episodeType, 'content.episodeType', index);
      if (!EPISODE_KINDS.has(episodeType)) {
        throw validationError(index, 'content.episodeType', 'episodeType 非法');
      }
      const content = {
        episodeType,
        content: nonEmptyString(raw.content, 'content.content', index),
      };
      const title = optionalString(raw.title, 'content.title', index, 512);
      if (title !== undefined) content.title = title;
      const startTime = optionalNumber(raw.startTime, 'content.startTime', index);
      const endTime = optionalNumber(raw.endTime, 'content.endTime', index);
      if (startTime !== undefined) content.startTime = startTime;
      if (endTime !== undefined) content.endTime = endTime;
      const context = optionalString(raw.context, 'content.context', index, 512);
      if (context !== undefined) content.context = context;
      return { nodeType: 'episode', content, tags: [] };
    }
    case 'skill': {
      const content = {
        name: nonEmptyString(raw.name, 'content.name', index),
        description: nonEmptyString(raw.description, 'content.description', index),
        category: nonEmptyString(raw.category, 'content.category', index),
      };
      for (const field of ['steps', 'commands', 'toolReferences', 'prerequisites', 'relatedEntities']) {
        const value = stringArray(raw[field], `content.${field}`, index, { maxItems: 64, maxChars: 1024 });
        if (value !== undefined) content[field] = value;
      }
      return { nodeType: 'skill', content, tags: [] };
    }
    case 'entity': {
      const entityType = nonEmptyString(raw.entityType, 'content.entityType', index);
      if (!ENTITY_KINDS.has(entityType)) throw validationError(index, 'content.entityType', 'entityType 非法');
      const content = {
        entityType,
        name: nonEmptyString(raw.name, 'content.name', index),
      };
      const description = optionalString(raw.description, 'content.description', index, 4096);
      if (description !== undefined) content.description = description;
      if (raw.properties !== undefined && raw.properties !== null) {
        if (!isObject(raw.properties)) throw validationError(index, 'content.properties', 'properties 必须是对象');
        if (byteSize(raw.properties) > MAX_JSON_FIELD_BYTES) {
          throw validationError(index, 'content.properties', `properties 超过 ${MAX_JSON_FIELD_BYTES} 字节`);
        }
        content.properties = jsonClone(raw.properties);
      }
      return { nodeType: 'entity', content, tags: [] };
    }
    default:
      throw validationError(index, 'kind', 'kind 非法');
  }
}

/** 更新时对合并后的节点内容重新按 kind 校验（只保留已知字段）。 */
function normalizeNodeContent(kind, nodeType, raw, index) {
  if (!isObject(raw)) throw validationError(index, 'patch.content', 'content 必须是对象');
  if (byteSize(raw) > MAX_CONTENT_BYTES) {
    throw new CapabilityError(413, 'payload_too_large', `content 超过 ${MAX_CONTENT_BYTES} 字节`, { index });
  }
  if (kind === 'observation' && nodeType === 'episode') {
    const episodeType = nonEmptyString(raw.episodeType ?? 'observation', 'content.episodeType', index);
    if (!EPISODE_KINDS.has(episodeType)) throw validationError(index, 'content.episodeType', 'episodeType 非法');
    return {
      episodeType,
      content: nonEmptyString(raw.content, 'content.content', index),
      ...(optionalString(raw.title, 'content.title', index, 512) !== undefined
        ? { title: optionalString(raw.title, 'content.title', index, 512) }
        : {}),
      ...(optionalNumber(raw.startTime, 'content.startTime', index) !== undefined
        ? { startTime: optionalNumber(raw.startTime, 'content.startTime', index) }
        : {}),
      ...(optionalNumber(raw.endTime, 'content.endTime', index) !== undefined
        ? { endTime: optionalNumber(raw.endTime, 'content.endTime', index) }
        : {}),
      ...(optionalString(raw.context, 'content.context', index, 512) !== undefined
        ? { context: optionalString(raw.context, 'content.context', index, 512) }
        : {}),
    };
  }
  if (kind === 'observation') {
    return { content: nonEmptyString(raw.content, 'content.content', index) };
  }
  if (kind === 'fact' || kind === 'preference') {
    return {
      subject: nonEmptyString(raw.subject, 'content.subject', index),
      predicate: nonEmptyString(raw.predicate, 'content.predicate', index),
      object: nonEmptyString(raw.object, 'content.object', index),
      ...factExtras(raw, index),
    };
  }
  if (kind === 'episode') {
    const episodeType = nonEmptyString(raw.episodeType, 'content.episodeType', index);
    if (!EPISODE_KINDS.has(episodeType)) throw validationError(index, 'content.episodeType', 'episodeType 非法');
    return {
      episodeType,
      content: nonEmptyString(raw.content, 'content.content', index),
      ...(optionalString(raw.title, 'content.title', index, 512) !== undefined
        ? { title: optionalString(raw.title, 'content.title', index, 512) }
        : {}),
      ...(optionalNumber(raw.startTime, 'content.startTime', index) !== undefined
        ? { startTime: optionalNumber(raw.startTime, 'content.startTime', index) }
        : {}),
      ...(optionalNumber(raw.endTime, 'content.endTime', index) !== undefined
        ? { endTime: optionalNumber(raw.endTime, 'content.endTime', index) }
        : {}),
      ...(optionalString(raw.context, 'content.context', index, 512) !== undefined
        ? { context: optionalString(raw.context, 'content.context', index, 512) }
        : {}),
    };
  }
  if (kind === 'skill') {
    const content = {
      name: nonEmptyString(raw.name, 'content.name', index),
      description: nonEmptyString(raw.description, 'content.description', index),
      category: nonEmptyString(raw.category, 'content.category', index),
    };
    for (const field of ['steps', 'commands', 'toolReferences', 'prerequisites', 'relatedEntities']) {
      const value = stringArray(raw[field], `content.${field}`, index, { maxItems: 64, maxChars: 1024 });
      if (value !== undefined) content[field] = value;
    }
    return content;
  }
  if (kind === 'entity') {
    const entityType = nonEmptyString(raw.entityType, 'content.entityType', index);
    if (!ENTITY_KINDS.has(entityType)) throw validationError(index, 'content.entityType', 'entityType 非法');
    const content = {
      entityType,
      name: nonEmptyString(raw.name, 'content.name', index),
    };
    const description = optionalString(raw.description, 'content.description', index, 4096);
    if (description !== undefined) content.description = description;
    if (raw.properties !== undefined && raw.properties !== null) {
      if (!isObject(raw.properties)) throw validationError(index, 'content.properties', 'properties 必须是对象');
      if (byteSize(raw.properties) > MAX_JSON_FIELD_BYTES) {
        throw validationError(index, 'content.properties', `properties 超过 ${MAX_JSON_FIELD_BYTES} 字节`);
      }
      content.properties = jsonClone(raw.properties);
    }
    return content;
  }
  throw validationError(index, 'kind', '节点类型不支持更新');
}

function ownerMismatchError(index, domain, expected, actual) {
  return new CapabilityError(400, 'owner_mismatch', '客户端 owner 与服务端推导不一致', {
    index,
    domain,
    expected,
    actual,
  });
}

function contentHashFor(kind, content, validFrom) {
  // observation 的节点正文已从 fact {content} 迁到 episode {episodeType, content}；
  // hash 仍只取语义正文，保证升级前后同一 observation 仍按内容去重。
  const hashContent = kind === 'observation' && isObject(content)
    ? { content: content.content }
    : content;
  return `sha256:${sha256Hex(canonicalJson({
    kind,
    content: hashContent,
    ...(validFrom !== undefined ? { validFrom } : {}),
  }))}`;
}

/** incoming canonical key 只取 name + properties.aliases/alias/entityKey，不改写原始 content。 */
function canonicalEntityKeys(content) {
  const properties = isObject(content?.properties) ? content.properties : {};
  const raw = [content?.name, properties.aliases, properties.alias, properties.entityKey];
  const keys = [];
  for (const value of raw) {
    for (const entry of Array.isArray(value) ? value : [value]) {
      const key = normalizeEntityKey(entry);
      if (key.length > 0 && !keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}

function dedupeKey(prefix, domain, value) {
  return `${prefix}\u0000${domain}\u0000${value}`;
}

/**
 * contentHash 只索引“当前仍可等价复用”的记录：
 * - 墓碑 / 内部对象不参与；
 * - lifecycleState 只接受 active/缺省（superseded/retired/merged 不能再 NOOP 到旧记录）；
 * - fact 的 validTo 必须仍晚于当前时间（过期事实再写应创建新 active）。
 *
 * clientItemId 不走此判定：重放仍要返回原记录 id（包含已 superseded/过期的旧记录）。
 */
function isActiveContentHashNode(node, now) {
  if (!node || node.deletedAt || isInternalNode(node)) return false;
  const metadata = isObject(node.metadata) ? node.metadata : {};
  const lifecycleState = metadata.lifecycleState;
  if (typeof lifecycleState === 'string' && lifecycleState !== 'active') return false;
  // base/0.2 形状可能只有 supersededBy/retiredAt，没有 lifecycleState。
  if (typeof metadata.supersededBy === 'string' || typeof metadata.retiredAt === 'number') return false;
  if (node.type === 'fact') {
    const validTo = typeof node.validTo === 'number' ? node.validTo : OPEN_VALID_TO;
    if (validTo <= now) return false;
  }
  return true;
}

/** P1b-2-1：lifecycle inactive（含 base/0.2 legacy supersededBy/retiredAt）。 */
function isLifecycleInactiveNode(node) {
  const metadata = isObject(node?.metadata) ? node.metadata : {};
  const lifecycleState = metadata.lifecycleState;
  if (typeof lifecycleState === 'string' && lifecycleState !== 'active') return true;
  return typeof metadata.supersededBy === 'string' || typeof metadata.retiredAt === 'number';
}

/** 视图投影：显式 lifecycleState 优先；legacy 形状按 retiredAt/supersededBy 合成。 */
function lifecycleStateOf(metadata) {
  const value = isObject(metadata) ? metadata.lifecycleState : undefined;
  if (typeof value === 'string' && value.length > 0) return value;
  if (typeof metadata?.retiredAt === 'number') return 'retired';
  if (typeof metadata?.supersededBy === 'string') return 'superseded';
  return 'active';
}

async function buildDedupeIndex(app, domain = null) {
  const index = { client: new Map(), hash: new Map() };
  const now = Date.now();
  const nodes = domain === null ? await listAllNodes(app) : await listDomainNodes(app, domain);
  for (const node of nodes) {
    // 墓碑不参与去重；归档仍视为已存在（避免重复创建后又出现两条）。
    if (!node || node.deletedAt || isInternalNode(node)) continue;
    const metadata = isObject(node.metadata) ? node.metadata : {};
    const domain = domainOfNamespace(node.namespace);
    if (typeof metadata.clientItemId === 'string') {
      index.client.set(dedupeKey('client', domain, metadata.clientItemId), node);
    }
    if (typeof metadata.contentHash === 'string' && isActiveContentHashNode(node, now)) {
      index.hash.set(dedupeKey('hash', domain, metadata.contentHash), node);
    }
  }
  return index;
}

/** 只维护当前请求内的 exact 映射；canonical NOOP 不得把新 client/hash 持久绑定到 survivor。 */
function rememberRequestDedupe(dedupe, item, node) {
  if (item.clientItemId !== undefined) {
    dedupe.client.set(dedupeKey('client', item.domain, item.clientItemId), node);
  }
  dedupe.hash.set(dedupeKey('hash', item.domain, item.contentHash), node);
}

function recordWriteResult(status, node, item, owner, superseded = []) {
  return {
    ...(item.clientItemId !== undefined ? { clientItemId: item.clientItemId } : {}),
    status,
    id: node.id,
    type: node.type,
    kind: item.kind,
    domain: item.domain,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    ...(status === 'duplicate' ? { duplicate: true } : {}),
    ...(superseded.length > 0 ? { superseded } : {}),
  };
}

async function listNodesOfType(app, type) {
  try {
    if (app?.graph && typeof app.graph.listNodes === 'function') {
      return await app.graph.listNodes({ type });
    }
  } catch {
    // fall through
  }
  return (await listAllNodes(app)).filter((node) => node?.type === type);
}

function internalObjectMetadata(node) {
  return isObject(node?.metadata?.internalObject) ? node.metadata.internalObject : {};
}

function internalObjectRevision(node) {
  const value = internalObjectMetadata(node).revision ?? (isObject(node?.content) ? node.content.revision : undefined);
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function compareInternalObjectNodes(a, b) {
  if (internalObjectRevision(a) !== internalObjectRevision(b)) {
    return internalObjectRevision(b) - internalObjectRevision(a);
  }
  if ((b.updatedAt ?? 0) !== (a.updatedAt ?? 0)) return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  return String(b.id).localeCompare(String(a.id));
}

function checkpointState(node) {
  const content = isObject(node?.content) ? node.content : {};
  return isObject(content.state) ? content.state : {};
}

function checkpointSchema(node) {
  const state = checkpointState(node);
  return state.schema === 2 ? 2 : 1;
}

function isV2CheckpointNode(node) {
  const domain = domainOfNamespace(node?.namespace);
  return node?.type === 'context_checkpoint'
    && isInternalNode(node)
    && (domain === 'default' || (domain.startsWith('task:') && !domain.startsWith('__')));
}

function checkpointAgentId(node) {
  const content = isObject(node?.content) ? node.content : {};
  const internalObject = internalObjectMetadata(node);
  if (typeof content.agentId === 'string') return content.agentId;
  if (typeof internalObject.agentId === 'string') return internalObject.agentId;
  return null;
}

function checkpointThreadId(node) {
  const content = isObject(node?.content) ? node.content : {};
  const internalObject = internalObjectMetadata(node);
  const state = checkpointState(node);
  if (typeof content.threadId === 'string') return content.threadId;
  if (isObject(state.task) && typeof state.task.threadId === 'string') return state.task.threadId;
  if (typeof internalObject.threadId === 'string') return internalObject.threadId;
  const domain = domainOfNamespace(node?.namespace);
  return domain.startsWith('task:') ? domain.slice('task:'.length) : null;
}

function checkpointMatches(node, agentId, threadId, domain = null) {
  if (!isV2CheckpointNode(node) || checkpointThreadId(node) !== threadId) return false;
  const nodeDomain = domainOfNamespace(node?.namespace);
  if (domain !== null && nodeDomain !== domain) return false;
  if (nodeDomain.startsWith('task:')) return true;
  return checkpointAgentId(node) === agentId;
}

async function currentSelfRecord(app, agentId) {
  const nodes = await listNodesOfType(app, 'self_record');
  return nodes
    .filter((node) => !node.deletedAt
      && isInternalNode(node)
      && internalObjectKind(node) === 'self_record'
      && domainOfNamespace(node.namespace) === `agent:${agentId}`)
    .sort(compareInternalObjectNodes)[0] ?? null;
}

function checkpointRevisionKey(node) {
  const domain = domainOfNamespace(node?.namespace);
  if (domain.startsWith('task:')) return `task:${domain}`;
  return `default:${checkpointAgentId(node) ?? ''}:${checkpointThreadId(node) ?? ''}`;
}

async function checkpointRevisions(app, { agentId, threadId, domain = null } = {}) {
  const nodes = await listNodesOfType(app, 'context_checkpoint');
  // 包含墓碑：revision high-water 不得因过期维护删除最新 revision 而回退。
  return nodes.filter((node) => checkpointMatches(node, agentId, threadId, domain));
}

async function currentCheckpoint(app, { agentId, threadId, domain = null } = {}) {
  const matches = await checkpointRevisions(app, { agentId, threadId, domain });
  if (matches.length === 0) return null;
  const keyed = new Map();
  for (const node of matches) {
    const key = checkpointRevisionKey(node);
    const existing = keyed.get(key);
    if (!existing || compareInternalObjectNodes(node, existing) < 0) keyed.set(key, node);
  }
  return [...keyed.values()].sort(compareInternalObjectNodes)[0] ?? null;
}

async function highestCheckpointRevision(app, { agentId, threadId, domain = null } = {}) {
  const matches = await checkpointRevisions(app, { agentId, threadId, domain });
  let highest = 0;
  for (const node of matches) {
    const revision = internalObjectRevision(node);
    if (typeof revision === 'number' && revision > highest) highest = revision;
  }
  return highest;
}

async function allCheckpoints(app, agentId, threadId = null, { includeDeleted = false } = {}) {
  const nodes = await listNodesOfType(app, 'context_checkpoint');
  return nodes.filter((node) => {
    if ((!includeDeleted && node.deletedAt) || !isV2CheckpointNode(node)) return false;
    const domain = domainOfNamespace(node.namespace);
    if (domain.startsWith('task:')) {
      if (threadId !== null && checkpointThreadId(node) !== threadId) return false;
      return true;
    }
    if (checkpointAgentId(node) !== agentId) return false;
    if (threadId !== null && checkpointThreadId(node) !== threadId) return false;
    return checkpointThreadId(node) !== null;
  });
}

function checkpointExpired(node, now = Date.now()) {
  const content = isObject(node?.content) ? node.content : {};
  return typeof content.expiresAt === 'number' && content.expiresAt > 0 && content.expiresAt < now;
}

async function isCompactStale(app, node) {
  const content = isObject(node?.content) ? node.content : {};
  const sourceIds = Array.isArray(content.sourceIds) ? content.sourceIds : [];
  const sourceHashes = Array.isArray(content.sourceHashes) ? content.sourceHashes : [];
  for (let index = 0; index < sourceIds.length; index += 1) {
    const source = await app?.graph?.getNode?.(sourceIds[index]);
    if (!source || source.deletedAt) return true;
    const expected = sourceHashes[index];
    if (typeof expected === 'string' && expected.length > 0) {
      const actual = `sha256:${sha256Hex(canonicalJson(source.content ?? null))}`;
      if (actual !== expected) return true;
    } else if ((source.updatedAt ?? 0) > (node.createdAt ?? 0)) {
      return true;
    }
  }
  return false;
}

/** capability 侧确定性摘要：用于离线 deferred compact 恢复，禁止占位摘要落图。 */
function compactSourceText(node) {
  const content = isObject(node?.content) ? node.content : {};
  switch (node?.type) {
    case 'fact':
    case 'preference': {
      const subject = typeof content.subject === 'string' ? content.subject : '';
      const predicate = typeof content.predicate === 'string' ? content.predicate : '';
      const object = typeof content.object === 'string' ? content.object : '';
      if (subject && predicate && object) return `${subject} ${predicate} ${object}`.trim();
      break;
    }
    case 'episode':
      if (typeof content.title === 'string' && content.title.trim()) return content.title.trim();
      break;
    case 'skill':
    case 'entity':
      if (typeof content.name === 'string' && content.name.trim()) {
        const description = typeof content.description === 'string' ? content.description.trim() : '';
        return description ? `${content.name.trim()}：${description}` : content.name.trim();
      }
      break;
    default:
      break;
  }
  if (typeof content.content === 'string' && content.content.trim()) return content.content.trim();
  if (typeof content.description === 'string' && content.description.trim()) return content.description.trim();
  if (typeof content.summary === 'string' && content.summary.trim()) return content.summary.trim();
  if (Object.keys(content).length === 0) return '';
  try {
    const serialized = JSON.stringify(content);
    return serialized === '{}' ? '' : serialized;
  } catch {
    return '';
  }
}

function truncateUtf8(value, maxBytes) {
  const text = String(value ?? '');
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) low = mid;
    else high = mid - 1;
  }
  let cut = Math.max(0, low);
  // 避免把代理对切成半个字符。
  if (cut > 0 && /[\uD800-\uDBFF]/.test(text[cut - 1])) cut -= 1;
  const suffix = cut > 0 ? '…' : '';
  while (cut > 0 && Buffer.byteLength(`${text.slice(0, cut)}${suffix}`, 'utf8') > maxBytes) cut -= 1;
  return { text: `${text.slice(0, cut)}${suffix}`, truncated: true };
}

function buildCompactSummaryFromNodes(nodes, strategy = 'summary') {
  const sorted = [...nodes].sort((a, b) => String(a.id ?? '').localeCompare(String(b.id ?? '')));
  const lines = [];
  const seen = new Set();
  const kinds = new Map();
  for (const node of sorted) {
    const type = typeof node.type === 'string' ? node.type : 'record';
    kinds.set(type, (kinds.get(type) ?? 0) + 1);
    const text = compactSourceText(node).replace(/\s+/g, ' ').trim().slice(0, 240);
    if (!text) continue;
    if (strategy === 'dedupe') {
      const key = text.toLocaleLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
    }
    lines.push(`- [${type}] ${text}`);
  }
  const kindSummary = [...kinds.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([kind, count]) => `${kind}:${count}`)
    .join(' ');
  const header = `Compact · ${sorted.length} records${kindSummary ? ` · ${kindSummary}` : ''}`;
  const rawSummary = lines.length > 0 ? `${header}\n${lines.join('\n')}` : header;
  const summary = truncateUtf8(rawSummary, MAX_COMPACT_SUMMARY_BYTES).text;
  return {
    summary,
    tokenCount: Math.max(1, Math.ceil([...summary].length / 4)),
  };
}

export function requestIdOf(req) {
  const incoming = req?.headers?.['x-request-id'];
  return typeof incoming === 'string' && REQUEST_ID_RE.test(incoming) ? incoming : `req_${randomUUID()}`;
}

export function hostIdForHome(home) {
  return `h_${createHash('sha256').update(String(home ?? '')).digest('hex').slice(0, 16)}`;
}

function parseActor(value) {
  if (!isObject(value)) {
    throw new CapabilityError(400, 'invalid_request', '缺少 actor');
  }
  if (value.type === 'agent') {
    const agentId = typeof value.agentId === 'string' ? value.agentId.trim() : '';
    if (agentId === '') throw new CapabilityError(400, 'invalid_request', 'actor.type=agent 需要 agentId');
    if (!isValidAgentId(agentId)) throw new CapabilityError(400, 'invalid_agent_id', 'agentId 格式非法');
    return {
      type: 'agent',
      agentId,
      ...(typeof value.displayName === 'string' && value.displayName.length > 0
        ? { displayName: value.displayName.slice(0, 128) }
        : {}),
    };
  }
  if (value.type === 'user') {
    return {
      type: 'user',
      ...(typeof value.userId === 'string' && /^u_[A-Za-z0-9._:-]{1,128}$/.test(value.userId)
        ? { userId: value.userId }
        : {}),
      ...(typeof value.displayName === 'string' && value.displayName.length > 0
        ? { displayName: value.displayName.slice(0, 128) }
        : {}),
    };
  }
  if (value.type === 'system') return { type: 'system' };
  throw new CapabilityError(400, 'invalid_request', 'actor.type 必须是 agent | user | system');
}

function actorFromQuery(url) {
  const raw = url?.searchParams?.get('actor');
  if (typeof raw === 'string' && raw.length > 0) {
    if (raw === 'user' || raw === 'system') return { type: raw };
    if (raw.startsWith('agent:')) return { type: 'agent', agentId: raw.slice('agent:'.length) };
    try {
      return JSON.parse(raw);
    } catch {
      throw new CapabilityError(400, 'invalid_request', 'actor 必须是 JSON 对象或 agentId');
    }
  }
  const agentId = url?.searchParams?.get('agentId');
  if (typeof agentId === 'string' && agentId.length > 0) return { type: 'agent', agentId };
  throw new CapabilityError(400, 'invalid_request', '缺少 actor');
}

function parseThreadId(value) {
  if (!hasValue(value)) return null;
  if (typeof value !== 'string' || !THREAD_ID_RE.test(value)) {
    throw new CapabilityError(400, 'invalid_thread_id', 'threadId 格式非法');
  }
  return value;
}

function parseTypes(value) {
  if (!hasValue(value)) return [...DEFAULT_TYPES];
  if (!Array.isArray(value) || value.length === 0) {
    throw new CapabilityError(400, 'invalid_request', 'types 必须是非空数组');
  }
  const out = [];
  for (const type of value) {
    if (typeof type !== 'string' || !ALLOWED_TYPES.has(type)) {
      throw new CapabilityError(400, 'invalid_request', 'types 含未知类型');
    }
    if (!out.includes(type)) out.push(type);
  }
  return out;
}

function parseFilters(value) {
  if (!hasValue(value)) return undefined;
  if (!isObject(value)) throw new CapabilityError(400, 'invalid_request', 'filters 必须是对象');
  const out = {};
  if (Array.isArray(value.tags)) {
    if (value.tags.length > MAX_TAGS) {
      throw new CapabilityError(400, 'invalid_request', `tags 最多 ${MAX_TAGS} 个`);
    }
    if (value.tags.some((tag) => typeof tag !== 'string' || tag.length === 0 || tag.length > MAX_TAG_CHARS)) {
      throw new CapabilityError(400, 'invalid_request', `每个 tag 需为 1–${MAX_TAG_CHARS} 字符`);
    }
    if (value.tags.length > 0) out.tags = [...value.tags];
  }
  if (typeof value.createdAfter === 'number' && Number.isFinite(value.createdAfter)) out.createdAfter = value.createdAfter;
  if (typeof value.createdBefore === 'number' && Number.isFinite(value.createdBefore)) out.createdBefore = value.createdBefore;
  if (typeof value.entity === 'string' && value.entity.length > 0) out.entity = value.entity;
  if (typeof value.minConfidence === 'number' && Number.isFinite(value.minConfidence)) {
    out.minConfidence = Math.min(Math.max(value.minConfidence, 0), 1);
  }
  // 显式 domains 是唯一域入口；忽略 filters.namespace，避免绕过域过滤。
  return Object.keys(out).length > 0 ? out : undefined;
}

function clampLimit(value, fallback = DEFAULT_LIMIT) {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(Math.max(n, 1), MAX_LIMIT);
}

function clampOffset(value) {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 0;
  return Math.max(n, 0);
}

/** 可选 asOf：只接受有限数字；缺省/非法不写入请求（读路径回落当前时间）。 */
function parseAsOf(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clampDepth(value) {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : 2;
  return Math.min(Math.max(n, 0), MAX_DEPTH);
}

function subscriptionView(config) {
  const raw = Array.isArray(config?.sync?.namespaces)
    ? config.sync.namespaces.filter((ns) => typeof ns === 'string' && ns.length > 0 && ns !== '__policy__')
    : [];
  const namespaces = [...new Set(raw)];
  return { mode: namespaces.length === 0 ? 'all' : 'list', namespaces };
}

function defaultDomainsFor(endpoint, actor, threadId) {
  const domains = ['user'];
  if (actor.type === 'agent') domains.push(`agent:${actor.agentId}`);
  domains.push('default');
  if (endpoint === 'skills') {
    domains.push('shared');
  } else if (threadId) {
    domains.push(`task:${threadId}`);
  }
  return domains;
}

async function listAllNodes(app) {
  try {
    const storage = app?.storage;
    if (storage && typeof storage.listNodes === 'function') {
      return await storage.listNodes();
    }
  } catch {
    // fall through
  }
  try {
    if (app?.graph && typeof app.graph.listNodes === 'function') {
      return await app.graph.listNodes({});
    }
  } catch {
    // fall through
  }
  return [];
}

/** canonical 锁内 fresh exact 只读取当前 domain；读取失败必须向上传递，不能退化成 stale miss。 */
async function listDomainNodes(app, domain) {
  if (app?.storage && typeof app.storage.listNodes === 'function') {
    return app.storage.listNodes({ namespace: domain });
  }
  if (app?.graph && typeof app.graph.listNodes === 'function') {
    return app.graph.listNodes({ namespace: domain });
  }
  throw new Error('domain node listing unavailable');
}

async function knownDomainsFor(app, _config, actor, threadId, currentService = null) {
  const known = new Set(['user', 'default', 'shared', 'system']);
  if (actor?.type === 'agent') known.add(`agent:${actor.agentId}`);
  if (threadId) known.add(`task:${threadId}`);
  try {
    if (app && typeof app.getNamespaceDirectory === 'function') {
      for (const ns of await app.getNamespaceDirectory()) {
        const domain = normalizeDomain(ns);
        if (domain) known.add(domain);
      }
      return known;
    }
  } catch {
    // fall through to unified stats
  }
  try {
    if (currentService && typeof currentService.stats === 'function') {
      const stats = await currentService.stats();
      for (const entry of Array.isArray(stats?.domains) ? stats.domains : []) {
        const domain = normalizeDomain(entry?.domain);
        if (domain) known.add(domain);
      }
    }
  } catch {
    // 统计不可用时只保留内建域；不另造第二套扫描。
  }
  return known;
}

function isBuiltinDomain(domain, actor, threadId) {
  if (RESERVED_DOMAINS.has(domain)) return true;
  if (actor?.type === 'agent' && domain === `agent:${actor.agentId}`) return true;
  if (threadId && domain === `task:${threadId}`) return true;
  return false;
}

async function resolveDomains({
  requested,
  endpoint,
  actor,
  threadId,
  strictDomains,
  app,
  config,
  service,
}) {
  if (hasValue(requested) && !Array.isArray(requested)) {
    throw new CapabilityError(400, 'invalid_request', 'domains 必须是字符串数组');
  }
  const explicit = Array.isArray(requested) && requested.length > 0;
  if (explicit && requested.length > MAX_DOMAINS) {
    throw new CapabilityError(400, 'invalid_request', `domains 最多 ${MAX_DOMAINS} 个`);
  }

  const candidates = explicit
    ? requested.map((value) => {
      if (typeof value !== 'string') throw new CapabilityError(400, 'domain_invalid', 'domains 含非字符串');
      const domain = normalizeDomain(value);
      if (!domain) throw new CapabilityError(400, 'domain_invalid', 'domains 含非法域', { domain: value });
      return domain;
    })
    : defaultDomainsFor(endpoint, actor, threadId);

  const known = explicit
    ? await knownDomainsFor(app, config, actor, threadId, service)
    : null;
  const allowed = [];
  const warnings = [];
  for (const domain of candidates) {
    if (allowed.includes(domain)) continue;
    const available = known === null || known.has(domain) || isBuiltinDomain(domain, actor, threadId);
    if (!available) {
      if (strictDomains) {
        throw new CapabilityError(403, 'domain_read_forbidden', '域在本机不可用', { domain });
      }
      warnings.push({ code: 'domain_unavailable', domain, message: `域 ${domain} 本机不可用，已跳过` });
      continue;
    }
    allowed.push(domain);
  }
  return { domains: allowed, warnings, explicit };
}

function normalizeValidTo(value) {
  return typeof value === 'number' && value !== 9999999999999 ? value : null;
}

function kindOf(node, memory) {
  if (node) return semanticKindOf(node);
  return semanticKindOf({
    type: memory?.type ?? 'unknown',
    content: {},
    tags: Array.isArray(memory?.metadata?.tags) ? memory.metadata.tags : [],
    metadata: {},
  });
}

function renderNodeText(node) {
  const content = node?.content;
  if (typeof content === 'string') return content;
  if (!isObject(content)) return '';
  if (node?.type === 'fact') {
    const { subject, predicate, object } = content;
    if (typeof subject === 'string' && typeof predicate === 'string' && typeof object === 'string') {
      return `${subject} ${predicate} ${object}`;
    }
  }
  if (typeof content.content === 'string') return content.content;
  if (typeof content.name === 'string') return content.name;
  if (typeof content.title === 'string') return content.title;
  if (typeof content.summary === 'string') return content.summary;
  try {
    return JSON.stringify(content);
  } catch {
    return '';
  }
}

function legacyWhy(memory) {
  // 0.3 及更早的展示语义：有 score 就当作 vector+keyword，否则 keyword。
  // 旧 core/外部调用方没有 retrievalProvenance，必须保留这一兼容行为。
  return typeof memory?.relevance === 'number' ? 'vector+keyword' : 'keyword';
}

function retrievalWhy(memory) {
  const sources = Array.isArray(memory?.provenance?.sources)
    ? memory.provenance.sources.filter((source) => typeof source === 'string' && source.length > 0)
    : [];
  // 只有真实 retrievalProvenance.sources 存在时才使用新的通道判断；
  // 缺失/空数组回退旧展示语义，避免旧 core/外部调用方看到 why 突然变化。
  if (sources.length === 0) return legacyWhy(memory);
  if (sources.includes('vector')) return 'vector+keyword';
  if (sources.includes('lexical')) return 'keyword';
  if (sources.includes('graph')) return 'graph';
  // 未知来源不伪造通道；仍按旧 score 语义给出保守提示。
  return legacyWhy(memory);
}

function recordView(memory, node, { userId = 'user', withScore = false, detailAvailability = null } = {}) {
  const domain = domainOfNamespace(node?.namespace ?? memory?.metadata?.namespace);
  const owner = deriveOwner(domain, { userId });
  const metadata = isObject(node?.metadata) ? node.metadata : {};
  const id = memory?.id ?? node?.id;
  const text = typeof memory?.content === 'string' ? memory.content : renderNodeText(node);
  const content = isObject(node?.content) ? node.content : { content: text };
  const tags = Array.isArray(node?.tags)
    ? node.tags
    : Array.isArray(memory?.metadata?.tags)
      ? memory.metadata.tags
      : [];
  const view = {
    id,
    type: node?.type ?? memory?.type ?? 'unknown',
    kind: kindOf(node, memory),
    domain,
    namespace: domain,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    provenance: buildProvenance(metadata, domain, owner, node),
    ...(isObject(memory?.provenance) ? { retrievalProvenance: memory.provenance } : {}),
    content,
    text,
    tags,
    validFrom: node?.validFrom ?? memory?.metadata?.validFrom ?? null,
    validTo: normalizeValidTo(node?.validTo ?? memory?.metadata?.validTo),
    ...(typeof metadata.supersededBy === 'string' ? { supersededBy: metadata.supersededBy } : {}),
    ...(typeof metadata.supersededAt === 'number' ? { supersededAt: metadata.supersededAt } : {}),
    lifecycleState: lifecycleStateOf(metadata),
    ...(typeof metadata.retiredAt === 'number' ? { retiredAt: metadata.retiredAt } : {}),
    createdAt: node?.createdAt ?? memory?.metadata?.createdAt ?? null,
    updatedAt: node?.updatedAt ?? node?.createdAt ?? memory?.metadata?.createdAt ?? null,
    // 详情是否存在是派生状态：新运行时批量查 DetailRecord；旧运行时保留 metadata 兼容。
    detailAvailable: detailAvailability !== null
      ? detailAvailability.get(id) === true
      : metadata.detailAvailable !== false,
    legacy: !isObject(metadata.provenance),
    ...((memory?.conflict ?? node?.conflict) ? { conflict: memory?.conflict ?? node?.conflict } : {}),
    ...((memory?.conflictState ?? node?.conflictState) ? { conflictState: memory?.conflictState ?? node?.conflictState, conflictUnverified: (memory?.conflictUnverified ?? node?.conflictUnverified) === true, conflictId: memory?.conflictId ?? node?.conflictId ?? null } : {}),
  };
  if (withScore) {
    if (typeof memory?.relevance === 'number') view.score = memory.relevance;
    // why 只是展示提示；真实通道必须看 retrievalProvenance。lexical-only 命中
    // 不得再被伪标成 vector+keyword，graph-only 也不冒充 keyword。
    view.why = retrievalWhy(memory);
  }
  return view;
}

function nodeView(node, { userId = 'user', detailAvailability = null } = {}) {
  return recordView(null, node, { userId, detailAvailability });
}

/**
 * 批量派生记录/节点的 `detailAvailable`。
 *
 * 新 MemoryService 一次扫描详情并返回 Map；旧运行时返回 null，
 * 由 recordView 回退到 metadata（不产生 N+1 查询）。
 */
async function detailAvailabilityFor(currentService, ids, { now = Date.now() } = {}) {
  if (!currentService || typeof currentService.detailAvailabilityForRecords !== 'function') return null;
  const unique = [...new Set((Array.isArray(ids) ? ids : [])
    .filter((id) => typeof id === 'string' && id.length > 0))];
  if (unique.length === 0) return new Map();
  return currentService.detailAvailabilityForRecords(unique, { now });
}

async function loadNode(app, id, cache) {
  if (!cache) return null;
  if (cache.has(id)) return cache.get(id);
  let node = null;
  try {
    if (app?.graph && typeof app.graph.getNode === 'function') {
      node = await app.graph.getNode(id);
    }
  } catch {
    node = null;
  }
  cache.set(id, node);
  return node;
}

function internalObjectKind(node) {
  const metadata = isObject(node?.metadata) ? node.metadata : {};
  const internalObject = isObject(metadata.internalObject) ? metadata.internalObject : {};
  if (typeof internalObject.kind === 'string') return internalObject.kind;
  return node?.type ?? null;
}

// ---------- 内部对象视图（compact / self_record / context_checkpoint） ----------

function internalProvenance(node, domain, userId) {
  const metadata = isObject(node?.metadata) ? node.metadata : {};
  const owner = deriveOwner(domain, { userId });
  return buildProvenance(metadata, domain, owner, node);
}

function compactObjectView(node, { userId = 'user', stale = false } = {}) {
  const domain = domainOfNamespace(node?.namespace);
  const content = isObject(node?.content) ? node.content : {};
  const owner = deriveOwner(domain, { userId });
  return {
    id: node.id,
    type: 'compact',
    kind: 'compact',
    domain,
    namespace: domain,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    internal: true,
    provenance: internalProvenance(node, domain, userId),
    summary: typeof content.summary === 'string' ? content.summary : '',
    sourceIds: Array.isArray(content.sourceIds) ? content.sourceIds : [],
    sourceHashes: Array.isArray(content.sourceHashes) ? content.sourceHashes : [],
    strategy: typeof content.strategy === 'string' ? content.strategy : 'summary',
    tokenCount: typeof content.tokenCount === 'number' ? content.tokenCount : null,
    ...(isObject(content.model) ? { model: content.model } : {}),
    stale,
    createdAt: node.createdAt ?? null,
    updatedAt: node.updatedAt ?? node.createdAt ?? null,
  };
}

function selfRecordView(node, { userId = 'user' } = {}) {
  const domain = domainOfNamespace(node?.namespace);
  const content = isObject(node?.content) ? node.content : {};
  const owner = deriveOwner(domain, { userId });
  const record = isObject(content.record)
    ? content.record
    : Object.fromEntries(Object.entries(content).filter(([key]) => key !== 'agentId' && key !== 'revision'));
  const internalObject = internalObjectMetadata(node);
  return {
    id: node.id,
    type: 'self_record',
    kind: 'self_record',
    domain,
    namespace: domain,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    internal: true,
    agentId: typeof content.agentId === 'string'
      ? content.agentId
      : typeof internalObject.agentId === 'string'
        ? internalObject.agentId
        : domain.startsWith('agent:') ? domain.slice('agent:'.length) : null,
    revision: internalObjectRevision(node),
    content: record,
    provenance: internalProvenance(node, domain, userId),
    createdAt: node.createdAt ?? null,
    updatedAt: node.updatedAt ?? node.createdAt ?? null,
  };
}

function checkpointObjectView(node, { userId = 'user' } = {}) {
  const domain = domainOfNamespace(node?.namespace);
  const content = isObject(node?.content) ? node.content : {};
  const owner = deriveOwner(domain, { userId });
  const internalObject = internalObjectMetadata(node);
  const threadId = typeof content.threadId === 'string'
    ? content.threadId
    : isObject(checkpointState(node).task) && typeof checkpointState(node).task.threadId === 'string'
      ? checkpointState(node).task.threadId
      : typeof internalObject.threadId === 'string'
        ? internalObject.threadId
        : domain.startsWith('task:') ? domain.slice('task:'.length) : null;
  const state = checkpointState(node);
  const schema = checkpointSchema(node);
  const contentMode = schema === 2
    ? (state.contentMode === 'summary_only' ? 'summary_only' : 'structured')
    : null;
  const structured = schema === 2 && contentMode === 'structured';
  const summary = typeof content.summary === 'string' ? content.summary : null;
  const summaryOnly = contentMode === 'summary_only';
  const legacy = schema !== 2;
  return {
    id: node.id,
    type: 'context_checkpoint',
    kind: 'context_checkpoint',
    domain,
    namespace: domain,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    internal: true,
    agentId: typeof content.agentId === 'string'
      ? content.agentId
      : typeof internalObject.agentId === 'string'
        ? internalObject.agentId
        : null,
    threadId,
    revision: internalObjectRevision(node),
    schema,
    state,
    contentMode,
    structured,
    legacy,
    degraded: summaryOnly || legacy,
    summary,
    recordIds: Array.isArray(content.recordIds) ? content.recordIds : [],
    detailIds: Array.isArray(content.detailIds) ? content.detailIds : [],
    lease: isObject(content.lease) ? content.lease : null,
    updatedBy: isObject(content.updatedBy) ? content.updatedBy : null,
    expiresAt: typeof content.expiresAt === 'number' ? content.expiresAt : 0,
    provenance: internalProvenance(node, domain, userId),
    createdAt: node.createdAt ?? null,
    updatedAt: node.updatedAt ?? node.createdAt ?? null,
  };
}

function checkpointWarnings(view) {
  const warnings = [];
  if (view?.contentMode === 'summary_only' && view?.summary === null) warnings.push('summary_unavailable');
  if (view?.contentMode === 'summary_only') warnings.push('checkpoint_summary_only');
  if (view?.legacy) warnings.push('checkpoint_legacy');
  return warnings;
}

function checkpointDegraded(view) {
  return view?.contentMode === 'summary_only' || view?.legacy === true;
}

function normalizeSelfRecord(value, index) {
  if (!isObject(value)) throw validationError(index, 'record', 'record 必须是对象');
  const record = {};
  const displayName = optionalString(value.displayName, 'record.displayName', index, 128);
  if (displayName !== undefined) record.displayName = displayName;
  for (const field of ['goals', 'traits', 'capabilities', 'boundaries']) {
    const list = stringArray(value[field], `record.${field}`, index, { maxItems: 64, maxChars: 1024 });
    if (list !== undefined) record[field] = list;
  }
  if (value.preferences !== undefined && value.preferences !== null) {
    if (!isObject(value.preferences)) throw validationError(index, 'record.preferences', 'preferences 必须是对象');
    if (byteSize(value.preferences) > MAX_JSON_FIELD_BYTES) {
      throw validationError(index, 'record.preferences', `preferences 超过 ${MAX_JSON_FIELD_BYTES} 字节`);
    }
    record.preferences = jsonClone(value.preferences);
  }
  if (byteSize(record) > MAX_CONTENT_BYTES) {
    throw new CapabilityError(413, 'payload_too_large', 'SelfRecord 超过大小限制', { index });
  }
  return record;
}

function checkpointFieldString(value, field, index, { maxBytes = MAX_CHECKPOINT_ITEM_BYTES, allowNull = false } = {}) {
  if (value === undefined || value === null) {
    if (allowNull) return null;
    throw validationError(index, field, `${field} 必须是非空字符串`);
  }
  if (typeof value !== 'string') throw validationError(index, field, `${field} 必须是字符串`);
  if (value.trim() === '') {
    if (allowNull) return null;
    throw validationError(index, field, `${field} 必须是非空字符串`);
  }
  if (Buffer.byteLength(value, 'utf-8') > maxBytes) {
    throw new CapabilityError(413, 'payload_too_large', `${field} 超过 ${maxBytes} 字节`, { index, field });
  }
  return value;
}

function checkpointOptionalId(value, field, index) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_CHECKPOINT_ID_CHARS) {
    throw validationError(index, field, `${field} 需为 1–${MAX_CHECKPOINT_ID_CHARS} 字符`);
  }
  return value;
}

function checkpointStringList(value, field, index, { maxItems = MAX_CHECKPOINT_REFERENCES, maxChars = 128 } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw validationError(index, field, `${field} 必须是字符串数组`);
  if (value.length > maxItems) throw validationError(index, field, `${field} 最多 ${maxItems} 项`);
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > maxChars) {
      throw validationError(index, field, `${field} 每项需为 1–${maxChars} 字符`);
    }
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

function checkpointItems(value, field, index, { maxItems, normalize }) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw validationError(index, field, `${field} 必须是数组`);
  if (value.length > maxItems) throw validationError(index, field, `${field} 最多 ${maxItems} 项`);
  return value.map((entry, itemIndex) => normalize(entry, `${field}[${itemIndex}]`));
}

function checkpointTextItem(value, field, index, { maxBytes = MAX_CHECKPOINT_ITEM_BYTES } = {}) {
  if (!isObject(value)) throw validationError(index, field, `${field} 必须是对象`);
  const item = {
    id: checkpointOptionalId(value.id, `${field}.id`, index),
    text: checkpointFieldString(value.text, `${field}.text`, index, { maxBytes }),
  };
  return item;
}
function normalizeCheckpointReferences(value, index) {
  if (value === undefined || value === null) {
    return { recordIds: [], detailIds: [], messageIds: [], fleetTaskId: null, urls: [] };
  }
  if (!isObject(value)) throw validationError(index, 'state.references', 'references 必须是对象');
  return {
    recordIds: checkpointStringList(value.recordIds, 'state.references.recordIds', index),
    detailIds: checkpointStringList(value.detailIds, 'state.references.detailIds', index),
    messageIds: checkpointStringList(value.messageIds, 'state.references.messageIds', index, { maxChars: 256 }),
    fleetTaskId: value.fleetTaskId === undefined || value.fleetTaskId === null
      ? null
      : checkpointFieldString(value.fleetTaskId, 'state.references.fleetTaskId', index, { maxBytes: 128 }),
    urls: checkpointStringList(value.urls, 'state.references.urls', index, {
      maxItems: MAX_CHECKPOINT_URLS,
      maxChars: MAX_CHECKPOINT_URL_BYTES,
    }),
  };
}
function normalizeCheckpointState(value, index) {
  if (value === undefined || value === null || !isObject(value)) {
    throw validationError(index, 'state', 'state 必须是 schema 2 对象');
  }
  if (value.schema !== 2) {
    throw validationError(index, 'state.schema', '新写入 checkpoint 必须使用 state.schema=2');
  }
  if (byteSize(value) > MAX_CHECKPOINT_STATE_BYTES) {
    throw new CapabilityError(413, 'payload_too_large', `state 超过 ${MAX_CHECKPOINT_STATE_BYTES} 字节`, { index });
  }
  const contentMode = value.contentMode === 'summary_only' ? 'summary_only' : value.contentMode === 'structured' ? 'structured' : null;
  if (contentMode === null) {
    throw validationError(index, 'state.contentMode', 'contentMode 必须是 structured | summary_only');
  }
  if (!isObject(value.task)) throw validationError(index, 'state.task', 'task 必须是对象');
  const task = {
    ...jsonClone(value.task),
    key: checkpointFieldString(value.task.key, 'state.task.key', index, { maxBytes: 128 }),
    threadId: checkpointFieldString(value.task.threadId, 'state.task.threadId', index, { maxBytes: 128 }),
    fleetTaskId: value.task.fleetTaskId === undefined || value.task.fleetTaskId === null
      ? null
      : checkpointFieldString(value.task.fleetTaskId, 'state.task.fleetTaskId', index, { maxBytes: 128 }),
  };
  const state = {
    ...jsonClone(value),
    schema: 2,
    contentMode,
    task,
    goal: value.goal === undefined || value.goal === null || value.goal === ''
      ? null
      : checkpointFieldString(value.goal, 'state.goal', index, { maxBytes: MAX_CHECKPOINT_GOAL_BYTES }),
    constraints: checkpointItems(value.constraints, 'state.constraints', index, {
      maxItems: MAX_CHECKPOINT_CONSTRAINTS,
      maxBytes: MAX_CHECKPOINT_ITEM_BYTES,
      normalize: (entry, field) => {
        if (!isObject(entry)) throw validationError(index, field, `${field} 必须是对象`);
        return {
          ...jsonClone(entry),
          ...checkpointTextItem(entry, field, index),
          ...(entry.source === undefined || entry.source === null
            ? {}
            : { source: checkpointFieldString(entry.source, `${field}.source`, index, { maxBytes: 128 }) }),
        };
      },
    }),
    decisions: checkpointItems(value.decisions, 'state.decisions', index, {
      maxItems: MAX_CHECKPOINT_DECISIONS,
      maxBytes: MAX_CHECKPOINT_DECISION_BYTES,
      normalize: (entry, field) => {
        if (!isObject(entry)) throw validationError(index, field, `${field} 必须是对象`);
        const at = entry.at === undefined || entry.at === null ? undefined : optionalNumber(entry.at, `${field}.at`, index);
        return {
          ...jsonClone(entry),
          ...checkpointTextItem(entry, field, index, { maxBytes: MAX_CHECKPOINT_DECISION_BYTES }),
          ...(entry.reason === undefined || entry.reason === null
            ? {}
            : { reason: checkpointFieldString(entry.reason, `${field}.reason`, index, { maxBytes: MAX_CHECKPOINT_DECISION_BYTES }) }),
          ...(at === undefined ? {} : { at }),
          recordIds: checkpointStringList(entry.recordIds, `${field}.recordIds`, index, { maxItems: MAX_CHECKPOINT_REFERENCES }),
        };
      },
    }),
    progress: (() => {
      const progress = value.progress === undefined || value.progress === null || !isObject(value.progress)
        ? {}
        : value.progress;
      if (value.progress !== undefined && value.progress !== null && !isObject(value.progress)) {
        throw validationError(index, 'state.progress', 'progress 必须是对象');
      }
      const normalizeProgress = (entries, key, { allowReason = false } = {}) => checkpointItems(entries, `state.progress.${key}`, index, {
        maxItems: MAX_CHECKPOINT_PROGRESS,
        maxBytes: MAX_CHECKPOINT_ITEM_BYTES,
        normalize: (entry, field) => {
          if (!isObject(entry)) throw validationError(index, field, `${field} 必须是对象`);
          return {
            ...jsonClone(entry),
            ...checkpointTextItem(entry, field, index),
            ...(allowReason && entry.reason !== undefined && entry.reason !== null
              ? { reason: checkpointFieldString(entry.reason, `${field}.reason`, index) }
              : {}),
            recordIds: checkpointStringList(entry.recordIds, `${field}.recordIds`, index, { maxItems: MAX_CHECKPOINT_REFERENCES }),
          };
        },
      });
      return {
        done: normalizeProgress(progress.done, 'done'),
        doing: normalizeProgress(progress.doing, 'doing'),
        blocked: normalizeProgress(progress.blocked, 'blocked', { allowReason: true }),
      };
    })(),
    nextSteps: checkpointItems(value.nextSteps, 'state.nextSteps', index, {
      maxItems: MAX_CHECKPOINT_NEXT_STEPS,
      maxBytes: MAX_CHECKPOINT_ITEM_BYTES,
      normalize: (entry, field) => {
        if (!isObject(entry)) throw validationError(index, field, `${field} 必须是对象`);
        return {
          ...jsonClone(entry),
          ...checkpointTextItem(entry, field, index),
          ...(entry.owner === undefined || entry.owner === null
            ? {}
            : { owner: checkpointFieldString(entry.owner, `${field}.owner`, index, { maxBytes: 128 }) }),
        };
      },
    }),
    files: checkpointItems(value.files, 'state.files', index, {
      maxItems: MAX_CHECKPOINT_FILES,
      maxBytes: MAX_CHECKPOINT_FILE_BYTES,
      normalize: (entry, field) => {
        if (!isObject(entry)) throw validationError(index, field, `${field} 必须是对象`);
        return {
          ...jsonClone(entry),
          path: checkpointFieldString(entry.path, `${field}.path`, index, { maxBytes: MAX_CHECKPOINT_FILE_BYTES }),
          ...(entry.role === undefined || entry.role === null
            ? {}
            : { role: checkpointFieldString(entry.role, `${field}.role`, index, { maxBytes: 128 }) }),
          ...(entry.status === undefined || entry.status === null
            ? {}
            : { status: checkpointFieldString(entry.status, `${field}.status`, index, { maxBytes: 128 }) }),
        };
      },
    }),
    openQuestions: checkpointItems(value.openQuestions, 'state.openQuestions', index, {
      maxItems: MAX_CHECKPOINT_QUESTIONS,
      maxBytes: MAX_CHECKPOINT_ITEM_BYTES,
      normalize: (entry, field) => {
        if (!isObject(entry)) throw validationError(index, field, `${field} 必须是对象`);
        return {
          ...jsonClone(entry),
          ...checkpointTextItem(entry, field, index),
          blocking: entry.blocking === true,
        };
      },
    }),
    references: normalizeCheckpointReferences(value.references, index),
  };
  if (contentMode === 'summary_only') {
    const structuredFields = [
      state.goal,
      state.constraints.length,
      state.decisions.length,
      state.progress.done.length,
      state.progress.doing.length,
      state.progress.blocked.length,
      state.nextSteps.length,
      state.files.length,
      state.openQuestions.length,
    ];
    if (structuredFields.some((entry) => (Array.isArray(entry) ? entry.length > 0 : Boolean(entry)))) {
      throw validationError(index, 'state.contentMode', 'summary_only checkpoint 不得包含结构化字段');
    }
  }
  if (byteSize(state) > MAX_CHECKPOINT_STATE_BYTES) {
    throw new CapabilityError(413, 'payload_too_large', `state 超过 ${MAX_CHECKPOINT_STATE_BYTES} 字节`, { index });
  }
  return state;
}
function timeoutAfter(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new CapabilityError(503, 'sync_unavailable', message, { reason: 'timeout' }, true)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
function versionPayload() {
  return {
    capabilityApiVersion: CAPABILITY_API_VERSION,
    schemaVersion: CAPABILITY_SCHEMA_VERSION,
    mcpVersion: APP_VERSION,
    coreVersion: APP_VERSION,
    features: {
      domains: true,
      owner: true,
      provenance: true,
      batchWrite: true,
      idempotency: true,
      supersedes: true,
      retire: true,
      temporalUpdates: ['validTo'],
      internalObjects: [...INTERNAL_OBJECT_KINDS],
      details: true,
      detailKinds: [...DETAIL_KINDS],
      detailRetentionClasses: [...DETAIL_RETENTION_CLASSES],
      detailDeleteReasons: [...DETAIL_DELETE_REASONS],
      sync: true,
      graph: true,
      readOnly: false,
      readEndpoints: [
        'version',
        'status',
        'namespaces',
        'query',
        'search',
        'history',
        'profile',
        'skills',
        'graph',
        'detail',
        'sync',
      ],
      writeEndpoints: ['write', 'update', 'retire', 'delete', 'archive', 'internal-object', 'detail', 'sync'],
    },
    limits: { ...CAPABILITY_LIMITS },
    domains: {
      reserved: ['user', 'default', 'shared', 'system'],
      agentPrefix: 'agent:',
      taskPrefix: 'task:',
      policyDomain: '__policy__',
    },
  };
}
export { idempotencyL2ErrorCodeOf, resolveIdempotencyL1OnlyReason } from './idempotency-l1-reason.mjs';
/**
 * 创建 capability HTTP handler。
 *
 * @param {{
 *   home: string,
 *   getConfig?: () => object,
 *   getService?: () => object|null,
 *   getApp?: () => object|null,
 *   getIdentity?: () => {cloudId?: string|null, profileId?: string|null, userId?: string|null},
 *   env?: NodeJS.ProcessEnv,
 *   now?: () => number,
 *   ttlMs?: number,
 *   idempotencyMaintenanceIntervalMs?: number,
 *   setIntervalFn?: typeof setInterval,
 *   clearIntervalFn?: typeof clearInterval,
 * }} options
 */
export function createMemoryCapabilityHandler({
  home,
  dataDir = null,
  dependencies = null,
  getConfig = () => ({}),
  getService = () => null,
  getApp = () => null,
  getIdentity = () => ({}),
  env = process.env,
  now = () => Date.now(),
  ttlMs,
  idempotencyMaintenanceIntervalMs = IDEMPOTENCY_MAINTENANCE_INTERVAL_MS,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  onReconcileSignal = null,
} = {}) {
  const b1GateRequired = isB1CapabilityGateRequired(dependencies);
  const factRuntime = createFactRuntime({
    home, env, now: () => now(), getConfig: () => getConfig(), getApp: () => getApp?.() ?? null,
    getService: () => getService?.() ?? null, getIdentity: () => getIdentity?.() ?? {},
    errorFactory: (status, code, message, details, retryable) => new CapabilityError(status, code, message, details, retryable),
    parseActor: (value) => parseActor(value), parseThreadId: (value) => parseThreadId(value),
    resolveDomains: (options) => resolveDomains(options),
  });
  let tokenRecord = null;
  let tokenPromise = null;
  let tokenError = null;
  let disposed = false;
  const resolvedDataDir = typeof dataDir === 'string' && dataDir.length > 0
    ? dataDir
    : (typeof home === 'string' && home.length > 0
      ? (typeof env?.MEBULAR_MEMORY_RUNTIME_HOME === 'string' && env.MEBULAR_MEMORY_RUNTIME_HOME.trim().length > 0
        ? env.MEBULAR_MEMORY_RUNTIME_HOME
        : join(home, 'memory-runtime'))
      : null);
  const provenanceKeyring = resolvedDataDir
    ? new ProvenanceAttestationKeyring({ dataDir: resolvedDataDir, now: () => now() })
    : null;
  const receiptRuntime = createCapabilityReceiptRuntime({ dataDir: resolvedDataDir, now: () => now(), makeError: (status, code, message, details, retryable = false) => new CapabilityError(status, code, message, details, retryable), getApp: () => getApp?.() ?? null, getService: () => getService?.() ?? null });
  let provenanceGateBlocked = b1GateRequired, provenanceFailureReason = null, prepareChain = Promise.resolve();
  const provenanceReplayCache = new ProvenanceReplayCache({ now: () => now() });
  let idempotencyTimer = null;
  let idempotencyMaintenanceRun = null;
  let idempotencyMaintenanceStatus = {
    running: false,
    intervalMs: Math.max(10, Math.floor(idempotencyMaintenanceIntervalMs)),
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
    lastResult: null,
  };
  let checkpointMaintenanceRun = null;
  const checkpointMaintenanceStatus = {
    running: false,
    batchSize: 50,
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastError: null,
    lastResult: null,
  };
  let revoked = false;
  let tokenGeneration = 0;
  let activeRequests = 0;
  let capabilityBarrier = null;
  let capabilityBarrierOpening = null;
  let capabilityBarrierError = null;
  // 同一 composite key 的在途单飞：并发同键请求共享一次 execute，避免超时重试
  // 与原请求各写一份。条目随主请求 promise 结算在 finally 清理。
  const activeWaiters = new Set();
  let draining = false;
  let closePromise = null;
  const hostId = hostIdForHome(home);
  // canonical 只在内部显式实验开关下运行，sidecar 默认路径始终保持旧行为。
  const canonicalEntityResolutionEnabled = env?.MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION === '1';
  function finishActiveRequest() {
    activeRequests = Math.max(0, activeRequests - 1);
    if (activeRequests === 0) {
      for (const resolve of [...activeWaiters]) resolve();
    }
  }
  /** 有界等待已认证的在途请求退出；false 表示仍有请求未结算（调用方必须报告 incomplete）。 */
  async function drain({ timeoutMs = 2000 } = {}) {
    if (activeRequests === 0) return true;
    await new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        activeWaiters.delete(finish);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(1, timeoutMs));
      timer.unref?.();
      activeWaiters.add(finish);
    });
    return activeRequests === 0;
  }
  /**
   * 关闭能力面：先进入不可准入 draining，等待已认证请求（含真实图写）完成，
   * 再撤销 token。drain 超时则报告 incomplete 且不撤销 token，调用方不得声明 clean。
   */
  async function close({ timeoutMs = 5000 } = {}) {
    if (closePromise) return closePromise;
    draining = true;
    closePromise = (async () => {
      const clean = await drain({ timeoutMs });
      if (clean) await revoke();
      return { clean, active: activeRequests };
    })();
    return closePromise;
  }
  /** drain 失败时放弃新请求，但不撤销 token / 不声明已撤销。 */
  function abandon() {
    draining = true;
    disposed = true;
  }
  function beginDrain() {
    draining = true;
  }
  function assertRequestGeneration(generation, operation = 'write') {
    if (disposed || revoked || draining || generation !== tokenGeneration) {
      throw new CapabilityError(409, 'mode_mismatch', '能力接口已撤销/关闭，写入未提交', {
        operation,
      }, false);
    }
  }
  function isLifecycleError(error) {
    return error instanceof CapabilityError
      && error.status === 409
      && error.code === 'mode_mismatch';
  }
  async function ensureToken(options = {}) {
    if (disposed) {
      throw new CapabilityError(503, 'capability_unavailable', '能力接口已关闭', undefined, true);
    }
    if (provenanceGateBlocked && options.allowBlocked !== true) throw new CapabilityError(503, 'provenance_secret_unavailable', 'provenance secret 不可用', { reason: provenanceFailureReason ?? 'provenance_secret_unavailable' }, false);
    if (revoked) {
      throw new CapabilityError(401, 'capability_token_invalid', 'capability token 已撤销');
    }
    const current = tokenRecord;
    if (current && !(typeof current.expiresAt === 'number' && current.expiresAt > 0 && now() >= current.expiresAt)) {
      return current;
    }
    if (!tokenPromise) {
      const generation = tokenGeneration;
      tokenPromise = ensureCapabilityToken({
        home,
        env,
        now: now(),
        mcpPid: process.pid,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
      })
        .then(async (record) => {
          if (disposed || revoked || generation !== tokenGeneration) {
            // 撤销与生成竞态：晚到的生成不得复活 token 文件。
            await removeCapabilityToken({ home }).catch(() => undefined);
            throw new CapabilityError(401, 'capability_token_invalid', 'capability token 已撤销');
          }
          tokenRecord = record;
          tokenError = null;
          return record;
        })
        .catch((error) => {
          tokenError = error;
          tokenRecord = null;
          throw error;
        })
        .finally(() => {
          tokenPromise = null;
        });
    }
    return tokenPromise;
  }
  async function ensureCapabilityBarrier() {
    if (graphOnlyMode() || idempotencyInternalMode() === 'l1-only' || !home) return null;
    if (capabilityBarrier) return capabilityBarrier;
    if (capabilityBarrierOpening) return capabilityBarrierOpening;
    capabilityBarrierOpening = (async () => {
      try {
        capabilityBarrier = await openCapabilityBarrier({
          dataDir: join(home, 'memory-runtime'),
          now: () => now(),
          requireFence: true,
        });
        capabilityBarrierError = null;
        return capabilityBarrier;
      } catch (error) {
        capabilityBarrier = null;
        capabilityBarrierError = error;
        return null;
      } finally {
        capabilityBarrierOpening = null;
      }
    })();
    return capabilityBarrierOpening;
  }
  /** daemon 启动时/显式恢复时调用（仅 enabled）：准备 token 文件，sidecar 才能发现。 */
  function prepare() {
    const run = prepareChain.then(prepareSerialized, prepareSerialized);
    prepareChain = run.then(() => undefined, () => undefined); return run;
  }
  async function prepareSerialized() {
    if (disposed) return { enabled: false, tokenId: null };
    ensurePurgeListener();
    if (!isMemoryRuntimeEnabled(getConfig())) return { enabled: false, tokenId: null };
    await receiptRuntime.init();
    await receiptRuntime.rebuildDeletionLedgerFromGraph().catch(() => undefined); await receiptRuntime.recoverDeletions().catch(() => undefined);
    if (b1GateRequired) provenanceGateBlocked = true;
    const provenancePrep = await prepareProvenanceKeyringForGate(provenanceKeyring, b1GateRequired);
    if (!provenancePrep.ok) {
      provenanceFailureReason = provenancePrep.reason; provenanceGateBlocked = true;
      tokenRecord = null; tokenError = null; tokenGeneration += 1;
      await removeCapabilityToken({ home }).catch(() => undefined);
      return { enabled: true, tokenId: null, provenanceReady: false, provenanceError: provenancePrep.reason };
    }
    if (!graphOnlyMode() && idempotencyInternalMode() !== 'l1-only') {
      await ensureIdempotencyStore().catch(() => null);
    }
    await ensureCapabilityBarrier();
    startIdempotencyMaintenance();
    // 先让上一代 token 生成收敛，再解除 revoke/draining 门闩；只有显式 prepare 能换发。
    const pending = tokenPromise;
    if (pending) await pending.catch(() => undefined);
    revoked = false;
    draining = false;
    closePromise = null;
    tokenError = null;
    tokenGeneration += 1;
    try {
      const record = await ensureToken({ allowBlocked: true });
      // 整个 preparation 成功后才解除 provenance blocked 并清旧错。
      provenanceGateBlocked = false;
      provenanceFailureReason = null;
      return { enabled: true, tokenId: record.tokenId, provenanceReady: provenanceKeyring?.isReady() === true };
    } catch {
      provenanceGateBlocked = b1GateRequired;
      return { enabled: true, tokenId: null, provenanceReady: !provenanceGateBlocked && provenanceKeyring?.isReady() === true };
    }
  }
  /** 停用/关闭：撤销进程内 token 并删除 token 文件（旧 sidecar 下一次请求 401）。 */
  async function revoke() {
    revoked = true;
    draining = true;
    tokenGeneration += 1;
    tokenRecord = null;
    tokenError = null;
    const pending = tokenPromise;
    if (pending) await pending.catch(() => undefined);
    await removeCapabilityToken({ home });
  }
  async function dispose() {
    disposed = true;
    if (purgeUnsubscribe) {
      try { purgeUnsubscribe(); } catch { /* ignore */ }
      purgeUnsubscribe = null;
    }
    if (indexListenerUnsubscribe) {
      try { indexListenerUnsubscribe(); } catch { /* ignore */ }
      indexListenerUnsubscribe = null;
      indexListenerCoordinator = null;
    }
    pendingIndexBatches = [];
    pendingIndexEventCount = 0;
    activeKeyedWindows = 0;
    stopIdempotencyMaintenance();
    checkpointMaintenanceStatus.running = false;
    await idempotencyMaintenanceRun?.catch(() => undefined);
    await checkpointMaintenanceRun?.catch(() => undefined);
    await revoke();
    await drain({ timeoutMs: 2000 });
    if (l1State.l2) {
      await l1State.l2.close().catch(() => undefined);
      l1State.l2 = null;
    }
    if (capabilityBarrier) {
      await capabilityBarrier.close().catch(() => undefined);
      capabilityBarrier = null;
    }
  }
  function identitySnapshot() {
    let identity = {};
    try {
      identity = getIdentity?.() ?? {};
    } catch {
      identity = {};
    }
    return {
      cloudId: identity?.cloudId ?? null,
      cloudTrustId: identity?.cloudTrustId ?? null,
      userId: identity?.userId ?? 'user',
      profileId: identity?.profileId ?? null,
      deviceId: identity?.deviceId ?? null,
      hostId,
    };
  }
    // [internal-object-write] 内部对象允许直接 GraphStore 写入；普通 MemoryRecord 禁止。
    function runCheckpointMaintenance() {
      if (checkpointMaintenanceRun) return checkpointMaintenanceRun;
      const at = now();
      checkpointMaintenanceStatus.lastAttemptAt = at;
      checkpointMaintenanceRun = (async () => {
        try {
          const appValue = getApp?.() ?? null;
          if (!appValue) {
            const result = { removed: 0, scanned: 0, checkedAt: at, skipped: 'capability_unavailable' };
            checkpointMaintenanceStatus.lastResult = result;
            return result;
          }
          const nodes = await listNodesOfType(appValue, 'context_checkpoint');
          const expired = nodes
            .filter((node) => node && !node.deletedAt
              && isV2CheckpointNode(node)
              && internalObjectKind(node) === 'context_checkpoint'
              && checkpointExpired(node, at))
            .slice(0, checkpointMaintenanceStatus.batchSize);
          let removed = 0;
          const coordinator = appValue.storage?.getCoordinator?.() ?? null;
          for (const node of expired) {
            if (!coordinator) {
              throw new CapabilityError(503, 'capability_unavailable', '存储写协调器不可用', undefined, true);
            }
            await coordinator.withWriteLock(async (session) => {
              await appValue.graph.deleteNode(node.id, session.permit);
            });
            removed += 1;
          }
          const result = {
            removed,
            scanned: nodes.length,
            remainingExpired: Math.max(0, nodes.filter((node) => node && !node.deletedAt
              && isV2CheckpointNode(node)
              && internalObjectKind(node) === 'context_checkpoint'
              && checkpointExpired(node, at)).length - removed),
            checkedAt: at,
          };
          checkpointMaintenanceStatus.lastSuccessAt = at;
          checkpointMaintenanceStatus.lastError = null;
          checkpointMaintenanceStatus.lastResult = result;
          return result;
        } catch (error) {
          const code = typeof error?.code === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(error.code)
            ? error.code
            : 'checkpoint_maintenance_failed';
          checkpointMaintenanceStatus.lastError = { code, at };
          return checkpointMaintenanceStatus.lastError;
        } finally {
          checkpointMaintenanceRun = null;
        }
      })();
      return checkpointMaintenanceRun;
    }
    // ---------- 写路径：L2 SQLite 幂等元数据 + L1 内存缓存 + graph marker / opRecord ----------
    //
    // 固定顺序（同一请求 LCK-4 session 内）：SupersessionIndex 检查 → L1 → L2 →
    // graph marker / opRecord → execute → 成功后才写 L1/L2（图提交失败绝不写 receipt）。
    // L2 仅本机缓存、只存 IDs/hashes/enums；AB-off graph-only 不创建/打开 L2，
    // 不读写旧 JSON 账本。
    const L1_MAX_ENTRIES = 5000;
    const L1_MAX_BYTES = 8 * 1024 * 1024;
    const l1Cache = new Map();
    const markerIndex = new IdempotencyMarkerIndex();
    const opIndex = new OpIndex();
    const supIndex = new SupersessionIndex();
    let purgeUnsubscribe = null;
    let indexListenerUnsubscribe = null;
    let indexListenerCoordinator = null;
    let pendingIndexBatches = [];
    let pendingIndexEventCount = 0;
    let activeKeyedWindows = 0;
    const PENDING_INDEX_MAX_BATCHES = 32;
    const PENDING_INDEX_MAX_EVENTS = 1024;
    const syncInFlight = new Map();
    const l1State = {
      bytes: 0,
      storeMode: 'l1-only',
      l2: null,
      l2Opening: null,
      l2Error: null,
      warnings: new Set(),
    };
    const idempotencyInternalMode = () => {
      const raw = String(env?.MEBULAR_CAPABILITY_IDEMPOTENCY_INTERNAL ?? '').trim();
      if (raw === 'graph-only') return 'graph-only';
      if (raw === 'l1-only' || env?.MEBULAR_CAPABILITY_IDEMPOTENCY_FORCE_L1 === '1') return 'l1-only';
      return 'ab-on';
    };
    const graphOnlyMode = () => idempotencyInternalMode() === 'graph-only';
    const currentStoreMode = () => {
      if (graphOnlyMode()) return 'graph-only';
      if (idempotencyInternalMode() === 'l1-only') return 'l1-only';
      return l1State.l2 ? 'sqlite' : 'l1-only';
    };
    const l2Path = () => (typeof home === 'string' && home.length > 0
      ? join(home, 'memory-runtime', 'capability-idempotency.sqlite')
      : null);
    async function ensureIdempotencyStore() {
      if (graphOnlyMode() || idempotencyInternalMode() === 'l1-only') {
        l1State.storeMode = currentStoreMode();
        if (l1State.storeMode === 'l1-only') {
          l1State.l2Error = l1State.l2Error ?? { code: 'native_module_unavailable', retryable: false };
          l1State.warnings.add('idempotency_l1_only');
        }
        return null;
      }
      if (l1State.l2) return l1State.l2;
      if (!home) {
        l1State.storeMode = 'l1-only';
        l1State.l2Error = l1State.l2Error ?? { code: 'l1_only_no_home', retryable: false };
        return null;
      }
      if (l1State.l2Opening) return l1State.l2Opening;
      l1State.l2Opening = (async () => {
        try {
          const store = await IdempotencyL2Store.open({
            home,
            filePath: l2Path(),
            now: () => now(),
          });
          for (const warning of store.getWarnings()) l1State.warnings.add(warning);
          // 旧 JSON 账本迁移后：仅用 sanitize 元数据填充 L1（不保留旧响应正文）
          for (const migrated of store.getMigratedLegacyEntries()) {
            const raw = migrated.entry;
            const data = isObject(raw.data) ? raw.data : {};
            const results = Array.isArray(data.results) ? data.results : [];
            const first = results.find((entry) => isObject(entry) && typeof entry.id === 'string');
            const nodeId = typeof first?.id === 'string' ? first.id
              : (typeof data.id === 'string' ? data.id : null);
            const route = String(data.kind ?? '');
            l1CacheSet(migrated.scopeHash, {
              requestHash: typeof raw.requestHash === 'string' ? raw.requestHash : '',
              createdAt: typeof raw.at === 'number' ? raw.at : now(),
              expiresAt: (typeof raw.at === 'number' ? raw.at : now()) + IDEMPOTENCY_TTL_MS,
              requestKind: route,
              nodeId,
              resultRef: nodeId,
              revision: null,
              namespaceHash: null,
              data: null,
              warnings: Array.isArray(raw.warnings) ? jsonClone(raw.warnings) : [],
              degraded: raw.degraded === true,
              migratedOnly: true,
            });
          }
          l1State.l2 = store;
          l1State.l2Error = null;
          l1State.storeMode = 'sqlite';
          return store;
        } catch (error) {
          l1State.l2 = null;
          l1State.l2Error = {
            code: idempotencyL2ErrorCodeOf(error),
            retryable: false,
          };
          l1State.storeMode = 'l1-only';
          l1State.warnings.add('idempotency_l1_only');
          return null;
        } finally {
          l1State.l2Opening = null;
        }
      })();
      return l1State.l2Opening;
    }
    function l1Prune(at = now()) {
      for (const [scope, entry] of l1Cache) {
        if (typeof entry.expiresAt === 'number' && entry.expiresAt <= at) {
          l1State.bytes = Math.max(0, l1State.bytes - entry.bytes);
          l1Cache.delete(scope);
        }
      }
      while (l1Cache.size > L1_MAX_ENTRIES || l1State.bytes > L1_MAX_BYTES) {
        const oldest = l1Cache.keys().next().value;
        if (oldest === undefined) break;
        const entry = l1Cache.get(oldest);
        l1Cache.delete(oldest);
        l1State.bytes = Math.max(0, l1State.bytes - (entry?.bytes ?? 0));
      }
    }
    function ensurePurgeListener() {
      if (purgeUnsubscribe) return;
      const appValue = getApp?.() ?? null;
      if (!appValue || typeof appValue.onNamespacePurged !== 'function') return;
      purgeUnsubscribe = appValue.onNamespacePurged(async (namespace) => {
        factRuntime.noteWrite();
        const hash = namespaceHashOf(normalizeNamespace(namespace));
        for (const [scope, entry] of [...l1Cache.entries()]) {
          if (!entry?.namespaceHash || entry.namespaceHash === hash) {
            l1Cache.delete(scope);
            l1State.bytes = Math.max(0, l1State.bytes - (entry?.bytes ?? 0));
          }
        }
        markerIndex.clear();
        opIndex.byScopeHash.clear();
        opIndex.builtStorageEpoch = -1;
        supIndex.byOldScopeHash.clear();
        supIndex.byOldRequestId.clear();
        supIndex.builtStorageEpoch = -1;
        l1State.warnings.add('namespace_purge_idempotency_lost');
        if (l1State.l2) {
          await l1State.l2.deleteByNamespaceHash(hash).catch(() => undefined);
        }
      });
    }
    function l1CacheGet(scopeHash, requestHash) {
      l1Prune();
      const entry = l1Cache.get(scopeHash);
      if (!entry) return null;
      if (entry.requestHash !== requestHash) {
        throw new CapabilityError(409, 'idempotency_conflict', '同一幂等键对应了不同请求体', {
          key: entry.key,
        });
      }
      // 刷新 LRU
      l1Cache.delete(scopeHash);
      l1Cache.set(scopeHash, entry);
      return entry;
    }
    function l1CacheSet(scopeHash, value) {
      const existing = l1Cache.get(scopeHash);
      if (existing) l1State.bytes = Math.max(0, l1State.bytes - existing.bytes);
      const bytes = Math.max(1, Buffer.byteLength(JSON.stringify(value.data ?? null), 'utf8') + 512);
      if (bytes > L1_MAX_BYTES) return;
      l1Cache.delete(scopeHash);
      l1Cache.set(scopeHash, { ...value, bytes });
      l1State.bytes += bytes;
      l1Prune();
    }
    function sanitizeReceiptWarnings(warnings) {
      const out = [];
      for (const warning of Array.isArray(warnings) ? warnings : []) {
        const code = typeof warning === 'string'
          ? warning
          : (isObject(warning) && typeof warning.code === 'string' ? warning.code : null);
        if (!code || !/^[A-Za-z0-9_.:-]{1,64}$/.test(code)) continue;
        if (!out.includes(code)) out.push(code);
        if (out.length >= 16) break;
      }
      return out;
    }
    function receiptMetaFor(route, payload, result) {
      const data = isObject(result?.data) ? result.data : {};
      let resultKind = route;
      let resultRef = null;
      let nodeId = null;
      let revision = null;
      let namespace = null;
      if (route === 'write' || route === 'detail:write') {
        const results = Array.isArray(data.results) ? data.results : [];
        const first = results.find((entry) => isObject(entry) && typeof entry.id === 'string' && entry.id.length > 0);
        nodeId = first?.id ?? null;
        resultRef = nodeId;
        resultKind = route === 'write'
          ? (first?.status === 'duplicate' || data.duplicates === payload?.items?.length ? 'duplicate' : 'created')
          : (first?.status === 'duplicate' ? 'duplicate' : 'detail');
      } else if (route === 'update') {
        const results = Array.isArray(data.results) ? data.results : [];
        const first = results.find((entry) => isObject(entry) && typeof entry.id === 'string');
        nodeId = first?.id ?? null;
        resultRef = nodeId;
        resultKind = 'updated';
      } else if (route === 'delete') {
        const deleted = Array.isArray(data.deleted) ? data.deleted : [];
        nodeId = deleted[0] ?? null;
        resultRef = nodeId ?? (typeof data.opId === 'string' ? data.opId : null);
        resultKind = 'deleted';
      } else if (route === 'archive') {
        const archived = Array.isArray(data.archived) ? data.archived : [];
        nodeId = archived[0] ?? null;
        resultRef = nodeId;
        resultKind = archived.length > 0 ? 'archived' : 'unarchived';
      } else if (route === 'retire') {
        const retired = Array.isArray(data.retired) ? data.retired : [];
        nodeId = retired[0] ?? null;
        resultRef = nodeId;
        resultKind = 'retired';
      } else if (route === 'internal-object') {
        const object = isObject(data.object) ? data.object : null;
        nodeId = typeof object?.id === 'string' ? object.id : null;
        resultRef = nodeId;
        resultKind = 'internal_object';
        namespace = typeof object?.domain === 'string' ? object.domain : null;
      } else if (route === 'sync') {
        resultKind = 'sync';
        const peerId = typeof data.peerId === 'string' ? data.peerId : (typeof payload?.peerId === 'string' ? payload.peerId : '');
        const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0);
        resultRef = `sync:${num(data.applied)}:${num(data.pushed)}:${num(data.duplicates)}:${num(data.conflicts)}:${num(data.tookMs)}`.slice(0, 256);
        void peerId;
      }
      const warnings = sanitizeReceiptWarnings(result?.warnings);
      let replayMeta = null;
      if (route === 'write' || route === 'detail:write') {
        const results = Array.isArray(data.results) ? data.results.map((entry) => {
          if (!isObject(entry)) return null;
          const picked = {};
          for (const field of [
            'status', 'id', 'type', 'kind', 'domain',
            'ownerType', 'ownerId', 'detailKind', 'contentHash', 'duplicate',
          ]) {
            if (entry[field] !== undefined) picked[field] = jsonClone(entry[field]);
          }
          if (Array.isArray(entry.superseded)) picked.superseded = entry.superseded.filter((v) => typeof v === 'string');
          return picked;
        }).filter((entry) => entry !== null) : [];
        const snapshot = {
          v: 1,
          route,
          data: {
            results,
            created: typeof data.created === 'number' ? data.created : 0,
            duplicates: typeof data.duplicates === 'number' ? data.duplicates : 0,
            failed: typeof data.failed === 'number' ? data.failed : 0,
            partial: data.partial === true,
            ...(route === 'detail:write' ? {
              evicted: Array.isArray(data.evicted) ? data.evicted.filter((id) => typeof id === 'string') : [],
              degraded: data.degraded === true,
            } : {}),
          },
        };
        const encoded = JSON.stringify(snapshot);
        if (encoded.length <= 65536) replayMeta = encoded;
      } else if (route === 'archive' || route === 'retire') {
        const arrays = route === 'archive'
          ? ['archived', 'unarchived', 'notFound', 'skipped', 'forbidden', 'internal']
          : ['retired', 'skipped', 'notFound', 'forbidden', 'internal'];
        const snapshot = { v: 1, route };
        for (const field of arrays) {
          snapshot[field] = Array.isArray(data[field])
            ? data[field].filter((value) => typeof value === 'string')
            : [];
        }
        snapshot.partial = data.partial === true;
        const encoded = JSON.stringify(snapshot);
        if (encoded.length <= 65536) replayMeta = encoded;
      } else if (route === 'delete' || route === 'detail:delete') {
        const arrays = route === 'delete'
          ? ['deleted', 'notFound', 'forbidden', 'internal', 'detailsDeleted']
          : ['deleted', 'notFound', 'forbidden'];
        const snapshotData = {};
        for (const field of arrays) {
          const values = Array.isArray(data[field])
            ? data[field].filter((value) => typeof value === 'string')
            : [];
          // detailsDeleted 在首次响应中仅非空时出现，快照保持同形避免重放多出空数组。
          if (field === 'detailsDeleted' && values.length === 0) continue;
          snapshotData[field] = values;
        }
        snapshotData.partial = data.partial === true;
        if (route === 'delete' && typeof data.opId === 'string') snapshotData.opId = data.opId;
        const encoded = JSON.stringify({ v: 1, route, data: snapshotData });
        if (encoded.length <= 65536) replayMeta = encoded;
      }
      return {
        resultKind,
        resultRef: typeof resultRef === 'string' ? resultRef.slice(0, 256) : null,
        nodeId: typeof nodeId === 'string' ? nodeId.slice(0, 256) : null,
        revision,
        namespaceHash: typeof namespace === 'string' && namespace.length > 0
          ? namespaceHashOf(normalizeNamespace(namespace)) : null,
        warnings,
        replayMeta,
      };
    }
    function parseReplayMeta(raw) {
      if (typeof raw !== 'string' || raw.length === 0 || raw.length > 65536) return null;
      try {
        const parsed = JSON.parse(raw);
        return isObject(parsed) && parsed.v === 1 ? parsed : null;
      } catch {
        return null;
      }
    }
    function replayMetaFromData(route, data) {
      if (route !== 'archive' && route !== 'retire') return null;
      if (!isObject(data)) return null;
      const arrays = route === 'archive'
        ? ['archived', 'unarchived', 'notFound', 'skipped', 'forbidden', 'internal']
        : ['retired', 'skipped', 'notFound', 'forbidden', 'internal'];
      const snapshot = { v: 1, route };
      for (const field of arrays) {
        snapshot[field] = Array.isArray(data[field])
          ? data[field].filter((value) => typeof value === 'string')
          : [];
      }
      snapshot.partial = data.partial === true;
      const encoded = JSON.stringify(snapshot);
      return encoded.length <= 65536 ? encoded : null;
    }
    function markerList(meta) {
      return Array.isArray(meta?.markers)
        ? meta.markers.filter((entry) => isObject(entry) && typeof entry.nodeId === 'string' && entry.nodeId.length > 0)
        : [];
    }
    function markerBody(entry) {
      return isObject(entry?.marker) ? entry.marker : {};
    }
    function markerIdList(entry, field) {
      const value = markerBody(entry)[field];
      return Array.isArray(value) ? value.filter((id) => typeof id === 'string' && id.length > 0) : [];
    }
    function mapWriteItemsToMarkers(items, markers, route = null) {
      const used = new Set();
      const mapped = new Array(items.length).fill(null);
      let complete = markers.length > 0 && markers.length === items.length;
      for (let index = 0; index < items.length; index += 1) {
        const item = isObject(items[index]) ? items[index] : {};
        const matches = (predicate) => markers.filter((entry) => !used.has(entry.nodeId) && predicate(entry));
        let candidates = [];
        if (typeof item.clientItemId === 'string') {
          candidates = matches((entry) => markerBody(entry).clientItemId === item.clientItemId);
        }
        const itemContentHash = typeof item.contentHash === 'string'
          ? item.contentHash
          : (route === 'detail:write' && typeof item.text === 'string' ? detailContentHash(item.text) : null);
        if (candidates.length !== 1 && itemContentHash !== null) {
          candidates = matches((entry) => markerBody(entry).contentHash === itemContentHash);
        }
        if (candidates.length !== 1) {
          complete = false;
          continue;
        }
        used.add(candidates[0].nodeId);
        mapped[index] = candidates[0];
      }
      if (used.size !== markers.length) complete = false;
      return { mapped, complete };
    }
    function detailDeleteSnapshotDigest(body) {
      if (!isObject(body) || !Array.isArray(body.notFoundIds) || !Array.isArray(body.forbiddenIds)
        || !Array.isArray(body.notFoundPresentIds)) return null;
      if (!body.notFoundIds.every((value) => typeof value === 'string')
        || !body.forbiddenIds.every((value) => typeof value === 'string')
        || !body.notFoundPresentIds.every((value) => typeof value === 'string')) return null;
      return sha256Hex(canonicalJson({
        notFoundIds: body.notFoundIds,
        forbiddenIds: body.forbiddenIds,
        notFoundPresentIds: body.notFoundPresentIds,
      }));
    }
    function detailDeleteMarkerSnapshot(markers) {
      const entries = Array.isArray(markers) ? markers : [];
      if (entries.length === 0) return null;
      let snapshotNodeId = null;
      let snapshotDigest = null;
      let snapshotBody = null;
      for (const entry of entries) {
        if (!isObject(entry)) return null;
        const body = markerBody(entry);
        if (body.snapshotVersion !== 2) return null;
        if (typeof body.snapshotNodeId !== 'string' || body.snapshotNodeId.length === 0) return null;
        if (typeof body.snapshotDigest !== 'string' || !/^[0-9a-f]{64}$/.test(body.snapshotDigest)) return null;
        if (snapshotNodeId === null) snapshotNodeId = body.snapshotNodeId;
        else if (snapshotNodeId !== body.snapshotNodeId) return null;
        if (snapshotDigest === null) snapshotDigest = body.snapshotDigest;
        else if (snapshotDigest !== body.snapshotDigest) return null;
        if (body.notFoundIds !== undefined || body.forbiddenIds !== undefined
          || body.notFoundPresentIds !== undefined) {
          const digest = detailDeleteSnapshotDigest(body);
          if (!digest || digest !== body.snapshotDigest) return null;
          if (snapshotBody === null) snapshotBody = body;
          else if (detailDeleteSnapshotDigest(snapshotBody) !== digest) return null;
        }
      }
      return { snapshotNodeId, snapshotDigest, snapshotBody };
    }
    function findDetailDeleteSnapshot(markers) {
      const snapshot = detailDeleteMarkerSnapshot(markers);
      return snapshot?.snapshotBody ?? null;
    }

    function markerReplayComplete(route, payload, meta) {
      const markers = markerList(meta);
      if (markers.length === 0) return false;
      if (route === 'write' || route === 'detail:write') {
        const items = Array.isArray(payload?.items) ? payload.items : [];
        return mapWriteItemsToMarkers(items, markers, route).complete;
      }
      if (route === 'update') {
        const items = Array.isArray(payload?.items) ? payload.items : [];
        if (items.length === 0 || markers.length !== items.length) return false;
        const markerIds = new Set(markers.map((entry) => entry.nodeId));
        if (markerIds.size !== markers.length) return false;
        return items.every((item) => isObject(item) && typeof item.id === 'string' && markerIds.has(item.id));
      }
      if (route === 'detail:delete') {
        const ids = Array.isArray(payload?.ids)
          ? [...new Set(payload.ids.filter((value) => typeof value === 'string'))]
          : [];
        if (ids.length === 0) return false;
        const successList = markers.map((entry) => entry.nodeId);
        const success = new Set(successList);
        if (success.size !== successList.length) return false;
        // 旧版本或摘要不匹配 marker 明确 fail-closed（不伪完整重放）。
        const snapshot = detailDeleteMarkerSnapshot(markers);
        if (!snapshot?.snapshotBody) return false;
        const body = snapshot.snapshotBody;
        const idsSet = new Set(ids);
        if (!successList.every((id) => idsSet.has(id))) return false;
        const snapshotNotFound = body.notFoundIds;
        const snapshotForbidden = body.forbiddenIds;
        const covered = new Set([...successList, ...snapshotNotFound, ...snapshotForbidden]);
        return ids.every((id) => covered.has(id));
      }
      if (route === 'archive' || route === 'retire') {
        const ids = Array.isArray(payload?.ids)
          ? [...new Set(payload.ids.filter((id) => typeof id === 'string'))]
          : [];
        if (ids.length === 0) return false;
        const success = new Set(markers.map((entry) => entry.nodeId));
        const covered = new Set(success);
        const first = markerBody(markers[0]);
        for (const field of ['notFoundIds', 'forbiddenIds', 'internalIds', 'skippedIds']) {
          const list = Array.isArray(first[field]) ? first[field] : [];
          for (const id of list) if (typeof id === 'string') covered.add(id);
        }
        if (route === 'retire') {
          const requested = Array.isArray(first.requestedIds) ? first.requestedIds : [];
          for (const id of requested) if (typeof id === 'string') covered.add(id);
        }
        return ids.every((id) => covered.has(id));
      }
      return markers.length > 0;
    }

    function buildMinimalReplay(route, payload, meta) {
      const id = meta.nodeId ?? meta.resultRef ?? null;
      const markers = markerList(meta);
      const firstItem = Array.isArray(payload?.items) && isObject(payload.items[0]) ? payload.items[0] : null;
      const domain = firstItem?.domain ?? payload?.domain ?? 'default';
      if (route === 'write' || route === 'detail:write') {
        const items = Array.isArray(payload?.items) ? payload.items : [];
        const { mapped } = mapWriteItemsToMarkers(items, markers, route);
        if (route === 'detail:write') {
          const ownerDefaults = deriveOwner(domain, { userId: identitySnapshot().userId });
          const results = items.map((item, index) => {
            const marker = markers.length > 0 ? mapped[index] : null;
            const body = marker ? markerBody(marker) : {};
            const resultId = markers.length > 0
              ? (marker?.nodeId ?? null)
              : (index === 0 ? id : null);
            const itemDomain = typeof item?.domain === 'string' ? item.domain : (typeof body.domain === 'string' ? body.domain : domain);
            const itemDetailKind = typeof item?.detailKind === 'string' ? item.detailKind : body.detailKind;
            const contentHash = typeof item?.contentHash === 'string'
              ? item.contentHash
              : (typeof body.contentHash === 'string'
                ? body.contentHash
                : (typeof item?.text === 'string' ? detailContentHash(item.text) : undefined));
            return {
              ...(typeof item?.clientItemId === 'string'
                ? { clientItemId: item.clientItemId }
                : (typeof body.clientItemId === 'string' ? { clientItemId: body.clientItemId } : {})),
              status: 'duplicate',
              id: resultId,
              type: 'detail_record',
              kind: 'detail_record',
              domain: itemDomain,
              detailKind: itemDetailKind,
              ...(typeof contentHash === 'string' ? { contentHash } : {}),
              ownerType: typeof body.ownerType === 'string' ? body.ownerType : ownerDefaults.ownerType,
              ownerId: typeof body.ownerId === 'string' ? body.ownerId : ownerDefaults.ownerId,
              duplicate: true,
            };
          });
          return {
            results,
            created: 0,
            duplicates: results.length,
            failed: 0,
            partial: false,
            evicted: [],
            degraded: false,
            replayed: true,
          };
        }
        const ownerDefaults = deriveOwner(domain, { userId: identitySnapshot().userId });
        const defaultNodeType = (kind) => {
          if (kind === 'episode' || kind === 'observation') return 'episode';
          if (kind === 'fact' || kind === 'preference') return 'fact';
          if (kind === 'skill') return 'skill';
          if (kind === 'entity') return 'entity';
          return 'fact';
        };
        const results = items.map((item, index) => {
          const marker = markers.length > 0 ? mapped[index] : null;
          const body = marker ? markerBody(marker) : {};
          const resultId = markers.length > 0
            ? (marker?.nodeId ?? null)
            : (index === 0 ? id : null);
          const itemDomain = item?.domain ?? body.domain ?? domain;
          const itemOwner = deriveOwner(itemDomain, { userId: identitySnapshot().userId });
          return {
            ...(typeof item?.clientItemId === 'string' ? { clientItemId: item.clientItemId } : {}),
            status: 'duplicate',
            id: resultId,
            type: typeof body.nodeType === 'string' ? body.nodeType : defaultNodeType(item?.kind),
            kind: item?.kind,
            domain: itemDomain,
            ownerType: typeof body.ownerType === 'string' ? body.ownerType : itemOwner.ownerType ?? ownerDefaults.ownerType,
            ownerId: typeof body.ownerId === 'string' ? body.ownerId : itemOwner.ownerId ?? ownerDefaults.ownerId,
            duplicate: true,
          };
        });
        return {
          results,
          created: 0,
          duplicates: results.length,
          failed: 0,
          partial: false,
          replayed: true,
        };
      }
      if (route === 'update') {
        const items = Array.isArray(payload?.items) ? payload.items : [];
        if (markers.length > 0) {
          const byId = new Map(markers.map((entry) => [entry.nodeId, entry]));
          const results = items.map((item) => {
            const entry = byId.get(item?.id);
            const body = markerBody(entry);
            const updatedAt = typeof body.updatedAt === 'number'
              ? body.updatedAt
              : (typeof entry?.nodeUpdatedAt === 'number' ? entry.nodeUpdatedAt : null);
            const validTo = typeof body.validTo === 'number'
              ? body.validTo
              : normalizeValidTo(entry?.nodeValidTo);
            return {
              id: typeof item?.id === 'string' ? item.id : null,
              status: 'updated',
              domain: typeof body.domain === 'string' ? body.domain : domain,
              ownerType: typeof body.ownerType === 'string' ? body.ownerType : 'other',
              ownerId: typeof body.ownerId === 'string' ? body.ownerId : domain,
              updatedAt,
              validTo,
            };
          });
          const updated = results.filter((entry) => entry.status === 'updated').length;
          return {
            results,
            updated,
            failed: results.length - updated,
            partial: results.length - updated > 0,
            replayed: true,
          };
        }
        return {
          results: [{ id, status: 'duplicate', duplicate: true, domain }],
          updated: 0, failed: 0, partial: false, replayed: true,
        };
      }
      if (route === 'delete') {
        const opData = isObject(meta.opData) ? meta.opData : null;
        const opResult = opData && isObject(opData.result) ? opData.result : null;
        const deleted = Array.isArray(opResult?.deletedIds)
          ? [...opResult.deletedIds]
          : (id ? [id] : []);
        const forbidden = Array.isArray(opResult?.forbiddenIds)
          ? opResult.forbiddenIds.filter((value) => typeof value === 'string')
          : [];
        const internal = Array.isArray(opResult?.internalIds)
          ? opResult.internalIds.filter((value) => typeof value === 'string')
          : [];
        const detailsDeleted = Array.isArray(opResult?.detailsDeleted)
          ? opResult.detailsDeleted.filter((value) => typeof value === 'string')
          : [];
        const excludedFromNotFound = new Set([...forbidden, ...internal]);
        const notFound = Array.isArray(opResult?.notFoundIds)
          ? opResult.notFoundIds.filter((value) => !excludedFromNotFound.has(value))
          : [];
        return {
          deleted,
          ...(typeof opData?.opId === 'string' ? { opId: opData.opId } : {}),
          ...(detailsDeleted.length > 0 ? { detailsDeleted } : {}),
          notFound,
          forbidden,
          internal,
          partial: notFound.length > 0 || forbidden.length > 0 || internal.length > 0,
          replayed: true,
        };
      }
      if (route === 'archive') {
        if (isObject(meta.replay)) {
          return {
            archived: Array.isArray(meta.replay.archived) ? [...meta.replay.archived] : [],
            unarchived: Array.isArray(meta.replay.unarchived) ? [...meta.replay.unarchived] : [],
            notFound: Array.isArray(meta.replay.notFound) ? [...meta.replay.notFound] : [],
            skipped: Array.isArray(meta.replay.skipped) ? [...meta.replay.skipped] : [],
            forbidden: Array.isArray(meta.replay.forbidden) ? [...meta.replay.forbidden] : [],
            internal: Array.isArray(meta.replay.internal) ? [...meta.replay.internal] : [],
            partial: meta.replay.partial === true,
            replayed: true,
          };
        }
        if (markers.length > 0) {
          const body = markerBody(markers[0]);
          const archived = markers.filter((entry) => markerBody(entry).kind !== 'unarchive').map((entry) => entry.nodeId);
          const unarchived = markers.filter((entry) => markerBody(entry).kind === 'unarchive').map((entry) => entry.nodeId);
          const notFound = markerIdList(markers[0], 'notFoundIds');
          const forbidden = markerIdList(markers[0], 'forbiddenIds');
          const internal = markerIdList(markers[0], 'internalIds');
          const skipped = markerIdList(markers[0], 'skippedIds');
          const payloadIds = Array.isArray(payload?.ids) ? [...new Set(payload.ids.filter((x) => typeof x === 'string'))] : [];
          const known = new Set([...archived, ...unarchived, ...notFound, ...forbidden, ...internal, ...skipped]);
          for (const idValue of payloadIds) {
            if (!known.has(idValue)) skipped.push(idValue);
          }
          void body;
          return {
            archived, unarchived, notFound, skipped, forbidden, internal,
            partial: notFound.length > 0 || forbidden.length > 0 || internal.length > 0,
            replayed: true,
          };
        }
        return {
          archived: id ? [id] : [], unarchived: [], notFound: [], skipped: [], forbidden: [], internal: [],
          partial: false, replayed: true,
        };
      }
      if (route === 'retire') {
        if (isObject(meta.replay)) {
          return {
            retired: Array.isArray(meta.replay.retired) ? [...meta.replay.retired] : [],
            skipped: Array.isArray(meta.replay.skipped) ? [...meta.replay.skipped] : [],
            notFound: Array.isArray(meta.replay.notFound) ? [...meta.replay.notFound] : [],
            forbidden: Array.isArray(meta.replay.forbidden) ? [...meta.replay.forbidden] : [],
            internal: Array.isArray(meta.replay.internal) ? [...meta.replay.internal] : [],
            partial: meta.replay.partial === true,
            replayed: true,
          };
        }
        if (markers.length > 0) {
          const retired = markers.map((entry) => entry.nodeId);
          const notFound = markerIdList(markers[0], 'notFoundIds');
          const forbidden = markerIdList(markers[0], 'forbiddenIds');
          const internal = markerIdList(markers[0], 'internalIds');
          const payloadIds = Array.isArray(payload?.ids)
            ? [...new Set(payload.ids.filter((x) => typeof x === 'string'))]
            : (Array.isArray(markerBody(markers[0]).requestedIds)
              ? [...new Set(markerBody(markers[0]).requestedIds.filter((x) => typeof x === 'string'))]
              : []);
          const retiredSet = new Set(retired);
          const known = new Set([...retired, ...notFound, ...forbidden, ...internal]);
          const skipped = payloadIds.filter((idValue) => !known.has(idValue) && !retiredSet.has(idValue));
          const partial = retired.length !== payloadIds.length;
          return {
            retired, skipped, notFound, forbidden, internal,
            partial,
            replayed: true,
          };
        }
        return {
          retired: id ? [id] : [], skipped: [], notFound: [], forbidden: [], internal: [],
          partial: false, replayed: true,
        };
      }
      if (route === 'detail:delete') {
        if (markers.length > 0) {
          const body = findDetailDeleteSnapshot(markers) ?? markerBody(markers[0]);
          const requested = Array.isArray(payload?.ids)
            ? [...new Set(payload.ids.filter((value) => typeof value === 'string'))]
            : [];
          const successSet = new Set(markers.map((entry) => entry.nodeId));
          const deleted = requested.filter((value) => successSet.has(value));
          const notFound = Array.isArray(body.notFoundIds)
            ? body.notFoundIds.filter((value) => typeof value === 'string')
            : [];
          const forbidden = Array.isArray(body.forbiddenIds)
            ? body.forbiddenIds.filter((value) => typeof value === 'string')
            : [];
          return {
            deleted,
            notFound,
            forbidden,
            partial: notFound.length > 0 || forbidden.length > 0,
            replayed: true,
          };
        }
        return {
          deleted: id ? [id] : [],
          notFound: [],
          forbidden: [],
          partial: false,
          replayed: true,
        };
      }
      if (route === 'internal-object') {
        return {
          data: { object: id ? { id, domain } : null, replayed: true },
          warnings: [],
          degraded: false,
        };
      }
      if (route === 'sync') {
        return { ...syncReplayDefaults(payload, meta.resultRef ?? null), replayed: true };
      }
      return { replayed: true, id };
    }

    function syncReplayDefaults(payload, resultRef = null) {
      const base = {
        synced: true,
        peerId: typeof payload?.peerId === 'string' ? payload.peerId : null,
        applied: 0,
        pushed: 0,
        duplicates: 0,
        conflicts: 0,
        tookMs: 0,
      };
      if (typeof resultRef === 'string' && resultRef.startsWith('sync:')) {
        const parts = resultRef.slice('sync:'.length).split(':');
        if (parts.length === 5 && parts.every((part) => /^[0-9]+$/.test(part))) {
          [base.applied, base.pushed, base.duplicates, base.conflicts, base.tookMs] = parts.map((part) => Number(part));
        }
      }
      return base;
    }

    function buildReplayFromReceipt(route, payload, receipt, extraMeta = null) {
      const parsedReplay = parseReplayMeta(receipt?.replay_meta);
      const hasMarkers = Array.isArray(extraMeta?.markers) && extraMeta.markers.length > 0;
      if ((route === 'delete' || route === 'detail:delete')
        && parsedReplay && parsedReplay.route === route && isObject(parsedReplay.data)) {
        return {
          data: { ...jsonClone(parsedReplay.data), replayed: true },
          warnings: replayReceiptWarnings(receipt?.warnings),
          degraded: false,
        };
      }
      if ((route === 'write' || route === 'detail:write') && !hasMarkers
        && parsedReplay && parsedReplay.route === route && isObject(parsedReplay.data)) {
        const snapshot = jsonClone(parsedReplay.data);
        if (Array.isArray(snapshot.results) && Array.isArray(payload?.items)) {
          for (let index = 0; index < snapshot.results.length; index += 1) {
            const entry = snapshot.results[index];
            const payloadItem = payload.items[index];
            if (isObject(entry) && typeof payloadItem?.clientItemId === 'string') {
              entry.clientItemId = payloadItem.clientItemId;
            }
          }
        }
        return {
          data: { ...snapshot, replayed: true },
          warnings: replayReceiptWarnings(receipt?.warnings),
          degraded: false,
        };
      }
      const meta = {
        resultKind: receipt.result_kind,
        resultRef: receipt.result_ref,
        nodeId: receipt.node_id,
        revision: receipt.revision,
        warnings: receipt.warnings,
        ...(parsedReplay && parsedReplay.route === route ? { replay: parsedReplay } : {}),
        ...(isObject(extraMeta) ? extraMeta : {}),
      };
      const replay = buildMinimalReplay(route, payload, meta);
      if (route === 'internal-object' && isObject(replay)) {
        return {
          data: replay.data,
          warnings: [],
          degraded: false,
        };
      }
      return {
        data: replay,
        warnings: replayReceiptWarnings(receipt?.warnings),
        degraded: false,
      };
    }

    function shouldCacheResult(route, payload, result) {
      if (result?.data?.partial === true && route !== 'archive' && route !== 'retire' && route !== 'delete' && route !== 'detail:delete') return false;
      if (typeof result?.data?.failed === 'number' && result.data.failed > 0) return false;
      if ((route === 'write' || route === 'detail:write') && Array.isArray(payload.items)) {
        const results = result?.data?.results;
        const expectedIds = payload.items.map((item) => item?.clientItemId).filter((id) => typeof id === 'string');
        const actualIds = Array.isArray(results)
          ? results.map((entry) => entry?.clientItemId).filter((id) => typeof id === 'string')
          : [];
        const allHaveClientItemIds = expectedIds.length === payload.items.length;
        const hasUnexpected = allHaveClientItemIds && actualIds.some((id) => !expectedIds.includes(id));
        const hasMissing = allHaveClientItemIds && expectedIds.some((id) => !actualIds.includes(id));
        const hasFailedResult = Array.isArray(results) && results.some((entry) =>
          entry?.status !== 'created' && entry?.status !== 'duplicate');
        const hasMalformedSuccess = Array.isArray(results) && results.some((entry) => {
          if (!isObject(entry) || (entry.status !== 'created' && entry.status !== 'duplicate')) return false;
          if (typeof entry.id !== 'string' || entry.id.trim().length === 0) return true;
          if ((route === 'write' || route === 'detail:write')
            && (typeof entry.domain !== 'string' || entry.domain.trim().length === 0)) return true;
          if (route === 'detail:write'
            && (typeof entry.detailKind !== 'string' || entry.detailKind.trim().length === 0)) return true;
          return false;
        });
        if (!Array.isArray(results)
          || results.length !== payload.items.length
          || hasUnexpected || hasMissing || hasFailedResult || hasMalformedSuccess) {
          return false;
        }
      }
      return true;
    }

    function runIdempotencyMaintenance() {
      if (idempotencyMaintenanceRun) return idempotencyMaintenanceRun;
      const at = now();
      idempotencyMaintenanceStatus.lastAttemptAt = at;
      idempotencyMaintenanceRun = (async () => {
        try {
          l1Prune(at);
          let removed = 0;
          let count = l1Cache.size;
          let bytes = l1State.bytes;
          if (l1State.l2) {
            const result = await l1State.l2.maintenance();
            removed = result.removed;
            count = result.count;
            bytes = result.bytes;
            for (const warning of l1State.l2.getWarnings()) l1State.warnings.add(warning);
          }
          const oldestAt = l1Cache.size > 0
            ? Math.min(...[...l1Cache.values()].map((entry) => entry.createdAt ?? at)) : null;
          idempotencyMaintenanceStatus.lastSuccessAt = at;
          idempotencyMaintenanceStatus.lastError = null;
          idempotencyMaintenanceStatus.lastResult = {
            removed,
            count,
            bytes,
            oldestAgeMs: oldestAt === null ? null : Math.max(0, at - oldestAt),
            at,
            storeMode: currentStoreMode(),
          };
          return idempotencyMaintenanceStatus.lastResult;
        } catch (error) {
          const code = typeof error?.code === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(error.code)
            ? error.code
            : 'idempotency_maintenance_failed';
          idempotencyMaintenanceStatus.lastError = { code, at };
          return idempotencyMaintenanceStatus.lastError;
        } finally {
          idempotencyMaintenanceRun = null;
        }
      })();
      return idempotencyMaintenanceRun;
    }

    function startIdempotencyMaintenance() {
      if (idempotencyTimer || disposed) return;
      idempotencyTimer = setIntervalFn(() => {
        void runIdempotencyMaintenance();
        void runCheckpointMaintenance();
      }, idempotencyMaintenanceStatus.intervalMs);
      idempotencyTimer?.unref?.();
      idempotencyMaintenanceStatus.running = true;
      checkpointMaintenanceStatus.running = true;
      void runIdempotencyMaintenance();
      void runCheckpointMaintenance();
    }

    function stopIdempotencyMaintenance() {
      if (idempotencyTimer) {
        clearIntervalFn(idempotencyTimer);
        idempotencyTimer = null;
      }
      idempotencyMaintenanceStatus.running = false;
    }

    async function idempotencyStatusData() {
      if (!graphOnlyMode() && idempotencyInternalMode() !== 'l1-only' && !l1State.l2 && !l1State.l2Error) {
        await ensureIdempotencyStore();
      }
      await ensureCapabilityBarrier();
      const barrierRuntime = capabilityBarrier;
      const barrierStatus = barrierRuntime ? await barrierRuntime.status().catch(() => null) : null;
      const barrierReady = barrierRuntime ? barrierRuntime.isHealthy() : !capabilityBarrierError;
      const mode = currentStoreMode();
      if (mode === 'l1-only') l1State.warnings.add('idempotency_l1_only');
      // §2.7 L1-only reason 契约见 resolveIdempotencyL1OnlyReason 文档。
      const l1OnlyReason = resolveIdempotencyL1OnlyReason({
        l2ErrorCode: l1State.l2Error?.code ?? null,
        internalMode: idempotencyInternalMode(),
        storeMode: mode,
      });
      let l2Stats = null;
      if (l1State.l2) {
        try {
          l2Stats = await l1State.l2.stats();
          for (const warning of l2Stats.warnings) l1State.warnings.add(warning);
        } catch {
          l2Stats = null;
        }
      }
      const barrierWarnings = [...(barrierStatus?.warnings ?? [])];
      if (!barrierReady) {
        const barrierWarning = barrierStatus?.state === 'recovery_pending'
          ? 'barrier_recovery_pending'
          : 'barrier_corrupt';
        if (!barrierWarnings.includes(barrierWarning)) barrierWarnings.push(barrierWarning);
      }
      return {
        running: idempotencyMaintenanceStatus.running,
        intervalMs: idempotencyMaintenanceStatus.intervalMs,
        lastAttemptAt: idempotencyMaintenanceStatus.lastAttemptAt,
        lastSuccessAt: idempotencyMaintenanceStatus.lastSuccessAt,
        lastError: idempotencyMaintenanceStatus.lastError,
        lastResult: idempotencyMaintenanceStatus.lastResult,
        ready: barrierReady,
        store: {
          mode,
          sqlite: {
            available: mode === 'sqlite',
            ...(l1OnlyReason ? { reason: l1OnlyReason } : {}),
            ...(l2Stats
              ? {
                provider: l2Stats.provider,
                count: l2Stats.count,
                logicalBytes: l2Stats.logicalBytes,
                walBytes: l2Stats.walBytes,
              }
              : {}),
          },
          l1: { entries: l1Cache.size, bytes: l1State.bytes, maxEntries: L1_MAX_ENTRIES, maxBytes: L1_MAX_BYTES },
        },
        ...(barrierStatus ? { barrier: barrierStatus } : {}),
        warnings: [
          ...l1State.warnings,
          ...barrierWarnings,
        ],
      };
    }

    async function storageMetaStatusData() {
      const appValue = getApp?.() ?? null;
      const storage = appValue?.storage ?? null;
      if (!storage || typeof storage.getStorageMeta !== 'function') {
        return { meta: null, warnings: [] };
      }
      try {
        const meta = await storage.getStorageMeta();
        const filters = isObject(meta.opPurgeFilters) ? meta.opPurgeFilters : {};
        const count = Object.keys(filters).length;
        const bytes = Buffer.byteLength(canonicalJson(filters), 'utf8');
        const limit = 128 * 1024;
        const state = bytes >= limit ? 'full' : bytes >= Math.floor(limit * 0.8) ? 'near' : 'ok';
        const progressKeys = Object.keys(meta).filter((key) => key.startsWith('progress:'));
        const requestKeys = Object.keys(meta).filter((key) => key.startsWith('request:'));
        const progressBytes = progressKeys.reduce((sum, key) => sum + Buffer.byteLength(canonicalJson(meta[key]), 'utf8'), 0);
        const requestBytes = requestKeys.reduce((sum, key) => sum + Buffer.byteLength(canonicalJson(meta[key]), 'utf8'), 0);
        const totalBytes = Buffer.byteLength(canonicalJson(meta), 'utf8');
        const warnings = [];
        if (state === 'near') warnings.push('op_purge_filters_near_full');
        if (state === 'full') warnings.push('op_purge_filters_full');
        return {
          meta: {
            storageWriteEpoch: typeof meta.storageWriteEpoch === 'number' ? meta.storageWriteEpoch : 0,
            authorCounter: typeof meta.authorCounter === 'number' ? meta.authorCounter : 0,
            opPurgeFilters: { count, bytes, limit, state },
            progress: { count: progressKeys.length, bytes: progressBytes, limitBytes: 256 * 1024, limitCount: 1000 },
            requestMarkers: { count: requestKeys.length, bytes: requestBytes, limitBytes: 64 * 1024, limitCount: 1000 },
            totalBytes,
            limitBytes: 512 * 1024,
          },
          warnings,
        };
      } catch {
        return { meta: null, warnings: ['storage_meta_unavailable'] };
      }
    }

  const handle = async function handleMemoryCapabilityRequest({ req, res, url, body }) {
    const path = url?.pathname ?? '';
    if (!isMemoryCapabilityPath(path)) return false;

    const requestId = requestIdOf(req);
    res.setHeader('x-request-id', requestId);
    res.setHeader('x-mebular-capability-version', String(CAPABILITY_API_VERSION));
    res.setHeader('x-mebular-degraded', 'false');
    let requestAttestation = null;
    let requestWarnings = [];

    const sendOk = (data, warnings = [], status = 200, degraded = false) => {
      res.setHeader('x-mebular-degraded', String(degraded));
      res.statusCode = status;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify({
        ok: true,
        requestId,
        capabilityVersion: CAPABILITY_API_VERSION,
        data,
        warnings,
        degraded,
      }));
      return true;
    };

    const sendError = (status, code, message, details, retryable = false) => {
      res.statusCode = status;
      if (status === 503 && retryable) res.setHeader('retry-after', '1');
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify({
        ok: false,
        requestId,
        capabilityVersion: CAPABILITY_API_VERSION,
        error: {
          code,
          message,
          retryable,
          ...(details !== undefined ? { details } : {}),
        },
      }));
      return true;
    };

    const service = () => {
      const value = getService?.() ?? null;
      if (!value) {
        throw new CapabilityError(503, 'capability_unavailable', '记忆服务尚未初始化', undefined, true);
      }
      return factRuntime.instrumentService(value);
    };

    const app = () => getApp?.() ?? null;

    /**
     * 状态/域统计唯一来源：MemoryService.stats()。
     * 兼容测试/旧运行时没有 stats 的情况时只回落到 status 计数，绝不扫描图另造统计。
     */
    async function statsFor(currentService) {
      if (currentService && typeof currentService.stats === 'function') {
        return await currentService.stats();
      }
      const status = currentService && typeof currentService.status === 'function'
        ? await currentService.status()
        : null;
      const nodes = typeof status?.nodeCount === 'number' ? status.nodeCount : 0;
      return {
        nodeCount: nodes,
        edgeCount: typeof status?.edgeCount === 'number' ? status.edgeCount : 0,
        counts: {
          nodes,
          memoryRecords: 0,
          compacts: 0,
          checkpoints: 0,
          selfRecords: 0,
        },
        domains: [],
      };
    }

    /**
     * 同步状态唯一来源：MemoryService.syncStatus()。
     * 兼容旧运行时只回落到 status 的同一组字段，不读 app.sync 另造一份。
     */
    async function syncStatusFor(currentService) {
      if (currentService && typeof currentService.syncStatus === 'function') {
        return await currentService.syncStatus();
      }
      const status = currentService && typeof currentService.status === 'function'
        ? await currentService.status()
        : null;
      return {
        running: status?.running === true,
        pendingEventCount: typeof status?.pendingEventCount === 'number' ? status.pendingEventCount : 0,
        lastSyncAt: typeof status?.lastSyncAt === 'number' ? status.lastSyncAt : null,
        isSyncing: status?.isSyncing === true,
      };
    }

    const requireObjectBody = () => {
      if (!body || body.length === 0) {
        throw new CapabilityError(400, 'invalid_request', '请求体必须是 JSON 对象');
      }
      let parsed;
      try {
        parsed = JSON.parse(body.toString('utf-8'));
      } catch {
        throw new CapabilityError(400, 'invalid_request', '请求体不是合法 JSON');
      }
      if (!isObject(parsed)) {
        throw new CapabilityError(400, 'invalid_request', '请求体必须是 JSON 对象');
      }
      return parsed;
    };

    function idempotencyKeyOf(req, payload) {
      const header = req?.headers?.['idempotency-key'];
      if (requestAttestation?.attested && typeof header === 'string' && Buffer.byteLength(header, 'utf8') <= 256 && /^[A-Za-z0-9._:-]+$/u.test(header)) return header;
      if (hasValue(header) && header !== '') {
        if (typeof header !== 'string' || !IDEMPOTENCY_KEY_RE.test(header)) {
          throw new CapabilityError(400, 'invalid_request', 'Idempotency-Key 格式非法', { field: 'Idempotency-Key' });
        }
        return header;
      }
      if (hasValue(payload?.requestId)) {
        if (typeof payload.requestId !== 'string' || !IDEMPOTENCY_KEY_RE.test(payload.requestId)) {
          throw new CapabilityError(400, 'invalid_request', 'requestId 格式非法', { field: 'requestId' });
        }
        return payload.requestId;
      }
      return null;
    }

    const prepareRequestAttestation = (route, payload, actor, rawBody) => prepareAttestedRouteRequest({
      req, route, payload, actor, rawBody,
      keyring: provenanceKeyring, replayCache: provenanceReplayCache, now: now(),
    });
    const rejectUnsupportedAttestationRoute = () => rejectUnsupportedAttestationHeaders(req, url?.pathname ?? null);

    async function deleteOpDataForReplay(storage, payload, tokenId, key, opIndex) {
      if (typeof key !== 'string' || key.length === 0) return null;
      let ids;
      try {
        ids = parseIdList(payload, { max: 512 });
      } catch {
        return null;
      }
      if (ids.length > 128) return null;
      const requestedDomain = typeof payload?.domain === 'string' && payload.domain.trim().length > 0
        ? normalizeNamespace(payload.domain) : 'default';
      const targetById = new Map();
      for (const id of ids) {
        let node = null;
        try {
          node = await storage.getNode(id);
        } catch {
          return null;
        }
        targetById.set(id, node?.namespace ? normalizeNamespace(node.namespace) : requestedDomain);
      }
      const sortedTargets = ids
        .map((id) => ({ id, namespace: targetById.get(id) }))
        .sort((a, b) => (a.id !== b.id ? (a.id < b.id ? -1 : 1) : (a.namespace < b.namespace ? -1 : a.namespace > b.namespace ? 1 : 0)));
      const namespaces = [...new Set(sortedTargets.map((target) => target.namespace))].sort();
      const primaryNamespace = namespaces[0] ?? requestedDomain;
      const keyHash = sha256Hex(canonicalJson({ tokenId, route: 'delete', key }));
      const scopeHash = computeDeleteScopeHash(primaryNamespace, keyHash);
      const requestHash = computeDeleteRequestHash(primaryNamespace, keyHash, sortedTargets);
      const opEntry = opIndex.lookup(scopeHash);
      if (!opEntry || opEntry.op !== 'delete' || opEntry.requestHash !== requestHash) return null;
      return opEntry.data;
    }

    function ensureIndexListener(appValue) {
      const coordinator = appValue?.storage?.getCoordinator?.() ?? null;
      if (!coordinator || typeof coordinator.onCommittedLocalEvents !== 'function') return;
      if (indexListenerCoordinator === coordinator && indexListenerUnsubscribe) return;
      if (indexListenerUnsubscribe) {
        try { indexListenerUnsubscribe(); } catch { /* ignore */ }
        indexListenerUnsubscribe = null;
      }
      indexListenerCoordinator = coordinator;
      pendingIndexBatches = [];
      pendingIndexEventCount = 0;
      indexListenerUnsubscribe = coordinator.onCommittedLocalEvents((events) => {
        factRuntime.noteWrite();
        if (!Array.isArray(events) || events.length === 0) return;
        // P2：仅 active keyed 请求窗口内缓冲必要索引事件；窗口外丢弃并令索引 stale（下次按 durable 重建）。
        if (activeKeyedWindows <= 0) {
          markIndexesStale();
          return;
        }
        const slim = [];
        let markerStale = false;
        let staleAll = false;
        for (const event of events) {
          const type = isObject(event) && typeof event.type === 'string' ? event.type : '';
          // P2：edge 事件不影响 marker/op/supersession 索引，可安全忽略但本 commit 仍占一个 epoch batch。
          if (type === 'edge_created' || type === 'edge_updated' || type === 'edge_deleted') continue;
          // tag_added/tag_removed 推进 marker node 的 updatedAt（投影/tag 排序），仅 markerIndex 需重建。
          if (type === 'tag_added' || type === 'tag_removed') {
            markerStale = true;
            continue;
          }
          const reduced = slimIndexEvent(event);
          if (!reduced) {
            staleAll = true;
            break;
          }
          slim.push(reduced);
        }
        if (staleAll) {
          pendingIndexBatches = [];
          pendingIndexEventCount = 0;
          markIndexesStale();
          return;
        }
        if (markerStale) markerIndex.builtStorageEpoch = -1;
        if (pendingIndexBatches.length >= PENDING_INDEX_MAX_BATCHES
          || pendingIndexEventCount + slim.length > PENDING_INDEX_MAX_EVENTS) {
          pendingIndexBatches = [];
          pendingIndexEventCount = 0;
          markIndexesStale();
          return;
        }
        // 即使 slim 为空（仅 edge 事件）也记录本次 commit 数，保证 op/sup 可安全推进 epoch。
        pendingIndexBatches.push(slim);
        pendingIndexEventCount += slim.length;
      });
    }

    function slimIndexEvent(event) {
      if (!isObject(event) || typeof event.type !== 'string') return null;
      if (event.type === 'node_created' || event.type === 'node_updated') {
        const node = event.type === 'node_created' ? event.data?.node : event.data?.newVersion;
        if (!isObject(node)) return null;
        const marker = isObject(node.metadata?.idempotency) ? node.metadata.idempotency : null;
        const reducedNode = {
          id: node.id,
          ...(typeof node.deletedAt === 'number' ? { deletedAt: node.deletedAt } : {}),
          ...(typeof node.updatedAt === 'number' ? { updatedAt: node.updatedAt } : {}),
          ...(typeof node.validTo === 'number' ? { validTo: node.validTo } : {}),
          ...(marker ? { metadata: { idempotency: jsonClone(marker) } } : {}),
        };
        return event.type === 'node_created'
          ? { type: 'node_created', data: { node: reducedNode } }
          : { type: 'node_updated', data: { newVersion: reducedNode } };
      }
      if (event.type === 'node_deleted') {
        const nodeId = event.data?.nodeId;
        return typeof nodeId === 'string' ? { type: 'node_deleted', data: { nodeId } } : null;
      }
      if (event.type === 'internal_object_op') {
        return { type: 'internal_object_op', data: jsonClone(event.data ?? {}) };
      }
      return null;
    }

    function markIndexesStale() {
      markerIndex.builtStorageEpoch = -1;
      opIndex.builtStorageEpoch = -1;
      supIndex.builtStorageEpoch = -1;
    }

    async function ensureIndexesCurrent(storage) {
      try {
        const targetEpoch = await storage.getCommittedWriteEpoch();
        await opIndex.refreshIfStale(storage, targetEpoch);
        await supIndex.refreshIfStale(storage, targetEpoch);
        await markerIndex.refreshIfStale(storage, targetEpoch);
        const currentEpoch = await storage.getCommittedWriteEpoch();
        if (opIndex.builtStorageEpoch !== currentEpoch
          || supIndex.builtStorageEpoch !== currentEpoch
          || markerIndex.builtStorageEpoch !== currentEpoch) {
          throw new CapabilityError(503, 'idempotency_authority_unavailable', '幂等索引尚未与 durable epoch 一致', undefined, true);
        }
        pendingIndexBatches = [];
        pendingIndexEventCount = 0;
        return currentEpoch;
      } catch (error) {
        if (error instanceof CapabilityError) throw error;
        const mapped = mapStorageDomainError(error);
        if (mapped) throw mapped;
        throw new CapabilityError(503, 'idempotency_authority_unavailable', '幂等索引读取失败', undefined, true);
      }
    }

    function applyIndexEvents(events, options = {}) {
      const updateMarker = options.marker !== false;
      const updateOps = options.op !== false;
      for (const event of events) {
        if (!event || typeof event !== 'object') continue;
        if (updateMarker) {
          if (event.type === 'node_created') {
            const node = event.data?.node;
            if (isObject(node)) markerIndex.noteNode(node);
          } else if (event.type === 'node_updated') {
            const node = event.data?.newVersion;
            if (isObject(node)) markerIndex.noteNode(node);
          } else if (event.type === 'node_deleted') {
            const nodeId = event.data?.nodeId;
            if (typeof nodeId === 'string') markerIndex.noteDeleted(nodeId);
          }
        }
        if (updateOps && event.type === 'internal_object_op') {
          opIndex.noteEvent(event);
          supIndex.noteEvent(event);
        }
      }
    }

    async function maintainIndexesAfterCommit(storage, baselineEpoch) {
      if (!storage || baselineEpoch < 0) return;
      const batches = pendingIndexBatches;
      pendingIndexBatches = [];
      pendingIndexEventCount = 0;
      if (batches.length === 0) return;
      try {
        // P2：按索引独立 epoch 推进；tag 事件只令 markerIndex stale，op/sup 仍可增量推进不重建。
        const opOk = opIndex.builtStorageEpoch === baselineEpoch
          && supIndex.builtStorageEpoch === baselineEpoch;
        const markerOk = markerIndex.builtStorageEpoch === baselineEpoch;
        if (!opOk && !markerOk) return;
        const epochAfter = await storage.getCommittedWriteEpoch();
        if (epochAfter !== baselineEpoch + batches.length) return;
        for (const events of batches) {
          applyIndexEvents(events, { marker: markerOk, op: opOk });
        }
        if (opOk) {
          opIndex.noteBuiltEpoch(epochAfter);
          supIndex.noteBuiltEpoch(epochAfter);
        }
        if (markerOk) markerIndex.noteBuiltEpoch(epochAfter);
      } catch {
        // 增量维护失败时保持旧 builtStorageEpoch，下一次请求按 durable fresh 重建/503。
      }
    }

    async function loadReplayMarkers(storage, scopeHash, route, payload) {
      const epoch = await ensureIndexesCurrent(storage);
      const markers = markerIndex.lookupAll(scopeHash);
      if (markers.length === 0) return { markers, complete: false, epoch };
      return { markers, complete: markerReplayComplete(route, payload, { markers }), epoch };
    }

    async function detailDeleteSnapshotPurgeAffected(storage, snapshotBody) {
      if (!storage || typeof storage.getNode !== 'function' || !isObject(snapshotBody)) return false;
      const ids = new Set();
      for (const field of ['forbiddenIds', 'notFoundPresentIds']) {
        const list = snapshotBody[field];
        if (!Array.isArray(list)) continue;
        for (const id of list) if (typeof id === 'string') ids.add(id);
      }
      for (const id of ids) {
        try {
          if ((await storage.getNode(id)) === null) return true;
        } catch {
          return false;
        }
      }
      return false;
    }

    async function detailDeletePurgeAffected(storage, payload, markers) {
      if (!storage || typeof storage.getNode !== 'function') return false;
      const entries = Array.isArray(markers) ? markers : [];
      const snapshot = detailDeleteMarkerSnapshot(entries);
      if (!snapshot) return false;
      const ids = Array.isArray(payload?.ids)
        ? [...new Set(payload.ids.filter((value) => typeof value === 'string'))]
        : [];
      if (ids.length === 0) return false;
      const markerIds = new Set(entries.map((entry) => entry?.nodeId));
      const missingIds = ids.filter((id) => !markerIds.has(id));
      if (missingIds.length === 0) return false;
      const nodeGone = async (id) => {
        try { return (await storage.getNode(id)) === null; } catch { return false; }
      };
      if (snapshot.snapshotBody) {
        // 摘要已认证：missing ID 若不在 notFound/forbidden 快照，只可能是被 purge 清掉的 tombstone。
        const snapshotNotFound = new Set(snapshot.snapshotBody.notFoundIds);
        const snapshotForbidden = new Set(snapshot.snapshotBody.forbiddenIds);
        let confirmed = false;
        for (const id of missingIds) {
          if (snapshotNotFound.has(id) || snapshotForbidden.has(id)) continue;
          if (!(await nodeGone(id))) return false;
          confirmed = true;
        }
        return confirmed;
      }
      // 快照 primary 被 purge：仅当 marker 集一致指向的 snapshotNodeId 不在 marker 集且节点已物理清除时确认。
      if (markerIds.has(snapshot.snapshotNodeId)) return false;
      if (!ids.includes(snapshot.snapshotNodeId)) return false;
      return nodeGone(snapshot.snapshotNodeId);
    }

    const applyL1OnlyDisclosure = (result, route) => applyL1OnlyDisclosureWithMode(result, route, { graphOnly: graphOnlyMode(), mode: currentStoreMode() });

    async function withIdempotency(route, payload, tokenId, execute, options = {}) {
      ensurePurgeListener();
      const appValue = app();
      const coordinator = appValue?.storage?.getCoordinator?.() ?? null;
      ensureIndexListener(appValue);
      if (!graphOnlyMode() && idempotencyInternalMode() !== 'l1-only') {
        await ensureIdempotencyStore();
      }
      const key = idempotencyKeyOf(req, payload);
      const scopeHeader = String(req?.headers?.['x-mebular-idempotency-scope'] ?? '').trim();
      const v2 = scopeHeader === '2';
      if (v2) res.setHeader('x-mebular-idempotency-scope', '2');
      const modeForHeader = currentStoreMode();
      if (route !== 'sync' && route !== 'internal-object') {
        if (modeForHeader === 'graph-only') res.setHeader('x-mebular-idempotency', 'l1-only');
        else if (modeForHeader === 'l1-only') res.setHeader('x-mebular-idempotency', 'unavailable');
      }
      const runInner = async (session, guardDeletion = null) => {
        const permit = session?.permit;
        // P1-1：所有写路径（含 keyless）在进入 execute 前都必须通过独立 durable barrier 健康检查；
        // barrier 打开失败时 capabilityBarrier 为 null，绝不能当作“无需阻断”而跳过。
        let barrier = null;
        if (!graphOnlyMode() && idempotencyInternalMode() !== 'l1-only' && home) {
          await ensureCapabilityBarrier();
          barrier = capabilityBarrier;
          if (capabilityBarrierError || !barrier || !barrier.isHealthy()) {
            throw new CapabilityError(503, 'barrier_corrupt', '独立 durable barrier 不可用/损坏，等待 rebuildBarrier 修复', undefined, false);
          }
        }
        if (key === null) {
          // keyless 请求不持索引缓冲；但 barrier 健康检查不能跳过。
          if (guardDeletion) await guardDeletion();
          const result = await execute({ permit, idempotency: null });
          pendingIndexBatches = [];
          pendingIndexEventCount = 0;
          return result;
        }
        const keyToken = options.scopeHash ? `b1:${options.actor ?? 'none'}` : (tokenId ?? 'none');
        const hashPayload = requestAttestation?.route === '/write' ? stripAttestationTimeFieldsForIdempotency(payload, '/write') : payload;
        const requestHash = sha256Hex(canonicalJson(hashPayload));
        const scopeHash = options.scopeHash ?? l2ScopeHash(keyToken, route, key);
        if (barrier) {
          try {
            const activeHold = await barrier.findActiveHold({ scopeHash, oldRequestId: key });
            if (activeHold) {
              throw new CapabilityError(409, 'idempotency_reconcile_in_progress', '该幂等键正在自动 reconcile 中，稍后重试', {
                scopeHash,
                holdToken: activeHold.holdToken,
                attempt: activeHold.attempt,
              }, true);
            }
          } catch (error) {
            if (error instanceof CapabilityError) throw error;
            throw new CapabilityError(503, 'barrier_corrupt', '独立 durable barrier 读取失败', undefined, false);
          }
        }
        const context = {
          permit,
          idempotency: {
            key,
            route,
            tokenId: keyToken,
            scopeHash,
            requestHash,
            v2,
            storeMode: modeForHeader,
          },
        };
        const storage = appValue?.storage;
        let baselineEpoch = -1;
        // 1) 统一索引（durable epoch 一致性 + frozen consistent read 重建；失败抛 503 保留原错误码）
        if (storage) {
          baselineEpoch = await ensureIndexesCurrent(storage);
          const superseded = supIndex.lookup(scopeHash, key);
          if (superseded) {
            throw new CapabilityError(409, 'idempotency_superseded', '该幂等键已被 re-intent 新 operation 替代', {
              oldScopeHash: superseded.oldScopeHash,
              reintentOpId: superseded.reintentOpId,
              newId: superseded.newId,
            }, false);
          }
          // delete 的 inner scopeHash 由 namespace+keyHash 派生（core 契约），与 outer L2 scope 域不同；
          // 该路由的重复由 handleDelete->commitInternalObject(opRecord) 权威去重，不走 outer opIndex 命中分支。
          const opEntry = route === 'delete' ? null : opIndex.lookup(scopeHash);
          if (opEntry) {
            if (opEntry.requestHash === requestHash) {
              const replay = buildMinimalReplay(route, payload, {
                nodeId: null,
                resultRef: opEntry.opId,
                resultKind: 'op_record',
                warnings: [],
                ...(opEntry.op === 'delete' ? { opData: opEntry.data } : {}),
              });
              return {
                data: { ...replay, replayed: true },
                warnings: [],
                degraded: false,
              };
            }
            throw new CapabilityError(409, 'idempotency_conflict', '同一幂等键对应了不同请求体', { key, route });
          }
        }
        // 2) L1
        const l1Entry = l1CacheGet(scopeHash, requestHash);
        if (l1Entry) {
          if (l1Entry.migratedOnly || l1Entry.data === null) {
            const replay = buildMinimalReplay(route, payload, l1Entry);
            return { data: { ...replay, replayed: true }, warnings: jsonClone(l1Entry.warnings ?? []), degraded: l1Entry.degraded === true };
          }
          return {
            data: { ...jsonClone(l1Entry.data), replayed: true },
            warnings: jsonClone(l1Entry.warnings ?? []),
            degraded: l1Entry.degraded === true,
          };
        }
        // 3) L2
        let receiptMatched = false;
        let purgeReplayFallback = false;
        if (l1State.l2) {
          let receipt;
          try {
            receipt = await l1State.l2.lookup(scopeHash);
          } catch {
            receipt = null;
          }
          if (receipt) {
            receiptMatched = true;
            if (receipt.request_hash !== requestHash) {
              throw new CapabilityError(409, 'idempotency_conflict', '同一幂等键对应了不同请求体', { key, route });
            }
            // L2 receipt 只保存最小幂等元数据；所有带 marker 的写路由 lookupAll 重建完整响应。
            let receiptExtra = null;
            let canUseReceipt = true;
            if (storage) {
              if (route === 'write' || route === 'detail:write' || route === 'update' || route === 'archive' || route === 'retire' || route === 'detail:delete') {
                const loaded = await loadReplayMarkers(storage, scopeHash, route, payload);
                baselineEpoch = loaded.epoch;
                if (route === 'write' || route === 'detail:write') {
                  // P1/P2：完整 marker 用 marker 重建；marker 不完整（含混合 duplicate+create）时
                  // 若 receipt 带有完整结果快照 replay_meta 优先按快照重放（保留 created/duplicate 状态），
                  // 否则（如零 marker 全 duplicate 新 key 无快照）落回 execute 做 zero-new 补齐。
                  const parsedReplay = parseReplayMeta(receipt.replay_meta);
                  if (loaded.complete) receiptExtra = { markers: loaded.markers };
                  else if (parsedReplay && parsedReplay.route === route && isObject(parsedReplay.data)) receiptExtra = {};
                  else canUseReceipt = false;
                } else if (route === 'detail:delete') {
                  if (loaded.complete) {
                    const snapshot = detailDeleteMarkerSnapshot(loaded.markers);
                    if (snapshot?.snapshotBody
                      && await detailDeleteSnapshotPurgeAffected(storage, snapshot.snapshotBody)) {
                      canUseReceipt = false;
                      purgeReplayFallback = true;
                    } else receiptExtra = { markers: loaded.markers };
                  } else if (loaded.markers.length === 0) {
                    const parsedReplay = parseReplayMeta(receipt.replay_meta);
                    if (parsedReplay && parsedReplay.route === route && isObject(parsedReplay.data)) receiptExtra = {};
                    else canUseReceipt = false;
                  } else if (await detailDeletePurgeAffected(storage, payload, loaded.markers)) {
                    // P2：primary snapshot 节点被 namespace purge 清掉时按 purge 语义落回 execute + warning，不永久 503。
                    canUseReceipt = false;
                    purgeReplayFallback = true;
                  } else throw new CapabilityError(503, 'idempotency_authority_unavailable', 'detail:delete marker 快照不完整，拒绝不完整重放', { route }, true);
                } else if (route === 'archive' || route === 'retire') {
                  if (loaded.complete) receiptExtra = { markers: loaded.markers };
                  else {
                    const replay = parseReplayMeta(receipt.replay_meta);
                    if (replay && replay.route === route) {
                      receiptExtra = { replay };
                    } else {
                      throw new CapabilityError(
                        503,
                        'idempotency_authority_unavailable',
                        '幂等 marker 集不完整，拒绝不完整重放',
                        { route },
                        true,
                      );
                    }
                  }
                } else if (!loaded.complete) {
                  throw new CapabilityError(
                    503,
                    'idempotency_authority_unavailable',
                    '幂等 marker 集不完整，拒绝不完整重放',
                    { route },
                    true,
                  );
                } else {
                  receiptExtra = { markers: loaded.markers };
                }
              } else if (route === 'delete') {
                const opData = await deleteOpDataForReplay(storage, payload, keyToken, key, opIndex);
                if (opData) receiptExtra = { opData };
              }
            }
            if (canUseReceipt) {
              const replay = buildReplayFromReceipt(route, payload, receipt, receiptExtra);
              l1CacheSet(scopeHash, {
                requestHash,
                createdAt: receipt.created_at,
                expiresAt: receipt.expires_at,
                resultKind: receipt.result_kind,
                resultRef: receipt.result_ref,
                nodeId: receipt.node_id,
                revision: receipt.revision,
                namespaceHash: receipt.namespace_hash,
                data: replay.data,
                warnings: jsonClone(replay.warnings),
                degraded: replay.degraded === true,
              });
              return replay;
            }
          }
        }
        // 4) graph marker（L2 丢失/驱逐后的权威零新恢复；不完整 marker 不返回伪完整结果）
        if (storage) {
          const currentEpoch = await ensureIndexesCurrent(storage);
          baselineEpoch = currentEpoch;
          const markerEntries = markerIndex.lookupAll(scopeHash);
          const markerEntry = markerEntries[0] ?? null;
          if (markerEntry) {
            if (markerEntries.some((entry) => entry.requestHash !== requestHash)) {
              throw new CapabilityError(409, 'idempotency_conflict', '同一幂等键对应了不同请求体', { key, route });
            }
            let complete = markerReplayComplete(route, payload, { markers: markerEntries });
            if (route === 'detail:delete' && complete) {
              const snapshot = detailDeleteMarkerSnapshot(markerEntries);
              if (snapshot?.snapshotBody
                && await detailDeleteSnapshotPurgeAffected(storage, snapshot.snapshotBody)) {
                complete = false;
                purgeReplayFallback = true;
              }
            }
            if (!complete && route !== 'write' && route !== 'detail:write') {
              if (route === 'detail:delete'
                && (purgeReplayFallback || await detailDeletePurgeAffected(storage, payload, markerEntries))) {
                purgeReplayFallback = true;
              } else {
                throw new CapabilityError(
                  503,
                  'idempotency_authority_unavailable',
                  '幂等 marker 集不完整，拒绝不完整重放',
                  { route },
                  true,
                );
              }
            }
            if (complete) {
              const meta = {
                nodeId: markerEntry.nodeId,
                resultRef: markerEntry.nodeId,
                resultKind: typeof markerEntry.marker.kind === 'string' ? markerEntry.marker.kind : 'idempotency',
                revision: null,
                namespaceHash: null,
                warnings: [],
                markers: markerEntries,
              };
              const replay = buildMinimalReplay(route, payload, meta);
              l1CacheSet(scopeHash, {
                requestHash,
                createdAt: now(),
                expiresAt: now() + IDEMPOTENCY_TTL_MS,
                resultKind: meta.resultKind,
                resultRef: meta.resultRef,
                nodeId: meta.nodeId,
                revision: meta.revision,
                namespaceHash: meta.namespaceHash,
                data: replay,
                warnings: [],
                degraded: false,
              });
              if (l1State.l2) {
                await l1State.l2.upsert({
                  scopeHash,
                  namespaceHash: meta.namespaceHash,
                  requestHash,
                  resultKind: meta.resultKind,
                  resultRef: meta.resultRef,
                  nodeId: meta.nodeId,
                  revision: meta.revision,
                  warnings: [],
                  createdAt: now(),
                  updatedAt: now(),
                  expiresAt: now() + IDEMPOTENCY_TTL_MS,
                  replayMeta: replayMetaFromData(route, replay),
                }).catch(() => false);
              }
              return { data: replay, warnings: [], degraded: false };
            }
            // write/detail:write 的 marker 不完整：不得伪完整重放，继续 execute 零新补齐/duplicate。
          }
        }
        // 5) execute（图提交；仅 keyed 窗口内缓冲本地事件用于增量索引维护）
        if (guardDeletion) await guardDeletion();
        activeKeyedWindows += 1;
        let result;
        try {
          result = await execute(context);
        } catch (error) {
          pendingIndexBatches = [];
          pendingIndexEventCount = 0;
          throw error;
        } finally {
          activeKeyedWindows = Math.max(0, activeKeyedWindows - 1);
        }
        if (storage) await maintainIndexesAfterCommit(storage, baselineEpoch);
        const replayResult = jsonClone(result);
        appendRequestWarnings(replayResult, requestWarnings);
        if (purgeReplayFallback) {
          if (!Array.isArray(replayResult.warnings)) replayResult.warnings = [];
          if (!replayResult.warnings.some((w) => (typeof w === 'string' ? w : w?.code) === 'namespace_purge_idempotency_lost')) {
            replayResult.warnings.push({
              code: 'namespace_purge_idempotency_lost',
              message: '命名空间 purge 后 detail:delete marker 快照不完整或受影响，已按当前 durable 状态重新执行并披露',
            });
          }
        }
        if (receiptMatched && (route === 'write' || route === 'detail:write')
          && replayResult?.data?.failed === 0
          && Array.isArray(replayResult?.data?.results)
          && replayResult.data.results.length > 0
          && replayResult.data.results.every((entry) => entry?.status === 'duplicate')) {
          replayResult.data.replayed = true;
        }
        if (!shouldCacheResult(route, payload, replayResult)) return replayResult;
        const meta = receiptMetaFor(route, payload, replayResult);
        if (typeof result?.receiptNamespaceHash === 'string') meta.namespaceHash = result.receiptNamespaceHash;
        const entry = {
          requestHash,
          createdAt: now(),
          expiresAt: now() + IDEMPOTENCY_TTL_MS,
          resultKind: meta.resultKind,
          resultRef: meta.resultRef,
          nodeId: meta.nodeId,
          revision: meta.revision,
          namespaceHash: meta.namespaceHash,
          data: jsonClone({ ...(replayResult.data ?? {}), replayed: false }),
          warnings: jsonClone(replayResult.warnings ?? []),
          degraded: replayResult.degraded === true,
        };
        l1CacheSet(scopeHash, entry);
        if (l1State.l2) {
          const stored = await l1State.l2.upsert({
            scopeHash,
            namespaceHash: meta.namespaceHash,
            requestHash,
            resultKind: meta.resultKind,
            resultRef: meta.resultRef,
            nodeId: meta.nodeId,
            revision: meta.revision,
            warnings: meta.warnings,
            createdAt: entry.createdAt,
            updatedAt: now(),
            expiresAt: entry.expiresAt,
            replayMeta: meta.replayMeta ?? null,
          }).catch(() => false);
          if (!stored) {
            l1State.warnings.add('idempotency_l2_full');
            if (!Array.isArray(replayResult.warnings)) replayResult.warnings = [];
            if (!replayResult.warnings.some((w) => (typeof w === 'string' ? w : w?.code) === 'idempotency_l2_full')) {
              replayResult.warnings.push({
                code: 'idempotency_l2_full',
                message: 'L2 幂等缓存已满，已跳过新增 receipt；graph marker/op record 仍保留幂等证据',
              });
            }
          }
        }
        if (!v2 && (route === 'write' || route === 'update' || route === 'delete'
          || route === 'archive' || route === 'retire' || route === 'internal-object' || route === 'detail:write')) {
          if (!replayResult.warnings.some((w) => (typeof w === 'string' ? w : w?.code) === 'legacy_at_least_once')) {
            replayResult.warnings.push({
              code: 'legacy_at_least_once',
              message: '未携带 x-mebular-idempotency-scope: 2，按 legacy at-least-once 语义处理',
            });
          }
        }
        return replayResult;
      };
      const resolveRequestCreatedAt = () => resolveCapabilityRequestCreatedAt({
        key, tokenId, payload, requestAttestation, sha256Hex, canonicalJson,
        stripTimeFields: stripAttestationTimeFieldsForIdempotency,
        makeScopeHash: (keyToken) => options.scopeHash ?? l2ScopeHash(keyToken ?? 'none', route, key),
        l1CacheGet, getL2: () => l1State.l2, getStorage: () => appValue?.storage,
        ensureIndexesCurrent, lookupMarkers: (scopeHash) => markerIndex.lookupAll(scopeHash),
        getReceiptCreatedAt: (requestId, bodyHash) => receiptRuntime.getReceiptCreatedAt?.(requestId, bodyHash) ?? null,
      });
      const run = receiptRuntime.wrapRun({ key, route, payload, requestAttestation, sha256Hex, canonicalJson, stripTimeFields: stripAttestationTimeFieldsForIdempotency, resolveRequestCreatedAt }, runInner);
      if (coordinator && route !== 'sync') {
        const result = await coordinator.withWriteLock(run, { mode: 'default' });
        return applyL1OnlyDisclosure(result, route);
      }
      if (route === 'sync' && key !== null) {
        const keyToken = tokenId ?? 'none';
        const requestHash = sha256Hex(canonicalJson(payload));
        const scopeHash = l2ScopeHash(keyToken, route, key);
        const existing = syncInFlight.get(scopeHash);
        if (existing) {
          if (existing.requestHash !== requestHash) {
            throw new CapabilityError(409, 'idempotency_conflict', '同一幂等键对应了不同请求体', { key, route });
          }
          const result = await existing.promise;
          return applyL1OnlyDisclosure({
            data: { ...jsonClone(result.data ?? {}), replayed: true },
            warnings: jsonClone(result.warnings ?? []),
            degraded: result.degraded === true,
          }, route);
        }
        const entry = { requestHash, promise: null };
        entry.promise = run(null);
        syncInFlight.set(scopeHash, entry);
        try {
          return applyL1OnlyDisclosure(await entry.promise, route);
        } finally {
          if (syncInFlight.get(scopeHash) === entry) syncInFlight.delete(scopeHash);
        }
      }
      // P1-1：sync POST 等网络不得持 LCK-4；SyncManager 内部事件/快照/旁路写各自短锁提交。
      return applyL1OnlyDisclosure(await run(null), route);
    }

    function mapStorageDomainError(error) {
      if (error instanceof CapabilityError) return error;
      const code = typeof error?.code === 'string' ? error.code : '';
      const details = isObject(error?.details) ? error.details : undefined;
      if (code === 'DURABLE_BATCH_TOO_LARGE') {
        return new CapabilityError(413, 'payload_too_large', 'durable batch 超过上限', {
          ...(details ?? {}),
          code: 'DURABLE_BATCH_TOO_LARGE',
          maxOps: 500,
          maxBytes: 1048576,
        }, false);
      }
      if (code === 'internal_op_targets_exceeded') {
        return new CapabilityError(413, 'internal_op_targets_exceeded', 'internal_object_op delete 目标超过 128', details, false);
      }
      if (code === 'validation_failed') {
        return new CapabilityError(400, 'validation_failed', String(error?.message ?? 'validation failed'), details, false);
      }
      if (code === 'internal_op_record_corrupt') {
        return new CapabilityError(503, 'internal_op_record_corrupt', 'internal_object_op 记录损坏', details, false);
      }
      if (code === 'progress_conflict' || code === 'progress_missing' || code === 'progress_expired') {
        return new CapabilityError(409, code, String(error?.message ?? code), details, false);
      }
      if (code === 'operation_id_required' || code === 'invalid_operation_id') {
        return new CapabilityError(400, code, String(error?.message ?? code), details, false);
      }
      if (code === 'progress_capacity_exceeded' || code === 'STORAGE_META_FULL' || code === 'op_purge_filters_full') {
        return new CapabilityError(413, code, String(error?.message ?? code), details, false);
      }
      if (code === 'COMPACT_META_TOO_LARGE') {
        return new CapabilityError(507, code, String(error?.message ?? code), details, false);
      }
      if (code === 'SAFE_LOCK_UNSUPPORTED') {
        return new CapabilityError(503, 'storage_lock_unsupported', '存储锁原语不可用', details, false);
      }
      if (code === 'STORAGE_BUSY' || code === 'STORAGE_WRITE_LOCK_LOST') {
        return new CapabilityError(503, code === 'STORAGE_BUSY' ? 'storage_busy' : 'storage_write_lock_lost', '存储写锁忙/失锁，请重试', details, true);
      }
      if (code === 'idempotency_authority_unavailable' || code === 'storage_boot_helper_unavailable' || code === 'worker_identity_provider_unavailable' || code === 'STORAGE_SQLITE_CORRUPT' || code === 'native_module_unavailable') {
        const mappedCode = code === 'storage_boot_helper_unavailable'
          ? 'storage_boot_helper_unavailable'
          : code === 'worker_identity_provider_unavailable'
            ? 'worker_identity_provider_unavailable'
            : 'idempotency_authority_unavailable';
        return new CapabilityError(503, mappedCode, String(error?.message ?? code), details, code === 'idempotency_authority_unavailable');
      }
      if (code === 'STORAGE_WRITE_UNGUARDED' || code === 'STORAGE_WRITE_PERMIT_REVOKED' || code === 'STORAGE_WRITE_REENTRANT') {
        return new CapabilityError(500, 'internal', '存储写授权无效', undefined, false);
      }
      return null;
    }

    // ---------- /write ----------

    /**
     * 校验记录级修正：旧事实必须同域、同 subject/predicate、不同 object、非内部对象，
     * 且当前 actor 对旧记录有更新权限。已删除的旧记录跳过（幂等重放不阻塞新值）。
     */
    async function validateSupersedes({
      ids,
      appValue,
      actor,
      domain,
      kind,
      content,
      validFrom,
      contentHash,
      clientItemId,
      index,
    }) {
      if (ids.length === 0) return { ids: [], warnings: [] };
      if (kind !== 'fact' && kind !== 'preference') {
        throw validationError(index, 'supersedes', 'supersedes 仅适用于 fact/preference');
      }
      const incoming = factTriple(content);
      if (!incoming) throw validationError(index, 'supersedes', '新记录缺少 subject/predicate/object');
      const effective = [];
      const warnings = [];
      for (const id of ids) {
        const node = await appValue.graph.getNode(id);
        if (!node) {
          throw validationError(index, 'supersedes', 'supersedes 指向的记录不存在', {
            id,
            supersedesCode: 'not_found',
          });
        }
        if (node.deletedAt) {
          warnings.push({
            code: 'supersedes_skipped_deleted',
            id,
            message: '旧记录已删除，跳过替代',
          });
          continue;
        }
        if (isInternalNode(node)) {
          throw validationError(index, 'supersedes', '不能 supersede 内部对象', {
            id,
            supersedesCode: 'internal_object',
          });
        }
        if (domainOfNamespace(node.namespace) !== domain) {
          throw validationError(index, 'supersedes', 'supersedes 必须与新记录同域', {
            id,
            domain,
            recordDomain: domainOfNamespace(node.namespace),
            supersedesCode: 'domain_mismatch',
          });
        }
        if (node.type !== 'fact') {
          throw validationError(index, 'supersedes', '只能 supersede fact 记录', {
            id,
            type: node.type,
            supersedesCode: 'kind_mismatch',
          });
        }
        const targetMetadata = isObject(node.metadata) ? node.metadata : {};
        if (targetMetadata.lifecycleState === 'retired' || typeof targetMetadata.retiredAt === 'number') {
          throw validationError(index, 'supersedes', 'supersedes 目标已 retired', {
            id,
            supersedesCode: 'retired',
          });
        }
        if (typeof targetMetadata.supersededBy === 'string') {
          // 已由另一条记录替代：只有“该记录就是本次同内容/同 client 的这次替代”的重放才允许。
          // 仅三元组相同不够——不同 contentHash（例如 validFrom 不同）必须 fail-closed，
          // 不能 created 后靠 core skip warning。
          const superseding = await appValue.graph.getNode(targetMetadata.supersededBy);
          const replacementMetadata = isObject(superseding?.metadata) ? superseding.metadata : {};
          const replacementHash = typeof replacementMetadata.contentHash === 'string'
            ? replacementMetadata.contentHash
            : null;
          const replacementClientId = typeof replacementMetadata.clientItemId === 'string'
            ? replacementMetadata.clientItemId
            : null;
          const replacementUsable = Boolean(superseding)
            && !superseding.deletedAt
            && !isInternalNode(superseding);
          const replacementActive = isActiveContentHashNode(superseding, now());
          const sameReplay = replacementUsable
            && (
              (replacementActive && replacementHash !== null && replacementHash === contentHash)
              || (clientItemId !== undefined && replacementClientId === clientItemId)
            );
          if (!sameReplay) {
            throw validationError(index, 'supersedes', 'supersedes 目标已被其他记录替代', {
              id,
              supersededBy: targetMetadata.supersededBy,
              supersedesCode: 'already_superseded',
            });
          }
        } else if (typeof targetMetadata.lifecycleState === 'string'
          && targetMetadata.lifecycleState !== 'active') {
          throw validationError(index, 'supersedes', 'supersedes 目标已不在 active 状态', {
            id,
            lifecycleState: targetMetadata.lifecycleState,
            supersedesCode: 'already_superseded',
          });
        }
        const previous = factTriple(node.content);
        if (!previous || previous.subject !== incoming.subject || previous.predicate !== incoming.predicate) {
          throw validationError(index, 'supersedes', 'supersedes 必须同 subject/predicate', {
            id,
            supersedesCode: 'key_mismatch',
          });
        }
        if (previous.object === incoming.object) {
          throw validationError(index, 'supersedes', '新旧记录 object 相同，无需替代', {
            id,
            supersedesCode: 'same_object',
          });
        }
        if (!canSupersedeNode(actor, node, domain)) {
          throw new CapabilityError(403, 'forbidden_scope', '当前 actor 不能替代该记录', {
            index,
            id,
            domain,
            supersedesCode: 'forbidden',
          });
        }
        if (typeof node.validFrom === 'number' && node.validFrom > validFrom) {
          throw validationError(index, 'supersedes', '旧记录 validFrom 晚于新记录', {
            id,
            validFrom,
            recordValidFrom: node.validFrom,
            supersedesCode: 'valid_from_mismatch',
          });
        }
        effective.push(id);
      }
      return { ids: effective, warnings };
    }

    async function validateWriteItem(raw, index, requestThreadId, actor, appValue) {
      if (!isObject(raw)) throw validationError(index, 'item', 'item 必须是对象');
      if (!hasValue(raw.domain) || (typeof raw.domain === 'string' && raw.domain.trim() === '')) {
        throw validationError(index, 'domain', 'item.domain 必填');
      }
      const domain = normalizeDomain(raw.domain);
      if (!domain) {
        throw new CapabilityError(400, 'domain_invalid', 'item.domain 非法', {
          index,
          ...(typeof raw.domain === 'string' ? { domain: raw.domain } : {}),
        });
      }
      if (typeof raw.kind !== 'string' || !WRITE_KINDS.has(raw.kind)) {
        throw validationError(index, 'kind', 'kind 非法');
      }
      let clientItemId;
      if (hasValue(raw.clientItemId)) {
        if (typeof raw.clientItemId !== 'string' || !CLIENT_ITEM_ID_RE.test(raw.clientItemId)) {
          throw validationError(index, 'clientItemId', 'clientItemId 格式非法');
        }
        clientItemId = raw.clientItemId;
      }
      const normalized = normalizeWriteContent(raw.kind, raw.content, index);
      let tags = [...new Set([...normalized.tags, ...normalizeTags(raw.tags, index)])];
      // `preference` 是 preference 的保留语义标签；其他 kind 不得借它冒充偏好。
      if (raw.kind !== 'preference') tags = tags.filter((tag) => tag !== 'preference');
      const relatedTo = normalizeRelatedTo(raw.relatedTo, index);
      const attestedWrite = requestAttestation?.attested === true && requestAttestation.route === '/write';
      const supersedes = attestedWrite ? [] : normalizeSupersedes(raw.supersedes, index);
      const validFrom = raw.validFrom === undefined || raw.validFrom === null
        ? now()
        : optionalNumber(raw.validFrom, 'validFrom', index);
      const validTo = raw.validTo === undefined || raw.validTo === null
        ? OPEN_VALID_TO
        : optionalNumber(raw.validTo, 'validTo', index);
      if (validTo < validFrom) throw validationError(index, 'validTo', 'validTo 必须不早于 validFrom');

      const provenanceInput = parseProvenanceInput(raw.provenance, index);
      assertDomainWrite(actor, domain, provenanceInput, requestThreadId);
      const explicitValidFrom = raw.validFrom !== undefined && raw.validFrom !== null;
      const contentHash = contentHashFor(
        raw.kind,
        normalized.content,
        explicitValidFrom ? validFrom : undefined,
      );
      const supersedeCheck = attestedWrite
        ? { ids: [], warnings: [] }
        : await validateSupersedes({
          ids: supersedes,
          appValue,
          actor,
          domain,
          kind: raw.kind,
          content: normalized.content,
          validFrom,
          contentHash,
          ...(clientItemId !== undefined ? { clientItemId } : {}),
          index,
        });
      const identity = identitySnapshot();
      let provenance;
      let attestedConfirmation = null;
      let provenanceAuthority = null;
      if (attestedWrite) {
        const finalized = validateAttestedWriteProvenance({
          item: raw,
          index,
          actor,
          identity,
          hostId,
          now: now(),
          threadId: requestThreadId,
        });
        provenance = finalized.provenance;
        attestedConfirmation = finalized.confirmation;
        provenanceAuthority = 'b1-attested-local';
        requestWarnings = [...new Set([...requestWarnings, ...finalized.warnings])];
      } else {
        provenance = buildWriteProvenance({
          input: provenanceInput,
          actor,
          identity,
          hostId,
          now: now(),
          threadId: provenanceInput.threadId ?? requestThreadId ?? null,
          confirmation: provenanceInput.confirmation ?? 'none',
        });
      }
      if (byteSize(provenance) > MAX_PROVENANCE_BYTES) {
        throw new CapabilityError(413, 'payload_too_large', `provenance 超过 ${MAX_PROVENANCE_BYTES} 字节`, { index });
      }
      const owner = deriveOwner(domain, { userId: identity.userId });
      if (hasValue(raw.ownerType) && raw.ownerType !== owner.ownerType) {
        throw ownerMismatchError(index, domain, owner, {
          ownerType: raw.ownerType,
          ownerId: raw.ownerId ?? null,
        });
      }
      if (hasValue(raw.ownerId) && raw.ownerId !== owner.ownerId) {
        throw ownerMismatchError(index, domain, owner, {
          ownerType: raw.ownerType ?? owner.ownerType,
          ownerId: raw.ownerId,
        });
      }
      return {
        index,
        domain,
        owner,
        kind: raw.kind,
        nodeType: normalized.nodeType,
        content: normalized.content,
        tags,
        relatedTo,
        validFrom,
        validTo,
        ...(supersedeCheck.ids.length > 0 ? { supersedes: supersedeCheck.ids } : {}),
        supersedeWarnings: supersedeCheck.warnings,
        provenance,
        ...(attestedConfirmation ? { confirmation: attestedConfirmation } : {}),
        ...(provenanceAuthority ? { provenanceAuthority } : {}),
        ...(clientItemId !== undefined ? { clientItemId } : {}),
        contentHash,
        contentHashIncludesValidFrom: explicitValidFrom,
      };
    }

    /** exact miss 后才调用；返回唯一 survivor，none 返回 null，其余状态均 fail-closed。 */
    async function canonicalEntityDuplicate(appValue, item, generation, canonicalIndex = null, options = {}) {
      assertRequestGeneration(generation, 'write.entity_resolution');
      const keys = canonicalEntityKeys(item.content);
      if (keys.length === 0) {
        throw new CapabilityError(422, 'entity_key_empty', 'entity 没有可用的规范化 name/alias/entityKey', {
          index: item.index,
          domain: item.domain,
        }, false);
      }

      let resolution;
      try {
        if (canonicalIndex) {
          resolution = await canonicalIndex.resolve(keys);
        } else {
          const currentService = service();
          if (typeof currentService.resolveCanonicalEntityForWrite !== 'function') {
            throw new Error('canonical entity resolver unavailable');
          }
          resolution = await currentService.resolveCanonicalEntityForWrite({
            keys,
            namespace: item.domain,
          });
        }
      } catch {
        // 晚到的 resolver failure 不得覆盖 drain/close/token change 的 lifecycle 终态。
        assertRequestGeneration(generation, 'write.entity_resolution.settled');
        // service 获取、方法缺失与底层读取失败都不得退化成创建。
        throw new CapabilityError(503, 'entity_resolution_unavailable', '实体解析服务或读取不可用', {
          index: item.index,
          domain: item.domain,
        }, true);
      }
      // resolver await 之后、处理 none/ambiguous/unique 之前重新确认同一代能力仍有效。
      assertRequestGeneration(generation, 'write.entity_resolution.settled');
      if (resolution?.status === 'none') return null;
      if (resolution?.status === 'ambiguous') {
        throw new CapabilityError(409, 'entity_ambiguous', '实体键命中多个实体，未创建或合并', {
          index: item.index,
          domain: item.domain,
          entityIds: Array.isArray(resolution.entityIds) ? [...resolution.entityIds] : [],
          ambiguousKeys: Array.isArray(resolution.ambiguousKeys) ? [...resolution.ambiguousKeys] : [],
        }, false);
      }
      if (resolution?.status !== 'unique' || !resolution.entity?.id) {
        throw new CapabilityError(503, 'entity_resolution_unavailable', '实体解析结果不可用', {
          index: item.index,
          domain: item.domain,
        }, true);
      }

      const survivor = resolution.entity;
      // snapshot 之后可能被 archive/retire/delete/supersede：返回前复核 active。
      // retired survivor 绝不能 NOOP；读取失败/已失效一律 fail-closed，零创建。
      let currentSurvivor = null;
      try {
        currentSurvivor = await appValue.graph.getNode(survivor.id);
      } catch {
        currentSurvivor = null;
      }
      assertRequestGeneration(generation, 'write.entity_resolution.settled');
      if (!currentSurvivor
        || isArchivedNode(currentSurvivor)
        || !isActiveContentHashNode(currentSurvivor, now())) {
        throw new CapabilityError(503, 'entity_resolution_unavailable', '实体解析结果已失效，请重试', {
          index: item.index,
          domain: item.domain,
          id: survivor.id,
        }, true);
      }
      const survivorContent = isObject(currentSurvivor.content) ? currentSurvivor.content : {};
      if (options?.deferEntityTypeConflict !== true && survivorContent.entityType !== item.content.entityType) {
        throw new CapabilityError(409, 'entity_type_conflict', '唯一实体的 entityType 与写入冲突', {
          index: item.index,
          domain: item.domain,
          id: survivor.id,
          expected: item.content.entityType,
          actual: typeof survivorContent.entityType === 'string' ? survivorContent.entityType : null,
        }, false);
      }
      return currentSurvivor;
    }

    async function handleWrite(payload, actor, generation, ctx = null) {
      let items = payload.items;
      if (!Array.isArray(items) || items.length === 0) {
        throw new CapabilityError(400, 'invalid_request', 'items 必须是非空数组');
      }
      if (items.length > MAX_BATCH_ITEMS) {
        throw new CapabilityError(413, 'payload_too_large', `items 最多 ${MAX_BATCH_ITEMS} 条`, {
          maxBatchItems: MAX_BATCH_ITEMS,
        });
      }
      if (requestAttestation?.attested && requestAttestation.route === '/write') {
        let stripped = 0;
        items = items.map((entry) => {
          if (!isObject(entry) || entry.supersedes === undefined) return entry;
          stripped += 1;
          const { supersedes: _ignored, ...rest } = entry;
          return rest;
        });
        if (stripped > 0) {
          requestWarnings = [...new Set([...requestWarnings, 'auto_supersede_disabled'])];
        }
      }
      if (payload.sync !== undefined || payload['self.sync'] !== undefined || payload['checkpoint.sync'] !== undefined) {
        throw new CapabilityError(400, 'legacy_sync_unsupported', '不再支持 sync/self.sync/checkpoint.sync 字段');
      }
      const requestThreadId = parseThreadId(payload.threadId);
      const appValue = app();
      if (!appValue) throw new CapabilityError(503, 'capability_unavailable', '图存储尚未初始化', undefined, true);
      // 校验原子：先全部校验，再统一规划；整请求只调用一次 core writeRecords（单 commit）。
      const validated = [];
      for (let index = 0; index < items.length; index += 1) {
        validated.push(await validateWriteItem(items[index], index, requestThreadId, actor, appValue));
      }
      const dedupe = canonicalEntityResolutionEnabled && validated.every((item) => item.kind === 'entity')
        ? { client: new Map(), hash: new Map() }
        : await buildDedupeIndex(appValue);
      const exactWriteDuplicate = (candidate, indexView) => (candidate.clientItemId !== undefined
        ? indexView.client.get(dedupeKey('client', candidate.domain, candidate.clientItemId))
        : undefined)
        ?? indexView.hash.get(dedupeKey('hash', candidate.domain, candidate.contentHash));

      const outcomes = new Array(validated.length);
      const plannedCreates = [];
      const pendingExact = new Map();
      const pendingCanonical = new Map();
      const pendingDuplicates = [];
      const extraEntries = [];
      const extraSupersedes = [];
      const markerBase = ctx?.idempotency ? {
        v: 2,
        scopeHash: ctx.idempotency.scopeHash,
        requestHash: ctx.idempotency.requestHash,
        requestId: ctx.idempotency.key,
      } : null;

      const setOutcome = (batchIndex, outcome) => {
        outcomes[batchIndex] = outcome;
      };
      const failedOutcomeFor = (item, code, retryable, extra = {}) => ({
        result: {
          ...(item.clientItemId !== undefined ? { clientItemId: item.clientItemId } : {}),
          status: 'failed',
          ...(typeof extra.id === 'string' ? { id: extra.id } : {}),
          kind: item.kind,
          domain: item.domain,
          code,
          retryable,
        },
        warnings: [...(item.supersedeWarnings ?? [])],
      });
      const failedFromError = (item, error, fallbackCode = 'internal') => {
        const code = error instanceof CapabilityError ? error.code : fallbackCode;
        const retryable = error instanceof CapabilityError ? error.retryable : true;
        return failedOutcomeFor(item, code, retryable);
      };
      const recordForWrite = (item) => ({
        kind: item.kind,
        content: item.content,
        namespace: item.domain,
        tags: item.tags,
        validFrom: item.validFrom,
        validTo: item.validTo,
        relatedTo: item.relatedTo,
        metadata: {
          kind: item.kind,
          provenance: item.provenance,
          ...(item.provenanceAuthority ? { provenanceAuthority: item.provenanceAuthority } : {}),
          contentHash: item.contentHash,
          ...(item.contentHashIncludesValidFrom ? { contentHashValidFrom: item.validFrom } : {}),
          ...(item.clientItemId !== undefined ? { clientItemId: item.clientItemId } : {}),
          ...(markerBase ? { idempotency: {
            ...markerBase,
            kind: item.kind,
            ...(item.clientItemId !== undefined ? { clientItemId: item.clientItemId } : {}),
            ...(typeof item.contentHash === 'string' ? { contentHash: item.contentHash } : {}),
            domain: item.domain,
            nodeType: item.nodeType,
            ownerType: item.owner?.ownerType,
            ownerId: item.owner?.ownerId,
            at: now(),
          } } : {}),
        },
        ...(Array.isArray(item.supersedes) && item.supersedes.length > 0 ? {
          supersedes: [...item.supersedes],
          supersedeOptions: {
            reason: 'supersede',
            now: now(),
            ...(typeof item.provenance?.writerId === 'string' ? { actor: item.provenance.writerId } : {}),
          },
        } : {}),
      });
      const findPendingExact = (item) => {
        if (item.clientItemId !== undefined) {
          const hit = pendingExact.get(dedupeKey('client', item.domain, item.clientItemId));
          if (hit !== undefined) return hit;
        }
        const hashHit = pendingExact.get(dedupeKey('hash', item.domain, item.contentHash));
        return hashHit !== undefined ? hashHit : null;
      };
      const findPendingCanonicalSources = (domain, item) => {
        const sources = new Set();
        const byDomain = pendingCanonical.get(domain);
        if (!byDomain) return sources;
        for (const key of canonicalEntityKeys(item.content)) {
          const hits = byDomain.get(key);
          if (hits) for (const hit of hits) sources.add(hit);
        }
        return sources;
      };
      const registerPendingCreate = (item, createIndex) => {
        if (item.clientItemId !== undefined) {
          pendingExact.set(dedupeKey('client', item.domain, item.clientItemId), createIndex);
        }
        pendingExact.set(dedupeKey('hash', item.domain, item.contentHash), createIndex);
        if (canonicalEntityResolutionEnabled && item.kind === 'entity') {
          let byDomain = pendingCanonical.get(item.domain);
          if (!byDomain) {
            byDomain = new Map();
            pendingCanonical.set(item.domain, byDomain);
          }
          for (const key of canonicalEntityKeys(item.content)) {
            let hits = byDomain.get(key);
            if (!hits) {
              hits = new Set();
              byDomain.set(key, hits);
            }
            hits.add(createIndex);
          }
        }
      };
      const planCreate = (item, canonicalIndex = null) => {
        const createIndex = plannedCreates.length;
        plannedCreates.push({ item, record: recordForWrite(item), canonicalIndex });
        registerPendingCreate(item, createIndex);
      };
      const planPendingDuplicate = (item, sourceIndex) => {
        // P1：同批 pending duplicate 仅登记 clientItemId -> origin plannedCreate 的请求内映射；
        // 不得把未落盘重复项的内容 hash 映射到 origin（否则另一 client 写相同内容会被吞掉）。
        // source 自身 contentHash 已由 registerPendingCreate 登记，canonical 等价后续项由 pendingCanonical 命中。
        if (item.clientItemId !== undefined) {
          pendingExact.set(dedupeKey('client', item.domain, item.clientItemId), sourceIndex);
        }
        const source = plannedCreates[sourceIndex];
        let mergedSupersedes = false;
        if (source && Array.isArray(item.supersedes) && item.supersedes.length > 0) {
          const existingSupersedes = Array.isArray(source.record.supersedes) ? source.record.supersedes : [];
          source.record.supersedes = [...new Set([...existingSupersedes, ...item.supersedes])];
          if (!source.record.supersedeOptions) {
            source.record.supersedeOptions = {
              reason: 'supersede',
              now: now(),
              ...(typeof item.provenance?.writerId === 'string' ? { actor: item.provenance.writerId } : {}),
            };
          }
          mergedSupersedes = true;
        }
        pendingDuplicates.push({ item, batchIndex: item.index, sourceIndex, mergedSupersedes });
      };
      const planExistingDuplicate = (item, node) => {
        rememberRequestDedupe(dedupe, item, node);
        if (Array.isArray(item.supersedes) && item.supersedes.length > 0) {
          const entry = { item, batchIndex: item.index, node, result: null, error: null };
          extraEntries.push(entry);
          extraSupersedes.push({
            ids: [...item.supersedes],
            supersededBy: node.id,
            supersedeOptions: {
              reason: 'supersede',
              now: now(),
              ...(typeof item.provenance?.writerId === 'string' ? { actor: item.provenance.writerId } : {}),
            },
            onResolved: (result) => {
              entry.result = result;
            },
          });
          return;
        }
        setOutcome(item.index, {
          result: recordWriteResult('duplicate', node, item, item.owner),
          warnings: [...(item.supersedeWarnings ?? [])],
        });
      };

      const planSnapshotFailure = (item, freshDedupe) => {
        const existing = exactWriteDuplicate(item, dedupe) ?? exactWriteDuplicate(item, freshDedupe);
        if (existing) {
          planExistingDuplicate(item, existing);
          return;
        }
        if (canonicalEntityKeys(item.content).length > 0) {
          setOutcome(item.index, failedOutcomeFor(item, 'entity_resolution_unavailable', true));
        } else {
          setOutcome(item.index, failedOutcomeFor(item, 'entity_key_empty', false));
        }
      };

      const planCanonicalSegment = async (segment) => {
        const domain = segment[0].domain;
        let freshDedupe;
        try {
          freshDedupe = await buildDedupeIndex(appValue, domain);
          assertRequestGeneration(generation, 'write.entity_resolution.exact');
        } catch (error) {
          if (isLifecycleError(error)) throw error;
          assertRequestGeneration(generation, 'write.entity_resolution.exact');
          for (const item of segment) {
            setOutcome(item.index, failedOutcomeFor(item, 'entity_resolution_unavailable', true));
          }
          return;
        }
        let canonicalIndex = null;
        try {
          const currentService = service();
          if (typeof currentService.createCanonicalEntityWriteIndex === 'function') {
            const candidate = currentService.createCanonicalEntityWriteIndex(domain);
            if (candidate && typeof candidate.resolve === 'function') canonicalIndex = candidate;
          }
          const allExact = segment.every((item) =>
            exactWriteDuplicate(item, dedupe)
            ?? exactWriteDuplicate(item, freshDedupe));
          if (!allExact && canonicalIndex && typeof canonicalIndex.load === 'function') {
            await canonicalIndex.load();
            assertRequestGeneration(generation, 'write.entity_resolution.snapshot');
          }
        } catch (error) {
          if (isLifecycleError(error)) throw error;
          assertRequestGeneration(generation, 'write.entity_resolution.snapshot');
          if (canonicalIndex) {
            for (const item of segment) planSnapshotFailure(item, freshDedupe);
            return;
          }
        }
        for (const item of segment) {
          const existingExact = exactWriteDuplicate(item, dedupe)
            ?? exactWriteDuplicate(item, freshDedupe);
          if (existingExact) {
            planExistingDuplicate(item, existingExact);
            continue;
          }
          const pendingSource = findPendingExact(item);
          if (pendingSource !== null) {
            planPendingDuplicate(item, pendingSource);
            continue;
          }
          const pendingSources = findPendingCanonicalSources(domain, item);
          let survivor = null;
          try {
            survivor = await canonicalEntityDuplicate(appValue, item, generation, canonicalIndex, {
              deferEntityTypeConflict: true,
            });
          } catch (error) {
            if (isLifecycleError(error)) throw error;
            setOutcome(item.index, failedFromError(item, error));
            continue;
          }
          assertRequestGeneration(generation, 'write.entity_resolution.create');
          // P1：pending source 集合与 resolver survivor 合并去重：
          // >1 个不同 canonical 实体 -> entity_ambiguous；恰好 1 个 -> 校验 entityType 后 duplicate。
          const candidateCount = pendingSources.size + (survivor ? 1 : 0);
          if (candidateCount > 1) {
            setOutcome(item.index, failedOutcomeFor(item, 'entity_ambiguous', false));
            continue;
          }
          if (survivor) {
            const survivorContent = isObject(survivor.content) ? survivor.content : {};
            if (survivorContent.entityType !== item.content.entityType) {
              setOutcome(item.index, failedOutcomeFor(item, 'entity_type_conflict', false));
              continue;
            }
            rememberRequestDedupe(dedupe, item, survivor);
            planExistingDuplicate(item, survivor);
            continue;
          }
          if (pendingSources.size === 1) {
            const sourceIndex = [...pendingSources][0];
            const source = plannedCreates[sourceIndex];
            const sourceContent = isObject(source?.item?.content) ? source.item.content : {};
            if (sourceContent.entityType !== item.content.entityType) {
              setOutcome(item.index, failedOutcomeFor(item, 'entity_type_conflict', false));
              continue;
            }
            planPendingDuplicate(item, sourceIndex);
            continue;
          }
          planCreate(item, canonicalIndex);
        }
      };

      const planNonEntitySegment = (segment) => {
        for (const item of segment) {
          const existingExact = exactWriteDuplicate(item, dedupe);
          if (existingExact) {
            planExistingDuplicate(item, existingExact);
            continue;
          }
          const pendingSource = findPendingExact(item);
          if (pendingSource !== null) {
            planPendingDuplicate(item, pendingSource);
            continue;
          }
          planCreate(item, null);
        }
      };

      let index = 0;
      while (index < validated.length) {
        const item = validated[index];
        if (canonicalEntityResolutionEnabled && item.kind === 'entity') {
          const segment = [item];
          index += 1;
          while (index < validated.length
            && validated[index].kind === 'entity'
            && validated[index].domain === item.domain) {
            segment.push(validated[index]);
            index += 1;
          }
          await planCanonicalSegment(segment);
          continue;
        }
        const segment = [];
        while (index < validated.length) {
          const next = validated[index];
          if (canonicalEntityResolutionEnabled && next.kind === 'entity') break;
          segment.push(next);
          index += 1;
        }
        planNonEntitySegment(segment);
      }

      let storedList = [];
      let commitFailed = false;
      if (plannedCreates.length > 0 || extraSupersedes.length > 0) {
        const records = plannedCreates.map((entry) => entry.record);
        try {
          assertRequestGeneration(generation, 'write.batch');
          const currentService = service();
          const attestedWriteRequest = requestAttestation?.attested === true && requestAttestation.route === '/write';
          storedList = await currentService.writeRecords(records, {
            tolerateVectorIndexFailure: true,
            ...(ctx?.permit ? { permit: ctx.permit } : {}),
            ...(extraSupersedes.length > 0 ? { extraSupersedes } : {}),
            ...(attestedWriteRequest ? { trustedProvenanceAuthority: 'local-attested' } : {}) });
        } catch (error) {
          if (isLifecycleError(error)) throw error;
          const mapped = mapStorageDomainError(error);
          if (mapped) throw mapped;
          const code = error instanceof CapabilityError ? error.code : 'internal';
          const retryable = error instanceof CapabilityError ? error.retryable : true;
          for (const entry of plannedCreates) {
            setOutcome(entry.item.index, failedOutcomeFor(entry.item, code, retryable));
          }
          for (const entry of pendingDuplicates) {
            setOutcome(entry.item.index, failedOutcomeFor(entry.item, code, retryable));
          }
          for (const entry of extraEntries) {
            setOutcome(entry.item.index, failedOutcomeFor(entry.item, code, retryable, { id: entry.node.id }));
          }
          storedList = [];
          commitFailed = true;
        }
        if (!commitFailed) {
          // 只为实际成功返回的规划的 create 结果落地（commit 失败时 storedList 为空走 failed 分支）。
          for (let createIndex = 0; createIndex < plannedCreates.length; createIndex += 1) {
            const { item, canonicalIndex } = plannedCreates[createIndex];
            const stored = storedList[createIndex];
            if (!stored?.node) {
              if (!outcomes[item.index]) setOutcome(item.index, failedOutcomeFor(item, 'internal', true));
              continue;
            }
            const node = stored.node;
            if (stored.status === 'duplicate') {
              // core 同批 duplicate 仍按 capability 逐项语义返回 duplicate。
            }
            if (canonicalIndex && typeof canonicalIndex.add === 'function') canonicalIndex.add(node);
            rememberRequestDedupe(dedupe, item, node);
            const warnings = [...(item.supersedeWarnings ?? [])];
            if (!stored.vectorIndexed) {
              warnings.push({ code: 'vector_index_unavailable', message: '向量索引更新失败；图数据已写入' });
            }
            for (const targetId of stored.skippedRelatedTo ?? []) {
              warnings.push({
                code: 'related_to_skipped',
                id: targetId,
                message: 'relatedTo 目标不存在、已删除或为内部对象，已跳过',
              });
            }
            const superseded = Array.isArray(stored.superseded) ? stored.superseded : [];
            for (const id of stored.supersededSkipped ?? []) {
              warnings.push({
                code: 'supersedes_skipped',
                id,
                message: '旧记录已删除、非 fact 或与当前记录不匹配，已跳过替代',
              });
            }
            setOutcome(item.index, {
              result: recordWriteResult(stored.status === 'duplicate' ? 'duplicate' : 'created', node, item, item.owner, superseded),
              warnings,
            });
          }
          for (const entry of pendingDuplicates) {
            const source = plannedCreates[entry.sourceIndex];
            const stored = source ? storedList[entry.sourceIndex] : null;
            if (!stored?.node) {
              if (!outcomes[entry.item.index]) setOutcome(entry.item.index, failedOutcomeFor(entry.item, 'internal', true));
              continue;
            }
            const sourceOutcome = outcomes[source.item.index];
            const superseded = entry.mergedSupersedes && Array.isArray(sourceOutcome?.result?.superseded)
              ? sourceOutcome.result.superseded : [];
            const warnings = [...(entry.item.supersedeWarnings ?? [])];
            setOutcome(entry.item.index, {
              result: recordWriteResult('duplicate', stored.node, entry.item, entry.item.owner, superseded),
              warnings,
            });
          }
        }
        if (!commitFailed) {
          for (const entry of extraEntries) {
            const replaced = entry.result ?? { superseded: [], skipped: [] };
            const warnings = [...(entry.item.supersedeWarnings ?? [])];
            for (const id of replaced.skipped ?? []) {
              warnings.push({
                code: 'supersedes_skipped',
                id,
                message: '旧记录已删除、非 fact 或与当前记录不匹配，已跳过替代',
              });
            }
            setOutcome(entry.item.index, {
              result: recordWriteResult('duplicate', entry.node, entry.item, entry.item.owner, replaced.superseded ?? []),
              warnings,
            });
          }
        }
      }

      const results = [];
      const warnings = [];
      let created = 0;
      let duplicates = 0;
      let failed = 0;
      for (let itemIndex = 0; itemIndex < validated.length; itemIndex += 1) {
        const outcome = outcomes[itemIndex] ?? {
          result: {
            status: 'failed',
            kind: validated[itemIndex].kind,
            domain: validated[itemIndex].domain,
            code: 'internal',
            retryable: true,
          },
          warnings: [],
        };
        results.push(outcome.result);
        warnings.push(...outcome.warnings);
        if (outcome.result.status === 'created') created += 1;
        else if (outcome.result.status === 'duplicate') duplicates += 1;
        else failed += 1;
      }
      const writeDomains = new Set(validated.map((item) => normalizeNamespace(item.domain)));
      return {
        data: {
          results,
          created,
          duplicates,
          failed,
          partial: failed > 0,
          replayed: false,
        },
        warnings,
        degraded: false,
        ...(writeDomains.size === 1 ? { receiptNamespaceHash: namespaceHashOf([...writeDomains][0]) } : {}),
      };
    }

    // ---------- /update ----------

    function validateUpdateItem(raw, index) {
      if (!isObject(raw)) throw validationError(index, 'item', 'item 必须是对象');
      if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > 128) {
        throw validationError(index, 'id', 'id 必须是节点 id');
      }
      if (!isObject(raw.patch)) throw validationError(index, 'patch', 'patch 必须是对象');
      for (const key of Object.keys(raw.patch)) {
        if (!PATCH_KEYS.has(key)) {
          throw validationError(index, key, `${key} 不是允许更新的字段`, { field: key });
        }
      }
      return raw;
    }

    async function handleUpdate(payload, actor, generation, ctx = null) {
      const items = payload.items;
      if (!Array.isArray(items) || items.length === 0) {
        throw new CapabilityError(400, 'invalid_request', 'items 必须是非空数组');
      }
      if (items.length > MAX_BATCH_ITEMS) {
        throw new CapabilityError(413, 'payload_too_large', `items 最多 ${MAX_BATCH_ITEMS} 条`, {
          maxBatchItems: MAX_BATCH_ITEMS,
        });
      }
      if (payload.sync !== undefined || payload['self.sync'] !== undefined || payload['checkpoint.sync'] !== undefined) {
        throw new CapabilityError(400, 'legacy_sync_unsupported', '不再支持 sync/self.sync/checkpoint.sync 字段');
      }
      const appValue = app();
      if (!appValue) throw new CapabilityError(503, 'capability_unavailable', '图存储尚未初始化', undefined, true);
      const identity = identitySnapshot();
      const plans = [];
      // 校验原子：保护字段、权限、版本、合并后的 content 全部通过后才写。
      for (let index = 0; index < items.length; index += 1) {
        const raw = validateUpdateItem(items[index], index);
        const node = await appValue.graph.getNode(raw.id);
        if (!node || node.deletedAt) {
          throw new CapabilityError(404, 'not_found', '节点不存在', { index, id: raw.id });
        }
        if (isInternalNode(node)) {
          throw new CapabilityError(404, 'internal_object', '内部对象必须通过 /internal-object 更新', { index, id: raw.id });
        }
        if (!canUpdateNode(actor, node)) {
          throw new CapabilityError(403, 'forbidden_scope', '当前 actor 不能更新该记录', {
            index,
            id: raw.id,
            domain: domainOfNamespace(node.namespace),
          });
        }
        let legacyMarkerBootstrap = false;
        if (hasValue(raw.expectedUpdatedAt)) {
          if (typeof raw.expectedUpdatedAt !== 'number' || !Number.isFinite(raw.expectedUpdatedAt)) {
            throw validationError(index, 'expectedUpdatedAt', 'expectedUpdatedAt 必须是数字');
          }
          if (node.updatedAt !== raw.expectedUpdatedAt) {
            throw new CapabilityError(409, 'update_conflict', '记录已被其他写入方更新', {
              index,
              id: raw.id,
              currentUpdatedAt: node.updatedAt,
            }, true);
          }
        }
        if (ctx?.idempotency?.v2 && !isObject(node.metadata?.idempotency)) {
          if (!hasValue(raw.expectedUpdatedAt)) {
            throw new CapabilityError(409, 'idempotency_state_unknown', 'v2 更新缺少 graph marker 且未提供 CAS expectedUpdatedAt', {
              id: raw.id,
              currentUpdatedAt: node.updatedAt,
            }, false);
          }
          legacyMarkerBootstrap = true;
        }
        const patch = raw.patch;
        const kind = kindOf(node);
        if (patch.content !== undefined && (kind === 'episode' || kind === 'observation')) {
          // P1b-1：原始 episode/observation content 整体不可变（不只是正文文本）；
          // 修正必须写新记录 + supersede/retire。
          throw new CapabilityError(422, 'immutable_content', 'episode/observation content 不可变（整体原始 content）', {
            index,
            id: raw.id,
            kind,
          }, false);
        }
        let content;
        if (patch.content !== undefined) {
          if (!isObject(patch.content)) throw validationError(index, 'patch.content', 'patch.content 必须是对象');
          // preference 的写入形状是 entity/preferenceType/value；更新时兼容映射到 fact 三元组。
          const contentPatch = kind === 'preference' ? { ...patch.content } : patch.content;
          if (kind === 'preference') {
            if (contentPatch.subject === undefined && contentPatch.entity !== undefined) contentPatch.subject = contentPatch.entity;
            if (contentPatch.predicate === undefined && contentPatch.preferenceType !== undefined) {
              contentPatch.predicate = contentPatch.preferenceType;
            }
            if (contentPatch.object === undefined && contentPatch.value !== undefined) contentPatch.object = contentPatch.value;
          }
          const merged = { ...(isObject(node.content) ? node.content : {}) };
          for (const [key, value] of Object.entries(contentPatch)) {
            if (value === null) delete merged[key];
            else merged[key] = value;
          }
          content = normalizeNodeContent(kind, node.type, merged, index);
        }
        let tags;
        if (patch.tags !== undefined) {
          tags = normalizeTags(patch.tags, index);
          if (kind === 'preference' && !tags.includes('preference')) tags.push('preference');
          if (kind !== 'preference') tags = tags.filter((tag) => tag !== 'preference');
        }
        let contentHash;
        if (content !== undefined) {
          const metadataForHash = isObject(node.metadata) ? node.metadata : {};
          contentHash = contentHashFor(
            kind,
            content,
            typeof metadataForHash.contentHashValidFrom === 'number'
              ? metadataForHash.contentHashValidFrom
              : undefined,
          );
        }
        let metadata;
        if (patch.metadata !== undefined) {
          if (!isObject(patch.metadata)) throw validationError(index, 'patch.metadata', 'patch.metadata 必须是对象');
          for (const key of Object.keys(patch.metadata)) {
            if (PROTECTED_METADATA_KEYS.has(key)) {
              throw validationError(index, `patch.metadata.${key}`, 'metadata 含受保护字段', { field: key });
            }
          }
          metadata = jsonClone(patch.metadata);
        }
        // validFrom 仍不可变；validTo 仅允许受控缩短/结束 fact 的有效窗口（修正/替代路径）。
        if (patch.validFrom !== undefined && patch.validFrom !== node.validFrom) {
          throw validationError(index, 'patch.validFrom', 'validFrom 暂不支持更新', {
            code: 'temporal_update_unsupported',
          });
        }
        let validTo;
        if (patch.validTo !== undefined) {
          if (typeof patch.validTo !== 'number' || !Number.isFinite(patch.validTo)) {
            throw validationError(index, 'patch.validTo', 'validTo 必须是有限数字');
          }
          if (node.type !== 'fact') {
            throw validationError(index, 'patch.validTo', 'validTo 仅适用于 fact 记录', {
              code: 'temporal_update_unsupported',
            });
          }
          if (patch.validTo < (node.validFrom ?? 0)) {
            throw validationError(index, 'patch.validTo', 'validTo 必须不早于 validFrom');
          }
          const currentValidTo = node.validTo ?? OPEN_VALID_TO;
          if (currentValidTo <= now() && patch.validTo > currentValidTo) {
            throw new CapabilityError(409, 'temporal_conflict', '已结束的事实不能重新打开', {
              index,
              id: raw.id,
              currentValidTo,
            });
          }
          // 相同值也按幂等 no-op 接受；Service 会跳过实际写入。
          validTo = patch.validTo;
        }
        if (content === undefined && tags === undefined && metadata === undefined && validTo === undefined) {
          throw validationError(index, 'patch', 'patch 没有可更新字段');
        }
        plans.push({
          index,
          id: raw.id,
          node,
          content,
          tags,
          metadata,
          contentHash,
          ...(validTo !== undefined ? { validTo } : {}),
          actorId: actor.type === 'agent' ? actor.agentId : actor.type === 'user' ? identity.userId : 'system',
          ...(legacyMarkerBootstrap ? { legacyMarkerBootstrap: true } : {}),
        });
      }

      const results = [];
      const warnings = [];
      let updated = 0;
      let failed = 0;
      if (plans.length > 0) {
        const currentService = service();
        if (typeof currentService.updateRecords !== 'function') {
          throw new CapabilityError(503, 'capability_unavailable', '记忆服务不支持统一批量更新', undefined, true);
        }
        const prepared = plans.map((plan) => {
          const domain = domainOfNamespace(plan.node.namespace);
          const owner = deriveOwner(domain, { userId: identity.userId });
          const marker = ctx?.idempotency ? {
            v: 2,
            scopeHash: ctx.idempotency.scopeHash,
            requestHash: ctx.idempotency.requestHash,
            kind: 'update',
            at: now(),
            domain,
            ownerType: owner.ownerType,
            ownerId: owner.ownerId,
          } : null;
          const metadata = {
            ...(plan.metadata ?? {}),
            ...(plan.contentHash !== undefined ? { contentHash: plan.contentHash } : {}),
            updatedBy: { actorType: actor.type, actorId: plan.actorId, at: now() },
            ...(marker ? { idempotency: marker } : {}),
          };
          return {
            plan,
            domain,
            owner,
            input: {
              id: plan.id,
              ...(plan.content !== undefined ? { content: plan.content } : {}),
              ...(plan.tags !== undefined ? { tags: plan.tags } : {}),
              metadata,
              ...(plan.validTo !== undefined ? { validTo: plan.validTo } : {}),
            },
          };
        });
        let outcomes;
        try {
          assertRequestGeneration(generation, 'update');
          outcomes = await currentService.updateRecords(prepared.map((entry) => entry.input), {
            tolerateVectorIndexFailure: true,
            ...(ctx?.permit ? { permit: ctx.permit } : {}),
          });
        } catch (error) {
          if (isLifecycleError(error)) throw error;
          const mapped = mapStorageDomainError(error);
          if (mapped) throw mapped;
          const code = error instanceof CapabilityError ? error.code : 'internal';
          const retryable = error instanceof CapabilityError ? error.retryable : true;
          for (const { plan } of prepared) {
            failed += 1;
            results.push({ id: plan.id, status: 'failed', code, retryable });
          }
          outcomes = null;
        }
        if (Array.isArray(outcomes)) {
          for (let index = 0; index < prepared.length; index += 1) {
            const { plan, domain, owner, input } = prepared[index];
            const outcome = outcomes[index];
            if (outcome?.ok && outcome.node) {
              const node = outcome.node;
              if (outcome.vectorIndexed === false) {
                warnings.push({ code: 'vector_index_unavailable', message: '向量索引更新失败；图数据已更新' });
              }
              if (plan.legacyMarkerBootstrap) {
                warnings.push({
                  code: 'legacy_marker_bootstrap',
                  id: plan.id,
                  message: 'markerless 旧节点首次 v2 升级写：已写入 graph marker（一次性 bootstrap）',
                });
              }
              updated += 1;
              results.push({
                id: plan.id,
                status: 'updated',
                domain,
                ownerType: owner.ownerType,
                ownerId: owner.ownerId,
                updatedAt: node.updatedAt,
                validTo: normalizeValidTo(node.validTo),
              });
              continue;
            }
            failed += 1;
            if (outcome?.notFound) {
              results.push({ id: plan.id, status: 'failed', code: 'not_found', retryable: false });
              continue;
            }
            const error = outcome?.error;
            results.push({
              id: plan.id,
              status: 'failed',
              code: error instanceof CapabilityError ? error.code : 'internal',
              retryable: error instanceof CapabilityError ? error.retryable : true,
            });
            void input;
          }
        }
      }
      const updateNamespaces = new Set(plans.map((plan) => normalizeNamespace(plan.node.namespace)));
      return {
        data: { results, updated, failed, partial: failed > 0, replayed: false },
        warnings,
        degraded: false,
        ...(updateNamespaces.size === 1 ? { receiptNamespaceHash: namespaceHashOf([...updateNamespaces][0]) } : {}),
      };
    }

    // ---------- /delete /archive ----------

    function parseIdList(payload, { max = MAX_BATCH_ITEMS } = {}) {
      const ids = payload.ids;
      if (!Array.isArray(ids) || ids.length === 0) {
        throw new CapabilityError(400, 'invalid_request', 'ids 必须是非空数组');
      }
      if (ids.length > max) {
        throw new CapabilityError(413, 'payload_too_large', `ids 最多 ${max} 个`, {
          maxBatchItems: max,
        });
      }
      for (const id of ids) {
        if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
          throw new CapabilityError(422, 'validation_failed', 'ids 含非法节点 id', { field: 'ids' });
        }
      }
      return [...new Set(ids)];
    }

    async function classifyGovernanceTargets(ids, actor) {
      const appValue = app();
      if (!appValue) throw new CapabilityError(503, 'capability_unavailable', '图存储尚未初始化', undefined, true);
      const allowed = [];
      const notFound = [];
      const forbidden = [];
      const internal = [];
      const nodes = new Map();
      for (const id of ids) {
        const node = await appValue.graph.getNode(id);
        if (!node) {
          notFound.push(id);
          continue;
        }
        nodes.set(id, node);
        if (isInternalNode(node)) {
          internal.push(id);
          continue;
        }
        if (!canGovernNode(actor, node)) {
          forbidden.push(id);
          continue;
        }
        allowed.push(id);
      }
      return { appValue, nodes, allowed, notFound, forbidden, internal };
    }

    async function handleDelete(payload, actor, generation, ctx = null) {
      if (payload.sync !== undefined) {
        throw new CapabilityError(400, 'legacy_sync_unsupported', '不再支持 sync 字段');
      }
      assertRequestGeneration(generation, 'delete');
      const ids = parseIdList(payload, { max: 512 });
      if (ids.length > 128) {
        throw new CapabilityError(413, 'internal_op_targets_exceeded', 'delete targets 最多 128 个', {
          targetCount: ids.length,
          max: 128,
        }, false);
      }
      const classified = await classifyGovernanceTargets(ids, actor);
      assertRequestGeneration(generation, 'delete.commit');
      const appValue = app();
      const storage = appValue?.storage;
      if (!storage || typeof storage.commitInternalObject !== 'function') {
        throw new CapabilityError(503, 'capability_unavailable', '存储不支持条件提交', undefined, true);
      }
      const requestedDomain = typeof payload.domain === 'string' && payload.domain.trim().length > 0
        ? normalizeNamespace(payload.domain) : 'default';
      const targetById = new Map();
      for (const id of ids) {
        const node = classified.nodes.get(id);
        targetById.set(id, node?.namespace ? normalizeNamespace(node.namespace) : requestedDomain);
      }
      const sortedTargets = ids
        .map((id) => ({ id, namespace: targetById.get(id) }))
        .sort((a, b) => (a.id !== b.id ? (a.id < b.id ? -1 : 1) : (a.namespace < b.namespace ? -1 : a.namespace > b.namespace ? 1 : 0)));
      const namespaces = [...new Set(sortedTargets.map((target) => target.namespace))].sort();
      const primaryNamespace = namespaces[0] ?? requestedDomain;
      const idem = ctx?.idempotency ?? null;
      const keyToken = idem?.tokenId ?? 'none';
      const keyValue = idem?.key ?? '';
      const targetDigest = computeDeleteTargetDigest(sortedTargets);
      // 无 Idempotency-Key 的 legacy delete：按 targetDigest 派生 keyHash，避免不同请求共享 scopeHash 冲突，
      // 同时同一请求重复调用仍可按 op record 零新写。
      const keyHash = idem === null
        ? sha256Hex(canonicalJson({
          tokenId: keyToken,
          route: 'delete',
          keyless: true,
          namespace: primaryNamespace,
          targetDigest,
        }))
        : sha256Hex(canonicalJson({ tokenId: keyToken, route: 'delete', key: keyValue }));
      const scopeHash = computeDeleteScopeHash(primaryNamespace, keyHash);
      const requestHash = computeDeleteRequestHash(primaryNamespace, keyHash, sortedTargets);
      const at = now();
      const deletedIds = [...classified.allowed];
      const deletedSet = new Set(deletedIds);
      const newlyDeletedIds = classified.allowed.filter((id) => {
        const node = classified.nodes.get(id);
        return Boolean(node) && !node.deletedAt;
      });
      const newlyDeletedSet = new Set(newlyDeletedIds);
      const targetIdSet = new Set(sortedTargets.map((target) => target.id));
      const notFoundIdsForOp = sortedTargets.map((target) => target.id).filter((id) => !deletedSet.has(id));
      const deleteData = {
        v: 1,
        opId: `op_${randomUUID()}`,
        op: 'delete',
        scopeHash,
        requestHash,
        at,
        namespace: primaryNamespace,
        keyHash,
        targets: sortedTargets,
        targetCount: sortedTargets.length,
        targetDigest,
        result: {
          deletedIds,
          count: deletedIds.length,
          notFoundIds: notFoundIdsForOp,
          partial: false,
        },
      };
      const eventSpecs = [{
        type: 'internal_object_op',
        data: deleteData,
        namespace: primaryNamespace,
      }];
      const tombstones = [];
      const updatedPuts = [];
      const deletedBy = actor.type === 'agent' ? actor.agentId : actor.type === 'user' ? 'user' : 'system';
      for (const id of newlyDeletedIds) {
        const node = classified.nodes.get(id);
        if (!node) continue;
        const namespace = normalizeNamespace(node.namespace);
        eventSpecs.push({
          type: 'node_deleted',
          data: { nodeId: id, deletionTime: at },
          namespace,
        });
        tombstones.push({
          ...node,
          deletedAt: at,
          deletedBy,
          validTo: at,
          updatedAt: at,
          metadata: {
            ...(isObject(node.metadata) ? node.metadata : {}),
          },
        });
      }
      // 记录删除级联墓碑其链接详情（仅本次真正新墓碑的记录；无其他 live 记录引用）。
      // 单请求单 commit：全部 eventSpecs+tombstones+opRecord 同一 commitInternalObject；
      // 超过 500 ops/1MiB 整体 413 DURABLE_BATCH_TOO_LARGE 零写，由调用方先分批删详情再删记录。
      const detailsDeleted = [];
      const planNodes = new Map(classified.nodes);
      if (newlyDeletedSet.size > 0 && typeof storage.listNodes === 'function') {
        let allNodes = [];
        try {
          allNodes = await storage.listNodes();
        } catch {
          allNodes = [];
        }
        const nodeById = new Map(allNodes.map((node) => [node?.id, node]).filter(([id]) => typeof id === 'string'));
        for (const detail of allNodes) {
          if (!detail || detail.type !== 'detail_record' || detail.deletedAt) continue;
          const meta = isObject(detail.metadata) ? detail.metadata : {};
          const internalObject = isObject(meta.internalObject) ? meta.internalObject : null;
          if (meta.internal !== true || !internalObject || internalObject.kind !== 'detail_record') continue;
          const content = isObject(detail.content) ? detail.content : {};
          const refs = Array.isArray(content.recordIds)
            ? content.recordIds.filter((id) => typeof id === 'string') : [];
          if (!refs.some((id) => newlyDeletedSet.has(id))) continue;
          let hasLiveOther = false;
          for (const otherId of refs) {
            if (newlyDeletedSet.has(otherId)) continue;
            const other = nodeById.get(otherId) ?? await appValue.graph.getNode(otherId);
            if (!other || other.deletedAt) continue;
            const otherMeta = isObject(other.metadata) ? other.metadata : {};
            const otherInternalObject = isObject(otherMeta.internalObject) ? otherMeta.internalObject : null;
            const otherInternalKind = otherInternalObject && typeof otherInternalObject.kind === 'string'
              ? otherInternalObject.kind : null;
            const otherIsInternal = otherMeta.internal === true || typeof other.namespace === 'string' && (other.namespace === '__internal__' || other.namespace.startsWith('__'));
            if (!otherIsInternal || otherInternalKind === 'context_checkpoint' || otherInternalKind === 'detail_record') {
              hasLiveOther = true;
              break;
            }
          }
          if (hasLiveOther) {
            const removedIds = refs.filter((id) => newlyDeletedSet.has(id));
            if (removedIds.length > 0) {
              const filterFor = (value) => (Array.isArray(value)
                ? value.filter((entry) => !(isObject(entry) && removedIds.includes(entry.recordId))) : value);
              const existingInternal = isObject(meta.internalObject) ? meta.internalObject : null;
              const existingProvenance = isObject(meta.provenance) ? meta.provenance : null;
              const nextContent = { ...content, recordIds: refs.filter((id) => !newlyDeletedSet.has(id)) };
              const nextMetadata = {
                ...meta,
                ...(existingInternal ? { internalObject: {
                  ...existingInternal,
                  ...(Array.isArray(existingInternal.recordIds)
                    ? { recordIds: existingInternal.recordIds.filter((id) => !newlyDeletedSet.has(id)) } : {}),
                } } : {}),
                ...(existingProvenance ? { provenance: {
                  ...existingProvenance,
                  ...(Array.isArray(existingProvenance.spans) ? { spans: filterFor(existingProvenance.spans) } : {}),
                  ...(Array.isArray(existingProvenance.evidenceRefs) ? { evidenceRefs: filterFor(existingProvenance.evidenceRefs) } : {}),
                } } : {}),
              };
              const updatedDetail = { ...detail, content: nextContent, metadata: nextMetadata, updatedAt: at };
              updatedPuts.push(updatedDetail);
              eventSpecs.push({
                type: 'node_updated',
                data: { nodeId: detail.id, newVersion: updatedDetail },
                namespace: normalizeNamespace(detail.namespace),
              });
            }
            continue;
          }
          const detailNs = normalizeNamespace(detail.namespace);
          const updatedMetadata = { ...meta, deletedReason: 'record_deleted' };
          eventSpecs.push({
            type: 'node_updated',
            data: { nodeId: detail.id, newVersion: { ...detail, metadata: updatedMetadata } },
            namespace: detailNs,
          });
          eventSpecs.push({
            type: 'node_deleted',
            data: { nodeId: detail.id, deletionTime: at },
            namespace: detailNs,
          });
          tombstones.push({
            ...detail,
            deletedAt: at,
            deletedBy,
            validTo: at,
            updatedAt: at,
            metadata: updatedMetadata,
          });
          planNodes.set(detail.id, detail);
          // P2：op result 集合不变量要求 detailsDeleted 与 targets 不相交；若调用方把详情 ID
          // 也放进 targets（会归类为 internal/forbidden），级联墓碑仍执行但不重复报告为 detailsDeleted。
          if (!targetIdSet.has(detail.id)) detailsDeleted.push(detail.id);
        }
      }
      // 重放元数据随 op record 持久化：forbidden/internal 分类与级联 detailsDeleted（仅 IDs）。
      deleteData.result.forbiddenIds = [...classified.forbidden];
      deleteData.result.internalIds = [...classified.internal];
      if (detailsDeleted.length > 0) deleteData.result.detailsDeleted = [...detailsDeleted];
      try { receiptRuntime.precheckCommitLimits({ eventSpecs, puts: updatedPuts, tombstones, opRecord: { scopeHash, requestHash } }); } catch (error) { throw mapStorageDomainError(error); }
      const existingDeleteOp = opIndex.lookup(scopeHash);
      if (existingDeleteOp && existingDeleteOp.requestHash !== requestHash) {
        throw new CapabilityError(409, 'idempotency_conflict', '同一幂等键对应了不同请求体', { key: keyValue, route: 'delete' });
      }
      const deletionPlan = receiptRuntime.buildDeletionPlan({ payload, actor, nodes: planNodes, recordIds: newlyDeletedIds, detailIds: detailsDeleted, domain: primaryNamespace, requestId: keyValue });
      const deletionIntent = deletionPlan && !existingDeleteOp ? await receiptRuntime.beginDeletionIntent(deletionPlan) : null;
      let commitResult;
      try {
        commitResult = await storage.commitInternalObject({
          eventSpecs,
          puts: updatedPuts,
          tombstones,
          opRecord: { scopeHash, requestHash },
          expect: { marker: null },
        }, ctx?.permit);
      } catch (error) {
        const mapped = mapStorageDomainError(error);
        if (deletionIntent) await receiptRuntime.settleDeletionAfterCommitError({ operationId: deletionIntent.operationId, plan: deletionPlan, deletedAt: at, deletedBy, reason: 'record_deleted', error });
        throw mapped;
      }
      if (commitResult.status === 'conflict') {
        if (deletionIntent) await receiptRuntime.abortDeletionIntent(deletionIntent.operationId, 'idempotency_conflict');
        throw new CapabilityError(409, 'idempotency_conflict', '同一幂等键对应了不同请求体', {
          key: keyValue,
          route: 'delete',
        });
      }
      if (commitResult.status === 'not_found') {
        if (deletionIntent) await receiptRuntime.abortDeletionIntent(deletionIntent.operationId, 'idempotency_state_unknown');
        throw new CapabilityError(409, 'idempotency_state_unknown', 'delete 幂等状态未知', undefined, false);
      }
      if (deletionIntent) await receiptRuntime.completeDeletionIntent({ operationId: deletionIntent.operationId, plan: deletionPlan, deletedAt: at, deletedBy, reason: 'record_deleted' });
      const opResult = commitResult.result && typeof commitResult.result === 'object'
        ? commitResult.result : null;
      const finalDeleted = Array.isArray(opResult?.deletedIds) ? opResult.deletedIds : deletedIds;
      const finalForbidden = commitResult.status === 'duplicate' && Array.isArray(opResult?.forbiddenIds)
        ? opResult.forbiddenIds.filter((id) => typeof id === 'string')
        : classified.forbidden;
      const finalInternal = commitResult.status === 'duplicate' && Array.isArray(opResult?.internalIds)
        ? opResult.internalIds.filter((id) => typeof id === 'string')
        : classified.internal;
      const storedDetailsDeleted = Array.isArray(opResult?.detailsDeleted)
        ? opResult.detailsDeleted.filter((id) => typeof id === 'string') : [];
      const finalDetailsDeleted = detailsDeleted.length > 0 ? detailsDeleted : storedDetailsDeleted;
      const excludedFromNotFound = new Set([...finalForbidden, ...finalInternal]);
      const finalNotFound = commitResult.status === 'duplicate' && Array.isArray(opResult?.notFoundIds)
        ? opResult.notFoundIds.filter((id) => !excludedFromNotFound.has(id))
        : classified.notFound;
      return {
        data: {
          deleted: finalDeleted,
          ...(commitResult.opId ? { opId: commitResult.opId } : {}),
          ...(finalDetailsDeleted.length > 0 ? { detailsDeleted: finalDetailsDeleted } : {}),
          notFound: finalNotFound,
          forbidden: finalForbidden,
          internal: finalInternal,
          partial: finalNotFound.length > 0
            || finalForbidden.length > 0
            || finalInternal.length > 0,
          replayed: commitResult.status === 'duplicate',
        },
        warnings: [],
        degraded: false,
        ...(namespaces.length === 1 ? { receiptNamespaceHash: namespaceHashOf(primaryNamespace) } : {}),
      };
    }

    async function handleArchive(payload, actor, generation, ctx = null) {
      if (payload.sync !== undefined) {
        throw new CapabilityError(400, 'legacy_sync_unsupported', '不再支持 sync 字段');
      }
      assertRequestGeneration(generation, 'archive');
      if (payload.archived !== undefined && typeof payload.archived !== 'boolean') {
        throw new CapabilityError(400, 'invalid_request', 'archived 必须是布尔值');
      }
      const archived = payload.archived !== false;
      const ids = parseIdList(payload);
      const classified = await classifyGovernanceTargets(ids, actor);
      assertRequestGeneration(generation, 'archive.commit');
      const skipped = [];
      const allowed = [];
      for (const id of classified.allowed) {
        const node = classified.nodes.get(id);
        if (node?.deletedAt) skipped.push(id);
        else allowed.push(id);
      }
      let archivedIds = [];
      let unarchivedIds = [];
      if (allowed.length > 0) {
        const markerSnapshot = {
          notFoundIds: [...classified.notFound],
          forbiddenIds: [...classified.forbidden],
          internalIds: [...classified.internal],
          skippedIds: [...skipped],
        };
        const result = await service().archive(allowed, archived, {
          ...(ctx?.permit ? { permit: ctx.permit } : {}),
          ...(ctx?.idempotency ? { marker: {
            v: 2, scopeHash: ctx.idempotency.scopeHash, requestHash: ctx.idempotency.requestHash,
            kind: archived ? 'archive' : 'unarchive', at: now(),
            ...markerSnapshot,
          } } : {}),
        });
        archivedIds = result?.archived ?? [];
        unarchivedIds = result?.unarchived ?? [];
        classified.notFound.push(...(result?.notFound ?? []));
        skipped.push(...(result?.skipped ?? []));
        classified.internal.push(...(result?.internal ?? []));
      }
      const targetNamespaces = new Set(classified.allowed.map((id) => {
        const node = classified.nodes.get(id);
        return normalizeNamespace(node?.namespace);
      }));
      return {
        data: {
          archived: archivedIds,
          unarchived: unarchivedIds,
          notFound: classified.notFound,
          skipped,
          forbidden: classified.forbidden,
          internal: classified.internal,
          partial: classified.notFound.length > 0
            || classified.forbidden.length > 0
            || classified.internal.length > 0,
          replayed: false,
        },
        warnings: [],
        degraded: false,
        ...(targetNamespaces.size === 1 ? { receiptNamespaceHash: namespaceHashOf([...targetNamespaces][0]) } : {}),
      };
    }

    // ---------- /retire ----------

    async function handleRetire(payload, actor, generation, ctx = null) {
      if (payload.sync !== undefined) {
        throw new CapabilityError(400, 'legacy_sync_unsupported', '不再支持 sync 字段');
      }
      assertRequestGeneration(generation, 'retire');
      const ids = parseIdList(payload);
      const reason = optionalString(payload.reason, 'reason', undefined, 512);
      const classified = await classifyGovernanceTargets(ids, actor);
      assertRequestGeneration(generation, 'retire.commit');
      let retired = [];
      let skipped = [];
      if (classified.allowed.length > 0) {
        const currentService = service();
        if (typeof currentService.retireRecords !== 'function') {
          throw new CapabilityError(503, 'capability_unavailable', '记忆服务不支持记录 retire', undefined, true);
        }
        const identity = identitySnapshot();
        const actorId = actor.type === 'agent'
          ? actor.agentId
          : actor.type === 'user'
            ? identity.userId
            : 'system';
        const markerSnapshot = {
          requestedIds: [...ids],
          notFoundIds: [...classified.notFound],
          forbiddenIds: [...classified.forbidden],
          internalIds: [...classified.internal],
        };
        const result = await currentService.retireRecords(classified.allowed, {
          now: now(),
          ...(reason !== undefined && reason.length > 0 ? { reason } : {}),
          actor: actorId,
          ...(ctx?.permit ? { permit: ctx.permit } : {}),
          ...(ctx?.idempotency ? { marker: {
            v: 2, scopeHash: ctx.idempotency.scopeHash, requestHash: ctx.idempotency.requestHash,
            kind: 'retire', at: now(),
            ...markerSnapshot,
          } } : {}),
        });
        retired = Array.isArray(result?.retired) ? result.retired : [];
        skipped = Array.isArray(result?.skipped) ? result.skipped : [];
      }
      const retireNamespaces = new Set(classified.allowed.map((id) => normalizeNamespace(classified.nodes.get(id)?.namespace)));
      return {
        data: {
          retired,
          skipped,
          notFound: classified.notFound,
          forbidden: classified.forbidden,
          internal: classified.internal,
          // 已 retired 的幂等重放也会进入 skipped；只有全部实际 retired 才不是 partial。
          partial: retired.length !== ids.length,
          replayed: false,
        },
        warnings: [],
        degraded: false,
        ...(retireNamespaces.size === 1 ? { receiptNamespaceHash: namespaceHashOf([...retireNamespaces][0]) } : {}),
      };
    }

    // ---------- /internal-object ----------

    function assertInternalObjectActor(actor, agentId) {
      if (actor.type === 'user' || actor.type === 'system') return;
      if (actor.type === 'agent' && actor.agentId === agentId) return;
      throw new CapabilityError(403, 'forbidden_scope', '当前 actor 不能读写该 Agent 的内部对象', {
        actor: actor.type === 'agent' ? actor.agentId : actor.type,
        agentId,
      });
    }

    function parseInternalDomain(value, { required = true } = {}) {
      if (value === undefined || value === null) {
        if (required) throw new CapabilityError(400, 'domain_invalid', '缺少 domain');
        return null;
      }
      const domain = normalizeDomain(value);
      if (!domain) throw new CapabilityError(400, 'domain_invalid', 'domain 非法', { domain: value });
      return domain;
    }

    async function findCompactByIdentity(appValue, domain, identityKey) {
      const nodes = await listNodesOfType(appValue, 'compact');
      return nodes.find((node) => !node.deletedAt
        && isInternalNode(node)
        && internalObjectKind(node) === 'compact'
        && domainOfNamespace(node.namespace) === domain
        && internalObjectMetadata(node).identityKey === identityKey) ?? null;
    }

    async function handleCompactObject(payload, actor, ctx = null) {      const op = payload.op;
      if (!['upsert', 'get', 'list', 'delete'].includes(op)) {
        throw new CapabilityError(400, 'internal_kind_invalid', 'compact op 必须是 upsert/get/list/delete');
      }
      const appValue = app();
      if (!appValue) throw new CapabilityError(503, 'capability_unavailable', '图存储尚未初始化', undefined, true);
      const identity = identitySnapshot();

      if (op === 'upsert') {
        const domain = parseInternalDomain(payload.domain);
        const strategy = payload.strategy === 'dedupe' ? 'dedupe' : 'summary';
        if (payload.strategy !== undefined && !['summary', 'dedupe'].includes(payload.strategy)) {
          throw new CapabilityError(400, 'invalid_request', 'strategy 必须是 summary | dedupe');
        }
        const sourceIds = (() => {
          if (Array.isArray(payload.sourceIds) && payload.sourceIds.length > MAX_COMPACT_SOURCES) {
            throw new CapabilityError(413, 'payload_too_large', `sourceIds 最多 ${MAX_COMPACT_SOURCES} 个`, {
              maxCompactSources: MAX_COMPACT_SOURCES,
            });
          }
          return stringArray(payload.sourceIds, 'sourceIds', 0, {
            maxItems: MAX_COMPACT_SOURCES,
            maxChars: 128,
          }) ?? [];
        })();
        if (sourceIds.length === 0) {
          throw new CapabilityError(400, 'invalid_request', 'sourceIds 不能为空');
        }
        if (new Set(sourceIds).size !== sourceIds.length) {
          throw new CapabilityError(400, 'invalid_request', 'sourceIds 不得重复');
        }
        const sourceHashes = stringArray(payload.sourceHashes, 'sourceHashes', 0, {
          maxItems: MAX_COMPACT_SOURCES,
          maxChars: 128,
        }) ?? [];
        if (sourceHashes.length > 0 && sourceHashes.length !== sourceIds.length) {
          throw new CapabilityError(400, 'invalid_request', 'sourceHashes 必须与 sourceIds 等长');
        }
        const provenanceInput = parseProvenanceInput(payload.provenance, 0);
        assertDomainWrite(actor, domain, provenanceInput, payload.threadId);
        const deferredSummary = payload.deferredSummary === true;
        if (!deferredSummary && payload.summary !== undefined && typeof payload.summary !== 'string') {
          throw validationError(0, 'summary', 'summary 必须是字符串');
        }
        const model = isObject(payload.model) ? jsonClone(payload.model) : undefined;
        if (model && byteSize(model) > MAX_JSON_FIELD_BYTES) {
          throw new CapabilityError(413, 'payload_too_large', 'model 超过大小限制');
        }
        const sourceNodes = [];
        for (const sourceId of sourceIds) {
          const source = await appValue.graph.getNode(sourceId);
          if (!source || source.deletedAt) {
            throw new CapabilityError(404, 'not_found', 'compact source 不存在', { id: sourceId });
          }
          if (isInternalNode(source)) {
            throw new CapabilityError(400, 'domain_mismatch', 'compact source 不能是内部对象', { id: sourceId });
          }
          const sourceDomain = domainOfNamespace(source.namespace);
          if (sourceDomain !== domain) {
            throw new CapabilityError(400, 'domain_mismatch', 'compact 与 source 必须同域', {
              domain,
              sourceId,
              sourceDomain,
            });
          }
          sourceNodes.push(source);
        }
        let summary;
        let tokenCount;
        if (deferredSummary) {
          const regenerated = buildCompactSummaryFromNodes(sourceNodes, strategy);
          if (!regenerated.summary.includes('\n')) {
            throw new CapabilityError(422, 'compact_summary_placeholder', 'compact 来源没有可摘要正文');
          }
          summary = regenerated.summary;
          if (Buffer.byteLength(summary, 'utf-8') > MAX_COMPACT_SUMMARY_BYTES) {
            throw new CapabilityError(413, 'payload_too_large', 'summary 超过 64 KiB');
          }
          tokenCount = regenerated.tokenCount;
        } else {
          summary = nonEmptyString(payload.summary, 'summary', 0);
          if (Buffer.byteLength(summary, 'utf-8') > MAX_COMPACT_SUMMARY_BYTES) {
            throw new CapabilityError(413, 'payload_too_large', 'summary 超过 64 KiB');
          }
          // 只有标题/计数的占位摘要不得落图；恢复路径应使用 deferredSummary。
          if (/^Compact · \d+ records(?: · [^\n]*)?$/.test(summary.trim())) {
            throw new CapabilityError(422, 'compact_summary_placeholder', 'compact 摘要不能是占位标题');
          }
          tokenCount = optionalNumber(payload.tokenCount, 'tokenCount', 0);
          if (tokenCount !== undefined && tokenCount < 0) {
            throw validationError(0, 'tokenCount', 'tokenCount 不能为负数');
          }
        }
        const effectiveSourceHashes = sourceHashes.length > 0
          ? [...sourceHashes]
          : sourceNodes.map((source) => `sha256:${sha256Hex(canonicalJson(source.content ?? null))}`);
        const identityKey = sha256Hex(canonicalJson({
          domain,
          strategy,
          sourceIds: [...sourceIds].sort(),
          sourceHashes: effectiveSourceHashes,
        }));
        const existing = await findCompactByIdentity(appValue, domain, identityKey);
        if (existing) {
          return {
            data: {
              object: compactObjectView(existing, {
                userId: identity.userId,
                stale: await isCompactStale(appValue, existing),
              }),
              replayed: false,
            },
            warnings: [],
            degraded: false,
          };
        }
        const provenance = buildWriteProvenance({
          input: provenanceInput,
          actor,
          identity,
          hostId,
          now: now(),
          threadId: provenanceInput.threadId ?? payload.threadId ?? null,
        });
        const content = {
          summary,
          sourceIds: [...sourceIds],
          sourceHashes: effectiveSourceHashes,
          strategy,
          ...(tokenCount !== undefined ? { tokenCount } : {}),
          ...(model !== undefined ? { model } : {}),
        };
        const node = await appValue.graph.createNode('compact', content, undefined, {
          namespace: domain,
          metadata: {
            internal: true,
            internalObject: {
              schema: 1,
              kind: 'compact',
              strategy,
              identityKey,
              sourceIds: [...sourceIds],
              sourceHashes: effectiveSourceHashes,
            },
            provenance,
            ...(ctx?.idempotency ? { idempotency: {
              v: 2,
              scopeHash: ctx.idempotency.scopeHash,
              requestHash: ctx.idempotency.requestHash,
              kind: 'internal_object',
              at: now(),
            } } : {}),
          },
        }, ctx?.permit);
        if (!node) throw new CapabilityError(503, 'capability_unavailable', 'compact 写入后读取失败', undefined, true);
        return {
          data: {
            object: compactObjectView(node, { userId: identity.userId, stale: false }),
            replayed: false,
          },
          warnings: [],
          degraded: false,
        };
      }

      if (op === 'get') {
        if (typeof payload.id !== 'string' || payload.id.length === 0) {
          throw new CapabilityError(400, 'invalid_request', 'compact get 需要 id');
        }
        const node = await appValue.graph.getNode(payload.id);
        if (!node || node.deletedAt || !isInternalNode(node) || internalObjectKind(node) !== 'compact') {
          throw new CapabilityError(404, 'not_found', 'compact 不存在', { id: payload.id });
        }
        return {
          data: {
            object: compactObjectView(node, {
              userId: identity.userId,
              stale: await isCompactStale(appValue, node),
            }),
            replayed: false,
          },
          warnings: [],
          degraded: false,
        };
      }

      if (op === 'list') {
        let domains = null;
        if (payload.domains !== undefined) {
          if (!Array.isArray(payload.domains) || payload.domains.length > MAX_DOMAINS) {
            throw new CapabilityError(400, 'invalid_request', `domains 最多 ${MAX_DOMAINS} 个`);
          }
          domains = payload.domains.map((value) => {
            const domain = normalizeDomain(value);
            if (!domain) throw new CapabilityError(400, 'domain_invalid', 'domains 含非法域', { domain: value });
            return domain;
          });
        }
        const limit = clampLimit(payload.limit, 20);
        const staleOnly = payload.stale === true;
        const nodes = (await listNodesOfType(appValue, 'compact'))
          .filter((node) => !node.deletedAt && isInternalNode(node) && internalObjectKind(node) === 'compact')
          .filter((node) => domains === null || domains.includes(domainOfNamespace(node.namespace)))
          .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
        const objects = [];
        for (const node of nodes) {
          const stale = await isCompactStale(appValue, node);
          if (staleOnly && !stale) continue;
          objects.push(compactObjectView(node, { userId: identity.userId, stale }));
        }
        return {
          data: { objects: objects.slice(0, limit), total: objects.length, replayed: false },
          warnings: [],
          degraded: false,
        };
      }

      // delete
      if (actor.type !== 'user' && actor.type !== 'system') {
        throw new CapabilityError(403, 'forbidden_scope', '删除 compact 需要 user/system 权限');
      }
      if (typeof payload.id !== 'string' || payload.id.length === 0) {
        throw new CapabilityError(400, 'invalid_request', 'compact delete 需要 id');
      }
      const node = await appValue.graph.getNode(payload.id);
      if (!node || node.deletedAt || !isInternalNode(node) || internalObjectKind(node) !== 'compact') {
        throw new CapabilityError(404, 'not_found', 'compact 不存在', { id: payload.id });
      }
      await appValue.graph.deleteNode(payload.id, ctx?.permit);
      return {
        data: { deleted: true, id: payload.id, replayed: false },
        warnings: [],
        degraded: false,
      };
    }

    async function handleSelfRecordObject(payload, actor, ctx = null) {
      const op = payload.op;
      if (!['upsert', 'get'].includes(op)) {
        throw new CapabilityError(400, 'internal_kind_invalid', 'self_record op 必须是 upsert/get');
      }
      if (!isValidAgentId(payload.agentId)) {
        throw new CapabilityError(400, 'invalid_agent_id', 'agentId 格式非法');
      }
      const agentId = payload.agentId;
      assertInternalObjectActor(actor, agentId);
      const domain = `agent:${agentId}`;
      if (payload.domain !== undefined && payload.domain !== domain) {
        throw new CapabilityError(400, 'domain_mismatch', 'SelfRecord 必须位于 agent:<agentId> 域', {
          domain: payload.domain,
          expected: domain,
        });
      }
      if (payload.sync !== undefined || payload['self.sync'] !== undefined) {
        throw new CapabilityError(400, 'legacy_sync_unsupported', '不再支持 sync/self.sync 字段');
      }
      const appValue = app();
      if (!appValue) throw new CapabilityError(503, 'capability_unavailable', '图存储尚未初始化', undefined, true);
      const identity = identitySnapshot();
      const current = await currentSelfRecord(appValue, agentId);
      if (op === 'get') {
        return {
          data: {
            object: current ? selfRecordView(current, { userId: identity.userId }) : null,
            replayed: false,
          },
          warnings: [],
          degraded: false,
        };
      }
      const currentRevision = current ? internalObjectRevision(current) : 0;
      if (hasValue(payload.expectedRevision)) {
        if (typeof payload.expectedRevision !== 'number' || !Number.isInteger(payload.expectedRevision) || payload.expectedRevision < 0) {
          throw new CapabilityError(400, 'invalid_request', 'expectedRevision 必须是非负整数');
        }
        if (payload.expectedRevision !== currentRevision) {
          throw new CapabilityError(409, 'revision_mismatch', 'SelfRecord revision 冲突', {
            agentId,
            currentRevision,
            expectedRevision: payload.expectedRevision,
          }, true);
        }
      }
      const record = normalizeSelfRecord(payload.record, 0);
      const provenanceInput = parseProvenanceInput(payload.provenance, 0);
      assertDomainWrite(actor, domain, provenanceInput, null);
      const provenance = buildWriteProvenance({
        input: provenanceInput,
        actor,
        identity,
        hostId,
        now: now(),
      });
      const revision = currentRevision + 1;
      const node = await appValue.graph.createNode('self_record', {
        agentId,
        revision,
        record,
      }, undefined, {
        namespace: domain,
        metadata: {
          internal: true,
          internalObject: { schema: 1, kind: 'self_record', agentId, revision },
          provenance,
          ...(ctx?.idempotency ? { idempotency: {
            v: 2,
            scopeHash: ctx.idempotency.scopeHash,
            requestHash: ctx.idempotency.requestHash,
            kind: 'internal_object',
            at: now(),
          } } : {}),
        },
      }, ctx?.permit);
      if (!node) throw new CapabilityError(503, 'capability_unavailable', 'SelfRecord 写入后读取失败', undefined, true);
      return {
        data: { object: selfRecordView(node, { userId: identity.userId }), conflict: null, replayed: false },
        warnings: [],
        degraded: false,
      };
    }

    function checkpointGraphReferences(state, payload) {
      const recordIds = [
        ...(Array.isArray(payload.recordIds) ? payload.recordIds : []),
        ...(Array.isArray(state?.references?.recordIds) ? state.references.recordIds : []),
        ...(Array.isArray(state?.decisions) ? state.decisions.flatMap((entry) => entry?.recordIds ?? []) : []),
        ...(isObject(state?.progress)
          ? ['done', 'doing', 'blocked'].flatMap((key) => (
            Array.isArray(state.progress[key]) ? state.progress[key].flatMap((entry) => entry?.recordIds ?? []) : []
          ))
          : []),
      ];
      const detailIds = [
        ...(Array.isArray(payload.detailIds) ? payload.detailIds : []),
        ...(Array.isArray(state?.references?.detailIds) ? state.references.detailIds : []),
      ];
      return {
        recordIds: [...new Set(recordIds.filter((id) => typeof id === 'string' && id.length > 0))],
        detailIds: [...new Set(detailIds.filter((id) => typeof id === 'string' && id.length > 0))],
      };
    }

    async function validateCheckpointGraphReferences(appValue, checkpointDomain, { recordIds, detailIds }) {
      let referenceDomain = null;
      for (const id of recordIds) {
        const node = await appValue.graph.getNode(id);
        if (!node || node.deletedAt) {
          throw new CapabilityError(404, 'not_found', 'checkpoint 引用的 MemoryRecord 不存在或已删除', { id });
        }
        if (isInternalNode(node) || !RECORD_NODE_TYPES.has(node.type)) {
          throw new CapabilityError(400, 'invalid_reference_type', 'checkpoint recordIds 必须是 MemoryRecord', {
            id,
            type: node.type,
          });
        }
        const domain = domainOfNamespace(node.namespace);
        if (domain.startsWith('__')) {
          throw new CapabilityError(400, 'invalid_reference_type', 'checkpoint 不能引用内部域对象', { id, domain });
        }
        if (domain !== checkpointDomain) {
          throw new CapabilityError(400, 'domain_mismatch', 'checkpoint 引用必须与 checkpoint 同域', {
            domain: checkpointDomain,
            referenceDomain: domain,
            id,
          });
        }
        referenceDomain = domain;
      }
      for (const id of detailIds) {
        const node = await appValue.graph.getNode(id);
        if (!node || node.deletedAt) {
          throw new CapabilityError(404, 'not_found', 'checkpoint 引用的 DetailRecord 不存在或已删除', { id });
        }
        if (node.type !== 'detail_record') {
          throw new CapabilityError(400, 'invalid_reference_type', 'checkpoint detailIds 必须是 DetailRecord', {
            id,
            type: node.type,
          });
        }
        const content = isObject(node.content) ? node.content : {};
        const expiresAt = typeof content.expiresAt === 'number' ? content.expiresAt : 0;
        if (expiresAt > 0 && expiresAt < now()) {
          throw new CapabilityError(400, 'reference_expired', 'checkpoint 不能引用已过期 DetailRecord', { id });
        }
        const domain = domainOfNamespace(node.namespace);
        if (domain !== checkpointDomain) {
          throw new CapabilityError(400, 'domain_mismatch', 'checkpoint 引用必须与 checkpoint 同域', {
            domain: checkpointDomain,
            referenceDomain: domain,
            id,
          });
        }
        referenceDomain = domain;
      }
      return referenceDomain;
    }

    async function handleCheckpointObject(payload, actor, ctx = null) {
      const op = payload.op;
      if (!['upsert', 'get', 'list', 'delete'].includes(op)) {
        throw new CapabilityError(400, 'internal_kind_invalid', 'context_checkpoint op 必须是 upsert/get/list/delete');
      }
      if (!isValidAgentId(payload.agentId)) {
        throw new CapabilityError(400, 'invalid_agent_id', 'agentId 格式非法');
      }
      const agentId = payload.agentId;
      if (payload.sync !== undefined || payload['checkpoint.sync'] !== undefined) {
        throw new CapabilityError(400, 'legacy_sync_unsupported', '不再支持 sync/checkpoint.sync 字段');
      }
      const appValue = app();
      if (!appValue) throw new CapabilityError(503, 'capability_unavailable', '图存储尚未初始化', undefined, true);
      const identity = identitySnapshot();

      const readDomain = (() => {
        if (payload.domain === undefined || payload.domain === null) return null;
        const domain = parseInternalDomain(payload.domain);
        if (domain !== 'default' && !domain.startsWith('task:')) {
          throw new CapabilityError(400, 'domain_mismatch', 'Checkpoint 只能位于 task:<key> 或 default 域', {
            domain,
          });
        }
        return domain;
      })();
      const assertCheckpointRead = (domain) => {
        if (domain.startsWith('task:')) return;
        assertInternalObjectActor(actor, agentId);
      };

      if (op === 'get') {
        if (payload.id !== undefined) {
          if (typeof payload.id !== 'string' || payload.id.length === 0) {
            throw new CapabilityError(400, 'invalid_request', 'id 非法');
          }
          const byId = await appValue.graph.getNode(payload.id);
          if (!byId || byId.deletedAt || !isV2CheckpointNode(byId) || internalObjectKind(byId) !== 'context_checkpoint') {
            return { data: { object: null, replayed: false }, warnings: [], degraded: false };
          }
          const visible = !checkpointExpired(byId, now()) ? byId : null;
          const view = visible ? checkpointObjectView(visible, { userId: identity.userId }) : null;
          if (view) assertCheckpointRead(view.domain);
          return {
            data: { object: view, replayed: false },
            warnings: checkpointWarnings(view),
            degraded: checkpointDegraded(view),
          };
        }
        const threadId = parseThreadId(payload.threadId);
        if (!threadId) throw new CapabilityError(400, 'invalid_thread_id', 'checkpoint get 需要 threadId');
        const requestedTaskId = typeof payload.fleetTaskId === 'string' && payload.fleetTaskId.length > 0
          ? payload.fleetTaskId
          : (typeof payload.taskId === 'string' && payload.taskId.length > 0 ? payload.taskId : null);
        const candidates = readDomain
          ? [readDomain]
          : [...new Set([
            ...(requestedTaskId ? [`task:${requestedTaskId}`] : []),
            `task:${threadId}`,
            'default',
          ])];
        let visible = null;
        for (const domain of candidates) {
          const node = await currentCheckpoint(appValue, { agentId, threadId, domain });
          if (!node || node.deletedAt || checkpointExpired(node, now())) continue;
          visible = node;
          break;
        }
        const view = visible ? checkpointObjectView(visible, { userId: identity.userId }) : null;
        if (view) assertCheckpointRead(view.domain);
        let highWater = 0;
        for (const entry of candidates) {
          highWater = Math.max(highWater, await highestCheckpointRevision(appValue, {
            agentId,
            threadId,
            domain: entry,
          }));
        }
        return {
          data: {
            object: view,
            highWater,
            latestRevision: highWater,
            replayed: false,
          },
          warnings: checkpointWarnings(view),
          degraded: checkpointDegraded(view),
        };
      }

      if (op === 'list') {
        const threadId = payload.threadId === undefined ? null : parseThreadId(payload.threadId);
        const limit = clampLimit(payload.limit, 20);
        if (!readDomain?.startsWith('task:')) assertInternalObjectActor(actor, agentId);
        const nodes = (await allCheckpoints(appValue, agentId, threadId, { includeDeleted: true }))
          .filter((node) => (readDomain ? domainOfNamespace(node.namespace) === readDomain : true))
          .sort(compareInternalObjectNodes);
        const latestByKey = new Map();
        for (const node of nodes) {
          const key = checkpointRevisionKey(node);
          if (!latestByKey.has(key)) latestByKey.set(key, node);
        }
        const views = [...latestByKey.values()]
          .filter((node) => !node.deletedAt && !checkpointExpired(node, now()))
          .map((node) => checkpointObjectView(node, { userId: identity.userId }));
        return {
          data: { objects: views.slice(0, limit), total: views.length, replayed: false },
          warnings: [...new Set(views.flatMap((view) => checkpointWarnings(view)))],
          degraded: views.some((view) => checkpointDegraded(view)),
        };
      }

      if (op === 'delete') {
        if (actor.type !== 'user' && actor.type !== 'system') {
          throw new CapabilityError(403, 'forbidden_scope', '删除 checkpoint 需要 user/system 权限');
        }
        if (payload.id !== undefined) {
          if (typeof payload.id !== 'string' || payload.id.length === 0) {
            throw new CapabilityError(400, 'invalid_request', 'id 非法');
          }
          const node = await appValue.graph.getNode(payload.id);
          if (!node || node.deletedAt || !isV2CheckpointNode(node) || internalObjectKind(node) !== 'context_checkpoint') {
            throw new CapabilityError(404, 'not_found', 'checkpoint 不存在', { id: payload.id });
          }
          const revisionAgentId = checkpointAgentId(node);
          const revisionThreadId = checkpointThreadId(node);
          const revisions = revisionAgentId && revisionThreadId
            ? await allCheckpoints(appValue, revisionAgentId, revisionThreadId)
            : [node];
          for (const revision of revisions) {
            await appValue.graph.deleteNode(revision.id, ctx?.permit);
          }
          return {
            data: { deleted: true, id: payload.id, count: revisions.length, replayed: false },
            warnings: [],
            degraded: false,
          };
        }
        const threadId = parseThreadId(payload.threadId);
        if (!threadId) throw new CapabilityError(400, 'invalid_thread_id', 'checkpoint delete 需要 id 或 threadId');
        const nodes = (await allCheckpoints(appValue, agentId, threadId))
          .filter((node) => (readDomain ? domainOfNamespace(node.namespace) === readDomain : true));
        for (const node of nodes) {
          await appValue.graph.deleteNode(node.id, ctx?.permit);
        }
        return {
          data: { deleted: nodes.length > 0, count: nodes.length, replayed: false },
          warnings: [],
          degraded: false,
        };
      }

      // upsert
      const threadId = parseThreadId(payload.threadId);
      if (!threadId) throw new CapabilityError(400, 'invalid_thread_id', 'checkpoint 需要 threadId');
      assertInternalObjectActor(actor, agentId);
      if (payload.force === true && actor.type === 'agent') {
        throw new CapabilityError(403, 'forbidden_scope', 'force=true 仅允许 user/system');
      }
      const state = normalizeCheckpointState(payload.state, 0);
      let summary = null;
      if (payload.summary !== undefined && payload.summary !== null) {
        if (typeof payload.summary !== 'string') throw validationError(0, 'summary', 'summary 必须是字符串');
        if (Buffer.byteLength(payload.summary, 'utf-8') > MAX_COMPACT_SUMMARY_BYTES) {
          throw new CapabilityError(413, 'payload_too_large', 'summary 超过 64 KiB');
        }
        summary = payload.summary;
      }
      const warnings = [];
      if (state.contentMode === 'summary_only' && summary === null) warnings.push('summary_unavailable');
      const incomingWarnings = Array.isArray(payload.warnings)
        ? payload.warnings
        : (typeof payload.warning === 'string' ? [payload.warning] : []);
      for (const warning of incomingWarnings) {
        if (typeof warning === 'string' && warning.length > 0 && !warnings.includes(warning)) warnings.push(warning);
      }
      let domain = 'default';
      if (payload.domain !== undefined && payload.domain !== null) {
        domain = parseInternalDomain(payload.domain);
      } else if (state.task.key.startsWith('task:')) {
        domain = parseInternalDomain(state.task.key);
      } else if (state.task.key !== 'default') {
        throw new CapabilityError(400, 'domain_mismatch', 'Checkpoint 只能位于 task:<key> 或 default 域', {
          domain: state.task.key,
          threadId,
        });
      }
      if (state.task.key !== domain) {
        throw new CapabilityError(400, 'domain_mismatch', 'state.task.key 必须等于 domain', {
          domain,
          taskKey: state.task.key,
        });
      }
      if (state.task.threadId !== threadId) {
        throw new CapabilityError(400, 'domain_mismatch', 'state.task.threadId 必须等于路径 threadId', {
          threadId,
          taskThreadId: state.task.threadId,
        });
      }
      if (domain !== 'default') {
        const validTaskDomain = domain.startsWith('task:')
          && (domain.slice('task:'.length) === threadId
            || domain.slice('task:'.length) === state.task.fleetTaskId
            || domain.slice('task:'.length) === payload.fleetTaskId
            || domain.slice('task:'.length) === payload.taskId);
        if (!validTaskDomain) {
          throw new CapabilityError(400, 'domain_mismatch', 'Checkpoint 只能位于 task:<threadId|taskId> 或 default 域', {
            domain,
            threadId,
            fleetTaskId: state.task.fleetTaskId,
          });
        }
      }
      const current = await currentCheckpoint(appValue, { agentId, threadId, domain });
      const currentRevision = await highestCheckpointRevision(appValue, { agentId, threadId, domain });
      const liveCurrent = current && !current.deletedAt && !checkpointExpired(current, now())
        ? current
        : null;
      if (hasValue(payload.expectedRevision)) {
        if (typeof payload.expectedRevision !== 'number' || !Number.isInteger(payload.expectedRevision) || payload.expectedRevision < 0) {
          throw new CapabilityError(400, 'invalid_request', 'expectedRevision 必须是非负整数');
        }
        // 兼容策略：没有 live checkpoint（显式删除或全部过期）时，宿主按
        // existing create convention 发送 expectedRevision=0 仍允许重建；
        // revision 仍从 high-water 前进，不复用旧 revision。
        const createAfterNoLive = payload.expectedRevision === 0 && liveCurrent === null;
        if (payload.expectedRevision !== currentRevision && !createAfterNoLive) {
          throw new CapabilityError(409, 'revision_mismatch', 'checkpoint revision 冲突', {
            agentId,
            threadId,
            domain,
            currentRevision,
            expectedRevision: payload.expectedRevision,
          }, true);
        }
      }
      const currentContent = liveCurrent && isObject(liveCurrent.content) ? liveCurrent.content : {};
      const currentLease = isObject(currentContent.lease) ? currentContent.lease : null;
      if (currentLease && typeof currentLease.until === 'number' && currentLease.until > now()
        && currentLease.hostId !== hostId) {
        if (payload.force !== true) {
          throw new CapabilityError(409, 'checkpoint_lease_held', 'checkpoint 租约被其他 host 持有', {
            hostId: currentLease.hostId,
            until: currentLease.until,
          }, true);
        }
        if (actor.type !== 'user' && actor.type !== 'system') {
          throw new CapabilityError(403, 'forbidden_scope', '只有 user/system 可以抢占租约');
        }
      }
      const payloadRecordIds = stringArray(payload.recordIds, 'recordIds', 0, {
        maxItems: MAX_COMPACT_SOURCES,
        maxChars: 128,
      }) ?? [];
      const payloadDetailIds = stringArray(payload.detailIds, 'detailIds', 0, {
        maxItems: MAX_COMPACT_SOURCES,
        maxChars: 128,
      }) ?? [];
      const graphReferences = checkpointGraphReferences(state, {
        recordIds: payloadRecordIds,
        detailIds: payloadDetailIds,
      });
      await validateCheckpointGraphReferences(appValue, domain, graphReferences);
      const recordIds = graphReferences.recordIds;
      const detailIds = graphReferences.detailIds;
      const expiresAt = payload.expiresAt === undefined || payload.expiresAt === null
        ? 0
        : optionalNumber(payload.expiresAt, 'expiresAt', 0);
      if (expiresAt < 0) throw validationError(0, 'expiresAt', 'expiresAt 不能为负数');
      let leaseMs = DEFAULT_CHECKPOINT_LEASE_MS;
      if (payload.leaseMs !== undefined && payload.leaseMs !== null) {
        if (typeof payload.leaseMs !== 'number' || !Number.isFinite(payload.leaseMs) || payload.leaseMs <= 0) {
          throw validationError(0, 'leaseMs', 'leaseMs 必须是正数');
        }
        leaseMs = Math.min(payload.leaseMs, 3_600_000);
      }
      const lease = { hostId, until: now() + leaseMs };
      const provenanceInput = parseProvenanceInput(payload.provenance, 0);
      assertDomainWrite(actor, domain.startsWith('task:') ? `task:${threadId}` : domain, {
        ...provenanceInput,
        threadId: provenanceInput.threadId ?? threadId,
      }, threadId);
      const provenance = buildWriteProvenance({
        input: provenanceInput,
        actor,
        identity,
        hostId,
        now: now(),
        threadId: provenanceInput.threadId ?? threadId,
      });
      const revision = currentRevision + 1;
      const updatedBy = {
        agentId: actor.type === 'agent' ? actor.agentId : null,
        actorType: actor.type,
        hostId,
        at: now(),
      };
      const content = {
        agentId,
        threadId,
        revision,
        state,
        contentMode: state.contentMode,
        structured: state.contentMode === 'structured',
        summary,
        recordIds,
        detailIds,
        lease,
        updatedBy,
        expiresAt,
      };
      const node = await appValue.graph.createNode('context_checkpoint', content, undefined, {
        namespace: domain,
        metadata: {
          internal: true,
          internalObject: {
            schema: 2,
            kind: 'context_checkpoint',
            agentId,
            threadId,
            revision,
            lease,
            taskKey: domain,
            contentMode: state.contentMode,
            structured: state.contentMode === 'structured',
            cloudId: identity.cloudId ?? null,
          },
          provenance,
          ...(ctx?.idempotency ? { idempotency: {
            v: 2,
            scopeHash: ctx.idempotency.scopeHash,
            requestHash: ctx.idempotency.requestHash,
            kind: 'internal_object',
            at: now(),
          } } : {}),
        },
      }, ctx?.permit);
      if (!node) {
        throw new CapabilityError(503, 'capability_unavailable', 'checkpoint 写入后读取失败', undefined, true);
      }
      const view = checkpointObjectView(node, { userId: identity.userId });
      return {
        data: { object: view, conflict: null, replayed: false },
        warnings: [...new Set([...warnings, ...checkpointWarnings(view)])],
        degraded: checkpointDegraded(view),
      };
    }



    // [/internal-object-write]
    async function handleInternalObject(payload, actor, generation, ctx = null) {
      if (payload.sync !== undefined || payload['self.sync'] !== undefined || payload['checkpoint.sync'] !== undefined) {
        throw new CapabilityError(400, 'legacy_sync_unsupported', '不再支持 sync/self.sync/checkpoint.sync 字段');
      }
      assertRequestGeneration(generation, 'internal-object');
      const kind = payload.kind;
      if (!INTERNAL_OBJECT_KINDS.includes(kind)) {
        throw new CapabilityError(400, 'internal_kind_invalid', 'kind 必须是 compact | self_record | context_checkpoint');
      }
      if (kind === 'compact') return handleCompactObject(payload, actor, ctx);
      if (kind === 'self_record') return handleSelfRecordObject(payload, actor, ctx);
      return handleCheckpointObject(payload, actor, ctx);
    }

    // ---------- /detail ----------

    /**
     * 详情配额可被本机 admin 配置收紧（`memoryRuntime.detailLimits`）；
     * 默认值仍是契约的 256 MiB/域、1 GiB/云、64 MiB/thread。
     * 该配置只在 capability 进程内使用，不进入公共 MCP 工具面。
     */
    function detailLimitsForConfig() {
      const raw = getConfig()?.memoryRuntime?.detailLimits;
      const limits = { ...DEFAULT_DETAIL_QUOTA_LIMITS };
      if (isObject(raw)) {
        for (const key of ['domainBytes', 'cloudBytes', 'threadBytes']) {
          const value = raw[key];
          if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
            // 契约只允许在默认配额内收紧，不允许配置放大。
            limits[key] = Math.min(limits[key], Math.trunc(value));
          }
        }
      }
      return limits;
    }

    function detailCoreError(error, index) {
      if (error instanceof CapabilityError) return error;
      const mapped = mapStorageDomainError(error);
      if (mapped) return mapped;
      if (error?.code === 'DETAIL_QUOTA_EXCEEDED') {
        return new CapabilityError(413, 'detail_quota_exceeded', '详情配额超限且无法淘汰', {
          ...(Number.isInteger(index) ? { index } : {}),
          ...(isObject(error.details) ? error.details : {}),
        });
      }
      if (error?.name === 'ValidationError' || error?.code === 'VALIDATION_INVALID_NODE') {
        return new CapabilityError(422, 'validation_failed', error.message ?? '详情字段非法', {
          ...(Number.isInteger(index) ? { index } : {}),
          ...(isObject(error.details) ? error.details : {}),
        });
      }
      return new CapabilityError(500, 'internal', '能力接口内部错误', undefined, true);
    }

    function parseDetailKinds(value) {
      if (value === undefined || value === null) return undefined;
      if (!Array.isArray(value) || value.length === 0) {
        throw new CapabilityError(400, 'invalid_request', 'detailKinds 必须是非空数组');
      }
      const kinds = [];
      for (const kind of value) {
        if (!isDetailKind(kind)) {
          throw new CapabilityError(400, 'invalid_request', 'detailKinds 含未知类型', { detailKind: kind });
        }
        if (!kinds.includes(kind)) kinds.push(kind);
      }
      return kinds;
    }

    function assertDetailGovernance(actor, includeExpired, includeDeleted) {
      if (!includeExpired && !includeDeleted) return;
      if (actor.type === 'user' || actor.type === 'system') return;
      throw new CapabilityError(403, 'forbidden_scope', 'includeExpired/includeDeleted 仅允许 user/system 治理读取');
    }

    function validateDetailItem(raw, index, requestThreadId, actor) {
      if (!isObject(raw)) throw validationError(index, 'item', 'item 必须是对象');
      for (const key of ['internal', 'internalObject', 'owner']) {
        if (hasValue(raw[key])) {
          throw validationError(index, key, `${key} 是服务端受保护字段`);
        }
      }
      if (hasValue(raw.type) && raw.type !== 'detail_record') {
        throw validationError(index, 'type', 'type 固定为 detail_record');
      }
      if (hasValue(raw.kind) && raw.kind !== 'detail_record') {
        throw validationError(index, 'kind', 'kind 固定为 detail_record');
      }
      if (!hasValue(raw.domain) || (typeof raw.domain === 'string' && raw.domain.trim() === '')) {
        throw validationError(index, 'domain', 'item.domain 必填');
      }
      const domain = normalizeDomain(raw.domain);
      if (!domain) {
        throw new CapabilityError(400, 'domain_invalid', 'item.domain 非法', {
          index,
          ...(typeof raw.domain === 'string' ? { domain: raw.domain } : {}),
        });
      }
      if (hasValue(raw.namespace) && raw.namespace !== domain) {
        throw ownerMismatchError(index, domain, { ownerType: 'namespace', ownerId: domain }, {
          ownerType: 'namespace',
          ownerId: raw.namespace,
        });
      }
      if (!isDetailKind(raw.detailKind)) {
        throw validationError(index, 'detailKind', 'detailKind 非法');
      }
      if (typeof raw.text !== 'string' || raw.text.trim() === '') {
        throw validationError(index, 'text', 'text 必须是非空字符串');
      }
      if (detailTextBytes(raw.text) > MAX_DETAIL_TEXT_BYTES) {
        throw new CapabilityError(413, 'payload_too_large', `text 超过 ${MAX_DETAIL_TEXT_BYTES} 字节`, {
          index,
          maxBytes: MAX_DETAIL_TEXT_BYTES,
        });
      }
      const contentHash = detailContentHash(raw.text);
      if (hasValue(raw.contentHash) && raw.contentHash !== contentHash) {
        throw validationError(index, 'contentHash', 'contentHash 必须等于 sha256(text)', {
          expected: contentHash,
        });
      }
      if (hasValue(raw.mime) && !isDetailMime(raw.mime)) {
        throw validationError(index, 'mime', 'mime 非法');
      }
      if (hasValue(raw.role) && !isDetailRole(raw.role)) {
        throw validationError(index, 'role', 'role 非法');
      }
      if (raw.detailKind === 'raw_chunk' && !hasValue(raw.role)) {
        throw validationError(index, 'role', 'raw_chunk 需要 role');
      }
      if (raw.role === 'tool' && raw.detailKind !== 'tool_output') {
        throw validationError(index, 'detailKind', 'tool role 必须使用 tool_output');
      }
      if (raw.detailKind === 'tool_output' && hasValue(raw.role) && raw.role !== 'tool') {
        throw validationError(index, 'role', 'tool_output 必须使用 tool role');
      }
      if (hasValue(raw.messageId)
        && (typeof raw.messageId !== 'string' || raw.messageId.length > 256)) {
        throw validationError(index, 'messageId', 'messageId 需为 1–256 字符');
      }
      if (hasValue(raw.chunkIndex)
        && (typeof raw.chunkIndex !== 'number' || !Number.isInteger(raw.chunkIndex) || raw.chunkIndex < 0)) {
        throw validationError(index, 'chunkIndex', 'chunkIndex 必须是非负整数');
      }
      if (hasValue(raw.turn)
        && (typeof raw.turn !== 'number' || !Number.isInteger(raw.turn) || raw.turn < 0)) {
        throw validationError(index, 'turn', 'turn 必须是非负整数');
      }
      if (hasValue(raw.retentionClass) && !isDetailRetentionClass(raw.retentionClass)) {
        throw validationError(index, 'retentionClass', 'retentionClass 非法');
      }
      if (raw.role === 'tool' && raw.detailKind === 'document_slice') {
        throw validationError(index, 'detailKind', 'tool role 不能使用 document_slice');
      }
      const expectedRetentionClass = raw.role === 'tool' || raw.detailKind === 'tool_output'
        ? 'tool_output'
        : raw.detailKind === 'document_slice' ? 'document_slice' : 'conversation';
      if (raw.retentionClass === 'pinned' && actor.type !== 'user' && actor.type !== 'system') {
        throw validationError(index, 'retentionClass', 'pinned 仅允许 user/system 显式治理');
      }
      if (hasValue(raw.retentionClass) && raw.retentionClass !== 'pinned'
        && raw.retentionClass !== expectedRetentionClass) {
        throw validationError(index, 'retentionClass', 'retentionClass 与 role/detailKind 不一致', {
          expected: expectedRetentionClass,
        });
      }
      const retentionClass = hasValue(raw.retentionClass) ? raw.retentionClass : expectedRetentionClass;
      if (hasValue(raw.expiresAt)
        && (typeof raw.expiresAt !== 'number' || !Number.isFinite(raw.expiresAt) || raw.expiresAt < 0)) {
        throw validationError(index, 'expiresAt', 'expiresAt 必须是非负数字');
      }
      try {
        resolveDetailExpiresAt(retentionClass, hasValue(raw.expiresAt) ? raw.expiresAt : undefined, now());
      } catch (error) {
        throw validationError(index, 'expiresAt', error.message);
      }
      if (hasValue(raw.redaction)) {
        if (!isObject(raw.redaction)) throw validationError(index, 'redaction', 'redaction 必须是对象');
        if (raw.redaction.applied !== undefined && typeof raw.redaction.applied !== 'boolean') {
          throw validationError(index, 'redaction.applied', 'redaction.applied 必须是布尔值');
        }
        if (raw.redaction.rules !== undefined
          && (!Array.isArray(raw.redaction.rules)
            || raw.redaction.rules.some((rule) => typeof rule !== 'string' || rule.length === 0 || rule.length > 256)
            || raw.redaction.rules.length > 64)) {
          throw validationError(index, 'redaction.rules', 'redaction.rules 非法');
        }
      }
      if (hasValue(raw.clientItemId)
        && (typeof raw.clientItemId !== 'string' || !CLIENT_ITEM_ID_RE.test(raw.clientItemId))) {
        throw validationError(index, 'clientItemId', 'clientItemId 格式非法');
      }
      const safeMetadata = {};
      if (hasValue(raw.metadata)) {
        if (!isObject(raw.metadata)) throw validationError(index, 'metadata', 'metadata 必须是对象');
        for (const [key, value] of Object.entries(raw.metadata)) {
          if (PROTECTED_METADATA_KEYS.has(key)
            || ['expiresAt', 'detailKind', 'recordIds', 'deletedReason', 'detailAvailable'].includes(key)) {
            throw validationError(index, `metadata.${key}`, 'metadata 含受保护字段', { field: key });
          }
          safeMetadata[key] = value;
        }
      }
      if (hasValue(raw.recordIds)) {
        if (!Array.isArray(raw.recordIds) || raw.recordIds.length === 0) {
          throw validationError(index, 'recordIds', 'recordIds 必须是非空数组');
        }
        if (raw.recordIds.length > MAX_DETAIL_RECORD_IDS) {
          throw validationError(index, 'recordIds', `recordIds 最多 ${MAX_DETAIL_RECORD_IDS} 项`);
        }
        if (raw.recordIds.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 128)) {
          throw validationError(index, 'recordIds', 'recordIds 含非法节点 id');
        }
      }
      const provenanceInput = parseProvenanceInput(raw.provenance, index);
      let detailThreadId = hasValue(raw.threadId) ? raw.threadId : null;
      if (hasValue(raw.threadId) && (typeof raw.threadId !== 'string' || !THREAD_ID_RE.test(raw.threadId))) {
        throw new CapabilityError(400, 'invalid_thread_id', 'threadId 格式非法', { index });
      }
      if (detailThreadId === null && typeof provenanceInput.threadId === 'string') {
        detailThreadId = provenanceInput.threadId;
      }
      if (detailThreadId === null && requestThreadId !== null) {
        detailThreadId = requestThreadId;
      }
      if (typeof provenanceInput.threadId === 'string'
        && detailThreadId !== null
        && provenanceInput.threadId !== detailThreadId) {
        throw validationError(index, 'provenance.threadId', 'provenance.threadId 与详情 threadId 不一致');
      }
      if (domain.startsWith('task:')) {
        const expected = domain.slice('task:'.length);
        if (detailThreadId !== null && detailThreadId !== expected) {
          if (actor.type === 'agent') {
            throw domainWriteForbidden('Agent 只能写入自己参与且 threadId 匹配的任务域', {
              domain,
              actor: actor.agentId,
              threadId: detailThreadId,
            });
          }
          throw validationError(index, 'threadId', 'task 域详情 threadId 必须与域一致', {
            domain,
            expected,
          });
        }
        detailThreadId = expected;
      }
      if (detailThreadId !== null) provenanceInput.threadId = detailThreadId;
      assertDomainWrite(actor, domain, provenanceInput, requestThreadId);
      const identity = identitySnapshot();
      const attestedDetail = requestAttestation?.attested === true && requestAttestation.route === '/detail';
      let provenance;
      if (attestedDetail) {
        const finalized = validateAndFinalizeAttestedDetailProvenance({
          item: raw,
          index,
          actor,
          identity,
          hostId,
          now: now(),
          threadId: detailThreadId,
          domain,
          recordIds: [...raw.recordIds],
          textContentHash: sha256Hex(Buffer.from(raw.text, 'utf8')),
        });
        provenance = finalized.provenance;
        requestWarnings = [...new Set([...requestWarnings, ...finalized.warnings])];
      } else {
        provenance = buildWriteProvenance({
          input: provenanceInput,
          actor,
          identity,
          hostId,
          now: now(),
          threadId: detailThreadId,
          confirmation: provenanceInput.confirmation ?? 'none',
        });
      }
      if (byteSize(provenance) > MAX_PROVENANCE_BYTES) {
        throw new CapabilityError(413, 'payload_too_large', `provenance 超过 ${MAX_PROVENANCE_BYTES} 字节`, { index });
      }
      const owner = deriveOwner(domain, { userId: identity.userId });
      if (hasValue(raw.ownerType) && raw.ownerType !== owner.ownerType) {
        throw ownerMismatchError(index, domain, owner, {
          ownerType: raw.ownerType,
          ownerId: raw.ownerId ?? null,
        });
      }
      if (hasValue(raw.ownerId) && raw.ownerId !== owner.ownerId) {
        throw ownerMismatchError(index, domain, owner, {
          ownerType: raw.ownerType ?? owner.ownerType,
          ownerId: raw.ownerId,
        });
      }
      return {
        domain,
        detailKind: raw.detailKind,
        text: raw.text,
        ...(hasValue(raw.mime) ? { mime: raw.mime } : {}),
        ...(hasValue(raw.role) ? { role: raw.role } : {}),
        ...(hasValue(raw.messageId) ? { messageId: raw.messageId } : {}),
        ...(hasValue(raw.chunkIndex) ? { chunkIndex: raw.chunkIndex } : {}),
        ...(hasValue(raw.turn) ? { turn: raw.turn } : {}),
        ...(detailThreadId !== null ? { threadId: detailThreadId } : {}),
        recordIds: [...raw.recordIds],
        contentHash,
        ...(hasValue(raw.redaction) ? { redaction: jsonClone(raw.redaction) } : {}),
        retentionClass,
        ...(hasValue(raw.expiresAt) ? { expiresAt: raw.expiresAt } : {}),
        ...(hasValue(raw.clientItemId) ? { clientItemId: raw.clientItemId } : {}),
        provenance,
        ...(Object.keys(safeMetadata).length > 0 ? { metadata: safeMetadata } : {}),
        ownerType: owner.ownerType,
        ownerId: owner.ownerId,
      };
    }

    async function handleDetailWrite(payload, actor, generation, ctx = null) {
      assertRequestGeneration(generation, 'detail.write');
      const items = payload.items;
      if (!Array.isArray(items) || items.length === 0) {
        throw new CapabilityError(400, 'invalid_request', 'items 必须是非空数组');
      }
      if (items.length > MAX_DETAIL_BATCH_ITEMS) {
        throw new CapabilityError(413, 'payload_too_large', `items 最多 ${MAX_DETAIL_BATCH_ITEMS} 条`, {
          maxBatchItems: MAX_DETAIL_BATCH_ITEMS,
        });
      }
      const requestThreadId = parseThreadId(payload.threadId);
      // 校验原子：所有 item 先通过域/owner/recordIds/retention 校验，再逐项落库。
      const validated = items.map((raw, index) => validateDetailItem(raw, index, requestThreadId, actor));
      const currentService = service();
      if (typeof currentService.writeDetails !== 'function') {
        throw new CapabilityError(503, 'capability_unavailable', '记忆服务不支持详情写入', undefined, true);
      }
      assertRequestGeneration(generation, 'detail.write.commit');
      let result;
      try {
        const attestedDetailRequest = requestAttestation?.attested === true && requestAttestation.route === '/detail';
        result = await currentService.writeDetails(validated, {
          userId: identitySnapshot().userId,
          detailLimits: detailLimitsForConfig(),
          ...(ctx?.permit ? { permit: ctx.permit } : {}),
          ...(attestedDetailRequest ? { trustedProvenanceAuthority: 'local-attested' } : {}),
          ...(ctx?.idempotency ? { marker: {
            v: 2, scopeHash: ctx.idempotency.scopeHash, requestHash: ctx.idempotency.requestHash,
            requestId: ctx.idempotency.key, kind: 'detail', at: now(),
          } } : {}),
        });
      } catch (error) {
        throw detailCoreError(error);
      }
      const first = result.results[0];
      if (items.length === 1 && result.failed === 1 && first?.code === 'detail_quota_exceeded') {
        throw new CapabilityError(413, 'detail_quota_exceeded', first.message ?? '详情配额超限', {
          ...(isObject(first.details) ? first.details : {}),
          result: first,
        });
      }
      const warnings = [];
      if (Array.isArray(result.evicted) && result.evicted.length > 0) {
        warnings.push({
          code: 'detail_quota_evicted',
          ids: [...result.evicted],
          message: '详情配额淘汰了最旧 tool_output/conversation；记录保留',
        });
      }
      const detailDomains = new Set(validated.map((item) => normalizeNamespace(item.domain)));
      return {
        data: {
          results: result.results,
          created: result.created,
          duplicates: result.duplicates,
          failed: result.failed,
          partial: result.partial,
          evicted: Array.isArray(result.evicted) ? [...result.evicted] : [],
          replayed: false,
        },
        warnings,
        degraded: false,
        ...(detailDomains.size === 1 ? { receiptNamespaceHash: namespaceHashOf([...detailDomains][0]) } : {}),
      };
    }

    async function handleDetailGet(payload, actor) {
      if (typeof payload.id !== 'string' || payload.id.length === 0 || payload.id.length > 128) {
        throw new CapabilityError(400, 'invalid_request', 'get 需要合法 id');
      }
      const includeText = payload.includeText !== false;
      const includeExpired = payload.includeExpired === true;
      const includeDeleted = payload.includeDeleted === true;
      assertDetailGovernance(actor, includeExpired, includeDeleted);
      const maxBytes = hasValue(payload.maxBytes)
        ? Math.min(Math.max(1, Math.trunc(optionalNumber(payload.maxBytes, 'maxBytes', 0) ?? MAX_DETAIL_GET_BYTES)), MAX_DETAIL_GET_BYTES)
        : MAX_DETAIL_GET_BYTES;
      const currentService = service();
      let detail;
      try {
        detail = await currentService.getDetail(payload.id, {
          includeText,
          maxBytes,
          includeExpired,
          includeDeleted,
          userId: identitySnapshot().userId,
        });
      } catch (error) {
        throw detailCoreError(error);
      }
      if (!detail) throw new CapabilityError(404, 'not_found', '详情不存在', { id: payload.id });
      const threadId = parseThreadId(payload.threadId);
      const readable = await detailDomainReadable(payload, actor, detail.domain, threadId);
      if (!readable) {
        throw new CapabilityError(403, 'domain_read_forbidden', '当前 actor 不能读取该域详情', {
          domain: detail.domain,
        });
      }
      if (detail.deletedAt !== null && !includeDeleted) {
        throw new CapabilityError(410, 'detail_deleted', '详情已删除', {
          id: detail.id,
          reason: detail.deletedReason,
          availability: detail.availability,
        });
      }
      if (detail.deletedAt === null && detail.availability[0] === 'expired' && !includeExpired) {
        throw new CapabilityError(410, 'detail_expired', '详情已过期', {
          id: detail.id,
          expiresAt: detail.expiresAt,
          availability: detail.availability,
        });
      }
      return {
        data: { detail },
        warnings: [],
        degraded: false,
      };
    }

    async function handleDetailList(payload, actor) {
      const includeExpired = payload.includeExpired === true;
      const includeDeleted = payload.includeDeleted === true;
      assertDetailGovernance(actor, includeExpired, includeDeleted);
      const threadId = parseThreadId(payload.threadId);
      const detailKinds = parseDetailKinds(payload.detailKinds);
      let recordIds;
      if (hasValue(payload.recordIds)) {
        if (!Array.isArray(payload.recordIds) || payload.recordIds.length === 0) {
          throw new CapabilityError(400, 'invalid_request', 'recordIds 必须是非空数组');
        }
        if (payload.recordIds.length > MAX_DETAIL_RECORD_IDS) {
          throw new CapabilityError(400, 'invalid_request', `recordIds 最多 ${MAX_DETAIL_RECORD_IDS} 项`);
        }
        recordIds = payload.recordIds.filter((id) => typeof id === 'string' && id.length > 0);
        if (recordIds.length !== payload.recordIds.length) {
          throw new CapabilityError(422, 'validation_failed', 'recordIds 含非法节点 id', { field: 'recordIds' });
        }
      }
      const currentService = service();
      const resolved = await resolveDomains({
        requested: payload.domains,
        endpoint: 'detail',
        actor,
        threadId,
        strictDomains: payload.strictDomains === true,
        app: app(),
        config: getConfig(),
        service: currentService,
      });
      const limit = hasValue(payload.limit)
        ? Math.min(Math.max(1, Math.trunc(optionalNumber(payload.limit, 'limit', 0) ?? 20)), MAX_DETAIL_LIST_LIMIT)
        : 20;
      const offset = clampOffset(payload.offset);
      if (resolved.domains.length === 0) {
        return {
          data: {
            details: [],
            total: 0,
            offset,
            limit,
            hasMore: false,
          },
          warnings: resolved.warnings,
          degraded: false,
        };
      }
      let result;
      try {
        result = await currentService.listDetails({
          domains: resolved.domains,
          ...(threadId !== null ? { threadId } : {}),
          ...(recordIds !== undefined ? { recordIds } : {}),
          ...(detailKinds !== undefined ? { detailKinds } : {}),
          limit,
          offset,
          includeExpired,
          includeDeleted,
          userId: identitySnapshot().userId,
        });
      } catch (error) {
        throw detailCoreError(error);
      }
      return { data: result, warnings: resolved.warnings, degraded: false };
    }

    async function handleDetailDelete(payload, actor, generation, ctx = null) {
      assertRequestGeneration(generation, 'detail.delete');
      const ids = parseIdList(payload);
      const reason = payload.reason === undefined ? 'user_requested' : payload.reason;
      if (!isDetailDeleteReason(reason)) {
        throw new CapabilityError(422, 'validation_failed', 'reason 非法', { field: 'reason', reason });
      }
      const currentService = service();
      const authorizedDetailNodes = new Map();
      for (const id of ids) {
        const node = await app().graph.getNode(id);
        if (node && node.type === 'detail_record' && !node.deletedAt && isObject(node.metadata) && node.metadata.internal === true && isObject(node.metadata.internalObject) && node.metadata.internalObject.kind === 'detail_record' && canGovernNode(actor, node)) authorizedDetailNodes.set(id, node);
      }
      const firstAuthorizedDetail = authorizedDetailNodes.values().next().value;
      const detailDeletionDomain = typeof payload.domain === 'string' && payload.domain.length > 0 ? normalizeNamespace(payload.domain) : (firstAuthorizedDetail?.namespace ? normalizeNamespace(firstAuthorizedDetail.namespace) : (actor.type === 'agent' ? `agent:${actor.agentId}` : 'default'));
      const detailRequestId = ctx?.idempotency?.key ?? payload.requestId ?? null;
      const detailDeletionPlan = receiptRuntime.getDeletionLedger?.() && authorizedDetailNodes.size > 0 ? receiptRuntime.buildDeletionPlan({ payload, actor, nodes: authorizedDetailNodes, detailIds: [...authorizedDetailNodes.keys()], domain: detailDeletionDomain, requestId: detailRequestId }) : null;
      const detailDeletionIntent = detailDeletionPlan ? await receiptRuntime.beginDeletionIntent(detailDeletionPlan) : null;
      const detailDeletedBy = actor.type === 'agent' ? actor.agentId : actor.type;
      let result;
      try {
        result = await currentService.deleteDetails(ids, {
          reason,
          actorType: actor.type,
          ...(actor.type === 'agent' ? { agentId: actor.agentId } : {}),
          userId: identitySnapshot().userId,
          ...(ctx?.permit ? { permit: ctx.permit } : {}),
          ...(ctx?.idempotency ? { marker: {
            v: 2, scopeHash: ctx.idempotency.scopeHash, requestHash: ctx.idempotency.requestHash,
            kind: 'detail', at: now(),
          } } : {}),
          ...(detailDeletionIntent ? { skipDeletionLedger: true } : {}),
        });
      } catch (error) {
        if (detailDeletionIntent) await receiptRuntime.settleDetailDeletionAfterError({ plan: detailDeletionPlan, intent: detailDeletionIntent, error, payload, actor, domain: detailDeletionDomain, requestId: detailRequestId, nodes: authorizedDetailNodes, deletedBy: detailDeletedBy });
        throw detailCoreError(error);
      }
      if (detailDeletionIntent) await receiptRuntime.completeDetailDeletion({ plan: detailDeletionPlan, intent: detailDeletionIntent, deletedIds: result.deleted, payload, actor, domain: detailDeletionDomain, requestId: detailRequestId, nodes: authorizedDetailNodes, deletedBy: detailDeletedBy, deletedAt: now() });
      return {
        data: {
          deleted: result.deleted,
          notFound: result.notFound,
          forbidden: result.forbidden,
          partial: result.partial,
          replayed: false,
        },
        warnings: [],
        degraded: false,
      };
    }

    async function detailDomainReadable(payload, actor, domain, threadId) {
      if (actor.type === 'user' || actor.type === 'system') return true;
      if (hasValue(payload.domains)) {
        const resolved = await resolveDomains({
          requested: payload.domains,
          endpoint: 'detail',
          actor,
          threadId,
          strictDomains: payload.strictDomains === true,
          app: app(),
          config: getConfig(),
          service: service(),
        });
        return resolved.domains.includes(domain);
      }
      // task 域是协作域：sidecar 已用 recall trace 证明 fragment 来源；
      // 这里按 id 读取不开放 list 枚举，但允许参与者域。
      if (domain.startsWith('task:')) return true;
      const defaults = defaultDomainsFor('detail', actor, threadId);
      return defaults.includes(domain);
    }

    async function handleDetail(payload, actor, generation, ctx = null) {
      const op = payload.op;
      if (!['write', 'get', 'list', 'delete'].includes(op)) {
        throw new CapabilityError(400, 'invalid_request', 'detail op 必须是 write/get/list/delete');
      }
      if (payload.sync !== undefined || payload['self.sync'] !== undefined || payload['checkpoint.sync'] !== undefined) {
        throw new CapabilityError(400, 'legacy_sync_unsupported', '不再支持 sync/self.sync/checkpoint.sync 字段');
      }
      if (op === 'write') return handleDetailWrite(payload, actor, generation, ctx);
      if (op === 'get') return handleDetailGet(payload, actor);
      if (op === 'list') return handleDetailList(payload, actor);
      return handleDetailDelete(payload, actor, generation, ctx);
    }

    // ---------- /sync ----------

    async function syncStatusData() {
      const currentService = service();
      const syncStatus = await syncStatusFor(currentService);
      const running = syncStatus.running === true;
      return {
        running,
        pendingEvents: typeof syncStatus.pendingEventCount === 'number' ? syncStatus.pendingEventCount : 0,
        peers: [],
        subscriptions: subscriptionView(getConfig()),
        lastSyncAt: typeof syncStatus.lastSyncAt === 'number' ? syncStatus.lastSyncAt : null,
        isSyncing: syncStatus.isSyncing === true,
        degraded: !running,
        warnings: running
          ? []
          : [{ code: 'sync_unavailable', message: '同步网络未启用；本地图仍可读写' }],
      };
    }

    async function handleSyncPost(payload) {
      if (payload.action !== 'now') {
        throw new CapabilityError(400, 'invalid_request', 'action 必须是 now');
      }
      let waitMs = MAX_SYNC_WAIT_MS;
      if (payload.waitMs !== undefined && payload.waitMs !== null) {
        if (typeof payload.waitMs !== 'number' || !Number.isFinite(payload.waitMs) || payload.waitMs < 0) {
          throw new CapabilityError(400, 'invalid_request', 'waitMs 必须是非负数字');
        }
        waitMs = Math.min(payload.waitMs, MAX_SYNC_WAIT_MS);
      }
      const currentService = service();
      if (typeof currentService.sync !== 'function') {
        throw new CapabilityError(503, 'sync_unavailable', '当前 MemoryService 不提供同步触发', undefined, true);
      }
      const syncStatus = await syncStatusFor(currentService);
      if (syncStatus.running !== true) {
        throw new CapabilityError(503, 'sync_unavailable', '同步网络未启用', { reason: 'network_not_running' }, true);
      }
      if (payload.peerId !== undefined && (typeof payload.peerId !== 'string' || payload.peerId.length === 0)) {
        throw new CapabilityError(400, 'invalid_request', 'peerId 必须是非空字符串');
      }
      if (payload.address !== undefined && typeof payload.address !== 'string') {
        throw new CapabilityError(400, 'invalid_request', 'address 必须是字符串');
      }
      if (typeof payload.peerId !== 'string' || payload.peerId.length === 0) {
        throw new CapabilityError(503, 'sync_unavailable', '需要显式 peerId 才能触发单次同步', {
          reason: 'peer_required',
        }, true);
      }
      const address = typeof payload.address === 'string' && payload.address.length > 0
        ? payload.address
        : undefined;
      let result;
      try {
        result = await timeoutAfter(
          currentService.sync(payload.peerId, address),
          Math.max(1, waitMs),
          '同步等待超时',
        );
      } catch (error) {
        if (error instanceof CapabilityError) throw error;
        throw new CapabilityError(503, 'sync_unavailable', '同步不可用', { reason: 'sync_failed' }, true);
      }
      return {
        data: {
          synced: true,
          peerId: typeof result?.peerDeviceId === 'string' ? result.peerDeviceId : payload.peerId,
          applied: typeof result?.receivedEvents === 'number' ? result.receivedEvents : 0,
          pushed: typeof result?.sentEvents === 'number' ? result.sentEvents : 0,
          duplicates: typeof result?.duplicates === 'number' ? result.duplicates : 0,
          conflicts: Array.isArray(result?.conflicts) ? result.conflicts.length : 0,
          tookMs: typeof result?.durationMs === 'number' ? result.durationMs : 0,
          replayed: false,
        },
        warnings: [],
        degraded: false,
      };
    }

    activeRequests += 1;
    try {
      if (disposed) throw new CapabilityError(503, 'capability_unavailable', '能力接口已关闭', undefined, true);
      if (draining && !revoked) {
        throw new CapabilityError(409, 'mode_mismatch', '能力接口正在关闭，拒绝新的请求', undefined, false);
      }
      const requestGeneration = tokenGeneration;

      // 1) 挂载开关：轻量模式不创建目录/token/进程，直接 404。
      if (!isMemoryRuntimeEnabled(getConfig())) {
        await revoke().catch(() => undefined);
        throw new CapabilityError(404, 'capability_disabled', '记忆运行时能力接口未启用');
      }

      // 2) loopback + Host/Origin；无 CORS、无 cookie。
      if (!isLoopbackRemoteAddress(req?.socket?.remoteAddress)) {
        throw new CapabilityError(403, 'loopback_required', '仅允许本机回环调用');
      }
      const localPort = req?.socket?.localPort;
      if (!hostHeaderAllowed(req?.headers?.host, localPort)) {
        throw new CapabilityError(403, 'loopback_required', 'Host 头必须是本机回环地址');
      }
      if (!originAllowed(req?.headers?.origin, localPort)) {
        throw new CapabilityError(403, 'loopback_required', 'Origin 必须是本机回环地址');
      }

      // 3) 可选版本协商（major 不匹配拒绝）。
      const requestedVersion = req?.headers?.['x-mebular-capability-version'];
      if (hasValue(requestedVersion) && String(requestedVersion).trim() !== String(CAPABILITY_API_VERSION)) {
        throw new CapabilityError(409, 'capability_version_unsupported', '不支持的 capability major 版本');
      }

      // 4) Bearer capability token。
      if (revoked) {
        res.setHeader('www-authenticate', 'Bearer');
        throw new CapabilityError(401, 'capability_token_invalid', 'capability token 已撤销');
      }
      if (tokenError) throw new CapabilityError(503, 'capability_unavailable', '能力令牌不可用', undefined, true);
      const record = await ensureToken().catch((error) => {
        if (error instanceof CapabilityError) throw error;
        throw new CapabilityError(503, 'capability_unavailable', '能力令牌不可用', undefined, true);
      });
      const authorization = req?.headers?.authorization;
      const presented = typeof authorization === 'string' && authorization.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length).trim()
        : '';
      if (presented === '' || !verifyCapabilityToken(presented, record, { now: now() })) {
        res.setHeader('www-authenticate', 'Bearer');
        throw new CapabilityError(401, 'capability_token_invalid', '缺少或无效的 capability token');
      }

      if (receiptRuntime.getDeletionLedger?.()) await receiptRuntime.recoverDeletions().catch(() => undefined);
      // 5) body 上限（contract §9.1）。
      if (body && body.length > MAX_BODY_BYTES) {
        throw new CapabilityError(413, 'payload_too_large', `请求体超过 ${MAX_BODY_BYTES} 字节`);
      }

      const relative = path.slice(CAPABILITY_API_PREFIX.length) || '/';
      const route = relative === '/' ? '' : relative.replace(/^\/+/, '');
      const isGet = req?.method === 'GET' || req?.method === 'HEAD';
      const isPost = req?.method === 'POST';
      if (route !== 'write' && route !== 'detail') rejectUnsupportedAttestationHeaders(req, url?.pathname ?? null);

      // 6) 写端点：/sync（GET/POST）与 write/update/delete/archive/internal-object。
      if (route === 'sync') {
        if (isGet) {
          const data = await syncStatusData();
          return sendOk(data, data.warnings, 200, data.degraded);
        }
        if (!isPost) throw new CapabilityError(405, 'method_not_allowed', 'sync 仅接受 GET/POST');
        const payload = requireObjectBody();
        assertRequestGeneration(requestGeneration, 'sync');
        const result = await withIdempotency('sync', payload, record.tokenId, (ctx) => handleSyncPost(payload, ctx));
        return sendOk(result.data, result.warnings, 200, result.degraded);
      }

      if (route === 'facts/resolve') {
        if (!isPost) throw new CapabilityError(405, 'method_not_allowed', 'facts/resolve 仅接受 POST');
        const result = await factRuntime.handleResolve(requireObjectBody());
        return sendOk(result.data, result.warnings, 200, result.degraded);
      }

      if (route === 'detail') {
        if (!isPost) throw new CapabilityError(405, 'method_not_allowed', 'detail 仅接受 POST');
        const payload = requireObjectBody();
        const actor = parseActor(payload.actor);
        const op = payload.op;
        let attestOptions = {};
        if (op === 'write') {
          requestAttestation = prepareRequestAttestation('/detail', payload, actor, body);
          if (requestAttestation) attestOptions = { scopeHash: requestAttestation.scopeHash, actor: requestAttestation.serverDerivedActor };
        } else {
          rejectUnsupportedAttestationRoute();
          const privileged = detectB1PrivilegedFields('/detail', payload);
          if (privileged.found) throw new ProvenanceAuthorityError(422, 'provenance_authority_required', 'B1 provenance 字段需要受信 sidecar attestation', { fields: privileged.fields });
        }
        const execute = (ctx) => handleDetail(payload, actor, requestGeneration, ctx);
        if (op === 'write' || op === 'delete') assertRequestGeneration(requestGeneration, `detail.${String(op)}`);
        const result = (op === 'write' || op === 'delete')
          ? await withIdempotency(`detail:${op}`, payload, record.tokenId, execute, attestOptions)
          : await execute();
        const outWarnings = [...new Set([...requestWarnings, ...result.warnings])];
        return sendOk(result.data, outWarnings, 200, result.degraded);
      }

      if (WRITE_ENDPOINTS.has(route)) {
        if (!isPost) throw new CapabilityError(405, 'method_not_allowed', `${route} 仅接受 POST`);
        const payload = requireObjectBody();
        const actor = parseActor(payload.actor);
        let attestOptions = {};
        if (route === 'write') {
          requestAttestation = prepareRequestAttestation('/write', payload, actor, body);
          if (requestAttestation) {
            if (Array.isArray(payload.items) && payload.items.length > B1_MAX_CANDIDATES_PER_BATCH) {
              throw new ProvenanceAuthorityError(422, 'validation_failed', `B1 attested /write 每批最多 ${B1_MAX_CANDIDATES_PER_BATCH} 条`);
            }
            attestOptions = { scopeHash: requestAttestation.scopeHash, actor: requestAttestation.serverDerivedActor };
          }
        } else {
          rejectUnsupportedAttestationRoute();
        }
        let execute;
        if (route === 'write') execute = (ctx) => handleWrite(payload, actor, requestGeneration, ctx);
        else if (route === 'update') execute = (ctx) => handleUpdate(payload, actor, requestGeneration, ctx);
        else if (route === 'retire') execute = (ctx) => handleRetire(payload, actor, requestGeneration, ctx);
        else if (route === 'delete') execute = (ctx) => handleDelete(payload, actor, requestGeneration, ctx);
        else if (route === 'archive') execute = (ctx) => handleArchive(payload, actor, requestGeneration, ctx);
        else if (route === 'internal-object') execute = (ctx) => handleInternalObject(payload, actor, requestGeneration, ctx);
        else throw new CapabilityError(404, 'not_found', '未知能力端点', { path: relative });
        assertRequestGeneration(requestGeneration, route);
        const result = await withIdempotency(route, payload, record.tokenId, execute, attestOptions);
        const outWarnings = [...new Set([...requestWarnings, ...result.warnings])];
        return sendOk(result.data, outWarnings, 200, result.degraded);
      }

      if (await receiptRuntime.handleRoute({ route, isPost, record, requireObjectBody, sendOk })) return;

      if (route === 'version') {
        if (!isGet) throw new CapabilityError(405, 'method_not_allowed', 'version 仅接受 GET');
        return sendOk(versionPayload());
      }

      if (route === 'status') {
        if (!isGet) throw new CapabilityError(405, 'method_not_allowed', 'status 仅接受 GET');
        const actor = parseActor(actorFromQuery(url));
        const includeCounts = url?.searchParams?.get('includeCounts') !== 'false';
        const currentService = getService?.() ?? null;
        const stats = await statsFor(currentService);
        const syncStatus = await syncStatusFor(currentService);
        const identity = identitySnapshot();
        const factStatus = await factRuntime.status();
        const idempotencyStatus = await idempotencyStatusData();
        const statusStoreMode = idempotencyStatus.store?.mode ?? currentStoreMode();
        if (statusStoreMode === 'graph-only') res.setHeader('x-mebular-idempotency', 'l1-only');
        else if (statusStoreMode === 'l1-only') res.setHeader('x-mebular-idempotency', 'unavailable');
        const data = {
          initialized: Boolean(currentService)
            && (typeof app()?.isInitialized === 'function' ? app().isInitialized() : Boolean(app())),
          identity: {
            ...identity,
            deviceId: identity.deviceId ?? app()?.deviceId ?? null,
            userId: identity.userId ?? 'user',
          },
          counts: includeCounts ? stats.counts : null,
          detailQuota: detailLimitsForConfig(),
          detailRetentionDays: { ...DETAIL_RETENTION_DAYS, pinned: 0 },
          idempotency: idempotencyStatus,
          factIndex: factStatus.factIndex,
          cardinality: factStatus.cardinality,
          domains: includeCounts
            ? stats.domains.map((entry) => ({
              domain: entry.domain,
              ownerType: deriveOwner(entry.domain, { userId: identity.userId }).ownerType,
              count: entry.count,
            }))
            : [],
          sync: {
            running: syncStatus.running === true,
            pendingEvents: typeof syncStatus.pendingEventCount === 'number' ? syncStatus.pendingEventCount : 0,
            subscriptions: subscriptionView(getConfig()),
            lastSyncAt: typeof syncStatus.lastSyncAt === 'number' ? syncStatus.lastSyncAt : null,
          },
          limits: {
            maxBodyBytes: CAPABILITY_LIMITS.maxBodyBytes,
            maxBatchItems: CAPABILITY_LIMITS.maxBatchItems,
            maxLimit: CAPABILITY_LIMITS.maxLimit,
            maxDetailTextBytes: CAPABILITY_LIMITS.maxDetailTextBytes,
            maxDetailBatchItems: CAPABILITY_LIMITS.maxDetailBatchItems,
            maxDetailGetBytes: CAPABILITY_LIMITS.maxDetailGetBytes,
            maxDetailListLimit: CAPABILITY_LIMITS.maxDetailListLimit,
          },
          actor: { type: actor.type, ...(actor.agentId ? { agentId: actor.agentId } : {}) },
          storage: await storageMetaStatusData(),
        };
        return sendOk(data);
      }

      if (route === 'namespaces') {
        if (!isGet) throw new CapabilityError(405, 'method_not_allowed', 'namespaces 仅接受 GET');
        const actor = parseActor(actorFromQuery(url));
        const includeCounts = url?.searchParams?.get('includeCounts') !== 'false';
        const currentService = getService?.() ?? null;
        const stats = await statsFor(currentService);
        const identity = identitySnapshot();
        const subscriptions = subscriptionView(getConfig());
        const domains = stats.domains.map((entry) => {
          const owner = deriveOwner(entry.domain, { userId: identity.userId });
          return {
            domain: entry.domain,
            ownerType: owner.ownerType,
            ownerId: owner.ownerId,
            namespace: entry.domain,
            ...(includeCounts
              ? {
                count: entry.count,
                memoryRecords: entry.memoryRecords,
                internalObjects: entry.internalObjects,
                detailBytes: entry.detailBytes ?? 0,
              }
              : {}),
            subscribed: subscriptions.mode === 'all' || subscriptions.namespaces.includes(entry.domain),
            lastUpdatedAt: entry.lastUpdatedAt,
          };
        });
        const legacyNamespaces = domains
          .map((entry) => entry.domain)
          .filter((domain) => !RESERVED_DOMAINS.has(domain)
            && !domain.startsWith('agent:')
            && !domain.startsWith('task:'));
        return sendOk({
          subscriptions,
          domains,
          legacyNamespaces,
          policyDomain: '__policy__',
          actor: { type: actor.type, ...(actor.agentId ? { agentId: actor.agentId } : {}) },
        });
      }

      if (route === 'query') {
        if (!isPost) throw new CapabilityError(405, 'method_not_allowed', 'query 仅接受 POST');
        const payload = requireObjectBody();
        const actor = parseActor(payload.actor);
        const threadId = parseThreadId(payload.threadId);
        if (hasValue(payload.query) && typeof payload.query !== 'string') {
          throw new CapabilityError(400, 'invalid_request', 'query 必须是字符串');
        }
        if (typeof payload.query === 'string' && Buffer.byteLength(payload.query, 'utf-8') > MAX_QUERY_BYTES) {
          throw new CapabilityError(413, 'payload_too_large', 'query 文本超过 8 KiB');
        }
        const currentService = service();
        const resolved = await resolveDomains({
          requested: payload.domains,
          endpoint: 'query',
          actor,
          threadId,
          strictDomains: payload.strictDomains === true,
          app: app(),
          config: getConfig(),
          service: currentService,
        });
        const limit = clampLimit(payload.limit);
        const offset = clampOffset(payload.offset);
        const asOf = parseAsOf(payload.asOf);
        const types = parseTypes(payload.types ?? undefined);
        if (resolved.domains.length === 0) {
          return sendOk({
            records: [],
            total: 0,
            offset,
            limit,
            hasMore: false,
            tookMs: 0,
            usedDomains: [],
          }, resolved.warnings);
        }
        const filters = parseFilters(payload.filters);
        const result = await currentService.query({
          ...(typeof payload.query === 'string' && payload.query.length > 0 ? { query: payload.query } : {}),
          types,
          limit,
          offset,
          ...(payload.includeHistory !== undefined ? { includeHistory: payload.includeHistory === true } : {}),
          ...(payload.includeArchived !== undefined ? { includeArchived: payload.includeArchived === true } : {}),
          ...(asOf !== undefined ? { asOf } : {}),
          filters: { ...(filters ?? {}), namespace: resolved.domains },
        });
        const cache = new Map();
        const loaded = await Promise.all((result?.memories ?? []).map(async (memory) => ({
          memory,
          node: await loadNode(app(), memory.id, cache),
        })));
        // 选择/过滤/分页已全部由 MemoryService 完成；这里只做 owner/provenance 投影。
        const detailAvailability = await detailAvailabilityFor(
          currentService,
          loaded.map(({ memory, node }) => memory?.id ?? node?.id),
        );
        const records = loaded.map(({ memory, node }) => recordView(memory, node, {
          userId: identitySnapshot().userId,
          withScore: true,
          detailAvailability,
        }));
        const total = typeof result?.totalMatches === 'number' ? result.totalMatches : records.length;
        const truncated = result?.truncated === true;
        return sendOk({
          records,
          total,
          offset,
          limit,
          // hasMore 只表示“当前分页是否还有下一页”；truncated 单独表达
          // “结果是否被图扩展预算截断”，避免空页也永远 hasMore=true。
          hasMore: offset + records.length < total,
          ...(truncated ? { truncated: true } : {}),
          tookMs: typeof result?.queryTimeMs === 'number' ? result.queryTimeMs : 0,
          usedDomains: resolved.domains,
          ...factRuntime.responseExtras(result),
        }, factRuntime.withWarnings(resolved.warnings, result));
      }

      if (route === 'search') {
        if (!isPost) throw new CapabilityError(405, 'method_not_allowed', 'search 仅接受 POST');
        const payload = requireObjectBody();
        const actor = parseActor(payload.actor);
        const threadId = parseThreadId(payload.threadId);
        if (typeof payload.query !== 'string' || payload.query.trim() === '') {
          throw new CapabilityError(400, 'invalid_request', 'search 需要非空 query');
        }
        if (Buffer.byteLength(payload.query, 'utf-8') > MAX_QUERY_BYTES) {
          throw new CapabilityError(413, 'payload_too_large', 'query 文本超过 8 KiB');
        }
        const currentService = service();
        const resolved = await resolveDomains({
          requested: payload.domains,
          endpoint: 'search',
          actor,
          threadId,
          strictDomains: payload.strictDomains === true,
          app: app(),
          config: getConfig(),
          service: currentService,
        });
        const limit = clampLimit(payload.limit);
        const asOf = parseAsOf(payload.asOf);
        const types = parseTypes(payload.types ?? undefined);
        if (resolved.domains.length === 0) {
          return sendOk({ records: [], relations: [], total: 0, tookMs: 0 }, resolved.warnings);
        }
        const filters = parseFilters(payload.filters);
        const result = await currentService.search({
          query: payload.query,
          types,
          limit,
          ...(payload.includeHistory !== undefined ? { includeHistory: payload.includeHistory === true } : {}),
          ...(payload.includeRelations !== undefined ? { includeRelations: payload.includeRelations === true } : {}),
          ...(payload.includeArchived !== undefined ? { includeArchived: payload.includeArchived === true } : {}),
          ...(asOf !== undefined ? { asOf } : {}),
          filters: { ...(filters ?? {}), namespace: resolved.domains },
        });
        const cache = new Map();
        const loaded = await Promise.all((result?.memories ?? []).map(async (memory) => ({
          memory,
          node: await loadNode(app(), memory.id, cache),
        })));
        // 选择/过滤/域关系过滤/分页已全部由 MemoryService 完成。
        const detailAvailability = await detailAvailabilityFor(
          currentService,
          loaded.map(({ memory, node }) => memory?.id ?? node?.id),
        );
        const records = loaded.map(({ memory, node }) => recordView(memory, node, {
          userId: identitySnapshot().userId,
          withScore: true,
          detailAvailability,
        }));
        const relations = payload.includeRelations === true
          ? (Array.isArray(result?.relations) ? result.relations : []).map((relation) => ({
            sourceId: relation.sourceId,
            targetId: relation.targetId,
            edgeType: relation.edgeType,
            ...(typeof relation.reason === 'string' ? { reason: relation.reason } : {}),
          }))
          : [];
        return sendOk({
          records,
          relations,
          total: records.length,
          ...(result?.truncated === true ? { truncated: true } : {}),
          tookMs: typeof result?.queryTimeMs === 'number' ? result.queryTimeMs : 0,
          usedDomains: resolved.domains,
          ...factRuntime.responseExtras(result),
        }, factRuntime.withWarnings(resolved.warnings, result));
      }

      if (route === 'history') {
        if (!isPost) throw new CapabilityError(405, 'method_not_allowed', 'history 仅接受 POST');
        const payload = requireObjectBody();
        const actor = parseActor(payload.actor);
        const threadId = parseThreadId(payload.threadId);
        const currentService = service();
        const resolved = await resolveDomains({
          requested: payload.domains,
          endpoint: 'history',
          actor,
          threadId,
          strictDomains: payload.strictDomains === true,
          app: app(),
          config: getConfig(),
          service: currentService,
        });
        const limit = clampLimit(payload.limit);
        const offset = clampOffset(payload.offset);
        if (resolved.domains.length === 0) {
          return sendOk({ episodes: [], total: 0, offset, limit, hasMore: false }, resolved.warnings);
        }
        const result = await currentService.history({
          ...(Array.isArray(payload.sessionIds) ? { sessionIds: payload.sessionIds.filter((id) => typeof id === 'string') } : {}),
          ...(typeof payload.startTime === 'number' ? { startTime: payload.startTime } : {}),
          ...(typeof payload.endTime === 'number' ? { endTime: payload.endTime } : {}),
          ...(typeof payload.topic === 'string' && payload.topic.length > 0 ? { topic: payload.topic } : {}),
          ...(payload.includeArchived !== undefined ? { includeArchived: payload.includeArchived === true } : {}),
          domains: resolved.domains,
          limit,
          offset,
        });
        // 域过滤、会话/时间/主题过滤、排序与分页均由 MemoryService.history 统一执行。
        const detailAvailability = await detailAvailabilityFor(
          currentService,
          (result?.episodes ?? []).map((node) => node?.id),
        );
        const episodes = (result?.episodes ?? [])
          .map((node) => nodeView(node, { userId: identitySnapshot().userId, detailAvailability }));
        const total = typeof result?.totalCount === 'number' ? result.totalCount : episodes.length;
        return sendOk({
          episodes,
          total,
          offset,
          limit,
          hasMore: offset + episodes.length < total,
        }, resolved.warnings);
      }

      if (route === 'skills') {
        if (!isPost) throw new CapabilityError(405, 'method_not_allowed', 'skills 仅接受 POST');
        const payload = requireObjectBody();
        const actor = parseActor(payload.actor);
        const currentService = service();
        const resolved = await resolveDomains({
          requested: payload.domains,
          endpoint: 'skills',
          actor,
          threadId: null,
          strictDomains: payload.strictDomains === true,
          app: app(),
          config: getConfig(),
          service: currentService,
        });
        const limit = clampLimit(payload.limit, MAX_LIMIT);
        if (resolved.domains.length === 0) {
          return sendOk({ skills: [], total: 0 }, resolved.warnings);
        }
        const skillFilter = {
          ...(typeof payload.category === 'string' && payload.category.length > 0 ? { category: payload.category } : {}),
          ...(typeof payload.search === 'string' && payload.search.length > 0 ? { search: payload.search } : {}),
          ...(Array.isArray(payload.tags) ? { tags: payload.tags.filter((tag) => typeof tag === 'string') } : {}),
          ...(payload.includeArchived !== undefined ? { includeArchived: payload.includeArchived === true } : {}),
          domains: resolved.domains,
          limit,
        };
        let page;
        if (typeof currentService.skillPage === 'function') {
          page = await currentService.skillPage(skillFilter);
        } else {
          // 兼容旧运行时：仍由 MemoryService 选技能；适配器只做分页兜底。
          const all = await currentService.skills(skillFilter);
          page = { skills: all.slice(0, limit), total: all.length };
        }
        const cache = new Map();
        const loadedSkills = [];
        for (const skill of Array.isArray(page?.skills) ? page.skills : []) {
          const node = await loadNode(app(), skill?.id, cache);
          if (!node) continue;
          loadedSkills.push({ skill, node });
        }
        const detailAvailability = await detailAvailabilityFor(
          currentService,
          loadedSkills.map(({ node }) => node?.id),
        );
        const skills = [];
        for (const { skill, node } of loadedSkills) {
          const domain = domainOfNamespace(node?.namespace);
          const owner = deriveOwner(domain, { userId: identitySnapshot().userId });
          const metadata = isObject(node?.metadata) ? node.metadata : {};
          skills.push({
            ...skill,
            kind: 'skill',
            domain,
            namespace: domain,
            ownerType: owner.ownerType,
            ownerId: owner.ownerId,
            provenance: buildProvenance(metadata, domain, owner, node),
            legacy: !isObject(metadata.provenance),
            lifecycleState: lifecycleStateOf(metadata),
            ...(typeof metadata.retiredAt === 'number' ? { retiredAt: metadata.retiredAt } : {}),
            detailAvailable: detailAvailability !== null
              ? detailAvailability.get(node?.id) === true
              : metadata.detailAvailable !== false,
          });
        }
        return sendOk({
          skills,
          total: typeof page?.total === 'number' ? page.total : skills.length,
          usedDomains: resolved.domains,
        }, resolved.warnings);
      }

      if (route === 'profile') {
        if (!isPost) throw new CapabilityError(405, 'method_not_allowed', 'profile 仅接受 POST');
        const payload = requireObjectBody();
        const actor = parseActor(payload.actor);
        const currentService = service();
        const known = await knownDomainsFor(app(), getConfig(), actor, null, currentService);
        let allowedDomains;
        let profileWarnings = [];
        if (hasValue(payload.domains) && !Array.isArray(payload.domains)) {
          throw new CapabilityError(400, 'invalid_request', 'domains 必须是字符串数组');
        }
        if (Array.isArray(payload.domains) && payload.domains.length > 0) {
          const resolved = await resolveDomains({
            requested: payload.domains,
            endpoint: 'profile',
            actor,
            threadId: null,
            strictDomains: payload.strictDomains === true,
            app: app(),
            config: getConfig(),
            service: currentService,
          });
          allowedDomains = new Set(resolved.domains.filter((domain) => !domain.startsWith('agent:')
            && !domain.startsWith('task:')
            && domain !== 'system'));
          profileWarnings = resolved.warnings;
          if (allowedDomains.size === 0) {
            return sendOk({
              userId: identitySnapshot().userId,
              preferences: [],
              properties: {},
              legacyCount: 0,
              updatedAt: now(),
            }, resolved.warnings);
          }
        } else {
          allowedDomains = new Set([...known]
            .filter((domain) => !domain.startsWith('agent:')
              && !domain.startsWith('task:')
              && domain !== 'system'));
        }
        // 域过滤由 MemoryService.profile({domains}) 执行；这里只做 owner/provenance/legacy 投影。
        const profile = await currentService.profile({
          ...(payload.includeArchived !== undefined ? { includeArchived: payload.includeArchived === true } : {}),
          domains: [...allowedDomains],
        });
        const cache = new Map();
        const preferences = [];
        let legacyCount = 0;
        for (const preference of Array.isArray(profile?.preferences) ? profile.preferences : []) {
          const node = await loadNode(app(), preference?.id, cache);
          if (!node) continue;
          const domain = domainOfNamespace(node?.namespace);
          const metadata = isObject(node?.metadata) ? node.metadata : {};
          const legacy = !isObject(metadata.provenance);
          if (legacy) legacyCount += 1;
          preferences.push({
            ...preference,
            domain,
            namespace: domain,
            legacy,
            ownerType: deriveOwner(domain, { userId: identitySnapshot().userId }).ownerType,
            ownerId: deriveOwner(domain, { userId: identitySnapshot().userId }).ownerId,
            provenance: buildProvenance(metadata, domain, deriveOwner(domain, { userId: identitySnapshot().userId }), node),
          });
        }
        return sendOk({
          userId: profile?.userId ?? identitySnapshot().userId,
          preferences,
          properties: profile?.properties ?? {},
          legacyCount,
          updatedAt: typeof profile?.updatedAt === 'number' ? profile.updatedAt : now(),
          ...factRuntime.responseExtras(profile),
        }, factRuntime.withWarnings(profileWarnings, profile));
      }

      if (route === 'graph') {
        if (!isPost) throw new CapabilityError(405, 'method_not_allowed', 'graph 仅接受 POST');
        const payload = requireObjectBody();
        const actor = parseActor(payload.actor);
        const threadId = parseThreadId(payload.threadId);
        if (typeof payload.startId !== 'string' || payload.startId.length === 0) {
          throw new CapabilityError(400, 'invalid_request', 'graph 需要 startId');
        }
        const startCache = new Map();
        const startNode = await loadNode(app(), payload.startId, startCache);
        if (!startNode || startNode.deletedAt) throw new CapabilityError(404, 'not_found', '起点不存在');
        if (isInternalNode(startNode)) throw new CapabilityError(404, 'internal_object', '内部对象不可通过记忆图访问');
        if (isArchivedNode(startNode) && payload.includeArchived !== true) {
          throw new CapabilityError(404, 'not_found', '起点不存在');
        }
        if (isLifecycleInactiveNode(startNode) && payload.includeHistory !== true) {
          throw new CapabilityError(404, 'not_found', '起点不存在');
        }
        const startDomain = domainOfNamespace(startNode.namespace);
        if (startDomain.startsWith('__')) {
          // `__policy__` / 其他 `__*` 不是记忆域；capability 永不读写。
          throw new CapabilityError(404, 'internal_object', '内部对象不可通过记忆图访问');
        }

        const currentService = service();
        let resolved;
        if (Array.isArray(payload.domains) && payload.domains.length > 0) {
          resolved = await resolveDomains({
            requested: payload.domains,
            endpoint: 'graph',
            actor,
            threadId,
            strictDomains: payload.strictDomains === true,
            app: app(),
            config: getConfig(),
            service: currentService,
          });
        } else {
          if (hasValue(payload.domains) && !Array.isArray(payload.domains)) {
            throw new CapabilityError(400, 'invalid_request', 'domains 必须是字符串数组');
          }
          resolved = await resolveDomains({
            requested: undefined,
            endpoint: 'graph',
            actor,
            threadId,
            strictDomains: payload.strictDomains === true,
            app: app(),
            config: getConfig(),
            service: currentService,
          });
          if (!resolved.domains.includes(startDomain)) resolved.domains.push(startDomain);
        }
        if (!resolved.domains.includes(startDomain)) {
          if (payload.strictDomains === true) {
            throw new CapabilityError(403, 'domain_read_forbidden', '起点域不可读', { domain: startDomain });
          }
          throw new CapabilityError(404, 'not_found', '起点不存在');
        }

        let result;
        try {
          result = await currentService.graph(payload.startId, {
            direction: payload.direction === 'incoming' || payload.direction === 'outgoing' ? payload.direction : 'both',
            maxDepth: clampDepth(payload.maxDepth),
            ...(Array.isArray(payload.edgeTypes)
              ? { edgeTypes: payload.edgeTypes.filter((type) => typeof type === 'string') }
              : {}),
            ...(payload.includeArchived !== undefined ? { includeArchived: payload.includeArchived === true } : {}),
            ...(payload.includeHistory !== undefined ? { includeHistory: payload.includeHistory === true } : {}),
            domains: resolved.domains,
          });
        } catch (error) {
          if (error?.code === 'INTERNAL_OBJECT') {
            throw new CapabilityError(404, 'internal_object', '内部对象不可通过记忆图访问');
          }
          throw error;
        }

        // 深度/方向/边类型、域、内部与归档过滤均已由 MemoryService.graph 执行。
        const visibleNodes = result?.visitedNodes ?? [];
        const detailAvailability = await detailAvailabilityFor(
          currentService,
          [startNode?.id, ...visibleNodes.map((node) => node?.id)],
        );
        const nodes = visibleNodes
          .filter((node) => node.id !== payload.startId)
          .map((node) => nodeView(node, {
            userId: identitySnapshot().userId,
            detailAvailability,
          }));
        const edges = (result?.visitedEdges ?? [])
          .map((edge) => ({
            id: edge.id,
            source: edge.source,
            target: edge.target,
            relation: edge.relation,
            domain: domainOfNamespace(edge.namespace),
          }));
        return sendOk({
          start: nodeView(startNode, {
            userId: identitySnapshot().userId,
            detailAvailability,
          }),
          nodes,
          edges,
          truncated: false,
          ...factRuntime.responseExtras(result),
        }, factRuntime.withWarnings(resolved.warnings, result));
      }

      throw new CapabilityError(404, 'not_found', '未知能力端点', { path: relative });
    } catch (error) {
      if (error instanceof ProvenanceAuthorityError) {
        return sendError(error.status, error.code, error.message, error.details, error.retryable);
      }
      const receiptError = receiptRuntime.mapError(error); if (receiptError) return sendError(receiptError.status, receiptError.code, receiptError.message, receiptError.details, receiptError.retryable);
      if (error instanceof CapabilityError) {
        if (typeof onReconcileSignal === 'function'
          && ((error.status === 409 && (error.code === 'idempotency_state_unknown' || error.code === 'idempotency_conflict'))
            || (error.status === 503 && error.code === 'idempotency_replay_pending'))) {
          try { onReconcileSignal({ kind: error.code }); } catch { /* ignore */ }
        }
        return sendError(error.status, error.code, error.message, error.details, error.retryable);
      }
      const mappedStorageError = mapStorageDomainError(error);
      if (mappedStorageError) {
        return sendError(mappedStorageError.status, mappedStorageError.code, mappedStorageError.message, mappedStorageError.details, mappedStorageError.retryable);
      }
      // 不把内部错误细节（含路径/内容）回给调用方；不记录 token。
      return sendError(500, 'internal', '能力接口内部错误', undefined, true);
    } finally {
      finishActiveRequest();
    }
  };

  return Object.assign(handle, {
    prepare,
    revoke,
    dispose,
    close,
    abandon,
    beginDrain,
    drain,
    isDraining: () => draining,
    isEnabled: () => isMemoryRuntimeEnabled(getConfig()),
    tokenId: () => tokenRecord?.tokenId ?? null,
    provenanceReady: () => !provenanceGateBlocked && provenanceKeyring?.isReady() === true,
    provenanceError: () => provenanceFailureReason,
    getReceiptLedger: () => receiptRuntime.getLedger(), receiptLedgerStatus: () => receiptRuntime.status(), compactReceiptLedger: (options = {}) => receiptRuntime.compact(options), getDeletionLedger: () => receiptRuntime.getDeletionLedger(), deletionLedgerStatus: () => receiptRuntime.deletionLedgerStatus(), compactDeletionLedger: (options = {}) => receiptRuntime.compactDeletionLedger(options),
    rotateProvenanceSecret: () => (b1GateRequired ? provenanceKeyring?.rotate() : undefined), rotateProvenanceAttestationSecret: () => (b1GateRequired ? provenanceKeyring?.rotate() : undefined),
    runIdempotencyMaintenance,
    idempotencyIdle: () => idempotencyMaintenanceRun ?? Promise.resolve(null),
    runCheckpointMaintenance,
    checkpointMaintenanceIdle: () => checkpointMaintenanceRun ?? Promise.resolve(null),
    checkpointMaintenance: () => ({
      ...checkpointMaintenanceStatus,
      lastError: checkpointMaintenanceStatus.lastError
        ? { ...checkpointMaintenanceStatus.lastError }
        : null,
      lastResult: checkpointMaintenanceStatus.lastResult
        ? { ...checkpointMaintenanceStatus.lastResult }
        : null,
    }),
    idempotencyMaintenance: () => ({
      ...idempotencyMaintenanceStatus,
      lastError: idempotencyMaintenanceStatus.lastError
        ? { ...idempotencyMaintenanceStatus.lastError }
        : null,
      lastResult: idempotencyMaintenanceStatus.lastResult
        ? { ...idempotencyMaintenanceStatus.lastResult }
        : null,
    }),
    barrier: () => capabilityBarrier,
    factRuntime,
    ensureBarrier: () => ensureCapabilityBarrier(),
    verifySupersessionMapping: async ({ oldScopeHash, oldRequestId, reintentOpId }) => {
      const storage = getApp?.()?.storage;
      if (!storage || typeof reintentOpId !== 'string') return false;
      try {
        const epoch = await storage.getCommittedWriteEpoch();
        await supIndex.refreshIfStale(storage, epoch);
        const entry = supIndex.lookup(oldScopeHash, oldRequestId);
        return Boolean(entry
          && entry.reintentOpId === reintentOpId
          && entry.oldScopeHash === oldScopeHash
          && entry.oldRequestId === oldRequestId);
      } catch {
        return false;
      }
    },
    clearIdempotencyScope: async (scopeHash) => {
      const entry = l1Cache.get(scopeHash);
      if (entry) {
        l1Cache.delete(scopeHash);
        l1State.bytes = Math.max(0, l1State.bytes - (entry.bytes ?? 0));
      }
      if (l1State.l2) await l1State.l2.deleteByScopeHash(scopeHash).catch(() => undefined);
    },
  });
}

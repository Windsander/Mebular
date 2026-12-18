// C2.2 capability 侧 FactRuntime 组合根：
// 持有 FactIndex / PredicateCardinalityRegistry / conflict marker 只读查询 / 冲突扫描 IPC 查询。
// 只做只读能力；零写 graph/outbox/L2/job/conflict marker/barrier。

import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { FactIndex } from './fact-index.mjs';
import { isFactConflictMarkerShape } from './fact-conflict-shape.mjs';
import { isFactConflictMarkerFull } from './fact-conflict-full.mjs';
import {
  buildFactConflictMarker,
  factConflictSideIdsHash,
  FACT_CONFLICT_ID_RE,
  FACT_CONFLICT_MARKER_REASON,
} from './fact-conflict-contract.mjs';
import {
  normalizeReconcilePlanInput,
  computeReconcileInputDigest,
} from '@mebular/memory-runtime';
import {
  PredicateCardinalityRegistry,
  discoverPredicateCardinality,
} from './predicate-cardinality.mjs';
import {
  FactResolveError,
  createConflictMarkerReader,
  factConflictIdFor,
  factConflictKeyHash,
  resolveFacts,
  validateFactsResolveRequest,
} from './fact-resolve.mjs';
import {
  FactIndexConflictProvider,
  instrumentMemoryService,
} from './conflict-projection.mjs';

function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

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

function resolveDataDir(home, env) {
  const rawHome = typeof home === 'string' && home.length > 0
    ? home
    : (typeof env?.MEBULAR_HOME === 'string' && env.MEBULAR_HOME.trim().length > 0
      ? env.MEBULAR_HOME
      : join(homedir(), '.mebular'));
  const resolvedHome = resolve(rawHome);
  const override = typeof env?.MEBULAR_MEMORY_RUNTIME_HOME === 'string'
    && env.MEBULAR_MEMORY_RUNTIME_HOME.trim().length > 0
    ? env.MEBULAR_MEMORY_RUNTIME_HOME
    : null;
  return override ? resolve(override) : join(resolvedHome, 'memory-runtime');
}

function activeEntry(entry, now) {
  return entry && entry.lifecycleState === 'active'
    && (typeof entry.validTo === 'number' ? entry.validTo : 9999999999999) > now;
}

function isLegacyFreeformNoteEntry(entry, userId) {
  return Boolean(entry)
    && entry.legacyFreeformNoteCandidate === true
    && entry.subjectKey === userId
    && entry.predicateKey === 'note';
}

export const FACT_IPC_MAX_PAYLOAD_BYTES = 2048;
export const RELATION_EVIDENCE_MAX_REQUEST_BYTES = 1536;
export const RELATION_EVIDENCE_MAX_RESPONSE_BYTES = 8192;
export const RELATION_EVIDENCE_MAX_INPUT_BYTES = 4096;
export const CONFLICT_SCAN_MAX_REQUEST_BYTES = 1024;
export const CONFLICT_SCAN_MAX_RESPONSE_BYTES = 64 * 1024;
export const CONFLICT_SCAN_PAGE_MAX_ITEMS = 100;
export const FACT_IPC_MAX_DEADLINE_MS = 1000;
export const FACT_IPC_MAX_LIMIT = 100;

const FACT_IPC_COMMON_FIELDS = new Set([
  'v', 'workerPid', 'workerStartTime', 'workerSession', 'workerTokenHash',
  'ownerToken', 'epoch', 'fence', 'deadlineAt',
]);
const FACT_IPC_MAX_FIELD_LEN = 128;
const FACT_IPC_MAX_UINT32 = 0xffffffff;
const FACT_IPC_MAX_INT32 = 2_147_483_647;
const FACT_IPC_HEX64 = /^[0-9a-f]{64}$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export class FactConflictIpcValidationError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'FactConflictIpcValidationError';
    this.code = code ?? 'validation_error';
    this.retryable = false;
  }
}

function requireValid(condition, message) {
  if (!condition) throw new FactConflictIpcValidationError('validation_error', message);
}

function validBoundedString(value, maxLen = FACT_IPC_MAX_FIELD_LEN) {
  return typeof value === 'string' && value.length >= 1 && value.length <= maxLen;
}

function validUint32(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= FACT_IPC_MAX_UINT32;
}

/**
 * 冻结 supervisor -> FactRuntime 私有 IPC payload schema（零写校验）：
 * - canonical JSON ≤ 2048 bytes；
 * - 必填 v=1 + worker/fence common 字段（workerPid int、workerStartTime finite≥0、
 *   workerSession/ownerToken 1..128、workerTokenHash 64hex、epoch/fence.epoch uint32 整数）；
 * - deadlineAt 必填：有限数字且 ≤ now()+1000ms（防任意拉长巡检/缺省静默退化）；
 * - listConflictsPage: afterKeyHash null|64hex, limit int 1..100；
 * - inspectConflict: conflictKeyHash 64hex, conflictId cf_<32hex>；
 * - 仅允许 common + 方法专属字段，未知字段/超长/非法类型一律 validation_error。
 */
export function validateFactConflictIpcPayload(method, payload, { now = () => Date.now() } = {}) {
  if (!isPlainObject(payload)) {
    throw new FactConflictIpcValidationError('validation_error', 'payload 必须是对象');
  }
  let bytes;
  try {
    bytes = Buffer.byteLength(canonicalJson(payload), 'utf8');
  } catch {
    throw new FactConflictIpcValidationError('validation_error', 'payload 不可序列化');
  }
  if (bytes > FACT_IPC_MAX_PAYLOAD_BYTES) {
    throw new FactConflictIpcValidationError('validation_error', `payload 超过 ${FACT_IPC_MAX_PAYLOAD_BYTES} bytes`);
  }
  requireValid(payload.v === 1, 'payload.v 必须为 1');
  requireValid(
    typeof payload.workerPid === 'number' && Number.isInteger(payload.workerPid)
      && payload.workerPid > 0 && payload.workerPid <= FACT_IPC_MAX_INT32,
    'workerPid 必须为正 int32 整数',
  );
  requireValid(
    typeof payload.workerStartTime === 'number' && Number.isFinite(payload.workerStartTime)
      && payload.workerStartTime >= 0,
    'workerStartTime 必须为有限非负数',
  );
  requireValid(validBoundedString(payload.workerSession), 'workerSession 必须为 1..128 字符串');
  requireValid(
    typeof payload.workerTokenHash === 'string' && FACT_IPC_HEX64.test(payload.workerTokenHash),
    'workerTokenHash 必须为 64hex',
  );
  requireValid(validBoundedString(payload.ownerToken), 'ownerToken 必须为 1..128 字符串');
  requireValid(validUint32(payload.epoch), 'epoch 必须为 uint32 整数');
  requireValid(isPlainObject(payload.fence), 'fence 必须为对象');
  for (const key of Object.keys(payload.fence)) {
    requireValid(key === 'ownerToken' || key === 'epoch', `fence 含未知字段 ${key}`);
  }
  requireValid(validBoundedString(payload.fence.ownerToken), 'fence.ownerToken 必须为 1..128 字符串');
  requireValid(validUint32(payload.fence.epoch), 'fence.epoch 必须为 uint32 整数');
  requireValid(
    payload.ownerToken === payload.fence.ownerToken && payload.epoch === payload.fence.epoch,
    'ownerToken/epoch 必须与 fence 一致',
  );
  requireValid(
    typeof payload.deadlineAt === 'number' && Number.isFinite(payload.deadlineAt)
      && payload.deadlineAt > 0 && payload.deadlineAt <= now() + FACT_IPC_MAX_DEADLINE_MS,
    'deadlineAt 必填且为有限数字 ≤ now()+1000ms',
  );
  const allowed = new Set(FACT_IPC_COMMON_FIELDS);
  if (method === 'capability.factConflicts') {
    allowed.add('afterKeyHash');
    allowed.add('limit');
    if (payload.afterKeyHash !== undefined && payload.afterKeyHash !== null
      && (typeof payload.afterKeyHash !== 'string' || !FACT_IPC_HEX64.test(payload.afterKeyHash))) {
      throw new FactConflictIpcValidationError('validation_error', 'afterKeyHash 非法');
    }
    if (payload.limit !== undefined && (
      typeof payload.limit !== 'number' || !Number.isInteger(payload.limit)
      || payload.limit < 1 || payload.limit > FACT_IPC_MAX_LIMIT
    )) {
      throw new FactConflictIpcValidationError('validation_error', 'limit 必须在 1..100');
    }
  } else if (method === 'capability.factConflictInspect') {
    allowed.add('conflictKeyHash');
    allowed.add('conflictId');
    if (typeof payload.conflictKeyHash !== 'string' || !FACT_IPC_HEX64.test(payload.conflictKeyHash)) {
      throw new FactConflictIpcValidationError('validation_error', 'conflictKeyHash 非法');
    }
    if (typeof payload.conflictId !== 'string' || !/^cf_[0-9a-f]{32}$/.test(payload.conflictId)) {
      throw new FactConflictIpcValidationError('validation_error', 'conflictId 非法');
    }
  } else {
    throw new FactConflictIpcValidationError('validation_error', '未知 fact IPC method');
  }
  for (const key of Object.keys(payload)) {
    if (!allowed.has(key)) {
      throw new FactConflictIpcValidationError('validation_error', `payload 含未知字段 ${key}`);
    }
  }
  return payload;
}


const RELATION_EVIDENCE_FIELDS = new Set([
  'v', 'mode', 'jobId', 'kind', 'scopeHash', 'lineageRootId', 'conflictId',
  'expectedEvidenceHash', 'expectedInputDigest', 'legacyEvidenceUpgrade',
  'ownerToken', 'epoch', 'workerSession', 'workerPid', 'workerStartTime',
  'workerTokenHash', 'fence', 'deadlineAt',
]);
const CONFLICT_SCAN_COMMON_FIELDS = new Set([
  'v', 'stream', 'after', 'expectedEpoch', 'pageSize', 'ownerToken', 'epoch',
  'workerSession', 'workerPid', 'workerStartTime', 'workerTokenHash', 'fence', 'deadlineAt',
]);
const OUTBOX_ITEM_RE_LOCAL = /^[A-Za-z0-9._:-]{1,128}$/;

function validateCommonWorkerFence(payload, now, { requireDeadline = true } = {}) {
  requireValid(payload.v === 1, 'payload.v 必须为 1');
  requireValid(typeof payload.ownerToken === 'string' && payload.ownerToken.length >= 1
    && payload.ownerToken.length <= 128, 'ownerToken 必须为 1..128 字符串');
  requireValid(validUint32(payload.epoch), 'epoch 必须为 uint32 整数');
  requireValid(isPlainObject(payload.fence), 'fence 必须为对象');
  for (const key of Object.keys(payload.fence)) {
    requireValid(key === 'ownerToken' || key === 'epoch', `fence 含未知字段 ${key}`);
  }
  requireValid(typeof payload.fence.ownerToken === 'string' && payload.fence.ownerToken.length >= 1
    && payload.fence.ownerToken.length <= 128, 'fence.ownerToken 必须为 1..128 字符串');
  requireValid(validUint32(payload.fence.epoch), 'fence.epoch 必须为 uint32 整数');
  requireValid(payload.ownerToken === payload.fence.ownerToken && payload.epoch === payload.fence.epoch,
    'ownerToken/epoch 必须与 fence 一致');
  requireValid(typeof payload.workerSession === 'string' && payload.workerSession.length >= 1
    && payload.workerSession.length <= 64, 'workerSession 必须为 1..64 字符串');
  requireValid(typeof payload.workerTokenHash === 'string' && FACT_IPC_HEX64.test(payload.workerTokenHash),
    'workerTokenHash 必须为 64hex');
  requireValid(typeof payload.workerPid === 'number' && Number.isInteger(payload.workerPid)
    && payload.workerPid > 0 && payload.workerPid <= FACT_IPC_MAX_INT32, 'workerPid 必须为正 int32 整数');
  requireValid(typeof payload.workerStartTime === 'number' && Number.isFinite(payload.workerStartTime)
    && payload.workerStartTime >= 0 && Math.trunc(payload.workerStartTime).toString().length <= 16,
  'workerStartTime 必须为有限非负数');
  if (payload.deadlineAt !== undefined || requireDeadline) {
    requireValid(typeof payload.deadlineAt === 'number' && Number.isFinite(payload.deadlineAt)
      && payload.deadlineAt > 0 && payload.deadlineAt <= now() + FACT_IPC_MAX_DEADLINE_MS,
    'deadlineAt 必须为有限数字 ≤ now()+1000ms');
  }
}

export function validateRelationEvidenceIpcPayload(payload, { now = () => Date.now() } = {}) {
  if (!isPlainObject(payload)) throw new FactConflictIpcValidationError('validation_error', 'payload 必须是对象');
  let bytes;
  try { bytes = Buffer.byteLength(canonicalJson(payload), 'utf8'); } catch {
    throw new FactConflictIpcValidationError('validation_error', 'payload 不可序列化');
  }
  if (bytes > RELATION_EVIDENCE_MAX_REQUEST_BYTES) {
    throw new FactConflictIpcValidationError('validation_error', `payload 超过 ${RELATION_EVIDENCE_MAX_REQUEST_BYTES} bytes`);
  }
  validateCommonWorkerFence(payload, now, { requireDeadline: false });
  for (const key of Object.keys(payload)) {
    requireValid(RELATION_EVIDENCE_FIELDS.has(key), `payload 含未知字段 ${key}`);
  }
  requireValid(payload.mode === 'deterministic' || payload.mode === 'planner', 'mode 非法');
  requireValid(typeof payload.jobId === 'string' && /^rj_[0-9a-f]{32}$/.test(payload.jobId), 'jobId 非法');
  requireValid(payload.kind === 'fact_conflict', 'kind 仅允许 fact_conflict');
  requireValid(typeof payload.scopeHash === 'string' && FACT_IPC_HEX64.test(payload.scopeHash), 'scopeHash 非法');
  requireValid(payload.lineageRootId === null
    || (typeof payload.lineageRootId === 'string' && payload.lineageRootId.length <= 128
      && OUTBOX_ITEM_RE_LOCAL.test(payload.lineageRootId)), 'lineageRootId 非法');
  requireValid(payload.conflictId === null
    || (typeof payload.conflictId === 'string' && FACT_CONFLICT_ID_RE.test(payload.conflictId)), 'conflictId 非法');
  requireValid(payload.expectedEvidenceHash === null
    || (typeof payload.expectedEvidenceHash === 'string' && FACT_IPC_HEX64.test(payload.expectedEvidenceHash)),
  'expectedEvidenceHash 非法');
  requireValid(payload.expectedInputDigest === null
    || (typeof payload.expectedInputDigest === 'string' && FACT_IPC_HEX64.test(payload.expectedInputDigest)),
  'expectedInputDigest 非法');
  requireValid(typeof payload.legacyEvidenceUpgrade === 'boolean', 'legacyEvidenceUpgrade 必须布尔值');
  requireValid((payload.expectedEvidenceHash === null) === (payload.legacyEvidenceUpgrade === true),
    'expectedEvidenceHash===null iff legacyEvidenceUpgrade===true');
  if (payload.legacyEvidenceUpgrade === true) {
    requireValid(payload.mode === 'deterministic', 'legacyEvidenceUpgrade 仅允许 deterministic');
  }
  if (payload.mode !== 'planner') {
    requireValid(payload.expectedInputDigest === null, 'deterministic 不得携带 expectedInputDigest');
  }
  return payload;
}

export function validateConflictScanIpcPayload(payload, { now = () => Date.now() } = {}) {
  if (!isPlainObject(payload)) throw new FactConflictIpcValidationError('validation_error', 'payload 必须是对象');
  let bytes;
  try { bytes = Buffer.byteLength(canonicalJson(payload), 'utf8'); } catch {
    throw new FactConflictIpcValidationError('validation_error', 'payload 不可序列化');
  }
  if (bytes > CONFLICT_SCAN_MAX_REQUEST_BYTES) {
    throw new FactConflictIpcValidationError('validation_error', `payload 超过 ${CONFLICT_SCAN_MAX_REQUEST_BYTES} bytes`);
  }
  validateCommonWorkerFence(payload, now, { requireDeadline: false });
  for (const key of Object.keys(payload)) {
    requireValid(CONFLICT_SCAN_COMMON_FIELDS.has(key), `payload 含未知字段 ${key}`);
  }
  requireValid(payload.stream === 'active' || payload.stream === 'resolved_marker', 'stream 非法');
  requireValid(payload.expectedEpoch === null
    || (typeof payload.expectedEpoch === 'number' && Number.isInteger(payload.expectedEpoch)
      && payload.expectedEpoch >= 0), 'expectedEpoch 非法');
  if (payload.pageSize !== undefined) {
    requireValid(typeof payload.pageSize === 'number' && Number.isInteger(payload.pageSize)
      && payload.pageSize >= 1 && payload.pageSize <= CONFLICT_SCAN_PAGE_MAX_ITEMS, 'pageSize 必须 1..100');
  }
  if (payload.stream === 'active') {
    if (payload.after !== null && payload.after !== undefined) {
      requireValid(isPlainObject(payload.after), 'after 必须为对象或 null');
      for (const key of Object.keys(payload.after)) {
        requireValid(['keyHash', 'conflictId', 'scopeHash'].includes(key), `after 含未知字段 ${key}`);
      }
      requireValid(typeof payload.after.keyHash === 'string' && FACT_IPC_HEX64.test(payload.after.keyHash), 'after.keyHash 非法');
      requireValid(typeof payload.after.conflictId === 'string' && FACT_CONFLICT_ID_RE.test(payload.after.conflictId), 'after.conflictId 非法');
      requireValid(payload.after.scopeHash === payload.after.keyHash, 'after.scopeHash 必须等于 keyHash');
    }
  } else if (payload.after !== null && payload.after !== undefined) {
    requireValid(isPlainObject(payload.after), 'after 必须为对象或 null');
    for (const key of Object.keys(payload.after)) {
      requireValid(key === 'conflictId', `after 含未知字段 ${key}`);
    }
    requireValid(typeof payload.after.conflictId === 'string' && FACT_CONFLICT_ID_RE.test(payload.after.conflictId), 'after.conflictId 非法');
  }
  return payload;
}

export function createFactRuntime(options = {}) {
  const {
    home,
    env = process.env,
    getConfig = () => ({}),
    getApp = () => null,
    getService = () => null,
    getIdentity = () => ({}),
    now = () => Date.now(),
    errorFactory = (status, code, message, details, retryable) => (
      new FactResolveError(status, code, message, details, retryable)
    ),
    parseActor = (value) => value,
    parseThreadId = (value) => (value === undefined || value === null ? null : value),
    resolveDomains = async () => ({ domains: [], warnings: [] }),
  } = options;
  const dataDir = resolveDataDir(home, env);
  const markerReader = createConflictMarkerReader({ dataDir, now });
  const storageProxy = {
    beginConsistentRead: () => {
      const storage = getApp?.()?.storage;
      if (!storage || typeof storage.beginConsistentRead !== 'function') {
        return Promise.reject(Object.assign(new Error('storage_unavailable'), { code: 'storage_unavailable' }));
      }
      return storage.beginConsistentRead();
    },
  };
  const factIndex = new FactIndex({
    storage: storageProxy,
    now,
    maxEntries: options.maxEntries,
    pageSize: options.pageSize,
    yieldFn: options.yieldFn,
  });
  const registry = new PredicateCardinalityRegistry({ config: getConfig(), env, now });

  const syncRegistry = () => {
    const result = registry.updateConfig({ config: getConfig(), env });
    if (result.changed) factIndex.invalidate('cardinality_registry');
    return result;
  };

  const userId = () => {
    try {
      const identity = getIdentity?.() ?? {};
      return typeof identity.userId === 'string' && identity.userId.length > 0 ? identity.userId : 'user';
    } catch {
      return 'user';
    }
  };
  const plannerLabelKey = randomBytes(32);
  const equalityLabelFor = (jobId, objectValue) => {
    const digest = createHmac('sha256', plannerLabelKey)
      .update(`mebular-reconcile-equality-label-v1\u0000${jobId}\u0000${String(objectValue)}`, 'utf8')
      .digest('hex')
      .slice(0, 32);
    return `eq_${digest}`;
  };
  const sha256Text = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
  const maxPlannerInputSides = () => {
    try {
      const cfg = getConfig?.() ?? {};
      const raw = cfg?.memoryRuntime?.reconcilePlanner?.maxInputSides;
      return Number.isInteger(raw) && raw >= 2 && raw <= 16 ? raw : 16;
    } catch {
      return 16;
    }
  };
  const snapshotTokenOf = ({ epoch, asOfHash = null, evidenceHash, inputDigest = null }) => {
    const digest = sha256Text(`mebular-reconcile-snapshot-v1\n${canonicalJson({
      v: 1,
      epoch,
      asOfHash,
      evidenceHash,
      ...(typeof inputDigest === 'string' ? { inputDigest } : {}),
    })}`);
    return { v: 1, epoch, asOfHash, digest };
  };
  const decisionHashOf = ({
    jobId, scopeHash, lineageRootId = null, evidenceHash, action, markerState, conflictId,
  }) => sha256Text(`mebular-reconcile-decision-v1\n${canonicalJson({
    v: 1,
    jobId,
    kind: 'fact_conflict',
    scopeHash,
    lineageRootId,
    evidenceHash,
    action,
    markerState,
    conflictId: conflictId ?? null,
    resolverVersion: 1,
  })}`);
  const resolverOf = ({
    action, markerState, conflictId, keyHash, sideIds, sideIdsHash, sideCount, truncated, cardinality,
    jobId, scopeHash, lineageRootId, evidenceHash,
  }) => ({
    version: 1,
    action,
    markerState,
    conflictId,
    keyHash,
    sideIds: [...sideIds],
    sideIdsHash,
    sideCount,
    truncated,
    cardinality,
    decisionHash: decisionHashOf({
      jobId, scopeHash, lineageRootId, evidenceHash, action, markerState, conflictId,
    }),
  });

  async function handleResolve(payload) {
    try {
      const request = validateFactsResolveRequest(payload);
      const actor = parseActor(request.actorRaw);
      const threadId = parseThreadId(request.threadIdRaw);
      const currentService = getService?.() ?? null;
      if (!currentService) {
        throw errorFactory(503, 'capability_unavailable', '记忆服务尚未初始化', undefined, true);
      }
      syncRegistry();
      if (registry.registryError) {
        throw errorFactory(
          503,
          'cardinality_registry_conflict',
          'predicate cardinality 配置冲突',
          undefined,
          false,
        );
      }
      const resolved = await resolveDomains({
        requested: request.domainsRaw,
        endpoint: 'facts',
        actor,
        threadId,
        strictDomains: request.strictDomains,
        app: getApp?.() ?? null,
        config: getConfig(),
        service: currentService,
      });
      const storage = getApp?.()?.storage ?? null;
      const result = await resolveFacts({
        request,
        domains: resolved.domains,
        domainWarnings: resolved.warnings,
        storage,
        factIndex,
        registry,
        markerReader,
        now,
        userId: userId(),
      });
      return { data: result.data, warnings: result.warnings, degraded: result.degraded };
    } catch (error) {
      if (error && error.name === 'FactResolveError') {
        throw errorFactory(error.status, error.code, error.message, error.details, error.retryable);
      }
      throw error;
    }
  }

  async function status() {
    syncRegistry();
    const discovery = discoverPredicateCardinality({
      registry,
      factIndex,
      now: now(),
    });
    const indexStats = factIndex.stats();
    const unknownPredicates = typeof discovery.unknownPredicateCount === 'number'
      ? discovery.unknownPredicateCount
      : 0;
    const stats = registry.stats();
    const warnings = [...new Set([
      ...(registry.registryError ? [registry.registryError] : []),
      ...(discovery.warnings ?? []),
    ])];
    return {
      factIndex: {
        version: indexStats.version,
        state: indexStats.state,
        builtStorageEpoch: indexStats.builtStorageEpoch,
        entries: indexStats.entries,
        domains: indexStats.domains,
        maxEntries: indexStats.maxEntries,
      },
      cardinality: {
        version: stats.version,
        registryVersion: stats.registryVersion,
        registryError: stats.registryError,
        entries: stats.entries,
        builtinCount: stats.builtinCount,
        configCount: stats.configCount,
        source: stats.source,
        unknownPredicates,
        discoveredPredicates: discovery,
        warnings,
      },
    };
  }

  function noteWrite() {
    factIndex.invalidate('write');
  }

  function resolveConflictIdForKey(domain, subjectKey, predicateKey, sideIds) {
    const keyHash = factConflictKeyHash(domain, subjectKey, predicateKey);
    return {
      keyHash,
      conflictId: factConflictIdFor(keyHash, sideIds),
    };
  }

  // 冲突键索引缓存（keyHash -> {domain, subjectKey, predicateKey}）；按索引版本/epoch 失效。
  let keyMapCache = { version: -1, epoch: -1, map: null };
  function keyMapForIndex(deadlineAt) {
    if (typeof deadlineAt === 'number' && now() > deadlineAt) return null;
    if (keyMapCache.version === factIndex.version && keyMapCache.epoch === factIndex.builtStorageEpoch
      && keyMapCache.map) {
      return keyMapCache.map;
    }
    const map = new Map();
    for (const [domain, buckets] of factIndex.byDomainKey.entries()) {
      for (const bucketKey of buckets.keys()) {
        if (typeof deadlineAt === 'number' && now() > deadlineAt) return null;
        const sep = bucketKey.indexOf('\u0000');
        const subjectKey = sep >= 0 ? bucketKey.slice(0, sep) : bucketKey;
        const predicateKey = sep >= 0 ? bucketKey.slice(sep + 1) : '';
        const keyHash = factConflictKeyHash(domain, subjectKey, predicateKey);
        map.set(keyHash, { domain, subjectKey, predicateKey });
      }
    }
    if (typeof deadlineAt === 'number' && now() > deadlineAt) return null;
    keyMapCache = { version: factIndex.version, epoch: factIndex.builtStorageEpoch, map };
    return map;
  }

  function conflictEvidenceHash({ keyHash, conflictId, sideIds, objectHashes }) {
    return sha256Hex(canonicalJson({
      v: 1,
      kind: 'fact_conflict',
      keyHash,
      conflictId,
      sideIds,
      objectHashes,
    }));
  }

  function conflictSummaryForBucket(domain, subjectKey, predicateKey, entries, evaluatedAt, userId) {
    const active = entries.filter((entry) => (
      activeEntry(entry, evaluatedAt) && !isLegacyFreeformNoteEntry(entry, userId)
    ));
    if (active.length === 0) return null;
    const distinct = [];
    for (const entry of active) {
      if (!distinct.includes(entry.objectKey)) distinct.push(entry.objectKey);
    }
    const cardinalityInfo = registry.lookup(domain, predicateKey);
    const cardinality = cardinalityInfo.cardinality ?? 'unknown';
    if (distinct.length <= 1 || cardinality !== 'functional') return null;
    const sorted = [...active].sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
    const sideIds = sorted.map((entry) => entry.nodeId);
    const keyHash = factConflictKeyHash(domain, subjectKey, predicateKey);
    const conflictId = factConflictIdFor(keyHash, sideIds);
    const objectHashes = [...new Set(sorted.map((entry) => entry.objectHash))].sort();
    return {
      keyHash,
      conflictId,
      sideIds,
      sideCount: sideIds.length,
      distinctObjects: distinct.length,
      cardinality,
      evidenceHash: conflictEvidenceHash({ keyHash, conflictId, sideIds, objectHashes }),
    };
  }

  function effectiveIpcDeadline(deadlineAt) {
    const at = now();
    const max = at + FACT_IPC_MAX_DEADLINE_MS;
    if (typeof deadlineAt === 'number' && Number.isFinite(deadlineAt)) {
      return Math.min(deadlineAt, max);
    }
    return Math.min(at + 200, max);
  }

  let rebuildKickScheduled = false;
  function scheduleBackgroundRebuild() {
    if (rebuildKickScheduled) return;
    rebuildKickScheduled = true;
    const timer = setTimeout(() => {
      rebuildKickScheduled = false;
      if (factIndex.state === 'ready' || factIndex.state === 'stale' || factIndex.state === 'failed') {
        void factIndex.rebuild();
      }
    }, 0);
    timer.unref?.();
  }

  async function openFreshFactView(deadlineAt) {
    const storage = getApp?.()?.storage;
    if (!storage || typeof storage.beginConsistentRead !== 'function') {
      return { ok: false, state: 'unavailable', retryable: true, code: 'authority_unavailable' };
    }
    let view = null;
    try {
      view = await storage.beginConsistentRead();
      const frozenEpoch = view.frozenEpoch;
      const stateAtOpen = factIndex.state;
      // ready 但 epoch 已落后于 durable view：绝不基于旧索引返回冲突；本次 stale/deferred，
      // 后台单飞重建，下一次调用重新从 durable 视图校验（不阻塞/不写）。
      if (stateAtOpen === 'ready' && factIndex.builtStorageEpoch !== frozenEpoch) {
        await view.end().catch(() => undefined);
        scheduleBackgroundRebuild();
        return { ok: false, state: 'stale', retryable: true, code: 'index_stale' };
      }
      if (stateAtOpen === 'ready') {
        return { ok: true, view, frozenEpoch };
      }
      if (stateAtOpen === 'building') {
        await view.end().catch(() => undefined);
        return { ok: false, state: 'stale', retryable: true, code: 'index_building' };
      }
      if (stateAtOpen === 'oversized') {
        await view.end().catch(() => undefined);
        return {
          ok: false,
          state: 'unavailable',
          retryable: true,
          code: 'index_oversized',
        };
      }
      // empty/stale/failed（含 transient authority 失败）：ensureFresh 触发单飞重建并在
      // deadline 内等待，仍以同一 durable view frozenEpoch 验收；failed 不缓存为永久不可用，
      // 每次调用都可重试构建，storage 恢复后自动回到 ready。
      const fresh = await factIndex.ensureFresh({ expectedEpoch: frozenEpoch, deadlineAt });
      if (fresh?.ok) return { ok: true, view, frozenEpoch };
      await view.end().catch(() => undefined);
      const freshState = factIndex.state;
      if (freshState === 'ready' && factIndex.builtStorageEpoch !== frozenEpoch) {
        // 重建安装到更新 epoch：本次视图已过期，返回 stale；下一次调用重新取新视图。
        return { ok: false, state: 'stale', retryable: true, code: 'index_stale' };
      }
      return {
        ok: false,
        state: freshState === 'failed' || freshState === 'oversized' ? 'unavailable' : 'stale',
        retryable: true,
        code: fresh?.reason ?? 'index_stale',
      };
    } catch {
      if (view) await view.end().catch(() => undefined);
      return { ok: false, state: 'unavailable', retryable: true, code: 'authority_unavailable' };
    }
  }

  async function finishFreshFactView({ view, frozenEpoch }) {
    try {
      const end = await view.end();
      const ok = Boolean(end)
        && end.consistent === true
        && end.epoch === frozenEpoch
        && end.epoch === factIndex.builtStorageEpoch;
      if (!ok) factIndex.invalidate('query_epoch_mismatch');
      return ok;
    } catch {
      factIndex.invalidate('query_epoch_mismatch');
      return false;
    }
  }

  /**
   * daemon 内部只读冲突页（worker IPC capability.factConflicts）：
   * 返回 IDs/hashes/enums，不含 key 文本/对象内容；预算 ≤100 entries 且序列化 ≤64KiB。
   * 每次调用必须绑定 storage.beginConsistentRead() 的 frozenEpoch 并以 end() 独立新连接
   * 校验 currentEpoch/builtStorageEpoch 一致；任何 stale/unavailable 零 conflicts 返回。
   */
  async function listConflictsPage({ afterKeyHash = null, limit = 100, deadlineAt } = {}) {
    syncRegistry();
    if (registry.registryError) {
      throw errorFactory(503, 'cardinality_registry_conflict', 'predicate cardinality 配置冲突', undefined, false);
    }
    const effectiveDeadline = effectiveIpcDeadline(deadlineAt);
    const maxEntries = Math.max(1, Math.min(100, Math.trunc(limit) || 100));
    const fail = (state, code) => ({
      state,
      retryable: true,
      code,
      conflicts: [],
      nextAfterKeyHash: afterKeyHash,
      hasMore: false,
    });
    if (now() > effectiveDeadline) return fail('stale', 'fact_page_budget_exceeded');
    const opened = await openFreshFactView(effectiveDeadline);
    if (!opened.ok) return fail(opened.state, opened.code);
    let candidates = null;
    let budgetExceeded = false;
    try {
      const evaluatedAt = now();
      candidates = [];
      outer: for (const [domain, buckets] of factIndex.byDomainKey.entries()) {
        if (now() > effectiveDeadline) { budgetExceeded = true; break; }
        for (const [bucketKey, entries] of buckets.entries()) {
          if (now() > effectiveDeadline) { budgetExceeded = true; break outer; }
          const sep = bucketKey.indexOf('\u0000');
          const subjectKey = sep >= 0 ? bucketKey.slice(0, sep) : bucketKey;
          const predicateKey = sep >= 0 ? bucketKey.slice(sep + 1) : '';
          const summary = conflictSummaryForBucket(domain, subjectKey, predicateKey, entries, evaluatedAt, userId());
          if (!summary) continue;
          // >64 sides fail-closed（不创建 marker/job；由 resolver 以 truncated 展示并以 warning 指示）。
          if (summary.sideCount > 64 || summary.sideIds.length > 64) continue;
          if (afterKeyHash && !(summary.keyHash > afterKeyHash)) continue;
          candidates.push(summary);
        }
      }
    } catch {
      candidates = null;
    }
    const endOk = await finishFreshFactView(opened);
    if (!endOk) return fail('stale', 'index_stale');
    if (budgetExceeded) return fail('stale', 'fact_page_budget_exceeded');
    if (candidates === null) return fail('unavailable', 'fact_conflicts_scan_failed');
    if (now() > effectiveDeadline) return fail('stale', 'fact_page_budget_exceeded');
    candidates.sort((a, b) => a.keyHash.localeCompare(b.keyHash) || a.conflictId.localeCompare(b.conflictId));
    const page = [];
    let bytes = 2;
    let hasMore = false;
    let timedOut = false;
    for (let i = 0; i < candidates.length; i += 1) {
      if (now() > effectiveDeadline) {
        timedOut = true;
        if (i < candidates.length) hasMore = true;
        break;
      }
      const entry = candidates[i];
      if (page.length >= maxEntries) { hasMore = true; break; }
      const projected = {
        keyHash: entry.keyHash,
        conflictId: entry.conflictId,
        sideIds: entry.sideIds,
        sideCount: entry.sideCount,
        distinctObjects: entry.distinctObjects,
        cardinality: entry.cardinality,
        evidenceHash: entry.evidenceHash,
      };
      const size = Buffer.byteLength(JSON.stringify(projected), 'utf8') + 1;
      if (bytes + size > 64 * 1024) { hasMore = true; break; }
      page.push(projected);
      bytes += size;
    }
    // 打包阶段超时且尚未产出任何 entry：绝不能返回 state:'ready'+空页+旧 cursor，
    // 否则 worker 会把 nextAfterKeyHash===cursor 误判为扫描完成并清空 cursor/丢后段进度。
    if (page.length === 0 && timedOut) return fail('stale', 'fact_page_budget_exceeded');
    if (page.length === 0 && hasMore) return fail('unavailable', 'fact_conflicts_page_overflow');
    const last = page[page.length - 1];
    return {
      state: 'ready',
      retryable: false,
      conflicts: page,
      nextAfterKeyHash: last ? last.keyHash : afterKeyHash,
      hasMore: timedOut ? true : hasMore,
      index: {
        state: 'ready',
        builtStorageEpoch: opened.frozenEpoch,
      },
    };
  }

  /**
   * daemon 内部只读单 conflict 验证（worker IPC capability.factConflictInspect）：
   * 冷读完整组（不因 16 展示上限只取子集）；只返回 IDs/hashes/enums。
   * 每次调用绑定 beginConsistentRead frozenEpoch + end() 独立新连接 currentEpoch 校验；
   * stale/unavailable/budget 返回 retryable/complete=false，调用方零 job/marker 写。
   */
  async function inspectConflict({ conflictId, keyHash, deadlineAt } = {}) {
    syncRegistry();
    if (registry.registryError) {
      throw errorFactory(503, 'cardinality_registry_conflict', 'predicate cardinality 配置冲突', undefined, false);
    }
    const effectiveDeadline = effectiveIpcDeadline(deadlineAt);
    if (typeof keyHash !== 'string' || !/^[0-9a-f]{64}$/.test(keyHash)) {
      return { state: 'ready', complete: true, conflict: false, reason: 'key_invalid' };
    }
    const fail = (state, code) => ({
      state,
      retryable: true,
      code,
      complete: false,
    });
    if (now() > effectiveDeadline) return fail('stale', 'fact_page_budget_exceeded');
    const opened = await openFreshFactView(effectiveDeadline);
    if (!opened.ok) return fail(opened.state, opened.code);
    let response = null;
    let budgetExceeded = false;
    let computeError = false;
    try {
      const keyInfoMap = keyMapForIndex(effectiveDeadline);
      if (keyInfoMap === null) {
        budgetExceeded = true;
      } else {
        const keyInfo = keyInfoMap.get(keyHash);
        if (!keyInfo) {
          response = {
            state: 'ready',
            complete: true,
            conflict: false,
            reason: 'key_absent',
            keyHash,
            index: { state: 'ready', builtStorageEpoch: opened.frozenEpoch },
          };
        } else if (now() > effectiveDeadline) {
          budgetExceeded = true;
        } else {
          const evaluatedAt = now();
          const entries = factIndex.lookup(keyInfo.domain, keyInfo.subjectKey, keyInfo.predicateKey);
          const summary = conflictSummaryForBucket(
            keyInfo.domain, keyInfo.subjectKey, keyInfo.predicateKey, entries, evaluatedAt, userId(),
          );
          if (now() > effectiveDeadline) {
            budgetExceeded = true;
          } else if (!summary) {
            response = {
              state: 'ready',
              complete: true,
              conflict: false,
              reason: 'resolved_or_non_functional',
              keyHash,
              index: { state: 'ready', builtStorageEpoch: opened.frozenEpoch },
            };
          } else if (typeof conflictId === 'string' && conflictId !== summary.conflictId) {
            response = {
              state: 'ready',
              complete: true,
              conflict: summary.distinctObjects > 1,
              reason: 'conflict_changed',
              keyHash,
              conflictId: summary.conflictId,
              previousConflictId: conflictId,
              sideIds: summary.sideIds,
              sideCount: summary.sideCount,
              distinctObjects: summary.distinctObjects,
              cardinality: summary.cardinality,
              evidenceHash: summary.evidenceHash,
            };
          } else {
            response = {
              state: 'ready',
              complete: true,
              conflict: true,
              keyHash,
              conflictId: summary.conflictId,
              sideIds: summary.sideIds,
              sideCount: summary.sideCount,
              distinctObjects: summary.distinctObjects,
              cardinality: summary.cardinality,
              evidenceHash: summary.evidenceHash,
              index: { state: 'ready', builtStorageEpoch: opened.frozenEpoch },
            };
          }
        }
      }
    } catch {
      computeError = true;
    }
    const endOk = await finishFreshFactView(opened);
    if (!endOk) return fail('stale', 'index_stale');
    if (computeError) return fail('unavailable', 'fact_conflict_inspect_failed');
    if (budgetExceeded) return fail('stale', 'fact_page_budget_exceeded');
    return response;
  }


  const readJsonPath = async (path) => {
    try {
      const text = await readFile(path, 'utf8');
      if (Buffer.byteLength(text, 'utf8') > 4096) return null;
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  const reconcileJobsDir = join(dataDir, 'reconcile', 'jobs');
  const reconcileDoneDir = join(dataDir, 'reconcile', 'done');
  const reconcileConflictsDir = join(dataDir, 'reconcile', 'conflicts');
  const readJobById = async (jobId) => {
    if (typeof jobId !== 'string' || !/^rj_[0-9a-f]{32}$/.test(jobId)) return null;
    return readJsonPath(join(reconcileJobsDir, `${jobId}.json`));
  };
  const readDoneById = async (jobId) => {
    if (typeof jobId !== 'string' || !/^rj_[0-9a-f]{32}$/.test(jobId)) return null;
    return readJsonPath(join(reconcileDoneDir, `rj_${jobId}.json`));
  };
  const listReconcileItems = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    const out = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const parsed = await readJsonPath(join(dir, entry.name));
      if (parsed) out.push(parsed);
    }
    return out;
  };

  const validityBucketOf = (validFrom, evaluatedAt) => {
    if (typeof validFrom !== 'number' || !Number.isFinite(validFrom) || validFrom <= 0) return 'unknown';
    const age = Math.max(0, evaluatedAt - validFrom);
    if (age < 24 * 60 * 60 * 1000) return 'lt_1d';
    if (age < 7 * 24 * 60 * 60 * 1000) return 'd1_7d';
    if (age < 30 * 24 * 60 * 60 * 1000) return 'd7_30d';
    return 'gt_30d';
  };

  const provenanceClassOf = (node) => {
    const metadata = (node && typeof node.metadata === 'object' && node.metadata) ? node.metadata : {};
    const provenance = (metadata.provenance && typeof metadata.provenance === 'object') ? metadata.provenance : null;
    if (provenance) {
      const writer = typeof provenance.writerType === 'string' ? provenance.writerType : '';
      if (writer === 'user') return 'user';
      if (writer === 'agent') return 'agent';
      if (provenance.extractor === 'heuristic' || provenance.source === 'heuristic') return 'heuristic';
      return 'unknown';
    }
    return 'unknown';
  };

  async function buildPlannerInputForSummary({ summary, jobId, evaluatedAt, view }) {
    const sorted = [...summary.entries].sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
    const sides = [];
    for (let i = 0; i < sorted.length; i += 1) {
      const entry = sorted[i];
      let node = null;
      try { node = await view.getNode(entry.nodeId); } catch { node = null; }
      const rawValidFrom = typeof node?.validFrom === 'number' ? node.validFrom : entry.validFrom;
      sides.push({
        role: i === 0 ? 'left' : 'right',
        objectLabel: equalityLabelFor(jobId, entry.objectKey),
        validFromBucket: validityBucketOf(rawValidFrom, evaluatedAt),
        provenanceClass: provenanceClassOf(node),
        lifecycle: 'active',
      });
    }
    const input = normalizeReconcilePlanInput({
      version: 1,
      relation: 'same_subject_predicate_conflict',
      cardinality: summary.cardinality === 'multi' || summary.cardinality === 'unknown'
        ? summary.cardinality : 'functional',
      sideCount: sides.length,
      sides,
      evidenceKind: 'fact_conflict',
    }, { maxInputSides: 16 });
    return { input, inputDigest: computeReconcileInputDigest(input) };
  }

  function summaryForEntries(domain, subjectKey, predicateKey, entries, evaluatedAt, uid) {
    return conflictSummaryForBucket(domain, subjectKey, predicateKey, entries, evaluatedAt, uid);
  }

  async function findActiveSummaryForKey(keyHash, evaluatedAt, uid) {
    for (const [domain, buckets] of factIndex.byDomainKey.entries()) {
      for (const [bucketKey, entries] of buckets.entries()) {
        const sep = bucketKey.indexOf('\u0000');
        const subjectKey = sep >= 0 ? bucketKey.slice(0, sep) : bucketKey;
        const predicateKey = sep >= 0 ? bucketKey.slice(sep + 1) : '';
        if (factConflictKeyHash(domain, subjectKey, predicateKey) !== keyHash) continue;
        const summary = summaryForEntries(domain, subjectKey, predicateKey, entries, evaluatedAt, uid);
        if (!summary) continue;
        const sorted = [...entries]
          .filter((entry) => activeEntry(entry, evaluatedAt)
            && !isLegacyFreeformNoteEntry(entry, uid))
          .sort((a, b) => (a.nodeId < b.nodeId ? -1 : a.nodeId > b.nodeId ? 1 : 0));
        return { ...summary, entries: sorted, domain, subjectKey, predicateKey };
      }
    }
    return null;
  }

  async function relationEvidence(payload) {
    validateRelationEvidenceIpcPayload(payload, { now: () => now() });
    const legacy = payload.legacyEvidenceUpgrade === true;
    const fail = (reason, extra = {}) => ({
      v: 1,
      available: false,
      stale: false,
      reason,
      ...(legacy ? { legacyEvidenceUpgradeApplied: false } : {}),
      ...extra,
    });
    syncRegistry();
    if (registry.registryError) return fail('authority_unavailable');
    const deadlineAt = effectiveIpcDeadline(payload.deadlineAt ?? now() + 200);
    const opened = await openFreshFactView(deadlineAt);
    if (!opened.ok) {
      const code = opened.code === 'index_building' || opened.code === 'index_stale'
        ? opened.code
        : 'authority_unavailable';
      return fail(code);
    }
    const view = opened.view;
    const frozenEpoch = opened.frozenEpoch;
    let response = null;
    let computeError = false;
    try {
      const evaluatedAt = now();
      const uid = userId();
      const summary = await findActiveSummaryForKey(payload.scopeHash, evaluatedAt, uid);
      if (summary && summary.sideCount > 64) {
        await view.end().catch(() => undefined);
        return fail('conflict_evidence_corrupt');
      }
      if (summary) {
        const sideIds = [...summary.sideIds].sort();
        const unique = new Set(sideIds);
        if (sideIds.length < 2 || sideIds.length > 64 || unique.size !== sideIds.length
          || sideIds.some((id) => typeof id !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(id))) {
          await view.end().catch(() => undefined);
          return fail('conflict_evidence_corrupt');
        }
        const keyHash = summary.keyHash;
        const conflictId = factConflictIdFor(keyHash, sideIds);
        if (summary.entries.some((entry) => typeof entry.objectHash !== 'string'
          || !/^[0-9a-f]{64}$/.test(entry.objectHash))) {
          await view.end().catch(() => undefined);
          return fail('evidence_hash_missing');
        }
        const objectHashes = [...new Set(summary.entries.map((entry) => entry.objectHash))].sort();
        const evidenceHash = conflictEvidenceHash({
          keyHash, conflictId, sideIds, objectHashes,
        });
        // Existing marker for createdAt stability / target conflictId checks.
        let existingMarker = null;
        try { existingMarker = await markerReader(conflictId); } catch { existingMarker = null; }
        if (!legacy) {
          if (payload.expectedEvidenceHash !== evidenceHash
            || (typeof payload.conflictId === 'string' && payload.conflictId !== conflictId)) {
            await view.end().catch(() => undefined);
            return {
              v: 1,
              available: true,
              stale: true,
              reason: 'evidence_changed',
              currentEvidenceHash: evidenceHash,
            };
          }
        }
        // Marker prefix uses the exact C2.2 builder fields that fresh resolver will write.
        let markerPrefix;
        try {
          const builtMarker = buildFactConflictMarker({
            conflictId,
            keyHash,
            jobId: payload.jobId,
            reason: FACT_CONFLICT_MARKER_REASON,
            state: 'conflict_terminal',
            sideIds,
            createdAt: typeof existingMarker?.createdAt === 'number' ? existingMarker.createdAt : evaluatedAt,
            updatedAt: evaluatedAt,
          });
          markerPrefix = builtMarker;
        } catch {
          await view.end().catch(() => undefined);
          return fail('conflict_evidence_corrupt');
        }
        let totalEvidenceProof = {};
        if (markerPrefix.truncated) {
          const nextSideId = sideIds[markerPrefix.sideIds.length];
          const fullSideIdsHash = sha256Text(canonicalJson(sideIds));
          if (Buffer.byteLength(JSON.stringify(sideIds), 'utf8') <= 5500) {
            totalEvidenceProof = { nextSideId, fullSideIds: [...sideIds] };
          } else {
            const proofPayload = {
              v: 1,
              keyHash,
              conflictId,
              sideCount: sideIds.length,
              prefixSideIdsHash: markerPrefix.sideIdsHash,
              nextSideId,
              fullSideIdsHash,
            };
            const mac = createHmac('sha256', String(payload.workerTokenHash ?? ''))
              .update(canonicalJson(proofPayload), 'utf8').digest('hex');
            totalEvidenceProof = {
              // Top-level nextSideId keeps worker resolverShapeValid consistent with compact proof.
              nextSideId,
              sideProof: { ...proofPayload, mac },
            };
          }
        }
        const resolver = {
          ...resolverOf({
            action: 'mark_conflict_terminal',
            markerState: 'terminal',
            conflictId,
            keyHash,
            sideIds: markerPrefix.sideIds,
            sideIdsHash: markerPrefix.sideIdsHash,
            sideCount: markerPrefix.sideCount,
            truncated: markerPrefix.truncated,
            cardinality: summary.cardinality ?? 'functional',
            jobId: payload.jobId,
            scopeHash: payload.scopeHash,
            lineageRootId: payload.lineageRootId ?? null,
            evidenceHash,
          }),
          // Local-only strict-writer maximal-prefix proof (never persisted/in planner/model).
          ...totalEvidenceProof,
        };
        let plannerInput = null;
        let inputDigest = null;
        let plannerInputSkipped = null;
        let inputDigestMatch;
        if (payload.mode === 'planner') {
          if (sideIds.length < 2) {
            plannerInput = null;
          } else if (sideIds.length > maxPlannerInputSides()) {
            plannerInputSkipped = 'side_limit_exceeded';
          } else {
            const built = await buildPlannerInputForSummary({
              summary, jobId: payload.jobId, evaluatedAt, view,
            });
            plannerInput = built.input;
            inputDigest = built.inputDigest;
            if (payload.expectedInputDigest !== null) {
              inputDigestMatch = payload.expectedInputDigest === inputDigest;
            }
          }
        }
        const asOfHash = null;
        const snapshotToken = snapshotTokenOf({
          epoch: frozenEpoch,
          asOfHash,
          evidenceHash,
          inputDigest,
        });
        response = {
          v: 1,
          available: true,
          stale: false,
          reason: null,
          evidenceHash,
          ...(legacy ? {
            legacyEvidenceUpgradeApplied: true,
            currentEvidenceHash: evidenceHash,
          } : {}),
          snapshotToken,
          resolver,
          ...(plannerInput ? { input: plannerInput } : {}),
          ...(typeof inputDigest === 'string' ? { inputDigest } : {}),
          ...(typeof inputDigestMatch === 'boolean' ? { inputDigestMatch } : {}),
          ...(plannerInputSkipped ? { plannerInputSkipped } : {}),
        };
      } else {
        // clear/no_op (including legacy-only): always return protocol empty-sides H.
        let existingMarker = null;
        if (typeof payload.conflictId === 'string') {
          try {
            const candidate = await markerReader(payload.conflictId);
            if (candidate && candidate.version === 1 && candidate.conflictId === payload.conflictId
              && isFactConflictMarkerShape(candidate)) {
              existingMarker = candidate;
            }
          } catch { existingMarker = null; }
        }
        const keyHash = typeof existingMarker?.keyHash === 'string' ? existingMarker.keyHash : payload.scopeHash;
        const action = existingMarker ? 'clear_conflict_marker' : 'no_op';
        const markerState = 'none';
        const resolverConflictId = existingMarker ? existingMarker.conflictId : null;
        const evidenceConflictId = existingMarker
          ? existingMarker.conflictId
          : (typeof payload.conflictId === 'string' ? payload.conflictId : factConflictIdFor(keyHash, []));
        const evidenceHash = conflictEvidenceHash({
          keyHash, conflictId: evidenceConflictId, sideIds: [], objectHashes: [],
        });
        if (!legacy) {
          if (payload.expectedEvidenceHash !== evidenceHash) {
            await view.end().catch(() => undefined);
            return {
              v: 1,
              available: true,
              stale: true,
              reason: 'evidence_changed',
              currentEvidenceHash: evidenceHash,
            };
          }
        }
        let cardinality = 'unknown';
        try {
          const keyInfo = (() => {
            for (const [domain, buckets] of factIndex.byDomainKey.entries()) {
              for (const [bucketKey] of buckets.keys()) {
                const sep = bucketKey.indexOf('\u0000');
                const subjectKey = sep >= 0 ? bucketKey.slice(0, sep) : bucketKey;
                const predicateKey = sep >= 0 ? bucketKey.slice(sep + 1) : '';
                if (factConflictKeyHash(domain, subjectKey, predicateKey) === keyHash) {
                  return { domain, predicateKey };
                }
              }
            }
            return null;
          })();
          if (keyInfo) cardinality = registry.lookup(keyInfo.domain, keyInfo.predicateKey).cardinality ?? 'unknown';
        } catch { cardinality = 'unknown'; }
        const emptyHash = factConflictSideIdsHash([]);
        const resolver = resolverOf({
          action,
          markerState,
          conflictId: resolverConflictId,
          keyHash,
          sideIds: [],
          sideIdsHash: emptyHash,
          sideCount: 0,
          truncated: false,
          cardinality,
          jobId: payload.jobId,
          scopeHash: payload.scopeHash,
          lineageRootId: payload.lineageRootId ?? null,
          evidenceHash,
        });
        const snapshotToken = snapshotTokenOf({ epoch: frozenEpoch, asOfHash: null, evidenceHash });
        response = {
          v: 1,
          available: true,
          stale: false,
          reason: null,
          evidenceHash,
          ...(legacy ? {
            legacyEvidenceUpgradeApplied: true,
            currentEvidenceHash: evidenceHash,
          } : {}),
          snapshotToken,
          resolver,
        };
      }
    } catch {
      computeError = true;
    }
    const endOk = await finishFreshFactView(opened);
    if (computeError) return fail(legacy ? 'evidence_hash_missing' : 'authority_unavailable');
    if (!endOk) return fail('index_stale');
    if (response && Buffer.byteLength(canonicalJson(response), 'utf8') > RELATION_EVIDENCE_MAX_RESPONSE_BYTES) {
      return fail('unsupported_version');
    }
    return response;
  }

  async function conflictScan(payload) {
    const stream = payload.stream;
    const after = payload.after ?? null;
    const expectedEpoch = payload.expectedEpoch ?? null;
    const pageSize = Math.max(1, Math.min(CONFLICT_SCAN_PAGE_MAX_ITEMS, payload.pageSize ?? CONFLICT_SCAN_PAGE_MAX_ITEMS));
    const fail = (reason, stale = false) => ({
      v: 1, available: false, stale, reason, stream,
      items: [], nextAfter: null, hasMore: false, streamDone: false, warningCodes: [],
    });
    syncRegistry();
    if (registry.registryError) return fail('authority_unavailable');
    const startAt = now();
    const deadlineAt = Math.min(startAt + 200, typeof payload.deadlineAt === 'number' ? payload.deadlineAt : startAt + 200);
    const opened = await openFreshFactView(deadlineAt);
    if (!opened.ok) {
      if (opened.code === 'index_stale' || opened.code === 'index_building') return fail(opened.code, false);
      return fail('authority_unavailable', false);
    }
    const view = opened.view;
    const frozenEpoch = opened.frozenEpoch;
    if (expectedEpoch !== null && frozenEpoch !== expectedEpoch) {
      await finishFreshFactView(opened);
      return fail('index_stale', true);
    }
    let available = true;
    let stale = false;
    let reason = null;
    let items = [];
    let hasMore = false;
    let streamDone = false;
    let pagePartial = false;
    let warningCodes = [];
    let timedOut = false;
    const uid = userId();
    try {
      if (stream === 'active') {
        const candidates = [];
        outer: for (const [domain, buckets] of factIndex.byDomainKey.entries()) {
          if (now() > deadlineAt) { timedOut = true; break; }
          for (const [bucketKey, entries] of buckets.entries()) {
            if (now() > deadlineAt) { timedOut = true; break outer; }
            const sep = bucketKey.indexOf('\u0000');
            const subjectKey = sep >= 0 ? bucketKey.slice(0, sep) : bucketKey;
            const predicateKey = sep >= 0 ? bucketKey.slice(sep + 1) : '';
            const summary = summaryForEntries(domain, subjectKey, predicateKey, entries, now(), uid);
            if (!summary) continue;
            if (summary.sideCount > 64 || summary.sideIds.length > 64) continue;
            if (after) {
              const cmp = summary.keyHash.localeCompare(after.keyHash)
                || summary.conflictId.localeCompare(after.conflictId);
              if (cmp <= 0) continue;
            }
            candidates.push(summary);
          }
        }
        candidates.sort((a, b) => a.keyHash.localeCompare(b.keyHash) || a.conflictId.localeCompare(b.conflictId));
        let bytes = 2;
        for (let i = 0; i < candidates.length; i += 1) {
          if (now() > deadlineAt) {
            timedOut = true;
            hasMore = i < candidates.length;
            break;
          }
          if (items.length >= pageSize) { hasMore = true; break; }
          const summary = candidates[i];
          let marker = null;
          try { marker = await markerReader(summary.conflictId); } catch { marker = null; }
          const markerValid = marker && isFactConflictMarkerShape(marker) && marker.conflictId === summary.conflictId;
          const item = {
            kind: 'active',
            itemCursor: { keyHash: summary.keyHash, conflictId: summary.conflictId, scopeHash: summary.keyHash },
            conflictId: summary.conflictId,
            scopeHash: summary.keyHash,
            keyHash: summary.keyHash,
            lineageRootId: null,
            evidenceHash: summary.evidenceHash,
            sideCount: summary.sideCount,
            truncated: false,
            cardinality: summary.cardinality,
            action: markerValid && marker.state === 'conflict_terminal'
              ? 'mark_conflict_terminal' : 'mark_conflict_pending',
            markerState: markerValid ? marker.state : 'absent',
            markerJobId: markerValid ? (marker.jobId ?? null) : null,
          };
          const size = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
          if (bytes + size > CONFLICT_SCAN_MAX_RESPONSE_BYTES) { hasMore = true; break; }
          items.push(item);
          bytes += size;
        }
        if (items.length === 0 && timedOut && !hasMore) {
          available = false;
          reason = 'scan_timeout';
        } else if (items.length === 0 && timedOut) {
          available = false;
          reason = 'scan_timeout';
        } else if (timedOut) {
          pagePartial = true;
          warningCodes = ['scan_timeout_partial'];
          hasMore = true;
        }
        if (available) {
          if (!timedOut && !hasMore) streamDone = true;
          if (streamDone) hasMore = false;
        }
      } else {
        const entries = await readdir(reconcileConflictsDir, { withFileTypes: true }).catch(() => []);
        const markerIds = entries
          .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
          .map((entry) => entry.name.slice(0, -'.json'.length))
          .filter((id) => /^cf_[0-9a-f]{32}$/.test(id));
        markerIds.sort((a, b) => a.localeCompare(b));
        let jobsCache = null;
        let donesCache = null;
        const doneFilenames = {};
        for (const entry of await readdir(reconcileDoneDir, { withFileTypes: true }).catch(() => [])) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          const parsed = await readJsonPath(join(reconcileDoneDir, entry.name));
          if (parsed && typeof parsed.jobId === 'string') doneFilenames[parsed.jobId] = entry.name;
        }
        const readContext = {
          actualUserId: uid,
          now: () => now(),
          view,
          registry,
          factIndex,
          activeGroupFor: async (keyHash) => {
            const evaluatedAt = now();
            const summary = await findActiveSummaryForKey(keyHash, evaluatedAt, uid);
            if (!summary) return null;
            return {
              keyHash,
              conflictId: summary.conflictId,
              sideIds: summary.sideIds,
              sideCount: summary.sideCount,
              cardinality: summary.cardinality,
              objectHashes: [],
              evidenceHash: summary.evidenceHash,
            };
          },
          readNode: async (nodeId) => {
            try { return await view.getNode(nodeId); } catch { return null; }
          },
          listJobs: async () => {
            if (!jobsCache) jobsCache = await listReconcileItems(reconcileJobsDir);
            return jobsCache;
          },
          readJob: async (jobId) => {
            if (jobsCache) {
              const found = jobsCache.find((job) => job.jobId === jobId);
              if (found) return found;
            }
            return readJobById(jobId);
          },
          listDones: async () => {
            if (!donesCache) donesCache = await listReconcileItems(reconcileDoneDir);
            return donesCache;
          },
          doneFilenames,
          readDone: async (jobId) => {
            if (donesCache) {
              const found = donesCache.find((done) => done.jobId === jobId);
              if (found) return found;
            }
            return readDoneById(jobId);
          },
        };
        const candidates = [];
        for (const conflictId of markerIds) {
          if (now() > deadlineAt) { timedOut = true; break; }
          if (after && conflictId.localeCompare(after.conflictId) <= 0) continue;
          const marker = await readJsonPath(join(reconcileConflictsDir, `${conflictId}.json`));
          if (!marker || marker.conflictId !== conflictId || !isFactConflictMarkerShape(marker)) continue;
          const full = await isFactConflictMarkerFull(marker, readContext);
          if (!full) continue;
          candidates.push(marker);
        }
        let bytes = 2;
        for (let i = 0; i < candidates.length; i += 1) {
          if (now() > deadlineAt) { timedOut = true; hasMore = i < candidates.length; break; }
          if (items.length >= pageSize) { hasMore = true; break; }
          const marker = candidates[i];
          const item = {
            kind: 'resolved_marker',
            itemCursor: { conflictId: marker.conflictId },
            conflictId: marker.conflictId,
            markerState: marker.state,
            markerJobId: marker.jobId ?? null,
          };
          const size = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1;
          if (bytes + size > CONFLICT_SCAN_MAX_RESPONSE_BYTES) { hasMore = true; break; }
          items.push(item);
          bytes += size;
        }
        if (items.length === 0 && timedOut) {
          available = false;
          reason = 'scan_timeout';
        } else if (timedOut) {
          pagePartial = true;
          warningCodes = ['scan_timeout_partial'];
          hasMore = true;
        }
        if (available) {
          if (!timedOut && !hasMore) streamDone = true;
          if (streamDone) hasMore = false;
        }
      }
    } catch {
      available = false;
      reason = 'authority_unavailable';
    }
    const endOk = await finishFreshFactView(opened);
    if (!endOk) return fail('index_stale', true);
    if (!available) {
      return {
        v: 1, available: false, stale: false, reason,
        stream, items: [], nextAfter: null, hasMore: false, streamDone: false, warningCodes: [],
      };
    }
    const nextAfter = items.length > 0 ? items[items.length - 1].itemCursor : null;
    const out = {
      v: 1,
      available: true,
      stale: false,
      reason: null,
      stream,
      epoch: frozenEpoch,
      nextAfter,
      items,
      hasMore: hasMore === true,
      streamDone: streamDone === true,
      ...(pagePartial ? { pagePartial: true } : {}),
      warningCodes,
    };
    if (Buffer.byteLength(canonicalJson(out), 'utf8') > CONFLICT_SCAN_MAX_RESPONSE_BYTES) {
      return fail('authority_unavailable', false);
    }
    void stale;
    void reason;
    return out;
  }

  const provider = new FactIndexConflictProvider({
    storage: storageProxy,
    factIndex,
    registry,
    markerReader,
    now,
    userId: () => userId(),
    getStorage: () => getApp?.()?.storage ?? null,
    ensureFresh: (opts) => factIndex.ensureFresh(opts),
  });

  function instrumentService(service) {
    return instrumentMemoryService(service, provider, { now });
  }

  function responseExtras(result) {
    if (!result || typeof result.conflictProjection !== 'string') return {};
    const out = {
      conflictProjection: result.conflictProjection,
      conflicts: Array.isArray(result.conflicts) ? result.conflicts : [],
      complete: result.complete !== false,
    };
    if (typeof result.total === 'number') out.total = result.total;
    if (typeof result.offset === 'number') out.offset = result.offset;
    if (typeof result.hasMore === 'boolean') out.hasMore = result.hasMore;
    return out;
  }

  function withWarnings(base, result) {
    const out = Array.isArray(base) ? [...base] : [];
    const codes = Array.isArray(result?.warnings) ? result.warnings : [];
    for (const code of codes) {
      if (typeof code !== 'string' || code.length === 0) continue;
      if (out.some((entry) => entry === code || entry?.code === code)) continue;
      out.push(code);
    }
    return out;
  }

  return {
    factIndex,
    registry,
    provider,
    markerReader,
    dataDir,
    syncRegistry,
    handleResolve,
    status,
    noteWrite,
    resolveConflictIdForKey,
    listConflictsPage,
    inspectConflict,
    relationEvidence,
    conflictScan,
    instrumentService,
    responseExtras,
    withWarnings,
  };
}

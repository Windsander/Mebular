// Deletion origin v2 — pure dual-host core (MCP .mjs host; mirrored in sidecar outbox/types.ts).
// Pure functions only: no fs/network/env/Date.now/random/mutable module cache. Only node:crypto import.
import { createHash } from 'node:crypto';

export const RETENTION_MS = 30 * 24 * 3600 * 1000;
export const SCOPES = Object.freeze(['record', 'detail', 'domain', 'thread', 'batch', 'request']);
export const REASONS = Object.freeze([
  'user_requested',
  'record_deleted',
  'detail_deleted',
  'retention_expired',
  'quota_evicted',
  'checkpoint_deleted',
  'internal_object_deleted',
  'remote_delete',
  'graph_tombstone_rebuild',
  'memory_forget',
  'namespace_purged',
  'policy_redaction',
  'manual_governance',
]);
export const HASH_KINDS = Object.freeze(['chunk_text', 'detail_text', 'record_semantic']);
export const ACTOR_TYPES = Object.freeze(['user', 'agent', 'system']);
export const INCOMPLETE_REASON_CODES = Object.freeze([
  'snapshot_untraceable_tombstone',
  'scope_evidence_lost',
  'malformed_scope_additive',
  'legacy_v1_scope_without_signed_evidence',
]);
export const DOMAIN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export const ADDITIVE_SCHEMA_V1 = Object.freeze({
  schemaId: 'deletion-additive-v1-canonical',
  scopeKey: 'deletionScopeV1',
  originKey: 'deletionOriginV1',
  budgetBytes: { deletionScopeV1: 1024, deletionOriginV1: 2048, combinedMax: 3072 },
  scopeProps: {
    v: { const: 1, req: true },
    scope: { enum: ['domain', 'thread'], req: true },
    scopeId: { str: [1, 160], req: true },
    domain: { pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$', req: true },
    threadId: { str: [1, 160], reqWhen: "scope=='thread'", forbidWhen: "scope=='domain'" },
    deletedAt: { safeIntGte0: true, req: false, eq: 'event.data.deletionTime' },
  },
  originProps: {
    v: { const: 1, req: true },
    targetType: { enum: ['record', 'detail'], req: true },
    domain: { pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$', req: true },
    threadId: { str: [1, 160] },
    clientItemId: { str: [1, 256] },
    sourceChunkIds: { arr: [1, 256], max: 64 },
    batchIds: { arr: [1, 256], max: 32 },
    requestIds: { arr: [1, 256], max: 16 },
    contentHash: { typedWith: 'hashKind' },
    hashKind: { enum: ['chunk_text', 'detail_text', 'record_semantic'] },
    reason: { enumRef: 'REASONS' },
    deletionEpoch: { safeIntGte0: true },
    operationId: { str: [1, 160] },
    deleteRequestId: { str: [1, 256] },
    actor: { obj: { type: ['user', 'agent', 'system'], agentId: [1, 160], userId: [1, 160] }, noExtra: true },
  },
  arrRule: 'dedup+sort, elem len 1..256; count>max or non-string => malformed',
  additionalProperties: false,
  hashPair: 'contentHash+hashKind both present and format-ok else drop both only',
  metadataMirror: { extraKey: 'evidenceEventIds', rule: 'non-empty string[] max 16 items (len 1..128) inside metadata mirror object' },
});

function _localUtf8Compare(a, b) {
  return Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'));
}

function _localHasLoneSurrogate(text) {
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0);
}

export function isSafeTime(value) {
  return isSafeInt(value) && value >= 0;
}

export function safeStr(value, max = 256) {
  return typeof value === 'string' && value.length >= 1 && value.length <= max ? value : undefined;
}

export function normalizeDomainValue(value) {
  return typeof value === 'string' && DOMAIN_PATTERN.test(value) ? value : undefined;
}

export function normalizeNamespace(value) {
  return normalizeDomainValue(value);
}

export function sha256Hex(input) {
  const h = createHash('sha256');
  return typeof input === 'string' ? h.update(input, 'utf8').digest('hex') : h.update(input).digest('hex');
}

export function canonicalJsonStrict(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new Error('canonicalJsonStrict number must be safe integer');
    return String(value);
  }
  if (t === 'string') {
    if (_localHasLoneSurrogate(value)) throw new Error('canonicalJsonStrict string has lone surrogate');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJsonStrict).join(',')}]`;
  if (t === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort(_localUtf8Compare);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStrict(value[k])}`).join(',')}}`;
  }
  throw new Error(`canonicalJsonStrict unsupported type: ${t}`);
}

export function omitUndefinedKeys(value) {
  if (Array.isArray(value)) return value.map((entry) => omitUndefinedKeys(entry));
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const key of Object.keys(value)) {
    const entry = value[key];
    if (entry === undefined) continue;
    Object.defineProperty(out, key, {
      value: omitUndefinedKeys(entry),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

export function uniqSorted(list, maxLen = 256) {
  const arr = Array.isArray(list) ? list : [list];
  const set = new Set();
  for (const entry of arr) {
    const s = safeStr(entry, maxLen);
    if (s !== undefined) set.add(s);
  }
  return [...set].sort(_localUtf8Compare);
}

export function computeTypedHash(hashKind, input) {
  if (hashKind === 'chunk_text') {
    if (typeof input !== 'string') return undefined;
    if (/^[0-9a-f]{64}$/.test(input)) return input;
    return sha256Hex(input);
  }
  if (hashKind === 'detail_text') {
    if (typeof input !== 'string') return undefined;
    if (/^sha256:[0-9a-f]{64}$/.test(input)) return input;
    return `sha256:${sha256Hex(input)}`;
  }
  if (hashKind === 'record_semantic') {
    if (!isPlainObject(input)) return undefined;
    try {
      return `sha256:${sha256Hex(canonicalJsonStrict(input))}`;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function isTypedHashFormat(hashKind, value) {
  if (typeof value !== 'string') return false;
  if (hashKind === 'chunk_text') return /^[0-9a-f]{64}$/.test(value);
  if (hashKind === 'detail_text' || hashKind === 'record_semantic') return /^sha256:[0-9a-f]{64}$/.test(value);
  return false;
}

function _localOriginBytes(obj) {
  return Buffer.byteLength(canonicalJsonStrict(obj), 'utf8');
}

function _localTrimArraysToBudget(out) {
  if (_localOriginBytes(out) <= 2048) return true;
  if (out.deleteRequestId !== undefined) {
    delete out.deleteRequestId;
    if (_localOriginBytes(out) <= 2048) return true;
  }
  if (out.contentHash !== undefined || out.hashKind !== undefined) {
    delete out.contentHash;
    delete out.hashKind;
    if (_localOriginBytes(out) <= 2048) return true;
  }
  for (const field of ['requestIds', 'batchIds']) {
    if (Array.isArray(out[field])) {
      while (out[field].length > 0 && _localOriginBytes(out) > 2048) out[field].pop();
      if (out[field].length === 0) delete out[field];
      if (_localOriginBytes(out) <= 2048) return true;
    }
  }
  if (Array.isArray(out.sourceChunkIds)) {
    while (out.sourceChunkIds.length > 1 && _localOriginBytes(out) > 2048) out.sourceChunkIds.pop();
    if (out.sourceChunkIds.length === 0) delete out.sourceChunkIds;
    if (_localOriginBytes(out) <= 2048) return true;
  }
  if (out.actor !== undefined) {
    delete out.actor;
    if (_localOriginBytes(out) <= 2048) return true;
  }
  if (out.threadId !== undefined) {
    delete out.threadId;
    if (_localOriginBytes(out) <= 2048) return true;
  }
  return _localOriginBytes(out) <= 2048;
}

export function buildDeletionScopeV1(input) {
  const raw = isPlainObject(input) ? omitUndefinedKeys(input) : {};
  if (raw.scope !== 'domain' && raw.scope !== 'thread') return undefined;
  const scopeId = safeStr(raw.scopeId, 160);
  const domain = normalizeDomainValue(raw.domain);
  if (scopeId === undefined || domain === undefined) return undefined;
  const out = { v: 1, scope: raw.scope, scopeId, domain };
  if (raw.scope === 'thread') {
    const threadId = safeStr(raw.threadId, 160);
    if (threadId === undefined) return undefined;
    out.threadId = threadId;
  } else if (raw.threadId !== undefined) {
    return undefined;
  }
  if (raw.deletedAt !== undefined) {
    if (!isSafeTime(raw.deletedAt)) return undefined;
    out.deletedAt = raw.deletedAt;
  }
  return _localOriginBytes(out) <= 1024 ? out : undefined;
}

function _localNormalizeActor(raw) {
  if (!isPlainObject(raw)) return null;
  const keys = Object.keys(raw).filter((k) => raw[k] !== undefined);
  if (keys.some((k) => !['type', 'agentId', 'userId'].includes(k))) return null;
  if (!ACTOR_TYPES.includes(raw.type)) return null;
  const out = { type: raw.type };
  if (raw.agentId !== undefined) {
    const agentId = safeStr(raw.agentId, 160);
    if (agentId === undefined) return null;
    out.agentId = agentId;
  }
  if (raw.userId !== undefined) {
    const userId = safeStr(raw.userId, 160);
    if (userId === undefined) return null;
    out.userId = userId;
  }
  return out;
}

export function buildDeletionOriginV1(input) {
  const raw = isPlainObject(input) ? omitUndefinedKeys(input) : {};
  if (raw.targetType !== 'record' && raw.targetType !== 'detail') return undefined;
  const domain = normalizeDomainValue(raw.domain);
  if (domain === undefined) return undefined;
  const out = { v: 1, targetType: raw.targetType, domain };
  const threadId = safeStr(raw.threadId, 160);
  if (threadId !== undefined) out.threadId = threadId;
  const clientItemId = safeStr(raw.clientItemId, 256);
  if (clientItemId !== undefined) out.clientItemId = clientItemId;
  for (const [field, max] of [['sourceChunkIds', 64], ['batchIds', 32], ['requestIds', 16]]) {
    if (raw[field] === undefined) continue;
    if (Array.isArray(raw[field])) {
      const arr = uniqSorted(raw[field]).slice(0, max);
      if (arr.length > 0) out[field] = arr;
    }
  }
  if (raw.contentHash !== undefined && raw.hashKind !== undefined
    && HASH_KINDS.includes(raw.hashKind) && isTypedHashFormat(raw.hashKind, raw.contentHash)) {
    out.contentHash = raw.contentHash;
    out.hashKind = raw.hashKind;
  }
  if (REASONS.includes(raw.reason)) out.reason = raw.reason;
  if (isSafeTime(raw.deletionEpoch)) out.deletionEpoch = raw.deletionEpoch;
  const operationId = safeStr(raw.operationId, 160);
  if (operationId !== undefined) out.operationId = operationId;
  const deleteRequestId = safeStr(raw.deleteRequestId, 256);
  if (deleteRequestId !== undefined) out.deleteRequestId = deleteRequestId;
  const actor = _localNormalizeActor(raw.actor);
  if (actor !== null) out.actor = actor;
  return _localTrimArraysToBudget(out) ? out : undefined;
}

const _LOCAL_SCOPE_KEYS = new Set(['v', 'scope', 'scopeId', 'domain', 'threadId', 'deletedAt']);
const _LOCAL_ORIGIN_KEYS = new Set([
  'v', 'targetType', 'domain', 'threadId', 'clientItemId', 'sourceChunkIds', 'batchIds', 'requestIds',
  'contentHash', 'hashKind', 'reason', 'deletionEpoch', 'operationId', 'deleteRequestId', 'actor',
]);

function _localParseScopeV1(raw, namespace, deletionTime) {
  if (!isPlainObject(raw) || raw.v !== 1) return { malformed: true };
  if (Object.keys(raw).some((k) => !_LOCAL_SCOPE_KEYS.has(k))) return { malformed: true };
  if (raw.scope !== 'domain' && raw.scope !== 'thread') return { malformed: true };
  const scopeId = safeStr(raw.scopeId, 160);
  const domain = normalizeDomainValue(raw.domain);
  const normNs = normalizeDomainValue(namespace);
  if (scopeId === undefined || domain === undefined || normNs === undefined || domain !== normNs) return { malformed: true };
  const out = { v: 1, scope: raw.scope, scopeId, domain };
  if (raw.scope === 'thread') {
    const threadId = safeStr(raw.threadId, 160);
    if (threadId === undefined) return { malformed: true };
    out.threadId = threadId;
  } else if (raw.threadId !== undefined) {
    return { malformed: true };
  }
  if (raw.deletedAt !== undefined) {
    if (!isSafeTime(raw.deletedAt) || !isSafeTime(deletionTime) || raw.deletedAt !== deletionTime) return { malformed: true };
    out.deletedAt = raw.deletedAt;
  }
  if (_localOriginBytes(out) > 1024) return { malformed: true };
  return { malformed: false, obj: out };
}

function _localParseOriginV1(raw, namespace, scopeBytes) {
  if (!isPlainObject(raw) || raw.v !== 1) return { malformed: true, dropped: [], hashPairStripped: false };
  if (Object.keys(raw).some((k) => !_LOCAL_ORIGIN_KEYS.has(k))) return { malformed: true, dropped: [], hashPairStripped: false };
  const domain = normalizeDomainValue(raw.domain);
  const normNs = normalizeDomainValue(namespace);
  if (domain === undefined || normNs === undefined || domain !== normNs) return { malformed: true, dropped: [], hashPairStripped: false };
  if (raw.targetType !== 'record' && raw.targetType !== 'detail') return { malformed: true, dropped: [], hashPairStripped: false };
  const out = { v: 1, targetType: raw.targetType, domain };
  const dropped = [];
  let hashPairStripped = false;
  const scalarSpecs = [
    ['threadId', 160], ['clientItemId', 256], ['operationId', 160], ['deleteRequestId', 256],
  ];
  for (const [field, max] of scalarSpecs) {
    if (raw[field] === undefined) continue;
    const value = safeStr(raw[field], max);
    if (value === undefined) dropped.push(field);
    else out[field] = value;
  }
  if (raw.reason !== undefined) {
    if (REASONS.includes(raw.reason)) out.reason = raw.reason;
    else dropped.push('reason');
  }
  if (raw.deletionEpoch !== undefined) {
    if (isSafeTime(raw.deletionEpoch)) out.deletionEpoch = raw.deletionEpoch;
    else dropped.push('deletionEpoch');
  }
  if (raw.actor !== undefined) {
    const actor = _localNormalizeActor(raw.actor);
    if (actor === null) dropped.push('actor');
    else out.actor = actor;
  }
  for (const [field, max] of [['sourceChunkIds', 64], ['batchIds', 32], ['requestIds', 16]]) {
    if (raw[field] === undefined) continue;
    if (!Array.isArray(raw[field]) || raw[field].length > max) {
      dropped.push(field);
      continue;
    }
    const kept = [];
    let hadInvalid = false;
    for (const entry of raw[field]) {
      if (typeof entry === 'string' && entry.length >= 1 && entry.length <= 256) kept.push(entry);
      else hadInvalid = true;
    }
    if (hadInvalid) dropped.push(field);
    out[field] = uniqSorted(kept);
  }
  if (raw.contentHash !== undefined || raw.hashKind !== undefined) {
    if (raw.contentHash !== undefined && raw.hashKind !== undefined
      && HASH_KINDS.includes(raw.hashKind) && isTypedHashFormat(raw.hashKind, raw.contentHash)) {
      out.contentHash = raw.contentHash;
      out.hashKind = raw.hashKind;
    } else {
      hashPairStripped = true;
    }
  }
  if (_localOriginBytes(out) > 2048) return { malformed: true, dropped: [], hashPairStripped: false };
  if (scopeBytes > 0 && scopeBytes + _localOriginBytes(out) > 3072) return { malformed: true, dropped: [], hashPairStripped: false };
  return { malformed: false, obj: out, dropped: uniqSorted(dropped), hashPairStripped };
}

export function parseAdditiveDeletion(data, namespace, deletionTime) {
  const d = isPlainObject(data) ? data : {};
  const hasScopeKey = Object.prototype.hasOwnProperty.call(d, 'deletionScopeV1');
  const hasOriginKey = Object.prototype.hasOwnProperty.call(d, 'deletionOriginV1');
  const ignoredVersionKeys = [];
  let malformedScope = false;
  let malformedOrigin = false;
  let deletionScopeV1;
  let deletionOriginV1;
  let originDroppedFields = [];
  let hashPairStripped = false;
  if (hasScopeKey) {
    const raw = d.deletionScopeV1;
    if (isPlainObject(raw) && raw.v === 1) {
      const parsed = _localParseScopeV1(raw, namespace, deletionTime);
      if (parsed.obj !== undefined) deletionScopeV1 = parsed.obj;
      else malformedScope = true;
    } else {
      ignoredVersionKeys.push('deletionScopeV1');
    }
  }
  if (hasOriginKey) {
    const raw = d.deletionOriginV1;
    if (isPlainObject(raw) && raw.v === 1) {
      const scopeBytes = deletionScopeV1 !== undefined ? _localOriginBytes(deletionScopeV1) : 0;
      const parsed = _localParseOriginV1(raw, namespace, scopeBytes);
      if (parsed.obj !== undefined) {
        deletionOriginV1 = parsed.obj;
        originDroppedFields = parsed.dropped;
        hashPairStripped = parsed.hashPairStripped;
      } else {
        malformedOrigin = true;
      }
    } else {
      ignoredVersionKeys.push('deletionOriginV1');
    }
  }
  let state = 'absent';
  if (deletionScopeV1 !== undefined || deletionOriginV1 !== undefined) state = 'ok';
  else if (ignoredVersionKeys.length > 0) state = 'ignored_version';
  else if (hasScopeKey || hasOriginKey) state = 'malformed_ignored';
  const out = {
    state,
    malformedScope,
    malformedOrigin,
    originDroppedFields: uniqSorted(originDroppedFields),
    hashPairStripped,
    ignoredVersionKeys: uniqSorted(ignoredVersionKeys),
  };
  if (deletionScopeV1 !== undefined) out.deletionScopeV1 = deletionScopeV1;
  if (deletionOriginV1 !== undefined) out.deletionOriginV1 = deletionOriginV1;
  return omitUndefinedKeys(out);
}

export function extractClientItemIdFromMetadata(metadata) {
  if (!isPlainObject(metadata)) return undefined;
  const values = [metadata.clientItemId, isPlainObject(metadata.idempotency) ? metadata.idempotency.clientItemId : undefined];
  for (const value of values) {
    const s = safeStr(value, 256);
    if (s !== undefined) return s;
  }
  return undefined;
}

function _localPushStrings(out, value, maxLen = 256) {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const s = safeStr(entry, maxLen);
      if (s !== undefined) out.push(s);
    }
  } else {
    const s = safeStr(value, maxLen);
    if (s !== undefined) out.push(s);
  }
}

function _localCollectChunks(out, container) {
  if (!isPlainObject(container)) return;
  _localPushStrings(out, container.sourceChunkId, 256);
  _localPushStrings(out, container.sourceChunkIds, 256);
  _localPushStrings(out, container.stagingChunkId, 256);
  _localPushStrings(out, container.stagingChunkIds, 256);
  for (const field of ['evidence', 'spans', 'evidenceRefs']) {
    if (!Array.isArray(container[field])) continue;
    for (const entry of container[field]) {
      if (isPlainObject(entry)) _localPushStrings(out, entry.sourceChunkId, 256);
    }
  }
  if (isPlainObject(container.detailRef)) _localPushStrings(out, container.detailRef.sourceChunkId, 256);
}

function _localNodeHash(n, content, meta, detail) {
  if (detail) {
    const text = typeof content.text === 'string' ? content.text
      : (typeof content.content === 'string' ? content.content : undefined);
    if (text !== undefined) return { hashKind: 'detail_text', contentHash: computeTypedHash('detail_text', text) };
  } else {
    const kind = typeof n.type === 'string' ? n.type : 'record';
    const hashContent = kind === 'observation' && isPlainObject(content) ? { content: content.content } : content;
    const input = { kind, content: hashContent };
    if (isSafeTime(n.validFrom)) input.validFrom = n.validFrom;
    const computed = computeTypedHash('record_semantic', input);
    if (computed !== undefined) return { hashKind: 'record_semantic', contentHash: computed };
  }
  if (HASH_KINDS.includes(meta.hashKind) && isTypedHashFormat(meta.hashKind, meta.contentHash)) {
    return { hashKind: meta.hashKind, contentHash: meta.contentHash };
  }
  return {};
}

export function collectNodeOrigin(node, hint) {
  const n = isPlainObject(node) ? node : {};
  const meta = isPlainObject(n.metadata) ? n.metadata : {};
  const prov = isPlainObject(meta.provenance) ? meta.provenance : {};
  const internal = isPlainObject(meta.internalObject) ? meta.internalObject : {};
  const idem = isPlainObject(meta.idempotency) ? meta.idempotency : {};
  const content = isPlainObject(n.content) ? n.content : {};
  const h = isPlainObject(hint) ? hint : {};
  const detail = n.type === 'detail_record' || internal.kind === 'detail_record';
  const batchIds = [];
  _localPushStrings(batchIds, isPlainObject(prov.extraction) ? prov.extraction.batchId : undefined, 256);
  _localPushStrings(batchIds, prov.batchId, 256);
  _localPushStrings(batchIds, meta.batchId, 256);
  _localPushStrings(batchIds, idem.batchId, 256);
  const requestIds = [];
  _localPushStrings(requestIds, idem.requestId, 256);
  _localPushStrings(requestIds, meta.requestId, 256);
  _localPushStrings(requestIds, prov.requestId, 256);
  const sourceChunkIds = [];
  _localCollectChunks(sourceChunkIds, prov);
  _localCollectChunks(sourceChunkIds, meta);
  const threadId = safeStr(content.threadId, 160)
    ?? safeStr(internal.threadId, 160)
    ?? safeStr(prov.threadId, 160)
    ?? safeStr(h.threadId, 160);
  const domain = normalizeDomainValue(n.namespace) ?? normalizeDomainValue(h.domain);
  const clientItemId = extractClientItemIdFromMetadata(meta) ?? safeStr(idem.clientItemId, 256);
  const id = safeStr(n.id, 256);
  const out = {
    domain,
    threadId,
    clientItemId,
    batchIds: uniqSorted(batchIds),
    requestIds: uniqSorted(requestIds),
    sourceChunkIds: uniqSorted(sourceChunkIds).slice(0, 128),
    createdAt: isSafeTime(n.createdAt) ? n.createdAt : undefined,
    explicit: h.explicit === true,
    b1: h.b1 === true || prov.evidenceVersion === 1,
  };
  if (detail) {
    out.detailId = id;
    const related = [];
    _localPushStrings(related, content.recordIds, 256);
    _localPushStrings(related, internal.recordIds, 256);
    out.relatedRecordIds = uniqSorted(related);
  } else if (id !== undefined) {
    out.recordId = id;
  }
  Object.assign(out, _localNodeHash(n, content, meta, detail));
  return omitUndefinedKeys(out);
}

export function normalizeOrigin(raw) {
  const r = isPlainObject(raw) ? raw : {};
  const batchIds = [];
  _localPushStrings(batchIds, r.batchIds, 256);
  _localPushStrings(batchIds, r.batchId, 256);
  const requestIds = [];
  _localPushStrings(requestIds, r.requestIds, 256);
  _localPushStrings(requestIds, r.requestId, 256);
  const sourceChunkIds = [];
  _localPushStrings(sourceChunkIds, r.sourceChunkIds, 256);
  _localPushStrings(sourceChunkIds, r.sourceChunkId, 256);
  const b1 = Boolean(r.b1 || r.isB1 || r.extraction || r.rebatch
    || r.sourceKind === 'b1_extraction' || r.sourceKind === 'rebatch');
  const out = {
    recordId: safeStr(r.recordId, 256),
    detailId: safeStr(r.detailId, 256),
    clientItemId: safeStr(r.clientItemId, 256),
    domain: normalizeDomainValue(r.domain),
    threadId: safeStr(r.threadId, 160),
    createdAt: isSafeTime(r.createdAt) ? r.createdAt : undefined,
    batchIds: uniqSorted(batchIds),
    requestIds: uniqSorted(requestIds),
    sourceChunkIds: uniqSorted(sourceChunkIds),
    b1,
    explicit: r.explicit === true,
  };
  if (HASH_KINDS.includes(r.hashKind) && isTypedHashFormat(r.hashKind, r.contentHash)) {
    out.contentHash = r.contentHash;
    out.hashKind = r.hashKind;
  }
  return omitUndefinedKeys(out);
}

export function entryClassOf(e) {
  if (!isPlainObject(e)) return 'invalid';
  if (e.scope === 'domain' || e.scope === 'thread') return 'scope';
  if (e.scope === 'record' || e.scope === 'detail') return 'narrow';
  if (e.scope === 'batch' || e.scope === 'request') return 'batch';
  if (_localHasNarrowIdentity(e)) return 'narrow';
  if (_localNonEmpty(e.batchIds) || safeStr(e.batchId, 256) !== undefined
    || _localNonEmpty(e.requestIds) || safeStr(e.requestId, 256) !== undefined) return 'batch';
  return 'narrow';
}

function _localNonEmpty(value) {
  if (typeof value === 'string') return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return false;
}

function _localHasNarrowIdentity(e) {
  return _localNonEmpty(e.targetRecordIds) || _localNonEmpty(e.targetDetailIds) || _localNonEmpty(e.targets)
    || safeStr(e.recordId, 256) !== undefined || safeStr(e.detailId, 256) !== undefined
    || safeStr(e.clientItemId, 256) !== undefined || _localNonEmpty(e.sourceChunkIds)
    || (Array.isArray(e.sourceChunkIds) && e.sourceChunkIds.length > 0);
}

export function normalizeEntryView(raw) {
  const r = isPlainObject(raw) ? raw : {};
  const cls = entryClassOf(r);
  const targetRecordIds = [];
  const targetDetailIds = [];
  _localPushStrings(targetRecordIds, r.targetRecordIds, 256);
  _localPushStrings(targetDetailIds, r.targetDetailIds, 256);
  _localPushStrings(targetRecordIds, r.recordId, 256);
  _localPushStrings(targetDetailIds, r.detailId, 256);
  const relatedRecordIds = [];
  _localPushStrings(relatedRecordIds, r.relatedRecordIds, 256);
  _localPushStrings(relatedRecordIds, r.recordIds, 256);
  const batchIds = [];
  _localPushStrings(batchIds, r.batchIds, 256);
  _localPushStrings(batchIds, r.batchId, 256);
  const requestIds = [];
  _localPushStrings(requestIds, r.requestIds, 256);
  _localPushStrings(requestIds, r.requestId, 256);
  const sourceChunkIds = [];
  _localPushStrings(sourceChunkIds, r.sourceChunkIds, 256);
  _localPushStrings(sourceChunkIds, r.sourceChunkId, 256);
  const targets = [];
  if (Array.isArray(r.targets)) {
    for (const t of r.targets) {
      if (!isPlainObject(t)) continue;
      const targetType = t.targetType === 'detail' ? 'detail' : (t.targetType === 'record' ? 'record' : undefined);
      const targetId = safeStr(t.targetId, 256) ?? safeStr(t.targetRecordId, 256) ?? safeStr(t.targetDetailId, 256);
      if (targetType === undefined || targetId === undefined) continue;
      const entry = { targetType, targetId };
      if (isPlainObject(t.origin)) entry.origin = normalizeOrigin(t.origin);
      targets.push(entry);
      if (targetType === 'record') targetRecordIds.push(targetId);
      else targetDetailIds.push(targetId);
    }
  }
  const out = {
    cls,
    scope: typeof r.scope === 'string' && SCOPES.includes(r.scope) ? r.scope : undefined,
    scopeId: safeStr(r.scopeId, 160),
    operationId: safeStr(r.operationId, 160),
    tombstoneId: safeStr(r.tombstoneId, 160),
    event: typeof r.event === 'string' ? r.event : undefined,
    state: r.state === 'pending_intent' || r.event === 'delete_intent' ? 'pending_intent' : 'committed',
    targetType: r.targetType === 'record' || r.targetType === 'detail' ? r.targetType : undefined,
    domain: normalizeDomainValue(r.domain),
    threadId: safeStr(r.threadId, 160),
    deletedAt: isSafeTime(r.deletedAt) ? r.deletedAt : undefined,
    requestedAt: isSafeTime(r.requestedAt) ? r.requestedAt : undefined,
    reason: REASONS.includes(r.reason) ? r.reason : undefined,
    originIncomplete: r.originIncomplete === true,
    recordId: safeStr(r.recordId, 256),
    detailId: safeStr(r.detailId, 256),
    clientItemId: safeStr(r.clientItemId, 256),
    targetRecordIds: uniqSorted(targetRecordIds),
    targetDetailIds: uniqSorted(targetDetailIds),
    relatedRecordIds: uniqSorted(relatedRecordIds),
    batchIds: uniqSorted(batchIds),
    requestIds: uniqSorted(requestIds),
    sourceChunkIds: uniqSorted(sourceChunkIds),
    seq: isSafeTime(r.seq) ? r.seq : undefined,
    targets,
  };
  if (HASH_KINDS.includes(r.hashKind) && isTypedHashFormat(r.hashKind, r.contentHash)) {
    out.contentHash = r.contentHash;
    out.hashKind = r.hashKind;
  }
  return omitUndefinedKeys(out);
}

function _localIntersects(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || b.length === 0) return false;
  const set = new Set(a);
  return b.some((entry) => set.has(entry));
}

export function freshExplicit(o) {
  if (!isPlainObject(o)) return false;
  return o.explicit === true && !o.b1 && Boolean(o.clientItemId)
    && Array.isArray(o.requestIds) && o.requestIds.length > 0 && !o.recordId && !o.detailId;
}

export function provenNewB1(o) {
  return Boolean(isPlainObject(o) && Array.isArray(o.batchIds) && o.batchIds.length > 0
    && Array.isArray(o.requestIds) && o.requestIds.length > 0
    && Array.isArray(o.sourceChunkIds) && o.sourceChunkIds.length > 0);
}

export function provenNewNonB1(o) {
  return Boolean(isPlainObject(o) && Array.isArray(o.requestIds) && o.requestIds.length > 0
    && ((Array.isArray(o.sourceChunkIds) && o.sourceChunkIds.length > 0)
      || (Array.isArray(o.batchIds) && o.batchIds.length > 0)));
}

function _localViewForMatch(e) {
  if (isPlainObject(e) && typeof e.cls === 'string' && Array.isArray(e.targetRecordIds) && Array.isArray(e.targetDetailIds)) return e;
  return normalizeEntryView(e);
}

export function matchEntryView(eView, rawOrigin) {
  if (!isPlainObject(eView) || !isPlainObject(rawOrigin)) return false;
  const e = _localViewForMatch(eView);
  const o = isPlainObject(rawOrigin.batchIds) && typeof rawOrigin.explicit === 'boolean' && Array.isArray(rawOrigin.requestIds)
    ? rawOrigin : normalizeOrigin(rawOrigin);
  if (e.cls === 'scope') {
    if (e.scope === 'domain') {
      if (!o.domain || o.domain !== e.domain) return false;
    } else if (e.scope === 'thread') {
      if (!e.threadId || !o.threadId || o.threadId !== e.threadId || !e.domain || o.domain !== e.domain) return false;
    } else {
      return false;
    }
    if (!isSafeTime(e.deletedAt) || !isSafeTime(o.createdAt)) return true;
    if (o.createdAt < e.deletedAt) return true;
    const fe = freshExplicit(o);
    if (o.createdAt === e.deletedAt) return !fe;
    if (fe) return false;
    return !(o.b1 ? provenNewB1(o) : provenNewNonB1(o));
  }
  if (e.cls === 'batch') {
    return _localIntersects(o.batchIds, e.batchIds) || _localIntersects(o.requestIds, e.requestIds);
  }
  if (o.recordId && Array.isArray(e.targetRecordIds) && e.targetRecordIds.includes(o.recordId)) return true;
  if (o.detailId && Array.isArray(e.targetDetailIds) && e.targetDetailIds.includes(o.detailId)) return true;
  if (o.clientItemId && e.clientItemId && o.clientItemId === e.clientItemId
    && (!e.domain || !o.domain || e.domain === o.domain)) return true;
  const distinctClient = Boolean(o.clientItemId && e.clientItemId && o.clientItemId !== e.clientItemId);
  return !distinctClient && _localIntersects(o.sourceChunkIds, e.sourceChunkIds);
}

export function createDeletionIndex() {
  return {
    byRecordId: new Map(),
    byDetailId: new Map(),
    byClientItemId: new Map(),
    bySourceChunkId: new Map(),
    byBatchId: new Map(),
    byRequestId: new Map(),
    byDomain: new Map(),
    byThreadId: new Map(),
    byQueryBatchId: new Map(),
    byQueryRequestId: new Map(),
    all: [],
  };
}

function _localIndexPush(map, key, view) {
  if (typeof key !== 'string' || key.length === 0) return;
  const bucket = map.get(key);
  if (bucket) bucket.push(view);
  else map.set(key, [view]);
}

export function foldViewIntoIndex(index, rawView) {
  const view = isPlainObject(rawView) && typeof rawView.cls === 'string' ? rawView : normalizeEntryView(rawView);
  index.all.push(view);
  if (view.cls === 'scope') {
    _localIndexPush(index.byDomain, view.domain, view);
    _localIndexPush(index.byThreadId, view.threadId, view);
    return index;
  }
  if (view.cls === 'batch') {
    for (const id of view.batchIds ?? []) _localIndexPush(index.byBatchId, id, view);
    for (const id of view.requestIds ?? []) _localIndexPush(index.byRequestId, id, view);
    for (const id of view.batchIds ?? []) _localIndexPush(index.byQueryBatchId, id, view);
    for (const id of view.requestIds ?? []) _localIndexPush(index.byQueryRequestId, id, view);
    return index;
  }
  if (view.cls !== 'narrow') return index;
  for (const id of view.targetRecordIds ?? []) _localIndexPush(index.byRecordId, id, view);
  for (const id of view.targetDetailIds ?? []) _localIndexPush(index.byDetailId, id, view);
  _localIndexPush(index.byClientItemId, view.clientItemId, view);
  for (const id of view.sourceChunkIds ?? []) _localIndexPush(index.bySourceChunkId, id, view);
  for (const id of view.batchIds ?? []) _localIndexPush(index.byQueryBatchId, id, view);
  for (const id of view.requestIds ?? []) _localIndexPush(index.byQueryRequestId, id, view);
  return index;
}

export function indexViews(views) {
  const index = createDeletionIndex();
  if (Array.isArray(views)) {
    for (const view of views) foldViewIntoIndex(index, view);
  }
  return index;
}

function _localGather(map, keys, out, seen) {
  if (!Array.isArray(keys)) return;
  for (const key of keys) {
    const bucket = map.get(key);
    if (!bucket) continue;
    for (const view of bucket) {
      if (seen.has(view)) continue;
      seen.add(view);
      out.push(view);
    }
  }
}

export function collectNarrowBatchCandidates(index, rawOrigin, externalTombstoneViews) {
  const o = isPlainObject(rawOrigin) && Array.isArray(rawOrigin.batchIds) ? rawOrigin : normalizeOrigin(rawOrigin);
  const out = [];
  const seen = new Set();
  if (index) {
    _localGather(index.byRecordId, o.recordId ? [o.recordId] : [], out, seen);
    _localGather(index.byDetailId, o.detailId ? [o.detailId] : [], out, seen);
    _localGather(index.byClientItemId, o.clientItemId ? [o.clientItemId] : [], out, seen);
    _localGather(index.bySourceChunkId, o.sourceChunkIds ?? [], out, seen);
    _localGather(index.byBatchId, o.batchIds ?? [], out, seen);
    _localGather(index.byRequestId, o.requestIds ?? [], out, seen);
  }
  if (Array.isArray(externalTombstoneViews)) {
    for (const rawView of externalTombstoneViews) {
      const view = isPlainObject(rawView) && typeof rawView.cls === 'string' ? rawView : normalizeEntryView(rawView);
      if (view.cls !== 'narrow' && view.cls !== 'batch') continue;
      if (seen.has(view)) continue;
      seen.add(view);
      out.push(view);
    }
  }
  return out;
}

export function collectScopeCandidates(index, rawOrigin) {
  const o = isPlainObject(rawOrigin) && Array.isArray(rawOrigin.batchIds) ? rawOrigin : normalizeOrigin(rawOrigin);
  const out = [];
  const seen = new Set();
  if (!index) return out;
  _localGather(index.byDomain, o.domain ? [o.domain] : [], out, seen);
  _localGather(index.byThreadId, o.threadId ? [o.threadId] : [], out, seen);
  return out.filter((view) => view.cls === 'scope');
}

function _localSortCandidates(candidates) {
  const rank = (view) => (view.state === 'pending_intent' ? 1 : 0);
  return [...candidates].sort((a, b) => {
    const dr = rank(a) - rank(b);
    if (dr !== 0) return dr;
    const sa = isSafeTime(a.seq) ? a.seq : 0;
    const sb = isSafeTime(b.seq) ? b.seq : 0;
    if (sa !== sb) return sa - sb;
    return _localUtf8Compare(a.tombstoneId ?? '', b.tombstoneId ?? '');
  });
}

function _localBlockResult(state, matchedClass, matched, code = 'deleted_tombstone_prevents_resurrection') {
  return omitUndefinedKeys({
    action: 'block',
    code,
    httpStatus: 409,
    state,
    matchedClass,
    tombstoneId: matched?.tombstoneId,
    operationId: matched?.operationId,
    matched: matched ?? undefined,
  });
}

export function evaluateDeletion(index, rawOrigin, guardCtx = {}) {
  const o = isPlainObject(rawOrigin) && Array.isArray(rawOrigin.batchIds) ? rawOrigin : normalizeOrigin(rawOrigin);
  const g = isPlainObject(guardCtx) ? guardCtx : {};
  const ledgerState = typeof g.ledgerState === 'string' ? g.ledgerState : 'healthy';
  if (ledgerState === 'unavailable') {
    return omitUndefinedKeys({
      action: 'unavailable',
      code: 'deletion_ledger_unavailable',
      httpStatus: 503,
      state: 'unavailable',
      ledgerState: 'unavailable',
      retryable: true,
    });
  }
  if (g.parentRecordDeleted === true) return _localBlockResult('committed', 'parent', undefined);
  const narrowBatch = _localSortCandidates(collectNarrowBatchCandidates(index, o, g.externalTombstoneViews));
  for (const view of narrowBatch) {
    if (!matchEntryView(view, o)) continue;
    const state = view.state === 'pending_intent' ? 'pending_intent' : 'committed';
    return _localBlockResult(state, view.cls === 'batch' ? 'batch' : 'narrow', view);
  }
  const nsMap = isPlainObject(g.incompleteNs) ? g.incompleteNs
    : (isPlainObject(g.incompleteNamespaces) ? g.incompleteNamespaces : null);
  const incompleteActive = Boolean(nsMap && Object.keys(nsMap).length > 0);
  const ns = o.domain && nsMap ? nsMap[o.domain] : undefined;
  if (incompleteActive) {
    if (!o.domain || !isPlainObject(ns)) {
      return _localBlockResult('incomplete_unproven', 'incomplete', undefined, 'scope_guard_incomplete');
    }
    if (trustedFreshInIncomplete(o, ns, { proof: g.proof, mode: g.mode, guardCtx: g })) {
      return omitUndefinedKeys({
        action: 'allow',
        code: 'proven_fresh_in_incomplete',
        state: 'proven_fresh',
        ledgerState: 'incomplete_scope_guard',
      });
    }
    return _localBlockResult('incomplete_unproven', 'incomplete', undefined, 'scope_guard_incomplete');
  }
  const scopeCandidates = _localSortCandidates(collectScopeCandidates(index, o));
  for (const view of scopeCandidates) {
    if (!matchEntryView(view, o)) continue;
    const state = view.state === 'pending_intent' ? 'pending_intent' : 'committed';
    return _localBlockResult(state, 'scope', view);
  }
  return omitUndefinedKeys({ action: 'allow', code: 'allow', state: 'none', ledgerState });
}

function _localValidMarkedClock(clock) {
  if (!isPlainObject(clock)) return false;
  const keys = Object.keys(clock);
  if (keys.length === 0) return false;
  for (const key of keys) {
    if (key.length === 0 || key === 'legacy') return false;
    if (!isSafeTime(clock[key])) return false;
  }
  return true;
}

export function trustedFreshInIncomplete(rawOrigin, ns, ctx = {}) {
  const o = isPlainObject(rawOrigin) && Array.isArray(rawOrigin.batchIds) ? rawOrigin : normalizeOrigin(rawOrigin);
  if (!isPlainObject(ns)) return false;
  const since = isSafeTime(ns.since) ? ns.since : undefined;
  if (since === undefined) return false;
  const c = isPlainObject(ctx) ? ctx : {};
  const proof = isPlainObject(c.proof) ? c.proof : c;
  const mode = proof.mode === 'sync_event' || c.mode === 'sync_event' ? 'sync_event' : 'http';
  if (mode === 'http') {
    if (proof.isReplay !== false) return false;
    if (!o.clientItemId || !Array.isArray(o.requestIds) || o.requestIds.length === 0) return false;
    if (!isSafeTime(proof.serverFirstSeenAt) || proof.serverFirstSeenAt < since) return false;
    if (o.b1 && (!isSafeTime(proof.stagingReceivedAt) || proof.stagingReceivedAt < since)) return false;
    return true;
  }
  if (proof.signatureVerified !== true || proof.eventAlreadyHeld !== false) return false;
  if (typeof proof.eventAuthor !== 'string' || proof.eventAuthor.length === 0 || proof.eventAuthor === 'legacy') return false;
  if (!_localValidMarkedClock(ns.markedClock)) return false;
  const vc = proof.eventVectorClock;
  if (!isPlainObject(vc)) return false;
  const author = proof.eventAuthor;
  const marked = ns.markedClock;
  const counter = vc[author];
  if (!isSafeInt(counter) || counter < 1) return false;
  for (const key of Object.keys(marked)) {
    if (!isSafeInt(vc[key]) || vc[key] < marked[key]) return false;
  }
  if (Object.prototype.hasOwnProperty.call(marked, author)) {
    if (!(counter > marked[author])) return false;
  } else if (!(counter > 0)) {
    return false;
  }
  if (!o.clientItemId) return false;
  const kind = proof.eventKind;
  if (kind === 'node_created') {
    if (proof.targetExistedLocally !== false || proof.clientItemSeenBefore !== false) return false;
  } else if (kind === 'node_updated') {
    if (proof.targetExistedLocally !== true || proof.targetLocalDeleted !== false
      || proof.causalNewerThanLocal !== true || proof.clientItemMatchesLocalLive !== true) return false;
  } else {
    return false;
  }
  if (proof.isDetail === true && proof.allParentsLive !== true) return false;
  return true;
}

export function routeDecision(evaluation, surface = 'http_write') {
  const e = isPlainObject(evaluation) ? evaluation : {};
  const unavailable = e.action === 'unavailable' || e.code === 'deletion_ledger_unavailable';
  const block = e.action === 'block';
  const pending = e.state === 'pending_intent';
  const scopeIncomplete = e.code === 'scope_guard_incomplete';
  if (surface === 'http_write') {
    if (unavailable) return { outcome: 'http_unavailable', httpStatus: 503, status: 503, code: 'deletion_ledger_unavailable', writesGraph: false, recordsReceipt: false, retryable: true };
    if (block) return { outcome: 'http_block', httpStatus: 409, status: 409, code: e.code, state: e.state, writesGraph: false, recordsReceipt: false };
    return { outcome: 'http_allow', httpStatus: 200, status: 200, code: e.code ?? 'allow', writesGraph: true, recordsReceipt: true };
  }
  if (surface === 'http_checkpoint') {
    if (unavailable) return { outcome: 'http_unavailable', httpStatus: 503, status: 503, code: 'deletion_ledger_unavailable', writesGraph: false, recordsReceipt: false };
    if (block) {
      if (!scopeIncomplete && e.matchedClass !== 'parent' && e.matchedClass !== 'scope'
        && (e.matchedClass === 'narrow' || e.matchedClass === 'batch')) {
        return { outcome: 'http_checkpoint_skip_id_guard', httpStatus: null, writesGraph: false, recordsReceipt: false, nativeCasOr404: true };
      }
      return { outcome: 'http_block', httpStatus: 409, status: 409, code: e.code, state: e.state, writesGraph: false, recordsReceipt: false };
    }
    return { outcome: 'http_checkpoint_allow', httpStatus: 200, status: 200, nativeCasOr404: true, writesGraph: true, recordsReceipt: true };
  }
  if (surface === 'sync_event') {
    if (unavailable) {
      return { outcome: 'sync_throw_retryable', acksEvent: false, writesGraph: false, advancesClock: false, retryable: true, reason: 'deletion_ledger_unavailable' };
    }
    if (block) {
      if (pending) {
        return { outcome: 'sync_throw_retryable', acksEvent: false, writesGraph: false, advancesClock: false, retryable: true, reason: 'deletion_intent_pending' };
      }
      return {
        outcome: 'sync_stale_exactEvents_conflict', acksEvent: true, writesGraph: false, advancesClock: true,
        emitsConflict: true, commitsExactEventsOnly: true, code: e.code, state: e.state,
      };
    }
    return { outcome: 'sync_apply', acksEvent: true, writesGraph: true, advancesClock: true, emitsConflict: false, commitsExactEventsOnly: false };
  }
  if (surface === 'sync_snapshot_live') {
    if (unavailable) {
      return { outcome: 'snapshot_abort_throw', mergesLocalSnapshotClocks: false, sendsSnapshotAppliedTrue: false, advancesScopeGuardWatermark: false, reason: 'deletion_ledger_unavailable' };
    }
    if (block) {
      if (pending) {
        return { outcome: 'snapshot_abort_throw', mergesLocalSnapshotClocks: false, sendsSnapshotAppliedTrue: false, advancesScopeGuardWatermark: false, reason: 'deletion_intent_pending' };
      }
      return {
        outcome: 'snapshot_skip_conflict', writesProjectedPut: false, countsInAppliedBatch: false,
        abortSnapshot: false, emitsConflict: true, advancesScopeGuardWatermark: false,
      };
    }
    return {
      outcome: 'snapshot_put', writesProjectedPut: true, countsInAppliedBatch: true,
      abortSnapshot: false, emitsConflict: false, advancesScopeGuardWatermark: false,
    };
  }
  throw new Error(`routeDecision unknown surface: ${surface}`);
}

export function isRecordTargetDeleted(index, recordId, guardCtx = {}) {
  const targetId = safeStr(recordId, 256);
  if (targetId === undefined) return false;
  const g = isPlainObject(guardCtx) ? guardCtx : {};
  const o = normalizeOrigin({ recordId: targetId, domain: g.domain });
  const candidates = _localSortCandidates(collectNarrowBatchCandidates(index, o, g.externalTombstoneViews));
  return candidates.some((view) => view.cls === 'narrow' && matchEntryView(view, o));
}

export function classifyBatchMatch(index, batchOrigin, items, guardCtx = {}) {
  const bo = normalizeOrigin(batchOrigin);
  const list = Array.isArray(items) ? items : [];
  const removed = [];
  const kept = [];
  for (const rawItem of list) {
    const item = isPlainObject(rawItem) ? rawItem : {};
    const originInput = isPlainObject(item.origin) ? item.origin : item;
    const detailLike = item.targetType === 'detail' || safeStr(item.detailId, 256) !== undefined;
    let parentsDead = true;
    if (detailLike && Array.isArray(item.parentRecordIds)) {
      parentsDead = item.parentRecordIds.length === 0
        || item.parentRecordIds.every((pid) => isRecordTargetDeleted(index, pid, guardCtx));
    }
    const evaluation = evaluateDeletion(index, originInput, guardCtx);
    const isRemoved = evaluation.action === 'block' && evaluation.state === 'committed' && parentsDead;
    if (isRemoved) removed.push(rawItem);
    else kept.push(rawItem);
  }
  let batchPrimaryHit = false;
  if (index) {
    const seen = new Set();
    const buckets = [];
    for (const id of bo.batchIds ?? []) {
      for (const view of index.byBatchId.get(id) ?? []) if (!seen.has(view)) { seen.add(view); buckets.push(view); }
    }
    for (const id of bo.requestIds ?? []) {
      for (const view of index.byRequestId.get(id) ?? []) if (!seen.has(view)) { seen.add(view); buckets.push(view); }
    }
    batchPrimaryHit = buckets.some((view) => view.cls === 'batch' && matchEntryView(view, bo));
  }
  const wholeBatch = batchPrimaryHit || (list.length > 0 && removed.length === list.length);
  const action = (wholeBatch || kept.length === 0) ? 'settled' : (removed.length > 0 ? 'rebatch' : 'allow');
  return { action, wholeBatch, batchPrimaryHit, removed, kept };
}

export function tombstoneIdForTarget(operationId, targetType, targetId) {
  const op = safeStr(operationId, 160);
  const type = targetType === 'detail' ? 'detail' : (targetType === 'record' ? 'record' : undefined);
  const id = safeStr(targetId, 256);
  if (op === undefined || type === undefined || id === undefined) return undefined;
  return `tmb_n_${sha256Hex(canonicalJsonStrict({ v: 1, kind: 'target', operationId: op, targetType: type, targetId: id })).slice(0, 40)}`;
}

export function scopeTombstoneIdFor(scopeId, scope, domain, threadId) {
  const sid = safeStr(scopeId, 160);
  const sc = scope === 'domain' || scope === 'thread' ? scope : undefined;
  const dom = normalizeDomainValue(domain);
  if (sid === undefined || sc === undefined || dom === undefined) return undefined;
  const tid = sc === 'thread' ? safeStr(threadId, 160) : undefined;
  if (sc === 'thread' && tid === undefined) return undefined;
  const input = { v: 1, kind: 'scope', scopeId: sid, scope: sc, domain: dom };
  if (tid !== undefined) input.threadId = tid;
  return `tmb_s_${sha256Hex(canonicalJsonStrict(input)).slice(0, 40)}`;
}

function _localResolvedSets(resolved) {
  const tombstones = new Set();
  const targetKeys = new Set();
  if (resolved instanceof Set) {
    for (const v of resolved) if (typeof v === 'string') tombstones.add(v);
  } else if (Array.isArray(resolved)) {
    for (const v of resolved) if (typeof v === 'string') tombstones.add(v);
  } else if (isPlainObject(resolved)) {
    for (const field of ['tombstoneIds', 'committedTombstoneIds']) {
      if (Array.isArray(resolved[field])) for (const v of resolved[field]) if (typeof v === 'string') tombstones.add(v);
    }
    for (const field of ['targetKeys', 'committedTargetKeys']) {
      if (Array.isArray(resolved[field])) for (const v of resolved[field]) if (typeof v === 'string') targetKeys.add(v);
    }
  }
  return { tombstones, targetKeys };
}

export function pendingViewsForIntent(intent, resolved = {}) {
  if (!isPlainObject(intent)) return [];
  if (intent.event === 'aborted' || intent.event === 'committed') return [];
  const operationId = safeStr(intent.operationId, 160);
  if (operationId === undefined) return [];
  const requestedAt = isSafeTime(intent.requestedAt) ? intent.requestedAt : undefined;
  if (requestedAt === undefined) return [];
  const { tombstones, targetKeys } = _localResolvedSets(resolved);
  const views = [];
  const base = {
    operationId,
    event: 'delete_intent',
    state: 'pending_intent',
    requestedAt,
    deletedAt: requestedAt,
    domain: normalizeDomainValue(intent.domain),
    threadId: safeStr(intent.threadId, 160),
  };
  if (intent.scope === 'domain' || intent.scope === 'thread') {
    const scopeId = safeStr(intent.scopeId, 160) ?? operationId;
    const tombstoneId = scopeTombstoneIdFor(scopeId, intent.scope, intent.domain, intent.threadId);
    if (tombstoneId !== undefined && !tombstones.has(tombstoneId)) {
      views.push(omitUndefinedKeys({
        ...base,
        cls: 'scope',
        scope: intent.scope,
        scopeId,
        tombstoneId,
        targetRecordIds: [],
        targetDetailIds: [],
        relatedRecordIds: [],
        batchIds: [],
        requestIds: [],
        sourceChunkIds: [],
      }));
    }
  }
  const targets = Array.isArray(intent.targets) ? intent.targets : [];
  for (const target of targets) {
    if (!isPlainObject(target)) continue;
    const targetType = target.targetType === 'detail' ? 'detail' : (target.targetType === 'record' ? 'record' : undefined);
    const targetId = safeStr(target.targetId, 256);
    if (targetType === undefined || targetId === undefined) continue;
    const tombstoneId = tombstoneIdForTarget(operationId, targetType, targetId);
    if (tombstoneId === undefined) continue;
    if (targetKeys.has(`${targetType}:${targetId}`) || tombstones.has(tombstoneId)) continue;
    const origin = normalizeOrigin(isPlainObject(target.origin) ? target.origin : {});
    const view = {
      ...base,
      cls: 'narrow',
      scope: targetType,
      targetType,
      tombstoneId,
      domain: origin.domain ?? base.domain,
      threadId: origin.threadId ?? base.threadId,
      clientItemId: origin.clientItemId,
      targetRecordIds: targetType === 'record' ? [targetId] : [],
      targetDetailIds: targetType === 'detail' ? [targetId] : [],
      relatedRecordIds: [],
      batchIds: origin.batchIds ?? [],
      requestIds: origin.requestIds ?? [],
      sourceChunkIds: origin.sourceChunkIds ?? [],
      contentHash: origin.contentHash,
      hashKind: origin.hashKind,
    };
    if (targetType === 'record') view.recordId = targetId;
    else view.detailId = targetId;
    views.push(omitUndefinedKeys(view));
  }
  return views;
}

function _localValidationError(message) {
  const error = new Error(message);
  error.status = 422;
  error.httpStatus = 422;
  error.code = 'validation_failed';
  return error;
}

function _localValidateStringArray(value, field) {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw _localValidationError(`${field} must be an array`);
  if (value.length > 100) throw _localValidationError(`${field} exceeds 100`);
  for (const entry of value) if (typeof entry !== 'string' || entry.length === 0) throw _localValidationError(`${field} entries must be non-empty strings`);
}

export function encodeCursor(offset) {
  if (!isSafeTime(offset)) throw _localValidationError('offset invalid');
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || cursor.length === 0 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw _localValidationError('cursor invalid');
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw _localValidationError('cursor invalid');
  }
  if (!isPlainObject(parsed) || !isSafeTime(parsed.o)) throw _localValidationError('cursor invalid');
  return parsed.o;
}

export function filterViewsByQuery(views, query) {
  const q = isPlainObject(query) ? query : {};
  if (q.scope !== undefined && !SCOPES.includes(q.scope)) throw _localValidationError('scope invalid');
  for (const field of ['domain', 'threadId', 'recordId', 'detailId', 'batchId', 'requestId', 'sourceChunkId']) {
    if (q[field] !== undefined && (typeof q[field] !== 'string' || q[field].length === 0)) throw _localValidationError(`${field} invalid`);
  }
  for (const field of ['recordIds', 'detailIds', 'clientItemIds', 'batchIds', 'requestIds', 'sourceChunkIds']) {
    _localValidateStringArray(q[field], field);
  }
  if (q.since !== undefined && !isSafeTime(q.since)) throw _localValidationError('since invalid');
  if (q.onlyContentHash !== undefined && q.onlyContentHash !== true && typeof q.onlyContentHash !== 'string') {
    throw _localValidationError('onlyContentHash invalid');
  }
  const list = Array.isArray(views) ? views : [];
  return list.filter((rawView) => {
    const view = isPlainObject(rawView) && typeof rawView.cls === 'string' ? rawView : normalizeEntryView(rawView);
    if (q.scope !== undefined && view.scope !== q.scope) return false;
    if (q.domain !== undefined && view.domain !== q.domain) return false;
    if (q.threadId !== undefined && view.threadId !== q.threadId) return false;
    if (q.recordId !== undefined && !(view.targetRecordIds ?? []).includes(q.recordId)) return false;
    if (q.detailId !== undefined && !(view.targetDetailIds ?? []).includes(q.detailId)) return false;
    if (q.batchId !== undefined && !(view.batchIds ?? []).includes(q.batchId)) return false;
    if (q.requestId !== undefined && !(view.requestIds ?? []).includes(q.requestId)) return false;
    if (q.sourceChunkId !== undefined && !(view.sourceChunkIds ?? []).includes(q.sourceChunkId)) return false;
    if (q.recordIds && !_localIntersects(q.recordIds, view.targetRecordIds ?? [])) return false;
    if (q.detailIds && !_localIntersects(q.detailIds, view.targetDetailIds ?? [])) return false;
    if (q.clientItemIds && !q.clientItemIds.includes(view.clientItemId)) return false;
    if (q.batchIds && !_localIntersects(q.batchIds, view.batchIds ?? [])) return false;
    if (q.requestIds && !_localIntersects(q.requestIds, view.requestIds ?? [])) return false;
    if (q.sourceChunkIds && !_localIntersects(q.sourceChunkIds, view.sourceChunkIds ?? [])) return false;
    if (q.since !== undefined) {
      const at = isSafeTime(view.deletedAt) ? view.deletedAt : view.requestedAt;
      if (!isSafeTime(at) || at < q.since) return false;
    }
    if (q.onlyContentHash !== undefined) {
      if (typeof view.contentHash !== 'string') return false;
      if (q.onlyContentHash !== true && view.contentHash !== q.onlyContentHash) return false;
    }
    return true;
  });
}

export function compareViews(a, b) {
  const ad = isSafeTime(a?.deletedAt) ? a.deletedAt : 0;
  const bd = isSafeTime(b?.deletedAt) ? b.deletedAt : 0;
  if (ad !== bd) return bd - ad;
  const as = isSafeTime(a?.seq) ? a.seq : 0;
  const bs = isSafeTime(b?.seq) ? b.seq : 0;
  if (as !== bs) return bs - as;
  const tc = _localUtf8Compare(a?.tombstoneId ?? '', b?.tombstoneId ?? '');
  if (tc !== 0) return tc;
  return _localUtf8Compare(a?.state ?? '', b?.state ?? '');
}

function _localStateOut(ledgerState) {
  if (ledgerState === 'incomplete' || ledgerState === 'incomplete_scope_guard') return 'incomplete_scope_guard';
  if (ledgerState === 'origin_incomplete') return 'origin_incomplete';
  if (ledgerState === 'unavailable') return 'unavailable';
  return 'healthy';
}

function _localQueryGuardCheck(q, c, stateOut) {
  if (!Array.isArray(q.items) || q.items.length > 100 || q.items.some((item) => !isPlainObject(item))) {
    throw _localValidationError('items invalid');
  }
  if (stateOut === 'unavailable') {
    return {
      httpStatus: 503, status: 'unavailable', code: 'deletion_ledger_unavailable', mode: 'guard_check',
      ledgerState: 'unavailable', decisions: [], matches: [], committed: [], pendingIntents: [],
      blocked: true, retryable: true,
    };
  }
  const index = c.index && c.index.all ? c.index : indexViews(c.views ?? []);
  const guardCtx = { ...(isPlainObject(c.guardCtx) ? c.guardCtx : {}), ledgerState: stateOut };
  const decisions = q.items.map((item) => {
    const evaluation = evaluateDeletion(index, item, guardCtx);
    return {
      allow: evaluation.action === 'allow',
      code: evaluation.code ?? 'none',
      state: evaluation.state ?? evaluation.action,
    };
  });
  return {
    httpStatus: 200, status: 'ok', mode: 'guard_check', ledgerState: stateOut,
    decisions, matches: [], committed: [], pendingIntents: [],
  };
}

function _localQueryList(q, c, stateOut) {
  if (q.limit !== undefined && (!isSafeInt(q.limit) || q.limit < 1)) throw _localValidationError('limit invalid');
  let limit = q.limit === undefined ? 50 : q.limit;
  if (limit > 200) limit = 200;
  let offset = 0;
  if (q.offset !== undefined) {
    if (!isSafeTime(q.offset)) throw _localValidationError('offset invalid');
    offset = q.offset;
  }
  if (q.cursor !== undefined) offset = decodeCursor(q.cursor);
  if (q.since !== undefined && !isSafeTime(q.since)) throw _localValidationError('since invalid');
  if (stateOut !== 'healthy') {
    const out = {
      httpStatus: 200, status: 'unavailable', mode: 'list', ledgerState: stateOut,
      matches: [], committed: [], pendingIntents: [], blocked: true, hasMore: false, nextOffset: null, nextCursor: null,
    };
    if (stateOut === 'unavailable') out.code = 'deletion_ledger_unavailable';
    if (q.onlyContentHash !== undefined) out.contentHashCandidates = [];
    return out;
  }
  const allViews = Array.isArray(c.views) ? c.views.map((v) => (isPlainObject(v) && typeof v.cls === 'string' ? v : normalizeEntryView(v))) : [];
  const filtered = filterViewsByQuery(allViews, q).slice().sort(compareViews);
  const pendingFromViews = filtered.filter((view) => view.state === 'pending_intent');
  const committedAll = filtered.filter((view) => view.state !== 'pending_intent');
  const pendingExtra = Array.isArray(c.pendingIntents)
    ? c.pendingIntents.map((v) => (isPlainObject(v) && typeof v.cls === 'string' ? v : normalizeEntryView(v)))
    : [];
  const seenPending = new Set(pendingFromViews.map((v) => `${v.operationId ?? ''}|${v.tombstoneId ?? ''}`));
  const pendingIntents = [
    ...pendingFromViews,
    ...pendingExtra.filter((v) => !seenPending.has(`${v.operationId ?? ''}|${v.tombstoneId ?? ''}`)),
  ];
  const base = {
    httpStatus: 200, status: 'ok', mode: 'list', ledgerState: 'healthy',
    pendingIntents,
  };
  if (q.onlyContentHash !== undefined) {
    return {
      ...base, matches: [], committed: [], contentHashCandidates: committedAll,
      hasMore: false, nextOffset: null, nextCursor: null,
    };
  }
  const page = committedAll.slice(offset, offset + limit);
  const hasMore = offset + limit < committedAll.length;
  return {
    ...base,
    matches: page,
    committed: page,
    hasMore,
    nextOffset: hasMore ? offset + limit : null,
    nextCursor: hasMore ? encodeCursor(offset + limit) : null,
  };
}

export function queryDeletionService(query, ctx = {}) {
  const q = isPlainObject(query) ? query : {};
  const c = isPlainObject(ctx) ? ctx : {};
  const rawState = typeof c.ledgerState === 'string' ? c.ledgerState : 'healthy';
  const stateOut = _localStateOut(rawState);
  if (Object.prototype.hasOwnProperty.call(q, 'items')) return _localQueryGuardCheck(q, c, stateOut);
  return _localQueryList(q, c, stateOut);
}

export function validateWindowObservation(obs, expectedEpoch) {
  const fields = [
    'nonTerminalBatch', 'activeOutbox', 'activeStagingRefs', 'inFlightWrites', 'reconcileQueue',
    'activeOrUnreclaimedPins', 'knownPeerCount', 'unclosedPeerCount', 'daemonEpoch',
  ];
  if (!isPlainObject(obs)) return { ok: false, blockedReason: 'observation_invalid', blockingFields: [] };
  for (const field of fields) {
    if (!isSafeTime(obs[field])) return { ok: false, blockedReason: 'observation_invalid', blockingFields: [] };
  }
  if (expectedEpoch !== undefined && (!isSafeTime(expectedEpoch) || obs.daemonEpoch !== expectedEpoch)) {
    return { ok: false, blockedReason: 'epoch_mismatch', blockingFields: [] };
  }
  const blocking = [
    'nonTerminalBatch', 'activeOutbox', 'activeStagingRefs', 'inFlightWrites', 'reconcileQueue',
    'activeOrUnreclaimedPins', 'unclosedPeerCount',
  ];
  const blockingFields = blocking.filter((field) => obs[field] > 0);
  if (blockingFields.length > 0) return { ok: false, blockedReason: 'window_open', blockingFields };
  return { ok: true, blockedReason: null, blockingFields: [] };
}

export function isB1AttestationPayload(payload) {
  if (!isPlainObject(payload)) return false;
  if (payload.evidenceVersion === 1) return true;
  return isPlainObject(payload.provenance) && payload.provenance.evidenceVersion === 1;
}

export function maxClock(a, b) {
  const out = {};
  for (const [label, value] of [['a', a], ['b', b]]) {
    if (value === null || value === undefined) continue;
    if (!isPlainObject(value)) throw Object.assign(new Error(`maxClock invalid (${label})`), { code: 'deletion_ledger_unavailable' });
    for (const key of Object.keys(value)) {
      if (key.length === 0 || !isSafeTime(value[key])) {
        throw Object.assign(new Error(`maxClock invalid component (${label}:${key})`), { code: 'deletion_ledger_unavailable' });
      }
    }
  }
  const merge = (src) => {
    if (!isPlainObject(src)) return;
    for (const key of Object.keys(src)) {
      const cur = out[key];
      out[key] = cur === undefined || src[key] > cur ? src[key] : cur;
    }
  };
  merge(a);
  merge(b);
  return out;
}

export function isPlainClock(value) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  for (const key of keys) {
    if (key.length === 0 || key === 'legacy') return false;
    if (!isSafeTime(value[key])) return false;
  }
  return true;
}

export function scopeWatermarkCoversEvent(state, event) {
  if (!isPlainObject(state) || !isPlainObject(event)) return false;
  const wm = isPlainObject(state.scopeGuardWatermark) ? state.scopeGuardWatermark : state;
  const domain = normalizeDomainValue(event.namespace);
  const clock = event.vectorClock;
  if (!domain || !isPlainObject(clock)) return false;
  const keys = Object.keys(clock);
  if (keys.length === 0) return false;
  for (const key of keys) {
    if (key.length === 0 || !isSafeTime(clock[key])) return false;
  }
  const domainWm = isPlainObject(wm) && isPlainObject(wm[domain]) ? wm[domain] : null;
  if (!domainWm) return false;
  for (const key of keys) {
    if (!isSafeTime(domainWm[key]) || domainWm[key] < clock[key]) return false;
  }
  return true;
}

export function encodeMalScopeItem(domain, data, event) {
  const d = isPlainObject(data) ? data : {};
  const raw = isPlainObject(d.deletionScopeV1) ? d.deletionScopeV1 : null;
  let scope = 'domain';
  let threadId;
  if (raw && raw.scope === 'thread' && safeStr(raw.threadId, 160) !== undefined) {
    scope = 'thread';
    threadId = raw.threadId;
  }
  const deletedAt = isSafeTime(d.deletionTime) ? d.deletionTime : 0;
  const ev = isPlainObject(event) ? event : {};
  let evKey = safeStr(ev.id, 256);
  if (evKey === undefined) {
    evKey = sha256Hex(JSON.stringify({
      author: ev.author ?? null,
      namespace: domain,
      nodeId: d.nodeId ?? null,
      deletionTime: d.deletionTime ?? null,
    }));
  }
  const obj = omitUndefinedKeys({ domain, scope, threadId, deletedAt, ev: evKey });
  return `malscope:${canonicalJsonStrict(obj)}`;
}

export function parseMalScopeItem(id) {
  if (typeof id !== 'string' || !id.startsWith('malscope:')) return null;
  let obj;
  try {
    obj = JSON.parse(id.slice('malscope:'.length));
  } catch {
    return null;
  }
  if (!isPlainObject(obj)) return null;
  const allowed = new Set(['domain', 'scope', 'threadId', 'deletedAt', 'ev']);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  if (safeStr(obj.domain, 256) === undefined || safeStr(obj.ev, 256) === undefined) return null;
  if (!isSafeTime(obj.deletedAt)) return null;
  if (obj.scope === 'thread') {
    if (safeStr(obj.threadId, 160) === undefined) return null;
  } else if (obj.scope === 'domain') {
    if (obj.threadId !== undefined) return null;
  } else {
    return null;
  }
  return omitUndefinedKeys({ domain: obj.domain, scope: obj.scope, threadId: obj.threadId, deletedAt: obj.deletedAt, ev: obj.ev });
}

export function encodeV1ScopePlaceholder(scope, domain, threadId, deletedAt) {
  const sc = scope === 'domain' || scope === 'thread' ? scope : undefined;
  const dom = normalizeDomainValue(domain);
  if (sc === undefined || dom === undefined || !isSafeTime(deletedAt)) return null;
  const obj = { scope: sc, domain: dom };
  if (sc === 'thread') {
    if (safeStr(threadId, 160) === undefined) return null;
    obj.threadId = threadId;
  } else if (threadId !== undefined) {
    return null;
  }
  obj.deletedAt = deletedAt;
  return `v1scope:${canonicalJsonStrict(obj)}`;
}

export function parseV1ScopePlaceholder(id) {
  if (typeof id !== 'string' || !id.startsWith('v1scope:')) return null;
  let obj;
  try {
    obj = JSON.parse(id.slice('v1scope:'.length));
  } catch {
    return null;
  }
  if (!isPlainObject(obj)) return null;
  const allowed = new Set(['scope', 'domain', 'threadId', 'deletedAt']);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  if (obj.scope !== 'domain' && obj.scope !== 'thread') return null;
  if (normalizeDomainValue(obj.domain) === undefined || !isSafeTime(obj.deletedAt)) return null;
  if (obj.scope === 'thread') {
    if (safeStr(obj.threadId, 160) === undefined) return null;
  } else if (obj.threadId !== undefined) {
    return null;
  }
  return omitUndefinedKeys({ scope: obj.scope, domain: obj.domain, threadId: obj.threadId, deletedAt: obj.deletedAt });
}

function _localRangeCovers(marker, validScope, deletionTime) {
  if (!isPlainObject(marker) || !isPlainObject(validScope) || validScope.v !== 1) return false;
  if (validScope.domain !== marker.domain || validScope.scope !== marker.scope) return false;
  if (marker.scope === 'thread' && validScope.threadId !== marker.threadId) return false;
  return isSafeTime(deletionTime) && deletionTime >= marker.deletedAt;
}

export function scopeEvidenceCoversV1Placeholder(placeholderId, validScopeObj, deletionTime) {
  const p = parseV1ScopePlaceholder(placeholderId);
  if (p === null) return false;
  return _localRangeCovers(p, validScopeObj, deletionTime);
}

export function encodeScopeLossItem(domain, scope, threadId, scopeId, deletedAt) {
  const dom = normalizeDomainValue(domain);
  if (dom === undefined || !isSafeTime(deletedAt)) return null;
  const sc = scope === 'domain' || scope === 'thread' ? scope : 'domain';
  const sid = safeStr(scopeId, 256) ?? 'unknown';
  const obj = { domain: dom, scope: sc, scopeId: sid, deletedAt };
  if (sc === 'thread' && safeStr(threadId, 160) !== undefined) obj.threadId = threadId;
  return `sclost:${canonicalJsonStrict(obj)}`;
}

export function parseScopeLossItem(id) {
  if (typeof id !== 'string' || !id.startsWith('sclost:')) return null;
  let obj;
  try {
    obj = JSON.parse(id.slice('sclost:'.length));
  } catch {
    return null;
  }
  if (!isPlainObject(obj)) return null;
  const allowed = new Set(['domain', 'scope', 'threadId', 'scopeId', 'deletedAt']);
  if (Object.keys(obj).some((k) => !allowed.has(k))) return null;
  if (normalizeDomainValue(obj.domain) === undefined || !isSafeTime(obj.deletedAt)) return null;
  if (safeStr(obj.scopeId, 256) === undefined) return null;
  if (obj.scope !== 'domain' && obj.scope !== 'thread') return null;
  if (obj.scope === 'thread' && safeStr(obj.threadId, 160) === undefined) return null;
  if (obj.scope === 'domain' && obj.threadId !== undefined) return null;
  return omitUndefinedKeys({ domain: obj.domain, scope: obj.scope, threadId: obj.threadId, scopeId: obj.scopeId, deletedAt: obj.deletedAt });
}

export function deriveRealClockForDomain(domain, namespaceClocksByDomain, markedClockByDomain, signedNodeDeletedEvents, verifyEventFn) {
  const dom = normalizeDomainValue(domain);
  if (dom === undefined) return {};
  const candidates = [
    isPlainObject(namespaceClocksByDomain) ? namespaceClocksByDomain[dom] : undefined,
    isPlainObject(markedClockByDomain) ? markedClockByDomain[dom] : undefined,
  ];
  for (const candidate of candidates) {
    if (candidate === null || candidate === undefined) continue;
    const merged = maxClock(candidate, undefined);
    if (Object.prototype.hasOwnProperty.call(merged, 'legacy')) continue;
    if (Object.keys(merged).length > 0) return merged;
  }
  if (typeof verifyEventFn !== 'function') {
    throw Object.assign(new Error('verifyEventFn must be a function'), { code: 'deletion_ledger_unavailable' });
  }
  let acc = {};
  const events = Array.isArray(signedNodeDeletedEvents) ? signedNodeDeletedEvents : [];
  for (const event of events) {
    if (!isPlainObject(event) || event.type !== 'node_deleted') continue;
    const vr = verifyEventFn(event);
    if (vr !== true && vr !== false) {
      throw Object.assign(new Error('verifyEventFn must return boolean synchronously'), { code: 'deletion_ledger_unavailable' });
    }
    if (vr !== true) continue;
    if (event.namespace !== dom) continue;
    const vc = event.vectorClock;
    if (!isPlainObject(vc)) continue;
    if (Object.prototype.hasOwnProperty.call(vc, 'legacy')) continue;
    acc = maxClock(acc, vc);
  }
  return acc;
}

export function computeDeletionRequireClock(tombstoneClock, eventClock, fallbackNamespaceClock) {
  let out = maxClock(tombstoneClock, eventClock);
  if (Object.keys(out).length === 0 && isPlainObject(fallbackNamespaceClock)
    && !Object.prototype.hasOwnProperty.call(fallbackNamespaceClock, 'legacy')) {
    out = maxClock(out, fallbackNamespaceClock);
  }
  return out;
}

export function traceMetadataAdditiveMirror(mirror, nodeId, verifyEventFn, eventsById) {
  if (!isPlainObject(mirror)) return { present: false, traceable: false };
  const ids = mirror.evidenceEventIds;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 16) return { present: true, traceable: false };
  if (ids.some((id) => safeStr(id, 128) === undefined)) return { present: true, traceable: false };
  const stripped = { ...mirror };
  delete stripped.evidenceEventIds;
  let strippedCanonical;
  try {
    strippedCanonical = canonicalJsonStrict(stripped);
  } catch {
    return { present: true, traceable: false };
  }
  let verifiedById = eventsById;
  if (!(eventsById instanceof Map)) {
    if (typeof verifyEventFn !== 'function') return { present: true, traceable: false };
    verifiedById = new Map();
    for (const id of ids) {
      const event = isPlainObject(eventsById) ? eventsById[id] : undefined;
      if (!isPlainObject(event) || event.type !== 'node_deleted') continue;
      const vr = verifyEventFn(event);
      if (vr !== true && vr !== false) {
        throw Object.assign(new Error('verifyEventFn must return boolean synchronously'), { code: 'deletion_ledger_unavailable' });
      }
      if (vr === true) verifiedById.set(id, event);
    }
  }
  for (const id of ids) {
    const event = verifiedById.get(id);
    if (!isPlainObject(event) || event.type !== 'node_deleted') continue;
    if (!isPlainObject(event.data) || event.data.nodeId !== nodeId) continue;
    for (const key of ['deletionOriginV1', 'deletionScopeV1']) {
      if (!isPlainObject(event.data[key])) continue;
      try {
        if (canonicalJsonStrict(event.data[key]) === strippedCanonical) return { present: true, traceable: true, kind: key };
      } catch { /* ignore */ }
    }
  }
  return { present: true, traceable: false };
}

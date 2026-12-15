import { canonicalJson, sha256Hex } from './canonical.js';
import {
  DurableBatchError,
  type InternalObjectDeleteData,
  type InternalObjectOpData,
  type InternalObjectReintentData,
  type InternalOpResult,
} from './StorageAdapter.js';

export const MAX_INTERNAL_OBJECT_DELETE_TARGETS = 128;
const HEX64 = /^[0-9a-f]{64}$/;

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && HEX64.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isOpId(value: unknown): value is string {
  return typeof value === 'string' && /^op_[A-Za-z0-9_-]{4,}$/.test(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512;
}

function failNew(message: string, details?: Record<string, unknown>): never {
  throw new DurableBatchError('validation_failed', message, details);
}

function failCorrupt(message: string, details?: Record<string, unknown>): never {
  throw new DurableBatchError('internal_op_record_corrupt', message, details);
}

export function sortDeleteTargets(targets: Array<{ id: string; namespace: string }>): Array<{ id: string; namespace: string }> {
  return [...targets].sort((a, b) => {
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    if (a.namespace !== b.namespace) return a.namespace < b.namespace ? -1 : 1;
    return 0;
  });
}

export function computeDeleteTargetDigest(targets: Array<{ id: string; namespace: string }>): string {
  return sha256Hex(canonicalJson(sortDeleteTargets(targets).map((t) => ({ id: t.id, namespace: t.namespace }))));
}

export function computeDeleteScopeHash(namespace: string, keyHash: string): string {
  return sha256Hex(canonicalJson({
    v: 1,
    scope: 'internal_object_op',
    op: 'delete',
    namespace,
    keyHash,
  }));
}

export function computeDeleteRequestHash(
  namespace: string,
  keyHash: string,
  targets: Array<{ id: string; namespace: string }>,
): string {
  return sha256Hex(canonicalJson({
    v: 1,
    op: 'delete',
    namespace,
    keyHash,
    targets: sortDeleteTargets(targets).map((t) => ({ id: t.id, namespace: t.namespace })),
  }));
}

export function computeReintentScopeHash(oldLineageRootId: string): string {
  return sha256Hex(canonicalJson({
    v: 1,
    kind: 'reintent',
    oldLineageRootId,
  }));
}

export function computeReintentRequestHash(data: {
  from: { lineageRootId: string; leafId: string; requestId: string };
  to: { lineageRootId: string; id: string; requestId: string };
  newBodyHash: string;
  oldScopeHash: string;
  oldRequestId: string;
  supersedes: true;
}): string {
  return sha256Hex(canonicalJson({
    from: {
      lineageRootId: data.from.lineageRootId,
      leafId: data.from.leafId,
      requestId: data.from.requestId,
    },
    to: {
      lineageRootId: data.to.lineageRootId,
      id: data.to.id,
      requestId: data.to.requestId,
    },
    newBodyHash: data.newBodyHash,
    supersedes: true,
    oldScopeHash: data.oldScopeHash,
    oldRequestId: data.oldRequestId,
  }));
}

export interface ValidateInternalObjectOptions {
  /** true：校验既有 op record/event（失败 -> internal_op_record_corrupt 503）。 */
  existing?: boolean;
}

export function validateInternalObjectDeleteData(
  raw: unknown,
  options: ValidateInternalObjectOptions = {},
): InternalObjectDeleteData {
  const fail = options.existing ? failCorrupt : failNew;
  if (!isRecord(raw)) fail('internal_object_op delete data 必须是对象');
  const data = raw as Record<string, unknown>;
  if (data.v !== 1) fail('internal_object_op delete v 必须为 1');
  if (data.op !== 'delete') fail('internal_object_op delete op 必须为 delete');
  if (!isOpId(data.opId)) fail('internal_object_op opId 非法');
  if (!isHex64(data.scopeHash)) fail('internal_object_op scopeHash 非法');
  if (!isHex64(data.requestHash)) fail('internal_object_op requestHash 非法');
  if (typeof data.at !== 'number' || !Number.isFinite(data.at) || data.at < 0) fail('internal_object_op at 非法');
  if (!nonEmptyString(data.namespace)) fail('internal_object_op namespace 非法');
  if (!isHex64(data.keyHash)) fail('internal_object_op keyHash 非法');
  const targetsRaw = data.targets;
  if (!Array.isArray(targetsRaw)) fail('internal_object_op targets 必须是数组');
  const targetsArray = targetsRaw as unknown[];
  if (typeof data.targetCount !== 'number' || !Number.isInteger(data.targetCount) || data.targetCount < 0) {
    fail('internal_object_op targetCount 非法');
  }
  if (targetsArray.length > MAX_INTERNAL_OBJECT_DELETE_TARGETS) {
    throw new DurableBatchError(
      'internal_op_targets_exceeded',
      `internal_object_op delete 目标超过 ${MAX_INTERNAL_OBJECT_DELETE_TARGETS}`,
      { targetCount: targetsArray.length, max: MAX_INTERNAL_OBJECT_DELETE_TARGETS },
      false,
    );
  }
  const targetCountValue = Number(data.targetCount);
  if (targetsArray.length !== targetCountValue) fail('internal_object_op targetCount 与 targets 长度不一致');
  const seen = new Set<string>();
  const targets: Array<{ id: string; namespace: string }> = [];
  for (const entry of targetsArray) {
    if (!isRecord(entry)) fail('internal_object_op target 非法');
    const entryRecord = entry as Record<string, unknown>;
    if (!nonEmptyString(entryRecord.id)) fail('internal_object_op target.id 非法');
    if (!nonEmptyString(entryRecord.namespace)) fail('internal_object_op target.namespace 非法');
    const key = `${entryRecord.namespace}\u0000${entryRecord.id}`;
    if (seen.has(key)) fail('internal_object_op targets 重复');
    seen.add(key);
    targets.push({ id: entryRecord.id as string, namespace: entryRecord.namespace as string });
  }
  const sorted = sortDeleteTargets(targets);
  const targetDigest = computeDeleteTargetDigest(sorted);
  if (data.targetDigest !== targetDigest) fail('internal_object_op targetDigest 与 targets 不一致');
  const resultRaw = data.result;
  if (!isRecord(resultRaw)) fail('internal_object_op delete result 非法');
  const result = resultRaw as Record<string, unknown>;
  if (!Array.isArray(result.deletedIds) || !Array.isArray(result.notFoundIds)) {
    fail('internal_object_op delete result 数组非法');
  }
  const deletedIds = result.deletedIds as unknown[];
  const notFoundIds = result.notFoundIds as unknown[];
  if (!deletedIds.every((id) => nonEmptyString(id))) fail('internal_object_op deletedIds 非法');
  if (!notFoundIds.every((id) => nonEmptyString(id))) fail('internal_object_op notFoundIds 非法');
  if (new Set(deletedIds).size !== deletedIds.length) fail('internal_object_op deletedIds 重复');
  if (new Set(notFoundIds).size !== notFoundIds.length) fail('internal_object_op notFoundIds 重复');
  const targetIds = new Set(sorted.map((t) => t.id));
  const union = new Set<string>();
  for (const id of deletedIds as string[]) {
    if (!targetIds.has(id)) fail('internal_object_op deletedIds 不在 targets');
    if (union.has(id)) fail('internal_object_op result 集合重叠');
    union.add(id);
  }
  for (const id of notFoundIds as string[]) {
    if (!targetIds.has(id)) fail('internal_object_op notFoundIds 不在 targets');
    if (union.has(id)) fail('internal_object_op result 集合重叠');
    union.add(id);
  }
  if (union.size !== targetIds.size) fail('internal_object_op result 未覆盖全部 targets');
  if (result.count !== deletedIds.length) fail('internal_object_op result.count 不一致');
  if (result.partial !== false) fail('internal_object_op result.partial 必须为 false');
  const optionalIdLists: Record<string, string[]> = {};
  for (const field of ['forbiddenIds', 'internalIds']) {
    if (result[field] === undefined) continue;
    const list = result[field];
    if (!Array.isArray(list) || !list.every((id) => nonEmptyString(id))) {
      fail(`internal_object_op ${field} 非法`);
    }
    const typed = list as string[];
    if (new Set(typed).size !== typed.length) fail(`internal_object_op ${field} 重复`);
    for (const id of typed) {
      if (!targetIds.has(id)) fail(`internal_object_op ${field} 不在 targets`);
    }
    optionalIdLists[field] = [...typed];
  }
  let detailsDeleted: string[] | undefined;
  if (result.detailsDeleted !== undefined) {
    const list = result.detailsDeleted;
    if (!Array.isArray(list) || !list.every((id) => nonEmptyString(id))) {
      fail('internal_object_op detailsDeleted 非法');
    }
    const typed = list as string[];
    if (new Set(typed).size !== typed.length) fail('internal_object_op detailsDeleted 重复');
    detailsDeleted = [...typed];
  }
  // P2：分类集合不变量（与 handleDelete 写入形状一致），防止损坏/远端 op 携矛盾分类通过。
  const notFoundSet = new Set(notFoundIds as string[]);
  const deletedSet = new Set(deletedIds as string[]);
  const forbiddenIds = optionalIdLists.forbiddenIds ?? [];
  const internalIds = optionalIdLists.internalIds ?? [];
  for (const id of forbiddenIds) {
    if (!notFoundSet.has(id)) fail('internal_object_op forbiddenIds 必须是 notFoundIds 子集');
    if (deletedSet.has(id)) fail('internal_object_op forbiddenIds 与 deletedIds 相交');
  }
  const forbiddenSet = new Set(forbiddenIds);
  for (const id of internalIds) {
    if (!notFoundSet.has(id)) fail('internal_object_op internalIds 必须是 notFoundIds 子集');
    if (deletedSet.has(id)) fail('internal_object_op internalIds 与 deletedIds 相交');
    if (forbiddenSet.has(id)) fail('internal_object_op forbiddenIds 与 internalIds 相交');
  }
  if (detailsDeleted) {
    for (const id of detailsDeleted) {
      if (targetIds.has(id)) fail('internal_object_op detailsDeleted 与 targets 相交');
    }
  }
  const computedScopeHash = computeDeleteScopeHash(data.namespace as string, data.keyHash as string);
  if (data.scopeHash !== computedScopeHash) fail('internal_object_op delete scopeHash 重算不一致');
  const computedRequestHash = computeDeleteRequestHash(
    data.namespace as string,
    data.keyHash as string,
    sorted,
  );
  if (data.requestHash !== computedRequestHash) fail('internal_object_op delete requestHash 重算不一致');
  return {
    v: 1,
    opId: data.opId as string,
    op: 'delete',
    scopeHash: data.scopeHash as string,
    requestHash: data.requestHash as string,
    at: data.at as number,
    namespace: data.namespace as string,
    keyHash: data.keyHash as string,
    targets: sorted,
    targetCount: data.targetCount as number,
    targetDigest,
    result: {
      deletedIds: [...(deletedIds as string[])],
      count: result.count as number,
      notFoundIds: [...(notFoundIds as string[])],
      partial: false,
      ...(optionalIdLists.forbiddenIds ? { forbiddenIds: optionalIdLists.forbiddenIds } : {}),
      ...(optionalIdLists.internalIds ? { internalIds: optionalIdLists.internalIds } : {}),
      ...(detailsDeleted ? { detailsDeleted } : {}),
    },
  };
}

export function validateInternalObjectReintentData(
  raw: unknown,
  options: ValidateInternalObjectOptions = {},
): InternalObjectReintentData {
  const fail = options.existing ? failCorrupt : failNew;
  if (!isRecord(raw)) fail('internal_object_op reintent data 必须是对象');
  const data = raw as Record<string, unknown>;
  if (data.v !== 1) fail('internal_object_op reintent v 必须为 1');
  if (data.op !== 'reintent') fail('internal_object_op reintent op 必须为 reintent');
  if (!isOpId(data.opId)) fail('internal_object_op reintent opId 非法');
  if (!isHex64(data.scopeHash)) fail('internal_object_op reintent scopeHash 非法');
  if (!isHex64(data.requestHash)) fail('internal_object_op reintent requestHash 非法');
  if (typeof data.at !== 'number' || !Number.isFinite(data.at) || data.at < 0) fail('internal_object_op reintent at 非法');
  for (const forbidden of ['targets', 'targetCount', 'targetDigest', 'result', 'namespace']) {
    if (forbidden in data) fail(`internal_object_op reintent 不得包含 ${forbidden}`);
  }
  if (!isRecord(data.from) || !isRecord(data.to)) fail('internal_object_op reintent from/to 非法');
  const from = data.from as Record<string, unknown>;
  const to = data.to as Record<string, unknown>;
  if (!nonEmptyString(from.lineageRootId) || !nonEmptyString(from.leafId) || !nonEmptyString(from.requestId)) {
    fail('internal_object_op reintent from 字段非法');
  }
  if (!nonEmptyString(to.lineageRootId) || !nonEmptyString(to.id) || !nonEmptyString(to.requestId)) {
    fail('internal_object_op reintent to 字段非法');
  }
  if (to.lineageRootId !== to.id) fail('internal_object_op reintent to.lineageRootId 必须等于 to.id');
  if (!isHex64(data.newBodyHash)) fail('internal_object_op reintent newBodyHash 非法');
  if (!isHex64(data.oldScopeHash)) fail('internal_object_op reintent oldScopeHash 非法');
  if (!nonEmptyString(data.oldRequestId)) fail('internal_object_op reintent oldRequestId 非法');
  if (data.oldRequestId !== from.requestId) fail('internal_object_op reintent oldRequestId 必须等于 from.requestId');
  if (data.supersedes !== true) fail('internal_object_op reintent supersedes 必须为 true');
  const computedScopeHash = computeReintentScopeHash(from.lineageRootId as string);
  if (data.scopeHash !== computedScopeHash) fail('internal_object_op reintent scopeHash 重算不一致');
  const normalizedFrom = {
    lineageRootId: from.lineageRootId as string,
    leafId: from.leafId as string,
    requestId: from.requestId as string,
  };
  const normalizedTo = {
    lineageRootId: to.lineageRootId as string,
    id: to.id as string,
    requestId: to.requestId as string,
  };
  const computedRequestHash = computeReintentRequestHash({
    from: normalizedFrom,
    to: normalizedTo,
    newBodyHash: data.newBodyHash as string,
    oldScopeHash: data.oldScopeHash as string,
    oldRequestId: data.oldRequestId as string,
    supersedes: true,
  });
  if (data.requestHash !== computedRequestHash) fail('internal_object_op reintent requestHash 重算不一致');
  return {
    v: 1,
    opId: data.opId as string,
    op: 'reintent',
    scopeHash: data.scopeHash as string,
    requestHash: data.requestHash as string,
    at: data.at as number,
    from: normalizedFrom,
    to: normalizedTo,
    newBodyHash: data.newBodyHash as string,
    oldScopeHash: data.oldScopeHash as string,
    oldRequestId: data.oldRequestId as string,
    supersedes: true,
  };
}

export function validateInternalObjectOpData(
  raw: unknown,
  options: ValidateInternalObjectOptions = {},
): InternalObjectOpData {
  if (!isRecord(raw)) {
    throw new DurableBatchError(
      options.existing ? 'internal_op_record_corrupt' : 'validation_failed',
      'internal_object_op data 必须是对象',
    );
  }
  if (raw.op === 'delete') return validateInternalObjectDeleteData(raw, options);
  if (raw.op === 'reintent') return validateInternalObjectReintentData(raw, options);
  throw new DurableBatchError(
    options.existing ? 'internal_op_record_corrupt' : 'validation_failed',
    'internal_object_op op 必须是 delete|reintent',
  );
}

export function internalOpResultOf(data: InternalObjectOpData): InternalOpResult {
  if (data.op === 'delete') {
    return {
      deletedIds: [...data.result.deletedIds],
      count: data.result.count,
      notFoundIds: [...data.result.notFoundIds],
      partial: false,
      ...(Array.isArray(data.result.forbiddenIds) ? { forbiddenIds: [...data.result.forbiddenIds] } : {}),
      ...(Array.isArray(data.result.internalIds) ? { internalIds: [...data.result.internalIds] } : {}),
      ...(Array.isArray(data.result.detailsDeleted) ? { detailsDeleted: [...data.result.detailsDeleted] } : {}),
    };
  }
  return {
    from: data.from,
    to: data.to,
    supersedes: true,
    newBodyHash: data.newBodyHash,
    oldScopeHash: data.oldScopeHash,
    oldRequestId: data.oldRequestId,
  };
}

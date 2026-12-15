// Memory Runtime 运维诊断（MCP CLI / supervisor 侧）。
//
// 只读取 sidecar 自己写入的脱敏 JSONL 与 outbox 元数据；不读取 host/capability token，
// 不返回正文、prompt、真实 home 或绝对路径。CLI `memory-runtime logs|doctor|outbox`
// 与 supervisor 的崩溃/重启记录共用这里的格式与轮转规则。

import { chmod, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { appendFileSync, chmodSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve, basename, sep } from 'node:path';

const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_MAX_FILES = 3;
const MAX_LINE_BYTES = 8 * 1024;
const MAX_STRING = 512;
const MAX_DEPTH = 4;
const OUTBOX_ITEM_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const OUTBOX_REPLACED_DIR = 'replaced';
const OUTBOX_PENDING_DIR = 'pending-replacements';
const OUTBOX_REVIVE_DIR = 'revive-intents';
const OUTBOX_READERS_DIR = 'readers';
const OUTBOX_ROTATION_ARM_FILE = 'rotation.armed';
const OUTBOX_ROTATION_LOCK_FILE = 'rotation.lock';
const OUTBOX_ROTATION_ARM_TTL_MS = 10 * 60 * 1000;
const SENSITIVE_KEY_RE = /^(?:authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|credential|private[-_]?key|keyref|cookie)$/i;
const BODY_KEY_RE = /^(?:body|content|contents|text|prompt|prompts|response|responses|messages|message|chunks?|items?|payload|raw|detailtext)$/i;
const PATH_RE = /(?:\b[A-Za-z]:[\\/](?:[^\\/\s"'<>|]+[\\/])*[^\\/\s"'<>|]*|\\\\[^\\/\s"'<>|]+\\[^\s"'<>|]*|\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*|\/(?:opt|root)(?=$|[\s"',;:]))/g;
const SECRET_SHAPE_RE = /\b(?:sk-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,}|meb_[A-Za-z0-9]{16,})\b/g;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeString(value) {
  return String(value)
    .replace(SECRET_SHAPE_RE, '[redacted]')
    .replace(PATH_RE, '[path]')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .slice(0, MAX_STRING);
}

function sanitizeValue(value, key, depth) {
  if (key && SENSITIVE_KEY_RE.test(key)) return '[redacted]';
  if (key && BODY_KEY_RE.test(key)) return '[omitted]';
  if (typeof value === 'string') return sanitizeString(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean' || value === null || value === undefined) return value;
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 20).map((entry) => sanitizeValue(entry, undefined, depth + 1));
  if (isObject(value)) {
    const out = {};
    let count = 0;
    for (const [entryKey, entryValue] of Object.entries(value)) {
      if (entryValue === undefined) continue;
      out[entryKey] = sanitizeValue(entryValue, entryKey, depth + 1);
      count += 1;
      if (count >= 40) break;
    }
    return out;
  }
  return '[truncated]';
}

export function sanitizeMemoryRuntimeEvent(event) {
  const source = isObject(event) ? event : {};
  const out = {
    ts: Number.isFinite(source.ts) ? Math.floor(source.ts) : Date.now(),
    level: source.level === 'warn' || source.level === 'error' ? source.level : 'info',
    event: sanitizeString(source.event ?? 'unknown'),
  };
  for (const [key, value] of Object.entries(source)) {
    if (key === 'ts' || key === 'level' || key === 'event') continue;
    out[key] = sanitizeValue(value, key, 0);
  }
  return out;
}

function logFiles(dataDir) {
  const dir = join(dataDir, 'logs');
  const current = join(dir, 'runtime.jsonl');
  return {
    dir,
    current,
    rotated: (index) => `${current}.${index}`,
    all: [current, `${current}.1`, `${current}.2`],
  };
}

async function rotateLogUnlocked(paths, extraBytes, maxBytes, maxFiles) {
  let size = 0;
  try {
    size = (await stat(paths.current)).size;
  } catch {
    size = 0;
  }
  if (size === 0 || size + extraBytes <= maxBytes) return;
  if (maxFiles === 1) {
    await rm(paths.current, { force: true }).catch(() => undefined);
    return;
  }
  for (let index = maxFiles - 1; index >= 1; index -= 1) {
    const source = index === 1 ? paths.current : paths.rotated(index - 1);
    const target = paths.rotated(index);
    if (index === maxFiles - 1) await rm(target, { force: true }).catch(() => undefined);
    try {
      await rename(source, target);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
}

export async function appendMemoryRuntimeLog(dataDir, event, {
  now = Date.now,
  maxBytes = DEFAULT_MAX_BYTES,
  maxFiles = DEFAULT_MAX_FILES,
} = {}) {
  if (typeof dataDir !== 'string' || dataDir.length === 0) return null;
  const paths = logFiles(dataDir);
  const sanitized = sanitizeMemoryRuntimeEvent({ ts: now(), ...event });
  let line = `${JSON.stringify(sanitized)}\n`;
  if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
    line = `${JSON.stringify({
      ts: sanitized.ts,
      level: sanitized.level,
      event: sanitized.event,
      truncated: true,
    })}\n`;
  }
  try {
    await mkdir(paths.dir, { recursive: true, mode: 0o700 });
    await chmod(paths.dir, 0o700).catch(() => undefined);
    await rotateLogUnlocked(paths, Buffer.byteLength(line, 'utf8'), Math.max(256, maxBytes), Math.max(1, maxFiles));
    const handle = await open(paths.current, 'a', 0o600);
    try {
      await handle.write(line, null, 'utf8');
      await handle.chmod(0o600).catch(() => undefined);
    } finally {
      await handle.close().catch(() => undefined);
    }
    return sanitized;
  } catch {
    // 诊断日志失败不得影响主流程。
    return null;
  }
}

/** 同步版本：用于 child exit 等不能在异步写日志期间被测试清理打断的生命周期回调。 */
export function appendMemoryRuntimeLogSync(dataDir, event, {
  now = Date.now,
  maxBytes = DEFAULT_MAX_BYTES,
  maxFiles = DEFAULT_MAX_FILES,
} = {}) {
  if (typeof dataDir !== 'string' || dataDir.length === 0) return null;
  const paths = logFiles(dataDir);
  const sanitized = sanitizeMemoryRuntimeEvent({ ts: now(), ...event });
  let line = `${JSON.stringify(sanitized)}\n`;
  if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
    line = `${JSON.stringify({
      ts: sanitized.ts,
      level: sanitized.level,
      event: sanitized.event,
      truncated: true,
    })}\n`;
  }
  try {
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    chmodSync(paths.dir, 0o700);
    let size = 0;
    try {
      size = statSync(paths.current).size;
    } catch {
      size = 0;
    }
    const limit = Math.max(256, maxBytes);
    const files = Math.max(1, maxFiles);
    if (size > 0 && size + Buffer.byteLength(line, 'utf8') > limit) {
      if (files === 1) {
        try { rmSync(paths.current, { force: true }); } catch { /* ignore */ }
      } else {
        for (let index = files - 1; index >= 1; index -= 1) {
          const source = index === 1 ? paths.current : paths.rotated(index - 1);
          const target = paths.rotated(index);
          if (index === files - 1) {
            try { rmSync(target, { force: true }); } catch { /* ignore */ }
          }
          try { renameSync(source, target); } catch { /* ENOENT */ }
        }
      }
    }
    appendFileSync(paths.current, line, { mode: 0o600 });
    chmodSync(paths.current, 0o600);
    return sanitized;
  } catch {
    return null;
  }
}

export async function readMemoryRuntimeLogs(dataDir, { limit = 50, maxFiles = DEFAULT_MAX_FILES } = {}) {
  if (typeof dataDir !== 'string' || dataDir.length === 0) return [];
  const paths = logFiles(dataDir);
  const files = [paths.current];
  for (let index = 1; index < Math.max(1, maxFiles); index += 1) files.push(paths.rotated(index));
  const events = [];
  for (const file of files) {
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue;
      try {
        const parsed = JSON.parse(line);
        if (isObject(parsed) && typeof parsed.event === 'string') {
          events.push(sanitizeMemoryRuntimeEvent(parsed));
        }
      } catch {
        // 损坏行忽略。
      }
    }
  }
  events.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  return events.slice(-Math.max(1, Math.min(500, Math.floor(limit))));
}

export async function memoryRuntimeLogStatus(dataDir) {
  const paths = logFiles(dataDir);
  let files = 0;
  let bytes = 0;
  for (const file of paths.all) {
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size === 0) continue;
      files += 1;
      bytes += info.size;
    } catch {
      // ignore
    }
  }
  const recent = await readMemoryRuntimeLogs(dataDir, { limit: 1 });
  return {
    files,
    bytes,
    latestAt: recent.length > 0 && typeof recent[0].ts === 'number' ? recent[0].ts : null,
  };
}

async function readJson(path, fallback = null) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJsonAtomic(path, value) {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await rename(temporary, path);
  await chmod(path, 0o600).catch(() => undefined);
}

function operationOf(item) {
  const kind = item?.meta?.kind;
  if (kind === 'detail' || item?.endpoint === '/detail') return 'detail';
  if (kind === 'record' || item?.endpoint === '/write') return 'record';
  if (item?.endpoint === '/internal-object') {
    const bodyKind = isObject(item.body) && typeof item.body.kind === 'string' ? item.body.kind : '';
    if (bodyKind === 'compact') return 'compact';
    if (bodyKind === 'context_checkpoint') return 'checkpoint';
    if (bodyKind === 'self_record') return 'self';
  }
  return 'other';
}

function failureOf(item) {
  const failure = isObject(item?.lastFailure) ? item.lastFailure : null;
  if (failure && typeof failure.code === 'string') {
    return {
      code: failure.code,
      at: typeof failure.at === 'number' ? failure.at : (item.lastAttemptAt ?? item.createdAt ?? 0),
      ...(typeof failure.status === 'number' ? { status: failure.status } : {}),
      ...(typeof failure.stage === 'string' ? { stage: failure.stage } : {}),
      ...(typeof failure.disposition === 'string' ? { disposition: failure.disposition } : {}),
      ...(isObject(failure.details) ? { details: sanitizeValue(failure.details, undefined, 0) } : {}),
      ...(failure.possibleCommit === true ? { possibleCommit: true } : {}),
    };
  }
  const code = typeof item?.error === 'string' ? item.error : (typeof item?.lastError === 'string' ? item.lastError : null);
  if (!code) return null;
  return {
    code,
    at: item.lastAttemptAt ?? item.createdAt ?? 0,
    ...(typeof item.failureStage === 'string' ? { stage: item.failureStage } : {}),
  };
}

function ambiguityOf(item) {
  const sticky = isObject(item?.ambiguousUnresolved) ? item.ambiguousUnresolved : null;
  if (sticky?.possibleCommit === true) {
    return {
      code: typeof sticky.code === 'string' ? sticky.code : 'possible_commit',
      at: typeof sticky.at === 'number' ? sticky.at : (item.lastAttemptAt ?? item.createdAt ?? 0),
      possibleCommit: true,
    };
  }
  const failure = isObject(item?.lastFailure) ? item.lastFailure : null;
  if (failure?.possibleCommit === true) {
    return {
      code: typeof failure.code === 'string' ? failure.code : 'possible_commit',
      at: typeof failure.at === 'number' ? failure.at : (item.lastAttemptAt ?? item.createdAt ?? 0),
      possibleCommit: true,
    };
  }
  return null;
}

function lineageRootOf(item) {
  return typeof item?.lineageRootId === 'string' && item.lineageRootId.length > 0
    ? item.lineageRootId
    : item?.id;
}

function generationOf(item) {
  return Number.isInteger(item?.generation) && item.generation >= 0 ? item.generation : 0;
}

function splitDepthOf(item) {
  return Number.isInteger(item?.splitDepth) && item.splitDepth >= 0 ? item.splitDepth : 0;
}

function outboxMetadata(item, { dead = false, replaced = false, pending = false } = {}) {
  const body = isObject(item?.body) ? item.body : {};
  const failure = failureOf(item);
  const ambiguity = ambiguityOf(item);
  const committed = isObject(item?.committed) ? item.committed : null;
  const committedObjects = committed
    ? {
      records: Array.isArray(committed.records) ? committed.records.map((entry) => entry?.id).filter((id) => typeof id === 'string') : [],
      details: Array.isArray(committed.details) ? committed.details.map((entry) => entry?.id).filter((id) => typeof id === 'string') : [],
      objects: Array.isArray(committed.objects) ? committed.objects.map((entry) => entry?.id).filter((id) => typeof id === 'string') : [],
    }
    : null;
  return {
    id: item.id,
    requestId: item.requestId,
    endpoint: item.endpoint,
    operation: operationOf(item),
    createdAt: item.createdAt,
    attempts: item.attempts,
    lastAttemptAt: item.lastAttemptAt ?? null,
    revision: typeof body.expectedRevision === 'number' ? body.expectedRevision : null,
    lineageRootId: lineageRootOf(item),
    generation: generationOf(item),
    splitDepth: splitDepthOf(item),
    parentId: typeof item.parentId === 'string' ? item.parentId : null,
    ...(typeof item.replacedBy === 'string' ? { replacedBy: item.replacedBy } : {}),
    state: pending ? 'pending' : replaced ? 'replaced' : (typeof item.state === 'string' ? item.state : dead ? 'dead' : 'active'),
    ...(pending ? { pendingReplacement: true } : {}),
    ...(pending && typeof item.replacementIntent?.child?.id === 'string'
      ? { pendingChildId: item.replacementIntent.child.id } : {}),
    ...(Array.isArray(item.failures) ? { failureCount: item.failures.length } : {}),
    ...(typeof item.failureStage === 'string' ? { failureStage: item.failureStage } : {}),
    ...(typeof item.meta?.lineageNormalizationError === 'string'
      ? { lineageNormalizationError: item.meta.lineageNormalizationError } : {}),
    ...(dead && typeof item.deadAt === 'number' ? { deadAt: item.deadAt } : {}),
    ...(dead && typeof item.error === 'string' ? { reason: item.error } : {}),
    ...(failure ? { lastFailure: failure } : {}),
    ...(ambiguity ? { ambiguousUnresolved: ambiguity } : {}),
    ...(committedObjects ? { committedObjects } : {}),
  };
}

async function readOutboxDir(root) {
  const items = [];
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return items;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const item = await readJson(join(root, entry.name));
    if (isObject(item) && item.version === 1 && typeof item.id === 'string') items.push(item);
  }
  items.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || String(a.id).localeCompare(String(b.id)));
  return items;
}

function aggregate(items, dead, now, replaced = [], pending = []) {
  const rows = new Map();
  const reasons = new Map();
  const apply = (item, isDead, keyOf) => {
    const key = keyOf(item);
    const row = rows.get(key) ?? {
      operation: operationOf(item),
      endpoint: item.endpoint,
      active: 0,
      dead: 0,
      oldestAt: null,
      deadOldestAt: null,
      lastFailure: null,
    };
    if (isDead) {
      row.dead += 1;
      const at = typeof item.deadAt === 'number' ? item.deadAt : item.createdAt;
      row.deadOldestAt = row.deadOldestAt === null ? at : Math.min(row.deadOldestAt, at);
    } else {
      row.active += 1;
      row.oldestAt = row.oldestAt === null ? item.createdAt : Math.min(row.oldestAt, item.createdAt);
    }
    const failure = failureOf(item);
    if (failure && (!row.lastFailure || failure.at >= row.lastFailure.at)) row.lastFailure = failure;
    rows.set(key, row);
  };
  for (const item of items) apply(item, false, (entry) => operationOf(entry));
  for (const item of dead) apply(item, true, (entry) => operationOf(entry));
  const byOperation = [...rows.values()].map((row) => ({
    operation: row.operation,
    endpoint: row.endpoint,
    active: row.active,
    dead: row.dead,
    oldestAgeMs: row.oldestAt === null ? null : Math.max(0, now - row.oldestAt),
    deadOldestAgeMs: row.deadOldestAt === null ? null : Math.max(0, now - row.deadOldestAt),
    lastFailure: row.lastFailure
      ? {
        code: row.lastFailure.code,
        at: row.lastFailure.at,
        ...(row.lastFailure.stage ? { stage: row.lastFailure.stage } : {}),
        ...(row.lastFailure.disposition ? { disposition: row.lastFailure.disposition } : {}),
      }
      : null,
  })).sort((a, b) => a.operation.localeCompare(b.operation));
  const endpoints = new Map();
  for (const item of items) {
    const row = endpoints.get(item.endpoint) ?? { endpoint: item.endpoint, active: 0, dead: 0 };
    row.active += 1;
    endpoints.set(item.endpoint, row);
  }
  for (const item of dead) {
    const row = endpoints.get(item.endpoint) ?? { endpoint: item.endpoint, active: 0, dead: 0 };
    row.dead += 1;
    endpoints.set(item.endpoint, row);
  }
  const byEndpoint = [...endpoints.values()].sort((a, b) => a.endpoint.localeCompare(b.endpoint));
  for (const item of dead) {
    const reason = typeof item.error === 'string' && item.error.length > 0
      ? item.error
      : (item.lastFailure?.code ?? 'unknown');
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  const all = [
    ...items.map((item) => ({ item, failure: failureOf(item) })),
    ...dead.map((item) => ({ item, failure: failureOf(item) })),
    ...replaced.map((item) => ({ item, failure: failureOf(item) })),
    ...pending.map((item) => ({ item, failure: failureOf(item) })),
  ];
  const conflicts = all
    .filter((entry) => entry.failure && (entry.failure.disposition === 'conflict'
      || entry.failure.code === 'revision_mismatch'
      || entry.failure.code === 'checkpoint_lease_held'))
    .sort((a, b) => b.failure.at - a.failure.at);
  const latest = conflicts[0];
  const ambiguous = all
    .map((entry) => ({ item: entry.item, failure: ambiguityOf(entry.item) ?? entry.failure }))
    .filter((entry) => entry.failure && (entry.failure.possibleCommit === true
      || entry.failure.code === 'timeout'
      || entry.failure.code === 'network_error'
      || entry.failure.code === 'partial_failure'))
    .map(({ item, failure }) => ({
      requestId: item.requestId,
      endpoint: item.endpoint,
      operation: operationOf(item),
      ...(failure.stage ? { stage: failure.stage } : {}),
      reason: failure.code,
      at: failure.at,
      ageMs: Math.max(0, now - failure.at),
      possiblyCommitted: true,
      hint: 'may_have_been_committed',
      reconciliation: 'read_authoritative_objects',
      lineageRootId: lineageRootOf(item),
      generation: generationOf(item),
      splitDepth: splitDepthOf(item),
      state: typeof item.state === 'string' ? item.state : 'active',
      ...(isObject(item.committed) ? {
        committedObjects: {
          records: Array.isArray(item.committed.records) ? item.committed.records.map((entry) => entry?.id).filter((id) => typeof id === 'string') : [],
          details: Array.isArray(item.committed.details) ? item.committed.details.map((entry) => entry?.id).filter((id) => typeof id === 'string') : [],
          objects: Array.isArray(item.committed.objects) ? item.committed.objects.map((entry) => entry?.id).filter((id) => typeof id === 'string') : [],
        },
      } : {}),
    }))
    .sort((a, b) => b.at - a.at);
  const lineages = new Map();
  const applyLineage = (item, { active = false, dead: isDead = false, replaced: isReplaced = false, pending: isPending = false } = {}) => {
    const root = lineageRootOf(item);
    const row = lineages.get(root) ?? {
      lineageRootId: root,
      generation: generationOf(item),
      splitDepth: splitDepthOf(item),
      active: 0,
      dead: 0,
      replaced: 0,
      pending: 0,
      ambiguous: false,
      normalizationError: null,
    };
    row.generation = Math.max(row.generation, generationOf(item));
    row.splitDepth = Math.max(row.splitDepth, splitDepthOf(item));
    if (active) row.active += 1;
    if (isDead) row.dead += 1;
    if (isReplaced) row.replaced += 1;
    if (isPending) row.pending += 1;
    if (ambiguityOf(item)) row.ambiguous = true;
    if (typeof item.meta?.lineageNormalizationError === 'string') {
      row.normalizationError ??= item.meta.lineageNormalizationError;
    }
    lineages.set(root, row);
  };
  for (const item of items) applyLineage(item, { active: true });
  for (const item of dead) applyLineage(item, { dead: true });
  for (const item of replaced) applyLineage(item, { replaced: true });
  for (const item of pending) applyLineage(item, { pending: true });
  const normalizationErrors = [...all]
    .filter(({ item }) => typeof item.meta?.lineageNormalizationError === 'string')
    .map(({ item }) => ({ id: item.id, error: item.meta.lineageNormalizationError }));
  return {
    active: items.length,
    dead: dead.length,
    replaced: replaced.length,
    pending: pending.length,
    normalizationBlocked: normalizationErrors.length,
    normalizationErrors,
    lineages: [...lineages.values()].sort((a, b) => a.lineageRootId.localeCompare(b.lineageRootId)),
    byOperation,
    byEndpoint,
    deadReasons: [...reasons.entries()].map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    lastConflict: latest
      ? {
        code: latest.failure.code,
        at: latest.failure.at,
        endpoint: latest.item.endpoint,
        operation: operationOf(latest.item),
        requestId: latest.item.requestId,
        ...(typeof latest.failure.status === 'number' ? { status: latest.failure.status } : {}),
        ...(typeof latest.failure.details?.currentRevision === 'number'
          ? { currentRevision: latest.failure.details.currentRevision } : {}),
        ...(typeof latest.failure.details?.expectedRevision === 'number'
          ? { expectedRevision: latest.failure.details.expectedRevision }
          : isObject(latest.item.body) && typeof latest.item.body.expectedRevision === 'number'
            ? { expectedRevision: latest.item.body.expectedRevision } : {}),
        ...(typeof latest.failure.details?.hostId === 'string'
          ? { hostId: latest.failure.details.hostId } : {}),
        ...(typeof latest.failure.details?.until === 'number'
          ? { until: latest.failure.details.until } : {}),
        ...(latest.failure.stage ? { stage: latest.failure.stage } : {}),
      }
      : null,
    ambiguous,
  };
}

async function projectOutboxLineagesForCli(items) {
  try {
    const moduleUrl = new URL('../../memory-runtime/dist/sidecar/local-layer.js', import.meta.url);
    const module = await import(moduleUrl.href);
    if (typeof module.projectOutboxLineages !== 'function') return null;
    return module.projectOutboxLineages(items);
  } catch {
    return null;
  }
}

function applyLineageProjection(items, projection) {
  if (!projection) return items;
  return items.map((item) => {
    const projected = projection.get(item.id);
    if (!projected) return item;
    const meta = isObject(item.meta) ? item.meta : {};
    const nextMeta = { ...meta };
    if (projected.normalizationError) nextMeta.lineageNormalizationError = projected.normalizationError;
    else delete nextMeta.lineageNormalizationError;
    return {
      ...item,
      ...(typeof projected.lineageRootId === 'string'
        ? { lineageRootId: projected.lineageRootId } : {}),
      generation: projected.generation,
      splitDepth: projected.splitDepth,
      ...(typeof projected.createdAt === 'number' ? { createdAt: projected.createdAt } : {}),
      ...(Object.keys(nextMeta).length > 0 ? { meta: nextMeta } : { meta: undefined }),
    };
  });
}

async function readRevivalIntentCount(dataDir) {
  let entries;
  try {
    entries = await readdir(join(dataDir, 'outbox', OUTBOX_REVIVE_DIR), { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const record = await readJson(join(dataDir, 'outbox', OUTBOX_REVIVE_DIR, entry.name));
    if (isObject(record) && record.version === 1 && typeof record.id === 'string') count += 1;
  }
  return count;
}

export async function inspectMemoryRuntimeOutbox(dataDir, { now = Date.now(), includeItems = false } = {}) {
  // doctor/list 只读投影，不写盘；持久化 normalize 仅通过 mutation+lineage lock 的迁移入口。
  const rawActive = await readOutboxDir(join(dataDir, 'outbox'));
  const rawDead = await readOutboxDir(join(dataDir, 'outbox', 'dead'));
  const rawReplaced = await readOutboxDir(join(dataDir, 'outbox', OUTBOX_REPLACED_DIR));
  const rawPending = await readOutboxDir(join(dataDir, 'outbox', OUTBOX_PENDING_DIR));
  const projection = await projectOutboxLineagesForCli([
    ...rawActive, ...rawDead, ...rawReplaced, ...rawPending,
  ]);
  const active = applyLineageProjection(rawActive, projection);
  const dead = applyLineageProjection(rawDead, projection);
  const replaced = applyLineageProjection(rawReplaced, projection);
  const pending = applyLineageProjection(rawPending, projection);
  const summary = aggregate(active, dead, now, replaced, pending);
  const revivalPending = await readRevivalIntentCount(dataDir);
  const oldestAt = active.reduce((oldest, item) => oldest === null ? item.createdAt : Math.min(oldest, item.createdAt), null);
  const deadOldestAt = dead.reduce((oldest, item) => {
    const at = typeof item.deadAt === 'number' ? item.deadAt : item.createdAt;
    return oldest === null ? at : Math.min(oldest, at);
  }, null);
  return {
    ...summary,
    revivalPending,
    oldestAgeMs: oldestAt === null ? null : Math.max(0, now - oldestAt),
    deadOldestAgeMs: deadOldestAt === null ? null : Math.max(0, now - deadOldestAt),
    ...(includeItems ? {
      items: [
        ...active.map((item) => outboxMetadata(item)),
        ...dead.map((item) => outboxMetadata(item, { dead: true })),
        ...replaced.map((item) => outboxMetadata(item, { replaced: true })),
        ...pending.map((item) => outboxMetadata(item, { pending: true })),
      ],
    } : {}),
  };
}

function diagnosticError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** 与 sidecar `assertSafeDataDir` 同一规则：不得写 MCP daemon 的 runtime 安装根。 */
export function assertSafeMemoryRuntimeDataDir(dataDir, home) {
  const resolvedHome = resolve(home ?? process.env.MEBULAR_HOME ?? process.cwd());
  const resolvedData = resolve(dataDir);
  const homeRuntime = join(resolvedHome, 'runtime');
  const underHomeRuntime = resolvedData === homeRuntime || resolvedData.startsWith(`${homeRuntime}${sep}`);
  const normalized = resolvedData.split(sep).join('/');
  const underCloudRuntime = /\/runtime\/\d+\.\d+\.\d+(?:[-+][^/]*)?(?:\/|$)/.test(normalized);
  const isRuntimeDir = basename(resolvedData) === 'runtime';
  if (underHomeRuntime || underCloudRuntime || isRuntimeDir) {
    throw diagnosticError('data_dir_forbidden', 'sidecar 数据目录不能指向 MCP daemon 的 runtime 安装根');
  }
  return resolvedData;
}

function pidAliveDefault(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

const PROCESS_START_TIME = Math.floor(Date.now() - process.uptime() * 1000);
const PROCESS_START_TOLERANCE_MS = 5_000;

function processStartTimeOfPid(pid) {
  if (pid === process.pid) return PROCESS_START_TIME;
  if (process.platform === 'win32') return null;
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 1_000,
    }).trim();
    if (output.length === 0) return null;
    const parsed = Date.parse(output);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** lease 参与续租/诊断，但不参与身份判定；PID+startTime 匹配的活进程永不当作停止。 */
function processIdentityLive(pid, recordedStartTime, pidAlive = pidAliveDefault) {
  if (!pidAlive(pid)) return false;
  const actual = processStartTimeOfPid(pid);
  if (actual === null) return true;
  if (typeof recordedStartTime !== 'number') return true;
  return Math.abs(actual - recordedStartTime) <= PROCESS_START_TOLERANCE_MS;
}

async function assertOutboxMutable(dataDir, id, {
  now = Date.now(),
  pidAlive = pidAliveDefault,
} = {}) {
  const lock = await readJson(join(dataDir, 'start.lock'));
  if (isObject(lock) && Number.isInteger(lock.pid) && pidAlive(lock.pid)) {
    throw diagnosticError('sidecar_running', 'sidecar 正在运行：拒绝修改 outbox');
  }
  const rotationLock = await readJson(join(dataDir, 'outbox', OUTBOX_ROTATION_LOCK_FILE));
  if (isObject(rotationLock)
    && Number.isInteger(rotationLock.pid)
    && processIdentityLive(rotationLock.pid, rotationLock.processStartTime, pidAlive)) {
    throw diagnosticError('rotation_lock_held', 'outbox rotation 正在执行：拒绝修改 outbox');
  }
  const active = await readJson(join(dataDir, 'outbox', `${id}.json`));
  if (isObject(active)
    && typeof active.replayLeaseUntil === 'number'
    && active.replayLeaseUntil > now) {
    throw diagnosticError('outbox_in_flight', 'outbox 项正在重放：拒绝重建或清理');
  }
}

export async function rebuildMemoryRuntimeOutboxItem(dataDir, id, {
  expectedRevision,
  now = Date.now(),
  pidAlive = pidAliveDefault,
} = {}) {
  if (typeof id !== 'string' || !OUTBOX_ITEM_RE.test(id)) {
    throw diagnosticError('invalid_outbox_item', 'outbox id 格式非法');
  }
  if (expectedRevision !== undefined) {
    if (typeof expectedRevision !== 'number'
      || !Number.isSafeInteger(expectedRevision)
      || expectedRevision < 0) {
      throw diagnosticError('usage', '--expected-revision 必须是非负安全整数');
    }
  }
  await assertOutboxMutable(dataDir, id, { now, pidAlive });
  const outbox = await loadCliOutbox(dataDir, now);
  const item = await outbox.rebuildForCli(id, {
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    now,
  });
  return outboxMetadata(item);
}

export async function purgeMemoryRuntimeOutboxItem(dataDir, id, {
  now = Date.now(),
  pidAlive = pidAliveDefault,
} = {}) {
  if (typeof id !== 'string' || !OUTBOX_ITEM_RE.test(id)) {
    throw diagnosticError('invalid_outbox_item', 'outbox id 格式非法');
  }
  await assertOutboxMutable(dataDir, id, { now, pidAlive });
  const outbox = await loadCliOutbox(dataDir, now);
  return outbox.purgeForCli(id, { now });
}

export async function requeueMemoryRuntimeOutboxItem(dataDir, id, {
  now = Date.now(),
  pidAlive = pidAliveDefault,
} = {}) {
  if (typeof id !== 'string' || !OUTBOX_ITEM_RE.test(id)) {
    throw diagnosticError('invalid_outbox_item', 'outbox id 格式非法');
  }
  await assertOutboxMutable(dataDir, id, { now, pidAlive });
  const outbox = await loadCliOutbox(dataDir, now);
  const item = await outbox.requeueForCli(id, { now });
  return outboxMetadata(item);
}

export async function resetLineageMemoryRuntimeOutboxItem(dataDir, id, {
  yes = false,
  now = Date.now(),
  pidAlive = pidAliveDefault,
} = {}) {
  if (typeof id !== 'string' || !OUTBOX_ITEM_RE.test(id)) {
    throw diagnosticError('invalid_outbox_item', 'outbox id 格式非法');
  }
  if (yes !== true) {
    throw diagnosticError('usage', 'reset-lineage 需要显式 --yes');
  }
  await assertOutboxMutable(dataDir, id, { now, pidAlive });
  const outbox = await loadCliOutbox(dataDir, now);
  const item = await outbox.resetLineageForCli(id, { now });
  return outboxMetadata(item);
}

export async function resolveAmbiguousMemoryRuntimeOutboxItem(dataDir, id, {
  notCommitted = false,
  yes = false,
  now = Date.now(),
  pidAlive = pidAliveDefault,
} = {}) {
  if (typeof id !== 'string' || !OUTBOX_ITEM_RE.test(id)) {
    throw diagnosticError('invalid_outbox_item', 'outbox id 格式非法');
  }
  if (notCommitted !== true || yes !== true) {
    throw diagnosticError('usage', 'resolve 需要显式 --not-committed --yes（确认权威回读未提交）');
  }
  await assertOutboxMutable(dataDir, id, { now, pidAlive });
  const outbox = await loadCliOutbox(dataDir, now);
  const result = await outbox.resolveAmbiguousForCli(id, { now });
  return {
    ...outboxMetadata(result.item),
    resolvedLineageMembers: result.resolvedLineageMembers,
  };
}

async function loadCliOutbox(dataDir, now) {
  const BoundedOutbox = await loadBoundedOutboxForCli();
  return new BoundedOutbox({
    root: join(dataDir, 'outbox'),
    deadRoot: join(dataDir, 'outbox', 'dead'),
    now: () => now,
  });
}

async function loadBoundedOutboxForCli() {
  try {
    const moduleUrl = new URL('../../memory-runtime/dist/sidecar/local-layer.js', import.meta.url);
    const module = await import(moduleUrl.href);
    if (typeof module.BoundedOutbox !== 'function') throw new Error('BoundedOutbox 未导出');
    return module.BoundedOutbox;
  } catch (error) {
    throw diagnosticError(
      'outbox_rotate_unavailable',
      `body-change rotation 需要已构建的 memory-runtime dist（${error?.message ?? 'import failed'}）；本 PR 明确拒绝而不是原地改 body`,
    );
  }
}

/**
 * 生产 body-change 入口：统一走 BoundedOutbox mutation+lineage lock 与
 * recovery/normalize fail-closed（parent -> replaced/、新 outbox ID、新 requestId、generation+1）。
 */
export async function rotateMemoryRuntimeOutboxItem(dataDir, id, {
  expectedRevision,
  now = Date.now(),
  pidAlive = pidAliveDefault,
} = {}) {
  if (typeof id !== 'string' || !OUTBOX_ITEM_RE.test(id)) {
    throw diagnosticError('invalid_outbox_item', 'outbox id 格式非法');
  }
  if (typeof expectedRevision !== 'number'
    || !Number.isSafeInteger(expectedRevision)
    || expectedRevision < 0) {
    throw diagnosticError('usage', '--expected-revision 必须是非负安全整数');
  }
  await assertOutboxMutable(dataDir, id, { now, pidAlive });
  const outbox = await loadCliOutbox(dataDir, now);
  const result = await outbox.rotateBodyChangeForCli(id, { expectedRevision, now });
  return {
    item: outboxMetadata(result.child),
    parent: outboxMetadata(result.parent, { replaced: true }),
  };
}

async function readOutboxReaders(dataDir, { now = Date.now(), pidAlive = pidAliveDefault } = {}) {
  const root = join(dataDir, 'outbox', OUTBOX_READERS_DIR);
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const readers = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const path = join(root, entry.name);
    const reader = await readJson(path);
    if (!isObject(reader)
      || typeof reader.instanceId !== 'string'
      || typeof reader.pid !== 'number'
      || typeof reader.processStartTime !== 'number') {
      await rm(path, { force: true }).catch(() => undefined);
      continue;
    }
    // 过期 lease 不能把仍存活的 PID 当作停止；只有 PID 死/复用才清理。
    if (!processIdentityLive(reader.pid, reader.processStartTime, pidAlive)) {
      await rm(path, { force: true }).catch(() => undefined);
      continue;
    }
    readers.push({
      instanceId: reader.instanceId,
      version: typeof reader.version === 'string' ? reader.version : 'pre-C1',
      pid: reader.pid,
      startedAt: typeof reader.startedAt === 'number' ? reader.startedAt : null,
      heartbeatAt: typeof reader.heartbeatAt === 'number' ? reader.heartbeatAt : null,
      leaseUntil: typeof reader.leaseUntil === 'number' ? reader.leaseUntil : null,
      leaseExpired: typeof reader.leaseUntil === 'number' ? reader.leaseUntil <= now : true,
      readOnly: reader.readOnly === true,
    });
  }
  return readers.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.instanceId.localeCompare(b.instanceId));
}

function lockHolder(path, { pidAlive }) {
  return readJson(path).then((record) => {
    if (!isObject(record) || typeof record.pid !== 'number') return null;
    if (!pidAlive(record.pid)) return null;
    return { pid: record.pid, leaseUntil: typeof record.leaseUntil === 'number' ? record.leaseUntil : null };
  });
}

export async function inspectMemoryRuntimeOutboxRotation(dataDir, {
  home,
  now = Date.now(),
  pidAlive = pidAliveDefault,
  readerFloor = null,
} = {}) {
  const armPath = join(dataDir, 'outbox', OUTBOX_ROTATION_ARM_FILE);
  const arm = await readJson(armPath);
  const activeArm = isObject(arm) && typeof arm.expiresAt === 'number' && arm.expiresAt > now ? arm : null;
  const startLock = await lockHolder(join(dataDir, 'start.lock'), { now, pidAlive });
  const daemonLockPaths = [join(dataDir, 'daemon.lock')];
  if (typeof home === 'string' && home.length > 0) {
    daemonLockPaths.push(join(home, 'runtime', 'runtime-start.lock'));
  }
  let daemonLock = null;
  for (const path of daemonLockPaths) {
    daemonLock = await lockHolder(path, { now, pidAlive });
    if (daemonLock) break;
  }
  const readers = await readOutboxReaders(dataDir, { now, pidAlive });
  return {
    armed: activeArm !== null,
    arm: activeArm
      ? {
        armedAt: activeArm.armedAt,
        expiresAt: activeArm.expiresAt,
        remainingMs: Math.max(0, activeArm.expiresAt - now),
        readersStopped: activeArm.readersStopped === true,
      }
      : null,
    readers,
    readerFloor: readerFloor === 'C1' ? 'C1' : null,
    startLock,
    daemonLock,
    canArm: activeArm === null && readers.length === 0 && startLock === null && daemonLock === null,
  };
}

/**
 * `outbox rotation arm --readers-stopped`：quiet window 内无 reader 心跳、无 sidecar/daemon
 * 启动锁，并由操作员显式确认旧 reader 已停止。TTL 固定 10 分钟。
 */
export async function armMemoryRuntimeOutboxRotation(dataDir, {
  home,
  readersStopped = false,
  now = Date.now(),
  pidAlive = pidAliveDefault,
} = {}) {
  if (readersStopped !== true) {
    throw diagnosticError('usage', 'rotation arm 需要显式 --readers-stopped：确认所有旧 reader 已停止');
  }
  const readers = await readOutboxReaders(dataDir, { now, pidAlive });
  if (readers.length > 0) {
    throw diagnosticError('rotation_readers_running', '仍有活跃 reader 心跳：先停止所有 sidecar/旧 reader');
  }
  const startLock = await lockHolder(join(dataDir, 'start.lock'), { now, pidAlive });
  if (startLock) {
    throw diagnosticError('rotation_readers_running', 'memory-runtime sidecar 仍在运行：拒绝 arm');
  }
  const daemonLockPaths = [join(dataDir, 'daemon.lock')];
  if (typeof home === 'string' && home.length > 0) {
    daemonLockPaths.push(join(home, 'runtime', 'runtime-start.lock'));
  }
  for (const path of daemonLockPaths) {
    if (await lockHolder(path, { now, pidAlive })) {
      throw diagnosticError('rotation_readers_running', 'MCP daemon 启动锁仍存活：拒绝 arm');
    }
  }
  const armPath = join(dataDir, 'outbox', OUTBOX_ROTATION_ARM_FILE);
  const existing = await readJson(armPath);
  if (isObject(existing) && typeof existing.expiresAt === 'number' && existing.expiresAt > now) {
    throw diagnosticError('rotation_already_armed', 'rotation 已完成 arm；等待过期或执行 rotation');
  }
  const arm = {
    version: 1,
    armedAt: now,
    expiresAt: now + OUTBOX_ROTATION_ARM_TTL_MS,
    readersStopped: true,
  };
  await mkdir(join(dataDir, 'outbox'), { recursive: true, mode: 0o700 });
  await writeJsonAtomic(armPath, arm);
  return inspectMemoryRuntimeOutboxRotation(dataDir, { home, now, pidAlive });
}

async function directoryBytes(root) {
  let total = 0;
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      total += await directoryBytes(path);
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      total += (await stat(path)).size;
    } catch {
      // ignore
    }
  }
  return total;
}

export async function memoryRuntimeDiskUsage(dataDir) {
  const [staging, cache, outbox, logs, models] = await Promise.all([
    directoryBytes(join(dataDir, 'staging')),
    directoryBytes(join(dataDir, 'cache')),
    directoryBytes(join(dataDir, 'outbox')),
    directoryBytes(join(dataDir, 'logs')),
    directoryBytes(join(dataDir, 'models')),
  ]);
  const traceBytes = await stat(join(dataDir, 'traces.jsonl')).then((info) => info.size).catch(() => 0);
  return {
    stagingBytes: staging,
    traceBytes,
    cacheBytes: cache,
    outboxBytes: outbox,
    logsBytes: logs,
    modelsBytes: models,
    totalBytes: staging + traceBytes + cache + outbox + logs + models,
  };
}

async function countJsonFiles(root) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    count += 1;
  }
  return count;
}

async function countJsonlLines(file) {
  try {
    const text = await readFile(file, 'utf8');
    return text.split('\n').filter((line) => line.trim().length > 0).length;
  } catch {
    return 0;
  }
}

export async function inspectMemoryRuntimeLocalCounts(dataDir) {
  const [stagingChunks, traces, cacheEntries, detailCacheEntries, outbox, dead, replaced] = await Promise.all([
    countJsonlLines(join(dataDir, 'staging', 'chunks.jsonl')),
    countJsonlLines(join(dataDir, 'traces.jsonl')),
    countJsonFiles(join(dataDir, 'cache')),
    countJsonFiles(join(dataDir, 'cache', 'details')),
    countJsonFiles(join(dataDir, 'outbox')),
    countJsonFiles(join(dataDir, 'outbox', 'dead')),
    countJsonFiles(join(dataDir, 'outbox', OUTBOX_REPLACED_DIR)),
  ]);
  return {
    stagingChunks,
    traces,
    cacheEntries,
    detailCacheEntries,
    outboxItems: outbox,
    deadItems: dead,
    replacedItems: replaced,
  };
}


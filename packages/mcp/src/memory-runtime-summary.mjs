// Memory Runtime 只读摘要 wrapper（MCP CLI status/doctor/logs 专用）。
//
// 只读打开 sidecar 自己写入的脱敏 JSONL、outbox 元数据与 reconcile 摘要；
// 不写盘、不提供任何 mutation 函数、不提示任何操作命令。
// 详细的只读 inspect/diagnostics 实现保留在 memory-runtime-diagnostics.mjs 内部/测试面。

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  assertSafeMemoryRuntimeDataDir,
  inspectMemoryRuntimeLocalCounts,
  inspectMemoryRuntimeOutbox,
  memoryRuntimeDiskUsage,
  memoryRuntimeLogStatus,
  readMemoryRuntimeLogs,
  sanitizeMemoryRuntimeEvent,
} from './memory-runtime-diagnostics.mjs';

export { assertSafeMemoryRuntimeDataDir };

const MAX_TERMINAL_CONFLICTS = 20;
const SAFE_KEY_RE = /^(?:code|reason|state|status|at|statusCode|stage|disposition|requestId|endpoint|operation|lineageRootId|generation|splitDepth)$/;
const SAFE_TEXT_RE = /[\u0000-\u001f\u007f]/g;

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeScalar(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.replace(SAFE_TEXT_RE, '').slice(0, 128);
  return null;
}

function sanitizeConflictView(value) {
  if (!isObject(value)) return null;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!SAFE_KEY_RE.test(key)) continue;
    const scalar = safeScalar(entry);
    if (scalar !== null) out[key] = scalar;
  }
  return Object.keys(out).length > 0 ? out : null;
}

async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, 'utf-8'));
  } catch {
    return null;
  }
}

async function readdirSafe(path) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function countJsonFiles(path) {
  const entries = await readdirSafe(path);
  let count = 0;
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.json')) count += 1;
  }
  return count;
}

function normalizeJobStatus(record) {
  const raw = isObject(record)
    ? (record.status ?? record.state ?? record.outcome)
    : null;
  if (typeof raw !== 'string') return 'other';
  const normalized = raw.replace(/-/g, '_').toLowerCase();
  if (normalized === 'pending') return 'pending';
  if (normalized === 'leased') return 'leased';
  if (normalized === 'blocked') return 'blocked';
  if (normalized === 'conflict_terminal') return 'conflictTerminal';
  if (normalized === 'done' || normalized === 'completed') return 'done';
  return 'other';
}

function normalizeConflictStatus(record) {
  const raw = isObject(record)
    ? (record.status ?? record.state)
    : null;
  const normalized = typeof raw === 'string' ? raw.replace(/-/g, '_').toLowerCase() : '';
  if (normalized === 'reconcile_pending' || normalized === 'pending' || normalized === 'open' || normalized === '') {
    return 'pending';
  }
  if (normalized === 'terminal' || normalized === 'conflict_terminal') return 'terminal';
  // 未知状态单独计数，不误判为 terminal / 终态冲突 / degraded warning。
  return 'other';
}

async function summarizeReconcile(dataDir) {
  const jobs = { pending: 0, leased: 0, blocked: 0, conflictTerminal: 0, done: 0, other: 0 };
  const jobEntries = await readdirSafe(join(dataDir, 'reconcile', 'jobs'));
  for (const entry of jobEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const record = await readJson(join(dataDir, 'reconcile', 'jobs', entry.name));
    jobs[normalizeJobStatus(record)] += 1;
  }
  const conflicts = { pending: 0, terminal: 0, other: 0 };
  const terminalConflicts = [];
  const conflictEntries = await readdirSafe(join(dataDir, 'reconcile', 'conflicts'));
  for (const entry of conflictEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const record = await readJson(join(dataDir, 'reconcile', 'conflicts', entry.name));
    const status = normalizeConflictStatus(record);
    conflicts[status] += 1;
    if (status === 'terminal' && terminalConflicts.length < MAX_TERMINAL_CONFLICTS) {
      const view = sanitizeConflictView(isObject(record?.terminalConflict) ? record.terminalConflict : record);
      if (view) {
        terminalConflicts.push({
          id: safeScalar(record?.id ?? record?.jobId ?? entry.name.slice(0, -5)),
          source: 'reconcile',
          ...view,
        });
      }
    }
  }
  const deadEntries = await readdirSafe(join(dataDir, 'outbox', 'dead'));
  for (const entry of deadEntries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const item = await readJson(join(dataDir, 'outbox', 'dead', entry.name));
    if (!isObject(item)) continue;
    const rawConflict = isObject(item.meta?.terminalConflict)
      ? item.meta.terminalConflict
      : (isObject(item.terminalConflict) ? item.terminalConflict : null);
    const isAmbiguousTerminal = item.error === 'reconcile_conflict_ambiguous';
    if (!rawConflict && !isAmbiguousTerminal) continue;
    if (terminalConflicts.length >= MAX_TERMINAL_CONFLICTS) break;
    const view = sanitizeConflictView(rawConflict);
    terminalConflicts.push({
      id: safeScalar(item.id),
      requestId: safeScalar(item.requestId),
      endpoint: safeScalar(item.endpoint),
      reason: safeScalar(item.error ?? rawConflict?.code ?? rawConflict?.reason),
      ...(typeof item.deadAt === 'number' ? { at: item.deadAt } : {}),
      ...(view ? { terminalConflict: view } : {}),
    });
  }
  return {
    replayMarkers: await countJsonFiles(join(dataDir, 'outbox', 'reconcile')),
    jobs,
    conflicts,
    reintentPending: await countJsonFiles(join(dataDir, 'outbox', 'reintent')),
    reintentTerminal: await countJsonFiles(join(dataDir, 'outbox', 'reintent-terminal')),
    protected: (await countJsonFiles(join(dataDir, 'outbox', 'reconcile', 'protected')))
      + (await countJsonFiles(join(dataDir, 'reconcile', 'protected'))),
    terminalConflicts,
  };
}

function buildWarnings(outbox, reconcile) {
  const warnings = [];
  if (outbox.dead > 0) {
    warnings.push(`${outbox.dead} 个 dead 操作：自动维护将按状态收口，或进入可见的终态冲突`);
  }
  if (outbox.lastConflict) {
    warnings.push(`最近冲突 ${outbox.lastConflict.code}（requestId=${outbox.lastConflict.requestId}）`);
  }
  if (outbox.ambiguous.length > 0) {
    warnings.push('存在超时/部分写入：结果未知，自动维护将做权威回读对账，不能当作已提交');
  }
  if ((outbox.normalizationBlocked ?? 0) > 0) {
    warnings.push(`存在 ${outbox.normalizationBlocked} 个无法安全 normalization 的 lineage 项：自动维护保持 fail-closed`);
  }
  if ((outbox.pending ?? 0) > 0) {
    warnings.push(`存在 ${outbox.pending} 个 pending replacement：自动 recovery 将幂等收口`);
  }
  if ((outbox.revivalPending ?? 0) > 0) {
    warnings.push(`存在 ${outbox.revivalPending} 个 pending revival intent：自动 recovery 将幂等收口`);
  }
  if (reconcile.terminalConflicts.length > 0) {
    warnings.push(`存在 ${reconcile.terminalConflicts.length} 个终态冲突：自动维护不再重试，需通过正常写操作消解`);
  }
  return warnings;
}

/** 只读 outbox + reconcile 摘要与自动维护状态 warnings（不含任何操作命令提示）。 */
export async function summarizeMemoryRuntime(dataDir, { now = Date.now() } = {}) {
  const full = await inspectMemoryRuntimeOutbox(dataDir, { now });
  const outbox = {
    active: full.active,
    dead: full.dead,
    replaced: full.replaced,
    pending: full.pending,
    revivalPending: full.revivalPending,
    oldestAgeMs: full.oldestAgeMs,
    deadOldestAgeMs: full.deadOldestAgeMs,
    byOperation: full.byOperation,
    byEndpoint: full.byEndpoint,
    deadReasons: full.deadReasons,
    lastConflict: full.lastConflict,
    ambiguous: full.ambiguous,
    normalizationBlocked: full.normalizationBlocked ?? 0,
    normalizationErrors: full.normalizationErrors ?? [],
    lineages: full.lineages,
  };
  const reconcile = await summarizeReconcile(dataDir);
  const warnings = buildWarnings(outbox, reconcile);
  const degraded = outbox.dead > 0
    || outbox.ambiguous.length > 0
    || outbox.normalizationBlocked > 0
    || outbox.pending > 0
    || outbox.revivalPending > 0
    || reconcile.terminalConflicts.length > 0;
  return { outbox, reconcile, warnings, degraded };
}

/** status 只读摘要：与 doctor 共享同一 outbox/reconcile 投影。 */
export async function summarizeMemoryRuntimeStatus(dataDir, { now = Date.now() } = {}) {
  return summarizeMemoryRuntime(dataDir, { now });
}

/** logs 只读视图：读取并二次脱敏截断后的日志与轮转状态。 */
export async function summarizeMemoryRuntimeLogs(dataDir, { limit = 50 } = {}) {
  const [parsedEntries, log] = await Promise.all([
    readMemoryRuntimeLogs(dataDir, { limit }),
    memoryRuntimeLogStatus(dataDir),
  ]);
  return {
    entries: parsedEntries.map((entry) => sanitizeMemoryRuntimeEvent(entry)),
    log,
  };
}

/** doctor 只读摘要：outbox/reconcile/warnings + 本地计数/磁盘/日志。 */
export async function summarizeMemoryRuntimeDoctor(
  dataDir,
  { now = Date.now(), logLimit = 100 } = {},
) {
  const [summary, localCounts, disk, logView] = await Promise.all([
    summarizeMemoryRuntime(dataDir, { now }),
    inspectMemoryRuntimeLocalCounts(dataDir),
    memoryRuntimeDiskUsage(dataDir),
    summarizeMemoryRuntimeLogs(dataDir, { limit: logLimit }),
  ]);
  return {
    ...summary,
    counts: {
      staging: localCounts.stagingChunks,
      traces: localCounts.traces,
      cache: localCounts.cacheEntries,
      detailCache: localCounts.detailCacheEntries,
      outbox: summary.outbox.active,
      dead: summary.outbox.dead,
      replaced: summary.outbox.replaced,
      pending: summary.outbox.pending,
      revivalPending: summary.outbox.revivalPending,
    },
    disk,
    logs: logView.log,
    entries: logView.entries,
  };
}

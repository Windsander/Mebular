// Outbox enqueue/normalize/recovery/single-leaf mutation 入口。
import { randomUUID } from 'node:crypto';
import { readFile as readFileCallback, readFileSync, readdirSync, unlinkSync, type Dirent } from 'node:fs';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir, readJsonFile, writeJsonAtomic } from '../atomic-json.js';
import { type OutboxHost } from './host.js';
import { OUTBOX_LINEAGE_LOCKS_DIR, isExecutableOutboxState, isRotationIntent } from '../outbox-rotation.js';
import { blockedByParentOf, isAmbiguousItem, isOutboxItem, isReplacementIntent, itemBytes, minimizeOutboxValue, revivalIntentOf, sameEnqueueDefinition } from './codec.js';
import { type LineageNormalizationResult, hasLegacyLineageMetadata, normalizeLineageMembers } from './lineage.js';
import { LINEAGE_LOCK_WAIT_MS, OUTBOX_ITEM_RE, OUTBOX_MAX_QUEUE_MS } from './paths.js';
import { ensureOutboxIndexLocked, finalizeOutboxIndexAfterOwnWrite, indexHasLineageReference, indexPendingChildParent, indexPendingHit, indexStats, invalidateOutboxIndex, observeOutboxIndexPostLock, observeOutboxIndexPreLock, openOutboxStateVersionReader, readOutboxStateVersionSync, rememberActiveItem } from './state-index.js';
import { fsyncDirectoriesOnce } from './durable-write.js';
import { hashNormalizeBeforeContent, NormalizeJournalWriter, normalizeMaterializeRequiresChmod, replayNormalizeJournal, writeNormalizedFileNoFsync, writeNormalizedFilesNoFsync } from './normalize-journal.js';
import { createTransientLineageLockBatch, disposeTransientLineageLockBatch, pidAlive } from './locks.js';
import { LocalLayerError, type OutboxEnqueueInput, type OutboxEnqueueResult, type OutboxFailureView, type OutboxItem } from './types.js';
import { maintenanceLeaseFreshForOutbox, recoverReintentsUnderMutationLock } from './reintent.js';
import { reconcileDeletionReplacementsUnderLock } from './intents-replacement.js';

export function setRecoveryBlocked(host: OutboxHost, blocked: boolean): void {
    host.recoveryBlockedFlag = blocked;
  }

/** drain/dormant 期间任何会改写出站队列的动作都必须停止。 */
export function lifecycleWorkOpen(host: OutboxHost): boolean {
    return !host.lifecycle || host.lifecycle.acceptsWork();
  }

/** 同一 lease generation 才能写 dead/删除/修改 attempts；跨 drain/resume 的旧 attempt 只能 skipped。 */
export function lifecycleAllows(host: OutboxHost, item?: OutboxItem): boolean {
    const gate = host.lifecycle;
    if (!gate) return true;
    if (!gate.acceptsWork()) return false;
    if (item && typeof item.replayLeaseGeneration === 'number'
      && item.replayLeaseGeneration !== gate.generation()) return false;
    return true;
  }

export async function init(host: OutboxHost): Promise<void> {
    await ensurePrivateDir(host.root);
    await Promise.all([
      ensurePrivateDir(host.deadRoot),
      ensurePrivateDir(host.reconcileRoot),
      ensurePrivateDir(host.replacementPendingRoot),
      ensurePrivateDir(host.revivalIntentRoot),
      ensurePrivateDir(host.replacedRoot),
      ensurePrivateDir(host.readersRoot),
      ensurePrivateDir(host.locksRoot),
      ensurePrivateDir(join(host.root, OUTBOX_LINEAGE_LOCKS_DIR)),
    ]);
  }

/**
   * C1.1 legacy 数据归一化：旧 replaceWithRetryChild 把 generation 当拆批计数，
   * 这里按 replacementOf/replacedBy 的真实 edge 重算 generation/splitDepth。
   * 幂等；active/dead/replaced 全部覆盖；无法判定的 lineage 写 fail-closed marker。
   */
export async function normalizeLineages(host: OutboxHost, { now = host.now() }: { now?: number } = {}): Promise<{
    normalized: number;
    blocked: number;
    errors: Array<{ lineageRootId: string; error: string }>;
  }> {
    return host.exclusive(async () => {
      // 不在只读诊断路径上 init/创建目录：outbox root 不存在视为无 legacy 数据。
      const entries = await readdir(host.root).catch(() => null);
      if (entries === null) return { normalized: 0, blocked: 0, errors: [] };
      const owner = `normalize_${randomUUID()}`;
      // mutation lock 串行 rotation/CLI normalize；并发 normalize 有界等待后重读快照。
      const deadline = Date.now() + LINEAGE_LOCK_WAIT_MS;
      for (;;) {
        try {
          await host.acquireRotationLock(host.rotationLockPath(), 'mutation', owner, now);
          break;
        } catch (error) {
          if (!(error instanceof LocalLayerError) || error.code !== 'rotation_lock_held'
            || Date.now() >= deadline) throw error;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 20);
            timer.unref?.();
          });
        }
      }
      try {
        return await host.normalizeLineagesUnlocked(now);
      } finally {
        await host.releaseRotationLock(host.rotationLockPath(), owner);
      }
    });
  }

const SNAPSHOT_DIR = Symbol('normalizeSnapshotDir');
const SNAPSHOT_RAW = Symbol('normalizeSnapshotRaw');

type SnapshotOutboxItem = OutboxItem & {
  [SNAPSHOT_DIR]?: string;
  [SNAPSHOT_RAW]?: string;
};

interface NormalizeJob {
  members: OutboxItem[];
  error?: string;
  lineageRootId: string;
  lockRoots: string[];
}

interface NormalizeJobOutcome {
  normalized: number;
  blocked: number;
  errors: Array<{ lineageRootId: string; error: string }>;
  lockFailed: boolean;
}

// Bounded lineage jobs per wave balance journal group-commit amortization
// against concurrent parsed/write/journal buffers for the 300MiB RSS budget.
const NORMALIZE_JOB_CONCURRENCY = 128;
const NORMALIZE_MATERIALIZE_POOL_MIN_ITEMS = 4_096;
const NORMALIZE_MATERIALIZE_CHUNKS = 12;
const NORMALIZE_MATERIALIZE_CHUNK_CHARS = 256 * 1024;
const NORMALIZE_GC_MIN_ITEMS = 16_384;
const NORMALIZE_GC_PROGRESS_STEP = 16_384;
const NORMALIZE_GC_WAVE_JOB_STEP = 4_096;
const NORMALIZE_SNAPSHOT_READ_CONCURRENCY = 16;

let normalizeGcResolver: (() => void) | null | undefined;
function normalizeGarbageCollector(): (() => void) | null {
  if (normalizeGcResolver !== undefined) return normalizeGcResolver;
  const exposed = (globalThis as { gc?: () => void }).gc;
  if (typeof exposed === 'function') {
    normalizeGcResolver = exposed;
    return normalizeGcResolver;
  }
  let candidate: unknown;
  try {
    setFlagsFromString('--expose_gc');
    try {
      candidate = runInNewContext('gc');
    } finally {
      try { setFlagsFromString('--no-expose_gc'); } catch { /* best effort flag restore */ }
    }
    normalizeGcResolver = typeof candidate === 'function' ? candidate as () => void : null;
  } catch {
    normalizeGcResolver = null;
  }
  return normalizeGcResolver;
}

function runNormalizeGarbageCollection(diagnostic: NormalizeDiagnostic | null): void {
  const gc = normalizeGarbageCollector();
  if (!gc) return;
  const startedAt = diagnostic ? performance.now() : 0;
  gc();
  if (diagnostic) {
    diagnostic.addMetric('gc.count', 1);
    diagnostic.addMetric('gc.ms', performance.now() - startedAt);
  }
}

function collectNormalizeGarbage(
  minimumItems: number,
  itemCount: number,
  diagnostic: NormalizeDiagnostic | null,
): void {
  if (itemCount < minimumItems) return;
  runNormalizeGarbageCollection(diagnostic);
}

interface NormalizeDiagnostic {
  startRss: number;
  peakRss: number;
  startedAt: number;
  timer: NodeJS.Timeout | null;
  stages: Record<string, { ms: number; rss: number; heapUsed: number; heapTotal: number; external: number }>;
  metrics: Record<string, number>;
  stage(name: string): void;
  addMetric(name: string, value: number): void;
  finish(): void;
}

function createNormalizeDiagnostic(): NormalizeDiagnostic | null {
  if (process.env.MEBULAR_OUTBOX_NORMALIZE_DIAGNOSTIC !== '1') return null;
  const startedAt = performance.now();
  const startRss = process.memoryUsage.rss();
  const stages: Record<string, { ms: number; rss: number; heapUsed: number; heapTotal: number; external: number }> = {};
  const metrics: Record<string, number> = {};
  const diagnostic: NormalizeDiagnostic = {
    startRss,
    peakRss: startRss,
    startedAt,
    timer: null,
    stages,
    metrics,
    addMetric(name: string, value: number): void {
      metrics[name] = (metrics[name] ?? 0) + value;
    },
    stage(name: string): void {
      sample();
      const usage = process.memoryUsage();
      stages[name] = {
        ms: Math.round((performance.now() - startedAt) * 10) / 10,
        rss: usage.rss,
        heapUsed: usage.heapUsed,
        heapTotal: usage.heapTotal,
        external: usage.external,
      };
    },
    finish(): void {
      if (diagnostic.timer) clearInterval(diagnostic.timer);
      sample();
      const payload = JSON.stringify({
        elapsedMs: Math.round((performance.now() - startedAt) * 10) / 10,
        peakRss: diagnostic.peakRss,
        peakDeltaRss: Math.max(0, diagnostic.peakRss - diagnostic.startRss),
        stages: diagnostic.stages,
        metrics: Object.fromEntries(Object.entries(diagnostic.metrics).map(([key, value]) => [
          key,
          Math.round(value * 100) / 100,
        ])),
      });
      process.stderr.write(`[normalize.diagnostic] ${payload}\n`);
    },
  };
  const sample = (): number => {
    const rss = process.memoryUsage.rss();
    if (rss > diagnostic.peakRss) diagnostic.peakRss = rss;
    return rss;
  };
  diagnostic.timer = setInterval(sample, 50);
  diagnostic.timer.unref?.();
  return diagnostic;
}

async function runNormalizeJobs(
  jobs: readonly NormalizeJob[],
  concurrency: number,
  runJob: (job: NormalizeJob) => Promise<NormalizeJobOutcome>,
  onWaveComplete?: (waveJobCount: number, waveDurationMs: number) => void,
  runWave?: (wave: Array<{ index: number; job: NormalizeJob }>) => Promise<NormalizeJobOutcome[]>,
): Promise<NormalizeJobOutcome[]> {
  const results = new Array<NormalizeJobOutcome>(jobs.length);
  const started = new Array<boolean>(jobs.length).fill(false);
  const maxWave = Math.max(1, Math.min(concurrency, jobs.length));
  let startedCount = 0;
  while (startedCount < jobs.length) {
    // Select a disjoint wave of jobs: jobs sharing a lock root run in a later
    // wave, preserving sorted per-job lock order while keeping all jobs in a
    // wave aligned for one journal group-commit and parallel materialization.
    const wave: Array<{ index: number; job: NormalizeJob }> = [];
    const waveRoots = new Set<string>();
    for (let candidate = 0; candidate < jobs.length && wave.length < maxWave; candidate += 1) {
      if (started[candidate]) continue;
      const job = jobs[candidate]!;
      if (job.lockRoots.some((root) => waveRoots.has(root))) continue;
      started[candidate] = true;
      startedCount += 1;
      wave.push({ index: candidate, job });
      for (const root of job.lockRoots) waveRoots.add(root);
    }
    if (wave.length === 0) {
      throw new Error('normalize scheduler could not select a runnable lineage wave');
    }
    const waveStartedAt = performance.now();
    if (runWave) {
      const waveOutcomes = await runWave(wave);
      for (let waveIndex = 0; waveIndex < wave.length; waveIndex += 1) {
        results[wave[waveIndex]!.index] = waveOutcomes[waveIndex]!;
      }
    } else {
      const errors = await Promise.all(wave.map(async ({ index, job }) => {
        try {
          results[index] = await runJob(job);
          return null;
        } catch (error) {
          return error;
        } finally {
          // Snapshot members are no longer needed after their job completes; release
          // them wave-by-wave so 100k runs can reclaim item objects during execution.
          job.members.length = 0;
        }
      }));
      const firstError = errors.find((error) => error !== null);
      if (firstError !== undefined && firstError !== null) throw firstError;
    }
    onWaveComplete?.(wave.length, performance.now() - waveStartedAt);
  }
  return results;
}

interface NormalizeWrite {
  path: string;
  dir: string;
  text: string;
  beforeHash: string;
}

interface PreparedNormalizeJob {
  job: NormalizeJob;
  writes: NormalizeWrite[];
  blocked: number;
  errors: Array<{ lineageRootId: string; error: string }>;
}

function prepareNormalizeJob(
  host: OutboxHost,
  job: NormalizeJob,
  snapshotCurrent: boolean,
  diagnostic: NormalizeDiagnostic | null,
): PreparedNormalizeJob {
  const prepareStartedAt = diagnostic ? performance.now() : 0;
  let jobBlocked = 0;
  const jobErrors: Array<{ lineageRootId: string; error: string }> = [];
  const membersStartedAt = diagnostic ? performance.now() : 0;
  const jobResult: LineageNormalizationResult = job.error
    ? { values: new Map(), resetRootIds: new Set(), error: job.error }
    : normalizeLineageMembers(job.members);
  if (diagnostic) diagnostic.addMetric('wave.membersMs', performance.now() - membersStartedAt);
  if (jobResult.error) {
    jobBlocked += 1;
    jobErrors.push({ lineageRootId: job.lineageRootId, error: jobResult.error });
  }
  const writes: Array<{ path: string; dir: string; text: string; beforeHash: string }> = [];
  for (const member of job.members) {
    const snapshotMember = member as SnapshotOutboxItem;
    const dir = snapshotMember[SNAPSHOT_DIR];
    const snapshotRaw = snapshotMember[SNAPSHOT_RAW];
    if (!dir || snapshotRaw === undefined) continue;
    const path = dir === host.root
      ? host.pathFor(member.id)
      : dir === host.deadRoot
        ? host.deadPathFor(member.id)
        : host.replacedPathFor(member.id);
    // 双锁内重新读取当前路径/身份/定义；缺失或定义已变绝不写回，lease/owner 等并发字段保留。
    let current: OutboxItem;
    let rawForHash: string | null = null;
    if (snapshotCurrent) {
      const parseStartedAt = diagnostic ? performance.now() : 0;
      let parsed: unknown;
      try {
        parsed = JSON.parse(snapshotRaw) as unknown;
      } catch {
        continue;
      }
      if (diagnostic) {
        diagnostic.addMetric('wave.fastParseMs', performance.now() - parseStartedAt);
        diagnostic.addMetric('wave.fastParseCount', 1);
      }
      if (!isOutboxItem(parsed) || parsed.id !== member.id) continue;
      current = parsed;
      rawForHash = snapshotRaw;
    } else {
      let raw: string;
      const readStartedAt = diagnostic ? performance.now() : 0;
      try {
        raw = readFileSync(path, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        throw error;
      }
      if (diagnostic) {
        diagnostic.addMetric('wave.readMs', performance.now() - readStartedAt);
        diagnostic.addMetric('wave.readCount', 1);
      }
      const parseStartedAt = diagnostic ? performance.now() : 0;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw) as unknown;
      } catch {
        continue;
      }
      if (diagnostic) {
        diagnostic.addMetric('wave.parseMs', performance.now() - parseStartedAt);
        diagnostic.addMetric('wave.parseCount', 1);
      }
      if (!isOutboxItem(parsed) || parsed.id !== member.id) continue;
      current = parsed;
      let expected: unknown;
      try {
        expected = JSON.parse(snapshotRaw) as unknown;
      } catch {
        continue;
      }
      if (!isOutboxItem(expected)) continue;
      if (!host.sameNormalizationMemberDefinition(current, expected)) continue;
      rawForHash = raw;
    }
    const desired = jobResult.error ? null : jobResult.values.get(member.id) ?? null;
    const currentMeta = current.meta;
    let nextMeta = currentMeta;
    let metaChanged = false;
    if (jobResult.error) {
      const errorText = jobResult.error.slice(0, 256);
      if (currentMeta?.lineageNormalizationError !== errorText) {
        nextMeta = { ...(currentMeta ?? {}), lineageNormalizationError: errorText };
        metaChanged = true;
      }
    } else {
      const hadError = currentMeta?.lineageNormalizationError !== undefined;
      const reset = jobResult.resetRootIds.has(current.id);
      const hadReset = !reset && (
        currentMeta?.lineageResetAt !== undefined
        || currentMeta?.lineageResetFromGeneration !== undefined
      );
      if (hadError || hadReset) {
        const clone = { ...(currentMeta ?? {}) };
        delete clone.lineageNormalizationError;
        if (!reset) {
          delete clone.lineageResetAt;
          delete clone.lineageResetFromGeneration;
        }
        let hasKey = false;
        for (const _key in clone) { hasKey = true; break; }
        nextMeta = hasKey ? clone : undefined;
        metaChanged = true;
      }
    }
    // Original normalize always dropped an empty meta object when writing.
    if (nextMeta !== undefined) {
      let hasMetaKey = false;
      for (const _key in nextMeta) { hasMetaKey = true; break; }
      if (!hasMetaKey) nextMeta = undefined;
    }
    let nextRotationIntent = current.rotationIntent;
    let rotationChanged = false;
    let nextReplacementIntent = current.replacementIntent;
    let replacementChanged = false;
    if (desired && !jobResult.error) {
      const root = desired.lineageRootId;
      const currentRotation = current.rotationIntent;
      if (isRotationIntent(currentRotation) && isOutboxItem(currentRotation.child)) {
        const childGeneration = desired.generation + 1;
        const child = currentRotation.child;
        if (
          currentRotation.generation !== childGeneration
          || child.lineageRootId !== root
          || child.parentId !== current.id
          || child.generation !== childGeneration
          || child.splitDepth !== desired.splitDepth
        ) {
          nextRotationIntent = {
            ...currentRotation,
            generation: childGeneration,
            child: {
              ...child,
              lineageRootId: root,
              parentId: current.id,
              generation: childGeneration,
              splitDepth: desired.splitDepth,
            },
          };
          rotationChanged = true;
        }
      }
      const currentReplacement = current.replacementIntent;
      if (isReplacementIntent(currentReplacement) && isOutboxItem(currentReplacement.child)) {
        const childGeneration = desired.generation;
        const childSplitDepth = desired.splitDepth + 1;
        const child = currentReplacement.child;
        if (
          currentReplacement.generation !== childGeneration
          || currentReplacement.lineageRootId !== root
          || child.lineageRootId !== root
          || child.parentId !== current.id
          || child.generation !== childGeneration
          || child.splitDepth !== childSplitDepth
        ) {
          nextReplacementIntent = {
            ...currentReplacement,
            generation: childGeneration,
            lineageRootId: root,
            child: {
              ...child,
              lineageRootId: root,
              parentId: current.id,
              generation: childGeneration,
              splitDepth: childSplitDepth,
            },
          };
          replacementChanged = true;
        }
      }
    }
    const changed = metaChanged || rotationChanged || replacementChanged
      || (desired !== null && (
        current.generation !== desired.generation
        || current.splitDepth !== desired.splitDepth
        || current.lineageRootId !== desired.lineageRootId
        || current.createdAt !== desired.createdAt
      ));
    if (!changed) continue;
    const next: OutboxItem = { ...current };
    if (desired) {
      next.lineageRootId = desired.lineageRootId;
      next.generation = desired.generation;
      next.splitDepth = desired.splitDepth;
      next.createdAt = desired.createdAt;
    }
    if (rotationChanged) next.rotationIntent = nextRotationIntent;
    if (replacementChanged) next.replacementIntent = nextReplacementIntent;
    if (nextMeta !== undefined) next.meta = nextMeta;
    else delete next.meta;
    const stringifyStartedAt = diagnostic ? performance.now() : 0;
    const text = JSON.stringify(next);
    if (diagnostic) {
      diagnostic.addMetric('wave.stringifyMs', performance.now() - stringifyStartedAt);
      diagnostic.addMetric('wave.writeCount', 1);
    }
    const hashStartedAt = diagnostic ? performance.now() : 0;
    const beforeHash = hashNormalizeBeforeContent(rawForHash ?? '');
    if (diagnostic) {
      diagnostic.addMetric('wave.hashMs', performance.now() - hashStartedAt);
      diagnostic.addMetric('wave.hashCount', 1);
    }
    writes.push({
      path,
      dir,
      text,
      beforeHash,
    });
  }
  if (diagnostic) diagnostic.addMetric('wave.innerMs', performance.now() - prepareStartedAt);
  return { job, writes, blocked: jobBlocked, errors: jobErrors };
}

const ORPHAN_TEMP_RE = /\.json\.tmp-(\d+)-[0-9a-f-]+$/i;

/** Remove orphaned durable-write temp files left by dead processes (mutation lock held). */
const LOCK_RECORD_RE = /^\.lock-record-(\d+)-[0-9a-f-]+\.json$/i;

function cleanupOrphanTempInEntries(root: string, entries: Dirent[]): void {
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.includes('.tmp-')) continue;
    const match = ORPHAN_TEMP_RE.exec(entry.name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || pidAlive(pid)) continue;
    try {
      unlinkSync(join(root, entry.name));
    } catch {
      // best effort cleanup
    }
  }
}

async function cleanupOrphanTempFiles(host: OutboxHost): Promise<void> {
  // Active/dead/replaced dirs are scanned by readNormalizeSnapshotItems, which
  // also removes orphan temps in the same pass; here handle pending root and
  // hidden shared lock-record files from dead normalize processes.
  const pendingRoot = host.replacementPendingRoot;
  const pendingEntries = await readdir(pendingRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of pendingEntries) {
    if (!entry.isFile() || !entry.name.includes('.tmp-')) continue;
    const match = ORPHAN_TEMP_RE.exec(entry.name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || pidAlive(pid)) continue;
    await rm(join(pendingRoot, entry.name), { force: true }).catch(() => undefined);
  }
  const lineageDir = join(host.locksRoot, OUTBOX_LINEAGE_LOCKS_DIR);
  const lineageEntries = await readdir(lineageDir, { withFileTypes: true }).catch(() => []);
  for (const entry of lineageEntries) {
    if (!entry.isFile()) continue;
    const match = LOCK_RECORD_RE.exec(entry.name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || pidAlive(pid)) continue;
    await rm(join(lineageDir, entry.name), { force: true }).catch(() => undefined);
  }
}

function retainSnapshotMeta(meta: OutboxItem['meta']): OutboxItem['meta'] | undefined {
  if (!meta) return undefined;
  if (
    meta.replacementOf === undefined
    && meta.lineageNormalizationError === undefined
    && meta.lineageResetAt === undefined
    && meta.lineageResetFromGeneration === undefined
  ) return undefined;
  return {
    ...(meta.replacementOf !== undefined ? { replacementOf: meta.replacementOf } : {}),
    ...(meta.lineageNormalizationError !== undefined
      ? { lineageNormalizationError: meta.lineageNormalizationError } : {}),
    ...(meta.lineageResetAt !== undefined ? { lineageResetAt: meta.lineageResetAt } : {}),
    ...(meta.lineageResetFromGeneration !== undefined
      ? { lineageResetFromGeneration: meta.lineageResetFromGeneration } : {}),
  };
}

function readUtf8SnapshotFile(path: string): Promise<string | null> {
  return new Promise<string | null>((resolvePromise, rejectPromise) => {
    readFileCallback(path, 'utf8', (error, text) => {
      if (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          resolvePromise(null);
          return;
        }
        rejectPromise(error);
        return;
      }
      resolvePromise(text);
    });
  });
}

/**
 * Bounded-concurrency snapshot read for normalize. Retains fixed-shape lineage
 * metadata plus raw JSON text and its compact pre-image hash; jobs reparse raw
 * text in memory on the snapshot-current fast path (no second disk read), and
 * fall back to a locked disk reread + sameNormalizationMemberDefinition check
 * on token mismatch. Large snapshots trigger phase GCs to bound V8 heap
 * high-water while small runs avoid any forced-GC cost.
 */
async function readNormalizeSnapshotItems(
  root: string,
  diagnostic: NormalizeDiagnostic | null,
): Promise<OutboxItem[]> {
  let entries: Dirent[];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  cleanupOrphanTempInEntries(root, entries);
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    files.push(join(root, entry.name));
  }
  if (files.length === 0) return [];
  const collectGarbage = files.length >= NORMALIZE_GC_MIN_ITEMS;
  if (collectGarbage) runNormalizeGarbageCollection(diagnostic);
  const items: OutboxItem[] = [];
  let cursor = 0;
  let processed = 0;
  const readWorker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= files.length) return;
      const text = await readUtf8SnapshotFile(files[index]!);
      if (text === null) continue;
      processed += 1;
      const parseStartedAt = diagnostic ? performance.now() : 0;
      let value: unknown;
      try {
        value = JSON.parse(text) as unknown;
      } catch {
        value = null;
      }
      if (diagnostic) {
        diagnostic.addMetric('snapshot.parseMs', performance.now() - parseStartedAt);
        diagnostic.addMetric('snapshot.parseCount', 1);
      }
      if (value !== null && typeof value === 'object' && isOutboxItem(value)) {
        const full = value as OutboxItem;
        const retainedMeta = retainSnapshotMeta(full.meta);
        const item = {
          id: full.id,
          createdAt: full.createdAt,
          lineageRootId: full.lineageRootId,
          generation: full.generation,
          splitDepth: full.splitDepth,
          parentId: full.parentId,
          replacedBy: full.replacedBy,
          meta: retainedMeta,
          [SNAPSHOT_DIR]: root,
          [SNAPSHOT_RAW]: text,
        } as SnapshotOutboxItem;
        items.push(item);
      }
      if (collectGarbage && processed > 0 && processed % NORMALIZE_GC_PROGRESS_STEP === 0) {
        runNormalizeGarbageCollection(diagnostic);
      }
    }
  };
  const workers = Math.min(NORMALIZE_SNAPSHOT_READ_CONCURRENCY, files.length);
  await Promise.all(Array.from({ length: workers }, () => readWorker()));
  items.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return items;
}

export async function normalizeLineagesUnlocked(host: OutboxHost, now: number): Promise<{
    normalized: number;
    blocked: number;
    errors: Array<{ lineageRootId: string; error: string }>;
  }> {
    await reconcileDeletionReplacementsUnderLock(host, now);
    const diagnostic = createNormalizeDiagnostic();
    try {
      return await normalizeLineagesUnlockedInternal(host, now, diagnostic);
    } finally {
      diagnostic?.finish();
    }
  }

async function normalizeLineagesUnlockedInternal(host: OutboxHost, now: number, diagnostic: NormalizeDiagnostic | null): Promise<{
    normalized: number;
    blocked: number;
    errors: Array<{ lineageRootId: string; error: string }>;
  }> {
    const replayed = await replayNormalizeJournal(host, now);
    await cleanupOrphanTempFiles(host);
    diagnostic?.stage('afterReplay');
    // Protocol lock holders bump .state-version on every durable acquire/release.
    // If the token is unchanged when a lineage job holds its lineage lock, the
    // snapshot rows/raw text for that lineage are still current and no
    // in-protocol replayer mutated them in between; token mismatch validates
    // each disk row against the snapshot raw definition under the lineage lock.
    const snapshotStateVersion = readOutboxStateVersionSync(host);
    const active = await readNormalizeSnapshotItems(host.root, diagnostic);
    const dead = await readNormalizeSnapshotItems(host.deadRoot, diagnostic);
    const replaced = await readNormalizeSnapshotItems(host.replacedRoot, diagnostic);
    const snapshotCount = active.length + dead.length + replaced.length;
    const useMaterializePool = snapshotCount >= NORMALIZE_MATERIALIZE_POOL_MIN_ITEMS && !host.normalizeFault;
    collectNormalizeGarbage(NORMALIZE_GC_MIN_ITEMS, snapshotCount, diagnostic);
    diagnostic?.stage('afterSnapshot');
    const all = [...active, ...dead, ...replaced];
    const byId = new Map<string, OutboxItem>();
    const duplicateIds = new Set<string>();
    for (const item of all) {
      if (byId.has(item.id)) duplicateIds.add(item.id);
      byId.set(item.id, item);
    }
    // Share one string instance per id across id/parentId/replacedBy/lineageRootId/
    // replacementOf; JSON.parse allocates a fresh string for every reference.
    for (const item of all) {
      if (typeof item.parentId === 'string') {
        item.parentId = byId.get(item.parentId)?.id ?? item.parentId;
      }
      if (typeof item.replacedBy === 'string') {
        item.replacedBy = byId.get(item.replacedBy)?.id ?? item.replacedBy;
      }
      if (typeof item.lineageRootId === 'string') {
        item.lineageRootId = byId.get(item.lineageRootId)?.id ?? item.lineageRootId;
      }
      const replacementOf = item.meta?.replacementOf;
      if (typeof replacementOf === 'string' && item.meta) {
        const canonical = byId.get(replacementOf)?.id;
        if (canonical !== undefined) item.meta.replacementOf = canonical;
      }
    }
    // 按真实 lineage 链接做连通分量（不信任 lineageRootId）；无链接的项各自成组。
    const parent = new Map<string, string>();
    for (const item of all) parent.set(item.id, item.id);
    const find = (id: string): string => {
      let current = id;
      while (parent.get(current) !== current) current = parent.get(current)!;
      let cursor = id;
      while (parent.get(cursor) !== cursor) {
        const next = parent.get(cursor)!;
        parent.set(cursor, current);
        cursor = next;
      }
      return current;
    };
    const union = (left: string, right: string): void => {
      const rootLeft = find(left);
      const rootRight = find(right);
      if (rootLeft !== rootRight) parent.set(rootRight, rootLeft);
    };
    for (const item of all) {
      if (typeof item.parentId === 'string' && byId.has(item.parentId)) union(item.id, item.parentId);
      if (typeof item.meta?.replacementOf === 'string' && byId.has(item.meta.replacementOf)) {
        union(item.id, item.meta.replacementOf);
      }
      if (typeof item.replacedBy === 'string' && byId.has(item.replacedBy)) {
        union(item.id, item.replacedBy);
      }
    }
    const components = new Map<string, OutboxItem[]>();
    for (const item of all) {
      const key = find(item.id);
      const group = components.get(key) ?? [];
      group.push(item);
      components.set(key, group);
    }
    // Release graph-index structures before allocating jobs/lock roots so the
    // two memory peaks do not overlap.
    byId.clear();
    parent.clear();
    active.length = 0;
    dead.length = 0;
    replaced.length = 0;
    all.length = 0;
    const jobs: NormalizeJob[] = [];
    for (const members of components.values()) {
      const hasDuplicateIds = members.some((member) => duplicateIds.has(member.id));
      if (!hasDuplicateIds && !hasLegacyLineageMetadata(members)) continue;
      const result: LineageNormalizationResult = hasDuplicateIds
        ? {
          values: new Map(),
          resetRootIds: new Set(),
          error: 'lineage id 同时存在于多个状态目录，拒绝跨状态覆盖',
        }
        : normalizeLineageMembers(members);
      const firstValue = result.values.get(members[0]?.id ?? '');
      const lineageRootId = result.error
        ? (members[0]?.lineageRootId ?? members[0]?.id ?? 'unknown')
        : (firstValue?.lineageRootId
          ?? members[0]?.lineageRootId
          ?? members[0]?.id
          ?? 'unknown');
      const lockRoots: string[] = [lineageRootId];
      const addLockRoot = (root: string | undefined): void => {
        if (!root || lockRoots.includes(root)) return;
        lockRoots.push(root);
      };
      for (const member of members) {
        addLockRoot(member.lineageRootId ?? member.id);
        const value = result.values.get(member.id);
        if (value) addLockRoot(value.lineageRootId);
      }
      jobs.push({
        members,
        ...(result.error ? { error: result.error } : {}),
        lineageRootId,
        lockRoots,
      });
    }
    components.clear();
    duplicateIds.clear();
    collectNormalizeGarbage(NORMALIZE_GC_MIN_ITEMS, snapshotCount, diagnostic);
    diagnostic?.stage('afterGraphJobs');

    // Contract: normalized = replayed durable restores + items materialized by this call.
    let normalized = replayed;
    let blocked = 0;
    let allApplied = true;
    const errors: Array<{ lineageRootId: string; error: string }> = [];
    if (jobs.length === 0) {
      diagnostic?.stage('end');
      host.lineagesNormalized = true;
      return { normalized, blocked: 0, errors: [] };
    }
    const writer = new NormalizeJournalWriter(host);
    const writtenDirs = new Set<string>();
    const materializeRequiresChmod = normalizeMaterializeRequiresChmod();
    const lineageOwner = `normalize_lineage_${randomUUID()}`;
    let sharedLockRecord;
    try {
      sharedLockRecord = createTransientLineageLockBatch(host, lineageOwner, now);
    } catch {
      sharedLockRecord = undefined;
    }
    const stateVersionReader = snapshotStateVersion !== null
      ? openOutboxStateVersionReader(host)
      : null;
    let completedJobs = 0;
    let nextWaveGcAt = NORMALIZE_GC_WAVE_JOB_STEP;
    const maybeCollectWaveGarbage = (waveJobCount: number, waveDurationMs: number): void => {
      if (diagnostic) {
        diagnostic.addMetric('wave.wallMs', waveDurationMs);
        diagnostic.addMetric('wave.wallCount', 1);
        diagnostic.addMetric('wave.jobsTotal', waveJobCount);
      }
      if (snapshotCount < NORMALIZE_GC_MIN_ITEMS) return;
      completedJobs += waveJobCount;
      if (completedJobs < nextWaveGcAt) return;
      while (nextWaveGcAt <= completedJobs) nextWaveGcAt += NORMALIZE_GC_WAVE_JOB_STEP;
      runNormalizeGarbageCollection(diagnostic);
    };
    const runSingleJob = async (job: NormalizeJob): Promise<NormalizeJobOutcome> => {
      let jobNormalized = 0;
      let jobBlocked = 0;
      let jobErrors: Array<{ lineageRootId: string; error: string }> = [];
      const lockOuterStartedAt = diagnostic ? performance.now() : 0;
      try {
        await host.withLineageLocks(job.lockRoots, lineageOwner, now, async (lockState) => {
          const stateVersionStartedAt = diagnostic ? performance.now() : 0;
          const stateVersion = lockState.fastPath ? (stateVersionReader?.read() ?? null) : null;
          if (diagnostic) diagnostic.addMetric('wave.stateVersionMs', performance.now() - stateVersionStartedAt);
          const snapshotCurrent = lockState.fastPath
            && snapshotStateVersion !== null
            && stateVersion === snapshotStateVersion;
          const prepared = prepareNormalizeJob(host, job, snapshotCurrent, diagnostic);
          jobBlocked = prepared.blocked;
          jobErrors = prepared.errors;
          const writes = prepared.writes;
          if (writes.length > 0) {
            const journalStartedAt = diagnostic ? performance.now() : 0;
            await writer.writeBatch(writes, job.lockRoots);
            if (diagnostic) diagnostic.addMetric('wave.journalWaitMs', performance.now() - journalStartedAt);
            const materializeStartedAt = diagnostic ? performance.now() : 0;
            if (host.normalizeFault) {
              for (const { path, dir, text } of writes) {
                await host.normalizeFault('before-write', path);
                await writeNormalizedFileNoFsync(path, text, materializeRequiresChmod);
                jobNormalized += 1;
                writtenDirs.add(dir);
                await host.normalizeFault('after-renamed', path);
              }
            } else if (useMaterializePool) {
              for (const { dir } of writes) writtenDirs.add(dir);
              await writeNormalizedFilesNoFsync(
                writes.map(({ path, text }) => ({ path, text })),
                materializeRequiresChmod,
              );
              jobNormalized += writes.length;
            } else {
              for (const { path, dir, text } of writes) {
                await writeNormalizedFileNoFsync(path, text, materializeRequiresChmod);
                jobNormalized += 1;
                writtenDirs.add(dir);
              }
            }
            if (diagnostic) diagnostic.addMetric('wave.materializeMs', performance.now() - materializeStartedAt);
          }
        }, {
          durableLocks: false,
          ...(sharedLockRecord ? { sharedLockRecord } : {}),
          waitMs: 5_000,
        });
        if (diagnostic) diagnostic.addMetric('wave.lockOuterMs', performance.now() - lockOuterStartedAt);
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
          return {
            normalized: jobNormalized,
            blocked: jobBlocked + 1,
            errors: [...jobErrors, { lineageRootId: job.lineageRootId, error: 'rotation_lock_held' }],
            lockFailed: true,
          };
        }
        throw error;
      }
      return {
        normalized: jobNormalized,
        blocked: jobBlocked,
        errors: jobErrors,
        lockFailed: false,
      };
    };

    const runWavePerJob = async (waveJobs: NormalizeJob[]): Promise<NormalizeJobOutcome[]> => {
      const settled = await Promise.all(waveJobs.map(async (job) => {
        try {
          return { ok: true as const, outcome: await runSingleJob(job) };
        } catch (error) {
          return { ok: false as const, error };
        } finally {
          job.members.length = 0;
        }
      }));
      const failed = settled.find((entry) => !entry.ok);
      if (failed && !failed.ok) throw failed.error;
      return settled.map((entry) => (entry.ok ? entry.outcome : (undefined as unknown as NormalizeJobOutcome)));
    };

    const useWaveLockPath = useMaterializePool && !host.normalizeFault && !host.normalizeJournalFault;
    const runWaveOptimized = async (
      wave: Array<{ index: number; job: NormalizeJob }>,
    ): Promise<NormalizeJobOutcome[]> => {
      const waveJobs = wave.map(({ job }) => job);
      const lockRootsSet = new Set<string>();
      for (const job of waveJobs) {
        for (const root of job.lockRoots) lockRootsSet.add(root);
      }
      let enteredLock = false;
      try {
        return await host.withLineageLocks([...lockRootsSet], lineageOwner, now, async (lockState) => {
          enteredLock = true;
          const waveInnerStartedAt = diagnostic ? performance.now() : 0;
          const stateVersionStartedAt = diagnostic ? performance.now() : 0;
          const stateVersion = lockState.fastPath ? (stateVersionReader?.read() ?? null) : null;
          if (diagnostic) diagnostic.addMetric('wave.stateVersionMs', performance.now() - stateVersionStartedAt);
          const snapshotCurrent = lockState.fastPath
            && snapshotStateVersion !== null
            && stateVersion === snapshotStateVersion;
          const preparedJobs: PreparedNormalizeJob[] = [];
          for (const job of waveJobs) {
            preparedJobs.push(prepareNormalizeJob(host, job, snapshotCurrent, diagnostic));
            job.members.length = 0;
          }
          const journalBatches = preparedJobs
            .filter((prepared) => prepared.writes.length > 0)
            .map((prepared) => ({ writes: prepared.writes, lockRoots: prepared.job.lockRoots }));
          if (journalBatches.length > 0) {
            const journalStartedAt = diagnostic ? performance.now() : 0;
            await writer.writeBatches(journalBatches);
            if (diagnostic) diagnostic.addMetric('wave.journalWaitMs', performance.now() - journalStartedAt);
          }
          const allWrites: NormalizeWrite[] = [];
          for (const prepared of preparedJobs) {
            for (const write of prepared.writes) allWrites.push(write);
          }
          if (allWrites.length > 0) {
            const materializeStartedAt = diagnostic ? performance.now() : 0;
            for (const write of allWrites) writtenDirs.add(write.dir);
            const chunkCount = Math.min(NORMALIZE_MATERIALIZE_CHUNKS, allWrites.length);
            const chunkSize = Math.ceil(allWrites.length / chunkCount);
            const chunks: Array<Array<{ path: string; text: string }>> = [];
            let currentChunk: Array<{ path: string; text: string }> = [];
            let currentChars = 0;
            for (const write of allWrites) {
              if (currentChunk.length > 0 && (
                currentChunk.length >= chunkSize
                || currentChars + write.text.length > NORMALIZE_MATERIALIZE_CHUNK_CHARS
              )) {
                chunks.push(currentChunk);
                currentChunk = [];
                currentChars = 0;
              }
              currentChunk.push({ path: write.path, text: write.text });
              currentChars += write.text.length;
            }
            if (currentChunk.length > 0) chunks.push(currentChunk);
            const settled = await Promise.allSettled(
              chunks.map((chunk) => writeNormalizedFilesNoFsync(chunk, materializeRequiresChmod)),
            );
            const rejected = settled.find((entry) => entry.status === 'rejected');
            if (rejected && rejected.status === 'rejected') throw rejected.reason;
            if (diagnostic) diagnostic.addMetric('wave.materializeMs', performance.now() - materializeStartedAt);
          }
          if (diagnostic) diagnostic.addMetric('wave.innerMs', performance.now() - waveInnerStartedAt);
          return preparedJobs.map((prepared) => ({
            normalized: prepared.writes.length,
            blocked: prepared.blocked,
            errors: prepared.errors,
            lockFailed: false,
          }));
        }, {
          durableLocks: false,
          ...(sharedLockRecord ? { sharedLockRecord } : {}),
          waitMs: 0,
        });
      } catch (error) {
        if (!enteredLock && error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
          return runWavePerJob(waveJobs);
        }
        throw error;
      } finally {
        for (const job of waveJobs) job.members.length = 0;
      }
    };

    try {
      const outcomes = await runNormalizeJobs(
        jobs,
        NORMALIZE_JOB_CONCURRENCY,
        runSingleJob,
        maybeCollectWaveGarbage,
        useWaveLockPath ? runWaveOptimized : undefined,
      );
      if (diagnostic) {
        const stats = writer.stats();
        diagnostic.addMetric('journal.records', stats.records);
        diagnostic.addMetric('journal.bytes', stats.bytes);
        diagnostic.addMetric('journal.encodeMs', stats.encodeMs);
        diagnostic.addMetric('journal.writeMs', stats.writeMs);
        diagnostic.addMetric('journal.fsyncMs', stats.fsyncMs);
      }
      for (const outcome of outcomes) {
        normalized += outcome.normalized;
        blocked += outcome.blocked;
        errors.push(...outcome.errors);
        if (outcome.lockFailed) allApplied = false;
      }
      diagnostic?.stage('afterWaves');
    } finally {
      stateVersionReader?.close();
      if (sharedLockRecord) disposeTransientLineageLockBatch(sharedLockRecord);
      writer.close();
      if (writtenDirs.size > 0) await fsyncDirectoriesOnce(writtenDirs);
    }
    if (allApplied) host.lineagesNormalized = true;
    diagnostic?.stage('end');
    return { normalized, blocked, errors };
  }

export function assertNormalizationApplied(host: OutboxHost, report: {
    errors: Array<{ lineageRootId: string; error: string }>;
  }): void {
    if (!report.errors || report.errors.length === 0) return;
    const first = report.errors[0]!.error;
    if (first === 'rotation_lock_held') {
      throw new LocalLayerError(
        'rotation_lock_held',
        'outbox lineage normalize 被并发 lineage lock 阻塞，拒绝继续执行',
      );
    }
    throw new LocalLayerError(
      'lineage_normalization_blocked',
      `outbox lineage normalize 未完成（${first}），拒绝继续执行`,
    );
  }

export async function exclusive<T>(host: OutboxHost, operation: () => Promise<T>): Promise<T> {
    const run = host.tail.then(operation, operation);
    host.tail = run.then(() => undefined, () => undefined);
    return run;
  }

export function hasExecutionFence(host: OutboxHost, item: OutboxItem): boolean {
    return isRotationIntent(item.rotationIntent)
      || isReplacementIntent(item.replacementIntent)
      || (item.reintentIntent?.version === 1 && item.reintentIntent.accepted === true)
      || (item.reconcileHold?.version === 1
        && (item.state === 'pending' || item.state === 'dead'))
      || typeof item.meta?.lineageNormalizationError === 'string';
  }

export function isNonExecutableItem(host: OutboxHost, item: OutboxItem): boolean {
    return !isExecutableOutboxState(item.state)
      || Boolean(item.replacedBy)
      || blockedByParentOf(item) !== undefined
      || host.hasExecutionFence(item);
  }

export async function enqueue(host: OutboxHost, input: OutboxEnqueueInput): Promise<OutboxEnqueueResult> {
    return host.exclusive(async () => {
      if (host.recoveryBlockedFlag) {
        throw new LocalLayerError('recovery_blocked', 'outbox recovery 尚未完成：拒绝新增/写入');
      }
      // mode_mismatch/drain 后绝不新增 outbox 项。
      if (!host.lifecycleWorkOpen()) {
        throw new LocalLayerError('lifecycle_blocked', 'Memory Runtime 已休眠：拒绝新增 outbox');
      }
      await host.init();
      const id = input.id ?? input.requestId ?? `ob_${randomUUID()}`;
      if (!OUTBOX_ITEM_RE.test(id)) {
        throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
      }
      const now = host.now();
      const mutationOwner = `enqueue_mut_${randomUUID()}`;
      await host.acquireRotationLock(host.rotationLockPath(), 'mutation', mutationOwner, now, undefined, {
        beforePublish: () => observeOutboxIndexPreLock(host),
        afterPublish: () => observeOutboxIndexPostLock(host),
      });
      let indexInvalidated = false;
      let wroteActive = false;
      try {
        // Validate/rebuild metadata only after acquiring the mutation lock; never trust
        // a pre-lock snapshot (lock publication callbacks bound the read window).
        let index = await ensureOutboxIndexLocked(host);
        const preActive = await readJsonFile<OutboxItem>(host.pathFor(id));
        const preDead = await readJsonFile<OutboxItem>(host.deadPathFor(id));
        const preReplaced = await readJsonFile<OutboxItem>(host.replacedPathFor(id));
        const prePending = await readJsonFile<OutboxItem>(host.replacementPendingPathFor(id));
        const preIntent = revivalIntentOf(await readJsonFile<unknown>(host.revivalIntentPathFor(id)));
        const pendingChildParent = indexPendingChildParent(index, id);
        const candidate = [
          preActive, preDead, preReplaced, prePending,
          preIntent?.originalDead, preIntent?.revived,
        ].find((entry): entry is OutboxItem => isOutboxItem(entry))
          ?? pendingChildParent
          ?? null;
        const lineageRootId = candidate
          ? (candidate.lineageRootId ?? candidate.id)
          : id;
        const lineageOwner = `enqueue_lineage_${randomUUID()}`;
        return await host.withLineageLock(lineageRootId, lineageOwner, now, async () => {
          const path = host.pathFor(id);
          const deadPath = host.deadPathFor(id);
          const replacedPath = host.replacedPathFor(id);
          const pendingPath = host.replacementPendingPathFor(id);
          const intentPath = host.revivalIntentPathFor(id);

          // 先收口本 id 的 durable enqueue 遗留 intent，再统一检查跨状态冲突。
          const existingIntent = revivalIntentOf(await readJsonFile<unknown>(intentPath));
          if (existingIntent) {
            if ((existingIntent.kind ?? 'revival') === 'reenqueue') {
              await host.recoverReenqueueIntent(intentPath, existingIntent);
              invalidateOutboxIndex(host);
              indexInvalidated = true;
              index = await ensureOutboxIndexLocked(host);
              indexInvalidated = false;
            } else {
              throw new LocalLayerError('outbox_conflict', 'outbox id 存在 pending revival intent，拒绝同 ID 入队');
            }
          }

          const pendingHit = isOutboxItem(await readJsonFile<OutboxItem>(pendingPath))
            || indexPendingHit(index, id);
          if (pendingHit) {
            throw new LocalLayerError('outbox_conflict', 'outbox id 处于 pending replacement，拒绝同 ID 入队');
          }
          const replacedExisting = await readJsonFile<OutboxItem>(replacedPath);
          if (isOutboxItem(replacedExisting)) {
            throw new LocalLayerError('outbox_conflict', 'outbox id 已存在于 replaced，拒绝重建父项');
          }
          const active = await readJsonFile<OutboxItem>(path);
          const deadExisting = await readJsonFile<OutboxItem>(deadPath);
          if (isOutboxItem(active) && isOutboxItem(deadExisting)) {
            throw new LocalLayerError('outbox_conflict', 'outbox id 同时存在于 active 与 dead，拒绝重复/覆盖');
          }
          if (indexHasLineageReference(index, id)) {
            throw new LocalLayerError('outbox_conflict', 'outbox id 属于已存在 lineage，拒绝重建父项/leaf');
          }
          const assertDeadReenqueueAllowed = (candidateDead: OutboxItem): void => {
            const hasLineageHistory = Boolean(
              (candidateDead.lineageRootId && candidateDead.lineageRootId !== id)
              || candidateDead.parentId
              || candidateDead.replacedBy
              || (typeof candidateDead.generation === 'number' && candidateDead.generation > 0)
              || (typeof candidateDead.splitDepth === 'number' && candidateDead.splitDepth > 0)
              || candidateDead.rotationIntent
              || candidateDead.replacementIntent
              || candidateDead.error === 'rebuild_generation_exhausted',
            );
            if (hasLineageHistory) {
              throw new LocalLayerError('outbox_conflict', 'outbox id 属于已退休 lineage，拒绝重建父项');
            }
          };

          let clearSimpleDead = false;
          let originalDeadForReenqueue: OutboxItem | null = null;
          if (isOutboxItem(deadExisting)) {
            assertDeadReenqueueAllowed(deadExisting);
            clearSimpleDead = true;
            originalDeadForReenqueue = deadExisting;
          }
          if (isOutboxItem(active)) {
            if (host.isNonExecutableItem(active)) {
              throw new LocalLayerError('outbox_conflict', 'outbox id 处于 pending/intent/blocked 状态，拒绝同 ID 入队');
            }
            if (host.deadlineOf(active) > now) {
              if (!sameEnqueueDefinition(active, input, id)) {
                throw new LocalLayerError('outbox_conflict', 'outbox id 已存在但 request/body 定义不一致');
              }
              return { item: active, duplicate: true };
            }
            // 过期 active：此前已确认无 dead/replaced/pending 冲突；dead-letter 后同样走原子
            // intent 重入队，不让 active+dead 重复或覆盖既有 dead audit。
            if (isOutboxItem(deadExisting)) {
              throw new LocalLayerError('outbox_conflict', 'outbox id 同时存在于 active 与 dead，拒绝过期覆盖');
            }
            invalidateOutboxIndex(host);
            indexInvalidated = true;
            if (!await host.deadLetterUnlocked(active, 'retention_expired')) {
              throw new LocalLayerError('outbox_conflict', '过期 outbox 项状态已变化，拒绝重建');
            }
            const freshDead = await readJsonFile<OutboxItem>(deadPath);
            if (!isOutboxItem(freshDead)) {
              throw new LocalLayerError('outbox_conflict', '过期 dead-letter 未落盘，拒绝重建');
            }
            assertDeadReenqueueAllowed(freshDead);
            clearSimpleDead = true;
            originalDeadForReenqueue = freshDead;
            index = await ensureOutboxIndexLocked(host);
            indexInvalidated = false;
          }

          const createdAt = input.createdAt ?? now;
          const item: OutboxItem = {
            version: 1,
            id,
            requestId: input.requestId ?? id,
            endpoint: input.endpoint.startsWith('/') ? input.endpoint : `/${input.endpoint}`,
            method: input.method ?? 'POST',
            body: minimizeOutboxValue(input.body),
            createdAt,
            expiresAt: Math.min(
              createdAt + OUTBOX_MAX_QUEUE_MS,
              typeof input.expiresAt === 'number' && input.expiresAt > 0
                ? input.expiresAt
                : Number.POSITIVE_INFINITY,
            ),
            attempts: 0,
            lastAttemptAt: null,
            lastError: null,
            lineageRootId: id,
            generation: 0,
            splitDepth: 0,
            parentId: null,
            state: 'active',
            ...(input.meta ? { meta: minimizeOutboxValue(input.meta) as OutboxItem['meta'] } : {}),
          };

          let bytes: number;
          try {
            bytes = itemBytes(item);
          } catch {
            throw new LocalLayerError('invalid_outbox_item', 'outbox 请求体不可序列化');
          }
          const stats = indexStats(index);
          if (stats.items + 1 > host.maxItems || stats.bytes + bytes > host.maxBytes) {
            throw new LocalLayerError('outbox_full', 'outbox 已满，停止接收新写');
          }

          if (clearSimpleDead && originalDeadForReenqueue) {
            await host.activateFromDeadWithIntent({
              id,
              revived: item,
              originalDead: originalDeadForReenqueue,
              now,
            });
            invalidateOutboxIndex(host);
            indexInvalidated = true;
            return { item, duplicate: false };
          }

          try {
            await writeJsonAtomic(path, item);
          } catch (error) {
            invalidateOutboxIndex(host);
            indexInvalidated = true;
            throw new LocalLayerError(
              'storage_full',
              `outbox 写入失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
            );
          }
          rememberActiveItem(host, `${id}.json`, item);
          wroteActive = true;
          return { item, duplicate: false };
        }, { durableLock: false });
      } finally {
        const finalizeOwnWrite = !indexInvalidated && wroteActive;
        try {
          await host.releaseRotationLock(
            host.rotationLockPath(),
            mutationOwner,
            finalizeOwnWrite
              ? { afterUnlink: () => finalizeOutboxIndexAfterOwnWrite(host) }
              : undefined,
          );
        } finally {
          if (!indexInvalidated && !wroteActive) invalidateOutboxIndex(host);
        }
      }
    });
  }

export async function recoverRotations(host: OutboxHost, { now = host.now() }: { now?: number } = {}): Promise<void> {
    await host.exclusive(async () => {
      await host.init();
      const owner = `rot_recovery_${randomUUID()}`;
      // 不吞 rotation_lock_held：pending replacement/rotation 未恢复必须显式 blocked/retry。
      await host.acquireRotationLock(host.rotationLockPath(), 'mutation', owner, now);
      try {
        await host.recoverRotationsUnderMutationLock(now);
      } finally {
        await host.releaseRotationLock(host.rotationLockPath(), owner);
      }
    });
  }

/** 调用方已持有 mutation lock。normalize 有 error 时 fail closed，绝不在 legacy generation 上继续。 */
export async function recoverRotationsUnderMutationLock(host: OutboxHost, now: number): Promise<void> {
    // P2：LCK-3 live maintenance lease 必须先于 C1.1 normalize/rotation/replacement/revival 阻断启动 recovery。
    if (await maintenanceLeaseFreshForOutbox(host.root, now)) {
      const reasonHost = host as unknown as { recoveryBlockedReason?: string };
      reasonHost.recoveryBlockedReason = 'maintenance_active';
      host.setRecoveryBlocked(true);
      throw new LocalLayerError('recovery_blocked', 'live LCK-3 maintenance lease');
    }
    const report = await host.normalizeLineagesUnlocked(now);
    const lockError = report.errors.find((entry) => entry.error === 'rotation_lock_held');
    if (lockError) {
      throw new LocalLayerError(
        'rotation_lock_held',
        'outbox lineage normalize 被并发 lineage lock 阻塞，拒绝继续 recovery',
      );
    }
    // 永久 normalization 错误已写 marker：只跳过 blocked lineage，不 winner/dead-letter。
    const blocked = await host.blockedLineageKeys();
    for (const error of report.errors) blocked.add(error.lineageRootId);
    const owner = `rot_recovery_${randomUUID()}`;
    const active = await host.readRawItems(host.root);
    for (const item of active) {
      if (!isRotationIntent(item.rotationIntent)) continue;
      if (host.isBlockedLineageItem(item, blocked)) continue;
      const lineageRootId = item.lineageRootId ?? item.id;
      await host.withLineageLock(lineageRootId, owner, now, async () => {
        const current = await readJsonFile<OutboxItem>(host.pathFor(item.id));
        if (!isOutboxItem(current) || !isRotationIntent(current.rotationIntent)) return;
        if (host.isBlockedLineageItem(current, blocked)) return;
        if (current.rotationIntent.accepted !== true) {
          await host.clearRotationIntent(host.pathFor(current.id), current);
          return;
        }
        try {
          await host.completeRotation(current, current.rotationIntent, { now, inRoot: true });
        } catch (error) {
          if (!(error instanceof LocalLayerError) || error.code !== 'rotation_conflict') throw error;
        }
      });
    }
    const replaced = await host.readReplacedItems();
    for (const item of replaced) {
      if (!isRotationIntent(item.rotationIntent)) continue;
      if (host.isBlockedLineageItem(item, blocked)) continue;
      const lineageRootId = item.lineageRootId ?? item.id;
      await host.withLineageLock(lineageRootId, owner, now, async () => {
        const current = await readJsonFile<OutboxItem>(host.replacedPathFor(item.id));
        if (!isOutboxItem(current) || !isRotationIntent(current.rotationIntent)) return;
        if (host.isBlockedLineageItem(current, blocked)) return;
        if (current.rotationIntent.accepted !== true) {
          await host.clearRotationIntent(host.replacedPathFor(current.id), current);
          return;
        }
        try {
          await host.completeRotation(current, current.rotationIntent, { now, inRoot: false });
        } catch (error) {
          if (!(error instanceof LocalLayerError) || error.code !== 'rotation_conflict') throw error;
        }
      });
    }
    await host.recoverReplacementsUnlocked(now, blocked);
    await host.recoverRevivalIntentsUnlocked(now);
    await host.enforceSingleExecutableLeaf(now, blocked);
    const reintentReport = await recoverReintentsUnderMutationLock(host, now);
    if (reintentReport.blocked > 0) {
      host.setRecoveryBlocked(true);
      throw new LocalLayerError('recovery_blocked', 'outbox reintent/reconcile 待 coordinator 收口');
    }
  }

export async function blockedLineageKeys(host: OutboxHost): Promise<Set<string>> {
    const all = [
      ...await host.readRawItems(host.root),
      ...await host.readRawItems(host.deadRoot),
      ...await host.readReplacedItems(),
      ...await host.readRawItems(host.replacementPendingRoot),
    ];
    const blocked = new Set<string>();
    for (const item of all) {
      if (typeof item.meta?.lineageNormalizationError !== 'string') continue;
      blocked.add(item.id);
      blocked.add(item.lineageRootId ?? item.id);
    }
    return blocked;
  }

export function isBlockedLineageItem(host: OutboxHost, item: OutboxItem, blocked: ReadonlySet<string>): boolean {
    return typeof item.meta?.lineageNormalizationError === 'string'
      || blocked.has(item.id)
      || blocked.has(item.lineageRootId ?? item.id);
  }

/**
   * 同一 lineage（含 parentId/replacementOf/replacedBy/lineageRootId 传递闭包）至多一个
   * executable active leaf。即使非 winner 仍有 live replay lease，也必须立即转为非可执行，
   * 绝不能等 lease 过期后出现双执行；in-flight replayer 的 renew 会因 active 消失返回 false。
   */
export async function enforceSingleExecutableLeaf(host: OutboxHost, now: number, blocked: ReadonlySet<string> = new Set()): Promise<void> {
    const active = await host.readItems();
    if (active.length <= 1) return;
    const all = [
      ...active,
      ...await host.readRawItems(host.deadRoot),
      ...await host.readReplacedItems(),
      ...await host.readRawItems(host.replacementPendingRoot),
    ];
    const parent = new Map<string, string>();
    const find = (key: string): string => {
      let current = key;
      while (parent.get(current) !== undefined && parent.get(current) !== current) {
        current = parent.get(current)!;
      }
      return current;
    };
    const ensure = (key: string): void => {
      if (!parent.has(key)) parent.set(key, key);
    };
    const union = (left: string, right: string): void => {
      ensure(left);
      ensure(right);
      const l = find(left);
      const r = find(right);
      if (l !== r) parent.set(r, l);
    };
    for (const item of all) {
      ensure(item.id);
      if (typeof item.lineageRootId === 'string' && item.lineageRootId.length > 0) {
        union(item.id, `root\u0000${item.lineageRootId}`);
      }
      // S2 deletion rebatch：按 (endpoint,cls) 拆出的并行兄弟子批各自独立 lineageRootId，
      // meta.rebatch=true（§3.4(8)）标记其允许并存；不因历史 parentId 边被合并成单 leaf。
      const parallelDeletionRebatch = (item.meta as Record<string, unknown> | undefined)?.rebatch === true
        && typeof item.lineageRootId === 'string'
        && item.lineageRootId === item.id;
      if (typeof item.parentId === 'string' && !parallelDeletionRebatch) union(item.id, item.parentId);
      if (typeof item.replacedBy === 'string') union(item.id, item.replacedBy);
      if (typeof item.meta?.replacementOf === 'string' && !parallelDeletionRebatch) {
        union(item.id, item.meta.replacementOf);
      }
    }
    const groups = new Map<string, OutboxItem[]>();
    for (const item of active) {
      const root = find(item.id);
      const group = groups.get(root) ?? [];
      group.push(item);
      groups.set(root, group);
    }
    for (const group of groups.values()) {
      if (group.length <= 1) continue;
      if (group.some((item) => host.isBlockedLineageItem(item, blocked))) continue;
      const winner = [...group].sort((a, b) => (
        (b.generation ?? 0) - (a.generation ?? 0)
        || (b.splitDepth ?? 0) - (a.splitDepth ?? 0)
        || b.createdAt - a.createdAt
        || a.id.localeCompare(b.id)
      ))[0]!;
      for (const item of group) {
        if (item.id === winner.id) continue;
        const lineageRootId = item.lineageRootId ?? item.id;
        try {
          await host.withLineageLock(lineageRootId, `enforce_leaf_${randomUUID()}`, now, async () => {
            const currentActive = await readJsonFile<OutboxItem>(host.pathFor(item.id));
            if (!isOutboxItem(currentActive) || !isExecutableOutboxState(currentActive.state)
              || currentActive.replacedBy) return;
            const winnerActive = await readJsonFile<OutboxItem>(host.pathFor(winner.id));
            if (!isOutboxItem(winnerActive) || !isExecutableOutboxState(winnerActive.state)
              || winnerActive.replacedBy) return;
            const failure: OutboxFailureView = {
              code: 'lineage_conflict',
              message: '同一 lineage 存在多个可执行 leaf；保留最新 generation/splitDepth，其余显式 dead',
              at: now,
              retryable: false,
              disposition: 'permanent',
              stage: 'rotation',
            };
            await host.deadLetterUnlocked(currentActive, 'lineage_conflict', failure);
          });
        } catch (error) {
          if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') continue;
          throw error;
        }
      }
    }
  }

/** 内部/C2 清除整条 lineage 的 possibleCommit 粘滞闩（仅内部/测试调用，不出 CLI/HTTP/MCP）。 */
export async function resolveAmbiguousNotCommitted(host: OutboxHost, id: string,
    { now = host.now() }: { now?: number } = {},): Promise<OutboxItem | null> {
    if (host.recoveryBlockedFlag) return null;
    return host.exclusive(async () => {
      await host.init();
      const readPrimary = async (): Promise<OutboxItem | null> => {
        for (const path of [host.pathFor(id), host.deadPathFor(id), host.replacedPathFor(id)]) {
          const item = await readJsonFile<OutboxItem>(path);
          if (isOutboxItem(item)) return item;
        }
        return null;
      };
      const initial = await readPrimary();
      if (!initial) return null;
      if (typeof initial.replayLeaseUntil === 'number' && initial.replayLeaseUntil > now) return null;
      if (host.hasExecutionFence(initial)) {
        if (typeof initial.meta?.lineageNormalizationError === 'string') {
          throw new LocalLayerError(
            'lineage_normalization_blocked',
            'outbox lineage 无法安全归一化，拒绝 resolve 写入',
          );
        }
        return null;
      }
      const lineageRootId = initial.lineageRootId ?? initial.id;
      const lineageOwner = `resolve_${randomUUID()}`;
      try {
        return await host.withLineageLock(lineageRootId, lineageOwner, now, async () => {
          const primary = await readPrimary();
          if (!primary) return null;
          if (typeof primary.replayLeaseUntil === 'number' && primary.replayLeaseUntil > now) return null;
          if (host.hasExecutionFence(primary)) {
            if (typeof primary.meta?.lineageNormalizationError === 'string') {
              throw new LocalLayerError(
                'lineage_normalization_blocked',
                'outbox lineage 无法安全归一化，拒绝 resolve 写入',
              );
            }
            return null;
          }
          let updatedPrimary = primary;
          const members = await host.readLineageMembers(primary);
          if (members.some((member) => typeof member.meta?.lineageNormalizationError === 'string')) {
            throw new LocalLayerError(
              'lineage_normalization_blocked',
              'outbox lineage 无法安全归一化，拒绝 resolve 写入',
            );
          }
          if (members.some((member) => (
            typeof member.replayLeaseUntil === 'number' && member.replayLeaseUntil > now
          ))) return null;
          for (const member of members) {
            if (!isAmbiguousItem(member)) continue;
            const path = await host.findItemPath(member.id);
            if (!path) continue;
            const next: OutboxItem = {
              ...member,
              meta: {
                ...(member.meta ?? {}),
                ambiguousResolvedAt: now,
                ambiguousResolution: 'manual_not_committed',
              },
            };
            delete next.ambiguousUnresolved;
            if (next.lastFailure) {
              const lastFailure = { ...next.lastFailure };
              delete lastFailure.possibleCommit;
              next.lastFailure = lastFailure;
            }
            await writeJsonAtomic(path, next);
            if (member.id === primary.id) updatedPrimary = next;
          }
          return updatedPrimary;
        });
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return null;
        throw error;
      }
    });
  }

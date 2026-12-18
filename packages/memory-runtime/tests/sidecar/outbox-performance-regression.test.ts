// P1 performance regression coverage (real FS / real subprocess; no key-path mocks).
//
// Covers:
// - incremental enqueue metadata index: O(1) steady-state CPU independent of existing N,
//   exact capacity/lineage/pending conflict semantics, and visibility of real external
//   process mutations (new BoundedOutbox in a child process / external JSON writes);
// - normalize durable redo journal: output parity/idempotence, fault-injection
//   partial commit/rollback recovery, per-lineage locked replay with real
//   cross-process replayer concurrency, and real SIGKILL mid-normalize recovery.

import { afterEach, describe, expect, it } from '@jest/globals';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { BoundedOutbox } from '../../src/sidecar/local-layer.js';
import { createDurableJsonWriter } from '../../src/sidecar/outbox/durable-write.js';
import { createTransientLineageLockBatch, disposeTransientLineageLockBatch } from '../../src/sidecar/outbox/locks.js';
import {
  NormalizeMaterializePool,
  writeNormalizedFilesNoFsync,
} from '../../src/sidecar/outbox/normalize-journal.js';

const homes: string[] = [];
const children: ChildProcess[] = [];
const ROOT = resolve(process.cwd());
const ENTRY = join(ROOT, 'packages', 'memory-runtime', 'tests', 'sidecar', 'fixtures', 'outbox-internal-entry.mjs');
const DIST_LOCAL_LAYER_URL = pathToFileURL(
  resolve(ROOT, 'packages/memory-runtime/dist/sidecar/local-layer.js'),
).href;
const DIST_NORMALIZE_JOURNAL_URL = pathToFileURL(
  resolve(ROOT, 'packages/memory-runtime/dist/sidecar/outbox/normalize-journal.js'),
).href;

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

async function makeHome(prefix: string): Promise<{ home: string; root: string; deadRoot: string }> {
  const home = await mkdtemp(join(tmpdir(), prefix));
  homes.push(home);
  const root = join(home, 'outbox');
  const deadRoot = join(root, 'dead');
  await mkdir(root, { recursive: true, mode: 0o700 });
  await mkdir(deadRoot, { recursive: true, mode: 0o700 });
  await mkdir(join(root, 'replaced'), { recursive: true, mode: 0o700 });
  await mkdir(join(root, 'pending-replacements'), { recursive: true, mode: 0o700 });
  return { home, root, deadRoot };
}

function activeItem(id: string, createdAt: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    id,
    requestId: `req_${id}`,
    endpoint: '/internal-object',
    method: 'POST',
    body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
    createdAt,
    expiresAt: createdAt + 86_400_000,
    attempts: 0,
    lastAttemptAt: null,
    lastError: null,
    lineageRootId: id,
    generation: 0,
    splitDepth: 0,
    parentId: null,
    state: 'active',
    ...extra,
  };
}

function legacyFixtureSpec(lineage: number, depth: number, now: number): { dir: 'active' | 'dead' | 'replaced'; item: Record<string, unknown> } {
  const chainLength = 5;
  const lastDepth = chainLength - 1;
  const rootId = `ob_leg_${lineage}_0`;
  const id = `ob_leg_${lineage}_${depth}`;
  const createdAt = now - 600_000 + lineage * chainLength + (depth === lastDepth ? 2 : depth % 2 === 1 ? 0 : depth);
  const parentId = depth === 0 ? null : `ob_leg_${lineage}_${depth - 1}`;
  const incomingRotation = depth > 0 && depth % 2 === 0;
  const nextRotation = depth < lastDepth && (depth + 1) % 2 === 0;
  const state = depth === 0 ? 'dead' : depth === lastDepth ? 'active' : incomingRotation ? 'dead' : 'replaced';
  const dir = state === 'active' ? 'active' : state === 'dead' ? 'dead' : 'replaced';
  return {
    dir,
    item: {
      version: 1,
      id,
      requestId: `req_${id}`,
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: depth + 1, lineage, depth, seed: 1 },
      createdAt,
      expiresAt: now + 86_400_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      lineageRootId: rootId,
      generation: depth,
      parentId,
      state,
      ...(nextRotation ? { replacedBy: `ob_leg_${lineage}_${depth + 1}` } : {}),
      ...(depth > 0 && !incomingRotation ? { meta: { replacementOf: parentId } } : {}),
    },
  };
}

/**
 * Two independent 5-item legacy lineages whose items carry the same legacy
 * lineageRootId. Components stay separate (edges are parentId/replacementOf/
 * replacedBy), but their jobs share a lock root, so the wave scheduler must
 * serialize them into two journal batches regardless of job concurrency.
 */
async function seedSharedLockRootLegacy(root: string, now: number): Promise<void> {
  const dirs = {
    active: root,
    dead: join(root, 'dead'),
    replaced: join(root, 'replaced'),
  };
  for (let lineage = 0; lineage < 2; lineage += 1) {
    for (let depth = 0; depth < 5; depth += 1) {
      const { dir, item } = legacyFixtureSpec(lineage, depth, now);
      if (lineage === 1) item.lineageRootId = 'ob_leg_0_0';
      await writeFile(join(dirs[dir], `${String(item.id)}.json`), JSON.stringify(item), { mode: 0o600 });
    }
  }
}

async function seedLegacy(root: string, size: number, now: number): Promise<void> {
  if (size % 5 !== 0) throw new Error('legacy seed size must be a multiple of 5');
  const dirs = {
    active: root,
    dead: join(root, 'dead'),
    replaced: join(root, 'replaced'),
  };
  let batch: Array<Promise<void>> = [];
  for (let index = 0; index < size; index += 1) {
    const { dir, item } = legacyFixtureSpec(Math.floor(index / 5), index % 5, now);
    batch.push(writeFile(join(dirs[dir], `${String(item.id)}.json`), JSON.stringify(item), { mode: 0o600 }));
    if (batch.length >= 200) {
      await Promise.all(batch);
      batch = [];
    }
  }
  if (batch.length > 0) await Promise.all(batch);
}

async function readJson(path: string): Promise<any> {
  return JSON.parse(await readFile(path, 'utf-8'));
}

async function allOutboxJsonFiles(root: string): Promise<Array<{ dir: string; name: string; path: string; item: any }>> {
  const out: Array<{ dir: string; name: string; path: string; item: any }> = [];
  for (const [label, dir] of [['active', root], ['dead', join(root, 'dead')], ['replaced', join(root, 'replaced')]] as const) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(dir, entry.name);
      out.push({ dir: label, name: entry.name, path, item: await readJson(path) });
    }
  }
  return out;
}

function runNodeScript(scriptBody: string): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', scriptBody], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolvePromise(stdout.trim());
      else reject(new Error(`child exited code=${code} signal=${signal}: ${stderr.slice(-1000)}`));
    });
  });
}

function runOutboxChild(scriptBody: string): Promise<string> {
  return runNodeScript(scriptBody);
}

function runNodeScriptDetailed(
  scriptBody: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', scriptBody], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`child timed out after ${timeoutMs}ms (code=${code} signal=${signal}): ${stderr.slice(-1000)}`));
      } else if (code === 0) {
        resolvePromise({ stdout: stdout.trim(), stderr });
      } else {
        reject(new Error(`child exited code=${code} signal=${signal}: ${stderr.slice(-1000)}`));
      }
    });
  });
}

async function writeJsonInChild(path: string, value: unknown): Promise<void> {
  await runNodeScript(`
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { dirname } from 'node:path';
    mkdirSync(dirname(${JSON.stringify(path)}), { recursive: true, mode: 0o700 });
    writeFileSync(${JSON.stringify(path)}, ${JSON.stringify(JSON.stringify(value))}, { mode: 0o600 });
  `);
}

async function rmFileInChild(path: string): Promise<void> {
  await runNodeScript(`
    import { rmSync } from 'node:fs';
    rmSync(${JSON.stringify(path)}, { force: true });
  `);
}

async function runRecordAttemptChild(
  root: string,
  deadRoot: string,
  id: string,
  now: number,
): Promise<any | null> {
  const stdout = await runNodeScript(`
    const { BoundedOutbox } = await import(${JSON.stringify(DIST_LOCAL_LAYER_URL)});
    const outbox = new BoundedOutbox({
      root: ${JSON.stringify(root)},
      deadRoot: ${JSON.stringify(deadRoot)},
      now: () => ${now},
    });
    const item = await outbox.recordAttempt(${JSON.stringify(id)}, {
      error: 'child-update',
      retryDelayMs: 0,
    });
    console.log(JSON.stringify(item ?? null));
  `);
  return JSON.parse(stdout) as any | null;
}

async function runCleanupDeadChild(
  root: string,
  deadRoot: string,
  now: number,
): Promise<{ ok: boolean; removed?: number; code?: string }> {
  const stdout = await runNodeScript(`
    const { BoundedOutbox } = await import(${JSON.stringify(DIST_LOCAL_LAYER_URL)});
    const outbox = new BoundedOutbox({
      root: ${JSON.stringify(root)},
      deadRoot: ${JSON.stringify(deadRoot)},
      now: () => ${now},
    });
    try {
      const removed = await outbox.cleanupDead(${now}, 0);
      console.log(JSON.stringify({ ok: true, removed }));
    } catch (error) {
      console.log(JSON.stringify({ ok: false, code: error && error.code ? String(error.code) : 'error' }));
    }
  `);
  return JSON.parse(stdout) as { ok: boolean; removed?: number; code?: string };
}

async function createPendingNormalizeJournal(
  root: string,
  deadRoot: string,
  now: number,
  size: number,
  targetId: string,
): Promise<void> {
  await seedLegacy(root, size, now);
  let injected = false;
  const outbox = new BoundedOutbox({
    root,
    deadRoot,
    maxItems: size + 64,
    maxBytes: 64 * 1024 * 1024,
    now: () => now,
    normalizeFault: (phase, path) => {
      if (phase === 'before-write' && !injected && path.endsWith(`${targetId}.json`)) {
        injected = true;
        throw new Error('injected pending journal');
      }
    },
  });
  await expect(outbox.normalizeLineages({ now: now + 1000 }))
    .rejects.toThrow('injected pending journal');
}

async function interceptFirstAcquire(
  outbox: BoundedOutbox,
  phase: 'before' | 'after',
  inject: () => Promise<void>,
  run: () => Promise<void>,
): Promise<void> {
  const original = (outbox as any).acquireRotationLock.bind(outbox) as (...args: unknown[]) => Promise<unknown>;
  let intercepted = false;
  (outbox as any).acquireRotationLock = async (...args: unknown[]) => {
    if (!intercepted) {
      intercepted = true;
      if (phase === 'before') {
        await inject();
        return original(...args);
      }
      const result = await original(...args);
      await inject();
      return result;
    }
    return original(...args);
  };
  try {
    await run();
  } finally {
    delete (outbox as any).acquireRotationLock;
  }
}

async function interceptCreateExclusiveBeforeLink(
  outbox: BoundedOutbox,
  callIndex: number,
  inject: () => Promise<void>,
  run: () => Promise<void>,
): Promise<void> {
  const original = (outbox as any).createExclusiveJsonFile.bind(outbox) as (
    path: string,
    value: unknown,
  ) => Promise<void>;
  let calls = 0;
  (outbox as any).createExclusiveJsonFile = async (path: string, value: unknown) => {
    calls += 1;
    if (calls === callIndex) await inject();
    return original(path, value);
  };
  try {
    await run();
  } finally {
    delete (outbox as any).createExclusiveJsonFile;
  }
}

async function interceptWithActiveLineageItemPause(
  outbox: BoundedOutbox,
  onPaused: () => void,
  gate: Promise<void>,
): Promise<() => void> {
  const original = (outbox as any).withActiveLineageItem.bind(outbox) as (
    id: string,
    now: number,
    fallback: unknown,
    operation: (item: any, path: string) => Promise<any>,
  ) => Promise<any>;
  let pausedOnce = false;
  (outbox as any).withActiveLineageItem = async (
    id: string,
    now: number,
    fallback: unknown,
    operation: (item: any, path: string) => Promise<any>,
  ) => {
    if (!pausedOnce) {
      pausedOnce = true;
      return original(id, now, fallback, async (item: any, path: string) => {
        onPaused();
        await gate;
        return operation(item, path);
      });
    }
    return original(id, now, fallback, operation);
  };
  return () => { delete (outbox as any).withActiveLineageItem; };
}

async function interceptReleaseFinalize(
  outbox: BoundedOutbox,
  inject: () => Promise<void>,
  run: () => Promise<void>,
): Promise<void> {
  const original = (outbox as any).releaseRotationLock.bind(outbox) as (
    path: string,
    owner: string,
    options?: { afterUnlink?: () => Promise<void> | void },
  ) => Promise<void>;
  let intercepted = false;
  (outbox as any).releaseRotationLock = async (
    path: string,
    owner: string,
    options?: { afterUnlink?: () => Promise<void> | void },
  ) => {
    if (!intercepted && options?.afterUnlink) {
      intercepted = true;
      return original(path, owner, {
        afterUnlink: async () => {
          await inject();
          await options.afterUnlink!();
        },
      });
    }
    return original(path, owner, options);
  };
  try {
    await run();
  } finally {
    delete (outbox as any).releaseRotationLock;
  }
}

async function childEnqueue(
  root: string,
  deadRoot: string,
  id: string,
  { maxItems, maxBytes, now = 5_000_000, createdAt = now, expiresAt = now + 86_400_000 }: {
    maxItems: number;
    maxBytes: number;
    now?: number;
    createdAt?: number;
    expiresAt?: number;
  },
): Promise<{ id: string; duplicate: boolean }> {
  const out = await runOutboxChild(`
    import { BoundedOutbox } from ${JSON.stringify(DIST_LOCAL_LAYER_URL)};
    const outbox = new BoundedOutbox({
      root: ${JSON.stringify(root)},
      deadRoot: ${JSON.stringify(deadRoot)},
      maxItems: ${maxItems},
      maxBytes: ${maxBytes},
      now: () => ${now},
    });
    const result = await outbox.enqueue({
      id: ${JSON.stringify(id)},
      requestId: ${JSON.stringify(`req_${id}`)},
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
      createdAt: ${createdAt},
      expiresAt: ${expiresAt},
    });
    process.stdout.write(JSON.stringify({ id: result.item.id, duplicate: result.duplicate }));
  `);
  return JSON.parse(out) as { id: string; duplicate: boolean };
}

async function childRemove(root: string, deadRoot: string, id: string, now = 5_000_000): Promise<boolean> {
  const out = await runOutboxChild(`
    import { BoundedOutbox } from ${JSON.stringify(DIST_LOCAL_LAYER_URL)};
    const outbox = new BoundedOutbox({
      root: ${JSON.stringify(root)},
      deadRoot: ${JSON.stringify(deadRoot)},
      now: () => ${now},
    });
    process.stdout.write(JSON.stringify(await outbox.remove(${JSON.stringify(id)})));
  `);
  return JSON.parse(out) as boolean;
}

function pendingParentItem(id: string, child: Record<string, unknown>, createdAt = 4_999_000): Record<string, unknown> {
  return activeItem(id, createdAt, {
    state: 'pending',
    replacementIntent: {
      version: 1,
      accepted: true,
      reason: 'permanent_mixed',
      createdAt: 5_000_000,
      parentId: id,
      lineageRootId: id,
      generation: 0,
      child,
      childBodyHash: 'hash',
      childRequestId: `req_${String(child.id)}`,
      error: 'validation_failed',
      failure: { code: 'validation_failed', at: 5_000_000, retryable: false },
    },
  });
}

async function expectNoTempResidue(root: string): Promise<void> {
  for (const dir of [
    root,
    join(root, 'dead'),
    join(root, 'replaced'),
    join(root, 'pending-replacements'),
    join(root, 'revive-intents'),
  ]) {
    const entries = await readdir(dir).catch(() => []);
    expect(entries.filter((name) => name.includes('.tmp-'))).toEqual([]);
  }
}

async function waitForPath(path: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await stat(path);
      return;
    } catch {
      if (Date.now() >= deadline) throw new Error(`等待文件超时：${path}`);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
  }
}

async function sigkillAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(`child exited early code=${child.exitCode} signal=${child.signalCode}`);
  }
  const exited = new Promise<void>((resolvePromise) => { child.once('exit', () => resolvePromise()); });
  child.kill('SIGKILL');
  await exited;
}

describe('P1 outbox performance and behavior parity regressions（real FS）', () => {
  it('enqueue 增量索引：真实外部进程新增/删除即时生效，容量/lineage/pending 冲突不降级', async () => {
    const { home, root, deadRoot } = await makeHome('mebular-p1-index-');
    const outbox = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: 4,
      maxBytes: 4 * 1024 * 1024,
      now: () => 5_000_000,
    });
    await outbox.enqueue({ id: 'ob_a', requestId: 'req_a', endpoint: '/internal-object', body: { n: 1 } });
    await outbox.enqueue({ id: 'ob_b', requestId: 'req_b', endpoint: '/internal-object', body: { n: 2 } });

    // Real separate process adds one active item (cache must see it before capacity checks).
    const childAdd = await runOutboxChild(`
      import { BoundedOutbox } from ${JSON.stringify(DIST_LOCAL_LAYER_URL)};
      const outbox = new BoundedOutbox({
        root: ${JSON.stringify(root)},
        deadRoot: ${JSON.stringify(deadRoot)},
        maxItems: 4,
        maxBytes: 4 * 1024 * 1024,
        now: () => 5_000_000,
      });
      const result = await outbox.enqueue({ id: 'ob_child', requestId: 'req_child', endpoint: '/internal-object', body: { n: 3 } });
      process.stdout.write(JSON.stringify({ id: result.item.id, duplicate: result.duplicate }));
    `);
    expect(JSON.parse(childAdd)).toEqual({ id: 'ob_child', duplicate: false });
    await outbox.enqueue({ id: 'ob_c', requestId: 'req_c', endpoint: '/internal-object', body: { n: 4 } });
    await expect(outbox.enqueue({
      id: 'ob_d',
      requestId: 'req_d',
      endpoint: '/internal-object',
      body: { n: 5 },
    })).rejects.toMatchObject({ code: 'outbox_full' });

    // Real separate process removes the child; next enqueue must observe the freed slot.
    const childRemove = await runOutboxChild(`
      import { BoundedOutbox } from ${JSON.stringify(DIST_LOCAL_LAYER_URL)};
      const outbox = new BoundedOutbox({
        root: ${JSON.stringify(root)},
        deadRoot: ${JSON.stringify(deadRoot)},
        maxItems: 4,
        maxBytes: 4 * 1024 * 1024,
        now: () => 5_000_000,
      });
      process.stdout.write(JSON.stringify({ removed: await outbox.remove('ob_child') }));
    `);
    expect(JSON.parse(childRemove)).toEqual({ removed: true });
    await outbox.enqueue({ id: 'ob_d', requestId: 'req_d', endpoint: '/internal-object', body: { n: 5 } });
    expect((await outbox.list()).map((item) => item.id).sort()).toEqual(['ob_a', 'ob_b', 'ob_c', 'ob_d']);

    // External dead-state lineage reference is detected after cache warm.
    const lineageHome = await makeHome('mebular-p1-lineage-');
    const lineageOutbox = new BoundedOutbox({
      root: lineageHome.root,
      deadRoot: lineageHome.deadRoot,
      maxItems: 16,
      maxBytes: 4 * 1024 * 1024,
      now: () => 5_000_000,
    });
    await lineageOutbox.enqueue({ id: 'ob_warm', requestId: 'req_warm', endpoint: '/internal-object', body: { warm: true } });
    const deadRefPath = join(lineageHome.deadRoot, 'ob_ref_child.json');
    await writeFile(deadRefPath, JSON.stringify(activeItem('ob_ref_child', 4_999_000, {
      state: 'dead',
      parentId: 'ob_ref_target',
      lineageRootId: 'ob_ref_target',
      deadAt: 5_000_000,
      error: 'retention_expired',
    })), { mode: 0o600 });
    await expect(lineageOutbox.enqueue({
      id: 'ob_ref_target',
      requestId: 'req_ref_target',
      endpoint: '/internal-object',
      body: { n: 1 },
    })).rejects.toMatchObject({ code: 'outbox_conflict' });
    await rm(deadRefPath, { force: true });
    expect(await lineageOutbox.enqueue({
      id: 'ob_ref_target',
      requestId: 'req_ref_target',
      endpoint: '/internal-object',
      body: { n: 1 },
    })).toMatchObject({ duplicate: false, item: { id: 'ob_ref_target' } });

    // External pending replacement parent/child blocks same-ID enqueue across both states.
    const pendingDir = join(lineageHome.root, 'pending-replacements');
    const pendingPath = join(pendingDir, 'ob_pending_parent.json');
    const pendingChild = activeItem('ob_pending_child', 4_999_500);
    await writeFile(pendingPath, JSON.stringify(activeItem('ob_pending_parent', 4_999_000, {
      state: 'pending',
      replacementIntent: {
        version: 1,
        accepted: true,
        reason: 'permanent_mixed',
        createdAt: 5_000_000,
        parentId: 'ob_pending_parent',
        lineageRootId: 'ob_pending_parent',
        generation: 0,
        child: pendingChild,
        childBodyHash: 'hash',
        childRequestId: 'req_ob_pending_child',
        error: 'validation_failed',
        failure: { code: 'validation_failed', at: 5_000_000, retryable: false },
      },
    })), { mode: 0o600 });
    await expect(lineageOutbox.enqueue({
      id: 'ob_pending_parent',
      requestId: 'req_retry_parent',
      endpoint: '/internal-object',
      body: { n: 2 },
    })).rejects.toMatchObject({ code: 'outbox_conflict' });
    await expect(lineageOutbox.enqueue({
      id: 'ob_pending_child',
      requestId: 'req_ob_pending_child',
      endpoint: '/internal-object',
      body: { n: 2 },
    })).rejects.toMatchObject({ code: 'outbox_conflict' });
    await rm(pendingPath, { force: true });
    expect(await lineageOutbox.enqueue({
      id: 'ob_pending_child',
      requestId: 'req_ob_pending_child',
      endpoint: '/internal-object',
      body: { n: 2 },
    })).toMatchObject({ duplicate: false, item: { id: 'ob_pending_child' } });
    expect((await readdir(join(home, 'outbox', 'dead'))).length).toBe(0);
  });

  it('P1-A 外部写入落在 acquire lock 前窗口：容量不超限、后续 full 不被永久隐藏（真实子进程 FS 写入）', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-pre-window-cap-');
    const outbox = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: 3,
      maxBytes: 4 * 1024 * 1024,
      now: () => 5_000_000,
    });
    await outbox.enqueue({ id: 'ob_a', requestId: 'req_a', endpoint: '/internal-object', body: { n: 1 } });
    await interceptFirstAcquire(outbox, 'before', async () => {
      // Independent BoundedOutbox B completes a real enqueue + releases before A acquires lock.
      expect(await childEnqueue(root, deadRoot, 'ob_b', {
        maxItems: 3,
        maxBytes: 4 * 1024 * 1024,
      })).toEqual({ id: 'ob_b', duplicate: false });
    }, async () => {
      await outbox.enqueue({ id: 'ob_c', requestId: 'req_c', endpoint: '/internal-object', body: { n: 1 } });
      await expect(outbox.enqueue({
        id: 'ob_d',
        requestId: 'req_d',
        endpoint: '/internal-object',
        body: { n: 1 },
      })).rejects.toMatchObject({ code: 'outbox_full' });
    });
    expect((await readdir(root)).filter((name) => name.endsWith('.json'))).toHaveLength(3);
    await expect(outbox.enqueue({
      id: 'ob_e',
      requestId: 'req_e',
      endpoint: '/internal-object',
      body: { n: 1 },
    })).rejects.toMatchObject({ code: 'outbox_full' });
  });

  it('P1-1 精确复现：maxItems=1，A 在 acquire lock 前暂停期间独立 BoundedOutbox B 入队 external，A 必须 outbox_full', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-exact1-');
    const outbox = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: 1,
      maxBytes: 4 * 1024 * 1024,
      now: () => 5_000_000,
    });
    await interceptFirstAcquire(outbox, 'before', async () => {
      expect(await childEnqueue(root, deadRoot, 'ob_external', {
        maxItems: 1,
        maxBytes: 4 * 1024 * 1024,
      })).toEqual({ id: 'ob_external', duplicate: false });
    }, async () => {
      await expect(outbox.enqueue({
        id: 'ob_first',
        requestId: 'req_ob_first',
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
        createdAt: 5_000_000,
        expiresAt: 5_000_000 + 86_400_000,
      })).rejects.toMatchObject({ code: 'outbox_full' });
    });
    expect((await readdir(root)).filter((name) => name.endsWith('.json'))).toEqual(['ob_external.json']);
  });

  it('P1-publish 精确复现：A 在 createExclusiveJsonFile 内 beforePublish 后/link 前暂停，真实 child BoundedOutbox B 完成 enqueue，A 必须看到 B 且不永久隐藏', async () => {
    // maxItems=2 exact leader reproduction through real host.createExclusiveJsonFile hook.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-publish-items-');
      const now = 5_000_000;
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 2,
        maxBytes: 4 * 1024 * 1024,
        now: () => now,
      });
      const input = (id: string) => ({
        id,
        requestId: `req_${id}`,
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
        createdAt: now,
        expiresAt: now + 86_400_000,
      });
      await outbox.enqueue(input('ob_a'));
      await interceptCreateExclusiveBeforeLink(outbox, 1, async () => {
        expect(await childEnqueue(root, deadRoot, 'ob_b', {
          maxItems: 2,
          maxBytes: 4 * 1024 * 1024,
        })).toEqual({ id: 'ob_b', duplicate: false });
      }, async () => {
        await expect(outbox.enqueue(input('ob_c'))).rejects.toMatchObject({ code: 'outbox_full' });
      });
      expect((await readdir(root)).filter((name) => name.endsWith('.json')).sort())
        .toEqual(['ob_a.json', 'ob_b.json']);
      // Subsequent calls must not lose B permanently.
      await expect(outbox.enqueue(input('ob_d'))).rejects.toMatchObject({ code: 'outbox_full' });
      expect((await readdir(root)).filter((name) => name.endsWith('.json')).sort())
        .toEqual(['ob_a.json', 'ob_b.json']);
    }
    // maxBytes capacity across publish-internal window.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-publish-bytes-');
      const now = 5_000_000;
      const aBytes = Buffer.byteLength(JSON.stringify(activeItem('ob_a', now)), 'utf8');
      const bBytes = Buffer.byteLength(JSON.stringify(activeItem('ob_b', now)), 'utf8');
      const maxBytes = aBytes + bBytes + 5;
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 10,
        maxBytes,
        now: () => now,
      });
      const input = (id: string) => ({
        id,
        requestId: `req_${id}`,
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
        createdAt: now,
        expiresAt: now + 86_400_000,
      });
      await outbox.enqueue(input('ob_a'));
      await interceptCreateExclusiveBeforeLink(outbox, 1, async () => {
        expect(await childEnqueue(root, deadRoot, 'ob_b', {
          maxItems: 10,
          maxBytes,
        })).toEqual({ id: 'ob_b', duplicate: false });
      }, async () => {
        await expect(outbox.enqueue(input('ob_c'))).rejects.toMatchObject({ code: 'outbox_full' });
      });
    }
    // Active-root lineage ref written by real child FS during publish window remains visible.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-publish-active-lineage-');
      const now = 5_000_000;
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 10,
        maxBytes: 4 * 1024 * 1024,
        now: () => now,
      });
      const input = (id: string) => ({
        id,
        requestId: `req_${id}`,
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
        createdAt: now,
        expiresAt: now + 86_400_000,
      });
      await outbox.enqueue(input('ob_a'));
      const activeRefPath = join(root, 'ob_ref.json');
      await interceptCreateExclusiveBeforeLink(outbox, 1, async () => {
        await writeJsonInChild(activeRefPath, activeItem('ob_ref', now - 1_000, {
          parentId: 'ob_target',
          lineageRootId: 'ob_target',
        }));
      }, async () => {
        await outbox.enqueue(input('ob_first'));
      });
      await expect(outbox.enqueue({
        id: 'ob_target',
        requestId: 'req_ob_target',
        endpoint: '/internal-object',
        body: { n: 1 },
      })).rejects.toMatchObject({ code: 'outbox_conflict' });
      await expect(outbox.enqueue({
        id: 'ob_target',
        requestId: 'req_ob_target',
        endpoint: '/internal-object',
        body: { n: 1 },
      })).rejects.toMatchObject({ code: 'outbox_conflict' });
      await rm(activeRefPath, { force: true });
      await outbox.enqueue({
        id: 'ob_target',
        requestId: 'req_ob_target',
        endpoint: '/internal-object',
        body: { n: 1 },
      });
    }
    // deadline/pending refs written by real child FS during publish window remain visible.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-publish-dirs-');
      const now = 5_000_000;
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 10,
        maxBytes: 4 * 1024 * 1024,
        now: () => now,
      });
      const input = (id: string) => ({
        id,
        requestId: `req_${id}`,
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
        createdAt: now,
        expiresAt: now + 86_400_000,
      });
      await outbox.enqueue(input('ob_a'));
      const pendingPath = join(root, 'pending-replacements', 'ob_pending_parent.json');
      await interceptCreateExclusiveBeforeLink(outbox, 1, async () => {
        await writeJsonInChild(join(deadRoot, 'ob_ref_child.json'), activeItem('ob_ref_child', now - 1_000, {
          state: 'dead',
          parentId: 'ob_target',
          lineageRootId: 'ob_target',
          deadAt: now,
          error: 'retention_expired',
        }));
        await writeJsonInChild(pendingPath, pendingParentItem(
          'ob_pending_parent',
          activeItem('ob_pending_child', now - 500),
          now - 1_000,
        ));
      }, async () => {
        await outbox.enqueue(input('ob_first'));
      });
      await expect(outbox.enqueue({
        id: 'ob_target',
        requestId: 'req_ob_target',
        endpoint: '/internal-object',
        body: { n: 1 },
      })).rejects.toMatchObject({ code: 'outbox_conflict' });
      await expect(outbox.enqueue({
        id: 'ob_pending_child',
        requestId: 'req_ob_pending_child',
        endpoint: '/internal-object',
        body: { n: 2 },
      })).rejects.toMatchObject({ code: 'outbox_conflict' });
      await rm(join(deadRoot, 'ob_ref_child.json'), { force: true });
      await rm(pendingPath, { force: true });
      await outbox.enqueue({
        id: 'ob_pending_child',
        requestId: 'req_ob_pending_child',
        endpoint: '/internal-object',
        body: { n: 2 },
      });
    }
    // EEXIST stale-lock reclaim then retry publish: real B enqueue on retry attempt is observed.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-publish-retry-');
      const now = 5_000_000;
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 2,
        maxBytes: 4 * 1024 * 1024,
        now: () => now,
      });
      const input = (id: string) => ({
        id,
        requestId: `req_${id}`,
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
        createdAt: now,
        expiresAt: now + 86_400_000,
      });
      await outbox.enqueue(input('ob_a'));
      const staleLockPath = join(root, 'rotation.lock');
      await writeFile(staleLockPath, JSON.stringify({
        version: 1,
        owner: 'stale-owner',
        pid: 2_147_483_647,
        processStartTime: 1,
        acquiredAt: 1,
        leaseUntil: 2,
        heartbeatAt: 1,
        kind: 'mutation',
      }), { mode: 0o600 });
      // call 1 hits EEXIST; stale reclaim; call 2 injects B before successful link.
      await interceptCreateExclusiveBeforeLink(outbox, 2, async () => {
        expect(await childEnqueue(root, deadRoot, 'ob_b', {
          maxItems: 2,
          maxBytes: 4 * 1024 * 1024,
        })).toEqual({ id: 'ob_b', duplicate: false });
      }, async () => {
        await expect(outbox.enqueue(input('ob_c'))).rejects.toMatchObject({ code: 'outbox_full' });
      });
      expect((await readdir(root)).filter((name) => name.endsWith('.json')).sort())
        .toEqual(['ob_a.json', 'ob_b.json']);
      await expect(stat(staleLockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('P1-2 精确复现：post-release refresh 前 B 完成 enqueue/remove 或外部 dead/pending 写入，不盲签名且后续容量/lineage/pending 正确', async () => {
    // Exact items.maxItems=2 post-release interleaving: B enqueue between A unlock rm and A refresh.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-postrel-items-');
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 2,
        maxBytes: 4 * 1024 * 1024,
        now: () => 5_000_000,
      });
      await interceptReleaseFinalize(outbox, async () => {
        expect(await childEnqueue(root, deadRoot, 'ob_external', {
          maxItems: 2,
          maxBytes: 4 * 1024 * 1024,
        })).toEqual({ id: 'ob_external', duplicate: false });
      }, async () => {
        await outbox.enqueue({
          id: 'ob_first',
          requestId: 'req_ob_first',
          endpoint: '/internal-object',
          body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
          createdAt: 5_000_000,
          expiresAt: 5_000_000 + 86_400_000,
        });
      });
      await expect(outbox.enqueue({
        id: 'ob_third',
        requestId: 'req_ob_third',
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
        createdAt: 5_000_000,
        expiresAt: 5_000_000 + 86_400_000,
      })).rejects.toMatchObject({ code: 'outbox_full' });
      expect((await readdir(root)).filter((name) => name.endsWith('.json')).sort())
        .toEqual(['ob_external.json', 'ob_first.json']);
    }
    // Exact maxBytes post-release interleaving.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-postrel-bytes-');
      const now = 5_000_000;
      const firstBytes = Buffer.byteLength(JSON.stringify(activeItem('ob_first', now)), 'utf8');
      const externalBytes = Buffer.byteLength(JSON.stringify(activeItem('ob_external', now)), 'utf8');
      const maxBytes = firstBytes + externalBytes + 5;
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 10,
        maxBytes,
        now: () => now,
      });
      await interceptReleaseFinalize(outbox, async () => {
        expect(await childEnqueue(root, deadRoot, 'ob_external', {
          maxItems: 10,
          maxBytes,
        })).toEqual({ id: 'ob_external', duplicate: false });
      }, async () => {
        await outbox.enqueue({
          id: 'ob_first',
          requestId: 'req_ob_first',
          endpoint: '/internal-object',
          body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
          createdAt: now,
          expiresAt: now + 86_400_000,
        });
      });
      await expect(outbox.enqueue({
        id: 'ob_third',
        requestId: 'req_ob_third',
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
        createdAt: now,
        expiresAt: now + 86_400_000,
      })).rejects.toMatchObject({ code: 'outbox_full' });
    }
    // Post-release external remove must not leave a stale full/duplicate cache.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-postrel-remove-');
      const now = 5_000_000;
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 2,
        maxBytes: 4 * 1024 * 1024,
        now: () => now,
      });
      await outbox.enqueue({
        id: 'ob_a',
        requestId: 'req_ob_a',
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
        createdAt: now,
        expiresAt: now + 86_400_000,
      });
      await interceptReleaseFinalize(outbox, async () => {
        expect(await childRemove(root, deadRoot, 'ob_a')).toBe(true);
      }, async () => {
        await outbox.enqueue({
          id: 'ob_first',
          requestId: 'req_ob_first',
          endpoint: '/internal-object',
          body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
          createdAt: now,
          expiresAt: now + 86_400_000,
        });
      });
      await outbox.enqueue({
        id: 'ob_b',
        requestId: 'req_ob_b',
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
        createdAt: now,
        expiresAt: now + 86_400_000,
      });
      expect((await readdir(root)).filter((name) => name.endsWith('.json')).sort())
        .toEqual(['ob_b.json', 'ob_first.json']);
    }
    // Post-release external dead lineage ref + pending parent/child writes remain visible.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-postrel-dirs-');
      const now = 5_000_000;
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 10,
        maxBytes: 4 * 1024 * 1024,
        now: () => now,
      });
      await outbox.enqueue({
        id: 'ob_warm',
        requestId: 'req_ob_warm',
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
        createdAt: now,
        expiresAt: now + 86_400_000,
      });
      const pendingPath = join(root, 'pending-replacements', 'ob_pending_parent.json');
      await interceptReleaseFinalize(outbox, async () => {
        await writeJsonInChild(join(deadRoot, 'ob_ref_child.json'), activeItem('ob_ref_child', now - 1_000, {
          state: 'dead',
          parentId: 'ob_target',
          lineageRootId: 'ob_target',
          deadAt: now,
          error: 'retention_expired',
        }));
        await writeJsonInChild(pendingPath, pendingParentItem(
          'ob_pending_parent',
          activeItem('ob_pending_child', now - 500),
          now - 1_000,
        ));
      }, async () => {
        await outbox.enqueue({
          id: 'ob_first',
          requestId: 'req_ob_first',
          endpoint: '/internal-object',
          body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
          createdAt: now,
          expiresAt: now + 86_400_000,
        });
      });
      await expect(outbox.enqueue({
        id: 'ob_target',
        requestId: 'req_ob_target',
        endpoint: '/internal-object',
        body: { n: 1 },
      })).rejects.toMatchObject({ code: 'outbox_conflict' });
      await expect(outbox.enqueue({
        id: 'ob_pending_child',
        requestId: 'req_ob_pending_child',
        endpoint: '/internal-object',
        body: { n: 2 },
      })).rejects.toMatchObject({ code: 'outbox_conflict' });
      await rm(join(deadRoot, 'ob_ref_child.json'), { force: true });
      await rm(pendingPath, { force: true });
      await outbox.enqueue({
        id: 'ob_pending_child',
        requestId: 'req_ob_pending_child',
        endpoint: '/internal-object',
        body: { n: 2 },
      });
    }
  });

  it('P1-2 高顾问 fail-closed：state-version 写入失败必须释放锁/拒绝写入/不绕过容量或 lineage，恢复后正常', async () => {
    if (process.platform === 'win32') return; // chmod write-permission fault is POSIX
    const { root, deadRoot } = await makeHome('mebular-p1-token-fail-');
    const now = 5_000_000;
    const outbox = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: 2,
      maxBytes: 4 * 1024 * 1024,
      now: () => now,
    });
    const input = (id: string) => ({
      id,
      requestId: `req_${id}`,
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
      createdAt: now,
      expiresAt: now + 86_400_000,
    });
    await outbox.enqueue(input('ob_seed'));
    const tokenPath = join(root, 'locks', '.state-version');
    const oldToken = await readFile(tokenPath, 'utf-8');
    await chmod(tokenPath, 0o400);
    try {
      await expect(outbox.enqueue(input('ob_first'))).rejects.toMatchObject({ code: 'storage_full' });
      // No business item written, no lock leaked, old readable token unchanged.
      expect((await readdir(root)).filter((name) => name.endsWith('.json')).sort())
        .toEqual(['ob_seed.json']);
      await expect(stat(join(root, 'rotation.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readFile(tokenPath, 'utf-8')).toBe(oldToken);
      expect((await outbox.stats()).items).toBe(1);
      // Transient (durable:false) lineage lock path behavior is unchanged under token write failure.
      const lineageRoot = 'ob_seed';
      const lineageOwner = 'transient-lock-fault-test';
      const lineageLockPath = (outbox as any).lineageLockPath(lineageRoot) as string;
      const acquired = await (outbox as any).acquireRotationLock(
        lineageLockPath,
        'lineage',
        lineageOwner,
        now,
        lineageRoot,
        { durable: false },
      );
      expect(acquired).toMatchObject({ kind: 'lineage', lineageRootId: lineageRoot });
      await (outbox as any).releaseRotationLock(lineageLockPath, lineageOwner);
      expect(await readFile(tokenPath, 'utf-8')).toBe(oldToken);
    } finally {
      await chmod(tokenPath, 0o600);
    }
    // Recovery: normal capacity and lineage behavior work after token becomes writable.
    await outbox.enqueue(input('ob_first'));
    await expect(outbox.enqueue(input('ob_third'))).rejects.toMatchObject({ code: 'outbox_full' });
    expect((await readdir(root)).filter((name) => name.endsWith('.json')).sort())
      .toEqual(['ob_first.json', 'ob_seed.json']);
    await writeJsonInChild(join(deadRoot, 'ob_ref_child.json'), activeItem('ob_ref_child', now - 1_000, {
      state: 'dead',
      parentId: 'ob_target',
      lineageRootId: 'ob_target',
      deadAt: now,
      error: 'retention_expired',
    }));
    await expect(outbox.enqueue({
      id: 'ob_target',
      requestId: 'req_ob_target',
      endpoint: '/internal-object',
      body: { n: 1 },
    })).rejects.toMatchObject({ code: 'outbox_conflict' });
  });

  it('P1-overlap 精确复现：B.remove durable lineage 锁 paused before rm；A 写 first/release 后 B 完成 rm 再 A finalize；cache 不保留 phantom victim（items + maxBytes）', async () => {
    const now = 5_000_000;
    const entry = (id: string, body: Record<string, unknown>) => ({
      id,
      requestId: `req_${id}`,
      endpoint: '/internal-object',
      body,
      createdAt: now,
      expiresAt: now + 86_400_000,
    });
    // Items: maxItems=2; victim+first then victim removed -> second must fit.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-overlap-items-');
      const maxBytes = 4 * 1024 * 1024;
      const outboxA = new BoundedOutbox({ root, deadRoot, maxItems: 2, maxBytes, now: () => now });
      const outboxB = new BoundedOutbox({ root, deadRoot, maxItems: 2, maxBytes, now: () => now });
      const smallBody = { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 };
      await outboxA.enqueue(entry('ob_victim', smallBody));
      let releaseB!: () => void;
      let markPaused!: () => void;
      const paused = new Promise<void>((resolvePromise) => { markPaused = resolvePromise; });
      const gate = new Promise<void>((resolvePromise) => { releaseB = resolvePromise; });
      const restoreB = await interceptWithActiveLineageItemPause(outboxB, markPaused, gate);
      const removing = outboxB.remove('ob_victim');
      await paused;
      // B holds durable lineage lock/marker/token; victim still on disk.
      await interceptReleaseFinalize(outboxA, async () => {
        releaseB();
        expect(await removing).toBe(true);
      }, async () => {
        await outboxA.enqueue(entry('ob_first', smallBody));
      });
      restoreB();
      // Victim was removed; disk has only ob_first -> ob_second must enqueue (not stale outbox_full).
      await outboxA.enqueue(entry('ob_second', smallBody));
      expect((await readdir(root)).filter((name) => name.endsWith('.json')).sort())
        .toEqual(['ob_first.json', 'ob_second.json']);
      expect((await outboxA.stats()).items).toBe(2);
    }
    // Bytes: stale victim bytes must not permanently consume maxBytes after removal.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-overlap-bytes-');
      const victimBody = { kind: 'context_checkpoint', expectedRevision: 1, seed: 7, payload: 'v'.repeat(400) };
      const smallBody = { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 };
      const victimBytes = Buffer.byteLength(JSON.stringify(activeItem('ob_victim', now, { body: victimBody })), 'utf8');
      const firstBytes = Buffer.byteLength(JSON.stringify(activeItem('ob_first', now, { body: smallBody })), 'utf8');
      const secondBytes = Buffer.byteLength(JSON.stringify(activeItem('ob_second', now, { body: smallBody })), 'utf8');
      const maxBytes = Math.max(victimBytes + firstBytes, firstBytes + secondBytes) + 5;
      expect(victimBytes + firstBytes + secondBytes).toBeGreaterThan(maxBytes);
      const outboxA = new BoundedOutbox({ root, deadRoot, maxItems: 10, maxBytes, now: () => now });
      const outboxB = new BoundedOutbox({ root, deadRoot, maxItems: 10, maxBytes, now: () => now });
      await outboxA.enqueue(entry('ob_victim', victimBody));
      let releaseB!: () => void;
      let markPaused!: () => void;
      const paused = new Promise<void>((resolvePromise) => { markPaused = resolvePromise; });
      const gate = new Promise<void>((resolvePromise) => { releaseB = resolvePromise; });
      const restoreB = await interceptWithActiveLineageItemPause(outboxB, markPaused, gate);
      const removing = outboxB.remove('ob_victim');
      await paused;
      await interceptReleaseFinalize(outboxA, async () => {
        releaseB();
        expect(await removing).toBe(true);
      }, async () => {
        await outboxA.enqueue(entry('ob_first', smallBody));
      });
      restoreB();
      await outboxA.enqueue(entry('ob_second', smallBody));
      expect((await readdir(root)).filter((name) => name.endsWith('.json')).sort())
        .toEqual(['ob_first.json', 'ob_second.json']);
      expect((await outboxA.stats()).items).toBe(2);
    }
    // Metadata update (recordAttempt grows bytes): stale old bytes must not allow exceeding maxBytes.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-overlap-meta-');
      const victimBody = { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 };
      const smallBody = { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 };
      const oldVictim = activeItem('ob_victim', now, { body: victimBody });
      const errorText = 'metadata-update-'.repeat(12);
      const newVictim = {
        ...oldVictim,
        attempts: 1,
        lastAttemptAt: now,
        lastError: errorText,
        nextAttemptAt: now,
      };
      const oldVictimBytes = Buffer.byteLength(JSON.stringify(oldVictim), 'utf8');
      const newVictimBytes = Buffer.byteLength(JSON.stringify(newVictim), 'utf8');
      const firstBytes = Buffer.byteLength(JSON.stringify(activeItem('ob_first', now, { body: smallBody })), 'utf8');
      const secondBytes = Buffer.byteLength(JSON.stringify(activeItem('ob_second', now, { body: smallBody })), 'utf8');
      // Old bytes + first + second fits; new victim bytes + first + second exceeds max.
      const maxBytes = oldVictimBytes + firstBytes + secondBytes + 10;
      expect(newVictimBytes + firstBytes).toBeLessThanOrEqual(maxBytes);
      expect(newVictimBytes + firstBytes + secondBytes).toBeGreaterThan(maxBytes);
      const outboxA = new BoundedOutbox({ root, deadRoot, maxItems: 10, maxBytes, now: () => now });
      const outboxB = new BoundedOutbox({ root, deadRoot, maxItems: 10, maxBytes, now: () => now });
      await outboxA.enqueue(entry('ob_victim', victimBody));
      let releaseB!: () => void;
      let markPaused!: () => void;
      const paused = new Promise<void>((resolvePromise) => { markPaused = resolvePromise; });
      const gate = new Promise<void>((resolvePromise) => { releaseB = resolvePromise; });
      const restoreB = await interceptWithActiveLineageItemPause(outboxB, markPaused, gate);
      const recording = outboxB.recordAttempt('ob_victim', { error: errorText, retryDelayMs: 0 });
      await paused;
      await interceptReleaseFinalize(outboxA, async () => {
        releaseB();
        expect(await recording).toMatchObject({ id: 'ob_victim', attempts: 1 });
      }, async () => {
        await outboxA.enqueue(entry('ob_first', smallBody));
      });
      restoreB();
      // Victim now carries larger metadata; second no longer fits maxBytes.
      await expect(outboxA.enqueue(entry('ob_second', smallBody))).rejects.toMatchObject({ code: 'outbox_full' });
      expect((await outboxA.stats()).items).toBe(2);
    }
  });

  it('P1-failclosed-control 控制面读取失败 fail-closed，不删除 live marker，恢复后 items/bytes 容量正确', async () => {
    if (process.platform === 'win32') return; // POSIX chmod EACCES fault
    const now = 5_000_000;
    const entry = (id: string, body: Record<string, unknown>) => ({
      id,
      requestId: `req_${id}`,
      endpoint: '/internal-object',
      body,
      createdAt: now,
      expiresAt: now + 86_400_000,
    });
    const runCase = async (
      prefix: string,
      victimBody: Record<string, unknown>,
      smallBody: Record<string, unknown>,
      maxItems: number,
      maxBytes: number,
    ): Promise<void> => {
      const { root, deadRoot } = await makeHome(prefix);
      const outboxA = new BoundedOutbox({ root, deadRoot, maxItems, maxBytes, now: () => now });
      const outboxB = new BoundedOutbox({ root, deadRoot, maxItems, maxBytes, now: () => now });
      await outboxA.enqueue(entry('ob_victim', victimBody));
      let allowRm!: () => void;
      let markPaused!: () => void;
      const paused = new Promise<void>((resolvePromise) => { markPaused = resolvePromise; });
      const beforeRmGate = new Promise<void>((resolvePromise) => { allowRm = resolvePromise; });
      let holdAfterRm!: () => void;
      let markAfterRm!: () => void;
      const afterRmPaused = new Promise<void>((resolvePromise) => { markAfterRm = resolvePromise; });
      const afterRmGate = new Promise<void>((resolvePromise) => { holdAfterRm = resolvePromise; });
      const originalWithLineage = (outboxB as any).withActiveLineageItem.bind(outboxB) as (
        id: string,
        now: number,
        fallback: unknown,
        operation: (item: any, path: string) => Promise<any>,
      ) => Promise<any>;
      let intercepted = false;
      (outboxB as any).withActiveLineageItem = async (
        id: string,
        nowArg: number,
        fallback: unknown,
        operation: (item: any, path: string) => Promise<any>,
      ) => {
        if (!intercepted) {
          intercepted = true;
          return originalWithLineage(id, nowArg, fallback, async (item: any, path: string) => {
            markPaused();
            await beforeRmGate;
            const result = await operation(item, path);
            markAfterRm();
            await afterRmGate;
            return result;
          });
        }
        return originalWithLineage(id, nowArg, fallback, operation);
      };
      const removing = outboxB.remove('ob_victim');
      await paused;
      const activityDir = join(root, 'locks', '.active-writers');
      const markersBeforeA = (await readdir(activityDir)).filter((name) => name.endsWith('.json'));
      expect(markersBeforeA).toHaveLength(1);
      const bMarkerName = markersBeforeA[0]!;

      const originalRelease = (outboxA as any).releaseRotationLock.bind(outboxA) as (
        path: string,
        owner: string,
        options?: { afterUnlink?: () => Promise<void> | void },
      ) => Promise<void>;
      let releaseIntercepted = false;
      (outboxA as any).releaseRotationLock = async (
        path: string,
        owner: string,
        options?: { afterUnlink?: () => Promise<void> | void },
      ) => {
        if (!releaseIntercepted && options?.afterUnlink) {
          releaseIntercepted = true;
          return originalRelease(path, owner, {
            afterUnlink: async () => {
              allowRm();
              await afterRmPaused;
              // B has performed real rm while still holding lineage lock/marker;
              // make activity readdir persistently fail with EACCES.
              await chmod(activityDir, 0o000);
              try {
                await options.afterUnlink!();
              } finally {
                await chmod(activityDir, 0o700);
              }
              expect((await readdir(activityDir)).filter((name) => name.endsWith('.json')))
                .toContain(bMarkerName);
              holdAfterRm();
              expect(await removing).toBe(true);
              expect((await readdir(activityDir)).filter((name) => name.endsWith('.json')))
                .not.toContain(bMarkerName);
            },
          });
        }
        return originalRelease(path, owner, options);
      };
      try {
        // A enqueue succeeds writing first, but finalize must fail-closed under readdir EACCES.
        await outboxA.enqueue(entry('ob_first', smallBody));
      } finally {
        delete (outboxA as any).releaseRotationLock;
        delete (outboxB as any).withActiveLineageItem;
      }
      // Victim is gone; next enqueue must use disk count/bytes, not stale victim+first.
      await outboxA.enqueue(entry('ob_second', smallBody));
      expect((await readdir(root)).filter((name) => name.endsWith('.json')).sort())
        .toEqual(['ob_first.json', 'ob_second.json']);
      expect((await outboxA.stats()).items).toBe(2);
      expect((await readdir(activityDir)).filter((name) => name.endsWith('.json'))).toEqual([]);
    };
    const smallBody = { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 };
    await runCase('mebular-p1-failclosed-items-', smallBody, smallBody, 2, 4 * 1024 * 1024);
    const victimBody = { kind: 'context_checkpoint', expectedRevision: 1, seed: 7, payload: 'v'.repeat(400) };
    const victimBytes = Buffer.byteLength(JSON.stringify(activeItem('ob_victim', now, { body: victimBody })), 'utf8');
    const firstBytes = Buffer.byteLength(JSON.stringify(activeItem('ob_first', now, { body: smallBody })), 'utf8');
    const secondBytes = Buffer.byteLength(JSON.stringify(activeItem('ob_second', now, { body: smallBody })), 'utf8');
    const maxBytes = Math.max(victimBytes + firstBytes, firstBytes + secondBytes) + 5;
    expect(victimBytes + firstBytes + secondBytes).toBeGreaterThan(maxBytes);
    await runCase('mebular-p1-failclosed-bytes-', victimBody, smallBody, 10, maxBytes);
  });

  it('P1-failclosed-markers 未读/损坏/清理失败 marker 保留且 fail-closed；stale dead marker 可恢复清理', async () => {
    if (process.platform === 'win32') return; // POSIX chmod unreadable marker fault
    const now = 5_000_000;
    const entry = (id: string, body: Record<string, unknown>) => ({
      id,
      requestId: `req_${id}`,
      endpoint: '/internal-object',
      body,
      createdAt: now,
      expiresAt: now + 86_400_000,
    });
    const smallBody = { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 };

    // 1) Unreadable marker: retained, no rebase, capacity recovers after removal.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-marker-unreadable-');
      const outbox = new BoundedOutbox({ root, deadRoot, maxItems: 2, maxBytes: 4 * 1024 * 1024, now: () => now });
      await outbox.enqueue(entry('ob_victim', smallBody));
      const activityDir = join(root, 'locks', '.active-writers');
      const markerPath = join(activityDir, '999999-unreadable.json');
      await writeFile(markerPath, JSON.stringify({ pid: process.pid }), { mode: 0o600 });
      await chmod(markerPath, 0o000);
      try {
        await interceptReleaseFinalize(outbox, async () => {
          await rmFileInChild(join(root, 'ob_victim.json'));
        }, async () => {
          await outbox.enqueue(entry('ob_first', smallBody));
        });
        expect((await readdir(activityDir)).filter((name) => name.endsWith('.json')))
          .toContain('999999-unreadable.json');
      } finally {
        await chmod(markerPath, 0o600);
        await rm(markerPath, { force: true });
      }
      await outbox.enqueue(entry('ob_second', smallBody));
      expect((await readdir(root)).filter((name) => name.endsWith('.json')).sort())
        .toEqual(['ob_first.json', 'ob_second.json']);
      expect((await outbox.stats()).items).toBe(2);
    }

    // 2) Corrupt/parse-failure marker: retained, no rebase.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-marker-corrupt-');
      const outbox = new BoundedOutbox({ root, deadRoot, maxItems: 2, maxBytes: 4 * 1024 * 1024, now: () => now });
      await outbox.enqueue(entry('ob_victim', smallBody));
      const activityDir = join(root, 'locks', '.active-writers');
      const markerPath = join(activityDir, 'corrupt-marker.json');
      await writeFile(markerPath, '{not-json', { mode: 0o600 });
      await interceptReleaseFinalize(outbox, async () => {
        await rmFileInChild(join(root, 'ob_victim.json'));
      }, async () => {
        await outbox.enqueue(entry('ob_first', smallBody));
      });
      expect((await readdir(activityDir)).filter((name) => name.endsWith('.json')))
        .toContain('corrupt-marker.json');
      await rm(markerPath, { force: true });
      await outbox.enqueue(entry('ob_second', smallBody));
      expect((await outbox.stats()).items).toBe(2);
    }

    // 3) Dead marker cleanup failure (read capability only, no write permission): retained + fail-closed.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-marker-dead-cleanup-fail-');
      const outbox = new BoundedOutbox({ root, deadRoot, maxItems: 2, maxBytes: 4 * 1024 * 1024, now: () => now });
      await outbox.enqueue(entry('ob_victim', smallBody));
      const activityDir = join(root, 'locks', '.active-writers');
      const deadMarker = join(activityDir, '2147483647-dead.json');
      await writeFile(deadMarker, JSON.stringify({ pid: 2_147_483_647 }), { mode: 0o600 });
      const originalRelease = (outbox as any).releaseRotationLock.bind(outbox);
      let intercepted = false;
      (outbox as any).releaseRotationLock = async (
        path: string,
        owner: string,
        options?: { afterUnlink?: () => Promise<void> | void },
      ) => {
        if (!intercepted && options?.afterUnlink) {
          intercepted = true;
          return originalRelease(path, owner, {
            afterUnlink: async () => {
              await rmFileInChild(join(root, 'ob_victim.json'));
              await chmod(activityDir, 0o555);
              try {
                await options.afterUnlink!();
              } finally {
                await chmod(activityDir, 0o700);
              }
            },
          });
        }
        return originalRelease(path, owner, options);
      };
      try {
        await outbox.enqueue(entry('ob_first', smallBody));
      } finally {
        delete (outbox as any).releaseRotationLock;
      }
      expect((await readdir(activityDir)).filter((name) => name.endsWith('.json')))
        .toContain('2147483647-dead.json');
      // Recovery: dead marker is cleaned on next successful finalize; cache rescans disk.
      await outbox.enqueue(entry('ob_second', smallBody));
      expect((await readdir(activityDir)).filter((name) => name.endsWith('.json')))
        .not.toContain('2147483647-dead.json');
      expect((await outbox.stats()).items).toBe(2);
    }

    // 4) Missing/unverifiable activity directory (stat/readdir ENOENT/ENOTDIR style) fails closed.
    {
      const { root, deadRoot } = await makeHome('mebular-p1-marker-dir-missing-');
      const outbox = new BoundedOutbox({ root, deadRoot, maxItems: 2, maxBytes: 4 * 1024 * 1024, now: () => now });
      await outbox.enqueue(entry('ob_victim', smallBody));
      const activityDir = join(root, 'locks', '.active-writers');
      const movedDir = join(root, 'locks', '.active-writers-moved');
      const originalRelease = (outbox as any).releaseRotationLock.bind(outbox);
      let intercepted = false;
      (outbox as any).releaseRotationLock = async (
        path: string,
        owner: string,
        options?: { afterUnlink?: () => Promise<void> | void },
      ) => {
        if (!intercepted && options?.afterUnlink) {
          intercepted = true;
          return originalRelease(path, owner, {
            afterUnlink: async () => {
              await rmFileInChild(join(root, 'ob_victim.json'));
              await rename(activityDir, movedDir);
              try {
                await options.afterUnlink!();
              } finally {
                await rename(movedDir, activityDir);
              }
            },
          });
        }
        return originalRelease(path, owner, options);
      };
      try {
        await outbox.enqueue(entry('ob_first', smallBody));
      } finally {
        delete (outbox as any).releaseRotationLock;
      }
      await outbox.enqueue(entry('ob_second', smallBody));
      expect((await outbox.stats()).items).toBe(2);
      expect((await readdir(activityDir)).filter((name) => name.endsWith('.json'))).toEqual([]);
    }
  });

  it('P1-release 失败重试一次并告警不隐藏残留锁（token-finalize cleanup）', async () => {
    if (process.platform === 'win32') return;
    const { root, deadRoot } = await makeHome('mebular-p1-release-retry-');
    const now = 5_000_000;
    const outbox = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: 2,
      maxBytes: 4 * 1024 * 1024,
      now: () => now,
    });
    const input = (id: string) => ({
      id,
      requestId: `req_${id}`,
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 7 },
      createdAt: now,
      expiresAt: now + 86_400_000,
    });
    await outbox.enqueue(input('ob_seed'));
    const tokenPath = join(root, 'locks', '.state-version');
    await chmod(tokenPath, 0o400);
    const originalRelease = (outbox as any).releaseRotationLock.bind(outbox);
    let releaseCalls = 0;
    (outbox as any).releaseRotationLock = async (...args: unknown[]) => {
      releaseCalls += 1;
      if (releaseCalls === 1) {
        throw Object.assign(new Error('transient release failure'), { code: 'EIO' });
      }
      return originalRelease(...args);
    };
    try {
      await expect(outbox.enqueue(input('ob_first'))).rejects.toMatchObject({ code: 'storage_full' });
      expect(releaseCalls).toBe(2);
      await expect(stat(join(root, 'rotation.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await readdir(root)).filter((name) => name.endsWith('.json'))).toEqual(['ob_seed.json']);
    } finally {
      delete (outbox as any).releaseRotationLock;
      await chmod(tokenPath, 0o600);
    }
    await outbox.enqueue(input('ob_first'));
  });

  it('P1-B 外部写入落在 lock 后窗口（active/dead/pending）：acquire 后真实 revalidate 不绕过容量与 lineage/pending 冲突', async () => {
    {
      const { root, deadRoot } = await makeHome('mebular-p1-post-window-cap-');
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 2,
        maxBytes: 4 * 1024 * 1024,
        now: () => 5_000_000,
      });
      await outbox.enqueue({ id: 'ob_a', requestId: 'req_a', endpoint: '/internal-object', body: { n: 1 } });
      await interceptFirstAcquire(outbox, 'after', async () => {
        await writeJsonInChild(join(root, 'ob_b.json'), activeItem('ob_b', 4_999_000));
      }, async () => {
        await expect(outbox.enqueue({
          id: 'ob_c',
          requestId: 'req_c',
          endpoint: '/internal-object',
          body: { n: 1 },
        })).rejects.toMatchObject({ code: 'outbox_full' });
      });
      expect((await readdir(root)).filter((name) => name.endsWith('.json'))).toHaveLength(2);
    }
    {
      const { root, deadRoot } = await makeHome('mebular-p1-post-window-dead-');
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 8,
        maxBytes: 4 * 1024 * 1024,
        now: () => 5_000_000,
      });
      await outbox.enqueue({ id: 'ob_warm', requestId: 'req_warm', endpoint: '/internal-object', body: { n: 1 } });
      await interceptFirstAcquire(outbox, 'after', async () => {
        await writeJsonInChild(join(deadRoot, 'ob_ref_child.json'), activeItem('ob_ref_child', 4_999_000, {
          state: 'dead',
          parentId: 'ob_target',
          lineageRootId: 'ob_target',
          deadAt: 5_000_000,
          error: 'retention_expired',
        }));
      }, async () => {
        await expect(outbox.enqueue({
          id: 'ob_target',
          requestId: 'req_target',
          endpoint: '/internal-object',
          body: { n: 1 },
        })).rejects.toMatchObject({ code: 'outbox_conflict' });
      });
      await expect(outbox.enqueue({
        id: 'ob_target',
        requestId: 'req_target',
        endpoint: '/internal-object',
        body: { n: 1 },
      })).rejects.toMatchObject({ code: 'outbox_conflict' });
    }
    {
      const { root, deadRoot } = await makeHome('mebular-p1-post-window-pending-');
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 8,
        maxBytes: 4 * 1024 * 1024,
        now: () => 5_000_000,
      });
      await outbox.enqueue({ id: 'ob_warm', requestId: 'req_warm', endpoint: '/internal-object', body: { n: 1 } });
      const pendingPath = join(root, 'pending-replacements', 'ob_pending_parent.json');
      await interceptFirstAcquire(outbox, 'after', async () => {
        await writeJsonInChild(pendingPath, pendingParentItem('ob_pending_parent', activeItem('ob_pending_child', 4_999_500)));
      }, async () => {
        await expect(outbox.enqueue({
          id: 'ob_pending_parent',
          requestId: 'req_retry_parent',
          endpoint: '/internal-object',
          body: { n: 2 },
        })).rejects.toMatchObject({ code: 'outbox_conflict' });
        await expect(outbox.enqueue({
          id: 'ob_pending_child',
          requestId: 'req_ob_pending_child',
          endpoint: '/internal-object',
          body: { n: 2 },
        })).rejects.toMatchObject({ code: 'outbox_conflict' });
      });
      await rm(pendingPath, { force: true });
      await outbox.enqueue({
        id: 'ob_pending_child',
        requestId: 'req_ob_pending_child',
        endpoint: '/internal-object',
        body: { n: 2 },
      });
    }
  });

  it('P1-C lock 前窗口 + duplicate/conflict early return 不永久隐藏外部变更（active lineage + pending）', async () => {
    {
      const { root, deadRoot } = await makeHome('mebular-p1-early-lineage-');
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 10,
        maxBytes: 4 * 1024 * 1024,
        now: () => 5_000_000,
      });
      const inputA = {
        id: 'ob_a',
        requestId: 'req_ob_a',
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1 },
      };
      await outbox.enqueue(inputA);
      await interceptFirstAcquire(outbox, 'before', async () => {
        await writeJsonInChild(join(root, 'ob_ref.json'), activeItem('ob_ref', 4_999_000, {
          parentId: 'ob_target',
          lineageRootId: 'ob_target',
        }));
      }, async () => {
        expect(await outbox.enqueue(inputA)).toMatchObject({ duplicate: true, item: { id: 'ob_a' } });
      });
      await expect(outbox.enqueue({
        id: 'ob_target',
        requestId: 'req_target',
        endpoint: '/internal-object',
        body: { n: 1 },
      })).rejects.toMatchObject({ code: 'outbox_conflict' });
      await rm(join(root, 'ob_ref.json'), { force: true });
      expect(await outbox.enqueue({
        id: 'ob_target',
        requestId: 'req_target',
        endpoint: '/internal-object',
        body: { n: 1 },
      })).toMatchObject({ duplicate: false, item: { id: 'ob_target' } });
    }
    {
      const { root, deadRoot } = await makeHome('mebular-p1-early-pending-');
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 10,
        maxBytes: 4 * 1024 * 1024,
        now: () => 5_000_000,
      });
      await outbox.enqueue({ id: 'ob_warm', requestId: 'req_warm', endpoint: '/internal-object', body: { n: 1 } });
      const pendingPath = join(root, 'pending-replacements', 'ob_pending_parent.json');
      await interceptFirstAcquire(outbox, 'before', async () => {
        await writeJsonInChild(pendingPath, pendingParentItem('ob_pending_parent', activeItem('ob_pending_child', 4_999_500)));
      }, async () => {
        await expect(outbox.enqueue({
          id: 'ob_pending_child',
          requestId: 'req_ob_pending_child',
          endpoint: '/internal-object',
          body: { n: 2 },
        })).rejects.toMatchObject({ code: 'outbox_conflict' });
      });
      await expect(outbox.enqueue({
        id: 'ob_pending_child',
        requestId: 'req_ob_pending_child',
        endpoint: '/internal-object',
        body: { n: 2 },
      })).rejects.toMatchObject({ code: 'outbox_conflict' });
      await rm(pendingPath, { force: true });
      await outbox.enqueue({
        id: 'ob_pending_child',
        requestId: 'req_ob_pending_child',
        endpoint: '/internal-object',
        body: { n: 2 },
      });
    }
  });

  it('enqueue 稳态 CPU 开销不随既有 10k 规模线性增长（真实 FS）', async () => {
    const measure = async (existing: number): Promise<{ cpuMsPerOp: number; wallMsPerOp: number }> => {
      const { root, deadRoot } = await makeHome(`mebular-p1-cpu-${existing}-`);
      const now = Date.now();
      let batch: Array<Promise<void>> = [];
      for (let index = 0; index < existing; index += 1) {
        batch.push(writeFile(
          join(root, `ob_seed_${index}.json`),
          JSON.stringify(activeItem(`ob_seed_${index}`, now - 600_000 + index)),
          { mode: 0o600 },
        ));
        if (batch.length >= 200) {
          await Promise.all(batch);
          batch = [];
        }
      }
      if (batch.length > 0) await Promise.all(batch);
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: existing + 128,
        maxBytes: 512 * 1024 * 1024,
        now: () => now,
      });
      // Warmup: first enqueue builds/validates the metadata snapshot; second is steady-state.
      await outbox.enqueue({
        id: 'ob_warm_0',
        requestId: 'req_warm_0',
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1 },
        createdAt: now,
        expiresAt: now + 86_400_000,
      });
      await outbox.enqueue({
        id: 'ob_warm_1',
        requestId: 'req_warm_1',
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1 },
        createdAt: now + 1,
        expiresAt: now + 86_400_000,
      });
      const ops = 5;
      const cpuBefore = process.cpuUsage();
      const started = performance.now();
      for (let index = 0; index < ops; index += 1) {
        await outbox.enqueue({
          id: `ob_measure_${index}`,
          requestId: `req_measure_${index}`,
          endpoint: '/internal-object',
          body: { kind: 'context_checkpoint', expectedRevision: 2, index },
          createdAt: now + 1_000 + index,
          expiresAt: now + 86_400_000 + index,
        });
      }
      const elapsed = performance.now() - started;
      const usage = process.cpuUsage(cpuBefore);
      return {
        cpuMsPerOp: (usage.user + usage.system) / 1000 / ops,
        wallMsPerOp: elapsed / ops,
      };
    };
    const small = await measure(40);
    const large = await measure(2500);
    // Legacy full-scan enqueue did two full active-directory reads per op and scaled ~linearly.
    // Steady-state index path must keep per-op CPU flat (allow generous CI/fs noise).
    expect(large.cpuMsPerOp).toBeLessThanOrEqual(small.cpuMsPerOp * 2.5 + 4);
  }, 120_000);

  it('normalize 重做日志批量写入路径：输出一致、幂等、无临时 JSON 残留', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-norm-large-');
    const now = 2_000_000;
    const size = 520; // multiple journal group-commit batches
    await seedLegacy(root, size, now);
    const outbox = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: size + 64,
      maxBytes: 512 * 1024 * 1024,
      now: () => now,
    });
    const report = await outbox.normalizeLineages({ now: now + 1000 });
    expect(report).toEqual({ normalized: size, blocked: 0, errors: [] });
    const leaf = await readJson(join(root, `ob_leg_${(size / 5) - 1}_4.json`));
    expect(leaf).toMatchObject({
      generation: 2,
      splitDepth: 2,
      lineageRootId: `ob_leg_${(size / 5) - 1}_0`,
    });
    const files = await allOutboxJsonFiles(root);
    expect(files).toHaveLength(size);
    for (const entry of files) {
      expect(entry.item.version).toBe(1);
      expect(entry.item.splitDepth).toEqual(expect.any(Number));
      expect(entry.name).not.toContain('.tmp-');
    }
    await expectNoTempResidue(root);
    // Structural perf guard: 520 items group-commit into a handful of journal
    // records (not per-file records/fsyncs); shared transient lock record is disposed.
    const journalLines = (await readFile(join(root, 'locks', '.normalize-journal.json'), 'utf-8'))
      .trim().split('\n');
    expect(journalLines.length).toBeGreaterThan(0);
    expect(journalLines.length).toBeLessThanOrEqual(30);
    expect(await readdir(join(root, 'locks', 'lineage'))).toEqual([]);
    const second = await outbox.normalizeLineages({ now: now + 2000 });
    expect(second).toEqual({ normalized: 0, blocked: 0, errors: [] });
    await expect(stat(join(root, 'locks', '.normalize-journal.json')))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await expectNoTempResidue(root);
  }, 120_000);

  it('normalize scaled 结构回归：并发快照完整、波次 journal 聚合、紧凑前像指纹且无临时残留', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-norm-scaled-');
    const now = 2_100_000;
    const size = 300; // 300 single-item legacy lineages => 3 bounded waves (>128, >256 jobs)
    const batch: Array<Promise<void>> = [];
    for (let index = 0; index < size; index += 1) {
      const id = `ob_scaled_${index}`;
      const item = activeItem(id, now - 600_000 + index, {
        lineageRootId: id,
        parentId: null,
      });
      delete (item as Record<string, unknown>).splitDepth;
      batch.push(writeFile(join(root, `${id}.json`), JSON.stringify(item), { mode: 0o600 }));
      if (batch.length >= 200) {
        await Promise.all(batch.splice(0));
      }
    }
    if (batch.length > 0) await Promise.all(batch);
    const outbox = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: size + 64,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
    });
    const report = await outbox.normalizeLineages({ now: now + 1000 });
    expect(report).toEqual({ normalized: size, blocked: 0, errors: [] });
    const files = await allOutboxJsonFiles(root);
    expect(files).toHaveLength(size);
    for (const entry of files) {
      expect(entry.item.splitDepth).toEqual(0);
      expect(entry.item.lineageRootId).toEqual(entry.item.id);
      expect(entry.name).not.toContain('.tmp-');
    }
    await expectNoTempResidue(root);
    const journalPath = join(root, 'locks', '.normalize-journal.json');
    const journalText = await readFile(journalPath, 'utf-8');
    const lines = journalText.trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(2);
    // 300 jobs in bounded waves of 128 aggregate into 3 durable records
    // (old per-wave size 32 produced 10 records); each stays below 32MiB.
    expect(lines.length).toBeLessThanOrEqual(4);
    expect(Buffer.byteLength(journalText, 'utf8')).toBeLessThan(size * 800);
    const firstPayload = JSON.parse(lines[0]!.split(' ').slice(3).join(' ')) as {
      locks: string[];
      entries: Array<{ t: string; h: string; c: string }>;
    };
    expect(firstPayload.locks.length).toBeGreaterThan(0);
    expect(firstPayload.entries.length).toBeGreaterThan(0);
    for (const entry of firstPayload.entries) {
      expect(entry.h).toHaveLength(32); // new compact 128-bit pre-image fingerprint
      expect(entry.t.endsWith('.json')).toBe(true);
    }
    expect(await readdir(join(root, 'locks', 'lineage'))).toEqual([]);
  }, 120_000);

  it('P1-1 normalize wave journal 按编码字节预切分：128×300KB 合法 payload 成功且多 record ≤32MiB', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-norm-journal-presplit-');
    const now = 2_150_000;
    const size = 128;
    const payload = 'p'.repeat(300 * 1024);
    const batch: Array<Promise<void>> = [];
    for (let index = 0; index < size; index += 1) {
      const id = `ob_presplit_${index}`;
      const item = activeItem(id, now - 600_000 + index, {
        lineageRootId: id,
        parentId: null,
        body: { kind: 'context_checkpoint', expectedRevision: 1, payload },
      });
      delete item.splitDepth;
      batch.push(writeFile(join(root, `${id}.json`), JSON.stringify(item), { mode: 0o600 }));
      if (batch.length >= 16) await Promise.all(batch.splice(0));
    }
    if (batch.length > 0) await Promise.all(batch);
    const outbox = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: size + 64,
      maxBytes: 512 * 1024 * 1024,
      now: () => now,
    });
    const report = await outbox.normalizeLineages({ now: now + 1000 });
    expect(report).toEqual({ normalized: size, blocked: 0, errors: [] });
    const journalPath = join(root, 'locks', '.normalize-journal.json');
    const journalText = await readFile(journalPath, 'utf-8');
    const lines = journalText.trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(2);
    let totalEntries = 0;
    const allRecordLocks = new Set<string>();
    for (const line of lines) {
      expect(line.startsWith('NORM1 ')).toBe(true);
      const firstSpace = line.indexOf(' ');
      const secondSpace = line.indexOf(' ', firstSpace + 1);
      const thirdSpace = line.indexOf(' ', secondSpace + 1);
      const length = Number(line.slice(firstSpace + 1, secondSpace));
      const hash = line.slice(secondSpace + 1, thirdSpace);
      const payloadText = line.slice(thirdSpace + 1);
      expect(length).toBeLessThanOrEqual(32 * 1024 * 1024);
      expect(Buffer.byteLength(payloadText, 'utf8')).toBe(length);
      expect(createHash('sha256').update(Buffer.from(payloadText, 'utf8')).digest('hex')).toBe(hash);
      const record = JSON.parse(payloadText) as {
        locks: string[];
        entries: Array<{ t: string; h: string; c: string }>;
      };
      expect(record.locks.length).toBeGreaterThan(0);
      expect(record.locks).toEqual([...new Set(record.locks)].sort());
      for (const root of record.locks) allRecordLocks.add(root);
      expect(record.entries.length).toBeGreaterThan(0);
      totalEntries += record.entries.length;
      for (const entry of record.entries) {
        expect(entry.t.endsWith('.json')).toBe(true);
        expect(entry.h).toHaveLength(32);
      }
    }
    expect(totalEntries).toBe(size);
    expect([...allRecordLocks].sort())
      .toEqual(Array.from({ length: size }, (_, index) => `ob_presplit_${index}`).sort());
    for (const index of [0, size - 1]) {
      const item = await readJson(join(root, `ob_presplit_${index}.json`));
      expect(item).toMatchObject({ splitDepth: 0, lineageRootId: `ob_presplit_${index}` });
      expect(item.body.payload.length).toBe(payload.length);
    }
    expect((await readdir(root)).filter((name) => name.endsWith('.json'))).toHaveLength(size);
    await expectNoTempResidue(root);
    expect(await outbox.normalizeLineages({ now: now + 2000 }))
      .toEqual({ normalized: 0, blocked: 0, errors: [] });
    await expect(stat(journalPath)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 180_000);

  it('P1-2 Node 大 item 启动回归：4096 items 含 12MiB payload 归一化成功、无 fatal/wedge、进程自然退出', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-norm-bigitem-');
    const now = 2_160_000;
    const size = 4096;
    const bigIndex = 2048;
    const bigPayload = 'z'.repeat(12 * 1024 * 1024);
    const batch: Array<Promise<void>> = [];
    for (let index = 0; index < size; index += 1) {
      const id = `ob_bigitem_${index}`;
      const item = activeItem(id, now - 600_000 + index, {
        lineageRootId: id,
        parentId: null,
        body: index === bigIndex
          ? { kind: 'context_checkpoint', expectedRevision: 1, payload: bigPayload }
          : { kind: 'context_checkpoint', expectedRevision: 1, seed: index },
      });
      delete item.splitDepth;
      batch.push(writeFile(join(root, `${id}.json`), JSON.stringify(item), { mode: 0o600 }));
      if (batch.length >= 128) await Promise.all(batch.splice(0));
    }
    if (batch.length > 0) await Promise.all(batch);
    const childScript = `
      const { BoundedOutbox } = await import(${JSON.stringify(DIST_LOCAL_LAYER_URL)});
      const outbox = new BoundedOutbox({
        root: ${JSON.stringify(root)},
        deadRoot: ${JSON.stringify(deadRoot)},
        maxItems: ${size + 64},
        maxBytes: ${512 * 1024 * 1024},
        now: () => ${now},
      });
      const started = Date.now();
      try {
        const report = await outbox.normalizeLineages({ now: ${now + 1000} });
        console.log(JSON.stringify({ ok: true, report, elapsedMs: Date.now() - started }));
      } catch (error) {
        console.log(JSON.stringify({
          ok: false,
          message: error && error.message ? String(error.message) : String(error),
          code: error && error.code ? String(error.code) : null,
        }));
      }
    `;
    const { stdout, stderr } = await runNodeScriptDetailed(childScript, 90_000);
    expect(stderr).not.toMatch(/out of memory|fatal error|gc during deserialization/i);
    const parsed = JSON.parse(stdout) as {
      ok: boolean;
      report?: unknown;
      elapsedMs?: number;
      message?: string;
      code?: string | null;
    };
    expect(parsed).toMatchObject({
      ok: true,
      report: { normalized: size, blocked: 0, errors: [] },
    });
    const big = await readJson(join(root, `ob_bigitem_${bigIndex}.json`));
    expect(big.splitDepth).toBe(0);
    expect(big.body.payload.length).toBe(bigPayload.length);
    expect((await readdir(root)).filter((name) => name.endsWith('.json'))).toHaveLength(size);
    await expectNoTempResidue(root);
  }, 180_000);

  it('P1-2 worker 池不可用时回退主线程 callback writer：完整落盘且无临时残留', async () => {
    const { home } = await makeHome('mebular-p1-norm-fallback-');
    const files = Array.from({ length: 24 }, (_, index) => ({
      path: join(home, `ob_fallback_${index}.json`),
      text: JSON.stringify({ id: `ob_fallback_${index}`, pad: 'f'.repeat(512) }),
    }));
    const original = NormalizeMaterializePool.prototype.writeBatch;
    (NormalizeMaterializePool.prototype as unknown as {
      writeBatch: typeof NormalizeMaterializePool.prototype.writeBatch;
    }).writeBatch = () => Promise.reject(Object.assign(
      new Error('injected worker pool unavailable'),
      { workerPoolUnavailable: true },
    ));
    try {
      await writeNormalizedFilesNoFsync(files, false);
    } finally {
      NormalizeMaterializePool.prototype.writeBatch = original;
    }
    for (const file of files) {
      expect(await readJson(file.path)).toMatchObject({ pad: 'f'.repeat(512) });
    }
    expect((await readdir(home)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('P2 worker 失败后幸存 idle worker 及时释放：清理临时文件且子进程自然退出', async () => {
    const childScript = `
      import { mkdtemp, readdir, rm } from 'node:fs/promises';
      import { tmpdir } from 'node:os';
      import { join } from 'node:path';
      const { NormalizeMaterializePool } = await import(${JSON.stringify(DIST_NORMALIZE_JOURNAL_URL)});
      const dir = await mkdtemp(join(tmpdir(), 'mebular-p2-pool-'));
      const pool = new NormalizeMaterializePool(2);
      const slowFiles = Array.from({ length: 3000 }, (_, index) => ({
        path: join(dir, 'slow_' + index + '.json'),
        text: JSON.stringify({ index }),
      }));
      const fastFile = { path: join(dir, 'fast.json'), text: JSON.stringify({ fast: true }) };
      const slowPromise = pool.writeBatch(slowFiles, false).then(
        () => ({ ok: true }),
        (error) => ({ ok: false, code: error && error.code ? String(error.code) : null }),
      );
      const fastPromise = pool.writeBatch([fastFile], false).then(
        () => ({ ok: true }),
        (error) => ({ ok: false, code: error && error.code ? String(error.code) : null }),
      );
      const fastResult = await fastPromise;
      const assigned = [...pool.currentTask.keys()][0];
      if (!assigned) throw new Error('slow task was not assigned to a worker');
      const terminating = assigned.terminate();
      const slowResult = await slowPromise;
      await terminating.catch(() => undefined);
      const leftovers = (await readdir(dir)).filter((name) => name.includes('.tmp-'));
      console.log(JSON.stringify({ fastResult, slowResult, leftovers }));
      await rm(dir, { recursive: true, force: true });
    `;
    const { stdout } = await runNodeScriptDetailed(childScript, 30_000);
    const parsed = JSON.parse(stdout) as {
      fastResult: { ok: boolean; code?: string | null };
      slowResult: { ok: boolean; code?: string | null };
      leftovers: string[];
    };
    expect(parsed.fastResult.ok).toBe(true);
    expect(parsed.slowResult).toMatchObject({ ok: false, code: 'normalize_worker_unavailable' });
    expect(parsed.leftovers).toEqual([]);
  }, 45_000);

  it('normalize journal 兼容旧 SHA-256 前像指纹：匹配恢复目标、不匹配的有效目标保留', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-norm-legacy-hash-');
    const now = 2_200_000;
    const old = activeItem('ob_legacy_hash', now - 1_000);
    delete old.splitDepth;
    const desired = { ...old, splitDepth: 0 };
    const oldText = JSON.stringify(old);
    const desiredText = JSON.stringify(desired);
    await writeFile(join(root, 'ob_legacy_hash.json'), oldText, { mode: 0o600 });
    const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
    const payload = JSON.stringify({
      locks: ['ob_legacy_hash'],
      entries: [{
        t: 'ob_legacy_hash.json',
        h: sha256(oldText),
        c: desiredText,
      }],
    });
    await mkdir(join(root, 'locks'), { recursive: true, mode: 0o700 });
    const journalPath = join(root, 'locks', '.normalize-journal.json');
    await writeFile(
      journalPath,
      `NORM1 ${Buffer.byteLength(payload, 'utf8')} ${sha256(payload)} ${payload}\n`,
      { mode: 0o600 },
    );
    const outbox = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: 16,
      maxBytes: 4 * 1024 * 1024,
      now: () => now,
    });
    const report = await outbox.normalizeLineages({ now: now + 1000 });
    expect(report).toEqual({ normalized: 1, blocked: 0, errors: [] });
    expect(await readJson(join(root, 'ob_legacy_hash.json'))).toEqual(desired);
    await expect(stat(journalPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expectNoTempResidue(root);

    // External valid modification (fingerprint mismatch) is preserved by replay.
    const { root: editedRoot, deadRoot: editedDeadRoot } = await makeHome('mebular-p1-norm-legacy-hash-edited-');
    const external = { ...old, splitDepth: 0, meta: { externalMarker: 'keep' } };
    const externalText = JSON.stringify(external);
    await writeFile(join(editedRoot, 'ob_legacy_hash.json'), externalText, { mode: 0o600 });
    const payload2 = JSON.stringify({
      locks: ['ob_legacy_hash'],
      entries: [{
        t: 'ob_legacy_hash.json',
        h: sha256(oldText),
        c: desiredText,
      }],
    });
    await mkdir(join(editedRoot, 'locks'), { recursive: true, mode: 0o700 });
    await writeFile(
      join(editedRoot, 'locks', '.normalize-journal.json'),
      `NORM1 ${Buffer.byteLength(payload2, 'utf8')} ${sha256(payload2)} ${payload2}\n`,
      { mode: 0o600 },
    );
    const editedOutbox = new BoundedOutbox({
      root: editedRoot,
      deadRoot: editedDeadRoot,
      maxItems: 16,
      maxBytes: 4 * 1024 * 1024,
      now: () => now + 1000,
    });
    const editedReport = await editedOutbox.normalizeLineages({ now: now + 2000 });
    expect(editedReport.normalized).toBe(0);
    expect(await readJson(join(editedRoot, 'ob_legacy_hash.json'))).toEqual(external);
  }, 120_000);

  if (process.env.MEBULAR_OUTBOX_100K_DIAGNOSTIC === '1') {
    it('normalize 100k scaled diagnostic：完整归一化、journal 聚合/上限、RSS 预算与无临时残留', async () => {
      const { home, root, deadRoot } = await makeHome('mebular-p1-norm-100k-diag-');
      const now = 2_300_000;
      const size = 100_000;
      const rssStart = process.memoryUsage.rss();
      let rssPeak = rssStart;
      const rssTimer = setInterval(() => {
        const current = process.memoryUsage.rss();
        if (current > rssPeak) rssPeak = current;
      }, 50);
      rssTimer.unref?.();
      try {
        await seedLegacy(root, size, now);
        const outbox = new BoundedOutbox({
          root,
          deadRoot,
          maxItems: size + 64,
          maxBytes: 512 * 1024 * 1024,
          now: () => now,
        });
        const previousDiagnostic = process.env.MEBULAR_OUTBOX_NORMALIZE_DIAGNOSTIC;
        process.env.MEBULAR_OUTBOX_NORMALIZE_DIAGNOSTIC = '1';
        const started = performance.now();
        let report;
        try {
          report = await outbox.normalizeLineages({ now: now + 1000 });
        } finally {
          if (previousDiagnostic === undefined) delete process.env.MEBULAR_OUTBOX_NORMALIZE_DIAGNOSTIC;
          else process.env.MEBULAR_OUTBOX_NORMALIZE_DIAGNOSTIC = previousDiagnostic;
        }
        const elapsedMs = performance.now() - started;
        expect(report).toEqual({ normalized: size, blocked: 0, errors: [] });
        const journalPath = join(root, 'locks', '.normalize-journal.json');
        const journalText = await readFile(journalPath, 'utf-8');
        const lines = journalText.trim().split('\n');
        expect(lines.length).toBeGreaterThan(0);
        expect(lines.length).toBeLessThanOrEqual(160); // 20k lineages / 128 bounded waves = 157 records
        const journalBytes = Buffer.byteLength(journalText, 'utf8');
        expect(journalBytes).toBeLessThan(80 * 1024 * 1024);
        for (const line of lines) expect(line.startsWith('NORM1 ')).toBe(true);
        const active = (await readdir(root)).filter((name) => name.endsWith('.json'));
        const dead = (await readdir(deadRoot)).filter((name) => name.endsWith('.json'));
        const replaced = (await readdir(join(root, 'replaced'))).filter((name) => name.endsWith('.json'));
        expect(active.length + dead.length + replaced.length).toBe(size);
        expect((await readdir(root)).filter((name) => name.includes('.tmp-'))).toEqual([]);
        const leaf = await readJson(join(root, `ob_leg_${(size / 5) - 1}_4.json`));
        expect(leaf).toMatchObject({
          generation: 2,
          splitDepth: 2,
          lineageRootId: `ob_leg_${(size / 5) - 1}_0`,
        });
        const rssPeakDelta = Math.max(0, rssPeak - rssStart);
        // Diagnostic output for manual runs (hidden in default suite since gated).
        process.stderr.write(
          `[normalize.100k.diagnostic] elapsedMs=${elapsedMs.toFixed(1)} journalRecords=${lines.length} ` +
          `journalBytes=${journalBytes} rssPeakDeltaBytes=${rssPeakDelta}\n`,
        );
        expect(rssPeakDelta).toBeLessThanOrEqual(300 * 1024 * 1024);
        await rm(home, { recursive: true, force: true });
      } finally {
        clearInterval(rssTimer);
      }
    }, 600_000);
  }

  it('durable writer worker 路径真实写盘保留 0600 权限与完整 JSON', async () => {
    const { home } = await makeHome('mebular-p1-writer-');
    const target = join(home, 'ob_writer.json');
    const writer = createDurableJsonWriter(600);
    expect(writer.usesWorkerPool).toBe(true);
    try {
      await writer.write(target, { id: 'ob_writer', value: 'x'.repeat(1024) });
    } finally {
      await writer.close();
    }
    expect(await readJson(target)).toEqual({ id: 'ob_writer', value: 'x'.repeat(1024) });
    if (process.platform !== 'win32') {
      expect((await stat(target)).mode & 0o777).toBe(0o600);
    }
    expect((await readdir(home)).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('durable writer 小批量异步路径：并发上限内批量写盘全部完整且无 temp 残留', async () => {
    const { home } = await makeHome('mebular-p1-writer-small-');
    const writer = createDurableJsonWriter(10);
    expect(writer.usesWorkerPool).toBe(false);
    try {
      await Promise.all(Array.from({ length: 24 }, (_, index) => writer.write(
        join(home, `ob_small_${index}.json`),
        { id: `ob_small_${index}`, index, payload: 'y'.repeat(256) },
      )));
    } finally {
      await writer.close();
    }
    const entries = (await readdir(home)).filter((name) => name !== 'outbox');
    expect(entries).toHaveLength(24);
    expect(entries.filter((name) => name.includes('.tmp-'))).toEqual([]);
    for (let index = 0; index < 24; index += 1) {
      expect(await readJson(join(home, `ob_small_${index}.json`))).toEqual({
        id: `ob_small_${index}`,
        index,
        payload: 'y'.repeat(256),
      });
    }
  });

  it('durable writer worker/async 写入失败：bubble error 且清理 temp、不破坏目标', async () => {
    for (const pendingWrites of [10, 600]) {
      const { home } = await makeHome(`mebular-p1-writer-fail-${pendingWrites}-`);
      const target = join(home, 'ob_is_dir.json');
      await mkdir(target, { recursive: true, mode: 0o700 });
      await writeFile(join(target, 'keep'), '1', { mode: 0o600 });
      const writer = createDurableJsonWriter(pendingWrites);
      expect(writer.usesWorkerPool).toBe(pendingWrites > 512);
      try {
        await expect(writer.write(target, { id: 'ob_is_dir' })).rejects.toBeInstanceOf(Error);
      } finally {
        await writer.close();
      }
      expect((await readdir(home)).filter((name) => name !== 'outbox')).toEqual(['ob_is_dir.json']);
      expect(await readFile(join(target, 'keep'), 'utf-8')).toBe('1');
    }
  });

  it('normalize 故障注入：部分文件已提交仍保持旧/新完整 JSON，重跑幂等收尾', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-norm-fault-');
    const now = 3_000_000;
    const size = 10;
    await seedLegacy(root, size, now);
    let injected = false;
    const outbox = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: size + 64,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
      normalizeFault: (phase, path) => {
        if (phase === 'before-write' && !injected && path.endsWith('ob_leg_0_4.json')) {
          injected = true;
          throw new Error('injected normalize write fault');
        }
      },
    });
    await expect(outbox.normalizeLineages({ now: now + 1000 }))
      .rejects.toThrow('injected normalize write fault');
    const partial = await allOutboxJsonFiles(root);
    expect(partial).toHaveLength(size);
    expect(partial.find((entry) => entry.item.id === 'ob_leg_0_4')?.item.splitDepth).toBeUndefined();
    expect(partial.some((entry) => entry.item.splitDepth !== undefined)).toBe(true);
    for (const entry of partial) expect(entry.item.id).toEqual(expect.any(String));
    await expectNoTempResidue(root);

    const restarted = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: size + 64,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
    });
    const recovered = await restarted.normalizeLineages({ now: now + 2000 });
    expect(recovered).toMatchObject({ blocked: 0, errors: [] });
    expect(recovered.normalized).toBeGreaterThanOrEqual(1);
    const final = await allOutboxJsonFiles(root);
    expect(final).toHaveLength(size);
    for (const entry of final) {
      expect(entry.item.splitDepth).toEqual(expect.any(Number));
      expect(entry.name).not.toContain('.tmp-');
    }
    await expectNoTempResidue(root);
    expect(await restarted.normalizeLineages({ now: now + 3000 }))
      .toEqual({ normalized: 0, blocked: 0, errors: [] });
  });

  it('normalize 真实 SIGKILL @after-renamed（多批 journal 路径）：已提交/未提交混合完整，重启清理临时文件并幂等收口', async () => {
    const { home, root, deadRoot } = await makeHome('mebular-p1-norm-sigkill-');
    const now = 4_000_000;
    const size = 520; // exercises multi-batch journal path
    await seedLegacy(root, size, now);
    const pauseFile = join(home, 'normalize-paused.json');
    const child = spawn(process.execPath, [ENTRY], {
      cwd: ROOT,
      env: {
        ...process.env,
        MEBULAR_TEST_OUTBOX_MODULE_URL: DIST_LOCAL_LAYER_URL,
        MEBULAR_TEST_OUTBOX_HOME: home,
        MEBULAR_TEST_OUTBOX_OP: 'normalize',
        MEBULAR_TEST_OUTBOX_ARGS: JSON.stringify({ now: now + 1000 }),
        MEBULAR_TEST_OUTBOX_PAUSE_PHASE: 'after-renamed',
        MEBULAR_TEST_OUTBOX_PAUSE_FILE: pauseFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    await waitForPath(pauseFile);
    expect(await readJson(pauseFile)).toMatchObject({ op: 'normalize', phase: 'after-renamed', pid: child.pid });
    await sigkillAndWait(child);

    const afterKill = await allOutboxJsonFiles(root);
    expect(afterKill).toHaveLength(size);
    for (const entry of afterKill) expect(entry.item.id).toEqual(expect.any(String));
    // Paused lineage writes sequentially: one item committed then paused; at least one new and old remain.
    expect(afterKill.some((entry) => entry.item.splitDepth !== undefined)).toBe(true);
    expect(afterKill.some((entry) => entry.item.splitDepth === undefined)).toBe(true);

    const restarted = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: size + 64,
      maxBytes: 512 * 1024 * 1024,
      now: () => now,
    });
    await restarted.init();
    await restarted.recoverRotations({ now: now + 2000 });
    const afterRecover = await allOutboxJsonFiles(root);
    expect(afterRecover).toHaveLength(size);
    for (const entry of afterRecover) {
      expect(entry.item.splitDepth).toEqual(expect.any(Number));
    }
    await expectNoTempResidue(root);
    expect(await restarted.normalizeLineages({ now: now + 3000 }))
      .toEqual({ normalized: 0, blocked: 0, errors: [] });
    await expect(stat(join(root, 'rotation.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 180_000);

  it('transient lineage lock 快路径：no-clobber、owner 释放、冲突/stale/guard 回退完整协议且无临时残留', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-transient-lock-');
    const now = 5_000_000;
    const outbox = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: 10,
      maxBytes: 4 * 1024 * 1024,
      now: () => now,
    });
    await outbox.init();
    const lockPath = (outbox as any).lineageLockPath('ob_fast_lock') as string;
    const acquired = await (outbox as any).acquireRotationLock(
      lockPath,
      'lineage',
      'fast-owner-1',
      now,
      'ob_fast_lock',
      { durable: false },
    );
    expect(acquired).toMatchObject({
      version: 1,
      owner: 'fast-owner-1',
      kind: 'lineage',
      lineageRootId: 'ob_fast_lock',
    });
    expect(await readJson(lockPath)).toMatchObject({ owner: 'fast-owner-1', kind: 'lineage' });
    expect((await readdir(dirname(lockPath))).filter((name) => name.includes('.tmp-'))).toEqual([]);

    // Wrong owner release must not remove the live holder record.
    await (outbox as any).releaseRotationLock(lockPath, 'other-owner');
    expect((await readJson(lockPath)).owner).toBe('fast-owner-1');

    // Live conflict falls back to the full protocol and fails closed without clobbering.
    await expect((outbox as any).acquireRotationLock(
      lockPath,
      'lineage',
      'fast-owner-2',
      now,
      'ob_fast_lock',
      { durable: false },
    )).rejects.toMatchObject({ code: 'rotation_lock_held' });
    expect((await readJson(lockPath)).owner).toBe('fast-owner-1');
    expect((await readdir(dirname(lockPath))).filter((name) => name.includes('.tmp-'))).toEqual([]);
    await (outbox as any).releaseRotationLock(lockPath, 'fast-owner-1');
    await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });

    // Stale existing lock falls back to reclaim and publishes the new complete record.
    await writeFile(lockPath, JSON.stringify({
      version: 1,
      owner: 'stale-owner',
      pid: 2_147_483_647,
      processStartTime: 1,
      acquiredAt: now - 1_000,
      leaseUntil: now - 500,
      heartbeatAt: now - 1_000,
      kind: 'lineage',
      lineageRootId: 'ob_fast_lock',
    }), { mode: 0o600 });
    const reclaimed = await (outbox as any).acquireRotationLock(
      lockPath,
      'lineage',
      'fast-owner-3',
      now,
      'ob_fast_lock',
      { durable: false },
    );
    expect(reclaimed.owner).toBe('fast-owner-3');
    expect((await readJson(lockPath)).owner).toBe('fast-owner-3');
    await (outbox as any).releaseRotationLock(lockPath, 'fast-owner-3');
    await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });

    // Live reclaim guard forces fallback and blocks publication.
    const guardPath = (outbox as any).reclaimGuardPath() as string;
    await writeFile(guardPath, JSON.stringify({
      version: 1,
      owner: 'live-guard',
      pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
      acquiredAt: now,
      leaseUntil: now + 5_000,
      heartbeatAt: now,
    }), { mode: 0o600 });
    try {
      await expect((outbox as any).acquireRotationLock(
        lockPath,
        'lineage',
        'fast-owner-4',
        now,
        'ob_fast_lock',
        { durable: false },
      )).rejects.toMatchObject({ code: 'rotation_lock_held' });
      await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(guardPath, { force: true });
    }
    const afterGuard = await (outbox as any).acquireRotationLock(
      lockPath,
      'lineage',
      'fast-owner-5',
      now,
      'ob_fast_lock',
      { durable: false },
    );
    expect(afterGuard.owner).toBe('fast-owner-5');
    await (outbox as any).releaseRotationLock(lockPath, 'fast-owner-5');
    expect((await readdir(dirname(lockPath))).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('shared transient lineage lock batch：多条 lineage 锁共用完整 record、冲突回退、释放清理隐藏 record', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-shared-lock-');
    const now = 5_500_000;
    const outbox = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: 10,
      maxBytes: 4 * 1024 * 1024,
      now: () => now,
    });
    await outbox.init();
    const owner = 'shared-batch-owner';
    const batch = createTransientLineageLockBatch(outbox as any, owner, now);
    const pathA = (outbox as any).lineageLockPath('ob_shared_a') as string;
    const pathB = (outbox as any).lineageLockPath('ob_shared_b') as string;
    try {
      await (outbox as any).acquireRotationLock(
        pathA,
        'lineage',
        owner,
        now,
        'ob_shared_a',
        { durable: false, sharedRecord: batch },
      );
      await (outbox as any).acquireRotationLock(
        pathB,
        'lineage',
        owner,
        now,
        'ob_shared_b',
        { durable: false, sharedRecord: batch },
      );
      expect(await readJson(pathA)).toMatchObject({ owner, kind: 'lineage' });
      expect(await readJson(pathB)).toMatchObject({ owner, kind: 'lineage' });
      expect((await stat(pathA)).ino).toBe((await stat(pathB)).ino);
      expect((await readdir(dirname(pathA))).filter((name) => name.includes('.tmp-'))).toEqual([]);

      // Live conflict on shared-record path falls back to full protocol without clobbering.
      await expect((outbox as any).acquireRotationLock(
        pathA,
        'lineage',
        'shared-other-owner',
        now,
        'ob_shared_a',
        { durable: false, sharedRecord: batch },
      )).rejects.toMatchObject({ code: 'rotation_lock_held' });
      expect(await readJson(pathA)).toMatchObject({ owner, kind: 'lineage' });

      // Live reclaim guard forces fallback and blocks publication.
      const guardPath = (outbox as any).reclaimGuardPath() as string;
      await writeFile(guardPath, JSON.stringify({
        version: 1,
        owner: 'shared-live-guard',
        pid: process.pid,
        processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
        acquiredAt: now,
        leaseUntil: now + 5_000,
        heartbeatAt: now,
      }), { mode: 0o600 });
      try {
        await expect((outbox as any).acquireRotationLock(
          (outbox as any).lineageLockPath('ob_shared_c'),
          'lineage',
          owner,
          now,
          'ob_shared_c',
          { durable: false, sharedRecord: batch },
        )).rejects.toMatchObject({ code: 'rotation_lock_held' });
        await expect(stat((outbox as any).lineageLockPath('ob_shared_c')))
          .rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await rm(guardPath, { force: true });
      }

      await (outbox as any).releaseRotationLock(pathA, owner);
      await (outbox as any).releaseRotationLock(pathB, owner);
      await expect(stat(pathA)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(pathB)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      disposeTransientLineageLockBatch(batch);
    }
    await expect(stat(batch.recordPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(join(root, 'locks', 'lineage'))).toEqual([]);
  });

  it('normalize snapshot token 快路径：并发 replay lease 更新会触发 re-read 并保留 leaseOwner/splitDepth', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-norm-token-fence-');
    const now = 5_800_000;
    const size = 10;
    await seedLegacy(root, size, now);
    let markEntered!: () => void;
    let releaseLease!: () => void;
    const entered = new Promise<void>((resolvePromise) => { markEntered = resolvePromise; });
    const gate = new Promise<void>((resolvePromise) => { releaseLease = resolvePromise; });
    let paused = false;
    const holder = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: size + 64,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
      replayLeaseFault: async (phase) => {
        if (phase === 'after-lineage-lock' && !paused) {
          paused = true;
          markEntered();
          await gate;
        }
      },
    });
    const leasePromise = holder.acquireReplayLease('ob_leg_0_4', { now, leaseMs: 60_000 });
    await entered;
    const normalizer = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: size + 64,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
    });
    let settled = false;
    const normalizePromise = normalizer.normalizeLineages({ now: now + 1000 }).then((report) => {
      settled = true;
      return report;
    });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 60));
    expect(settled).toBe(false);
    releaseLease();
    const lease = await leasePromise;
    expect(lease.state).toBe('acquired');
    const leaseOwner = lease.state === 'acquired' ? lease.item.replayLeaseOwner : undefined;
    const report = await normalizePromise;
    expect(report).toMatchObject({ normalized: size, blocked: 0, errors: [] });
    const leaf = await readJson(join(root, 'ob_leg_0_4.json'));
    expect(leaf).toMatchObject({
      splitDepth: expect.any(Number),
      lineageRootId: 'ob_leg_0_0',
      replayLeaseOwner: leaseOwner,
    });
  }, 120_000);

  it('normalize snapshot 定义指纹：token 变更后定义变化成员不写回，其他成员正常归一化', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-norm-def-fence-');
    const now = 5_900_000;
    const size = 10;
    await seedLegacy(root, size, now);
    let markLocked!: () => void;
    let releaseLock!: () => void;
    const locked = new Promise<void>((resolvePromise) => { markLocked = resolvePromise; });
    const gate = new Promise<void>((resolvePromise) => { releaseLock = resolvePromise; });
    const holder = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: size + 64,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
    });
    const holding = (holder as any).withLineageLock('ob_leg_0_0', 'def-fence-holder', now, async () => {
      markLocked();
      await gate;
    });
    await locked;
    const normalizer = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: size + 64,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
    });
    const original = (normalizer as any).withLineageLocks.bind(normalizer) as (...args: unknown[]) => Promise<unknown>;
    let markSnapshotReady!: () => void;
    let releaseEdits!: () => void;
    const snapshotReady = new Promise<void>((resolvePromise) => { markSnapshotReady = resolvePromise; });
    const editGate = new Promise<void>((resolvePromise) => { releaseEdits = resolvePromise; });
    let intercepted = false;
    let editsDone = false;
    const finishEdits = (): void => { editsDone = true; releaseEdits(); };
    (normalizer as any).withLineageLocks = async (...args: unknown[]) => {
      if (!intercepted) {
        intercepted = true;
        markSnapshotReady();
      }
      if (!editsDone) await editGate;
      return original(...args);
    };
    try {
      const normalizePromise = normalizer.normalizeLineages({ now: now + 1000 });
      await snapshotReady;
      const leafPath = join(root, 'ob_leg_0_4.json');
      const leaf = await readJson(leafPath);
      leaf.body = { ...leaf.body, expectedRevision: 999 };
      await writeFile(leafPath, JSON.stringify(leaf), { mode: 0o600 });
      // 同一 lineage 的另一成员只重排 body key 顺序（定义语义未变），应正常归一化。
      const reorderedPath = join(root, 'ob_leg_1_4.json');
      const reordered = await readJson(reorderedPath);
      const bodyKeys = Object.keys(reordered.body).reverse();
      const reorderedBody: Record<string, unknown> = {};
      for (const key of bodyKeys) reorderedBody[key] = reordered.body[key];
      reordered.body = reorderedBody;
      await writeFile(reorderedPath, JSON.stringify(reordered), { mode: 0o600 });
      releaseLock();
      await holding;
      finishEdits();
      const report = await normalizePromise;
      expect(report).toEqual({ normalized: size - 1, blocked: 0, errors: [] });
      const kept = await readJson(leafPath);
      expect(kept.body).toMatchObject({ expectedRevision: 999 });
      expect(kept.splitDepth).toBeUndefined();
      const other = await readJson(reorderedPath);
      expect(other.splitDepth).toEqual(expect.any(Number));
      expect(Object.keys(other.body)).toEqual(bodyKeys);
      expect(other.body).toEqual(reorderedBody);
    } finally {
      finishEdits();
      releaseLock();
      await holding.catch(() => undefined);
      delete (normalizer as any).withLineageLocks;
    }
  }, 120_000);

  it('normalize 重做日志：撕裂目标按日志恢复、外部有效修改保留、损坏日志 fail-closed', async () => {
    {
      const { root, deadRoot } = await makeHome('mebular-p1-norm-journal-');
      const now = 6_000_000;
      const size = 10;
      await seedLegacy(root, size, now);
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: size + 64,
        maxBytes: 64 * 1024 * 1024,
        now: () => now,
      });
      const first = await outbox.normalizeLineages({ now: now + 1000 });
      expect(first).toEqual({ normalized: size, blocked: 0, errors: [] });
      const journalPath = join(root, 'locks', '.normalize-journal.json');
      expect((await stat(journalPath)).isFile()).toBe(true);

      const tornPath = join(root, 'ob_leg_0_4.json');
      const tornContent = await readFile(tornPath, 'utf-8');
      await writeFile(tornPath, tornContent.slice(0, Math.max(1, Math.floor(tornContent.length / 2))), { mode: 0o600 });
      const editedPath = join(root, 'ob_leg_1_4.json');
      const edited = await readJson(editedPath);
      const externallyEdited = {
        ...edited,
        meta: { ...edited.meta, externalMarker: 'keep-external' },
      };
      await writeFile(editedPath, JSON.stringify(externallyEdited), { mode: 0o600 });

      const replayReport = await outbox.normalizeLineages({ now: now + 2000 });
      expect(replayReport).toMatchObject({ blocked: 0, errors: [] });
      expect(replayReport.normalized).toBe(1);
      expect(await readFile(tornPath, 'utf-8')).toBe(tornContent);
      expect((await readJson(editedPath)).meta.externalMarker).toBe('keep-external');
      await expect(stat(journalPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await outbox.normalizeLineages({ now: now + 3000 }))
        .toEqual({ normalized: 0, blocked: 0, errors: [] });
    }
    {
      const { root, deadRoot } = await makeHome('mebular-p1-norm-journal-corrupt-');
      const now = 6_000_000;
      const size = 5;
      await seedLegacy(root, size, now);
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: size + 64,
        maxBytes: 64 * 1024 * 1024,
        now: () => now,
      });
      await outbox.normalizeLineages({ now: now + 1000 });
      const journalPath = join(root, 'locks', '.normalize-journal.json');
      const leafPath = join(root, 'ob_leg_0_4.json');
      const before = await readFile(leafPath, 'utf-8');
      await writeFile(journalPath, 'NORM1 999 deadbeef []\n', { mode: 0o600 });
      await expect(outbox.normalizeLineages({ now: now + 2000 }))
        .rejects.toMatchObject({ code: 'storage_full' });
      expect((await stat(journalPath)).isFile()).toBe(true);
      expect(await readFile(leafPath, 'utf-8')).toBe(before);
      await writeFile(journalPath, `NORM1 ${32 * 1024 * 1024 + 1} deadbeef []\n`, { mode: 0o600 });
      await expect(outbox.normalizeLineages({ now: now + 2500 }))
        .rejects.toMatchObject({ code: 'storage_full' });
      expect((await stat(journalPath)).isFile()).toBe(true);
    }
  });

  it('normalize 重做日志：成功 normalize 后 restart recovery 校验匹配目标 fsync、撕裂尾忽略、清理日志；删除目标不复活', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-norm-journal-restart-');
    const now = 6_500_000;
    const size = 10;
    await seedLegacy(root, size, now);
    const outbox = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: size + 64,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
    });
    const first = await outbox.normalizeLineages({ now: now + 1000 });
    expect(first).toEqual({ normalized: size, blocked: 0, errors: [] });
    const journalPath = join(root, 'locks', '.normalize-journal.json');
    expect((await stat(journalPath)).isFile()).toBe(true);
    if (process.platform !== 'win32') {
      expect((await stat(journalPath)).mode & 0o777).toBe(0o600);
    }

    // Simulate later in-protocol deletion (target moved/removed after journal commit).
    await outbox.init();
    expect(await outbox.remove('ob_leg_0_4')).toBe(true);
    await expect(stat(join(root, 'ob_leg_0_4.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    // Uncommitted torn tail without newline must be ignored during replay.
    await appendFile(journalPath, 'NORM1 99 deadbeef {"locks":["ob_x"],"entries":[', 'utf8');

    const restarted = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: size + 64,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
    });
    await restarted.init();
    await restarted.recoverRotations({ now: now + 2000 });
    await expect(stat(journalPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(root, 'ob_leg_0_4.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    const remaining = await allOutboxJsonFiles(root);
    expect(remaining).toHaveLength(size - 1);
    for (const entry of remaining) expect(entry.item.splitDepth).toEqual(expect.any(Number));
    // Repeated recovery/normalize after checkpoint stays idempotent.
    await restarted.recoverRotations({ now: now + 2500 });
    expect(await restarted.normalizeLineages({ now: now + 3000 }))
      .toEqual({ normalized: 0, blocked: 0, errors: [] });
    await expectNoTempResidue(root);
  }, 120_000);

  it('normalize 重做日志提交失败：partial write/before-fsync 回滚不重放失败批次；group commit 失败保留已提交记录', async () => {
    for (const phase of ['partial-write', 'before-fsync', 'before-dir-fsync'] as const) {
      const { root, deadRoot } = await makeHome(`mebular-p1-norm-journal-fail-${phase}-`);
      const now = 6_800_000;
      const size = 10;
      await seedLegacy(root, size, now);
      let fired = false;
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: size + 64,
        maxBytes: 64 * 1024 * 1024,
        now: () => now,
        normalizeJournalFault: (faultPhase) => {
          if (faultPhase === phase) {
            fired = true;
            throw new Error(`injected ${phase}`);
          }
        },
      });
      await expect(outbox.normalizeLineages({ now: now + 1000 }))
        .rejects.toThrow(`injected ${phase}`);
      expect(fired).toBe(true);
      const untouched = await allOutboxJsonFiles(root);
      expect(untouched).toHaveLength(size);
      for (const entry of untouched) expect(entry.item.splitDepth).toBeUndefined();
      await expect(stat(join(root, 'locks', '.normalize-journal.json')))
        .rejects.toMatchObject({ code: 'ENOENT' });
      await expectNoTempResidue(root);

      const retried = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: size + 64,
        maxBytes: 64 * 1024 * 1024,
        now: () => now,
      });
      expect(await retried.normalizeLineages({ now: now + 2000 }))
        .toEqual({ normalized: size, blocked: 0, errors: [] });
      await retried.recoverRotations({ now: now + 3000 });
      expect(await retried.normalizeLineages({ now: now + 4000 }))
        .toEqual({ normalized: 0, blocked: 0, errors: [] });
    }

    {
      const { root, deadRoot } = await makeHome('mebular-p1-norm-journal-group-fail-');
      const now = 6_900_000;
      const size = 10;
      await seedSharedLockRootLegacy(root, now);
      let partialCalls = 0;
      const outbox = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: size + 64,
        maxBytes: 64 * 1024 * 1024,
        now: () => now,
        normalizeJournalFault: (phase) => {
          if (phase === 'partial-write') {
            partialCalls += 1;
            if (partialCalls === 2) throw new Error('injected second journal batch');
          }
        },
      });
      await expect(outbox.normalizeLineages({ now: now + 1000 }))
        .rejects.toThrow('injected second journal batch');
      const journalPath = join(root, 'locks', '.normalize-journal.json');
      const journalText = await readFile(journalPath, 'utf-8');
      expect(journalText.match(/^NORM1 /gm)).toHaveLength(1);
      const afterFailure = await allOutboxJsonFiles(root);
      expect(afterFailure).toHaveLength(size);
      expect(afterFailure.filter((entry) => entry.item.splitDepth !== undefined)).toHaveLength(5);
      expect(afterFailure.filter((entry) => entry.item.splitDepth === undefined)).toHaveLength(5);
      await expectNoTempResidue(root);

      const restarted = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: size + 64,
        maxBytes: 64 * 1024 * 1024,
        now: () => now,
      });
      const report = await restarted.normalizeLineages({ now: now + 2000 });
      expect(report).toEqual({ normalized: 5, blocked: 0, errors: [] });
      const final = await allOutboxJsonFiles(root);
      expect(final).toHaveLength(size);
      for (const entry of final) expect(entry.item.splitDepth).toEqual(expect.any(Number));
      await restarted.recoverRotations({ now: now + 3000 });
      await expect(stat(journalPath)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await restarted.normalizeLineages({ now: now + 4000 }))
        .toEqual({ normalized: 0, blocked: 0, errors: [] });
    }
  }, 120_000);

  it('normalize 重做日志重放持 lineage 锁：跨进程 replayer 暂停窗口被阻塞，恢复后更新保留 normalized 字段', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-norm-replay-race-');
    const now = 7_000_000;
    await createPendingNormalizeJournal(root, deadRoot, now, 10, 'ob_leg_0_4');
    expect((await readJson(join(root, 'ob_leg_0_4.json'))).splitDepth).toBeUndefined();
    const journalPath = join(root, 'locks', '.normalize-journal.json');
    await expect(stat(journalPath)).resolves.toBeDefined();

    let markPaused!: () => void;
    let releaseGate!: () => void;
    const paused = new Promise<void>((resolvePromise) => { markPaused = resolvePromise; });
    const gate = new Promise<void>((resolvePromise) => { releaseGate = resolvePromise; });
    let pausedOnce = false;
    const recovering = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: 10 + 64,
      maxBytes: 64 * 1024 * 1024,
      now: () => now + 2000,
      normalizeFault: async (phase, path) => {
        if (phase === 'replay-after-read' && !pausedOnce && path.endsWith('ob_leg_0_4.json')) {
          pausedOnce = true;
          markPaused();
          await gate;
        }
      },
    });
    const recovery = recovering.recoverRotations({ now: now + 2000 });
    await paused;
    expect(pausedOnce).toBe(true);
    // Real cross-process in-protocol replayer cannot acquire the lineage lock held by replay.
    const blockedUpdate = await runRecordAttemptChild(root, deadRoot, 'ob_leg_0_4', now + 1500);
    expect(blockedUpdate).toBeNull();
    const stillOld = await readJson(join(root, 'ob_leg_0_4.json'));
    expect(stillOld.attempts).toBe(0);
    expect(stillOld.splitDepth).toBeUndefined();
    releaseGate();
    await recovery;
    const normalized = await readJson(join(root, 'ob_leg_0_4.json'));
    expect(normalized.splitDepth).toEqual(expect.any(Number));
    expect(normalized.attempts).toBe(0);
    await expect(stat(journalPath)).rejects.toMatchObject({ code: 'ENOENT' });

    // After replay releases the lineage lock, the real child update succeeds and preserves normalized fields.
    const updated = await runRecordAttemptChild(root, deadRoot, 'ob_leg_0_4', now + 2500);
    expect(updated).toMatchObject({
      id: 'ob_leg_0_4',
      attempts: 1,
      lastError: 'child-update',
    });
    expect(updated.splitDepth).toEqual(expect.any(Number));
    const final = await readJson(join(root, 'ob_leg_0_4.json'));
    expect(final).toMatchObject({ attempts: 1, lastError: 'child-update' });
    expect(final.splitDepth).toEqual(expect.any(Number));
  }, 120_000);

  it('normalize 重做日志重放锁竞争：等待释放后成功；持续占用有界失败且不改文件', async () => {
    {
      const { root, deadRoot } = await makeHome('mebular-p1-norm-replay-wait-');
      const now = 7_100_000;
      await createPendingNormalizeJournal(root, deadRoot, now, 10, 'ob_leg_0_4');
      const journalPath = join(root, 'locks', '.normalize-journal.json');
      const holder = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 10 + 64,
        maxBytes: 64 * 1024 * 1024,
        now: () => now,
      });
      await holder.init();
      const lockPath = (holder as any).lineageLockPath('ob_leg_0_0') as string;
      await (holder as any).acquireRotationLock(
        lockPath,
        'lineage',
        'replay-wait-holder',
        now,
        'ob_leg_0_0',
        { durable: false },
      );
      let settled = false;
      const recovering = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 10 + 64,
        maxBytes: 64 * 1024 * 1024,
        now: () => now + 1000,
      });
      const recovery = recovering.recoverRotations({ now: now + 2000 }).then(
        () => { settled = true; },
        (error) => { settled = true; throw error; },
      );
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 80));
      expect(settled).toBe(false);
      await (holder as any).releaseRotationLock(lockPath, 'replay-wait-holder');
      await recovery;
      expect((await readJson(join(root, 'ob_leg_0_4.json'))).splitDepth).toEqual(expect.any(Number));
      await expect(stat(journalPath)).rejects.toMatchObject({ code: 'ENOENT' });
    }
    {
      const { root, deadRoot } = await makeHome('mebular-p1-norm-replay-blocked-');
      const now = 7_200_000;
      await createPendingNormalizeJournal(root, deadRoot, now, 5, 'ob_leg_0_4');
      const journalPath = join(root, 'locks', '.normalize-journal.json');
      const holder = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 5 + 64,
        maxBytes: 64 * 1024 * 1024,
        now: () => now,
      });
      await holder.init();
      const lockPath = (holder as any).lineageLockPath('ob_leg_0_0') as string;
      await (holder as any).acquireRotationLock(
        lockPath,
        'lineage',
        'replay-block-holder',
        now,
        'ob_leg_0_0',
        { durable: false },
      );
      try {
        const blocked = new BoundedOutbox({
          root,
          deadRoot,
          maxItems: 5 + 64,
          maxBytes: 64 * 1024 * 1024,
          now: () => now + 1000,
        });
        await expect(blocked.recoverRotations({ now: now + 2000 }))
          .rejects.toMatchObject({ code: 'rotation_lock_held' });
        expect((await stat(journalPath)).isFile()).toBe(true);
        expect((await readJson(join(root, 'ob_leg_0_4.json'))).splitDepth).toBeUndefined();
      } finally {
        await (holder as any).releaseRotationLock(lockPath, 'replay-block-holder');
      }
      const recovered = new BoundedOutbox({
        root,
        deadRoot,
        maxItems: 5 + 64,
        maxBytes: 64 * 1024 * 1024,
        now: () => now + 3000,
      });
      await recovered.recoverRotations({ now: now + 3000 });
      expect((await readJson(join(root, 'ob_leg_0_4.json'))).splitDepth).toEqual(expect.any(Number));
      await expect(stat(journalPath)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  }, 120_000);

  it('durable release completion-token 失败：保留锁并阻塞 stale fast path，权限恢复后台重试后保留 lease 且幂等', async () => {
    if (process.platform === 'win32') return; // POSIX chmod 0400 fault
    const { root, deadRoot } = await makeHome('mebular-p1-norm-release-token-fail-');
    const now = 6_100_000;
    await writeFile(join(root, 'ob_x.json'), JSON.stringify({
      version: 1,
      id: 'ob_x',
      requestId: 'req_ob_x',
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 1 },
      createdAt: now - 1_000,
      expiresAt: now + 86_400_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      lineageRootId: 'ob_x',
      generation: 0,
      parentId: null,
      state: 'active',
    }), { mode: 0o600 });
    const holder = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: 10,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
    });
    await holder.init();
    let markLeasePaused!: () => void;
    let releaseLease!: () => void;
    const leasePaused = new Promise<void>((resolvePromise) => { markLeasePaused = resolvePromise; });
    const leaseGate = new Promise<void>((resolvePromise) => { releaseLease = resolvePromise; });
    let leaseIntercepted = false;
    const holderWithFault = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: 10,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
      replayLeaseFault: async (phase) => {
        if (phase === 'after-lineage-lock' && !leaseIntercepted) {
          leaseIntercepted = true;
          markLeasePaused();
          await leaseGate;
        }
      },
    });
    const leasePromise = holderWithFault.acquireReplayLease('ob_x', { now, leaseMs: 60_000 }).then(
      (value) => ({ ok: true as const, value }),
      (error) => ({ ok: false as const, error }),
    );
    await leasePaused;

    let markNormalizeWaiting!: () => void;
    const normalizeWaiting = new Promise<void>((resolvePromise) => { markNormalizeWaiting = resolvePromise; });
    let announcedWaiting = false;
    const normalizer = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: 10,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
    });
    const originalWithLineageLocks = (normalizer as any).withLineageLocks.bind(normalizer);
    (normalizer as any).withLineageLocks = async (...args: unknown[]) => {
      if (!announcedWaiting) {
        announcedWaiting = true;
        markNormalizeWaiting();
      }
      return originalWithLineageLocks(...args);
    };
    let normalizeSettled = false;
    const normalizePromise = normalizer.normalizeLineages({ now: now + 1_000 }).then(
      (value) => { normalizeSettled = true; return { ok: true as const, value }; },
      (error) => { normalizeSettled = true; return { ok: false as const, error }; },
    );
    await normalizeWaiting;
    expect((await readJson(join(root, 'ob_x.json'))).splitDepth).toBeUndefined();

    const tokenPath = join(root, 'locks', '.state-version');
    const originalHolderRelease = (holderWithFault as any).releaseRotationLock.bind(holderWithFault);
    let releaseIntercepted = false;
    (holderWithFault as any).releaseRotationLock = async (...args: unknown[]) => {
      if (!releaseIntercepted) {
        releaseIntercepted = true;
        await chmod(tokenPath, 0o400);
      }
      return originalHolderRelease(...args);
    };
    releaseLease();
    const leaseResult = await leasePromise;
    expect(leaseResult.ok).toBe(false);
    if (!leaseResult.ok) {
      expect(leaseResult.error).toMatchObject({ code: 'storage_full' });
    }
    const afterLease = await readJson(join(root, 'ob_x.json'));
    expect(afterLease.replayLeaseOwner).toEqual(expect.any(String));
    expect(afterLease.replayLeaseUntil).toBe(now + 60_000);
    const leaseOwner = afterLease.replayLeaseOwner as string;
    const lockPath = (holder as any).lineageLockPath('ob_x') as string;
    await expect(stat(lockPath)).resolves.toBeDefined();
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 120));
    expect(normalizeSettled).toBe(false);
    expect((await readJson(join(root, 'ob_x.json'))).replayLeaseOwner).toBe(leaseOwner);

    await chmod(tokenPath, 0o600);
    const normalizeResult = await normalizePromise;
    expect(normalizeResult.ok).toBe(true);
    if (normalizeResult.ok) {
      expect(normalizeResult.value).toEqual({ normalized: 1, blocked: 0, errors: [] });
    }
    await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    const finalItem = await readJson(join(root, 'ob_x.json'));
    expect(finalItem).toMatchObject({
      splitDepth: 0,
      replayLeaseOwner: leaseOwner,
      replayLeaseUntil: now + 60_000,
    });
    expect(await normalizer.normalizeLineages({ now: now + 2_000 }))
      .toEqual({ normalized: 0, blocked: 0, errors: [] });
  }, 120_000);

  it('normalize token fast path：stale-reclaim 强制 re-read，不覆盖 crash-after-write-before-release-bump 的新状态', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-norm-stale-reclaim-');
    const now = 6_200_000;
    await writeFile(join(root, 'ob_y.json'), JSON.stringify({
      version: 1,
      id: 'ob_y',
      requestId: 'req_ob_y',
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 1, seed: 1 },
      createdAt: now - 1_000,
      expiresAt: now + 86_400_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      lineageRootId: 'ob_y',
      generation: 0,
      parentId: null,
      state: 'active',
    }), { mode: 0o600 });
    const setupOutbox = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: 10,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
    });
    await setupOutbox.init();
    const lockPath = (setupOutbox as any).lineageLockPath('ob_y') as string;
    await writeFile(lockPath, JSON.stringify({
      version: 1,
      owner: 'crashed-writer',
      pid: 2_147_483_647,
      processStartTime: 1,
      acquiredAt: now - 1_000,
      leaseUntil: now + 60_000,
      heartbeatAt: now - 1_000,
      kind: 'lineage',
      lineageRootId: 'ob_y',
    }), { mode: 0o600 });

    let markPaused!: () => void;
    let releaseGate!: () => void;
    const paused = new Promise<void>((resolvePromise) => { markPaused = resolvePromise; });
    const gate = new Promise<void>((resolvePromise) => { releaseGate = resolvePromise; });
    let pausedOnce = false;
    const normalizer = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: 10,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
    });
    const originalWithLineageLocks = (normalizer as any).withLineageLocks.bind(normalizer);
    (normalizer as any).withLineageLocks = async (...args: unknown[]) => {
      if (!pausedOnce) {
        pausedOnce = true;
        markPaused();
        await gate;
      }
      return originalWithLineageLocks(...args);
    };
    const normalizePromise = normalizer.normalizeLineages({ now: now + 1_000 });
    await paused;
    const fresh = await readJson(join(root, 'ob_y.json'));
    fresh.replayLeaseOwner = 'crashed-lease-owner';
    fresh.replayLeaseUntil = now + 60_000;
    await writeFile(join(root, 'ob_y.json'), JSON.stringify(fresh), { mode: 0o600 });
    releaseGate();
    const report = await normalizePromise;
    expect(report).toEqual({ normalized: 1, blocked: 0, errors: [] });
    const finalItem = await readJson(join(root, 'ob_y.json'));
    expect(finalItem).toMatchObject({
      splitDepth: 0,
      replayLeaseOwner: 'crashed-lease-owner',
      replayLeaseUntil: now + 60_000,
    });
    await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
  }, 120_000);

  it('cleanupDead 跨进程与 normalize 互斥并 bump token：不删进行中 dead、不复活已删 dead', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-cleanup-dead-lock-');
    const now = 6_300_000;
    const size = 5;
    await seedLegacy(root, size, now);
    const deadPath = join(deadRoot, 'ob_leg_0_0.json');
    await expect(stat(deadPath)).resolves.toBeDefined();
    let markPaused!: () => void;
    let releaseGate!: () => void;
    const paused = new Promise<void>((resolvePromise) => { markPaused = resolvePromise; });
    const gate = new Promise<void>((resolvePromise) => { releaseGate = resolvePromise; });
    let pausedOnce = false;
    const normalizer = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: size + 64,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
      normalizeFault: async (phase, path) => {
        if (phase === 'before-write' && !pausedOnce && path === deadPath) {
          pausedOnce = true;
          markPaused();
          await gate;
        }
      },
    });
    const normalizePromise = normalizer.normalizeLineages({ now: now + 1_000 });
    await paused;
    const cleanupResult = await runCleanupDeadChild(root, deadRoot, now + 1_000_000_000);
    expect(cleanupResult).toMatchObject({ ok: false, code: 'rotation_lock_held' });
    await expect(stat(deadPath)).resolves.toBeDefined();
    releaseGate();
    expect(await normalizePromise).toEqual({ normalized: size, blocked: 0, errors: [] });
    const normalizedDead = await readJson(deadPath);
    expect(normalizedDead.splitDepth).toEqual(expect.any(Number));
    expect(await normalizer.cleanupDead(now + 1_000_000_000, 0)).toBeGreaterThanOrEqual(1);
    await expect(stat(deadPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await normalizer.recoverRotations({ now: now + 2_000 });
    await expect(stat(deadPath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await normalizer.normalizeLineages({ now: now + 3_000 }))
      .toEqual({ normalized: 0, blocked: 0, errors: [] });
  }, 120_000);

});

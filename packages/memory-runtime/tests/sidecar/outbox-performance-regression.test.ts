// P1 performance regression coverage (real FS / real subprocess; no key-path mocks).
//
// Covers:
// - incremental enqueue metadata index: O(1) steady-state CPU independent of existing N,
//   exact capacity/lineage/pending conflict semantics, and visibility of real external
//   process mutations (new BoundedOutbox in a child process / external JSON writes);
// - normalize durable batch writer: hybrid worker/async path output parity + idempotence,
//   fault-injection partial commit recovery, and real SIGKILL mid-normalize recovery.

import { afterEach, describe, expect, it } from '@jest/globals';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { BoundedOutbox } from '../../src/sidecar/local-layer.js';
import { createDurableJsonWriter } from '../../src/sidecar/outbox/durable-write.js';

const homes: string[] = [];
const children: ChildProcess[] = [];
const ROOT = resolve(process.cwd());
const ENTRY = join(ROOT, 'packages', 'memory-runtime', 'tests', 'sidecar', 'fixtures', 'outbox-internal-entry.mjs');
const DIST_LOCAL_LAYER_URL = pathToFileURL(
  resolve(ROOT, 'packages/memory-runtime/dist/sidecar/local-layer.js'),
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

function runOutboxChild(scriptBody: string): Promise<string> {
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

  it('normalize 混合 worker 写入路径：输出一致、幂等、无临时 JSON 残留', async () => {
    const { root, deadRoot } = await makeHome('mebular-p1-norm-large-');
    const now = 2_000_000;
    const size = 520; // > WORKER_WRITE_THRESHOLD (512)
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
    const second = await outbox.normalizeLineages({ now: now + 2000 });
    expect(second).toEqual({ normalized: 0, blocked: 0, errors: [] });
  }, 120_000);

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
    for (const entry of partial) expect(entry.item.id).toEqual(expect.any(String));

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
    expect(await restarted.normalizeLineages({ now: now + 3000 }))
      .toEqual({ normalized: 0, blocked: 0, errors: [] });
  });

  it('normalize 真实 SIGKILL 中途：旧/新文件均完整，重启 recover 幂等归一化且不丢项', async () => {
    const { home, root, deadRoot } = await makeHome('mebular-p1-norm-sigkill-');
    const now = 4_000_000;
    const size = 25;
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
        MEBULAR_TEST_OUTBOX_PAUSE_PHASE: 'before-write',
        MEBULAR_TEST_OUTBOX_PAUSE_FILE: pauseFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    await waitForPath(pauseFile);
    expect(await readJson(pauseFile)).toMatchObject({ op: 'normalize', phase: 'before-write', pid: child.pid });
    await sigkillAndWait(child);

    const afterKill = await allOutboxJsonFiles(root);
    expect(afterKill).toHaveLength(size);
    for (const entry of afterKill) expect(entry.item.id).toEqual(expect.any(String));
    expect(afterKill.some((entry) => entry.item.splitDepth === undefined)).toBe(true);

    const restarted = new BoundedOutbox({
      root,
      deadRoot,
      maxItems: size + 64,
      maxBytes: 64 * 1024 * 1024,
      now: () => now,
    });
    await restarted.init();
    await restarted.recoverRotations({ now: now + 2000 });
    const afterRecover = await allOutboxJsonFiles(root);
    expect(afterRecover).toHaveLength(size);
    for (const entry of afterRecover) {
      expect(entry.item.splitDepth).toEqual(expect.any(Number));
      expect(entry.name).not.toContain('.tmp-');
    }
    expect(await restarted.normalizeLineages({ now: now + 3000 }))
      .toEqual({ normalized: 0, blocked: 0, errors: [] });
    await expect(stat(join(root, 'rotation.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 60_000);
});

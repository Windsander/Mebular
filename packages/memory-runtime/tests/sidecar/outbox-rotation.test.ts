import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BoundedOutbox,
  type OutboxReplacementPhase,
  type OutboxRotationInput,
  type OutboxRotationPhase,
} from '../../src/sidecar/local-layer.js';
import { OutboxReplayer } from '../../src/sidecar/outbox-replayer.js';
import { LifecycleGate } from '../../src/sidecar/lifecycle-gate.js';
import { lineageLockName, outboxBodyHash } from '../../src/sidecar/outbox-rotation.js';

const homes: string[] = [];
const externalChildren: ChildProcess[] = [];

afterEach(async () => {
  for (const child of externalChildren.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

async function spawnExternalProcess(): Promise<{ pid: number; processStartTime: number }> {
  const child = spawn(process.execPath, ['-e', `
    console.log(Math.floor(Date.now() - process.uptime() * 1000));
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'pipe'] });
  externalChildren.push(child);
  const processStartTime = await new Promise<number>((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error('external process ready timeout')), 10_000);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
      const first = output.split('\n')[0]?.trim();
      if (!first) return;
      const parsed = Number(first);
      if (!Number.isFinite(parsed)) return;
      clearTimeout(timer);
      resolve(parsed);
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return { pid: child.pid!, processStartTime };
}

interface RotationHarness {
  home: string;
  outbox: BoundedOutbox;
  clock: () => number;
  advance: (ms: number) => void;
  setFault: (phase: OutboxRotationPhase | null) => void;
}

async function setup({
  readerFloor = null,
  maxItems,
  onSleep,
  replacementFault,
  replacementIoFault,
  revivalFault,
  replayLeaseFault,
  rotationLockFault,
  restoreFault,
  lifecycle,
}: {
  readerFloor?: 'C1' | null;
  maxItems?: number;
  onSleep?: (ms: number) => void | Promise<void>;
  replacementFault?: (phase: OutboxReplacementPhase) => void | Promise<void>;
  replayLeaseFault?: (phase: 'after-lineage-lock') => void | Promise<void>;
  replacementIoFault?: (
    phase:
      | 'child-write'
      | 'restore-parent'
      | 'clear-child'
      | 'clear-pending'
      | 'rename-parent'
      | 'enqueue-rename-dead'
      | 'enqueue-write-active'
      | 'enqueue-clear-aside'
  ) => void | Promise<void>;
  revivalFault?: (
    phase: 'after-intent' | 'after-rename' | 'after-active-write' | 'after-reconcile-removed' | 'before-rollback' | 'before-remove-active'
  ) => void | Promise<void>;
  rotationLockFault?: (phase: 'stale-observed' | 'reclaim-guard-acquired') => void | Promise<void>;
  restoreFault?: (phase: 'link' | 'fallback-read' | 'fallback-write') => void | Promise<void>;
  lifecycle?: LifecycleGate;
} = {}): Promise<RotationHarness> {
  const home = await mkdtemp(join(tmpdir(), 'mebular-outbox-rotation-'));
  homes.push(home);
  let clock = 1_000_000;
  let fault: OutboxRotationPhase | null = null;
  const outbox = new BoundedOutbox({
    root: join(home, 'outbox'),
    deadRoot: join(home, 'outbox', 'dead'),
    ...(maxItems !== undefined ? { maxItems } : {}),
    readerFloor,
    now: () => clock,
    sleep: async (ms: number) => {
      if (onSleep) await onSleep(ms);
      clock += Math.max(0, ms);
    },
    rotationFault: (phase) => {
      if (fault === phase) throw new Error(`injected crash at ${phase}`);
    },
    ...(lifecycle ? { lifecycle } : {}),
    ...(replacementFault ? { replacementFault } : {}),
    ...(replacementIoFault ? { replacementIoFault } : {}),
    ...(revivalFault ? { revivalFault } : {}),
    ...(replayLeaseFault ? { replayLeaseFault } : {}),
    ...(rotationLockFault ? { rotationLockFault } : {}),
    ...(restoreFault ? { restoreFault } : {}),
  });
  await outbox.init();
  return {
    home,
    outbox,
    clock: () => clock,
    advance: (ms: number) => { clock += ms; },
    setFault: (phase) => { fault = phase; },
  };
}

async function enqueueParent(
  harness: RotationHarness,
  id = 'ob_parent',
  { body = { kind: 'context_checkpoint', expectedRevision: 1 } }: { body?: unknown } = {},
) {
  return harness.outbox.enqueue({
    id,
    requestId: `req_${id}`,
    endpoint: '/internal-object',
    body,
    createdAt: harness.clock() - 1_000,
    expiresAt: harness.clock() + 60_000,
  });
}

function rotationInput(
  parentId: string,
  childId: string,
  now: number,
  body: unknown = { kind: 'context_checkpoint', expectedRevision: 2 },
): OutboxRotationInput {
  return {
    parentId,
    childId,
    requestId: `req_${childId}`,
    endpoint: '/internal-object',
    body,
    createdAt: now,
    maxLeaseWaitMs: 0,
  };
}

async function executableIds(outbox: BoundedOutbox): Promise<string[]> {
  return (await outbox.list()).map((item) => item.id).sort();
}

/** 模拟 0.3.5/pre-C1 reader：只看 outbox root，state 缺省/active 才执行。 */
async function oldReaderScan(outbox: BoundedOutbox): Promise<string[]> {
  const entries = await readdir(outbox.root, { withFileTypes: true });
  const ids: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    try {
      const item = JSON.parse(await readFile(join(outbox.root, entry.name), 'utf-8'));
      if (item.state === undefined || item.state === 'active') ids.push(item.id);
    } catch {
      // 损坏文件对旧 reader 不可执行。
    }
  }
  return ids.sort();
}

function currentProcessStartTime(): number {
  return Math.floor(Date.now() - process.uptime() * 1000);
}

async function writeStartLock(home: string, pid: number, now: number): Promise<void> {
  await writeFile(join(home, 'start.lock'), JSON.stringify({
    pid,
    port: 0,
    startedAt: now,
    updatedAt: now,
    cloudId: null,
    profileId: null,
    command: 'serve',
  }), { mode: 0o600 });
}

/**
 * 模拟 pre-C1 reader：本身持有 start.lock，扫描 outbox root，state 缺省/active 才执行；
 * 每次执行写 receipt，便于断言 parent/child 不被重复执行、replaced 不被重放。
 */
async function preC1Execute(
  harness: RotationHarness,
  receiptPath: string,
): Promise<string[]> {
  const lock = JSON.parse(await readFile(join(harness.home, 'start.lock'), 'utf-8'));
  if (!Number.isInteger(lock.pid) || !pidAliveForTest(lock.pid)) {
    throw new Error('pre-C1 reader 未持有存活 start.lock');
  }
  const ids = await oldReaderScan(harness.outbox);
  for (const id of ids) await appendFile(receiptPath, `${id}\n`);
  return ids;
}

function pidAliveForTest(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function receiptIds(path: string): Promise<string[]> {
  try {
    return (await readFile(path, 'utf-8')).split('\n').filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

async function arm(harness: RotationHarness) {
  return harness.outbox.armRotation({ readersStopped: true, now: harness.clock() });
}

async function readJson(path: string) {
  return JSON.parse(await readFile(path, 'utf-8'));
}

describe('C1 outbox rotation：reader barrier / six-stage crash matrix', () => {
  it('默认拒绝 mixed-version rotation；arm 后成功，active root 只有一个 leaf', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    const before = await oldReaderScan(harness.outbox);
    expect(before).toEqual(['ob_parent']);

    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock())))
      .rejects.toMatchObject({ code: 'rotation_blocked_reader_upgrade' });
    expect(await executableIds(harness.outbox)).toEqual(['ob_parent']);
    await expect(readFile(join(harness.home, 'outbox', 'ob_child.json'), 'utf-8')).rejects.toThrow();

    await arm(harness);
    const result = await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock()));
    expect(result.child).toMatchObject({
      id: 'ob_child',
      lineageRootId: 'ob_parent',
      generation: 1,
      parentId: 'ob_parent',
      state: 'active',
    });
    expect(await executableIds(harness.outbox)).toEqual(['ob_child']);
    const replaced = await readJson(join(harness.home, 'outbox', 'replaced', 'ob_parent.json'));
    expect(replaced).toMatchObject({ state: 'replaced', replacedBy: 'ob_child', generation: 0 });
    expect(replaced.rotationIntent).toBeUndefined();
    expect(result.parent).toMatchObject({ state: 'replaced', replacedBy: 'ob_child' });

    // 旧 reader 的两次扫描不会同时看到 parent+child，且 parent 已不在 root。
    expect(await oldReaderScan(harness.outbox)).toEqual(['ob_child']);
    await expect(readFile(join(harness.home, 'outbox', 'rotation.armed'), 'utf-8')).rejects.toThrow();
  });

  const phases: OutboxRotationPhase[] = [
    'before-intent',
    'intent-prepared',
    'intent-accepted',
    'parent-renamed',
    'replaced-written',
    'child-written',
    'intent-cleared',
  ];

  it.each(phases)('崩溃阶段 %s：recovery 后 active root 至多一个 leaf，replaced 永不重放', async (phase) => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    harness.setFault(phase);
    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock())))
      .rejects.toThrow(/injected crash/);
    expect((await oldReaderScan(harness.outbox)).length).toBeLessThanOrEqual(1);

    harness.setFault(null);
    const restarted = new BoundedOutbox({
      root: join(harness.home, 'outbox'),
      deadRoot: join(harness.home, 'outbox', 'dead'),
      now: harness.clock,
      sleep: async (ms: number) => { harness.advance(ms); },
    });
    await restarted.init();
    await restarted.recoverRotations({ now: harness.clock() });

    const after = await executableIds(restarted);
    expect(after.length).toBeLessThanOrEqual(1);
    expect((await oldReaderScan(restarted)).length).toBeLessThanOrEqual(1);
    const replacedPath = join(harness.home, 'outbox', 'replaced', 'ob_parent.json');

    if (phase === 'before-intent' || phase === 'intent-prepared') {
      expect(after).toEqual(['ob_parent']);
      const parent = await readJson(join(harness.home, 'outbox', 'ob_parent.json'));
      expect(parent.rotationIntent).toBeUndefined();
      await expect(readFile(replacedPath, 'utf-8')).rejects.toThrow();
      return;
    }

    expect(after).toEqual(['ob_child']);
    const replaced = await readJson(replacedPath);
    expect(replaced).toMatchObject({ state: 'replaced', replacedBy: 'ob_child' });
    if (phase !== 'intent-accepted' && phase !== 'parent-renamed') {
      expect(replaced.rotationIntent).toBeUndefined();
    }
    const child = await readJson(join(harness.home, 'outbox', 'ob_child.json'));
    expect(child).toMatchObject({ state: 'active', generation: 1, parentId: 'ob_parent' });
  });

  it('父项 lease 仍有效：rotation 拒绝并清除 durable intent；lease 到期后可成功', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    const lease = await harness.outbox.acquireReplayLease('ob_parent', {
      now: harness.clock(),
      leaseMs: 60_000,
    });
    expect(lease.state).toBe('acquired');
    await arm(harness);

    await expect(harness.outbox.rotateLineage({
      ...rotationInput('ob_parent', 'ob_child', harness.clock()),
      maxLeaseWaitMs: 0,
    })).rejects.toMatchObject({ code: 'rotation_parent_leased' });

    const parent = await readJson(join(harness.home, 'outbox', 'ob_parent.json'));
    expect(parent.rotationIntent).toBeUndefined();
    await expect(readFile(join(harness.home, 'outbox', 'ob_child.json'), 'utf-8')).rejects.toThrow();
    const restarted = new BoundedOutbox({
      root: join(harness.home, 'outbox'),
      deadRoot: join(harness.home, 'outbox', 'dead'),
      now: harness.clock,
    });
    await restarted.recoverRotations({ now: harness.clock() });
    expect(await executableIds(restarted)).toEqual(['ob_parent']);

    harness.advance(60_001);
    const result = await restarted.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock()));
    expect(result.child.id).toBe('ob_child');
    expect(await executableIds(restarted)).toEqual(['ob_child']);
  });

  it('父项 60s lease 默认等待：分片刷新 lock heartbeat，第二 rotation 拒绝且只有一个 child', async () => {
    let signalFirstSleep!: () => void;
    const firstSleep = new Promise<void>((resolvePromise) => { signalFirstSleep = resolvePromise; });
    let firstSleepSeen = false;
    const harness = await setup({
      onSleep: () => {
        if (!firstSleepSeen) {
          firstSleepSeen = true;
          signalFirstSleep();
        }
      },
    });
    await enqueueParent(harness);
    expect(await harness.outbox.acquireReplayLease('ob_parent', {
      now: harness.clock(),
      leaseMs: 60_000,
    })).toMatchObject({ state: 'acquired' });
    await arm(harness);

    const first = harness.outbox.rotateLineage({
      ...rotationInput('ob_parent', 'ob_child', harness.clock()),
      maxLeaseWaitMs: 65_000,
    });
    await firstSleep;
    const lockPath = join(harness.home, 'outbox', 'rotation.lock');
    const lock = await readJson(lockPath);
    expect(lock).toMatchObject({ kind: 'mutation', pid: process.pid });
    expect(Math.abs(lock.processStartTime - currentProcessStartTime())).toBeLessThan(5_000);
    // 分片等待中仍持续刷新 lock heartbeat，而不是让 30s lease 过期。
    expect(lock.leaseUntil).toBeGreaterThan(harness.clock());

    const second = new BoundedOutbox({
      root: join(harness.home, 'outbox'),
      deadRoot: join(harness.home, 'outbox', 'dead'),
      now: harness.clock,
      sleep: async (ms: number) => { harness.advance(ms); },
    });
    await second.init();
    await expect(second.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock())))
      .rejects.toMatchObject({ code: 'rotation_lock_held' });

    const result = await first;
    expect(result.child.id).toBe('ob_child');
    expect(await executableIds(harness.outbox)).toEqual(['ob_child']);
    expect((await readdir(join(harness.home, 'outbox', 'replaced')))
      .filter((entry) => entry.endsWith('.json'))).toHaveLength(1);
    await expect(readFile(lockPath, 'utf-8')).rejects.toThrow();
  });

  it('mutation lock 与 lineage lock 都会拒绝并发 rotation；活 PID 的过期 lease 不得抢锁', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    const now = harness.clock();
    const lock = {
      version: 1,
      owner: 'other',
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
      acquiredAt: now,
      // lease 已过期，但 holder PID/startTime 仍匹配：第二 rotation 必须拒绝。
      leaseUntil: now - 1,
      heartbeatAt: now,
      kind: 'mutation',
    };
    await writeFile(join(harness.home, 'outbox', 'rotation.lock'), JSON.stringify(lock), { mode: 0o600 });
    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now)))
      .rejects.toMatchObject({ code: 'rotation_lock_held' });
    await rm(join(harness.home, 'outbox', 'rotation.lock'), { force: true });

    const lineageLock = { ...lock, kind: 'lineage', lineageRootId: 'ob_parent' };
    const lineagePath = join(harness.home, 'outbox', 'locks', 'lineage', lineageLockName('ob_parent'));
    await writeFile(lineagePath, JSON.stringify(lineageLock), { mode: 0o600 });
    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now)))
      .rejects.toMatchObject({ code: 'rotation_lock_held' });
    await rm(lineagePath, { force: true });
    expect((await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now))).child.id)
      .toBe('ob_child');
  });

  it('lock stale 只在 PID 死或 processStartTime 不匹配时回收', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    const now = harness.clock();
    await writeFile(join(harness.home, 'outbox', 'rotation.lock'), JSON.stringify({
      version: 1,
      owner: 'reused-pid',
      pid: process.pid,
      // 同一 PID 但启动时间不匹配：PID 已复用，旧锁可回收。
      processStartTime: 1,
      acquiredAt: now,
      leaseUntil: now + 60_000,
      heartbeatAt: now,
      kind: 'mutation',
    }), { mode: 0o600 });
    const result = await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now));
    expect(result.child.id).toBe('ob_child');
    expect(await executableIds(harness.outbox)).toEqual(['ob_child']);
  });

  it('stale lock reclaim guard：live guard 阻止抢锁；stale guard 随 stale lock 安全回收', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    const now = harness.clock();
    await writeFile(join(harness.home, 'outbox', 'rotation.lock'), JSON.stringify({
      version: 1,
      owner: 'stale-owner',
      pid: 2_147_483_647,
      processStartTime: now - 60_000,
      acquiredAt: now - 60_000,
      leaseUntil: now - 30_000,
      heartbeatAt: now - 60_000,
      kind: 'mutation',
    }), { mode: 0o600 });
    await writeFile(join(harness.home, 'outbox', 'rotation.reclaim'), JSON.stringify({
      version: 1,
      owner: 'live-guard',
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
      acquiredAt: now,
      leaseUntil: now + 5_000,
      heartbeatAt: now,
    }), { mode: 0o600 });

    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now)))
      .rejects.toMatchObject({ code: 'rotation_lock_held' });
    expect(await executableIds(harness.outbox)).toEqual(['ob_parent']);

    // live guard 进程已死/复用后：stale guard 与 stale lock 一起被安全回收，只产生一个 owner。
    await writeFile(join(harness.home, 'outbox', 'rotation.reclaim'), JSON.stringify({
      version: 1,
      owner: 'stale-guard',
      pid: 2_147_483_647,
      processStartTime: 1,
      acquiredAt: now - 60_000,
      leaseUntil: now - 50_000,
      heartbeatAt: now - 60_000,
    }), { mode: 0o600 });
    const rotated = await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now));
    expect(rotated.child.id).toBe('ob_child');
    await expect(readFile(join(harness.home, 'outbox', 'rotation.reclaim'), 'utf-8')).rejects.toThrow();
  });

  it('reclaim guard fault hook 在 try/finally 内：抛错释放 live guard，不阻塞后续回收', async () => {
    let failGuard = true;
    const harness = await setup({
      rotationLockFault: (phase) => {
        if (phase === 'reclaim-guard-acquired' && failGuard) throw new Error('injected guard fault');
      },
    });
    await enqueueParent(harness);
    await arm(harness);
    const now = harness.clock();
    await writeFile(join(harness.home, 'outbox', 'rotation.lock'), JSON.stringify({
      version: 1,
      owner: 'stale-owner',
      pid: 2_147_483_647,
      processStartTime: now - 60_000,
      acquiredAt: now - 60_000,
      leaseUntil: now - 30_000,
      heartbeatAt: now - 60_000,
      kind: 'mutation',
    }), { mode: 0o600 });
    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now)))
      .rejects.toThrow(/injected guard fault/);
    await expect(readFile(join(harness.home, 'outbox', 'rotation.reclaim'), 'utf-8')).rejects.toThrow();
    expect(await executableIds(harness.outbox)).toEqual(['ob_parent']);

    failGuard = false;
    const rotated = await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now));
    expect(rotated.child.id).toBe('ob_child');
  });

  it('generation 边界：parent 4 -> child 5 允许；parent 5 -> child 6 拒绝并 dead-letter generation 6', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    const parentPath = join(harness.home, 'outbox', 'ob_parent.json');
    const parent = await readJson(parentPath);
    await writeFile(parentPath, JSON.stringify({ ...parent, generation: 4 }), { mode: 0o600 });
    await arm(harness);

    const fifth = await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child5', harness.clock()));
    expect(fifth.child).toMatchObject({ id: 'ob_child5', generation: 5, state: 'active' });
    expect(await executableIds(harness.outbox)).toEqual(['ob_child5']);

    await arm(harness);
    await expect(harness.outbox.rotateLineage(rotationInput('ob_child5', 'ob_child6', harness.clock())))
      .rejects.toMatchObject({ code: 'rebuild_generation_exhausted' });
    expect(await executableIds(harness.outbox)).toEqual([]);
    await expect(readFile(join(harness.home, 'outbox', 'ob_child6.json'), 'utf-8')).rejects.toThrow();
    expect(await harness.outbox.getDead('ob_child5')).toMatchObject({
      error: 'rebuild_generation_exhausted',
      state: 'dead',
      generation: 6,
    });
  });

  it('generation > 5 时 dead-letter rebuild_generation_exhausted；generation 不再增长', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    const path = join(harness.home, 'outbox', 'ob_parent.json');
    const parent = await readJson(path);
    await writeFile(path, JSON.stringify({ ...parent, generation: 6 }), { mode: 0o600 });
    await arm(harness);

    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock())))
      .rejects.toMatchObject({ code: 'rebuild_generation_exhausted' });
    const dead = await harness.outbox.getDead('ob_parent');
    expect(dead).toMatchObject({
      error: 'rebuild_generation_exhausted',
      state: 'dead',
      generation: 6,
    });
    expect(await executableIds(harness.outbox)).toEqual([]);
  });

  it('自动拆批超过 5 次仍继续：generation 不增长，只用 splitDepth 记录深度', async () => {
    const harness = await setup();
    await enqueueParent(harness, 'ob_split_root', {
      body: { kind: 'context_checkpoint', expectedRevision: 0 },
    });
    let parentId = 'ob_split_root';
    for (let depth = 1; depth <= 7; depth += 1) {
      const childId = `ob_split_${depth}`;
      const result = await harness.outbox.replaceWithRetryChild(parentId, {
        id: childId,
        requestId: `req_split_${depth}`,
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: depth },
      }, {
        error: 'validation_failed',
        failure: {
          code: 'validation_failed',
          message: 'permanent',
          at: harness.clock(),
          retryable: false,
          disposition: 'permanent',
          stage: 'settle',
        },
      });
      expect(result.outcome).toBe('dead');
      expect(result.child).toMatchObject({
        id: childId,
        lineageRootId: 'ob_split_root',
        generation: 0,
        splitDepth: depth,
        parentId,
        state: 'active',
      });
      parentId = childId;
    }
    expect(await executableIds(harness.outbox)).toEqual(['ob_split_7']);
    expect(await harness.outbox.get('ob_split_7')).toMatchObject({
      generation: 0,
      splitDepth: 7,
      lineageRootId: 'ob_split_root',
      parentId: 'ob_split_6',
    });

    // 手动 rotation 才增加 generation；自动拆批深度原样继承，不触发 5 代上限。
    await arm(harness);
    const rotated = await harness.outbox.rotateLineage(rotationInput(
      'ob_split_7',
      'ob_split_rotation',
      harness.clock(),
      { kind: 'context_checkpoint', expectedRevision: 8 },
    ));
    expect(rotated.child).toMatchObject({
      id: 'ob_split_rotation',
      lineageRootId: 'ob_split_root',
      generation: 1,
      splitDepth: 7,
      parentId: 'ob_split_7',
      state: 'active',
    });
    expect(await executableIds(harness.outbox)).toEqual(['ob_split_rotation']);
  });

  it('finalizeSnapshot/marker 保留 generation、splitDepth 与 parent lineage', async () => {
    const harness = await setup();
    await enqueueParent(harness, 'ob_finalize_root');
    const replaced = await harness.outbox.replaceWithRetryChild('ob_finalize_root', {
      id: 'ob_finalize_child',
      requestId: 'req_finalize_child',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      meta: { extractionIds: ['ex_finalize'] },
    }, {
      error: 'validation_failed',
      failure: {
        code: 'validation_failed',
        message: 'permanent',
        at: harness.clock(),
        retryable: false,
        disposition: 'permanent',
        stage: 'settle',
      },
    });
    expect(replaced.child).toMatchObject({ generation: 0, splitDepth: 1 });
    const marker = await harness.outbox.markNeedsFinalize('ob_finalize_child', true, {
      outcome: 'dead',
    });
    expect(marker?.item).toMatchObject({
      id: 'ob_finalize_child',
      lineageRootId: 'ob_finalize_root',
      generation: 0,
      splitDepth: 1,
      parentId: 'ob_finalize_root',
      meta: { extractionIds: ['ex_finalize'] },
    });
    const persisted = await harness.outbox.listNeedsFinalize();
    expect(persisted.find((entry) => entry.item.id === 'ob_finalize_child')?.item)
      .toMatchObject({ generation: 0, splitDepth: 1, parentId: 'ob_finalize_root' });
  });

  it('pre-C1 reader 持 start.lock 加载并执行 parent：arm/rotation 拒绝；停止后成功，parent/child 各执行一次', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    const receipt = join(harness.home, 'pre-c1-executions.jsonl');

    // 真实模拟 pre-C1 reader：持 start.lock，扫描 root 并执行 parent。
    await writeStartLock(harness.home, process.pid, harness.clock());
    expect(await preC1Execute(harness, receipt)).toEqual(['ob_parent']);

    // 旧 reader 仍存活（start.lock + PID）时，arm 与 rotation 都必须拒绝。
    await expect(harness.outbox.armRotation({ readersStopped: true, now: harness.clock() }))
      .rejects.toMatchObject({ code: 'rotation_readers_running' });
    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock())))
      .rejects.toMatchObject({ code: 'rotation_blocked_reader_upgrade' });
    expect(await oldReaderScan(harness.outbox)).toEqual(['ob_parent']);
    await expect(readFile(join(harness.home, 'outbox', 'ob_child.json'), 'utf-8')).rejects.toThrow();

    // 停止旧 reader（释放 start.lock）后才允许 arm。
    await rm(join(harness.home, 'start.lock'), { force: true });
    await arm(harness);
    await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock()));
    expect(await oldReaderScan(harness.outbox)).toEqual(['ob_child']);

    // rollback 旧 reader 重新启动：只执行 child，replaced/ 永不重放。
    await writeStartLock(harness.home, process.pid, harness.clock());
    expect(await preC1Execute(harness, receipt)).toEqual(['ob_child']);
    const executed = await receiptIds(receipt);
    expect(executed.filter((id) => id === 'ob_parent')).toHaveLength(1);
    expect(executed.filter((id) => id === 'ob_child')).toHaveLength(1);
    expect(executed).not.toContain('ob_parent.json');
    expect(await executableIds(harness.outbox)).toEqual(['ob_child']);
    expect(await readJson(join(harness.home, 'outbox', 'replaced', 'ob_parent.json')))
      .toMatchObject({ state: 'replaced', replacedBy: 'ob_child' });
  });
});

describe('C1 outbox rotation：reader heartbeat / ambiguous latch', () => {
  it('C1 reader 心跳阻止 arm；停止后心跳删除', async () => {
    const harness = await setup();
    const replayer = new OutboxReplayer({
      outbox: harness.outbox,
      client: null,
      now: harness.clock,
      intervalMs: 60_000,
    });
    replayer.start();
    await replayer.replayOnce();
    const readers = await harness.outbox.listReaders(harness.clock());
    expect(readers).toHaveLength(1);
    expect(readers[0]).toMatchObject({ version: 'C1', pid: process.pid, readOnly: false });

    await expect(harness.outbox.armRotation({ readersStopped: true, now: harness.clock() }))
      .rejects.toMatchObject({ code: 'rotation_readers_running' });
    await replayer.stop({ flushMs: 0 });
    await replayer.waitForDrain();
    expect(await harness.outbox.listReaders(harness.clock())).toHaveLength(0);
  });

  it('readerFloor=C1 不再自动放行；live PID + 过期 heartbeat + start.lock 阻止 arm/rotation', async () => {
    const floor = await setup({ readerFloor: 'C1' });
    await enqueueParent(floor);
    await expect(floor.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', floor.clock())))
      .rejects.toMatchObject({ code: 'rotation_blocked_reader_upgrade' });
    await arm(floor);
    expect((await floor.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', floor.clock()))).child.id)
      .toBe('ob_child');

    const live = await setup({ readerFloor: 'C1' });
    await enqueueParent(live);
    const now = live.clock();
    // 存活 PID + 已过期 heartbeat：仍必须视为 live reader。
    await writeFile(join(live.home, 'outbox', 'readers', 'stale-but-live.json'), JSON.stringify({
      version: 'pre-C1',
      instanceId: 'stale-but-live',
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
      startedAt: now - 120_000,
      heartbeatAt: now - 120_000,
      leaseUntil: now - 60_000,
      readOnly: false,
    }), { mode: 0o600 });
    await writeStartLock(live.home, process.pid, now);

    const readers = await live.outbox.listReaders(now);
    expect(readers.map((reader) => reader.instanceId)).toContain('stale-but-live');
    await expect(live.outbox.armRotation({ readersStopped: true, now }))
      .rejects.toMatchObject({ code: 'rotation_readers_running' });
    await expect(live.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now)))
      .rejects.toMatchObject({ code: 'rotation_blocked_reader_upgrade' });

    // 即使 start.lock 已释放，过期 heartbeat 仍代表活 PID：arm 继续拒绝。
    await rm(join(live.home, 'start.lock'), { force: true });
    await expect(live.outbox.armRotation({ readersStopped: true, now }))
      .rejects.toMatchObject({ code: 'rotation_readers_running' });

    // 真正停止 reader（删除 heartbeat）后才允许 arm/rotation。
    await rm(join(live.home, 'outbox', 'readers', 'stale-but-live.json'), { force: true });
    await arm(live);
    expect((await live.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', live.clock()))).child.id)
      .toBe('ob_child');
  });

  it('旧 replacementOf 链祖先 ambiguous：当前 leaf 无闩也必须零 child，resolve 后才允许', async () => {
    const harness = await setup();
    const now = harness.clock();
    const base = {
      version: 1,
      endpoint: '/internal-object',
      method: 'POST',
      createdAt: now - 5_000,
      expiresAt: now + 60_000,
      attempts: 1,
      lastAttemptAt: now - 1_000,
    };
    // replaced ancestor2 ambiguous -> dead ancestor1 replacementOf ancestor2 -> active leaf replacementOf ancestor1
    await writeFile(join(harness.home, 'outbox', 'replaced', 'ob_ancestor2.json'), JSON.stringify({
      ...base,
      id: 'ob_ancestor2',
      requestId: 'req_ancestor2',
      body: { kind: 'context_checkpoint', expectedRevision: 0 },
      state: 'replaced',
      generation: 0,
      ambiguousUnresolved: { code: 'partial_failure', at: now - 2_000, possibleCommit: true },
      lastFailure: { code: 'partial_failure', at: now - 2_000, possibleCommit: true },
    }), { mode: 0o600 });
    await writeFile(join(harness.home, 'outbox', 'dead', 'ob_ancestor1.json'), JSON.stringify({
      ...base,
      id: 'ob_ancestor1',
      requestId: 'req_ancestor1',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      state: 'dead',
      error: 'retry_child_dead',
      deadAt: now - 1_500,
      meta: { replacementOf: 'ob_ancestor2' },
    }), { mode: 0o600 });
    await writeFile(join(harness.home, 'outbox', 'ob_leaf.json'), JSON.stringify({
      ...base,
      id: 'ob_leaf',
      requestId: 'req_leaf',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      state: 'active',
      attempts: 0,
      lastAttemptAt: null,
      meta: { replacementOf: 'ob_ancestor1' },
    }), { mode: 0o600 });
    await arm(harness);

    await expect(harness.outbox.rotateLineage(rotationInput('ob_leaf', 'ob_child', now, {
      kind: 'context_checkpoint', expectedRevision: 3,
    }))).rejects.toMatchObject({ code: 'rebuild_blocked_ambiguous' });
    await expect(harness.outbox.replaceWithRetryChild('ob_leaf', {
      id: 'ob_replacement',
      requestId: 'req_replacement',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 4 },
    }, {
      error: 'validation_failed',
      failure: {
        code: 'validation_failed',
        message: 'permanent',
        at: now,
        retryable: false,
        disposition: 'permanent',
        stage: 'settle',
      },
    })).rejects.toMatchObject({ code: 'rebuild_blocked_ambiguous' });
    expect(await executableIds(harness.outbox)).toEqual(['ob_leaf']);
    await expect(readFile(join(harness.home, 'outbox', 'ob_child.json'), 'utf-8')).rejects.toThrow();

    // 人工 resolve 当前 leaf 必须清除整条链（包括 replaced/dead 祖先）的粘滞闩。
    const resolved = await harness.outbox.resolveAmbiguousNotCommitted('ob_leaf', { now });
    expect(resolved?.id).toBe('ob_leaf');
    expect((await readJson(join(harness.home, 'outbox', 'replaced', 'ob_ancestor2.json'))).ambiguousUnresolved)
      .toBeUndefined();
    const result = await harness.outbox.rotateLineage(rotationInput('ob_leaf', 'ob_child', now, {
      kind: 'context_checkpoint', expectedRevision: 3,
    }));
    expect(result.child.id).toBe('ob_child');
    expect(await executableIds(harness.outbox)).toEqual(['ob_child']);
  });

  it('arm 后新出现 start.lock：checkRotationBarrier 拒绝 rotation，不生成 child', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    await writeStartLock(harness.home, process.pid, harness.clock());

    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock())))
      .rejects.toMatchObject({ code: 'rotation_readers_running' });
    expect(await executableIds(harness.outbox)).toEqual(['ob_parent']);
    await expect(readFile(join(harness.home, 'outbox', 'ob_child.json'), 'utf-8')).rejects.toThrow();

    await rm(join(harness.home, 'start.lock'), { force: true });
    const rotated = await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock()));
    expect(rotated.child.id).toBe('ob_child');
  });

  it('arm 后新出现 C1 reader：非 readOnly 拒绝，绑定当前 arm 的 readOnly 可安全放行', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    const now = harness.clock();
    const armRecord = await readJson(join(harness.home, 'outbox', 'rotation.armed'));
    const readerPath = join(harness.home, 'outbox', 'readers', 'reader_after_arm.json');
    const reader = {
      version: 'C1',
      instanceId: 'reader_after_arm',
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now + 60_000,
      readOnly: false,
    };
    await writeFile(readerPath, JSON.stringify(reader), { mode: 0o600 });
    await writeStartLock(harness.home, process.pid, now);
    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now)))
      .rejects.toMatchObject({ code: 'rotation_readers_running' });
    expect(await executableIds(harness.outbox)).toEqual(['ob_parent']);

    // 绑定当前有效 arm 的 readOnly C1 reader 才安全；其 start.lock 归属它时放行。
    await writeFile(readerPath, JSON.stringify({
      ...reader,
      readOnly: true,
      armId: armRecord.id,
      armGeneration: armRecord.generation,
      armExpiresAt: armRecord.expiresAt,
    }), { mode: 0o600 });
    const rotated = await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now));
    expect(rotated.child.id).toBe('ob_child');
    expect((await readJson(join(harness.home, 'outbox', 'replaced', 'ob_parent.json')))
      .replacedBy).toBe('ob_child');
  });

  it('readOnly C1 reader + 其 start.lock：绑定当前 arm 时 quiesce 复用 arm 且 rotation 成功', async () => {
    const harness = await setup({ readerFloor: 'C1' });
    const external = await spawnExternalProcess();
    await enqueueParent(harness);
    await arm(harness);
    const now = harness.clock();
    const armRecord = await readJson(join(harness.home, 'outbox', 'rotation.armed'));
    await writeFile(join(harness.home, 'outbox', 'readers', 'reader_readonly.json'), JSON.stringify({
      version: 'C1',
      instanceId: 'reader_readonly',
      pid: external.pid,
      processStartTime: external.processStartTime,
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now + 60_000,
      readOnly: true,
      armId: armRecord.id,
      armGeneration: armRecord.generation,
      armExpiresAt: armRecord.expiresAt,
    }), { mode: 0o600 });
    await writeStartLock(harness.home, external.pid, now);

    const armed = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 });
    expect(armed).toMatchObject({ status: 'armed', reused: true });
    const rotated = await harness.outbox.rotateLineage(rotationInput(
      'ob_parent',
      'ob_child',
      harness.clock(),
    ));
    expect(rotated.child.id).toBe('ob_child');
    expect(await executableIds(harness.outbox)).toEqual(['ob_child']);
  });

  it('arm 过期后 stale readOnly heartbeat 身份失效：quiesce/rotation barrier 均阻止', async () => {
    const harness = await setup({ readerFloor: 'C1' });
    const external = await spawnExternalProcess();
    await enqueueParent(harness);
    const now = harness.clock();
    const oldArm = await harness.outbox.armRotation({
      readersStopped: true,
      now,
      ttlMs: 100,
    });
    const readerPath = join(harness.home, 'outbox', 'readers', 'reader_stale_readonly.json');
    await writeFile(readerPath, JSON.stringify({
      version: 'C1',
      instanceId: 'reader_stale_readonly',
      pid: external.pid,
      processStartTime: external.processStartTime,
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now + 60_000,
      readOnly: true,
      armId: oldArm.id,
      armGeneration: oldArm.generation,
      armExpiresAt: oldArm.expiresAt,
    }), { mode: 0o600 });
    harness.advance(101);
    const armExpired = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 });
    expect(armExpired).toMatchObject({
      status: 'blocked',
      code: 'rotation_readers_running',
      reason: 'c1_readers_running',
    });
    // 新 arm 与旧绑定不匹配：rotation barrier 仍把 stale readOnly 当 active 拒绝。
    await writeFile(join(harness.home, 'outbox', 'rotation.armed'), JSON.stringify({
      version: 1,
      id: 'arm_new_generation',
      generation: 1,
      armedAt: harness.clock(),
      expiresAt: harness.clock() + 600_000,
      readersStopped: true,
    }), { mode: 0o600 });
    await expect(harness.outbox.rotateLineage(rotationInput(
      'ob_parent',
      'ob_child',
      harness.clock(),
    ))).rejects.toMatchObject({ code: 'rotation_readers_running' });
  });

  it('arm 后新出现 pre-C1 reader 心跳：仍拒绝 rotation', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    const now = harness.clock();
    await writeFile(join(harness.home, 'outbox', 'readers', 'reader_pre_c1_after_arm.json'), JSON.stringify({
      version: 'pre-C1',
      instanceId: 'reader_pre_c1_after_arm',
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now + 60_000,
      readOnly: false,
    }), { mode: 0o600 });

    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now)))
      .rejects.toMatchObject({ code: 'rotation_blocked_reader_upgrade' });
    expect(await executableIds(harness.outbox)).toEqual(['ob_parent']);
  });

  it('自动 quiesce：最后检查时新出现 start.lock 阻止 arm', async () => {
    const harness = await setup({ readerFloor: 'C1' });
    const external = await spawnExternalProcess();
    await enqueueParent(harness);
    const originalListReaders = harness.outbox.listReaders.bind(harness.outbox);
    let listCalls = 0;
    harness.outbox.listReaders = async (...args) => {
      listCalls += 1;
      const readers = await originalListReaders(...args);
      // 第 2 次是持有 rotation lock 后的最终临界区检查；此后新出现的 start.lock
      // 必须被同一临界区再次扫描到并阻止写 arm。
      if (listCalls === 2) await writeStartLock(harness.home, external.pid, harness.clock());
      return readers;
    };

    const blocked = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 });
    expect(blocked).toMatchObject({
      status: 'blocked',
      code: 'rotation_blocked_reader_upgrade',
      reason: 'unattributed_lock',
      retryable: false,
    });
    await expect(readFile(join(harness.home, 'outbox', 'rotation.armed'), 'utf-8')).rejects.toThrow();
    expect(listCalls).toBeGreaterThanOrEqual(2);
  });

  it('自动 quiesce：readerFloor 未达到 C1 时 blocked，不写 arm', async () => {
    const harness = await setup();
    await enqueueParent(harness);

    const blocked = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 });
    expect(blocked).toMatchObject({
      status: 'blocked',
      code: 'rotation_blocked_reader_upgrade',
      reason: 'release_gate_not_c1',
      retryable: true,
      blockers: [expect.objectContaining({ kind: 'release_gate' })],
    });
    await expect(readFile(join(harness.home, 'outbox', 'rotation.armed'), 'utf-8')).rejects.toThrow();
    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock())))
      .rejects.toMatchObject({ code: 'rotation_blocked_reader_upgrade' });
  });

  it('自动 quiesce：self reader / self lock 返回 external-controller 明确 blocked', async () => {
    const harness = await setup({ readerFloor: 'C1' });
    await enqueueParent(harness);
    const now = harness.clock();
    const readerPath = join(harness.home, 'outbox', 'readers', 'reader_self.json');
    await writeFile(readerPath, JSON.stringify({
      version: 'C1',
      instanceId: 'reader_self',
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now + 60_000,
      readOnly: true,
    }), { mode: 0o600 });
    const selfReader = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 });
    expect(selfReader).toMatchObject({
      status: 'blocked',
      code: 'rotation_blocked_reader_upgrade',
      reason: 'external_controller_required',
      retryable: false,
      blockers: [expect.objectContaining({ kind: 'self_reader', pid: process.pid })],
    });
    await expect(readFile(join(harness.home, 'outbox', 'rotation.armed'), 'utf-8')).rejects.toThrow();
    await rm(readerPath, { force: true });

    await writeStartLock(harness.home, process.pid, now);
    const selfLock = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 });
    expect(selfLock).toMatchObject({
      status: 'blocked',
      code: 'rotation_blocked_reader_upgrade',
      reason: 'self_lock_active',
      retryable: false,
      blockers: [expect.objectContaining({ kind: 'self_lock', pid: process.pid })],
    });
  });

  it('自动 quiesce：parent replay lease live 时不 arm；lease 过期后可 arm', async () => {
    const harness = await setup({ readerFloor: 'C1' });
    await enqueueParent(harness);
    const now = harness.clock();
    expect(await harness.outbox.acquireReplayLease('ob_parent', { now, leaseMs: 60_000 }))
      .toMatchObject({ state: 'acquired' });

    const blocked = await harness.outbox.quiesceReadersAndArmRotation({
      parentId: 'ob_parent',
      timeoutMs: 0,
    });
    expect(blocked).toMatchObject({
      status: 'blocked',
      code: 'rotation_readers_running',
      reason: 'parent_replay_lease_active',
      retryable: true,
      blockers: [expect.objectContaining({ kind: 'parent_replay_lease' })],
    });
    await expect(readFile(join(harness.home, 'outbox', 'rotation.armed'), 'utf-8')).rejects.toThrow();

    harness.advance(60_001);
    expect(await harness.outbox.quiesceReadersAndArmRotation({
      parentId: 'ob_parent',
      timeoutMs: 0,
    })).toMatchObject({ status: 'armed', reused: false });
  });

  it('自动 quiesce：C1 reader/start.lock 消失后自动 arm，无需 --readers-stopped', async () => {
    let cleaned = false;
    let sleepHome = '';
    const external = await spawnExternalProcess();
    const readerPath = (home: string) => join(home, 'outbox', 'readers', 'reader_auto.json');
    const harness = await setup({
      readerFloor: 'C1',
      onSleep: async () => {
        if (cleaned) return;
        cleaned = true;
        await rm(readerPath(sleepHome), { force: true });
        await rm(join(sleepHome, 'start.lock'), { force: true });
      },
    });
    sleepHome = harness.home;
    await enqueueParent(harness);
    const now = harness.clock();
    await writeFile(readerPath(harness.home), JSON.stringify({
      version: 'C1',
      instanceId: 'reader_auto',
      pid: external.pid,
      processStartTime: external.processStartTime,
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now + 60_000,
      readOnly: false,
    }), { mode: 0o600 });
    await writeStartLock(harness.home, external.pid, now);

    const result = await harness.outbox.quiesceReadersAndArmRotation({
      timeoutMs: 5_000,
      pollIntervalMs: 100,
    });
    expect(result).toMatchObject({ status: 'armed', reused: false });
    expect(await harness.outbox.rotationStatus(harness.clock())).toMatchObject({ armed: true });
    expect(await readJson(join(harness.home, 'outbox', 'rotation.armed')))
      .toMatchObject({ readersStopped: true });

    const rotated = await harness.outbox.rotateLineage(rotationInput(
      'ob_parent',
      'ob_child',
      harness.clock(),
    ));
    expect(rotated.child.id).toBe('ob_child');
    expect(await executableIds(harness.outbox)).toEqual(['ob_child']);
  });

  it('自动 quiesce：pre-C1 reader 心跳无法证明停止时返回 blocked，不写 arm', async () => {
    const harness = await setup({ readerFloor: 'C1' });
    const external = await spawnExternalProcess();
    await enqueueParent(harness);
    const now = harness.clock();
    await writeFile(join(harness.home, 'outbox', 'readers', 'reader_legacy.json'), JSON.stringify({
      version: 'pre-C1',
      instanceId: 'reader_legacy',
      pid: external.pid,
      processStartTime: external.processStartTime,
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now + 60_000,
      readOnly: false,
    }), { mode: 0o600 });

    const result = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 5_000 });
    expect(result).toMatchObject({
      status: 'blocked',
      code: 'rotation_blocked_reader_upgrade',
      reason: 'pre_c1_reader',
      retryable: false,
      blockers: [expect.objectContaining({ kind: 'pre_c1_reader', pid: external.pid })],
    });
    await expect(readFile(join(harness.home, 'outbox', 'rotation.armed'), 'utf-8')).rejects.toThrow();
    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now)))
      .rejects.toMatchObject({ code: 'rotation_blocked_reader_upgrade' });
  });

  it('自动 quiesce：无法归属到 C1 reader 的存活 start.lock 等待超时后明确 blocked', async () => {
    const harness = await setup({ readerFloor: 'C1' });
    const external = await spawnExternalProcess();
    await enqueueParent(harness);
    const now = harness.clock();
    await writeStartLock(harness.home, external.pid, now);

    const blocked = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 });
    expect(blocked).toMatchObject({
      status: 'blocked',
      code: 'rotation_blocked_reader_upgrade',
      reason: 'unattributed_lock',
      retryable: false,
      blockers: [expect.objectContaining({ kind: 'start_lock', pid: external.pid })],
    });
    await expect(readFile(join(harness.home, 'outbox', 'rotation.armed'), 'utf-8')).rejects.toThrow();

    await rm(join(harness.home, 'start.lock'), { force: true });
    const armed = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 });
    expect(armed).toMatchObject({ status: 'armed', reused: false });
  });

  it('自动 quiesce：无归属 start.lock 在等待窗口内释放后自动 arm', async () => {
    let cleaned = false;
    let sleepHome = '';
    const external = await spawnExternalProcess();
    const harness = await setup({
      readerFloor: 'C1',
      onSleep: async () => {
        if (cleaned) return;
        cleaned = true;
        await rm(join(sleepHome, 'start.lock'), { force: true });
      },
    });
    sleepHome = harness.home;
    await writeStartLock(harness.home, external.pid, harness.clock());

    const armed = await harness.outbox.quiesceReadersAndArmRotation({
      timeoutMs: 5_000,
      pollIntervalMs: 100,
    });
    expect(armed).toMatchObject({ status: 'armed', reused: false });
    expect(await readJson(join(harness.home, 'outbox', 'rotation.armed')))
      .toMatchObject({ readersStopped: true });
  });

  it('自动 quiesce：非 readOnly C1 reader + 其 start.lock 阻止 arm', async () => {
    const harness = await setup({ readerFloor: 'C1' });
    const external = await spawnExternalProcess();
    await enqueueParent(harness);
    const now = harness.clock();
    const readerPath = join(harness.home, 'outbox', 'readers', 'reader_active_lock.json');
    await writeFile(readerPath, JSON.stringify({
      version: 'C1',
      instanceId: 'reader_active_lock',
      pid: external.pid,
      processStartTime: external.processStartTime,
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now + 60_000,
      readOnly: false,
    }), { mode: 0o600 });
    await writeStartLock(harness.home, external.pid, now);

    const blocked = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 });
    expect(blocked).toMatchObject({
      status: 'blocked',
      code: 'rotation_readers_running',
      retryable: true,
    });
    await expect(readFile(join(harness.home, 'outbox', 'rotation.armed'), 'utf-8')).rejects.toThrow();

    await rm(readerPath, { force: true });
    await rm(join(harness.home, 'start.lock'), { force: true });
    expect(await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 }))
      .toMatchObject({ status: 'armed', reused: false });
  });

  it('自动 quiesce：C1 reader 仍存活时等待超时 blocked；rotation.lock 也不会被绕过', async () => {
    const harness = await setup({ readerFloor: 'C1' });
    const external = await spawnExternalProcess();
    await enqueueParent(harness);
    const now = harness.clock();
    await writeFile(join(harness.home, 'outbox', 'readers', 'reader_live.json'), JSON.stringify({
      version: 'C1',
      instanceId: 'reader_live',
      pid: external.pid,
      processStartTime: external.processStartTime,
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now - 1,
      readOnly: false,
    }), { mode: 0o600 });

    // lease 已过期但 PID+startTime 仍匹配：绝不能被当作已停止。
    const blocked = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 });
    expect(blocked).toMatchObject({
      status: 'blocked',
      code: 'rotation_readers_running',
      reason: 'c1_readers_running',
      retryable: true,
    });
    await expect(readFile(join(harness.home, 'outbox', 'rotation.armed'), 'utf-8')).rejects.toThrow();

    await rm(join(harness.home, 'outbox', 'readers', 'reader_live.json'), { force: true });
    await writeFile(join(harness.home, 'outbox', 'rotation.lock'), JSON.stringify({
      version: 1,
      owner: 'other-rotation',
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
      acquiredAt: now,
      leaseUntil: now + 60_000,
      heartbeatAt: now,
      kind: 'mutation',
    }), { mode: 0o600 });
    const lockBlocked = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 });
    expect(lockBlocked).toMatchObject({
      status: 'blocked',
      code: 'rotation_lock_held',
      reason: 'rotation_lock_held',
      retryable: true,
    });
    await rm(join(harness.home, 'outbox', 'rotation.lock'), { force: true });
    expect(await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 }))
      .toMatchObject({ status: 'armed', reused: false });
  });

  it('possibleCommit 粘滞：body-change rotation 与 replacement 均拒绝；manual resolve 后放行', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    expect(await harness.outbox.completeReplay('ob_parent', {
      outcome: 'retry',
      now: harness.clock(),
      error: 'timeout',
      failure: {
        code: 'timeout',
        message: 'timeout',
        at: harness.clock(),
        retryable: true,
        disposition: 'ambiguous',
        stage: 'replay',
        possibleCommit: true,
      },
    })).toBe('retry');
    const latched = await harness.outbox.get('ob_parent');
    expect(latched?.ambiguousUnresolved).toMatchObject({ code: 'timeout', possibleCommit: true });
    await arm(harness);

    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock())))
      .rejects.toMatchObject({ code: 'rebuild_blocked_ambiguous' });
    await expect(harness.outbox.replaceWithRetryChild('ob_parent', {
      id: 'ob_replacement',
      requestId: 'req_replacement',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 3 },
    }, {
      error: 'validation_failed',
      failure: {
        code: 'validation_failed',
        message: 'permanent',
        at: harness.clock(),
        retryable: false,
        disposition: 'permanent',
        stage: 'settle',
      },
    })).rejects.toMatchObject({ code: 'rebuild_blocked_ambiguous' });
    // pending 不丢。
    expect(await executableIds(harness.outbox)).toEqual(['ob_parent']);

    const resolved = await harness.outbox.resolveAmbiguousNotCommitted('ob_parent', { now: harness.clock() });
    expect(resolved?.ambiguousUnresolved).toBeUndefined();
    const result = await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock()));
    expect(result.child.id).toBe('ob_child');
    expect(await executableIds(harness.outbox)).toEqual(['ob_child']);
  });
});

describe('C1.1 lineage normalization / rollback compatibility / reuse tuple', () => {
  async function writeLegacyItem(
    harness: RotationHarness,
    dir: 'active' | 'dead' | 'replaced',
    item: Record<string, unknown>,
  ): Promise<void> {
    const root = dir === 'active'
      ? harness.outbox.root
      : dir === 'dead' ? harness.outbox.deadRoot : harness.outbox.replacedRoot;
    await writeFile(join(root, `${String(item.id)}.json`), JSON.stringify(item), { mode: 0o600 });
  }

  function legacyBase(
    harness: RotationHarness,
    id: string,
    overrides: Record<string, unknown>,
  ): Record<string, unknown> {
    return {
      version: 1,
      id,
      requestId: `req_${id}`,
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: harness.clock() - 10_000,
      expiresAt: harness.clock() + 600_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      ...overrides,
    };
  }

  async function writeLegacyAutoChain(
    harness: RotationHarness,
    rootId: string,
    steps: number,
  ): Promise<string> {
    let parentId: string | null = null;
    let lastId = rootId;
    for (let depth = 0; depth <= steps; depth += 1) {
      const id = depth === 0 ? rootId : `${rootId}_${depth}`;
      const state = depth === steps ? 'active' : (depth === 0 ? 'dead' : 'dead');
      const dir = depth === steps ? 'active' : 'dead';
      await writeLegacyItem(harness, dir, legacyBase(harness, id, {
        body: { kind: 'context_checkpoint', expectedRevision: depth + 1 },
        lineageRootId: rootId,
        // 旧 58cb9910 自动拆批错误递增 generation；splitDepth 缺省。
        generation: depth,
        parentId,
        state,
        ...(parentId ? { meta: { replacementOf: parentId } } : {}),
      }));
      parentId = id;
      lastId = id;
    }
    return lastId;
  }

  it('旧 5 次自动拆批 normalize 后 generation=0/splitDepth=5；首次手动 rotation 得 generation=1 不 dead', async () => {
    const harness = await setup();
    const leafId = await writeLegacyAutoChain(harness, 'ob_legacy_root', 5);
    const report = await harness.outbox.normalizeLineages({ now: harness.clock() });
    expect(report.blocked).toBe(0);
    expect(report.normalized).toBeGreaterThan(0);

    expect(await harness.outbox.get(leafId)).toMatchObject({
      generation: 0,
      splitDepth: 5,
      lineageRootId: 'ob_legacy_root',
      parentId: 'ob_legacy_root_4',
    });
    expect(await harness.outbox.getDead('ob_legacy_root')).toMatchObject({
      generation: 0,
      splitDepth: 0,
    });
    expect(await harness.outbox.getDead('ob_legacy_root_4')).toMatchObject({
      generation: 0,
      splitDepth: 4,
    });

    // 幂等：再次 normalize 不产生字段变化/写入。
    const second = await harness.outbox.normalizeLineages({ now: harness.clock() });
    expect(second).toMatchObject({ normalized: 0, blocked: 0, errors: [] });

    await arm(harness);
    const rotated = await harness.outbox.rotateLineage(rotationInput(
      leafId,
      'ob_legacy_manual_child',
      harness.clock(),
      { kind: 'context_checkpoint', expectedRevision: 9 },
    ));
    expect(rotated.child).toMatchObject({
      id: 'ob_legacy_manual_child',
      generation: 1,
      splitDepth: 5,
      parentId: leafId,
      state: 'active',
    });
    expect(await harness.outbox.getDead(leafId)).toBeNull();
  });

  it('旧 6 次自动拆批 normalize 后 generation=0/splitDepth=6', async () => {
    const harness = await setup();
    const leafId = await writeLegacyAutoChain(harness, 'ob_legacy6_root', 6);
    const report = await harness.outbox.normalizeLineages({ now: harness.clock() });
    expect(report.blocked).toBe(0);
    expect(await harness.outbox.get(leafId)).toMatchObject({
      generation: 0,
      splitDepth: 6,
      parentId: 'ob_legacy6_root_5',
    });
  });

  it('mixed 自动拆批/手动 rotation 链按真实 edge 重算 generation/splitDepth', async () => {
    const harness = await setup();
    const now = harness.clock();
    await writeLegacyItem(harness, 'dead', legacyBase(harness, 'ob_mix_root', {
      lineageRootId: 'ob_mix_root', generation: 0, parentId: null, state: 'dead',
    }));
    await writeLegacyItem(harness, 'replaced', legacyBase(harness, 'ob_mix_auto1', {
      lineageRootId: 'ob_mix_root', generation: 1, parentId: 'ob_mix_root',
      meta: { replacementOf: 'ob_mix_root' }, state: 'replaced', replacedBy: 'ob_mix_rot',
    }));
    await writeLegacyItem(harness, 'dead', legacyBase(harness, 'ob_mix_rot', {
      lineageRootId: 'ob_mix_root', generation: 2, parentId: 'ob_mix_auto1', state: 'dead',
    }));
    await writeLegacyItem(harness, 'active', legacyBase(harness, 'ob_mix_auto2', {
      lineageRootId: 'ob_mix_root', generation: 3, parentId: 'ob_mix_rot',
      meta: { replacementOf: 'ob_mix_rot' }, state: 'active', createdAt: now + 1,
    }));

    const report = await harness.outbox.normalizeLineages({ now });
    expect(report.blocked).toBe(0);
    expect(await harness.outbox.get('ob_mix_auto2')).toMatchObject({
      generation: 1,
      splitDepth: 2,
    });
    const replaced = await readJson(join(harness.outbox.replacedRoot, 'ob_mix_auto1.json'));
    expect(replaced).toMatchObject({ generation: 0, splitDepth: 1 });
  });

  it('无法判定 edge 类型时 fail closed：写 marker 并阻止 rotation', async () => {
    const harness = await setup();
    await writeLegacyItem(harness, 'active', legacyBase(harness, 'ob_bad_root', {
      lineageRootId: 'ob_bad_root', generation: 0, parentId: null, state: 'active',
    }));
    await writeLegacyItem(harness, 'active', legacyBase(harness, 'ob_bad_child', {
      lineageRootId: 'ob_bad_root', generation: 1, parentId: 'ob_bad_root', state: 'active',
    }));
    const report = await harness.outbox.normalizeLineages({ now: harness.clock() });
    expect(report.blocked).toBe(1);
    expect(report.errors[0]).toMatchObject({ lineageRootId: 'ob_bad_root' });
    expect((await harness.outbox.get('ob_bad_root'))?.meta?.lineageNormalizationError)
      .toEqual(expect.any(String));
    await arm(harness);
    await expect(harness.outbox.rotateLineage(rotationInput(
      'ob_bad_child',
      'ob_bad_next',
      harness.clock(),
    ))).rejects.toMatchObject({ code: 'lineage_normalization_blocked' });
    expect(await harness.outbox.get('ob_bad_child')).not.toBeNull();
  });

  it('自动 child.createdAt 严格大于 parent，expiresAt 保持原基准；旧 comparator 仍保留 child', async () => {
    const harness = await setup();
    const createdAt = harness.clock() - 1_000;
    const expiresAt = harness.clock() + 100_000;
    await harness.outbox.enqueue({
      id: 'ob_created_root',
      requestId: 'req_created_root',
      endpoint: '/internal-object',
      createdAt,
      expiresAt,
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
    });
    let parentId = 'ob_created_root';
    let previousCreatedAt = createdAt;
    for (let depth = 1; depth <= 3; depth += 1) {
      const parent = await harness.outbox.get(parentId);
      const childId = `ob_created_${depth}`;
      const result = await harness.outbox.replaceWithRetryChild(parentId, {
        id: childId,
        requestId: `req_created_${depth}`,
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: depth + 1 },
        expiresAt,
      }, {
        error: 'validation_failed',
        failure: {
          code: 'validation_failed',
          message: 'permanent',
          at: harness.clock(),
          retryable: false,
          disposition: 'permanent',
          stage: 'settle',
        },
      });
      expect(result.child?.createdAt).toBeGreaterThan(previousCreatedAt);
      expect(result.child?.createdAt).toBeGreaterThan(parent!.createdAt);
      expect(result.child?.expiresAt).toBe(expiresAt);
      // 模拟回滚 58cb9910 的 comparator：同 generation 时按 createdAt 保留较新项。
      const oldWinner = [parent!, result.child!].sort((a, b) => (
        (b.generation ?? 0) - (a.generation ?? 0)
        || b.createdAt - a.createdAt
        || a.id.localeCompare(b.id)
      ))[0]!;
      expect(oldWinner.id).toBe(childId);
      previousCreatedAt = result.child!.createdAt;
      parentId = childId;
    }
  });

  it('replaceWithRetryChild reuse 校验完整 lineage tuple；旧 generation child 先 normalize 后复用', async () => {
    const harness = await setup();
    const createdAt = harness.clock() - 100;
    const expiresAt = harness.clock() + 60_000;
    await harness.outbox.enqueue({
      id: 'ob_tuple_parent',
      requestId: 'req_tuple_parent',
      endpoint: '/internal-object',
      createdAt,
      expiresAt,
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
    });
    // 先完成基线 normalize，使后续错误 child 直接走 tuple 比较而不是重复触发迁移。
    await harness.outbox.normalizeLineages({ now: harness.clock() });
    const failure = {
      code: 'validation_failed',
      message: 'permanent',
      at: harness.clock(),
      retryable: false,
      disposition: 'permanent' as const,
      stage: 'settle',
    };
    const inputBase = {
      requestId: 'req_tuple_child',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      expiresAt,
    };
    const expectedChild = {
      ...legacyBase(harness, 'ob_tuple_child', {
        requestId: 'req_tuple_child',
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 2 },
        createdAt: createdAt + 1,
        expiresAt,
        lineageRootId: 'ob_tuple_parent',
        generation: 0,
        splitDepth: 1,
        parentId: 'ob_tuple_parent',
        state: 'active',
        meta: { replacementOf: 'ob_tuple_parent' },
      }),
    };
    for (const mutation of [
      { lineageRootId: 'ob_wrong_root' },
      { parentId: 'ob_wrong_parent' },
      { generation: 4 },
      { splitDepth: 9 },
      { createdAt: createdAt },
    ]) {
      await writeFile(join(harness.outbox.root, 'ob_tuple_child.json'), JSON.stringify({
        ...expectedChild,
        ...mutation,
      }), { mode: 0o600 });
      await expect(harness.outbox.replaceWithRetryChild('ob_tuple_parent', {
        ...inputBase,
        id: 'ob_tuple_child',
      }, { error: 'validation_failed', failure }))
        .rejects.toMatchObject({ code: 'outbox_conflict' });
      expect(await harness.outbox.get('ob_tuple_parent')).not.toBeNull();
      expect(await harness.outbox.getDead('ob_tuple_parent')).toBeNull();
    }

    // 旧 58cb9910 crash child：generation=1 且无 splitDepth；normalize 后应正确复用。
    await writeFile(join(harness.outbox.root, 'ob_tuple_child.json'), JSON.stringify({
      ...expectedChild,
      generation: 1,
      splitDepth: undefined,
    }), { mode: 0o600 });
    // 显式触发旧数据 normalize，再进入 reuse 比较。
    await harness.outbox.normalizeLineages({ now: harness.clock() });
    const reused = await harness.outbox.replaceWithRetryChild('ob_tuple_parent', {
      ...inputBase,
      id: 'ob_tuple_child',
    }, { error: 'validation_failed', failure });
    expect(reused).toMatchObject({ outcome: 'dead', duplicate: true, child: { id: 'ob_tuple_child' } });
    expect(await harness.outbox.get('ob_tuple_child')).toMatchObject({
      generation: 0,
      splitDepth: 1,
      parentId: 'ob_tuple_parent',
    });
    expect(await harness.outbox.get('ob_tuple_parent')).toBeNull();
  });

  it('enqueue 拒绝重建 replaced/dead lineage 父项；无 lineage 的简单 dead 仍允许同 id 重入队', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock()));
    await expect(harness.outbox.enqueue({
      id: 'ob_parent',
      requestId: 'req_recreate_replaced',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
    })).rejects.toMatchObject({ code: 'outbox_conflict' });

    await enqueueParent(harness, 'ob_dead_parent');
    await harness.outbox.replaceWithRetryChild('ob_dead_parent', {
      id: 'ob_dead_child',
      requestId: 'req_dead_child',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
    }, {
      error: 'validation_failed',
      failure: {
        code: 'validation_failed',
        message: 'permanent',
        at: harness.clock(),
        retryable: false,
        disposition: 'permanent',
        stage: 'settle',
      },
    });
    await expect(harness.outbox.enqueue({
      id: 'ob_dead_parent',
      requestId: 'req_recreate_dead',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
    })).rejects.toMatchObject({ code: 'outbox_conflict' });

    await harness.outbox.enqueue({
      id: 'ob_simple_dead',
      requestId: 'req_simple_dead',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
    });
    expect(await harness.outbox.deadLetter('ob_simple_dead', 'validation_failed')).toBe(true);
    await expect(harness.outbox.enqueue({
      id: 'ob_simple_dead',
      requestId: 'req_simple_dead',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
    })).resolves.toMatchObject({ duplicate: false, item: { id: 'ob_simple_dead', state: 'active' } });
  });

  it('rotation 后旧 parent：active 写入口不重建/不改写父项，acquire 返回 blocked', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    const now = harness.clock();
    const rotated = await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now));
    expect(rotated.child.id).toBe('ob_child');

    expect(await harness.outbox.acquireReplayLease('ob_parent', { now })).toMatchObject({ state: 'blocked' });
    expect(await harness.outbox.renewReplayLease('ob_parent', { owner: 'old', now })).toBe(false);
    expect(await harness.outbox.recordAttempt('ob_parent', { error: 'x' })).toBeNull();
    expect(await harness.outbox.markCommitted('ob_parent', {
      records: [{ id: 'rec_after_rotation' }],
    })).toBe(false);
    expect(await harness.outbox.linkExtraction('ob_parent', 'ext_after_rotation')).toBe(false);
    expect(await harness.outbox.deadLetter('ob_parent', 'x')).toBe(false);
    expect(await harness.outbox.markNeedsFinalize('ob_parent', true, { outcome: 'dead' })).toBeNull();
    expect(await harness.outbox.clearFinalizeMarker('ob_parent')).toBe(true);
    expect(await harness.outbox.completeReplay('ob_parent', {
      outcome: 'retry',
      owner: 'old',
      now,
    })).toBe('skipped');

    expect(await harness.outbox.get('ob_parent')).toBeNull();
    expect(await harness.outbox.getDead('ob_parent')).toBeNull();
    expect(await harness.outbox.get('ob_child')).not.toBeNull();
    expect(await executableIds(harness.outbox)).toEqual(['ob_child']);
    expect(await readJson(join(harness.home, 'outbox', 'replaced', 'ob_parent.json')))
      .toMatchObject({ state: 'replaced', replacedBy: 'ob_child' });
  });

  it('rotation 幂等 replaced.replacedBy 路径校验完整 tuple/definition：篡改或不同 input 拒绝返回', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    const input = rotationInput('ob_parent', 'ob_child', harness.clock());
    const rotated = await harness.outbox.rotateLineage(input);
    expect(rotated.child.id).toBe('ob_child');
    // 同一 input 完整 definition/tuple 幂等返回现有 child。
    expect((await harness.outbox.rotateLineage(input)).child.id).toBe('ob_child');
    // 新 request/body 冒充旧 rotation：绝不返回旧 child。
    await expect(harness.outbox.rotateLineage({
      ...input,
      requestId: 'req_different',
    })).rejects.toMatchObject({ code: 'rotation_conflict' });
    await expect(harness.outbox.rotateLineage({
      ...input,
      body: { kind: 'context_checkpoint', expectedRevision: 99 },
    })).rejects.toMatchObject({ code: 'rotation_conflict' });
    await expect(harness.outbox.rotateLineage({
      ...input,
      childId: 'ob_other_child',
    })).rejects.toMatchObject({ code: 'rotation_conflict' });
    const childPath = join(harness.outbox.root, 'ob_child.json');
    const child = await readJson(childPath);
    await writeFile(childPath, JSON.stringify({ ...child, parentId: 'ob_wrong_parent' }), { mode: 0o600 });
    await expect(harness.outbox.rotateLineage(input))
      .rejects.toMatchObject({ code: 'rotation_conflict' });
  });

  it.each<OutboxReplacementPhase>([
    'before-intent',
    'intent-prepared',
    'parent-retired',
    'child-written',
    'parent-dead',
    'pending-cleared',
  ])('replaceWithRetryChild 六阶段崩溃 %s：active root 至多一个 leaf，recovery 幂等', async (phase) => {
    let crashPhase: OutboxReplacementPhase | null = phase;
    const harness = await setup({
      replacementFault: (current) => {
        if (crashPhase === current) throw new Error(`injected replacement crash at ${current}`);
      },
    });
    await enqueueParent(harness);
    const failure = {
      code: 'validation_failed',
      message: 'permanent',
      at: harness.clock(),
      retryable: false,
      disposition: 'permanent' as const,
      stage: 'settle',
    };
    await expect(harness.outbox.replaceWithRetryChild('ob_parent', {
      id: 'ob_crash_child',
      requestId: 'req_crash_child',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      expiresAt: harness.clock() + 60_000,
    }, { error: 'validation_failed', failure })).rejects.toThrow(/injected replacement crash/);
    expect((await oldReaderScan(harness.outbox)).length).toBeLessThanOrEqual(1);

    crashPhase = null;
    const restarted = new BoundedOutbox({
      root: join(harness.home, 'outbox'),
      deadRoot: join(harness.home, 'outbox', 'dead'),
      now: harness.clock,
      readerFloor: null,
    });
    await restarted.init();
    await restarted.recoverRotations({ now: harness.clock() });
    const active = await oldReaderScan(restarted);
    expect(active.length).toBe(1);
    if (phase === 'before-intent') {
      expect(active).toEqual(['ob_parent']);
      expect(await restarted.getDead('ob_parent')).toBeNull();
      await expect(readFile(join(harness.home, 'outbox', 'pending-replacements', 'ob_parent.json'), 'utf-8'))
        .rejects.toThrow();
    } else {
      expect(active).toEqual(['ob_crash_child']);
      expect(await restarted.get('ob_parent')).toBeNull();
      expect(await restarted.getDead('ob_parent')).toMatchObject({
        error: 'validation_failed',
        state: 'dead',
      });
      await expect(readFile(join(harness.home, 'outbox', 'pending-replacements', 'ob_parent.json'), 'utf-8'))
        .rejects.toThrow();
    }
    // recovery 幂等：再次 recovery 不产生第二个 leaf。
    await restarted.recoverRotations({ now: harness.clock() });
    expect(await oldReaderScan(restarted)).toEqual(active);
  });

  it('normalize 只读投影不写盘；active+dead 同 ID fail closed 不跨状态覆盖', async () => {
    const harness = await setup();
    const now = harness.clock();
    const project = await import('../../src/sidecar/local-layer.js');
    // 旧 legacy active/dead 同 id：投影/持久化均 fail closed，保留各自状态与审计。
    await writeLegacyItem(harness, 'active', legacyBase(harness, 'ob_dup', {
      lineageRootId: 'ob_dup', generation: 0, parentId: null, state: 'active',
    }));
    await writeLegacyItem(harness, 'dead', legacyBase(harness, 'ob_dup', {
      lineageRootId: 'ob_dup', generation: 2, parentId: null, state: 'dead',
      error: 'validation_failed', deadAt: now,
    }));
    const projection = project.projectOutboxLineages([
      ...await harness.outbox.list(),
      ...await harness.outbox.listDead(),
    ]);
    expect(projection.get('ob_dup')?.normalizationError).toEqual(expect.any(String));
    const report = await harness.outbox.normalizeLineages({ now });
    expect(report.blocked).toBe(1);
    expect(await harness.outbox.get('ob_dup')).toMatchObject({
      state: 'active',
      generation: 0,
      meta: { lineageNormalizationError: expect.any(String) },
    });
    expect(await harness.outbox.getDead('ob_dup')).toMatchObject({
      state: 'dead',
      error: 'validation_failed',
      generation: 2,
      meta: { lineageNormalizationError: expect.any(String) },
    });
  });

  it('reset 字段仅对真实 reset root 生效；manual/自动后代剥离且 generation cap 不被绕过', async () => {
    const harness = await setup();
    const now = harness.clock();
    // parent replacedBy child -> rotation edge；child 继承的 reset 字段必须剥离并重新计代。
    await writeLegacyItem(harness, 'replaced', legacyBase(harness, 'ob_reset_root', {
      lineageRootId: 'ob_reset_root', generation: 0, parentId: null, state: 'replaced',
      splitDepth: 2, replacedBy: 'ob_reset_child',
      meta: { lineageResetAt: now - 1_000, lineageResetFromGeneration: 5 },
    }));
    await writeLegacyItem(harness, 'active', legacyBase(harness, 'ob_reset_child', {
      lineageRootId: 'ob_reset_root', generation: 0, parentId: 'ob_reset_root', state: 'active',
      splitDepth: 2,
      meta: { lineageResetAt: now - 1_000, lineageResetFromGeneration: 5 },
    }));
    const report = await harness.outbox.normalizeLineages({ now });
    expect(report.blocked).toBe(0);
    const child = await harness.outbox.get('ob_reset_child');
    expect(child).toMatchObject({ generation: 1, splitDepth: 2 });
    expect(child?.meta?.lineageResetAt).toBeUndefined();
    // 继续 rotate 到 generation 5 允许，5->6 仍 rebuild_generation_exhausted。
    let leafId = 'ob_reset_child';
    for (let nextGen = 2; nextGen <= 5; nextGen += 1) {
      await arm(harness);
      const result = await harness.outbox.rotateLineage(rotationInput(
        leafId,
        `ob_reset_gen_${nextGen}`,
        harness.clock(),
      ));
      expect(result.child).toMatchObject({ generation: nextGen, splitDepth: 2 });
      expect(result.child.meta?.lineageResetAt).toBeUndefined();
      leafId = result.child.id;
    }
    await arm(harness);
    await expect(harness.outbox.rotateLineage(rotationInput(
      leafId,
      'ob_reset_gen_6',
      harness.clock(),
    ))).rejects.toMatchObject({ code: 'rebuild_generation_exhausted' });
  });

  it('accepted rotationIntent.child 随 parent normalize 同步 rebase generation/splitDepth', async () => {
    const harness = await setup();
    const now = harness.clock();
    // 旧自动拆批 parent gen2（实际应 gen0/split1），带 accepted rotation intent 的旧 child。
    const legacyChild = legacyBase(harness, 'ob_rebase_child', {
      lineageRootId: 'ob_intent_root', generation: 3, parentId: 'ob_intent_parent',
      state: 'active', splitDepth: 2,
    });
    const parentPath = join(harness.outbox.root, 'ob_intent_parent.json');
    await writeLegacyItem(harness, 'active', legacyBase(harness, 'ob_intent_parent', {
      lineageRootId: 'ob_intent_root', generation: 2,
      parentId: 'ob_intent_root', state: 'active',
      meta: { replacementOf: 'ob_intent_root' },
      rotationIntent: {
        version: 1,
        accepted: true,
        reason: 'body_change',
        createdAt: now,
        owner: 'old',
        parentId: 'ob_intent_parent',
        lineageRootId: 'ob_intent_root',
        generation: 3,
        child: legacyChild,
        childBodyHash: outboxBodyHash(legacyChild.body),
        childRequestId: legacyChild.requestId,
      },
    }));
    await writeLegacyItem(harness, 'dead', legacyBase(harness, 'ob_intent_root', {
      lineageRootId: 'ob_intent_root', generation: 0, parentId: null, state: 'dead',
    }));
    // 仅 parent 缺 splitDepth 触发 normalize；它必须把 embedded child 从 gen3 rebase 到 gen1。
    const report = await harness.outbox.normalizeLineages({ now });
    expect(report.blocked).toBe(0);
    const normalized = await readJson(parentPath);
    expect(normalized).toMatchObject({ generation: 0, splitDepth: 1 });
    expect(normalized.rotationIntent.generation).toBe(1);
    expect(normalized.rotationIntent.child).toMatchObject({
      generation: 1,
      splitDepth: 1,
      parentId: 'ob_intent_parent',
    });
  });
});


describe('C1.1 final review：58cb 兼容 / normalize fail-closed / lease 冲突 / restore no-clobber', () => {
  async function writeLegacyLock(
    home: string,
    lineageRootId: string,
    now: number,
  ): Promise<string> {
    const dir = join(home, 'outbox', 'locks', 'lineage');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, lineageLockName(lineageRootId));
    await writeFile(path, JSON.stringify({
      version: 1,
      owner: 'held-lineage-lock',
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
      acquiredAt: now,
      leaseUntil: now + 30_000,
      heartbeatAt: now,
      kind: 'lineage',
      lineageRootId,
    }), { mode: 0o600 });
    return path;
  }

  function legacyOutboxItem(
    harness: RotationHarness,
    id: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      version: 1,
      id,
      requestId: `req_${id}`,
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: harness.clock() - 10_000,
      expiresAt: harness.clock() + 600_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      ...overrides,
    };
  }

  it('真实 58cb child.createdAt==parent：replaceWithRetryChild 先 normalize 严格递增并幂等复用', async () => {
    const harness = await setup();
    const now = harness.clock();
    const createdAt = now - 5_000;
    const expiresAt = now + 60_000;
    await harness.outbox.enqueue({
      id: 'ob_58cb_parent',
      requestId: 'req_58cb_parent',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt,
      expiresAt,
    });
    const legacyChild = legacyOutboxItem(harness, 'ob_58cb_child', {
      requestId: 'req_58cb_child',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      createdAt,
      expiresAt,
      lineageRootId: 'ob_58cb_parent',
      generation: 1,
      parentId: 'ob_58cb_parent',
      state: 'active',
      meta: { replacementOf: 'ob_58cb_parent' },
    });
    await writeFile(
      join(harness.outbox.root, 'ob_58cb_child.json'),
      JSON.stringify(legacyChild),
      { mode: 0o600 },
    );
    const failure = {
      code: 'validation_failed',
      message: 'permanent',
      at: now,
      retryable: false,
      disposition: 'permanent' as const,
      stage: 'settle',
    };
    const result = await harness.outbox.replaceWithRetryChild('ob_58cb_parent', {
      id: 'ob_58cb_child',
      requestId: 'req_58cb_child',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      expiresAt,
    }, { error: 'validation_failed', failure });
    expect(result).toMatchObject({
      outcome: 'dead',
      duplicate: true,
      child: {
        id: 'ob_58cb_child',
        generation: 0,
        splitDepth: 1,
        createdAt: createdAt + 1,
      },
    });
    expect(await harness.outbox.get('ob_58cb_child')).toMatchObject({
      generation: 0,
      splitDepth: 1,
      createdAt: createdAt + 1,
    });
    expect(await harness.outbox.get('ob_58cb_parent')).toBeNull();
    expect(await harness.outbox.getDead('ob_58cb_parent')).toMatchObject({
      error: 'validation_failed',
      state: 'dead',
    });
  });

  it('normalize report errors（lineage lock held）fail closed：rotate/replace/recover 不带 legacy generation 继续', async () => {
    for (const operation of ['rotate', 'replace', 'recover'] as const) {
      const harness = await setup();
      const now = harness.clock();
      const legacyPath = join(harness.outbox.root, 'ob_legacy_locked.json');
      await writeFile(legacyPath, JSON.stringify(legacyOutboxItem(harness, 'ob_legacy_locked', {
        lineageRootId: 'ob_legacy_locked',
        generation: 3,
        parentId: null,
        state: 'active',
      })), { mode: 0o600 });
      const lockPath = await writeLegacyLock(harness.home, 'ob_legacy_locked', now);

      if (operation === 'rotate') {
        await expect(harness.outbox.rotateLineage(rotationInput(
          'ob_legacy_locked',
          'ob_legacy_child',
          now,
        ))).rejects.toMatchObject({ code: 'rotation_lock_held' });
        expect(await readJson(legacyPath)).toMatchObject({ generation: 3 });
        expect((await readJson(legacyPath)).splitDepth).toBeUndefined();
        expect(await harness.outbox.get('ob_legacy_child')).toBeNull();
        await rm(lockPath, { force: true });
        await arm(harness);
        const rotated = await harness.outbox.rotateLineage(rotationInput(
          'ob_legacy_locked',
          'ob_legacy_child',
          now,
        ));
        expect(rotated.child).toMatchObject({ generation: 4, parentId: 'ob_legacy_locked' });
      } else if (operation === 'replace') {
        const failure = {
          code: 'validation_failed',
          message: 'permanent',
          at: now,
          retryable: false,
          disposition: 'permanent' as const,
          stage: 'settle',
        };
        await expect(harness.outbox.replaceWithRetryChild('ob_legacy_locked', {
          id: 'ob_legacy_child',
          requestId: 'req_legacy_child',
          endpoint: '/internal-object',
          body: { kind: 'context_checkpoint', expectedRevision: 2 },
        }, { error: 'validation_failed', failure }))
          .rejects.toMatchObject({ code: 'rotation_lock_held' });
        expect(await harness.outbox.get('ob_legacy_locked')).not.toBeNull();
        expect(await harness.outbox.getDead('ob_legacy_locked')).toBeNull();
        await rm(lockPath, { force: true });
        const replaced = await harness.outbox.replaceWithRetryChild('ob_legacy_locked', {
          id: 'ob_legacy_child',
          requestId: 'req_legacy_child',
          endpoint: '/internal-object',
          body: { kind: 'context_checkpoint', expectedRevision: 2 },
        }, { error: 'validation_failed', failure });
        expect(replaced).toMatchObject({ outcome: 'dead', child: { id: 'ob_legacy_child' } });
        expect(await harness.outbox.get('ob_legacy_child')).toMatchObject({
          generation: 3,
          splitDepth: 1,
        });
      } else {
        const restarted = new BoundedOutbox({
          root: join(harness.home, 'outbox'),
          deadRoot: join(harness.home, 'outbox', 'dead'),
          now: harness.clock,
        });
        await restarted.init();
        await expect(restarted.recoverRotations({ now }))
          .rejects.toMatchObject({ code: 'rotation_lock_held' });
        expect((await readJson(legacyPath)).splitDepth).toBeUndefined();
        await rm(lockPath, { force: true });
        await restarted.recoverRotations({ now });
        expect(await restarted.get('ob_legacy_locked')).toMatchObject({
          generation: 3,
          splitDepth: 0,
        });
      }
    }
  });

  it.each([
    { label: 'lease 未过期', leaseOffset: 60_000 },
    { label: 'lease 已过期', leaseOffset: -1_000 },
  ])('legacy 58cb child-first 双 active（$label + live parent lease）：recovery 立即只保留 child', async ({ leaseOffset }) => {
    const harness = await setup();
    const now = harness.clock();
    const createdAt = now - 1_000;
    const parent = legacyOutboxItem(harness, 'ob_58cb_lease_parent', {
      createdAt,
      lineageRootId: 'ob_58cb_lease_parent',
      generation: 0,
      parentId: null,
      state: 'active',
      replayLeaseUntil: now + leaseOffset,
      replayLeaseOwner: 'old-parent-owner',
      replayLeaseGeneration: 0,
    });
    const child = legacyOutboxItem(harness, 'ob_58cb_lease_child', {
      requestId: 'req_58cb_lease_child',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      createdAt,
      lineageRootId: 'ob_58cb_lease_parent',
      generation: 1,
      parentId: 'ob_58cb_lease_parent',
      state: 'active',
      meta: { replacementOf: 'ob_58cb_lease_parent' },
    });
    await writeFile(join(harness.outbox.root, 'ob_58cb_lease_parent.json'), JSON.stringify(parent), { mode: 0o600 });
    await writeFile(join(harness.outbox.root, 'ob_58cb_lease_child.json'), JSON.stringify(child), { mode: 0o600 });

    await harness.outbox.recoverRotations({ now });
    expect(await executableIds(harness.outbox)).toEqual(['ob_58cb_lease_child']);
    expect(await harness.outbox.get('ob_58cb_lease_parent')).toBeNull();
    expect(await harness.outbox.getDead('ob_58cb_lease_parent')).toMatchObject({
      state: 'dead',
      error: 'lineage_conflict',
    });
    expect(await harness.outbox.acquireReplayLease('ob_58cb_lease_parent', { now }))
      .toMatchObject({ state: 'blocked' });
    // lease 过期/推进后再次 recovery 仍不会双执行。
    harness.advance(65_000);
    await harness.outbox.recoverRotations({ now: harness.clock() });
    expect(await executableIds(harness.outbox)).toEqual(['ob_58cb_lease_child']);
    expect(await harness.outbox.acquireReplayLease('ob_58cb_lease_parent', { now: harness.clock() }))
      .toMatchObject({ state: 'blocked' });
    expect(await harness.outbox.acquireReplayLease('ob_58cb_lease_child', { now: harness.clock() }))
      .toMatchObject({ state: 'acquired' });
  });

  it.each(['createdAt', 'endpoint', 'method'] as const)('completeRotation sameChild 校验 %s：篡改 child 不清 intent', async (field) => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    harness.setFault('child-written');
    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock())))
      .rejects.toThrow(/injected crash/);
    harness.setFault(null);
    const childPath = join(harness.home, 'outbox', 'ob_child.json');
    const child = await readJson(childPath);
    const tampered = {
      ...child,
      ...(field === 'createdAt'
        ? { createdAt: child.createdAt + 10 }
        : field === 'endpoint' ? { endpoint: '/different-endpoint' } : { method: 'GET' }),
    };
    await writeFile(childPath, JSON.stringify(tampered), { mode: 0o600 });
    const replacedPath = join(harness.home, 'outbox', 'replaced', 'ob_parent.json');
    expect((await readJson(replacedPath)).rotationIntent).toBeDefined();
    const restarted = new BoundedOutbox({
      root: join(harness.home, 'outbox'),
      deadRoot: join(harness.home, 'outbox', 'dead'),
      now: harness.clock,
    });
    await restarted.init();
    await restarted.recoverRotations({ now: harness.clock() });
    expect((await readJson(replacedPath)).rotationIntent).toBeDefined();
    expect((await readJson(childPath))[field]).toBe((tampered as any)[field]);
  });

  it('replacedBy 幂等重试：input.meta 含 reset 字段按 buildRotationChild 剥离后比较', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    const now = harness.clock();
    const input: OutboxRotationInput = {
      parentId: 'ob_parent',
      childId: 'ob_reset_retry_child',
      requestId: 'req_reset_retry_child',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      createdAt: now,
      meta: {
        manualRotation: true,
        lineageResetAt: now - 100,
        lineageResetFromGeneration: 6,
      },
      maxLeaseWaitMs: 0,
    };
    const first = await harness.outbox.rotateLineage(input);
    expect(first.child.meta?.lineageResetAt).toBeUndefined();
    expect(first.child.meta?.lineageResetFromGeneration).toBeUndefined();
    const retried = await harness.outbox.rotateLineage(input);
    expect(retried.child.id).toBe('ob_reset_retry_child');
    expect(retried.parent).toMatchObject({ state: 'replaced', replacedBy: 'ob_reset_retry_child' });
  });

  it('pending replacement 在 startup rotation lock 持有时显式 rotation_lock_held，不静默丢失', async () => {
    const harness = await setup({
      replacementFault: (phase) => {
        if (phase === 'parent-retired') throw new Error('injected parent-retired crash');
      },
    });
    await enqueueParent(harness);
    const failure = {
      code: 'validation_failed',
      message: 'permanent',
      at: harness.clock(),
      retryable: false,
      disposition: 'permanent' as const,
      stage: 'settle',
    };
    await expect(harness.outbox.replaceWithRetryChild('ob_parent', {
      id: 'ob_pending_child',
      requestId: 'req_pending_child',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
    }, { error: 'validation_failed', failure })).rejects.toThrow(/injected parent-retired/);
    const pendingPath = join(harness.home, 'outbox', 'pending-replacements', 'ob_parent.json');
    expect(await readJson(pendingPath)).toMatchObject({ id: 'ob_parent' });

    const now = harness.clock();
    await writeFile(join(harness.home, 'outbox', 'rotation.lock'), JSON.stringify({
      version: 1,
      owner: 'other-live',
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
      acquiredAt: now,
      leaseUntil: now + 30_000,
      heartbeatAt: now,
      kind: 'mutation',
    }), { mode: 0o600 });
    const restarted = new BoundedOutbox({
      root: join(harness.home, 'outbox'),
      deadRoot: join(harness.home, 'outbox', 'dead'),
      now: harness.clock,
    });
    await restarted.init();
    await expect(restarted.recoverRotations({ now }))
      .rejects.toMatchObject({ code: 'rotation_lock_held' });
    expect(await readJson(pendingPath)).toMatchObject({ id: 'ob_parent' });
    expect(await restarted.get('ob_pending_child')).toBeNull();

    await rm(join(harness.home, 'outbox', 'rotation.lock'), { force: true });
    await restarted.recoverRotations({ now });
    expect(await restarted.get('ob_pending_child')).toMatchObject({ id: 'ob_pending_child', state: 'active' });
    expect(await restarted.getDead('ob_parent')).toMatchObject({ state: 'dead' });
    await expect(readFile(pendingPath, 'utf-8')).rejects.toThrow();
  });

  it('restoreFileNoClobber：EEXIST/三方交错 no-clobber/非 EEXIST 失败保留 aside', async () => {
    let linkError: any = null;
    let readError: any = null;
    let writeError: any = null;
    let beforeWrite: (() => Promise<void>) | null = null;
    const harness = await setup({
      restoreFault: async (phase) => {
        if (phase === 'link' && linkError) throw linkError;
        if (phase === 'fallback-read' && readError) throw readError;
        if (phase === 'fallback-write') {
          if (beforeWrite) await beforeWrite();
          if (writeError) throw writeError;
        }
      },
    });
    const base = join(harness.home, 'restore-test');
    await mkdir(base, { recursive: true, mode: 0o700 });
    const target = join(base, 'target.lock');
    const aside = join(base, 'aside.lock');
    const restore = (harness.outbox as any).restoreFileNoClobber.bind(harness.outbox);

    // link EEXIST：新 owner 已存在，aside 丢弃，目标不被覆盖。
    await writeFile(target, 'new-owner', { mode: 0o600 });
    await writeFile(aside, 'old-owner', { mode: 0o600 });
    await restore(aside, target);
    expect(await readFile(target, 'utf8')).toBe('new-owner');
    await expect(readFile(aside, 'utf8')).rejects.toThrow();

    // link 不支持 + 三方交错：fallback write 前目标被第三 owner 创建，wx EEXIST 不覆盖。
    linkError = Object.assign(new Error('link unsupported'), { code: 'EPERM' });
    await rm(target, { force: true });
    await writeFile(aside, 'second-owner', { mode: 0o600 });
    beforeWrite = async () => { await writeFile(target, 'third-owner', { mode: 0o600 }); };
    await restore(aside, target);
    expect(await readFile(target, 'utf8')).toBe('third-owner');
    await expect(readFile(aside, 'utf8')).rejects.toThrow();
    beforeWrite = null;

    // 非 EEXIST fallback 失败：aside 必须保留，绝不删除 live guard/lock 或覆盖目标。
    await rm(target, { force: true });
    await writeFile(aside, 'live-guard', { mode: 0o600 });
    writeError = Object.assign(new Error('write denied'), { code: 'EACCES' });
    await expect(restore(aside, target)).rejects.toMatchObject({ code: 'rotation_lock_held' });
    expect(await readFile(aside, 'utf8')).toBe('live-guard');
    await expect(readFile(target, 'utf8')).rejects.toThrow();

    // fallback read 失败同样保留 aside。
    writeError = null;
    readError = Object.assign(new Error('read io'), { code: 'EIO' });
    await expect(restore(aside, target)).rejects.toMatchObject({ code: 'rotation_lock_held' });
    expect(await readFile(aside, 'utf8')).toBe('live-guard');

    // 故障解除后重试成功恢复 target 并清理 aside。
    linkError = null;
    readError = null;
    await restore(aside, target);
    expect(await readFile(target, 'utf8')).toBe('live-guard');
    await expect(readFile(aside, 'utf8')).rejects.toThrow();
  });

  it('简单 dead 同 id 重入队清除旧 dead 副本，projection/normalize 不再永久 normalizationError', async () => {
    const harness = await setup();
    const input = {
      id: 'ob_simple_reenq',
      requestId: 'req_simple_reenq',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
    };
    await harness.outbox.enqueue(input);
    expect(await harness.outbox.deadLetter('ob_simple_reenq', 'validation_failed')).toBe(true);
    expect(await harness.outbox.getDead('ob_simple_reenq')).not.toBeNull();
    await harness.outbox.enqueue(input);
    expect(await harness.outbox.get('ob_simple_reenq')).not.toBeNull();
    expect(await harness.outbox.getDead('ob_simple_reenq')).toBeNull();
    const project = await import('../../src/sidecar/local-layer.js');
    const projection = project.projectOutboxLineages([
      ...await harness.outbox.list(),
      ...await harness.outbox.listDead(),
    ]);
    expect(projection.get('ob_simple_reenq')?.normalizationError).toBeUndefined();
    const report = await harness.outbox.normalizeLineages({ now: harness.clock() });
    expect(report).toMatchObject({ blocked: 0, errors: [] });
  });
});


describe('C1.1 final re-review P1：replacement/revival/enqueue/intent/normalization', () => {
  const failure = (now: number) => ({
    code: 'validation_failed',
    message: 'permanent',
    at: now,
    retryable: false,
    disposition: 'permanent' as const,
    stage: 'settle',
  });
  async function writeLegacyLock(home: string, lineageRootId: string, now: number): Promise<string> {
    const dir = join(home, 'outbox', 'locks', 'lineage');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, lineageLockName(lineageRootId));
    await writeFile(path, JSON.stringify({
      version: 1,
      owner: 'held-lineage-lock',
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
      acquiredAt: now,
      leaseUntil: now + 30_000,
      heartbeatAt: now,
      kind: 'lineage',
      lineageRootId,
    }), { mode: 0o600 });
    return path;
  }

  function legacyOutboxItem(
    harness: RotationHarness,
    id: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      version: 1,
      id,
      requestId: `req_${id}`,
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: harness.clock() - 10_000,
      expiresAt: harness.clock() + 600_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      ...overrides,
    };
  }


  it('P1-1 replacement child ENOSPC 且 restore parent EIO：保留 pending/child 待恢复，不丢失唯一 parent', async () => {
    let failChild = true;
    let failRestore = true;
    const harness = await setup({
      replacementIoFault: (phase) => {
        if (phase === 'child-write' && failChild) {
          throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        }
        if (phase === 'restore-parent' && failRestore) {
          throw Object.assign(new Error('io error'), { code: 'EIO' });
        }
      },
    });
    await enqueueParent(harness);
    const now = harness.clock();
    await expect(harness.outbox.replaceWithRetryChild('ob_parent', {
      id: 'ob_rollback_child',
      requestId: 'req_rollback_child',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
    }, { error: 'validation_failed', failure: failure(now) })).rejects.toMatchObject({ code: 'storage_full' });
    const pendingPath = join(harness.home, 'outbox', 'pending-replacements', 'ob_parent.json');
    expect(await readJson(pendingPath)).toMatchObject({
      id: 'ob_parent',
      replacementIntent: { parentId: 'ob_parent' },
    });
    expect(await harness.outbox.get('ob_parent')).toBeNull();
    expect(await harness.outbox.get('ob_rollback_child')).toBeNull();

    failChild = false;
    failRestore = false;
    const restarted = new BoundedOutbox({
      root: join(harness.home, 'outbox'),
      deadRoot: join(harness.home, 'outbox', 'dead'),
      now: harness.clock,
    });
    await restarted.init();
    await restarted.recoverRotations({ now });
    expect(await restarted.get('ob_rollback_child')).toMatchObject({ id: 'ob_rollback_child', state: 'active' });
    expect(await restarted.getDead('ob_parent')).toMatchObject({ state: 'dead' });
    await expect(readFile(pendingPath, 'utf-8')).rejects.toThrow();
  });

  it('P1-1 lifecycle rollback 先 restore parent 再清 child/pending；restore 失败保留 pending/child', async () => {
    const gate = new LifecycleGate();
    let failRestore = false;
    const harness = await setup({
      lifecycle: gate,
      replacementFault: (phase) => {
        if (phase === 'child-written') gate.beginDrain('test-drain');
      },
      replacementIoFault: (phase) => {
        if (phase === 'restore-parent' && failRestore) {
          throw Object.assign(new Error('restore failed'), { code: 'EIO' });
        }
      },
    });
    await enqueueParent(harness);
    const now = harness.clock();
    failRestore = true;
    await expect(harness.outbox.replaceWithRetryChild('ob_parent', {
      id: 'ob_lifecycle_child',
      requestId: 'req_lifecycle_child',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
    }, { error: 'validation_failed', failure: failure(now) })).rejects.toMatchObject({ code: 'storage_full' });
    const pendingPath = join(harness.home, 'outbox', 'pending-replacements', 'ob_parent.json');
    expect(await readJson(pendingPath)).toMatchObject({
      id: 'ob_parent',
      replacementIntent: { parentId: 'ob_parent' },
    });
    // 新语义：child 清理成功后才发布 active parent；restore 失败时 parent 仍 pending+intent，
    // child 已清，无任何双 active leaf。
    expect(await harness.outbox.get('ob_lifecycle_child')).toBeNull();
    expect(await harness.outbox.get('ob_parent')).toBeNull();

    // 恢复 lifecycle 后 recovery 幂等收口：child 保留 + parent dead + pending 清除。
    gate.resume();
    const restarted = new BoundedOutbox({
      root: join(harness.home, 'outbox'),
      deadRoot: join(harness.home, 'outbox', 'dead'),
      now: harness.clock,
    });
    await restarted.init();
    await restarted.recoverRotations({ now });
    expect((await restarted.list()).map((entry) => entry.id)).toEqual(['ob_lifecycle_child']);
    expect(await restarted.getDead('ob_parent')).toMatchObject({ state: 'dead' });
  });

  it('P1-1 rollback clear-child/clear-pending 失败保持单一 executable leaf 且可恢复', async () => {
    for (const failPhase of ['clear-child', 'clear-pending'] as const) {
      const gate = new LifecycleGate();
      let failOnce = true;
      const harness = await setup({
        lifecycle: gate,
        replacementFault: (phase) => {
          if (phase === 'child-written') gate.beginDrain('test-drain');
        },
        replacementIoFault: (phase) => {
          if (phase === failPhase && failOnce) {
            failOnce = false;
            throw Object.assign(new Error(`${phase} failed`), { code: 'EIO' });
          }
        },
      });
      await enqueueParent(harness);
      const now = harness.clock();
      await expect(harness.outbox.replaceWithRetryChild('ob_parent', {
        id: `ob_${failPhase.replace('-', '_')}_child`,
        requestId: `req_${failPhase}`,
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 2 },
      }, { error: 'validation_failed', failure: failure(now) })).rejects.toMatchObject({ code: 'storage_full' });
      const active = await harness.outbox.list();
      expect(active.length).toBeLessThanOrEqual(1);
      expect(await harness.outbox.get('ob_parent')).toBeNull();
      const pendingPath = join(harness.home, 'outbox', 'pending-replacements', 'ob_parent.json');
      expect(await readJson(pendingPath)).toMatchObject({
        id: 'ob_parent',
        replacementIntent: { parentId: 'ob_parent' },
      });
      if (failPhase === 'clear-child') {
        // clear-child 失败时 parent 仍 pending+intent；只有 child 是 executable leaf。
        expect(active.map((entry) => entry.id))
          .toEqual([`ob_${failPhase.replace('-', '_')}_child`]);
      }
      // pending+child 或 pending-only 均保留，recovery 可收口为唯一 child leaf。
      gate.resume();
      const restarted = new BoundedOutbox({
        root: join(harness.home, 'outbox'),
        deadRoot: join(harness.home, 'outbox', 'dead'),
        now: harness.clock,
      });
      await restarted.init();
      await restarted.recoverRotations({ now });
      expect((await restarted.list()).map((entry) => entry.id))
        .toEqual([`ob_${failPhase.replace('-', '_')}_child`]);
      expect(await restarted.getDead('ob_parent')).toMatchObject({ state: 'dead' });
    }
  });

  it('P1-2 parent-retired pending 时同 ID enqueue 拒绝/不覆盖；并发 enqueue 不产生双 active', async () => {
    let pauseReplace = false;
    let releaseReplace!: () => void;
    let enteredReplace!: () => void;
    const entered = new Promise<void>((resolve) => { enteredReplace = resolve; });
    const gate = new Promise<void>((resolve) => { releaseReplace = resolve; });
    const harness = await setup({
      replacementFault: async (phase) => {
        if (phase === 'parent-retired' && pauseReplace) {
          enteredReplace();
          await gate;
        }
      },
    });
    await enqueueParent(harness);
    // 同 ID active 不同定义必须冲突；相同定义幂等返回。
    await expect(harness.outbox.enqueue({
      id: 'ob_parent',
      requestId: 'req_other_definition',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 9 },
    })).rejects.toMatchObject({ code: 'outbox_conflict' });
    expect(await harness.outbox.enqueue({
      id: 'ob_parent',
      requestId: 'req_ob_parent',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
    })).toMatchObject({ duplicate: true });

    pauseReplace = true;
    const now = harness.clock();
    const replacing = harness.outbox.replaceWithRetryChild('ob_parent', {
      id: 'ob_retry_child',
      requestId: 'req_retry_child',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
    }, { error: 'validation_failed', failure: failure(now) });
    await entered;
    // 另一进程 reader 并发 enqueue 同 ID：被锁挡下，绝不写入 active 覆写/双 leaf。
    const other = new BoundedOutbox({
      root: join(harness.home, 'outbox'),
      deadRoot: join(harness.home, 'outbox', 'dead'),
      now: harness.clock,
    });
    await other.init();
    await expect(other.enqueue({
      id: 'ob_parent',
      requestId: 'req_new_parent',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
    })).rejects.toMatchObject({ code: 'rotation_lock_held' });
    releaseReplace();
    await replacing;
    expect((await harness.outbox.list()).map((entry) => entry.id)).toEqual(['ob_retry_child']);

    // crash 在 parent-retired 留下 pending：同 ID enqueue 必须拒绝，recovery 后也不会删除新 active。
    const crashed = await setup({
      replacementFault: (phase) => {
        if (phase === 'parent-retired') throw new Error('injected parent-retired crash');
      },
    });
    await enqueueParent(crashed);
    await expect(crashed.outbox.replaceWithRetryChild('ob_parent', {
      id: 'ob_crash_retry',
      requestId: 'req_crash_retry',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
    }, { error: 'validation_failed', failure: failure(crashed.clock()) })).rejects.toThrow(/injected/);
    await expect(crashed.outbox.enqueue({
      id: 'ob_parent',
      requestId: 'req_new_parent',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
    })).rejects.toMatchObject({ code: 'outbox_conflict' });
    const restarted = new BoundedOutbox({
      root: join(crashed.home, 'outbox'),
      deadRoot: join(crashed.home, 'outbox', 'dead'),
      now: crashed.clock,
    });
    await restarted.init();
    await restarted.recoverRotations({ now: crashed.clock() });
    expect((await restarted.list()).map((entry) => entry.id)).toEqual(['ob_crash_retry']);
    expect(await restarted.get('ob_parent')).toBeNull();
  });

  it('P1-3 replacement intent-prepared parent 全路径不可执行（含强制 state=active intent 测试）', async () => {
    const harness = await setup({
      replacementFault: (phase) => {
        if (phase === 'intent-prepared') throw new Error('injected intent-prepared crash');
      },
    });
    await enqueueParent(harness);
    const now = harness.clock();
    await expect(harness.outbox.replaceWithRetryChild('ob_parent', {
      id: 'ob_intent_child',
      requestId: 'req_intent_child',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
    }, { error: 'validation_failed', failure: failure(now) })).rejects.toThrow(/injected/);
    const parentPath = join(harness.home, 'outbox', 'ob_parent.json');
    const raw = await readJson(parentPath);
    expect(raw).toMatchObject({ state: 'pending', replacementIntent: { parentId: 'ob_parent' } });
    // 即使旧/恶意 state=active，replacementIntent 本身也必须 non-executable。
    await writeFile(parentPath, JSON.stringify({ ...raw, state: 'active' }), { mode: 0o600 });
    const reader = new BoundedOutbox({
      root: join(harness.home, 'outbox'),
      deadRoot: join(harness.home, 'outbox', 'dead'),
      now: harness.clock,
    });
    await reader.init();
    expect(await reader.list()).toEqual([]);
    expect(await reader.stats()).toMatchObject({ items: 0 });
    expect(await reader.acquireReplayLease('ob_parent', { now })).toMatchObject({ state: 'blocked' });
    expect(await reader.recordAttempt('ob_parent', { error: 'x' })).toBeNull();
    expect(await reader.deadLetter('ob_parent', 'x')).toBe(false);
    expect(await reader.linkExtraction('ob_parent', 'ext_intent')).toBe(false);
    expect(await reader.markCommitted('ob_parent', {
      records: [{ id: 'rec_intent' }],
    })).toBe(false);
    expect(await reader.markNeedsFinalize('ob_parent', true, { outcome: 'dead' })).toBeNull();
    expect(await reader.clearFinalizeMarker('ob_parent')).toBe(false);
    const client = { post: jest.fn(async () => ({ data: { created: 1 } })) } as any;
    const summary = await new OutboxReplayer({ outbox: reader, client, now: () => now }).replayOnce();
    expect(summary).toMatchObject({ settled: 0, dead: 0, remaining: 0 });
    expect(client.post).not.toHaveBeenCalled();
    expect(await reader.cleanup(now + 31 * 24 * 60 * 60 * 1000)).toMatchObject({ expired: 0 });
    await reader.recoverRotations({ now });
    expect((await reader.list()).map((entry) => entry.id)).toEqual(['ob_intent_child']);
    expect(await reader.getDead('ob_parent')).toMatchObject({ state: 'dead' });
  });

  it('P1-4 重复 active/dead 同 ID 无条件 fail-closed（projection + durable normalization 一致）', async () => {
    const harness = await setup();
    const now = harness.clock();
    const base = legacyOutboxItem(harness, 'ob_dup_modern', {
      lineageRootId: 'ob_dup_modern',
      generation: 0,
      splitDepth: 0,
      parentId: null,
      state: 'active',
      ...( {
        endpoint: '/internal-object',
        method: 'POST',
        body: { kind: 'context_checkpoint', expectedRevision: 1 },
      }),
    });
    await writeFile(join(harness.outbox.root, 'ob_dup_modern.json'), JSON.stringify(base), { mode: 0o600 });
    await writeFile(join(harness.outbox.deadRoot, 'ob_dup_modern.json'), JSON.stringify({
      ...base,
      state: 'dead',
      error: 'validation_failed',
      deadAt: now,
    }), { mode: 0o600 });
    const project = await import('../../src/sidecar/local-layer.js');
    const projection = project.projectOutboxLineages([
      ...await harness.outbox.list(),
      ...await harness.outbox.listDead(),
    ]);
    expect(projection.get('ob_dup_modern')?.normalizationError).toEqual(expect.any(String));
    const report = await harness.outbox.normalizeLineages({ now });
    expect(report.blocked).toBeGreaterThan(0);
    expect(report.errors[0]).toMatchObject({ error: expect.stringContaining('同时存在于多个状态目录') });
    expect((await readJson(join(harness.outbox.root, 'ob_dup_modern.json'))).meta?.lineageNormalizationError)
      .toEqual(expect.any(String));
  });

  it('P1-4 blocked lineage recovery 不 winner/enforce dead-letter；stable root 写回并用于 mutator fencing', async () => {
    const harness = await setup();
    const now = harness.clock();
    // 无 edge 类型可判定 => normalize blocked marker。
    await writeFile(join(harness.outbox.root, 'ob_bad_root.json'), JSON.stringify(legacyOutboxItem(harness, 'ob_bad_root', {
      lineageRootId: 'ob_bad_root', generation: 0, parentId: null, state: 'active',
    })), { mode: 0o600 });
    await writeFile(join(harness.outbox.root, 'ob_bad_child.json'), JSON.stringify(legacyOutboxItem(harness, 'ob_bad_child', {
      requestId: 'req_ob_bad_child',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      lineageRootId: 'ob_bad_root', generation: 1, parentId: 'ob_bad_root', state: 'active',
      createdAt: now - 9_000,
    })), { mode: 0o600 });
    await harness.outbox.recoverRotations({ now });
    // raw audit 仍保留两个 active leaf（不 dead-letter），但 executable list 为空。
    expect((await harness.outbox.list()).map((entry) => entry.id)).toEqual([]);
    expect(await harness.outbox.getDead('ob_bad_root')).toBeNull();
    expect(await harness.outbox.getDead('ob_bad_child')).toBeNull();
    expect((await readJson(join(harness.outbox.root, 'ob_bad_root.json'))).state).toBe('active');
    expect((await readJson(join(harness.outbox.root, 'ob_bad_child.json'))).state).toBe('active');
    expect((await harness.outbox.get('ob_bad_root'))?.meta?.lineageNormalizationError)
      .toEqual(expect.any(String));
    expect((await harness.outbox.get('ob_bad_child'))?.meta?.lineageNormalizationError)
      .toEqual(expect.any(String));
    // blocked lineage 全路径 non-executable：无 lease/无 POST/无 mutator/cleanup 写入。
    expect(await harness.outbox.acquireReplayLease('ob_bad_root', { now })).toMatchObject({ state: 'blocked' });
    expect(await harness.outbox.acquireReplayLease('ob_bad_child', { now })).toMatchObject({ state: 'blocked' });
    expect(await harness.outbox.renewReplayLease('ob_bad_root', { owner: 'x', now })).toBe(false);
    expect(await harness.outbox.completeReplay('ob_bad_root', {
      outcome: 'retry', owner: 'x', now,
    })).toBe('skipped');
    expect(await harness.outbox.recordAttempt('ob_bad_root', { error: 'x' })).toBeNull();
    expect(await harness.outbox.deadLetter('ob_bad_root', 'x')).toBe(false);
    expect(await harness.outbox.linkExtraction('ob_bad_root', 'ext_bad')).toBe(false);
    expect(await harness.outbox.markCommitted('ob_bad_root', {
      records: [{ id: 'rec_bad' }],
    })).toBe(false);
    expect(await harness.outbox.markNeedsFinalize('ob_bad_root', true, { outcome: 'dead' })).toBeNull();
    expect(await harness.outbox.clearFinalizeMarker('ob_bad_root')).toBe(false);
    expect(await harness.outbox.cleanup(now + 31 * 24 * 60 * 60 * 1000))
      .toMatchObject({ expired: 0, deadRemoved: 0 });
    const blockedClient = { post: jest.fn(async () => ({ data: { created: 2 } })) } as any;
    const blockedSummary = await new OutboxReplayer({
      outbox: harness.outbox,
      client: blockedClient,
      now: harness.clock,
    }).replayOnce();
    expect(blockedSummary).toMatchObject({ settled: 0, dead: 0, remaining: 0 });
    expect(blockedClient.post).not.toHaveBeenCalled();
    expect(await harness.outbox.getDead('ob_bad_root')).toBeNull();
    expect(await harness.outbox.getDead('ob_bad_child')).toBeNull();

    // stable root：子项旧 lineageRootId 被 normalize 写回真实 root；mutator 使用新 root fenced。
    const stable = await setup();
    const t = stable.clock();
    await writeFile(join(stable.outbox.root, 'ob_stable_root.json'), JSON.stringify(legacyOutboxItem(stable, 'ob_stable_root', {
      lineageRootId: 'ob_stable_root', generation: 0, parentId: null, state: 'active',
      splitDepth: 0,
    })), { mode: 0o600 });
    await writeFile(join(stable.outbox.root, 'ob_stable_child.json'), JSON.stringify(legacyOutboxItem(stable, 'ob_stable_child', {
      requestId: 'req_stable_child',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      lineageRootId: 'ob_wrong_old_root', generation: 1,
      parentId: 'ob_stable_root', state: 'active',
      meta: { replacementOf: 'ob_stable_root' },
    })), { mode: 0o600 });
    const report = await stable.outbox.normalizeLineages({ now: t });
    expect(report.blocked).toBe(0);
    expect(await stable.outbox.get('ob_stable_child')).toMatchObject({
      lineageRootId: 'ob_stable_root',
      generation: 0,
      splitDepth: 1,
    });
    expect(await stable.outbox.get('ob_stable_root')).toMatchObject({
      lineageRootId: 'ob_stable_root',
    });
    const lockPath = await writeLegacyLock(stable.home, 'ob_stable_root', t);
    expect(await stable.outbox.markCommitted('ob_stable_child', {
      records: [{ id: 'rec_stable' }],
    })).toBe(false);
    expect(await stable.outbox.renewReplayLease('ob_stable_child', { owner: 'x', now: t })).toBe(false);
    expect(await stable.outbox.recordAttempt('ob_stable_child', { error: 'blocked' })).toBeNull();
    await rm(lockPath, { force: true });
    expect(await stable.outbox.markCommitted('ob_stable_child', {
      records: [{ id: 'rec_stable' }],
    })).toBe(true);
  });

  it('P1-5 CLI dead-parent revival fault 全窗口回滚/恢复 + definition fence 不删后来同 ID', async () => {
    // 全窗口故障点：after-intent/after-rename/after-active-write/after-reconcile-removed 均回滚回 dead。
    for (const phase of ['after-intent', 'after-rename', 'after-active-write', 'after-reconcile-removed'] as const) {
      let armed = true;
      const harness = await setup({
        revivalFault: (current) => {
          if (current === phase && armed) {
            armed = false;
            throw new Error(`injected revival fault ${current}`);
          }
        },
      });
      const now = harness.clock();
      const deadParent = legacyOutboxItem(harness, 'ob_revive_fault', {
        lineageRootId: 'ob_revive_fault', generation: 0, parentId: null,
        state: 'dead', error: 'validation_failed', deadAt: now - 500,
        body: { kind: 'context_checkpoint', expectedRevision: 1 },
      });
      await writeFile(join(harness.outbox.deadRoot, 'ob_revive_fault.json'), JSON.stringify(deadParent), { mode: 0o600 });
      await arm(harness);
      await expect(harness.outbox.rotateBodyChangeForCli('ob_revive_fault', {
        expectedRevision: 2,
        now,
      })).rejects.toThrow(/injected revival fault/);
      const dead = await readJson(join(harness.outbox.deadRoot, 'ob_revive_fault.json'));
      expect(dead).toMatchObject({ state: 'dead', requestId: 'req_ob_revive_fault' });
      expect(await harness.outbox.get('ob_revive_fault')).toBeNull();
      expect((await harness.outbox.list()).map((entry) => entry.id)).toEqual([]);
      const intents = await readdir(harness.outbox.revivalIntentRoot).catch(() => []);
      expect(intents.filter((entry) => entry.endsWith('.json'))).toEqual([]);
    }

    // rollback 中途失败：保留 intent；再次 recovery 能完整回滚。
    let failRemove = true;
    const harness = await setup({
      revivalFault: (phase) => {
        if (phase === 'after-active-write') throw new Error('injected after-active write crash');
        if (phase === 'before-remove-active' && failRemove) {
          failRemove = false;
          throw Object.assign(new Error('remove active denied'), { code: 'EIO' });
        }
      },
    });
    const now = harness.clock();
    const deadParent = legacyOutboxItem(harness, 'ob_revive_recover', {
      lineageRootId: 'ob_revive_recover', generation: 0, parentId: null,
      state: 'dead', error: 'validation_failed', deadAt: now - 500,
    });
    await writeFile(join(harness.outbox.deadRoot, 'ob_revive_recover.json'), JSON.stringify(deadParent), { mode: 0o600 });
    await arm(harness);
    await expect(harness.outbox.rotateBodyChangeForCli('ob_revive_recover', {
      expectedRevision: 2,
      now,
    })).rejects.toMatchObject({ code: 'storage_full' });
    // rollback 已恢复 dead，但 remove active 失败：intent 保留，recovery 仍可完成。
    expect(await readJson(join(harness.outbox.deadRoot, 'ob_revive_recover.json')))
      .toMatchObject({ state: 'dead' });
    expect((await readdir(harness.outbox.revivalIntentRoot)).filter((entry) => entry.endsWith('.json')))
      .toEqual(['ob_revive_recover.json']);
    await harness.outbox.recoverRotations({ now });
    expect(await readJson(join(harness.outbox.deadRoot, 'ob_revive_recover.json')))
      .toMatchObject({ state: 'dead' });
    expect(await harness.outbox.get('ob_revive_recover')).toBeNull();
    expect((await readdir(harness.outbox.revivalIntentRoot)).filter((entry) => entry.endsWith('.json')))
      .toEqual([]);

    // definition fence：revival 中断留下 active+intent 后，后来同 ID 不同定义项不得被 rollback 删除。
    const fence = await setup({
      revivalFault: (phase) => {
        if (phase === 'after-active-write' || phase === 'before-rollback') {
          throw new Error('injected crash leaving intent');
        }
      },
    });
    const fnow = fence.clock();
    await writeFile(join(fence.outbox.deadRoot, 'ob_revive_fence.json'), JSON.stringify(legacyOutboxItem(fence, 'ob_revive_fence', {
      lineageRootId: 'ob_revive_fence', generation: 0, parentId: null,
      state: 'dead', error: 'validation_failed', deadAt: fnow - 500,
    })), { mode: 0o600 });
    await arm(fence);
    await expect(fence.outbox.rotateBodyChangeForCli('ob_revive_fence', {
      expectedRevision: 2,
      now: fnow,
    })).rejects.toThrow();
    const revivedAfterCrash = await readJson(join(fence.outbox.root, 'ob_revive_fence.json'));
    expect(revivedAfterCrash.state).toBe('active');
    // 模拟后来同 ID 的新定义项。
    const later = {
      ...revivedAfterCrash,
      requestId: 'req_later_same_id',
      body: { kind: 'context_checkpoint', expectedRevision: 99 },
      createdAt: fnow + 1_000,
      meta: { manualRotationRevive: true, laterOwner: true },
    };
    await writeFile(join(fence.outbox.root, 'ob_revive_fence.json'), JSON.stringify(later), { mode: 0o600 });
    await fence.outbox.recoverRotations({ now: fnow + 2_000 });
    expect(await fence.outbox.get('ob_revive_fence')).toMatchObject({
      id: 'ob_revive_fence',
      requestId: 'req_later_same_id',
      state: 'active',
    });
    expect(await fence.outbox.getDead('ob_revive_fence')).toBeNull();
    expect((await readdir(fence.outbox.revivalIntentRoot)).filter((entry) => entry.endsWith('.json')))
      .toEqual([]);
  });

  it('canonical root handover：A 持 old root lock 暂停时 B normalize 等待不写；释放后 canonical + leaseOwner 保留', async () => {
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let paused = false;
    const harness = await setup({
      replayLeaseFault: async (phase) => {
        if (phase === 'after-lineage-lock' && !paused) {
          paused = true;
          enteredResolve();
          await gate;
        }
      },
    });
    const now = harness.clock();
    await writeFile(join(harness.outbox.deadRoot, 'ob_canon_root.json'), JSON.stringify(legacyOutboxItem(harness, 'ob_canon_root', {
      lineageRootId: 'ob_canon_root',
      generation: 0,
      splitDepth: 0,
      parentId: null,
      state: 'dead',
      error: 'validation_failed',
      deadAt: now - 500,
    })), { mode: 0o600 });
    const childPath = join(harness.outbox.root, 'ob_canon_child.json');
    await writeFile(childPath, JSON.stringify(legacyOutboxItem(harness, 'ob_canon_child', {
      requestId: 'req_canon_child',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      lineageRootId: 'ob_wrong_old_root',
      generation: 4,
      parentId: 'ob_canon_root',
      meta: { replacementOf: 'ob_canon_root' },
      state: 'active',
    })), { mode: 0o600 });

    const leasePromise = harness.outbox.acquireReplayLease('ob_canon_child', {
      now,
      leaseMs: 60_000,
    });
    await entered;
    const normalizer = new BoundedOutbox({
      root: join(harness.home, 'outbox'),
      deadRoot: join(harness.home, 'outbox', 'dead'),
      now: harness.clock,
    });
    let normalizeSettled = false;
    const normalizePromise = normalizer.normalizeLineages({ now }).then((report) => {
      normalizeSettled = true;
      return report;
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(normalizeSettled).toBe(false);
    expect(await readJson(childPath)).toMatchObject({
      lineageRootId: 'ob_wrong_old_root',
      generation: 4,
    });
    expect((await readJson(childPath)).splitDepth).toBeUndefined();

    release();
    const lease = await leasePromise;
    expect(lease.state).toBe('acquired');
    const owner = lease.state === 'acquired' ? lease.item.replayLeaseOwner : undefined;
    const report = await normalizePromise;
    expect(report).toMatchObject({ blocked: 0, errors: [] });
    const finalChild = await readJson(childPath);
    expect(finalChild).toMatchObject({
      lineageRootId: 'ob_canon_root',
      generation: 0,
      splitDepth: 1,
      replayLeaseOwner: owner,
      state: 'active',
    });
    expect(finalChild.replayLeaseUntil).toBe(now + 60_000);
    expect(finalChild.createdAt).toBe(now - 10_000 + 1);
    expect(await readJson(join(harness.outbox.deadRoot, 'ob_canon_root.json')))
      .toMatchObject({ lineageRootId: 'ob_canon_root', generation: 0, splitDepth: 0 });
  });

  it('两个 normalize 交叉 old/new roots：字典序双锁无死锁，最终 canonical 一致', async () => {
    const harness = await setup();
    const now = harness.clock();
    await writeFile(join(harness.outbox.deadRoot, 'ob_cross_root.json'), JSON.stringify(legacyOutboxItem(harness, 'ob_cross_root', {
      lineageRootId: 'ob_cross_root',
      generation: 0,
      splitDepth: 0,
      parentId: null,
      state: 'dead',
      error: 'validation_failed',
      deadAt: now - 500,
    })), { mode: 0o600 });
    for (const [id, oldRoot] of [['ob_cross_a', 'ob_cross_old_z'], ['ob_cross_b', 'ob_cross_old_a']] as const) {
      await writeFile(join(harness.outbox.root, `${id}.json`), JSON.stringify(legacyOutboxItem(harness, id, {
        requestId: `req_${id}`,
        body: { kind: 'context_checkpoint', expectedRevision: 2 },
        lineageRootId: oldRoot,
        generation: 3,
        parentId: 'ob_cross_root',
        meta: { replacementOf: 'ob_cross_root' },
        state: 'active',
      })), { mode: 0o600 });
    }
    const makeNormalizer = () => new BoundedOutbox({
      root: join(harness.home, 'outbox'),
      deadRoot: join(harness.home, 'outbox', 'dead'),
      now: harness.clock,
    });
    const [first, second] = await Promise.all([
      makeNormalizer().normalizeLineages({ now }),
      makeNormalizer().normalizeLineages({ now }),
    ]);
    expect(first).toMatchObject({ blocked: 0, errors: [] });
    expect(second).toMatchObject({ blocked: 0, errors: [] });
    for (const id of ['ob_cross_a', 'ob_cross_b']) {
      expect(await readJson(join(harness.outbox.root, `${id}.json`))).toMatchObject({
        lineageRootId: 'ob_cross_root',
        generation: 0,
        splitDepth: 1,
      });
    }
  });

  it('P1-A replacementIntent parent 不可被 rotateLineage 绕过（即使强制 state=active）', async () => {
    const harness = await setup({
      replacementFault: (phase) => {
        if (phase === 'intent-prepared') throw new Error('injected intent-prepared crash');
      },
    });
    await enqueueParent(harness);
    const now = harness.clock();
    await expect(harness.outbox.replaceWithRetryChild('ob_parent', {
      id: 'ob_intent_child',
      requestId: 'req_intent_child',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
    }, { error: 'validation_failed', failure: failure(now) })).rejects.toThrow(/injected/);
    const parentPath = join(harness.outbox.root, 'ob_parent.json');
    const raw = await readJson(parentPath);
    await writeFile(parentPath, JSON.stringify({ ...raw, state: 'active' }), { mode: 0o600 });
    await arm(harness);
    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_manual', now)))
      .rejects.toMatchObject({ code: 'rotation_conflict' });
    expect(await readJson(parentPath)).toMatchObject({
      id: 'ob_parent',
      replacementIntent: { parentId: 'ob_parent' },
    });
    expect(await harness.outbox.get('ob_manual')).toBeNull();
    expect(await readJson(join(harness.outbox.replacedRoot, 'ob_parent.json')).catch(() => null)).toBeNull();
  });

  it('P1-B enqueue duplicate/过期 rewrite 前统一检查 active+dead/replaced/pending 冲突', async () => {
    const harness = await setup();
    const now = harness.clock();
    const input = {
      id: 'ob_dup_enq',
      requestId: 'req_dup_enq',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
    };
    await harness.outbox.enqueue({ ...input, createdAt: now, expiresAt: now + 60_000 });
    const activePath = join(harness.outbox.root, 'ob_dup_enq.json');
    const deadPath = join(harness.outbox.deadRoot, 'ob_dup_enq.json');
    const activeSnapshot = await readJson(activePath);
    const deadSnapshot = {
      ...activeSnapshot,
      state: 'dead',
      attempts: 1,
      error: 'old_audit_error',
      deadAt: now - 100,
    };
    await writeFile(deadPath, JSON.stringify(deadSnapshot), { mode: 0o600 });
    await expect(harness.outbox.enqueue({ ...input, createdAt: now, expiresAt: now + 60_000 }))
      .rejects.toMatchObject({ code: 'outbox_conflict' });
    expect(await readJson(deadPath)).toMatchObject({ error: 'old_audit_error', deadAt: now - 100 });
    expect(await readJson(activePath)).toMatchObject({ state: 'active', id: 'ob_dup_enq' });

    // 过期 active + 旧 dead audit：冲突检查在 deadLetter 之前，旧 dead 不被 retention_expired 覆盖。
    const expiredActive = {
      ...activeSnapshot,
      createdAt: now - 10_000,
      expiresAt: now - 1_000,
    };
    await writeFile(activePath, JSON.stringify(expiredActive), { mode: 0o600 });
    await writeFile(deadPath, JSON.stringify(deadSnapshot), { mode: 0o600 });
    await expect(harness.outbox.enqueue({ ...input, createdAt: now, expiresAt: now + 60_000 }))
      .rejects.toMatchObject({ code: 'outbox_conflict' });
    expect(await readJson(deadPath)).toMatchObject({ error: 'old_audit_error', deadAt: now - 100 });
    expect(await readJson(activePath)).toMatchObject({ expiresAt: now - 1_000 });
  });

  it('simple-dead 重入队 atomic intent：write-active/clear-aside/rename-dead 故障后 recovery 无 active+dead 重复', async () => {
    for (const failPhase of ['enqueue-write-active', 'enqueue-clear-aside', 'enqueue-rename-dead'] as const) {
      let failOnce = true;
      const harness = await setup({
        replacementIoFault: (phase) => {
          if (phase === failPhase && failOnce) {
            failOnce = false;
            throw Object.assign(new Error(`${failPhase} failed`), { code: 'EIO' });
          }
        },
      });
      const now = harness.clock();
      const input = {
        id: 'ob_atomic_reenq',
        requestId: 'req_atomic_reenq',
        endpoint: '/internal-object',
        body: { kind: 'context_checkpoint', expectedRevision: 1 },
      };
      await harness.outbox.enqueue({ ...input, createdAt: now, expiresAt: now + 60_000 });
      await rm(join(harness.outbox.root, 'ob_atomic_reenq.json'), { force: true });
      await rm(join(harness.outbox.deadRoot, 'ob_atomic_reenq.json'), { force: true });
      await harness.outbox.enqueue({ ...input, createdAt: now, expiresAt: now + 60_000 });
      expect(await harness.outbox.deadLetter('ob_atomic_reenq', 'validation_failed')).toBe(true);
      await expect(harness.outbox.enqueue({ ...input, createdAt: now + 1, expiresAt: now + 60_000 }))
        .rejects.toMatchObject({ code: 'storage_full' });
      const restarted = new BoundedOutbox({
        root: join(harness.home, 'outbox'),
        deadRoot: join(harness.home, 'outbox', 'dead'),
        now: harness.clock,
      });
      await restarted.init();
      await restarted.recoverRotations({ now });
      const active = await readJson(join(harness.outbox.root, 'ob_atomic_reenq.json')).catch(() => null);
      const dead = await readJson(join(harness.outbox.deadRoot, 'ob_atomic_reenq.json')).catch(() => null);
      if (failPhase === 'enqueue-write-active') {
        expect(active).toBeNull();
        expect(dead).toMatchObject({ id: 'ob_atomic_reenq', state: 'dead', error: 'validation_failed' });
      } else if (failPhase === 'enqueue-clear-aside') {
        expect(active).toMatchObject({ id: 'ob_atomic_reenq', state: 'active', createdAt: now + 1 });
        expect(dead).toBeNull();
      } else {
        expect(active).toBeNull();
        expect(dead).toMatchObject({ id: 'ob_atomic_reenq', state: 'dead', error: 'validation_failed' });
      }
      expect((await readdir(harness.outbox.deadRoot)).some((name) => name.includes('reenqueue-aside'))).toBe(false);
      expect((await readdir(harness.outbox.revivalIntentRoot).catch(() => []))
        .filter((name) => name.endsWith('.json'))).toEqual([]);
      // 恢复后 doctor/projection 无重复 ID 冲突，且可正常再次入队。
      const project = await import('../../src/sidecar/local-layer.js');
      const projection = project.projectOutboxLineages([
        ...await restarted.list(),
        ...await restarted.listDead(),
      ]);
      expect(projection.get('ob_atomic_reenq')?.normalizationError).toBeUndefined();
    }
  });

  it('revival generation-exhausted terminal dead 不被 rollback 覆盖；reset 可成功', async () => {
    const harness = await setup();
    const now = harness.clock();
    await writeFile(join(harness.outbox.deadRoot, 'ob_gen_exhaust_dead.json'), JSON.stringify(legacyOutboxItem(harness, 'ob_gen_exhaust_dead', {
      lineageRootId: 'ob_gen_exhaust_dead',
      generation: 5,
      splitDepth: 0,
      parentId: null,
      state: 'dead',
      error: 'validation_failed',
      deadAt: now - 500,
    })), { mode: 0o600 });
    await arm(harness);
    await expect(harness.outbox.rotateBodyChangeForCli('ob_gen_exhaust_dead', {
      expectedRevision: 2,
      now,
    })).rejects.toMatchObject({ code: 'rebuild_generation_exhausted' });
    expect(await harness.outbox.get('ob_gen_exhaust_dead')).toBeNull();
    expect(await readJson(join(harness.outbox.deadRoot, 'ob_gen_exhaust_dead.json'))).toMatchObject({
      id: 'ob_gen_exhaust_dead',
      state: 'dead',
      generation: 6,
      error: 'rebuild_generation_exhausted',
    });
    const reset = await harness.outbox.resetLineageForCli('ob_gen_exhaust_dead', { now });
    expect(reset).toMatchObject({
      id: 'ob_gen_exhaust_dead',
      state: 'active',
      generation: 0,
      parentId: null,
    });
  });

  it('revival definition fence：active 缺失时同 ID 不同定义 dead 不被 originalDead 覆盖；active 扩展字段不一致也不删除', async () => {
    const harness = await setup();
    const now = harness.clock();
    const originalDead = legacyOutboxItem(harness, 'ob_revive_dead_fence', {
      lineageRootId: 'ob_revive_dead_fence',
      generation: 0,
      parentId: null,
      state: 'dead',
      error: 'validation_failed',
      deadAt: now - 500,
    }) as any;
    const revived = {
      ...originalDead,
      state: 'active',
      createdAt: now,
      meta: { manualRotationRevive: true, manualRotationRevivedAt: now },
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
    };
    for (const key of ['deadAt', 'error']) delete revived[key];
    await mkdir(harness.outbox.revivalIntentRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(harness.outbox.revivalIntentRoot, 'ob_revive_dead_fence.json'), JSON.stringify({
      version: 1,
      id: 'ob_revive_dead_fence',
      createdAt: now,
      lineageRootId: 'ob_revive_dead_fence',
      originalDead,
      revived,
    }), { mode: 0o600 });
    const laterDead = {
      ...originalDead,
      requestId: 'req_later_dead_definition',
      body: { kind: 'context_checkpoint', expectedRevision: 99 },
      createdAt: now + 50,
      error: 'later_dead_error',
      deadAt: now + 60,
    };
    await writeFile(join(harness.outbox.deadRoot, 'ob_revive_dead_fence.json'), JSON.stringify(laterDead), { mode: 0o600 });
    await harness.outbox.recoverRotations({ now: now + 100 });
    expect(await readJson(join(harness.outbox.deadRoot, 'ob_revive_dead_fence.json'))).toMatchObject({
      requestId: 'req_later_dead_definition',
      error: 'later_dead_error',
      createdAt: now + 50,
    });
    expect(await readdir(harness.outbox.revivalIntentRoot)).toEqual([]);

    // active 分支扩展字段 fence：同 core 但 attempts 不同，不得 rollback 删除。
    const activeLater = {
      ...revived,
      id: 'ob_revive_active_fence',
      requestId: 'req_revive_active_fence',
      lineageRootId: 'ob_revive_active_fence',
      attempts: 2,
      lastError: 'later_attempt',
    };
    const activeOriginal = {
      ...originalDead,
      id: 'ob_revive_active_fence',
      requestId: 'req_revive_active_fence',
      lineageRootId: 'ob_revive_active_fence',
    };
    const activeRevived = {
      ...revived,
      id: 'ob_revive_active_fence',
      requestId: 'req_revive_active_fence',
      lineageRootId: 'ob_revive_active_fence',
    };
    await writeFile(join(harness.outbox.revivalIntentRoot, 'ob_revive_active_fence.json'), JSON.stringify({
      version: 1,
      id: 'ob_revive_active_fence',
      createdAt: now,
      lineageRootId: 'ob_revive_active_fence',
      originalDead: activeOriginal,
      revived: activeRevived,
    }), { mode: 0o600 });
    const activeLaterPath = join(harness.outbox.root, 'ob_revive_active_fence.json');
    await writeFile(activeLaterPath, JSON.stringify({ ...activeLater, meta: { ...revived.meta } }), { mode: 0o600 });
    await harness.outbox.recoverRotations({ now: now + 200 });
    expect(await readJson(activeLaterPath)).toMatchObject({
      attempts: 2,
      lastError: 'later_attempt',
      state: 'active',
    });
    expect(await readJson(join(harness.outbox.deadRoot, 'ob_revive_active_fence.json')).catch(() => null)).toBeNull();
  });

  it('CLI 方法内部 lease/marker guards：rebuild/requeue/resolve/purge/rotate 不依赖 pre-lock', async () => {
    const harness = await setup();
    const now = harness.clock();
    await enqueueParent(harness);
    const itemPath = join(harness.outbox.root, 'ob_parent.json');
    const raw = await readJson(itemPath);
    await writeFile(itemPath, JSON.stringify({ ...raw, replayLeaseUntil: now + 60_000, replayLeaseOwner: 'live' }), { mode: 0o600 });
    await expect(harness.outbox.rebuildForCli('ob_parent', { now })).rejects.toMatchObject({ code: 'outbox_in_flight' });
    await expect(harness.outbox.requeueForCli('ob_parent', { now })).rejects.toMatchObject({ code: 'outbox_in_flight' });
    await expect(harness.outbox.purgeForCli('ob_parent', { now })).rejects.toMatchObject({ code: 'outbox_in_flight' });
    await expect(harness.outbox.resolveAmbiguousForCli('ob_parent', { now })).rejects.toMatchObject({ code: 'outbox_in_flight' });
    await expect(harness.outbox.rotateBodyChangeForCli('ob_parent', { expectedRevision: 2, now }))
      .rejects.toMatchObject({ code: 'outbox_in_flight' });

    const blocked = {
      ...raw,
      replayLeaseUntil: 0,
      meta: { lineageNormalizationError: 'blocked edge' },
    };
    await writeFile(itemPath, JSON.stringify(blocked), { mode: 0o600 });
    await writeFile(join(harness.outbox.root, 'ob_parent_ambiguous_child.json'), JSON.stringify({
      ...legacyOutboxItem(harness, 'ob_parent_ambiguous_child', {
        lineageRootId: 'ob_parent',
        parentId: 'ob_parent',
        generation: 1,
        state: 'active',
      }),
    }), { mode: 0o600 });
    await expect(harness.outbox.rebuildForCli('ob_parent', { now })).rejects.toMatchObject({ code: 'lineage_normalization_blocked' });
    await expect(harness.outbox.resolveAmbiguousForCli('ob_parent', { now })).rejects.toMatchObject({ code: 'lineage_normalization_blocked' });
  });

  it('CLI revive intent cleanup：purge 删除 dangling revive-intents，reset 对未收口 intent fail closed', async () => {
    const harness = await setup();
    const now = harness.clock();
    await enqueueParent(harness);
    await mkdir(harness.outbox.revivalIntentRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(harness.outbox.revivalIntentRoot, 'ob_parent.json'), JSON.stringify({
      version: 1,
      id: 'ob_parent',
    }), { mode: 0o600 });
    const reset = await harness.outbox.resetLineageForCli('ob_parent', { now }).catch((error) => error);
    expect(reset).toMatchObject({ code: 'rotation_conflict' });
    expect(await readJson(join(harness.outbox.revivalIntentRoot, 'ob_parent.json'))).toMatchObject({ id: 'ob_parent' });
    const purged = await harness.outbox.purgeForCli('ob_parent', { now });
    expect(purged.removed).toBeGreaterThanOrEqual(2);
    await expect(readFile(join(harness.outbox.revivalIntentRoot, 'ob_parent.json'), 'utf-8')).rejects.toThrow();
    expect(await harness.outbox.get('ob_parent')).toBeNull();
  });

  it('P1-7 CLI purge 对 normalization-blocked pending parent fail closed，不删除唯一 parent', async () => {
    const harness = await setup();
    const now = harness.clock();
    const pendingPath = join(harness.outbox.replacementPendingRoot, 'ob_blocked_pending.json');
    const child = legacyOutboxItem(harness, 'ob_blocked_pending_child', {
      requestId: 'req_blocked_pending_child',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      lineageRootId: 'ob_blocked_pending',
      generation: 0,
      splitDepth: 1,
      parentId: 'ob_blocked_pending',
      state: 'active',
      meta: { replacementOf: 'ob_blocked_pending' },
    });
    const parent = legacyOutboxItem(harness, 'ob_blocked_pending', {
      lineageRootId: 'ob_blocked_pending',
      generation: 0,
      splitDepth: 0,
      parentId: null,
      state: 'pending',
      meta: { lineageNormalizationError: 'blocked edge' },
      replacementIntent: {
        version: 1,
        accepted: true,
        reason: 'permanent_mixed',
        createdAt: now - 500,
        owner: 'owner',
        parentId: 'ob_blocked_pending',
        lineageRootId: 'ob_blocked_pending',
        generation: 0,
        child,
        childBodyHash: outboxBodyHash(child.body),
        childRequestId: child.requestId,
        error: 'validation_failed',
        failure: {
          code: 'validation_failed',
          message: 'permanent',
          at: now - 500,
          retryable: false,
          disposition: 'permanent',
          stage: 'settle',
        },
      },
    });
    await mkdir(harness.outbox.replacementPendingRoot, { recursive: true, mode: 0o700 });
    await writeFile(pendingPath, JSON.stringify(parent), { mode: 0o600 });
    await expect(harness.outbox.purgeForCli('ob_blocked_pending', { now }))
      .rejects.toMatchObject({ code: 'lineage_normalization_blocked' });
    expect(await readJson(pendingPath)).toMatchObject({ id: 'ob_blocked_pending' });
    expect(await readJson(join(harness.outbox.root, 'ob_blocked_pending_child.json')).catch(() => null)).toBeNull();
  });

  it('P1-8 replacement rollback clear-child 二次失败：parent 保持 pending+intent，不出现双 active leaf', async () => {
    const gate = new LifecycleGate();
    const harness = await setup({
      lifecycle: gate,
      replacementFault: (phase) => {
        if (phase === 'child-written') gate.beginDrain('test-drain');
      },
      replacementIoFault: (phase) => {
        if (phase === 'clear-child') {
          throw Object.assign(new Error('clear child EIO'), { code: 'EIO' });
        }
      },
    });
    await enqueueParent(harness);
    const now = harness.clock();
    await expect(harness.outbox.replaceWithRetryChild('ob_parent', {
      id: 'ob_double_active_child',
      requestId: 'req_double_active_child',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
    }, { error: 'validation_failed', failure: failure(now) })).rejects.toMatchObject({ code: 'storage_full' });
    const active = await harness.outbox.list();
    expect(active.map((entry) => entry.id)).toEqual(['ob_double_active_child']);
    expect(await harness.outbox.get('ob_parent')).toBeNull();
    const pendingPath = join(harness.outbox.replacementPendingRoot, 'ob_parent.json');
    expect(await readJson(pendingPath)).toMatchObject({
      id: 'ob_parent',
      state: 'pending',
      replacementIntent: { parentId: 'ob_parent' },
    });
    gate.resume();
    const restarted = new BoundedOutbox({
      root: join(harness.home, 'outbox'),
      deadRoot: join(harness.home, 'outbox', 'dead'),
      now: harness.clock,
    });
    await restarted.init();
    await restarted.recoverRotations({ now });
    expect((await restarted.list()).map((entry) => entry.id)).toEqual(['ob_double_active_child']);
    expect(await restarted.getDead('ob_parent')).toMatchObject({ state: 'dead' });
  });

  it('P1-9 revival recovery 不吞 rotation_lock_held：保留 intent/active 并明确 blocked，解锁后重试收口', async () => {
    const harness = await setup();
    const now = harness.clock();
    const originalDead = legacyOutboxItem(harness, 'ob_revive_locked', {
      lineageRootId: 'ob_revive_locked',
      generation: 0,
      splitDepth: 0,
      parentId: null,
      state: 'dead',
      error: 'validation_failed',
      deadAt: now - 500,
    }) as any;
    const revived = {
      ...originalDead,
      state: 'active',
      createdAt: now,
      meta: { manualRotationRevive: true, manualRotationRevivedAt: now },
    };
    delete revived.deadAt;
    delete revived.error;
    await mkdir(harness.outbox.revivalIntentRoot, { recursive: true, mode: 0o700 });
    const intentPath = join(harness.outbox.revivalIntentRoot, 'ob_revive_locked.json');
    await writeFile(intentPath, JSON.stringify({
      version: 1,
      id: 'ob_revive_locked',
      createdAt: now,
      lineageRootId: 'ob_revive_locked',
      originalDead,
      revived,
    }), { mode: 0o600 });
    await writeFile(join(harness.outbox.root, 'ob_revive_locked.json'), JSON.stringify(revived), { mode: 0o600 });
    const lockPath = await writeLegacyLock(harness.home, 'ob_revive_locked', now);
    await expect(harness.outbox.recoverRotations({ now }))
      .rejects.toMatchObject({ code: 'rotation_lock_held' });
    expect(await readJson(intentPath)).toMatchObject({ id: 'ob_revive_locked' });
    expect(await readJson(join(harness.outbox.root, 'ob_revive_locked.json')))
      .toMatchObject({ state: 'active' });
    expect(await readJson(join(harness.outbox.deadRoot, 'ob_revive_locked.json')).catch(() => null)).toBeNull();
    await rm(lockPath, { force: true });
    await harness.outbox.recoverRotations({ now });
    expect(await readJson(join(harness.outbox.deadRoot, 'ob_revive_locked.json')))
      .toMatchObject({ state: 'dead' });
    expect(await readJson(join(harness.outbox.root, 'ob_revive_locked.json')).catch(() => null)).toBeNull();
    expect(await readFile(intentPath, 'utf-8').catch(() => null)).toBeNull();
  });

  it('P1-10 dead→active 四路径共享 atomic intent：rebuild/requeue/reset write-active/clear-aside 故障可恢复', async () => {
    for (const failPhase of ['enqueue-write-active', 'enqueue-clear-aside'] as const) {
      for (const kind of ['rebuild', 'requeue', 'reset'] as const) {
        let failOnce = true;
        const harness = await setup({
          replacementIoFault: (phase) => {
            if (phase === failPhase && failOnce) {
              failOnce = false;
              throw Object.assign(new Error(`${failPhase} failed`), { code: 'EIO' });
            }
          },
        });
        const now = harness.clock();
        const id = `ob_atomic_${kind}`;
        const deadItem = legacyOutboxItem(harness, id, {
          lineageRootId: id,
          generation: kind === 'reset' ? 6 : 0,
          splitDepth: 0,
          parentId: null,
          state: 'dead',
          error: kind === 'reset' ? 'rebuild_generation_exhausted' : 'validation_failed',
          deadAt: now - 500,
        });
        await writeFile(join(harness.outbox.deadRoot, `${id}.json`), JSON.stringify(deadItem), { mode: 0o600 });
        const run = kind === 'rebuild'
          ? () => harness.outbox.rebuildForCli(id, { now })
          : kind === 'requeue'
            ? () => harness.outbox.requeueForCli(id, { now })
            : () => harness.outbox.resetLineageForCli(id, { now });
        await expect(run()).rejects.toMatchObject({ code: 'storage_full' });
        const intentPath = join(harness.outbox.revivalIntentRoot, `${id}.json`);
        if (failPhase === 'enqueue-write-active') {
          // 非崩溃失败会先恢复原 dead 并清理 intent；绝不留 active+dead 双态。
          expect(await readJson(join(harness.outbox.root, `${id}.json`)).catch(() => null)).toBeNull();
          expect(await readJson(join(harness.outbox.deadRoot, `${id}.json`))).toMatchObject({
            id,
            state: 'dead',
          });
          expect(await readFile(intentPath, 'utf-8').catch(() => null)).toBeNull();
        } else {
          // clear-aside 失败：active 已写、aside+intent 待 recovery 幂等清理。
          expect(await readJson(join(harness.outbox.root, `${id}.json`))).toMatchObject({ id, state: 'active' });
          expect(await readJson(intentPath)).toMatchObject({ id, kind: 'reenqueue' });
        }
        const restarted = new BoundedOutbox({
          root: join(harness.home, 'outbox'),
          deadRoot: join(harness.home, 'outbox', 'dead'),
          now: harness.clock,
        });
        await restarted.init();
        await restarted.recoverRotations({ now });
        const activeFile = await readJson(join(harness.outbox.root, `${id}.json`)).catch(() => null);
        const deadFile = await readJson(join(harness.outbox.deadRoot, `${id}.json`)).catch(() => null);
        if (failPhase === 'enqueue-write-active') {
          expect(activeFile).toBeNull();
          expect(deadFile).toMatchObject({ id, state: 'dead' });
        } else {
          expect(activeFile).toMatchObject({ id, state: 'active' });
          expect(deadFile).toBeNull();
        }
        expect(await readFile(intentPath, 'utf-8').catch(() => null)).toBeNull();
        expect((await readdir(harness.outbox.deadRoot)).some((name) => name.includes('reenqueue-aside'))).toBe(false);
      }
    }
  });

  it('P2 listNeedsFinalize 过滤 blocked lineage marker/dead needsFinalize，保留 raw audit 与正常项', async () => {
    const harness = await setup();
    const now = harness.clock();
    const blockedDead = legacyOutboxItem(harness, 'ob_blocked_finalize_dead', {
      lineageRootId: 'ob_blocked_finalize_dead',
      generation: 0,
      splitDepth: 0,
      parentId: null,
      state: 'dead',
      error: 'validation_failed',
      deadAt: now - 500,
      meta: {
        needsFinalize: true,
        finalizeOutcome: 'dead',
        lineageNormalizationError: 'blocked edge',
      },
    });
    await writeFile(join(harness.outbox.deadRoot, 'ob_blocked_finalize_dead.json'), JSON.stringify(blockedDead), { mode: 0o600 });
    const reconcilePath = join(harness.outbox.reconcileRoot, 'ob_blocked_finalize_dead.json');
    await mkdir(harness.outbox.reconcileRoot, { recursive: true, mode: 0o700 });
    await writeFile(reconcilePath, JSON.stringify({
      version: 1,
      id: 'ob_blocked_finalize_dead',
      outcome: 'dead',
      attempts: 1,
      at: now,
      item: { ...blockedDead, body: {} },
    }), { mode: 0o600 });
    const normalDead = legacyOutboxItem(harness, 'ob_normal_finalize_dead', {
      lineageRootId: 'ob_normal_finalize_dead',
      generation: 0,
      splitDepth: 0,
      parentId: null,
      state: 'dead',
      error: 'validation_failed',
      deadAt: now - 500,
      meta: { needsFinalize: true, finalizeOutcome: 'dead' },
    });
    await writeFile(join(harness.outbox.deadRoot, 'ob_normal_finalize_dead.json'), JSON.stringify(normalDead), { mode: 0o600 });
    const pending = await harness.outbox.listNeedsFinalize();
    expect(pending.map((entry) => entry.item.id)).toEqual(['ob_normal_finalize_dead']);
    // raw audit 文件未被清理/改写。
    expect(await readJson(reconcilePath)).toMatchObject({ id: 'ob_blocked_finalize_dead' });
    expect(await readJson(join(harness.outbox.deadRoot, 'ob_blocked_finalize_dead.json')))
      .toMatchObject({ meta: { lineageNormalizationError: 'blocked edge' } });
  });

  it('P2 resolveAmbiguousNotCommitted 遵守 lease/marker guard，不清理 blocked/leased ambiguous 元数据', async () => {
    const harness = await setup();
    const now = harness.clock();
    const ambiguous = { code: 'timeout', at: now - 100, possibleCommit: true };
    const blockedItem = legacyOutboxItem(harness, 'ob_resolve_blocked', {
      lineageRootId: 'ob_resolve_blocked',
      generation: 0,
      splitDepth: 0,
      parentId: null,
      state: 'active',
      ambiguousUnresolved: ambiguous,
      meta: { lineageNormalizationError: 'blocked edge' },
    });
    const blockedPath = join(harness.outbox.root, 'ob_resolve_blocked.json');
    await writeFile(blockedPath, JSON.stringify(blockedItem), { mode: 0o600 });
    await expect(harness.outbox.resolveAmbiguousNotCommitted('ob_resolve_blocked', { now }))
      .rejects.toMatchObject({ code: 'lineage_normalization_blocked' });
    expect((await readJson(blockedPath)).ambiguousUnresolved).toEqual(ambiguous);

    const leasedItem = legacyOutboxItem(harness, 'ob_resolve_leased', {
      lineageRootId: 'ob_resolve_leased',
      generation: 0,
      splitDepth: 0,
      parentId: null,
      state: 'active',
      ambiguousUnresolved: ambiguous,
      replayLeaseUntil: now + 60_000,
      replayLeaseOwner: 'live-owner',
    });
    const leasedPath = join(harness.outbox.root, 'ob_resolve_leased.json');
    await writeFile(leasedPath, JSON.stringify(leasedItem), { mode: 0o600 });
    expect(await harness.outbox.resolveAmbiguousNotCommitted('ob_resolve_leased', { now })).toBeNull();
    expect((await readJson(leasedPath)).ambiguousUnresolved).toEqual(ambiguous);
  });

  it('P2 rollbackRevivalIntent active 分支 dead 定义/终态 fence：不覆盖已有 later dead', async () => {
    const harness = await setup();
    const now = harness.clock();
    const originalDead = legacyOutboxItem(harness, 'ob_revive_active_dead_fence', {
      lineageRootId: 'ob_revive_active_dead_fence',
      generation: 0,
      splitDepth: 0,
      parentId: null,
      state: 'dead',
      error: 'validation_failed',
      deadAt: now - 500,
    }) as any;
    const revived = {
      ...originalDead,
      state: 'active',
      createdAt: now,
      meta: { manualRotationRevive: true, manualRotationRevivedAt: now },
    };
    delete revived.deadAt;
    delete revived.error;
    await mkdir(harness.outbox.revivalIntentRoot, { recursive: true, mode: 0o700 });
    const intentPath = join(harness.outbox.revivalIntentRoot, 'ob_revive_active_dead_fence.json');
    await writeFile(intentPath, JSON.stringify({
      version: 1,
      id: 'ob_revive_active_dead_fence',
      createdAt: now,
      lineageRootId: 'ob_revive_active_dead_fence',
      originalDead,
      revived,
    }), { mode: 0o600 });
    await writeFile(join(harness.outbox.root, 'ob_revive_active_dead_fence.json'), JSON.stringify(revived), { mode: 0o600 });
    const laterDead = {
      ...originalDead,
      requestId: 'req_later_dead_fence',
      body: { kind: 'context_checkpoint', expectedRevision: 77 },
      createdAt: now + 50,
      error: 'later_dead_error',
      deadAt: now + 60,
    };
    const deadPath = join(harness.outbox.deadRoot, 'ob_revive_active_dead_fence.json');
    await writeFile(deadPath, JSON.stringify(laterDead), { mode: 0o600 });
    await harness.outbox.recoverRotations({ now: now + 100 });
    expect(await readJson(deadPath)).toMatchObject({
      requestId: 'req_later_dead_fence',
      error: 'later_dead_error',
      createdAt: now + 50,
    });
    await expect(readFile(intentPath, 'utf-8')).rejects.toThrow();
  });

  it('P2 remove 遵守 recoveryBlocked/lease/执行 fence 与 lineage 写临界区', async () => {
    const harness = await setup();
    const now = harness.clock();
    const blockedId = 'ob_remove_blocked';
    const blockedPath = join(harness.outbox.root, `${blockedId}.json`);
    await writeFile(blockedPath, JSON.stringify(legacyOutboxItem(harness, blockedId, {
      state: 'active',
      lineageRootId: blockedId,
      generation: 0,
      splitDepth: 0,
      parentId: null,
      meta: { lineageNormalizationError: 'blocked edge' },
    })), { mode: 0o600 });
    expect(await harness.outbox.remove(blockedId)).toBe(false);
    expect(await readJson(blockedPath)).toMatchObject({ id: blockedId });

    const leasedId = 'ob_remove_leased';
    const leasedPath = join(harness.outbox.root, `${leasedId}.json`);
    await writeFile(leasedPath, JSON.stringify(legacyOutboxItem(harness, leasedId, {
      state: 'active',
      lineageRootId: leasedId,
      generation: 0,
      splitDepth: 0,
      parentId: null,
      replayLeaseUntil: now + 60_000,
      replayLeaseOwner: 'live-owner',
    })), { mode: 0o600 });
    expect(await harness.outbox.remove(leasedId)).toBe(false);
    expect(await readJson(leasedPath)).toMatchObject({ id: leasedId });

    const gatedId = 'ob_remove_recovery_gate';
    const gatedPath = join(harness.outbox.root, `${gatedId}.json`);
    await writeFile(gatedPath, JSON.stringify(legacyOutboxItem(harness, gatedId, {
      state: 'active',
      lineageRootId: gatedId,
      generation: 0,
      splitDepth: 0,
      parentId: null,
    })), { mode: 0o600 });
    harness.outbox.setRecoveryBlocked(true);
    expect(await harness.outbox.remove(gatedId)).toBe(false);
    expect(await readJson(gatedPath)).toMatchObject({ id: gatedId });
    harness.outbox.setRecoveryBlocked(false);
    expect(await harness.outbox.remove(gatedId)).toBe(true);
    await expect(readFile(gatedPath, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
 });

import { afterEach, describe, expect, it } from '@jest/globals';
import { appendFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BoundedOutbox,
  type OutboxRotationInput,
  type OutboxRotationPhase,
} from '../../src/sidecar/local-layer.js';
import { OutboxReplayer } from '../../src/sidecar/outbox-replayer.js';
import { lineageLockName } from '../../src/sidecar/outbox-rotation.js';

const homes: string[] = [];

afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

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
}: {
  readerFloor?: 'C1' | null;
  maxItems?: number;
  onSleep?: (ms: number) => void | Promise<void>;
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

  it('arm 后新出现 C1 reader：非 readOnly 拒绝，readOnly 可安全放行', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    const now = harness.clock();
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

    // readOnly C1 reader 不执行 outbox；其 start.lock 归属它时可安全放行。
    await writeFile(readerPath, JSON.stringify({ ...reader, readOnly: true }), { mode: 0o600 });
    const rotated = await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now));
    expect(rotated.child.id).toBe('ob_child');
    expect((await readJson(join(harness.home, 'outbox', 'replaced', 'ob_parent.json')))
      .replacedBy).toBe('ob_child');
  });

  it('readOnly C1 reader + 其 start.lock：自动 quiesce 直接 arm，随后 rotation 成功', async () => {
    const harness = await setup({ readerFloor: 'C1' });
    await enqueueParent(harness);
    const now = harness.clock();
    await writeFile(join(harness.home, 'outbox', 'readers', 'reader_readonly.json'), JSON.stringify({
      version: 'C1',
      instanceId: 'reader_readonly',
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now + 60_000,
      readOnly: true,
    }), { mode: 0o600 });
    await writeStartLock(harness.home, process.pid, now);

    const armed = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 });
    expect(armed).toMatchObject({ status: 'armed', reused: false });
    const rotated = await harness.outbox.rotateLineage(rotationInput(
      'ob_parent',
      'ob_child',
      harness.clock(),
    ));
    expect(rotated.child.id).toBe('ob_child');
    expect(await executableIds(harness.outbox)).toEqual(['ob_child']);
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
    await enqueueParent(harness);
    const originalListReaders = harness.outbox.listReaders.bind(harness.outbox);
    let listCalls = 0;
    harness.outbox.listReaders = async (...args) => {
      listCalls += 1;
      const readers = await originalListReaders(...args);
      // 第 2 次是持有 rotation lock 后的最终临界区检查；此后新出现的 start.lock
      // 必须被同一临界区再次扫描到并阻止写 arm。
      if (listCalls === 2) await writeStartLock(harness.home, process.pid, harness.clock());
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

  it('自动 quiesce：C1 reader/start.lock 消失后自动 arm，无需 --readers-stopped', async () => {
    let cleaned = false;
    let sleepHome = '';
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
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now + 60_000,
      readOnly: false,
    }), { mode: 0o600 });
    await writeStartLock(harness.home, process.pid, now);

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
    await enqueueParent(harness);
    const now = harness.clock();
    await writeFile(join(harness.home, 'outbox', 'readers', 'reader_legacy.json'), JSON.stringify({
      version: 'pre-C1',
      instanceId: 'reader_legacy',
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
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
      blockers: [expect.objectContaining({ kind: 'pre_c1_reader', pid: process.pid })],
    });
    await expect(readFile(join(harness.home, 'outbox', 'rotation.armed'), 'utf-8')).rejects.toThrow();
    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', now)))
      .rejects.toMatchObject({ code: 'rotation_blocked_reader_upgrade' });
  });

  it('自动 quiesce：无法归属到 C1 reader 的存活 start.lock 等待超时后明确 blocked', async () => {
    const harness = await setup({ readerFloor: 'C1' });
    await enqueueParent(harness);
    const now = harness.clock();
    await writeStartLock(harness.home, process.pid, now);

    const blocked = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 });
    expect(blocked).toMatchObject({
      status: 'blocked',
      code: 'rotation_blocked_reader_upgrade',
      reason: 'unattributed_lock',
      retryable: false,
      blockers: [expect.objectContaining({ kind: 'start_lock', pid: process.pid })],
    });
    await expect(readFile(join(harness.home, 'outbox', 'rotation.armed'), 'utf-8')).rejects.toThrow();

    await rm(join(harness.home, 'start.lock'), { force: true });
    const armed = await harness.outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 });
    expect(armed).toMatchObject({ status: 'armed', reused: false });
  });

  it('自动 quiesce：无归属 start.lock 在等待窗口内释放后自动 arm', async () => {
    let cleaned = false;
    let sleepHome = '';
    const harness = await setup({
      readerFloor: 'C1',
      onSleep: async () => {
        if (cleaned) return;
        cleaned = true;
        await rm(join(sleepHome, 'start.lock'), { force: true });
      },
    });
    sleepHome = harness.home;
    await writeStartLock(harness.home, process.pid, harness.clock());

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
    await enqueueParent(harness);
    const now = harness.clock();
    const readerPath = join(harness.home, 'outbox', 'readers', 'reader_active_lock.json');
    await writeFile(readerPath, JSON.stringify({
      version: 'C1',
      instanceId: 'reader_active_lock',
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
      startedAt: now,
      heartbeatAt: now,
      leaseUntil: now + 60_000,
      readOnly: false,
    }), { mode: 0o600 });
    await writeStartLock(harness.home, process.pid, now);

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
    await enqueueParent(harness);
    const now = harness.clock();
    await writeFile(join(harness.home, 'outbox', 'readers', 'reader_live.json'), JSON.stringify({
      version: 'C1',
      instanceId: 'reader_live',
      pid: process.pid,
      processStartTime: currentProcessStartTime(),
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

  it('rotation 幂等 replaced.replacedBy 路径校验 tuple：篡改 child 时拒绝返回', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    const rotated = await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock()));
    expect(rotated.child.id).toBe('ob_child');
    const childPath = join(harness.outbox.root, 'ob_child.json');
    const child = await readJson(childPath);
    await writeFile(childPath, JSON.stringify({ ...child, parentId: 'ob_wrong_parent' }), { mode: 0o600 });
    await expect(harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock())))
      .rejects.toMatchObject({ code: 'rotation_conflict' });
  });
});

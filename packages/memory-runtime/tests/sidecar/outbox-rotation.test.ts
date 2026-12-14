import { afterEach, describe, expect, it } from '@jest/globals';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BoundedOutbox,
  type OutboxRotationInput,
  type OutboxRotationPhase,
} from '../../src/sidecar/local-layer.js';
import { OutboxReplayer } from '../../src/sidecar/outbox-replayer.js';
import {
  OUTBOX_ROTATION_LOCK_LEASE_MS,
  lineageLockName,
} from '../../src/sidecar/outbox-rotation.js';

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
}: { readerFloor?: 'C1' | null; maxItems?: number } = {}): Promise<RotationHarness> {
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

  it('mutation lock 与 lineage lock 都会拒绝并发 rotation', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    await arm(harness);
    const now = harness.clock();
    const lock = {
      version: 1,
      owner: 'other',
      pid: process.pid,
      processStartTime: 1,
      acquiredAt: now,
      leaseUntil: now + OUTBOX_ROTATION_LOCK_LEASE_MS,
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

  it('pre-C1 已加载 parent 后 rollback：旧 reader 不会看到 parent+child 双 leaf', async () => {
    const harness = await setup();
    await enqueueParent(harness);
    // 旧 reader 在 rotation 前加载了 parent。
    const loaded = await oldReaderScan(harness.outbox);
    expect(loaded).toEqual(['ob_parent']);
    await arm(harness);
    await harness.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', harness.clock()));
    // 旧 reader 下一次扫描（0.3.5 rollback）只看到 child，不会再次执行 parent。
    const rescanned = await oldReaderScan(harness.outbox);
    expect(rescanned).toEqual(['ob_child']);
    expect(rescanned).not.toContain('ob_parent');
    const executed = new Set<string>();
    for (const id of [...loaded, ...rescanned]) {
      expect(executed.has(id)).toBe(false);
      executed.add(id);
    }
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

  it('readerFloor=C1 且无 lease/全部 C1 时自动放行；混入旧版本心跳时仍需 arm', async () => {
    const auto = await setup({ readerFloor: 'C1' });
    await enqueueParent(auto);
    const autoResult = await auto.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', auto.clock()));
    expect(autoResult.child.id).toBe('ob_child');

    const mixed = await setup({ readerFloor: 'C1' });
    await enqueueParent(mixed);
    await writeFile(join(mixed.home, 'outbox', 'readers', 'legacy.json'), JSON.stringify({
      version: 'pre-C1',
      instanceId: 'legacy',
      pid: process.pid,
      processStartTime: 1,
      startedAt: mixed.clock(),
      heartbeatAt: mixed.clock(),
      leaseUntil: mixed.clock() + 60_000,
      readOnly: false,
    }), { mode: 0o600 });
    await expect(mixed.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', mixed.clock())))
      .rejects.toMatchObject({ code: 'rotation_blocked_reader_upgrade' });
    await rm(join(mixed.home, 'outbox', 'readers', 'legacy.json'), { force: true });
    await arm(mixed);
    expect((await mixed.outbox.rotateLineage(rotationInput('ob_parent', 'ob_child', mixed.clock()))).child.id)
      .toBe('ob_child');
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

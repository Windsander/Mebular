import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BoundedOutbox, SidecarLocalLayer } from '../../src/sidecar/local-layer.js';
import { CapabilityClientError } from '../../src/sidecar/capability-client.js';
import { LifecycleGate } from '../../src/sidecar/lifecycle-gate.js';
import { OutboxReplayer } from '../../src/sidecar/outbox-replayer.js';
import { aggregateOutboxDiagnostics } from '../../src/sidecar/settlement.js';

const homes: string[] = [];

afterEach(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

async function setup(now: () => number, { readerFloor }: { readerFloor?: 'C1' | null } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'mebular-outbox-replayer-deadline-'));
  homes.push(home);
  const outbox = new BoundedOutbox({
    root: join(home, 'outbox'),
    deadRoot: join(home, 'outbox', 'dead'),
    now,
    ...(readerFloor !== undefined ? { readerFloor } : {}),
  });
  await outbox.init();
  return { home, outbox };
}

function successClient() {
  return {
    post: jest.fn(async () => ({
      data: { created: 1, results: [] },
    })),
  } as any;
}

describe('OutboxReplayer deadline 与 replay lease', () => {
  it('负例：已过期操作不得发送网络请求', async () => {
    const clock = 1_000;
    const { outbox } = await setup(() => clock);
    await outbox.enqueue({
      id: 'ob_expired_before_send',
      requestId: 'req_expired_before_send',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock - 10,
      expiresAt: clock,
    });
    const client = successClient();
    const summary = await new OutboxReplayer({ outbox, client, now: () => clock }).replayOnce();

    expect(client.post).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ dead: 1, settled: 0, remaining: 0 });
    expect(await outbox.deadStats()).toMatchObject({ items: 1 });
  });

  it('负例：cleanup 与成功响应并发不得产生 active+dead 或 committed+dead 双态', async () => {
    let clock = 10_000;
    const { outbox } = await setup(() => clock);
    await outbox.enqueue({
      id: 'ob_inflight_success',
      requestId: 'req_inflight_success',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 1_000,
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const client = {
      post: jest.fn(async () => {
        markStarted();
        await gate;
        return { data: { created: 1, results: [] } };
      }),
    } as any;
    const replayer = new OutboxReplayer({ outbox, client, now: () => clock });
    const replay = replayer.replayOnce();
    await started;

    clock += 1_001;
    expect(await outbox.cleanup(clock)).toEqual({ expired: 0, deadRemoved: 0 });
    expect(await outbox.stats()).toMatchObject({ items: 1 });
    expect(await outbox.deadStats()).toMatchObject({ items: 0 });

    release();
    const summary = await replay;
    expect(summary).toMatchObject({ settled: 1, dead: 0, remaining: 0 });
    expect(await outbox.stats()).toMatchObject({ items: 0 });
    expect(await outbox.deadStats()).toMatchObject({ items: 0 });
  });

  it('负例：响应期间到期的 partial 结果按 dead 汇总，不无限 retry', async () => {
    let clock = 15_000;
    const { outbox } = await setup(() => clock);
    await outbox.enqueue({
      id: 'ob_partial_deadline',
      requestId: 'req_partial_deadline',
      endpoint: '/detail',
      body: { items: [{ clientItemId: 'det_partial' }] },
      createdAt: clock,
      expiresAt: clock + 1_000,
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const client = {
      post: jest.fn(async () => {
        markStarted();
        await gate;
        return { data: { results: [], failed: 1, partial: true } };
      }),
    } as any;
    const replay = new OutboxReplayer({
      outbox,
      client,
      now: () => clock,
      onSettled: () => false,
    }).replayOnce();
    await started;
    clock += 1_001;
    release();
    expect(await replay).toMatchObject({ settled: 0, retried: 0, dead: 1, remaining: 0 });
    expect(await outbox.deadStats()).toMatchObject({ items: 1 });
  });

  it('负例：成功响应晚于 lease/cleanup 时 renew 失败直接 skipped，不写回/不删 dead', async () => {
    let clock = 12_000;
    const { outbox } = await setup(() => clock);
    await outbox.enqueue({
      id: 'ob_late_success_cleanup',
      requestId: 'req_late_success_cleanup',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 1_000,
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const client = {
      post: jest.fn(async () => {
        markStarted();
        await gate;
        return { data: { created: 1, results: [] } };
      }),
    } as any;
    const replay = new OutboxReplayer({ outbox, client, now: () => clock }).replayOnce();
    await started;

    clock += 61_000;
    expect(await outbox.cleanup(clock)).toEqual({ expired: 1, deadRemoved: 0 });
    expect(await outbox.deadStats()).toMatchObject({ items: 1 });

    release();
    expect(await replay).toMatchObject({ settled: 0, dead: 0, remaining: 0 });
    expect(await outbox.stats()).toMatchObject({ items: 0 });
    // 晚到成功不能越过 renew 校验删除已清理的 dead 副本。
    expect(await outbox.deadStats()).toMatchObject({ items: 1 });
  });

  it('负例：capability timeout 超过 60s 时 replay lease 覆盖整个请求，cleanup 不得提前 dead', async () => {
    let clock = 17_000;
    const { outbox } = await setup(() => clock);
    await outbox.enqueue({
      id: 'ob_timeout_over_lease',
      requestId: 'req_timeout_over_lease',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 1_000,
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const client = {
      timeoutMs: 120_000,
      post: jest.fn(async () => {
        markStarted();
        await gate;
        return { data: { created: 1, results: [] } };
      }),
    } as any;
    const replay = new OutboxReplayer({ outbox, client, now: () => clock }).replayOnce();
    await started;

    clock += 61_000;
    expect(await outbox.cleanup(clock)).toEqual({ expired: 0, deadRemoved: 0 });
    expect(await outbox.stats()).toMatchObject({ items: 1 });
    expect(await outbox.deadStats()).toMatchObject({ items: 0 });

    release();
    expect(await replay).toMatchObject({ settled: 1, dead: 0, remaining: 0 });
    expect(await outbox.deadStats()).toMatchObject({ items: 0 });
  });

  it('负例：崩溃遗留 lease 到期后可用同一幂等键恢复，不永久卡住', async () => {
    let clock = 20_000;
    const { outbox } = await setup(() => clock);
    await outbox.enqueue({
      id: 'ob_crash_lease',
      requestId: 'req_crash_lease',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 120_000,
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const crashedClient = {
      post: jest.fn(async () => {
        markStarted();
        await firstGate;
        return { data: { created: 1, results: [] } };
      }),
    } as any;
    const first = new OutboxReplayer({ outbox, client: crashedClient, now: () => clock }).replayOnce();
    await started;

    const recoveryClient = successClient();
    const recovery = new OutboxReplayer({ outbox, client: recoveryClient, now: () => clock });
    expect(await recovery.replayOnce()).toMatchObject({ settled: 0, remaining: 1 });
    expect(recoveryClient.post).not.toHaveBeenCalled();

    clock += 61_000;
    expect(await recovery.replayOnce()).toMatchObject({ settled: 1, dead: 0, remaining: 0 });
    expect(recoveryClient.post).toHaveBeenCalledWith('/write', expect.anything(), {
      idempotencyKey: 'req_crash_lease',
      retries: 0,
    });

    releaseFirst();
    await first;
    expect(await outbox.deadStats()).toMatchObject({ items: 0 });
  });

  it('负例：旧 lease attempt 的 retry/permanent/success 都不能修改 B 的活动项', async () => {
    for (const scenario of ['retry', 'dead', 'success'] as const) {
      let clock = 100_000;
      const { outbox } = await setup(() => clock);
      const id = `ob_owner_${scenario}`;
      await outbox.enqueue({
        id,
        requestId: `req_owner_${scenario}`,
        endpoint: '/write',
        body: { items: [] },
        createdAt: clock,
        expiresAt: clock + 300_000,
      });

      let markAStarted!: () => void;
      const aStarted = new Promise<void>((resolve) => { markAStarted = resolve; });
      let releaseA!: () => void;
      const aGate = new Promise<void>((resolve) => { releaseA = resolve; });
      const aClient = {
        post: jest.fn(async () => {
          markAStarted();
          await aGate;
          if (scenario === 'dead') {
            throw new CapabilityClientError('validation_failed', 'permanent failure', {
              status: 422,
              retryable: false,
            });
          }
          return { data: { created: 1, results: [] } };
        }),
      } as any;
      const aReplay = new OutboxReplayer({
        outbox,
        client: aClient,
        now: () => clock,
        ...(scenario === 'retry' ? { onSettled: () => false } : {}),
      }).replayOnce();
      await aStarted;

      clock += 61_000;
      let markBStarted!: () => void;
      const bStarted = new Promise<void>((resolve) => { markBStarted = resolve; });
      let releaseB!: () => void;
      const bGate = new Promise<void>((resolve) => { releaseB = resolve; });
      const bClient = {
        post: jest.fn(async () => {
          markBStarted();
          await bGate;
          return { data: { created: 1, results: [] } };
        }),
      } as any;
      const bReplay = new OutboxReplayer({ outbox, client: bClient, now: () => clock }).replayOnce();
      await bStarted;
      const leasedB = await outbox.get(id);
      expect(leasedB?.replayLeaseOwner).toEqual(expect.any(String));

      releaseA();
      expect(await aReplay).toMatchObject({ settled: 0, dead: 0, retried: 0, remaining: 1 });
      const afterA = await outbox.get(id);
      expect(afterA).toMatchObject({
        replayLeaseOwner: leasedB!.replayLeaseOwner,
        replayLeaseUntil: leasedB!.replayLeaseUntil,
        attempts: 0,
        lastError: null,
      });
      expect(afterA?.nextAttemptAt).toBeUndefined();
      expect(await outbox.deadStats()).toMatchObject({ items: 0 });

      releaseB();
      expect(await bReplay).toMatchObject({ settled: 1, remaining: 0 });
    }
  });
});

describe('OutboxReplayer renew/onSettled 竞态', () => {
  it('arm 过期后 replay 前 heartbeat 刷新为 active，并发出真实 POST', async () => {
    let clock = 100_000;
    const { outbox } = await setup(() => clock, { readerFloor: 'C1' });
    await outbox.enqueue({
      id: 'ob_arm_expire_post',
      requestId: 'req_arm_expire_post',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 300_000,
    });
    const arm = await outbox.armRotation({ readersStopped: true, now: clock, ttlMs: 1_000 });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const client = {
      post: jest.fn(async () => {
        markStarted();
        await gate;
        return { data: { created: 1, results: [] } };
      }),
    } as any;
    const replayer = new OutboxReplayer({ outbox, client, now: () => clock });
    expect(await replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(client.post).not.toHaveBeenCalled();
    const armedReader = (await outbox.listReaders(clock))[0]!;
    expect(armedReader).toMatchObject({
      readOnly: true,
      armId: arm.id,
      armGeneration: arm.generation,
      armExpiresAt: arm.expiresAt,
    });

    clock += 2_000;
    const replay = replayer.replayOnce();
    await started;
    const refreshed = (await outbox.listReaders(clock))[0]!;
    expect(refreshed).toMatchObject({ readOnly: false });
    expect(refreshed.armId).toBeUndefined();
    expect(refreshed.armGeneration).toBeUndefined();
    expect(refreshed.armExpiresAt).toBeUndefined();
    expect(await outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 })).toMatchObject({
      status: 'blocked',
      code: 'rotation_blocked_reader_upgrade',
      reason: 'external_controller_required',
    });
    release();
    expect(await replay).toMatchObject({ settled: 1, dead: 0, remaining: 0 });
    expect(client.post).toHaveBeenCalledTimes(1);
  });

  it('renewReplayLease=false（parent 已 retired/lease 丢失）时跳过 onSettled，不改写 outbox', async () => {
    const clock = 4_000;
    const { outbox } = await setup(() => clock);
    await outbox.enqueue({
      id: 'ob_renew_lost',
      requestId: 'req_renew_lost',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 300_000,
    });
    const onSettled = jest.fn(async () => true);
    const replayer = new OutboxReplayer({
      outbox,
      client: { post: async () => ({ data: { results: [], created: 1 } }) } as any,
      onSettled,
      now: () => clock,
    });
    outbox.renewReplayLease = async () => false;
    const summary = await replayer.replayOnce();
    expect(summary).toMatchObject({ settled: 0, retried: 0, dead: 0, remaining: 1 });
    expect(onSettled).not.toHaveBeenCalled();
    expect(await outbox.get('ob_renew_lost')).toMatchObject({ attempts: 0 });
    expect(await outbox.deadCount()).toBe(0);
  });
});

describe('OutboxReplayer reader stop 竞态', () => {
  it('stop 完成后 replayOnce 不注册 heartbeat、不执行 outbox', async () => {
    const clock = 5_000;
    const { outbox } = await setup(() => clock);
    const replayer = new OutboxReplayer({ outbox, client: null, now: () => clock });
    await replayer.replayOnce();
    expect(await outbox.listReaders(clock)).toHaveLength(1);

    await replayer.stop({ flushMs: 0 });
    await replayer.waitForDrain();
    expect(await outbox.listReaders(clock)).toHaveLength(0);

    // stop 后外部仍可能调用 replayOnce：不得晚注册复活 reader，也不得无心跳执行 outbox。
    const summary = await replayer.replayOnce();
    expect(summary).toMatchObject({ settled: 0, retried: 0, dead: 0 });
    expect(await outbox.listReaders(clock)).toHaveLength(0);

    // 显式 start()（sidecar resume）重新激活后才恢复注册。
    replayer.start();
    await replayer.replayOnce();
    expect(await outbox.listReaders(clock)).toHaveLength(1);
    await replayer.stop({ flushMs: 0 });
    await replayer.waitForDrain();
    expect(await outbox.listReaders(clock)).toHaveLength(0);
  });

  it.each([0, 20])('stop flushMs=%s + in-flight replay：heartbeat 保留到 settle，quiesce 不提前 arm', async (flushMs) => {
    const clock = 7_000;
    const { home, outbox } = await setup(() => clock, { readerFloor: 'C1' });
    await outbox.enqueue({
      id: 'ob_stop_inflight',
      requestId: 'req_stop_inflight',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 300_000,
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const client = {
      post: jest.fn(async () => {
        markStarted();
        await gate;
        return { data: { created: 1, results: [] } };
      }),
    } as any;
    const replayer = new OutboxReplayer({ outbox, client, now: () => clock });
    const replay = replayer.replayOnce();
    await started;

    await replayer.stop({ flushMs });
    expect(replayer.draining).toBe(true);
    // draining 期间 start() 不得抢占/注册第二个 reader；仅 cleanup 完成后显式 start 才恢复。
    replayer.start();
    const readers = await outbox.listReaders(clock);
    expect(readers).toHaveLength(1);
    expect(readers[0]).toMatchObject({ pid: process.pid, readOnly: false });
    expect(readers[0]!.leaseUntil).toBe(clock + 60_000);
    expect(await outbox.get('ob_stop_inflight')).toMatchObject({ attempts: 0 });
    expect(client.post).toHaveBeenCalledTimes(1);

    // in-flight 未结束时 quiesce 必须被 live heartbeat 阻止，不能写 arm。
    expect(await replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0, remaining: 1 });
    expect(client.post).toHaveBeenCalledTimes(1);
    expect(await outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 })).toMatchObject({
      status: 'blocked',
      code: 'rotation_blocked_reader_upgrade',
      reason: 'external_controller_required',
    });
    await expect(readFile(join(home, 'outbox', 'rotation.armed'), 'utf-8')).rejects.toThrow();
    await expect(outbox.rotateLineage({
      parentId: 'ob_stop_inflight',
      childId: 'ob_stop_child',
      requestId: 'req_stop_child',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      maxLeaseWaitMs: 0,
    })).rejects.toMatchObject({ code: 'rotation_blocked_reader_upgrade' });

    release();
    expect(await replay).toMatchObject({ settled: 1, retried: 0, dead: 0, remaining: 0 });
    await replayer.waitForDrain();
    expect(replayer.draining).toBe(false);
    expect(await outbox.listReaders(clock)).toHaveLength(0);
    expect(await outbox.get('ob_stop_inflight')).toBeNull();
    expect(await outbox.deadStats()).toMatchObject({ items: 0 });
    expect(client.post).toHaveBeenCalledTimes(1);

    // cleanup 完成后显式 start 才恢复注册；再次 stop 清掉 heartbeat。
    replayer.start();
    await replayer.replayOnce();
    expect(await outbox.listReaders(clock)).toHaveLength(1);
    await replayer.stop({ flushMs: 0 });
    await replayer.waitForDrain();
    expect(await outbox.listReaders(clock)).toHaveLength(0);

    // heartbeat 删除后 quiesce 才能 arm；同一 parent id 重新入队后只 rotation 一次。
    expect(await outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 }))
      .toMatchObject({ status: 'armed', reused: false });
    await outbox.enqueue({
      id: 'ob_stop_inflight',
      requestId: 'req_stop_inflight_2',
      endpoint: '/write',
      body: { items: [], afterDrain: true },
      createdAt: clock,
      expiresAt: clock + 300_000,
    });
    const rotated = await outbox.rotateLineage({
      parentId: 'ob_stop_inflight',
      childId: 'ob_stop_child',
      requestId: 'req_stop_child',
      endpoint: '/write',
      body: { items: [], afterDrain: true },
      createdAt: clock,
      maxLeaseWaitMs: 0,
    });
    expect(rotated.child.id).toBe('ob_stop_child');
    expect((await outbox.list()).map((item) => item.id)).toEqual(['ob_stop_child']);
  }, 10_000);

  it('stop 总预算：stuck registerReader 不会挂起 stop，超时保持 draining', async () => {
    const clock = 9_000;
    const { outbox } = await setup(() => clock, { readerFloor: 'C1' });
    const originalRegister = outbox.registerReader.bind(outbox);
    let startedRegister!: () => void;
    const registerStarted = new Promise<void>((resolve) => { startedRegister = resolve; });
    let releaseRegister!: () => void;
    const registerGate = new Promise<void>((resolve) => { releaseRegister = resolve; });
    outbox.registerReader = async (...args) => {
      startedRegister();
      await registerGate;
      return originalRegister(...args);
    };
    const replayer = new OutboxReplayer({ outbox, client: null, now: () => clock });
    replayer.start();
    await registerStarted;

    const begun = Date.now();
    await replayer.stop({ flushMs: 20 });
    expect(Date.now() - begun).toBeLessThan(1_500);
    expect(replayer.draining).toBe(true);

    releaseRegister();
    await replayer.waitForDrain();
    expect(replayer.draining).toBe(false);
    expect(await outbox.listReaders(clock)).toHaveLength(0);
  }, 5_000);

  it('stop 总预算：stuck heartbeatReader 保留 heartbeat 直到释放，quiesce 不 arm', async () => {
    const clock = 9_100;
    const { outbox } = await setup(() => clock, { readerFloor: 'C1' });
    const replayer = new OutboxReplayer({ outbox, client: null, now: () => clock });
    await replayer.replayOnce();
    const instanceId = (replayer as unknown as { readerInstanceId: string }).readerInstanceId;
    const originalHeartbeat = outbox.heartbeatReader.bind(outbox);
    let heartbeatStarted!: () => void;
    const startedHeartbeat = new Promise<void>((resolve) => { heartbeatStarted = resolve; });
    let releaseHeartbeat!: () => void;
    const heartbeatGate = new Promise<void>((resolve) => { releaseHeartbeat = resolve; });
    outbox.heartbeatReader = async (...args) => {
      heartbeatStarted();
      await heartbeatGate;
      return originalHeartbeat(...args);
    };
    const heartbeat = outbox.heartbeatReader(instanceId, { now: clock }).catch(() => undefined);
    const internal = replayer as unknown as { trackReaderOp: (op: Promise<unknown>) => Promise<unknown> };
    internal.trackReaderOp(heartbeat);
    await startedHeartbeat;

    await replayer.stop({ flushMs: 20 });
    expect(replayer.draining).toBe(true);
    expect(await outbox.listReaders(clock)).toHaveLength(1);
    expect(await outbox.quiesceReadersAndArmRotation({ timeoutMs: 0 })).toMatchObject({
      status: 'blocked',
      code: 'rotation_blocked_reader_upgrade',
      reason: 'external_controller_required',
    });

    releaseHeartbeat();
    await replayer.waitForDrain();
    expect(replayer.draining).toBe(false);
    expect(await outbox.listReaders(clock)).toHaveLength(0);
  }, 5_000);

  it('stop flush reject 时仍走统一收口：不误报 stopped、不丢 pending、删除 heartbeat', async () => {
    const clock = 9_200;
    const { outbox } = await setup(() => clock, { readerFloor: 'C1' });
    await outbox.enqueue({
      id: 'ob_stop_reject',
      requestId: 'req_stop_reject',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 300_000,
    });
    let leaseEntered!: () => void;
    const entered = new Promise<void>((resolve) => { leaseEntered = resolve; });
    let rejectLease!: (error: Error) => void;
    const leaseGate = new Promise<never>((_resolve, reject) => { rejectLease = reject; });
    outbox.acquireReplayLease = async () => {
      leaseEntered();
      return leaseGate;
    };
    const replayer = new OutboxReplayer({
      outbox,
      client: { post: async () => ({ data: { results: [], created: 1 } }) } as any,
      now: () => clock,
    });
    const replayError = replayer.replayOnce().catch((error) => error);
    await entered;
    const stopping = replayer.stop({ flushMs: 100 });
    rejectLease(new Error('lease boom'));

    expect(await replayError).toMatchObject({ message: 'lease boom' });
    await expect(stopping).resolves.toBeUndefined();
    expect(replayer.draining).toBe(false);
    expect(await outbox.listReaders(clock)).toHaveLength(0);
    expect(await outbox.get('ob_stop_reject')).toMatchObject({ attempts: 0 });
  }, 5_000);

  it('stop 期间 start() 不留下定时器；stop 完成后仍可显式 start 恢复', async () => {
    const clock = 8_000;
    const { outbox } = await setup(() => clock);
    const originalUnregister = outbox.unregisterReader.bind(outbox);
    let unregisterEntered!: () => void;
    const entered = new Promise<void>((resolve) => { unregisterEntered = resolve; });
    let releaseUnregister!: () => void;
    const unregisterGate = new Promise<void>((resolve) => { releaseUnregister = resolve; });
    outbox.unregisterReader = async (instanceId: string) => {
      unregisterEntered();
      await unregisterGate;
      return originalUnregister(instanceId);
    };

    const replayer = new OutboxReplayer({ outbox, client: null, now: () => clock });
    await replayer.replayOnce();
    expect(await outbox.listReaders(clock)).toHaveLength(1);

    const begun = Date.now();
    const stopping = replayer.stop({ flushMs: 0 });
    const secondStop = replayer.stop({ flushMs: 0 });
    expect(secondStop).toBe(stopping);
    // 最后 unregisterReader 也受同一绝对 deadline 约束：stop 不得被 gate 卡住。
    await stopping;
    expect(Date.now() - begun).toBeLessThan(1_000);
    expect(replayer.draining).toBe(true);
    await entered;
    // draining 期间 start() 不得抢占生命周期/留下 heartbeat 定时器。
    replayer.start();
    expect(replayer.draining).toBe(true);
    releaseUnregister();
    await replayer.waitForDrain();
    expect(replayer.draining).toBe(false);
    expect(await outbox.listReaders(clock)).toHaveLength(0);

    outbox.unregisterReader = originalUnregister;
    // stop 完成后显式 start() 才恢复（sidecar resume 语义）。
    replayer.start();
    await replayer.replayOnce();
    expect(await outbox.listReaders(clock)).toHaveLength(1);
    await replayer.stop({ flushMs: 0 });
    await replayer.waitForDrain();
    expect(await outbox.listReaders(clock)).toHaveLength(0);
  });

  it('draining 时再次 stop 等待同一 drain 收口，不立即 resolve', async () => {
    const clock = 9_000;
    const { outbox } = await setup(() => clock);
    const originalUnregister = outbox.unregisterReader.bind(outbox);
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    outbox.unregisterReader = async (instanceId: string) => {
      enteredResolve();
      await gate;
      return originalUnregister(instanceId);
    };
    const replayer = new OutboxReplayer({ outbox, client: null, now: () => clock });
    await replayer.replayOnce();
    await replayer.stop({ flushMs: 0 });
    expect(replayer.draining).toBe(true);
    await entered;

    let secondSettled = false;
    const second = replayer.stop({ flushMs: 0 }).then(() => { secondSettled = true; });
    const third = replayer.stop({ flushMs: 0 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(secondSettled).toBe(false);
    release();
    await Promise.all([second, third]);
    expect(secondSettled).toBe(true);
    expect(replayer.draining).toBe(false);
    expect(await outbox.listReaders(clock)).toHaveLength(0);
    await expect(replayer.stop({ flushMs: 0 })).resolves.toBeUndefined();
    outbox.unregisterReader = originalUnregister;
  });

  it('stop 窗口内启动的 replayOnce 晚注册不会在 unregister 后复活 reader', async () => {
    const clock = 6_000;
    const { outbox } = await setup(() => clock);
    const originalRegister = outbox.registerReader.bind(outbox);
    const originalUnregister = outbox.unregisterReader.bind(outbox);
    let registerAttempts = 0;
    let unregisterEntered!: () => void;
    const entered = new Promise<void>((resolve) => { unregisterEntered = resolve; });
    let releaseUnregister!: () => void;
    const unregisterGate = new Promise<void>((resolve) => { releaseUnregister = resolve; });
    let markUnregisterCompleted!: () => void;
    const unregisterCompleted = new Promise<void>((resolve) => {
      markUnregisterCompleted = resolve;
    });

    outbox.unregisterReader = async (instanceId: string) => {
      unregisterEntered();
      await unregisterGate;
      try {
        return await originalUnregister(instanceId);
      } finally {
        markUnregisterCompleted();
      }
    };
    // 旧实现的 replayOnce 会在 stop 窗口晚注册；这里把注册压到 unregister 完成之后，
    // 确定性复现“stop 返回后 heartbeat 又被写回”的竞态。
    outbox.registerReader = async (...args) => {
      registerAttempts += 1;
      await unregisterCompleted;
      return originalRegister(...args);
    };

    const replayer = new OutboxReplayer({ outbox, client: null, now: () => clock });
    const stopping = replayer.stop({ flushMs: 0 });
    await entered;
    const replay = replayer.replayOnce();
    await Promise.resolve();
    releaseUnregister();
    await stopping;
    await replayer.waitForDrain();
    await replay;

    expect(registerAttempts).toBe(0);
    expect(await outbox.listReaders(clock)).toHaveLength(0);
  });
});

describe('WP1 x WP2 lifecycle gates', () => {
  async function setupLayer(now: () => number, gate: LifecycleGate) {
    const home = await mkdtemp(join(tmpdir(), 'mebular-outbox-lifecycle-'));
    homes.push(home);
    const layer = new SidecarLocalLayer({
      root: join(home, 'memory-runtime'),
      lifecycle: gate,
      now,
    });
    await layer.init();
    return { home, layer };
  }

  it('drain 后 completeReplay 三种终态均 skipped，不写 dead/attempts/lease/staging', async () => {
    const clock = 20_000;
    const gate = new LifecycleGate();
    const { layer } = await setupLayer(() => clock, gate);
    await layer.outbox.enqueue({
      id: 'ob_drain_terminal',
      requestId: 'req_drain_terminal',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
    });
    const lease = await layer.outbox.acquireReplayLease('ob_drain_terminal', {
      now: clock,
      leaseMs: 60_000,
    });
    expect(lease.state).toBe('acquired');
    const owner = lease.state === 'acquired' ? lease.item.replayLeaseOwner : undefined;
    const before = JSON.stringify(await layer.outbox.get('ob_drain_terminal'));
    const stagingBefore = (await layer.store.stats()).stagingChunks;

    gate.beginDrain('test');
    gate.finishDrain();

    for (const outcome of ['settled', 'retry', 'dead'] as const) {
      expect(await layer.outbox.completeReplay('ob_drain_terminal', {
        outcome,
        owner,
        now: clock,
        error: 'drained',
        retryDelayMs: 1,
      })).toBe('skipped');
      expect(JSON.stringify(await layer.outbox.get('ob_drain_terminal'))).toBe(before);
      expect(await layer.outbox.deadCount()).toBe(0);
      expect((await layer.store.stats()).stagingChunks).toBe(stagingBefore);
    }

    // mode_mismatch/drain 后所有出站写入口都拒绝。
    expect(await layer.outbox.recordAttempt('ob_drain_terminal', { error: 'x' })).toBeNull();
    expect(await layer.outbox.deadLetter('ob_drain_terminal', 'x')).toBe(false);
    await expect(layer.outbox.enqueue({
      id: 'ob_after_drain',
      requestId: 'req_after_drain',
      endpoint: '/write',
      body: {},
    })).rejects.toMatchObject({ code: 'lifecycle_blocked' });
  });

  it('mode_mismatch/replay 竞态：不 recordAttempt、不 deadLetter、不新增 outbox', async () => {
    const clock = 25_000;
    const gate = new LifecycleGate();
    const { layer } = await setupLayer(() => clock, gate);
    await layer.outbox.enqueue({
      id: 'ob_mode_mismatch',
      requestId: 'req_mode_mismatch',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
    });
    const recordAttempt = jest.spyOn(layer.outbox, 'recordAttempt');
    const deadLetter = jest.spyOn(layer.outbox, 'deadLetter');
    const client = {
      post: jest.fn(async () => {
        throw new CapabilityClientError('mode_mismatch', 'revoked', {
          status: 409,
          retryable: false,
        });
      }),
    } as any;

    const summary = await new OutboxReplayer({ outbox: layer.outbox, client, now: () => clock }).replayOnce();

    expect(summary).toMatchObject({ settled: 0, retried: 0, dead: 0, remaining: 1 });
    expect(recordAttempt).not.toHaveBeenCalled();
    expect(deadLetter).not.toHaveBeenCalled();
    expect(await layer.outbox.get('ob_mode_mismatch')).toMatchObject({
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
    });
    expect(await layer.outbox.deadCount()).toBe(0);
    expect(await layer.outbox.stats()).toMatchObject({ items: 1 });
  });

  it('恢复后同一 requestId 只结算一次，提交后 lease 随 active 删除', async () => {
    let clock = 30_000;
    const gate = new LifecycleGate();
    const { layer } = await setupLayer(() => clock, gate);
    await layer.outbox.enqueue({
      id: 'ob_resume_once',
      requestId: 'req_resume_once',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let calls = 0;
    const keys: Array<string | undefined> = [];
    const client = {
      post: jest.fn(async (_endpoint: string, _body: unknown, options?: { idempotencyKey?: string }) => {
        calls += 1;
        keys.push(options?.idempotencyKey);
        if (calls === 1) {
          markStarted();
          await firstGate;
        }
        return { data: { created: 1, results: [] } };
      }),
    } as any;
    const onSettled = jest.fn(async () => true);
    const replayer = new OutboxReplayer({
      outbox: layer.outbox,
      client,
      now: () => clock,
      lifecycle: gate,
      onSettled,
    });

    const first = replayer.replayOnce();
    await started;
    gate.beginDrain('test');
    gate.finishDrain();
    releaseFirst();
    expect(await first).toMatchObject({ settled: 0, retried: 0, dead: 0, remaining: 1 });
    expect(await layer.outbox.get('ob_resume_once')).toMatchObject({
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
    });
    expect(onSettled).not.toHaveBeenCalled();

    gate.resume();
    clock += 61_000;
    expect(await replayer.replayOnce()).toMatchObject({ settled: 1, retried: 0, dead: 0, remaining: 0 });
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(client.post).toHaveBeenCalledTimes(2);
    expect(keys).toEqual(['req_resume_once', 'req_resume_once']);
    expect(await layer.outbox.get('ob_resume_once')).toBeNull();
    expect(await layer.outbox.deadCount()).toBe(0);
  });

  it('旧 lease generation 的晚到成功跨 drain/resume：记 late ambiguous，不调用 onSettled', async () => {
    const clock = 35_000;
    const gate = new LifecycleGate();
    const { layer } = await setupLayer(() => clock, gate);
    await layer.outbox.enqueue({
      id: 'ob_stale_generation',
      requestId: 'req_stale_generation',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 300_000,
    });
    let release!: () => void;
    const postGate = new Promise<void>((resolve) => { release = resolve; });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const client = {
      post: jest.fn(async () => {
        markStarted();
        await postGate;
        return { data: { created: 1, results: [] } };
      }),
    } as any;
    const onSettled = jest.fn(async () => true);
    const replayer = new OutboxReplayer({ outbox: layer.outbox, client, now: () => clock, lifecycle: gate, onSettled });
    const replay = replayer.replayOnce();
    await started;
    gate.beginDrain('test');
    gate.finishDrain();
    gate.resume();
    release();
    expect(await replay).toMatchObject({ settled: 0, retried: 0, dead: 0, remaining: 1 });
    expect(onSettled).not.toHaveBeenCalled();
    expect(gate.ambiguous).toBe(true);
    expect(gate.ambiguity).toContain('replay_late_success');
    // 旧 generation 歧义必须在后续 beginDrain/finishDrain/resume 后仍保持暴露，不能静默清除。
    gate.beginDrain('next-cycle');
    expect(gate.lateAmbiguous).toBe(true);
    expect(gate.ambiguous).toBe(true);
    expect(gate.ambiguity).toContain('replay_late_success');
    gate.finishDrain();
    gate.resume();
    expect(gate.lateAmbiguous).toBe(true);
    expect(gate.ambiguous).toBe(true);
    expect(gate.lateAmbiguity).toContain('replay_late_success');
    expect(await layer.outbox.get('ob_stale_generation')).toMatchObject({
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
    });
  });
});

describe('outbox conflict diagnostics', () => {
  it('queued revision_mismatch 保留 409 诊断并显式 dead，不 rebase 原 revision', async () => {
    const clock = 40_000;
    const { outbox } = await setup(() => clock);
    await outbox.enqueue({
      id: 'ob_revision_conflict',
      requestId: 'req_stable_revision',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 3, threadId: 't1' },
      createdAt: clock,
      expiresAt: clock + 120_000,
      meta: { kind: 'object' },
    });
    const client = {
      post: jest.fn(async () => {
        throw new CapabilityClientError('revision_mismatch', 'checkpoint revision 冲突', {
          status: 409,
          retryable: true,
          details: {
            agentId: 'opencode',
            threadId: 't1',
            currentRevision: 4,
            expectedRevision: 3,
          },
        });
      }),
    } as any;

    const summary = await new OutboxReplayer({ outbox, client, now: () => clock }).replayOnce();
    expect(client.post).toHaveBeenCalledTimes(1);
    expect(client.post).toHaveBeenCalledWith('/internal-object', expect.objectContaining({ expectedRevision: 3 }), {
      idempotencyKey: 'req_stable_revision',
      retries: 0,
    });
    expect(summary).toMatchObject({ settled: 0, retried: 0, dead: 1, remaining: 0 });
    expect(summary.errors[0]).toMatchObject({
      code: 'revision_mismatch',
      status: 409,
      disposition: 'conflict',
      stage: 'replay',
      details: {
        currentRevision: 4,
        expectedRevision: 3,
        threadId: 't1',
      },
    });

    const dead = await outbox.getDead('ob_revision_conflict');
    expect(dead).toMatchObject({
      requestId: 'req_stable_revision',
      body: { expectedRevision: 3 },
      error: 'revision_mismatch',
      failureStage: 'replay',
      lastFailure: {
        code: 'revision_mismatch',
        details: { currentRevision: 4, expectedRevision: 3 },
      },
    });
    const diagnostics = aggregateOutboxDiagnostics([], [dead!], clock);
    expect(diagnostics.lastConflict).toMatchObject({
      code: 'revision_mismatch',
      operation: 'checkpoint',
      requestId: 'req_stable_revision',
      currentRevision: 4,
      expectedRevision: 3,
    });
    expect(diagnostics.deadReasons).toEqual([{ reason: 'revision_mismatch', count: 1 }]);
  });

  it('checkpoint_lease_held 只做有限协作重试，随后显式 dead', async () => {
    let clock = 50_000;
    const { outbox } = await setup(() => clock);
    await outbox.enqueue({
      id: 'ob_lease_conflict',
      requestId: 'req_stable_lease',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 2 },
      createdAt: clock,
      expiresAt: clock + 600_000,
    });
    const client = {
      post: jest.fn(async () => {
        throw new CapabilityClientError('checkpoint_lease_held', 'checkpoint 租约被其他 host 持有', {
          status: 409,
          retryable: true,
          details: { hostId: 'h_other', until: clock + 100 },
        });
      }),
    } as any;
    const replayer = new OutboxReplayer({ outbox, client, now: () => clock });

    let calls = 0;
    for (; calls < 10; calls += 1) {
      const summary = await replayer.replayOnce();
      if (summary.dead > 0) break;
      const item = await outbox.get('ob_lease_conflict');
      expect(item).not.toBeNull();
      clock = Math.max(clock + 1, item?.nextAttemptAt ?? clock + 1);
    }

    expect(calls).toBeLessThan(10);
    expect(client.post).toHaveBeenCalledTimes(calls + 1);
    const dead = await outbox.getDead('ob_lease_conflict');
    expect(dead).toMatchObject({
      requestId: 'req_stable_lease',
      error: 'checkpoint_lease_held',
      lastFailure: {
        code: 'checkpoint_lease_held',
        disposition: 'conflict',
        details: { hostId: 'h_other' },
      },
    });
    const diagnostics = aggregateOutboxDiagnostics([], [dead!], clock);
    expect(diagnostics.lastConflict).toMatchObject({
      code: 'checkpoint_lease_held',
      hostId: 'h_other',
      expectedRevision: 2,
    });
  });

  it('ambiguous partial 只提示可能已提交与对账，不伪造 committed', async () => {
    const clock = 60_000;
    const { outbox } = await setup(() => clock);
    await outbox.enqueue({
      id: 'ob_partial_ambiguous',
      requestId: 'req_partial_ambiguous',
      endpoint: '/detail',
      body: { items: [{ clientItemId: 'det_1' }] },
      createdAt: clock,
      expiresAt: clock + 600_000,
      meta: { kind: 'detail' },
    });
    const client = {
      post: jest.fn(async () => ({ data: { results: [], failed: 1, partial: true } })),
    } as any;
    const summary = await new OutboxReplayer({
      outbox,
      client,
      now: () => clock,
      onSettled: () => false,
    }).replayOnce();
    expect(summary).toMatchObject({ settled: 0, retried: 1, dead: 0, remaining: 1 });
    expect(summary.errors[0]).toMatchObject({
      code: 'partial_failure',
      disposition: 'ambiguous',
      possibleCommit: true,
      stage: 'settle',
    });

    const active = (await outbox.list())[0]!;
    const diagnostics = aggregateOutboxDiagnostics([active], [], clock);
    expect(diagnostics.ambiguous).toHaveLength(1);
    expect(diagnostics.ambiguous[0]).toMatchObject({
      requestId: 'req_partial_ambiguous',
      operation: 'detail',
      possiblyCommitted: true,
      hint: 'may_have_been_committed',
      reconciliation: 'read_authoritative_objects',
    });
    expect(diagnostics.ambiguous[0]).not.toHaveProperty('committed');
  });

  it('post 已成功但 onSettled 普通 Error：有界重试而非 dead，恢复后正常 finalize', async () => {
    let clock = 65_000;
    const { outbox } = await setup(() => clock);
    await outbox.enqueue({
      id: 'ob_settle_plain_error',
      requestId: 'req_settle_plain_error',
      endpoint: '/write',
      body: { items: [{ clientItemId: 'rec_1' }] },
      createdAt: clock,
      expiresAt: clock + 600_000,
      meta: { kind: 'record' },
    });
    let settledAttempts = 0;
    const onSettled = jest.fn(async () => {
      settledAttempts += 1;
      if (settledAttempts === 1) throw new Error('local cache readback failed');
      return true;
    });
    const onComplete = jest.fn(async (_item: any, _outcome: any) => undefined);
    const client = {
      post: jest.fn(async () => ({ data: { created: 1, results: [{ status: 'created', id: 'rec_1' }] } })),
    } as any;
    const replayer = new OutboxReplayer({
      outbox,
      client,
      now: () => clock,
      onSettled,
      onComplete,
    });

    const first = await replayer.replayOnce();
    expect(first).toMatchObject({ settled: 0, retried: 1, dead: 0, remaining: 1 });
    expect(first.errors[0]).toMatchObject({
      code: 'internal',
      disposition: 'retryable',
      stage: 'settle',
      possibleCommit: true,
    });
    const retried = await outbox.get('ob_settle_plain_error');
    expect(retried).toMatchObject({
      requestId: 'req_settle_plain_error',
      attempts: 1,
      lastFailure: {
        code: 'internal',
        disposition: 'retryable',
        stage: 'settle',
        possibleCommit: true,
      },
    });
    expect(await outbox.deadStats()).toMatchObject({ items: 0 });
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ id: 'ob_settle_plain_error' }), 'retry');
    expect(onComplete).not.toHaveBeenCalledWith(expect.anything(), 'dead');

    clock = Math.max(clock + 1, retried?.nextAttemptAt ?? clock + 1);
    const second = await replayer.replayOnce();
    expect(second).toMatchObject({ settled: 1, retried: 0, dead: 0, remaining: 0 });
    expect(onSettled).toHaveBeenCalledTimes(2);
    expect(await outbox.get('ob_settle_plain_error')).toBeNull();
    expect(await outbox.deadStats()).toMatchObject({ items: 0 });
  });

  it('dead 按操作/endpoint 聚合且暴露最老年龄与原因', async () => {
    let clock = 70_000;
    const { outbox } = await setup(() => clock);
    await outbox.enqueue({
      id: 'ob_dead_detail',
      requestId: 'req_dead_detail',
      endpoint: '/detail',
      body: { items: [] },
      createdAt: clock - 10_000,
      expiresAt: clock + 60_000,
      meta: { kind: 'detail' },
    });
    expect(await outbox.deadLetter('ob_dead_detail', 'validation_failed')).toBe(true);
    clock += 5_000;
    await outbox.enqueue({
      id: 'ob_dead_record',
      requestId: 'req_dead_record',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock - 2_000,
      expiresAt: clock + 60_000,
      meta: { kind: 'record' },
    });
    expect(await outbox.deadLetter('ob_dead_record', 'retention_expired')).toBe(true);

    const dead = await outbox.listDead();
    const diagnostics = aggregateOutboxDiagnostics([], dead, clock);
    expect(diagnostics.dead).toBe(2);
    expect(diagnostics.deadOldestAgeMs).toBe(5_000);
    expect(diagnostics.deadReasons).toEqual([
      { reason: 'retention_expired', count: 1 },
      { reason: 'validation_failed', count: 1 },
    ]);
    expect(diagnostics.byOperation).toEqual(expect.arrayContaining([
      expect.objectContaining({ operation: 'detail', endpoint: '/detail', dead: 1 }),
      expect.objectContaining({ operation: 'record', endpoint: '/write', dead: 1 }),
    ]));
    expect(diagnostics.byEndpoint).toEqual(expect.arrayContaining([
      expect.objectContaining({ operation: 'detail', endpoint: '/detail', dead: 1 }),
      expect.objectContaining({ operation: 'record', endpoint: '/write', dead: 1 }),
    ]));
  });

  it('onSettled 内部 dead 结果保留逐项真实 code；boolean false 仍是原批 retry', async () => {
    const clock = 75_000;
    const { outbox } = await setup(() => clock);
    await outbox.enqueue({
      id: 'ob_callback_dead', requestId: 'req_callback_dead', endpoint: '/write',
      body: { items: [{ clientItemId: 'cand_dead' }] }, createdAt: clock,
    });
    const client = {
      post: jest.fn(async () => ({ data: { results: [], created: 0, failed: 0 } })),
    } as any;
    const onComplete = jest.fn(async (_item: any, _outcome: any) => undefined);
    const summary = await new OutboxReplayer({
      outbox, client, now: () => clock,
      onSettled: () => ({
        outcome: 'dead',
        failure: {
          code: 'domain_write_forbidden', message: 'item rejected', at: clock,
          retryable: false, disposition: 'permanent', stage: 'settle',
        },
      }),
      onComplete,
    }).replayOnce();

    expect(summary).toMatchObject({ dead: 1, retried: 0, remaining: 0 });
    expect(summary.errors[0]).toMatchObject({ code: 'domain_write_forbidden', disposition: 'permanent' });
    expect(await outbox.getDead('ob_callback_dead')).toMatchObject({
      requestId: 'req_callback_dead', error: 'domain_write_forbidden',
      lastFailure: { code: 'domain_write_forbidden', stage: 'settle' },
    });
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ id: 'ob_callback_dead' }), 'dead');
  });
});

describe('OutboxReplayer draining late-generation ambiguity', () => {
  it('stale generation 晚到成功在 draining（acceptsWork=false）也记持久 lateAmbiguity，resume 不清除', async () => {
    const clock = 36_000;
    const gate = new LifecycleGate();
    const home = await mkdtemp(join(tmpdir(), 'mebular-outbox-drain-late-'));
    homes.push(home);
    const layer = new SidecarLocalLayer({
      root: join(home, 'memory-runtime'),
      lifecycle: gate,
      now: () => clock,
    });
    await layer.init();
    await layer.outbox.enqueue({
      id: 'ob_drain_late_success',
      requestId: 'req_drain_late_success',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 300_000,
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let release!: () => void;
    const postGate = new Promise<void>((resolve) => { release = resolve; });
    const client = {
      post: jest.fn(async () => {
        markStarted();
        await postGate;
        return { data: { created: 1, results: [] } };
      }),
    } as any;
    const replayer = new OutboxReplayer({ outbox: layer.outbox, client, now: () => clock, lifecycle: gate });
    const replay = replayer.replayOnce();
    await started;
    gate.beginDrain('test-drain');
    gate.finishDrain();
    release();
    expect(await replay).toMatchObject({ settled: 0, retried: 0, dead: 0, remaining: 1 });
    expect(gate.currentPhase).toBe('dormant');
    expect(gate.lateAmbiguous).toBe(true);
    expect(gate.lateAmbiguity).toContain('replay_late_success');
    gate.resume();
    expect(gate.lateAmbiguous).toBe(true);
    expect(gate.ambiguous).toBe(true);
    expect(gate.lateAmbiguity).toContain('replay_late_success');
  });
});

describe('OutboxReplayer recoveryBlocked fail-closed gate', () => {
  it.each([true, false])('arm=%s + mutation lock 启动：移除 arm/lock 后在 retry 前 replay 0 lease/0 POST/0 outbox 变更', async (withArm) => {
    const home = await mkdtemp(join(tmpdir(), 'mebular-outbox-recovery-gate-'));
    homes.push(home);
    const root = join(home, 'memory-runtime');
    const outboxDir = join(root, 'outbox');
    await mkdir(join(outboxDir, 'dead'), { recursive: true, mode: 0o700 });
    const now = 40_000;
    const activePath = join(outboxDir, 'ob_gate_dup.json');
    const active = {
      version: 1,
      id: 'ob_gate_dup',
      requestId: 'req_gate_dup',
      endpoint: '/internal-object',
      method: 'POST',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
      createdAt: now - 1_000,
      expiresAt: now + 60_000,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      state: 'active',
      lineageRootId: 'ob_gate_dup',
      generation: 0,
      splitDepth: 0,
      parentId: null,
    };
    await writeFile(activePath, JSON.stringify(active), { mode: 0o600 });
    await writeFile(join(outboxDir, 'dead', 'ob_gate_dup.json'), JSON.stringify({
      ...active,
      state: 'dead',
      attempts: 1,
      error: 'validation_failed',
      deadAt: now - 500,
    }), { mode: 0o600 });
    const nowReal = Date.now();
    await writeFile(join(outboxDir, 'rotation.lock'), JSON.stringify({
      version: 1,
      owner: 'cli-rot',
      pid: process.pid,
      processStartTime: Math.floor(Date.now() - process.uptime() * 1000),
      acquiredAt: nowReal,
      leaseUntil: nowReal + 30_000,
      heartbeatAt: nowReal,
      kind: 'mutation',
    }), { mode: 0o600 });
    if (withArm) {
      await writeFile(join(outboxDir, 'rotation.armed'), JSON.stringify({
        version: 1,
        id: 'arm_gate',
        generation: 0,
        armedAt: nowReal,
        expiresAt: nowReal + 600_000,
        readersStopped: true,
      }), { mode: 0o600 });
    }
    const local = new SidecarLocalLayer({ root, now: () => now });
    await local.init();
    expect(local.recoveryBlocked).toBe(true);
    expect(local.outbox.recoveryBlocked).toBe(true);

    await rm(join(outboxDir, 'rotation.lock'), { force: true });
    await rm(join(outboxDir, 'rotation.armed'), { force: true });
    const client = { post: jest.fn(async () => ({ data: { created: 1, results: [] } })) } as any;
    const replayer = new OutboxReplayer({ outbox: local.outbox, client, now: () => now });
    replayer.start();
    const before = await readFile(activePath, 'utf8');
    expect(await replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(client.post).not.toHaveBeenCalled();
    expect(await readFile(activePath, 'utf8')).toBe(before);
    expect(await local.outbox.listReaders(now)).toHaveLength(0);
    expect(await local.outbox.acquireReplayLease('ob_gate_dup', { now })).toMatchObject({ state: 'blocked' });
    await expect(local.outbox.enqueue({
      id: 'ob_gate_new',
      requestId: 'req_gate_new',
      endpoint: '/internal-object',
      body: { kind: 'context_checkpoint', expectedRevision: 1 },
    })).rejects.toMatchObject({ code: 'recovery_blocked' });
    expect(await local.outbox.completeReplay('ob_gate_dup', { outcome: 'retry', owner: 'x', now }))
      .toBe('skipped');
    expect(await local.outbox.deadLetter('ob_gate_dup', 'x')).toBe(false);
    expect(await local.outbox.recordAttempt('ob_gate_dup', { error: 'x' })).toBeNull();

    expect(await local.retryBlockedRecovery()).toBe(true);
    expect(local.recoveryBlocked).toBe(false);
    expect(local.outbox.recoveryBlocked).toBe(false);
    const normalized = JSON.parse(await readFile(activePath, 'utf8'));
    expect(normalized.meta?.lineageNormalizationError).toEqual(expect.any(String));
    expect(normalized.replayLeaseOwner).toBeUndefined();
    expect(await replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(client.post).not.toHaveBeenCalled();
    expect(await local.outbox.acquireReplayLease('ob_gate_dup', { now })).toMatchObject({ state: 'blocked' });
  });
});

describe('OutboxReplayer deferred activation 与 recoveryBlocked 预检', () => {
  it('start() 先校验 recoveryBlocked（含 timer 已存在分支），deferRuntime 不启动 timer/reader', async () => {
    const clock = 50_000;
    const { outbox } = await setup(() => clock);
    const client = successClient();
    const replayer = new OutboxReplayer({ outbox, client, now: () => clock, intervalMs: 100 });
    expect(replayer.start({ deferRuntime: true })).toBe(true);
    expect(await outbox.listReaders(clock)).toHaveLength(0);
    expect(await replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });

    outbox.setRecoveryBlocked(true);
    expect(replayer.start({ deferRuntime: true })).toBe(false);
    expect(replayer.start()).toBe(false);
    expect(await outbox.listReaders(clock)).toHaveLength(0);
    outbox.setRecoveryBlocked(false);
    expect(replayer.start()).toBe(true);
    outbox.setRecoveryBlocked(true);
    expect(replayer.start()).toBe(false);
    outbox.setRecoveryBlocked(false);
    await replayer.stop({ flushMs: 0 });
    await replayer.waitForDrain();
  });

  it('activate 注册 reader 失败返回 false 不启动 timer/reader，重试 activate 成功', async () => {
    const clock = 60_000;
    const { outbox } = await setup(() => clock);
    const client = successClient();
    await outbox.enqueue({
      id: 'ob_activate_fail',
      requestId: 'req_activate_fail',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 300_000,
    });
    const replayer = new OutboxReplayer({ outbox, client, now: () => clock, intervalMs: 100 });
    expect(replayer.start({ deferRuntime: true })).toBe(true);
    const registerSpy = jest.spyOn(outbox, 'registerReader')
      .mockRejectedValueOnce(new Error('EIO'));
    expect(await replayer.activate()).toBe(false);
    expect(await outbox.listReaders(clock)).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(client.post).not.toHaveBeenCalled();
    expect(await outbox.stats()).toMatchObject({ items: 1 });
    expect(await replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(client.post).not.toHaveBeenCalled();

    expect(await replayer.activate()).toBe(true);
    expect(registerSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(await outbox.listReaders(clock)).toHaveLength(1);
    // 等待后台 replay 收口（慢 fsync 环境下固定 250ms 不足以覆盖锁/原子写完成），
    // 有界轮询 stats.items===0；不改变语义，仍断言恰好一次 POST 且 stop/drain 后零重复。
    const settleDeadline = Date.now() + 3000;
    while ((await outbox.stats()).items > 0 && Date.now() < settleDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(client.post).toHaveBeenCalledTimes(1);
    expect(await outbox.stats()).toMatchObject({ items: 0 });
    await replayer.stop({ flushMs: 0 });
    await replayer.waitForDrain();
    expect(client.post).toHaveBeenCalledTimes(1);
    expect(await outbox.stats()).toMatchObject({ items: 0 });
  });
});

describe('OutboxReplayer activate 有界超时与晚到注册清理', () => {
  it('activate 注册超时有界返回 false，不启动 timer/reader/POST，晚到注册 best-effort 清理', async () => {
    const clock = 70_000;
    const { outbox } = await setup(() => clock);
    const client = successClient();
    await outbox.enqueue({
      id: 'ob_activate_timeout',
      requestId: 'req_activate_timeout',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 300_000,
    });
    const replayer = new OutboxReplayer({ outbox, client, now: () => clock, intervalMs: 100 });
    expect(replayer.start({ deferRuntime: true })).toBe(true);
    const originalRegister = outbox.registerReader.bind(outbox);
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let releaseRegister!: () => void;
    const registerGate = new Promise<void>((resolve) => { releaseRegister = resolve; });
    let holdOnce = true;
    let lastRegistration: Promise<unknown> | null = null;
    let markRegistrationFinished!: () => void;
    const registrationFinished = new Promise<void>((resolve) => { markRegistrationFinished = resolve; });
    const registerSpy = jest.spyOn(outbox, 'registerReader').mockImplementation(async (instanceId, options) => {
      if (holdOnce) {
        holdOnce = false;
        enteredResolve();
        await registerGate;
      }
      const registration = originalRegister(instanceId, options);
      lastRegistration = registration;
      try {
        return await registration;
      } finally {
        markRegistrationFinished();
      }
    });
    const started = Date.now();
    const activation = replayer.activate({ timeoutMs: 60 });
    await entered;
    expect(await activation).toBe(false);
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await outbox.listReaders(clock)).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(client.post).not.toHaveBeenCalled();
    expect(await outbox.stats()).toMatchObject({ items: 1 });
    expect(await replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(client.post).not.toHaveBeenCalled();

    releaseRegister();
    await registrationFinished;
    if (lastRegistration) await lastRegistration;
    // 晚到注册完成后由 generation fence best-effort unregister，等待其清理完成。
    for (let index = 0; index < 40; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      if ((await outbox.listReaders(clock)).length === 0) break;
    }
    expect(await outbox.listReaders(clock)).toHaveLength(0);
    expect(client.post).not.toHaveBeenCalled();
    expect(registerSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    await replayer.stop({ flushMs: 0 });
    await replayer.waitForDrain();
  });
});


describe('OutboxReplayer 每代唯一 readerInstanceId 与晚到清理', () => {
  it('P1 S1: 超时旧注册晚到 + 下一轮 activate 失败，仍清理旧 generation 为 0 readers', async () => {
    const clock = 80_000;
    const { outbox } = await setup(() => clock);
    const client = successClient();
    await outbox.enqueue({
      id: 'ob_s1_reader',
      requestId: 'req_s1_reader',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 300_000,
    });
    const replayer = new OutboxReplayer({ outbox, client, now: () => clock, intervalMs: 100 });
    expect(replayer.start({ deferRuntime: true })).toBe(true);
    const originalRegister = outbox.registerReader.bind(outbox);
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => { firstStarted = resolve; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let registerCalls = 0;
    let firstRegistration: Promise<unknown> | null = null;
    const registerSpy = jest.spyOn(outbox, 'registerReader').mockImplementation(async (instanceId, options) => {
      registerCalls += 1;
      if (registerCalls === 1) {
        firstStarted();
        await firstGate;
        const registration = originalRegister(instanceId, options);
        firstRegistration = registration;
        return registration;
      }
      throw new Error('retry register fail');
    });
    const firstActivation = replayer.activate({ timeoutMs: 40 });
    await firstStartedPromise;
    expect(await firstActivation).toBe(false);
    expect(await outbox.listReaders(clock)).toHaveLength(0);
    expect(await replayer.activate({ timeoutMs: 1000 })).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(client.post).not.toHaveBeenCalled();
    expect(await outbox.stats()).toMatchObject({ items: 1 });

    releaseFirst();
    for (let index = 0; index < 50 && firstRegistration === null; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (firstRegistration) await firstRegistration;
    let readers = await outbox.listReaders(clock);
    for (let index = 0; index < 50 && readers.length > 0; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      readers = await outbox.listReaders(clock);
    }
    expect(readers).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await outbox.listReaders(clock)).toHaveLength(0);
    expect(registerSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(client.post).not.toHaveBeenCalled();
    expect(await replayer.replayOnce()).toMatchObject({ settled: 0, dead: 0 });
    expect(client.post).not.toHaveBeenCalled();
    await replayer.stop({ flushMs: 0 });
    await replayer.waitForDrain();
  });

  it('P1 S2: 旧注册晚到触发旧 unregister gate 期间新 activate 成功，释放旧 gate 不删新 reader且 active 正常 replay', async () => {
    const clock = 81_000;
    const { outbox } = await setup(() => clock);
    const client = successClient();
    const replayer = new OutboxReplayer({ outbox, client, now: () => clock, intervalMs: 100 });
    expect(replayer.start({ deferRuntime: true })).toBe(true);
    const originalRegister = outbox.registerReader.bind(outbox);
    const originalUnregister = outbox.unregisterReader.bind(outbox);
    let firstRegisterStarted!: () => void;
    const firstRegisterEntered = new Promise<void>((resolve) => { firstRegisterStarted = resolve; });
    let releaseFirstRegister!: () => void;
    const firstRegisterGate = new Promise<void>((resolve) => { releaseFirstRegister = resolve; });
    let oldUnregisterEntered!: () => void;
    const oldUnregisterGateEntered = new Promise<void>((resolve) => { oldUnregisterEntered = resolve; });
    let releaseOldUnregister!: () => void;
    const oldUnregisterGate = new Promise<void>((resolve) => { releaseOldUnregister = resolve; });
    const registeredIds: string[] = [];
    let registerCalls = 0;
    let firstRegistration: Promise<unknown> | null = null;
    const registerSpy = jest.spyOn(outbox, 'registerReader').mockImplementation(async (instanceId, options) => {
      registerCalls += 1;
      registeredIds.push(instanceId);
      if (registerCalls === 1) {
        firstRegisterStarted();
        await firstRegisterGate;
        const registration = originalRegister(instanceId, options);
        firstRegistration = registration;
        return registration;
      }
      return originalRegister(instanceId, options);
    });
    let unregisterCalls = 0;
    const unregisterSpy = jest.spyOn(outbox, 'unregisterReader').mockImplementation(async (instanceId) => {
      unregisterCalls += 1;
      if (unregisterCalls === 1) {
        oldUnregisterEntered();
        await oldUnregisterGate;
      }
      return originalUnregister(instanceId);
    });
    const firstActivation = replayer.activate({ timeoutMs: 40 });
    await firstRegisterEntered;
    expect(await firstActivation).toBe(false);
    await oldUnregisterGateEntered;
    expect(replayer.start({ deferRuntime: true })).toBe(true);
    releaseFirstRegister();
    for (let index = 0; index < 50 && firstRegistration === null; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (firstRegistration) await firstRegistration;

    expect(await replayer.activate({ timeoutMs: 1000 })).toBe(true);
    expect(registeredIds).toHaveLength(2);
    const oldId = registeredIds[0]!;
    const newId = registeredIds[1]!;
    expect(newId).not.toBe(oldId);
    expect((replayer as unknown as { readerInstanceId: string }).readerInstanceId).toBe(newId);
    expect((await outbox.listReaders(clock)).map((reader) => reader.instanceId)).toContain(newId);

    releaseOldUnregister();
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect((await outbox.listReaders(clock)).map((reader) => reader.instanceId)).toEqual([newId]);

    await outbox.enqueue({
      id: 'ob_s2_active',
      requestId: 'req_s2_active',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 300_000,
    });
    for (let index = 0; index < 50; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (client.post.mock.calls.length >= 1 && (await outbox.stats()).items === 0) break;
    }
    expect(client.post).toHaveBeenCalledTimes(1);
    expect(await outbox.stats()).toMatchObject({ items: 0 });
    expect((await outbox.listReaders(clock)).map((reader) => reader.instanceId)).toEqual([newId]);
    expect(registerSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(unregisterSpy.mock.calls.length).toBeGreaterThanOrEqual(1);

    await replayer.stop({ flushMs: 0 });
    await replayer.waitForDrain();
    expect(await outbox.listReaders(clock)).toHaveLength(0);
    expect(unregisterSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe('OutboxReplayer 普通 start 代际隔离与 cleanup 有界超时', () => {
  async function waitUntil(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await check()) return;
      if (Date.now() >= deadline) throw new Error('waitUntil timeout');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it('activate 失败代后普通 start 分配新 generation，旧 cleanup 不删除新 heartbeat', async () => {
    const clock = 90_000;
    const { outbox } = await setup(() => clock);
    const client = successClient();
    const replayer = new OutboxReplayer({ outbox, client, now: () => clock, intervalMs: 60_000 });
    const originalUnregister = outbox.unregisterReader.bind(outbox);
    let releaseOldCleanup!: () => void;
    const oldCleanupGate = new Promise<void>((resolve) => { releaseOldCleanup = resolve; });
    const gatedIds: string[] = [];
    outbox.unregisterReader = async (instanceId: string) => {
      if (instanceId.includes('_g')) {
        gatedIds.push(instanceId);
        await oldCleanupGate;
      }
      return originalUnregister(instanceId);
    };
    const registerSpy = jest.spyOn(outbox, 'registerReader')
      .mockRejectedValueOnce(new Error('EIO'));
    expect(await replayer.activate({ timeoutMs: 1000 })).toBe(false);
    const oldId = (replayer as unknown as { readerInstanceId: string }).readerInstanceId;
    expect(oldId).toContain('_g');
    expect(await outbox.listReaders(clock)).toHaveLength(0);

    expect(replayer.start()).toBe(true);
    await waitUntil(async () => (await outbox.listReaders(clock)).length === 1);
    const newId = (replayer as unknown as { readerInstanceId: string }).readerInstanceId;
    expect(newId).not.toBe(oldId);
    expect((await outbox.listReaders(clock)).map((reader) => reader.instanceId)).toEqual([newId]);
    expect(registerSpy.mock.calls.length).toBeGreaterThanOrEqual(2);

    // 释放被延迟的旧代 cleanup：只能处理旧 generation，新代 heartbeat 保持不变。
    releaseOldCleanup();
    await waitUntil(async () => gatedIds.includes(oldId) || gatedIds.includes(newId));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await outbox.listReaders(clock)).map((reader) => reader.instanceId)).toEqual([newId]);

    await outbox.enqueue({
      id: 'ob_after_failed_activate',
      requestId: 'req_after_failed_activate',
      endpoint: '/write',
      body: { items: [] },
      createdAt: clock,
      expiresAt: clock + 300_000,
    });
    expect(await replayer.replayOnce()).toMatchObject({ settled: 1, dead: 0, remaining: 0 });
    expect(client.post).toHaveBeenCalledTimes(1);
    await replayer.stop({ flushMs: 0 });
    await replayer.waitForDrain();
    expect(await outbox.listReaders(clock)).toHaveLength(0);
  }, 8000);

  it('activate 超时后普通 start：早清理 no-op 后晚到旧注册只清理旧 generation', async () => {
    const clock = 91_000;
    const { outbox } = await setup(() => clock);
    const client = successClient();
    const replayer = new OutboxReplayer({ outbox, client, now: () => clock, intervalMs: 60_000 });
    const originalRegister = outbox.registerReader.bind(outbox);
    let firstStarted!: () => void;
    const firstEntered = new Promise<void>((resolve) => { firstStarted = resolve; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let registerCalls = 0;
    let firstRegistration: Promise<unknown> | null = null;
    const registeredIds: string[] = [];
    const registerSpy = jest.spyOn(outbox, 'registerReader').mockImplementation(async (instanceId, options) => {
      registerCalls += 1;
      registeredIds.push(instanceId);
      if (registerCalls === 1) {
        firstStarted();
        await firstGate;
        const registration = originalRegister(instanceId, options);
        firstRegistration = registration;
        return registration;
      }
      return originalRegister(instanceId, options);
    });
    const activation = replayer.activate({ timeoutMs: 30 });
    await firstEntered;
    expect(await activation).toBe(false);
    const oldId = registeredIds[0]!;
    expect(await outbox.listReaders(clock)).toHaveLength(0);

    expect(replayer.start()).toBe(true);
    await waitUntil(async () => (await outbox.listReaders(clock)).some((reader) => reader.instanceId !== oldId));
    const newId = (replayer as unknown as { readerInstanceId: string }).readerInstanceId;
    expect(newId).not.toBe(oldId);
    expect((await outbox.listReaders(clock)).map((reader) => reader.instanceId)).toEqual([newId]);

    releaseFirst();
    if (firstRegistration) await firstRegistration;
    await waitUntil(async () => (
      (await outbox.listReaders(clock)).map((reader) => reader.instanceId).join(',') === newId
    ));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect((await outbox.listReaders(clock)).map((reader) => reader.instanceId)).toEqual([newId]);
    expect(registerSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    await replayer.stop({ flushMs: 0 });
    await replayer.waitForDrain();
    expect(await outbox.listReaders(clock)).toHaveLength(0);
  }, 8000);

  it('cleanupReaderInstance 对挂起 unregisterReader 有界超时收口', async () => {
    const clock = 92_000;
    const { outbox } = await setup(() => clock);
    let releaseHang!: () => void;
    const hang = new Promise<void>((resolve) => { releaseHang = resolve; });
    outbox.unregisterReader = async () => { await hang; };
    const replayer = new OutboxReplayer({ outbox, client: null, now: () => clock });
    const internal = replayer as unknown as {
      cleanupReaderInstance: (instanceId: string) => Promise<void>;
    };
    const started = Date.now();
    await Promise.race([
      internal.cleanupReaderInstance('reader_stale_g1'),
      new Promise<void>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('cleanup timeout')), 5000);
        timer.unref?.();
      }),
    ]);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(800);
    expect(elapsed).toBeLessThan(5000);
    releaseHang();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }, 8000);

  it('unregister 挂起超 1s + 晚到 register：续清理旧 heartbeat，不触碰新代且不阻塞 quiesce/arm', async () => {
    const clock = 93_000;
    const { outbox } = await setup(() => clock, { readerFloor: 'C1' });
    const client = successClient();
    const replayer = new OutboxReplayer({ outbox, client, now: () => clock, intervalMs: 60_000 });
    const originalRegister = outbox.registerReader.bind(outbox);
    const originalUnregister = outbox.unregisterReader.bind(outbox);
    let firstRegisterStarted!: () => void;
    const firstRegisterEntered = new Promise<void>((resolve) => { firstRegisterStarted = resolve; });
    let releaseFirstRegister!: () => void;
    const firstRegisterGate = new Promise<void>((resolve) => { releaseFirstRegister = resolve; });
    let firstUnregisterStarted!: () => void;
    const firstUnregisterEntered = new Promise<void>((resolve) => { firstUnregisterStarted = resolve; });
    let releaseFirstUnregister!: () => void;
    const firstUnregisterGate = new Promise<void>((resolve) => { releaseFirstUnregister = resolve; });
    let unregisterCalls = 0;
    let registerCalls = 0;
    const registeredIds: string[] = [];
    let firstRegistration: Promise<unknown> | null = null;
    const registerSpy = jest.spyOn(outbox, 'registerReader').mockImplementation(async (instanceId, options) => {
      registerCalls += 1;
      registeredIds.push(instanceId);
      if (registerCalls === 1) {
        firstRegisterStarted();
        await firstRegisterGate;
        const registration = originalRegister(instanceId, options);
        firstRegistration = registration;
        return registration;
      }
      return originalRegister(instanceId, options);
    });
    outbox.unregisterReader = async (instanceId: string) => {
      unregisterCalls += 1;
      // 第一次 cleanup 在旧 heartbeat 尚未写入时发起 unregister（rm 已先尝试）并挂起超过 1s；
      // 超时后的续清理必须再次调用 unregister，才能清掉晚到 register 写入的旧 heartbeat。
      const removed = originalUnregister(instanceId);
      if (unregisterCalls === 1) {
        firstUnregisterStarted();
        await firstUnregisterGate;
      }
      return removed;
    };

    const activation = replayer.activate({ timeoutMs: 30 });
    await firstRegisterEntered;
    expect(await activation).toBe(false);
    const oldId = registeredIds[0]!;
    await firstUnregisterEntered;

    expect(replayer.start()).toBe(true);
    await waitUntil(async () => (await outbox.listReaders(clock))
      .some((reader) => reader.instanceId !== oldId));
    const newId = (replayer as unknown as { readerInstanceId: string }).readerInstanceId;
    expect(newId).not.toBe(oldId);
    expect((await outbox.listReaders(clock)).map((reader) => reader.instanceId)).toEqual([newId]);

    // 晚到 register 在 cleanup 超时前完成写入旧 heartbeat（复用 existing cleanup promise 的场景）。
    releaseFirstRegister();
    await waitUntil(async () => (await outbox.listReaders(clock))
      .some((reader) => reader.instanceId === oldId), 1000);
    if (firstRegistration) await firstRegistration;
    expect((await outbox.listReaders(clock)).map((reader) => reader.instanceId).sort())
      .toEqual([oldId, newId].sort());

    // 第一次 unregister 仍挂起：>1s timeout 后 needsCleanup 续清理移除旧 heartbeat，新代保持不受影响。
    await waitUntil(async () => {
      const ids = (await outbox.listReaders(clock)).map((reader) => reader.instanceId);
      return ids.length === 1 && ids[0] === newId;
    }, 5000);
    expect(unregisterCalls).toBeGreaterThanOrEqual(2);
    expect((await outbox.listReaders(clock)).map((reader) => reader.instanceId)).toEqual([newId]);

    // 新代仍正常：stop 清掉新 heartbeat，随后 quiesce/arm 不被旧代残留 heartbeat 阻塞。
    releaseFirstUnregister();
    await replayer.stop({ flushMs: 0 });
    await replayer.waitForDrain();
    expect(await outbox.listReaders(clock)).toHaveLength(0);
    await expect(outbox.quiesceReadersAndArmRotation({ timeoutMs: 100 }))
      .resolves.toMatchObject({ status: 'armed' });
    expect(registerSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  }, 10_000);
});

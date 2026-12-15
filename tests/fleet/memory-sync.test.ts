// Fleet M3（进程内）：任务事件作为记忆节点，经 core 同步在两节点间传递。
//
// 用 InMemoryHub 做确定性传输；验证 MebularTaskEventStore + NullTransport + runtime
// 的端到端一致性，以及**授权负例**（未授权设备看不到 tasks 分区）。真实 libp2p 见
// scripts/verify-fleet-remote.mjs。

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Mebular } from '@mebular/core';
import { InMemoryHub } from '../../src/p2p/transport/InMemoryTransport.js';
import {
  MebularTaskEventStore,
  NullTransport,
  FleetNode,
  FleetWorker,
  LocalQuota,
  EchoExecutor,
  ExecutionLog,
  echoResultFor,
  dedupeEvents,
} from '../../packages/fleet/src/index.js';
import { mkEvent } from './helpers.js';

import { useHeavyTimeout } from '../helpers/timeouts.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();
// F-HYGIENE-1：重集成用例的显式有界预算（Windows 30s / 其它 15s；断言不变）。
useHeavyTimeout();

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fleet-msync-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitUntil(fn: () => Promise<boolean>, timeoutMs = 8000, pollMs = 25): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await sleep(pollMs);
  }
  return fn();
}

describe('M3 任务经记忆同步（两节点 + 授权）', () => {
  it('A 派 3 任务 → 经同步到 B → 执行 → 结果回传 A；未授权 C 看不到', async () => {
    const master = await Mebular.generateUserMasterKey();
    const encryption = { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey };
    const hub = new InMemoryHub();
    const make = (deviceId: string, namespace = 'tasks') =>
      new Mebular({
        storagePath: join(dir, `${deviceId}.jsonl`),
        deviceId,
        encryption,
        network: { enabled: true, provider: hub },
        sync: {
          autoSync: true,
          pushOnWrite: true,
          pushOnWriteThrottleMs: 20,
          namespaces: [namespace],
          // 显式驱动 anti-entropy 轮次（见下），不依赖 push 定时器/初始同步时序假设。
          antiEntropy: { enabled: true, intervalMs: 3_600_000, jitterRatio: 0 },
        },
      });

    const a = make('device-A');
    const b = make('device-B');
    const c = make('device-C', 'other'); // 不订阅 tasks → 收不到
    await a.initialize();
    await b.initialize();
    await c.initialize();

    await b.node!.connectToPeer(a.node!.peerId);
    await c.node!.connectToPeer(a.node!.peerId);

    const aStore = new MebularTaskEventStore(a);
    const bStore = new MebularTaskEventStore(b);
    const cStore = new MebularTaskEventStore(c);
    const transport = new NullTransport();
    const node = new FleetNode({ device: 'device-A', store: aStore, transport, quota: new LocalQuota({ limitPerDevice: 1000 }) });
    const log = await ExecutionLog.open(join(dir, 'B.exec.jsonl'));
    const worker = new FleetWorker({ device: 'device-B', agent: 'echo', store: bStore, transport, executor: new EchoExecutor(), log });

    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { taskId } = await node.submit({ intent: `sync-${i}`, to: { device: 'device-B', agent: '*' } });
      ids.push(taskId!);
    }

    // 确定性驱动：每轮显式跑 A/B 的 anti-entropy 轮次（仅当有 pending 才发起会话），再推进
    // worker 与读取状态。**不**依赖「初始同步 sleep + push 定时器」：若提交时初始同步尚未就绪，
    // 轮次会在就绪后补发（这正是原 flaky 的根因）。
    const done = await waitUntil(async () => {
      await a.sync.runAntiEntropyCycle();
      await b.sync.runAntiEntropyCycle();
      await worker.pollOnce();
      const states = await node.states();
      return states.length === ids.length && states.every((s) => s.terminal);
    }, 180000, 50);
    expect(done).toBe(true);
    const states = await node.states();
    expect(states.every((s) => s.status === 'done' && s.resultRef === echoResultFor(s.intent))).toBe(true);
    expect(log.size()).toBe(3); // 每任务执行一次

    // 订阅负例：C 不订阅 tasks，显式驱动若干轮次后仍看不到任何任务事件。
    for (let i = 0; i < 10; i++) {
      await a.sync.runAntiEntropyCycle();
      await c.sync.runAntiEntropyCycle();
      await sleep(20);
    }
    expect(await cStore.all()).toHaveLength(0);

    await a.shutdown();
    await b.shutdown();
    await c.shutdown();
  }, 240000);

  it('MebularTaskEventStore：噪音节点过滤 + 同 eventId 冲突与 reducer 同语义去重', async () => {
    const master = await Mebular.generateUserMasterKey();
    const m = new Mebular({
      storagePath: join(dir, 'store-only.jsonl'),
      deviceId: 'device-S',
      encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
      network: { enabled: false },
    });
    await m.initialize();
    const store = new MebularTaskEventStore(m);

    const valid = mkEvent('created', 't-store');
    expect(await store.append(valid)).toBe(true);
    expect(await store.append(valid)).toBe(false); // 同 eventId 重复 append 拒绝

    // 噪音：非同分区 / 非对象内容 / schema 不合法 → 一律忽略
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await m.graph.createNode('task_event', valid as unknown as Record<string, unknown>, [], {
      namespace: 'other',
    });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await m.graph.createNode('task_event', 'not-an-object' as unknown as Record<string, unknown>, [], {
      namespace: 'tasks',
    });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await m.graph.createNode('task_event', { nonsense: true }, [], { namespace: 'tasks' });
    expect(await store.all()).toHaveLength(1);

    // 同 eventId 冲突但内容不同：store 复用 reducer 的确定性裁决（稳定序列化较大者胜）
    const t = 't-store-dup';
    const doneA = mkEvent('done', t, { eventId: `${t}#dup`, payloadRef: 'payload-A' });
    const doneB = mkEvent('done', t, { eventId: `${t}#dup`, payloadRef: 'payload-B' });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await m.graph.createNode('task_event', doneA as unknown as Record<string, unknown>, [], {
      namespace: 'tasks',
    });
// @ts-expect-error AB: GraphStore permit required (legacy test compat wrapper runtime provides permit)
    await m.graph.createNode('task_event', doneB as unknown as Record<string, unknown>, [], {
      namespace: 'tasks',
    });

    const dup = (await store.all()).filter((e) => e.eventId === `${t}#dup`);
    expect(dup).toHaveLength(1);
    expect(dup[0]).toEqual(dedupeEvents([doneA, doneB])[0]);
    expect((dup[0] as { payloadRef?: string }).payloadRef).toBe('payload-B');

    await m.shutdown();
  }, 20000);
});

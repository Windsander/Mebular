// C2 capability 性能基准 harness 的纯逻辑单测（§6.1 预算/档位/夹具/交错/门禁）。
// 真实 HTTP/FS/sidecar smoke 由 `node scripts/bench-capability.mjs --self-test` 与
// `--profile smoke` 覆盖；本测试不靠 sleep 断言。

import { describe, it, expect } from '@jest/globals';
import {
  BENCH_PROFILES,
  BUDGETS,
  RSS_100K_BUDGET_BYTES,
  aggregateWorkloadRounds,
  budgetForWorkload,
  budgetRuleKey,
  buildInterleavePlan,
  buildLegacyChainItem,
  buildReplayOutboxItem,
  evaluateGate,
  legacyFixtureItemSpec,
  median,
  parseCliArgs,
  percentile,
  resolveBenchConfig,
  summarizeSamples,
} from '../../scripts/lib/capability-bench.mjs';

describe('C2 capability bench harness：§6.1 预算与档位', () => {
  it('初始预算表原样匹配 §6.1（未静默放宽）', () => {
    expect(BUDGETS['ingest.single']).toMatchObject({ p95Ms: 1000, p99Ms: 2000, relativeP95: 1.15, minSamples: 200 });
    expect(BUDGETS.enqueue).toMatchObject({ p95Ms: 25, p99Ms: 60, relativeP95: 1.15, minSamples: 200 });
    expect(BUDGETS['replay.settle']).toMatchObject({ p95Ms: 80, p99Ms: 200, relativeP95: 1.15, minSamples: 200 });
    expect(BUDGETS['normalize.10000']).toMatchObject({ p95Ms: 1500, p99Ms: 3000, relativeP95: 1.15 });
    expect(BUDGETS['normalize.100000']).toMatchObject({ p95Ms: 15000, p99Ms: 30000, relativeP95: 1.15 });
    expect(BUDGETS['resolve.batch64.10000']).toMatchObject({ p95Ms: 60, p99Ms: 150, relativeP95: 1.15 });
    expect(BUDGETS['resolve.batch64.100000']).toMatchObject({ p95Ms: 150, p99Ms: 350, relativeP95: 1.15 });
    expect(BUDGETS['resolve.rebuild.100000']).toMatchObject({ p95Ms: 3000, p99Ms: 6000 });
    expect(RSS_100K_BUDGET_BYTES).toBe(300 * 1024 * 1024);
  });

  it('预算只绑定 §6.1 规定数据集；非 10k/100k 只作诊断', () => {
    expect(budgetRuleKey('enqueue.no_sidecar.10000')).toBe('enqueue');
    expect(budgetRuleKey('enqueue.sidecar_idle.10000')).toBe('enqueue');
    expect(budgetRuleKey('enqueue.no_sidecar.50')).toBeNull();
    expect(budgetRuleKey('replay.settle.10000')).toBe('replay.settle');
    expect(budgetRuleKey('replay.settle.200')).toBeNull();
    expect(budgetRuleKey('ingest.single.10000')).toBe('ingest.single');
    expect(budgetRuleKey('ingest.single.100000')).toBe('ingest.single');
    expect(budgetRuleKey('ingest.single.1000')).toBe('ingest.single');
    expect(budgetRuleKey('ingest.batch50.10000')).toBeNull();
    expect(budgetForWorkload('resolve.probe')).toBeNull();
  });

  it('fast/full/smoke 档位符合 PR 10k 与 nightly 10k/100k 口径', () => {
    const fast = resolveBenchConfig({ profileName: 'fast' });
    expect(fast.rounds).toBe(2);
    expect(fast.normalize.sizes).toEqual([10000]);
    expect(fast.normalize.chainLength).toBe(100);
    expect(fast.enqueue).toMatchObject({ existingItems: 10000, samples: 20, includeSidecarIdle: true });
    expect(fast.replay).toMatchObject({ items: 10000, settleLimit: 200 });
    expect(fast.ingest.batch).toMatchObject({ facts: 1000, batchSize: 50 });
    expect(fast.ingest.singleCorpora).toEqual([{ facts: 1000, samples: 20 }]);
    expect(fast.workloads).toEqual(['normalize', 'enqueue', 'replay', 'ingest', 'resolve']);
    expect(fast.workerTimeoutMs).toBeGreaterThan(0);

    const full = resolveBenchConfig({ profileName: 'full' });
    expect(full.rounds).toBe(7);
    expect(full.normalize.sizes).toEqual([10000, 100000]);
    expect(full.normalize.chainLength).toBe(100);
    expect(full.enqueue.samples).toBe(1000);
    expect(full.replay).toMatchObject({ items: 10000, settleLimit: 0 });
    expect(full.ingest.singleCorpora).toEqual([
      { facts: 10000, samples: 1000 },
      { facts: 100000, samples: 200 },
    ]);
    expect(BENCH_PROFILES.smoke.rounds).toBe(1);
  });

  it('配置覆盖校验（比例/整除/未知 workload 报错）', () => {
    const cfg = resolveBenchConfig({
      profileName: 'fast',
      workloads: 'normalize,enqueue',
      overrides: {
        rounds: '2',
        seed: '7',
        storage: 'json',
        'normalize-sizes': '100,200',
        'normalize-dirs': '2',
        'enqueue-items': '20',
        'enqueue-samples': '5',
        'no-sidecar-idle': true,
      },
    });
    expect(cfg.rounds).toBe(2);
    expect(cfg.seed).toBe(7);
    expect(cfg.storageAdapter).toBe('json');
    expect(cfg.workloads).toEqual(['normalize', 'enqueue']);
    expect(cfg.normalize).toEqual({ sizes: [100, 200], dirsPerRun: 2, chainLength: 100 });
    expect(cfg.enqueue).toMatchObject({ existingItems: 20, samples: 5, includeSidecarIdle: false });
    expect(() => resolveBenchConfig({ profileName: 'fast', workloads: 'bogus' })).toThrow(/unknown workload/);
    expect(() => resolveBenchConfig({ profileName: 'fast', overrides: { storage: 'memory' } })).toThrow(/sqlite or json/);
    expect(() => resolveBenchConfig({ profileName: 'smoke', overrides: { 'normalize-sizes': '11' } })).toThrow(/multiples of chainLength \(5\)/);
    expect(() => resolveBenchConfig({ profileName: 'fast', overrides: { 'normalize-sizes': '1000', 'normalize-chain-length': '100' } })).not.toThrow();
    expect(() => resolveBenchConfig({ profileName: 'fast', overrides: { 'normalize-sizes': '150', 'normalize-chain-length': '100' } })).toThrow(/multiples of chainLength \(100\)/);
    expect(() => resolveBenchConfig({
      profileName: 'fast',
      workloads: 'ingest',
      overrides: { 'ingest-batch-facts': '51', 'ingest-batch-size': '50' },
    })).toThrow(/divisible/);
    expect(() => resolveBenchConfig({ profileName: 'fast', overrides: { rounds: '0' } })).toThrow(/positive integer/);
  });
});

describe('C2 capability bench harness：统计/交错/夹具', () => {
  it('percentile/median/summarize 使用 ceil 位置并输出 p50/p95/p99/max', () => {
    expect(percentile([5, 1, 4, 2, 3], 0.5)).toBe(3);
    expect(percentile([5, 1, 4, 2, 3], 0.95)).toBe(5);
    expect(percentile([5, 1, 4, 2, 3], 0.99)).toBe(5);
    expect(percentile([], 0.95)).toBe(0);
    expect(median([1, 5, 3])).toBe(3);
    expect(median([1, 2, 3, 4])).toBe(2.5);
    expect(median([])).toBeNull();
    expect(summarizeSamples([10, 20, 30, 40, 50], { wallMs: 100 })).toEqual({
      count: 5,
      min: 10,
      mean: 30,
      p50: 30,
      p95: 50,
      p99: 50,
      max: 50,
      totalMs: 150,
      opsPerSec: 50,
    });
    expect(summarizeSamples([])).toMatchObject({ count: 0, p50: null, p95: null, p99: null, max: null });
  });

  it('interleaved 顺序严格 A/B 与 B/A 交替；单构建模式仅 candidate', () => {
    const plan = buildInterleavePlan(7, { baseline: 'a', candidate: 'b' });
    expect(plan).toHaveLength(7);
    expect(plan[0].order).toEqual(['baseline', 'candidate']);
    expect(plan[1].order).toEqual(['candidate', 'baseline']);
    expect(plan[2].order).toEqual(['baseline', 'candidate']);
    expect(plan[6].order).toEqual(['baseline', 'candidate']);
    expect(buildInterleavePlan(2)).toEqual([
      { round: 0, order: ['candidate'] },
      { round: 1, order: ['candidate'] },
    ]);
    expect(() => buildInterleavePlan(0)).toThrow();
  });

  it('legacy fixture 固定种子可复现且覆盖 mixed replacement/rotation 链', () => {
    const now = 1_700_000_000_000;
    const specs = Array.from({ length: 10 }, (_, index) => legacyFixtureItemSpec(10, index, 42, now));
    expect(specs.map(({ item }) => item.id)).toEqual([
      'ob_leg_0_0', 'ob_leg_0_1', 'ob_leg_0_2', 'ob_leg_0_3', 'ob_leg_0_4',
      'ob_leg_1_0', 'ob_leg_1_1', 'ob_leg_1_2', 'ob_leg_1_3', 'ob_leg_1_4',
    ]);
    expect(specs.map(({ dir }) => dir)).toEqual([
      'dead', 'replaced', 'dead', 'replaced', 'active',
      'dead', 'replaced', 'dead', 'replaced', 'active',
    ]);
    const byId = new Map(specs.map(({ item }) => [item.id, item]));
    const child1 = byId.get('ob_leg_0_1');
    expect(child1).toMatchObject({
      parentId: 'ob_leg_0_0',
      state: 'replaced',
      replacedBy: 'ob_leg_0_2',
      meta: { replacementOf: 'ob_leg_0_0' },
      generation: 1,
    });
    expect(child1.splitDepth).toBeUndefined();
    const root = byId.get('ob_leg_0_0');
    expect(root).toMatchObject({ parentId: null, state: 'dead', lineageRootId: 'ob_leg_0_0' });
    expect(byId.get('ob_leg_0_4')).toMatchObject({ parentId: 'ob_leg_0_3', state: 'active' });
    // 再次生成完全一致；不同种子只改变 body 载荷，不改变 lineage 边
    expect(legacyFixtureItemSpec(10, 3, 42, now)).toEqual(specs[3]);
    const otherSeed = legacyFixtureItemSpec(10, 0, 43, now);
    expect(otherSeed.item.body.seed).toBe(43);
    expect(otherSeed.item.lineageRootId).toBe(root.lineageRootId);
    expect(otherSeed.item.parentId).toBeNull();
    expect(() => legacyFixtureItemSpec(12, 0, 42, now)).toThrow(/multiple of 5/);
    expect(() => legacyFixtureItemSpec(10, 10, 42, now)).toThrow(/out of range/);
    expect(buildLegacyChainItem({ id: 'x', requestId: 'r', body: {}, createdAt: 1, expiresAt: 2, lineageRootId: 'x', generation: 0, parentId: null, state: 'active' }))
      .toMatchObject({ version: 1, id: 'x', state: 'active' });

    // fast/full 的 100-chain fixture：仍含 mixed replacement/rotation 边且全部需归一化
    const long = Array.from({ length: 100 }, (_, index) => legacyFixtureItemSpec(100, index, 42, now, 100));
    const rotations = long.filter(({ item }, index) => index > 0 && item.meta?.replacementOf === undefined);
    expect(rotations).toHaveLength(4);
    expect(long[0].dir).toBe('dead');
    expect(long[99].dir).toBe('active');
    expect(long.every(({ item }) => item.splitDepth === undefined)).toBe(true);
    expect(() => legacyFixtureItemSpec(150, 0, 42, now, 100)).toThrow(/multiple of 100/);
  });

  it('replay outbox item 形状为真实 capability /write 小请求', () => {
    const item = buildReplayOutboxItem({ id: 'ob_replay_1', index: 7, createdAt: 100, expiresAt: 200 });
    expect(item).toMatchObject({
      version: 1,
      id: 'ob_replay_1',
      requestId: 'req_ob_replay_1',
      endpoint: '/write',
      method: 'POST',
      state: 'active',
      splitDepth: 0,
      generation: 0,
      parentId: null,
    });
    expect(item.body.requestId).toBe('req_ob_replay_1');
    expect(item.body.items).toHaveLength(1);
    expect(item.body.items[0]).toMatchObject({
      clientItemId: 'ob_replay_1',
      domain: 'agent:bench',
      kind: 'fact',
      content: { subject: 'bench-subject-7', predicate: 'value', object: 'bench-object-7' },
    });
  });
});

describe('C2 capability bench harness：聚合与门禁', () => {
  const okEntry = (samples, delta = 0) => ({
    status: 'ok',
    samples,
    stats: summarizeSamples(samples),
    meta: { sampleCount: samples.length },
    rss: { peakBytes: 1000 + delta, deltaBytes: delta },
    lock: { waitMs: 1, conflicts: 0, blocked: 0 },
    errors: [],
  });

  it('最终对比取各轮 p95/p99 中位数，并保留 pooled 分布', () => {
    const entries = [
      okEntry([10, 20, 30, 40, 50]),
      okEntry([12, 22, 32, 42, 52]),
      okEntry([11, 21, 31, 41, 51]),
    ];
    const agg = aggregateWorkloadRounds(entries);
    expect(agg.status).toBe('ok');
    expect(agg.rounds).toBe(3);
    expect(agg.okRounds).toBe(3);
    expect(agg.sampleCount).toBe(15);
    expect(agg.medianP50).toBe(median(entries.map((entry) => entry.stats.p50)));
    expect(agg.medianP95).toBe(median(entries.map((entry) => entry.stats.p95)));
    expect(agg.medianP99).toBe(median(entries.map((entry) => entry.stats.p99)));
    expect(agg.pooledStats.count).toBe(15);
    expect(agg.rssPeakDeltaBytes).toBe(0);
    expect(agg.lock).toEqual({ waitMs: 3, conflicts: 0, blocked: 0 });
    expect(aggregateWorkloadRounds([])).toBeNull();
  });

  const workload = (p95, p99, { count = 200, status = 'ok', key = 'enqueue.no_sidecar.10000', sample = p95 } = {}) => ({
    [key]: {
      status,
      sampleCount: count,
      medianP50: p95 * 0.5,
      medianP95: p95,
      medianP99: p99,
      pooledStats: { count },
      rssPeakDeltaBytes: 0,
      lock: { waitMs: 0, conflicts: 0, blocked: 0 },
      errors: [],
      ...(status === 'ok' ? {} : { samples: [] }),
      _sample: sample,
    },
  });

  it('绝对 + 相对 + 最小样本数双门禁', () => {
    const base = workload(10, 20);
    expect(evaluateGate({ candidateAggregate: workload(10, 20), baselineAggregate: base }).verdict).toBe('pass');

    const abs = evaluateGate({ candidateAggregate: workload(30, 70), baselineAggregate: base });
    expect(abs.verdict).toBe('fail');
    expect(abs.failures[0].reasons).toEqual(expect.arrayContaining([
      'absolute_p95_exceeded:30>25',
      'absolute_p99_exceeded:70>60',
      'relative_p95_exceeded:3x>1.15x',
    ]));

    // 只相对回归也 fail（绝对仍在预算内）
    const rel = evaluateGate({ candidateAggregate: workload(12, 24), baselineAggregate: base });
    expect(rel.verdict).toBe('fail');
    expect(rel.failures[0].reasons).toEqual(['relative_p95_exceeded:1.2x>1.15x']);
    expect(rel.results[0].relativeP95).toBe(1.2);

    const sample = evaluateGate({ candidateAggregate: workload(10, 20, { count: 199 }), baselineAggregate: base });
    expect(sample.verdict).toBe('fail');
    expect(sample.failures[0].reasons[0]).toBe('insufficient_samples:199<200');
    // fast 小档样本下限 20（预算表原值仍记录在 budgetMinSamples）；strict 仍要求 200
    expect(evaluateGate({
      candidateAggregate: workload(10, 20, { count: 20 }),
      baselineAggregate: base,
      gateMode: 'fast',
    }).verdict).toBe('pass');
    expect(evaluateGate({
      candidateAggregate: workload(10, 20, { count: 19 }),
      baselineAggregate: base,
      gateMode: 'fast',
    }).verdict).toBe('fail');

    // interleaved 模式下 baseline 缺失该 workload 必须 fail，不能静默跳过相对门禁
    const missingBaseline = evaluateGate({ candidateAggregate: workload(10, 20), baselineAggregate: {} });
    expect(missingBaseline.verdict).toBe('fail');
    expect(missingBaseline.failures[0].reasons).toContain('baseline_unavailable:missing');
  });

  it('PR fast 模式绝对预算 ×2 防抖但相对门禁保持 1.15×', () => {
    const base = workload(10, 20);
    // p95=40 <= 25*2，p99=100 <= 60*2，但相对 4× > 1.15× → 仍 fail（仅相对原因）
    const fast = evaluateGate({ candidateAggregate: workload(40, 100), baselineAggregate: base, gateMode: 'fast' });
    expect(fast.verdict).toBe('fail');
    expect(fast.absoluteSlackFactor).toBe(2);
    expect(fast.failures[0].reasons).toEqual(['relative_p95_exceeded:4x>1.15x']);
    expect(fast.results[0].checks.find((check) => check.name === 'absoluteP95')).toMatchObject({
      pass: true,
      budgetMs: 25,
      effectiveBudgetMs: 50,
      slackFactor: 2,
    });
    const strict = evaluateGate({ candidateAggregate: workload(30, 70), baselineAggregate: null, mode: 'single-build', gateMode: 'strict' });
    expect(strict.verdict).toBe('fail');
    expect(strict.absoluteSlackFactor).toBe(1);
    const singlePass = evaluateGate({ candidateAggregate: workload(10, 20), baselineAggregate: null, mode: 'single-build' });
    expect(singlePass.verdict).toBe('pass');
    expect(singlePass.results[0].checks.find((check) => check.name === 'relativeP95')).toMatchObject({
      pass: true,
      reason: 'not_evaluated_no_baseline',
    });
  });

  it('normalize 100k/10k 线性比、RSS 100k 与 resolve 未实现占位', () => {
    const norm = {
      'normalize.10000': { status: 'ok', sampleCount: 7, medianP50: 100, medianP95: 100, medianP99: 110, rssPeakDeltaBytes: 0, lock: {} },
      'normalize.100000': { status: 'ok', sampleCount: 7, medianP50: 500, medianP95: 500, medianP99: 520, rssPeakDeltaBytes: 1024, lock: {} },
    };
    const pass = evaluateGate({ candidateAggregate: norm, baselineAggregate: norm });
    expect(pass.verdict).toBe('pass');
    expect(pass.results.find((entry) => entry.workloadKey === 'normalize.100000/10000')).toMatchObject({ ratio: 5, verdict: 'pass' });
    expect(pass.results.find((entry) => entry.workloadKey === 'rss.100k')).toMatchObject({ verdict: 'pass' });

    const superlinear = {
      ...norm,
      'normalize.100000': { ...norm['normalize.100000'], medianP95: 2000, medianP99: 2100 },
    };
    const fail = evaluateGate({ candidateAggregate: superlinear, baselineAggregate: superlinear });
    expect(fail.verdict).toBe('fail');
    expect(fail.failures.some((entry) => entry.budgetKey === 'normalize.linearity')).toBe(true);

    const rssFail = {
      ...norm,
      'normalize.100000': { ...norm['normalize.100000'], rssPeakDeltaBytes: RSS_100K_BUDGET_BYTES + 1 },
    };
    expect(evaluateGate({ candidateAggregate: rssFail, baselineAggregate: rssFail }).verdict).toBe('fail');

    const resolve = evaluateGate({
      candidateAggregate: {
        'resolve.probe': { status: 'not_implemented', sampleCount: 0 },
      },
    });
    expect(resolve.verdict).toBe('pass');
    expect(resolve.results[0]).toMatchObject({ workloadKey: 'resolve.probe', verdict: 'not_applicable' });

    // fast replay 从 10k 队列采样 200 个 settle 样本（ok + partial metadata）时仍按预算门禁
    const replayPartial = {
      'replay.settle.10000': {
        status: 'ok',
        sampleCount: 200,
        medianP50: 5,
        medianP95: 10,
        medianP99: 20,
        rssPeakDeltaBytes: 0,
        lock: { waitMs: 0, conflicts: 0, blocked: 0 },
      },
    };
    const replayGate = evaluateGate({ candidateAggregate: replayPartial, baselineAggregate: replayPartial });
    expect(replayGate.verdict).toBe('pass');
    expect(replayGate.results[0]).toMatchObject({ workloadKey: 'replay.settle.10000', sampleCount: 200, verdict: 'pass' });
  });

  it('CLI 解析严格未知参数/缺值报错', () => {
    expect(parseCliArgs(['--profile', 'fast', '--gate', '--rounds=3'], { booleans: ['gate'] }))
      .toEqual({ profile: 'fast', gate: true, rounds: '3' });
    expect(() => parseCliArgs(['--profile'], { booleans: [] })).toThrow(/requires a value/);
    expect(() => parseCliArgs(['--profile', '--gate'], { booleans: ['gate'] })).toThrow(/requires a value/);
  });
});

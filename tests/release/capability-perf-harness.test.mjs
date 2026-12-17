// C2 capability 性能基准 harness 的纯逻辑单测（§6.1 预算/档位/夹具/交错/门禁）。
// 真实 HTTP/FS/sidecar smoke 由 `node scripts/capability-perf.mjs --self-test` 与
// `--profile smoke` 覆盖；本测试不靠 sleep 断言。

import { describe, it, expect, afterEach } from '@jest/globals';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CAPABILITY_PERF_PROFILES,
  BUDGETS,
  FIRST_ROUND_CALIBRATION,
  FIRST_ROUND_CALIBRATION_ID,
  RSS_100K_BUDGET_BYTES,
  aggregateWorkloadRounds,
  budgetForWorkload,
  budgetRuleKey,
  buildArtifactNotes,
  buildInterleavePlan,
  buildLegacyChainItem,
  buildReplayOutboxItem,
  evaluateGate,
  legacyFixtureItemSpec,
  median,
  parseCliArgs,
  percentile,
  requiredAggregateKeys,
  resolvePerfConfig,
  validateHardGateContract,
  summarizeSamples,
} from '../../scripts/lib/capability-perf.mjs';

describe('C2 capability perf harness：§6.1 预算与档位', () => {
  it('初始预算表原样匹配 §6.1（未静默放宽）', () => {
    expect(BUDGETS['ingest.single']).toMatchObject({ p95Ms: 1000, p99Ms: 2000, relativeP95: 1.15, minSamples: 200 });
    expect(BUDGETS.enqueue).toMatchObject({ p95Ms: 25, p99Ms: 60, relativeP95: 1.15, minSamples: 200 });
    expect(BUDGETS['replay.settle']).toMatchObject({ p95Ms: 80, p99Ms: 200, relativeP95: 1.15, minSamples: 200 });
    expect(BUDGETS['normalize.10000']).toMatchObject({ p95Ms: 1500, p99Ms: 3000, relativeP95: 1.15, minSamples: 7, sampleClass: 'heavy' });
    expect(BUDGETS['normalize.100000']).toMatchObject({ p95Ms: 15000, p99Ms: 30000, relativeP95: 1.15, minSamples: 7, sampleClass: 'heavy' });
    expect(BUDGETS['resolve.batch64.10000']).toMatchObject({ p95Ms: 60, p99Ms: 150, relativeP95: 1.15 });
    expect(BUDGETS['resolve.batch64.100000']).toMatchObject({ p95Ms: 150, p99Ms: 350, relativeP95: 1.15 });
    expect(BUDGETS['resolve.rebuild.100000']).toMatchObject({ p95Ms: 3000, p99Ms: 6000, minSamples: 7, sampleClass: 'heavy' });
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
    expect(budgetRuleKey('ingest.single.1000')).toBeNull();
    expect(budgetRuleKey('ingest.batch50.10000')).toBeNull();
    expect(budgetForWorkload('resolve.probe')).toBeNull();
  });

  it('fast/full/smoke 档位符合 PR 10k 与 nightly 10k/100k 口径', () => {
    const fast = resolvePerfConfig({ profileName: 'fast' });
    expect(fast.rounds).toBe(2);
    expect(fast.workloads).toEqual(['enqueue']);
    expect(fast.normalize.sizes).toEqual([10000]);
    expect(fast.normalize.chainLength).toBe(5);
    expect(fast.enqueue).toMatchObject({ existingItems: 10000, samples: 200, includeSidecarIdle: true });
    expect(fast.replay).toMatchObject({ items: 10000, settleLimit: 200 });
    expect(fast.ingest.batch).toMatchObject({ facts: 10000, batchSize: 50 });
    expect(fast.ingest.uniqueDiagnostic).toEqual({ enabled: true, batches: 20 });
    expect(fast.ingest.singleCorpora).toEqual([{ facts: 10000, samples: 200 }]);
    expect(fast.workerTimeoutMs).toBeGreaterThan(0);

    const full = resolvePerfConfig({ profileName: 'full' });
    expect(full.rounds).toBe(7);
    expect(full.workloads).toEqual(['normalize', 'enqueue', 'replay', 'ingest', 'resolve']);
    expect(full.normalize.sizes).toEqual([10000, 100000]);
    expect(full.normalize.chainLength).toBe(5);
    expect(full.enqueue.samples).toBe(1000);
    expect(full.replay).toMatchObject({ items: 10000, settleLimit: 0 });
    expect(full.ingest.singleCorpora).toEqual([
      { facts: 10000, samples: 1000 },
      { facts: 100000, samples: 200 },
    ]);
    expect(CAPABILITY_PERF_PROFILES.smoke.rounds).toBe(1);
  });

  it('配置覆盖校验（比例/整除/未知 workload 报错）', () => {
    const cfg = resolvePerfConfig({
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
    expect(cfg.normalize).toEqual({ sizes: [100, 200], dirsPerRun: 2, chainLength: 5 });
    expect(cfg.enqueue).toMatchObject({ existingItems: 20, samples: 5, includeSidecarIdle: false });
    expect(() => resolvePerfConfig({ profileName: 'fast', workloads: 'bogus' })).toThrow(/unknown workload/);
    expect(() => resolvePerfConfig({ profileName: 'fast', overrides: { storage: 'memory' } })).toThrow(/sqlite or json/);
    expect(() => resolvePerfConfig({ profileName: 'smoke', overrides: { 'normalize-sizes': '11' } })).toThrow(/multiples of chainLength \(5\)/);
    expect(() => resolvePerfConfig({ profileName: 'fast', overrides: { 'normalize-sizes': '1000', 'normalize-chain-length': '100' } })).not.toThrow();
    expect(() => resolvePerfConfig({ profileName: 'fast', overrides: { 'normalize-sizes': '150', 'normalize-chain-length': '100' } })).toThrow(/multiples of chainLength \(100\)/);
    expect(() => resolvePerfConfig({
      profileName: 'fast',
      workloads: 'ingest',
      overrides: { 'ingest-batch-facts': '51', 'ingest-batch-size': '50' },
    })).toThrow(/divisible/);
    expect(() => resolvePerfConfig({ profileName: 'fast', overrides: { rounds: '0' } })).toThrow(/positive integer/);
  });
});

describe('C2 capability perf harness：统计/交错/夹具', () => {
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
      domain: 'agent:perf',
      kind: 'fact',
      content: { subject: 'perf-subject-7', predicate: 'value', object: 'perf-object-7' },
    });
  });
});

describe('C2 capability perf harness：聚合与门禁', () => {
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
    // fast 也不得放宽样本下限：20 samples 必须 fail insufficient_samples
    const fastInsuff = evaluateGate({
      candidateAggregate: workload(10, 20, { count: 20 }),
      baselineAggregate: base,
      gateMode: 'fast',
      requiredKeys: ['enqueue.no_sidecar.10000'],
    });
    expect(fastInsuff.verdict).toBe('fail');
    expect(fastInsuff.failures[0].reasons).toEqual(expect.arrayContaining(['insufficient_samples:20<200']));
    // baseline 最小样本数不达标也 fail
    const weakBaseline = evaluateGate({
      candidateAggregate: workload(10, 20, { count: 200 }),
      baselineAggregate: workload(10, 20, { count: 199 }),
      requiredKeys: ['enqueue.no_sidecar.10000'],
    });
    expect(weakBaseline.verdict).toBe('fail');
    expect(weakBaseline.failures[0].reasons).toContain('baseline_insufficient_samples:199<200');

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
    expect(singlePass.verdict).toBe('diagnostic');
    expect(singlePass.complete).toBe(false);
    expect(singlePass.diagnosticOnly).toBe(true);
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
      requiredKeys: ['resolve.probe'],
      profile: 'full',
    });
    expect(resolve.verdict).toBe('incomplete');
    expect(resolve.complete).toBe(false);
    expect(resolve.scopeComplete).toBe(false);
    expect(resolve.fullTableComplete).toBe(false);
    expect(resolve.results[0]).toMatchObject({ workloadKey: 'resolve.probe', verdict: 'not_applicable_for_pre_c2' });
    // resolve 非 ok（pending/error 等）均不得 pass
    const resolvePending = evaluateGate({
      candidateAggregate: { 'resolve.probe': { status: 'pending_c2_2_integration', sampleCount: 0 } },
      requiredKeys: ['resolve.probe'],
      profile: 'full',
      mode: 'single-build',
    });
    expect(resolvePending.verdict).toBe('incomplete');
    expect(resolvePending.complete).toBe(false);
    expect(resolvePending.results[0].verdict).toBe('incomplete_pending_c2_2_integration');
    const resolveError = evaluateGate({
      candidateAggregate: { 'resolve.probe': { status: 'error', sampleCount: 0 } },
      requiredKeys: ['resolve.probe'],
      profile: 'full',
      mode: 'single-build',
    });
    expect(resolveError.verdict).toBe('fail');
    expect(resolveError.failures[0].reasons).toContain('resolve_probe_status:error');
    // 无预算 key 的 required workload error 也必须 fail（不能仅 informational）
    const diagError = evaluateGate({
      candidateAggregate: {
        'ingest.batch50.10000': { status: 'error', sampleCount: 0 },
        'ingest.batch50.1000.unique_diagnostic': { status: 'ok', sampleCount: 20 },
      },
      baselineAggregate: {
        'ingest.batch50.10000': { status: 'ok', sampleCount: 20 },
        'ingest.batch50.1000.unique_diagnostic': { status: 'ok', sampleCount: 20 },
      },
      requiredKeys: ['ingest.batch50.10000', 'ingest.batch50.1000.unique_diagnostic'],
      profile: 'fast',
    });
    expect(diagError.verdict).toBe('fail');
    expect(diagError.failures.some((entry) => entry.workloadKey === 'ingest.batch50.10000' && entry.reasons.includes('candidate_workload_status:error'))).toBe(true);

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

  it('首轮机制校准仅显式严格 scope 匹配时生效，保留原预算与 relative 1.15 主门禁', () => {
    const cfg = resolvePerfConfig({
      profileName: 'fast',
      workloads: 'normalize,enqueue',
      overrides: { 'normalize-dirs': '4' },
    });
    const row = (p95, p99, count) => ({
      status: 'ok',
      sampleCount: count,
      medianP50: p95 * 0.5,
      medianP95: p95,
      medianP99: p99,
      rssPeakDeltaBytes: 0,
      lock: {},
    });
    const candidate = {
      'enqueue.no_sidecar.10000': row(2000, 2100, 400),
      'enqueue.sidecar_idle.10000': row(2200, 2300, 400),
      'normalize.10000': row(15000, 15500, 8),
    };
    const baseline = JSON.parse(JSON.stringify(candidate));
    const context = {
      candidateAggregate: candidate,
      baselineAggregate: baseline,
      gateMode: 'fast',
      requiredKeys: ['enqueue.no_sidecar.10000', 'enqueue.sidecar_idle.10000', 'normalize.10000'],
      profile: 'fast',
      contractViolations: [],
      config: cfg,
      baselineCommit: 'ebd72b0a0b5b0e2de14913c828d42878eaf9330e',
      environment: { platform: 'linux', arch: 'x64' },
    };
    // 原始 BUDGETS 常量保持不动；不传 --calibration 时仍按原预算 fail。
    expect(BUDGETS.enqueue).toMatchObject({ p95Ms: 25, p99Ms: 60 });
    expect(BUDGETS['normalize.10000']).toMatchObject({ p95Ms: 1500, p99Ms: 3000 });
    const original = evaluateGate(context);
    expect(original.verdict).toBe('fail');
    expect(original.budgetCalibration.requested).toBe(false);
    expect(original.budgetCalibration.applied).toBe(false);
    expect(original.claims.calibratedScopedNoRegressionPass).toBe(false);

    const calibrated = evaluateGate({ ...context, calibrationId: FIRST_ROUND_CALIBRATION_ID });
    expect(calibrated.verdict).toBe('pass');
    expect(calibrated.scopeComplete).toBe(true);
    expect(calibrated.fullTableComplete).toBe(false);
    expect(calibrated.scope.scopeKind).toBe('calibrated_scoped_no_regression_fast_subset');
    expect(calibrated.budgetCalibration).toMatchObject({
      requested: true,
      requestedId: FIRST_ROUND_CALIBRATION_ID,
      applied: true,
      approvedBy: FIRST_ROUND_CALIBRATION.approvedBy,
      approvedAt: FIRST_ROUND_CALIBRATION.approvedAt,
      reasons: [],
      originalBudgets: {
        enqueue: { p95Ms: 25, p99Ms: 60 },
        'normalize.10000': { p95Ms: 1500, p99Ms: 3000 },
      },
      calibratedBudgets: {
        enqueue: { p95Ms: 2800, p99Ms: 3000 },
        'normalize.10000': { p95Ms: 20000, p99Ms: 22000 },
      },
      effectiveCalibratedBudgets: {
        enqueue: { p95Ms: 5600, p99Ms: 6000, slackFactor: 2 },
        'normalize.10000': { p95Ms: 40000, p99Ms: 44000, slackFactor: 2 },
      },
    });
    expect(calibrated.budgetCalibration.evidence.originalGateRun.results).toHaveLength(3);
    // Historical calibration evidence must remain verbatim (pre-rename workflow name/output path)
    // even after the active harness files were renamed to capability-perf; record naming history separately.
    expect(calibrated.budgetCalibration.evidence.originalGateRun.source).toContain('Capability Benchmark run 49747976519');
    expect(calibrated.budgetCalibration.evidence.originalGateRun.invocation).toContain('<runner.temp>/capability-bench-gate.json');
    expect(calibrated.budgetCalibration.evidence.originalGateRun.historicalNamingNote).toContain('preserved verbatim');
    expect(calibrated.originalBudgetsPassed).toBe(false);
    expect(calibrated.originalAbsoluteBudgetsPassed).toBe(false);
    expect(calibrated.originalBudgetGatePassed).toBe(false);
    expect(calibrated.originalGate).toMatchObject({ verdict: 'fail', scopeComplete: false });
    expect(calibrated.originalGate.failures.length).toBeGreaterThanOrEqual(3);
    expect(calibrated.claims).toMatchObject({
      calibratedScopedNoRegressionPass: true,
      originalBudgetsPassed: false,
      originalBudgetGatePassed: false,
      originalAbsoluteBudgetsPassed: false,
      fullTableComplete: false,
    });
    expect(calibrated.claims.statement).toMatch(/original §6\.1 budget gate NOT passed/);
    const enqueueRow = calibrated.results.find((entry) => entry.workloadKey === 'enqueue.no_sidecar.10000');
    expect(enqueueRow).toMatchObject({
      verdict: 'pass',
      originalBudgetP95Ms: 25,
      originalBudgetP99Ms: 60,
      calibratedBudgetP95Ms: 2800,
      calibratedBudgetP99Ms: 3000,
      budgetP95Ms: 2800,
      originalEffectiveBudgetP95Ms: 50,
      effectiveBudgetP95Ms: 5600,
      calibrationApplied: true,
      calibrationId: FIRST_ROUND_CALIBRATION_ID,
      originalAbsoluteP95Pass: false,
    });
    const normalizeRow = calibrated.results.find((entry) => entry.workloadKey === 'normalize.10000');
    expect(normalizeRow).toMatchObject({
      verdict: 'pass',
      originalBudgetP95Ms: 1500,
      originalBudgetP99Ms: 3000,
      calibratedBudgetP95Ms: 20000,
      calibratedBudgetP99Ms: 22000,
      effectiveBudgetP95Ms: 40000,
      effectiveBudgetP99Ms: 44000,
      calibrationApplied: true,
    });
    // 校准下 relative 1.15 仍是主门禁：candidate 相对 baseline 回归仍 fail。
    const relativeFail = evaluateGate({
      ...context,
      calibrationId: FIRST_ROUND_CALIBRATION_ID,
      candidateAggregate: {
        ...candidate,
        'enqueue.no_sidecar.10000': row(2500, 2600, 400),
      },
    });
    expect(relativeFail.verdict).toBe('fail');
    expect(relativeFail.failures[0].reasons).toEqual(['relative_p95_exceeded:1.25x>1.15x']);

    // 绝对预算全过但 relative 回归：校准 gate fail；originalAbsoluteBudgetsPassed=true，
    // 而完整 originalBudgetGatePassed/originalBudgetsPassed 必须为 false（不能只看绝对项）。
    const relativeRegression = evaluateGate({
      ...context,
      calibrationId: FIRST_ROUND_CALIBRATION_ID,
      candidateAggregate: {
        'enqueue.no_sidecar.10000': row(30, 40, 400),
        'enqueue.sidecar_idle.10000': row(30, 40, 400),
        'normalize.10000': row(500, 600, 8),
      },
      baselineAggregate: {
        'enqueue.no_sidecar.10000': row(10, 20, 400),
        'enqueue.sidecar_idle.10000': row(10, 20, 400),
        'normalize.10000': row(100, 200, 8),
      },
    });
    expect(relativeRegression.verdict).toBe('fail');
    expect(relativeRegression.claims.calibratedScopedNoRegressionPass).toBe(false);
    expect(relativeRegression.originalAbsoluteBudgetsPassed).toBe(true);
    expect(relativeRegression.originalBudgetGatePassed).toBe(false);
    expect(relativeRegression.originalBudgetsPassed).toBe(false);
    expect(relativeRegression.originalGate.verdict).toBe('fail');
    expect(relativeRegression.originalGate.failures.some((entry) => entry.reasons.some((reason) => reason.startsWith('relative_p95_exceeded')))).toBe(true);
    expect(relativeRegression.claims.statement).toMatch(/original §6\.1 budget gate NOT passed/);

    // calibrated + original budget gate 全过：statement 必须动态承认 original gate PASS，不能仍写 NOT passed。
    const allPass = evaluateGate({
      ...context,
      calibrationId: FIRST_ROUND_CALIBRATION_ID,
      candidateAggregate: {
        'enqueue.no_sidecar.10000': row(30, 40, 400),
        'enqueue.sidecar_idle.10000': row(30, 40, 400),
        'normalize.10000': row(500, 600, 8),
      },
      baselineAggregate: {
        'enqueue.no_sidecar.10000': row(30, 40, 400),
        'enqueue.sidecar_idle.10000': row(30, 40, 400),
        'normalize.10000': row(500, 600, 8),
      },
    });
    expect(allPass.verdict).toBe('pass');
    expect(allPass.originalAbsoluteBudgetsPassed).toBe(true);
    expect(allPass.originalBudgetGatePassed).toBe(true);
    expect(allPass.originalBudgetsPassed).toBe(true);
    expect(allPass.originalGate).toMatchObject({ verdict: 'pass', scopeComplete: true });
    expect(allPass.claims).toMatchObject({
      calibratedScopedNoRegressionPass: true,
      originalBudgetsPassed: true,
      originalBudgetGatePassed: true,
      originalAbsoluteBudgetsPassed: true,
      fullTableComplete: false,
    });
    expect(allPass.claims.statement).toContain('original §6.1 budget gate PASS');
    expect(allPass.claims.statement).not.toContain('NOT passed');

    // 严格 scope 不匹配均不得放宽：明确 failure，不能 PASS。
    const mismatches = [
      { environment: { platform: 'darwin', arch: 'x64' } },
      { environment: { platform: 'linux', arch: 'arm64' } },
      { baselineCommit: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' },
      { baselineCommit: 'ebd72b0a' },
      { baselineCommit: 'ebd72b0a' + 'f'.repeat(32) },
      { gateMode: 'strict' },
      { profile: 'full' },
      { mode: 'single-build' },
      { config: null },
      { config: { ...cfg, rounds: 1 } },
      { config: { ...cfg, pauseMs: 0 } },
      { config: { ...cfg, seed: 1 } },
      { config: { ...cfg, orchestratorWarmup: false } },
      { config: { ...cfg, storageAdapter: 'json' } },
      { config: { ...cfg, normalize: { ...cfg.normalize, sizes: [20000] } } },
      { config: { ...cfg, normalize: { ...cfg.normalize, dirsPerRun: 1 } } },
      { config: { ...cfg, normalize: { ...cfg.normalize, chainLength: 10 } } },
      { config: { ...cfg, enqueue: { ...cfg.enqueue, existingItems: 9999 } } },
      { config: { ...cfg, enqueue: { ...cfg.enqueue, samples: 199 } } },
      { config: { ...cfg, enqueue: { ...cfg.enqueue, warmupSamples: 19 } } },
      { config: { ...cfg, enqueue: { ...cfg.enqueue, includeSidecarIdle: false } } },
      { config: { ...cfg, workloads: ['enqueue'] } },
    ];
    for (const mismatch of mismatches) {
      const blocked = evaluateGate({ ...context, calibrationId: FIRST_ROUND_CALIBRATION_ID, ...mismatch });
      expect(blocked.verdict).toBe('fail');
      expect(blocked.claims.calibratedScopedNoRegressionPass).toBe(false);
      expect(blocked.failures.some((entry) => entry.workloadKey === 'budgetCalibration')).toBe(true);
    }
    const storageJson = evaluateGate({ ...context, calibrationId: FIRST_ROUND_CALIBRATION_ID, config: { ...cfg, storageAdapter: 'json' } });
    expect(storageJson.failures.find((entry) => entry.workloadKey === 'budgetCalibration').reasons)
      .toContain('calibration_not_applicable:storage_adapter_mismatch:json');
    const samePrefix = evaluateGate({
      ...context,
      calibrationId: FIRST_ROUND_CALIBRATION_ID,
      baselineCommit: 'ebd72b0a' + 'f'.repeat(32),
    });
    expect(samePrefix.failures.find((entry) => entry.workloadKey === 'budgetCalibration').reasons)
      .toContain(`calibration_not_applicable:baseline_commit_mismatch:${'ebd72b0a' + 'f'.repeat(32)}`);
    const unknownId = evaluateGate({ ...context, calibrationId: 'not-approved' });
    expect(unknownId.verdict).toBe('fail');
    expect(unknownId.failures[0].reasons).toContain('calibration_not_applicable:unknown_calibration_id:not-approved');
    // notes 明确记录校准与不宣称原预算/fullTable。
    const notes = buildArtifactNotes({
      config: cfg,
      singleBuild: false,
      gate: calibrated,
      invocation: ['--calibration', FIRST_ROUND_CALIBRATION_ID],
      candidateAggregate: candidate,
    }).join('\n');
    expect(notes).toContain(`Budget calibration: id=${FIRST_ROUND_CALIBRATION_ID} applied=true`);
    expect(notes).toContain('originalBudgetsPassed=false');
    expect(notes).toContain('fullTableComplete=false');
    expect(notes).toContain('calibrated scoped no-regression gate only');
  });

  it('CLI 解析严格未知参数/缺值报错', () => {
    expect(parseCliArgs(['--profile', 'fast', '--gate', '--rounds=3'], { booleans: ['gate'] }))
      .toEqual({ profile: 'fast', gate: true, rounds: '3' });
    expect(() => parseCliArgs(['--profile'], { booleans: [] })).toThrow(/requires a value/);
    expect(() => parseCliArgs(['--profile', '--gate'], { booleans: ['gate'] })).toThrow(/requires a value/);
  });
});

describe('C2 capability perf harness：口径/矩阵/notes 派生与集成', () => {
  it('requiredAggregateKeys 覆盖必需 workload 矩阵与 subcase', () => {
    expect(requiredAggregateKeys({ profile: 'fast', workloads: ['enqueue'] })).toEqual([
      'enqueue.no_sidecar.10000',
      'enqueue.sidecar_idle.10000',
    ]);
    expect(requiredAggregateKeys({ profile: 'full', workloads: ['normalize', 'enqueue', 'replay', 'ingest', 'resolve'] })).toEqual([
      'normalize.10000',
      'normalize.100000',
      'enqueue.no_sidecar.10000',
      'enqueue.sidecar_idle.10000',
      'replay.settle.10000',
      'ingest.batch50.10000',
      'ingest.batch50.1000.unique_diagnostic',
      'ingest.single.10000',
      'ingest.single.100000',
      'resolve.probe',
    ]);
    const gate = evaluateGate({
      candidateAggregate: {
        'enqueue.no_sidecar.10000': { status: 'ok', sampleCount: 200, medianP50: 1, medianP95: 2, medianP99: 3 },
      },
      baselineAggregate: {
        'enqueue.no_sidecar.10000': { status: 'ok', sampleCount: 200, medianP50: 1, medianP95: 2, medianP99: 3 },
      },
      requiredKeys: requiredAggregateKeys({ profile: 'fast', workloads: ['enqueue'] }),
    });
    expect(gate.verdict).toBe('fail');
    expect(gate.failures.some((entry) => entry.reasons.includes('missing_required_workload:enqueue.sidecar_idle.10000'))).toBe(true);
    expect(gate.scope.missingRequiredKeys).toContain('enqueue.sidecar_idle.10000');
  });

  it('heavy normalize 需 n>=7 样本；resolve 未实现使 full strict incomplete', () => {
    const heavy = (count) => ({
      'normalize.10000': {
        status: 'ok', sampleCount: count, medianP50: 100, medianP95: 100, medianP99: 110, rssPeakDeltaBytes: 0, lock: {},
      },
    });
    const fail = evaluateGate({
      candidateAggregate: heavy(6),
      baselineAggregate: heavy(6),
      requiredKeys: ['normalize.10000'],
      profile: 'fast',
    });
    expect(fail.verdict).toBe('fail');
    expect(fail.failures[0].reasons).toContain('insufficient_samples:6<7');
    expect(fail.results[0].checks.find((check) => check.name === 'minSamples').sampleClass).toBe('heavy');
    const pass = evaluateGate({
      candidateAggregate: heavy(7),
      baselineAggregate: heavy(7),
      requiredKeys: ['normalize.10000'],
      profile: 'fast',
    });
    expect(pass.verdict).toBe('pass');
    expect(pass.results[0].sampleCount).toBe(7);
    expect(pass.results[0].minSamples).toBe(7);

    const incomplete = evaluateGate({
      candidateAggregate: {
        'normalize.10000': heavy(7)['normalize.10000'],
        'resolve.probe': { status: 'not_implemented', sampleCount: 0 },
      },
      baselineAggregate: { 'normalize.10000': heavy(7)['normalize.10000'] },
      requiredKeys: ['normalize.10000', 'resolve.probe'],
      profile: 'full',
      mode: 'single-build',
    });
    expect(incomplete.verdict).toBe('incomplete');
    expect(incomplete.incompleteReasons).toContain('resolve_not_implemented_pre_c2');
    expect(incomplete.failures).toHaveLength(0);
  });

  it('full 不允许 replay partialSampling；notes 从 effectiveConfig/invocation 派生', () => {
    const replayPartial = {
      'replay.settle.10000': {
        status: 'ok', sampleCount: 200, medianP50: 10, medianP95: 20, medianP99: 30,
        rssPeakDeltaBytes: 0, lock: {}, lastMeta: { partialSampling: true, drainComplete: false, settleLimit: 200, items: 10000 },
      },
    };
    const gate = evaluateGate({
      candidateAggregate: replayPartial,
      baselineAggregate: replayPartial,
      requiredKeys: ['replay.settle.10000'],
      profile: 'full',
    });
    expect(gate.verdict).toBe('fail');
    expect(gate.failures[0].reasons).toContain('replay_partial_sampling_not_allowed_in_full');

    const config = resolvePerfConfig({ profileName: 'fast' });
    config.replay.settleLimit = 20;
    const notes20 = buildArtifactNotes({
      config,
      singleBuild: false,
      gate,
      invocation: ['--profile', 'fast', '--replay-settle-limit', '20'],
    });
    expect(notes20.join('\n')).toContain('settleLimit=20');
    expect(notes20.join('\n')).toContain('Workload scope: enqueue');
    expect(notes20.join('\n')).not.toContain('samples 200');
    config.replay.settleLimit = 200;
    const notes200 = buildArtifactNotes({ config, singleBuild: false, gate, invocation: [] });
    expect(notes200.join('\n')).toContain('settleLimit=200');
    expect(notes200.join('\n')).toContain('chainLength=5');
  });
});

describe('C2 capability perf harness：hard-gate contract 与作用域完整性', () => {
  it('fast/full 合法 contract 正例', () => {
    const fast = resolvePerfConfig({ profileName: 'fast' });
    expect(validateHardGateContract({ profile: 'fast', config: fast, opts: {} })).toEqual([]);
    const full = resolvePerfConfig({ profileName: 'full' });
    expect(validateHardGateContract({ profile: 'full', config: full, opts: {} })).toEqual([]);
    const fastNormalize = resolvePerfConfig({
      profileName: 'fast',
      workloads: 'normalize,enqueue',
      overrides: { 'normalize-dirs': '4' },
    });
    expect(validateHardGateContract({ profile: 'fast', config: fastNormalize, opts: { 'normalize-dirs': '4' } })).toEqual([]);
  });

  it('rounds 不足 / chainLength=100 / 未授权 override 负例不能 PASS', () => {
    const fastRounds1 = resolvePerfConfig({ profileName: 'fast', overrides: { rounds: '1' } });
    expect(validateHardGateContract({ profile: 'fast', config: fastRounds1, opts: { rounds: '1' } }))
      .toContain('rounds_below_min:1<2');
    const fastChain100 = resolvePerfConfig({
      profileName: 'fast',
      overrides: { 'normalize-chain-length': '100' },
    });
    expect(validateHardGateContract({ profile: 'fast', config: fastChain100, opts: { 'normalize-chain-length': '100' } }))
      .toContain('normalize_chain_length_not_strict:100!=5');
    const fullRounds6 = resolvePerfConfig({ profileName: 'full', overrides: { rounds: '6' } });
    expect(validateHardGateContract({ profile: 'full', config: fullRounds6, opts: { rounds: '6' } }))
      .toContain('rounds_below_min:6<7');
    const fastLow = resolvePerfConfig({
      profileName: 'fast',
      overrides: { 'enqueue-items': '100', 'enqueue-samples': '20', 'no-sidecar-idle': true, 'enqueue-warmup': '1' },
    });
    const violations = validateHardGateContract({ profile: 'fast', config: fastLow, opts: { 'no-sidecar-idle': true } });
    expect(violations).toEqual(expect.arrayContaining([
      'enqueue_items_not_10000:100',
      'enqueue_samples_below_200:20',
      'enqueue_sidecar_idle_disabled',
      'enqueue_warmup_below_20:1',
    ]));
    const fastIngestLow = resolvePerfConfig({
      profileName: 'fast',
      workloads: 'ingest',
      overrides: { 'ingest-batch-facts': '1000', 'ingest-single-corpus': '1000', 'ingest-single-samples': '20', 'ingest-unique-batches': '5' },
    });
    const ingestViolations = validateHardGateContract({ profile: 'fast', config: fastIngestLow, opts: {} });
    expect(ingestViolations).toEqual(expect.arrayContaining([
      'ingest_batch_facts_not_10000:1000',
      'ingest_unique_diagnostic_not_20:5',
      'ingest_single_corpus_missing:10000',
    ]));
    const fastIngestLowSamples = resolvePerfConfig({
      profileName: 'fast',
      workloads: 'ingest',
      overrides: { 'ingest-single-samples': '20' },
    });
    expect(validateHardGateContract({ profile: 'fast', config: fastIngestLowSamples, opts: {} }))
      .toContain('ingest_single_samples_below_200:10000:20');
    const fastNormalizeLow = resolvePerfConfig({
      profileName: 'fast',
      workloads: 'normalize,enqueue',
      overrides: { 'normalize-dirs': '1' },
    });
    expect(validateHardGateContract({ profile: 'fast', config: fastNormalizeLow, opts: {} }))
      .toContain('normalize_heavy_samples_below_7:2<7');
    const fullSkipResolve = resolvePerfConfig({ profileName: 'full', overrides: { 'skip-resolve-probe': true } });
    expect(validateHardGateContract({ profile: 'full', config: fullSkipResolve, opts: { 'skip-resolve-probe': true } }))
      .toContain('resolve_probe_disabled');
    expect(validateHardGateContract({ profile: 'smoke', config: resolvePerfConfig({ profileName: 'smoke' }), opts: {} }))
      .toContain('profile_not_hard_gate:smoke');
    expect(validateHardGateContract({ profile: 'fast', config: resolvePerfConfig({ profileName: 'fast', overrides: { 'no-warmup': true } }), opts: { 'no-warmup': true } }))
      .toContain('warmup_disabled');
    // §6.1 方法参数锁：replay/ingest warmup 下限、pauseMs profile 默认、seed 默认
    const fastReplayWarmup0 = resolvePerfConfig({ profileName: 'fast', overrides: { 'replay-warmup': '0' } });
    expect(validateHardGateContract({ profile: 'fast', config: fastReplayWarmup0, opts: { 'replay-warmup': '0' } }))
      .toContain('replay_warmup_below_min:0<5');
    const fastIngestWarmup0 = resolvePerfConfig({ profileName: 'fast', overrides: { 'ingest-warmup': '0' } });
    expect(validateHardGateContract({ profile: 'fast', config: fastIngestWarmup0, opts: { 'ingest-warmup': '0' } }))
      .toContain('ingest_warmup_below_min:0<5');
    const fastPause0 = resolvePerfConfig({ profileName: 'fast', overrides: { 'pause-ms': '0' } });
    expect(validateHardGateContract({ profile: 'fast', config: fastPause0, opts: { 'pause-ms': '0' } }))
      .toContain('pause_ms_not_profile_default:0!=250');
    const fullPause0 = resolvePerfConfig({ profileName: 'full', overrides: { 'pause-ms': '0' } });
    expect(validateHardGateContract({ profile: 'full', config: fullPause0, opts: { 'pause-ms': '0' } }))
      .toContain('pause_ms_not_profile_default:0!=1000');
    const fullReplayWarmup0 = resolvePerfConfig({ profileName: 'full', overrides: { 'replay-warmup': '0' } });
    expect(validateHardGateContract({ profile: 'full', config: fullReplayWarmup0, opts: { 'replay-warmup': '0' } }))
      .toContain('replay_warmup_below_min:0<5');
    const fastSeedOverride = resolvePerfConfig({ profileName: 'fast', overrides: { seed: '424242' } });
    expect(validateHardGateContract({ profile: 'fast', config: fastSeedOverride, opts: { seed: '424242' } }))
      .toContain('seed_not_default:424242!=20261215');
    const explicitDefaults = resolvePerfConfig({
      profileName: 'fast',
      overrides: {
        seed: '20261215', 'pause-ms': '250', 'replay-warmup': '5', 'ingest-warmup': '5', 'normalize-chain-length': '5',
      },
    });
    expect(validateHardGateContract({
      profile: 'fast',
      config: explicitDefaults,
      opts: { seed: '20261215', 'pause-ms': '250', 'replay-warmup': '5', 'ingest-warmup': '5', 'normalize-chain-length': '5' },
    })).toEqual([]);
  });

  it('contract violation 即使预算数值通过也不能 PASS；scoped full 不算 fullTableComplete', () => {
    const ok = (key) => ({
      [key]: {
        status: 'ok', sampleCount: 200, medianP50: 5, medianP95: 10, medianP99: 20,
        rssPeakDeltaBytes: 0, lock: {}, lastMeta: {},
      },
    });
    const candidate = {
      ...ok('enqueue.no_sidecar.10000'),
      ...ok('enqueue.sidecar_idle.10000'),
      ...ok('normalize.10000'),
      ...ok('normalize.100000'),
    };
    const baseline = JSON.parse(JSON.stringify(candidate));
    const valid = evaluateGate({
      candidateAggregate: candidate,
      baselineAggregate: baseline,
      gateMode: 'fast',
      requiredKeys: ['enqueue.no_sidecar.10000', 'enqueue.sidecar_idle.10000'],
      profile: 'fast',
      contractViolations: [],
    });
    expect(valid.verdict).toBe('pass');
    expect(valid.scopeComplete).toBe(true);
    expect(valid.fullTableComplete).toBe(false);
    expect(valid.scope.scopeKind).toBe('fast_tier_subset');
    const contractFail = evaluateGate({
      candidateAggregate: candidate,
      baselineAggregate: baseline,
      gateMode: 'fast',
      requiredKeys: ['enqueue.no_sidecar.10000', 'enqueue.sidecar_idle.10000'],
      profile: 'fast',
      contractViolations: ['rounds_below_min:1<2'],
    });
    expect(contractFail.verdict).toBe('fail');
    expect(contractFail.complete).toBe(false);
    expect(contractFail.diagnosticOnly).toBe(true);
    expect(contractFail.failures[0].reasons).toContain('contract_violation:rounds_below_min:1<2');
    // full scoped subset normalize+enqueue 可通过 scope 门禁，但绝不宣称 fullTableComplete
    const scopedCandidate = { ...ok('normalize.10000'), ...ok('normalize.100000'), ...ok('enqueue.no_sidecar.10000'), ...ok('enqueue.sidecar_idle.10000') };
    for (const value of Object.values(scopedCandidate)) value.sampleCount = 7; // normalize needs 7; enqueue still >=200? fix below
    scopedCandidate['enqueue.no_sidecar.10000'].sampleCount = 200;
    scopedCandidate['enqueue.sidecar_idle.10000'].sampleCount = 200;
    const scoped = evaluateGate({
      candidateAggregate: scopedCandidate,
      baselineAggregate: JSON.parse(JSON.stringify(scopedCandidate)),
      gateMode: 'strict',
      requiredKeys: requiredAggregateKeys({ profile: 'full', workloads: ['normalize', 'enqueue'] }),
      profile: 'full',
      contractViolations: [],
    });
    expect(scoped.verdict).toBe('pass');
    expect(scoped.scopeComplete).toBe(true);
    expect(scoped.fullTableComplete).toBe(false);
    expect(scoped.scope.scopeKind).toBe('scoped_subset');
  });

  it('fullTableExpected：full 默认全表 resolve.probe ok 但缺 resolve 预算行仍 incomplete；baseline 无预算 required error fail', () => {
    const ok = (key, sampleCount = 200) => ({
      status: 'ok', sampleCount, medianP50: 5, medianP95: 10, medianP99: 20,
      rssPeakDeltaBytes: 0, lock: {}, lastMeta: {},
    });
    const fullCandidate = {
      'normalize.10000': ok('normalize.10000', 7),
      'normalize.100000': ok('normalize.100000', 7),
      'enqueue.no_sidecar.10000': ok('enqueue.no_sidecar.10000', 200),
      'enqueue.sidecar_idle.10000': ok('enqueue.sidecar_idle.10000', 200),
      'replay.settle.10000': ok('replay.settle.10000', 10000),
      'ingest.batch50.10000': ok('ingest.batch50.10000', 20),
      'ingest.batch50.1000.unique_diagnostic': ok('ingest.batch50.1000.unique_diagnostic', 20),
      'ingest.single.10000': ok('ingest.single.10000', 200),
      'ingest.single.100000': ok('ingest.single.100000', 200),
      'resolve.probe': { status: 'ok', sampleCount: 0 },
    };
    const requiredFull = requiredAggregateKeys({ profile: 'full', workloads: ['normalize', 'enqueue', 'replay', 'ingest', 'resolve'] });
    const strictFull = evaluateGate({
      candidateAggregate: fullCandidate,
      baselineAggregate: JSON.parse(JSON.stringify(fullCandidate)),
      gateMode: 'strict',
      requiredKeys: requiredFull,
      profile: 'full',
      fullTableExpected: true,
    });
    expect(strictFull.verdict).toBe('incomplete');
    expect(strictFull.scopeComplete).toBe(false);
    expect(strictFull.fullTableComplete).toBe(false);
    expect(strictFull.incompleteReasons).toContain('full_table_incomplete');
    expect(strictFull.fullTableMissingKeys).toEqual(expect.arrayContaining([
      'resolve.batch64.10000', 'resolve.batch64.100000', 'resolve.rebuild.100000',
    ]));
    const scopedNoFlag = evaluateGate({
      candidateAggregate: fullCandidate,
      baselineAggregate: JSON.parse(JSON.stringify(fullCandidate)),
      gateMode: 'strict',
      requiredKeys: requiredFull,
      profile: 'full',
      fullTableExpected: false,
    });
    expect(scopedNoFlag.verdict).toBe('pass');
    expect(scopedNoFlag.scopeComplete).toBe(true);
    expect(scopedNoFlag.fullTableComplete).toBe(false);

    // baseline 无预算 required key status=error 与 candidate 一致 fail
    const candidateOk = {
      'ingest.batch50.10000': ok('ingest.batch50.10000', 20),
      'ingest.batch50.1000.unique_diagnostic': ok('ingest.batch50.1000.unique_diagnostic', 20),
    };
    const baselineErr = {
      'ingest.batch50.10000': ok('ingest.batch50.10000', 20),
      'ingest.batch50.1000.unique_diagnostic': { status: 'error', sampleCount: 0 },
    };
    const baselineFail = evaluateGate({
      candidateAggregate: candidateOk,
      baselineAggregate: baselineErr,
      gateMode: 'fast',
      requiredKeys: ['ingest.batch50.10000', 'ingest.batch50.1000.unique_diagnostic'],
      profile: 'fast',
    });
    expect(baselineFail.verdict).toBe('fail');
    expect(baselineFail.failures.some((entry) => entry.workloadKey === 'baseline:ingest.batch50.1000.unique_diagnostic'
      && entry.reasons.includes('baseline_workload_status:error'))).toBe(true);
  });

  it('notes 动态反映 ingest/resolve 实际 scope 与状态', () => {
    const config = resolvePerfConfig({ profileName: 'fast', workloads: 'enqueue,ingest,resolve' });
    const notesNoIngest = buildArtifactNotes({
      config,
      singleBuild: false,
      gate: null,
      invocation: [],
      candidateAggregate: {},
    }).join('\n');
    expect(notesNoIngest).toContain('ingest actual keys: none recorded');
    expect(notesNoIngest).toContain('resolve.probe actual status=not_recorded');
    expect(notesNoIngest).not.toContain('both recorded');
    expect(notesNoIngest).toContain('Fast-tier scope revision (Chief approved)');
    const notesWith = buildArtifactNotes({
      config,
      singleBuild: false,
      gate: null,
      invocation: [],
      candidateAggregate: {
        'ingest.batch50.10000': { status: 'ok' },
        'ingest.batch50.1000.unique_diagnostic': { status: 'error' },
        'resolve.probe': { status: 'pending_c2_2_integration' },
      },
    }).join('\n');
    expect(notesWith).toContain('ingest.batch50.10000:ok');
    expect(notesWith).toContain('ingest.batch50.1000.unique_diagnostic:error');
    expect(notesWith).toContain('resolve.probe actual status=pending_c2_2_integration');
    const notesEnqueueOnly = buildArtifactNotes({
      config: resolvePerfConfig({ profileName: 'fast' }),
      singleBuild: false,
      gate: null,
      invocation: [],
      candidateAggregate: { 'enqueue.no_sidecar.10000': { status: 'ok' } },
    }).join('\n');
    expect(notesEnqueueOnly).toContain('ingest not in workload scope');
    expect(notesEnqueueOnly).toContain('resolve not in workload scope');
  });
});

// 真实编排集成测试（spawn orchestrator/worker/sidecar；不靠 sleep 断言结束，事件驱动）。
const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(here, '..', '..');
const script = join(repoRoot, 'scripts', 'capability-perf.mjs');
const distReady = existsSync(join(repoRoot, 'dist', 'index.js'))
  && existsSync(join(repoRoot, 'packages', 'memory-runtime', 'dist', 'sidecar', 'index.js'));
const tempDirs = [];

function makeTemp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runOrchestrator(args, { env = {}, onStderr = null } = {}) {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: repoRoot,
    env: { ...process.env, MEBULAR_PERF: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let closeInfo = null;
  const closed = new Promise((resolve) => {
    child.once('close', (code, signal) => {
      closeInfo = { code, signal, stdout, stderr };
      resolve(closeInfo);
    });
  });
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => {
    const text = String(chunk);
    stderr += text;
    if (onStderr) onStderr(text, child);
  });
  return { child, closed, get closeInfo() { return closeInfo; } };
}

function leftoverRunDirs(tempRoot) {
  try {
    return readdirSync(tempRoot).filter((name) => name.startsWith('mebular-capability-perf-run-'));
  } catch {
    return [];
  }
}

function dirEntries(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function findNamedFile(root, name) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isFile() && entry.name === name) return full;
    if (entry.isDirectory()) {
      const found = findNamedFile(full, name);
      if (found) return found;
    }
  }
  return null;
}

function readPidFromDiscovery(tempRoot) {
  const file = findNamedFile(tempRoot, 'memory-runtime.json');
  if (!file) return null;
  try {
    const pid = JSON.parse(readFileSync(file, 'utf8')).pid;
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitForPidDead(pid, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !pidAlive(pid);
}

function requireDist() {
  if (!distReady) {
    throw new Error('harness integration tests require built dist (dist/index.js + memory-runtime dist); run npm run build first');
  }
}

function tempEnv(tempRoot, extra = {}) {
  return { TMPDIR: tempRoot, TEMP: tempRoot, TMP: tempRoot, ...extra };
}

const POSIX_SKIP_REASON = 'win32 has no POSIX detached process-group/SIGTERM semantics (Windows kill only direct child; no process-tree cleanup guarantee)';
const posixIt = process.platform === 'win32'
  ? (title, fn, timeout) => it.skip(`[win32 skip: ${POSIX_SKIP_REASON}] ${title}`, fn, timeout)
  : it;

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('C2 capability perf harness：编排层 timeout/signal/真实 sidecar smoke', () => {
  posixIt('worker timeout：真实 git worktree、确定性 test hang、杀 sidecar 进程组并清理 temp/worktree', async () => {
    requireDist();
    const tempRoot = makeTemp('mebular-perf-timeout-test-');
    const workRoot = join(tempRoot, 'worktrees');
    const out = join(tempRoot, 'out.json');
    const stderrBuf = { text: '' };
    let readySeen = false;
    let sidecarPid = null;
    const run = runOrchestrator([
      '--profile', 'smoke', '--candidate', 'HEAD', '--single',
      '--workloads', 'ingest',
      '--worker-timeout-ms', '6000', '--work-root', workRoot, '--output', out,
    ], {
      env: tempEnv(tempRoot, { MEBULAR_PERF_TEST_HANG: 'after-capability-ready' }),
      onStderr: (text) => {
        stderrBuf.text += text;
        if (!readySeen && stderrBuf.text.includes('ingest.capability.ready')) {
          readySeen = true;
          sidecarPid = readPidFromDiscovery(tempRoot);
        }
      },
    });
    const result = await run.closed;
    expect(readySeen).toBe(true);
    expect(sidecarPid).toBeGreaterThan(0);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/worker timeout 6000ms reached|timed out after 6000ms/);
    expect(result.stderr).toContain('worker.test_hang');
    expect(await waitForPidDead(sidecarPid)).toBe(true);
    expect(existsSync(out)).toBe(false);
    expect(leftoverRunDirs(tempRoot)).toEqual([]);
    expect(dirEntries(workRoot)).toEqual([]);
  }, 180000);

  posixIt('SIGTERM：真实 git worktree + idle sidecar PID 死亡 + 清理并返回 143', async () => {
    requireDist();
    const tempRoot = makeTemp('mebular-perf-sigterm-test-');
    const workRoot = join(tempRoot, 'worktrees');
    const out = join(tempRoot, 'out.json');
    let signaled = false;
    let idlePid = null;
    const stderrBuf = { text: '' };
    const run = runOrchestrator([
      '--profile', 'smoke', '--candidate', 'HEAD', '--single',
      '--workloads', 'enqueue',
      '--enqueue-items', '10', '--enqueue-samples', '1', '--enqueue-warmup', '0',
      '--worker-timeout-ms', '120000', '--work-root', workRoot, '--output', out,
    ], {
      env: tempEnv(tempRoot, { MEBULAR_PERF_TEST_HANG: 'after-idle-sidecar-ready' }),
      onStderr: (text, child) => {
        stderrBuf.text += text;
        if (!idlePid) {
          const match = /enqueue\.sidecar\.ready[^\n]*pid=(\d+)/.exec(stderrBuf.text);
          if (match) idlePid = Number(match[1]);
        }
        if (!signaled && idlePid) {
          signaled = true;
          child.kill('SIGTERM');
        }
      },
    });
    const result = await run.closed;
    expect(idlePid).toBeGreaterThan(0);
    expect(signaled).toBe(true);
    expect(result.code).toBe(143);
    expect(result.stderr).toContain('enqueue.sidecar.ready');
    expect(result.stderr).toContain('worker.test_hang');
    expect(result.stderr).toContain('cancelled by SIGTERM');
    expect(result.stderr).toContain('cleanup complete');
    expect(await waitForPidDead(idlePid)).toBe(true);
    expect(existsSync(out)).toBe(false);
    expect(leftoverRunDirs(tempRoot)).toEqual([]);
    expect(dirEntries(workRoot)).toEqual([]);
  }, 180000);

  it('fast hard gate rounds=1 override 负例：contract_violation，不能 PASS', async () => {
    requireDist();
    const tempRoot = makeTemp('mebular-perf-rounds-test-');
    const out = join(tempRoot, 'out.json');
    const run = runOrchestrator([
      '--profile', 'fast', '--candidate', repoRoot, '--baseline', repoRoot,
      '--rounds', '1', '--pause-ms', '0', '--workloads', 'resolve',
      '--gate', '--gate-mode', 'fast', '--output', out,
    ], { env: tempEnv(tempRoot) });
    const result = await run.closed;
    expect(result.code).toBe(1);
    const artifact = JSON.parse(readFileSync(out, 'utf8'));
    expect(artifact.gate.hardGateContract.valid).toBe(false);
    expect(artifact.gate.hardGateContract.violations).toContain('rounds_below_min:1<2');
    expect(artifact.gate.verdict).toBe('fail');
    expect(artifact.gate.complete).toBe(false);
    expect(artifact.gate.diagnosticOnly).toBe(true);
    expect(artifact.gate.failures.some((entry) => entry.workloadKey === 'hardGateContract')).toBe(true);
    expect(artifact.scope.hardGateContract.valid).toBe(false);
    expect(leftoverRunDirs(tempRoot)).toEqual([]);
  }, 60000);

  it('误导性 -strict 文件名在 fast/single-build 诊断下被拒绝', async () => {
    requireDist();
    const tempRoot = makeTemp('mebular-perf-naming-test-');
    const out = join(tempRoot, 'misleading-strict.json');
    const run = runOrchestrator([
      '--profile', 'fast', '--candidate', repoRoot, '--single',
      '--workloads', 'resolve', '--output', out,
    ], { env: tempEnv(tempRoot) });
    const result = await run.closed;
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('refusing misleading "-strict" artifact filename');
    expect(existsSync(out)).toBe(false);
  }, 30000);

  it('纯测量 run（无 --gate）也不得使用误导性 -strict 文件名', async () => {
    requireDist();
    const tempRoot = makeTemp('mebular-perf-naming-nogate-');
    const out = join(tempRoot, 'pure-measure-strict.json');
    const run = runOrchestrator([
      '--profile', 'full', '--candidate', repoRoot, '--baseline', repoRoot,
      '--rounds', '1', '--workloads', 'resolve', '--output', out,
    ], { env: tempEnv(tempRoot) });
    const result = await run.closed;
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('refusing misleading "-strict" artifact filename');
    expect(existsSync(out)).toBe(false);
  }, 30000);

  it('真实 sidecar smoke：ingest shared+unique diagnostic、replay、resolve 只读 probe（C2.2 endpoint 可用）', async () => {
    requireDist();
    const tempRoot = makeTemp('mebular-perf-sidecar-test-');
    const out = join(tempRoot, 'smoke.json');
    const run = runOrchestrator([
      '--profile', 'smoke', '--candidate', repoRoot, '--single',
      '--workloads', 'ingest,replay,resolve',
      '--output', out,
    ], { env: tempEnv(tempRoot) });
    const result = await run.closed;
    if (result.code !== 0) {
      throw new Error(`orchestrator smoke failed code=${result.code} signal=${result.signal}\nstderr=${result.stderr.slice(-4000)}\nstdout=${result.stdout.slice(-2000)}`);
    }
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('ingest.capability.ready');
    expect(result.stderr).toContain('ingest.unique_diagnostic.done');
    expect(result.stderr).toContain('replay.measure.done');
    expect(result.stderr).toContain('resolve.probe.done');
    const artifact = JSON.parse(readFileSync(out, 'utf8'));
    const workloads = artifact.rounds[0].workloads;
    expect(workloads['ingest.batch5.10'].status).toBe('ok');
    expect(workloads['ingest.batch5.25.unique_diagnostic'].status).toBe('ok');
    expect(workloads['ingest.batch5.25.unique_diagnostic'].meta.keyMode).toBe('unique_diagnostic');
    expect(workloads['ingest.single.10'].status).toBe('ok');
    expect(workloads['replay.settle.8'].status).toBe('ok');
    expect(workloads['replay.settle.8'].lock.calls.acquireRotationLock).toBeGreaterThan(0);
    expect(workloads['resolve.probe'].status).toBe('pending_c2_2_integration');
    expect(workloads['resolve.probe'].meta.evidence).toMatchObject({ httpStatus: 200, code: null });
    expect(artifact.config.replay.settleLimit).toBe(0);
    expect(artifact.notes.join('\n')).toContain('settleLimit=0');
    expect(artifact.notes.join('\n')).toContain('ingest actual keys:');
    expect(artifact.notes.join('\n')).toContain('resolve.probe actual status=pending_c2_2_integration');
    expect(artifact.notes.join('\n')).toContain('Invocation:');
    expect(artifact.invocation).toEqual(expect.arrayContaining(['--workloads', 'ingest,replay,resolve']));
    expect(artifact.environment.processTreeKill).toBe(
      process.platform === 'win32' ? 'windows_direct_child_only_not_process_tree' : 'posix_detached_process_group_sigterm_sigkill',
    );
    expect(leftoverRunDirs(tempRoot)).toEqual([]);
  }, 180000);
});

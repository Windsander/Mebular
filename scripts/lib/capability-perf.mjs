// C2 capability 性能基准共享库（纯函数 + 预算/档位/夹具/门禁）。
//
// 契约来源：capability-l2-design-addendum-phase0.5 §6.1。
// 本模块不启动进程、不访问网络；orchestrator 与 worker 共用这里的预算/夹具/统计。
// 结果 JSON 只写私有临时目录或 CI artifact，不提交 docs/quality。

import {
  FIRST_ROUND_CALIBRATION,
  FIRST_ROUND_CALIBRATION_ID,
  resolveBudgetCalibration,
} from './capability-perf-calibration.mjs';

export {
  FIRST_ROUND_CALIBRATION,
  FIRST_ROUND_CALIBRATION_ID,
  resolveBudgetCalibration,
};

export const CAPABILITY_PERF_SCHEMA = 'mebular.capability-perf/1';
export const BUDGETS_SOURCE = 'capability-l2-design-addendum-phase0.5-2026-12-15 §6.1';

/** §6.1 原始初始可接受预算（原样保留；仅显式 calibration 标志且严格 scope 匹配时在 gate 中使用 calibrated ceiling）。 */
export const BUDGETS = Object.freeze({
  'ingest.single': Object.freeze({ p95Ms: 1000, p99Ms: 2000, relativeP95: 1.15, minSamples: 200 }),
  enqueue: Object.freeze({ p95Ms: 25, p99Ms: 60, relativeP95: 1.15, minSamples: 200 }),
  'replay.settle': Object.freeze({ p95Ms: 80, p99Ms: 200, relativeP95: 1.15, minSamples: 200 }),
  // 重型操作（normalize / FactIndex rebuild）：≥7 次独立目录/重跑样本，如实报告 sampleCount（不冒称 200）。
  'normalize.10000': Object.freeze({ p95Ms: 1500, p99Ms: 3000, relativeP95: 1.15, minSamples: 7, sampleClass: 'heavy' }),
  'normalize.100000': Object.freeze({ p95Ms: 15000, p99Ms: 30000, relativeP95: 1.15, minSamples: 7, sampleClass: 'heavy' }),
  'resolve.batch64.10000': Object.freeze({ p95Ms: 60, p99Ms: 150, relativeP95: 1.15, minSamples: 200, sampleClass: 'micro' }),
  'resolve.batch64.100000': Object.freeze({ p95Ms: 150, p99Ms: 350, relativeP95: 1.15, minSamples: 200, sampleClass: 'micro' }),
  'resolve.rebuild.100000': Object.freeze({ p95Ms: 3000, p99Ms: 6000, relativeP95: 1.15, minSamples: 7, sampleClass: 'heavy' }),
});

export const RSS_100K_BUDGET_BYTES = 300 * 1024 * 1024;
export const NORMALIZE_100K_TO_10K_MAX_RATIO = 15;
export const MIN_MICRO_SAMPLES = 200;
export const REPLAY_10K_QUEUE = 10000;
export const NORMALIZE_SIZES = Object.freeze([10000, 100000]);
/** §6.1 严格 fixture：5-chain / 2000-lineage 10k 混合 replacement/rotation。 */
export const NORMALIZE_CHAIN_LENGTH = 5;

export const ALL_WORKLOADS = Object.freeze(['normalize', 'enqueue', 'replay', 'ingest', 'resolve']);

/**
 * 档位（fast = PR 10k 小档；full = nightly 10k/100k 严格表；smoke = 本地自检/smoke）。
 * 任何字段可由 CLI --override 覆盖；结果 JSON 记录最终 effectiveConfig。
 */
export const CAPABILITY_PERF_PROFILES = Object.freeze({
  smoke: Object.freeze({
    rounds: 1,
    pauseMs: 0,
    workerTimeoutMs: 180_000,
    storageAdapter: 'sqlite',
    defaultWorkloads: Object.freeze([...ALL_WORKLOADS]),
    normalize: Object.freeze({ sizes: Object.freeze([50]), dirsPerRun: 1, chainLength: 5 }),
    enqueue: Object.freeze({ existingItems: 50, samples: 10, warmupSamples: 3, includeSidecarIdle: true }),
    replay: Object.freeze({ items: 8, settleLimit: 0, warmupItems: 2 }),
    ingest: Object.freeze({
      batch: Object.freeze({ facts: 10, batchSize: 5, sampleLimit: 0 }),
      uniqueDiagnostic: Object.freeze({ enabled: true, batches: 5 }),
      singleCorpora: Object.freeze([Object.freeze({ facts: 10, samples: 4 })]),
      warmupSamples: 2,
    }),
    resolve: Object.freeze({ probe: true }),
    orchestratorWarmup: false,
  }),
  fast: Object.freeze({
    // PR 10k 小档：2 轮（A/B、B/A 各一轮）满足交替要求；replay 从真实 10k 队列采样
    // 200 个 settle 样本（≥200 样本下限）以限制 PR 时长；nightly/full 才 drain 全 10k。
    rounds: 2,
    pauseMs: 250,
    workerTimeoutMs: 1_200_000,
    storageAdapter: 'sqlite',
    // Chief 正式批准的 fast-tier scope 修订：fast 默认 hard-gate scope = enqueue（10k items,
    // no_sidecar + sidecar_idle, ≥200 samples, interleaved rounds≥2）。normalize/rebuild 重型
    // 操作需 ≥7 独立样本，由 nightly full strict（rounds=7 => n=7）覆盖；replay/ingest/resolve
    // 也由 nightly strict 覆盖。显式 --workloads 选入其他 workload 时仍使用严格 10k/100k 口径
    // 与样本下限（不映射 1000-fact 到预算行；任何偏离 hard-gate contract 不能 PASS）。
    defaultWorkloads: Object.freeze(['enqueue']),
    normalize: Object.freeze({ sizes: Object.freeze([10000]), dirsPerRun: 1, chainLength: NORMALIZE_CHAIN_LENGTH }),
    enqueue: Object.freeze({ existingItems: 10000, samples: 200, warmupSamples: 20, includeSidecarIdle: true }),
    replay: Object.freeze({ items: REPLAY_10K_QUEUE, settleLimit: 200, warmupItems: 5 }),
    ingest: Object.freeze({
      batch: Object.freeze({ facts: 10000, batchSize: 50, sampleLimit: 0 }),
      uniqueDiagnostic: Object.freeze({ enabled: true, batches: 20 }),
      singleCorpora: Object.freeze([Object.freeze({ facts: 10000, samples: 200 })]),
      warmupSamples: 5,
    }),
    resolve: Object.freeze({ probe: true }),
    orchestratorWarmup: true,
  }),
  full: Object.freeze({
    rounds: 7,
    pauseMs: 1000,
    workerTimeoutMs: 14_400_000,
    storageAdapter: 'sqlite',
    defaultWorkloads: Object.freeze([...ALL_WORKLOADS]),
    normalize: Object.freeze({ sizes: Object.freeze([10000, 100000]), dirsPerRun: 1, chainLength: NORMALIZE_CHAIN_LENGTH }),
    enqueue: Object.freeze({ existingItems: 10000, samples: 1000, warmupSamples: 20, includeSidecarIdle: true }),
    replay: Object.freeze({ items: REPLAY_10K_QUEUE, settleLimit: 0, warmupItems: 5 }),
    ingest: Object.freeze({
      batch: Object.freeze({ facts: 10000, batchSize: 50, sampleLimit: 0 }),
      uniqueDiagnostic: Object.freeze({ enabled: true, batches: 20 }),
      singleCorpora: Object.freeze([
        Object.freeze({ facts: 10000, samples: 1000 }),
        Object.freeze({ facts: 100000, samples: 200 }),
      ]),
      warmupSamples: 5,
    }),
    resolve: Object.freeze({ probe: true }),
    orchestratorWarmup: true,
  }),
});

export function cloneProfile(profile) {
  return JSON.parse(JSON.stringify(profile));
}

/** 解析 CLI 参数（--key value / --flag）。未知参数直接报错，避免静默忽略。 */
export function parseCliArgs(argv, { booleans = [], allowPositional = false } = {}) {
  const boolSet = new Set(booleans);
  const out = {};
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--') {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith('--')) {
      if (!allowPositional) throw new Error(`unexpected positional argument: ${arg}`);
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const key = (eq >= 0 ? arg.slice(0, eq) : arg).slice(2);
    if (key.length === 0) throw new Error('empty option name');
    if (boolSet.has(key)) {
      if (eq >= 0) out[key] = arg.slice(eq + 1) !== 'false' && arg.slice(eq + 1) !== '0';
      else out[key] = true;
      continue;
    }
    if (eq >= 0) {
      out[key] = arg.slice(eq + 1);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`option --${key} requires a value`);
    }
    out[key] = value;
    index += 1;
  }
  if (allowPositional) out._ = positional;
  return out;
}

export function parsePositiveInt(name, value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) throw new Error(`${name} must be a positive integer`);
  return number;
}

export function parseNonNegativeInt(name, value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0) throw new Error(`${name} must be a non-negative integer`);
  return number;
}

/** 解析逗号分隔的 workload 列表。 */
export function parseWorkloadList(value) {
  if (value === undefined || value === null || value === '') return [...ALL_WORKLOADS];
  const items = String(value).split(',').map((entry) => entry.trim()).filter(Boolean);
  const unknown = items.filter((entry) => !ALL_WORKLOADS.includes(entry));
  if (unknown.length > 0) throw new Error(`unknown workload(s): ${unknown.join(', ')}`);
  if (items.length === 0) throw new Error('workloads cannot be empty');
  return [...new Set(items)];
}

/** 构造 effective worker/report 配置并应用 CLI 覆盖。 */
export function resolvePerfConfig({ profileName = 'full', workloads, overrides = {} } = {}) {
  const profile = CAPABILITY_PERF_PROFILES[profileName];
  if (!profile) throw new Error(`unknown profile: ${profileName}`);
  const config = {
    profile: profileName,
    ...cloneProfile(profile),
  };
  config.workloads = parseWorkloadList(workloads ?? overrides.workloads ?? config.defaultWorkloads);
  const seed = parsePositiveInt('seed', overrides.seed, 20261215);
  config.seed = seed;
  config.rounds = parsePositiveInt('rounds', overrides.rounds, config.rounds);
  config.pauseMs = parseNonNegativeInt('pause-ms', overrides['pause-ms'], config.pauseMs);
  if (overrides.storage !== undefined) {
    if (!['sqlite', 'json'].includes(overrides.storage)) throw new Error('--storage must be sqlite or json');
    config.storageAdapter = overrides.storage;
  }
  if (overrides['normalize-chain-length'] !== undefined) {
    config.normalize.chainLength = parsePositiveInt('normalize-chain-length', overrides['normalize-chain-length'], config.normalize.chainLength ?? 5);
    if (config.normalize.chainLength < 2) throw new Error('--normalize-chain-length must be >= 2');
  }
  if (overrides['normalize-sizes'] !== undefined) {
    const sizes = String(overrides['normalize-sizes'])
      .split(',')
      .map((entry) => Number(entry.trim()));
    const chainLength = config.normalize.chainLength ?? 5;
    if (sizes.length === 0 || sizes.some((size) => !Number.isInteger(size) || size <= 0 || size % chainLength !== 0)) {
      throw new Error(`--normalize-sizes must be comma-separated positive multiples of chainLength (${chainLength})`);
    }
    config.normalize.sizes = sizes;
  }
  if (overrides['normalize-dirs'] !== undefined) {
    config.normalize.dirsPerRun = parsePositiveInt('normalize-dirs', overrides['normalize-dirs'], 1);
  }
  if (config.normalize && !Number.isInteger(config.normalize.chainLength)) {
    config.normalize.chainLength = 5;
  }
  if (overrides['enqueue-items'] !== undefined) {
    config.enqueue.existingItems = parsePositiveInt('enqueue-items', overrides['enqueue-items'], config.enqueue.existingItems);
  }
  if (overrides['enqueue-samples'] !== undefined) {
    config.enqueue.samples = parsePositiveInt('enqueue-samples', overrides['enqueue-samples'], config.enqueue.samples);
  }
  if (overrides['enqueue-warmup'] !== undefined) {
    config.enqueue.warmupSamples = parseNonNegativeInt('enqueue-warmup', overrides['enqueue-warmup'], config.enqueue.warmupSamples);
  }
  if (overrides['no-sidecar-idle'] === true) config.enqueue.includeSidecarIdle = false;
  if (overrides['replay-items'] !== undefined) {
    config.replay.items = parsePositiveInt('replay-items', overrides['replay-items'], config.replay.items);
  }
  if (overrides['replay-settle-limit'] !== undefined) {
    config.replay.settleLimit = parseNonNegativeInt('replay-settle-limit', overrides['replay-settle-limit'], 0);
  }
  if (overrides['replay-warmup'] !== undefined) {
    config.replay.warmupItems = parseNonNegativeInt('replay-warmup', overrides['replay-warmup'], config.replay.warmupItems);
  }
  if (overrides['ingest-batch-facts'] !== undefined) {
    config.ingest.batch.facts = parsePositiveInt('ingest-batch-facts', overrides['ingest-batch-facts'], config.ingest.batch.facts);
  }
  if (overrides['ingest-batch-size'] !== undefined) {
    config.ingest.batch.batchSize = parsePositiveInt('ingest-batch-size', overrides['ingest-batch-size'], config.ingest.batch.batchSize);
  }
  if (overrides['ingest-batch-sample-limit'] !== undefined) {
    const limit = parseNonNegativeInt('ingest-batch-sample-limit', overrides['ingest-batch-sample-limit'], config.ingest.batch.sampleLimit);
    config.ingest.batch.sampleLimit = limit;
  }
  if (overrides['ingest-single-corpus'] !== undefined) {
    config.ingest.singleCorpora = String(overrides['ingest-single-corpus'])
      .split(',')
      .map((entry) => parsePositiveInt('ingest-single-corpus', entry.trim(), 10000))
      .map((facts) => ({ facts, samples: 200 }));
  }
  if (overrides['ingest-single-samples'] !== undefined) {
    const samples = parsePositiveInt('ingest-single-samples', overrides['ingest-single-samples'], 200);
    config.ingest.singleCorpora = config.ingest.singleCorpora.map((entry) => ({ ...entry, samples }));
  }
  if (overrides['ingest-warmup'] !== undefined) {
    config.ingest.warmupSamples = parseNonNegativeInt('ingest-warmup', overrides['ingest-warmup'], config.ingest.warmupSamples);
  }
  if (overrides['ingest-unique-batches'] !== undefined) {
    const batches = parseNonNegativeInt('ingest-unique-batches', overrides['ingest-unique-batches'], 20);
    config.ingest.uniqueDiagnostic = { enabled: batches > 0, batches };
  }
  if (overrides['fast-replay-settle-limit'] !== undefined) {
    config.replay.settleLimit = parseNonNegativeInt('fast-replay-settle-limit', overrides['fast-replay-settle-limit'], 0);
  }
  if (overrides['skip-resolve-probe'] === true) config.resolve.probe = false;
  if (overrides.rounds !== undefined) config.rounds = parsePositiveInt('rounds', overrides.rounds, config.rounds);
  // 校验 batch 规模整除（batch 总数必须覆盖 facts）。
  if (config.workloads.includes('ingest')) {
    const { batch } = config.ingest;
    if (batch.facts % batch.batchSize !== 0) {
      throw new Error('ingest batch.facts must be divisible by batch.batchSize');
    }
    for (const corpus of config.ingest.singleCorpora) {
      if (corpus.facts % batch.batchSize !== 0) {
        throw new Error(`ingest single corpus facts (${corpus.facts}) must be divisible by batchSize (${batch.batchSize})`);
      }
    }
  }
  // 把 rounds 写入 top-level；worker 不需要 rounds。
  if (!Array.isArray(config.workloads) || config.workloads.length === 0) {
    throw new Error('effective config has no workloads');
  }
  return config;
}

/** 按 §6.1 预算表把原始 workload key 映射到预算行。 */
export function budgetRuleKey(workloadKey) {
  // 只有 §6.1 的 10k/100k 数据集口径才映射预算行；1000-fact 诊断不映射 ingest.single。
  if (/^ingest\.single\.(?:10000|100000)$/.test(workloadKey)) return 'ingest.single';
  if (/^enqueue\.(?:no_sidecar|sidecar_idle)\.10000$/.test(workloadKey)) return 'enqueue';
  if (/^replay\.settle\.10000$/.test(workloadKey)) return 'replay.settle';
  if (workloadKey === 'normalize.10000' || workloadKey === 'normalize.100000') return workloadKey;
  if (workloadKey === 'resolve.batch64.10000' || workloadKey === 'resolve.batch64.100000') return workloadKey;
  if (workloadKey === 'resolve.rebuild.100000') return workloadKey;
  return null;
}

export function budgetForWorkload(workloadKey) {
  const key = budgetRuleKey(workloadKey);
  return key ? { key, ...BUDGETS[key] } : null;
}

/**
 * profile/workload 矩阵必需 artifact key（gate 不得缺项 PASS）：
 * - normalize：strict/full 必需 10k+100k；fast 若显式选入必需 10k；
 * - enqueue：yes 的子集必须同时记录 no_sidecar 与 sidecar_idle；
 * - replay：10k queue；
 * - ingest：必须同时记录 batch shared、batch unique_diagnostic、single 10k（full 还要 100k）；
 * - resolve：resolve.probe（未实现时 full strict incomplete）。
 */
export function validateHardGateContract({ profile = 'full', config, opts = {} } = {}) {
  const violations = [];
  if (!config) return ['missing_config'];
  if (profile === 'smoke') violations.push('profile_not_hard_gate:smoke');
  if (!['fast', 'full'].includes(profile)) violations.push(`profile_not_hard_gate:${profile}`);
  const profileDefaults = profile === 'fast'
    ? { pauseMs: 250, replayWarmupItems: 5, ingestWarmupSamples: 5, seed: 20261215 }
    : { pauseMs: 1000, replayWarmupItems: 5, ingestWarmupSamples: 5, seed: 20261215 };
  if (profile === 'fast' && config.rounds < 2) violations.push(`rounds_below_min:${config.rounds}<2`);
  if (profile === 'full' && config.rounds < 7) violations.push(`rounds_below_min:${config.rounds}<7`);
  if (config.normalize?.chainLength !== 5) {
    violations.push(`normalize_chain_length_not_strict:${config.normalize?.chainLength}!=5`);
  }
  if (config.orchestratorWarmup !== true) violations.push('warmup_disabled');
  if (opts['no-warmup'] === true) violations.push('warmup_disabled');
  if (config.pauseMs !== profileDefaults.pauseMs) {
    violations.push(`pause_ms_not_profile_default:${config.pauseMs}!=${profileDefaults.pauseMs}`);
  }
  if (config.seed !== profileDefaults.seed) {
    violations.push(`seed_not_default:${config.seed}!=${profileDefaults.seed}`);
  }
  if ((config.replay?.warmupItems ?? 0) < profileDefaults.replayWarmupItems) {
    violations.push(`replay_warmup_below_min:${config.replay?.warmupItems ?? 0}<${profileDefaults.replayWarmupItems}`);
  }
  if ((config.ingest?.warmupSamples ?? 0) < profileDefaults.ingestWarmupSamples) {
    violations.push(`ingest_warmup_below_min:${config.ingest?.warmupSamples ?? 0}<${profileDefaults.ingestWarmupSamples}`);
  }
  const workloads = config.workloads ?? [];
  if (workloads.includes('normalize')) {
    const requiredSizes = profile === 'full' ? [10000, 100000] : [10000];
    const sizes = [...(config.normalize?.sizes ?? [])].sort((a, b) => a - b);
    if (JSON.stringify(sizes) !== JSON.stringify(requiredSizes)) {
      violations.push(`normalize_sizes_not_strict:${sizes.join(',')}`);
    }
    const totalSamples = (config.normalize?.dirsPerRun ?? 0) * config.rounds;
    if (totalSamples < 7) violations.push(`normalize_heavy_samples_below_7:${totalSamples}<7`);
  }
  if (workloads.includes('enqueue')) {
    if (config.enqueue?.existingItems !== 10000) {
      violations.push(`enqueue_items_not_10000:${config.enqueue?.existingItems}`);
    }
    if (config.enqueue?.samples < 200) {
      violations.push(`enqueue_samples_below_200:${config.enqueue?.samples}`);
    }
    if (config.enqueue?.includeSidecarIdle !== true) violations.push('enqueue_sidecar_idle_disabled');
    if ((config.enqueue?.warmupSamples ?? 0) < 20) {
      violations.push(`enqueue_warmup_below_20:${config.enqueue?.warmupSamples ?? 0}`);
    }
  }
  if (workloads.includes('replay')) {
    if (config.replay?.items !== 10000) violations.push(`replay_items_not_10000:${config.replay?.items}`);
    if (profile === 'full' && config.replay?.settleLimit !== 0) {
      violations.push(`full_replay_settle_limit_not_zero:${config.replay?.settleLimit}`);
    }
    if (profile === 'fast' && config.replay?.settleLimit > 0 && config.replay.settleLimit < 200) {
      violations.push(`fast_replay_samples_below_200:${config.replay.settleLimit}`);
    }
  }
  if (workloads.includes('ingest')) {
    if (config.ingest?.batch?.facts !== 10000) {
      violations.push(`ingest_batch_facts_not_10000:${config.ingest?.batch?.facts}`);
    }
    if (config.ingest?.batch?.batchSize !== 50) {
      violations.push(`ingest_batch_size_not_50:${config.ingest?.batch?.batchSize}`);
    }
    if (config.ingest?.batch?.sampleLimit !== 0) {
      violations.push(`ingest_batch_partial_sampling:${config.ingest?.batch?.sampleLimit}`);
    }
    if (config.ingest?.uniqueDiagnostic?.enabled !== true || config.ingest?.uniqueDiagnostic?.batches !== 20) {
      violations.push(`ingest_unique_diagnostic_not_20:${config.ingest?.uniqueDiagnostic?.batches ?? 'disabled'}`);
    }
    const requiredFacts = profile === 'full' ? [10000, 100000] : [10000];
    const corpora = config.ingest?.singleCorpora ?? [];
    for (const facts of requiredFacts) {
      const entry = corpora.find((corpus) => corpus.facts === facts);
      if (!entry) violations.push(`ingest_single_corpus_missing:${facts}`);
      else if (entry.samples < 200) violations.push(`ingest_single_samples_below_200:${facts}:${entry.samples}`);
    }
  }
  if (workloads.includes('resolve') && config.resolve?.probe !== true) {
    violations.push('resolve_probe_disabled');
  }
  return [...new Set(violations)];
}

export function requiredAggregateKeys({ profile = 'full', workloads = [] } = {}) {
  const keys = [];
  if (workloads.includes('normalize')) {
    keys.push('normalize.10000');
    if (profile === 'full') keys.push('normalize.100000');
  }
  if (workloads.includes('enqueue')) {
    keys.push('enqueue.no_sidecar.10000', 'enqueue.sidecar_idle.10000');
  }
  if (workloads.includes('replay')) keys.push('replay.settle.10000');
  if (workloads.includes('ingest')) {
    keys.push('ingest.batch50.10000', 'ingest.batch50.1000.unique_diagnostic', 'ingest.single.10000');
    if (profile === 'full') keys.push('ingest.single.100000');
  }
  if (workloads.includes('resolve')) keys.push('resolve.probe');
  return keys;
}

export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

export function median(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function roundNumber(value, digits = 4) {
  if (!Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** 样本汇总：p50/p95/p99/max/min/mean，按 §6.1 口径。 */
export function summarizeSamples(samples, { wallMs = null } = {}) {
  const clean = (samples ?? []).filter((value) => typeof value === 'number' && Number.isFinite(value));
  if (clean.length === 0) {
    return {
      count: 0,
      min: null,
      mean: null,
      p50: null,
      p95: null,
      p99: null,
      max: null,
      totalMs: 0,
      ...(wallMs !== null ? { opsPerSec: 0 } : {}),
    };
  }
  let sum = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of clean) {
    sum += value;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const mean = sum / clean.length;
  return {
    count: clean.length,
    min: roundNumber(min),
    mean: roundNumber(mean),
    p50: roundNumber(percentile(clean, 0.5)),
    p95: roundNumber(percentile(clean, 0.95)),
    p99: roundNumber(percentile(clean, 0.99)),
    max: roundNumber(max),
    totalMs: roundNumber(sum),
    ...(wallMs !== null && wallMs > 0
      ? { opsPerSec: roundNumber((clean.length * 1000) / wallMs) }
      : {}),
  };
}

/** 固定种子 PRNG（mulberry32），夹具跨机器可复现。 */
export function createRng(seed) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 生成 legacy lineage fixture（size 必须是 chainLength 的倍数；默认 5）。
 * 每条链混合 replacement / rotation 边：
 *   root(0) dead；非根节点若 depth % rotationEvery === 0 则为 rotation 入边
 *   （parent.replacedBy = child.id），否则为 replacement 入边
 *   （child.meta.replacementOf = parent.id）；链尾 active，其余按入边状态 dead/replaced。
 * 默认 chainLength=5 覆盖旧 5 节点模式：0 dead -> 1 replaced(meta.replacementOf=0,
 * replacedBy=2) -> 2 dead(parentId=1) -> 3 replaced(meta.replacementOf=2, replacedBy=4)
 * -> 4 active(parentId=3)。
 * 所有节点故意缺 splitDepth 且 generation 递增（旧 58cb 错误语义），确保都必须归一化。
 * strict/full/fast 默认严格使用 chainLength=5（10k=2000 lineages）的混合链口径；
 * chainLength 参数仅作为显式诊断 override 保留（正式 hard gate 会拒绝 !=5）。
 */
export function buildLegacyChainItem({ id, requestId, body, createdAt, expiresAt, lineageRootId, generation, parentId, state, replacedBy, replacementOf }) {
  return {
    version: 1,
    id,
    requestId,
    endpoint: '/internal-object',
    method: 'POST',
    body,
    createdAt,
    expiresAt,
    attempts: 0,
    lastAttemptAt: null,
    lastError: null,
    lineageRootId,
    generation,
    parentId,
    state,
    ...(replacedBy ? { replacedBy } : {}),
    ...(replacementOf ? { meta: { replacementOf } } : {}),
  };
}

export function legacyFixtureItemSpec(size, index, seed, now, chainLength = 5) {
  if (!Number.isInteger(chainLength) || chainLength < 2) {
    throw new Error('legacy fixture chainLength must be an integer >= 2');
  }
  if (!Number.isInteger(size) || size <= 0 || size % chainLength !== 0) {
    throw new Error(`legacy fixture size must be a positive multiple of ${chainLength}`);
  }
  if (!Number.isInteger(index) || index < 0 || index >= size) throw new Error('legacy fixture index out of range');
  const lineage = Math.floor(index / chainLength);
  const depth = index % chainLength;
  const lastDepth = chainLength - 1;
  const rotationEvery = Math.max(2, Math.floor(chainLength / 5));
  const rootId = `ob_leg_${lineage}_0`;
  const id = `ob_leg_${lineage}_${depth}`;
  // 旧 replacement/rotation 混用：default chainLength=5 保持既有边界时间戳形态。
  const createdAt = chainLength === 5
    ? now - 600_000 + lineage * 5 + (depth === 4 ? 2 : depth % 2 === 1 ? 0 : depth)
    : now - 600_000 + lineage * chainLength + depth;
  const expiresAt = now + 86_400_000;
  const parentId = depth === 0 ? null : `ob_leg_${lineage}_${depth - 1}`;
  const incomingRotation = depth > 0 && depth % rotationEvery === 0;
  const nextRotation = depth < lastDepth && (depth + 1) % rotationEvery === 0;
  const state = depth === 0
    ? 'dead'
    : depth === lastDepth
      ? 'active'
      : incomingRotation
        ? 'dead'
        : 'replaced';
  const dir = state === 'active' ? 'active' : state === 'dead' ? 'dead' : 'replaced';
  const replacedBy = nextRotation ? `ob_leg_${lineage}_${depth + 1}` : null;
  const replacementOf = depth > 0 && !incomingRotation ? parentId : null;
  const item = buildLegacyChainItem({
    id,
    requestId: `req_${id}`,
    body: { kind: 'context_checkpoint', expectedRevision: depth + 1, lineage, depth, seed },
    createdAt,
    expiresAt,
    lineageRootId: rootId,
    generation: depth,
    parentId,
    state,
    replacedBy,
    replacementOf,
  });
  return { dir, item };
}

/** 生成 normalized active outbox item（enqueue 10k 既有目录用，无需归一化）。 */
export function buildActiveOutboxItem({ id, requestId = `req_${id}`, endpoint = '/internal-object', body, createdAt, expiresAt, meta = undefined }) {
  return {
    version: 1,
    id,
    requestId,
    endpoint,
    method: 'POST',
    body: body ?? { kind: 'context_checkpoint', expectedRevision: 1 },
    createdAt,
    expiresAt,
    attempts: 0,
    lastAttemptAt: null,
    lastError: null,
    lineageRootId: id,
    generation: 0,
    splitDepth: 0,
    parentId: null,
    state: 'active',
    ...(meta ? { meta } : {}),
  };
}

/** 生成真实 capability `/write` 的小型 outbox item（replay 10k queue 用）。 */
export function buildReplayOutboxItem({ id, index, createdAt, expiresAt }) {
  const requestId = `req_${id}`;
  return buildActiveOutboxItem({
    id,
    requestId,
    endpoint: '/write',
    body: {
      requestId,
      actor: { type: 'agent', agentId: 'perf' },
      items: [{
        clientItemId: id,
        domain: 'agent:perf',
        kind: 'fact',
        content: { subject: `perf-subject-${index}`, predicate: 'value', object: `perf-object-${index}` },
        provenance: { source: 'runtime', extractor: 'host' },
      }],
    },
    createdAt,
    expiresAt,
  });
}

/** 交错顺序：偶数轮 A/B，奇数轮 B/A（A=baseline, B=candidate）。 */
export function buildInterleavePlan(rounds, { baseline, candidate } = {}) {
  if (!Number.isInteger(rounds) || rounds <= 0) throw new Error('rounds must be a positive integer');
  const roles = baseline && candidate ? ['baseline', 'candidate'] : ['candidate'];
  const plan = [];
  for (let round = 0; round < rounds; round += 1) {
    const order = roles.length === 2 && round % 2 === 1 ? ['candidate', 'baseline'] : [...roles];
    plan.push({ round, order });
  }
  return plan;
}

/** 聚合单 role 单 workload 的全部轮次；保留每轮 stats/samples，取各轮 p95/p99 的中位数。 */
export function aggregateWorkloadRounds(roundEntries) {
  const entries = (roundEntries ?? []).filter(Boolean);
  const okEntries = entries.filter((entry) => entry.status === 'ok' && Array.isArray(entry.samples));
  if (entries.length === 0) return null;
  const statuses = new Set(entries.map((entry) => entry.status));
  const status = statuses.has('error') || statuses.has('incomplete')
    ? (statuses.has('error') ? 'error' : 'incomplete')
    : statuses.has('ok') ? 'ok' : [...statuses][0];
  const allSamples = [];
  const roundP50 = [];
  const roundP95 = [];
  const roundP99 = [];
  for (const entry of okEntries) {
    if (!entry.stats || entry.stats.count === 0) continue;
    allSamples.push(...entry.samples);
    if (typeof entry.stats.p50 === 'number') roundP50.push(entry.stats.p50);
    if (typeof entry.stats.p95 === 'number') roundP95.push(entry.stats.p95);
    if (typeof entry.stats.p99 === 'number') roundP99.push(entry.stats.p99);
  }
  return {
    status,
    rounds: entries.length,
    okRounds: okEntries.length,
    sampleCount: allSamples.length,
    medianP50: median(roundP50),
    medianP95: median(roundP95),
    medianP99: median(roundP99),
    pooledStats: summarizeSamples(allSamples),
    rssPeakBytes: entries.reduce((max, entry) => {
      const peak = entry.rss?.peakBytes;
      return typeof peak === 'number' && peak > max ? peak : max;
    }, 0),
    rssPeakDeltaBytes: entries.reduce((max, entry) => {
      const delta = entry.rss?.deltaBytes;
      return typeof delta === 'number' && delta > max ? delta : max;
    }, 0),
    lock: entries.reduce((acc, entry) => ({
      waitMs: acc.waitMs + (Number(entry.lock?.waitMs) || 0),
      conflicts: acc.conflicts + (Number(entry.lock?.conflicts) || 0),
      blocked: acc.blocked + (Number(entry.lock?.blocked) || 0),
    }), { waitMs: 0, conflicts: 0, blocked: 0 }),
    errors: entries.flatMap((entry) => entry.errors ?? []),
    meta: entries.map((entry) => entry.meta ?? {}),
    lastMeta: entries[entries.length - 1]?.meta ?? {},
  };
}

/**
 * 预算门禁：绝对 + 相对 + 样本数 + normalize 100k/10k 线性比 + RSS 100k。
 * gateMode=fast 时绝对预算按 absoluteSlackFactor=2 防抖（§6.1 PR fast）；
 * strict（nightly）使用表中原始值。
 */
export function evaluateGate({
  candidateAggregate,
  baselineAggregate = null,
  gateMode = 'strict',
  mode = 'interleaved',
  requiredKeys = null,
  profile = null,
  contractViolations = [],
  fullTableExpected = false,
  calibrationId = null,
  config = null,
  baselineCommit = null,
  environment = null,
}) {
  const absoluteSlackFactor = gateMode === 'fast' ? 2 : 1;
  const calibration = resolveBudgetCalibration({
    calibrationId,
    profile,
    gateMode,
    mode,
    config,
    baselineCommit,
    environment,
  });
  const results = [];
  const failures = [];
  const incomplete = [];
  const candidateKeys = Object.keys(candidateAggregate ?? {}).sort();
  const required = Array.isArray(requiredKeys) ? [...new Set(requiredKeys)] : candidateKeys;
  const missingRequired = required.filter((key) => !candidateAggregate || !candidateAggregate[key]);
  const violations = [...new Set(contractViolations ?? [])];
  if (profile === 'full' && gateMode === 'fast') violations.push('full_profile_fast_gate_mode');
  if (violations.length > 0) {
    const entry = {
      workloadKey: 'hardGateContract',
      budgetKey: 'hardGateContract',
      verdict: 'fail',
      reasons: violations.map((violation) => `contract_violation:${violation}`),
      contractViolations: violations,
    };
    results.push(entry);
    failures.push(entry);
  }
  if (calibration.requested && !calibration.applied) {
    const entry = {
      workloadKey: 'budgetCalibration',
      budgetKey: 'budgetCalibration',
      verdict: 'fail',
      calibrationId: calibration.requestedId,
      reasons: calibration.reasons.map((reason) => `calibration_not_applicable:${reason}`),
    };
    results.push(entry);
    failures.push(entry);
  }

  for (const workloadKey of candidateKeys) {
    const candidate = candidateAggregate[workloadKey];
    if (!candidate) continue;
    if (workloadKey.startsWith('resolve.probe')) {
      if (candidate.status === 'not_implemented') {
        results.push({
          workloadKey,
          budgetKey: null,
          status: candidate.status,
          verdict: 'not_applicable_for_pre_c2',
          reason: 'endpoint /facts/resolve not implemented in this build; full §6.1 table is incomplete until C2.2',
        });
        incomplete.push('resolve_not_implemented_pre_c2');
      } else if (candidate.status === 'pending_c2_2_integration') {
        results.push({
          workloadKey,
          budgetKey: null,
          status: candidate.status,
          verdict: 'incomplete_pending_c2_2_integration',
          reason: 'endpoint responded but real resolve workload is not wired; cannot claim §6.1 resolve rows',
        });
        incomplete.push('resolve_pending_c2_2_integration');
      } else if (candidate.status === 'ok') {
        results.push({
          workloadKey,
          budgetKey: null,
          status: candidate.status,
          verdict: 'informational',
          reason: 'resolve probe ok; real batch/rebuild budget rows are gated separately by required keys',
        });
      } else {
        const failure = {
          workloadKey,
          budgetKey: null,
          status: candidate.status,
          verdict: 'fail',
          reasons: [`resolve_probe_status:${candidate.status ?? 'unknown'}`],
        };
        results.push(failure);
        failures.push(failure);
        incomplete.push('resolve_probe_not_ok');
      }
      continue;
    }
    const originalBudget = budgetForWorkload(workloadKey);
    if (!originalBudget) {
      if (candidate.status !== 'ok') {
        const failure = {
          workloadKey,
          budgetKey: null,
          status: candidate.status,
          verdict: 'fail',
          reasons: [`candidate_workload_status:${candidate.status}`],
        };
        results.push(failure);
        failures.push(failure);
      } else {
        results.push({
          workloadKey,
          budgetKey: null,
          status: candidate.status,
          verdict: 'informational',
          reason: 'no §6.1 budget row for this workload/subcase',
        });
      }
      continue;
    }
    if (candidate.status !== 'ok') {
      const failure = {
        workloadKey,
        budgetKey: originalBudget.key,
        verdict: 'fail',
        reasons: [`candidate_workload_status:${candidate.status}`],
      };
      results.push(failure);
      failures.push(failure);
      continue;
    }
    const calibrationRow = calibration.applied ? calibration.calibratedBudgets[originalBudget.key] : null;
    const budget = calibrationRow
      ? { ...originalBudget, p95Ms: calibrationRow.p95Ms, p99Ms: calibrationRow.p99Ms }
      : originalBudget;
    const checks = [];
    const reasons = [];
    const sampleCount = candidate.sampleCount ?? 0;
    const minSamples = budget.minSamples;
    if (sampleCount < minSamples) {
      reasons.push(`insufficient_samples:${sampleCount}<${minSamples}`);
      checks.push({
        name: 'minSamples',
        pass: false,
        actual: sampleCount,
        expected: minSamples,
        sampleClass: budget.sampleClass ?? 'micro',
      });
    } else {
      checks.push({
        name: 'minSamples',
        pass: true,
        actual: sampleCount,
        expected: minSamples,
        sampleClass: budget.sampleClass ?? 'micro',
      });
    }
    if (profile === 'full' && workloadKey.startsWith('replay.settle.') && candidate.lastMeta?.partialSampling === true) {
      reasons.push('replay_partial_sampling_not_allowed_in_full');
      checks.push({ name: 'replayFullDrain', pass: false, reason: 'partialSampling=true' });
    }
    const effectiveP95Budget = roundNumber(budget.p95Ms * absoluteSlackFactor);
    const effectiveP99Budget = roundNumber(budget.p99Ms * absoluteSlackFactor);
    const originalEffectiveP95Budget = roundNumber(originalBudget.p95Ms * absoluteSlackFactor);
    const originalEffectiveP99Budget = roundNumber(originalBudget.p99Ms * absoluteSlackFactor);
    const p95Pass = typeof candidate.medianP95 === 'number' && candidate.medianP95 <= effectiveP95Budget;
    if (!p95Pass) reasons.push(`absolute_p95_exceeded:${candidate.medianP95}>${effectiveP95Budget}`);
    checks.push({
      name: 'absoluteP95',
      pass: p95Pass,
      actualMs: candidate.medianP95,
      budgetMs: budget.p95Ms,
      originalBudgetMs: originalBudget.p95Ms,
      calibratedBudgetMs: calibrationRow ? calibrationRow.p95Ms : null,
      effectiveBudgetMs: effectiveP95Budget,
      originalEffectiveBudgetMs: originalEffectiveP95Budget,
      slackFactor: absoluteSlackFactor,
      calibrationApplied: Boolean(calibrationRow),
      originalBudgetPass: typeof candidate.medianP95 === 'number' && candidate.medianP95 <= originalEffectiveP95Budget,
    });
    const p99Pass = typeof candidate.medianP99 === 'number' && candidate.medianP99 <= effectiveP99Budget;
    if (!p99Pass) reasons.push(`absolute_p99_exceeded:${candidate.medianP99}>${effectiveP99Budget}`);
    checks.push({
      name: 'absoluteP99',
      pass: p99Pass,
      actualMs: candidate.medianP99,
      budgetMs: budget.p99Ms,
      originalBudgetMs: originalBudget.p99Ms,
      calibratedBudgetMs: calibrationRow ? calibrationRow.p99Ms : null,
      effectiveBudgetMs: effectiveP99Budget,
      originalEffectiveBudgetMs: originalEffectiveP99Budget,
      slackFactor: absoluteSlackFactor,
      calibrationApplied: Boolean(calibrationRow),
      originalBudgetPass: typeof candidate.medianP99 === 'number' && candidate.medianP99 <= originalEffectiveP99Budget,
    });

    let relative = null;
    if (mode !== 'single-build') {
      const baseline = baselineAggregate?.[workloadKey];
      const baselineSampleCount = baseline?.sampleCount ?? 0;
      if (!baseline || baseline.status !== 'ok' || typeof baseline.medianP95 !== 'number' || baseline.medianP95 <= 0) {
        reasons.push(`baseline_unavailable:${baseline?.status ?? 'missing'}`);
        checks.push({ name: 'relativeP95', pass: false, reason: 'baseline_unavailable' });
      } else if (baselineSampleCount < minSamples) {
        reasons.push(`baseline_insufficient_samples:${baselineSampleCount}<${minSamples}`);
        checks.push({ name: 'baselineMinSamples', pass: false, actual: baselineSampleCount, expected: minSamples });
        relative = roundNumber(candidate.medianP95 / baseline.medianP95);
      } else {
        relative = roundNumber(candidate.medianP95 / baseline.medianP95);
        const relativePass = candidate.medianP95 <= baseline.medianP95 * budget.relativeP95;
        if (!relativePass) reasons.push(`relative_p95_exceeded:${relative}x>${budget.relativeP95}x`);
        checks.push({
          name: 'relativeP95',
          pass: relativePass,
          baselineP95Ms: baseline.medianP95,
          candidateP95Ms: candidate.medianP95,
          ratio: relative,
          allowedRatio: budget.relativeP95,
        });
      }
    } else {
      checks.push({ name: 'relativeP95', pass: true, reason: 'not_evaluated_no_baseline' });
    }

    const verdict = reasons.length === 0 ? 'pass' : 'fail';
    const entry = {
      workloadKey,
      budgetKey: budget.key,
      verdict,
      sampleCount,
      minSamples,
      candidateP95Ms: candidate.medianP95,
      candidateP99Ms: candidate.medianP99,
      candidateP50Ms: candidate.medianP50,
      baselineP95Ms: baselineAggregate?.[workloadKey]?.medianP95 ?? null,
      baselineP99Ms: baselineAggregate?.[workloadKey]?.medianP99 ?? null,
      relativeP95: relative,
      allowedRelativeP95: budget.relativeP95,
      originalBudgetP95Ms: originalBudget.p95Ms,
      originalBudgetP99Ms: originalBudget.p99Ms,
      calibratedBudgetP95Ms: calibrationRow ? calibrationRow.p95Ms : null,
      calibratedBudgetP99Ms: calibrationRow ? calibrationRow.p99Ms : null,
      budgetP95Ms: budget.p95Ms,
      budgetP99Ms: budget.p99Ms,
      originalEffectiveBudgetP95Ms: originalEffectiveP95Budget,
      originalEffectiveBudgetP99Ms: originalEffectiveP99Budget,
      effectiveBudgetP95Ms: effectiveP95Budget,
      effectiveBudgetP99Ms: effectiveP99Budget,
      absoluteSlackFactor,
      calibrationApplied: Boolean(calibrationRow),
      calibrationId: calibrationRow ? calibration.approvalId : null,
      originalAbsoluteP95Pass: typeof candidate.medianP95 === 'number' && candidate.medianP95 <= originalEffectiveP95Budget,
      originalAbsoluteP99Pass: typeof candidate.medianP99 === 'number' && candidate.medianP99 <= originalEffectiveP99Budget,
      checks,
      reasons,
    };
    results.push(entry);
    if (verdict === 'fail') failures.push(entry);
  }

  // normalize 100k/10k 时间比 ≤ 15×（仅两者都存在且 ok 时检查）。
  const norm10 = candidateAggregate?.['normalize.10000'];
  const norm100 = candidateAggregate?.['normalize.100000'];
  if (norm10?.status === 'ok' && norm100?.status === 'ok'
    && typeof norm10.medianP95 === 'number' && norm10.medianP95 > 0
    && typeof norm100.medianP95 === 'number') {
    const ratio = roundNumber(norm100.medianP95 / norm10.medianP95);
    const pass = ratio <= NORMALIZE_100K_TO_10K_MAX_RATIO;
    const entry = {
      workloadKey: 'normalize.100000/10000',
      budgetKey: 'normalize.linearity',
      verdict: pass ? 'pass' : 'fail',
      ratio,
      allowedRatio: NORMALIZE_100K_TO_10K_MAX_RATIO,
      reasons: pass ? [] : [`superlinear_normalize:${ratio}x>${NORMALIZE_100K_TO_10K_MAX_RATIO}x`],
    };
    results.push(entry);
    if (!pass) failures.push(entry);
  }

  // 100k dataset RSS 增量 ≤ 300 MiB（存在 100k workload 时检查）。
  const dataset100kKeys = candidateKeys.filter((key) => /(?:^|\.)100000$/.test(key));
  let rssPeakDeltaBytes = 0;
  for (const key of dataset100kKeys) {
    const delta = candidateAggregate?.[key]?.rssPeakDeltaBytes;
    if (typeof delta === 'number' && delta > rssPeakDeltaBytes) rssPeakDeltaBytes = delta;
  }
  if (dataset100kKeys.length > 0) {
    const pass = rssPeakDeltaBytes <= RSS_100K_BUDGET_BYTES;
    const entry = {
      workloadKey: 'rss.100k',
      budgetKey: 'rss.100k',
      verdict: pass ? 'pass' : 'fail',
      rssPeakDeltaBytes,
      budgetBytes: RSS_100K_BUDGET_BYTES,
      reasons: pass ? [] : [`rss_100k_exceeded:${rssPeakDeltaBytes}>${RSS_100K_BUDGET_BYTES}`],
    };
    results.push(entry);
    if (!pass) failures.push(entry);
  }

  if (missingRequired.length > 0) {
    for (const key of missingRequired) {
      const entry = {
        workloadKey: key,
        budgetKey: budgetRuleKey(key),
        verdict: 'fail',
        reasons: [`missing_required_workload:${key}`],
      };
      results.push(entry);
      failures.push(entry);
    }
  }

  // baseline 侧无预算 required key（如 ingest batch/unique diagnostic）与 candidate 同等严格：
  // 缺失或 status != ok 必须 gate fail。
  if (mode !== 'single-build' && baselineAggregate) {
    const nonBudgetKeys = new Set([
      ...required.filter((key) => !budgetForWorkload(key) && !key.startsWith('resolve.probe')),
      ...Object.keys(baselineAggregate).filter((key) => !budgetForWorkload(key) && !key.startsWith('resolve.probe')),
    ]);
    for (const key of [...nonBudgetKeys].sort()) {
      const base = baselineAggregate[key];
      if (!base || base.status !== 'ok') {
        const entry = {
          workloadKey: `baseline:${key}`,
          budgetKey: null,
          verdict: 'fail',
          reasons: [base ? `baseline_workload_status:${base.status}` : `baseline_required_workload_missing:${key}`],
        };
        results.push(entry);
        failures.push(entry);
      }
    }
  }

  const fullTableKeys = profile === 'full'
    ? [
      ...requiredAggregateKeys({ profile: 'full', workloads: ['normalize', 'enqueue', 'replay', 'ingest', 'resolve'] }),
      'resolve.batch64.10000',
      'resolve.batch64.100000',
      'resolve.rebuild.100000',
    ]
    : [];
  const fullTableMissingKeys = profile === 'full'
    ? [...new Set(fullTableKeys)].filter((key) => !candidateAggregate || candidateAggregate[key]?.status !== 'ok')
    : fullTableKeys;
  if (fullTableExpected && profile === 'full' && fullTableMissingKeys.length > 0) {
    if (!incomplete.includes('full_table_incomplete')) incomplete.push('full_table_incomplete');
    results.push({
      workloadKey: 'fullTable',
      budgetKey: 'fullTable',
      verdict: 'incomplete',
      missingKeys: fullTableMissingKeys,
      reasons: [`full_table_incomplete:${fullTableMissingKeys.join(',')}`],
    });
  }
  const diagnosticOnly = mode === 'single-build' || violations.length > 0;
  const scopeComplete = failures.length === 0 && incomplete.length === 0 && !diagnosticOnly;
  const baseVerdict = failures.length > 0 ? 'fail'
    : incomplete.length > 0 ? 'incomplete'
      : diagnosticOnly ? 'diagnostic' : 'pass';
  const fullTableComplete = profile === 'full'
    && scopeComplete
    && incomplete.length === 0
    && fullTableMissingKeys.length === 0;
  const originalBudgetRows = results.filter((entry) => entry.budgetKey && Object.prototype.hasOwnProperty.call(BUDGETS, entry.budgetKey));
  const originalAbsoluteBudgetsPassed = originalBudgetRows.length > 0
    ? originalBudgetRows.every((entry) => (
      entry.originalAbsoluteP95Pass === true
      && entry.originalAbsoluteP99Pass === true
      && entry.sampleCount >= entry.minSamples
    ))
    : null;
  // calibration 请求时，用“原始无校准门禁”重算完整原预算结果（含 relative/required/status 等），
  // 避免只看绝对项造成 originalBudgetsPassed 失真 / statement 矛盾。
  let originalGateSummary = null;
  if (calibration.requested) {
    const originalGate = evaluateGate({
      candidateAggregate,
      baselineAggregate,
      gateMode,
      mode,
      requiredKeys,
      profile,
      contractViolations,
      fullTableExpected,
      calibrationId: null,
      config,
      baselineCommit,
      environment,
    });
    originalGateSummary = {
      verdict: originalGate.verdict,
      complete: originalGate.complete,
      scopeComplete: originalGate.scopeComplete,
      fullTableComplete: originalGate.fullTableComplete,
      diagnosticOnly: originalGate.diagnosticOnly,
      failures: originalGate.failures.map((entry) => ({
        workloadKey: entry.workloadKey,
        budgetKey: entry.budgetKey,
        verdict: entry.verdict,
        reasons: entry.reasons ?? [],
      })),
      incompleteReasons: originalGate.incompleteReasons,
    };
  }
  const originalBudgetGatePassed = calibration.requested
    ? originalGateSummary?.verdict === 'pass'
    : baseVerdict === 'pass';
  const originalBudgetsPassed = originalBudgetGatePassed;
  const budgetCalibration = {
    requested: calibration.requested,
    requestedId: calibration.requestedId,
    applied: calibration.applied,
    approvalId: calibration.approvalId,
    approvedBy: calibration.approvedBy,
    approvedAt: calibration.approvedAt,
    title: calibration.title,
    statement: calibration.statement,
    scope: calibration.scope,
    reasons: calibration.reasons,
    originalBudgets: calibration.originalBudgets,
    calibratedBudgets: calibration.calibratedBudgets,
    effectiveCalibratedBudgets: calibration.applied
      ? Object.fromEntries(Object.entries(calibration.calibratedBudgets).map(([key, value]) => [key, {
        p95Ms: roundNumber(value.p95Ms * absoluteSlackFactor),
        p99Ms: roundNumber(value.p99Ms * absoluteSlackFactor),
        slackFactor: absoluteSlackFactor,
      }]))
      : null,
    derivations: calibration.derivations,
    limitations: calibration.limitations,
    baselineCommit: baselineCommit ?? null,
    environment: environment ? { platform: environment.platform ?? null, arch: environment.arch ?? null } : null,
    evidence: calibration.requested ? FIRST_ROUND_CALIBRATION.evidence : null,
    originalGate: originalGateSummary,
  };
  const calibratedScopedNoRegressionPass = calibration.applied && baseVerdict === 'pass';
  let claimStatement;
  if (calibration.applied) {
    const calibratedClaim = calibratedScopedNoRegressionPass
      ? 'calibrated scoped no-regression gate PASS'
      : 'calibrated scoped no-regression gate did not pass';
    const originalClaim = originalBudgetGatePassed
      ? 'original §6.1 budget gate PASS for declared scope'
      : 'original §6.1 budget gate NOT passed';
    claimStatement = `${calibratedClaim}; ${originalClaim}; fullTableComplete=${fullTableComplete}; not a long-term SLO${calibratedScopedNoRegressionPass && !originalBudgetGatePassed ? ' / not full-table acceptance' : ''}`;
  } else if (calibration.requested) {
    claimStatement = `calibration requested but not applicable; original §6.1 budget gate ${originalBudgetGatePassed ? 'PASS for declared scope' : 'NOT passed'}; calibration cannot PASS; fullTableComplete=${fullTableComplete}`;
  } else {
    claimStatement = baseVerdict === 'pass'
      ? 'original §6.1 budget gate PASS for declared scope; fullTableComplete and calibration claims remain separate'
      : 'gate did not pass';
  }
  return {
    verdict: baseVerdict,
    complete: scopeComplete,
    scopeComplete,
    fullTableComplete,
    fullTableMissingKeys,
    fullTableExpected: Boolean(fullTableExpected),
    diagnosticOnly,
    profile,
    hardGateContract: { valid: violations.length === 0, violations },
    scope: {
      scopeKind: calibration.applied
        ? 'calibrated_scoped_no_regression_fast_subset'
        : (profile !== 'full'
          ? 'fast_tier_subset'
          : (fullTableMissingKeys.length === 0 ? 'full_table' : 'scoped_subset')),
      calibratedScopedNoRegression: calibration.applied,
      calibrationId: calibration.applied ? calibration.approvalId : null,
      workloads: candidateKeys,
      requiredKeys: required,
      missingRequiredKeys: missingRequired,
      contractViolations: violations,
      budgetRowsEvaluated: [...new Set(results.filter((entry) => entry.budgetKey).map((entry) => entry.budgetKey))],
      incompleteReasons: [...new Set(incomplete)],
      ...(incomplete.includes('resolve_not_implemented_pre_c2') || incomplete.includes('resolve_pending_c2_2_integration')
        ? { status: 'not_applicable_for_pre_c2', missingBudgetRows: ['resolve.batch64.10000', 'resolve.batch64.100000', 'resolve.rebuild.100000'] }
        : {}),
    },
    gateMode,
    absoluteSlackFactor,
    budgetsSource: BUDGETS_SOURCE,
    budgets: BUDGETS,
    budgetCalibration,
    originalAbsoluteBudgetsPassed,
    originalBudgetGatePassed,
    originalBudgetsPassed,
    originalGate: originalGateSummary,
    claims: {
      calibratedScopedNoRegressionPass,
      originalAbsoluteBudgetsPassed,
      originalBudgetGatePassed,
      originalBudgetsPassed,
      fullTableComplete,
      statement: claimStatement,
    },
    results,
    failures,
    incompleteReasons: [...new Set(incomplete)],
  };
}

/**
 * artifact notes 全部从 effective config / invocation 派生，避免硬编码与实际采样不一致。
 */
export function buildArtifactNotes({ config, singleBuild, gate, invocation = [], candidateAggregate = null }) {
  const notes = [
    `Invocation: ${invocation.length > 0 ? invocation.join(' ') : '(none)'}`,
    `Workload scope: ${config.workloads.join(',')}; profile=${config.profile}; mode=${singleBuild ? 'single-build' : 'interleaved'}; rounds=${config.rounds}`,
    `normalize: sizes=${config.normalize.sizes.join(',')} dirsPerRun=${config.normalize.dirsPerRun} chainLength=${config.normalize.chainLength}`,
    `enqueue: existingItems=${config.enqueue.existingItems} samples=${config.enqueue.samples} includeSidecarIdle=${config.enqueue.includeSidecarIdle}`,
    `replay: queueItems=${config.replay.items} settleLimit=${config.replay.settleLimit}${config.replay.settleLimit > 0 ? ' (partial sampling; drainComplete=false)' : ' (full drain)'}`,
    `ingest: batchFacts=${config.ingest.batch.facts} batchSize=${config.ingest.batch.batchSize} singleCorpora=${JSON.stringify(config.ingest.singleCorpora)} uniqueDiagnosticBatches=${config.ingest.uniqueDiagnostic?.enabled ? config.ingest.uniqueDiagnostic.batches : 0}`,
  ];
  if (config.workloads.includes('ingest')) {
    const ingestKeys = Object.keys(candidateAggregate ?? {}).filter((key) => key.startsWith('ingest.')).sort();
    notes.push(ingestKeys.length > 0
      ? `ingest actual keys: ${ingestKeys.map((key) => `${key}:${candidateAggregate[key]?.status ?? 'missing'}`).join(', ')}`
      : 'ingest actual keys: none recorded');
  } else {
    notes.push('ingest not in workload scope; no shared/unique ingest claim.');
  }
  if (config.workloads.includes('resolve')) {
    const status = candidateAggregate?.['resolve.probe']?.status ?? 'not_recorded';
    notes.push(`resolve.probe actual status=${status}; non-ok resolve status marks gate incomplete/fail, never full §6.1 pass.`);
  } else {
    notes.push('resolve not in workload scope.');
  }
  notes.push(
    'Interleaved method: per round alternate baseline→candidate (even rounds) and candidate→baseline (odd rounds); one worker process at a time.',
    'Per-round p95/p99 computed from each round samples; comparison uses median of per-round p95/p99; pooled distributions also reported.',
    'Warmup rounds are discarded and not included in aggregate.',
    'Hard-gate contract: fast rounds>=2; full rounds>=7; chainLength=5; pauseMs/seed/profile warmup locked; strict fixture/workload rules; deviations are diagnosticOnly/complete=false and cannot PASS.',
    'Artifact naming policy: "-strict" filename is reserved for full strict non-single-build gates; fast(-2x)/single-build diagnostics must use explicit diagnostic names.',
  );
  if (config.profile === 'fast') {
    notes.push('Fast-tier scope revision (Chief approved): default fast hard-gate scope = enqueue 10k items, no_sidecar+sidecar_idle, >=200 samples, interleaved rounds>=2; normalize/rebuild/replay/ingest/resolve are covered by nightly full strict unless explicitly selected with strict sample/10k rules.');
  }
  if (gate?.scope) {
    notes.push(`Gate scope: workloads=${gate.scope.workloads.join(',')} verdict=${gate.verdict} complete=${gate.complete} scopeComplete=${gate.scopeComplete} fullTableComplete=${gate.fullTableComplete} diagnosticOnly=${gate.diagnosticOnly}`);
  }
  if (gate?.budgetCalibration?.requested) {
    const calibration = gate.budgetCalibration;
    notes.push(`Budget calibration: id=${calibration.requestedId} applied=${calibration.applied} approvedBy=${calibration.approvedBy} approvedAt=${calibration.approvedAt}; ${calibration.statement}`);
    if (calibration.applied) {
      notes.push(`Calibration record: originalBudgets=${JSON.stringify(calibration.originalBudgets)} calibratedBudgets=${JSON.stringify(calibration.calibratedBudgets)} effectiveCalibratedBudgets=${JSON.stringify(calibration.effectiveCalibratedBudgets)} originalBudgetsPassed=${gate.originalBudgetsPassed} originalBudgetGatePassed=${gate.originalBudgetGatePassed} originalAbsoluteBudgetsPassed=${gate.originalAbsoluteBudgetsPassed}; calibrated scoped no-regression gate only, fullTableComplete=${gate.fullTableComplete}.`);
    } else {
      notes.push(`Calibration not applied: reasons=${calibration.reasons.join(',')}; original §6.1 budgets remain active and calibration cannot PASS.`);
    }
  } else {
    notes.push('Budget calibration: none requested; original §6.1 budgets active.');
  }
  if (singleBuild) notes.push('single-build mode: relative baseline gate is not evaluated; treat as diagnostic only.');
  return notes;
}

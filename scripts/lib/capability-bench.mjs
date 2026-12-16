// C2 capability 性能基准共享库（纯函数 + 预算/档位/夹具/门禁）。
//
// 契约来源：capability-l2-design-addendum-phase0.5 §6.1。
// 本模块不启动进程、不访问网络；orchestrator 与 worker 共用这里的预算/夹具/统计。
// 结果 JSON 只写私有临时目录或 CI artifact，不提交 docs/quality。

export const BENCH_SCHEMA = 'mebular.capability-bench/1';
export const BUDGETS_SOURCE = 'capability-l2-design-addendum-phase0.5-2026-12-15 §6.1';

/** §6.1 初始可接受预算（原样录入；收紧/放宽必须 Chief 批准并记录）。 */
export const BUDGETS = Object.freeze({
  'ingest.single': Object.freeze({ p95Ms: 1000, p99Ms: 2000, relativeP95: 1.15, minSamples: 200 }),
  enqueue: Object.freeze({ p95Ms: 25, p99Ms: 60, relativeP95: 1.15, minSamples: 200 }),
  'replay.settle': Object.freeze({ p95Ms: 80, p99Ms: 200, relativeP95: 1.15, minSamples: 200 }),
  'normalize.10000': Object.freeze({ p95Ms: 1500, p99Ms: 3000, relativeP95: 1.15, minSamples: 1 }),
  'normalize.100000': Object.freeze({ p95Ms: 15000, p99Ms: 30000, relativeP95: 1.15, minSamples: 1 }),
  'resolve.batch64.10000': Object.freeze({ p95Ms: 60, p99Ms: 150, relativeP95: 1.15, minSamples: 200 }),
  'resolve.batch64.100000': Object.freeze({ p95Ms: 150, p99Ms: 350, relativeP95: 1.15, minSamples: 200 }),
  'resolve.rebuild.100000': Object.freeze({ p95Ms: 3000, p99Ms: 6000, relativeP95: 1.15, minSamples: 1 }),
});

export const RSS_100K_BUDGET_BYTES = 300 * 1024 * 1024;
export const NORMALIZE_100K_TO_10K_MAX_RATIO = 15;
export const MIN_MICRO_SAMPLES = 200;
/** PR fast 小档的样本下限（仅 gateMode=fast；nightly strict 仍强制 §6.1 的 200）。 */
export const FAST_MIN_SAMPLES = 20;
export const REPLAY_10K_QUEUE = 10000;
export const NORMALIZE_SIZES = Object.freeze([10000, 100000]);
export const NORMALIZE_CHAIN_LENGTH = 100;

/**
 * 档位（fast = PR 10k 小档；full = nightly 10k/100k 严格表；smoke = 本地自检/smoke）。
 * 任何字段可由 CLI --override 覆盖；结果 JSON 记录最终 effectiveConfig。
 */
export const BENCH_PROFILES = Object.freeze({
  smoke: Object.freeze({
    rounds: 1,
    pauseMs: 0,
    workerTimeoutMs: 180_000,
    storageAdapter: 'sqlite',
    normalize: Object.freeze({ sizes: Object.freeze([50]), dirsPerRun: 1, chainLength: 5 }),
    enqueue: Object.freeze({ existingItems: 50, samples: 10, warmupSamples: 3, includeSidecarIdle: true }),
    replay: Object.freeze({ items: 8, settleLimit: 0, warmupItems: 2 }),
    ingest: Object.freeze({
      batch: Object.freeze({ facts: 10, batchSize: 5, sampleLimit: 0 }),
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
    normalize: Object.freeze({ sizes: Object.freeze([10000]), dirsPerRun: 1, chainLength: NORMALIZE_CHAIN_LENGTH }),
    enqueue: Object.freeze({ existingItems: 10000, samples: 20, warmupSamples: 5, includeSidecarIdle: true }),
    replay: Object.freeze({ items: REPLAY_10K_QUEUE, settleLimit: 200, warmupItems: 2 }),
    ingest: Object.freeze({
      // PR fast 小档：真实 1000 facts（20 个 batch50）/ 1000 corpus 单条 20 样本；full 仍跑 10k/100k。
      batch: Object.freeze({ facts: 1000, batchSize: 50, sampleLimit: 0 }),
      singleCorpora: Object.freeze([Object.freeze({ facts: 1000, samples: 20 })]),
      warmupSamples: 2,
    }),
    resolve: Object.freeze({ probe: true }),
    orchestratorWarmup: true,
  }),
  full: Object.freeze({
    rounds: 7,
    pauseMs: 1000,
    workerTimeoutMs: 14_400_000,
    storageAdapter: 'sqlite',
    normalize: Object.freeze({ sizes: Object.freeze([10000, 100000]), dirsPerRun: 1, chainLength: NORMALIZE_CHAIN_LENGTH }),
    enqueue: Object.freeze({ existingItems: 10000, samples: 1000, warmupSamples: 20, includeSidecarIdle: true }),
    replay: Object.freeze({ items: REPLAY_10K_QUEUE, settleLimit: 0, warmupItems: 5 }),
    ingest: Object.freeze({
      batch: Object.freeze({ facts: 10000, batchSize: 50, sampleLimit: 0 }),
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

export const ALL_WORKLOADS = Object.freeze(['normalize', 'enqueue', 'replay', 'ingest', 'resolve']);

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
export function resolveBenchConfig({ profileName = 'full', workloads, overrides = {} } = {}) {
  const profile = BENCH_PROFILES[profileName];
  if (!profile) throw new Error(`unknown profile: ${profileName}`);
  const config = {
    profile: profileName,
    ...cloneProfile(profile),
  };
  config.workloads = parseWorkloadList(workloads ?? overrides.workloads);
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
  if (/^ingest\.single\.\d+$/.test(workloadKey)) return 'ingest.single';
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
 * fast/full 使用 chainLength=100 以减少 10k/100k 成员下几百个 lineage 锁的固定开销；
 * 这仍保留混合 replacement/rotation 链且所有成员都需要归一化。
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
      actor: { type: 'agent', agentId: 'bench' },
      items: [{
        clientItemId: id,
        domain: 'agent:bench',
        kind: 'fact',
        content: { subject: `bench-subject-${index}`, predicate: 'value', object: `bench-object-${index}` },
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
  fastMinSamples = FAST_MIN_SAMPLES,
}) {
  const absoluteSlackFactor = gateMode === 'fast' ? 2 : 1;
  const results = [];
  const failures = [];

  const candidateKeys = Object.keys(candidateAggregate ?? {}).sort();
  for (const workloadKey of candidateKeys) {
    const candidate = candidateAggregate[workloadKey];
    if (!candidate) continue;
    if (workloadKey.startsWith('resolve.probe')) {
      results.push({
        workloadKey,
        budgetKey: null,
        status: candidate.status === 'not_implemented' ? 'not_applicable' : 'not_applicable',
        verdict: 'not_applicable',
        reason: candidate.status === 'not_implemented'
          ? 'endpoint /facts/resolve not implemented in this build; C2.2 will wire real workload'
          : 'resolve probe is informational only',
      });
      continue;
    }
    const budget = budgetForWorkload(workloadKey);
    if (!budget) {
      results.push({
        workloadKey,
        budgetKey: null,
        status: candidate.status,
        verdict: 'informational',
        reason: 'no §6.1 budget row for this workload/subcase',
      });
      continue;
    }
    if (candidate.status !== 'ok') {
      const failure = {
        workloadKey,
        budgetKey: budget.key,
        verdict: 'fail',
        reasons: [`candidate_workload_status:${candidate.status}`],
      };
      results.push(failure);
      failures.push(failure);
      continue;
    }
    const checks = [];
    const reasons = [];
    const sampleCount = candidate.sampleCount ?? 0;
    const budgetMinSamples = budget.minSamples;
    const minSamples = gateMode === 'fast'
      ? Math.min(budgetMinSamples, Math.max(1, Math.floor(fastMinSamples)))
      : budgetMinSamples;
    if (sampleCount < minSamples) {
      reasons.push(`insufficient_samples:${sampleCount}<${minSamples}`);
      checks.push({ name: 'minSamples', pass: false, actual: sampleCount, expected: minSamples, budgetMinSamples });
    } else {
      checks.push({ name: 'minSamples', pass: true, actual: sampleCount, expected: minSamples, budgetMinSamples });
    }
    const effectiveP95Budget = roundNumber(budget.p95Ms * absoluteSlackFactor);
    const effectiveP99Budget = roundNumber(budget.p99Ms * absoluteSlackFactor);
    const p95Pass = typeof candidate.medianP95 === 'number' && candidate.medianP95 <= effectiveP95Budget;
    if (!p95Pass) reasons.push(`absolute_p95_exceeded:${candidate.medianP95}>${effectiveP95Budget}`);
    checks.push({
      name: 'absoluteP95',
      pass: p95Pass,
      actualMs: candidate.medianP95,
      budgetMs: budget.p95Ms,
      effectiveBudgetMs: effectiveP95Budget,
      slackFactor: absoluteSlackFactor,
    });
    const p99Pass = typeof candidate.medianP99 === 'number' && candidate.medianP99 <= effectiveP99Budget;
    if (!p99Pass) reasons.push(`absolute_p99_exceeded:${candidate.medianP99}>${effectiveP99Budget}`);
    checks.push({
      name: 'absoluteP99',
      pass: p99Pass,
      actualMs: candidate.medianP99,
      budgetMs: budget.p99Ms,
      effectiveBudgetMs: effectiveP99Budget,
      slackFactor: absoluteSlackFactor,
    });

    let relative = null;
    if (mode !== 'single-build') {
      const baseline = baselineAggregate?.[workloadKey];
      if (!baseline || baseline.status !== 'ok' || typeof baseline.medianP95 !== 'number' || baseline.medianP95 <= 0) {
        reasons.push(`baseline_unavailable:${baseline?.status ?? 'missing'}`);
        checks.push({ name: 'relativeP95', pass: false, reason: 'baseline_unavailable' });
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
      budgetMinSamples,
      candidateP95Ms: candidate.medianP95,
      candidateP99Ms: candidate.medianP99,
      candidateP50Ms: candidate.medianP50,
      baselineP95Ms: baselineAggregate?.[workloadKey]?.medianP95 ?? null,
      baselineP99Ms: baselineAggregate?.[workloadKey]?.medianP99 ?? null,
      relativeP95: relative,
      allowedRelativeP95: budget.relativeP95,
      budgetP95Ms: budget.p95Ms,
      budgetP99Ms: budget.p99Ms,
      effectiveBudgetP95Ms: effectiveP95Budget,
      effectiveBudgetP99Ms: effectiveP99Budget,
      absoluteSlackFactor,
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

  return {
    verdict: failures.length === 0 ? 'pass' : 'fail',
    gateMode,
    absoluteSlackFactor,
    ...(gateMode === 'fast' ? { fastMinSamples: Math.max(1, Math.floor(fastMinSamples)) } : {}),
    budgetsSource: BUDGETS_SOURCE,
    budgets: BUDGETS,
    results,
    failures,
  };
}

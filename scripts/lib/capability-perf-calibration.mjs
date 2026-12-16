// C2 prep 首轮机制校准（Chief 明确批准；一次性、机制限定、仅当前 baseline ebd72b0a）。
//
// 重要边界：
// - §6.1 原始预算仍在 capability-perf.mjs 的 BUDGETS 中原样保留，不修改、不替换；
// - 本校准只允许显式 --calibration c2-prep-first-round-2026-12-16，且 profile/gateMode/mode/
//   config/baseline commit/platform 全部匹配时生效，仅用于 calibrated scoped no-regression gate；
// - 不宣称原始 25/60ms、1500/3000ms 预算或 full §6.1 表通过，不认可 ~2s/op 的长期 SLO；
//   O(N) 性能债由独立 P1 优化 PR 解决并以原 §6.1 预算验收；
// - Linux shared runner 的校准值不与 macOS/其他平台混用；normalize n=8 仅支持 fast 首轮，
//   strict/full 仍需要 quiet interleaved 证据，不能据此开启 nightly strict 全表门禁。

export const FIRST_ROUND_CALIBRATION_ID = 'c2-prep-first-round-2026-12-16';

export const FIRST_ROUND_CALIBRATION = Object.freeze({
  id: FIRST_ROUND_CALIBRATION_ID,
  status: 'approved',
  approvedBy: 'Chief',
  approvedAt: '2026-12-16',
  title: 'C2 prep first-round mechanism calibration (calibrated scoped no-regression gate only)',
  statement: 'Chief-approved one-time, mechanism-limited, current-baseline-only (ebd72b0a) first-round calibration for the C2 prep scoped fast no-regression gate. It does not claim the original §6.1 budgets (enqueue 25/60ms, normalize.10000 1500/3000ms) or the full §6.1 table passed, and it does not accept ~2s/op enqueue as a long-term SLO. O(N) enqueue/normalize performance debt is tracked in an independent P1 optimization PR using the original §6.1 budgets as the target.',
  scope: Object.freeze({
    purpose: 'C2 prep behavior-preserving extraction scoped fast no-regression gate against current baseline ebd72b0a (Linux/x64; first measured with Prep HEAD 580683fe but not candidate-pinned)',
    profile: 'fast',
    gateMode: 'fast',
    mode: 'interleaved',
    baselineCommit: 'ebd72b0a0b5b0e2de14913c828d42878eaf9330e',
    platform: 'linux',
    arch: 'x64',
    runnerClass: 'github-actions ubuntu-latest shared non-quiet (Linux/x64 only; not transferable to macOS or other runners)',
    config: Object.freeze({
      workloads: Object.freeze(['enqueue', 'normalize']),
      rounds: 2,
      pauseMs: 250,
      seed: 20261215,
      orchestratorWarmup: true,
      storageAdapter: 'sqlite',
      normalize: Object.freeze({ sizes: Object.freeze([10000]), dirsPerRun: 4, chainLength: 5 }),
      enqueue: Object.freeze({
        existingItems: 10000,
        samples: 200,
        warmupSamples: 20,
        includeSidecarIdle: true,
      }),
    }),
  }),
  budgets: Object.freeze({
    enqueue: Object.freeze({
      original: Object.freeze({ p95Ms: 25, p99Ms: 60 }),
      calibrated: Object.freeze({ p95Ms: 2800, p99Ms: 3000 }),
      derivation: 'p95=ceil_100ms(1.25 x worst baseline aggregate p95 across no_sidecar/sidecar_idle=1.25x2238.425=2798.03->2800ms); p99=ceil_100ms(1.25 x worst baseline aggregate p99=1.25x2353.9454=2942.43->3000ms). Existing fast slack x2 is explicit -> effective p95/p99 5600/6000ms (2.5x/2.55x worst baseline p95/p99). Relative p95<=1.15x remains the primary gate.',
    }),
    'normalize.10000': Object.freeze({
      original: Object.freeze({ p95Ms: 1500, p99Ms: 3000 }),
      calibrated: Object.freeze({ p95Ms: 20000, p99Ms: 22000 }),
      derivation: 'p95=ceil_1000ms(1.25 x baseline aggregate p95=1.25x15536.9769=19421.22->20000ms); p99=ceil_1000ms(1.25 x max(baseline p99=15536.9769, max observed baseline dir sample=17378.0665)=1.25x17378.0665=21722.58->22000ms). Existing fast slack x2 is explicit -> effective p95/p99 40000/44000ms (2.57x/2.83x baseline p95). n=8 supports fast first-round only; strict/full not approved from this evidence.',
    }),
  }),
  evidence: Object.freeze({
    originalGateRun: Object.freeze({
      source: 'GitHub Actions Capability Benchmark run 49747976519 job 153252262413 (temporary gate PR #402; temp branch deleted, PR closed/never merged)',
      runId: 49747976519,
      jobId: 153252262413,
      jobName: 'PR fast 10k gate (shared non-quiet ubuntu-latest)',
      pr: 402,
      prHeadSha: '8e2dd8c0b1c4bdd6a789453f69d8d808052ff316',
      candidateBuildCommit: 'f03ef995',
      baselineCommit: 'ebd72b0a0b5b0e2de14913c828d42878eaf9330e',
      historicalNamingNote: 'Historical run fact: at run 49747976519 the workflow name was "Capability Benchmark" and output path used "capability-bench-gate.json". The active workflow/file was later renamed to capability-perf under the Mebular naming convention (bench reserved for MemoryArena); original evidence fields above/invocation are preserved verbatim, not rewritten.',
      invocation: Object.freeze([
        '--profile', 'fast', '--candidate', 'HEAD', '--baseline', 'ebd72b0a',
        '--workloads', 'normalize,enqueue', '--rounds', '2', '--pause-ms', '250',
        '--normalize-sizes', '10000', '--normalize-dirs', '4',
        '--enqueue-items', '10000', '--enqueue-samples', '200', '--enqueue-warmup', '20',
        '--gate', '--gate-mode', 'fast', '--worker-timeout-ms', '5400000',
        '--output', '<runner.temp>/capability-bench-gate.json',
      ]),
      rounds: 2,
      environment: Object.freeze({
        runner: 'ubuntu-latest',
        platform: 'linux',
        arch: 'x64',
        cpuModel: 'AMD EPYC 9V74 80-Core Processor',
        nodeVersion: 'v24.22.3',
        fsyncLatencyMsMedian: 0.382,
        loadavgAtStart: '1.32/0.50/0.19',
      }),
      verdict: 'fail',
      scopeComplete: false,
      fullTableComplete: false,
      diagnosticOnly: false,
      incompleteReasons: Object.freeze([]),
      results: Object.freeze([
        Object.freeze({
          workloadKey: 'enqueue.no_sidecar.10000',
          candidate: Object.freeze({ p50Ms: 1887.5237499999998, p95Ms: 1992.2401, p99Ms: 2057.21875, sampleCount: 400 }),
          baseline: Object.freeze({ p50Ms: 1886.4568, p95Ms: 1998.66325, p99Ms: 2060.3255, sampleCount: 400 }),
          relativeP95: 0.9968,
          originalBudget: Object.freeze({ p95Ms: 25, p99Ms: 60 }),
          effectiveOriginalFastBudget: Object.freeze({ p95Ms: 50, p99Ms: 120 }),
          verdict: 'fail',
          reasons: Object.freeze([
            'absolute_p95_exceeded:1992.2401>50',
            'absolute_p99_exceeded:2057.21875>120',
          ]),
        }),
        Object.freeze({
          workloadKey: 'enqueue.sidecar_idle.10000',
          candidate: Object.freeze({ p50Ms: 1985.61215, p95Ms: 2195.01095, p99Ms: 2321.7452000000003, sampleCount: 400 }),
          baseline: Object.freeze({ p50Ms: 1985.51945, p95Ms: 2238.425, p99Ms: 2353.9453999999996, sampleCount: 400 }),
          relativeP95: 0.9806,
          originalBudget: Object.freeze({ p95Ms: 25, p99Ms: 60 }),
          effectiveOriginalFastBudget: Object.freeze({ p95Ms: 50, p99Ms: 120 }),
          verdict: 'fail',
          reasons: Object.freeze([
            'absolute_p95_exceeded:2195.01095>50',
            'absolute_p99_exceeded:2321.7452000000003>120',
          ]),
        }),
        Object.freeze({
          workloadKey: 'normalize.10000',
          candidate: Object.freeze({ p50Ms: 12242.92745, p95Ms: 15055.140449999999, p99Ms: 15055.140449999999, sampleCount: 8 }),
          baseline: Object.freeze({ p50Ms: 12855.68945, p95Ms: 15536.976900000001, p99Ms: 15536.976900000001, sampleCount: 8 }),
          relativeP95: 0.969,
          maxObservedBaselineSampleMs: 17378.0665,
          originalBudget: Object.freeze({ p95Ms: 1500, p99Ms: 3000 }),
          effectiveOriginalFastBudget: Object.freeze({ p95Ms: 3000, p99Ms: 6000 }),
          verdict: 'fail',
          reasons: Object.freeze([
            'absolute_p95_exceeded:15055.140449999999>3000',
            'absolute_p99_exceeded:15055.140449999999>6000',
          ]),
        }),
      ]),
      artifactPreservation: 'Temporary gate job intentionally did not upload an artifact (no-artifact-upload temp rollout); raw GitHub job log was captured and preserved in private evidence, and all numbers above are copied verbatim from that run. Original budgets and artifact numbers are not modified.',
      mechanismAnalysis: 'Functional validations all passed (normalize normalized=10000 blocked=0 errors=0; enqueue n=400 per variant; no incompleteReasons). Relative p95 passed for all rows (0.9968/0.9806/0.969 <= 1.15). ~2s/op enqueue at existingItems=10000 is pre-existing ebd72b0a/baseline behavior: BoundedOutbox.enqueue reads/parses all root/dead/replaced/pending JSON items for cross-state lineage checks, then statsUnlocked() re-reads root items; warmup at existingItems=50 is ~16ms/op; lock wait ~10ms/op. normalize.10000 11-17s/dir is real-FS durable rewrite work; a local macOS probe with fsyncMedian 22.6ms exceeded 300s, confirming uncalibrated hardware-dependent budgets. This is existing performance debt, not a C2 prep extraction regression.',
    }),
  }),
  limitations: Object.freeze([
    'One-time first-round calibration only; not a long-term SLO and not reusable for future baselines.',
    'Applies only with explicit --calibration id and exact scope match; original BUDGETS constants are untouched and remain active by default.',
    'Linux/x64 shared-runner calibration; do not mix with macOS values.',
    'normalize.10000 n=8 supports fast first-round only; strict/full requires additional quiet interleaved evidence and remains unavailable for automatic nightly full hard gate.',
    'Other workloads budgets are not pre-increased; resolve stays incomplete until implemented.',
    'Independent P1 performance PR must remove repeated full-directory reads / second stats scan and reduce normalize per-file durable I/O, then validate against original §6.1 budgets before performance-sensitive C2.1/release acceptance.',
  ]),
});

function ceilTo(value, step) {
  return Math.ceil(value / step) * step;
}

export function calibratedBudgetRows() {
  return {
    enqueue: {
      p95Ms: ceilTo(1.25 * 2238.425, 100),
      p99Ms: ceilTo(1.25 * 2353.9453999999996, 100),
    },
    'normalize.10000': {
      p95Ms: ceilTo(1.25 * 15536.976900000001, 1000),
      p99Ms: ceilTo(1.25 * 17378.0665, 1000),
    },
  };
}

export function resolveBudgetCalibration({
  calibrationId = null,
  profile = null,
  gateMode = null,
  mode = null,
  config = null,
  baselineCommit = null,
  environment = null,
} = {}) {
  const base = {
    requestedId: calibrationId || null,
    approvalId: FIRST_ROUND_CALIBRATION.id,
    approvedBy: FIRST_ROUND_CALIBRATION.approvedBy,
    approvedAt: FIRST_ROUND_CALIBRATION.approvedAt,
    title: FIRST_ROUND_CALIBRATION.title,
    statement: FIRST_ROUND_CALIBRATION.statement,
    scope: FIRST_ROUND_CALIBRATION.scope,
    originalBudgets: Object.fromEntries(Object.entries(FIRST_ROUND_CALIBRATION.budgets).map(([key, value]) => [key, value.original])),
    calibratedBudgets: Object.fromEntries(Object.entries(FIRST_ROUND_CALIBRATION.budgets).map(([key, value]) => [key, value.calibrated])),
    derivations: Object.fromEntries(Object.entries(FIRST_ROUND_CALIBRATION.budgets).map(([key, value]) => [key, value.derivation])),
    limitations: FIRST_ROUND_CALIBRATION.limitations,
  };
  if (!calibrationId) {
    return { ...base, requested: false, applied: false, reasons: ['not_requested'] };
  }
  const reasons = [];
  if (calibrationId !== FIRST_ROUND_CALIBRATION.id) {
    reasons.push(`unknown_calibration_id:${calibrationId}`);
  }
  const scope = FIRST_ROUND_CALIBRATION.scope;
  if (profile !== scope.profile) reasons.push(`profile_mismatch:${profile}`);
  if (gateMode !== scope.gateMode) reasons.push(`gate_mode_mismatch:${gateMode}`);
  if (mode !== scope.mode) reasons.push(`mode_mismatch:${mode}`);
  const baseline = String(baselineCommit ?? '').toLowerCase();
  // fail-closed: baseline must be the exact full 40-hex approved commit (no short/prefix match).
  if (!/^[0-9a-f]{40}$/.test(baseline) || baseline !== scope.baselineCommit) {
    reasons.push(`baseline_commit_mismatch:${baselineCommit ?? 'missing'}`);
  }
  const platform = environment?.platform ?? null;
  const arch = environment?.arch ?? null;
  if (platform !== scope.platform) reasons.push(`platform_mismatch:${platform}`);
  if (arch !== scope.arch) reasons.push(`arch_mismatch:${arch}`);
  if (!config) {
    reasons.push('missing_effective_config');
  } else {
    const workloads = [...(config.workloads ?? [])].map(String).sort();
    if (JSON.stringify(workloads) !== JSON.stringify([...scope.config.workloads].sort())) {
      reasons.push(`workloads_mismatch:${workloads.join(',')}`);
    }
    if (config.rounds !== scope.config.rounds) reasons.push(`rounds_mismatch:${config.rounds}`);
    if (config.pauseMs !== scope.config.pauseMs) reasons.push(`pause_ms_mismatch:${config.pauseMs}`);
    if (config.seed !== scope.config.seed) reasons.push(`seed_mismatch:${config.seed}`);
    if (config.orchestratorWarmup !== scope.config.orchestratorWarmup) {
      reasons.push(`orchestrator_warmup_mismatch:${config.orchestratorWarmup}`);
    }
    if (config.storageAdapter !== scope.config.storageAdapter) {
      reasons.push(`storage_adapter_mismatch:${config.storageAdapter}`);
    }
    const sizes = [...(config.normalize?.sizes ?? [])].sort((a, b) => a - b);
    if (JSON.stringify(sizes) !== JSON.stringify(scope.config.normalize.sizes)) {
      reasons.push(`normalize_sizes_mismatch:${sizes.join(',')}`);
    }
    if (config.normalize?.dirsPerRun !== scope.config.normalize.dirsPerRun) {
      reasons.push(`normalize_dirs_mismatch:${config.normalize?.dirsPerRun}`);
    }
    if (config.normalize?.chainLength !== scope.config.normalize.chainLength) {
      reasons.push(`normalize_chain_length_mismatch:${config.normalize?.chainLength}`);
    }
    for (const field of ['existingItems', 'samples', 'warmupSamples', 'includeSidecarIdle']) {
      if (config.enqueue?.[field] !== scope.config.enqueue[field]) {
        reasons.push(`enqueue_${field}_mismatch:${config.enqueue?.[field]}`);
      }
    }
  }
  return {
    ...base,
    requested: true,
    applied: reasons.length === 0,
    reasons: reasons.length > 0 ? reasons : [],
  };
}

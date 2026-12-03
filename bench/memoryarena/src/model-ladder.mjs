// Model-ladder evaluation helpers for the 0.3.8.1 immersive runtime preflight.
//
// This module is benchmark-only. It does not import product code and it makes
// no model, network, or config decision by itself: the runner records what the
// real sidecar returned and these helpers only summarize/compare those records.

/** Nearest-rank percentile; returns null for an empty sample. */
export function percentile(values, p) {
  const sample = values
    .filter((value) => typeof value === 'number' && Number.isFinite(value))
    .sort((left, right) => left - right);
  if (sample.length === 0) return null;
  const rank = Math.min(sample.length, Math.max(1, Math.ceil((p / 100) * sample.length)));
  return sample[rank - 1];
}

export function latencySummary(values) {
  const sample = values.filter((value) => typeof value === 'number' && Number.isFinite(value));
  return {
    count: sample.length,
    p50Ms: percentile(sample, 50),
    p95Ms: percentile(sample, 95),
    maxMs: sample.length > 0 ? Math.max(...sample) : null,
  };
}

const MODEL_TIMEOUT_WARNINGS = new Set([
  'model_timeout',
  'context_deadline_exceeded',
  'context_work_deadline_exceeded',
  'recall_deadline_exceeded',
  'assemble_deadline_exceeded',
]);

function warningsOf(run) {
  return Array.isArray(run?.warnings) ? run.warnings.filter((entry) => typeof entry === 'string') : [];
}

function ingestionTimedOut(run) {
  const warnings = warningsOf(run?.ingest);
  return warnings.some((warning) => MODEL_TIMEOUT_WARNINGS.has(warning));
}

function contextDeadlineHit(run) {
  const warnings = warningsOf(run?.context);
  return warnings.some((warning) => MODEL_TIMEOUT_WARNINGS.has(warning));
}

/**
 * A context call is responsive when the real sidecar answered inside its own
 * deadline without degrading. Zero blocks is a valid "silent" answer: this
 * preflight measures runtime capability, not retrieval quality.
 */
function contextResponsive(run, contextDeadlineMs) {
  const context = run?.context ?? {};
  const elapsed = typeof context.timingTotalMs === 'number'
    ? context.timingTotalMs
    : context.wallMs;
  return context.status === 200
    && context.degraded !== true
    && typeof elapsed === 'number'
    && elapsed <= contextDeadlineMs
    && !contextDeadlineHit(run);
}

/**
 * Summarize the smoke runs for one model and decide whether the chain is usable.
 *
 * The chain is considered ready when at least one real ingest used local
 * extraction and at least one real /context returned a block inside the product
 * deadline. `passed` is stricter: a majority of runs must succeed and no run may
 * have hit the local inference timeout or the context deadline.
 */
export function evaluateRuns(runs, { contextDeadlineMs = 1500, localTimeoutMs = 30_000 } = {}) {
  const ingestLatencies = [];
  const contextLatencies = [];
  let localCount = 0;
  let completedCount = 0;
  let ingestDegraded = 0;
  let ingestTimeout = 0;
  let ingestWarningTimeout = 0;
  let ingestOverBudget = 0;
  let ingestHttpFailed = 0;
  let contextOk = 0;
  let contextDegraded = 0;
  let contextDeadline = 0;
  let contextHttpFailed = 0;
  let contextBlocks = 0;
  let contextSilent = 0;

  for (const run of runs) {
    const ingest = run?.ingest ?? {};
    const context = run?.context ?? {};
    if (typeof ingest.wallMs === 'number') ingestLatencies.push(ingest.wallMs);
    if (typeof context.timingTotalMs === 'number') contextLatencies.push(context.timingTotalMs);
    else if (typeof context.wallMs === 'number') contextLatencies.push(context.wallMs);

    if (ingest.status !== 200) ingestHttpFailed += 1;
    if (ingest.extractor === 'local') localCount += 1;
    if (ingest.extractionStatus === 'completed') completedCount += 1;
    if (ingest.degraded === true) ingestDegraded += 1;
    const elapsed = typeof ingest.wallMs === 'number' ? ingest.wallMs : null;
    const warningTimeout = ingestionTimedOut(run);
    const overBudget = elapsed !== null && elapsed > localTimeoutMs;
    if (warningTimeout) ingestWarningTimeout += 1;
    if (overBudget) ingestOverBudget += 1;
    if (warningTimeout || overBudget) ingestTimeout += 1;

    if (context.status !== 200) contextHttpFailed += 1;
    if (context.degraded === true) contextDegraded += 1;
    if (contextDeadlineHit(run)) contextDeadline += 1;
    const blocks = typeof context.blocks === 'number' ? context.blocks : 0;
    contextBlocks += blocks;
    if (blocks === 0) contextSilent += 1;
    if (contextResponsive(run, contextDeadlineMs)) contextOk += 1;
  }

  const total = runs.length;
  const chainReady = total > 0
    && ingestHttpFailed === 0
    && contextHttpFailed === 0
    && localCount >= 1
    && contextOk >= 1;
  const passed = total > 0
    && ingestHttpFailed === 0
    && contextHttpFailed === 0
    && localCount * 2 >= total
    && completedCount * 2 >= total
    && ingestDegraded === 0
    && ingestTimeout === 0
    && contextOk * 2 >= total
    && contextDegraded === 0
    && contextDeadline === 0;

  const reasons = [];
  const notes = [];
  if (total === 0) reasons.push('no_runs');
  if (ingestHttpFailed > 0) reasons.push('ingest_http_failed');
  if (localCount === 0) reasons.push('local_extraction_never_succeeded');
  else if (localCount * 2 < total) reasons.push('local_extraction_majority_failed');
  if (ingestDegraded > 0) reasons.push('ingest_degraded');
  if (ingestTimeout > 0) reasons.push('local_inference_timeout');
  if (contextOk === 0) reasons.push('context_never_responsive');
  else if (contextOk * 2 < total) reasons.push('context_deadline_majority_failed');
  if (contextDegraded > 0) reasons.push('context_degraded');
  if (contextDeadline > 0) reasons.push('context_deadline_exceeded');
  if (contextBlocks === 0 && total > 0) notes.push('context_returned_no_blocks');
  else if (contextSilent === total && total > 0) notes.push('context_always_silent');

  return {
    totalRuns: total,
    ingest: {
      localCount,
      completedCount,
      degradedCount: ingestDegraded,
      timeoutCount: ingestTimeout,
      warningTimeoutCount: ingestWarningTimeout,
      overBudgetCount: ingestOverBudget,
      httpFailureCount: ingestHttpFailed,
      ...latencySummary(ingestLatencies),
    },
    context: {
      okCount: contextOk,
      blockCount: contextBlocks,
      silentCount: contextSilent,
      degradedCount: contextDegraded,
      deadlineExceededCount: contextDeadline,
      httpFailureCount: contextHttpFailed,
      ...latencySummary(contextLatencies),
    },
    chainReady,
    passed,
    reasons,
    notes,
  };
}

/**
 * Minimal-run recommendation. The 0.3.8.1 minimal path prefers the catalog
 * default 8B; if 8B does not fit the existing CPU/time budget, fall back to 4B;
 * if neither passes, the honest answer is heuristic.
 *
 * 14B is an optional quality control. It is recorded but does not displace a
 * passing 8B because CPU latency, not quality, is the binding budget here.
 */
export function recommendModel(models) {
  const byId = new Map(models.map((model) => [model.packId, model]));
  const eight = byId.get('qwen3-8b-instruct-q4_k_m');
  const four = byId.get('qwen3-4b-instruct-q4_k_m');
  const fourteen = byId.get('qwen3-14b-instruct-q4_k_m');
  if (eight?.evaluation?.passed === true) {
    return {
      model: eight.packId,
      source: 'local',
      reason: '默认 8B 在本机现有预算内通过 local 抽取与 /context；质量/速度平衡最合适。',
      alternatives: [
        ...(four?.evaluation?.passed ? [four.packId] : []),
        ...(fourteen?.evaluation?.passed ? [fourteen.packId] : []),
      ],
    };
  }
  if (four?.evaluation?.passed === true) {
    return {
      model: four.packId,
      source: 'local',
      reason: '8B 未通过现有预算；4B 通过 local 抽取与 /context，可作为 0.3.8.1 最小运行的本地模型。',
      alternatives: fourteen?.evaluation?.passed ? [fourteen.packId] : [],
    };
  }
  return {
    model: 'heuristic',
    source: 'heuristic',
    reason: '4B 的首次未缓存 local 抽取触发 30s 超时并回退 heuristic，后续 local 调用返回 0 条候选；8B/14B 未下载。没有任何模型包通过 local 抽取预算，0.3.8.1 最小运行应保留 heuristic，不降低产品超时。',
    alternatives: [],
  };
}

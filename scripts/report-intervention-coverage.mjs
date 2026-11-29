#!/usr/bin/env node
// Local-only intervention coverage report.
//
// Reads `<home>/memory-runtime/traces.jsonl` (RecallTrace records) and reports
// the rule-first hybrid traffic mix: hard rules, deterministic score bands,
// grey zone, model decisions, baseline/off and policy-ineligible turns.
//
// Privacy boundary: this script never prints or persists query text, previews,
// candidate gists, detail text, prompts, tokens, endpoints or keys. The output
// contains aggregate counts and enum-like reasons only.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const HARD_REASONS = new Set([
  'defer_explicit',
  'conflict',
  'greeting',
  'meta',
  'no_candidates',
  'no_novelty',
  'must_speak_unavailable',
]);

const HARD_PREFIXES = ['must_speak:', 'must_speak'];
const OVERRIDE_REASONS = new Set(['max_silent_streak', 'exploration']);
const MODEL_SOURCES = new Set(['local', 'api', 'host', 'model']);
const SOURCES = ['heuristic', 'local', 'api', 'host', 'model', 'unknown'];
const TIERS = ['hard', 'deterministic_low', 'deterministic_high', 'grey', 'override', 'model', 'baseline', 'ineligible', 'no_decision'];

function asRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function bump(map, key) {
  map[key] = (map[key] ?? 0) + 1;
}

function safeKey(value, fallback = 'unknown') {
  return typeof value === 'string' && /^[a-z0-9_.:-]{1,96}$/i.test(value) ? value : fallback;
}

/** Classify one RecallTrace without using query text or candidate bodies. */
export function classifyTrace(trace, { low = 0.5, high = 0.78 } = {}) {
  const record = asRecord(trace);
  if (!record) return { tier: 'no_decision', reason: 'invalid_trace', source: 'unknown', action: 'unknown' };
  const decision = asRecord(record.decision);
  if (!decision) return { tier: 'no_decision', reason: 'no_decision', source: 'unknown', action: 'unknown' };

  const applied = asRecord(record.applied);
  if (record.policyEligible === false || applied?.policyEligible === false) {
    return { tier: 'ineligible', reason: 'policy_gate', source: 'unknown', action: 'unknown' };
  }

  const version = typeof decision.policyVersion === 'string' ? decision.policyVersion : '';
  const planner = asRecord(decision.planner);
  const resolved = typeof planner?.resolvedSource === 'string' ? planner.resolvedSource : null;
  const configured = typeof planner?.configuredSource === 'string' ? planner.configuredSource : null;
  const reason = typeof decision.reason === 'string' ? decision.reason : '';
  const action = typeof decision.action === 'string' ? decision.action : 'unknown';

  if (version.startsWith('v0-baseline') || reason === 'baseline') {
    return { tier: 'baseline', reason: 'v0-baseline', source: 'heuristic', action };
  }

  if (version.startsWith('model:') || (resolved && MODEL_SOURCES.has(resolved))) {
    return { tier: 'model', reason: 'model', source: resolved ?? configured ?? 'model', action };
  }

  // Only enum-like heuristic reasons are surfaced. Model free text never reaches
  // this branch, and unknown strings collapse to `other`.
  const source = configured && SOURCES.includes(configured) ? configured : 'heuristic';
  if (HARD_REASONS.has(reason) || HARD_PREFIXES.some((prefix) => reason.startsWith(prefix))) {
    return { tier: 'hard', reason: HARD_REASONS.has(reason) ? reason : 'must_speak', source, action };
  }
  if (OVERRIDE_REASONS.has(reason)) {
    return { tier: 'override', reason, source, action };
  }

  const scores = asRecord(decision.scores);
  const top = typeof scores?.top === 'number' && Number.isFinite(scores.top) ? scores.top : null;
  if (top !== null && top < low) {
    return { tier: 'deterministic_low', reason: 'low_band', source, action };
  }
  if (top !== null && top >= high) {
    return { tier: 'deterministic_high', reason: 'high_band', source, action };
  }
  return { tier: 'grey', reason: 'grey_zone', source, action };
}

function parseJsonLines(text) {
  const traces = [];
  let invalid = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      if (asRecord(value) && typeof value.id === 'string' && typeof value.at === 'number') {
        traces.push(value);
      } else {
        invalid += 1;
      }
    } catch {
      invalid += 1;
    }
  }
  return { traces, invalid };
}

/** Build an aggregate report from raw JSONL text. Never includes raw content. */
export function buildCoverageReport(text, options = {}) {
  const low = Number.isFinite(options.low) ? options.low : 0.5;
  const high = Number.isFinite(options.high) ? options.high : 0.78;
  const { traces, invalid } = parseJsonLines(String(text ?? ''));
  const tiers = Object.fromEntries(TIERS.map((tier) => [tier, 0]));
  const sources = Object.fromEntries(SOURCES.map((source) => [source, 0]));
  const reasons = {};
  const actions = {};
  const hostApps = {};
  const appliedActions = {};
  let firstAt = null;
  let lastAt = null;

  for (const trace of traces) {
    const classified = classifyTrace(trace, { low, high });
    bump(tiers, classified.tier);
    bump(sources, classified.source);
    bump(reasons, safeKey(classified.reason));
    bump(actions, safeKey(classified.action));
    if (typeof trace.hostApp === 'string' && /^(opencode|openchamber|dsh|hermes)$/.test(trace.hostApp)) {
      bump(hostApps, trace.hostApp);
    }
    const applied = asRecord(trace.applied);
    if (typeof applied?.action === 'string' && /^(speak|defer|silent)$/.test(applied.action)) {
      bump(appliedActions, applied.action);
    }
    if (typeof trace.at === 'number') {
      if (firstAt === null || trace.at < firstAt) firstAt = trace.at;
      if (lastAt === null || trace.at > lastAt) lastAt = trace.at;
    }
  }

  const total = traces.length;
  const share = (count) => (total > 0 ? Number((count / total).toFixed(4)) : 0);
  const tiersWithShare = Object.fromEntries(
    Object.entries(tiers).map(([tier, count]) => [tier, { count, share: share(count) }]),
  );
  return {
    schema: 'mebular.intervention-coverage.v1',
    generatedAt: new Date().toISOString(),
    method: {
      lowBand: low,
      highBand: high,
      hardRules: [...HARD_REASONS, 'must_speak:*'],
      deterministic: `scores.top < ${low} => low; >= ${high} => high; otherwise grey`,
      model: 'model policy version or planner resolvedSource local/api/host',
      privacy: 'aggregate only; no query, preview, candidate, gist, detail, prompt, token or endpoint',
    },
    window: { from: firstAt, to: lastAt },
    totals: {
      traces: total,
      invalidLines: invalid,
    },
    tiers: tiersWithShare,
    sources,
    reasons,
    actions,
    appliedActions,
    hostApps,
  };
}

/** Read a traces.jsonl file and build a report. */
export async function reportFromFile(tracesPath, options = {}) {
  const text = await readFile(tracesPath, 'utf8');
  const report = buildCoverageReport(text, options);
  return {
    ...report,
    source: {
      file: resolve(tracesPath),
      sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
    },
  };
}

function parseArgs(argv) {
  const options = { home: process.env.MEBULAR_HOME || join(homedir(), '.mebular'), traces: null, json: null, low: 0.5, high: 0.78 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`${arg} requires a value`);
      return argv[i];
    };
    if (arg === '--home') options.home = next();
    else if (arg === '--traces') options.traces = next();
    else if (arg === '--json') options.json = next();
    else if (arg === '--low') options.low = Number(next());
    else if (arg === '--high') options.high = Number(next());
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/report-intervention-coverage.mjs [--home <dir>] [--traces <jsonl>] [--json <file>] [--low 0.5] [--high 0.78]');
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const tracesPath = options.traces ?? join(options.home, 'memory-runtime', 'traces.jsonl');
  const report = await reportFromFile(tracesPath, options);
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (options.json) {
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(dirname(resolve(options.json)), { recursive: true });
    await writeFile(resolve(options.json), text, 'utf8');
    console.error(`wrote ${resolve(options.json)} (${report.totals.traces} traces, ${report.totals.invalidLines} invalid lines)`);
  } else {
    process.stdout.write(text);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error) => {
    console.error(`report-intervention-coverage: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

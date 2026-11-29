// Test-only coverage report for the rule-first intervention hybrid.
// The report reads RecallTrace lines and must expose aggregates only; it must
// never leak query/preview/candidate/gist/detail text into the evidence JSON.

import { describe, expect, it } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildCoverageReport, classifyTrace, reportFromFile } from '../../../scripts/report-intervention-coverage.mjs';

const AT = 1_760_000_000_000;

function trace(id, decision, extra = {}) {
  return {
    schema: 2,
    id,
    cloudId: 'cloud-test',
    agentId: 'agent-test',
    hostId: 'host-test',
    hostApp: 'opencode',
    at: AT + Number(id.replace(/\D/g, '')) || AT,
    queryHash: 'sha256-test',
    queryPreview: 'raw query must not leak',
    ...extra,
    ...(decision ? { decision } : {}),
  };
}

function decision(reason, top, extra = {}) {
  return {
    action: 'speak',
    depth: 'gist',
    confidence: 0.8,
    reason,
    policyVersion: 'v0-rules',
    enforced: true,
    scores: { top, specificity: 0.7, novelty: 1, recentUseless: 0, depthFit: 0.8 },
    ...extra,
  };
}

describe('intervention coverage report', () => {
  const cases = [
    trace('t1', decision('must_speak:explicit_memory_request', 0.91), {
      applied: { action: 'speak', depth: 'gist', fragments: 1, domain: 'default', policyEligible: true },
    }),
    trace('t2', decision('defer_explicit', 0.8, { action: 'defer' }), {
      applied: { action: 'defer', depth: 'gist', fragments: 0, domain: 'default', policyEligible: true },
    }),
    trace('t3', decision('low_confidence', 0.2, { action: 'silent' })),
    trace('t4', decision('high_relevance', 0.9)),
    trace('t5', decision('high_relevance', 0.6), {
      candidates: [{ gist: 'secret candidate gist must not leak' }],
    }),
    trace('t6', decision('The candidate mentions secret query text', 0.8, {
      policyVersion: 'model:abc',
      planner: { configuredSource: 'local', resolvedSource: 'local' },
    })),
    trace('t7', decision('baseline', 0.8, { policyVersion: 'v0-baseline', enforced: false })),
    trace('t8', decision('must_speak:exact_intent', 0.9), { policyEligible: false }),
    trace('t9', null),
  ];
  const lines = [...cases.map((item) => JSON.stringify(item)), '{not-json', '[]'].join('\n');

  it('classifies hard rules, score bands, grey, model, baseline and ineligible without raw text', () => {
    const report = buildCoverageReport(lines);
    expect(report.totals).toEqual({ traces: 9, invalidLines: 2 });
    expect(report.tiers.hard.count).toBe(2);
    expect(report.tiers.deterministic_low.count).toBe(1);
    expect(report.tiers.deterministic_high.count).toBe(1);
    expect(report.tiers.grey.count).toBe(1);
    expect(report.tiers.model.count).toBe(1);
    expect(report.tiers.baseline.count).toBe(1);
    expect(report.tiers.ineligible.count).toBe(1);
    expect(report.tiers.no_decision.count).toBe(1);
    expect(report.sources.heuristic).toBe(6);
    expect(report.sources.local).toBe(1);
    expect(report.reasons.model).toBe(1);
    expect(report.reasons.grey_zone).toBe(1);
    expect(report.reasons.must_speak).toBe(1);
    expect(report.reasons.defer_explicit).toBe(1);
    expect(report.appliedActions.speak).toBe(1);
    expect(report.appliedActions.defer).toBe(1);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('raw query must not leak');
    expect(serialized).not.toContain('secret query text');
    expect(serialized).not.toContain('queryPreview');
    expect(serialized).not.toContain('secret candidate gist must not leak');
  });

  it('classifies a single trace with explicit bands and treats unknown reasons as grey', () => {
    expect(classifyTrace({ decision: decision('must_speak:exact_intent', 0.99) }).tier).toBe('hard');
    expect(classifyTrace({ decision: decision('low_confidence', 0.2) }).tier).toBe('deterministic_low');
    expect(classifyTrace({ decision: decision('high_relevance', 0.8) }).tier).toBe('deterministic_high');
    expect(classifyTrace({ decision: decision('unknown_reason', 0.6) }).tier).toBe('grey');
    // Shadow advice is still a rule decision even though it is not applied.
    expect(classifyTrace({ decision: decision('high_relevance', 0.9, { enforced: false }) }).tier)
      .toBe('deterministic_high');
  });

  it('reads a traces.jsonl file and records a SHA-256 without copying content', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mebular-coverage-'));
    try {
      const file = join(dir, 'traces.jsonl');
      await writeFile(file, lines, 'utf8');
      const report = await reportFromFile(file);
      expect(report.totals.traces).toBe(9);
      expect(report.source.file).toBe(file);
      expect(report.source.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(report)).not.toContain('raw query must not leak');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

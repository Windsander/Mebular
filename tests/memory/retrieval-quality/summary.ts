// 提交版 baseline 摘要：只含稳定 fixture IDs；物理 ULID 留在 ignored raw output。

import type { QueryMetricRow, RetrievalQualityReport } from './harness.js';

export function stableQueryResult(row: QueryMetricRow): Record<string, unknown> {
  return {
    id: row.id,
    split: row.split,
    group: row.group,
    category: row.category,
    query: row.query,
    asOf: row.asOf,
    namespace: row.namespace,
    evidence: row.evidence,
    ...(row.relationProbe !== undefined ? { relationProbe: row.relationProbe } : {}),
    topFixtureIds: row.topFixtureIds,
    relevantFixtureIds: row.relevantFixtureIds,
    missedRelevantFixtureIds: row.missedRelevantFixtureIds,
    falsePositiveFixtureIdsAt3: row.falsePositiveFixtureIdsAt3,
    miss: row.miss,
    falsePositive: row.falsePositive,
    hitAt3: row.hitAt3,
    hitAt10: row.hitAt10,
    firstRelevantRank: row.firstRelevantRank,
    sufficientEvidenceAt3: row.sufficientEvidenceAt3,
    sufficientEvidenceAt10: row.sufficientEvidenceAt10,
    satisfiedGroupsAt3: row.satisfiedGroupsAt3,
    satisfiedAlternativesAt3: row.satisfiedAlternativesAt3,
    missingGroupsAt3: row.missingGroupsAt3,
    satisfiedGroupsAt10: row.satisfiedGroupsAt10,
    satisfiedAlternativesAt10: row.satisfiedAlternativesAt10,
    missingGroupsAt10: row.missingGroupsAt10,
    anyCandidate: row.anyCandidate,
    unsupportedCandidateFixtureIds: row.unsupportedCandidateFixtureIds,
    premiseSupportAt3: row.premiseSupportAt3,
    premiseSupportAt10: row.premiseSupportAt10,
    namespaceIsolationViolation: row.namespaceIsolationViolation,
    namespaceIsolationViolationFixtureIds: row.namespaceIsolationViolationFixtureIds,
    deterministicRepeat: row.deterministicRepeat,
    topCandidates: row.topCandidates.map((candidate) => ({
      rank: candidate.rank,
      fixtureId: candidate.fixtureId,
      sources: candidate.sources,
      expanded: candidate.expanded,
    })),
    funnel: {
      rawCandidates: null,
      eligibleCount: row.funnel.eligibleCount,
      selectedFixtureIds: row.topFixtureIds,
      injectedIds: null,
    },
  };
}

export function createCommittedBaselineSummary(
  report: RetrievalQualityReport,
  hashes: { fixtureSha256: string; harnessSha256: string },
): Record<string, unknown> {
  if (report.suite !== 'main-v2') throw new Error('Only the main v2 report can become a committed baseline summary');
  return {
    schemaVersion: 2,
    suite: report.suite,
    scope: 'internal',
    official: false,
    baseCommit: report.baseCommit,
    fixtureCommit: report.fixtureCommit,
    fixture: {
      version: report.fixtureVersion,
      sha256: hashes.fixtureSha256,
      hashInput: 'tests/memory/retrieval-quality/fixture.ts (UTF-8 bytes)',
    },
    harness: {
      version: report.harnessVersion,
      sha256: hashes.harnessSha256,
      hashInput: 'tests/memory/retrieval-quality/harness.ts (UTF-8 bytes)',
    },
    metricDefinitionVersion: report.metricDefinitionVersion,
    config: report.config,
    summary: report.summary,
    bySplit: report.bySplit,
    byCategory: report.byCategory,
    queries: report.queries.map(stableQueryResult),
    notes: report.notes,
  };
}

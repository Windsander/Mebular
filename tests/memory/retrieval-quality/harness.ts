// 30-query deterministic retrieval smoke evaluator。
// 仅编排正常 MemoryService 写入/查询；不向产品 API 传 expected IDs、split 或 fixture 路径。

import type {
  MemoryService,
  StructuredMemoryRecord,
} from '../../../src/memory/MemoryService.js';
import {
  EXPECTED_CATEGORY_COUNTS,
  FIXED_AS_OF,
  FIXTURE_RECORDS,
  FIXTURE_VERSION,
  NAMESPACES,
  QUERY_LIMIT,
  RETRIEVAL_QUERIES,
  type EvaluationSplit,
  type FixtureMemoryRecord,
  type QueryCategory,
  type RetrievalQualityQuery,
} from './fixture.js';

export interface FixtureIdMap {
  fixtureToNode: ReadonlyMap<string, string>;
  nodeToFixture: ReadonlyMap<string, string>;
  recordByFixtureId: ReadonlyMap<string, FixtureMemoryRecord>;
}

export interface QueryMetricRow {
  id: string;
  split: EvaluationSplit;
  group: string;
  category: QueryCategory;
  query: string;
  asOf: number;
  namespace: string;
  topIds: string[];
  topFixtureIds: string[];
  expectedIds: string[];
  expectedFixtureIds: string[];
  relevantIds: string[];
  relevantFixtureIds: string[];
  missedExpectedIds: string[];
  missedExpectedFixtureIds: string[];
  falsePositiveIdsAt3: string[];
  falsePositiveFixtureIdsAt3: string[];
  miss: boolean;
  falsePositive: boolean;
  hitAt3: boolean;
  hitAt10: boolean;
  firstRelevantRank: number | null;
  noAnswerFalseRecall: boolean;
  aclLeak: boolean;
  aclLeakIds: string[];
  aclLeakFixtureIds: string[];
  deterministicRepeat: boolean;
  topCandidates: Array<{
    rank: number;
    id: string;
    fixtureId: string;
    sources: string[];
    expanded: boolean;
  }>;
  funnel: {
    /** MemoryService.query 不暴露过滤前 raw hits，故明确为 null。 */
    rawCandidates: null;
    /** API 可观察的过滤后 union/totalMatches。 */
    eligibleCount: number;
    selectedIds: string[];
    /** 本 harness 不经过 planner/context injection。 */
    injectedIds: null;
  };
}

export interface QualityMetrics {
  queryCount: number;
  answerableQueryCount: number;
  expectedMemoryCount: number;
  recallAt3: number | null;
  mrrAt10: number | null;
  precisionAt3: number | null;
  /** exact 查询的唯一 gold 位于 rank 1 的比例。 */
  exactFidelity: number | null;
  noAnswerFalseRecall: number | null;
  aclLeakRate: number | null;
  aclLeakQueryCount: number;
  aclLeakedFixtureIds: string[];
}

export interface RetrievalQualityReport {
  fixtureVersion: string;
  scope: 'internal';
  official: false;
  baselineCommit: string;
  config: {
    recordCount: number;
    queryCount: number;
    queryOrder: string[];
    limit: number;
    offset: 0;
    defaultAsOf: number;
    retrievalApi: 'MemoryService.query';
    vectorIndex: 'not-configured';
    deterministicRepeat: true;
  };
  summary: QualityMetrics;
  bySplit: Record<EvaluationSplit, QualityMetrics>;
  byCategory: Record<QueryCategory, QualityMetrics>;
  queries: QueryMetricRow[];
  notes: string[];
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function ratio(numerator: number, denominator: number): number | null {
  if (denominator === 0) return null;
  return Number((numerator / denominator).toFixed(6));
}

/** 在任何产品写入前验证冻结物料，避免运行后补标 gold 或跨 split 泄漏。 */
export function validateRetrievalFixture(
  records: readonly FixtureMemoryRecord[] = FIXTURE_RECORDS,
  queries: readonly RetrievalQualityQuery[] = RETRIEVAL_QUERIES,
): void {
  const errors: string[] = [];
  if (records.length !== 72) errors.push(`expected 72 records, got ${records.length}`);
  if (queries.length !== 30) errors.push(`expected 30 queries, got ${queries.length}`);

  const recordIds = new Set<string>();
  const recordById = new Map<string, FixtureMemoryRecord>();
  const groupSplit = new Map<string, EvaluationSplit>();
  const templateSplit = new Map<string, EvaluationSplit>();
  const entitySplit = new Map<string, EvaluationSplit>();
  const kinds = new Set<StructuredMemoryRecord['kind']>();

  for (const item of records) {
    if (recordIds.has(item.id)) errors.push(`duplicate record id: ${item.id}`);
    recordIds.add(item.id);
    recordById.set(item.id, item);
    kinds.add(item.kind);

    const existingGroupSplit = groupSplit.get(item.group);
    if (existingGroupSplit !== undefined && existingGroupSplit !== item.split) {
      errors.push(`record group crosses splits: ${item.group}`);
    }
    groupSplit.set(item.group, item.split);

    if (item.kind === 'entity') {
      const name = String(item.content.name ?? '');
      const existingEntitySplit = entitySplit.get(name);
      if (existingEntitySplit !== undefined && existingEntitySplit !== item.split) {
        errors.push(`entity crosses splits: ${name}`);
      }
      entitySplit.set(name, item.split);
    }
  }

  for (const kind of ['fact', 'preference', 'episode', 'entity', 'skill'] as const) {
    if (!kinds.has(kind)) errors.push(`missing record kind: ${kind}`);
  }

  for (const item of records) {
    for (const target of item.relatedFixtureIds ?? []) {
      const related = recordById.get(target);
      if (!related) {
        errors.push(`${item.id} has unknown related fixture id: ${target}`);
      } else if (related.split !== item.split || related.namespace !== item.namespace) {
        errors.push(`${item.id} relation crosses split/namespace: ${target}`);
      }
    }
  }

  const queryIds = new Set<string>();
  for (const [index, item] of queries.entries()) {
    const expectedId = `q${String(index + 1).padStart(3, '0')}`;
    if (item.id !== expectedId) errors.push(`query order ${index}: expected ${expectedId}, got ${item.id}`);
    if (queryIds.has(item.id)) errors.push(`duplicate query id: ${item.id}`);
    queryIds.add(item.id);

    const existingGroupSplit = groupSplit.get(item.group);
    if (existingGroupSplit === undefined) {
      errors.push(`${item.id} has no records in group ${item.group}`);
    } else if (existingGroupSplit !== item.split) {
      errors.push(`${item.id} query group crosses splits: ${item.group}`);
    }

    const existingTemplateSplit = templateSplit.get(item.template);
    if (existingTemplateSplit !== undefined && existingTemplateSplit !== item.split) {
      errors.push(`query template crosses splits: ${item.template}`);
    }
    templateSplit.set(item.template, item.split);

    const negative = item.category === 'no-answer' || item.category === 'acl-namespace';
    if (negative && item.expectedMemoryIds.length !== 0) {
      errors.push(`${item.id} negative query must have empty expected IDs`);
    }
    if (!negative && item.expectedMemoryIds.length === 0) {
      errors.push(`${item.id} answerable query must have expected IDs`);
    }
    if (item.category === 'exact' && item.expectedMemoryIds.length !== 1) {
      errors.push(`${item.id} exact query must have exactly one expected ID`);
    }
    if (unique(item.expectedMemoryIds).length !== item.expectedMemoryIds.length) {
      errors.push(`${item.id} has duplicate expected IDs`);
    }

    for (const expected of item.expectedMemoryIds) {
      const gold = recordById.get(expected);
      if (!gold) {
        errors.push(`${item.id} has unknown expected ID: ${expected}`);
      } else if (gold.split !== item.split) {
        errors.push(`${item.id} expected ID crosses splits: ${expected}`);
      }
    }
  }

  for (const split of ['dev', 'holdout'] as const) {
    const splitQueries = queries.filter((item) => item.split === split);
    if (splitQueries.length !== 15) errors.push(`${split}: expected 15 queries, got ${splitQueries.length}`);
    for (const [category, expectedCount] of Object.entries(EXPECTED_CATEGORY_COUNTS)) {
      const actualCount = splitQueries.filter((item) => item.category === category).length;
      if (actualCount !== expectedCount) {
        errors.push(`${split}/${category}: expected ${expectedCount}, got ${actualCount}`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid retrieval quality fixture:\n${errors.map((error) => `- ${error}`).join('\n')}`);
  }
}

/**
 * 真实 writeRecords 加载。稳定 fixture ID 只在 evaluator 内映射到 ULID；
 * split/group/fixture ID 均不进入写入内容、metadata、filters 或日志。
 */
export async function loadRetrievalFixture(service: MemoryService): Promise<FixtureIdMap> {
  validateRetrievalFixture();
  const fixtureToNode = new Map<string, string>();
  const nodeToFixture = new Map<string, string>();
  const recordByFixtureId = new Map(FIXTURE_RECORDS.map((item) => [item.id, item]));

  for (const fixture of FIXTURE_RECORDS) {
    const {
      id: _fixtureId,
      split: _split,
      group: _group,
      relatedFixtureIds,
      ...normalRecord
    } = fixture;
    const relatedTo = (relatedFixtureIds ?? []).map((id) => {
      const nodeId = fixtureToNode.get(id);
      if (!nodeId) throw new Error(`Fixture relation must refer to an earlier record: ${fixture.id} -> ${id}`);
      return nodeId;
    });
    const input: StructuredMemoryRecord = {
      ...normalRecord,
      ...(relatedTo.length > 0 ? { relatedTo } : {}),
    };
    const [stored] = await service.writeRecords([input]);
    if (!stored) throw new Error(`No stored node returned for ${fixture.id}`);
    if (stored.skippedRelatedTo.length > 0) {
      throw new Error(`Skipped fixture relations for ${fixture.id}: ${stored.skippedRelatedTo.join(', ')}`);
    }
    fixtureToNode.set(fixture.id, stored.id);
    nodeToFixture.set(stored.id, fixture.id);
  }

  return { fixtureToNode, nodeToFixture, recordByFixtureId };
}

function summarize(rows: readonly QueryMetricRow[]): QualityMetrics {
  const answerable = rows.filter((row) => row.expectedFixtureIds.length > 0);
  const exact = rows.filter((row) => row.category === 'exact');
  const noAnswer = rows.filter((row) => row.category === 'no-answer');
  const acl = rows.filter((row) => row.category === 'acl-namespace');

  const expectedMemoryCount = answerable.reduce((sum, row) => sum + row.expectedFixtureIds.length, 0);
  const relevantAt3 = answerable.reduce((sum, row) => {
    const expected = new Set(row.expectedFixtureIds);
    return sum + row.topFixtureIds.slice(0, 3).filter((id) => expected.has(id)).length;
  }, 0);
  const reciprocalRank = answerable.reduce((sum, row) => (
    sum + (row.firstRelevantRank === null ? 0 : 1 / row.firstRelevantRank)
  ), 0);
  const exactAt1 = exact.filter((row) => row.topFixtureIds[0] === row.expectedFixtureIds[0]).length;
  const noAnswerRecalled = noAnswer.filter((row) => row.topIds.length > 0).length;
  const aclLeaks = acl.filter((row) => row.aclLeak);

  return {
    queryCount: rows.length,
    answerableQueryCount: answerable.length,
    expectedMemoryCount,
    recallAt3: ratio(relevantAt3, expectedMemoryCount),
    mrrAt10: ratio(reciprocalRank, answerable.length),
    // 空结果也保留三个槽位，避免通过不返回答案抬高 Precision@3。
    precisionAt3: ratio(relevantAt3, answerable.length * 3),
    exactFidelity: ratio(exactAt1, exact.length),
    noAnswerFalseRecall: ratio(noAnswerRecalled, noAnswer.length),
    aclLeakRate: ratio(aclLeaks.length, acl.length),
    aclLeakQueryCount: aclLeaks.length,
    aclLeakedFixtureIds: unique(aclLeaks.flatMap((row) => row.aclLeakFixtureIds)).sort(),
  };
}

function evaluateRow(
  item: RetrievalQualityQuery,
  ids: string[],
  totalMatches: number,
  deterministicRepeat: boolean,
  topCandidates: QueryMetricRow['topCandidates'],
  maps: FixtureIdMap,
): QueryMetricRow {
  const namespace = item.namespace ?? NAMESPACES[item.split];
  const asOf = item.asOf ?? FIXED_AS_OF;
  const expectedFixtureIds = [...item.expectedMemoryIds];
  const expectedIds = expectedFixtureIds.map((id) => {
    const nodeId = maps.fixtureToNode.get(id);
    if (!nodeId) throw new Error(`${item.id} expected ID was not loaded: ${id}`);
    return nodeId;
  });
  const topFixtureIds = ids.map((id) => {
    const fixtureId = maps.nodeToFixture.get(id);
    if (!fixtureId) throw new Error(`${item.id} returned a non-fixture node: ${id}`);
    return fixtureId;
  });

  const expectedNodeSet = new Set(expectedIds);
  const expectedFixtureSet = new Set(expectedFixtureIds);
  const relevantIds = ids.filter((id) => expectedNodeSet.has(id));
  const relevantFixtureIds = topFixtureIds.filter((id) => expectedFixtureSet.has(id));
  const missedExpectedIds = expectedIds.filter((id) => !ids.includes(id));
  const missedExpectedFixtureIds = expectedFixtureIds.filter((id) => !topFixtureIds.includes(id));
  const falsePositiveIdsAt3 = ids.slice(0, 3).filter((id) => !expectedNodeSet.has(id));
  const falsePositiveFixtureIdsAt3 = topFixtureIds.slice(0, 3).filter((id) => !expectedFixtureSet.has(id));
  const firstRelevantRank = relevantIds.length > 0 ? ids.indexOf(relevantIds[0]!) + 1 : null;
  const aclLeakFixtureIds = topFixtureIds.filter((id) => (
    maps.recordByFixtureId.get(id)?.namespace !== namespace
  ));
  const aclLeakIds = aclLeakFixtureIds.map((id) => maps.fixtureToNode.get(id)!);

  return {
    id: item.id,
    split: item.split,
    group: item.group,
    category: item.category,
    query: item.query,
    asOf,
    namespace,
    topIds: ids,
    topFixtureIds,
    expectedIds,
    expectedFixtureIds,
    relevantIds,
    relevantFixtureIds,
    missedExpectedIds,
    missedExpectedFixtureIds,
    falsePositiveIdsAt3,
    falsePositiveFixtureIdsAt3,
    miss: missedExpectedIds.length > 0,
    falsePositive: falsePositiveIdsAt3.length > 0,
    hitAt3: topFixtureIds.slice(0, 3).some((id) => expectedFixtureSet.has(id)),
    hitAt10: relevantIds.length > 0,
    firstRelevantRank,
    noAnswerFalseRecall: item.category === 'no-answer' && ids.length > 0,
    aclLeak: aclLeakIds.length > 0,
    aclLeakIds,
    aclLeakFixtureIds,
    deterministicRepeat,
    topCandidates,
    funnel: {
      rawCandidates: null,
      eligibleCount: totalMatches,
      selectedIds: ids,
      injectedIds: null,
    },
  };
}

export async function runRetrievalQualityHarness(
  service: MemoryService,
  options: { baselineCommit?: string } = {},
): Promise<RetrievalQualityReport> {
  const maps = await loadRetrievalFixture(service);
  const rows: QueryMetricRow[] = [];

  for (const item of RETRIEVAL_QUERIES) {
    const namespace = item.namespace ?? NAMESPACES[item.split];
    const request = {
      query: item.query,
      limit: QUERY_LIMIT,
      offset: 0,
      asOf: item.asOf ?? FIXED_AS_OF,
      includeHistory: item.includeHistory === true,
      filters: { namespace },
    };

    const first = await service.query(request);
    const second = await service.query(request);
    const ids = first.memories.map((memory) => memory.id);
    const repeatedIds = second.memories.map((memory) => memory.id);
    const deterministicRepeat = ids.join('\n') === repeatedIds.join('\n')
      && first.totalMatches === second.totalMatches;
    const topCandidates = first.memories.map((memory, index) => ({
      rank: index + 1,
      id: memory.id,
      fixtureId: maps.nodeToFixture.get(memory.id) ?? 'unknown',
      sources: memory.provenance?.sources ?? [],
      expanded: memory.provenance?.expanded === true,
    }));
    rows.push(evaluateRow(
      item,
      ids,
      first.totalMatches,
      deterministicRepeat,
      topCandidates,
      maps,
    ));
  }

  const categories = Object.keys(EXPECTED_CATEGORY_COUNTS) as QueryCategory[];
  return {
    fixtureVersion: FIXTURE_VERSION,
    scope: 'internal',
    official: false,
    baselineCommit: options.baselineCommit ?? 'unknown',
    config: {
      recordCount: FIXTURE_RECORDS.length,
      queryCount: RETRIEVAL_QUERIES.length,
      queryOrder: RETRIEVAL_QUERIES.map((item) => item.id),
      limit: QUERY_LIMIT,
      offset: 0,
      defaultAsOf: FIXED_AS_OF,
      retrievalApi: 'MemoryService.query',
      vectorIndex: 'not-configured',
      deterministicRepeat: true,
    },
    summary: summarize(rows),
    bySplit: {
      dev: summarize(rows.filter((row) => row.split === 'dev')),
      holdout: summarize(rows.filter((row) => row.split === 'holdout')),
    },
    byCategory: Object.fromEntries(categories.map((category) => [
      category,
      summarize(rows.filter((row) => row.category === category)),
    ])) as Record<QueryCategory, QualityMetrics>,
    queries: rows,
    notes: [
      'Internal 30-query smoke only; not statistically significant and not an official benchmark score.',
      'Recall@3 is micro recall over expected IDs; MRR@10 is macro averaged over answerable queries.',
      'Precision@3 uses three slots per answerable query, including empty slots.',
      'Exact fidelity is top-1 fidelity for the single preregistered gold ID of exact queries.',
      'No-answer false recall counts any returned memory; ACL leak counts any returned record outside the requested namespace.',
      'Raw pre-eligibility candidates and planner injection are not observable through MemoryService.query; selected IDs and totalMatches are recorded.',
      'Physical ULIDs are mapped from stable test-local fixture IDs after normal writes; expected IDs never enter product read/write APIs.',
    ],
  };
}

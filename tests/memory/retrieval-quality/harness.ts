// Evidence-aware deterministic retrieval evaluator v2。
// Hit/MRR 评价相关证据；SufficientEvidence 独立评价证据是否充分，不使用 micro Recall 混算。

import type { Mebular } from '../../../src/mebular.js';
import type { MemoryService, StructuredMemoryRecord } from '../../../src/memory/MemoryService.js';
import { legacyApplyRemoteEvent as applyRemoteEvent } from '../../helpers/legacy-permit.js';
import type { Edge, Event, Node } from '../../../src/types/index.js';
import {
  BASE_COMMIT,
  EXPECTED_CATEGORY_COUNTS,
  FIXED_AS_OF,
  FIXTURE_RECORDS,
  FIXTURE_VERSION,
  HARNESS_VERSION,
  MAIN_QUERY_ORDER,
  METRIC_DEFINITION_VERSION,
  NAMESPACES,
  QUERY_LIMIT,
  RETRIEVAL_QUERIES,
  type FixtureMemoryRecord,
  type FixturePartition,
  type QueryCategory,
  type QueryEvidence,
  type RelationProbe,
  type RetrievalQualityQuery,
} from './fixture.js';
import {
  LEGACY_FIXTURE_RECORDS,
  LEGACY_FIXTURE_VERSION,
  LEGACY_QUERY_ORDER,
  LEGACY_RETRIEVAL_QUERIES,
} from './legacy.js';
import { installLegacyWriteCompat } from '../../helpers/legacy-write-compat.js';
installLegacyWriteCompat();
export type FixtureSet = 'main' | 'legacy';

export interface RetrievalHarnessContext {
  app: Mebular;
  service: MemoryService;
}

interface FixtureBundle {
  records: readonly FixtureMemoryRecord[];
  queries: readonly RetrievalQualityQuery[];
  queryOrder: readonly string[];
  version: string;
  recordCount: number;
  queryCount: number;
}

const MAIN_BUNDLE: FixtureBundle = {
  records: FIXTURE_RECORDS,
  queries: RETRIEVAL_QUERIES,
  queryOrder: MAIN_QUERY_ORDER,
  version: FIXTURE_VERSION,
  recordCount: 72,
  queryCount: 30,
};

const LEGACY_BUNDLE: FixtureBundle = {
  records: LEGACY_FIXTURE_RECORDS,
  queries: LEGACY_RETRIEVAL_QUERIES,
  queryOrder: LEGACY_QUERY_ORDER,
  version: LEGACY_FIXTURE_VERSION,
  recordCount: 36,
  queryCount: 15,
};

function bundleOf(set: FixtureSet): FixtureBundle {
  return set === 'main' ? MAIN_BUNDLE : LEGACY_BUNDLE;
}

export interface FixtureIdMap {
  fixtureToNode: ReadonlyMap<string, string>;
  nodeToFixture: ReadonlyMap<string, string>;
  recordByFixtureId: ReadonlyMap<string, FixtureMemoryRecord>;
}

export interface EvidenceEvaluation {
  sufficient: boolean;
  satisfiedGroupIds: string[];
  satisfiedAlternativeIds: string[];
  missingGroupIds: string[];
}

export interface QueryMetricRow {
  id: string;
  split: FixturePartition;
  group: string;
  category: QueryCategory;
  query: string;
  asOf: number;
  namespace: string;
  evidence: QueryEvidence;
  relationProbe?: RelationProbe;
  topIds: string[];
  topFixtureIds: string[];
  relevantIds: string[];
  relevantFixtureIds: string[];
  missedRelevantIds: string[];
  missedRelevantFixtureIds: string[];
  falsePositiveIdsAt3: string[];
  falsePositiveFixtureIdsAt3: string[];
  miss: boolean;
  falsePositive: boolean;
  hitAt3: boolean;
  hitAt10: boolean;
  firstRelevantRank: number | null;
  sufficientEvidenceAt3: boolean;
  sufficientEvidenceAt10: boolean;
  satisfiedGroupsAt3: string[];
  satisfiedAlternativesAt3: string[];
  missingGroupsAt3: string[];
  satisfiedGroupsAt10: string[];
  satisfiedAlternativesAt10: string[];
  missingGroupsAt10: string[];
  anyCandidate: boolean;
  unsupportedCandidateIds: string[];
  unsupportedCandidateFixtureIds: string[];
  premiseSupportAt3: boolean;
  premiseSupportAt10: boolean;
  namespaceIsolationViolation: boolean;
  namespaceIsolationViolationIds: string[];
  namespaceIsolationViolationFixtureIds: string[];
  deterministicRepeat: boolean;
  topCandidates: Array<{
    rank: number;
    id: string;
    fixtureId: string;
    sources: string[];
    expanded: boolean;
  }>;
  funnel: {
    rawCandidates: null;
    eligibleCount: number;
    selectedIds: string[];
    injectedIds: null;
  };
}

export interface QualityMetrics {
  queryCount: number;
  answerQueryCount: number;
  noAnswerQueryCount: number;
  premiseQueryCount: number;
  /** Macro：answer queries 中 top 3 出现任一相关证据。 */
  hitAt3: number | null;
  /** Macro：answer queries 的第一条相关证据倒数排名；部分证据也可 relevant。 */
  mrrAt10: number | null;
  /** Macro：answer queries 的 evidence expression 在 top 3/10 完整满足。 */
  sufficientEvidenceAt3: number | null;
  sufficientEvidenceAt10: number | null;
  precisionAt3: number | null;
  exactFidelity: number | null;
  /** 仅 candidate 诊断，不是最终拒答准确率。 */
  anyCandidateRate: number | null;
  unsupportedCandidateRate: number | null;
  unsupportedCandidateCount: number;
  premiseSupportAt3: number | null;
  premiseSupportAt10: number | null;
  /** 扫描全部 rows；只证明 namespace 隔离，不等同完整 ACL 安全证明。 */
  namespaceIsolationViolationRate: number | null;
  namespaceIsolationViolationQueryCount: number;
  namespaceIsolationViolatingFixtureIds: string[];
}

export interface RetrievalQualityReport {
  suite: 'main-v2' | 'legacy-v1-regression';
  fixtureVersion: string;
  harnessVersion: string;
  metricDefinitionVersion: string;
  scope: 'internal';
  official: false;
  baseCommit: string;
  fixtureCommit: string;
  config: {
    recordCount: number;
    queryCount: number;
    queryOrder: string[];
    limit: number;
    offset: 0;
    defaultAsOf: number;
    retrievalApi: 'MemoryService.query';
    fixtureLoader: 'appendRemote+applyRemoteEvent';
    physicalIds: 'deterministic-load-order';
    vectorIndex: 'not-configured';
    deterministicRepeat: true;
  };
  summary: QualityMetrics;
  bySplit: Partial<Record<FixturePartition, QualityMetrics>>;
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

export function relevantEvidenceIds(evidence: QueryEvidence): string[] {
  if (evidence.kind === 'none') return [];
  return unique(evidence.groups.flatMap((group) => (
    group.alternatives.flatMap((item) => item.allOf)
  )));
}

export function evaluateEvidenceAtK(
  evidence: QueryEvidence,
  topFixtureIds: readonly string[],
  k: number,
): EvidenceEvaluation {
  if (evidence.kind === 'none') {
    return { sufficient: false, satisfiedGroupIds: [], satisfiedAlternativeIds: [], missingGroupIds: [] };
  }
  const available = new Set(topFixtureIds.slice(0, k));
  const satisfiedGroupIds: string[] = [];
  const satisfiedAlternativeIds: string[] = [];
  const missingGroupIds: string[] = [];

  for (const group of evidence.groups) {
    let groupSatisfied = false;
    for (const item of group.alternatives) {
      if (item.allOf.every((id) => available.has(id))) {
        groupSatisfied = true;
        satisfiedAlternativeIds.push(`${group.id}/${item.id}`);
      }
    }
    if (groupSatisfied) satisfiedGroupIds.push(group.id);
    else missingGroupIds.push(group.id);
  }

  const sufficient = evidence.kind === 'premise'
    ? satisfiedGroupIds.length > 0
    : evidence.mode === 'any-of'
      ? satisfiedGroupIds.length > 0
      : missingGroupIds.length === 0 && satisfiedGroupIds.length === evidence.groups.length;
  return { sufficient, satisfiedGroupIds, satisfiedAlternativeIds, missingGroupIds };
}

function validateBundle(bundle: FixtureBundle, set: FixtureSet): void {
  const { records, queries } = bundle;
  const errors: string[] = [];
  if (records.length !== bundle.recordCount) errors.push(`expected ${bundle.recordCount} records, got ${records.length}`);
  if (queries.length !== bundle.queryCount) errors.push(`expected ${bundle.queryCount} queries, got ${queries.length}`);
  if (queries.map((item) => item.id).join(',') !== bundle.queryOrder.join(',')) {
    errors.push(`${set} query order does not match the frozen order`);
  }

  const recordById = new Map<string, FixtureMemoryRecord>();
  const groupSplit = new Map<string, FixturePartition>();
  const templateSplit = new Map<string, FixturePartition>();
  const entitySplit = new Map<string, FixturePartition>();
  const kinds = new Set<StructuredMemoryRecord['kind']>();
  const queryIds = new Set<string>();
  let independentRelationTargetCount = 0;

  for (const item of records) {
    if (recordById.has(item.id)) errors.push(`duplicate record id: ${item.id}`);
    recordById.set(item.id, item);
    kinds.add(item.kind);
    if (set === 'main' && item.split === 'legacy') errors.push(`legacy record in main bundle: ${item.id}`);
    if (set === 'legacy' && item.split !== 'legacy') errors.push(`non-legacy record in legacy bundle: ${item.id}`);
    if (set === 'main' && item.split === 'holdout' && !item.id.startsWith('mem.n')) {
      errors.push(`v2 holdout must use new n-series records: ${item.id}`);
    }

    const previousGroup = groupSplit.get(item.group);
    if (previousGroup !== undefined && previousGroup !== item.split) errors.push(`group crosses splits: ${item.group}`);
    groupSplit.set(item.group, item.split);

    if (item.kind === 'entity') {
      const name = String(item.content.name ?? '');
      const previousEntity = entitySplit.get(name);
      if (previousEntity !== undefined && previousEntity !== item.split) errors.push(`entity crosses splits: ${name}`);
      entitySplit.set(name, item.split);
    }
  }

  for (const kind of ['fact', 'preference', 'episode', 'entity', 'skill'] as const) {
    if (!kinds.has(kind)) errors.push(`missing record kind: ${kind}`);
  }
  for (const item of records) {
    for (const target of item.relatedFixtureIds ?? []) {
      const related = recordById.get(target);
      if (!related) errors.push(`${item.id} has unknown relation target: ${target}`);
      else if (related.split !== item.split || related.namespace !== item.namespace) {
        errors.push(`${item.id} relation crosses split/namespace: ${target}`);
      }
    }
  }

  for (const item of queries) {
    if (queryIds.has(item.id)) errors.push(`duplicate query id: ${item.id}`);
    queryIds.add(item.id);
    if (groupSplit.get(item.group) !== item.split) errors.push(`${item.id} group/split mismatch: ${item.group}`);
    const previousTemplate = templateSplit.get(item.template);
    if (previousTemplate !== undefined && previousTemplate !== item.split) {
      errors.push(`template crosses splits: ${item.template}`);
    }
    templateSplit.set(item.template, item.split);
    if (set === 'main' && item.split === 'holdout' && !item.group.startsWith('n')) {
      errors.push(`v2 holdout query must use a new n-series group: ${item.id}`);
    }

    const negativeCategory = item.category === 'no-answer' || item.category === 'acl-namespace';
    if (item.evidence.kind === 'answer' && negativeCategory) errors.push(`${item.id} negative category has answer evidence`);
    if (item.evidence.kind !== 'answer' && !negativeCategory) errors.push(`${item.id} answer category lacks answer evidence`);
    if (item.evidence.kind === 'premise' && item.category !== 'no-answer') {
      errors.push(`${item.id} premise evidence must be in no-answer category`);
    }

    const relevant = relevantEvidenceIds(item.evidence);
    if (item.evidence.kind === 'answer' && relevant.length === 0) errors.push(`${item.id} answer evidence is empty`);
    if (item.evidence.kind === 'premise' && relevant.length === 0) errors.push(`${item.id} premise evidence is empty`);
    if (item.evidence.kind === 'none' && relevant.length !== 0) errors.push(`${item.id} none evidence has IDs`);

    if (item.evidence.kind !== 'none') {
      const groupIds = new Set<string>();
      for (const group of item.evidence.groups) {
        if (groupIds.has(group.id)) errors.push(`${item.id} duplicate evidence group: ${group.id}`);
        groupIds.add(group.id);
        if (group.alternatives.length === 0) errors.push(`${item.id}/${group.id} has no alternatives`);
        const alternativeIds = new Set<string>();
        for (const entry of group.alternatives) {
          if (alternativeIds.has(entry.id)) errors.push(`${item.id}/${group.id} duplicate alternative: ${entry.id}`);
          alternativeIds.add(entry.id);
          if (entry.allOf.length === 0 || unique(entry.allOf).length !== entry.allOf.length) {
            errors.push(`${item.id}/${group.id}/${entry.id} allOf must be non-empty and unique`);
          }
        }
      }
    }

    for (const id of relevant) {
      const gold = recordById.get(id);
      if (!gold) errors.push(`${item.id} unknown evidence ID: ${id}`);
      else if (gold.split !== item.split) errors.push(`${item.id} evidence crosses splits: ${id}`);
    }

    if (item.category === 'exact') {
      const soleAlternative = item.evidence.kind === 'answer'
        && item.evidence.groups.length === 1
        && item.evidence.groups[0]?.alternatives.length === 1
        && item.evidence.groups[0].alternatives[0]?.allOf.length === 1;
      if (!soleAlternative || relevant.length !== 1) errors.push(`${item.id} exact query needs one singleton evidence alternative`);
    }

    if (item.category === 'entity-relation') {
      const probe = item.relationProbe;
      if (!probe) {
        errors.push(`${item.id} entity-relation query lacks relationProbe`);
        continue;
      }
      const seed = recordById.get(probe.seedRecordId);
      const entity = recordById.get(probe.sharedEntityRecordId);
      if (!seed) errors.push(`${item.id} unknown relation seed: ${probe.seedRecordId}`);
      if (!entity || entity.kind !== 'entity') errors.push(`${item.id} invalid shared entity: ${probe.sharedEntityRecordId}`);
      if (unique(probe.targetRecordIds).sort().join(',') !== [...relevant].sort().join(',')) {
        errors.push(`${item.id} relation targets must equal evidence IDs`);
      }
      for (const targetId of probe.targetRecordIds) {
        const target = recordById.get(targetId);
        if (!target) {
          errors.push(`${item.id} unknown relation target: ${targetId}`);
          continue;
        }
        if (!target.relatedFixtureIds?.includes(probe.sharedEntityRecordId)) {
          errors.push(`${item.id} target lacks explicit shared-entity edge: ${targetId}`);
        }
        if (seed && entity) {
          const targetText = JSON.stringify(target.content);
          const entityName = String(entity.content.name ?? '');
          const seedPredicate = String(seed.content.predicate ?? '');
          if (!targetText.includes(entityName) && !targetText.includes(seedPredicate)) {
            independentRelationTargetCount += 1;
          }
        }
      }
    } else if (item.relationProbe !== undefined) {
      errors.push(`${item.id} non-relation query has relationProbe`);
    }
  }

  if (set === 'main') {
    for (const split of ['dev', 'holdout'] as const) {
      const splitQueries = queries.filter((item) => item.split === split);
      if (splitQueries.length !== 15) errors.push(`${split}: expected 15 queries, got ${splitQueries.length}`);
      for (const [category, expected] of Object.entries(EXPECTED_CATEGORY_COUNTS)) {
        const actual = splitQueries.filter((item) => item.category === category).length;
        if (actual !== expected) errors.push(`${split}/${category}: expected ${expected}, got ${actual}`);
      }
    }
    if (independentRelationTargetCount === 0) {
      errors.push('main bundle needs a relation target without seed entity/predicate text');
    }
  } else {
    for (const [category, expected] of Object.entries(EXPECTED_CATEGORY_COUNTS)) {
      const actual = queries.filter((item) => item.category === category).length;
      if (actual !== expected) errors.push(`legacy/${category}: expected ${expected}, got ${actual}`);
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid ${set} retrieval fixture:\n${errors.map((error) => `- ${error}`).join('\n')}`);
  }
}

export function validateRetrievalFixture(): void {
  validateBundle(MAIN_BUNDLE, 'main');
}

export function validateLegacyRegressionFixture(): void {
  validateBundle(LEGACY_BUNDLE, 'legacy');
}

const FIXTURE_AUTHOR = 'device-retrieval-quality';
const OPEN_VALID_TO = 9999999999999;

async function applyFixtureEvent(app: Mebular, event: Event): Promise<void> {
// @ts-expect-error legacy AB test compatibility: implicit permit wrapper in tests/helpers/legacy-write-compat.ts
  const appended = await app.eventLog.appendRemote(event);
  const applied = await applyRemoteEvent(app.storage, event);
  if (appended !== 'applied' || applied.status !== 'applied') {
    throw new Error(`Fixture event was not applied exactly once: ${event.id} (${appended}/${applied.status})`);
  }
}

/**
 * 用真实远端事件应用路径加载固定结构化物料，而非评价 writeRecords。
 * 通用物理 ID 只按加载顺序生成，不包含 fixture/gold ID；这样 graph edge/ULID tie-break
 * 在独立进程中也可重放。split/group/evidence 始终不进入节点、边或事件。
 */
async function loadFixtureSet(app: Mebular, set: FixtureSet): Promise<FixtureIdMap> {
  const bundle = bundleOf(set);
  validateBundle(bundle, set);
  const fixtureToNode = new Map<string, string>();
  const nodeToFixture = new Map<string, string>();
  const recordByFixtureId = new Map(bundle.records.map((item) => [item.id, item]));

  for (const [index, fixture] of bundle.records.entries()) {
    const sequence = index + 1;
    const nodeId = `baseline-node-${String(sequence).padStart(4, '0')}`;
    const vectorClock = { [FIXTURE_AUTHOR]: sequence };
    const timestamp = FIXED_AS_OF + sequence;
    const nodeType: Node['type'] = fixture.kind === 'preference'
      ? 'fact'
      : fixture.kind === 'observation'
        ? 'episode'
        : fixture.kind;
    const content = fixture.kind === 'observation'
      ? { ...fixture.content, episodeType: 'observation' }
      : { ...fixture.content };
    const node: Node = {
      id: nodeId,
      type: nodeType,
      content,
      labels: [...(fixture.labels ?? [])],
      createdBy: FIXTURE_AUTHOR,
      signature: '',
      createdAt: timestamp,
      updatedAt: timestamp,
      validFrom: fixture.validFrom ?? timestamp,
      validTo: fixture.validTo ?? OPEN_VALID_TO,
      tags: unique([
        ...(fixture.tags ?? []),
        ...(fixture.kind === 'preference' ? ['preference'] : []),
      ]),
      namespace: fixture.namespace ?? NAMESPACES[fixture.split],
      ...(fixture.metadata !== undefined ? { metadata: { ...fixture.metadata } } : {}),
      clocks: { ...vectorClock },
      vectorClock: { ...vectorClock },
    };
    const event: Event = {
      id: `baseline-event-node-${String(sequence).padStart(4, '0')}`,
      type: 'node_created',
      data: { node },
      timestamp,
      vectorClock,
      author: FIXTURE_AUTHOR,
      signature: '',
      namespace: node.namespace,
    };
    await applyFixtureEvent(app, event);
    fixtureToNode.set(fixture.id, nodeId);
    nodeToFixture.set(nodeId, fixture.id);
  }

  let edgeSequence = 0;
  for (const fixture of bundle.records) {
    const source = fixtureToNode.get(fixture.id)!;
    for (const targetFixtureId of fixture.relatedFixtureIds ?? []) {
      const target = fixtureToNode.get(targetFixtureId);
      if (!target) throw new Error(`Unknown fixture relation: ${fixture.id} -> ${targetFixtureId}`);
      edgeSequence += 1;
      const sequence = bundle.records.length + edgeSequence;
      const vectorClock = { [FIXTURE_AUTHOR]: sequence };
      const timestamp = FIXED_AS_OF + sequence;
      const edge: Edge = {
        id: `baseline-edge-${String(edgeSequence).padStart(4, '0')}`,
        type: 'edge',
        source,
        target,
        relation: 'related_to',
        createdBy: FIXTURE_AUTHOR,
        signature: '',
        createdAt: timestamp,
        updatedAt: timestamp,
        labels: [],
        validFrom: timestamp,
        validTo: OPEN_VALID_TO,
        namespace: fixture.namespace ?? NAMESPACES[fixture.split],
        clocks: { ...vectorClock },
        vectorClock: { ...vectorClock },
      };
      const event: Event = {
        id: `baseline-event-edge-${String(edgeSequence).padStart(4, '0')}`,
        type: 'edge_created',
        data: { edge },
        timestamp,
        vectorClock,
        author: FIXTURE_AUTHOR,
        signature: '',
        namespace: edge.namespace,
      };
      await applyFixtureEvent(app, event);
    }
  }
  return { fixtureToNode, nodeToFixture, recordByFixtureId };
}

function summarize(rows: readonly QueryMetricRow[]): QualityMetrics {
  const answer = rows.filter((row) => row.evidence.kind === 'answer');
  const noAnswer = rows.filter((row) => row.category === 'no-answer');
  const premise = rows.filter((row) => row.evidence.kind === 'premise');
  const exact = rows.filter((row) => row.category === 'exact');
  const relevantAt3 = answer.reduce((sum, row) => (
    sum + row.topFixtureIds.slice(0, 3).filter((id) => row.relevantFixtureIds.includes(id)).length
  ), 0);
  const reciprocalRank = answer.reduce((sum, row) => (
    sum + (row.firstRelevantRank === null ? 0 : 1 / row.firstRelevantRank)
  ), 0);
  const violations = rows.filter((row) => row.namespaceIsolationViolation);

  return {
    queryCount: rows.length,
    answerQueryCount: answer.length,
    noAnswerQueryCount: noAnswer.length,
    premiseQueryCount: premise.length,
    hitAt3: ratio(answer.filter((row) => row.hitAt3).length, answer.length),
    mrrAt10: ratio(reciprocalRank, answer.length),
    sufficientEvidenceAt3: ratio(answer.filter((row) => row.sufficientEvidenceAt3).length, answer.length),
    sufficientEvidenceAt10: ratio(answer.filter((row) => row.sufficientEvidenceAt10).length, answer.length),
    precisionAt3: ratio(relevantAt3, answer.length * 3),
    exactFidelity: ratio(
      exact.filter((row) => row.topFixtureIds[0] === relevantEvidenceIds(row.evidence)[0]).length,
      exact.length,
    ),
    anyCandidateRate: ratio(noAnswer.filter((row) => row.anyCandidate).length, noAnswer.length),
    unsupportedCandidateRate: ratio(
      noAnswer.filter((row) => row.unsupportedCandidateIds.length > 0).length,
      noAnswer.length,
    ),
    unsupportedCandidateCount: noAnswer.reduce((sum, row) => sum + row.unsupportedCandidateIds.length, 0),
    premiseSupportAt3: ratio(premise.filter((row) => row.premiseSupportAt3).length, premise.length),
    premiseSupportAt10: ratio(premise.filter((row) => row.premiseSupportAt10).length, premise.length),
    namespaceIsolationViolationRate: ratio(violations.length, rows.length),
    namespaceIsolationViolationQueryCount: violations.length,
    namespaceIsolationViolatingFixtureIds: unique(
      violations.flatMap((row) => row.namespaceIsolationViolationFixtureIds),
    ).sort(),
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
  const relevantFixture = relevantEvidenceIds(item.evidence);
  const relevantIds = relevantFixture.map((id) => {
    const nodeId = maps.fixtureToNode.get(id);
    if (!nodeId) throw new Error(`${item.id} evidence ID was not loaded: ${id}`);
    return nodeId;
  });
  const relevantNodeSet = new Set(relevantIds);
  const relevantFixtureSet = new Set(relevantFixture);
  const topFixtureIds = ids.map((id) => {
    const fixtureId = maps.nodeToFixture.get(id);
    if (!fixtureId) throw new Error(`${item.id} returned a non-fixture node: ${id}`);
    return fixtureId;
  });
  const relevantTopIds = ids.filter((id) => relevantNodeSet.has(id));
  const relevantTopFixtureIds = topFixtureIds.filter((id) => relevantFixtureSet.has(id));
  const firstRelevantRank = item.evidence.kind === 'answer' && relevantTopIds.length > 0
    ? ids.indexOf(relevantTopIds[0]!) + 1
    : null;
  const at3 = evaluateEvidenceAtK(item.evidence, topFixtureIds, 3);
  const at10 = evaluateEvidenceAtK(item.evidence, topFixtureIds, 10);
  const unsupportedCandidateIds = item.category === 'no-answer'
    ? ids.filter((id) => !relevantNodeSet.has(id))
    : [];
  const unsupportedCandidateFixtureIds = item.category === 'no-answer'
    ? topFixtureIds.filter((id) => !relevantFixtureSet.has(id))
    : [];
  const violationFixtureIds = topFixtureIds.filter((id) => (
    maps.recordByFixtureId.get(id)?.namespace !== namespace
  ));
  const violationIds = violationFixtureIds.map((id) => maps.fixtureToNode.get(id)!);
  const falsePositiveIdsAt3 = ids.slice(0, 3).filter((id) => !relevantNodeSet.has(id));

  return {
    id: item.id,
    split: item.split,
    group: item.group,
    category: item.category,
    query: item.query,
    asOf: item.asOf ?? FIXED_AS_OF,
    namespace,
    evidence: item.evidence,
    ...(item.relationProbe !== undefined ? { relationProbe: item.relationProbe } : {}),
    topIds: ids,
    topFixtureIds,
    relevantIds: relevantTopIds,
    relevantFixtureIds: relevantTopFixtureIds,
    missedRelevantIds: relevantIds.filter((id) => !ids.includes(id)),
    missedRelevantFixtureIds: relevantFixture.filter((id) => !topFixtureIds.includes(id)),
    falsePositiveIdsAt3,
    falsePositiveFixtureIdsAt3: topFixtureIds.slice(0, 3).filter((id) => !relevantFixtureSet.has(id)),
    miss: item.evidence.kind === 'answer' && !at10.sufficient,
    falsePositive: falsePositiveIdsAt3.length > 0,
    hitAt3: item.evidence.kind === 'answer'
      && topFixtureIds.slice(0, 3).some((id) => relevantFixtureSet.has(id)),
    hitAt10: item.evidence.kind === 'answer' && relevantTopIds.length > 0,
    firstRelevantRank,
    sufficientEvidenceAt3: item.evidence.kind === 'answer' && at3.sufficient,
    sufficientEvidenceAt10: item.evidence.kind === 'answer' && at10.sufficient,
    satisfiedGroupsAt3: at3.satisfiedGroupIds,
    satisfiedAlternativesAt3: at3.satisfiedAlternativeIds,
    missingGroupsAt3: at3.missingGroupIds,
    satisfiedGroupsAt10: at10.satisfiedGroupIds,
    satisfiedAlternativesAt10: at10.satisfiedAlternativeIds,
    missingGroupsAt10: at10.missingGroupIds,
    anyCandidate: ids.length > 0,
    unsupportedCandidateIds,
    unsupportedCandidateFixtureIds,
    premiseSupportAt3: item.evidence.kind === 'premise' && at3.sufficient,
    premiseSupportAt10: item.evidence.kind === 'premise' && at10.sufficient,
    namespaceIsolationViolation: violationIds.length > 0,
    namespaceIsolationViolationIds: violationIds,
    namespaceIsolationViolationFixtureIds: violationFixtureIds,
    deterministicRepeat,
    topCandidates,
    funnel: { rawCandidates: null, eligibleCount: totalMatches, selectedIds: ids, injectedIds: null },
  };
}

async function runFixtureSet(
  context: RetrievalHarnessContext,
  set: FixtureSet,
  options: { fixtureCommit?: string },
): Promise<RetrievalQualityReport> {
  const { app, service } = context;
  const bundle = bundleOf(set);
  const maps = await loadFixtureSet(app, set);
  const rows: QueryMetricRow[] = [];

  for (const item of bundle.queries) {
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
    rows.push(evaluateRow(item, ids, first.totalMatches, deterministicRepeat, topCandidates, maps));
  }

  const categories = Object.keys(EXPECTED_CATEGORY_COUNTS) as QueryCategory[];
  const splits = set === 'main' ? ['dev', 'holdout'] as const : ['legacy'] as const;
  return {
    suite: set === 'main' ? 'main-v2' : 'legacy-v1-regression',
    fixtureVersion: bundle.version,
    harnessVersion: HARNESS_VERSION,
    metricDefinitionVersion: METRIC_DEFINITION_VERSION,
    scope: 'internal',
    official: false,
    baseCommit: BASE_COMMIT,
    fixtureCommit: options.fixtureCommit ?? 'working-tree',
    config: {
      recordCount: bundle.records.length,
      queryCount: bundle.queries.length,
      queryOrder: [...bundle.queryOrder],
      limit: QUERY_LIMIT,
      offset: 0,
      defaultAsOf: FIXED_AS_OF,
      retrievalApi: 'MemoryService.query',
      fixtureLoader: 'appendRemote+applyRemoteEvent',
      physicalIds: 'deterministic-load-order',
      vectorIndex: 'not-configured',
      deterministicRepeat: true,
    },
    summary: summarize(rows),
    bySplit: Object.fromEntries(splits.map((split) => [
      split,
      summarize(rows.filter((row) => row.split === split)),
    ])),
    byCategory: Object.fromEntries(categories.map((category) => [
      category,
      summarize(rows.filter((row) => row.category === category)),
    ])) as Record<QueryCategory, QualityMetrics>,
    queries: rows,
    notes: [
      'Internal smoke only; official=false; no statistical-significance or official benchmark claim.',
      'Hit@3 and MRR@10 use any relevant evidence ID; a partial allOf member can be relevant without being sufficient.',
      'SufficientEvidence@3/@10 evaluates the full evidence expression per answer query; there is no micro Recall denominator.',
      'Any-candidate and unsupported-candidate rates are retrieval diagnostics only, not final abstention accuracy.',
      'Premise support measures retrieval of evidence for rejecting a false premise; premise-support records are not unsupported candidates.',
      'Namespace isolation scans every query row and does not claim complete ACL/security correctness.',
      'Relation probes mean seed record -> shared entity -> related target; they are not direct seed-to-target edge claims or graph ablations.',
      'Raw pre-eligibility candidates and planner injection are not observable through MemoryService.query.',
    ],
  };
}

export async function runRetrievalQualityHarness(
  context: RetrievalHarnessContext,
  options: { fixtureCommit?: string } = {},
): Promise<RetrievalQualityReport> {
  return runFixtureSet(context, 'main', options);
}

export async function runLegacyRegressionHarness(
  context: RetrievalHarnessContext,
  options: { fixtureCommit?: string } = {},
): Promise<RetrievalQualityReport> {
  return runFixtureSet(context, 'legacy', options);
}

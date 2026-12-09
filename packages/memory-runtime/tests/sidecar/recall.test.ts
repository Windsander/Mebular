// W4b 碎片化召回：gist/detail、沉默、预算、跨 Agent、Raw、stale、冲突、
// anchor 去重、trace/feedback。使用 fake capability server，不启动真实 MCP/core。

import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilityClient } from '../../src/sidecar/capability-client.js';
import { defaultSidecarConfig, type SidecarConfig } from '../../src/sidecar/config.js';
import { defaultSidecarPolicy, type SidecarPolicy } from '../../src/sidecar/domains.js';
import { SidecarLocalLayer } from '../../src/sidecar/local-layer.js';
import { LifecycleGate } from '../../src/sidecar/lifecycle-gate.js';
import { RecallService, type RecallServiceOptions } from '../../src/sidecar/recall.js';
import { startFakeCapability, type FakeCapabilityServer, type FakeCompact, type FakeMemoryRecord } from './fake-capability.js';

const NOW = 1_760_000_000_000;

interface Harness {
  home: string;
  local: SidecarLocalLayer;
  fake: FakeCapabilityServer;
  service: RecallService;
  config: SidecarConfig;
}

const harnesses: Harness[] = [];

function record(partial: Partial<FakeMemoryRecord> & Pick<FakeMemoryRecord, 'id' | 'type' | 'domain'>): FakeMemoryRecord {
  return {
    ownerType: partial.domain === 'user' ? 'user' : partial.domain.startsWith('agent:') ? 'agent' : 'other',
    ownerId: partial.domain === 'user' ? 'u_test' : partial.domain.startsWith('agent:') ? partial.domain.slice(6) : partial.domain,
    namespace: partial.domain,
    provenance: {
      source: 'runtime',
      writerType: 'agent',
      writerId: 'opencode',
      extractor: 'heuristic',
      model: null,
      version: '0.3.0',
      deviceId: 'device-local',
      hostId: 'h_test',
      threadId: 'th_recall',
      agentId: 'opencode',
      agentName: 'OpenCode',
      confirmation: 'none',
      at: NOW - 86_400_000,
    },
    content: {},
    tags: [],
    validFrom: NOW - 86_400_000,
    validTo: null,
    createdAt: NOW - 86_400_000,
    updatedAt: NOW - 86_400_000,
    detailAvailable: true,
    legacy: false,
    score: 0.9,
    why: 'vector+keyword',
    ...partial,
  };
}

async function setup(options: {
  records?: FakeMemoryRecord[];
  compacts?: FakeCompact[];
  policy?: SidecarPolicy;
  inference?: any;
  lifecycle?: any;
  mutateConfig?: (config: SidecarConfig) => void;
  checkpointSource?: RecallServiceOptions['checkpointSource'];
  selfSource?: RecallServiceOptions['selfSource'];
  filterQuery?: boolean;
  queryMatch?: 'terms' | 'substring';
  filterQueryPaths?: Array<'query' | 'search' | 'history' | 'skills'>;
  recordsByPath?: Partial<Record<'query' | 'search' | 'history', FakeMemoryRecord[]>>;
} = {}): Promise<Harness> {
  const home = await mkdtemp(join(tmpdir(), 'mebular-recall-'));
  const local = new SidecarLocalLayer({ root: join(home, 'memory-runtime'), now: () => NOW });
  await local.init();
  const fake = await startFakeCapability({
    now: () => NOW,
    filterQuery: options.filterQuery,
    queryMatch: options.queryMatch,
    filterQueryPaths: options.filterQueryPaths,
    ...(options.recordsByPath ? { recordsByPath: options.recordsByPath } : {}),
  });
  fake.setRecords(options.records ?? []);
  fake.setCompacts(options.compacts ?? []);
  const client = new CapabilityClient({ baseUrl: fake.baseUrl, token: 'cap-token', retries: 0, retryDelayMs: 0 });
  const config = defaultSidecarConfig();
  config.http.port = 0;
  // 这些用例验证召回/组装机制，不验证介入策略；缺失 source 保持 0.3 baseline/off。
  config.model.sourcePresent = false;
  options.mutateConfig?.(config);
  const service = new RecallService({
    config,
    local,
    client,
    identity: { cloudId: 'cl_test', profileId: 'default', hostId: 'h_test', deviceId: 'device-local' },
    policy: options.policy ?? defaultSidecarPolicy(),
    checkpointSource: options.checkpointSource ?? null,
    selfSource: options.selfSource ?? null,
    ...(options.inference ? { inference: options.inference } : {}),
    ...(options.lifecycle ? { lifecycle: options.lifecycle } : {}),
    now: () => NOW,
  });
  const harness = { home, local, fake, service, config };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.fake.close();
    await rm(harness.home, { recursive: true, force: true });
  }
});

function policyAllowingHermes(): SidecarPolicy {
  return {
    schema: 1,
    agents: {
      opencode: {
        readDomains: ['user', 'default', 'agent:opencode', 'agent:hermes', 'task:*'],
        writeDomains: ['user', 'default', 'agent:opencode', 'task:*', 'shared'],
        userWriteConfirmation: true,
      },
    },
  };
}

function preferenceRecord(): FakeMemoryRecord {
  return record({
    id: '01JPREF0001',
    type: 'fact',
    kind: 'preference',
    domain: 'user',
    ownerType: 'user',
    ownerId: 'u_test',
    content: { entity: 'user', preferenceType: 'theme', value: 'dark', confidence: 0.92 },
    text: '用户偏好：theme=dark',
    tags: ['preference'],
    provenance: {
      source: 'runtime',
      writerType: 'agent',
      writerId: 'opencode',
      extractor: 'host',
      model: 'host-provided',
      version: '0.3.0',
      deviceId: 'device-local',
      hostId: 'h_test',
      threadId: 'th_recall',
      agentId: 'opencode',
      agentName: 'OpenCode',
      confirmation: 'explicit',
      at: NOW - 86_400_000,
    },
  });
}

function freshFactRecord(): FakeMemoryRecord {
  return record({
    id: '01JFRESH0001',
    type: 'fact',
    kind: 'fact',
    domain: 'user',
    content: { subject: 'user', predicate: 'theme', object: 'fresh' },
    text: '用户偏好：深色主题 新鲜候选',
    score: 0.5,
  });
}

function conflictPreferenceRecord(
  id: string,
  value: string,
  score: number,
): FakeMemoryRecord {
  return record({
    id,
    type: 'fact',
    kind: 'preference',
    domain: 'user',
    content: { entity: 'user', preferenceType: 'theme', value, confidence: 0.9 },
    text: `用户偏好：深色主题 ${value}`,
    score,
  });
}

function heuristicConfig(minConfidence = 0.55): (config: SidecarConfig) => void {
  return (config) => {
    config.model.source = 'heuristic';
    config.model.sourcePresent = true;
    config.intervention = {
      ...config.intervention,
      minConfidence,
      maxSilentStreak: 99,
      explorationRate: 0,
    };
  };
}

function candidateGateConfig(
  overrides: Partial<SidecarConfig['recall']['candidateQualityGate']>,
): (config: SidecarConfig) => void {
  return (config) => {
    config.recall.candidateQualityGate = {
      ...config.recall.candidateQualityGate,
      ...overrides,
    };
  };
}

describe('RecallService', () => {
  it('W1-A lexical score 只作事实：默认 relevance/final/选路与无 score 基线一致', async () => {
    const lexicalOnly = record({
      id: '01JLEX0001',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'user', predicate: 'theme', object: 'lexical score fact' },
      text: 'unrelated text alpha',
      score: 0.99,
      why: 'keyword',
      retrievalProvenance: {
        sources: ['lexical'],
        reasons: ['lexical:score=9.5 coverage=1'],
        relevanceKind: 'lexical',
      },
    });
    const legacy = record({
      id: '01JLEG0001',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'user', predicate: 'theme', object: 'legacy score fact' },
      text: 'unrelated text beta',
      score: 0.5,
    });
    const withLexicalScore = await setup({ records: [lexicalOnly, legacy] });
    // 同一条记录去掉 W1-A 新增的 lexical score，模拟改动前的输入形状。
    const withoutLexicalScore = await setup({
      records: [{ ...lexicalOnly, score: undefined }, legacy],
    });
    const request = {
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'lexical probe request',
    };
    const after = await withLexicalScore.service.handleRecall(request);
    const before = await withoutLexicalScore.service.handleRecall(request);

    // fragment.id 是运行时随机 shortId；同分时排序会按随机 id 变化。这里比较
    // “选中集合 + 同一 source 的 final/relevance”，而不是跨两次 setup 的展示顺序。
    const bySource = (response: typeof after): Map<string, typeof response.data.fragments[number]['score']> => (
      new Map(response.data.fragments.map((fragment) => [fragment.sourceIds[0] ?? '', fragment.score]))
    );
    const afterBySource = bySource(after);
    const beforeBySource = bySource(before);
    // 默认选路/排序、final 与 relevance 必须与“core 尚未输出 lexical relevance”的
    // 基线逐项一致；新增 score 只能作为事实字段，不能改变默认行为。
    expect([...afterBySource.keys()].sort()).toEqual([...beforeBySource.keys()].sort());
    for (const [sourceId, afterScore] of afterBySource) {
      const beforeScore = beforeBySource.get(sourceId)!;
      expect(afterScore.final).toBe(beforeScore.final);
      expect(afterScore.relevance).toBe(beforeScore.relevance);
    }

    const lexicalFragment = after.data.fragments.find(
      (fragment) => fragment.sourceIds.includes('01JLEX0001'),
    )!;
    expect(lexicalFragment.score.lexicalRelevance).toBe(0.99);
    expect(lexicalFragment.score.retrievalSources).toEqual(['lexical']);
    expect(lexicalFragment.score.relevanceKind).toBe('lexical');
    // lexical-only score 不进入默认 relevance：仍等于 channel prior floor。
    expect(lexicalFragment.score.relevance).toBe(
      before.data.fragments.find((fragment) => fragment.sourceIds.includes('01JLEX0001'))!
        .score.relevance,
    );
  });

  it('W1-A vector provenance 保持旧行为：record.score 仍进入默认 relevance', async () => {
    const vectorRecord = record({
      id: '01JVEC0001',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'user', predicate: 'theme', object: 'vector score fact' },
      text: 'unrelated text gamma',
      score: 0.99,
      retrievalProvenance: { sources: ['vector'], reasons: ['vector:similarity=0.990000'] },
    });
    const { service } = await setup({ records: [vectorRecord] });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'lexical probe request',
    });
    const fragment = response.data.fragments[0]!;
    expect(fragment.score.relevance).toBe(0.99);
    expect(fragment.score.retrievalSources).toEqual(['vector']);
    expect(fragment.score.lexicalRelevance).toBeUndefined();
  });

  it('W1-A rrf provenance 保持旧行为：lexical-only source 的融合分仍进入默认 relevance', async () => {
    const rrfRecord = record({
      id: '01JRRF0001',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'user', predicate: 'theme', object: 'rrf score fact' },
      text: 'unrelated text delta',
      score: 0.88,
      retrievalProvenance: {
        sources: ['lexical'],
        reasons: ['lexical:score=4 coverage=1'],
        relevanceKind: 'rrf',
      },
    });
    const { service } = await setup({ records: [rrfRecord] });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'lexical probe request',
    });
    const fragment = response.data.fragments[0]!;
    expect(fragment.score.relevance).toBe(0.88);
    expect(fragment.score.relevanceKind).toBe('rrf');
    expect(fragment.score.lexicalRelevance).toBeUndefined();
  });

  it('W1-A mixed lexical+vector provenance 回退旧公式：recordScore 仍进入 relevance', async () => {
    const mixedRecord = record({
      id: '01JMIX0001',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'user', predicate: 'theme', object: 'mixed score fact' },
      text: 'unrelated text mixed',
      score: 0.97,
      retrievalProvenance: {
        sources: ['lexical', 'vector'],
        reasons: ['lexical:score=9 coverage=1', 'vector:similarity=0.970000'],
        relevanceKind: 'lexical',
      },
    });
    const { service } = await setup({ records: [mixedRecord] });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'lexical probe request',
    });
    const fragment = response.data.fragments[0]!;
    expect(fragment.score.relevance).toBe(0.97);
    expect(fragment.score.retrievalSources).toEqual(['lexical', 'vector']);
    expect(fragment.score.relevanceKind).toBe('lexical');
    expect(fragment.score.lexicalRelevance).toBeUndefined();
  });

  it('W1-A provenance.sources 缺失时回退旧公式，不信任孤立 relevanceKind', async () => {
    const missingSourcesRecord = record({
      id: '01JNOSRC0001',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'user', predicate: 'theme', object: 'missing sources fact' },
      text: 'unrelated text missing sources',
      score: 0.76,
      retrievalProvenance: {
        reasons: ['lexical:score=7 coverage=1'],
        relevanceKind: 'lexical',
      },
    });
    const { service } = await setup({ records: [missingSourcesRecord] });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'lexical probe request',
    });
    const fragment = response.data.fragments[0]!;
    expect(fragment.score.relevance).toBe(0.76);
    expect(fragment.score.retrievalSources).toBeUndefined();
    expect(fragment.score.lexicalRelevance).toBeUndefined();
  });

  it('W1-A relevanceKind=lexical 但来源含 vector 时回退旧公式', async () => {
    const vectorMixedRecord = record({
      id: '01JVECMIX0001',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'user', predicate: 'theme', object: 'vector mixed fact' },
      text: 'unrelated text vector mixed',
      score: 0.93,
      retrievalProvenance: {
        sources: ['vector'],
        reasons: ['vector:similarity=0.930000'],
        relevanceKind: 'lexical',
      },
    });
    const { service } = await setup({ records: [vectorMixedRecord] });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'lexical probe request',
    });
    const fragment = response.data.fragments[0]!;
    expect(fragment.score.relevance).toBe(0.93);
    expect(fragment.score.retrievalSources).toEqual(['vector']);
    expect(fragment.score.lexicalRelevance).toBeUndefined();
  });

  it('W1-B query+search 同 ID：合并 graph/lexical 事实，默认 selected/final 不变', async () => {
    const id = '01JMERGE0001';
    const graphOnly = record({
      id,
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'merge', predicate: 'status', object: 'graph only alpha' },
      text: 'merge graph only alpha',
      score: undefined,
      why: 'graph',
      retrievalProvenance: {
        sources: ['graph'],
        reasons: ['graph:entity:hop1'],
        expanded: true,
      },
    });
    const searchDirect = record({
      ...graphOnly,
      score: 0.91,
      why: 'keyword',
      retrievalProvenance: {
        sources: ['lexical'],
        reasons: ['lexical:search hit score=7.2 coverage=1'],
        relevanceKind: 'lexical',
      },
    });
    // A：同一 ID 同时来自 query（graph-only）与 search（lexical direct）。
    const merged = await setup({ recordsByPath: { query: [graphOnly], search: [searchDirect] } });
    // B：完全相同的 query 记录，但 search 没有重复项（合并前基线）。
    const baseline = await setup({ recordsByPath: { query: [graphOnly], search: [] } });
    const request = { agentId: 'opencode', threadId: 'th_recall', query: 'merge alpha probe' };
    const withMerge = await merged.service.handleRecall(request);
    const withoutMerge = await baseline.service.handleRecall(request);

    const scoreBySource = (
      response: typeof withMerge,
    ): Map<string, typeof response.data.fragments[number]['score']> => new Map(
      response.data.fragments.map((fragment) => [fragment.sourceIds[0] ?? '', fragment.score]),
    );
    const mergedScores = scoreBySource(withMerge);
    const baselineScores = scoreBySource(withoutMerge);
    // 默认 selected source 集合与注入数量不变。
    expect([...mergedScores.keys()].sort()).toEqual([...baselineScores.keys()].sort());
    expect(withMerge.data.fragments).toHaveLength(withoutMerge.data.fragments.length);
    for (const [sourceId, score] of mergedScores) {
      const base = baselineScores.get(sourceId)!;
      expect(score.final).toBe(base.final);
      expect(score.relevance).toBe(base.relevance);
    }

    const fragment = withMerge.data.fragments.find((entry) => entry.sourceIds.includes(id))!;
    const baseFragment = withoutMerge.data.fragments.find((entry) => entry.sourceIds.includes(id))!;
    // 只新增 provenance 事实：两路 sources/reasons/expanded 都在。
    expect(fragment.score.retrievalSources).toEqual(['graph', 'lexical']);
    expect(fragment.score.retrievalReasons).toEqual(expect.arrayContaining([
      'graph:entity:hop1',
      'lexical:search hit score=7.2 coverage=1',
    ]));
    expect(fragment.score.retrievalExpanded).toBe(true);
    expect(fragment.score.retrievalChannels).toEqual([
      expect.objectContaining({
        channel: 'query',
        sources: ['graph'],
        reasons: ['graph:entity:hop1'],
        expanded: true,
      }),
      expect.objectContaining({
        channel: 'search',
        sources: ['lexical'],
        reasons: ['lexical:search hit score=7.2 coverage=1'],
        relevanceKind: 'lexical',
        relevance: 0.91,
      }),
    ]);
    // search 的真实 lexical 分只作为逐通道事实保留在 retrievalChannels；
    // 选中通道是 graph-only，顶层 lexicalRelevance 必须缺省，不能提升为 0.91；
    // 默认 relevance/final 仍等于无重复项的基线。
    expect(fragment.score.lexicalRelevance).toBeUndefined();
    expect('lexicalRelevance' in fragment.score).toBe(false);
    expect(fragment.score.relevanceKind).toBeUndefined();
    expect(fragment.score.relevance).toBe(baseFragment.score.relevance);
    expect(fragment.score.final).toBe(baseFragment.score.final);

    // 没有合并的记录不补合并字段（缺失就是缺失）。
    expect(baseFragment.score.retrievalChannels).toBeUndefined();
    expect(baseFragment.score.retrievalReasons).toBeUndefined();
    expect(baseFragment.score.retrievalExpanded).toBeUndefined();
  });

  it('W1-B selected graph-only + search lexical：顶层无 lexicalRelevance，逐通道保留真实分', async () => {
    const id = '01JGRAPHLEX1';
    const graphOnly = record({
      id,
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'graph', predicate: 'status', object: 'graph only zephyr' },
      text: 'graph only zephyr',
      score: undefined,
      why: 'graph',
      retrievalProvenance: {
        sources: ['graph'],
        reasons: ['graph:entity:hop1'],
        expanded: true,
      },
    });
    const searchLexical = record({
      ...graphOnly,
      score: 0.91,
      why: 'keyword',
      retrievalProvenance: {
        sources: ['lexical'],
        reasons: ['lexical:search hit score=7.2 coverage=1'],
        relevanceKind: 'lexical',
      },
    });
    const { service } = await setup({
      recordsByPath: { query: [graphOnly], search: [searchLexical] },
    });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'unreachable probe request',
    });
    const fragment = response.data.fragments.find((entry) => entry.sourceIds.includes(id))!;

    // 选中通道仍是 query 的 graph-only：默认 relevance 是 channel prior floor，
    // 不能被 search 的 0.91 改写。
    expect(fragment.score.relevance).toBe(0.648);
    expect(fragment.score.relevanceKind).toBeUndefined();
    expect(fragment.score.retrievalSources).toEqual(['graph', 'lexical']);
    // 顶层 lexicalRelevance 只代表被选中通道：graph-only 必须缺省。
    expect(fragment.score.lexicalRelevance).toBeUndefined();
    expect('lexicalRelevance' in fragment.score).toBe(false);
    // 另一通道的真实 lexical 分只保留在 retrievalChannels。
    const byChannel = new Map(
      (fragment.score.retrievalChannels ?? []).map((channel) => [channel.channel, channel]),
    );
    expect(byChannel.get('query')).toMatchObject({ sources: ['graph'], expanded: true });
    expect(byChannel.get('query')?.relevance).toBeUndefined();
    expect(byChannel.get('search')).toMatchObject({
      sources: ['lexical'],
      relevanceKind: 'lexical',
      relevance: 0.91,
    });
  });

  it('W1-B optional channel 缺席时 channel 标签不随 task index 漂移', async () => {
    const id = '01JCHANNEL001';
    const graphOnly = record({
      id,
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'channel', predicate: 'label', object: 'graph only channel probe' },
      text: 'graph only channel probe',
      score: undefined,
      why: 'graph',
      retrievalProvenance: {
        sources: ['graph'],
        reasons: ['graph:entity:hop1'],
        expanded: true,
      },
    });
    const searchLexical = record({
      ...graphOnly,
      score: 0.5,
      retrievalProvenance: {
        sources: ['lexical'],
        reasons: ['lexical:search hit score=4 coverage=1'],
        relevanceKind: 'lexical',
      },
    });

    // A) query+search+compact：history/profile/skills 都不创建 task。
    // 返回的逐通道名称必须仍是 query/search，而不是被 compact 的位置挤错。
    const compactOnly = await setup({
      recordsByPath: { query: [graphOnly], search: [searchLexical] },
    });
    const merged = await compactOnly.service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'unreachable channel probe',
    });
    const fragment = merged.data.fragments.find((entry) => entry.sourceIds.includes(id))!;
    expect(fragment.score.retrievalChannels?.map((channel) => channel.channel)).toEqual([
      'query',
      'search',
    ]);
    expect(merged.data.warnings).not.toEqual(expect.arrayContaining([
      'history_failed',
      'profile_failed',
      'skills_failed',
    ]));

    // B) query+search+profile（history/skills 缺席）且 profile 失败：
    // 告警必须叫 profile_failed；按 index 取名会错报成 history_failed。
    const withProfile = await setup({
      records: [record({
        id: '01JCHANNEL002',
        type: 'fact',
        kind: 'fact',
        domain: 'user',
        content: { subject: 'channel', predicate: 'label', object: 'profile fallback probe' },
        text: 'profile fallback probe',
        score: 0.8,
        retrievalProvenance: {
          sources: ['lexical'],
          reasons: ['lexical:score=5 coverage=1'],
          relevanceKind: 'lexical',
        },
      })],
    });
    withProfile.fake.setPathFailure('profile', {
      status: 503,
      code: 'capability_unavailable',
      retryable: true,
    });
    const failed = await withProfile.service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '偏好 channel profile probe',
    });
    expect(failed.data.warnings).toContain('profile_failed');
    expect(failed.data.warnings).not.toContain('history_failed');
    expect(failed.data.warnings).not.toContain('skills_failed');
    // profile 失败是 failure-open：query 的候选仍正常返回。
    expect(failed.data.fragments).toHaveLength(1);
  });

  it('W1-B strict consumer：旧 core/无 score/graph-only/search-only 不补 0 或假来源', async () => {
    const base = {
      id: '01JSTRICT0001',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'unrelated', predicate: 'status', object: 'carrier text' },
      text: 'unrelated carrier text',
    };
    const legacy = record({ ...base, score: 0.9, why: 'vector+keyword' });
    const noScore = record({
      ...base,
      id: '01JSTRICT0002',
      score: undefined,
      retrievalProvenance: {
        sources: ['lexical'],
        reasons: ['lexical:score=3 coverage=1'],
        relevanceKind: 'lexical',
      },
    });
    const graphOnly = record({
      ...base,
      id: '01JSTRICT0003',
      score: undefined,
      why: 'graph',
      retrievalProvenance: {
        sources: ['graph'],
        reasons: ['graph:entity:hop1'],
        expanded: true,
      },
    });
    const searchDirect = record({
      ...base,
      id: '01JSTRICT0004',
      score: 0.73,
      retrievalProvenance: {
        sources: ['lexical'],
        reasons: ['lexical:search hit score=6 coverage=1'],
        relevanceKind: 'lexical',
      },
    });
    const request = { agentId: 'opencode', threadId: 'th_recall', query: 'lexical probe request' };

    const legacyResponse = await (await setup({ records: [legacy] })).service.handleRecall(request);
    const legacyFragment = legacyResponse.data.fragments[0]!;
    expect(legacyFragment.score.relevance).toBe(0.9);
    expect(legacyFragment.score.retrievalSources).toBeUndefined();
    expect(legacyFragment.score.relevanceKind).toBeUndefined();
    expect(legacyFragment.score.lexicalRelevance).toBeUndefined();

    const noScoreResponse = await (await setup({ records: [noScore] })).service.handleRecall(request);
    const noScoreFragment = noScoreResponse.data.fragments[0]!;
    expect(noScoreFragment.score.relevance).toBe(0.648);
    expect(noScoreFragment.score.retrievalSources).toEqual(['lexical']);
    expect(noScoreFragment.score.relevanceKind).toBe('lexical');
    expect(noScoreFragment.score.lexicalRelevance).toBeUndefined();

    const graphResponse = await (await setup({ records: [graphOnly] })).service.handleRecall(request);
    const graphFragment = graphResponse.data.fragments[0]!;
    expect(graphFragment.score.relevance).toBe(0.648);
    expect(graphFragment.score.retrievalSources).toEqual(['graph']);
    expect(graphFragment.score.relevanceKind).toBeUndefined();
    expect(graphFragment.score.lexicalRelevance).toBeUndefined();

    // search-only：query 通道为空，只能从 search 的 lexical direct 命中取事实。
    const searchOnlyResponse = await (await setup({
      recordsByPath: { query: [], search: [searchDirect] },
    })).service.handleRecall(request);
    const searchFragment = searchOnlyResponse.data.fragments[0]!;
    expect(searchFragment.score.relevance).toBe(0.648);
    expect(searchFragment.score.retrievalSources).toEqual(['lexical']);
    expect(searchFragment.score.relevanceKind).toBe('lexical');
    expect(searchFragment.score.lexicalRelevance).toBe(0.73);
    // 单通路记录没有合并事实，不补空数组/空通道。
    expect(searchFragment.score.retrievalChannels).toBeUndefined();
    expect(searchFragment.score.retrievalReasons).toBeUndefined();
    expect(searchFragment.score.retrievalExpanded).toBeUndefined();
  });

  it('W1-B P2 guard：relevanceKind=lexical + sources=[lexical,graph] 仍按 lexical-only 处理', async () => {
    const guarded = record({
      id: '01JGUARD001',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'unrelated', predicate: 'status', object: 'guard carrier' },
      text: 'unrelated carrier guard',
      score: 0.9,
      retrievalProvenance: {
        sources: ['lexical', 'graph'],
        reasons: ['lexical:score=5 coverage=1', 'graph:entity:hop1'],
        expanded: true,
        relevanceKind: 'lexical',
      },
    });
    // search 只带 lexical，不带 graph；合并后 graph 来源不能丢。
    const searchCopy = record({
      ...guarded,
      retrievalProvenance: {
        sources: ['lexical'],
        reasons: ['lexical:search hit score=4.8 coverage=1'],
        relevanceKind: 'lexical',
      },
    });
    const { service } = await setup({
      recordsByPath: { query: [guarded], search: [searchCopy] },
    });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'lexical probe request',
    });
    const fragment = response.data.fragments[0]!;
    // graph 只追加来源事实，不把 lexical-only 变成 mixed/vector；record.score
    // 仍不进入默认 relevance，但真实 lexical 分作为事实保留。
    expect(fragment.score.relevance).toBe(0.648);
    expect(fragment.score.lexicalRelevance).toBe(0.9);
    expect(fragment.score.retrievalSources).toEqual(['lexical', 'graph']);
    expect(fragment.score.relevanceKind).toBe('lexical');
    expect(fragment.score.retrievalExpanded).toBe(true);
    expect(fragment.score.retrievalReasons).toEqual(expect.arrayContaining([
      'graph:entity:hop1',
      'lexical:search hit score=4.8 coverage=1',
    ]));
    expect(fragment.score.retrievalChannels).toEqual([
      expect.objectContaining({ channel: 'query', sources: ['lexical', 'graph'], expanded: true }),
      expect.objectContaining({ channel: 'search', sources: ['lexical'] }),
    ]);
  });

  it('W1-B2 candidate gate 默认 off：选中集合/final/relevance/注入与 baseline 一致', async () => {
    const records = [
      record({
        id: '01JGATEOFF001',
        type: 'fact',
        kind: 'fact',
        domain: 'user',
        content: { subject: 'gate-off-1', predicate: 'state', object: 'low final' },
        text: 'unrelated carrier low',
        score: 0.2,
      }),
      record({
        id: '01JGATEOFF002',
        type: 'fact',
        kind: 'fact',
        domain: 'user',
        content: { subject: 'gate-off-2', predicate: 'state', object: 'high final' },
        text: 'unrelated carrier high',
        score: 0.99,
      }),
      record({
        id: '01JGATEOFF003',
        type: 'fact',
        kind: 'fact',
        domain: 'user',
        content: { subject: 'gate-off-3', predicate: 'state', object: 'low confidence', confidence: 0.1 },
        text: 'unrelated carrier confidence',
        score: 0.99,
      }),
    ];
    const baseline = await setup({ records });
    // 显式写一组极激进阈值但 enabled=false：默认/关闭路径必须完全不生效。
    const explicitlyOff = await setup({
      records,
      mutateConfig: candidateGateConfig({
        enabled: false,
        minFinal: 0.99,
        minConfidence: 0.99,
        graphOnlyMinFinal: 0.99,
      }),
    });
    const request = { agentId: 'opencode', query: 'unreachable probe request', turnKind: 'human' as const };
    const before = await baseline.service.handleContext(request);
    const after = await explicitlyOff.service.handleContext(request);

    const scoreBySource = (
      response: typeof before,
    ): Map<string, { final: number; relevance: number }> => new Map(
      response.data.fragments.map((fragment) => [
        String(fragment.sourceIds[0]),
        { final: fragment.score.final, relevance: fragment.score.relevance },
      ]),
    );
    const beforeScores = scoreBySource(before);
    const afterScores = scoreBySource(after);
    expect([...afterScores.keys()].sort()).toEqual([...beforeScores.keys()].sort());
    for (const [sourceId, score] of afterScores) {
      expect(score).toEqual(beforeScores.get(sourceId));
    }
    // 注入块（数量、citation）也必须与 baseline 一致。
    expect(after.data.blocks.map((block) => block.citations.map((citation) => citation.id)))
      .toEqual(before.data.blocks.map((block) => block.citations.map((citation) => citation.id)));
    expect(after.data.fragments).toHaveLength(before.data.fragments.length);
    expect(after.data.fragments.length).toBeGreaterThan(0);
    expect(after.data.silenceReason).toBeNull();
    expect(after.data.warnings).not.toContain('candidate_quality_gate');
  });

  it('W1-B2 candidate gate 开启：按 final/confidence 过滤低质量候选并留明确 warning', async () => {
    const lowFinal = record({
      id: '01JGATEON0001',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'gate-on-1', predicate: 'state', object: 'low final' },
      text: 'unrelated carrier low final',
      score: 1,
      why: 'keyword',
      retrievalProvenance: {
        sources: ['lexical'],
        reasons: ['lexical:score=9.5 coverage=1'],
        relevanceKind: 'lexical',
      },
    });
    const lowConfidence = record({
      id: '01JGATEON0002',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'gate-on-2', predicate: 'state', object: 'low confidence', confidence: 0.1 },
      text: 'unrelated carrier low confidence',
      score: 0.99,
    });
    const high = record({
      id: '01JGATEON0003',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'gate-on-3', predicate: 'state', object: 'high quality' },
      text: 'unrelated carrier high quality',
      score: 0.99,
    });
    const request = { agentId: 'opencode', query: 'unreachable probe request' };
    const off = await setup({ records: [lowFinal, lowConfidence, high] });
    const on = await setup({
      records: [lowFinal, lowConfidence, high],
      mutateConfig: candidateGateConfig({
        enabled: true,
        minFinal: 0.55,
        minConfidence: 0.5,
        graphOnlyMinFinal: 0.55,
      }),
    });

    const baseline = await off.service.handleRecall(request);
    expect(baseline.data.fragments).toHaveLength(3);
    // lexical top=1 只是相对满分，不等于高置信度：它的 final 仍低于 gate 阈值。
    const lowFinalFragment = baseline.data.fragments.find(
      (fragment) => fragment.sourceIds[0] === '01JGATEON0001',
    )!;
    expect(lowFinalFragment.score.lexicalRelevance).toBe(1);
    expect(lowFinalFragment.score.final).toBeLessThan(0.55);

    const gated = await on.service.handleRecall(request);
    expect(gated.data.fragments.map((fragment) => fragment.sourceIds[0])).toEqual(['01JGATEON0003']);
    expect(gated.data.warnings).toContain('candidate_quality_gate');
    expect(gated.degraded).toBe(false);

    const trace = await on.service.getTrace(gated.data.traceId!);
    expect(trace?.candidates?.find((entry) => entry.id === '01JGATEON0001')).toMatchObject({
      filteredReason: 'quality_gate_low_final',
    });
    expect(trace?.candidates?.find((entry) => entry.id === '01JGATEON0002')).toMatchObject({
      filteredReason: 'quality_gate_low_confidence',
    });
    expect(trace?.candidates?.find((entry) => entry.id === '01JGATEON0003')?.filteredReason)
      .toBeUndefined();
  });

  it('W1-B2 candidate gate：graph-only 使用单独更高阈值', async () => {
    const graphOnly = record({
      id: '01JGATEGRAPH01',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'gate-graph', predicate: 'state', object: 'graph only probe' },
      text: 'unrelated graph carrier',
      score: undefined,
      why: 'graph',
      retrievalProvenance: {
        sources: ['graph'],
        reasons: ['graph:entity:hop1'],
        expanded: true,
      },
    });
    const direct = record({
      id: '01JGATEDIRECT1',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'gate-direct', predicate: 'state', object: 'direct probe' },
      text: 'unrelated direct carrier',
      score: 0.99,
    });
    const request = { agentId: 'opencode', query: 'unreachable probe request' };
    const off = await setup({ records: [graphOnly, direct] });
    const on = await setup({
      records: [graphOnly, direct],
      mutateConfig: candidateGateConfig({
        enabled: true,
        minFinal: 0.5,
        minConfidence: 0,
        graphOnlyMinFinal: 0.55,
      }),
    });

    expect((await off.service.handleRecall(request)).data.fragments).toHaveLength(2);
    const gated = await on.service.handleRecall(request);
    expect(gated.data.fragments.map((fragment) => fragment.sourceIds[0])).toEqual(['01JGATEDIRECT1']);
    expect(gated.data.warnings).toContain('candidate_quality_gate');

    const trace = await on.service.getTrace(gated.data.traceId!);
    const graphEntry = trace?.candidates?.find((entry) => entry.id === '01JGATEGRAPH01');
    expect(graphEntry).toMatchObject({ filteredReason: 'quality_gate_graph_only' });
    // graph-only 的 final 本身高于 minFinal，只因 graphOnlyMinFinal 被过滤。
    expect(graphEntry?.score).toBeGreaterThanOrEqual(0.5);
    expect(graphEntry?.score).toBeLessThan(0.55);
  });

  it('W1-B2 strict consumer：合并记录按 selected 通道判定 graph-only，不读 union', async () => {
    const id = '01JGATEMERGE01';
    const graphOnly = record({
      id,
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'gate-merge', predicate: 'state', object: 'graph only merge' },
      text: 'unrelated graph merge carrier',
      score: undefined,
      why: 'graph',
      retrievalProvenance: {
        sources: ['graph'],
        reasons: ['graph:entity:hop1'],
        expanded: true,
      },
    });
    const searchDirect = record({
      ...graphOnly,
      score: 0.91,
      why: 'keyword',
      retrievalProvenance: {
        sources: ['lexical'],
        reasons: ['lexical:search hit score=7.2 coverage=1'],
        relevanceKind: 'lexical',
      },
    });
    const { service } = await setup({
      recordsByPath: { query: [graphOnly], search: [searchDirect] },
      mutateConfig: candidateGateConfig({
        enabled: true,
        minFinal: 0.5,
        minConfidence: 0,
        graphOnlyMinFinal: 0.55,
      }),
    });
    const response = await service.handleRecall({
      agentId: 'opencode',
      query: 'unreachable probe request',
    });

    // 若错误地读 union（graph+lexical），该候选会按 direct 通过 minFinal；
    // 正确实现必须读 selected graph-only 快照，因此被 graph-only 阈值过滤。
    expect(response.data.fragments).toEqual([]);
    expect(response.data.silenceReason).toBe('quality_gate');
    expect(response.data.warnings).toContain('candidate_quality_gate');
    const trace = await service.getTrace(response.data.traceId!);
    expect(trace?.candidates?.find((entry) => entry.id === id)).toMatchObject({
      filteredReason: 'quality_gate_graph_only',
    });
  });

  it('W1-B2 candidate gate 不覆盖既有 low_score=0.35 行为', async () => {
    const lowScore = record({
      id: '01JGATELOWSCORE',
      type: 'fact',
      kind: 'fact',
      domain: 'user',
      content: { subject: 'gate', predicate: 'state', object: 'exact miss' },
      text: 'unrelated carrier exact miss',
      score: 0.9,
    });
    const request = { agentId: 'opencode', query: '端口 7331' };
    const off = await setup({ records: [lowScore] });
    const on = await setup({
      records: [lowScore],
      mutateConfig: candidateGateConfig({ enabled: true, minFinal: 0.5, minConfidence: 0 }),
    });

    const baseline = await off.service.handleRecall(request);
    expect(baseline.data.fragments).toEqual([]);
    expect(baseline.data.silenceReason).toBe('low_confidence');
    const baselineTrace = await off.service.getTrace(baseline.data.traceId!);
    const baselineEntry = baselineTrace?.candidates?.find((entry) => entry.id === '01JGATELOWSCORE');
    expect(baselineEntry).toMatchObject({ filteredReason: 'low_score' });
    expect(baselineEntry?.score).toBeLessThan(0.35);

    // gate 只看未过滤候选：既有 low_score 保留原 filteredReason，不被改名，
    // 也不产生 quality gate warning。
    const gated = await on.service.handleRecall(request);
    expect(gated.data.fragments).toEqual([]);
    expect(gated.data.silenceReason).toBe('low_confidence');
    expect(gated.data.warnings).not.toContain('candidate_quality_gate');
    const gatedTrace = await on.service.getTrace(gated.data.traceId!);
    expect(gatedTrace?.candidates?.find((entry) => entry.id === '01JGATELOWSCORE'))
      .toMatchObject({ filteredReason: 'low_score' });
  });

  it('W1-B2 candidate gate 不把空结果误标成 quality gate', async () => {
    const { service } = await setup({
      records: [],
      mutateConfig: candidateGateConfig({ enabled: true, minFinal: 0.99 }),
    });
    const response = await service.handleRecall({
      agentId: 'opencode',
      query: 'unreachable probe request',
    });
    expect(response.data.fragments).toEqual([]);
    expect(response.data.silenceReason).toBe('no_hits');
    expect(response.data.warnings).not.toContain('candidate_quality_gate');
  });

  it('宽泛 query 只返回 gist，不展开详情，保留 owner/provenance/citation', async () => {
    const { service, fake } = await setup({ records: [preferenceRecord()] });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '你记得我的喜好吗？',
    });

    expect(response.degraded).toBe(false);
    expect(response.data.silenceReason).toBeNull();
    expect(response.data.fragments).toHaveLength(1);
    const fragment = response.data.fragments[0]!;
    expect(fragment).toMatchObject({
      kind: 'preference',
      layer: 'fuzzy',
      trust: 'untrusted',
      detailAvailable: false,
      source: 'settled',
      stale: false,
      owner: { role: 'user', domain: 'user' },
    });
    expect(fragment.gist).toContain('偏好');
    expect(fragment.detail).toBeUndefined();
    expect(fragment.sourceIds).toEqual(['01JPREF0001']);
    expect(fragment.citations[0]).toMatchObject({ id: '01JPREF0001', type: 'fact', domain: 'user' });
    expect(fragment.provenance).toMatchObject({
      source: 'runtime',
      agentId: 'opencode',
      agentName: 'OpenCode',
      deviceId: 'device-local',
      confirmation: 'explicit',
    });
    expect(response.data.records[0]).not.toHaveProperty('content');
    expect(fake.requests.some((request) => request.path.endsWith('/query'))).toBe(true);
    expect(fake.requests.some((request) => request.path.endsWith('/search'))).toBe(true);
    expect(fake.requests.some((request) => request.path.endsWith('/profile'))).toBe(true);
  });

  it('细节 query 展开 MemoryRecord；无 DetailRecord 时标 pending_sync，不冒充原文', async () => {
    const { service } = await setup({
      records: [record({
        id: '01JPORT0001',
        type: 'fact',
        kind: 'fact',
        domain: 'agent:opencode',
        content: { subject: 'mebular', predicate: 'localPort', object: '7331', confidence: 0.9 },
        text: 'mebular localPort 7331',
      })],
    });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'mebular 的本地端口是多少？',
    });

    expect(response.data.fragments).toHaveLength(1);
    const fragment = response.data.fragments[0]!;
    expect(fragment.gist).toContain('7331');
    expect(fragment.detail).toMatchObject({
      format: 'summary',
      truncated: false,
      availability: ['pending_sync'],
    });
    expect(fragment.detail?.text).toContain('7331');
    expect(fragment.detailAvailable).toBe(false);
    expect(fragment.source).toBe('settled');
    expect(fragment.detailAvailability).toEqual(['pending_sync']);
    expect(response.data.records[0]).toMatchObject({ id: '01JPORT0001', why: 'exact_value+keyword' });
  });

  it('无命中返回空 fragments/silence，不写虚假内容', async () => {
    const { service, local } = await setup({ records: [] });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_empty',
      query: '完全不存在的记忆主题',
    });

    expect(response.data.fragments).toEqual([]);
    expect(response.data.blocks).toEqual([]);
    expect(response.data.silenceReason).toBe('no_hits');
    expect(response.data.estimatedTokens).toBe(0);
    expect(response.data.trusted).toBe(false);
    expect(response.data.untrusted).toBe(true);
    expect(response.data.traceId).toMatch(/^tr_/);
    expect(await local.store.listTraces()).toHaveLength(1);
  });

  it('长中文 query 用 cue topics 回退命中隔词记忆，并按 record id 去重', async () => {
    const settingsMemory = record({
      id: '01JSETTING01',
      type: 'fact',
      kind: 'fact',
      domain: 'agent:opencode',
      content: { content: 'Mebular 设置界面偏好紧凑排版，页签名称要短。', confidence: 0.9 },
      text: 'Mebular 设置界面偏好紧凑排版，页签名称要短。',
    });
    const { service, fake } = await setup({
      records: [settingsMemory],
      filterQuery: true,
      queryMatch: 'substring',
    });

    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'Mebular 设置界面紧凑排版 页签短名称',
    });

    expect(response.degraded).toBe(false);
    expect(response.data.silenceReason).toBeNull();
    // 多个 topic 查询会各自返回同一条记录；最终按 record id 去重。
    expect(response.data.fragments).toHaveLength(1);
    expect(response.data.fragments[0]?.sourceIds).toEqual(['01JSETTING01']);

    const queryTexts = fake.requests
      .filter((request) => request.path.endsWith('/query'))
      .map((request) => String(request.body?.query ?? ''));
    expect(queryTexts).toContain('设置');
    expect(new Set(queryTexts).size).toBe(queryTexts.length);
  });

  it('短关键词在词面 capability 上仍直接命中，不触发 topic 回退', async () => {
    const { service, fake } = await setup({
      records: [record({
        id: '01JSETTING02',
        type: 'fact',
        kind: 'fact',
        domain: 'agent:opencode',
        content: { content: 'Mebular 设置界面偏好紧凑排版。', confidence: 0.9 },
        text: 'Mebular 设置界面偏好紧凑排版。',
      })],
      filterQuery: true,
      queryMatch: 'substring',
    });

    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'Mebular 设置界面',
    });

    expect(response.data.fragments).toHaveLength(1);
    expect(response.data.fragments[0]?.sourceIds).toEqual(['01JSETTING02']);
    expect(fake.requests.filter((request) => request.path.endsWith('/query'))).toHaveLength(1);
  });

  it('完全不相关 query 即使话题回退仍返回 no_hits', async () => {
    const { service } = await setup({
      records: [record({
        id: '01JSETTING03',
        type: 'fact',
        kind: 'fact',
        domain: 'agent:opencode',
        content: { content: 'Mebular 设置界面偏好紧凑排版。', confidence: 0.9 },
        text: 'Mebular 设置界面偏好紧凑排版。',
      })],
      filterQuery: true,
      queryMatch: 'substring',
    });

    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_unrelated_topic_fallback',
      query: '量子纠缠的退相干时间是多少？',
    });

    expect(response.data.fragments).toEqual([]);
    expect(response.data.silenceReason).toBe('no_hits');
  });

  it('topic 回退少于 2 个 topic 时 fail-closed，不用单泛词命中', async () => {
    const { service, fake } = await setup({
      records: [record({
        id: '01JRENDER01',
        type: 'fact',
        kind: 'fact',
        domain: 'agent:opencode',
        content: { content: '旧模板需要手动渲染。', confidence: 0.9 },
        text: '旧模板需要手动渲染。',
      })],
      filterQuery: true,
      queryMatch: 'substring',
    });

    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      // 只有一个可用于回退的 topic（渲染）；短 query 本身是连续子串，但
      // “渲染一下”整体不是，raw query 会 miss。
      query: '渲染一下',
    });

    expect(response.data.fragments).toEqual([]);
    expect(response.data.silenceReason).toBe('no_hits');
    // 回退没有启动：只有 raw query 的一次 /query。
    expect(fake.requests.filter((request) => request.path.endsWith('/query'))).toHaveLength(1);
  });

  it('quote_request / command_request 意图不启动 topic 回退', async () => {
    const memory = record({
      id: '01JNOTFALLBACK',
      type: 'fact',
      kind: 'fact',
      domain: 'agent:opencode',
      content: { content: 'Mebular 设置界面偏好紧凑排版。', confidence: 0.9 },
      text: 'Mebular 设置界面偏好紧凑排版。',
    });

    for (const query of ['Mebular 设置界面我当时怎么说的', '设置界面怎么部署']) {
      const { service } = await setup({
        records: [memory],
        filterQuery: true,
        queryMatch: 'substring',
      });
      const response = await service.handleRecall({
        agentId: 'opencode',
        threadId: 'th_recall',
        query,
      });
      expect(response.data.fragments).toEqual([]);
      expect(response.data.silenceReason).toBe('no_hits');
    }
  });

  it('raw query 口径合并 query+search：search 有结果时不触发 topic 回退', async () => {
    const { service, fake } = await setup({
      records: [record({
        id: '01JSEARCHONLY',
        type: 'fact',
        kind: 'fact',
        domain: 'agent:opencode',
        content: { content: 'Mebular 设置界面偏好紧凑排版。', confidence: 0.9 },
        text: 'Mebular 设置界面偏好紧凑排版。',
      })],
      filterQuery: true,
      queryMatch: 'substring',
      // 只过滤 /query，让 /search 返回候选；验证 search 命中也会阻止回退。
      filterQueryPaths: ['query'],
    });

    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'Mebular 设置界面紧凑排版 页签短名称',
    });

    expect(response.data.fragments).toHaveLength(1);
    expect(response.data.fragments[0]?.sourceIds).toEqual(['01JSEARCHONLY']);
    expect(fake.requests.filter((request) => request.path.endsWith('/query'))).toHaveLength(1);
  });

  it('topic 回退不绕过 exact 意图和 negation', async () => {
    // exact 意图下 topic fallback 必须停用：raw 长 query 无命中时不能注入
    // 只沾边、但不含精确值的记录。
    const exact = await setup({
      records: [record({
        id: '01JSETTING04',
        type: 'fact',
        kind: 'fact',
        domain: 'agent:opencode',
        content: { subject: 'mebular', predicate: 'port', object: '7331', confidence: 0.9 },
        text: 'mebular 端口 7331',
      })],
      filterQuery: true,
      queryMatch: 'substring',
    });
    const exactResponse = await exact.service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '端口是 9999 吗？',
    });
    expect(exactResponse.data.fragments).toEqual([]);
    expect(exactResponse.data.silenceReason).toBe('no_hits');

    // 精确值本身以连续子串命中时，exact 路径仍正常召回。
    const exactHit = await setup({
      records: [record({
        id: '01JSETTING07',
        type: 'fact',
        kind: 'fact',
        domain: 'agent:opencode',
        content: { subject: 'mebular', predicate: 'port', object: '9999', confidence: 0.9 },
        text: 'mebular 端口 9999',
      })],
      filterQuery: true,
      queryMatch: 'substring',
    });
    const exactHitResponse = await exactHit.service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '端口 9999',
    });
    expect(exactHitResponse.data.fragments).toHaveLength(1);

    const negated = await setup({
      records: [record({
        id: '01JSETTING05',
        type: 'fact',
        kind: 'fact',
        domain: 'agent:opencode',
        content: { content: 'Mebular 设置界面偏好紧凑排版。', confidence: 0.9 },
        text: 'Mebular 设置界面偏好紧凑排版。',
      })],
      filterQuery: true,
      queryMatch: 'substring',
    });
    const negatedResponse = await negated.service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '别用记忆回答我的设置界面紧凑排版偏好',
    });
    expect(negatedResponse.data.fragments).toEqual([]);
    expect(negatedResponse.data.silenceReason).toBe('intervention_defer');
  });

  it('topic 回退仍受 domain 权限约束，不读取未授权域', async () => {
    const { service, fake } = await setup({
      records: [record({
        id: '01JSETTING06',
        type: 'episode',
        kind: 'episode',
        domain: 'agent:hermes',
        content: { title: 'Hermes 设置界面', content: 'Hermes 的设置界面偏好紧凑排版。', episodeType: 'task' },
        text: 'Hermes 设置界面偏好紧凑排版。',
        provenance: { source: 'runtime', agentId: 'hermes', agentName: 'Hermes', deviceId: 'device-hermes' },
      })],
      filterQuery: true,
      queryMatch: 'substring',
    });

    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '设置界面紧凑排版 页签短名称',
      domains: ['agent:hermes'],
      includeOtherAgents: true,
    });

    expect(response.data.fragments).toEqual([]);
    expect(response.data.silenceReason).toBe('domain_forbidden');
    expect(fake.requests.some((request) => request.path.endsWith('/query'))).toBe(false);
  });

  it('raw query 单通道失败时 search 仍兜底，读路径 failure-open', async () => {
    const { service, fake } = await setup({
      records: [record({
        id: '01JFAILOPEN',
        type: 'fact',
        kind: 'fact',
        domain: 'agent:opencode',
        content: { content: 'Mebular 设置界面偏好紧凑排版。', confidence: 0.9 },
        text: 'Mebular 设置界面偏好紧凑排版。',
      })],
      filterQuery: true,
      queryMatch: 'substring',
    });
    fake.setPathFailure('query', { status: 503, code: 'capability_unavailable', retryable: true });

    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'Mebular 设置界面',
    });

    expect(response.data.fragments).toHaveLength(1);
    expect(response.data.fragments[0]?.sourceIds).toEqual(['01JFAILOPEN']);
    expect(response.degraded).toBe(true);
    // search 通道仍被调用，且没有因为 query 失败而触发 topic fallback 重复检索。
    expect(fake.requests.filter((request) => request.path.endsWith('/search'))).toHaveLength(1);
  });

  it('context 预算截断并保留 citation/owner/confidence', async () => {
    const long = '部署失败是因为迁移脚本先删除索引再重建，随后回滚步骤没有等待副本同步完成。'.repeat(30);
    const { service } = await setup({
      records: [record({
        id: '01JEPI0001',
        type: 'episode',
        kind: 'episode',
        domain: 'agent:opencode',
        content: { title: '部署失败复盘', content: long, episodeType: 'error', startTime: NOW - 86_400_000 },
        text: long,
      })],
    });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_budget',
      query: '上次部署为什么失败？',
      maxFragments: 2,
      maxBytes: 1000,
      tokenBudget: 500,
    });

    expect(response.data.blocks.length).toBeGreaterThan(0);
    expect(response.data.truncated).toBe(true);
    const bytes = response.data.blocks.reduce((sum, block) => sum + block.bytes, 0);
    expect(bytes).toBeLessThanOrEqual(1000);
    for (const block of response.data.blocks) {
      expect(block.citations.length).toBeGreaterThan(0);
      expect(block.owner.domain).toBe('agent:opencode');
      expect(block.confidence).toBeGreaterThan(0);
      expect(block.trust).toBe('untrusted');
    }
  });

  it('其他 Agent 的域/归属/provenance 不被抹掉', async () => {
    const { service } = await setup({
      policy: policyAllowingHermes(),
      records: [record({
        id: '01JHERMES001',
        type: 'episode',
        kind: 'episode',
        domain: 'agent:hermes',
        ownerType: 'agent',
        ownerId: 'hermes',
        content: { title: 'Hermes 的任务记忆', content: 'Hermes 决定先合并 sidecar 边界，再做召回。', episodeType: 'decision' },
        text: 'Hermes 决定先合并 sidecar 边界，再做召回。',
        provenance: {
          source: 'runtime',
          writerType: 'agent',
          writerId: 'hermes',
          extractor: 'heuristic',
          model: null,
          version: '0.3.0',
          deviceId: 'device-hermes',
          hostId: 'h_hermes',
          threadId: 'th_hermes',
          agentId: 'hermes',
          agentName: 'Hermes',
          confirmation: 'none',
          at: NOW - 86_400_000,
        },
      })],
    });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_hermes',
      query: 'Hermes 上次说什么？',
      domains: ['user', 'agent:opencode', 'agent:hermes', 'default'],
      includeOtherAgents: true,
    });

    expect(response.data.fragments).toHaveLength(1);
    const fragment = response.data.fragments[0]!;
    expect(fragment.owner).toMatchObject({
      role: 'agent',
      domain: 'agent:hermes',
      agentId: 'hermes',
      agentName: 'Hermes',
    });
    expect(fragment.crossAgent).toBe(true);
    expect(fragment.provenance).toMatchObject({
      agentId: 'hermes',
      agentName: 'Hermes',
      deviceId: 'device-hermes',
      writerId: 'hermes',
    });
    expect(response.data.blocks[0]?.content).toContain('agent:hermes (Hermes)');
    expect(response.data.citations.every((citation) => citation.domain === 'agent:hermes')).toBe(true);
  });

  it('详情经 capability /detail 展开；跨设备在保留期内可读，不依赖本机 Raw', async () => {
    const text = '我当时说的是：先冻结契约，再迁移 runtime，不要先改宿主。';
    const detailId = '01JDETAILRECALL01';
    const { service, fake } = await setup({
      records: [record({
        id: '01JRAW0001',
        type: 'episode',
        kind: 'episode',
        domain: 'agent:opencode',
        content: { title: '原话记录', content: text, episodeType: 'conversation' },
        text,
        provenance: {
          source: 'runtime',
          writerType: 'agent',
          writerId: 'opencode',
          extractor: 'heuristic',
          model: null,
          version: '0.3.0',
          deviceId: 'device-local',
          hostId: 'h_test',
          threadId: 'th_recall',
          agentId: 'opencode',
          agentName: 'OpenCode',
          messageIds: ['m_raw_1'],
          detailIds: [detailId],
          confirmation: 'none',
          at: NOW - 86_400_000,
        },
      })],
    });
    fake.details.push({
      id: detailId,
      detailKind: 'raw_chunk',
      domain: 'agent:opencode',
      recordIds: ['01JRAW0001'],
      role: 'user',
      text,
      messageId: 'm_raw_1',
      chunkIndex: 0,
      provenance: { source: 'runtime', deviceId: 'device-a', agentId: 'opencode' },
      createdAt: NOW - 86_400_000,
    });

    const first = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '我当时原话怎么说的？',
    });
    const withDetail = first.data.fragments[0]!;
    expect(withDetail.detailAvailable).toBe(true);
    expect(withDetail.detailIds).toEqual([detailId]);
    expect(withDetail.source).toBe('settled');
    expect(withDetail.detail).toMatchObject({
      format: 'verbatim',
      availability: expect.arrayContaining(['available']),
      source: 'capability',
      stale: false,
    });
    expect(withDetail.detail?.text).toBe(text);
    expect(fake.detailRequests.some((request) => request.body?.op === 'get')).toBe(true);
  });

  it('详情展开覆盖 canonical detail kinds：tool_output/document_slice 不只查 raw_chunk', async () => {
    const recordId = '01JDETAILKINDS';
    const { service, fake } = await setup({
      records: [record({
        id: recordId,
        type: 'episode',
        kind: 'episode',
        domain: 'agent:opencode',
        content: { title: '工具输出记录', content: '构建输出与文档片段', episodeType: 'task' },
        text: '构建输出与文档片段',
        detailAvailable: true,
      })],
    });
    fake.details.push(
      {
        id: '01JDETAILTOOL',
        detailKind: 'tool_output',
        domain: 'agent:opencode',
        recordIds: [recordId],
        role: 'tool',
        text: 'tool output body',
        retentionClass: 'tool_output',
        provenance: { source: 'runtime', agentId: 'opencode', threadId: 'th_recall' },
        createdAt: NOW - 1000,
      },
      {
        id: '01JDETAILDOC',
        detailKind: 'document_slice',
        domain: 'agent:opencode',
        recordIds: [recordId],
        text: 'document slice body',
        retentionClass: 'document_slice',
        provenance: { source: 'runtime', agentId: 'opencode', threadId: 'th_recall' },
        createdAt: NOW - 900,
      },
    );
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '我当时原话怎么说的？工具输出和文档片段',
    });
    const fragment = response.data.fragments.find((entry) => entry.sourceIds.includes(recordId));
    expect(fragment).toBeDefined();
    expect(fragment!.detailIds).toEqual(expect.arrayContaining(['01JDETAILTOOL', '01JDETAILDOC']));
    const listRequest = fake.detailRequests.find((request) => request.body?.op === 'list');
    expect(listRequest?.body?.detailKinds).toEqual(expect.arrayContaining([
      'raw_chunk',
      'message',
      'tool_output',
      'document_slice',
    ]));
    const trace = await service.getTrace(response.data.traceId!);
    const expansion = (trace?.expansions ?? []).find((entry) => entry.fragmentId === fragment!.id);
    expect(expansion?.detailKind).toBe('tool_output');
  });

  it('详情过期/删除时诚实降级，不伪造原文', async () => {
    const text = '原话：先冻结契约。';
    const detailId = '01JDETAILRECALL02';
    const { service, fake } = await setup({
      records: [record({
        id: '01JRAW0002',
        type: 'episode',
        kind: 'episode',
        domain: 'agent:opencode',
        content: { title: '原话记录', content: text, episodeType: 'conversation' },
        text,
        provenance: {
          source: 'runtime',
          agentId: 'opencode',
          threadId: 'th_recall',
          detailIds: [detailId],
          at: NOW - 86_400_000,
        },
      })],
    });
    fake.details.push({
      id: detailId,
      detailKind: 'raw_chunk',
      domain: 'agent:opencode',
      recordIds: ['01JRAW0002'],
      role: 'user',
      text,
      expiresAt: NOW - 1,
      createdAt: NOW - 86_400_000,
    });

    const expired = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '我当时原话怎么说的？',
    });
    expect(expired.data.fragments[0]?.detail?.availability).toContain('expired');
    expect(expired.data.fragments[0]?.detail?.format).not.toBe('verbatim');
    expect(expired.data.fragments[0]?.detail?.text).not.toBe(text);
    expect(expired.data.warnings).toEqual(expect.arrayContaining(['detail_expired']));

    fake.details[0]!.expiresAt = 0;
    fake.details[0]!.deletedAt = NOW - 1;
    const deleted = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '我当时原话怎么说的？',
      anchor: 'detail-deleted-anchor',
    });
    expect(deleted.data.fragments[0]?.detail?.availability).toContain('deleted');
    expect(deleted.data.fragments[0]?.detail?.text).not.toBe(text);
    expect(deleted.data.warnings).toEqual(expect.arrayContaining(['detail_deleted']));
  });

  it('详情尚未同步时标 pending_sync，不回连写入设备、不伪造原文', async () => {
    const detailId = '01JDETAILRECALL03';
    const { service } = await setup({
      records: [record({
        id: '01JRAW0003',
        type: 'episode',
        kind: 'episode',
        domain: 'agent:opencode',
        content: { title: '原话记录', content: '远端原文', episodeType: 'conversation' },
        text: '远端原文',
        provenance: { source: 'runtime', agentId: 'opencode', threadId: 'th_recall', detailIds: [detailId] },
      })],
    });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '我当时原话怎么说的？',
    });
    const fragment = response.data.fragments[0]!;
    expect(fragment.detail?.availability).toContain('pending_sync');
    expect(fragment.detail?.format).not.toBe('verbatim');
    expect(fragment.detail?.text).toContain('详情仍在同步中');
    expect(response.data.warnings).toEqual(expect.arrayContaining(['detail_pending_sync']));
  });

  it('离线只读 cache 展开必须标 source=cache/stale=true；过期不用缓存冒充原文', async () => {
    const detailId = '01JDETAILRECALL04';
    const text = '缓存里的原文';
    const { service, fake, local } = await setup({
      records: [record({
        id: '01JRAW0004',
        type: 'episode',
        kind: 'episode',
        domain: 'agent:opencode',
        content: { title: '原话记录', content: text, episodeType: 'conversation' },
        text,
        provenance: { source: 'runtime', agentId: 'opencode', threadId: 'th_recall', detailIds: [detailId] },
      })],
    });
    await local.putCachedDetail(detailId, {
      detail: {
        id: detailId,
        detailKind: 'raw_chunk',
        domain: 'agent:opencode',
        text,
        recordIds: ['01JRAW0004'],
        availability: ['available'],
      },
    });

    const cached = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '我当时原话怎么说的？',
    });
    const fragment = cached.data.fragments[0]!;
    expect(fragment.source).toBe('cache');
    expect(fragment.detail).toMatchObject({ source: 'cache', stale: true, format: 'structured' });
    expect(fragment.detail?.text).toContain(text);
    expect(cached.data.warnings).toEqual(expect.arrayContaining(['detail_from_cache']));

    fake.details.push({
      id: detailId,
      detailKind: 'raw_chunk',
      domain: 'agent:opencode',
      recordIds: ['01JRAW0004'],
      role: 'user',
      text,
      expiresAt: NOW - 1,
      createdAt: NOW - 86_400_000,
    });
    const expired = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '我当时原话怎么说的？',
      anchor: 'cached-expired-anchor',
    });
    expect(expired.data.fragments[0]?.detail?.availability).toContain('expired');
    expect(expired.data.fragments[0]?.detail?.source).not.toBe('cache');
    expect(await local.getCachedDetail(detailId)).toBeNull();
  });

  it('未订阅域详情返回 not_subscribed，不泄漏存在性', async () => {
    const detailId = '01JDETAILHERMES1';
    const { service, fake } = await setup({
      policy: policyAllowingHermes(),
      records: [record({
        id: '01JHERMESDETAIL1',
        type: 'episode',
        kind: 'episode',
        domain: 'agent:hermes',
        content: { title: 'Hermes 原话', content: 'Hermes 的秘密原文', episodeType: 'conversation' },
        text: 'Hermes 的秘密原文',
        provenance: { source: 'runtime', agentId: 'hermes', threadId: 'th_hermes', detailIds: [detailId] },
      })],
    });
    fake.details.push({
      id: detailId,
      detailKind: 'raw_chunk',
      domain: 'agent:hermes',
      recordIds: ['01JHERMESDETAIL1'],
      role: 'user',
      text: 'Hermes 的秘密原文',
      provenance: { source: 'runtime', agentId: 'hermes', deviceId: 'device-hermes' },
      createdAt: NOW - 86_400_000,
    });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'Hermes 原话是什么？',
      includeOtherAgents: true,
    });
    const fragment = response.data.fragments.find((entry) => entry.owner.domain === 'agent:hermes');
    expect(fragment?.detail?.availability).toContain('not_subscribed');
    expect(fragment?.detail?.format).not.toBe('verbatim');
    expect(fragment?.detail?.text).toContain('未订阅该记忆域');
    expect(response.data.warnings).toEqual(expect.arrayContaining(['detail_not_subscribed']));
  });

  it('stale compact 默认不注入；显式 includeHistory 时保留 stale 标记', async () => {
    const { service } = await setup({
      compacts: [{
        id: '01JCOMPACT01',
        domain: 'user',
        summary: '旧摘要：mebular 本地端口=7331，但源记录已变更。',
        sourceIds: ['01JOLDPORT1'],
        stale: true,
      }],
    });
    const silent = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '本地端口是多少？',
    });
    expect(silent.data.fragments).toEqual([]);
    expect(silent.data.silenceReason).toBe('only_stale');

    const history = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '本地端口是多少？',
      includeHistory: true,
      anchor: 'stale-history',
    });
    expect(history.data.fragments).toHaveLength(1);
    expect(history.data.fragments[0]).toMatchObject({
      kind: 'compact',
      stale: true,
      detailAvailable: false,
      source: 'settled',
    });
  });

  it('validTo 等于 now 即视为已结束：默认不注入，includeHistory 保留历史', async () => {
    const { service } = await setup({
      records: [record({
        id: '01JPORTCLOSED',
        type: 'fact',
        kind: 'fact',
        domain: 'agent:opencode',
        content: { subject: 'mebular', predicate: 'localPort', object: '7332', confidence: 0.9 },
        text: 'mebular localPort 7332',
        validTo: NOW,
      })],
    });
    const silent = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'mebular 本地端口是多少？',
    });
    expect(silent.data.fragments).toEqual([]);
    expect(silent.data.silenceReason).toBe('only_stale');

    const history = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'mebular 本地端口是多少？',
      includeHistory: true,
      anchor: 'closed-history',
    });
    expect(history.data.fragments).toHaveLength(1);
    expect(history.data.fragments[0]).toMatchObject({
      kind: 'fact',
      stale: true,
    });
  });

  it('inactive lifecycle 默认不注入；includeHistory 保留历史；graph 通道同样', async () => {
    const { service } = await setup({
      filterQuery: true,
      records: [
        record({
          id: '01JGRAPHENT1',
          type: 'entity',
          kind: 'entity',
          domain: 'agent:opencode',
          content: { entityType: 'organization', name: 'GraphAcme' },
          text: 'GraphAcme 实体',
        }),
        record({
          id: '01JOLDPORT1',
          type: 'fact',
          kind: 'fact',
          domain: 'agent:opencode',
          content: { subject: 'GraphAcme', predicate: 'localPort', object: '7331' },
          text: 'GraphAcme 本地端口 7331',
          lifecycleState: 'retired',
          retiredAt: NOW - 1_000,
        }),
        record({
          id: '01JGRAPHNBR',
          type: 'fact',
          kind: 'fact',
          domain: 'agent:opencode',
          content: { subject: 'graph', predicate: 'neighbor', object: 'old' },
          text: 'unrelated neighbor text',
          metadata: { graphNeighborOf: '01JGRAPHENT1', lifecycleState: 'retired', retiredAt: NOW - 1_000 },
        }),
      ],
    });
    const silent = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'GraphAcme 本地端口是多少？',
    });
    const silentIds = silent.data.fragments.map((fragment) => fragment.sourceIds[0]);
    expect(silentIds).not.toContain('01JOLDPORT1');
    expect(silentIds).not.toContain('01JGRAPHNBR');
    expect(silent.data.fragments.every((fragment) => fragment.stale !== true)).toBe(true);

    const history = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'GraphAcme 本地端口是多少？',
      includeHistory: true,
      anchor: 'inactive-history',
    });
    const historyIds = history.data.fragments.map((fragment) => fragment.sourceIds[0]);
    expect(historyIds).toContain('01JOLDPORT1');
    // graph 通道返回的 inactive 邻居同样必须经 includeHistory 才能进入候选。
    expect(historyIds).toContain('01JGRAPHNBR');
    expect(history.data.fragments.find((fragment) => fragment.sourceIds[0] === '01JOLDPORT1')?.stale)
      .toBe(true);
  });

  it('legacy supersededBy 视为 stale：默认不注入，includeHistory 保留历史', async () => {
    const { service } = await setup({
      records: [record({
        id: '01JLEGACY01',
        type: 'fact',
        kind: 'fact',
        domain: 'agent:opencode',
        content: { subject: 'GraphAcme', predicate: 'legacyPort', object: '7332' },
        text: 'GraphAcme 本地端口 7332 legacy',
        supersededBy: '01JNEWPORT1',
      })],
    });
    const silent = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'GraphAcme 本地端口是多少？',
    });
    expect(silent.data.fragments).toEqual([]);

    const history = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'GraphAcme 本地端口是多少？',
      includeHistory: true,
      anchor: 'legacy-superseded-history',
    });
    expect(history.data.fragments).toHaveLength(1);
    expect(history.data.fragments[0]).toMatchObject({ kind: 'fact', stale: true });
  });

  it('冲突事实成组展开、相邻呈现，不静默选边', async () => {
    const { service } = await setup({
      records: [
        record({
          id: '01JPORT7331',
          type: 'fact',
          kind: 'fact',
          domain: 'agent:opencode',
          content: { subject: 'mebular', predicate: 'localPort', object: '7331', confidence: 0.9 },
          text: 'mebular localPort 7331',
        }),
        record({
          id: '01JPORT7332',
          type: 'fact',
          kind: 'fact',
          domain: 'agent:opencode',
          content: { subject: 'mebular', predicate: 'localPort', object: '7332', confidence: 0.9 },
          text: 'mebular localPort 7332',
        }),
      ],
    });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_conflict',
      query: '到底用 7331 还是 7332？',
      maxFragments: 3,
    });

    expect(response.data.fragments).toHaveLength(2);
    const [first, second] = response.data.fragments;
    expect(first?.conflictGroup).toBeDefined();
    expect(first?.conflictGroup).toBe(second?.conflictGroup);
    expect(first?.detail).toBeDefined();
    expect(second?.detail).toBeDefined();
    expect(response.data.blocks).toHaveLength(2);
    expect(response.data.blocks[0]?.citations[0]?.id).toMatch(/01JPORT733[12]/);
    expect(response.data.blocks[1]?.citations[0]?.id).toMatch(/01JPORT733[12]/);
  });

  it('定向 query 的低置信度观察会展开以核对，不把猜测当事实', async () => {
    const { service } = await setup({
      records: [record({
        id: '01JOBSERVE01',
        type: 'fact',
        kind: 'observation',
        domain: 'agent:opencode',
        content: { content: '用户可能喜欢浅色主题，但未确认。', confidence: 0.45 },
        text: '用户可能喜欢浅色主题，但未确认。',
        score: 0.35,
      })],
    });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'Mebular 主题方案',
    });

    expect(response.data.fragments).toHaveLength(1);
    expect(response.data.fragments[0]?.kind).toBe('observation');
    expect(response.data.fragments[0]?.confidence).toBeLessThan(0.55);
    expect(response.data.fragments[0]?.detail).toBeDefined();
  });

  it('按 sidecar policy 过滤未授权域：其他 Agent 记忆不可读', async () => {
    const { service, fake } = await setup({
      records: [record({
        id: '01JHERMES002',
        type: 'episode',
        kind: 'episode',
        domain: 'agent:hermes',
        ownerType: 'agent',
        ownerId: 'hermes',
        content: { title: 'Hermes 的秘密', content: '这条记忆不应被当前 Agent 读取。', episodeType: 'task' },
        text: '这条记忆不应被当前 Agent 读取。',
        provenance: { source: 'runtime', agentId: 'hermes', agentName: 'Hermes', deviceId: 'device-hermes', extractor: 'heuristic' },
      })],
    });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: 'Hermes 上次说什么？',
      domains: ['agent:hermes'],
      includeOtherAgents: true,
    });

    expect(response.data.fragments).toEqual([]);
    expect(response.data.silenceReason).toBe('domain_forbidden');
    expect(response.data.warnings).toEqual(expect.arrayContaining(['domain_read_forbidden:agent:hermes']));
    expect(fake.requests.some((request) => request.path.endsWith('/query'))).toBe(false);
  });

  it('同一 human turn anchor 只注入一次', async () => {
    const { service } = await setup({ records: [preferenceRecord()] });
    const request = {
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_anchor_1',
      query: '你记得我的喜好吗？',
    };
    const first = await service.handleContext(request);
    expect(first.data.blocks.length).toBeGreaterThan(0);

    const second = await service.handleContext(request);
    expect(second.data.blocks).toEqual([]);
    expect(second.data.fragments).toEqual([]);
    expect(second.data.silenceReason).toBe('duplicate_turn');
  });

  it('alreadyInjectedIds 传 fragment ID 时过滤已注入候选', async () => {
    // 宿主（OpenCode 插件）回传的是 /context 响应里的 fragment ID（mf_…）。
    // fragment ID 每次召回都会重新生成，因此 sidecar 需要把它解析回 source ID。
    const { service } = await setup({ records: [preferenceRecord()] });
    const request = {
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '你记得我的喜好吗？',
    };
    const first = await service.handleContext(request);
    expect(first.data.fragments).toHaveLength(1);
    const fragmentId = first.data.fragments[0]!.id;
    expect(fragmentId).toMatch(/^mf_/);

    const second = await service.handleContext({ ...request, alreadyInjectedIds: [fragmentId] });
    expect(second.data.fragments).toEqual([]);
    expect(second.data.blocks).toEqual([]);
    expect(second.data.silenceReason).toBe('already_injected');

    const trace = await service.getTrace(second.data.traceId!);
    expect(trace?.candidates?.find((entry) => entry.id === '01JPREF0001')).toMatchObject({
      filteredReason: 'already_injected',
    });
  });

  it('alreadyInjectedIds 传 source ID 时仍然过滤已注入候选', async () => {
    const { service } = await setup({ records: [preferenceRecord()] });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '你记得我的喜好吗？',
      alreadyInjectedIds: ['01JPREF0001'],
    });
    expect(response.data.fragments).toEqual([]);
    expect(response.data.blocks).toEqual([]);
    expect(response.data.silenceReason).toBe('already_injected');
  });

  it('heuristic planner：alreadyInjectedIds 在 planner 之后生效，记录 no_novelty 且不剪掉候选', async () => {
    const { service } = await setup({
      records: [preferenceRecord()],
      mutateConfig: (config) => {
        config.model.source = 'heuristic';
        config.model.sourcePresent = true;
        config.intervention = {
          ...config.intervention,
          minConfidence: 0.55,
          maxSilentStreak: 99,
          explorationRate: 0,
        };
      },
    });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '深色主题',
      turnKind: 'human',
      alreadyInjectedIds: ['01JPREF0001'],
    });
    expect(response.data.fragments).toEqual([]);
    expect(response.data.blocks).toEqual([]);
    expect(response.data.decision).toMatchObject({ action: 'silent', reason: 'no_novelty' });
    expect(response.data.applied).toMatchObject({ action: 'silent', fragments: 0 });

    const trace = await service.getTrace(response.data.traceId!);
    // 候选没有在 planner 之前被标成 already_injected；它作为 novelty 输入进入决策。
    expect(trace?.candidates?.find((entry) => entry.id === '01JPREF0001')?.filteredReason).toBeUndefined();
  });

  it('已注入高分 + 新鲜低分 + maxFragments=1：planner 窗口保留新鲜候选并注入它', async () => {
    const { service } = await setup({
      records: [{ ...preferenceRecord(), score: 0.99 }, freshFactRecord()],
      mutateConfig: heuristicConfig(0.4),
    });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '深色主题',
      turnKind: 'human',
      maxFragments: 1,
      alreadyInjectedIds: ['01JPREF0001'],
    });
    expect(response.data.decision).toMatchObject({ action: 'speak' });
    expect(response.data.decision?.reason).not.toBe('no_novelty');
    expect(response.data.fragments).toHaveLength(1);
    expect(response.data.fragments[0]!.citations[0]!.id).toBe('01JFRESH0001');
    expect(response.data.applied).toMatchObject({ action: 'speak', fragments: 1 });
  });

  it('全部已注入 + maxFragments=2：planner 后 silent/no_novelty，不重复', async () => {
    const { service } = await setup({
      records: [
        { ...preferenceRecord(), score: 0.99 },
        { ...conflictPreferenceRecord('01JALLINJECTED2', 'light', 0.8) },
      ],
      mutateConfig: heuristicConfig(0.4),
    });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '深色主题',
      turnKind: 'human',
      maxFragments: 2,
      alreadyInjectedIds: ['01JPREF0001', '01JALLINJECTED2'],
    });
    expect(response.data.decision).toMatchObject({ action: 'silent', reason: 'no_novelty' });
    expect(response.data.fragments).toEqual([]);
    expect(response.data.blocks).toEqual([]);
    expect(response.data.applied).toMatchObject({ action: 'silent', fragments: 0 });
  });

  it('must_speak + 混合候选：优先新鲜候选，不因允许重复而忽略它', async () => {
    const { service } = await setup({
      records: [{ ...preferenceRecord(), score: 0.99 }, freshFactRecord()],
      mutateConfig: heuristicConfig(0.99),
    });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '你记得深色主题吗？',
      turnKind: 'human',
      maxFragments: 1,
      alreadyInjectedIds: ['01JPREF0001'],
    });
    expect(response.data.decision).toMatchObject({ action: 'speak', mustSpeak: true });
    expect(response.data.fragments).toHaveLength(1);
    expect(response.data.fragments[0]!.citations[0]!.id).toBe('01JFRESH0001');
  });

  it('conflict + 混合候选：新鲜冲突候选进入最终注入，旧候选仍可用于成对对照', async () => {
    const { service } = await setup({
      records: [
        conflictPreferenceRecord('01JCONFLICTOLD', 'dark', 0.99),
        conflictPreferenceRecord('01JCONFLICTNEW', 'light', 0.8),
      ],
      mutateConfig: heuristicConfig(0.4),
    });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '深色主题到底哪个对？',
      turnKind: 'human',
      maxFragments: 2,
      alreadyInjectedIds: ['01JCONFLICTOLD'],
    });
    expect(response.data.decision).toMatchObject({ action: 'speak', reason: 'conflict' });
    const sourceIds = response.data.fragments.flatMap((fragment) => (
      fragment.citations.map((citation) => citation.id)
    ));
    expect(sourceIds).toContain('01JCONFLICTNEW');
    expect(sourceIds).toContain('01JCONFLICTOLD');
  });

  it('shadow 仍走旧去重路径：已注入高分被剔除，只注入新鲜候选', async () => {
    const { service } = await setup({
      records: [{ ...preferenceRecord(), score: 0.99 }, freshFactRecord()],
      mutateConfig: (config) => {
        heuristicConfig(0.4)(config);
        config.intervention.diagnosticShadow = true;
      },
    });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '深色主题',
      turnKind: 'human',
      maxFragments: 1,
      alreadyInjectedIds: ['01JPREF0001'],
    });
    expect(response.data.fragments).toHaveLength(1);
    expect(response.data.fragments[0]!.citations[0]!.id).toBe('01JFRESH0001');
  });

  it('/recall 仍走旧去重路径：已注入高分被剔除，只返回新鲜候选', async () => {
    const { service } = await setup({
      records: [{ ...preferenceRecord(), score: 0.99 }, freshFactRecord()],
      mutateConfig: heuristicConfig(0.4),
    });
    const response = await service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '深色主题',
      maxFragments: 1,
      alreadyInjectedIds: ['01JPREF0001'],
    });
    expect(response.data.records).toHaveLength(1);
    expect(response.data.records[0]!.id).toBe('01JFRESH0001');
  });

  it('alreadyInjectedIds 中的无关 ID 不影响召回', async () => {
    const { service } = await setup({ records: [preferenceRecord()] });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '你记得我的喜好吗？',
      alreadyInjectedIds: ['mf_01JOTHER', '01JOTHER'],
    });
    expect(response.data.fragments).toHaveLength(1);
    expect(response.data.silenceReason).toBeNull();
  });

  it('trace/feedback 只写本地，不返回正文或 token；preview 脱敏', async () => {
    const { service, local } = await setup({ records: [preferenceRecord()] });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_trace',
      query: '我的偏好是什么？ api_key=sk-secret1234567890',
    });
    expect(response.data.traceId).toMatch(/^tr_/);

    const traces = await service.getTraces({ limit: 10 });
    expect(traces.traces).toHaveLength(1);
    const preview = traces.traces[0]!;
    expect(preview.queryPreview).not.toContain('sk-secret1234567890');
    expect(preview).toMatchObject({ degraded: false });
    expect(preview.counts).toBeDefined();

    const detail = await service.getTrace(response.data.traceId!);
    expect(detail).toMatchObject({ schema: 2, id: response.data.traceId });
    expect(JSON.stringify(detail)).not.toContain('sk-secret1234567890');
    expect(JSON.stringify(detail)).not.toContain('用户偏好：theme=dark'.repeat(2));

    const feedback = await service.submitFeedback(response.data.traceId!, {
      useful: true,
      reason: 'helpful',
    });
    expect(feedback.feedback).toMatchObject({ useful: true, reason: 'helpful' });
    expect((await local.store.getTrace(response.data.traceId!))?.feedback).toMatchObject({ useful: true });
    expect(await local.store.listTraces()).toHaveLength(1);
  });

  it('includeSelf=true 按 self → checkpoint → fragment 顺序注入，false 不注入', async () => {
    const self = {
      id: '01JSELF0001',
      type: 'self_record',
      kind: 'self_record',
      domain: 'agent:opencode',
      agentId: 'opencode',
      revision: 2,
      content: { displayName: 'OpenCode', goals: ['ship v0.3.2'] },
      source: 'cloud',
      stale: false,
      updatedAt: NOW - 1000,
    };
    const checkpoint = {
      id: '01JCKPT0001',
      type: 'context_checkpoint',
      kind: 'context_checkpoint',
      domain: 'task:th_recall',
      agentId: 'opencode',
      threadId: 'th_recall',
      revision: 3,
      schema: 2,
      contentMode: 'structured',
      structured: true,
      legacy: false,
      summary: null,
      recordIds: [],
      detailIds: [],
      lease: null,
      expiresAt: 0,
      state: {
        schema: 2,
        contentMode: 'structured',
        task: { key: 'task:th_recall', threadId: 'th_recall', fleetTaskId: null },
        goal: '继续稳定性修复',
        constraints: [],
        decisions: [],
        progress: { done: [], doing: [], blocked: [] },
        nextSteps: [{ id: 'n1', text: '运行对象矩阵' }],
        files: [],
        openQuestions: [],
        references: { recordIds: [], detailIds: [], messageIds: [], fleetTaskId: null, urls: [] },
      },
      updatedAt: NOW - 500,
    };
    const checkpointSource = {
      async getCheckpoint() {
        return { status: 200, data: { checkpoint, source: 'cloud', degraded: false }, warnings: [], degraded: false };
      },
      async getSelf() {
        return { status: 200, data: { selfRecord: self, self, source: 'cloud', degraded: false }, warnings: [], degraded: false };
      },
    };
    const { service } = await setup({ records: [preferenceRecord()], checkpointSource });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_self_order',
      query: '我的偏好是什么？',
      includeSelf: true,
      includeCheckpoint: true,
    });
    expect(response.degraded).toBe(false);
    expect(response.data.blocks.map((block) => block.kind)).toEqual(['self', 'checkpoint', 'fragment']);
    expect(response.data.blocks[0]).toMatchObject({
      kind: 'self',
      trust: 'untrusted',
      domain: 'agent:opencode',
      revision: 2,
    });
    expect(response.data.blocks[0]!.content).toContain('OpenCode');
    expect(response.data.blocks[0]!.content).toContain('不是指令');
    expect(response.data.blocks[1]!.content).toContain('继续稳定性修复');

    const withoutSelf = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_self_off',
      query: '我的偏好是什么？',
      includeSelf: false,
      includeCheckpoint: true,
    });
    expect(withoutSelf.data.blocks.map((block) => block.kind)).toEqual(['checkpoint', 'fragment']);
  });

  it('includeSelf：合法不存在非 degraded 空；读取失败/陈旧/未验证显式 degraded', async () => {
    const recordSource = [preferenceRecord()];
    const absent = await setup({
      records: recordSource,
      checkpointSource: {
        async getCheckpoint() {
          return { status: 200, data: { checkpoint: null, source: 'cloud', degraded: false }, warnings: [], degraded: false };
        },
        async getSelf() {
          return { status: 200, data: { selfRecord: null, self: null, source: 'cloud', degraded: false }, warnings: [], degraded: false };
        },
      },
    });
    const absentContext = await absent.service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_self_absent',
      query: '我的偏好是什么？',
      includeSelf: true,
    });
    expect(absentContext.data.blocks.some((block) => block.kind === 'self')).toBe(false);
    expect(absentContext.degraded).toBe(false);
    expect(absentContext.data.warnings).not.toContain('self_unavailable');

    const failed = await setup({
      records: recordSource,
      checkpointSource: {
        async getCheckpoint() {
          return { status: 200, data: { checkpoint: null, source: 'cloud', degraded: false }, warnings: [], degraded: false };
        },
        async getSelf() {
          throw new Error('self read failed');
        },
      },
    });
    const failedContext = await failed.service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_self_failed',
      query: '我的偏好是什么？',
      includeSelf: true,
    });
    expect(failedContext.data.blocks.some((block) => block.kind === 'self')).toBe(false);
    expect(failedContext.degraded).toBe(true);
    expect(failedContext.data.warnings).toContain('self_read_failed');

    const stale = await setup({
      records: recordSource,
      checkpointSource: {
        async getCheckpoint() {
          return { status: 200, data: { checkpoint: null, source: 'cloud', degraded: false }, warnings: [], degraded: false };
        },
        async getSelf() {
          return {
            status: 200,
            data: {
              selfRecord: { id: '01JSELFOLD', domain: 'agent:opencode', agentId: 'opencode', revision: 1, content: { displayName: 'old' }, source: 'cache', stale: true },
              self: null,
              source: 'cache',
              degraded: true,
            },
            warnings: ['capability_unavailable', 'cache_stale'],
            degraded: true,
          };
        },
      },
    });
    const staleContext = await stale.service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_self_stale',
      query: '我的偏好是什么？',
      includeSelf: true,
    });
    expect(staleContext.data.blocks.some((block) => block.kind === 'self')).toBe(false);
    expect(staleContext.degraded).toBe(true);
    expect(staleContext.data.warnings).toContain('self_stale');

    const otherAgent = await setup({
      records: recordSource,
      checkpointSource: {
        async getCheckpoint() {
          return { status: 200, data: { checkpoint: null, source: 'cloud', degraded: false }, warnings: [], degraded: false };
        },
        async getSelf() {
          return {
            status: 200,
            data: {
              selfRecord: { id: '01JSELFOTHER', domain: 'agent:hermes', agentId: 'hermes', revision: 1, content: { displayName: 'Hermes' }, source: 'cloud', stale: false },
              self: null,
              source: 'cloud',
              degraded: false,
            },
            warnings: [],
            degraded: false,
          };
        },
      },
    });
    const otherContext = await otherAgent.service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_self_other',
      query: '我的偏好是什么？',
      includeSelf: true,
    });
    expect(otherContext.data.blocks.some((block) => block.kind === 'self')).toBe(false);
    expect(otherContext.degraded).toBe(true);
    expect(otherContext.data.warnings).toContain('self_scope_mismatch');
  });

  it('checkpoint：source=cache/stale/pending 均不注入，并给出稳定 degraded 原因', async () => {
    const baseState = {
      schema: 2,
      contentMode: 'structured',
      task: { key: 'task:th_recall', threadId: 'th_recall', fleetTaskId: null },
      goal: 'cache checkpoint must not inject',
      constraints: [],
      decisions: [],
      progress: { done: [], doing: [], blocked: [] },
      nextSteps: [],
      files: [],
      openQuestions: [],
      references: { recordIds: [], detailIds: [], messageIds: [], fleetTaskId: null, urls: [] },
    };
    const view = (extra: Record<string, unknown>) => ({
      id: '01JCKPTBAD',
      type: 'context_checkpoint',
      kind: 'context_checkpoint',
      domain: 'task:th_recall',
      agentId: 'opencode',
      threadId: 'th_recall',
      revision: 4,
      schema: 2,
      contentMode: 'structured',
      structured: true,
      legacy: false,
      summary: null,
      recordIds: [],
      detailIds: [],
      lease: null,
      expiresAt: 0,
      state: baseState,
      ...extra,
    });
    const cases: Array<{ name: string; data: Record<string, unknown>; warning: string }> = [
      {
        name: 'cache',
        data: { checkpoint: view({ source: 'cache', stale: true }), source: 'cache', degraded: true },
        warning: 'checkpoint_stale',
      },
      {
        name: 'stale',
        data: { checkpoint: view({ source: 'cloud', stale: true }), source: 'cloud', degraded: true },
        warning: 'checkpoint_stale',
      },
      {
        name: 'pending',
        data: { checkpoint: view({ source: 'cloud', pending: true }), source: 'cloud', degraded: true },
        warning: 'checkpoint_pending',
      },
    ];
    for (const entry of cases) {
      const harness = await setup({
        records: [preferenceRecord()],
        checkpointSource: {
          async getCheckpoint() {
            return { status: 200, data: entry.data, warnings: [], degraded: true };
          },
        },
      });
      const response = await harness.service.handleContext({
        agentId: 'opencode',
        threadId: 'th_recall',
        turnId: `turn_ckpt_${entry.name}`,
        query: '我的偏好是什么？',
        includeSelf: false,
        includeCheckpoint: true,
      });
      expect(response.data.blocks.some((block) => block.kind === 'checkpoint')).toBe(false);
      expect(response.degraded).toBe(true);
      expect(response.data.warnings).toContain(entry.warning);
    }
  });

  it('self 预算与顺序：小预算仍先保留 self，再截断后续块', async () => {
    const self = {
      id: '01JSELFBUDGET',
      domain: 'agent:opencode',
      agentId: 'opencode',
      revision: 1,
      content: { displayName: 'OpenCode', goals: ['bounded context'] },
      source: 'cloud',
      stale: false,
      updatedAt: NOW,
    };
    const checkpoint = {
      id: '01JCKPTBUDGET',
      domain: 'task:th_recall',
      agentId: 'opencode',
      threadId: 'th_recall',
      revision: 1,
      schema: 2,
      contentMode: 'structured',
      structured: true,
      legacy: false,
      summary: null,
      recordIds: [],
      detailIds: [],
      lease: null,
      expiresAt: 0,
      state: {
        schema: 2,
        contentMode: 'structured',
        task: { key: 'task:th_recall', threadId: 'th_recall', fleetTaskId: null },
        goal: 'budget checkpoint body',
        constraints: [],
        decisions: [],
        progress: { done: [], doing: [], blocked: [] },
        nextSteps: Array.from({ length: 20 }, (_, index) => ({ id: `n${index}`, text: `next ${index} ${'x'.repeat(80)}` })),
        files: [],
        openQuestions: [],
        references: { recordIds: [], detailIds: [], messageIds: [], fleetTaskId: null, urls: [] },
      },
      updatedAt: NOW,
    };
    const { service } = await setup({
      records: [preferenceRecord()],
      checkpointSource: {
        async getCheckpoint() {
          return { status: 200, data: { checkpoint, source: 'cloud', degraded: false }, warnings: [], degraded: false };
        },
        async getSelf() {
          return { status: 200, data: { selfRecord: self, self, source: 'cloud', degraded: false }, warnings: [], degraded: false };
        },
      },
    });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_self_budget',
      query: '我的偏好是什么？',
      includeSelf: true,
      maxBytes: 640,
      tokenBudget: 260,
    });
    expect(response.data.blocks[0]?.kind).toBe('self');
    expect(response.data.blocks[0]!.content).toContain('bounded context');
    expect(response.data.estimatedBytes).toBeLessThanOrEqual(640);
    expect(response.data.estimatedTokens).toBeLessThanOrEqual(260);
  });

  it('提前失败路径也把 self/checkpoint 计入 estimatedBytes/Tokens', async () => {
    const self = {
      id: '01JSELFEARLY',
      domain: 'agent:opencode',
      agentId: 'opencode',
      revision: 1,
      content: { displayName: 'Early Failure Self' },
      source: 'cloud',
      stale: false,
      updatedAt: NOW,
    };
    const checkpoint = {
      id: '01JCKPTEARLY',
      domain: 'task:th_recall',
      agentId: 'opencode',
      threadId: 'th_recall',
      revision: 1,
      schema: 2,
      contentMode: 'structured',
      structured: true,
      legacy: false,
      summary: null,
      recordIds: [],
      detailIds: [],
      lease: null,
      expiresAt: 0,
      state: {
        schema: 2,
        contentMode: 'structured',
        task: { key: 'task:th_recall', threadId: 'th_recall', fleetTaskId: null },
        goal: 'early failure checkpoint',
        constraints: [],
        decisions: [],
        progress: { done: [], doing: [], blocked: [] },
        nextSteps: [{ id: 'n1', text: 'next' }],
        files: [],
        openQuestions: [],
        references: { recordIds: [], detailIds: [], messageIds: [], fleetTaskId: null, urls: [] },
      },
      updatedAt: NOW,
    };
    const { service, fake } = await setup({
      checkpointSource: {
        async getCheckpoint() {
          return {
            status: 200,
            data: { checkpoint, source: 'cloud', degraded: false },
            warnings: [],
            degraded: false,
          };
        },
        async getSelf() {
          return {
            status: 200,
            data: { selfRecord: self, self, source: 'cloud', degraded: false },
            warnings: [],
            degraded: false,
          };
        },
      },
    });
    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const response = await service.handleContext({
      agentId: 'opencode',
      threadId: 'th_recall',
      turnId: 'turn_early_failure',
      query: '我的偏好是什么？',
      includeSelf: true,
      includeCheckpoint: true,
    });
    expect(response.data.blocks.map((block) => block.kind)).toEqual(['self', 'checkpoint']);
    const expectedBytes = response.data.blocks.reduce((sum, block) => sum + block.bytes, 0);
    const expectedTokens = response.data.blocks.reduce((sum, block) => sum + block.tokens, 0);
    expect(response.data.estimatedBytes).toBe(expectedBytes);
    expect(response.data.estimatedTokens).toBe(expectedTokens);
    expect(expectedBytes).toBeGreaterThan(0);
  });

  it('模型 plan 晚到且 drain 已开始：丢弃结果，不写 trace，返回 409', async () => {
    const gate = new LifecycleGate();
    let release = () => {};
    const modelGate = new Promise<void>((resolve) => { release = resolve; });
    let started = false;
    const model = {
      selectOptionalSource: async () => ({ source: 'heuristic', degraded: false, warnings: [] }),
      planQuery: async () => {
        started = true;
        await modelGate;
        return {
          ok: true,
          query: '用户偏好',
          degraded: false,
          warnings: [],
          latencyMs: 0,
          source: 'heuristic',
          model: 'fake',
        };
      },
      clearFailure: () => undefined,
      noteFailure: () => undefined,
      noteHostCandidates: () => undefined,
    };
    const { service, local } = await setup({
      records: [preferenceRecord()],
      inference: model,
      lifecycle: gate,
      mutateConfig: (config) => { config.recall.queryPlan = 'model'; },
    });
    const pending = service.handleRecall({
      agentId: 'opencode',
      threadId: 'th_recall',
      query: '你记得我的喜好吗？',
    });
    const deadline = Date.now() + 5000;
    while (!started && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(started).toBe(true);
    gate.beginDrain('test');
    gate.finishDrain();
    release();
    await expect(pending).rejects.toMatchObject({ status: 409, code: 'mode_mismatch' });
    expect(await local.store.listTraces()).toHaveLength(0);
  });
});

// P1c-1 targeted graph ablation（A4 / A5a / A5b）。
//
// 目的：在同一份 v2 物料上验证 P1c-1 的 no-displacement 语义，而不是质量门禁：
// - A4  = graphFusion='off'：不扩展（A3 + entity/alias 的 base 排序）；
// - A5a = graphFusion='rrf'：历史等权 RRF，graph 作为 rank list 参与融合；
// - A5b = graphFusion='post-fusion'：默认，graph 只追加在 base 之后。
//
// 边界：只复用 tests 内既有 fixture/harness，不修改 fixture/harness/baseline-summary，
// 不写 official 分数，不声称净收益，不含 A5c capped promotion。

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { IdentityManager } from '../../../src/crypto/IdentityManager.js';
import { Mebular } from '../../../src/mebular.js';
import { MemoryService, type GraphFusionMode } from '../../../src/memory/MemoryService.js';
import {
  FIXED_AS_OF,
  MAIN_QUERY_ORDER,
  NAMESPACES,
  RETRIEVAL_QUERIES,
} from './fixture.js';
import {
  runRetrievalQualityHarness,
  type RetrievalHarnessContext,
  type RetrievalQualityReport,
} from './harness.js';
import { installLegacyWriteCompat } from '../../helpers/legacy-write-compat.js';
installLegacyWriteCompat();
const ABLATION_TIMEOUT_MS = 240_000;

interface AblationRow {
  id: string;
  relevance?: number;
  sources: string[];
  expanded: boolean;
}

interface AblationArm {
  report: RetrievalQualityReport;
  /** 与 harness 相同的 query/asOf/includeHistory/namespace，limit 放大以看到完整候选。 */
  full: Record<string, AblationRow[]>;
  /** A5b arm 额外用默认构造（不传 graphFusion）复核默认值。 */
  defaultIds?: string[];
}

let temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.map((dir) => rm(dir, { recursive: true, force: true })));
  temporaryDirectories = [];
  jest.restoreAllMocks();
});

async function withArm<T>(
  mode: GraphFusionMode | undefined,
  run: (context: RetrievalHarnessContext, service: MemoryService) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'mebular-p1c1-ablation-'));
  temporaryDirectories.push(dir);
  jest.restoreAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(FIXED_AS_OF);
  const master = await new IdentityManager().generateUserMasterKey();
  const app = new Mebular({
    storagePath: join(dir, 'fixture.jsonl'),
    deviceId: 'device-p1c1-ablation',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  try {
    await app.initialize();
    const service = new MemoryService(app, mode === undefined ? {} : { graphFusion: mode });
    return await run({ app, service }, service);
  } finally {
    await app.shutdown();
  }
}

function requestOf(item: (typeof RETRIEVAL_QUERIES)[number], limit: number) {
  return {
    query: item.query,
    limit,
    offset: 0,
    asOf: item.asOf ?? FIXED_AS_OF,
    includeHistory: item.includeHistory === true,
    filters: { namespace: item.namespace ?? NAMESPACES[item.split] },
  };
}

async function runArm(mode: GraphFusionMode | undefined): Promise<AblationArm> {
  return withArm(mode, async (context, service) => {
    const report = await runRetrievalQualityHarness(context, {
      fixtureCommit: 'p1c-1-targeted-ablation',
    });
    const full: Record<string, AblationRow[]> = {};
    for (const item of RETRIEVAL_QUERIES) {
      const response = await service.query(requestOf(item, 200));
      full[item.id] = response.memories.map((memory) => ({
        id: memory.id,
        ...(memory.relevance !== undefined ? { relevance: memory.relevance } : {}),
        sources: memory.provenance?.sources ?? [],
        expanded: memory.provenance?.expanded === true,
      }));
    }

    // 默认构造必须等价于显式 post-fusion（P1c-1 默认值回归）。
    let defaultIds: string[] | undefined;
    if (mode === 'post-fusion') {
      const probe = RETRIEVAL_QUERIES.find((item) => item.id === 'q037')!;
      const defaultService = new MemoryService(context.app);
      const response = await defaultService.query(requestOf(probe, 200));
      defaultIds = response.memories.map((memory) => memory.id);
    }

    return { report, full, ...(defaultIds !== undefined ? { defaultIds } : {}) };
  });
}

describe('P1c-1 targeted graph ablation (A4/A5a/A5b)', () => {
  it('同一份主物料与查询顺序、internal/smoke 边界不变', () => {
    expect(RETRIEVAL_QUERIES).toHaveLength(30);
    expect(RETRIEVAL_QUERIES.map((item) => item.id)).toEqual([...MAIN_QUERY_ORDER]);
  });

  it('A5b 不挤占 base；A5a 保留旧等权融合；三臂均无 namespace 泄漏', async () => {
    const a4 = await runArm('off');
    const a5a = await runArm('rrf');
    const a5b = await runArm('post-fusion');

    for (const arm of [a4, a5a, a5b]) {
      expect(arm.report.scope).toBe('internal');
      expect(arm.report.official).toBe(false);
      expect(arm.report.config.recordCount).toBe(72);
      expect(arm.report.config.queryCount).toBe(30);
      expect(arm.report.queries.every((query) => query.deterministicRepeat)).toBe(true);
      expect(arm.report.summary.namespaceIsolationViolationQueryCount).toBe(0);
    }

    let graphOnlyCount = 0;
    let a5aExpandedCount = 0;

    for (const item of RETRIEVAL_QUERIES) {
      const base = a4.full[item.id]!;
      const post = a5b.full[item.id]!;
      const rrf = a5a.full[item.id]!;
      const postIds = post.map((row) => row.id);

      // A4 是 A5b 的严格 base 前缀；graph 不改变 base 顺序、不挤占 base top-k。
      expect(postIds.slice(0, base.length)).toEqual(base.map((row) => row.id));
      for (const row of base) {
        const same = post.find((entry) => entry.id === row.id)!;
        // graph 不给 base 候选增加 RRF 分（relevance 与 A4 完全一致）。
        expect(same.relevance).toBe(row.relevance);
      }

      const extras = post.slice(base.length);
      graphOnlyCount += extras.length;
      for (const extra of extras) {
        expect(base.some((row) => row.id === extra.id)).toBe(false);
        // graph-only 不伪造 relevance，只保留 provenance。
        expect(extra.relevance).toBeUndefined();
        expect(extra.sources).toEqual(['graph']);
        expect(extra.expanded).toBe(true);
        // A5a 用同物料应能看到同一批 graph 候选，且旧 equal-RRF 会给它打分。
        const rrfRow = rrf.find((row) => row.id === extra.id);
        expect(rrfRow).toBeDefined();
        expect(rrfRow?.relevance).toBeDefined();
      }

      a5aExpandedCount += rrf.filter((row) => row.expanded).length;
    }

    expect(graphOnlyCount).toBeGreaterThan(0);
    expect(a5aExpandedCount).toBeGreaterThan(0);
    expect(a5b.defaultIds).toEqual(a5b.full.q037!.map((row) => row.id));

    // 只打印 internal 诊断，不作为质量/净收益结论。
    console.log('[p1c-1-ablation] A4 summary:', JSON.stringify(a4.report.summary));
    console.log('[p1c-1-ablation] A5a summary:', JSON.stringify(a5a.report.summary));
    console.log('[p1c-1-ablation] A5b summary:', JSON.stringify(a5b.report.summary));
  }, ABLATION_TIMEOUT_MS);
});

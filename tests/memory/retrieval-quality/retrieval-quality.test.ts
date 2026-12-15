// v2 主 baseline + v1 legacy regression。
// 普通 miss 不设质量门禁；结构/证据语义错误、非确定性和 namespace 越域使进程非零退出。

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { createHash } from 'crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { IdentityManager } from '../../../src/crypto/IdentityManager.js';
import { Mebular } from '../../../src/mebular.js';
import { MemoryService } from '../../../src/memory/MemoryService.js';
import { FIXED_AS_OF, RETRIEVAL_QUERIES } from './fixture.js';
import { LEGACY_RETRIEVAL_QUERIES } from './legacy.js';
import {
  evaluateEvidenceAtK,
  runLegacyRegressionHarness,
  runRetrievalQualityHarness,
  validateLegacyRegressionFixture,
  validateRetrievalFixture,
  type RetrievalHarnessContext,
} from './harness.js';
import { createCommittedBaselineSummary, stableQueryResult } from './summary.js';
import { installLegacyWriteCompat } from '../../helpers/legacy-write-compat.js';
installLegacyWriteCompat();
const TEST_TIMEOUT_MS = 120_000;
const SUMMARY_PATH = 'tests/memory/retrieval-quality/baseline-summary.json';
let temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.map((dir) => rm(dir, { recursive: true, force: true })));
  temporaryDirectories = [];
  jest.restoreAllMocks();
});

async function withMemoryService<T>(run: (context: RetrievalHarnessContext) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'mebular-retrieval-quality-'));
  temporaryDirectories.push(dir);
  jest.restoreAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(FIXED_AS_OF);
  const master = await new IdentityManager().generateUserMasterKey();
  const app = new Mebular({
    storagePath: join(dir, 'fixture.jsonl'),
    deviceId: 'device-retrieval-quality',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  try {
    await app.initialize();
    return await run({ app, service: new MemoryService(app) });
  } finally {
    await app.shutdown();
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  const outputPath = resolve(path);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function sha256(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(resolve(path))).digest('hex');
}

function fixtureCommit(): string {
  return process.env.RETRIEVAL_QUALITY_FIXTURE_COMMIT
    ?? process.env.RETRIEVAL_QUALITY_COMMIT
    ?? 'working-tree';
}

describe('0.3.9 retrieval quality v2', () => {
  it('主物料与 legacy 均满足结构、evidence、split 和 relation probe 约束', () => {
    expect(() => validateRetrievalFixture()).not.toThrow();
    expect(() => validateLegacyRegressionFixture()).not.toThrow();
  });

  it('区分 any-of、all-required、部分相关证据与 premise support', () => {
    const q012 = RETRIEVAL_QUERIES.find((item) => item.id === 'q012')!;
    expect(evaluateEvidenceAtK(q012.evidence, ['mem.d04.schedule-decision'], 3).sufficient).toBe(true);

    const q041 = RETRIEVAL_QUERIES.find((item) => item.id === 'q041')!;
    expect(evaluateEvidenceAtK(q041.evidence, ['mem.n04.inspection-old'], 3).sufficient).toBe(false);
    expect(evaluateEvidenceAtK(
      q041.evidence,
      ['mem.n04.inspection-old', 'mem.n04.inspection-decision'],
      3,
    ).sufficient).toBe(true);

    const q027 = LEGACY_RETRIEVAL_QUERIES.find((item) => item.id === 'q027')!;
    expect(evaluateEvidenceAtK(q027.evidence, ['mem.h04.shuttle-decision'], 3).sufficient).toBe(false);
    expect(evaluateEvidenceAtK(q027.evidence, ['mem.h04.shuttle-current'], 3).sufficient).toBe(true);
    expect(evaluateEvidenceAtK(
      q027.evidence,
      ['mem.h04.shuttle-old', 'mem.h04.shuttle-decision'],
      3,
    ).sufficient).toBe(true);

    const q028 = LEGACY_RETRIEVAL_QUERIES.find((item) => item.id === 'q028')!;
    expect(evaluateEvidenceAtK(q028.evidence, ['mem.h05.menu-decision'], 3).sufficient).toBe(true);
    const q018 = LEGACY_RETRIEVAL_QUERIES.find((item) => item.id === 'q018')!;
    expect(q018.evidence.kind).toBe('premise');
    expect(evaluateEvidenceAtK(q018.evidence, ['mem.h01.no-night-diving'], 3).sufficient).toBe(true);
  });

  it('独立加载结果可重放；仅显式开关写提交版摘要', async () => {
    const runMain = (): Promise<Awaited<ReturnType<typeof runRetrievalQualityHarness>>> => (
      withMemoryService((context) => runRetrievalQualityHarness(context, { fixtureCommit: fixtureCommit() }))
    );
    const report = await runMain();
    const replay = await runMain();
    expect(replay.summary).toEqual(report.summary);
    expect(replay.queries.map(stableQueryResult)).toEqual(report.queries.map(stableQueryResult));

    await writeJson(
      process.env.RETRIEVAL_QUALITY_OUTPUT
        ?? 'tests/memory/retrieval-quality/__results__/baseline.json',
      report,
    );
    if (process.env.RETRIEVAL_QUALITY_GENERATE_SUMMARY === '1') {
      const commit = fixtureCommit();
      if (!/^[0-9a-f]{40}$/.test(commit)) {
        throw new Error('Explicit summary generation requires RETRIEVAL_QUALITY_FIXTURE_COMMIT=<full commit>');
      }
      const summary = createCommittedBaselineSummary(report, {
        fixtureSha256: await sha256('tests/memory/retrieval-quality/fixture.ts'),
        harnessSha256: await sha256('tests/memory/retrieval-quality/harness.ts'),
      });
      await writeJson(SUMMARY_PATH, summary);
      console.log(`[retrieval-quality] explicitly generated: ${resolve(SUMMARY_PATH)}`);
    }

    console.log(`[retrieval-quality] v2 summary: ${JSON.stringify(report.summary)}`);
    console.log(`[retrieval-quality] v2 dev: ${JSON.stringify(report.bySplit.dev)}`);
    console.log(`[retrieval-quality] v2 new holdout: ${JSON.stringify(report.bySplit.holdout)}`);
    expect(report.config.recordCount).toBe(72);
    expect(report.config.queryCount).toBe(30);
    expect(report.bySplit.dev?.queryCount).toBe(15);
    expect(report.bySplit.holdout?.queryCount).toBe(15);
    expect(report.queries.every((query) => query.deterministicRepeat)).toBe(true);
    expect(report.queries.every((query) => typeof query.namespaceIsolationViolation === 'boolean')).toBe(true);
    expect(report.summary.namespaceIsolationViolationQueryCount).toBe(0);
    expect(report.summary.namespaceIsolationViolatingFixtureIds).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it('v1 原 holdout 只运行 legacy regression，不写主摘要', async () => {
    await withMemoryService(async (context) => {
      const report = await runLegacyRegressionHarness(context, { fixtureCommit: fixtureCommit() });
      await writeJson(
        process.env.RETRIEVAL_QUALITY_LEGACY_OUTPUT
          ?? 'tests/memory/retrieval-quality/__results__/legacy-regression.json',
        report,
      );
      expect(report.suite).toBe('legacy-v1-regression');
      expect(report.config.queryCount).toBe(15);
      expect(report.bySplit.legacy?.queryCount).toBe(15);
      expect(report.bySplit.dev).toBeUndefined();
      expect(report.bySplit.holdout).toBeUndefined();
      expect(report.queries.every((query) => query.deterministicRepeat)).toBe(true);
      expect(report.summary.namespaceIsolationViolationQueryCount).toBe(0);
      console.log(`[retrieval-quality] legacy-only summary: ${JSON.stringify(report.summary)}`);
    });
  }, TEST_TIMEOUT_MS);
});

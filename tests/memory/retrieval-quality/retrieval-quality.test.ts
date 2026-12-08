// 0.3.9 30-query retrieval smoke 的 Jest 入口。
// 召回 miss 只记录、不设质量硬门禁；结构错误、非确定性和 ACL 泄漏使进程非零退出。

import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { IdentityManager } from '../../../src/crypto/IdentityManager.js';
import { Mebular } from '../../../src/mebular.js';
import { MemoryService } from '../../../src/memory/MemoryService.js';
import { FIXED_AS_OF } from './fixture.js';
import {
  runRetrievalQualityHarness,
  validateRetrievalFixture,
} from './harness.js';

const TEST_TIMEOUT_MS = 120_000;
let temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.map((dir) => rm(dir, { recursive: true, force: true })));
  temporaryDirectories = [];
  jest.restoreAllMocks();
});

describe('0.3.9 retrieval quality fixture', () => {
  it('冻结物料满足数量、分类、gold 引用和 split 隔离约束', () => {
    expect(() => validateRetrievalFixture()).not.toThrow();
  });

  it('在真实 Mebular + MemoryService 上生成确定性 baseline 与逐 query JSON', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mebular-retrieval-quality-'));
    temporaryDirectories.push(dir);
    // 固定 createdAt/updatedAt/queryTime 的时钟来源；显式 asOf 仍由 query fixture 控制。
    jest.spyOn(Date, 'now').mockReturnValue(FIXED_AS_OF);

    const master = await new IdentityManager().generateUserMasterKey();
    const app = new Mebular({
      storagePath: join(dir, 'fixture.jsonl'),
      deviceId: 'device-retrieval-quality',
      encryption: {
        userMasterKey: master.publicKey,
        userMasterPrivateKey: master.privateKey,
      },
      sync: { autoSync: false },
    });

    try {
      await app.initialize();
      const service = new MemoryService(app);
      const report = await runRetrievalQualityHarness(service, {
        ...(process.env.RETRIEVAL_QUALITY_COMMIT !== undefined
          ? { baselineCommit: process.env.RETRIEVAL_QUALITY_COMMIT }
          : {}),
      });

      const outputPath = resolve(
        process.env.RETRIEVAL_QUALITY_OUTPUT
          ?? 'tests/memory/retrieval-quality/__results__/baseline.json',
      );
      await mkdir(dirname(outputPath), { recursive: true });
      await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

      console.log(`[retrieval-quality] JSON: ${outputPath}`);
      console.log(`[retrieval-quality] summary: ${JSON.stringify(report.summary)}`);
      console.log(`[retrieval-quality] dev: ${JSON.stringify(report.bySplit.dev)}`);
      console.log(`[retrieval-quality] holdout: ${JSON.stringify(report.bySplit.holdout)}`);

      expect(report.config.recordCount).toBe(72);
      expect(report.config.queryCount).toBe(30);
      expect(report.bySplit.dev.queryCount).toBe(15);
      expect(report.bySplit.holdout.queryCount).toBe(15);
      expect(report.queries.every((query) => query.deterministicRepeat)).toBe(true);
      // ACL 是绝对不变量；其它质量指标只输出，不作为 0.3.9 硬门禁。
      expect(report.summary.aclLeakQueryCount).toBe(0);
      expect(report.summary.aclLeakedFixtureIds).toEqual([]);
    } finally {
      await app.shutdown();
    }
  }, TEST_TIMEOUT_MS);
});

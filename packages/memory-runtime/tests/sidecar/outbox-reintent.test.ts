import { describe, it, expect } from '@jest/globals';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BoundedOutbox } from '../../src/sidecar/local-layer.js';
import {
  REINTENT_DIR,
  REINTENT_KEY_RE,
  REINTENT_TERMINAL_DIR,
  reintentDonePath,
  reintentIntentDir,
  reintentIntentFilename,
  reintentIntentPath,
  reintentTerminalSummaryPath,
  recoverReintentsUnderMutationLock,
  type ReintentIntent,
  type ReintentSettlementHold,
  type ReintentSettlementHoldFinal,
  type ReintentSettlementHoldInstalling,
  type ReintentTerminalSummary,
} from '../../src/sidecar/outbox/reintent.js';

type AssertTrue<T extends true> = T;
export type InstallingExtendsHold = AssertTrue<ReintentSettlementHoldInstalling extends ReintentSettlementHold ? true : false>;
export type FinalExtendsHold = AssertTrue<ReintentSettlementHoldFinal extends ReintentSettlementHold ? true : false>;
export type InstallingNotFinal = AssertTrue<ReintentSettlementHoldInstalling extends ReintentSettlementHoldFinal ? false : true>;
export type FinalNotInstalling = AssertTrue<ReintentSettlementHoldFinal extends ReintentSettlementHoldInstalling ? false : true>;

describe('outbox/reintent 最小模块骨架', () => {
  it('固定 intent/terminal/done 路径契约（不创建目录/不写盘）', async () => {
    const home = await mkdtemp(join(tmpdir(), 'mebular-outbox-reintent-'));
    try {
      const root = join(home, 'outbox');
      const outbox = new BoundedOutbox({
        root,
        deadRoot: join(root, 'dead'),
        now: () => 1_000,
      });
      const oldRoot = 'ob_old_root';
      const reintentKey = 'a'.repeat(64);
      const hash = createHash('sha256').update(oldRoot, 'utf8').digest('hex');
      expect(REINTENT_KEY_RE.test(reintentKey)).toBe(true);
      expect(reintentIntentFilename(oldRoot)).toBe(`${hash}.json`);
      expect(reintentIntentDir(root)).toBe(join(root, REINTENT_DIR));
      expect(reintentIntentPath(root, oldRoot)).toBe(join(root, REINTENT_DIR, `${hash}.json`));
      expect(reintentTerminalSummaryPath(root, reintentKey))
        .toBe(join(root, REINTENT_TERMINAL_DIR, `${reintentKey}.json`));
      expect(reintentDonePath(outbox, reintentKey))
        .toBe(join(outbox.reconcileRoot, 'done', `reintent-${reintentKey}.json`));
      expect(() => reintentTerminalSummaryPath(root, '../escape')).toThrow('invalid reintentKey');
      expect(() => reintentDonePath(outbox, 'short')).toThrow('invalid reintentKey');

      const report = await recoverReintentsUnderMutationLock(outbox, 1_000);
      expect(report).toEqual({ recovered: 0, blocked: 0, errors: [] });
      // 骨架不执行 C2.1 业务：不创建 reintent 目录/文件。
      expect(await readdir(root).catch(() => [])).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('类型契约覆盖 intent/summary 必填字段（编译期骨架契约）', () => {
    const intent: ReintentIntent = {
      version: 1,
      kind: 'reintent',
      oldLineageRootId: 'ob_old',
      reintentKey: 'b'.repeat(64),
      status: 'prepared',
      createdAt: 1,
      updatedAt: 1,
      attempts: 0,
      reason: 'state_unknown',
      old: {
        lineageRootId: 'ob_old',
        leafId: 'ob_old',
        requestId: 'req_old',
        leafStateBefore: 'active',
        memberIds: ['ob_old'],
      },
      new: {
        id: 'ob_new',
        requestId: 'req_new',
        endpoint: '/write',
        method: 'POST',
        body: {},
        bodyHash: 'c'.repeat(64),
        createdAt: 1,
        expiresAt: 2,
      },
      supersedes: {
        oldLineageRootId: 'ob_old',
        oldLeafId: 'ob_old',
        oldRequestId: 'req_old',
      },
    };
    const summary: ReintentTerminalSummary = {
      version: 1,
      kind: 'reintent_terminal_summary',
      reintentKey: intent.reintentKey,
      oldLineageRootId: 'ob_old',
      oldLeafId: 'ob_old',
      oldLeafStateBefore: 'active',
      newId: 'ob_new',
      status: 'conflict_terminal',
      reason: 'reconcile_conflict',
      terminalAt: 2,
      protectionUntil: 3,
      hashes: {
        oldSnapshotHash: 'd'.repeat(64),
        newBodyHash: intent.new.bodyHash,
        definitionDigest: 'e'.repeat(64),
      },
    };
    expect(summary.status).toBe('conflict_terminal');
    expect(intent.status).toBe('prepared');

    const installing: ReintentSettlementHoldInstalling = {
      phase: 'installing',
      installNonce: 'nonce-1',
      oldRequestId: 'req_old',
      reintentKey: intent.reintentKey,
      oldLineageRootId: 'ob_old',
      oldRoot: 'ob_old',
      attempt: 0,
      updatedAt: 1,
    };
    const finalHold: ReintentSettlementHoldFinal = {
      holdToken: 'hold-1',
      scopeHash: 'f'.repeat(64),
      oldRequestId: 'req_old',
      evidenceHash: 'e'.repeat(64),
      outcome: 'not_committed',
      phase: 'reintent-prepare',
      reintentKey: intent.reintentKey,
      oldLineageRootId: 'ob_old',
      oldRoot: 'ob_old',
      attempt: 1,
      boundWorker: {
        ownerToken: 'owner-1',
        epoch: 1,
        sessionId: 'ses_test',
        pid: process.pid,
        startTime: 1,
        workerTokenHash: 'd'.repeat(64),
      },
      updatedAt: 2,
    };
    const holds: ReintentSettlementHold[] = [installing, finalHold];
    const installingNarrowed = holds[0]!;
    if (installingNarrowed.phase === 'installing') {
      expect(installingNarrowed.installNonce).toBe('nonce-1');
      expect('holdToken' in installingNarrowed).toBe(false);
    }
    const finalNarrowed = holds[1]!;
    if (finalNarrowed.phase !== 'installing') {
      expect(finalNarrowed.holdToken).toBe('hold-1');
      expect(finalNarrowed.boundWorker.workerTokenHash).toBe('d'.repeat(64));
      expect('installNonce' in finalNarrowed).toBe(false);
    }
  });
});

// C2.3 quiesce rotation runner (external controller flow for accepted C1 rotation intents).
// Reuses pure outbox helpers: quiesceReadersAndArmRotation -> checkRotationBarrier ->
// completeRotation -> read-only verify. Does not open storage/L2/FactIndex.

import { join } from 'node:path';
import { lstat, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { readJsonFile } from '../atomic-json.js';
import { isOutboxItem, stableJson } from './codec.js';
import { type OutboxHost } from './host.js';
import { LocalLayerError, type OutboxItem, type OutboxRotationResult } from './types.js';
import { quiesceReadersAndArmRotation, checkRotationBarrier } from './readers.js';
import { outboxBodyHash, isExecutableOutboxState, type OutboxRotationIntent } from '../outbox-rotation.js';

export const QUIESCE_TIMEOUT_MS = 65_000;
export const QUIESCE_POLL_INTERVAL_MS = 250;

export class QuiesceRunnerError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly leaseUntil: number | null;
  readonly terminal: boolean;

  constructor(code: string, message: string, options: {
    retryable?: boolean; terminal?: boolean; leaseUntil?: number | null;
  } = {}) {
    super(message ?? code);
    this.name = 'QuiesceRunnerError';
    this.code = code;
    this.retryable = options.retryable === true;
    this.terminal = options.terminal === true;
    this.leaseUntil = typeof options.leaseUntil === 'number' ? options.leaseUntil : null;
  }
}

function maxLeaseUntil(blockers: unknown): number | null {
  if (!Array.isArray(blockers)) return null;
  let max: number | null = null;
  for (const blocker of blockers) {
    if (!blocker || typeof blocker !== 'object') continue;
    const lease = (blocker as { leaseUntil?: unknown }).leaseUntil;
    if (typeof lease === 'number' && Number.isFinite(lease)) {
      if (max === null || lease > max) max = lease;
    }
  }
  return max;
}

function mapBlocked(code: string, reason: string, blockers: unknown): QuiesceRunnerError {
  if (code === 'rotation_blocked_reader_upgrade') {
    return new QuiesceRunnerError(code, `quiesce blocked: ${reason}`, { terminal: true, retryable: false });
  }
  if (code === 'rotation_lock_held' || code === 'rotation_readers_running') {
    return new QuiesceRunnerError(code, `quiesce blocked: ${reason}`, {
      retryable: true,
      terminal: false,
      leaseUntil: maxLeaseUntil(blockers),
    });
  }
  return new QuiesceRunnerError(code, `quiesce blocked: ${reason}`, {
    retryable: true,
    terminal: false,
    leaseUntil: maxLeaseUntil(blockers),
  });
}

function verifyReplacedAndChild(host: OutboxHost, parent: OutboxItem, child: OutboxItem, inRoot: boolean): void {
  // caller already read; verification happens async in runQuiesceRotation.
  void host;
  void parent;
  void child;
  void inRoot;
}

async function ensureRotationArmAbsent(host: OutboxHost): Promise<void> {
  const armPath = host.rotationArmPath();
  let present = false;
  try {
    await lstat(armPath);
    present = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return;
    throw new QuiesceRunnerError('rotation_verify_failed', `rotation arm 状态不可验证:${code ?? 'error'}`, { retryable: true });
  }
  if (present) {
    try {
      await rm(armPath, { force: true, recursive: false });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      throw new QuiesceRunnerError('rotation_verify_failed', `rotation arm 删除失败:${code ?? 'error'}`, { retryable: true });
    }
  }
  try {
    await lstat(armPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return;
    throw new QuiesceRunnerError('rotation_verify_failed', `rotation arm 残留不可验证:${code ?? 'error'}`, { retryable: true });
  }
  throw new QuiesceRunnerError('rotation_verify_failed', 'rotation arm 删除后仍存在/残留', { retryable: true });
}

function rotationRecoveryEvidenceHash(
  lineageRootId: string,
  parentId: string,
  child: OutboxItem,
): string {
  return createHash('sha256').update(stableJson({
    v: 1,
    kind: 'rotation_recovery',
    lineageRootId,
    parentId,
    intentChildId: child.id ?? null,
    intentChildRequestId: child.requestId,
    intentChildBodyHash: outboxBodyHash(child.body),
    intentGeneration: child.generation,
  }), 'utf8').digest('hex');
}

async function verifyCompletedPair(
  host: OutboxHost,
  replaced: OutboxItem,
  childId: string,
  lineageRootId: string,
  inRoot: boolean,
  expectedEvidenceHash: string | null | undefined,
): Promise<{ parent: OutboxItem; child: OutboxItem; inRoot: boolean }> {
  const finalParent = await readJsonFile<OutboxItem>(host.replacedPathFor(replaced.id));
  if (!isOutboxItem(finalParent) || finalParent.state !== 'replaced'
    || finalParent.replacedBy !== childId || finalParent.rotationIntent) {
    throw new QuiesceRunnerError('rotation_verify_failed', 'parent replaced pair verify 失败', { retryable: true });
  }
  const finalChild = await readJsonFile<OutboxItem>(host.pathFor(childId))
    ?? await readJsonFile<OutboxItem>(host.deadPathFor(childId));
  if (!isOutboxItem(finalChild) || finalChild.id !== childId
    || finalChild.parentId !== finalParent.id
    || (finalChild.lineageRootId ?? finalChild.id) !== (finalParent.lineageRootId ?? finalParent.id)
    || finalChild.generation !== (finalParent.generation ?? 0) + 1) {
    throw new QuiesceRunnerError('rotation_verify_failed', 'child pair verify 失败', { retryable: true });
  }
  // Bind completed pair to job's persisted rotation_recovery evidence (requestId/bodyHash/generation).
  const recomputedEvidence = rotationRecoveryEvidenceHash(lineageRootId, finalParent.id, finalChild);
  if (typeof expectedEvidenceHash !== 'string' || !/^[0-9a-f]{64}$/.test(expectedEvidenceHash)
    || recomputedEvidence !== expectedEvidenceHash) {
    throw new QuiesceRunnerError('rotation_verify_failed', 'completed pair evidence 与 job 原 evidenceHash 不符', { retryable: true });
  }
  // Completed pair recovered after intent clear: remove leftover arm and verify absent before done.
  await ensureRotationArmAbsent(host);
  const liveItems = await host.readItems();
  const lineageLive = liveItems.filter((item) => (
    (item.lineageRootId ?? item.id) === lineageRootId
    && isExecutableOutboxState(item.state)
    && item.id !== finalParent.id
  ));
  const executable = lineageLive.filter((item) => item.id === finalChild.id);
  if (lineageLive.length > 1 || (executable.length === 0 && isExecutableOutboxState(finalChild.state))) {
    throw new QuiesceRunnerError('rotation_verify_failed', 'lineage 非单 executable leaf', { retryable: true });
  }
  return { parent: finalParent, child: finalChild, inRoot };
}

export async function runQuiesceRotation(
  host: OutboxHost,
  input: {
    parentId: string;
    lineageRootId?: string;
    timeoutMs?: number;
    pollIntervalMs?: number;
    hostLockPaths?: string[];
    now?: number;
    fenceAssert?: () => void | Promise<void>;
    evidenceHash?: string;
  },
): Promise<{
  parent: OutboxItem;
  child: OutboxItem;
  arm: unknown;
  lineageRootId: string;
  recovered: true;
}> {
  const now = () => host.now();
  const parentId = input.parentId;
  if (typeof parentId !== 'string' || parentId.length === 0) {
    throw new QuiesceRunnerError('rotation_conflict', 'parentId 非法', { terminal: true });
  }
  const timeoutMs = Math.max(0, Math.min(QUIESCE_TIMEOUT_MS, input.timeoutMs ?? QUIESCE_TIMEOUT_MS));
  const pollIntervalMs = Math.max(1, input.pollIntervalMs ?? QUIESCE_POLL_INTERVAL_MS);
  const hostLockPaths = input.hostLockPaths ?? host.hostLockPaths ?? [];
  const activeParent = await readJsonFile<OutboxItem>(host.pathFor(parentId));
  const lineageRootId = input.lineageRootId
    ?? (isOutboxItem(activeParent)
      ? (activeParent.lineageRootId ?? activeParent.id)
      : parentId);
  // Crash after completeRotation cleared rotationIntent: verify existing pair, clear arm, done.
  const preReplaced = await readJsonFile<OutboxItem>(host.replacedPathFor(parentId));
  if (isOutboxItem(preReplaced) && preReplaced.state === 'replaced'
    && typeof preReplaced.replacedBy === 'string' && preReplaced.replacedBy.length > 0
    && !preReplaced.rotationIntent) {
    const completedChildId = preReplaced.replacedBy;
    const mutationOwner = `quiesce_${process.pid}_${Math.random().toString(16).slice(2)}`;
    if (input.fenceAssert) await input.fenceAssert();
    await host.acquireRotationLock(host.rotationLockPath(), 'mutation', mutationOwner, now());
    try {
      if (input.fenceAssert) await input.fenceAssert();
      const verified = await host.withLineageLock(lineageRootId, mutationOwner, now(), async () => (
        verifyCompletedPair(host, preReplaced, completedChildId, lineageRootId, false, input.evidenceHash)
      ));
      return { ...verified, arm: null, lineageRootId, recovered: true };
    } finally {
      await host.releaseRotationLock(host.rotationLockPath(), mutationOwner).catch(() => undefined);
    }
  }
  let armed;
  try {
    armed = await quiesceReadersAndArmRotation(host, {
      timeoutMs,
      pollIntervalMs,
      parentId: activeParent ? parentId : undefined,
      hostLockPaths,
    });
  } catch (error) {
    if (error instanceof LocalLayerError) {
      throw mapBlocked(error.code, error.message, []);
    }
    throw error;
  }
  if (armed.status !== 'armed') {
    throw mapBlocked(armed.code ?? 'rotation_readers_running', armed.reason ?? armed.message ?? 'blocked', armed.blockers);
  }
  const mutationOwner = `quiesce_${process.pid}_${Math.random().toString(16).slice(2)}`;
  if (input.fenceAssert) await input.fenceAssert();
  await host.acquireRotationLock(host.rotationLockPath(), 'mutation', mutationOwner, now());
  try {
    if (input.fenceAssert) await input.fenceAssert();
    const result = await host.withLineageLock(lineageRootId, mutationOwner, now(), async () => {
      if (input.fenceAssert) await input.fenceAssert();
      // Re-read parent after stop/arm under LCK-5/6.
      const active = await readJsonFile<OutboxItem>(host.pathFor(parentId));
      let parent: OutboxItem | null = null;
      let inRoot = true;
      if (isOutboxItem(active) && active.rotationIntent) {
        parent = active;
        inRoot = true;
      } else {
        const replaced = await readJsonFile<OutboxItem>(host.replacedPathFor(parentId));
        if (isOutboxItem(replaced) && replaced.rotationIntent) {
          parent = replaced;
          inRoot = false;
        } else if (isOutboxItem(replaced) && replaced.replacedBy) {
          // Already completed at replaced stage (intent cleared): verify pair, clear arm, done.
          const verified = await verifyCompletedPair(host, replaced, replaced.replacedBy, lineageRootId, false, input.evidenceHash);
          return { ...verified, alreadyCompleted: true };
        }
      }
      if (!parent) {
        throw new QuiesceRunnerError('rotation_conflict', 'parent 不可读或缺少 rotationIntent', { terminal: true });
      }
      const intent = parent.rotationIntent as OutboxRotationIntent<OutboxItem>;
      if (!intent || intent.accepted !== true) {
        throw new QuiesceRunnerError('rotation_conflict', 'rotationIntent 未 accepted', { terminal: true });
      }
      const child = intent.child;
      if (!child || child.id === parent.id || child.requestId !== intent.childRequestId
        || outboxBodyHash(child.body) !== intent.childBodyHash) {
        throw new QuiesceRunnerError('rotation_conflict', 'rotation intent child identity 不匹配', { terminal: true });
      }
      const arm = await host.readRotationArm(now());
      if (!arm) {
        throw new QuiesceRunnerError('rotation_arm_expired', 'rotation arm 缺失或已过期', { retryable: true });
      }
      try {
        await checkRotationBarrier(host, parent, now());
      } catch (error) {
        if (error instanceof LocalLayerError) {
          if (error.code === 'rotation_blocked_reader_upgrade') {
            const liveArm = await host.readRotationArm(now());
            if (!liveArm) {
              throw new QuiesceRunnerError('rotation_arm_expired', 'arm 在 barrier 前过期', { retryable: true });
            }
            throw new QuiesceRunnerError(error.code, error.message, { terminal: true });
          }
          throw new QuiesceRunnerError(error.code, error.message, { retryable: true });
        }
        throw error;
      }
      let rotationResult: OutboxRotationResult;
      try {
        if (input.fenceAssert) await input.fenceAssert();
        rotationResult = await host.completeRotation(parent, intent, { now: now(), inRoot });
        if (input.fenceAssert) await input.fenceAssert();
      } catch (error) {
        if (error instanceof LocalLayerError) {
          if (error.code === 'rotation_conflict') {
            throw new QuiesceRunnerError(error.code, error.message, { terminal: true });
          }
          if (error.code === 'rotation_lock_held') {
            throw new QuiesceRunnerError(error.code, error.message, { retryable: true });
          }
        }
        throw error;
      }
      // Read-only verify after completion.
      try {
        const finalParent = await readJsonFile<OutboxItem>(host.replacedPathFor(parentId));
        const finalChild = await readJsonFile<OutboxItem>(host.pathFor(rotationResult.child.id))
          ?? await readJsonFile<OutboxItem>(host.deadPathFor(rotationResult.child.id));
        if (!isOutboxItem(finalParent) || finalParent.state !== 'replaced'
          || finalParent.replacedBy !== rotationResult.child.id
          || finalParent.rotationIntent) {
          throw new QuiesceRunnerError('rotation_verify_failed', 'parent replaced verify 失败', { retryable: true });
        }
        if (!isOutboxItem(finalChild) || finalChild.id !== rotationResult.child.id
          || finalChild.requestId !== intent.childRequestId
          || outboxBodyHash(finalChild.body) !== intent.childBodyHash
          || finalChild.parentId !== parentId
          || finalChild.generation !== child.generation
          || (finalChild.lineageRootId ?? finalChild.id) !== (child.lineageRootId ?? child.id)) {
          throw new QuiesceRunnerError('rotation_verify_failed', 'child verify 失败', { retryable: true });
        }
        // Verify actual filesystem absence (not readRotationArm validity, which treats corrupt residue as null).
        await ensureRotationArmAbsent(host);
        // Single executable leaf in lineage (read-only scan).
        const liveItems = await host.readItems();
        const lineageLive = liveItems.filter((item) => (
          (item.lineageRootId ?? item.id) === lineageRootId
          && isExecutableOutboxState(item.state)
          && item.id !== parentId
        ));
        const executable = lineageLive.filter((item) => item.id === rotationResult.child.id);
        if (lineageLive.length > 1 || (executable.length === 0 && isExecutableOutboxState(finalChild.state))) {
          throw new QuiesceRunnerError('rotation_verify_failed', 'lineage 非单 executable leaf', { retryable: true });
        }
        return { parent: finalParent, child: finalChild, inRoot };
      } catch (error) {
        if (error instanceof QuiesceRunnerError) throw error;
        throw new QuiesceRunnerError('rotation_verify_failed', 'verify 读取失败', { retryable: true });
      }
    });
    const resultRecord = result as { parent: OutboxItem; child: OutboxItem; inRoot: boolean };
    verifyReplacedAndChild(host, resultRecord.parent, resultRecord.child, resultRecord.inRoot);
    return {
      parent: resultRecord.parent,
      child: resultRecord.child,
      arm: armed.arm,
      lineageRootId,
      recovered: true,
    };
  } finally {
    await host.releaseRotationLock(host.rotationLockPath(), mutationOwner).catch(() => undefined);
  }
}

void join;

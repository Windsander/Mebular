// Outbox replay lease/终态/清理/依赖保护。
import { randomUUID } from 'node:crypto';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readJsonFile, writeJsonAtomic } from '../atomic-json.js';
import { type OutboxHost } from './host.js';
import { redactText } from '../text.js';
import { ambiguityOfFailure, appendFailureHistory, finalizeSnapshot, isOutboxItem, itemBytes, mergeCommitted, mergeDetailFailures, minimizeOutboxValue } from './codec.js';
import { DAY_MS, OUTBOX_DEAD_RETENTION_DAYS, OUTBOX_REPLAY_LEASE_MS } from './paths.js';
import { LocalLayerError, type OutboxCleanupResult, type OutboxCommitted, type OutboxDetailFailure, type OutboxFailureView, type OutboxFinalizeMarker, type OutboxItem, type OutboxReplayCompletion, type OutboxReplayLeaseResult, type OutboxStats, type StoredFinalizeMarker } from './types.js';
import { deadCleanupProtection } from './reintent.js';

/**
   * 写 active outbox path 的统一临界区：先读 active 拿 lineageRootId，再取同一
   * 跨进程 lineage lock，锁内 re-read 校验仍为可执行 active 且未被 rotation moved。
   * rotation 持 lineage 时直接返回 fallback，绝不等待 mutation 或重建 replaced 父项。
   */
export async function withActiveLineageItem<T>(host: OutboxHost, id: string,
    now: number,
    fallback: T,
    operation: (item: OutboxItem, path: string) => Promise<T>,): Promise<T> {
    if (host.recoveryBlockedFlag) return fallback;
    const initial = await readJsonFile<OutboxItem>(host.pathFor(id));
    if (!isOutboxItem(initial) || host.isNonExecutableItem(initial)) {
      return fallback;
    }
    const lineageRootId = initial.lineageRootId ?? initial.id;
    const lineageOwner = `active_write_${randomUUID()}`;
    try {
      return await host.withLineageLock(lineageRootId, lineageOwner, now, async () => {
        const current = await readJsonFile<OutboxItem>(host.pathFor(id));
        if (!isOutboxItem(current) || host.isNonExecutableItem(current)) {
          return fallback;
        }
        return operation(current, host.pathFor(id));
      });
    } catch (error) {
      if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return fallback;
      throw error;
    }
  }

export async function list(host: OutboxHost, limit?: number): Promise<OutboxItem[]> {
    return host.exclusive(() => host.readItems(limit));
  }

export async function get(host: OutboxHost, id: string): Promise<OutboxItem | null> {
    return host.exclusive(async () => {
      const item = await readJsonFile<OutboxItem>(host.pathFor(id));
      return isOutboxItem(item) ? item : null;
    });
  }

export async function getDead(host: OutboxHost, id: string): Promise<OutboxItem | null> {
    return host.exclusive(async () => {
      const item = await readJsonFile<OutboxItem>(host.deadPathFor(id));
      return isOutboxItem(item) ? item : null;
    });
  }

/** 只读 dead 项，用于 extraction 依赖终态收口与诊断。 */
export async function listDead(host: OutboxHost): Promise<OutboxItem[]> {
    return host.exclusive(() => host.readDeadItems());
  }

export async function remove(host: OutboxHost, id: string): Promise<boolean> {
    if (host.recoveryBlockedFlag) return false;
    return host.exclusive(async () => {
      if (!host.lifecycleWorkOpen()) return false;
      const now = host.now();
      return host.withActiveLineageItem(id, now, false, async (item, path) => {
        if (typeof item.replayLeaseUntil === 'number' && item.replayLeaseUntil > now) return false;
        await rm(path, { force: true });
        return true;
      });
    });
  }

/**
   * 持久化已确认提交对象。若清理已把活动项移入 dead，则合并写入 dead，
   * 保证 partial/dead 仍能披露已提交 ID/对象；绝不复活活动项。
   */
export async function markCommitted(host: OutboxHost, id: string,
    committed: OutboxCommitted,
    {
      owner,
      detailFailures,
      detailUnknown,
    }: {
      owner?: string;
      detailFailures?: readonly OutboxDetailFailure[];
      detailUnknown?: boolean;
    } = {},): Promise<boolean> {
    const hasCommitted = Boolean(committed && Object.keys(committed).length > 0);
    const mergedFailures = mergeDetailFailures(undefined, detailFailures);
    if (!hasCommitted && !mergedFailures?.length && detailUnknown === undefined
      && detailFailures === undefined) return false;
    if (host.recoveryBlockedFlag) return false;
    if (!host.lifecycleWorkOpen()) return false;
    const mergeInto = (base: OutboxItem): OutboxItem => ({
      ...base,
      ...(hasCommitted ? { committed: mergeCommitted(base.committed, committed) } : {}),
      ...(detailUnknown !== undefined ? { detailUnknown } : {}),
      // valid attempt 传 [] 也要清除旧 attempt；undefined 才表示保留。
      ...(detailFailures !== undefined ? { detailFailures: mergedFailures ?? [] } : {}),
    });
    return host.exclusive(async () => {
      if (!host.lifecycleWorkOpen()) return false;
      const activePath = host.pathFor(id);
      const activeInitial = await readJsonFile<OutboxItem>(activePath);
      if (isOutboxItem(activeInitial)) {
        return host.withActiveLineageItem(id, host.now(), false, async (active, path) => {
          if (!host.lifecycleWorkOpen()) return false;
          if (!host.lifecycleAllows(active)) return false;
          if (owner !== undefined && active.replayLeaseOwner !== owner) return false;
          const merged = mergeInto(active);
          if (JSON.stringify(merged) === JSON.stringify(active)) return true;
          await writeJsonAtomic(path, merged);
          return true;
        });
      }
      const deadPath = host.deadPathFor(id);
      const deadInitial = await readJsonFile<OutboxItem>(deadPath);
      if (!isOutboxItem(deadInitial) || host.hasExecutionFence(deadInitial)) return false;
      const lineageRootId = deadInitial.lineageRootId ?? deadInitial.id;
      const lineageOwner = `mark_committed_dead_${randomUUID()}`;
      try {
        return await host.withLineageLock(lineageRootId, lineageOwner, host.now(), async () => {
          if (!host.lifecycleWorkOpen()) return false;
          const dead = await readJsonFile<OutboxItem>(deadPath);
          if (!isOutboxItem(dead) || !host.lifecycleAllows(dead)) return false;
          if (host.hasExecutionFence(dead)) return false;
          if (owner !== undefined && dead.replayLeaseOwner !== owner) return false;
          const merged = mergeInto(dead);
          if (JSON.stringify(merged) === JSON.stringify(dead)) return true;
          await writeJsonAtomic(deadPath, merged);
          return true;
        });
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return false;
        throw error;
      }
    });
  }

/** 标记/清除该 outbox 的 extraction 收口待办；独立落盘，不随 active/dead 删除而丢失。 */
export async function markNeedsFinalize(host: OutboxHost, id: string,
    needs: boolean,
    {
      outcome = 'dead',
      owner,
      item: snapshot,
    }: { outcome?: OutboxReplayCompletion; owner?: string; item?: OutboxItem } = {},): Promise<OutboxFinalizeMarker | null> {
    if (host.recoveryBlockedFlag) return null;
    return host.exclusive(async () => {
      const active = await readJsonFile<OutboxItem>(host.pathFor(id));
      const dead = await readJsonFile<OutboxItem>(host.deadPathFor(id));
      const initialSource = isOutboxItem(active)
        ? active
        : isOutboxItem(dead) ? dead : null;
      if (initialSource && host.hasExecutionFence(initialSource)) return null;
      if (!initialSource) {
        // item 已离开 active/dead（例如 rotation 已退休）：只允许写独立 reconcile marker，
        // 不触碰 active/dead path，避免重建父项。
        return host.markNeedsFinalizeLocked(id, { needs, outcome, owner }, snapshot, host.now(), false);
      }
      const lineageRootId = initialSource.lineageRootId ?? initialSource.id;
      const lineageOwner = `mark_finalize_${randomUUID()}`;
      try {
        return await host.withLineageLock(lineageRootId, lineageOwner, host.now(), async () => (
          host.markNeedsFinalizeLocked(id, { needs, outcome, owner }, snapshot, host.now(), true)
        ));
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return null;
        throw error;
      }
    });
  }

export async function markNeedsFinalizeLocked(host: OutboxHost, id: string,
    {
      needs,
      outcome,
      owner,
    }: { needs: boolean; outcome: OutboxReplayCompletion; owner?: string },
    snapshot: OutboxItem | undefined,
    now: number,
    updateOutboxPaths: boolean,): Promise<OutboxFinalizeMarker | null> {
    const active = await readJsonFile<OutboxItem>(host.pathFor(id));
    const dead = await readJsonFile<OutboxItem>(host.deadPathFor(id));
    const fileSource = isOutboxItem(active)
      ? active
      : isOutboxItem(dead) ? dead : null;
    if (fileSource && host.hasExecutionFence(fileSource)) return null;
    const source = fileSource ?? snapshot;
    if (!source) return null;
    if (owner !== undefined && source.replayLeaseOwner !== undefined
      && source.replayLeaseOwner !== owner) return null;

    const markerPath = host.finalizePathFor(id);
    if (!needs) {
      await rm(markerPath, { force: true });
      if (updateOutboxPaths) {
        for (const path of [host.pathFor(id), host.deadPathFor(id)]) {
          const current = await readJsonFile<OutboxItem>(path);
          if (!isOutboxItem(current)) continue;
          const meta = { ...(current.meta ?? {}) };
          delete meta.needsFinalize;
          delete meta.finalizeOutcome;
          await writeJsonAtomic(path, { ...current, meta });
        }
      }
      return null;
    }

    const existing = await readJsonFile<StoredFinalizeMarker>(markerPath);
    const attempts = (typeof existing?.attempts === 'number' ? existing.attempts : 0) + 1;
    const safeItem = finalizeSnapshot(source);
    const marker: StoredFinalizeMarker = {
      version: 1,
      id,
      outcome,
      attempts,
      at: now,
      item: safeItem,
    };
    await writeJsonAtomic(markerPath, marker);

    if (updateOutboxPaths) {
      for (const path of [host.pathFor(id), host.deadPathFor(id)]) {
        const current = await readJsonFile<OutboxItem>(path);
        if (!isOutboxItem(current)) continue;
        const meta = { ...(current.meta ?? {}) };
        meta.needsFinalize = true;
        meta.finalizeOutcome = outcome;
        await writeJsonAtomic(path, { ...current, meta });
      }
    }
    return {
      item: safeItem,
      outcome,
      attempts,
      exhausted: attempts >= 3,
    };
  }

/** 原子/可验证清除收口 marker；任一步失败返回 false，调用方必须保留失败状态。 */
export async function clearFinalizeMarker(host: OutboxHost, id: string,
    { owner }: { owner?: string } = {},): Promise<boolean> {
    if (host.recoveryBlockedFlag) return false;
    // drain/stop 后保留可恢复 marker；只有恢复准入后才允许删除。
    if (!host.lifecycleWorkOpen()) return false;
    return host.exclusive(async () => {
      if (!host.lifecycleWorkOpen()) return false;
      const initialSource = await host.readItemAnywhere(id);
      if (initialSource && host.hasExecutionFence(initialSource)) return false;
      if (!initialSource) {
        try {
          await rm(host.finalizePathFor(id), { force: true });
          return true;
        } catch {
          return false;
        }
      }
      const lineageRootId = initialSource.lineageRootId ?? initialSource.id;
      const lineageOwner = `clear_finalize_${randomUUID()}`;
      try {
        return await host.withLineageLock(lineageRootId, lineageOwner, host.now(), async () => {
          if (!host.lifecycleWorkOpen()) return false;
          try {
            await rm(host.finalizePathFor(id), { force: true });
          } catch {
            return false;
          }
          for (const path of [host.pathFor(id), host.deadPathFor(id)]) {
            const current = await readJsonFile<OutboxItem>(path);
            if (!isOutboxItem(current)) continue;
            if (host.hasExecutionFence(current)) return false;
            if (owner !== undefined && current.replayLeaseOwner !== undefined
              && current.replayLeaseOwner !== owner) return false;
            const meta = { ...(current.meta ?? {}) };
            delete meta.needsFinalize;
            delete meta.finalizeOutcome;
            try {
              await writeJsonAtomic(path, { ...current, meta });
            } catch {
              return false;
            }
          }
          return true;
        });
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return false;
        throw error;
      }
    });
  }

/** dead 转移前先落独立 marker；之后即使进程停止/退出也仍可被发现。 */
export async function ensureFinalizeMarkerUnlocked(host: OutboxHost, item: OutboxItem, outcome: OutboxReplayCompletion): Promise<void> {
    if (!item.meta?.extractionIds || item.meta.extractionIds.length === 0) return;
    const markerPath = host.finalizePathFor(item.id);
    const existing = await readJsonFile<StoredFinalizeMarker>(markerPath);
    if (existing) return;
    const marker: StoredFinalizeMarker = {
      version: 1,
      id: item.id,
      outcome,
      attempts: 1,
      at: host.now(),
      item: finalizeSnapshot(item),
    };
    await writeJsonAtomic(markerPath, marker);
  }

/** 重启/后台重试读取所有待收口项；独立 marker 优先于 active/dead 上的旧标记。 */
export async function listNeedsFinalize(host: OutboxHost): Promise<OutboxFinalizeMarker[]> {
    return host.exclusive(async () => {
      if (host.recoveryBlockedFlag) return [];
      const activeRaw = await host.readRawItems(host.root);
      const deadRaw = await host.readRawItems(host.deadRoot);
      const replacedRaw = await host.readReplacedItems();
      const blockedKeys = new Set<string>();
      for (const item of [...activeRaw, ...deadRaw, ...replacedRaw]) {
        if (typeof item.meta?.lineageNormalizationError !== 'string') continue;
        blockedKeys.add(item.id);
        blockedKeys.add(item.lineageRootId ?? item.id);
      }
      const isBlocked = (item: OutboxItem): boolean => (
        typeof item.meta?.lineageNormalizationError === 'string'
        || blockedKeys.has(item.id)
        || blockedKeys.has(item.lineageRootId ?? item.id)
      );
      const currentBlockedIds = new Set(
        [...activeRaw, ...deadRaw, ...replacedRaw].filter(isBlocked).map((item) => item.id),
      );
      const markers = new Map<string, OutboxFinalizeMarker>();
      const entries = await readdir(host.reconcileRoot, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const stored = await readJsonFile<StoredFinalizeMarker>(join(host.reconcileRoot, entry.name));
        if (!stored || stored.version !== 1 || !isOutboxItem(stored.item)) continue;
        if (isBlocked(stored.item) || currentBlockedIds.has(stored.id)) continue;
        markers.set(stored.id, {
          item: stored.item,
          outcome: stored.outcome ?? 'dead',
          attempts: typeof stored.attempts === 'number' ? stored.attempts : 1,
          exhausted: (typeof stored.attempts === 'number' ? stored.attempts : 1) >= 3,
        });
      }
      const activeExecutable = activeRaw.filter((item) => !host.isNonExecutableItem(item));
      for (const item of [...activeExecutable, ...deadRaw]) {
        if (isBlocked(item)) continue;
        if (item.meta?.needsFinalize !== true || markers.has(item.id)) continue;
        markers.set(item.id, {
          item,
          outcome: item.meta?.finalizeOutcome ?? 'dead',
          attempts: 1,
          exhausted: false,
        });
      }
      return [...markers.values()];
    });
  }

/** 把活动 outbox 项关联到所属 extraction；重放清理时用其排除自身 pending 证据。 */
export async function linkExtraction(host: OutboxHost, id: string, extractionId: string): Promise<boolean> {
    if (host.recoveryBlockedFlag) return false;
    return host.exclusive(async () => {
      const initial = await readJsonFile<OutboxItem>(host.pathFor(id));
      if (!isOutboxItem(initial) || host.isNonExecutableItem(initial)) {
        return false;
      }
      // 已关联同一 extraction 时不写盘也不取 lineage lock（高频幂等调用）。
      if (initial.meta?.extractionIds?.includes(extractionId)) return true;
      const lineageRootId = initial.lineageRootId ?? initial.id;
      const lineageOwner = `link_extraction_${randomUUID()}`;
      try {
        return await host.withLineageLock(lineageRootId, lineageOwner, host.now(), async () => {
          const item = await readJsonFile<OutboxItem>(host.pathFor(id));
          if (!isOutboxItem(item) || host.isNonExecutableItem(item)) {
            return false;
          }
          if (item.meta?.extractionIds?.includes(extractionId)) return true;
          const extractionIds = [...new Set([...(item.meta?.extractionIds ?? []), extractionId])];
          const updated: OutboxItem = {
            ...item,
            meta: { ...(item.meta ?? {}), extractionIds },
          };
          await writeJsonAtomic(host.pathFor(id), updated);
          return true;
        });
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return false;
        throw error;
      }
    });
  }

/** 续租当前 replay；只延长租约，验证 owner 且租约未过期，绝不复用默认短租。 */
export async function renewReplayLease(host: OutboxHost, id: string,
    {
      owner,
      now = host.now(),
      leaseMs,
    }: { owner?: string; now?: number; leaseMs?: number } = {},): Promise<boolean> {
    return host.exclusive(async () => (
      host.withActiveLineageItem(id, now, false, async (item, path) => {
        if (!host.lifecycleAllows(item)) return false;
        if (!owner || item.replayLeaseOwner !== owner) return false;
        if (typeof item.replayLeaseUntil !== 'number' || item.replayLeaseUntil <= now) return false;
        const effectiveLeaseMs = Math.max(
          1,
          Math.floor(leaseMs ?? item.replayLeaseMs ?? OUTBOX_REPLAY_LEASE_MS),
        );
        const until = now + effectiveLeaseMs;
        const updated: OutboxItem = {
          ...item,
          replayLeaseUntil: Math.max(
            until,
            typeof item.replayLeaseUntil === 'number' ? item.replayLeaseUntil : 0,
          ),
          replayLeaseMs: Math.max(effectiveLeaseMs, item.replayLeaseMs ?? 0),
        };
        await writeJsonAtomic(path, updated);
        return true;
      })
    ));
  }

/**
   * 在 outbox 锁内计算仍被 in-flight lease 持有的 staging，并执行调用方的
   * staging 物理清理。lease 获取与清理因此线性化：要么清理先看到 lease，
   * 要么清理完成后才允许新的 replay 取得 lease。
   */
export async function withLeasedStagingProtected<T>(host: OutboxHost, now: number,
    operation: (protectedStagingIds: ReadonlySet<string>) => Promise<T> | T,): Promise<T> {
    return host.exclusive(async () => {
      await host.init();
      const protectedStagingIds = new Set<string>();
      for (const item of await host.readItems()) {
        if (typeof item.replayLeaseUntil !== 'number' || item.replayLeaseUntil <= now) continue;
        for (const id of item.meta?.stagingChunkIds ?? []) protectedStagingIds.add(id);
      }
      return operation(protectedStagingIds);
    });
  }

/**
   * 在 outbox 锁内使过期/依赖已删除的证据对应活动项显式 dead（跳过 leased/in-flight），
   * 并返回受 lease 保护的 staging；调用方随后在同一锁内执行 staging 清理。
   */
export async function cleanupDependencies<T>(host: OutboxHost, now: number,
    expiredStagingIds: readonly string[],
    operation: (protectedStagingIds: ReadonlySet<string>) => Promise<T> | T,
    onDead?: (item: OutboxItem) => void | Promise<void>,): Promise<{ expired: number; result: T }> {
    if (host.recoveryBlockedFlag) {
      // P1：recoveryBlocked 不得用空保护集清理 staging；从持久化 outbox 中仍持 live replay lease
      // 的 item 构造保护集；读取失败时保守延迟所有候选 staging 清理。
      const protectedStagingIds = new Set<string>();
      let protectedAll = false;
      try {
        for (const item of await host.readItems()) {
          if (typeof item.replayLeaseUntil !== 'number' || item.replayLeaseUntil <= now) continue;
          for (const id of item.meta?.stagingChunkIds ?? []) protectedStagingIds.add(id);
        }
      } catch {
        protectedAll = true;
      }
      if (protectedAll) {
        for (const id of expiredStagingIds) protectedStagingIds.add(id);
      }
      const result = await operation(protectedStagingIds);
      return { expired: 0, result };
    }
    const deadItems: OutboxItem[] = [];
    const outcome = await host.exclusive(async () => {
      await host.init();
      const expiredEvidence = new Set(expiredStagingIds);
      let expired = 0;
      const protectedStagingIds = new Set<string>();
      for (const item of await host.readItems()) {
        if (typeof item.replayLeaseUntil === 'number' && item.replayLeaseUntil > now) {
          for (const id of item.meta?.stagingChunkIds ?? []) protectedStagingIds.add(id);
          continue;
        }
        const needsExpiredEvidence = (item.meta?.stagingChunkIds ?? [])
          .some((id) => expiredEvidence.has(id));
        if (needsExpiredEvidence || host.deadlineOf(item) <= now) {
          if (await host.deadLetterUnderLineageLock(item.id, 'retention_expired', undefined, now)) {
            expired += 1;
            deadItems.push(item);
          }
        }
      }
      const result = await operation(protectedStagingIds);
      return { expired, result };
    });
    for (const item of deadItems) await onDead?.(item);
    return outcome;
  }

export async function deadLetterUnlocked(host: OutboxHost, item: OutboxItem,
    errorCode: string,
    failure?: OutboxFailureView,): Promise<boolean> {
    // mode_mismatch/drain 后不得新增 dead 副本；保留活动项等待恢复。
    if (!host.lifecycleWorkOpen()) return false;
    const path = host.pathFor(item.id);
    await host.ensureFinalizeMarkerUnlocked(item, 'dead');
    const deadAt = host.now();
    const safeFailure = failure
      ? minimizeOutboxValue({
        ...failure,
        code: redactText(failure.code).text.slice(0, 128),
        ...(failure.message ? { message: redactText(failure.message).text.slice(0, 256) } : {}),
      }) as OutboxFailureView
      : undefined;
    const failureHistory = appendFailureHistory(item, safeFailure);
    const ambiguity = item.ambiguousUnresolved ?? ambiguityOfFailure(safeFailure, deadAt);
    const dead: OutboxItem & { deadAt: number; error: string } = {
      ...item,
      body: minimizeOutboxValue(item.body),
      state: 'dead',
      rotationIntent: undefined,
      replacementIntent: undefined,
      deadAt,
      error: redactText(errorCode).text.slice(0, 128),
      ...(safeFailure ? { lastFailure: safeFailure } : {}),
      ...(failure?.stage ? { failureStage: redactText(failure.stage).text.slice(0, 64) } : {}),
      ...(failureHistory ? { failures: failureHistory } : {}),
      ...(ambiguity ? { ambiguousUnresolved: ambiguity } : {}),
    };
    await writeJsonAtomic(host.deadPathFor(item.id), dead);
    await rm(path, { force: true });
    return true;
  }

/** 永久失败（400/403/422）移入 dead/，保留审计但不无限重试。 */
export async function deadLetter(host: OutboxHost, id: string,
    errorCode: string,
    failure?: OutboxFailureView,): Promise<boolean> {
    if (!host.lifecycleWorkOpen()) return false;
    return host.exclusive(async () => {
      await host.init();
      if (!host.lifecycleWorkOpen()) return false;
      return host.deadLetterUnderLineageLock(id, errorCode, failure, host.now());
    });
  }

export async function deadLetterUnderLineageLock(host: OutboxHost, id: string,
    errorCode: string,
    failure: OutboxFailureView | undefined,
    now: number,): Promise<boolean> {
    return host.withActiveLineageItem(id, now, false, async (item) => {
      if (!host.lifecycleWorkOpen()) return false;
      if (typeof item.replayLeaseUntil === 'number' && item.replayLeaseUntil > now) return false;
      return host.deadLetterUnlocked(item, errorCode, failure);
    });
  }

/** 记录一次失败尝试；retryDelayMs 为 0 时立即允许下一次重放。 */
export async function recordAttempt(host: OutboxHost, id: string, { error, retryDelayMs = 0 }: { error: string; retryDelayMs?: number }): Promise<OutboxItem | null> {
    if (!host.lifecycleWorkOpen()) return null;
    return host.exclusive(async () => {
      if (!host.lifecycleWorkOpen()) return null;
      const now = host.now();
      return host.withActiveLineageItem(id, now, null, async (item, path) => {
        const updated: OutboxItem = {
          ...item,
          attempts: item.attempts + 1,
          lastAttemptAt: now,
          lastError: error,
          nextAttemptAt: now + Math.max(0, Math.floor(retryDelayMs)),
        };
        await writeJsonAtomic(path, updated);
        return updated;
      });
    });
  }

/**
   * 在发送前原子取得有界 replay lease。
   * 最终 read/验证/write 必须在同一 lineage 跨进程锁内，且不能持 lineage 等 mutation：
   * 若 rotation 已持 mutation/arm，立即 blocked 并释放 lineage，避免与 rotation 死锁。
   */
export async function acquireReplayLease(host: OutboxHost, id: string,
    { now = host.now(), leaseMs = OUTBOX_REPLAY_LEASE_MS }: { now?: number; leaseMs?: number } = {},): Promise<OutboxReplayLeaseResult> {
    return host.exclusive(async () => {
      if (host.recoveryBlockedFlag) return { state: 'blocked' };
      if (!host.lifecycleWorkOpen()) return { state: 'blocked' };
      const initial = await readJsonFile<OutboxItem>(host.pathFor(id));
      // active 缺失可能是 rotation 已把 parent 移入 replaced/dead 或已被结算：
      // 一律 blocked/skipped，不能误报 expired 并触发 retention_expired。
      if (!isOutboxItem(initial)) return { state: 'blocked' };
      if (host.isNonExecutableItem(initial)) return { state: 'blocked' };
      const lineageRootId = initial.lineageRootId ?? initial.id;
      const lineageOwner = `replay_lease_${randomUUID()}`;
      try {
        return await host.withLineageLock(lineageRootId, lineageOwner, now, async () => {
          // drain/dormant：不取得新 lease、不把过期项写 dead，保持 pending 原样。
          if (!host.lifecycleWorkOpen()) return { state: 'blocked' };
          // armed quiet window / in-progress rotation：持 lineage 时发现即 blocked，绝不等 mutation。
          if (await host.rotationArmActive(now) || await host.mutationLockActive(now)) {
            return { state: 'blocked' };
          }
          // re-read：父项可能刚被 rotation/replay 改过；不得据此重建/复活父项。
          const item = await readJsonFile<OutboxItem>(host.pathFor(id));
          if (!isOutboxItem(item)) return { state: 'blocked' };
          if (host.isNonExecutableItem(item)) return { state: 'blocked' };
          if (host.deadlineOf(item) <= now) {
            await host.deadLetterUnlocked(item, 'retention_expired');
            return { state: 'expired' };
          }
          if (typeof item.replayLeaseUntil === 'number' && item.replayLeaseUntil > now) {
            return { state: 'leased' };
          }
          await host.replayLeaseFault?.('after-lineage-lock');
          const effectiveLeaseMs = Math.max(1, Math.floor(leaseMs));
          const generation = host.lifecycle?.generation();
          const updated: OutboxItem = {
            ...item,
            replayLeaseUntil: now + effectiveLeaseMs,
            replayLeaseOwner: randomUUID(),
            replayLeaseMs: effectiveLeaseMs,
            ...(generation !== undefined ? { replayLeaseGeneration: generation } : {}),
          };
          await writeJsonAtomic(host.pathFor(id), updated);
          return { state: 'acquired', item: updated };
        });
      } catch (error) {
        // rotation/lineage 锁被占用：让 replay 等待下一轮，不能绕过锁写 lease。
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
          return { state: 'blocked' };
        }
        throw error;
      }
    });
  }

/** 按同一 deadline 完成 replay；验证 owner，retry/dead 还要求租约未过期。 */
export async function completeReplay(host: OutboxHost, id: string,
    options: {
      outcome: OutboxReplayCompletion;
      owner?: string;
      now?: number;
      error?: string;
      retryDelayMs?: number;
      failure?: OutboxFailureView;
    },): Promise<OutboxReplayCompletion> {
    return host.exclusive(async () => {
      if (host.recoveryBlockedFlag) return 'skipped';
      const active = await readJsonFile<OutboxItem>(host.pathFor(id));
      const dead = await readJsonFile<OutboxItem>(host.deadPathFor(id));
      const source = isOutboxItem(active) ? active : isOutboxItem(dead) ? dead : null;
      // active/dead 都缺失（已 settled 或 rotation 已移入 replaced）：不再写回，
      // 一律 skipped，避免伪造 settled 汇总或误删/重建父项。
      if (!source) return 'skipped';
      const lineageRootId = source.lineageRootId ?? source.id;
      const lineageOwner = `replay_complete_${randomUUID()}`;
      try {
        return await host.withLineageLock(
          lineageRootId,
          lineageOwner,
          options.now ?? host.now(),
          async () => host.completeReplayUnlocked(id, options),
        );
      } catch (error) {
        // rotation 已持 lineage：晚到 replay 结果不能改写/复活父项，留给下一轮或 rotation 收口。
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return 'skipped';
        throw error;
      }
    });
  }

export async function completeReplayUnlocked(host: OutboxHost, id: string,
    {
      outcome,
      owner,
      now = host.now(),
      error = 'partial_failure',
      retryDelayMs = 0,
      failure,
    }: {
      outcome: OutboxReplayCompletion;
      owner?: string;
      now?: number;
      error?: string;
      retryDelayMs?: number;
      failure?: OutboxFailureView;
    },): Promise<OutboxReplayCompletion> {
    const item = await readJsonFile<OutboxItem>(host.pathFor(id));
    if (!isOutboxItem(item)) {
      // 清理可能已把同一逻辑操作移入 dead；成功确认仍必须消除该过期 dead，
      // 避免 committed + dead 双态。partial/retry 不得复活已 dead 的项。
      const dead = await readJsonFile<OutboxItem>(host.deadPathFor(id));
      if (isOutboxItem(dead) && host.hasExecutionFence(dead)) return 'skipped';
      // 跨 drain/resume 的晚到结果：不删除 dead、不改写任何终态。
      if (!host.lifecycleAllows(isOutboxItem(dead) ? dead : undefined)) return 'skipped';
      if (owner !== undefined && dead?.replayLeaseOwner !== undefined
        && dead.replayLeaseOwner !== owner) {
        return 'skipped';
      }
      if (outcome === 'settled') {
        await rm(host.deadPathFor(id), { force: true });
        return 'settled';
      }
      return isOutboxItem(dead) ? 'dead' : outcome;
    }
    if (host.hasExecutionFence(item)) return 'skipped';
    // 所有终态（settled/dead/retry）落盘前校验同一 lifecycle generation。
    if (!host.lifecycleAllows(item)) return 'skipped';
    if (owner !== undefined) {
      if (item.replayLeaseOwner !== owner) return 'skipped';
      if (outcome !== 'settled'
        && (typeof item.replayLeaseUntil !== 'number' || item.replayLeaseUntil <= now)) {
        return 'skipped';
      }
    }
    if (outcome === 'settled') {
      await rm(host.pathFor(id), { force: true });
      await rm(host.deadPathFor(id), { force: true });
      return 'settled';
    }
    if (outcome === 'dead' || host.deadlineOf(item) <= now) {
      await host.deadLetterUnlocked(
        item,
        host.deadlineOf(item) <= now ? 'retention_expired' : error,
        failure,
      );
      return 'dead';
    }
    const failureHistory = appendFailureHistory(item, failure);
    const ambiguity = item.ambiguousUnresolved ?? ambiguityOfFailure(failure, now);
    const updated: OutboxItem = {
      ...item,
      state: 'active',
      attempts: item.attempts + 1,
      ...(failure?.code === 'outbox_conflict'
        ? { replacementConflictAttempts: (item.replacementConflictAttempts ?? 0) + 1 }
        : {}),
      lastAttemptAt: now,
      lastError: redactText(error).text.slice(0, 128),
      ...(failure ? { lastFailure: minimizeOutboxValue(failure) as OutboxFailureView } : {}),
      ...(failure?.stage ? { failureStage: redactText(failure.stage).text.slice(0, 64) } : {}),
      ...(failureHistory ? { failures: failureHistory } : {}),
      ...(ambiguity ? { ambiguousUnresolved: ambiguity } : {}),
      nextAttemptAt: now + Math.max(0, Math.floor(retryDelayMs)),
      replayLeaseUntil: 0,
      replayLeaseOwner: undefined,
      replayLeaseGeneration: undefined,
    };
    await writeJsonAtomic(host.pathFor(id), updated);
    return 'retry';
  }

/** 清理超过保留期的 dead letter；返回删除数量。 */
export async function cleanupDead(host: OutboxHost, now = host.now(), retentionDays = OUTBOX_DEAD_RETENTION_DAYS): Promise<number> {
    if (host.recoveryBlockedFlag) return 0;
    return host.exclusive(async () => {
      await host.init();
      return cleanupDeadWithMutationLock(host, now, retentionDays);
    });
  }

/** D2：活动项最长排队 30 天（或更早操作 deadline），dead 再保留 30 天。 */
export async function cleanup(host: OutboxHost, now = host.now(), retentionDays = OUTBOX_DEAD_RETENTION_DAYS): Promise<OutboxCleanupResult> {
    if (host.recoveryBlockedFlag) return { expired: 0, deadRemoved: 0 };
    return host.exclusive(async () => {
      await host.init();
      const owner = `cleanup_${process.pid}_${randomUUID()}`;
      await host.acquireRotationLock(host.rotationLockPath(), 'mutation', owner, now);
      try {
        let expired = 0;
        for (const item of await host.readItems()) {
          if (host.deadlineOf(item) > now) continue;
          if (typeof item.replayLeaseUntil === 'number' && item.replayLeaseUntil > now) continue;
          if (await host.deadLetterUnderLineageLock(item.id, 'retention_expired', undefined, now)) {
            expired += 1;
          }
        }
        const deadRemoved = await cleanupDeadWithLineageLocks(host, now, retentionDays);
        return { expired, deadRemoved };
      } finally {
        await host.releaseRotationLock(host.rotationLockPath(), owner).catch(() => undefined);
      }
    });
  }

async function cleanupDeadWithMutationLock(host: OutboxHost, now: number, retentionDays: number): Promise<number> {
    const owner = `cleanup_dead_${process.pid}_${randomUUID()}`;
    await host.acquireRotationLock(host.rotationLockPath(), 'mutation', owner, now);
    try {
      return await cleanupDeadWithLineageLocks(host, now, retentionDays);
    } finally {
      await host.releaseRotationLock(host.rotationLockPath(), owner).catch(() => undefined);
    }
  }

/**
 * P1-8：cleanupDead 的 LCK-5 临界区内逐 dead 项取 LCK-6 lineage lock，再重读 dead/protected/
 * done/intent/terminal/conflict/hold 判定并删除，避免与 coordinator re-intent/S4 并发删除。
 */
async function cleanupDeadWithLineageLocks(host: OutboxHost, now: number, retentionDays: number): Promise<number> {
    const entries = await readdir(host.deadRoot, { withFileTypes: true }).catch(() => []);
    const cutoff = now - Math.max(0, retentionDays) * DAY_MS;
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(host.deadRoot, entry.name);
      const initial = await readJsonFile<OutboxItem & { deadAt?: number }>(path).catch(() => null);
      if (!initial) continue;
      const lineageRootId = typeof initial.lineageRootId === 'string' && initial.lineageRootId.length > 0
        ? initial.lineageRootId : initial.id;
      const lineageOwner = `cleanup_dead_ln_${process.pid}_${randomUUID()}`;
      try {
        const removedOne = await host.withLineageLock(lineageRootId, lineageOwner, now, async () => {
          const item = await readJsonFile<OutboxItem & { deadAt?: number }>(path);
          if (!item || typeof item.meta?.lineageNormalizationError === 'string') return 0;
          if (item.reconcileHold?.version === 1) return 0;
          if (await deadItemHasProtection(host, item, now)) return 0;
          const deadAt = typeof item.deadAt === 'number' ? item.deadAt : null;
          if (deadAt === null || deadAt <= cutoff) {
            await rm(path, { force: true });
            return 1;
          }
          return 0;
        });
        removed += removedOne;
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') continue;
        throw error;
      }
    }
    return removed;
  }

export async function cleanupDeadUnlocked(host: OutboxHost, now: number, retentionDays: number): Promise<number> {
    const entries = await readdir(host.deadRoot, { withFileTypes: true }).catch(() => []);
    const cutoff = now - Math.max(0, retentionDays) * DAY_MS;
    let removed = 0;
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(host.deadRoot, entry.name);
      const initial = await readJsonFile<OutboxItem & { deadAt?: number }>(path);
      const lineageRootId = (isOutboxItem(initial) && (initial.lineageRootId ?? initial.id))
        || entry.name.slice(0, -'.json'.length);
      if (!lineageRootId) continue;
      const lineageOwner = `cleanup_dead_lineage_${randomUUID()}`;
      try {
        await host.withLineageLock(lineageRootId, lineageOwner, now, async () => {
          const item = await readJsonFile<OutboxItem & { deadAt?: number }>(path);
          if (typeof item?.meta?.lineageNormalizationError === 'string') return;
          if (item?.reconcileHold?.version === 1) return;
          if (item && await deadItemHasProtection(host, item, now)) return;
          const deadAt = typeof item?.deadAt === 'number' ? item.deadAt : null;
          if (deadAt === null || deadAt <= cutoff) {
            await rm(path, { force: true });
            removed += 1;
          }
        });
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') continue;
        throw error;
      }
    }
    return removed;
  }

/** C2.1 dead 保护：reconcileHold / protected / done protectionUntil / active intent 引用一律跳过。 */
async function deadItemHasProtection(host: OutboxHost, item: OutboxItem, now: number): Promise<boolean> {
    const protection = await deadCleanupProtection(host, item, now);
    return protection.protected;
  }

export async function stats(host: OutboxHost): Promise<OutboxStats> {
    return host.exclusive(() => host.statsUnlocked());
  }

export async function deadStats(host: OutboxHost): Promise<OutboxStats> {
    return host.exclusive(async () => {
      const entries = await readdir(host.deadRoot, { withFileTypes: true }).catch(() => []);
      let bytes = 0;
      let oldestAt: number | null = null;
      let items = 0;
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const item = await readJsonFile<OutboxItem & { deadAt?: number }>(join(host.deadRoot, entry.name));
        if (!item) continue;
        items += 1;
        bytes += itemBytes(item);
        const at = typeof item.deadAt === 'number' ? item.deadAt : item.createdAt;
        if (oldestAt === null || at < oldestAt) oldestAt = at;
      }
      return { items, bytes, oldestAt };
    });
  }

export async function deadCount(host: OutboxHost): Promise<number> {
    return (await host.deadStats()).items;
  }

// Outbox C1.1 permanent-mixed replacement intent 与 recovery。
import { randomUUID } from 'node:crypto';
import { readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ensurePrivateDir, readJsonFile, writeJsonAtomic } from '../atomic-json.js';
import { fsyncDirectoriesOnce } from './durable-write.js';
import { type OutboxHost } from './host.js';
import { isExecutableOutboxState, isRotationIntent, outboxBodyHash } from '../outbox-rotation.js';
import { blockedByParentOf, deletionReplacedParent, isOutboxItem, isReplacementIntent, itemBytes, minimizeOutboxValue, stableJson, withBlockedByParent, withoutBlockedByParent } from './codec.js';
import { OUTBOX_ITEM_RE, OUTBOX_MAX_QUEUE_MS } from './paths.js';
import { LocalLayerError, type OutboxEnqueueInput, type OutboxFailureView, type OutboxItem, type OutboxReplacementIntent, type OutboxReplacementResult } from './types.js';

/**
   * permanent-mixed 的原子替换边界：在同一 outbox 锁内先持久化（或复用）retry child，
   * 再把原项移入 dead。容量计算排除将被替换的原项；中途崩溃只会留下可幂等恢复的 child。
   */
export async function replaceWithRetryChild(host: OutboxHost, id: string,
    input: OutboxEnqueueInput,
    options: {
      owner?: string;
      error: string;
      failure: OutboxFailureView;
      now?: number;
    },): Promise<OutboxReplacementResult> {
    const now = options.now ?? host.now();
    return host.exclusive(async () => {
      if (host.recoveryBlockedFlag) return { outcome: 'skipped', child: null, duplicate: false };
      await host.init();
      const mutationOwner = `replace_mut_${randomUUID()}`;
      try {
        await host.acquireRotationLock(host.rotationLockPath(), 'mutation', mutationOwner, now);
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
          return { outcome: 'skipped', child: null, duplicate: false };
        }
        throw error;
      }
      try {
        if (!host.lineagesNormalized) {
          const report = await host.normalizeLineagesUnlocked(now);
          host.assertNormalizationApplied(report);
        }
        const initial = await readJsonFile<OutboxItem>(host.pathFor(id));
        if (!isOutboxItem(initial) || !isExecutableOutboxState(initial.state)
          || initial.replacedBy || isReplacementIntent(initial.replacementIntent)
          || isRotationIntent(initial.rotationIntent) || !host.lifecycleAllows(initial)) {
          return { outcome: 'skipped', child: null, duplicate: false };
        }
        const lineageRootId = initial.lineageRootId ?? initial.id;
        const lineageOwner = `replace_${randomUUID()}`;
        try {
          return await host.withLineageLock(
            lineageRootId,
            lineageOwner,
            now,
            async () => host.replaceWithRetryChildLocked(id, input, options),
          );
        } catch (error) {
          // rotation 持 lineage：replacement 让位，不重建/退休 parent。
          if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
            return { outcome: 'skipped', child: null, duplicate: false };
          }
          throw error;
        }
      } finally {
        await host.releaseRotationLock(host.rotationLockPath(), mutationOwner);
      }
    });
  }

export async function replaceWithRetryChildLocked(host: OutboxHost, id: string,
    input: OutboxEnqueueInput,
    {
      owner,
      error,
      failure,
      now = host.now(),
    }: {
      owner?: string;
      error: string;
      failure: OutboxFailureView;
      now?: number;
    },): Promise<OutboxReplacementResult> {
      const parentPath = host.pathFor(id);
      const parent = await readJsonFile<OutboxItem>(parentPath);
      if (!isOutboxItem(parent) || !isExecutableOutboxState(parent.state)
        || parent.replacedBy || !host.lifecycleAllows(parent)) {
        return { outcome: 'skipped', child: null, duplicate: false };
      }
      if (owner !== undefined && (parent.replayLeaseOwner !== owner
        || typeof parent.replayLeaseUntil !== 'number' || parent.replayLeaseUntil <= now)) {
        return { outcome: 'skipped', child: null, duplicate: false };
      }
      // body-change replacement 与 rotation 共用同一 lineage 粘滞闩；祖先在 dead/replaced 也要查。
      await host.assertLineageUnambiguous(parent);

      const childId = input.id ?? input.requestId ?? `ob_${randomUUID()}`;
      if (!OUTBOX_ITEM_RE.test(childId) || childId === id) {
        throw new LocalLayerError('invalid_outbox_item', 'retry child id 格式非法或与原项相同');
      }
      const requestedCreatedAt = input.createdAt ?? parent.createdAt;
      // 旧 comparator 同 generation 会按 createdAt 保留较新项：自动 child 必须严格更新，
      // 同时 expiresAt 保持原计算基准，不因 +1ms 延长 queue TTL。
      const createdAt = Math.max(parent.createdAt + 1, requestedCreatedAt);
      const child: OutboxItem = {
        version: 1,
        id: childId,
        requestId: input.requestId ?? childId,
        endpoint: input.endpoint.startsWith('/') ? input.endpoint : `/${input.endpoint}`,
        method: input.method ?? 'POST',
        body: minimizeOutboxValue(input.body),
        createdAt,
        expiresAt: Math.min(
          requestedCreatedAt + OUTBOX_MAX_QUEUE_MS,
          typeof input.expiresAt === 'number' && input.expiresAt > 0
            ? input.expiresAt
            : Number.POSITIVE_INFINITY,
        ),
        attempts: 0,
        lastAttemptAt: null,
        lastError: null,
        lineageRootId: parent.lineageRootId ?? parent.id,
        // 自动拆批不是 rotation：generation 保持父项代数，只用 splitDepth 记录拆批深度。
        generation: parent.generation ?? 0,
        splitDepth: (parent.splitDepth ?? 0) + 1,
        parentId: id,
        state: 'active',
        meta: (() => {
          const meta = minimizeOutboxValue({
            ...(input.meta ?? {}),
            replacementOf: id,
          }) as NonNullable<OutboxItem['meta']>;
          delete meta.lineageResetAt;
          delete meta.lineageResetFromGeneration;
          return meta;
        })(),
      };
      const sameDefinition = (entry: OutboxItem): boolean => entry.requestId === child.requestId
        && entry.endpoint === child.endpoint && entry.method === child.method
        && stableJson(entry.body) === stableJson(child.body)
        && outboxBodyHash(entry.body) === outboxBodyHash(child.body);
      const sameLineageTuple = (entry: OutboxItem, state: 'active' | 'dead'): boolean => (
        entry.id === child.id
        && entry.lineageRootId === child.lineageRootId
        && entry.parentId === child.parentId
        && entry.generation === child.generation
        && entry.splitDepth === child.splitDepth
        && entry.meta?.replacementOf === id
        && entry.state === state
        && entry.createdAt === child.createdAt
        && entry.expiresAt === child.expiresAt
      );
      const conflict = (message: string): never => {
        throw new LocalLayerError('outbox_conflict', message);
      };

      const childPath = host.pathFor(childId);
      const existing = await readJsonFile<OutboxItem>(childPath);
      if (isOutboxItem(existing)) {
        // 活动 child 只有 lineage tuple 与定义完全一致时才属于崩溃恢复幂等复用。
        if (!sameDefinition(existing) || !sameLineageTuple(existing, 'active')) {
          conflict('retry child 与当前 parent 的定义或 lineage 不一致');
        }
        if (host.deadlineOf(existing) <= now) {
          conflict('retry child 已过期；原项保持 retry，不改写真实 permanent code');
        }
        if (!await host.deadLetterUnlocked(parent, error, failure)) {
          return { outcome: 'skipped', child: existing, duplicate: true };
        }
        return { outcome: 'dead', child: existing, duplicate: true };
      }
      const existingDead = await readJsonFile<OutboxItem>(host.deadPathFor(childId));
      if (isOutboxItem(existingDead)) {
        if (!sameDefinition(existingDead)) conflict('retry child dead 项与当前请求定义不一致');
        if (existingDead.meta?.replacementOf === id) {
          if (!sameLineageTuple(existingDead, 'dead')) {
            conflict('retry child dead 项与当前 parent 的 lineage tuple 不一致');
          }
          // 同 parent 的 dead child 是明确终态：parent 以独立 code dead，绝不冒领/覆盖 child。
          const terminalFailure: OutboxFailureView = {
            code: 'retry_child_dead',
            message: 'retry child 已进入 dead；原 permanent 项终止且不重排全批',
            at: now,
            retryable: false,
            disposition: 'permanent',
            stage: 'settle',
            details: { replacementCause: error },
          };
          if (!await host.deadLetterUnlocked(parent, 'retry_child_dead', terminalFailure)) {
            return { outcome: 'skipped', child: existingDead, duplicate: true };
          }
          return { outcome: 'dead', child: existingDead, duplicate: true, failure: terminalFailure };
        }
        // 无关旧 dead 不是复用：允许同定义的新 parent 写入新的 active child，保留旧 dead 审计。
      }

      let bytes: number;
      try {
        bytes = itemBytes(child);
      } catch {
        throw new LocalLayerError('invalid_outbox_item', 'retry child 请求体不可序列化');
      }
      const remaining = (await host.readItems()).filter((entry) => entry.id !== id && entry.id !== childId);
      const remainingBytes = remaining.reduce((total, entry) => total + itemBytes(entry), 0);
      if (remaining.length + 1 > host.maxItems || remainingBytes + bytes > host.maxBytes) {
        throw new LocalLayerError('outbox_full', 'outbox 无法容纳 retry child；原项保持活动');
      }

      // parent-first durability intent：先让 parent 离开 active root，再写 child，
      // 任何崩溃阶段 active root 至多一个可执行 leaf；recovery 可幂等完成。
      const intent: OutboxReplacementIntent<OutboxItem> = {
        version: 1,
        accepted: true,
        reason: 'permanent_mixed',
        createdAt: now,
        ...(owner !== undefined ? { owner } : {}),
        parentId: id,
        lineageRootId: child.lineageRootId ?? id,
        generation: child.generation ?? 0,
        child,
        childBodyHash: outboxBodyHash(child.body),
        childRequestId: child.requestId,
        error,
        failure,
      };
      await host.replacementFault?.('before-intent');
      const parentWithIntent: OutboxItem = { ...parent, state: 'pending', replacementIntent: intent };
      await writeJsonAtomic(parentPath, parentWithIntent);
      await host.replacementFault?.('intent-prepared');

      const pendingPath = host.replacementPendingPathFor(id);
      await ensurePrivateDir(host.replacementPendingRoot);
      try {
        await host.replacementIoFault?.('rename-parent');
        await rename(parentPath, pendingPath);
      } catch (renameError) {
        // rename 失败：先恢复 active parent（无 intent），成功后才清理可能存在的 pending。
        try {
          await host.replacementIoFault?.('restore-parent');
          await writeJsonAtomic(parentPath, parent);
        } catch (restoreError) {
          const code = (restoreError as NodeJS.ErrnoException)?.code ?? (renameError as NodeJS.ErrnoException)?.code ?? 'storage_error';
          throw new LocalLayerError(
            'storage_full',
            `replacement parent restore 失败（${code}）：保留 pending/intent 待恢复`,
          );
        }
        const pendingExists = await readJsonFile<OutboxItem>(pendingPath);
        if (isOutboxItem(pendingExists)) {
          try {
            await host.replacementIoFault?.('clear-pending');
            await rm(pendingPath, { force: true });
          } catch (clearError) {
            await host.removeExecutablePath(parentPath).catch(() => undefined);
            throw new LocalLayerError(
              'storage_full',
              `replacement pending 清理失败（${(clearError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：保留 pending 待恢复`,
            );
          }
        }
        throw renameError;
      }
      await host.replacementFault?.('parent-retired');

      let childWritten = false;
      try {
        await host.replacementIoFault?.('child-write');
        await writeJsonAtomic(childPath, child);
        childWritten = true;
      } catch (writeError) {
        // 非崩溃失败：先恢复 parent 成功后再清理 child/pending；恢复失败保留 pending/child 供恢复。
        try {
          await host.rollbackReplacementToParent({
            parentPath,
            parent,
            pendingPath,
            childPath,
            childWritten: false,
          });
        } catch (rollbackError) {
          if (rollbackError instanceof LocalLayerError) throw rollbackError;
          throw new LocalLayerError(
            'storage_full',
            `retry child 写入失败且 parent 恢复失败（${(writeError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
          );
        }
        throw new LocalLayerError(
          'storage_full',
          `retry child 写入失败（${(writeError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
        );
      }
      await host.replacementFault?.('child-written');

      const pendingParent = await readJsonFile<OutboxItem>(pendingPath) ?? parentWithIntent;
      const deadParent: OutboxItem = { ...pendingParent };
      delete deadParent.replacementIntent;
      if (!await host.deadLetterUnlocked(deadParent, error, failure)) {
        // drain/lifecycle 阻断：恢复 parent 成功后才撤销 child/pending。
        await host.rollbackReplacementToParent({
          parentPath,
          parent,
          pendingPath,
          childPath,
          childWritten,
        });
        return { outcome: 'skipped', child: null, duplicate: false };
      }
      await host.replacementFault?.('parent-dead');
      try {
        await host.replacementIoFault?.('clear-pending');
        await rm(pendingPath, { force: true });
      } catch (clearError) {
        throw new LocalLayerError(
          'storage_full',
          `replacement pending 清理失败（${(clearError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：parent/child 已一致，pending 待 recovery 幂等清理`,
        );
      }
      await host.replacementFault?.('pending-cleared');
      return { outcome: 'dead', child, duplicate: false };
  }

/** 原子移除可执行路径（rename 到非 .json aside 后再删），避免 rm 失败留下 active leaf。 */
export async function removeExecutablePath(path: string): Promise<void> {
    const aside = `${path}.removing-${process.pid}-${randomUUID()}`;
    try {
      await rename(path, aside);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
      throw error;
    }
    await rm(aside, { force: true }).catch(() => undefined);
  }

/**
   * replacement 回滚：先 restore parent 成功，再清 child，最后清 pending。
   * 任意步骤失败都保留 pending/child 组合，使 recovery 仍可收口为单一 executable leaf。
   */
export async function rollbackReplacementToParent(host: OutboxHost, {
    parentPath,
    parent,
    pendingPath,
    childPath,
    childWritten,
  }: {
    parentPath: string;
    parent: OutboxItem;
    pendingPath: string;
    childPath: string;
    childWritten: boolean;
  }): Promise<void> {
    if (childWritten) {
      // parent 在 pending+intent 中保持 non-executable；child 清理成功后才发布 active parent，
      // 任一步二次失败都不会出现 parent+child 双 active leaf。
      try {
        await host.replacementIoFault?.('clear-child');
        await host.removeExecutablePath(childPath);
      } catch (error) {
        throw new LocalLayerError(
          'storage_full',
          `replacement rollback clear child 失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：保留 pending/intent 与 child 待恢复`,
        );
      }
    }
    try {
      await host.replacementIoFault?.('restore-parent');
      await writeJsonAtomic(parentPath, parent);
    } catch (error) {
      throw new LocalLayerError(
        'storage_full',
        `replacement rollback restore parent 失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：保留 pending/intent 待恢复`,
      );
    }
    try {
      await host.replacementIoFault?.('clear-pending');
      await rm(pendingPath, { force: true });
    } catch (error) {
      // pending 仍含 intent：移除恢复的 parent，保持 recovery 单一事实来源。
      await host.removeExecutablePath(parentPath).catch(() => undefined);
      throw new LocalLayerError(
        'storage_full',
        `replacement rollback clear pending 失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
      );
    }
  }

/**
   * 启动 recovery：只执行 accepted intent；prepared intent 一律清除。
   * 先把所有 intent 收口，再强制每个 lineage 至多一个可执行 leaf。
   */
  /**
   * C1.1 replacement intent recovery：只处理 accepted replacementIntent。
   * parent 可能仍在 active（intent-prepared 崩溃）或已在 pending-replacements；
   * 统一在 lineage lock 内恢复为 child active + parent dead，绝不留双 active leaf。
   */
export async function recoverReplacementsUnlocked(host: OutboxHost, now: number, blocked: ReadonlySet<string> = new Set()): Promise<void> {
    const active = await host.readRawItems(host.root);
    const activeIntents = active.filter((item) => (
      isReplacementIntent(item.replacementIntent) && !host.isBlockedLineageItem(item, blocked)
    ));
    const handled = new Set<string>();
    for (const item of activeIntents) {
      const lineageRootId = item.lineageRootId ?? item.id;
      await host.withLineageLock(lineageRootId, `replace_recovery_${randomUUID()}`, now, async () => {
        const current = await readJsonFile<OutboxItem>(host.pathFor(item.id));
        if (!isOutboxItem(current) || !isReplacementIntent(current.replacementIntent)
          || host.isBlockedLineageItem(current, blocked)) return;
        await ensurePrivateDir(host.replacementPendingRoot);
        await rename(host.pathFor(current.id), host.replacementPendingPathFor(current.id));
        await host.finishReplacementPending(current.id, now);
        handled.add(current.id);
      });
    }

    const entries = await readdir(host.replacementPendingRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const id = entry.name.slice(0, -'.json'.length);
      if (handled.has(id)) continue;
      const pendingItem = await readJsonFile<OutboxItem>(host.replacementPendingPathFor(id));
      if (!isOutboxItem(pendingItem) || !isReplacementIntent(pendingItem.replacementIntent)) continue;
      if (host.isBlockedLineageItem(pendingItem, blocked)) continue;
      const lineageRootId = pendingItem.lineageRootId ?? pendingItem.id;
      await host.withLineageLock(lineageRootId, `replace_recovery_${randomUUID()}`, now, async () => {
        await host.finishReplacementPending(id, now);
      });
    }
  }

export async function finishReplacementPending(host: OutboxHost, id: string, now: number): Promise<void> {
    const pendingPath = host.replacementPendingPathFor(id);
    const pendingItem = await readJsonFile<OutboxItem>(pendingPath);
    const intent = pendingItem?.replacementIntent;
    if (!isOutboxItem(pendingItem) || !isReplacementIntent(intent)) {
      if (pendingItem) {
        throw new LocalLayerError('rotation_conflict', 'replacement pending 文件缺少合法 intent');
      }
      return;
    }
    const child = intent.child;
    if (!isOutboxItem(child)
      || child.requestId !== intent.childRequestId
      || outboxBodyHash(child.body) !== intent.childBodyHash
      || child.lineageRootId !== (pendingItem.lineageRootId ?? pendingItem.id)
      || child.parentId !== pendingItem.id
      || child.generation !== (pendingItem.generation ?? 0)
      || child.splitDepth !== (pendingItem.splitDepth ?? 0) + 1
      || child.createdAt <= pendingItem.createdAt
      || child.meta?.replacementOf !== pendingItem.id) {
      throw new LocalLayerError('rotation_conflict', 'replacement intent 的 child tuple 不一致');
    }
    const sameDefinition = (entry: OutboxItem): boolean => entry.requestId === child.requestId
      && entry.endpoint === child.endpoint && entry.method === child.method
      && stableJson(entry.body) === stableJson(child.body)
      && outboxBodyHash(entry.body) === outboxBodyHash(child.body);
    const sameTuple = (entry: OutboxItem, state: 'active' | 'dead'): boolean => (
      entry.id === child.id
      && entry.lineageRootId === child.lineageRootId
      && entry.parentId === child.parentId
      && entry.generation === child.generation
      && entry.splitDepth === child.splitDepth
      && entry.meta?.replacementOf === pendingItem.id
      && entry.state === state
      && entry.createdAt === child.createdAt
      && entry.expiresAt === child.expiresAt
    );
    const childPath = host.pathFor(child.id);
    const existingChild = await readJsonFile<OutboxItem>(childPath);
    const existingDeadChild = await readJsonFile<OutboxItem>(host.deadPathFor(child.id));
    if (isOutboxItem(existingChild)) {
      if (!sameDefinition(existingChild) || !sameTuple(existingChild, 'active')) {
        throw new LocalLayerError('rotation_conflict', 'replacement recovery child 定义/lineage 不一致');
      }
    } else if (isOutboxItem(existingDeadChild)) {
      if (!sameDefinition(existingDeadChild) || !sameTuple(existingDeadChild, 'dead')) {
        throw new LocalLayerError('rotation_conflict', 'replacement recovery dead child 定义/lineage 不一致');
      }
    } else {
      const remaining = (await host.readItems()).filter((entry) => entry.id !== child.id);
      const childBytes = itemBytes(child);
      const remainingBytes = remaining.reduce((total, entry) => total + itemBytes(entry), 0);
      if (remaining.length + 1 > host.maxItems || remainingBytes + childBytes > host.maxBytes) {
        throw new LocalLayerError('outbox_full', 'replacement recovery 无法容纳 child');
      }
      await writeJsonAtomic(childPath, child);
    }
    const deadParent: OutboxItem = { ...pendingItem };
    delete deadParent.replacementIntent;
    if (!await host.deadLetterUnlocked(deadParent, intent.error, intent.failure)) {
      throw new LocalLayerError('rotation_conflict', 'replacement recovery 无法退休 parent');
    }
    await rm(pendingPath, { force: true }).catch(() => undefined);
    void now;
  }

/** S2 deletion rebatch 子项定义（由 outbox-replayer 按确定性公式构造）。 */
export interface DeletionRebatchChild {
  id: string;
  requestId: string;
  endpoint: string;
  method: 'GET' | 'POST';
  body: unknown;
  createdAt: number;
  expiresAt?: number;
  meta?: OutboxItem['meta'];
  lineageRootId?: string;
  generation?: number;
  splitDepth?: number;
}

export interface DeletionReplacementResult {
  outcome: 'replaced' | 'duplicate' | 'skipped';
  children: OutboxItem[];
}

function deletionChildOf(parent: OutboxItem, child: DeletionRebatchChild): OutboxItem {
  return {
    version: 1,
    id: child.id,
    requestId: child.requestId,
    endpoint: child.endpoint.startsWith('/') ? child.endpoint : `/${child.endpoint}`,
    method: child.method,
    body: minimizeOutboxValue(child.body),
    createdAt: child.createdAt,
    ...(typeof child.expiresAt === 'number' && child.expiresAt > 0 ? { expiresAt: child.expiresAt } : {}),
    attempts: 0,
    lastAttemptAt: null,
    lastError: null,
    lineageRootId: child.lineageRootId ?? child.id,
    generation: child.generation ?? parent.generation ?? 0,
    splitDepth: child.splitDepth ?? (parent.splitDepth ?? 0) + 1,
    // 多 (endpoint,cls) sibling 子项各自独立 lineage root，不写 parentId：
    // 避免既有 enforceSingleExecutableLeaf 把并行兄弟子批按 parentId 归并成单 leaf。
    state: 'active',
    meta: minimizeOutboxValue(child.meta ?? {}) as NonNullable<OutboxItem['meta']>,
  };
}

function sameDeletionChildDefinition(a: OutboxItem, b: OutboxItem): boolean {
  return a.id === b.id
    && a.requestId === b.requestId
    && a.endpoint === b.endpoint
    && a.method === b.method
    && stableJson(a.body) === stableJson(b.body)
    && outboxBodyHash(a.body) === outboxBodyHash(b.body);
}

function sameDeletionChildLineage(a: OutboxItem, b: OutboxItem): boolean {
  return a.lineageRootId === b.lineageRootId
    && a.generation === b.generation
    && a.splitDepth === b.splitDepth
    && a.createdAt === b.createdAt
    && a.expiresAt === b.expiresAt;
}

/**
 * S2 §3.5 outbox 删除替换崩溃安全状态机（CD-W2-S2-REDESIGN-01 Design A）：
 *
 * 持久化 journal（位于 local root 的 deletion-replacement-journal.json，非 outbox 扫描目录）+
 * 原子 rename(active/<id>.json → replaced/<id>.json) + 双目录 fsync：
 * 任何进程 SIGKILL / 断电点都不存在同一 id 同时出现在 active/ 与 replaced/ 的窗口。
 *
 * 阶段（journal.phase）：
 *   prepared → children_written → parent_moved → parent_redacted/children_unblocking → 删除 journal entry
 *
 * 崩溃恢复真值表（仅按磁盘权威事实判定，journal 为加速/审计提示，过期 phase 绝不误导恢复方向）：
 *  T1 activeParent 缺失 & replaced 存在（新原子 rename 已过 P2 提交点） → COMMIT（补 redaction + 解 block + 清 journal）
 *  T2 activeParent 存在 & replaced 已是 deletion_rebatch（旧版 W2–W3 残留） → COMMIT（删 activeParent + 解 block）
 *  T3 activeParent 存在 & 无 committed deletion_rebatch replaced（P0/P1 窗口） → ABORT（删本次 blocked children，父原样保留可重试）
 *  T4 activeParent 缺失 & replaced 缺失（孤儿 blocked children） → ABORT/CLEAN（移除孤儿 blocked children，清 journal）
 */
export const DELETION_REBATCH_DUPLICATE_ERROR = 'lineage id 同时存在于多个状态目录，拒绝跨状态覆盖';

const DELETION_REPLACE_JOURNAL_FILE = 'deletion-replacement-journal.json';

type DeletionReplaceJournalPhase = 'prepared' | 'children_written' | 'parent_moved' | 'parent_redacted' | 'children_unblocking';

interface DeletionReplaceJournalEntry {
  parentId: string;
  childIds: string[];
  lineageRootId: string;
  phase: DeletionReplaceJournalPhase;
  createdAt: number;
  now: number;
  audit?: unknown[];
}

function deletionReplaceJournalPath(host: OutboxHost): string {
  return join(dirname(host.root), DELETION_REPLACE_JOURNAL_FILE);
}

function validJournalPhase(value: unknown): value is DeletionReplaceJournalPhase {
  return value === 'prepared' || value === 'children_written' || value === 'parent_moved'
    || value === 'parent_redacted' || value === 'children_unblocking';
}

async function readDeletionReplaceJournal(host: OutboxHost): Promise<Record<string, DeletionReplaceJournalEntry>> {
  const parsed = await readJsonFile<{ entries?: unknown }>(deletionReplaceJournalPath(host));
  const out: Record<string, DeletionReplaceJournalEntry> = {};
  if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
    return out;
  }
  for (const [key, raw] of Object.entries(parsed.entries as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.parentId !== 'string' || r.parentId.length === 0 || !Array.isArray(r.childIds)
      || !validJournalPhase(r.phase) || r.childIds.some((id) => typeof id !== 'string' || id.length === 0)) continue;
    out[r.parentId] = {
      parentId: r.parentId,
      childIds: [...new Set(r.childIds as string[])].sort(),
      lineageRootId: typeof r.lineageRootId === 'string' && r.lineageRootId.length > 0 ? r.lineageRootId : key,
      phase: r.phase,
      createdAt: typeof r.createdAt === 'number' ? r.createdAt : Date.now(),
      now: typeof r.now === 'number' ? r.now : Date.now(),
      ...(Array.isArray(r.audit) ? { audit: r.audit } : {}),
    };
  }
  return out;
}

async function writeDeletionReplaceJournalDurable(
  host: OutboxHost,
  entries: Record<string, DeletionReplaceJournalEntry>,
): Promise<void> {
  const path = deletionReplaceJournalPath(host);
  const keys = Object.keys(entries);
  if (keys.length === 0) {
    await rm(path, { force: true });
    await fsyncDirectoriesOnce([dirname(path)]).catch(() => undefined);
    return;
  }
  await writeJsonAtomic(path, { version: 1, entries });
  await fsyncDirectoriesOnce([dirname(path)]).catch(() => undefined);
}

function withMetaWithoutLineageError(item: OutboxItem, clearAllDeletionErrors: boolean): OutboxItem {
  const meta = item.meta ? { ...(item.meta as Record<string, unknown>) } : undefined;
  if (!meta) return item;
  const err = meta.lineageNormalizationError;
  const shouldClear = typeof err === 'string'
    && (err === DELETION_REBATCH_DUPLICATE_ERROR || clearAllDeletionErrors);
  if (!shouldClear) return item;
  delete meta.lineageNormalizationError;
  const next: Record<string, unknown> = { ...(item as unknown as Record<string, unknown>) };
  if (Object.keys(meta).length === 0) delete next.meta;
  else next.meta = meta;
  return next as unknown as OutboxItem;
}

async function cleanupDeletionReplaceTempFiles(host: OutboxHost, parentId: string): Promise<void> {
  const prefix = `.rebatch-retired-${parentId}-`;
  const names = await readdir(host.replacedRoot).catch(() => [] as string[]);
  for (const name of names) {
    if (name.startsWith(prefix) && name.endsWith('.tmp')) {
      await rm(join(host.replacedRoot, name), { force: true }).catch(() => undefined);
    }
  }
}

/**
 * 不加 exclusive / rotation lock / lineage lock 的内部单父项收口；
 * 调用方（reconcileDeletionReplacementsUnderLock）负责持 host.exclusive + mutation lock，并按需持有 lineage locks。
 */
async function reconcileOneDeletionReplaceParentUnlocked(
  host: OutboxHost,
  parentId: string,
  now: number,
  journal: Record<string, DeletionReplaceJournalEntry>,
): Promise<{ unblocked: number; aborted: number; journalDirty: boolean }> {
  const entry = journal[parentId];
  const parentPath = host.pathFor(parentId);
  const replacedPath = host.replacedPathFor(parentId);
  const activeParent = await readJsonFile<OutboxItem>(parentPath);
  const replacedParent = await readJsonFile<OutboxItem>(replacedPath);
  const hasActiveParent = isOutboxItem(activeParent);
  const hasReplacedFile = isOutboxItem(replacedParent);
  const replacedReason = hasReplacedFile
    ? (replacedParent as unknown as { replacedReason?: unknown }).replacedReason : undefined;
  const replacedIsDeletionCommitted = hasReplacedFile && replacedReason === 'deletion_rebatch';

  // 收集该 parent 下所有带 blockedByParent 的 active 子项及 journal/replacedChildren 声明的 childIds。
  const activeAll = await host.readRawItems(host.root);
  const blockedChildrenIds = new Set<string>();
  for (const item of activeAll) {
    if (blockedByParentOf(item) === parentId) blockedChildrenIds.add(item.id);
  }
  const declaredChildIds = new Set<string>(entry?.childIds ?? []);
  for (const id of blockedChildrenIds) declaredChildIds.add(id);
  const replacedChildrenRaw = hasReplacedFile
    ? (replacedParent as unknown as { replacedChildren?: unknown }).replacedChildren : undefined;
  if (Array.isArray(replacedChildrenRaw)) {
    for (const id of replacedChildrenRaw) if (typeof id === 'string' && id.length > 0 && id !== parentId) declaredChildIds.add(id);
  }
  const allChildIds = [...declaredChildIds].filter((id) => id !== parentId).sort();

  // T1：原子 rename 已提交（active 无父、replaced 有该父文件）→ COMMIT。
  // T2：旧版复制写残留（active 父与 replaced 均存在且 replacedReason=deletion_rebatch）→ COMMIT。
  const commit = (hasReplacedFile && !hasActiveParent && (replacedIsDeletionCommitted || Boolean(entry) || blockedChildrenIds.size > 0))
    || (hasActiveParent && replacedIsDeletionCommitted);

  let unblocked = 0;
  let aborted = 0;
  let journalDirty = false;

  if (!commit) {
    // T3 / T4：替换未提交或孤儿 blocked children——父若 active 则保持原样可重试，仅清理 blocked children。
    for (const childId of allChildIds) {
      if (!blockedChildrenIds.has(childId)) continue;
      const childPath = host.pathFor(childId);
      const cur = await readJsonFile<OutboxItem>(childPath);
      if (isOutboxItem(cur) && blockedByParentOf(cur) === parentId) {
        await host.removeExecutablePath(childPath);
        aborted += 1;
      }
    }
    // 旧版曾给未提交的 active 父打上跨目录重复错误 marker 时清除之（其子已清、replaced 未提交，父不再重复）。
    if (hasActiveParent && !hasReplacedFile) {
      const cleanedParent = withMetaWithoutLineageError(activeParent as OutboxItem, false);
      if (cleanedParent !== activeParent) {
        await writeJsonAtomic(parentPath, cleanedParent);
      }
    }
    await fsyncDirectoriesOnce([host.root]).catch(() => undefined);
    if (entry) {
      delete journal[parentId];
      journalDirty = true;
    }
    await cleanupDeletionReplaceTempFiles(host, parentId);
    return { unblocked, aborted, journalDirty };
  }

  // COMMIT：active 父必须消失、replaced 必须是已脱敏 `replaced` 记录、children 解除 blocked（并清除替换诱发的 lineageNormalizationError）。
  if (hasActiveParent) {
    await host.removeExecutablePath(parentPath);
  }
  const effectiveChildIdsForRecord = allChildIds.length > 0
    ? allChildIds
    : (Array.isArray(replacedChildrenRaw) ? (replacedChildrenRaw as unknown[]).filter((x): x is string => typeof x === 'string') : []);
  const replacedNeedsRedact = !hasReplacedFile || !replacedIsDeletionCommitted
    || (replacedParent as unknown as { state?: unknown }).state !== 'replaced'
    || (replacedParent && typeof (replacedParent as unknown as { body?: unknown }).body === 'object'
      && Object.keys(((replacedParent as unknown as { body?: Record<string, unknown> }).body) ?? {}).length > 0);
  if (hasReplacedFile && replacedNeedsRedact) {
    const redactedBase = deletionReplacedParent(
      replacedParent as OutboxItem,
      effectiveChildIdsForRecord,
      entry?.now ?? (replacedParent as unknown as { replacedAt?: number }).replacedAt ?? now,
    );
    const rec = redactedBase as unknown as Record<string, unknown>;
    if (entry?.audit && entry.audit.length > 0) rec.deletionRebatchAudit = entry.audit;
    await writeJsonAtomic(replacedPath, redactedBase);
  }

  for (const childId of allChildIds) {
    const childPath = host.pathFor(childId);
    const child = await readJsonFile<OutboxItem>(childPath);
    if (!isOutboxItem(child)) continue;
    let next = withoutBlockedByParent(child);
    const isDeletionChildMeta = (next.meta as Record<string, unknown> | undefined)?.rebatch === true;
    next = withMetaWithoutLineageError(next, isDeletionChildMeta);
    const changed = blockedByParentOf(child) !== undefined || next !== child || JSON.stringify(next.meta ?? null) !== JSON.stringify(child.meta ?? null);
    if (changed) {
      await writeJsonAtomic(childPath, next);
      unblocked += 1;
    }
  }
  await fsyncDirectoriesOnce([host.root, host.replacedRoot]).catch(() => undefined);
  await cleanupDeletionReplaceTempFiles(host, parentId);
  if (entry) {
    delete journal[parentId];
    journalDirty = true;
  }
  return { unblocked, aborted, journalDirty };
}

/**
 * 不加任何 exclusive / rotation lock 的内部总收口（供 normalizeLineagesUnlocked 与公共 wrapper 在已持锁上下文调用）。
 */
export async function reconcileDeletionReplacementsUnderLock(
  host: OutboxHost,
  now = host.now(),
): Promise<{ unblocked: number; aborted: number }> {
  const journal = await readDeletionReplaceJournal(host);
  const activeRaw = await host.readRawItems(host.root);
  const replacedRaw = await host.readReplacedItems();
  const parentIds = new Set<string>(Object.keys(journal));
  for (const item of activeRaw) {
    const pid = blockedByParentOf(item);
    if (pid) parentIds.add(pid);
  }
  for (const item of replacedRaw) {
    const r = item as unknown as { replacedReason?: unknown };
    if (r.replacedReason === 'deletion_rebatch') parentIds.add(item.id);
  }

  let unblocked = 0;
  let aborted = 0;
  let journalDirty = false;
  const owner = `del_reconcile_${randomUUID()}`;

  for (const parentId of [...parentIds].sort()) {
    const entry = journal[parentId];
    const lineageRoots = new Set<string>([entry?.lineageRootId ?? parentId]);
    for (const c of activeRaw) {
      if (blockedByParentOf(c) === parentId || c.id === parentId) {
        lineageRoots.add(c.lineageRootId ?? c.id);
        if (entry?.childIds.includes(c.id)) lineageRoots.add(c.id);
      }
    }
    if (entry) for (const cid of entry.childIds) lineageRoots.add(cid);
    const roots = [...lineageRoots];
    const result = await host.withLineageLocks(roots, owner, now, async () =>
      reconcileOneDeletionReplaceParentUnlocked(host, parentId, now, journal));
    unblocked += result.unblocked;
    aborted += result.aborted;
    if (result.journalDirty) journalDirty = true;
  }

  // 兼容旧版已解 block 但残留 lineageNormalizationError 的子项：仅当该 child.id 明确出现在某 deletion_rebatch replaced 父的
  // replacedChildren 中且 active 无同名父文件冲突时清除替换诱发的错误栅栏。
  const committedChildIds = new Set<string>();
  for (const item of replacedRaw) {
    const r = item as unknown as { replacedReason?: unknown; replacedChildren?: unknown };
    if (r.replacedReason === 'deletion_rebatch' && Array.isArray(r.replacedChildren)) {
      for (const id of r.replacedChildren) if (typeof id === 'string') committedChildIds.add(id);
    }
  }
  if (committedChildIds.size > 0) {
    const afterActive = await host.readRawItems(host.root);
    for (const item of afterActive) {
      if (!committedChildIds.has(item.id)) continue;
      const err = (item.meta as Record<string, unknown> | undefined)?.lineageNormalizationError;
      if (err !== DELETION_REBATCH_DUPLICATE_ERROR) continue;
      await host.withLineageLocks([item.lineageRootId ?? item.id], owner, now, async () => {
        const cur = await readJsonFile<OutboxItem>(host.pathFor(item.id));
        if (!isOutboxItem(cur)) return;
        const cleaned = withMetaWithoutLineageError(cur, false);
        if (cleaned !== cur) {
          await writeJsonAtomic(host.pathFor(item.id), cleaned);
          host.lineagesNormalized = false;
        }
      });
    }
  }

  if (journalDirty) await writeDeletionReplaceJournalDurable(host, journal);
  return { unblocked, aborted };
}

/**
 * S2 §3.5 outbox 原子替换：journal → 写 blocked children → 原子 rename 父到 replaced/ + 双目录 fsync
 * → 原子覆盖脱敏 replaced 父 → 原子解子 block → 清 journal。
 * 任何 SIGKILL 窗口均无 active/replaced 同 id 双文件、无父子同时可租、无永久 lineageNormalizationError。
 */
export async function replaceForDeletion(
  host: OutboxHost,
  parentId: string,
  children: readonly DeletionRebatchChild[],
  options: { owner?: string; now?: number; audit?: readonly unknown[] } = {},
): Promise<DeletionReplacementResult> {
  const now = options.now ?? host.now();
  if (children.length === 0) {
    throw new LocalLayerError('invalid_outbox_item', 'deletion rebatch 需要至少一个 child');
  }
  const ids = new Set<string>();
  for (const child of children) {
    if (!OUTBOX_ITEM_RE.test(child.id) || child.id === parentId || ids.has(child.id)) {
      throw new LocalLayerError('invalid_outbox_item', 'deletion rebatch child id 非法或重复');
    }
    ids.add(child.id);
  }
  return host.exclusive(async () => {
    if (host.recoveryBlockedFlag) return { outcome: 'skipped', children: [] };
    await host.init();
    const mutationOwner = `deletion_replace_mut_${randomUUID()}`;
    try {
      await host.acquireRotationLock(host.rotationLockPath(), 'mutation', mutationOwner, now);
    } catch (error) {
      if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
        return { outcome: 'skipped', children: [] };
      }
      throw error;
    }
    try {
      if (!host.lineagesNormalized) {
        const report = await host.normalizeLineagesUnlocked(now);
        host.assertNormalizationApplied(report);
      }
      let activeParent = await readJsonFile<OutboxItem>(host.pathFor(parentId));
      // 若存在本父项上次未完成 journal，先在锁内幂等收口再判定。
      {
        const preJournal = await readDeletionReplaceJournal(host);
        if (preJournal[parentId]) {
          await host.withLineageLocks([preJournal[parentId]!.lineageRootId, parentId], mutationOwner, now, async () => {
            const journalMap = await readDeletionReplaceJournal(host);
            const r = await reconcileOneDeletionReplaceParentUnlocked(host, parentId, now, journalMap);
            if (r.journalDirty) await writeDeletionReplaceJournalDurable(host, journalMap);
          });
          activeParent = await readJsonFile<OutboxItem>(host.pathFor(parentId));
        }
      }
      if (!isOutboxItem(activeParent)) {
        const replacedParent = await readJsonFile<OutboxItem>(host.replacedPathFor(parentId));
        const replacedChildren = Array.isArray((replacedParent as unknown as { replacedChildren?: unknown })?.replacedChildren)
          ? ((replacedParent as unknown as { replacedChildren: unknown[] }).replacedChildren.filter((v): v is string => typeof v === 'string'))
          : [];
        if (isOutboxItem(replacedParent)
          && (replacedParent as unknown as { replacedReason?: unknown }).replacedReason === 'deletion_rebatch'
          && children.every((child) => replacedChildren.includes(child.id))) {
          const resolved: OutboxItem[] = [];
          for (const child of children) {
            const expected = deletionChildOf(replacedParent, child);
            const existing = await readJsonFile<OutboxItem>(host.pathFor(child.id));
            if (!isOutboxItem(existing)) return { outcome: 'skipped', children: [] };
            const unblocked = withoutBlockedByParent(existing);
            if (blockedByParentOf(existing) !== undefined) {
              await writeJsonAtomic(host.pathFor(child.id), unblocked);
            }
            if (!sameDeletionChildDefinition(unblocked, expected)) {
              throw new LocalLayerError('outbox_conflict', 'deletion rebatch 已存在 child 与定义不一致');
            }
            resolved.push(unblocked);
          }
          await fsyncDirectoriesOnce([host.root]).catch(() => undefined);
          return { outcome: 'duplicate', children: resolved };
        }
        return { outcome: 'skipped', children: [] };
      }
      const parent = activeParent;
      if (!isExecutableOutboxState(parent.state)
        || parent.replacedBy
        || isReplacementIntent(parent.replacementIntent)
        || isRotationIntent(parent.rotationIntent)
        || !host.lifecycleAllows(parent)) {
        return { outcome: 'skipped', children: [] };
      }
      if (options.owner !== undefined) {
        if (parent.replayLeaseOwner !== options.owner) return { outcome: 'skipped', children: [] };
        if (typeof parent.replayLeaseUntil === 'number' && parent.replayLeaseUntil <= now) {
          return { outcome: 'skipped', children: [] };
        }
      }
      const lineageRootId = parent.lineageRootId ?? parent.id;
      const lineageOwner = `deletion_replace_${randomUUID()}`;
      try {
        return await host.withLineageLocks([lineageRootId], lineageOwner, now, async () => {
          if (!host.lifecycleWorkOpen() || !host.lifecycleAllows(parent)) {
            return { outcome: 'skipped', children: [] };
          }
          const current = await readJsonFile<OutboxItem>(host.pathFor(parentId));
          if (!isOutboxItem(current) || !isExecutableOutboxState(current.state)
            || current.replacedBy || !host.lifecycleAllows(current)) {
            return { outcome: 'skipped', children: [] };
          }
          const built = children.map((child) => deletionChildOf(current, child));
          for (const expected of built) {
            const existing = await readJsonFile<OutboxItem>(host.pathFor(expected.id));
            if (isOutboxItem(existing)) {
              if (!sameDeletionChildDefinition(existing, expected)
                || !sameDeletionChildLineage(existing, expected)
                || !isExecutableOutboxState(existing.state)) {
                throw new LocalLayerError('outbox_conflict', 'deletion rebatch child 定义/lineage 不一致');
              }
              continue;
            }
            const dead = await readJsonFile<OutboxItem>(host.deadPathFor(expected.id));
            const replaced = await readJsonFile<OutboxItem>(host.replacedPathFor(expected.id));
            if (isOutboxItem(dead) || isOutboxItem(replaced)) {
              throw new LocalLayerError('outbox_conflict', 'deletion rebatch child id 已终态占位');
            }
          }
          const childIds = new Set(built.map((child) => child.id));
          const remaining = (await host.readItems())
            .filter((entry) => entry.id !== current.id && !childIds.has(entry.id));
          const remainingBytes = remaining.reduce((total, entry) => total + itemBytes(entry), 0);
          const addedBytes = built.reduce((total, entry) => total + itemBytes(withBlockedByParent(entry, current.id)), 0);
          if (remaining.length + built.length > host.maxItems
            || remainingBytes + addedBytes > host.maxBytes) {
            throw new LocalLayerError('outbox_full', 'outbox 无法容纳 deletion rebatch children；原项保持活动');
          }

          // 预生成脱敏父对象（不落正式 .json 路径）；提交点由 P2 的 rename 决定，脱敏文件为可丢弃优化提示。
          const retired = deletionReplacedParent(current, built.map((child) => child.id), now);
          if (Array.isArray(options.audit) && options.audit.length > 0) {
            (retired as unknown as Record<string, unknown>).deletionRebatchAudit = options.audit;
          }
          const stagedTempPath = join(host.replacedRoot, `.rebatch-retired-${current.id}-${randomUUID()}.tmp`);
          await writeJsonAtomic(stagedTempPath, retired);
          await fsyncDirectoriesOnce([host.replacedRoot]).catch(() => undefined);

          const journalPath = deletionReplaceJournalPath(host);
          void journalPath;
          const journalMap = await readDeletionReplaceJournal(host);
          const entry: DeletionReplaceJournalEntry = {
            parentId: current.id,
            childIds: built.map((child) => child.id).sort(),
            lineageRootId: lineageRootId,
            phase: 'prepared',
            createdAt: now,
            now,
            ...(Array.isArray(options.audit) && options.audit.length > 0 ? { audit: options.audit as unknown[] } : {}),
          };
          journalMap[current.id] = entry;
          await writeDeletionReplaceJournalDurable(host, journalMap);
          await host.deletionReplacementFault?.('journal-prepared');

          let movedToReplaced = false;
          const parentPath = host.pathFor(current.id);
          const replacedPath = host.replacedPathFor(current.id);
          try {
            // P1：写入带 blockedByParent 的子项（不可租）。
            for (const child of built) {
              const childPath = host.pathFor(child.id);
              const existing = await readJsonFile<OutboxItem>(childPath);
              if (isOutboxItem(existing)) continue;
              await writeJsonAtomic(childPath, withBlockedByParent(child, current.id));
            }
            await fsyncDirectoriesOnce([host.root]).catch(() => undefined);
            entry.phase = 'children_written';
            journalMap[current.id] = { ...entry };
            await writeDeletionReplaceJournalDurable(host, journalMap);
            await host.deletionReplacementFault?.('children-written');

            // P2：同文件系统原子 rename——active/<id>.json 消失与 replaced/<id>.json> 出现是同一原子时刻。
            await rename(parentPath, replacedPath);
            movedToReplaced = true;
            await fsyncDirectoriesOnce([host.root, host.replacedRoot]);
            entry.phase = 'parent_moved';
            journalMap[current.id] = { ...entry };
            await writeDeletionReplaceJournalDurable(host, journalMap);
            await host.deletionReplacementFault?.('parent-moved');

            // P3：原子覆盖脱敏父记录并 fsync。
            await writeJsonAtomic(replacedPath, retired);
            await fsyncDirectoriesOnce([host.replacedRoot]);
            await rm(stagedTempPath, { force: true }).catch(() => undefined);
            entry.phase = 'parent_redacted';
            journalMap[current.id] = { ...entry };
            await writeDeletionReplaceJournalDurable(host, journalMap);
            await host.deletionReplacementFault?.('parent-replaced');

            // P4：逐子原子解除 blockedByParent（崩溃残留由 reconcile 幂等补齐）。
            entry.phase = 'children_unblocking';
            journalMap[current.id] = { ...entry };
            await writeDeletionReplaceJournalDurable(host, journalMap);
            for (const child of built) {
              const childPath = host.pathFor(child.id);
              const currentChild = await readJsonFile<OutboxItem>(childPath);
              if (!isOutboxItem(currentChild)) continue;
              if (blockedByParentOf(currentChild) !== undefined) {
                await writeJsonAtomic(childPath, withoutBlockedByParent(currentChild));
              }
              // 每原子解除一个子项后回调：第 k 次触发即“已解锁 k 个、尚余 N-k 个仍 blocked”的精确中点。
              await host.deletionReplacementFault?.('children-unblocking');
            }
            await fsyncDirectoriesOnce([host.root]);

            // P5：移除 journal entry 并 fsync local root。
            delete journalMap[current.id];
            await writeDeletionReplaceJournalDurable(host, journalMap);
            await host.deletionReplacementFault?.('children-unblocked');

            const finalized: OutboxItem[] = [];
            for (const child of built) {
              const stored = await readJsonFile<OutboxItem>(host.pathFor(child.id));
              finalized.push(isOutboxItem(stored) ? stored : child);
            }
            return { outcome: 'replaced', children: finalized };
          } catch (error) {
            // 进程内异常（非 SIGKILL）回滚仅限 P2 提交点之前：父仍在 active，移除本次写入的 blocked children 与 journal。
            if (!movedToReplaced) {
              for (const childId of built.map((child) => child.id)) {
                const childPath = host.pathFor(childId);
                const child = await readJsonFile<OutboxItem>(childPath);
                if (isOutboxItem(child) && blockedByParentOf(child) === current.id) {
                  await host.removeExecutablePath(childPath).catch(() => undefined);
                }
              }
              await fsyncDirectoriesOnce([host.root]).catch(() => undefined);
              const rollbackJournal = await readDeletionReplaceJournal(host);
              delete rollbackJournal[current.id];
              await writeDeletionReplaceJournalDurable(host, rollbackJournal).catch(() => undefined);
              await cleanupDeletionReplaceTempFiles(host, current.id);
            }
            throw error;
          }
        });
      } catch (error) {
        if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
          return { outcome: 'skipped', children: [] };
        }
        throw error;
      }
    } finally {
      await host.releaseRotationLock(host.rotationLockPath(), mutationOwner);
    }
  });
}

/**
 * 启动/replay 前幂等收口 deletion rebatch 的所有窗口（公共入口：持有 host.exclusive + mutation rotation lock）。
 */
export async function reconcileDeletionReplacements(
  host: OutboxHost,
  now = host.now(),
): Promise<{ unblocked: number; aborted: number }> {
  if (host.recoveryBlockedFlag) return { unblocked: 0, aborted: 0 };
  return host.exclusive(async () => {
    if (host.recoveryBlockedFlag) return { unblocked: 0, aborted: 0 };
    await host.init();
    const owner = `del_rec_main_${randomUUID()}`;
    try {
      await host.acquireRotationLock(host.rotationLockPath(), 'mutation', owner, now);
    } catch (error) {
      if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') {
        return { unblocked: 0, aborted: 0 };
      }
      throw error;
    }
    try {
      return await reconcileDeletionReplacementsUnderLock(host, now);
    } finally {
      await host.releaseRotationLock(host.rotationLockPath(), owner).catch(() => undefined);
    }
  });
}

/** 原子写入独立 quarantine dead 记录后移除 active 原子批（不建 needsFinalize marker、不清 extraction）。 */
export async function retireQuarantinedOutboxBatch(
  host: OutboxHost,
  originalId: string,
  quarantineRecords: readonly OutboxItem[],
  options: { owner?: string; now?: number } = {},
): Promise<boolean> {
  const now = options.now ?? host.now();
  return host.exclusive(async () => {
    if (host.recoveryBlockedFlag) return false;
    await host.init();
    const owner = `quar_retire_${randomUUID()}`;
    try {
      await host.acquireRotationLock(host.rotationLockPath(), 'mutation', owner, now);
    } catch (error) {
      if (error instanceof LocalLayerError && error.code === 'rotation_lock_held') return false;
      throw error;
    }
    try {
      const activePath = host.pathFor(originalId);
      const current = await readJsonFile<OutboxItem>(activePath);
      if (!isOutboxItem(current)) return false;
      if (options.owner !== undefined && current.replayLeaseOwner !== options.owner) return false;
      const roots = [...new Set(quarantineRecords.map((q) => q.id).concat([current.lineageRootId ?? current.id]))];
      return await host.withLineageLocks(roots, owner, now, async () => {
        for (const rec of quarantineRecords) {
          await writeJsonAtomic(host.deadPathFor(rec.id), rec);
        }
        await fsyncDirectoriesOnce([host.deadRoot]);
        await rm(activePath, { force: true });
        await fsyncDirectoriesOnce([host.root]);
        return true;
      });
    } finally {
      await host.releaseRotationLock(host.rotationLockPath(), owner).catch(() => undefined);
    }
  });
}

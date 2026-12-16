// Outbox C1.1 permanent-mixed replacement intent 与 recovery。
import { randomUUID } from 'node:crypto';
import { readdir, rename, rm } from 'node:fs/promises';
import { ensurePrivateDir, readJsonFile, writeJsonAtomic } from '../atomic-json.js';
import { type BoundedOutbox } from '../local-layer.js';
import { isExecutableOutboxState, isRotationIntent, outboxBodyHash } from '../outbox-rotation.js';
import { isOutboxItem, isReplacementIntent, itemBytes, minimizeOutboxValue, stableJson } from './codec.js';
import { OUTBOX_ITEM_RE, OUTBOX_MAX_QUEUE_MS } from './paths.js';
import { LocalLayerError, type OutboxEnqueueInput, type OutboxFailureView, type OutboxItem, type OutboxReplacementIntent, type OutboxReplacementResult } from './types.js';

/**
   * permanent-mixed 的原子替换边界：在同一 outbox 锁内先持久化（或复用）retry child，
   * 再把原项移入 dead。容量计算排除将被替换的原项；中途崩溃只会留下可幂等恢复的 child。
   */
export async function replaceWithRetryChild(host: BoundedOutbox, id: string,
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

export async function replaceWithRetryChildLocked(host: BoundedOutbox, id: string,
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
export async function rollbackReplacementToParent(host: BoundedOutbox, {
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
export async function recoverReplacementsUnlocked(host: BoundedOutbox, now: number, blocked: ReadonlySet<string> = new Set()): Promise<void> {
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

export async function finishReplacementPending(host: BoundedOutbox, id: string, now: number): Promise<void> {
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

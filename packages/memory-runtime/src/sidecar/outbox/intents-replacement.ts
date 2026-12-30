// Outbox C1.1 permanent-mixed replacement intent 与 recovery。
import { randomUUID } from 'node:crypto';
import { readdir, rename, rm } from 'node:fs/promises';
import { ensurePrivateDir, readJsonFile, writeJsonAtomic } from '../atomic-json.js';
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
 * S2 §3.5 outbox 原子替换：把 parent 退休到 replaced/（清正文与证据），
 * 写入带 blockedByParent 的 deletion rebatch 子项，再在同一临界区解除 block。
 * 任一步崩溃后由 reconcileDeletionReplacements 幂等收口；不产生 dead 父项。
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
      const parentPath = host.pathFor(parentId);
      const activeParent = await readJsonFile<OutboxItem>(parentPath);
      if (!isOutboxItem(activeParent)) {
        // 父项已退休（崩溃恢复/重复调用）：仅在 replaced 父项与全部 child 定义一致时幂等返回。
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
            // blockedByParent 可能在崩溃窗口残留；这里幂等解除。
            const unblocked = withoutBlockedByParent(existing);
            if (blockedByParentOf(existing) !== undefined) {
              await writeJsonAtomic(host.pathFor(child.id), unblocked);
            }
            if (!sameDeletionChildDefinition(unblocked, expected)) {
              throw new LocalLayerError('outbox_conflict', 'deletion rebatch 已存在 child 与定义不一致');
            }
            resolved.push(unblocked);
          }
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
        return await host.withLineageLock(lineageRootId, lineageOwner, now, async () => {
          if (!host.lifecycleWorkOpen() || !host.lifecycleAllows(parent)) {
            return { outcome: 'skipped', children: [] };
          }
          const current = await readJsonFile<OutboxItem>(parentPath);
          if (!isOutboxItem(current) || !isExecutableOutboxState(current.state)
            || current.replacedBy || !host.lifecycleAllows(current)) {
            return { outcome: 'skipped', children: [] };
          }
          const built = children.map((child) => deletionChildOf(current, child));
          const existingChildren: OutboxItem[] = [];
          for (const expected of built) {
            const childPath = host.pathFor(expected.id);
            const existing = await readJsonFile<OutboxItem>(childPath);
            if (isOutboxItem(existing)) {
              if (!sameDeletionChildDefinition(existing, expected)
                || !sameDeletionChildLineage(existing, expected)
                || !isExecutableOutboxState(existing.state)) {
                throw new LocalLayerError('outbox_conflict', 'deletion rebatch child 定义/lineage 不一致');
              }
              existingChildren.push(existing);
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
          const created: string[] = [];
          let parentRetired = false;
          try {
            for (const child of built) {
              const existing = await readJsonFile<OutboxItem>(host.pathFor(child.id));
              if (isOutboxItem(existing)) continue;
              await writeJsonAtomic(host.pathFor(child.id), withBlockedByParent(child, current.id));
              created.push(child.id);
            }
            await host.deletionReplacementFault?.('children-written');
            const retired = deletionReplacedParent(current, built.map((child) => child.id), now);
            if (Array.isArray(options.audit) && options.audit.length > 0) {
              // 无正文审计（仅 index/clientItemId/reason）：schema 坏项剔除记录随 replaced 父项留档。
              (retired as unknown as Record<string, unknown>).deletionRebatchAudit = options.audit;
            }
            await writeJsonAtomic(host.replacedPathFor(current.id), retired);
            await host.removeExecutablePath(parentPath);
            parentRetired = true;
            await host.deletionReplacementFault?.('parent-replaced');
            for (const child of built) {
              const childPath = host.pathFor(child.id);
              const currentChild = await readJsonFile<OutboxItem>(childPath);
              if (!isOutboxItem(currentChild)) continue;
              const unblocked = withoutBlockedByParent(currentChild);
              if (blockedByParentOf(currentChild) !== undefined) {
                await writeJsonAtomic(childPath, unblocked);
              }
            }
            await host.deletionReplacementFault?.('children-unblocked');
            const finalized: OutboxItem[] = [];
            for (const child of built) {
              const stored = await readJsonFile<OutboxItem>(host.pathFor(child.id));
              finalized.push(isOutboxItem(stored) ? stored : child);
            }
            return { outcome: 'replaced', children: finalized };
          } catch (error) {
            if (!parentRetired) {
              // parent 仍是唯一活动的可执行 leaf：清理本次/崩溃窗口写入的 blocked children 后重试。
              for (const childId of [...created, ...built.map((child) => child.id)]) {
                const childPath = host.pathFor(childId);
                const child = await readJsonFile<OutboxItem>(childPath);
                if (isOutboxItem(child) && blockedByParentOf(child) === current.id) {
                  await host.removeExecutablePath(childPath).catch(() => undefined);
                }
              }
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
 * 启动/重放前幂等收口 deletion rebatch 的崩溃窗口：
 * - parent 仍在 active 且未退休：中止未完成替换，清除 blocked children，parent 保持可重试；
 * - parent 已退休到 replaced/：解除 children 的 blockedByParent；
 * - 无主 blocked 孤儿：直接移除（从未可租，未产生网络副作用）。
 */
export async function reconcileDeletionReplacements(
  host: OutboxHost,
  now = host.now(),
): Promise<{ unblocked: number; aborted: number }> {
  if (host.recoveryBlockedFlag) return { unblocked: 0, aborted: 0 };
  return host.exclusive(async () => {
    if (host.recoveryBlockedFlag) return { unblocked: 0, aborted: 0 };
    await host.init();
    const active = await host.readRawItems(host.root);
    const blocked = active.filter((item) => blockedByParentOf(item) !== undefined);
    let unblocked = 0;
    let aborted = 0;
    for (const item of blocked) {
      const parentId = blockedByParentOf(item);
      if (!parentId) continue;
      const parentPath = host.pathFor(parentId);
      const activeParent = await readJsonFile<OutboxItem>(parentPath);
      const replacedParent = await readJsonFile<OutboxItem>(host.replacedPathFor(parentId));
      const retired = isOutboxItem(replacedParent)
        && (replacedParent as unknown as { replacedReason?: unknown }).replacedReason === 'deletion_rebatch';
      if (isOutboxItem(activeParent) && !retired) {
        await host.removeExecutablePath(host.pathFor(item.id)).catch(() => undefined);
        aborted += 1;
        continue;
      }
      if (retired) {
        if (isOutboxItem(activeParent)) {
          await host.removeExecutablePath(parentPath).catch(() => undefined);
        }
        const current = await readJsonFile<OutboxItem>(host.pathFor(item.id));
        if (!isOutboxItem(current)) continue;
        await writeJsonAtomic(host.pathFor(item.id), withoutBlockedByParent(current));
        unblocked += 1;
        continue;
      }
      // 孤儿 blocked child（父项既不在 active 也无 replaced 审计）：从未可租，安全移除。
      await host.removeExecutablePath(host.pathFor(item.id)).catch(() => undefined);
      aborted += 1;
    }
    void now;
    return { unblocked, aborted };
  });
}

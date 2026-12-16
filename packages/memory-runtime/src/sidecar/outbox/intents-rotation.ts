// Outbox C1 rotation intent 与恢复原语。
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import { readJsonFile, writeJsonAtomic } from '../atomic-json.js';
import { type BoundedOutbox } from '../local-layer.js';
import { OUTBOX_MAX_GENERATION, OUTBOX_ROTATION_LOCK_LEASE_MS, type OutboxRotationIntent, isExecutableOutboxState, isRotationIntent, outboxBodyHash } from '../outbox-rotation.js';
import { isOutboxItem, isReplacementIntent, itemBytes, minimizeOutboxValue, stableJson } from './codec.js';
import { OUTBOX_ITEM_RE, OUTBOX_MAX_QUEUE_MS, OUTBOX_REPLAY_LEASE_MS } from './paths.js';
import { LocalLayerError, type OutboxFailureView, type OutboxItem, type OutboxRotationInput, type OutboxRotationResult } from './types.js';

export function buildRotationChild(host: BoundedOutbox, parent: OutboxItem,
    input: OutboxRotationInput,
    now: number,): OutboxItem {
    const childId = input.childId ?? `ob_${randomUUID()}`;
    if (!OUTBOX_ITEM_RE.test(childId) || childId === parent.id) {
      throw new LocalLayerError('invalid_outbox_item', 'rotation child id 格式非法或与父项相同');
    }
    const createdAt = input.createdAt ?? now;
    const parentExpiresAt = typeof parent.expiresAt === 'number' && parent.expiresAt > 0
      ? parent.expiresAt
      : Number.POSITIVE_INFINITY;
    const expiresAt = Math.min(
      createdAt + OUTBOX_MAX_QUEUE_MS,
      typeof input.expiresAt === 'number' && input.expiresAt > 0
        ? input.expiresAt
        : parentExpiresAt,
    );
    const childMeta = input.meta
      ? minimizeOutboxValue(input.meta) as OutboxItem['meta']
      : undefined;
    if (childMeta) {
      delete childMeta.lineageResetAt;
      delete childMeta.lineageResetFromGeneration;
    }
    return {
      version: 1,
      id: childId,
      requestId: input.requestId,
      endpoint: input.endpoint.startsWith('/') ? input.endpoint : `/${input.endpoint}`,
      method: input.method ?? 'POST',
      body: minimizeOutboxValue(input.body),
      createdAt,
      expiresAt,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      lineageRootId: parent.lineageRootId ?? parent.id,
      generation: (parent.generation ?? 0) + 1,
      // 手动 rotation 不增加自动拆批深度；child 继承父项的 splitDepth。
      splitDepth: parent.splitDepth ?? 0,
      parentId: parent.id,
      state: 'active',
      ...(childMeta ? { meta: childMeta } : {}),
    };
  }

export async function clearRotationIntent(host: BoundedOutbox, path: string, _item?: OutboxItem): Promise<void> {
    const current = await readJsonFile<OutboxItem>(path);
    if (!isOutboxItem(current) || !current.rotationIntent) return;
    const next: OutboxItem = { ...current };
    delete next.rotationIntent;
    await writeJsonAtomic(path, next);
  }

export async function finalizeRotationParent(host: BoundedOutbox, parent: OutboxItem, childId: string): Promise<OutboxItem> {
    const path = host.replacedPathFor(parent.id);
    const current = await readJsonFile<OutboxItem>(path);
    const source = isOutboxItem(current) ? current : parent;
    // 保留 rotationIntent 直到 child 已落盘；否则 replaced-state -> child 之间崩溃无法恢复。
    const next: OutboxItem = {
      ...source,
      state: 'replaced',
      replacedBy: childId,
    };
    await writeJsonAtomic(path, next);
    return next;
  }

/**
   * 完成一个 accepted intent。调用方必须已持有 mutation lock（以及 lineage lock）。
   * 顺序：父项 rename -> 写 replaced 状态 -> child 原子写 active root -> 清 intent。
   * 任何阶段崩溃都可由 recoverRotations 幂等收口；replaced/ 永不重放。
   */
export async function completeRotation(host: BoundedOutbox, parent: OutboxItem,
    intent: OutboxRotationIntent<OutboxItem>,
    {
      now,
      inRoot,
    }: { now: number; inRoot: boolean },): Promise<OutboxRotationResult> {
    const child = intent.child;
    if (!isOutboxItem(child)) {
      throw new LocalLayerError('rotation_conflict', 'rotation intent 缺少完整 child');
    }
    if (child.requestId !== intent.childRequestId
      || outboxBodyHash(child.body) !== intent.childBodyHash) {
      throw new LocalLayerError('rotation_conflict', 'rotation child bodyHash/requestId 校验失败');
    }
    const rootChildPath = host.pathFor(child.id);
    const existingChild = await readJsonFile<OutboxItem>(rootChildPath);
    const existingDeadChild = await readJsonFile<OutboxItem>(host.deadPathFor(child.id));
    const childExecutable = isOutboxItem(existingChild) && isExecutableOutboxState(existingChild.state);
    const childExists = childExecutable || isOutboxItem(existingDeadChild);
    const sameChild = (entry: OutboxItem | null, state: 'active' | 'dead'): boolean => Boolean(entry)
      && entry!.id === child.id
      && entry!.requestId === intent.childRequestId
      && entry!.endpoint === child.endpoint
      && entry!.method === child.method
      && entry!.createdAt === child.createdAt
      && entry!.state === state
      && entry!.lineageRootId === child.lineageRootId
      && entry!.parentId === child.parentId
      && entry!.generation === child.generation
      && entry!.splitDepth === child.splitDepth
      && entry!.expiresAt === child.expiresAt
      && entry!.meta?.replacementOf === child.meta?.replacementOf
      && outboxBodyHash(entry!.body) === intent.childBodyHash;
    if ((isOutboxItem(existingChild) && !sameChild(existingChild, 'active'))
      || (isOutboxItem(existingDeadChild) && !sameChild(existingDeadChild, 'dead'))) {
      throw new LocalLayerError('rotation_conflict', 'rotation child id 已被不同定义的项占用');
    }

    if (inRoot) {
      if (childExecutable) {
        // 正常 crash 不会出现 parent+child 同时可执行；这是人工复活/未知写。
        const failure: OutboxFailureView = {
          code: 'lineage_conflict',
          message: 'parent 与 child 同时出现在 active root：父项 dead，需人工处理',
          at: now,
          retryable: false,
          disposition: 'permanent',
          stage: 'rotation',
        };
        await host.deadLetterUnlocked(parent, 'lineage_conflict', failure);
        throw new LocalLayerError('rotation_conflict', 'lineage 同时存在两个可执行 leaf');
      }
      const parentPath = host.pathFor(parent.id);
      const replacedPath = host.replacedPathFor(parent.id);
      const conflictingReplaced = await readJsonFile<OutboxItem>(replacedPath);
      if (isOutboxItem(conflictingReplaced)) {
        throw new LocalLayerError('rotation_conflict', 'replaced/ 已存在同 id 的退休父项');
      }
      await mkdir(host.replacedRoot, { recursive: true, mode: 0o700 });
      // 先让父项离开 active root；旧 reader 只会看到 child 或空。
      try {
        await rename(parentPath, replacedPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        throw new LocalLayerError('rotation_conflict', '父项在 rename 前已离开 active root');
      }
      await host.rotationFault?.('parent-renamed');
      const replacedParent: OutboxItem = {
        ...parent,
        state: 'replaced',
        replacedBy: child.id,
        ...(intent.accepted ? { rotationIntent: intent } : {}),
      };
      await writeJsonAtomic(replacedPath, replacedParent);
      await host.rotationFault?.('replaced-written');
    } else {
      // 父项已在 replaced/：把取代它的状态补齐（保留 intent），再写 child。
      await host.finalizeRotationParent(parent, child.id);
      await host.rotationFault?.('replaced-written');
    }

    if (!childExists) {
      try {
        await writeJsonAtomic(rootChildPath, child);
      } catch (error) {
        throw new LocalLayerError(
          'storage_full',
          `rotation child 写入失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
        );
      }
    }
    await host.rotationFault?.('child-written');

    const replacedPath = host.replacedPathFor(parent.id);
    const replaced = await readJsonFile<OutboxItem>(replacedPath);
    if (isOutboxItem(replaced)) {
      await host.clearRotationIntent(replacedPath, replaced);
    }
    await host.rotationFault?.('intent-cleared');
    // 成功的 rotation 消费 arm；后续启动的 C1 reader 可正常 replay。
    await rm(host.rotationArmPath(), { force: true }).catch(() => undefined);

    const finalChild = await readJsonFile<OutboxItem>(rootChildPath)
      ?? await readJsonFile<OutboxItem>(host.deadPathFor(child.id));
    const finalParent = await readJsonFile<OutboxItem>(replacedPath);
    if (!isOutboxItem(finalChild) || !isOutboxItem(finalParent)) {
      throw new LocalLayerError('rotation_conflict', 'rotation 完成后父/子项不可读');
    }
    return { parent: finalParent, child: finalChild };
  }

/**
   * C1 rotation：body-change 时在同一 lineage 内退休父项并创建 child。
   * C1 只允许显式 arm（readersStopped 确认）；readerFloor 不再自动放行。
   */
export async function rotateLineage(host: BoundedOutbox, input: OutboxRotationInput): Promise<OutboxRotationResult> {
    return host.exclusive(async () => {
      if (host.recoveryBlockedFlag) {
        throw new LocalLayerError('recovery_blocked', 'outbox recovery 尚未完成：拒绝 rotation');
      }
      await host.init();
      const now = input.now ?? host.now();
      const owner = `rot_${randomUUID()}`;
      await host.acquireRotationLock(host.rotationLockPath(), 'mutation', owner, now);
      try {
        return await host.rotateLineageWithMutationLock(input, now, owner);
      } finally {
        await host.releaseRotationLock(host.rotationLockPath(), owner);
      }
    });
  }

export async function rotateLineageWithMutationLock(host: BoundedOutbox, input: OutboxRotationInput,
    now: number,
    mutationOwner: string,): Promise<OutboxRotationResult> {
    if (!host.lineagesNormalized) {
      const report = await host.normalizeLineagesUnlocked(now);
      host.assertNormalizationApplied(report);
    }
    const parentPath = host.pathFor(input.parentId);
    const parent = await readJsonFile<OutboxItem>(parentPath);
    if (!isOutboxItem(parent)) {
      return host.rotateReplacedIdempotent(input, now);
    }
    const lineageRootId = parent.lineageRootId ?? parent.id;
    return await host.withLineageLock(lineageRootId, mutationOwner, now, async () => (
      host.rotateActiveParentLocked(input, now, {
        mutationOwner,
        lineageOwner: mutationOwner,
      })
    ));
  }

export async function rotateReplacedIdempotent(host: BoundedOutbox, input: OutboxRotationInput,
    now: number,): Promise<OutboxRotationResult> {
    const replaced = await readJsonFile<OutboxItem>(host.replacedPathFor(input.parentId));
    if (!isOutboxItem(replaced) || !replaced.replacedBy) {
      throw new LocalLayerError('rotation_parent_missing', 'rotation 父项不在 active root');
    }
    const existingChild = await readJsonFile<OutboxItem>(host.pathFor(replaced.replacedBy));
    if (!existingChild || !isExecutableOutboxState(existingChild.state)) {
      throw new LocalLayerError('rotation_parent_missing', 'rotation 父项不在 active root');
    }
    if (input.childId !== undefined && input.childId !== existingChild.id) {
      throw new LocalLayerError(
        'rotation_conflict',
        'replaced.replacedBy 幂等 child 与本次 input 的完整 tuple/definition 不一致',
      );
    }
    if (existingChild.id !== replaced.replacedBy) {
      throw new LocalLayerError(
        'rotation_conflict',
        'replaced.replacedBy 幂等 child 与本次 input 的完整 tuple/definition 不一致',
      );
    }
    const expectedChild = host.buildRotationChild({ ...replaced }, {
      ...input,
      childId: existingChild.id,
    }, now);
    const same = existingChild.requestId === expectedChild.requestId
      && existingChild.endpoint === expectedChild.endpoint
      && existingChild.method === expectedChild.method
      && existingChild.createdAt === expectedChild.createdAt
      && existingChild.expiresAt === expectedChild.expiresAt
      && existingChild.lineageRootId === expectedChild.lineageRootId
      && existingChild.parentId === expectedChild.parentId
      && existingChild.generation === expectedChild.generation
      && existingChild.splitDepth === expectedChild.splitDepth
      && existingChild.state === 'active'
      && stableJson(existingChild.meta ?? null) === stableJson(expectedChild.meta ?? null)
      && outboxBodyHash(existingChild.body) === outboxBodyHash(expectedChild.body)
      && typeof existingChild.meta?.lineageNormalizationError !== 'string';
    if (!same) {
      throw new LocalLayerError(
        'rotation_conflict',
        'replaced.replacedBy 幂等 child 与本次 input 的完整 tuple/definition 不一致',
      );
    }
    return { parent: replaced, child: existingChild };
  }

/** 调用方已持有 mutation + 当前 lineage lock。 */
export async function rotateActiveParentLocked(host: BoundedOutbox, input: OutboxRotationInput,
    now: number,
    {
      mutationOwner,
      lineageOwner,
    }: { mutationOwner: string; lineageOwner: string },): Promise<OutboxRotationResult> {
    const parentPath = host.pathFor(input.parentId);
    let parent = await readJsonFile<OutboxItem>(parentPath);
    if (!isOutboxItem(parent)) {
      throw new LocalLayerError('rotation_parent_missing', 'rotation 父项在加锁后消失');
    }
    if (!isExecutableOutboxState(parent.state) || parent.replacedBy
      || isReplacementIntent(parent.replacementIntent)) {
      throw new LocalLayerError('rotation_conflict', '父项已不是 active leaf / 存在 pending replacement intent');
    }
    await host.assertLineageUnambiguous(parent);
    const lineageRootId = parent.lineageRootId ?? parent.id;
    const parentGeneration = typeof parent.generation === 'number' ? parent.generation : 0;
    const childGeneration = parentGeneration + 1;
    if (childGeneration > OUTBOX_MAX_GENERATION) {
      // 上限是 5 代；parent=5 不得生成 child=6。dead-letter 记录尝试代 6，
      // 保留 generation>5 的终态审计语义（C2.1 将按 re-intent/终态冲突处理）。
      const exhaustedGeneration = Math.max(parentGeneration, OUTBOX_MAX_GENERATION + 1);
      const failure: OutboxFailureView = {
        code: 'rebuild_generation_exhausted',
        message: `lineage child generation ${childGeneration} 超过上限 ${OUTBOX_MAX_GENERATION}`,
        at: now,
        retryable: false,
        disposition: 'permanent',
        stage: 'rotation',
      };
      await host.deadLetterUnlocked(
        { ...parent, generation: exhaustedGeneration },
        'rebuild_generation_exhausted',
        failure,
      );
      throw new LocalLayerError('rebuild_generation_exhausted', 'lineage generation 已耗尽');
    }
    if (isRotationIntent(parent.rotationIntent) && parent.rotationIntent.accepted !== true) {
      // 上次崩溃留下未 accepted 的 intent：没有 rename 发生，安全清除。
      await host.clearRotationIntent(parentPath, parent);
      parent = await readJsonFile<OutboxItem>(parentPath);
      if (!isOutboxItem(parent)) {
        throw new LocalLayerError('rotation_parent_missing', '清除未接受 intent 后父项消失');
      }
    }
    if (isRotationIntent(parent.rotationIntent) && parent.rotationIntent.accepted === true) {
      return host.completeRotation(parent, parent.rotationIntent, { now, inRoot: true });
    }
    // P1-1：同一 lineage 已有其他 executable leaf/descendant 时，绝不新建 rotation child。
    await host.assertNoOtherExecutableLeaf(parent, 'rotation_conflict');

    await host.checkRotationBarrier(parent, now);
    const child = host.buildRotationChild(parent, input, now);
    let childBytes: number;
    try {
      childBytes = itemBytes(child);
    } catch {
      throw new LocalLayerError('invalid_outbox_item', 'rotation child 请求体不可序列化');
    }
    const remaining = (await host.readItems())
      .filter((entry) => entry.id !== parent!.id && entry.id !== child.id);
    const remainingBytes = remaining.reduce((total, entry) => total + itemBytes(entry), 0);
    if (remaining.length + 1 > host.maxItems || remainingBytes + childBytes > host.maxBytes) {
      throw new LocalLayerError('outbox_full', 'outbox 无法容纳 rotation child；父项保持 active');
    }

    const intent: OutboxRotationIntent<OutboxItem> = {
      version: 1,
      accepted: false,
      reason: input.reason ?? 'body_change',
      createdAt: now,
      owner: lineageOwner,
      parentId: parent.id,
      lineageRootId,
      generation: child.generation ?? 0,
      child,
      childBodyHash: outboxBodyHash(child.body),
      childRequestId: child.requestId,
    };
    await host.rotationFault?.('before-intent');
    const prepared: OutboxItem = { ...parent, rotationIntent: intent };
    await writeJsonAtomic(parentPath, prepared);
    await host.rotationFault?.('intent-prepared');

    // 先写 intent 再等待父项 lease：等待期间新 replay 已被 mutation lock 挡住。
    let fresh = await readJsonFile<OutboxItem>(parentPath);
    if (!isOutboxItem(fresh)) {
      throw new LocalLayerError('rotation_parent_missing', '写 intent 后父项消失');
    }
    const leaseUntil = typeof fresh.replayLeaseUntil === 'number' ? fresh.replayLeaseUntil : 0;
    if (leaseUntil > host.now()) {
      const maxWait = Math.max(
        0,
        input.maxLeaseWaitMs ?? Math.max(OUTBOX_REPLAY_LEASE_MS, 65_000),
      );
      const wait = Math.min(Math.max(0, leaseUntil - host.now()), maxWait);
      let remainingWait = wait;
      while (remainingWait > 0) {
        // 分片等待并持续刷新 mutation/lineage lock heartbeat；30s lock lease 不应
        // 在 65s 父项 lease 等待期间过期。
        const chunk = Math.min(
          remainingWait,
          Math.max(1, Math.floor(OUTBOX_ROTATION_LOCK_LEASE_MS / 3)),
        );
        const mutationHeld = await host.refreshRotationLock(host.rotationLockPath(), mutationOwner, host.now());
        const lineageHeld = await host.refreshRotationLock(host.lineageLockPath(lineageRootId), lineageOwner, host.now());
        if (!mutationHeld || !lineageHeld) {
          throw new LocalLayerError('rotation_lock_held', '等待父项 lease 时失去 rotation lock');
        }
        await host.sleep(chunk);
        remainingWait -= chunk;
      }
      const mutationHeld = await host.refreshRotationLock(host.rotationLockPath(), mutationOwner, host.now());
      const lineageHeld = await host.refreshRotationLock(host.lineageLockPath(lineageRootId), lineageOwner, host.now());
      if (!mutationHeld || !lineageHeld) {
        throw new LocalLayerError('rotation_lock_held', '等待父项 lease 后失去 rotation lock');
      }
      fresh = await readJsonFile<OutboxItem>(parentPath);
      if (!isOutboxItem(fresh)) {
        throw new LocalLayerError('rotation_parent_missing', '等待 lease 后父项消失');
      }
      if (typeof fresh.replayLeaseUntil === 'number' && fresh.replayLeaseUntil > host.now()) {
        // 被拒绝的 rotation 必须清除 durable intent；recovery 不得执行它。
        await host.clearRotationIntent(parentPath, fresh);
        throw new LocalLayerError('rotation_parent_leased', '父项 replay lease 仍有效；rotation 拒绝');
      }
    }

    const accepted: OutboxItem = {
      ...fresh,
      rotationIntent: { ...intent, accepted: true },
    };
    await writeJsonAtomic(parentPath, accepted);
    await host.rotationFault?.('intent-accepted');
    return host.completeRotation(accepted, accepted.rotationIntent!, { now, inRoot: true });
  }

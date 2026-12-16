// Outbox dead -> active revival/re-enqueue intent 与 recovery。
import { randomUUID } from 'node:crypto';
import { readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir, readJsonFile, writeJsonAtomic } from '../atomic-json.js';
import { type BoundedOutbox } from '../local-layer.js';
import { isRotationIntent } from '../outbox-rotation.js';
import { isOutboxItem, revivalIntentOf } from './codec.js';
import { LocalLayerError, type OutboxItem, type StoredRevivalIntent } from './types.js';

/**
   * 共享 dead -> active 原子迁移：durable intent + rename dead aside + write active。
   * 用于 enqueue simple-dead 重入队；崩溃/失败可由
   * recoverReenqueueIntent 幂等恢复 dead 或完成迁移，绝不留下 active+dead 重复。
   */
export async function activateFromDeadWithIntent(host: BoundedOutbox, {
    id,
    revived,
    originalDead,
    now,
  }: {
    id: string;
    revived: OutboxItem;
    originalDead: OutboxItem;
    now: number;
  }): Promise<void> {
    const path = host.pathFor(id);
    const deadPath = host.deadPathFor(id);
    const intentPath = host.revivalIntentPathFor(id);
    const asidePath = host.reenqueueAsidePathFor(id);
    const reconcilePath = join(host.reconcileRoot, `${id}.json`);
    const intent: StoredRevivalIntent = {
      version: 1,
      kind: 'reenqueue',
      id,
      createdAt: now,
      lineageRootId: originalDead.lineageRootId ?? id,
      originalDead,
      revived,
    };
    await ensurePrivateDir(host.revivalIntentRoot);
    await writeJsonAtomic(intentPath, intent);
    try {
      await host.replacementIoFault?.('enqueue-rename-dead');
      await rename(deadPath, asidePath);
    } catch (renameError) {
      await rm(intentPath, { force: true }).catch(() => undefined);
      throw new LocalLayerError(
        'storage_full',
        `outbox 旧 dead 移出失败（${(renameError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
      );
    }
    try {
      await host.replacementIoFault?.('enqueue-write-active');
      await writeJsonAtomic(path, revived);
    } catch (writeError) {
      try {
        const asideNow = await readJsonFile<OutboxItem>(asidePath);
        if (isOutboxItem(asideNow)) {
          await rename(asidePath, deadPath);
        } else if (!isOutboxItem(await readJsonFile<OutboxItem>(deadPath))) {
          await writeJsonAtomic(deadPath, originalDead);
        }
      } catch (restoreError) {
        throw new LocalLayerError(
          'storage_full',
          `outbox 写入失败且旧 dead 恢复失败（${(restoreError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：保留 intent/aside 待恢复`,
        );
      }
      await rm(intentPath, { force: true }).catch(() => undefined);
      throw new LocalLayerError(
        'storage_full',
        `outbox 写入失败（${(writeError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
      );
    }
    try {
      await host.replacementIoFault?.('enqueue-clear-aside');
      await rm(asidePath, { force: true });
      await rm(reconcilePath, { force: true });
      await rm(intentPath, { force: true });
    } catch (cleanupError) {
      throw new LocalLayerError(
        'storage_full',
        `outbox active 已写入但 aside/reconcile 清理失败（${(cleanupError as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：intent 待 recovery 幂等清理`,
      );
    }
  }

export async function recoverRevivalIntentsUnlocked(host: BoundedOutbox, now: number,): Promise<void> {
    const entries = await readdir(host.revivalIntentRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const path = join(host.revivalIntentRoot, entry.name);
      const intent = revivalIntentOf(await readJsonFile<unknown>(path));
      if (!intent) continue;
      // 即使 partial rollback 暂时产生 active+dead 同 ID duplicate，也必须先按 definition fence
      // 收口 revival intent，避免 blocked lineage 永久阻塞唯一 parent 恢复。
      await host.withLineageLock(
        intent.lineageRootId,
        `revival_recovery_${randomUUID()}`,
        now,
        async () => (
          (intent.kind ?? 'revival') === 'reenqueue'
            ? host.recoverReenqueueIntent(path, intent)
            : host.rollbackRevivalIntent(path, intent)
        ),
      );
    }
  }

/**
   * 幂等回滚 revival intent：先恢复原 dead，再移除 active；任一步失败保留 intent 供后续恢复。
   * 只回滚与 intent 定义（id+请求/正文/lineage/meta）完全匹配的项，绝不删除后来同 ID 的不同定义。
   */
export async function rollbackRevivalIntent(host: BoundedOutbox, path: string, intent: StoredRevivalIntent): Promise<void> {
    const id = intent.id;
    const activePath = host.pathFor(id);
    const deadPath = host.deadPathFor(id);
    const replacedPath = host.replacedPathFor(id);
    const reconcilePath = join(host.reconcileRoot, `${id}.json`);
    const active = await readJsonFile<OutboxItem>(activePath);
    const dead = await readJsonFile<OutboxItem>(deadPath);
    const replaced = await readJsonFile<OutboxItem>(replacedPath);

    if (!isOutboxItem(active) && isOutboxItem(replaced)) {
      if (!isRotationIntent(replaced.rotationIntent)
        && (replaced.state === 'replaced' || replaced.replacedBy)) {
        await rm(path, { force: true });
        return;
      }
      // parent 已进入 replaced 且 rotationIntent 待 recovery 收口：保留 intent。
      return;
    }
    if (isOutboxItem(active)) {
      const matchesRevived = host.sameRevivalDefinition(active, intent.revived);
      const matchesOriginal = host.sameRevivalDefinition(active, intent.originalDead);
      if (!matchesRevived && !matchesOriginal) {
        // 定义 fence：后来同 ID 不同定义项；不触碰 active/dead，只清理过期 intent。
        await rm(path, { force: true });
        return;
      }
      if (!isOutboxItem(dead)) {
        try {
          await writeJsonAtomic(deadPath, intent.originalDead);
        } catch (error) {
          throw new LocalLayerError(
            'storage_full',
            `revival rollback restore dead 失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：保留 intent 待恢复`,
          );
        }
      } else {
        // deadPath 已有内容（原 dead / generation-exhausted 终态 / 后来同 ID 不同定义）：
        // 绝不无条件覆盖；只在匹配原/终态定义时清理 reconcile 辅助状态。
        const matchesDead = host.sameRevivalDefinition(dead, intent.originalDead)
          || host.sameRevivalTerminalIdentity(dead, intent.originalDead)
          || host.sameRevivalTerminalIdentity(dead, intent.revived);
        if (matchesDead) await rm(reconcilePath, { force: true }).catch(() => undefined);
      }
      try {
        await host.revivalFault?.('before-remove-active');
        await host.removeExecutablePath(activePath);
      } catch (error) {
        throw new LocalLayerError(
          'storage_full',
          `revival rollback remove active 失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：保留 intent 待恢复`,
        );
      }
      if (!isOutboxItem(dead)) {
        // dead 刚由 originalDead 恢复；清理 reconcile 辅助状态。
        await rm(reconcilePath, { force: true }).catch(() => undefined);
      }
      await rm(path, { force: true });
      return;
    }
    // active 缺失且没有 replaced：先看 dead path 是否已有内容（可能是原 dead、generation-
    // exhausted 等新终态，或后来同 ID 的不同定义 dead）。definition/terminal fence 下绝不覆盖。
    if (isOutboxItem(dead)) {
      const matchesOriginal = host.sameRevivalDefinition(dead, intent.originalDead);
      const matchesTerminal = host.sameRevivalTerminalIdentity(dead, intent.revived)
        || host.sameRevivalTerminalIdentity(dead, intent.originalDead);
      if (matchesOriginal || matchesTerminal) {
        await rm(reconcilePath, { force: true }).catch(() => undefined);
      }
      // 后来同 ID 不同定义 dead：只清 intent，保留 dead 不被 originalDead 覆盖。
      await rm(path, { force: true });
      return;
    }
    // dead 也缺失：从 intent durable snapshot 恢复原 dead，清理 reconcile/intent。
    try {
      await writeJsonAtomic(deadPath, intent.originalDead);
      await rm(reconcilePath, { force: true }).catch(() => undefined);
      await rm(path, { force: true });
    } catch (error) {
      throw new LocalLayerError(
        'storage_full',
        `revival rollback restore dead 失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）：保留 intent 待恢复`,
      );
    }
  }

/** 幂等收口 simple-dead 原子 re-enqueue intent：active 成功则只清 aside/intent；否则恢复 dead。 */
export async function recoverReenqueueIntent(host: BoundedOutbox, path: string,
    intent: StoredRevivalIntent,): Promise<void> {
    const id = intent.id;
    const activePath = host.pathFor(id);
    const deadPath = host.deadPathFor(id);
    const asidePath = host.reenqueueAsidePathFor(id);
    const reconcilePath = join(host.reconcileRoot, `${id}.json`);
    const active = await readJsonFile<OutboxItem>(activePath);
    const dead = await readJsonFile<OutboxItem>(deadPath);
    const aside = await readJsonFile<OutboxItem>(asidePath);
    if (isOutboxItem(active)) {
      if (host.sameRevivalDefinition(active, intent.revived)) {
        await rm(asidePath, { force: true });
        await rm(reconcilePath, { force: true }).catch(() => undefined);
        await rm(path, { force: true });
        return;
      }
      // 后来同 ID 不同定义 active：definition fence 不触碰 active/dead，仅清理旧 aside/intent。
      await rm(asidePath, { force: true }).catch(() => undefined);
      await rm(path, { force: true });
      return;
    }
    // active 缺失：回滚 enqueue，恢复旧 dead（不覆盖后来同 ID 不同定义 dead）。
    if (isOutboxItem(dead)) {
      if (!host.sameRevivalDefinition(dead, intent.originalDead)
        && !host.sameRevivalTerminalIdentity(dead, intent.originalDead)) {
        // dead path 是后来不同定义项：保留 dead，清理旧 aside/intent。
        await rm(asidePath, { force: true }).catch(() => undefined);
        await rm(path, { force: true });
        return;
      }
      await rm(asidePath, { force: true }).catch(() => undefined);
      await rm(reconcilePath, { force: true }).catch(() => undefined);
      await rm(path, { force: true });
      return;
    }
    if (isOutboxItem(aside) && host.sameRevivalDefinition(aside, intent.originalDead)) {
      await rename(asidePath, deadPath);
    } else {
      await writeJsonAtomic(deadPath, intent.originalDead);
      await rm(asidePath, { force: true }).catch(() => undefined);
    }
    await rm(reconcilePath, { force: true }).catch(() => undefined);
    await rm(path, { force: true });
  }

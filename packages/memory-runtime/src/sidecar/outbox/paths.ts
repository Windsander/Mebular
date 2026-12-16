// Outbox 路径/常量/目录布局（不依赖 local-layer）。
import { join } from 'node:path';
import { ensurePrivateDir } from '../atomic-json.js';
import { type SidecarPaths } from '../config.js';
import { type BoundedOutbox } from '../local-layer.js';
import { OUTBOX_LINEAGE_LOCKS_DIR, OUTBOX_LOCKS_DIR, OUTBOX_READERS_DIR, OUTBOX_REPLACED_DIR, OUTBOX_ROTATION_ARM_FILE, OUTBOX_ROTATION_LOCK_FILE, OUTBOX_ROTATION_RECLAIM_FILE, lineageLockName } from '../outbox-rotation.js';
import { LocalLayerError } from './types.js';

export const OUTBOX_ITEM_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export const DAY_MS = 24 * 60 * 60 * 1000;

export const LINEAGE_LOCK_WAIT_MS = 1_000;

export const OUTBOX_MAX_QUEUE_MS = 30 * DAY_MS;

export const OUTBOX_DEAD_RETENTION_DAYS = 30;

export const OUTBOX_REPLAY_LEASE_MS = 60_000;

export const LOCAL_MAINTENANCE_INTERVAL_MS = 60_000;

/** 创建 sidecar 本地目录（全部 0700）。 */
export async function ensureSidecarDirectories(paths: SidecarPaths): Promise<void> {
  await Promise.all([
    ensurePrivateDir(paths.dataDir),
    ensurePrivateDir(paths.policyDir),
    ensurePrivateDir(paths.stagingDir),
    ensurePrivateDir(paths.cacheDir),
    ensurePrivateDir(paths.detailCacheDir),
    ensurePrivateDir(paths.outboxDir),
    ensurePrivateDir(paths.outboxDeadDir),
    ensurePrivateDir(join(paths.outboxDir, OUTBOX_REPLACED_DIR)),
    ensurePrivateDir(join(paths.outboxDir, OUTBOX_READERS_DIR)),
    ensurePrivateDir(join(paths.outboxDir, OUTBOX_LOCKS_DIR)),
    ensurePrivateDir(join(paths.outboxDir, OUTBOX_LINEAGE_LOCKS_DIR)),
    ensurePrivateDir(paths.logsDir),
    ensurePrivateDir(paths.tmpDir),
    ensurePrivateDir(paths.modelsDir),
  ]);
}

export function pathFor(host: BoundedOutbox, id: string): string {
    if (!OUTBOX_ITEM_RE.test(id)) {
      throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
    }
    return join(host.root, `${id}.json`);
  }

export function deadPathFor(host: BoundedOutbox, id: string): string {
    if (!OUTBOX_ITEM_RE.test(id)) {
      throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
    }
    return join(host.deadRoot, `${id}.json`);
  }

export function replacedPathFor(host: BoundedOutbox, id: string): string {
    if (!OUTBOX_ITEM_RE.test(id)) {
      throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
    }
    return join(host.replacedRoot, `${id}.json`);
  }

export function replacementPendingPathFor(host: BoundedOutbox, id: string): string {
    if (!OUTBOX_ITEM_RE.test(id)) {
      throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
    }
    return join(host.replacementPendingRoot, `${id}.json`);
  }

export function revivalIntentPathFor(host: BoundedOutbox, id: string): string {
    if (!OUTBOX_ITEM_RE.test(id)) {
      throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
    }
    return join(host.revivalIntentRoot, `${id}.json`);
  }

export function reenqueueAsidePathFor(host: BoundedOutbox, id: string): string {
    if (!OUTBOX_ITEM_RE.test(id)) {
      throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
    }
    // 非 .json 后缀：readRawItems/deadStats/旧 reader 均不可见。
    return join(host.deadRoot, `${id}.reenqueue-aside`);
  }

export function readerPathFor(host: BoundedOutbox, instanceId: string): string {
    if (!OUTBOX_ITEM_RE.test(instanceId)) {
      throw new LocalLayerError('invalid_outbox_item', 'reader instanceId 格式非法');
    }
    return join(host.readersRoot, `${instanceId}.json`);
  }

export function rotationArmPath(host: BoundedOutbox): string {
    return join(host.root, OUTBOX_ROTATION_ARM_FILE);
  }

export function rotationLockPath(host: BoundedOutbox): string {
    return join(host.root, OUTBOX_ROTATION_LOCK_FILE);
  }

export function lineageLockPath(host: BoundedOutbox, lineageRootId: string): string {
    return join(host.root, OUTBOX_LINEAGE_LOCKS_DIR, lineageLockName(lineageRootId));
  }

export function finalizePathFor(host: BoundedOutbox, id: string): string {
    if (!OUTBOX_ITEM_RE.test(id)) {
      throw new LocalLayerError('invalid_outbox_item', 'outbox id 格式非法');
    }
    return join(host.reconcileRoot, `${id}.json`);
  }

export function reclaimGuardPath(host: BoundedOutbox): string {
    return join(host.root, OUTBOX_ROTATION_RECLAIM_FILE);
  }

export function outboxRootPaths(root: string) {
  return {
    reconcileRoot: join(root, 'reconcile'),
    replacementPendingRoot: join(root, 'pending-replacements'),
    revivalIntentRoot: join(root, 'revive-intents'),
    replacedRoot: join(root, OUTBOX_REPLACED_DIR),
    readersRoot: join(root, OUTBOX_READERS_DIR),
    locksRoot: join(root, OUTBOX_LOCKS_DIR),
  };
}

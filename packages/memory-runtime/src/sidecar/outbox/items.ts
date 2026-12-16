// Outbox item 只读扫描与统计辅助。
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readJsonFile } from '../atomic-json.js';
import { type BoundedOutbox } from '../local-layer.js';
import { isOutboxItem, itemBytes } from './codec.js';
import { OUTBOX_MAX_QUEUE_MS } from './paths.js';
import { type OutboxItem, type OutboxStats } from './types.js';

export async function readRawItems(host: BoundedOutbox, root = host.root): Promise<OutboxItem[]> {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    const items: OutboxItem[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const item = await readJsonFile<OutboxItem>(join(root, entry.name));
      if (isOutboxItem(item)) items.push(item);
    }
    items.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return items;
  }

export async function readReplacedItems(host: BoundedOutbox): Promise<OutboxItem[]> {
    return host.readRawItems(host.replacedRoot);
  }

export async function readItemAnywhere(host: BoundedOutbox, id: string): Promise<OutboxItem | null> {
    for (const path of [host.pathFor(id), host.deadPathFor(id), host.replacedPathFor(id)]) {
      const item = await readJsonFile<OutboxItem>(path);
      if (isOutboxItem(item)) return item;
    }
    return null;
  }

export function deadlineOf(host: BoundedOutbox, item: OutboxItem): number {
    const createdDeadline = item.createdAt + OUTBOX_MAX_QUEUE_MS;
    return typeof item.expiresAt === 'number' && item.expiresAt > 0
      ? Math.min(createdDeadline, item.expiresAt)
      : createdDeadline;
  }

export async function readItems(host: BoundedOutbox, limit?: number): Promise<OutboxItem[]> {
    const items = (await host.readRawItems(host.root))
      .filter((item) => !host.isNonExecutableItem(item));
    return limit !== undefined ? items.slice(0, Math.max(0, limit)) : items;
  }

export async function statsUnlocked(host: BoundedOutbox): Promise<OutboxStats> {
    const items = await host.readItems();
    let bytes = 0;
    let oldestAt: number | null = null;
    for (const item of items) {
      bytes += itemBytes(item);
      if (oldestAt === null || item.createdAt < oldestAt) oldestAt = item.createdAt;
    }
    return { items: items.length, bytes, oldestAt };
  }

export async function readDeadItems(host: BoundedOutbox): Promise<OutboxItem[]> {
    const entries = await readdir(host.deadRoot, { withFileTypes: true }).catch(() => []);
    const items: OutboxItem[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const item = await readJsonFile<OutboxItem>(join(host.deadRoot, entry.name));
      if (isOutboxItem(item)) items.push(item);
    }
    items.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return items;
  }

/** 找到 item 当前所在路径（active/dead/replaced）；不存在返回 null。 */
export async function findItemPath(host: BoundedOutbox, id: string): Promise<string | null> {
    for (const path of [host.pathFor(id), host.deadPathFor(id), host.replacedPathFor(id)]) {
      const item = await readJsonFile<OutboxItem>(path);
      if (isOutboxItem(item)) return path;
    }
    return null;
  }

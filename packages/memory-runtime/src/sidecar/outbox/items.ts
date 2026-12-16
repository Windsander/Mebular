// Outbox item 只读扫描与统计辅助。
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readJsonFile } from '../atomic-json.js';
import { mapWithConcurrency } from './async-utils.js';
import { type OutboxHost } from './host.js';
import { isOutboxItem, itemBytes } from './codec.js';
import { OUTBOX_MAX_QUEUE_MS } from './paths.js';
import { type OutboxItem, type OutboxStats } from './types.js';

const SCAN_CONCURRENCY = 64;

export async function readRawItems(host: OutboxHost, root = host.root): Promise<OutboxItem[]> {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    const files = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => join(root, entry.name));
    const parsed = await mapWithConcurrency(files, SCAN_CONCURRENCY, async (path) => {
      const item = await readJsonFile<OutboxItem>(path);
      return isOutboxItem(item) ? item : null;
    });
    const items = parsed.filter((item): item is OutboxItem => item !== null);
    items.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return items;
  }

export async function readReplacedItems(host: OutboxHost): Promise<OutboxItem[]> {
    return host.readRawItems(host.replacedRoot);
  }

export async function readItemAnywhere(host: OutboxHost, id: string): Promise<OutboxItem | null> {
    for (const path of [host.pathFor(id), host.deadPathFor(id), host.replacedPathFor(id)]) {
      const item = await readJsonFile<OutboxItem>(path);
      if (isOutboxItem(item)) return item;
    }
    return null;
  }

export function deadlineOf(host: OutboxHost, item: OutboxItem): number {
    const createdDeadline = item.createdAt + OUTBOX_MAX_QUEUE_MS;
    return typeof item.expiresAt === 'number' && item.expiresAt > 0
      ? Math.min(createdDeadline, item.expiresAt)
      : createdDeadline;
  }

export async function readItems(host: OutboxHost, limit?: number): Promise<OutboxItem[]> {
    const items = (await host.readRawItems(host.root))
      .filter((item) => !host.isNonExecutableItem(item));
    return limit !== undefined ? items.slice(0, Math.max(0, limit)) : items;
  }

export async function statsUnlocked(host: OutboxHost): Promise<OutboxStats> {
    const items = await host.readItems();
    let bytes = 0;
    let oldestAt: number | null = null;
    for (const item of items) {
      bytes += itemBytes(item);
      if (oldestAt === null || item.createdAt < oldestAt) oldestAt = item.createdAt;
    }
    return { items: items.length, bytes, oldestAt };
  }

export async function readDeadItems(host: OutboxHost): Promise<OutboxItem[]> {
    const entries = await readdir(host.deadRoot, { withFileTypes: true }).catch(() => []);
    const files = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => join(host.deadRoot, entry.name));
    const parsed = await mapWithConcurrency(files, SCAN_CONCURRENCY, async (path) => {
      const item = await readJsonFile<OutboxItem>(path);
      return isOutboxItem(item) ? item : null;
    });
    const items = parsed.filter((item): item is OutboxItem => item !== null);
    items.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    return items;
  }

/** 找到 item 当前所在路径（active/dead/replaced）；不存在返回 null。 */
export async function findItemPath(host: OutboxHost, id: string): Promise<string | null> {
    for (const path of [host.pathFor(id), host.deadPathFor(id), host.replacedPathFor(id)]) {
      const item = await readJsonFile<OutboxItem>(path);
      if (isOutboxItem(item)) return path;
    }
    return null;
  }

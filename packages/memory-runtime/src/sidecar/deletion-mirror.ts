// Local read-only deletion ledger mirror for sidecar staging/outbox filtering.
//
// Reads `<dataDir>/deletion-ledger.jsonl` without opening the capability graph;
// corrupt/unreadable files fail closed (available=false) so callers can refuse
// to stage/replay content when deletion evidence cannot be verified.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface DeletionMirrorEntry {
  state: 'committed' | 'pending_intent';
  recordId: string | null;
  detailId: string | null;
  clientItemId: string | null;
  contentHash: string | null;
  batchIds: string[];
  requestIds: string[];
  sourceChunkIds: string[];
  domain: string | null;
  threadId: string | null;
  scope: string | null;
  deletedAt: number | null;
}

export interface DeletionMirrorLoad {
  available: boolean;
  reason: string | null;
  entries: DeletionMirrorEntry[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry === 'string' && entry.length > 0 && !out.includes(entry)) out.push(entry);
  }
  return out;
}

function viewRecord(
  record: Record<string, unknown>,
  state: 'committed' | 'pending_intent',
): DeletionMirrorEntry {
  return {
    state,
    recordId: typeof record.recordId === 'string' ? record.recordId : null,
    detailId: typeof record.detailId === 'string' ? record.detailId : null,
    clientItemId: typeof record.clientItemId === 'string' ? record.clientItemId : null,
    contentHash: typeof record.contentHash === 'string' ? record.contentHash : null,
    batchIds: strings(record.batchIds),
    requestIds: strings(record.requestIds),
    sourceChunkIds: strings(record.sourceChunkIds),
    domain: typeof record.domain === 'string' ? record.domain : null,
    threadId: typeof record.threadId === 'string' ? record.threadId : null,
    scope: typeof record.scope === 'string' ? record.scope : null,
    deletedAt: typeof record.deletedAt === 'number'
      ? record.deletedAt
      : (typeof record.requestedAt === 'number' ? record.requestedAt : null),
  };
}

export class LocalDeletionMirror {
  readonly path: string;

  constructor(dataDir: string) {
    this.path = join(dataDir, 'deletion-ledger.jsonl');
  }

  load(): DeletionMirrorLoad {
    let text: string;
    try {
      text = readFileSync(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { available: true, reason: null, entries: [] };
      }
      return { available: false, reason: 'deletion_ledger_unreadable', entries: [] };
    }
    const entries: DeletionMirrorEntry[] = [];
    const committedTargets = new Set<string>();
    const abortedOps = new Set<string>();
    const intentRecords: Array<Record<string, unknown>> = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return { available: false, reason: 'deletion_ledger_invalid_json', entries: [] };
      }
      if (!isObject(parsed)) return { available: false, reason: 'deletion_ledger_invalid_record', entries: [] };
      if (parsed.recordType === 'meta') continue;
      if (parsed.recordType !== 'deletion') return { available: false, reason: 'deletion_ledger_invalid_record', entries: [] };
      if (parsed.event === 'aborted') {
        if (typeof parsed.operationId === 'string') abortedOps.add(parsed.operationId);
        continue;
      }
      if (parsed.event === 'committed') {
        const entry = viewRecord(parsed, 'committed');
        entries.push(entry);
        if (entry.recordId) committedTargets.add(`record:${entry.recordId}`);
        if (entry.detailId) committedTargets.add(`detail:${entry.detailId}`);
        const targets = Array.isArray(parsed.targets) ? parsed.targets : [];
        for (const target of targets) {
          if (isObject(target) && typeof target.targetId === 'string') {
            committedTargets.add(`${target.targetType === 'detail' ? 'detail' : 'record'}:${target.targetId}`);
          }
        }
        continue;
      }
      if (parsed.event === 'delete_intent') {
        intentRecords.push(parsed);
        continue;
      }
      return { available: false, reason: 'deletion_ledger_invalid_event', entries: [] };
    }
    for (const intent of intentRecords) {
      if (typeof intent.operationId === 'string' && abortedOps.has(intent.operationId)) continue;
      const targets = Array.isArray(intent.targets) ? intent.targets : [];
      const missing = targets.filter((target) => {
        if (!isObject(target) || typeof target.targetId !== 'string') return false;
        const kind = target.targetType === 'detail' ? 'detail' : 'record';
        return !committedTargets.has(`${kind}:${target.targetId}`);
      });
      if (targets.length > 0 && missing.length === 0) continue;
      const base = viewRecord(intent, 'pending_intent');
      if (targets.length === 0) {
        entries.push(base);
        continue;
      }
      for (const target of (missing.length > 0 ? missing : targets)) {
        if (!isObject(target) || typeof target.targetId !== 'string') continue;
        const targetType = target.targetType === 'detail' ? 'detail' : 'record';
        entries.push({
          ...base,
          recordId: targetType === 'record' ? target.targetId : base.recordId,
          detailId: targetType === 'detail' ? target.targetId : base.detailId,
        });
      }
    }
    return { available: true, reason: null, entries };
  }
}

export interface DeletionOrigin {
  recordId?: string | null;
  detailId?: string | null;
  clientItemId?: string | null;
  contentHash?: string | null;
  requestIds?: readonly string[];
  batchIds?: readonly string[];
  sourceChunkIds?: readonly string[];
  domain?: string | null;
  threadId?: string | null;
  createdAt?: number | null;
}

export function deletionEntryMatches(entry: DeletionMirrorEntry, origin: DeletionOrigin): boolean {
  const requestIds = new Set(origin.requestIds ?? []);
  const batchIds = new Set(origin.batchIds ?? []);
  const sourceChunkIds = new Set(origin.sourceChunkIds ?? []);
  let primary = false;
  if (origin.recordId && entry.recordId === origin.recordId) primary = true;
  if (origin.detailId && entry.detailId === origin.detailId) primary = true;
  if (origin.clientItemId && entry.clientItemId === origin.clientItemId) primary = true;
  if (entry.requestIds.some((value) => requestIds.has(value))) primary = true;
  if (entry.batchIds.some((value) => batchIds.has(value))) primary = true;
  if (entry.sourceChunkIds.some((value) => sourceChunkIds.has(value))) primary = true;
  if (primary) {
    if (entry.contentHash && origin.contentHash && entry.contentHash !== origin.contentHash) return false;
    return true;
  }
  // contentHash alone is never a primary match.
  if (entry.scope === 'domain' || entry.scope === 'thread') {
    if (entry.scope === 'domain' && origin.domain && entry.domain && entry.domain !== origin.domain) return false;
    if (entry.scope === 'thread') {
      if (entry.domain && origin.domain && entry.domain !== origin.domain) return false;
      if (entry.threadId && origin.threadId && entry.threadId !== origin.threadId) return false;
    }
    if (entry.deletedAt !== null && typeof origin.createdAt === 'number' && origin.createdAt <= entry.deletedAt) return true;
  }
  return false;
}

export function findDeletionMatch(
  entries: readonly DeletionMirrorEntry[],
  origin: DeletionOrigin,
): DeletionMirrorEntry | null {
  for (const entry of entries) {
    if (deletionEntryMatches(entry, origin)) return entry;
  }
  return null;
}

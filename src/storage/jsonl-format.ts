import type { Node, Edge, Event } from '../types/index.js';
import { canonicalJson, sha256Hex, sha256Prefixed } from './canonical.js';

export type LegacyStorageOp =
  | { op: 'putNode'; value: Node }
  | { op: 'deleteNode'; id: string }
  | { op: 'putEdge'; value: Edge }
  | { op: 'deleteEdge'; id: string }
  | { op: 'putEvent'; value: Event }
  | { op: 'deleteEvent'; id: string };

export type StorageOp =
  | LegacyStorageOp
  | { op: 'tombstone'; value: Node }
  | { op: 'meta'; entries: Record<string, unknown>; remove?: string[] };

export interface BatchRecord {
  v: 2;
  kind: 'batch';
  seq: number;
  epoch: number;
  prev: string;
  checksum: string;
  byteLength: number;
  ops: StorageOp[];
}

export interface CompactChunkRecord {
  v: 2;
  kind: 'compact-chunk';
  format: 'mebular-compact/v1';
  compactId: string;
  chunkIndex: number;
  chunkCount: number;
  final: boolean;
  baseEpoch: number;
  newEpoch: number;
  seq: number;
  epoch: number;
  prev: string;
  checksum: string;
  byteLength: number;
  ops: StorageOp[];
}

export type V2Record = BatchRecord | CompactChunkRecord;

export const GENESIS_DIGEST = sha256Prefixed('');

export function computeRecordByteLength(record: Record<string, unknown>): number {
  const withoutChecksum: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === 'checksum') continue;
    withoutChecksum[key] = value;
  }
  withoutChecksum.byteLength = 0;
  return Buffer.byteLength(canonicalJson(withoutChecksum), 'utf8');
}

export function computeRecordChecksum(record: Record<string, unknown>, byteLength: number): string {
  const withoutChecksum: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === 'checksum') continue;
    withoutChecksum[key] = value;
  }
  withoutChecksum.byteLength = byteLength;
  return `sha256:${sha256Hex(canonicalJson(withoutChecksum))}`;
}

export function buildBatchRecord(input: {
  seq: number;
  epoch: number;
  prev: string;
  ops: StorageOp[];
}): BatchRecord {
  const base = {
    v: 2 as const,
    kind: 'batch' as const,
    seq: input.seq,
    epoch: input.epoch,
    prev: input.prev,
    byteLength: 0,
    ops: input.ops,
  };
  const byteLength = computeRecordByteLength(base as unknown as Record<string, unknown>);
  const checksum = computeRecordChecksum(base as unknown as Record<string, unknown>, byteLength);
  return { ...base, byteLength, checksum };
}

export function buildCompactChunkRecord(input: {
  compactId: string;
  chunkIndex: number;
  chunkCount: number;
  final: boolean;
  baseEpoch: number;
  newEpoch: number;
  seq: number;
  epoch: number;
  prev: string;
  ops: StorageOp[];
}): CompactChunkRecord {
  const base = {
    v: 2 as const,
    kind: 'compact-chunk' as const,
    format: 'mebular-compact/v1' as const,
    compactId: input.compactId,
    chunkIndex: input.chunkIndex,
    chunkCount: input.chunkCount,
    final: input.final,
    baseEpoch: input.baseEpoch,
    newEpoch: input.newEpoch,
    seq: input.seq,
    epoch: input.epoch,
    prev: input.prev,
    byteLength: 0,
    ops: input.ops,
  };
  const byteLength = computeRecordByteLength(base as unknown as Record<string, unknown>);
  const checksum = computeRecordChecksum(base as unknown as Record<string, unknown>, byteLength);
  return { ...base, byteLength, checksum };
}

export function verifyRecordChecksum(record: Record<string, unknown>): { ok: boolean; reason?: string } {
  if (typeof record.byteLength !== 'number' || !Number.isInteger(record.byteLength) || record.byteLength < 0) {
    return { ok: false, reason: 'byteLength 非法' };
  }
  const expectedLength = computeRecordByteLength(record);
  if (expectedLength !== record.byteLength) {
    return { ok: false, reason: `byteLength 不一致 expected=${expectedLength} actual=${record.byteLength}` };
  }
  const expectedChecksum = computeRecordChecksum(record, record.byteLength);
  if (typeof record.checksum !== 'string' || record.checksum !== expectedChecksum) {
    return { ok: false, reason: 'checksum 不一致' };
  }
  return { ok: true };
}

export function isV2RecordShape(value: unknown): value is V2Record {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.v === 2 && (record.kind === 'batch' || record.kind === 'compact-chunk');
}

export function isLegacyOpShape(value: unknown): value is LegacyStorageOp {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const op = (value as Record<string, unknown>).op;
  return op === 'putNode' || op === 'deleteNode' || op === 'putEdge'
    || op === 'deleteEdge' || op === 'putEvent' || op === 'deleteEvent';
}

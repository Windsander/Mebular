import { createHash } from 'node:crypto';
import type { Event } from '../types/index.js';

/** 确定性 canonical JSON：递归按键名排序、无多余空白（与 EventLog.canonicalize 一致）。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) as string;
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const item = record[key];
    if (item === undefined) continue;
    parts.push(JSON.stringify(key) + ':' + canonicalJson(item));
  }
  return '{' + parts.join(',') + '}';
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256Prefixed(text: string): string {
  return `sha256:${sha256Hex(text)}`;
}

export function sha256Canonical(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

export function canonicalEventData(event: Omit<Event, 'id' | 'signature'>): string {
  const payload: Record<string, unknown> = {
    type: event.type,
    data: event.data ?? {},
    timestamp: event.timestamp,
    vectorClock: event.vectorClock ?? {},
    author: event.author,
  };
  if (event.namespace !== undefined) payload.namespace = event.namespace;
  return canonicalJson(payload);
}

export async function computeEventIdFromCanonical(event: Omit<Event, 'id' | 'signature'>): Promise<string> {
  const digest = createHash('sha256').update(canonicalEventData(event), 'utf8').digest('hex');
  return `sha256:${digest}`;
}

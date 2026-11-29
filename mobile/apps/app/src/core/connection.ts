import type { Clock, ConnectionSnapshot, ConnectionState } from './types';

export type ConnectionEvent =
  | { type: 'connect'; at?: number }
  | { type: 'connected'; at?: number }
  | { type: 'degraded'; at?: number; code?: string }
  | { type: 'unreachable'; at?: number; code?: string }
  | { type: 'synced'; at?: number }
  | { type: 'compatibility'; value: 'unknown' | 'ok' | 'unsupported' };

export function initialConnection(): ConnectionSnapshot {
  return { state: 'unreachable', compatibility: 'unknown' };
}

/**
 * Contract §13: unreachable -> connecting -> healthy -> degraded -> unreachable.
 * `connecting` is the only status shown while a transport is opening.
 */
export function reduceConnection(
  current: ConnectionSnapshot,
  event: ConnectionEvent,
): ConnectionSnapshot {
  switch (event.type) {
    case 'connect':
      if (current.state === 'connecting') return current;
      return {
        ...current,
        state: 'connecting',
        lastErrorCode: undefined,
      };
    case 'connected':
      return {
        ...current,
        state: 'healthy',
        lastSyncAt: event.at ?? current.lastSyncAt,
        lastErrorCode: undefined,
      };
    case 'synced':
      return {
        ...current,
        state: current.state === 'unreachable' || current.state === 'connecting' ? 'healthy' : current.state,
        lastSyncAt: event.at ?? current.lastSyncAt,
        lastErrorCode: undefined,
      };
    case 'degraded':
      return {
        ...current,
        state: 'degraded',
        lastErrorCode: event.code ?? current.lastErrorCode,
      };
    case 'unreachable':
      return {
        ...current,
        state: 'unreachable',
        lastErrorCode: event.code ?? current.lastErrorCode,
      };
    case 'compatibility':
      return { ...current, compatibility: event.value };
    default:
      return current;
  }
}

export type SyncFreshness = 'fresh' | 'stale' | 'unknown';

export function syncFreshness(
  snapshot: ConnectionSnapshot,
  now: number,
  staleAfterMs = 15 * 60_000,
): SyncFreshness {
  if (snapshot.lastSyncAt === undefined) return 'unknown';
  return now - snapshot.lastSyncAt <= staleAfterMs ? 'fresh' : 'stale';
}

export function connectionLabelKey(state: ConnectionState): string {
  return `connection.${state}`;
}

export function isOnline(snapshot: ConnectionSnapshot): boolean {
  return snapshot.state === 'healthy' || snapshot.state === 'degraded';
}

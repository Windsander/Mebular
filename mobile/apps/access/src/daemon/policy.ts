import { MobileError } from '@mebular/mobile-protocol';
import { readJsonFile } from '../fsutil.js';
import { networkUnreachable } from '../errors.js';
import { DaemonHttpError, type DaemonHttpClient } from '../daemon/http.js';

export type SecurityLevel = 'low' | 'medium' | 'high';

export interface PolicySnapshot {
  level: SecurityLevel;
  admitted: ReadonlySet<string>;
  revokedGrantIds: ReadonlySet<string>;
  revokedSubjects: ReadonlySet<string>;
  /** Device ids revoked by the network policy; applies to grant issuers (leaf and chain). */
  revokedIssuerDeviceIds: ReadonlySet<string>;
  /** Public grant ids advertised by PR1's controllerGrants field (informational). */
  controllerGrantIds: ReadonlySet<string>;
  fetchedAt: number;
  source: 'http' | 'file';
}

export interface PolicyReader {
  read(): Promise<PolicySnapshot>;
  invalidate(): void;
}

export interface PolicyRecord {
  grantId?: unknown;
  subject?: unknown;
  issuedAt?: unknown;
  note?: unknown;
}

interface PolicyFileShape {
  level?: unknown;
  admitted?: unknown;
  controllerRevokes?: unknown;
  deviceRevokes?: unknown;
  revokedGrantIds?: unknown;
  revokedSubjects?: unknown;
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0) : [];
}

function asLevel(value: unknown): SecurityLevel {
  return value === 'medium' || value === 'high' ? value : 'low';
}

function recordStrings(value: unknown, key: 'grantId' | 'subject'): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => (entry !== null && typeof entry === 'object' ? (entry as Record<string, unknown>)[key] : entry))
    .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0);
}

function collectRevocations(records: unknown, grantIds: Set<string>, subjects: Set<string>): void {
  if (!Array.isArray(records)) return;
  for (const entry of records) {
    if (entry === null || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const nested = record.controllerRevoke ?? record.deviceRevoke ?? record;
    if (nested === null || typeof nested !== 'object') continue;
    const value = nested as Record<string, unknown>;
    if (typeof value.grantId === 'string' && value.grantId.length > 0) grantIds.add(value.grantId);
    if (typeof value.subject === 'string' && value.subject.length > 0) subjects.add(value.subject);
  }
}

/** Device revocations are issuer revocations; they must not be treated as subject revocations. */
function collectDeviceRevocations(records: unknown, deviceIds: Set<string>): void {
  if (!Array.isArray(records)) return;
  for (const entry of records) {
    if (typeof entry === 'string' && entry.length > 0) {
      deviceIds.add(entry);
      continue;
    }
    if (entry === null || typeof entry !== 'object') continue;
    const nested = (entry as Record<string, unknown>).deviceRevoke ?? entry;
    if (typeof nested === 'string' && nested.length > 0) {
      deviceIds.add(nested);
      continue;
    }
    if (nested === null || typeof nested !== 'object') continue;
    const record = nested as Record<string, unknown>;
    const deviceId = record.subject ?? record.deviceId;
    if (typeof deviceId === 'string' && deviceId.length > 0) deviceIds.add(deviceId);
  }
}

function collectControllerGrants(records: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(records)) return ids;
  for (const entry of records) {
    if (typeof entry === 'string' && entry.length > 0) ids.add(entry);
    else if (entry !== null && typeof entry === 'object') {
      const record = entry as Record<string, unknown>;
      const id = record.grantId ?? (record.grant !== null && typeof record.grant === 'object'
        ? (record.grant as Record<string, unknown>).grantId
        : undefined);
      if (typeof id === 'string' && id.length > 0) ids.add(id);
    }
  }
  return ids;
}

function snapshotFromSecurity(
  security: Record<string, unknown>,
  timeline: unknown,
  source: 'http' | 'file' = 'http',
): Omit<PolicySnapshot, 'fetchedAt' | 'source'> {
  const grantIds = new Set<string>();
  const subjects = new Set<string>();
  const issuerDeviceIds = new Set<string>();
  collectRevocations(security.controllerRevokes, grantIds, subjects);
  collectRevocations(security.revokedControllers, grantIds, subjects);
  collectRevocations(security.revokedGrants, grantIds, subjects);
  collectDeviceRevocations(security.deviceRevokes, issuerDeviceIds);
  for (const id of recordStrings(security.revokedGrantIds, 'grantId')) grantIds.add(id);
  for (const subject of recordStrings(security.revokedSubjects, 'subject')) subjects.add(subject);
  const controllerGrantIds = collectControllerGrants(security.controllerGrants);

  const entries = Array.isArray(timeline)
    ? timeline
    : timeline !== null && typeof timeline === 'object' && Array.isArray((timeline as Record<string, unknown>).events)
      ? ((timeline as Record<string, unknown>).events as unknown[])
      : [];
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue;
    const event = entry as Record<string, unknown>;
    if (event.type === 'controller_revoke') collectRevocations([event], grantIds, subjects);
    if (event.type === 'device_revoke') collectDeviceRevocations([event], issuerDeviceIds);
  }
  return {
    level: asLevel(security.level),
    admitted: new Set(asStrings(security.admitted)),
    revokedGrantIds: grantIds,
    revokedSubjects: subjects,
    revokedIssuerDeviceIds: issuerDeviceIds,
    controllerGrantIds,
  };
}

/** Read-only policy view from the local daemon admin API. */
export class HttpPolicyReader implements PolicyReader {
  constructor(
    private readonly http: DaemonHttpClient,
    private readonly maxAgeMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  invalidate(): void {
    // Intentionally uncached: every command re-reads the authoritative local view.
  }

  async read(): Promise<PolicySnapshot> {
    let policy: Record<string, unknown>;
    try {
      policy = await this.http.controllerPolicy();
    } catch (error) {
      if (error instanceof DaemonHttpError && error.notFound) {
        throw new MobileError('CAPABILITY_MISSING', 'daemon does not expose the controller policy endpoint', {
          details: { capability: 'controller.policy', httpStatus: error.status },
        });
      }
      throw networkUnreachable('daemon controller policy is unavailable');
    }
    return {
      ...snapshotFromSecurity(policy, undefined, 'http'),
      fetchedAt: this.now(),
      source: 'http',
    };
  }
}

/**
 * Read-only policy file reader. Used for local deployments and exercised by tests
 * with a real file. Shape:
 * { level, admitted[], controllerRevokes[{grantId,subject}], deviceRevokes[{subject}], revokedSubjects[] }
 */
export class FilePolicyReader implements PolicyReader {
  constructor(
    private readonly path: string,
    private readonly maxAgeMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  invalidate(): void {}

  async read(): Promise<PolicySnapshot> {
    const file = await readJsonFile<PolicyFileShape>(this.path);
    if (file === null) throw networkUnreachable('policy file is unavailable');
    const grantIds = new Set<string>();
    const subjects = new Set<string>();
    const issuerDeviceIds = new Set<string>();
    collectRevocations(file.controllerRevokes, grantIds, subjects);
    collectDeviceRevocations(file.deviceRevokes, issuerDeviceIds);
    for (const id of recordStrings(file.revokedGrantIds, 'grantId')) grantIds.add(id);
    for (const subject of recordStrings(file.revokedSubjects, 'subject')) subjects.add(subject);
    return {
      level: asLevel(file.level),
      admitted: new Set(asStrings(file.admitted)),
      revokedGrantIds: grantIds,
      revokedSubjects: subjects,
      revokedIssuerDeviceIds: issuerDeviceIds,
      controllerGrantIds: collectControllerGrants((file as Record<string, unknown>).controllerGrants),
      fetchedAt: this.now(),
      source: 'file',
    };
  }
}

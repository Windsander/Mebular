// B1 provenance attestation v2 (sidecar signing/canonical/secret file reader).
//
// The secret is an independent 256-bit value shared only through the fixed
// `<dataDir>/provenance-attestation-secret` file (0600). No env/IPC branches.
// Canonical:v1 binding + fixed defaults are shared with capability via the
// frozen r10 HMAC canonical fixture.

import { createHash, randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  B1_CANONICAL_NORMALIZATION_VERSION,
  B1_CANONICAL_UNICODE_VERSION,
  canonicalJsonV1,
  canonicalSha256HexUtf8,
  detailProvenanceDigest,
  evidenceDigest,
  hmacSha256Hex,
  normalizeCanonicalItem,
  normalizeDetailProvenance,
  normalizeProvenanceMeta,
  provenanceDigest,
  topLevelEvidenceDigest,
  topLevelProvenanceDigest,
} from './hmac-canonical.js';
import { normalizeB1RuntimeSupported } from './normalization.js';

export const PROVENANCE_ATTESTATION_SECRET_FILE = 'provenance-attestation-secret';
export const PROVENANCE_ATTESTATION_VERSION = 'v2' as const;
export const PROVENANCE_ATTESTATION_HEADER = 'x-mebular-provenance-attestation';
export const PROVENANCE_INTERNAL_HEADER = 'x-mebular-internal-provenance';
export const PROVENANCE_INTERNAL_HEADER_VALUE = 'b1';
export const PROVENANCE_ATTESTATION_TIMESTAMP_WINDOW_MS = 300_000;
export const PROVENANCE_ATTESTATION_REPLAY_TTL_MS = 600_000;
export const PROVENANCE_ATTESTATION_PREVIOUS_GRACE_MS = 60_000;
export const PROVENANCE_ATTESTATION_KEY_SLOT_CURRENT = 'current' as const;

export function resolveProvenanceAttestationSecretPath(dataDir: string): string {
  return join(dataDir, PROVENANCE_ATTESTATION_SECRET_FILE);
}

export type ProvenanceSecretReadResult =
  | { ok: true; secret: Buffer; sourcePath: string }
  | { ok: false; reason: 'missing' | 'permissions' | 'invalid_length' | 'corrupt' | 'unreadable' };

/** Parse a 256-bit secret from hex (64 chars) or base64/base64url (32 bytes). */
export function parseProvenanceAttestationSecret(raw: string): Buffer | null {
  const text = String(raw ?? '').trim();
  if (/^[0-9a-fA-F]{64}$/u.test(text)) {
    const secret = Buffer.from(text, 'hex');
    return secret.length === 32 ? secret : null;
  }
  if (/^[A-Za-z0-9+/=_-]{43,44}$/u.test(text)) {
    try {
      const normalized = text.replace(/-/g, '+').replace(/_/g, '/');
      const padded = normalized.length % 4 === 0 ? normalized : normalized.padEnd(normalized.length + (4 - normalized.length % 4), '=');
      const secret = Buffer.from(padded, 'base64');
      if (secret.length === 32) {
        // Strict re-encode check to reject non-canonical padding bits.
        const canonical = secret.toString(padded.endsWith('==') ? 'base64' : 'base64').replace(/=+$/u, '');
        if (canonical !== normalized.replace(/=+$/u, '')) return null;
        return secret;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export async function readProvenanceAttestationSecretFile(
  secretPath: string,
  options: { platform?: NodeJS.Platform } = {},
): Promise<ProvenanceSecretReadResult> {
  const platform = options.platform ?? process.platform;
  try {
    const info = await stat(secretPath);
    if (!info.isFile()) return { ok: false, reason: 'missing' };
    // POSIX requires strict 0600. Windows has no POSIX group/other mode bits
    // (chmod is best-effort there), so only reject mode bits on POSIX.
    if (platform !== 'win32' && (info.mode & 0o077) !== 0) {
      return { ok: false, reason: 'permissions' };
    }
    if (info.size <= 0 || info.size > 256) return { ok: false, reason: 'invalid_length' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return { ok: false, reason: code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  let text: string;
  try {
    text = await readFile(secretPath, 'utf8');
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  const secret = parseProvenanceAttestationSecret(text);
  if (!secret) return { ok: false, reason: 'corrupt' };
  return { ok: true, secret, sourcePath: secretPath };
}

export function isValidProvenanceSecret(secret: unknown): secret is Buffer {
  return Buffer.isBuffer(secret) && secret.length === 32;
}

export interface CanonicalWriteItemInput {
  clientItemId?: unknown;
  domain?: unknown;
  kind?: unknown;
  content?: unknown;
  validFrom?: unknown;
  validTo?: unknown;
  confirmation?: unknown;
  tags?: unknown;
  relatedTo?: unknown;
  provenanceDigest?: unknown;
  evidenceDigest?: unknown;
  provenance?: unknown;
}

export function computeWriteItemDigests(item: Record<string, unknown>): {
  provenanceDigest: string;
  evidenceDigest: string;
  normalizedProvenance: Record<string, unknown>;
} {
  const rawProvenance = item?.provenance && typeof item.provenance === 'object' && !Array.isArray(item.provenance)
    ? item.provenance as Record<string, unknown>
    : {};
  const normalizedProvenance = normalizeProvenanceMeta(rawProvenance);
  return {
    normalizedProvenance,
    provenanceDigest: provenanceDigest(normalizedProvenance),
    evidenceDigest: evidenceDigest(normalizedProvenance.evidence as unknown[]),
  };
}

export function deriveWriteItemConfirmation(item: Record<string, unknown>): unknown {
  const provenance = item.provenance && typeof item.provenance === 'object' && !Array.isArray(item.provenance)
    ? item.provenance as Record<string, unknown>
    : null;
  if (provenance && provenance.confirmation !== undefined) return provenance.confirmation;
  return item.confirmation === undefined ? 'none' : item.confirmation;
}

export function buildWriteCanonicalItems(items: readonly unknown[]): Array<Record<string, unknown>> {
  return items.map((raw) => {
    const item = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : {};
    const digests = computeWriteItemDigests(item);
    return normalizeCanonicalItem({
      clientItemId: item.clientItemId,
      domain: item.domain,
      kind: item.kind,
      content: item.content,
      validFrom: item.validFrom,
      validTo: item.validTo,
      confirmation: deriveWriteItemConfirmation(item),
      tags: item.tags,
      relatedTo: item.relatedTo,
      provenanceDigest: digests.provenanceDigest,
      evidenceDigest: digests.evidenceDigest,
    }) as unknown as Record<string, unknown>;
  });
}

export function sortDetailSpans(spans: unknown): unknown[] {
  if (!Array.isArray(spans)) return [];
  return spans.map((entry) => (entry && typeof entry === 'object' && !Array.isArray(entry)
    ? { ...(entry as Record<string, unknown>) }
    : entry)).sort((left, right) => {
    const a = left && typeof left === 'object' ? left as Record<string, unknown> : {};
    const b = right && typeof right === 'object' ? right as Record<string, unknown> : {};
    const compare = (lk: string, rk: string): number => {
      const av = String(a[lk] ?? '');
      const bv = String(b[rk] ?? '');
      return av < bv ? -1 : av > bv ? 1 : 0;
    };
    return compare('recordId', 'recordId')
      || compare('sourceChunkId', 'sourceChunkId')
      || (Number(a.spanStart ?? 0) - Number(b.spanStart ?? 0));
  });
}

export function normalizeDetailB1Provenance(input: unknown): Record<string, unknown> {
  const normalized = normalizeDetailProvenance(input);
  return {
    ...normalized,
    spans: sortDetailSpans(normalized.spans),
    evidenceRefs: sortDetailSpans(normalized.evidenceRefs),
  };
}

export function computeDetailItemDigests(item: Record<string, unknown>): {
  provenanceDigest: string;
  evidenceDigest: string;
  normalizedProvenance: Record<string, unknown>;
  textContentHash: string;
} {
  const normalizedProvenance = normalizeDetailB1Provenance(item?.provenance);
  const text = typeof item?.text === 'string' ? item.text : '';
  const textContentHash = createHash('sha256').update(text, 'utf8').digest('hex');
  return {
    normalizedProvenance,
    textContentHash,
    provenanceDigest: detailProvenanceDigest(normalizedProvenance),
    evidenceDigest: canonicalSha256HexUtf8(canonicalJsonV1(normalizedProvenance)),
  };
}

export function buildDetailCanonicalItems(items: readonly unknown[]): Array<Record<string, unknown>> {
  return items.map((raw) => {
    const item = raw && typeof raw === 'object' && !Array.isArray(raw)
      ? raw as Record<string, unknown>
      : {};
    const digests = computeDetailItemDigests(item);
    const recordIds = Array.isArray(item.recordIds)
      ? [...new Set(item.recordIds.filter((id): id is string => typeof id === 'string'))].sort()
      : [];
    return {
      clientItemId: typeof item.clientItemId === 'string' ? item.clientItemId : '',
      domain: typeof item.domain === 'string' ? item.domain : '',
      detailKind: typeof item.detailKind === 'string' ? item.detailKind : '',
      threadId: typeof item.threadId === 'string' ? item.threadId : null,
      chunkIndex: Number.isInteger(item.chunkIndex) ? item.chunkIndex : 0,
      role: typeof item.role === 'string' ? item.role : null,
      messageId: typeof item.messageId === 'string' ? item.messageId : null,
      textContentHash: digests.textContentHash,
      recordIds,
      provenanceDigest: digests.provenanceDigest,
      evidenceDigest: digests.evidenceDigest,
    };
  });
}

export interface ProvenanceAttestationBindingInput {
  attestationVersion: 'v2';
  keySlot: string;
  timestamp: number;
  nonce: string;
  httpMethod: 'POST';
  route: '/write' | '/detail';
  serverDerivedActor: string;
  requestId: string;
  idempotencyKeyHeader: string;
  batchId: string | null;
  rawBodySha256: string;
  canonicalItems: unknown[];
  provenanceDigest: string;
  evidenceDigest: string;
}

export interface BuildCanonicalInput {
  keySlot: string;
  timestamp: number;
  nonce: string;
  route: '/write' | '/detail';
  serverDerivedActor: string;
  requestId: string;
  idempotencyKeyHeader: string;
  batchId?: string | null;
  rawBody: string | Buffer;
  payload: Record<string, unknown>;
}

export function buildProvenanceAttestationBinding(input: BuildCanonicalInput): ProvenanceAttestationBindingInput {
  const raw = typeof input.rawBody === 'string' ? Buffer.from(input.rawBody, 'utf8') : input.rawBody;
  const rawBodySha256 = createHash('sha256').update(raw).digest('hex');
  const items = Array.isArray(input.payload.items) ? input.payload.items : [];
  const canonicalItems = input.route === '/write'
    ? buildWriteCanonicalItems(items)
    : buildDetailCanonicalItems(items);
  const provenanceDigestValue = topLevelProvenanceDigest(
    canonicalItems.map((item) => ({
      clientItemId: String(item.clientItemId ?? ''),
      provenanceDigest: typeof item.provenanceDigest === 'string' ? item.provenanceDigest : null,
      evidenceDigest: typeof item.evidenceDigest === 'string' ? item.evidenceDigest : null,
    })),
  );
  const evidenceDigestValue = topLevelEvidenceDigest(
    canonicalItems.map((item) => ({
      evidenceDigest: typeof item.evidenceDigest === 'string' ? item.evidenceDigest : null,
    })),
  );
  return {
    attestationVersion: PROVENANCE_ATTESTATION_VERSION,
    keySlot: input.keySlot,
    timestamp: input.timestamp,
    nonce: input.nonce,
    httpMethod: 'POST',
    route: input.route,
    serverDerivedActor: input.serverDerivedActor,
    requestId: input.requestId,
    idempotencyKeyHeader: input.idempotencyKeyHeader,
    batchId: typeof input.batchId === 'string' ? input.batchId : null,
    rawBodySha256,
    canonicalItems,
    provenanceDigest: provenanceDigestValue,
    evidenceDigest: evidenceDigestValue,
  };
}

export function canonicalBindingBytes(binding: ProvenanceAttestationBindingInput): string {
  return canonicalJsonV1(binding);
}

export function createAttestationNonce(bytes = 18): string {
  return `n_${randomBytes(bytes).toString('hex')}`;
}

export function buildWriteAttestationBody(input: {
  requestId: string;
  actor: { type: string; agentId?: string; displayName?: string };
  items: Array<Record<string, unknown>>;
  batchId?: string | null;
}): Record<string, unknown> {
  const canonicalItems = buildWriteCanonicalItems(input.items);
  return {
    requestId: input.requestId,
    actor: input.actor,
    items: input.items,
    ...(input.batchId ? { batchId: input.batchId } : {}),
    provenanceDigest: topLevelProvenanceDigest(
      canonicalItems.map((item) => ({
        clientItemId: String(item.clientItemId ?? ''),
        provenanceDigest: typeof item.provenanceDigest === 'string' ? item.provenanceDigest : null,
        evidenceDigest: typeof item.evidenceDigest === 'string' ? item.evidenceDigest : null,
      })),
    ),
    evidenceDigest: topLevelEvidenceDigest(
      canonicalItems.map((item) => ({
        evidenceDigest: typeof item.evidenceDigest === 'string' ? item.evidenceDigest : null,
      })),
    ),
  };
}

export function buildDetailAttestationBody(input: {
  requestId: string;
  actor: { type: string; agentId?: string; displayName?: string };
  items: Array<Record<string, unknown>>;
  batchId?: string | null;
}): Record<string, unknown> {
  const canonicalItems = buildDetailCanonicalItems(input.items);
  return {
    requestId: input.requestId,
    actor: input.actor,
    op: 'write',
    items: input.items,
    ...(input.batchId ? { batchId: input.batchId } : {}),
    provenanceDigest: topLevelProvenanceDigest(
      canonicalItems.map((item) => ({
        clientItemId: String(item.clientItemId ?? ''),
        provenanceDigest: typeof item.provenanceDigest === 'string' ? item.provenanceDigest : null,
        evidenceDigest: typeof item.evidenceDigest === 'string' ? item.evidenceDigest : null,
      })),
    ),
    evidenceDigest: topLevelEvidenceDigest(
      canonicalItems.map((item) => ({
        evidenceDigest: typeof item.evidenceDigest === 'string' ? item.evidenceDigest : null,
      })),
    ),
  };
}

export function signProvenanceAttestation(input: {
  secret: Buffer;
  keySlot?: string;
  timestamp?: number;
  nonce?: string;
  route: '/write' | '/detail';
  serverDerivedActor: string;
  requestId: string;
  idempotencyKeyHeader: string;
  batchId?: string | null;
  rawBody: string | Buffer;
  payload: Record<string, unknown>;
}): { header: string; binding: ProvenanceAttestationBindingInput; canonicalBytes: string; canonicalSha256: string; hmacSha256: string } {
  if (!isValidProvenanceSecret(input.secret)) {
    throw new Error('provenance attestation secret must be 32 bytes');
  }
  const keySlot = input.keySlot ?? PROVENANCE_ATTESTATION_KEY_SLOT_CURRENT;
  const timestamp = input.timestamp ?? Date.now();
  const nonce = input.nonce ?? createAttestationNonce();
  const binding = buildProvenanceAttestationBinding({
    keySlot,
    timestamp,
    nonce,
    route: input.route,
    serverDerivedActor: input.serverDerivedActor,
    requestId: input.requestId,
    idempotencyKeyHeader: input.idempotencyKeyHeader,
    batchId: input.batchId ?? (typeof input.payload?.batchId === 'string' && input.payload.batchId.length > 0
      ? input.payload.batchId : null),
    rawBody: input.rawBody,
    payload: input.payload,
  });
  const canonicalBytes = canonicalBindingBytes(binding);
  const canonicalSha256 = canonicalSha256HexUtf8(canonicalBytes);
  const hmacSha256 = hmacSha256Hex(input.secret, canonicalBytes);
  return {
    header: `${PROVENANCE_ATTESTATION_VERSION}.${keySlot}.${timestamp}.${nonce}.${hmacSha256}`,
    binding,
    canonicalBytes,
    canonicalSha256,
    hmacSha256,
  };
}

export function attestationRuntimeUnicodeReady(override?: boolean): boolean {
  return override === undefined ? normalizeB1RuntimeSupported() : override === true;
}

void B1_CANONICAL_NORMALIZATION_VERSION;
void B1_CANONICAL_UNICODE_VERSION;

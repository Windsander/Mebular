// Trusted provenance origin handling shared by memory records, details and sync.
//
// `mebularProvenanceAuthority` is a server-owned metadata marker written only
// by authenticated local attested writes or verified sync origins. Self-reported
// fields inside stored provenance (provenanceAuthority/provenanceOrigin) are
// never trusted as evidence.

import type { Node } from '../types/index.js';

export const PROVENANCE_AUTHORITY_METADATA_KEY = 'mebularProvenanceAuthority';
export type TrustedProvenanceAuthority = 'local-attested' | 'remote-verified';

const RECORD_PRIVILEGED_KEYS = new Set([
  'evidenceVersion',
  'evidence',
  'evidenceStatus',
  'trustScore',
  'trustPolicyVersion',
  'extraction',
  'spans',
  'evidenceRefs',
  'sourceChunkId',
  'quoteHash',
  'normalizationVersion',
  'unicodeVersion',
  'verification',
  'detailRef',
  'provenanceAuthority',
  'provenanceOrigin',
]);

const DETAIL_PRIVILEGED_KEYS = new Set([
  'evidenceVersion',
  'evidence',
  'evidenceStatus',
  'trustScore',
  'trustPolicyVersion',
  'extraction',
  'spans',
  'evidenceRefs',
  'sourceChunkId',
  'quoteHash',
  'normalizationVersion',
  'unicodeVersion',
  'verification',
  'detailRef',
  'provenanceAuthority',
  'provenanceOrigin',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function hasB1PrivilegedProvenance(value: unknown): boolean {
  if (!isRecord(value)) return false;
  for (const key of RECORD_PRIVILEGED_KEYS) {
    if (Object.prototype.hasOwnProperty.call(value, key)) return true;
  }
  return false;
}

/**
 * Strip privileged B1 fields from untrusted/legacy/import provenance. Legacy
 * provenance without B1 fields is returned unchanged to preserve old records.
 */
export function sanitizeUntrustedProvenance(
  input: unknown,
  options: { detail?: boolean } = {},
): { provenance: Record<string, unknown>; changed: boolean; warnings: string[] } {
  if (!isRecord(input)) {
    return { provenance: isRecord(input) ? { ...input } : {}, changed: false, warnings: [] };
  }
  const keys = options.detail ? DETAIL_PRIVILEGED_KEYS : RECORD_PRIVILEGED_KEYS;
  const has = [...keys].some((key) => Object.prototype.hasOwnProperty.call(input, key));
  if (!has) return { provenance: { ...input }, changed: false, warnings: [] };
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (keys.has(key)) continue;
    out[key] = value;
  }
  // Untrusted confirmation must never trigger legacy explicit floors.
  if (Object.prototype.hasOwnProperty.call(out, 'confirmation') || Object.prototype.hasOwnProperty.call(input, 'confirmation')) {
    out.confirmation = 'none';
  }
  if (!options.detail) out.evidenceStatus = 'unverified_external';
  out.provenanceOrigin = 'untrusted';
  return {
    provenance: out,
    changed: true,
    warnings: options.detail
      ? ['detail_provenance_untrusted_stripped']
      : ['remote_provenance_untrusted_stripped'],
  };
}

export function mergeDetailProvenance(
  existing: unknown,
  incoming: unknown,
): Record<string, unknown> {
  const base = isRecord(existing) ? { ...existing } : {};
  const next = isRecord(incoming) ? { ...incoming } : {};
  const dedupe = (items: unknown[]): Array<Record<string, unknown>> => {
    const seen = new Set<string>();
    const out: Array<Record<string, unknown>> = [];
    for (const item of items) {
      if (!isRecord(item)) continue;
      const key = JSON.stringify(Object.keys(item).sort().map((field) => [field, item[field]]));
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...item });
    }
    return out;
  };
  const existingSpans = Array.isArray(base.spans) ? base.spans : [];
  const incomingSpans = Array.isArray(next.spans) ? next.spans : [];
  const existingRefs = Array.isArray(base.evidenceRefs) ? base.evidenceRefs : [];
  const incomingRefs = Array.isArray(next.evidenceRefs) ? next.evidenceRefs : [];
  const spans = dedupe([...existingSpans, ...incomingSpans]).slice(0, 32);
  const evidenceRefs = dedupe([...existingRefs, ...incomingRefs]).slice(0, 32);
  // Keep existing top-level B1 fields where present; incoming may update B1
  // metadata fields but must not drop existing spans/evidenceRefs or recordIds.
  const merged: Record<string, unknown> = {
    ...base,
    ...next,
    ...(existingSpans.length > 0 || incomingSpans.length > 0 ? { spans } : {}),
    ...(existingRefs.length > 0 || incomingRefs.length > 0 ? { evidenceRefs } : {}),
  };
  const trimBlock = (items: Array<Record<string, unknown>>): Array<Record<string, unknown>> => {
    const working = [...items];
    while (working.length > 0 && Buffer.byteLength(JSON.stringify(working), 'utf8') > 4096) working.pop();
    return working;
  };
  if (Array.isArray(merged.spans)) merged.spans = trimBlock(merged.spans as Array<Record<string, unknown>>);
  if (Array.isArray(merged.evidenceRefs)) merged.evidenceRefs = trimBlock(merged.evidenceRefs as Array<Record<string, unknown>>);
  while (Buffer.byteLength(JSON.stringify(merged), 'utf8') > 8192
    && (Array.isArray(merged.spans) && merged.spans.length > 0
      || Array.isArray(merged.evidenceRefs) && merged.evidenceRefs.length > 0)) {
    const spansLen = Array.isArray(merged.spans) ? merged.spans.length : 0;
    const refsLen = Array.isArray(merged.evidenceRefs) ? merged.evidenceRefs.length : 0;
    if (refsLen >= spansLen && refsLen > 0) merged.evidenceRefs = (merged.evidenceRefs as unknown[]).slice(0, -1);
    else if (spansLen > 0) merged.spans = (merged.spans as unknown[]).slice(0, -1);
    else break;
  }
  return merged;
}

export function sanitizeNodeForSyncOrigin(
  node: Node,
  options: { trustedPeerDeviceId?: string | null } = {},
): Node {
  if (!node || !isRecord(node.metadata)) return node;
  const metadata = node.metadata as Record<string, unknown>;
  const rawProvenance = metadata.provenance;
  const trustedRemote = typeof options.trustedPeerDeviceId === 'string' && options.trustedPeerDeviceId.length > 0;
  if (trustedRemote) {
    if (!hasB1PrivilegedProvenance(rawProvenance)) {
      // Still ensure a forged local marker cannot survive remote sync.
      if (metadata[PROVENANCE_AUTHORITY_METADATA_KEY] !== 'local-attested') return node;
      const nextMetadata = { ...metadata };
      delete nextMetadata[PROVENANCE_AUTHORITY_METADATA_KEY];
      return { ...node, metadata: nextMetadata };
    }
    const provenance = isRecord(rawProvenance) ? { ...rawProvenance } : {};
    delete provenance.provenanceAuthority;
    provenance.provenanceOrigin = 'remote';
    return {
      ...node,
      metadata: {
        ...metadata,
        provenance,
        [PROVENANCE_AUTHORITY_METADATA_KEY]: 'remote-verified',
      },
    };
  }
  const sanitized = sanitizeUntrustedProvenance(rawProvenance, {
    detail: node.type === 'detail_record',
  });
  const hadMarker = Object.prototype.hasOwnProperty.call(metadata, PROVENANCE_AUTHORITY_METADATA_KEY);
  if (!sanitized.changed && !hadMarker) return node;
  const nextMetadata = { ...metadata };
  delete nextMetadata[PROVENANCE_AUTHORITY_METADATA_KEY];
  if (sanitized.changed) nextMetadata.provenance = sanitized.provenance;
  return { ...node, metadata: nextMetadata };
}

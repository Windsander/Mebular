// Canonical:v1 JSON serialization, fixed schema defaults, digests, and HMAC.
//
// Frozen by tests/fixtures/memory-extraction-b1/b1-r10-hmac-canonical-vectors.json.
// Canonical:v1 rules:
//   - object keys sorted by UTF-8 byte order ascending
//   - only null/boolean/string/safe integer/array/plain object
//   - floats/NaN/Infinity/-Infinity/undefined/function/symbol/BigInt rejected
//   - -0 normalized to 0; integers within Number.MIN_SAFE_INTEGER..MAX_SAFE_INTEGER
//   - standard JSON escapes; lone surrogates rejected; arrays preserve order
//   - missing schema fields are filled with fixed defaults before serialization
//
// This module has no dependency on @mebular/core.

import { createHash, createHmac } from 'node:crypto';

export const B1_CANONICAL_VERSION = 'canonical:v1' as const;
export const B1_CANONICAL_NORMALIZATION_VERSION = 'nfkc-utf16-v1' as const;
export const B1_CANONICAL_UNICODE_VERSION = '15.1.0' as const;

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

function assertString(value: string): string {
  if (LONE_SURROGATE_RE.test(value)) throw new TypeError('canonical:v1 rejects lone surrogates');
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareUtf8Keys(left: string, right: string): number {
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left.charCodeAt(index);
    const b = right.charCodeAt(index);
    if (a === b) continue;
    if (a < 0x80 && b < 0x80) return a - b;
    return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
  }
  return left.length - right.length;
}

export function canonicalJsonV1(value: unknown): string {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(assertString(value as string));
  if (type === 'number') {
    const number = value as number;
    if (!Number.isFinite(number)) throw new TypeError('canonical:v1 rejects non-finite numbers');
    if (Object.is(number, -0)) return '0';
    if (!Number.isInteger(number)) throw new TypeError('canonical:v1 rejects floats');
    if (!Number.isSafeInteger(number)) throw new TypeError('canonical:v1 rejects unsafe integers');
    return String(number);
  }
  if (Array.isArray(value)) {
    let out = '[';
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) {
        throw new TypeError('canonical:v1 rejects sparse arrays');
      }
      const entry = value[index];
      if (entry === undefined) throw new TypeError('canonical:v1 rejects undefined');
      if (index > 0) out += ',';
      out += canonicalJsonV1(entry);
    }
    return `${out}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort(compareUtf8Keys);
    let out = '{';
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index]!;
      const entry = value[key];
      if (entry === undefined) throw new TypeError('canonical:v1 rejects undefined');
      if (index > 0) out += ',';
      out += `${JSON.stringify(assertString(key))}:${canonicalJsonV1(entry)}`;
    }
    return `${out}}`;
  }
  throw new TypeError(`canonical:v1 rejects type ${type}`);
}

export function canonicalSha256HexUtf8(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function hmacSha256Hex(secret: string | Buffer, message: string): string {
  const key = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : secret;
  return createHmac('sha256', key).update(message, 'utf8').digest('hex');
}

export const B1_CANONICAL_ITEM_DEFAULTS = Object.freeze({
  domain: '',
  kind: '',
  content: Object.freeze({}),
  validFrom: null as number | null,
  validTo: null as number | null,
  confirmation: 'none',
  tags: Object.freeze([]) as readonly string[],
  relatedTo: Object.freeze([]) as readonly string[],
  provenanceDigest: null as string | null,
  evidenceDigest: null as string | null,
});

export interface CanonicalItemV1 {
  clientItemId: string;
  domain: string;
  kind: string;
  content: Record<string, unknown>;
  validFrom: number | null;
  validTo: number | null;
  confirmation: string;
  tags: string[];
  relatedTo: string[];
  provenanceDigest: string | null;
  evidenceDigest: string | null;
}

export function normalizeCanonicalItem(input: unknown): CanonicalItemV1 {
  if (!isPlainObject(input)) throw new TypeError('canonical item must be an object');
  const clientItemId = input.clientItemId;
  if (typeof clientItemId !== 'string' || clientItemId.length === 0) {
    throw new TypeError('canonical item clientItemId is required');
  }
  const pick = <T>(key: keyof typeof B1_CANONICAL_ITEM_DEFAULTS, fallback: T): T => {
    const value = input[key];
    return (value === undefined ? fallback : value) as T;
  };
  const rawProvenance = isPlainObject(input.provenance) ? input.provenance : null;
  const confirmation = rawProvenance && rawProvenance.confirmation !== undefined
    ? rawProvenance.confirmation as string
    : pick('confirmation', B1_CANONICAL_ITEM_DEFAULTS.confirmation);
  return {
    clientItemId,
    domain: pick('domain', B1_CANONICAL_ITEM_DEFAULTS.domain),
    kind: pick('kind', B1_CANONICAL_ITEM_DEFAULTS.kind),
    content: pick('content', {} as Record<string, unknown>),
    validFrom: pick('validFrom', null),
    validTo: pick('validTo', null),
    confirmation,
    tags: pick('tags', [] as string[]),
    relatedTo: pick('relatedTo', [] as string[]),
    provenanceDigest: pick('provenanceDigest', null),
    evidenceDigest: pick('evidenceDigest', null),
  };
}

export function normalizeCanonicalItems(items: unknown): CanonicalItemV1[] {
  if (!Array.isArray(items)) throw new TypeError('canonicalItems must be an array');
  return items.map(normalizeCanonicalItem);
}

export const B1_DETAIL_REF_DEFAULTS = Object.freeze({
  detailDomain: null as string | null,
  detailKind: null as string | null,
  threadId: null as string | null,
  chunkIndex: 0,
  contentHash: null as string | null,
  sourceChunkId: null as string | null,
  messageId: null as string | null,
  role: null as string | null,
});

export function normalizeDetailRef(input: unknown): Record<string, unknown> {
  const source = isPlainObject(input) ? input : {};
  return {
    detailDomain: source.detailDomain === undefined ? null : source.detailDomain,
    detailKind: source.detailKind === undefined ? null : source.detailKind,
    threadId: source.threadId === undefined ? null : source.threadId,
    chunkIndex: source.chunkIndex === undefined ? 0 : source.chunkIndex,
    contentHash: source.contentHash === undefined ? null : source.contentHash,
    sourceChunkId: source.sourceChunkId === undefined ? null : source.sourceChunkId,
    messageId: source.messageId === undefined ? null : source.messageId,
    role: source.role === undefined ? null : source.role,
  };
}

export interface EvidenceMetaV1 {
  sourceChunkId: string | null;
  messageId: string | null;
  role: string | null;
  at: number | null;
  chunkIndex: number;
  contentHash: string | null;
  quoteHash: string | null;
  spanStart: number;
  spanEnd: number;
  quoteLength: number;
  normalizationVersion: string;
  unicodeVersion: string;
  detailRef: Record<string, unknown>;
  verification: string;
  quoteKind: string;
}

export function normalizeEvidenceMeta(input: unknown): EvidenceMetaV1 {
  const source = isPlainObject(input) ? input : {};
  const get = <T>(key: string, fallback: T): T => (
    source[key] === undefined ? fallback : source[key] as T
  );
  return {
    sourceChunkId: get('sourceChunkId', null),
    messageId: get('messageId', null),
    role: get('role', null),
    at: get('at', null),
    chunkIndex: get('chunkIndex', 0),
    contentHash: get('contentHash', null),
    quoteHash: get('quoteHash', null),
    spanStart: get('spanStart', 0),
    spanEnd: get('spanEnd', 0),
    quoteLength: get('quoteLength', 0),
    normalizationVersion: get('normalizationVersion', B1_CANONICAL_NORMALIZATION_VERSION),
    unicodeVersion: get('unicodeVersion', B1_CANONICAL_UNICODE_VERSION),
    detailRef: normalizeDetailRef(source.detailRef),
    verification: get('verification', 'unverified'),
    quoteKind: get('quoteKind', 'quote'),
  };
}

export function normalizeEvidenceMetaArray(input: unknown): EvidenceMetaV1[] {
  if (!Array.isArray(input)) throw new TypeError('evidenceMetaArray must be an array');
  return input.map(normalizeEvidenceMeta);
}

export const B1_EXTRACTION_DEFAULTS = Object.freeze({
  batchId: null as string | null,
  promptVersion: null as string | null,
  schemaVersion: null as string | null,
  extractor: null as string | null,
  degraded: false,
  fallbackReason: null as string | null,
});

export function normalizeExtractionMeta(input: unknown): Record<string, unknown> {
  const source = isPlainObject(input) ? input : {};
  const get = <T>(key: string, fallback: T): T => (
    source[key] === undefined ? fallback : source[key] as T
  );
  return {
    batchId: get('batchId', null),
    promptVersion: get('promptVersion', null),
    schemaVersion: get('schemaVersion', null),
    extractor: get('extractor', null),
    degraded: get('degraded', false),
    fallbackReason: get('fallbackReason', null),
  };
}

export function normalizeProvenanceMeta(input: unknown): Record<string, unknown> {
  const source = isPlainObject(input) ? input : {};
  const get = <T>(key: string, fallback: T): T => (
    source[key] === undefined ? fallback : source[key] as T
  );
  return {
    source: get('source', null),
    extractor: get('extractor', null),
    model: get('model', null),
    threadId: get('threadId', null),
    confirmation: get('confirmation', 'none'),
    evidenceVersion: get('evidenceVersion', 1),
    evidence: normalizeEvidenceMetaArray(get('evidence', [])),
    evidenceStatus: get('evidenceStatus', 'legacy_unverified'),
    trustScore: get('trustScore', '0.0000'),
    trustPolicyVersion: get('trustPolicyVersion', 'b1-trust-v1'),
    extraction: normalizeExtractionMeta(source.extraction),
    agentName: get('agentName', null),
    messageIds: get('messageIds', []),
  };
}

export function normalizeDetailProvenance(input: unknown): Record<string, unknown> {
  const source = isPlainObject(input) ? input : {};
  const get = <T>(key: string, fallback: T): T => (
    source[key] === undefined ? fallback : source[key] as T
  );
  return {
    evidenceVersion: get('evidenceVersion', 1),
    spans: get('spans', []),
    evidenceRefs: get('evidenceRefs', []),
    sourceChunkId: get('sourceChunkId', null),
    messageId: get('messageId', null),
    role: get('role', null),
    quoteHash: get('quoteHash', null),
    normalizationVersion: get('normalizationVersion', B1_CANONICAL_NORMALIZATION_VERSION),
    unicodeVersion: get('unicodeVersion', B1_CANONICAL_UNICODE_VERSION),
  };
}

function compareNullableString(left: unknown, right: unknown): number {
  const a = left === null || left === undefined ? '' : String(left);
  const b = right === null || right === undefined ? '' : String(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** evidenceMetaArray sorted by sourceChunkId, then messageId/role/chunkIndex. */
export function sortEvidenceMetaArray(input: unknown): EvidenceMetaV1[] {
  const normalized = normalizeEvidenceMetaArray(input);
  return normalized.slice().sort((left, right) => (
    compareNullableString(left.sourceChunkId, right.sourceChunkId)
    || compareNullableString(left.messageId, right.messageId)
    || compareNullableString(left.role, right.role)
    || (left.chunkIndex - right.chunkIndex)
  ));
}

export function provenanceDigest(provenanceMeta: unknown): string {
  return canonicalSha256HexUtf8(canonicalJsonV1(normalizeProvenanceMeta(provenanceMeta)));
}

export function evidenceDigest(evidenceMetaArray: unknown): string {
  return canonicalSha256HexUtf8(canonicalJsonV1(sortEvidenceMetaArray(evidenceMetaArray)));
}

export function topLevelProvenanceDigest(items: Array<{ clientItemId: string; provenanceDigest?: string | null; evidenceDigest?: string | null }>): string {
  return canonicalSha256HexUtf8(canonicalJsonV1(items.map((item) => ({
    clientItemId: item.clientItemId,
    provenanceDigest: item.provenanceDigest ?? null,
    evidenceDigest: item.evidenceDigest ?? null,
  }))));
}

export function topLevelEvidenceDigest(items: Array<{ evidenceDigest?: string | null }>): string {
  return canonicalSha256HexUtf8(canonicalJsonV1(items.map((item) => item.evidenceDigest ?? null)));
}

export function detailProvenanceDigest(detailProvenance: unknown): string {
  return canonicalSha256HexUtf8(canonicalJsonV1(normalizeDetailProvenance(detailProvenance)));
}

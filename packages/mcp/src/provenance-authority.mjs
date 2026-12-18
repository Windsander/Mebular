// B1 provenance authority: independent attestation secret/keyring, canonical:v1
// HMAC binding, atomic nonce replay reservation, and attested /write + /detail
// provenance validation/truncation formulas.
//
// This module is an internal implementation detail of memory-capability.mjs.
// It must not expose the attestation secret through HTTP/status/logs/errors.

import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { APP_VERSION } from './version.mjs';

export const PROVENANCE_ATTESTATION_SECRET_FILE = 'provenance-attestation-secret';
export const PROVENANCE_ATTESTATION_VERSION = 'v2';
export const PROVENANCE_ATTESTATION_HEADER = 'x-mebular-provenance-attestation';
export const PROVENANCE_INTERNAL_HEADER = 'x-mebular-internal-provenance';
export const PROVENANCE_INTERNAL_HEADER_VALUE = 'b1';
export const PROVENANCE_ATTESTATION_TIMESTAMP_WINDOW_MS = 300_000;
export const PROVENANCE_ATTESTATION_REPLAY_TTL_MS = 600_000;
export const PROVENANCE_ATTESTATION_PREVIOUS_GRACE_MS = 60_000;
export const PROVENANCE_ATTESTATION_REPLAY_MAX_ENTRIES = 1024;

export const B1_MAX_PROVENANCE_BYTES = 8192;
export const B1_MAX_EVIDENCE_BLOCK_BYTES = 4096;
export const B1_MAX_EVIDENCE_PER_CANDIDATE = 4;
export const B1_MAX_SPANS = 32;
export const B1_MAX_EVIDENCE_REFS = 32;
export const B1_MAX_CANDIDATES_PER_BATCH = 20;
export const B1_TRUST_POLICY_VERSION = 'b1-trust-v1';
export const B1_NORMALIZATION_VERSION = 'nfkc-utf16-v1';
export const B1_UNICODE_VERSION = '15.1.0';
export const B1_OPEN_VALID_TO = 9999999999999;
export const B1_SOURCE_CHUNK_ID_RE = /^c_[0-9a-f]{40}$/u;
export const B1_SHA256_HEX_RE = /^[0-9a-f]{64}$/u;

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

export class ProvenanceAuthorityError extends Error {
  constructor(status, code, message, details, retryable = false) {
    super(message);
    this.name = 'ProvenanceAuthorityError';
    this.isProvenanceAuthorityError = true;
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryable = retryable;
  }
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPlainObject(value) {
  if (!isObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function assertString(value) {
  if (LONE_SURROGATE_RE.test(value)) throw new TypeError('canonical:v1 rejects lone surrogates');
  return value;
}

function compareUtf8Keys(left, right) {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

export function canonicalJsonV1(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(assertString(value));
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonical:v1 rejects non-finite numbers');
    if (Object.is(value, -0)) return '0';
    if (!Number.isInteger(value)) throw new TypeError('canonical:v1 rejects floats');
    if (!Number.isSafeInteger(value)) throw new TypeError('canonical:v1 rejects unsafe integers');
    return String(value);
  }
  if (Array.isArray(value)) {
    const items = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) throw new TypeError('canonical:v1 rejects sparse arrays');
      const entry = value[index];
      if (entry === undefined) throw new TypeError('canonical:v1 rejects undefined');
      items.push(canonicalJsonV1(entry));
    }
    return `[${items.join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort(compareUtf8Keys);
    const parts = [];
    for (const key of keys) {
      const entry = value[key];
      if (entry === undefined) throw new TypeError('canonical:v1 rejects undefined');
      parts.push(`${JSON.stringify(assertString(key))}:${canonicalJsonV1(entry)}`);
    }
    return `{${parts.join(',')}}`;
  }
  throw new TypeError(`canonical:v1 rejects type ${type}`);
}

export function canonicalSha256HexUtf8(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function hmacSha256Hex(secret, message) {
  const key = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : secret;
  return createHmac('sha256', key).update(message, 'utf8').digest('hex');
}

export const B1_CANONICAL_ITEM_DEFAULTS = Object.freeze({
  domain: '',
  kind: '',
  content: {},
  validFrom: null,
  validTo: null,
  confirmation: 'none',
  tags: [],
  relatedTo: [],
  provenanceDigest: null,
  evidenceDigest: null,
});

export function normalizeCanonicalItem(input) {
  if (!isObject(input)) throw new TypeError('canonical item must be an object');
  const clientItemId = input.clientItemId;
  if (typeof clientItemId !== 'string' || clientItemId.length === 0) {
    throw new TypeError('canonical item clientItemId is required');
  }
  const pick = (key, fallback) => (input[key] === undefined ? fallback : input[key]);
  const provenance = isObject(input.provenance) ? input.provenance : null;
  const confirmation = provenance && provenance.confirmation !== undefined
    ? provenance.confirmation
    : pick('confirmation', 'none');
  return {
    clientItemId,
    domain: pick('domain', ''),
    kind: pick('kind', ''),
    content: pick('content', {}),
    validFrom: pick('validFrom', null),
    validTo: pick('validTo', null),
    confirmation,
    tags: pick('tags', []),
    relatedTo: pick('relatedTo', []),
    provenanceDigest: pick('provenanceDigest', null),
    evidenceDigest: pick('evidenceDigest', null),
  };
}

export function normalizeCanonicalItems(items) {
  if (!Array.isArray(items)) throw new TypeError('canonicalItems must be an array');
  return items.map(normalizeCanonicalItem);
}

export function normalizeDetailRef(input) {
  const source = isObject(input) ? input : {};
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

export function normalizeEvidenceMeta(input) {
  const source = isObject(input) ? input : {};
  const get = (key, fallback) => (source[key] === undefined ? fallback : source[key]);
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
    normalizationVersion: get('normalizationVersion', B1_NORMALIZATION_VERSION),
    unicodeVersion: get('unicodeVersion', B1_UNICODE_VERSION),
    detailRef: normalizeDetailRef(source.detailRef),
    verification: get('verification', 'unverified'),
    quoteKind: get('quoteKind', 'quote'),
  };
}

export function normalizeEvidenceMetaArray(input) {
  if (!Array.isArray(input)) throw new TypeError('evidenceMetaArray must be an array');
  return input.map(normalizeEvidenceMeta);
}

export function normalizeExtractionMeta(input) {
  const source = isObject(input) ? input : {};
  const get = (key, fallback) => (source[key] === undefined ? fallback : source[key]);
  return {
    batchId: get('batchId', null),
    promptVersion: get('promptVersion', null),
    schemaVersion: get('schemaVersion', null),
    extractor: get('extractor', null),
    degraded: get('degraded', false),
    fallbackReason: get('fallbackReason', null),
  };
}

export function normalizeProvenanceMeta(input) {
  const source = isObject(input) ? input : {};
  const get = (key, fallback) => (source[key] === undefined ? fallback : source[key]);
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
    trustPolicyVersion: get('trustPolicyVersion', B1_TRUST_POLICY_VERSION),
    extraction: normalizeExtractionMeta(source.extraction),
    agentName: get('agentName', null),
    messageIds: get('messageIds', []),
  };
}

export function normalizeDetailProvenance(input) {
  const source = isObject(input) ? input : {};
  const get = (key, fallback) => (source[key] === undefined ? fallback : source[key]);
  return {
    evidenceVersion: get('evidenceVersion', 1),
    spans: get('spans', []),
    evidenceRefs: get('evidenceRefs', []),
    sourceChunkId: get('sourceChunkId', null),
    messageId: get('messageId', null),
    role: get('role', null),
    quoteHash: get('quoteHash', null),
    normalizationVersion: get('normalizationVersion', B1_NORMALIZATION_VERSION),
    unicodeVersion: get('unicodeVersion', B1_UNICODE_VERSION),
  };
}

function compareNullableString(left, right) {
  const a = left === null || left === undefined ? '' : String(left);
  const b = right === null || right === undefined ? '' : String(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortEvidenceMetaArray(input) {
  const normalized = normalizeEvidenceMetaArray(input);
  return normalized.slice().sort((left, right) => (
    compareNullableString(left.sourceChunkId, right.sourceChunkId)
    || compareNullableString(left.messageId, right.messageId)
    || compareNullableString(left.role, right.role)
    || (left.chunkIndex - right.chunkIndex)
  ));
}

export function provenanceDigest(provenanceMeta) {
  return canonicalSha256HexUtf8(canonicalJsonV1(normalizeProvenanceMeta(provenanceMeta)));
}

export function evidenceDigest(evidenceMetaArray) {
  return canonicalSha256HexUtf8(canonicalJsonV1(sortEvidenceMetaArray(evidenceMetaArray)));
}

export function topLevelProvenanceDigest(items) {
  return canonicalSha256HexUtf8(canonicalJsonV1(items.map((item) => ({
    clientItemId: item.clientItemId,
    provenanceDigest: item.provenanceDigest ?? null,
    evidenceDigest: item.evidenceDigest ?? null,
  }))));
}

export function topLevelEvidenceDigest(items) {
  return canonicalSha256HexUtf8(canonicalJsonV1(items.map((item) => item.evidenceDigest ?? null)));
}

export function sortDetailSpans(spans) {
  if (!Array.isArray(spans)) return [];
  return spans.map((entry) => (isObject(entry) ? { ...entry } : entry)).sort((left, right) => {
    const a = isObject(left) ? left : {};
    const b = isObject(right) ? right : {};
    return compareNullableString(a.recordId, b.recordId)
      || compareNullableString(a.sourceChunkId, b.sourceChunkId)
      || (Number(a.spanStart ?? 0) - Number(b.spanStart ?? 0));
  });
}

export function normalizeDetailB1Provenance(provenance) {
  const normalized = normalizeDetailProvenance(provenance);
  return {
    ...normalized,
    spans: sortDetailSpans(normalized.spans),
    evidenceRefs: sortDetailSpans(normalized.evidenceRefs),
  };
}

export function detailProvenanceDigest(detailProvenance) {
  return canonicalSha256HexUtf8(canonicalJsonV1(normalizeDetailB1Provenance(detailProvenance)));
}

export function computeWriteItemDigests(item) {
  const raw = isObject(item?.provenance) ? item.provenance : {};
  const normalized = normalizeProvenanceMeta(raw);
  return {
    normalizedProvenance: normalized,
    provenanceDigest: provenanceDigest(normalized),
    evidenceDigest: evidenceDigest(normalized.evidence),
  };
}

export function computeDetailItemDigests(item) {
  const normalized = normalizeDetailB1Provenance(item?.provenance);
  const text = typeof item?.text === 'string' ? item.text : '';
  const textContentHash = sha256Hex(Buffer.from(text, 'utf8'));
  return {
    normalizedProvenance: normalized,
    textContentHash,
    provenanceDigest: detailProvenanceDigest(normalized),
    evidenceDigest: canonicalSha256HexUtf8(canonicalJsonV1(normalized)),
  };
}

export function deriveWriteItemConfirmation(item) {
  if (isObject(item?.provenance) && item.provenance.confirmation !== undefined) {
    return item.provenance.confirmation;
  }
  return item?.confirmation === undefined ? 'none' : item.confirmation;
}

export function buildWriteCanonicalItems(items) {
  return items.map((raw) => {
    const item = isObject(raw) ? raw : {};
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
    });
  });
}

export function buildDetailCanonicalItems(items) {
  return items.map((raw) => {
    const item = isObject(raw) ? raw : {};
    const digests = computeDetailItemDigests(item);
    const recordIds = Array.isArray(item.recordIds)
      ? [...new Set(item.recordIds.filter((id) => typeof id === 'string'))].sort()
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

export function buildAttestationCanonicalBinding({
  keySlot,
  timestamp,
  nonce,
  route,
  serverDerivedActor,
  requestId,
  idempotencyKeyHeader,
  batchId,
  rawBody,
  payload,
}) {
  const raw = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  const rawBodySha256 = sha256Hex(raw);
  const items = Array.isArray(payload?.items) ? payload.items : [];
  const canonicalItems = route === '/detail'
    ? buildDetailCanonicalItems(items)
    : buildWriteCanonicalItems(items);
  const topProvenance = topLevelProvenanceDigest(canonicalItems.map((item) => ({
    clientItemId: String(item.clientItemId ?? ''),
    provenanceDigest: typeof item.provenanceDigest === 'string' ? item.provenanceDigest : null,
    evidenceDigest: typeof item.evidenceDigest === 'string' ? item.evidenceDigest : null,
  })));
  const topEvidence = topLevelEvidenceDigest(canonicalItems.map((item) => ({
    evidenceDigest: typeof item.evidenceDigest === 'string' ? item.evidenceDigest : null,
  })));
  return {
    attestationVersion: PROVENANCE_ATTESTATION_VERSION,
    keySlot,
    timestamp,
    nonce,
    httpMethod: 'POST',
    route,
    serverDerivedActor,
    requestId,
    idempotencyKeyHeader,
    batchId: typeof batchId === 'string' ? batchId : null,
    rawBodySha256,
    canonicalItems,
    provenanceDigest: topProvenance,
    evidenceDigest: topEvidence,
  };
}

// ---------- secret file + keyring ----------

export function parseProvenanceAttestationSecret(raw) {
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
        // Strict re-encode check: reject non-canonical padding bits (same as sidecar).
        const canonical = secret.toString('base64').replace(/=+$/u, '');
        if (canonical !== normalized.replace(/=+$/u, '')) return null;
        return secret;
      }
    } catch {
      return null;
    }
  }
  return null;
}

async function fsyncDirectory(dir) {
  try {
    const handle = await open(dir, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  } catch {
    // Some platforms/filesystems do not allow directory fsync; rename is atomic.
  }
}

async function writeSecretFileAtomic(path, secret, dirMode = 0o700, fileMode = 0o600) {
  await mkdir(dirname(path), { recursive: true, mode: dirMode });
  await chmod(dirname(path), dirMode).catch(() => undefined);
  const text = secret.toString('hex');
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const handle = await open(tmp, 'wx', fileMode);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(tmp, fileMode).catch(() => undefined);
    await rename(tmp, path);
    await chmod(path, fileMode).catch(() => undefined);
    await fsyncDirectory(dirname(path));
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function readProvenanceAttestationSecretFile(secretPath, options = {}) {
  const platform = options.platform ?? process.platform;
  try {
    const info = await stat(secretPath);
    if (!info.isFile()) return { ok: false, reason: 'missing' };
    // POSIX requires strict 0600 (no group/other bits). Windows does not
    // implement POSIX mode bits (chmod can only toggle read-only), so reject
    // only on POSIX; all other checks remain identical.
    if (platform !== 'win32' && (info.mode & 0o077) !== 0) {
      return { ok: false, reason: 'permissions' };
    }
    if (info.size <= 0 || info.size > 256) return { ok: false, reason: 'invalid_length' };
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
  let text;
  try {
    text = await readFile(secretPath, 'utf8');
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  const secret = parseProvenanceAttestationSecret(text);
  if (!secret) return { ok: false, reason: 'corrupt' };
  return { ok: true, secret, sourcePath: secretPath };
}

export class ProvenanceAttestationKeyring {
  constructor({ dataDir, now = () => Date.now(), rotateIntervalMs = 0, platform = process.platform } = {}) {
    this.dataDir = dataDir;
    this.now = now;
    this.rotateIntervalMs = rotateIntervalMs;
    this.platform = platform;
    this.secretPath = join(dataDir, PROVENANCE_ATTESTATION_SECRET_FILE);
    this.current = null;
    this.previous = null;
    this.ready = false;
    this.opChain = Promise.resolve();
  }

  runSerialized(fn) {
    const run = this.opChain.then(fn, fn);
    this.opChain = run.then(() => undefined, () => undefined);
    return run;
  }

  prepare() {
    return this.runSerialized(() => this.prepareSerialized());
  }

  async prepareSerialized() {
    if (!this.dataDir) throw new ProvenanceAuthorityError(503, 'provenance_secret_unavailable', '缺少 dataDir，无法准备 provenance secret');
    if (this.isReady()) {
      // Idempotent prepare: repeated serve config updates must not rotate the
      // current secret without grace (rotate() is the explicit rotation path).
      // Always re-read the shared secret file: disk is the source of truth
      // for the sidecar, so a cached key must never outlive/override it.
      const disk = await readProvenanceAttestationSecretFile(this.secretPath, { platform: this.platform });
      if (disk.ok && this.current && disk.secret.equals(this.current.secret)) {
        return { ready: true, secretPath: this.secretPath, reused: true };
      }
      // Disk missing/corrupt/unreadable/permissions mismatch or valid but
      // different from cache: never report ready/reused; recover below and
      // keep the previously cached key as previous with the 60s grace.
      const recoverySecret = disk.ok ? disk.secret : randomBytes(32);
      const previousCurrent = this.current;
      try {
        if (!disk.ok) {
          await this.cleanupStaleTempFiles();
          await writeSecretFileAtomic(this.secretPath, recoverySecret);
        }
        const verified = await readProvenanceAttestationSecretFile(this.secretPath, { platform: this.platform });
        if (!verified.ok || !verified.secret.equals(recoverySecret)) {
          throw new ProvenanceAuthorityError(503, 'provenance_secret_unavailable', 'provenance secret 文件校验失败');
        }
        const at = this.now();
        this.previous = previousCurrent
          ? {
            keySlot: this.previous?.keySlot ?? 'previous',
            secret: previousCurrent.secret,
            expiresAt: at + PROVENANCE_ATTESTATION_PREVIOUS_GRACE_MS,
          }
          : null;
        this.current = { keySlot: 'current', secret: recoverySecret, createdAt: at };
        this.ready = true;
        return { ready: true, secretPath: this.secretPath, reused: false, recovered: true };
      } catch (error) {
        this.ready = false;
        this.current = null;
        this.previous = null;
        throw error instanceof ProvenanceAuthorityError
          ? error
          : new ProvenanceAuthorityError(503, 'provenance_secret_unavailable', 'provenance secret 恢复失败');
      }
    }
    const secret = randomBytes(32);
    try {
      await this.cleanupStaleTempFiles();
      await writeSecretFileAtomic(this.secretPath, secret);
      this.current = { keySlot: 'current', secret, createdAt: this.now() };
      this.previous = null;
      this.ready = true;
      // Verify readability after write; POSIX also verifies 0600, Windows
      // intentionally skips POSIX mode bits (chmod is best effort there).
      const check = await readProvenanceAttestationSecretFile(this.secretPath, { platform: this.platform });
      if (!check.ok || !check.secret.equals(secret)) {
        this.ready = false;
        this.current = null;
        throw new ProvenanceAuthorityError(503, 'provenance_secret_unavailable', 'provenance secret 文件校验失败');
      }
      return { ready: true, secretPath: this.secretPath };
    } catch (error) {
      this.ready = false;
      this.current = null;
      this.previous = null;
      throw error instanceof ProvenanceAuthorityError
        ? error
        : new ProvenanceAuthorityError(503, 'provenance_secret_unavailable', 'provenance secret 准备失败');
    }
  }

  async cleanupStaleTempFiles() {
    // Clean stale temp files from earlier crashes before writing a new secret.
    try {
      const prefix = `${PROVENANCE_ATTESTATION_SECRET_FILE}.tmp-`;
      for (const name of await readdir(this.dataDir)) {
        if (name.startsWith(prefix)) await rm(join(this.dataDir, name), { force: true }).catch(() => undefined);
      }
    } catch { /* directory may not exist yet */ }
  }

  rotate() {
    return this.runSerialized(() => this.rotateSerialized());
  }

  async rotateSerialized() {
    if (!this.ready || !this.current) {
      await this.prepareSerialized();
      return { rotated: false, keySlot: 'current' };
    }
    const next = randomBytes(32);
    await writeSecretFileAtomic(this.secretPath, next);
    const at = this.now();
    this.previous = {
      keySlot: this.previous?.keySlot ?? 'previous',
      secret: this.current.secret,
      expiresAt: at + PROVENANCE_ATTESTATION_PREVIOUS_GRACE_MS,
    };
    this.current = { keySlot: 'current', secret: next, createdAt: at };
    return { rotated: true, keySlot: 'current' };
  }

  isReady() {
    return this.ready === true && this.current !== null;
  }

  /** Returns candidate secrets in verification order; keySlot label is not trusted. */
  verificationSecrets(now) {
    const out = [];
    if (this.current) out.push({ keySlot: this.current.keySlot, secret: this.current.secret });
    if (this.previous && this.previous.expiresAt > now) {
      out.push({ keySlot: this.previous.keySlot, secret: this.previous.secret });
    }
    return out;
  }
}

// ---------- capability route helpers ----------

export function isB1CapabilityGateRequired(dependencies) {
  return dependencies?.b1ReleaseGate === true
    || dependencies?.releaseGate === true
    || dependencies?.B1_CAPABILITY_RELEASE_GATE === true
    || dependencies?.b1Gate === true;
}

export async function prepareProvenanceKeyringForGate(keyring, gateRequired) {
  if (!gateRequired) return { ok: true, required: false, reason: null };
  if (!keyring) return { ok: false, required: true, reason: 'provenance_secret_unavailable' };
  try {
    await keyring.prepare();
    return { ok: true, required: true, reason: null };
  } catch (error) {
    return {
      ok: false,
      required: true,
      reason: error instanceof ProvenanceAuthorityError ? error.code : 'provenance_secret_unavailable',
    };
  }
}

export function appendRequestWarnings(result, warnings) {
  if (!Array.isArray(warnings) || warnings.length === 0) return result;
  if (!Array.isArray(result.warnings)) result.warnings = [];
  for (const warning of warnings) {
    if (!result.warnings.some((existing) =>
      (typeof existing === 'string' ? existing : existing?.code) === warning)) {
      result.warnings.push(warning);
    }
  }
  return result;
}

export function replayReceiptWarnings(warnings) {
  return (Array.isArray(warnings) ? warnings : [])
    .map((code) => (code === 'evidence_truncated' || code === 'auto_supersede_disabled'
      ? code : { code, message: code }));
}

// ---------- header parse + replay cache ----------

export function parseProvenanceAttestationHeader(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) {
    return { ok: false, reason: 'syntax' };
  }
  const parts = value.split('.');
  if (parts.length !== 5) return { ok: false, reason: 'syntax' };
  const [version, keySlot, timestampRaw, nonce, hmac] = parts;
  if (version !== PROVENANCE_ATTESTATION_VERSION) return { ok: false, reason: 'syntax' };
  if (!/^[A-Za-z0-9_-]{1,32}$/u.test(keySlot ?? '')) return { ok: false, reason: 'syntax' };
  if (!/^[0-9]{1,16}$/u.test(timestampRaw ?? '')) return { ok: false, reason: 'syntax' };
  const timestamp = Number(timestampRaw);
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0) return { ok: false, reason: 'syntax' };
  if (!/^[A-Za-z0-9._:-]{1,128}$/u.test(nonce ?? '')) return { ok: false, reason: 'syntax' };
  if (!/^[0-9a-f]{64}$/u.test(hmac ?? '')) return { ok: false, reason: 'syntax' };
  return { ok: true, version, keySlot, timestamp, nonce, hmac };
}

export function reserveAttestationNonce(replayCache, parsed, binding, now) {
  const digest = canonicalSha256HexUtf8(canonicalJsonV1(binding));
  const key = `${parsed.version}\u0000${parsed.keySlot}\u0000${parsed.nonce}`;
  return replayCache.reserve(key, {
    digest,
    route: binding.route,
    actor: binding.serverDerivedActor,
    requestId: binding.requestId,
  }, now);
}

export class ProvenanceReplayCache {
  constructor({
    maxEntries = PROVENANCE_ATTESTATION_REPLAY_MAX_ENTRIES,
    ttlMs = PROVENANCE_ATTESTATION_REPLAY_TTL_MS,
    now = () => Date.now(),
  } = {}) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
    this.ttlMs = Math.max(PROVENANCE_ATTESTATION_REPLAY_TTL_MS, Math.floor(ttlMs));
    this.now = now;
    this.entries = new Map();
  }

  prune(now) {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
      else break;
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** Synchronous atomic check-and-reserve (no await between check and insert). */
  reserve(key, binding, now = this.now()) {
    this.prune(now);
    const existing = this.entries.get(key);
    if (existing) {
      if (existing.digest === binding.digest
        && existing.route === binding.route
        && existing.actor === binding.actor
        && existing.requestId === binding.requestId) {
        return { status: 'duplicate', entry: existing };
      }
      return { status: 'conflict', entry: existing };
    }
    const entry = {
      digest: binding.digest,
      route: binding.route,
      actor: binding.actor,
      requestId: binding.requestId,
      reservedAt: now,
      expiresAt: now + this.ttlMs,
    };
    this.entries.set(key, entry);
    this.prune(now);
    return { status: 'reserved', entry };
  }

  stats() {
    return { size: this.entries.size, maxEntries: this.maxEntries, ttlMs: this.ttlMs };
  }
}

export function verifyProvenanceAttestationSignature({
  keyring,
  header,
  route,
  payload,
  rawBody,
  serverDerivedActor,
  requestId,
  idempotencyKeyHeader,
  batchId,
  now,
}) {
  if (!header?.ok) {
    return { ok: false, status: 422, code: 'provenance_authority_required' };
  }
  let binding = buildAttestationCanonicalBinding({
    keySlot: header.keySlot,
    timestamp: header.timestamp,
    nonce: header.nonce,
    route,
    serverDerivedActor,
    requestId,
    idempotencyKeyHeader,
    batchId,
    rawBody,
    payload,
  });
  const variants = [binding];
  if (route === '/detail' && Array.isArray(payload?.items) && payload.items.length === 1 && isObject(payload.items[0])) {
    const item = payload.items[0];
    const digests = computeDetailItemDigests(item);
    const top = {
      ...binding,
      domain: item.domain,
      detailKind: item.detailKind,
      threadId: item.threadId ?? null,
      chunkIndex: Number.isInteger(item.chunkIndex) ? item.chunkIndex : 0,
      role: item.role ?? null,
      messageId: item.messageId ?? null,
      textContentHash: digests.textContentHash,
      recordIds: [...new Set(Array.isArray(item.recordIds)
        ? item.recordIds.filter((id) => typeof id === 'string') : [])].sort(),
    };
    variants.push(top);
    const withoutItems = { ...top };
    delete withoutItems.canonicalItems;
    variants.push(withoutItems);
  }
  const candidates = keyring?.verificationSecrets(now) ?? [];
  const expected = Buffer.from(header.hmac, 'hex');
  let matchedBinding = null;
  let canonicalBytes = null;
  for (const variant of variants) {
    let bytes;
    try {
      bytes = canonicalJsonV1(variant);
    } catch {
      continue;
    }
    for (const candidate of candidates) {
      const hmac = hmacSha256Hex(candidate.secret, bytes);
      const actual = Buffer.from(hmac, 'hex');
      if (actual.length === expected.length && timingSafeEqual(actual, expected)) {
        matchedBinding = variant;
        canonicalBytes = bytes;
        break;
      }
    }
    if (matchedBinding) break;
  }
  if (!matchedBinding || canonicalBytes === null) {
    return { ok: false, status: 401, code: 'provenance_attestation_invalid' };
  }
  binding = matchedBinding;
  if (Math.abs(now - header.timestamp) > PROVENANCE_ATTESTATION_TIMESTAMP_WINDOW_MS) {
    return { ok: false, status: 401, code: 'provenance_attestation_invalid' };
  }
  return {
    ok: true,
    binding,
    canonicalBytes,
    canonicalSha256: sha256Hex(Buffer.from(canonicalBytes, 'utf8')),
  };
}

// ---------- B1 privileged field detection ----------

const B1_PROVENANCE_KEYS = new Set([
  'evidenceVersion', 'evidence', 'evidenceStatus', 'trustScore', 'trustPolicyVersion',
  'extraction', 'spans', 'evidenceRefs', 'quoteHash', 'sourceChunkId',
  'normalizationVersion', 'unicodeVersion', 'verification', 'detailRef',
]);
const B1_ITEM_KEYS = new Set([
  'evidenceVersion', 'evidence', 'spans', 'evidenceRefs', 'quoteHash',
  'sourceChunkId', 'verification', 'detailRef', 'trustScore', 'evidenceStatus',
  'trustPolicyVersion', 'extraction', 'provenanceDigest', 'evidenceDigest',
]);

export function detectB1PrivilegedFields(route, payload) {
  const fields = [];
  const inspectObject = (obj, prefix, keys) => {
    if (!isObject(obj)) return;
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined) {
        fields.push(`${prefix}.${key}`);
      }
    }
  };
  inspectObject(payload, 'payload', ['provenanceDigest', 'evidenceDigest']);
  if (Array.isArray(payload?.items)) {
    payload.items.forEach((item, index) => {
      if (!isObject(item)) return;
      inspectObject(item, `items[${index}]`, B1_ITEM_KEYS);
      inspectObject(item.provenance, `items[${index}].provenance`, B1_PROVENANCE_KEYS);
      if (route === '/detail') {
        // Detail-legacy role/messageId remain allowed; only B1 fields are privileged.
      }
    });
  }
  return { found: fields.length > 0, fields };
}

export function stripB1PrivilegedFields(route, payload) {
  const stripped = [];
  const stripKeys = (obj, keys, prefix) => {
    if (!isObject(obj)) return;
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        delete obj[key];
        stripped.push(`${prefix}.${key}`);
      }
    }
  };
  stripKeys(payload, ['provenanceDigest', 'evidenceDigest'], 'payload');
  if (Array.isArray(payload?.items)) {
    payload.items.forEach((item, index) => {
      if (!isObject(item)) return;
      stripKeys(item, B1_ITEM_KEYS, `items[${index}]`);
      stripKeys(item.provenance, B1_PROVENANCE_KEYS, `items[${index}].provenance`);
    });
  }
  void route;
  return { payload, stripped };
}

// ---------- request-level attestation phase A-E ----------

function rawHeaderValuesOf(req, name) {
  const lower = name.toLowerCase();
  const values = [];
  const rawHeaders = Array.isArray(req?.rawHeaders) ? req.rawHeaders : [];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    if (String(rawHeaders[index]).toLowerCase() === lower) values.push(String(rawHeaders[index + 1]));
  }
  if (values.length === 0) {
    const header = req?.headers?.[lower];
    if (Array.isArray(header)) values.push(...header.map((entry) => String(entry)));
    else if (header !== undefined) values.push(String(header));
  }
  return values;
}

export function rejectUnsupportedAttestationHeaders(req, routePath = null) {
  const internal = req?.headers?.[PROVENANCE_INTERNAL_HEADER];
  const att = req?.headers?.[PROVENANCE_ATTESTATION_HEADER];
  if (internal !== undefined || att !== undefined) {
    throw new ProvenanceAuthorityError(422, 'provenance_authority_required', '该路由不接受 provenance attestation', {
      route: routePath,
    });
  }
  return null;
}

export function prepareAttestedRouteRequest({
  req,
  route,
  payload,
  actor,
  rawBody,
  keyring,
  replayCache,
  now,
}) {
  const internalValues = rawHeaderValuesOf(req, PROVENANCE_INTERNAL_HEADER);
  const attValues = rawHeaderValuesOf(req, PROVENANCE_ATTESTATION_HEADER);
  const hasAttestationHeaders = internalValues.length > 0 || attValues.length > 0;
  if (!hasAttestationHeaders) {
    const privileged = detectB1PrivilegedFields(route, payload);
    if (privileged.found) {
      throw new ProvenanceAuthorityError(422, 'provenance_authority_required', 'B1 provenance 字段需要受信 sidecar attestation', {
        fields: privileged.fields,
      });
    }
    return null;
  }
  if (internalValues.length !== 1 || attValues.length !== 1
    || internalValues[0] !== PROVENANCE_INTERNAL_HEADER_VALUE) {
    throw new ProvenanceAuthorityError(422, 'provenance_authority_required', '缺少或非法的 provenance attestation 头');
  }
  const header = parseProvenanceAttestationHeader(attValues[0]);
  if (!header.ok) {
    throw new ProvenanceAuthorityError(422, 'provenance_authority_required', 'provenance attestation 头语法非法');
  }
  // Phase B: Idempotency-Key structure precheck before any HMAC computation.
  const idemValues = rawHeaderValuesOf(req, 'idempotency-key');
  if (idemValues.length !== 1) {
    throw new ProvenanceAuthorityError(422, 'idempotency_key_mismatch', 'B1 attested 请求必须恰好一个 Idempotency-Key 头');
  }
  const idempotencyKeyHeader = idemValues[0];
  if (typeof idempotencyKeyHeader !== 'string'
    || idempotencyKeyHeader.length === 0
    || Buffer.byteLength(idempotencyKeyHeader, 'utf8') > 256
    || !/^[A-Za-z0-9._:-]+$/u.test(idempotencyKeyHeader)) {
    throw new ProvenanceAuthorityError(422, 'idempotency_key_mismatch', 'Idempotency-Key 结构非法');
  }
  const serverDerivedActor = actor.type === 'agent'
    ? `agent:${actor.agentId}`
    : actor.type === 'user' ? 'user' : 'system';
  const bodyRequestId = typeof payload.requestId === 'string'
    ? payload.requestId
    : (typeof payload.extraction?.requestId === 'string' ? payload.extraction.requestId : null);
  const rawBytes = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
  const batchId = typeof payload.batchId === 'string' ? payload.batchId : null;
  // Phase C: cryptographic verification using the actual transmitted header.
  const verified = verifyProvenanceAttestationSignature({
    keyring,
    header,
    route,
    payload,
    rawBody: rawBytes,
    serverDerivedActor,
    requestId: bodyRequestId ?? '',
    idempotencyKeyHeader,
    batchId,
    now,
  });
  if (!verified.ok) {
    throw new ProvenanceAuthorityError(verified.status, verified.code, 'provenance attestation 校验失败');
  }
  // Phase D: binding consistency after HMAC/timestamp passed.
  if (bodyRequestId === null
    || idempotencyKeyHeader !== bodyRequestId
    || (payload.requestId !== undefined && payload.requestId !== idempotencyKeyHeader)
    || (payload.extraction?.requestId !== undefined && payload.extraction.requestId !== idempotencyKeyHeader)) {
    throw new ProvenanceAuthorityError(422, 'idempotency_key_mismatch', 'Idempotency-Key 与业务 requestId 不一致');
  }
  if (payload.provenanceDigest !== undefined && payload.provenanceDigest !== verified.binding.provenanceDigest) {
    throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', '请求 provenanceDigest 与派生不一致');
  }
  if (payload.evidenceDigest !== undefined && payload.evidenceDigest !== verified.binding.evidenceDigest) {
    throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', '请求 evidenceDigest 与派生不一致');
  }
  // Phase E: synchronous atomic nonce reserve after auth, before any await/side effect.
  const reserved = reserveAttestationNonce(replayCache, header, verified.binding, now);
  if (reserved.status === 'conflict') {
    throw new ProvenanceAuthorityError(409, 'attestation_replay_conflict', 'attestation nonce 已被不同请求占用');
  }
  const scopeMaterial = ['b1-idempotency-v1', serverDerivedActor, route, idempotencyKeyHeader].join('\u0000');
  return {
    attested: true,
    route,
    actor,
    serverDerivedActor,
    requestId: bodyRequestId,
    idempotencyKeyHeader,
    batchId,
    binding: verified.binding,
    scopeHash: sha256Hex(Buffer.from(scopeMaterial, 'utf8')),
    warnings: [],
  };
}

/** Remove derived/optional time fields excluded from B1 attested idempotency hashing. */
export function stripAttestationTimeFieldsForIdempotency(value, route = '/write') {
  if (Array.isArray(value)) return value.map((entry) => stripAttestationTimeFieldsForIdempotency(entry, route));
  if (!isObject(value)) return value;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'at') continue;
    if (route === '/write' && (key === 'validFrom' || key === 'validTo' || key === 'provenanceDigest' || key === 'evidenceDigest') && entry !== undefined) continue;
    out[key] = stripAttestationTimeFieldsForIdempotency(entry, route);
  }
  return out;
}

export function buildLegacyRecordProvenance(metadata, domain, owner, node) {
  const rawStored = isObject(metadata?.provenance) ? metadata.provenance : {};
  const authorityMarker = typeof metadata?.mebularProvenanceAuthority === 'string'
    ? metadata.mebularProvenanceAuthority
    : null;
  const stored = sanitizeStoredB1ProvenanceForView(rawStored, { authorityMarker }).provenance;
  const agentIdFromDomain = domain.startsWith('agent:') ? domain.slice('agent:'.length) : null;
  const threadIdFromDomain = domain.startsWith('task:') ? domain.slice('task:'.length) : null;
  const writerType = typeof stored.writerType === 'string'
    ? stored.writerType
    : owner.ownerType === 'agent' ? 'agent' : owner.ownerType === 'user' ? 'user' : 'system';
  return {
    source: typeof stored.source === 'string' ? stored.source : 'legacy',
    writerType,
    writerId: typeof stored.writerId === 'string' ? stored.writerId : owner.ownerId,
    extractor: typeof stored.extractor === 'string' ? stored.extractor : null,
    model: typeof stored.model === 'string' ? stored.model : null,
    version: typeof stored.version === 'string' ? stored.version : null,
    deviceId: typeof stored.deviceId === 'string' ? stored.deviceId
      : typeof metadata?.deviceId === 'string' ? metadata.deviceId : node?.createdBy ?? null,
    hostId: typeof stored.hostId === 'string' ? stored.hostId
      : typeof metadata?.hostId === 'string' ? metadata.hostId : null,
    threadId: threadIdFromDomain ?? (typeof stored.threadId === 'string' ? stored.threadId : null),
    agentId: agentIdFromDomain ?? (typeof stored.agentId === 'string' ? stored.agentId : null),
    agentName: typeof stored.agentName === 'string' ? stored.agentName
      : typeof metadata?.agentName === 'string' ? metadata.agentName : null,
    messageIds: Array.isArray(stored.messageIds)
      ? stored.messageIds.filter((id) => typeof id === 'string').slice(0, 64) : [],
    rawChunkIds: Array.isArray(stored.rawChunkIds)
      ? stored.rawChunkIds.filter((id) => typeof id === 'string').slice(0, 64) : [],
    confirmation: typeof stored.confirmation === 'string' ? stored.confirmation : null,
    at: typeof stored.at === 'number' ? stored.at : node?.createdAt ?? null,
    ...(typeof stored.evidenceVersion === 'number' ? { evidenceVersion: stored.evidenceVersion } : {}),
    ...(Array.isArray(stored.evidence) ? { evidence: stored.evidence } : {}),
    ...(typeof stored.evidenceStatus === 'string' ? { evidenceStatus: stored.evidenceStatus } : {}),
    ...(typeof stored.trustScore === 'string' ? { trustScore: stored.trustScore } : {}),
    ...(typeof stored.trustPolicyVersion === 'string' ? { trustPolicyVersion: stored.trustPolicyVersion } : {}),
    ...(isObject(stored.extraction) ? { extraction: stored.extraction } : {}),
    ...(typeof stored.provenanceOrigin === 'string' ? { provenanceOrigin: stored.provenanceOrigin } : {}),
  };
}

// ---------- legacy provenance helpers (moved from memory-capability) ----------

export const LEGACY_SOURCE_VALUES = new Set(['mcp', 'runtime', 'host', 'import', 'legacy']);
export const LEGACY_EXTRACTOR_VALUES = new Set(['user', 'heuristic', 'local', 'host', 'api']);
export const LEGACY_CONFIRMATION_VALUES = new Set(['explicit', 'policy', 'none']);
export const LEGACY_THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u;
export const LEGACY_MAX_MESSAGE_IDS = 64;

export function normalizeMessageIds(value, field, index, validationError) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw validationError(index, field, `${field} 必须是字符串数组`);
  if (value.length > LEGACY_MAX_MESSAGE_IDS) throw validationError(index, field, `${field} 最多 ${LEGACY_MAX_MESSAGE_IDS} 项`);
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 256) {
      throw validationError(index, field, `${field} 每项需为 1–256 字符`);
    }
    out.push(entry);
  }
  return out;
}

export function parseProvenanceInput(value, index, validationError) {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) throw validationError(index, 'provenance', 'provenance 必须是对象');
  const out = {};
  if (value.source !== undefined) {
    if (!LEGACY_SOURCE_VALUES.has(value.source)) throw validationError(index, 'provenance.source', 'provenance.source 非法');
    out.source = value.source;
  }
  if (value.extractor !== undefined) {
    if (!LEGACY_EXTRACTOR_VALUES.has(value.extractor)) {
      throw validationError(index, 'provenance.extractor', 'provenance.extractor 非法');
    }
    out.extractor = value.extractor;
  }
  if (value.model !== undefined && value.model !== null) {
    if (typeof value.model !== 'string' || value.model.length > 128) {
      throw validationError(index, 'provenance.model', 'provenance.model 必须是字符串或 null');
    }
    out.model = value.model;
  } else {
    out.model = null;
  }
  if (value.threadId !== undefined && value.threadId !== null) {
    if (typeof value.threadId !== 'string' || !LEGACY_THREAD_ID_RE.test(value.threadId)) {
      throw validationError(index, 'provenance.threadId', 'threadId 格式非法');
    }
    out.threadId = value.threadId;
  }
  if (value.confirmation !== undefined) {
    if (!LEGACY_CONFIRMATION_VALUES.has(value.confirmation)) {
      throw validationError(index, 'provenance.confirmation', 'provenance.confirmation 非法');
    }
    out.confirmation = value.confirmation;
  }
  if (value.agentName !== undefined && value.agentName !== null) {
    if (typeof value.agentName !== 'string' || value.agentName.length > 128) {
      throw validationError(index, 'provenance.agentName', 'provenance.agentName 必须是字符串');
    }
    out.agentName = value.agentName;
  }
  out.messageIds = normalizeMessageIds(value.messageIds, 'provenance.messageIds', index, validationError);
  out.rawChunkIds = normalizeMessageIds(value.rawChunkIds, 'provenance.rawChunkIds', index, validationError);
  return out;
}

export function buildWriteProvenance({
  input,
  actor,
  identity,
  hostId,
  now,
  threadId = null,
  confirmation = 'none',
}) {
  const writerId = actor.type === 'agent'
    ? actor.agentId
    : actor.type === 'user'
      ? (actor.userId ?? identity.userId ?? 'user')
      : 'system';
  return {
    source: input.source ?? 'runtime',
    writerType: actor.type,
    writerId,
    extractor: input.extractor ?? (actor.type === 'agent' ? 'heuristic' : 'user'),
    model: input.model ?? null,
    version: APP_VERSION,
    deviceId: identity.deviceId ?? null,
    hostId,
    threadId: input.threadId ?? threadId ?? null,
    agentId: actor.type === 'agent' ? actor.agentId : null,
    agentName: actor.displayName ?? input.agentName ?? null,
    messageIds: [...(input.messageIds ?? [])],
    rawChunkIds: [...(input.rawChunkIds ?? [])],
    confirmation,
    at: now,
  };
}

// ---------- trust score (mirrors sidecar trust-score.ts) ----------

export function roundTrust4(value) {
  return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

export function formatTrustScore(value) {
  const clamped = Math.min(0.99, Math.max(0.05, roundTrust4(value)));
  return clamped.toFixed(4);
}

function trustBase(kind, sourceRole) {
  switch (String(kind ?? '').toLowerCase()) {
    case 'preference': return 0.78;
    case 'fact': return 0.74;
    case 'skill': return 0.72;
    case 'episode': return 0.62;
    case 'observation': return String(sourceRole ?? 'user') === 'user' ? 0.50 : 0.45;
    default: return 0.50;
  }
}

export function computeB1StaticTrustScore(input) {
  const kind = String(input.kind ?? '').toLowerCase();
  const status = String(input.evidenceStatus ?? 'legacy_unverified');
  const degraded = input.degraded === true || Boolean(input.fallbackReason);
  const legacy = input.legacy === true || status === 'legacy_unverified';
  let score = trustBase(kind, input.sourceRole);
  const userQuotes = Number.isFinite(input.verifiedUserQuoteCount) ? Math.max(0, Math.floor(input.verifiedUserQuoteCount)) : 0;
  const assistantQuotes = Number.isFinite(input.verifiedAssistantToolQuoteCount)
    ? Math.max(0, Math.floor(input.verifiedAssistantToolQuoteCount)) : 0;
  if (userQuotes >= 1) {
    score += 0.10;
    if (userQuotes >= 2) score += 0.03;
  } else if (assistantQuotes >= 1 && (kind === 'episode' || kind === 'observation')) {
    score += 0.02;
  }
  if (input.confirmation === 'explicit' && userQuotes >= 1 && (kind === 'fact' || kind === 'preference')) {
    score = Math.max(score, 0.88);
  }
  if (status === 'summary_only') score = Math.min(score, 0.55);
  if (status === 'legacy_unverified') score = Math.min(score, 0.60);
  if (degraded) score -= 0.05;
  if (legacy) score -= 0.05;
  return formatTrustScore(score);
}

// ---------- B1 provenance validation + finalization ----------

const EVIDENCE_ALLOWED_KEYS = new Set([
  'sourceChunkId', 'messageId', 'role', 'at', 'chunkIndex', 'contentHash',
  'quoteHash', 'spanStart', 'spanEnd', 'quoteLength', 'normalizationVersion',
  'unicodeVersion', 'detailRef', 'verification', 'quoteKind',
]);
const DETAIL_REF_KEYS = [
  'detailDomain', 'detailKind', 'threadId', 'chunkIndex', 'contentHash',
  'sourceChunkId', 'messageId', 'role',
];
const FORBIDDEN_PLAINTEXT_KEYS = new Set([
  'quote', 'text', 'content', 'rawText', 'snippet', 'body', 'plaintext', 'contentText',
]);
const STATIC_EVIDENCE_STATUSES = new Set(['verified', 'partial', 'summary_only', 'legacy_unverified']);
const ALLOWED_EVIDENCE_ROLES = new Set(['user', 'assistant']);

function formulaError(message, details = {}) {
  return new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', message, details);
}

function authorityRequired(message, details = {}) {
  return new ProvenanceAuthorityError(422, 'provenance_authority_required', message, details);
}

function isPositiveSafeInt(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validateEvidenceMetaStrict(meta, index) {
  if (!isObject(meta)) throw formulaError('evidence 条目必须是对象', { field: `evidence[${index}]` });
  for (const key of Object.keys(meta)) {
    if (FORBIDDEN_PLAINTEXT_KEYS.has(key)) {
      throw formulaError('record provenance 不得包含 quote/正文', { field: `evidence[${index}].${key}` });
    }
    if (!EVIDENCE_ALLOWED_KEYS.has(key)) {
      throw formulaError('evidence 含未知字段', { field: `evidence[${index}].${key}` });
    }
  }
  if (typeof meta.sourceChunkId !== 'string' || !B1_SOURCE_CHUNK_ID_RE.test(meta.sourceChunkId)) {
    throw formulaError('evidence.sourceChunkId 非法', { field: `evidence[${index}].sourceChunkId` });
  }
  if (typeof meta.messageId !== 'string' || meta.messageId.length === 0 || meta.messageId.length > 256) {
    throw formulaError('evidence.messageId 非法', { field: `evidence[${index}].messageId` });
  }
  if (!ALLOWED_EVIDENCE_ROLES.has(meta.role)) {
    throw formulaError('evidence.role 非法', { field: `evidence[${index}].role` });
  }
  if (!isPositiveSafeInt(meta.at)) {
    throw formulaError('evidence.at 必须是有效正整数', { field: `evidence[${index}].at` });
  }
  if (!isNonNegativeSafeInt(meta.chunkIndex)) {
    throw formulaError('evidence.chunkIndex 非法', { field: `evidence[${index}].chunkIndex` });
  }
  if (typeof meta.contentHash !== 'string' || !B1_SHA256_HEX_RE.test(meta.contentHash)) {
    throw formulaError('evidence.contentHash 非法', { field: `evidence[${index}].contentHash` });
  }
  if (meta.normalizationVersion !== B1_NORMALIZATION_VERSION) {
    throw formulaError('normalizationVersion 不一致', { field: `evidence[${index}].normalizationVersion` });
  }
  if (meta.unicodeVersion !== B1_UNICODE_VERSION) {
    throw formulaError('unicodeVersion 不一致', { field: `evidence[${index}].unicodeVersion` });
  }
  if (meta.quoteKind !== 'quote' && meta.quoteKind !== 'summary') {
    throw formulaError('evidence.quoteKind 非法', { field: `evidence[${index}].quoteKind` });
  }
  if (!['verified', 'summary_only', 'unverified'].includes(meta.verification)) {
    throw formulaError('evidence.verification 非法', { field: `evidence[${index}].verification` });
  }
  if (!isObject(meta.detailRef)) throw formulaError('evidence.detailRef 缺失', { field: `evidence[${index}].detailRef` });
  for (const key of Object.keys(meta.detailRef)) {
    if (!DETAIL_REF_KEYS.includes(key)) {
      throw formulaError('detailRef 含未知字段', { field: `evidence[${index}].detailRef.${key}` });
    }
  }
  if (!isNonNegativeSafeInt(meta.detailRef.chunkIndex)) {
    throw formulaError('detailRef.chunkIndex 非法', { field: `evidence[${index}].detailRef.chunkIndex` });
  }
  if (meta.detailRef.sourceChunkId !== meta.sourceChunkId
    || meta.detailRef.messageId !== meta.messageId
    || meta.detailRef.role !== meta.role
    || meta.detailRef.chunkIndex !== meta.chunkIndex
    || meta.detailRef.contentHash !== meta.contentHash) {
    throw formulaError('detailRef 与 evidence 元数据不一致', { field: `evidence[${index}].detailRef` });
  }
  if (typeof meta.detailRef.detailDomain !== 'string' || meta.detailRef.detailDomain.length === 0) {
    throw formulaError('detailRef.detailDomain 非法', { field: `evidence[${index}].detailRef` });
  }
  if (typeof meta.detailRef.detailKind !== 'string' || meta.detailRef.detailKind.length === 0) {
    throw formulaError('detailRef.detailKind 非法', { field: `evidence[${index}].detailRef` });
  }
  if (typeof meta.detailRef.detailDomain !== 'string' || meta.detailRef.detailDomain.length === 0) {
    throw formulaError('detailRef.detailDomain 非法', { field: `evidence[${index}].detailRef` });
  }
  if (typeof meta.detailRef.threadId !== 'string' || meta.detailRef.threadId.length === 0) {
    throw formulaError('detailRef.threadId 非法', { field: `evidence[${index}].detailRef` });
  }
  if (!isNonNegativeSafeInt(meta.spanStart) || !isNonNegativeSafeInt(meta.spanEnd) || !isNonNegativeSafeInt(meta.quoteLength)) {
    throw formulaError('evidence span 非法', { field: `evidence[${index}]` });
  }
  if (meta.spanEnd < meta.spanStart || meta.spanEnd - meta.spanStart !== meta.quoteLength) {
    throw formulaError('evidence span/quoteLength 不一致', { field: `evidence[${index}]` });
  }
  if (meta.quoteKind === 'quote') {
    if (meta.quoteLength <= 0) throw formulaError('quote evidence span 不能为空', { field: `evidence[${index}]` });
    if (typeof meta.quoteHash !== 'string' || !B1_SHA256_HEX_RE.test(meta.quoteHash)) {
      throw formulaError('quoteHash 非法', { field: `evidence[${index}].quoteHash` });
    }
  } else if (meta.quoteHash !== null && meta.quoteHash !== undefined) {
    if (typeof meta.quoteHash !== 'string' || !B1_SHA256_HEX_RE.test(meta.quoteHash)) {
      throw formulaError('summary quoteHash 非法', { field: `evidence[${index}].quoteHash` });
    }
  }
  if (!isObject(meta.detailRef)) throw formulaError('detailRef 必须是对象');
}

function countVerifiedEvidence(evidence) {
  let verifiedUserQuoteCount = 0;
  let verifiedAssistantToolQuoteCount = 0;
  for (const entry of evidence) {
    if (entry.verification !== 'verified') continue;
    if (entry.role === 'user') verifiedUserQuoteCount += 1;
    else if (entry.role === 'assistant' || entry.role === 'tool') verifiedAssistantToolQuoteCount += 1;
  }
  return { verifiedUserQuoteCount, verifiedAssistantToolQuoteCount };
}

function validateDerivedRoleRules({ kind, domain, confirmation, evidence, actor }) {
  const counts = countVerifiedEvidence(evidence);
  const hasUserVerified = evidence.some((entry) => entry.role === 'user' && entry.verification === 'verified' && entry.quoteKind === 'quote');
  const hasToolOrSystem = evidence.some((entry) => entry.role === 'tool' || entry.role === 'system');
  const hasNonUser = evidence.some((entry) => entry.role !== 'user');
  if (evidence.length === 0) throw formulaError('B1 候选必须包含 evidence');
  if (kind === 'fact' || kind === 'preference') {
    if (domain !== 'user') throw authorityRequired('fact/preference 只能由 user verified quote 派生 user 域');
    if (confirmation !== 'explicit') throw formulaError('fact/preference confirmation 必须为 explicit');
    if (hasToolOrSystem) throw authorityRequired('fact/preference 不允许 tool/system 证据');
    if (!hasUserVerified || counts.verifiedUserQuoteCount < 1) {
      throw authorityRequired('fact/preference 需要 verified user quote');
    }
  }
  if (kind === 'episode') {
    if (domain !== 'default' && !domain.startsWith('task:')) {
      throw authorityRequired('episode 只能写入 default 或 task 域');
    }
    if (confirmation !== 'none') throw formulaError('episode confirmation 必须为 none');
    if (hasToolOrSystem) throw authorityRequired('episode 不允许 tool/system 证据');
  }
  if (kind === 'observation') {
    if (!domain.startsWith('agent:')) throw authorityRequired('observation 只能写入 agent 域');
    if (actor?.type === 'agent' && domain !== `agent:${actor.agentId}`) {
      throw authorityRequired('observation 只能写入自身 agent 域');
    }
    if (confirmation !== 'none') throw formulaError('observation confirmation 必须为 none');
    if (hasToolOrSystem) throw authorityRequired('observation 不允许 tool/system 证据');
  }
  if (kind === 'skill') {
    if (hasNonUser) throw authorityRequired('skill 仅允许 user verified directive quote');
    if (!hasUserVerified || counts.verifiedUserQuoteCount < 1) {
      throw authorityRequired('skill 需要 user verified directive quote');
    }
    if (!domain.startsWith('agent:')) throw authorityRequired('skill 只能写入 agent:<agentId> 域');
    if (actor?.type === 'agent' && domain !== `agent:${actor.agentId}`) {
      throw authorityRequired('skill 必须写入自身 agent 域');
    }
    if (actor?.type === 'user' || actor?.type === 'system') {
      // user/system may not use default/user/system namespace for agent skills.
      const target = domain.slice('agent:'.length);
      if (target.length === 0 || target === 'user' || target === 'system') {
        throw authorityRequired('skill 域必须为合法 agent:<agentId>');
      }
    }
    if (confirmation !== 'policy' && confirmation !== 'none') {
      throw formulaError('skill confirmation 必须为 policy/none');
    }
  }
  if (kind === 'entity') {
    if (confirmation !== 'none') throw formulaError('entity confirmation 必须为 none');
    if (hasToolOrSystem) throw authorityRequired('entity 不允许 tool/system 证据');
    if (domain !== 'default' && !domain.startsWith('agent:')) {
      throw authorityRequired('entity 只能写入 default 或 agent 域');
    }
  }
}

export function finalizeRecordProvenance(provenanceInput, {
  route,
  actor,
  identity,
  hostId,
  now,
  threadId,
  kind = '',
  confirmation = provenanceInput?.confirmation ?? 'none',
  extraction = provenanceInput?.extraction ?? null,
}) {
  let finalProvenance = { ...provenanceInput };
  const warnings = [];
  const byteSize = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  const evidence = Array.isArray(finalProvenance.evidence) ? [...finalProvenance.evidence] : [];
  const originalStatus = finalProvenance.evidenceStatus;
  const isRequiredUser = (entry) => entry?.role === 'user'
    && entry?.verification === 'verified'
    && entry?.quoteKind === 'quote';
  const trimEvidence = (maxBytes, maxItems) => {
    if (evidence.length <= maxItems && byteSize(evidence) <= maxBytes) return false;
    let changed = false;
    // Preserve required user verified refs first; drop secondary from the tail.
    let ranked = evidence.map((entry, index) => ({ entry, index, required: isRequiredUser(entry) }));
    let required = ranked.filter((item) => item.required);
    let secondary = ranked.filter((item) => !item.required);
    const fits = (candidateList) => candidateList.length <= maxItems && byteSize(candidateList.map((item) => item.entry)) <= maxBytes;
    let ordered = [...required, ...secondary].sort((a, b) => a.index - b.index);
    const working = [...ordered];
    while (working.length > 0 && !fits(working)) {
      // Drop last non-required first.
      let dropIndex = -1;
      for (let i = working.length - 1; i >= 0; i -= 1) {
        if (!working[i].required) { dropIndex = i; break; }
      }
      if (dropIndex < 0) {
        if (working.filter((item) => item.required).length <= 1) break;
        dropIndex = working.length - 1;
      }
      working.splice(dropIndex, 1);
      changed = true;
    }
    // Final deterministic order preserving original item order among kept refs.
    const keptIndices = new Set(working.map((item) => item.index));
    evidence.splice(0, evidence.length, ...evidence.filter((_entry, index) => keptIndices.has(index)));
    return changed;
  };
  let truncated = trimEvidence(B1_MAX_EVIDENCE_BLOCK_BYTES, B1_MAX_EVIDENCE_PER_CANDIDATE);
  finalProvenance.evidence = evidence;
  if (truncated) {
    if (originalStatus === 'verified') finalProvenance.evidenceStatus = 'partial';
    if (!warnings.includes('evidence_truncated')) warnings.push('evidence_truncated');
  }
  if (byteSize(finalProvenance) > B1_MAX_PROVENANCE_BYTES) {
    let changed = false;
    while (byteSize(finalProvenance) > B1_MAX_PROVENANCE_BYTES) {
      let dropIndex = -1;
      for (let index = evidence.length - 1; index >= 0; index -= 1) {
        if (!isRequiredUser(evidence[index])) { dropIndex = index; break; }
      }
      if (dropIndex < 0) {
        if (evidence.filter((entry) => isRequiredUser(entry)).length <= 1) break;
        dropIndex = evidence.length - 1;
      }
      evidence.splice(dropIndex, 1);
      finalProvenance = { ...finalProvenance, evidence: [...evidence] };
      changed = true;
    }
    if (changed) {
      truncated = true;
      if (originalStatus === 'verified') finalProvenance.evidenceStatus = 'partial';
      if (!warnings.includes('evidence_truncated')) warnings.push('evidence_truncated');
    }
  }
  if (truncated && kind) {
    const remaining = Array.isArray(finalProvenance.evidence) ? finalProvenance.evidence : [];
    const countsNow = countVerifiedEvidence(remaining);
    const sourceRoleNow = kind === 'observation'
      ? (remaining.some((entry) => entry.role === 'assistant' || entry.role === 'tool')
        ? 'assistant' : (remaining.some((entry) => entry.role === 'user') ? 'user' : 'assistant'))
      : (remaining.some((entry) => entry.role === 'user') ? 'user' : 'assistant');
    finalProvenance = {
      ...finalProvenance,
      trustScore: computeB1StaticTrustScore({
        kind,
        sourceRole: sourceRoleNow,
        verifiedUserQuoteCount: countsNow.verifiedUserQuoteCount,
        verifiedAssistantToolQuoteCount: countsNow.verifiedAssistantToolQuoteCount,
        confirmation,
        evidenceStatus: finalProvenance.evidenceStatus,
        degraded: extraction?.degraded === true || Boolean(extraction?.fallbackReason),
        fallbackReason: extraction?.fallbackReason ?? null,
        legacy: finalProvenance.evidenceStatus === 'legacy_unverified',
      }),
    };
  }
  if (byteSize(finalProvenance.evidence ?? []) > B1_MAX_EVIDENCE_BLOCK_BYTES) {
    throw new ProvenanceAuthorityError(413, 'provenance_too_large', 'evidence 块超过 4096 字节', {
      route,
      maxBytes: B1_MAX_EVIDENCE_BLOCK_BYTES,
      bytes: byteSize(finalProvenance.evidence ?? []),
      field: 'evidence',
    });
  }
  // Explicitly remove quote/plaintext if somehow present before sizing; validation already rejected.
  if (byteSize(finalProvenance) > B1_MAX_PROVENANCE_BYTES) {
    throw new ProvenanceAuthorityError(413, 'provenance_too_large', '最终 provenance 超过 8192 字节', {
      route,
      maxBytes: B1_MAX_PROVENANCE_BYTES,
      bytes: byteSize(finalProvenance),
    });
  }
  void actor; void identity; void hostId; void now; void threadId;
  return { provenance: finalProvenance, warnings, truncated };
}

export function validateAttestedWriteProvenance({
  item,
  index,
  actor,
  identity,
  hostId,
  now,
  threadId,
}) {
  const provenanceRaw = item?.provenance;
  if (!isObject(provenanceRaw)) {
    throw authorityRequired('attested /write 缺少 provenance', { index });
  }
  for (const key of Object.keys(provenanceRaw)) {
    if (FORBIDDEN_PLAINTEXT_KEYS.has(key)) {
      throw formulaError('record provenance 不得包含 quote/正文', { index, field: key });
    }
  }
  if (provenanceRaw.evidenceVersion !== 1) throw formulaError('evidenceVersion 必须为 1', { index });
  if (provenanceRaw.trustPolicyVersion !== B1_TRUST_POLICY_VERSION) {
    throw formulaError('trustPolicyVersion 非法', { index });
  }
  const evidence = provenanceRaw.evidence;
  if (!Array.isArray(evidence)) throw formulaError('evidence 必须是数组', { index });
  if (evidence.length > B1_MAX_EVIDENCE_PER_CANDIDATE) throw formulaError('每候选最多 4 条 evidence', { index });
  evidence.forEach((entry, entryIndex) => validateEvidenceMetaStrict(entry, entryIndex));
  const seenEvidence = new Set();
  for (const entry of evidence) {
    const key = [entry.sourceChunkId, entry.messageId, entry.role, entry.quoteKind, entry.spanStart, entry.spanEnd, entry.quoteHash].join('\u0000');
    if (seenEvidence.has(key)) {
      throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', '存在重复 evidence 条目', { index });
    }
    seenEvidence.add(key);
    if (entry.detailRef.detailDomain !== item.domain) {
      throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', 'detailRef.detailDomain 与 item.domain 不一致', { index });
    }
  }
  const evidenceStatus = provenanceRaw.evidenceStatus;
  if (!STATIC_EVIDENCE_STATUSES.has(evidenceStatus)) {
    throw formulaError('写入 evidenceStatus 只能是静态枚举', { index, evidenceStatus });
  }
  if (evidenceStatus === 'verified' && (evidence.length === 0
    || evidence.some((entry) => entry.verification !== 'verified' || entry.quoteKind !== 'quote'))) {
    throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', 'evidenceStatus=verified 需要全部 quote 证据 verified', { index });
  }
  if (evidenceStatus === 'summary_only' && evidence.some((entry) => entry.quoteKind === 'quote' && entry.verification === 'verified')) {
    throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', 'summary_only 不应含 verified quote', { index });
  }
  const extraction = provenanceRaw.extraction;
  if (!isObject(extraction)) throw formulaError('extraction 缺失', { index });
  if (extraction.schemaVersion !== 'b1') throw formulaError('attested /write extraction.schemaVersion 必须为 b1', { index });
  if (!['host', 'local', 'api', 'heuristic'].includes(extraction.extractor)) {
    throw formulaError('extraction.extractor 非法', { index });
  }
  if (typeof extraction.degraded !== 'boolean') throw formulaError('extraction.degraded 非法', { index });
  if (extraction.fallbackReason !== null && typeof extraction.fallbackReason !== 'string') {
    throw formulaError('extraction.fallbackReason 非法', { index });
  }
  const confirmation = provenanceRaw.confirmation;
  if (!['explicit', 'policy', 'none'].includes(confirmation)) {
    throw formulaError('provenance.confirmation 非法', { index });
  }
  if (Object.prototype.hasOwnProperty.call(item, 'confirmation')
    && item.confirmation !== undefined
    && item.confirmation !== confirmation) {
    throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', 'top-level confirmation 与 provenance.confirmation 不一致', {
      index,
      topLevel: item.confirmation ?? null,
      provenance: confirmation,
    });
  }
  const counts = countVerifiedEvidence(evidence);
  const sourceRole = item.kind === 'observation'
    ? (evidence.some((entry) => entry.role === 'assistant' || entry.role === 'tool')
      ? 'assistant' : (evidence.some((entry) => entry.role === 'user') ? 'user' : 'assistant'))
    : (evidence.some((entry) => entry.role === 'user') ? 'user' : 'assistant');
  const expectedTrust = computeB1StaticTrustScore({
    kind: item.kind,
    sourceRole,
    verifiedUserQuoteCount: counts.verifiedUserQuoteCount,
    verifiedAssistantToolQuoteCount: counts.verifiedAssistantToolQuoteCount,
    confirmation,
    evidenceStatus,
    degraded: extraction.degraded || Boolean(extraction.fallbackReason),
    fallbackReason: extraction.fallbackReason,
    legacy: evidenceStatus === 'legacy_unverified',
  });
  if (typeof provenanceRaw.trustScore !== 'string' || !/^[0-9]+\.[0-9]{4}$/u.test(provenanceRaw.trustScore)) {
    throw formulaError('trustScore 必须为固定 4 位小数字符串', { index });
  }
  if (provenanceRaw.trustScore !== expectedTrust) {
    throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', 'trustScore 与 b1-trust-v1 公式不一致', {
      index,
      expected: expectedTrust,
      actual: provenanceRaw.trustScore,
    });
  }
  validateDerivedRoleRules({ kind: item.kind, domain: item.domain, confirmation, evidence, actor });
  // ValidFrom deterministic formula check against user verified evidence at.
  const userAts = evidence
    .filter((entry) => entry.role === 'user' && entry.quoteKind === 'quote')
    .map((entry) => entry.at)
    .filter((at) => isPositiveSafeInt(at));
  if (userAts.length > 0) {
    const expectedValidFrom = Math.min(...userAts);
    if (typeof item.validFrom !== 'number' || item.validFrom !== expectedValidFrom) {
      throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', 'validFrom 与 verified user evidence.at 不一致', {
        index,
        expected: expectedValidFrom,
        actual: item.validFrom ?? null,
      });
    }
  } else if (typeof item.validFrom !== 'number' || !Number.isSafeInteger(item.validFrom) || item.validFrom <= 0) {
    throw formulaError('validFrom 非法', { index });
  }
  if (item.validTo !== undefined && item.validTo !== null && item.validTo !== B1_OPEN_VALID_TO) {
    throw formulaError('B1 validTo 必须为 OPEN_VALID_TO', { index });
  }
  // Validate legacy writer fields allowlist.
  const baseInput = parseProvenanceInput(provenanceRaw, index, (idx, field, message) => {
    return new ProvenanceAuthorityError(422, 'validation_failed', message, { index: idx, field });
  });
  const finalInput = buildWriteProvenance({
    input: baseInput,
    actor,
    identity,
    hostId,
    now,
    threadId: baseInput.threadId ?? threadId ?? null,
    confirmation,
  });
  const merged = {
    ...finalInput,
    evidenceVersion: 1,
    evidence: evidence.map((entry) => ({ ...entry, detailRef: { ...entry.detailRef } })),
    evidenceStatus,
    trustScore: provenanceRaw.trustScore,
    trustPolicyVersion: B1_TRUST_POLICY_VERSION,
    extraction: {
      batchId: typeof extraction.batchId === 'string' ? extraction.batchId : null,
      promptVersion: typeof extraction.promptVersion === 'string' ? extraction.promptVersion : null,
      schemaVersion: 'b1',
      extractor: extraction.extractor,
      degraded: extraction.degraded,
      fallbackReason: typeof extraction.fallbackReason === 'string' ? extraction.fallbackReason : null,
    },
  };
  if (typeof item.provenanceDigest === 'string' || typeof item.evidenceDigest === 'string') {
    const derived = computeWriteItemDigests(item);
    if (typeof item.provenanceDigest === 'string' && item.provenanceDigest !== derived.provenanceDigest) {
      throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', 'item.provenanceDigest 与派生不一致', { index });
    }
    if (typeof item.evidenceDigest === 'string' && item.evidenceDigest !== derived.evidenceDigest) {
      throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', 'item.evidenceDigest 与派生不一致', { index });
    }
  }
  const finalized = finalizeRecordProvenance(merged, {
    route: '/write',
    actor,
    identity,
    hostId,
    now,
    threadId,
    kind: item.kind,
    confirmation,
    extraction: merged.extraction,
  });
  if (finalized.truncated && (typeof item.provenanceDigest === 'string' || typeof item.evidenceDigest === 'string')) {
    // Sidecar must pre-truncate/recompute digests before signing; an attested
    // item carrying digests that still needed capability truncation would make
    // the stored provenance diverge from the signed item.
    throw new ProvenanceAuthorityError(413, 'provenance_too_large', 'attested provenance 超过 8192 字节且未在 sidecar 完成截断', {
      index,
      maxBytes: B1_MAX_PROVENANCE_BYTES,
    });
  }
  if (finalized.truncated) {
    const remaining = Array.isArray(finalized.provenance.evidence) ? finalized.provenance.evidence : [];
    const remainingUserAts = remaining
      .filter((entry) => isObject(entry) && entry.role === 'user' && entry.quoteKind === 'quote')
      .map((entry) => entry.at)
      .filter((at) => isPositiveSafeInt(at));
    if (remainingUserAts.length > 0) {
      const expectedValidFrom = Math.min(...remainingUserAts);
      if (item.validFrom !== expectedValidFrom) {
        throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', 'validFrom 与截断后剩余 user evidence.at 不一致', {
          index,
          expected: expectedValidFrom,
          actual: item.validFrom ?? null,
        });
      }
    } else if (userAts.length > 0) {
      throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', '截断后缺失 user quote evidence，无法保持一致 validFrom', {
        index,
        actual: item.validFrom ?? null,
      });
    }
  }
  return {
    provenance: finalized.provenance,
    confirmation,
    warnings: finalized.warnings,
    truncated: finalized.truncated,
  };
}

const SPAN_ALLOWED_KEYS = new Set([
  'recordId', 'sourceChunkId', 'messageId', 'role', 'spanStart', 'spanEnd',
  'quoteLength', 'quoteHash', 'normalizationVersion', 'unicodeVersion',
]);
const REF_ALLOWED_KEYS = new Set([
  'recordId', 'sourceChunkId', 'messageId', 'role', 'quoteHash', 'quoteLength',
]);

function validateDetailSpan(span, index, recordIds) {
  if (!isObject(span)) throw formulaError('span 必须是对象', { field: `spans[${index}]` });
  for (const key of Object.keys(span)) {
    if (FORBIDDEN_PLAINTEXT_KEYS.has(key)) throw formulaError('detail provenance 不得包含 quote/正文', { field: `spans[${index}].${key}` });
    if (!SPAN_ALLOWED_KEYS.has(key)) throw formulaError('span 含未知字段', { field: `spans[${index}].${key}` });
  }
  if (typeof span.recordId !== 'string' || span.recordId.length === 0) throw formulaError('span.recordId 非法', { field: `spans[${index}]` });
  if (Array.isArray(recordIds) && recordIds.length > 0 && !recordIds.includes(span.recordId)) {
    throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', 'span.recordId 不在 detail.recordIds 中', {
      field: `spans[${index}].recordId`,
    });
  }
  if (typeof span.sourceChunkId !== 'string' || !B1_SOURCE_CHUNK_ID_RE.test(span.sourceChunkId)) {
    throw formulaError('span.sourceChunkId 非法', { field: `spans[${index}]` });
  }
  if (typeof span.messageId !== 'string' || span.messageId.length === 0) throw formulaError('span.messageId 非法', { field: `spans[${index}]` });
  if (!ALLOWED_EVIDENCE_ROLES.has(span.role)) throw formulaError('span.role 非法', { field: `spans[${index}]` });
  if (!isNonNegativeSafeInt(span.spanStart) || !isNonNegativeSafeInt(span.spanEnd) || !isNonNegativeSafeInt(span.quoteLength)) {
    throw formulaError('span offset 非法', { field: `spans[${index}]` });
  }
  if (span.spanEnd <= span.spanStart || span.spanEnd - span.spanStart !== span.quoteLength) {
    throw formulaError('span/quoteLength 不一致', { field: `spans[${index}]` });
  }
  if (typeof span.quoteHash !== 'string' || !B1_SHA256_HEX_RE.test(span.quoteHash)) {
    throw formulaError('span.quoteHash 非法', { field: `spans[${index}]` });
  }
  if (span.normalizationVersion !== B1_NORMALIZATION_VERSION) throw formulaError('span.normalizationVersion 非法', { field: `spans[${index}]` });
  if (span.unicodeVersion !== B1_UNICODE_VERSION) throw formulaError('span.unicodeVersion 非法', { field: `spans[${index}]` });
}

function validateEvidenceRef(ref, index, recordIds) {
  if (!isObject(ref)) throw formulaError('evidenceRef 必须是对象', { field: `evidenceRefs[${index}]` });
  for (const key of Object.keys(ref)) {
    if (FORBIDDEN_PLAINTEXT_KEYS.has(key)) throw formulaError('detail provenance 不得包含 quote/正文', { field: `evidenceRefs[${index}].${key}` });
    if (!REF_ALLOWED_KEYS.has(key)) throw formulaError('evidenceRef 含未知字段', { field: `evidenceRefs[${index}].${key}` });
  }
  if (typeof ref.recordId !== 'string' || ref.recordId.length === 0) throw formulaError('evidenceRef.recordId 非法', { field: `evidenceRefs[${index}]` });
  if (Array.isArray(recordIds) && recordIds.length > 0 && !recordIds.includes(ref.recordId)) {
    throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', 'evidenceRef.recordId 不在 detail.recordIds 中', {
      field: `evidenceRefs[${index}].recordId`,
    });
  }
  if (typeof ref.sourceChunkId !== 'string' || !B1_SOURCE_CHUNK_ID_RE.test(ref.sourceChunkId)) {
    throw formulaError('evidenceRef.sourceChunkId 非法', { field: `evidenceRefs[${index}]` });
  }
  if (ref.messageId !== undefined && typeof ref.messageId !== 'string') throw formulaError('evidenceRef.messageId 非法', { field: `evidenceRefs[${index}]` });
  if (ref.role !== undefined && !ALLOWED_EVIDENCE_ROLES.has(ref.role)) throw formulaError('evidenceRef.role 非法', { field: `evidenceRefs[${index}]` });
  if (ref.quoteHash !== undefined && (typeof ref.quoteHash !== 'string' || !B1_SHA256_HEX_RE.test(ref.quoteHash))) {
    throw formulaError('evidenceRef.quoteHash 非法', { field: `evidenceRefs[${index}]` });
  }
  if (ref.quoteLength !== undefined && !isNonNegativeSafeInt(ref.quoteLength)) {
    throw formulaError('evidenceRef.quoteLength 非法', { field: `evidenceRefs[${index}]` });
  }
}

function truncateList(items, { maxItems, maxBlockBytes }) {
  const working = items.slice(0, maxItems);
  const blockBytes = (list) => Buffer.byteLength(JSON.stringify(list), 'utf8');
  let truncated = items.length > maxItems;
  while (working.length > 0 && blockBytes(working) > maxBlockBytes) {
    working.pop();
    truncated = true;
  }
  return { items: working, truncated };
}

export function validateAndFinalizeAttestedDetailProvenance({
  item,
  index,
  actor,
  identity,
  hostId,
  now,
  threadId,
  domain,
  recordIds,
  textContentHash,
}) {
  const provenanceRaw = item?.provenance;
  if (!isObject(provenanceRaw)) throw authorityRequired('attested /detail 缺少 provenance', { index });
  for (const key of Object.keys(provenanceRaw)) {
    if (FORBIDDEN_PLAINTEXT_KEYS.has(key)) throw formulaError('detail provenance 不得包含 quote/正文', { index, field: key });
  }
  if (provenanceRaw.evidenceVersion !== 1) throw formulaError('detail evidenceVersion 必须为 1', { index });
  if (typeof provenanceRaw.sourceChunkId !== 'string' || !B1_SOURCE_CHUNK_ID_RE.test(provenanceRaw.sourceChunkId)) {
    throw formulaError('detail sourceChunkId 非法', { index });
  }
  if (typeof provenanceRaw.messageId !== 'string' || provenanceRaw.messageId.length === 0) {
    throw formulaError('detail messageId 非法', { index });
  }
  if (!ALLOWED_EVIDENCE_ROLES.has(provenanceRaw.role)) throw formulaError('detail role 非法', { index });
  if (provenanceRaw.quoteHash !== null && provenanceRaw.quoteHash !== undefined
    && (typeof provenanceRaw.quoteHash !== 'string' || !B1_SHA256_HEX_RE.test(provenanceRaw.quoteHash))) {
    throw formulaError('detail quoteHash 非法', { index });
  }
  if (provenanceRaw.normalizationVersion !== B1_NORMALIZATION_VERSION) {
    throw formulaError('detail normalizationVersion 非法', { index });
  }
  if (provenanceRaw.unicodeVersion !== B1_UNICODE_VERSION) {
    throw formulaError('detail unicodeVersion 非法', { index });
  }
  if (provenanceRaw.contentHash !== undefined && provenanceRaw.contentHash !== textContentHash) {
    throw new ProvenanceAuthorityError(422, 'provenance_formula_mismatch', 'detail textContentHash 不一致', { index });
  }
  if (provenanceRaw.spans !== undefined && !Array.isArray(provenanceRaw.spans)) {
    throw formulaError('detail spans 必须是数组', { index });
  }
  if (provenanceRaw.evidenceRefs !== undefined && !Array.isArray(provenanceRaw.evidenceRefs)) {
    throw formulaError('detail evidenceRefs 必须是数组', { index });
  }
  const spans = Array.isArray(provenanceRaw.spans) ? provenanceRaw.spans : [];
  const refs = Array.isArray(provenanceRaw.evidenceRefs) ? provenanceRaw.evidenceRefs : [];
  spans.forEach((span, spanIndex) => validateDetailSpan(span, spanIndex, recordIds));
  refs.forEach((ref, refIndex) => validateEvidenceRef(ref, refIndex, recordIds));
  const sortedSpans = sortDetailSpans(spans);
  const sortedRefs = sortDetailSpans(refs);
  const spanTrim = truncateList(sortedSpans, { maxItems: B1_MAX_SPANS, maxBlockBytes: B1_MAX_EVIDENCE_BLOCK_BYTES });
  const refTrim = truncateList(sortedRefs, { maxItems: B1_MAX_EVIDENCE_REFS, maxBlockBytes: B1_MAX_EVIDENCE_BLOCK_BYTES });
  const warnings = [];
  if (spanTrim.truncated || refTrim.truncated) warnings.push('evidence_truncated');
  const baseInput = parseProvenanceInput(provenanceRaw, index, (idx, field, message) => (
    new ProvenanceAuthorityError(422, 'validation_failed', message, { index: idx, field })
  ));
  const confirmation = baseInput.confirmation ?? 'none';
  const finalInput = buildWriteProvenance({
    input: baseInput,
    actor,
    identity,
    hostId,
    now,
    threadId: baseInput.threadId ?? threadId ?? null,
    confirmation,
  });
  let merged = {
    ...finalInput,
    evidenceVersion: 1,
    sourceChunkId: provenanceRaw.sourceChunkId,
    messageId: provenanceRaw.messageId,
    role: provenanceRaw.role,
    quoteHash: provenanceRaw.quoteHash ?? null,
    normalizationVersion: B1_NORMALIZATION_VERSION,
    unicodeVersion: B1_UNICODE_VERSION,
    spans: spanTrim.items,
    evidenceRefs: refTrim.items,
  };
  const byteSize = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
  while (byteSize(merged) > B1_MAX_PROVENANCE_BYTES && (merged.spans.length > 0 || merged.evidenceRefs.length > 0)) {
    if (merged.evidenceRefs.length >= merged.spans.length && merged.evidenceRefs.length > 0) merged.evidenceRefs = merged.evidenceRefs.slice(0, -1);
    else if (merged.spans.length > 0) merged.spans = merged.spans.slice(0, -1);
    if (!warnings.includes('evidence_truncated')) warnings.push('evidence_truncated');
  }
  if (byteSize(merged) > B1_MAX_PROVENANCE_BYTES) {
    throw new ProvenanceAuthorityError(413, 'provenance_too_large', 'detail 最终 provenance 超过 8192 字节', {
      index,
      maxBytes: B1_MAX_PROVENANCE_BYTES,
      bytes: byteSize(merged),
    });
  }
  void domain;
  return { provenance: merged, warnings, truncated: warnings.includes('evidence_truncated') };
}

// ---------- remote/untrusted stored provenance stripping ----------

const LOCAL_ATTESTED_MARKER_SECRET = Symbol.for('mebular.provenanceAuthority.marker');
void LOCAL_ATTESTED_MARKER_SECRET;

export function sanitizeStoredB1ProvenanceForView(storedProvenance, options = {}) {
  if (!isObject(storedProvenance)) return { provenance: storedProvenance, warnings: [] };
  const hasB1 = storedProvenance.evidenceVersion !== undefined
    || storedProvenance.evidenceStatus === 'verified'
    || storedProvenance.evidenceStatus === 'partial'
    || storedProvenance.evidenceStatus === 'summary_only'
    || storedProvenance.evidenceStatus === 'unverified_external'
    || storedProvenance.trustPolicyVersion === B1_TRUST_POLICY_VERSION
    || typeof storedProvenance.trustScore === 'string'
    || Array.isArray(storedProvenance.evidence)
    || Array.isArray(storedProvenance.spans)
    || Array.isArray(storedProvenance.evidenceRefs)
    || storedProvenance.sourceChunkId !== undefined
    || storedProvenance.quoteHash !== undefined
    || storedProvenance.normalizationVersion !== undefined
    || storedProvenance.unicodeVersion !== undefined
    || storedProvenance.provenanceOrigin !== undefined
    || storedProvenance.provenanceAuthority !== undefined;
  if (!hasB1) return { provenance: storedProvenance, warnings: [] };
  const authorityMarker = options?.authorityMarker ?? null;
  if (authorityMarker === 'local-attested') {
    const { provenanceAuthority: _pa, ...rest } = storedProvenance;
    return { provenance: rest, warnings: [] };
  }
  if (authorityMarker === 'remote-verified') {
    const { provenanceAuthority: _pa, ...rest } = storedProvenance;
    return { provenance: { ...rest, provenanceOrigin: 'remote' }, warnings: ['remote_provenance_not_locally_elevated'] };
  }
  // Unmarked/forged self-reported markers (provenanceOrigin='remote',
  // provenanceAuthority='b1-attested-local', etc.) are never trusted:
  // strip privileged B1 fields and confirmation so local/recall trust cannot rise.
  const {
    evidenceVersion: _ev,
    evidence: _evidence,
    evidenceStatus: _es,
    trustScore: _ts,
    trustPolicyVersion: _tp,
    extraction: _ex,
    spans: _sp,
    evidenceRefs: _er,
    sourceChunkId: _sc,
    quoteHash: _qh,
    normalizationVersion: _nv,
    unicodeVersion: _uv,
    verification: _ver,
    detailRef: _dr,
    provenanceAuthority: _pa,
    provenanceOrigin: _po,
    confirmation: _confirmation,
    ...rest
  } = storedProvenance;
  return {
    provenance: {
      ...rest,
      confirmation: 'none',
      evidenceStatus: 'unverified_external',
      provenanceOrigin: 'untrusted',
    },
    warnings: ['remote_provenance_untrusted_stripped'],
  };
}

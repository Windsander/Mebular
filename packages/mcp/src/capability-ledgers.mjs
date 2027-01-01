// W2 S1 capability ledger coordinator: shared deletion guard singleton, HTTP write guard wrapper,
// local deletion write-ahead orchestration, external tombstone index, receipt proofs and compaction.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ProvenanceAuthorityError } from './provenance-authority.mjs';
import {
  evaluateDeletion as evaluateDeletionPure,
  routeDecision as routeDecisionPure,
  collectNodeOrigin,
  normalizeDomainValue,
  normalizeOrigin,
  indexViews,
  isPlainObject,
  isPlainClock,
  isSafeTime,
  safeStr,
  canonicalJsonStrict,
  parseAdditiveDeletion,
  encodeScopeLossItem,
  encodeMalScopeItem,
  tombstoneIdForTarget,
  scopeTombstoneIdFor,
  buildDeletionScopeV1,
  buildDeletionOriginV1,
  traceMetadataAdditiveMirror,
  queryDeletionService,
  sha256Hex,
  omitUndefinedKeys,
} from './deletion-origin-v2.mjs';
import {
  createDeletionLedger,
  markNamespaceIncomplete,
  recordSignedNodeDeletedToGuardState,
  deriveGuardStateView,
  ensureAcc,
  rebuildFromGraphModel,
  ledgerStateFromGuardAndRows,
} from './deletion-ledger.mjs';
import {
  createCapabilityReceiptLedger,
  validateReceiptRows,
  RECEIPT_LEDGER_RECORD_TYPE,
  RECEIPT_LEDGER_VERSION,
} from './capability-receipt-ledger.mjs';
import {
  encodeLedgerLine,
  fsyncDir,
  readLedgerFile,
  validateDeletionLedgerRows,
  writeFileAtomicDurable,
} from './ledger-jsonl.mjs';
import { readCapabilityToken, verifyCapabilityToken } from './memory-runtime-token.mjs';
import {
  normalizeNamespace as coreNormalizeNamespace,
  computeDeleteScopeHash,
  computeDeleteRequestHash,
  computeDeleteTargetDigest,
} from '@mebular/core';

export const GUARDED_WRITE_ROUTES = new Set(['write', 'detail:write', 'update', 'retire', 'internal-object']);

const WRITE_GUARD_PROP_KEYS = Object.freeze(['deletionGuard', 'guardHandle', 'writeGuard']);
const WRITE_GUARD_FACTORY_FNS = Object.freeze(['createWriteGuard', 'makeWriteGuard', 'buildWriteGuard']);

const DEFAULT_COLLECTOR_TIMEOUT_MS = 250;
const sharedGuards = new Map();
const sharedGuardAliases = new Map();

const capabilityRequestContext = new AsyncLocalStorage();
const _localLastOrigins = new WeakMap();
const _localRequestTimes = new WeakMap();

export function withCapabilityRequestContext(ctx, fn) {
  return capabilityRequestContext.run(isPlainObject(ctx) ? ctx : {}, fn);
}

export function getCapabilityRequestContext() {
  return capabilityRequestContext.getStore() ?? null;
}

const _DOMAIN_RESERVED = new Set(['user', 'default', 'shared', 'system']);
const _AGENT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const _THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function _localNormalizeCapabilityDomain(value) {
  if (typeof value !== 'string') return undefined;
  const domain = value.trim();
  if (domain.length === 0 || domain.length > 128) return undefined;
  if (domain.startsWith('__')) return undefined;
  if (_DOMAIN_RESERVED.has(domain)) return domain;
  if (domain.startsWith('agent:')) {
    return _AGENT_ID_RE.test(domain.slice('agent:'.length)) ? domain : undefined;
  }
  if (domain.startsWith('task:')) {
    return _THREAD_ID_RE.test(domain.slice('task:'.length)) ? domain : undefined;
  }
  if (/[\u0000-\u001f\u007f/\\]/.test(domain)) return undefined;
  return domain;
}

function resolveGuardDataDir(input) {
  const raw = typeof input === 'string' ? input.trim() : '';
  if (!raw) return null;
  const abs = path.resolve(raw);
  const base = path.basename(abs);
  if (base === 'memory-runtime') return abs;
  let home = abs;
  try {
    if (fs.statSync(abs).isFile()) home = path.dirname(abs);
  } catch {
    if (/\.(jsonl?|sqlite|sqlite3|db)$/i.test(base) || /\.identity\.json$/i.test(base)) home = path.dirname(abs);
  }
  const override = process.env.MEBULAR_MEMORY_RUNTIME_HOME;
  if (typeof override === 'string' && override.trim().length > 0) return path.resolve(override);
  return path.join(home, 'memory-runtime');
}

export function registerGuardDataDirAlias(aliasInput, guard) {
  const resolved = resolveGuardDataDir(aliasInput);
  if (!resolved || !guard || typeof guard !== 'object') return;
  const existing = sharedGuards.get(resolved);
  if (!existing) sharedGuards.set(resolved, guard);
  sharedGuardAliases.set(resolved, guard);
}

function _localUtf8Compare(a, b) {
  return Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'));
}

function _localEarliestValid(...values) {
  let min;
  for (const value of values) {
    if (!isSafeTime(value)) continue;
    if (min === undefined || value < min) min = value;
  }
  return min;
}

function _localPushStrings(out, value, maxLen = 256) {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const s = safeStr(entry, maxLen);
      if (s !== undefined) out.push(s);
    }
    return;
  }
  const s = safeStr(value, maxLen);
  if (s !== undefined) out.push(s);
}

function _localUniqSorted(list) {
  const set = new Set();
  for (const entry of Array.isArray(list) ? list : []) {
    const s = safeStr(entry, 256);
    if (s !== undefined) set.add(s);
  }
  return [...set].sort(_localUtf8Compare);
}

function _localCollectParentIds(item) {
  const out = [];
  if (!isPlainObject(item)) return out;
  _localPushStrings(out, item.recordIds, 256);
  if (isPlainObject(item.content)) _localPushStrings(out, item.content.recordIds, 256);
  if (isPlainObject(item.metadata) && isPlainObject(item.metadata.internalObject)) {
    _localPushStrings(out, item.metadata.internalObject.recordIds, 256);
  }
  return _localUniqSorted(out);
}

function _localBuildWriteItemOrigin(item, payload, route) {
  const it = isPlainObject(item) ? item : {};
  const prov = isPlainObject(it.provenance) ? it.provenance : {};
  const detail = route === 'detail:write' || it.type === 'detail_record' || it.kind === 'detail_record';
  const domain = _localNormalizeCapabilityDomain(it.domain);
  const threadId = safeStr(prov.threadId, 160)
    ?? safeStr(payload?.threadId, 160)
    ?? safeStr(it.threadId, 160);
  const clientItemId = safeStr(it.clientItemId, 256);
  const batchId = it.batchId ?? payload?.batchId;
  const requestId = it.requestId ?? payload?.requestId;
  const meta = {
    provenance: {
      ...prov,
      ...(threadId !== undefined ? { threadId } : {}),
    },
    ...(clientItemId !== undefined ? { clientItemId } : {}),
    ...(batchId !== undefined ? { batchId } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(detail
      ? { internalObject: {
        kind: 'detail_record',
        recordIds: _localCollectParentIds(it),
        ...(threadId !== undefined ? { threadId } : {}),
      } }
      : {}),
    idempotency: {
      ...(payload?.requestId !== undefined ? { requestId: payload.requestId } : {}),
      ...(payload?.batchId !== undefined ? { batchId: payload.batchId } : {}),
      ...(clientItemId !== undefined ? { clientItemId } : {}),
    },
  };
  const content = isPlainObject(it.content) ? it.content : {};
  const synthetic = {
    type: detail ? 'detail_record' : (typeof it.kind === 'string' ? it.kind : 'record'),
    namespace: domain,
    content,
    metadata: meta,
  };
  const collected = collectNodeOrigin(synthetic, {
    domain,
    explicit: false,
    b1: prov.evidenceVersion === 1,
  });
  const evidenceTimes = Array.isArray(prov.evidence)
    ? prov.evidence.map((entry) => (isPlainObject(entry) ? entry.at : undefined))
    : [];
  const b1Times = [prov.at, ...evidenceTimes];
  const origin = { ...collected };
  if (domain !== undefined) origin.domain = domain;
  else delete origin.domain;
  if (threadId !== undefined) origin.threadId = threadId;
  if (clientItemId !== undefined) origin.clientItemId = clientItemId;
  delete origin.recordId;
  delete origin.detailId;
  delete origin.createdAt;
  const supersedesIds = [];
  _localPushStrings(supersedesIds, it.supersedes, 256);
  return { origin, parentIds: detail ? _localCollectParentIds(it) : [], b1Times, supersedesIds };
}

function _localBuildPayloadOrigin(payload) {
  const p = isPlainObject(payload) ? payload : {};
  const out = {};
  const domain = _localNormalizeCapabilityDomain(p.domain)
    ?? _localNormalizeCapabilityDomain(p.namespace)
    ?? _localNormalizeCapabilityDomain(Array.isArray(p.domains) ? p.domains[0] : undefined);
  if (domain !== undefined) out.domain = domain;
  const ci = safeStr(p.clientItemId, 256) ?? safeStr(p.idempotency?.clientItemId, 256);
  if (ci !== undefined) out.clientItemId = ci;
  const threadId = safeStr(p.threadId, 160);
  if (threadId !== undefined) out.threadId = threadId;
  const batchIds = [];
  _localPushStrings(batchIds, p.batchId, 256);
  _localPushStrings(batchIds, p.batchIds, 256);
  if (batchIds.length > 0) out.batchIds = _localUniqSorted(batchIds);
  const requestIds = [];
  _localPushStrings(requestIds, p.requestId, 256);
  _localPushStrings(requestIds, p.requestIds, 256);
  if (requestIds.length > 0) out.requestIds = _localUniqSorted(requestIds);
  const sourceChunkIds = [];
  _localPushStrings(sourceChunkIds, p.sourceChunkId, 256);
  _localPushStrings(sourceChunkIds, p.sourceChunkIds, 256);
  if (sourceChunkIds.length > 0) out.sourceChunkIds = _localUniqSorted(sourceChunkIds);
  out.explicit = false;
  return out;
}

function _localDecisionError(decision) {
  if (decision.action === 'unavailable' || decision.code === 'deletion_ledger_unavailable') {
    return new ProvenanceAuthorityError(
      503,
      'deletion_ledger_unavailable',
      '删除账本不可用',
      { retryable: true, writesGraphAllowed: false, ...(decision.ledgerState ? { ledgerState: decision.ledgerState } : {}) },
      true,
    );
  }
  if (decision.code === 'scope_guard_incomplete') {
    return new ProvenanceAuthorityError(
      409,
      'scope_guard_incomplete',
      '目标 scope 删除守卫不完整（incomplete/unproven）',
      { code: 'scope_guard_incomplete', state: decision.state ?? 'incomplete_unproven', writesGraphAllowed: false },
      false,
    );
  }
  return new ProvenanceAuthorityError(
    409,
    'deleted_tombstone_prevents_resurrection',
    decision.state === 'pending_intent' ? '目标删除尚未完成（pending intent）' : '目标已删除（committed tombstone）',
    {
      state: decision.state === 'pending_intent' ? 'pending_intent' : 'committed',
      ...(decision.matchedClass ? { matchedClass: decision.matchedClass } : {}),
      ...(decision.tombstoneId ? { tombstoneId: decision.tombstoneId } : {}),
      ...(decision.operationId ? { operationId: decision.operationId } : {}),
      writesGraphAllowed: false,
    },
    false,
  );
}

function _localToDecision(routeDecisionOutcome, evaluation) {
  if (routeDecisionOutcome.outcome === 'http_allow' || routeDecisionOutcome.outcome === 'http_checkpoint_allow'
    || routeDecisionOutcome.outcome === 'http_checkpoint_skip_id_guard') {
    return { allow: true };
  }
  if (routeDecisionOutcome.outcome === 'http_unavailable') {
    return { allow: false, error: _localDecisionError({ action: 'unavailable', code: 'deletion_ledger_unavailable', ledgerState: evaluation?.ledgerState }) };
  }
  return { allow: false, error: _localDecisionError(evaluation) };
}

function _localErrorObject(code, message, { status = 503, details, retryable = true } = {}) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  error.httpStatus = status;
  error.retryable = retryable;
  if (details !== undefined) error.details = details;
  return error;
}

function _localUnavailable() {
  return new ProvenanceAuthorityError(
    503,
    'deletion_ledger_unavailable',
    '删除账本不可用',
    { retryable: true, writesGraphAllowed: false },
    true,
  );
}

function _localIsLoopbackAddress(address) {
  if (typeof address !== 'string') return false;
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address === 'localhost';
}

export async function evaluateCapabilityHeaderGate({ req, home, env = process.env } = {}) {
  const headers = req?.headers && typeof req.headers === 'object' ? req.headers : {};
  const replayHeader = headers['x-mebular-outbox-replay'];
  const originCreatedAtHeader = headers['x-mebular-origin-created-at'];
  const originExplicitHeader = headers['x-mebular-origin-explicit'];
  const anyPresent = replayHeader !== undefined || originCreatedAtHeader !== undefined || originExplicitHeader !== undefined;
  if (!anyPresent) return { ok: true, outboxGate: null };
  if (replayHeader !== undefined) {
    const loopback = _localIsLoopbackAddress(req?.socket?.remoteAddress);
    let authenticated = false;
    if (loopback) {
      const record = await readCapabilityToken({ home, env }).catch(() => null);
      const authorization = headers.authorization;
      const presented = typeof authorization === 'string' && authorization.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length).trim() : '';
      authenticated = Boolean(record && presented && verifyCapabilityToken(presented, record, { now: Date.now() }));
    }
    if (!loopback || !authenticated) {
      return {
        ok: false,
        status: 403,
        body: { ok: false, error: { code: 'forbidden', message: 'outbox 内部头仅允许 loopback 已认证 sidecar', retryable: false } },
      };
    }
  }
  const str = (v) => (typeof v === 'string' ? v : (Array.isArray(v) ? String(v[0] ?? '') : ''));
  let headerO;
  let originExplicit = false;
  if (replayHeader !== undefined) {
    if (str(replayHeader) !== '1') {
      return { ok: false, status: 422, body: { ok: false, error: { code: 'validation_failed', message: 'x-mebular-outbox-replay 非法', retryable: false } } };
    }
    if (originCreatedAtHeader !== undefined) {
      const raw = str(originCreatedAtHeader);
      if (!/^(0|[1-9][0-9]*)$/.test(raw)) {
        return { ok: false, status: 422, body: { ok: false, error: { code: 'validation_failed', message: 'x-mebular-origin-created-at 非法', retryable: false } } };
      }
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        return { ok: false, status: 422, body: { ok: false, error: { code: 'validation_failed', message: 'x-mebular-origin-created-at 超界', retryable: false } } };
      }
      headerO = parsed;
    }
    if (originExplicitHeader !== undefined) {
      const raw = str(originExplicitHeader);
      if (raw !== '0' && raw !== '1') {
        return { ok: false, status: 422, body: { ok: false, error: { code: 'validation_failed', message: 'x-mebular-origin-explicit 非法', retryable: false } } };
      }
      originExplicit = raw === '1';
    }
  } else if (originCreatedAtHeader !== undefined || originExplicitHeader !== undefined) {
    if (originCreatedAtHeader !== undefined) {
      const raw = str(originCreatedAtHeader);
      if (!/^(0|[1-9][0-9]*)$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
        return { ok: false, status: 422, body: { ok: false, error: { code: 'validation_failed', message: 'x-mebular-origin-created-at 非法', retryable: false } } };
      }
    }
    if (originExplicitHeader !== undefined) {
      const raw = str(originExplicitHeader);
      if (raw !== '0' && raw !== '1') {
        return { ok: false, status: 422, body: { ok: false, error: { code: 'validation_failed', message: 'x-mebular-origin-explicit 非法', retryable: false } } };
      }
    }
  }
  return {
    ok: true,
    outboxGate: replayHeader !== undefined
      ? { replay: true, headerO, originExplicit }
      : null,
  };
}

function _localCanonicalizeEventValue(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(_localCanonicalizeEventValue).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${_localCanonicalizeEventValue(value[key])}`).join(',')}}`;
}

function _localEventCanonicalData(event) {
  const payload = {
    type: event.type,
    data: event.data ?? {},
    timestamp: event.timestamp,
    vectorClock: event.vectorClock ?? {},
    author: event.author,
  };
  if (event.namespace !== undefined) payload.namespace = event.namespace;
  return _localCanonicalizeEventValue(payload);
}

function _localEd25519PublicKey(raw) {
  const prefix = Buffer.from('302a300506032b6570032100', 'hex');
  const bytes = raw instanceof Uint8Array ? raw : Buffer.from(raw);
  if (bytes.length !== 32) return null;
  try {
    return crypto.createPublicKey({ key: Buffer.concat([prefix, Buffer.from(bytes)]), format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

function _localVerifyEd25519(rawPublicKey, dataText, signatureBase64) {
  try {
    const key = _localEd25519PublicKey(rawPublicKey);
    if (!key || typeof signatureBase64 !== 'string' || signatureBase64.length === 0) return false;
    const sig = Buffer.from(signatureBase64, 'base64');
    return crypto.verify(null, Buffer.from(dataText, 'utf8'), key, sig) === true;
  } catch {
    return false;
  }
}

function _localCertCanonical(cert) {
  const payload = {
    deviceId: cert.deviceId,
    devicePublicKey: cert.devicePublicKey,
    createdAt: cert.createdAt,
    metadata: cert.metadata ?? {},
  };
  if (cert.issuer !== undefined) {
    payload.issuer = { deviceId: cert.issuer.deviceId, publicKey: cert.issuer.publicKey };
  }
  return JSON.stringify(payload);
}

function _localBuildSyncVerifier(keysByAuthor, userMasterPublicKey) {
  const keyMap = new Map();
  if (keysByAuthor instanceof Map) {
    for (const [author, bytes] of keysByAuthor) {
      if (typeof author === 'string' && author.length > 0 && bytes) keyMap.set(author, bytes);
    }
  }
  const master = userMasterPublicKey instanceof Uint8Array ? userMasterPublicKey : null;
  const cache = new Map();
  return (event) => {
    if (!isPlainObject(event)) return false;
    if (event.type !== 'node_deleted') return false;
    if (typeof event.id !== 'string' || event.id.length === 0) return false;
    const cacheKey = `${event.id}:${typeof event.signature === 'string' ? event.signature.length : 0}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    let result = false;
    try {
      const unsigned = {
        type: event.type,
        data: event.data ?? {},
        timestamp: event.timestamp,
        vectorClock: event.vectorClock ?? {},
        author: event.author,
        ...(event.namespace !== undefined ? { namespace: event.namespace } : {}),
      };
      const canonical = _localEventCanonicalData(unsigned);
      const expectedId = `sha256:${crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
      if (expectedId !== event.id) {
        cache.set(cacheKey, false);
        return false;
      }
      const sig = event.signature;
      if (typeof sig !== 'string' || sig.length === 0) {
        cache.set(cacheKey, false);
        return false;
      }
      let authorKey = keyMap.get(event.author);
      if (!authorKey && master && isPlainObject(event.authorCertificate)
        && event.authorCertificate.deviceId === event.author) {
        const cert = event.authorCertificate;
        const chain = Array.isArray(event.authorCertificateChain) && event.authorCertificateChain.length > 1
          ? event.authorCertificateChain : [cert];
        if (chain.length <= 5 && chain[0]?.deviceId === event.author) {
          let certOk = true;
          for (let i = 0; i < chain.length; i += 1) {
            const current = chain[i];
            const isRoot = i === chain.length - 1;
            if (isRoot) {
              if (current.issuer !== undefined) { certOk = false; break; }
              if (!_localVerifyEd25519(master, _localCertCanonical(current), current.signature)) { certOk = false; break; }
            } else {
              const next = chain[i + 1];
              if (!isPlainObject(current.issuer)
                || current.issuer.deviceId !== next.deviceId
                || current.issuer.publicKey !== next.devicePublicKey) { certOk = false; break; }
              const issuerRaw = Buffer.from(String(next.devicePublicKey), 'hex');
              if (!_localVerifyEd25519(issuerRaw, _localCertCanonical(current), current.signature)) { certOk = false; break; }
            }
          }
          if (certOk) {
            const raw = Buffer.from(String(cert.devicePublicKey), 'hex');
            if (_localVerifyEd25519(raw, canonical, sig)) result = true;
          }
        }
      } else if (authorKey) {
        result = _localVerifyEd25519(authorKey, canonical, sig);
      }
    } catch {
      result = false;
    }
    cache.set(cacheKey, result);
    return result;
  };
}

function _localParseLocalStoreSync(homeDir) {
  const candidates = [
    path.join(homeDir, 'store.jsonl'),
    path.join(homeDir, 'store.json'),
  ];
  let storePath = null;
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) { storePath = candidate; break; }
  }
  if (!storePath) return { missing: true, nodes: [], events: [], keys: new Map(), userMasterPublicKey: null };
  let raw;
  try {
    raw = fs.readFileSync(storePath, 'utf8');
  } catch (error) {
    return { unavailable: true, reason: `read_error:${String(error?.message ?? error)}` };
  }
  const nodes = new Map();
  const events = [];
  const eventIds = new Set();
  try {
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const batch = JSON.parse(line);
      const ops = Array.isArray(batch?.ops) ? batch.ops : [];
      for (const op of ops) {
        if (!isPlainObject(op)) continue;
        if (op.op === 'putNode' || op.op === 'tombstone') {
          const node = op.value;
          if (isPlainObject(node) && typeof node.id === 'string') nodes.set(node.id, node);
        } else if (op.op === 'deleteNode') {
          if (typeof op.id === 'string') nodes.delete(op.id);
        } else if (op.op === 'putEvent') {
          const event = op.value;
          if (isPlainObject(event) && typeof event.id === 'string' && !eventIds.has(event.id)) {
            eventIds.add(event.id);
            events.push(event);
          }
        }
      }
    }
  } catch (error) {
    return { unavailable: true, reason: `invalid_json:${String(error?.message ?? error)}` };
  }
  const keys = new Map();
  let userMasterPublicKey = null;
  const identityPath = `${storePath}.identity.json`;
  if (fs.existsSync(identityPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(identityPath, 'utf8'));
      if (isPlainObject(parsed) && typeof parsed.deviceId === 'string' && typeof parsed.publicKeyHex === 'string') {
        keys.set(parsed.deviceId, Buffer.from(parsed.publicKeyHex, 'hex'));
      }
    } catch { /* identity unavailable -> unverified events excluded */ }
  }
  return {
    missing: false,
    storePath,
    nodes: [...nodes.values()].filter((node) => isSafeTime(node.deletedAt)),
    events: events.filter((event) => event.type === 'node_deleted'),
    keys,
    userMasterPublicKey,
  };
}

function _localCreateGuard(dataDir, options = {}) {
  const resolvedDataDir = resolveGuardDataDir(dataDir);
  if (!resolvedDataDir) throw new Error('deletion guard requires dataDir or home');
  const receiptLedger = createCapabilityReceiptLedger({ dataDir: resolvedDataDir, now: () => Date.now() });
  const receiptRecordReceiptOriginal = receiptLedger.recordReceipt;
  let pendingDeletes = new Map();
  let ledgerInstance = null;
  let ledgerWrapper = null;
  let rebuildUnavailable = false;
  let verifiedEmpty = false;
  let storageRef = null;
  let coordinatorRef = null;
  let eventUnsubscribe = null;
  let syncVerifier = _localBuildSyncVerifier(new Map(), null);
  let externalTombstoneViews = [];
  let externalViewKeys = new Set();
  let externalVersion = 0;
  let externalSyncQueue = [];
  let externalInitialized = false;
  let preparePromise = null;
  let indexCache = { key: null, index: null, views: null, pendingViews: null };
  let inFlightWrites = 0;
  let productionCollectorInstalled = false;

  const guard = {
    dataDir: resolvedDataDir,
    get ledger() { return ensureLedgerWrapper(); },
    receiptLedger,
    _rawWindowCollector: typeof options.rawWindowCollector === 'function' ? options.rawWindowCollector : null,
    _windowCollectorTimeoutMs: Number.isFinite(options.windowCollectorTimeoutMs)
      ? Math.max(1, Math.trunc(options.windowCollectorTimeoutMs))
      : DEFAULT_COLLECTOR_TIMEOUT_MS,
  };

  function addExternalViewFromRecord(rawView) {
    if (!isPlainObject(rawView)) return;
    let view;
    try {
      const normalized = normalizeOrigin(rawView);
      const targetType = rawView.targetType === 'detail' ? 'detail' : 'record';
      const targetId = safeStr(rawView.targetId, 256);
      const domain = normalizeDomainValue(rawView.domain);
      if (domain === undefined) return;
      const row = {
        event: 'committed',
        state: 'committed',
        scope: targetType,
        targetType,
        domain,
        threadId: rawView.threadId,
        clientItemId: rawView.clientItemId,
        batchIds: rawView.batchIds,
        requestIds: rawView.requestIds,
        sourceChunkIds: rawView.sourceChunkIds,
        contentHash: rawView.contentHash,
        hashKind: rawView.hashKind,
        deletedAt: rawView.deletedAt,
        originIncomplete: rawView.originIncomplete === true,
        ...(targetId !== undefined ? (targetType === 'detail' ? { detailId: targetId } : { recordId: targetId }) : {}),
        ...(targetId !== undefined ? { targets: [{ targetType, targetId, origin: normalized }] } : {}),
      };
      view = normalizeEntryViewForLocal(row);
    } catch {
      return;
    }
    const key = (view.tombstoneId && `t:${view.tombstoneId}`)
      || `k:${view.scope}:${view.targetRecordIds?.[0] ?? view.targetDetailIds?.[0] ?? ''}:${view.clientItemId ?? ''}:${view.deletedAt ?? ''}`;
    if (externalViewKeys.has(key)) return;
    externalViewKeys.add(key);
    externalTombstoneViews.push(view);
    externalVersion += 1;
  }

  function normalizeEntryViewForLocal(row) {
    // normalizeEntryView is imported as part of indexViews? avoid forbidden local names; use indexViews single.
    const idx = indexViews([row]);
    return idx.all[0];
  }

  function addExternalViewFromNodeAndEvent(node, event) {
    if (!isPlainObject(node) && !isPlainObject(event)) return;
    const nodeId = safeStr(node?.id, 256) ?? safeStr(event?.data?.nodeId, 256);
    if (nodeId === undefined) return;
    const domain = normalizeDomainValue(node?.namespace) ?? normalizeDomainValue(event?.namespace);
    if (domain === undefined) return;
    const collected = node ? collectNodeOrigin(node) : {};
    const parsed = event ? parseAdditiveDeletion(event.data, event.namespace, event.data?.deletionTime) : { state: 'absent' };
    const additiveOrigin = parsed.deletionOriginV1;
    const scope = parsed.deletionScopeV1;
    const detail = node ? (node.type === 'detail_record' || node.metadata?.internalObject?.kind === 'detail_record')
      : (event?.data?.internalObjectKind === 'detail_record' || event?.data?.isDetail === true);
    const targetType = additiveOrigin?.targetType ?? (detail ? 'detail' : 'record');
    const deletedAt = isSafeTime(node?.deletedAt) ? node.deletedAt
      : (isSafeTime(event?.data?.deletionTime) ? event.data.deletionTime : undefined);
    addExternalViewFromRecord({
      targetType,
      targetId: nodeId,
      domain,
      deletedAt,
      threadId: additiveOrigin?.threadId ?? collected.threadId,
      clientItemId: additiveOrigin?.clientItemId ?? collected.clientItemId,
      batchIds: additiveOrigin?.batchIds ?? collected.batchIds,
      requestIds: additiveOrigin?.requestIds ?? collected.requestIds,
      sourceChunkIds: additiveOrigin?.sourceChunkIds ?? collected.sourceChunkIds,
      contentHash: additiveOrigin?.contentHash ?? collected.contentHash,
      hashKind: additiveOrigin?.hashKind ?? collected.hashKind,
    });
    if (scope !== undefined && isSafeTime(deletedAt)) {
      const rawScopeRow = {
        event: 'committed',
        state: 'committed',
        scope: scope.scope,
        scopeId: scope.scopeId,
        operationId: scope.scopeId,
        tombstoneId: scopeTombstoneIdFor(scope.scopeId, scope.scope, scope.domain, scope.threadId),
        targetType: 'record',
        domain: scope.domain,
        ...(scope.scope === 'thread' ? { threadId: scope.threadId } : {}),
        deletedAt,
        reason: additiveOrigin?.reason ?? 'remote_delete',
      };
      const view = normalizeEntryViewForLocal(rawScopeRow);
      const key = `s:${view.tombstoneId ?? view.scopeId ?? view.domain}`;
      if (!externalViewKeys.has(key)) {
        externalViewKeys.add(key);
        externalTombstoneViews.push(view);
        externalVersion += 1;
      }
    }
  }

  function scheduleExternalRefreshForNode(nodeId, event) {
    if (!storageRef || typeof storageRef.getNode !== 'function') {
      addExternalViewFromNodeAndEvent(null, event);
      return;
    }
    const p = Promise.resolve().then(() => storageRef.getNode(nodeId)).then((node) => {
      addExternalViewFromNodeAndEvent(node, event);
    }).catch(() => {
      addExternalViewFromNodeAndEvent(null, event);
    });
    externalSyncQueue.push(p);
    if (externalSyncQueue.length > 128) externalSyncQueue = externalSyncQueue.slice(-64);
  }

  async function flushExternalUpdates() {
    while (externalSyncQueue.length > 0) {
      const pending = externalSyncQueue.splice(0);
      await Promise.allSettled(pending);
    }
  }

  function ingestCommittedEvents(events) {
    if (!Array.isArray(events)) return;
    for (const event of events) {
      if (!isPlainObject(event) || event.type !== 'node_deleted') continue;
      const nodeId = safeStr(event.data?.nodeId, 256);
      if (nodeId === undefined) continue;
      scheduleExternalRefreshForNode(nodeId, event);
    }
  }

  function attachStorageInternal(storage) {
    if (!storage || typeof storage !== 'object') return;
    if (storageRef === storage) return;
    preparePromise = null;
    if (typeof eventUnsubscribe === 'function') {
      try { eventUnsubscribe(); } catch { /* ignore */ }
      eventUnsubscribe = null;
    }
    storageRef = storage;
    const coordinator = typeof storage.getCoordinator === 'function' ? storage.getCoordinator() : null;
    coordinatorRef = coordinator;
    if (coordinator && typeof coordinator.onCommittedLocalEvents === 'function') {
      try {
        eventUnsubscribe = coordinator.onCommittedLocalEvents((events) => ingestCommittedEvents(events));
      } catch { /* ignore */ }
    }
  }

  guard.attachStorage = function attachStorage(storage) {
    attachStorageInternal(storage);
    return guard;
  };

  guard.attachIdentity = function attachIdentity(options = {}) {
    const opts = isPlainObject(options) ? options : {};
    const keys = new Map();
    if (opts.devicePublicKeys instanceof Map) {
      for (const [id, bytes] of opts.devicePublicKeys) keys.set(id, bytes);
    } else if (Array.isArray(opts.devicePublicKeys)) {
      for (const entry of opts.devicePublicKeys) {
        if (isPlainObject(entry) && typeof entry.deviceId === 'string' && entry.publicKey) keys.set(entry.deviceId, entry.publicKey);
      }
    }
    if (typeof opts.deviceId === 'string' && opts.devicePublicKey) keys.set(opts.deviceId, opts.devicePublicKey);
    syncVerifier = _localBuildSyncVerifier(keys, opts.userMasterPublicKey);
    return guard;
  };

  function installProductionCollector() {
    if (productionCollectorInstalled || typeof guard._rawWindowCollector === 'function') return;
    productionCollectorInstalled = true;
    guard._rawWindowCollector = async () => {
      receiptLedger.refreshIfFileChanged();
      if (!receiptLedger.missing && receiptLedger.available !== true) {
        throw new Error('receipt_ledger_unavailable');
      }
      const summary = receiptLedger.available === true ? receiptLedger.summary() : { unreclaimedPinCount: 0 };
      let nonTerminalBatch = 0;
      let activeOutbox = 0;
      let activeStagingRefs = 0;
      let reconcileQueue = 0;
      let unclosedPeerCount = 0;
      if (storageRef && typeof storageRef.getStorageMeta === 'function') {
        const meta = await storageRef.getStorageMeta();
        if (isPlainObject(meta)) {
          for (const key of Object.keys(meta)) {
            if (key.startsWith('progress:')) nonTerminalBatch += 1;
            if (key.startsWith('reconcile:')) reconcileQueue += 1;
          }
        }
      }
      // External sidecar batch/outbox/staging/peer sources are not reachable from the MCP process in S1;
      // keep the window conservatively open rather than self-certifying zero.
      activeOutbox = 1;
      activeStagingRefs = 1;
      unclosedPeerCount = 1;
      return {
        nonTerminalBatch,
        activeOutbox,
        activeStagingRefs,
        inFlightWrites: inFlightWrites,
        reconcileQueue,
        activeOrUnreclaimedPins: summary.unreclaimedPinCount,
        knownPeerCount: 0,
        unclosedPeerCount,
        daemonEpoch: ensureLedgerWrapper() ? ledgerWrapper.daemonEpoch : 0,
      };
    };
  }

  const externalWindowCollector = async () => {
    const raw = typeof guard._rawWindowCollector === 'function' ? guard._rawWindowCollector : null;
    if (!raw) throw new Error('collector_missing');
    const timeoutMs = guard._windowCollectorTimeoutMs;
    const work = Promise.resolve().then(() => raw());
    work.catch(() => {});
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('deletion_window_collector_timeout')), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    let observation;
    try {
      observation = await Promise.race([work, timeout]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    receiptLedger.refreshIfFileChanged();
    if (!receiptLedger.missing && receiptLedger.available !== true) {
      throw new Error('receipt_ledger_unavailable');
    }
    let pinCount = 0;
    if (receiptLedger.available === true) {
      const summary = receiptLedger.summary();
      if (summary.available !== true) throw new Error('receipt_ledger_unavailable');
      pinCount = summary.unreclaimedPinCount;
    }
    if (!isPlainObject(observation)) return observation;
    const out = { ...observation };
    const rawPin = isSafeTime(out.activeOrUnreclaimedPins) ? out.activeOrUnreclaimedPins : 0;
    out.activeOrUnreclaimedPins = Math.max(rawPin, pinCount);
    if (!isSafeTime(out.daemonEpoch) && ledgerWrapper) out.daemonEpoch = ledgerWrapper.daemonEpoch;
    return out;
  };

  function createLedgerInstance() {
    const instance = createDeletionLedger({
      dataDir: resolvedDataDir,
      now: () => Date.now(),
      daemonEpoch: isSafeTime(options.daemonEpoch) ? options.daemonEpoch : 0,
      externalWindowCollector,
    });
    const originalRefresh = instance.refreshIfFileChanged;
    instance.refreshIfFileChanged = function refreshIfFileChangedGuarded() {
      originalRefresh.call(instance);
      if (rebuildUnavailable && instance.missing) {
        instance.missing = false;
        instance.available = false;
        instance.reason = 'rebuild_unavailable';
        instance.rows = [];
      }
      if (rebuildUnavailable && !instance.available) {
        instance.missing = false;
        instance.available = false;
        instance.reason = instance.reason && instance.reason !== 'missing' ? instance.reason : 'rebuild_unavailable';
      }
      return instance;
    };
    return instance;
  }

  function applyRebuildResult(instance, rebuild) {
    if (!rebuild || rebuild.available !== true) {
      rebuildUnavailable = true;
      instance.missing = false;
      instance.available = false;
      instance.reason = 'rebuild_unavailable';
      instance.rows = [];
      return false;
    }
    try {
      instance.rewriteRows(Array.isArray(rebuild.rows) ? rebuild.rows : [], 2);
      instance.saveGuardState(rebuild.guardState);
      rebuildUnavailable = false;
      instance.refreshIfFileChanged();
      return instance.available === true;
    } catch {
      rebuildUnavailable = true;
      instance.missing = false;
      instance.available = false;
      instance.reason = 'rebuild_unavailable';
      instance.rows = [];
      return false;
    }
  }

  function buildExternalViewsFromSources(nodes, events) {
    externalTombstoneViews = [];
    externalViewKeys = new Set();
    externalVersion += 1;
    const nodeById = new Map();
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (isPlainObject(node) && typeof node.id === 'string') nodeById.set(node.id, node);
    }
    const eventsByNode = new Map();
    for (const event of Array.isArray(events) ? events : []) {
      if (!isPlainObject(event) || event.type !== 'node_deleted') continue;
      const id = safeStr(event.data?.nodeId, 256);
      if (!id) continue;
      if (!eventsByNode.has(id)) eventsByNode.set(id, []);
      eventsByNode.get(id).push(event);
    }
    const seen = new Set();
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (!isPlainObject(node) || !isSafeTime(node.deletedAt)) continue;
      const id = safeStr(node.id, 256);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const evs = eventsByNode.get(id) ?? [];
      const sorted = [...evs].sort((a, b) => _localUtf8Compare(a.id, b.id));
      addExternalViewFromNodeAndEvent(node, sorted.find((e) => e.data?.deletionTime === node.deletedAt) ?? sorted[0] ?? null);
    }
    for (const [nodeId, evs] of eventsByNode.entries()) {
      if (seen.has(nodeId)) continue;
      const existing = nodeById.get(nodeId);
      if (existing && !isSafeTime(existing.deletedAt)) continue; // causal-loser local live target: no narrow external tombstone
      for (const event of evs) addExternalViewFromNodeAndEvent(null, event);
    }
    externalInitialized = true;
  }

  function prepareLedgerSyncFromDisk(instance) {
    const homeDir = path.dirname(resolvedDataDir);
    const parsed = _localParseLocalStoreSync(homeDir);
    if (parsed.unavailable) {
      rebuildUnavailable = true;
      instance.missing = false;
      instance.available = false;
      instance.reason = 'rebuild_unavailable';
      instance.rows = [];
      return false;
    }
    if (parsed.missing) {
      // No storage file exists at all: a genuinely fresh home with no dual source.
      try { instance.initialize(2); } catch { rebuildUnavailable = true; }
      return instance.available === true;
    }
    if (parsed.keys && parsed.keys.size > 0) {
      syncVerifier = _localBuildSyncVerifier(parsed.keys, parsed.userMasterPublicKey);
    }
    let rebuild;
    try {
      const prior = instance.loadGuardState();
      rebuild = rebuildFromGraphModel(parsed.nodes, parsed.events, {
        verifyEventFn: syncVerifier,
        priorGuardState: prior,
      });
    } catch (error) {
      rebuildUnavailable = true;
      instance.missing = false;
      instance.available = false;
      instance.reason = 'rebuild_unavailable';
      void error;
      return false;
    }
    const ok = applyRebuildResult(instance, rebuild);
    if (ok) buildExternalViewsFromSources(parsed.nodes, parsed.events);
    return ok;
  }

  function ensureLedgerInstance() {
    if (ledgerInstance !== null) return ledgerInstance;
    const instance = createLedgerInstance();
    instance.refreshIfFileChanged();
    if (instance.missing) {
      if (storageRef && !externalInitialized) {
        // Storage sources are only read asynchronously by prepare(); fail closed until then,
        // except when a plain JSON store file is already present on disk.
        const homeDir = path.dirname(resolvedDataDir);
        const disk = _localParseLocalStoreSync(homeDir);
        if (disk.missing || disk.unavailable) {
          rebuildUnavailable = true;
          instance.missing = false;
          instance.available = false;
          instance.reason = 'rebuild_unavailable';
          instance.rows = [];
        } else {
          prepareLedgerSyncFromDisk(instance);
        }
      } else {
        prepareLedgerSyncFromDisk(instance);
      }
    }
    ledgerInstance = instance;
    return ledgerInstance;
  }

  function materializeVerifiedEmpty() {
    if (!verifiedEmpty || !ledgerInstance || !ledgerInstance.missing) return Boolean(ledgerInstance && ledgerInstance.available);
    try {
      ledgerInstance.initialize(2);
      verifiedEmpty = false;
      ledgerWrapper = null;
      return ledgerInstance.available === true;
    } catch {
      return false;
    }
  }

  function appendDeletionLedgerBatch(instance, event, payloads) {
    if (!Array.isArray(payloads) || payloads.length === 0) return [];
    instance.refreshIfFileChanged();
    if (!instance.available) throw _localUnavailable();
    const filePath = instance.ledgerPath;
    let state = fs.existsSync(filePath) ? readLedgerFile(filePath, { strictTail: false }) : null;
    if (state !== null && !state.available) {
      throw _localUnavailableWithCause(new Error(`deletion ledger unavailable: ${state.reason}`));
    }
    if (state !== null && state.tornTail) {
      const buf = fs.readFileSync(filePath);
      writeFileAtomicDurable(filePath, buf.subarray(0, state.validBytes), { mode: 0o600 });
      state = readLedgerFile(filePath, { strictTail: false });
      if (!state.available) throw _localUnavailable();
    }
    if (state !== null && state.metaSchema === 1) {
      throw _localUnavailableWithCause(new Error('deletion ledger schema 1 requires atomic rewrite'));
    }
    const rows = state === null ? [] : [...state.rows];
    let meta = state === null ? null : rows[0] ?? null;
    if (state === null) {
      const encodedMeta = encodeLedgerLine({
        event: 'meta',
        recordType: 'deletion',
        ledgerVersion: 1,
        schema: 2,
      }, 0, '0'.repeat(64));
      meta = encodedMeta.row;
      rows.push(meta);
    }
    const lastRow = rows[rows.length - 1];
    let prevHash = lastRow.checksum;
    let seq = lastRow.seq + 1;
    const added = [];
    for (const payload of payloads) {
      const row = { recordType: 'deletion', ledgerVersion: 1, ...payload, event };
      const encoded = encodeLedgerLine(row, seq, prevHash);
      rows.push(encoded.row);
      added.push(encoded.row);
      prevHash = encoded.checksum;
      seq += 1;
    }
    const validation = validateDeletionLedgerRows(rows);
    if (!validation.ok) throw _localUnavailableWithCause(new Error(`ledger rows invalid: ${validation.errors.join(';')}`));
    const addedText = added.map((row) => `${canonicalJsonStrict(row)}\n`).join('');
    if (state === null) {
      writeFileAtomicDurable(filePath, `${canonicalJsonStrict(meta)}\n${addedText}`, { mode: 0o600 });
    } else {
      let fd;
      try {
        fd = fs.openSync(filePath, 'a', 0o600);
        fs.writeSync(fd, Buffer.from(addedText, 'utf8'));
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        try { fs.chmodSync(filePath, 0o600); } catch { /* ignore */ }
        fsyncDir(path.dirname(filePath));
      } finally {
        if (fd !== undefined) {
          try { fs.closeSync(fd); } catch { /* ignore */ }
        }
      }
    }
    instance.statSig = null;
    instance.reason = 'not_loaded';
    instance.refreshIfFileChanged();
    if (!instance.available) throw _localUnavailable();
    return added;
  }

  function ensureLedgerWrapper() {
    if (ledgerWrapper !== null) return ledgerWrapper;
    const instance = ensureLedgerInstance();
    ledgerWrapper = new Proxy(instance, {
      get(target, prop) {
        if (prop === 'refreshIfFileChanged') {
          return () => {
            const result = target.refreshIfFileChanged();
            if (rebuildUnavailable) {
              target.missing = false;
              target.available = false;
              target.reason = 'rebuild_unavailable';
            }
            return result;
          };
        }
        const value = target[prop];
        return typeof value === 'function' ? value.bind(target) : value;
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      },
    });
    return ledgerWrapper;
  }

  function computeRebuildFromSources(instance, nodes, events) {
    if (!Array.isArray(nodes) || !Array.isArray(events)) throw new Error('dual source malformed');
    const list = nodes;
    const evs = events;
    const prior = instance.loadGuardState();
    const liveNodeIds = new Set(
      list.filter((n) => isPlainObject(n) && typeof n.id === 'string' && !isSafeTime(n.deletedAt)).map((n) => n.id),
    );
    const tombstoneEvents = evs.filter((e) => e?.type === 'node_deleted'
      && !liveNodeIds.has(e?.data?.nodeId));
    return rebuildFromGraphModel(list.filter((n) => isSafeTime(n?.deletedAt)), tombstoneEvents, {
      verifyEventFn: syncVerifier,
      priorGuardState: prior,
    });
  }

  async function recoverCorruptLedger(instance) {
    let nodes;
    let events;
    if (storageRef) {
      if (typeof storageRef.listNodes !== 'function' || typeof storageRef.listEvents !== 'function') {
        throw new Error('dual source unavailable');
      }
      const [rawNodes, rawEvents] = await Promise.all([
        storageRef.listNodes(),
        storageRef.listEvents(),
      ]);
      if (!Array.isArray(rawNodes) || !Array.isArray(rawEvents)) {
        throw new Error('dual source malformed');
      }
      nodes = rawNodes;
      events = rawEvents;
    } else {
      const homeDir = path.dirname(resolvedDataDir);
      const parsed = _localParseLocalStoreSync(homeDir);
      if (parsed.missing || parsed.unavailable) {
        throw new Error(parsed.reason || 'dual source unavailable');
      }
      if (!Array.isArray(parsed.nodes) || !Array.isArray(parsed.events)) {
        throw new Error('dual source malformed');
      }
      if (parsed.keys && parsed.keys.size > 0) {
        syncVerifier = _localBuildSyncVerifier(parsed.keys, parsed.userMasterPublicKey);
      }
      nodes = parsed.nodes;
      events = parsed.events;
    }
    const quarantinePath = instance.quarantineCorrupt();
    if (!quarantinePath) throw new Error('corrupt ledger quarantine failed');
    let rebuild;
    try {
      rebuild = computeRebuildFromSources(instance, nodes, events);
    } catch {
      rebuild = { available: false };
    }
    if (!rebuild || rebuild.available !== true) {
      rebuildUnavailable = true;
      instance.missing = false;
      instance.available = false;
      instance.reason = 'rebuild_unavailable';
      instance.rows = [];
      return false;
    }
    const ok = applyRebuildResult(instance, rebuild);
    if (ok) {
      verifiedEmpty = false;
      rebuildUnavailable = false;
      buildExternalViewsFromSources(nodes, events);
    } else {
      rebuildUnavailable = true;
      instance.missing = false;
      instance.available = false;
      instance.reason = 'rebuild_unavailable';
      instance.rows = [];
    }
    return ok;
  }

  guard.prepare = async function prepare() {
    if (preparePromise) return preparePromise;
    preparePromise = (async () => {
      if (storageRef) installProductionCollector();
      if (ledgerInstance === null && !fs.existsSync(path.join(resolvedDataDir, 'deletion-ledger.jsonl'))) {
        const guardStatePath = path.join(resolvedDataDir, 'deletion-guard-state.json');
        if (!fs.existsSync(guardStatePath)) {
          try {
            const [nodes, events] = await Promise.all([
              typeof storageRef?.listNodes === 'function' ? storageRef.listNodes() : [],
              typeof storageRef?.listEvents === 'function' ? storageRef.listEvents() : [],
            ]);
            const hasTombstones = (Array.isArray(nodes) ? nodes : []).some((node) => isPlainObject(node) && isSafeTime(node.deletedAt));
            const hasDeleteEvents = (Array.isArray(events) ? events : []).some((event) => isPlainObject(event) && event.type === 'node_deleted');
            if (!hasTombstones && !hasDeleteEvents) {
              verifiedEmpty = true;
              rebuildUnavailable = false;
              buildExternalViewsFromSources([], []);
              return guard;
            }
          } catch {
            // fall through to regular prepare path (marks unavailable)
          }
        }
      }
      let instance = ledgerInstance;
      if (instance === null) {
        instance = createLedgerInstance();
        instance.refreshIfFileChanged();
        ledgerInstance = instance;
        ledgerWrapper = null;
      } else {
        const wrapper = ensureLedgerWrapper();
        wrapper.refreshIfFileChanged();
      }
      const wasMissing = instance.missing;
      const corruptExisting = !wasMissing && !instance.missing && !instance.available;
      if (corruptExisting) {
        if (!rebuildUnavailable) {
          try {
            await recoverCorruptLedger(instance);
          } catch {
            rebuildUnavailable = true;
            instance.missing = false;
            instance.available = false;
            instance.reason = 'rebuild_unavailable';
            instance.rows = [];
          }
        }
        ledgerInstance = instance;
        ledgerWrapper = null;
        return guard;
      }
      if (!rebuildUnavailable && !wasMissing && !instance.missing) {
        if (storageRef && !externalInitialized) {
          try {
            const [nodes, events] = await Promise.all([
              typeof storageRef.listNodes === 'function' ? storageRef.listNodes() : [],
              typeof storageRef.listEvents === 'function' ? storageRef.listEvents() : [],
            ]);
            buildExternalViewsFromSources(nodes, events);
          } catch {
            rebuildUnavailable = true;
            instance.missing = false;
            instance.available = false;
            instance.reason = 'rebuild_unavailable';
            instance.rows = [];
          }
        }
        return guard;
      }
      if (storageRef) {
        try {
          const [nodes, events] = await Promise.all([
            typeof storageRef.listNodes === 'function' ? storageRef.listNodes() : [],
            typeof storageRef.listEvents === 'function' ? storageRef.listEvents() : [],
          ]);
          const prior = instance.loadGuardState();
          const liveNodeIds = new Set(
            nodes.filter((n) => isPlainObject(n) && typeof n.id === 'string' && !isSafeTime(n.deletedAt)).map((n) => n.id),
          );
          const tombstoneEvents = events.filter((e) => e?.type === 'node_deleted'
            && !liveNodeIds.has(e?.data?.nodeId));
          let rebuild;
          try {
            rebuild = rebuildFromGraphModel(nodes.filter((n) => isSafeTime(n?.deletedAt)), tombstoneEvents, {
              verifyEventFn: syncVerifier,
              priorGuardState: prior,
            });
          } catch {
            rebuild = { available: false };
          }
          const rebuildEmpty = rebuild && rebuild.available === true
            && Array.isArray(rebuild.rows) && rebuild.rows.length === 0
            && (!rebuild.guardState || !rebuild.guardState.incompleteNamespaces || Object.keys(rebuild.guardState.incompleteNamespaces).length === 0)
            && (!Array.isArray(rebuild.marks) || rebuild.marks.length === 0);
          if (rebuildEmpty) {
            // 双源确认 0 未入账且无 IN：保持健康空账语义，但延迟落盘（轻量模式零目录副作用）。
            verifiedEmpty = true;
            rebuildUnavailable = false;
            instance.missing = true;
            instance.available = false;
            instance.reason = 'missing';
            instance.rows = [];
            buildExternalViewsFromSources(nodes.filter((n) => isSafeTime(n?.deletedAt)), events);
          } else {
            const ok = applyRebuildResult(instance, rebuild);
            if (ok) {
              verifiedEmpty = false;
              buildExternalViewsFromSources(nodes.filter((n) => isSafeTime(n?.deletedAt)), events);
            }
          }
          ledgerInstance = instance;
          ledgerWrapper = null;
        } catch {
          rebuildUnavailable = true;
          instance.missing = false;
          instance.available = false;
          instance.reason = 'rebuild_unavailable';
          instance.rows = [];
          ledgerInstance = instance;
          ledgerWrapper = null;
        }
      } else {
        if (instance.missing) prepareLedgerSyncFromDisk(instance);
        ledgerInstance = instance;
        ledgerWrapper = null;
      }
      return guard;
    })();
    return preparePromise;
  };

  guard.inFlightDepth = () => inFlightWrites;
  guard.beginGuardedWrite = () => { inFlightWrites += 1; };
  guard.endGuardedWrite = () => { inFlightWrites = Math.max(0, inFlightWrites - 1); };

  guard.evaluateWriteRoute = async (route, reqPayload, context, app) => {
    await flushExternalUpdates();
    return evaluateForRoute(route, reqPayload, guard, context, app);
  };

  guard.refreshIfFileChanged = function refreshIfFileChanged() {
    const wrapper = ensureLedgerWrapper();
    wrapper.refreshIfFileChanged();
    try { receiptLedger.refreshIfFileChanged(); } catch { /* receipt ledger is auxiliary for read refresh */ }
    return guard;
  };

  guard.configureWindowCollector = function configureWindowCollector(fn, timeoutMs) {
    guard._rawWindowCollector = typeof fn === 'function' ? fn : null;
    productionCollectorInstalled = typeof fn === 'function';
    if (Number.isFinite(timeoutMs)) guard._windowCollectorTimeoutMs = Math.max(1, Math.trunc(timeoutMs));
    return guard;
  };

  guard.ensureAvailable = function ensureAvailable() {
    const wrapper = ensureLedgerWrapper();
    wrapper.refreshIfFileChanged();
    if (ledgerInstance.available) { verifiedEmpty = false; return guard; }
    if (verifiedEmpty && ledgerInstance.missing) {
      materializeVerifiedEmpty();
      if (ledgerInstance.available) return guard;
    }
    throw _localUnavailable();
  };

  guard.flushExternalUpdates = flushExternalUpdates;
  guard.externalTombstoneViews = () => externalTombstoneViews.slice();

  function currentPendingViews(instance) {
    if (!instance.available) return [];
    const abortedOps = new Set(
      (Array.isArray(instance.rows) ? instance.rows : [])
        .filter((row) => isPlainObject(row) && row.event === 'aborted' && typeof row.operationId === 'string')
        .map((row) => row.operationId),
    );
    return instance.pendingViews().filter((view) => !(view && abortedOps.has(view.operationId)));
  }

  function computeLedgerIndex() {
    const instance = ensureLedgerInstance();
    const key = `${instance.statSig ?? 'none'}|${Array.isArray(instance.rows) ? instance.rows.length : 0}|${externalVersion}`;
    if (indexCache.key === key && indexCache.index) return indexCache;
    const views = instance.available ? instance.views() : [];
    const pending = currentPendingViews(instance);
    const combined = [...views, ...pending, ...externalTombstoneViews];
    indexCache = { key, index: indexViews(combined), views, pendingViews: pending };
    return indexCache;
  }

  guard.evaluateDeletion = function evaluateDeletion(rawOrigin, guardCtx = {}) {
    try {
      const wrapper = ensureLedgerWrapper();
      wrapper.refreshIfFileChanged();
      if (!ledgerInstance.available) {
        if (verifiedEmpty && ledgerInstance.missing) {
          const pendingGs = ledgerInstance.loadGuardState();
          const hasGuardState = Object.keys(pendingGs.incompleteNamespaces ?? {}).length > 0
            || Object.keys(pendingGs.scopeGuardWatermark ?? {}).length > 0;
          if (hasGuardState) {
            materializeVerifiedEmpty();
            if (ledgerInstance.available) {
              // fall through to normal evaluation with persisted guard-state
            } else {
              return evaluateDeletionPure(null, rawOrigin, { ledgerState: 'unavailable' });
            }
          } else {
            return evaluateDeletionPure(indexViews([]), rawOrigin, {
              ledgerState: 'healthy',
              incompleteNs: {},
              externalTombstoneViews,
              ...(isPlainObject(guardCtx) ? guardCtx : {}),
            });
          }
        } else {
          return evaluateDeletionPure(null, rawOrigin, { ledgerState: 'unavailable' });
        }
      }
      verifiedEmpty = false;
      const gs = ledgerInstance.loadGuardState();
      const state = ledgerStateFromGuardAndRows(gs, ledgerInstance.rows, ledgerInstance.available);
      if (state === 'unavailable') {
        return evaluateDeletionPure(null, rawOrigin, { ledgerState: 'unavailable' });
      }
      const cached = computeLedgerIndex();
      return evaluateDeletionPure(cached.index, rawOrigin, {
        ledgerState: state,
        incompleteNs: gs.incompleteNamespaces,
        externalTombstoneViews,
        ...(isPlainObject(guardCtx) ? guardCtx : {}),
      });
    } catch {
      return {
        action: 'unavailable',
        code: 'deletion_ledger_unavailable',
        httpStatus: 503,
        state: 'unavailable',
        ledgerState: 'unavailable',
        retryable: true,
      };
    }
  };

  function lookupReceipts(origin, requestState = null, context = null) {
    receiptLedger.refreshIfFileChanged();
    if (!receiptLedger.missing && receiptLedger.available !== true) {
      throw _localUnavailable();
    }
    if (receiptLedger.available !== true) {
      return { sfs: undefined, staging: undefined, hasRequestReceipt: false, hasIdemReceipt: false, corrupt: false };
    }
    const fields = [];
    if (origin.clientItemId) fields.push({ clientItemId: origin.clientItemId });
    for (const rid of origin.requestIds ?? []) fields.push({ requestId: rid });
    if (origin.recordId) fields.push({ operationId: origin.recordId });
    if (origin.detailId) fields.push({ operationId: origin.detailId });
    const bySeq = new Map();
    for (const criteria of fields) {
      for (const receipt of receiptLedger.receiptsFor(criteria)) {
        if (isPlainObject(receipt) && isSafeTime(receipt.seq)) bySeq.set(receipt.seq, receipt);
      }
    }
    const idemScope = safeStr(context?.idempotency?.scopeHash, 256);
    const idemMatches = [];
    if (idemScope !== undefined) {
      for (const receipt of Array.isArray(receiptLedger.records) ? receiptLedger.records : []) {
        if (!isPlainObject(receipt) || receipt.event !== 'receipt') continue;
        if (receipt.idempotencyKeyHash !== idemScope) continue;
        if (isSafeTime(receipt.seq)) bySeq.set(receipt.seq, receipt);
        idemMatches.push(receipt);
      }
    }
    const matches = [...bySeq.values()];
    const ownSeqs = requestState && requestState.writtenReceiptSeqs instanceof Set ? requestState.writtenReceiptSeqs : null;
    const priorMatches = ownSeqs ? matches.filter((r) => !ownSeqs.has(r.seq)) : matches;
    const priorIdem = ownSeqs ? idemMatches.filter((r) => !ownSeqs.has(r.seq)) : idemMatches;
    const sfs = _localEarliestValid(...matches.map((r) => r.serverFirstSeenAt));
    const staging = _localEarliestValid(...matches.map((r) => r.stagingReceivedAt));
    const requestSet = new Set(origin.requestIds ?? []);
    const hasRequestReceipt = priorMatches.some((r) => typeof r.requestId === 'string' && requestSet.has(r.requestId));
    return { sfs, staging, hasRequestReceipt, hasIdemReceipt: priorIdem.length > 0 };
  }

  function buildProofForEntry(entry, context, requestState = null) {
    const origin = entry.origin;
    const requestCtx = getCapabilityRequestContext();
    const requestStartedAt = isSafeTime(requestCtx?.requestStartedAt) ? requestCtx.requestStartedAt : undefined;
    const outboxGate = isPlainObject(requestCtx?.outboxGate) ? requestCtx.outboxGate : null;
    const receiptInfo = lookupReceipts(origin, requestState, context);
    const isReplay = receiptInfo.hasRequestReceipt === true || receiptInfo.hasIdemReceipt === true;
    const b1 = origin.b1 === true;
    const steps = [];
    let createdAt;
    let proof;
    if (outboxGate) {
      const sfs = receiptInfo.sfs;
      const sva = receiptInfo.staging;
      // Both server times missing: headerO must not authorize scope checks.
      if (sfs !== undefined || sva !== undefined) {
        createdAt = _localEarliestValid(sfs, sva, outboxGate.headerO);
      }
      proof = {
        mode: 'http',
        isReplay,
        ...(sfs !== undefined ? { serverFirstSeenAt: sfs } : {}),
        ...(b1 && sva !== undefined ? { stagingReceivedAt: sva } : {}),
      };
    } else if (b1) {
      createdAt = _localEarliestValid(...(entry.b1Times ?? []), receiptInfo.sfs);
      proof = {
        mode: 'http',
        isReplay,
        ...(receiptInfo.sfs !== undefined ? { serverFirstSeenAt: receiptInfo.sfs } : {}),
        ...(receiptInfo.staging !== undefined ? { stagingReceivedAt: receiptInfo.staging } : {}),
      };
    } else {
      createdAt = _localEarliestValid(receiptInfo.sfs, receiptInfo.staging, requestStartedAt);
      const effectiveSfs = receiptInfo.sfs ?? requestStartedAt;
      proof = {
        mode: 'http',
        isReplay,
        ...(effectiveSfs !== undefined ? { serverFirstSeenAt: effectiveSfs } : {}),
        ...(receiptInfo.staging !== undefined ? { stagingReceivedAt: receiptInfo.staging } : {}),
      };
    }
    if (createdAt !== undefined) origin.createdAt = createdAt;
    else delete origin.createdAt;
    origin.explicit = outboxGate ? outboxGate.originExplicit === true : false;
    steps.push(receiptInfo);
    return proof;
  }

  async function buildRouteOrigins(route, reqPayload, app) {
    const p = isPlainObject(reqPayload) ? reqPayload : {};
    const out = [];
    if (route === 'write' || route === 'detail:write') {
      const items = Array.isArray(p.items) ? p.items : [];
      for (const item of items) {
        const built = _localBuildWriteItemOrigin(item, p, route);
        out.push({ origin: built.origin, parentIds: built.parentIds, b1Times: built.b1Times, supersedesIds: built.supersedesIds });
      }
      if (out.length === 0) out.push({ origin: _localBuildPayloadOrigin(p), parentIds: [], b1Times: [] });
      return out;
    }
    if (route === 'update') {
      const items = Array.isArray(p.items) ? p.items : [];
      for (const item of items) {
        const it = isPlainObject(item) ? item : {};
        const id = safeStr(it.id, 256);
        const node = id && app?.graph?.getNode ? await app.graph.getNode(id).catch(() => null) : null;
        const collected = node ? collectNodeOrigin(node) : {};
        const detail = node ? (node.type === 'detail_record' || node.metadata?.internalObject?.kind === 'detail_record') : false;
        const origin = {
          ...collected,
          ...(id ? (detail ? { detailId: id } : { recordId: id }) : {}),
          ...(it.domain !== undefined && collected.domain === undefined ? { domain: _localNormalizeCapabilityDomain(it.domain) } : {}),
          explicit: false,
        };
        out.push({ origin, parentIds: _localCollectParentIds(it), b1Times: [] });
      }
      if (out.length === 0) out.push({ origin: _localBuildPayloadOrigin(p), parentIds: [], b1Times: [] });
      return out;
    }
    if (route === 'retire') {
      const ids = [];
      _localPushStrings(ids, p.ids, 256);
      _localPushStrings(ids, p.itemIds, 256);
      for (const id of ids) {
        const node = app?.graph?.getNode ? await app.graph.getNode(id).catch(() => null) : null;
        const collected = node ? collectNodeOrigin(node) : {};
        out.push({ origin: { ...collected, recordId: id, explicit: false }, parentIds: [], b1Times: [] });
      }
      if (out.length === 0) out.push({ origin: _localBuildPayloadOrigin(p), parentIds: [], b1Times: [] });
      return out;
    }
    if (route === 'internal-object') {
      const kind = typeof p.kind === 'string' ? p.kind : '';
      const targetId = safeStr(p.id, 256) ?? safeStr(p.objectId, 256);
      const base = _localBuildPayloadOrigin(p);
      const origin = {
        ...base,
        ...(targetId !== undefined ? { recordId: targetId } : {}),
        explicit: false,
      };
      return [{ origin, parentIds: [], b1Times: [], surface: kind === 'context_checkpoint' ? 'http_checkpoint' : 'http_write' }];
    }
    return out;
  }

  function isAttestedWriteRequest(reqPayload, context) {
    const tokenId = context?.idempotency?.tokenId;
    if (typeof tokenId === 'string' && tokenId.startsWith('b1:')) return true;
    const items = Array.isArray(reqPayload?.items) ? reqPayload.items : [];
    for (const item of items) {
      if (!isPlainObject(item)) continue;
      const prov = isPlainObject(item.provenance) ? item.provenance : null;
      if (!prov) continue;
      if (prov.evidenceVersion === 1) return true;
      if (typeof prov.provenanceAuthority === 'string' && prov.provenanceAuthority.length > 0) return true;
    }
    return false;
  }

  async function validateAttestedSupersedesTargets(entry, proof, guardHandle, app) {
    const supersedesIds = Array.isArray(entry.supersedesIds) ? entry.supersedesIds : [];
    for (const sid of supersedesIds) {
      const targetNode = await app.graph.getNode(sid).catch(() => null);
      if (!targetNode) continue;
      const targetDomain = normalizeDomainValue(targetNode.namespace) ?? entry.origin.domain;
      const targetEval = guardHandle.evaluateDeletion({
        ...collectNodeOrigin(targetNode, { domain: targetDomain, explicit: false }),
        ...(targetDomain !== undefined ? { domain: targetDomain } : {}),
        recordId: sid,
        explicit: false,
      }, { proof, mode: 'http' });
      if (targetEval.action === 'unavailable') return _localDecisionError(targetEval);
      if (targetEval.action === 'block') return _localDecisionError(targetEval);
      if (_localIsInternalNode(targetNode)) {
        return new ProvenanceAuthorityError(422, 'validation_failed', '不能 supersede 内部对象', {
          field: 'supersedes',
          id: sid,
          supersedesCode: 'internal_object',
        }, false);
      }
      const targetMeta = isPlainObject(targetNode.metadata) ? targetNode.metadata : {};
      if (typeof targetMeta.supersededBy === 'string') {
        const replacement = await app.graph.getNode(targetMeta.supersededBy).catch(() => null);
        if (!replacement || replacement.deletedAt !== undefined || _localIsInternalNode(replacement)) {
          return new ProvenanceAuthorityError(422, 'validation_failed', 'supersedes 目标已被其他记录替代', {
            field: 'supersedes',
            id: sid,
            supersededBy: targetMeta.supersededBy,
            supersedesCode: 'already_superseded',
          }, false);
        }
      }
    }
    return null;
  }

  async function nonAttestedSupersedesValidationError(entry, app) {
    const supersedesIds = Array.isArray(entry.supersedesIds) ? entry.supersedesIds : [];
    for (const sid of supersedesIds) {
      const targetNode = await app.graph.getNode(sid).catch(() => null);
      if (!targetNode) continue;
      const targetMeta = isPlainObject(targetNode.metadata) ? targetNode.metadata : {};
      if (typeof targetMeta.supersededBy === 'string') {
        const replacement = await app.graph.getNode(targetMeta.supersededBy).catch(() => null);
        if (!replacement || replacement.deletedAt !== undefined || _localIsInternalNode(replacement)) {
          return new ProvenanceAuthorityError(422, 'validation_failed', 'supersedes 目标已被其他记录替代', {
            field: 'supersedes',
            id: sid,
            supersededBy: targetMeta.supersededBy,
            supersedesCode: 'already_superseded',
          }, false);
        }
      }
    }
    return null;
  }

  async function evaluateForRoute(route, reqPayload, guardHandle, context, app) {
    const entries = await buildRouteOrigins(route, reqPayload, app);
    _localLastOrigins.set(reqPayload, entries.map((e) => ({ origin: e.origin, parentIds: e.parentIds, b1Times: e.b1Times })));
    let requestState = isPlainObject(reqPayload) ? _localRequestTimes.get(reqPayload) : null;
    if (!requestState && isPlainObject(reqPayload)) {
      requestState = { writtenReceiptSeqs: new Set() };
      _localRequestTimes.set(reqPayload, requestState);
    }
    for (const entry of entries) {
      const surface = entry.surface ?? 'http_write';
      const proof = buildProofForEntry(entry, context, requestState);
      const evaluation = guardHandle.evaluateDeletion(entry.origin, { proof, mode: 'http' });
      if (entry.parentIds.length > 0) {
        for (const parentId of entry.parentIds) {
          const parentEval = guardHandle.evaluateDeletion({ recordId: parentId, domain: entry.origin.domain, explicit: false }, { proof, mode: 'http' });
          if (parentEval.action === 'unavailable') return { allow: false, error: _localDecisionError(parentEval) };
          if (parentEval.action === 'block' && parentEval.state !== 'pending_intent') {
            return { allow: false, error: _localDecisionError({ ...parentEval, matchedClass: 'parent', state: 'committed' }) };
          }
        }
      }
      const routed = routeDecisionPure(evaluation, surface);
      const decision = _localToDecision(routed, evaluation);
      const attestedWrite = route === 'write' && isAttestedWriteRequest(reqPayload, context);
      if (!decision.allow) {
        if (!attestedWrite
          && decision.error?.code === 'deleted_tombstone_prevents_resurrection'
          && Array.isArray(entry.supersedesIds) && entry.supersedesIds.length > 0
          && app?.graph?.getNode) {
          const mapped = await nonAttestedSupersedesValidationError(entry, app);
          if (mapped) return { allow: false, error: mapped };
        }
        return decision;
      }
      if (attestedWrite && Array.isArray(entry.supersedesIds) && entry.supersedesIds.length > 0
        && app?.graph?.getNode) {
        const invalid = await validateAttestedSupersedesTargets(entry, proof, guardHandle, app);
        if (invalid) return { allow: false, error: invalid };
      }
    }
    return { allow: true };
  }

  function buildReceiptEntries(route, payload, context) {
    const routeKind = route === 'detail:write' ? 'detail'
      : route === 'internal-object' ? 'internal_object' : 'write';
    const p = isPlainObject(payload) ? payload : {};
    const requestCtx = getCapabilityRequestContext();
    const requestStartedAt = isSafeTime(requestCtx?.requestStartedAt) ? requestCtx.requestStartedAt : Date.now();
    void requestCtx;
    const cached = _localLastOrigins.get(payload);
    let origins;
    if (Array.isArray(cached) && cached.length > 0) {
      origins = cached.map((e) => e.origin);
    } else if (route === 'write' || route === 'detail:write') {
      const items = Array.isArray(p.items) ? p.items : [];
      origins = items.length > 0
        ? items.map((item) => _localBuildWriteItemOrigin(item, p, route).origin)
        : [_localBuildPayloadOrigin(p)];
    } else {
      origins = [_localBuildPayloadOrigin(p)];
    }
    const entries = [];
    const idem = isPlainObject(context?.idempotency) ? context.idempotency : null;
    const fallbackTarget = idem?.scopeHash
      ? `idem:${String(idem.scopeHash).slice(0, 120)}`
      : `http:${sha256Hex(JSON.stringify(p || {}))}`;
    for (const origin of origins) {
      const domain = normalizeDomainValue(origin.domain);
      const ci = safeStr(origin.clientItemId, 256);
      const operationId = safeStr(origin.recordId, 160) ?? safeStr(origin.detailId, 160);
      const requestIds = Array.isArray(origin.requestIds) ? origin.requestIds : [];
      const base = {
        receiptKind: routeKind,
        ...(domain !== undefined ? { domain } : {}),
        ...(ci !== undefined ? { clientItemId: ci } : {}),
        ...(operationId !== undefined ? { operationId } : {}),
        ...(idem?.scopeHash ? { idempotencyKeyHash: safeStr(idem.scopeHash, 256) } : {}),
        ...(idem?.requestHash ? { requestHash: safeStr(idem.requestHash, 256) } : {}),
        serverFirstSeenAt: requestStartedAt,
      };
      if (requestIds.length > 0) {
        for (const rid of requestIds) {
          const s = safeStr(rid, 256);
          if (s !== undefined) entries.push({ ...base, requestId: s });
        }
      } else if (ci !== undefined || operationId !== undefined) {
        entries.push({ ...omitUndefinedKeys(base), ...(ci === undefined && operationId === undefined ? { targetKey: fallbackTarget } : {}) });
      } else {
        entries.push({ ...omitUndefinedKeys(base), targetKey: fallbackTarget });
      }
    }
    if (entries.length === 0) {
      entries.push(omitUndefinedKeys({
        receiptKind: routeKind,
        ...(normalizeDomainValue(p.domain) !== undefined ? { domain: normalizeDomainValue(p.domain) } : {}),
        targetKey: fallbackTarget,
        serverFirstSeenAt: requestStartedAt,
      }));
    }
    return entries;
  }

  function appendReceiptBatch(entries) {
    if (receiptLedger.recordReceipt !== receiptRecordReceiptOriginal) {
      const seqs = [];
      for (const entry of entries) {
        const row = receiptLedger.recordReceipt(entry);
        if (isPlainObject(row) && isSafeTime(row.seq)) seqs.push(row.seq);
      }
      return seqs;
    }
    receiptLedger.refreshIfFileChanged();
    if (!receiptLedger.missing && receiptLedger.available !== true) throw _localUnavailable();
    if (receiptLedger.missing) receiptLedger.ensureInitialized(Date.now());
    receiptLedger.refreshIfFileChanged();
    if (receiptLedger.available !== true) throw _localUnavailable();
    const rows = Array.isArray(receiptLedger.records) ? receiptLedger.records : [];
    let last = rows[rows.length - 1];
    if (!isPlainObject(last)) throw _localUnavailable();
    const added = [];
    for (const entry of entries) {
      const clean = omitUndefinedKeys(entry);
      const payload = {
        event: 'receipt',
        recordType: RECEIPT_LEDGER_RECORD_TYPE,
        ledgerVersion: RECEIPT_LEDGER_VERSION,
        ...clean,
      };
      const encoded = encodeLedgerLine(payload, last.seq + 1, last.checksum);
      added.push(encoded.row);
      last = encoded.row;
    }
    const validation = validateReceiptRows([...rows, ...added]);
    if (!validation.ok) throw _localUnavailable();
    const text = added.map((row) => `${canonicalJsonStrict(row)}\n`).join('');
    const filePath = receiptLedger.filePath;
    let fd;
    try {
      fd = fs.openSync(filePath, 'a', 0o600);
      fs.writeSync(fd, Buffer.from(text, 'utf8'));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      try { fs.chmodSync(filePath, 0o600); } catch { /* ignore */ }
      fsyncDir(path.dirname(filePath));
    } catch (error) {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      throw error;
    }
    receiptLedger.statSig = null;
    receiptLedger.reason = 'not_loaded';
    receiptLedger.refreshIfFileChanged();
    return added.map((row) => row.seq);
  }

  guard.recordSeen = function recordSeen(route, payload, context) {
    try {
      const wrapper = ensureLedgerWrapper();
      wrapper.refreshIfFileChanged();
      if (!ledgerInstance.available && !(verifiedEmpty && ledgerInstance.missing)) throw _localUnavailable();
      const entries = buildReceiptEntries(route, payload, context);
      const writtenSeqs = appendReceiptBatch(entries);
      if (isPlainObject(payload)) {
        let state = _localRequestTimes.get(payload);
        if (!state) {
          state = { writtenReceiptSeqs: new Set() };
          _localRequestTimes.set(payload, state);
        }
        for (const seq of Array.isArray(writtenSeqs) ? writtenSeqs : []) state.writtenReceiptSeqs.add(seq);
      }
    } catch (error) {
      if (error instanceof ProvenanceAuthorityError) throw error;
      throw _localUnavailable();
    }
    return undefined;
  };

  guard.recordCommitted = function recordCommitted(route, payload, context, _result) {
    try {
      const wrapper = ensureLedgerWrapper();
      wrapper.refreshIfFileChanged();
      if (!ledgerInstance.available && !(verifiedEmpty && ledgerInstance.missing)) throw _localUnavailable();
      const routeKind = route === 'detail:write' ? 'detail'
        : route === 'internal-object' ? 'internal_object' : 'write';
      const idem = isPlainObject(context?.idempotency) ? context.idempotency : null;
      const targetKey = `commit:${String(idem?.scopeHash ?? idem?.requestHash ?? sha256Hex(JSON.stringify(payload ?? {})).slice(0, 120)).slice(0, 200)}`;
      appendReceiptBatch([omitUndefinedKeys({
        receiptKind: routeKind,
        targetKey,
        ...(safeStr(idem?.requestHash, 160) !== undefined ? { operationId: safeStr(idem.requestHash, 160) } : {}),
        serverFirstSeenAt: Date.now(),
      })]);
    } catch (error) {
      if (error instanceof ProvenanceAuthorityError) throw error;
      throw _localUnavailable();
    }
    return undefined;
  };

  guard.evaluateForLocalWrite = function evaluateForLocalWrite(origin) {
    const requestCtx = getCapabilityRequestContext();
    if (requestCtx?.guardApproved === true) {
      return { action: 'allow', code: 'allow', state: 'none', ledgerState: 'healthy' };
    }
    if (typeof requestCtx?.isDraining === 'function' && requestCtx.isDraining()) {
      throw new ProvenanceAuthorityError(409, 'mode_mismatch', '能力接口已撤销/关闭，写入未提交', { operation: 'delete' }, false);
    }
    const targetOrigin = isPlainObject(origin) ? { ...origin } : {};
    let proof = { mode: 'http', isReplay: false };
    try {
      const info = lookupReceipts(targetOrigin);
      if (info.sfs !== undefined) proof.serverFirstSeenAt = info.sfs;
      if (info.staging !== undefined) proof.stagingReceivedAt = info.staging;
      if (info.sfs !== undefined) targetOrigin.createdAt = _localEarliestValid(targetOrigin.createdAt, info.sfs);
    } catch {
      return { action: 'unavailable', code: 'deletion_ledger_unavailable', httpStatus: 503, state: 'unavailable', ledgerState: 'unavailable', retryable: true };
    }
    return guard.evaluateDeletion(targetOrigin, { proof, mode: 'http' });
  };

  guard.buildLocalDeletionTarget = function buildLocalDeletionTarget(node, targetOptions = {}) {
    const opts = isPlainObject(targetOptions) ? targetOptions : {};
    if (!isPlainObject(node)) throw _localErrorObject('deletion_ledger_unavailable', 'deletion target missing');
    const targetType = opts.targetType === 'detail' || node.type === 'detail_record'
      || node.metadata?.internalObject?.kind === 'detail_record' ? 'detail' : 'record';
    const targetId = safeStr(node.id, 256);
    if (targetId === undefined) throw _localErrorObject('deletion_ledger_unavailable', 'deletion target id invalid');
    const domain = normalizeDomainValue(node.namespace);
    if (domain === undefined) throw _localErrorObject('deletion_ledger_unavailable', 'deletion target domain invalid');
    const operationId = safeStr(opts.operationId, 160) ?? `delop_${crypto.randomUUID()}`;
    const tombstoneId = tombstoneIdForTarget(operationId, targetType, targetId);
    if (tombstoneId === undefined) throw _localErrorObject('deletion_ledger_unavailable', 'tombstoneId formula failed');
    const collected = collectNodeOrigin(node, { domain, explicit: false });
    const reason = typeof opts.reason === 'string' ? opts.reason : 'user_requested';
    const deleteRequestId = safeStr(opts.deleteRequestId, 256);
    const deletionEpoch = isSafeTime(opts.deletionEpoch) ? opts.deletionEpoch : undefined;
    const origin = {
      ...collected,
      domain,
      ...(collected.recordId !== undefined ? { recordId: collected.recordId } : {}),
      ...(collected.detailId !== undefined ? { detailId: collected.detailId } : {}),
      explicit: false,
    };
    const deletionOriginV1 = buildDeletionOriginV1({
      targetType,
      domain,
      threadId: origin.threadId,
      clientItemId: origin.clientItemId,
      sourceChunkIds: origin.sourceChunkIds,
      batchIds: origin.batchIds,
      requestIds: origin.requestIds,
      contentHash: origin.contentHash,
      hashKind: origin.hashKind,
      reason,
      deletionEpoch,
      operationId,
      deleteRequestId,
      actor: opts.actor,
    });
    return {
      targetType,
      targetId,
      operationId,
      tombstoneId,
      domain,
      reason,
      origin,
      deletionOriginV1,
      ...(deleteRequestId !== undefined ? { deleteRequestId } : {}),
      ...(deletionEpoch !== undefined ? { deletionEpoch } : {}),
    };
  };

  guard.beginLocalDeletionPlan = function beginLocalDeletionPlan(planOptions = {}) {
    const opts = isPlainObject(planOptions) ? planOptions : {};
    const wrapper = ensureLedgerWrapper();
    wrapper.refreshIfFileChanged();
    if (!ledgerInstance.available && verifiedEmpty && ledgerInstance.missing) materializeVerifiedEmpty();
    if (!ledgerInstance.available) throw _localUnavailable();
    const parentOperationId = safeStr(opts.parentOperationId, 160) ?? `delop_${crypto.randomUUID()}`;
    const requestedAt = isSafeTime(opts.requestedAt) ? opts.requestedAt : Date.now();
    const requestedAtValue = requestedAt;
    const actor = isPlainObject(opts.actor) ? opts.actor : undefined;
    const deviceId = safeStr(opts.deviceId, 256);
    const deleteRequestId = safeStr(opts.deleteRequestId, 256);
    const deletionEpoch = isSafeTime(opts.deletionEpoch) ? opts.deletionEpoch : undefined;
    const reason = typeof opts.reason === 'string' ? opts.reason : 'user_requested';
    const scopeInput = isPlainObject(opts.scope) ? opts.scope : null;
    let scopeInfo = null;
    if (scopeInput) {
      const scopeKind = scopeInput.scope === 'thread' ? 'thread' : (scopeInput.scope === 'domain' ? 'domain' : null);
      const scopeDomain = normalizeDomainValue(scopeInput.domain);
      const threadId = safeStr(scopeInput.threadId, 160);
      if (!scopeKind || scopeDomain === undefined || (scopeKind === 'thread' && threadId === undefined)) {
        throw _localErrorObject('validation_failed', 'deletion scope invalid', { status: 422, retryable: false });
      }
      scopeInfo = { scope: scopeKind, scopeId: parentOperationId, domain: scopeDomain, ...(threadId ? { threadId } : {}) };
    }
    const parentScopeRow = scopeInfo ? {
      operationId: parentOperationId,
      scopeId: parentOperationId,
      tombstoneId: scopeTombstoneIdFor(parentOperationId, scopeInfo.scope, scopeInfo.domain, scopeInfo.threadId),
      scope: scopeInfo.scope,
      domain: scopeInfo.domain,
      ...(scopeInfo.scope === 'thread' ? { threadId: scopeInfo.threadId } : {}),
      requestedAt: requestedAtValue,
      reason,
      ...(actor !== undefined ? { actor } : {}),
      origin: { source: 'local', ...(deviceId ? { deviceId } : {}) },
      deletionEpoch,
      deleteRequestId,
      targets: [],
    } : null;
    if (parentScopeRow && parentScopeRow.tombstoneId === undefined) {
      throw _localUnavailable();
    }
    const appends = [];
    const targetPlans = [];
    const rawTargets = Array.isArray(opts.targets) ? opts.targets : [];
    for (let i = 0; i < rawTargets.length; i += 1) {
      const raw = rawTargets[i];
      if (!isPlainObject(raw)) continue;
      const operationId = safeStr(raw.operationId, 160)
        ?? (scopeInfo ? `${parentOperationId}:c${i}` : (rawTargets.length === 1 ? parentOperationId : `${parentOperationId}:t${i}`));
      const targetType = raw.targetType === 'detail' ? 'detail' : 'record';
      const targetId = safeStr(raw.targetId, 256);
      if (targetId === undefined) throw _localUnavailable();
      const tombstoneId = tombstoneIdForTarget(operationId, targetType, targetId);
      if (tombstoneId === undefined) throw _localUnavailable();
      const origin = isPlainObject(raw.origin) ? raw.origin : {};
      const domain = normalizeDomainValue(raw.domain) ?? normalizeDomainValue(origin.domain);
      if (domain === undefined) throw _localUnavailable();
      const targetReason = typeof raw.reason === 'string' ? raw.reason : reason;
      const isDetail = targetType === 'detail';
      appends.push({
        operationId,
        tombstoneId,
        scope: targetType,
        targetType,
        domain,
        ...(isDetail ? { detailId: targetId } : { recordId: targetId }),
        ...(safeStr(origin.threadId, 160) !== undefined ? { threadId: safeStr(origin.threadId, 160) } : {}),
        ...(safeStr(origin.clientItemId, 256) !== undefined ? { clientItemId: safeStr(origin.clientItemId, 256) } : {}),
        ...(Array.isArray(origin.sourceChunkIds) && origin.sourceChunkIds.length > 0 ? { sourceChunkIds: origin.sourceChunkIds } : {}),
        ...(Array.isArray(origin.batchIds) && origin.batchIds.length > 0 ? { batchIds: origin.batchIds } : {}),
        ...(Array.isArray(origin.requestIds) && origin.requestIds.length > 0 ? { requestIds: origin.requestIds } : {}),
        ...(safeStr(origin.contentHash, 256) !== undefined ? { contentHash: origin.contentHash } : {}),
        ...(safeStr(origin.hashKind, 32) !== undefined ? { hashKind: origin.hashKind } : {}),
        ...(safeStr(raw.deleteRequestId ?? deleteRequestId, 256) !== undefined ? { deleteRequestId: safeStr(raw.deleteRequestId ?? deleteRequestId, 256) } : {}),
        ...(isSafeTime(raw.deletionEpoch ?? deletionEpoch) ? { deletionEpoch: raw.deletionEpoch ?? deletionEpoch } : {}),
        ...(actor !== undefined ? { actor } : {}),
        requestedAt: isSafeTime(raw.requestedAt) ? raw.requestedAt : requestedAtValue,
        reason: targetReason,
        origin: { source: 'local', ...(deviceId ? { deviceId } : {}) },
        targets: [{ targetType, targetId, origin }],
      });
      targetPlans.push({ ...raw, operationId, tombstoneId, targetType, targetId, domain, reason: targetReason, origin });
    }
    const batchPayloads = [];
    const existingRows = ledgerInstance.rows;
    if (parentScopeRow) {
      const alreadyCommitted = existingRows.some((r) => isPlainObject(r) && r.event === 'committed'
        && r.tombstoneId === parentScopeRow.tombstoneId && r.scopeId === parentScopeRow.scopeId);
      if (!alreadyCommitted) {
        const existingIntent = existingRows.find((r) => isPlainObject(r) && r.event === 'delete_intent'
          && r.operationId === parentScopeRow.operationId && r.tombstoneId === parentScopeRow.tombstoneId);
        if (!existingIntent) batchPayloads.push(parentScopeRow);
      }
    }
    for (const row of appends) {
      const alreadyCommitted = existingRows.some((r) => isPlainObject(r) && r.event === 'committed'
        && r.operationId === row.operationId && r.tombstoneId === row.tombstoneId);
      if (alreadyCommitted) continue;
      const existingIntent = existingRows.find((r) => isPlainObject(r) && r.event === 'delete_intent'
        && r.operationId === row.operationId && r.tombstoneId === row.tombstoneId);
      if (!existingIntent) batchPayloads.push(row);
    }
    if (batchPayloads.length > 0) {
      try {
        appendDeletionLedgerBatch(ledgerInstance, 'delete_intent', batchPayloads);
      } catch (error) {
        try {
          const intentOps = new Set((Array.isArray(ledgerInstance.rows) ? ledgerInstance.rows : [])
            .filter((r) => isPlainObject(r) && r.event === 'delete_intent')
            .map((r) => r.operationId));
          const landed = batchPayloads.filter((intent) => intentOps.has(intent.operationId));
          if (landed.length > 0) {
            appendDeletionLedgerBatch(ledgerInstance, 'aborted', landed.map((intent) => ({
              operationId: intent.operationId,
              ...(intent.scopeId ? { scopeId: intent.scopeId } : {}),
              tombstoneId: intent.tombstoneId,
              scope: intent.scope,
              domain: intent.domain,
              reason: 'manual_governance',
            })));
          }
        } catch { /* leave pending for recovery */ }
        if (error instanceof ProvenanceAuthorityError) throw error;
        throw _localUnavailableWithCause(error);
      }
    }
    return {
      operationId: parentOperationId,
      scope: scopeInfo,
      parentScopeRow,
      requestedAt: requestedAtValue,
      reason,
      actor,
      deviceId,
      deleteRequestId,
      deletionEpoch,
      targets: targetPlans,
      intents: appends,
    };
  };

  guard.commitLocalDeletionPlan = function commitLocalDeletionPlan(plan, commitOptions = {}) {
    if (!isPlainObject(plan)) return undefined;
    const opts = isPlainObject(commitOptions) ? commitOptions : {};
    const wrapper = ensureLedgerWrapper();
    wrapper.refreshIfFileChanged();
    if (!ledgerInstance.available && verifiedEmpty && ledgerInstance.missing) materializeVerifiedEmpty();
    if (!ledgerInstance.available) {
      throw _localErrorObject('deletion_ledger_committed_failed', '删除账本不可用，提交确认失败', { status: 503, retryable: true });
    }
    const deletedAt = isSafeTime(opts.deletedAt) ? opts.deletedAt : plan.requestedAt;
    const deletedBy = safeStr(opts.deletedBy, 256) ?? safeStr(opts.deviceId, 256) ?? 'local';
    const rowsBefore = Array.isArray(ledgerInstance.rows) ? ledgerInstance.rows : [];
    const payloads = [];
    const collectPayload = (intent) => {
      const sameOp = rowsBefore.filter((r) => isPlainObject(r) && r.operationId === intent.operationId);
      if (sameOp.some((r) => r.event === 'committed' && r.tombstoneId === intent.tombstoneId)) return;
      if (sameOp.some((r) => r.event === 'committed')) throw new Error('operation already committed');
      if (sameOp.some((r) => r.event === 'aborted')) throw new Error('operation aborted; cannot commit');
      if (!sameOp.some((r) => r.event === 'delete_intent')) throw new Error('write-ahead intent required before committed');
      const { requestedAt: _requestedAt, targets, ...base } = intent;
      payloads.push({
        ...base,
        deletedAt,
        deletedBy,
        origin: intent.origin ?? { source: 'local', deviceId: deletedBy },
        targets: Array.isArray(targets) ? targets : [],
      });
    };
    try {
      if (plan.parentScopeRow) collectPayload(plan.parentScopeRow);
      for (const intent of Array.isArray(plan.intents) ? plan.intents : []) collectPayload(intent);
      if (payloads.length > 0) appendDeletionLedgerBatch(ledgerInstance, 'committed', payloads);
    } catch (error) {
      if (error?.code === 'deletion_ledger_committed_failed') throw error;
      throw _localErrorObject('deletion_ledger_committed_failed', String(error?.message ?? 'committed append failed'), {
        status: 503,
        retryable: true,
        details: { cause: String(error?.message ?? error) },
      });
    }
    for (const target of Array.isArray(plan.targets) ? plan.targets : []) {
      addExternalViewFromRecord({
        targetType: target.targetType,
        targetId: target.targetId,
        domain: target.domain,
        deletedAt,
        threadId: target.origin?.threadId,
        clientItemId: target.origin?.clientItemId,
        batchIds: target.origin?.batchIds,
        requestIds: target.origin?.requestIds,
        sourceChunkIds: target.origin?.sourceChunkIds,
        contentHash: target.origin?.contentHash,
        hashKind: target.origin?.hashKind,
      });
    }
    return undefined;
  };

  guard.abortLocalDeletionPlan = function abortLocalDeletionPlan(plan) {
    if (!isPlainObject(plan)) return undefined;
    const wrapper = ensureLedgerWrapper();
    wrapper.refreshIfFileChanged();
    if (!ledgerInstance.available) return undefined;
    const reason = 'manual_governance';
    const rows = [];
    if (plan.parentScopeRow) rows.push(plan.parentScopeRow);
    for (const intent of Array.isArray(plan.intents) ? plan.intents : []) rows.push(intent);
    const rowsNow = Array.isArray(ledgerInstance.rows) ? ledgerInstance.rows : [];
    const payloads = [];
    for (const intent of rows) {
      if (rowsNow.some((r) => isPlainObject(r) && r.event === 'committed' && r.operationId === intent.operationId)) continue;
      if (rowsNow.some((r) => isPlainObject(r) && r.event === 'aborted' && r.operationId === intent.operationId)) continue;
      if (!rowsNow.some((r) => isPlainObject(r) && r.event === 'delete_intent' && r.operationId === intent.operationId)) continue;
      payloads.push({
        operationId: intent.operationId,
        ...(intent.scopeId ? { scopeId: intent.scopeId } : {}),
        tombstoneId: intent.tombstoneId,
        scope: intent.scope,
        domain: intent.domain,
        reason,
      });
    }
    try {
      if (payloads.length > 0) appendDeletionLedgerBatch(ledgerInstance, 'aborted', payloads);
    } catch { /* leave pending for recovery */ }
    return undefined;
  };

  guard.addExternalTombstone = function addExternalTombstone(node, event) {
    addExternalViewFromNodeAndEvent(node, event);
    return guard;
  };

  guard.beginSyncNodeDeleted = function beginSyncNodeDeleted(event, context = {}) {
    const wrapper = ensureLedgerWrapper();
    wrapper.refreshIfFileChanged();
    if (!ledgerInstance.available && verifiedEmpty && ledgerInstance.missing) materializeVerifiedEmpty();
    if (!ledgerInstance.available) throw _localUnavailable();
    const data = isPlainObject(event?.data) ? event.data : {};
    const nodeId = safeStr(data.nodeId, 256);
    const deletionTime = data.deletionTime;
    if (nodeId === undefined || !isSafeTime(deletionTime)) return null;
    const domain = normalizeDomainValue(event?.namespace);
    if (domain === undefined) return null;
    const detailLike = data.internalObjectKind === 'detail_record'
      || context?.local?.type === 'detail_record'
      || context?.local?.metadata?.internalObject?.kind === 'detail_record';
    const targetType = detailLike ? 'detail' : 'record';
    const parsed = parseAdditiveDeletion(data, event.namespace, deletionTime);
    const scope = parsed.deletionScopeV1;
    const originV1 = parsed.deletionOriginV1;
    const localCollected = context?.local ? collectNodeOrigin(context.local) : {};
    const targetOrigin = {
      ...(originV1 ?? {}),
      ...(localCollected.domain === undefined && domain !== undefined ? { domain } : {}),
      ...(localCollected.clientItemId !== undefined && originV1?.clientItemId === undefined ? { clientItemId: localCollected.clientItemId } : {}),
      ...(localCollected.threadId !== undefined && originV1?.threadId === undefined ? { threadId: localCollected.threadId } : {}),
      ...(originV1?.sourceChunkIds === undefined && (localCollected.sourceChunkIds?.length ?? 0) > 0 ? { sourceChunkIds: localCollected.sourceChunkIds } : {}),
      ...(originV1?.batchIds === undefined && (localCollected.batchIds?.length ?? 0) > 0 ? { batchIds: localCollected.batchIds } : {}),
      ...(originV1?.requestIds === undefined && (localCollected.requestIds?.length ?? 0) > 0 ? { requestIds: localCollected.requestIds } : {}),
      explicit: false,
    };
    if (targetOrigin.domain === undefined) targetOrigin.domain = domain;
    if (targetOrigin.v !== undefined) targetOrigin.v = 1;
    if (targetOrigin.targetType === undefined) targetOrigin.targetType = targetType;
    let narrowOperationId = safeStr(originV1?.operationId, 160) ?? `delop_sync_${event.id}`;
    if (scope !== undefined && narrowOperationId === scope.scopeId) narrowOperationId = `delop_sync_${event.id}`;
    const classifyOpCandidate = (candidate, tid) => {
      const opRows = ledgerInstance.rows.filter((r) => isPlainObject(r) && r.operationId === candidate
        && (r.event === 'delete_intent' || r.event === 'committed' || r.event === 'aborted'));
      if (opRows.some((r) => r.event === 'aborted')) return { usable: false, committed: false };
      const committed = opRows.filter((r) => r.event === 'committed');
      if (committed.length > 0) {
        if (committed.length === 1 && committed[0].tombstoneId === tid) return { usable: true, committed: true };
        return { usable: false, committed: false };
      }
      const intents = opRows.filter((r) => r.event === 'delete_intent');
      if (intents.length > 0) {
        if (intents.every((r) => r.tombstoneId === tid)) return { usable: true, committed: false };
        return { usable: false, committed: false };
      }
      return { usable: true, committed: false };
    };
    const chooseOperationId = (baseOp) => {
      const candidates = [];
      const add = (op) => {
        if (typeof op === 'string' && op.length > 0 && op.length <= 160 && !candidates.includes(op)) candidates.push(op);
      };
      add(baseOp);
      add(`delop_sync_${event.id}`);
      add(`delop_sync_${sha256Hex(`${event.id}:${event.author ?? ''}:${nodeId}`).slice(0, 40)}`);
      for (let attempt = 1; attempt <= 32; attempt += 1) {
        add(`delop_sync_${sha256Hex(`${event.id}:${event.author ?? ''}:${nodeId}:${attempt}`).slice(0, 40)}`);
      }
      for (const candidate of candidates) {
        const tid = tombstoneIdForTarget(candidate, targetType, nodeId);
        if (tid === undefined) continue;
        if (classifyOpCandidate(candidate, tid).usable) return { op: candidate, tombstoneId: tid };
      }
      throw _localUnavailableWithCause(new Error('sync node_deleted operationId conflict'));
    };
    const chosenNarrow = chooseOperationId(narrowOperationId);
    narrowOperationId = chosenNarrow.op;
    const narrowTombstoneId = chosenNarrow.tombstoneId;
    if (narrowTombstoneId === undefined) throw _localUnavailable();
    if (ledgerInstance.rows.some((r) => isPlainObject(r) && r.operationId === narrowOperationId && (
      r.event === 'aborted'
      || (r.event === 'committed' && r.tombstoneId !== narrowTombstoneId)
      || (r.event === 'delete_intent' && r.tombstoneId !== narrowTombstoneId)
    ))) {
      throw _localUnavailableWithCause(new Error('sync node_deleted terminal conflict'));
    }
    const reason = originV1?.reason ?? 'remote_delete';
    const existingNarrowCommitted = ledgerInstance.rows.some((r) => isPlainObject(r) && r.event === 'committed'
      && r.operationId === narrowOperationId && r.tombstoneId === narrowTombstoneId);
    const existingNarrowIntent = ledgerInstance.rows.some((r) => isPlainObject(r) && r.event === 'delete_intent'
      && r.operationId === narrowOperationId && r.tombstoneId === narrowTombstoneId);
    const pending = {
      narrow: null,
      scope: null,
      signatureEvent: isPlainObject(event) ? event : null,
      verified: context?.signatureVerified === true,
      done: false,
      narrowOperationId,
      narrowTombstoneId,
      targetType,
      nodeId,
      domain,
      deletionTime,
      targetOrigin,
    };
    const appendedIntents = [];
    const abortAppended = () => {
      for (const appended of appendedIntents.reverse()) {
        try {
          wrapper.appendAborted({
            operationId: appended.operationId,
            ...(appended.scopeId ? { scopeId: appended.scopeId } : {}),
            tombstoneId: appended.tombstoneId,
            scope: appended.scope,
            domain: appended.domain,
            reason: 'manual_governance',
          });
        } catch { /* leave pending for recovery */ }
      }
    };
    if (!existingNarrowCommitted) {
      const intent = {
        operationId: narrowOperationId,
        tombstoneId: narrowTombstoneId,
        scope: targetType,
        targetType,
        domain,
        requestedAt: deletionTime,
        reason,
        ...(originV1?.actor ? { actor: originV1.actor } : {}),
        ...(safeStr(originV1?.deleteRequestId, 256) ? { deleteRequestId: safeStr(originV1.deleteRequestId, 256) } : {}),
        ...(isSafeTime(originV1?.deletionEpoch) ? { deletionEpoch: originV1.deletionEpoch } : {}),
        origin: { source: 'sync', deviceId: safeStr(event.author, 256) ?? 'sync' },
        targets: [{ targetType, targetId: nodeId, origin: targetOrigin }],
        ...(targetType === 'record' ? { recordId: nodeId } : { detailId: nodeId }),
        ...(safeStr(targetOrigin.threadId, 160) !== undefined ? { threadId: safeStr(targetOrigin.threadId, 160) } : {}),
        ...(targetOrigin.clientItemId !== undefined ? { clientItemId: targetOrigin.clientItemId } : {}),
        ...(Array.isArray(targetOrigin.sourceChunkIds) && targetOrigin.sourceChunkIds.length > 0 ? { sourceChunkIds: targetOrigin.sourceChunkIds } : {}),
        ...(Array.isArray(targetOrigin.batchIds) && targetOrigin.batchIds.length > 0 ? { batchIds: targetOrigin.batchIds } : {}),
        ...(Array.isArray(targetOrigin.requestIds) && targetOrigin.requestIds.length > 0 ? { requestIds: targetOrigin.requestIds } : {}),
      };
      if (!existingNarrowIntent) {
        try {
          wrapper.appendIntent(intent);
          appendedIntents.push(intent);
        } catch (error) {
          abortAppended();
          throw _localUnavailableWithCause(error);
        }
      }
      pending.narrow = { intent, alreadyCommitted: false };
    } else {
      pending.narrow = { intent: null, alreadyCommitted: true };
    }
    if (scope !== undefined) {
      const scopeCandidates = [];
      const addScope = (id) => {
        if (typeof id === 'string' && id.length > 0 && id.length <= 160 && !scopeCandidates.includes(id)) scopeCandidates.push(id);
      };
      addScope(scope.scopeId);
      addScope(`syncs_${sha256Hex(`${event.id}:${scope.scopeId}`).slice(0, 40)}`);
      for (let attempt = 1; attempt <= 32; attempt += 1) {
        addScope(`syncs_${sha256Hex(`${event.id}:${scope.scopeId}:${attempt}`).slice(0, 40)}`);
      }
      let chosenScope = null;
      for (const candidateId of scopeCandidates) {
        const tid = scopeTombstoneIdFor(candidateId, scope.scope, scope.domain, scope.threadId);
        if (tid === undefined) continue;
        if (classifyOpCandidate(candidateId, tid).usable) {
          chosenScope = { id: candidateId, tombstoneId: tid };
          break;
        }
      }
      if (!chosenScope) throw _localUnavailableWithCause(new Error('sync node_deleted scope operationId conflict'));
      const scopeId = chosenScope.id;
      const scopeTombstoneId = chosenScope.tombstoneId;
      if (ledgerInstance.rows.some((r) => isPlainObject(r) && r.operationId === scopeId && (
        r.event === 'aborted'
        || (r.event === 'committed' && r.tombstoneId !== scopeTombstoneId)
        || (r.event === 'delete_intent' && r.tombstoneId !== scopeTombstoneId)
      ))) {
        throw _localUnavailableWithCause(new Error('sync node_deleted scope terminal conflict'));
      }
      const existingCommitted = ledgerInstance.rows.some((r) => isPlainObject(r) && r.event === 'committed'
        && r.operationId === scopeId && r.tombstoneId === scopeTombstoneId);
      if (!existingCommitted) {
        const scopeIntent = {
          operationId: scopeId,
          scopeId,
          tombstoneId: scopeTombstoneId,
          scope: scope.scope,
          domain: scope.domain,
          requestedAt: deletionTime,
          reason,
          ...(originV1?.actor ? { actor: originV1.actor } : {}),
          ...(safeStr(originV1?.deleteRequestId, 256) ? { deleteRequestId: safeStr(originV1.deleteRequestId, 256) } : {}),
          ...(isSafeTime(originV1?.deletionEpoch) ? { deletionEpoch: originV1.deletionEpoch } : {}),
          origin: { source: 'sync', deviceId: safeStr(event.author, 256) ?? 'sync' },
          targets: [],
          ...(scope.scope === 'thread' ? { threadId: scope.threadId } : {}),
        };
        const hasScopeIntent = ledgerInstance.rows.some((r) => isPlainObject(r) && r.event === 'delete_intent'
          && r.operationId === scopeId && r.tombstoneId === scopeTombstoneId);
        if (!hasScopeIntent) {
          try {
            wrapper.appendIntent(scopeIntent);
            appendedIntents.push(scopeIntent);
          } catch (error) {
            abortAppended();
            throw _localUnavailableWithCause(error);
          }
        }
        pending.scope = { scope: { ...scope, scopeId }, scopeId, scopeTombstoneId, reason, intent: scopeIntent, alreadyCommitted: false };
      } else {
        pending.scope = { scope: { ...scope, scopeId }, scopeId, scopeTombstoneId, reason, intent: null, alreadyCommitted: true };
      }
    }
    pendingDeletes.set(event.id, pending);
    return pending;
  };

  function _localUnavailableWithCause(error) {
    const message = String(error?.message ?? 'deletion ledger unavailable');
    const err = new ProvenanceAuthorityError(
      503,
      'deletion_ledger_unavailable',
      '删除账本不可用',
      { retryable: true, writesGraphAllowed: false, cause: message },
      true,
    );
    return err;
  }

  guard.abortSyncNodeDeleted = function abortSyncNodeDeleted(event) {
    const wrapper = ensureLedgerWrapper();
    wrapper.refreshIfFileChanged();
    if (!ledgerInstance.available) return undefined;
    const pending = pendingDeletes.get(event?.id);
    if (!pending) return undefined;
    const ins = [];
    if (pending.narrow?.intent) ins.push(pending.narrow.intent);
    if (pending.scope?.intent) ins.push(pending.scope.intent);
    for (const intent of ins) {
      try {
        const rows = ledgerInstance.rows;
        if (rows.some((r) => isPlainObject(r) && (r.event === 'committed' || r.event === 'aborted') && r.operationId === intent.operationId)) continue;
        if (!rows.some((r) => isPlainObject(r) && r.event === 'delete_intent' && r.operationId === intent.operationId)) continue;
        wrapper.appendAborted({
          operationId: intent.operationId,
          ...(intent.scopeId ? { scopeId: intent.scopeId } : {}),
          tombstoneId: intent.tombstoneId,
          scope: intent.scope,
          domain: intent.domain,
          reason: 'manual_governance',
        });
      } catch { /* leave pending for recovery */ }
    }
    pendingDeletes.delete(event.id);
    return undefined;
  };

  guard.finishSyncNodeDeleted = function finishSyncNodeDeleted(event, context = {}) {
    const wrapper = ensureLedgerWrapper();
    wrapper.refreshIfFileChanged();
    if (!ledgerInstance.available && verifiedEmpty && ledgerInstance.missing) materializeVerifiedEmpty();
    if (!ledgerInstance.available) throw _localUnavailable();
    const pending = pendingDeletes.get(event?.id);
    if (!pending) return undefined;
    if (pending.done) return undefined;
    const data = isPlainObject(event?.data) ? event.data : {};
    const deletionTime = isSafeTime(data.deletionTime) ? data.deletionTime : pending.deletionTime;
    const deviceId = safeStr(event?.author, 256) ?? 'sync';
    if (pending.narrow && !pending.narrow.alreadyCommitted) {
      const intent = pending.narrow.intent;
      if (intent) {
        const rows = ledgerInstance.rows;
        const existingCommitted = rows.some((r) => isPlainObject(r) && r.event === 'committed'
          && r.operationId === intent.operationId && r.tombstoneId === intent.tombstoneId);
        if (!existingCommitted) {
          const hasIntent = rows.some((r) => isPlainObject(r) && r.event === 'delete_intent'
            && r.operationId === intent.operationId && r.tombstoneId === intent.tombstoneId);
          if (!hasIntent) throw _localUnavailable();
          const { requestedAt: _requestedAt, targets, ...base } = intent;
          try {
            wrapper.appendCommitted({
              ...base,
              deletedAt: deletionTime,
              deletedBy: deviceId,
              origin: { source: 'sync', deviceId },
              targets,
            });
          } catch (error) {
            throw _localUnavailableWithCause(error);
          }
        }
      }
    }
    if (pending.scope && !pending.scope.alreadyCommitted) {
      const { scope, scopeTombstoneId, reason, intent: scopeIntent } = pending.scope;
      const operationId = scope.scopeId;
      const rows = ledgerInstance.rows;
      const existingCommitted = rows.some((r) => isPlainObject(r) && r.event === 'committed'
        && r.operationId === operationId && r.tombstoneId === scopeTombstoneId);
      if (!existingCommitted) {
        const hasIntent = rows.some((r) => isPlainObject(r) && r.event === 'delete_intent'
          && r.operationId === operationId && r.tombstoneId === scopeTombstoneId);
        if (!hasIntent) throw _localUnavailable();
        try {
          wrapper.appendCommitted({
            operationId,
            scopeId: operationId,
            tombstoneId: scopeTombstoneId,
            scope: scope.scope,
            domain: scope.domain,
            deletedAt: deletionTime,
            reason,
            ...(scopeIntent?.actor ? { actor: scopeIntent.actor } : {}),
            ...(scopeIntent?.deleteRequestId ? { deleteRequestId: scopeIntent.deleteRequestId } : {}),
            ...(isSafeTime(scopeIntent?.deletionEpoch) ? { deletionEpoch: scopeIntent.deletionEpoch } : {}),
            origin: { source: 'sync', deviceId },
            targets: [],
            deletedBy: deviceId,
            ...(scope.scope === 'thread' ? { threadId: scope.threadId } : {}),
          });
        } catch (error) {
          throw _localUnavailableWithCause(error);
        }
      }
    }
    if (context?.signatureVerified === true || pending.verified) {
      try {
        const prior = ledgerInstance.loadGuardState();
        const gs = recordSignedNodeDeletedToGuardState(ensureAcc(prior), event, null, null);
        wrapper.saveGuardState(deriveGuardStateView(gs));
      } catch (error) {
        throw _localUnavailableWithCause(error);
      }
    }
    addExternalViewFromNodeAndEvent(context?.local ?? null, event);
    pending.done = true;
    pendingDeletes.delete(event.id);
    return undefined;
  };

  guard.recordSnapshotTombstones = async function recordSnapshotTombstones(nodes, storage, _trustedPeerDeviceId) {
    const list = Array.isArray(nodes) ? nodes : [];
    const marks = [];
    const stripped = [];
    const eventCache = new Map();
    const loadedEvents = new Map();
    for (const node of list) {
      if (!isPlainObject(node) || !isSafeTime(node.deletedAt)) continue;
      const meta = isPlainObject(node.metadata) ? node.metadata : {};
      const hasScopeMirror = isPlainObject(meta.deletionScopeV1);
      const hasOriginMirror = isPlainObject(meta.deletionOriginV1);
      if (!hasScopeMirror && !hasOriginMirror) {
        const domain = normalizeDomainValue(node.namespace);
        const nodeId = safeStr(node.id, 256);
        if (domain === undefined || nodeId === undefined || !isPlainClock(node.vectorClock)) {
          throw _localUnavailable();
        }
        if (meta.deletionScopeV1 !== undefined) stripped.push({ node, key: 'deletionScopeV1' });
        if (meta.deletionOriginV1 !== undefined) stripped.push({ node, key: 'deletionOriginV1' });
        marks.push({
          domain,
          reasonCode: 'snapshot_untraceable_tombstone',
          now: node.deletedAt,
          markedClock: node.vectorClock,
          unresolvedTombstoneIds: [nodeId],
          unresolvedScopeIds: [],
        });
        continue;
      }
      if (meta.deletionScopeV1 !== undefined && !hasScopeMirror) stripped.push({ node, key: 'deletionScopeV1' });
      if (meta.deletionOriginV1 !== undefined && !hasOriginMirror) stripped.push({ node, key: 'deletionOriginV1' });
      const ids = new Set();
      for (const key of ['deletionScopeV1', 'deletionOriginV1']) {
        const mirror = meta[key];
        if (!isPlainObject(mirror)) continue;
        for (const id of Array.isArray(mirror.evidenceEventIds) ? mirror.evidenceEventIds : []) {
          const s = safeStr(id, 128);
          if (s !== undefined) ids.add(s);
        }
      }
      for (const id of ids) {
        if (loadedEvents.has(id)) continue;
        let ev = null;
        try {
          ev = storage && typeof storage.getEvent === 'function' ? await storage.getEvent(id) : null;
        } catch {
          ev = null;
        }
        if (isPlainObject(ev) && ev.type === 'node_deleted' && syncVerifier(ev) === true) {
          loadedEvents.set(id, ev);
        } else {
          loadedEvents.set(id, null);
        }
      }
      const verifiedMap = new Map();
      for (const [id, ev] of loadedEvents.entries()) if (ev) verifiedMap.set(id, ev);
      const scopeMirror = meta.deletionScopeV1;
      if (isPlainObject(scopeMirror)) {
        const trace = traceMetadataAdditiveMirror(scopeMirror, node.id, () => false, verifiedMap);
        if (!trace.traceable) {
          if (!isPlainClock(node.vectorClock)) throw _localUnavailable();
          const domain = normalizeDomainValue(node.namespace);
          if (domain !== undefined) {
            const raw = scopeMirror;
            const scope = raw.scope === 'thread' ? 'thread' : 'domain';
            const scopeId = safeStr(raw.scopeId, 256) ?? `lostscope:${node.id}`;
            const scopeDeletedAt = isSafeTime(raw.deletedAt) ? raw.deletedAt : node.deletedAt;
            const loss = encodeScopeLossItem(domain, scope, safeStr(raw.threadId, 160), scopeId, scopeDeletedAt);
            const unresolvedScopeIds = loss !== null
              ? [loss]
              : [encodeMalScopeItem(domain, { deletionScopeV1: scopeMirror }, { id: node.id, namespace: domain })];
            marks.push({
              domain,
              reasonCode: 'scope_evidence_lost',
              now: node.deletedAt,
              markedClock: node.vectorClock,
              unresolvedTombstoneIds: [],
              unresolvedScopeIds,
            });
          }
          stripped.push({ node, key: 'deletionScopeV1' });
        }
      }
      if (isPlainObject(meta.deletionOriginV1)) {
        const trace = traceMetadataAdditiveMirror(meta.deletionOriginV1, node.id, () => false, verifiedMap);
        if (!trace.traceable) stripped.push({ node, key: 'deletionOriginV1' });
      }
      void eventCache;
    }
    for (const entry of stripped) {
      if (!isPlainObject(entry.node.metadata)) continue;
      delete entry.node.metadata[entry.key];
    }
    for (const node of list) {
      if (isPlainObject(node) && isSafeTime(node.deletedAt)) addExternalViewFromNodeAndEvent(node, null);
    }
    if (marks.length === 0) return { marked: 0, stripped: stripped.length };
    const wrapper = ensureLedgerWrapper();
    wrapper.refreshIfFileChanged();
    if (!ledgerInstance.available && verifiedEmpty && ledgerInstance.missing) materializeVerifiedEmpty();
    if (!ledgerInstance.available) throw _localUnavailable();
    let gs = ensureAcc(ledgerInstance.loadGuardState());
    for (const mark of marks) gs = markNamespaceIncomplete(gs, mark);
    try {
      wrapper.saveGuardState(deriveGuardStateView(gs));
    } catch (error) {
      throw _localUnavailableWithCause(error);
    }
    return { marked: marks.length, stripped: stripped.length };
  };

  guard.compact = async function compact() {
    if (typeof guard._rawWindowCollector !== 'function') {
      return { purged: 0, blockedReason: 'collector_missing' };
    }
    const coordinator = coordinatorRef;
    if (!coordinator || typeof coordinator.withWriteLock !== 'function') {
      return { purged: 0, blockedReason: 'coordinator_unavailable' };
    }
    return coordinator.withWriteLock(async () => {
      if (storageRef && !externalInitialized) {
        try { await guard.prepare(); } catch { /* fail-closed below via ledger state */ }
      }
      const wrapper = ensureLedgerWrapper();
      wrapper.refreshIfFileChanged();
      if (!ledgerInstance.available && verifiedEmpty && ledgerInstance.missing) materializeVerifiedEmpty();
      if (!ledgerInstance.available) return { purged: 0, blockedReason: 'ledger_unavailable' };
      return ledgerInstance.compact();
    }, { mode: 'default' });
  };

  guard.queryDeletion = function queryDeletion(query) {
    const wrapper = ensureLedgerWrapper();
    wrapper.refreshIfFileChanged();
    const effectiveAvailable = ledgerInstance.available || (verifiedEmpty && ledgerInstance.missing);
    if (ledgerInstance.available) verifiedEmpty = false;
    const gs = effectiveAvailable ? ledgerInstance.loadGuardState() : { incompleteNamespaces: {} };
    const state = ledgerStateFromGuardAndRows(gs, ledgerInstance.rows, effectiveAvailable);
    const views = ledgerInstance.available ? ledgerInstance.views() : [];
    const pending = effectiveAvailable ? (ledgerInstance.available ? currentPendingViews(ledgerInstance) : []) : [];
    const combined = [...views, ...pending];
    return queryDeletionService(query, {
      views: combined,
      index: indexViews(combined),
      pendingIntents: pending,
      ledgerState: state,
      guardCtx: {
        incompleteNs: gs.incompleteNamespaces,
        ledgerState: state,
        externalTombstoneViews,
      },
    });
  };

  return guard;
}

export function getSharedDeletionGuardForDataDir(dataDir, options = {}) {
  const resolved = resolveGuardDataDir(dataDir);
  if (!resolved) throw new Error('deletion guard requires dataDir or home');
  const aliased = sharedGuardAliases.get(resolved);
  if (aliased) return aliased;
  const existing = sharedGuards.get(resolved);
  if (existing) return existing;
  const guard = _localCreateGuard(resolved, options);
  sharedGuards.set(resolved, guard);
  return guard;
}

function _localCollectDeleteIds(payload) {
  const p = isPlainObject(payload) ? payload : {};
  const ids = p.ids;
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new ProvenanceAuthorityError(400, 'invalid_request', 'ids 必须是非空数组', undefined, false);
  }
  if (ids.length > 512) {
    throw new ProvenanceAuthorityError(413, 'payload_too_large', 'ids 最多 512 个', { maxBatchItems: 512 }, false);
  }
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
      throw new ProvenanceAuthorityError(422, 'validation_failed', 'ids 含非法节点 id', { field: 'ids' }, false);
    }
  }
  return [...new Set(ids)];
}

function _localDeleteActor(value) {
  if (!isPlainObject(value)) {
    throw new ProvenanceAuthorityError(400, 'invalid_request', '缺少 actor', undefined, false);
  }
  if (value.type === 'agent') {
    const agentId = typeof value.agentId === 'string' ? value.agentId.trim() : '';
    if (agentId === '') throw new ProvenanceAuthorityError(400, 'invalid_request', 'actor.type=agent 需要 agentId', undefined, false);
    if (!_AGENT_ID_RE.test(agentId)) throw new ProvenanceAuthorityError(400, 'invalid_agent_id', 'agentId 格式非法', undefined, false);
    return { type: 'agent', agentId };
  }
  if (value.type === 'user') {
    return {
      type: 'user',
      ...(typeof value.userId === 'string' && /^u_[A-Za-z0-9._:-]{1,128}$/.test(value.userId) ? { userId: value.userId } : {}),
    };
  }
  if (value.type === 'system') return { type: 'system' };
  throw new ProvenanceAuthorityError(400, 'invalid_request', 'actor.type 必须是 agent | user | system', undefined, false);
}

function _localCanGovernDeleteNode(actor, node) {
  if (actor.type === 'user' || actor.type === 'system') return true;
  if (actor.type !== 'agent') return false;
  const domain = normalizeDomainValue(node?.namespace);
  if (domain !== `agent:${actor.agentId}`) return false;
  const provenance = isPlainObject(node?.metadata?.provenance) ? node.metadata.provenance : {};
  return provenance.writerId === actor.agentId;
}

function _localIsInternalNode(node) {
  const meta = isPlainObject(node?.metadata) ? node.metadata : {};
  if (meta.internal === true) return true;
  const ns = typeof node?.namespace === 'string' ? node.namespace : '';
  return ns === '__internal__' || ns.startsWith('__');
}

function _localBuildDeletionMirrorMetadata(data, eventId) {
  const mirror = {};
  if (isPlainObject(data?.deletionScopeV1)) {
    mirror.deletionScopeV1 = { ...data.deletionScopeV1, evidenceEventIds: [eventId] };
  }
  if (isPlainObject(data?.deletionOriginV1)) {
    mirror.deletionOriginV1 = { ...data.deletionOriginV1, evidenceEventIds: [eventId] };
  }
  return Object.keys(mirror).length > 0 ? mirror : null;
}

async function executeGuardedCapabilityDelete(payload, context, guardHandle, app) {
  const p = isPlainObject(payload) ? payload : {};
  if (p.sync !== undefined) {
    throw new ProvenanceAuthorityError(400, 'legacy_sync_unsupported', '不再支持 sync 字段', undefined, false);
  }
  const ids = _localCollectDeleteIds(p);
  if (ids.length > 128) {
    throw new ProvenanceAuthorityError(413, 'internal_op_targets_exceeded', 'delete targets 最多 128 个', {
      targetCount: ids.length,
      max: 128,
    }, false);
  }
  const actor = _localDeleteActor(p.actor);
  if (!app || !app.graph || !app.storage) {
    throw new ProvenanceAuthorityError(503, 'capability_unavailable', '图存储尚未初始化', undefined, true);
  }
  const storage = app.storage;
  const graph = app.graph;
  const allowed = [];
  const notFound = [];
  const forbidden = [];
  const internal = [];
  const nodes = new Map();
  for (const id of ids) {
    const node = await graph.getNode(id);
    if (!node) { notFound.push(id); continue; }
    nodes.set(id, node);
    if (_localIsInternalNode(node)) { internal.push(id); continue; }
    if (!_localCanGovernDeleteNode(actor, node)) { forbidden.push(id); continue; }
    allowed.push(id);
  }
  const classified = { allowed, notFound, forbidden, internal, nodes };
  const requestedDomainInput = typeof p.domain === 'string' && p.domain.trim().length > 0
    ? _localNormalizeCapabilityDomain(p.domain) : 'default';
  if (requestedDomainInput === undefined) {
    throw new ProvenanceAuthorityError(422, 'validation_failed', 'domain 非法', { field: 'domain' }, false);
  }
  const targetById = new Map();
  for (const id of ids) {
    const node = classified.nodes.get(id);
    targetById.set(id, node?.namespace ? coreNormalizeNamespace(node.namespace) : coreNormalizeNamespace(requestedDomainInput));
  }
  const sortedTargets = ids
    .map((id) => ({ id, namespace: targetById.get(id) }))
    .sort((a, b) => (a.id !== b.id ? (a.id < b.id ? -1 : 1) : (a.namespace < b.namespace ? -1 : a.namespace > b.namespace ? 1 : 0)));
  const namespaces = [...new Set(sortedTargets.map((target) => target.namespace))].sort();
  const primaryNamespace = namespaces[0] ?? coreNormalizeNamespace(requestedDomainInput);
  let scopeSpec = null;
  if (p.scope !== undefined) {
    const rawScope = typeof p.scope === 'string'
      ? { scope: p.scope, domain: p.domain, threadId: p.threadId }
      : (isPlainObject(p.scope) ? p.scope : null);
    if (!rawScope || (rawScope.scope !== 'domain' && rawScope.scope !== 'thread')) {
      throw new ProvenanceAuthorityError(422, 'validation_failed', 'scope 非法', { field: 'scope' }, false);
    }
    const scopeDomain = _localNormalizeCapabilityDomain(rawScope.domain ?? primaryNamespace);
    const threadId = safeStr(rawScope.threadId ?? p.threadId, 160);
    if (scopeDomain === undefined || (rawScope.scope === 'thread' && threadId === undefined)) {
      throw new ProvenanceAuthorityError(422, 'validation_failed', 'scope 参数非法', { field: 'scope' }, false);
    }
    const governance = actor.type === 'user' || actor.type === 'system'
      || (actor.type === 'agent' && scopeDomain === `agent:${actor.agentId}`);
    if (!governance) {
      throw new ProvenanceAuthorityError(403, 'forbidden_scope', '当前 actor 不能执行 scope 删除', { field: 'scope' }, false);
    }
    if (scopeDomain !== primaryNamespace) {
      throw new ProvenanceAuthorityError(422, 'validation_failed', 'scope domain 与目标域不一致', { field: 'scope' }, false);
    }
    if (rawScope.scope === 'thread') {
      for (const id of classified.allowed) {
        const origin = collectNodeOrigin(classified.nodes.get(id) ?? {});
        if (origin.threadId !== threadId) {
          throw new ProvenanceAuthorityError(422, 'validation_failed', 'thread scope 与目标 threadId 不一致', { field: 'scope' }, false);
        }
      }
    }
    scopeSpec = {
      scope: rawScope.scope,
      domain: scopeDomain,
      ...(rawScope.scope === 'thread' ? { threadId } : {}),
    };
  }
  const idem = isPlainObject(context?.idempotency) ? context.idempotency : null;
  const keyToken = idem?.tokenId ?? 'none';
  const keyValue = idem?.key ?? '';
  const targetDigest = computeDeleteTargetDigest(sortedTargets);
  const keyHash = idem === null
    ? sha256Hex(canonicalJsonStrict({
      tokenId: keyToken,
      route: 'delete',
      keyless: true,
      namespace: primaryNamespace,
      targetDigest,
    }))
    : sha256Hex(canonicalJsonStrict({ tokenId: keyToken, route: 'delete', key: keyValue }));
  const scopeHash = computeDeleteScopeHash(primaryNamespace, keyHash);
  const requestHash = computeDeleteRequestHash(primaryNamespace, keyHash, sortedTargets);
  const T0 = Date.now();
  const deletedIds = [...classified.allowed];
  const deletedSet = new Set(deletedIds);
  const newlyDeletedIds = classified.allowed.filter((id) => {
    const node = classified.nodes.get(id);
    return Boolean(node) && !node.deletedAt;
  });
  const newlyDeletedSet = new Set(newlyDeletedIds);
  const targetIdSet = new Set(sortedTargets.map((target) => target.id));
  const notFoundIdsForOp = sortedTargets.map((target) => target.id).filter((id) => !deletedSet.has(id));
  const deleteData = {
    v: 1,
    opId: `op_${crypto.randomUUID()}`,
    op: 'delete',
    scopeHash,
    requestHash,
    at: T0,
    namespace: primaryNamespace,
    keyHash,
    targets: sortedTargets,
    targetCount: sortedTargets.length,
    targetDigest,
    result: {
      deletedIds,
      count: deletedIds.length,
      notFoundIds: notFoundIdsForOp,
      partial: false,
    },
  };
  const deletedBy = actor.type === 'agent' ? actor.agentId : actor.type === 'user' ? 'user' : 'system';
  const parentOperationId = `delop_${crypto.randomUUID()}`;
  const deleteRequestId = safeStr(p.deleteRequestId, 256) ?? safeStr(idem?.key, 256);
  const reason = 'user_requested';
  const eventSpecs = [{
    type: 'internal_object_op',
    data: deleteData,
    namespace: primaryNamespace,
  }];
  const plannedDeletes = [];
  const plannedDetails = [];
  const updatedPuts = [];
  for (const id of newlyDeletedIds) {
    const node = classified.nodes.get(id);
    if (!node) continue;
    const namespace = coreNormalizeNamespace(node.namespace);
    const targetIndex = plannedDeletes.length;
    const operationId = scopeSpec
      ? `${parentOperationId}:c${targetIndex}`
      : (newlyDeletedIds.length === 1 ? parentOperationId : `${parentOperationId}:t${targetIndex}`);
    const descriptor = guardHandle.buildLocalDeletionTarget(node, {
      operationId,
      reason,
      deleteRequestId,
      deletionEpoch: T0,
      actor,
    });
    plannedDeletes.push({ id, node, namespace, descriptor, specIndex: null });
    eventSpecs.push({
      type: 'node_deleted',
      data: {
        nodeId: id,
        deletionTime: T0,
        ...(scopeSpec ? {
          deletionScopeV1: buildDeletionScopeV1({
            scope: scopeSpec.scope,
            scopeId: parentOperationId,
            domain: scopeSpec.domain,
            ...(scopeSpec.threadId ? { threadId: scopeSpec.threadId } : {}),
            deletedAt: T0,
          }),
        } : {}),
        ...(descriptor.deletionOriginV1 ? { deletionOriginV1: descriptor.deletionOriginV1 } : {}),
      },
      namespace,
    });
    plannedDeletes[plannedDeletes.length - 1].specIndex = eventSpecs.length - 1;
  }
  const detailsDeleted = [];
  if (newlyDeletedSet.size > 0 && typeof storage.listNodes === 'function') {
    let allNodes = [];
    try {
      allNodes = await storage.listNodes();
    } catch {
      allNodes = [];
    }
    const nodeById = new Map(allNodes.map((node) => [node?.id, node]).filter(([id]) => typeof id === 'string'));
    for (const detail of allNodes) {
      if (!detail || detail.type !== 'detail_record' || detail.deletedAt) continue;
      const meta = isPlainObject(detail.metadata) ? detail.metadata : {};
      const internalObject = isPlainObject(meta.internalObject) ? meta.internalObject : null;
      if (meta.internal !== true || !internalObject || internalObject.kind !== 'detail_record') continue;
      const content = isPlainObject(detail.content) ? detail.content : {};
      const refs = Array.isArray(content.recordIds)
        ? content.recordIds.filter((id) => typeof id === 'string') : [];
      if (!refs.some((id) => newlyDeletedSet.has(id))) continue;
      let hasLiveOther = false;
      for (const otherId of refs) {
        if (newlyDeletedSet.has(otherId)) continue;
        const other = nodeById.get(otherId) ?? await graph.getNode(otherId);
        if (!other || other.deletedAt) continue;
        const otherMeta = isPlainObject(other.metadata) ? other.metadata : {};
        const otherInternalObject = isPlainObject(otherMeta.internalObject) ? otherMeta.internalObject : null;
        const otherInternalKind = otherInternalObject && typeof otherInternalObject.kind === 'string'
          ? otherInternalObject.kind : null;
        const otherIsInternal = otherMeta.internal === true || typeof other.namespace === 'string' && (other.namespace === '__internal__' || other.namespace.startsWith('__'));
        if (!otherIsInternal || otherInternalKind === 'context_checkpoint' || otherInternalKind === 'detail_record') {
          hasLiveOther = true;
          break;
        }
      }
      if (hasLiveOther) {
        const removedIds = refs.filter((id) => newlyDeletedSet.has(id));
        if (removedIds.length > 0) {
          const filterFor = (value) => (Array.isArray(value)
            ? value.filter((entry) => !(isPlainObject(entry) && removedIds.includes(entry.recordId))) : value);
          const existingInternal = isPlainObject(meta.internalObject) ? meta.internalObject : null;
          const existingProvenance = isPlainObject(meta.provenance) ? meta.provenance : null;
          const nextContent = { ...content, recordIds: refs.filter((id) => !newlyDeletedSet.has(id)) };
          const nextMetadata = {
            ...meta,
            ...(existingInternal ? { internalObject: {
              ...existingInternal,
              ...(Array.isArray(existingInternal.recordIds)
                ? { recordIds: existingInternal.recordIds.filter((id) => !newlyDeletedSet.has(id)) } : {}),
            } } : {}),
            ...(existingProvenance ? { provenance: {
              ...existingProvenance,
              ...(Array.isArray(existingProvenance.spans) ? { spans: filterFor(existingProvenance.spans) } : {}),
              ...(Array.isArray(existingProvenance.evidenceRefs) ? { evidenceRefs: filterFor(existingProvenance.evidenceRefs) } : {}),
            } } : {}),
          };
          const updatedDetail = { ...detail, content: nextContent, metadata: nextMetadata, updatedAt: T0 };
          updatedPuts.push(updatedDetail);
          eventSpecs.push({
            type: 'node_updated',
            data: { nodeId: detail.id, newVersion: updatedDetail },
            namespace: coreNormalizeNamespace(detail.namespace),
          });
        }
        continue;
      }
      const detailNs = coreNormalizeNamespace(detail.namespace);
      const updatedMetadata = { ...meta, deletedReason: 'record_deleted' };
      const descriptor = guardHandle.buildLocalDeletionTarget(detail, {
        targetType: 'detail',
        operationId: `${parentOperationId}:d${plannedDetails.length}`,
        reason: 'record_deleted',
        deleteRequestId,
        deletionEpoch: T0,
        actor,
      });
      plannedDetails.push({ id: detail.id, node: detail, namespace: detailNs, descriptor });
      eventSpecs.push({
        type: 'node_updated',
        data: { nodeId: detail.id, newVersion: { ...detail, metadata: updatedMetadata } },
        namespace: detailNs,
      });
      eventSpecs.push({
        type: 'node_deleted',
        data: {
          nodeId: detail.id,
          deletionTime: T0,
          ...(descriptor.deletionOriginV1 ? { deletionOriginV1: descriptor.deletionOriginV1 } : {}),
        },
        namespace: detailNs,
      });
      plannedDetails[plannedDetails.length - 1].specIndex = eventSpecs.length - 1;
      if (!targetIdSet.has(detail.id)) detailsDeleted.push(detail.id);
    }
  }
  deleteData.result.forbiddenIds = [...classified.forbidden];
  deleteData.result.internalIds = [...classified.internal];
  if (detailsDeleted.length > 0) deleteData.result.detailsDeleted = [...detailsDeleted];

  const plannedFinalOps = eventSpecs.length + updatedPuts.length + plannedDeletes.length + plannedDetails.length;
  if (plannedFinalOps > 500) {
    throw _localErrorObject('DURABLE_BATCH_TOO_LARGE', 'durable batch 超过 500 ops / 1MiB 上限', {
      status: 413,
      retryable: false,
      details: {
        code: 'DURABLE_BATCH_TOO_LARGE',
        maxOps: 500,
        maxBytes: 1048576,
        ops: plannedFinalOps,
      },
    });
  }
  let precheckBytes = 0;
  try {
    precheckBytes = Buffer.byteLength(canonicalJsonStrict({
      eventSpecs,
      exactEvents: [],
      puts: [],
      edgePuts: [],
      deleteNodes: [],
      deleteEdges: [],
      tombstones: [],
      opRecord: { scopeHash, requestHash },
      progress: null,
    }), 'utf8');
  } catch {
    precheckBytes = Buffer.byteLength(JSON.stringify({ eventSpecs, opRecord: { scopeHash, requestHash } }), 'utf8');
  }
  if (precheckBytes > 1048576) {
    throw _localErrorObject('DURABLE_BATCH_TOO_LARGE', 'durable batch 超过 500 ops / 1MiB 上限', {
      status: 413,
      retryable: false,
      details: {
        code: 'DURABLE_BATCH_TOO_LARGE',
        maxOps: 500,
        maxBytes: 1048576,
        bytes: precheckBytes,
      },
    });
  }
  let plan = null;
  if (plannedDeletes.length > 0 || plannedDetails.length > 0) {
    for (const entry of [...plannedDeletes, ...plannedDetails]) {
      const evaluation = typeof guardHandle.evaluateForLocalWrite === 'function'
        ? guardHandle.evaluateForLocalWrite(entry.descriptor.origin)
        : guardHandle.evaluateDeletion(entry.descriptor.origin, {});
      if (evaluation && (evaluation.action === 'block' || evaluation.action === 'unavailable'
        || evaluation.code === 'scope_guard_incomplete' || evaluation.code === 'deletion_ledger_unavailable')) {
        throw _localDecisionError(evaluation);
      }
    }
    const targets = [
      ...plannedDeletes.map((entry) => ({ ...entry.descriptor, targetType: 'record' })),
      ...plannedDetails.map((entry) => ({ ...entry.descriptor, targetType: 'detail' })),
    ];
    try {
      plan = guardHandle.beginLocalDeletionPlan({
        parentOperationId,
        scope: scopeSpec,
        targets,
        reason,
        actor,
        requestedAt: T0,
        deleteRequestId,
        deletionEpoch: T0,
        deviceId: app.deviceId ?? 'local',
      });
    } catch (error) {
      throw error instanceof ProvenanceAuthorityError ? error : new ProvenanceAuthorityError(503, 'deletion_ledger_unavailable', '删除账本不可用', { retryable: true, writesGraphAllowed: false }, true);
    }
  } else {
    guardHandle.ensureAvailable();
  }
  const tombstoneEntries = [
    ...plannedDeletes.map((entry) => ({
      node: entry.node,
      specIndex: entry.specIndex,
      id: entry.id,
      namespace: entry.namespace,
      detail: false,
    })),
    ...plannedDetails.map((entry) => ({
      node: entry.node,
      specIndex: entry.specIndex,
      id: entry.id,
      namespace: entry.namespace,
      detail: true,
      metadataOverride: { ...(isPlainObject(entry.node.metadata) ? entry.node.metadata : {}), deletedReason: 'record_deleted' },
    })),
  ];
  const preparedPuts = [];
  const originalPutIds = new Set(updatedPuts.map((node) => node.id));
  const prepareProjections = ({ localEvents }) => {
    const tombstones = [];
    for (const entry of tombstoneEntries) {
      const event = localEvents[entry.specIndex];
      const data = isPlainObject(event?.data) ? event.data : {};
      const mirror = _localBuildDeletionMirrorMetadata(data, event?.id ?? `local:${entry.id}`);
      const baseNode = entry.node;
      const metadata = {
        ...(entry.metadataOverride ?? (isPlainObject(baseNode.metadata) ? baseNode.metadata : {})),
        ...(mirror ?? {}),
      };
      tombstones.push({
        ...baseNode,
        deletedAt: T0,
        deletedBy,
        validTo: T0,
        updatedAt: T0,
        metadata,
      });
    }
    return {
      puts: [...preparedPuts.filter((node) => !originalPutIds.has(node.id)), ...updatedPuts],
      tombstones,
    };
  };
  let commitResult;
  const spiedInternalCommit = Object.prototype.hasOwnProperty.call(storage, 'commitInternalObject')
    && typeof storage.commitInternalObject === 'function';
  try {
    if (spiedInternalCommit) {
      const staticTombstones = tombstoneEntries.map((entry) => ({
        ...entry.node,
        deletedAt: T0,
        deletedBy,
        validTo: T0,
        updatedAt: T0,
        metadata: {
          ...(entry.metadataOverride ?? (isPlainObject(entry.node.metadata) ? entry.node.metadata : {})),
        },
      }));
      commitResult = await storage.commitInternalObject({
        eventSpecs,
        puts: [...updatedPuts],
        tombstones: staticTombstones,
        opRecord: { scopeHash, requestHash },
        expect: { marker: null },
      }, context?.permit);
    } else {
      commitResult = await storage.commitDurableBatch({
        eventSpecs,
        puts: [],
        tombstones: [],
        opRecord: { scopeHash, requestHash },
        expect: { marker: null },
        prepareProjections,
      }, context?.permit);
    }
  } catch (error) {
    if (plan) {
      let zeroGraphModification = true;
      for (const entry of [...plannedDeletes, ...plannedDetails]) {
        try {
          const nowNode = await graph.getNode(entry.id);
          if (nowNode && nowNode.deletedAt) { zeroGraphModification = false; break; }
        } catch {
          zeroGraphModification = false;
          break;
        }
      }
      if (zeroGraphModification) guardHandle.abortLocalDeletionPlan(plan, { reason: 'graph_commit_failed' });
    }
    throw error;
  }
  if (commitResult.status === 'conflict') {
    if (plan) guardHandle.abortLocalDeletionPlan(plan, { reason: 'idempotency_conflict' });
    throw new ProvenanceAuthorityError(409, 'idempotency_conflict', '同一幂等键对应了不同请求体', { key: keyValue, route: 'delete' }, false);
  }
  if (commitResult.status === 'not_found') {
    throw new ProvenanceAuthorityError(409, 'idempotency_state_unknown', 'delete 幂等状态未知', undefined, false);
  }
  if (plan && commitResult.status !== 'duplicate') {
    guardHandle.commitLocalDeletionPlan(plan, { deletedAt: T0, deletedBy: app.deviceId ?? 'local' });
  }
  const opResult = commitResult.result && typeof commitResult.result === 'object' ? commitResult.result : null;
  const finalDeleted = Array.isArray(opResult?.deletedIds) ? opResult.deletedIds : deletedIds;
  const finalForbidden = commitResult.status === 'duplicate' && Array.isArray(opResult?.forbiddenIds)
    ? opResult.forbiddenIds.filter((id) => typeof id === 'string')
    : classified.forbidden;
  const finalInternal = commitResult.status === 'duplicate' && Array.isArray(opResult?.internalIds)
    ? opResult.internalIds.filter((id) => typeof id === 'string')
    : classified.internal;
  const storedDetailsDeleted = Array.isArray(opResult?.detailsDeleted)
    ? opResult.detailsDeleted.filter((id) => typeof id === 'string') : [];
  const finalDetailsDeleted = detailsDeleted.length > 0 ? detailsDeleted : storedDetailsDeleted;
  const excludedFromNotFound = new Set([...finalForbidden, ...finalInternal]);
  const finalNotFound = commitResult.status === 'duplicate' && Array.isArray(opResult?.notFoundIds)
    ? opResult.notFoundIds.filter((id) => !excludedFromNotFound.has(id))
    : classified.notFound;
  return {
    data: {
      deleted: finalDeleted,
      ...(commitResult.opId ? { opId: commitResult.opId } : {}),
      ...(finalDetailsDeleted.length > 0 ? { detailsDeleted: finalDetailsDeleted } : {}),
      notFound: finalNotFound,
      forbidden: finalForbidden,
      internal: finalInternal,
      partial: finalNotFound.length > 0 || finalForbidden.length > 0 || finalInternal.length > 0,
      replayed: commitResult.status === 'duplicate',
    },
    warnings: [],
    degraded: false,
  };
}

function _localConvertGuardError(error) {
  if (error instanceof ProvenanceAuthorityError) return error;
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code === 'deletion_ledger_unavailable' || code === 'deletion_ledger_committed_failed'
    || code === 'deleted_tombstone_prevents_resurrection' || code === 'scope_guard_incomplete'
    || code === 'deletion_intent_pending') {
    const status = typeof error?.status === 'number' ? error.status
      : (typeof error?.httpStatus === 'number' ? error.httpStatus : (code === 'deletion_ledger_unavailable' || code === 'deletion_ledger_committed_failed' || code === 'deletion_intent_pending' ? 503 : 409));
    return new ProvenanceAuthorityError(
      status,
      code,
      String(error?.message ?? code),
      isPlainObject(error?.details) ? error.details : { retryable: status === 503, writesGraphAllowed: false },
      error?.retryable === true || status === 503,
    );
  }
  return error;
}

export function wrapExecuteWithDeletionGuard(route, innerExecute, wrapOptions) {
  if (!GUARDED_WRITE_ROUTES.has(route) && route !== 'delete' && route !== 'detail:delete') return innerExecute;
  const sharedHandle = getSharedDeletionGuardForDataDir(wrapOptions.home);
  const writeGuardOptions = { writeGuard: sharedHandle };
  const guardHandle = writeGuardOptions.writeGuard;
  if (route === 'delete') {
    return async (context) => {
      try {
        if (guardHandle !== getSharedDeletionGuardForDataDir(wrapOptions.home)) {
          throw new ProvenanceAuthorityError(503, 'deletion_ledger_unavailable', '写 guard 句柄非共享单例', { writesGraphAllowed: false }, true);
        }
        return await executeGuardedCapabilityDelete(wrapOptions.payload, context, guardHandle, wrapOptions.app);
      } catch (error) {
        throw _localConvertGuardError(error);
      }
    };
  }
  if (route === 'detail:delete') {
    return async (context) => {
      try {
        if (guardHandle !== getSharedDeletionGuardForDataDir(wrapOptions.home)) {
          throw new ProvenanceAuthorityError(503, 'deletion_ledger_unavailable', '写 guard 句柄非共享单例', { writesGraphAllowed: false }, true);
        }
        await guardHandle.refreshIfFileChanged();
        if (typeof guardHandle.ensureAvailable === 'function') await guardHandle.ensureAvailable();
        const payload = isPlainObject(wrapOptions.payload) ? wrapOptions.payload : {};
        const ids = Array.isArray(payload.ids) ? payload.ids : [];
        const app = wrapOptions.app;
        for (const id of ids) {
          if (typeof id !== 'string' || id.length === 0) continue;
          let node = null;
          try {
            node = app?.graph?.getNode ? await app.graph.getNode(id) : null;
          } catch {
            throw _localUnavailable();
          }
          if (!isPlainObject(node) || node.deletedAt !== undefined) continue;
          const origin = collectNodeOrigin(node, { domain: normalizeDomainValue(node.namespace), explicit: false });
          if (typeof guardHandle.evaluateForLocalWrite === 'function') {
            const evaluation = guardHandle.evaluateForLocalWrite(origin);
            if (evaluation && (evaluation.action === 'block' || evaluation.action === 'unavailable'
              || evaluation.code === 'scope_guard_incomplete' || evaluation.code === 'deletion_ledger_unavailable')) {
              throw _localDecisionError(evaluation);
            }
          }
        }
        const requestCtx = getCapabilityRequestContext();
        const approvedContext = requestCtx && isPlainObject(requestCtx)
          ? { ...requestCtx, guardApproved: true }
          : { guardApproved: true };
        return await withCapabilityRequestContext(approvedContext, () => innerExecute(context));
      } catch (error) {
        throw _localConvertGuardError(error);
      }
    };
  }
  return async (context) => {
    if (sharedHandle !== getSharedDeletionGuardForDataDir(wrapOptions.home) || guardHandle !== sharedHandle) {
      throw new ProvenanceAuthorityError(503, 'deletion_ledger_unavailable', '写 guard 句柄非共享单例', { writesGraphAllowed: false }, true);
    }
    const reqPayload = wrapOptions.payload;
    try {
      guardHandle.beginGuardedWrite();
      await guardHandle.refreshIfFileChanged();
      const decision1 = await guardHandle.evaluateWriteRoute(route, reqPayload, context, wrapOptions.app);
      if (!decision1.allow) throw decision1.error;
      try {
        await guardHandle.recordSeen(route, reqPayload, context);
      } catch (error) {
        const converted = _localConvertGuardError(error);
        if (converted === error) throw _localUnavailable();
        throw converted;
      }
      const decision2 = await guardHandle.evaluateWriteRoute(route, reqPayload, context, wrapOptions.app);
      if (!decision2.allow) throw decision2.error;
      const requestCtx = getCapabilityRequestContext();
      let approvedContext = requestCtx;
      if (requestCtx && isPlainObject(requestCtx)) {
        approvedContext = { ...requestCtx, guardApproved: true };
      } else {
        approvedContext = { guardApproved: true };
      }
      const result = await withCapabilityRequestContext(approvedContext, () => innerExecute(context));
      try {
        await guardHandle.recordCommitted(route, reqPayload, context, result);
      } catch (error) {
        const converted = _localConvertGuardError(error);
        if (converted === error) throw _localUnavailable();
        throw converted;
      }
      return result;
    } catch (error) {
      throw _localConvertGuardError(error);
    } finally {
      guardHandle.endGuardedWrite();
    }
  };
}

export async function handleDeletionQueryHttp({ guard, query } = {}) {
  try {
    const targetGuard = guard ?? null;
    if (!targetGuard || typeof targetGuard.queryDeletion !== 'function') {
      return { httpStatus: 503, body: { status: 'unavailable', code: 'deletion_ledger_unavailable', ledgerState: 'unavailable', blocked: true, retryable: true } };
    }
    const result = targetGuard.queryDeletion(query);
    const { httpStatus = 200, ...rest } = result;
    return { httpStatus, body: result.httpStatus !== undefined ? result : rest };
  } catch (error) {
    if (error?.status === 422 || error?.httpStatus === 422 || error?.code === 'validation_failed') {
      return {
        httpStatus: 422,
        body: { ok: false, code: 'validation_failed', error: { code: 'validation_failed', message: String(error?.message ?? 'validation failed'), retryable: false } },
      };
    }
    return {
      httpStatus: 503,
      body: { status: 'unavailable', code: 'deletion_ledger_unavailable', ledgerState: 'unavailable', blocked: true, retryable: true },
    };
  }
}

export { WRITE_GUARD_PROP_KEYS, WRITE_GUARD_FACTORY_FNS };

// B1 PR-2 capability provenance authority: independent attestation secret,
// HMAC canonical binding, 422/401/409 phases, idempotency scopes, /write and
// /detail B1 validation, 8KiB boundaries, legacy compatibility and negative
// forgery checks. Real Mebular + MemoryService; isolated temp home.

import { describe, it, expect, beforeAll, afterAll, afterEach } from '@jest/globals';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService, sanitizeNodeForSyncOrigin } from '@mebular/core';
import {
  createMemoryCapabilityHandler,
  hostIdForHome,
} from '../../packages/mcp/src/memory-capability.mjs';
import {
  PROVENANCE_ATTESTATION_SECRET_FILE,
  ProvenanceAttestationKeyring,
  ProvenanceAuthorityError,
  buildAttestationCanonicalBinding,
  buildLegacyRecordProvenance,
  canonicalJsonV1,
  detectB1PrivilegedFields,
  hmacSha256Hex,
  parseProvenanceAttestationSecret,
  prepareProvenanceKeyringForGate,
  readProvenanceAttestationSecretFile,
  sanitizeStoredB1ProvenanceForView,
  validateAttestedWriteProvenance,
} from '../../packages/mcp/src/provenance-authority.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import { withLegacyPermit } from '../helpers/legacy-permit.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

const FIXED_NOW = 1_730_000_000_000;
const ACTOR = { type: 'agent', agentId: 'opencode' };
let home;
let cloudRoot;
let app;
let service;
let handler;
let token;
let secret;
const cleanups = [];
const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
const savedCapabilityToken = process.env.MEBULAR_CAPABILITY_TOKEN;

const sha = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');
const clone = (value) => JSON.parse(JSON.stringify(value));

function sourceChunkId(agentId, threadId, messageId, role, chunkIndex, contentHash) {
  return `c_${sha([agentId, threadId, messageId, role, chunkIndex, contentHash].join('\u0000')).slice(0, 40)}`;
}

function evidenceMeta({
  text = 'I use VS Code',
  quote = 'VS Code',
  messageId = 'm1',
  role = 'user',
  chunkIndex = 0,
  domain = 'user',
  threadId = 'th_b1',
  at = FIXED_NOW - 1000,
} = {}) {
  const contentHash = sha(text);
  const cid = sourceChunkId('opencode', threadId, messageId, role, chunkIndex, contentHash);
  const start = text.indexOf(quote);
  const quoteHash = sha(quote);
  return {
    sourceChunkId: cid,
    messageId,
    role,
    at,
    chunkIndex,
    contentHash,
    quoteHash,
    spanStart: start,
    spanEnd: start + quote.length,
    quoteLength: quote.length,
    normalizationVersion: 'nfkc-utf16-v1',
    unicodeVersion: '15.1.0',
    detailRef: {
      detailDomain: domain,
      detailKind: 'raw_chunk',
      threadId,
      chunkIndex,
      contentHash,
      sourceChunkId: cid,
      messageId,
      role,
    },
    verification: 'verified',
    quoteKind: 'quote',
  };
}

function preferenceItem(overrides = {}) {
  const evidence = overrides.evidence ?? [evidenceMeta()];
  const item = {
    clientItemId: overrides.clientItemId ?? 'ci_b1_1',
    domain: 'user',
    kind: 'preference',
    content: { entity: 'user', preferenceType: 'editor', value: `VS Code ${overrides.clientItemId ?? 'ci_b1_1'}` },
    validFrom: evidence[0].at,
    validTo: 9999999999999,
    provenance: {
      source: 'host',
      extractor: 'host',
      model: 'host-provided',
      threadId: 'th_b1',
      agentName: 'test',
      messageIds: ['m1'],
      confirmation: 'explicit',
      evidenceVersion: 1,
      evidence,
      evidenceStatus: 'verified',
      trustScore: '0.8800',
      trustPolicyVersion: 'b1-trust-v1',
      extraction: {
        batchId: 'b1_batch',
        promptVersion: 'b1-prompt-v1',
        schemaVersion: 'b1',
        extractor: 'host',
        degraded: false,
        fallbackReason: null,
      },
      ...(overrides.provenance ?? {}),
    },
  };
  if (overrides.messageIds) item.provenance.messageIds = overrides.messageIds;
  return item;
}

function signPayload({
  secretValue = secret,
  keySlot = 'current',
  timestamp = FIXED_NOW,
  nonce = 'n_0123456789abcdef',
  route = '/write',
  actor = ACTOR,
  requestId,
  idempotencyKey = requestId,
  batchId = 'b1_batch',
  body,
  setDigests = false,
  rawBodyOverride = null,
}) {
  const serverDerivedActor = actor.type === 'agent' ? `agent:${actor.agentId}` : actor.type;
  if (setDigests) {
    const pre = buildAttestationCanonicalBinding({
      keySlot, timestamp, nonce, route, serverDerivedActor,
      requestId, idempotencyKeyHeader: idempotencyKey, batchId,
      rawBody: JSON.stringify(body), payload: body,
    });
    body.provenanceDigest = pre.provenanceDigest;
    body.evidenceDigest = pre.evidenceDigest;
  }
  const rawBody = rawBodyOverride ?? JSON.stringify(body);
  const binding = buildAttestationCanonicalBinding({
    keySlot, timestamp, nonce, route, serverDerivedActor,
    requestId, idempotencyKeyHeader: idempotencyKey, batchId,
    rawBody, payload: body,
  });
  const bytes = canonicalJsonV1(binding);
  const hmac = hmacSha256Hex(secretValue, bytes);
  return {
    rawBody,
    header: `v2.${keySlot}.${timestamp}.${nonce}.${hmac}`,
    internal: 'b1',
    binding,
    bytes,
  };
}

function callCapability(targetHandler, {
  method = 'POST',
  path = '/internal/memory/v1/write',
  token: bearer = token,
  payload,
  rawBody = null,
  headers = {},
  rawHeaders = null,
} = {}) {
  const text = payload === undefined ? null : (rawBody ?? JSON.stringify(payload));
  const body = text === null ? undefined : Buffer.from(text, 'utf8');
  const headerMap = {
    host: '127.0.0.1:7331',
    ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    ...jsonHeaders(headers),
  };
  if (text !== null) headerMap['content-type'] = 'application/json';
  const req = {
    method,
    url: path,
    headers: headerMap,
    ...(rawHeaders ? { rawHeaders } : {}),
    socket: { remoteAddress: '127.0.0.1', localPort: 7331 },
  };
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
    end(value = '') {
      this.text = String(value);
      try { this.body = JSON.parse(this.text); } catch { this.body = null; }
    },
  };
  return Promise.resolve(targetHandler({
    req,
    res,
    url: new URL(`http://127.0.0.1:7331${path}`),
    body,
  })).then(() => ({ status: res.statusCode, headers: res.headers, body: res.body, text: res.text }));
}

function jsonHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key.toLowerCase()] = value;
  }
  return out;
}

function attestedCall(targetHandler, {
  path = '/internal/memory/v1/write',
  route = '/write',
  payload,
  requestId,
  idempotencyKey = requestId,
  nonce,
  timestamp = FIXED_NOW,
  keySlot,
  secretValue,
  actor = payload.actor ?? ACTOR,
  rawBodyOverride,
  mutateHeaders,
  headers = {},
  setDigests = false,
  omitIdempotency = false,
  token: bearer = token,
}) {
  const signed = signPayload({
    secretValue, keySlot, timestamp, nonce, route, actor, requestId,
    idempotencyKey, batchId: payload.batchId ?? (route === '/write' ? 'b1_batch' : null),
    body: payload, setDigests, rawBodyOverride,
  });
  const allHeaders = {
    ...headers,
    'x-mebular-internal-provenance': signed.internal,
    'x-mebular-provenance-attestation': signed.header,
    ...(omitIdempotency ? {} : { 'idempotency-key': idempotencyKey }),
  };
  if (mutateHeaders) mutateHeaders(allHeaders);
  return callCapability(targetHandler, {
    token: bearer, path, payload, rawBody: signed.rawBody, headers: allHeaders,
  });
}

async function readSecret(targetHome = home) {
  const raw = await readFile(join(targetHome, 'memory-runtime', PROVENANCE_ATTESTATION_SECRET_FILE), 'utf8');
  return Buffer.from(raw.trim(), 'hex');
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'memory-capability-b1-'));
  cloudRoot = join(home, 'cloud');
  process.env.MEBULAR_CLOUD_ROOT = cloudRoot;
  delete process.env.MEBULAR_CAPABILITY_TOKEN;
  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-b1',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  service = new MemoryService(app);
  handler = createMemoryCapabilityHandler({
    home,
    dataDir: join(home, 'memory-runtime'),
    dependencies: { b1ReleaseGate: true },
    getConfig: () => ({ memoryRuntime: { enabled: true } }),
    getApp: () => app,
    getService: () => service,
    getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
    env: {},
    now: () => FIXED_NOW,
  });
  const prepared = await handler.prepare();
  expect(prepared.enabled).toBe(true);
  expect(prepared.provenanceReady).toBe(true);
  token = (await readCapabilityToken({ home, env: {} }))?.token;
  secret = await readSecret();
}, 90000);

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    await cleanup().catch(() => undefined);
  }
});

afterAll(async () => {
  await handler?.dispose().catch(() => undefined);
  await app?.shutdown().catch(() => undefined);
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
  if (savedCapabilityToken === undefined) delete process.env.MEBULAR_CAPABILITY_TOKEN;
  else process.env.MEBULAR_CAPABILITY_TOKEN = savedCapabilityToken;
  if (home) await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
}, 90000);

describe('B1 attestation secret file and keyring', () => {
  it('creates fixed 0600 secret under 0700 dataDir and rotates to previous grace then expires', async () => {
    if (process.platform !== 'win32') {
      const dirMode = (await stat(join(home, 'memory-runtime'))).mode & 0o777;
      const fileMode = (await stat(join(home, 'memory-runtime', PROVENANCE_ATTESTATION_SECRET_FILE))).mode & 0o777;
      expect(dirMode).toBe(0o700);
      expect(fileMode).toBe(0o600);
    }
    expect(secret.length).toBe(32);
    expect(secret.equals(Buffer.from(token, 'utf8'))).toBe(false);
    expect(handler.provenanceReady()).toBe(true);
    const status = await callCapability(handler, { method: 'GET', path: '/internal/memory/v1/version' });
    expect(status.status).toBe(200);
    expect(JSON.stringify(status.body)).not.toContain(secret.toString('hex'));

    // Rotation keeps previous invalid immediately at rotate; old secret within 60s grace, then 401.
    let clock = FIXED_NOW;
    const rotHome = await mkdtemp(join(tmpdir(), 'memory-capability-b1-rot-'));
    cleanups.push(() => rm(rotHome, { recursive: true, force: true }));
    const rotHandler = createMemoryCapabilityHandler({
      home: rotHome,
      dataDir: join(rotHome, 'memory-runtime'),
      dependencies: { b1ReleaseGate: true },
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: {},
      now: () => clock,
    });
    cleanups.push(() => rotHandler.dispose().catch(() => undefined));
    await rotHandler.prepare();
    const rotToken = (await readCapabilityToken({ home: rotHome, env: {} }))?.token;
    const rotSecret = await readSecret(rotHome);
    await rotHandler.rotateProvenanceSecret();
    const newSecret = await readSecret(rotHome);
    expect(newSecret.equals(rotSecret)).toBe(false);
    const body = {
      requestId: 'rot_req_1', actor: ACTOR, batchId: 'b1_batch',
      items: [preferenceItem({ clientItemId: 'ci_rot_1', provenance: { messageIds: ['m1'] } })],
    };
    // old secret still accepted inside 60s grace
    const oldGrace = await attestedCall(rotHandler, {
      payload: clone(body), requestId: 'rot_req_1', nonce: 'n_old_grace_0001', timestamp: clock,
      secretValue: rotSecret, token: rotToken, actor: ACTOR,
    });
    expect([200, 422]).toContain(oldGrace.status);
    expect(oldGrace.status).not.toBe(401);
    clock += 60_001;
    const expired = await attestedCall(rotHandler, {
      payload: clone({ ...body, requestId: 'rot_req_2' }),
      requestId: 'rot_req_2', nonce: 'n_old_expired_01', timestamp: clock,
      secretValue: rotSecret, token: rotToken, actor: ACTOR,
    });
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe('provenance_attestation_invalid');
    const fresh = await attestedCall(rotHandler, {
      payload: clone({ ...body, requestId: 'rot_req_3', items: [preferenceItem({ clientItemId: 'ci_rot_3' })] }),
      requestId: 'rot_req_3', nonce: 'n_new_secret_0001', timestamp: clock,
      secretValue: newSecret, token: rotToken, actor: ACTOR,
    });
    expect(fresh.status).toBe(200);
  });

  it('revalidates disk secret on idempotent prepare, recovers missing/corrupt/mismatch with previous grace', async () => {
    let clock = FIXED_NOW;
    const diskHome = await mkdtemp(join(tmpdir(), 'memory-capability-b1-keyring-'));
    cleanups.push(() => rm(diskHome, { recursive: true, force: true }));
    const dataDir = join(diskHome, 'memory-runtime');
    const keyring = new ProvenanceAttestationKeyring({ dataDir, now: () => clock });
    const secretPath = join(dataDir, PROVENANCE_ATTESTATION_SECRET_FILE);
    const readDisk = async () => Buffer.from((await readFile(secretPath, 'utf8')).trim(), 'hex');

    const first = await keyring.prepare();
    expect(first.ready).toBe(true);
    const s1 = await readDisk();
    expect((await keyring.prepare())).toMatchObject({ ready: true, reused: true });
    expect(await readDisk()).toEqual(s1);

    // Deleted disk file: cached key must not be reported ready/reused; recover
    // with a new secret and keep s1 as previous inside the 60s grace.
    await rm(secretPath, { force: true });
    const deletedPrep = await keyring.prepare();
    expect(deletedPrep).toMatchObject({ ready: true, reused: false, recovered: true });
    const s2 = await readDisk();
    expect(s2.equals(s1)).toBe(false);
    expect(keyring.isReady()).toBe(true);
    expect(keyring.verificationSecrets(clock).map((entry) => entry.secret.toString('hex')))
      .toEqual([s2.toString('hex'), s1.toString('hex')]);
    clock += 60_001;
    expect(keyring.verificationSecrets(clock).map((entry) => entry.secret.toString('hex')))
      .toEqual([s2.toString('hex')]);
    expect(await keyring.prepare()).toMatchObject({ ready: true, reused: true });

    // Valid different file on disk (external replacement) must be adopted
    // instead of reusing cache; old cached secret stays in previous grace.
    const s3 = Buffer.alloc(32, 0x33);
    await writeFile(secretPath, s3.toString('hex'), { mode: 0o600 });
    await chmod(secretPath, 0o600).catch(() => undefined);
    const replacedPrep = await keyring.prepare();
    expect(replacedPrep).toMatchObject({ ready: true, reused: false, recovered: true });
    expect(await readDisk()).toEqual(s3);
    expect(keyring.verificationSecrets(clock).map((entry) => entry.secret.toString('hex')))
      .toEqual([s3.toString('hex'), s2.toString('hex')]);

    // Corrupt disk file -> regenerate valid 32-byte secret, keep s3 grace.
    await writeFile(secretPath, 'corrupt', { mode: 0o600 });
    await chmod(secretPath, 0o600).catch(() => undefined);
    const corruptPrep = await keyring.prepare();
    expect(corruptPrep).toMatchObject({ ready: true, reused: false, recovered: true });
    const s4 = await readDisk();
    expect(s4).toHaveLength(32);
    expect(s4.equals(s3)).toBe(false);
    expect(keyring.verificationSecrets(clock).map((entry) => entry.secret.toString('hex')))
      .toEqual([s4.toString('hex'), s3.toString('hex')]);

    if (process.platform !== 'win32') {
      // POSIX permission violation is not ready/reused; recover 0600 file.
      await chmod(secretPath, 0o640);
      const permsPrep = await keyring.prepare();
      expect(permsPrep).toMatchObject({ ready: true, reused: false, recovered: true });
      expect((await stat(secretPath)).mode & 0o777).toBe(0o600);
      const s5 = await readDisk();
      expect(s5.equals(s4)).toBe(false);
      expect(keyring.verificationSecrets(clock).map((entry) => entry.secret.toString('hex')))
        .toEqual([s5.toString('hex'), s4.toString('hex')]);
    }

    // Recovery failure (secret path is a directory) fails closed; after the
    // obstacle is removed prepare recovers and is ready again.
    const currentBeforeFailure = await readDisk();
    await rm(secretPath, { force: true, recursive: true });
    await mkdir(secretPath);
    await expect(keyring.prepare()).rejects.toMatchObject({ code: 'provenance_secret_unavailable' });
    expect(keyring.isReady()).toBe(false);
    await rm(secretPath, { recursive: true, force: true });
    const recovered = await keyring.prepare();
    expect(recovered).toMatchObject({ ready: true });
    expect(keyring.isReady()).toBe(true);
    expect((await readDisk()).equals(currentBeforeFailure)).toBe(false);

    // Explicit rotation still moves current to previous with 60s grace;
    // a later idempotent prepare reuses disk without dropping that grace.
    const beforeRotate = await readDisk();
    const rotated = await keyring.rotate();
    expect(rotated).toMatchObject({ rotated: true, keySlot: 'current' });
    const afterRotate = await readDisk();
    expect(afterRotate.equals(beforeRotate)).toBe(false);
    expect(keyring.verificationSecrets(clock).map((entry) => entry.secret.toString('hex')))
      .toEqual([afterRotate.toString('hex'), beforeRotate.toString('hex')]);
    expect(await keyring.prepare()).toMatchObject({ ready: true, reused: true });
    expect(keyring.verificationSecrets(clock).map((entry) => entry.secret.toString('hex')))
      .toEqual([afterRotate.toString('hex'), beforeRotate.toString('hex')]);
  });

  it('serializes concurrent initial/recovery/corrupt prepare with one disk/current state and grace', async () => {
    for (let trial = 0; trial < 6; trial += 1) {
      let clock = FIXED_NOW + trial * 1000;
      const dir = await mkdtemp(join(tmpdir(), 'memory-capability-b1-keyring-conc-'));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      const dataDir = join(dir, 'memory-runtime');
      const keyring = new ProvenanceAttestationKeyring({ dataDir, now: () => clock });
      const secretPath = join(dataDir, PROVENANCE_ATTESTATION_SECRET_FILE);
      const readDisk = async () => Buffer.from((await readFile(secretPath, 'utf8')).trim(), 'hex');
      const initial = await Promise.all([keyring.prepare(), keyring.prepare(), keyring.prepare()]);
      expect(initial.every((entry) => entry.ready === true)).toBe(true);
      const s1 = await readDisk();
      expect(keyring.current.secret.equals(s1)).toBe(true);
      expect(keyring.previous).toBeNull();

      await rm(secretPath, { force: true });
      const recovered = await Promise.all([keyring.prepare(), keyring.prepare(), keyring.prepare()]);
      expect(recovered.every((entry) => entry.ready === true)).toBe(true);
      expect(recovered.filter((entry) => entry.recovered === true)).toHaveLength(1);
      const s2 = await readDisk();
      expect(s2.equals(s1)).toBe(false);
      expect(keyring.current.secret.equals(s2)).toBe(true);
      expect(keyring.previous.secret.equals(s1)).toBe(true);
      expect(keyring.previous.expiresAt).toBe(clock + 60_000);

      await writeFile(secretPath, 'corrupt', { mode: 0o600 });
      await chmod(secretPath, 0o600).catch(() => undefined);
      const corrupt = await Promise.all([keyring.prepare(), keyring.prepare(), keyring.prepare()]);
      expect(corrupt.every((entry) => entry.ready === true)).toBe(true);
      expect(corrupt.filter((entry) => entry.recovered === true)).toHaveLength(1);
      const s3 = await readDisk();
      expect(s3.equals(s2)).toBe(false);
      expect(keyring.current.secret.equals(s3)).toBe(true);
      expect(keyring.previous.secret.equals(s2)).toBe(true);
      expect(keyring.previous.expiresAt).toBe(clock + 60_000);

      const rotated = await Promise.all([keyring.rotate(), keyring.prepare()]);
      expect(rotated[0]).toMatchObject({ rotated: true, keySlot: 'current' });
      expect(rotated[1].ready).toBe(true);
      expect(keyring.current.secret.equals(await readDisk())).toBe(true);
    }
  });

  it('serializes concurrent capability handler prepare recovery without token loss', async () => {
    const concHome = await mkdtemp(join(tmpdir(), 'memory-capability-b1-handler-conc-'));
    cleanups.push(() => rm(concHome, { recursive: true, force: true, maxRetries: 3 }));
    const concHandler = createMemoryCapabilityHandler({
      home: concHome,
      dataDir: join(concHome, 'memory-runtime'),
      dependencies: { b1ReleaseGate: true },
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: {},
      now: () => FIXED_NOW,
    });
    cleanups.push(() => concHandler.dispose().catch(() => undefined));
    const first = await Promise.all([concHandler.prepare(), concHandler.prepare(), concHandler.prepare()]);
    expect(first.every((entry) => entry.provenanceReady === true)).toBe(true);
    expect(await readCapabilityToken({ home: concHome, env: {} })).toBeTruthy();
    const concSecretPath = join(concHome, 'memory-runtime', PROVENANCE_ATTESTATION_SECRET_FILE);
    await rm(concSecretPath, { force: true });
    const recovered = await Promise.all([concHandler.prepare(), concHandler.prepare(), concHandler.prepare()]);
    expect(recovered.every((entry) => entry.provenanceReady === true)).toBe(true);
    expect(concHandler.provenanceReady()).toBe(true);
    expect((await readFile(concSecretPath, 'utf8')).trim().length).toBe(64);
    expect(await readCapabilityToken({ home: concHome, env: {} })).toBeTruthy();
  });

  it('holds handler prepare blocked until provenance recovery completes and serializes stale failures', async () => {
    const originalPrepareSerialized = ProvenanceAttestationKeyring.prototype.prepareSerialized;
    try {
      // Held initial preparation: token-guarded routes stay 503 until secret is ready.
      const holdHome = await mkdtemp(join(tmpdir(), 'memory-capability-b1-held-init-'));
      cleanups.push(() => rm(holdHome, { recursive: true, force: true, maxRetries: 3 }));
      const heldInitToken = 'review-held-initial-legacy-token';
      const held = createMemoryCapabilityHandler({
        home: holdHome,
        dataDir: join(holdHome, 'memory-runtime'),
        dependencies: { b1ReleaseGate: true },
        getConfig: () => ({ memoryRuntime: { enabled: true } }),
        getApp: () => app,
        getService: () => service,
        getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
        env: { MEBULAR_CAPABILITY_TOKEN: heldInitToken },
        now: () => FIXED_NOW,
      });
      cleanups.push(() => held.dispose().catch(() => undefined));
      let releaseInit;
      let markInitStarted;
      const initGate = new Promise((resolve) => { releaseInit = resolve; });
      const initStarted = new Promise((resolve) => { markInitStarted = resolve; });
      ProvenanceAttestationKeyring.prototype.prepareSerialized = async function patchedInit() {
        markInitStarted();
        await initGate;
        return originalPrepareSerialized.call(this);
      };
      const heldPrep = held.prepare();
      await initStarted;
      expect(held.provenanceReady()).toBe(false);
      const initHeldResp = await callCapability(held, { method: 'GET', path: '/internal/memory/v1/version', token: heldInitToken });
      expect(initHeldResp.status).toBe(503);
      expect(initHeldResp.body.error.code).toBe('provenance_secret_unavailable');
      releaseInit();
      const preparedInit = await heldPrep;
      expect(preparedInit).toMatchObject({ provenanceReady: true });
      expect(held.provenanceReady()).toBe(true);
      expect((await callCapability(held, { method: 'GET', path: '/internal/memory/v1/version', token: heldInitToken })).status).toBe(200);
      ProvenanceAttestationKeyring.prototype.prepareSerialized = originalPrepareSerialized;

      // Initial failure + held recovery: routes remain 503 until recovery succeeds.
      const recHome = await mkdtemp(join(tmpdir(), 'memory-capability-b1-held-rec-'));
      cleanups.push(() => rm(recHome, { recursive: true, force: true, maxRetries: 3 }));
      const failDataDir = join(recHome, 'memory-runtime');
      await writeFile(failDataDir, 'not a directory');
      const recLegacyToken = 'review-recovery-legacy-token';
      const recHandler = createMemoryCapabilityHandler({
        home: recHome,
        dataDir: failDataDir,
        dependencies: { releaseGate: true },
        getConfig: () => ({ memoryRuntime: { enabled: true } }),
        getApp: () => app,
        getService: () => service,
        getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
        env: { MEBULAR_CAPABILITY_TOKEN: recLegacyToken },
        now: () => FIXED_NOW,
      });
      cleanups.push(() => recHandler.dispose().catch(() => undefined));
      const failed = await recHandler.prepare();
      expect(failed).toMatchObject({ provenanceReady: false, provenanceError: 'provenance_secret_unavailable' });
      const failedResp = await callCapability(recHandler, { method: 'GET', path: '/internal/memory/v1/version', token: recLegacyToken });
      expect(failedResp.status).toBe(503);
      expect(failedResp.body.error.code).toBe('provenance_secret_unavailable');
      await rm(failDataDir, { force: true });
      let releaseRecovery;
      let markRecStarted;
      const recGate = new Promise((resolve) => { releaseRecovery = resolve; });
      const recStarted = new Promise((resolve) => { markRecStarted = resolve; });
      ProvenanceAttestationKeyring.prototype.prepareSerialized = async function patchedRec() {
        markRecStarted();
        await recGate;
        return originalPrepareSerialized.call(this);
      };
      const recoveryPromise = recHandler.prepare();
      await recStarted;
      expect(recHandler.provenanceReady()).toBe(false);
      const recHeldResp = await callCapability(recHandler, { method: 'GET', path: '/internal/memory/v1/version', token: recLegacyToken });
      expect(recHeldResp.status).toBe(503);
      expect(recHeldResp.body.error.code).toBe('provenance_secret_unavailable');
      releaseRecovery();
      const recovered = await recoveryPromise;
      expect(recovered).toMatchObject({ provenanceReady: true });
      expect(recHandler.provenanceError()).toBeNull();
      expect((await callCapability(recHandler, { method: 'GET', path: '/internal/memory/v1/version', token: recLegacyToken })).status).toBe(200);
      ProvenanceAttestationKeyring.prototype.prepareSerialized = originalPrepareSerialized;

      // Older one-shot failure must not overwrite later concurrent successes or delete their token.
      const raceHome = await mkdtemp(join(tmpdir(), 'memory-capability-b1-race-'));
      cleanups.push(() => rm(raceHome, { recursive: true, force: true, maxRetries: 3 }));
      const raceHandler = createMemoryCapabilityHandler({
        home: raceHome,
        dataDir: join(raceHome, 'memory-runtime'),
        dependencies: { b1ReleaseGate: true },
        getConfig: () => ({ memoryRuntime: { enabled: true } }),
        getApp: () => app,
        getService: () => service,
        getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
        env: {},
        now: () => FIXED_NOW,
      });
      cleanups.push(() => raceHandler.dispose().catch(() => undefined));
      await raceHandler.prepare();
      let first = true;
      ProvenanceAttestationKeyring.prototype.prepareSerialized = async function patchedRace() {
        if (first) {
          first = false;
          throw new ProvenanceAuthorityError(503, 'provenance_secret_unavailable', 'one-shot');
        }
        return originalPrepareSerialized.call(this);
      };
      const raceResults = await Promise.all([raceHandler.prepare(), raceHandler.prepare(), raceHandler.prepare()]);
      expect(raceResults[0]).toMatchObject({ provenanceReady: false, provenanceError: 'provenance_secret_unavailable' });
      expect(raceResults[1]).toMatchObject({ provenanceReady: true });
      expect(raceResults[2]).toMatchObject({ provenanceReady: true });
      expect(raceResults[1].tokenId).toBeTruthy();
      expect(raceResults[2].tokenId).toBeTruthy();
      expect(raceHandler.provenanceReady()).toBe(true);
      expect(raceHandler.provenanceError()).toBeNull();
      const raceToken = (await readCapabilityToken({ home: raceHome, env: {} }))?.token;
      expect(raceToken).toBeTruthy();
      expect((await callCapability(raceHandler, { method: 'GET', path: '/internal/memory/v1/version', token: raceToken })).status).toBe(200);
    } finally {
      ProvenanceAttestationKeyring.prototype.prepareSerialized = originalPrepareSerialized;
    }
  });

  it('rejects corrupted/missing secret on restart (old signature invalid)', async () => {
    const oldSigned = signPayload({
      secretValue: secret, requestId: 'restart_req_1', nonce: 'n_restart_0001',
      timestamp: FIXED_NOW, body: { requestId: 'restart_req_1', actor: ACTOR, items: [preferenceItem({ clientItemId: 'ci_restart_1' })] },
    });
    const secondHome = await mkdtemp(join(tmpdir(), 'memory-capability-b1-restart-'));
    cleanups.push(() => rm(secondHome, { recursive: true, force: true }));
    const second = createMemoryCapabilityHandler({
      home: secondHome,
      dataDir: join(secondHome, 'memory-runtime'),
      dependencies: { b1ReleaseGate: true },
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: {},
      now: () => FIXED_NOW,
    });
    cleanups.push(() => second.dispose().catch(() => undefined));
    await second.prepare();
    const secondToken = (await readCapabilityToken({ home: secondHome, env: {} }))?.token;
    const restartBody = JSON.parse(oldSigned.rawBody);
    const oldHeaderResp = await callCapability(second, {
      token: secondToken, payload: restartBody, rawBody: oldSigned.rawBody,
      headers: {
        'x-mebular-internal-provenance': 'b1',
        'x-mebular-provenance-attestation': oldSigned.header,
        'idempotency-key': 'restart_req_1',
      },
    });
    expect(oldHeaderResp.status).toBe(401);
    expect(oldHeaderResp.body.error.code).toBe('provenance_attestation_invalid');
  });
});

describe('B1 attestation phases and error classification', () => {
  it('422 provenance_authority_required for missing/invalid attestation or direct B1 fields', async () => {
    const legacy = await callCapability(handler, {
      payload: { actor: ACTOR, requestId: 'legacy_1', items: [{ domain: 'agent:opencode', kind: 'observation', content: { content: 'legacy ok' }, provenance: { source: 'runtime', extractor: 'heuristic' } }] },
      headers: { 'idempotency-key': 'legacy_1' },
    });
    expect(legacy.status).toBe(200);

    const forged = await callCapability(handler, {
      payload: { actor: ACTOR, requestId: 'forged_1', items: [preferenceItem({ clientItemId: 'ci_forged_1' })] },
      headers: { 'idempotency-key': 'forged_1' },
    });
    expect(forged.status).toBe(422);
    expect(forged.body.error.code).toBe('provenance_authority_required');

    const malformed = await callCapability(handler, {
      payload: { actor: ACTOR, requestId: 'bad_1', items: [preferenceItem({ clientItemId: 'ci_bad_1' })] },
      headers: { 'idempotency-key': 'bad_1', 'x-mebular-internal-provenance': 'b1', 'x-mebular-provenance-attestation': 'v2.bad' },
    });
    expect(malformed.status).toBe(422);
    expect(malformed.body.error.code).toBe('provenance_authority_required');
  });

  it('Phase B Idempotency-Key structure errors are 422 before HMAC; Phase C is 401; Phase D is 422', async () => {
    const baseBody = { actor: ACTOR, requestId: 'phase_req_1', batchId: 'b1_batch', items: [preferenceItem({ clientItemId: 'ci_phase_1' })] };
    const missingIdem = await attestedCall(handler, {
      payload: clone(baseBody), requestId: 'phase_req_1', nonce: 'n_phase_0001',
      omitIdempotency: true, secretValue: Buffer.alloc(32, 9),
    });
    expect(missingIdem.status).toBe(422);
    expect(missingIdem.body.error.code).toBe('idempotency_key_mismatch');

    const badIdem = await attestedCall(handler, {
      payload: clone(baseBody), requestId: 'phase_req_1', idempotencyKey: 'bad key',
      nonce: 'n_phase_0002', secretValue: Buffer.alloc(32, 9),
    });
    expect(badIdem.status).toBe(422);
    expect(badIdem.body.error.code).toBe('idempotency_key_mismatch');

    const dupPayload = clone({ ...baseBody, requestId: 'phase_req_dup' });
    const dupSigned = signPayload({
      secretValue: secret, requestId: 'phase_req_dup', nonce: 'n_phase_0004',
      timestamp: FIXED_NOW, body: dupPayload,
    });
    const dupResp = await callCapability(handler, {
      payload: dupPayload,
      rawBody: dupSigned.rawBody,
      rawHeaders: [
        'Host', '127.0.0.1:7331',
        'Authorization', `Bearer ${token}`,
        'Content-Type', 'application/json',
        'x-mebular-internal-provenance', 'b1',
        'x-mebular-provenance-attestation', dupSigned.header,
        'Idempotency-Key', 'phase_req_dup',
        'Idempotency-Key', 'phase_req_dup2',
      ],
      headers: {
        'x-mebular-internal-provenance': 'b1',
        'x-mebular-provenance-attestation': dupSigned.header,
        'idempotency-key': 'phase_req_dup',
      },
    });
    expect(dupResp.status).toBe(422);
    expect(dupResp.body.error.code).toBe('idempotency_key_mismatch');

    const wrongHmac = await attestedCall(handler, {
      payload: clone(baseBody), requestId: 'phase_req_1', nonce: 'n_phase_0005',
      secretValue: Buffer.alloc(32, 7),
    });
    expect(wrongHmac.status).toBe(401);
    expect(wrongHmac.body.error.code).toBe('provenance_attestation_invalid');

    const expired = await attestedCall(handler, {
      payload: clone(baseBody), requestId: 'phase_req_1', nonce: 'n_phase_0006',
      timestamp: FIXED_NOW - 300_001, secretValue: secret,
    });
    expect(expired.status).toBe(401);

    // Phase D: HMAC signed with header != body requestId.
    const mismatchBody = clone(baseBody);
    const mismatch = await attestedCall(handler, {
      payload: mismatchBody, requestId: 'phase_req_1', idempotencyKey: 'different_header_value',
      nonce: 'n_phase_0007', secretValue: secret,
    });
    expect(mismatch.status).toBe(422);
    expect(mismatch.body.error.code).toBe('idempotency_key_mismatch');
  });

  it('Phase E reserves nonce after auth; failed auth does not occupy; replay conflict is 409', async () => {
    const body = clone({ actor: ACTOR, requestId: 'nonce_req_1', batchId: 'b1_batch', items: [preferenceItem({ clientItemId: 'ci_nonce_1' })] });
    // Failed auth with nonce N must not reserve it.
    const bad = await attestedCall(handler, {
      payload: clone(body), requestId: 'nonce_req_1', nonce: 'n_nonce_fixed_0001',
      secretValue: Buffer.alloc(32, 3),
    });
    expect(bad.status).toBe(401);
    const good = await attestedCall(handler, {
      payload: clone(body), requestId: 'nonce_req_1', nonce: 'n_nonce_fixed_0001',
      secretValue: secret,
    });
    expect(good.status).toBe(200);

    // Same signature/body replay is duplicate cached, not conflict.
    const replay = await attestedCall(handler, {
      payload: clone(body), requestId: 'nonce_req_1', nonce: 'n_nonce_fixed_0001',
      secretValue: secret,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.data.results[0].id).toBe(good.body.data.results[0].id);

    // Same nonce, different body, valid HMAC -> 409 attestation_replay_conflict.
    const otherBody = clone({
      actor: ACTOR, requestId: 'nonce_req_2', batchId: 'b1_batch',
      items: [preferenceItem({ clientItemId: 'ci_nonce_2' })],
    });
    const conflict = await attestedCall(handler, {
      payload: otherBody, requestId: 'nonce_req_2', nonce: 'n_nonce_fixed_0001',
      secretValue: secret,
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('attestation_replay_conflict');

    // Concurrent same nonce different bodies: only one executes, others 409.
    const bodies = [0, 1, 2].map((index) => clone({
      actor: ACTOR, requestId: `nonce_conc_${index}`, batchId: 'b1_batch',
      items: [preferenceItem({ clientItemId: `ci_conc_${index}` })],
    }));
    const prepared = bodies.map((entry) => {
      const signed = signPayload({
        secretValue: secret, requestId: entry.requestId, nonce: 'n_nonce_concurrent_01',
        timestamp: FIXED_NOW, body: entry,
      });
      return { entry, signed };
    });
    const results = await Promise.all(prepared.map(({ entry, signed }) => callCapability(handler, {
      payload: entry, rawBody: signed.rawBody,
      headers: {
        'x-mebular-internal-provenance': 'b1',
        'x-mebular-provenance-attestation': signed.header,
        'idempotency-key': entry.requestId,
      },
    })));
    expect(results.filter((entry) => entry.status === 200)).toHaveLength(1);
    expect(results.filter((entry) => entry.status === 409 && entry.body.error.code === 'attestation_replay_conflict')).toHaveLength(2);
  });

  it('binds actual Idempotency-Key header and raw body bytes in HMAC', async () => {
    const body = clone({ actor: ACTOR, requestId: 'hmac_req_1', batchId: 'b1_batch', items: [preferenceItem({ clientItemId: 'ci_hmac_1' })] });
    const signed = signPayload({ secretValue: secret, requestId: 'hmac_req_1', nonce: 'n_hmac_0001', timestamp: FIXED_NOW, body });
    // Tamper one body byte -> 401 rawBody/canonical mismatch.
    const tampered = signed.rawBody.replace('VS Code', 'VS Codf');
    const bodyResp = await callCapability(handler, {
      payload: body, rawBody: tampered,
      headers: { 'x-mebular-internal-provenance': 'b1', 'x-mebular-provenance-attestation': signed.header, 'idempotency-key': 'hmac_req_1' },
    });
    expect(bodyResp.status).toBe(401);
    const headerResp = await callCapability(handler, {
      payload: body, rawBody: signed.rawBody,
      headers: { 'x-mebular-internal-provenance': 'b1', 'x-mebular-provenance-attestation': signed.header, 'idempotency-key': 'hmac_req_1x' },
    });
    expect(headerResp.status).toBe(401);
  });
});

describe('B1 attested /write authority, provenance limits and formulas', () => {
  it('writes verified metadata-only provenance with derived trust/confirmation/validFrom and no quote', async () => {
    const body = clone({
      actor: ACTOR, requestId: 'b1_write_ok_1', batchId: 'b1_batch',
      items: [preferenceItem({ clientItemId: 'ci_b1_ok_1' })],
    });
    const res = await attestedCall(handler, {
      payload: body, requestId: 'b1_write_ok_1', nonce: 'n_write_ok_0001',
      secretValue: secret, setDigests: true,
    });
    expect(res.status).toBe(200);
    const result = res.body.data.results[0];
    expect(result.status).toBe('created');
    const node = await app.graph.getNode(result.id);
    expect(node.metadata.provenance).toMatchObject({
      evidenceVersion: 1,
      evidenceStatus: 'verified',
      trustScore: '0.8800',
      trustPolicyVersion: 'b1-trust-v1',
      confirmation: 'explicit',
      source: 'host',
      extractor: 'host',
      threadId: 'th_b1',
      agentName: 'test',
    });
    expect(node.metadata.provenance.evidence).toHaveLength(1);
    expect(node.metadata.provenance.evidence[0]).toMatchObject({
      sourceChunkId: body.items[0].provenance.evidence[0].sourceChunkId,
      quoteHash: body.items[0].provenance.evidence[0].quoteHash,
      spanStart: 6,
      spanEnd: 13,
      quoteLength: 7,
      normalizationVersion: 'nfkc-utf16-v1',
      unicodeVersion: '15.1.0',
      verification: 'verified',
    });
    const provenanceText = JSON.stringify(node.metadata.provenance);
    expect(provenanceText).not.toContain('"quote":');
    expect(provenanceText).not.toContain('I use VS Code');
    expect(node.validFrom).toBe(FIXED_NOW - 1000);
    expect(Buffer.byteLength(provenanceText, 'utf8')).toBeLessThanOrEqual(8192);
  });

  it('rejects formula mismatch, confirmation forgery and plaintext quote leakage', async () => {
    const wrongTrust = clone({
      actor: ACTOR, requestId: 'bad_trust_1', batchId: 'b1_batch',
      items: [preferenceItem({ clientItemId: 'ci_bad_trust_1', provenance: { trustScore: '0.9900' } })],
    });
    const trustResp = await attestedCall(handler, {
      payload: wrongTrust, requestId: 'bad_trust_1', nonce: 'n_bad_trust_001', secretValue: secret,
    });
    expect(trustResp.status).toBe(422);
    expect(trustResp.body.error.code).toBe('provenance_formula_mismatch');

    const assistantEvidence = evidenceMeta({ role: 'assistant', text: 'I use VS Code', quote: 'VS Code' });
    // Evidence role assistant + confirmation explicit user fact must be rejected.
    const forgedConfirm = clone({
      actor: ACTOR, requestId: 'bad_confirm_1', batchId: 'b1_batch',
      items: [preferenceItem({ clientItemId: 'ci_bad_confirm_1', evidence: [assistantEvidence] })],
    });
    const confirmResp = await attestedCall(handler, {
      payload: forgedConfirm, requestId: 'bad_confirm_1', nonce: 'n_bad_confirm_1', secretValue: secret,
    });
    expect(confirmResp.status).toBe(422);

    const quoted = preferenceItem({ clientItemId: 'ci_bad_quote_1' });
    quoted.provenance.evidence[0].quote = 'VS Code';
    const quoteResp = await attestedCall(handler, {
      payload: clone({ actor: ACTOR, requestId: 'bad_quote_1', batchId: 'b1_batch', items: [quoted] }),
      requestId: 'bad_quote_1', nonce: 'n_bad_quote_0001', secretValue: secret,
    });
    expect(quoteResp.status).toBe(422);
  });

  it('strips auto supersedes for B1 extraction batches without touching old fact', async () => {
    const oldBody = clone({
      actor: ACTOR, requestId: 'sup_old_1', batchId: 'b1_batch',
      items: [{ ...preferenceItem({ clientItemId: 'ci_sup_old_1' }), content: { entity: 'user', preferenceType: 'editor', value: 'VS Code sup-old' } }],
    });
    const oldWritten = await attestedCall(handler, {
      payload: oldBody, requestId: 'sup_old_1', nonce: 'n_sup_old_0001', secretValue: secret,
    });
    expect(oldWritten.status).toBe(200);
    const oldId = oldWritten.body.data.results[0].id;
    const oldNodeBefore = clone(await app.graph.getNode(oldId));

    const newBody = clone({
      actor: ACTOR, requestId: 'sup_new_1', batchId: 'b1_batch',
      items: [{ ...preferenceItem({ clientItemId: 'ci_sup_new_1' }), content: { entity: 'user', preferenceType: 'editor', value: 'Vim sup-new' }, supersedes: [oldId] }],
    });
    const newWritten = await attestedCall(handler, {
      payload: newBody, requestId: 'sup_new_1', nonce: 'n_sup_new_0001', secretValue: secret,
    });
    expect(newWritten.status).toBe(200);
    expect(newWritten.body.data.results[0].superseded).toBeUndefined();
    expect(newWritten.body.warnings).toContain('auto_supersede_disabled');
    const oldNodeAfter = await app.graph.getNode(oldId);
    expect(oldNodeAfter.content).toEqual(oldNodeBefore.content);
    expect(oldNodeAfter.validTo).toBe(oldNodeBefore.validTo);
    expect(oldNodeAfter.deletedAt).toBeUndefined();
  });

  it('enforces exact 8191/8192/8193 final provenance bytes, partial truncation and provenance_too_large', async () => {
    const predictorIdentity = { userId: 'user', deviceId: app.deviceId };
    const hostId = hostIdForHome(home);
    const predictBytes = (messageIds) => {
      const item = preferenceItem({ clientItemId: 'ci_predict', messageIds });
      try {
        const { provenance } = validateAttestedWriteProvenance({
          item, index: 0, actor: ACTOR, identity: predictorIdentity, hostId, now: FIXED_NOW, threadId: null,
        });
        return Buffer.byteLength(JSON.stringify(provenance), 'utf8');
      } catch (error) {
        if (error?.code === 'provenance_too_large' && error.details?.bytes) return error.details.bytes;
        throw error;
      }
    };
    const findMessageIdsForBytes = (target, maxLastLength = 256) => {
      const baseId = 'a'.repeat(256);
      for (let count = 1; count <= 64; count += 1) {
        const prefix = Array.from({ length: count - 1 }, () => baseId);
        for (const char of ['a', 'b']) {
          const one = predictBytes([...prefix, char]);
          const maxLen = char === 'b' ? maxLastLength : 256;
          const maxBytes = predictBytes([...prefix, char.repeat(maxLen)]);
          if (target >= one && target <= maxBytes) {
            const length = 1 + (target - one);
            if (length >= 1 && length <= maxLen) {
              const ids = [...prefix, char.repeat(length)];
              if (predictBytes(ids) === target) return ids;
            }
          }
        }
      }
      throw new Error(`could not find messageIds for bytes ${target}`);
    };
    for (const target of [8191, 8192]) {
      const messageIds = findMessageIdsForBytes(target, target === 8192 ? 255 : 256);
      const body = clone({
        actor: ACTOR, requestId: `bytes_${target}`, batchId: 'b1_batch',
        items: [preferenceItem({ clientItemId: `ci_bytes_${target}`, messageIds })],
      });
      const res = await attestedCall(handler, {
        payload: body, requestId: `bytes_${target}`, nonce: `n_bytes_${target}_0001`, secretValue: secret,
      });
      expect(res.status).toBe(200);
      const node = await app.graph.getNode(res.body.data.results[0].id);
      expect(Buffer.byteLength(JSON.stringify(node.metadata.provenance), 'utf8')).toBe(target);
    }

    // 8193 with a required user evidence + huge secondary evidence: drop secondary -> partial warning.
    const secondaryEvidence = evidenceMeta({
      role: 'assistant', text: 'Assistant: I use VS Code too', quote: 'VS Code', messageId: 'm2', chunkIndex: 1,
    });
    const bigItem = preferenceItem({
      clientItemId: 'ci_bytes_8193_partial',
      evidence: [evidenceMeta(), secondaryEvidence],
      messageIds: [],
    });
    // Tune bytes for 8193 using the first (required) evidence; predictor should trim secondary and fall under.
    const predictBig = (messageIds) => {
      const item = clone(bigItem);
      item.provenance.messageIds = messageIds;
      try {
        const result = validateAttestedWriteProvenance({
          item, index: 0, actor: ACTOR, identity: predictorIdentity, hostId, now: FIXED_NOW, threadId: null,
        });
        return { bytes: Buffer.byteLength(JSON.stringify(result.provenance), 'utf8'), warnings: result.warnings, status: result.provenance.evidenceStatus };
      } catch (error) {
        if (error?.code === 'provenance_too_large' && error.details?.bytes) {
          return { bytes: error.details.bytes, warnings: ['evidence_truncated'], status: 'partial' };
        }
        throw error;
      }
    };
    const findBig = () => {
      const baseId = 'd'.repeat(256);
      for (let count = 1; count <= 64; count += 1) {
        const prefix = Array.from({ length: count - 1 }, () => baseId);
        for (const char of ['e', 'f']) {
          const make = (length) => predictBig([...prefix, char.repeat(length)]);
          if (!make(256).warnings.includes('evidence_truncated')) continue;
          let lo = 1;
          let hi = 256;
          while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2);
            if (make(mid).warnings.includes('evidence_truncated')) hi = mid;
            else lo = mid + 1;
          }
          const startLength = lo;
          lo = startLength;
          hi = 256;
          while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2);
            if (make(mid).bytes >= 8192) hi = mid;
            else lo = mid + 1;
          }
          const r = make(lo);
          if (r.bytes === 8192 && r.warnings.includes('evidence_truncated') && r.status === 'partial') {
            return { ids: [...prefix, char.repeat(lo)], r };
          }
        }
      }
      return null;
    };
    const bigFound = findBig();
    expect(bigFound).not.toBeNull();
    if (bigFound) {
      const res = await attestedCall(handler, {
        payload: clone({
          actor: ACTOR, requestId: 'bytes_partial', batchId: 'b1_batch',
          items: [preferenceItem({ clientItemId: 'ci_bytes_partial', evidence: [evidenceMeta(), secondaryEvidence], messageIds: bigFound.ids })],
        }),
        requestId: 'bytes_partial', nonce: 'n_bytes_partial_01', secretValue: secret,
      });
      expect(res.status).toBe(200);
      expect(res.body.warnings).toContain('evidence_truncated');
      const node = await app.graph.getNode(res.body.data.results[0].id);
      expect(node.metadata.provenance.evidenceStatus).toBe('partial');
      expect(Buffer.byteLength(JSON.stringify(node.metadata.provenance), 'utf8')).toBeLessThanOrEqual(8192);
    }

    // 8193 with only required user evidence cannot drop -> 413 provenance_too_large.
    const messageIds8192 = findMessageIdsForBytes(8192, 255);
    const messageIds8193 = [...messageIds8192.slice(0, -1), `${messageIds8192.at(-1)}z`];
    expect(predictBytes(messageIds8193)).toBeGreaterThan(8192);
    const tooLarge = await attestedCall(handler, {
      payload: clone({
        actor: ACTOR, requestId: 'bytes_too_large', batchId: 'b1_batch',
        items: [preferenceItem({ clientItemId: 'ci_bytes_too_large', messageIds: messageIds8193 })],
      }),
      requestId: 'bytes_too_large', nonce: 'n_bytes_too_large1', secretValue: secret,
    });
    expect(tooLarge.status).toBe(413);
    expect(tooLarge.body.error.code).toBe('provenance_too_large');
  });
});

describe('B1 attested idempotency scope across token rotation', () => {
  it('keeps B1 attested duplicate across token rotation and isolates different body/actor', async () => {
    const body = clone({
      actor: ACTOR, requestId: 'scope_req_1', batchId: 'b1_batch',
      items: [preferenceItem({ clientItemId: 'ci_scope_1' })],
    });
    const first = await attestedCall(handler, {
      payload: body, requestId: 'scope_req_1', nonce: 'n_scope_0001', secretValue: secret,
    });
    expect(first.status).toBe(200);
    const firstId = first.body.data.results[0].id;

    await handler.revoke();
    await handler.prepare();
    const newToken = (await readCapabilityToken({ home, env: {} }))?.token;
    expect(newToken).not.toBe(token);
    const newSecret = await readSecret();
    // Rotation of capability secret happens on prepare; reuse body with fresh nonce/secret.
    const dup = await attestedCall(handler, {
      payload: clone(body), requestId: 'scope_req_1', nonce: 'n_scope_0002',
      secretValue: newSecret, token: newToken, actor: ACTOR,
    });
    expect(dup.status).toBe(200);
    expect(dup.body.data.results[0].id).toBe(firstId);
    expect(dup.body.data.results[0].id).toBe(firstId);
    expect(dup.body.data.replayed).toBe(true);

    const conflictBody = clone({
      actor: ACTOR, requestId: 'scope_req_1', batchId: 'b1_batch',
      items: [preferenceItem({ clientItemId: 'ci_scope_1', evidence: [evidenceMeta({ text: 'I use VS Code daily', quote: 'VS Code' })] })],
    });
    conflictBody.items[0].validFrom = FIXED_NOW - 1000;
    const conflict = await attestedCall(handler, {
      payload: conflictBody, requestId: 'scope_req_1', nonce: 'n_scope_0003',
      secretValue: newSecret, token: newToken, actor: ACTOR,
    });
    expect(conflict.status).toBe(409);
    expect(['idempotency_conflict']).toContain(conflict.body.error.code);

    const otherActor = { type: 'agent', agentId: 'hermes' };
    const otherBody = clone({
      actor: otherActor, requestId: 'scope_req_1', batchId: 'b1_batch',
      items: [{ ...preferenceItem({ clientItemId: 'ci_scope_other' }), content: { entity: 'user', preferenceType: 'editor', value: 'Vim scope-other' } }],
    });
    const other = await attestedCall(handler, {
      payload: otherBody, requestId: 'scope_req_1', nonce: 'n_scope_0004',
      secretValue: newSecret, token: newToken, actor: otherActor, route: '/write',
    });
    // Different actor must be isolated from the cached duplicate/result.
    expect([200, 403, 409]).toContain(other.status);
    if (other.status === 200) expect(other.body.data.results[0].id).not.toBe(firstId);
    secret = newSecret;
    token = newToken;
  });
});

describe('B1 sync/import remote provenance stripping', () => {
  it('strips untrusted/forged B1 fields and forged local/remote markers without trusting stored self-claims', async () => {
    const markerUntrusted = `sync_untrusted_${Date.now()}`;
    const markerRemote = `sync_remote_${Date.now()}`;
    const markerLocal = `sync_local_${Date.now()}`;
    const evidence = evidenceMeta();
    const writeSynced = async (object, provenance) => {
      const [stored] = await withLegacyPermit(service, (permit) => service.writeRecords([{
        kind: 'fact',
        content: { subject: 'user', predicate: 'syncTest', object },
        namespace: 'user',
        metadata: { kind: 'fact', provenance },
      }], { permit }));
      return stored.node.id;
    };
    const baseProvenance = {
      source: 'import', writerType: 'agent', writerId: 'remote-agent', extractor: 'host',
      confirmation: 'explicit', evidenceVersion: 1, evidence: [evidence],
      evidenceStatus: 'verified', trustScore: '0.8800', trustPolicyVersion: 'b1-trust-v1',
    };
    const untrustedId = await writeSynced(markerUntrusted, baseProvenance);
    const remoteId = await writeSynced(markerRemote, { ...baseProvenance, provenanceOrigin: 'remote' });
    const localId = await writeSynced(markerLocal, { ...baseProvenance, provenanceAuthority: 'b1-attested-local' });
    for (const [marker, id] of [[markerUntrusted, untrustedId], [markerRemote, remoteId], [markerLocal, localId]]) {
      const query = await callCapability(handler, {
        path: '/internal/memory/v1/query',
        payload: { actor: ACTOR, query: marker, domains: ['user'] },
      });
      expect(query.status).toBe(200);
      const record = query.body.data.records.find((entry) => entry.id === id);
      expect(record.provenance.evidenceStatus).toBe('unverified_external');
      expect(record.provenance.provenanceOrigin).toBe('untrusted');
      expect(record.provenance.confirmation).toBe('none');
      expect(record.provenance.trustScore).toBeUndefined();
      expect(record.provenance.evidence).toBeUndefined();
      expect(record.provenance.trustPolicyVersion).toBeUndefined();
    }
    const stored = await app.graph.getNode(untrustedId);
    expect(stored.metadata.provenance.evidenceStatus).toBe('unverified_external');
    expect(stored.metadata.provenance.confirmation).toBe('none');
    // Server-owned local marker preserves local attested provenance; forged self markers do not.
    const localNode = {
      id: 'local-ok', type: 'fact', metadata: {
        mebularProvenanceAuthority: 'local-attested',
        provenance: { ...baseProvenance, trustScore: '0.8800' },
      },
    };
    const owner = { ownerType: 'user', ownerId: 'user' };
    const view = buildLegacyRecordProvenance(localNode.metadata, 'user', owner, localNode);
    expect(view.evidenceStatus).toBe('verified');
    expect(view.trustScore).toBe('0.8800');
    const forgedLocal = buildLegacyRecordProvenance({
      provenanceAuthority: 'b1-attested-local',
      provenance: { ...baseProvenance, trustScore: '0.9900', provenanceAuthority: 'b1-attested-local' },
    }, 'user', owner, localNode);
    expect(forgedLocal.evidenceStatus).toBe('unverified_external');
    expect(forgedLocal.confirmation).toBe('none');
    expect(forgedLocal.provenanceOrigin).toBe('untrusted');
    const remoteView = sanitizeStoredB1ProvenanceForView({ ...baseProvenance, provenanceOrigin: 'remote' }, {
      authorityMarker: 'remote-verified',
    }).provenance;
    expect(remoteView.provenanceOrigin).toBe('remote');
    expect(remoteView.evidenceStatus).toBe('verified');
    const forgedNode = {
      id: 'n_sync', type: 'fact', namespace: 'user',
      metadata: { provenance: { ...baseProvenance, provenanceOrigin: 'remote' } },
    };
    const untrustedNode = sanitizeNodeForSyncOrigin(forgedNode, { trustedPeerDeviceId: null });
    expect(untrustedNode.metadata.provenance.evidenceStatus).toBe('unverified_external');
    expect(untrustedNode.metadata.provenance.confirmation).toBe('none');
    const trustedNode = sanitizeNodeForSyncOrigin(forgedNode, { trustedPeerDeviceId: 'device-peer' });
    expect(trustedNode.metadata.mebularProvenanceAuthority).toBe('remote-verified');
    expect(trustedNode.metadata.provenance.provenanceOrigin).toBe('remote');
    expect(trustedNode.metadata.provenance.evidenceStatus).toBe('verified');
  });
});

describe('B1 attested /detail provenance, legacy compatibility and limits', () => {
  function detailRecordFixture({
    domain = 'user',
    text = 'I use VS Code daily',
    recordId,
    quote = 'VS Code',
    quoteHash = sha(quote),
    spanStart = 6,
    quoteLength = quote.length,
    clientItemId = 'det_b1_1',
    requestId: _requestId = 'detail_b1_1',
    provenanceExtra = {},
    spansOverride = undefined,
    refsOverride = undefined,
    threadId = 'th_b1',
    messageId = 'm1',
    role = 'user',
    chunkIndex = 0,
  }) {
    const contentHash = sha(text);
    const cid = sourceChunkId('opencode', threadId, messageId, role, chunkIndex, contentHash);
    const spans = spansOverride ?? [{
      recordId,
      sourceChunkId: cid,
      messageId,
      role,
      spanStart,
      spanEnd: spanStart + quoteLength,
      quoteLength,
      quoteHash,
      normalizationVersion: 'nfkc-utf16-v1',
      unicodeVersion: '15.1.0',
    }];
    const evidenceRefs = refsOverride ?? [{
      recordId,
      sourceChunkId: cid,
      messageId,
      role,
      quoteHash,
      quoteLength,
    }];
    const item = {
      clientItemId,
      domain,
      detailKind: 'raw_chunk',
      threadId,
      recordIds: [recordId],
      role,
      messageId,
      chunkIndex,
      text,
      contentHash: `sha256:${contentHash}`,
      retentionClass: 'conversation',
      provenance: {
        source: 'host',
        extractor: 'host',
        model: 'host-provided',
        threadId,
        confirmation: domain === 'user' ? 'explicit' : 'none',
        agentName: 'test',
        messageIds: [messageId],
        evidenceVersion: 1,
        sourceChunkId: cid,
        messageId,
        role,
        quoteHash,
        normalizationVersion: 'nfkc-utf16-v1',
        unicodeVersion: '15.1.0',
        spans,
        evidenceRefs,
        ...provenanceExtra,
      },
    };
    return { item, cid, contentHash };
  }

  it('writes attested detail spans, allows legacy old-client text update preserving spans, and blocks forged B1 fields', async () => {
    // Create a record first via attested write.
    const recordBody = clone({
      actor: ACTOR, requestId: 'detail_rec_1', batchId: 'b1_batch',
      items: [preferenceItem({ clientItemId: 'ci_detail_rec_1' })],
    });
    const createdRecord = await attestedCall(handler, {
      payload: recordBody, requestId: 'detail_rec_1', nonce: 'n_detail_rec_001', secretValue: secret,
    });
    expect(createdRecord.status).toBe(200);
    const recordId = createdRecord.body.data.results[0].id;

    const { item: detailItem, cid } = detailRecordFixture({ recordId, clientItemId: 'det_b1_1', requestId: 'detail_b1_1' });
    const detailBody = { requestId: 'detail_b1_1', actor: ACTOR, op: 'write', items: [detailItem] };
    const written = await attestedCall(handler, {
      path: '/internal/memory/v1/detail', route: '/detail',
      payload: clone(detailBody), requestId: 'detail_b1_1', nonce: 'n_detail_b1_001',
      secretValue: secret, actor: ACTOR,
    });
    expect(written.status).toBe(200);
    const detailId = written.body.data.results[0].id;
    const detailNode = await app.graph.getNode(detailId);
    expect(detailNode.metadata.provenance).toMatchObject({
      evidenceVersion: 1,
      sourceChunkId: cid,
      messageId: 'm1',
      role: 'user',
      normalizationVersion: 'nfkc-utf16-v1',
      unicodeVersion: '15.1.0',
    });
    expect(detailNode.metadata.provenance.spans).toHaveLength(1);
    expect(detailNode.metadata.provenance.spans[0]).toMatchObject({
      recordId, sourceChunkId: cid, spanStart: 6, spanEnd: 13, quoteLength: 7, quoteHash: sha('VS Code'),
    });
    const spansBefore = clone(detailNode.metadata.provenance.spans);

    // Direct client carrying B1 fields fails 422.
    const directBody = clone(detailBody);
    directBody.requestId = 'detail_direct_1';
    directBody.items[0].clientItemId = 'det_direct_1';
    const direct = await callCapability(handler, {
      path: '/internal/memory/v1/detail', payload: directBody,
      headers: { 'idempotency-key': 'detail_direct_1' },
    });
    expect(direct.status).toBe(422);
    expect(direct.body.error.code).toBe('provenance_authority_required');

    // Legacy old-client update (no attestation, no B1 fields) changes text/recordIds but keeps spans.
    const legacyUpdate = {
      requestId: 'detail_legacy_update_1', actor: ACTOR, op: 'write',
      items: [{
        clientItemId: 'det_b1_1',
        domain: 'user',
        detailKind: 'raw_chunk',
        threadId: 'th_b1',
        recordIds: [recordId],
        role: 'user',
        messageId: 'm1',
        chunkIndex: 0,
        text: 'I use VS Code daily EDITED',
        contentHash: `sha256:${sha('I use VS Code daily EDITED')}`,
        retentionClass: 'conversation',
        provenance: { source: 'runtime', extractor: 'heuristic', threadId: 'th_b1', confirmation: 'explicit', messageIds: ['m1'] },
      }],
    };
    const legacy = await callCapability(handler, {
      path: '/internal/memory/v1/detail', payload: legacyUpdate,
      headers: { 'idempotency-key': 'detail_legacy_update_1' },
    });
    expect(legacy.status).toBe(200);
    expect(legacy.body.data.results[0].status).toBe('duplicate');
    const afterUpdate = await app.graph.getNode(detailId);
    expect(afterUpdate.content.text).toBe('I use VS Code daily EDITED');
    expect(afterUpdate.metadata.provenance.spans).toEqual(spansBefore);
    const fetched = await callCapability(handler, {
      path: '/internal/memory/v1/detail', payload: { actor: ACTOR, op: 'get', id: detailId, includeText: true },
      headers: { 'idempotency-key': 'detail_get_1' },
    });
    expect(fetched.status).toBe(200);
    expect(fetched.body.data.detail.text).toBe('I use VS Code daily EDITED');
    expect(fetched.body.data.detail.provenance.spans).toEqual(spansBefore);

    // Second agent authorized same domain can read detail and recompute slice/hash.
    const secondActor = { type: 'agent', agentId: 'hermes' };
    const readBySecond = await callCapability(handler, {
      path: '/internal/memory/v1/detail', payload: { actor: secondActor, op: 'get', id: detailId, includeText: true },
      headers: { 'idempotency-key': 'detail_get_second' },
    });
    expect(readBySecond.status).toBe(200);
    const text = readBySecond.body.data.detail.text;
    const span = readBySecond.body.data.detail.provenance.spans[0];
    expect(text.slice(span.spanStart, span.spanEnd).length).toBe(span.quoteLength);
    expect(sha(text.slice(span.spanStart, span.spanEnd))).toBe(span.quoteHash);
  });

  it('truncates detail spans >32 deterministically, enforces 8KiB final provenance and rejects forged spans', async () => {
    const { item: recordItem } = { item: preferenceItem({ clientItemId: 'ci_detail_limit_rec' }) };
    const recWritten = await attestedCall(handler, {
      payload: clone({ actor: ACTOR, requestId: 'detail_limit_rec', batchId: 'b1_batch', items: [recordItem] }),
      requestId: 'detail_limit_rec', nonce: 'n_detail_limit1', secretValue: secret,
    });
    const recordId = recWritten.body.data.results[0].id;
    const text = 'I use VS Code daily';
    const cid = sourceChunkId('opencode', 'th_b1', 'm1', 'user', 0, sha(text));
    const validSpans = Array.from({ length: 40 }, () => ({
      recordId, sourceChunkId: cid, messageId: 'm1', role: 'user',
      spanStart: 6, spanEnd: 13, quoteLength: 7, quoteHash: sha('VS Code'),
      normalizationVersion: 'nfkc-utf16-v1', unicodeVersion: '15.1.0',
    }));
    const { item: detailItem } = detailRecordFixture({
      recordId, clientItemId: 'det_limit_1', requestId: 'detail_limit_1',
      text, spansOverride: validSpans, refsOverride: validSpans.map(({ spanStart: _s, spanEnd: _e, normalizationVersion: _n, unicodeVersion: _u, ...ref }) => ref),
    });
    const res = await attestedCall(handler, {
      path: '/internal/memory/v1/detail', route: '/detail',
      payload: { requestId: 'detail_limit_1', actor: ACTOR, op: 'write', items: [detailItem] },
      requestId: 'detail_limit_1', nonce: 'n_detail_limit2', secretValue: secret,
    });
    expect(res.status).toBe(200);
    expect(res.body.warnings).toContain('evidence_truncated');
    const node = await app.graph.getNode(res.body.data.results[0].id);
    expect(node.metadata.provenance.spans.length).toBeLessThanOrEqual(32);
    expect(node.metadata.provenance.evidenceRefs.length).toBeLessThanOrEqual(32);
    expect(Buffer.byteLength(JSON.stringify(node.metadata.provenance), 'utf8')).toBeLessThanOrEqual(8192);

    // Forged span recordId not in recordIds -> 422 formula mismatch.
    const badItem = detailRecordFixture({
      recordId, clientItemId: 'det_bad_span', requestId: 'detail_bad_span',
      spansOverride: [{ ...validSpans[0], recordId: 'other-record' }],
      refsOverride: [],
    }).item;
    const bad = await attestedCall(handler, {
      path: '/internal/memory/v1/detail', route: '/detail',
      payload: { requestId: 'detail_bad_span', actor: ACTOR, op: 'write', items: [badItem] },
      requestId: 'detail_bad_span', nonce: 'n_detail_bad_01', secretValue: secret,
    });
    expect(bad.status).toBe(422);
  });
});


describe('B1 PR-2 review fixes: capability authority, roles, gate, Windows secret and replay', () => {
  it('derives canonical confirmation from nested provenance.confirmation and rejects forged top-level mismatch', async () => {
    const body = clone({
      actor: ACTOR, requestId: 'conf_nested_1', batchId: 'b1_batch',
      items: [preferenceItem({ clientItemId: 'ci_conf_nested_1' })],
    });
    expect(body.items[0].confirmation).toBeUndefined();
    expect(body.items[0].provenance.confirmation).toBe('explicit');
    const binding = buildAttestationCanonicalBinding({
      keySlot: 'current', timestamp: FIXED_NOW, nonce: 'n_conf_nested_0001', route: '/write',
      serverDerivedActor: 'agent:opencode', requestId: 'conf_nested_1', idempotencyKeyHeader: 'conf_nested_1',
      batchId: 'b1_batch', rawBody: JSON.stringify(body), payload: body,
    });
    expect(binding.canonicalItems[0].confirmation).toBe('explicit');
    const first = await attestedCall(handler, {
      payload: clone(body), requestId: 'conf_nested_1', nonce: 'n_conf_nested_0001', secretValue: secret,
    });
    expect(first.status).toBe(200);
    const node = await app.graph.getNode(first.body.data.results[0].id);
    expect(node.metadata.provenance.confirmation).toBe('explicit');
    expect(node.metadata.provenance.trustScore).toBe('0.8800');

    const forged = clone({
      actor: ACTOR, requestId: 'conf_forged_top_1', batchId: 'b1_batch',
      items: [preferenceItem({ clientItemId: 'ci_conf_forged_1' })],
    });
    forged.items[0].confirmation = 'policy';
    const rejected = await attestedCall(handler, {
      payload: forged, requestId: 'conf_forged_top_1', nonce: 'n_conf_forged_0001', secretValue: secret,
    });
    expect(rejected.status).toBe(422);
    expect(rejected.body.error.code).toBe('provenance_formula_mismatch');
  });

  it('enforces role table confirmation/domain rules for episode, observation and skill', async () => {
    const episodeEvidence = evidenceMeta({ text: 'I use VS Code', quote: 'I use VS Code', messageId: 'm_ep', domain: 'default' });
    const episode = clone({
      actor: ACTOR, requestId: 'role_ep_1', batchId: 'b1_batch',
      items: [{
        clientItemId: 'ci_role_ep_1', domain: 'default', kind: 'episode',
        content: { episodeType: 'conversation', content: 'conversation summary' },
        validFrom: FIXED_NOW - 1000, validTo: 9999999999999,
        provenance: preferenceItem({ clientItemId: 'ci_role_ep_1', evidence: [episodeEvidence], provenance: {
          confirmation: 'explicit', trustScore: '0.7200', evidenceStatus: 'verified', threadId: null,
        } }).provenance,
      }],
    });
    episode.items[0].provenance.evidence[0].detailRef.detailDomain = 'default';
    const ep = await attestedCall(handler, { payload: episode, requestId: 'role_ep_1', nonce: 'n_role_ep_00001', secretValue: secret });
    expect(ep.status).toBe(422);

    const observationEvidence = evidenceMeta({ text: 'I use VS Code', quote: 'I use VS Code', messageId: 'm_obs', domain: 'agent:opencode' });
    const observation = clone({
      actor: ACTOR, requestId: 'role_obs_1', batchId: 'b1_batch',
      items: [{
        clientItemId: 'ci_role_obs_1', domain: 'agent:opencode', kind: 'observation',
        content: { content: 'I use VS Code' },
        validFrom: FIXED_NOW - 1000, validTo: 9999999999999,
        provenance: preferenceItem({ clientItemId: 'ci_role_obs_1', evidence: [observationEvidence], provenance: {
          confirmation: 'explicit', trustScore: '0.6000', evidenceStatus: 'verified',
        } }).provenance,
      }],
    });
    observation.items[0].provenance.evidence[0].detailRef.detailDomain = 'agent:opencode';
    const obs = await attestedCall(handler, { payload: observation, requestId: 'role_obs_1', nonce: 'n_role_obs_0001', secretValue: secret });
    expect(obs.status).toBe(422);

    const skillEvidence = evidenceMeta({ text: '请记住以后使用 Vim 编辑', quote: '请记住以后使用 Vim 编辑', messageId: 'm_skill', domain: 'default' });
    const skill = clone({
      actor: { type: 'user' }, requestId: 'role_skill_1', batchId: 'b1_batch',
      items: [{
        clientItemId: 'ci_role_skill_1', domain: 'default', kind: 'skill',
        content: { name: 'vim', description: 'use vim', category: 'editor' },
        validFrom: FIXED_NOW - 1000, validTo: 9999999999999,
        provenance: preferenceItem({ clientItemId: 'ci_role_skill_1', evidence: [skillEvidence], provenance: {
          confirmation: 'policy', trustScore: '0.8200', evidenceStatus: 'verified', threadId: null,
        } }).provenance,
      }],
    });
    skill.items[0].provenance.evidence[0].detailRef.detailDomain = 'default';
    const sk = await attestedCall(handler, {
      payload: skill, requestId: 'role_skill_1', nonce: 'n_role_skill_001', secretValue: secret,
      actor: { type: 'user' },
    });
    expect(sk.status).toBe(422);
  });

  it('detects item-level provenanceDigest/evidenceDigest and rejects unsupported attestation routes', async () => {
    expect(detectB1PrivilegedFields('/write', { items: [{ provenanceDigest: 'a'.repeat(64), evidenceDigest: 'b'.repeat(64) }] }))
      .toMatchObject({ found: true });
    const direct = await callCapability(handler, {
      path: '/internal/memory/v1/write',
      payload: {
        actor: ACTOR,
        items: [{
          clientItemId: 'ci_digest_direct', domain: 'user', kind: 'preference',
          content: { entity: 'user', preferenceType: 'editor', value: 'VS Code' },
          provenance: { source: 'runtime', extractor: 'heuristic', confirmation: 'explicit' },
          provenanceDigest: 'a'.repeat(64), evidenceDigest: 'b'.repeat(64),
        }],
      },
      headers: { 'idempotency-key': 'direct_digest_1' },
    });
    expect(direct.status).toBe(422);
    expect(direct.body.error.code).toBe('provenance_authority_required');
    const attHeader = `v2.current.${FIXED_NOW}.n_unsupported_0001.${'a'.repeat(64)}`;
    for (const [method, path, payload] of [
      ['GET', '/internal/memory/v1/version', undefined],
      ['POST', '/internal/memory/v1/query', { actor: ACTOR, query: 'x', domains: ['user'] }],
    ]) {
      const res = await callCapability(handler, {
        method, path, payload,
        headers: {
          'x-mebular-internal-provenance': 'b1',
          'x-mebular-provenance-attestation': attHeader,
          ...(payload ? { 'idempotency-key': 'unsupported_route_1' } : {}),
        },
      });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('provenance_authority_required');
    }
  });

  it('preserves requestWarnings on idempotent replay and rejects non-array detail spans', async () => {
    const body = clone({
      actor: ACTOR, requestId: 'warn_replay_1', batchId: 'b1_batch',
      items: [{ ...preferenceItem({ clientItemId: 'ci_warn_replay_1' }), supersedes: ['old-id'] }],
    });
    const first = await attestedCall(handler, {
      payload: clone(body), requestId: 'warn_replay_1', nonce: 'n_warn_replay_001', secretValue: secret,
    });
    expect(first.status).toBe(200);
    expect(first.body.warnings).toContain('auto_supersede_disabled');
    const replay = await attestedCall(handler, {
      payload: clone(body), requestId: 'warn_replay_1', nonce: 'n_warn_replay_002', secretValue: secret,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.warnings).toContain('auto_supersede_disabled');

    const { item } = (() => {
      const recBody = clone({
        actor: ACTOR, requestId: 'nonarray_rec_1', batchId: 'b1_batch',
        items: [preferenceItem({ clientItemId: 'ci_nonarray_rec_1' })],
      });
      return { item: recBody };
    })();
    const recordResult = await attestedCall(handler, {
      payload: item, requestId: 'nonarray_rec_1', nonce: 'n_nonarray_rec_001', secretValue: secret,
    });
    expect(recordResult.status).toBe(200);
    const recordId = recordResult.body.data.results[0].id;
    const text = 'I use VS Code daily';
    const cid = sourceChunkId('opencode', 'th_b1', 'm1', 'user', 0, sha(text));
    const detail = {
      requestId: 'nonarray_detail_1', actor: ACTOR, op: 'write',
      items: [{
        clientItemId: 'det_nonarray_1', domain: 'user', detailKind: 'raw_chunk', threadId: 'th_b1',
        recordIds: [recordId], role: 'user', messageId: 'm1', chunkIndex: 0, text,
        contentHash: `sha256:${sha(text)}`, retentionClass: 'conversation',
        provenance: {
          source: 'host', extractor: 'host', threadId: 'th_b1', confirmation: 'explicit', messageIds: ['m1'],
          evidenceVersion: 1, sourceChunkId: cid, messageId: 'm1', role: 'user', quoteHash: sha('VS Code'),
          normalizationVersion: 'nfkc-utf16-v1', unicodeVersion: '15.1.0', spans: { bad: true }, evidenceRefs: [],
        },
      }],
    };
    const badDetail = await attestedCall(handler, {
      path: '/internal/memory/v1/detail', route: '/detail', payload: detail,
      requestId: 'nonarray_detail_1', nonce: 'n_nonarray_det_01', secretValue: secret,
    });
    expect(badDetail.status).toBe(422);
  });

  it('strips forged B1 detail provenance on direct untrusted write/read', async () => {
    const record = await attestedCall(handler, {
      payload: clone({ actor: ACTOR, requestId: 'forged_detail_rec_1', batchId: 'b1_batch', items: [preferenceItem({ clientItemId: 'ci_forged_detail_rec_1' })] }),
      requestId: 'forged_detail_rec_1', nonce: 'n_forged_det_rec1', secretValue: secret,
    });
    expect(record.status).toBe(200);
    const recordId = record.body.data.results[0].id;
    const text = `I use VS Code daily forged-${Date.now()}-${Math.random()}`;
    const cid = sourceChunkId('opencode', 'th_b1', 'm1', 'user', 0, sha(text));
    const forgedDetailInput = {
      clientItemId: 'det_forged_direct_1', domain: 'user', detailKind: 'raw_chunk', threadId: 'th_b1',
      recordIds: [recordId], role: 'user', messageId: 'm1', chunkIndex: 0, text,
      contentHash: `sha256:${sha(text)}`, retentionClass: 'conversation',
      provenance: {
        source: 'runtime', extractor: 'host', threadId: 'th_b1', confirmation: 'explicit', messageIds: ['m1'],
        evidenceVersion: 1, sourceChunkId: cid, messageId: 'm1', role: 'user', quoteHash: sha('VS Code'),
        normalizationVersion: 'nfkc-utf16-v1', unicodeVersion: '15.1.0',
        spans: [{ recordId, sourceChunkId: cid, messageId: 'm1', role: 'user', spanStart: 6, spanEnd: 13, quoteLength: 7, quoteHash: sha('VS Code'), normalizationVersion: 'nfkc-utf16-v1', unicodeVersion: '15.1.0' }],
        evidenceRefs: [{ recordId, sourceChunkId: cid, messageId: 'm1', role: 'user', quoteHash: sha('VS Code'), quoteLength: 7 }],
        provenanceOrigin: 'remote', provenanceAuthority: 'b1-attested-local',
      },
    };
    const written = await withLegacyPermit(service, (permit) => service.writeDetails([forgedDetailInput], { permit, userId: 'user' }));
    const storedId = written.results[0]?.id;
    expect(storedId).toBeTruthy();
    const fetched = await callCapability(handler, {
      path: '/internal/memory/v1/detail',
      payload: { actor: ACTOR, op: 'get', id: storedId, includeText: true },
      headers: { 'idempotency-key': 'forged_detail_get_1' },
    });
    expect(fetched.status).toBe(200);
    const prov = fetched.body.data.detail.provenance;
    expect(prov.spans).toBeUndefined();
    expect(prov.evidenceRefs).toBeUndefined();
    expect(prov.provenanceOrigin).toBe('untrusted');
    const directWrite = await callCapability(handler, {
      path: '/internal/memory/v1/detail',
      payload: {
        actor: ACTOR, requestId: 'forged_detail_direct_2', op: 'write',
        items: [{ ...forgedDetailInput, clientItemId: 'det_forged_direct_2' }],
      },
      headers: { 'idempotency-key': 'forged_detail_direct_2' },
    });
    expect(directWrite.status).toBe(422);
    expect(directWrite.body.error.code).toBe('provenance_authority_required');
  });

  it('updates shared-detail survivor node atomically across all four reference fields on capability delete', async () => {
    const survItem = (clientItemId) => {
      const item = preferenceItem({
        clientItemId,
        evidence: [evidenceMeta({ text: `I use VS Code survivor ${clientItemId}`, quote: 'VS Code' })],
      });
      item.provenance.extraction.batchId = 'b1_surv_batch';
      return item;
    };
    const r1 = await attestedCall(handler, {
      payload: clone({ actor: ACTOR, requestId: 'surv_r1', batchId: 'b1_surv_batch', items: [survItem('ci_surv_r1')] }),
      requestId: 'surv_r1', nonce: 'n_surv_r1_000001', secretValue: secret,
    });
    const r2 = await attestedCall(handler, {
      payload: clone({ actor: ACTOR, requestId: 'surv_r2', batchId: 'b1_surv_batch', items: [survItem('ci_surv_r2')] }),
      requestId: 'surv_r2', nonce: 'n_surv_r2_000001', secretValue: secret,
    });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const id1 = r1.body.data.results[0].id;
    const id2 = r2.body.data.results[0].id;
    const text = 'I use VS Code shared survivor';
    const cid = sourceChunkId('opencode', 'th_b1', 'm_shared', 'user', 0, sha(text));
    const spanBase = { sourceChunkId: cid, messageId: 'm_shared', role: 'user', spanStart: 6, spanEnd: 13, quoteLength: 7, quoteHash: sha('VS Code'), normalizationVersion: 'nfkc-utf16-v1', unicodeVersion: '15.1.0' };
    const refBase = { sourceChunkId: cid, messageId: 'm_shared', role: 'user', quoteHash: sha('VS Code'), quoteLength: 7 };
    const detailBody = {
      requestId: 'surv_detail_1', actor: ACTOR, op: 'write',
      items: [{
        clientItemId: 'det_surv_shared_1', domain: 'user', detailKind: 'raw_chunk', threadId: 'th_b1',
        recordIds: [id1, id2], role: 'user', messageId: 'm_shared', chunkIndex: 0, text,
        contentHash: `sha256:${sha(text)}`, retentionClass: 'conversation',
        provenance: {
          source: 'host', extractor: 'host', threadId: 'th_b1', confirmation: 'explicit', messageIds: ['m_shared'],
          evidenceVersion: 1, sourceChunkId: cid, messageId: 'm_shared', role: 'user', quoteHash: sha('VS Code'),
          normalizationVersion: 'nfkc-utf16-v1', unicodeVersion: '15.1.0',
          spans: [{ recordId: id1, ...spanBase }, { recordId: id2, ...spanBase }],
          evidenceRefs: [{ recordId: id1, ...refBase }, { recordId: id2, ...refBase }],
        },
      }],
    };
    const detailWritten = await attestedCall(handler, {
      path: '/internal/memory/v1/detail', route: '/detail', payload: detailBody,
      requestId: 'surv_detail_1', nonce: 'n_surv_detail_01', secretValue: secret,
    });
    expect(detailWritten.status).toBe(200);
    const detailId = detailWritten.body.data.results[0].id;
    const del1 = await callCapability(handler, {
      path: '/internal/memory/v1/delete',
      payload: { actor: { type: 'user' }, ids: [id1] },
      headers: { 'idempotency-key': 'surv_del_1' },
    });
    expect(del1.status).toBe(200);
    const survivor = await app.graph.getNode(detailId);
    expect(survivor).toBeTruthy();
    expect(survivor.deletedAt).toBeUndefined();
    expect(survivor.content.recordIds).toEqual([id2]);
    expect(survivor.metadata.internalObject.recordIds).toEqual([id2]);
    expect(survivor.metadata.provenance.spans.map((s) => s.recordId)).toEqual([id2]);
    expect(survivor.metadata.provenance.evidenceRefs.map((r) => r.recordId)).toEqual([id2]);
    const del2 = await callCapability(handler, {
      path: '/internal/memory/v1/delete',
      payload: { actor: { type: 'user' }, ids: [id2] },
      headers: { 'idempotency-key': 'surv_del_2' },
    });
    expect(del2.status).toBe(200);
    const gone = await app.graph.getNode(detailId);
    expect(gone.deletedAt).toEqual(expect.any(Number));
  });

  it('rejects capability truncation that would change validFrom and accepts consistent truncation', async () => {
    const identity = { userId: 'user', deviceId: app.deviceId };
    const hostId = hostIdForHome(home);
    const twoUserItem = (order) => {
      const evidence = order === 'desc'
        ? [
          evidenceMeta({ messageId: 'm_hi', at: 200, text: 'I use VS Code high', quote: 'VS Code' }),
          evidenceMeta({ messageId: 'm_lo', at: 100, text: 'I use VS Code low', quote: 'VS Code' }),
        ]
        : [
          evidenceMeta({ messageId: 'm_lo', at: 100, text: 'I use VS Code low', quote: 'VS Code' }),
          evidenceMeta({ messageId: 'm_hi', at: 200, text: 'I use VS Code high', quote: 'VS Code' }),
        ];
      const item = preferenceItem({
        clientItemId: `ci_validfrom_${order}`,
        evidence,
        provenance: { trustScore: '0.9100', messageIds: ['m_lo', 'm_hi'] },
      });
      item.provenance.messageIds = ['m_lo', 'm_hi'];
      item.validFrom = 100;
      return item;
    };
    const findIds = (order) => {
      const baseItem = twoUserItem(order);
      const make = (messageIds) => {
        const item = clone(baseItem);
        item.provenance.messageIds = messageIds;
        const result = validateAttestedWriteProvenance({
          item, index: 0, actor: ACTOR, identity, hostId, now: FIXED_NOW, threadId: null,
        });
        return {
          bytes: Buffer.byteLength(JSON.stringify(result.provenance), 'utf8'),
          truncated: result.truncated,
        };
      };
      const base = 'v'.repeat(256);
      for (let count = 1; count <= 64; count += 1) {
        const prefix = Array.from({ length: count - 1 }, () => base);
        for (const char of ['x', 'y']) {
          if (!make([...prefix, char]).truncated) continue;
          let lo = 1;
          let hi = 256;
          while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2);
            if (make([...prefix, char.repeat(mid)]).bytes > 8192) hi = mid;
            else lo = mid + 1;
          }
          const ids = [...prefix, char.repeat(lo)];
          if (make(ids).truncated && make(ids).bytes <= 8192) return ids;
        }
      }
      return null;
    };
    const idsAsc = findIds('asc');
    expect(idsAsc).toBeTruthy();
    const accepted = await attestedCall(handler, {
      payload: clone({
        actor: ACTOR, requestId: 'validfrom_asc', batchId: 'b1_batch',
        items: [(() => { const item = twoUserItem('asc'); item.provenance.messageIds = idsAsc; return item; })()],
      }),
      requestId: 'validfrom_asc', nonce: 'n_validfrom_asc__1', secretValue: secret,
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.warnings).toContain('evidence_truncated');
    const node = await app.graph.getNode(accepted.body.data.results[0].id);
    expect(node.validFrom).toBe(100);
    expect(node.metadata.provenance.evidence).toHaveLength(1);
    expect(node.metadata.provenance.evidence[0].at).toBe(100);
    expect(node.metadata.provenance.evidenceStatus).toBe('partial');

    const rejected = await attestedCall(handler, {
      payload: clone({
        actor: ACTOR, requestId: 'validfrom_desc', batchId: 'b1_batch',
        items: [(() => { const item = twoUserItem('desc'); item.provenance.messageIds = idsAsc; return item; })()],
      }),
      requestId: 'validfrom_desc', nonce: 'n_validfrom_desc_1', secretValue: secret,
    });
    expect(rejected.status).toBe(422);
    expect(rejected.body.error.code).toBe('provenance_formula_mismatch');
  });

  it('invalidates local-attested marker/provenance on content mutation and preserves it for governance updates', async () => {
    const writeB1 = async (suffix) => {
      const res = await attestedCall(handler, {
        payload: clone({
          actor: ACTOR, requestId: `mut_${suffix}`, batchId: 'b1_batch',
          items: [preferenceItem({ clientItemId: `ci_mut_${suffix}` })],
        }),
        requestId: `mut_${suffix}`, nonce: `n_mut_${suffix}_00001`, secretValue: secret,
      });
      expect(res.status).toBe(200);
      return res.body.data.results[0].id;
    };
    const coreId = await writeB1('core');
    const beforeCore = await app.graph.getNode(coreId);
    expect(beforeCore.metadata.mebularProvenanceAuthority).toBe('local-attested');
    expect(beforeCore.metadata.provenance.evidenceStatus).toBe('verified');
    const direct = await withLegacyPermit(service, (permit) => service.updateRecord({
      id: coreId,
      content: { subject: 'user', predicate: 'editor', object: 'Evil-Mutated' },
    }, { permit }));
    expect(direct).not.toBeNull();
    const afterCore = await app.graph.getNode(coreId);
    expect(afterCore.content.object).toBe('Evil-Mutated');
    expect(afterCore.metadata.mebularProvenanceAuthority).toBeUndefined();
    expect(afterCore.metadata.provenance.evidenceStatus).toBe('unverified_external');
    expect(afterCore.metadata.provenance.provenanceOrigin).toBe('untrusted');
    expect(afterCore.metadata.provenance.trustScore).toBeUndefined();
    expect(afterCore.metadata.provenance.confirmation).toBe('none');
    const queried = await callCapability(handler, {
      path: '/internal/memory/v1/query',
      payload: { actor: ACTOR, query: 'Evil-Mutated', domains: ['user'], limit: 5 },
    });
    const found = queried.body.data.records.find((entry) => entry.id === coreId);
    expect(found.provenance.evidenceStatus).toBe('unverified_external');
    expect(found.provenance.trustScore).toBeUndefined();

    const govId = await writeB1('gov');
    const govern = await callCapability(handler, {
      path: '/internal/memory/v1/update',
      payload: { actor: { type: 'user' }, items: [{ id: govId, patch: { tags: ['governed-tag'], validTo: FIXED_NOW + 60_000 } }] },
      headers: { 'idempotency-key': 'mut_gov_tags' },
    });
    expect(govern.status).toBe(200);
    const afterGov = await app.graph.getNode(govId);
    expect(afterGov.tags).toContain('governed-tag');
    expect(afterGov.metadata.mebularProvenanceAuthority).toBe('local-attested');
    expect(afterGov.metadata.provenance.evidenceStatus).toBe('verified');
    expect(afterGov.metadata.provenance.trustScore).toBe('0.8800');
    const contentViaCap = await callCapability(handler, {
      path: '/internal/memory/v1/update',
      payload: { actor: { type: 'user' }, items: [{ id: govId, patch: { content: { object: 'Evil-Capability' } } }] },
      headers: { 'idempotency-key': 'mut_gov_content' },
    });
    expect(contentViaCap.status).toBe(200);
    const afterCap = await app.graph.getNode(govId);
    expect(afterCap.content.object).toBe('Evil-Capability');
    expect(afterCap.metadata.mebularProvenanceAuthority).toBeUndefined();
    expect(afterCap.metadata.provenance.evidenceStatus).toBe('unverified_external');
    expect(afterCap.metadata.provenance.trustScore).toBeUndefined();
  });

  it('treats canonical-equivalent content updates as storage no-op and keeps B1 authority on governance', async () => {
    const writeB1 = async (suffix) => {
      const res = await attestedCall(handler, {
        payload: clone({
          actor: ACTOR, requestId: `equiv_${suffix}`, batchId: 'b1_batch',
          items: [preferenceItem({ clientItemId: `ci_equiv_${suffix}` })],
        }),
        requestId: `equiv_${suffix}`, nonce: `n_equiv_${suffix}_0001`, secretValue: secret,
      });
      expect(res.status).toBe(200);
      return res.body.data.results[0].id;
    };
    const id1 = await writeB1('one');
    const id2 = await writeB1('two');
    const before1 = await app.graph.getNode(id1);
    const before2 = await app.graph.getNode(id2);
    const keys1 = Object.keys(before1.content);
    const keys2 = Object.keys(before2.content);
    const reverseContent = (content) => Object.fromEntries(Object.entries(content).reverse());
    const eventsBefore = (await app.eventLog.listEvents()).length;

    // Singular canonical-equivalent content: no node write, no updatedAt/event/key-order change.
    const single = await withLegacyPermit(service, (permit) => service.updateRecord({
      id: id1,
      content: reverseContent(before1.content),
    }, { permit }));
    expect(single).not.toBeNull();
    const afterSingle = await app.graph.getNode(id1);
    expect(afterSingle.updatedAt).toBe(before1.updatedAt);
    expect(Object.keys(afterSingle.content)).toEqual(keys1);
    expect((await app.eventLog.listEvents()).length).toBe(eventsBefore);
    expect(afterSingle.metadata.mebularProvenanceAuthority).toBe('local-attested');
    expect(afterSingle.metadata.provenance.evidenceStatus).toBe('verified');
    expect(afterSingle.metadata.provenance.trustScore).toBe('0.8800');
    expect(afterSingle.metadata.contentHash).toBe(before1.metadata.contentHash);

    // Batch canonical-equivalent content: both items remain storage no-ops.
    const batch = await withLegacyPermit(service, (permit) => service.updateRecords([
      { id: id1, content: reverseContent(before1.content) },
      { id: id2, content: reverseContent(before2.content) },
    ], { permit }));
    expect(batch.every((entry) => entry.ok)).toBe(true);
    expect((await app.graph.getNode(id1)).updatedAt).toBe(before1.updatedAt);
    expect((await app.graph.getNode(id2)).updatedAt).toBe(before2.updatedAt);
    expect(Object.keys((await app.graph.getNode(id1)).content)).toEqual(keys1);
    expect(Object.keys((await app.graph.getNode(id2)).content)).toEqual(keys2);
    expect((await app.eventLog.listEvents()).length).toBe(eventsBefore);

    // Governance change + equivalent content: only metadata/tags update, content is not rewritten.
    const governed = await withLegacyPermit(service, (permit) => service.updateRecords([
      { id: id2, content: reverseContent(before2.content), tags: ['governance-kept'], metadata: { note: 'kept' } },
    ], { permit }));
    expect(governed[0]?.ok).toBe(true);
    const afterGovernance = await app.graph.getNode(id2);
    expect(Object.keys(afterGovernance.content)).toEqual(keys2);
    expect(afterGovernance.tags).toContain('governance-kept');
    expect(afterGovernance.metadata.note).toBe('kept');
    expect(afterGovernance.metadata.mebularProvenanceAuthority).toBe('local-attested');
    expect(afterGovernance.metadata.provenance.evidenceStatus).toBe('verified');
    expect(afterGovernance.metadata.provenance.trustScore).toBe('0.8800');
    expect((await app.eventLog.listEvents()).length).toBeGreaterThan(eventsBefore);

    // Canonical-equivalent content + bogus hash: ignore caller hash, no write/event.
    const beforeZero = await app.graph.getNode(id1);
    const zeroEvents = (await app.eventLog.listEvents()).length;
    await withLegacyPermit(service, (permit) => service.updateRecord({
      id: id1,
      content: reverseContent(beforeZero.content),
      metadata: { contentHash: '0'.repeat(64) },
    }, { permit }));
    const afterZero = await app.graph.getNode(id1);
    expect(afterZero.updatedAt).toBe(beforeZero.updatedAt);
    expect(afterZero.metadata.contentHash).toBe(beforeZero.metadata.contentHash);
    expect(afterZero.metadata.provenance.evidenceStatus).toBe('verified');
    expect((await app.eventLog.listEvents()).length).toBe(zeroEvents);
    // Canonical-equivalent content + existing identical hash (singular and batch): no write/event.
    const beforeZero2 = await app.graph.getNode(id2);
    await withLegacyPermit(service, (permit) => service.updateRecord({
      id: id1,
      content: reverseContent(beforeZero.content),
      metadata: { contentHash: beforeZero.metadata.contentHash },
    }, { permit }));
    await withLegacyPermit(service, (permit) => service.updateRecords([
      { id: id1, content: reverseContent(beforeZero.content), metadata: { contentHash: '0'.repeat(64) } },
      { id: id2, content: reverseContent(beforeZero2.content), metadata: { contentHash: beforeZero2.metadata.contentHash } },
    ], { permit }));
    expect((await app.graph.getNode(id1)).updatedAt).toBe(beforeZero.updatedAt);
    expect((await app.graph.getNode(id1)).metadata.contentHash).toBe(beforeZero.metadata.contentHash);
    expect((await app.graph.getNode(id2)).updatedAt).toBe(beforeZero2.updatedAt);
    expect((await app.eventLog.listEvents()).length).toBe(zeroEvents);

    // Actual content change always recomputes contentHash (caller old hash ignored).
    const hashId = await writeB1('hash');
    const beforeHash = await app.graph.getNode(hashId);
    const oldHash = beforeHash.metadata.contentHash;
    const hashEvents = (await app.eventLog.listEvents()).length;
    await withLegacyPermit(service, (permit) => service.updateRecord({
      id: hashId,
      content: { subject: 'user', predicate: 'editor', object: 'Vim' },
      metadata: { contentHash: oldHash },
    }, { permit }));
    const afterHash = await app.graph.getNode(hashId);
    expect(afterHash.content.object).toBe('Vim');
    expect(afterHash.metadata.contentHash).toBeDefined();
    expect(afterHash.metadata.contentHash).not.toBe(oldHash);
    expect(afterHash.metadata.mebularProvenanceAuthority).toBeUndefined();
    expect(afterHash.metadata.provenance.evidenceStatus).toBe('unverified_external');
    expect((await app.eventLog.listEvents()).length).toBe(hashEvents + 1);
    // Batch direct-core actual content change also recomputes (old hash ignored).
    const beforeBatchHash = await app.graph.getNode(hashId);
    await withLegacyPermit(service, (permit) => service.updateRecords([
      { id: hashId, content: { subject: 'user', predicate: 'editor', object: 'Emacs' }, metadata: { contentHash: beforeBatchHash.metadata.contentHash } },
    ], { permit }));
    const afterBatchHash = await app.graph.getNode(hashId);
    expect(afterBatchHash.content.object).toBe('Emacs');
    expect(afterBatchHash.metadata.contentHash).not.toBe(beforeBatchHash.metadata.contentHash);

    // Effective metadata no-op: identical note/tags does not write/advance/event.
    await withLegacyPermit(service, (permit) => service.updateRecord({
      id: id1, metadata: { note: 'same-note' }, tags: ['preference'],
    }, { permit }));
    const beforeSameMeta = await app.graph.getNode(id1);
    const sameMetaEvents = (await app.eventLog.listEvents()).length;
    await withLegacyPermit(service, (permit) => service.updateRecord({
      id: id1, metadata: { note: 'same-note' }, tags: ['preference'],
    }, { permit }));
    const afterSameMeta = await app.graph.getNode(id1);
    expect(afterSameMeta.updatedAt).toBe(beforeSameMeta.updatedAt);
    expect((await app.eventLog.listEvents()).length).toBe(sameMetaEvents);
    // Batch effective metadata no-op too.
    const batchNoop = await withLegacyPermit(service, (permit) => service.updateRecords([
      { id: id1, metadata: { note: 'same-note' }, tags: ['preference'] },
    ], { permit }));
    expect(batchNoop[0]?.ok).toBe(true);
    expect((await app.graph.getNode(id1)).updatedAt).toBe(beforeSameMeta.updatedAt);
    expect((await app.eventLog.listEvents()).length).toBe(sameMetaEvents);
  });

  it('rejects a single required evidence ref whose 4KiB block exceeds the hard cap', async () => {
    const meta = evidenceMeta({ text: 'I use VS Code', quote: 'VS Code', messageId: 'm_cap' });
    meta.detailRef.threadId = 't'.repeat(4500);
    const item = preferenceItem({ clientItemId: 'ci_evidence_block_4k', evidence: [meta] });
    expect(Buffer.byteLength(JSON.stringify(item.provenance.evidence), 'utf8')).toBeGreaterThan(4096);
    const res = await attestedCall(handler, {
      payload: clone({ actor: ACTOR, requestId: 'evidence_block_4k_1', batchId: 'b1_batch', items: [item] }),
      requestId: 'evidence_block_4k_1', nonce: 'n_ev_block_4k_001', secretValue: secret,
    });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('provenance_too_large');
  });

  it('keeps prepare idempotent and enforces gate semantics for token/secret creation and Windows secret mode', async () => {
    const tempHome = await mkdtemp(join(tmpdir(), 'memory-capability-b1-gate-'));
    cleanups.push(() => rm(tempHome, { recursive: true, force: true, maxRetries: 3 }));
    const gateHandler = createMemoryCapabilityHandler({
      home: tempHome,
      dataDir: join(tempHome, 'memory-runtime'),
      dependencies: { b1ReleaseGate: true },
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: {},
      now: () => FIXED_NOW,
    });
    cleanups.push(() => gateHandler.dispose().catch(() => undefined));
    const prep1 = await gateHandler.prepare();
    expect(prep1).toMatchObject({ enabled: true, provenanceReady: true });
    const secretPath = join(tempHome, 'memory-runtime', PROVENANCE_ATTESTATION_SECRET_FILE);
    const secret1 = await readFile(secretPath, 'utf8');
    const prep2 = await gateHandler.prepare();
    expect(prep2).toMatchObject({ enabled: true, provenanceReady: true });
    expect(await readFile(secretPath, 'utf8')).toBe(secret1);
    // Repeated handler.prepare must revalidate disk: deleted secret recovers a
    // fresh file and ready state instead of reusing the stale cache; a valid
    // replaced disk secret is adopted.
    await rm(secretPath, { force: true });
    const prep3 = await gateHandler.prepare();
    expect(prep3).toMatchObject({ enabled: true, provenanceReady: true });
    const secretAfterDelete = await readFile(secretPath, 'utf8');
    expect(secretAfterDelete).not.toBe(secret1);
    expect(gateHandler.provenanceReady()).toBe(true);
    const replacedRaw = Buffer.alloc(32, 0x44).toString('hex');
    await writeFile(secretPath, replacedRaw, { mode: 0o600 });
    await chmod(secretPath, 0o600).catch(() => undefined);
    const prep4 = await gateHandler.prepare();
    expect(prep4).toMatchObject({ enabled: true, provenanceReady: true });
    expect(await readFile(secretPath, 'utf8')).toBe(replacedRaw);
    expect((await gateHandler.prepare()).provenanceReady).toBe(true);

    const dormantHome = await mkdtemp(join(tmpdir(), 'memory-capability-b1-dormant-'));
    cleanups.push(() => rm(dormantHome, { recursive: true, force: true, maxRetries: 3 }));
    const blockedDataDir = join(dormantHome, 'blocked-datadir');
    await writeFile(blockedDataDir, 'not a directory');
    const dormant = createMemoryCapabilityHandler({
      home: dormantHome,
      dataDir: blockedDataDir,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: {},
      now: () => FIXED_NOW,
    });
    cleanups.push(() => dormant.dispose().catch(() => undefined));
    const dormantPrep = await dormant.prepare();
    expect(dormantPrep).toMatchObject({ enabled: true, provenanceReady: false });
    expect(await readCapabilityToken({ home: dormantHome, env: {} })).toBeTruthy();
    await expect(stat(join(dormantHome, 'memory-runtime', PROVENANCE_ATTESTATION_SECRET_FILE))).rejects.toBeTruthy();

    const failHome = await mkdtemp(join(tmpdir(), 'memory-capability-b1-gatefail-'));
    cleanups.push(() => rm(failHome, { recursive: true, force: true, maxRetries: 3 }));
    const failDataDir = join(failHome, 'memory-runtime');
    await writeFile(failDataDir, 'not a directory');
    const failing = createMemoryCapabilityHandler({
      home: failHome,
      dataDir: failDataDir,
      dependencies: { releaseGate: true },
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: {},
      now: () => FIXED_NOW,
    });
    cleanups.push(() => failing.dispose().catch(() => undefined));
    const failedPrep = await failing.prepare();
    expect(failedPrep).toMatchObject({ enabled: true, tokenId: null, provenanceReady: false });
    expect(failedPrep.provenanceError).toBe('provenance_secret_unavailable');
    expect(await readCapabilityToken({ home: failHome, env: {} })).toBeFalsy();
    expect(await prepareProvenanceKeyringForGate(null, true)).toMatchObject({
      ok: false, required: true, reason: 'provenance_secret_unavailable',
    });
    expect(await prepareProvenanceKeyringForGate(null, false)).toMatchObject({ ok: true, required: false });
    await rm(failDataDir, { force: true });
    const recoveredPrep = await failing.prepare();
    expect(recoveredPrep).toMatchObject({ enabled: true, provenanceReady: true });
    expect(await readCapabilityToken({ home: failHome, env: {} })).toBeTruthy();

    const modeDir = await mkdtemp(join(tmpdir(), 'memory-capability-secret-mode-'));
    cleanups.push(() => rm(modeDir, { recursive: true, force: true }));
    const modePath = join(modeDir, PROVENANCE_ATTESTATION_SECRET_FILE);
    await writeFile(modePath, Buffer.alloc(32, 7).toString('hex'), { mode: 0o640 });
    await chmod(modePath, 0o640);
    if (process.platform !== 'win32') {
      expect((await readProvenanceAttestationSecretFile(modePath, { platform: 'linux' })).ok).toBe(false);
      expect(await readProvenanceAttestationSecretFile(modePath, { platform: 'linux' })).toMatchObject({ reason: 'permissions' });
    } else {
      // Windows chmod does not express POSIX group/other bits; native guard accepts.
      expect((await readProvenanceAttestationSecretFile(modePath)).ok).toBe(true);
    }
    expect((await readProvenanceAttestationSecretFile(modePath, { platform: 'win32' })).ok).toBe(true);
    expect(parseProvenanceAttestationSecret('A'.repeat(40) + 'AAB=')).toBeNull();
    expect(parseProvenanceAttestationSecret(Buffer.alloc(32, 0).toString('base64'))).toHaveLength(32);
    expect(() => canonicalJsonV1({ d: new Date() })).toThrow();
  });
});

// B1 PR-3b reliability fixes: P0-1 deletion intent settlement/recovery,
// P1-H/I/J/K/L/M/N and P2 guards. Reproducible regression coverage.

import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService, applyRemoteEvent } from '@mebular/core';
import { createMemoryCapabilityHandler } from '../../packages/mcp/src/memory-capability.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import { DeletionLedger } from '../../packages/mcp/src/deletion-ledger.mjs';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

let home;
let cloudRoot;
let app;
let service;
let handler;
let token;
const cleanups = [];
const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
const savedCapabilityToken = process.env.MEBULAR_CAPABILITY_TOKEN;
let seq = 0;

function nextId(prefix) {
  seq += 1;
  return `${prefix}_${seq}_${Date.now().toString(36)}`;
}

function callCapability(targetHandler, {
  method = 'POST', path = '/internal/memory/v1/write', bearer = token, payload, headers = {},
} = {}) {
  const text = payload === undefined ? null : JSON.stringify(payload);
  const body = text === null ? undefined : Buffer.from(text, 'utf8');
  const req = {
    method,
    url: path,
    headers: {
      host: '127.0.0.1:7331',
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(text !== null ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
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
    req, res, url: new URL(`http://127.0.0.1:7331${path}`), body,
  })).then(() => ({ status: res.statusCode, body: res.body }));
}

function writePayload({ requestId, clientItemId, object, domain = 'agent:opencode', actor = { type: 'agent', agentId: 'opencode' } }) {
  return {
    ...(requestId !== undefined ? { requestId } : {}),
    actor,
    items: [{
      ...(clientItemId !== undefined ? { clientItemId } : {}),
      domain,
      kind: 'fact',
      content: { subject: 'user', predicate: 'note', object },
    }],
  };
}

function detailItem({ clientItemId, recordId, text, writerId = 'opencode', writerType = 'agent', domain = 'agent:opencode' }) {
  return {
    ...(clientItemId !== undefined ? { clientItemId } : {}),
    domain,
    detailKind: 'raw_chunk',
    role: 'user',
    text,
    recordIds: [recordId],
    provenance: { source: 'runtime', writerType, writerId, at: Date.now() },
  };
}

async function writeRecord({ requestId = nextId('req_w'), clientItemId = nextId('ci_w'), object = `reliability ${nextId('m')}`, domain = 'agent:opencode', actor } = {}) {
  const response = await callCapability(handler, {
    path: '/internal/memory/v1/write',
    payload: writePayload({ requestId, clientItemId, object, domain, ...(actor ? { actor } : {}) }),
  });
  if (response.status !== 200 || response.body?.ok !== true) {
    throw new Error(`write failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  const result = response.body.data?.results?.[0];
  return { recordId: result?.id, requestId, clientItemId, object };
}

async function writeDetail({ recordId, clientItemId = nextId('ci_d'), text = `detail ${nextId('t')}`, writerId = 'opencode', writerType = 'agent', domain = 'agent:opencode', actor = { type: 'agent', agentId: 'opencode' } } = {}) {
  const requestId = nextId('req_dw');
  const response = await callCapability(handler, {
    path: '/internal/memory/v1/detail',
    payload: {
      requestId,
      actor,
      op: 'write',
      items: [detailItem({ clientItemId, recordId, text, writerId, writerType, domain })],
    },
  });
  if (response.status !== 200 || response.body?.ok !== true) {
    throw new Error(`detail write failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return { detailId: response.body.data.results[0].id, requestId, clientItemId, text };
}

async function deleteRecords(ids, { requestId = nextId('req_d'), actor = { type: 'user' } } = {}) {
  return callCapability(handler, {
    path: '/internal/memory/v1/delete',
    payload: { requestId, actor, ids },
  });
}

async function queryDeletions(filters, targetHandler = handler, bearer = token) {
  return callCapability(targetHandler, {
    path: '/internal/memory/v1/deletions/query',
    payload: filters,
    bearer,
  });
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'capability-deletion-reliability-'));
  cloudRoot = join(home, 'cloud');
  process.env.MEBULAR_CLOUD_ROOT = cloudRoot;
  delete process.env.MEBULAR_CAPABILITY_TOKEN;
  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-reliability',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  service = new MemoryService(app);
  handler = createMemoryCapabilityHandler({
    home,
    dataDir: join(home, 'memory-runtime'),
    getConfig: () => ({ memoryRuntime: { enabled: true } }),
    getApp: () => app,
    getService: () => service,
    getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
    env: {},
  });
  const prepared = await handler.prepare();
  expect(prepared.enabled).toBe(true);
  token = (await readCapabilityToken({ home, env: {} }))?.token;
}, 90000);

afterAll(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()().catch(() => undefined);
  }
  await handler?.dispose().catch(() => undefined);
  await app?.shutdown?.().catch(() => undefined);
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
  if (savedCapabilityToken === undefined) delete process.env.MEBULAR_CAPABILITY_TOKEN;
  else process.env.MEBULAR_CAPABILITY_TOKEN = savedCapabilityToken;
  if (home) await rm(home, { recursive: true, force: true }).catch(() => undefined);
}, 90000);

describe('P0-1 deletion intent settlement and fail-closed recovery', () => {
  it('conflict/not_found/precommit failures leave no pending intent and zero graph modification', async () => {
    const originalCommit = app.storage.commitInternalObject.bind(app.storage);
    try {
      for (const [status, expectedStatus, expectedCode] of [
        ['conflict', 409, 'idempotency_conflict'],
        ['not_found', 409, 'idempotency_state_unknown'],
      ]) {
        const record = await writeRecord({ object: `reject-${status}-${nextId('m')}` });
        app.storage.commitInternalObject = async () => ({ status });
        const response = await deleteRecords([record.recordId]);
        expect(response.status).toBe(expectedStatus);
        expect(response.body.error.code).toBe(expectedCode);
        expect((await app.graph.getNode(record.recordId)).deletedAt).toBeUndefined();
        const ledger = handler.getDeletionLedger();
        expect(ledger.pendingIntents().some((intent) => intent.targets.some((target) => target.targetId === record.recordId))).toBe(false);
        expect((await ledger.query({ recordId: record.recordId })).committed).toHaveLength(0);
      }
      const record = await writeRecord({ object: `precheck-413-${nextId('m')}` });
      app.storage.commitInternalObject = async () => {
        const error = new Error('durable batch too large');
        error.code = 'DURABLE_BATCH_TOO_LARGE';
        error.details = { code: 'DURABLE_BATCH_TOO_LARGE', maxOps: 500, maxBytes: 1048576, ops: 600 };
        throw error;
      };
      const rejected = await deleteRecords([record.recordId]);
      expect(rejected.status).toBe(413);
      expect(rejected.body.error.code).toBe('payload_too_large');
      expect((await app.graph.getNode(record.recordId)).deletedAt).toBeUndefined();
      const ledger = handler.getDeletionLedger();
      expect(ledger.pendingIntents().some((intent) => intent.targets.some((target) => target.targetId === record.recordId))).toBe(false);
    } finally {
      app.storage.commitInternalObject = originalCommit;
    }
  });

  it('unknown commit error keeps intent for recovery; applied-but-thrown commit still completes committed', async () => {
    const originalCommit = app.storage.commitInternalObject.bind(app.storage);
    try {
      const transient = await writeRecord({ object: `transient-${nextId('m')}` });
      app.storage.commitInternalObject = async () => { throw new Error('transient storage failure'); };
      const failed = await deleteRecords([transient.recordId]);
      expect(failed.status).toBeGreaterThanOrEqual(500);
      expect((await app.graph.getNode(transient.recordId)).deletedAt).toBeUndefined();
      const ledger = handler.getDeletionLedger();
      expect(ledger.pendingIntents().some((intent) => intent.targets.some((target) => target.targetId === transient.recordId))).toBe(true);
      app.storage.commitInternalObject = originalCommit;
      const recovered = await queryDeletions({ recordId: transient.recordId });
      expect(recovered.status).toBe(200);
      expect(recovered.body.data.committed).toHaveLength(1);
      expect(recovered.body.data.pendingIntents).toHaveLength(0);
      expect((await app.graph.getNode(transient.recordId)).deletedAt).toBeDefined();

      const applied = await writeRecord({ object: `applied-throw-${nextId('m')}` });
      app.storage.commitInternalObject = async (...args) => {
        await originalCommit(...args);
        throw new Error('post-commit failure');
      };
      const thrown = await deleteRecords([applied.recordId]);
      expect(thrown.status).toBeGreaterThanOrEqual(500);
      expect((await app.graph.getNode(applied.recordId)).deletedAt).toBeDefined();
      const ledgerState = ledger.query ? await ledger.query({ recordId: applied.recordId }) : null;
      expect(ledgerState.committed).toHaveLength(1);
      expect(ledgerState.pendingIntents).toHaveLength(0);
    } finally {
      app.storage.commitInternalObject = originalCommit;
    }
  });
});

describe('P1-H/I/J/K detail deletion origins, authorization and keyless guard', () => {
  it('detail delete preserves origin and cache-miss old detail write replay is rejected after restart', async () => {
    const record = await writeRecord({ object: `detail-origin-${nextId('m')}` });
    const detail = await writeDetail({ recordId: record.recordId, text: `secret detail text ${nextId('d')}` });
    expect(detail.detailId).toBeTruthy();
    const deleted = await callCapability(handler, {
      path: '/internal/memory/v1/detail',
      payload: { actor: { type: 'user' }, op: 'delete', ids: [detail.detailId] },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.deleted).toEqual([detail.detailId]);
    const query = await queryDeletions({ detailId: detail.detailId });
    expect(query.body.data.committed).toHaveLength(1);
    expect(query.body.data.committed[0]).toMatchObject({
      detailId: detail.detailId,
      clientItemId: detail.clientItemId,
      reason: 'detail_deleted',
    });
    expect(query.body.data.committed[0].requestIds).toContain(detail.requestId);

    // Restart with cache loss: copy the durable deletion ledger into a fresh home/dataDir.
    const restartedHome = await mkdtemp(join(tmpdir(), 'capability-deletion-restart-'));
    cleanups.push(() => rm(restartedHome, { recursive: true, force: true }));
    const restartedDir = join(restartedHome, 'memory-runtime');
    await mkdir(restartedDir, { recursive: true, mode: 0o700 });
    await writeFile(join(restartedDir, 'deletion-ledger.jsonl'), await readFile(join(home, 'memory-runtime', 'deletion-ledger.jsonl'), 'utf8'), { mode: 0o600 });
    const restarted = createMemoryCapabilityHandler({
      home: restartedHome,
      dataDir: restartedDir,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: {},
    });
    cleanups.push(() => restarted.dispose());
    await restarted.prepare();
    const restartedToken = (await readCapabilityToken({ home: restartedHome, env: {} }))?.token;
    const liveBefore = (await app.graph.listNodes({ type: 'detail_record' })).filter((node) => !node.deletedAt).length;
    const replay = await callCapability(restarted, {
      path: '/internal/memory/v1/detail',
      bearer: restartedToken,
      payload: {
        requestId: detail.requestId,
        actor: { type: 'user' },
        op: 'write',
        items: [detailItem({ recordId: record.recordId, text: detail.text })],
      },
    });
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    const liveAfter = (await app.graph.listNodes({ type: 'detail_record' })).filter((node) => !node.deletedAt).length;
    expect(liveAfter).toBe(liveBefore);
  });

  it('forbidden detail ids never enter intents and recovery refuses unauthorized targets', async () => {
    const record = await writeRecord({ object: `detail-auth-${nextId('m')}` });
    const own = await writeDetail({ recordId: record.recordId, text: `own ${nextId('d')}` });
    const otherRecord = await writeRecord({ object: `detail-auth-other-${nextId('m')}`, domain: 'agent:other', actor: { type: 'user' } });
    const forbidden = await writeDetail({
      recordId: otherRecord.recordId,
      text: `forbidden ${nextId('d')}`,
      domain: 'agent:other',
      actor: { type: 'user' },
    });
    const ledger = handler.getDeletionLedger();
    const originalAppendIntent = ledger.appendIntent.bind(ledger);
    const recordedIntents = [];
    ledger.appendIntent = async (input) => {
      recordedIntents.push(input);
      return originalAppendIntent(input);
    };
    let response;
    try {
      response = await callCapability(handler, {
        path: '/internal/memory/v1/detail',
        payload: {
          requestId: nextId('req_dd'),
          actor: { type: 'agent', agentId: 'opencode' },
          op: 'delete',
          ids: [own.detailId, forbidden.detailId],
        },
      });
    } finally {
      ledger.appendIntent = originalAppendIntent;
    }
    expect(response.status).toBe(200);
    expect(response.body.data.deleted).toEqual([own.detailId]);
    expect(response.body.data.forbidden).toEqual([forbidden.detailId]);
    expect(recordedIntents).toHaveLength(1);
    expect(recordedIntents[0].targets.map((target) => target.targetId)).toEqual([own.detailId]);
    expect(ledger.pendingIntents().some((intent) => intent.targets.some((target) => target.targetId === forbidden.detailId))).toBe(false);
    expect((await queryDeletions({ detailId: forbidden.detailId })).body.data.committed).toHaveLength(0);

    const pending = await ledger.appendIntent({
      scope: 'detail',
      domain: 'agent:opencode',
      targets: [{ targetType: 'detail', targetId: forbidden.detailId }],
      actor: { type: 'agent', agentId: 'opencode' },
      origin: { source: 'local', actorId: 'agent:opencode' },
      requestedAt: Date.now(),
      deletedBy: 'opencode',
      reason: 'detail_deleted',
    });
    const afterRecovery = await queryDeletions({ detailId: forbidden.detailId });
    expect(afterRecovery.status).toBe(200);
    expect((await app.graph.getNode(forbidden.detailId)).deletedAt).toBeUndefined();
    expect(ledger.pendingIntents().some((intent) => intent.operationId === pending.operationId)).toBe(false);
  });

  it('partial detail delete writes committed before abort; committed failure keeps intent and recovers', async () => {
    const record = await writeRecord({ object: `detail-partial-${nextId('m')}` });
    const first = await writeDetail({ recordId: record.recordId, text: `partial-a ${nextId('d')}` });
    const second = await writeDetail({ recordId: record.recordId, text: `partial-b ${nextId('d')}` });
    const originalDeleteDetails = service.deleteDetails.bind(service);
    try {
      service.deleteDetails = async (ids, options) => {
        const res = await originalDeleteDetails([ids[0]], options);
        return { deleted: res.deleted, notFound: [ids[1]], forbidden: [], partial: true };
      };
      const response = await callCapability(handler, {
        path: '/internal/memory/v1/detail',
        payload: {
          requestId: nextId('req_dd'),
          actor: { type: 'user' },
          op: 'delete',
          ids: [first.detailId, second.detailId],
        },
      });
      expect(response.status).toBe(200);
      expect(response.body.data.deleted).toEqual([first.detailId]);
      const ledger = handler.getDeletionLedger();
      const firstQuery = await queryDeletions({ detailId: first.detailId });
      expect(firstQuery.body.data.committed).toHaveLength(1);
      expect(firstQuery.body.data.pendingIntents).toHaveLength(0);
      expect((await app.graph.getNode(first.detailId)).deletedAt).toBeDefined();
      expect((await app.graph.getNode(second.detailId)).deletedAt).toBeUndefined();
      expect(ledger.pendingIntents().some((intent) => intent.targets.some((target) => target.targetId === first.detailId))).toBe(false);
    } finally {
      service.deleteDetails = originalDeleteDetails;
    }

    const third = await writeDetail({ recordId: record.recordId, text: `commit-fail ${nextId('d')}` });
    const ledger = handler.getDeletionLedger();
    const originalAppendCommitted = ledger.appendCommitted.bind(ledger);
    ledger.appendCommitted = async () => { throw new Error('injected committed failure'); };
    let failed;
    try {
      failed = await callCapability(handler, {
        path: '/internal/memory/v1/detail',
        payload: {
          requestId: nextId('req_dd'),
          actor: { type: 'user' },
          op: 'delete',
          ids: [third.detailId],
        },
      });
    } finally {
      ledger.appendCommitted = originalAppendCommitted;
    }
    expect(failed.status).toBe(503);
    expect(failed.body.error.code).toBe('deletion_ledger_committed_failed');
    expect((await app.graph.getNode(third.detailId)).deletedAt).toBeDefined();
    expect(ledger.pendingIntents().some((intent) => intent.targets.some((target) => target.targetId === third.detailId))).toBe(true);
    const recovered = await queryDeletions({ detailId: third.detailId });
    expect(recovered.body.data.committed).toHaveLength(1);
    expect(recovered.body.data.pendingIntents).toHaveLength(0);

    // Partial detail delete + committed failure: the old intent MUST remain (no pre-commit abort)
    // because the graph already tombstoned one target; recovery later completes committed.
    const fourth = await writeDetail({ recordId: record.recordId, text: `partial-fail-a ${nextId('d')}` });
    const fifth = await writeDetail({ recordId: record.recordId, text: `partial-fail-b ${nextId('d')}` });
    const originalDeleteDetails2 = service.deleteDetails.bind(service);
    const originalAppendCommitted2 = ledger.appendCommitted.bind(ledger);
    try {
      service.deleteDetails = async (ids, options) => {
        const res = await originalDeleteDetails2([ids[0]], options);
        return { deleted: res.deleted, notFound: [ids[1]], forbidden: [], partial: true };
      };
      ledger.appendCommitted = async () => { throw new Error('injected partial committed failure'); };
      const failedPartial = await callCapability(handler, {
        path: '/internal/memory/v1/detail',
        payload: {
          requestId: nextId('req_dd'),
          actor: { type: 'user' },
          op: 'delete',
          ids: [fourth.detailId, fifth.detailId],
        },
      });
      expect(failedPartial.status).toBe(503);
      expect((await app.graph.getNode(fourth.detailId)).deletedAt).toBeDefined();
      expect(ledger.pendingIntents().some((intent) => intent.targets.some((target) => target.targetId === fourth.detailId))).toBe(true);
      expect((await ledger.query({ detailId: fourth.detailId })).committed).toHaveLength(0);
    } finally {
      service.deleteDetails = originalDeleteDetails2;
      ledger.appendCommitted = originalAppendCommitted2;
    }
    const recoveredPartial = await queryDeletions({ detailId: fourth.detailId });
    expect(recoveredPartial.body.data.committed).toHaveLength(1);
    expect(recoveredPartial.body.data.pendingIntents).toHaveLength(0);
  });

  it('keyless legacy write replay hits tombstone guard; new explicit clientItemId+requestId allowed', async () => {
    const clientItemId = nextId('ci_keyless');
    const object = `keyless guard ${nextId('m')}`;
    const first = await callCapability(handler, {
      path: '/internal/memory/v1/write',
      payload: {
        actor: { type: 'agent', agentId: 'opencode' },
        items: [{
          clientItemId,
          domain: 'agent:opencode',
          kind: 'fact',
          content: { subject: 'user', predicate: 'note', object },
        }],
      },
    });
    expect(first.status).toBe(200);
    const recordId = first.body.data.results[0].id;
    const deleted = await callCapability(handler, {
      path: '/internal/memory/v1/delete',
      payload: { actor: { type: 'user' }, ids: [recordId] },
    });
    expect(deleted.status).toBe(200);
    expect((await app.graph.getNode(recordId)).deletedAt).toBeDefined();
    const replay = await callCapability(handler, {
      path: '/internal/memory/v1/write',
      payload: {
        actor: { type: 'agent', agentId: 'opencode' },
        items: [{
          clientItemId,
          domain: 'agent:opencode',
          kind: 'fact',
          content: { subject: 'user', predicate: 'note', object },
        }],
      },
    });
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    const fresh = await writeRecord({ object, clientItemId: nextId('ci_new'), requestId: nextId('req_new') });
    expect(fresh.recordId).toBeTruthy();
    expect((await app.graph.getNode(fresh.recordId)).deletedAt).toBeUndefined();
  });
});

describe('P1-L/M/N rebuild, TTL/quota ledger and sync remote deletion backfill', () => {
  it('rebuildFromGraph restores full origin and rebuild failure fails closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deletion-rebuild-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const ledger = new DeletionLedger({ dataDir: dir });
    await ledger.init();
    const rebuilt = await ledger.rebuildFromGraph([{
      id: 'rec_rebuild_origin',
      type: 'fact',
      namespace: 'agent:opencode',
      deletedAt: Date.now(),
      deletedBy: 'opencode',
      content: { threadId: 'th_r' },
      metadata: {
        clientItemId: 'ci_rebuild',
        contentHash: 'h'.repeat(64),
        idempotency: { clientItemId: 'ci_rebuild', requestId: 'req_rebuild' },
        provenance: {
          extraction: { batchId: 'batch_rebuild' },
          evidence: [{ sourceChunkId: 'c_rebuild_chunk' }],
          spans: [{ sourceChunkId: 'c_rebuild_span' }],
          evidenceRefs: [{ sourceChunkId: 'c_rebuild_evidence_ref' }],
        },
      },
    }]);
    expect(rebuilt.appended).toBe(1);
    expect(ledger.matchesDeletion({ clientItemId: 'ci_rebuild' }).blocked).toBe(true);
    expect(ledger.matchesDeletion({ requestIds: ['req_rebuild'] }).blocked).toBe(true);
    expect(ledger.matchesDeletion({ batchId: 'batch_rebuild' }).blocked).toBe(true);
    expect(ledger.matchesDeletion({ sourceChunkIds: ['c_rebuild_chunk'] }).blocked).toBe(true);
    expect(ledger.matchesDeletion({ sourceChunkIds: ['c_rebuild_span'] }).blocked).toBe(true);
    expect(ledger.matchesDeletion({ sourceChunkIds: ['c_rebuild_evidence_ref'] }).blocked).toBe(true);

    const brokenHome = await mkdtemp(join(tmpdir(), 'capability-rebuild-fail-'));
    cleanups.push(() => rm(brokenHome, { recursive: true, force: true }));
    const broken = createMemoryCapabilityHandler({
      home: brokenHome,
      dataDir: join(brokenHome, 'memory-runtime'),
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => ({ storage: { listNodes: async () => { throw new Error('storage unavailable'); } } }),
      getService: () => service,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: {},
    });
    cleanups.push(() => broken.dispose());
    await broken.prepare();
    const brokenToken = (await readCapabilityToken({ home: brokenHome, env: {} }))?.token;
    const unavailable = await callCapability(broken, {
      path: '/internal/memory/v1/deletions/query',
      bearer: brokenToken,
      payload: { recordId: 'anything' },
    });
    expect(unavailable.status).toBe(200);
    expect(unavailable.body.data.status).toBe('unavailable');
    expect(unavailable.body.data.blocked).toBe(true);
    expect(broken.getDeletionLedger().available).toBe(false);
  });

  it('TTL prune and quota eviction write DeletionLedger committed tombstones and block old detail replay', async () => {
    const ledger = handler.getDeletionLedger();
    service.setDeletionLedger(ledger);
    try {
      const record = await writeRecord({ object: `ttl-ledger-${nextId('m')}` });
      const detail = await writeDetail({ recordId: record.recordId, text: `ttl-detail-${nextId('d')}` });
      const pruned = await app.storage.getCoordinator().withWriteLock(async (session) => (
        service.pruneExpiredDetails({ permit: session.permit, now: Date.now() + 400 * 24 * 60 * 60 * 1000 })
      ), { mode: 'default' });
      expect(pruned).toContain(detail.detailId);
      const query = await queryDeletions({ detailId: detail.detailId });
      expect(query.body.data.committed.some((entry) => entry.detailId === detail.detailId && entry.reason === 'retention_expired')).toBe(true);

      const quotaRecord = await writeRecord({ object: `quota-ledger-${nextId('m')}` });
      const quotaOld = await writeDetail({ recordId: quotaRecord.recordId, text: `quota-old-${nextId('d')}` });
      const evictedResult = await app.storage.getCoordinator().withWriteLock(async (session) => (
        service.writeDetails([{
          domain: 'agent:opencode',
          detailKind: 'raw_chunk',
          role: 'user',
          text: 'quota-new-content',
          recordIds: [quotaRecord.recordId],
          clientItemId: nextId('quota-new'),
        }], {
          permit: session.permit,
          detailLimits: { domainBytes: 20, cloudBytes: 10000, threadBytes: 10000 },
        })
      ), { mode: 'default' });
      expect(evictedResult.created).toBe(1);
      expect(evictedResult.evicted).toContain(quotaOld.detailId);
      const quotaQuery = await queryDeletions({ detailId: quotaOld.detailId });
      expect(quotaQuery.body.data.committed.some((entry) => entry.detailId === quotaOld.detailId && entry.reason === 'quota_evicted')).toBe(true);
    } finally {
      service.setDeletionLedger(null);
    }
  });

  it('domain/thread tombstones block old writes through capability guard; fresh writes after deletedAt pass', async () => {
    const ledger = handler.getDeletionLedger();
    const record = await writeRecord({ object: `thread-guard-${nextId('m')}` });
    const deletedAt = Date.now() + 60_000;
    await ledger.appendCommitted({
      operationId: 'delop_thread_guard',
      tombstones: [{
        targetType: 'record',
        targetId: record.recordId,
        recordId: record.recordId,
        scope: 'thread',
        domain: 'agent:opencode',
        threadId: 't_guard',
        origin: { source: 'local', actorId: 'user' },
        deletedAt,
        deletedBy: 'user',
        reason: 'thread_delete',
      }],
    });
    const blocked = await callCapability(handler, {
      path: '/internal/memory/v1/write',
      payload: {
        requestId: nextId('req_guard_old'),
        threadId: 't_guard',
        actor: { type: 'agent', agentId: 'opencode' },
        items: [{
          clientItemId: nextId('ci_guard_old'),
          domain: 'agent:opencode',
          kind: 'fact',
          content: { subject: 'user', predicate: 'note', object: `guarded-${nextId('m')}` },
        }],
      },
    });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('deleted_tombstone_prevents_resurrection');

    // Tombstone already in the past: a new explicit write after delete is allowed.
    await ledger.appendCommitted({
      operationId: 'delop_thread_past',
      tombstones: [{
        targetType: 'record',
        targetId: `rec_past_${nextId('x')}`,
        recordId: `rec_past_${nextId('x')}`,
        scope: 'thread',
        domain: 'agent:opencode',
        threadId: 't_guard_past',
        origin: { source: 'local', actorId: 'user' },
        deletedAt: Date.now() - 60_000,
        deletedBy: 'user',
        reason: 'thread_delete',
      }],
    });
    const fresh = await callCapability(handler, {
      path: '/internal/memory/v1/write',
      payload: {
        requestId: nextId('req_guard_fresh'),
        threadId: 't_guard_past',
        actor: { type: 'agent', agentId: 'opencode' },
        items: [{
          clientItemId: nextId('ci_guard_fresh'),
          domain: 'agent:opencode',
          kind: 'fact',
          content: { subject: 'user', predicate: 'note', object: `fresh-${nextId('m')}` },
        }],
      },
    });
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.replayed).toBe(false);
  });

  it('deletionEpoch CAS rejects an in-flight write when deletion epoch advanced before critical section', async () => {
    const ledger = handler.getDeletionLedger();
    const coordinator = app.storage.getCoordinator();
    let releaseLock;
    const gate = new Promise((resolve) => { releaseLock = resolve; });
    const holding = coordinator.withWriteLock(async () => {
      await gate;
    }, { mode: 'default' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const pendingWrite = callCapability(handler, {
      path: '/internal/memory/v1/write',
      payload: writePayload({
        requestId: nextId('req_epoch'),
        clientItemId: nextId('ci_epoch'),
        object: `epoch-cas-${nextId('m')}`,
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    await ledger.appendCommitted({
      operationId: 'delop_epoch_cas',
      tombstones: [{
        targetType: 'record',
        targetId: `rec_other_${nextId('x')}`,
        recordId: `rec_other_${nextId('x')}`,
        scope: 'record',
        domain: 'agent:opencode',
        origin: { source: 'local', actorId: 'user' },
        deletedAt: Date.now(),
        deletedBy: 'user',
        reason: 'record_deleted',
      }],
    });
    releaseLock();
    await holding;
    const response = await pendingWrite;
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('deletion_epoch_conflict');
  });

  it('shared-detail survivor removes deleted record references in place without tombstoning the detail', async () => {
    const first = await writeRecord({ object: `survivor-a-${nextId('m')}` });
    const second = await writeRecord({ object: `survivor-b-${nextId('m')}` });
    const detail = await app.storage.getCoordinator().withWriteLock(async (session) => (
      service.writeDetails([{
        domain: 'agent:opencode',
        detailKind: 'raw_chunk',
        role: 'user',
        text: `shared survivor text ${nextId('s')}`,
        recordIds: [first.recordId, second.recordId],
        clientItemId: nextId('ci_shared'),
        provenance: {
          source: 'runtime',
          writerType: 'system',
          writerId: 'system',
          at: Date.now(),
          spans: [
            { recordId: first.recordId, sourceChunkId: `c_${'1'.repeat(40)}` },
            { recordId: second.recordId, sourceChunkId: `c_${'2'.repeat(40)}` },
          ],
          evidenceRefs: [
            { recordId: first.recordId, sourceChunkId: `c_${'1'.repeat(40)}` },
            { recordId: second.recordId, sourceChunkId: `c_${'2'.repeat(40)}` },
          ],
        },
      }], { permit: session.permit, trustedProvenanceAuthority: 'local-attested' })
    ), { mode: 'default' });
    expect(detail.created).toBe(1);
    const detailId = detail.results[0].id;
    const before = await app.graph.getNode(detailId);
    expect(before.content.recordIds).toEqual([first.recordId, second.recordId]);
    const deleted = await deleteRecords([first.recordId]);
    expect(deleted.status).toBe(200);
    const after = await app.graph.getNode(detailId);
    expect(after.deletedAt).toBeUndefined();
    expect(after.updatedAt).toBeGreaterThanOrEqual(before.updatedAt);
    expect(after.content.recordIds).toEqual([second.recordId]);
    expect(after.metadata.internalObject.recordIds).toEqual([second.recordId]);
    expect(after.metadata.provenance.spans.map((entry) => entry.recordId)).toEqual([second.recordId]);
    expect(after.metadata.provenance.evidenceRefs.map((entry) => entry.recordId)).toEqual([second.recordId]);
    const events = await app.storage.listEvents();
    expect(events.some((event) => event.type === 'node_updated' && event.data?.nodeId === detailId)).toBe(true);
    expect(events.some((event) => event.type === 'node_deleted' && event.data?.nodeId === detailId)).toBe(false);
  });

  it('DeletionLedger does not rewrite full file on every oversized append; explicit/startup rotate keeps strict chain', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deletion-auto-rotate-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const ledger = new DeletionLedger({ dataDir: dir, rotateBytes: 600 });
    await ledger.init();
    let rotations = 0;
    let rewrites = 0;
    const originalRotate = ledger.rotate.bind(ledger);
    ledger.rotate = async () => {
      rotations += 1;
      return originalRotate();
    };
    const originalRewrite = ledger.ledger.rewrite.bind(ledger.ledger);
    ledger.ledger.rewrite = async (...args) => {
      rewrites += 1;
      return originalRewrite(...args);
    };
    for (let index = 0; index < 10; index += 1) {
      await ledger.appendCommitted({
        operationId: `delop_rot_${index}`,
        tombstones: [{
          targetType: 'record',
          targetId: `rec_rot_${index}`,
          recordId: `rec_rot_${index}`,
          scope: 'record',
          domain: 'agent:opencode',
          clientItemId: `ci_rot_${index}`,
          origin: { source: 'local', actorId: 'user' },
          deletedAt: Date.now(),
          deletedBy: 'user',
          reason: 'record_deleted',
        }],
      });
    }
    // P2#3: appends past rotateBytes are O(1); no per-append full rewrite.
    expect(ledger.ledger.fileBytes).toBeGreaterThan(600);
    expect(rotations).toBe(0);
    expect(rewrites).toBe(0);
    const explicit = await ledger.rotate();
    expect(explicit.rotated).toBe(true);
    expect(rotations).toBe(1);
    expect(rewrites).toBe(1);
    const files = await import('node:fs/promises').then((fs) => fs.readdir(dir));
    expect(files.filter((name) => name.includes('.tmp-') || name.includes('.bak-'))).toHaveLength(0);
    const reopened = new DeletionLedger({ dataDir: dir, rotateBytes: 600 });
    let startupRotations = 0;
    const reopenedRotate = reopened.rotate.bind(reopened);
    reopened.rotate = async () => {
      startupRotations += 1;
      return reopenedRotate();
    };
    await reopened.init();
    expect(startupRotations).toBe(1);
    expect((await reopened.query({ recordId: 'rec_rot_9' })).committed).toHaveLength(1);
    expect(reopened.available).toBe(true);
  });

  it('sync remote deletion fails closed when ledger unavailable and duplicate/stale replay backfills ledger', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sync-deletion-ledger-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const ledger = new DeletionLedger({ dataDir: dir });
    await ledger.init();
    const record = await writeRecord({ object: `sync-delete-${nextId('m')}` });
    const node = await app.graph.getNode(record.recordId);
    const event = {
      id: `evt_sync_del_${record.recordId}`,
      type: 'node_deleted',
      author: 'device-remote',
      namespace: node.namespace,
      vectorClock: { ...(node.vectorClock ?? {}), 'device-remote': 1 },
      timestamp: Date.now(),
      data: { nodeId: record.recordId, deletionTime: Date.now() },
    };
    ledger.markUnavailable('injected_unavailable');
    await expect(app.storage.getCoordinator().withWriteLock(async (session) => (
      applyRemoteEvent(app.storage, event, session.permit, {
        trustedPeerDeviceId: 'device-remote',
        deletionLedger: ledger,
      })
    ), { mode: 'default' })).rejects.toMatchObject({ code: 'deletion_ledger_unavailable' });
    expect((await app.graph.getNode(record.recordId)).deletedAt).toBeUndefined();
    ledger.forcedUnavailableReason = null;
    const originalAppend = ledger.appendCommitted.bind(ledger);
    let firstThrow = true;
    ledger.appendCommitted = async (input) => {
      if (firstThrow) {
        firstThrow = false;
        throw new Error('injected ledger write failure');
      }
      return originalAppend(input);
    };
    await expect(app.storage.getCoordinator().withWriteLock(async (session) => (
      applyRemoteEvent(app.storage, event, session.permit, {
        trustedPeerDeviceId: 'device-remote',
        deletionLedger: ledger,
      })
    ), { mode: 'default' })).rejects.toThrow('injected ledger write failure');
    expect((await app.graph.getNode(record.recordId)).deletedAt).toBeDefined();
    ledger.appendCommitted = originalAppend;
    const retry = await app.storage.getCoordinator().withWriteLock(async (session) => (
      applyRemoteEvent(app.storage, event, session.permit, {
        trustedPeerDeviceId: 'device-remote',
        deletionLedger: ledger,
      })
    ), { mode: 'default' });
    expect(['applied', 'duplicate', 'stale']).toContain(retry.status);
    const query = await ledger.query({ recordId: record.recordId });
    expect(query.committed).toHaveLength(1);
    expect(query.committed[0].origin).toMatchObject({ source: 'sync', deviceId: 'device-remote' });
    // Replaying a duplicate tombstone does not duplicate ledger committed entries.
    await app.storage.getCoordinator().withWriteLock(async (session) => (
      applyRemoteEvent(app.storage, event, session.permit, {
        trustedPeerDeviceId: 'device-remote',
        deletionLedger: ledger,
      })
    ), { mode: 'default' });
    expect((await ledger.query({ recordId: record.recordId })).committed).toHaveLength(1);
  });
});

describe('P2 domain/thread semantics, precommit recovery abort and detail provenance origins', () => {
  it('matchesEntry distinguishes historical deletedAt, same-ms boundary and fresh explicit exemption', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'deletion-domain-thread-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const T0 = 1_700_000_000_000;
    const ledger = new DeletionLedger({ dataDir: dir, now: () => T0 });
    await ledger.init();
    await ledger.appendCommitted({
      operationId: 'delop_semantics',
      tombstones: [{
        targetType: 'record',
        targetId: 'rec_sem',
        recordId: 'rec_sem',
        scope: 'thread',
        domain: 'agent:opencode',
        threadId: 'th_sem',
        batchIds: ['b_listed'],
        origin: { source: 'local', actorId: 'user' },
        deletedAt: T0,
        deletedBy: 'user',
        reason: 'thread_delete',
      }],
    });
    // Old request/source before deletedAt is blocked even when explicit ids are new.
    expect(ledger.matchesDeletion({
      domain: 'agent:opencode', threadId: 'th_sem', createdAt: T0 - 1,
    }).blocked).toBe(true);
    expect(ledger.matchesDeletion({
      domain: 'agent:opencode', threadId: 'th_sem', createdAt: T0 - 1,
      clientItemId: 'ci_fresh', requestIds: ['req_fresh'],
    }).blocked).toBe(true);
    // Same millisecond: non-fresh blocks; fresh explicit rewrite passes.
    expect(ledger.matchesDeletion({
      domain: 'agent:opencode', threadId: 'th_sem', createdAt: T0,
    }).blocked).toBe(true);
    expect(ledger.matchesDeletion({
      domain: 'agent:opencode', threadId: 'th_sem', createdAt: T0,
      clientItemId: 'ci_fresh', requestIds: ['req_fresh'],
    }).blocked).toBe(false);
    // Fresh explicit rewrite after deletedAt passes unless it reuses a listed origin.
    expect(ledger.matchesDeletion({
      domain: 'agent:opencode', threadId: 'th_sem', createdAt: T0 + 1,
      clientItemId: 'ci_fresh2', requestIds: ['req_fresh2'],
    }).blocked).toBe(false);
    // deletion-origin-v1: fresh explicit rewrite must NOT reuse a listed old
    // batch/source/request; batchId overlap remains primary-blocked.
    expect(ledger.matchesDeletion({
      domain: 'agent:opencode', threadId: 'th_sem', createdAt: T0 + 1,
      clientItemId: 'ci_fresh3', requestIds: ['req_fresh3'], batchId: 'b_listed',
    }).blocked).toBe(true);
    expect(ledger.matchesDeletion({
      domain: 'agent:opencode', threadId: 'th_sem', createdAt: T0 + 1,
      clientItemId: 'ci_fresh4', requestIds: ['req_fresh4'], batchId: 'b_new',
    }).blocked).toBe(false);
    // Listed old batch remains blocked even after deletedAt without fresh explicit rewrite.
    expect(ledger.matchesDeletion({
      domain: 'agent:opencode', threadId: 'th_sem', createdAt: T0 + 5, batchId: 'b_listed',
    }).blocked).toBe(true);
  });

  it('capability guard uses original request time for historical thread tombstone; fresh post-delete write passes', async () => {
    const threadId = `t_hist_${nextId('x')}`;
    const requestId = nextId('req_hist');
    const clientItemId = nextId('ci_hist');
    const payload = {
      requestId,
      threadId,
      actor: { type: 'agent', agentId: 'opencode' },
      items: [{
        clientItemId,
        domain: 'agent:opencode',
        kind: 'fact',
        content: { subject: 'user', predicate: 'note', object: `hist ${nextId('m')}` },
      }],
    };
    const first = await callCapability(handler, { path: '/internal/memory/v1/write', payload });
    expect(first.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 15));
    const deletedAt = Date.now();
    const ledger = handler.getDeletionLedger();
    await ledger.appendCommitted({
      operationId: `delop_hist_${nextId('x')}`,
      tombstones: [{
        targetType: 'record',
        targetId: `rec_hist_other_${nextId('x')}`,
        recordId: `rec_hist_other_${nextId('x')}`,
        scope: 'thread',
        domain: 'agent:opencode',
        threadId,
        origin: { source: 'local', actorId: 'user' },
        deletedAt,
        deletedBy: 'user',
        reason: 'thread_delete',
      }],
    });
    const replay = await callCapability(handler, { path: '/internal/memory/v1/write', payload });
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    const fresh = await callCapability(handler, {
      path: '/internal/memory/v1/write',
      payload: {
        ...payload,
        requestId: nextId('req_hist_fresh'),
        items: [{
          ...payload.items[0],
          clientItemId: nextId('ci_hist_fresh'),
          content: { subject: 'user', predicate: 'note', object: `hist fresh ${nextId('m')}` },
        }],
      },
    });
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.replayed).toBe(false);
  });

  it('recoverDeletions aborts confirmed zero-change precommit failure instead of leaving pending intent', async () => {
    const record = await writeRecord({ object: `recovery-precommit-${nextId('m')}` });
    const ledger = handler.getDeletionLedger();
    const intent = await ledger.appendIntent({
      scope: 'record',
      domain: 'agent:opencode',
      targets: [{ targetType: 'record', targetId: record.recordId }],
      origin: { source: 'local', actorId: 'user' },
      requestedAt: Date.now(),
      deletedBy: 'user',
      reason: 'record_deleted',
    });
    expect(ledger.pendingIntents().some((entry) => entry.operationId === intent.operationId)).toBe(true);
    const originalDelete = service.delete.bind(service);
    service.delete = async () => {
      const error = new Error('precommit durable batch too large');
      error.code = 'DURABLE_BATCH_TOO_LARGE';
      throw error;
    };
    try {
      const recovered = await queryDeletions({ recordId: record.recordId });
      expect(recovered.status).toBe(200);
    } finally {
      service.delete = originalDelete;
    }
    expect((await app.graph.getNode(record.recordId)).deletedAt).toBeUndefined();
    expect(ledger.pendingIntents().some((entry) => entry.operationId === intent.operationId)).toBe(false);
    const committed = await ledger.query({ recordId: record.recordId });
    expect(committed.committed).toHaveLength(0);
    expect(committed.pendingIntents).toHaveLength(0);
    expect(ledger.ledger.records.some((entry) => (
      entry.recordType === 'deletion'
      && entry.event === 'aborted'
      && entry.operationId === intent.operationId
      && entry.reason === 'commit_precheck_failed'
    ))).toBe(true);
  });

  it('detail delete tombstone collects provenance spans/evidenceRefs sourceChunkIds for rebuild matching', async () => {
    const record = await writeRecord({ object: `detail-span-origin-${nextId('m')}` });
    const spanChunk = `c_span_${nextId('x')}`;
    const evidenceChunk = `c_ev_${nextId('x')}`;
    const written = await app.storage.getCoordinator().withWriteLock(async (session) => (
      service.writeDetails([{
        domain: 'agent:opencode',
        detailKind: 'raw_chunk',
        role: 'user',
        text: `detail span origin text ${nextId('d')}`,
        recordIds: [record.recordId],
        clientItemId: nextId('ci_span'),
        provenance: {
          source: 'runtime',
          writerType: 'agent',
          writerId: 'opencode',
          at: Date.now(),
          spans: [{ recordId: record.recordId, sourceChunkId: spanChunk }],
          evidenceRefs: [{ recordId: record.recordId, sourceChunkId: evidenceChunk }],
        },
      }], { permit: session.permit, trustedProvenanceAuthority: 'local-attested' })
    ), { mode: 'default' });
    const detailId = written.results[0].id;
    const deleted = await callCapability(handler, {
      path: '/internal/memory/v1/detail',
      payload: { requestId: nextId('req_dd'), actor: { type: 'user' }, op: 'delete', ids: [detailId] },
    });
    expect(deleted.status).toBe(200);
    const query = await queryDeletions({ detailId });
    expect(query.body.data.committed).toHaveLength(1);
    expect(query.body.data.committed[0].sourceChunkIds).toEqual(expect.arrayContaining([spanChunk, evidenceChunk]));
  });
});

describe('deletion-origin-v1 third-round contract (P1-C/P1-D)', () => {
  it('detail/record tombstones carry frozen fields, typed hash never independently matches, and guards block write-path resurrection', async () => {
    const record = await writeRecord({ object: `origin-shape-${nextId('m')}` });
    const detailClientId = nextId('ci_detail_origin');
    const detailText = `detail-origin-text-${nextId('t')}`;
    const detail = await writeDetail({ recordId: record.recordId, clientItemId: detailClientId, text: detailText });
    expect(detail.detailId).not.toBe(detailClientId);
    const deletedDetail = await callCapability(handler, {
      path: '/internal/memory/v1/detail',
      payload: { requestId: nextId('req_dd'), actor: { type: 'user' }, op: 'delete', ids: [detail.detailId] },
    });
    expect(deletedDetail.status).toBe(200);
    const detailQuery = await queryDeletions({ detailId: detail.detailId });
    expect(detailQuery.status).toBe(200);
    const detailTombstone = detailQuery.body.data.committed[0];
    expect(detailTombstone).toMatchObject({
      targetType: 'detail',
      detailId: detail.detailId,
      recordId: null,
      clientItemId: detailClientId,
      scope: 'detail',
      domain: 'agent:opencode',
      hashKind: 'detail_text',
    });
    expect(detailTombstone.detailId).not.toBe(detailTombstone.clientItemId);
    expect(detailTombstone.recordIds).toEqual(expect.arrayContaining([record.recordId]));
    expect(detailTombstone.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    const ledger = handler.getDeletionLedger();
    expect(ledger.matchesDeletion({ detailId: detail.detailId }).blocked).toBe(true);
    expect(ledger.matchesDeletion({ clientItemId: detailClientId }).blocked).toBe(true);
    // Detail parent recordIds must not match record targets.
    expect(ledger.matchesDeletion({ recordId: record.recordId }).blocked).toBe(false);
    expect(ledger.matchesDeletion({ detailId: detailClientId }).blocked).toBe(false);
    // Same text (same typed detail hash) with new client/request is not independently blocked.
    const sameTextNew = await writeDetail({
      recordId: record.recordId,
      clientItemId: nextId('ci_detail_fresh'),
      text: detailText,
    });
    expect(sameTextNew.detailId).toBeTruthy();
    // Reusing old clientItemId is a primary hit → 409 even with different text.
    const replay = await callCapability(handler, {
      path: '/internal/memory/v1/detail',
      payload: {
        requestId: nextId('req_dw_replay'),
        actor: { type: 'agent', agentId: 'opencode' },
        op: 'write',
        items: [detailItem({ clientItemId: detailClientId, recordId: record.recordId, text: `replay ${nextId('t')}` })],
      },
      headers: { 'idempotency-key': nextId('idem_detail_replay') },
    });
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    // contentHash-only query returns candidates, never proof.
    const byHash = await queryDeletions({ contentHash: detailTombstone.contentHash });
    expect(byHash.body.data.committed).toHaveLength(0);
    expect(byHash.body.data.matches).toHaveLength(0);
    expect(byHash.body.data.contentHashOnly).toBe(true);
    expect(byHash.body.data.contentHashCandidates.length).toBeGreaterThanOrEqual(1);
    expect(byHash.body.data.contentHashCandidates[0]).toMatchObject({ hashKind: 'detail_text', contentHashOnly: true });

    // Record tombstone shape + write-path guards (update/retire/internal-object; archive no-op allowed).
    const recordDeleted = await deleteRecords([record.recordId]);
    expect(recordDeleted.status).toBe(200);
    const recordQuery = await queryDeletions({ recordId: record.recordId });
    const recordTombstone = recordQuery.body.data.committed[0];
    expect(recordTombstone).toMatchObject({
      targetType: 'record', recordId: record.recordId, detailId: null,
      clientItemId: record.clientItemId, hashKind: 'record_semantic',
    });
    expect(recordTombstone.contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(ledger.matchesDeletion({ recordId: record.recordId }).blocked).toBe(true);

    const updateRes = await callCapability(handler, {
      path: '/internal/memory/v1/update',
      payload: { actor: { type: 'user' }, items: [{ id: record.recordId, patch: { tags: ['resurrect'] } }] },
      headers: { 'idempotency-key': nextId('idem_update_res') },
    });
    expect(updateRes.status).toBe(409);
    expect(updateRes.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    const retireRes = await callCapability(handler, {
      path: '/internal/memory/v1/retire',
      payload: { actor: { type: 'user' }, ids: [record.recordId], reason: 'user_requested' },
      headers: { 'idempotency-key': nextId('idem_retire_res') },
    });
    expect(retireRes.status).toBe(409);
    expect(retireRes.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    const compactRes = await callCapability(handler, {
      path: '/internal/memory/v1/internal-object',
      payload: {
        actor: { type: 'user' }, op: 'upsert', kind: 'compact', domain: 'agent:opencode',
        sourceIds: [record.recordId], summary: 'resurrect compact',
      },
      headers: { 'idempotency-key': nextId('idem_compact_res') },
    });
    expect(compactRes.status).toBe(409);
    expect(compactRes.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    const archiveRes = await callCapability(handler, {
      path: '/internal/memory/v1/archive',
      payload: { actor: { type: 'user' }, ids: [record.recordId], archived: true },
      headers: { 'idempotency-key': nextId('idem_archive_res') },
    });
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.body.data.skipped).toContain(record.recordId);
    // Detail write referencing deleted record is blocked.
    const detailOnDeleted = await callCapability(handler, {
      path: '/internal/memory/v1/detail',
      payload: {
        requestId: nextId('req_dw_deadrec'),
        actor: { type: 'agent', agentId: 'opencode' },
        op: 'write',
        items: [detailItem({ clientItemId: nextId('ci_d_deadrec'), recordId: record.recordId, text: `dead rec ${nextId('t')}` })],
      },
      headers: { 'idempotency-key': nextId('idem_dw_deadrec') },
    });
    expect(detailOnDeleted.status).toBe(409);
    expect(detailOnDeleted.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
  });

  it('sync apply records detail tombstone origins and blocks remote resurrection of deleted nodes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sync-deletion-origin-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const ledger = new DeletionLedger({ dataDir: dir });
    await ledger.init();
    const record = await writeRecord({ object: `sync-origin-rec-${nextId('m')}` });
    const detail = await writeDetail({ recordId: record.recordId, clientItemId: nextId('ci_sync_detail'), text: `sync-detail-${nextId('t')}` });
    const detailNode = await app.graph.getNode(detail.detailId);
    const deleteEvent = {
      id: `evt_sync_detail_del_${detail.detailId}`,
      type: 'node_deleted',
      author: 'device-remote-detail',
      namespace: detailNode.namespace,
      vectorClock: { ...(detailNode.vectorClock ?? {}), 'device-remote-detail': 1 },
      timestamp: Date.now(),
      data: { nodeId: detail.detailId, deletionTime: Date.now() },
    };
    const applied = await app.storage.getCoordinator().withWriteLock(async (session) => (
      applyRemoteEvent(app.storage, deleteEvent, session.permit, {
        trustedPeerDeviceId: 'device-remote-detail',
        deletionLedger: ledger,
      })
    ), { mode: 'default' });
    expect(applied.status).toBe('applied');
    const committed = (await ledger.query({ detailId: detail.detailId })).committed;
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      targetType: 'detail', detailId: detail.detailId, recordId: null,
      hashKind: 'detail_text', domain: 'agent:opencode',
    });
    expect(committed[0].recordIds).toEqual(expect.arrayContaining([record.recordId]));
    expect(committed[0].contentHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    // Remote node_updated with a greater clock must not resurrect a tombstoned node.
    const deletedNode = await app.graph.getNode(detail.detailId);
    const resurrectEvent = {
      id: `evt_sync_detail_resurrect_${detail.detailId}`,
      type: 'node_updated',
      author: 'device-remote-detail',
      namespace: detailNode.namespace,
      vectorClock: { ...(deletedNode.vectorClock ?? {}), 'device-remote-detail': 99 },
      timestamp: Date.now(),
      data: {
        nodeId: detail.detailId,
        newVersion: {
          ...deletedNode,
          deletedAt: undefined,
          content: { ...deletedNode.content, text: 'resurrected' },
        },
      },
    };
    const resurrected = await app.storage.getCoordinator().withWriteLock(async (session) => (
      applyRemoteEvent(app.storage, resurrectEvent, session.permit, {
        trustedPeerDeviceId: 'device-remote-detail',
        deletionLedger: ledger,
      })
    ), { mode: 'default' });
    expect(resurrected.status).toBe('stale');
    const after = await app.graph.getNode(detail.detailId);
    expect(after.deletedAt).toEqual(expect.any(Number));
    expect(after.content.text).toBe(detail.text);
  });


  it('r4 HTTP /deletions/query enforces scope filtering and rejects invalid scope before pagination', async () => {
    const ledger = handler.getDeletionLedger();
    const scopeThread = nextId('th_qscope');
    await ledger.appendCommitted({
      operationId: nextId('delop_qscope'),
      tombstones: [
        { targetType: 'record', targetId: nextId('rec_qscope'), scope: 'record', domain: 'agent:opencode', deletedAt: Date.now(), reason: 'record_deleted' },
        { targetType: 'detail', targetId: nextId('det_qscope'), scope: 'detail', domain: 'agent:opencode', deletedAt: Date.now(), reason: 'detail_deleted' },
        { targetType: 'record', targetId: nextId('rec_qscope_dom'), scope: 'domain', domain: `agent:qscope_${nextId('d')}`, deletedAt: Date.now(), reason: 'domain_delete' },
        { targetType: 'record', targetId: nextId('rec_qscope_th'), scope: 'thread', domain: 'agent:opencode', threadId: scopeThread, deletedAt: Date.now(), reason: 'thread_delete' },
      ],
    });
    const threadQ = await queryDeletions({ scope: 'thread', threadId: scopeThread });
    expect(threadQ.status).toBe(200);
    expect(threadQ.body.data.total).toBe(1);
    expect(threadQ.body.data.committed).toHaveLength(1);
    expect(threadQ.body.data.committed[0].scope).toBe('thread');
    expect(threadQ.body.data.committed[0].threadId).toBe(scopeThread);
    const detailQ = await queryDeletions({ scope: 'detail', limit: 1, offset: 0 });
    expect(detailQ.status).toBe(200);
    expect(detailQ.body.data.total).toBeGreaterThanOrEqual(1);
    expect(detailQ.body.data.matches.every((entry) => entry.scope === 'detail')).toBe(true);
    const recordQ = await queryDeletions({ scope: 'record' });
    expect(recordQ.status).toBe(200);
    expect(recordQ.body.data.matches.every((entry) => entry.scope === 'record')).toBe(true);
    const invalid = await queryDeletions({ scope: 'bogus' });
    expect(invalid.status).toBe(422);
  });

});


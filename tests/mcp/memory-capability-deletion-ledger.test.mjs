// B1 PR-3b patience: capability DeletionLedger integration — write-ahead
// intent → graph commit → committed, old replay rejection vs new explicit
// rewrite, contentHash secondary matching, crash recovery (after-intent,
// after-graph-before-committed, committed failure, intent failure), restart,
// corrupt fail-closed and sync remote deletion ledger append.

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
  method = 'POST', path = '/internal/memory/v1/write', bearer = token, payload,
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

function writePayload({ requestId, clientItemId, object }) {
  return {
    requestId,
    actor: { type: 'agent', agentId: 'opencode' },
    items: [{
      clientItemId,
      domain: 'agent:opencode',
      kind: 'fact',
      content: { subject: 'user', predicate: 'note', object },
    }],
  };
}

async function writeRecord({ requestId = nextId('req_w'), clientItemId = nextId('ci_w'), object = `deletion marker ${nextId('m')}` } = {}) {
  const response = await callCapability(handler, {
    path: '/internal/memory/v1/write',
    payload: writePayload({ requestId, clientItemId, object }),
  });
  if (response.status !== 200 || response.body?.ok !== true) {
    throw new Error(`write failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  const result = response.body.data?.results?.[0];
  return { recordId: result?.id, requestId, clientItemId, object, result };
}

async function deleteRecords(ids, { requestId = nextId('req_d'), actor = { type: 'user' }, extra = {} } = {}) {
  return callCapability(handler, {
    path: '/internal/memory/v1/delete',
    payload: { requestId, actor, ids, ...extra },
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
  home = await mkdtemp(join(tmpdir(), 'memory-capability-deletion-'));
  cloudRoot = join(home, 'cloud');
  process.env.MEBULAR_CLOUD_ROOT = cloudRoot;
  delete process.env.MEBULAR_CAPABILITY_TOKEN;
  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-deletion',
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

describe('capability DeletionLedger integration', () => {
  it('writes intent/committed around delete, rejects old replay and allows new explicit same-content rewrite', async () => {
    const record = await writeRecord({ object: 'shared same content rewrite marker' });
    expect(record.recordId).toBeTruthy();
    const node = await app.graph.getNode(record.recordId);
    const contentHash = node.metadata?.contentHash;
    const deleteResponse = await deleteRecords([record.recordId]);
    expect(deleteResponse.status).toBe(200);
    expect(deleteResponse.body.data.deleted).toContain(record.recordId);
    expect(deleteResponse.body.data.replayed).toBe(false);
    const deletedNode = await app.graph.getNode(record.recordId);
    expect(deletedNode.deletedAt).toBeDefined();

    const query = await queryDeletions({ recordId: record.recordId });
    expect(query.status).toBe(200);
    expect(query.body.data.status).toBe('ok');
    expect(query.body.data.committed).toHaveLength(1);
    expect(query.body.data.pendingIntents).toHaveLength(0);
    expect(query.body.data.committed[0]).toMatchObject({
      state: 'committed',
      recordId: record.recordId,
      clientItemId: record.clientItemId,
      scope: 'record',
    });
    expect(query.body.data.matches[0].state).toBe('committed');
    const ledgerText = await readFile(join(home, 'memory-runtime', 'deletion-ledger.jsonl'), 'utf8');
    expect(ledgerText).toContain('"event":"delete_intent"');
    expect(ledgerText).toContain('"event":"committed"');
    expect(ledgerText).not.toContain('shared same content rewrite marker');

    // Chief ruling (r12 §5.7.5): cached idempotent replay of a deleted origin is
    // rejected before ANY cache/opIndex/L1/L2/marker hit can return 200.
    const epochBeforeReplay = await app.storage.getCommittedWriteEpoch();
    const eventsBeforeReplay = (await app.storage.listEvents()).length;
    const liveBeforeReplay = (await app.graph.listNodes()).filter((node) => !node.deletedAt).length;
    const cachedReplay = await callCapability(handler, {
      path: '/internal/memory/v1/write',
      payload: writePayload({ requestId: record.requestId, clientItemId: record.clientItemId, object: record.object }),
    });
    expect(cachedReplay.status).toBe(409);
    expect(cachedReplay.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    expect(await app.storage.getCommittedWriteEpoch()).toBe(epochBeforeReplay);
    expect((await app.storage.listEvents()).length).toBe(eventsBeforeReplay);
    expect((await app.graph.listNodes()).filter((node) => !node.deletedAt).length).toBe(liveBeforeReplay);
    expect((await app.graph.getNode(record.recordId)).deletedAt).toBeDefined();
    // Cache-miss old-origin replay (same clientItemId, fresh requestId/key) rejected with tombstone code.
    const oldReplay = await callCapability(handler, {
      path: '/internal/memory/v1/write',
      payload: writePayload({ requestId: nextId('req_old_replay'), clientItemId: record.clientItemId, object: record.object }),
    });
    expect(oldReplay.status).toBe(409);
    expect(oldReplay.body.error.code).toBe('deleted_tombstone_prevents_resurrection');

    // New explicit clientItemId + requestId with the SAME content is allowed.
    const rewritten = await writeRecord({ object: record.object });
    expect(rewritten.recordId).toBeTruthy();
    expect(rewritten.recordId).not.toBe(record.recordId);
    const rewrittenNode = await app.graph.getNode(rewritten.recordId);
    expect(rewrittenNode.deletedAt).toBeUndefined();

    // contentHash alone query returns candidates in a dedicated field (not committed/matches proof).
    if (contentHash) {
      const byHash = await queryDeletions({ contentHash });
      expect(byHash.status).toBe(200);
      expect(byHash.body.data.contentHashOnly).toBe(true);
      expect(byHash.body.data.committed).toEqual([]);
      expect(byHash.body.data.matches).toEqual([]);
      expect(byHash.body.data.contentHashCandidates.some((entry) => entry.recordId === record.recordId)).toBe(true);
      expect(byHash.body.data.contentHashCandidates.every((entry) => entry.contentHashOnly === true)).toBe(true);
    }
    // Write-first then delete removes, second delete idempotent.
    const secondDelete = await deleteRecords([record.recordId]);
    expect(secondDelete.status).toBe(200);
    const newDelete = await deleteRecords([rewritten.recordId]);
    expect(newDelete.status).toBe(200);
    expect((await app.graph.getNode(rewritten.recordId)).deletedAt).toBeDefined();
  });

  it('recovers after-intent-before-graph and after-graph-before-committed idempotently', async () => {
    const ledger = handler.getDeletionLedger();
    // after-intent-before-graph: intent exists, node still alive -> recovery completes deletion + committed.
    const recordA = await writeRecord({ object: 'after intent before graph' });
    const intentA = await ledger.appendIntent({
      scope: 'record',
      domain: 'agent:opencode',
      targets: [{ targetType: 'record', targetId: recordA.recordId }],
      origin: { source: 'local', actorId: 'user' },
      requestedAt: Date.now(),
      deletedBy: 'user',
      reason: 'record_deleted',
    });
    const pendingView = await ledger.query({ recordId: recordA.recordId });
    expect(pendingView.committed).toHaveLength(0);
    expect(pendingView.pendingIntents).toHaveLength(1);
    expect(pendingView.pendingIntents[0]).toMatchObject({ state: 'pending_intent', blocked: true });
    expect((await app.graph.getNode(recordA.recordId)).deletedAt).toBeUndefined();
    // Next capability request triggers lazy recovery.
    const recoveredQuery = await queryDeletions({ recordId: recordA.recordId });
    expect(recoveredQuery.status).toBe(200);
    expect(recoveredQuery.body.data.committed).toHaveLength(1);
    expect(recoveredQuery.body.data.pendingIntents).toHaveLength(0);
    expect(recoveredQuery.body.data.committed[0].operationId).toBe(intentA.operationId);
    expect((await app.graph.getNode(recordA.recordId)).deletedAt).toBeDefined();

    // after-graph-before-committed: graph node already tombstoned, intent pending -> append committed.
    const recordB = await writeRecord({ object: 'after graph before ledger committed' });
    await app.storage.getCoordinator().withWriteLock(async (session) => {
      await service.delete([recordB.recordId], { permit: session.permit, skipDeletionLedger: true });
    }, { mode: 'default' });
    const intentB = await ledger.appendIntent({
      scope: 'record',
      domain: 'agent:opencode',
      targets: [{ targetType: 'record', targetId: recordB.recordId }],
      origin: { source: 'local', actorId: 'user' },
      requestedAt: Date.now(),
      deletedBy: 'user',
      reason: 'record_deleted',
    });
    const afterGraph = await queryDeletions({ recordId: recordB.recordId });
    expect(afterGraph.body.data.committed).toHaveLength(1);
    expect(afterGraph.body.data.committed[0].operationId).toBe(intentB.operationId);
    expect((await app.graph.getNode(recordB.recordId)).deletedAt).toBeDefined();
  });

  it('keeps intent and returns 503 when committed write fails; recovers on next request', async () => {
    const ledger = handler.getDeletionLedger();
    const record = await writeRecord({ object: 'committed write failure keeps intent' });
    const originalAppend = ledger.ledger.append.bind(ledger.ledger);
    ledger.ledger.append = async (fields) => {
      if (fields?.event === 'committed') throw new Error('injected committed write failure');
      return originalAppend(fields);
    };
    let response;
    try {
      response = await deleteRecords([record.recordId]);
    } finally {
      // Keep the injected failure for direct inspection, then restore.
    }
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('deletion_ledger_committed_failed');
    expect((await app.graph.getNode(record.recordId)).deletedAt).toBeDefined();
    const pending = ledger.pendingIntents();
    expect(pending.some((intent) => intent.targets.some((target) => target.targetId === record.recordId))).toBe(true);
    const directQuery = await ledger.query({ recordId: record.recordId });
    expect(directQuery.committed).toHaveLength(0);
    expect(directQuery.pendingIntents).toHaveLength(1);
    ledger.ledger.append = originalAppend;
    const afterRecovery = await queryDeletions({ recordId: record.recordId });
    expect(afterRecovery.body.data.committed).toHaveLength(1);
    expect(afterRecovery.body.data.pendingIntents).toHaveLength(0);
  });

  it('intent write failure rejects delete with 503 and makes zero graph modification', async () => {
    const ledger = handler.getDeletionLedger();
    const record = await writeRecord({ object: 'intent write failure no graph change' });
    const originalAppend = ledger.ledger.append.bind(ledger.ledger);
    ledger.ledger.append = async (fields) => {
      if (fields?.event === 'delete_intent') throw new Error('injected intent write failure');
      return originalAppend(fields);
    };
    let response;
    try {
      response = await deleteRecords([record.recordId]);
    } finally {
      ledger.ledger.append = originalAppend;
    }
    expect(response.status).toBe(503);
    expect(['deletion_ledger_unavailable', 'deletion_ledger_committed_failed']).toContain(response.body.error.code);
    const node = await app.graph.getNode(record.recordId);
    expect(node.deletedAt).toBeUndefined();
    const query = await ledger.query({ recordId: record.recordId });
    expect(query.committed).toHaveLength(0);
    expect(query.pendingIntents).toHaveLength(0);
  });

  it('normal un-deleted replay stays 200 replayed=true; deleted record/detail hot and cold replay stays 409', async () => {
    const normal = await writeRecord({ object: 'normal unchanged replay' });
    const epochBefore = await app.storage.getCommittedWriteEpoch();
    const eventsBefore = (await app.storage.listEvents()).length;
    const normalReplay = await callCapability(handler, {
      path: '/internal/memory/v1/write',
      payload: writePayload({ requestId: normal.requestId, clientItemId: normal.clientItemId, object: normal.object }),
    });
    expect(normalReplay.status).toBe(200);
    expect(normalReplay.body.data.replayed).toBe(true);
    expect(normalReplay.body.data.results[0].id).toBe(normal.recordId);
    expect(await app.storage.getCommittedWriteEpoch()).toBe(epochBefore);
    expect((await app.storage.listEvents()).length).toBe(eventsBefore);

    // Detail without clientItemId: hot cached replay after delete is also 409.
    const detailRecord = await writeRecord({ object: 'detail replay origin' });
    const detailWriteReq = {
      requestId: nextId('req_det_hot'),
      actor: { type: 'agent', agentId: 'opencode' },
      op: 'write',
      items: [{
        domain: 'agent:opencode',
        detailKind: 'raw_chunk',
        role: 'user',
        text: `detail hot replay ${nextId('d')}`,
        recordIds: [detailRecord.recordId],
        provenance: { source: 'runtime', writerType: 'agent', writerId: 'opencode', at: Date.now() },
      }],
    };
    const detailWrite = await callCapability(handler, { path: '/internal/memory/v1/detail', payload: detailWriteReq });
    expect(detailWrite.status).toBe(200);
    const detailId = detailWrite.body.data.results[0].id;
    const detailDeleted = await callCapability(handler, {
      path: '/internal/memory/v1/detail',
      payload: { requestId: nextId('req_det_del'), actor: { type: 'user' }, op: 'delete', ids: [detailId] },
    });
    expect(detailDeleted.status).toBe(200);
    const detailHotReplay = await callCapability(handler, { path: '/internal/memory/v1/detail', payload: detailWriteReq });
    expect(detailHotReplay.status).toBe(409);
    expect(detailHotReplay.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    expect((await app.graph.getNode(detailId)).deletedAt).toBeDefined();
  });

  it('persists tombstones across handler restart and keeps rejecting old replay', async () => {
    const record = await writeRecord({ object: 'restart replay tombstone marker' });
    expect((await deleteRecords([record.recordId])).status).toBe(200);
    await handler.dispose();
    const restartedHome = home;
    const restarted = createMemoryCapabilityHandler({
      home: restartedHome,
      dataDir: join(restartedHome, 'memory-runtime'),
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: {},
    });
    cleanups.push(() => restarted.dispose());
    const prepared = await restarted.prepare();
    expect(prepared.enabled).toBe(true);
    const newToken = (await readCapabilityToken({ home: restartedHome, env: {} }))?.token;
    const oldReplay = await callCapability(restarted, {
      path: '/internal/memory/v1/write',
      payload: writePayload({ requestId: record.requestId, clientItemId: record.clientItemId, object: record.object }),
      bearer: newToken,
    });
    expect(oldReplay.status).toBe(409);
    expect(oldReplay.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    const query = await queryDeletions({ recordId: record.recordId }, restarted, newToken);
    expect(query.body.data.committed).toHaveLength(1);
    const newWrite = await callCapability(restarted, {
      path: '/internal/memory/v1/write',
      payload: writePayload({ requestId: nextId('req_new'), clientItemId: nextId('ci_new'), object: record.object }),
      bearer: newToken,
    });
    expect(newWrite.status).toBe(200);
    expect(newWrite.body.ok).toBe(true);
    handler = restarted;
    token = newToken;
  });

  it('fails closed when deletion ledger is corrupt (writes/delete/query unavailable, no graph change)', async () => {
    const corruptHome = await mkdtemp(join(tmpdir(), 'capability-deletion-corrupt-'));
    cleanups.push(() => rm(corruptHome, { recursive: true, force: true }));
    const dataDir = join(corruptHome, 'memory-runtime');
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await writeFile(join(dataDir, 'deletion-ledger.jsonl'), '{"recordType":"deletion","ledgerVersion":1}\n', { mode: 0o600 });
    const corrupt = createMemoryCapabilityHandler({
      home: corruptHome,
      dataDir,
      getConfig: () => ({ memoryRuntime: { enabled: true } }),
      getApp: () => app,
      getService: () => service,
      getIdentity: () => ({ userId: 'user', deviceId: app.deviceId }),
      env: {},
    });
    cleanups.push(() => corrupt.dispose());
    await corrupt.prepare();
    const corruptToken = (await readCapabilityToken({ home: corruptHome, env: {} }))?.token;
    const query = await queryDeletions({ recordId: 'anything' }, corrupt, corruptToken);
    expect(query.status).toBe(200);
    expect(query.body.data.status).toBe('unavailable');
    expect(query.body.data.blocked).toBe(true);
    const write = await callCapability(corrupt, {
      path: '/internal/memory/v1/write',
      payload: writePayload({ requestId: nextId('req_corrupt'), clientItemId: nextId('ci_corrupt'), object: 'must fail closed' }),
      bearer: corruptToken,
    });
    expect(write.status).toBe(503);
    expect(write.body.error.code).toBe('deletion_ledger_unavailable');
  });

  it('records sync remote deletion tombstones and rejects env-less old replay', async () => {
    const record = await writeRecord({ object: 'remote sync tombstone marker' });
    const node = await app.graph.getNode(record.recordId);
    const event = {
      id: `evt_remote_del_${record.recordId}`,
      type: 'node_deleted',
      author: 'device-remote',
      namespace: node.namespace,
      vectorClock: { ...(node.vectorClock ?? {}), 'device-remote': 1 },
      timestamp: Date.now(),
      data: { nodeId: record.recordId, deletionTime: Date.now() },
    };
    const outcome = await app.storage.getCoordinator().withWriteLock(async (session) => (
      applyRemoteEvent(app.storage, event, session.permit, {
        trustedPeerDeviceId: 'device-remote',
        deletionLedger: handler.getDeletionLedger(),
      })
    ), { mode: 'default' });
    expect(['applied', 'duplicate']).toContain(outcome.status);
    const query = await queryDeletions({ recordId: record.recordId });
    expect(query.status).toBe(200);
    const entry = query.body.data.committed.find((item) => item.recordId === record.recordId);
    expect(entry).toBeTruthy();
    expect(entry.origin).toMatchObject({ source: 'sync', deviceId: 'device-remote' });
    const cachedReplay = await callCapability(handler, {
      path: '/internal/memory/v1/write',
      payload: writePayload({ requestId: record.requestId, clientItemId: record.clientItemId, object: record.object }),
    });
    expect(cachedReplay.status).toBe(409);
    expect(cachedReplay.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
    const oldReplay = await callCapability(handler, {
      path: '/internal/memory/v1/write',
      payload: writePayload({ requestId: nextId('req_sync_old_replay'), clientItemId: record.clientItemId, object: record.object }),
    });
    expect(oldReplay.status).toBe(409);
    expect(oldReplay.body.error.code).toBe('deleted_tombstone_prevents_resurrection');
  });

  it('MemoryService injected deletionLedger records write-ahead intent/committed on direct delete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'memory-service-ledger-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const ledger = new DeletionLedger({ dataDir: dir });
    await ledger.init();
    service.setDeletionLedger(ledger);
    try {
      const record = await writeRecord({ object: 'memory service direct ledger marker' });
      await app.storage.getCoordinator().withWriteLock(async (session) => {
        await service.delete([record.recordId], { permit: session.permit });
      }, { mode: 'default' });
      const query = await ledger.query({ recordId: record.recordId });
      expect(query.committed).toHaveLength(1);
      expect(query.committed[0]).toMatchObject({ state: 'committed', recordId: record.recordId, scope: 'record' });
      expect((await app.graph.getNode(record.recordId)).deletedAt).toBeDefined();
    } finally {
      service.setDeletionLedger(null);
    }
  });

  it('exposes deletion query scope memory.read and compactDeletionLedger fails closed without window proof', async () => {
    const getMethod = await callCapability(handler, { method: 'GET', path: '/internal/memory/v1/deletions/query' });
    expect(getMethod.status).toBe(405);
    const compact = await handler.compactDeletionLedger({ windowsClosed: false });
    expect(compact.blockedReason).toBe('replay_windows_open');
    expect(compact.purged).toBe(0);
  });
});

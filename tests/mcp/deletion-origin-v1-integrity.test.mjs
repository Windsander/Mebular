// deletion-origin-v1 real-chain regressions:
// - P1-A real B1 attested /write and /detail partial deletion rebatch through
//   real capability HTTP (keyring sign + prepareAttestedRouteRequest) with
//   digest/finalize/provenance rebuild, invalid provenance dead+audit;
// - P1-B offline outbox/staging survives deletion and restart without
//   resurrection or body leakage;
// - P1-D sidecar internal-object/409 race skip paths.

import { describe, it, expect, beforeAll, afterAll, jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import { CapabilityClient, CapabilityClientError } from '../../packages/memory-runtime/src/sidecar/capability-client.js';
import { defaultSidecarConfig } from '../../packages/memory-runtime/src/sidecar/config.js';
import { defaultSidecarPolicy } from '../../packages/memory-runtime/src/sidecar/domains.js';
import { IngestService } from '../../packages/memory-runtime/src/sidecar/ingest.js';
import { SidecarLocalLayer } from '../../packages/memory-runtime/src/sidecar/local-layer.js';
import { OutboxReplayer } from '../../packages/memory-runtime/src/sidecar/outbox-replayer.js';
import { DiagnosticLog } from '../../packages/memory-runtime/src/sidecar/diagnostic-log.js';
import { computeB1SourceChunkId } from '../../packages/memory-runtime/src/sidecar/evidence.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

jest.setTimeout(60000);

let home;
let cloudRoot;
let app;
let service;
let server;
let base;
let token;
const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
const savedCapabilityToken = process.env.MEBULAR_CAPABILITY_TOKEN;
let seq = 0;
const cleanups = [];

const sha = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');
const unique = (prefix) => `${prefix}_${++seq}_${Date.now().toString(36)}`;

async function capPost(path, body, { key, headers = {}, bearer = token } = {}) {
  const res = await fetch(`${base}/internal/memory/v1${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${bearer}`,
      'content-type': 'application/json',
      ...(key ? { 'idempotency-key': key } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  let parsed = null;
  try { parsed = await res.json(); } catch { parsed = null; }
  return { status: res.status, body: parsed };
}

async function syncDeletionMirror(sc) {
  const source = join(home, 'memory-runtime', 'deletion-ledger.jsonl');
  const target = join(sc.root, 'deletion-ledger.jsonl');
  const text = await readFile(source, 'utf8');
  await writeFile(target, text, { mode: 0o600 });
}

async function createSidecar(label, { diagnostics = true, b1 = true } = {}) {
  const root = join(home, `sidecar-${label}-${unique('root')}`);
  const local = new SidecarLocalLayer({ root });
  await local.init();
  const diag = diagnostics
    ? new DiagnosticLog({ dir: join(root, 'diagnostic-logs') })
    : null;
  const client = new CapabilityClient({
    baseUrl: `${base}/internal/memory/v1`,
    token,
    dataDir: join(home, 'memory-runtime'),
    ...(b1 ? { provenanceAttestationSecretPath: join(home, 'memory-runtime', 'provenance-attestation-secret') } : {}),
    retries: 0,
    retryDelayMs: 0,
  });
  const sidecar = new IngestService({
    config: defaultSidecarConfig(),
    local,
    client,
    identity: { cloudId: 'cl_dov', profileId: 'default', hostId: 'h_dov' },
    policy: defaultSidecarPolicy(),
    dependencies: b1
      ? { b1ReleaseGate: true, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' }
      : {},
    ...(diag ? { diagnostics: diag } : {}),
  });
  await sidecar.init();
  cleanups.push(async () => sidecar.stop());
  return { root, local, client, sidecar, diagnostics: diag, diagDir: diag ? join(root, 'diagnostic-logs') : null };
}

function makeB1Input(threadId, prefix) {
  const agentId = 'opencode';
  const chunks = [];
  const candidates = [];
  const meta = [];
  const baseAt = Date.now() - 100;
  const variants = [
    { text: 'I use VS Code', quote: 'VS Code' },
    { text: 'I use Neovim', quote: 'Neovim' },
  ];
  for (let index = 0; index < 2; index += 1) {
    const text = variants[index].text;
    const quote = variants[index].quote;
    const messageId = `m_${prefix}_${index}`;
    const contentHash = sha(text);
    const chunkIndex = 0;
    const sourceChunkId = computeB1SourceChunkId({
      agentId, threadId, messageId, role: 'user', chunkIndex, contentHash,
    });
    chunks.push({ role: 'user', text, messageId, chunkIndex, sourceChunkId, at: baseAt + index });
    candidates.push({
      kind: 'preference',
      content: { entity: 'user', preferenceType: 'editor', value: quote },
      evidence: [{ sourceChunkId, messageId, quote, quoteKind: 'quote' }],
    });
    meta.push({ text, quote, messageId, sourceChunkId, contentHash, at: baseAt + index });
  }
  return { agentId, chunks, candidates, meta };
}

async function findDiagnosticText(dir, needle, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let files = [];
    try {
      const { readdir } = await import('node:fs/promises');
      files = await readdir(dir);
    } catch { /* not yet */ }
    for (const file of files) {
      try {
        const text = await readFile(join(dir, file), 'utf8');
        if (text.includes(needle)) return text;
      } catch { /* ignore */ }
    }
    if (Date.now() >= deadline) return '';
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'deletion-origin-integrity-'));
  cloudRoot = join(home, 'cloud');
  process.env.MEBULAR_CLOUD_ROOT = cloudRoot;
  delete process.env.MEBULAR_CAPABILITY_TOKEN;
  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-dov',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  service = new MemoryService(app);
  server = await startHttpServer({
    home,
    app,
    service,
    config: {
      deviceId: 'device-dov',
      memoryRuntime: { enabled: true },
      sync: { namespaces: [] },
      mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
    },
    buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
    host: '127.0.0.1',
    port: 0,
    auth: 'none',
    dependencies: { b1ReleaseGate: true },
    manageMemoryRuntime: false,
  });
  base = `http://127.0.0.1:${server.port}`;
  token = (await readCapabilityToken({ home, env: {} }))?.token;
  expect(typeof token).toBe('string');
});

afterAll(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()().catch(() => undefined);
  }
  await server?.close().catch(() => undefined);
  await app?.shutdown().catch(() => undefined);
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
  if (savedCapabilityToken === undefined) delete process.env.MEBULAR_CAPABILITY_TOKEN;
  else process.env.MEBULAR_CAPABILITY_TOKEN = savedCapabilityToken;
  if (home) await rm(home, { recursive: true, force: true });
});

describe('deletion-origin-v1 real capability + sidecar HTTP chain (P1-A/P1-B)', () => {
  it('P1-A real attested /write partial rebatch: rebuilds provenance/digests, removes old origin/body, survivor 200', async () => {
    const testStarted = performance.now();
    const threadId = `th_write_${unique('t')}`;
    const sc = await createSidecar('p1a-write');
    const input = makeB1Input(threadId, 'p1a');
    const oldBatchId = `b_old_${unique('write')}`;
    const spy = jest.spyOn(sc.client, 'write').mockRejectedValueOnce(new CapabilityClientError(
      'capability_unavailable', 'injected offline before queued B1 write', { status: 503, retryable: true },
    ));
    const queued = await sc.sidecar.ingest({
      requestId: unique('req_p1a'),
      agentId: 'opencode',
      threadId,
      extractor: 'host',
      domain: 'agent:opencode',
      extraction: { batchId: oldBatchId },
      chunks: input.chunks,
      candidates: input.candidates,
    });
    spy.mockRestore();
    expect(queued.status).toBe(202);
    expect(queued.data.queued).toBe(true);
    const items = await sc.local.outbox.list();
    expect(items).toHaveLength(1);
    const original = items[0];
    expect(original.endpoint).toBe('/write');
    const originalBody = original.body;
    expect(Array.isArray(originalBody.items)).toBe(true);
    expect(originalBody.items).toHaveLength(2);
    const deletedClientId = originalBody.items[0].clientItemId;
    const keptClientId = originalBody.items[1].clientItemId;
    expect(originalBody.items[1].provenance.evidenceVersion).toBe(1);
    expect(typeof originalBody.provenanceDigest).toBe('string');
    expect(typeof originalBody.evidenceDigest).toBe('string');
    expect(originalBody.batchId).toBe(oldBatchId);
    expect(originalBody.items[1].provenance.extraction.batchId).toBe(oldBatchId);
    expect(original.meta.batchId).toBe(oldBatchId);
    expect(original.meta.b1Extraction.batchId).toBe(oldBatchId);
    const oldRequestId = original.requestId;
    expect((original.meta).originCreatedAt).toBe(input.meta[0].at);
    expect((original.meta).originExplicit).toBe(false);
    const stagingIds = original.meta.stagingChunkIds;
    expect(stagingIds).toHaveLength(2);

    // Real capability deletion on a record that shares the queued item's clientItemId.
    const online = await capPost('/write', {
      actor: { type: 'user' },
      items: [{
        clientItemId: deletedClientId,
        domain: originalBody.items[0].domain,
        kind: 'fact',
        content: { subject: 'user', predicate: 'note', object: unique('online-placeholder') },
      }],
    }, { key: unique('req_online'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(online.status).toBe(200);
    const deletedId = online.body.data.results[0].id;
    const del = await capPost('/delete', { actor: { type: 'user' }, ids: [deletedId] }, { key: unique('req_del'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(del.status).toBe(200);
    await syncDeletionMirror(sc);

    // Real two-pass replay: first pass pre-flight partial rebatch creates new
    // request/client/digest replacement and settles original; second pass sends
    // the attested replacement over real HTTP to real capability.
    let replacement = null;
    const replayer = new OutboxReplayer({
      outbox: sc.local.outbox,
      client: sc.client,
      onSettled: (item, data) => sc.sidecar.applyReplayedOutbox(item, data),
      onBeforeReplay: async (item) => {
        const decision = await sc.sidecar.prepareOutboxReplayForDeletion(item);
        const active = await sc.local.outbox.list();
        replacement = active.find((entry) => entry.id !== item.id) ?? null;
        return decision;
      },
      onDeletionRace: (item) => sc.sidecar.handleDeletionRaceSkip(item),
      onComplete: (item, outcome) => sc.sidecar.finalizeReplayedOutbox(item, outcome),
    });
    const firstPass = await replayer.replayOnce();
    expect(firstPass).toMatchObject({ dead: 0, retried: 0, remaining: 1 });
    expect(firstPass.errors).toEqual([]);
    expect(replacement).toBeTruthy();
    expect(await sc.local.outbox.list()).toHaveLength(1);
    expect(replacement.id).not.toBe(original.id);
    expect(replacement.requestId).not.toBe(oldRequestId);
    const replacementBody = replacement.body;
    expect(replacementBody.requestId).toBe(replacement.requestId);
    expect(replacementBody.items).toHaveLength(1);
    const keptItem = replacementBody.items[0];
    expect(keptItem.clientItemId).not.toBe(keptClientId);
    expect(keptItem.clientItemId).not.toBe(deletedClientId);
    expect(keptItem.provenance.evidenceVersion).toBe(1);
    const newBatchId = replacement.body.batchId;
    expect(newBatchId).toMatch(/^b_rb_[0-9a-f]{32}$/);
    expect(newBatchId).not.toBe(oldBatchId);
    expect(keptItem.batchId).toBe(newBatchId);
    expect(keptItem.provenance.extraction.batchId).toBe(newBatchId);
    expect(replacement.meta.batchId).toBe(newBatchId);
    expect(replacement.meta.b1Extraction.batchId).toBe(newBatchId);
    expect(replacement.meta.ledgerBatchId).toBeUndefined();
    expect(replacement.meta.ledgerRequestId).toBeUndefined();
    expect(replacement.meta.extractionBatchId).toBeUndefined();
    expect(replacement.createdAt).toBe(original.createdAt);
    expect(keptItem.provenance.messageIds).not.toContain(input.meta[0].messageId);
    expect(keptItem.provenance.messageIds).toContain(input.meta[1].messageId);
    expect(keptItem.provenanceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(keptItem.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof replacementBody.provenanceDigest).toBe('string');
    expect(typeof replacementBody.evidenceDigest).toBe('string');
    expect(replacementBody.provenanceDigest).not.toBe(originalBody.provenanceDigest);
    expect(replacementBody.evidenceDigest).not.toBe(originalBody.evidenceDigest);
    expect((replacement.meta).originCreatedAt).toBe((original.meta).originCreatedAt);
    expect((replacement.meta).originExplicit).toBe(false);
    expect((replacement.meta).rebatch).toBe(true);
    expect((replacement.meta).requestId).toBeUndefined();
    expect((replacement.meta).clientItemId).toBeUndefined();
    expect(JSON.stringify(replacement)).not.toContain(deletedClientId);
    expect(JSON.stringify(replacement)).not.toContain(oldRequestId);
    expect(JSON.stringify(replacement)).not.toContain(oldBatchId);
    expect(JSON.stringify(replacement)).not.toContain(input.meta[0].text);
    const stagingFile = await readFile(join(sc.root, 'staging', 'chunks.jsonl'), 'utf8').catch(() => '');
    expect(stagingFile).not.toContain(input.meta[0].text);
    expect(stagingFile).toContain(input.meta[1].text);
    expect((replacement.meta).stagingChunkIds).toEqual([stagingIds[1]]);

    const summary = await replayer.replayOnce();
    expect(summary).toMatchObject({ settled: 1, dead: 0, retried: 0, remaining: 0 });
    expect(summary.errors).toEqual([]);
    expect(await sc.local.outbox.list()).toHaveLength(0);
    const nodes = await app.storage.listNodes();
    const liveSameThread = nodes.filter((node) => node && typeof node.deletedAt !== 'number'
      && node.metadata?.provenance?.threadId === threadId);
    const liveKept = liveSameThread.filter((node) => JSON.stringify(node.content ?? {}).includes(input.meta[1].quote));
    expect(liveKept.length).toBeGreaterThanOrEqual(1);
    const liveDeleted = liveSameThread.filter((node) => JSON.stringify(node.content ?? {}).includes(input.meta[1].text));
    expect(liveDeleted.length).toBeGreaterThanOrEqual(1);
    const deadQueued = liveSameThread.filter((node) => JSON.stringify(node.content ?? {}).includes(input.meta[0].text));
    expect(deadQueued).toHaveLength(0);
    const stagingAfter = await readFile(join(sc.root, 'staging', 'chunks.jsonl'), 'utf8').catch(() => '');
    expect(stagingAfter).not.toContain(input.meta[0].text);
    const diagText = await findDiagnosticText(sc.diagDir, 'deletion_target_excluded');
    expect(diagText).toContain('rebatched');
    expect(performance.now() - testStarted).toBeLessThan(15000);
  });

  it('P1-A real attested /detail partial rebatch rebuilds provenance/digests and survivor 200', async () => {
    const threadId = `th_detail_${unique('t')}`;
    const sc = await createSidecar('p1a-detail');
    // Create a live parent record for detail recordIds.
    const parent = await capPost('/write', {
      actor: { type: 'agent', agentId: 'opencode' },
      items: [{
        clientItemId: unique('ci_parent'),
        domain: 'agent:opencode',
        kind: 'fact',
        content: { subject: 'user', predicate: 'note', object: unique('parent-record') },
      }],
    }, { key: unique('req_parent'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(parent.status).toBe(200);
    const parentId = parent.body.data.results[0].id;

    const input = makeB1Input(threadId, 'p1adet');
    // Queue B1 detail writes by making the capability detail call offline first.
    // Use B1 gate sidecar ingest: host candidates generate both record + detail;
    // instead force a detail-only outbox by calling detail endpoint via sidecar
    // ingest with candidates and failing client.detailWrite? Simpler: directly
    // exercise prepareOutboxReplayForDeletion with a real B1 detail body produced
    // from sidecar's real attested request builder/finalize.
    const detailItem = (meta, clientItemId) => {
      const span = {
        recordId: parentId,
        sourceChunkId: meta.sourceChunkId,
        messageId: meta.messageId,
        role: 'user',
        spanStart: meta.text.indexOf(meta.quote),
        spanEnd: meta.text.indexOf(meta.quote) + meta.quote.length,
        quoteLength: meta.quote.length,
        quoteHash: sha(meta.quote),
        normalizationVersion: 'nfkc-utf16-v1',
        unicodeVersion: '15.1.0',
      };
      const ref = {
        recordId: parentId,
        sourceChunkId: meta.sourceChunkId,
        messageId: meta.messageId,
        role: 'user',
        quoteHash: sha(meta.quote),
        quoteLength: meta.quote.length,
      };
      return {
        clientItemId,
        domain: 'agent:opencode',
        detailKind: 'raw_chunk',
        threadId,
        recordIds: [parentId],
        role: 'user',
        messageId: meta.messageId,
        chunkIndex: 0,
        text: meta.text,
        contentHash: `sha256:${meta.contentHash}`,
        retentionClass: 'conversation',
        provenance: {
          source: 'host',
          writerType: 'agent',
          writerId: 'opencode',
          extractor: 'host',
          model: 'host-provided',
          version: '0.3.9',
          deviceId: null,
          hostId: 'h_dov',
          threadId,
          agentId: 'opencode',
          agentName: null,
          messageIds: [meta.messageId],
          rawChunkIds: [meta.sourceChunkId],
          confirmation: 'explicit',
          at: 1_700_000_000_000,
          evidenceVersion: 1,
          sourceChunkId: meta.sourceChunkId,
          messageId: meta.messageId,
          role: 'user',
          quoteHash: sha(meta.quote),
          normalizationVersion: 'nfkc-utf16-v1',
          unicodeVersion: '15.1.0',
          spans: [span],
          evidenceRefs: [ref],
        },
      };
    };
    const { buildDetailAttestationBody, computeDetailItemDigests } = await import('../../packages/memory-runtime/src/sidecar/provenance-attestation.js');
    const itemA = detailItem(input.meta[0], unique('ci_det_a'));
    const itemB = detailItem(input.meta[1], unique('ci_det_b'));
    for (const item of [itemA, itemB]) {
      const digests = computeDetailItemDigests(item);
      item.provenanceDigest = digests.provenanceDigest;
      item.evidenceDigest = digests.evidenceDigest;
    }
    const oldRequestId = unique('req_det_outbox');
    const oldDetailBatchId = `b_old_${unique('detail')}`;
    const body = buildDetailAttestationBody({
      requestId: oldRequestId,
      actor: { type: 'agent', agentId: 'opencode' },
      items: [itemA, itemB],
      batchId: oldDetailBatchId,
    });
    expect(body.batchId).toBe(oldDetailBatchId);
    const stagingA = `rc_${sha(`${oldRequestId}:a`).slice(0, 24)}`;
    const stagingB = `rc_${sha(`${oldRequestId}:b`).slice(0, 24)}`;
    const storeStaging = async (id, meta) => {
      await sc.local.putStagingChunk('cl_dov', {
        schema: 1,
        id,
        threadId,
        agentId: 'opencode',
        hostId: 'h_dov',
        role: 'user',
        text: meta.text,
        mime: 'text/plain',
        at: meta.at,
        chunkIndex: 0,
        messageId: meta.messageId,
        sourceChunkId: meta.sourceChunkId,
        contentHash: meta.contentHash,
        redaction: { applied: false, rules: [] },
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      });
    };
    await storeStaging(stagingA, input.meta[0]);
    await storeStaging(stagingB, input.meta[1]);
    const originalDetailExpiresAt = Date.now() + 24 * 60 * 60 * 1000;
    await sc.local.outbox.enqueue({
      id: `ob_${sha(oldRequestId).slice(0, 40)}`,
      requestId: oldRequestId,
      endpoint: '/detail',
      method: 'POST',
      body,
      createdAt: input.meta[0].at,
      expiresAt: originalDetailExpiresAt,
      meta: {
        kind: 'detail',
        domain: 'agent:opencode',
        threadId,
        originCreatedAt: input.meta[0].at,
        originExplicit: false,
        requestId: oldRequestId,
        batchId: oldDetailBatchId,
        b1Extraction: { batchId: oldDetailBatchId },
        clientItemId: itemA.clientItemId,
        clientItemIds: [itemA.clientItemId, itemB.clientItemId],
        stagingChunkIds: [stagingA, stagingB],
        evidence: {
          [itemA.clientItemId]: { stagingChunkIds: [stagingA], messageIds: [input.meta[0].messageId] },
          [itemB.clientItemId]: { stagingChunkIds: [stagingB], messageIds: [input.meta[1].messageId] },
        },
      },
    });
    // Delete an online detail record sharing itemA clientItemId to obtain a real tombstone.
    const onlineDetail = await capPost('/detail', {
      actor: { type: 'user' },
      op: 'write',
      items: [{
        clientItemId: itemA.clientItemId,
        domain: 'agent:opencode',
        detailKind: 'raw_chunk',
        role: 'user',
        text: `online detail placeholder ${unique('d')}`,
        recordIds: [parentId],
        provenance: { source: 'runtime', writerType: 'user', writerId: 'user', at: Date.now() },
      }],
    }, { key: unique('req_online_detail'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(onlineDetail.status).toBe(200);
    const onlineDetailId = onlineDetail.body.data.results[0].id;
    const del = await capPost('/detail', {
      actor: { type: 'user' },
      op: 'delete',
      ids: [onlineDetailId],
    }, { key: unique('req_del_detail'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(del.status).toBe(200);
    await syncDeletionMirror(sc);

    let replacement = null;
    const replayer = new OutboxReplayer({
      outbox: sc.local.outbox,
      client: sc.client,
      onSettled: (item, data) => sc.sidecar.applyReplayedOutbox(item, data),
      onBeforeReplay: async (item) => {
        const decision = await sc.sidecar.prepareOutboxReplayForDeletion(item);
        const active = await sc.local.outbox.list();
        replacement = active.find((entry) => entry.id !== item.id) ?? null;
        return decision;
      },
      onDeletionRace: (item) => sc.sidecar.handleDeletionRaceSkip(item),
      onComplete: (item, outcome) => sc.sidecar.finalizeReplayedOutbox(item, outcome),
    });
    const firstPass = await replayer.replayOnce();
    expect(firstPass).toMatchObject({ dead: 0, retried: 0, remaining: 1 });
    expect(firstPass.errors).toEqual([]);
    expect(replacement).toBeTruthy();
    expect(await sc.local.outbox.list()).toHaveLength(1);
    expect(replacement.requestId).not.toBe(oldRequestId);
    expect(replacement.body.op).toBe('write');
    const newDetailBatchId = replacement.body.batchId;
    expect(newDetailBatchId).toMatch(/^b_rb_[0-9a-f]{32}$/);
    expect(newDetailBatchId).not.toBe(oldDetailBatchId);
    expect(replacement.meta.batchId).toBe(newDetailBatchId);
    expect(replacement.meta.b1Extraction.batchId).toBe(newDetailBatchId);
    expect(replacement.createdAt).toBe(input.meta[0].at);
    expect(replacement.expiresAt).toBe(originalDetailExpiresAt);
    expect(replacement.meta.originCreatedAt).toBe(input.meta[0].at);
    expect(replacement.meta.originExplicit).toBe(false);
    expect(replacement.body.items).toHaveLength(1);
    const keptDetail = replacement.body.items[0];
    expect(keptDetail.clientItemId).not.toBe(itemB.clientItemId);
    expect(keptDetail.provenance.evidenceVersion).toBe(1);
    expect(keptDetail.provenanceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(replacement.body.items[0].evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(typeof replacement.body.provenanceDigest).toBe('string');
    expect(typeof replacement.body.evidenceDigest).toBe('string');
    expect(JSON.stringify(replacement)).not.toContain(itemA.clientItemId);
    expect(JSON.stringify(replacement)).not.toContain(oldRequestId);
    expect(JSON.stringify(replacement)).not.toContain(oldDetailBatchId);
    expect(JSON.stringify(replacement)).not.toContain(input.meta[0].text);
    expect(JSON.stringify(replacement)).toContain(input.meta[1].text);
    const keptEvidence = replacement.meta.evidence[keptDetail.clientItemId];
    expect(keptEvidence.messageIds).not.toContain(input.meta[0].messageId);
    expect(keptEvidence.messageIds).toContain(input.meta[1].messageId);
    const stagingFile = await readFile(join(sc.root, 'staging', 'chunks.jsonl'), 'utf8').catch(() => '');
    expect(stagingFile).not.toContain(input.meta[0].text);

    const summary = await replayer.replayOnce();
    expect(summary).toMatchObject({ dead: 0, retried: 0, remaining: 0 });
    expect(summary.errors).toEqual([]);
    expect(await sc.local.outbox.list()).toHaveLength(0);
    const nodes = await app.storage.listNodes();
    const sameThread = nodes.filter((node) => node && node.metadata?.provenance?.threadId === threadId);
    const liveDetail = sameThread.find((node) => typeof node.deletedAt !== 'number'
      && node.type === 'detail_record' && node.content?.text === input.meta[1].text);
    expect(liveDetail).toBeTruthy();
    const deadDetail = sameThread.find((node) => typeof node.deletedAt !== 'number'
      && node.type === 'detail_record' && node.content?.text === input.meta[0].text);
    expect(deadDetail).toBeFalsy();
  });

  it('P1-A invalid B1 provenance after partial rebatch becomes explicit dead + audit, no digest forgery/write', async () => {
    const threadId = `th_invalid_${unique('t')}`;
    const sc = await createSidecar('p1a-invalid');
    const input = makeB1Input(threadId, 'inv');
    const spy = jest.spyOn(sc.client, 'write').mockRejectedValueOnce(new CapabilityClientError(
      'capability_unavailable', 'injected offline', { status: 503, retryable: true },
    ));
    const queued = await sc.sidecar.ingest({
      requestId: unique('req_inv'),
      agentId: 'opencode',
      threadId,
      extractor: 'host',
      domain: 'agent:opencode',
      chunks: input.chunks,
      candidates: input.candidates,
    });
    spy.mockRestore();
    expect(queued.status).toBe(202);
    const original = (await sc.local.outbox.list())[0];
    const deletedClientId = original.body.items[0].clientItemId;
    // Tamper kept item provenance so B1 finalize/validation must fail locally.
    const tamperedBody = JSON.parse(JSON.stringify(original.body));
    tamperedBody.items[1].provenance.evidence[0] = null;
    await sc.local.outbox.remove(original.id).catch(() => undefined);
    // recreate with tampered body
    await sc.local.outbox.enqueue({ ...original, body: tamperedBody });
    // Online placeholder + delete matching item0 clientItemId.
    const online = await capPost('/write', {
      actor: { type: 'user' },
      items: [{
        clientItemId: deletedClientId,
        domain: original.body.items[0].domain,
        kind: 'fact',
        content: { subject: 'user', predicate: 'note', object: unique('invalid-placeholder') },
      }],
    }, { key: unique('req_online'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(online.status).toBe(200);
    const del = await capPost('/delete', { actor: { type: 'user' }, ids: [online.body.data.results[0].id] }, { key: unique('req_del'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(del.status).toBe(200);
    await syncDeletionMirror(sc);
    const writeCalls = jest.spyOn(sc.client, 'write');
    const replayer = new OutboxReplayer({
      outbox: sc.local.outbox,
      client: sc.client,
      onSettled: (item, data) => sc.sidecar.applyReplayedOutbox(item, data),
      onBeforeReplay: (item) => sc.sidecar.prepareOutboxReplayForDeletion(item),
      onDeletionRace: (item) => sc.sidecar.handleDeletionRaceSkip(item),
      onComplete: (item, outcome) => sc.sidecar.finalizeReplayedOutbox(item, outcome),
    });
    const summary = await replayer.replayOnce();
    expect(writeCalls).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ settled: 0, dead: 1, retried: 0, remaining: 0 });
    const deadStats = await sc.local.outbox.deadStats();
    expect(deadStats.items).toBeGreaterThanOrEqual(1);
    const deadItems = await sc.local.outbox.listDead?.() ?? [];
    if (deadItems.length > 0) {
      expect(deadItems[0].lastFailure?.code).toBe('partial_rebatch_provenance_invalid');
      expect(JSON.stringify(deadItems[0])).not.toContain(input.meta[1].text);
    }
    const diagText = await findDiagnosticText(sc.diagDir, 'deletion_target_excluded');
    expect(diagText).toContain('deletion_target_excluded');
    expect(diagText).toContain('dead:partial_rebatch_provenance_invalid');
    const stagingFile = await readFile(join(sc.root, 'staging', 'chunks.jsonl'), 'utf8').catch(() => '');
    expect(stagingFile).not.toContain(input.meta[0].text);
    expect(stagingFile).not.toContain(input.meta[1].text);
    const nodes = await app.storage.listNodes();
    const sameThread = nodes.filter((node) => node && node.metadata?.provenance?.threadId === threadId);
    expect(sameThread.some((node) => typeof node.deletedAt !== 'number'
      && JSON.stringify(node.content ?? {}).includes(input.meta[1].text))).toBe(false);
  });

  it('P1-B offline queued outbox + staging + capability delete + restart never resurrects or leaks body', async () => {
    const threadId = `th_restart_${unique('t')}`;
    const sc = await createSidecar('p1b-restart');
    const input = makeB1Input(threadId, 'p1b');
    const spy = jest.spyOn(sc.client, 'write').mockRejectedValueOnce(new CapabilityClientError(
      'capability_unavailable', 'injected offline', { status: 503, retryable: true },
    ));
    const queued = await sc.sidecar.ingest({
      requestId: unique('req_p1b'),
      agentId: 'opencode',
      threadId,
      extractor: 'host',
      domain: 'agent:opencode',
      chunks: input.chunks,
      candidates: input.candidates,
    });
    spy.mockRestore();
    expect(queued.status).toBe(202);
    const original = (await sc.local.outbox.list())[0];
    const itemA = original.body.items[0];
    const itemB = original.body.items[1];
    // Scope tombstone deletes the thread at a later timestamp than queued origins.
    const ledgerRecord = await capPost('/delete', {
      actor: { type: 'user' },
      ids: [],
    }, { key: unique('req_noop') });
    expect([200, 400, 404]).toContain(ledgerRecord.status);
    // Create a thread tombstone via the capability handler's real ledger path:
    // write a record with same thread, delete it (record scope primary would only
    // match ids); to get a scope=thread tombstone, use direct ledger record with
    // identical shape and canonical chain by writing through a scope payload.
    // Capability request payload supports scope on /delete per contract.
    const recordForThread = await capPost('/write', {
      actor: { type: 'user' },
      threadId,
      items: [{
        clientItemId: unique('ci_thread_tomb'),
        domain: 'user',
        kind: 'fact',
        content: { subject: 'user', predicate: 'note', object: unique('thread-tomb') },
      }],
    }, { key: unique('req_thread_rec'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(recordForThread.status).toBe(200);
    const threadDelete = await capPost('/delete', {
      actor: { type: 'user' },
      ids: [recordForThread.body.data.results[0].id],
      scope: 'thread',
      threadId,
    }, { key: unique('req_thread_del'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(threadDelete.status).toBe(200);
    await syncDeletionMirror(sc);
    const query = await capPost('/deletions/query', { threadId, domain: 'user' }, { key: unique('req_q') });
    expect(query.status).toBe(200);
    expect(query.body.data.committed.some((entry) => entry.scope === 'thread' && entry.threadId === threadId)).toBe(true);

    // "Restart": drop in-memory sidecar and construct a fresh one on the same root.
    sc.sidecar.stop?.();
    const local2 = new SidecarLocalLayer({ root: sc.root });
    await local2.init();
    const diag2 = new DiagnosticLog({ dir: join(sc.root, 'diagnostic-logs-restart') });
    const client2 = new CapabilityClient({
      baseUrl: `${base}/internal/memory/v1`,
      token,
      dataDir: join(home, 'memory-runtime'),
      provenanceAttestationSecretPath: join(home, 'memory-runtime', 'provenance-attestation-secret'),
      retries: 0,
      retryDelayMs: 0,
    });
    const sidecar2 = new IngestService({
      config: defaultSidecarConfig(),
      local: local2,
      client: client2,
      identity: { cloudId: 'cl_dov', profileId: 'default', hostId: 'h_dov' },
      policy: defaultSidecarPolicy(),
      dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: true, runtimeUnicodeVersion: '15.1.0' },
      diagnostics: diag2,
    });
    await sidecar2.init();
    cleanups.push(async () => sidecar2.stop());
    const writeSpy = jest.spyOn(client2, 'write');
    const detailSpy = jest.spyOn(client2, 'detailWrite');
    const replayer = new OutboxReplayer({
      outbox: local2.outbox,
      client: client2,
      onSettled: (item, data) => sidecar2.applyReplayedOutbox(item, data),
      onBeforeReplay: (item) => sidecar2.prepareOutboxReplayForDeletion(item),
      onDeletionRace: (item) => sidecar2.handleDeletionRaceSkip(item),
      onComplete: (item, outcome) => sidecar2.finalizeReplayedOutbox(item, outcome),
    });
    const summary = await replayer.replayOnce();
    expect(writeSpy).not.toHaveBeenCalled();
    expect(detailSpy).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ dead: 0, retried: 0, remaining: 0 });
    expect(await local2.outbox.list()).toHaveLength(0);
    const staging = await local2.store.listStagingChunks({ includeExpired: true });
    expect(staging).toHaveLength(0);
    const stagingFile = await readFile(join(sc.root, 'staging', 'chunks.jsonl'), 'utf8').catch(() => '');
    expect(stagingFile).not.toContain(input.meta[0].text);
    expect(stagingFile).not.toContain(input.meta[1].text);
    const nodes = await app.storage.listNodes();
    const sameThread = nodes.filter((node) => node && node.metadata?.provenance?.threadId === threadId);
    for (const meta of input.meta) {
      expect(sameThread.some((node) => typeof node.deletedAt !== 'number'
        && JSON.stringify(node.content ?? {}).includes(meta.text))).toBe(false);
    }
    const diagText = await findDiagnosticText(join(sc.root, 'diagnostic-logs-restart'), 'deletion_target_excluded');
    expect(diagText).toContain('deletion_target_excluded');
    expect(itemA.clientItemId || itemB.clientItemId).toBeTruthy();
  });


  it('P1-D capability 409 race in ingest write/detail skips with staging cleanup and deleted_target_skipped audit', async () => {
    // In-flight /write 409 race
    const writeThread = `th_race_write_${unique('t')}`;
    const scWrite = await createSidecar('race-write');
    const inputWrite = makeB1Input(writeThread, 'rw');
    const writeSpy = jest.spyOn(scWrite.client, 'write').mockRejectedValueOnce(new CapabilityClientError(
      'deleted_tombstone_prevents_resurrection', 'deleted before write', { status: 409, retryable: false },
    ));
    const resultWrite = await scWrite.sidecar.ingest({
      requestId: unique('req_rw'), agentId: 'opencode', threadId: writeThread,
      extractor: 'host', domain: 'agent:opencode',
      chunks: inputWrite.chunks, candidates: inputWrite.candidates,
    });
    writeSpy.mockRestore();
    expect(resultWrite.warnings).toContain('deleted_target_skipped');
    expect(resultWrite.data?.extraction?.status ?? 'completed').toBe('completed');
    expect(await scWrite.local.outbox.list()).toHaveLength(0);
    expect(await scWrite.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(0);
    const stagingWrite = await readFile(join(scWrite.root, 'staging', 'chunks.jsonl'), 'utf8').catch(() => '');
    expect(stagingWrite).not.toContain(inputWrite.meta[0].text);
    const diagWrite = await findDiagnosticText(scWrite.diagDir, 'deletion_target_excluded');
    expect(diagWrite).toContain('write-race');
    expect(scWrite.sidecar.stats().deletedTargetSkipped).toBeGreaterThanOrEqual(1);

    // In-flight /detail 409 race after record committed
    const detailThread = `th_race_detail_${unique('t')}`;
    const scDetail = await createSidecar('race-detail');
    const inputDetail = makeB1Input(detailThread, 'rd');
    const detailSpy = jest.spyOn(scDetail.client, 'detailWrite').mockRejectedValueOnce(new CapabilityClientError(
      'deleted_tombstone_prevents_resurrection', 'detail deleted concurrently', { status: 409, retryable: false },
    ));
    const resultDetail = await scDetail.sidecar.ingest({
      requestId: unique('req_rd'), agentId: 'opencode', threadId: detailThread,
      extractor: 'host', domain: 'agent:opencode',
      chunks: [inputDetail.chunks[0]], candidates: [inputDetail.candidates[0]],
    });
    detailSpy.mockRestore();
    expect(resultDetail.warnings).toContain('deleted_target_skipped');
    expect(await scDetail.local.outbox.list()).toHaveLength(0);
    const stagingDetail = await scDetail.local.store.listStagingChunks({ includeExpired: true });
    expect(stagingDetail.some((chunk) => chunk.text === inputDetail.meta[0].text)).toBe(false);
    const diagDetail = await findDiagnosticText(scDetail.diagDir, 'deletion_target_excluded');
    expect(diagDetail).toContain('detail-race');
    expect(scDetail.sidecar.stats().deletedTargetSkipped).toBeGreaterThanOrEqual(1);
  });

  it('P1-D outbox 409 deletion race and /internal-object preflight skip without write or body residue', async () => {
    const raceThread = `th_race_outbox_${unique('t')}`;
    const sc = await createSidecar('race-outbox');
    const input = makeB1Input(raceThread, 'ro');
    const offlineSpy = jest.spyOn(sc.client, 'write').mockRejectedValueOnce(new CapabilityClientError(
      'capability_unavailable', 'injected offline', { status: 503, retryable: true },
    ));
    const queued = await sc.sidecar.ingest({
      requestId: unique('req_ro'), agentId: 'opencode', threadId: raceThread,
      extractor: 'host', domain: 'agent:opencode',
      chunks: input.chunks, candidates: input.candidates,
    });
    offlineSpy.mockRestore();
    expect(queued.status).toBe(202);
    const original = (await sc.local.outbox.list())[0];
    const clientIds = original.body.items.map((item) => item.clientItemId);
    let raced = false;
    const postSpy = jest.spyOn(sc.client, 'post');
    const replayer = new OutboxReplayer({
      outbox: sc.local.outbox,
      client: sc.client,
      onSettled: (item, data) => sc.sidecar.applyReplayedOutbox(item, data),
      onBeforeReplay: async (item) => {
        const decision = await sc.sidecar.prepareOutboxReplayForDeletion(item);
        if (!raced && decision.action === 'allow') {
          // Simulate a concurrent delete after sidecar preflight but before capability POST.
          raced = true;
          for (const clientItemId of clientIds) {
            const online = await capPost('/write', {
              actor: { type: 'user' },
              threadId: raceThread,
              items: [{
                clientItemId,
                domain: 'user',
                kind: 'fact',
                content: { subject: 'user', predicate: 'note', object: unique('race-placeholder') },
              }],
            }, { key: unique('req_race_online'), headers: { 'x-mebular-idempotency-scope': '2' } });
            expect(online.status).toBe(200);
            const del = await capPost('/delete', { actor: { type: 'user' }, ids: [online.body.data.results[0].id] }, { key: unique('req_race_del'), headers: { 'x-mebular-idempotency-scope': '2' } });
            expect(del.status).toBe(200);
          }
        }
        return decision;
      },
      onDeletionRace: (item) => sc.sidecar.handleDeletionRaceSkip(item),
      onComplete: (item, outcome) => sc.sidecar.finalizeReplayedOutbox(item, outcome),
    });
    const summary = await replayer.replayOnce();
    expect(raced).toBe(true);
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ dead: 0, retried: 0, remaining: 0 });
    expect(summary.errors).toEqual([]);
    expect(await sc.local.outbox.list()).toHaveLength(0);
    expect(await sc.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(0);
    const stagingFile = await readFile(join(sc.root, 'staging', 'chunks.jsonl'), 'utf8').catch(() => '');
    expect(stagingFile).not.toContain(input.meta[0].text);
    expect(stagingFile).not.toContain(input.meta[1].text);
    const diagText = await findDiagnosticText(sc.diagDir, 'deletion_target_excluded');
    expect(diagText).toContain('outbox-race');
    expect(sc.sidecar.stats().deletedTargetSkipped).toBeGreaterThanOrEqual(1);

    // Outbox /internal-object compact referencing a deleted source record is skipped preflight.
    const scObj = await createSidecar('internal-object-skip');
    const record = await capPost('/write', {
      actor: { type: 'user' },
      items: [{
        clientItemId: unique('ci_obj_src'),
        domain: 'user',
        kind: 'fact',
        content: { subject: 'user', predicate: 'note', object: unique('obj-source') },
      }],
    }, { key: unique('req_obj_src'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(record.status).toBe(200);
    const recordId = record.body.data.results[0].id;
    const del = await capPost('/delete', { actor: { type: 'user' }, ids: [recordId] }, { key: unique('req_obj_del'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(del.status).toBe(200);
    await syncDeletionMirror(scObj);
    const stagingId = `rc_${sha('obj-stage').slice(0, 24)}`;
    await scObj.local.putStagingChunk('cl_dov', {
      schema: 1, id: stagingId, threadId: 'th_obj', agentId: 'opencode', hostId: 'h_dov',
      role: 'user', text: 'secret compact staging body', mime: 'text/plain', at: Date.now() - 10,
      chunkIndex: 0, messageId: 'm_obj', contentHash: sha('secret compact staging body'),
      redaction: { applied: false, rules: [] }, expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    });
    await scObj.local.outbox.enqueue({
      id: `ob_${sha('obj-outbox').slice(0, 40)}`,
      requestId: unique('req_obj_outbox'),
      endpoint: '/internal-object',
      method: 'POST',
      body: {
        actor: { type: 'user' }, op: 'upsert', kind: 'compact', domain: 'user',
        sourceIds: [recordId], summary: 'should be skipped',
      },
      createdAt: Date.now(),
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      meta: {
        kind: 'internal-object', domain: 'user', originCreatedAt: Date.now() - 10,
        originExplicit: true, stagingChunkIds: [stagingId],
      },
    });
    const objPost = jest.spyOn(scObj.client, 'post');
    const objReplayer = new OutboxReplayer({
      outbox: scObj.local.outbox,
      client: scObj.client,
      onSettled: (item, data) => scObj.sidecar.applyReplayedOutbox(item, data),
      onBeforeReplay: (item) => scObj.sidecar.prepareOutboxReplayForDeletion(item),
      onDeletionRace: (item) => scObj.sidecar.handleDeletionRaceSkip(item),
      onComplete: (item, outcome) => scObj.sidecar.finalizeReplayedOutbox(item, outcome),
    });
    const objSummary = await objReplayer.replayOnce();
    expect(objPost).not.toHaveBeenCalled();
    expect(objSummary).toMatchObject({ dead: 0, retried: 0, remaining: 0 });
    expect(await scObj.local.outbox.list()).toHaveLength(0);
    expect(await scObj.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(0);
    const objStagingFile = await readFile(join(scObj.root, 'staging', 'chunks.jsonl'), 'utf8').catch(() => '');
    expect(objStagingFile).not.toContain('secret compact staging body');
    const objDiag = await findDiagnosticText(scObj.diagDir, 'deletion_target_excluded');
    expect(objDiag).toContain('outbox-internal-object');
  });


  it('P2-B staging cleanup faults fail closed with retry/503, rollback local staging, and preserve active outbox until cleanup succeeds', async () => {
    const threadId = `th_fault_${unique('t')}`;
    const sc = await createSidecar('fault');
    const input = makeB1Input(threadId, 'fault');

    // local-store rollback on writeStagingAtomic failure
    const rollbackId = `rc_${sha('rollback-body').slice(0, 24)}`;
    await sc.local.putStagingChunk('cl_dov', {
      schema: 1, id: rollbackId, threadId, agentId: 'opencode', hostId: 'h_dov', role: 'user',
      text: 'rollback-body', mime: 'text/plain', at: Date.now(), chunkIndex: 0, messageId: 'm_rollback',
      contentHash: sha('rollback-body'), redaction: { applied: false, rules: [] },
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    });
    const originalWriteAtomic = sc.local.store.writeStagingAtomic.bind(sc.local.store);
    let failAtomic = true;
    sc.local.store.writeStagingAtomic = async () => {
      if (failAtomic) {
        failAtomic = false;
        throw new Error('injected_write_staging_io');
      }
      return originalWriteAtomic();
    };
    await expect(sc.local.store.deleteStagingChunks([rollbackId])).rejects.toThrow('injected_write_staging_io');
    expect(await sc.local.store.getStagingChunk(rollbackId)).toBeTruthy();
    await sc.local.store.deleteStagingChunks([rollbackId]);
    expect(await sc.local.store.getStagingChunk(rollbackId)).toBeNull();
    sc.local.store.writeStagingAtomic = originalWriteAtomic;

    // write 409 race: cleanup failure must throw 503 retryable, keep staging, not complete extraction.
    const writeRaceSpy = jest.spyOn(sc.client, 'write').mockRejectedValueOnce(new CapabilityClientError(
      'deleted_tombstone_prevents_resurrection', 'injected write race', { status: 409, retryable: false },
    ));
    const originalClear = sc.local.clearStaging.bind(sc.local);
    let failClearOnce = true;
    sc.local.clearStaging = async (ids) => {
      if (failClearOnce) {
        failClearOnce = false;
        throw new Error('injected_clear_staging');
      }
      return originalClear(ids);
    };
    const writeReqId = unique('req_fault_write');
    await expect(sc.sidecar.ingest({
      requestId: writeReqId, agentId: 'opencode', threadId, extractor: 'host', domain: 'agent:opencode',
      chunks: input.chunks, candidates: input.candidates,
    })).rejects.toMatchObject({ code: 'staging_cleanup_failed', status: 503, retryable: true });
    writeRaceSpy.mockRestore();
    expect((await sc.local.store.listStagingChunks({ includeExpired: true })).length).toBeGreaterThan(0);
    expect(await sc.sidecar.getExtraction(`batch_${writeReqId}`)).toBeNull();
    const retryWriteSpy = jest.spyOn(sc.client, 'write').mockRejectedValueOnce(new CapabilityClientError(
      'deleted_tombstone_prevents_resurrection', 'injected write race retry', { status: 409, retryable: false },
    ));
    const retried = await sc.sidecar.ingest({
      requestId: unique('req_fault_write_retry'), agentId: 'opencode', threadId, extractor: 'host',
      domain: 'agent:opencode', chunks: input.chunks, candidates: input.candidates,
    });
    retryWriteSpy.mockRestore();
    expect(retried.warnings).toContain('deleted_target_skipped');
    expect(await sc.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(0);

    // internal-object preflight skip cleanup failure must reject and keep outbox/staging.
    const rec = await capPost('/write', {
      actor: { type: 'user' },
      items: [{
        clientItemId: unique('ci_fault_obj'), domain: 'user', kind: 'fact',
        content: { subject: 'user', predicate: 'note', object: unique('fault-obj') },
      }],
    }, { key: unique('req_fault_obj'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(rec.status).toBe(200);
    const recId = rec.body.data.results[0].id;
    const del = await capPost('/delete', { actor: { type: 'user' }, ids: [recId] }, { key: unique('req_fault_obj_del'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(del.status).toBe(200);
    await syncDeletionMirror(sc);
    const objStagingId = `rc_${sha('fault-obj-stage').slice(0, 24)}`;
    await sc.local.putStagingChunk('cl_dov', {
      schema: 1, id: objStagingId, threadId: 'th_obj_fault', agentId: 'opencode', hostId: 'h_dov',
      role: 'user', text: 'fault compact staging body', mime: 'text/plain', at: Date.now() - 5,
      chunkIndex: 0, messageId: 'm_fault_obj', contentHash: sha('fault compact staging body'),
      redaction: { applied: false, rules: [] }, expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    });
    const objReqId = unique('req_fault_obj_outbox');
    const objOutboxId = `ob_${sha(objReqId).slice(0, 40)}`;
    await sc.local.outbox.enqueue({
      id: objOutboxId, requestId: objReqId, endpoint: '/internal-object', method: 'POST',
      body: { actor: { type: 'user' }, op: 'upsert', kind: 'compact', domain: 'user', sourceIds: [recId], summary: 'x' },
      createdAt: Date.now(), expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      meta: {
        kind: 'internal-object', domain: 'user', originCreatedAt: Date.now() - 10,
        originExplicit: true, stagingChunkIds: [objStagingId],
      },
    });
    failClearOnce = true;
    const objItem = (await sc.local.outbox.list()).find((entry) => entry.id === objOutboxId);
    await expect(sc.sidecar.prepareOutboxReplayForDeletion(objItem))
      .rejects.toMatchObject({ code: 'staging_cleanup_failed', status: 503, retryable: true });
    expect(await sc.local.outbox.get(objOutboxId)).toBeTruthy();
    expect(await sc.local.store.getStagingChunk(objStagingId)).toBeTruthy();
    expect(await sc.sidecar.prepareOutboxReplayForDeletion(objItem)).toMatchObject({ action: 'settled' });
    expect(await sc.local.store.getStagingChunk(objStagingId)).toBeNull();
    await sc.local.outbox.remove(objOutboxId).catch(() => undefined);

    // detail 409 race: cleanup failure must throw 503 and keep staging body.
    const detailThread = `th_fault_detail_${unique('t')}`;
    const scD = await createSidecar('fault-detail');
    const inputD = makeB1Input(detailThread, 'faultdet');
    const detailSpy = jest.spyOn(scD.client, 'detailWrite').mockRejectedValueOnce(new CapabilityClientError(
      'deleted_tombstone_prevents_resurrection', 'injected detail race', { status: 409, retryable: false },
    ));
    const origClearD = scD.local.clearStaging.bind(scD.local);
    let failClearD = true;
    scD.local.clearStaging = async (ids) => {
      if (failClearD) {
        failClearD = false;
        throw new Error('injected_detail_clear');
      }
      return origClearD(ids);
    };
    await expect(scD.sidecar.ingest({
      requestId: unique('req_fault_detail'), agentId: 'opencode', threadId: detailThread,
      extractor: 'host', domain: 'agent:opencode',
      chunks: [inputD.chunks[0]], candidates: [inputD.candidates[0]],
    })).rejects.toMatchObject({ code: 'staging_cleanup_failed', status: 503, retryable: true });
    detailSpy.mockRestore();
    expect(await scD.local.store.getStagingChunk((await scD.local.store.listStagingChunks({ includeExpired: true }))[0]?.id ?? '')).toBeTruthy();
    const detailRetrySpy = jest.spyOn(scD.client, 'detailWrite').mockRejectedValueOnce(new CapabilityClientError(
      'deleted_tombstone_prevents_resurrection', 'injected detail race retry', { status: 409, retryable: false },
    ));
    const detailRetry = await scD.sidecar.ingest({
      requestId: unique('req_fault_detail_retry'), agentId: 'opencode', threadId: detailThread,
      extractor: 'host', domain: 'agent:opencode',
      chunks: [inputD.chunks[0]], candidates: [inputD.candidates[0]],
    });
    detailRetrySpy.mockRestore();
    expect(detailRetry.warnings).toContain('deleted_target_skipped');
    expect(await scD.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(0);

    // outbox 409 race: onDeletionRace failure retries and retains active outbox; missing callback same.
    const raceThread = `th_fault_outbox_${unique('t')}`;
    const scRace = await createSidecar('fault-outbox-race');
    const inputRace = makeB1Input(raceThread, 'faultrace');
    const offSpy = jest.spyOn(scRace.client, 'write').mockRejectedValueOnce(new CapabilityClientError(
      'capability_unavailable', 'offline', { status: 503, retryable: true },
    ));
    const q = await scRace.sidecar.ingest({
      requestId: unique('req_fault_outbox'), agentId: 'opencode', threadId: raceThread,
      extractor: 'host', domain: 'agent:opencode', chunks: inputRace.chunks, candidates: inputRace.candidates,
    });
    offSpy.mockRestore();
    expect(q.status).toBe(202);
    const queued = (await scRace.local.outbox.list())[0];
    const raceClientIds = queued.body.items.map((item) => item.clientItemId);
    let clockNow = Date.now();
    let raced = false;
    const origClearRace = scRace.local.clearStaging.bind(scRace.local);
    let failClearRace = true;
    scRace.local.clearStaging = async (ids) => {
      if (failClearRace) {
        failClearRace = false;
        throw new Error('injected_race_clear');
      }
      return origClearRace(ids);
    };
    const makeRaceReplayer = ({ withCallback = true, includeBefore = true } = {}) => new OutboxReplayer({
      outbox: scRace.local.outbox,
      client: scRace.client,
      now: () => clockNow,
      onSettled: (item, data) => scRace.sidecar.applyReplayedOutbox(item, data),
      onBeforeReplay: async (item) => {
        const decision = await scRace.sidecar.prepareOutboxReplayForDeletion(item);
        if (includeBefore && !raced && decision.action === 'allow') {
          raced = true;
          for (const clientItemId of raceClientIds) {
            const online = await capPost('/write', {
              actor: { type: 'user' }, threadId: raceThread,
              items: [{
                clientItemId, domain: 'user', kind: 'fact',
                content: { subject: 'user', predicate: 'note', object: unique('race-fault-placeholder') },
              }],
            }, { key: unique('req_race_fault_online'), headers: { 'x-mebular-idempotency-scope': '2' } });
            expect(online.status).toBe(200);
            const del = await capPost('/delete', {
              actor: { type: 'user' }, ids: [online.body.data.results[0].id],
            }, { key: unique('req_race_fault_del'), headers: { 'x-mebular-idempotency-scope': '2' } });
            expect(del.status).toBe(200);
          }
        }
        return decision;
      },
      ...(withCallback ? { onDeletionRace: (item) => scRace.sidecar.handleDeletionRaceSkip(item) } : {}),
      onComplete: (item, outcome) => scRace.sidecar.finalizeReplayedOutbox(item, outcome),
    });
    // First attempt (callback present but clearStaging fails) -> retry, outbox retained.
    const faultReplayer = makeRaceReplayer({ withCallback: true, includeBefore: true });
    const first = await faultReplayer.replayOnce();
    expect(first).toMatchObject({ settled: 0, dead: 0, retried: 1, remaining: 1 });
    expect(first.errors[0].code).toBe('staging_cleanup_failed');
    expect(first.errors[0].status).toBe(503);
    expect(await scRace.local.outbox.get(queued.id)).toBeTruthy();
    expect((await scRace.local.store.listStagingChunks({ includeExpired: true })).length).toBeGreaterThan(0);
    // Missing callback also retries and retains active outbox (no cleanup side effect).
    clockNow += 120_000;
    const missingReplayer = makeRaceReplayer({ withCallback: false, includeBefore: false });
    const second = await missingReplayer.replayOnce();
    expect(second).toMatchObject({ settled: 0, dead: 0, retried: 1, remaining: 1 });
    expect(second.errors[0].code).toBe('staging_cleanup_failed');
    expect(await scRace.local.outbox.get(queued.id)).toBeTruthy();
    // Restored cleanup callback settles and removes staging body residue.
    clockNow += 120_000;
    const recoveredReplayer = makeRaceReplayer({ withCallback: true, includeBefore: false });
    const third = await recoveredReplayer.replayOnce();
    // Preflight may settle directly (count=0) or replay 409-settled (count=0): either way active item removed.
    expect(third).toMatchObject({ dead: 0, retried: 0, remaining: 0 });
    expect(await scRace.local.outbox.list()).toHaveLength(0);
    expect(await scRace.local.store.listStagingChunks({ includeExpired: true })).toHaveLength(0);
  });



  it('r4 fresh proof: post-delete new-source B1 ingest yields record+detail; fresh legacy ingest and offline outbox replay succeed; old source stays blocked', async () => {
    const { copyFile } = await import('node:fs/promises');
    const scB1 = await createSidecar('fresh-b1');
    const b1Thread = `th_fresh_b1_${unique('t')}`;
    const oldInput = makeB1Input(b1Thread, 'oldfresh');
    const oldIngest = await scB1.sidecar.ingest({
      requestId: unique('req_oldfresh'), agentId: 'opencode', threadId: b1Thread,
      extractor: 'host',
      extraction: { batchId: `b_old_fresh_${unique('x')}` },
      chunks: oldInput.chunks, candidates: oldInput.candidates,
    });
    expect(oldIngest.status).toBe(200);
    expect(oldIngest.data.records.length).toBeGreaterThan(0);
    const oldRecordId = oldIngest.data.records[0].id;
    const threadDel = await capPost('/delete', {
      actor: { type: 'user' }, ids: [oldRecordId], scope: 'thread', threadId: b1Thread,
    }, { key: unique('req_thread_del_fresh'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(threadDel.status).toBe(200);
    await syncDeletionMirror(scB1);
    const recordDomain = oldIngest.data.records[0].domain;
    const q = await capPost('/deletions/query', { threadId: b1Thread, domain: recordDomain }, { key: unique('req_q_fresh') });
    expect(q.status).toBe(200);
    expect(q.body.data.committed.some((entry) => entry.scope === 'thread' && entry.threadId === b1Thread)).toBe(true);

    // Reusing the deleted old sourceChunkId under old timestamp is blocked (primary/scope).
    const oldReplay = await scB1.sidecar.ingest({
      requestId: unique('req_old_replay'), agentId: 'opencode', threadId: b1Thread,
      extractor: 'host',
      chunks: oldInput.chunks, candidates: oldInput.candidates,
    });
    expect(oldReplay.status).toBe(200);
    expect(oldReplay.data.records).toHaveLength(0);
    expect(oldReplay.data.warnings).toContain('deleted_target_skipped');

    await new Promise((resolve) => setTimeout(resolve, 8));
    // New source IDs but stale trusted chunk time (< deletedAt) must stay blocked even under a newer receivedAt.
    const staleNewInput = makeB1Input(b1Thread, `stalenew_${unique('sn')}`);
    for (const chunk of staleNewInput.chunks) chunk.at = Date.now() - 10_000;
    const staleNew = await scB1.sidecar.ingest({
      requestId: unique('req_stale_new'), agentId: 'opencode', threadId: b1Thread,
      extractor: 'host',
      extraction: { batchId: `b_stale_${unique('bs')}` },
      chunks: staleNewInput.chunks, candidates: staleNewInput.candidates,
    });
    expect(staleNew.status).toBe(200);
    expect(staleNew.data.records).toHaveLength(0);
    expect(staleNew.data.warnings).toContain('deleted_target_skipped');
    for (const staleChunk of oldInput.chunks) staleChunk.at = Date.now() - 500;
    const freshInput = makeB1Input(b1Thread, `fresh_${unique('f')}`);
    for (const chunk of freshInput.chunks) chunk.at = Date.now() + 1_000;
    const freshIngest = await scB1.sidecar.ingest({
      requestId: unique('req_fresh_b1'), agentId: 'opencode', threadId: b1Thread,
      extractor: 'host',
      extraction: { batchId: `b_fresh_${unique('b')}` },
      chunks: freshInput.chunks, candidates: freshInput.candidates,
    });
    expect(freshIngest.status).toBe(200);
    expect(freshIngest.data.warnings).not.toContain('deleted_target_skipped');
    expect(freshIngest.data.records.length).toBeGreaterThan(0);
    expect(freshIngest.data.detailIds.length).toBeGreaterThan(0);

    // Fresh legacy sidecar ingest under the same thread tombstone (no B1 gate).
    const scLegacy = await createSidecar('fresh-legacy', { b1: false });
    await copyFile(join(home, 'memory-runtime', 'deletion-ledger.jsonl'), join(scLegacy.root, 'deletion-ledger.jsonl'));
    const legacyThread = `th_fresh_legacy_${unique('t')}`;
    const legacySeedInput = makeB1Input(legacyThread, 'legacyseed');
    const seed2 = await scB1.sidecar.ingest({
      requestId: unique('req_seed_legacy2'), agentId: 'opencode', threadId: legacyThread,
      extractor: 'host',
      extraction: { batchId: `b_seed2_${unique('b')}` },
      chunks: legacySeedInput.chunks, candidates: legacySeedInput.candidates,
    });
    expect(seed2.status).toBe(200);
    const delLegacy = await capPost('/delete', {
      actor: { type: 'user' }, ids: [seed2.data.records[0].id], scope: 'thread', threadId: legacyThread,
    }, { key: unique('req_del_legacy'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(delLegacy.status).toBe(200);
    await copyFile(join(home, 'memory-runtime', 'deletion-ledger.jsonl'), join(scLegacy.root, 'deletion-ledger.jsonl'));
    await new Promise((resolve) => setTimeout(resolve, 8));
    const legacyChunkText = `Legacy fresh fact ${unique('lf')}`;
    const legacySourceId = computeB1SourceChunkId({
      agentId: 'opencode', threadId: legacyThread, messageId: 'm_legacy_fresh', role: 'user',
      chunkIndex: 0, contentHash: sha(legacyChunkText),
    });
    const legacyIngest = await scLegacy.sidecar.ingest({
      requestId: unique('req_legacy_fresh'), agentId: 'opencode', threadId: legacyThread,
      extractor: 'host',
      chunks: [{
        role: 'user', text: legacyChunkText, messageId: 'm_legacy_fresh', chunkIndex: 0,
        sourceChunkId: legacySourceId, at: Date.now() + 1_000,
      }],
      candidates: [{
        kind: 'preference',
        content: { entity: 'user', preferenceType: 'editor', value: 'LegacyFresh' },
      }],
    });
    expect(legacyIngest.status).toBe(200);
    expect(legacyIngest.data.records.length).toBeGreaterThan(0);
    expect(legacyIngest.data.warnings).not.toContain('deleted_target_skipped');

    // Fresh offline legacy outbox replay: meta.O>T + B/R/S must pass scope proof and commit records>0.
    const outboxThread = `th_fresh_outbox_${unique('t')}`;
    const outboxSeedInput = makeB1Input(outboxThread, 'outboxseed');
    const outboxSeed = await scB1.sidecar.ingest({
      requestId: unique('req_outbox_seed'), agentId: 'opencode', threadId: outboxThread,
      extractor: 'host',
      extraction: { batchId: `b_outbox_seed_${unique('b')}` },
      chunks: outboxSeedInput.chunks, candidates: outboxSeedInput.candidates,
    });
    expect(outboxSeed.status).toBe(200);
    const outboxDel = await capPost('/delete', {
      actor: { type: 'user' }, ids: [outboxSeed.data.records[0].id], scope: 'thread', threadId: outboxThread,
    }, { key: unique('req_outbox_del'), headers: { 'x-mebular-idempotency-scope': '2' } });
    expect(outboxDel.status).toBe(200);
    const outboxQ = await capPost('/deletions/query', { threadId: outboxThread }, { key: unique('req_outbox_q') });
    const outboxDeletedAt = Math.max(...outboxQ.body.data.committed.map((entry) => entry.deletedAt ?? 0));
    const scOutbox = await createSidecar('fresh-outbox', { b1: false });
    await copyFile(join(home, 'memory-runtime', 'deletion-ledger.jsonl'), join(scOutbox.root, 'deletion-ledger.jsonl'));
    await new Promise((resolve) => setTimeout(resolve, 8));
    const outboxText = `Legacy outbox fresh fact ${unique('lo')}`;
    const outboxSourceId = computeB1SourceChunkId({
      agentId: 'opencode', threadId: outboxThread, messageId: 'm_outbox_fresh', role: 'user',
      chunkIndex: 0, contentHash: sha(outboxText),
    });
    const offSpy = jest.spyOn(scOutbox.client, 'write').mockRejectedValueOnce(new CapabilityClientError(
      'capability_unavailable', 'offline legacy outbox', { status: 503, retryable: true },
    ));
    const queued = await scOutbox.sidecar.ingest({
      requestId: unique('req_outbox_legacy'), agentId: 'opencode', threadId: outboxThread,
      extractor: 'host',
      chunks: [{
        role: 'user', text: outboxText, messageId: 'm_outbox_fresh', chunkIndex: 0,
        sourceChunkId: outboxSourceId, at: Date.now() + 1_000,
      }],
      candidates: [{
        kind: 'preference',
        content: { entity: 'user', preferenceType: 'editor', value: 'OutboxFresh' },
      }],
    });
    offSpy.mockRestore();
    expect(queued.status).toBe(202);
    expect(queued.data.queued).toBe(true);
    const outboxItem = (await scOutbox.local.outbox.list())[0];
    expect(outboxItem.meta.originCreatedAt).toBeGreaterThan(outboxDeletedAt);
    expect(outboxItem.meta.batchId).toBeTruthy();
    expect(outboxItem.body.batchId).toBeTruthy();
    expect(outboxItem.body.items[0].sourceChunkIds).toEqual([outboxSourceId]);
    const replayer = new OutboxReplayer({
      outbox: scOutbox.local.outbox,
      client: scOutbox.client,
      onSettled: (item, data) => scOutbox.sidecar.applyReplayedOutbox(item, data),
      onBeforeReplay: (item) => scOutbox.sidecar.prepareOutboxReplayForDeletion(item),
      onDeletionRace: (item) => scOutbox.sidecar.handleDeletionRaceSkip(item),
      onComplete: (item, outcome) => scOutbox.sidecar.finalizeReplayedOutbox(item, outcome),
    });
    const replaySummary = await replayer.replayOnce();
    expect(replaySummary.dead).toBe(0);
    expect(replaySummary.remaining).toBe(0);
    expect(replaySummary.retried).toBe(0);
    expect(await scOutbox.local.outbox.list()).toHaveLength(0);
    const nodes = await app.storage.listNodes();
    expect(nodes.some((node) => typeof node.deletedAt !== 'number'
      && JSON.stringify(node.content ?? {}).includes('OutboxFresh'))).toBe(true);
    expect(nodes.some((node) => typeof node.deletedAt !== 'number'
      && JSON.stringify(node.content ?? {}).includes('LegacyFresh'))).toBe(true);
  });



  it('r4 sidecar filter uses deterministic outgoing requestId fallback for write-item origin proof', async () => {
    const { DeletionLedger } = await import('../../packages/mcp/src/deletion-ledger.mjs');
    const threadId = `th_filter_fallback_${unique('t')}`;
    const sc = await createSidecar('filter-fallback');
    const input = makeB1Input(threadId, 'filterfb');
    const offlineSpy = jest.spyOn(sc.client, 'write').mockRejectedValueOnce(new CapabilityClientError(
      'capability_unavailable', 'offline capture requestId', { status: 503, retryable: true },
    ));
    const first = await sc.sidecar.ingest({
      requestId: unique('req_filter_first'), agentId: 'opencode', threadId,
      extractor: 'host', chunks: input.chunks, candidates: input.candidates,
    });
    offlineSpy.mockRestore();
    expect(first.status).toBe(202);
    const queued = (await sc.local.outbox.list())[0];
    const outgoingRequestId = queued.requestId;
    expect(outgoingRequestId).toMatch(/^req_/);
    await sc.local.outbox.remove(queued.id).catch(() => undefined);
    // Mirror-only requestId tombstone: capability itself has no record tombstone, so
    // only sidecar's fallbackRequestId origin proof can filter the write items.
    const ledger = new DeletionLedger({ dataDir: sc.root, now: () => Date.now() });
    await ledger.init();
    await ledger.appendCommitted({
      operationId: unique('delop_filter_fb'),
      tombstones: [{
        targetType: 'record', recordId: unique('rec_filter_fb'), tombstoneId: unique('del_filter_fb'),
        scope: 'record', domain: 'user', requestIds: [outgoingRequestId],
        deletedAt: Date.now() - 1000, reason: 'record_deleted',
      }],
    });
    const second = await sc.sidecar.ingest({
      requestId: unique('req_filter_second'), agentId: 'opencode', threadId,
      extractor: 'host', chunks: input.chunks, candidates: input.candidates,
    });
    expect(second.status).toBe(200);
    expect(second.data.records).toHaveLength(0);
    expect(second.data.warnings).toContain('deleted_target_skipped');
  });



  it('r4 sidecar write filter includes context.requestId in deletion origin', async () => {
    const { DeletionLedger } = await import('../../packages/mcp/src/deletion-ledger.mjs');
    const threadId = `th_filter_ctx_${unique('t')}`;
    const sc = await createSidecar('filter-context');
    const input = makeB1Input(threadId, 'filterctx');
    const offlineSpy = jest.spyOn(sc.client, 'write').mockRejectedValueOnce(new CapabilityClientError(
      'capability_unavailable', 'offline capture item', { status: 503, retryable: true },
    ));
    await sc.sidecar.ingest({
      requestId: unique('req_ctx_capture'), agentId: 'opencode', threadId,
      extractor: 'host', chunks: input.chunks, candidates: input.candidates,
    });
    offlineSpy.mockRestore();
    const queued = (await sc.local.outbox.list())[0];
    const item = queued.body.items[0];
    await sc.local.outbox.remove(queued.id).catch(() => undefined);
    const ctxReqId = unique('req_ctx_origin');
    const ledger = new DeletionLedger({ dataDir: sc.root, now: () => Date.now() });
    await ledger.init();
    await ledger.appendCommitted({
      operationId: unique('delop_filter_ctx'),
      tombstones: [{
        targetType: 'record', recordId: unique('rec_filter_ctx'), tombstoneId: unique('del_filter_ctx'),
        scope: 'record', domain: 'user', requestIds: [ctxReqId],
        deletedAt: Date.now() - 1000, reason: 'record_deleted',
      }],
    });
    const warnings = [];
    const kept = sc.sidecar.filterWriteItemsForDeletion([item], {
      agentId: 'opencode', threadId, messageIds: [], stagingChunkIds: [],
      requestId: ctxReqId, batchId: 'b_ctx_unrelated', extractor: 'host', model: null, source: 'host',
      receivedAt: Date.now(), originCreatedAt: Date.now() - 500,
    }, warnings);
    expect(kept).toHaveLength(0);
    expect(warnings).toContain('deleted_target_skipped');
  });

});

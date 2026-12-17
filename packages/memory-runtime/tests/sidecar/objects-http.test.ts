// W4c host API：compact / self / checkpoint 全部经 capability /internal-object。
// 使用 fake capability server；不启动真实 MCP/core。

import { describe, it, expect, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilityClient } from '../../src/sidecar/capability-client.js';
import { defaultSidecarConfig } from '../../src/sidecar/config.js';
import { defaultSidecarPolicy } from '../../src/sidecar/domains.js';
import { SidecarLocalLayer } from '../../src/sidecar/local-layer.js';
import { LifecycleGate } from '../../src/sidecar/lifecycle-gate.js';
import { SidecarServer } from '../../src/sidecar/server.js';
import { canonicalJson } from '../../src/sidecar/safe-lock.js';
import { sha256Hex } from '../../src/runtime/local-store.js';
import { SettlementRuntime } from '../../src/sidecar/settlement.js';
import {
  startFakeCapability,
  type FakeCapabilityServer,
  type FakeMemoryRecord,
} from './fake-capability.js';

const NOW = 1_760_000_000_000;

interface Harness {
  home: string;
  fake: FakeCapabilityServer;
  runtime: SettlementRuntime;
  server: SidecarServer;
}

const harnesses: Harness[] = [];

function memoryRecord(
  id: string,
  domain: string,
  kind: string,
  content: Record<string, unknown>,
  updatedAt = NOW,
): FakeMemoryRecord {
  return {
    id,
    type: kind === 'preference' || kind === 'observation' ? 'fact' : kind,
    kind,
    domain,
    namespace: domain,
    ownerType: domain.startsWith('agent:') ? 'agent' : 'other',
    ownerId: domain.startsWith('agent:') ? domain.slice('agent:'.length) : domain,
    content,
    text: typeof content.content === 'string' ? content.content : undefined,
    tags: [],
    provenance: { source: 'runtime', writerType: 'agent', version: '0.3.0' },
    createdAt: updatedAt,
    updatedAt,
    detailAvailable: true,
    legacy: false,
  };
}

function compactRecords(): FakeMemoryRecord[] {
  return [
    memoryRecord('01JSRC1', 'agent:opencode', 'fact', {
      subject: 'Mebular',
      predicate: 'uses',
      object: 'sidecar',
    }, NOW - 3000),
    memoryRecord('01JSRC2', 'agent:opencode', 'observation', {
      content: 'pnpm workspace build 已通过',
    }, NOW - 2000),
    memoryRecord('01JSRC3', 'agent:opencode', 'preference', {
      entity: 'user',
      preferenceType: 'theme',
      value: 'dark',
    }, NOW - 1000),
  ];
}

function checkpointState(threadId: string, goal: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 2,
    contentMode: 'structured',
    task: { key: `task:${threadId}`, threadId, fleetTaskId: null },
    goal,
    constraints: [],
    decisions: [],
    progress: { done: [], doing: [], blocked: [] },
    nextSteps: [{ id: 'n1', text: 'next' }],
    files: [],
    openQuestions: [],
    references: { recordIds: [], detailIds: [], messageIds: [], fleetTaskId: null, urls: [] },
    ...extra,
  };
}

async function setup(
  records: FakeMemoryRecord[] = compactRecords(),
  options: { inference?: any; lifecycle?: any } = {},
): Promise<Harness> {
  const home = await mkdtemp(join(tmpdir(), 'mebular-objects-http-'));
  const local = new SidecarLocalLayer({ root: join(home, 'memory-runtime'), now: () => NOW });
  await local.init();
  const fake = await startFakeCapability({ now: () => NOW });
  fake.setRecords(records);
  const client = new CapabilityClient({ baseUrl: fake.baseUrl, token: 'cap-token', retries: 0, retryDelayMs: 0 });
  const identity = { cloudId: 'cl_test', profileId: 'default', hostId: 'h_test' };
  const config = defaultSidecarConfig();
  config.http.port = 0;
  const runtime = new SettlementRuntime({
    config,
    local,
    client,
    identity,
    policy: defaultSidecarPolicy(),
    autoStartReplayer: false,
    ...(options.inference ? { inference: options.inference } : {}),
    ...(options.lifecycle ? { lifecycle: options.lifecycle } : {}),
    now: () => NOW,
  });
  await runtime.init();
  const server = new SidecarServer({
    config,
    hostToken: 'host-token',
    identity,
    getStatus: () => runtime.statusSnapshot({
      mode: 'immersive',
      identity,
      capability: { reachable: true, version: 1, lastOkAt: NOW, error: null },
      model: { configured: 'heuristic', active: 'heuristic', degraded: false, reason: null },
      limits: {
        maxChunkBytes: config.limits.maxChunkBytes,
        maxContextTokens: config.limits.maxContextTokens,
        maxRecall: config.limits.maxRecall,
      },
      warnings: [],
    }),
    ingest: runtime,
    namespaces: runtime,
    recall: runtime,
    objects: runtime,
    getDegraded: () => runtime.degraded,
    now: () => NOW,
  });
  await server.listen();
  const harness = { home, fake, runtime, server };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    await harness.runtime.stop();
    await harness.server.close();
    await harness.fake.close();
    await rm(harness.home, { recursive: true, force: true });
  }
});

function auth(): Record<string, string> {
  return { authorization: 'Bearer host-token' };
}

async function request(
  url: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const response = await fetch(url, {
    method,
    headers: {
      ...auth(),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

describe('sidecar compact / self / checkpoint HTTP', () => {
  it('compact：确定性摘要、sourceIds/sourceHashes/tokenCount/stale、幂等且不改源记录', async () => {
    const { server, fake } = await setup();
    const before = JSON.parse(JSON.stringify(fake.records));

    const first = await request(`${server.url}/compact`, 'POST', {
      agentId: 'opencode',
      domain: 'agent:opencode',
      limit: 3,
    });
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({
      status: 'completed',
      domain: 'agent:opencode',
      stale: false,
      dryRun: false,
      queued: false,
    });
    expect(first.body.data.compactId).toMatch(/^01FAKEC/);
    expect(first.body.data.sourceIds).toHaveLength(3);
    expect(first.body.data.sourceHashes).toHaveLength(3);
    expect(first.body.data.tokenCount).toBeGreaterThan(0);
    expect(first.body.data.summary).toContain('pnpm workspace build 已通过');
    expect(first.body.data.summary).toContain('theme=dark');
    expect(fake.compacts).toHaveLength(1);
    expect(fake.records).toEqual(before);

    const second = await request(`${server.url}/compact`, 'POST', {
      agentId: 'opencode',
      domain: 'agent:opencode',
      limit: 3,
    });
    expect(second.status).toBe(200);
    expect(second.body.data.compactId).toBe(first.body.data.compactId);
    expect(second.body.data.summary).toBe(first.body.data.summary);
    expect(second.body.data.tokenCount).toBe(first.body.data.tokenCount);
    expect(fake.compacts).toHaveLength(1);

    const fetched = await request(`${server.url}/compacts/${first.body.data.compactId}`, 'GET');
    expect(fetched.status).toBe(200);
    expect(fetched.body.data.compact).toMatchObject({
      id: first.body.data.compactId,
      type: 'compact',
      kind: 'compact',
      domain: 'agent:opencode',
      stale: false,
      sourceIds: first.body.data.sourceIds,
    });
    expect(JSON.stringify(fetched.body)).not.toContain('cap-token');
    expect(JSON.stringify(fetched.body)).not.toContain('host-token');

    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const cached = await request(`${server.url}/compacts/${first.body.data.compactId}`, 'GET');
    expect(cached.status).toBe(200);
    expect(cached.body.data).toMatchObject({
      source: 'cache',
      degraded: true,
      compact: { stale: true },
    });
    fake.setFailure(null);

    const changed = fake.records.map((record) => record.id === '01JSRC2'
      ? { ...record, content: { content: '源记录已更新' }, updatedAt: NOW + 1 }
      : record);
    fake.setRecords(changed);
    const stale = await request(`${server.url}/compacts/${first.body.data.compactId}`, 'GET');
    expect(stale.status).toBe(200);
    expect(stale.body.data.compact.stale).toBe(true);
    expect(fake.records).toHaveLength(3);
  });

  it('compact：dryRun 不写入；跨 Agent/任务域拒绝且错误不含正文', async () => {
    const { server, fake } = await setup();
    const dry = await request(`${server.url}/compact`, 'POST', {
      agentId: 'opencode',
      namespace: 'agent:opencode',
      sourceIds: ['01JSRC1', '01JSRC3'],
      dryRun: true,
    });
    expect(dry.status).toBe(200);
    expect(dry.body.data).toMatchObject({
      status: 'dry_run',
      dryRun: true,
      compactId: null,
      queued: false,
      sourceIds: ['01JSRC1', '01JSRC3'],
    });
    expect(dry.body.data.summary).toContain('Mebular uses sidecar');
    expect(fake.compacts).toHaveLength(0);

    fake.setRecords([
      ...compactRecords(),
      memoryRecord('01JHERMES', 'agent:hermes', 'observation', { content: 'secret-hermes-content' }),
    ]);
    const forbidden = await request(`${server.url}/compact`, 'POST', {
      agentId: 'opencode',
      domain: 'agent:hermes',
      sourceIds: ['01JHERMES'],
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('domain_write_forbidden');
    expect(JSON.stringify(forbidden.body)).not.toContain('secret-hermes-content');
    expect(JSON.stringify(forbidden.body)).not.toContain('cap-token');

    const mismatch = await request(`${server.url}/compact`, 'POST', {
      agentId: 'opencode',
      domain: 'agent:opencode',
      sourceIds: ['01JHERMES'],
    });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.code).toBe('domain_mismatch');
    expect(JSON.stringify(mismatch.body)).not.toContain('secret-hermes-content');

    const taskMismatch = await request(`${server.url}/compact`, 'POST', {
      agentId: 'opencode',
      domain: 'task:th_other',
      threadId: 'th_self',
    });
    expect(taskMismatch.status).toBe(400);
    expect(taskMismatch.body.error.code).toBe('domain_mismatch');
  });

  it('checkpoint：upsert/get/delete、revision 冲突、无 sync、缓存降级', async () => {
    const { server, fake } = await setup();
    const url = `${server.url}/checkpoints/th_alpha?agentId=opencode`;

    const conflict = await request(url, 'PUT', {
      agentId: 'opencode',
      expectedRevision: 0,
      state: checkpointState('th_alpha', 'step 1', { secretState: 'do-not-leak', cursor: 1 }),
      sync: 'local',
    });
    expect(conflict.status).toBe(400);
    expect(conflict.body.error.code).toBe('legacy_sync_unsupported');
    expect(fake.checkpoints).toHaveLength(0);

    const first = await request(url, 'PUT', {
      agentId: 'opencode',
      expectedRevision: 0,
      state: checkpointState('th_alpha', 'step 1', { secretState: 'do-not-leak', cursor: 1 }),
      summary: '已完成第 1 步',
      recordIds: ['01JSRC1'],
    });
    expect(first.status).toBe(200);
    expect(first.body.data.checkpoint).toMatchObject({
      agentId: 'opencode',
      threadId: 'th_alpha',
      revision: 1,
      domain: 'task:th_alpha',
      pending: false,
      source: 'cloud',
    });
    expect(JSON.stringify(first.body)).not.toContain('cap-token');

    const fetched = await request(url, 'GET');
    expect(fetched.status).toBe(200);
    expect(fetched.body.data.checkpoint).toMatchObject({ revision: 1, state: { cursor: 1 } });

    const second = await request(url, 'PUT', {
      agentId: 'opencode',
      expectedRevision: 1,
      state: checkpointState('th_alpha', 'step 2', { cursor: 2 }),
    });
    expect(second.status).toBe(200);
    expect(second.body.data.checkpoint.revision).toBe(2);

    const staleRevision = await request(url, 'PUT', {
      agentId: 'opencode',
      expectedRevision: 1,
      state: checkpointState('th_alpha', 'step 3', { cursor: 3 }),
    });
    expect(staleRevision.status).toBe(409);
    expect(staleRevision.body.error.code).toBe('revision_mismatch');
    expect(JSON.stringify(staleRevision.body)).not.toContain('do-not-leak');
    expect(fake.checkpoints).toHaveLength(2);

    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const cached = await request(url, 'GET');
    expect(cached.status).toBe(200);
    expect(cached.body.data).toMatchObject({
      source: 'cache',
      degraded: true,
      checkpoint: { revision: 2, stale: true },
    });
    expect(cached.body.degraded).toBe(true);

    const failedDelete = await request(url, 'DELETE');
    expect(failedDelete.status).toBe(503);
    expect(failedDelete.body.error.code).toBe('capability_unavailable');
    expect(failedDelete.body.data?.deleted).not.toBe(true);

    fake.setFailure(null);
    const deleted = await request(url, 'DELETE');
    expect(deleted.status).toBe(200);
    expect(deleted.body.data.deleted).toBe(true);
    expect(fake.checkpoints).toHaveLength(0);
    const gone = await request(url, 'GET');
    expect(gone.body.data.checkpoint).toBeNull();

    const syncQuery = await request(`${server.url}/checkpoints/th_alpha?agentId=opencode&sync=cloud`, 'GET');
    expect(syncQuery.status).toBe(400);
    expect(syncQuery.body.error.code).toBe('legacy_sync_unsupported');
  });

  it('checkpoint：lease 冲突由 capability 裁定；capability 不可用进入 outbox 并返回 pending', async () => {
    const { server, fake, runtime, home } = await setup();
    const url = `${server.url}/checkpoints/th_lease?agentId=opencode`;

    const first = await request(url, 'PUT', {
      agentId: 'opencode',
      state: checkpointState('th_lease', 'lease 1', { cursor: 1 }),
    });
    expect(first.status).toBe(200);
    expect(first.body.data.checkpoint.lease.hostId).toBe('h_fake');
    fake.setCheckpointLeaseHost('h_other');

    const lease = await request(url, 'PUT', {
      agentId: 'opencode',
      expectedRevision: 1,
      state: checkpointState('th_lease', 'lease 2', { cursor: 2 }),
    });
    expect(lease.status).toBe(409);
    expect(lease.body.error.code).toBe('checkpoint_lease_held');
    expect(fake.checkpoints).toHaveLength(1);

    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const pending = await request(`${server.url}/checkpoints/th_offline?agentId=opencode`, 'PUT', {
      agentId: 'opencode',
      state: checkpointState('th_offline', 'offline', { cursor: 9 }),
      summary: 'offline pending',
    });
    expect(pending.status).toBe(202);
    expect(pending.body.data).toMatchObject({
      pending: true,
      degraded: true,
      checkpoint: {
        agentId: 'opencode',
        threadId: 'th_offline',
        revision: null,
        pending: true,
        stale: true,
      },
    });
    expect(pending.body.data.checkpoint.committed).toBeUndefined();
    expect(fake.checkpoints.filter((checkpoint) => checkpoint.threadId === 'th_offline')).toHaveLength(0);

    const status = await request(`${server.url}/status`, 'GET');
    expect(status.body.data.degraded).toBe(true);
    expect(status.body.data.counts).toMatchObject({ outbox: 1, objectWritesQueued: 1 });
    expect(status.body.data.outbox).toMatchObject({
      items: 1,
      deadItems: 0,
      byOperation: expect.arrayContaining([
        expect.objectContaining({ operation: 'checkpoint', active: 1, dead: 0 }),
      ]),
    });
    expect(status.body.data.details.diagnostics).toMatchObject({
      logs: { files: 0, bytes: 0 },
      disk: { totalBytes: expect.any(Number) },
      outbox: { active: 1, dead: 0 },
    });
    expect(JSON.stringify(status.body)).not.toContain('offline pending');
    expect(JSON.stringify(status.body)).not.toContain('cap-token');
    expect(JSON.stringify(status.body)).not.toContain(home);

    fake.setFailure(null);
    const replayed = await runtime.replayer.replayOnce();
    expect(replayed.remaining).toBe(0);
    expect(fake.checkpoints.filter((checkpoint) => checkpoint.threadId === 'th_offline')).toHaveLength(1);

    const recovered = await request(`${server.url}/checkpoints/th_offline?agentId=opencode`, 'GET');
    expect(recovered.status).toBe(200);
    expect(recovered.body.data.checkpoint).toMatchObject({ revision: 1, pending: false, source: 'cloud' });
  });

  it('checkpoint：202 pending 不覆盖最后 committed；离线 GET 分离两个视图', async () => {
    const { server, fake, runtime } = await setup();
    const url = `${server.url}/checkpoints/th_split?agentId=opencode`;

    const committed = await request(url, 'PUT', {
      agentId: 'opencode',
      expectedRevision: 0,
      state: checkpointState('th_split', 'committed v1', { cursor: 1 }),
      summary: 'committed one',
    });
    expect(committed.status).toBe(200);
    expect(committed.body.data.checkpoint.revision).toBe(1);

    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const pending = await request(url, 'PUT', {
      agentId: 'opencode',
      expectedRevision: 1,
      state: checkpointState('th_split', 'pending v2', { cursor: 2 }),
      summary: 'pending two',
    });
    expect(pending.status).toBe(202);
    expect(pending.body.data.checkpoint).toMatchObject({ revision: null, pending: true });

    const offline = await request(url, 'GET');
    expect(offline.status).toBe(200);
    expect(offline.body.data).toMatchObject({
      source: 'cache',
      degraded: true,
      checkpoint: {
        revision: 1,
        summary: 'committed one',
        source: 'cache',
        stale: true,
      },
      pending: true,
      pendingCheckpoint: {
        revision: null,
        pending: true,
        summary: 'pending two',
      },
    });
    expect(offline.body.data.checkpoint.pending).toBe(false);
    expect(offline.body.data.pendingCheckpoint.id).toBeNull();
    expect(JSON.stringify(offline.body)).not.toContain('cap-token');

    fake.setFailure(null);
    const committedWithPending = await request(url, 'GET');
    expect(committedWithPending.status).toBe(200);
    expect(committedWithPending.body.data).toMatchObject({
      source: 'cloud',
      checkpoint: { revision: 1, summary: 'committed one' },
      pending: true,
      pendingCheckpoint: { revision: null, pending: true, summary: 'pending two' },
      degraded: true,
    });
    expect(committedWithPending.body.warnings).toContain('checkpoint_pending');

    const replayed = await runtime.replayer.replayOnce();
    expect(replayed.remaining).toBe(0);
    const recovered = await request(url, 'GET');
    expect(recovered.body.data.checkpoint).toMatchObject({
      revision: 2,
      summary: 'pending two',
      pending: false,
      source: 'cloud',
    });
  });

  it('checkpoint：只有 pending 时离线 GET 明确 pending-only，不返回伪 committed', async () => {
    const { server, fake } = await setup();
    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const url = `${server.url}/checkpoints/th_pending_only?agentId=opencode`;
    const pending = await request(url, 'PUT', {
      agentId: 'opencode',
      state: checkpointState('th_pending_only', 'offline only', { cursor: 9 }),
      summary: 'only pending',
    });
    expect(pending.status).toBe(202);

    const offline = await request(url, 'GET');
    expect(offline.status).toBe(200);
    expect(offline.body.data).toMatchObject({
      source: 'cache',
      degraded: true,
      checkpoint: null,
      pending: true,
      pendingUnavailable: false,
      pendingCheckpoint: { revision: null, pending: true },
    });
    expect(offline.body.data.pendingCheckpoint.committed).toBeUndefined();
  });

  it('checkpoint：outbox dead 后清理 pending cache，离线 GET 不再长期 pending', async () => {
    const { server, fake, runtime } = await setup();
    const url = `${server.url}/checkpoints/th_dead_pending?agentId=opencode`;
    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const pending = await request(url, 'PUT', {
      agentId: 'opencode',
      state: checkpointState('th_dead_pending', 'will die', { cursor: 1 }),
      summary: 'dead pending',
    });
    expect(pending.status).toBe(202);

    fake.setFailure({ status: 400, code: 'invalid_request' });
    const replayed = await runtime.replayer.replayOnce();
    expect(replayed.remaining).toBe(0);
    expect((await runtime.local.outbox.deadStats()).items).toBe(1);

    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const afterDead = await request(url, 'GET');
    expect(afterDead.status).toBe(200);
    expect(afterDead.body.data).toMatchObject({
      source: 'cache',
      checkpoint: null,
      pending: false,
      pendingCheckpoint: null,
      pendingUnavailable: true,
      degraded: true,
    });
  });

  it('checkpoint：`:pending` 后缀与允许冒号的 threadId 不再冲突', async () => {
    const { server, fake } = await setup();
    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const pending = await request(`${server.url}/checkpoints/x?agentId=opencode`, 'PUT', {
      agentId: 'opencode',
      state: checkpointState('x', 'pending for x', { cursor: 1 }),
      summary: 'pending x',
    });
    expect(pending.status).toBe(202);

    fake.setFailure(null);
    const committed = await request(`${server.url}/checkpoints/x:pending?agentId=opencode`, 'PUT', {
      agentId: 'opencode',
      state: checkpointState('x:pending', 'committed x:pending', { cursor: 2 }),
      summary: 'committed x:pending',
    });
    expect(committed.status).toBe(200);
    expect(committed.body.data.checkpoint.revision).toBe(1);

    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const offlineX = await request(`${server.url}/checkpoints/x?agentId=opencode`, 'GET');
    expect(offlineX.body.data).toMatchObject({
      pending: true,
      pendingCheckpoint: { threadId: 'x', summary: 'pending x' },
    });
    const offlineColon = await request(`${server.url}/checkpoints/x:pending?agentId=opencode`, 'GET');
    expect(offlineColon.body.data).toMatchObject({
      checkpoint: { threadId: 'x:pending', summary: 'committed x:pending', revision: 1 },
      pending: false,
    });
  });

  it('checkpoint：pending sweep 只清确认 dead，保留 active/skipped；非 replayer dead 也清理', async () => {
    const { server, fake, runtime } = await setup();
    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const offlineA = await request(`${server.url}/checkpoints/th_sweep_a?agentId=opencode`, 'PUT', {
      agentId: 'opencode',
      state: checkpointState('th_sweep_a', 'sweep a', { cursor: 1 }),
      summary: 'sweep a',
      expiresAt: NOW + 1000,
    });
    const offlineB = await request(`${server.url}/checkpoints/th_sweep_b?agentId=opencode`, 'PUT', {
      agentId: 'opencode',
      state: checkpointState('th_sweep_b', 'sweep b', { cursor: 2 }),
      summary: 'sweep b',
    });
    expect(offlineA.status).toBe(202);
    expect(offlineB.status).toBe(202);
    const items = await runtime.local.outbox.list();
    const itemA = items.find((item) => String((item.body as any).threadId) === 'th_sweep_a');
    const itemB = items.find((item) => String((item.body as any).threadId) === 'th_sweep_b');
    expect(itemA).toBeDefined();
    expect(itemB).toBeDefined();

    await runtime.objects.applyReplayComplete(itemA!, 'skipped');
    const afterSkipped = await request(`${server.url}/checkpoints/th_sweep_a?agentId=opencode`, 'GET');
    expect(afterSkipped.body.data.pending).toBe(true);

    // 非 replayer 路径：本地维护按 deadline 将 A 移入 dead，也必须清 pending。
    await runtime.local.runMaintenance({ now: NOW + 2000 });
    expect((await runtime.local.outbox.deadStats()).items).toBe(1);
    const afterNonReplayerDead = await request(`${server.url}/checkpoints/th_sweep_a?agentId=opencode`, 'GET');
    expect(afterNonReplayerDead.body.data).toMatchObject({
      checkpoint: null,
      pending: false,
      pendingUnavailable: true,
    });

    // 仍有 active B 时，即使 stats 看到 remaining=0 也不能误清新 pending。
    runtime.objects.applyReplaySummary({ settled: 0, remaining: 0 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const afterSweep = await request(`${server.url}/checkpoints/th_sweep_b?agentId=opencode`, 'GET');
    expect(afterSweep.body.data.pending).toBe(true);
    expect(afterSweep.body.data.pendingCheckpoint.summary).toBe('sweep b');
  });

  it('checkpoint：更早 expiresAt 原样成为 outbox 操作 deadline', async () => {
    const { server, fake, runtime } = await setup();
    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const expiresAt = NOW + 60_000;
    const pending = await request(`${server.url}/checkpoints/th_deadline?agentId=opencode`, 'PUT', {
      agentId: 'opencode',
      state: checkpointState('th_deadline', 'deadline', { cursor: 1 }),
      expiresAt,
    });
    expect(pending.status).toBe(202);
    const [item] = await runtime.local.outbox.list();
    expect(item).toBeDefined();
    expect(item!).toMatchObject({ expiresAt });
    expect((item!.body as any).expiresAt).toBe(expiresAt);
    const objectScope = item!.meta?.capabilityScope as any;
    expect(objectScope).toMatchObject({ v: 1, route: 'internal-object', requestId: item!.requestId });
    expect(objectScope.scopeHash).toBe(sha256Hex(canonicalJson({
      v: 1, scope: 'capability-idempotency', tokenId: `tok_${sha256Hex('cap-token').slice(0, 16)}`,
      route: 'internal-object', key: item!.requestId,
    })));
    expect(objectScope.bodyHash).toBe(sha256Hex(canonicalJson(item!.body)));
  });

  it('checkpoint：域/权限约束拒绝其他 Agent 与非法域', async () => {
    const { server, fake } = await setup();
    const agentDomain = await request(`${server.url}/checkpoints/th_alpha?agentId=opencode`, 'PUT', {
      agentId: 'opencode',
      domain: 'agent:opencode',
      state: checkpointState('th_alpha', 'agent domain', { cursor: 1 }),
    });
    expect(agentDomain.status).toBe(400);
    expect(agentDomain.body.error.code).toBe('domain_mismatch');

    const otherAgent = await request(`${server.url}/checkpoints/th_alpha`, 'PUT', {
      agentId: 'hermes',
      actor: { type: 'agent', agentId: 'opencode' },
      state: checkpointState('th_alpha', 'other agent', { cursor: 1 }),
    });
    expect(otherAgent.status).toBe(403);
    expect(otherAgent.body.error.code).toBe('forbidden_scope');
    expect(fake.checkpoints).toHaveLength(0);

    const missingAgent = await request(`${server.url}/checkpoints/th_alpha`, 'GET');
    expect(missingAgent.status).toBe(400);
    expect(missingAgent.body.error.code).toBe('invalid_agent_id');
  });

  it('checkpoint：task:<taskId> 域与跨 Agent 参与者读共享 revision', async () => {
    const { server } = await setup();
    const state = checkpointState('th_shared', 'shared task');
    state.task = { key: 'task:fleet_shared', threadId: 'th_shared', fleetTaskId: 'fleet_shared' };
    const written = await request(`${server.url}/checkpoints/th_shared?agentId=opencode`, 'PUT', {
      agentId: 'opencode',
      domain: 'task:fleet_shared',
      state,
      summary: 'shared',
    });
    expect(written.status).toBe(200);
    expect(written.body.data.checkpoint).toMatchObject({
      domain: 'task:fleet_shared',
      threadId: 'th_shared',
      revision: 1,
      contentMode: 'structured',
    });

    const hermes = await request(`${server.url}/checkpoints/th_shared?agentId=hermes&domain=task:fleet_shared`, 'GET');
    expect(hermes.status).toBe(200);
    expect(hermes.body.data.checkpoint).toMatchObject({
      agentId: 'opencode',
      domain: 'task:fleet_shared',
      revision: 1,
    });
  });

  it('self：upsert/get/revision 取最大、agent 域隔离、无 sync、outbox 恢复', async () => {
    const { server, fake, runtime } = await setup();
    const url = `${server.url}/self/opencode`;

    const sync = await request(url, 'PUT', {
      expectedRevision: 0,
      displayName: 'OpenCode',
      sync: 'local',
    });
    expect(sync.status).toBe(400);
    expect(sync.body.error.code).toBe('legacy_sync_unsupported');
    expect(fake.selfRecords).toHaveLength(0);

    const first = await request(url, 'PUT', {
      expectedRevision: 0,
      displayName: 'OpenCode',
      goals: ['ship W4c'],
      traits: ['careful'],
      preferences: { theme: 'dark' },
    });
    expect(first.status).toBe(200);
    expect(first.body.data.selfRecord).toMatchObject({
      agentId: 'opencode',
      domain: 'agent:opencode',
      revision: 1,
      content: { displayName: 'OpenCode', goals: ['ship W4c'] },
    });

    const second = await request(url, 'PUT', {
      expectedRevision: 1,
      displayName: 'OpenCode',
      goals: ['ship W4c', 'review'],
    });
    expect(second.status).toBe(200);
    expect(second.body.data.selfRecord.revision).toBe(2);

    const fetched = await request(url, 'GET');
    expect(fetched.status).toBe(200);
    expect(fetched.body.data.selfRecord).toMatchObject({
      revision: 2,
      domain: 'agent:opencode',
      content: { displayName: 'OpenCode', goals: ['ship W4c', 'review'] },
    });

    const otherAgent = await request(`${server.url}/self/hermes`, 'PUT', {
      agentId: 'opencode',
      expectedRevision: 0,
      displayName: 'Hermes',
    });
    expect(otherAgent.status).toBe(403);
    expect(otherAgent.body.error.code).toBe('forbidden_scope');
    expect(fake.selfRecords.filter((record) => record.agentId === 'hermes')).toHaveLength(0);

    const actorMismatch = await request(`${server.url}/self/hermes`, 'PUT', {
      actor: { type: 'agent', agentId: 'opencode' },
      expectedRevision: 0,
      displayName: 'Hermes',
    });
    expect(actorMismatch.status).toBe(403);
    expect(actorMismatch.body.error.code).toBe('forbidden_scope');

    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const pending = await request(`${server.url}/self/opencode`, 'PUT', {
      expectedRevision: 2,
      displayName: 'OpenCode',
      goals: ['offline'],
    });
    expect(pending.status).toBe(202);
    expect(pending.body.data).toMatchObject({
      pending: true,
      degraded: true,
      selfRecord: { agentId: 'opencode', revision: null, pending: true, stale: true },
    });
    expect(fake.selfRecords).toHaveLength(2);

    fake.setFailure(null);
    const replayed = await runtime.replayer.replayOnce();
    expect(replayed.remaining).toBe(0);
    expect(fake.selfRecords).toHaveLength(3);
    const recovered = await request(url, 'GET');
    expect(recovered.body.data.selfRecord.revision).toBe(3);

    const status = await request(`${server.url}/status`, 'GET');
    expect(status.body.data.counts).toMatchObject({
      compacts: 0,
      checkpoints: 0,
      selfRecords: 3,
    });
    const version = await request(`${server.url}/version`, 'GET');
    expect(version.body.data.capabilities).toMatchObject({
      checkpoint: true,
      compact: true,
      self: true,
    });
  });

  it('self：cloud committed 命中返回 pendingSelfRecord，重放后才清理', async () => {
    const { server, fake, runtime } = await setup();
    const url = `${server.url}/self/opencode`;
    const first = await request(url, 'PUT', {
      expectedRevision: 0,
      displayName: 'OpenCode committed',
    });
    expect(first.status).toBe(200);
    expect(first.body.data.selfRecord.revision).toBe(1);

    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const pending = await request(url, 'PUT', {
      expectedRevision: 1,
      displayName: 'OpenCode pending',
    });
    expect(pending.status).toBe(202);

    fake.setFailure(null);
    const withPending = await request(url, 'GET');
    expect(withPending.status).toBe(200);
    expect(withPending.body.data).toMatchObject({
      selfRecord: { revision: 1, content: { displayName: 'OpenCode committed' } },
      pending: true,
      pendingSelfRecord: { revision: null, pending: true, content: { displayName: 'OpenCode pending' } },
      degraded: true,
    });
    expect(withPending.body.warnings).toContain('self_pending');

    const replayed = await runtime.replayer.replayOnce();
    expect(replayed.remaining).toBe(0);
    const recovered = await request(url, 'GET');
    expect(recovered.body.data).toMatchObject({
      selfRecord: { revision: 2, content: { displayName: 'OpenCode pending' } },
      pending: false,
      pendingSelfRecord: null,
      degraded: false,
    });
  });

  it('compact：离线只排队恢复元数据，不提交占位摘要；恢复后真实摘要与 sourceHashes 一次写入', async () => {
    const { server, fake, runtime } = await setup();
    const before = JSON.parse(JSON.stringify(fake.records));
    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const pending = await request(`${server.url}/compact`, 'POST', {
      agentId: 'opencode',
      domain: 'agent:opencode',
      sourceIds: ['01JSRC1', '01JSRC2'],
    });
    expect(pending.status).toBe(202);
    expect(pending.body.data).toMatchObject({
      status: 'pending',
      queued: true,
      deferred: true,
      sourceIds: ['01JSRC1', '01JSRC2'],
      sourceHashes: [],
    });
    expect(pending.body.data.summary).toBe('');
    expect(fake.compacts).toHaveLength(0);

    const [item] = await runtime.local.outbox.list();
    expect(item).toBeDefined();
    const body = item!.body as Record<string, unknown>;
    expect(body.deferredSummary).toBe(true);
    expect(body.summary).toBeUndefined();
    expect(body.sourceHashes).toBeUndefined();

    fake.setFailure(null);
    const replayed = await runtime.replayer.replayOnce();
    expect(replayed.remaining).toBe(0);
    expect(fake.compacts).toHaveLength(1);
    const compact = fake.compacts[0]!;
    expect(compact.summary).toContain('Mebular uses sidecar');
    expect(compact.summary).toContain('pnpm workspace build 已通过');
    expect(compact.summary).not.toBe('Compact · 2 records');
    expect(compact.sourceIds).toEqual(['01JSRC1', '01JSRC2']);
    expect(compact.sourceHashes).toHaveLength(2);
    expect(compact.sourceHashes!.every((hash) => hash.startsWith('sha256:'))).toBe(true);
    expect(fake.records).toEqual(before);
  });

  it('compact：离线没有 sourceIds 显式失败，不排队占位；恢复后来源缺失进入 dead', async () => {
    const { server, fake, runtime } = await setup();
    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const noSources = await request(`${server.url}/compact`, 'POST', {
      agentId: 'opencode',
      domain: 'agent:opencode',
    });
    expect(noSources.status).toBe(503);
    expect(noSources.body.error.code).toBe('capability_unavailable');
    expect(await runtime.local.outbox.list()).toHaveLength(0);
    expect(fake.compacts).toHaveLength(0);

    const queued = await request(`${server.url}/compact`, 'POST', {
      agentId: 'opencode',
      domain: 'agent:opencode',
      sourceIds: ['01JSRC1'],
    });
    expect(queued.status).toBe(202);
    fake.setRecords(fake.records.filter((record) => record.id !== '01JSRC1'));
    fake.setFailure(null);
    const replayed = await runtime.replayer.replayOnce();
    expect(replayed.remaining).toBe(0);
    const outbox = await runtime.local.outbox.stats();
    expect(outbox.items).toBe(0);
    expect((await runtime.local.outbox.deadStats()).items).toBe(1);
    expect(fake.compacts).toHaveLength(0);
  });

  it('compact：直接提交占位标题被 capability 拒绝，不产生图对象', async () => {
    const { fake } = await setup();
    const response = await fetch(`${fake.baseUrl}/internal-object`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        actor: { type: 'agent', agentId: 'opencode' },
        kind: 'compact',
        op: 'upsert',
        domain: 'agent:opencode',
        sourceIds: ['01JSRC1'],
        summary: 'Compact · 1 records',
      }),
    });
    const body = await response.json();
    if (response.status !== 422) throw new Error(`status=${response.status} body=${JSON.stringify(body)}`);
    expect(response.status).toBe(422);
    expect(body.error.code).toBe('compact_summary_placeholder');
    expect(fake.compacts).toHaveLength(0);
  });

  it('compact：capability 不可用时带 sourceIds 进入 outbox，恢复后只写一次', async () => {
    const { server, fake, runtime } = await setup();
    fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const pending = await request(`${server.url}/compact`, 'POST', {
      agentId: 'opencode',
      domain: 'agent:opencode',
      sourceIds: ['01JSRC1', '01JSRC2'],
      dryRun: false,
    });
    expect(pending.status).toBe(202);
    expect(pending.body.data).toMatchObject({
      status: 'pending',
      queued: true,
      degraded: true,
      compactId: null,
      sourceIds: ['01JSRC1', '01JSRC2'],
    });
    expect(fake.compacts).toHaveLength(0);

    fake.setFailure(null);
    const replayed = await runtime.replayer.replayOnce();
    expect(replayed.remaining).toBe(0);
    expect(fake.compacts).toHaveLength(1);

    const repeated = await request(`${server.url}/compact`, 'POST', {
      agentId: 'opencode',
      domain: 'agent:opencode',
      sourceIds: ['01JSRC1', '01JSRC2'],
    });
    expect(repeated.status).toBe(200);
    expect(fake.compacts).toHaveLength(1);
  });

  it('status/version/namespaces 暴露对象能力与计数，且不泄漏 token/正文', async () => {
    const { server } = await setup();
    const compact = await request(`${server.url}/compact`, 'POST', {
      agentId: 'opencode',
      domain: 'agent:opencode',
      limit: 2,
    });
    expect(compact.status).toBe(200);
    const checkpoint = await request(`${server.url}/checkpoints/th_status?agentId=opencode`, 'PUT', {
      agentId: 'opencode',
      state: checkpointState('th_status', 'status checkpoint', { cursor: 1 }),
      summary: 'status checkpoint body',
    });
    expect(checkpoint.status).toBe(200);
    const self = await request(`${server.url}/self/opencode`, 'PUT', {
      expectedRevision: 0,
      displayName: 'OpenCode',
    });
    expect(self.status).toBe(200);

    const status = await request(`${server.url}/status`, 'GET');
    expect(status.status).toBe(200);
    expect(status.body.data.counts).toMatchObject({
      compacts: 1,
      checkpoints: 1,
      selfRecords: 1,
      objectWritesQueued: 0,
      objectWritesFailed: 0,
    });
    expect(status.body.data.degraded).toBe(false);
    expect(JSON.stringify(status.body)).not.toContain('status checkpoint body');
    expect(JSON.stringify(status.body)).not.toContain('cap-token');
    expect(JSON.stringify(status.body)).not.toContain('host-token');

    const version = await request(`${server.url}/version`, 'GET');
    expect(version.body.data.capabilities).toMatchObject({
      checkpoint: true,
      compact: true,
      self: true,
    });

    const namespaces = await request(`${server.url}/namespaces?agentId=opencode`, 'GET');
    expect(namespaces.status).toBe(200);
    const agent = namespaces.body.data.domains.find((domain: any) => domain.domain === 'agent:opencode');
    expect(agent).toMatchObject({ readable: true, writable: true, crossAgent: false });
  });

  it('compact 模型摘要晚到：drain 后丢弃结果，不提交 compact/缓存', async () => {
    const gate = new LifecycleGate();
    let release = () => {};
    const modelGate = new Promise<void>((resolve) => { release = resolve; });
    let started = false;
    const model = {
      selectOptionalSource: async () => ({ source: 'heuristic', degraded: false, warnings: [] }),
      summarize: async () => {
        started = true;
        await modelGate;
        return {
          ok: true,
          summary: '真实摘要内容',
          model: 'fake-summary',
          degraded: false,
          warnings: [],
          latencyMs: 0,
        };
      },
      clearFailure: () => undefined,
      noteFailure: () => undefined,
      noteHostCandidates: () => undefined,
      currentStatus: () => ({ degraded: false, warnings: [] }),
    };
    const { server, fake } = await setup(compactRecords(), { inference: model, lifecycle: gate });
    const pending = request(`${server.url}/compact`, 'POST', {
      agentId: 'opencode',
      domain: 'agent:opencode',
      limit: 3,
    });
    const deadline = Date.now() + 5000;
    while (!started && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(started).toBe(true);
    gate.beginDrain('test');
    gate.finishDrain();
    release();
    const response = await pending;
    expect(response.status).toBe(409);
    expect(response.body?.error?.code).toBe('mode_mismatch');
    expect(fake.compacts).toHaveLength(0);
  });

  it('status：409 replay 冲突暴露 revision/hostId/阶段/dead 聚合，不因本地错误清空诊断', async () => {
    const { server, runtime } = await setup();
    const url = `${server.url}/checkpoints/th_conflict_status?agentId=opencode`;
    const first = await request(url, 'PUT', {
      agentId: 'opencode',
      expectedRevision: 0,
      state: checkpointState('th_conflict_status', 'v1'),
      summary: 'v1',
    });
    expect(first.status).toBe(200);
    const second = await request(url, 'PUT', {
      agentId: 'opencode',
      expectedRevision: 1,
      state: checkpointState('th_conflict_status', 'v2'),
      summary: 'v2',
    });
    expect(second.status).toBe(200);
    expect(second.body.data.checkpoint.revision).toBe(2);

    await runtime.local.outbox.enqueue({
      id: 'ob_status_conflict',
      requestId: 'req_status_conflict',
      endpoint: '/internal-object',
      body: {
        requestId: 'req_status_conflict',
        actor: { type: 'agent', agentId: 'opencode' },
        kind: 'context_checkpoint',
        op: 'upsert',
        agentId: 'opencode',
        threadId: 'th_conflict_status',
        domain: 'task:th_conflict_status',
        state: {},
        expectedRevision: 1,
      },
      createdAt: NOW,
      expiresAt: NOW + 120_000,
    });
    const replay = await runtime.replayer.replayOnce();
    expect(replay).toMatchObject({ dead: 1, remaining: 0 });

    const status = await request(`${server.url}/status`, 'GET');
    expect(status.body.data.lastError).toMatchObject({
      code: 'revision_mismatch',
      stage: 'replay',
      disposition: 'conflict',
      details: {
        currentRevision: 2,
        expectedRevision: 1,
        threadId: 'th_conflict_status',
      },
    });
    expect(status.body.data.outbox).toMatchObject({
      items: 0,
      deadItems: 1,
      deadReasons: [{ reason: 'revision_mismatch', count: 1 }],
      lastConflict: {
        code: 'revision_mismatch',
        operation: 'checkpoint',
        requestId: 'req_status_conflict',
        currentRevision: 2,
        expectedRevision: 1,
      },
    });
    expect(status.body.data.outbox.byOperation).toEqual(expect.arrayContaining([
      expect.objectContaining({
        operation: 'checkpoint',
        dead: 1,
        lastFailure: expect.objectContaining({ code: 'revision_mismatch', disposition: 'conflict' }),
      }),
    ]));
  });
});

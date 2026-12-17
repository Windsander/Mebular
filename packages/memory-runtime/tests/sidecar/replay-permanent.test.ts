import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';

// These replay scenarios create real outbox/capability stores and run several
// settle passes; the default 5s Jest timeout is too tight under CI load.
jest.setTimeout(30_000);
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilityClient, CapabilityClientError } from '../../src/sidecar/capability-client.js';
import { canonicalJson } from '../../src/sidecar/candidates.js';
import { defaultSidecarConfig } from '../../src/sidecar/config.js';
import { defaultSidecarPolicy } from '../../src/sidecar/domains.js';
import { IngestService } from '../../src/sidecar/ingest.js';
import { LocalLayerError, SidecarLocalLayer, type OutboxItem } from '../../src/sidecar/local-layer.js';
import { OutboxReplayer } from '../../src/sidecar/outbox-replayer.js';
import { sha256Hex } from '../../src/runtime/local-store.js';
import { startFakeCapability, type FakeCapabilityServer } from './fake-capability.js';

interface Harness {
  home: string;
  local: SidecarLocalLayer;
  fake: FakeCapabilityServer;
  client: CapabilityClient;
  service: IngestService;
  now: () => number;
  advance: (ms?: number) => void;
}

const harnesses: Harness[] = [];

async function setup(options: { maxOutboxItems?: number; extractionTtlMs?: number } = {}): Promise<Harness> {
  let clock = Date.now();
  const home = await mkdtemp(join(tmpdir(), 'mebular-replay-permanent-'));
  const local = new SidecarLocalLayer({
    root: join(home, 'memory-runtime'),
    ...(options.maxOutboxItems !== undefined ? { maxOutboxItems: options.maxOutboxItems } : {}),
    now: () => clock,
  });
  await local.init();
  const fake = await startFakeCapability({ now: () => clock });
  const client = new CapabilityClient({
    baseUrl: fake.baseUrl,
    token: 'cap-token',
    retries: 0,
    retryDelayMs: 0,
  });
  const service = new IngestService({
    config: defaultSidecarConfig(),
    local,
    client,
    identity: { cloudId: 'cl_test', profileId: 'default', hostId: 'h_test' },
    policy: defaultSidecarPolicy(),
    now: () => clock,
    ...(options.extractionTtlMs !== undefined ? { extractionTtlMs: options.extractionTtlMs } : {}),
  });
  await service.init();
  const harness: Harness = {
    home, local, fake, client, service,
    now: () => clock,
    advance: (ms = 2_000) => { clock += ms; },
  };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  jest.restoreAllMocks();
  for (const harness of harnesses.splice(0)) {
    harness.service.stop();
    await harness.fake.close();
    await rm(harness.home, { recursive: true, force: true });
  }
});

function success(item: any, id = `rec-${item.clientItemId}`) {
  return {
    clientItemId: item.clientItemId,
    status: 'created',
    id,
    type: 'fact',
    kind: item.kind,
    domain: item.domain,
  };
}

function failure(item: any, code: string, retryable: boolean) {
  return {
    clientItemId: item.clientItemId,
    status: 'failed',
    kind: item.kind,
    domain: item.domain,
    code,
    retryable,
  };
}

function addFakeNode(harness: Harness, item: any, id = `rec-${item.clientItemId}`): void {
  harness.fake.nodes.push({
    id,
    type: 'fact',
    kind: item.kind,
    domain: item.domain,
    ownerType: 'agent',
    ownerId: 'opencode',
    contentHash: `${id}-hash`,
    content: item.content,
    provenance: item.provenance,
  });
}

async function queueBatch(harness: Harness, labels: string[], requestId: string) {
  harness.fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
  const queued = await harness.service.ingest({
    requestId,
    agentId: 'opencode',
    threadId: `th_${requestId}`,
    extractor: 'host',
    chunks: [{ role: 'user', text: labels.join(' / '), messageId: `m_${requestId}` }],
    candidates: labels.map((label) => ({
      kind: 'observation', content: { content: label }, sourceMessageIds: [`m_${requestId}`],
    })),
  });
  harness.fake.setFailure(null);
  expect(queued.status).toBe(202);
  const item = (await harness.local.outbox.list()).find((entry) => entry.meta?.kind === 'record')!;
  const bodyItems = (item.body as any).items as any[];
  expect(bodyItems).toHaveLength(labels.length);
  return { queued, item, bodyItems };
}

function mockRecordResponses(
  harness: Harness,
  responses: Map<string, unknown | (() => unknown)>,
) {
  const original = harness.client.post.bind(harness.client);
  return jest.spyOn(harness.client, 'post').mockImplementation(async (
    endpoint: string,
    body: unknown,
    options?: { idempotencyKey?: string },
  ) => {
    const key = options?.idempotencyKey;
    const response = key ? responses.get(key) : undefined;
    if (endpoint === '/write' && response !== undefined) {
      return { data: typeof response === 'function' ? response() : response } as any;
    }
    return original(endpoint as any, body, options as any);
  });
}

function makeReplayer(harness: Harness, client = harness.client, local = harness.local, service = harness.service) {
  return new OutboxReplayer({
    outbox: local.outbox,
    client,
    now: harness.now,
    onSettled: (item, data) => service.applyReplayedOutbox(item, data),
    onComplete: (item, outcome) => service.finalizeReplayedOutbox(item, outcome),
  });
}

function expectedChild(item: OutboxItem, retryableItems: any[]) {
  const requestId = `req_${sha256Hex(`opencode\u0000${canonicalJson(retryableItems)}`).slice(0, 40)}`;
  return { requestId, id: `ob_${sha256Hex(requestId).slice(0, 40)}` };
}

describe('record replay permanent-mixed settlement', () => {
  it('all success：完整响应 settled，records/details 收口且 completed 才清 staging', async () => {
    const harness = await setup();
    const { queued, item, bodyItems } = await queueBatch(harness, ['all success A', 'all success B'], 'req_replay_all_success');
    for (const bodyItem of bodyItems) addFakeNode(harness, bodyItem);
    const post = mockRecordResponses(harness, new Map([[item.requestId, {
      results: bodyItems.map((bodyItem) => success(bodyItem)), created: 2, duplicates: 0, failed: 0, partial: false,
    }]]));

    const summary = await makeReplayer(harness).replayOnce();
    expect(summary).toMatchObject({ settled: 2, retried: 0, dead: 0, remaining: 0, errors: [] });
    const extraction = await harness.service.getExtraction(queued.data.extraction.id);
    expect(extraction).toMatchObject({ status: 'completed', records: expect.any(Array) });
    expect(extraction?.records).toHaveLength(2);
    expect(extraction?.detailIds).toHaveLength(1);
    expect(await harness.local.store.countStagingChunks()).toBe(0);
    expect(post).toHaveBeenCalledWith('/write', expect.anything(), expect.objectContaining({ idempotencyKey: item.requestId }));
  });

  it('all permanent：一次 replay dead，保留真实 code 与 failed 证据，不再无限 POST', async () => {
    const harness = await setup();
    const { queued, item, bodyItems } = await queueBatch(harness, ['permanent A', 'permanent B'], 'req_replay_all_permanent');
    const post = mockRecordResponses(harness, new Map([[item.requestId, {
      results: [
        failure(bodyItems[0], 'domain_write_forbidden', false),
        failure(bodyItems[1], 'validation_failed', false),
      ],
      created: 0, duplicates: 0, failed: 2, partial: true,
    }]]));

    const first = await makeReplayer(harness).replayOnce();
    expect(first).toMatchObject({ settled: 0, retried: 0, dead: 1, remaining: 0 });
    const dead = await harness.local.outbox.getDead(item.id);
    expect(dead).toMatchObject({
      requestId: item.requestId,
      error: 'domain_write_forbidden',
      lastFailure: { code: 'domain_write_forbidden', retryable: false, disposition: 'permanent' },
    });
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'failed', degraded: true });
    const stored = await harness.local.cache.get<any>(`extraction:v1:${queued.data.extraction.id}`);
    expect(stored.permanentFailures).toEqual(expect.arrayContaining([
      { code: 'domain_write_forbidden', retryable: false },
    ]));
    expect(await harness.local.store.countStagingChunks()).toBe(1);

    const second = await makeReplayer(harness).replayOnce();
    expect(second).toMatchObject({ settled: 0, dead: 0, retried: 0, remaining: 0 });
    expect(post).toHaveBeenCalledTimes(1);

    const [chunk] = await harness.local.store.listStagingChunks({ includeExpired: true });
    const ttl = Math.max(0, (chunk?.expiresAt ?? 0) - harness.now());
    harness.advance(ttl + 1);
    await harness.local.cleanup(harness.now());
    expect(await harness.local.store.countStagingChunks({ includeExpired: true })).toBe(0);
  });

  it('success+permanent：先持久化 records/details，再 dead 原项，extraction failed 且保留证据', async () => {
    const harness = await setup();
    const { queued, item, bodyItems } = await queueBatch(harness, ['mixed success', 'mixed permanent'], 'req_replay_success_permanent');
    addFakeNode(harness, bodyItems[0]);
    mockRecordResponses(harness, new Map([[item.requestId, {
      results: [success(bodyItems[0]), failure(bodyItems[1], 'content_hash_mismatch', false)],
      created: 1, duplicates: 0, failed: 1, partial: true,
    }]]));

    const summary = await makeReplayer(harness).replayOnce();
    expect(summary).toMatchObject({ dead: 1, retried: 0, remaining: 0 });
    const dead = await harness.local.outbox.getDead(item.id);
    expect(dead).toMatchObject({
      error: 'content_hash_mismatch',
      committed: {
        records: [expect.objectContaining({ clientItemId: bodyItems[0].clientItemId })],
        details: [expect.objectContaining({ kind: 'detail_record' })],
      },
    });
    const extraction = await harness.service.getExtraction(queued.data.extraction.id);
    expect(extraction).toMatchObject({ status: 'failed' });
    expect(extraction?.records.map((record) => record.id)).toEqual([`rec-${bodyItems[0].clientItemId}`]);
    expect(extraction?.detailIds).toHaveLength(1);
    expect(await harness.local.store.countStagingChunks()).toBe(1);
  });

  it('permanent+retryable：确定性 child 只含 retryable，继承证据/deadline，child 成功不升 completed', async () => {
    const harness = await setup({ maxOutboxItems: 1 });
    const { queued, item, bodyItems } = await queueBatch(harness, ['mixed permanent', 'mixed retry'], 'req_replay_permanent_retry');
    const childIdentity = expectedChild(item, [bodyItems[1]]);
    mockRecordResponses(harness, new Map([[item.requestId, {
      results: [failure(bodyItems[0], 'validation_failed', false), failure(bodyItems[1], 'timeout', true)],
      created: 0, duplicates: 0, failed: 2, partial: true,
    }]]));

    const first = await makeReplayer(harness).replayOnce();
    expect(first).toMatchObject({ dead: 1, retried: 0, remaining: 1 });
    const child = await harness.local.outbox.get(childIdentity.id);
    expect(child).toMatchObject({
      requestId: childIdentity.requestId,
      createdAt: item.createdAt + 1,
      expiresAt: item.expiresAt,
      body: { requestId: childIdentity.requestId, items: [{ clientItemId: bodyItems[1].clientItemId }] },
      meta: {
        extractionIds: item.meta?.extractionIds,
        stagingChunkIds: item.meta?.stagingChunkIds,
        evidence: item.meta?.evidence,
        domain: item.meta?.domain,
      },
    });
    expect(child?.body).not.toEqual(item.body);
    const childScope = child?.meta?.capabilityScope;
    expect(childScope).toMatchObject({
      v: 1, route: 'write', requestId: childIdentity.requestId,
      tokenId: harness.client.tokenId(),
      bodyHash: sha256Hex(canonicalJson(child?.body)),
    });
    expect(childScope?.scopeHash).toBe(sha256Hex(canonicalJson({
      v: 1, scope: 'capability-idempotency', tokenId: harness.client.tokenId(),
      route: 'write', key: childIdentity.requestId,
    })));
    expect(await harness.local.outbox.getDead(item.id)).toMatchObject({ error: 'validation_failed' });
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'failed' });

    const second = await makeReplayer(harness).replayOnce();
    expect(second).toMatchObject({ settled: 1, dead: 0, remaining: 0 });
    const extraction = await harness.service.getExtraction(queued.data.extraction.id);
    expect(extraction).toMatchObject({ status: 'failed', degraded: true });
    expect(extraction?.records.map((record) => record.clientItemId)).toContain(bodyItems[1].clientItemId);
    expect(extraction?.detailIds).toHaveLength(1);
    expect(await harness.local.store.countStagingChunks()).toBe(1);
  });

  it('success+permanent+retryable：committed 不丢、child 仅 retryable，最终仍 failed', async () => {
    const harness = await setup();
    const { queued, item, bodyItems } = await queueBatch(
      harness, ['three success', 'three permanent', 'three retry'], 'req_replay_three_way',
    );
    addFakeNode(harness, bodyItems[0]);
    const childIdentity = expectedChild(item, [bodyItems[2]]);
    mockRecordResponses(harness, new Map([[item.requestId, {
      results: [
        success(bodyItems[0]),
        failure(bodyItems[1], 'domain_write_forbidden', false),
        failure(bodyItems[2], 'capability_unavailable', true),
      ],
      created: 1, duplicates: 0, failed: 2, partial: true,
    }]]));

    const first = await makeReplayer(harness).replayOnce();
    expect(first).toMatchObject({ dead: 1, remaining: 1 });
    expect(await harness.local.outbox.getDead(item.id)).toMatchObject({
      error: 'domain_write_forbidden',
      committed: { records: [expect.objectContaining({ clientItemId: bodyItems[0].clientItemId })] },
    });
    expect((await harness.local.outbox.get(childIdentity.id))?.body).toMatchObject({
      items: [{ clientItemId: bodyItems[2].clientItemId }],
    });
    expect((await harness.service.getExtraction(queued.data.extraction.id))?.records.map((record) => record.clientItemId))
      .toEqual([bodyItems[0].clientItemId]);

    const second = await makeReplayer(harness).replayOnce();
    expect(second).toMatchObject({ settled: 1, remaining: 0 });
    const extraction = await harness.service.getExtraction(queued.data.extraction.id);
    expect(extraction?.status).toBe('failed');
    expect(extraction?.records.map((record) => record.clientItemId)).toEqual(expect.arrayContaining([
      bodyItems[0].clientItemId, bodyItems[2].clientItemId,
    ]));
    expect(extraction?.detailIds).toHaveLength(1);
    expect(await harness.local.store.countStagingChunks()).toBe(1);
  });

  it('missing/malformed/declaredFailed 不一致：全部保留原 requestId/原批 retry，不 split、不提前 dead', async () => {
    const harness = await setup();
    const { queued, item, bodyItems } = await queueBatch(harness, ['unknown A', 'unknown B'], 'req_replay_unknown_matrix');
    let response: unknown;
    mockRecordResponses(harness, new Map([[item.requestId, () => response]]));
    const malformedCases: Array<{ name: string; data: unknown }> = [
      { name: 'missing item', data: { results: [success(bodyItems[0])], created: 1, failed: 0 } },
      { name: 'duplicate clientItemId', data: { results: [success(bodyItems[0]), success(bodyItems[0], 'rec-duplicate')], created: 2, failed: 0 } },
      { name: 'domain mismatch', data: { results: [success(bodyItems[0]), { ...success(bodyItems[1]), domain: 'agent:other' }], created: 2, failed: 0 } },
      { name: 'success missing id', data: { results: [success(bodyItems[0]), { ...success(bodyItems[1]), id: undefined }], created: 2, failed: 0 } },
      { name: 'failed missing retryable', data: { results: [failure(bodyItems[0], 'validation_failed', false), { ...failure(bodyItems[1], 'timeout', true), retryable: undefined }], created: 0, failed: 2 } },
      { name: 'failed missing stable code', data: { results: [failure(bodyItems[0], 'validation_failed', false), { ...failure(bodyItems[1], 'timeout', true), code: '' }], created: 0, failed: 2 } },
      { name: 'declaredFailed mismatch', data: { results: [failure(bodyItems[0], 'validation_failed', false), failure(bodyItems[1], 'timeout', true)], created: 0, failed: 1 } },
      { name: 'non-object result', data: { results: [success(bodyItems[0]), null], created: 1, failed: 0 } },
    ];

    for (const testCase of malformedCases) {
      response = testCase.data;
      const summary = await makeReplayer(harness).replayOnce();
      expect(summary).toMatchObject({ settled: 0, retried: 1, dead: 0, remaining: 1 });
      const active = await harness.local.outbox.get(item.id);
      expect(active).toMatchObject({ requestId: item.requestId, body: item.body });
      expect((await harness.local.outbox.list()).map((entry) => entry.id)).toEqual([item.id]);
      expect(await harness.local.outbox.deadCount()).toBe(0);
      expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'pending' });
      harness.advance(61_000);
    }
  });

  it('readback unknown：即使 permanent+retryable 已识别也不 split，原 record 批保持 retry', async () => {
    const harness = await setup();
    const { queued, item, bodyItems } = await queueBatch(
      harness, ['readback success', 'readback permanent', 'readback retry'], 'req_replay_readback_unknown',
    );
    addFakeNode(harness, bodyItems[0]);
    mockRecordResponses(harness, new Map([[item.requestId, {
      results: [
        success(bodyItems[0]),
        failure(bodyItems[1], 'validation_failed', false),
        failure(bodyItems[2], 'timeout', true),
      ],
      created: 1, failed: 2, partial: true,
    }]]));
    jest.spyOn(harness.client, 'detailGet').mockRejectedValue(new CapabilityClientError(
      'capability_unavailable', 'readback unknown', { status: 0, retryable: true },
    ));

    const summary = await makeReplayer(harness).replayOnce();
    expect(summary).toMatchObject({ settled: 0, retried: 1, dead: 0, remaining: 2 });
    const active = await harness.local.outbox.list();
    expect(active.find((entry) => entry.id === item.id)).toMatchObject({ requestId: item.requestId, body: item.body });
    expect(active.filter((entry) => entry.meta?.kind === 'record')).toHaveLength(1);
    expect(await harness.local.outbox.deadCount()).toBe(0);
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'pending' });
  });

  it('Detail 重复/额外项或 declaredFailed 不一致均 unknown，record 原批不得 split/dead', async () => {
    for (const scenario of ['declared_mismatch', 'duplicate', 'extra'] as const) {
      const harness = await setup();
      const { queued, item, bodyItems } = await queueBatch(
        harness, [`detail ${scenario} success`, `detail ${scenario} permanent`, `detail ${scenario} retry`],
        `req_detail_malformed_${scenario}`,
      );
      addFakeNode(harness, bodyItems[0]);
      mockRecordResponses(harness, new Map([[item.requestId, {
        results: [
          success(bodyItems[0]),
          failure(bodyItems[1], 'validation_failed', false),
          failure(bodyItems[2], 'timeout', true),
        ],
        created: 1, failed: 2, partial: true,
      }]]));
      jest.spyOn(harness.client, 'detailWrite').mockImplementationOnce(async (body: any) => {
        const detail = body.items[0];
        const failed = {
          clientItemId: detail.clientItemId,
          status: 'failed', domain: detail.domain, detailKind: detail.detailKind,
          code: 'capability_unavailable', retryable: true,
        };
        const results = scenario === 'declared_mismatch'
          ? [failed]
          : scenario === 'duplicate'
            ? [failed, { ...failed }]
            : [failed, {
              ...failed, clientItemId: 'det_unexpected_extra', code: 'timeout', retryable: true,
            }];
        return {
          ok: true, requestId: body.requestId, capabilityVersion: 1, status: 200,
          degraded: false, warnings: [],
          data: {
            results, created: 0, duplicates: 0,
            failed: 2, partial: true,
          },
        } as any;
      });

      const summary = await makeReplayer(harness).replayOnce();
      expect(summary).toMatchObject({ settled: 0, retried: 1, dead: 0, remaining: 2 });
      const active = await harness.local.outbox.list();
      expect(active.find((entry) => entry.id === item.id)).toMatchObject({
        requestId: item.requestId, body: item.body,
      });
      expect(active.filter((entry) => entry.meta?.kind === 'record')).toHaveLength(1);
      expect(await harness.local.outbox.getDead(item.id)).toBeNull();
      expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'pending' });
    }
  });

  it('markCommitted false/throw：不 dead、不 split；恢复后 committed records/details 仍完整收口', async () => {
    for (const mode of ['false', 'throw'] as const) {
      const harness = await setup({ maxOutboxItems: 2 });
      const { queued, item, bodyItems } = await queueBatch(
        harness, [`commit ${mode} success`, `commit ${mode} permanent`], `req_commit_${mode}`,
      );
      addFakeNode(harness, bodyItems[0]);
      mockRecordResponses(harness, new Map([[item.requestId, {
        results: [success(bodyItems[0]), failure(bodyItems[1], 'validation_failed', false)], created: 1, failed: 1,
      }]]));
      const mark = jest.spyOn(harness.local.outbox, 'markCommitted');
      if (mode === 'false') mark.mockResolvedValueOnce(false);
      else mark.mockRejectedValueOnce(new Error('EIO'));

      const first = await makeReplayer(harness).replayOnce();
      expect(first).toMatchObject({ dead: 0, retried: 1, remaining: 1 });
      expect(await harness.local.outbox.get(item.id)).toMatchObject({ requestId: item.requestId, body: item.body });
      expect(await harness.local.outbox.getDead(item.id)).toBeNull();
      expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'pending' });
      mark.mockRestore();
      harness.advance();

      const second = await makeReplayer(harness).replayOnce();
      expect(second).toMatchObject({ dead: 1, remaining: 0 });
      const dead = await harness.local.outbox.getDead(item.id);
      expect(dead?.committed?.records?.[0]).toMatchObject({ clientItemId: bodyItems[0].clientItemId });
      expect(dead?.committed?.details).toHaveLength(1);
      const extraction = await harness.service.getExtraction(queued.data.extraction.id);
      expect(extraction).toMatchObject({ status: 'failed' });
      expect(extraction?.records.map((record) => record.clientItemId)).toEqual([bodyItems[0].clientItemId]);
      expect(extraction?.detailIds).toHaveLength(1);
    }
  });

  it('child 入队容量失败不 dead 原项；容量只排除原项，不排除其他活动项', async () => {
    const harness = await setup({ maxOutboxItems: 2 });
    const { item, bodyItems } = await queueBatch(harness, ['capacity permanent', 'capacity retry'], 'req_replay_child_full');
    await harness.local.outbox.enqueue({
      id: 'ob_capacity_other', requestId: 'req_capacity_other', endpoint: '/write', body: { items: [] },
    });
    await harness.local.outbox.recordAttempt('ob_capacity_other', { error: 'hold', retryDelayMs: 60_000 });
    jest.spyOn(harness.local.outbox, 'replaceWithRetryChild').mockRejectedValue(
      new LocalLayerError('outbox_full', 'outbox 无法容纳 retry child；原项保持活动'),
    );
    mockRecordResponses(harness, new Map([[item.requestId, {
      results: [failure(bodyItems[0], 'validation_failed', false), failure(bodyItems[1], 'timeout', true)],
      created: 0, failed: 2,
    }]]));

    const summary = await makeReplayer(harness).replayOnce();
    expect(summary).toMatchObject({ dead: 0, retried: 1, remaining: 2 });
    expect(summary.errors[0]).toMatchObject({ code: 'outbox_full', disposition: 'retryable' });
    expect(await harness.local.outbox.get(item.id)).toMatchObject({ requestId: item.requestId, body: item.body });
    expect(await harness.local.outbox.deadCount()).toBe(0);
    expect((await harness.local.outbox.list()).filter((entry) => entry.meta?.kind === 'record')).toHaveLength(1);
  });

  it('初次 permanent+retryable 也 permanent-first；后续 child success 不回升且证据到 TTL 前保留', async () => {
    const harness = await setup();
    jest.spyOn(harness.client, 'write').mockImplementationOnce(async (body: any) => ({
      ok: true,
      requestId: body.requestId,
      capabilityVersion: 1,
      status: 200,
      degraded: false,
      warnings: [],
      data: {
        results: [
          failure(body.items[0], 'validation_failed', false),
          failure(body.items[1], 'capability_unavailable', true),
        ],
        created: 0, duplicates: 0, failed: 2, partial: true,
      },
    }) as any);
    const requestId = 'req_initial_permanent_retry';
    const initial = await harness.service.ingest({
      requestId,
      agentId: 'opencode', threadId: 'th_initial_permanent_retry', extractor: 'host',
      chunks: [{ role: 'user', text: 'initial permanent retry', messageId: 'm_initial_permanent_retry' }],
      candidates: [
        { kind: 'observation', content: { content: 'initial permanent' }, sourceMessageIds: ['m_initial_permanent_retry'] },
        { kind: 'observation', content: { content: 'initial retry' }, sourceMessageIds: ['m_initial_permanent_retry'] },
      ],
    });
    expect(initial.status).toBe(202);
    expect(initial.data.extraction).toMatchObject({ status: 'failed', degraded: true });
    expect(await harness.local.outbox.stats()).toMatchObject({ items: 1 });
    expect(await harness.local.store.countStagingChunks()).toBe(1);
    const stored = await harness.local.cache.get<any>(`extraction:v1:${initial.data.extraction.id}`);
    expect(stored.permanentFailures).toEqual([{ code: 'validation_failed', retryable: false }]);

    const summary = await makeReplayer(harness).replayOnce();
    expect(summary).toMatchObject({ settled: 1, dead: 0, remaining: 0 });
    const extraction = await harness.service.getExtraction(initial.data.extraction.id);
    expect(extraction).toMatchObject({ status: 'failed', degraded: true });
    expect(extraction?.records.map((record) => record.clientItemId)).toEqual([
      expect.stringMatching(/^cand_/),
    ]);
    expect(await harness.local.store.countStagingChunks()).toBe(1);
  });
});

describe('P1 review: strict initial settle and terminal replay failures', () => {
  it('P1-1 初次 malformed 五类场景均原完整批次 pending，不披露 records/permanent', async () => {
    for (const scenario of ['failed_mismatch', 'duplicate', 'domain_mismatch', 'missing_retryable', 'extra'] as const) {
      const harness = await setup();
      let captured: any;
      jest.spyOn(harness.client, 'write').mockImplementationOnce(async (body: any) => {
        captured = body;
        const [first, second] = body.items;
        const successful = [success(first), success(second)];
        let results: unknown[];
        let declaredFailed = 0;
        if (scenario === 'failed_mismatch') {
          results = successful;
          declaredFailed = 1;
        } else if (scenario === 'duplicate') {
          results = [success(first), success(first, 'rec-duplicate')];
        } else if (scenario === 'domain_mismatch') {
          results = [success(first), { ...success(second), domain: 'agent:other' }];
        } else if (scenario === 'missing_retryable') {
          results = [success(first), { ...failure(second, 'timeout', true), retryable: undefined }];
          declaredFailed = 1;
        } else {
          results = [...successful, {
            clientItemId: 'cand_unexpected', status: 'created', id: 'rec-extra',
            kind: 'observation', domain: 'agent:opencode',
          }];
        }
        return {
          ok: true, requestId: body.requestId, capabilityVersion: 1, status: 200,
          degraded: false, warnings: [],
          data: { results, created: 2, duplicates: 0, failed: declaredFailed, partial: declaredFailed > 0 },
        } as any;
      });
      const result = await harness.service.ingest({
        requestId: `req_initial_malformed_${scenario}`,
        agentId: 'opencode', threadId: `th_initial_${scenario}`, extractor: 'host',
        chunks: [{ role: 'user', text: `initial ${scenario}`, messageId: `m_${scenario}` }],
        candidates: [
          { kind: 'observation', content: { content: `${scenario} A` }, sourceMessageIds: [`m_${scenario}`] },
          { kind: 'observation', content: { content: `${scenario} B` }, sourceMessageIds: [`m_${scenario}`] },
        ],
      });

      expect(result.status).toBe(202);
      expect(result.data.records).toEqual([]);
      expect(result.data.extraction.status).toBe('pending');
      expect(result.data.warnings).toContain('candidate_write_result_malformed');
      expect(result.data.warnings).not.toContain('candidate_write_result_inconsistent');
      const active = await harness.local.outbox.list();
      expect(active).toHaveLength(1);
      expect(active[0]).toMatchObject({ requestId: captured.requestId });
      expect((active[0]!.body as any).items).toEqual(captured.items);
      const stored = await harness.local.cache.get<any>(`extraction:v1:${result.data.extraction.id}`);
      expect(stored.records).toEqual([]);
      expect(stored.permanentFailures).toBeUndefined();
      expect(stored.warnings).not.toContain('candidate_write_result_inconsistent');
    }
  });

  it('P1-4 初次 retry child 入队失败明确 503，不退化全批且保留已知 records/permanentFailures', async () => {
    const harness = await setup();
    jest.spyOn(harness.client, 'write').mockImplementationOnce(async (body: any) => ({
      ok: true, requestId: body.requestId, capabilityVersion: 1, status: 200,
      degraded: false, warnings: [],
      data: {
        results: [
          success(body.items[0]),
          failure(body.items[1], 'validation_failed', false),
          failure(body.items[2], 'capability_unavailable', true),
        ],
        created: 1, duplicates: 0, failed: 2, partial: true,
      },
    }) as any);
    const enqueue = jest.spyOn(harness.local.outbox, 'enqueue').mockRejectedValue(
      new LocalLayerError('outbox_full', 'forced child enqueue failure'),
    );

    await expect(harness.service.ingest({
      requestId: 'req_initial_child_enqueue_failure',
      agentId: 'opencode', threadId: 'th_initial_child_enqueue_failure', extractor: 'host',
      chunks: [{ role: 'user', text: 'initial child enqueue failure', messageId: 'm_initial_child_full' }],
      candidates: [
        { kind: 'observation', content: { content: 'initial child success' }, sourceMessageIds: ['m_initial_child_full'] },
        { kind: 'observation', content: { content: 'initial child permanent' }, sourceMessageIds: ['m_initial_child_full'] },
        { kind: 'observation', content: { content: 'initial child retry' }, sourceMessageIds: ['m_initial_child_full'] },
      ],
    })).rejects.toMatchObject({ code: 'outbox_full', status: 503, retryable: true });

    expect(enqueue).toHaveBeenCalledTimes(1);
    const attempted = enqueue.mock.calls[0]![0];
    expect((attempted.body as any).items).toHaveLength(1);
    expect((attempted.body as any).items[0].content.content).toBe('initial child retry');
    expect(await harness.local.outbox.stats()).toMatchObject({ items: 0 });
    const extractions = await harness.local.cache.list<any>('extraction:v1:');
    expect(extractions).toHaveLength(1);
    expect(extractions[0]!.value).toMatchObject({
      status: 'failed',
      records: [expect.objectContaining({ id: expect.stringMatching(/^rec-cand_/) })],
      permanentFailures: [{ code: 'validation_failed', retryable: false }],
    });
    expect(extractions[0]!.value.warnings).toContain('retry_child_enqueue_failed');
    expect(await harness.local.store.countStagingChunks()).toBe(1);
  });

  it('P1-2 record 全 success + Detail permanent：一次 dead、真实 code 入诊断、第二次不再 POST', async () => {
    const harness = await setup();
    const { queued, item, bodyItems } = await queueBatch(harness, ['detail permanent only'], 'req_detail_permanent_dead');
    addFakeNode(harness, bodyItems[0]);
    const post = mockRecordResponses(harness, new Map([[item.requestId, {
      results: [success(bodyItems[0])], created: 1, duplicates: 0, failed: 0, partial: false,
    }]]));
    jest.spyOn(harness.client, 'detailWrite').mockImplementationOnce(async (body: any) => ({
      ok: true, requestId: body.requestId, capabilityVersion: 1, status: 200,
      degraded: false, warnings: [],
      data: {
        results: body.items.map((entry: any) => ({
          clientItemId: entry.clientItemId, status: 'failed', domain: entry.domain,
          detailKind: entry.detailKind, code: 'validation_failed', retryable: false,
        })),
        created: 0, duplicates: 0, failed: body.items.length, partial: true,
      },
    }) as any);

    const first = await makeReplayer(harness).replayOnce();
    expect(first).toMatchObject({ dead: 1, retried: 0, remaining: 0 });
    expect(first.errors[0]).toMatchObject({ code: 'validation_failed', disposition: 'permanent' });
    expect(await harness.local.outbox.getDead(item.id)).toMatchObject({
      error: 'validation_failed',
      detailFailures: [{ code: 'validation_failed', retryable: false }],
      committed: { records: [expect.objectContaining({ clientItemId: bodyItems[0].clientItemId })] },
    });
    const stored = await harness.local.cache.get<any>(`extraction:v1:${queued.data.extraction.id}`);
    expect(stored).toMatchObject({
      status: 'failed', detailFailures: [{ code: 'validation_failed', retryable: false }],
    });
    expect(await harness.local.store.countStagingChunks()).toBe(1);

    const second = await makeReplayer(harness).replayOnce();
    expect(second).toMatchObject({ settled: 0, dead: 0, retried: 0, remaining: 0 });
    expect(post).toHaveBeenCalledTimes(1);
    expect(await harness.local.outbox.deadCount()).toBe(1);
  });

  it('P1-2 record success+retryable + Detail permanent：先 child 后 parent dead，child 成功仍 failed', async () => {
    const harness = await setup();
    const { queued, item, bodyItems } = await queueBatch(
      harness, ['detail permanent success', 'detail permanent retry'], 'req_detail_permanent_mixed',
    );
    addFakeNode(harness, bodyItems[0]);
    const childIdentity = expectedChild(item, [bodyItems[1]]);
    const post = mockRecordResponses(harness, new Map([[item.requestId, {
      results: [success(bodyItems[0]), failure(bodyItems[1], 'timeout', true)],
      created: 1, duplicates: 0, failed: 1, partial: true,
    }]]));
    jest.spyOn(harness.client, 'detailWrite').mockImplementationOnce(async (body: any) => ({
      ok: true, requestId: body.requestId, capabilityVersion: 1, status: 200,
      degraded: false, warnings: [],
      data: {
        results: body.items.map((entry: any) => ({
          clientItemId: entry.clientItemId, status: 'failed', domain: entry.domain,
          detailKind: entry.detailKind, code: 'detail_association_mismatch', retryable: false,
        })),
        created: 0, duplicates: 0, failed: body.items.length, partial: true,
      },
    }) as any);

    const first = await makeReplayer(harness).replayOnce();
    expect(first).toMatchObject({ dead: 1, retried: 0, remaining: 1 });
    expect(await harness.local.outbox.getDead(item.id)).toMatchObject({
      error: 'detail_association_mismatch',
      detailFailures: [{ code: 'detail_association_mismatch', retryable: false }],
    });
    expect(await harness.local.outbox.get(childIdentity.id)).toMatchObject({
      body: { items: [{ clientItemId: bodyItems[1].clientItemId }] },
    });
    expect(post.mock.calls.filter((call) => call[2]?.idempotencyKey === item.requestId)).toHaveLength(1);

    const second = await makeReplayer(harness).replayOnce();
    expect(second).toMatchObject({ settled: 1, dead: 0, remaining: 0 });
    expect(post.mock.calls.filter((call) => call[2]?.idempotencyKey === item.requestId)).toHaveLength(1);
    const stored = await harness.local.cache.get<any>(`extraction:v1:${queued.data.extraction.id}`);
    expect(stored).toMatchObject({
      status: 'failed', detailFailures: [{ code: 'detail_association_mismatch', retryable: false }],
    });
    expect(stored.records.map((record: any) => record.clientItemId)).toEqual(expect.arrayContaining([
      bodyItems[0].clientItemId, bodyItems[1].clientItemId,
    ]));
    expect(await harness.local.store.countStagingChunks()).toBe(1);

    const third = await makeReplayer(harness).replayOnce();
    expect(third).toMatchObject({ settled: 0, dead: 0, retried: 0, remaining: 0 });
    expect(post.mock.calls.filter((call) => call[2]?.idempotencyKey === item.requestId)).toHaveLength(1);
    expect(await harness.local.outbox.deadCount()).toBe(1);
  });

  it('P1-3 同 parent dead child 使 parent 以 retry_child_dead 终止，不覆盖 child、不再 POST', async () => {
    const harness = await setup();
    const { queued, item, bodyItems } = await queueBatch(harness, ['dead child permanent', 'dead child retry'], 'req_retry_child_dead');
    const childIdentity = expectedChild(item, [bodyItems[1]]);
    await writeFile(join(harness.local.outbox.deadRoot, `${childIdentity.id}.json`), JSON.stringify({
      ...childIdentity,
      version: 1,
      endpoint: item.endpoint,
      method: item.method,
      body: { ...(item.body as any), requestId: childIdentity.requestId, items: [bodyItems[1]] },
      createdAt: item.createdAt + 1,
      expiresAt: item.expiresAt,
      attempts: 0,
      lastAttemptAt: null,
      lastError: null,
      lineageRootId: item.lineageRootId ?? item.id,
      generation: item.generation ?? 0,
      splitDepth: (item.splitDepth ?? 0) + 1,
      parentId: item.id,
      state: 'dead',
      error: 'retention_expired',
      deadAt: harness.now(),
      meta: { ...item.meta, replacementOf: item.id },
    }), { mode: 0o600 });
    const post = mockRecordResponses(harness, new Map([[item.requestId, {
      results: [failure(bodyItems[0], 'validation_failed', false), failure(bodyItems[1], 'timeout', true)],
      created: 0, failed: 2, partial: true,
    }]]));

    const first = await makeReplayer(harness).replayOnce();
    expect(first).toMatchObject({ dead: 1, retried: 0, remaining: 0 });
    expect(first.errors[0]).toMatchObject({ code: 'retry_child_dead', disposition: 'permanent' });
    expect(await harness.local.outbox.get(item.id)).toBeNull();
    expect(await harness.local.outbox.getDead(item.id)).toMatchObject({
      error: 'retry_child_dead',
      lastFailure: { code: 'retry_child_dead', details: { replacementCause: 'validation_failed' } },
    });
    expect(await harness.local.outbox.getDead(childIdentity.id)).toMatchObject({
      error: 'retention_expired', meta: { replacementOf: item.id },
    });
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'failed' });
    expect(await harness.local.store.countStagingChunks()).toBe(1);

    const second = await makeReplayer(harness).replayOnce();
    expect(second).toMatchObject({ dead: 0, retried: 0, remaining: 0 });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('P1-3 replacement 冲突独立计三次，不消费此前 malformed retry；无关 child 保持原样', async () => {
    const harness = await setup();
    const { item, bodyItems } = await queueBatch(harness, ['conflict permanent', 'conflict retry'], 'req_replacement_conflict');
    const childIdentity = expectedChild(item, [bodyItems[1]]);
    await harness.local.outbox.enqueue({
      ...childIdentity,
      endpoint: item.endpoint,
      body: { ...(item.body as any), requestId: childIdentity.requestId, items: [bodyItems[1]] },
      createdAt: item.createdAt,
      expiresAt: item.expiresAt,
      meta: { ...item.meta, extractionIds: ['ext_unrelated'], replacementOf: 'ob_unrelated_parent' },
    });
    await harness.local.outbox.recordAttempt(childIdentity.id, { error: 'hold', retryDelayMs: 1_000_000 });
    let parentResponse: unknown = { results: [], created: 0, failed: 0, partial: false };
    const post = mockRecordResponses(harness, new Map([[item.requestId, () => parentResponse]]));
    const replayer = makeReplayer(harness);

    // 两个普通 malformed retry 不得消耗 replacement-conflict 专属预算。
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect(await replayer.replayOnce()).toMatchObject({ dead: 0, retried: 1, remaining: 2 });
      const active = await harness.local.outbox.get(item.id);
      expect(active?.attempts).toBe(attempt + 1);
      expect(active?.replacementConflictAttempts).toBeUndefined();
      harness.advance(61_000);
    }
    parentResponse = {
      results: [failure(bodyItems[0], 'validation_failed', false), failure(bodyItems[1], 'timeout', true)],
      created: 0, failed: 2, partial: true,
    };
    for (let conflict = 0; conflict < 2; conflict += 1) {
      // C1：partial 结果留下 possibleCommit 粘滞闩；body-change replacement 必须
      // 先经过 C2/人工 resolve 才允许。这里模拟人工 not-committed 放行，继续验证
      // replacement-conflict 预算本身。
      await harness.local.outbox.resolveAmbiguousNotCommitted(item.id, { now: harness.now() });
      expect(await replayer.replayOnce()).toMatchObject({ dead: 0, retried: 1, remaining: 2 });
      expect(await harness.local.outbox.get(item.id)).toMatchObject({
        replacementConflictAttempts: conflict + 1,
      });
      harness.advance(61_000);
    }
    await harness.local.outbox.resolveAmbiguousNotCommitted(item.id, { now: harness.now() });
    expect(await replayer.replayOnce()).toMatchObject({ dead: 1, retried: 0, remaining: 1 });
    expect(await harness.local.outbox.getDead(item.id)).toMatchObject({
      error: 'replacement_conflict',
      lastFailure: { code: 'replacement_conflict', retryable: false, disposition: 'permanent' },
    });
    expect(await harness.local.outbox.get(childIdentity.id)).toMatchObject({
      meta: { replacementOf: 'ob_unrelated_parent' },
      body: { items: [{ clientItemId: bodyItems[1].clientItemId }] },
    });
    const parentPosts = post.mock.calls.filter((call) => call[2]?.idempotencyKey === item.requestId);
    expect(parentPosts).toHaveLength(5);
    await replayer.replayOnce();
    expect(post.mock.calls.filter((call) => call[2]?.idempotencyKey === item.requestId)).toHaveLength(5);
  });

  it('残留：/detail replay 的 committed 持久化 false 只能 retry，恢复后才 settled/清理', async () => {
    const harness = await setup();
    harness.fake.setDetailFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const queued = await harness.service.ingest({
      requestId: 'req_detail_commit_persistence',
      agentId: 'opencode', threadId: 'th_detail_commit_persistence', extractor: 'host',
      chunks: [{ role: 'user', text: 'detail commit persistence', messageId: 'm_detail_commit_persistence' }],
      candidates: [{
        kind: 'observation', content: { content: 'detail commit persistence' },
        sourceMessageIds: ['m_detail_commit_persistence'],
      }],
    });
    harness.fake.setDetailFailure(null);
    const item = (await harness.local.outbox.list()).find((entry) => entry.endpoint === '/detail')!;
    const mark = jest.spyOn(harness.local.outbox, 'markCommitted').mockResolvedValueOnce(false);

    const first = await makeReplayer(harness).replayOnce();
    expect(first).toMatchObject({ settled: 0, retried: 1, dead: 0, remaining: 1 });
    expect(await harness.local.outbox.get(item.id)).not.toBeNull();
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'pending' });
    expect(await harness.local.store.countStagingChunks()).toBe(1);
    mark.mockRestore();
    harness.advance();

    const second = await makeReplayer(harness).replayOnce();
    expect(second).toMatchObject({ settled: 1, retried: 0, remaining: 0 });
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'completed' });
    expect(await harness.local.store.countStagingChunks()).toBe(0);
  });

  it('残留：settled record finalize 失败或 lease 失效时不得提前清 staging', async () => {
    const harness = await setup();
    const { queued, item, bodyItems } = await queueBatch(harness, ['settled finalize guard'], 'req_settled_finalize_guard');
    addFakeNode(harness, bodyItems[0]);
    mockRecordResponses(harness, new Map([[item.requestId, {
      results: [success(bodyItems[0])], created: 1, duplicates: 0, failed: 0, partial: false,
    }]]));
    const cacheSet = jest.spyOn(harness.local.cache, 'set').mockRejectedValueOnce(new Error('EIO'));

    const summary = await makeReplayer(harness).replayOnce();
    expect(summary).toMatchObject({ settled: 1, dead: 0, remaining: 0 });
    expect(await harness.local.store.countStagingChunks()).toBe(1);
    expect(await harness.local.outbox.listNeedsFinalize()).toHaveLength(1);
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'pending' });

    cacheSet.mockRestore();
    await harness.service.reconcileReplayFinalizations();
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'completed' });
    expect(await harness.local.outbox.listNeedsFinalize()).toHaveLength(0);
    expect(await harness.local.store.countStagingChunks()).toBe(1);
  });
});

type DetailUnknownScenario = 'extra' | 'duplicate' | 'failed_mismatch' | 'unknown_permanent';

/** 先让 fake capability 真实写 Detail，再只篡改响应，隔离完整响应校验与 readback。 */
function mockUnknownDetailResponse(harness: Harness, scenario: DetailUnknownScenario) {
  const original = harness.client.detailWrite.bind(harness.client);
  return jest.spyOn(harness.client, 'detailWrite').mockImplementationOnce(async (body: any, options: any) => {
    const response = await original(body, options);
    const originalResults = [...response.data.results] as any[];
    const results: any[] = [...originalResults];
    let failed = 0;
    if (scenario === 'extra') {
      results.push({ ...originalResults[0], clientItemId: 'det_unknown_extra' });
    } else if (scenario === 'duplicate') {
      results.splice(0, results.length, originalResults[0], originalResults[0]);
    } else if (scenario === 'failed_mismatch') {
      failed = 1;
    } else {
      const last = body.items[body.items.length - 1];
      results[results.length - 1] = {
        clientItemId: last.clientItemId,
        status: 'failed', domain: last.domain, detailKind: last.detailKind,
        code: 'validation_failed', retryable: false,
      };
      // 一个逐项 failure 却声明两个：permanent 结果也处于 unknown 批中。
      failed = 2;
    }
    return {
      ...response,
      data: { ...response.data, results, failed, partial: scenario === 'unknown_permanent' },
    } as any;
  });
}

async function expectUnknownDetailRetry(
  harness: Harness,
  extractionId: string,
  detailWrite: ReturnType<typeof mockUnknownDetailResponse>,
  stagingCount: number,
) {
  const stored = await harness.local.cache.get<any>(`extraction:v1:${extractionId}`);
  expect(stored).toMatchObject({ status: 'pending' });
  expect(stored.detailFailures ?? []).toEqual([]);
  expect(stored.warnings).not.toContain('detail_write_failed:validation_failed');
  const expectedItems = (detailWrite.mock.calls[0]![0] as any).items;
  const detailItems = (await harness.local.outbox.list()).filter((entry) => entry.endpoint === '/detail');
  expect(detailItems).toHaveLength(1);
  expect((detailItems[0]!.body as any).items).toEqual(expectedItems);
  expect(await harness.local.store.countStagingChunks()).toBe(stagingCount);
  expect(await harness.local.outbox.deadCount()).toBe(0);
}

async function seedLegacyDetailCache(harness: Harness, extractionId: string) {
  const key = `extraction:v1:${extractionId}`;
  const stored = await harness.local.cache.get<any>(key);
  stored.warnings = [...stored.warnings, 'detail_write_failed:validation_failed'];
  stored.detailFailures = [{ code: 'validation_failed', retryable: false }];
  await harness.local.cache.set(key, stored, {
    ttlMs: Math.max(1, stored.expiresAt - harness.now()),
  });
}

describe('P1-2 Detail unknown 必须整批 retry 且不作 permanent 判定', () => {
  const scenarios: DetailUnknownScenario[] = ['extra', 'duplicate', 'failed_mismatch', 'unknown_permanent'];

  it('initial ingest：all-success extra/duplicate/failed 不一致及 unknown+permanent 均 pending', async () => {
    for (const scenario of scenarios) {
      const harness = await setup();
      const detailWrite = mockUnknownDetailResponse(harness, scenario);
      const result = await harness.service.ingest({
        requestId: `req_initial_detail_unknown_${scenario}`,
        agentId: 'opencode', threadId: `th_initial_detail_unknown_${scenario}`, extractor: 'host',
        chunks: [
          { role: 'user', text: `${scenario} detail A`, messageId: `m_${scenario}_a` },
          { role: 'user', text: `${scenario} detail B`, messageId: `m_${scenario}_b` },
        ],
        candidates: [
          { kind: 'observation', content: { content: `${scenario} detail A` }, sourceMessageIds: [`m_${scenario}_a`] },
          { kind: 'observation', content: { content: `${scenario} detail B` }, sourceMessageIds: [`m_${scenario}_b`] },
        ],
      });
      expect(result.status).toBe(202);
      expect(result.data.extraction.status).toBe('pending');
      expect(result.data.queued).toBe(true);
      await expectUnknownDetailRetry(harness, result.data.extraction.id, detailWrite, 2);
    }
  });

  it('host completeExtraction：相同 unknown 矩阵不 completed/failed，原 Detail 全批可重试', async () => {
    for (const scenario of scenarios) {
      const harness = await setup();
      const pending = await harness.service.ingest({
        requestId: `req_host_detail_unknown_${scenario}`,
        agentId: 'opencode', threadId: `th_host_detail_unknown_${scenario}`, extractor: 'host',
        chunks: [
          { role: 'user', text: `${scenario} host A`, messageId: `m_host_${scenario}_a` },
          { role: 'user', text: `${scenario} host B`, messageId: `m_host_${scenario}_b` },
        ],
      });
      expect(pending.data.extraction.status).toBe('pending');
      const detailWrite = mockUnknownDetailResponse(harness, scenario);
      const completed = await harness.service.completeExtraction(pending.data.extraction.id, [
        { kind: 'observation', content: { content: `${scenario} host A` }, sourceMessageIds: [`m_host_${scenario}_a`] },
        { kind: 'observation', content: { content: `${scenario} host B` }, sourceMessageIds: [`m_host_${scenario}_b`] },
      ]);
      expect(completed.queued).toBe(true);
      expect(completed.extraction.status).toBe('pending');
      await expectUnknownDetailRetry(harness, pending.data.extraction.id, detailWrite, 2);
    }
  });

  it('record replay：unknown+permanent 不 dead/split，failures 不落 permanent 诊断', async () => {
    for (const scenario of scenarios) {
      const harness = await setup();
      const { queued, item } = await queueBatch(
        harness, [`${scenario} replay A`, `${scenario} replay B`], `req_replay_detail_unknown_${scenario}`,
      );
      const detailWrite = mockUnknownDetailResponse(harness, scenario);
      const summary = await makeReplayer(harness).replayOnce();
      expect(summary).toMatchObject({ settled: 0, retried: 1, dead: 0, remaining: 2 });
      expect(await harness.local.outbox.get(item.id)).toMatchObject({ requestId: item.requestId });
      expect((await harness.local.outbox.get(item.id))?.detailFailures).toBeUndefined();
      expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'pending' });
      await expectUnknownDetailRetry(harness, queued.data.extraction.id, detailWrite, 1);
    }
  });
});

describe('/detail replay finalize 与 staging 清理门闩', () => {
  async function queueDetail(harness: Harness, label: string) {
    harness.fake.setDetailFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const queued = await harness.service.ingest({
      requestId: `req_${label}`,
      agentId: 'opencode', threadId: `th_${label}`, extractor: 'host',
      chunks: [{ role: 'user', text: label, messageId: `m_${label}` }],
      candidates: [{ kind: 'observation', content: { content: label }, sourceMessageIds: [`m_${label}`] }],
    });
    harness.fake.setDetailFailure(null);
    const item = (await harness.local.outbox.list()).find((entry) => entry.endpoint === '/detail')!;
    return { queued, item };
  }

  it('finalize false：/detail 虽 settled 也保留 staging，恢复收口后仍不提前删除', async () => {
    const harness = await setup();
    const { queued } = await queueDetail(harness, 'detail_finalize_false');
    const cacheSet = jest.spyOn(harness.local.cache, 'set').mockRejectedValueOnce(new Error('EIO'));

    const summary = await makeReplayer(harness).replayOnce();
    expect(summary).toMatchObject({ settled: 1, dead: 0, remaining: 0 });
    expect(await harness.local.store.countStagingChunks()).toBe(1);
    expect(await harness.local.outbox.listNeedsFinalize()).toHaveLength(1);
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'pending' });

    cacheSet.mockRestore();
    await harness.service.reconcileReplayFinalizations();
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'completed' });
    expect(await harness.local.store.countStagingChunks()).toBe(1);
  });

  it('owner mismatch：即使 finalize 返回成功也无权清理 staging', async () => {
    const harness = await setup();
    await queueDetail(harness, 'detail_owner_mismatch');
    jest.spyOn(harness.service, 'finalizeReplayedOutbox').mockResolvedValue(true);
    const originalGet = harness.local.outbox.get.bind(harness.local.outbox);
    jest.spyOn(harness.local.outbox, 'get').mockImplementation(async (id: string) => {
      const current = await originalGet(id);
      return current ? { ...current, replayLeaseOwner: 'ob_other_owner' } : null;
    });

    const summary = await makeReplayer(harness).replayOnce();
    expect(summary).toMatchObject({ settled: 1, dead: 0, remaining: 0 });
    expect(await harness.local.store.countStagingChunks()).toBe(1);
  });

  it('direct /detail extra/duplicate/domain/failed 不一致：不回读、不 settled、原批 retry', async () => {
    for (const scenario of ['extra', 'duplicate', 'domain_mismatch', 'failed_mismatch'] as const) {
      const harness = await setup();
      const { queued, item } = await queueDetail(harness, `direct_detail_${scenario}`);
      const requestItems = (item.body as any).items as any[];
      const successful: any[] = requestItems.map((entry, index) => ({
        clientItemId: entry.clientItemId,
        status: 'created', id: `detail-direct-${index}`, domain: entry.domain,
        detailKind: entry.detailKind,
      }));
      let results: any[] = [...successful];
      if (scenario === 'extra') {
        results.push({ ...successful[0], clientItemId: 'det_direct_extra' });
      } else if (scenario === 'duplicate') {
        results = [successful[0], successful[0]];
      } else if (scenario === 'domain_mismatch') {
        results[0] = { ...successful[0], domain: 'agent:other' };
      }
      const data = { results, created: results.length, duplicates: 0, failed: scenario === 'failed_mismatch' ? 1 : 0 };
      const originalPost = harness.client.post.bind(harness.client);
      const post = jest.spyOn(harness.client, 'post').mockImplementation(async (
        endpoint: string, body: unknown, options?: { idempotencyKey?: string },
      ) => {
        if (endpoint === '/detail' && options?.idempotencyKey === item.requestId) return { data } as any;
        return originalPost(endpoint as any, body, options as any);
      });
      const detailGet = jest.spyOn(harness.client, 'detailGet');

      const summary = await makeReplayer(harness).replayOnce();
      expect(summary).toMatchObject({ settled: 0, retried: 1, dead: 0, remaining: 1 });
      expect(detailGet).not.toHaveBeenCalled();
      expect(await harness.local.outbox.get(item.id)).toMatchObject({
        requestId: item.requestId, body: item.body, detailUnknown: true,
      });
      expect(await harness.local.outbox.deadCount()).toBe(0);
      expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'pending' });
      expect(await harness.local.store.countStagingChunks()).toBe(1);
      expect(post).toHaveBeenCalledTimes(1);
    }
  });

  it('direct /detail unknown 后 valid attempt 清除旧标记，正常 completed 并清理 staging', async () => {
    const harness = await setup();
    const { queued, item } = await queueDetail(harness, 'direct_detail_unknown_recovery');
    await seedLegacyDetailCache(harness, queued.data.extraction.id);
    await harness.local.outbox.markCommitted(item.id, {}, {
      detailFailures: [{ code: 'detail_confirmation_failed', retryable: false }],
    });
    const requestItems = (item.body as any).items as any[];
    const malformed = {
      results: requestItems.map((entry, index) => ({
        clientItemId: entry.clientItemId, status: 'created', id: `detail-recovery-${index}`,
        domain: entry.domain, detailKind: entry.detailKind,
      })),
      created: requestItems.length, duplicates: 0, failed: 1,
    };
    const post = jest.spyOn(harness.client, 'post').mockImplementationOnce(async () => ({ data: malformed }) as any);

    const first = await makeReplayer(harness).replayOnce();
    expect(first).toMatchObject({ settled: 0, retried: 1, remaining: 1 });
    expect(await harness.local.outbox.get(item.id)).toMatchObject({
      detailUnknown: true,
      detailFailures: [{ code: 'detail_confirmation_failed', retryable: false }],
    });
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'pending' });
    expect(await harness.local.store.countStagingChunks()).toBe(1);
    post.mockRestore();
    harness.advance();
    const originalMark = harness.local.outbox.markCommitted.bind(harness.local.outbox);
    let validItem: OutboxItem | null = null;
    jest.spyOn(harness.local.outbox, 'markCommitted').mockImplementation(async (id, committed, options) => {
      const result = await originalMark(id, committed, options);
      if (options?.detailUnknown === false) validItem = await harness.local.outbox.get(id);
      return result;
    });

    const second = await makeReplayer(harness).replayOnce();
    expect(second).toMatchObject({ settled: 1, retried: 0, dead: 0, remaining: 0 });
    expect(validItem).toMatchObject({ detailUnknown: false, detailFailures: [] });
    expect(await harness.local.outbox.get(item.id)).toBeNull();
    const recovered = await harness.local.cache.get<any>(`extraction:v1:${queued.data.extraction.id}`);
    expect(recovered).toMatchObject({ status: 'completed' });
    expect(recovered.detailFailures ?? []).toEqual([]);
    expect(recovered.warnings).not.toContain('detail_write_failed:validation_failed');
    expect(await harness.local.store.countStagingChunks()).toBe(0);
  });

  it('direct /detail unknown 到 deadline/cleanup 后 dead 优先，extraction 必须 failed', async () => {
    const harness = await setup({ extractionTtlMs: 40 * 24 * 60 * 60 * 1000 });
    const { queued, item } = await queueDetail(harness, 'direct_detail_unknown_deadline');
    const requestItems = (item.body as any).items as any[];
    jest.spyOn(harness.client, 'post').mockImplementationOnce(async () => ({
      data: {
        results: requestItems.map((entry, index) => ({
          clientItemId: entry.clientItemId, status: 'created', id: `detail-deadline-${index}`,
          domain: entry.domain, detailKind: entry.detailKind,
        })),
        created: requestItems.length, duplicates: 0, failed: 1,
      },
    }) as any);
    expect(await makeReplayer(harness).replayOnce()).toMatchObject({ retried: 1, remaining: 1 });
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'pending' });

    harness.advance(Math.max(1, (item.expiresAt ?? harness.now()) - harness.now() + 1));
    await harness.local.cleanup(harness.now());
    expect(await harness.local.outbox.get(item.id)).toBeNull();
    expect(await harness.local.outbox.getDead(item.id)).toMatchObject({ error: 'retention_expired' });
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'failed' });
  });

  it('confirmDetail permanent readback 不写 unknown，replayer dead 后 extraction failed', async () => {
    const harness = await setup();
    const { queued, item } = await queueDetail(harness, 'direct_detail_permanent_readback');
    const requestItems = (item.body as any).items as any[];
    jest.spyOn(harness.client, 'post').mockImplementationOnce(async () => ({
      data: {
        results: requestItems.map((entry, index) => ({
          clientItemId: entry.clientItemId, status: 'created', id: `detail-readback-permanent-${index}`,
          domain: entry.domain, detailKind: entry.detailKind,
        })),
        created: requestItems.length, duplicates: 0, failed: 0, partial: false,
      },
    }) as any);
    jest.spyOn(harness.client, 'detailGet').mockRejectedValue(new CapabilityClientError(
      'detail_association_mismatch', 'permanent readback mismatch', { status: 409, retryable: false },
    ));

    const summary = await makeReplayer(harness).replayOnce();
    expect(summary).toMatchObject({ settled: 0, retried: 0, dead: 1, remaining: 0 });
    expect(await harness.local.outbox.getDead(item.id)).toMatchObject({
      error: 'detail_association_mismatch', detailUnknown: false,
      detailFailures: [{ code: 'detail_association_mismatch', retryable: false }],
    });
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'failed' });
    expect(await harness.local.store.countStagingChunks()).toBe(1);
  });

  it('direct /detail 显式 permanent failure：保留真实 code dead，不再 POST，staging 保留', async () => {
    const harness = await setup();
    const { queued, item } = await queueDetail(harness, 'direct_detail_permanent');
    const requestItems = (item.body as any).items as any[];
    const data = {
      results: requestItems.map((entry) => ({
        clientItemId: entry.clientItemId, status: 'failed', domain: entry.domain,
        detailKind: entry.detailKind, code: 'validation_failed', retryable: false,
      })),
      created: 0, duplicates: 0, failed: requestItems.length, partial: true,
    };
    const originalPost = harness.client.post.bind(harness.client);
    const post = jest.spyOn(harness.client, 'post').mockImplementation(async (
      endpoint: string, body: unknown, options?: { idempotencyKey?: string },
    ) => {
      if (endpoint === '/detail' && options?.idempotencyKey === item.requestId) return { data } as any;
      return originalPost(endpoint as any, body, options as any);
    });
    const detailGet = jest.spyOn(harness.client, 'detailGet');

    const first = await makeReplayer(harness).replayOnce();
    expect(first).toMatchObject({ settled: 0, retried: 0, dead: 1, remaining: 0 });
    expect(first.errors[0]).toMatchObject({ code: 'validation_failed', disposition: 'permanent' });
    expect(detailGet).not.toHaveBeenCalled();
    expect(await harness.local.outbox.getDead(item.id)).toMatchObject({
      error: 'validation_failed', detailUnknown: false,
      detailFailures: [{ code: 'validation_failed', retryable: false }],
    });
    expect(await harness.service.getExtraction(queued.data.extraction.id)).toMatchObject({ status: 'failed' });
    expect(await harness.local.store.countStagingChunks()).toBe(1);

    const second = await makeReplayer(harness).replayOnce();
    expect(second).toMatchObject({ settled: 0, dead: 0, retried: 0, remaining: 0 });
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('legacy Detail permanent cache 在 unknown 时迁移', () => {
  it('completeExtraction 忽略并清除已加载旧 warnings/detailFailures，保持 pending 和整批重试', async () => {
    const harness = await setup();
    const pending = await harness.service.ingest({
      requestId: 'req_host_legacy_unknown_migration',
      agentId: 'opencode', threadId: 'th_host_legacy_unknown_migration', extractor: 'host',
      chunks: [
        { role: 'user', text: 'legacy host A', messageId: 'm_legacy_host_a' },
        { role: 'user', text: 'legacy host B', messageId: 'm_legacy_host_b' },
      ],
    });
    await seedLegacyDetailCache(harness, pending.data.extraction.id);
    const detailWrite = mockUnknownDetailResponse(harness, 'failed_mismatch');

    const result = await harness.service.completeExtraction(pending.data.extraction.id, [
      { kind: 'observation', content: { content: 'legacy host A' }, sourceMessageIds: ['m_legacy_host_a'] },
      { kind: 'observation', content: { content: 'legacy host B' }, sourceMessageIds: ['m_legacy_host_b'] },
    ]);
    expect(result).toMatchObject({ queued: true, extraction: { status: 'pending' } });
    const migrated = await harness.local.cache.get<any>(`extraction:v1:${pending.data.extraction.id}`);
    expect(migrated.detailFailures ?? []).toEqual([]);
    expect(migrated.warnings).not.toContain('detail_write_failed:validation_failed');
    await expectUnknownDetailRetry(harness, pending.data.extraction.id, detailWrite, 2);
  });

  it('旧 pending cache + valid Detail 完整响应：替换 legacy 诊断并 completed，不误判 failed', async () => {
    const harness = await setup();
    const pending = await harness.service.ingest({
      requestId: 'req_host_legacy_valid_recovery',
      agentId: 'opencode', threadId: 'th_host_legacy_valid_recovery', extractor: 'host',
      chunks: [
        { role: 'user', text: 'legacy valid A', messageId: 'm_legacy_valid_a' },
        { role: 'user', text: 'legacy valid B', messageId: 'm_legacy_valid_b' },
      ],
    });
    await seedLegacyDetailCache(harness, pending.data.extraction.id);

    const result = await harness.service.completeExtraction(pending.data.extraction.id, [
      { kind: 'observation', content: { content: 'legacy valid A' }, sourceMessageIds: ['m_legacy_valid_a'] },
      { kind: 'observation', content: { content: 'legacy valid B' }, sourceMessageIds: ['m_legacy_valid_b'] },
    ]);
    expect(result).toMatchObject({ queued: false, extraction: { status: 'completed' } });
    const recovered = await harness.local.cache.get<any>(`extraction:v1:${pending.data.extraction.id}`);
    expect(recovered.detailFailures ?? []).toEqual([]);
    expect(recovered.warnings).not.toContain('detail_write_failed:validation_failed');
    expect(recovered.detailIds).toHaveLength(2);
    expect(await harness.local.outbox.stats()).toMatchObject({ items: 0 });
    expect(await harness.local.store.countStagingChunks()).toBe(0);
  });

  it('replay finalize 迁移旧 cache：旧 permanent 不得锁死 failed，后续仍有原批可重试', async () => {
    const harness = await setup();
    const { queued, item } = await queueBatch(
      harness, ['legacy replay A', 'legacy replay B'], 'req_replay_legacy_unknown_migration',
    );
    await seedLegacyDetailCache(harness, queued.data.extraction.id);
    const detailWrite = mockUnknownDetailResponse(harness, 'unknown_permanent');

    const summary = await makeReplayer(harness).replayOnce();
    expect(summary).toMatchObject({ settled: 0, retried: 1, dead: 0, remaining: 2 });
    expect(await harness.local.outbox.get(item.id)).toMatchObject({ detailUnknown: true });
    const migrated = await harness.local.cache.get<any>(`extraction:v1:${queued.data.extraction.id}`);
    expect(migrated).toMatchObject({ status: 'pending' });
    expect(migrated.detailFailures ?? []).toEqual([]);
    expect(migrated.warnings).not.toContain('detail_write_failed:validation_failed');
    await expectUnknownDetailRetry(harness, queued.data.extraction.id, detailWrite, 1);
  });

  it('第一次 replay 即 valid：旧 pending detailFailures 被显式清成 [] 且 completed', async () => {
    const harness = await setup();
    harness.fake.setDetailFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const queued = await harness.service.ingest({
      requestId: 'req_direct_first_valid_legacy',
      agentId: 'opencode', threadId: 'th_direct_first_valid_legacy', extractor: 'host',
      chunks: [{ role: 'user', text: 'direct first valid legacy', messageId: 'm_direct_first_valid_legacy' }],
      candidates: [{
        kind: 'observation', content: { content: 'direct first valid legacy' },
        sourceMessageIds: ['m_direct_first_valid_legacy'],
      }],
    });
    harness.fake.setDetailFailure(null);
    await seedLegacyDetailCache(harness, queued.data.extraction.id);

    const summary = await makeReplayer(harness).replayOnce();
    expect(summary).toMatchObject({ settled: 1, dead: 0, retried: 0, remaining: 0 });
    const recovered = await harness.local.cache.get<any>(`extraction:v1:${queued.data.extraction.id}`);
    expect(recovered).toMatchObject({ status: 'completed', detailFailures: [] });
    expect(recovered.warnings).not.toContain('detail_write_failed:validation_failed');
    expect(await harness.local.store.countStagingChunks()).toBe(0);
  });

  it('valid candidate-only record 无 Detail items 也重置旧 detailUnknown，extraction 不停 pending', async () => {
    const harness = await setup();
    harness.fake.setFailure({ status: 503, code: 'capability_unavailable', retryable: true });
    const queued = await harness.service.ingest({
      requestId: 'req_record_valid_without_detail_items',
      agentId: 'opencode', threadId: 'th_record_valid_without_detail_items', extractor: 'host',
      chunks: [],
      candidates: [{ kind: 'observation', content: { content: 'valid record without detail items' } }],
    });
    harness.fake.setFailure(null);
    const item = (await harness.local.outbox.list())[0]!;
    await harness.local.outbox.markCommitted(item.id, {}, {
      detailUnknown: true,
      detailFailures: [{ code: 'detail_confirmation_failed', retryable: false }],
    });

    const summary = await makeReplayer(harness).replayOnce();
    expect(summary).toMatchObject({ settled: 1, dead: 0, retried: 0, remaining: 0 });
    expect(await harness.local.outbox.get(item.id)).toBeNull();
    const recovered = await harness.local.cache.get<any>(`extraction:v1:${queued.data.extraction.id}`);
    expect(recovered).toMatchObject({ status: 'completed', detailFailures: [] });
    expect(recovered.records).toHaveLength(1);
  });
});

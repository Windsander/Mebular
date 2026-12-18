// Console 记忆读面回归：默认 /admin/api/memories 只返回有效用户记忆记录；
// Fleet chatter 仍经 Fleet 读面可读且不被删除/改标记；内部 detail/checkpoint 不出现；
// content.text 预览非空；有效记忆 count 与列表 total 一致。

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import {
  FleetChatter,
  LocalQuota,
  chatterMessageStore,
} from '../../packages/fleet/src/index.js';
import { withLegacyPermit } from '../helpers/legacy-permit.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

const sortedIds = (rows) => rows.map((row) => row.id).sort();

describe('Console 记忆读面：白名单 / 预览 / 有效计数 / Fleet 保留', () => {
  let dir;
  let app;
  let service;
  let server;
  let base;
  let activeFact;
  let activePreference;
  let activeEpisode;
  let textFact;
  let archivedFact;
  let deletedFact;
  let detailId;
  let checkpoint;
  let chatterId;
  let chatter;
  let fleetSnapshot;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mebular-admin-read-surface-'));
    const master = await Mebular.generateUserMasterKey();
    app = new Mebular({
      storagePath: join(dir, 'store.jsonl'),
      deviceId: 'device-A',
      encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
      network: { enabled: false },
      sync: { autoSync: false, namespaces: [] },
    });
    await app.initialize();
    service = new MemoryService(app);

    [activeFact, activePreference, activeEpisode, archivedFact, deletedFact] = await withLegacyPermit(
      service,
      (permit) => service.write([
        { type: 'fact', content: '有效事实正文' },
        { type: 'preference', content: '深色主题偏好', metadata: { preferenceType: 'theme' } },
        { type: 'episode', content: '有效会话正文', metadata: { episodeType: 'conversation' } },
        { type: 'fact', content: '归档事实' },
        { type: 'fact', content: '墓碑事实' },
      ], { permit }),
    );
    await withLegacyPermit(service, (permit) => service.archive([archivedFact.id], true, { permit }));
    await withLegacyPermit(service, (permit) => service.delete([deletedFact.id], { permit }));

    const longText = `content.text 正文预览 ${'甲'.repeat(200)}`;
    textFact = await app.graph.createNode('fact', {
      text: longText,
      secret: 'never-show-me',
    }, undefined, {
      namespace: 'default',
      metadata: { secret: 'never-show-me' },
    });
    const detail = await withLegacyPermit(service, (permit) => service.writeDetails([{
      domain: 'default',
      detailKind: 'raw_chunk',
      role: 'user',
      text: 'detail internal evidence',
      recordIds: [activeFact.id],
    }], { permit }));
    detailId = detail.results[0].id;
    checkpoint = await app.graph.createNode('context_checkpoint', { summary: 'internal checkpoint' }, undefined, {
      namespace: 'default',
      metadata: { internal: true, internalObject: { schema: 1, kind: 'context_checkpoint' } },
    });

    chatter = new FleetChatter({
      device: 'device-A',
      quota: new LocalQuota({ limitPerDevice: 10 }),
      store: chatterMessageStore(app),
    });
    for (let index = 1; index <= 2; index += 1) {
      const decision = await chatter.send({
        v: 1,
        messageId: `chat-${index}@device-A`,
        from: { device: 'device-A', agent: 'board' },
        topic: 'status',
        text: `fleet hello ${index}`,
      });
      expect(decision).toBe('accepted');
    }
    const fleetNodes = await app.graph.listNodes({ type: 'chatter_message' });
    expect(fleetNodes).toHaveLength(2);
    chatterId = fleetNodes[0].id;
    fleetSnapshot = fleetNodes
      .map((node) => ({
        id: node.id,
        type: node.type,
        namespace: node.namespace,
        content: node.content,
        metadata: node.metadata ?? null,
        deletedAt: node.deletedAt ?? null,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));

    server = await startHttpServer({
      home: dir,
      app,
      service,
      config: {
        deviceId: 'device-A',
        sync: { namespaces: [] },
        mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
      },
      buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
      host: '127.0.0.1',
      port: 0,
      auth: 'none',
      deviceId: 'device-A',
      namespace: 'default',
      writesEnabled: true,
    });
    base = `http://127.0.0.1:${server.port}`;
  });

  afterEach(async () => {
    await server?.close().catch(() => undefined);
    await app?.shutdown().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  async function getJson(path) {
    const res = await fetch(`${base}${path}`);
    return { status: res.status, body: await res.json() };
  }

  async function expectFleetPreserved() {
    const inbox = await chatter.inbox();
    expect(inbox.map((message) => message.messageId)).toEqual(['chat-1@device-A', 'chat-2@device-A']);
    expect(inbox.map((message) => message.text)).toEqual(['fleet hello 1', 'fleet hello 2']);
    const fleetNodes = await app.graph.listNodes({ type: 'chatter_message' });
    const current = fleetNodes
      .map((node) => ({
        id: node.id,
        type: node.type,
        namespace: node.namespace,
        content: node.content,
        metadata: node.metadata ?? null,
        deletedAt: node.deletedAt ?? null,
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    expect(current).toEqual(fleetSnapshot);
    expect(current.every((node) => node.deletedAt === null
      && node.metadata?.internal !== true
      && node.type === 'chatter_message'
      && node.namespace === 'tasks')).toBe(true);
  }

  it('默认 /admin/api/memories 排除 Fleet chatter/内部对象/tombstone；content.text 预览非空且截断', async () => {
    const { status, body } = await getJson('/admin/api/memories?limit=200');
    expect(status).toBe(200);
    expect(body.total).toBe(4);
    expect(sortedIds(body.memories)).toEqual(
      [activeFact.id, activePreference.id, activeEpisode.id, textFact.id].sort(),
    );
    const ids = sortedIds(body.memories);
    expect(ids).not.toContain(archivedFact.id);
    expect(ids).not.toContain(deletedFact.id);
    expect(ids).not.toContain(detailId);
    expect(ids).not.toContain(checkpoint.id);
    expect(ids).not.toContain(chatterId);

    const factRow = body.memories.find((row) => row.id === activeFact.id);
    expect(factRow.preview).toContain('有效事实正文');
    const preferenceRow = body.memories.find((row) => row.id === activePreference.id);
    expect(preferenceRow.preview).toContain('深色主题偏好');
    const episodeRow = body.memories.find((row) => row.id === activeEpisode.id);
    expect(episodeRow.preview).toContain('有效会话正文');
    const textRow = body.memories.find((row) => row.id === textFact.id);
    expect(textRow.preview.length).toBe(160);
    expect(textRow.preview.startsWith('content.text 正文预览')).toBe(true);
    expect(textRow.preview).not.toContain('never-show-me');
    expect(Object.keys(textRow)).not.toContain('metadata');
    expect(Object.keys(textRow)).not.toContain('content');

    const withDeleted = await getJson('/admin/api/memories?includeDeleted=1&limit=200');
    expect(withDeleted.body.memories.map((row) => row.id)).toContain(deletedFact.id);
    expect(withDeleted.body.memories.map((row) => row.id)).not.toContain(chatterId);

    const withArchived = await getJson('/admin/api/memories?includeArchived=1&limit=200');
    expect(withArchived.body.memories.map((row) => row.id)).toContain(archivedFact.id);
    expect(withArchived.body.memories.map((row) => row.id)).not.toContain(chatterId);

    const withInternal = await getJson('/admin/api/memories?includeInternal=1&limit=200');
    expect(withInternal.body.memories.map((row) => row.id))
      .toEqual(expect.arrayContaining([detailId, checkpoint.id]));
    expect(withInternal.body.memories.map((row) => row.id)).not.toContain(chatterId);

    await expectFleetPreserved();
  });

  it('有效记忆 count 与默认列表 total 一致；图节点总数保留诊断字段', async () => {
    const memories = await getJson('/admin/api/memories?limit=200');
    expect(memories.status).toBe(200);
    expect(memories.body.total).toBe(4);

    const overview = await getJson('/admin/api/overview');
    expect(overview.status).toBe(200);
    expect(overview.body.status.counts.memoryRecords).toBe(memories.body.total);
    const rawNodes = await app.graph.listNodes();
    expect(overview.body.status.nodeCount).toBe(rawNodes.length);
    expect(overview.body.status.nodeCount).toBeGreaterThan(memories.body.total);

    const stats = await service.stats();
    const status = await service.status();
    expect(stats.counts.memoryRecords).toBe(memories.body.total);
    expect(status.counts.memoryRecords).toBe(memories.body.total);

    const namespaces = await getJson('/admin/api/namespaces');
    expect(namespaces.status).toBe(200);
    const defaultRow = namespaces.body.find((row) => row.namespace === 'default');
    expect(defaultRow.memoryRecords).toBe(memories.body.total);
    const tasksRow = namespaces.body.find((row) => row.namespace === 'tasks');
    expect(tasksRow.memoryRecords).toBe(0);

    await expectFleetPreserved();
  });
});

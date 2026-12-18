// Console 记忆读面回归：默认 /admin/api/memories 只返回有效用户记忆记录；
// Fleet chatter 仍经 Fleet 读面可读且不被删除/改标记；内部 detail/checkpoint 不出现；
// content.text 预览非空；有效记忆 count 与列表 total 一致。

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Mebular, MemoryService } from '@mebular/core';
import { startHttpServer } from '../../packages/mcp/src/serve.mjs';
import { TOOL_SPECS } from '../../packages/mcp/src/tools.mjs';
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
  let rawPolicyFact;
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
    rawPolicyFact = await app.graph.createNode('fact', {
      subject: 'policy',
      predicate: 'probe',
      object: 'legacy raw policy fact',
    }, undefined, { namespace: '__policy__' });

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
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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
    expect(ids).not.toContain(rawPolicyFact.id);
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
    const policyRow = namespaces.body.find((row) => row.namespace === '__policy__');
    expect(policyRow).toMatchObject({ count: 0, memoryRecords: 0, internalObjects: 1 });

    await expectFleetPreserved();
  });

  it('真实 tool 级：memory_status/query/search 隐藏 __policy__ legacy；memory_write 拒绝 reserved', async () => {
    const tool = (name) => TOOL_SPECS.find((spec) => spec.name === name);
    const statusResult = await tool('memory_status').handler(service, {});
    expect(statusResult.isError).toBeUndefined();
    expect(statusResult.structuredContent.counts.memoryRecords).toBe(4);
    expect(statusResult.structuredContent.nodeCount).toBeGreaterThan(4);

    const queryResult = await tool('memory_query').handler(service, {
      query: 'legacy raw policy fact',
      limit: 50,
    });
    expect(queryResult.isError).toBeUndefined();
    expect(queryResult.structuredContent.totalMatches).toBe(0);
    expect(queryResult.structuredContent.memories).toEqual([]);

    const searchResult = await tool('memory_search').handler(service, {
      query: 'legacy raw policy fact',
      limit: 50,
    });
    expect(searchResult.isError).toBeUndefined();
    expect(searchResult.structuredContent.memories).toEqual([]);

    const denied = await tool('memory_write').handler(service, {
      items: [{ type: 'fact', content: 'policy via tool', metadata: { namespace: '__policy__' } }],
    });
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent.error.message).toMatch(/保留域|__policy__/);
    const policyNodes = await app.graph.listNodes({ namespace: '__policy__' });
    expect(policyNodes.map((node) => node.id)).toEqual([rawPolicyFact.id]);
  });

  it('预览脱敏覆盖复合 token / PEM 私钥块 / 带空格引号值，且在脱敏后截断 160', async () => {
    const secretText = [
      'access_token=ACCESS_SENTINEL_111',
      'refresh_token=REFRESH_SENTINEL_222',
      'private_key=PRIVATE_KEY_SENTINEL_333',
      'password="correct horse battery"',
      'Bearer BEARER_SENTINEL_444',
      'sk-SK_SENTINEL_555555555555',
      '-----BEGIN PRIVATE KEY-----\nPEM_SENTINEL_666\n-----END PRIVATE KEY-----',
    ].join(' ');
    const secretFact = await app.graph.createNode('fact', { text: secretText }, undefined, {
      namespace: 'default',
    });
    const contentFieldFact = await app.graph.createNode('episode', {
      episodeType: 'conversation',
      content: 'content access_token=CONTENT_SENTINEL_777 password="correct horse battery"',
    }, undefined, { namespace: 'default' });
    const titleFact = await app.graph.createNode('episode', {
      episodeType: 'conversation',
      title: 'title refresh_token=TITLE_SENTINEL_888 private_key=************************',
    }, undefined, { namespace: 'default' });
    const summaryFact = await app.graph.createNode('fact', {
      summary: 'summary\n-----BEGIN PRIVATE KEY-----\nSUMMARY_PEM_SENTINEL_000\nSUMMARY_PEM_SENTINEL_001\n-----END PRIVATE KEY-----',
    }, undefined, { namespace: 'default' });
    const longSecretFact = await app.graph.createNode('fact', {
      text: `${'a'.repeat(150)} password="correct horse battery"`,
    }, undefined, { namespace: 'default' });

    const { status, body } = await getJson('/admin/api/memories?limit=200');
    expect(status).toBe(200);
    const rows = new Map(body.memories.map((entry) => [entry.id, entry]));
    const row = rows.get(secretFact.id);
    expect(row).toBeTruthy();
    expect(row.preview.length).toBeLessThanOrEqual(160);
    expect(row.preview).toContain('access_token=<redacted>');
    expect(row.preview).toContain('refresh_token=<redacted>');
    expect(row.preview).toContain('private_key=<redacted>');
    expect(row.preview).toContain('password=<redacted>');
    expect(row.preview).toContain('Bearer <redacted>');

    const allPreviews = [...rows.values()].map((entry) => entry.preview).join('\n');
    expect(allPreviews).not.toMatch(/ACCESS_SENTINEL|REFRESH_SENTINEL|PRIVATE_KEY_SENTINEL|correct|horse|battery|BEARER_SENTINEL|SK_SENTINEL|PEM_SENTINEL|CONTENT_SENTINEL|TITLE_SENTINEL|SUMMARY_PEM_SENTINEL/);
    expect(rows.get(contentFieldFact.id).preview).toContain('<redacted>');
    expect(rows.get(titleFact.id).preview).toContain('<redacted>');
    expect(rows.get(summaryFact.id).preview).toContain('<redacted>');
    expect(rows.get(summaryFact.id).preview.length).toBeLessThanOrEqual(160);

    const longRow = rows.get(longSecretFact.id);
    expect(longRow).toBeTruthy();
    expect(longRow.preview.length).toBe(160);
    expect(longRow.preview).not.toMatch(/correct|horse|battery|password="corr/);
  });

  it('预览脱敏：standalone/Authorization/Proxy-Authorization Basic 与 Bearer 严格形状，全字段覆盖', async () => {
    const basic = 'dXNlcjpwYXNz';
    const basicPadded = 'dXNlcjpwYXNzMQ==';
    const credentialCases = [
      { type: 'episode', content: { episodeType: 'conversation', content: `Basic ${basic}` }, expected: /^Basic <redacted>$/ },
      { type: 'fact', content: { text: `basic ${basicPadded}` }, expected: /^basic <redacted>$/ },
      { type: 'episode', content: { episodeType: 'conversation', title: `Authorization: Basic ${basic}` }, expected: /^Authorization: Basic <redacted>$/ },
      { type: 'fact', content: { summary: `Proxy-Authorization: Basic ${basicPadded}` }, expected: /^Proxy-Authorization: Basic <redacted>$/ },
      { type: 'fact', content: { text: 'Bearer BEARER_STANDALONE_999' }, expected: /^Bearer <redacted>$/ },
      { type: 'fact', content: { text: 'Bearer AbCdEf' }, expected: /^Bearer <redacted>$/ },
      { type: 'episode', content: { episodeType: 'conversation', title: 'Bearer AbCdEfGhIj' }, expected: /^Bearer <redacted>$/ },
      { type: 'fact', content: { summary: 'BEARER AbCdEfGhIj' }, expected: /^BEARER <redacted>$/ },
      { type: 'episode', content: { episodeType: 'conversation', content: 'bEaReR BearerToken' }, expected: /^bEaReR <redacted>$/ },
      { type: 'fact', content: { text: 'Bearer JTLVZWtC' }, expected: /^Bearer <redacted>$/ },
      { type: 'episode', content: { episodeType: 'conversation', content: 'Proxy-Authorization: Bearer BEARER_PROXY_888' }, expected: /^Proxy-Authorization: Bearer <redacted>$/ },
    ];
    const ordinaryCases = [
      { type: 'episode', content: { episodeType: 'conversation', content: 'Bearer tokens are supported by the parser.' }, expected: 'Bearer tokens are supported by the parser.' },
      { type: 'fact', content: { text: 'Basic authentication is required.' }, expected: 'Basic authentication is required.' },
      { type: 'episode', content: { episodeType: 'conversation', title: 'Basic authentication' }, expected: 'Basic authentication' },
      { type: 'fact', content: { summary: 'Bearer authentication is required.' }, expected: 'Bearer authentication is required.' },
      { type: 'fact', content: { text: 'Bearer tokens' }, expected: 'Bearer tokens' },
      { type: 'fact', content: { text: 'Bearer Token' }, expected: 'Bearer Token' },
      { type: 'episode', content: { episodeType: 'conversation', title: 'Bearer Token is required.' }, expected: 'Bearer Token is required.' },
      { type: 'fact', content: { text: 'Basic dXNlcjpwYXNzMR==' }, expected: 'Basic dXNlcjpwYXNzMR==' },
      { type: 'fact', content: { text: 'Basic dXNlcjrCgHBhc3M=' }, expected: 'Basic dXNlcjrCgHBhc3M=' },
    ];
    const created = [];
    for (const item of [...credentialCases, ...ordinaryCases]) {
      const node = await app.graph.createNode(item.type, item.content, undefined, { namespace: 'default' });
      created.push({ id: node.id, expected: item.expected });
    }
    const { status, body } = await getJson('/admin/api/memories?limit=200');
    expect(status).toBe(200);
    const rows = new Map(body.memories.map((entry) => [entry.id, entry]));
    for (const [index, item] of created.entries()) {
      const row = rows.get(item.id);
      expect(row).toBeTruthy();
      if (index < credentialCases.length) {
        expect(row.preview).toMatch(item.expected);
        expect(row.preview).not.toContain(basic);
        expect(row.preview).not.toContain(basicPadded);
        expect(row.preview).not.toContain('BEARER_STANDALONE_999');
        expect(row.preview).not.toContain('AbCdEf');
        expect(row.preview).not.toContain('BEARER_PROXY_888');
      } else {
        expect(row.preview).toBe(item.expected);
        expect(row.preview).not.toContain('<redacted>');
      }
    }
  });
});

// P1b-2-1 capability /retire：权限、幂等、投影、protected metadata 与 gate-off 回归。
import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, MemoryService } from '@mebular/core';
import { createMemoryCapabilityHandler } from '../../packages/mcp/src/memory-capability.mjs';
import { readCapabilityToken } from '../../packages/mcp/src/memory-runtime-token.mjs';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();
const agent = { type: 'agent', agentId: 'opencode' };
const hermes = { type: 'agent', agentId: 'hermes' };
const user = { type: 'user', userId: 'u_test' };
const savedCloudRoot = process.env.MEBULAR_CLOUD_ROOT;
let home;
let app;
let service;
let handler;
let token;

function unique(label) {
  return `${label}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function call(route, body, { actor = agent, headers = {}, bearer = token } = {}) {
  const req = {
    method: 'POST',
    headers: {
      host: '127.0.0.1:7331',
      authorization: `Bearer ${bearer}`,
      ...headers,
    },
    socket: { remoteAddress: '127.0.0.1', localPort: 7331 },
  };
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
    end(text = '') {
      this.text = String(text);
      try {
        this.body = JSON.parse(this.text);
      } catch {
        this.body = null;
      }
    },
  };
  await handler({
    req,
    res,
    url: new URL(`http://127.0.0.1:7331/internal/memory/v1/${route}`),
    body: Buffer.from(JSON.stringify({ actor, ...body })),
  });
  return { status: res.statusCode, body: res.body };
}

async function writeItem(item) {
  const res = await call('write', { items: [item] });
  expect(res.status).toBe(200);
  const result = res.body.data.results[0];
  expect(result.status).toBe('created');
  return result.id;
}

function factItem(domain, marker) {
  return {
    clientItemId: unique('retire_fact'),
    domain,
    kind: 'fact',
    content: { subject: 'retire', predicate: 'value', object: marker, confidence: 0.9 },
  };
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'memory-capability-retire-'));
  process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
  const master = await new IdentityManager().generateUserMasterKey();
  app = new Mebular({
    storagePath: join(home, 'store.jsonl'),
    deviceId: 'device-p1b2',
    encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
    sync: { autoSync: false },
  });
  await app.initialize();
  service = new MemoryService(app);
  handler = createMemoryCapabilityHandler({
    home,
    getConfig: () => ({ memoryRuntime: { enabled: true } }),
    getService: () => service,
    getApp: () => app,
    getIdentity: () => ({ userId: 'user', deviceId: 'device-p1b2' }),
    env: {},
  });
  await handler.prepare();
  token = (await readCapabilityToken({ home, env: {} }))?.token;
  expect(typeof token).toBe('string');
});

afterAll(async () => {
  await handler?.dispose();
  await app?.shutdown();
  if (savedCloudRoot === undefined) delete process.env.MEBULAR_CLOUD_ROOT;
  else process.env.MEBULAR_CLOUD_ROOT = savedCloudRoot;
  if (home) await rm(home, { recursive: true, force: true });
});

describe('POST /retire', () => {
  it('/version 暴露 retire feature 与写端点', async () => {
    const req = {
      method: 'GET',
      headers: { host: '127.0.0.1:7331', authorization: `Bearer ${token}` },
      socket: { remoteAddress: '127.0.0.1', localPort: 7331 },
    };
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
      end(text = '') { this.body = JSON.parse(String(text)); },
    };
    await handler({
      req,
      res,
      url: new URL('http://127.0.0.1:7331/internal/memory/v1/version'),
      body: Buffer.alloc(0),
    });
    expect(res.body.data.features.retire).toBe(true);
    expect(res.body.data.features.writeEndpoints).toContain('retire');
  });

  it('retire 自己的 fact：默认不召回，includeHistory 投影 lifecycleState/retiredAt', async () => {
    const marker = unique('cap-retire-fact');
    const id = await writeItem(factItem('agent:opencode', marker));

    const res = await call('retire', { ids: [id, id], reason: 'no longer needed' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      retired: [id],
      skipped: [],
      notFound: [],
      forbidden: [],
      internal: [],
      partial: false,
    });
    const node = await app.graph.getNode(id);
    expect(node.metadata).toMatchObject({
      lifecycleState: 'retired',
      retiredBy: 'opencode',
      retiredReason: 'no longer needed',
    });
    expect(typeof node.metadata.retiredAt).toBe('number');
    expect(node.validTo).toBe(node.metadata.retiredAt);

    const current = await call('query', {
      query: marker,
      types: ['fact'],
      domains: ['agent:opencode'],
    });
    expect(current.body.data.records).toHaveLength(0);
    const history = await call('query', {
      query: marker,
      types: ['fact'],
      domains: ['agent:opencode'],
      includeHistory: true,
    });
    expect(history.body.data.records).toHaveLength(1);
    expect(history.body.data.records[0]).toMatchObject({
      id,
      lifecycleState: 'retired',
    });
    expect(typeof history.body.data.records[0].retiredAt).toBe('number');

    // 无 Idempotency-Key 的重放：核心幂等 skip，partial=true 但不新增事件。
    const before = (await app.eventLog.listEvents()).length;
    const replay = await call('retire', { ids: [id], reason: 'no longer needed' });
    expect(replay.status).toBe(200);
    expect(replay.body.data).toMatchObject({ retired: [], skipped: [id], partial: true });
    expect((await app.eventLog.listEvents()).length).toBe(before);
  });

  it('Idempotency-Key 重放返回 replayed=true；reason 有界', async () => {
    const marker = unique('cap-retire-idem');
    const id = await writeItem(factItem('agent:opencode', marker));
    const body = { ids: [id], reason: 'replay' };
    const key = unique('retire-idem');
    const headers = { 'idempotency-key': key };
    const first = await call('retire', body, { headers });
    expect(first.status).toBe(200);
    expect(first.body.data.retired).toEqual([id]);
    const second = await call('retire', body, { headers });
    expect(second.status).toBe(200);
    expect(second.body.data).toMatchObject({ replayed: true, retired: [id] });

    const tooLong = await call('retire', { ids: [id], reason: 'x'.repeat(513) });
    expect(tooLong.status).toBe(422);
    expect(tooLong.body.error.code).toBe('validation_failed');
    expect(tooLong.body.error.details.field).toBe('reason');
  });

  it('权限：agent 不能 retire 其他 writer 记录；user 可以', async () => {
    const marker = unique('cap-retire-perm');
    const id = await writeItem(factItem('agent:opencode', marker));

    const forbidden = await call('retire', { ids: [id] }, { actor: hermes });
    expect(forbidden.status).toBe(200);
    expect(forbidden.body.data.retired).toEqual([]);
    expect(forbidden.body.data.forbidden).toEqual([id]);
    expect(forbidden.body.data.partial).toBe(true);
    expect((await app.graph.getNode(id)).metadata?.lifecycleState).toBeUndefined();

    const allowed = await call('retire', { ids: [id] }, { actor: user });
    expect(allowed.status).toBe(200);
    expect(allowed.body.data.retired).toEqual([id]);
  });

  it('支持 episode/skill/entity：非 fact 只写 lifecycle metadata', async () => {
    const marker = unique('cap-retire-nonfact');
    const episodeId = await writeItem({
      clientItemId: unique('episode'),
      domain: 'agent:opencode',
      kind: 'episode',
      content: { episodeType: 'other', content: `${marker}-episode` },
    });
    const skillId = await writeItem({
      clientItemId: unique('skill'),
      domain: 'agent:opencode',
      kind: 'skill',
      content: { name: `${marker}-skill`, description: 'skill', category: 'ops' },
    });
    const entityId = await writeItem({
      clientItemId: unique('entity'),
      domain: 'agent:opencode',
      kind: 'entity',
      content: { entityType: 'organization', name: `${marker}-entity` },
    });
    const before = new Map();
    for (const id of [episodeId, skillId, entityId]) {
      before.set(id, await app.graph.getNode(id));
    }

    const res = await call('retire', { ids: [episodeId, skillId, entityId], reason: 'cleanup' });
    expect(res.status).toBe(200);
    expect(res.body.data.retired.sort()).toEqual([episodeId, skillId, entityId].sort());
    for (const id of [episodeId, skillId, entityId]) {
      const node = await app.graph.getNode(id);
      expect(node.validTo).toBe(before.get(id).validTo);
      expect(node.metadata).toMatchObject({ lifecycleState: 'retired', retiredReason: 'cleanup' });
    }

    const skills = await call('skills', { domains: ['agent:opencode'] });
    expect(skills.body.data.skills).toHaveLength(0);
    const current = await call('query', {
      query: marker,
      types: ['episode', 'skill', 'entity'],
      domains: ['agent:opencode'],
    });
    expect(current.body.data.records).toHaveLength(0);
    const history = await call('query', {
      query: marker,
      types: ['episode', 'skill', 'entity'],
      domains: ['agent:opencode'],
      includeHistory: true,
    });
    expect(history.body.data.records.map((record) => record.id)).toEqual(
      expect.arrayContaining([episodeId, skillId, entityId]),
    );
    const skillRecord = history.body.data.records.find((record) => record.id === skillId);
    expect(skillRecord).toMatchObject({ lifecycleState: 'retired' });
    expect(typeof skillRecord.retiredAt).toBe('number');
  });

  it('PROTECTED_METADATA_KEYS 覆盖 lifecycle/merge/source/observed 字段', async () => {
    const marker = unique('cap-retire-protected');
    const id = await writeItem(factItem('agent:opencode', marker));
    for (const key of [
      'lifecycleState',
      'retiredAt',
      'mergedInto',
      'sourceIds',
      'extractorVersion',
      'observedAt',
      'recordedAt',
    ]) {
      const res = await call('update', {
        items: [{ id, patch: { metadata: { [key]: key === 'sourceIds' ? ['x'] : 1 } } }],
      });
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('validation_failed');
    }
  });

  it('gate-off 回归：retired fact 同内容再次写入创建新记录，不 NOOP 到旧记录', async () => {
    const marker = unique('cap-retire-gateoff');
    const firstId = await writeItem(factItem('agent:opencode', marker));
    const retired = await call('retire', { ids: [firstId] });
    expect(retired.body.data.retired).toEqual([firstId]);

    const secondId = await writeItem({
      ...factItem('agent:opencode', marker),
      // 新 clientItemId 保证 exact client 索引不重放旧 id；contentHash 相同。
    });
    expect(secondId).not.toBe(firstId);
    const oldNode = await app.graph.getNode(firstId);
    expect(oldNode.metadata.lifecycleState).toBe('retired');
  });
});

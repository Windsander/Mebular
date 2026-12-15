// filters.entity：fact subject/object 归一化、eligible entity alias 展开与 ACL 边界。
//
// 只在查询期解析实体键；不写 fact→entity 边，不做 canonical entity dedupe。

import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Mebular } from '../../src/mebular.js';
import { IdentityManager } from '../../src/crypto/IdentityManager.js';
import { MemoryService } from '../../src/memory/MemoryService.js';
import type { Node } from '../../src/types/index.js';
import type { VectorIndex, VectorIndexHit } from '../../src/memory/VectorIndex.js';
import { withLegacyPermit } from '../helpers/legacy-permit.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();

class FakeVectorIndex implements VectorIndex {
  readonly indexed = new Set<string>();
  readonly order: string[] = [];

  async index(node: Node): Promise<void> {
    this.indexed.add(node.id);
  }

  async remove(nodeId: string): Promise<void> {
    this.indexed.delete(nodeId);
  }

  async query(_text: string, k: number): Promise<VectorIndexHit[]> {
    return this.order
      .filter((id) => this.indexed.has(id))
      .slice(0, k)
      .map((nodeId, index) => ({ nodeId, score: 1 - index * 0.0001 }));
  }

  get size(): number {
    return this.indexed.size;
  }
}

interface EntityReadRequest {
  query: string;
  filters: { entity: string };
  domains?: string[];
  includeArchived?: boolean;
  limit?: number;
}

function memoryIds(result: { memories: Array<{ id: string }> }): string[] {
  return result.memories.map((memory) => memory.id).sort();
}

async function expectQueryAndSearch(
  service: MemoryService,
  request: EntityReadRequest,
  expectedIds: string[],
): Promise<void> {
  const expected = [...expectedIds].sort();
  expect(memoryIds(await service.query(request))).toEqual(expected);
  expect(memoryIds(await service.search(request))).toEqual(expected);
}

async function expectPureFactFilter(
  service: MemoryService,
  entity: string,
  expectedIds: string[],
  options: { domains?: string[]; includeArchived?: boolean } = {},
): Promise<void> {
  const result = await service.query({
    types: ['fact'],
    filters: { entity },
    ...options,
  });
  expect(memoryIds(result)).toEqual([...expectedIds].sort());
}

describe('MemoryService filters.entity', () => {
  let dir: string;
  let masterKeys: { userMasterKey: Uint8Array; userMasterPrivateKey: CryptoKey };
  let apps: Mebular[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'mebular-entity-filter-'));
    const master = await new IdentityManager().generateUserMasterKey();
    masterKeys = { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey };
    apps = [];
  });

  afterEach(async () => {
    for (const app of apps) await app.shutdown();
    await rm(dir, { recursive: true, force: true });
  });

  async function makeService(vectorIndex?: VectorIndex): Promise<MemoryService> {
    const app = new Mebular({
      storagePath: join(dir, `device-${apps.length}.jsonl`),
      deviceId: `device-${apps.length}`,
      encryption: masterKeys,
      sync: { autoSync: false },
    });
    await app.initialize();
    apps.push(app);
    return new MemoryService(app, { ...(vectorIndex !== undefined ? { vectorIndex } : {}) });
  }

  async function writeFact(
    service: MemoryService,
    subject: string,
    object: string,
    predicate: string,
    namespace?: string,
  ): Promise<string> {
    const [stored] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'fact',
      content: { subject, predicate, object },
      ...(namespace !== undefined ? { namespace } : {}),
    }], { permit }));
    return stored!.id;
  }

  async function writeEntity(
    service: MemoryService,
    name: string,
    options: {
      properties?: Record<string, unknown>;
      namespace?: string;
      metadata?: Record<string, unknown>;
    } = {},
  ): Promise<string> {
    const [stored] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'entity',
      content: {
        entityType: 'organization',
        name,
        ...(options.properties !== undefined ? { properties: options.properties } : {}),
      },
      ...(options.namespace !== undefined ? { namespace: options.namespace } : {}),
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
    }], { permit }));
    return stored!.id;
  }

  it('无实体命中时使用 normalized literal，同时匹配 fact subject/object', async () => {
    const service = await makeService();
    const subjectHit = await writeFact(
      service,
      '  ＡＣＭＥ   Corp  ',
      'subject value',
      'subject-marker',
    );
    const objectHit = await writeFact(
      service,
      'deployment',
      '「 Ｍｅｂｕｌａｒ 」',
      'object-marker',
    );

    await expectQueryAndSearch(service, {
      query: 'subject-marker',
      filters: { entity: 'acme corp' },
    }, [subjectHit]);
    await expectQueryAndSearch(service, {
      query: 'object-marker',
      filters: { entity: ' MEBULAR ' },
    }, [objectHit]);
    await expectPureFactFilter(service, '「 ＡＣＭＥ   CORP 」', [subjectHit]);
    await expectPureFactFilter(service, 'mebular', [objectHit]);
  });

  it('空串/空白/纯包围标点 fail-closed：拒绝全部 fact，非 fact 不受影响', async () => {
    const service = await makeService();
    await writeFact(service, 'any-subject', 'empty-entity-marker fact', 'empty-entity-marker');
    const [episode] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'episode',
      content: {
        episodeType: 'task',
        title: 'Empty Entity Filter',
        content: 'empty-entity-marker episode',
      },
    }], { permit }));

    for (const entity of ['', '   ', '「」']) {
      // 同一词法查询中 fact 被 empty set 拒绝，episode 仍按原有规则返回。
      await expectQueryAndSearch(service, {
        query: 'empty-entity-marker',
        filters: { entity },
      }, [episode!.id]);
      await expectPureFactFilter(service, entity, []);
    }

    const pureEpisode = await service.query({
      types: ['episode'],
      filters: { entity: '' },
    });
    expect(pureEpisode.memories.map((memory) => memory.id)).toEqual([episode!.id]);
  });

  it('唯一实体的 properties.aliases/entityKey 展开全部键；name-only 旧实体仍可匹配', async () => {
    const service = await makeService();
    await writeEntity(service, 'Acme', {
      properties: { aliases: ['Acme-Corp'], entityKey: 'ACME-HQ' },
    });
    const nameHit = await writeFact(service, 'Acme', 'name value', 'alias-marker');
    const aliasHit = await writeFact(service, 'acme-corp', 'alias value', 'alias-marker');
    const keyHit = await writeFact(service, 'deployment', '「 ＡＣＭＥ－ＨＱ 」', 'alias-marker');

    // 从 alias 进入，应同时命中 name、alias 与 entityKey 形态的 subject/object。
    await expectQueryAndSearch(service, {
      query: 'alias-marker',
      filters: { entity: '  ＡＣＭＥ－ＣＯＲＰ  ' },
    }, [nameHit, aliasHit, keyHit]);
    await expectPureFactFilter(service, 'acme-corp', [nameHit, aliasHit, keyHit]);

    // 从 entityKey 进入使用同一次解析策略与同一组键，不选择其他实体。
    await expectQueryAndSearch(service, {
      query: 'alias-marker',
      filters: { entity: '「 ＡＣＭＥ－ＨＱ 」' },
    }, [nameHit, aliasHit, keyHit]);

    await writeEntity(service, 'Legacy Only');
    const legacyHit = await writeFact(
      service,
      'legacy subject',
      '  ＬＥＧＡＣＹ   ONLY  ',
      'legacy-marker',
    );
    await expectQueryAndSearch(service, {
      query: 'legacy-marker',
      filters: { entity: 'legacy only' },
    }, [legacyHit]);
    await expectPureFactFilter(service, '「 ＬＥＧＡＣＹ  ONLY 」', [legacyHit]);
  });

  it('同名/同 alias 多实体不合并、不选边，只保留 normalized literal 且结果稳定', async () => {
    const service = await makeService();
    await writeEntity(service, 'Shared Name', {
      properties: { aliases: ['shared-alias'], entityKey: 'alpha-key' },
    });
    await writeEntity(service, 'Shared Name', {
      properties: { aliases: ['shared-alias'], entityKey: 'beta-key' },
    });
    const literalAlias = await writeFact(
      service,
      'shared-alias',
      'literal alias',
      'ambiguity-marker',
    );
    const literalName = await writeFact(
      service,
      'Shared Name',
      'literal name',
      'ambiguity-marker',
    );
    await writeFact(service, 'alpha-key', 'alpha value', 'ambiguity-marker');
    await writeFact(service, 'other', 'beta-key', 'ambiguity-marker');

    const request = { query: 'ambiguity-marker', filters: { entity: 'shared-alias' } };
    const first = await service.query(request);
    const second = await service.query(request);
    expect(first.memories.map((memory) => memory.id)).toEqual([literalAlias]);
    expect(second.memories.map((memory) => memory.id)).toEqual(first.memories.map((memory) => memory.id));
    expect(memoryIds(await service.search(request))).toEqual([literalAlias]);
    await expectPureFactFilter(service, '「 SHARED-ALIAS 」', [literalAlias]);

    // 同名实体同样 fail closed 到 literal，不把两个实体的 entityKey 合并进来。
    await expectQueryAndSearch(service, {
      query: 'ambiguity-marker',
      filters: { entity: 'shared name' },
    }, [literalName]);
    await expectPureFactFilter(service, 'SHARED   NAME', [literalName]);
  });

  it('alias 只在当前 namespace/ACL eligible 实体内展开', async () => {
    const service = await makeService();
    await writeEntity(service, 'Outside Canonical', {
      namespace: 'team-b',
      properties: { aliases: ['outside-alias'] },
    });
    const inScopeLiteral = await writeFact(
      service,
      'outside-alias',
      'literal remains eligible',
      'scope-marker',
      'team-a',
    );
    const inScopeCanonical = await writeFact(
      service,
      'Outside Canonical',
      'must not be reached through team-b alias',
      'scope-marker',
      'team-a',
    );
    await writeFact(
      service,
      'Outside Canonical',
      'outside fact',
      'scope-marker',
      'team-b',
    );

    const scopedRequest = {
      query: 'scope-marker',
      domains: ['team-a'],
      filters: { entity: 'outside-alias' },
    };
    // 域外 alias 不展开到 canonical name；normalized literal 自身仍可按普通 fact 值命中。
    await expectQueryAndSearch(service, scopedRequest, [inScopeLiteral]);
    await expectPureFactFilter(service, 'outside-alias', [inScopeLiteral], { domains: ['team-a'] });
    expect(memoryIds(await service.query(scopedRequest))).not.toContain(inScopeCanonical);

    await writeEntity(service, 'Internal Canonical', {
      namespace: 'team-a',
      properties: { aliases: ['internal-alias'] },
      metadata: { internal: true },
    });
    await writeFact(
      service,
      'Internal Canonical',
      'internal alias must not expand',
      'internal-scope-marker',
      'team-a',
    );
    await expectQueryAndSearch(service, {
      query: 'internal-scope-marker',
      domains: ['team-a'],
      filters: { entity: 'internal-alias' },
    }, []);

    await writeEntity(service, 'Archived Canonical', {
      namespace: 'team-a',
      properties: { aliases: ['archived-alias'] },
      metadata: { archivedAt: Date.now() },
    });
    const archivedAliasFact = await writeFact(
      service,
      'Archived Canonical',
      'archived entity alias eligibility',
      'archived-scope-marker',
      'team-a',
    );
    const archivedRequest = {
      query: 'archived-scope-marker',
      domains: ['team-a'],
      filters: { entity: 'archived-alias' },
    };
    await expectQueryAndSearch(service, archivedRequest, []);
    await expectQueryAndSearch(service, { ...archivedRequest, includeArchived: true }, [archivedAliasFact]);

    const deletedEntity = await writeEntity(service, 'Deleted Canonical', {
      namespace: 'team-a',
      properties: { aliases: ['deleted-alias'] },
    });
    await writeFact(
      service,
      'Deleted Canonical',
      'deleted entity alias must not expand',
      'deleted-scope-marker',
      'team-a',
    );
    await withLegacyPermit(service, (permit) => service.delete([deletedEntity], { permit }));
    await expectQueryAndSearch(service, {
      query: 'deleted-scope-marker',
      domains: ['team-a'],
      filters: { entity: 'deleted-alias' },
    }, []);
  });

  it('filters.entity 不影响非 fact 节点，也不把词法命中伪装成实体匹配', async () => {
    const service = await makeService();
    const entity = await writeEntity(service, 'Entity Lexical Hit');
    const [episode] = await withLegacyPermit(service, (permit) => service.writeRecords([{
      kind: 'episode',
      content: {
        episodeType: 'task',
        title: 'Entity Filter Nonfact',
        content: 'nonfact-marker episode',
      },
    }], { permit }));
    const excludedFact = await writeFact(
      service,
      'other',
      'nonfact-marker fact',
      'nonfact-marker',
    );

    // entity/episode 仍可因自身词法内容命中；entity filter 只排除 fact。
    await expectQueryAndSearch(service, {
      query: 'nonfact-marker',
      filters: { entity: 'no-such-entity' },
    }, [episode!.id]);
    expect(memoryIds(await service.query({
      query: 'nonfact-marker',
      filters: { entity: 'no-such-entity' },
    }))).not.toContain(excludedFact);

    const entityResult = await service.query({
      query: 'Entity Lexical Hit',
      filters: { entity: 'no-such-entity' },
    });
    expect(entityResult.memories.map((memory) => memory.id)).toContain(entity);

    // 无 query 的纯 filter 路径也保持非 fact 的既有行为。
    const pureEpisode = await service.query({
      types: ['episode'],
      filters: { entity: 'no-such-entity' },
    });
    expect(pureEpisode.memories.map((memory) => memory.id)).toEqual([episode!.id]);
  });

  it('alias/object 过滤在向量候选 limit 前生效', async () => {
    const index = new FakeVectorIndex();
    const service = await makeService(index);
    await writeEntity(service, 'Vector Acme', {
      properties: { aliases: ['vector-acme-alias'] },
    });

    const noise: string[] = [];
    for (let position = 0; position < 60; position += 1) {
      noise.push(await writeFact(service, 'other', `noise ${position}`, 'vector-noise'));
    }
    const wanted = await writeFact(service, 'unrelated', 'Vector Acme', 'vector-wanted');
    index.order.push(...noise, wanted);

    const result = await service.query({
      query: 'zzz-vector-only-entity-filter',
      limit: 1,
      filters: { entity: 'vector-acme-alias' },
    });
    expect(result.totalMatches).toBe(1);
    expect(result.memories.map((memory) => memory.id)).toEqual([wanted]);
  }, 180000);
});

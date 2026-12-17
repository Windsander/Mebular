// C2.2 Predicate cardinality registry（builtin/config 覆盖/domain 优先/config 自身冲突 fail-closed/发现）。
import { describe, it, expect } from '@jest/globals';
import {
  BUILTIN_FUNCTIONAL_PREDICATES,
  CARDINALITY_REGISTRY_ERROR_CONFLICT,
  PredicateCardinalityRegistry,
  createPredicateCardinalityRegistry,
  discoverPredicateCardinality,
  parseFactCardinalityConfig,
  parseTopLevelJsonEntries,
} from '../../packages/mcp/src/predicate-cardinality.mjs';

describe('C2.2 Predicate cardinality registry', () => {
  it('builtin 默认仅明确单值常见谓词（global functional）；未知 predicate conservatively unknown', () => {
    const registry = createPredicateCardinalityRegistry();
    expect(registry.version).toBe(1);
    expect(registry.registryError).toBeNull();
    for (const predicate of ['timezone', 'locale', 'preferredLanguage', 'preferredName', 'theme', 'localPort']) {
      expect(BUILTIN_FUNCTIONAL_PREDICATES).toContain(predicate);
      expect(registry.lookup('default', predicate)).toMatchObject({
        predicate,
        cardinality: 'functional',
        source: 'builtin',
        version: 1,
      });
    }
    expect(registry.lookup('default', 'freeForm')).toMatchObject({
      cardinality: 'unknown',
      source: 'fallback',
    });
    // 大小写/空白严格精确匹配，不做 trim/case fold
    expect(registry.lookup('default', 'Timezone').cardinality).toBe('unknown');
    expect(registry.lookup('default', ' timezone').cardinality).toBe('unknown');
  });

  it('config 覆盖同 scope builtin（记录 source=config）；domain 限定覆盖 global；config 冲突才 fail-closed', () => {
    const registry = createPredicateCardinalityRegistry({
      config: {
        memoryRuntime: {
          factCardinality: {
            timezone: 'multi',
            favoriteColor: 'functional',
            projectStack: { cardinality: 'multi', domains: ['default', 'task:t1'] },
            locale: { cardinality: 'multi', domains: ['agent:a'] },
          },
        },
      },
    });
    expect(registry.registryError).toBeNull();
    expect(registry.lookup('default', 'timezone')).toMatchObject({
      cardinality: 'multi', source: 'config',
    });
    expect(registry.lookup('default', 'favoriteColor')).toMatchObject({
      cardinality: 'functional', source: 'config',
    });
    // domain-specific overrides global (both builtin and config)
    expect(registry.lookup('default', 'projectStack')).toMatchObject({ cardinality: 'multi', source: 'config' });
    expect(registry.lookup('other', 'projectStack').cardinality).toBe('unknown');
    expect(registry.lookup('agent:a', 'locale')).toMatchObject({
      cardinality: 'multi', domain: 'agent:a', source: 'config',
    });
    expect(registry.lookup('default', 'locale')).toMatchObject({
      cardinality: 'functional', source: 'builtin',
    });
  });

  it('非法 config（未知值/空谓词/长度>256/非法 domains）fail closed registryError=cardinality_registry_conflict', () => {
    const cases = [
      { memoryRuntime: { factCardinality: { x: 'bogus' } } },
      { memoryRuntime: { factCardinality: { '': 'functional' } } },
      { memoryRuntime: { factCardinality: { ['p'.repeat(257)]: 'functional' } } },
      { memoryRuntime: { factCardinality: { x: { cardinality: 'multi', domains: [] } } } },
      { memoryRuntime: { factCardinality: { x: { cardinality: 'multi', domains: [''] } } } },
      { memoryRuntime: { factCardinality: { x: { cardinality: 'nope' } } } },
      { memoryRuntime: { factCardinality: ['x'] } },
    ];
    for (const config of cases) {
      const registry = createPredicateCardinalityRegistry({ config });
      expect(registry.registryError).toBe(CARDINALITY_REGISTRY_ERROR_CONFLICT);
    }
    // builtin 仍然完整保留（fail closed 但元数据不丢）
    const errRegistry = createPredicateCardinalityRegistry({
      config: { memoryRuntime: { factCardinality: { timezone: 'bad' } } },
    });
    expect(errRegistry.lookup('default', 'timezone').cardinality).toBe('functional');
  });

  it('env override JSON 保留重复 key 检测：同 scope 矛盾 -> registryError；同值重复幂等；非法 JSON -> 错误', () => {
    expect(parseTopLevelJsonEntries('{"a":"functional","a":"multi"}')).toEqual([
      ['a', 'functional'], ['a', 'multi'],
    ]);
    const conflict = createPredicateCardinalityRegistry({
      env: { MEBULAR_FACT_CARDINALITY: '{"favoriteFood":"functional","favoriteFood":"multi"}' },
    });
    expect(conflict.registryError).toBe(CARDINALITY_REGISTRY_ERROR_CONFLICT);
    const same = createPredicateCardinalityRegistry({
      env: { MEBULAR_FACT_CARDINALITY: '{"favoriteFood":"multi","favoriteFood":"multi"}' },
    });
    expect(same.registryError).toBeNull();
    expect(same.lookup('default', 'favoriteFood')).toMatchObject({ cardinality: 'multi', source: 'config' });
    const invalidJson = createPredicateCardinalityRegistry({
      env: { MEBULAR_FACT_CARDINALITY: '{"x":' },
    });
    expect(invalidJson.registryError).toBe(CARDINALITY_REGISTRY_ERROR_CONFLICT);
    const parsed = parseFactCardinalityConfig({
      env: { MEBULAR_FACT_CARDINALITY: '{"x":{"cardinality":"functional","domains":["default"]}}' },
    });
    expect(parsed).toMatchObject({
      ok: true,
      source: 'env',
      declarations: [{ predicate: 'x', domain: 'default', cardinality: 'functional' }],
    });
  });

  it('updateConfig 变化时 version 单调递增；相同配置不递增；env override 优先于 config', () => {
    const registry = new PredicateCardinalityRegistry({ config: { memoryRuntime: { factCardinality: { x: 'multi' } } } });
    expect(registry.version).toBe(1);
    const same = registry.updateConfig({ config: { memoryRuntime: { factCardinality: { x: 'multi' } } } });
    expect(same.changed).toBe(false);
    expect(registry.version).toBe(1);
    const changed = registry.updateConfig({ config: { memoryRuntime: { factCardinality: { x: 'functional', y: 'multi' } } } });
    expect(changed).toMatchObject({ changed: true, version: 2, registryError: null });
    expect(registry.lookup('default', 'x').cardinality).toBe('functional');
    expect(registry.lookup('default', 'y').cardinality).toBe('multi');
    const envOverride = registry.updateConfig({
      config: { memoryRuntime: { factCardinality: { x: 'multi' } } },
      env: { MEBULAR_FACT_CARDINALITY: '{"x":"functional"}' },
    });
    expect(envOverride.changed).toBe(true);
    expect(registry.version).toBe(3);
    expect(registry.lookup('default', 'x').cardinality).toBe('functional');
  });

  it('发现扫描仅统计计数/建议，不改 registry；显式 functional 观测到多值 -> warning predicate_cardinality_observed_multi', () => {
    const registry = createPredicateCardinalityRegistry({
      config: { memoryRuntime: { factCardinality: { projectTool: 'functional' } } },
    });
    const before = registry.stats();
    const factIndex = {
      state: 'ready',
      byDomainKey: new Map([
        ['default', new Map([
          ['project\u0000timezone', [
            { lifecycleState: 'active', validTo: 9999999999999, predicateKey: 'timezone', objectKey: 'UTC' },
            { lifecycleState: 'active', validTo: 9999999999999, predicateKey: 'timezone', objectKey: 'CET' },
            { lifecycleState: 'retired', validTo: 9999999999999, predicateKey: 'timezone', objectKey: 'OLD' },
          ]],
          ['project\u0000projectTool', [
            { lifecycleState: 'active', validTo: 9999999999999, predicateKey: 'projectTool', objectKey: 'a' },
            { lifecycleState: 'active', validTo: 9999999999999, predicateKey: 'projectTool', objectKey: 'b' },
          ]],
          ['project\u0000customMulti', [
            { lifecycleState: 'active', validTo: 9999999999999, predicateKey: 'customMulti', objectKey: 'a' },
            { lifecycleState: 'active', validTo: 9999999999999, predicateKey: 'customMulti', objectKey: 'b' },
          ]],
        ])],
      ]),
    };
    const discovery = discoverPredicateCardinality({ registry, factIndex, now: 1000 });
    expect(discovery.available).toBe(true);
    expect(discovery.count).toBe(3);
    expect(discovery.unknownPredicateCount).toBe(1);
    expect(discovery.observedMultiCount).toBe(3);
    expect(discovery.explicitFunctionalObservedMulti).toBe(2); // timezone(builtin functional) + projectTool(config functional)
    expect(discovery.warnings).toEqual(['predicate_cardinality_observed_multi']);
    const timezone = discovery.predicates.find((entry) => entry.predicate === 'timezone');
    expect(timezone).toMatchObject({ activeObjects: 2, activeNodes: 2, observed: 'multi', cardinality: 'functional' });
    expect(JSON.stringify(discovery)).not.toContain('UTC');
    // registry 不被发现修改
    expect(registry.stats()).toEqual(before);
    expect(discoverPredicateCardinality({ registry, factIndex: { state: 'stale' }, now: 1000 })).toMatchObject({
      available: false, count: 0, unknownPredicateCount: 0,
    });
  });
});

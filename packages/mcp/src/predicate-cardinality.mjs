// C2.2 Predicate cardinality registry（capability 内存，不持久化、不改 graph）。
//
// - builtin 默认只登记明确单值常见谓词（global functional）；
// - config memoryRuntime.factCardinality / env MEBULAR_FACT_CARDINALITY (JSON)：
//   config 覆盖同 scope builtin；domain 限定覆盖 global；
//   仅 config 自身同 scope 冲突矛盾/非法值/空谓词/长度>256 才 fail closed；
// - 未注册 predicate 返回 unknown（resolver 按 multi 行为 + cardinality_unknown warning）。

export const CARDINALITY_REGISTRY_VERSION = 1;
export const CARDINALITY_REGISTRY_ERROR_CONFLICT = 'cardinality_registry_conflict';
export const MAX_PREDICATE_BYTES = 256;

export const BUILTIN_FUNCTIONAL_PREDICATES = Object.freeze([
  'timezone',
  'locale',
  'preferredLanguage',
  'preferredName',
  'theme',
  'localPort',
]);

export const BUILTIN_CARDINALITY_ENTRIES = Object.freeze(
  BUILTIN_FUNCTIONAL_PREDICATES.map((predicate) => Object.freeze({
    predicate,
    cardinality: 'functional',
    source: 'builtin',
    version: CARDINALITY_REGISTRY_VERSION,
  })),
);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function byteLength(value) {
  return Buffer.byteLength(String(value), 'utf8');
}

function entryKey(domain, predicate) {
  return `${domain ?? '*'}\u0000${predicate}`;
}

function validCardinality(value) {
  return value === 'functional' || value === 'multi';
}

function validatePredicate(predicate) {
  return typeof predicate === 'string'
    && predicate.length > 0
    && byteLength(predicate) <= MAX_PREDICATE_BYTES;
}

function validateDomain(domain) {
  return typeof domain === 'string'
    && domain.length > 0
    && domain.length <= 256;
}

/**
 * 从 JSON 文本解析顶层对象，保留重复 key 的原始值文本。
 * 仅用于 env override 的重复声明检测；非法 JSON 返回 null。
 */
export function parseTopLevelJsonEntries(text) {
  if (typeof text !== 'string') return null;
  const len = text.length;
  let i = 0;
  const skipWs = () => {
    while (i < len && (text[i] === ' ' || text[i] === '\n' || text[i] === '\r' || text[i] === '\t')) i += 1;
  };
  const skipString = () => {
    if (text[i] !== '"') return false;
    i += 1;
    while (i < len) {
      const ch = text[i];
      if (ch === '\\') { i += 2; continue; }
      if (ch === '"') { i += 1; return true; }
      i += 1;
    }
    return false;
  };
  const skipValue = () => {
    skipWs();
    if (i >= len) return false;
    const ch = text[i];
    if (ch === '"') return skipString();
    if (ch === '{') {
      i += 1;
      skipWs();
      if (text[i] === '}') { i += 1; return true; }
      for (;;) {
        skipWs();
        if (!skipString()) return false;
        skipWs();
        if (text[i] !== ':') return false;
        i += 1;
        if (!skipValue()) return false;
        skipWs();
        if (text[i] === ',') { i += 1; continue; }
        if (text[i] === '}') { i += 1; return true; }
        return false;
      }
    }
    if (ch === '[') {
      i += 1;
      skipWs();
      if (text[i] === ']') { i += 1; return true; }
      for (;;) {
        if (!skipValue()) return false;
        skipWs();
        if (text[i] === ',') { i += 1; continue; }
        if (text[i] === ']') { i += 1; return true; }
        return false;
      }
    }
    const start = i;
    while (i < len && !/[\s,\]}]/.test(text[i])) i += 1;
    return i > start;
  };
  skipWs();
  if (text[i] !== '{') return null;
  i += 1;
  skipWs();
  const entries = [];
  if (text[i] === '}') {
    i += 1;
    skipWs();
    return i === len ? entries : null;
  }
  for (;;) {
    skipWs();
    const start = i;
    if (!skipString()) return null;
    let key;
    try {
      key = JSON.parse(text.slice(start, i));
    } catch {
      return null;
    }
    skipWs();
    if (text[i] !== ':') return null;
    i += 1;
    skipWs();
    const valueStart = i;
    if (!skipValue()) return null;
    const valueEnd = i;
    let value;
    try {
      value = JSON.parse(text.slice(valueStart, valueEnd));
    } catch {
      return null;
    }
    entries.push([key, value]);
    skipWs();
    if (text[i] === ',') { i += 1; continue; }
    if (text[i] === '}') {
      i += 1;
      skipWs();
      return i === len ? entries : null;
    }
    return null;
  }
}

/**
 * 解析 config/env 为声明列表。
 * 返回 { ok, declarations, error }；error 为稳定 code（不泄漏配置正文）。
 */
export function parseFactCardinalityConfig({ config, env } = {}) {
  const envRaw = typeof env?.MEBULAR_FACT_CARDINALITY === 'string'
    ? env.MEBULAR_FACT_CARDINALITY.trim()
    : '';
  let rawEntries = [];
  let source = 'config';
  if (envRaw.length > 0) {
    source = 'env';
    const parsed = parseTopLevelJsonEntries(envRaw);
    if (!parsed) {
      return { ok: false, declarations: [], error: 'invalid_json', source };
    }
    rawEntries = parsed;
  } else {
    const raw = config?.memoryRuntime?.factCardinality;
    if (raw === undefined || raw === null) {
      return { ok: true, declarations: [], source };
    }
    if (!isPlainObject(raw)) {
      return { ok: false, declarations: [], error: 'invalid_config', source };
    }
    rawEntries = Object.entries(raw);
  }

  const declarations = [];
  for (const [predicate, value] of rawEntries) {
    if (!validatePredicate(predicate)) {
      return { ok: false, declarations: [], error: 'invalid_predicate', source };
    }
    if (typeof value === 'string') {
      if (!validCardinality(value)) {
        return { ok: false, declarations: [], error: 'invalid_cardinality', source };
      }
      declarations.push({ predicate, domain: null, cardinality: value });
      continue;
    }
    if (!isPlainObject(value)) {
      return { ok: false, declarations: [], error: 'invalid_value', source };
    }
    if (!validCardinality(value.cardinality)) {
      return { ok: false, declarations: [], error: 'invalid_cardinality', source };
    }
    if (value.domains === undefined || value.domains === null) {
      declarations.push({ predicate, domain: null, cardinality: value.cardinality });
      continue;
    }
    if (!Array.isArray(value.domains) || value.domains.length === 0) {
      return { ok: false, declarations: [], error: 'invalid_domains', source };
    }
    const domains = [];
    for (const domain of value.domains) {
      if (!validateDomain(domain)) {
        return { ok: false, declarations: [], error: 'invalid_domains', source };
      }
      if (!domains.includes(domain)) domains.push(domain);
    }
    for (const domain of domains) {
      declarations.push({ predicate, domain, cardinality: value.cardinality });
    }
  }
  return { ok: true, declarations, source };
}

function registrySignature(config, env) {
  const rawEnv = typeof env?.MEBULAR_FACT_CARDINALITY === 'string'
    ? env.MEBULAR_FACT_CARDINALITY.trim()
    : '';
  if (rawEnv.length > 0) return `env:${rawEnv}`;
  const raw = config?.memoryRuntime?.factCardinality;
  if (raw === undefined || raw === null) return 'default';
  try {
    return `config:${JSON.stringify(raw)}`;
  } catch {
    return 'config:__unserializable__';
  }
}

export class PredicateCardinalityRegistry {
  constructor(options = {}) {
    this.now = options.now ?? (() => Date.now());
    this.version = CARDINALITY_REGISTRY_VERSION;
    this.registryError = null;
    this.entries = new Map();
    this.#signature = registrySignature(options.config, options.env);
    this.#applyConfig(options.config, options.env, this.version);
  }

  #signature;
  #sources = { configCount: 0, builtinCount: BUILTIN_FUNCTIONAL_PREDICATES.length, source: 'default' };

  #applyConfig(config, env, version) {
    const entries = new Map();
    for (const builtin of BUILTIN_CARDINALITY_ENTRIES) {
      entries.set(entryKey(undefined, builtin.predicate), {
        ...builtin,
        version,
      });
    }
    const parsed = parseFactCardinalityConfig({ config, env });
    if (!parsed.ok) {
      this.entries = entries;
      this.version = version;
      this.registryError = CARDINALITY_REGISTRY_ERROR_CONFLICT;
      this.#sources = {
        configCount: 0,
        builtinCount: BUILTIN_FUNCTIONAL_PREDICATES.length,
        source: parsed.source ?? 'config',
      };
      return;
    }
    const declaredScopes = new Map();
    for (const decl of parsed.declarations) {
      // global 与 domain 是不同 scope；这里用统一 key 检测同 scope 重复声明。
      const scopeKey = `${decl.domain === null ? '*' : decl.domain}\u0000${decl.predicate}`;
      const existing = declaredScopes.get(scopeKey);
      if (existing && existing.cardinality !== decl.cardinality) {
        this.entries = entries;
        this.version = version;
        this.registryError = CARDINALITY_REGISTRY_ERROR_CONFLICT;
        this.#sources = {
          configCount: 0,
          builtinCount: BUILTIN_FUNCTIONAL_PREDICATES.length,
          source: parsed.source ?? 'config',
        };
        return;
      }
      if (!existing) declaredScopes.set(scopeKey, decl);
      const mapKey = entryKey(decl.domain, decl.predicate);
      entries.set(mapKey, {
        predicate: decl.predicate,
        ...(decl.domain !== null ? { domain: decl.domain } : {}),
        cardinality: decl.cardinality,
        source: 'config',
        version,
      });
    }
    this.entries = entries;
    this.version = version;
    this.registryError = null;
    this.#sources = {
      configCount: new Set(parsed.declarations.map((d) => `${d.domain ?? '*'}\u0000${d.predicate}`)).size,
      builtinCount: BUILTIN_FUNCTIONAL_PREDICATES.length,
      source: parsed.source ?? 'config',
    };
  }

  /** config/env 变化时单调递增 version 并重建；返回是否变化。 */
  updateConfig({ config, env } = {}) {
    const nextSignature = registrySignature(config, env);
    if (nextSignature === this.#signature) {
      return { changed: false, version: this.version, registryError: this.registryError };
    }
    this.#signature = nextSignature;
    const previousError = this.registryError;
    this.#applyConfig(config, env, this.version + 1);
    return {
      changed: true,
      version: this.version,
      registryError: this.registryError,
      previousError,
    };
  }

  /**
   * 查询 cardinality：domain 限定优先于 global；未注册 -> unknown（保守按 multi 行为）。
   * `domain` 可为 null/undefined（按 global 查询）。
   */
  lookup(domain, predicate) {
    if (typeof predicate !== 'string') {
      return { predicate: String(predicate ?? ''), cardinality: 'unknown', source: 'fallback', version: this.version };
    }
    if (typeof domain === 'string' && domain.length > 0) {
      const specific = this.entries.get(entryKey(domain, predicate));
      if (specific) return { ...specific };
    }
    const global = this.entries.get(entryKey(undefined, predicate));
    if (global) return { ...global };
    return {
      predicate,
      cardinality: 'unknown',
      source: 'fallback',
      version: this.version,
    };
  }

  isFunctional(domain, predicate) {
    return this.lookup(domain, predicate).cardinality === 'functional';
  }

  /** 未知 predicate 计数（对给定 predicate 列表/迭代去重）。 */
  unknownPredicateCount(predicates = []) {
    let count = 0;
    const seen = new Set();
    for (const entry of predicates) {
      const predicate = typeof entry === 'string' ? entry : entry?.predicate;
      if (typeof predicate !== 'string' || seen.has(predicate)) continue;
      seen.add(predicate);
      if (this.lookup(entry?.domain, predicate).cardinality === 'unknown') count += 1;
    }
    return count;
  }

  stats() {
    const counts = { functional: 0, multi: 0, unknown: 0 };
    for (const entry of this.entries.values()) {
      if (entry.source === 'builtin') counts[entry.cardinality] += 1;
      else counts[entry.cardinality] += 1;
    }
    return {
      version: this.version,
      registryVersion: this.version,
      registryError: this.registryError,
      entries: this.entries.size,
      builtinCount: this.#sources.builtinCount,
      configCount: this.#sources.configCount,
      source: this.#sources.source,
      counts,
    };
  }

  /** 仅诊断/测试：导出只含元数据的条目快照。 */
  describe() {
    return [...this.entries.values()]
      .map((entry) => ({ ...entry }))
      .sort((a, b) => (a.predicate.localeCompare(b.predicate)
        || String(a.domain ?? '').localeCompare(String(b.domain ?? ''))));
  }
}

/** 创建默认 registry（builtin + config/env）。 */
export function createPredicateCardinalityRegistry(options = {}) {
  return new PredicateCardinalityRegistry(options);
}

/**
 * 只读发现：扫描 FactIndex 现有条目统计每个 (domain,predicate) 活跃 object 数。
 * 不修改 registry/graph，不返回 object 原文（只返回谓词/计数/建议）。
 */
export function discoverPredicateCardinality({ registry, factIndex, now = Date.now(), maxSuggestions = 100 } = {}) {
  if (!factIndex || factIndex.state !== 'ready' || !(factIndex.byDomainKey instanceof Map)) {
    return {
      available: false,
      count: 0,
      unknownPredicateCount: 0,
      observedMultiCount: 0,
      explicitFunctionalObservedMulti: 0,
      predicates: [],
      warnings: [],
    };
  }
  const byPredicate = new Map();
  for (const [domain, buckets] of factIndex.byDomainKey.entries()) {
    if (!(buckets instanceof Map)) continue;
    for (const entries of buckets.values()) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || entry.lifecycleState !== 'active') continue;
        const validTo = typeof entry.validTo === 'number' ? entry.validTo : 9999999999999;
        if (!(validTo > now)) continue;
        const key = `${domain}\u0000${entry.predicateKey}`;
        let bucket = byPredicate.get(key);
        if (!bucket) {
          bucket = { domain, predicate: entry.predicateKey, activeNodes: 0, objects: new Set() };
          byPredicate.set(key, bucket);
        }
        bucket.activeNodes += 1;
        bucket.objects.add(entry.objectKey);
      }
    }
  }
  let observedMultiCount = 0;
  let explicitFunctionalObservedMulti = 0;
  let unknownPredicateCount = 0;
  const predicates = [];
  for (const bucket of byPredicate.values()) {
    const activeObjects = bucket.objects.size;
    const observed = activeObjects > 1 ? 'multi' : 'single';
    const info = registry?.lookup
      ? registry.lookup(bucket.domain, bucket.predicate)
      : { cardinality: 'unknown', source: 'fallback' };
    if (info.cardinality === 'unknown') unknownPredicateCount += 1;
    if (activeObjects > 1) observedMultiCount += 1;
    if (activeObjects > 1 && info.cardinality === 'functional') explicitFunctionalObservedMulti += 1;
    predicates.push({
      domain: bucket.domain,
      predicate: bucket.predicate,
      activeNodes: bucket.activeNodes,
      activeObjects,
      observed,
      cardinality: info.cardinality,
      source: info.source,
      ...(activeObjects > 1 && info.cardinality === 'unknown' ? { suggestion: 'consider_multi' } : {}),
    });
  }
  predicates.sort((a, b) => (
    (b.activeObjects - a.activeObjects)
    || a.domain.localeCompare(b.domain)
    || a.predicate.localeCompare(b.predicate)
  ));
  return {
    available: true,
    count: predicates.length,
    unknownPredicateCount,
    observedMultiCount,
    explicitFunctionalObservedMulti,
    predicates: predicates.slice(0, Math.max(0, Math.trunc(maxSuggestions))),
    warnings: explicitFunctionalObservedMulti > 0 ? ['predicate_cardinality_observed_multi'] : [],
  };
}

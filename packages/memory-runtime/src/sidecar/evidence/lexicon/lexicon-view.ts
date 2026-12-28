import { createHash } from 'node:crypto';
import { HARD_LIMITS } from './hard-limits.js';
import type { LexiconAstNode } from './hard-limits.js';
export type { LexiconAstNode, LexiconAstParams } from './hard-limits.js';
import type { StepBudget } from './step-budget.js';

export const MERGE_SEMANTICS_VERSION = 'unified-lexicon-merge-semantics-v4.1';
export const NON_SEED_GRAMMAR_VERSION = 'evidence-lexicon-v4';
export const ACTIVE_COMPOSITION_HASH_DOMAIN = 'evidence-active-lexicon-v4';

export interface LexiconCompatibility {
  readonly grammarVersion: string;
  readonly grammarHash: string;
  readonly categoryMetaHash: string;
  readonly categoryRegistryHash: string;
  readonly parserSemanticsHash: string;
  readonly opcodeSetVersion: string;
  readonly rulePrefix: string;
  readonly normalizationVersion: string;
  readonly unicodeVersion: string;
  readonly trustPolicyVersion: string;
  readonly [key: string]: unknown;
}

export interface LexiconTemplateSpec {
  readonly patternId: string;
  readonly profile: 'assertion' | 'skill';
  readonly outcome: 'direct';
  readonly ruleCode: string;
  readonly priority: number;
  readonly pattern: LexiconAstNode;
  readonly grammarTokens?: readonly string[];
  readonly slots?: readonly unknown[];
  readonly legacySummary?: unknown;
}

export interface LexiconBlockerSpec {
  readonly code: string;
  readonly altCodes?: readonly string[];
  readonly scope?: string;
  readonly offsetMode?: string;
  readonly condition: LexiconAstNode;
  readonly phase: string;
  readonly requiresProfile?: string;
  readonly [key: string]: unknown;
}

export interface LexiconSoftReasonSpec {
  readonly stepKind: string;
  readonly reasonCode: string;
  readonly builtinId?: string;
  readonly args?: readonly LexiconAstNode[];
  readonly ints?: readonly number[];
  readonly [key: string]: unknown;
}

export interface LexiconPolicySpec {
  readonly blockerPriority?: readonly string[];
  readonly softReasonSpecs?: readonly LexiconSoftReasonSpec[];
  readonly legacyRuleByBlocker?: Readonly<Record<string, string>>;
  readonly categoryLists?: Readonly<Record<string, readonly string[]>>;
  readonly numericParams?: Readonly<Record<string, number>>;
  readonly schedules?: Readonly<Record<string, readonly string[]>>;
  readonly setEntryRefs?: Readonly<Record<string, string>>;
  readonly charClassRefs?: Readonly<Record<string, string>>;
  readonly delimiterPairs?: readonly (readonly [string, string])[];
}

export interface LexiconAffixSpec {
  readonly forms: readonly string[];
  readonly stemTransforms: readonly string[];
  readonly targetCategories: readonly string[];
  readonly minFoldedLength: number;
}

export interface LexiconCharClassSpec {
  readonly ranges: readonly (readonly [number, number])[];
  readonly unicodeProperties?: readonly string[];
}

export interface LexiconEntry {
  readonly id: string;
  readonly version: string;
  readonly order: number;
  readonly lang: string;
  readonly kind: string;
  readonly category: string;
  readonly surfaces: readonly string[];
  readonly match?: Readonly<Record<string, unknown>>;
  readonly tokenization?: Readonly<{
    readonly strategy?: string;
    readonly participatesInCjkPrefix?: boolean;
    readonly glueClass?: string;
    readonly [key: string]: unknown;
  }>;
  readonly polarity?: string;
  readonly role?: string;
  readonly priority: number;
  readonly budget?: Readonly<Record<string, number>>;
  readonly provenance?: Readonly<Record<string, unknown>>;
  readonly template?: LexiconTemplateSpec;
  readonly blockerSpec?: LexiconBlockerSpec;
  readonly policySpec?: LexiconPolicySpec;
  readonly affixSpec?: LexiconAffixSpec;
  readonly charClassSpec?: LexiconCharClassSpec;
  readonly [key: string]: unknown;
}

export interface LexiconPack {
  readonly schemaVersion: string;
  readonly packId: string;
  readonly packVersion: string;
  readonly tier: 'canonical' | 'gray';
  readonly lang: string;
  readonly script: string;
  readonly extendsPacks: readonly unknown[];
  readonly compatibility: LexiconCompatibility;
  readonly budget: Readonly<Record<string, number>>;
  readonly entries: readonly LexiconEntry[];
  readonly provenance: Readonly<Record<string, unknown>>;
  readonly contentHash: string;
  readonly [key: string]: unknown;
}

export interface LexiconPackRecord {
  readonly packId: string;
  readonly packVersion: string;
  readonly contentHash: string;
}

export interface LexiconRegistryActivePack {
  readonly lang?: string;
  readonly packId: string;
  readonly packVersion: string;
  readonly contentHash: string;
  readonly createdAtEpochMs?: number;
  readonly expiresAtEpochMs?: number;
}

export interface LexiconRegistry {
  readonly schemaVersion: string;
  readonly registryVersion: string;
  readonly activeCanonical: readonly LexiconRegistryActivePack[];
  readonly activeGray: readonly LexiconRegistryActivePack[];
  readonly canonicalEnabledLanguages: readonly string[];
  readonly grayObservationLanguages: readonly string[];
  readonly fallbackCanonicalCompositionHash: string;
  readonly budgetPolicyHash: string;
  readonly parserSemanticsHash: string;
  readonly mergeSemanticsVersion: string;
  readonly [key: string]: unknown;
}

export interface LexiconSchedules {
  readonly positiveAssertionTemplateOrder: readonly string[];
  readonly positiveSkillTemplateOrder: readonly string[];
  readonly coreStructureTemplateOrder: readonly string[];
  readonly blockerPhaseValuePre: readonly string[];
  readonly blockerPhaseFormatting: readonly string[];
  readonly blockerPhaseExtraUnanchoredPre: readonly string[];
  readonly blockerPhaseSentenceMain: readonly string[];
  readonly blockerPhaseStructuralState: readonly string[];
  readonly blockerPhaseCandidateClause: readonly string[];
  readonly [key: string]: readonly string[];
}

export interface LexiconPolicy {
  blockerPriority: readonly string[];
  softReasonSpecs: readonly LexiconSoftReasonSpec[];
  legacyRuleByBlocker: Record<string, string>;
  categoryLists: Record<string, readonly string[]>;
  numericParams: Record<string, number>;
  schedules: LexiconSchedules;
  delimiterPairs: readonly (readonly [string, string])[];
  setEntryRefs: Record<string, string>;
  charClassRefs: Record<string, string>;
}

export interface BuildLexiconViewOptions {
  readonly tierMode?: 'canonical' | 'gray';
  readonly seedActiveRecords?: readonly LexiconPackRecord[];
  readonly seedContentHashes?: readonly string[];
  readonly maxDecisionSharedSteps?: number;
}

export interface LexiconView {
  readonly packs: LexiconPack[];
  readonly entriesById: Map<string, LexiconEntry>;
  readonly entryOwnerPackId: Map<string, string>;
  readonly catLists: Record<string, readonly string[]>;
  readonly categoryOrder: string[];
  readonly catRoles: Record<string, string>;
  readonly catLangs: Record<string, string>;
  readonly charClassRanges: Map<string, Uint32Array>;
  readonly policy: LexiconPolicy;
  readonly compatibility: LexiconCompatibility;
  readonly activeCompositionHash: string;
  readonly activePackRecords: LexiconPackRecord[];
  readonly isSeed: boolean;
  readonly decisionGrammarVersion: string;
  readonly decisionGrammarHash: string;
  readonly cjkPrefixSurfaces: string[];
  readonly closedIndexSet: Set<string>;
  readonly maxDecisionSharedSteps: number;
  isB1ClosedWord(s: string): boolean;
  resolveEntryRef(refStr: string): LexiconEntry;
  getEntry(idOrRef: string): LexiconEntry | undefined;
  num(key: string): number;
  cats(key: string): readonly string[];
  cat(key: string, idx?: number): string;
  setRefId(key: string): string;
  ccRefId(key: string): string;
  hasCat(cat: string, s: string, budget?: StepBudget): boolean;
  listCat(cat: string): readonly string[];
  hasSet(id: string, s: string, budget?: StepBudget): boolean;
  listSet(id: string): readonly string[];
  setForArg(id: string): Set<string>;
  setEntryFirst(id: string): string;
  ccHas(ccId: string, chOrCp: string | number | undefined, budget?: StepBudget): boolean;
  ccKeySetForKey(key: string): Set<number>;
  ccKeyHas(key: string, chOrCp: string | number | undefined, budget?: StepBudget): boolean;
  ccFirstCpKey(key: string): number;
}

const utf8Cmp = (a: unknown, b: unknown): number =>
  Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'));

export function comparePackTuple(a: LexiconPackRecord, b: LexiconPackRecord): number {
  return utf8Cmp(a.packId, b.packId) || utf8Cmp(a.contentHash, b.contentHash) || utf8Cmp(a.packVersion, b.packVersion);
}

export function canonicalJsonStrict(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new Error('canonicalJsonStrict non-safe-integer');
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJsonStrict).join(',')}]`;
  if (typeof value === 'object') {
    if (value === undefined) throw new Error('canonicalJsonStrict undefined value');
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort((a, b) => utf8Cmp(a, b));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStrict(record[k])}`).join(',')}}`;
  }
  throw new Error(`canonicalJsonStrict unsupported type ${typeof value}`);
}

export function computePackContentHash(pack: LexiconPack): string {
  const rest: Record<string, unknown> = { ...pack };
  delete rest.contentHash;
  return createHash('sha256').update(`mebular-unified-lexicon-pack-v1\n${pack.packVersion}\n${canonicalJsonStrict(rest)}`, 'utf8').digest('hex');
}

export function activePackRecordsOf(packs: readonly LexiconPack[]): LexiconPackRecord[] {
  return packs
    .filter((p) => p.tier === 'canonical')
    .map((p) => ({ packId: p.packId, packVersion: p.packVersion, contentHash: p.contentHash }))
    .sort(comparePackTuple);
}

export function computeActiveCompositionHashFromRecords(
  activePackRecords: readonly LexiconPackRecord[],
  parserSemanticsHash: string,
  mergeSemanticsVersion: string = MERGE_SEMANTICS_VERSION,
): string {
  const records = [...activePackRecords].sort(comparePackTuple).map((r) => ({ packId: r.packId, packVersion: r.packVersion, contentHash: r.contentHash }));
  return createHash('sha256').update(
    `${ACTIVE_COMPOSITION_HASH_DOMAIN}\n${canonicalJsonStrict({ mergeSemanticsVersion, activePacks: records, parserSemanticsHash })}`,
    'utf8',
  ).digest('hex');
}

export function computeActiveCompositionHash(packs: readonly LexiconPack[], parserSemanticsHash: string): string {
  return computeActiveCompositionHashFromRecords(activePackRecordsOf(packs), parserSemanticsHash);
}

export function computeRecordHash(recordWithoutHash: unknown): string {
  return createHash('sha256').update(`mebular-lexicon-audit-record-v1\n${canonicalJsonStrict(recordWithoutHash)}`, 'utf8').digest('hex');
}

function rangesFromSpec(charClassSpec: LexiconCharClassSpec): Uint32Array {
  const pairs = charClassSpec.ranges.map(([a, b]) => [a, b] as [number, number]).sort((x, y) => x[0] - y[0]);
  const merged: Array<[number, number]> = [];
  for (const [a, b] of pairs) {
    const last = merged[merged.length - 1];
    if (last && a <= last[1] + 1) last[1] = Math.max(last[1], b);
    else merged.push([a, b]);
  }
  const flat = new Uint32Array(merged.length * 2);
  for (let i = 0; i < merged.length; i++) { flat[2 * i] = merged[i]![0]; flat[2 * i + 1] = merged[i]![1]; }
  return flat;
}

function deepMergeNoOverwrite(acc: Record<string, unknown>, obj: Readonly<Record<string, unknown>>, domain: string): void {
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (Object.prototype.hasOwnProperty.call(acc, k)) {
      if (canonicalJsonStrict(acc[k]) !== canonicalJsonStrict(v)) {
        throw new Error(`POLICY_KEY_CONFLICT:${domain}:${k}`);
      }
    } else {
      acc[k] = Array.isArray(v) ? [...v] : (v && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v);
    }
  }
}

export function mergePolicySpecs(policySpecs: readonly LexiconPolicySpec[]): LexiconPolicy {
  const out: {
    blockerPriority: readonly string[] | null;
    softReasonSpecs: readonly LexiconSoftReasonSpec[] | null;
    legacyRuleByBlocker: Record<string, unknown>;
    categoryLists: Record<string, unknown>;
    numericParams: Record<string, unknown>;
    schedules: Record<string, unknown>;
    delimiterPairs: readonly (readonly [string, string])[];
    setEntryRefs: Record<string, unknown>;
    charClassRefs: Record<string, unknown>;
  } = {
    blockerPriority: null,
    softReasonSpecs: null,
    legacyRuleByBlocker: {},
    categoryLists: {},
    numericParams: {},
    schedules: {},
    delimiterPairs: [],
    setEntryRefs: {},
    charClassRefs: {},
  };
  const delimMap = new Map<string, string>();
  for (const ps of policySpecs) {
    if (ps.blockerPriority && ps.blockerPriority.length > 0) {
      if (out.blockerPriority !== null && canonicalJsonStrict(out.blockerPriority) !== canonicalJsonStrict(ps.blockerPriority)) {
        throw new Error('POLICY_ARRAY_CONFLICT:blockerPriority');
      }
      out.blockerPriority = [...ps.blockerPriority];
    }
    if (Array.isArray(ps.softReasonSpecs) && ps.softReasonSpecs.length > 0) {
      if (out.softReasonSpecs !== null && canonicalJsonStrict(out.softReasonSpecs) !== canonicalJsonStrict(ps.softReasonSpecs)) {
        throw new Error('POLICY_ARRAY_CONFLICT:softReasonSpecs');
      }
      out.softReasonSpecs = JSON.parse(JSON.stringify(ps.softReasonSpecs)) as readonly LexiconSoftReasonSpec[];
    }
    deepMergeNoOverwrite(out.legacyRuleByBlocker, ps.legacyRuleByBlocker || {}, 'legacyRuleByBlocker');
    deepMergeNoOverwrite(out.categoryLists, ps.categoryLists || {}, 'categoryLists');
    deepMergeNoOverwrite(out.numericParams, ps.numericParams || {}, 'numericParams');
    deepMergeNoOverwrite(out.schedules, ps.schedules || {}, 'schedules');
    deepMergeNoOverwrite(out.setEntryRefs, ps.setEntryRefs || {}, 'setEntryRefs');
    deepMergeNoOverwrite(out.charClassRefs, ps.charClassRefs || {}, 'charClassRefs');
    for (const pair of ps.delimiterPairs || []) {
      if (delimMap.has(pair[0]) && delimMap.get(pair[0]) !== pair[1]) throw new Error(`POLICY_DELIMITER_CONFLICT:${pair[0]}`);
      delimMap.set(pair[0], pair[1]);
    }
  }
  out.blockerPriority = out.blockerPriority || [];
  out.softReasonSpecs = out.softReasonSpecs || [];
  out.delimiterPairs = [...delimMap.entries()].sort((a, b) => utf8Cmp(a[0], b[0])).map(([open, close]) => [open, close] as const);
  return out as unknown as LexiconPolicy;
}

function cpOf(chOrCp: string | number | undefined): number {
  return typeof chOrCp === 'number' ? chOrCp : (chOrCp as string).codePointAt(0)!;
}

export function buildLexiconView(inputPacks: readonly LexiconPack[], options: BuildLexiconViewOptions = {}): LexiconView {
  if (!Array.isArray(inputPacks) || inputPacks.length === 0) throw new Error('EMPTY_PACK_LIST');
  // R2 P2-1 (Track 1): canonical view strictly isolates tier — never merges gray packs into canonical view where they would be uncovered by activeCompositionHash.
  const tierMode = options.tierMode || 'canonical';
  if (tierMode !== 'canonical' && tierMode !== 'gray') throw new Error(`INVALID_VIEW_TIER_MODE:${tierMode}`);
  for (const pk of inputPacks) {
    if (!pk || (pk.tier !== 'canonical' && pk.tier !== 'gray')) throw new Error(`INVALID_PACK_TIER:${pk && pk.packId}:${pk && String(pk.tier)}`);
    if (tierMode === 'canonical' && pk.tier !== 'canonical') {
      throw new Error(`NON_CANONICAL_PACK_IN_CANONICAL_VIEW:${pk.packId}:tier=${pk.tier} (canonical view accepts tier==='canonical' only; pass gray packs via options.grayPacks to createGrayCore)`);
    }
    if (tierMode === 'gray' && pk.tier !== 'gray') {
      throw new Error(`NON_GRAY_PACK_IN_GRAY_VALIDATION_VIEW:${pk.packId}:tier=${pk.tier}`);
    }
  }
  // P1-3(1): canonical pack ordering before any merge
  const packs = [...inputPacks].sort(comparePackTuple);
  const entriesById = new Map<string, LexiconEntry>();
  const entryOwnerPackId = new Map<string, string>();
  const catRecords: Record<string, Array<{ s: string; order: number; packId: string; entryId: string }>> = Object.create(null);
  const catRoles: Record<string, string> = Object.create(null);
  const catLangs: Record<string, string> = Object.create(null);
  const charClassRanges = new Map<string, Uint32Array>();
  const policySpecs: LexiconPolicySpec[] = [];
  let compatibility: LexiconCompatibility | null = null;

  for (const pack of packs) {
    if (computePackContentHash(pack) !== pack.contentHash) throw new Error(`PACK_HASH_MISMATCH:${pack.packId}`);
    if (Array.isArray(pack.extendsPacks) && pack.extendsPacks.length > 0) throw new Error(`EXTENDS_PACKS_NON_EMPTY_REJECTED:${pack.packId} (0.4.0 supports only extendsPacks: [])`);
    if (!compatibility) compatibility = pack.compatibility;
    else if (canonicalJsonStrict(compatibility) !== canonicalJsonStrict(pack.compatibility)) throw new Error(`COMPAT_MISMATCH:${pack.packId}`);
    // Entries merged deterministically by (order, packId, entryId) order as well
    const sortedEntries = [...pack.entries].sort((a, b) =>
      (a.order - b.order) || utf8Cmp(a.id, b.id));
    for (const e of sortedEntries) {
      // P1-3(4): global unique active entry.id in composed view
      if (entriesById.has(e.id)) throw new Error(`DUPLICATE_ENTRY_ID:${e.id}`);
      entryOwnerPackId.set(e.id, pack.packId);
      entriesById.set(e.id, e);
      if (e.kind === 'cue') {
        if (!catRecords[e.category]) catRecords[e.category] = [];
        for (const s of e.surfaces) catRecords[e.category]!.push({ s, order: e.order, packId: pack.packId, entryId: e.id });
        catRoles[e.category] = e.role!;
        catLangs[e.category] = e.lang;
      } else if (e.kind === 'char-class') {
        charClassRanges.set(e.id, rangesFromSpec(e.charClassSpec!));
      } else if (e.kind === 'policy-binding') {
        policySpecs.push(e.policySpec!);
      }
    }
  }

  const catMinOrder: Record<string, number> = Object.create(null);
  for (const e of entriesById.values()) {
    if (e.kind !== 'cue') continue;
    catMinOrder[e.category] = catMinOrder[e.category] === undefined ? e.order : Math.min(catMinOrder[e.category]!, e.order);
  }
  const categoryOrder = Object.keys(catMinOrder).sort((a, b) => (catMinOrder[a]! - catMinOrder[b]!) || utf8Cmp(a, b));
  const catLists: Record<string, readonly string[]> = Object.create(null);
  for (const cat of Object.keys(catRecords)) {
    // P1-3(3): tie-break (order, packId, entryId)
    catRecords[cat]!.sort((a, b) => (a.order - b.order) || utf8Cmp(a.packId, b.packId) || utf8Cmp(a.entryId, b.entryId));
    catLists[cat] = Object.freeze(catRecords[cat]!.map((r) => r.s));
  }
  const catSets: Record<string, Set<string>> = Object.create(null);
  for (const cat of Object.keys(catLists)) catSets[cat] = new Set(catLists[cat]!);

  // P1-3(2): deep domain merge, never last-write-wins
  const mergedPolicy = mergePolicySpecs(policySpecs);
  for (const key of Object.keys(HARD_LIMITS)) {
    if (key in mergedPolicy.numericParams && mergedPolicy.numericParams[key]! > (HARD_LIMITS as unknown as Record<string, number>)[key]!) {
      throw new Error(`BUDGET_HARD_LIMIT_EXCEEDED:${key}`);
    }
  }

  const surfaceSets = new Map<string, Set<string>>();
  for (const e of entriesById.values()) {
    if (Array.isArray(e.surfaces) && e.surfaces.length > 0) surfaceSets.set(e.id, new Set(e.surfaces));
  }

  const activePackRecords = activePackRecordsOf(packs);
  const compat = compatibility as LexiconCompatibility;
  const activeCompositionHash = computeActiveCompositionHashFromRecords(activePackRecords, compat.parserSemanticsHash);
  const seedRecords = options.seedActiveRecords
    ? [...options.seedActiveRecords].map((r) => ({ packId: r.packId, packVersion: r.packVersion, contentHash: r.contentHash })).sort(comparePackTuple)
    : (options.seedContentHashes ? null : null);
  const seedHashesSorted = options.seedContentHashes ? [...options.seedContentHashes].sort() : null;
  const isSeed = seedRecords
    ? canonicalJsonStrict(activePackRecords) === canonicalJsonStrict(seedRecords)
    : (seedHashesSorted ? canonicalJsonStrict([...activePackRecords.map((r) => r.contentHash)].sort()) === canonicalJsonStrict(seedHashesSorted) : false);

  const closedIndexSet = new Set<string>();
  for (const e of entriesById.values()) {
    if (e.kind !== 'cue') continue;
    for (const s of e.surfaces) {
      if (!s.includes(' ')) closedIndexSet.add(s);
      else for (const part of s.split(/\s+/u)) if (part) closedIndexSet.add(part.toLowerCase());
    }
  }
  const cjkPrefixSurfaces: string[] = [];
  for (const pack of packs) {
    for (const e of pack.entries) {
      if (e.kind === 'cue' && e.tokenization && e.tokenization.participatesInCjkPrefix === true) {
        for (const s of e.surfaces) cjkPrefixSurfaces.push(s);
      }
    }
  }

  // Static O(1) lookup Set compiled from pack char-class intervals (same semantic table as charClassRanges, zero per-request state).
  const ccSetsCache = new Map<string, Set<number>>();
  function buildCcLookupSet(ccId: string): Set<number> {
    let st = ccSetsCache.get(ccId);
    if (st) return st;
    let flat = charClassRanges.get(ccId);
    if (!flat && typeof ccId === 'string' && ccId.includes('#')) { const ce = view.resolveEntryRef(ccId); flat = ce ? charClassRanges.get(ce.id) : undefined; }
    st = new Set();
    if (flat) {
      for (let i = 0; i < flat.length; i += 2) {
        const a = flat[i]!, bEnd = flat[i + 1]!;
        for (let cp = a; cp <= bEnd; cp++) st.add(cp);
      }
    }
    ccSetsCache.set(ccId, st);
    return st;
  }
  if (options.maxDecisionSharedSteps !== undefined && (!Number.isSafeInteger(options.maxDecisionSharedSteps) || options.maxDecisionSharedSteps <= 0)) {
    throw new Error('INVALID_STEP_BUDGET_LIMIT:' + String(options.maxDecisionSharedSteps));
  }
  const effectiveMaxDecisionSharedSteps = Math.min(options.maxDecisionSharedSteps ?? HARD_LIMITS.maxDecisionSharedSteps, HARD_LIMITS.maxDecisionSharedSteps);
  const view: LexiconView = {
    packs, entriesById, entryOwnerPackId, catLists, categoryOrder, catRoles, catLangs, charClassRanges, policy: mergedPolicy,
    compatibility: compat, activeCompositionHash, activePackRecords, isSeed,
    decisionGrammarVersion: isSeed ? compat.grammarVersion : NON_SEED_GRAMMAR_VERSION,
    decisionGrammarHash: isSeed ? compat.grammarHash : activeCompositionHash,
    cjkPrefixSurfaces, closedIndexSet,
    maxDecisionSharedSteps: effectiveMaxDecisionSharedSteps,
    isB1ClosedWord(s: string): boolean { return closedIndexSet.has(s); },
    resolveEntryRef(refStr: string): LexiconEntry {
      // Supports explicit namespace "packId#entryId" or globally unique entryId (owner in side Map; input entries never mutated)
      if (typeof refStr !== 'string') throw new Error('INVALID_REF_STRING:' + String(refStr));
      const hashIdx = refStr.indexOf('#');
      if (hashIdx >= 0) {
        const pId = refStr.slice(0, hashIdx), eId = refStr.slice(hashIdx + 1);
        const e = entriesById.get(eId);
        if (!e || entryOwnerPackId.get(eId) !== pId || eId.includes('#')) throw new Error(`NAMESPACE_REF_MISMATCH:${refStr}`);
        return e;
      }
      const e = entriesById.get(refStr);
      if (!e) throw new Error(`UNRESOLVED_ENTRY_REF:${refStr}`);
      return e;
    },
    getEntry(idOrRef: string): LexiconEntry | undefined {
      if (typeof idOrRef !== 'string') return undefined;
      const hashIdx = idOrRef.indexOf('#');
      if (hashIdx < 0) return entriesById.get(idOrRef);
      const pId = idOrRef.slice(0, hashIdx), eId = idOrRef.slice(hashIdx + 1);
      const e = entriesById.get(eId);
      return e && entryOwnerPackId.get(eId) === pId ? e : undefined;
    },
    num(key: string): number {
      const v = mergedPolicy.numericParams[key];
      if (typeof v !== 'number') throw new Error(`MISSING_NUMERIC_PARAM:${key}`);
      return v;
    },
    cats(key: string): readonly string[] {
      const v = mergedPolicy.categoryLists[key];
      if (!Array.isArray(v)) throw new Error(`MISSING_CAT_LIST:${key}`);
      return v;
    },
    cat(key: string, idx = 0): string {
      const arr = view.cats(key);
      if (idx >= arr.length) throw new Error(`CAT_INDEX_OUT_OF_RANGE:${key}`);
      return arr[idx]!;
    },
    setRefId(key: string): string {
      const v = mergedPolicy.setEntryRefs[key];
      if (!v) throw new Error(`MISSING_SET_REF:${key}`);
      return v;
    },
    ccRefId(key: string): string {
      const v = mergedPolicy.charClassRefs[key];
      if (!v) throw new Error(`MISSING_CC_REF:${key}`);
      return v;
    },
    hasCat(cat: string, s: string, budget?: StepBudget): boolean {
      if (budget) budget.tick(1);
      const set = catSets[cat];
      return set ? set.has(s) : false;
    },
    listCat(cat: string): readonly string[] {
      return catLists[cat] || [];
    },
    hasSet(id: string, s: string, _budget?: StepBudget): boolean {
      let set = surfaceSets.get(id);
      if (!set && typeof id === 'string' && id.includes('#')) {
        const e = view.resolveEntryRef(id);
        set = e ? surfaceSets.get(e.id) : undefined;
      }
      return set ? set.has(s) : false;
    },
    listSet(id: string): readonly string[] {
      const e = view.resolveEntryRef(id);
      return e && Array.isArray(e.surfaces) ? e.surfaces : [];
    },
    setForArg(id: string): Set<string> {
      let set = surfaceSets.get(id);
      if (!set && typeof id === 'string' && id.includes('#')) {
        const e = view.resolveEntryRef(id);
        set = e ? surfaceSets.get(e.id) : undefined;
      }
      if (!set) throw new Error(`MISSING_SURFACE_SET_FOR_ARG:${id}`);
      return set;
    },
    setEntryFirst(id: string): string {
      const list = view.listSet(id);
      return list.length ? list[0]! : '';
    },
    ccHas(ccId: string, chOrCp: string | number | undefined, budget?: StepBudget): boolean {
      if (budget) budget.tick(1);
      let flat = charClassRanges.get(ccId);
      if (!flat && typeof ccId === 'string' && ccId.includes('#')) { const ce = view.resolveEntryRef(ccId); flat = ce ? charClassRanges.get(ce.id) : undefined; }
      if (!flat) return false;
      const cp = cpOf(chOrCp);
      let lo = 0, hi = (flat.length >> 1) - 1;
      while (lo <= hi) {
        if (budget) budget.tick(1);
        const mid = (lo + hi) >> 1;
        const a = flat[2 * mid]!, b = flat[2 * mid + 1]!;
        if (cp < a) hi = mid - 1;
        else if (cp > b) lo = mid + 1;
        else return true;
      }
      return false;
    },
    ccKeySetForKey(key: string): Set<number> { return buildCcLookupSet(view.ccRefId(key)); },
    ccKeyHas(key: string, chOrCp: string | number | undefined, budget?: StepBudget): boolean {
      return view.ccHas(view.ccRefId(key), chOrCp, budget);
    },
    ccFirstCpKey(key: string): number {
      // R2 T2-P1-3: resolve namespace ref packId#entryId (and bare id) through resolveEntryRef to bare entry id before charClassRanges lookup
      // (charClassRanges is keyed by bare entry id; view.resolveEntryRef also enforces namespace ownership):
      const ccRef = view.ccRefId(key);
      const ce = view.resolveEntryRef(ccRef);
      const flat = ce && ce.kind === 'char-class' ? charClassRanges.get(ce.id) : undefined;
      if (!flat || flat.length === 0) throw new Error(`EMPTY_CC_FOR_KEY:${key}`);
      return flat[0]!;
    },
  };
  return view;
}

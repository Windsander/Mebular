// Unified Lexicon U3 P1-1 structural direction classifier + ProtectedGolden sample gate.
// Control-plane module: pure deterministic computation over canonical pack sets; never imported by the classify hot path.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  BUILTIN_SIGNATURE_TABLE,
  CANONICAL_CATEGORY_IDS,
  collectAstAdmissionErrors,
  collectBlockerPhaseBindingErrors,
  type LexiconAstNode,
} from './hard-limits.js';
import {
  canonicalJsonStrict,
  comparePackTuple,
  buildLexiconView,
  type LexiconEntry,
  type LexiconPack,
  type LexiconView,
} from './lexicon-view.js';
import {
  DEFAULT_BUDGET_POLICY,
  CANONICAL_BLOCKER_CODES,
  VALIDATOR_CODE_VERSION,
  validatePackSet,
} from './pack-validator.js';
import { SEED_REGISTRY } from './seed-packs.js';
import { createPackDrivenEngine } from './index.js';
import { normalizeB1 } from '../../normalization.js';

export const STRUCTURAL_PROOF_VERSION = 'evidence-structural-proof-v1';
export const PROTECTED_GOLDEN_VECTORS_HASH = 'cf490b5f518ed0cbdc09886c55b7b563f24d2d0efd6acd073d803c5cf90f8a8f';
export const PROTECTED_GOLDEN_VECTOR_COUNT = 59;
export const P2DB_STRUCTURAL_INPUTS_DOMAIN = 'evidence-p2db-structural-inputs-v1\n';

export type TransformClass =
  | 'blocker-disjunctive-append'
  | 'positive-independent-member-remove'
  | 'equivalent-multiproof-normalization'
  | 'none';

export type TransformDirection = 'tighten' | 'relax' | 'equivalent' | 'unknown';

export interface StructuralProofWitness {
  readonly method: string;
  readonly fingerprint?: string;
}

export interface WitnessValidationResult {
  readonly valid: boolean;
  readonly reason: string | null;
  readonly methods: readonly string[];
  readonly checkedCount: number;
  readonly computed: Readonly<Record<string, string>>;
}

export interface ProtectedGoldenFailure {
  readonly id: string;
  readonly field: string;
  readonly expected: unknown;
  readonly actual: unknown;
}

export interface ProtectedGoldenResult {
  readonly pass: boolean;
  readonly vectorCount: number;
  readonly checkedCount: number;
  readonly failedCount: number;
  readonly failures: readonly ProtectedGoldenFailure[];
  readonly vectorsHash: string | null;
  readonly vectorsHashExpected: string;
  readonly vectorsHashValid: boolean;
  readonly engineBuildFailed: boolean;
  readonly engineBuildError: string | null;
}

export interface StructuralProofOptions {
  readonly proposalOp?: string;
  readonly op?: string;
  readonly proposal?: { readonly op?: unknown };
  readonly autoPromotePolicy?: Readonly<Record<string, unknown>>;
  readonly policy?: unknown;
  readonly witnesses?: unknown;
  readonly proofWitnesses?: unknown;
  readonly equivalentWitnesses?: unknown;
  readonly vectorsFile?: string;
  readonly vectors?: unknown;
  readonly requireExplicitWitnesses?: boolean;
  readonly protectedGoldenVectors?: unknown;
}

export interface StructuralProofResult {
  readonly proofVersion: string;
  readonly validatorCodeVersion: string;
  readonly proofHash: string;
  readonly transformClass: TransformClass;
  readonly direction: TransformDirection;
  readonly classEligible: boolean;
  readonly autoPromoteAllowedEffective: boolean;
  readonly effectiveReason: string;
  readonly candidateAdmissionPass: boolean;
  readonly candidateAdmissionErrors: readonly string[];
  readonly packEnvelopeMetadataFrozen: boolean;
  readonly p2dbInputsFrozen: boolean;
  readonly p2dbStructuralInputsHashBase: string | null;
  readonly p2dbStructuralInputsHashCandidate: string | null;
  readonly protectedGolden: ProtectedGoldenResult;
  readonly protectedGoldenPass: boolean;
  readonly protectedGoldenVectorsHash: string;
  readonly addedIds: readonly string[];
  readonly removedIds: readonly string[];
  readonly modifiedIds: readonly string[];
  readonly nonPolicyModifiedIds: readonly string[];
  readonly schedAppended: Readonly<Record<string, readonly string[]>>;
  readonly schedOtherChanged: readonly string[];
  readonly witnesses: WitnessValidationResult;
  readonly configRelaxationTrueIgnored: boolean;
  readonly canonicalTighteningAutoPromoteEffective: boolean;
  readonly canonicalEquivalentAutoPromoteEffective: boolean;
  readonly baseCompositionHash: string | null;
  readonly candidateCompositionHash: string | null;
  readonly detail: string;
  readonly proofCore: Readonly<Record<string, unknown>>;
}

// Contract §6.1 machine polarity table for ref-set slots.
// Blocker positive-monotone set slots (7): pure disjunctive set membership; appending a member only adds blocker hits.
export const BLOCKER_MONOTONE_SET_SLOTS: Readonly<Record<string, readonly number[]>> = Object.freeze({
  'evidence.fmt.url': Object.freeze([0]),
  'evidence.fmt.tool-payload': Object.freeze([0]),
  'evidence.fmt.colon': Object.freeze([0]),
  'evidence.blk.negation': Object.freeze([2]),
  'evidence.blk.conditional': Object.freeze([2]),
  'evidence.blk.generic-you': Object.freeze([2]),
  'evidence.blk.first-person-marker': Object.freeze([0]),
});

// Positive template inclusion set slots where removing a member tightens (never relaxes):
// pos.s1-en arg1; pos.s2-en arg0; pos.s3-en arg0/2; pos.s3-zh arg2; pos.s4-en arg5..8; pos.s6-en arg0/1.
export const POSITIVE_TEMPLATE_TIGHTENING_SET_SLOTS: Readonly<Record<string, readonly number[]>> = Object.freeze({
  'evidence.pos.s1-en': Object.freeze([1]),
  'evidence.pos.s2-en': Object.freeze([0]),
  'evidence.pos.s3-en': Object.freeze([0, 2]),
  'evidence.pos.s3-zh': Object.freeze([2]),
  'evidence.pos.s4-en': Object.freeze([5, 6, 7, 8]),
  'evidence.pos.s6-en': Object.freeze([0, 1]),
});

export const POSITIVE_TEMPLATE_EXCLUSION_SET_SLOTS: Readonly<Record<string, readonly number[]>> = Object.freeze({
  'evidence.pos.s2-en': Object.freeze([3]),
});

export function sha256HexUtf8Local(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((x) => typeof x === 'string');
}

function normalizeRefId(ref: string): string {
  const hashIndex = ref.indexOf('#');
  if (hashIndex < 0) return ref;
  return ref.slice(hashIndex + 1);
}

function packRecordOf(pack: LexiconPack): { packId: string; packVersion: string; contentHash: string; lang?: string } {
  return {
    packId: pack.packId,
    packVersion: pack.packVersion,
    contentHash: pack.contentHash,
    ...(typeof pack.lang === 'string' ? { lang: pack.lang } : {}),
  };
}

function sortedPacksForStable(packs: readonly LexiconPack[]): LexiconPack[] {
  return [...packs].sort((a, b) => {
    try {
      return comparePackTuple(
        { packId: a.packId, packVersion: a.packVersion, contentHash: a.contentHash },
        { packId: b.packId, packVersion: b.packVersion, contentHash: b.contentHash },
      );
    } catch {
      return 0;
    }
  });
}

// O-2 structural input hash (contract §4.5): invariant under canonical tightening transforms.
export function computeP2DbStructuralInputsHash(input: LexiconView | readonly LexiconPack[]): string {
  const view: LexiconView = Array.isArray(input)
    ? buildLexiconView(input as readonly LexiconPack[])
    : input as LexiconView;

  // (a) participatesInCjkPrefix=true cue surfaces sorted unique.
  const cjkSurfaces = new Set<string>();
  for (const pack of view.packs) {
    for (const e of pack.entries) {
      if (e.kind !== 'cue') continue;
      if (!e.tokenization || e.tokenization.participatesInCjkPrefix !== true) continue;
      for (const s of e.surfaces) cjkSurfaces.add(s);
    }
  }
  const a = [...cjkSurfaces].sort((x, y) => Buffer.compare(Buffer.from(x, 'utf8'), Buffer.from(y, 'utf8')));

  // (b) all affix-rule {id, spec} sorted by id.
  const affixRules = [...view.entriesById.values()]
    .filter((e) => e.kind === 'affix-rule')
    .map((e) => ({ id: e.id, affixSpec: e.affixSpec ?? null }))
    .sort((x, y) => Buffer.compare(Buffer.from(x.id, 'utf8'), Buffer.from(y.id, 'utf8')));

  // (c) policy.setEntryRefs keys -> sorted listSet arrays.
  const setEntryRefs = Object.keys(view.policy.setEntryRefs)
    .sort((x, y) => Buffer.compare(Buffer.from(x, 'utf8'), Buffer.from(y, 'utf8')))
    .map((key) => {
      let surfaces: string[] = [];
      try {
        surfaces = [...view.listSet(view.policy.setEntryRefs[key]!)].sort((x, y) => Buffer.compare(Buffer.from(x, 'utf8'), Buffer.from(y, 'utf8')));
      } catch {
        surfaces = [];
      }
      return { key, surfaces };
    });

  // (d) categories referenced by gluedBlockedCategories / inflectableVerbCategories / verbCategoryNames.
  const referencedCategories = new Set<string>();
  for (const listKey of ['gluedBlockedCategories', 'inflectableVerbCategories', 'verbCategoryNames']) {
    const list = view.policy.categoryLists[listKey];
    if (Array.isArray(list)) {
      for (const cat of list) if (typeof cat === 'string') referencedCategories.add(cat);
    }
  }
  const categorySurfaces = [...referencedCategories]
    .sort((x, y) => Buffer.compare(Buffer.from(x, 'utf8'), Buffer.from(y, 'utf8')))
    .map((cat) => ({
      category: cat,
      surfaces: [...new Set(view.listCat(cat))].sort((x, y) => Buffer.compare(Buffer.from(x, 'utf8'), Buffer.from(y, 'utf8'))),
    }));

  // (e) all char-class ranges flattened codepoint intervals.
  const charClassRanges = [...view.charClassRanges.keys()]
    .sort((x, y) => Buffer.compare(Buffer.from(x, 'utf8'), Buffer.from(y, 'utf8')))
    .map((id) => {
      const flat = view.charClassRanges.get(id)!;
      return { id, ranges: Array.from(flat) };
    });

  const payload = {
    cjkPrefixCueSurfaces: a,
    affixRules,
    setEntryRefs,
    categorySurfaces,
    charClassRanges,
  };
  return sha256HexUtf8Local(`${P2DB_STRUCTURAL_INPUTS_DOMAIN}${canonicalJsonStrict(payload)}`);
}

function sortedSurfaceSetFingerprint(packs: readonly LexiconPack[]): string {
  const sortedPacks = sortedPacksForStable(packs);
  const records: Array<{ id: string; surfaces: string[] }> = [];
  for (const pack of sortedPacks) {
    for (const e of pack.entries) {
      const surfaces = Array.isArray(e.surfaces)
        ? [...e.surfaces].sort((x, y) => Buffer.compare(Buffer.from(x, 'utf8'), Buffer.from(y, 'utf8')))
        : [];
      records.push({ id: e.id, surfaces });
    }
  }
  records.sort((x, y) => Buffer.compare(Buffer.from(x.id, 'utf8'), Buffer.from(y.id, 'utf8')));
  return sha256HexUtf8Local(`evidence-witness-sorted-surface-set-equality-v1\n${canonicalJsonStrict(records)}`);
}

function sha256MultisetFingerprint(packs: readonly LexiconPack[]): string {
  const counts = new Map<string, number>();
  for (const pack of sortedPacksForStable(packs)) {
    for (const e of pack.entries) {
      for (const s of Array.isArray(e.surfaces) ? e.surfaces : []) {
        counts.set(s, (counts.get(s) ?? 0) + 1);
      }
    }
  }
  const entries = [...counts.entries()]
    .map(([surface, count]) => ({ surfaceHash: sha256HexUtf8Local(surface), count }))
    .sort((x, y) => Buffer.compare(Buffer.from(x.surfaceHash, 'utf8'), Buffer.from(y.surfaceHash, 'utf8')));
  return sha256HexUtf8Local(`evidence-witness-sha256-multiset-fingerprint-v1\n${canonicalJsonStrict(entries)}`);
}

export function computeEquivalentWitnessFingerprints(packs: readonly LexiconPack[]): Readonly<Record<string, string>> {
  return Object.freeze({
    'sorted-surface-set-equality': sortedSurfaceSetFingerprint(packs),
    'sha256-multiset-fingerprint': sha256MultisetFingerprint(packs),
  });
}

export function validateEquivalentWitnesses(
  witnessesInput: unknown,
  basePacks: readonly LexiconPack[],
  candidatePacks: readonly LexiconPack[],
): WitnessValidationResult {
  const computedCandidate = computeEquivalentWitnessFingerprints(candidatePacks);
  const computedBase = computeEquivalentWitnessFingerprints(basePacks);
  const methodsPresent: string[] = [];
  const list: unknown[] = Array.isArray(witnessesInput) ? witnessesInput : [];
  for (const item of list) {
    if (!isObj(item)) continue;
    if (typeof item.method === 'string') methodsPresent.push(item.method);
  }
  if (list.length < 2) {
    return { valid: false, reason: 'fingerprint_witness_missing', methods: methodsPresent, checkedCount: list.length, computed: computedCandidate };
  }
  const required = ['sorted-surface-set-equality', 'sha256-multiset-fingerprint'];
  const seenMethods = new Set<string>();
  for (const method of required) {
    const matching = list.filter((item) => isObj(item) && item.method === method);
    if (matching.length !== 1) {
      return { valid: false, reason: 'fingerprint_witness_missing', methods: methodsPresent, checkedCount: list.length, computed: computedCandidate };
    }
    seenMethods.add(method);
  }
  if (seenMethods.size < 2 || new Set(methodsPresent).size < 2) {
    return { valid: false, reason: 'fingerprint_witness_missing', methods: methodsPresent, checkedCount: list.length, computed: computedCandidate };
  }
  for (const item of list) {
    if (!isObj(item) || typeof item.method !== 'string') {
      return { valid: false, reason: 'fingerprint_witness_missing', methods: methodsPresent, checkedCount: list.length, computed: computedCandidate };
    }
    const fp = item.fingerprint;
    if (typeof fp !== 'string' || !/^[0-9a-f]{64}$/.test(fp)) {
      return { valid: false, reason: 'fingerprint_witness_missing', methods: methodsPresent, checkedCount: list.length, computed: computedCandidate };
    }
    const expected = computedCandidate[item.method] ?? computedBase[item.method];
    if (typeof expected !== 'string' || fp !== expected) {
      return { valid: false, reason: 'fingerprint_witness_mismatch', methods: methodsPresent, checkedCount: list.length, computed: computedCandidate };
    }
  }
  return { valid: true, reason: null, methods: methodsPresent, checkedCount: list.length, computed: computedCandidate };
}

interface ProtectedGoldenVectorFile {
  readonly vectors: readonly Record<string, unknown>[];
  readonly vectorsHash?: string;
  readonly vectorCount?: number;
}

function candidateVectorPaths(options: StructuralProofOptions): string[] {
  if (typeof options.vectorsFile === 'string' && options.vectorsFile.length > 0) return [options.vectorsFile];
  return [
    resolve(process.cwd(), 'scripts/evidence/protected-golden-vectors.json'),
  ];
}

function loadProtectedGoldenVectors(options: StructuralProofOptions): { data: ProtectedGoldenVectorFile | null; hash: string | null; error: string | null } {
  if (options.vectors !== undefined || options.protectedGoldenVectors !== undefined) {
    const raw = (options.vectors ?? options.protectedGoldenVectors) as unknown;
    if (!isObj(raw) || !Array.isArray(raw.vectors)) return { data: null, hash: null, error: 'PROTECTED_GOLDEN_VECTORS_INVALID' };
    const hash = sha256HexUtf8Local(canonicalJsonStrict(raw.vectors));
    return { data: raw as unknown as ProtectedGoldenVectorFile, hash, error: null };
  }
  for (const candidatePath of candidateVectorPaths(options)) {
    if (!existsSync(candidatePath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(candidatePath, 'utf8')) as unknown;
      if (!isObj(parsed) || !Array.isArray(parsed.vectors)) continue;
      const hash = sha256HexUtf8Local(canonicalJsonStrict(parsed.vectors));
      return { data: parsed as unknown as ProtectedGoldenVectorFile, hash, error: null };
    } catch {
      return { data: null, hash: null, error: 'PROTECTED_GOLDEN_VECTORS_UNREADABLE' };
    }
  }
  return { data: null, hash: null, error: 'PROTECTED_GOLDEN_VECTORS_MISSING' };
}

function normalizeRuleIdForGolden(ruleId: unknown): unknown {
  if (typeof ruleId !== 'string') return ruleId;
  const idx = ruleId.indexOf(':');
  if (idx < 0) return ruleId;
  return `evidence-auth-v1:${ruleId.slice(idx + 1)}`;
}

function semanticOfDecision(decision: unknown): { outcome: unknown; reason: unknown; ruleId: unknown; blockerCodes: unknown; supportCodes: unknown } | null {
  if (!isObj(decision)) return null;
  const blockers = Array.isArray(decision.blockers)
    ? decision.blockers.map((b) => (isObj(b) ? b.code : null))
    : [];
  const supports = Array.isArray(decision.supports)
    ? decision.supports.map((s) => (isObj(s) ? s.code : null))
    : [];
  return {
    outcome: decision.outcome,
    reason: decision.reason,
    ruleId: normalizeRuleIdForGolden(decision.ruleId),
    blockerCodes: blockers,
    supportCodes: supports,
  };
}

function expectedSemanticNormalized(expected: unknown): { outcome: unknown; reason: unknown; ruleId: unknown; blockerCodes: unknown; supportCodes: unknown } | null {
  if (!isObj(expected)) return null;
  return {
    outcome: expected.outcome,
    reason: expected.reason,
    ruleId: normalizeRuleIdForGolden(expected.ruleId),
    blockerCodes: Array.isArray(expected.blockerCodes) ? expected.blockerCodes : [],
    supportCodes: Array.isArray(expected.supportCodes) ? expected.supportCodes : [],
  };
}

export function evaluateProtectedGolden(candidatePacks: readonly LexiconPack[], options: StructuralProofOptions = {}): ProtectedGoldenResult {
  const loaded = loadProtectedGoldenVectors(options);
  const vectorsHash = loaded.hash;
  const vectorsHashValid = vectorsHash === PROTECTED_GOLDEN_VECTORS_HASH;
  if (!loaded.data) {
    return {
      pass: false,
      vectorCount: 0,
      checkedCount: 0,
      failedCount: 1,
      failures: [{ id: 'VECTORS_FILE', field: 'vectors', expected: PROTECTED_GOLDEN_VECTORS_HASH, actual: loaded.error }],
      vectorsHash,
      vectorsHashExpected: PROTECTED_GOLDEN_VECTORS_HASH,
      vectorsHashValid: false,
      engineBuildFailed: false,
      engineBuildError: loaded.error,
    };
  }
  if (!vectorsHashValid || loaded.data.vectors.length !== PROTECTED_GOLDEN_VECTOR_COUNT) {
    return {
      pass: false,
      vectorCount: loaded.data.vectors.length,
      checkedCount: 0,
      failedCount: 1,
      failures: [{ id: 'VECTORS_HASH', field: 'vectorsHash', expected: PROTECTED_GOLDEN_VECTORS_HASH, actual: vectorsHash }],
      vectorsHash,
      vectorsHashExpected: PROTECTED_GOLDEN_VECTORS_HASH,
      vectorsHashValid: false,
      engineBuildFailed: false,
      engineBuildError: null,
    };
  }
  let engine: ReturnType<typeof createPackDrivenEngine>;
  try {
    engine = createPackDrivenEngine(candidatePacks, {
      normalizeB1,
      registry: SEED_REGISTRY,
    });
  } catch (error) {
    return {
      pass: false,
      vectorCount: loaded.data.vectors.length,
      checkedCount: 0,
      failedCount: loaded.data.vectors.length,
      failures: [{ id: 'ENGINE_BUILD', field: 'engine', expected: 'built', actual: String((error as Error)?.message ?? error) }],
      vectorsHash,
      vectorsHashExpected: PROTECTED_GOLDEN_VECTORS_HASH,
      vectorsHashValid: true,
      engineBuildFailed: true,
      engineBuildError: String((error as Error)?.message ?? error),
    };
  }
  const failures: ProtectedGoldenFailure[] = [];
  let checked = 0;
  for (const vector of loaded.data.vectors) {
    checked += 1;
    const id = typeof vector.id === 'string' ? vector.id : `vector-${checked}`;
    const text = typeof vector.text === 'string' ? vector.text : '';
    const hasValue = vector.hasValue === true;
    const value = vector.value;
    const ctx = vector.ctx;
    let decision: unknown;
    try {
      if (ctx !== null && ctx !== undefined) decision = engine.classifyEvidence(text, hasValue ? value : undefined, ctx);
      else decision = engine.classifyEvidence(text, hasValue ? value : undefined);
    } catch (error) {
      failures.push({ id, field: 'classify', expected: 'no-error', actual: String((error as Error)?.message ?? error) });
      continue;
    }
    const expected = expectedSemanticNormalized(vector.expectedSemantic);
    const actual = semanticOfDecision(decision);
    if (!expected || !actual) {
      failures.push({ id, field: 'semantic', expected, actual });
      continue;
    }
    for (const field of ['outcome', 'reason', 'ruleId', 'blockerCodes', 'supportCodes'] as const) {
      if (canonicalJsonStrict(expected[field]) !== canonicalJsonStrict(actual[field])) {
        failures.push({ id, field, expected: expected[field], actual: actual[field] });
      }
    }
  }
  return {
    pass: failures.length === 0,
    vectorCount: loaded.data.vectors.length,
    checkedCount: checked,
    failedCount: failures.length,
    failures,
    vectorsHash,
    vectorsHashExpected: PROTECTED_GOLDEN_VECTORS_HASH,
    vectorsHashValid: true,
    engineBuildFailed: false,
    engineBuildError: null,
  };
}

interface ConsumerRef {
  readonly kind: 'template' | 'templateOther' | 'blocker' | 'corePolicy' | 'softReason';
  readonly entryId: string;
  readonly builtinId: string | null;
  readonly argIndex: number | null;
  readonly negated: boolean;
  readonly pointer: string;
}

interface ConsumerGraph {
  readonly refsByEntry: Map<string, ConsumerRef[]>;
}

function walkAstRefs(
  node: unknown,
  callback: (refNode: LexiconAstNode, parent: LexiconAstNode | null, argIndex: number | null, negated: boolean) => void,
  parent: LexiconAstNode | null = null,
  argIndex: number | null = null,
  negated = false,
): void {
  if (!isObj(node)) return;
  const op = typeof node.op === 'string' ? node.op : '';
  if (op === 'ref-set') {
    callback(node as unknown as LexiconAstNode, parent, argIndex, negated);
    return;
  }
  const nextNegated = op === 'not' ? !negated : negated;
  const args = Array.isArray(node.args) ? node.args : [];
  for (let i = 0; i < args.length; i += 1) {
    walkAstRefs(args[i], callback, node as unknown as LexiconAstNode, i, nextNegated);
  }
}

function collectTemplateSlotStrings(slots: unknown): string[] {
  const out: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 8 || value === null || value === undefined) return;
    if (typeof value === 'string') { out.push(value); return; }
    if (Array.isArray(value)) { for (const x of value) visit(x, depth + 1); return; }
    if (isObj(value)) {
      if (typeof value.ref === 'string') out.push(value.ref);
      for (const k of Object.keys(value)) visit(value[k], depth + 1);
    }
  };
  visit(slots, 0);
  return out;
}

function buildConsumerGraph(view: LexiconView): ConsumerGraph {
  const refsByEntry = new Map<string, ConsumerRef[]>();
  const add = (targetId: string, ref: ConsumerRef): void => {
    if (!view.entriesById.has(targetId)) return;
    const list = refsByEntry.get(targetId);
    if (list) list.push(ref);
    else refsByEntry.set(targetId, [ref]);
  };
  for (const e of view.entriesById.values()) {
    if (e.kind === 'template' && e.template) {
      const pattern = e.template.pattern;
      walkAstRefs(pattern, (refNode, parent, argIndex, negated) => {
        const targetId = normalizeRefId(String(refNode.ref ?? ''));
        const builtinId = parent && parent.op === 'builtin-predicate' && isObj(parent.params) && typeof parent.params.builtinId === 'string'
          ? parent.params.builtinId
          : null;
        const isPositiveTemplateSlot = builtinId !== null
          && parent !== null
          && parent.op === 'builtin-predicate'
          && argIndex !== null
          && templateRootIsPositiveBuiltin(pattern);
        if (isPositiveTemplateSlot) {
          add(targetId, {
            kind: 'template',
            entryId: e.id,
            builtinId,
            argIndex,
            negated,
            pointer: `template:${e.id}:builtin:${builtinId}:arg${argIndex}`,
          });
        } else {
          add(targetId, {
            kind: 'templateOther',
            entryId: e.id,
            builtinId,
            argIndex,
            negated,
            pointer: `template:${e.id}:other:arg${argIndex ?? -1}`,
          });
        }
      });
      for (const slotRef of collectTemplateSlotStrings(e.template.slots)) {
        add(normalizeRefId(slotRef), {
          kind: 'templateOther',
          entryId: e.id,
          builtinId: null,
          argIndex: null,
          negated: false,
          pointer: `template:${e.id}:slots`,
        });
      }
    } else if (e.kind === 'blocker-binding' && e.blockerSpec) {
      const condition = e.blockerSpec.condition;
      walkAstRefs(condition, (refNode, parent, argIndex, negated) => {
        const targetId = normalizeRefId(String(refNode.ref ?? ''));
        const builtinId = parent && parent.op === 'builtin-predicate' && isObj(parent.params) && typeof parent.params.builtinId === 'string'
          ? parent.params.builtinId
          : null;
        add(targetId, {
          kind: 'blocker',
          entryId: e.id,
          builtinId,
          argIndex,
          negated,
          pointer: `blocker:${e.id}`,
        });
      });
    } else if (e.kind === 'policy-binding' && e.policySpec) {
      const ps = e.policySpec;
      for (const key of Object.keys(ps.setEntryRefs ?? {})) {
        const refVal = ps.setEntryRefs![key];
        if (typeof refVal === 'string') {
          add(normalizeRefId(refVal), {
            kind: 'corePolicy', entryId: e.id, builtinId: null, argIndex: null, negated: false,
            pointer: `policy.setEntryRefs.${key}`,
          });
        }
      }
      for (const key of Object.keys(ps.categoryLists ?? {})) {
        const list = ps.categoryLists![key];
        if (!Array.isArray(list)) continue;
        for (const value of list) {
          if (typeof value !== 'string') continue;
          const targetId = normalizeRefId(value);
          if (view.entriesById.has(targetId)) {
            add(targetId, {
              kind: 'corePolicy', entryId: e.id, builtinId: null, argIndex: null, negated: false,
              pointer: `policy.categoryLists.${key}`,
            });
          }
        }
      }
      for (const key of Object.keys(ps.charClassRefs ?? {})) {
        const refVal = ps.charClassRefs![key];
        if (typeof refVal === 'string') {
          add(normalizeRefId(refVal), {
            kind: 'corePolicy', entryId: e.id, builtinId: null, argIndex: null, negated: false,
            pointer: `policy.charClassRefs.${key}`,
          });
        }
      }
      for (let i = 0; i < (ps.softReasonSpecs ?? []).length; i += 1) {
        const spec = ps.softReasonSpecs![i]!;
        const args = Array.isArray(spec.args) ? spec.args : [];
        for (const arg of args) {
          if (isObj(arg) && arg.op === 'ref-set' && typeof arg.ref === 'string') {
            add(normalizeRefId(arg.ref), {
              kind: 'softReason', entryId: e.id, builtinId: typeof spec.builtinId === 'string' ? spec.builtinId : null,
              argIndex: null, negated: false,
              pointer: `policy.softReasonSpecs.${String(spec.reasonCode ?? i)}`,
            });
          }
        }
      }
    }
  }
  return { refsByEntry };
}

function templateRootIsPositiveBuiltin(pattern: unknown): boolean {
  return isObj(pattern) && pattern.op === 'builtin-predicate';
}

function entryWithoutSurfaces(entry: LexiconEntry): Record<string, unknown> {
  const record: Record<string, unknown> = { ...(entry as unknown as Record<string, unknown>) };
  delete record.surfaces;
  return record;
}

function policyWithoutSchedules(view: LexiconView): Record<string, unknown> {
  const record: Record<string, unknown> = { ...(view.policy as unknown as Record<string, unknown>) };
  delete record.schedules;
  return record;
}

function entryWithoutSchedules(entry: LexiconEntry): Record<string, unknown> {
  const record: Record<string, unknown> = { ...(entry as unknown as Record<string, unknown>) };
  if (isObj(entry.policySpec)) {
    const ps: Record<string, unknown> = { ...(entry.policySpec as unknown as Record<string, unknown>) };
    delete ps.schedules;
    record.policySpec = ps;
  }
  return record;
}

function isStrictOrderedSubsequence(base: readonly string[], candidate: readonly string[]): boolean {
  if (candidate.length >= base.length || candidate.length < 1) return false;
  if (new Set(candidate).size !== candidate.length) return false;
  let pointer = 0;
  for (let i = 0; i < candidate.length; i += 1) {
    const target = candidate[i]!;
    while (pointer < base.length && base[pointer] !== target) pointer += 1;
    if (pointer >= base.length) return false;
    pointer += 1;
  }
  return true;
}

function phaseToScheduleKey(phase: string): string {
  return `blockerPhase${phase.charAt(0).toUpperCase()}${phase.slice(1)}`;
}

function scheduleKeyToPhase(key: string): string {
  if (!key.startsWith('blockerPhase')) return '';
  const rest = key.slice('blockerPhase'.length);
  if (!rest) return '';
  return `${rest.charAt(0).toLowerCase()}${rest.slice(1)}`;
}

function computeFullDecisionViewSignature(view: LexiconView): Record<string, unknown> {
  return {
    packs: view.packs,
    activePackRecords: view.activePackRecords,
    activeCompositionHash: view.activeCompositionHash,
    compatibility: view.compatibility,
    decisionGrammarVersion: view.decisionGrammarVersion,
    decisionGrammarHash: view.decisionGrammarHash,
    isSeed: view.isSeed,
  };
}

function resolveAutoPromotePolicy(options: StructuralProofOptions): {
  tightening: boolean;
  equivalent: boolean;
  relaxationInputTrueIgnored: boolean;
} {
  const defaultPolicy = isObj(DEFAULT_BUDGET_POLICY.autoPromotePolicy)
    ? DEFAULT_BUDGET_POLICY.autoPromotePolicy as Record<string, unknown>
    : {};
  let override: Record<string, unknown> = {};
  if (isObj(options.autoPromotePolicy)) override = { ...options.autoPromotePolicy };
  else if (isObj(options.policy)) {
    if (isObj(options.policy.autoPromotePolicy)) override = { ...options.policy.autoPromotePolicy as Record<string, unknown> };
    else if (Object.prototype.hasOwnProperty.call(options.policy, 'canonicalTighteningAutoPromote')) override = { ...options.policy as Record<string, unknown> };
  } else if (isObj(options as unknown) && (
    Object.prototype.hasOwnProperty.call(options, 'canonicalTighteningAutoPromote')
    || Object.prototype.hasOwnProperty.call(options, 'canonicalEquivalentAutoPromote')
    || Object.prototype.hasOwnProperty.call(options, 'canonicalRelaxationAutoPromote')
  )) {
    override = { ...(options as unknown as Record<string, unknown>) };
  }
  const merged = { ...defaultPolicy, ...override };
  const relaxationInputTrueIgnored = override.canonicalRelaxationAutoPromote === true;
  return {
    tightening: merged.canonicalTighteningAutoPromote === true,
    equivalent: merged.canonicalEquivalentAutoPromote !== false,
    relaxationInputTrueIgnored,
  };
}

function computeProofHashFromCore(core: Record<string, unknown>): string {
  return sha256HexUtf8Local(`${STRUCTURAL_PROOF_VERSION}\n${canonicalJsonStrict(core)}`);
}

function detectDirectionFallback(
  baseView: LexiconView,
  candidateView: LexiconView,
  addedIds: readonly string[],
  removedIds: readonly string[],
  modifiedIds: readonly string[],
): TransformDirection {
  for (const id of removedIds) {
    const baseEntry = baseView.entriesById.get(id);
    if (baseEntry && baseEntry.kind === 'blocker-binding') return 'relax';
  }
  for (const id of addedIds) {
    const candEntry = candidateView.entriesById.get(id);
    if (candEntry && (candEntry.kind === 'cue' || candEntry.kind === 'template')) return 'relax';
  }
  for (const id of modifiedIds) {
    const b = baseView.entriesById.get(id);
    const c = candidateView.entriesById.get(id);
    if (!b || !c) continue;
    if (b.kind === 'cue' && c.kind === 'cue') {
      const bSet = new Set(b.surfaces);
      const cSet = new Set(c.surfaces);
      for (const s of cSet) if (!bSet.has(s)) return 'relax';
      if (c.surfaces.length < b.surfaces.length) return 'tighten';
    }
    if (b.kind === 'surface-set' && c.kind === 'surface-set') {
      const bSet = new Set(b.surfaces);
      const cSet = new Set(c.surfaces);
      for (const s of cSet) if (!bSet.has(s)) return 'unknown';
    }
  }
  for (const id of removedIds) {
    const baseEntry = baseView.entriesById.get(id);
    if (baseEntry && baseEntry.kind === 'template') return 'tighten';
  }
  return 'unknown';
}

export function computeStructuralProof(
  basePacks: readonly LexiconPack[],
  candidatePacks: readonly LexiconPack[],
  options: StructuralProofOptions = {},
): StructuralProofResult {
  const policy = resolveAutoPromotePolicy(options);
  const proposalOp = options.proposalOp
    ?? options.op
    ?? (isObj(options.proposal) && typeof options.proposal.op === 'string' ? options.proposal.op : undefined);

  const emptyGolden: ProtectedGoldenResult = {
    pass: false,
    vectorCount: 0,
    checkedCount: 0,
    failedCount: 0,
    failures: [],
    vectorsHash: null,
    vectorsHashExpected: PROTECTED_GOLDEN_VECTORS_HASH,
    vectorsHashValid: false,
    engineBuildFailed: false,
    engineBuildError: null,
  };
  const emptyWitness: WitnessValidationResult = {
    valid: false,
    reason: null,
    methods: [],
    checkedCount: 0,
    computed: {},
  };

  function finalize(partial: {
    transformClass: TransformClass;
    direction: TransformDirection;
    classEligible: boolean;
    autoPromoteAllowedEffective: boolean;
    effectiveReason: string;
    candidateAdmissionPass: boolean;
    candidateAdmissionErrors: readonly string[];
    packEnvelopeMetadataFrozen: boolean;
    p2dbInputsFrozen: boolean;
    p2dbHashBase: string | null;
    p2dbHashCandidate: string | null;
    protectedGolden: ProtectedGoldenResult;
    addedIds: readonly string[];
    removedIds: readonly string[];
    modifiedIds: readonly string[];
    nonPolicyModifiedIds: readonly string[];
    schedAppended: Readonly<Record<string, readonly string[]>>;
    schedOtherChanged: readonly string[];
    witnesses: WitnessValidationResult;
    baseCompositionHash: string | null;
    candidateCompositionHash: string | null;
    detail: string;
  }): StructuralProofResult {
    const proofCore: Record<string, unknown> = {
      proofVersion: STRUCTURAL_PROOF_VERSION,
      validatorCodeVersion: VALIDATOR_CODE_VERSION,
      transformClass: partial.transformClass,
      direction: partial.direction,
      classEligible: partial.classEligible,
      autoPromoteAllowedEffective: partial.autoPromoteAllowedEffective,
      effectiveReason: partial.effectiveReason,
      candidateAdmissionPass: partial.candidateAdmissionPass,
      candidateAdmissionErrors: [...partial.candidateAdmissionErrors],
      packEnvelopeMetadataFrozen: partial.packEnvelopeMetadataFrozen,
      p2dbInputsFrozen: partial.p2dbInputsFrozen,
      p2dbStructuralInputsHashBase: partial.p2dbHashBase,
      p2dbStructuralInputsHashCandidate: partial.p2dbHashCandidate,
      protectedGoldenPass: partial.protectedGolden.pass,
      protectedGoldenVectorsHash: partial.protectedGolden.vectorsHash,
      protectedGoldenVectorsHashValid: partial.protectedGolden.vectorsHashValid,
      addedIds: [...partial.addedIds],
      removedIds: [...partial.removedIds],
      modifiedIds: [...partial.modifiedIds],
      nonPolicyModifiedIds: [...partial.nonPolicyModifiedIds],
      schedAppended: partial.schedAppended,
      schedOtherChanged: [...partial.schedOtherChanged],
      witnessesValid: partial.witnesses.valid,
      witnessesReason: partial.witnesses.reason,
      witnessesComputed: partial.witnesses.computed,
      configRelaxationTrueIgnored: policy.relaxationInputTrueIgnored,
      canonicalTighteningAutoPromoteEffective: policy.tightening,
      canonicalEquivalentAutoPromoteEffective: policy.equivalent,
      baseCompositionHash: partial.baseCompositionHash,
      candidateCompositionHash: partial.candidateCompositionHash,
      detail: partial.detail,
    };
    const proofHash = computeProofHashFromCore(proofCore);
    return {
      proofVersion: STRUCTURAL_PROOF_VERSION,
      validatorCodeVersion: VALIDATOR_CODE_VERSION,
      proofHash,
      transformClass: partial.transformClass,
      direction: partial.direction,
      classEligible: partial.classEligible,
      autoPromoteAllowedEffective: partial.autoPromoteAllowedEffective,
      effectiveReason: partial.effectiveReason,
      candidateAdmissionPass: partial.candidateAdmissionPass,
      candidateAdmissionErrors: partial.candidateAdmissionErrors,
      packEnvelopeMetadataFrozen: partial.packEnvelopeMetadataFrozen,
      p2dbInputsFrozen: partial.p2dbInputsFrozen,
      p2dbStructuralInputsHashBase: partial.p2dbHashBase,
      p2dbStructuralInputsHashCandidate: partial.p2dbHashCandidate,
      protectedGolden: partial.protectedGolden,
      protectedGoldenPass: partial.protectedGolden.pass,
      protectedGoldenVectorsHash: partial.protectedGolden.vectorsHash ?? PROTECTED_GOLDEN_VECTORS_HASH,
      addedIds: partial.addedIds,
      removedIds: partial.removedIds,
      modifiedIds: partial.modifiedIds,
      nonPolicyModifiedIds: partial.nonPolicyModifiedIds,
      schedAppended: partial.schedAppended,
      schedOtherChanged: partial.schedOtherChanged,
      witnesses: partial.witnesses,
      configRelaxationTrueIgnored: policy.relaxationInputTrueIgnored,
      canonicalTighteningAutoPromoteEffective: policy.tightening,
      canonicalEquivalentAutoPromoteEffective: policy.equivalent,
      baseCompositionHash: partial.baseCompositionHash,
      candidateCompositionHash: partial.candidateCompositionHash,
      detail: partial.detail,
      proofCore,
    };
  }

  if (!Array.isArray(basePacks) || !Array.isArray(candidatePacks) || basePacks.length === 0 || candidatePacks.length === 0) {
    return finalize({
      transformClass: 'none', direction: 'unknown', classEligible: false, autoPromoteAllowedEffective: false,
      effectiveReason: 'CANDIDATE_VIEW_BUILD_FAILED', candidateAdmissionPass: false, candidateAdmissionErrors: [],
      packEnvelopeMetadataFrozen: false, p2dbInputsFrozen: false, p2dbHashBase: null, p2dbHashCandidate: null,
      protectedGolden: emptyGolden, addedIds: [], removedIds: [], modifiedIds: [], nonPolicyModifiedIds: [],
      schedAppended: {}, schedOtherChanged: [], witnesses: emptyWitness, baseCompositionHash: null, candidateCompositionHash: null,
      detail: 'pack lists must be non-empty arrays',
    });
  }

  let baseView: LexiconView;
  let candidateView: LexiconView;
  try {
    baseView = buildLexiconView(basePacks, { seedActiveRecords: SEED_REGISTRY.activeCanonical });
  } catch (error) {
    return finalize({
      transformClass: 'none', direction: 'unknown', classEligible: false, autoPromoteAllowedEffective: false,
      effectiveReason: 'CANDIDATE_VIEW_BUILD_FAILED', candidateAdmissionPass: false, candidateAdmissionErrors: [],
      packEnvelopeMetadataFrozen: false, p2dbInputsFrozen: false, p2dbHashBase: null, p2dbHashCandidate: null,
      protectedGolden: emptyGolden, addedIds: [], removedIds: [], modifiedIds: [], nonPolicyModifiedIds: [],
      schedAppended: {}, schedOtherChanged: [], witnesses: emptyWitness, baseCompositionHash: null, candidateCompositionHash: null,
      detail: `base view build failed: ${String((error as Error)?.message ?? error)}`,
    });
  }
  try {
    candidateView = buildLexiconView(candidatePacks, { seedActiveRecords: SEED_REGISTRY.activeCanonical });
  } catch (error) {
    return finalize({
      transformClass: 'none', direction: 'unknown', classEligible: false, autoPromoteAllowedEffective: false,
      effectiveReason: 'CANDIDATE_VIEW_BUILD_FAILED', candidateAdmissionPass: false, candidateAdmissionErrors: [],
      packEnvelopeMetadataFrozen: false, p2dbInputsFrozen: false, p2dbHashBase: null, p2dbHashCandidate: null,
      protectedGolden: emptyGolden, addedIds: [], removedIds: [], modifiedIds: [], nonPolicyModifiedIds: [],
      schedAppended: {}, schedOtherChanged: [], witnesses: emptyWitness,
      baseCompositionHash: baseView.activeCompositionHash, candidateCompositionHash: null,
      detail: `candidate view build failed: ${String((error as Error)?.message ?? error)}`,
    });
  }

  const admission = validatePackSet(candidatePacks, { ajv: false });
  const admissionPass = admission.ok === true;
  if (!admissionPass) {
    return finalize({
      transformClass: 'none', direction: 'unknown', classEligible: false, autoPromoteAllowedEffective: false,
      effectiveReason: 'CANDIDATE_PACK_SET_ADMISSION_INVALID', candidateAdmissionPass: false,
      candidateAdmissionErrors: [...admission.errors],
      packEnvelopeMetadataFrozen: false, p2dbInputsFrozen: false, p2dbHashBase: null, p2dbHashCandidate: null,
      protectedGolden: emptyGolden, addedIds: [], removedIds: [], modifiedIds: [], nonPolicyModifiedIds: [],
      schedAppended: {}, schedOtherChanged: [], witnesses: emptyWitness,
      baseCompositionHash: baseView.activeCompositionHash, candidateCompositionHash: candidateView.activeCompositionHash,
      detail: `candidate pack set admission invalid: ${admission.errors.slice(0, 6).join('; ')}`,
    });
  }

  // Diff entries by id.
  const baseIds = [...baseView.entriesById.keys()];
  const candIds = [...candidateView.entriesById.keys()];
  const addedIds = candIds.filter((id) => !baseView.entriesById.has(id)).sort();
  const removedIds = baseIds.filter((id) => !candidateView.entriesById.has(id)).sort();
  const modifiedIds: string[] = [];
  for (const id of baseIds) {
    if (!candidateView.entriesById.has(id)) continue;
    const b = baseView.entriesById.get(id)!;
    const c = candidateView.entriesById.get(id)!;
    if (canonicalJsonStrict(b) !== canonicalJsonStrict(c)) modifiedIds.push(id);
  }
  modifiedIds.sort();
  const nonPolicyModifiedIds: string[] = [];
  for (const id of modifiedIds) {
    const b = baseView.entriesById.get(id)!;
    const c = candidateView.entriesById.get(id)!;
    if (id.startsWith('policy-binding') || (b.kind === 'policy-binding' && c.kind === 'policy-binding')) {
      if (canonicalJsonStrict(entryWithoutSchedules(b)) !== canonicalJsonStrict(entryWithoutSchedules(c))) nonPolicyModifiedIds.push(id);
    } else {
      nonPolicyModifiedIds.push(id);
    }
  }
  // More robust: any policy-binding entry whose non-schedule fields changed is flagged even if id arbitrary.
  for (const id of modifiedIds) {
    if (nonPolicyModifiedIds.includes(id)) continue;
    const b = baseView.entriesById.get(id)!;
    const c = candidateView.entriesById.get(id)!;
    if (b.kind === 'policy-binding' && c.kind === 'policy-binding') {
      if (canonicalJsonStrict(entryWithoutSchedules(b)) !== canonicalJsonStrict(entryWithoutSchedules(c))) nonPolicyModifiedIds.push(id);
    }
  }

  // Envelope metadata freeze: same pack count and each pack's top-level fields except entries/contentHash canonical equal.
  let packEnvelopeMetadataFrozen = basePacks.length === candidatePacks.length;
  if (packEnvelopeMetadataFrozen) {
    const baseByPackId = new Map<string, LexiconPack>();
    for (const p of basePacks) baseByPackId.set(p.packId, p);
    const candPackIds = new Set<string>();
    for (const p of candidatePacks) {
      if (candPackIds.has(p.packId)) { packEnvelopeMetadataFrozen = false; break; }
      candPackIds.add(p.packId);
      const b = baseByPackId.get(p.packId);
      if (!b) { packEnvelopeMetadataFrozen = false; break; }
      const envOf = (pack: LexiconPack): Record<string, unknown> => {
        const rec: Record<string, unknown> = { ...(pack as unknown as Record<string, unknown>) };
        delete rec.entries;
        delete rec.contentHash;
        return rec;
      };
      if (canonicalJsonStrict(envOf(b)) !== canonicalJsonStrict(envOf(p))) { packEnvelopeMetadataFrozen = false; break; }
    }
    if (candPackIds.size !== baseByPackId.size) packEnvelopeMetadataFrozen = false;
  }

  // Schedules diff from merged policy.
  const baseSched = baseView.policy.schedules as Readonly<Record<string, readonly string[]>>;
  const candSched = candidateView.policy.schedules as Readonly<Record<string, readonly string[]>>;
  const schedAppended: Record<string, string[]> = {};
  const schedOtherChanged: string[] = [];
  const allSchedKeys = new Set([...Object.keys(baseSched), ...Object.keys(candSched)]);
  for (const key of [...allSchedKeys].sort()) {
    const b = baseSched[key];
    const c = candSched[key];
    if (!Array.isArray(b) || !Array.isArray(c)) { schedOtherChanged.push(key); continue; }
    if (canonicalJsonStrict(b) === canonicalJsonStrict(c)) continue;
    if (c.length > b.length && b.every((v, i) => c[i] === v)) {
      schedAppended[key] = c.slice(b.length);
    } else {
      schedOtherChanged.push(key);
    }
  }
  const nonSchedulePolicyUnchanged = canonicalJsonStrict(policyWithoutSchedules(baseView)) === canonicalJsonStrict(policyWithoutSchedules(candidateView));

  // O-2 p2db structural inputs freeze.
  let p2dbHashBase: string | null = null;
  let p2dbHashCandidate: string | null = null;
  try { p2dbHashBase = computeP2DbStructuralInputsHash(baseView); } catch { p2dbHashBase = null; }
  try { p2dbHashCandidate = computeP2DbStructuralInputsHash(candidateView); } catch { p2dbHashCandidate = null; }
  const p2dbInputsFrozen = p2dbHashBase !== null && p2dbHashCandidate !== null && p2dbHashBase === p2dbHashCandidate;

  // ProtectedGolden independent sample gate.
  const protectedGolden = evaluateProtectedGolden(candidatePacks, options);

  const baseConsumers = buildConsumerGraph(baseView);
  const candidateConsumers = buildConsumerGraph(candidateView);

  let transformClass: TransformClass = 'none';
  let direction: TransformDirection = 'unknown';
  let classEligible = false;
  let effectiveReason = 'NON_CLOSED_TRANSFORM_NOT_AUTO_PROMOTABLE';
  let detail = '';
  let witnessValidation: WitnessValidationResult = emptyWitness;
  let baseSigComputed = false;
  let equivalentLayoutOk = false;

  const detailConflicts: string[] = [];

  // Proposal op adjust-entry is always rejected (audit enum only).
  if (proposalOp === 'adjust-entry') {
    effectiveReason = 'ADJUST_ENTRY_ALWAYS_REJECTED';
    detail = 'adjust-entry is retained for audit only and is never auto-promoted';
  } else if (!packEnvelopeMetadataFrozen) {
    effectiveReason = 'PACK_ENVELOPE_METADATA_CHANGED';
    detail = 'pack envelope metadata/compatibility/budget/provenance changed';
  } else if (!p2dbInputsFrozen) {
    effectiveReason = 'O2_P2DB_INPUT_SET_CHANGED';
    detail = 'O-2 P2DB structural input hash changed';
    direction = detectDirectionFallback(baseView, candidateView, addedIds, removedIds, modifiedIds);
  } else {
    // ---------- Class 1: blocker-disjunctive-append ----------
    const tryClass1 = (): { ok: boolean; reason: string; detail: string } => {
      if (removedIds.length > 0) return { ok: false, reason: 'REMOVED_IDS_NOT_EMPTY', detail: 'class1 requires no removed entries' };
      if (nonPolicyModifiedIds.length > 0) return { ok: false, reason: 'EXISTING_ENTRIES_MODIFIED', detail: `class1 forbids modifying existing entries: ${nonPolicyModifiedIds.join(',')}` };
      if (!nonSchedulePolicyUnchanged) return { ok: false, reason: 'NON_SCHEDULE_POLICY_CHANGED', detail: 'class1 requires non-schedule policy unchanged' };
      const addedEntries = addedIds.map((id) => candidateView.entriesById.get(id)!);
      if (addedEntries.length === 0) return { ok: false, reason: 'NO_ADDED_ENTRIES', detail: 'class1 requires newly added blocker/surface-set entries' };
      for (const e of addedEntries) {
        if (e.kind !== 'blocker-binding' && e.kind !== 'surface-set') {
          return { ok: false, reason: 'ADDED_ENTRY_KIND_NOT_ALLOWED', detail: `class1 forbids adding ${e.kind}:${e.id}` };
        }
      }
      const addedBlockers = addedEntries.filter((e) => e.kind === 'blocker-binding');
      const addedSets = addedEntries.filter((e) => e.kind === 'surface-set');
      if (addedBlockers.length === 0 || addedBlockers.length > 16) return { ok: false, reason: 'NEW_BLOCKER_COUNT_INVALID', detail: `added blockers ${addedBlockers.length} must be 1..16` };
      if (addedSets.length > 16) return { ok: false, reason: 'NEW_SURFACE_SET_COUNT_INVALID', detail: `added surface sets ${addedSets.length} exceeds 16` };
      const addedSetIds = new Set(addedSets.map((e) => e.id));
      const addedBlockerIds = new Set(addedBlockers.map((e) => e.id));
      // Each new surface-set: 1..64 surfaces and referenced ONLY by newly added blockers.
      for (const setEntry of addedSets) {
        if (!Array.isArray(setEntry.surfaces) || setEntry.surfaces.length < 1 || setEntry.surfaces.length > 64) {
          return { ok: false, reason: 'NEW_SURFACE_SET_SURFACES_RANGE_INVALID', detail: `${setEntry.id} surfaces must be 1..64` };
        }
        const consumers = candidateConsumers.refsByEntry.get(setEntry.id) ?? [];
        for (const consumer of consumers) {
          if (consumer.kind !== 'blocker' || !addedBlockerIds.has(consumer.entryId)) {
            return { ok: false, reason: 'NEW_SURFACE_SET_NOT_ISOLATED', detail: `${setEntry.id} has non-new-blocker consumer ${consumer.kind}:${consumer.entryId}` };
          }
        }
        const baseConsumersOfSet = baseConsumers.refsByEntry.get(setEntry.id) ?? [];
        if (baseConsumersOfSet.length > 0) {
          return { ok: false, reason: 'NEW_SURFACE_SET_REFERENCED_IN_BASE', detail: `${setEntry.id} has base consumers` };
        }
      }
      // Schedule closure: only existing blockerPhase* keys tail-appended; non-blocker schedule any change rejected.
      for (const key of schedOtherChanged) {
        if (key.startsWith('blockerPhase')) {
          return { ok: false, reason: 'BLOCKER_PHASE_SCHEDULE_NOT_PURE_TAIL_APPEND', detail: `schedule ${key} changed non-tail` };
        }
        return { ok: false, reason: 'NON_BLOCKER_SCHEDULE_CHANGED', detail: `non-blocker schedule ${key} changed` };
      }
      const appendedKeys = Object.keys(schedAppended);
      for (const key of appendedKeys) {
        if (!key.startsWith('blockerPhase')) {
          return { ok: false, reason: 'NON_BLOCKER_SCHEDULE_CHANGED', detail: `non-blocker schedule ${key} appended` };
        }
        if (!Array.isArray(baseSched[key])) {
          return { ok: false, reason: 'BLOCKER_PHASE_SCHEDULE_NEW_KEY', detail: `schedule ${key} did not exist in baseline` };
        }
        const appended = schedAppended[key]!;
        if (appended.length > 8) return { ok: false, reason: 'SCHEDULE_APPEND_EXCEEDS_8', detail: `${key} appended ${appended.length}` };
        for (const blockerId of appended) {
          if (!addedBlockerIds.has(blockerId)) {
            return { ok: false, reason: 'SCHEDULE_APPEND_NOT_NEW_BLOCKER', detail: `${key} appended non-new ${blockerId}` };
          }
          const blocker = candidateView.entriesById.get(blockerId)!;
          const expectedPhase = scheduleKeyToPhase(key);
          if (!blocker.blockerSpec || blocker.blockerSpec.phase !== expectedPhase) {
            return { ok: false, reason: 'SCHEDULE_PHASE_MISMATCH', detail: `${blockerId} phase ${String(blocker.blockerSpec?.phase)} !== ${expectedPhase}` };
          }
        }
      }
      // Each new blocker phase must appear in corresponding schedule appended list.
      for (const blocker of addedBlockers) {
        const bs = blocker.blockerSpec;
        if (!bs) return { ok: false, reason: 'BLOCKER_SPEC_MISSING', detail: `${blocker.id} blockerSpec missing` };
        if (bs.scope === 'value') return { ok: false, reason: 'BLOCKER_SCOPE_VALUE_FORBIDDEN', detail: `${blocker.id} scope value forbidden` };
        if (!CANONICAL_BLOCKER_CODES.includes(bs.code)) return { ok: false, reason: 'BLOCKER_CODE_NOT_CANONICAL_45', detail: `${blocker.id} code ${bs.code}` };
        if (!bs.condition || bs.condition.op !== 'builtin-predicate') {
          return { ok: false, reason: 'BLOCKER_CONDITION_ROOT_NOT_BUILTIN', detail: `${blocker.id} condition root` };
        }
        const astErrors = collectAstAdmissionErrors(bs.condition, 'blocker', BUILTIN_SIGNATURE_TABLE);
        if (astErrors.length > 0) return { ok: false, reason: 'BLOCKER_CONDITION_AST_INVALID', detail: `${blocker.id}: ${astErrors[0]}` };
        const phaseErrs = collectBlockerPhaseBindingErrors([blocker], BUILTIN_SIGNATURE_TABLE);
        if (phaseErrs.length > 0) return { ok: false, reason: 'BLOCKER_PHASE_BINDING_INVALID', detail: `${blocker.id}: ${phaseErrs[0]}` };
        const scheduleKey = phaseToScheduleKey(String(bs.phase));
        const appended = schedAppended[scheduleKey];
        if (!appended || !appended.includes(blocker.id)) {
          return { ok: false, reason: 'NEW_BLOCKER_MISSING_FROM_PHASE_SCHEDULE', detail: `${blocker.id} missing from ${scheduleKey}` };
        }
        // ref-template cross references and ref-set polarity/slot checks.
        const condition = bs.condition;
        const builtinId = isObj(condition.params) && typeof condition.params.builtinId === 'string' ? condition.params.builtinId : '';
        const args = Array.isArray(condition.args) ? condition.args : [];
        let sawRefTemplate = false;
        const inspectNode = (node: unknown): void => {
          if (!isObj(node)) return;
          if (node.op === 'ref-template') sawRefTemplate = true;
          if (Array.isArray(node.args)) for (const child of node.args) inspectNode(child);
        };
        inspectNode(condition);
        if (sawRefTemplate) return { ok: false, reason: 'BLOCKER_REF_TEMPLATE_FORBIDDEN', detail: `${blocker.id} contains ref-template` };
        for (let argIndex = 0; argIndex < args.length; argIndex += 1) {
          const arg = args[argIndex];
          if (!isObj(arg) || arg.op !== 'ref-set') continue;
          const targetId = normalizeRefId(String(arg.ref ?? ''));
          const allowedSlot = (BLOCKER_MONOTONE_SET_SLOTS[builtinId] ?? []).includes(argIndex);
          if (addedSetIds.has(targetId)) continue;
          if (!allowedSlot) {
            return { ok: false, reason: 'BLOCKER_REF_SET_SLOT_NOT_MONOTONE', detail: `${blocker.id} arg${argIndex} ref-set ${targetId} is not a monotone append slot` };
          }
        }
        // Reject nested/non-root ref-set uses; schema already limits blocker args, double-check any ref-set not direct arg.
        const directArgSet = new Set<number>();
        for (let i = 0; i < args.length; i += 1) directArgSet.add(i);
        let nestedRefSet = false;
        const inspectNested = (node: unknown, depth: number): void => {
          if (!isObj(node) || depth > 8) return;
          if (node.op === 'ref-set' && depth > 1) nestedRefSet = true;
          if (Array.isArray(node.args)) for (const child of node.args) inspectNested(child, depth + 1);
        };
        for (let i = 0; i < args.length; i += 1) {
          const a = args[i];
          if (isObj(a) && a.op === 'ref-set') continue;
          inspectNested(a, 2);
        }
        if (nestedRefSet) return { ok: false, reason: 'BLOCKER_REF_SET_NESTED_FORBIDDEN', detail: `${blocker.id} nested ref-set` };
        // New blocker must not be referenced by any template ref.
        const blockerConsumers = candidateConsumers.refsByEntry.get(blocker.id) ?? [];
        for (const consumer of blockerConsumers) {
          if (consumer.kind === 'template' || consumer.kind === 'templateOther') {
            return { ok: false, reason: 'NEW_BLOCKER_REFERENCED_BY_TEMPLATE', detail: `${blocker.id} referenced by template` };
          }
        }
        if (directArgSet.size === 0 && args.length === 0) { /* zero-arg blocker builtins allowed */ }
      }
      // Any old blocker referencing new set already caught; any new set referencing unknown handled by admission.
      return { ok: true, reason: '', detail: '' };
    };

    // ---------- Class 2: positive-independent-member-remove ----------
    const tryClass2 = (): { ok: boolean; reason: string; detail: string } => {
      if (proposalOp === 'adjust-entry') return { ok: false, reason: 'ADJUST_ENTRY_ALWAYS_REJECTED', detail: 'adjust-entry rejected' };
      if (addedIds.length > 0) return { ok: false, reason: 'CLASS2_ADDED_IDS_NOT_EMPTY', detail: 'class2 forbids added entries' };
      if (removedIds.length > 0) return { ok: false, reason: 'CLASS2_REMOVED_IDS_NOT_EMPTY', detail: 'class2 forbids removed entries' };
      if (Object.keys(schedAppended).length > 0 || schedOtherChanged.length > 0) {
        return { ok: false, reason: 'CLASS2_SCHEDULE_CHANGED', detail: 'class2 requires zero schedule changes' };
      }
      if (!nonSchedulePolicyUnchanged) return { ok: false, reason: 'NON_SCHEDULE_POLICY_CHANGED', detail: 'class2 requires non-schedule policy unchanged' };
      if (modifiedIds.length === 0) return { ok: false, reason: 'CLASS2_NO_MODIFIED_SURFACE_SET', detail: 'class2 requires modified surface-set entries' };
      for (const id of modifiedIds) {
        const b = baseView.entriesById.get(id)!;
        const c = candidateView.entriesById.get(id)!;
        if (b.kind !== 'surface-set' || c.kind !== 'surface-set') {
          return { ok: false, reason: 'CLASS2_MODIFIED_ENTRY_NOT_SURFACE_SET', detail: `${id} kind ${b.kind}/${c.kind}` };
        }
        if (canonicalJsonStrict(entryWithoutSurfaces(b)) !== canonicalJsonStrict(entryWithoutSurfaces(c))) {
          return { ok: false, reason: 'CLASS2_SURFACE_SET_OTHER_FIELDS_CHANGED', detail: `${id} fields other than surfaces changed` };
        }
        if (!isStringArray(b.surfaces) || !isStringArray(c.surfaces)) {
          return { ok: false, reason: 'CLASS2_SURFACES_INVALID', detail: `${id} surfaces invalid` };
        }
        if (!isStrictOrderedSubsequence(b.surfaces, c.surfaces)) {
          return { ok: false, reason: 'CLASS2_NOT_STRICT_ORDERED_SUBSEQUENCE', detail: `${id} candidate surfaces are not a strict ordered subsequence removal` };
        }
        // Reverse consumer closure.
        const baseRefs = baseConsumers.refsByEntry.get(id) ?? [];
        const candRefs = candidateConsumers.refsByEntry.get(id) ?? [];
        if (baseRefs.length !== candRefs.length) {
          return { ok: false, reason: 'CLASS2_CONSUMER_GRAPH_CHANGED', detail: `${id} consumer count changed` };
        }
        let positiveTemplateConsumers = 0;
        for (const refs of [baseRefs, candRefs]) {
          // First pass: strict consumer-kind isolation (no blocker/templateOther/core/policy/softReason consumers).
          for (const ref of refs) {
            if (ref.kind === 'blocker' || ref.kind === 'templateOther' || ref.kind === 'corePolicy' || ref.kind === 'softReason') {
              return { ok: false, reason: 'CLASS2_SHARED_OR_CORE_CONSUMER', detail: `${id} has ${ref.kind} consumer ${ref.pointer}` };
            }
            if (ref.kind !== 'template') {
              return { ok: false, reason: 'CLASS2_CONSUMER_NOT_POSITIVE_TEMPLATE', detail: `${id} consumer kind ${ref.kind}` };
            }
          }
          if (refs.length === 0) {
            return { ok: false, reason: 'CLASS2_NO_POSITIVE_TEMPLATE_CONSUMER', detail: `${id} has zero positive template consumers` };
          }
          // Second pass: every reference must be a non-negated positiveRemovalTightens slot.
          let positiveCount = 0;
          for (const ref of refs) {
            const allowed = ref.builtinId !== null && ref.argIndex !== null
              && (POSITIVE_TEMPLATE_TIGHTENING_SET_SLOTS[ref.builtinId] ?? []).includes(ref.argIndex);
            if (!allowed) {
              const isExclusion = ref.builtinId !== null && ref.argIndex !== null
                && (POSITIVE_TEMPLATE_EXCLUSION_SET_SLOTS[ref.builtinId] ?? []).includes(ref.argIndex);
              return {
                ok: false,
                reason: isExclusion ? 'CLASS2_EXCLUSION_SLOT_NOT_TIGHTENING' : 'CLASS2_SLOT_NOT_POSITIVE_REMOVAL_TIGHTENING',
                detail: `${id} referenced at ${ref.pointer} which is not positiveRemovalTightens`,
              };
            }
            if (ref.negated) {
              return { ok: false, reason: 'CLASS2_NEGATED_REFERENCE', detail: `${id} referenced under not at ${ref.pointer}` };
            }
            positiveCount += 1;
          }
          if (positiveCount === 0) {
            return { ok: false, reason: 'CLASS2_NO_POSITIVE_TEMPLATE_CONSUMER', detail: `${id} has zero positive template consumers` };
          }
          if (refs === baseRefs) positiveTemplateConsumers = positiveCount;
          else if (candRefs.length > 0 && positiveCount === positiveTemplateConsumers) { /* same count */ }
        }
      }
      return { ok: true, reason: '', detail: '' };
    };

    // ---------- Class 3: equivalent-multiproof-normalization ----------
    const tryClass3 = (): { ok: boolean; reason: string; detail: string; witnesses: WitnessValidationResult } => {
      if (proposalOp === 'adjust-entry') {
        return { ok: false, reason: 'ADJUST_ENTRY_ALWAYS_REJECTED', detail: 'adjust-entry rejected', witnesses: emptyWitness };
      }
      if (addedIds.length > 0 || removedIds.length > 0 || modifiedIds.length > 0) {
        return { ok: false, reason: 'EQUIVALENT_ENTRY_OR_POLICY_DIFF', detail: 'equivalent requires zero entry/policy changes', witnesses: emptyWitness };
      }
      if (Object.keys(schedAppended).length > 0 || schedOtherChanged.length > 0 || !nonSchedulePolicyUnchanged) {
        return { ok: false, reason: 'EQUIVALENT_ENTRY_OR_POLICY_DIFF', detail: 'equivalent requires policy fully unchanged', witnesses: emptyWitness };
      }
      const sigBase = canonicalJsonStrict(computeFullDecisionViewSignature(baseView));
      const sigCand = canonicalJsonStrict(computeFullDecisionViewSignature(candidateView));
      if (sigBase !== sigCand) {
        return { ok: false, reason: 'FULL_DECISION_VIEW_SIGNATURE_DIFF', detail: 'full canonical pack bytes / activeCompositionHash / decision metadata differ', witnesses: emptyWitness };
      }
      let explicitWitnesses: unknown = undefined;
      let hasExplicit = false;
      if (options.witnesses !== undefined) { explicitWitnesses = options.witnesses; hasExplicit = true; }
      else if (options.proofWitnesses !== undefined) { explicitWitnesses = options.proofWitnesses; hasExplicit = true; }
      else if (options.equivalentWitnesses !== undefined) { explicitWitnesses = options.equivalentWitnesses; hasExplicit = true; }
      let witnesses: WitnessValidationResult;
      if (hasExplicit) {
        witnesses = validateEquivalentWitnesses(explicitWitnesses, basePacks, candidatePacks);
      } else if (options.requireExplicitWitnesses === true) {
        witnesses = { valid: false, reason: 'fingerprint_witness_missing', methods: [], checkedCount: 0, computed: computeEquivalentWitnessFingerprints(candidatePacks) };
      } else {
        const computed = computeEquivalentWitnessFingerprints(candidatePacks);
        const baseComputed = computeEquivalentWitnessFingerprints(basePacks);
        const ok = Object.keys(computed).every((k) => computed[k] === baseComputed[k]);
        const generated = [
          { method: 'sorted-surface-set-equality', fingerprint: computed['sorted-surface-set-equality'] },
          { method: 'sha256-multiset-fingerprint', fingerprint: computed['sha256-multiset-fingerprint'] },
        ];
        witnesses = ok
          ? validateEquivalentWitnesses(generated, basePacks, candidatePacks)
          : { valid: false, reason: 'fingerprint_witness_mismatch', methods: generated.map((w) => w.method), checkedCount: 2, computed };
      }
      if (!witnesses.valid) {
        return { ok: false, reason: witnesses.reason ?? 'fingerprint_witness_missing', detail: 'equivalent witness validation failed', witnesses };
      }
      return { ok: true, reason: '', detail: '', witnesses };
    };

    const class3Attempt = tryClass3();
    // Try equivalent first only if no diff; class1/class2 handle structural changes.
    if (class3Attempt.ok) {
      transformClass = 'equivalent-multiproof-normalization';
      direction = 'equivalent';
      classEligible = true;
      witnessValidation = class3Attempt.witnesses;
      effectiveReason = 'EQUIVALENT_MULTIPROOF_NORMALIZATION';
      detail = 'canonical pack bytes and decision metadata unchanged; dual-method witnesses verified';
    } else {
      // Try class1 and class2 based on diff shape.
      const class1Attempt = tryClass1();
      if (class1Attempt.ok) {
        transformClass = 'blocker-disjunctive-append';
        direction = 'tighten';
        classEligible = true;
        effectiveReason = 'BLOCKER_DISJUNCTIVE_APPEND';
        detail = 'closed blocker-disjunctive-append transform verified';
      } else {
        const class2Attempt = tryClass2();
        if (class2Attempt.ok) {
          transformClass = 'positive-independent-member-remove';
          direction = 'tighten';
          classEligible = true;
          effectiveReason = 'POSITIVE_INDEPENDENT_MEMBER_REMOVE';
          detail = 'closed positive-independent-member-remove transform verified';
        } else {
          // Choose most informative rejection reason.
          const c3Diff = class3Attempt.reason;
          if (c3Diff === 'fingerprint_witness_missing' || c3Diff === 'fingerprint_witness_mismatch') {
            effectiveReason = c3Diff;
            witnessValidation = class3Attempt.witnesses;
            detail = class3Attempt.detail;
            baseSigComputed = true;
          } else {
            const class2Meaningful = class2Attempt.reason !== '' && class2Attempt.reason !== 'CLASS2_NO_MODIFIED_SURFACE_SET';
            const class1Meaningful = class1Attempt.reason !== '' && class1Attempt.reason !== 'NO_ADDED_ENTRIES';
            if (class2Meaningful && addedIds.length === 0 && removedIds.length === 0) {
              effectiveReason = class2Attempt.reason;
              detail = class2Attempt.detail;
            } else if (class1Meaningful) {
              effectiveReason = class1Attempt.reason;
              detail = class1Attempt.detail;
            } else if (class2Meaningful) {
              effectiveReason = class2Attempt.reason;
              detail = class2Attempt.detail;
            } else {
              effectiveReason = 'NON_CLOSED_TRANSFORM_NOT_AUTO_PROMOTABLE';
              detail = class1Attempt.detail || class2Attempt.detail;
            }
          }
          direction = detectDirectionFallback(baseView, candidateView, addedIds, removedIds, modifiedIds);
          if (removedIds.some((id) => baseView.entriesById.get(id)?.kind === 'blocker-binding') || direction === 'relax') {
            direction = 'relax';
            if (!effectiveReason.includes('RELAX')) effectiveReason = `RELAXATION_NOT_ALLOWED:${effectiveReason}`;
          }
          classEligible = false;
        }
      }
    }
    if (baseSigComputed) { /* no-op for deterministic binding */ }
    if (equivalentLayoutOk) { /* reserved */ }
    if (detailConflicts.length > 0) { /* reserved */ }
  }

  // ProtectedGolden gate is mandatory on top of structural class eligibility.
  if (proposalOp !== 'adjust-entry' && packEnvelopeMetadataFrozen && p2dbInputsFrozen && classEligible && !protectedGolden.pass) {
    classEligible = false;
    effectiveReason = 'PROTECTED_GOLDEN_REGRESSION';
    detail = `ProtectedGolden regression failed (${protectedGolden.failures.slice(0, 3).map((f) => `${f.id}:${f.field}`).join(',')})`;
  }

  // Auto-promote effective decision (production defaults: tightening off, relaxation hard false, equivalent on).
  let autoPromoteAllowedEffective = false;
  if (!classEligible) {
    autoPromoteAllowedEffective = false;
    if (direction === 'relax' && !effectiveReason.startsWith('RELAXATION')) {
      effectiveReason = 'CANONICAL_RELAXATION_HARD_BLOCKED';
    }
  } else if (transformClass === 'equivalent-multiproof-normalization') {
    autoPromoteAllowedEffective = protectedGolden.pass && policy.equivalent;
    if (!autoPromoteAllowedEffective) effectiveReason = 'EQUIVALENT_AUTO_PROMOTE_DISABLED';
  } else {
    // tighten classes
    if (!policy.tightening) {
      autoPromoteAllowedEffective = false;
      effectiveReason = 'TIGHTEN_DISABLED_BY_DEFAULT_POLICY_CANONICAL_TIGHTENING_AUTO_PROMOTE_FALSE';
    } else {
      autoPromoteAllowedEffective = protectedGolden.pass;
      if (!autoPromoteAllowedEffective) effectiveReason = 'PROTECTED_GOLDEN_REGRESSION';
    }
  }

  return finalize({
    transformClass,
    direction,
    classEligible,
    autoPromoteAllowedEffective,
    effectiveReason,
    candidateAdmissionPass: true,
    candidateAdmissionErrors: [],
    packEnvelopeMetadataFrozen,
    p2dbInputsFrozen,
    p2dbHashBase,
    p2dbHashCandidate,
    protectedGolden,
    addedIds,
    removedIds,
    modifiedIds,
    nonPolicyModifiedIds,
    schedAppended,
    schedOtherChanged,
    witnesses: witnessValidation,
    baseCompositionHash: baseView.activeCompositionHash,
    candidateCompositionHash: candidateView.activeCompositionHash,
    detail,
  });
}

export function computeStructuralProofHash(
  basePacks: readonly LexiconPack[],
  candidatePacks: readonly LexiconPack[],
  options: StructuralProofOptions = {},
): string {
  return computeStructuralProof(basePacks, candidatePacks, options).proofHash;
}

export const CANONICAL_STRUCTURAL_PROOF_CATEGORIES = CANONICAL_CATEGORY_IDS;

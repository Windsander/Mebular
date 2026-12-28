// Unified Lexicon U2 (G-U2-1..5) control-plane unit/properties tests:
// pack/registry validator, activeGray TTL + GC, HashArena/StringArena, ByteAccountant/LRU/GC/gunzip,
// P1-4 machine integrity credential, O-6 DCO/MIT release policy and lifecycle integration.
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from '@jest/globals';
import {
  DEFAULT_BUDGET_POLICY,
  DEFAULT_ROLLOUT_POLICY,
  CANONICAL_BLOCKER_CODES,
  CANONICAL_CATEGORY_IDS,
  CANONICAL_ENABLED_LANGUAGES,
  CANONICAL_POSITIVE_RULE_CODES,
  VALIDATOR_CODE_VERSION,
  computeBudgetPolicyHash,
  computeDcoSignoffPresentInCommits,
  computeDeterministicStructuralProofHash,
  computeRolloutPolicyHash,
  selectActiveGrayForLoad,
  validateBudgetPolicy,
  validateExternalPackReleasePolicy,
  validateMachineIntegrityCredential,
  validatePack,
  validatePackSet,
  validateRegistry,
  validateRolloutPolicy,
} from '../../src/sidecar/evidence/lexicon/pack-validator.js';
import {
  HashArena,
  HASH_ARENA_LOAD_FACTOR_CAP,
  HASH_ARENA_MAX_PROBES,
  StringArena,
  hashString32,
} from '../../src/sidecar/evidence/lexicon/hash-arena.js';
import {
  ByteAccountant,
  GLOBAL_INDEX_BUDGET,
  LEXICON_TOTAL_BUDGET_BYTES,
  gunzipBounded,
} from '../../src/sidecar/evidence/lexicon/lru-and-budget.js';
import {
  computeIntegrityKeyId,
  createMachineIntegrityCredential,
  generateLocalIntegrityKey,
  loadLocalIntegrityKey,
  verifyMachineIntegrityCredential,
} from '../../src/sidecar/evidence/lexicon/integrity-credential.js';
import {
  buildFullExampleRegistry,
  buildLexiconCredentialProofContext,
  compilePackIndex,
  createLexiconRuntimeLifecycle,
  loadLexiconRegistry,
  loadRollbackToSeed,
  loadSeedLexiconRuntime,
  releaseLoadedLexiconAccounting,
} from '../../src/sidecar/evidence/lexicon/pack-registry-loader.js';
import {
  SEED_PACKS,
  SEED_REGISTRY,
} from '../../src/sidecar/evidence/lexicon/seed-packs.js';
import {
  buildLexiconView,
  computeActiveCompositionHashFromRecords,
  computePackContentHash,
} from '../../src/sidecar/evidence/lexicon/lexicon-view.js';
import { createPackDrivenEngine } from '../../src/sidecar/evidence/lexicon/index.js';
import { normalizeB1 } from '../../src/sidecar/normalization.js';
import { createStepBudget, currentStepBudget } from '../../src/sidecar/evidence/lexicon/step-budget.js';
import { HARD_LIMITS } from '../../src/sidecar/evidence/lexicon/hard-limits.js';
import { classifyEvidence } from '../../src/sidecar/evidence.js';

const tempDirs: string[] = [];
function tempDir(prefix = 'mebular-u2-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function makeGrayPack(options: {
  packId?: string;
  lang?: string;
  builtAtEpochMs?: number;
  packLicense?: string;
  entryLicense?: string;
  originClass?: string;
  surface?: string;
} = {}): Record<string, any> {
  const base = clone(SEED_PACKS[0]) as Record<string, any>;
  const lang = options.lang ?? 'fr';
  const builtAt = options.builtAtEpochMs ?? 1000;
  const pack: Record<string, any> = {
    schemaVersion: 'mebular-unified-lexicon-v1',
    packId: options.packId ?? `${lang}-gray`,
    packVersion: '1.0.0',
    tier: 'gray',
    lang,
    script: 'Latin',
    indexMode: 'hash-arena',
    extendsPacks: [],
    compatibility: base.compatibility,
    budget: {
      maxEntries: 20000, maxTotalSurfaces: 40000, maxCanonicalBytes: 2097152, maxCompiledIndexBytes: 4194304,
      maxSurfaceCodePoints: 32, maxCjkSegmentationCodePoints: 1, maxTemplateNodes: 64, maxPatternLength: 64, maxTrieNodes: 131072,
    },
    entries: [{
      id: `gray.obs.${lang}.one`,
      version: '1.0.0',
      order: 0,
      lang,
      kind: 'observation-cue',
      category: `${lang}-gray-cue`,
      surfaces: [options.surface ?? 'bonjour'],
      match: {
        mode: 'folded-exact', caseFold: true, normalization: 'none', boundary: 'none',
        joinerPolicy: 'none', maxSurfaceCodePoints: 8, maxTokenSpan: 1,
      },
      tokenization: { strategy: 'none', participatesInCjkPrefix: false, glueClass: 'none' },
      polarity: 'neutral',
      role: 'NONE',
      priority: 100,
      budget: { maxSurfaces: 1, maxSurfaceCodePoints: 8, maxCanonicalBytes: 65536 },
      provenance: {
        origin: 'gray-auto',
        originClass: options.originClass ?? 'local-user-derived',
        sourceRef: 'local:test',
        evidenceHashes: [],
        createdAtEpochMs: builtAt,
        license: options.entryLicense ?? 'not-applicable-local-derived',
      },
    }],
    provenance: {
      origin: 'gray-self-learning',
      sourceRef: 'local:test',
      builtAtEpochMs: builtAt,
      parentContentHash: null,
      proposalHash: null,
      license: options.packLicense ?? 'not-applicable-local-derived',
    },
    contentHash: '',
  };
  pack.contentHash = computePackContentHash(pack as never);
  return pack;
}

function makeNonSeedPacks(): { packs: Record<string, any>[]; registry: Record<string, any> } {
  const packs = clone(SEED_PACKS) as Record<string, any>[];
  packs[0]!.provenance = { ...packs[0]!.provenance, builtAtEpochMs: 1234567 };
  packs[0]!.contentHash = computePackContentHash(packs[0] as never);
  const registry = clone(SEED_REGISTRY) as Record<string, any>;
  registry.registryVersion = '1.1.0';
  registry.activeCanonical = registry.activeCanonical.map((r: Record<string, any>) =>
    r.packId === packs[0]!.packId ? { ...r, contentHash: packs[0]!.contentHash } : r,
  );
  return { packs, registry };
}

function makeStandbyPack(packId: string, builtAtEpochMs = 1000): Record<string, any> {
  const pack = clone(SEED_PACKS[0]) as Record<string, any>;
  pack.packId = packId;
  pack.packVersion = '1.0.0';
  pack.provenance = { ...pack.provenance, builtAtEpochMs };
  pack.contentHash = computePackContentHash(pack as never);
  return pack;
}

function proofCandidatePacksFor(registry: Record<string, any>, packs: readonly Record<string, any>[], nowEpochMs: number): Record<string, any>[] {
  const canonicalPacks = (registry.activeCanonical as Array<Record<string, any>>).map((r) =>
    packs.find((p) => p.tier === 'canonical' && p.packId === r.packId && p.packVersion === r.packVersion && p.contentHash === r.contentHash),
  ).filter((p): p is Record<string, any> => Boolean(p));
  const selection = selectActiveGrayForLoad(registry as never, packs as never, nowEpochMs);
  const keptGrayPackIds = new Set(selection.activeGray.map((r) => r.packId));
  const grayPacks = packs.filter((p) => p.tier === 'gray' && keptGrayPackIds.has(p.packId));
  return [...canonicalPacks, ...grayPacks];
}

function makeCredentialForRegistry(
  registry: Record<string, any>,
  packs: readonly Record<string, any>[],
  nowEpochMs: number,
  keyPath: string,
  options: { proofPacks?: readonly Record<string, any>[]; standbyPacks?: readonly Record<string, any>[] } = {},
): ReturnType<typeof createMachineIntegrityCredential> {
  const activeRecords = (registry.activeCanonical as Array<Record<string, any>>).map((r) => ({
    packId: r.packId, packVersion: r.packVersion, contentHash: r.contentHash,
  }));
  const composition = computeActiveCompositionHashFromRecords(
    activeRecords, registry.parserSemanticsHash, registry.mergeSemanticsVersion,
  );
  const candidatePacks = options.proofPacks ?? proofCandidatePacksFor(registry, packs, nowEpochMs);
  const proofContext = buildLexiconCredentialProofContext(registry, {
    callerContext: null,
    standbyPacks: options.standbyPacks ?? [],
  });
  return createMachineIntegrityCredential({
    keyPath,
    issuedAtEpochMs: 1000,
    tuple: {
      packHash: composition,
      parentHash: registry.fallbackCanonicalCompositionHash,
      parserSemanticsHash: registry.parserSemanticsHash,
      budgetPolicyHash: computeBudgetPolicyHash(DEFAULT_BUDGET_POLICY),
      rolloutPolicyHash: computeRolloutPolicyHash(DEFAULT_ROLLOUT_POLICY),
      validatorCodeVersion: VALIDATOR_CODE_VERSION,
      proofResultHash: computeDeterministicStructuralProofHash(candidatePacks, proofContext),
    },
  });
}

function communityPack(): Record<string, any> {
  const pack = clone(SEED_PACKS[0]) as Record<string, any>;
  pack.packId = 'zz-community-ext';
  pack.packVersion = '1.0.0';
  pack.provenance = {
    origin: 'community-external', sourceRef: 'https://example.invalid/pack', builtAtEpochMs: 1000,
    parentContentHash: null, proposalHash: null, license: 'MIT',
  };
  for (const e of pack.entries) {
    e.provenance = {
      ...e.provenance,
      origin: 'community-external',
      originClass: 'community-external',
      license: 'MIT',
    };
  }
  pack.contentHash = computePackContentHash(pack as never);
  return pack;
}

describe('G-U2-1 pack/registry validation, canonical composition ordering and activeGray TTL', () => {
  it('validates seed packs/registry/budget/rollout with Ajv + pure JS and pins canonical closed sets', () => {
    expect(CANONICAL_CATEGORY_IDS).toHaveLength(39);
    expect(CANONICAL_BLOCKER_CODES).toHaveLength(45);
    expect(CANONICAL_POSITIVE_RULE_CODES).toEqual([
      'S1_FIRST_PERSON_ASSERTION', 'S2_SELF_POSSESSIVE', 'S3_VALUE_FIRST_RELATIVE', 'S4_DIRECTIVE', 'S6_SELF_HEDGE',
    ]);
    expect(CANONICAL_ENABLED_LANGUAGES).toEqual(['und', 'en', 'zh']);
    expect(validateRegistry(SEED_REGISTRY)).toMatchObject({ ok: true, errors: [] });
    expect(validateRegistry(SEED_REGISTRY, { ajv: false })).toMatchObject({ ok: true, errors: [] });
    expect(validateBudgetPolicy(DEFAULT_BUDGET_POLICY)).toMatchObject({ ok: true, errors: [] });
    expect(computeBudgetPolicyHash(DEFAULT_BUDGET_POLICY)).toBe(SEED_REGISTRY.budgetPolicyHash);
    expect(validateBudgetPolicy(DEFAULT_BUDGET_POLICY, { ajv: false })).toMatchObject({ ok: true, errors: [] });
    expect(validateRolloutPolicy(DEFAULT_ROLLOUT_POLICY)).toMatchObject({ ok: true, errors: [] });
    expect(validateRolloutPolicy(DEFAULT_ROLLOUT_POLICY, { ajv: false })).toMatchObject({ ok: true, errors: [] });
    expect(validatePackSet(SEED_PACKS)).toMatchObject({ ok: true, errors: [] });
    expect(validatePackSet(SEED_PACKS, { ajv: false })).toMatchObject({ ok: true, errors: [] });
    for (const pack of SEED_PACKS) expect(validatePack(pack)).toMatchObject({ ok: true, errors: [] });
    // Non-empty extendsPacks rejected consistently in Ajv + pure JS path with required error code.
    const extendsPack = clone(SEED_PACKS[0]) as Record<string, any>;
    extendsPack.extendsPacks = [{ packId: 'en-core', mode: 'overlay-tighten-only' }];
    extendsPack.contentHash = computePackContentHash(extendsPack as never);
    expect(validatePack(extendsPack, { ajv: false }).errors.join('\n')).toContain('EXTENDS_PACKS_NON_EMPTY_REJECTED');
    expect(validatePack(extendsPack).errors.join('\n')).toContain('EXTENDS_PACKS_NON_EMPTY_REJECTED');
  });

  it('rejects tampered hashes, duplicate entry IDs, namespace ref mismatch, policy conflicts and tier/language violations', () => {
    const tampered = clone(SEED_PACKS[0]) as Record<string, any>;
    tampered.packVersion = '9.9.9';
    expect(validatePack(tampered, { ajv: false }).errors.join('\n')).toContain('PACK_HASH_MISMATCH');
    expect(validatePack(tampered).errors.join('\n')).toContain('PACK_HASH_MISMATCH');

    // Duplicate entry ID across active canonical pack set.
    const duplicate = clone(SEED_PACKS) as Record<string, any>[];
    duplicate[1]!.entries[0]!.id = duplicate[0]!.entries[0]!.id;
    duplicate[1]!.contentHash = computePackContentHash(duplicate[1] as never);
    expect(validatePackSet(duplicate, { ajv: false }).errors.join('\n')).toContain('DUPLICATE_ENTRY_ID');

    // Namespace ref mismatch: en-core template ref explicitly claims wrong pack owner.
    const ns = clone(SEED_PACKS) as Record<string, any>[];
    const templateEntry = ns[1]!.entries.find((e: Record<string, any>) => e.kind === 'template' && e.template.pattern?.args?.some((a: Record<string, any>) => a.op === 'ref-set'));
    expect(templateEntry).toBeTruthy();
    const refArg = templateEntry!.template.pattern.args.find((a: Record<string, any>) => a.op === 'ref-set');
    refArg.ref = `und-core#${refArg.ref}`;
    ns[1]!.contentHash = computePackContentHash(ns[1] as never);
    expect(validatePackSet(ns, { ajv: false }).errors.join('\n')).toContain('NAMESPACE_REF_MISMATCH');

    // Policy deep-merge conflict (numericParams windowCodeUnits conflicts across packs).
    const conflict = clone(SEED_PACKS) as Record<string, any>[];
    const basePolicy = conflict[0]!.entries.find((e: Record<string, any>) => e.kind === 'policy-binding');
    expect(basePolicy).toBeTruthy();
    const conflictingPolicy = clone(basePolicy);
    conflictingPolicy.id = 'policy.conflict.window';
    conflictingPolicy.policySpec = {
      ...conflictingPolicy.policySpec,
      numericParams: { ...conflictingPolicy.policySpec.numericParams, windowCodeUnits: 999 },
      blockerPriority: undefined,
      legacyRuleByBlocker: undefined,
      categoryLists: undefined,
      schedules: undefined,
      softReasonSpecs: undefined,
      delimiterPairs: undefined,
      setEntryRefs: undefined,
      charClassRefs: undefined,
    };
    delete conflictingPolicy.policySpec.blockerPriority;
    delete conflictingPolicy.policySpec.legacyRuleByBlocker;
    delete conflictingPolicy.policySpec.categoryLists;
    delete conflictingPolicy.policySpec.schedules;
    delete conflictingPolicy.policySpec.softReasonSpecs;
    delete conflictingPolicy.policySpec.delimiterPairs;
    delete conflictingPolicy.policySpec.setEntryRefs;
    delete conflictingPolicy.policySpec.charClassRefs;
    conflict[1]!.entries.push(conflictingPolicy);
    conflict[1]!.contentHash = computePackContentHash(conflict[1] as never);
    expect(validatePackSet(conflict, { ajv: false }).errors.join('\n')).toContain('POLICY_KEY_CONFLICT:numericParams:windowCodeUnits');

    // Mixed canonical/gray tiers rejected; non-empty extends rejected at set level; unknown canonical language fails closed.
    const gray = makeGrayPack();
    expect(validatePackSet([...SEED_PACKS, gray]).errors.join('\n')).toContain('MIXED_OR_INVALID_PACK_TIERS_IN_PACK_SET');
    const wrongTier = clone(SEED_PACKS[0]) as Record<string, any>;
    wrongTier.tier = 'gray';
    wrongTier.contentHash = computePackContentHash(wrongTier as never);
    expect(validatePack(wrongTier, { ajv: false }).errors.join('\n')).toContain('gray_pack_must_contain_only_observation_cue');
    const wrongLang = clone(SEED_PACKS[0]) as Record<string, any>;
    wrongLang.lang = 'fr';
    wrongLang.contentHash = computePackContentHash(wrongLang as never);
    expect(validatePackSet([wrongLang], { ajv: false }).errors.join('\n')).toContain('UNKNOWN_CANONICAL_LANGUAGE:fr');
  });

  it('canonical view merge/hash is order-independent and seed bytes remain equivalent', () => {
    const forward = buildLexiconView(SEED_PACKS, { seedActiveRecords: SEED_REGISTRY.activeCanonical });
    const reversed = buildLexiconView([...SEED_PACKS].reverse(), { seedActiveRecords: SEED_REGISTRY.activeCanonical });
    expect(forward.activeCompositionHash).toBe(reversed.activeCompositionHash);
    expect(forward.isSeed).toBe(true);
    expect(reversed.isSeed).toBe(true);
    expect(forward.activeCompositionHash).toBe(SEED_REGISTRY.fallbackCanonicalCompositionHash);
    expect(forward.decisionGrammarVersion).toBe('evidence-grammar-v4');
    expect(forward.decisionGrammarHash).toBe('0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5');
    expect(JSON.stringify(forward.catLists)).toBe(JSON.stringify(reversed.catLists));
    const loaded = loadSeedLexiconRuntime({ nowEpochMs: 1000 });
    expect(loaded.seedEquivalent).toBe(true);
    expect(loaded.activeCompositionHash).toBe(SEED_REGISTRY.fallbackCanonicalCompositionHash);
    expect(loaded.compiledCanonical).toHaveLength(3);
    expect(loaded.compiledCanonical.every((idx) => idx.hashArena.byteLength === 8 * idx.hashArena.capacity)).toBe(true);
    expect(loaded.compiledCanonical.every((idx) => idx.keyCount > 0 && idx.entryCount > 0)).toBe(true);
    expect(loaded.accountant.totalBytes).toBeGreaterThan(0);
    expect(loaded.accountant.totalBytes).toBeLessThanOrEqual(LEXICON_TOTAL_BUDGET_BYTES);
    releaseLoadedLexiconAccounting(loaded);
    expect(loaded.accountant.totalBytes).toBe(0);
  });

  it('activeGray TTL boundaries expire exactly at expiresAt, evict invalid clock/lang/hash/builtAt and GC release bytes', () => {
    const gray = makeGrayPack({ lang: 'fr', builtAtEpochMs: 5000, surface: 'bonjour' });
    expect(validatePack(gray).ok).toBe(true);
    const ttl = 1_209_600_000;
    const registry = buildFullExampleRegistry([gray as never], { ttlMs: ttl });
    const expires = 5000 + ttl;
    expect(registry.activeGray[0]).toMatchObject({ createdAtEpochMs: 5000, expiresAtEpochMs: expires });
    expect(validateRegistry(registry).ok).toBe(true);
    expect(selectActiveGrayForLoad(registry, [gray as never], expires - 1).activeGray).toHaveLength(1);
    const atExpiry = selectActiveGrayForLoad(registry, [gray as never], expires);
    expect(atExpiry.activeGray).toHaveLength(0);
    expect(atExpiry.evicted[0]!.reason).toBe('GRAY_TTL_EXPIRED_OR_INVALID');
    for (const badNow of ['123', NaN, Infinity, null, undefined]) {
      const sel = selectActiveGrayForLoad(registry, [gray as never], badNow);
      expect(sel.activeGray).toHaveLength(0);
      expect(sel.evicted.map((e) => e.reason)).toEqual(['GRAY_TTL_EXPIRED_OR_INVALID']);
    }
    const emptyLangs = { ...registry, grayObservationLanguages: [] };
    expect(validateRegistry(emptyLangs).ok).toBe(true);
    const emptySel = selectActiveGrayForLoad(emptyLangs, [gray as never], expires - 1);
    expect(emptySel.activeGray).toHaveLength(0);
    expect(emptySel.evicted[0]!.reason).toBe('GRAY_LANG_NOT_IN_GRAY_OBSERVATION_LANGUAGES');
    const badHashReg = clone(registry) as Record<string, any>;
    badHashReg.activeGray[0].contentHash = 'f'.repeat(64);
    expect(selectActiveGrayForLoad(badHashReg, [gray as never], expires - 1).evicted[0]!.reason).toBe('GRAY_CONTENT_HASH_MISMATCH');
    const badBuiltAtReg = clone(registry) as Record<string, any>;
    badBuiltAtReg.activeGray[0].createdAtEpochMs = 5001;
    badBuiltAtReg.activeGray[0].expiresAtEpochMs = 5001 + ttl;
    expect(selectActiveGrayForLoad(badBuiltAtReg, [gray as never], expires - 1).evicted[0]!.reason).toBe('GRAY_BUILT_AT_MISMATCH');

    // Loader: kept activeGray requires credential + canonical+gray proof; expired entry enters GC and releases bytes.
    const ttlKeyDir = join(tempDir('mebular-u2-gray-key-'), 'keys');
    const ttlKey = generateLocalIntegrityKey({ dir: ttlKeyDir });
    const grayPacksAll = [...SEED_PACKS, gray as never];
    expect(() => loadLexiconRegistry({ registry, packs: grayPacksAll, nowEpochMs: expires - 1 }))
      .toThrow(/MACHINE_INTEGRITY_CREDENTIAL_REQUIRED/);
    const keptCredential = makeCredentialForRegistry(registry as Record<string, any>, grayPacksAll as Record<string, any>[], expires - 1, ttlKey.keyPath);
    const keptLoaded = loadLexiconRegistry({
      registry, packs: grayPacksAll, nowEpochMs: expires - 1,
      integrityCredential: keptCredential, keyPath: ttlKey.keyPath,
      recomputeProofHash: computeDeterministicStructuralProofHash,
    });
    expect(keptLoaded.activeGray).toHaveLength(1);
    expect(keptLoaded.compiledGray).toHaveLength(1);
    expect(keptLoaded.integrityVerification?.valid).toBe(true);
    expect(keptLoaded.accountant.usage('grayCompiled')).toBeGreaterThan(0);
    releaseLoadedLexiconAccounting(keptLoaded);
    // Any activeGray record (even when expired) requires credential; expired kept set is empty so proof binds canonical only.
    const expiredCredential = makeCredentialForRegistry(registry as Record<string, any>, grayPacksAll as Record<string, any>[], expires, ttlKey.keyPath);
    const expiredLoaded = loadLexiconRegistry({
      registry, packs: grayPacksAll, nowEpochMs: expires,
      integrityCredential: expiredCredential, keyPath: ttlKey.keyPath,
      recomputeProofHash: computeDeterministicStructuralProofHash,
    });
    expect(expiredLoaded.activeGray).toHaveLength(0);
    expect(expiredLoaded.compiledGray).toHaveLength(0);
    expect(expiredLoaded.evictedGray[0]!.reason).toBe('GRAY_TTL_EXPIRED_OR_INVALID');
    expect(expiredLoaded.gcReleasedBytes).toBeGreaterThan(0);
    expect(expiredLoaded.accountant.usage('grayCompiled')).toBe(0);
    releaseLoadedLexiconAccounting(expiredLoaded);
    // P2-3: activeGray record.lang must match pack.lang; mismatch is evicted as GRAY_LANG_MISMATCH and GC'd.
    const zhGray = makeGrayPack({ lang: 'zh', packId: 'zh-gray', builtAtEpochMs: 5000, surface: '你好' });
    const langMismatchReg = buildFullExampleRegistry([zhGray as never], { ttlMs: ttl }) as Record<string, any>;
    langMismatchReg.activeGray[0].lang = 'fr';
    langMismatchReg.grayObservationLanguages = ['fr', 'zh'];
    expect(validateRegistry(langMismatchReg).ok).toBe(true);
    const langMismatchSel = selectActiveGrayForLoad(langMismatchReg, [zhGray as never], expires - 1);
    expect(langMismatchSel.activeGray).toHaveLength(0);
    expect(langMismatchSel.evicted[0]!.reason).toBe('GRAY_LANG_MISMATCH');
    const langMismatchCred = makeCredentialForRegistry(langMismatchReg, [...SEED_PACKS, zhGray as never] as Record<string, any>[], expires - 1, ttlKey.keyPath);
    const langMismatchLoaded = loadLexiconRegistry({
      registry: langMismatchReg, packs: [...SEED_PACKS, zhGray as never], nowEpochMs: expires - 1,
      integrityCredential: langMismatchCred, keyPath: ttlKey.keyPath,
      recomputeProofHash: computeDeterministicStructuralProofHash,
    });
    expect(langMismatchLoaded.activeGray).toHaveLength(0);
    expect(langMismatchLoaded.compiledGray).toHaveLength(0);
    expect(langMismatchLoaded.evictedGray[0]!.reason).toBe('GRAY_LANG_MISMATCH');
    releaseLoadedLexiconAccounting(langMismatchLoaded);
    // Unknown language active canonical registry fails closed.
    const unknownLangReg = clone(SEED_REGISTRY) as Record<string, any>;
    unknownLangReg.activeCanonical[0].lang = 'fr';
    expect(validateRegistry(unknownLangReg).errors.join('\n')).toContain('UNKNOWN_LANGUAGE');
  });
});

describe('G-U2-2 shared step budget hard cap and fail-closed', () => {
  it('keeps memo disabled, clamps maxDecisionSharedSteps to 8M and fails closed on tiny budget', () => {
    expect(HARD_LIMITS.maxAstMemoCells).toBe(0);
    expect((DEFAULT_BUDGET_POLICY.scanAndParseCaps as Record<string, unknown>).parserMemoMode).toBe('none');
    const clamped = createPackDrivenEngine(SEED_PACKS, {
      normalizeB1, registry: SEED_REGISTRY, maxDecisionSharedSteps: 20_000_000,
    });
    expect(clamped.view.maxDecisionSharedSteps).toBe(8_000_000);
    const tiny = createPackDrivenEngine(SEED_PACKS, {
      normalizeB1, registry: SEED_REGISTRY, maxDecisionSharedSteps: 25,
    });
    const failClosed = tiny.classifyEvidence('I use VS Code because I like Vim', 'VS Code', { profile: 'assertion' });
    expect(failClosed).toMatchObject({
      outcome: 'undecided', reason: 'SCOPE_OR_TOKEN_CAP', ruleId: 'evidence-auth-v1:SCOPE_OR_TOKEN_CAP',
    });
    expect(failClosed.blockers).toEqual([]);
    expect(failClosed.supports).toEqual([]);
    expect(failClosed.scope).toMatchObject({ capped: true, truncated: true });
    expect(currentStepBudget()).toBeNull();
    // Injected tiny budget also fail-closed with no stack leak.
    const tinyBudget = createStepBudget(30);
    const injected = tiny.classifyEvidence('I use VS Code', 'VS Code', { profile: 'assertion' }, undefined, tinyBudget);
    expect(injected.reason).toBe('SCOPE_OR_TOKEN_CAP');
    expect(currentStepBudget()).toBeNull();
    // Default seed behavior byte-equal to U1/N1 singleton facade.
    expect(classifyEvidence('I use VS Code', 'VS Code').outcome).toBe('direct');
  });
});

describe('G-U2-3 HashArena 32-probe bound, 0.7 load cap and 4 MiB StringArena', () => {
  it('inserts/looks up 24k keys with bounded probes, zero false positives and exact 8*capacity bytes', () => {
    const arena = new HashArena(65536);
    expect(arena.byteLength).toBe(8 * arena.capacity);
    expect(arena.ids.byteLength).toBe(4 * arena.capacity);
    expect(arena.hashes.byteLength).toBe(4 * arena.capacity);
    for (let i = 0; i < 24000; i += 1) arena.insertString(`user-key-${i}`);
    expect(arena.size).toBe(24000);
    expect(arena.loadFactor).toBeLessThanOrEqual(HASH_ARENA_LOAD_FACTOR_CAP);
    for (let i = 0; i < 24000; i += 1) {
      const found = arena.lookupString(`user-key-${i}`);
      expect(found).toBeGreaterThan(0);
    }
    for (let i = 0; i < 2000; i += 1) expect(arena.lookupString(`missing-key-${i}`)).toBeUndefined();
    expect(arena.maxInsertProbes).toBeLessThanOrEqual(HASH_ARENA_MAX_PROBES);
    expect(arena.maxGetProbes).toBeLessThanOrEqual(HASH_ARENA_MAX_PROBES);
    expect(arena.byteLength).toBe(8 * 65536);
  });

  it('rejects the 33rd colliding probe with HASH_ARENA_PROBE_OVERFLOW and exceeds 0.7 load with LOAD_FACTOR_CAP_EXCEEDED', () => {
    const capacity = 64;
    const colliders: string[] = [];
    for (let i = 0; colliders.length < 40; i += 1) {
      const key = `collide-${i}`;
      if ((hashString32(key) & (capacity - 1)) === 0) colliders.push(key);
    }
    const arena = new HashArena(capacity);
    for (let i = 0; i < 32; i += 1) arena.insertString(colliders[i]!);
    expect(arena.maxInsertProbes).toBe(32);
    expect(() => arena.insertString(colliders[32]!)).toThrow(/HASH_ARENA_PROBE_OVERFLOW/);
    try {
      arena.insertString(colliders[32]!);
    } catch (error) {
      expect((error as { code?: string }).code).toBe('HASH_ARENA_PROBE_OVERFLOW');
    }
    expect(arena.size).toBe(32);

    // Load factor cap: insert one key into each distinct bucket up to floor(0.7 * capacity) = 44.
    const cap2 = 64;
    const distinctKeys: string[] = [];
    const usedBuckets = new Set<number>();
    for (let i = 0; distinctKeys.length < 45; i += 1) {
      const key = `spread-${i}`;
      const bucket = hashString32(key) & (cap2 - 1);
      if (usedBuckets.has(bucket)) continue;
      usedBuckets.add(bucket);
      distinctKeys.push(key);
    }
    const arena2 = new HashArena(cap2);
    for (let i = 0; i < 44; i += 1) arena2.insertString(distinctKeys[i]!);
    expect(arena2.loadFactor).toBeLessThanOrEqual(0.7);
    expect(() => arena2.insertString(distinctKeys[44]!)).toThrow(/HASH_ARENA_LOAD_FACTOR_CAP_EXCEEDED/);
    expect(arena2.size).toBe(44);
    expect(() => new HashArena(100)).toThrow(/HASH_ARENA_INVALID_CAPACITY/);
  });

  it('enforces UTF-8 + 8-byte header StringArena 4 MiB budget with STRING_ARENA_BUDGET_EXCEEDED', () => {
    const small = new StringArena();
    expect(small.maxBytes).toBe(4 * 1024 * 1024);
    expect(small.intern('abc')).toBe(1);
    expect(small.usedBytes).toBe(3 + 8);
    expect(small.intern('abc')).toBe(1);
    expect(small.usedBytes).toBe(11);
    expect(small.intern('中文')).toBe(2);
    expect(small.usedBytes).toBe(11 + 6 + 8);
    const big = new StringArena();
    const chunk = 'x'.repeat(1024 * 1024);
    big.intern(chunk);
    big.intern(chunk + 'y');
    big.intern(chunk + 'z');
    expect(big.usedBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(() => big.intern(chunk + 'w')).toThrow(/STRING_ARENA_BUDGET_EXCEEDED/);
    const compiled = compilePackIndex(SEED_PACKS[0]!);
    expect(compiled.stringArena.usedBytes).toBe(compiled.stringArenaByteLength);
    expect(compiled.hasEntryId(SEED_PACKS[0]!.entries[0]!.id)).toBe(true);
  });
});

describe('G-U2-4 ByteAccountant 32 MiB budgets, LRU batch eviction, bounded GC and streaming gunzip', () => {
  it('enforces four-layer 32 MiB budget, evicts gray before standby, protects MRU and never evicts active/stringArena', () => {
    const total = GLOBAL_INDEX_BUDGET.maxCanonicalActiveCompiledBytes
      + GLOBAL_INDEX_BUDGET.maxCanonicalStandbyCompiledBytes
      + GLOBAL_INDEX_BUDGET.maxGrayResidentCompiledBytes
      + GLOBAL_INDEX_BUDGET.maxStringArenaBytes;
    expect(total).toBe(LEXICON_TOTAL_BUDGET_BYTES);
    expect(total).toBe(33_554_432);
    const acct = new ByteAccountant();
    acct.allocate('activeCompiled', 'active-1', 4 * 1024 * 1024);
    acct.allocate('stringArena', 'strings-1', 1 * 1024 * 1024);
    for (let i = 0; i < 12; i += 1) acct.allocate('grayCompiled', `gray-${i}`, 1024 * 1024);
    expect(acct.usage('grayCompiled')).toBe(12 * 1024 * 1024);
    acct.touch('grayCompiled', 'gray-0');
    // New gray allocation over 12 MiB evicts LRU gray (not touched MRU gray-0, not standby/active/string).
    for (let i = 0; i < 6; i += 1) acct.allocate('standbyCompiled', `standby-${i}`, 1024 * 1024);
    acct.allocate('grayCompiled', 'gray-new', 1024 * 1024);
    const grayIds = acct.listEntries('grayCompiled').map((e) => e.id);
    expect(grayIds).toContain('gray-0');
    expect(grayIds).toContain('gray-new');
    expect(grayIds).not.toContain('gray-1');
    expect(acct.usage('grayCompiled')).toBeLessThanOrEqual(12 * 1024 * 1024);
    expect(acct.usage('activeCompiled')).toBe(4 * 1024 * 1024);
    expect(acct.usage('stringArena')).toBe(1 * 1024 * 1024);
    expect(acct.getEvictionHistory().some((r) => r.layer === 'grayCompiled' && r.reason === 'lru-capacity')).toBe(true);

    // Non-evictable preflight: filling active to limit then adding another active fails without mutating existing active.
    acct.allocate('activeCompiled', 'active-2', 4 * 1024 * 1024 - 1);
    const before = acct.getUsage();
    expect(() => acct.allocate('activeCompiled', 'active-3', 2)).toThrow(/NON_EVICTABLE_PREFLIGHT_REJECTED/);
    expect(acct.getUsage()).toEqual(before);
    // Total 32 MiB cap preflight for string arena too.
    const acct2 = new ByteAccountant();
    acct2.allocate('activeCompiled', 'a', 8 * 1024 * 1024);
    acct2.allocate('standbyCompiled', 's', 8 * 1024 * 1024);
    acct2.allocate('grayCompiled', 'g', 12 * 1024 * 1024);
    acct2.allocate('stringArena', 'st', 4 * 1024 * 1024);
    expect(acct2.totalBytes).toBe(32 * 1024 * 1024);
    expect(acct2.canPreflightNonEvictable('stringArena', 1)).toBe(false);
  });

  it('runBoundedGcCycle releases only markedForGc entries and leaves unmarked/active untouched', () => {
    const acct = new ByteAccountant();
    acct.allocate('activeCompiled', 'active', 1024);
    acct.allocate('standbyCompiled', 'standby-marked', 2048);
    acct.allocate('standbyCompiled', 'standby-unmarked', 4096);
    acct.allocate('grayCompiled', 'gray-marked', 8192);
    acct.allocate('grayCompiled', 'gray-unmarked', 512);
    acct.allocate('stringArena', 'strings', 300);
    expect(acct.markForGc('standbyCompiled', 'standby-marked')).toBe(true);
    expect(acct.markForGc('grayCompiled', 'gray-marked')).toBe(true);
    expect(acct.markForGc('activeCompiled', 'active')).toBe(false);
    const gc = acct.runBoundedGcCycle();
    expect(gc.freedBytes).toBe(2048 + 8192);
    expect(gc.releasedIds.map((r) => r.id).sort()).toEqual(['gray-marked', 'standby-marked']);
    expect(acct.listEntries('activeCompiled').map((e) => e.id)).toEqual(['active']);
    expect(acct.listEntries('standbyCompiled').map((e) => e.id)).toEqual(['standby-unmarked']);
    expect(acct.listEntries('grayCompiled').map((e) => e.id)).toEqual(['gray-unmarked']);
    expect(acct.usage('stringArena')).toBe(300);
  });

  it('streaming gunzip round-trips 512 KiB and stops over 1 MiB with GUNZIP_UNCOMPRESSED_LIMIT_EXCEEDED', async () => {
    const payload = Buffer.alloc(512 * 1024, 0x61);
    const compressed = gzipSync(payload, { level: 1 });
    const roundTrip = await gunzipBounded(compressed);
    expect(Buffer.compare(roundTrip, payload)).toBe(0);
    const bomb = gzipSync(Buffer.alloc(4 * 1024 * 1024, 0), { level: 9 });
    await expect(gunzipBounded(bomb)).rejects.toMatchObject({ code: 'GUNZIP_UNCOMPRESSED_LIMIT_EXCEEDED' });
    await expect(gunzipBounded(bomb)).rejects.toThrow(/GUNZIP_UNCOMPRESSED_LIMIT_EXCEEDED/);
  });
});

describe('G-U2-4 P1-2 pack registration cap and actual/ledger retention consistency', () => {
  it('rejects duplicate/over-cap standby canonical registrations and releases actual evicted index objects with ledger parity', () => {
    const dup = makeStandbyPack('zz-standby-dup', 123);
    expect(() => loadLexiconRegistry({
      registry: SEED_REGISTRY, packs: [...SEED_PACKS, dup as never, clone(dup) as never], nowEpochMs: 1000,
    })).toThrow(/DUPLICATE_CANONICAL_PACK_REGISTRATION/);
    const dup500 = Array.from({ length: 500 }, () => clone(dup));
    const startDup = Date.now();
    expect(() => loadLexiconRegistry({
      registry: SEED_REGISTRY, packs: [...SEED_PACKS, ...dup500 as never[]], nowEpochMs: 1000,
    })).toThrow(/DUPLICATE_CANONICAL_PACK_REGISTRATION/);
    expect(Date.now() - startDup).toBeLessThan(2000);

    const extras31 = Array.from({ length: 31 }, (_, i) => makeStandbyPack(`zz-extra-${i}`, 100 + i));
    expect(() => loadLexiconRegistry({
      registry: SEED_REGISTRY, packs: [...SEED_PACKS, ...extras31 as never[]], nowEpochMs: 1000, includeStandby: false,
    })).toThrow(/MAX_CANONICAL_PACKS_REGISTERED_EXCEEDED/);
    expect(() => loadLexiconRegistry({
      registry: SEED_REGISTRY, packs: [...SEED_PACKS, ...extras31 as never[]], nowEpochMs: 1000,
    })).toThrow(/MAX_CANONICAL_PACKS_REGISTERED_EXCEEDED/);

    const badLangStandby = makeStandbyPack('zz-bad-lang-standby', 333);
    badLangStandby.lang = 'fr';
    badLangStandby.contentHash = computePackContentHash(badLangStandby as never);
    expect(() => loadLexiconRegistry({
      registry: SEED_REGISTRY, packs: [...SEED_PACKS, badLangStandby as never], nowEpochMs: 1000,
    })).toThrow(/UNKNOWN_CANONICAL_PACK_LANGUAGE:fr/);

    const grayBase = makeGrayPack({ lang: 'fr', builtAtEpochMs: 5000 });
    const grayExtras = Array.from({ length: 225 }, (_, i) => {
      const pack = clone(grayBase) as Record<string, any>;
      pack.packId = `gray-${i}`;
      pack.provenance = { ...pack.provenance, builtAtEpochMs: 5000 + i };
      pack.contentHash = computePackContentHash(pack as never);
      return pack;
    });
    expect(() => loadLexiconRegistry({
      registry: SEED_REGISTRY, packs: [...SEED_PACKS, ...grayExtras as never[]], nowEpochMs: 1000,
    })).toThrow(/MAX_GRAY_PACKS_REGISTERED_EXCEEDED/);

    // LRU standby eviction must remove strong array references and free associated string ledger together.
    const standbyPacks = Array.from({ length: 6 }, (_, i) => makeStandbyPack(`zz-standby-${i}`, 200 + i));
    const smallAccountant = new ByteAccountant({ maxCanonicalStandbyCompiledBytes: 8192, lruEvictionBatchBytes: 4096 });
    const loaded = loadLexiconRegistry({
      registry: SEED_REGISTRY,
      packs: [...SEED_PACKS, ...standbyPacks as never[]],
      nowEpochMs: 1000,
      accountant: smallAccountant,
    });
    expect(loaded.standbyCompiled.length).toBeGreaterThan(0);
    expect(loaded.standbyCompiled.length).toBeLessThan(6);
    expect(loaded.accountant.usage('standbyCompiled')).toBeLessThanOrEqual(8192);
    const liveEntries = loaded.accountant.listEntries();
    let actualBytes = 0;
    let ledgerBytes = 0;
    for (const idx of loaded.standbyCompiled) {
      const compiledId = `${idx.packId}@${idx.packVersion}@${idx.contentHash}`;
      const comp = liveEntries.find((e) => e.layer === 'standbyCompiled' && e.id === compiledId);
      const str = liveEntries.find((e) => e.layer === 'stringArena' && e.id === `${compiledId}#strings`);
      expect(comp).toBeTruthy();
      expect(comp!.bytes).toBe(idx.hashArena.byteLength);
      expect(idx.stringArenaByteLength === 0 || Boolean(str)).toBe(true);
      if (str) expect(str.bytes).toBe(idx.stringArenaByteLength);
      actualBytes += idx.hashArena.byteLength + idx.stringArena.usedBytes;
      ledgerBytes += (comp?.bytes ?? 0) + (str?.bytes ?? 0);
    }
    expect(actualBytes).toBe(ledgerBytes);
    expect(loaded.standbyCompiled.every((idx) => liveEntries.some(
      (e) => e.layer === 'standbyCompiled' && e.id === `${idx.packId}@${idx.packVersion}@${idx.contentHash}`,
    ))).toBe(true);
    releaseLoadedLexiconAccounting(loaded);
    expect(loaded.accountant.totalBytes).toBe(0);

    // P2 listener Set: multiple subscribers are independent and removable without clearing other listeners.
    const listenerAcct = new ByteAccountant({ maxCanonicalStandbyCompiledBytes: 1024, lruEvictionBatchBytes: 1024 });
    const seenA: string[] = [];
    const seenB: string[] = [];
    const offA = listenerAcct.addEvictionListener((r) => seenA.push(r.id));
    listenerAcct.addEvictionListener((r) => seenB.push(r.id));
    listenerAcct.allocate('standbyCompiled', 'la', 512);
    listenerAcct.allocate('standbyCompiled', 'lb', 512);
    listenerAcct.allocate('standbyCompiled', 'lc', 512);
    expect(seenA).toEqual(['la']);
    expect(seenB).toEqual(['la']);
    offA();
    listenerAcct.allocate('standbyCompiled', 'ld', 512);
    expect(seenA).toEqual(['la']);
    expect(seenB).toEqual(['la', 'lb']);

    // Lifecycle with 100 duplicate standby packs fails closed quickly to seed with bounded actual memory.
    const dataDir = tempDir('mebular-u2-dup-lifecycle-');
    const lexDir = join(dataDir, 'lexicon');
    mkdirSync(join(lexDir, 'packs'), { recursive: true });
    writeFileSync(join(lexDir, 'registry.json'), JSON.stringify(SEED_REGISTRY));
    writeFileSync(join(lexDir, 'packs', 'seed.json'), JSON.stringify(SEED_PACKS));
    writeFileSync(join(lexDir, 'packs', 'dups.json'), JSON.stringify(Array.from({ length: 100 }, () => clone(dup))));
    const lifecycle = createLexiconRuntimeLifecycle({ dataDir: lexDir, nowEpochMs: 1000 });
    const start = Date.now();
    const fallback = lifecycle.load();
    expect(Date.now() - start).toBeLessThan(3000);
    expect(fallback.seedEquivalent).toBe(true);
    expect(fallback.standbyCompiled).toHaveLength(0);
    expect(lifecycle.getStats().fallbackReason).toMatch(/DUPLICATE_CANONICAL_PACK_REGISTRATION/);
    expect(lifecycle.getStats().residentBytes).toBeLessThan(1024 * 1024);
    lifecycle.dispose();
  });
});

describe('G-U2-5 P1-4 credential, O-6 DCO/MIT policy and lifecycle integration', () => {
  it('generates 0600 key, validates keyId/mode/uid, seven-field HMAC and recomputed structural proof', () => {
    const dir = tempDir('mebular-u2-key-');
    const keyDir = join(dir, 'keys');
    const generated = generateLocalIntegrityKey({ dir: keyDir });
    expect(generated.keyId).toBe(computeIntegrityKeyId(generated.keyBytes));
    expect(generated.keyBytes).toHaveLength(32);
    expect(statSync(generated.keyPath).isFile()).toBe(true);
    expect(loadLocalIntegrityKey(generated.keyPath).keyId).toBe(generated.keyId);
    if (process.platform !== 'win32') {
      expect(statSync(keyDir).mode & 0o777).toBe(0o700);
      expect(statSync(generated.keyPath).mode & 0o777).toBe(0o600);
    }

    const { packs } = makeNonSeedPacks();
    const activeRecords = packs.map((p) => ({ packId: p.packId, packVersion: p.packVersion, contentHash: p.contentHash }));
    const composition = computeActiveCompositionHashFromRecords(
      activeRecords,
      SEED_REGISTRY.parserSemanticsHash,
      SEED_REGISTRY.mergeSemanticsVersion,
    );
    const proofResultHash = computeDeterministicStructuralProofHash(packs);
    const tuple = {
      packHash: composition,
      parentHash: SEED_REGISTRY.fallbackCanonicalCompositionHash,
      parserSemanticsHash: SEED_REGISTRY.parserSemanticsHash,
      budgetPolicyHash: computeBudgetPolicyHash(DEFAULT_BUDGET_POLICY),
      rolloutPolicyHash: computeRolloutPolicyHash(DEFAULT_ROLLOUT_POLICY),
      validatorCodeVersion: VALIDATOR_CODE_VERSION,
      proofResultHash,
    };
    const credential = createMachineIntegrityCredential({
      keyPath: generated.keyPath, issuedAtEpochMs: 1700000000000, tuple,
    });
    expect(credential.alg).toBe('HMAC-SHA256-LOCAL-0600-V1');
    expect(validateMachineIntegrityCredential(credential)).toMatchObject({ ok: true, errors: [] });
    const ok = verifyMachineIntegrityCredential({
      credential, keyPath: generated.keyPath, tuple: { ...tuple, proofResultHash: undefined },
      candidatePacks: packs, recomputeProofHash: computeDeterministicStructuralProofHash,
    });
    expect(ok.valid).toBe(true);
    expect(ok.checks).toMatchObject({
      schemaValid: true, builtinSchemaValid: true, externalAjvValid: true,
      boundTupleValid: true, hmacValid: true, structuralProofRerunMatch: true, keyIdValid: true, keyValid: true,
    });

    // Missing recomputeProofHash hook fails closed.
    const missingHook = verifyMachineIntegrityCredential({ credential, keyPath: generated.keyPath, tuple, candidatePacks: packs });
    expect(missingHook.valid).toBe(false);
    expect(missingHook.failures.join('\n')).toContain('MISSING_STRUCTURAL_PROOF_RERUN');
    expect(missingHook.checks.structuralProofRerunMatch).toBe(false);

    // Copy-credential attack: credential from pack set A presented with tampered candidate pack set B fails proof/tuple check.
    const tamperedPacks = clone(packs);
    tamperedPacks[0]!.provenance = { ...tamperedPacks[0]!.provenance, builtAtEpochMs: 7654321 };
    tamperedPacks[0]!.contentHash = computePackContentHash(tamperedPacks[0] as never);
    const copied = verifyMachineIntegrityCredential({
      credential, keyPath: generated.keyPath, tuple: { ...tuple, proofResultHash: undefined },
      candidatePacks: tamperedPacks, recomputeProofHash: computeDeterministicStructuralProofHash,
    });
    expect(copied.valid).toBe(false);
    expect(copied.failures.join('\n')).toMatch(/BOUND_TUPLE_HASH_MISMATCH|STRUCTURAL_PROOF_RERUN_MISMATCH/);

    // Built-in Ajv cannot be bypassed by external stub; invalid credential schema rejected.
    const badCredential = { ...credential, keyId: 'NOT-HEX', extra: 1 };
    const stubResult = verifyMachineIntegrityCredential({
      credential: badCredential, keyPath: generated.keyPath, tuple, candidatePacks: packs,
      recomputeProofHash: computeDeterministicStructuralProofHash,
      ajvCredentialValidate: () => true,
    });
    expect(stubResult.valid).toBe(false);
    expect(stubResult.checks.builtinSchemaValid).toBe(false);
    expect(stubResult.failures).toContain('SCHEMA_INVALID');
    expect(validateMachineIntegrityCredential(badCredential, { ajvCredentialValidate: () => true }).ok).toBe(false);

    // POSIX strict mode/uid checks (win32 skips POSIX mode/uid per Chief ruling; HMAC/Ajv/proof always enforced).
    if (process.platform !== 'win32') {
      const wrongModePath = generated.keyPath;
      chmodSync(wrongModePath, 0o644);
      expect(() => loadLocalIntegrityKey(wrongModePath)).toThrow(/INTEGRITY_KEY_MODE_NOT_0600/);
      chmodSync(wrongModePath, 0o600);
      chmodSync(keyDir, 0o755);
      expect(() => loadLocalIntegrityKey(wrongModePath)).toThrow(/INTEGRITY_KEY_DIR_MODE_NOT_0700/);
      chmodSync(keyDir, 0o700);
    }
    const otherKey = generateLocalIntegrityKey({ dir: keyDir });
    const wrongKey = verifyMachineIntegrityCredential({
      credential, keyPath: otherKey.keyPath, tuple, candidatePacks: packs,
      recomputeProofHash: computeDeterministicStructuralProofHash,
    });
    expect(wrongKey.valid).toBe(false);
    expect(wrongKey.failures.join('\n')).toContain('KEY_ID_MISMATCH');
  });

  it('loader requires credential for non-seed active and is seed-exempt; rollback primitive restores seed', () => {
    const { packs, registry } = makeNonSeedPacks();
    expect(validateRegistry(registry).ok).toBe(true);
    expect(() => loadLexiconRegistry({ registry, packs, nowEpochMs: 1000 })).toThrow(/MACHINE_INTEGRITY_CREDENTIAL_INVALID|MACHINE_INTEGRITY_CREDENTIAL_REQUIRED/);
    const dir = tempDir('mebular-u2-nonseed-');
    const key = generateLocalIntegrityKey({ dir: join(dir, 'keys') });
    const composition = computeActiveCompositionHashFromRecords(
      packs.map((p) => ({ packId: p.packId, packVersion: p.packVersion, contentHash: p.contentHash })),
      SEED_REGISTRY.parserSemanticsHash,
      SEED_REGISTRY.mergeSemanticsVersion,
    );
    const proofResultHash = computeDeterministicStructuralProofHash(packs);
    const tuple = {
      packHash: composition,
      parentHash: SEED_REGISTRY.fallbackCanonicalCompositionHash,
      parserSemanticsHash: SEED_REGISTRY.parserSemanticsHash,
      budgetPolicyHash: computeBudgetPolicyHash(DEFAULT_BUDGET_POLICY),
      rolloutPolicyHash: computeRolloutPolicyHash(DEFAULT_ROLLOUT_POLICY),
      validatorCodeVersion: VALIDATOR_CODE_VERSION,
      proofResultHash,
    };
    const credential = createMachineIntegrityCredential({ keyPath: key.keyPath, issuedAtEpochMs: 1000, tuple });
    const loaded = loadLexiconRegistry({
      registry, packs, nowEpochMs: 1000,
      integrityCredential: credential, keyPath: key.keyPath,
      recomputeProofHash: computeDeterministicStructuralProofHash,
    });
    expect(loaded.seedEquivalent).toBe(false);
    expect(loaded.integrityVerification?.valid).toBe(true);
    expect(loaded.activeCompositionHash).toBe(composition);
    releaseLoadedLexiconAccounting(loaded);
    // Seed loading never needs a local key.
    const seed = loadRollbackToSeed({ nowEpochMs: 1000 });
    expect(seed.seedEquivalent).toBe(true);
    expect(seed.integrityVerification).toBeNull();
    releaseLoadedLexiconAccounting(seed);
  });

  it('P1-1 binds canonical+gray actual activation bytes into P1-4 credential/proof and fails closed on tamper', () => {
    const keyDir = join(tempDir('mebular-u2-gray-proof-'), 'keys');
    const key = generateLocalIntegrityKey({ dir: keyDir });
    const ttl = 1_209_600_000;
    const gray = makeGrayPack({ lang: 'fr', builtAtEpochMs: 5000, surface: 'bonjour' });
    const registry = buildFullExampleRegistry([gray as never], { ttlMs: ttl });
    const expires = 5000 + ttl;
    const packs = [...SEED_PACKS, gray as never] as Record<string, any>[];

    // Seed canonical-only remains credential-exempt; canonical-only proof hash bytes are unchanged by mixed-tier support.
    const seedOnly = loadSeedLexiconRuntime({ nowEpochMs: expires - 1 });
    expect(seedOnly.seedEquivalent).toBe(true);
    expect(seedOnly.integrityVerification).toBeNull();
    releaseLoadedLexiconAccounting(seedOnly);
    expect(computeDeterministicStructuralProofHash(packs)).not.toBe(computeDeterministicStructuralProofHash(SEED_PACKS));

    // seed canonical + local activeGray WITHOUT credential/keyPath/recomputeProofHash must fail closed.
    expect(() => loadLexiconRegistry({ registry, packs, nowEpochMs: expires - 1 }))
      .toThrow(/MACHINE_INTEGRITY_CREDENTIAL_REQUIRED/);
    // Tampered gray surface + recomputed contentHash/registry activeGray without credential must fail closed.
    const tamperedGray = makeGrayPack({ lang: 'fr', builtAtEpochMs: 5000, surface: 'salut' });
    expect(tamperedGray.contentHash).not.toBe(gray.contentHash);
    const tamperedRegistry = buildFullExampleRegistry([tamperedGray as never], { ttlMs: ttl });
    expect(() => loadLexiconRegistry({
      registry: tamperedRegistry, packs: [...SEED_PACKS, tamperedGray as never], nowEpochMs: expires - 1,
    })).toThrow(/MACHINE_INTEGRITY_CREDENTIAL_REQUIRED/);
    expect(computeDeterministicStructuralProofHash([...SEED_PACKS, tamperedGray as never]))
      .not.toBe(computeDeterministicStructuralProofHash(packs));

    // Legal credential bound to old gray proof must reject tampered gray pack/registry.
    const oldGrayCredential = makeCredentialForRegistry(registry as Record<string, any>, packs, expires - 1, key.keyPath);
    expect(() => loadLexiconRegistry({
      registry: tamperedRegistry,
      packs: [...SEED_PACKS, tamperedGray as never],
      nowEpochMs: expires - 1,
      integrityCredential: oldGrayCredential,
      keyPath: key.keyPath,
      recomputeProofHash: computeDeterministicStructuralProofHash,
    })).toThrow(/MACHINE_INTEGRITY_CREDENTIAL_INVALID/);
    // Legal credential covering canonical+gray bytes passes; no credential hook still fails closed.
    const grayCredential = makeCredentialForRegistry(registry as Record<string, any>, packs, expires - 1, key.keyPath);
    const loadedGray = loadLexiconRegistry({
      registry, packs, nowEpochMs: expires - 1,
      integrityCredential: grayCredential, keyPath: key.keyPath,
      recomputeProofHash: computeDeterministicStructuralProofHash,
    });
    expect(loadedGray.seedEquivalent).toBe(true);
    expect(loadedGray.activeGray).toHaveLength(1);
    expect(loadedGray.compiledGray).toHaveLength(1);
    expect(loadedGray.integrityVerification?.valid).toBe(true);
    expect(loadedGray.compiledGray[0]!.hasSurface('bonjour')).toBe(true);
    expect(loadedGray.compiledGray[0]!.hasSurface('salut')).toBe(false);
    releaseLoadedLexiconAccounting(loadedGray);

    // Non-seed canonical + gray: canonical-only credential must be rejected; combined canonical+gray credential passes.
    const { packs: nsPacks, registry: nsRegistry } = makeNonSeedPacks();
    const nsGray = makeGrayPack({ lang: 'fr', builtAtEpochMs: 5000, surface: 'bonjour' });
    const nsRegistryGray = buildFullExampleRegistry([nsGray as never], { ttlMs: ttl }) as Record<string, any>;
    nsRegistryGray.registryVersion = nsRegistry.registryVersion;
    nsRegistryGray.activeCanonical = nsRegistry.activeCanonical;
    const nsPacksAll = [...nsPacks, nsGray as never] as Record<string, any>[];
    const canonicalOnlyProof = computeDeterministicStructuralProofHash(nsPacks);
    expect(computeDeterministicStructuralProofHash(nsPacksAll)).not.toBe(canonicalOnlyProof);
    const canonicalOnlyCredential = makeCredentialForRegistry(
      nsRegistryGray, nsPacksAll, expires - 1, key.keyPath, { proofPacks: nsPacks },
    );
    expect(() => loadLexiconRegistry({
      registry: nsRegistryGray, packs: nsPacksAll, nowEpochMs: expires - 1,
      integrityCredential: canonicalOnlyCredential, keyPath: key.keyPath,
      recomputeProofHash: computeDeterministicStructuralProofHash,
    })).toThrow(/MACHINE_INTEGRITY_CREDENTIAL_INVALID/);
    const canonicalGrayCredential = makeCredentialForRegistry(nsRegistryGray, nsPacksAll, expires - 1, key.keyPath);
    const nsLoaded = loadLexiconRegistry({
      registry: nsRegistryGray, packs: nsPacksAll, nowEpochMs: expires - 1,
      integrityCredential: canonicalGrayCredential, keyPath: key.keyPath,
      recomputeProofHash: computeDeterministicStructuralProofHash,
    });
    expect(nsLoaded.seedEquivalent).toBe(false);
    expect(nsLoaded.activeGray).toHaveLength(1);
    expect(nsLoaded.compiledGray).toHaveLength(1);
    expect(nsLoaded.integrityVerification?.valid).toBe(true);
    releaseLoadedLexiconAccounting(nsLoaded);
    // Tampered non-seed gray with credential bound to old full proof must reject.
    const nsTamperedGray = makeGrayPack({ lang: 'fr', builtAtEpochMs: 5000, surface: 'salut' });
    const nsTamperedReg = buildFullExampleRegistry([nsTamperedGray as never], { ttlMs: ttl }) as Record<string, any>;
    nsTamperedReg.registryVersion = nsRegistry.registryVersion;
    nsTamperedReg.activeCanonical = nsRegistry.activeCanonical;
    expect(() => loadLexiconRegistry({
      registry: nsTamperedReg, packs: [...nsPacks, nsTamperedGray as never], nowEpochMs: expires - 1,
      integrityCredential: canonicalGrayCredential, keyPath: key.keyPath,
      recomputeProofHash: computeDeterministicStructuralProofHash,
    })).toThrow(/MACHINE_INTEGRITY_CREDENTIAL_INVALID/);
  });

  it('P1 delta binds activeGray registry/TTL metadata and standby records into proof context and enforces policy TTL cap', () => {
    const keyDir = join(tempDir('mebular-u2-delta-key-'), 'keys');
    const key = generateLocalIntegrityKey({ dir: keyDir });
    const ttlShort = 10000;
    const gray = makeGrayPack({ lang: 'fr', builtAtEpochMs: 5000, surface: 'bonjour' });
    const registry = buildFullExampleRegistry([gray as never], { ttlMs: ttlShort }) as Record<string, any>;
    const expires = 5000 + ttlShort;
    const packs = [...SEED_PACKS, gray as never] as Record<string, any>[];
    const credential = makeCredentialForRegistry(registry, packs, expires - 1, key.keyPath);
    const loadWith = (reg: Record<string, any>, packList: Record<string, any>[], now: number, cred = credential) => loadLexiconRegistry({
      registry: reg, packs: packList, nowEpochMs: now,
      integrityCredential: cred, keyPath: key.keyPath,
      recomputeProofHash: computeDeterministicStructuralProofHash,
    });
    const baseline = loadWith(registry, packs, 6000);
    expect(baseline.activeGray).toHaveLength(1);
    expect(baseline.compiledGray).toHaveLength(1);
    expect(baseline.integrityVerification?.valid).toBe(true);
    releaseLoadedLexiconAccounting(baseline);

    // Context binds activeGray TTL/records, registryVersion and grayObservationLanguages.
    const context0 = buildLexiconCredentialProofContext(registry);
    expect(context0).not.toBeNull();
    expect(computeDeterministicStructuralProofHash(packs, context0))
      .not.toBe(computeDeterministicStructuralProofHash(packs));
    // P1-A/B original PoC variants: old credential + modified future expires (within effective TTL cap) must reject.
    const extendedReg = clone(registry) as Record<string, any>;
    extendedReg.activeGray[0].expiresAtEpochMs = expires + 10 * ttlShort;
    expect(buildLexiconCredentialProofContext(extendedReg)).not.toEqual(context0);
    expect(() => loadWith(extendedReg, packs, expires - 1)).toThrow(/MACHINE_INTEGRITY_CREDENTIAL_INVALID/);
    expect(() => loadWith(extendedReg, packs, expires + 5)).toThrow(/MACHINE_INTEGRITY_CREDENTIAL_INVALID/);
    // Original registry at original expiry with old credential cannot be replayed.
    expect(() => loadWith(registry, packs, expires)).toThrow(/MACHINE_INTEGRITY_CREDENTIAL_INVALID/);
    // registryVersion / grayObservationLanguages changes invalidate old credential.
    const versionReg = clone(registry) as Record<string, any>;
    versionReg.registryVersion = '9.9.9';
    expect(() => loadWith(versionReg, packs, 6000)).toThrow(/MACHINE_INTEGRITY_CREDENTIAL_INVALID/);
    const langsReg = clone(registry) as Record<string, any>;
    langsReg.grayObservationLanguages = ['fr', 'en'];
    expect(() => loadWith(langsReg, packs, 6000)).toThrow(/MACHINE_INTEGRITY_CREDENTIAL_INVALID/);
    // Huge TTL (> policy effectiveTtlMs) is rejected even with a freshly signed credential.
    const hugeReg = clone(registry) as Record<string, any>;
    hugeReg.activeGray[0].expiresAtEpochMs = 999999999999;
    expect(() => loadWith(hugeReg, packs, 6000)).toThrow(/GRAY_TTL_EXCEEDS_POLICY_EFFECTIVE_TTL/);
    expect(() => loadWith(hugeReg, packs, 6000, makeCredentialForRegistry(hugeReg, packs, 6000, key.keyPath)))
      .toThrow(/GRAY_TTL_EXCEEDS_POLICY_EFFECTIVE_TTL/);
    const overMaxReg = clone(registry) as Record<string, any>;
    overMaxReg.activeGray[0].expiresAtEpochMs = 5000 + 2592000001;
    expect(() => loadWith(overMaxReg, packs, 6000)).toThrow(/GRAY_TTL_EXCEEDS_POLICY_EFFECTIVE_TTL/);
    // New signer context with a within-policy renewed TTL passes.
    const renewedReg = clone(registry) as Record<string, any>;
    renewedReg.activeGray[0].expiresAtEpochMs = expires + 1000;
    const renewedCred = makeCredentialForRegistry(renewedReg, packs, expires + 500, key.keyPath);
    const renewedLoaded = loadWith(renewedReg, packs, expires + 500, renewedCred);
    expect(renewedLoaded.activeGray).toHaveLength(1);
    expect(renewedLoaded.integrityVerification?.valid).toBe(true);
    releaseLoadedLexiconAccounting(renewedLoaded);

    // Full lifecycle disk end-to-end: modify registry.json expires after signing -> fail-closed rollback seed (no revival).
    const diskRoot = tempDir('mebular-u2-delta-lifecycle-');
    const lexDir = join(diskRoot, 'lexicon');
    mkdirSync(join(lexDir, 'packs'), { recursive: true });
    const diskKey = generateLocalIntegrityKey({ dir: join(lexDir, 'keys') });
    const originalRegistry = buildFullExampleRegistry([gray as never], { ttlMs: ttlShort }) as Record<string, any>;
    const diskPacks = [...SEED_PACKS, gray as never] as Record<string, any>[];
    const diskCred = makeCredentialForRegistry(originalRegistry, diskPacks, 6000, diskKey.keyPath);
    writeFileSync(join(lexDir, 'registry.json'), JSON.stringify(originalRegistry));
    writeFileSync(join(lexDir, 'packs', 'seed-and-gray.json'), JSON.stringify(diskPacks));
    writeFileSync(join(lexDir, 'integrity-credential.json'), JSON.stringify(diskCred));
    const lcBase = createLexiconRuntimeLifecycle({ dataDir: lexDir, nowEpochMs: 6000 });
    const lcBaseLoaded = lcBase.load();
    expect(lcBaseLoaded.activeGray).toHaveLength(1);
    expect(lcBaseLoaded.integrityVerification?.valid).toBe(true);
    expect(lcBase.getStats().fallbackReason).toBeNull();
    lcBase.dispose();
    const diskExtended = clone(originalRegistry) as Record<string, any>;
    diskExtended.activeGray[0].expiresAtEpochMs = expires + 10 * ttlShort;
    writeFileSync(join(lexDir, 'registry.json'), JSON.stringify(diskExtended));
    const lcExtended = createLexiconRuntimeLifecycle({ dataDir: lexDir, nowEpochMs: expires - 1 });
    const lcExtendedLoaded = lcExtended.load();
    expect(lcExtendedLoaded.activeGray).toHaveLength(0);
    expect(lcExtendedLoaded.compiledGray).toHaveLength(0);
    expect(lcExtended.getStats().fallbackReason).toMatch(/ROLLBACK_TO_SEED:.*MACHINE_INTEGRITY_CREDENTIAL_INVALID/);
    lcExtended.dispose();
    const diskHuge = clone(originalRegistry) as Record<string, any>;
    diskHuge.activeGray[0].expiresAtEpochMs = 999999999999;
    writeFileSync(join(lexDir, 'registry.json'), JSON.stringify(diskHuge));
    const lcHuge = createLexiconRuntimeLifecycle({ dataDir: lexDir, nowEpochMs: expires + 1 });
    const lcHugeLoaded = lcHuge.load();
    expect(lcHugeLoaded.activeGray).toHaveLength(0);
    expect(lcHugeLoaded.compiledGray).toHaveLength(0);
    expect(lcHuge.getStats().fallbackReason).toMatch(/ROLLBACK_TO_SEED:.*GRAY_TTL_EXCEEDS_POLICY_EFFECTIVE_TTL/);
    lcHuge.dispose();

    // P2 standby binding when credential is required: non-seed + standby replacement invalidates old credential.
    const { packs: nsPacks, registry: nsRegistry } = makeNonSeedPacks();
    const standbyA = makeStandbyPack('zz-standby-p2', 777);
    const standbyB = makeStandbyPack('zz-standby-p2', 888);
    expect(standbyA.contentHash).not.toBe(standbyB.contentHash);
    const nsWithStandbyA = [...nsPacks, standbyA as never] as Record<string, any>[];
    const nsStandbyCred = makeCredentialForRegistry(nsRegistry, nsWithStandbyA, 1000, key.keyPath, {
      proofPacks: nsPacks as Record<string, any>[], standbyPacks: [standbyA],
    });
    const nsStandbyLoaded = loadLexiconRegistry({
      registry: nsRegistry, packs: nsWithStandbyA, nowEpochMs: 1000,
      integrityCredential: nsStandbyCred, keyPath: key.keyPath,
      recomputeProofHash: computeDeterministicStructuralProofHash,
    });
    expect(nsStandbyLoaded.standbyCompiled).toHaveLength(1);
    releaseLoadedLexiconAccounting(nsStandbyLoaded);
    expect(() => loadLexiconRegistry({
      registry: nsRegistry, packs: [...nsPacks, standbyB as never], nowEpochMs: 1000,
      integrityCredential: nsStandbyCred, keyPath: key.keyPath,
      recomputeProofHash: computeDeterministicStructuralProofHash,
    })).toThrow(/MACHINE_INTEGRITY_CREDENTIAL_INVALID/);
    // Accepted risk (non-blocking P2): seed canonical + standby without credential still loads; standby is not active
    // and U2 has no standby activation path (future activation must re-verify credential+proof before use).
    const seedStandby = loadLexiconRegistry({ registry: SEED_REGISTRY, packs: [...SEED_PACKS, standbyA as never], nowEpochMs: 1000 });
    expect(seedStandby.seedEquivalent).toBe(true);
    expect(seedStandby.standbyCompiled).toHaveLength(1);
    expect(seedStandby.integrityVerification).toBeNull();
    releaseLoadedLexiconAccounting(seedStandby);
  });

  it('O-6 DCO/MIT matrix: all commits .every, omitted/true/false cannot bypass CI, local branch exempt from DCO', () => {
    const good = 'feat: add pack\n\nSigned-off-by: Alice <alice@example.invalid>\n';
    const bad = 'feat: add pack\n';
    expect(computeDcoSignoffPresentInCommits([good, good])).toBe(true);
    expect(computeDcoSignoffPresentInCommits([good, bad])).toBe(false);
    expect(computeDcoSignoffPresentInCommits([])).toBe(false);
    expect(computeDcoSignoffPresentInCommits(['signed-off-by: Alice <alice@example.invalid>'])).toBe(false);
    const extPack = communityPack();
    expect(validateExternalPackReleasePolicy(extPack, { branch: 'external-pr', commitMessages: [good] }).ok).toBe(true);
    for (const fieldState of ['omitted', 'true', 'false'] as const) {
      const pack = communityPack();
      for (const e of pack.entries) {
        if (fieldState === 'omitted') delete e.provenance.dcoSignoffPresent;
        else e.provenance.dcoSignoffPresent = fieldState === 'true';
      }
      expect(validateExternalPackReleasePolicy(pack, { branch: 'external-pr', commitMessages: [good, bad] }).errors)
        .toContain('CI_DCO_SIGNED_OFF_BY_STRING_MISSING');
      if (fieldState === 'false') {
        expect(validateExternalPackReleasePolicy(pack, { branch: 'external-pr', commitMessages: [good] }).errors.join('\n'))
          .toContain('DCO_SIGNOFF_PRESENT_CI_MISMATCH');
      } else {
        expect(validateExternalPackReleasePolicy(pack, { branch: 'external-pr', commitMessages: [good] }).ok).toBe(true);
      }
      if (fieldState === 'true') {
        const mism = clone(pack);
        for (const e of mism.entries) e.provenance.dcoSignoffPresent = false;
        expect(validateExternalPackReleasePolicy(mism, { branch: 'external-pr', commitMessages: [good] }).errors.join('\n'))
          .toContain('DCO_SIGNOFF_PRESENT_CI_MISMATCH');
      } else if (fieldState === 'false') {
        const fixed = clone(pack);
        for (const e of fixed.entries) e.provenance.dcoSignoffPresent = true;
        expect(validateExternalPackReleasePolicy(fixed, { branch: 'external-pr', commitMessages: [good] }).ok).toBe(true);
      }
    }
    // Mixed / empty commit lists always reject external; local branches do not require DCO.
    expect(validateExternalPackReleasePolicy(extPack, { branch: 'external-pr', commitMessages: [] }).errors)
      .toContain('CI_DCO_SIGNED_OFF_BY_STRING_MISSING');
    // P2-1: omitted branch, github-pr and unknown branch are strict external (never local DCO bypass).
    for (const opts of [
      { commitMessages: [good, bad] },
      { branch: 'github-pr', commitMessages: [good, bad] },
      { branch: 'unknown-branch', commitMessages: [good, bad] },
    ]) {
      expect(validateExternalPackReleasePolicy(extPack, opts).errors).toContain('CI_DCO_SIGNED_OFF_BY_STRING_MISSING');
    }
    expect(validateExternalPackReleasePolicy(extPack, { branch: 'github-pr', commitMessages: [good] }).ok).toBe(true);
    expect(validateExternalPackReleasePolicy(extPack, { commitMessages: [good] }).ok).toBe(true);
    expect(validateExternalPackReleasePolicy(extPack, { branch: 'unknown-branch', commitMessages: [good] }).errors.join('\n'))
      .toContain('UNKNOWN_EXTERNAL_PACK_BRANCH_KIND');
    for (const fieldState of ['omitted', 'true', 'false'] as const) {
      const localPack = makeGrayPack();
      const entry = localPack.entries[0] as Record<string, any>;
      if (fieldState === 'omitted') delete entry.provenance.dcoSignoffPresent;
      else entry.provenance.dcoSignoffPresent = fieldState === 'true';
      expect(validateExternalPackReleasePolicy(localPack, { branch: 'local-learning', commitMessages: [bad] }).ok).toBe(true);
    }
    // License honesty: local-derived must never claim MIT; pack-level originClass forbidden; external rejects local-derived/non-MIT.
    const badLocalPack = makeGrayPack({ packLicense: 'MIT', entryLicense: 'MIT' });
    expect(validateExternalPackReleasePolicy(badLocalPack, { branch: 'local-learning' }).errors.join('\n'))
      .toMatch(/LOCAL_DERIVED_PACK_LICENSE_MUST_NOT_BE_MIT|LOCAL_DERIVED_ENTRY_LICENSE_MUST_NOT_BE_MIT/);
    expect(validatePackSet([badLocalPack as never], { ajv: false, grayObservationLanguages: ['fr'] }).ok).toBe(false);
    const badOriginClassPack = communityPack();
    badOriginClassPack.provenance = { ...badOriginClassPack.provenance, originClass: 'community-external' };
    badOriginClassPack.contentHash = computePackContentHash(badOriginClassPack as never);
    expect(validateExternalPackReleasePolicy(badOriginClassPack, { branch: 'external-pr', commitMessages: [good] }).errors.join('\n'))
      .toContain('PACK_PROVENANCE_ORIGIN_CLASS_FORBIDDEN');
    const externalLocal = communityPack();
    for (const e of externalLocal.entries) {
      e.provenance = { ...e.provenance, originClass: 'local-user-derived', license: 'MIT' };
    }
    externalLocal.contentHash = computePackContentHash(externalLocal as never);
    expect(validateExternalPackReleasePolicy(externalLocal, { branch: 'external-pr', commitMessages: [good] }).errors.join('\n'))
      .toMatch(/LOCAL_DERIVED_ENTRY_LICENSE_MUST_NOT_BE_MIT|EXTERNAL_BRANCH_REJECTS_LOCAL_DERIVED_ENTRY/);
    const nonMit = communityPack();
    nonMit.provenance = { ...nonMit.provenance, license: 'external-declared' };
    nonMit.contentHash = computePackContentHash(nonMit as never);
    expect(validateExternalPackReleasePolicy(nonMit, { branch: 'external-pr', commitMessages: [good] }).errors.join('\n'))
      .toContain('EXTERNAL_PACK_LICENSE_MUST_BE_MIT');
  });

  it('lifecycle loads seed by default, loads local control-plane files, GC/reload/dispose releases accounting', () => {
    const dataDir = tempDir('mebular-u2-lifecycle-');
    const lifecycle = createLexiconRuntimeLifecycle({ dataDir, now: () => 1000 });
    const loaded = lifecycle.load();
    expect(loaded.seedEquivalent).toBe(true);
    const stats = lifecycle.getStats();
    expect(stats).toMatchObject({ loaded: true, activeCanonicalCount: 3, activeGrayCount: 0, seedEquivalent: true });
    expect(stats.residentBytes).toBeGreaterThan(0);
    const disposed = lifecycle.dispose();
    expect(disposed).toBeGreaterThan(0);
    expect(lifecycle.getStats().residentBytes).toBe(0);

    // Local full-example registry with one activeGray pack.
    const lexDir = join(dataDir, 'lexicon');
    mkdirSync(join(lexDir, 'packs'), { recursive: true });
    const gray = makeGrayPack({ lang: 'fr', builtAtEpochMs: 5000, surface: 'bonjour' });
    const registry = buildFullExampleRegistry([gray as never], { ttlMs: 1209600000 });
    writeFileSync(join(lexDir, 'registry.json'), JSON.stringify(registry));
    writeFileSync(join(lexDir, 'packs', 'seed.json'), JSON.stringify(SEED_PACKS));
    writeFileSync(join(lexDir, 'packs', 'gray-fr.json'), JSON.stringify(gray));
    const lc2 = createLexiconRuntimeLifecycle({ dataDir: lexDir, nowEpochMs: 5000 + 1209600000 - 1 });
    const loaded2 = lc2.load();
    // P1-1: local activeGray without machine integrity credential must fail closed (rollback to seed, not load gray).
    expect(loaded2.seedEquivalent).toBe(true);
    expect(loaded2.activeGray).toHaveLength(0);
    expect(loaded2.compiledGray).toHaveLength(0);
    expect(lc2.getStats().activeGrayCount).toBe(0);
    expect(lc2.getStats().fallbackReason).toMatch(/ROLLBACK_TO_SEED:.*MACHINE_INTEGRITY_CREDENTIAL_REQUIRED/);
    expect(lc2.runGcCycle().freedBytes).toBe(0);
    const reloaded = lc2.reload(5000 + 1209600000);
    expect(reloaded.activeGray).toHaveLength(0);
    expect(reloaded.compiledGray).toHaveLength(0);
    expect(lc2.rollbackToSeed(1000).seedEquivalent).toBe(true);
    lc2.dispose();
    expect(lc2.getStats().residentBytes).toBe(0);
    // Invalid local registry falls back to safe seed (fail-closed) instead of loading bad packs.
    const badDir = tempDir('mebular-u2-lifecycle-bad-');
    mkdirSync(join(badDir, 'lexicon'), { recursive: true });
    writeFileSync(join(badDir, 'lexicon', 'registry.json'), JSON.stringify({ ...SEED_REGISTRY, canonicalEnabledLanguages: ['en'] }));
    const lc3 = createLexiconRuntimeLifecycle({ dataDir: join(badDir, 'lexicon'), nowEpochMs: 1000 });
    const fallback = lc3.load();
    expect(fallback.seedEquivalent).toBe(true);
    expect(lc3.getStats().fallbackReason).toMatch(/ROLLBACK_TO_SEED/);
    lc3.dispose();
  });

  it('startup lifecycle integration is wired in sidecar runtime startup (non-dead control-plane path)', () => {
    const startupSrc = readFileSync('packages/memory-runtime/src/sidecar/runtime/startup.ts', 'utf8');
    expect(startupSrc).toContain("from '../evidence/lexicon/pack-registry-loader.js'");
    expect(startupSrc).toContain('createLexiconRuntimeLifecycle');
    expect(startupSrc).toContain('lexiconRuntime.load()');
    expect(startupSrc).toContain('lexiconRuntime.dispose()');
    expect(readFileSync('scripts/evidence/frozen-module-manifest.preview.json', 'utf8')).toContain('pack-registry-loader.ts');
  });
});

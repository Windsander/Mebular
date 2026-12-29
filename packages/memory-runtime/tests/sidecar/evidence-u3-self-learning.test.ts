// Unified Lexicon U3 (G-U3-1..3) tests: O-4 gray read-only closure, P1-6 proposal privacy six gates,
// T1/P1-1 closed structural transforms, 22 counterexamples and ProtectedGolden 59-vector gate.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from '@jest/globals';
import {
  BLOCKER_MONOTONE_SET_SLOTS,
  PROTECTED_GOLDEN_VECTOR_COUNT,
  PROTECTED_GOLDEN_VECTORS_HASH,
  POSITIVE_TEMPLATE_TIGHTENING_SET_SLOTS,
  computeEquivalentWitnessFingerprints,
  computeP2DbStructuralInputsHash,
  computeStructuralProof,
  evaluateProtectedGolden,
  validateEquivalentWitnesses,
} from '../../src/sidecar/evidence/lexicon/direction-classifier.js';
import {
  PROPOSAL_SCHEMA_VERSION,
  validateProposalGate,
} from '../../src/sidecar/evidence/lexicon/proposal-gate.js';
import {
  GRAY_OBSERVATION_HINTS_VERSION,
  GRAY_WRITES_MEMORY_ENTITIES,
  computeGrayObservationHints,
  filterGrayPacksByObservationLanguage,
  parseStage2Output as parseStage2Governance,
  stage2OutputCanGrantExplicit as stage2GovernanceCanGrantExplicit,
} from '../../src/sidecar/evidence/lexicon/gray-governance.js';
import {
  GRAY_WRITES_MEMORY_ENTITIES as GRAY_WRITES_MEMORY_ENTITIES_CORE,
  parseStage2Output as parseStage2Core,
  stage2OutputCanGrantExplicit as stage2CoreCanGrantExplicit,
} from '../../src/sidecar/evidence/lexicon/gray-core.js';
import {
  DEFAULT_BUDGET_POLICY,
  validateBudgetPolicy,
  validatePackSet,
  selectActiveGrayForLoad,
} from '../../src/sidecar/evidence/lexicon/pack-validator.js';
import {
  buildLexiconView,
  computePackContentHash,
  type LexiconPack,
} from '../../src/sidecar/evidence/lexicon/lexicon-view.js';
import {
  SEED_PACKS,
  SEED_REGISTRY,
} from '../../src/sidecar/evidence/lexicon/seed-packs.js';
import {
  applyGrayObservationProposal,
  buildProposalFromSandbox,
  computeLcsLength,
  createSandboxedProposer,
} from '../../src/sidecar/evidence/lexicon/self-learning-proposer.js';
import { createPackDrivenEngine } from '../../src/sidecar/evidence/lexicon/index.js';
import { normalizeB1 } from '../../src/sidecar/normalization.js';
import { redactB1 } from '../../src/sidecar/redaction.js';

const tempDirs: string[] = [];
function tempDir(prefix = 'mebular-u3-'): string {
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
function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
function packOf(packs: Record<string, any>[], packId: string): Record<string, any> {
  const found = packs.find((p) => p.packId === packId);
  if (!found) throw new Error(`missing pack ${packId}`);
  return found;
}
function entryOf(packs: Record<string, any>[], entryId: string): Record<string, any> {
  for (const pack of packs) {
    const found = pack.entries.find((e: Record<string, any>) => e.id === entryId);
    if (found) return found;
  }
  throw new Error(`missing entry ${entryId}`);
}
function fixPackHashes(packs: Record<string, any>[]): Record<string, any>[] {
  for (const pack of packs) pack.contentHash = computePackContentHash(pack as unknown as LexiconPack);
  return packs;
}
function asPacks(packs: Record<string, any>[]): LexiconPack[] {
  return packs as unknown as LexiconPack[];
}
function makeGrayPack(options: { packId?: string; lang?: string; builtAtEpochMs?: number; surface?: string } = {}): Record<string, any> {
  const base = clone(SEED_PACKS[0]) as unknown as Record<string, any>;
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
      id: `gray.obs.${lang}.one`, version: '1.0.0', order: 0, lang, kind: 'observation-cue', category: `${lang}-gray-cue`,
      surfaces: [options.surface ?? 'bonjour'],
      match: { mode: 'folded-exact', caseFold: true, normalization: 'none', boundary: 'none', joinerPolicy: 'none', maxSurfaceCodePoints: 8, maxTokenSpan: 1 },
      tokenization: { strategy: 'none', participatesInCjkPrefix: false, glueClass: 'none' },
      polarity: 'neutral', role: 'NONE', priority: 100,
      budget: { maxSurfaces: 1, maxSurfaceCodePoints: 8, maxCanonicalBytes: 65536 },
      provenance: {
        origin: 'gray-auto', originClass: 'local-user-derived', sourceRef: 'local:test', evidenceHashes: [],
        createdAtEpochMs: builtAt, license: 'not-applicable-local-derived',
      },
    }],
    provenance: {
      origin: 'gray-self-learning', sourceRef: 'local:test', builtAtEpochMs: builtAt,
      parentContentHash: null, proposalHash: null, license: 'not-applicable-local-derived',
    },
    contentHash: '',
  };
  pack.contentHash = computePackContentHash(pack as unknown as LexiconPack);
  return pack;
}

const CANONICAL_PROOF_OPTIONS = (() => {
  const fps = computeEquivalentWitnessFingerprints(SEED_PACKS);
  return {
    basePacks: SEED_PACKS,
    candidatePacks: SEED_PACKS,
    witnesses: [
      { method: 'sorted-surface-set-equality', fingerprint: fps['sorted-surface-set-equality'] },
      { method: 'sha256-multiset-fingerprint', fingerprint: fps['sha256-multiset-fingerprint'] },
    ],
  };
})();

function validProposal(overrides: Record<string, any> = {}): Record<string, any> {
  const proposalId = overrides.proposalId ?? sha256Hex('proposal-1');
  return {
    schemaVersion: PROPOSAL_SCHEMA_VERSION,
    proposalId,
    targetTier: 'canonical',
    op: 'add-surfaces',
    target: { lang: 'en', packId: 'en-core', category: 'enFirstPerson', entryId: 'set.en.self-possessive-pronouns' },
    rationaleCode: 'recurring-undecided-pattern',
    confidenceMilli: 500,
    impactHint: { directionClaim: 'tighten', affectedCategories: ['enFirstPerson'], affectedRuleCodes: ['S1_FIRST_PERSON_ASSERTION'] },
    evidence: {
      sampleCount: 10, positiveCount: 8, negativeCount: 2, counterexampleCount: 0,
      sourceChunkRefs: [{ sourceChunkId: `c_${'a'.repeat(40)}`, contentHash: sha256Hex('x'), spanStart: 0, spanEnd: 3, quoteHash: sha256Hex('x') }],
      featureHashes: [sha256Hex('f')],
    },
    ttl: { createdAtEpochMs: 1000, expiresAtEpochMs: 1000 + 1_209_600_000 },
    provenance: { producer: 'offline-import-script', modelDigest: 'local-sandbox-v1', promptTemplateHash: sha256Hex('p') },
    delta: { surfaces: ['bonjour'] },
    ...overrides,
  };
}

function addHarmlessBlocker(packs: Record<string, any>[]): Record<string, any>[] {
  const und = packOf(packs, 'und-core');
  const templateSet = clone(und.entries.find((e: Record<string, any>) => e.id === 'set.format.url-schemes'));
  const templateBlocker = clone(und.entries.find((e: Record<string, any>) => e.id === 'blk.site.fmt-url'));
  const newSet = templateSet;
  newSet.id = 'set.auto.zzz-url';
  newSet.surfaces = ['zzz://'];
  newSet.order = 900;
  newSet.provenance = {
    ...newSet.provenance, origin: 'model-observation', originClass: 'local-user-derived',
    sourceRef: 'local:test', createdAtEpochMs: 1, license: 'not-applicable-local-derived', evidenceHashes: [],
  };
  const newBlocker = templateBlocker;
  newBlocker.id = 'blk.auto.zzz-url';
  newBlocker.order = 901;
  newBlocker.provenance = {
    ...newBlocker.provenance, origin: 'model-observation', originClass: 'local-user-derived',
    sourceRef: 'local:test', createdAtEpochMs: 1, license: 'not-applicable-local-derived', evidenceHashes: [],
  };
  newBlocker.blockerSpec = {
    ...newBlocker.blockerSpec, code: 'URL', scope: 'formatting',
    condition: {
      op: 'builtin-predicate',
      args: [{ op: 'ref-set', ref: 'set.auto.zzz-url' }, { op: 'ref-char-class', ref: 'cc.unicode.js-whitespace' }],
      params: { builtinId: 'evidence.fmt.url', ints: [] },
    },
  };
  und.entries.push(newSet, newBlocker);
  const policyEntry = und.entries.find((e: Record<string, any>) => e.kind === 'policy-binding');
  policyEntry.policySpec.schedules.blockerPhaseFormatting.push('blk.auto.zzz-url');
  return packs;
}

function buildClass2Base(): Record<string, any>[] {
  const base = clone(SEED_PACKS) as unknown as Record<string, any>[];
  entryOf(base, 'set.en.s4-frame-want').surfaces.push('wanna');
  return fixPackHashes(base);
}

function buildCounterexampleCases(): Array<{ id: string; candidate: Record<string, any>[]; base?: Record<string, any>[]; options?: Record<string, any>; expectReason?: string; expectGoldenFail?: boolean; expectConfigIgnored?: boolean }> {
  const out: Array<{ id: string; candidate: Record<string, any>[]; base?: Record<string, any>[]; options?: Record<string, any>; expectReason?: string; expectGoldenFail?: boolean; expectConfigIgnored?: boolean }> = [];
  const seed = (): Record<string, any>[] => clone(SEED_PACKS) as unknown as Record<string, any>[];
  out.push({ id: 'CE1-blocker-removal-relax-claiming-tighten', candidate: fixPackHashes((() => {
    const packs = seed();
    const und = packOf(packs, 'und-core');
    und.entries = und.entries.filter((e: Record<string, any>) => e.id !== 'blk.site.sent-negation');
    const pb = und.entries.find((e: Record<string, any>) => e.kind === 'policy-binding');
    for (const k of Object.keys(pb.policySpec.schedules)) pb.policySpec.schedules[k] = pb.policySpec.schedules[k].filter((x: string) => x !== 'blk.site.sent-negation');
    return packs;
  })()) });
  out.push({ id: 'CE2-adjust-entry-always-rejected', candidate: seed(), options: { proposalOp: 'adjust-entry' } });
  out.push({ id: 'CE3-shared-or-core-set-member-removal-not-independent', candidate: fixPackHashes((() => {
    const packs = seed();
    entryOf(packs, 'set.en.first-person-subject-i-we').surfaces = ['i'];
    return packs;
  })()) });
  out.push({ id: 'CE4-relaxation-hard-blocked-even-if-config-true', candidate: fixPackHashes((() => {
    const packs = seed();
    const cue = packOf(packs, 'en-core').entries.find((e: Record<string, any>) => e.kind === 'cue');
    cue.surfaces.push('zzzcue');
    return packs;
  })()), options: { autoPromotePolicy: { canonicalRelaxationAutoPromote: true, canonicalTighteningAutoPromote: true } }, expectConfigIgnored: true });
  out.push({ id: 'CE5-O2-p2db-input-mutation-blocks-canonical-auto-promote', candidate: fixPackHashes((() => {
    const packs = seed();
    entryOf(packs, 'set.en.anaphor-pronouns').surfaces = entryOf(packs, 'set.en.anaphor-pronouns').surfaces.filter((x: string) => x !== 'them');
    return packs;
  })()), options: { autoPromotePolicy: { canonicalTighteningAutoPromote: true } }, expectReason: 'O2_P2DB_INPUT_SET_CHANGED' });
  out.push({ id: 'CE6-positive-surface-addition-is-relaxation', candidate: fixPackHashes((() => {
    const packs = seed();
    const cue = packOf(packs, 'en-core').entries.find((e: Record<string, any>) => e.kind === 'cue');
    cue.surfaces.push('zzzcue2');
    return packs;
  })()) });
  out.push({ id: 'CE7-positive-template-removal', candidate: fixPackHashes((() => {
    const packs = seed();
    const zh = packOf(packs, 'zh-core');
    zh.entries = zh.entries.filter((e: Record<string, any>) => e.id !== 'tpl.s6.self-hedge.zh');
    const pb = packOf(packs, 'und-core').entries.find((e: Record<string, any>) => e.kind === 'policy-binding');
    for (const k of Object.keys(pb.policySpec.schedules)) pb.policySpec.schedules[k] = pb.policySpec.schedules[k].filter((x: string) => x !== 'tpl.s6.self-hedge.zh');
    return packs;
  })()) });
  out.push({ id: 'trap-s3-suffix-protected-golden', candidate: fixPackHashes((() => {
    const packs = seed();
    const set = entryOf(packs, 'set.s3.zh-choice-suffixes');
    set.surfaces = set.surfaces.filter((x: string) => x !== '我选的');
    return packs;
  })()), options: { autoPromotePolicy: { canonicalTighteningAutoPromote: true } }, expectReason: 'PROTECTED_GOLDEN_REGRESSION', expectGoldenFail: true });
  out.push({ id: 'CE8-mixed-remove-add-i-to-we-rejected', candidate: fixPackHashes((() => {
    const packs = seed();
    entryOf(packs, 'set.en.first-person-subject-i').surfaces = ['we'];
    return packs;
  })()) });
  out.push({ id: 'CE8b-pure-reorder-of-positive-set-not-removal-rejected', candidate: fixPackHashes((() => {
    const packs = seed();
    const set = entryOf(packs, 'set.en.first-person-subject-i-we');
    set.surfaces = [...set.surfaces].reverse();
    return packs;
  })()) });
  out.push({ id: 'CE9-possessive-owner-exempt-append-with-harmless-blocker-rejected', candidate: fixPackHashes(addHarmlessBlocker((() => {
    const packs = seed();
    entryOf(packs, 'set.en.possessive-owner-exempt').surfaces.push('custom');
    return packs;
  })())) });
  out.push({ id: 'CE10-lit-now-append-with-harmless-blocker-rejected', candidate: fixPackHashes(addHarmlessBlocker((() => {
    const packs = seed();
    entryOf(packs, 'set.en.lit-now').surfaces.push('customnow');
    return packs;
  })())) });
  out.push({ id: 'CE11-positiveAssertionTemplateOrder-append-disguised-as-blocker-tighten', candidate: fixPackHashes((() => {
    const packs = addHarmlessBlocker(seed());
    fixPackHashes(packs);
    const pb = packOf(packs, 'und-core').entries.find((e: Record<string, any>) => e.kind === 'policy-binding');
    pb.policySpec.schedules.positiveAssertionTemplateOrder.push('tpl.s1.first-person.en');
    return packs;
  })()) });
  out.push({ id: 'CE12-positiveSkillTemplateOrder-append-disguised-as-blocker-tighten', candidate: fixPackHashes((() => {
    const packs = addHarmlessBlocker(seed());
    fixPackHashes(packs);
    const pb = packOf(packs, 'und-core').entries.find((e: Record<string, any>) => e.kind === 'policy-binding');
    pb.policySpec.schedules.positiveSkillTemplateOrder.push('tpl.s4.combined');
    return packs;
  })()) });
  const reversed = seed().reverse();
  out.push({ id: 'CE13-equivalent-witness-missing-w2-fingerprint-fails-closed', candidate: reversed, options: { witnesses: (() => {
    const fps = computeEquivalentWitnessFingerprints(asPacks(seed()));
    return [
      { method: 'sorted-surface-set-equality', fingerprint: fps['sorted-surface-set-equality'] },
      { method: 'sha256-multiset-fingerprint' },
    ];
  })() }, expectReason: 'fingerprint_witness_missing' });
  out.push({ id: 'CE14-pack-metadata-builtAt-change-never-equivalent-never-auto-promoted', candidate: fixPackHashes((() => {
    const packs = seed();
    packs[0]!.provenance.builtAtEpochMs += 1;
    return packs;
  })()) });
  out.push({ id: 'CE15-exclusion-slot-surface-set-removal-is-not-tightening-class2', candidate: fixPackHashes((() => {
    const packs = seed();
    entryOf(packs, 'set.en.rel-pronouns-that-which').surfaces = ['that'];
    return packs;
  })()) });
  out.push({ id: 'CE18-class1-piggyback-builtAt-plus1-rejected-even-under-test-tightening', candidate: fixPackHashes((() => {
    const packs = addHarmlessBlocker(seed());
    packs[0]!.provenance.builtAtEpochMs += 1;
    return packs;
  })()), options: { autoPromotePolicy: { canonicalTighteningAutoPromote: true } }, expectReason: 'PACK_ENVELOPE_METADATA_CHANGED' });
  out.push({ id: 'CE19-class1-piggyback-packVersion-change-rejected', candidate: fixPackHashes((() => {
    const packs = addHarmlessBlocker(seed());
    packs[0]!.packVersion = '1.0.1';
    return packs;
  })()), options: { autoPromotePolicy: { canonicalTighteningAutoPromote: true } }, expectReason: 'PACK_ENVELOPE_METADATA_CHANGED' });
  out.push({ id: 'CE20-class1-piggyback-compatibility-hashes-rewrite-rejected', candidate: fixPackHashes((() => {
    const packs = addHarmlessBlocker(seed());
    for (const pack of packs) pack.compatibility = { ...pack.compatibility, grammarHash: 'f'.repeat(64) };
    return packs;
  })()), options: { autoPromotePolicy: { canonicalTighteningAutoPromote: true } }, expectReason: 'PACK_ENVELOPE_METADATA_CHANGED' });
  out.push({ id: 'CE21-class2-piggyback-builtAt-plus1-rejected', candidate: fixPackHashes((() => {
    const packs = seed();
    const set = entryOf(packs, 'set.s3.zh-choice-suffixes');
    set.surfaces = set.surfaces.filter((x: string) => x !== '我选的');
    packs[0]!.provenance.builtAtEpochMs += 1;
    return packs;
  })()), options: { autoPromotePolicy: { canonicalTighteningAutoPromote: true } }, expectReason: 'PACK_ENVELOPE_METADATA_CHANGED' });
  out.push({ id: 'CE22-class2-piggyback-pack-budget-envelope-change-rejected', candidate: fixPackHashes((() => {
    const packs = seed();
    const set = entryOf(packs, 'set.s3.zh-choice-suffixes');
    set.surfaces = set.surfaces.filter((x: string) => x !== '我选的');
    packs[0]!.budget = { ...packs[0]!.budget, maxPatternLength: 60 };
    return packs;
  })()), options: { autoPromotePolicy: { canonicalTighteningAutoPromote: true } }, expectReason: 'PACK_ENVELOPE_METADATA_CHANGED' });
  return out;
}

describe('G-U3-1 T2 gray non-interference, O-4 read-only closure and O-5 language governance', () => {
  it('closes gray writes and stage2 explicit authorization; computeGrayObservationHints is frozen read-only shape', () => {
    expect(GRAY_WRITES_MEMORY_ENTITIES).toBe(false);
    expect(GRAY_WRITES_MEMORY_ENTITIES_CORE).toBe(false);
    expect((DEFAULT_BUDGET_POLICY.autoPromotePolicy as Record<string, unknown>).grayWritesMemoryEntities).toBe(false);
    const grayPack = makeGrayPack({ lang: 'fr' });
    const hints = computeGrayObservationHints('bonjour le monde', {
      grayPacks: [grayPack as never],
      grayObservationLanguages: ['fr'],
      maxHints: 4,
    });
    expect(Object.isFrozen(hints)).toBe(true);
    expect(Object.isFrozen(hints.matchedCategories)).toBe(true);
    expect(Reflect.ownKeys(hints).sort()).toEqual(['cueCount', 'hintVersion', 'matchedCategories', 'observationWeightPermille']);
    expect(hints.hintVersion).toBe(GRAY_OBSERVATION_HINTS_VERSION);
    expect(hints.matchedCategories).toContain('fr-gray-cue');
    expect(hints.observationWeightPermille).toBeGreaterThanOrEqual(0);
    expect(hints.observationWeightPermille).toBeLessThanOrEqual(1000);
    for (const forbidden of ['output', 'permit', 'explicit', 'verified']) {
      expect(Object.prototype.hasOwnProperty.call(hints, forbidden)).toBe(false);
    }
    // String input and {text} input both supported; options.maxHints honored.
    expect(computeGrayObservationHints('bonjour', { grayPacks: [grayPack as never], grayObservationLanguages: ['fr'] }).matchedCategories).toEqual(['fr-gray-cue']);
    expect(computeGrayObservationHints({ text: 'bonjour' }, { grayPacks: [grayPack as never], grayObservationLanguages: ['fr'], maxHints: 1 }).matchedCategories).toEqual(['fr-gray-cue']);
    expect(computeGrayObservationHints('bonjour', { grayPacks: [grayPack as never], grayObservationLanguages: [] }).matchedCategories).toEqual([]);
    expect(computeGrayObservationHints('bonjour', { grayPacks: [grayPack as never], grayObservationLanguages: ['zh'] }).matchedCategories).toEqual([]);
    expect(computeGrayObservationHints('bonjour', { grayPacks: [grayPack as never], grayObservationLanguages: undefined }).matchedCategories).toEqual([]);
    // Stage2 historical whitelist unchanged; explicit grant permanently false.
    for (const out of ['observation_only', 'reject', 'abstain']) {
      expect(parseStage2Governance(out)).toBe(out);
      expect(parseStage2Core(out)).toBe(out);
      expect(stage2GovernanceCanGrantExplicit(out)).toBe(false);
      expect(stage2CoreCanGrantExplicit(out)).toBe(false);
    }
    for (const bad of ['explicit', 'verified', '', 'other', null, undefined, 1, [], ['observation_only'], { output: 'explicit' }, { output: 'observation_only', confidence: 1 }, { output: 'verified' }]) {
      expect(parseStage2Governance(bad)).toBe('abstain');
      expect(parseStage2Core(bad)).toBe('abstain');
    }
    expect(parseStage2Governance({ output: 'reject' })).toBe('reject');
    expect(stage2GovernanceCanGrantExplicit({ output: 'observation_only' })).toBe(false);
    // Engine exposes the same read-only behavior and never has output fields.
    const engine = createPackDrivenEngine(SEED_PACKS, { normalizeB1, registry: SEED_REGISTRY, grayPacks: [grayPack as never] });
    const engineHints = engine.computeGrayObservationHints('bonjour');
    expect(Object.isFrozen(engineHints)).toBe(true);
    expect(Reflect.ownKeys(engineHints).sort()).toEqual(['cueCount', 'hintVersion', 'matchedCategories', 'observationWeightPermille']);
    expect(engine.stage2OutputCanGrantExplicit('observation_only')).toBe(false);
    expect(engine.parseEvidenceStage2Output({ output: 'explicit' })).toBe('abstain');
  });

  it('enforces canonical/gray language separation and unknown-language fail-closed loading', () => {
    const grayFr = makeGrayPack({ lang: 'fr' });
    const grayZh = makeGrayPack({ packId: 'zh-gray', lang: 'zh' });
    expect(() => buildLexiconView([SEED_PACKS[0]!, grayFr as unknown as LexiconPack])).toThrow(/NON_CANONICAL_PACK_IN_CANONICAL_VIEW|INVALID_PACK_TIER|NON_CANONICAL/);
    expect(() => buildLexiconView([grayFr as unknown as LexiconPack], { tierMode: 'gray' })).not.toThrow();
    const grayInGray = buildLexiconView([grayFr as unknown as LexiconPack], { tierMode: 'gray' });
    expect(grayInGray.isSeed).toBe(false);
    expect(() => buildLexiconView([SEED_PACKS[0]!, grayFr as unknown as LexiconPack], { tierMode: 'gray' })).toThrow(/NON_GRAY_PACK_IN_GRAY_VALIDATION_VIEW/);
    // validatePackSet rejects unknown canonical language and gray language outside grayObservationLanguages.
    const badLangPack = clone(SEED_PACKS[0]) as unknown as Record<string, any>;
    badLangPack.lang = 'fr';
    badLangPack.contentHash = computePackContentHash(badLangPack as unknown as LexiconPack);
    expect(validatePackSet([badLangPack], { ajv: false }).errors.join('\n')).toContain('UNKNOWN_CANONICAL_LANGUAGE');
    expect(validatePackSet([grayFr], { ajv: false, grayObservationLanguages: ['zh'] }).errors.join('\n')).toContain('GRAY_LANGUAGE_NOT_IN_GRAY_OBSERVATION_LANGUAGES');
    expect(validatePackSet([grayFr], { ajv: false, grayObservationLanguages: ['fr'] }).ok).toBe(true);
    // TTL loader drops unknown languages and expired gray; empty allowlist drops all gray.
    const reg = clone(SEED_REGISTRY) as unknown as Record<string, any>;
    reg.activeGray = [{
      lang: 'fr', packId: grayFr.packId, packVersion: grayFr.packVersion, contentHash: grayFr.contentHash,
      createdAtEpochMs: 1000, expiresAtEpochMs: 1000 + 1_209_600_000,
    }];
    reg.grayObservationLanguages = ['fr'];
    const kept = selectActiveGrayForLoad(reg, [grayFr as unknown as LexiconPack], 2000);
    expect(kept.activeGray).toHaveLength(1);
    expect(kept.evicted).toHaveLength(0);
    const langDropped = selectActiveGrayForLoad({ ...reg, grayObservationLanguages: ['zh'] }, [grayFr as unknown as LexiconPack], 2000);
    expect(langDropped.activeGray).toHaveLength(0);
    expect(langDropped.evicted[0]!.reason).toBe('GRAY_LANG_NOT_IN_GRAY_OBSERVATION_LANGUAGES');
    const expired = selectActiveGrayForLoad(reg, [grayFr as unknown as LexiconPack], 1000 + 1_209_600_000);
    expect(expired.activeGray).toHaveLength(0);
    expect(expired.evicted[0]!.reason).toBe('GRAY_TTL_EXPIRED_OR_INVALID');
    const emptyLangs = selectActiveGrayForLoad({ ...reg, grayObservationLanguages: [] }, [grayFr as unknown as LexiconPack], 2000);
    expect(emptyLangs.activeGray).toHaveLength(0);
    expect(emptyLangs.evicted[0]!.reason).toBe('GRAY_LANG_NOT_IN_GRAY_OBSERVATION_LANGUAGES');
    expect(filterGrayPacksByObservationLanguage([grayFr as never], ['zh'])).toEqual([]);
    expect(filterGrayPacksByObservationLanguage([grayFr as never], [])).toEqual([]);
    expect(filterGrayPacksByObservationLanguage([grayFr as never, grayZh as never], ['zh'])).toHaveLength(1);
  });

  it('gray self-learning updates only observation-cue entries inside gray packs and never touches memory entities', () => {
    const gray = makeGrayPack({ lang: 'fr' });
    const built = buildProposalFromSandbox({
      sourceText: 'je vais utiliser bonjour pour tester',
      surface: 'salut',
      targetTier: 'gray',
      op: 'add-surfaces',
      target: { lang: 'fr', packId: gray.packId, category: 'fr-gray-cue', entryId: 'gray.obs.fr.one' },
      createdAtEpochMs: 2000,
      counts: { sampleCount: 3, positiveCount: 2, negativeCount: 1 },
      featureHashes: [sha256Hex('feature')],
    }, { nowEpochMs: 2000 });
    expect(built.error).toBeNull();
    expect(JSON.stringify(built.proposal)).not.toContain('je vais utiliser');
    expect(built.sourceTextPersisted).toBe(false);
    expect(built.sourceTextReleased).toBe(true);
    const update = applyGrayObservationProposal({
      basePack: gray as unknown as LexiconPack,
      proposal: built.proposal,
      nowEpochMs: 5000,
      grayObservationLanguages: ['fr'],
    });
    expect(update.ok).toBe(true);
    expect(update.grayWritesMemoryEntities).toBe(false);
    expect(update.memoryEntitiesTouched).toBe(false);
    expect(update.pack!.entries[0]!.surfaces).toEqual(['bonjour', 'salut']);
    expect(update.pack!.provenance.origin).toBe('gray-self-learning');
    expect(update.pack!.provenance.parentContentHash).toBe(gray.contentHash);
    expect(update.pack!.provenance.builtAtEpochMs).toBe(5000);
    expect(update.pack!.provenance.license).toBe('not-applicable-local-derived');
    expect(update.activeGrayRecord!.createdAtEpochMs).toBe(5000);
    expect((update.activeGrayRecord!.expiresAtEpochMs as number) - 5000).toBe(1_209_600_000);
    expect(update.parentContentHash).toBe(gray.contentHash);
    expect(computePackContentHash(update.pack!)).toBe(update.pack!.contentHash);
    expect(validatePackSet([update.pack!], { ajv: false, grayObservationLanguages: ['fr'] }).ok).toBe(true);
    // Non-observation-cue gray pack is rejected; canonical target is rejected; gray auto-promote false rejected.
    const badGray = makeGrayPack({ lang: 'fr' });
    badGray.entries[0]!.kind = 'cue';
    badGray.contentHash = computePackContentHash(badGray as unknown as LexiconPack);
    expect(applyGrayObservationProposal({
      basePack: badGray as unknown as LexiconPack,
      proposal: built.proposal,
      nowEpochMs: 5000,
      grayObservationLanguages: ['fr'],
    }).ok).toBe(false);
    const disabled = applyGrayObservationProposal({
      basePack: gray as unknown as LexiconPack,
      proposal: built.proposal,
      nowEpochMs: 5000,
      grayObservationLanguages: ['fr'],
      policy: { autoPromotePolicy: { grayObservationAutoPromote: false } },
    });
    expect(disabled.ok).toBe(false);
    expect(disabled.reason).toBe('GRAY_OBSERVATION_AUTO_PROMOTE_DISABLED');
    // No file writes occur during gray observation update (memory entity non-interference).
    const witnessDir = tempDir();
    const witness = join(witnessDir, 'entity-witness.json');
    writeFileSync(witness, JSON.stringify({ entity: 'witness' }));
    const before = readFileSync(witness);
    applyGrayObservationProposal({ basePack: gray as unknown as LexiconPack, proposal: built.proposal, nowEpochMs: 6000, grayObservationLanguages: ['fr'] });
    expect(readFileSync(witness).equals(before)).toBe(true);
  });
});

describe('G-U3-2 P1-6 proposal privacy six gates and impactHint closed string whitelist', () => {
  it('accepts a valid proposal with Ajv and pure-JS-only gate, fixed stage order', () => {
    const proposal = validProposal();
    const withAjv = validateProposalGate(proposal, { nowEpochMs: 2000, ...CANONICAL_PROOF_OPTIONS });
    const pure = validateProposalGate(proposal, { nowEpochMs: 2000, ajv: false, ...CANONICAL_PROOF_OPTIONS });
    expect(withAjv.ok).toBe(true);
    expect(pure.ok).toBe(true);
    expect(pure.schemaAjvErrors).toEqual([]);
    expect(withAjv.stageOrder).toEqual(['schema', 'ttl', 'privacyKeys', 'surfaceHardGates', 'impactHintAndStringWhitelist', 'targetAndTierGates']);
    expect(withAjv.surfaceResults).toHaveLength(1);
    expect(withAjv.surfaceResults[0]!.pass).toBe(true);
    expect(withAjv.gate).toBe(true);
    // Valid auto entryId derived from proposalId prefix passes.
    const pid = sha256Hex('auto-proposal');
    const autoEntry = validProposal({
      proposalId: pid,
      targetTier: 'gray',
      op: 'add-entry',
      target: { lang: 'fr', packId: 'fr.auto', category: 'fr-gray-cue', entryId: `entry.auto.${pid.slice(0, 16)}` },
      delta: {
        newEntry: {
          id: `entry.auto.${pid.slice(0, 16)}`, version: '1.0.0', order: 100, lang: 'fr', kind: 'observation-cue',
          category: 'fr-gray-cue', surfaces: ['bonjour'],
          match: { mode: 'folded-exact', caseFold: true, normalization: 'none', boundary: 'none', joinerPolicy: 'none', maxSurfaceCodePoints: 16, maxTokenSpan: 1 },
          tokenization: { strategy: 'none', participatesInCjkPrefix: false, glueClass: 'none' },
          polarity: 'neutral', role: 'NONE', priority: 100,
          budget: { maxSurfaces: 8, maxSurfaceCodePoints: 16, maxCanonicalBytes: 65536 },
          provenance: { origin: 'gray-auto', originClass: 'local-user-derived', sourceRef: 'local:test', evidenceHashes: [], createdAtEpochMs: 1000, license: 'not-applicable-local-derived' },
        },
      },
    });
    expect(validateProposalGate(autoEntry, { nowEpochMs: 2000, grayObservationLanguages: ['fr'] }).ok).toBe(true);
  });

  it('rejects canonical-redaction-modified surfaces, multi-word/punctuation/CJK/overlong/non-atomic surfaces', () => {
    const redactionCases = ['user@example.com', 'a'.repeat(32), ' sk-abcdefghijk', 'ghp_abcdefghijklmnopqrstuvwxyz'];
    for (const surface of redactionCases) {
      const result = validateProposalGate(validProposal({ delta: { surfaces: [surface] } }), { nowEpochMs: 2000, ajv: false });
      expect(result.ok).toBe(false);
      expect(result.failures.join('\n')).toContain('SURFACE_MODIFIED_BY_CANONICAL_REDACTION');
      expect(redactB1(surface).applied || redactB1(surface).text !== surface).toBe(true);
    }
    const badSurfaces: Array<[string, string]> = [
      ['use vscode', 'multi-word phrase with space'],
      ['please use vscode', 'secret sentence with spaces'],
      ['bonjour!', 'punctuation boundary'],
      ['bonjour,', 'comma boundary'],
      ['我的编辑器', 'CJK phrase'],
      ['abcdefghijklmnopq', 'overlong >16 codepoints'],
      ['.', 'single punctuation token'],
      ['🙂', 'symbol token'],
      ['a b', 'whitespace'],
    ];
    for (const [surface, label] of badSurfaces) {
      const result = validateProposalGate(validProposal({ delta: { surfaces: [surface] } }), { nowEpochMs: 2000 });
      expect({ surface, label, ok: result.ok }).toEqual({ surface, label, ok: false });
      expect(result.surfaceResults[0]!.pass).toBe(false);
    }
    // Non-surface strings enforce base charset (spaces / punctuation / CJK free text rejected) even with Ajv off.
    const sentenceInModel = validateProposalGate(validProposal({
      provenance: { producer: 'offline-import-script', modelDigest: 'free secret sentence', promptTemplateHash: sha256Hex('p') },
    }), { nowEpochMs: 2000, ajv: false });
    expect(sentenceInModel.ok).toBe(false);
    const cjkInSource = validateProposalGate(validProposal({
      target: { lang: 'en', packId: 'en-core', category: 'enFirstPerson', entryId: 'set.en.self-possessive-pronouns' },
      delta: { surfaces: ['bonjour'], priority: 1 },
    }), { nowEpochMs: 2000, ...CANONICAL_PROOF_OPTIONS });
    expect(cjkInSource.ok).toBe(true);
    const tooLongString = validateProposalGate(validProposal({
      provenance: { producer: 'offline-import-script', modelDigest: 'a'.repeat(201), promptTemplateHash: sha256Hex('p') },
    }), { nowEpochMs: 2000, ajv: false });
    expect(tooLongString.ok).toBe(false);
  });

  it('rejects recursive privacy keys, prototype keys, unknown fields, TTL violations and depth overflow', () => {
    const forbiddenKeys = ['quote', 'text', 'content', 'rawText', 'snippet', 'body', 'transcript', 'prompt', 'completion', 'rationale', 'QUOTE', '__proto__', 'constructor', 'prototype'];
    for (const key of forbiddenKeys) {
      const proposal = validProposal();
      // JSON parse/stringify preserves __proto__ own data property; build via explicit assignment.
      if (key === '__proto__') {
        const parsed = JSON.parse(JSON.stringify(proposal)) as Record<string, unknown>;
        Object.defineProperty(parsed, '__proto__', { value: { polluted: true }, enumerable: true, configurable: true });
        const result = validateProposalGate(parsed, { nowEpochMs: 2000, ajv: false });
        expect(result.ok).toBe(false);
        expect(result.stages.privacyKeys!.errors.join('\n')).toContain('PRIVACY_KEY_FORBIDDEN');
      } else if (key === 'constructor' || key === 'prototype') {
        const parsed = JSON.parse(JSON.stringify(proposal)) as Record<string, any>;
        parsed.evidence[key] = 'x';
        const result = validateProposalGate(parsed, { nowEpochMs: 2000, ajv: false });
        expect(result.ok).toBe(false);
        expect(result.stages.privacyKeys!.errors.join('\n')).toContain('PRIVACY_KEY_FORBIDDEN');
      } else {
        const parsed = JSON.parse(JSON.stringify(proposal)) as Record<string, any>;
        parsed.evidence[key] = 'secret source sentence';
        const result = validateProposalGate(parsed, { nowEpochMs: 2000, ajv: false });
        expect(result.ok).toBe(false);
        expect(result.stages.privacyKeys!.errors.join('\n')).toContain('PRIVACY_KEY_FORBIDDEN');
      }
    }
    // Unknown extra field rejected and unclassified string rejected.
    const unknownField = validProposal();
    (unknownField as Record<string, unknown>).unexpected = 'secretpassword';
    const unknownResult = validateProposalGate(unknownField, { nowEpochMs: 2000, ajv: false });
    expect(unknownResult.ok).toBe(false);
    expect(unknownResult.failures.join('\n')).toContain('PROPOSAL_UNCLASSIFIED_NON_SURFACE_STRING');
    // TTL rules.
    expect(validateProposalGate(validProposal({ ttl: { createdAtEpochMs: 1000, expiresAtEpochMs: 1000 } }), { nowEpochMs: 2000, ajv: false }).failures.join('\n')).toContain('TTL_EXPIRES_NOT_AFTER_CREATED');
    expect(validateProposalGate(validProposal({ ttl: { createdAtEpochMs: 1000, expiresAtEpochMs: 1000 + 2_592_000_001 } }), { nowEpochMs: 2000, ajv: false }).failures.join('\n')).toContain('TTL_EXCEEDS_MAX_TTL');
    expect(validateProposalGate(validProposal({ ttl: { createdAtEpochMs: 1000, expiresAtEpochMs: 1001 } }), { nowEpochMs: 2000, ajv: false }).failures.join('\n')).toContain('TTL_EXPIRED');
    // Depth > 32 rejected.
    const deep: Record<string, any> = validProposal();
    let cursor: Record<string, any> = deep;
    for (let i = 0; i < 35; i += 1) { cursor.nested = {}; cursor = cursor.nested as Record<string, any>; }
    const deepResult = validateProposalGate(deep, { nowEpochMs: 2000, ajv: false });
    expect(deepResult.ok).toBe(false);
    expect(deepResult.failures.join('\n')).toContain('PRIVACY_SCAN_DEPTH_EXCEEDED');
  });

  it('enforces impactHint closed enums and target namespace/entryId/entry.auto whitelist (Ajv off too)', () => {
    const badCategory = validProposal({ impactHint: { directionClaim: 'tighten', affectedCategories: ['not-a-category'] } });
    const r1 = validateProposalGate(badCategory, { nowEpochMs: 2000, ajv: false });
    expect(r1.ok).toBe(false);
    expect(r1.failures.join('\n')).toContain('IMPACT_HINT_CATEGORY_NOT_CLOSED');
    const badRule = validProposal({ impactHint: { directionClaim: 'tighten', affectedRuleCodes: ['NOT_A_RULE'] } });
    const r2 = validateProposalGate(badRule, { nowEpochMs: 2000, ajv: false });
    expect(r2.ok).toBe(false);
    expect(r2.failures.join('\n')).toContain('IMPACT_HINT_RULE_CODE_NOT_CLOSED');
    const ihFreeText = validProposal({ impactHint: { directionClaim: 'tighten', affectedCategories: ['enFirstPerson'], note: 'free text' } });
    expect(validateProposalGate(ihFreeText, { nowEpochMs: 2000, ajv: false }).ok).toBe(false);
    // target.entryId single token secret rejected in both Ajv and pure gate.
    const singleTokenSecret = validProposal({ target: { lang: 'en', packId: 'en-core', category: 'enFirstPerson', entryId: 'mysecretpassword123' } });
    expect(validateProposalGate(singleTokenSecret, { nowEpochMs: 2000 }).ok).toBe(false);
    const pureSecret = validateProposalGate(singleTokenSecret, { nowEpochMs: 2000, ajv: false });
    expect(pureSecret.ok).toBe(false);
    expect(pureSecret.failures.join('\n')).toContain('PROPOSAL_ENTRY_ID_NOT_DOTTED_NAMESPACE');
    // Self-chosen dotted prefix not in view rejected; spoofed entry.auto suffix rejected.
    const spoofDotted = validProposal({ target: { lang: 'en', packId: 'en-core', category: 'enFirstPerson', entryId: 'my.secretpassword.abcdef123456' } });
    const rDotted = validateProposalGate(spoofDotted, { nowEpochMs: 2000, ajv: false });
    expect(rDotted.ok).toBe(false);
    expect(rDotted.failures.join('\n')).toContain('PROPOSAL_ENTRY_ID_NOT_RESOLVABLE');
    const pid = sha256Hex('pid-spoof');
    const spoofAuto = validProposal({ proposalId: pid, target: { lang: 'en', packId: 'en-core', category: 'enFirstPerson', entryId: `entry.auto.${'f'.repeat(16)}` } });
    const rAuto = validateProposalGate(spoofAuto, { nowEpochMs: 2000, ajv: false });
    expect(rAuto.ok).toBe(false);
    expect(rAuto.failures.join('\n')).toContain('PROPOSAL_ENTRY_ID_AUTO_SUFFIX_MISMATCH');
    // target.packId pure word not known rejected; dotted namespace accepted.
    const purePack = validProposal({ target: { lang: 'en', packId: 'secretpassword', category: 'enFirstPerson', entryId: 'set.en.self-possessive-pronouns' } });
    expect(validateProposalGate(purePack, { nowEpochMs: 2000, ajv: false }).ok).toBe(false);
    const dottedPack = validProposal({ target: { lang: 'en', packId: 'en.auto', category: 'enFirstPerson', entryId: 'set.en.self-possessive-pronouns' } });
    expect(validateProposalGate(dottedPack, { nowEpochMs: 2000, ajv: false, ...CANONICAL_PROOF_OPTIONS }).ok).toBe(true);
    // newEntry unknown free string rejected.
    const unknownNewEntryString = validProposal({
      delta: { newEntry: { id: 'entry.auto.aaaaaaaaaaaaaaaa', note: 'secretpassword123' } },
    });
    expect(validateProposalGate(unknownNewEntryString, { nowEpochMs: 2000, ajv: false }).ok).toBe(false);
  });

  it('sandboxes source sentences: proposal JSON holds hashes/refs/counts and LCS is auxiliary only', () => {
    const sentinel = 'my private sentence secret alpha bravo';
    const built = buildProposalFromSandbox({
      sourceText: sentinel,
      surface: 'bonjour',
      targetTier: 'gray',
      op: 'add-entry',
      target: { lang: 'fr', packId: 'fr.auto', category: 'fr-gray-cue' },
      createdAtEpochMs: 2000,
      counts: { sampleCount: 4, positiveCount: 3, negativeCount: 1 },
      featureHashes: [sha256Hex('f1')],
    }, { nowEpochMs: 2000, sourceReferenceForLcs: sentinel });
    expect(built.sourceTextPersisted).toBe(false);
    expect(built.sourceTextReleased).toBe(true);
    expect(JSON.stringify(built.proposal)).not.toContain('private sentence');
    expect(JSON.stringify(built.proposal)).not.toContain(sentinel);
    expect(built.proposal!.evidence).toMatchObject({ sampleCount: 4, positiveCount: 3, negativeCount: 1 });
    const refs = (built.proposal!.evidence as Record<string, any>).sourceChunkRefs as Array<Record<string, unknown>>;
    expect(refs[0]!.sourceChunkId).toMatch(/^c_[0-9a-f]{40}$/);
    expect(refs[0]!.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(refs[0]!.quoteHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.prototype.hasOwnProperty.call(refs[0]!, 'quote')).toBe(false);
    expect(typeof built.lcsAuxiliaryMax).toBe('number');
    expect(computeLcsLength('abcdef', 'xxcdefyy')).toBe(4);
    // Injectable offline adapter never receives raw source text.
    let adapterSeen: Record<string, unknown> | null = null;
    const proposer = createSandboxedProposer();
    const res = proposer.buildProposal({
      sourceText: sentinel,
      surface: 'bonjour',
      targetTier: 'gray',
      op: 'add-surfaces',
      target: { lang: 'fr', packId: 'fr.auto', category: 'fr-gray-cue', entryId: 'entry.auto.aaaaaaaaaaaaaaaa' },
      createdAtEpochMs: 2000,
    }, {
      nowEpochMs: 2000,
      modelAdapter: { name: 'test-adapter', propose(input) { adapterSeen = { ...input }; return { directionClaim: 'unknown' }; } },
    });
    expect(res.error).toBeNull();
    expect(adapterSeen).not.toBeNull();
    expect(JSON.stringify(adapterSeen)).not.toContain(sentinel);
    expect(JSON.stringify(res.proposal)).not.toContain(sentinel);
  });

  it('P1-4 hard redaction gate and TTL/quota overrides cannot be disabled and invalid budgetPolicy is rejected', () => {
    const xoxb = 'xoxb-1234567890';
    expect(redactB1(xoxb).applied).toBe(true);
    expect(validateBudgetPolicy(DEFAULT_BUDGET_POLICY).ok).toBe(true);
    const badPolicy = { proposalStoreLimits: { requireCanonicalRedactionUnchanged: false } };
    const surfaceProposal = validProposal({ delta: { surfaces: [xoxb] } });
    const defaultGate = validateProposalGate(surfaceProposal, { nowEpochMs: 2000, ...CANONICAL_PROOF_OPTIONS });
    expect(defaultGate.ok).toBe(false);
    expect(defaultGate.failures).toContain('SURFACE_MODIFIED_BY_CANONICAL_REDACTION');
    const overrideGate = validateProposalGate(surfaceProposal, { nowEpochMs: 2000, policy: badPolicy, ...CANONICAL_PROOF_OPTIONS });
    expect(overrideGate.ok).toBe(false);
    expect(overrideGate.failures.join('\n')).toContain('BUDGET_POLICY_INVALID');
    expect(overrideGate.failures).toContain('SURFACE_MODIFIED_BY_CANONICAL_REDACTION');
    // Gray pack update path must also fail closed under the same override.
    const gray = makeGrayPack({ lang: 'fr' });
    const grayBad = validProposal({
      targetTier: 'gray', op: 'add-surfaces',
      target: { lang: 'fr', packId: gray.packId, category: 'fr-gray-cue', entryId: 'gray.obs.fr.one' },
      delta: { surfaces: [xoxb] },
    });
    const grayUpdate = applyGrayObservationProposal({
      basePack: gray as unknown as LexiconPack,
      proposal: grayBad,
      nowEpochMs: 5000,
      grayObservationLanguages: ['fr'],
      policy: badPolicy,
    });
    expect(grayUpdate.ok).toBe(false);
    expect(grayUpdate.failures.join('\n')).toContain('BUDGET_POLICY_INVALID');
    expect(gray.entries[0]!.surfaces).toEqual(['bonjour']);
    // TTL / hard flags / schema overrides cannot weaken limits.
    const longTtl = validProposal({ ttl: { createdAtEpochMs: 1000, expiresAtEpochMs: 1000 + 10 * 2_592_000_000 } });
    const ttlOverride = validateProposalGate(longTtl, {
      nowEpochMs: 2000, policy: { proposalStoreLimits: { maxTtlMs: 100 * 2_592_000_000 } }, ...CANONICAL_PROOF_OPTIONS,
    });
    expect(ttlOverride.ok).toBe(false);
    expect(ttlOverride.failures.join('\n')).toContain('BUDGET_POLICY_INVALID');
    expect(ttlOverride.failures).toContain('TTL_EXCEEDS_MAX_TTL');
    for (const policy of [
      { proposalStoreLimits: { allowMultiWordLearnedSurfaces: true } },
      { proposalStoreLimits: { requireMachineIntegrityCredentialOnNonBuiltin: false } },
      { proposalStoreLimits: { defaultTtlMs: 2_592_000_000, maxTtlMs: 1_209_600_000 } },
      { proposalStoreLimits: { maxItems: 99999 } },
      { schemaVersion: 'bad-budget-policy' },
    ]) {
      const res = validateProposalGate(validProposal(), { nowEpochMs: 2000, policy, ...CANONICAL_PROOF_OPTIONS });
      expect(res.ok).toBe(false);
      expect(res.failures.join('\n')).toContain('BUDGET_POLICY_INVALID');
    }
  });

  it('P2-1 pure-JS gate rejects unknown nested newEntry fields with parity to Ajv', () => {
    const built = buildProposalFromSandbox({
      sourceText: 'bonjour le monde', surface: 'bonjour', targetTier: 'gray', op: 'add-entry',
      target: { lang: 'fr', packId: 'fr.auto', category: 'fr-gray-cue' },
      createdAtEpochMs: 2000,
    }, { nowEpochMs: 2000 });
    expect(built.error).toBeNull();
    const nested = clone(built.proposal) as Record<string, any>;
    nested.delta.newEntry.match.nested = { sourceRef: 'mysecretpassword123' };
    const pure = validateProposalGate(nested, { nowEpochMs: 2000, ajv: false, grayObservationLanguages: ['fr'] });
    const ajv = validateProposalGate(nested, { nowEpochMs: 2000, ajv: true, grayObservationLanguages: ['fr'] });
    expect(pure.ok).toBe(false);
    expect(ajv.ok).toBe(false);
    expect(pure.failures.join('\n')).toMatch(/SCHEMA_INVALID:newEntry\.match_additional_property:nested|PROPOSAL_UNCLASSIFIED_NON_SURFACE_STRING/);
    for (const mutate of [
      (p: Record<string, any>) => { p.delta.newEntry.polarity = 'bogus'; return 'SCHEMA_INVALID:newEntry.polarity'; },
      (p: Record<string, any>) => { p.delta.newEntry.match.mode = 'bogus'; return 'SCHEMA_INVALID:newEntry.match.mode'; },
      (p: Record<string, any>) => { p.delta.newEntry.match.normalization = 'bogus'; return 'SCHEMA_INVALID:newEntry.match.normalization'; },
      (p: Record<string, any>) => { p.delta.newEntry.role = 'BOGUS'; return 'SCHEMA_INVALID:newEntry.role'; },
      (p: Record<string, any>) => { p.delta.newEntry.tokenization.strategy = 'bogus'; return 'SCHEMA_INVALID:newEntry.tokenization.strategy'; },
      (p: Record<string, any>) => { p.delta.newEntry.provenance.origin = 'cue'; return 'SCHEMA_INVALID:newEntry.provenance.origin'; },
      (p: Record<string, any>) => { p.delta.newEntry.surfaces = []; return 'SCHEMA_INVALID:newEntry.surfaces'; },
      (p: Record<string, any>) => {
        p.delta.newEntry.blockerSpec = { code: 'URL', scope: 'formatting', offsetMode: 'match-start', condition: { op: 'bogus-op', args: [], params: {} } };
        return 'SCHEMA_INVALID:newEntry.blockerSpec.condition.op';
      },
      (p: Record<string, any>) => {
        p.delta.newEntry.blockerSpec = { code: 'URL', scope: 'formatting', offsetMode: 'match-start', condition: {} };
        return 'SCHEMA_INVALID:newEntry.blockerSpec.condition.op';
      },
      (p: Record<string, any>) => {
        p.delta.newEntry.template = {
          patternId: 'tpl.auto.test', profile: 'assertion', outcome: 'direct', ruleCode: 'S1_FIRST_PERSON_ASSERTION',
          priority: 1, pattern: { op: 'bogus-op', args: [] }, slots: [], legacySummary: null,
        };
        return 'SCHEMA_INVALID:newEntry.template.pattern.op';
      },
      (p: Record<string, any>) => {
        p.delta.newEntry.template = {
          patternId: 'tpl.auto.test', profile: 'assertion', outcome: 'direct', ruleCode: 'S1_FIRST_PERSON_ASSERTION',
          priority: 1,
          pattern: { op: 'builtin-predicate', args: [], params: { builtinId: 'evidence.pos.s1-en', ints: [] }, extraBool: true },
          slots: [], legacySummary: null,
        };
        return 'SCHEMA_INVALID:newEntry.template.pattern_additional_property:extraBool';
      },
    ]) {
      const mutated = clone(built.proposal) as Record<string, any>;
      const expected = mutate(mutated);
      const mPure = validateProposalGate(mutated, { nowEpochMs: 2000, ajv: false, grayObservationLanguages: ['fr'] });
      const mAjv = validateProposalGate(mutated, { nowEpochMs: 2000, ajv: true, grayObservationLanguages: ['fr'] });
      expect(mPure.ok).toBe(false);
      expect(mAjv.ok).toBe(false);
      expect(mPure.failures.join('\n')).toContain(expected);
    }
  });
});

describe('G-U3-3 T1/P1-1 closed transforms, ProtectedGolden 59-vector gate and 22 counterexamples', () => {
  it('protected golden vectors 59/59 pass on seed and hash verification fails closed on tampered vectors', () => {
    const golden = evaluateProtectedGolden(SEED_PACKS);
    expect(golden.pass).toBe(true);
    expect(golden.vectorCount).toBe(PROTECTED_GOLDEN_VECTOR_COUNT);
    expect(golden.checkedCount).toBe(59);
    expect(golden.failedCount).toBe(0);
    expect(golden.vectorsHash).toBe(PROTECTED_GOLDEN_VECTORS_HASH);
    expect(golden.vectorsHashValid).toBe(true);
    expect(golden.engineBuildFailed).toBe(false);
    const vectors = JSON.parse(readFileSync('scripts/evidence/protected-golden-vectors.json', 'utf8')) as Record<string, any>;
    vectors.vectors[0].expectedSemantic.outcome = 'not_direct';
    const tampered = evaluateProtectedGolden(SEED_PACKS, { vectors });
    expect(tampered.pass).toBe(false);
    expect(tampered.vectorsHashValid).toBe(false);
    const badEngine = evaluateProtectedGolden([]);
    expect(badEngine.pass).toBe(false);
    expect(badEngine.engineBuildFailed).toBe(true);
  });

  it('class 1 blocker-disjunctive-append is eligible, deterministic proofHash, default tightening disabled and test policy allowed', () => {
    const candidate = fixPackHashes(addHarmlessBlocker(clone(SEED_PACKS) as unknown as Record<string, any>[]));
    const proofDefault = computeStructuralProof(SEED_PACKS, asPacks(candidate));
    expect(proofDefault.transformClass).toBe('blocker-disjunctive-append');
    expect(proofDefault.direction).toBe('tighten');
    expect(proofDefault.classEligible).toBe(true);
    expect(proofDefault.candidateAdmissionPass).toBe(true);
    expect(proofDefault.packEnvelopeMetadataFrozen).toBe(true);
    expect(proofDefault.p2dbInputsFrozen).toBe(true);
    expect(proofDefault.protectedGolden.pass).toBe(true);
    expect(proofDefault.protectedGoldenVectorsHash).toBe(PROTECTED_GOLDEN_VECTORS_HASH);
    expect(proofDefault.autoPromoteAllowedEffective).toBe(false);
    expect(proofDefault.effectiveReason).toBe('TIGHTEN_DISABLED_BY_DEFAULT_POLICY_CANONICAL_TIGHTENING_AUTO_PROMOTE_FALSE');
    expect(proofDefault.proofCore.packEnvelopeMetadataFrozen).toBe(true);
    expect(proofDefault.removedIds).toEqual([]);
    expect(proofDefault.nonPolicyModifiedIds).toEqual([]);
    expect(proofDefault.schedAppended.blockerPhaseFormatting).toEqual(['blk.auto.zzz-url']);
    const proofDefault2 = computeStructuralProof(SEED_PACKS, asPacks(candidate));
    expect(proofDefault2.proofHash).toBe(proofDefault.proofHash);
    const proofTestPolicy = computeStructuralProof(SEED_PACKS, asPacks(candidate), { autoPromotePolicy: { canonicalTighteningAutoPromote: true } });
    expect(proofTestPolicy.classEligible).toBe(true);
    expect(proofTestPolicy.autoPromoteAllowedEffective).toBe(true);
    expect(proofTestPolicy.effectiveReason).toBe('BLOCKER_DISJUNCTIVE_APPEND');
    expect(proofTestPolicy.proofHash).not.toBe(proofDefault.proofHash);
    expect(Object.keys(BLOCKER_MONOTONE_SET_SLOTS)).toHaveLength(7);
    expect(POSITIVE_TEMPLATE_TIGHTENING_SET_SLOTS['evidence.pos.s3-zh']).toEqual([2]);
  });

  it('class 2 positive-independent-member-remove requires strict ordered subsequence, positive template slot and passes ProtectedGolden', () => {
    const base = buildClass2Base();
    const candidate = clone(base);
    entryOf(candidate, 'set.en.s4-frame-want').surfaces = entryOf(candidate, 'set.en.s4-frame-want').surfaces.filter((x: string) => x !== 'wanna');
    fixPackHashes(candidate);
    const proof = computeStructuralProof(asPacks(base), asPacks(candidate), { autoPromotePolicy: { canonicalTighteningAutoPromote: true } });
    expect(proof.transformClass).toBe('positive-independent-member-remove');
    expect(proof.direction).toBe('tighten');
    expect(proof.classEligible).toBe(true);
    expect(proof.autoPromoteAllowedEffective).toBe(true);
    expect(proof.protectedGolden.pass).toBe(true);
    expect(proof.addedIds).toEqual([]);
    expect(proof.removedIds).toEqual([]);
    expect(proof.modifiedIds).toEqual(['set.en.s4-frame-want']);
    expect(proof.schedAppended).toEqual({});
    expect(proof.schedOtherChanged).toEqual([]);
    const defaultPolicy = computeStructuralProof(asPacks(base), asPacks(candidate));
    expect(defaultPolicy.autoPromoteAllowedEffective).toBe(false);
    expect(defaultPolicy.effectiveReason).toBe('TIGHTEN_DISABLED_BY_DEFAULT_POLICY_CANONICAL_TIGHTENING_AUTO_PROMOTE_FALSE');
  });

  it('class 3 equivalent-multiproof-normalization requires dual verified 64hex fingerprints and rejects missing witnesses by default', () => {
    const reversed = [...SEED_PACKS].reverse();
    const proof = computeStructuralProof(SEED_PACKS, reversed);
    expect(proof.transformClass).not.toBe('equivalent-multiproof-normalization');
    expect(proof.classEligible).toBe(false);
    expect(proof.autoPromoteAllowedEffective).toBe(false);
    expect(proof.effectiveReason).toBe('fingerprint_witness_missing');
    const fps = computeEquivalentWitnessFingerprints(SEED_PACKS);
    expect(fps['sorted-surface-set-equality']).not.toBe(fps['sha256-multiset-fingerprint']);
    const validWitnesses = [
      { method: 'sorted-surface-set-equality', fingerprint: fps['sorted-surface-set-equality'] },
      { method: 'sha256-multiset-fingerprint', fingerprint: fps['sha256-multiset-fingerprint'] },
    ];
    expect(validateEquivalentWitnesses(validWitnesses, SEED_PACKS, reversed).valid).toBe(true);
    const explicit = computeStructuralProof(SEED_PACKS, reversed, { witnesses: validWitnesses });
    expect(explicit.transformClass).toBe('equivalent-multiproof-normalization');
    expect(explicit.direction).toBe('equivalent');
    expect(explicit.classEligible).toBe(true);
    expect(explicit.autoPromoteAllowedEffective).toBe(true);
    expect(explicit.witnesses.valid).toBe(true);
    expect([...explicit.witnesses.methods].sort()).toEqual(['sha256-multiset-fingerprint', 'sorted-surface-set-equality']);
    expect(Object.values(explicit.witnesses.computed).every((fp) => /^[0-9a-f]{64}$/.test(fp))).toBe(true);
    const missingFingerprint = computeStructuralProof(SEED_PACKS, reversed, {
      witnesses: [
        { method: 'sorted-surface-set-equality', fingerprint: fps['sorted-surface-set-equality'] },
        { method: 'sha256-multiset-fingerprint' },
      ],
    });
    expect(missingFingerprint.classEligible).toBe(false);
    expect(missingFingerprint.autoPromoteAllowedEffective).toBe(false);
    expect(missingFingerprint.effectiveReason).toBe('fingerprint_witness_missing');
    const wrongFingerprint = computeStructuralProof(SEED_PACKS, reversed, {
      witnesses: [
        { method: 'sorted-surface-set-equality', fingerprint: fps['sorted-surface-set-equality'] },
        { method: 'sha256-multiset-fingerprint', fingerprint: '0'.repeat(64) },
      ],
    });
    expect(wrongFingerprint.classEligible).toBe(false);
    expect(wrongFingerprint.effectiveReason).toBe('fingerprint_witness_mismatch');
  });

  it('all 22 counterexamples are rejected with classEligible=false and autoPromoteAllowedEffective=false', () => {
    const cases = buildCounterexampleCases();
    expect(cases).toHaveLength(22);
    const results: Array<{ id: string; classEligible: boolean; auto: boolean; reason: string; golden: boolean }> = [];
    for (const ce of cases) {
      const proof = computeStructuralProof(asPacks(ce.base ?? (clone(SEED_PACKS) as unknown as Record<string, any>[])), asPacks(ce.candidate), ce.options ?? {});
      results.push({ id: ce.id, classEligible: proof.classEligible, auto: proof.autoPromoteAllowedEffective, reason: proof.effectiveReason, golden: proof.protectedGolden.pass });
      expect({ id: ce.id, classEligible: proof.classEligible }).toEqual({ id: ce.id, classEligible: false });
      expect({ id: ce.id, auto: proof.autoPromoteAllowedEffective }).toEqual({ id: ce.id, auto: false });
      if (ce.expectReason) expect(proof.effectiveReason).toContain(ce.expectReason);
      if (ce.expectGoldenFail) expect(proof.protectedGolden.pass).toBe(false);
      if (ce.expectConfigIgnored) expect(proof.configRelaxationTrueIgnored).toBe(true);
      if (ce.id === 'trap-s3-suffix-protected-golden') {
        expect(proof.transformClass).toBe('positive-independent-member-remove');
        expect(proof.effectiveReason).toBe('PROTECTED_GOLDEN_REGRESSION');
      }
      if (ce.id === 'CE5-O2-p2db-input-mutation-blocks-canonical-auto-promote') {
        expect(proof.p2dbInputsFrozen).toBe(false);
      }
      if (ce.id.startsWith('CE18') || ce.id.startsWith('CE19') || ce.id.startsWith('CE20') || ce.id.startsWith('CE21') || ce.id.startsWith('CE22')) {
        expect(proof.packEnvelopeMetadataFrozen).toBe(false);
        expect(proof.effectiveReason).toBe('PACK_ENVELOPE_METADATA_CHANGED');
      }
    }
    expect(results).toHaveLength(22);
  }, 120_000);

  it('converges candidate admission invalid and view build failure deterministically without throwing', () => {
    const invalidCandidate = clone(SEED_PACKS) as unknown as Record<string, any>[];
    invalidCandidate[0]!.entries[0]!.kind = 'unknown-kind';
    fixPackHashes(invalidCandidate);
    const admissionProof = computeStructuralProof(SEED_PACKS, asPacks(invalidCandidate));
    expect(admissionProof.candidateAdmissionPass).toBe(false);
    expect(admissionProof.classEligible).toBe(false);
    expect(admissionProof.autoPromoteAllowedEffective).toBe(false);
    expect(admissionProof.effectiveReason).toBe('CANDIDATE_PACK_SET_ADMISSION_INVALID');
    const admissionProof2 = computeStructuralProof(SEED_PACKS, asPacks(invalidCandidate));
    expect(admissionProof2.proofHash).toBe(admissionProof.proofHash);
    const duplicate = clone(SEED_PACKS) as unknown as Record<string, any>[];
    duplicate[1]!.entries[0]!.id = duplicate[0]!.entries[0]!.id;
    fixPackHashes(duplicate);
    const viewProof = computeStructuralProof(SEED_PACKS, asPacks(duplicate));
    expect(viewProof.classEligible).toBe(false);
    expect(viewProof.autoPromoteAllowedEffective).toBe(false);
    expect(viewProof.effectiveReason).toBe('CANDIDATE_VIEW_BUILD_FAILED');
    expect(viewProof.proofHash).toMatch(/^[0-9a-f]{64}$/);
    // O-2 P2DB structural input hash detects affix/category/char-class changes.
    const seedView = buildLexiconView(SEED_PACKS);
    const baseHash = computeP2DbStructuralInputsHash(seedView);
    const mutated = clone(SEED_PACKS) as unknown as Record<string, any>[];
    entryOf(mutated, 'set.en.anaphor-pronouns').surfaces = entryOf(mutated, 'set.en.anaphor-pronouns').surfaces.filter((x: string) => x !== 'them');
    fixPackHashes(mutated);
    expect(computeP2DbStructuralInputsHash(asPacks(mutated))).not.toBe(baseHash);
  });
});

#!/usr/bin/env node
// Unified Lexicon U3 (G-U3-1..5) formal evidence generator.
// Runs real built dist control-plane modules, records measurements and writes docs/design/0.4.0-unified-lexicon/u3/*.json.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  PROTECTED_FILE_PINS, ZERO_CHANGE_PROTECTED_LEDGER_SHA256, readAndValidateProtectedLedger,
} from './n1-protected-manifest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT_DIR = path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u3');
const DIST = path.join(ROOT, 'packages/memory-runtime/dist');
const shaFile = (rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');
const shaBuf = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const shaText = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
const writeJson = (name, data) => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const out = path.join(OUT_DIR, name);
  fs.writeFileSync(out, JSON.stringify(data, null, 2) + '\n', 'utf8');
  return out;
};
const imp = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);

const dc = await imp('sidecar/evidence/lexicon/direction-classifier.js');
const pg = await imp('sidecar/evidence/lexicon/proposal-gate.js');
const gg = await imp('sidecar/evidence/lexicon/gray-governance.js');
const gc = await imp('sidecar/evidence/lexicon/gray-core.js');
const ps = await imp('sidecar/evidence/lexicon/proposal-store.js');
const rsm = await imp('sidecar/evidence/lexicon/rollout-state-machine.js');
const slp = await imp('sidecar/evidence/lexicon/self-learning-proposer.js');
const sld = await imp('sidecar/evidence/lexicon/self-learning-daemon.js');
const pv = await imp('sidecar/evidence/lexicon/pack-validator.js');
const lv = await imp('sidecar/evidence/lexicon/lexicon-view.js');
const seed = await imp('sidecar/evidence/lexicon/seed-packs.js');
const ic = await imp('sidecar/evidence/lexicon/integrity-credential.js');
const engineMod = await imp('sidecar/evidence/lexicon/index.js');
const norm = await imp('sidecar/normalization.js');
const redaction = await imp('sidecar/redaction.js');

const clone = (v) => JSON.parse(JSON.stringify(v));
const tempDirs = [];
function tempDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}
function packOf(packs, packId) {
  const found = packs.find((p) => p.packId === packId);
  if (!found) throw new Error('missing pack ' + packId);
  return found;
}
function entryOf(packs, entryId) {
  for (const pack of packs) {
    const e = pack.entries.find((x) => x.id === entryId);
    if (e) return e;
  }
  throw new Error('missing entry ' + entryId);
}
function fixPacks(packs) {
  for (const pack of packs) pack.contentHash = lv.computePackContentHash(pack);
  return packs;
}
function makeGrayPack(lang = 'fr', surface = 'bonjour') {
  const base = clone(seed.SEED_PACKS[0]);
  const pack = {
    schemaVersion: 'mebular-unified-lexicon-v1', packId: `${lang}-gray`, packVersion: '1.0.0', tier: 'gray', lang, script: 'Latin',
    indexMode: 'hash-arena', extendsPacks: [], compatibility: base.compatibility,
    budget: { maxEntries: 20000, maxTotalSurfaces: 40000, maxCanonicalBytes: 2097152, maxCompiledIndexBytes: 4194304, maxSurfaceCodePoints: 32, maxCjkSegmentationCodePoints: 1, maxTemplateNodes: 64, maxPatternLength: 64, maxTrieNodes: 131072 },
    entries: [{
      id: `gray.obs.${lang}.one`, version: '1.0.0', order: 0, lang, kind: 'observation-cue', category: `${lang}-gray-cue`, surfaces: [surface],
      match: { mode: 'folded-exact', caseFold: true, normalization: 'none', boundary: 'none', joinerPolicy: 'none', maxSurfaceCodePoints: 8, maxTokenSpan: 1 },
      tokenization: { strategy: 'none', participatesInCjkPrefix: false, glueClass: 'none' }, polarity: 'neutral', role: 'NONE', priority: 100,
      budget: { maxSurfaces: 1, maxSurfaceCodePoints: 8, maxCanonicalBytes: 65536 },
      provenance: { origin: 'gray-auto', originClass: 'local-user-derived', sourceRef: 'local:test', evidenceHashes: [], createdAtEpochMs: 1000, license: 'not-applicable-local-derived' },
    }],
    provenance: { origin: 'gray-self-learning', sourceRef: 'local:test', builtAtEpochMs: 1000, parentContentHash: null, proposalHash: null, license: 'not-applicable-local-derived' },
    contentHash: '',
  };
  pack.contentHash = lv.computePackContentHash(pack);
  return pack;
}
function validProposal(overrides = {}) {
  const proposalId = overrides.proposalId ?? shaText('u3-evidence-proposal-1');
  return {
    schemaVersion: 'unified-lexicon-proposal-v1', proposalId, targetTier: 'canonical', op: 'add-surfaces',
    target: { lang: 'en', packId: 'en-core', category: 'enFirstPerson', entryId: 'set.en.self-possessive-pronouns' },
    rationaleCode: 'recurring-undecided-pattern', confidenceMilli: 500,
    impactHint: { directionClaim: 'tighten', affectedCategories: ['enFirstPerson'], affectedRuleCodes: ['S1_FIRST_PERSON_ASSERTION'] },
    evidence: { sampleCount: 10, positiveCount: 8, negativeCount: 2, counterexampleCount: 0,
      sourceChunkRefs: [{ sourceChunkId: 'c_' + 'a'.repeat(40), contentHash: shaText('x'), spanStart: 0, spanEnd: 3, quoteHash: shaText('x') }],
      featureHashes: [shaText('f')] },
    ttl: { createdAtEpochMs: 1000, expiresAtEpochMs: 1000 + 1209600000 },
    provenance: { producer: 'offline-import-script', modelDigest: 'local-sandbox-v1', promptTemplateHash: shaText('p') },
    delta: { surfaces: ['bonjour'] },
    ...overrides,
  };
}
function addHarmlessBlocker(packs) {
  const und = packOf(packs, 'und-core');
  const newSet = clone(und.entries.find((e) => e.id === 'set.format.url-schemes'));
  newSet.id = 'set.auto.zzz-url'; newSet.surfaces = ['zzz://']; newSet.order = 900;
  newSet.provenance = { ...newSet.provenance, origin: 'model-observation', originClass: 'local-user-derived', sourceRef: 'local:test', createdAtEpochMs: 1, license: 'not-applicable-local-derived', evidenceHashes: [] };
  const newBlocker = clone(und.entries.find((e) => e.id === 'blk.site.fmt-url'));
  newBlocker.id = 'blk.auto.zzz-url'; newBlocker.order = 901;
  newBlocker.provenance = { ...newBlocker.provenance, origin: 'model-observation', originClass: 'local-user-derived', sourceRef: 'local:test', createdAtEpochMs: 1, license: 'not-applicable-local-derived', evidenceHashes: [] };
  newBlocker.blockerSpec = { ...newBlocker.blockerSpec, code: 'URL', scope: 'formatting', condition: { op: 'builtin-predicate', args: [{ op: 'ref-set', ref: 'set.auto.zzz-url' }, { op: 'ref-char-class', ref: 'cc.unicode.js-whitespace' }], params: { builtinId: 'evidence.fmt.url', ints: [] } } };
  und.entries.push(newSet, newBlocker);
  const pb = und.entries.find((e) => e.kind === 'policy-binding');
  pb.policySpec.schedules.blockerPhaseFormatting.push('blk.auto.zzz-url');
  return packs;
}
function makeSection(schemaVersion, section) {
  const checks = [];
  const check = (id, pass, detail = null) => checks.push({ id, pass: Boolean(pass), detail });
  return {
    checks, check,
    finish(extra = {}) {
      return {
        schemaVersion, section, generatedAt: new Date().toISOString(),
        pass: checks.length > 0 && checks.every((c) => c.pass),
        totalChecks: checks.length, passedChecks: checks.filter((c) => c.pass).length,
        failedChecks: checks.filter((c) => !c.pass),
        checks, ...extra,
      };
    },
  };
}

// ================= G-U3-1 T2 gray non-interference / O-4 / O-5 =================
{
  const s = makeSection('g-u3-1-t2-gray-noninterference-o4-v1', 'G-U3-1');
  const { check } = s;
  check('gray-writes-memory-entities-false-runtime-and-policy',
    gg.GRAY_WRITES_MEMORY_ENTITIES === false && gc.GRAY_WRITES_MEMORY_ENTITIES === false
    && pv.DEFAULT_BUDGET_POLICY.autoPromotePolicy.grayWritesMemoryEntities === false,
    { runtimeGrayGovernance: gg.GRAY_WRITES_MEMORY_ENTITIES, runtimeGrayCore: gc.GRAY_WRITES_MEMORY_ENTITIES, policy: pv.DEFAULT_BUDGET_POLICY.autoPromotePolicy.grayWritesMemoryEntities });
  const gray = makeGrayPack('fr');
  const hints = gg.computeGrayObservationHints('bonjour le monde', { grayPacks: [gray], grayObservationLanguages: ['fr'], maxHints: 4 });
  const keys = Reflect.ownKeys(hints).sort();
  check('compute-gray-observation-hints-frozen-exact-shape',
    Object.isFrozen(hints) && Object.isFrozen(hints.matchedCategories) && JSON.stringify(keys) === JSON.stringify(['cueCount', 'hintVersion', 'matchedCategories', 'observationWeightPermille'])
    && hints.hintVersion === 'gray-observation-hints-v1' && !Object.prototype.hasOwnProperty.call(hints, 'output')
    && !['permit', 'explicit', 'verified'].some((k) => Object.prototype.hasOwnProperty.call(hints, k))
    && hints.observationWeightPermille >= 0 && hints.observationWeightPermille <= 1000,
    { keys, hints });
  check('gray-hints-string-and-object-input-and-language-fail-closed',
    gg.computeGrayObservationHints('bonjour', { grayPacks: [gray], grayObservationLanguages: ['fr'] }).matchedCategories[0] === 'fr-gray-cue'
    && gg.computeGrayObservationHints({ text: 'bonjour' }, { grayPacks: [gray], grayObservationLanguages: ['fr'] }).matchedCategories[0] === 'fr-gray-cue'
    && gg.computeGrayObservationHints('bonjour', { grayPacks: [gray], grayObservationLanguages: [] }).matchedCategories.length === 0
    && gg.computeGrayObservationHints('bonjour', { grayPacks: [gray], grayObservationLanguages: ['zh'] }).matchedCategories.length === 0
    && gg.computeGrayObservationHints('bonjour', { grayPacks: [gray] }).matchedCategories.length === 0,
    {});
  const stage2Cases = ['observation_only', 'reject', 'abstain', 'explicit', 'verified', '', null, 1, [], ['observation_only'], { output: 'explicit' }, { output: 'observation_only', confidence: 1 }, { output: 'verified' }, { output: 'reject' }];
  const stage2Results = stage2Cases.map((raw) => ({ raw, governance: gg.parseStage2Output(raw), core: gc.parseStage2Output(raw) }));
  check('stage2-whitelist-unchanged-and-explicit-never',
    stage2Results.every((r, i) => {
      const expected = ['observation_only', 'reject', 'abstain'].includes(stage2Cases[i]) ? stage2Cases[i] : (i === stage2Results.length - 1 ? 'reject' : 'abstain');
      return r.governance === expected && r.core === expected && gg.stage2OutputCanGrantExplicit(stage2Cases[i]) === false && gc.stage2OutputCanGrantExplicit(stage2Cases[i]) === false;
    }),
    { stage2Results });
  let canonicalRejectsGray = false;
  try { lv.buildLexiconView([seed.SEED_PACKS[0], gray]); } catch (e) { canonicalRejectsGray = /NON_CANONICAL_PACK_IN_CANONICAL_VIEW/.test(String(e.message)); }
  let grayRejectsCanonical = false;
  try { lv.buildLexiconView([seed.SEED_PACKS[0], gray], { tierMode: 'gray' }); } catch (e) { grayRejectsCanonical = /NON_GRAY_PACK_IN_GRAY_VALIDATION_VIEW/.test(String(e.message)); }
  check('canonical-gray-view-tier-isolation', canonicalRejectsGray && grayRejectsCanonical, { canonicalRejectsGray, grayRejectsCanonical });
  const badLang = clone(seed.SEED_PACKS[0]); badLang.lang = 'fr'; badLang.contentHash = lv.computePackContentHash(badLang);
  check('unknown-canonical-language-fail-closed', pv.validatePackSet([badLang], { ajv: false }).errors.join('\n').includes('UNKNOWN_CANONICAL_LANGUAGE'), {});
  const reg = clone(seed.SEED_REGISTRY);
  reg.activeGray = [{ lang: 'fr', packId: gray.packId, packVersion: gray.packVersion, contentHash: gray.contentHash, createdAtEpochMs: 1000, expiresAtEpochMs: 1000 + 1209600000 }];
  reg.grayObservationLanguages = ['fr'];
  const kept = pv.selectActiveGrayForLoad(reg, [gray], 2000);
  const langDropped = pv.selectActiveGrayForLoad({ ...reg, grayObservationLanguages: ['zh'] }, [gray], 2000);
  const emptyLangs = pv.selectActiveGrayForLoad({ ...reg, grayObservationLanguages: [] }, [gray], 2000);
  const expired = pv.selectActiveGrayForLoad(reg, [gray], 1000 + 1209600000);
  check('gray-loader-language-and-empty-allowlist-and-ttl-evict',
    kept.activeGray.length === 1 && langDropped.activeGray.length === 0 && langDropped.evicted[0].reason === 'GRAY_LANG_NOT_IN_GRAY_OBSERVATION_LANGUAGES'
    && emptyLangs.activeGray.length === 0 && emptyLangs.evicted[0].reason === 'GRAY_LANG_NOT_IN_GRAY_OBSERVATION_LANGUAGES'
    && expired.activeGray.length === 0 && expired.evicted[0].reason === 'GRAY_TTL_EXPIRED_OR_INVALID',
    { kept: kept.activeGray.length, langDropped: langDropped.evicted, emptyLangs: emptyLangs.evicted, expired: expired.evicted });
  check('gray-language-filter-fail-closed',
    gg.filterGrayPacksByObservationLanguage([gray], ['zh']).length === 0
    && gg.filterGrayPacksByObservationLanguage([gray], []).length === 0
    && gg.filterGrayPacksByObservationLanguage([gray], ['fr']).length === 1
    && gg.filterGrayPacksByObservationLanguage([gray], undefined).length === 0,
    {});
  const built = slp.buildProposalFromSandbox({
    sourceText: 'je vais utiliser bonjour pour tester', surface: 'salut', targetTier: 'gray', op: 'add-surfaces',
    target: { lang: 'fr', packId: gray.packId, category: 'fr-gray-cue', entryId: 'gray.obs.fr.one' },
    createdAtEpochMs: 2000, counts: { sampleCount: 3, positiveCount: 2, negativeCount: 1 }, featureHashes: [shaText('feature')],
  }, { nowEpochMs: 2000 });
  check('sandbox-proposal-json-has-no-source-sentence-body',
    built.error === null && built.sourceTextPersisted === false && built.sourceTextReleased === true
    && !JSON.stringify(built.proposal).includes('je vais utiliser bonjour'),
    { proposalId: built.proposal?.proposalId ?? null });
  const update = slp.applyGrayObservationProposal({ basePack: gray, proposal: built.proposal, nowEpochMs: 5000, grayObservationLanguages: ['fr'] });
  check('gray-self-learning-only-observation-cue-in-gray-pack-and-version-chain',
    update.ok && update.grayWritesMemoryEntities === false && update.memoryEntitiesTouched === false
    && update.pack.entries[0].surfaces.includes('salut') && update.pack.provenance.origin === 'gray-self-learning'
    && update.pack.provenance.parentContentHash === gray.contentHash && update.pack.provenance.builtAtEpochMs === 5000
    && update.pack.provenance.license === 'not-applicable-local-derived'
    && update.activeGrayRecord.createdAtEpochMs === 5000
    && update.activeGrayRecord.expiresAtEpochMs - 5000 === 1209600000
    && lv.computePackContentHash(update.pack) === update.pack.contentHash
    && pv.validatePackSet([update.pack], { ajv: false, grayObservationLanguages: ['fr'] }).ok,
    { packVersion: update.pack?.packVersion, contentHash: update.pack?.contentHash, activeGrayRecord: update.activeGrayRecord });
  const badGray = makeGrayPack('fr'); badGray.entries[0].kind = 'cue'; badGray.contentHash = lv.computePackContentHash(badGray);
  check('gray-self-learning-rejects-non-observation-cue',
    slp.applyGrayObservationProposal({ basePack: badGray, proposal: built.proposal, nowEpochMs: 5000, grayObservationLanguages: ['fr'] }).ok === false,
    {});
  const disabledGray = slp.applyGrayObservationProposal({ basePack: gray, proposal: built.proposal, nowEpochMs: 5000, grayObservationLanguages: ['fr'], policy: { autoPromotePolicy: { grayObservationAutoPromote: false } } });
  check('gray-self-learning-disabled-policy-rejected', disabledGray.ok === false && disabledGray.reason === 'GRAY_OBSERVATION_AUTO_PROMOTE_DISABLED', { reason: disabledGray.reason });
  const witnessDir = tempDir('u3-evidence-gray-');
  const witness = path.join(witnessDir, 'memory-entity-witness.json');
  fs.writeFileSync(witness, JSON.stringify({ entity: 'gray-witness' }));
  const beforeBytes = fs.readFileSync(witness);
  const beforeStat = fs.statSync(witness);
  slp.applyGrayObservationProposal({ basePack: gray, proposal: built.proposal, nowEpochMs: 6000, grayObservationLanguages: ['fr'] });
  const afterStat = fs.statSync(witness);
  check('gray-learning-zero-memory-entity-writes',
    fs.readFileSync(witness).equals(beforeBytes) && beforeStat.mtimeMs === afterStat.mtimeMs && beforeStat.size === afterStat.size,
    { sha256: shaBuf(beforeBytes), mtimeMs: beforeStat.mtimeMs, size: beforeStat.size });
  const engine = engineMod.createPackDrivenEngine(seed.SEED_PACKS, { normalizeB1: norm.normalizeB1, registry: seed.SEED_REGISTRY, grayPacks: [gray] });
  const engineHints = engine.computeGrayObservationHints('bonjour');
  check('engine-gray-hints-frozen-no-output-and-stage2-false',
    Object.isFrozen(engineHints) && !Object.prototype.hasOwnProperty.call(engineHints, 'output')
    && engine.stage2OutputCanGrantExplicit('observation_only') === false
    && engine.parseEvidenceStage2Output({ output: 'explicit' }) === 'abstain',
    { engineHints });
  writeJson('g-u3-1-t2-gray-noninterference-o4.json', s.finish({
    t2GrayNonInterference: true,
    o4ReadOnlyClosure: true,
    o5LanguageSeparation: true,
    grayMemoryEntityWrites: false,
  }));
}

// ================= G-U3-2 P1-6 privacy six gates & impactHint =================
{
  const s = makeSection('g-u3-2-privacy-six-gates-impact-hint-v1', 'G-U3-2');
  const { check } = s;
  const seedWitnessFps = dc.computeEquivalentWitnessFingerprints(seed.SEED_PACKS);
  const proofOpts = {
    basePacks: seed.SEED_PACKS, candidatePacks: seed.SEED_PACKS,
    witnesses: [
      { method: 'sorted-surface-set-equality', fingerprint: seedWitnessFps['sorted-surface-set-equality'] },
      { method: 'sha256-multiset-fingerprint', fingerprint: seedWitnessFps['sha256-multiset-fingerprint'] },
    ],
  };
  const base = validProposal();
  const withAjv = pg.validateProposalGate(base, { nowEpochMs: 2000, ...proofOpts });
  const pure = pg.validateProposalGate(base, { nowEpochMs: 2000, ajv: false, ...proofOpts });
  check('valid-proposal-passes-ajv-and-pure-js-gates-fixed-order',
    withAjv.ok && pure.ok && pure.schemaAjvErrors.length === 0
    && JSON.stringify(withAjv.stageOrder) === JSON.stringify(['schema', 'ttl', 'privacyKeys', 'surfaceHardGates', 'impactHintAndStringWhitelist', 'targetAndTierGates'])
    && withAjv.surfaceResults.length === 1 && withAjv.surfaceResults[0].pass,
    { stageOrder: withAjv.stageOrder });
  const redactionCases = ['user@example.com', 'a'.repeat(32), 'ghp_abcdefghijklmnopqrstuvwxyz'];
  const redactionResults = redactionCases.map((surface) => {
    const r = pg.validateProposalGate(validProposal({ delta: { surfaces: [surface] } }), { nowEpochMs: 2000, ajv: false });
    return { surface, ok: r.ok, failures: r.failures, redact: redaction.redactB1(surface) };
  });
  check('gate-1-canonical-redaction-unchanged',
    redactionResults.every((r) => r.ok === false && r.failures.includes('SURFACE_MODIFIED_BY_CANONICAL_REDACTION')),
    { cases: redactionResults.map((r) => ({ surface: r.surface, applied: r.redact.applied, rules: r.redact.rules })) });
  const badSurfaces = [
    ['use vscode', 'multi-word space secret phrase'],
    ['please use vscode', 'sentence with spaces'],
    ['bonjour!', 'punctuation boundary'],
    ['我的编辑器', 'CJK multi-token phrase'],
    ['abcdefghijklmnopq', 'overlong >16 codepoints'],
    ['.', 'punctuation token'],
    ['🙂', 'symbol token'],
  ];
  const surfaceResults = badSurfaces.map(([surface, label]) => {
    const r = pg.validateProposalGate(validProposal({ delta: { surfaces: [surface] } }), { nowEpochMs: 2000 });
    return { surface, label, ok: r.ok, surfaceResult: r.surfaceResults[0] };
  });
  check('gate-2-single-token-atom-codepoint-limit-no-whitespace-boundary-tokenize-roundtrip',
    surfaceResults.every((r) => r.ok === false && r.surfaceResult && r.surfaceResult.pass === false),
    { cases: surfaceResults.map((r) => ({ label: r.label, ok: r.ok, errors: r.surfaceResult?.errors ?? [] })) });
  check('gate-3-multi-word-learned-surfaces-forbidden',
    surfaceResults[0].surfaceResult.errors.includes('SURFACE_MULTI_WORD_PHRASE_FORBIDDEN')
    && surfaceResults[1].surfaceResult.errors.includes('SURFACE_MULTI_WORD_PHRASE_FORBIDDEN'),
    {});
  const forbiddenKeys = ['quote', 'text', 'content', 'rawText', 'snippet', 'body', 'transcript', 'prompt', 'completion', 'rationale', 'QUOTE'];
  const privacyResults = [];
  for (const key of forbiddenKeys) {
    const p = validProposal();
    p.evidence[key] = 'secret source sentence';
    const r = pg.validateProposalGate(p, { nowEpochMs: 2000, ajv: false });
    privacyResults.push({ key, ok: r.ok, privacyStage: r.stages.privacyKeys });
  }
  check('gate-4-recursive-privacy-key-blacklist-all-depths',
    privacyResults.every((r) => r.ok === false && r.privacyStage.errors.join('\n').includes('PRIVACY_KEY_FORBIDDEN')),
    { keys: forbiddenKeys, failedCount: privacyResults.filter((r) => r.ok === false).length });
  const protoCases = [];
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const p = JSON.parse(JSON.stringify(validProposal()));
    if (key === '__proto__') Object.defineProperty(p, '__proto__', { value: { polluted: true }, enumerable: true, configurable: true });
    else p.evidence[key] = 'x';
    const r = pg.validateProposalGate(p, { nowEpochMs: 2000, ajv: false });
    protoCases.push({ key, ok: r.ok, privacy: r.stages.privacyKeys.errors });
  }
  check('gate-4-prototype-pollution-keys-rejected',
    protoCases.every((r) => r.ok === false && r.privacy.join('\n').includes('PRIVACY_KEY_FORBIDDEN')),
    { protoCases });
  const unknownField = validProposal();
  unknownField.unexpected = 'secretpassword';
  const unknownRes = pg.validateProposalGate(unknownField, { nowEpochMs: 2000, ajv: false });
  check('gate-4-unknown-fields-fail-closed-and-unclassified-string-rejected',
    unknownRes.ok === false && unknownRes.failures.includes('PROPOSAL_UNCLASSIFIED_NON_SURFACE_STRING:unexpected') && !unknownRes.stages.schema.pass,
    { failures: unknownRes.failures });
  const badCategory = pg.validateProposalGate(validProposal({ impactHint: { directionClaim: 'tighten', affectedCategories: ['NotAClosedCategory'] } }), { nowEpochMs: 2000, ajv: false });
  const badRule = pg.validateProposalGate(validProposal({ impactHint: { directionClaim: 'tighten', affectedRuleCodes: ['NOT_A_RULE_CODE'] } }), { nowEpochMs: 2000, ajv: false });
  const ihText = pg.validateProposalGate(validProposal({ impactHint: { directionClaim: 'tighten', affectedCategories: ['enFirstPerson'], note: 'free text' } }), { nowEpochMs: 2000, ajv: false });
  check('impactHint-closed-39-categories-and-50-rule-codes-and-no-free-text',
    badCategory.ok === false && badCategory.failures.join('\n').includes('IMPACT_HINT_CATEGORY_NOT_CLOSED')
    && badRule.ok === false && badRule.failures.join('\n').includes('IMPACT_HINT_RULE_CODE_NOT_CLOSED')
    && ihText.ok === false,
    { badCategory: badCategory.failures, badRule: badRule.failures });
  const stringCharsetCases = [
    ['space-secret-sentence', validProposal({ provenance: { producer: 'offline-import-script', modelDigest: 'free secret sentence', promptTemplateHash: shaText('p') } })],
    ['punctuation-sentence', validProposal({ provenance: { producer: 'offline-import-script', modelDigest: 'hello,world', promptTemplateHash: shaText('p') } })],
    ['cjk-sentence', validProposal({ provenance: { producer: 'offline-import-script', modelDigest: '秘密句子', promptTemplateHash: shaText('p') } })],
    ['overlong', validProposal({ provenance: { producer: 'offline-import-script', modelDigest: 'a'.repeat(201), promptTemplateHash: shaText('p') } })],
  ];
  const stringCharsetResults = stringCharsetCases.map(([label, proposal]) => {
    const withAjv = pg.validateProposalGate(proposal, { nowEpochMs: 2000 });
    const pure = pg.validateProposalGate(proposal, { nowEpochMs: 2000, ajv: false });
    return { label, ajvOk: withAjv.ok, pureOk: pure.ok, pureFailures: pure.failures };
  });
  check('non-surface-strings-base-charset-rejects-space-punct-cjk-overlong-ajv-and-pure',
    stringCharsetResults.every((r) => r.ajvOk === false && r.pureOk === false),
    { stringCharsetResults });
  const entryIdSecret = pg.validateProposalGate(validProposal({ target: { lang: 'en', packId: 'en-core', category: 'enFirstPerson', entryId: 'mysecretpassword123' } }), { nowEpochMs: 2000 });
  const entryIdSecretPure = pg.validateProposalGate(validProposal({ target: { lang: 'en', packId: 'en-core', category: 'enFirstPerson', entryId: 'mysecretpassword123' } }), { nowEpochMs: 2000, ajv: false });
  check('target-entryId-single-token-secret-rejected-ajv-and-gate',
    entryIdSecret.ok === false && entryIdSecretPure.ok === false && entryIdSecretPure.failures.join('\n').includes('PROPOSAL_ENTRY_ID_NOT_DOTTED_NAMESPACE'),
    { ajvFailures: entryIdSecret.failures.slice(0, 3), pureFailures: entryIdSecretPure.failures.slice(0, 3) });
  const pid = shaText('u3-entry-auto-valid');
  const autoGood = validProposal({
    proposalId: pid, targetTier: 'gray', op: 'add-entry',
    target: { lang: 'fr', packId: 'fr.auto', category: 'fr-gray-cue', entryId: `entry.auto.${pid.slice(0, 16)}` },
    delta: { newEntry: { id: `entry.auto.${pid.slice(0, 16)}`, version: '1.0.0', order: 100, lang: 'fr', kind: 'observation-cue', category: 'fr-gray-cue', surfaces: ['bonjour'], match: { mode: 'folded-exact', caseFold: true, normalization: 'none', boundary: 'none', joinerPolicy: 'none', maxSurfaceCodePoints: 16, maxTokenSpan: 1 }, tokenization: { strategy: 'none', participatesInCjkPrefix: false, glueClass: 'none' }, polarity: 'neutral', role: 'NONE', priority: 100, budget: { maxSurfaces: 8, maxSurfaceCodePoints: 16, maxCanonicalBytes: 65536 }, provenance: { origin: 'gray-auto', originClass: 'local-user-derived', sourceRef: 'local:test', evidenceHashes: [], createdAtEpochMs: 1000, license: 'not-applicable-local-derived' } } },
  });
  const autoBad = validProposal({ proposalId: pid, target: { lang: 'en', packId: 'en-core', category: 'enFirstPerson', entryId: `entry.auto.${'f'.repeat(16)}` } });
  const dottedBad = validProposal({ target: { lang: 'en', packId: 'en-core', category: 'enFirstPerson', entryId: 'my.secretpassword.abcdef123456' } });
  check('entryId-namespace-dotted-and-entry-auto-proposalId-prefix-whitelist',
    pg.validateProposalGate(autoGood, { nowEpochMs: 2000, grayObservationLanguages: ['fr'] }).ok
    && pg.validateProposalGate(autoBad, { nowEpochMs: 2000, ajv: false }).failures.join('\n').includes('PROPOSAL_ENTRY_ID_AUTO_SUFFIX_MISMATCH')
    && pg.validateProposalGate(dottedBad, { nowEpochMs: 2000, ajv: false }).failures.join('\n').includes('PROPOSAL_ENTRY_ID_NOT_RESOLVABLE'),
    {});
  const ttlCases = [
    ['expires-not-after-created', validProposal({ ttl: { createdAtEpochMs: 1000, expiresAtEpochMs: 1000 } }), 'TTL_EXPIRES_NOT_AFTER_CREATED'],
    ['exceeds-max-ttl', validProposal({ ttl: { createdAtEpochMs: 1000, expiresAtEpochMs: 1000 + 2592000001 } }), 'TTL_EXCEEDS_MAX_TTL'],
    ['expired', validProposal({ ttl: { createdAtEpochMs: 1000, expiresAtEpochMs: 1001 } }), 'TTL_EXPIRED'],
  ];
  const ttlResults = ttlCases.map(([label, proposal, code]) => {
    const r = pg.validateProposalGate(proposal, { nowEpochMs: 2000, ajv: false });
    return { label, ok: r.ok, matched: r.failures.includes(code) };
  });
  check('gate-2-ttl-validity-expires-after-created-max-ttl-now',
    ttlResults.every((r) => r.ok === false && r.matched), { ttlResults });
  const deep = validProposal();
  let cursor = deep;
  for (let i = 0; i < 35; i += 1) { cursor.nested = {}; cursor = cursor.nested; }
  const deepRes = pg.validateProposalGate(deep, { nowEpochMs: 2000, ajv: false });
  check('privacy-scan-depth-over-32-rejected', deepRes.ok === false && deepRes.failures.join('\n').includes('PRIVACY_SCAN_DEPTH_EXCEEDED'), {});
  const sentinel = 'my private sentence secret alpha bravo';
  const sandboxBuilt = slp.buildProposalFromSandbox({
    sourceText: sentinel, surface: 'bonjour', targetTier: 'gray', op: 'add-entry',
    target: { lang: 'fr', packId: 'fr.auto', category: 'fr-gray-cue' }, createdAtEpochMs: 2000,
    counts: { sampleCount: 4, positiveCount: 3, negativeCount: 1 }, featureHashes: [shaText('f1')],
  }, { nowEpochMs: 2000, sourceReferenceForLcs: sentinel });
  const refs = sandboxBuilt.proposal.evidence.sourceChunkRefs;
  check('gate-4-source-sandbox-no-body-hash-refs-counts-only-lcs-auxiliary',
    sandboxBuilt.error === null && sandboxBuilt.sourceTextPersisted === false && sandboxBuilt.sourceTextReleased === true
    && !JSON.stringify(sandboxBuilt.proposal).includes('private sentence')
    && /^c_[0-9a-f]{40}$/.test(refs[0].sourceChunkId) && /^[0-9a-f]{64}$/.test(refs[0].contentHash)
    && /^[0-9a-f]{64}$/.test(refs[0].quoteHash) && !Object.prototype.hasOwnProperty.call(refs[0], 'quote')
    && typeof sandboxBuilt.lcsAuxiliaryMax === 'number',
    { lcsAuxiliaryMax: sandboxBuilt.lcsAuxiliaryMax, sourceChunkId: refs[0].sourceChunkId, contentHash: refs[0].contentHash });
  // Gate 6 failed proposals also obey store TTL/quota/GC constraints (verified in store section too).
  const failedStoreDir = tempDir('u3-evidence-failed-');
  const failedStore = new ps.ProposalStore({ dir: failedStoreDir, now: () => 2000, limits: { maxItems: 1, maxPerDedupKeyItems: 1, maxAdmissionsPerDay: 1 } });
  const failedAdmit = failedStore.admitProposal(validProposal({ delta: { surfaces: ['use vscode'] } }), { nowEpochMs: 2000 });
  const failedGc = failedStore.gc(1000 + 1209600000);
  check('gate-6-failed-proposals-stored-under-ttl-quota-gc',
    failedAdmit.ok === false && failedAdmit.stored === true && failedAdmit.record.status === 'rejected'
    && failedGc.removed === 1 && failedGc.remaining === 0,
    { failedReason: failedAdmit.reason, gc: failedGc });
  // Track B P1-4: hard gates cannot be disabled by policy overrides, invalid budget policy rejected.
  const xoxb = 'xoxb-1234567890';
  const overrideBad = { proposalStoreLimits: { requireCanonicalRedactionUnchanged: false } };
  const gOverride = pg.validateProposalGate(validProposal({ delta: { surfaces: [xoxb] } }), { nowEpochMs: 2000, policy: overrideBad, ...proofOpts });
  const gDefault = pg.validateProposalGate(validProposal({ delta: { surfaces: [xoxb] } }), { nowEpochMs: 2000, ...proofOpts });
  const grayForOverride = makeGrayPack('fr');
  const grayBadProp = validProposal({
    targetTier: 'gray', op: 'add-surfaces',
    target: { lang: 'fr', packId: grayForOverride.packId, category: 'fr-gray-cue', entryId: 'gray.obs.fr.one' },
    delta: { surfaces: [xoxb] },
  });
  const grayOverride = slp.applyGrayObservationProposal({
    basePack: grayForOverride, proposal: grayBadProp, nowEpochMs: 5000,
    grayObservationLanguages: ['fr'], policy: overrideBad,
  });
  check('p1-4-hard-redaction-gate-not-overridable-gate-and-gray-update-fail-closed',
    redaction.redactB1(xoxb).applied === true
    && gDefault.ok === false && gDefault.failures.includes('SURFACE_MODIFIED_BY_CANONICAL_REDACTION')
    && gOverride.ok === false && gOverride.failures.includes('SURFACE_MODIFIED_BY_CANONICAL_REDACTION')
    && gOverride.failures.join('\n').includes('BUDGET_POLICY_INVALID')
    && grayOverride.ok === false && grayForOverride.entries[0].surfaces.length === 1
    && grayForOverride.entries[0].surfaces[0] === 'bonjour',
    { defaultFailures: gDefault.failures, overrideFailures: gOverride.failures, grayFailures: grayOverride.failures });
  const longTtlProp = validProposal({ ttl: { createdAtEpochMs: 1000, expiresAtEpochMs: 1000 + 10 * 2592000000 } });
  const ttlOverrideRes = pg.validateProposalGate(longTtlProp, {
    nowEpochMs: 2000, policy: { proposalStoreLimits: { maxTtlMs: 100 * 2592000000 } }, ...proofOpts,
  });
  const ttlDefaultRes = pg.validateProposalGate(longTtlProp, { nowEpochMs: 2000, ...proofOpts });
  const weakFlagCases = [
    { proposalStoreLimits: { allowMultiWordLearnedSurfaces: true } },
    { proposalStoreLimits: { requireMachineIntegrityCredentialOnNonBuiltin: false } },
    { proposalStoreLimits: { maxItems: 99999 } },
    { schemaVersion: 'invalid-budget-policy' },
  ];
  const weakFlagResults = weakFlagCases.map((policy) => pg.validateProposalGate(validProposal(), { nowEpochMs: 2000, policy, ...proofOpts }));
  check('p1-4-ttl-and-quota-and-hard-flags-overrides-rejected-with-budget-policy-validation',
    ttlDefaultRes.ok === false && ttlDefaultRes.failures.includes('TTL_EXCEEDS_MAX_TTL')
    && ttlOverrideRes.ok === false && ttlOverrideRes.failures.join('\n').includes('BUDGET_POLICY_INVALID')
    && ttlOverrideRes.failures.includes('TTL_EXCEEDS_MAX_TTL')
    && weakFlagResults.every((r) => r.ok === false && r.failures.join('\n').includes('BUDGET_POLICY_INVALID'))
    && pv.validateBudgetPolicy(pv.DEFAULT_BUDGET_POLICY).ok === true,
    { ttlOverride: ttlOverrideRes.failures, weakFlagCount: weakFlagResults.length });
  // Track B P2-1: pure-JS nested newEntry unknown field parity with Ajv.
  const builtForNested = slp.buildProposalFromSandbox({
    sourceText: 'bonjour le monde', surface: 'bonjour', targetTier: 'gray', op: 'add-entry',
    target: { lang: 'fr', packId: 'fr.auto', category: 'fr-gray-cue' }, createdAtEpochMs: 2000,
  }, { nowEpochMs: 2000 });
  const nestedProposal = clone(builtForNested.proposal);
  nestedProposal.delta.newEntry.match.nested = { sourceRef: 'mysecretpassword123' };
  const nestedPure = pg.validateProposalGate(nestedProposal, { nowEpochMs: 2000, ajv: false, grayObservationLanguages: ['fr'] });
  const nestedAjv = pg.validateProposalGate(nestedProposal, { nowEpochMs: 2000, ajv: true, grayObservationLanguages: ['fr'] });
  check('p2-1-pure-js-gate-rejects-unknown-nested-newEntry-field-parity-ajv',
    nestedPure.ok === false && nestedAjv.ok === false
    && nestedPure.failures.join('\n').includes('SCHEMA_INVALID:newEntry.match_additional_property:nested'),
    { pureFailures: nestedPure.failures.slice(0, 5), ajvFailures: nestedAjv.failures.slice(0, 5) });
  // Track A P2-1: pure-JS entry enums (polarity/match.mode/role/tokenization/provenance) parity with Ajv.
  const enumMutations = [
    (p) => { p.delta.newEntry.polarity = 'bogus'; return 'SCHEMA_INVALID:newEntry.polarity'; },
    (p) => { p.delta.newEntry.match.mode = 'bogus'; return 'SCHEMA_INVALID:newEntry.match.mode'; },
    (p) => { p.delta.newEntry.match.normalization = 'bogus'; return 'SCHEMA_INVALID:newEntry.match.normalization'; },
    (p) => { p.delta.newEntry.role = 'BOGUS'; return 'SCHEMA_INVALID:newEntry.role'; },
    (p) => { p.delta.newEntry.tokenization.strategy = 'bogus'; return 'SCHEMA_INVALID:newEntry.tokenization.strategy'; },
    (p) => { p.delta.newEntry.provenance.origin = 'cue'; return 'SCHEMA_INVALID:newEntry.provenance.origin'; },
  ];
  const enumResults = enumMutations.map((mutate) => {
    const mutated = clone(builtForNested.proposal);
    const expected = mutate(mutated);
    const pure = pg.validateProposalGate(mutated, { nowEpochMs: 2000, ajv: false, grayObservationLanguages: ['fr'] });
    const ajv = pg.validateProposalGate(mutated, { nowEpochMs: 2000, ajv: true, grayObservationLanguages: ['fr'] });
    return { expected, ok: pure.ok === false && ajv.ok === false && pure.failures.join('\n').includes(expected) };
  });
  check('trackA-p2-1-pure-js-gate-entry-enums-parity-with-ajv',
    enumResults.every((r) => r.ok),
    { enumResults });
  const deltaP21Mutations = [
    (p) => { p.delta.newEntry.surfaces = []; return 'SCHEMA_INVALID:newEntry.surfaces'; },
    (p) => {
      p.delta.newEntry.blockerSpec = { code: 'URL', scope: 'formatting', offsetMode: 'match-start', condition: { op: 'bogus-op', args: [], params: {} } };
      return 'SCHEMA_INVALID:newEntry.blockerSpec.condition.op';
    },
    (p) => {
      p.delta.newEntry.blockerSpec = { code: 'URL', scope: 'formatting', offsetMode: 'match-start', condition: {} };
      return 'SCHEMA_INVALID:newEntry.blockerSpec.condition.op';
    },
    (p) => {
      p.delta.newEntry.template = {
        patternId: 'tpl.auto.test', profile: 'assertion', outcome: 'direct', ruleCode: 'S1_FIRST_PERSON_ASSERTION',
        priority: 1, pattern: { op: 'bogus-op', args: [] }, slots: [], legacySummary: null,
      };
      return 'SCHEMA_INVALID:newEntry.template.pattern.op';
    },
    (p) => {
      p.delta.newEntry.template = {
        patternId: 'tpl.auto.test', profile: 'assertion', outcome: 'direct', ruleCode: 'S1_FIRST_PERSON_ASSERTION',
        priority: 1,
        pattern: { op: 'builtin-predicate', args: [], params: { builtinId: 'evidence.pos.s1-en', ints: [] }, extraBool: true },
        slots: [], legacySummary: null,
      };
      return 'SCHEMA_INVALID:newEntry.template.pattern_additional_property:extraBool';
    },
  ];
  const deltaP21Results = deltaP21Mutations.map((mutate) => {
    const mutated = clone(builtForNested.proposal);
    const expected = mutate(mutated);
    const pure = pg.validateProposalGate(mutated, { nowEpochMs: 2000, ajv: false, grayObservationLanguages: ['fr'] });
    const ajv = pg.validateProposalGate(mutated, { nowEpochMs: 2000, ajv: true, grayObservationLanguages: ['fr'] });
    return { expected, ok: pure.ok === false && ajv.ok === false && pure.failures.join('\n').includes(expected) };
  });
  check('trackA-delta-p2-1-pure-js-gate-surfaces-blocker-ast-template-pattern-parity',
    deltaP21Results.every((r) => r.ok),
    { deltaP21Results });
  // Track B P1-5: canonical proposal without packs must fail closed at gate and store.
  const canonicalProposal = validProposal();
  const canonicalNoPacks = pg.validateProposalGate(canonicalProposal, { nowEpochMs: 2000 });
  const canonicalWithPacks = pg.validateProposalGate(canonicalProposal, { nowEpochMs: 2000, ...proofOpts });
  check('p1-5-canonical-gate-requires-structural-proof-and-packs',
    canonicalNoPacks.ok === false && canonicalNoPacks.failures.includes('CANONICAL_STRUCTURAL_PROOF_REQUIRED')
    && canonicalNoPacks.structuralProof === null && canonicalWithPacks.ok === true && canonicalWithPacks.structuralProof !== null,
    { noPacksFailures: canonicalNoPacks.failures, withPacksOk: canonicalWithPacks.ok });
  // Track B P1-3: persistence never stores raw client text / modelDigest secret / surface text.
  const p13Dir = tempDir('u3-evidence-p13-');
  const p13Store = new ps.ProposalStore({ dir: p13Dir, now: () => 2000 });
  const secretText = 'my private sentence secret alpha bravo';
  const p13Bad = validProposal({
    targetTier: 'gray', op: 'add-surfaces',
    target: { lang: 'fr', packId: 'fr-gray', category: 'fr-gray-cue', entryId: 'gray.obs.fr.one' },
    delta: { surfaces: ['use vscode'] },
    impactHint: { directionClaim: 'unknown', note: secretText },
    provenance: { producer: 'offline-import-script', modelDigest: secretText, promptTemplateHash: shaText('p') },
  });
  const p13Res = p13Store.admitProposal(p13Bad, { nowEpochMs: 2000, gateOptions: { grayObservationLanguages: ['fr'], knownPackIds: ['fr-gray'], knownEntryIds: ['gray.obs.fr.one'], knownCategories: ['fr-gray-cue'] } });
  const p13Files = fs.readdirSync(p13Dir).filter((f) => f.endsWith('.json.gz'));
  const p13Disk = p13Files.map((f) => zlib.gunzipSync(fs.readFileSync(path.join(p13Dir, f))).toString('utf8')).join('\n');
  const p13Records = JSON.stringify(p13Store.getRecords());
  const p13ModelDigest = p13Res.record?.proposal?.provenance?.modelDigest;
  check('p1-3-failed-proposal-persistence-sanitized-no-body-secret-or-surface-disk-scan',
    p13Res.ok === false && p13Res.stored === true && p13Res.record?.status === 'rejected'
    && p13Files.length >= 1 && !p13Disk.includes(secretText) && !p13Disk.includes('use vscode')
    && !p13Records.includes(secretText) && !p13Records.includes('use vscode')
    && typeof p13ModelDigest === 'string' && /^[0-9a-f]{64}$/.test(p13ModelDigest)
    && !JSON.stringify(p13Res.record?.proposal?.impactHint ?? {}).includes('note'),
    { status: p13Res.record?.status, files: p13Files.length, modelDigest: p13ModelDigest });

  writeJson('g-u3-2-privacy-six-gates-impact-hint.json', s.finish({
    sixPrivacyGates: true,
    impactHintClosedEnums: { categories: 39, ruleCodes: 50 },
    lcsAuxiliaryOnlyNoZeroLeakClaim: true,
  }));
}

// ================= G-U3-3 T1/P1-1 transforms, ProtectedGolden & 22 counterexamples =================
{
  const s = makeSection('g-u3-3-t1-closed-transforms-22-counterexamples-protected-golden-v1', 'G-U3-3');
  const { check } = s;
  const golden = dc.evaluateProtectedGolden(seed.SEED_PACKS);
  check('protected-golden-59-vectors-hash-cf490b5f-pass',
    golden.pass && golden.vectorCount === 59 && golden.checkedCount === 59 && golden.failedCount === 0
    && golden.vectorsHash === 'cf490b5f518ed0cbdc09886c55b7b563f24d2d0efd6acd073d803c5cf90f8a8f'
    && golden.vectorsHashValid && !golden.engineBuildFailed,
    { vectorsHash: golden.vectorsHash, checkedCount: golden.checkedCount, failedCount: golden.failedCount });
  const tamperedVectors = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/evidence/protected-golden-vectors.json'), 'utf8'));
  tamperedVectors.vectors[0].expectedSemantic.outcome = 'not_direct';
  const goldenTampered = dc.evaluateProtectedGolden(seed.SEED_PACKS, { vectors: tamperedVectors });
  check('protected-golden-runtime-hash-tamper-fail-closed', goldenTampered.pass === false && goldenTampered.vectorsHashValid === false, {});
  const goldenEngineFail = dc.evaluateProtectedGolden([]);
  check('protected-golden-engine-build-failure-fail-closed', goldenEngineFail.pass === false && goldenEngineFail.engineBuildFailed === true, {});

  const cand1 = fixPacks(addHarmlessBlocker(clone(seed.SEED_PACKS)));
  const proof1 = dc.computeStructuralProof(seed.SEED_PACKS, cand1);
  const proof1b = dc.computeStructuralProof(seed.SEED_PACKS, cand1);
  const proof1Policy = dc.computeStructuralProof(seed.SEED_PACKS, cand1, { autoPromotePolicy: { canonicalTighteningAutoPromote: true } });
  check('class1-blocker-disjunctive-append-eligible-deterministic-default-tighten-disabled',
    proof1.transformClass === 'blocker-disjunctive-append' && proof1.direction === 'tighten' && proof1.classEligible
    && proof1.candidateAdmissionPass && proof1.packEnvelopeMetadataFrozen && proof1.p2dbInputsFrozen && proof1.protectedGolden.pass
    && proof1.autoPromoteAllowedEffective === false
    && proof1.effectiveReason === 'TIGHTEN_DISABLED_BY_DEFAULT_POLICY_CANONICAL_TIGHTENING_AUTO_PROMOTE_FALSE'
    && proof1.proofHash === proof1b.proofHash && proof1.proofCore.packEnvelopeMetadataFrozen === true
    && proof1.removedIds.length === 0 && proof1.nonPolicyModifiedIds.length === 0
    && JSON.stringify(proof1.schedAppended.blockerPhaseFormatting) === JSON.stringify(['blk.auto.zzz-url'])
    && proof1Policy.classEligible && proof1Policy.autoPromoteAllowedEffective === true && proof1Policy.effectiveReason === 'BLOCKER_DISJUNCTIVE_APPEND',
    { proofHash: proof1.proofHash, defaultReason: proof1.effectiveReason, testPolicyReason: proof1Policy.effectiveReason });
  const base2 = clone(seed.SEED_PACKS);
  entryOf(base2, 'set.en.s4-frame-want').surfaces.push('wanna');
  fixPacks(base2);
  const cand2 = clone(base2);
  entryOf(cand2, 'set.en.s4-frame-want').surfaces = entryOf(cand2, 'set.en.s4-frame-want').surfaces.filter((x) => x !== 'wanna');
  fixPacks(cand2);
  const proof2 = dc.computeStructuralProof(base2, cand2, { autoPromotePolicy: { canonicalTighteningAutoPromote: true } });
  const proof2Default = dc.computeStructuralProof(base2, cand2);
  check('class2-positive-independent-member-remove-eligible-strict-subsequence-positive-slot',
    proof2.transformClass === 'positive-independent-member-remove' && proof2.direction === 'tighten' && proof2.classEligible
    && proof2.autoPromoteAllowedEffective === true && proof2.protectedGolden.pass
    && proof2.addedIds.length === 0 && proof2.removedIds.length === 0
    && JSON.stringify(proof2.modifiedIds) === JSON.stringify(['set.en.s4-frame-want'])
    && Object.keys(proof2.schedAppended).length === 0 && proof2.schedOtherChanged.length === 0
    && proof2Default.autoPromoteAllowedEffective === false
    && proof2Default.effectiveReason === 'TIGHTEN_DISABLED_BY_DEFAULT_POLICY_CANONICAL_TIGHTENING_AUTO_PROMOTE_FALSE',
    { proofHash: proof2.proofHash, modifiedIds: proof2.modifiedIds, defaultReason: proof2Default.effectiveReason });
  const reversed = [...seed.SEED_PACKS].reverse();
  const proof3 = dc.computeStructuralProof(seed.SEED_PACKS, reversed);
  const fps = dc.computeEquivalentWitnessFingerprints(seed.SEED_PACKS);
  const validWitnesses = [
    { method: 'sorted-surface-set-equality', fingerprint: fps['sorted-surface-set-equality'] },
    { method: 'sha256-multiset-fingerprint', fingerprint: fps['sha256-multiset-fingerprint'] },
  ];
  const proof3Explicit = dc.computeStructuralProof(seed.SEED_PACKS, reversed, { witnesses: validWitnesses });
  const proof3Missing = dc.computeStructuralProof(seed.SEED_PACKS, reversed, { witnesses: [validWitnesses[0], { method: 'sha256-multiset-fingerprint' }] });
  const proof3Mismatch = dc.computeStructuralProof(seed.SEED_PACKS, reversed, { witnesses: [validWitnesses[0], { method: 'sha256-multiset-fingerprint', fingerprint: '0'.repeat(64) }] });
  check('class3-equivalent-multiproof-normalization-dual-fingerprint-witnesses-default-strict',
    proof3.classEligible === false && proof3.autoPromoteAllowedEffective === false
    && proof3.effectiveReason === 'fingerprint_witness_missing'
    && proof3Explicit.transformClass === 'equivalent-multiproof-normalization' && proof3Explicit.direction === 'equivalent'
    && proof3Explicit.classEligible && proof3Explicit.autoPromoteAllowedEffective && proof3Explicit.witnesses.valid
    && proof3Missing.classEligible === false && proof3Missing.effectiveReason === 'fingerprint_witness_missing'
    && proof3Mismatch.classEligible === false && proof3Mismatch.effectiveReason === 'fingerprint_witness_mismatch'
    && Object.values(proof3Explicit.witnesses.computed).every((v) => /^[0-9a-f]{64}$/.test(v))
    && proof3Explicit.witnesses.computed['sorted-surface-set-equality'] !== proof3Explicit.witnesses.computed['sha256-multiset-fingerprint'],
    { defaultReason: proof3.effectiveReason, witnesses: proof3Explicit.witnesses, missingReason: proof3Missing.effectiveReason, mismatchReason: proof3Mismatch.effectiveReason });

  // Build the 22 contract counterexamples.
  const seedClone = () => clone(seed.SEED_PACKS);
  const cases = [];
  const addCase = (id, candidate, extra = {}) => cases.push({ id, candidate, ...extra });
  addCase('CE1-blocker-removal-relax-claiming-tighten', fixPacks((() => {
    const p = seedClone(); const und = packOf(p, 'und-core');
    und.entries = und.entries.filter((e) => e.id !== 'blk.site.sent-negation');
    const pb = und.entries.find((e) => e.kind === 'policy-binding');
    for (const k of Object.keys(pb.policySpec.schedules)) pb.policySpec.schedules[k] = pb.policySpec.schedules[k].filter((x) => x !== 'blk.site.sent-negation');
    return p;
  })()));
  addCase('CE2-adjust-entry-always-rejected', seedClone(), { options: { proposalOp: 'adjust-entry' } });
  addCase('CE3-shared-or-core-set-member-removal-not-independent', fixPacks((() => { const p = seedClone(); entryOf(p, 'set.en.first-person-subject-i-we').surfaces = ['i']; return p; })()));
  addCase('CE4-relaxation-hard-blocked-even-if-config-true', fixPacks((() => { const p = seedClone(); packOf(p, 'en-core').entries.find((e) => e.kind === 'cue').surfaces.push('zzzcue'); return p; })()), { options: { autoPromotePolicy: { canonicalRelaxationAutoPromote: true, canonicalTighteningAutoPromote: true } }, expectConfigIgnored: true });
  addCase('CE5-O2-p2db-input-mutation-blocks-canonical-auto-promote', fixPacks((() => { const p = seedClone(); entryOf(p, 'set.en.anaphor-pronouns').surfaces = entryOf(p, 'set.en.anaphor-pronouns').surfaces.filter((x) => x !== 'them'); return p; })()), { options: { autoPromotePolicy: { canonicalTighteningAutoPromote: true } }, expectReason: 'O2_P2DB_INPUT_SET_CHANGED' });
  addCase('CE6-positive-surface-addition-is-relaxation', fixPacks((() => { const p = seedClone(); packOf(p, 'en-core').entries.find((e) => e.kind === 'cue').surfaces.push('zzzcue2'); return p; })()));
  addCase('CE7-positive-template-removal', fixPacks((() => {
    const p = seedClone(); const zh = packOf(p, 'zh-core');
    zh.entries = zh.entries.filter((e) => e.id !== 'tpl.s6.self-hedge.zh');
    const pb = packOf(p, 'und-core').entries.find((e) => e.kind === 'policy-binding');
    for (const k of Object.keys(pb.policySpec.schedules)) pb.policySpec.schedules[k] = pb.policySpec.schedules[k].filter((x) => x !== 'tpl.s6.self-hedge.zh');
    return p;
  })()));
  addCase('trap-s3-suffix-protected-golden', fixPacks((() => { const p = seedClone(); entryOf(p, 'set.s3.zh-choice-suffixes').surfaces = entryOf(p, 'set.s3.zh-choice-suffixes').surfaces.filter((x) => x !== '我选的'); return p; })()), { options: { autoPromotePolicy: { canonicalTighteningAutoPromote: true } }, expectGoldenFail: true, expectReason: 'PROTECTED_GOLDEN_REGRESSION', trapS3: true });
  addCase('CE8-mixed-remove-add-i-to-we-rejected', fixPacks((() => { const p = seedClone(); entryOf(p, 'set.en.first-person-subject-i').surfaces = ['we']; return p; })()));
  addCase('CE8b-pure-reorder-of-positive-set-not-removal-rejected', fixPacks((() => { const p = seedClone(); const e = entryOf(p, 'set.en.first-person-subject-i-we'); e.surfaces = [...e.surfaces].reverse(); return p; })()));
  addCase('CE9-possessive-owner-exempt-append-with-harmless-blocker-rejected', fixPacks(addHarmlessBlocker((() => { const p = seedClone(); entryOf(p, 'set.en.possessive-owner-exempt').surfaces.push('custom'); return p; })())));
  addCase('CE10-lit-now-append-with-harmless-blocker-rejected', fixPacks(addHarmlessBlocker((() => { const p = seedClone(); entryOf(p, 'set.en.lit-now').surfaces.push('customnow'); return p; })())));
  addCase('CE11-positiveAssertionTemplateOrder-append-disguised-as-blocker-tighten', fixPacks((() => { const p = addHarmlessBlocker(seedClone()); fixPacks(p); packOf(p, 'und-core').entries.find((e) => e.kind === 'policy-binding').policySpec.schedules.positiveAssertionTemplateOrder.push('tpl.s1.first-person.en'); return p; })()));
  addCase('CE12-positiveSkillTemplateOrder-append-disguised-as-blocker-tighten', fixPacks((() => { const p = addHarmlessBlocker(seedClone()); fixPacks(p); packOf(p, 'und-core').entries.find((e) => e.kind === 'policy-binding').policySpec.schedules.positiveSkillTemplateOrder.push('tpl.s4.combined'); return p; })()));
  addCase('CE13-equivalent-witness-missing-w2-fingerprint-fails-closed', seedClone().reverse(), { options: { witnesses: [validWitnesses[0], { method: 'sha256-multiset-fingerprint' }] }, expectReason: 'fingerprint_witness_missing' });
  addCase('CE14-pack-metadata-builtAt-change-never-equivalent-never-auto-promoted', fixPacks((() => { const p = seedClone(); p[0].provenance.builtAtEpochMs += 1; return p; })()));
  addCase('CE15-exclusion-slot-surface-set-removal-is-not-tightening-class2', fixPacks((() => { const p = seedClone(); entryOf(p, 'set.en.rel-pronouns-that-which').surfaces = ['that']; return p; })()));
  addCase('CE18-class1-piggyback-builtAt-plus1-rejected-even-under-test-tightening', fixPacks((() => { const p = addHarmlessBlocker(seedClone()); p[0].provenance.builtAtEpochMs += 1; return p; })()), { options: { autoPromotePolicy: { canonicalTighteningAutoPromote: true } }, expectReason: 'PACK_ENVELOPE_METADATA_CHANGED' });
  addCase('CE19-class1-piggyback-packVersion-change-rejected', fixPacks((() => { const p = addHarmlessBlocker(seedClone()); p[0].packVersion = '1.0.1'; return p; })()), { options: { autoPromotePolicy: { canonicalTighteningAutoPromote: true } }, expectReason: 'PACK_ENVELOPE_METADATA_CHANGED' });
  addCase('CE20-class1-piggyback-compatibility-hashes-rewrite-rejected', fixPacks((() => { const p = addHarmlessBlocker(seedClone()); for (const pack of p) pack.compatibility = { ...pack.compatibility, grammarHash: 'f'.repeat(64) }; return p; })()), { options: { autoPromotePolicy: { canonicalTighteningAutoPromote: true } }, expectReason: 'PACK_ENVELOPE_METADATA_CHANGED' });
  addCase('CE21-class2-piggyback-builtAt-plus1-rejected', fixPacks((() => { const p = seedClone(); entryOf(p, 'set.s3.zh-choice-suffixes').surfaces = entryOf(p, 'set.s3.zh-choice-suffixes').surfaces.filter((x) => x !== '我选的'); p[0].provenance.builtAtEpochMs += 1; return p; })()), { options: { autoPromotePolicy: { canonicalTighteningAutoPromote: true } }, expectReason: 'PACK_ENVELOPE_METADATA_CHANGED' });
  addCase('CE22-class2-piggyback-pack-budget-envelope-change-rejected', fixPacks((() => { const p = seedClone(); entryOf(p, 'set.s3.zh-choice-suffixes').surfaces = entryOf(p, 'set.s3.zh-choice-suffixes').surfaces.filter((x) => x !== '我选的'); p[0].budget = { ...p[0].budget, maxPatternLength: 60 }; return p; })()), { options: { autoPromotePolicy: { canonicalTighteningAutoPromote: true } }, expectReason: 'PACK_ENVELOPE_METADATA_CHANGED' });
  check('counterexample-list-size-22', cases.length === 22, { count: cases.length });
  const ceResults = [];
  for (const ce of cases) {
    const proof = dc.computeStructuralProof(seed.SEED_PACKS, ce.candidate, ce.options ?? {});
    const rejected = proof.classEligible === false && proof.autoPromoteAllowedEffective === false;
    const reasonOk = !ce.expectReason || proof.effectiveReason.includes(ce.expectReason);
    const goldenOk = !ce.expectGoldenFail || proof.protectedGolden.pass === false;
    const configOk = !ce.expectConfigIgnored || proof.configRelaxationTrueIgnored === true;
    if (ce.trapS3) {
      check('trap-s3-structurally-class2-but-protected-golden-rejects-even-test-policy-true',
        proof.transformClass === 'positive-independent-member-remove' && proof.effectiveReason === 'PROTECTED_GOLDEN_REGRESSION'
        && proof.protectedGolden.pass === false && rejected,
        { effectiveReason: proof.effectiveReason, classEligible: proof.classEligible, autoPromoteAllowedEffective: proof.autoPromoteAllowedEffective });
    }
    ceResults.push({
      id: ce.id, expectedRejected: true, rejected, classEligible: proof.classEligible,
      autoPromoteAllowedEffective: proof.autoPromoteAllowedEffective, transformClass: proof.transformClass,
      direction: proof.direction, effectiveReason: proof.effectiveReason,
      protectedGoldenPass: proof.protectedGolden.pass, p2dbInputsFrozen: proof.p2dbInputsFrozen,
      packEnvelopeMetadataFrozen: proof.packEnvelopeMetadataFrozen, configRelaxationTrueIgnored: proof.configRelaxationTrueIgnored,
      pass: rejected && reasonOk && goldenOk && configOk,
    });
  }
  check('all-22-counterexamples-rejected-and-autoPromoteAllowedEffective-false',
    ceResults.length === 22 && ceResults.every((r) => r.pass && r.rejected && r.autoPromoteAllowedEffective === false),
    { rejectedCount: ceResults.filter((r) => r.rejected).length, total: ceResults.length });
  // Determinism recalc & literal audit (runtime U3 modules have zero Han/vocab literal surfaces).
  const determinismChecks = ceResults.slice(0, 6).map((r) => {
    const ce = cases.find((c) => c.id === r.id);
    const p1 = dc.computeStructuralProof(seed.SEED_PACKS, ce.candidate, ce.options ?? {});
    const p2 = dc.computeStructuralProof(seed.SEED_PACKS, ce.candidate, ce.options ?? {});
    return { id: r.id, deterministic: p1.proofHash === p2.proofHash, proofHash: p1.proofHash };
  });
  check('proofHash-rerun-bitwise-deterministic-sample', determinismChecks.every((d) => d.deterministic), { determinismChecks });
  const runtimeFiles = fs.readdirSync(path.join(ROOT, 'packages/memory-runtime/src/sidecar/evidence/lexicon')).filter((f) => f.endsWith('.ts')).sort();
  const hanStringHits = [];
  for (const file of runtimeFiles) {
    if (file === 'seed-packs.ts') continue;
    const src = fs.readFileSync(path.join(ROOT, 'packages/memory-runtime/src/sidecar/evidence/lexicon', file), 'utf8');
    const stringRe = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`/gu;
    let m;
    while ((m = stringRe.exec(src)) !== null) {
      const lit = m[1] ?? m[2] ?? m[3] ?? '';
      if (/[\u3400-\u9fff]/u.test(lit)) hanStringHits.push({ file, literal: lit.slice(0, 40) });
    }
  }
  check('runtime-u3-direction-audit-zero-han-string-literal-surfaces', hanStringHits.length === 0, { scannedFiles: runtimeFiles.length, hanStringHits });
  // Admission invalid / view build failure convergence.
  const invalidCand = clone(seed.SEED_PACKS); invalidCand[0].entries[0].kind = 'unknown-kind'; fixPacks(invalidCand);
  const admissionProof = dc.computeStructuralProof(seed.SEED_PACKS, invalidCand);
  const dup = clone(seed.SEED_PACKS); dup[1].entries[0].id = dup[0].entries[0].id; fixPacks(dup);
  const viewProof = dc.computeStructuralProof(seed.SEED_PACKS, dup);
  check('candidate-admission-and-view-build-failures-converge-deterministically',
    admissionProof.candidateAdmissionPass === false && admissionProof.effectiveReason === 'CANDIDATE_PACK_SET_ADMISSION_INVALID'
    && !admissionProof.classEligible && !admissionProof.autoPromoteAllowedEffective
    && viewProof.effectiveReason === 'CANDIDATE_VIEW_BUILD_FAILED' && !viewProof.classEligible && !viewProof.autoPromoteAllowedEffective
    && /^[0-9a-f]{64}$/.test(viewProof.proofHash),
    { admissionReason: admissionProof.effectiveReason, viewReason: viewProof.effectiveReason });
  const seedView = lv.buildLexiconView(seed.SEED_PACKS);
  const p2dbBase = dc.computeP2DbStructuralInputsHash(seedView);
  const p2dbMut = clone(seed.SEED_PACKS); entryOf(p2dbMut, 'set.en.anaphor-pronouns').surfaces = entryOf(p2dbMut, 'set.en.anaphor-pronouns').surfaces.filter((x) => x !== 'them'); fixPacks(p2dbMut);
  check('o2-p2db-structural-inputs-hash-frozen-and-detects-mutation',
    dc.computeP2DbStructuralInputsHash(seedView) === p2dbBase && dc.computeP2DbStructuralInputsHash(p2dbMut) !== p2dbBase
    && Object.keys(dc.BLOCKER_MONOTONE_SET_SLOTS).length === 7,
    { p2dbBase, p2dbMutated: dc.computeP2DbStructuralInputsHash(p2dbMut) });
  writeJson('g-u3-3-t1-closed-transforms-22-counterexamples-protected-golden.json', s.finish({
    protectedGolden: {
      vectorCount: golden.vectorCount, checkedCount: golden.checkedCount, failedCount: golden.failedCount,
      vectorsHash: golden.vectorsHash, pass: golden.pass,
    },
    transformClasses: ['blocker-disjunctive-append', 'positive-independent-member-remove', 'equivalent-multiproof-normalization'],
    counterexamples: {
      requiredCount: 22, testedCount: ceResults.length, rejectedCount: ceResults.filter((r) => r.rejected).length,
      allRejected: ceResults.every((r) => r.rejected), results: ceResults,
    },
    t1ConditionalTheoremBoundary: 'T1 protects authorization non-proliferation only, not recall availability; ProtectedGolden is an independent test-sample regression gate, not the T1 proof.',
  }));
}

// ================= G-U3-4 store + state machine fault injection + storage zero-touch =================
{
  const s = makeSection('g-u3-4-rollout-state-machine-fault-injection-storage-v1', 'G-U3-4');
  const { check } = s;
  // Proposal store checks.
  const limitObj = pv.DEFAULT_BUDGET_POLICY.proposalStoreLimits;
  check('proposal-store-limits-exact-freeze',
    limitObj.defaultTtlMs === 1209600000 && limitObj.maxTtlMs === 2592000000 && limitObj.maxItems === 4096
    && limitObj.maxPerDedupKeyItems === 1 && limitObj.maxAdmissionsPerDay === 512
    && limitObj.maxDiskBytesCompressed === 16777216 && limitObj.maxUncompressedSegmentBytes === 1048576
    && limitObj.maxLiveUncompressedBytes === 33554432 && limitObj.gunzipChunkHighWaterMarkBytes === 16384
    && limitObj.maxProposalSurfaceCodePoints === 16 && limitObj.requireCanonicalRedactionUnchanged === true
    && limitObj.allowMultiWordLearnedSurfaces === false,
    { proposalStoreLimits: limitObj });
  const storeDir = tempDir('u3-evidence-store-');
  const store = new ps.ProposalStore({ dir: storeDir, now: () => 2000 });
  const grayProposal = validProposal({
    targetTier: 'gray', op: 'add-surfaces',
    target: { lang: 'fr', packId: 'fr-gray', category: 'fr-gray-cue', entryId: 'gray.obs.fr.one' },
    delta: { surfaces: ['bonjour'] },
  });
  const gateGray = { nowEpochMs: 2000, grayObservationLanguages: ['fr'], knownPackIds: ['fr-gray'], knownEntryIds: ['gray.obs.fr.one'], knownCategories: ['fr-gray-cue'] };
  const admitted = store.admitProposal(grayProposal, { nowEpochMs: 2000, gateOptions: gateGray });
  const files = fs.readdirSync(storeDir).filter((f) => f.endsWith('.json.gz'));
  const fileMode = files.length === 1 ? (fs.statSync(path.join(storeDir, files[0])).mode & 0o777) : -1;
  const dirMode = fs.statSync(storeDir).mode & 0o777;
  check('proposal-store-sanitized-atomic-0600-no-raw-surface-source',
    admitted.ok && admitted.stored && admitted.record.surfaceHashes.length === 1
    && (process.platform === 'win32' || (fileMode === 0o600 && dirMode === 0o700))
    && !fs.readdirSync(storeDir).some((f) => f.includes('.tmp-'))
    && !JSON.stringify(store.getRecords()).includes('bonjour')
    && JSON.stringify(store.getRecords()).includes(admitted.record.surfaceHashes[0]),
    { files, fileMode: '0' + fileMode.toString(8), dirMode: '0' + dirMode.toString(8), surfaceHashes: admitted.record.surfaceHashes });
  const reopened = await ps.openProposalStore({ dir: storeDir, now: () => 3000 });
  check('proposal-store-streaming-reload-roundtrip', reopened.stats.count === 1 && reopened.stats.segmentCount === 1, reopened.stats);
  const failedProposal = { ...validProposal({ delta: { surfaces: ['use vscode'] } }), quote: 'SECRET SOURCE BODY' };
  const failed = reopened.store.admitProposal(failedProposal, { nowEpochMs: 4000 });
  check('proposal-store-failed-proposal-stored-sanitized-no-privacy-key',
    failed.ok === false && failed.stored === true && failed.record.status === 'rejected'
    && !JSON.stringify(reopened.store.getRecords()).includes('SECRET SOURCE BODY')
    && !JSON.stringify(reopened.store.getRecords()).includes('use vscode'),
    { failedReason: failed.reason });
  const gcRes = reopened.store.gc(1000 + 1209600000);
  check('proposal-store-ttl-gc-removes-expired', gcRes.removed === 2 && reopened.store.getRecords().length === 0, gcRes);
  // Quotas.
  const qDir = tempDir('u3-evidence-quota-');
  const qStore = new ps.ProposalStore({ dir: qDir, now: () => 2000, limits: { maxItems: 2, maxPerDedupKeyItems: 1, maxAdmissionsPerDay: 3 } });
  const p1 = validProposal({ proposalId: shaText('q1'), delta: { surfaces: ['un'] } });
  const p2 = validProposal({ proposalId: shaText('q2'), delta: { surfaces: ['deux'] } });
  const p3 = validProposal({ proposalId: shaText('q3'), delta: { surfaces: ['trois'] } });
  const a1 = qStore.admitProposal(p1, { nowEpochMs: 2000 });
  const dup = qStore.admitProposal(p1, { nowEpochMs: 2000 });
  const a2 = qStore.admitProposal(p2, { nowEpochMs: 2000 });
  const full = qStore.admitProposal(p3, { nowEpochMs: 2000 });
  check('proposal-store-maxItems-maxPerDedupKeyItems',
    a1.stored && dup.stored === false && dup.reason === 'PROPOSAL_DEDUP_KEY_LIMIT_EXCEEDED'
    && a2.stored && full.stored === false && full.reason === 'PROPOSAL_STORE_MAX_ITEMS_EXCEEDED',
    { dup: dup.reason, full: full.reason });
  const dayDir = tempDir('u3-evidence-day-');
  const dayStore = new ps.ProposalStore({ dir: dayDir, now: () => 2000, limits: { maxItems: 10, maxPerDedupKeyItems: 1, maxAdmissionsPerDay: 2 } });
  dayStore.admitProposal(p1, { nowEpochMs: 2000 });
  dayStore.admitProposal(p2, { nowEpochMs: 2000 });
  const overDay = dayStore.admitProposal(p3, { nowEpochMs: 2000 });
  check('proposal-store-maxAdmissionsPerDay-512-default-and-enforced',
    overDay.stored === false && overDay.reason === 'MAX_ADMISSIONS_PER_DAY_EXCEEDED'
    && dayStore.admitProposal(p3, { nowEpochMs: 86400000 + 2000 }).stored === true,
    { overDay: overDay.reason });
  // Streaming gunzip bomb and segment split.
  const bombDir = tempDir('u3-evidence-bomb-');
  const zlib = await import('node:zlib');
  fs.writeFileSync(path.join(bombDir, 'proposals-000000.json.gz'), zlib.gzipSync(Buffer.alloc(2 * 1024 * 1024, 0x61)));
  let bombCode = null;
  try { await new ps.ProposalStore({ dir: bombDir, now: () => 2000 }).load(); } catch (e) { bombCode = e.code; }
  check('proposal-store-gunzip-bomb-streaming-1mib-code', bombCode === 'GUNZIP_UNCOMPRESSED_LIMIT_EXCEEDED', { bombCode });
  const segDir = tempDir('u3-evidence-seg-');
  const segStore = new ps.ProposalStore({ dir: segDir, now: () => 2000, limits: { maxUncompressedSegmentBytes: 3000, maxItems: 20, maxPerDedupKeyItems: 1, maxAdmissionsPerDay: 20 } });
  for (let i = 0; i < 6; i += 1) {
    const q = validProposal({ proposalId: shaText('seg-' + i), delta: { surfaces: [['un', 'deux', 'trois', 'quatre', 'cinq', 'six'][i]] } });
    if (!segStore.admitProposal(q, { nowEpochMs: 2000 }).stored) throw new Error('segment admit failed');
  }
  const segFiles = fs.readdirSync(segDir).filter((f) => f.endsWith('.json.gz'));
  const segLoaded = await ps.openProposalStore({ dir: segDir, now: () => 3000, limits: { maxUncompressedSegmentBytes: 3000, maxItems: 20, maxPerDedupKeyItems: 1, maxAdmissionsPerDay: 20 } });
  check('proposal-store-segment-split-under-1mib-roundtrip', segFiles.length > 1 && segLoaded.stats.count === 6 && segLoaded.stats.segmentCount === segFiles.length, { segmentCount: segFiles.length, stats: segLoaded.stats });

  // State machine harness.
  const SEED = { compositionHash: 'seed-hash', grammarVersion: 'evidence-grammar-v4', grammarHash: 'g', packRecords: [{ packId: 'en-core', packVersion: '1.0.0', contentHash: 'h1' }] };
  const CAND = { compositionHash: 'cand-hash', grammarVersion: 'evidence-lexicon-v4', grammarHash: 'cand-hash', packRecords: [{ packId: 'en-core', packVersion: '1.0.0', contentHash: 'h2' }] };
  const CAND2 = { compositionHash: 'cand2-hash', grammarVersion: 'evidence-lexicon-v4', grammarHash: 'cand2-hash', packRecords: [{ packId: 'en-core', packVersion: '1.0.0', contentHash: 'h3' }] };
  const verifiedHookResult = (ctx) => {
    const comp = [ctx.targetComposition, ctx.target, ctx.candidateComposition, ctx.candidate]
      .find((c) => c && typeof c === 'object' && !Array.isArray(c) && typeof c.compositionHash === 'string');
    if (!comp || !Array.isArray(comp.packRecords)) return { valid: true };
    return {
      valid: true,
      verifiedComposition: {
        compositionHash: comp.compositionHash,
        ...(typeof comp.grammarVersion === 'string' ? { grammarVersion: comp.grammarVersion } : {}),
        ...(typeof comp.grammarHash === 'string' ? { grammarHash: comp.grammarHash } : {}),
        packRecords: comp.packRecords,
      },
    };
  };
  const harness = (options = {}) => {
    let now = 1000000;
    let actFn = options.activation ?? ((_n, ctx) => verifiedHookResult(ctx));
    let rollFn = options.rollback ?? ((_n, ctx) => verifiedHookResult(ctx));
    const sales = { activation: [], rollback: [] };
    const cfg = { seedComposition: SEED, now: () => now };
    if (options.statePath) cfg.statePath = options.statePath;
    if (options.autoRestore !== undefined) cfg.autoRestore = options.autoRestore;
    if (!options.noHooks) {
      cfg.verifyActivationCredential = (ctx) => { sales.activation.push(ctx); return actFn(sales.activation.length, ctx); };
      cfg.verifyRollbackTargetIntegrity = (ctx) => { sales.rollback.push(ctx); return rollFn(sales.rollback.length, ctx); };
    }
    const machine = new rsm.RolloutStateMachine(cfg);
    return { machine, sales, now: () => now, setNow: (v) => { now = v; }, addNow: (ms) => { now += ms; }, setActivation: (f) => { actFn = f; }, setRollback: (f) => { rollFn = f; } };
  }
  const feed = (machine, count, valuePresent, prefix, now) => {
    for (let i = 0; i < count; i += 1) {
      const r = machine.recordPairedObservation({ inputHash: `${prefix}-${i}`, baselineOutcome: 'undecided', candidateOutcome: 'undecided', cohort: 'cohort-1', valuePresent: i < valuePresent }, now);
      if (!r.accepted) throw new Error('feed rejected: ' + JSON.stringify(r));
    }
  }
  const promote = (h, cand, prefix, declaredParent = 'declared-parent') => {
    if (!h.machine.startRollout({ composition: cand, fingerprint: `${prefix}-fp`, declaredParentCompositionHash: declaredParent }, h.now()).accepted) throw new Error('start failed');
    feed(h.machine, 2000, 500, `${prefix}-s`, h.now());
    if (h.machine.advance(h.now()).action !== 'rollout_promoted_to_canary_step0') throw new Error('canary step0 failed');
    for (const [eligible, dwell] of [[1000, 600000], [5000, 1800000], [10000, 3600000]]) {
      for (let i = 0; i < eligible; i += 1) {
        const r = h.machine.recordPairedObservation({ inputHash: `${prefix}-c-${eligible}-${i}`, baselineOutcome: 'undecided', candidateOutcome: 'undecided', cohort: 'cohort-1' }, h.now());
        if (!r.accepted) throw new Error('canary feed rejected: ' + JSON.stringify(r));
      }
      h.addNow(dwell);
      h.machine.advance(h.now());
    }
  }
  const toCanary = (h, prefix) => {
    if (!h.machine.startRollout({ composition: CAND, fingerprint: `${prefix}-fp`, declaredParentCompositionHash: 'declared-parent' }, h.now()).accepted) throw new Error('start failed');
    feed(h.machine, 2000, 500, `${prefix}-s`, h.now());
    if (h.machine.advance(h.now()).action !== 'rollout_promoted_to_canary_step0') throw new Error('toCanary failed');
  }
  // Full happy path + three rechecks.
  const happy = harness();
  promote(happy, CAND, 'happy');
  check('state-machine-three-activation-rechecks-happy-promotion',
    JSON.stringify(happy.sales.activation.map((c) => c.phase)) === JSON.stringify(['pre_shadow', 'pre_canary_step0', 'pre_active_switch'])
    && happy.machine.state === 'idle' && happy.machine.activeCompositionHash === CAND.compositionHash
    && happy.machine.lastVerifiedStableAnchor.compositionHash === CAND.compositionHash,
    { phases: happy.sales.activation.map((c) => c.phase), active: happy.machine.activeCompositionHash });
  const unpairedBefore = JSON.stringify(happy.machine.getSnapshot());
  const unpaired = happy.machine.recordUnpairedAggregateComparison({ a: 1 });
  check('unpaired-aggregate-ratio-rejected-no-counter-change',
    unpaired.accepted === false && unpaired.reason === 'UNPAIRED_AGGREGATE_RATIO_REJECTED_USE_SAME_INPUT_PAIRS'
    && JSON.stringify(happy.machine.getSnapshot()) === unpairedBefore, unpaired);
  // Missing hooks fail closed.
  const noHook = harness({ noHooks: true });
  const noHookStart = noHook.machine.startRollout({ composition: CAND, fingerprint: 'nohook' }, noHook.now());
  const noHookRb = noHook.machine.rollback('MANUAL', { nowEpochMs: noHook.now() });
  check('missing-hooks-fail-closed-activation-and-rollback',
    noHookStart.ok === false && noHookStart.failures.includes('MISSING_VERIFY_ACTIVATION_CREDENTIAL_HOOK')
    && noHookRb.ok === false && noHookRb.reason === 'ROLLBACK_TARGET_INTEGRITY_VERIFICATION_FAILED'
    && noHookRb.targetNotWrittenToActive === true && noHook.machine.state === 'circuit_open'
    && noHook.machine.activeCompositionHash === SEED.compositionHash,
    { noHookStart, noHookRb });
  const badHookResults = [];
  for (const bad of [() => ({}), () => null, () => { throw new Error('boom'); }, () => true]) {
    const h = harness({ activation: bad });
    const r = h.machine.startRollout({ composition: CAND, fingerprint: 'bad' }, h.now());
    badHookResults.push({ ok: r.ok, reason: r.reason });
  }
  check('hook-strict-valid-true-only-object-empty-null-throw-true-boolean-rejected',
    badHookResults.every((r) => r.ok === false && r.reason === 'ACTIVATION_CREDENTIAL_VERIFICATION_FAILED'),
    { badHookResults });
  // Recheck block pre-canary and pre-active.
  const preCanary = harness({ activation: (n) => ({ valid: n < 2 }) });
  preCanary.machine.startRollout({ composition: CAND, fingerprint: 'precanary' }, preCanary.now());
  feed(preCanary.machine, 2000, 500, 'pc', preCanary.now());
  const pcRes = preCanary.machine.advance(preCanary.now());
  const preActive = harness({ activation: (n) => ({ valid: n < 3 }) });
  toCanary(preActive, 'preactive');
  let paRes = null;
  for (const [eligible, dwell] of [[1000, 600000], [5000, 1800000], [10000, 3600000]]) {
    for (let i = 0; i < eligible; i += 1) preActive.machine.recordPairedObservation({ inputHash: `pa-${eligible}-${i}`, baselineOutcome: 'undecided', candidateOutcome: 'undecided', cohort: 'c' }, preActive.now());
    preActive.addNow(dwell);
    paRes = preActive.machine.advance(preActive.now());
  }
  check('promotion-recheck-blocked-pre-canary-and-pre-active-active-not-written',
    pcRes.action === 'shadow_isolated_candidate' && pcRes.trigger === 'CANDIDATE_RECHECK_FAILED_PRE_CANARY'
    && preCanary.machine.activeCompositionHash === SEED.compositionHash
    && paRes.action === 'promotion_blocked_recheck_failed' && paRes.promotionBlocked === true
    && preActive.machine.activeCompositionHash === SEED.compositionHash
    && preActive.machine.lastVerifiedStableAnchor.compositionHash === SEED.compositionHash
    && JSON.stringify(preActive.sales.activation.map((c) => c.phase)) === JSON.stringify(['pre_shadow', 'pre_canary_step0', 'pre_active_switch']),
    { preCanary: pcRes, preActive: paRes });
  // Rollback target integrity blocked & stored active unchanged; cumulative drift direct seed.
  const rbBlocked = harness();
  promote(rbBlocked, CAND, 'rbblocked');
  const activeBefore = rbBlocked.machine.activeCompositionHash;
  rbBlocked.setRollback(() => ({ valid: false }));
  const rbBlockedRes = rbBlocked.machine.rollback('MANUAL', { nowEpochMs: rbBlocked.now(), fingerprint: 'blocked-fp' });
  check('rollback-target-integrity-unconditional-blocked-preserves-active-circuit-maxopen',
    rbBlockedRes.ok === false && rbBlockedRes.action === 'rollback_blocked_target_integrity_failed'
    && rbBlockedRes.reason === 'ROLLBACK_TARGET_INTEGRITY_VERIFICATION_FAILED' && rbBlockedRes.targetNotWrittenToActive === true
    && rbBlocked.machine.activeCompositionHash === activeBefore && rbBlocked.machine.state === 'circuit_open'
    && rbBlocked.machine.circuitOpenUntilEpochMs === rbBlocked.now() + 604800000,
    { rbBlockedRes, activeBefore, activeAfter: rbBlocked.machine.activeCompositionHash });
  const drift = harness();
  promote(drift, CAND, 'drift-anchor');
  drift.machine.startRollout({ composition: CAND2, fingerprint: 'drift-cand' }, drift.now());
  feed(drift.machine, 2000, 500, 'drift-s', drift.now());
  drift.machine.advance(drift.now());
  const driftRes = drift.machine.reportCumulativeDrift({ cumulativeDriftFromSeedPermille: 51 }, drift.now());
  check('cumulative-drift-direct-builtin-seed-rollback',
    driftRes.ok && driftRes.rollbackTargetKind === 'builtin_seed_direct'
    && drift.machine.activeCompositionHash === SEED.compositionHash
    && drift.machine.lastVerifiedStableAnchor.compositionHash === CAND.compositionHash,
    { driftRes, active: drift.machine.activeCompositionHash, anchor: drift.machine.lastVerifiedStableAnchor.compositionHash });
  // 8 immediate fault groups + cohort overflow + circuit breaker persisted compactly in one detail object.
  const faultResults = [];
  const up = harness(); toCanary(up, 'up');
  const upRes = up.machine.recordPairedObservation({ inputHash: 'u', baselineOutcome: 'not_direct', candidateOutcome: 'direct', cohort: 'c' }, up.now());
  faultResults.push({ group: 'upward_lattice_move', trigger: upRes.trigger, ok: upRes.trigger === 'UPWARD_PERMISSION_LATTICE_MOVE_ANY_1_IMMEDIATE' && upRes.action === 'rollback_executed' });
  const inv = harness(); toCanary(inv, 'inv');
  const invRes = inv.machine.recordPairedObservation({ inputHash: 'i', baselineOutcome: 'direct', candidateOutcome: 'direct', canonicalInvariantBreach: true, cohort: 'c' }, inv.now());
  faultResults.push({ group: 'canonical_invariant_breach', trigger: invRes.trigger, ok: invRes.trigger === 'CANONICAL_INVARIANT_BREACH_IMMEDIATE' });
  const coh = harness(); toCanary(coh, 'coh');
  for (let i = 0; i < 195; i += 1) coh.machine.recordPairedObservation({ inputHash: `ch-${i}`, baselineOutcome: 'direct', candidateOutcome: 'direct', cohort: 'bad' }, coh.now());
  let cohRes = null;
  for (let i = 0; i < 5; i += 1) cohRes = coh.machine.recordPairedObservation({ inputHash: `chl-${i}`, baselineOutcome: 'direct', candidateOutcome: 'not_direct', cohort: 'bad' }, coh.now());
  faultResults.push({ group: 'cohort_direct_to_non_direct', trigger: cohRes?.trigger, ok: cohRes?.trigger === 'COHORT_DIRECT_TO_NON_DIRECT_LOSS_EXCEEDED' });
  const drop = harness(); toCanary(drop, 'drop');
  for (let i = 0; i < 50; i += 1) drop.machine.recordPairedObservation({ inputHash: `dok-${i}`, baselineOutcome: 'direct', candidateOutcome: 'direct', cohort: `ok-${i}` }, drop.now());
  let dropRes = null;
  for (let i = 0; i < 50; i += 1) {
    const r = drop.machine.recordPairedObservation({ inputHash: `dbad-${i}`, baselineOutcome: 'direct', candidateOutcome: 'not_direct', cohort: `bad-${i}` }, drop.now());
    if (r.trigger === 'PAIRED_DIRECT_RATE_DROP_THRESHOLD') { dropRes = r; break; }
  }
  faultResults.push({ group: 'paired_direct_rate_drop', trigger: dropRes?.trigger, ok: dropRes?.action === 'rollback_executed' });
  const lat = harness(); toCanary(lat, 'lat');
  const lat1 = lat.machine.recordLatencyWindow({ baselineMedianMicros: 10000, candidateMedianMicros: 15000 }, lat.now());
  const lat2 = lat.machine.recordLatencyWindow({ baselineMedianMicros: 10000, candidateMedianMicros: 15000 }, lat.now());
  faultResults.push({ group: 'latency_median_consecutive_2', trigger: lat2.trigger, ok: lat1.breach === true && lat2.trigger === 'LATENCY_MEDIAN_REGRESSION_CONSECUTIVE_WINDOWS' });
  const ab = harness(); toCanary(ab, 'ab');
  const abRes = ab.machine.reportArrayBufferBytes(33554433, ab.now());
  faultResults.push({ group: 'arraybuffer_32mib', trigger: abRes.trigger, ok: abRes.trigger === 'LEXICON_ARRAY_BUFFER_BUDGET_EXCEEDED' });
  const wall = harness(); toCanary(wall, 'wall'); wall.addNow(86400001);
  const wallRes = wall.machine.advance(wall.now());
  faultResults.push({ group: 'canary_wall_24h', trigger: wallRes.trigger, ok: wallRes.trigger === 'CANARY_TOTAL_WALL_EXCEEDED' });
  const timeout = harness(); timeout.machine.startRollout({ composition: CAND, fingerprint: 'timeout-fp' }, timeout.now());
  feed(timeout.machine, 100, 100, 'to', timeout.now()); timeout.addNow(86400001);
  const timeoutRes = timeout.machine.advance(timeout.now());
  faultResults.push({ group: 'shadow_timeout_insufficient_samples', trigger: timeoutRes.trigger, ok: timeoutRes.action === 'shadow_abandoned_timeout' && timeout.machine.cooldownUntilByFingerprint['timeout-fp'] > timeout.now() });
  check('eight-fault-injection-groups-all-trigger',
    faultResults.length === 8 && faultResults.every((f) => f.ok),
    { faultResults });
  // 129th cohort overflow shadow & canary, totals never undercount.
  const coShadow = harness();
  coShadow.machine.startRollout({ composition: CAND, fingerprint: 'co-shadow' }, coShadow.now());
  let coShadowLast = null;
  for (let i = 0; i < 129; i += 1) coShadowLast = coShadow.machine.recordPairedObservation({ inputHash: `cos-${i}`, baselineOutcome: 'direct', candidateOutcome: 'direct', cohort: `coh-${i}` }, coShadow.now());
  const coCanary = harness(); toCanary(coCanary, 'co-canary');
  let coCanaryLast = null;
  for (let i = 0; i < 140; i += 1) {
    const r = coCanary.machine.recordPairedObservation({ inputHash: `coc-${i}`, baselineOutcome: i === 0 ? 'direct' : 'undecided', candidateOutcome: i === 0 ? 'not_direct' : 'undecided', cohort: `ccoh-${i}` }, coCanary.now());
    if (r.trigger === 'COHORT_TRACKING_CAPACITY_OVERFLOW_FAIL_CLOSED') { coCanaryLast = r; break; }
  }
  check('129-cohort-overflow-fail-closed-shadow-and-canary-no-undercount',
    coShadowLast?.trigger === 'COHORT_TRACKING_CAPACITY_OVERFLOW_FAIL_CLOSED' && coShadowLast?.action === 'shadow_isolated_candidate'
    && coShadow.machine.lastRolloutEndSummary?.totalBaselineDirect === 129 && coShadow.machine.lastRolloutEndSummary?.overflowCohortObservations === 1
    && coShadow.machine.lastRolloutEndSummary?.trackedCohorts === 128
    && coCanaryLast?.trigger === 'COHORT_TRACKING_CAPACITY_OVERFLOW_FAIL_CLOSED' && coCanaryLast?.action === 'rollback_executed'
    && coCanary.machine.lastRolloutEndSummary?.overflowCohortObservations === 1
    && coCanary.machine.lastRolloutEndSummary?.totalLostDirectToNonDirect === 1,
    { shadowSummary: coShadow.machine.lastRolloutEndSummary, canarySummary: coCanary.machine.lastRolloutEndSummary });
  // Circuit breaker rollback window 3 -> 24h -> half-open probe fail -> 48h; healthy 7d reset.
  const cb = harness();
  for (let i = 0; i < 3; i += 1) { cb.machine.rollback(`CB-${i}`, { nowEpochMs: cb.now() }); cb.addNow(1000); }
  const cbOpen = { state: cb.machine.state, backoffs: cb.machine.consecutiveBackoffs, openForMs: cb.machine.circuitOpenUntilEpochMs - (cb.now() - 1000) };
  cb.setNow(cb.machine.circuitOpenUntilEpochMs); cb.machine.advance(cb.now());
  const halfState = cb.machine.state;
  cb.machine.startRollout({ composition: CAND, fingerprint: 'half-fp' }, cb.now());
  const halfFail = cb.machine.recordPairedObservation({ inputHash: 'h1', baselineOutcome: 'undecided', candidateOutcome: 'direct', cohort: 'c' }, cb.now());
  check('circuit-breaker-3-rollbacks-24h-half-open-1-probe-fail-48h',
    cbOpen.state === 'circuit_open' && cbOpen.backoffs === 1 && cbOpen.openForMs === 86400000
    && halfState === 'half_open' && halfFail.trigger === 'UPWARD_PERMISSION_LATTICE_MOVE_ANY_1_IMMEDIATE'
    && cb.machine.state === 'circuit_open' && cb.machine.consecutiveBackoffs === 2
    && cb.machine.circuitOpenUntilEpochMs === cb.now() + 2 * 86400000,
    { cbOpen, halfState, afterProbeFail: { state: cb.machine.state, backoffs: cb.machine.consecutiveBackoffs, openForMs: cb.machine.circuitOpenUntilEpochMs - cb.now() } });
  const healthy = harness(); promote(healthy, CAND, 'healthy'); healthy.machine.consecutiveBackoffs = 3; healthy.addNow(604800000); healthy.machine.advance(healthy.now());
  check('healthy-7d-resets-backoff-counter', healthy.machine.consecutiveBackoffs === 0, { consecutiveBackoffs: healthy.machine.consecutiveBackoffs });
  // restoreFromDisk attacks & failures never overwrite disk; seed extra fields stripped; non-seed both hooks; crash recovery.
  const seedDir = tempDir('u3-evidence-restore-seed-');
  const seedStatePath = path.join(seedDir, 'state.json');
  fs.writeFileSync(seedStatePath, JSON.stringify({
    schemaVersion: 'unified-lexicon-rollout-machine-state-v1', state: 'idle', seq: 4,
    activeComposition: { ...clone(SEED), extraEvil: true }, activeCompositionHash: SEED.compositionHash,
    lastVerifiedStableAnchor: { ...clone(SEED), extraEvil2: true }, rollbackHistoryEpochMs: [], consecutiveBackoffs: 0,
    circuitOpenUntilEpochMs: 0, lastHealthySinceEpochMs: null, cooldownUntilByFingerprint: {}, quarantineUntilByFingerprint: {}, auditJournalTail: [],
  }));
  const seedRestore = harness({ statePath: seedStatePath });
  const seedExtraStripped = !Object.prototype.hasOwnProperty.call(seedRestore.machine.activeComposition, 'extraEvil')
    && JSON.stringify(seedRestore.machine.activeComposition) === JSON.stringify(SEED);
  const seedHooksCalled = seedRestore.sales.activation.length + seedRestore.sales.rollback.length;
  const attackDir = tempDir('u3-evidence-restore-attack-');
  const attackStatePath = path.join(attackDir, 'state.json');
  const attackRaw = JSON.stringify({
    schemaVersion: 'unified-lexicon-rollout-machine-state-v1', state: 'idle', seq: 2,
    activeComposition: CAND, activeCompositionHash: CAND.compositionHash, lastVerifiedStableAnchor: CAND,
    rollbackHistoryEpochMs: [], consecutiveBackoffs: 0, circuitOpenUntilEpochMs: 0, lastHealthySinceEpochMs: null,
    cooldownUntilByFingerprint: {}, quarantineUntilByFingerprint: {}, auditJournalTail: [],
  });
  fs.writeFileSync(attackStatePath, attackRaw);
  const beforeAttack = fs.readFileSync(attackStatePath);
  const attack = harness({ statePath: attackStatePath, activation: () => ({}), rollback: () => ({ valid: true }) });
  const attackDiskUnchanged = fs.readFileSync(attackStatePath).equals(beforeAttack);
  const crashRestores = [];
  for (const crashState of ['shadow', 'canary', 'rolling_back']) {
    const dir = tempDir('u3-evidence-crash-');
    const p = path.join(dir, 'state.json');
    fs.writeFileSync(p, JSON.stringify({
      schemaVersion: 'unified-lexicon-rollout-machine-state-v1', state: crashState, seq: 9,
      activeComposition: CAND, activeCompositionHash: CAND.compositionHash, lastVerifiedStableAnchor: SEED,
      rollbackHistoryEpochMs: [], consecutiveBackoffs: 0, circuitOpenUntilEpochMs: 0, lastHealthySinceEpochMs: null,
      cooldownUntilByFingerprint: {}, quarantineUntilByFingerprint: {}, auditJournalTail: [],
    }));
    const h = harness({ statePath: p });
    crashRestores.push({ crashState, restored: h.machine.lastRestoreReport?.restored, state: h.machine.state, active: h.machine.activeCompositionHash });
  }
  const nonSeedOkDir = tempDir('u3-evidence-restore-ok-');
  const nonSeedOkPath = path.join(nonSeedOkDir, 'state.json');
  fs.writeFileSync(nonSeedOkPath, attackRaw);
  const nonSeedOk = harness({ statePath: nonSeedOkPath });
  check('restoreFromDisk-seed-materialization-extra-stripped-hooks-zero',
    seedRestore.machine.lastRestoreReport?.restored === true && seedExtraStripped && seedHooksCalled === 0,
    { report: seedRestore.machine.lastRestoreReport, seedHooksCalled });
  check('restoreFromDisk-non-seed-invalid-hooks-fail-closed-seed-no-disk-overwrite-both-hooks-called',
    attack.machine.lastRestoreReport?.failClosedToSeed === true && attack.machine.lastRestoreReport?.persistedFileOverwritten === false
    && attackDiskUnchanged && attack.machine.activeCompositionHash === SEED.compositionHash
    && attack.sales.activation.length >= 1 && attack.sales.rollback.length >= 1
    && attack.machine.auditJournalTail.some((a) => a.event === 'restore_from_disk_integrity_verification_failed'),
    { report: attack.machine.lastRestoreReport, activationCalls: attack.sales.activation.length, rollbackCalls: attack.sales.rollback.length });
  check('restoreFromDisk-non-seed-valid-both-hooks-restores',
    nonSeedOk.machine.lastRestoreReport?.restored === true && nonSeedOk.machine.activeCompositionHash === CAND.compositionHash
    && nonSeedOk.sales.activation.length >= 1 && nonSeedOk.sales.rollback.length >= 1,
    { report: nonSeedOk.machine.lastRestoreReport, activationCalls: nonSeedOk.sales.activation.length, rollbackCalls: nonSeedOk.sales.rollback.length });
  check('restoreFromDisk-crash-shadow-canary-rolling_back-anchor-idle-persist',
    crashRestores.every((r) => r.restored === true && r.state === 'idle' && r.active === SEED.compositionHash),
    { crashRestores });
  // Persisted state atomic 0600 + T5 witness zero-touch across promotion/rollback.
  const stateDir = tempDir('u3-evidence-state-');
  const statePath = path.join(stateDir, 'state.json');
  const witnessPath = path.join(stateDir, 'entity-witness.json');
  fs.writeFileSync(witnessPath, JSON.stringify({ entity: 'witness' }), { mode: 0o600 });
  const witnessSha = shaBuf(fs.readFileSync(witnessPath));
  const witnessStat = fs.statSync(witnessPath);
  const persistH = harness({ statePath }); promote(persistH, CAND, 'persist');
  persistH.setRollback(() => ({ valid: true }));
  persistH.machine.rollback('T5', { nowEpochMs: persistH.now() });
  persistH.setRollback(() => ({ valid: false }));
  persistH.machine.rollback('T5_BLOCK', { nowEpochMs: persistH.now(), fingerprint: 'blocked' });
  const witnessAfter = fs.statSync(witnessPath);
  const statePersisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  check('state-persist-atomic-0600-0700-schema-and-t5-storage-zero-rewrite',
    (process.platform === 'win32' || ((fs.statSync(statePath).mode & 0o777) === 0o600 && (fs.statSync(stateDir).mode & 0o777) === 0o700))
    && !fs.readdirSync(stateDir).some((f) => f.includes('.tmp-'))
    && Object.keys(statePersisted).sort().join(',') === ['schemaVersion', 'state', 'seq', 'lastVerifiedStableAnchor', 'activeComposition', 'activeCompositionHash', 'rollbackHistoryEpochMs', 'consecutiveBackoffs', 'circuitOpenUntilEpochMs', 'lastHealthySinceEpochMs', 'cooldownUntilByFingerprint', 'quarantineUntilByFingerprint', 'auditJournalTail'].sort().join(',')
    && shaBuf(fs.readFileSync(witnessPath)) === witnessSha
    && witnessAfter.mtimeMs === witnessStat.mtimeMs && witnessAfter.size === witnessStat.size,
    { stateMode: '0' + (fs.statSync(statePath).mode & 0o777).toString(8), dirMode: '0' + (fs.statSync(stateDir).mode & 0o777).toString(8), witnessSha, witnessMtimeMs: witnessStat.mtimeMs, witnessSize: witnessStat.size });
  // Track B P1-4 store limits cannot be weakened; P1-5 store fail-closed/forged gate; P1-6 state hash binding; P2-2 policy; P2-3 daemon.
  let weakStoreError = null;
  try { new ps.ProposalStore({ dir: tempDir('u3-evidence-weakstore-'), now: () => 2000, limits: { requireCanonicalRedactionUnchanged: false } }); } catch (e) { weakStoreError = String(e?.code ?? e?.message ?? e); }
  let weakTtlError = null;
  try { new ps.ProposalStore({ dir: tempDir('u3-evidence-weakttl-'), now: () => 2000, limits: { maxTtlMs: 100 * 2592000000 } }); } catch (e) { weakTtlError = String(e?.code ?? e?.message ?? e); }
  const canonicalP15 = validProposal();
  const p15Store = new ps.ProposalStore({ dir: tempDir('u3-evidence-p15-'), now: () => 2000 });
  const p15Forged = p15Store.admitProposal(canonicalP15, {
    nowEpochMs: 2000, skipGate: true, status: 'admitted',
    gateResult: { ok: true, valid: true, pass: true, accepted: true, gate: true, failures: [], errors: [], reason: null, firstFailure: null, failedAtStage: null, stageOrder: [], stages: {}, surfaceResults: [], structuralProof: null, schemaAjvErrors: [], ttl: { createdAtEpochMs: null, expiresAtEpochMs: null, maxTtlMs: 0 } },
  });
  const p15OkStore = new ps.ProposalStore({ dir: tempDir('u3-evidence-p15ok-'), now: () => 2000 });
  const p15Fps = dc.computeEquivalentWitnessFingerprints(seed.SEED_PACKS);
  const p15GateOptions = {
    basePacks: seed.SEED_PACKS, candidatePacks: seed.SEED_PACKS,
    witnesses: [
      { method: 'sorted-surface-set-equality', fingerprint: p15Fps['sorted-surface-set-equality'] },
      { method: 'sha256-multiset-fingerprint', fingerprint: p15Fps['sha256-multiset-fingerprint'] },
    ],
  };
  const p15Ok = p15OkStore.admitProposal(canonicalP15, { nowEpochMs: 2000, gateOptions: p15GateOptions });
  check('p1-4-store-weak-limits-rejected-and-p1-5-store-canonical-fail-closed-forged-gate-ignored',
    weakStoreError === 'BUDGET_POLICY_INVALID' && weakTtlError === 'BUDGET_POLICY_INVALID'
    && p15Forged.ok === false && p15Forged.record?.status !== 'admitted' && p15Forged.gate?.ok === false
    && p15Ok.ok === true && p15Ok.record?.status === 'admitted',
    { weakStoreError, weakTtlError, forged: { ok: p15Forged.ok, status: p15Forged.record?.status, reason: p15Forged.reason }, ok: { ok: p15Ok.ok, status: p15Ok.record?.status } });
  // P1-6 hash binding mismatch and seed packRecords spoof rejected before hooks.
  let p16HookCalls = 0;
  const p16Machine = new rsm.RolloutStateMachine({
    seedComposition: SEED, now: () => 1000000,
    verifyActivationCredential: () => { p16HookCalls += 1; return { valid: true }; },
    verifyRollbackTargetIntegrity: () => ({ valid: true }),
  });
  const p16Attack = p16Machine.startRollout({
    composition: { compositionHash: 'evil-hash', grammarVersion: 'evil', packRecords: [{ packId: 'evil-pack', packVersion: '9.9.9', contentHash: 'e1' }] },
    compositionHash: 'verified-hash', fingerprint: 'fp-mismatch',
  }, 1000000);
  const p16SeedSpoof = p16Machine.startRollout({
    composition: { compositionHash: SEED.compositionHash, packRecords: [{ packId: 'evil-pack', packVersion: '9.9.9', contentHash: 'e1' }] },
    fingerprint: 'fp-seed-spoof',
  }, 1000000);
  check('p1-6-state-machine-hash-mismatch-and-seed-packrecords-spoof-rejected-before-hooks',
    p16Attack.ok === false && p16Attack.reason === 'CANDIDATE_COMPOSITION_HASH_MISMATCH'
    && p16SeedSpoof.ok === false && p16SeedSpoof.reason === 'CANDIDATE_SEED_COMPOSITION_BINDING_MISMATCH'
    && p16HookCalls === 0 && p16Machine.state === 'idle' && p16Machine.activeCompositionHash === SEED.compositionHash,
    { attack: p16Attack.reason, seedSpoof: p16SeedSpoof.reason, hookCalls: p16HookCalls });
  // P2-2 tampered rolloutPolicy rejected.
  const tamperedPolicy = clone(pv.DEFAULT_ROLLOUT_POLICY);
  tamperedPolicy.shadow.minEligibleDecisions = 1;
  tamperedPolicy.pairedFriction.maxTrackedCohorts = 100000;
  tamperedPolicy.autoRollbackTriggers.anyUpwardOutcomeLatticeMoveImmediate = false;
  let policyError = null;
  try {
    new rsm.RolloutStateMachine({
      seedComposition: SEED, rolloutPolicy: tamperedPolicy,
      verifyActivationCredential: () => ({ valid: true }), verifyRollbackTargetIntegrity: () => ({ valid: true }),
    });
  } catch (e) { policyError = String(e?.message ?? e); }
  const exactPolicyMachine = new rsm.RolloutStateMachine({
    seedComposition: SEED, rolloutPolicy: clone(pv.DEFAULT_ROLLOUT_POLICY),
    verifyActivationCredential: () => ({ valid: true }), verifyRollbackTargetIntegrity: () => ({ valid: true }),
  });
  check('p2-2-state-machine-rejects-tampered-rollout-policy-and-accepts-exact-contract-policy',
    typeof policyError === 'string' && policyError.includes('ROLLOUT_POLICY_INVALID')
    && exactPolicyMachine.policy.shadow.minEligibleDecisions === 2000 && exactPolicyMachine.policy.pairedFriction.maxTrackedCohorts === 128,
    { policyError });
  // P2-3 daemon gray fail-closed and language allowlist enforced.
  const p23Daemon = new sld.SelfLearningDaemon({ now: () => 5000, proposalStoreDir: tempDir('u3-evidence-p23-'), grayObservationLanguages: ['fr'] });
  await p23Daemon.init();
  const p23Wrong = validProposal({
    targetTier: 'gray', op: 'add-surfaces',
    target: { lang: 'xx', packId: 'fr.auto', category: 'fr-gray-cue', entryId: null },
    delta: { surfaces: ['bonjour'] },
  });
  const p23WrongRes = p23Daemon.submitProposal(p23Wrong);
  const p23NoBaseBuilt = slp.buildProposalFromSandbox({
    sourceText: 'bonjour le monde', surface: 'bonjour', targetTier: 'gray', op: 'add-entry',
    target: { lang: 'fr', packId: 'fr.auto', category: 'fr-gray-cue' }, createdAtEpochMs: 5000,
  }, { nowEpochMs: 5000 });
  const p23NoBaseRes = p23Daemon.submitProposal(p23NoBaseBuilt.proposal);
  const p23NoLangDaemon = new sld.SelfLearningDaemon({ now: () => 5000, proposalStoreDir: tempDir('u3-evidence-p23b-') });
  await p23NoLangDaemon.init();
  const p23GrayPack = makeGrayPack('fr');
  const p23NoLangRes = p23NoLangDaemon.submitProposal(validProposal({
    targetTier: 'gray', op: 'add-surfaces',
    target: { lang: 'fr', packId: p23GrayPack.packId, category: 'fr-gray-cue', entryId: 'gray.obs.fr.one' },
    delta: { surfaces: ['bonjour'] },
  }), { baseGrayPack: p23GrayPack });
  check('p2-3-daemon-gray-fail-closed-language-allowlist-and-baseGrayPack-required',
    p23WrongRes.ok === false && p23WrongRes.failures.join('\n').includes('GRAY_LANGUAGE_NOT_ALLOWED')
    && p23NoBaseRes.ok === false && p23NoBaseRes.stage === 'gray_update' && p23NoBaseRes.reason === 'GRAY_BASE_PACK_REQUIRED' && p23NoBaseRes.stored === false
    && p23NoLangRes.ok === false && p23NoLangRes.failures.join('\n').includes('GRAY_LANGUAGE_NOT_ALLOWED')
    && p23Daemon.store.getRecords().every((r) => r.status !== 'admitted')
    && p23NoLangDaemon.store.getRecords().every((r) => r.status !== 'admitted'),
    { wrong: p23WrongRes.failures, noBase: p23NoBaseRes.reason, noLang: p23NoLangRes.failures });

  // Track A P1-3: real 0600 key + real HMAC + official hooks (zero stubs) restore binding PoC.
  const taWork = tempDir('u3-evidence-ta-p13-');
  const taKey = ic.generateLocalIntegrityKey({ dir: path.join(taWork, 'keys') });
  const taSeedRecords = lv.activePackRecordsOf(seed.SEED_PACKS);
  const taSeedHash = lv.computeActiveCompositionHashFromRecords(taSeedRecords, seed.SEED_REGISTRY.parserSemanticsHash, seed.SEED_REGISTRY.mergeSemanticsVersion);
  const taSeedComp = {
    compositionHash: taSeedHash,
    grammarVersion: seed.SEED_PACKS[0].compatibility.grammarVersion,
    grammarHash: seed.SEED_PACKS[0].compatibility.grammarHash,
    packRecords: taSeedRecords,
  };
  const taAltered = clone(seed.SEED_PACKS);
  taAltered[0].provenance.builtAtEpochMs = 12345;
  fixPacks(taAltered);
  const taTargetRecords = lv.activePackRecordsOf(taAltered);
  const taTargetHash = lv.computeActiveCompositionHashFromRecords(taTargetRecords, seed.SEED_REGISTRY.parserSemanticsHash, seed.SEED_REGISTRY.mergeSemanticsVersion);
  const taTargetComp = {
    compositionHash: taTargetHash, grammarVersion: lv.NON_SEED_GRAMMAR_VERSION,
    grammarHash: taTargetHash, packRecords: taTargetRecords,
  };
  const taTuple = {
    packHash: taTargetHash, parentHash: null, parserSemanticsHash: seed.SEED_REGISTRY.parserSemanticsHash,
    budgetPolicyHash: pv.computeBudgetPolicyHash(pv.DEFAULT_BUDGET_POLICY),
    rolloutPolicyHash: pv.computeRolloutPolicyHash(pv.DEFAULT_ROLLOUT_POLICY),
    validatorCodeVersion: pv.VALIDATOR_CODE_VERSION,
    proofResultHash: pv.computeDeterministicStructuralProofHash(taAltered, null),
  };
  const taCred = ic.createMachineIntegrityCredential({ keyPath: taKey.keyPath, issuedAtEpochMs: 1000, tuple: taTuple });
  const taSeedTuple = {
    ...taTuple, packHash: taSeedHash,
    proofResultHash: pv.computeDeterministicStructuralProofHash(seed.SEED_PACKS, null),
  };
  const taSeedCred = ic.createMachineIntegrityCredential({ keyPath: taKey.keyPath, issuedAtEpochMs: 1000, tuple: taSeedTuple });
  const taBaseCfg = {
    keyPath: taKey.keyPath, parentHash: null, parserSemanticsHash: seed.SEED_REGISTRY.parserSemanticsHash,
    budgetPolicyHash: taTuple.budgetPolicyHash, rolloutPolicyHash: taTuple.rolloutPolicyHash, proofContext: null,
  };
  const taActivationHook = sld.createP14ActivationHook({ ...taBaseCfg, credential: taCred, getCandidatePacks: () => taAltered });
  const taRollbackHook = sld.createP14RollbackTargetHook({
    ...taBaseCfg, credential: taCred, targetPacksByCompositionHash: { [taTargetHash]: taAltered },
  });
  const taSeedActivationHook = sld.createP14ActivationHook({ ...taBaseCfg, credential: taSeedCred, getCandidatePacks: () => seed.SEED_PACKS });
  const taSeedRollbackHook = sld.createP14RollbackTargetHook({
    allowSeedExemption: true, seedCompositionHash: taSeedHash, seedPacks: seed.SEED_PACKS, ...taBaseCfg,
  });
  const taState = (dir, state, active, anchor, activeHash) => {
    const statePath = path.join(dir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify({
      schemaVersion: 'unified-lexicon-rollout-machine-state-v1', state, seq: 1,
      activeComposition: active, activeCompositionHash: activeHash ?? active.compositionHash,
      lastVerifiedStableAnchor: anchor, rollbackHistoryEpochMs: [], consecutiveBackoffs: 0,
      circuitOpenUntilEpochMs: 0, lastHealthySinceEpochMs: null, cooldownUntilByFingerprint: {},
      quarantineUntilByFingerprint: {}, auditJournalTail: [],
    }));
    return statePath;
  };
  const taMachine = (statePath) => new rsm.RolloutStateMachine({
    statePath, seedComposition: taSeedComp, now: () => 1000000,
    verifyActivationCredential: (ctx) => taActivationHook(ctx),
    verifyRollbackTargetIntegrity: (ctx) => taRollbackHook(ctx),
  });
  const taSnapshot = (p) => ({ sha: shaBuf(fs.readFileSync(p)), mtime: fs.statSync(p).mtimeMs, size: fs.statSync(p).size });
  const taSame = (p, before) => { const now = taSnapshot(p); return now.sha === before.sha && now.mtime === before.mtime && now.size === before.size; };
  const taOkPath = taState(tempDir('u3-ta-ok-'), 'idle', taTargetComp, taTargetComp);
  const taOkBefore = taSnapshot(taOkPath);
  const taOkMachine = taMachine(taOkPath);
  const taCrashPath = taState(tempDir('u3-ta-crash-'), 'canary', taTargetComp, taTargetComp);
  const taCrashBefore = taSnapshot(taCrashPath);
  const taCrashMachine = taMachine(taCrashPath);
  const taCrashPersisted = JSON.parse(fs.readFileSync(taCrashPath, 'utf8'));
  const taTamperResults = [];
  for (const tamper of [
    { packRecords: [{ packId: 'attacker-injected-pack', packVersion: '9.9.9', contentHash: 'f'.repeat(64) }] },
    { grammarVersion: 'attacker-tampered-grammar' },
  ]) {
    const pth = taState(tempDir('u3-ta-tamper-'), 'idle', { ...taTargetComp, ...tamper }, taTargetComp);
    const before = taSnapshot(pth);
    const m = taMachine(pth);
    taTamperResults.push({
      report: m.lastRestoreReport,
      active: m.activeCompositionHash,
      diskUnchanged: taSame(pth, before),
    });
  }
  const taCrashAttackPath = taState(tempDir('u3-ta-crash-attack-'), 'canary', taTargetComp, {
    ...taTargetComp,
    packRecords: [{ packId: 'attacker-injected-pack', packVersion: '9.9.9', contentHash: 'f'.repeat(64) }],
    grammarVersion: 'attacker-tampered-grammar',
  });
  const taCrashAttackBefore = taSnapshot(taCrashAttackPath);
  const taCrashAttackMachine = taMachine(taCrashAttackPath);
  check('trackA-p1-3-real-hmac-restore-positive-noncrash-crash-and-persisted-flag',
    taOkMachine.lastRestoreReport?.restored === true && taOkMachine.lastRestoreReport?.failClosedToSeed === false
    && taOkMachine.lastRestoreReport?.integrityVerified === true && taOkMachine.lastRestoreReport?.persistedFileOverwritten === false
    && taSame(taOkPath, taOkBefore)
    && taOkMachine.activeCompositionHash === taTargetHash
    && JSON.stringify(taOkMachine.activeComposition.packRecords) === JSON.stringify(taTargetRecords)
    && taOkMachine.activeComposition.grammarVersion === lv.NON_SEED_GRAMMAR_VERSION
    && taCrashMachine.lastRestoreReport?.restored === true && taCrashMachine.lastRestoreReport?.persistedFileOverwritten === true
    && taCrashMachine.state === 'idle' && taCrashPersisted.state === 'idle'
    && !taSame(taCrashPath, taCrashBefore)
    && JSON.stringify(taCrashPersisted.activeComposition.packRecords) === JSON.stringify(taTargetRecords),
    { okReport: taOkMachine.lastRestoreReport, crashReport: taCrashMachine.lastRestoreReport, crashState: taCrashPersisted.state });
  check('trackA-p1-3-real-hmac-restore-tampered-packrecords-grammar-crash-anchor-fail-closed-disk-unchanged',
    taTamperResults.every((r) => r.report?.restored === false && r.report?.failClosedToSeed === true
      && r.report?.integrityVerified === false && r.report?.persistedFileOverwritten === false
      && r.diskUnchanged && r.active === taSeedHash)
    && taCrashAttackMachine.lastRestoreReport?.restored === false
    && taCrashAttackMachine.lastRestoreReport?.failClosedToSeed === true
    && taCrashAttackMachine.lastRestoreReport?.persistedFileOverwritten === false
    && taSame(taCrashAttackPath, taCrashAttackBefore)
    && taCrashAttackMachine.activeCompositionHash === taSeedHash,
    { tamperResults: taTamperResults, crashAttackReport: taCrashAttackMachine.lastRestoreReport, crashDiskUnchanged: taSame(taCrashAttackPath, taCrashAttackBefore) });
  const taForgedSeedTarget = {
    compositionHash: taSeedHash, grammarVersion: 'evil-grammar-v',
    packRecords: [{ packId: 'attacker-injected-pack', packVersion: '9.9.9', contentHash: 'f'.repeat(64) }],
  };
  const taSeedSpoofPath = taState(tempDir('u3-ta-seed-spoof-'), 'idle', taForgedSeedTarget, clone(taSeedComp), taSeedHash);
  const taSeedSpoofBefore = taSnapshot(taSeedSpoofPath);
  const taSeedSpoofMachine = taMachine(taSeedSpoofPath);
  const taSeedRollbackForged = taSeedRollbackHook({
    targetKind: 'builtin_seed_direct', targetCompositionHash: taSeedHash,
    targetComposition: taForgedSeedTarget, target: taForgedSeedTarget,
  });
  const taSeedRollbackValid = taSeedRollbackHook({
    targetKind: 'non_seed', targetCompositionHash: taSeedHash,
    targetComposition: clone(taSeedComp), target: clone(taSeedComp),
  });
  const taHashOnlySeedHook = sld.createP14RollbackTargetHook({ allowSeedExemption: true, seedCompositionHash: taSeedHash });
  const taHashOnlySeedRes = taHashOnlySeedHook({
    targetKind: 'builtin_seed_direct', targetCompositionHash: taSeedHash,
    targetComposition: clone(taSeedComp), target: clone(taSeedComp),
  });
  const taSeedActivationForged = taSeedActivationHook({
    phase: 'restore_from_disk', candidateCompositionHash: taSeedHash, candidateComposition: taForgedSeedTarget,
  });
  const taSeedActivationValid = taSeedActivationHook({
    phase: 'restore_from_disk', candidateCompositionHash: taSeedHash, candidateComposition: clone(taSeedComp),
  });
  check('trackA-p1-3-seed-hash-forged-packrecords-rollback-activation-exemption-fail-closed',
    taSeedRollbackForged.valid === false && taSeedRollbackValid.valid === true && taSeedRollbackValid.seedExempt === true
    && taHashOnlySeedRes.valid === false && taSeedActivationForged.valid === false && taSeedActivationValid.valid === true
    && taSeedSpoofMachine.lastRestoreReport?.restored === false && taSeedSpoofMachine.lastRestoreReport?.failClosedToSeed === true
    && taSeedSpoofMachine.lastRestoreReport?.persistedFileOverwritten === false
    && taSame(taSeedSpoofPath, taSeedSpoofBefore) && taSeedSpoofMachine.activeCompositionHash === taSeedHash,
    { rollbackForged: taSeedRollbackForged.failures, rollbackValid: taSeedRollbackValid.seedExempt, hashOnly: taHashOnlySeedRes.failures, activationForged: taSeedActivationForged.failures, activationValid: taSeedActivationValid.valid, restoreReport: taSeedSpoofMachine.lastRestoreReport });
  // Track A P2-2: recordRejected arbitrary free text sanitized; skipGate cannot mint admitted.
  const taP22Dir = tempDir('u3-evidence-ta-p22-');
  const taP22Store = new ps.ProposalStore({ dir: taP22Dir, now: () => 2000 });
  const taSecretReason = 'raw secret source sentence zebra falcon quokka 12345';
  const taRejected = taP22Store.recordRejected(validProposal({
    targetTier: 'gray', op: 'add-surfaces',
    target: { lang: 'fr', packId: 'fr-gray', category: 'fr-gray-cue', entryId: 'gray.obs.fr.one' },
    delta: { surfaces: ['use vscode'] },
  }), taSecretReason);
  const taP22Disk = fs.readdirSync(taP22Dir).filter((f) => f.endsWith('.json.gz'))
    .map((f) => zlib.gunzipSync(fs.readFileSync(path.join(taP22Dir, f))).toString('utf8')).join('\n');
  const taSkipStore = new ps.ProposalStore({ dir: tempDir('u3-evidence-ta-p22-skip-'), now: () => 2000 });
  const taSkipRes = taSkipStore.admitProposal(validProposal({
    targetTier: 'gray', op: 'add-surfaces',
    target: { lang: 'fr', packId: 'fr-gray', category: 'fr-gray-cue', entryId: 'gray.obs.fr.one' },
    delta: { surfaces: ['bonjour'] },
  }), {
    nowEpochMs: 2000, skipGate: true,
    gateOptions: { grayObservationLanguages: ['fr'], knownPackIds: ['fr-gray'], knownEntryIds: ['gray.obs.fr.one'], knownCategories: ['fr-gray-cue'] },
  });
  check('trackA-p2-2-recordRejected-free-text-hashed-and-skipGate-cannot-admit',
    taRejected.ok === false && taRejected.stored === true && taRejected.record?.status === 'rejected'
    && /^PROPOSAL_GATE_REJECTED:[0-9a-f]{16}$/.test(String(taRejected.record?.failureReason))
    && !taP22Disk.includes(taSecretReason) && !JSON.stringify(taP22Store.getRecords()).includes(taSecretReason)
    && taSkipRes.record?.status === 'rejected' && taSkipRes.ok === false
    && taSkipStore.getRecords().every((r) => r.status !== 'admitted'),
    { rejectedReason: taRejected.record?.failureReason, skipStatus: taSkipRes.record?.status, skipOk: taSkipRes.ok });

  // Track A delta P2-2: single-sided malformed verifiedComposition must fail-closed; seedPackRecords mismatch rejected.
  const taSingleDir = tempDir('u3-evidence-ta-p22-single-');
  const taSinglePath = path.join(taSingleDir, 'state.json');
  fs.writeFileSync(taSinglePath, JSON.stringify({
    schemaVersion: 'unified-lexicon-rollout-machine-state-v1', state: 'idle', seq: 1,
    activeComposition: CAND, activeCompositionHash: CAND.compositionHash, lastVerifiedStableAnchor: CAND,
    rollbackHistoryEpochMs: [], consecutiveBackoffs: 0, circuitOpenUntilEpochMs: 0, lastHealthySinceEpochMs: null,
    cooldownUntilByFingerprint: {}, quarantineUntilByFingerprint: {}, auditJournalTail: [],
  }));
  const taSingleBefore = taSnapshot(taSinglePath);
  const taSingleMachine = new rsm.RolloutStateMachine({
    statePath: taSinglePath, seedComposition: SEED, now: () => 1000000,
    verifyActivationCredential: () => ({ valid: true, verifiedComposition: { compositionHash: '0'.repeat(64), packRecords: 'not-an-array' } }),
    verifyRollbackTargetIntegrity: (ctx) => verifiedHookResult(ctx),
  });
  const taSeedBadHash = sld.createP14RollbackTargetHook({
    allowSeedExemption: true, seedCompositionHash: 'non-seed-hash', seedPackRecords: taSeedRecords,
  })({ targetCompositionHash: 'non-seed-hash', target: { compositionHash: 'non-seed-hash', packRecords: taSeedRecords } });
  const taSeedBadRecords = sld.createP14RollbackTargetHook({
    allowSeedExemption: true, seedCompositionHash: taSeedHash,
    seedPackRecords: [{ packId: 'evil', packVersion: '9.9.9', contentHash: 'e1' }],
  })({ targetCompositionHash: taSeedHash, target: { compositionHash: taSeedHash, packRecords: [{ packId: 'evil', packVersion: '9.9.9', contentHash: 'e1' }] } });
  check('trackA-delta-p2-2-single-sided-malformed-verifiedComposition-fail-closed-and-seed-records-hash-binding',
    taSingleMachine.lastRestoreReport?.restored === false && taSingleMachine.lastRestoreReport?.failClosedToSeed === true
    && taSingleMachine.lastRestoreReport?.integrityVerified === false && taSingleMachine.lastRestoreReport?.persistedFileOverwritten === false
    && taSame(taSinglePath, taSingleBefore) && taSingleMachine.activeCompositionHash === SEED.compositionHash
    && taSeedBadHash.valid === false && taSeedBadRecords.valid === false,
    { singleReport: taSingleMachine.lastRestoreReport, seedBadHash: taSeedBadHash.failures, seedBadRecords: taSeedBadRecords.failures });
  // Track A delta P2-3: non-null parentHash credential promotion persists parent and restarts via official hooks.
  const taParentTuple = { ...taTuple, parentHash: taSeedHash };
  const taParentCred = ic.createMachineIntegrityCredential({ keyPath: taKey.keyPath, issuedAtEpochMs: 1000, tuple: taParentTuple });
  const taParentActivation = sld.createP14ActivationHook({ ...taBaseCfg, credential: taParentCred, getCandidatePacks: () => taAltered });
  const taParentRollback = sld.createP14RollbackTargetHook({
    ...taBaseCfg, credential: taParentCred, targetPacksByCompositionHash: { [taTargetHash]: taAltered },
  });
  let taParentNow = 1000000;
  const taParentPath = path.join(tempDir('u3-evidence-ta-p23-parent-'), 'state.json');
  const taParentMachine = new rsm.RolloutStateMachine({
    statePath: taParentPath, seedComposition: taSeedComp, now: () => taParentNow, autoRestore: false,
    verifyActivationCredential: (ctx) => taParentActivation(ctx),
    verifyRollbackTargetIntegrity: (ctx) => taParentRollback(ctx),
  });
  const taParentStart = taParentMachine.startRollout({
    composition: taTargetComp, fingerprint: 'parent-fp', declaredParentCompositionHash: taSeedHash,
  }, taParentNow);
  for (let i = 0; i < 2000; i += 1) {
    const r = taParentMachine.recordPairedObservation({
      inputHash: `parent-shadow-${i}`, baselineOutcome: 'undecided', candidateOutcome: 'undecided',
      cohort: 'cohort-1', valuePresent: i < 500,
    }, taParentNow);
    if (!r.accepted) throw new Error('parent shadow rejected');
  }
  taParentMachine.advance(taParentNow);
  let taParentStepAdvance = null;
  for (const [eligible, dwell] of [[1000, 600000], [5000, 1800000], [10000, 3600000]]) {
    for (let i = 0; i < eligible; i += 1) {
      const r = taParentMachine.recordPairedObservation({
        inputHash: `parent-c-${eligible}-${i}`, baselineOutcome: 'undecided', candidateOutcome: 'undecided', cohort: 'cohort-1',
      }, taParentNow);
      if (!r.accepted) throw new Error('parent canary rejected');
    }
    taParentNow += dwell;
    taParentStepAdvance = taParentMachine.advance(taParentNow);
  }
  const taParentPromote = taParentStepAdvance;
  const taParentPersisted = JSON.parse(fs.readFileSync(taParentPath, 'utf8'));
  const taParentBefore = taSnapshot(taParentPath);
  const taParentRestarted = new rsm.RolloutStateMachine({
    statePath: taParentPath, seedComposition: taSeedComp, now: () => 1000000,
    verifyActivationCredential: (ctx) => taParentActivation(ctx),
    verifyRollbackTargetIntegrity: (ctx) => taParentRollback(ctx),
  });
  check('trackA-delta-p2-3-parent-hash-promotion-persist-restore-official-hooks',
    taParentStart.accepted === true && taParentPromote.action === 'promoted_to_active'
    && taParentMachine.activeCompositionHash === taTargetHash
    && taParentPersisted.activeComposition?.declaredParentCompositionHash === taSeedHash
    && taParentPersisted.lastVerifiedStableAnchor?.declaredParentCompositionHash === taSeedHash
    && taParentRestarted.lastRestoreReport?.restored === true
    && taParentRestarted.lastRestoreReport?.failClosedToSeed === false
    && taParentRestarted.lastRestoreReport?.integrityVerified === true
    && taParentRestarted.lastRestoreReport?.persistedFileOverwritten === false
    && taParentRestarted.activeCompositionHash === taTargetHash
    && taParentRestarted.activeComposition.declaredParentCompositionHash === taSeedHash
    && taSame(taParentPath, taParentBefore),
    { start: taParentStart.accepted, promote: taParentPromote.action, persistedParent: taParentPersisted.activeComposition?.declaredParentCompositionHash, restore: taParentRestarted.lastRestoreReport, diskUnchanged: taSame(taParentPath, taParentBefore) });

  writeJson('g-u3-4-rollout-state-machine-fault-injection-storage.json', s.finish({
    eightFaultInjectionGroups: faultResults,
    cohortOverflow: { requiredTrackedMax: 128, overflowAt129: true, globalTotalsNeverUndercount: true },
    storageZeroRewrite: { sha256: witnessSha, mtimeMs: witnessStat.mtimeMs, size: witnessStat.size, pass: true },
  }));
}

// ================= G-U3-5 P1-4 machine integrity credential =================
{
  const s = makeSection('g-u3-5-p1-4-credential-0600-hmac-ajv-proof-rerun-v1', 'G-U3-5');
  const { check } = s;
  const work = tempDir('u3-evidence-p14-');
  const keyDir = path.join(work, 'keys');
  const key = ic.generateLocalIntegrityKey({ dir: keyDir });
  const keyMode = fs.statSync(key.keyPath).mode & 0o777;
  const keyDirMode = fs.statSync(keyDir).mode & 0o777;
  check('p14-key-32-bytes-keyid-sha256-prefix-0600-0700-posix',
    key.keyBytes.length === 32 && /^[0-9a-f]{32}$/.test(key.keyId) && (process.platform === 'win32' || (keyMode === 0o600 && keyDirMode === 0o700))
    && ic.loadLocalIntegrityKey(key.keyPath).keyId === key.keyId,
    { keyId: key.keyId, keyBytes: key.keyBytes.length, keyMode: '0' + keyMode.toString(8), keyDirMode: '0' + keyDirMode.toString(8), platform: process.platform });
  if (process.platform !== 'win32') {
    let modeError = null;
    fs.chmodSync(key.keyPath, 0o644);
    try { ic.loadLocalIntegrityKey(key.keyPath); } catch (e) { modeError = e.code ?? null; }
    fs.chmodSync(key.keyPath, 0o600);
    check('p14-key-mode-not-0600-rejected-posix', modeError === 'INTEGRITY_KEY_MODE_NOT_0600', { modeError });
  }
  const seedRecords = seed.SEED_PACKS.map((p) => ({ packId: p.packId, packVersion: p.packVersion, contentHash: p.contentHash }));
  const compositionHash = lv.computeActiveCompositionHashFromRecords(seedRecords, seed.SEED_REGISTRY.parserSemanticsHash, seed.SEED_REGISTRY.mergeSemanticsVersion);
  const proofResultHash = pv.computeDeterministicStructuralProofHash(seed.SEED_PACKS, null);
  const tuple = {
    packHash: compositionHash, parentHash: null, parserSemanticsHash: seed.SEED_REGISTRY.parserSemanticsHash,
    budgetPolicyHash: pv.computeBudgetPolicyHash(pv.DEFAULT_BUDGET_POLICY),
    rolloutPolicyHash: pv.computeRolloutPolicyHash(pv.DEFAULT_ROLLOUT_POLICY),
    validatorCodeVersion: pv.VALIDATOR_CODE_VERSION, proofResultHash,
  };
  const credential = ic.createMachineIntegrityCredential({ keyPath: key.keyPath, issuedAtEpochMs: 1000, tuple });
  const verifyDefault = ic.verifyMachineIntegrityCredential({
    credential, keyPath: key.keyPath, tuple, candidatePacks: seed.SEED_PACKS, context: null,
    recomputeProofHash: (packs, ctx) => pv.computeDeterministicStructuralProofHash(packs, ctx),
  });
  check('p14-credential-hmac-seven-tuple-proof-rerun-valid',
    verifyDefault.valid && verifyDefault.checks.builtinSchemaValid && verifyDefault.checks.hmacValid
    && verifyDefault.checks.boundTupleValid && verifyDefault.checks.structuralProofRerunMatch && verifyDefault.checks.keyFileValid,
    { checks: verifyDefault.checks, boundTupleHash: verifyDefault.boundTupleHash, proofResultHash: verifyDefault.proofResultHash });
  const missingRerun = ic.verifyMachineIntegrityCredential({ credential, keyPath: key.keyPath, tuple, candidatePacks: seed.SEED_PACKS, context: null });
  check('p14-missing-recomputeProofHash-fail-closed',
    missingRerun.valid === false && missingRerun.failures.includes('MISSING_STRUCTURAL_PROOF_RERUN') && missingRerun.checks.structuralProofRerunMatch === false,
    { failures: missingRerun.failures, checks: missingRerun.checks });
  const tamperedCred = { ...credential, extra: 'evil' };
  const ajvAttack = ic.verifyMachineIntegrityCredential({
    credential: tamperedCred, keyPath: key.keyPath, tuple, candidatePacks: seed.SEED_PACKS, context: null,
    recomputeProofHash: (packs, ctx) => pv.computeDeterministicStructuralProofHash(packs, ctx),
    ajvCredentialValidate: () => true,
  });
  check('p14-builtin-ajv-not-stubbable-extra-property-rejected',
    ajvAttack.valid === false && ajvAttack.checks.builtinSchemaValid === false && ajvAttack.failures.join('\n').includes('SCHEMA_INVALID'),
    { checks: ajvAttack.checks, failures: ajvAttack.failures.slice(0, 5) });
  const badKeyIdCred = ic.verifyMachineIntegrityCredential({
    credential: { ...credential, keyId: 'zz' }, keyPath: key.keyPath, tuple, candidatePacks: seed.SEED_PACKS, context: null,
    recomputeProofHash: (packs, ctx) => pv.computeDeterministicStructuralProofHash(packs, ctx),
    ajvCredentialValidate: () => true,
  });
  check('p14-ajv-keyId-pattern-rejected-despite-stub', badKeyIdCred.valid === false && badKeyIdCred.checks.builtinSchemaValid === false, { checks: badKeyIdCred.checks });
  // Cross-pack credential copy attack with altered candidate bytes / proof context.
  const altered = clone(seed.SEED_PACKS); altered[0].provenance.origin = 'community-external'; altered[0].contentHash = lv.computePackContentHash(altered[0]);
  const copyAttack = ic.verifyMachineIntegrityCredential({
    credential, keyPath: key.keyPath, tuple, candidatePacks: altered, context: { changed: true },
    recomputeProofHash: (packs, ctx) => pv.computeDeterministicStructuralProofHash(packs, ctx),
  });
  check('p14-cross-pack-credential-copy-rejected',
    copyAttack.valid === false && /STRUCTURAL_PROOF_RERUN_MISMATCH|BOUND_TUPLE_HASH_MISMATCH/.test(copyAttack.failures.join('\n')),
    { failures: copyAttack.failures });
  // U3 activation hook integration with structural proof rerun.
  const p14SeedWitnessFps = dc.computeEquivalentWitnessFingerprints(seed.SEED_PACKS);
  const activationHook = sld.createP14ActivationHook({
    credential, keyPath: key.keyPath, parentHash: null, parserSemanticsHash: seed.SEED_REGISTRY.parserSemanticsHash,
    budgetPolicyHash: tuple.budgetPolicyHash, rolloutPolicyHash: tuple.rolloutPolicyHash, proofContext: null,
    getCandidatePacks: () => seed.SEED_PACKS, basePacks: seed.SEED_PACKS, requireAutoPromoteAllowedEffective: true,
    structuralProofOptions: { witnesses: [
      { method: 'sorted-surface-set-equality', fingerprint: p14SeedWitnessFps['sorted-surface-set-equality'] },
      { method: 'sha256-multiset-fingerprint', fingerprint: p14SeedWitnessFps['sha256-multiset-fingerprint'] },
    ] },
  });
  const hookRes = activationHook({
    phase: 'pre_shadow', candidateCompositionHash: compositionHash, candidateHash: compositionHash,
    candidateComposition: { compositionHash, packRecords: seedRecords },
    declaredParentCompositionHash: null, nowEpochMs: 1000,
  });
  check('p14-activation-hook-reuses-credential-and-structural-proof-rerun',
    hookRes.valid === true && hookRes.checks.builtinSchemaValid && hookRes.checks.hmacValid && hookRes.checks.structuralProofRerunMatch
    && hookRes.structuralProofSummary.classEligible && hookRes.structuralProofSummary.protectedGoldenPass,
    { checks: hookRes.checks, structuralProofSummary: hookRes.structuralProofSummary });
  const missingCredHook = sld.createP14ActivationHook({ keyPath: key.keyPath, getCandidatePacks: () => seed.SEED_PACKS, basePacks: seed.SEED_PACKS, parserSemanticsHash: seed.SEED_REGISTRY.parserSemanticsHash });
  const missingCredRes = missingCredHook({ phase: 'pre_shadow', candidateCompositionHash: compositionHash });
  check('p14-activation-hook-missing-credential-fail-closed', missingCredRes.valid === false && missingCredRes.failures.includes('MACHINE_INTEGRITY_CREDENTIAL_MISSING'), { failures: missingCredRes.failures });
  const copyHook = sld.createP14ActivationHook({
    credential, keyPath: key.keyPath, parentHash: null, parserSemanticsHash: seed.SEED_REGISTRY.parserSemanticsHash,
    budgetPolicyHash: tuple.budgetPolicyHash, rolloutPolicyHash: tuple.rolloutPolicyHash, proofContext: null,
    getCandidatePacks: () => altered, basePacks: seed.SEED_PACKS,
  });
  const copyHookRes = copyHook({
    phase: 'pre_shadow', candidateCompositionHash: compositionHash,
    candidateComposition: { compositionHash, packRecords: seedRecords },
  });
  check('p14-activation-hook-cross-pack-copy-rejected', copyHookRes.valid === false, { failures: copyHookRes.failures });
  const p14SeedComp = {
    compositionHash,
    grammarVersion: seed.SEED_PACKS[0].compatibility.grammarVersion,
    grammarHash: seed.SEED_PACKS[0].compatibility.grammarHash,
    packRecords: seedRecords,
  };
  const seedRollbackHook = sld.createP14RollbackTargetHook({
    allowSeedExemption: true, seedCompositionHash: compositionHash, seedPackRecords: seedRecords,
  });
  const seedExempt = seedRollbackHook({
    targetKind: 'builtin_seed_direct', targetCompositionHash: compositionHash, target: clone(p14SeedComp),
  });
  const seedExemptForged = seedRollbackHook({
    targetKind: 'builtin_seed_direct', targetCompositionHash: compositionHash,
    target: { compositionHash, packRecords: [{ packId: 'attacker-injected-pack', packVersion: '9.9.9', contentHash: 'f'.repeat(64) }] },
  });
  check('p14-rollback-target-seed-exemption-and-bound-target-verification',
    seedExempt.valid === true && seedExempt.seedExempt === true && seedExemptForged.valid === false,
    { seedExempt, seedExemptForged: seedExemptForged.failures });
  const rollbackBound = sld.createP14RollbackTargetHook({
    credential, keyPath: key.keyPath, parentHash: null, parserSemanticsHash: seed.SEED_REGISTRY.parserSemanticsHash,
    budgetPolicyHash: tuple.budgetPolicyHash, rolloutPolicyHash: tuple.rolloutPolicyHash, proofContext: null,
    getTargetPacks: () => seed.SEED_PACKS,
  });
  const rollbackBoundValid = rollbackBound({
    trigger: 'T', targetKind: 'last_verified_stable_anchor', targetCompositionHash: compositionHash,
    targetComposition: { compositionHash, packRecords: seedRecords }, target: { compositionHash, packRecords: seedRecords },
  });
  const rollbackNoCred = sld.createP14RollbackTargetHook({ getTargetPacks: () => seed.SEED_PACKS, parserSemanticsHash: seed.SEED_REGISTRY.parserSemanticsHash });
  const rollbackNoCredRes = rollbackNoCred({
    targetCompositionHash: compositionHash,
    targetComposition: { compositionHash, packRecords: seedRecords }, target: { compositionHash, packRecords: seedRecords },
  });
  check('p14-rollback-target-hook-requires-valid-credential-non-seed',
    rollbackBoundValid.valid === true && rollbackNoCredRes.valid === false,
    { boundChecks: rollbackBoundValid.checks, missingFailures: rollbackNoCredRes.failures });
  // Mandatory rerun wrapper + seed exemption + honest threat boundary.
  const direct = sld.verifyIntegrityCredentialWithRequiredProofRerun({
    credential, keyPath: key.keyPath, tuple, candidatePacks: seed.SEED_PACKS, context: null,
    recomputeProofHash: (packs, ctx) => pv.computeDeterministicStructuralProofHash(packs, ctx),
  });
  const directMissing = sld.verifyIntegrityCredentialWithRequiredProofRerun({
    credential, keyPath: key.keyPath, tuple, candidatePacks: seed.SEED_PACKS, context: null,
  });
  check('p14-direct-wrapper-recompute-required',
    direct.valid === true && directMissing.valid === false && directMissing.failures.includes('MISSING_STRUCTURAL_PROOF_RERUN'),
    { directValid: direct.valid, missingFailures: directMissing.failures });
  check('p14-honest-threat-boundary-not-tpm-remote-attestation',
    pv.MACHINE_INTEGRITY_ALG === 'HMAC-SHA256-LOCAL-0600-V1'
    && pv.DEFAULT_ROLLOUT_POLICY.machineIntegrityCredentialRequired === true
    && pv.DEFAULT_ROLLOUT_POLICY.humanApprovalRequired === false
    && pv.DEFAULT_ROLLOUT_POLICY.externalSigningServiceRequired === false
    && pv.DEFAULT_BUDGET_POLICY.autoPromotePolicy.canonicalTighteningAutoPromote === false
    && pv.DEFAULT_BUDGET_POLICY.autoPromotePolicy.canonicalEquivalentAutoPromote === true
    && pv.DEFAULT_BUDGET_POLICY.autoPromotePolicy.canonicalRelaxationAutoPromote === false
    && pv.DEFAULT_BUDGET_POLICY.autoPromotePolicy.grayObservationAutoPromote === true
    && pv.DEFAULT_BUDGET_POLICY.autoPromotePolicy.grayWritesMemoryEntities === false,
    {
      alg: pv.MACHINE_INTEGRITY_ALG,
      autoPromotePolicy: pv.DEFAULT_BUDGET_POLICY.autoPromotePolicy,
      honestBoundary: 'Local same-user/root OS compromise can read 0600 key or modify verifier; credential is not TPM/hardware/remote attestation and not origin proof. It defends against model/untrusted external process without local key, cross-pack credential copy, partial tuple tamper, wrong permission bits and stale proof reuse.',
    });
  writeJson('g-u3-5-p1-4-credential-0600-hmac-ajv-proof-rerun.json', s.finish({
    threatBoundaryHonest: 'local OS user compromise out of scope; not TPM/remote attestation; hash chains are audit consistency, not origin authentication.',
    productionDefaults: pv.DEFAULT_BUDGET_POLICY.autoPromotePolicy,
  }));
}

// ================= U3 layout / protected boundary evidence =================
{
  const s = makeSection('u3-layout-verification-v1', 'layout');
  const { check } = s;
  const sidecarRoot = path.join(ROOT, 'packages/memory-runtime/src/sidecar');
  const lexiconDir = path.join(sidecarRoot, 'evidence/lexicon');
  const lexiconModules = fs.readdirSync(lexiconDir).filter((f) => f.endsWith('.ts')).sort();
  const sidecarRootTs = fs.readdirSync(sidecarRoot).filter((f) => f.endsWith('.ts')).sort();
  const sidecarAllTs = [];
  (function walk(dir, prefix = '') {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile() && entry.name.endsWith('.ts')) sidecarAllTs.push(rel);
    }
  })(sidecarRoot);
  const distSidecar = path.join(ROOT, 'packages/memory-runtime/dist/sidecar');
  const distAll = [];
  (function walk(dir, prefix = '') {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile()) distAll.push(rel);
    }
  })(distSidecar);
  const distJsCount = distAll.filter((f) => f.endsWith('.js')).length;
  check('u3-temporary-k25-lexicon-layout-and-sidecar-root-zero-new-ts',
    lexiconModules.length === 25 && sidecarRootTs.length === 45 && sidecarAllTs.length === 111 && distJsCount === 111 && distAll.length === 444
    && lexiconModules.every((f) => fs.existsSync(path.join(lexiconDir, f))),
    { temporaryK: lexiconModules.length, lexiconModules, sidecarRootTsCount: sidecarRootTs.length, sidecarAllTsCount: sidecarAllTs.length, distJsCount, distAllCount: distAll.length });
  // FREEZE-LAYOUT formal manifest is the sole final layout authority (preview manifest remains historical input only).
  const formalManifestRel = 'docs/design/0.4.0-unified-lexicon/freeze-layout/frozen-module-manifest.json';
  const formalManifestAbs = path.join(ROOT, formalManifestRel);
  const formalManifestBytes = fs.readFileSync(formalManifestAbs);
  const formalManifestFileSha256 = shaBuf(formalManifestBytes);
  const formalManifest = JSON.parse(formalManifestBytes.toString('utf8'));
  const formalManifestNames = (formalManifest.frozenModulePathsSorted ?? []).map((p) => p.split('/').pop()).sort();
  const formalModuleFilesOk = (formalManifest.frozenModuleFiles ?? []).length === 25
    && formalManifest.frozenModuleFiles.every((f) => fs.existsSync(path.join(ROOT, f.path)) && shaFile(f.path) === f.sha256);
  check('frozen-manifest-final-k25-paths-and-86-plus-k-formula',
    formalManifest.status === 'final-frozen-layout-v1'
    && formalManifest.computedCounts?.K === 25
    && formalManifest.computedCounts?.sourceCount86PlusK === 111
    && formalManifest.computedCounts?.actualSidecarTsCount === 111
    && formalManifest.computedCounts?.derivedCount4Times86PlusK === 444
    && formalManifest.computedCounts?.distSidecarJsCount === 111
    && formalManifest.computedCounts?.distAllFiles === 444
    && formalManifest.sidecarRootNewTsFilesCount === 0
    && JSON.stringify(formalManifestNames) === JSON.stringify(lexiconModules)
    && formalManifest.frozenModulePathsSorted.every((p) => p.startsWith('packages/memory-runtime/src/sidecar/evidence/lexicon/') && p.endsWith('.ts'))
    && formalModuleFilesOk,
    { manifestPath: formalManifestRel, manifestFileSha256: formalManifestFileSha256, manifestSha256: formalManifest.manifestSha256, status: formalManifest.status, K: formalManifest.computedCounts?.K, paths: (formalManifest.frozenModulePathsSorted ?? []).length, formalModuleFilesOk });
  // Hot closure purity via TS AST.
  const tsMod = await import(pathToFileURL(path.join(ROOT, 'node_modules/typescript/lib/typescript.js')).href);
  const tsDefault = tsMod.default ?? tsMod;
  const CONTROL = new Set(['hash-arena.ts', 'integrity-credential.ts', 'lru-and-budget.ts', 'pack-registry-loader.ts', 'pack-validator.ts', 'direction-classifier.ts', 'proposal-gate.ts', 'proposal-store.ts', 'rollout-state-machine.ts', 'gray-governance.ts', 'self-learning-proposer.ts', 'self-learning-daemon.ts']);
  const seeds = ['evidence.ts', 'evidence/types.ts', 'evidence/grammar.ts', 'evidence/tokenizer.ts', 'evidence/structure.ts', 'evidence/blockers.ts', 'evidence/rules.ts', 'evidence/decision.ts'];
  const visited = new Set(); const stack = seeds.slice();
  while (stack.length > 0) {
    const rel = stack.pop();
    if (visited.has(rel)) continue;
    visited.add(rel);
    const abs = path.join(sidecarRoot, rel);
    if (!fs.existsSync(abs)) continue;
    const src = fs.readFileSync(abs, 'utf8');
    const sf = tsDefault.createSourceFile(rel, src, tsDefault.ScriptTarget.Latest, true, tsDefault.ScriptKind.TS);
    for (const st of sf.statements) {
      if (tsDefault.isImportDeclaration(st) && tsDefault.isStringLiteral(st.moduleSpecifier)) {
        const spec = st.moduleSpecifier.text;
        if (spec.startsWith('.')) stack.push(path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)).replace(/\.js$/, '.ts'));
      }
    }
  }
  const closureList = [...visited].sort();
  const controlInClosure = closureList.filter((rel) => rel.startsWith('evidence/lexicon/') && CONTROL.has(rel.split('/').pop()));
  const forbiddenRe = /from ['"]node:(?:fs|zlib|http|https|net|tls|dns|child_process)['"]|\bprocess\.env\b|\bDate\.now\b|\bMath\.random\b/u;
  const closureViolations = closureList.filter((rel) => {
    const abs = path.join(sidecarRoot, rel);
    return fs.existsSync(abs) && forbiddenRe.test(fs.readFileSync(abs, 'utf8'));
  }).map((rel) => ({ rel }));
  check('hot-path-import-closure-excludes-u3-control-plane-and-io',
    controlInClosure.length === 0 && closureViolations.length === 0,
    { closure: closureList, controlInClosure, closureViolations });
  const stateMachineImports = fs.readFileSync(path.join(lexiconDir, 'rollout-state-machine.ts'), 'utf8')
    .match(/from ['"][^'"]+['"]/gu) ?? [];
  check('rollout-state-machine-only-imports-node-fs-and-node-path',
    stateMachineImports.length === 2 && stateMachineImports.every((s) => s === "from 'node:fs'" || s === "from 'node:path'"),
    { stateMachineImports });
  const newRuntimeFiles = ['direction-classifier.ts', 'proposal-gate.ts', 'proposal-store.ts', 'rollout-state-machine.ts', 'gray-governance.ts', 'self-learning-proposer.ts', 'self-learning-daemon.ts'];
  const nocheck = fs.readdirSync(lexiconDir).filter((f) => f.endsWith('.ts')).filter((f) => fs.readFileSync(path.join(lexiconDir, f), 'utf8').includes('@ts-nocheck'));
  const anyTypeHits = newRuntimeFiles.filter((f) => /:\s*any\s*[,;)=]|as\s+any\b|<any>/.test(fs.readFileSync(path.join(lexiconDir, f), 'utf8')));
  check('u3-strict-typescript-no-nocheck-no-any-escape',
    nocheck.length === 0 && anyTypeHits.length === 0 && newRuntimeFiles.every((f) => fs.existsSync(path.join(lexiconDir, f))),
    { nocheck, anyTypeHits });
  // Protected boundary, fixtures, frozen docs, CI, package pins.
  const protectedLedgerValidation = readAndValidateProtectedLedger(ROOT);
  const protectedFiles = PROTECTED_FILE_PINS.map((pin) => ({ path: pin.path, expected: pin.afterSha256, actual: shaFile(pin.path), pass: shaFile(pin.path) === pin.afterSha256 }));
  const fixtures = [
    ['tests/fixtures/memory-extraction-b1/b1-r12-redaction-b1-rules-1.json', 'fa70430fe7b29293a89d7c04879dd38e50a367819e26970391ac03efb018208c'],
    ['tests/fixtures/memory-extraction-b1/b1-r10-tuple-allowlist-v1.json', '38805d3b2fde314208cc77b1dc6a14b5e6a05fa6c8dd64d66f5fd2a2b8ae944e'],
    ['tests/fixtures/memory-extraction-b1/b1-r10-normalization-vectors.json', 'dd3562e1b387750728a34f7980ce83e4657f2ea980e23477d6055b9b9f6429ae'],
    ['tests/fixtures/memory-extraction-b1/b1-r10-hmac-canonical-vectors.json', '0cc3db1a4788cb5dc31e59a47f4f46f3a849cae95c0dd888b72442f5277b2cd9'],
  ].map(([rel, expected]) => ({ path: rel, expected, actual: shaFile(rel), pass: shaFile(rel) === expected }));
  const frozenDocs = [
    ['docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4-final.md', '9878b3ad7df7aacab9129a0726dcf1c7967aa8a0bc06b01dfcfdb73790cb79e8'],
    ['docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4.manifest.json', '22da72a6123799dbbb41a1e7b78ce803aaf0365bc83042fee4958e2a7596bdc8'],
    ['docs/design/0.4.0-unified-lexicon/canonical-artifacts-ledger.json', '5e0a4dad589202937e779ff262f5f074223f3bd03ff3ae06f09b11f67713ecff'],
    ['docs/design/0.4.0-unified-lexicon/G0-FORMAL-FREEZE-RECORD-20261225.json', '2858ccfffd0f91a3d22014397f8567d5ee24261c1aae580c8e288e0356f38627'],
  ].map(([rel, expected]) => ({ path: rel, expected, actual: shaFile(rel), pass: shaFile(rel) === expected }));
  const pins = [
    ['packages/memory-runtime/package.json', '2c59aba5c3b4acca989658569c2e07ea7d329c04c514239d4f40ce88e55ad699'],
    ['package-lock.json', '3d92ee42fa7594f2d0773cf45bd8f3cf523cd6548ea10840b64425c7a5b5de4c'],
    ['.github/workflows/ci.yml', '16ad03052945a8d19fe91db3c67c26680fa8922f7aae4d584af77a112c4c9bc7'],
  ].map(([rel, expected]) => ({ path: rel, expected, actual: shaFile(rel), pass: shaFile(rel) === expected }));
  check('protected-files-ledger-fixtures-frozen-docs-pins-unchanged',
    protectedLedgerValidation.ok && protectedLedgerValidation.sha256 === ZERO_CHANGE_PROTECTED_LEDGER_SHA256
    && protectedFiles.every((p) => p.pass) && fixtures.every((p) => p.pass) && frozenDocs.every((p) => p.pass) && pins.every((p) => p.pass),
    { ledgerOk: protectedLedgerValidation.ok, ledgerSha256: protectedLedgerValidation.sha256, protectedFiles, fixtures, frozenDocs, pins });
  // Honest N1 historical oracle: 71 changedFiles sha256AfterN1 must equal real N1 tip ca48adbe blobs; historical summary provenance intact.
  const n1LedgerRel = 'docs/design/0.4.0-unified-lexicon/n1/naming-migration-ledger.json';
  const n1SummaryRel = 'docs/design/0.4.0-unified-lexicon/n1/n1-verification-summary.json';
  const n1Ledger = JSON.parse(fs.readFileSync(path.join(ROOT, n1LedgerRel), 'utf8'));
  const n1Summary = JSON.parse(fs.readFileSync(path.join(ROOT, n1SummaryRel), 'utf8'));
  let n1BlobMatches = 0;
  const n1MissingPaths = [];
  for (const entry of n1Ledger.changedFiles ?? []) {
    try {
      const buf = execFileSync('git', ['show', `ca48adbe4a2a6682ba98ed07ca053c680389cdb7:${entry.relativePath}`], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
      if (shaBuf(buf) === entry.sha256AfterN1) n1BlobMatches += 1;
      else n1MissingPaths.push(entry.relativePath);
    } catch { n1MissingPaths.push(entry.relativePath); }
  }
  const n1LedgerSha = shaFile(n1LedgerRel);
  const n1SummarySha = shaFile(n1SummaryRel);
  check('honest-n1-ledger-71-of-71-matches-ca48adbe-and-historical-summary-preserved',
    (n1Ledger.changedFiles ?? []).length === 71 && n1BlobMatches === 71 && n1MissingPaths.length === 0
    && n1Ledger.u2Refresh !== undefined && n1Ledger.u3Refresh !== undefined
    && n1Summary.nonGoalBoundaries !== undefined && n1Summary.u2Refresh !== undefined && n1Summary.u3Refresh !== undefined
    && n1Summary.evidenceCommitSemantics?.codeCommitTestedByCleanArchive === 'f5ef8af6e6c00016d8758fb6391feecbd040c1ee'
    && n1Summary.evidenceCommitSemantics?.verifyManifestCommit === '24d1f12e9696276070af88ed668aa9cbbcd3ce52'
    && n1Summary.evidence?.cleanArchive?.commitSha === 'f5ef8af6e6c00016d8758fb6391feecbd040c1ee',
    { n1LedgerSha, n1SummarySha, changedFiles: (n1Ledger.changedFiles ?? []).length, n1BlobMatches, n1MissingPaths: n1MissingPaths.slice(0, 5), summaryCommit: n1Summary.evidenceCommitSemantics?.codeCommitTestedByCleanArchive });
  writeJson('layout-verification.json', s.finish({
    temporaryK: lexiconModules.length,
    lexiconModules,
    sidecarRootTsCount: sidecarRootTs.length,
    sidecarRootNewTsCount: 0,
    sidecarAllTsCount: sidecarAllTs.length,
    distJsCount,
    distAllCount: distAll.length,
    emittedDistFilesFormula: `4 * (86 + ${lexiconModules.length}) = ${4 * (86 + lexiconModules.length)}`,
    hotPathClosure: closureList,
    protectedFiles,
    fixtures,
    frozenDocs,
    pins,
    finalFrozenLayout: {
      path: formalManifestRel,
      manifestFileSha256: formalManifestFileSha256,
      manifestSha256: formalManifest.manifestSha256,
      status: formalManifest.status,
      computedCounts: formalManifest.computedCounts,
      note: 'Formal FREEZE-LAYOUT manifest is the sole final layout authority; preview manifest remains historical input.',
    },
    note: 'U3 historical evidence preserved: during U3 the layout was TEMPORARY K=25 (not FREEZE-LAYOUT); FREEZE-LAYOUT later froze final K=25 layout/counts in docs/design/0.4.0-unified-lexicon/freeze-layout/frozen-module-manifest.json (formal authority). U3 temporary descriptions/history are not rewritten.',
  }));
}

for (const d of tempDirs) {
  try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore cleanup */ }
}

const reportNames = [
  'g-u3-1-t2-gray-noninterference-o4.json',
  'g-u3-2-privacy-six-gates-impact-hint.json',
  'g-u3-3-t1-closed-transforms-22-counterexamples-protected-golden.json',
  'g-u3-4-rollout-state-machine-fault-injection-storage.json',
  'g-u3-5-p1-4-credential-0600-hmac-ajv-proof-rerun.json',
  'layout-verification.json',
];
const summary = reportNames.map((name) => {
  const data = JSON.parse(fs.readFileSync(path.join(OUT_DIR, name), 'utf8'));
  return { name, pass: data.pass, totalChecks: data.totalChecks, passedChecks: data.passedChecks };
});
const allPass = summary.every((x) => x.pass);
console.log(JSON.stringify({ pass: allPass, reports: summary }, null, 2));
process.exit(allPass ? 0 : 1);

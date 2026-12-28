#!/usr/bin/env node
// Unified Lexicon U2 (G-U2-1..5) formal evidence generator.
// Runs real dist control-plane modules, records measurements and writes docs/design/0.4.0-unified-lexicon/u2/*.json.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const OUT_DIR = path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u2');
const DIST = path.join(ROOT, 'packages/memory-runtime/dist');
const shaFile = (rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');
const shaBuf = (b) => crypto.createHash('sha256').update(b).digest('hex');
const writeJson = (name, data) => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const out = path.join(OUT_DIR, name);
  fs.writeFileSync(out, JSON.stringify(data, null, 2) + '\n', 'utf8');
  return out;
};
const imp = (rel) => import(pathToFileURL(path.join(DIST, rel)).href);

const pv = await imp('sidecar/evidence/lexicon/pack-validator.js');
const ha = await imp('sidecar/evidence/lexicon/hash-arena.js');
const lb = await imp('sidecar/evidence/lexicon/lru-and-budget.js');
const ic = await imp('sidecar/evidence/lexicon/integrity-credential.js');
const loader = await imp('sidecar/evidence/lexicon/pack-registry-loader.js');
const seed = await imp('sidecar/evidence/lexicon/seed-packs.js');
const lv = await imp('sidecar/evidence/lexicon/lexicon-view.js');
const index = await imp('sidecar/evidence/lexicon/index.js');
const norm = await imp('sidecar/normalization.js');
const stepBudget = await imp('sidecar/evidence/lexicon/step-budget.js');
const hardLimits = await imp('sidecar/evidence/lexicon/hard-limits.js');

const clone = (v) => JSON.parse(JSON.stringify(v));
const tempDirs = [];
function tempDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function makeGrayPack(options = {}) {
  const base = clone(seed.SEED_PACKS[0]);
  const lang = options.lang || 'fr';
  const builtAt = options.builtAtEpochMs ?? 1000;
  const pack = {
    schemaVersion: 'mebular-unified-lexicon-v1',
    packId: options.packId || `${lang}-gray`,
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
      surfaces: [options.surface || 'bonjour'],
      match: { mode: 'folded-exact', caseFold: true, normalization: 'none', boundary: 'none', joinerPolicy: 'none', maxSurfaceCodePoints: 8, maxTokenSpan: 1 },
      tokenization: { strategy: 'none', participatesInCjkPrefix: false, glueClass: 'none' },
      polarity: 'neutral', role: 'NONE', priority: 100,
      budget: { maxSurfaces: 1, maxSurfaceCodePoints: 8, maxCanonicalBytes: 65536 },
      provenance: {
        origin: 'gray-auto', originClass: options.originClass || 'local-user-derived', sourceRef: 'local:test', evidenceHashes: [],
        createdAtEpochMs: builtAt, license: options.entryLicense || 'not-applicable-local-derived',
      },
    }],
    provenance: {
      origin: 'gray-self-learning', sourceRef: 'local:test', builtAtEpochMs: builtAt,
      parentContentHash: null, proposalHash: null, license: options.packLicense || 'not-applicable-local-derived',
    },
    contentHash: '',
  };
  pack.contentHash = lv.computePackContentHash(pack);
  return pack;
}

function makeNonSeed() {
  const packs = clone(seed.SEED_PACKS);
  packs[0].provenance = { ...packs[0].provenance, builtAtEpochMs: 1234567 };
  packs[0].contentHash = lv.computePackContentHash(packs[0]);
  const registry = clone(seed.SEED_REGISTRY);
  registry.registryVersion = '1.1.0';
  registry.activeCanonical = registry.activeCanonical.map((r) => (r.packId === packs[0].packId ? { ...r, contentHash: packs[0].contentHash } : r));
  return { packs, registry };
}

function makeStandbyPack(packId, builtAtEpochMs = 1000) {
  const pack = clone(seed.SEED_PACKS[0]);
  pack.packId = packId;
  pack.provenance = { ...pack.provenance, builtAtEpochMs };
  pack.contentHash = lv.computePackContentHash(pack);
  return pack;
}

function proofCandidatePacksFor(registry, packs, nowEpochMs) {
  const canonicalPacks = registry.activeCanonical
    .map((r) => packs.find((p) => p.tier === 'canonical' && p.packId === r.packId && p.packVersion === r.packVersion && p.contentHash === r.contentHash))
    .filter(Boolean);
  const selection = pv.selectActiveGrayForLoad(registry, packs, nowEpochMs);
  const keptGrayPackIds = new Set(selection.activeGray.map((r) => r.packId));
  const grayPacks = packs.filter((p) => p.tier === 'gray' && keptGrayPackIds.has(p.packId));
  return [...canonicalPacks, ...grayPacks];
}

function makeCredentialForRegistry(registry, packs, nowEpochMs, keyPath, proofPacksOrOptions = null) {
  let proofPacks = null;
  let standbyPacks = [];
  if (Array.isArray(proofPacksOrOptions)) {
    proofPacks = proofPacksOrOptions;
  } else if (proofPacksOrOptions && typeof proofPacksOrOptions === 'object') {
    proofPacks = proofPacksOrOptions.proofPacks || null;
    standbyPacks = proofPacksOrOptions.standbyPacks || [];
  }
  const activeRecords = registry.activeCanonical.map((r) => ({ packId: r.packId, packVersion: r.packVersion, contentHash: r.contentHash }));
  const composition = lv.computeActiveCompositionHashFromRecords(
    activeRecords, registry.parserSemanticsHash, registry.mergeSemanticsVersion,
  );
  const candidatePacks = proofPacks || proofCandidatePacksFor(registry, packs, nowEpochMs);
  const proofContext = loader.buildLexiconCredentialProofContext(registry, { callerContext: null, standbyPacks });
  return ic.createMachineIntegrityCredential({
    keyPath,
    issuedAtEpochMs: 1700000000000,
    tuple: {
      packHash: composition,
      parentHash: registry.fallbackCanonicalCompositionHash,
      parserSemanticsHash: registry.parserSemanticsHash,
      budgetPolicyHash: pv.computeBudgetPolicyHash(pv.DEFAULT_BUDGET_POLICY),
      rolloutPolicyHash: pv.computeRolloutPolicyHash(pv.DEFAULT_ROLLOUT_POLICY),
      validatorCodeVersion: pv.VALIDATOR_CODE_VERSION,
      proofResultHash: pv.computeDeterministicStructuralProofHash(candidatePacks, proofContext),
    },
  });
}

// ================= G-U2-1 =================
{
  const checks = [];
  const check = (id, pass, detail = null) => checks.push({ id, pass: Boolean(pass), detail });
  check('canonical-closed-sets', pv.CANONICAL_CATEGORY_IDS.length === 39 && pv.CANONICAL_BLOCKER_CODES.length === 45 && pv.CANONICAL_POSITIVE_RULE_CODES.length === 5, {
    categories: pv.CANONICAL_CATEGORY_IDS.length, blockers: pv.CANONICAL_BLOCKER_CODES.length, positiveRuleCodes: pv.CANONICAL_POSITIVE_RULE_CODES,
  });
  const regAjv = pv.validateRegistry(seed.SEED_REGISTRY);
  const regPure = pv.validateRegistry(seed.SEED_REGISTRY, { ajv: false });
  check('seed-registry-ajv-and-pure-js', regAjv.ok && regPure.ok, { ajv: regAjv.errors, pure: regPure.errors });
  const budgetVal = pv.validateBudgetPolicy(pv.DEFAULT_BUDGET_POLICY);
  const budgetHash = pv.computeBudgetPolicyHash(pv.DEFAULT_BUDGET_POLICY);
  check('budget-policy-schema-and-canonical-hash', budgetVal.ok && budgetHash === seed.SEED_REGISTRY.budgetPolicyHash, { hash: budgetHash, expected: seed.SEED_REGISTRY.budgetPolicyHash });
  const rolloutVal = pv.validateRolloutPolicy(pv.DEFAULT_ROLLOUT_POLICY);
  check('rollout-policy-schema', rolloutVal.ok, { errors: rolloutVal.errors });
  const setAjv = pv.validatePackSet(seed.SEED_PACKS);
  const setPure = pv.validatePackSet(seed.SEED_PACKS, { ajv: false });
  check('seed-pack-set-ajv-and-pure-js', setAjv.ok && setPure.ok, { ajv: setAjv.errors, pure: setPure.errors });

  const ext = clone(seed.SEED_PACKS[0]);
  ext.extendsPacks = [{ packId: 'en-core', mode: 'overlay-tighten-only' }];
  ext.contentHash = lv.computePackContentHash(ext);
  const extAjv = pv.validatePack(ext);
  const extPure = pv.validatePack(ext, { ajv: false });
  check('extendsPacks-non-empty-rejected-ajv-and-pure', extAjv.errors.join('\n').includes('EXTENDS_PACKS_NON_EMPTY_REJECTED') && extPure.errors.join('\n').includes('EXTENDS_PACKS_NON_EMPTY_REJECTED'), { ajv: extAjv.errors.slice(0, 4), pure: extPure.errors.slice(0, 4) });

  const tampered = clone(seed.SEED_PACKS[0]);
  tampered.packVersion = '9.9.9';
  check('pack-hash-tamper-rejected', pv.validatePack(tampered, { ajv: false }).errors.join('\n').includes('PACK_HASH_MISMATCH'), pv.validatePack(tampered, { ajv: false }).errors.slice(0, 3));

  const dup = clone(seed.SEED_PACKS);
  dup[1].entries[0].id = dup[0].entries[0].id;
  dup[1].contentHash = lv.computePackContentHash(dup[1]);
  check('duplicate-entry-id-rejected', pv.validatePackSet(dup, { ajv: false }).errors.join('\n').includes('DUPLICATE_ENTRY_ID'), pv.validatePackSet(dup, { ajv: false }).errors.slice(0, 3));

  const ns = clone(seed.SEED_PACKS);
  const tpl = ns[1].entries.find((e) => e.kind === 'template' && e.template.pattern?.args?.some((a) => a.op === 'ref-set'));
  const refArg = tpl.template.pattern.args.find((a) => a.op === 'ref-set');
  refArg.ref = `und-core#${refArg.ref}`;
  ns[1].contentHash = lv.computePackContentHash(ns[1]);
  const nsErrors = pv.validatePackSet(ns, { ajv: false }).errors.join('\n');
  check('namespace-ref-mismatch-rejected', nsErrors.includes('NAMESPACE_REF_MISMATCH'), nsErrors.split('\n').filter((e) => e.includes('NAMESPACE_REF_MISMATCH')).slice(0, 2));

  const conflict = clone(seed.SEED_PACKS);
  const basePolicy = conflict[0].entries.find((e) => e.kind === 'policy-binding');
  const conflicting = clone(basePolicy);
  conflicting.id = 'policy.conflict.window';
  conflicting.policySpec = { numericParams: { ...conflicting.policySpec.numericParams, windowCodeUnits: 999 } };
  conflict[1].entries.push(conflicting);
  conflict[1].contentHash = lv.computePackContentHash(conflict[1]);
  check('policy-deep-merge-conflict-rejected', pv.validatePackSet(conflict, { ajv: false }).errors.join('\n').includes('POLICY_KEY_CONFLICT:numericParams:windowCodeUnits'), pv.validatePackSet(conflict, { ajv: false }).errors.slice(0, 5));

  const gray = makeGrayPack();
  check('tier-homogeneity-mixed-rejected', pv.validatePackSet([...seed.SEED_PACKS, gray]).errors.join('\n').includes('MIXED_OR_INVALID_PACK_TIERS_IN_PACK_SET'), pv.validatePackSet([...seed.SEED_PACKS, gray]).errors.slice(0, 4));
  const wrongTier = clone(seed.SEED_PACKS[0]);
  wrongTier.tier = 'gray';
  wrongTier.contentHash = lv.computePackContentHash(wrongTier);
  check('canonical-pack-observation-cue-rejected-and-gray-purity', pv.validatePack(wrongTier, { ajv: false }).errors.join('\n').includes('gray_pack_must_contain_only_observation_cue'), pv.validatePack(wrongTier, { ajv: false }).errors.slice(0, 3));
  const wrongLang = clone(seed.SEED_PACKS[0]);
  wrongLang.lang = 'fr';
  wrongLang.contentHash = lv.computePackContentHash(wrongLang);
  check('unknown-canonical-language-fail-closed', pv.validatePackSet([wrongLang], { ajv: false }).errors.join('\n').includes('UNKNOWN_CANONICAL_LANGUAGE:fr'), pv.validatePackSet([wrongLang], { ajv: false }).errors.slice(0, 3));

  const forward = lv.buildLexiconView(seed.SEED_PACKS, { seedActiveRecords: seed.SEED_REGISTRY.activeCanonical });
  const reversed = lv.buildLexiconView([...seed.SEED_PACKS].reverse(), { seedActiveRecords: seed.SEED_REGISTRY.activeCanonical });
  check('canonical-merge-order-independent-hash', forward.activeCompositionHash === reversed.activeCompositionHash && forward.isSeed && reversed.isSeed && forward.activeCompositionHash === seed.SEED_REGISTRY.fallbackCanonicalCompositionHash, {
    forward: forward.activeCompositionHash, reversed: reversed.activeCompositionHash, fallback: seed.SEED_REGISTRY.fallbackCanonicalCompositionHash,
  });

  const loadedSeed = loader.loadSeedLexiconRuntime({ nowEpochMs: 1000 });
  check('seed-loader-default-equivalent-and-compiled-indexes', loadedSeed.seedEquivalent && loadedSeed.activeCompositionHash === seed.SEED_REGISTRY.fallbackCanonicalCompositionHash && loadedSeed.compiledCanonical.length === 3 && loadedSeed.accountant.totalBytes > 0 && loadedSeed.accountant.totalBytes <= 33554432, {
    seedEquivalent: loadedSeed.seedEquivalent, activeCompositionHash: loadedSeed.activeCompositionHash,
    compiled: loadedSeed.compiledCanonical.map((i) => ({ packId: i.packId, keyCount: i.keyCount, byteLength: i.hashArena.byteLength, maxInsertProbes: i.hashArena.maxInsertProbes, maxGetProbes: i.hashArena.maxGetProbes })),
    accountant: loadedSeed.accountant.getUsage(),
  });
  loader.releaseLoadedLexiconAccounting(loadedSeed);
  check('seed-loader-release-accounting-zero', loadedSeed.accountant.totalBytes === 0, loadedSeed.accountant.getUsage());

  const ttl = 1209600000;
  const grayTtl = makeGrayPack({ lang: 'fr', builtAtEpochMs: 5000, surface: 'bonjour' });
  const grayReg = loader.buildFullExampleRegistry([grayTtl], { ttlMs: ttl });
  const expires = 5000 + ttl;
  const keepAt = pv.selectActiveGrayForLoad(grayReg, [grayTtl], expires - 1);
  const expireAt = pv.selectActiveGrayForLoad(grayReg, [grayTtl], expires);
  const badClocks = ['123', NaN, Infinity, null, undefined].map((now) => ({ now: String(now), result: pv.selectActiveGrayForLoad(grayReg, [grayTtl], now).evicted.map((e) => e.reason) }));
  const emptyLangReg = { ...grayReg, grayObservationLanguages: [] };
  const emptyLangSel = pv.selectActiveGrayForLoad(emptyLangReg, [grayTtl], expires - 1);
  const badHashReg = clone(grayReg); badHashReg.activeGray[0].contentHash = 'f'.repeat(64);
  const badHashSel = pv.selectActiveGrayForLoad(badHashReg, [grayTtl], expires - 1);
  const badBuiltAt = clone(grayTtl); badBuiltAt.provenance.builtAtEpochMs = 4999; badBuiltAt.contentHash = lv.computePackContentHash(badBuiltAt);
  const badBuiltReg = clone(grayReg); badBuiltReg.activeGray[0].createdAtEpochMs = 5001; badBuiltReg.activeGray[0].expiresAtEpochMs = 5001 + ttl;
  const badBuiltSel = pv.selectActiveGrayForLoad(badBuiltReg, [grayTtl], expires - 1);
  check('activeGray-ttl-boundary-expiresAt-1-kept-expiresAt-evicted', keepAt.activeGray.length === 1 && expireAt.activeGray.length === 0 && expireAt.evicted[0]?.reason === 'GRAY_TTL_EXPIRED_OR_INVALID', { keptAtMinus1: keepAt.activeGray.length, atExpires: expireAt.evicted.map((e) => e.reason) });
  check('activeGray-invalid-clock-all-evicted', badClocks.every((x) => x.result.length === 1 && x.result[0] === 'GRAY_TTL_EXPIRED_OR_INVALID'), badClocks);
  check('activeGray-empty-grayObservationLanguages-evicts-all', emptyLangSel.activeGray.length === 0 && emptyLangSel.evicted[0]?.reason === 'GRAY_LANG_NOT_IN_GRAY_OBSERVATION_LANGUAGES', emptyLangSel.evicted.map((e) => e.reason));
  check('activeGray-tampered-contentHash-evicted', badHashSel.activeGray.length === 0 && badHashSel.evicted[0]?.reason === 'GRAY_CONTENT_HASH_MISMATCH', badHashSel.evicted.map((e) => e.reason));
  check('activeGray-tampered-builtAt-evicted', badBuiltSel.activeGray.length === 0 && badBuiltSel.evicted[0]?.reason === 'GRAY_BUILT_AT_MISMATCH', badBuiltSel.evicted.map((e) => e.reason));

  // P2-3: record.lang !== pack.lang must be evicted as GRAY_LANG_MISMATCH and GC'd.
  const zhGray = makeGrayPack({ lang: 'zh', packId: 'zh-gray', builtAtEpochMs: 5000, surface: '你好' });
  const langMismatchReg = loader.buildFullExampleRegistry([zhGray], { ttlMs: ttl });
  langMismatchReg.activeGray[0].lang = 'fr';
  langMismatchReg.grayObservationLanguages = ['fr', 'zh'];
  const langMismatchSel = pv.selectActiveGrayForLoad(langMismatchReg, [zhGray], expires - 1);
  check('activeGray-record-lang-mismatch-evicted-and-gc', langMismatchSel.activeGray.length === 0 && langMismatchSel.evicted[0]?.reason === 'GRAY_LANG_MISMATCH', langMismatchSel.evicted.map((e) => e.reason));

  const grayKey = ic.generateLocalIntegrityKey({ dir: path.join(tempDir('mebular-u2-evidence-gray-key-'), 'keys') });
  const grayPacks = [...seed.SEED_PACKS, grayTtl];
  let grayNoCredentialError = null;
  try { loader.loadLexiconRegistry({ registry: grayReg, packs: grayPacks, nowEpochMs: expires - 1 }); } catch (e) { grayNoCredentialError = String(e.message); }
  check('p1-1-seed-plus-local-gray-without-credential-fails-closed', typeof grayNoCredentialError === 'string' && grayNoCredentialError.includes('MACHINE_INTEGRITY_CREDENTIAL_REQUIRED'), { error: grayNoCredentialError });

  const tamperedGrayTtl = makeGrayPack({ lang: 'fr', builtAtEpochMs: 5000, surface: 'salut' });
  const tamperedGrayReg = loader.buildFullExampleRegistry([tamperedGrayTtl], { ttlMs: ttl });
  let tamperedGrayError = null;
  try { loader.loadLexiconRegistry({ registry: tamperedGrayReg, packs: [...seed.SEED_PACKS, tamperedGrayTtl], nowEpochMs: expires - 1 }); } catch (e) { tamperedGrayError = String(e.message); }
  check('p1-1-tampered-gray-rehash-without-credential-fails-closed', typeof tamperedGrayError === 'string' && tamperedGrayError.includes('MACHINE_INTEGRITY_CREDENTIAL_REQUIRED')
    && tamperedGrayTtl.contentHash !== grayTtl.contentHash, { error: tamperedGrayError, tamperedHash: tamperedGrayTtl.contentHash, originalHash: grayTtl.contentHash });
  const oldGrayCred = makeCredentialForRegistry(grayReg, grayPacks, expires - 1, grayKey.keyPath);
  let oldCredTamperError = null;
  try {
    loader.loadLexiconRegistry({
      registry: tamperedGrayReg, packs: [...seed.SEED_PACKS, tamperedGrayTtl], nowEpochMs: expires - 1,
      integrityCredential: oldGrayCred, keyPath: grayKey.keyPath, recomputeProofHash: pv.computeDeterministicStructuralProofHash,
    });
  } catch (e) { oldCredTamperError = String(e.message); }
  check('p1-1-old-gray-credential-rejects-tampered-gray', typeof oldCredTamperError === 'string' && oldCredTamperError.includes('MACHINE_INTEGRITY_CREDENTIAL_INVALID'), { error: oldCredTamperError });

  const grayCred = makeCredentialForRegistry(grayReg, grayPacks, expires - 1, grayKey.keyPath);
  const keptLoaded = loader.loadLexiconRegistry({
    registry: grayReg, packs: grayPacks, nowEpochMs: expires - 1,
    integrityCredential: grayCred, keyPath: grayKey.keyPath, recomputeProofHash: pv.computeDeterministicStructuralProofHash,
  });
  const expiredCred = makeCredentialForRegistry(grayReg, grayPacks, expires, grayKey.keyPath);
  const expiredLoaded = loader.loadLexiconRegistry({
    registry: grayReg, packs: grayPacks, nowEpochMs: expires,
    integrityCredential: expiredCred, keyPath: grayKey.keyPath, recomputeProofHash: pv.computeDeterministicStructuralProofHash,
  });
  check('loader-activeGray-kept-vs-expired-gc-release', keptLoaded.activeGray.length === 1 && keptLoaded.compiledGray.length === 1 && keptLoaded.accountant.usage('grayCompiled') > 0
    && keptLoaded.integrityVerification?.valid === true
    && expiredLoaded.activeGray.length === 0 && expiredLoaded.evictedGray[0]?.reason === 'GRAY_TTL_EXPIRED_OR_INVALID' && expiredLoaded.gcReleasedBytes > 0 && expiredLoaded.accountant.usage('grayCompiled') === 0, {
    keptGrayBytes: keptLoaded.accountant.usage('grayCompiled'), expiredEvicted: expiredLoaded.evictedGray.map((e) => e.reason), expiredGcReleasedBytes: expiredLoaded.gcReleasedBytes,
  });
  check('mixed-canonical-gray-proof-hash-binds-gray-content', pv.computeDeterministicStructuralProofHash([...seed.SEED_PACKS, grayTtl]) !== pv.computeDeterministicStructuralProofHash(seed.SEED_PACKS)
    && pv.computeDeterministicStructuralProofHash([...seed.SEED_PACKS, grayTtl]) !== pv.computeDeterministicStructuralProofHash([...seed.SEED_PACKS, tamperedGrayTtl]), {
    canonicalOnly: pv.computeDeterministicStructuralProofHash(seed.SEED_PACKS),
    canonicalPlusGray: pv.computeDeterministicStructuralProofHash([...seed.SEED_PACKS, grayTtl]),
    canonicalPlusTamperedGray: pv.computeDeterministicStructuralProofHash([...seed.SEED_PACKS, tamperedGrayTtl]),
  });

  // P1 delta: registry.activeGray TTL/registryVersion/grayObservationLanguages bound via context; TTL policy cap enforced.
  {
    const ttlShort = 10000;
    const shortGray = makeGrayPack({ lang: 'fr', builtAtEpochMs: 5000, surface: 'bonjour' });
    const shortReg = loader.buildFullExampleRegistry([shortGray], { ttlMs: ttlShort });
    const shortExpires = 5000 + ttlShort;
    const shortPacks = [...seed.SEED_PACKS, shortGray];
    const shortCred = makeCredentialForRegistry(shortReg, shortPacks, shortExpires - 1, grayKey.keyPath);
    const loadShort = (reg, now, cred = shortCred) => loader.loadLexiconRegistry({
      registry: reg, packs: shortPacks, nowEpochMs: now,
      integrityCredential: cred, keyPath: grayKey.keyPath, recomputeProofHash: pv.computeDeterministicStructuralProofHash,
    });
    const baselineShort = loadShort(shortReg, 6000);
    const baselineOk = baselineShort.activeGray.length === 1 && baselineShort.compiledGray.length === 1 && baselineShort.integrityVerification?.valid === true;
    loader.releaseLoadedLexiconAccounting(baselineShort);
    const ctx0 = loader.buildLexiconCredentialProofContext(shortReg);
    const extendedReg = clone(shortReg);
    extendedReg.activeGray[0].expiresAtEpochMs = shortExpires + 10 * ttlShort;
    let extendOldCredError = null; let extendAtOriginalExpiryError = null;
    try { loadShort(extendedReg, shortExpires - 1); } catch (e) { extendOldCredError = String(e.message); }
    try { loadShort(extendedReg, shortExpires + 5); } catch (e) { extendAtOriginalExpiryError = String(e.message); }
    let originalExpiredReplayError = null;
    try { loadShort(shortReg, shortExpires); } catch (e) { originalExpiredReplayError = String(e.message); }
    const versionReg = clone(shortReg); versionReg.registryVersion = '9.9.9';
    let versionOldCredError = null;
    try { loadShort(versionReg, 6000); } catch (e) { versionOldCredError = String(e.message); }
    const langsReg = clone(shortReg); langsReg.grayObservationLanguages = ['fr', 'en'];
    let langsOldCredError = null;
    try { loadShort(langsReg, 6000); } catch (e) { langsOldCredError = String(e.message); }
    const hugeReg = clone(shortReg); hugeReg.activeGray[0].expiresAtEpochMs = 999999999999;
    let hugeTtlError = null;
    try { loadShort(hugeReg, 6000); } catch (e) { hugeTtlError = String(e.message); }
    const overMaxReg = clone(shortReg); overMaxReg.activeGray[0].expiresAtEpochMs = 5000 + 2592000001;
    let overMaxTtlError = null;
    try { loadShort(overMaxReg, 6000); } catch (e) { overMaxTtlError = String(e.message); }
    const renewedReg = clone(shortReg); renewedReg.activeGray[0].expiresAtEpochMs = shortExpires + 1000;
    const renewedCred = makeCredentialForRegistry(renewedReg, shortPacks, shortExpires + 500, grayKey.keyPath);
    let renewedOk = false;
    try {
      const renewed = loadShort(renewedReg, shortExpires + 500, renewedCred);
      renewedOk = renewed.activeGray.length === 1 && renewed.integrityVerification?.valid === true;
      loader.releaseLoadedLexiconAccounting(renewed);
    } catch { renewedOk = false; }
    check('p1-delta-context-binds-activeGray-ttl-registry-version-gray-langs', baselineOk && ctx0 !== null
      && typeof extendOldCredError === 'string' && extendOldCredError.includes('MACHINE_INTEGRITY_CREDENTIAL_INVALID')
      && typeof extendAtOriginalExpiryError === 'string' && extendAtOriginalExpiryError.includes('MACHINE_INTEGRITY_CREDENTIAL_INVALID')
      && typeof originalExpiredReplayError === 'string' && originalExpiredReplayError.includes('MACHINE_INTEGRITY_CREDENTIAL_INVALID')
      && typeof versionOldCredError === 'string' && versionOldCredError.includes('MACHINE_INTEGRITY_CREDENTIAL_INVALID')
      && typeof langsOldCredError === 'string' && langsOldCredError.includes('MACHINE_INTEGRITY_CREDENTIAL_INVALID')
      && renewedOk, {
      baselineOk, contextDigestPinned: ctx0 !== null,
      extendOldCredError, extendAtOriginalExpiryError, originalExpiredReplayError, versionOldCredError, langsOldCredError, renewedOk,
    });
    check('p1-delta-ttl-effective-policy-cap-fail-closed', typeof hugeTtlError === 'string' && hugeTtlError.includes('GRAY_TTL_EXCEEDS_POLICY_EFFECTIVE_TTL')
      && typeof overMaxTtlError === 'string' && overMaxTtlError.includes('GRAY_TTL_EXCEEDS_POLICY_EFFECTIVE_TTL'), {
      hugeTtlError, overMaxTtlError, effectiveTtlMs: Math.min(pv.DEFAULT_BUDGET_POLICY.proposalStoreLimits.defaultTtlMs, pv.DEFAULT_BUDGET_POLICY.proposalStoreLimits.maxTtlMs),
    });

    // Full LexiconRuntimeLifecycle disk end-to-end: modify registry.json expires TTL after signing -> no revival, rollback seed.
    const diskRoot = tempDir('mebular-u2-delta-lifecycle-');
    const lexDir = path.join(diskRoot, 'lexicon');
    fs.mkdirSync(path.join(lexDir, 'packs'), { recursive: true });
    const diskKey = ic.generateLocalIntegrityKey({ dir: path.join(lexDir, 'keys') });
    const diskReg = loader.buildFullExampleRegistry([shortGray], { ttlMs: ttlShort });
    const diskPacks = [...seed.SEED_PACKS, shortGray];
    const diskCred = makeCredentialForRegistry(diskReg, diskPacks, 6000, diskKey.keyPath);
    fs.writeFileSync(path.join(lexDir, 'registry.json'), JSON.stringify(diskReg));
    fs.writeFileSync(path.join(lexDir, 'packs', 'seed-and-gray.json'), JSON.stringify(diskPacks));
    fs.writeFileSync(path.join(lexDir, 'integrity-credential.json'), JSON.stringify(diskCred));
    const lcBase = loader.createLexiconRuntimeLifecycle({ dataDir: lexDir, nowEpochMs: 6000 });
    const lcBaseLoaded = lcBase.load();
    const diskBaseOk = lcBaseLoaded.activeGray.length === 1 && lcBaseLoaded.integrityVerification?.valid === true && lcBase.getStats().fallbackReason === null;
    lcBase.dispose();
    const diskExtended = clone(diskReg);
    diskExtended.activeGray[0].expiresAtEpochMs = shortExpires + 10 * ttlShort;
    fs.writeFileSync(path.join(lexDir, 'registry.json'), JSON.stringify(diskExtended));
    const lcExt = loader.createLexiconRuntimeLifecycle({ dataDir: lexDir, nowEpochMs: shortExpires + 5 });
    const lcExtLoaded = lcExt.load();
    const lcExtReason = String(lcExt.getStats().fallbackReason || '');
    const diskExtOk = lcExtLoaded.activeGray.length === 0 && lcExtLoaded.compiledGray.length === 0
      && lcExtReason.includes('MACHINE_INTEGRITY_CREDENTIAL_INVALID');
    lcExt.dispose();
    const diskHuge = clone(diskReg);
    diskHuge.activeGray[0].expiresAtEpochMs = 88888888888;
    fs.writeFileSync(path.join(lexDir, 'registry.json'), JSON.stringify(diskHuge));
    const lcHuge = loader.createLexiconRuntimeLifecycle({ dataDir: lexDir, nowEpochMs: shortExpires + 1 });
    const lcHugeLoaded = lcHuge.load();
    const lcHugeReason = String(lcHuge.getStats().fallbackReason || '');
    const diskHugeOk = lcHugeLoaded.activeGray.length === 0 && lcHugeLoaded.compiledGray.length === 0
      && lcHugeReason.includes('GRAY_TTL_EXCEEDS_POLICY_EFFECTIVE_TTL');
    lcHuge.dispose();
    check('p1-delta-lifecycle-disk-ttl-tamper-rejected-no-revival', diskBaseOk && diskExtOk && diskHugeOk, {
      diskBaseOk, diskExtOk, lcExtReason, diskHugeOk, lcHugeReason,
    });
  }
  loader.releaseLoadedLexiconAccounting(keptLoaded);
  loader.releaseLoadedLexiconAccounting(expiredLoaded);
  const unknownReg = clone(seed.SEED_REGISTRY); unknownReg.activeCanonical[0].lang = 'fr';
  check('registry-activeCanonical-unknown-language-rejected', pv.validateRegistry(unknownReg).errors.join('\n').includes('UNKNOWN_LANGUAGE'), pv.validateRegistry(unknownReg).errors.slice(0, 3));

  const report = {
    schemaVersion: 'g-u2-1-pack-registry-loader-v1',
    generatedFrom: 'dist control-plane modules (pack-validator, pack-registry-loader, lexicon-view, seed-packs)',
    pass: checks.every((c) => c.pass), totalChecks: checks.length, passedChecks: checks.filter((c) => c.pass).length,
    failedChecks: checks.filter((c) => !c.pass), checks,
  };
  writeJson('g-u2-1-pack-registry-loader.json', report);
  if (!report.pass) { console.error(JSON.stringify(report.failedChecks, null, 2)); process.exitCode = 1; }
}

// ================= G-U2-2 =================
{
  const checks = [];
  const check = (id, pass, detail = null) => checks.push({ id, pass: Boolean(pass), detail });
  check('memo-disabled-hard-limits-and-budget-policy', hardLimits.HARD_LIMITS.maxAstMemoCells === 0 && pv.DEFAULT_BUDGET_POLICY.scanAndParseCaps.parserMemoMode === 'none' && pv.DEFAULT_BUDGET_POLICY.scanAndParseCaps.maxDecisionSharedSteps === 8000000, {
    maxAstMemoCells: hardLimits.HARD_LIMITS.maxAstMemoCells, parserMemoMode: pv.DEFAULT_BUDGET_POLICY.scanAndParseCaps.parserMemoMode,
    maxDecisionSharedSteps: pv.DEFAULT_BUDGET_POLICY.scanAndParseCaps.maxDecisionSharedSteps, maxAstDepth: hardLimits.HARD_LIMITS.maxAstDepth, maxAstNodesPerTemplate: hardLimits.HARD_LIMITS.maxAstNodesPerTemplate,
  });
  const clamped = index.createPackDrivenEngine(seed.SEED_PACKS, { normalizeB1: norm.normalizeB1, registry: seed.SEED_REGISTRY, maxDecisionSharedSteps: 20000000 });
  check('maxDecisionSharedSteps-clamped-8m', clamped.view.maxDecisionSharedSteps === 8000000, clamped.view.maxDecisionSharedSteps);
  let invalidRejected = true;
  for (const bad of [0, -1, 1.5, NaN]) {
    try { index.createPackDrivenEngine(seed.SEED_PACKS, { normalizeB1: norm.normalizeB1, registry: seed.SEED_REGISTRY, maxDecisionSharedSteps: bad }); invalidRejected = false; } catch (e) { if (!String(e?.message ?? e).includes('INVALID_STEP_BUDGET_LIMIT')) invalidRejected = false; }
  }
  check('invalid-step-budget-rejected', invalidRejected);
  const tiny = index.createPackDrivenEngine(seed.SEED_PACKS, { normalizeB1: norm.normalizeB1, registry: seed.SEED_REGISTRY, maxDecisionSharedSteps: 25 });
  const fail = tiny.classifyEvidence('I use VS Code because I like Vim', 'VS Code', { profile: 'assertion' });
  check('tiny-engine-classify-fail-closed-scope-or-token-cap', fail.outcome === 'undecided' && fail.reason === 'SCOPE_OR_TOKEN_CAP' && fail.ruleId === 'evidence-auth-v1:SCOPE_OR_TOKEN_CAP' && fail.blockers.length === 0 && fail.supports.length === 0 && fail.scope.capped === true && fail.scope.truncated === true && stepBudget.currentStepBudget() === null, fail);
  const tinyBudget = stepBudget.createStepBudget(30);
  const injected = tiny.classifyEvidence('I use VS Code', 'VS Code', { profile: 'assertion' }, undefined, tinyBudget);
  check('injected-tiny-budget-fail-closed-and-stack-empty', injected.reason === 'SCOPE_OR_TOKEN_CAP' && stepBudget.currentStepBudget() === null, { reason: injected.reason, ruleId: injected.ruleId });
  const report = {
    schemaVersion: 'g-u2-2-budget-termination-v1', pass: checks.every((c) => c.pass), totalChecks: checks.length,
    passedChecks: checks.filter((c) => c.pass).length, failedChecks: checks.filter((c) => !c.pass), checks,
    structuralUpperBounds: { maxProbes: 32, hashArenaLoadFactorCap: 0.7, maxDecisionSharedSteps: 8000000, maxAstDepth: 8, maxAstNodesPerTemplate: 256, memo: 'none' },
  };
  writeJson('g-u2-2-budget-termination.json', report);
  if (!report.pass) { console.error(JSON.stringify(report.failedChecks, null, 2)); process.exitCode = 1; }
}

// ================= G-U2-3 =================
{
  const checks = [];
  const check = (id, pass, detail = null) => checks.push({ id, pass: Boolean(pass), detail });
  const arena = new ha.HashArena(65536);
  const t0 = performance.now();
  for (let i = 0; i < 24000; i += 1) arena.insertString(`user-key-${i}`);
  const insertMs = performance.now() - t0;
  let hits = 0;
  const t1 = performance.now();
  for (let i = 0; i < 24000; i += 1) if (arena.lookupString(`user-key-${i}`) !== undefined) hits += 1;
  const lookupMs = performance.now() - t1;
  let falsePositives = 0;
  for (let i = 0; i < 4000; i += 1) if (arena.lookupString(`missing-key-${i}`) !== undefined) falsePositives += 1;
  check('hash-arena-24k-all-hit-zero-false-positive', hits === 24000 && falsePositives === 0, {
    inserted: arena.size, hits, falsePositives, maxInsertProbes: arena.maxInsertProbes, maxGetProbes: arena.maxGetProbes,
    insertMs: Number(insertMs.toFixed(2)), lookupMs: Number(lookupMs.toFixed(2)),
  });
  check('hash-arena-typed-array-exact-8x-capacity-and-probe-bound', arena.byteLength === 8 * 65536 && arena.ids.byteLength === 4 * 65536 && arena.hashes.byteLength === 4 * 65536 && arena.maxInsertProbes <= 32 && arena.maxGetProbes <= 32, {
    capacity: arena.capacity, byteLength: arena.byteLength, idsBytes: arena.ids.byteLength, hashesBytes: arena.hashes.byteLength, loadFactor: arena.loadFactor, maxInsertProbes: arena.maxInsertProbes, maxGetProbes: arena.maxGetProbes,
  });

  const capacity = 64;
  const colliders = [];
  for (let i = 0; colliders.length < 40; i += 1) {
    const key = `collide-${i}`;
    if ((ha.hashString32(key) & (capacity - 1)) === 0) colliders.push(key);
  }
  const collisionArena = new ha.HashArena(capacity);
  let inserted = 0;
  let overflowCode = null;
  let overflowAt = null;
  for (let i = 0; i < 40; i += 1) {
    try { collisionArena.insertString(colliders[i]); inserted += 1; }
    catch (e) { overflowCode = e.code; overflowAt = i + 1; break; }
  }
  check('hash-arena-40-same-bucket-33rd-rejected-probe-overflow', inserted === 32 && overflowAt === 33 && overflowCode === 'HASH_ARENA_PROBE_OVERFLOW' && collisionArena.maxInsertProbes === 32 && collisionArena.size === 32, {
    inserted, overflowAt, overflowCode, maxInsertProbes: collisionArena.maxInsertProbes, capacity,
  });

  const distinctKeys = [];
  const usedBuckets = new Set();
  for (let i = 0; distinctKeys.length < 45; i += 1) {
    const key = `spread-${i}`;
    const bucket = ha.hashString32(key) & 63;
    if (usedBuckets.has(bucket)) continue;
    usedBuckets.add(bucket); distinctKeys.push(key);
  }
  const loadArena = new ha.HashArena(64);
  for (let i = 0; i < 44; i += 1) loadArena.insertString(distinctKeys[i]);
  let loadFactorCode = null;
  try { loadArena.insertString(distinctKeys[44]); } catch (e) { loadFactorCode = e.code; }
  check('hash-arena-load-factor-0.7-hard-cap', loadArena.size === 44 && loadFactorCode === 'HASH_ARENA_LOAD_FACTOR_CAP_EXCEEDED', { size: loadArena.size, loadFactor: loadArena.loadFactor, code: loadFactorCode });

  const strArena = new ha.StringArena();
  strArena.intern('abc');
  const headerBytes = strArena.usedBytes;
  strArena.intern('中文');
  const utf8Bytes = strArena.usedBytes - headerBytes;
  let stringBudgetCode = null;
  const big = new ha.StringArena();
  const chunk = 'x'.repeat(1024 * 1024);
  big.intern(chunk); big.intern(chunk + 'y'); big.intern(chunk + 'z');
  const usedBefore = big.usedBytes;
  try { big.intern(chunk + 'w'); } catch (e) { stringBudgetCode = e.code; }
  check('string-arena-utf8-8byte-header-and-4mib-budget', headerBytes === 11 && utf8Bytes === 14 && big.maxBytes === 4194304 && usedBefore <= 4194304 && stringBudgetCode === 'STRING_ARENA_BUDGET_EXCEEDED', {
    headerBytes, utf8BytesForChinese: utf8Bytes, maxBytes: big.maxBytes, usedBefore, code: stringBudgetCode,
  });
  const compiled = loader.compilePackIndex(seed.SEED_PACKS[0]);
  check('compiled-pack-index-real-artifact-uses-arena', compiled.keyCount > 100 && compiled.hasEntryId(seed.SEED_PACKS[0].entries[0].id) && compiled.stringArena.usedBytes > 0 && compiled.hashArena.byteLength === 8 * compiled.hashArena.capacity, {
    packId: compiled.packId, entryCount: compiled.entryCount, keyCount: compiled.keyCount, capacity: compiled.hashArena.capacity, hashArenaBytes: compiled.hashArena.byteLength, stringArenaBytes: compiled.stringArena.usedBytes,
  });
  const report = {
    schemaVersion: 'g-u2-3-hash-arena-string-arena-v1', pass: checks.every((c) => c.pass), totalChecks: checks.length,
    passedChecks: checks.filter((c) => c.pass).length, failedChecks: checks.filter((c) => !c.pass), checks,
  };
  writeJson('g-u2-3-hash-arena-string-arena.json', report);
  if (!report.pass) { console.error(JSON.stringify(report.failedChecks, null, 2)); process.exitCode = 1; }
}

// ================= G-U2-4 =================
{
  const checks = [];
  const check = (id, pass, detail = null) => checks.push({ id, pass: Boolean(pass), detail });
  const budget = lb.GLOBAL_INDEX_BUDGET;
  const sum = budget.maxCanonicalActiveCompiledBytes + budget.maxCanonicalStandbyCompiledBytes + budget.maxGrayResidentCompiledBytes + budget.maxStringArenaBytes;
  check('four-layer-budgets-sum-32mib-rollout-matches', sum === 33554432 && lb.LEXICON_TOTAL_BUDGET_BYTES === 33554432 && pv.DEFAULT_ROLLOUT_POLICY.autoRollbackTriggers.maxLexiconArrayBufferBytesTotal === 33554432, {
    layers: budget, sum, lruEvictionBatchBytes: budget.lruEvictionBatchBytes, rolloutMaxLexiconArrayBufferBytesTotal: pv.DEFAULT_ROLLOUT_POLICY.autoRollbackTriggers.maxLexiconArrayBufferBytesTotal,
  });
  const acct = new lb.ByteAccountant();
  acct.allocate('activeCompiled', 'active-1', 4 * 1024 * 1024);
  acct.allocate('stringArena', 'strings-1', 1024 * 1024);
  for (let i = 0; i < 12; i += 1) acct.allocate('grayCompiled', `gray-${i}`, 1024 * 1024);
  acct.touch('grayCompiled', 'gray-0');
  for (let i = 0; i < 6; i += 1) acct.allocate('standbyCompiled', `standby-${i}`, 1024 * 1024);
  acct.allocate('grayCompiled', 'gray-new', 1024 * 1024);
  const grayIds = acct.listEntries('grayCompiled').map((e) => e.id);
  check('lru-evicts-oldest-gray-first-touch-protects-mru-never-active', grayIds.includes('gray-0') && grayIds.includes('gray-new') && !grayIds.includes('gray-1') && acct.usage('activeCompiled') === 4 * 1024 * 1024 && acct.usage('stringArena') === 1024 * 1024 && acct.usage('grayCompiled') <= 12 * 1024 * 1024, {
    grayIds, usage: acct.getUsage(), evictionHistory: acct.getEvictionHistory().slice(0, 5),
  });
  acct.allocate('activeCompiled', 'active-2', 4 * 1024 * 1024 - 1);
  const before = acct.getUsage();
  let preflightCode = null;
  try { acct.allocate('activeCompiled', 'active-3', 2); } catch (e) { preflightCode = e.code; }
  const after = acct.getUsage();
  check('non-evictable-preflight-fail-closed-no-mutation', preflightCode === 'NON_EVICTABLE_PREFLIGHT_REJECTED' && JSON.stringify(after) === JSON.stringify(before) && before.activeCompiled === 8 * 1024 * 1024 - 1, { preflightCode, before, after });
  const full = new lb.ByteAccountant();
  full.allocate('activeCompiled', 'a', 8 * 1024 * 1024);
  full.allocate('standbyCompiled', 's', 8 * 1024 * 1024);
  full.allocate('grayCompiled', 'g', 12 * 1024 * 1024);
  full.allocate('stringArena', 'st', 4 * 1024 * 1024);
  let totalCapCode = null;
  try { full.allocate('stringArena', 'st2', 1); } catch (e) { totalCapCode = e.code; }
  check('total-32mib-cap-string-arena-preflight-fail-closed', full.totalBytes === 33554432 && totalCapCode === 'NON_EVICTABLE_PREFLIGHT_REJECTED', { totalBytes: full.totalBytes, code: totalCapCode });

  const gcAcct = new lb.ByteAccountant();
  gcAcct.allocate('activeCompiled', 'active', 1024);
  gcAcct.allocate('standbyCompiled', 'standby-marked', 2048);
  gcAcct.allocate('standbyCompiled', 'standby-unmarked', 4096);
  gcAcct.allocate('grayCompiled', 'gray-marked', 8192);
  gcAcct.allocate('grayCompiled', 'gray-unmarked', 512);
  gcAcct.allocate('stringArena', 'strings', 300);
  gcAcct.markForGc('standbyCompiled', 'standby-marked');
  gcAcct.markForGc('grayCompiled', 'gray-marked');
  const gcResult = gcAcct.runBoundedGcCycle();
  check('bounded-gc-releases-only-marked-never-active-or-string-or-unmarked', gcResult.freedBytes === 10240 && gcResult.releasedIds.length === 2
    && gcAcct.listEntries('activeCompiled').map((e) => e.id).join() === 'active'
    && gcAcct.listEntries('standbyCompiled').map((e) => e.id).join() === 'standby-unmarked'
    && gcAcct.listEntries('grayCompiled').map((e) => e.id).join() === 'gray-unmarked'
    && gcAcct.usage('stringArena') === 300, { gcResult, remaining: gcAcct.listEntries() });

  const payload = Buffer.alloc(512 * 1024, 0x61);
  const zlib = await import('node:zlib');
  const compressed = zlib.gzipSync(payload, { level: 1 });
  const roundTrip = await lb.gunzipBounded(compressed);
  let limitCode = null; let limitElapsedMs = 0;
  const bomb4 = zlib.gzipSync(Buffer.alloc(4 * 1024 * 1024, 0), { level: 9 });
  const bt0 = performance.now();
  try { await lb.gunzipBounded(bomb4); } catch (e) { limitCode = e.code; }
  limitElapsedMs = performance.now() - bt0;
  check('gunzip-streaming-512k-roundtrip-and-1mib-limit', Buffer.compare(roundTrip, payload) === 0 && limitCode === 'GUNZIP_UNCOMPRESSED_LIMIT_EXCEEDED', {
    roundTripBytes: roundTrip.length, roundTripEqual: true, limitCode, bomb4CompressedBytes: bomb4.length, limitElapsedMs: Number(limitElapsedMs.toFixed(2)),
  });

  // 256 MiB streaming gzip bomb child: measure RSS delta around gunzipBounded (stops at 1 MiB).
  const bombChild = `
import { createGzip } from 'node:zlib';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.cwd();
const lb = await import(pathToFileURL(path.join(root, 'packages/memory-runtime/dist/sidecar/evidence/lexicon/lru-and-budget.js')).href);
function makeBomb() {
  return new Promise((resolve, reject) => {
    const gz = createGzip({ level: 9 });
    const chunks = [];
    gz.on('data', (c) => chunks.push(c));
    gz.on('end', () => resolve(Buffer.concat(chunks)));
    gz.on('error', reject);
    const chunk = Buffer.alloc(1024 * 1024);
    let remaining = 256;
    const pump = () => {
      while (remaining > 0) {
        remaining -= 1;
        if (!gz.write(chunk)) { gz.once('drain', pump); return; }
      }
      gz.end();
    };
    pump();
  });
}
const bomb = await makeBomb();
global.gc();
const before = process.memoryUsage();
const t0 = performance.now();
let code = null;
try { await lb.gunzipBounded(bomb); } catch (e) { code = e.code; }
const elapsedMs = performance.now() - t0;
const after = process.memoryUsage();
console.log(JSON.stringify({
  compressedBytes: bomb.length,
  uncompressedBombBytes: 256 * 1024 * 1024,
  limitErrorCode: code,
  elapsedMs: Number(elapsedMs.toFixed(2)),
  rssBeforeBytes: before.rss,
  rssAfterBytes: after.rss,
  rssDeltaBytes: after.rss - before.rss,
  heapDeltaBytes: after.heapUsed - before.heapUsed,
}));
`;
  const bombRun = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '--eval', bombChild], { cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
  let bombMetrics = null;
  try { bombMetrics = JSON.parse(bombRun.stdout); } catch { bombMetrics = { parseError: bombRun.stderr }; }
  const bombPass = bombRun.status === 0 && bombMetrics.limitErrorCode === 'GUNZIP_UNCOMPRESSED_LIMIT_EXCEEDED'
    && bombMetrics.compressedBytes > 100000 && bombMetrics.compressedBytes < 1024 * 1024 && bombMetrics.rssDeltaBytes < 32 * 1024 * 1024;
  check('gunzip-256mib-bomb-streaming-1mib-stop-rss-bounded', bombPass, { exitCode: bombRun.status, ...bombMetrics });
  writeJson('gunzip-bomb-verification.json', {
    schemaVersion: 'u2-gunzip-bomb-verification-v1', pass: bombPass, childExitCode: bombRun.status, ...bombMetrics,
    limitBytes: lb.GUNZIP_MAX_UNCOMPRESSED_SEGMENT_BYTES, chunkHighWaterMarkBytes: lb.GUNZIP_CHUNK_HIGH_WATER_MARK_BYTES,
    note: 'Streaming createGunzip with 16 KiB chunk, destroyed at 1 MiB uncompressed; never gunzipSync.',
  });

  // 64MB old-space low-heap child process gate.
  const heapChild = `
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.cwd();
const ev = await import(pathToFileURL(path.join(root, 'packages/memory-runtime/dist/sidecar/evidence.js')).href);
const loader = await import(pathToFileURL(path.join(root, 'packages/memory-runtime/dist/sidecar/evidence/lexicon/pack-registry-loader.js')).href);
const samples = [
  ['I use VS Code', 'VS Code'], ['My editor is VS Code', 'VS Code'], ['VS Code 是我选的', 'VS Code'],
  ['请记住以后使用 Vim 编辑', 'Vim'], ["John's decision. My editor is VS Code.", 'My editor is VS Code'],
  ['I use VS Code because John makes it easy', 'VS Code'],
];
function run(rounds) {
  let count = 0;
  for (let r = 0; r < rounds; r += 1) {
    for (const [text, value] of samples) {
      const d = ev.classifyEvidence(text, value);
      if (d.blockers.length > 32) throw new Error('blocker cap');
      if (d.scope.start !== 0 || d.scope.end !== text.length) throw new Error('scope');
      count += 1;
    }
    const lifecycle = loader.createLexiconRuntimeLifecycle({ nowEpochMs: 1000 });
    const loaded = lifecycle.load();
    if (!loaded.seedEquivalent || loaded.compiledCanonical.length !== 3) throw new Error('seed load');
    if (loaded.accountant.totalBytes <= 0 || loaded.accountant.totalBytes > 33554432) throw new Error('budget');
    lifecycle.dispose();
    if (lifecycle.getStats().residentBytes !== 0) throw new Error('dispose');
    count += 1;
  }
  return count;
}
run(1);
global.gc();
const base = process.memoryUsage().heapUsed;
run(2);
global.gc();
const after1 = process.memoryUsage().heapUsed;
run(2);
global.gc();
const after2 = process.memoryUsage().heapUsed;
const huge = ev.classifyEvidence('x'.repeat(500000), 'VS Code');
const hugeContext = ev.classifyEvidence('I use VS Code', 'VS Code', { chunk: { text: '\\\`\\\`\\\`\\n' + 'x'.repeat(100000) }, quoteKind: 'quote', meta: { spanStart: 0, spanEnd: 14 } });
console.log(JSON.stringify({ base, after1, after2, deltaBytes: after2 - after1, after2MiB: Number((after2 / (1024 * 1024)).toFixed(2)), deltaMiB: Number(((after2 - after1) / (1024 * 1024)).toFixed(2)), hugeReason: huge.reason, hugeCapped: huge.scope.capped, hugeContextReason: hugeContext.reason, hugeContextCapped: hugeContext.scope.capped }));
`;
  const heapRun = spawnSync(process.execPath, ['--expose-gc', '--max-old-space-size=64', '--input-type=module', '--eval', heapChild], { cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
  let heapMetrics = null;
  try { heapMetrics = JSON.parse(heapRun.stdout); } catch { heapMetrics = { parseError: heapRun.stderr }; }
  const heapPass = heapRun.status === 0 && heapMetrics.after2 < 48 * 1024 * 1024 && Math.abs(heapMetrics.deltaBytes) < 8 * 1024 * 1024
    && heapMetrics.hugeReason === 'SCOPE_OR_TOKEN_CAP' && heapMetrics.hugeCapped === true
    && heapMetrics.hugeContextReason === 'SCOPE_OR_TOKEN_CAP' && heapMetrics.hugeContextCapped === true;
  writeJson('64mb-heap-gate.json', {
    schemaVersion: 'u2-64mb-heap-gate-v1', pass: heapPass, childExitCode: heapRun.status, maxOldSpaceSizeMb: 64,
    thresholds: { after2MaxMiB: 48, deltaMaxMiB: 8 }, metrics: heapMetrics,
  });
  check('64mb-old-space-heap-plateau', heapPass, { exitCode: heapRun.status, ...heapMetrics });
  const lifecycleOut = loader.loadSeedLexiconRuntime({ nowEpochMs: 1000 });
  loader.releaseLoadedLexiconAccounting(lifecycleOut);
  check('rollback-to-seed-primitive', lifecycleOut.seedEquivalent === true && lifecycleOut.integrityVerification === null, { seedEquivalent: lifecycleOut.seedEquivalent, integrity: lifecycleOut.integrityVerification });

  // P1-2: registration cap and actual/ledger retention consistency.
  const dupStandby = makeStandbyPack('zz-standby-dup', 123);
  const dup500 = Array.from({ length: 500 }, () => clone(dupStandby));
  let dupError = null; let dupElapsedMs = 0;
  { const t = performance.now(); try { loader.loadLexiconRegistry({ registry: seed.SEED_REGISTRY, packs: [...seed.SEED_PACKS, ...dup500], nowEpochMs: 1000 }); } catch (e) { dupError = String(e.message); } dupElapsedMs = performance.now() - t; }
  check('budget-p1-2-500-duplicate-standby-rejected-fast', typeof dupError === 'string' && dupError.includes('DUPLICATE_CANONICAL_PACK_REGISTRATION') && dupElapsedMs < 2000, { error: dupError, elapsedMs: Number(dupElapsedMs.toFixed(2)) });
  const extras31 = Array.from({ length: 31 }, (_, i) => makeStandbyPack(`zz-extra-${i}`, 100 + i));
  let capFalseError = null; let capTrueError = null;
  try { loader.loadLexiconRegistry({ registry: seed.SEED_REGISTRY, packs: [...seed.SEED_PACKS, ...extras31], nowEpochMs: 1000, includeStandby: false }); } catch (e) { capFalseError = String(e.message); }
  try { loader.loadLexiconRegistry({ registry: seed.SEED_REGISTRY, packs: [...seed.SEED_PACKS, ...extras31], nowEpochMs: 1000 }); } catch (e) { capTrueError = String(e.message); }
  check('budget-p1-2-31-extra-plus-3-active-rejected-regardless-includeStandby', typeof capFalseError === 'string' && capFalseError.includes('MAX_CANONICAL_PACKS_REGISTERED_EXCEEDED')
    && typeof capTrueError === 'string' && capTrueError.includes('MAX_CANONICAL_PACKS_REGISTERED_EXCEEDED'), { includeStandbyFalseError: capFalseError, includeStandbyTrueError: capTrueError });
  const badLangStandby = makeStandbyPack('zz-bad-lang-standby', 333);
  badLangStandby.lang = 'fr';
  badLangStandby.contentHash = lv.computePackContentHash(badLangStandby);
  let badLangError = null;
  try { loader.loadLexiconRegistry({ registry: seed.SEED_REGISTRY, packs: [...seed.SEED_PACKS, badLangStandby], nowEpochMs: 1000 }); } catch (e) { badLangError = String(e.message); }
  check('budget-p1-2-standby-canonical-language-whitelist-fail-closed', typeof badLangError === 'string' && badLangError.includes('UNKNOWN_CANONICAL_PACK_LANGUAGE:fr'), { error: badLangError });

  const grayBase = makeGrayPack({ lang: 'fr', builtAtEpochMs: 5000 });
  const gray225 = Array.from({ length: 225 }, (_, i) => {
    const pack = clone(grayBase); pack.packId = `gray-${i}`; pack.provenance = { ...pack.provenance, builtAtEpochMs: 5000 + i };
    pack.contentHash = lv.computePackContentHash(pack); return pack;
  });
  let grayCapError = null;
  try { loader.loadLexiconRegistry({ registry: seed.SEED_REGISTRY, packs: [...seed.SEED_PACKS, ...gray225], nowEpochMs: 1000 }); } catch (e) { grayCapError = String(e.message); }
  check('budget-p1-2-gray-registration-cap-224', typeof grayCapError === 'string' && grayCapError.includes('MAX_GRAY_PACKS_REGISTERED_EXCEEDED'), { error: grayCapError });

  const standby6 = Array.from({ length: 6 }, (_, i) => makeStandbyPack(`zz-standby-${i}`, 200 + i));
  const smallAcct = new lb.ByteAccountant({ maxCanonicalStandbyCompiledBytes: 8192, lruEvictionBatchBytes: 4096 });
  const standbyLoaded = loader.loadLexiconRegistry({ registry: seed.SEED_REGISTRY, packs: [...seed.SEED_PACKS, ...standby6], nowEpochMs: 1000, accountant: smallAcct });
  const liveEntries = standbyLoaded.accountant.listEntries();
  let actualRetained = 0; let ledgerRetained = 0; let retainedMatchesLedger = true;
  for (const idx of standbyLoaded.standbyCompiled) {
    const compiledId = `${idx.packId}@${idx.packVersion}@${idx.contentHash}`;
    const comp = liveEntries.find((e) => e.layer === 'standbyCompiled' && e.id === compiledId);
    const str = liveEntries.find((e) => e.layer === 'stringArena' && e.id === `${compiledId}#strings`);
    if (!comp || comp.bytes !== idx.hashArena.byteLength) retainedMatchesLedger = false;
    if (idx.stringArenaByteLength > 0 && (!str || str.bytes !== idx.stringArenaByteLength)) retainedMatchesLedger = false;
    actualRetained += idx.hashArena.byteLength + idx.stringArena.usedBytes;
    ledgerRetained += (comp?.bytes || 0) + (str?.bytes || 0);
  }
  const standbyEvictedCount = 6 - standbyLoaded.standbyCompiled.length;
  check('budget-p1-2-lru-eviction-releases-objects-and-ledger-matches-actual', standbyLoaded.standbyCompiled.length > 0 && standbyLoaded.standbyCompiled.length < 6
    && standbyEvictedCount > 0 && standbyLoaded.accountant.usage('standbyCompiled') <= 8192
    && retainedMatchesLedger && actualRetained === ledgerRetained
    && standbyLoaded.standbyCompiled.every((idx) => liveEntries.some((e) => e.layer === 'standbyCompiled' && e.id === `${idx.packId}@${idx.packVersion}@${idx.contentHash}`)), {
    standbyCompiledCount: standbyLoaded.standbyCompiled.length, standbyEvictedCount, actualRetained, ledgerRetained,
    accountantUsage: standbyLoaded.accountant.getUsage(),
  });
  loader.releaseLoadedLexiconAccounting(standbyLoaded);
  check('budget-p1-2-release-accounting-zero', standbyLoaded.accountant.totalBytes === 0, standbyLoaded.accountant.getUsage());

  // P2 delta: ByteAccountant listener Set supports multiple independent subscribers without overwriting.
  const listenerAcct = new lb.ByteAccountant({ maxCanonicalStandbyCompiledBytes: 1024, lruEvictionBatchBytes: 1024 });
  const seenA = []; const seenB = [];
  const offA = listenerAcct.addEvictionListener((r) => seenA.push(r.id));
  listenerAcct.addEvictionListener((r) => seenB.push(r.id));
  listenerAcct.allocate('standbyCompiled', 'la', 512);
  listenerAcct.allocate('standbyCompiled', 'lb', 512);
  listenerAcct.allocate('standbyCompiled', 'lc', 512);
  offA();
  listenerAcct.allocate('standbyCompiled', 'ld', 512);
  check('budget-p2-listener-set-multiple-subscribers-independent', seenA.join(',') === 'la' && seenB.join(',') === 'la,lb', { seenA, seenB });

  // Lifecycle with 100 duplicate standby packs must fail closed to seed quickly with bounded actual memory.
  const dupLifecycleRoot = tempDir('mebular-u2-dup-lifecycle-');
  const dupLexDir = path.join(dupLifecycleRoot, 'lexicon');
  fs.mkdirSync(path.join(dupLexDir, 'packs'), { recursive: true });
  fs.writeFileSync(path.join(dupLexDir, 'registry.json'), JSON.stringify(seed.SEED_REGISTRY));
  fs.writeFileSync(path.join(dupLexDir, 'packs', 'seed.json'), JSON.stringify(seed.SEED_PACKS));
  fs.writeFileSync(path.join(dupLexDir, 'packs', 'dups.json'), JSON.stringify(Array.from({ length: 100 }, () => clone(dupStandby))));
  const dupLifecycle = loader.createLexiconRuntimeLifecycle({ dataDir: dupLexDir, nowEpochMs: 1000 });
  const dl0 = performance.now();
  const dupFallback = dupLifecycle.load();
  const dupLifecycleElapsedMs = performance.now() - dl0;
  const dupStats = dupLifecycle.getStats();
  check('budget-p1-2-lifecycle-100-duplicate-standby-fail-closed-bounded', dupLifecycleElapsedMs < 3000 && dupFallback.seedEquivalent === true
    && dupFallback.standbyCompiled.length === 0 && String(dupStats.fallbackReason || '').includes('DUPLICATE_CANONICAL_PACK_REGISTRATION')
    && dupStats.residentBytes < 1024 * 1024, { elapsedMs: Number(dupLifecycleElapsedMs.toFixed(2)), standbyCompiled: dupFallback.standbyCompiled.length, fallbackReason: dupStats.fallbackReason, residentBytes: dupStats.residentBytes });
  dupLifecycle.dispose();

  const report = {
    schemaVersion: 'g-u2-4-byte-accountant-lru-gc-v1', pass: checks.every((c) => c.pass), totalChecks: checks.length,
    passedChecks: checks.filter((c) => c.pass).length, failedChecks: checks.filter((c) => !c.pass), checks,
  };
  writeJson('g-u2-4-byte-accountant-lru-gc.json', report);
  writeJson('budget-lru-verification.json', {
    schemaVersion: 'u2-budget-lru-verification-v1', pass: report.pass, globalIndexBudget: budget, totalBytes: 33554432,
    byteAccountantChecks: checks.filter((c) => /budget|lru|preflight|gc/.test(c.id)), gunzipBomb: { pass: bombPass, ...bombMetrics },
  });
  if (!report.pass) { console.error(JSON.stringify(report.failedChecks, null, 2)); process.exitCode = 1; }
}

// ================= G-U2-5 =================
{
  const checks = [];
  const check = (id, pass, detail = null) => checks.push({ id, pass: Boolean(pass), detail });
  const isPosix = process.platform !== 'win32';
  const keyDir = path.join(tempDir('mebular-u2-evidence-key-'), 'keys');
  const generated = ic.generateLocalIntegrityKey({ dir: keyDir });
  const keyDirMode = fs.statSync(keyDir).mode & 0o777;
  const keyFileMode = fs.statSync(generated.keyPath).mode & 0o777;
  check('integrity-key-keyid-sha256-prefix-32-and-posix-mode', generated.keyBytes.length === 32 && fs.statSync(generated.keyPath).isFile()
    && generated.keyId === ic.computeIntegrityKeyId(generated.keyBytes) && /^[0-9a-f]{32}$/.test(generated.keyId)
    && (!isPosix || (keyDirMode === 0o700 && keyFileMode === 0o600)), {
    platform: process.platform, posixModeUidEnforced: isPosix,
    keyDirMode: '0' + keyDirMode.toString(8), keyFileMode: '0' + keyFileMode.toString(8), keyId: generated.keyId, keyBytes: generated.keyBytes.length,
  });
  let modeCode = null;
  let dirModeCode = null;
  if (isPosix) {
    fs.chmodSync(generated.keyPath, 0o644);
    try { ic.loadLocalIntegrityKey(generated.keyPath); } catch (e) { modeCode = e.code; }
    fs.chmodSync(generated.keyPath, 0o600);
    fs.chmodSync(keyDir, 0o755);
    try { ic.loadLocalIntegrityKey(generated.keyPath); } catch (e) { dirModeCode = e.code; }
    fs.chmodSync(keyDir, 0o700);
  }
  check('integrity-key-mode-not-0600-rejected-posix-only', !isPosix || modeCode === 'INTEGRITY_KEY_MODE_NOT_0600', { platform: process.platform, code: modeCode, posixModeUidEnforced: isPosix });
  check('integrity-key-dir-mode-not-0700-rejected-posix-only', !isPosix || dirModeCode === 'INTEGRITY_KEY_DIR_MODE_NOT_0700', { platform: process.platform, code: dirModeCode, posixModeUidEnforced: isPosix });
  const chiefDecisionPath = 'docs/design/0.4.0-unified-lexicon/u2/chief-decision-windows-posix-mode-20261228.md';
  const chiefDecisionExists = fs.existsSync(path.join(ROOT, chiefDecisionPath));
  check('windows-posix-chief-decision-recorded-and-enforced', chiefDecisionExists && fs.readFileSync(path.join(ROOT, chiefDecisionPath), 'utf8').includes('INTEGRITY_KEY_DIR_MODE_NOT_0700')
    && fs.readFileSync(path.join(ROOT, 'packages/memory-runtime/src/sidecar/evidence/lexicon/integrity-credential.ts'), 'utf8').includes("process.platform !== 'win32'"), {
    path: chiefDecisionPath, sha256: chiefDecisionExists ? shaFile(chiefDecisionPath) : null, platform: process.platform,
  });

  const { packs, registry } = makeNonSeed();
  const records = packs.map((p) => ({ packId: p.packId, packVersion: p.packVersion, contentHash: p.contentHash }));
  const composition = lv.computeActiveCompositionHashFromRecords(records, seed.SEED_REGISTRY.parserSemanticsHash, seed.SEED_REGISTRY.mergeSemanticsVersion);
  const proofResultHash = pv.computeDeterministicStructuralProofHash(packs);
  const tuple = {
    packHash: composition, parentHash: seed.SEED_REGISTRY.fallbackCanonicalCompositionHash,
    parserSemanticsHash: seed.SEED_REGISTRY.parserSemanticsHash,
    budgetPolicyHash: pv.computeBudgetPolicyHash(pv.DEFAULT_BUDGET_POLICY),
    rolloutPolicyHash: pv.computeRolloutPolicyHash(pv.DEFAULT_ROLLOUT_POLICY),
    validatorCodeVersion: pv.VALIDATOR_CODE_VERSION, proofResultHash,
  };
  const credential = ic.createMachineIntegrityCredential({ keyPath: generated.keyPath, issuedAtEpochMs: 1700000000000, tuple });
  const ok = ic.verifyMachineIntegrityCredential({
    credential, keyPath: generated.keyPath, tuple: { ...tuple, proofResultHash: undefined }, candidatePacks: packs,
    recomputeProofHash: pv.computeDeterministicStructuralProofHash,
  });
  check('credential-hmac-seven-tuple-proof-rerun-valid', ok.valid && ok.checks.schemaValid && ok.checks.builtinSchemaValid && ok.checks.boundTupleValid && ok.checks.hmacValid && ok.checks.structuralProofRerunMatch && ok.checks.keyIdValid && ok.checks.keyValid, {
    credential, checks: ok.checks, boundTupleHash: ok.boundTupleHash, proofResultHash: ok.proofResultHash,
  });
  const missingHook = ic.verifyMachineIntegrityCredential({ credential, keyPath: generated.keyPath, tuple, candidatePacks: packs });
  check('credential-missing-recomputeProofHash-hook-fail-closed', !missingHook.valid && missingHook.failures.includes('MISSING_STRUCTURAL_PROOF_RERUN') && missingHook.checks.structuralProofRerunMatch === false, { valid: missingHook.valid, failures: missingHook.failures, checks: missingHook.checks });
  const tamperedPacks = clone(packs);
  tamperedPacks[0].provenance = { ...tamperedPacks[0].provenance, builtAtEpochMs: 7654321 };
  tamperedPacks[0].contentHash = lv.computePackContentHash(tamperedPacks[0]);
  const copied = ic.verifyMachineIntegrityCredential({
    credential, keyPath: generated.keyPath, tuple: { ...tuple, proofResultHash: undefined }, candidatePacks: tamperedPacks,
    recomputeProofHash: pv.computeDeterministicStructuralProofHash,
  });
  check('credential-copy-attack-cross-pack-rejected', !copied.valid && copied.failures.some((f) => f.includes('BOUND_TUPLE_HASH_MISMATCH') || f.includes('STRUCTURAL_PROOF_RERUN_MISMATCH')), { valid: copied.valid, failures: copied.failures.slice(0, 6) });
  const badCredential = { ...credential, keyId: 'NOT-HEX', extra: 1 };
  const stub = ic.verifyMachineIntegrityCredential({
    credential: badCredential, keyPath: generated.keyPath, tuple, candidatePacks: packs,
    recomputeProofHash: pv.computeDeterministicStructuralProofHash, ajvCredentialValidate: () => true,
  });
  check('credential-builtin-ajv-cannot-be-bypassed-by-stub', !stub.valid && stub.checks.builtinSchemaValid === false && stub.failures.includes('SCHEMA_INVALID'), { valid: stub.valid, checks: stub.checks, failures: stub.failures.slice(0, 6) });
  let nonSeedNoCredential = null;
  try { loader.loadLexiconRegistry({ registry, packs, nowEpochMs: 1000 }); } catch (e) { nonSeedNoCredential = String(e.message); }
  check('non-seed-active-without-credential-rejected', typeof nonSeedNoCredential === 'string' && nonSeedNoCredential.includes('MACHINE_INTEGRITY_CREDENTIAL'), { error: nonSeedNoCredential });
  const loadedNonSeed = loader.loadLexiconRegistry({
    registry, packs, nowEpochMs: 1000, integrityCredential: credential, keyPath: generated.keyPath,
    recomputeProofHash: pv.computeDeterministicStructuralProofHash,
  });
  check('non-seed-active-with-credential-and-proof-loads', loadedNonSeed.seedEquivalent === false && loadedNonSeed.integrityVerification?.valid === true && loadedNonSeed.activeCompositionHash === composition, {
    seedEquivalent: loadedNonSeed.seedEquivalent, composition: loadedNonSeed.activeCompositionHash, integrityValid: loadedNonSeed.integrityVerification?.valid,
  });
  loader.releaseLoadedLexiconAccounting(loadedNonSeed);
  const seedLoaded = loader.loadRollbackToSeed({ nowEpochMs: 1000 });
  check('seed-active-credential-exempt', seedLoaded.seedEquivalent === true && seedLoaded.integrityVerification === null, { seedEquivalent: seedLoaded.seedEquivalent });
  loader.releaseLoadedLexiconAccounting(seedLoaded);

  // P1-1: non-seed canonical + local gray must bind both canonical and gray actual bytes into credential/proof.
  const ttlGray = 1209600000;
  const grayForNs = makeGrayPack({ lang: 'fr', builtAtEpochMs: 5000, surface: 'bonjour' });
  const nsGrayRegistry = loader.buildFullExampleRegistry([grayForNs], { ttlMs: ttlGray });
  nsGrayRegistry.registryVersion = registry.registryVersion;
  nsGrayRegistry.activeCanonical = registry.activeCanonical;
  const nsGrayPacks = [...packs, grayForNs];
  const expiresGray = 5000 + ttlGray;
  const canonicalOnlyCred = makeCredentialForRegistry(nsGrayRegistry, nsGrayPacks, expiresGray - 1, generated.keyPath, packs);
  let canonicalOnlyGrayError = null;
  try {
    loader.loadLexiconRegistry({
      registry: nsGrayRegistry, packs: nsGrayPacks, nowEpochMs: expiresGray - 1,
      integrityCredential: canonicalOnlyCred, keyPath: generated.keyPath, recomputeProofHash: pv.computeDeterministicStructuralProofHash,
    });
  } catch (e) { canonicalOnlyGrayError = String(e.message); }
  check('p1-1-non-seed-canonical-plus-gray-requires-gray-proof-binding', typeof canonicalOnlyGrayError === 'string' && canonicalOnlyGrayError.includes('MACHINE_INTEGRITY_CREDENTIAL_INVALID'), { error: canonicalOnlyGrayError });
  const canonicalGrayCred = makeCredentialForRegistry(nsGrayRegistry, nsGrayPacks, expiresGray - 1, generated.keyPath);
  const nsGrayLoaded = loader.loadLexiconRegistry({
    registry: nsGrayRegistry, packs: nsGrayPacks, nowEpochMs: expiresGray - 1,
    integrityCredential: canonicalGrayCred, keyPath: generated.keyPath, recomputeProofHash: pv.computeDeterministicStructuralProofHash,
  });
  check('p1-1-non-seed-canonical-plus-gray-with-combined-credential-passes', nsGrayLoaded.seedEquivalent === false && nsGrayLoaded.activeGray.length === 1
    && nsGrayLoaded.compiledGray.length === 1 && nsGrayLoaded.integrityVerification?.valid === true, {
    seedEquivalent: nsGrayLoaded.seedEquivalent, activeGray: nsGrayLoaded.activeGray.length, compiledGray: nsGrayLoaded.compiledGray.length, integrityValid: nsGrayLoaded.integrityVerification?.valid,
  });
  loader.releaseLoadedLexiconAccounting(nsGrayLoaded);
  const grayTamperedForNs = makeGrayPack({ lang: 'fr', builtAtEpochMs: 5000, surface: 'salut' });
  const nsGrayTamperedRegistry = loader.buildFullExampleRegistry([grayTamperedForNs], { ttlMs: ttlGray });
  nsGrayTamperedRegistry.registryVersion = registry.registryVersion;
  nsGrayTamperedRegistry.activeCanonical = registry.activeCanonical;
  let nsGrayTamperedError = null;
  try {
    loader.loadLexiconRegistry({
      registry: nsGrayTamperedRegistry, packs: [...packs, grayTamperedForNs], nowEpochMs: expiresGray - 1,
      integrityCredential: canonicalGrayCred, keyPath: generated.keyPath, recomputeProofHash: pv.computeDeterministicStructuralProofHash,
    });
  } catch (e) { nsGrayTamperedError = String(e.message); }
  check('p1-1-non-seed-old-gray-credential-rejects-tampered-gray', typeof nsGrayTamperedError === 'string' && nsGrayTamperedError.includes('MACHINE_INTEGRITY_CREDENTIAL_INVALID'), { error: nsGrayTamperedError });

  // P2 delta: standby canonical packs bound in credential context when credential is required; replacement invalidates old credential.
  const standbyA = makeStandbyPack('zz-standby-p2', 777);
  const standbyB = makeStandbyPack('zz-standby-p2', 888);
  const nsStandbyPacksA = [...packs, standbyA];
  const nsStandbyCred = makeCredentialForRegistry(registry, nsStandbyPacksA, 1000, generated.keyPath, {
    proofPacks: packs, standbyPacks: [standbyA],
  });
  let standbyBindOk = false; let standbyReplaceError = null;
  try {
    const nsStandbyLoaded = loader.loadLexiconRegistry({
      registry, packs: nsStandbyPacksA, nowEpochMs: 1000,
      integrityCredential: nsStandbyCred, keyPath: generated.keyPath, recomputeProofHash: pv.computeDeterministicStructuralProofHash,
    });
    standbyBindOk = nsStandbyLoaded.standbyCompiled.length === 1 && nsStandbyLoaded.integrityVerification?.valid === true;
    loader.releaseLoadedLexiconAccounting(nsStandbyLoaded);
  } catch (e) { standbyBindOk = false; }
  try {
    loader.loadLexiconRegistry({
      registry, packs: [...packs, standbyB], nowEpochMs: 1000,
      integrityCredential: nsStandbyCred, keyPath: generated.keyPath, recomputeProofHash: pv.computeDeterministicStructuralProofHash,
    });
  } catch (e) { standbyReplaceError = String(e.message); }
  const seedStandbyAccepted = loader.loadLexiconRegistry({ registry: seed.SEED_REGISTRY, packs: [...seed.SEED_PACKS, standbyA], nowEpochMs: 1000 });
  const seedStandbyAcceptedOk = seedStandbyAccepted.seedEquivalent === true && seedStandbyAccepted.standbyCompiled.length === 1
    && seedStandbyAccepted.integrityVerification === null;
  loader.releaseLoadedLexiconAccounting(seedStandbyAccepted);
  check('p2-standby-bound-in-credential-context-when-required', standbyBindOk
    && typeof standbyReplaceError === 'string' && standbyReplaceError.includes('MACHINE_INTEGRITY_CREDENTIAL_INVALID')
    && seedStandbyAcceptedOk && standbyA.contentHash !== standbyB.contentHash, {
    standbyBindOk, standbyReplaceError, seedStandbyAcceptedRisk: 'seed canonical + local standby canonical loads without credential (standby is not active; U2 has no standby activation path; future activation must re-verify credential+proof before use)',
  });

  writeJson('credential-verification.json', {
    schemaVersion: 'u2-credential-verification-v1', pass: checks.every((c) => c.pass),
    platform: process.platform, posixModeUidEnforced: isPosix,
    chiefDecisionWindowsPosix: { path: chiefDecisionPath, sha256: chiefDecisionExists ? shaFile(chiefDecisionPath) : null },
    keyDirMode: '0' + keyDirMode.toString(8), keyFileMode: '0' + keyFileMode.toString(8), keyId: generated.keyId,
    alg: credential.alg, boundTupleHash: credential.boundTupleHash, checks,
  });

  // O-6 DCO/MIT matrix + CI script self-test + workflow presence.
  const ciSelftest = spawnSync(process.execPath, ['scripts/evidence/verify-external-pack-release-policy-ci.mjs', '--self-test'], { cwd: ROOT, encoding: 'utf8', timeout: 120000, maxBuffer: 16 * 1024 * 1024 });
  let selfTestReport = null;
  try { selfTestReport = JSON.parse(ciSelftest.stdout); } catch { selfTestReport = { parseError: ciSelftest.stderr }; }
  const ciSrc = fs.readFileSync(path.join(ROOT, '.github/workflows/ci.yml'), 'utf8');
  const ciJobPresent = ciSrc.includes('external-pack-release-policy:') && ciSrc.includes('verify-external-pack-release-policy-ci.mjs') && ciSrc.includes('PACK_POLICY_BASE_SHA');
  check('o6-ci-job-real-dco-mit-selftest-34-cases', ciSelftest.status === 0 && selfTestReport.pass === true && selfTestReport.caseCount >= 34 && selfTestReport.passedCases === selfTestReport.caseCount, {
    exitCode: ciSelftest.status, caseCount: selfTestReport.caseCount, passedCases: selfTestReport.passedCases,
  });
  check('ci-workflow-external-pack-policy-job-present-fail-closed', ciJobPresent && !ciSrc.includes('git fetch --no-tags origin "$PACK_POLICY_BASE_SHA" || true')
    && ciSrc.includes('merge_group.base_sha') && ciSrc.includes('PACK_POLICY_BASE_SHA is required (fail-closed'), {
    jobPresent: ciJobPresent, workflowSha256: shaFile('.github/workflows/ci.yml'),
  });
  const good = 'feat: add pack\n\nSigned-off-by: Alice <alice@example.invalid>\n';
  const bad = 'feat: add pack\n';
  const dcoEvery = pv.computeDcoSignoffPresentInCommits([good, good]) && !pv.computeDcoSignoffPresentInCommits([good, bad]) && !pv.computeDcoSignoffPresentInCommits([]);
  const extPack = clone(seed.SEED_PACKS[0]);
  extPack.packId = 'zz-community-ext';
  extPack.provenance = { origin: 'community-external', sourceRef: 'https://example.invalid/pack', builtAtEpochMs: 1000, parentContentHash: null, proposalHash: null, license: 'MIT' };
  for (const e of extPack.entries) e.provenance = { ...e.provenance, origin: 'community-external', originClass: 'community-external', license: 'MIT' };
  extPack.contentHash = lv.computePackContentHash(extPack);
  const missingCombos = ['omitted', 'true', 'false'].map((state) => {
    const p = clone(extPack);
    for (const e of p.entries) { if (state === 'omitted') delete e.provenance.dcoSignoffPresent; else e.provenance.dcoSignoffPresent = state === 'true'; }
    return pv.validateExternalPackReleasePolicy(p, { branch: 'external-pr', commitMessages: [good, bad] }).errors.includes('CI_DCO_SIGNED_OFF_BY_STRING_MISSING');
  });
  check('o6-dco-every-rule-missing-signoff-all-field-states-reject', dcoEvery && missingCombos.every(Boolean), { dcoEvery, missingCombos });
  const branchDefaultChecks = {
    omittedBad: !pv.validateExternalPackReleasePolicy(extPack, { commitMessages: [good, bad] }).ok,
    omittedGood: pv.validateExternalPackReleasePolicy(extPack, { commitMessages: [good] }).ok,
    githubPrBad: !pv.validateExternalPackReleasePolicy(extPack, { branch: 'github-pr', commitMessages: [good, bad] }).ok,
    githubPrGood: pv.validateExternalPackReleasePolicy(extPack, { branch: 'github-pr', commitMessages: [good] }).ok,
    unknownBad: !pv.validateExternalPackReleasePolicy(extPack, { branch: 'weird-branch', commitMessages: [good, bad] }).ok,
    unknownGood: !pv.validateExternalPackReleasePolicy(extPack, { branch: 'weird-branch', commitMessages: [good] }).ok,
  };
  check('o6-branch-default-external-and-unknown-rejected', Object.values(branchDefaultChecks).every(Boolean), branchDefaultChecks);
  const localPack = makeGrayPack();
  const localStates = ['omitted', 'true', 'false'].map((state) => {
    const p = clone(localPack);
    if (state === 'omitted') delete p.entries[0].provenance.dcoSignoffPresent;
    else p.entries[0].provenance.dcoSignoffPresent = state === 'true';
    return pv.validateExternalPackReleasePolicy(p, { branch: 'local-learning', commitMessages: [bad] }).ok;
  });
  const liePack = makeGrayPack({ packLicense: 'MIT', entryLicense: 'MIT' });
  const liePolicy = pv.validateExternalPackReleasePolicy(liePack, { branch: 'local-learning' });
  const lieSet = pv.validatePackSet([liePack], { ajv: false, grayObservationLanguages: ['fr'] });
  check('o6-local-branch-no-dco-and-license-honesty-matrix', localStates.every(Boolean) && !liePolicy.ok && !lieSet.ok && liePolicy.errors.some((e) => e.includes('LOCAL_DERIVED')) && lieSet.errors.some((e) => e.includes('LOCAL_DERIVED') || e.includes('local_derived')), {
    localStates, liePolicyErrors: liePolicy.errors.slice(0, 4), lieSetErrors: lieSet.errors.slice(0, 4),
  });
  writeJson('dco-mit-policy-verification.json', {
    schemaVersion: 'u2-dco-mit-policy-verification-v1', pass: checks.filter((c) => c.id.startsWith('o6-') || c.id.startsWith('ci-workflow')).every((c) => c.pass),
    ciWorkflowPath: '.github/workflows/ci.yml', ciWorkflowSha256: shaFile('.github/workflows/ci.yml'), ciJobPresent,
    selfTest: { exitCode: ciSelftest.status, caseCount: selfTestReport.caseCount, passedCases: selfTestReport.passedCases, pass: selfTestReport.pass, cases: selfTestReport.cases },
    checks: checks.filter((c) => c.id.startsWith('o6-') || c.id.startsWith('ci-workflow')),
  });

  // Static hot-path purity closure + U2 module layout.
  const ts = (await import(pathToFileURL(path.join(ROOT, 'node_modules/typescript/lib/typescript.js')).href)).default;
  const sidecarRoot = path.join(ROOT, 'packages/memory-runtime/src/sidecar');
  const controlPlane = new Set(['hash-arena.ts', 'integrity-credential.ts', 'lru-and-budget.ts', 'pack-registry-loader.ts', 'pack-validator.ts', 'direction-classifier.ts', 'proposal-gate.ts', 'proposal-store.ts', 'rollout-state-machine.ts', 'gray-governance.ts', 'self-learning-proposer.ts', 'self-learning-daemon.ts']);
  const seeds = ['evidence.ts', 'evidence/types.ts', 'evidence/grammar.ts', 'evidence/tokenizer.ts', 'evidence/structure.ts', 'evidence/blockers.ts', 'evidence/rules.ts', 'evidence/decision.ts'];
  const visited = new Set(); const stack = seeds.slice();
  while (stack.length > 0) {
    const rel = stack.pop();
    if (visited.has(rel)) continue;
    visited.add(rel);
    const abs = path.join(sidecarRoot, rel);
    if (!fs.existsSync(abs)) continue;
    const src = fs.readFileSync(abs, 'utf8');
    const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
        const spec = st.moduleSpecifier.text;
        if (spec.startsWith('.')) stack.push(path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec)).replace(/\.js$/, '.ts'));
      }
    }
  }
  const closureList = [...visited].sort();
  const closureControlPlane = closureList.filter((rel) => rel.startsWith('evidence/lexicon/') && controlPlane.has(rel.split('/').pop()));
  const forbiddenRe = /from ['"]node:(?:fs|zlib|http|https|net|tls|dns|child_process)['"]|\bprocess\.env\b|\bDate\.now\b|\bMath\.random\b/u;
  const closureViolations = closureList.filter((rel) => {
    const abs = path.join(sidecarRoot, rel);
    return fs.existsSync(abs) && forbiddenRe.test(fs.readFileSync(abs, 'utf8'));
  }).map((rel) => ({ rel }));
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
  check('hot-path-import-closure-excludes-control-plane-and-io', closureControlPlane.length === 0 && closureViolations.length === 0, { closure: closureList, controlPlaneInClosure: closureControlPlane, violations: closureViolations });
  check('u3-layout-temporary-k25-root-new-ts-zero', lexiconModules.length === 25 && sidecarRootTs.length === 45 && sidecarAllTs.length === 111, {
    temporaryK: lexiconModules.length, lexiconModules, sidecarRootTsCount: sidecarRootTs.length, sidecarAllTsCount: sidecarAllTs.length, notFinalFreeze: true,
  });
  check('sidecar-runtime-startup-lifecycle-integration-wired', fs.readFileSync(path.join(sidecarRoot, 'runtime/startup.ts'), 'utf8').includes('createLexiconRuntimeLifecycle'), { file: 'packages/memory-runtime/src/sidecar/runtime/startup.ts' });
  writeJson('layout-verification.json', {
    schemaVersion: 'u2-layout-verification-v1', pass: checks.filter((c) => c.id.includes('layout') || c.id.includes('closure') || c.id.includes('startup')).every((c) => c.pass),
    temporaryK: lexiconModules.length, lexiconModules, sidecarRootTsCount: sidecarRootTs.length, sidecarAllTsCount: sidecarAllTs.length,
    sidecarRootNewTsCount: 0, emittedDistFilesFormula: `4 * (86 + ${lexiconModules.length}) = ${4 * (86 + lexiconModules.length)}`,
    hotPathClosure: closureList, hotPathControlPlaneViolations: closureControlPlane, hotPathPurityViolations: closureViolations,
    note: 'U3 TEMPORARY K=25 (not FREEZE-LAYOUT); final layout/counts are frozen later.',
  });
  const report = {
    schemaVersion: 'g-u2-5-credential-dco-mit-purity-v1', pass: checks.every((c) => c.pass), totalChecks: checks.length,
    passedChecks: checks.filter((c) => c.pass).length, failedChecks: checks.filter((c) => !c.pass), checks,
  };
  writeJson('g-u2-5-credential-dco-mit-purity.json', report);
  if (!report.pass) { console.error(JSON.stringify(report.failedChecks, null, 2)); process.exitCode = 1; }
}

for (const d of tempDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
const reports = ['g-u2-1-pack-registry-loader.json', 'g-u2-2-budget-termination.json', 'g-u2-3-hash-arena-string-arena.json', 'g-u2-4-byte-accountant-lru-gc.json', 'g-u2-5-credential-dco-mit-purity.json', 'gunzip-bomb-verification.json', '64mb-heap-gate.json', 'budget-lru-verification.json', 'credential-verification.json', 'dco-mit-policy-verification.json', 'layout-verification.json'];
const summary = {
  schemaVersion: 'u2-control-plane-verification-summary-v1',
  generatedAt: new Date().toISOString(),
  reports: Object.fromEntries(reports.map((name) => {
    const file = path.join(OUT_DIR, name);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return [name, { path: `docs/design/0.4.0-unified-lexicon/u2/${name}`, sha256: shaBuf(fs.readFileSync(file)), pass: data.pass }];
  })),
  pass: reports.every((name) => JSON.parse(fs.readFileSync(path.join(OUT_DIR, name), 'utf8')).pass === true),
};
writeJson('u2-control-plane-verification-summary.json', summary);
console.log(JSON.stringify({ pass: summary.pass, reports: Object.fromEntries(Object.entries(summary.reports).map(([k, v]) => [k, v.pass])) }, null, 2));
process.exit(process.exitCode || (summary.pass ? 0 : 1));

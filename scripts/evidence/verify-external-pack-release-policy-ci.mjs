#!/usr/bin/env node
// O-6 external open-source pack CI machine gate (DCO Signed-off-by .every + MIT license honesty).
// Modes:
//   --self-test                         local synthetic positive/negative matrix (no network/GitHub)
//   --base <git-ref> --head <git-ref>   inspect PR commit list + changed pack JSON files
// No GitHub credentials, no network, no holdout/vault access.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function parseArgs(argv) {
  const args = { selfTest: false, base: process.env.PACK_POLICY_BASE_SHA || null, head: process.env.PACK_POLICY_HEAD_SHA || 'HEAD' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--self-test') args.selfTest = true;
    else if (a === '--base') args.base = argv[++i] ?? null;
    else if (a === '--head') args.head = argv[++i] ?? 'HEAD';
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

async function loadDist() {
  const validatorPath = join(ROOT, 'packages/memory-runtime/dist/sidecar/evidence/lexicon/pack-validator.js');
  const seedPath = join(ROOT, 'packages/memory-runtime/dist/sidecar/evidence/lexicon/seed-packs.js');
  const viewPath = join(ROOT, 'packages/memory-runtime/dist/sidecar/evidence/lexicon/lexicon-view.js');
  if (!existsSync(validatorPath) || !existsSync(seedPath)) {
    throw new Error('dist memory-runtime not built; run npm run build:memory-runtime first');
  }
  const [validator, seedPacks, view] = await Promise.all([
    import(pathToFileURL(validatorPath).href),
    import(pathToFileURL(seedPath).href),
    import(pathToFileURL(viewPath).href),
  ]);
  return { validator, seedPacks, view };
}

function git(args, allowFail = false) {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
  } catch (error) {
    if (allowFail) return '';
    throw error;
  }
}

function collectPacksFromFile(absPath) {
  if (!existsSync(absPath)) return [];
  let parsed;
  try { parsed = JSON.parse(readFileSync(absPath, 'utf8')); } catch { return []; }
  const candidates = Array.isArray(parsed) ? parsed : [parsed];
  return candidates.filter((p) => p && typeof p === 'object' && p.schemaVersion === 'mebular-unified-lexicon-v1');
}

function buildCommunityPack(seedPacks, view) {
  const pack = JSON.parse(JSON.stringify(seedPacks.SEED_PACKS[0]));
  pack.packId = 'zz-community-ext';
  pack.packVersion = '1.0.0';
  pack.provenance = {
    origin: 'community-external', sourceRef: 'https://example.invalid/pack', builtAtEpochMs: 1000,
    parentContentHash: null, proposalHash: null, license: 'MIT',
  };
  for (const entry of pack.entries) {
    entry.provenance = { ...entry.provenance, origin: 'community-external', originClass: 'community-external', license: 'MIT' };
  }
  pack.contentHash = view.computePackContentHash(pack);
  return pack;
}

function buildGrayPack(seedPacks, view) {
  const base = JSON.parse(JSON.stringify(seedPacks.SEED_PACKS[0]));
  const pack = {
    schemaVersion: 'mebular-unified-lexicon-v1',
    packId: 'fr-gray',
    packVersion: '1.0.0',
    tier: 'gray',
    lang: 'fr',
    script: 'Latin',
    indexMode: 'hash-arena',
    extendsPacks: [],
    compatibility: base.compatibility,
    budget: {
      maxEntries: 20000, maxTotalSurfaces: 40000, maxCanonicalBytes: 2097152, maxCompiledIndexBytes: 4194304,
      maxSurfaceCodePoints: 32, maxCjkSegmentationCodePoints: 1, maxTemplateNodes: 64, maxPatternLength: 64, maxTrieNodes: 131072,
    },
    entries: [{
      id: 'gray.obs.fr.one', version: '1.0.0', order: 0, lang: 'fr', kind: 'observation-cue', category: 'fr-gray-cue',
      surfaces: ['bonjour'],
      match: { mode: 'folded-exact', caseFold: true, normalization: 'none', boundary: 'none', joinerPolicy: 'none', maxSurfaceCodePoints: 8, maxTokenSpan: 1 },
      tokenization: { strategy: 'none', participatesInCjkPrefix: false, glueClass: 'none' },
      polarity: 'neutral', role: 'NONE', priority: 100,
      budget: { maxSurfaces: 1, maxSurfaceCodePoints: 8, maxCanonicalBytes: 65536 },
      provenance: { origin: 'gray-auto', originClass: 'local-user-derived', sourceRef: 'local:test', evidenceHashes: [], createdAtEpochMs: 1000, license: 'not-applicable-local-derived' },
    }],
    provenance: { origin: 'gray-self-learning', sourceRef: 'local:test', builtAtEpochMs: 1000, parentContentHash: null, proposalHash: null, license: 'not-applicable-local-derived' },
    contentHash: '',
  };
  pack.contentHash = view.computePackContentHash(pack);
  return pack;
}

async function runSelfTest() {
  const { validator, seedPacks, view } = await loadDist();
  const good = 'feat: add open pack\n\nSigned-off-by: Alice <alice@example.invalid>\n';
  const bad = 'feat: add open pack\n';
  const cases = [];
  const record = (name, actualOk, expectedOk, errors) => cases.push({ name, expectedOk, actualOk, pass: actualOk === expectedOk, errors: errors.slice(0, 5) });

  const ext = buildCommunityPack(seedPacks, view);
  record('external-valid-mit-all-signed', validator.validateExternalPackReleasePolicy(ext, { branch: 'external-pr', commitMessages: [good] }).ok, true, validator.validateExternalPackReleasePolicy(ext, { branch: 'external-pr', commitMessages: [good] }).errors);
  const extSchema = validator.validatePack(ext);
  record('external-valid-pack-schema', extSchema.ok, true, extSchema.errors);

  for (const fieldState of ['omitted', 'true', 'false']) {
    for (const [label, messages, expectedOk] of [
      ['mixed-missing-signoff', [good, bad], false],
      ['empty-commits', [], false],
      ['lowercase-trailer', ['fix: x\n\nsigned-off-by: Alice <alice@example.invalid>\n'], false],
      ['all-signed', [good, good], fieldState !== 'false'],
    ]) {
      const pack = JSON.parse(JSON.stringify(ext));
      for (const e of pack.entries) {
        if (fieldState === 'omitted') delete e.provenance.dcoSignoffPresent;
        else e.provenance.dcoSignoffPresent = fieldState === 'true';
      }
      const res = validator.validateExternalPackReleasePolicy(pack, { branch: 'external-pr', commitMessages: messages });
      record(`external-field-${fieldState}-${label}`, res.ok, expectedOk, res.errors);
    }
  }
  for (const fieldState of ['omitted', 'true', 'false']) {
    const local = buildGrayPack(seedPacks, view);
    const entry = local.entries[0];
    if (fieldState === 'omitted') delete entry.provenance.dcoSignoffPresent;
    else entry.provenance.dcoSignoffPresent = fieldState === 'true';
    const res = validator.validateExternalPackReleasePolicy(local, { branch: 'local-learning', commitMessages: [bad] });
    record(`local-branch-no-dco-${fieldState}`, res.ok, true, res.errors);
  }
  const localLie = buildGrayPack(seedPacks, view);
  localLie.provenance.license = 'MIT';
  localLie.entries[0].provenance.license = 'MIT';
  localLie.contentHash = view.computePackContentHash(localLie);
  record('local-derived-cannot-claim-mit', validator.validateExternalPackReleasePolicy(localLie, { branch: 'local-import' }).ok, false, validator.validateExternalPackReleasePolicy(localLie, { branch: 'local-import' }).errors);
  const externalLocalDerived = buildCommunityPack(seedPacks, view);
  for (const e of externalLocalDerived.entries) e.provenance = { ...e.provenance, originClass: 'local-user-derived', license: 'MIT' };
  externalLocalDerived.contentHash = view.computePackContentHash(externalLocalDerived);
  record('external-rejects-local-derived', validator.validateExternalPackReleasePolicy(externalLocalDerived, { branch: 'external-pr', commitMessages: [good] }).ok, false, validator.validateExternalPackReleasePolicy(externalLocalDerived, { branch: 'external-pr', commitMessages: [good] }).errors);
  const nonMit = buildCommunityPack(seedPacks, view);
  nonMit.provenance.license = 'external-declared';
  nonMit.contentHash = view.computePackContentHash(nonMit);
  record('external-requires-mit', validator.validateExternalPackReleasePolicy(nonMit, { branch: 'external-pr', commitMessages: [good] }).ok, false, validator.validateExternalPackReleasePolicy(nonMit, { branch: 'external-pr', commitMessages: [good] }).errors);

  const report = {
    schemaVersion: 'u2-external-pack-release-policy-ci-selftest-v1',
    mode: 'self-test',
    caseCount: cases.length,
    passedCases: cases.filter((c) => c.pass).length,
    failedCases: cases.filter((c) => !c.pass),
    cases,
    pass: cases.length > 0 && cases.every((c) => c.pass),
  };
  console.log(JSON.stringify(report, null, 2));
  return report.pass;
}

async function runCi(args) {
  const { validator } = await loadDist();
  let base = args.base;
  let head = args.head || 'HEAD';
  if (!base) {
    const parent = git(['rev-parse', '--verify', `${head}~1`], true);
    base = parent || null;
  }
  let changed = [];
  if (base) {
    changed = git(['diff', '--name-only', '--diff-filter=ACMR', `${base}...${head}`], true).split('\n').filter(Boolean);
    if (changed.length === 0) changed = git(['diff', '--name-only', '--diff-filter=ACMR', `${base}..${head}`], true).split('\n').filter(Boolean);
  } else {
    changed = git(['show', '--name-only', '--pretty=format:', head], true).split('\n').filter(Boolean);
  }
  const packs = [];
  for (const rel of changed) {
    if (!rel.endsWith('.json')) continue;
    for (const pack of collectPacksFromFile(join(ROOT, rel))) packs.push({ file: rel, pack });
  }
  let commitMessages = [];
  if (base) {
    const shas = git(['rev-list', `${base}..${head}`], true).split('\n').filter(Boolean);
    commitMessages = shas.map((sha) => git(['show', '-s', '--format=%B', sha], true));
  } else {
    commitMessages = [git(['show', '-s', '--format=%B', head], true)];
  }
  const checks = [];
  for (const { file, pack } of packs) {
    const policy = validator.validateExternalPackReleasePolicy(pack, { branch: 'external-pr', commitMessages });
    const schema = validator.validatePack(pack);
    checks.push({ file, packId: pack.packId ?? null, policyOk: policy.ok, schemaOk: schema.ok, errors: [...policy.errors, ...schema.errors].slice(0, 10) });
  }
  const report = {
    schemaVersion: 'u2-external-pack-release-policy-ci-v1',
    mode: 'ci',
    base,
    head,
    changedFileCount: changed.length,
    changedPackCount: packs.length,
    commitCount: commitMessages.length,
    ciDcoPresent: validator.computeDcoSignoffPresentInCommits(commitMessages),
    checks,
    pass: checks.every((c) => c.policyOk && c.schemaOk),
  };
  console.log(JSON.stringify(report, null, 2));
  return report.pass;
}

const args = parseArgs(process.argv.slice(2));
const pass = args.selfTest ? await runSelfTest() : await runCi(args);
process.exit(pass ? 0 : 1);

#!/usr/bin/env node
// O-6 external open-source pack CI machine gate (DCO Signed-off-by .every + MIT license honesty).
// Fail-closed: invalid/missing git base/head, diff/rev-list failures, malformed changed JSON,
// wrong pack schemaVersion and missing DCO all exit nonzero. No GitHub credentials/network/holdout access.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SCRIPT_PATH), '..', '..');
const PACK_SCHEMA_VERSION = 'mebular-unified-lexicon-v1';

function parseArgs(argv) {
  const args = {
    selfTest: false,
    base: process.env.PACK_POLICY_BASE_SHA || null,
    head: process.env.PACK_POLICY_HEAD_SHA || 'HEAD',
    repo: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--self-test') args.selfTest = true;
    else if (a === '--base') args.base = argv[++i] ?? '';
    else if (a === '--head') args.head = argv[++i] ?? '';
    else if (a === '--repo') args.repo = argv[++i] ?? '';
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

async function loadDist(repoRoot) {
  const validatorPath = join(repoRoot, 'packages/memory-runtime/dist/sidecar/evidence/lexicon/pack-validator.js');
  const seedPath = join(repoRoot, 'packages/memory-runtime/dist/sidecar/evidence/lexicon/seed-packs.js');
  const viewPath = join(repoRoot, 'packages/memory-runtime/dist/sidecar/evidence/lexicon/lexicon-view.js');
  if (!existsSync(validatorPath) || !existsSync(seedPath) || !existsSync(viewPath)) {
    throw new Error('dist memory-runtime not built; run npm run build:memory-runtime first');
  }
  const [validator, seedPacks, view] = await Promise.all([
    import(pathToFileURL(validatorPath).href),
    import(pathToFileURL(seedPath).href),
    import(pathToFileURL(viewPath).href),
  ]);
  return { validator, seedPacks, view };
}

function git(repoRoot, args) {
  try {
    return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
  } catch (error) {
    const stderr = String(error?.stderr ?? '').trim();
    const stdout = String(error?.stdout ?? '').trim();
    throw new Error(`GIT_COMMAND_FAILED:git ${args.join(' ')}:${stderr || stdout || String(error?.message ?? error)}`);
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Structural pack envelope detection only (never bare 'unified-lexicon' schemaVersion substring matching):
// non-pack evidence/ledger JSON with schemaVersion like unified-lexicon-n1-* must NOT be treated as packs.
function looksLikePack(obj) {
  if (!isRecord(obj)) return false;
  const hasPackEnvelope = typeof obj.packId === 'string'
    && typeof obj.packVersion === 'string'
    && (obj.tier === 'canonical' || obj.tier === 'gray')
    && Array.isArray(obj.entries)
    && typeof obj.contentHash === 'string';
  if (!hasPackEnvelope) return false;
  return true;
}

function inspectChangedJsonFile(repoRoot, rel) {
  const abs = join(repoRoot, rel);
  const errors = [];
  const packs = [];
  if (!existsSync(abs)) {
    return { packs, errors: [`MISSING_CHANGED_JSON_FILE:${rel}`] };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (error) {
    return { packs, errors: [`INVALID_JSON_FILE:${rel}:${String(error?.message ?? error)}`] };
  }
  const candidates = Array.isArray(parsed) ? parsed : [parsed];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (!looksLikePack(candidate)) continue;
    if (candidate.schemaVersion !== PACK_SCHEMA_VERSION) {
      errors.push(`INVALID_PACK_SCHEMA_VERSION:${rel}[${index}]:${String(candidate.schemaVersion)}`);
      continue;
    }
    packs.push({ file: rel, pack: candidate });
  }
  return { packs, errors };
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
    schemaVersion: PACK_SCHEMA_VERSION,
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
  const { validator, seedPacks, view } = await loadDist(ROOT);
  const good = 'feat: add open pack\n\nSigned-off-by: Alice <alice@example.invalid>\n';
  const bad = 'feat: add open pack\n';
  const cases = [];
  const record = (name, actualOk, expectedOk, errors = []) => cases.push({ name, expectedOk, actualOk, pass: actualOk === expectedOk, errors: errors.slice(0, 5) });

  const ext = buildCommunityPack(seedPacks, view);
  const extValid = validator.validateExternalPackReleasePolicy(ext, { branch: 'external-pr', commitMessages: [good] });
  record('external-valid-mit-all-signed', extValid.ok, true, extValid.errors);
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
  // P2-1: only explicit local-learning/local-import/local branches skip DCO; omitted/github-pr are strict external; unknown is rejected.
  {
    const omittedBad = validator.validateExternalPackReleasePolicy(ext, { commitMessages: [good, bad] });
    record('external-omitted-branch-rejects-missing-signoff', omittedBad.ok, false, omittedBad.errors);
    const omittedGood = validator.validateExternalPackReleasePolicy(ext, { commitMessages: [good] });
    record('external-omitted-branch-all-signed-passes', omittedGood.ok, true, omittedGood.errors);
    const ghBad = validator.validateExternalPackReleasePolicy(ext, { branch: 'github-pr', commitMessages: [good, bad] });
    record('external-github-pr-branch-rejects-missing-signoff', ghBad.ok, false, ghBad.errors);
    const ghGood = validator.validateExternalPackReleasePolicy(ext, { branch: 'github-pr', commitMessages: [good] });
    record('external-github-pr-branch-all-signed-passes', ghGood.ok, true, ghGood.errors);
    const unknownBad = validator.validateExternalPackReleasePolicy(ext, { branch: 'weird-branch', commitMessages: [good, bad] });
    record('unknown-branch-rejects-missing-signoff', unknownBad.ok, false, unknownBad.errors);
    const unknownGood = validator.validateExternalPackReleasePolicy(ext, { branch: 'weird-branch', commitMessages: [good] });
    record('unknown-branch-explicitly-rejected', unknownGood.ok, false, unknownGood.errors);
  }
  const localLie = buildGrayPack(seedPacks, view);
  localLie.provenance.license = 'MIT';
  localLie.entries[0].provenance.license = 'MIT';
  localLie.contentHash = view.computePackContentHash(localLie);
  const localLieRes = validator.validateExternalPackReleasePolicy(localLie, { branch: 'local-import' });
  record('local-derived-cannot-claim-mit', localLieRes.ok, false, localLieRes.errors);
  const externalLocalDerived = buildCommunityPack(seedPacks, view);
  for (const e of externalLocalDerived.entries) e.provenance = { ...e.provenance, originClass: 'local-user-derived', license: 'MIT' };
  externalLocalDerived.contentHash = view.computePackContentHash(externalLocalDerived);
  const extLocalDerivedRes = validator.validateExternalPackReleasePolicy(externalLocalDerived, { branch: 'external-pr', commitMessages: [good] });
  record('external-rejects-local-derived', extLocalDerivedRes.ok, false, extLocalDerivedRes.errors);
  const nonMit = buildCommunityPack(seedPacks, view);
  nonMit.provenance.license = 'external-declared';
  nonMit.contentHash = view.computePackContentHash(nonMit);
  const nonMitRes = validator.validateExternalPackReleasePolicy(nonMit, { branch: 'external-pr', commitMessages: [good] });
  record('external-requires-mit', nonMitRes.ok, false, nonMitRes.errors);

  // Malformed JSON / wrong schemaVersion inspection negative cases (same helper used by CLI).
  const fileTestDir = mkdtempSync(join(tmpdir(), 'u2-o6-selftest-files-'));
  try {
    writeFileSync(join(fileTestDir, 'bad.json'), '{');
    const badInspect = inspectChangedJsonFile(fileTestDir, 'bad.json');
    record('malformed-json-file-fail-closed', badInspect.errors.length === 0, false, badInspect.errors);
    writeFileSync(join(fileTestDir, 'wrong.json'), JSON.stringify({ schemaVersion: 'unified-lexicon-v0', packId: 'x', packVersion: '1.0.0', tier: 'canonical', entries: [], contentHash: '0'.repeat(64) }));
    const wrongInspect = inspectChangedJsonFile(fileTestDir, 'wrong.json');
    record('wrong-schema-version-json-fail-closed', wrongInspect.errors.length === 0, false, wrongInspect.errors);
    writeFileSync(join(fileTestDir, 'good.json'), JSON.stringify(ext));
    const goodInspect = inspectChangedJsonFile(fileTestDir, 'good.json');
    record('valid-pack-json-inspection-passes', goodInspect.errors.length === 0 && goodInspect.packs.length === 1, true, goodInspect.errors);
    writeFileSync(join(fileTestDir, 'n1-summary.json'), JSON.stringify({ schemaVersion: 'unified-lexicon-n1-verification-summary-v1', pass: true }));
    const n1Inspect = inspectChangedJsonFile(fileTestDir, 'n1-summary.json');
    record('non-pack-unified-lexicon-json-not-misclassified', n1Inspect.errors.length === 0 && n1Inspect.packs.length === 0, true, n1Inspect.errors);
  } finally {
    rmSync(fileTestDir, { recursive: true, force: true });
  }

  // CLI negative: invalid base ref and empty base must exit nonzero (fail-closed, no allowFail).
  const invalidBaseRun = spawnSync(process.execPath, [SCRIPT_PATH, '--base', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', '--head', 'HEAD'], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
  });
  record('cli-invalid-base-ref-fails-closed', invalidBaseRun.status === 0, false, [String(invalidBaseRun.stderr || '').slice(0, 300)]);
  const emptyBaseRun = spawnSync(process.execPath, [SCRIPT_PATH, '--base', '', '--head', 'HEAD'], {
    cwd: ROOT, encoding: 'utf8', timeout: 60000,
  });
  record('cli-empty-base-fails-closed', emptyBaseRun.status === 0, false, [String(emptyBaseRun.stderr || '').slice(0, 300)]);

  // CLI negative: malformed JSON + wrong schemaVersion changed files in a real temp git repo.
  const tempRepo = mkdtempSync(join(tmpdir(), 'u2-o6-selftest-repo-'));
  try {
    const runGit = (args) => execFileSync('git', args, { cwd: tempRepo, encoding: 'utf8' }).trim();
    runGit(['init', '-q']);
    runGit(['config', 'user.name', 'O6 SelfTest']);
    runGit(['config', 'user.email', 'o6@example.invalid']);
    writeFileSync(join(tempRepo, 'README.md'), 'base\n');
    runGit(['add', '-A']);
    runGit(['commit', '-q', '-m', 'base commit']);
    const baseSha = runGit(['rev-parse', 'HEAD']);
    mkdirSync(join(tempRepo, 'packages/memory-runtime'), { recursive: true });
    symlinkSync(join(ROOT, 'packages/memory-runtime/dist'), join(tempRepo, 'packages/memory-runtime/dist'), 'dir');
    writeFileSync(join(tempRepo, 'bad-pack.json'), '{');
    writeFileSync(join(tempRepo, 'wrong-schema-pack.json'), JSON.stringify({ schemaVersion: 'unified-lexicon-v0', packId: 'x', packVersion: '1.0.0', tier: 'canonical', entries: [], contentHash: '0'.repeat(64) }));
    runGit(['add', '-A']);
    runGit(['commit', '-q', '-m', 'add malformed pack files\n\nSigned-off-by: Test <test@example.invalid>\n']);
    const headSha = runGit(['rev-parse', 'HEAD']);
    const malformedRun = spawnSync(process.execPath, [SCRIPT_PATH, '--repo', tempRepo, '--base', baseSha, '--head', headSha], {
      cwd: ROOT, encoding: 'utf8', timeout: 60000,
    });
    const output = `${malformedRun.stdout || ''}\n${malformedRun.stderr || ''}`;
    record('cli-malformed-and-wrong-schema-changed-json-fails-closed',
      malformedRun.status === 0 || !output.includes('INVALID_JSON_FILE') || !output.includes('INVALID_PACK_SCHEMA_VERSION'),
      false, [output.slice(0, 400)]);
  } finally {
    rmSync(tempRepo, { recursive: true, force: true });
  }

  // CLI positive: diff containing ONLY non-pack unified-lexicon-n1-* evidence JSON must exit 0, fileErrors=[], pass=true.
  const nonPackRepo = mkdtempSync(join(tmpdir(), 'u2-o6-selftest-nonpack-repo-'));
  try {
    const runGit = (args) => execFileSync('git', args, { cwd: nonPackRepo, encoding: 'utf8' }).trim();
    runGit(['init', '-q']);
    runGit(['config', 'user.name', 'O6 SelfTest']);
    runGit(['config', 'user.email', 'o6@example.invalid']);
    writeFileSync(join(nonPackRepo, 'README.md'), 'base\n');
    runGit(['add', '-A']);
    runGit(['commit', '-q', '-m', 'base commit']);
    const baseSha = runGit(['rev-parse', 'HEAD']);
    mkdirSync(join(nonPackRepo, 'packages/memory-runtime'), { recursive: true });
    symlinkSync(join(ROOT, 'packages/memory-runtime/dist'), join(nonPackRepo, 'packages/memory-runtime/dist'), 'dir');
    mkdirSync(join(nonPackRepo, 'docs/design/0.4.0-unified-lexicon/n1'), { recursive: true });
    writeFileSync(join(nonPackRepo, 'docs/design/0.4.0-unified-lexicon/n1/n1-verification-summary.json'), JSON.stringify({
      schemaVersion: 'unified-lexicon-n1-verification-summary-v1', pass: true, evidence: {},
    }));
    writeFileSync(join(nonPackRepo, 'docs/design/0.4.0-unified-lexicon/n1/naming-migration-ledger.json'), JSON.stringify({
      schemaVersion: 'unified-lexicon-n1-naming-migration-ledger-v1', symbolMappings: [],
    }));
    writeFileSync(join(nonPackRepo, 'budget-policy.json'), JSON.stringify({
      schemaVersion: 'unified-lexicon-budget-policy-v1', maxCanonicalPacksRegistered: 32,
    }));
    runGit(['add', '-A']);
    runGit(['commit', '-q', '-m', 'update non-pack unified-lexicon evidence json']);
    const headSha = runGit(['rev-parse', 'HEAD']);
    const nonPackRun = spawnSync(process.execPath, [SCRIPT_PATH, '--repo', nonPackRepo, '--base', baseSha, '--head', headSha], {
      cwd: ROOT, encoding: 'utf8', timeout: 60000,
    });
    let parsed = null;
    try { parsed = JSON.parse(nonPackRun.stdout || ''); } catch { parsed = null; }
    record('cli-non-pack-unified-lexicon-json-diff-passes',
      nonPackRun.status === 0 && Boolean(parsed) && parsed.pass === true && Array.isArray(parsed.fileErrors) && parsed.fileErrors.length === 0 && parsed.changedPackCount === 0,
      true, [String(nonPackRun.stdout || nonPackRun.stderr || '').slice(0, 400)]);
  } finally {
    rmSync(nonPackRepo, { recursive: true, force: true });
  }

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
  const repoRoot = resolve(args.repo && args.repo.length > 0 ? args.repo : ROOT);
  const base = typeof args.base === 'string' ? args.base.trim() : '';
  const head = typeof args.head === 'string' && args.head.trim().length > 0 ? args.head.trim() : 'HEAD';
  if (!base) throw new Error('PACK_POLICY_BASE_MISSING: --base is required (fail-closed; base empty must not skip checks)');
  git(repoRoot, ['rev-parse', '--verify', `${base}^{commit}`]);
  git(repoRoot, ['rev-parse', '--verify', `${head}^{commit}`]);
  const mergeBase = git(repoRoot, ['merge-base', base, head]);
  if (!mergeBase) throw new Error(`PACK_POLICY_MERGE_BASE_MISSING:${base}..${head}`);
  const changed = git(repoRoot, ['diff', '--name-only', '--diff-filter=ACMR', `${mergeBase}..${head}`])
    .split('\n').filter(Boolean).sort();
  const shas = git(repoRoot, ['rev-list', `${mergeBase}..${head}`]).split('\n').filter(Boolean);
  const commitMessages = shas.map((sha) => git(repoRoot, ['show', '-s', '--format=%B', sha]));
  const packs = [];
  const fileErrors = [];
  for (const rel of changed) {
    if (!rel.endsWith('.json')) continue;
    const inspected = inspectChangedJsonFile(repoRoot, rel);
    fileErrors.push(...inspected.errors);
    packs.push(...inspected.packs);
  }
  const { validator } = await loadDist(repoRoot);
  const checks = [];
  for (const { file, pack } of packs) {
    const policy = validator.validateExternalPackReleasePolicy(pack, { isExternal: true, branch: 'external-pr', commitMessages });
    const schema = validator.validatePack(pack);
    checks.push({
      file, packId: pack.packId ?? null, policyOk: policy.ok, schemaOk: schema.ok,
      errors: [...policy.errors, ...schema.errors].slice(0, 10),
    });
  }
  const pass = fileErrors.length === 0 && checks.every((c) => c.policyOk && c.schemaOk);
  const report = {
    schemaVersion: 'u2-external-pack-release-policy-ci-v1',
    mode: 'ci',
    base,
    head,
    mergeBase,
    changedFileCount: changed.length,
    changedPackCount: packs.length,
    commitCount: commitMessages.length,
    ciDcoPresent: validator.computeDcoSignoffPresentInCommits(commitMessages),
    fileErrors,
    checks,
    pass,
  };
  console.log(JSON.stringify(report, null, 2));
  return pass;
}

const args = parseArgs(process.argv.slice(2));
try {
  const pass = args.selfTest ? await runSelfTest() : await runCi(args);
  process.exit(pass ? 0 : 1);
} catch (error) {
  console.error(`verify-external-pack-release-policy-ci: ${String(error?.message ?? error)}`);
  process.exit(1);
}

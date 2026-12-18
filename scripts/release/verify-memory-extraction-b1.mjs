#!/usr/bin/env node
// Trusted PR-1 verification runner + development-manifest evidence generator.
//
// Properties:
// - any failed assertion exits nonzero (no soft pass);
// - includes an exit-nonzero negative control and only exits 0 when it fails
//   as expected;
// - verifies frozen r12 contract sha256 (pinned; optional --contract file
//   byte check), four frozen fixture sha256 bytes, redaction 112 vectors on
//   both plugin JS and sidecar TS, normalization/tuple/HMAC fixtures, B1
//   release gate=false, current-source sidecar dist consistency (temp compile
//   vs repo dist), script/runner sha, commit/branch/Node, command exits,
//   dirty source content hash, buildHash;
// - writes a development-manifest (PR-1 stage; no real model/capability/
//   canary required) to --manifest <path> or stdout.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(__filename), '..', '..');
const SCRIPT_PATH = relative(ROOT, __filename).split(sep).join('/');

const DESIGN_CONTRACT_SHA256 = '5d886fdd6e29412780ed1f98b3ca314457fa60e4e06569feef82fdf4395e8d53';
const FIXTURES = Object.freeze([
  { name: 'b1-r12-redaction-b1-rules-1.json', sha256: 'fa70430fe7b29293a89d7c04879dd38e50a367819e26970391ac03efb018208c' },
  { name: 'b1-r10-tuple-allowlist-v1.json', sha256: '38805d3b2fde314208cc77b1dc6a14b5e6a05fa6c8dd64d66f5fd2a2b8ae944e' },
  { name: 'b1-r10-normalization-vectors.json', sha256: 'dd3562e1b387750728a34f7980ce83e4657f2ea980e23477d6055b9b9f6429ae' },
  { name: 'b1-r10-hmac-canonical-vectors.json', sha256: '0cc3db1a4788cb5dc31e59a47f4f46f3a849cae95c0dd888b72442f5277b2cd9' },
]);

const PLUGIN_SOURCE_FILES = Object.freeze([
  'packages/opencode-plugin/index.js',
  'packages/opencode-plugin/redaction.js',
  'packages/opencode-plugin/extraction-mode.js',
  'packages/opencode-plugin/host-extract-parser.js',
  'packages/opencode-plugin/generation-isolation.js',
  'packages/opencode-plugin/internal-generation-coordinator.js',
  'packages/opencode-plugin/session-extraction-scheduler.js',
  'packages/opencode-plugin/extraction-spool.js',
]);

const SIDECAR_SOURCE_FILES = Object.freeze([
  'packages/memory-runtime/src/sidecar/redaction.ts',
  'packages/memory-runtime/src/sidecar/normalization.ts',
  'packages/memory-runtime/src/sidecar/model-tuple.ts',
  'packages/memory-runtime/src/sidecar/hmac-canonical.ts',
  'packages/memory-runtime/src/sidecar/b1-release-gate.ts',
  'packages/memory-runtime/src/sidecar/server.ts',
  'packages/memory-runtime/src/sidecar/index.ts',
]);

function parseArgs(argv) {
  const args = {
    manifest: null,
    fixturesDir: join(ROOT, 'tests', 'fixtures', 'memory-extraction-b1'),
    distDir: join(ROOT, 'packages', 'memory-runtime', 'dist'),
    contract: null,
    assertNegativeControl: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--manifest') args.manifest = argv[++index] ?? null;
    else if (arg === '--fixtures-dir') args.fixturesDir = resolve(argv[++index] ?? '');
    else if (arg === '--dist-dir') args.distDir = resolve(argv[++index] ?? '');
    else if (arg === '--contract') args.contract = resolve(argv[++index] ?? '');
    else if (arg === '--assert-negative-control') args.assertNegativeControl = true;
    else throw new Error(`unknown argument: ${arg}`);
  }
  return args;
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function sha256File(path) {
  return sha256Buffer(readFileSync(path));
}

function assert(condition, message) {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

function canonicalJsonStrict(value) {
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'boolean') return value ? 'true' : 'false';
  if (type === 'string') return JSON.stringify(value);
  if (type === 'number') {
    assert(Number.isFinite(value), 'canonical json finite number');
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJsonStrict).join(',')}]`;
  const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonStrict(value[key])}`).join(',')}}`;
}

function runCommand(name, command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: options.encoding ?? 'utf8',
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
    env: { ...process.env, ...(options.env ?? {}) },
  });
  const exit = Number.isInteger(result.status) ? result.status : 1;
  const record = {
    name,
    command: options.displayCommand ?? [command, ...args].join(' '),
    exitCode: exit,
  };
  if (exit !== 0) {
    throw new Error(`command failed (${name}, exit ${exit}): ${String(result.stderr ?? '').slice(0, 2000)}`);
  }
  return { ...record, stdout: result.stdout, stderr: result.stderr };
}

function buildSourceTreeHash(files) {
  const entries = files.map((file) => ({ path: file, sha256: sha256File(join(ROOT, file)) }));
  return {
    hash: sha256Buffer(Buffer.from(canonicalJsonStrict(entries), 'utf8')),
    entries,
  };
}

function compileSidecarToTemp() {
  const tscBin = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  assert(existsSync(tscBin), 'typescript compiler present at node_modules/typescript/bin/tsc');
  const tempDir = mkdtempSync(join(tmpdir(), 'mebular-b1-pr1-tsc-'));
  const outDir = join(tempDir, 'dist');
  const command = runCommand(
    'sidecar-current-source-compile',
    process.execPath,
    [
      tscBin,
      '-p',
      'packages/memory-runtime/tsconfig.json',
      '--outDir',
      outDir,
    ],
    { displayCommand: 'node node_modules/typescript/bin/tsc -p packages/memory-runtime/tsconfig.json --outDir <tmp>' },
  );
  return { tempDir, outDir, command };
}

function listJsFilesRecursive(dir, prefix = '') {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFilesRecursive(full, rel));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(rel);
  }
  return out.sort();
}

async function verifyConformance(fixturesDir, tempOutDir) {
  const checks = [];
  const fixtureBytes = new Map();
  for (const fixture of FIXTURES) {
    const file = join(fixturesDir, fixture.name);
    assert(existsSync(file), `fixture exists: ${fixture.name}`);
    const bytes = readFileSync(file);
    const sha = sha256Buffer(bytes);
    assert(sha === fixture.sha256, `fixture sha256 mismatch for ${fixture.name}: ${sha} != ${fixture.sha256}`);
    fixtureBytes.set(fixture.name, bytes);
    checks.push({ name: `fixture-sha:${fixture.name}`, sha256: sha, bytes: bytes.length, matched: true });
  }

  const pluginRedaction = await import(pathToFileURL(join(ROOT, 'packages/opencode-plugin/redaction.js')).href);
  const pluginMode = await import(pathToFileURL(join(ROOT, 'packages/opencode-plugin/extraction-mode.js')).href);
  const pluginParser = await import(pathToFileURL(join(ROOT, 'packages/opencode-plugin/host-extract-parser.js')).href);
  const pluginSpool = await import(pathToFileURL(join(ROOT, 'packages/opencode-plugin/extraction-spool.js')).href);
  assert(pluginMode.B1_CAPABILITY_RELEASE_GATE === false, 'plugin B1_CAPABILITY_RELEASE_GATE is false');
  const gateFalseSelection = pluginMode.selectExtractionSource({
    releaseGate: pluginMode.B1_CAPABILITY_RELEASE_GATE,
    hostGenerate: true,
    sidecarVersion: { capabilities: {} },
  });
  assert(gateFalseSelection.selectedSource === 'heuristic', 'gate=false keeps legacy heuristic selection');
  assert(gateFalseSelection.reason === 'release_gate_disabled', 'gate=false reason');
  checks.push({ name: 'plugin-release-gate-false', selectedSource: gateFalseSelection.selectedSource });

  const sidecarRedaction = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'redaction.js')).href);
  const sidecarNormalization = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'normalization.js')).href);
  const sidecarTuple = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'model-tuple.js')).href);
  const sidecarHmac = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'hmac-canonical.js')).href);
  const sidecarGate = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'b1-release-gate.js')).href);
  assert(sidecarGate.B1_CAPABILITY_RELEASE_GATE === false, 'sidecar B1_CAPABILITY_RELEASE_GATE is false');
  assert(sidecarGate.sidecarDeclaresB1Contract() === false, 'sidecar does not declare B1 contract in PR-1');
  const versionCaps = sidecarGate.sidecarB1VersionCapabilities();
  assert(Object.keys(versionCaps).length === 0, 'sidecar /version contributes no B1 contract fields');
  assert(!('extractionContractVersions' in versionCaps), 'sidecar /version has no extractionContractVersions');
  assert(!('extractionSafeCompat' in versionCaps), 'sidecar /version does not promise extractionSafeCompat');
  checks.push({ name: 'sidecar-version-no-b1-contract', capabilities: versionCaps });

  const redactionFixture = JSON.parse(fixtureBytes.get('b1-r12-redaction-b1-rules-1.json').toString('utf8'));
  assert(Array.isArray(redactionFixture.vectors) && redactionFixture.vectors.length === 112, 'redaction fixture has 112 vectors');
  assert(redactionFixture.version === 'b1-rules-1', 'redaction fixture version');
  let redactionVectors = 0;
  for (const vector of redactionFixture.vectors) {
    const options = { injectedLiterals: vector.injectedLiterals ?? [] };
    const pluginOut = pluginRedaction.redactB1(vector.input, options);
    const sidecarOut = sidecarRedaction.redactB1(vector.input, options);
    assert(pluginOut.text === vector.output, `plugin redaction vector ${vector.name}`);
    assert(sidecarOut.text === vector.output, `sidecar redaction vector ${vector.name}`);
    assert(Buffer.compare(Buffer.from(pluginOut.text, 'utf8'), Buffer.from(sidecarOut.text, 'utf8')) === 0, `plugin/sidecar bytes equal ${vector.name}`);
    const pluginAgain = pluginRedaction.redactB1(pluginOut.text, options).text;
    const sidecarAgain = sidecarRedaction.redactB1(sidecarOut.text, options).text;
    assert(Buffer.compare(Buffer.from(pluginAgain, 'utf8'), Buffer.from(pluginOut.text, 'utf8')) === 0, `plugin fixed point ${vector.name}`);
    assert(Buffer.compare(Buffer.from(sidecarAgain, 'utf8'), Buffer.from(sidecarOut.text, 'utf8')) === 0, `sidecar fixed point ${vector.name}`);
    redactionVectors += 1;
  }
  checks.push({ name: 'redaction-r12-fixture', vectors: redactionVectors, pluginAndSidecarBytesEqual: true, fixedPoint: true });

  const tupleFixture = JSON.parse(fixtureBytes.get('b1-r10-tuple-allowlist-v1.json').toString('utf8'));
  const tupleSlots = tupleFixture.slots;
  assert(Object.keys(tupleSlots).length === 8, 'tuple fixture has 8 slots');
  for (const slot of Object.keys(tupleSlots)) {
    const expected = [...tupleSlots[slot]];
    assert(JSON.stringify([...sidecarTuple.B1_MODEL_TUPLE_SLOTS[slot]]) === JSON.stringify(expected), `tuple slots match fixture: ${slot}`);
  }
  for (const vector of tupleFixture.positiveVectors) {
    const result = sidecarTuple.validateModelTupleCandidate({
      extractor: 'host', kind: 'preference',
      content: { entity: 'user', preferenceType: vector.slot, value: vector.object },
      quote: vector.quote,
    });
    assert(result.ok && result.slot === vector.slot, `tuple positive ${JSON.stringify(vector)}`);
  }
  for (const vector of tupleFixture.negativeVectors) {
    const result = sidecarTuple.validateModelTupleCandidate({
      extractor: 'host', kind: 'preference',
      content: { entity: 'user', preferenceType: vector.slot, value: vector.object },
      quote: vector.quote,
    });
    assert(!result.ok && result.reason === vector.expected, `tuple negative ${JSON.stringify(vector)}`);
  }
  for (const vector of tupleFixture.multiSlotVectors) {
    const result = sidecarTuple.validateModelTupleCandidate({
      extractor: 'host', kind: 'preference',
      content: { entity: 'user', preferenceType: vector.declaredSlot, value: vector.object },
      quote: vector.quote,
    });
    assert(!result.ok && result.reason === vector.expected, `tuple multi-slot ${JSON.stringify(vector)}`);
  }
  const heuristicResult = sidecarTuple.validateModelTupleCandidate({
    extractor: 'heuristic', kind: 'preference',
    content: { entity: 'anything', preferenceType: 'default', value: 'x' },
    quote: 'anything',
  });
  assert(heuristicResult.ok && heuristicResult.applicable === false, 'tuple allowlist does not affect heuristic/legacy');
  checks.push({ name: 'tuple-allowlist-fixture', positives: tupleFixture.positiveVectors.length, negatives: tupleFixture.negativeVectors.length, multiSlot: tupleFixture.multiSlotVectors.length, heuristicUnchanged: true });

  const normalizationFixture = JSON.parse(fixtureBytes.get('b1-r10-normalization-vectors.json').toString('utf8'));
  assert(sidecarNormalization.B1_NORMALIZATION_VERSION === normalizationFixture.normalizationVersion, 'normalizationVersion matches fixture');
  assert(sidecarNormalization.B1_NORMALIZATION_UNICODE_VERSION === normalizationFixture.unicodeVersion, 'unicodeVersion matches fixture');
  for (const vector of normalizationFixture.vectors) {
    const normalized = sidecarNormalization.normalizeB1(vector.input);
    assert(normalized === vector.normalized, `normalization vector ${vector.name}`);
    if (vector.quote) {
      const span = sidecarNormalization.computeQuoteSpan(vector.input, vector.quote);
      assert(span.ok, `quote span ok ${vector.name}`);
      assert(span.spanStart === vector.spanStart && span.spanEnd === vector.spanEnd, `quote span offsets ${vector.name}`);
      assert(span.quoteLength === vector.quoteLength && span.quoteHash === vector.quoteHash, `quote span length/hash ${vector.name}`);
      assert(sidecarNormalization.verifyQuoteSpan(vector.input, span), `verifyQuoteSpan ${vector.name}`);
    }
  }
  checks.push({ name: 'normalization-fixture', vectors: normalizationFixture.vectors.length });

  const hmacFixture = JSON.parse(fixtureBytes.get('b1-r10-hmac-canonical-vectors.json').toString('utf8'));
  assert(hmacFixture.canonicalVersion === 'canonical:v1', 'hmac fixture canonicalVersion');
  const provenanceDigest = sidecarHmac.provenanceDigest(hmacFixture.sampleProvenanceMeta);
  assert(provenanceDigest === hmacFixture.sampleCanonicalItem.provenanceDigest, 'provenanceDigest matches fixture');
  const evidenceDigest = sidecarHmac.evidenceDigest(hmacFixture.sampleProvenanceMeta.evidence);
  assert(evidenceDigest === hmacFixture.sampleCanonicalItem.evidenceDigest, 'evidenceDigest array matches fixture');
  assert(evidenceDigest.startsWith('265942'), 'evidenceDigest array starts with 265942');
  const topProvenance = sidecarHmac.topLevelProvenanceDigest([hmacFixture.sampleCanonicalItem]);
  assert(topProvenance === hmacFixture.signatureVector.input.provenanceDigest, 'top provenanceDigest matches fixture');
  const topEvidence = sidecarHmac.topLevelEvidenceDigest([hmacFixture.sampleCanonicalItem]);
  assert(topEvidence === hmacFixture.signatureVector.input.evidenceDigest, 'top evidenceDigest matches fixture');
  const canonical = sidecarHmac.canonicalJsonV1(hmacFixture.signatureVector.input);
  assert(canonical === hmacFixture.signatureVector.canonicalBytes, 'canonical bytes match fixture');
  assert(sidecarHmac.canonicalSha256HexUtf8(canonical) === hmacFixture.signatureVector.canonicalSha256, 'canonical sha matches fixture');
  const hmac = sidecarHmac.hmacSha256Hex(Buffer.from(hmacFixture.syntheticTestSecretHex, 'hex'), canonical);
  assert(hmac === hmacFixture.signatureVector.hmacSha256, 'HMAC matches fixture');
  checks.push({ name: 'hmac-canonical-fixture', canonicalBytesMatch: true, provenanceDigest, evidenceDigest, hmacMatch: true });

  // Plugin parser empty_valid vs invalid and spool codec sanity.
  assert(pluginParser.parseHostExtractionOutput('[]').kind === 'empty_valid', 'parser [] empty_valid');
  assert(pluginParser.parseHostExtractionOutput('{"candidates":[]}').kind === 'empty_valid', 'parser candidates[] empty_valid');
  assert(pluginParser.parseHostExtractionOutput('```json\n[]\n```').kind === 'empty_valid', 'parser fenced [] empty_valid');
  assert(pluginParser.parseHostExtractionOutput('').kind === 'invalid', 'parser empty invalid');
  assert(pluginParser.parseHostExtractionOutput('not json').kind === 'invalid', 'parser bad json invalid');
  assert(pluginParser.parseHostExtractionOutput('[{"kind":"nope"}]').kind === 'invalid', 'parser all bad invalid');
  const sampleEntryBase = { schema: 1, batchId: 'b_verify', state: 'candidates_stored', chunks: [] };
  const encodedSmall = pluginSpool.encodeCandidates([{ kind: 'fact', data: { object: 'x' } }]);
  assert(encodedSmall.ok && encodedSmall.encoding === 'json', 'candidates small JSON branch');
  const smallEntry = {
    ...sampleEntryBase,
    candidatesEncoding: encodedSmall.encoding,
    candidatesJson: encodedSmall.candidatesJson,
    candidatesBase64: encodedSmall.candidatesBase64,
    candidatesHash: encodedSmall.candidatesHash,
  };
  const decodedSmall = pluginSpool.decodeCandidatesFromEntry(smallEntry);
  assert(decodedSmall.ok && decodedSmall.encoding === 'json', 'candidates JSON round-trip');
  const bigCandidates = Array.from({ length: 30 }, (_, index) => ({ kind: 'fact', data: { q: `x${index}`.padEnd(5000, 'y') } }));
  const encodedBig = pluginSpool.encodeCandidates(bigCandidates);
  assert(encodedBig.ok && encodedBig.encoding === 'gzip+base64-v1', 'candidates >128KiB use gzip+base64-v1');
  const bigEntry = {
    ...sampleEntryBase,
    candidatesEncoding: encodedBig.encoding,
    candidatesJson: encodedBig.candidatesJson,
    candidatesBase64: encodedBig.candidatesBase64,
    candidatesHash: encodedBig.candidatesHash,
  };
  const decodedBig = pluginSpool.decodeCandidatesFromEntry(bigEntry);
  assert(decodedBig.ok && decodedBig.encoding === 'gzip+base64-v1', 'candidates gzip round-trip');
  assert(pluginSpool.B1_SPOOL_STATES.length === 19, 'spool has 19 states');
  checks.push({ name: 'plugin-parser-and-spool-codec', parserEmptyValid: true, spoolStates: 19, candidatesCodec: true });

  return { checks, fixtures: [...FIXTURES].map((fixture) => {
    const bytes = fixtureBytes.get(fixture.name);
    return { name: fixture.name, sha256: sha256Buffer(bytes), bytes: bytes.length, expectedSha256: fixture.sha256, matched: true };
  }) };
}

function verifyBuildDist(tempOutDir, distDir) {
  const tempSidecarDir = join(tempOutDir, 'sidecar');
  const repoDistDir = join(distDir, 'sidecar');
  const files = listJsFilesRecursive(tempSidecarDir);
  assert(files.length > 0, 'current-source compile emitted sidecar JS');
  const compared = [];
  for (const rel of files) {
    const repoFile = join(repoDistDir, rel);
    assert(existsSync(repoFile), `repo sidecar dist exists: dist/sidecar/${rel}`);
    const tempSha = sha256File(join(tempSidecarDir, rel));
    const repoSha = sha256File(repoFile);
    assert(tempSha === repoSha, `repo sidecar dist matches current source: dist/sidecar/${rel}`);
    compared.push({ file: `sidecar/${rel}`, sha256: repoSha });
  }
  const distSidecarFiles = existsSync(repoDistDir)
    ? listJsFilesRecursive(repoDistDir).map((rel) => ({ file: `sidecar/${rel}`, sha256: sha256File(join(repoDistDir, rel)) }))
    : [];
  const sourceTree = buildSourceTreeHash([...PLUGIN_SOURCE_FILES, ...SIDECAR_SOURCE_FILES]);
  const distTree = {
    hash: sha256Buffer(Buffer.from(canonicalJsonStrict(distSidecarFiles), 'utf8')),
    entries: distSidecarFiles,
  };
  const buildHash = sha256Buffer(Buffer.from(canonicalJsonStrict({
    sourceHash: sourceTree.hash,
    distHash: distTree.hash,
    compared: compared.map((entry) => entry.file),
  }), 'utf8'));
  return {
    sourceHash: sourceTree.hash,
    distHash: distTree.hash,
    buildHash,
    consistent: true,
    comparedFiles: compared.length,
    method: 'tsc-temp-compile-vs-repo-dist-byte-compare',
    sourceFiles: sourceTree.entries,
    distFiles: distTree.entries,
  };
}

function gitInfo() {
  const commit = runCommand('git-commit', 'git', ['rev-parse', 'HEAD']).stdout.trim();
  const branch = runCommand('git-branch', 'git', ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  const status = runCommand('git-status', 'git', ['status', '--porcelain', '--untracked-files=all']).stdout;
  const diff = execFileSync('git', ['diff', 'HEAD', '--binary'], { cwd: ROOT, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
  const diffSha = sha256Buffer(diff);
  const untracked = [];
  for (const line of status.split('\n')) {
    if (!line.startsWith('?? ')) continue;
    const path = line.slice(3).trim();
    if (!path) continue;
    const full = join(ROOT, path);
    if (!existsSync(full)) continue;
    const stat = statSync(full);
    if (stat.isFile()) untracked.push({ path, sha256: sha256File(full), bytes: stat.size });
  }
  untracked.sort((a, b) => a.path.localeCompare(b.path));
  const dirty = status.trim().length > 0;
  const dirtySourceHash = sha256Buffer(Buffer.from(canonicalJsonStrict({
    diffSha256: diffSha,
    untracked,
  }), 'utf8'));
  return {
    commit,
    branch,
    dirty,
    dirtyPaths: status.split('\n').filter(Boolean).map((line) => line.slice(3)),
    dirtySourceHash,
    diffSha256: diffSha,
    untrackedFiles: untracked.map((entry) => entry.path),
  };
}

function verifyContractFile(contractPath) {
  assert(contractPath && existsSync(contractPath), 'contract file exists when --contract is supplied');
  const sha = sha256File(contractPath);
  assert(sha === DESIGN_CONTRACT_SHA256, `r12 design contract sha256 mismatch: ${sha}`);
  return { verifiedFromFile: true, pathRecorded: false };
}

function runNegativeControl(args) {
  const child = spawnSync(
    process.execPath,
    [__filename, '--assert-negative-control', '--fixtures-dir', args.fixturesDir, '--manifest', join(tmpdir(), `mebular-b1-negative-${process.pid}.json`)],
    { cwd: ROOT, encoding: 'utf8' },
  );
  const exit = Number.isInteger(child.status) ? child.status : 1;
  assert(exit !== 0, `negative control must exit nonzero (got ${exit})`);
  assert(String(child.stderr ?? '').includes('negative control'), 'negative control failure reason');
  return {
    command: 'node scripts/release/verify-memory-extraction-b1.mjs --assert-negative-control',
    expectedExit: 'nonzero',
    actualExit: exit,
    passed: true,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.assertNegativeControl) {
    throw new Error('negative control: intentional assertion failure');
  }
  const contract = {
    sha256: DESIGN_CONTRACT_SHA256,
    verifiedFromFile: false,
    ...(args.contract ? verifyContractFile(args.contract) : {}),
  };
  const git = gitInfo();
  const compile = compileSidecarToTemp();
  try {
    let conformance;
    try {
      conformance = await verifyConformance(args.fixturesDir, compile.outDir);
    } finally {
      // temp compile directory stays until after build compare below
    }
    const sourceBuild = verifyBuildDist(compile.outDir, args.distDir);
    const scriptSha = sha256File(__filename);
    const negativeControl = runNegativeControl(args);
    const manifest = {
      schema: 1,
      kind: 'memory-extraction-b1-development-manifest',
      stage: 'PR-1',
      generatedAt: new Date().toISOString(),
      designContract: contract,
      commit: git.commit,
      branch: git.branch,
      dirty: git.dirty,
      dirtyPaths: git.dirtyPaths,
      dirtySourceHash: git.dirtySourceHash,
      node: {
        version: process.version,
        unicode: process.versions.unicode,
        icu: process.versions.icu,
      },
      commands: [
        compile.command,
      ],
      exitCode: 0,
      buildHash: sourceBuild.buildHash,
      sourceBuild,
      script: {
        path: SCRIPT_PATH,
        sha256: scriptSha,
      },
      fixtures: conformance.fixtures,
      checks: conformance.checks,
      negativeControl,
      releaseBindings: {
        requiredFor: 'PR-4/release-manifest',
        realModelEval: 'not-required-in-PR-1',
        realCapabilityAcceptance: 'not-required-in-PR-1',
        authorizedWriteCanary: 'not-required-in-PR-1',
        releaseGateTrueProof: 'not-required-in-PR-1',
        chiefApproval: 'not-required-in-PR-1',
      },
      gate: {
        B1_CAPABILITY_RELEASE_GATE: false,
        sidecarDeclaresB1Contract: false,
        extractionSafeCompatDeclared: false,
      },
    };
    if (!args.manifest) {
      process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    } else {
      const dir = dirname(resolve(args.manifest));
      mkdirSync(dir, { recursive: true });
      writeFileSync(args.manifest, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      process.stdout.write(`verified: manifest=${args.manifest} buildHash=${manifest.buildHash} commit=${manifest.commit} dirty=${manifest.dirty}\n`);
    }
  } finally {
    rmSync(compile.tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`verify-memory-extraction-b1: ${error?.message ?? error}\n`);
  process.exitCode = 1;
});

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
const EXPECTED_SIDECAR_JS_FILES = 86;
const EXPECTED_SIDECAR_ALL_FILES = 344;
const COMMAND_LOG = [];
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
  'packages/memory-runtime/src/sidecar/trust-score.ts',
  'packages/memory-runtime/src/sidecar/evidence-types.ts',
  'packages/memory-runtime/src/sidecar/evidence-grammar.ts',
  'packages/memory-runtime/src/sidecar/evidence-tokenizer.ts',
  'packages/memory-runtime/src/sidecar/evidence-structure.ts',
  'packages/memory-runtime/src/sidecar/evidence-blockers.ts',
  'packages/memory-runtime/src/sidecar/evidence-rules.ts',
  'packages/memory-runtime/src/sidecar/evidence-decision.ts',
  'packages/memory-runtime/src/sidecar/evidence.ts',
  'packages/memory-runtime/src/sidecar/role-policy.ts',
  'packages/memory-runtime/src/sidecar/supersede-policy.ts',
  'packages/memory-runtime/src/sidecar/provenance-attestation.ts',
  'packages/memory-runtime/src/sidecar/b1-ingest.ts',
  'packages/memory-runtime/src/sidecar/candidates.ts',
  'packages/memory-runtime/src/sidecar/capability-client.ts',
  'packages/memory-runtime/src/sidecar/ingest.ts',
  'packages/memory-runtime/src/sidecar/recall.ts',
  'packages/memory-runtime/src/sidecar/runtime/startup.ts',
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
    COMMAND_LOG.push(record);
    throw new Error(`command failed (${name}, exit ${exit}): ${String(result.stderr ?? '').slice(0, 2000)}`);
  }
  COMMAND_LOG.push(record);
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
  try {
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
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

function normalizedSourceMapJson(path) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (Array.isArray(parsed.sources)) {
    parsed.sources = parsed.sources.map((source) => {
      const match = /(?:^|.*[\\/])src[\\/](.*)$/u.exec(String(source));
      return match ? `src/${match[1].split(sep).join('/')}` : String(source);
    });
  }
  return canonicalJsonStrict(parsed);
}

function listFilesRecursive(dir, prefix = '', filter = null) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, rel, filter));
    else if (entry.isFile() && (!filter || filter(entry.name))) out.push(rel);
  }
  return out.sort();
}

function listJsFilesRecursive(dir) {
  return listFilesRecursive(dir, '', (name) => name.endsWith('.js'));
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
  const normalizedRuntimeVersion = sidecarNormalization.normalizeUnicodeVersionString('15.1');
  assert(normalizedRuntimeVersion === '15.1.0', 'runtime unicode version string 15.1 canonicalizes to 15.1.0');
  assert(sidecarNormalization.normalizeB1RuntimeSupported('15.1') === true, 'runtime unicode 15.1 is supported');
  assert(sidecarNormalization.normalizeB1RuntimeSupported('15.1.0') === true, 'runtime unicode 15.1.0 is supported');
  assert(sidecarNormalization.normalizeB1RuntimeSupported('17') === false, 'runtime unicode 17 is rejected');
  assert(sidecarNormalization.normalizeB1RuntimeSupported('unknown') === false, 'unknown runtime unicode is rejected');
  const runtimeUnicodeSupported = sidecarNormalization.normalizeB1RuntimeSupported();
  assert(
    runtimeUnicodeSupported === (sidecarNormalization.normalizeUnicodeVersionString(process.versions.unicode) === '15.1.0'),
    'runtime unicode support report matches current runtime',
  );
  assert(sidecarNormalization.normalizeB1('\u1100\u1161') === '가', 'Hangul Jamo composes under NFKC');
  checks.push({
    name: 'normalization-runtime-support',
    runtimeUnicode: process.versions.unicode,
    requiredUnicodeVersion: '15.1.0',
    supported: runtimeUnicodeSupported,
    canonicalizationChecks: true,
    hangulComposition: true,
  });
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
  // Independent fixed gzip/base64-v1 byte vector (literal expected bytes, not
  // derived from the implementation under test); header OS byte must be 0xff.
  const gzipVectorInput = '[{"data":{"object":"VS Code"},"kind":"fact"}]';
  const gzipVectorBase64 = 'H4sIAAAAAAAA/4uuVkpJLElUsqpWyk/KSk0uUbJSCgtWcM5PSVWq1VHKzsxLUbJSSktMLlGqjQUAyBdUhi0AAAA=';
  const gzipVectorExpected = Buffer.from(gzipVectorBase64, 'base64');
  const gzipVectorActual = pluginSpool.gzipDeterministic(gzipVectorInput);
  assert(Buffer.compare(gzipVectorActual, gzipVectorExpected) === 0, 'gzip fixed byte vector matches literal reference');
  assert(gzipVectorActual[9] === 0xff, 'gzip header OS byte is 255');
  assert(gzipVectorActual[4] === 0 && gzipVectorActual[5] === 0 && gzipVectorActual[6] === 0 && gzipVectorActual[7] === 0, 'gzip mtime is 0');
  checks.push({ name: 'plugin-parser-and-spool-codec', parserEmptyValid: true, spoolStates: 19, candidatesCodec: true, gzipFixedVectorMatch: true, gzipOsByte: gzipVectorActual[9] });

  // PR-2 evidence/role/supersede/trustScore/attestation conformance checks.
  const sidecarEvidence = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'evidence.js')).href);
  const sidecarGrammar = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'evidence-grammar.js')).href);
  const sidecarTokenizer = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'evidence-tokenizer.js')).href);
  const sidecarRole = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'role-policy.js')).href);
  const sidecarTrust = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'trust-score.js')).href);
  const sidecarSupersede = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'supersede-policy.js')).href);
  const sidecarAttestation = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'provenance-attestation.js')).href);
  const sourceText = '😀 I use VS Code 编辑器';
  const sourceHash = sidecarHmac.canonicalSha256HexUtf8(sourceText);
  const sourceChunkId = sidecarEvidence.computeB1SourceChunkId({
    agentId: 'opencode', threadId: 'th_v', messageId: 'm1', role: 'user', chunkIndex: 0, contentHash: sourceHash,
  });
  assert(sourceChunkId.startsWith('c_') && sourceChunkId.length === 42, 'sourceChunkId formula shape');
  const evidenceResolved = sidecarEvidence.resolveCandidateEvidence(
    [{ sourceChunkId, messageId: 'm1', role: 'user', quote: 'VS Code', quoteKind: 'quote' }],
    [{
      sourceChunkId, messageId: 'm1', role: 'user', chunkIndex: 0, contentHash: sourceHash, text: sourceText,
      at: 200, atValid: true, threadId: 'th_v', agentId: 'opencode', transcriptVisibleChars: sourceText.length,
      transcriptTruncated: false,
    }],
    { agentId: 'opencode', threadId: 'th_v', detailDomain: 'user', runtimeUnicodeSupported: true },
  );
  assert(evidenceResolved.ok && evidenceResolved.evidence[0].meta.spanStart === 9
    && evidenceResolved.evidence[0].meta.spanEnd === 16
    && evidenceResolved.evidence[0].meta.quoteHash === sidecarHmac.canonicalSha256HexUtf8('VS Code')
    && evidenceResolved.evidence[0].meta.normalizationVersion === 'nfkc-utf16-v1'
    && evidenceResolved.evidence[0].meta.unicodeVersion === '15.1.0', 'evidence UTF-16 span/hash/version');
  const unsupportedEvidence = sidecarEvidence.resolveCandidateEvidence(
    [{ sourceChunkId, messageId: 'm1', role: 'user', quote: 'VS Code', quoteKind: 'quote' }],
    [{
      sourceChunkId, messageId: 'm1', role: 'user', chunkIndex: 0, contentHash: sourceHash, text: sourceText,
      at: 200, atValid: true, threadId: 'th_v', agentId: 'opencode',
    }],
    { agentId: 'opencode', threadId: 'th_v', detailDomain: 'user', runtimeUnicodeSupported: false },
  );
  assert(!unsupportedEvidence.ok && unsupportedEvidence.reason === 'evidence_unicode_unsupported', 'runtime unicode fail-closed');
  const modelSanitized = sidecarRole.sanitizeModelCandidateFields({
    kind: 'preference', content: { entity: 'user', preferenceType: 'editor', value: 'VS Code', confidence: 0.9, validFrom: 1 },
    domain: 'evil', validFrom: 1, provenance: { trustScore: '0.99' },
    evidence: [{ sourceChunkId, messageId: 'm1', quote: 'VS Code', spanStart: 1, role: 'assistant' }],
  }, 'host');
  assert(!('domain' in modelSanitized.value) && !('validFrom' in modelSanitized.value)
    && !('confidence' in modelSanitized.value.content) && !('spanStart' in modelSanitized.value.evidence[0]),
  'model candidate untrusted fields stripped');
  const trustVectors = [
    [sidecarTrust.computeB1StaticTrustScore({ kind: 'preference', sourceRole: 'user', verifiedUserQuoteCount: 1, verifiedAssistantToolQuoteCount: 0, confirmation: 'explicit', evidenceStatus: 'verified' }), '0.8800'],
    [sidecarTrust.computeB1StaticTrustScore({ kind: 'fact', sourceRole: 'user', verifiedUserQuoteCount: 1, verifiedAssistantToolQuoteCount: 0, confirmation: 'explicit', evidenceStatus: 'verified' }), '0.8800'],
    [sidecarTrust.computeB1StaticTrustScore({ kind: 'episode', sourceRole: 'assistant', verifiedUserQuoteCount: 0, verifiedAssistantToolQuoteCount: 0, confirmation: 'none', evidenceStatus: 'summary_only' }), '0.5500'],
    [sidecarTrust.computeB1StaticTrustScore({ kind: 'preference', sourceRole: 'user', verifiedUserQuoteCount: 0, verifiedAssistantToolQuoteCount: 0, confirmation: 'none', evidenceStatus: 'legacy_unverified', legacy: true }), '0.5500'],
    [sidecarTrust.computeB1StaticTrustScore({ kind: 'observation', sourceRole: 'assistant', verifiedUserQuoteCount: 0, verifiedAssistantToolQuoteCount: 1, confirmation: 'none', evidenceStatus: 'verified', degraded: true }), '0.4200'],
    [sidecarTrust.computeB1StaticTrustScore({ kind: 'preference', sourceRole: 'user', verifiedUserQuoteCount: 1, verifiedAssistantToolQuoteCount: 0, confirmation: 'explicit', evidenceStatus: 'verified', degraded: true }), '0.8300'],
    [sidecarTrust.computeB1StaticTrustScore({ kind: 'skill', sourceRole: 'user', verifiedUserQuoteCount: 1, verifiedAssistantToolQuoteCount: 0, confirmation: 'policy', evidenceStatus: 'verified' }), '0.8200'],
    [sidecarTrust.computeB1EffectiveTrustScore('0.4200', { conflictUnresolvedNow: true }), '0.2700'],
    [sidecarTrust.computeB1EffectiveTrustScore('0.8300', { conflictUnresolvedNow: true, staleNow: true }), '0.4800'],
    [sidecarTrust.computeB1EffectiveTrustScore('0.4200', { conflictUnresolvedNow: true, staleNow: true }), '0.0700'],
    [sidecarTrust.computeB1EffectiveTrustScore('0.8800', { projectedEvidenceStatus: 'evidence_invalid' }), '0.6000'],
    [sidecarTrust.computeLegacyTrustScore({ kind: 'fact', staleNow: true, legacy: true }), '0.4500'],
  ];
  for (const [actual, expected] of trustVectors) {
    assert(actual === expected, `PR-2 trust vector expected ${expected} got ${actual}`);
  }
  assert(sidecarSupersede.resolveSupersedePolicy({ b1Active: true, path: 'host' }).allowAutoSupersede === false,
    'PR-2 auto supersede disabled');
  assert(sidecarSupersede.resolveSupersedePolicy({ b1Active: true, path: 'explicit_governance', explicitRequested: true }).allowExplicitGovernanceSupersede === true,
    'PR-2 explicit governance supersede preserved');
  checks.push({
    name: 'pr2-evidence-role-trust-supersede',
    sourceChunkIdFormula: true,
    utf16SpanHashVersions: true,
    runtimeUnicodeFailClosed: true,
    modelFieldsStripped: true,
    trustVectors: trustVectors.length,
    autoSupersedeDisabled: true,
    explicitGovernancePreserved: true,
  });

  // PR-3 evidence generalized engine (tri-state decision, closed grammar, route guard).
  const makingChunk = (text, messageId, role = 'user') => {
    const contentHash = sidecarHmac.canonicalSha256HexUtf8(text);
    const sourceChunkId = sidecarEvidence.computeB1SourceChunkId({
      agentId: 'opencode', threadId: 'th_v', messageId, role, chunkIndex: 0, contentHash,
    });
    return {
      sourceChunkId, messageId, role, chunkIndex: 0, contentHash, text,
      at: 200, atValid: true, threadId: 'th_v', agentId: 'opencode',
      transcriptVisibleChars: text.length, transcriptTruncated: false,
    };
  };
  const evidenceForChunk = (chunk, quote, quoteKind = 'quote') => [{
    sourceChunkId: chunk.sourceChunkId, messageId: chunk.messageId, role: chunk.role, quote, quoteKind,
  }];
  const evaluateEvidence = (kind, chunk, quote, content, quoteKind = 'quote') => sidecarRole.evaluateB1Candidate({
    kind,
    content,
    rawEvidence: evidenceForChunk(chunk, quote, quoteKind),
    chunks: [chunk],
    agentId: 'opencode',
    threadId: 'th_v',
    extractor: 'host',
    modelExtractor: null,
    receivedAt: 1000,
    runtimeUnicodeSupported: true,
  });
  const grammarMeta = sidecarGrammar.b1GrammarMeta();
  const grammarView = sidecarGrammar.B1_EVIDENCE_GRAMMAR_V1;
  assert(grammarMeta.version === 'b1-evidence-grammar-v4'
    && grammarMeta.hash === '0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5'
    && grammarMeta.entries === 220 && grammarMeta.bytes === 3122 && grammarMeta.rules === 5,
  'PR-3 pinned grammar budget/hash');
  assert(sidecarGrammar.B1_CATEGORY_META_HASH === 'ffd9e9df66d16c3ad6ef042489d74acbfb323e8460a54791cdfbbd02c3ccd8a0',
    'PR-3 pinned category metadata role/lang mapping hash');
  assert(Object.isFrozen(grammarView) && Object.isFrozen(grammarMeta)
    && !Object.values(grammarView).some((value) => value instanceof Set)
    && Object.isFrozen(grammarView.entries) && Object.isFrozen(grammarView.rules),
  'PR-3 grammar immutable view without writable Sets');
  const pr3Direct = sidecarEvidence.classifyB1Evidence('I use VS Code', 'VS Code');
  const pr3SelfPossessive = sidecarEvidence.classifyB1Evidence('My editor is VS Code', 'VS Code');
  const pr3Skill = sidecarEvidence.classifyB1Evidence('Please use Vim', 'Vim', { profile: 'skill' });
  const pr3NotDirect = sidecarEvidence.classifyB1Evidence("John's decision. My editor is VS Code.", 'My editor is VS Code');
  const pr3Undecided = sidecarEvidence.classifyB1Evidence('VS Code is fast', 'VS Code');
  assert(pr3Direct.outcome === 'direct' && pr3Direct.ruleId === 'b1-auth-v1:S1_FIRST_PERSON_ASSERTION'
    && pr3Direct.supports.some((support) => support.code === 'S1_FIRST_PERSON_ASSERTION')
    && pr3Direct.blockers.length === 0, 'PR-3 S1 direct decision');
  assert(pr3SelfPossessive.outcome === 'direct' && pr3SelfPossessive.ruleId === 'b1-auth-v1:S2_SELF_POSSESSIVE', 'PR-3 S2 direct decision');
  assert(pr3Skill.outcome === 'direct' && pr3Skill.ruleId === 'b1-auth-v1:S4_DIRECTIVE', 'PR-3 S4 directive decision');
  assert(pr3NotDirect.outcome === 'not_direct' && pr3NotDirect.blockers.length > 0, 'PR-3 hard blocker decision');
  assert(pr3Undecided.outcome === 'undecided' && pr3Undecided.reason === 'NO_POSITIVE_SUPPORT'
    && pr3Undecided.blockers.length === 0, 'PR-3 undecided decision');
  assert(pr3Direct.grammarVersion === 'b1-evidence-grammar-v4' && /^[0-9a-f]{64}$/u.test(pr3Direct.grammarHash), 'PR-3 grammar version/hash');
  assert(sidecarEvidence.classifyB1Directness('I use VS Code', 'VS Code').trusted === true, 'PR-3 legacy direct compat');
  assert(sidecarEvidence.classifyB1Directness('VS Code is fast', 'VS Code').ruleId === 'missing_direct_support', 'PR-3 legacy undecided fail-closed');
  assert(sidecarEvidence.routeUndecided(pr3Undecided) === 'stage2_eligible'
    && sidecarEvidence.routeUndecided(pr3Direct) === 'none'
    && sidecarEvidence.routeUndecided(pr3NotDirect) === 'none', 'PR-3 Stage-2 route guard direct/not_direct never routed');
  assert(sidecarEvidence.parseB1Stage2Output({ output: 'observation_only' }) === 'observation_only'
    && sidecarEvidence.parseB1Stage2Output({ output: 'reject', confidence: 0.99 }) === 'abstain'
    && sidecarEvidence.parseB1Stage2Output({ output: 'observation_only', extra: true }) === 'abstain'
    && sidecarEvidence.stage2OutputCanGrantExplicit('observation_only') === false, 'PR-3 Stage-2 schema/authority guard');
  assert(pr3Direct.grammarHash === grammarMeta.hash, 'PR-3 decision grammarHash matches grammar meta');
  const pr3DirectChunk = makingChunk('I use VS Code', 'm_pr3_direct');
  const pr3DirectEval = evaluateEvidence('preference', pr3DirectChunk, 'I use VS Code', {
    entity: 'user', preferenceType: 'editor', value: 'VS Code',
  });
  assert(pr3DirectEval.ok && pr3DirectEval.confirmation === 'explicit' && pr3DirectEval.evidenceStatus === 'verified',
    'PR-3 role-policy direct preference authorized');
  const pr3PastedChunk = makingChunk('John said I use VS Code', 'm_pr3_pasted');
  const pr3PastedEval = evaluateEvidence('preference', pr3PastedChunk, 'I use VS Code', {
    entity: 'user', preferenceType: 'editor', value: 'VS Code',
  });
  assert(!pr3PastedEval.ok && pr3PastedEval.reason === 'pasted_external_content_untrusted',
    'PR-3 role-policy pasted preference rejected');
  const pr3SkillChunk = makingChunk('Please use Vim', 'm_pr3_skill');
  const pr3SkillEval = evaluateEvidence('skill', pr3SkillChunk, 'Please use Vim', {
    name: 'vim', description: 'use vim', category: 'editor',
  });
  const pr3SkillWrongName = evaluateEvidence('skill', makingChunk('Please use Python', 'm_pr3_skill_py'), 'Please use Python', {
    name: 'vim', description: 'use vim', category: 'editor',
  });
  assert(pr3SkillEval.ok && pr3SkillEval.confirmation === 'policy' && pr3SkillEval.evidenceStatus === 'verified'
    && !pr3SkillWrongName.ok && pr3SkillWrongName.reason === 'pasted_external_content_untrusted',
  'PR-3 role-policy skill candidate binding');
  const pr3PastedSkill = evaluateEvidence('skill', makingChunk('John said Please use Vim', 'm_pr3_skill_pasted'), 'Please use Vim', {
    name: 'vim', description: 'use vim', category: 'editor',
  });
  assert(!pr3PastedSkill.ok && pr3PastedSkill.reason === 'pasted_external_content_untrusted',
    'PR-3 role-policy pasted skill directive rejected');
  const pr3StructuralValue = 'VS Code and John recommends Vim';
  const pr3StructuralChunk = makingChunk(`I use ${pr3StructuralValue}`, 'm_pr3_struct');
  const pr3StructuralEval = evaluateEvidence('preference', pr3StructuralChunk, `I use ${pr3StructuralValue}`, {
    entity: 'user', preferenceType: 'editor', value: pr3StructuralValue,
  });
  const pr3StructuralFact = evaluateEvidence('fact', pr3StructuralChunk, `I use ${pr3StructuralValue}`, {
    subject: 'user', predicate: 'editor', object: pr3StructuralValue,
  });
  assert(!pr3StructuralEval.ok && !('confirmation' in pr3StructuralEval)
    && !pr3StructuralFact.ok && !('confirmation' in pr3StructuralFact),
  'PR-3 role-policy rejects structural value tails');
  const pr3FenceChunk = makingChunk('John said I use VS Code. ```\nMy editor is VS Code', 'm_pr3_fence');
  const pr3FenceEval = evaluateEvidence('preference', pr3FenceChunk, 'My editor is VS Code', {
    entity: 'user', preferenceType: 'editor', value: 'VS Code',
  });
  assert(!pr3FenceEval.ok && pr3FenceEval.reason === 'pasted_external_content_untrusted',
    'PR-3 inline fence does not strip prefix attribution');
  const pr3SummaryEval = evaluateEvidence('preference', makingChunk('I use VS Code', 'm_pr3_summary'), 'I use VS Code', {
    entity: 'user', preferenceType: 'editor', value: 'VS Code',
  }, 'summary');
  assert(!pr3SummaryEval.ok && !('confirmation' in pr3SummaryEval), 'PR-3 summary-only evidence rejected');
  const pr3PunctValue = 'VS Code — the team picked Vim';
  const pr3PunctText = `I use ${pr3PunctValue}`;
  const pr3PunctDecision = sidecarEvidence.classifyB1Evidence(pr3PunctText, pr3PunctValue);
  const pr3PunctPref = evaluateEvidence('preference', makingChunk(pr3PunctText, 'm_pr3_punct'), pr3PunctText, {
    entity: 'user', preferenceType: 'editor', value: pr3PunctValue,
  });
  assert(pr3PunctDecision.outcome !== 'direct'
    && pr3PunctDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
    && sidecarEvidence.classifyB1Directness(pr3PunctText, pr3PunctValue).trusted === false
    && sidecarEvidence.candidateValueMatchesQuote('preference', { value: pr3PunctValue }, pr3PunctText) === false
    && !pr3PunctPref.ok && !('confirmation' in pr3PunctPref),
  'PR-3 punctuation-separated value tail rejected');
  const pr3SplitValue = 'VS Code a\u200dnd John recommen\u200ds Vim';
  const pr3SplitText = `I use ${pr3SplitValue}`;
  const pr3SplitDecision = sidecarEvidence.classifyB1Evidence(pr3SplitText, pr3SplitValue);
  const pr3SplitFact = evaluateEvidence('fact', makingChunk(pr3SplitText, 'm_pr3_split'), pr3SplitText, {
    subject: 'user', predicate: 'editor', object: pr3SplitValue,
  });
  assert(pr3SplitDecision.outcome !== 'direct'
    && pr3SplitDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
    && !pr3SplitFact.ok && !('confirmation' in pr3SplitFact),
  'PR-3 split closed word value tail rejected');
  const pr3ZhValue = 'VS Code 但是张三认为 Vim 更好';
  const pr3ZhText = `我使用 ${pr3ZhValue}`;
  const pr3ZhDecision = sidecarEvidence.classifyB1Evidence(pr3ZhText, pr3ZhValue);
  const pr3ZhPref = evaluateEvidence('preference', makingChunk(pr3ZhText, 'm_pr3_zh'), pr3ZhText, {
    entity: 'user', preferenceType: 'editor', value: pr3ZhValue,
  });
  const pr3ZhSkill = evaluateEvidence('skill', makingChunk(`请记住以后使用 ${pr3ZhValue} 编辑`, 'm_pr3_zh_skill'),
    `请记住以后使用 ${pr3ZhValue} 编辑`, {
      name: 'vim', description: 'use vim', category: 'editor',
    });
  assert(pr3ZhDecision.outcome !== 'direct'
    && pr3ZhDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
    && sidecarEvidence.classifyB1Directness(pr3ZhText, pr3ZhValue).trusted === false
    && !pr3ZhPref.ok && !('confirmation' in pr3ZhPref)
    && !pr3ZhSkill.ok && !('confirmation' in pr3ZhSkill),
  'PR-3 Chinese conjunction/cognition value tail rejected');
  const pr3CrlfChunk = '```\r\nHe said I use Emacs\r\n```\r\nMy editor is VS Code';
  const pr3CrlfQuote = 'My editor is VS Code';
  const pr3CrlfStart = pr3CrlfChunk.indexOf(pr3CrlfQuote);
  const pr3CrlfDecision = sidecarEvidence.classifyB1Evidence(pr3CrlfQuote, 'VS Code', {
    chunk: { text: pr3CrlfChunk },
    quoteKind: 'quote',
    meta: { spanStart: pr3CrlfStart, spanEnd: pr3CrlfStart + pr3CrlfQuote.length },
  });
  assert(pr3CrlfDecision.outcome === 'direct' && pr3CrlfDecision.ruleId === 'b1-auth-v1:S2_SELF_POSSESSIVE',
    'PR-3 CRLF line fence isolation parity');
  const pr3HugeContext = sidecarEvidence.classifyB1Evidence('I use VS Code', 'VS Code', {
    chunk: { text: '```\n' + 'x'.repeat(100000) },
    quoteKind: 'quote',
    meta: { spanStart: 0, spanEnd: 14 },
  });
  assert(pr3HugeContext.outcome === 'undecided' && pr3HugeContext.reason === 'SCOPE_OR_TOKEN_CAP'
    && pr3HugeContext.scope.capped && pr3HugeContext.scope.truncated && pr3HugeContext.blockers.length === 0,
  'PR-3 oversized context capped before scan');
  const pr3SummaryCap = sidecarEvidence.classifyB1Evidence('John recommended it. '.repeat(40), 'VS Code', { quoteKind: 'summary' });
  assert(pr3SummaryCap.outcome === 'not_direct' && pr3SummaryCap.blockers.length === 32
    && pr3SummaryCap.blockers.some((blocker) => blocker.code === 'SUMMARY_ONLY')
    && pr3SummaryCap.blockers.some((blocker) => blocker.code === 'BLOCKER_CAP')
    && pr3SummaryCap.scope.capped === true,
  'PR-3 summary blocker cap preservation');
  const pr3SlashValue = 'Foo/Bar';
  const pr3SlashText = `I use ${pr3SlashValue}`;
  const pr3SlashPref = evaluateEvidence('preference', makingChunk(pr3SlashText, 'm_pr3_slash'), pr3SlashText, {
    entity: 'user', preferenceType: 'editor', value: pr3SlashValue,
  });
  const pr3SlashFact = evaluateEvidence('fact', makingChunk('My editor is Foo/Bar', 'm_pr3_slash_fact'), 'My editor is Foo/Bar', {
    subject: 'user', predicate: 'editor', object: pr3SlashValue,
  });
  const pr3SlashNegValue = 'VS Code / the team picked Vim';
  const pr3SlashNegText = `I use ${pr3SlashNegValue}`;
  const pr3SlashNegPref = evaluateEvidence('preference', makingChunk(pr3SlashNegText, 'm_pr3_slash_neg'), pr3SlashNegText, {
    entity: 'user', preferenceType: 'editor', value: pr3SlashNegValue,
  });
  assert(sidecarEvidence.classifyB1Evidence(pr3SlashText, pr3SlashValue).outcome === 'direct'
    && sidecarEvidence.classifyB1Evidence('My editor is Foo/Bar', pr3SlashValue).outcome === 'direct'
    && pr3SlashPref.ok && pr3SlashPref.confirmation === 'explicit' && pr3SlashPref.evidenceStatus === 'verified'
    && pr3SlashFact.ok && pr3SlashFact.confirmation === 'explicit' && pr3SlashFact.evidenceStatus === 'verified'
    && sidecarEvidence.classifyB1Evidence(pr3SlashNegText, pr3SlashNegValue).outcome !== 'direct'
    && sidecarEvidence.candidateValueMatchesQuote('preference', { value: pr3SlashNegValue }, pr3SlashNegText) === false
    && !pr3SlashNegPref.ok && !('confirmation' in pr3SlashNegPref),
  'PR-3 compact slash path allowed only for no-whitespace path values');
  const pr3SymbolValue = 'VS Code → John chose Vim';
  const pr3SymbolText = `I use ${pr3SymbolValue}`;
  const pr3SymbolDecision = sidecarEvidence.classifyB1Evidence(pr3SymbolText, pr3SymbolValue);
  const pr3SymbolPref = evaluateEvidence('preference', makingChunk(pr3SymbolText, 'm_pr3_symbol'), pr3SymbolText, {
    entity: 'user', preferenceType: 'editor', value: pr3SymbolValue,
  });
  const pr3PureSymbol = sidecarEvidence.classifyB1Evidence('I use →', '→');
  assert(pr3SymbolDecision.outcome !== 'direct'
    && pr3SymbolDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
    && sidecarEvidence.candidateValueMatchesQuote('preference', { value: pr3SymbolValue }, pr3SymbolText) === false
    && !pr3SymbolPref.ok && !('confirmation' in pr3SymbolPref)
    && pr3PureSymbol.outcome === 'direct',
  'PR-3 non-ASCII symbol span purity with pure symbol positive');
  const pr3GluedValue = 'VS Code andJohn chose Vim';
  const pr3GluedText = `I use ${pr3GluedValue}`;
  const pr3GluedDecision = sidecarEvidence.classifyB1Evidence(pr3GluedText, pr3GluedValue);
  const pr3GluedPref = evaluateEvidence('preference', makingChunk(pr3GluedText, 'm_pr3_glued'), pr3GluedText, {
    entity: 'user', preferenceType: 'editor', value: pr3GluedValue,
  });
  assert(pr3GluedDecision.outcome !== 'direct'
    && pr3GluedDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
    && sidecarEvidence.classifyB1Directness(pr3GluedText, pr3GluedValue).trusted === false
    && !pr3GluedPref.ok && !('confirmation' in pr3GluedPref),
  'PR-3 glued closed hint inside Latin atom rejected');
  const pr3DerivedValue = 'VS Code John notices Vim';
  const pr3DerivedText = `I use ${pr3DerivedValue}`;
  const pr3DerivedDecision = sidecarEvidence.classifyB1Evidence(pr3DerivedText, pr3DerivedValue);
  const pr3DerivedNormal = sidecarEvidence.classifyB1Evidence('I use VS Code using Vim', 'VS Code');
  const pr3DerivedDoesFull = sidecarEvidence.classifyB1Evidence('I use VS Code does Vim', 'VS Code does Vim');
  const pr3DerivedDoesNormal = sidecarEvidence.classifyB1Evidence('I use VS Code does Vim', 'VS Code');
  const pr3DerivedPref = evaluateEvidence('preference', makingChunk(pr3DerivedText, 'm_pr3_derived'), pr3DerivedText, {
    entity: 'user', preferenceType: 'editor', value: pr3DerivedValue,
  });
  assert(pr3DerivedDecision.outcome !== 'direct'
    && pr3DerivedDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
    && pr3DerivedNormal.outcome !== 'direct'
    && pr3DerivedNormal.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
    && pr3DerivedDoesFull.outcome !== 'direct'
    && pr3DerivedDoesFull.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
    && pr3DerivedDoesNormal.outcome !== 'direct'
    && pr3DerivedDoesNormal.blockers.some((blocker) => blocker.code === 'REPORTED_SPEECH'
      || blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
    && !pr3DerivedPref.ok && !('confirmation' in pr3DerivedPref),
  'PR-3 derived does/report/perception/gerund forms rejected');
  const pr3MixedGlueValue = 'VS Code aNdJohn chose Vim';
  const pr3MixedGlueText = `I use ${pr3MixedGlueValue}`;
  const pr3MixedGlueDecision = sidecarEvidence.classifyB1Evidence(pr3MixedGlueText, pr3MixedGlueValue);
  const pr3MixedGluePref = evaluateEvidence('preference', makingChunk(pr3MixedGlueText, 'm_pr3_mixed_glue'), pr3MixedGlueText, {
    entity: 'user', preferenceType: 'editor', value: pr3MixedGlueValue,
  });
  assert(pr3MixedGlueDecision.outcome !== 'direct'
    && pr3MixedGlueDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
    && sidecarEvidence.classifyB1Directness(pr3MixedGlueText, pr3MixedGlueValue).trusted === false
    && !pr3MixedGluePref.ok && !('confirmation' in pr3MixedGluePref),
  'PR-3 mixed-case glued closed hint rejected');
  const pr3GluedCategoryValue = 'VS Code forJohn chose Vim';
  const pr3GluedCategoryText = `I use ${pr3GluedCategoryValue}`;
  const pr3GluedCategoryDecision = sidecarEvidence.classifyB1Evidence(pr3GluedCategoryText, pr3GluedCategoryValue);
  const pr3GluedCategoryPref = evaluateEvidence('preference', makingChunk(pr3GluedCategoryText, 'm_pr3_glued_cat'), pr3GluedCategoryText, {
    entity: 'user', preferenceType: 'editor', value: pr3GluedCategoryValue,
  });
  assert(pr3GluedCategoryDecision.outcome !== 'direct'
    && pr3GluedCategoryDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
    && pr3GluedCategoryDecision.blockers.some((blocker) => blocker.code === 'PREPOSITIONAL_ATTRIBUTION')
    && !pr3GluedCategoryPref.ok && !('confirmation' in pr3GluedCategoryPref),
  'PR-3 glued preposition category audit rejected');
  const pr3BareSymbolValue = '→123';
  const pr3BareSymbolText = `I use ${pr3BareSymbolValue}`;
  const pr3BareSymbolDecision = sidecarEvidence.classifyB1Evidence(pr3BareSymbolText, pr3BareSymbolValue);
  const pr3BareSymbolPref = evaluateEvidence('preference', makingChunk(pr3BareSymbolText, 'm_pr3_bare_symbol'), pr3BareSymbolText, {
    entity: 'user', preferenceType: 'editor', value: pr3BareSymbolValue,
  });
  assert(pr3BareSymbolDecision.outcome !== 'direct'
    && pr3BareSymbolDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
    && sidecarEvidence.candidateValueMatchesQuote('preference', { value: pr3BareSymbolValue }, pr3BareSymbolText) === false
    && !pr3BareSymbolPref.ok && !('confirmation' in pr3BareSymbolPref),
  'PR-3 bare symbol+digits token rejected');
  const pr3ZeroWidthValue = 'VS Code s\u200binceJohn chose Vim';
  const pr3ZeroWidthText = `I use ${pr3ZeroWidthValue}`;
  const pr3ZeroWidthDecision = sidecarEvidence.classifyB1Evidence(pr3ZeroWidthText, pr3ZeroWidthValue);
  const pr3ZeroWidthPref = evaluateEvidence('preference', makingChunk(pr3ZeroWidthText, 'm_pr3_zw'), pr3ZeroWidthText, {
    entity: 'user', preferenceType: 'editor', value: pr3ZeroWidthValue,
  });
  assert(pr3ZeroWidthDecision.outcome !== 'direct'
    && pr3ZeroWidthDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
    && sidecarEvidence.classifyB1Directness(pr3ZeroWidthText, pr3ZeroWidthValue).trusted === false
    && !pr3ZeroWidthPref.ok && !('confirmation' in pr3ZeroWidthPref),
  'PR-3 zero-width joined prefix/suffix rejected');
  const pr3LongValueStarted = Date.now();
  assert(sidecarTokenizer.b1ValueTextHasBlockedStructure('a'.repeat(8000)) === false
    && sidecarTokenizer.b1ValueTextHasBlockedStructure('a'.repeat(4096)) === false
    && Date.now() - pr3LongValueStarted < 2000,
  'PR-3 long token glue scan bounded');
  const pr3LongValueClassifyStarted = Date.now();
  assert(sidecarEvidence.classifyB1Evidence('I use VS Code', 'a'.repeat(4096)).outcome !== 'direct'
    && Date.now() - pr3LongValueClassifyStarted < 2000,
  'PR-3 long candidate value classify bounded');
  const pr3R6PhraseValue = 'VS Code no\u200blonger chose Vim';
  const pr3R6PhraseText = `I use ${pr3R6PhraseValue}`;
  const pr3R6PhraseDecision = sidecarEvidence.classifyB1Evidence(pr3R6PhraseText, pr3R6PhraseValue);
  const pr3R6PhrasePref = evaluateEvidence('preference', makingChunk(pr3R6PhraseText, 'm_pr3_r6_phrase'),
    pr3R6PhraseText, { entity: 'user', preferenceType: 'editor', value: pr3R6PhraseValue });
  const pr3R6PhraseSentence = sidecarEvidence.classifyB1Evidence('I use VS Code no\u200blonger John', 'VS Code');
  assert(pr3R6PhraseDecision.outcome !== 'direct'
    && pr3R6PhraseDecision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
    && pr3R6PhraseSentence.outcome !== 'direct'
    && sidecarEvidence.candidateValueMatchesQuote('preference', { value: pr3R6PhraseValue }, pr3R6PhraseText) === false
    && !pr3R6PhrasePref.ok && !('confirmation' in pr3R6PhrasePref),
  'PR-3 r6 multiword phrase split rejected');
  const pr3R6AttributionTexts = [
    'I use VS Code b y John',
    'I use VS Code becaus e John likes it',
    'I use VS Code 张三认 为',
    '我使用 VS Code 按 照 John',
    "I use VS Code John\u200b's editor",
  ];
  assert(pr3R6AttributionTexts.every((text) => {
    const decision = sidecarEvidence.classifyB1Evidence(text, 'VS Code');
    const role = evaluateEvidence('preference', makingChunk(text, `m_pr3_r6_attr_${text.length}`), text, {
      entity: 'user', preferenceType: 'editor', value: 'VS Code',
    });
    return decision.outcome !== 'direct'
      && decision.blockers.length > 0
      && sidecarEvidence.classifyB1Directness(text, 'VS Code').trusted === false
      && !role.ok && !('confirmation' in role);
  }), 'PR-3 r6 attribution/possessive/Chinese splits rejected');
  const pr3R6DetPositives = ['a\u200bpple', 'Ange\u200bla', 'da\u200bta', 'The New York Times', 'Microsoft To Do'];
  assert(pr3R6DetPositives.every((value) => {
    const text = `I use ${value}`;
    const role = evaluateEvidence('preference', makingChunk(text, `m_pr3_r6_det_${text.length}`), text, {
      entity: 'user', preferenceType: 'editor', value,
    });
    return sidecarTokenizer.b1ValueTextHasBlockedStructure(value) === false
      && sidecarEvidence.classifyB1Evidence(text, value).outcome === 'direct'
      && sidecarEvidence.classifyB1Directness(text, value).trusted === true
      && sidecarEvidence.candidateValueMatchesQuote('preference', { value }, text) === true
      && role.ok && role.confirmation === 'explicit';
  }), 'PR-3 r6 leading determiner and frozen products recovered');
  const pr3R6DetNegatives = ['a\u200bJohn', 'a\u200dJohn'];
  assert(pr3R6DetNegatives.every((value) => {
    const text = `I use ${value}`;
    const decision = sidecarEvidence.classifyB1Evidence(text, value);
    return sidecarTokenizer.b1ValueTextHasBlockedStructure(value) === true
      && decision.outcome === 'not_direct'
      && decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
      && sidecarEvidence.classifyB1Directness(text, value).trusted === false;
  }), 'PR-3 r6 glued leading determiner names rejected');
  const pr3R6OverStarted = Date.now();
  assert([8193, 20000].every((length) => {
    const value = 'a'.repeat(length);
    const decision = sidecarEvidence.classifyB1Evidence('I use VS Code', value);
    const role = evaluateEvidence('preference', makingChunk('I use VS Code', `m_pr3_r6_over_${length}`),
      'I use VS Code', { entity: 'user', preferenceType: 'editor', value });
    return sidecarTokenizer.b1ValueTextHasBlockedStructure(value) === true
      && decision.outcome === 'not_direct'
      && decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
      && sidecarEvidence.classifyB1Directness('I use VS Code', value).trusted === false
      && sidecarEvidence.candidateValueMatchesQuote('preference', { value }, 'I use VS Code') === false
      && !role.ok && !('confirmation' in role);
  }) && Date.now() - pr3R6OverStarted < 2000,
  'PR-3 r6 over-limit value blocked immediately');
  const pr3R6Wide = 'x '.repeat(600);
  assert(sidecarTokenizer.b1ValueTextHasBlockedStructure(pr3R6Wide) === true
    && sidecarEvidence.classifyB1Evidence('I use VS Code', pr3R6Wide).outcome === 'not_direct'
    && sidecarEvidence.candidateValueMatchesQuote('preference', { value: pr3R6Wide }, 'I use VS Code') === false,
  'PR-3 r6 wide token value fails closed');
  checks.push({
    name: 'pr3-evidence-engine',
    grammarVersion: pr3Direct.grammarVersion,
    grammarHash: pr3Direct.grammarHash,
    grammarEntries: grammarMeta.entries,
    grammarBytes: grammarMeta.bytes,
    grammarRules: grammarMeta.rules,
    grammarImmutable: true,
    grammarMetaHash: sidecarGrammar.B1_CATEGORY_META_HASH,
    grammarMetaPinned: true,
    triState: ['direct', 'not_direct', 'undecided'],
    directRules: ['S1_FIRST_PERSON_ASSERTION', 'S2_SELF_POSSESSIVE', 'S3_VALUE_FIRST_RELATIVE', 'S4_DIRECTIVE', 'S6_SELF_HEDGE'],
    legacyCompat: true,
    stage2Guard: true,
    undecidedFailClosed: true,
    rolePolicyDirectAuthorized: true,
    rolePolicyPastedRejected: true,
    rolePolicySkillBinding: true,
    rolePolicyStructuralValueRejected: true,
    rolePolicyPunctuationRejected: true,
    rolePolicySplitClosedRejected: true,
    rolePolicyChineseConjunctionRejected: true,
    slashPathException: true,
    symbolSpanPurity: true,
    gluedClosedAtomRejected: true,
    mixedCaseGluedRejected: true,
    gluedCategoryAudit: true,
    bareSymbolDigitsRejected: true,
    zeroWidthJoinedRejected: true,
    longValueBounded: true,
    phraseSplitRejected: true,
    attributionSplitRejected: true,
    leadingDetRecovered: true,
    leadingDetGlueRejected: true,
    overLimitValueRejected: true,
    wideFilterFailClosed: true,
    derivedFormsRejected: true,
    fenceIsolation: true,
    crlfFenceIsolation: true,
    contextInputCap: true,
    summaryOnlyRejected: true,
    summaryBlockerCapPreserved: true,
  });

  const attestationBody = sidecarAttestation.buildWriteAttestationBody({
    requestId: hmacFixture.signatureVector.input.requestId,
    actor: { type: 'agent', agentId: 'r10-test' },
    items: [{ ...hmacFixture.sampleCanonicalItem, provenance: hmacFixture.sampleProvenanceMeta }],
    batchId: hmacFixture.signatureVector.input.batchId,
  });
  const signed = sidecarAttestation.signProvenanceAttestation({
    secret: Buffer.from(hmacFixture.syntheticTestSecretHex, 'hex'),
    keySlot: hmacFixture.signatureVector.input.keySlot,
    timestamp: hmacFixture.signatureVector.input.timestamp,
    nonce: hmacFixture.signatureVector.input.nonce,
    route: hmacFixture.signatureVector.input.route,
    serverDerivedActor: hmacFixture.signatureVector.input.serverDerivedActor,
    requestId: hmacFixture.signatureVector.input.requestId,
    idempotencyKeyHeader: hmacFixture.signatureVector.input.idempotencyKeyHeader,
    batchId: hmacFixture.signatureVector.input.batchId,
    rawBody: 'raw-body-fixture-check',
    payload: attestationBody,
  });
  assert(signed.binding.canonicalItems.length === hmacFixture.signatureVector.input.canonicalItems.length,
    'attestation canonicalItems fixture shape');
  assert(sidecarHmac.canonicalJsonV1(signed.binding.canonicalItems) === sidecarHmac.canonicalJsonV1(hmacFixture.signatureVector.input.canonicalItems),
    'attestation canonicalItems match fixture');
  assert(signed.binding.provenanceDigest === hmacFixture.signatureVector.input.provenanceDigest,
    'attestation provenanceDigest matches fixture');
  assert(signed.binding.evidenceDigest === hmacFixture.signatureVector.input.evidenceDigest,
    'attestation evidenceDigest matches fixture');
  assert(/^v2\.current\.1730000000\.n_r10_0000000000000001\.[0-9a-f]{64}$/u.test(signed.header),
    'attestation v2 header shape');
  assert(sidecarAttestation.PROVENANCE_ATTESTATION_SECRET_FILE === 'provenance-attestation-secret',
    'attestation fixed secret filename');
  const hiddenGate = sidecarGate.resolveB1RuntimeContext({
    dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: true },
  });
  assert(hiddenGate.releaseGate === true && hiddenGate.active === true, 'hidden gate injection context');
  const hiddenUnsupported = sidecarGate.resolveB1RuntimeContext({
    dependencies: { b1ReleaseGate: true, runtimeUnicodeSupported: false },
  });
  assert(hiddenUnsupported.active === false, 'hidden gate unicode fail-closed');
  checks.push({
    name: 'pr2-provenance-attestation-canonical',
    canonicalItemsMatchFixture: true,
    provenanceDigest: signed.binding.provenanceDigest,
    evidenceDigest: signed.binding.evidenceDigest,
    headerShapeV2: true,
    secretFileFixed: true,
    hiddenGateContext: true,
  });

  return {
    checks,
    runtimeSupport: {
      runtimeUnicodeVersion: process.versions.unicode,
      requiredUnicodeVersion: '15.1.0',
      supported: runtimeUnicodeSupported,
      hostActivationBlockedWhenUnsupported: true,
    },
    fixtures: [...FIXTURES].map((fixture) => {
      const bytes = fixtureBytes.get(fixture.name);
      return { name: fixture.name, sha256: sha256Buffer(bytes), bytes: bytes.length, expectedSha256: fixture.sha256, matched: true };
    }),
  };
}

function verifyBuildDist(tempOutDir, distDir) {
  const tempSidecarDir = join(tempOutDir, 'sidecar');
  const repoDistDir = join(distDir, 'sidecar');
  const jsFiles = listJsFilesRecursive(tempSidecarDir);
  const repoJsFiles = listJsFilesRecursive(repoDistDir);
  // Exact file-set equality across ALL emitted sidecar files (js + d.ts + maps):
  // any extra stale/later-PR artifact (any extension) fails verification.
  const allFiles = listFilesRecursive(tempSidecarDir);
  const repoAllFiles = listFilesRecursive(repoDistDir);
  const tempSet = new Set(allFiles);
  const repoSet = new Set(repoAllFiles);
  for (const rel of repoAllFiles) {
    assert(tempSet.has(rel), `repo sidecar dist has unexpected extra file: dist/sidecar/${rel}`);
  }
  for (const rel of allFiles) {
    assert(repoSet.has(rel), `repo sidecar dist missing file: dist/sidecar/${rel}`);
  }
  assert(jsFiles.length === EXPECTED_SIDECAR_JS_FILES && repoJsFiles.length === EXPECTED_SIDECAR_JS_FILES,
    `sidecar JS count is ${EXPECTED_SIDECAR_JS_FILES} (temp ${jsFiles.length}, repo ${repoJsFiles.length})`);
  assert(allFiles.length === EXPECTED_SIDECAR_ALL_FILES && repoAllFiles.length === EXPECTED_SIDECAR_ALL_FILES,
    `sidecar all-file count is ${EXPECTED_SIDECAR_ALL_FILES} (temp ${allFiles.length}, repo ${repoAllFiles.length})`);
  const compared = [];
  for (const rel of allFiles) {
    const tempFile = join(tempSidecarDir, rel);
    const repoFile = join(repoDistDir, rel);
    assert(existsSync(repoFile), `repo sidecar dist exists: dist/sidecar/${rel}`);
    const tempSha = sha256File(tempFile);
    const repoSha = sha256File(repoFile);
    if (rel.endsWith('.map')) {
      assert(
        normalizedSourceMapJson(tempFile) === normalizedSourceMapJson(repoFile),
        `repo sidecar dist matches current source (normalized map): dist/sidecar/${rel}`,
      );
    } else {
      assert(tempSha === repoSha, `repo sidecar dist matches current source: dist/sidecar/${rel}`);
    }
    compared.push({ file: `sidecar/${rel}`, sha256: repoSha });
  }
  const distSidecarFiles = repoAllFiles.map((rel) => ({
    file: `sidecar/${rel}`,
    sha256: sha256File(join(repoDistDir, rel)),
  }));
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
    fileScope: 'all dist/sidecar files (js + d.ts + d.ts.map + js.map; map sources normalized to src/ paths)',
    expectedFiles: EXPECTED_SIDECAR_JS_FILES,
    expectedJsFiles: EXPECTED_SIDECAR_JS_FILES,
    expectedAllFiles: EXPECTED_SIDECAR_ALL_FILES,
    filesetsEqual: true,
    comparedFiles: jsFiles.length,
    comparedAllFiles: compared.length,
    method: 'tsc-temp-compile-vs-repo-dist-byte-compare-exact-set',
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
    [__filename, '--assert-negative-control', '--fixtures-dir', args.fixturesDir],
    { cwd: ROOT, encoding: 'utf8' },
  );
  const exit = Number.isInteger(child.status) ? child.status : 1;
  const command = 'node scripts/release/verify-memory-extraction-b1.mjs --assert-negative-control';
  COMMAND_LOG.push({
    name: 'negative-control-assertion-failure',
    command,
    exitCode: exit,
    expectedFailure: true,
  });
  assert(exit !== 0, `negative control must exit nonzero (got ${exit})`);
  assert(String(child.stderr ?? '').includes('negative control'), 'negative control failure reason');
  return {
    command,
    expectedExit: 'nonzero',
    actualExit: exit,
    passed: true,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.assertNegativeControl) {
    assert(false, 'negative control: intentional assertion failure');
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
      stages: ['PR-1', 'PR-2', 'PR-3'],
      pr2: {
        scope: ['evidence-authority', 'role-policy', 'supersede-policy', 'trust-score', 'provenance-attestation', 'detail-provenance', 'recall-projection'],
        gateDormantByDefault: true,
        sidecarVersionDeclaresB1: false,
        capabilityAttestation: 'independent-256bit-secret-fixed-file',
        fixtureBindingsUnchanged: true,
      },
      pr3: {
        scope: ['evidence-engine', 'evidence-grammar', 'evidence-tokenizer', 'evidence-structure', 'evidence-blockers', 'evidence-rules', 'evidence-decision', 'stage2-types'],
        moduleFiles: 8,
        grammarVersion: 'b1-evidence-grammar-v4',
        grammarHashPinned: '0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5',
        grammarMetaHashPinned: 'ffd9e9df66d16c3ad6ef042489d74acbfb323e8460a54791cdfbbd02c3ccd8a0',
        grammarEntriesPinned: 220,
        grammarBytesPinned: 3122,
        grammarRulesPinned: 5,
        grammarBudgetEntriesMax: 220,
        grammarBudgetBytesMax: 8192,
        releaseGateDormantByDefault: true,
        sidecarVersionDeclaresB1: false,
        fixtureBindingsUnchanged: true,
      },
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
      commands: COMMAND_LOG.map((entry) => ({ ...entry })),
      compileCommand: compile.command,
      exitCode: 0,
      buildHash: sourceBuild.buildHash,
      sourceBuild,
      script: {
        path: SCRIPT_PATH,
        sha256: scriptSha,
      },
      runtimeUnicode: conformance.runtimeSupport,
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

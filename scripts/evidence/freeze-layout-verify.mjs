#!/usr/bin/env node
// FREEZE-LAYOUT independent verifier for the formal frozen module manifest.
// Recomputes hashes/counts/paths/protected boundary/N1 honest history from git
// objects and the real tree; writes docs/design/0.4.0-unified-lexicon/freeze-layout/freeze-layout-verification.json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FREEZE_DIR = 'docs/design/0.4.0-unified-lexicon/freeze-layout';
const MANIFEST_REL = `${FREEZE_DIR}/frozen-module-manifest.json`;
const W2_REL = `${FREEZE_DIR}/w2-rev8-resign-inputs.json`;
const VERIFICATION_REL = `${FREEZE_DIR}/freeze-layout-verification.json`;
const BASELINE_COMMIT = '5f55d1d39636114cbca6a3cadbd0eb158008237b';
const N1_TIP_COMMIT = 'ca48adbe4a2a6682ba98ed07ca053c680389cdb7';
const RUNTIME_COMMIT_PIN = '74d09bc7917e5aa86a1c01aae56782c8f65e1791';
const RUNTIME_TREE_PIN = '16406bed283286c311e04d8c60c6ba330c39af3a';
const CONTRACT_SHA = '9878b3ad7df7aacab9129a0726dcf1c7967aa8a0bc06b01dfcfdb73790cb79e8';
const CONTRACT_BYTES = 188621;
const FROZEN_DOC_PINS = Object.freeze([
  ['docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4-final.md', CONTRACT_SHA],
  ['docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4.manifest.json', '22da72a6123799dbbb41a1e7b78ce803aaf0365bc83042fee4958e2a7596bdc8'],
  ['docs/design/0.4.0-unified-lexicon/canonical-artifacts-ledger.json', '5e0a4dad589202937e779ff262f5f074223f3bd03ff3ae06f09b11f67713ecff'],
  ['docs/design/0.4.0-unified-lexicon/G0-FORMAL-FREEZE-RECORD-20261225.json', '2858ccfffd0f91a3d22014397f8567d5ee24261c1aae580c8e288e0356f38627'],
]);
const FIXTURE_PINS = Object.freeze([
  ['tests/fixtures/memory-extraction-b1/b1-r12-redaction-b1-rules-1.json', 'fa70430fe7b29293a89d7c04879dd38e50a367819e26970391ac03efb018208c'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-tuple-allowlist-v1.json', '38805d3b2fde314208cc77b1dc6a14b5e6a05fa6c8dd64d66f5fd2a2b8ae944e'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-normalization-vectors.json', 'dd3562e1b387750728a34f7980ce83e4657f2ea980e23477d6055b9b9f6429ae'],
  ['tests/fixtures/memory-extraction-b1/b1-r10-hmac-canonical-vectors.json', '0cc3db1a4788cb5dc31e59a47f4f46f3a849cae95c0dd888b72442f5277b2cd9'],
]);
const PACKAGE_PINS = Object.freeze([
  ['packages/memory-runtime/package.json', '2c59aba5c3b4acca989658569c2e07ea7d329c04c514239d4f40ce88e55ad699'],
  ['package-lock.json', '3d92ee42fa7594f2d0773cf45bd8f3cf523cd6548ea10840b64425c7a5b5de4c'],
  ['.github/workflows/ci.yml', '16ad03052945a8d19fe91db3c67c26680fa8922f7aae4d584af77a112c4c9bc7'],
]);
const PROTECTED_PINS_SORTED_BY_PATH = Object.freeze([
  ['packages/memory-runtime/src/sidecar/atomic-json.ts', '087ba0b8c76332eb236a9bffa473a7187574e2c721950a8a3ed5bd4a75658764'],
  ['packages/memory-runtime/src/sidecar/b1-release-gate.ts', '1210a241b8a05f771f63eaebe23ba53e4368fa185f1dfb86c6f01e79bc4e26ba'],
  ['packages/memory-runtime/src/sidecar/model-tuple.ts', '1fea0a3c899e4dc78181336c5f42c0700c4e01ea17d01d242f1d100619b3f767'],
  ['packages/memory-runtime/src/sidecar/normalization.ts', '301d2beaf52aa498f6e476ec691190d4db492b49ba068ae92d62300dbbd3c3d0'],
  ['packages/memory-runtime/src/sidecar/provenance-attestation.ts', '3c6310eb456484e4ff481d21ca25bf5fffea59e14ed9a2cba0ca28679296a025'],
  ['packages/memory-runtime/src/sidecar/role-policy.ts', '29cf26ad45c99774b5b49e0925a58e1331012b4846e02ed4be6829d2247b5b34'],
  ['packages/memory-runtime/src/sidecar/supersede-policy.ts', 'ec324fab93bd5882d23dbc4f7d2b9bb5ecd5dea51324a5238da54a73cf0e11e6'],
  ['packages/memory-runtime/src/sidecar/trust-score.ts', 'c6ba06afefff5e4f3c9dfda2d6c7b91051525de1552756637c4143e143e1bb22'],
  ['tests/integration/memory-extraction-b1/b1-pr2-integration.test.mjs', '3fa9bf2b626c6044fac1f0a845a147ebdf622a6daeb92393dc1e29be276b85b2'],
  ['tests/mcp/memory-capability-ab.test.mjs', '44d9e9c0a6e06b9a86f6cdb1100a1c4dc1dad653c5c9e2bd5ab284ec7edeb18a'],
]);
const PROTECTED_LEDGER_SHA = '82e6c0479b715028f803f43328377e33d992257dee17797cc762c8bd310c41ea';
const N1_LEDGER_SHA = 'e29d9642a6aefdec50d9cbb3daacde3d4134b14dbe79874ec81fff9d2008e39b';
const N1_SUMMARY_SHA = '7f0bf6f0f42adf282fa0c608bebb6861620f3379321802317564ae0c573c95e9';
const N1_MAPPING_SHA = '32d95a704a1aa5ed6da6c72db54c6f2c344d0d03e58146ebbadc6ac654ec38c6';
const N1_MAPPING_PATH = 'scripts/evidence/n1-naming-mapping-table.json';
const N1_LEDGER_PATH = 'docs/design/0.4.0-unified-lexicon/n1/naming-migration-ledger.json';
const N1_SUMMARY_PATH = 'docs/design/0.4.0-unified-lexicon/n1/n1-verification-summary.json';
const N1_PROTECTED_MANIFEST_PATH = 'scripts/evidence/n1-protected-manifest.mjs';
const N1_PROTECTED_MANIFEST_SHA = 'f4cbdd5760ac23fbcf9a064cc00d0bd3ec1a6fbf928fcccd8f50042d1ca52e5f';
const G0H_PIN_LEDGER_SHA = '7ca04a9801b56a130cd9602f2bde180a3c46d1f3f3a806916f079143140a1421';
const EXPECTED_GROUP_TOTALS = Object.freeze({
  'existing-u1-n1-evidence-7-suites': 175,
  'u2-control-plane-and-perf-suites': 20,
  'u3-self-learning-suites': 39,
  'verify-runner': 11,
  'integration-memory-extraction-b1': 27,
});

function fail(msg) { throw new Error(`freeze-layout-verify: ${msg}`); }
function sha256Buf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function sha256File(relOrAbs) {
  const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.join(ROOT, relOrAbs);
  return sha256Buf(fs.readFileSync(abs));
}
function sha256Text(text) { return sha256Buf(Buffer.from(text, 'utf8')); }
function utf8Compare(a, b) { return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')); }
function sortUtf8(arr) { return [...arr].sort(utf8Compare); }
function canonicalJsonStrict(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new Error('canonicalJsonStrict number must be safe integer');
    return String(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJsonStrict).join(',')}]`;
  if (t === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort(utf8Compare);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStrict(value[k])}`).join(',')}}`;
  }
  throw new Error(`canonicalJsonStrict unsupported type: ${t}`);
}
function git(args, opts = {}) {
  return execFileSync('git', args, { cwd: ROOT, encoding: opts.encoding ?? 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: opts.stdio ?? ['ignore', 'pipe', 'pipe'] });
}
function gitRefExists(ref) {
  try { git(['cat-file', '-e', ref]); return true; } catch { return false; }
}
function gitShow(commit, rel) {
  return git(['show', `${commit}:${rel}`], { encoding: 'buffer' });
}
function gitLsTreeFiles(commit) {
  return git(['ls-tree', '-r', '-z', '--name-only', commit]).split('\0').filter(Boolean);
}
function walkFiles(dir, prefix = '') {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return sortUtf8(out);
}
function selfSha(manifest) {
  const copy = { ...manifest };
  delete copy.manifestSha256;
  delete copy.w2Rev8ResignInputs;
  return sha256Text(canonicalJsonStrict(copy));
}

const FROZEN_RUNTIME_COMMIT_SHA = RUNTIME_COMMIT_PIN;
const FROZEN_RUNTIME_TREE_SHA = RUNTIME_TREE_PIN;
const FROZEN_LAYOUT_MANIFEST_SHA256 = '6202ce98142825f8866fc8c8283d2bad274fa0abe55d5ff3a447f1114da5720d';
const POST_FREEZE_LEDGER_REL = 'docs/design/0.4.0-unified-lexicon/freeze-layout/post-freeze-content-resign-ledger.json';
const POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256 = 'f6ae8894c98acd4b21a8188cf8d8b4c7f5f0c8b2cec64221d72df76e42fd9e07';
const P0_OVERLAY_META_FILES = Object.freeze([
  "docs/design/0.4.0-unified-lexicon/freeze-layout/freeze-layout-negative-cases.json",
  "docs/design/0.4.0-unified-lexicon/freeze-layout/freeze-layout-verification.json",
  "docs/design/0.4.0-unified-lexicon/freeze-layout/post-freeze-content-resign-ledger.json",
  "scripts/evidence/freeze-layout-negative-cases.mjs",
  "scripts/evidence/freeze-layout-verify.mjs"
]);
const POST_FREEZE_SCOPE_KINDS = Object.freeze(['sidecar-ts', 'sync-ts', 'other-check11', 'core-ts', 'mcp-js']);
const scopeKindAllowedPaths = Object.freeze({
  "core-ts": [
    "src/core/GraphStore.ts",
    "src/mebular.ts",
    "src/memory/MemoryService.ts"
  ],
  "mcp-js": [
    "packages/mcp/src/config.mjs",
    "packages/mcp/src/memory-capability.mjs",
    "packages/mcp/src/serve.mjs"
  ],
  "other-check11": [
    "packages/memory-runtime/src/runtime/local-store.ts",
    "packages/memory-runtime/src/runtime/types.ts",
    "packages/opencode-plugin/extraction-spool.js",
    "packages/opencode-plugin/index.js"
  ],
  "sidecar-ts": [
    "packages/memory-runtime/src/sidecar/capability-client.ts",
    "packages/memory-runtime/src/sidecar/evidence/tokenizer.ts",
    "packages/memory-runtime/src/sidecar/ingest.ts",
    "packages/memory-runtime/src/sidecar/outbox-replayer.ts",
    "packages/memory-runtime/src/sidecar/outbox/codec.ts",
    "packages/memory-runtime/src/sidecar/outbox/host.ts",
    "packages/memory-runtime/src/sidecar/outbox/intents-replacement.ts",
    "packages/memory-runtime/src/sidecar/outbox/mutations.ts",
    "packages/memory-runtime/src/sidecar/outbox/replay.ts",
    "packages/memory-runtime/src/sidecar/outbox/types.ts",
    "packages/memory-runtime/src/sidecar/recall.ts",
    "packages/memory-runtime/src/sidecar/runtime/startup.ts",
    "packages/memory-runtime/src/sidecar/server.ts",
    "packages/memory-runtime/src/sidecar/settlement.ts"
  ],
  "sync-ts": [
    "src/sync/apply.ts",
    "src/sync/syncmgr/SyncManager.ts"
  ]
});
const scopeKindByPath = Object.freeze({
  "packages/mcp/src/config.mjs": "mcp-js",
  "packages/mcp/src/memory-capability.mjs": "mcp-js",
  "packages/mcp/src/serve.mjs": "mcp-js",
  "packages/memory-runtime/src/runtime/local-store.ts": "other-check11",
  "packages/memory-runtime/src/runtime/types.ts": "other-check11",
  "packages/memory-runtime/src/sidecar/capability-client.ts": "sidecar-ts",
  "packages/memory-runtime/src/sidecar/evidence/tokenizer.ts": "sidecar-ts",
  "packages/memory-runtime/src/sidecar/ingest.ts": "sidecar-ts",
  "packages/memory-runtime/src/sidecar/outbox-replayer.ts": "sidecar-ts",
  "packages/memory-runtime/src/sidecar/outbox/codec.ts": "sidecar-ts",
  "packages/memory-runtime/src/sidecar/outbox/host.ts": "sidecar-ts",
  "packages/memory-runtime/src/sidecar/outbox/intents-replacement.ts": "sidecar-ts",
  "packages/memory-runtime/src/sidecar/outbox/mutations.ts": "sidecar-ts",
  "packages/memory-runtime/src/sidecar/outbox/replay.ts": "sidecar-ts",
  "packages/memory-runtime/src/sidecar/outbox/types.ts": "sidecar-ts",
  "packages/memory-runtime/src/sidecar/recall.ts": "sidecar-ts",
  "packages/memory-runtime/src/sidecar/runtime/startup.ts": "sidecar-ts",
  "packages/memory-runtime/src/sidecar/server.ts": "sidecar-ts",
  "packages/memory-runtime/src/sidecar/settlement.ts": "sidecar-ts",
  "packages/opencode-plugin/extraction-spool.js": "other-check11",
  "packages/opencode-plugin/index.js": "other-check11",
  "src/core/GraphStore.ts": "core-ts",
  "src/mebular.ts": "core-ts",
  "src/memory/MemoryService.ts": "core-ts",
  "src/sync/apply.ts": "sync-ts",
  "src/sync/syncmgr/SyncManager.ts": "sync-ts"
});
const baseSha256AtFrozenRuntimeByModifiedPath = Object.freeze({
  "packages/mcp/src/config.mjs": "0467fc5e3edde02fca541b9a4db934daf67c45026c71b8777a1247ed3c7cc030",
  "packages/mcp/src/memory-capability.mjs": "e7472a72ffe99c34c388124237183634bf4c2af8712d387026f67f4adf84e5cc",
  "packages/mcp/src/serve.mjs": "187eb6f23e5c0352583cb932d0bdfbfe8df9df3822d1ae104d9f63e1eb3f9d53",
  "packages/memory-runtime/src/runtime/local-store.ts": "70ca9ef3cb0790999680b25b5bc2ed34ae15b4014835af28780b4efbb5c406ef",
  "packages/memory-runtime/src/runtime/types.ts": "0b704888193022e44af13354b9397d3ad4040077e1fe5b76056500e75ef53329",
  "packages/memory-runtime/src/sidecar/capability-client.ts": "536524e2f659a577f7b778e5333cee9e7421fe7ef7aac857656e59c45293fa45",
  "packages/memory-runtime/src/sidecar/evidence/tokenizer.ts": "771f928141816576b5bae8902bf14a299f4fac705266ee863f6ef57a068f8332",
  "packages/memory-runtime/src/sidecar/ingest.ts": "a6a2c7a2efbd597501af98c181e314130cbec8e2526c75c22efd41cc9433e3cf",
  "packages/memory-runtime/src/sidecar/outbox-replayer.ts": "6a9960c8ea88ca80625a165ebd512f37aeba3e227c27ee7ac28b6da49cdfa3c8",
  "packages/memory-runtime/src/sidecar/outbox/codec.ts": "6d693934be90db378c0b496b3332b330f0b2263eea2ec73c893c2754b24cbd88",
  "packages/memory-runtime/src/sidecar/outbox/host.ts": "299371b5dc907d9555c58a2a74dba3d286c3ceec1ac5a134813f4c68929de2af",
  "packages/memory-runtime/src/sidecar/outbox/intents-replacement.ts": "7e06bc1a83d3b7bcfcb9a440e4258cff74b392a43f62240fab5d90e9d0c8b3a1",
  "packages/memory-runtime/src/sidecar/outbox/mutations.ts": "1eb5e3c0f2f785c3251df89977fcfa8c3e05e01ceb59efd14fd8e08170c9915e",
  "packages/memory-runtime/src/sidecar/outbox/replay.ts": "79058eb49bcfea5a95f4a034cef40bfd112062d2bd2a5fc7d92b05ee980bce26",
  "packages/memory-runtime/src/sidecar/outbox/types.ts": "6ac087fe636a8429faa338ff6384559ef2f6b23d75e85944c33c96ec2d62a579",
  "packages/memory-runtime/src/sidecar/recall.ts": "9c1b6519d0f110843471a9908c9cfd0df2c9082c5ad14ca8d2e97e7e3e6d8ad1",
  "packages/memory-runtime/src/sidecar/runtime/startup.ts": "f5d2d627a04f790dddc0a11bda3ed75cb3fe1b3d4d9e50fc84719e53b1d5627e",
  "packages/memory-runtime/src/sidecar/server.ts": "87409c5fb625d82c39f7bdf3b6981d138de73384b882cc5ce6c67b7e07e2ca62",
  "packages/memory-runtime/src/sidecar/settlement.ts": "7cff2dd9e397542f9dd533174d5425fba58bd81d4e87ff21fa25bb39cbef3bd2",
  "packages/opencode-plugin/extraction-spool.js": "ef31bdf5951e81714e159a767c0ebb3ff907e0ddcd1d6c8bbe7ff6a9e0a4ad8b",
  "packages/opencode-plugin/index.js": "e88f65f6df66f87663666a517b421d37e5ed0e40ff5909f349f6c5065c9bebd9",
  "src/core/GraphStore.ts": "f69efb73dba5024f7e32ee6649636f068d4919321438db55eea1e44a2d7427da",
  "src/mebular.ts": "0872a2efae844c743a712f9cc2595d5e340008c4c363de3bf3b29ca9f3708422",
  "src/memory/MemoryService.ts": "6b0da4a60d3e22e51959bc948d4003a8fe9ec187d16b858acabcd67a54ede02f",
  "src/sync/apply.ts": "8abe5e540489e6dd1ad35cae40a79bee75bc795da757032cf162e95fdbaa887f",
  "src/sync/syncmgr/SyncManager.ts": "5782796bf6590552d1cb314ff2e0b8a1b76ce4241cdea3e6b5e400607820b00c"
});
const addedNonTsAllowedPaths = Object.freeze([
  "packages/mcp/src/capability-ledgers.mjs",
  "packages/mcp/src/capability-receipt-ledger.mjs",
  "packages/mcp/src/deletion-ledger.mjs",
  "packages/mcp/src/deletion-origin-v2.mjs",
  "packages/mcp/src/ledger-jsonl.mjs",
  "packages/memory-runtime/tests/sidecar/deletion-mirror.test.mjs",
  "packages/memory-runtime/tests/sidecar/deletion-origin-v2.test.mjs",
  "packages/memory-runtime/tests/sidecar/deletion-outbox-ingest.test.mjs",
  "packages/memory-runtime/tests/sidecar/deletion-performance.test.mjs",
  "packages/memory-runtime/tests/sidecar/evidence-observability-metrics.test.mjs",
  "packages/memory-runtime/tests/sidecar/evidence-segmenter-port.test.mjs",
  "packages/memory-runtime/tests/sidecar/evidence-trust-score-matrix.test.mjs",
  "packages/memory-runtime/tests/sidecar/extraction-batch-ledger.test.mjs",
  "tests/deletion-conformance/deletion-origin-v2-vectors.json",
  "tests/integration/memory-extraction-b1/evidence-golden-48.test.mjs",
  "tests/integration/memory-extraction-b1/helpers/evidence-three-arm-harness.mjs",
  "tests/integration/w2-deletion/b1-w2-sidecar-e2e.test.mjs",
  "tests/integration/w2-deletion/b1-w2-three-process-e2e.test.mjs",
  "tests/integration/w2-deletion/helpers/w2-cap-child.mjs",
  "tests/integration/w2-deletion/helpers/w2-plugin-child.mjs",
  "tests/integration/w2-deletion/helpers/w2-sidecar-child.mjs",
  "tests/mcp/b1-sync-deletion-guard.test.mjs",
  "tests/mcp/capability-deletion-reliability.test.mjs",
  "tests/mcp/deletion-ledger-core.test.mjs",
  "tests/mcp/deletion-origin-v2-conformance.test.mjs",
  "tests/opencode-plugin/b1-extraction-runtime.test.mjs",
  "tests/opencode-plugin/evidence-local-api-matrix.test.mjs"
]);
const addedSliceOrderByPath = Object.freeze({
  "packages/mcp/src/capability-ledgers.mjs": 2,
  "packages/mcp/src/capability-receipt-ledger.mjs": 1,
  "packages/mcp/src/deletion-ledger.mjs": 1,
  "packages/mcp/src/deletion-origin-v2.mjs": 1,
  "packages/mcp/src/ledger-jsonl.mjs": 1,
  "packages/memory-runtime/tests/sidecar/deletion-mirror.test.mjs": 3,
  "packages/memory-runtime/tests/sidecar/deletion-origin-v2.test.mjs": 1,
  "packages/memory-runtime/tests/sidecar/deletion-outbox-ingest.test.mjs": 3,
  "packages/memory-runtime/tests/sidecar/deletion-performance.test.mjs": 3,
  "packages/memory-runtime/tests/sidecar/evidence-observability-metrics.test.mjs": 5,
  "packages/memory-runtime/tests/sidecar/evidence-segmenter-port.test.mjs": 5,
  "packages/memory-runtime/tests/sidecar/evidence-trust-score-matrix.test.mjs": 5,
  "packages/memory-runtime/tests/sidecar/extraction-batch-ledger.test.mjs": 3,
  "tests/deletion-conformance/deletion-origin-v2-vectors.json": 1,
  "tests/integration/memory-extraction-b1/evidence-golden-48.test.mjs": 5,
  "tests/integration/memory-extraction-b1/helpers/evidence-three-arm-harness.mjs": 5,
  "tests/integration/w2-deletion/b1-w2-sidecar-e2e.test.mjs": 3,
  "tests/integration/w2-deletion/b1-w2-three-process-e2e.test.mjs": 4,
  "tests/integration/w2-deletion/helpers/w2-cap-child.mjs": 3,
  "tests/integration/w2-deletion/helpers/w2-plugin-child.mjs": 4,
  "tests/integration/w2-deletion/helpers/w2-sidecar-child.mjs": 3,
  "tests/mcp/b1-sync-deletion-guard.test.mjs": 2,
  "tests/mcp/capability-deletion-reliability.test.mjs": 2,
  "tests/mcp/deletion-ledger-core.test.mjs": 1,
  "tests/mcp/deletion-origin-v2-conformance.test.mjs": 1,
  "tests/opencode-plugin/b1-extraction-runtime.test.mjs": 4,
  "tests/opencode-plugin/evidence-local-api-matrix.test.mjs": 5
});
const sliceAndOrderByLedgerPath = Object.freeze({
  "packages/mcp/src/capability-ledgers.mjs": {
    "slice": "S1",
    "sliceOrder": 2
  },
  "packages/mcp/src/capability-receipt-ledger.mjs": {
    "slice": "S0",
    "sliceOrder": 1
  },
  "packages/mcp/src/config.mjs": {
    "slice": "S1",
    "sliceOrder": 2
  },
  "packages/mcp/src/deletion-ledger.mjs": {
    "slice": "S0",
    "sliceOrder": 1
  },
  "packages/mcp/src/deletion-origin-v2.mjs": {
    "slice": "S0",
    "sliceOrder": 1
  },
  "packages/mcp/src/ledger-jsonl.mjs": {
    "slice": "S0",
    "sliceOrder": 1
  },
  "packages/mcp/src/memory-capability.mjs": {
    "slice": "S1",
    "sliceOrder": 2
  },
  "packages/mcp/src/serve.mjs": {
    "slice": "S1",
    "sliceOrder": 2
  },
  "packages/memory-runtime/src/runtime/local-store.ts": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/src/runtime/types.ts": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/src/sidecar/capability-client.ts": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/src/sidecar/evidence/tokenizer.ts": {
    "slice": "PR-4",
    "sliceOrder": 5
  },
  "packages/memory-runtime/src/sidecar/ingest.ts": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/src/sidecar/outbox-replayer.ts": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/src/sidecar/outbox/codec.ts": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/src/sidecar/outbox/host.ts": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/src/sidecar/outbox/intents-replacement.ts": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/src/sidecar/outbox/mutations.ts": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/src/sidecar/outbox/replay.ts": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/src/sidecar/outbox/types.ts": {
    "slice": "S0",
    "sliceOrder": 1
  },
  "packages/memory-runtime/src/sidecar/recall.ts": {
    "slice": "PR-4",
    "sliceOrder": 5
  },
  "packages/memory-runtime/src/sidecar/runtime/startup.ts": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/src/sidecar/server.ts": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/src/sidecar/settlement.ts": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/tests/sidecar/deletion-mirror.test.mjs": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/tests/sidecar/deletion-origin-v2.test.mjs": {
    "slice": "S0",
    "sliceOrder": 1
  },
  "packages/memory-runtime/tests/sidecar/deletion-outbox-ingest.test.mjs": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/tests/sidecar/deletion-performance.test.mjs": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/memory-runtime/tests/sidecar/extraction-batch-ledger.test.mjs": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "packages/opencode-plugin/extraction-spool.js": {
    "slice": "S3",
    "sliceOrder": 4
  },
  "packages/opencode-plugin/index.js": {
    "slice": "S3",
    "sliceOrder": 4
  },
  "src/core/GraphStore.ts": {
    "slice": "S1",
    "sliceOrder": 2
  },
  "src/mebular.ts": {
    "slice": "S1",
    "sliceOrder": 2
  },
  "src/memory/MemoryService.ts": {
    "slice": "S1",
    "sliceOrder": 2
  },
  "src/sync/apply.ts": {
    "slice": "S1",
    "sliceOrder": 2
  },
  "src/sync/syncmgr/SyncManager.ts": {
    "slice": "S1",
    "sliceOrder": 2
  },
  "tests/deletion-conformance/deletion-origin-v2-vectors.json": {
    "slice": "S0",
    "sliceOrder": 1
  },
  "tests/integration/w2-deletion/b1-w2-sidecar-e2e.test.mjs": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "tests/integration/w2-deletion/b1-w2-three-process-e2e.test.mjs": {
    "slice": "S3",
    "sliceOrder": 4
  },
  "tests/integration/w2-deletion/helpers/w2-cap-child.mjs": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "tests/integration/w2-deletion/helpers/w2-plugin-child.mjs": {
    "slice": "S3",
    "sliceOrder": 4
  },
  "tests/integration/w2-deletion/helpers/w2-sidecar-child.mjs": {
    "slice": "S2",
    "sliceOrder": 3
  },
  "tests/mcp/b1-sync-deletion-guard.test.mjs": {
    "slice": "S1",
    "sliceOrder": 2
  },
  "tests/mcp/capability-deletion-reliability.test.mjs": {
    "slice": "S1",
    "sliceOrder": 2
  },
  "tests/mcp/deletion-ledger-core.test.mjs": {
    "slice": "S0",
    "sliceOrder": 1
  },
  "tests/mcp/deletion-origin-v2-conformance.test.mjs": {
    "slice": "S0",
    "sliceOrder": 1
  },
  "tests/opencode-plugin/b1-extraction-runtime.test.mjs": {
    "slice": "S3",
    "sliceOrder": 4
  }
});
const PR4_TOUCHED_LEDGER_PATHS = Object.freeze([
  "packages/memory-runtime/src/sidecar/evidence/tokenizer.ts",
  "packages/memory-runtime/src/sidecar/recall.ts",
  "packages/memory-runtime/src/sidecar/server.ts",
  "packages/memory-runtime/src/sidecar/settlement.ts",
  "packages/memory-runtime/tests/sidecar/evidence-observability-metrics.test.mjs",
  "packages/memory-runtime/tests/sidecar/evidence-segmenter-port.test.mjs",
  "packages/memory-runtime/tests/sidecar/evidence-trust-score-matrix.test.mjs",
  "tests/integration/memory-extraction-b1/evidence-golden-48.test.mjs",
  "tests/integration/memory-extraction-b1/helpers/evidence-three-arm-harness.mjs",
  "tests/opencode-plugin/evidence-local-api-matrix.test.mjs"
]);
const POST_FREEZE_FORBIDDEN_10_PATHS = Object.freeze([
  "packages/memory-runtime/src/sidecar/atomic-json.ts",
  "packages/memory-runtime/src/sidecar/b1-release-gate.ts",
  "packages/memory-runtime/src/sidecar/model-tuple.ts",
  "packages/memory-runtime/src/sidecar/normalization.ts",
  "packages/memory-runtime/src/sidecar/provenance-attestation.ts",
  "packages/memory-runtime/src/sidecar/role-policy.ts",
  "packages/memory-runtime/src/sidecar/supersede-policy.ts",
  "packages/memory-runtime/src/sidecar/trust-score.ts",
  "tests/integration/memory-extraction-b1/b1-pr2-integration.test.mjs",
  "tests/mcp/memory-capability-ab.test.mjs"
]);
const POST_FREEZE_FORBIDDEN_K25_PATHS = Object.freeze([
  "packages/memory-runtime/src/sidecar/evidence/lexicon/blockers-core.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/decision-core.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/direction-classifier.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/engine-singleton.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/grammar-view-helpers.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/gray-core.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/gray-governance.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/hard-limits.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/hash-arena.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/index.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/integrity-credential.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/lexicon-view.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/lru-and-budget.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/pack-registry-loader.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/pack-validator.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/proposal-gate.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/proposal-store.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/rollout-state-machine.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/rules-core.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/seed-packs.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/self-learning-daemon.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/self-learning-proposer.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/step-budget.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/structure-core.ts",
  "packages/memory-runtime/src/sidecar/evidence/lexicon/tokenizer-core.ts"
]);
const POST_FREEZE_FORBIDDEN_443_JEST_PATHS = new Set([
  "packages/memory-runtime/tests/inference/detect.test.ts",
  "packages/memory-runtime/tests/inference/engine-assets.test.ts",
  "packages/memory-runtime/tests/inference/engine.test.ts",
  "packages/memory-runtime/tests/inference/gateway.test.ts",
  "packages/memory-runtime/tests/inference/manifest.test.ts",
  "packages/memory-runtime/tests/inference/store.test.ts",
  "packages/memory-runtime/tests/inference/url.test.ts",
  "packages/memory-runtime/tests/runtime/detail-types.test.ts",
  "packages/memory-runtime/tests/runtime/internal-filter.test.ts",
  "packages/memory-runtime/tests/runtime/local-store.test.ts",
  "packages/memory-runtime/tests/sidecar/acceptance-performance.test.ts",
  "packages/memory-runtime/tests/sidecar/acceptance-recall-quality.test.ts",
  "packages/memory-runtime/tests/sidecar/acceptance-security.test.ts",
  "packages/memory-runtime/tests/sidecar/b1-attestation.test.ts",
  "packages/memory-runtime/tests/sidecar/b1-evidence-role.test.ts",
  "packages/memory-runtime/tests/sidecar/b1-recall-projection.test.ts",
  "packages/memory-runtime/tests/sidecar/boundary.test.ts",
  "packages/memory-runtime/tests/sidecar/c2-surface-types.test.ts",
  "packages/memory-runtime/tests/sidecar/capability-client.test.ts",
  "packages/memory-runtime/tests/sidecar/config.test.ts",
  "packages/memory-runtime/tests/sidecar/context-deadline.test.ts",
  "packages/memory-runtime/tests/sidecar/diagnostic-log.test.ts",
  "packages/memory-runtime/tests/sidecar/discovery.test.ts",
  "packages/memory-runtime/tests/sidecar/effective-mode.test.ts",
  "packages/memory-runtime/tests/sidecar/engine-installer.test.ts",
  "packages/memory-runtime/tests/sidecar/evidence-datasheet.test.ts",
  "packages/memory-runtime/tests/sidecar/evidence-perf.test.ts",
  "packages/memory-runtime/tests/sidecar/evidence-properties.test.ts",
  "packages/memory-runtime/tests/sidecar/evidence-static-gate.test.ts",
  "packages/memory-runtime/tests/sidecar/evidence-u2-pack-registry-loader.test.ts",
  "packages/memory-runtime/tests/sidecar/evidence-u2-perf.test.ts",
  "packages/memory-runtime/tests/sidecar/evidence-u3-perf.test.ts",
  "packages/memory-runtime/tests/sidecar/evidence-u3-self-learning.test.ts",
  "packages/memory-runtime/tests/sidecar/evidence-u3-store-rollout-daemon.test.ts",
  "packages/memory-runtime/tests/sidecar/host-plan-http.test.ts",
  "packages/memory-runtime/tests/sidecar/host-plan.test.ts",
  "packages/memory-runtime/tests/sidecar/inference-engine.test.ts",
  "packages/memory-runtime/tests/sidecar/inference-http.test.ts",
  "packages/memory-runtime/tests/sidecar/inference.test.ts",
  "packages/memory-runtime/tests/sidecar/ingest-http.test.ts",
  "packages/memory-runtime/tests/sidecar/ingest.test.ts",
  "packages/memory-runtime/tests/sidecar/intervention-local-http.test.ts",
  "packages/memory-runtime/tests/sidecar/intervention-model-http.test.ts",
  "packages/memory-runtime/tests/sidecar/intervention-model.test.ts",
  "packages/memory-runtime/tests/sidecar/intervention-performance.test.ts",
  "packages/memory-runtime/tests/sidecar/intervention-prefetch.test.ts",
  "packages/memory-runtime/tests/sidecar/intervention-queue.test.ts",
  "packages/memory-runtime/tests/sidecar/intervention.test.ts",
  "packages/memory-runtime/tests/sidecar/local-layer.test.ts",
  "packages/memory-runtime/tests/sidecar/main.test.ts",
  "packages/memory-runtime/tests/sidecar/model-http.test.ts",
  "packages/memory-runtime/tests/sidecar/model-ingest.test.ts",
  "packages/memory-runtime/tests/sidecar/model-optional.test.ts",
  "packages/memory-runtime/tests/sidecar/model.test.ts",
  "packages/memory-runtime/tests/sidecar/objects-http.test.ts",
  "packages/memory-runtime/tests/sidecar/outbox-multiprocess.test.ts",
  "packages/memory-runtime/tests/sidecar/outbox-performance-regression.test.ts",
  "packages/memory-runtime/tests/sidecar/outbox-reintent-c2.test.ts",
  "packages/memory-runtime/tests/sidecar/outbox-reintent.test.ts",
  "packages/memory-runtime/tests/sidecar/outbox-replayer.test.ts",
  "packages/memory-runtime/tests/sidecar/outbox-rotation.test.ts",
  "packages/memory-runtime/tests/sidecar/outbox-sigkill-matrix.test.ts",
  "packages/memory-runtime/tests/sidecar/outcome-binding.test.ts",
  "packages/memory-runtime/tests/sidecar/policy-store.test.ts",
  "packages/memory-runtime/tests/sidecar/recall-http.test.ts",
  "packages/memory-runtime/tests/sidecar/recall.test.ts",
  "packages/memory-runtime/tests/sidecar/replay-permanent.test.ts",
  "packages/memory-runtime/tests/sidecar/runtime-startup-order.test.ts",
  "packages/memory-runtime/tests/sidecar/server.test.ts",
  "packages/memory-runtime/tests/sidecar/start-lock.test.ts",
  "packages/memory-runtime/tests/sidecar/token.test.ts",
  "tests/acceptance/memory-runtime-offline.test.mjs",
  "tests/acceptance/memory-runtime-sync.test.mjs",
  "tests/acceptance/w1a-lexical-score-e2e.test.mjs",
  "tests/acceptance/w1b-provenance-merge-e2e.test.mjs",
  "tests/acceptance/w1c-wiring-harness.test.mjs",
  "tests/acceptance/w1d-single-domain-acceptance.test.mjs",
  "tests/architecture/boundaries.test.mjs",
  "tests/architecture/c2-modularity.test.mjs",
  "tests/architecture/effective-mode-parity.test.mjs",
  "tests/architecture/memory-capability-parity.test.mjs",
  "tests/architecture/task-surface-parity.test.mjs",
  "tests/console/assistant-unsupported.test.mjs",
  "tests/console/csrf-recovery.test.mjs",
  "tests/console/deep-link.test.mjs",
  "tests/console/first-run-disclosure.test.mjs",
  "tests/console/host.test.mjs",
  "tests/console/i18n-cjk-fallbacks.test.mjs",
  "tests/console/i18n-first-paint.test.mjs",
  "tests/console/i18n.test.mjs",
  "tests/console/invite-panel.test.mjs",
  "tests/console/mobile.test.mjs",
  "tests/console/namespace-create.test.mjs",
  "tests/console/repair-row.test.mjs",
  "tests/console/runtime-ui.test.mjs",
  "tests/console/settings-copy.test.mjs",
  "tests/console/settings-layout.test.mjs",
  "tests/console/settings-meta.test.mjs",
  "tests/console/shell-polish.test.mjs",
  "tests/console/star-map-scene.test.mjs",
  "tests/console/starfield-pause.test.mjs",
  "tests/core/namespace.test.ts",
  "tests/core/stateHash.test.ts",
  "tests/crypto/KeyProtector.test.ts",
  "tests/desktop/adapter-repair.test.mjs",
  "tests/desktop/cloud-health-real.test.mjs",
  "tests/desktop/clouds.test.mjs",
  "tests/desktop/console-nav.test.mjs",
  "tests/desktop/csrf-real-serve.test.mjs",
  "tests/desktop/d-electron-gate.test.mjs",
  "tests/desktop/daemon.test.mjs",
  "tests/desktop/i18n.test.mjs",
  "tests/desktop/invite-http.test.mjs",
  "tests/desktop/lifecycle.test.mjs",
  "tests/desktop/mobile.test.mjs",
  "tests/desktop/release-packaging.test.mjs",
  "tests/desktop/runtime-updates.test.mjs",
  "tests/desktop/wizard-ux.test.mjs",
  "tests/desktop/wizard.test.mjs",
  "tests/dsh/client-contract.test.mjs",
  "tests/dsh/client-status.test.mjs",
  "tests/dsh/host.test.mjs",
  "tests/dsh/manifest.test.mjs",
  "tests/dsh/mcp-bridge.test.mjs",
  "tests/dsh/memory-runtime-e2e.test.mjs",
  "tests/dsh/memory-runtime.test.mjs",
  "tests/dsh/runtime-install.test.mjs",
  "tests/dsh/runtime-update.test.mjs",
  "tests/eventlog/EventLog.test.ts",
  "tests/exchange/adapter.test.ts",
  "tests/exchange/cmf-namespace.test.ts",
  "tests/exchange/cmf-roundtrip.test.ts",
  "tests/exchange/cmf.test.ts",
  "tests/exchange/four-end-interop.test.ts",
  "tests/exchange/hermes-json-memo.test.ts",
  "tests/exchange/import-keys.test.ts",
  "tests/exchange/log-journal-adapter.test.ts",
  "tests/exchange/obsidian-adapter.test.ts",
  "tests/exchange/three-end-interop.test.ts",
  "tests/export-surface.test.ts",
  "tests/fleet/acceptance-conditions.test.mjs",
  "tests/fleet/agentdir.test.ts",
  "tests/fleet/agents.test.ts",
  "tests/fleet/boundary.test.ts",
  "tests/fleet/capability-cards-sse.test.mjs",
  "tests/fleet/capability-cards-sync.test.ts",
  "tests/fleet/capability-cards.test.ts",
  "tests/fleet/collab-e2e.test.ts",
  "tests/fleet/collab-fixtures.test.ts",
  "tests/fleet/collab-invariants.test.ts",
  "tests/fleet/collab.test.ts",
  "tests/fleet/controller-grant.test.ts",
  "tests/fleet/daemon-fixture.test.ts",
  "tests/fleet/daemon-store.test.ts",
  "tests/fleet/dag-e2e.test.ts",
  "tests/fleet/events.test.ts",
  "tests/fleet/executor-contract.test.ts",
  "tests/fleet/fairness.test.ts",
  "tests/fleet/join-daemon.test.ts",
  "tests/fleet/join-helper.test.ts",
  "tests/fleet/join-mr.test.ts",
  "tests/fleet/join-token-security.test.ts",
  "tests/fleet/jointoken.test.ts",
  "tests/fleet/memory-sync.test.ts",
  "tests/fleet/message-store.test.ts",
  "tests/fleet/model.test.ts",
  "tests/fleet/onboard.test.ts",
  "tests/fleet/openchamber-runner.test.ts",
  "tests/fleet/p6-hardening.test.ts",
  "tests/fleet/p6-store-coverage.test.ts",
  "tests/fleet/p7-blockers.test.ts",
  "tests/fleet/plan-runtime.test.ts",
  "tests/fleet/plan-validator.test.ts",
  "tests/fleet/platform-adapters.test.ts",
  "tests/fleet/protocol-fixtures.test.ts",
  "tests/fleet/protocol-invariants.test.ts",
  "tests/fleet/qr.test.ts",
  "tests/fleet/quickstart-flow.test.ts",
  "tests/fleet/quickstart.test.ts",
  "tests/fleet/quota.test.ts",
  "tests/fleet/readiness.test.ts",
  "tests/fleet/role-cards.test.ts",
  "tests/fleet/role-routing.test.ts",
  "tests/fleet/routing-e2e.test.ts",
  "tests/fleet/routing-materializer.test.ts",
  "tests/fleet/routing.test.ts",
  "tests/fleet/runtime.test.ts",
  "tests/fleet/security-coverage.test.ts",
  "tests/fleet/security.test.ts",
  "tests/fleet/spool-store.test.ts",
  "tests/fleet/subscription.test.ts",
  "tests/fleet/surface-live-context.test.ts",
  "tests/fleet/surface.test.ts",
  "tests/fleet/task-admission.test.ts",
  "tests/fleet/task-tree.test.ts",
  "tests/fleet/worker-republish.test.ts",
  "tests/hermes/HermesMemoryProvider.test.ts",
  "tests/hermes/import.test.ts",
  "tests/hermes/namespace-provider.test.ts",
  "tests/hermes/retrieve-vector-types.test.ts",
  "tests/integration/GraphStore.integration.test.ts",
  "tests/integration/GraphSync.integration.test.ts",
  "tests/integration/HermesDay.integration.test.ts",
  "tests/integration/P2PNetwork.integration.test.ts",
  "tests/integration/keying-convergence.test.ts",
  "tests/integration/memory-extraction-b1/b1-pr2-integration.test.mjs",
  "tests/integration/memory-extraction-b1/sidecar-b1-contract.test.mjs",
  "tests/integration/memory-extraction-b1/verify-runner.test.mjs",
  "tests/integration/model-bench/intervention-coverage-report.test.mjs",
  "tests/integration/model-bench/rule-coverage-w05c.test.ts",
  "tests/integration/model-bench/rule-coverage.test.ts",
  "tests/integration/model-smoke/real-model-smoke.test.ts",
  "tests/mcp/adapter-cli.test.mjs",
  "tests/mcp/adapter-dsh.test.mjs",
  "tests/mcp/adapter-health.test.mjs",
  "tests/mcp/adapter-hermes.test.mjs",
  "tests/mcp/adapter-provision.test.mjs",
  "tests/mcp/admin-devices-self-online.test.mjs",
  "tests/mcp/admin-internal-filter.test.mjs",
  "tests/mcp/admin-internal-scope.test.mjs",
  "tests/mcp/admin-memory-read-surface.test.mjs",
  "tests/mcp/asset-roots.test.mjs",
  "tests/mcp/assistants-async-writer.test.mjs",
  "tests/mcp/assistants-async.test.mjs",
  "tests/mcp/assistants-http-entry.test.mjs",
  "tests/mcp/assistants-userhome.test.mjs",
  "tests/mcp/assistants-yaml-readback.test.mjs",
  "tests/mcp/assistants.test.mjs",
  "tests/mcp/c23-admission-preempt.test.mjs",
  "tests/mcp/c23-config-http.test.mjs",
  "tests/mcp/c23-fact-contract.test.mjs",
  "tests/mcp/c23-phase-j.test.mjs",
  "tests/mcp/c23-phase-s.test.mjs",
  "tests/mcp/c23-planner-core.test.mjs",
  "tests/mcp/c23-planner-runtime.test.mjs",
  "tests/mcp/c23-quiesce.test.mjs",
  "tests/mcp/c23-review-fact.test.mjs",
  "tests/mcp/c23-review-runtime.test.mjs",
  "tests/mcp/c23-supervisor.test.mjs",
  "tests/mcp/capability-barrier-http.test.mjs",
  "tests/mcp/capability-cards-daemon.test.mjs",
  "tests/mcp/cli-init.test.mjs",
  "tests/mcp/clients.test.mjs",
  "tests/mcp/clouds-api.test.mjs",
  "tests/mcp/config-apply-lock.test.mjs",
  "tests/mcp/config-apply-recovery.test.mjs",
  "tests/mcp/config-apply-startup.test.mjs",
  "tests/mcp/config-schema-memory-runtime.test.mjs",
  "tests/mcp/console-embed.test.mjs",
  "tests/mcp/controller-grant.test.mjs",
  "tests/mcp/detail-maintenance.test.mjs",
  "tests/mcp/fact-cardinality.test.mjs",
  "tests/mcp/fact-index.test.mjs",
  "tests/mcp/fact-reconcile-job.test.mjs",
  "tests/mcp/facts-resolve.test.mjs",
  "tests/mcp/first-run-flow.test.mjs",
  "tests/mcp/first-run.test.mjs",
  "tests/mcp/fleet-events-sse.test.mjs",
  "tests/mcp/fleet-events.test.mjs",
  "tests/mcp/fleet-plans-daemon.test.mjs",
  "tests/mcp/home-identity.test.mjs",
  "tests/mcp/identity-contract.test.mjs",
  "tests/mcp/inference-api.test.mjs",
  "tests/mcp/inference-cli.test.mjs",
  "tests/mcp/memory-capability-ab.test.mjs",
  "tests/mcp/memory-capability-b1-provenance.test.mjs",
  "tests/mcp/memory-capability-canonical-entity-batch-scale.test.mjs",
  "tests/mcp/memory-capability-canonical-entity-batch.test.mjs",
  "tests/mcp/memory-capability-canonical-entity.test.mjs",
  "tests/mcp/memory-capability-detail.test.mjs",
  "tests/mcp/memory-capability-http.test.mjs",
  "tests/mcp/memory-capability-l1-reason.test.mjs",
  "tests/mcp/memory-capability-retire.test.mjs",
  "tests/mcp/memory-capability-security.test.mjs",
  "tests/mcp/memory-capability-token.test.mjs",
  "tests/mcp/memory-capability-write.test.mjs",
  "tests/mcp/memory-runtime-admin-proxy.test.mjs",
  "tests/mcp/memory-runtime-cli.test.mjs",
  "tests/mcp/memory-runtime-effective.test.mjs",
  "tests/mcp/memory-runtime-serve.test.mjs",
  "tests/mcp/memory-runtime-supervisor.test.mjs",
  "tests/mcp/openchamber-coexistence.test.mjs",
  "tests/mcp/outbox-surface.test.mjs",
  "tests/mcp/p6-regression.test.mjs",
  "tests/mcp/profiles.test.mjs",
  "tests/mcp/provision-lifecycle.test.mjs",
  "tests/mcp/provision-mcp.test.mjs",
  "tests/mcp/reconcile-barrier.test.mjs",
  "tests/mcp/reconcile-e2e.test.mjs",
  "tests/mcp/reconcile-fact-e2e.test.mjs",
  "tests/mcp/reconcile-jobs.test.mjs",
  "tests/mcp/reconcile-maintenance.test.mjs",
  "tests/mcp/reconcile-proof-crash.test.mjs",
  "tests/mcp/reconcile-proof-maintenance.test.mjs",
  "tests/mcp/reconcile-proof-protocol.test.mjs",
  "tests/mcp/reconcile-review-fixes.test.mjs",
  "tests/mcp/reconcile-review-round2.test.mjs",
  "tests/mcp/reconcile-review-round3.test.mjs",
  "tests/mcp/reconcile-review-round4.test.mjs",
  "tests/mcp/reconcile-review-round5.test.mjs",
  "tests/mcp/reconcile-review-round6.test.mjs",
  "tests/mcp/reconcile-review-round7.test.mjs",
  "tests/mcp/reconcile-sidecar-gate.test.mjs",
  "tests/mcp/reconcile-supervisor.test.mjs",
  "tests/mcp/reconcile-terminal-archive.test.mjs",
  "tests/mcp/repair-api.test.mjs",
  "tests/mcp/role-cards-daemon.test.mjs",
  "tests/mcp/runtime-cli.test.mjs",
  "tests/mcp/runtime-current.test.mjs",
  "tests/mcp/runtime-file.test.mjs",
  "tests/mcp/runtime-installer-cli.test.mjs",
  "tests/mcp/runtime-installer.test.mjs",
  "tests/mcp/runtime-providers.test.mjs",
  "tests/mcp/runtime-service.test.mjs",
  "tests/mcp/runtime-supervisor.test.mjs",
  "tests/mcp/runtime-update-cli.test.mjs",
  "tests/mcp/runtime-update.test.mjs",
  "tests/mcp/runtime-upgrade-cli.test.mjs",
  "tests/mcp/runtime-upgrade-lock.test.mjs",
  "tests/mcp/runtime-upgrade.test.mjs",
  "tests/mcp/security-gate.test.mjs",
  "tests/mcp/serve-help.test.mjs",
  "tests/mcp/service-build-sha.test.mjs",
  "tests/mcp/service-control.test.mjs",
  "tests/mcp/service-loader.test.mjs",
  "tests/mcp/service-status-cache.test.mjs",
  "tests/mcp/shutdown.test.mjs",
  "tests/mcp/skill-autowire-deploy.test.mjs",
  "tests/mcp/skill-install-fallback.test.mjs",
  "tests/mcp/skill-manifest-security.test.mjs",
  "tests/mcp/skill-targets.test.mjs",
  "tests/mcp/skills-ensure.test.mjs",
  "tests/mcp/task-tools-live-app.test.mjs",
  "tests/mcp/tool-surface-instructions.test.mjs",
  "tests/mcp/windows-runtime-service.test.mjs",
  "tests/mcp/windows-service-status.test.mjs",
  "tests/mebular/IdentityFileEncryption.test.ts",
  "tests/mebular/Mebular.test.ts",
  "tests/mebular/cloud-device-names-sync.test.ts",
  "tests/mebular/display-names.test.ts",
  "tests/memory/MemoryService.test.ts",
  "tests/memory/MemoryStore.test.ts",
  "tests/memory/conflict-projection.test.ts",
  "tests/memory/detail.test.ts",
  "tests/memory/embedding-edge.test.ts",
  "tests/memory/entity-filter.test.ts",
  "tests/memory/fusion.test.ts",
  "tests/memory/graph-retrieval.test.ts",
  "tests/memory/lexical-integration.test.ts",
  "tests/memory/lexical.test.ts",
  "tests/memory/lifecycle.test.ts",
  "tests/memory/memory-consistency.test.ts",
  "tests/memory/namespace-isolation.test.ts",
  "tests/memory/p1b2-lifecycle-closure.test.ts",
  "tests/memory/recall.test.ts",
  "tests/memory/retrieval-quality/ablation.test.ts",
  "tests/memory/retrieval-quality/retrieval-quality.test.ts",
  "tests/memory/semantic.test.ts",
  "tests/memory/vector-scope.test.ts",
  "tests/memory/visibility.test.ts",
  "tests/memory/write-lifecycle.test.ts",
  "tests/opencode-plugin/b1-extraction-mode.test.mjs",
  "tests/opencode-plugin/b1-extraction-spool.test.mjs",
  "tests/opencode-plugin/b1-generation-coordinator.test.mjs",
  "tests/opencode-plugin/b1-redaction.test.mjs",
  "tests/opencode-plugin/fleet-runner.test.mjs",
  "tests/opencode-plugin/persisted-surface.test.mjs",
  "tests/opencode-plugin/plugin.test.mjs",
  "tests/p2p/AuthenticationHandshake.test.ts",
  "tests/p2p/ConnectionManager.test.ts",
  "tests/p2p/DeviceDiscovery.test.ts",
  "tests/p2p/Libp2pProvider.test.ts",
  "tests/p2p/NATTraversal.test.ts",
  "tests/p2p/SecureChannel.test.ts",
  "tests/p2p/boot-robustness.test.ts",
  "tests/p2p/connection-dial-policy.test.ts",
  "tests/p2p/connection-heartbeat.test.ts",
  "tests/p2p/discovery-multiaddr.test.ts",
  "tests/p2p/endpoint-book.test.ts",
  "tests/p2p/handshake-branches.test.ts",
  "tests/p2p/in-memory-transport.test.ts",
  "tests/p2p/keying-canonicalization.test.ts",
  "tests/p2p/lan-discovery.test.ts",
  "tests/p2p/mebular-relay-unlimited.test.ts",
  "tests/p2p/nat-holepunching.test.ts",
  "tests/p2p/net-endpoints-broadcast.test.ts",
  "tests/p2p/relay-internalization.test.ts",
  "tests/p2p/relay-policy.test.ts",
  "tests/p2p/relay-role.test.ts",
  "tests/release/branches.test.mjs",
  "tests/release/capability-perf-harness.test.mjs",
  "tests/release/version-ssot.test.mjs",
  "tests/release/visibility.test.mjs",
  "tests/service/service.test.ts",
  "tests/service/windows-service.test.ts",
  "tests/service/windows-spawn-options.test.mjs",
  "tests/storage/JsonFileStorage.test.ts",
  "tests/storage/MemoryStorage.test.ts",
  "tests/storage/ab-core.test.ts",
  "tests/storage/ab-integration.test.ts",
  "tests/storage/ab-multiprocess.test.ts",
  "tests/storage/ab-persistence.test.ts",
  "tests/storage/adapters.test.ts",
  "tests/storage/at-rest-encryption.test.ts",
  "tests/storage/memory-storage-filters.test.ts",
  "tests/storage/sqlite-at-rest.test.ts",
  "tests/storage/sqlite-namespace-index.test.ts",
  "tests/storage/sqlite-provider.test.ts",
  "tests/sync/SyncManager.test.ts",
  "tests/sync/TrustChain.test.ts",
  "tests/sync/anti-entropy.test.ts",
  "tests/sync/apply-edges.test.ts",
  "tests/sync/apply.test.ts",
  "tests/sync/cert-chain.test.ts",
  "tests/sync/cloud-device-names.test.ts",
  "tests/sync/convergence-fingerprints.test.ts",
  "tests/sync/convergence-monitor.test.ts",
  "tests/sync/device-restore.test.ts",
  "tests/sync/display-name-parity.test.mjs",
  "tests/sync/drop-counters.test.ts",
  "tests/sync/event-trust-revocation.test.ts",
  "tests/sync/fault-injection.test.ts",
  "tests/sync/handoff.test.ts",
  "tests/sync/namespace-config-wiring.test.ts",
  "tests/sync/namespace-declare.test.ts",
  "tests/sync/namespace-selective-sync.test.ts",
  "tests/sync/namespace-watermarks.test.ts",
  "tests/sync/net-endpoints.test.ts",
  "tests/sync/peer-frames.test.ts",
  "tests/sync/policy-invariants.test.ts",
  "tests/sync/push-on-write.test.ts",
  "tests/sync/rejoin.test.ts",
  "tests/sync/retention-constraint.test.ts",
  "tests/sync/security-tier.test.ts",
  "tests/sync/session-queue-isolation.test.ts",
  "tests/sync/snapshot-sync.test.ts",
  "tests/sync/subscription-autonomy.test.ts",
  "tests/sync/subscription-fuzz.test.ts",
  "tests/sync/subscription-policy.test.ts",
  "tests/sync/sync-state-persistence.test.ts",
  "tests/sync/wan-hardening.test.ts",
  "tests/wan/mcp-cross.test.mjs",
  "tests/wan/preflight.test.mjs"
]);

function pfIsPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function pfUtf8Compare(a, b) {
  return Buffer.compare(Buffer.from(String(a), 'utf8'), Buffer.from(String(b), 'utf8'));
}
function pfHex64(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}
function pfValidLedgerPath(p) {
  if (typeof p !== 'string' || p.length < 1 || p.length > 240) return false;
  if (!/^[A-Za-z0-9_./-]+$/.test(p)) return false;
  if (p.startsWith('/') || p.startsWith('./') || p.startsWith('.') || p.startsWith(' ') || p.endsWith('.') || p.endsWith(' ')) return false;
  if (p.includes('\\') || p.includes('//')) return false;
  const segments = p.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..' || seg.startsWith(' ') || seg.endsWith(' '))) return false;
  return true;
}
function pfIsForbiddenPath(p) {
  if (POST_FREEZE_FORBIDDEN_10_PATHS.includes(p)) return true;
  if (POST_FREEZE_FORBIDDEN_K25_PATHS.includes(p)) return true;
  if (POST_FREEZE_FORBIDDEN_443_JEST_PATHS.has(p)) return true;
  if (p === 'package.json' || p === 'package-lock.json' || p === 'packages/memory-runtime/package.json' || p === '.github/workflows/ci.yml') return true;
  if (p === 'packages/opencode-plugin/extraction-mode.js') return true;
  if (p.startsWith('scripts/evidence/') || p.startsWith('tests/fixtures/') || p.startsWith('docs/design/0.4.0-unified-lexicon/')) return true;
  return false;
}
function pfSetEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}
function pfKeysExact(obj, expectedKeys) {
  const keys = Object.keys(obj).sort(pfUtf8Compare);
  const expected = [...expectedKeys].sort(pfUtf8Compare);
  return keys.length === expected.length && keys.every((k, i) => k === expected[i]);
}
function pfSliceEnum(value) {
  return value === 'S0' || value === 'S1' || value === 'S2' || value === 'S3' || value === 'PR-4';
}
function pfValidateLedgerStructure(ledger) {
  if (!pfIsPlainObject(ledger)) fail('POST_FREEZE_LEDGER_SCHEMA_INVALID:root-not-object');
  if (!pfKeysExact(ledger, ['schemaVersion', 'frozenRuntimeCommitSha', 'frozenRuntimeTreeSha', 'frozenModuleManifestFileSha256', 'highestApprovedSliceOrder', 'modifiedFiles', 'addedNonTsFiles'])) {
    fail('POST_FREEZE_LEDGER_SCHEMA_INVALID:top-keys');
  }
  if (ledger.schemaVersion !== 'post-freeze-content-resign-ledger-v1'
    || ledger.frozenRuntimeCommitSha !== FROZEN_RUNTIME_COMMIT_SHA
    || ledger.frozenRuntimeTreeSha !== FROZEN_RUNTIME_TREE_SHA
    || ledger.frozenModuleManifestFileSha256 !== FROZEN_LAYOUT_MANIFEST_SHA256) {
    fail('POST_FREEZE_LEDGER_SCHEMA_INVALID:const-fields');
  }
  if (typeof ledger.highestApprovedSliceOrder !== 'number' || !Number.isSafeInteger(ledger.highestApprovedSliceOrder)
    || ledger.highestApprovedSliceOrder < 1 || ledger.highestApprovedSliceOrder > 5) {
    fail('POST_FREEZE_LEDGER_SCHEMA_INVALID:highest-order');
  }
  if (!Array.isArray(ledger.modifiedFiles) || !Array.isArray(ledger.addedNonTsFiles)) {
    fail('POST_FREEZE_LEDGER_SCHEMA_INVALID:arrays');
  }
  for (const entry of ledger.modifiedFiles) {
    if (!pfIsPlainObject(entry) || !pfKeysExact(entry, ['path', 'baseSha256AtFrozenRuntime', 'approvedSha256', 'slice', 'sliceOrder', 'scopeKind'])) {
      fail('POST_FREEZE_LEDGER_SCHEMA_INVALID:modified-keys');
    }
    if (!pfValidLedgerPath(entry.path)) fail(`POST_FREEZE_LEDGER_PATH_INVALID:${String(entry.path)}`);
    if (!pfHex64(entry.baseSha256AtFrozenRuntime) || !pfHex64(entry.approvedSha256)) fail('POST_FREEZE_LEDGER_SCHEMA_INVALID:modified-sha');
    if (!pfSliceEnum(entry.slice)) fail('POST_FREEZE_LEDGER_SCHEMA_INVALID:slice');
    if (typeof entry.sliceOrder !== 'number' || !Number.isSafeInteger(entry.sliceOrder) || entry.sliceOrder < 1 || entry.sliceOrder > 5) fail('POST_FREEZE_LEDGER_SCHEMA_INVALID:sliceOrder');
    if (!POST_FREEZE_SCOPE_KINDS.includes(entry.scopeKind)) fail('POST_FREEZE_LEDGER_SCHEMA_INVALID:scopeKind');
  }
  for (const entry of ledger.addedNonTsFiles) {
    if (!pfIsPlainObject(entry) || !pfKeysExact(entry, ['path', 'sha256', 'slice', 'sliceOrder'])) {
      fail('POST_FREEZE_LEDGER_SCHEMA_INVALID:added-keys');
    }
    if (!pfValidLedgerPath(entry.path)) fail(`POST_FREEZE_LEDGER_PATH_INVALID:${String(entry.path)}`);
    if (!pfHex64(entry.sha256)) fail('POST_FREEZE_LEDGER_SCHEMA_INVALID:added-sha');
    if (!pfSliceEnum(entry.slice)) fail('POST_FREEZE_LEDGER_SCHEMA_INVALID:slice');
    if (typeof entry.sliceOrder !== 'number' || !Number.isSafeInteger(entry.sliceOrder) || entry.sliceOrder < 1 || entry.sliceOrder > 5) fail('POST_FREEZE_LEDGER_SCHEMA_INVALID:sliceOrder');
  }
}
function pfCheckOrderingAndUniqueness(ledger) {
  const modifiedPaths = ledger.modifiedFiles.map((e) => e.path);
  const addedPaths = ledger.addedNonTsFiles.map((e) => e.path);
  for (const [label, paths] of [['modifiedFiles', modifiedPaths], ['addedNonTsFiles', addedPaths]]) {
    if (new Set(paths).size !== paths.length) fail(`POST_FREEZE_LEDGER_DUPLICATE_PATH:${label}`);
    for (let i = 1; i < paths.length; i += 1) {
      const cmp = pfUtf8Compare(paths[i - 1], paths[i]);
      if (cmp === 0) fail(`POST_FREEZE_LEDGER_DUPLICATE_PATH:${label}:${paths[i]}`);
      if (cmp > 0) fail(`POST_FREEZE_LEDGER_UNSORTED:${label}:${paths[i]}`);
    }
  }
  const modifiedSet = new Set(modifiedPaths);
  for (const p of addedPaths) if (modifiedSet.has(p)) fail(`POST_FREEZE_LEDGER_DUPLICATE_PATH:cross-array:${p}`);
  for (const p of [...modifiedPaths, ...addedPaths]) {
    if (pfIsForbiddenPath(p)) fail(`POST_FREEZE_LEDGER_FORBIDDEN_PATH:${p}`);
  }
  for (const entry of ledger.addedNonTsFiles) {
    if (/\.(ts|tsx|mts|cts|d\.ts)$/i.test(entry.path)) fail(`POST_FREEZE_LEDGER_ADDED_SUFFIX_INVALID:${entry.path}`);
  }
}
function pfValidateLedgerSliceAndScope(ledger) {
  for (const entry of ledger.modifiedFiles) {
    const allowed = scopeKindAllowedPaths[entry.scopeKind];
    if (!Array.isArray(allowed) || !allowed.includes(entry.path) || scopeKindByPath[entry.path] !== entry.scopeKind) {
      fail(`POST_FREEZE_LEDGER_SCOPE_KIND_MISMATCH:${entry.path}`);
    }
    if (baseSha256AtFrozenRuntimeByModifiedPath[entry.path] !== entry.baseSha256AtFrozenRuntime) {
      fail(`POST_FREEZE_LEDGER_BASE_SHA_MISMATCH:${entry.path}`);
    }
    if (entry.approvedSha256 === entry.baseSha256AtFrozenRuntime) {
      fail(`POST_FREEZE_LEDGER_APPROVED_SHA_MISMATCH:${entry.path}`);
    }
  }
  for (const entry of ledger.addedNonTsFiles) {
    if (/\.(ts|tsx|mts|cts|d\.ts)$/i.test(entry.path)) fail(`POST_FREEZE_LEDGER_ADDED_SUFFIX_INVALID:${entry.path}`);
    if (!addedNonTsAllowedPaths.includes(entry.path)) fail(`POST_FREEZE_LEDGER_ADDED_UNKNOWN_PATH:${entry.path}`);
  }
  if (PR4_TOUCHED_LEDGER_PATHS.length > 1) {
    for (let i = 1; i < PR4_TOUCHED_LEDGER_PATHS.length; i += 1) {
      if (pfUtf8Compare(PR4_TOUCHED_LEDGER_PATHS[i - 1], PR4_TOUCHED_LEDGER_PATHS[i]) >= 0) fail('POST_FREEZE_LEDGER_SLICE_MISMATCH:pr4-touched-order');
    }
  }
  const allEntries = [...ledger.modifiedFiles, ...ledger.addedNonTsFiles];
  const allPaths = new Set(allEntries.map((e) => e.path));
  const highest = ledger.highestApprovedSliceOrder;
  for (const entry of allEntries) {
    if (entry.sliceOrder > highest) fail(`POST_FREEZE_LEDGER_SLICE_MISMATCH:order-exceeds-highest:${entry.path}`);
  }
  if (highest <= 4) {
    
    if (PR4_TOUCHED_LEDGER_PATHS.length !== 0) fail('POST_FREEZE_LEDGER_SLICE_MISMATCH:pr4-touched-must-be-empty');
    for (const entry of allEntries) {
      if (entry.slice === 'PR-4') fail(`POST_FREEZE_LEDGER_SLICE_MISMATCH:pr4-label-in-w2:${entry.path}`);
      const mapped = sliceAndOrderByLedgerPath[entry.path];
      if (!mapped || entry.slice !== mapped.slice || entry.sliceOrder !== mapped.sliceOrder) {
        fail(`POST_FREEZE_LEDGER_SLICE_MISMATCH:table:${entry.path}`);
      }
    }
  } else {
    
    const touched = new Set(PR4_TOUCHED_LEDGER_PATHS);
    for (const p of touched) if (!allPaths.has(p)) fail(`POST_FREEZE_LEDGER_SLICE_MISMATCH:pr4-touched-missing-entry:${p}`);
    for (const entry of allEntries) {
      if (touched.has(entry.path)) {
        if (entry.slice !== 'PR-4' || entry.sliceOrder !== 5) fail(`POST_FREEZE_LEDGER_SLICE_MISMATCH:pr4-touched-label:${entry.path}`);
      } else {
        const mapped = sliceAndOrderByLedgerPath[entry.path];
        if (!mapped || entry.slice !== mapped.slice || entry.sliceOrder !== mapped.sliceOrder) {
          fail(`POST_FREEZE_LEDGER_SLICE_MISMATCH:table:${entry.path}`);
        }
      }
    }
  }
}
function pfValidateLedgerDiskIdentity(ledger) {
  const candMod = Object.keys(baseSha256AtFrozenRuntimeByModifiedPath);
  for (const p of candMod) {
    if (!fs.existsSync(path.join(ROOT, p))) fail(`POST_FREEZE_LEDGER_MOD_CANDIDATE_DELETED:${p}`);
  }
  const actualDeviating = new Set(candMod.filter((p) => sha256File(p) !== baseSha256AtFrozenRuntimeByModifiedPath[p]));
  const ledgerModifiedSet = new Set(ledger.modifiedFiles.map((e) => e.path));
  if (!pfSetEqual(ledgerModifiedSet, actualDeviating)) fail('POST_FREEZE_LEDGER_MOD_IDENTITY_MISMATCH');
  for (const entry of ledger.modifiedFiles) {
    const abs = path.join(ROOT, entry.path);
    if (!fs.existsSync(abs)) fail(`POST_FREEZE_LEDGER_APPROVED_SHA_MISMATCH:missing:${entry.path}`);
    const actual = sha256File(abs);
    if (actual !== entry.approvedSha256) fail(`POST_FREEZE_LEDGER_APPROVED_SHA_MISMATCH:${entry.path}`);
    if (entry.approvedSha256 === entry.baseSha256AtFrozenRuntime) fail(`POST_FREEZE_LEDGER_APPROVED_SHA_MISMATCH:equal-base:${entry.path}`);
  }
  if (gitRefExists('74d09bc7917e5aa86a1c01aae56782c8f65e1791')) {
    for (const p of candMod) {
      const blobSha = sha256Buf(gitShow('74d09bc7917e5aa86a1c01aae56782c8f65e1791', p));
      if (blobSha !== baseSha256AtFrozenRuntimeByModifiedPath[p]) fail(`POST_FREEZE_LEDGER_BASE_SHA_HISTORY_MISMATCH:${p}`);
    }
  }
  const dueAdded = new Set(addedNonTsAllowedPaths.filter((p) => addedSliceOrderByPath[p] <= ledger.highestApprovedSliceOrder));
  const diskAdded = new Set(addedNonTsAllowedPaths.filter((p) => fs.existsSync(path.join(ROOT, p))));
  const ledgerAddedSet = new Set(ledger.addedNonTsFiles.map((e) => e.path));
  for (const p of ledgerAddedSet) {
    if (!dueAdded.has(p)) fail(`POST_FREEZE_LEDGER_ADDED_IDENTITY_MISMATCH:not-due:${p}`);
  }
  for (const p of dueAdded) {
    if (!ledgerAddedSet.has(p)) fail(`POST_FREEZE_LEDGER_ADDED_IDENTITY_MISMATCH:required-added-missing:${p}`);
    if (!diskAdded.has(p)) fail(`POST_FREEZE_LEDGER_ADDED_IDENTITY_MISMATCH:required-added-missing-on-disk:${p}`);
  }
  for (const p of diskAdded) {
    if (!dueAdded.has(p) || !ledgerAddedSet.has(p)) fail(`POST_FREEZE_LEDGER_ADDED_IDENTITY_MISMATCH:future-or-extra-on-disk:${p}`);
  }
  for (const entry of ledger.addedNonTsFiles) {
    const abs = path.join(ROOT, entry.path);
    if (!fs.existsSync(abs)) fail(`POST_FREEZE_LEDGER_ADDED_IDENTITY_MISMATCH:missing:${entry.path}`);
    const actual = sha256File(abs);
    if (actual !== entry.sha256) fail(`POST_FREEZE_LEDGER_ADDED_SHA_MISMATCH:${entry.path}`);
  }
}
function loadAndValidatePostFreezeLedger() {
  const abs = path.join(ROOT, POST_FREEZE_LEDGER_REL);
  if (!fs.existsSync(abs)) fail('POST_FREEZE_LEDGER_MISSING');
  const bytes = fs.readFileSync(abs);
  const fileSha = sha256File(abs);
  if (fileSha !== POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256) {
    fail(`POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256_MISMATCH: expected=${POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256} actual=${fileSha}`);
  }
  let ledger;
  try {
    ledger = JSON.parse(bytes.toString('utf8'));
  } catch (e) {
    fail(`POST_FREEZE_LEDGER_INVALID_JSON:${String(e?.message ?? e)}`);
  }
  pfValidateLedgerStructure(ledger);
  
  pfCheckOrderingAndUniqueness(ledger);
  pfValidateLedgerSliceAndScope(ledger);
  pfValidateLedgerDiskIdentity(ledger);
  const modifiedMap = new Map(ledger.modifiedFiles.map((entry) => [entry.path, entry]));
  const addedMap = new Map(ledger.addedNonTsFiles.map((entry) => [entry.path, entry]));
  const allPaths = new Set([...modifiedMap.keys(), ...addedMap.keys()]);
  return Object.freeze({
    fileSha256: fileSha,
    ledger,
    modifiedMap,
    addedMap,
    allPaths,
    ledgerPaths: [...allPaths].sort(pfUtf8Compare),
  });
}


const checks = [];
const check = (id, pass, detail = null) => checks.push({ id, pass: Boolean(pass), detail });
const errors = [];

const CLI_ARGS = process.argv.slice(2);
let WRITE_MODE = false;
for (const arg of CLI_ARGS) {
  if (arg === '--write') WRITE_MODE = true;
  else fail(`unknown argument: ${arg} (supported: --write)`);
}

const manifestAbs = path.join(ROOT, MANIFEST_REL);
if (!fs.existsSync(manifestAbs)) fail(`formal frozen manifest missing: ${MANIFEST_REL}`);
const manifestBytes = fs.readFileSync(manifestAbs);
const manifestFileSha = sha256Buf(manifestBytes);
let manifest;
try { manifest = JSON.parse(manifestBytes.toString('utf8')); } catch (e) { fail(`manifest invalid JSON: ${String(e?.message ?? e)}`); }
const computedSelfSha = selfSha(manifest);
const gitHistoryAvailable = gitRefExists(`${RUNTIME_COMMIT_PIN}^{commit}`);
const baselineAvailable = gitRefExists(`${BASELINE_COMMIT}^{commit}`);
const n1TipAvailable = gitRefExists(`${N1_TIP_COMMIT}^{commit}`);
const postFreezeBaseAvailable = gitRefExists('fb48376c1fcbb18762c9ad9a709eb325eeeb1751^{commit}');
// P2-2: full git history is mandatory; never silently degrade to structural-only checks.
if (!gitHistoryAvailable || !baselineAvailable || !n1TipAvailable || !postFreezeBaseAvailable) {
  fail(`REQUIRED_GIT_HISTORY_OBJECTS_MISSING: frozenRuntimeCommit=${gitHistoryAvailable} baseline5f55d1d3=${baselineAvailable} n1TipCa48adbe=${n1TipAvailable} postFreezeBaseFb48376c=${postFreezeBaseAvailable} (run freeze-layout-verify with full git history; fail-closed)`);
}
if (manifest.frozenRuntimeCommitSha !== RUNTIME_COMMIT_PIN || manifest.gitTreeSha !== RUNTIME_TREE_PIN) {
  // Check 2 reports the detailed failure; this also keeps git object lookup pinned.
  errors.push('manifest runtime commit/tree pin mismatch');
}
// Validated BEFORE any check/report/--write branch: ledger pin, closed schema, slice/scope/base/disk identities.
const postFreezeLedger = loadAndValidatePostFreezeLedger();

// ---- Check 1: schema/stage/date/self hash ----
{
  const ok = manifestFileSha === FROZEN_LAYOUT_MANIFEST_SHA256
    && manifest.schemaVersion === 'unified-lexicon-frozen-module-manifest-v1'
    && manifest.status === 'final-frozen-layout-v1'
    && manifest.freezeDate === '2026-12-29'
    && manifest.contractV4Sha256 === CONTRACT_SHA
    && manifest.contract?.sha256 === CONTRACT_SHA
    && manifest.contract?.bytes === CONTRACT_BYTES
    && manifest.manifestSha256 === computedSelfSha
    && typeof manifest.manifestSha256Semantics === 'string'
    && manifest.evidenceCommitSemantics?.status === 'runtime-tree-frozen-evidence-commit-reported-separately'
    && manifest.w2Rev8ResignInputs?.manifestSha256 === computedSelfSha;
  check('manifest-status-final-self-hash-and-contract-sha', ok, {
    status: manifest.status,
    freezeDate: manifest.freezeDate,
    manifestSha256: manifest.manifestSha256,
    recomputedManifestSha256: computedSelfSha,
    manifestFileSha256: manifestFileSha,
    manifestFileShaPinOk: manifestFileSha === FROZEN_LAYOUT_MANIFEST_SHA256,
    contractV4Sha256: manifest.contractV4Sha256,
  });
  if (!ok) errors.push('manifest self-hash/status/contract check failed');
}

// ---- Check 2: frozen runtime commit/tree semantics ----
{
  const commitOk = manifest.finalFrozenBaseCommitSha === RUNTIME_COMMIT_PIN
    && manifest.frozenRuntimeCommitSha === RUNTIME_COMMIT_PIN
    && manifest.gitTreeSha === RUNTIME_TREE_PIN
    && manifest.frozenRuntimeTreeSha === RUNTIME_TREE_PIN
    && manifest.evidenceCommitSemantics?.runtimeSliceRule?.includes('packages/memory-runtime/src/**')
    && typeof manifest.evidenceCommitSemantics?.summary === 'string'
    && typeof manifest.evidenceCommitSemantics?.finalEvidenceCommitSha === 'string';
  let gitTreeMatches = null;
  if (gitHistoryAvailable) {
    gitTreeMatches = git(['rev-parse', `${manifest.frozenRuntimeCommitSha}^{tree}`]).trim() === manifest.frozenRuntimeTreeSha;
    if (!gitTreeMatches) errors.push('frozen runtime tree sha mismatch vs git');
  }
  check('frozen-runtime-commit-tree-and-evidence-semantics', commitOk && (gitTreeMatches === null || gitTreeMatches === true), {
    finalFrozenBaseCommitSha: manifest.finalFrozenBaseCommitSha,
    gitTreeSha: manifest.gitTreeSha,
    frozenRuntimeCommitSha: manifest.frozenRuntimeCommitSha,
    frozenRuntimeTreeSha: manifest.frozenRuntimeTreeSha,
    gitHistoryAvailable,
    gitTreeMatches,
    evidenceCommitSemantics: manifest.evidenceCommitSemantics,
  });
}

// ---- Check 3/4/5: modules, UTF-8 sort, K=25, hashes, sidecar root 45 & zero new .ts ----
const lexiconDir = path.join(ROOT, 'packages/memory-runtime/src/sidecar/evidence/lexicon');
const fsLexiconNames = sortUtf8(fs.readdirSync(lexiconDir).filter((f) => f.endsWith('.ts')));
const manifestPaths = manifest.frozenModulePathsSorted ?? [];
const manifestNames = manifestPaths.map((p) => p.split('/').pop());
{
  const strictSortedPaths = JSON.stringify(manifestPaths) === JSON.stringify(sortUtf8(manifestPaths));
  const strictSortedNames = JSON.stringify(fsLexiconNames) === JSON.stringify(sortUtf8(fsLexiconNames));
  const allUnderLexicon = manifestPaths.every((p) => p.startsWith('packages/memory-runtime/src/sidecar/evidence/lexicon/') && p.endsWith('.ts'));
  const exactSet = manifestPaths.length === 25
    && JSON.stringify(manifestNames) === JSON.stringify(fsLexiconNames)
    && fsLexiconNames.length === 25;
  const moduleFiles = manifest.frozenModuleFiles ?? [];
  const filesShaOk = moduleFiles.length === 25
    && moduleFiles.every((f) => fs.existsSync(path.join(ROOT, f.path)) && sha256File(f.path) === f.sha256)
    && JSON.stringify(moduleFiles.map((f) => f.path)) === JSON.stringify(manifestPaths);
  let gitShaOk = null;
  if (gitHistoryAvailable) {
    gitShaOk = moduleFiles.every((f) => sha256Buf(gitShow(manifest.frozenRuntimeCommitSha, f.path)) === f.sha256);
    if (!gitShaOk) errors.push('frozen module git blob sha mismatch');
  }
  const pathsSha = sha256Text(canonicalJsonStrict(manifestPaths));
  const filesSha = sha256Text(canonicalJsonStrict(moduleFiles.map((f) => ({ path: f.path, sha256: f.sha256 }))));
  const ok = strictSortedPaths && strictSortedNames && allUnderLexicon && exactSet && filesShaOk
    && (gitShaOk === null || gitShaOk === true)
    && manifest.frozenModulePathsSha256 === pathsSha
    && manifest.frozenModuleFilesSha256 === filesSha
    && JSON.stringify(manifest.frozenModuleFileSha256Array) === JSON.stringify(moduleFiles.map((f) => f.sha256));
  check('frozen-lexicon-k25-paths-strict-utf8-sort-and-sha256', ok, {
    K: manifestPaths.length,
    strictSortedPaths,
    allUnderLexicon,
    exactSetMatchesFilesystem: exactSet,
    filesShaOk,
    gitShaOk,
    frozenModulePathsSha256: manifest.frozenModulePathsSha256,
    recomputedPathsSha256: pathsSha,
    frozenModuleFilesSha256: manifest.frozenModuleFilesSha256,
    recomputedFilesSha256: filesSha,
    manifestFileSha256: manifestFileSha,
  });
  if (!ok) errors.push('lexicon K=25 layout/hash check failed');
}
{
  const sidecarRoot = path.join(ROOT, 'packages/memory-runtime/src/sidecar');
  const fsRootTsNames = sortUtf8(fs.readdirSync(sidecarRoot).filter((f) => f.endsWith('.ts')));
  const namesSha = sha256Text(canonicalJsonStrict(fsRootTsNames));
  const rootEntries = manifest.sidecarRootTsFiles ?? [];
  const expectedRootPaths = fsRootTsNames.map((n) => `packages/memory-runtime/src/sidecar/${n}`);
  const rootEntryPaths = rootEntries.map((e) => e.path);
  const rootEntrySetOk = rootEntries.length === 45
    && new Set(rootEntryPaths).size === 45
    && JSON.stringify([...rootEntryPaths].sort(utf8Compare)) === JSON.stringify([...expectedRootPaths].sort(utf8Compare))
    && rootEntries.every((e) => /^packages\/memory-runtime\/src\/sidecar\/[^/]+\.ts$/u.test(e.path));
  const postFreezeSidecarApproved = new Map(
    postFreezeLedger.ledger.modifiedFiles
      .filter((e) => e.scopeKind === 'sidecar-ts')
      .map((e) => [e.path, e.approvedSha256]),
  );
  const rootEntryShaOk = rootEntrySetOk
    && rootEntries.every((e) => sha256File(e.path) === (postFreezeSidecarApproved.has(e.path) ? postFreezeSidecarApproved.get(e.path) : e.sha256));
  const fsSidecarAllTs = walkFiles(sidecarRoot).filter((f) => f.endsWith('.ts')).map((f) => `packages/memory-runtime/src/sidecar/${f}`);
  const manifestSidecarAll = manifest.postFreezeRuntimeGuard?.frozenSidecarAllTsFiles ?? [];
  const allTsMatch = fsSidecarAllTs.length === 111
    && manifestSidecarAll.length === 111
    && JSON.stringify(sortUtf8(fsSidecarAllTs)) === JSON.stringify(sortUtf8(manifestSidecarAll.map((f) => f.path)))
    && manifestSidecarAll.every((e) => sha256File(e.path) === (postFreezeSidecarApproved.has(e.path) ? postFreezeSidecarApproved.get(e.path) : e.sha256));
  const actualSidecarDeviation = new Set(manifestSidecarAll.filter((e) => sha256File(e.path) !== e.sha256).map((e) => e.path));
  const sidecarDeviationIdentityOk = pfSetEqual(actualSidecarDeviation, new Set(postFreezeSidecarApproved.keys()));
  const allPathsSha = sha256Text(canonicalJsonStrict(sortUtf8(fsSidecarAllTs)));
  let baselineNoNew = null;
  if (baselineAvailable) {
    const baselineRoot = sortUtf8(gitLsTreeFiles(BASELINE_COMMIT)
      .filter((f) => /^packages\/memory-runtime\/src\/sidecar\/[^/]+\.ts$/u.test(f))
      .map((f) => f.split('/').pop()));
    baselineNoNew = JSON.stringify(baselineRoot) === JSON.stringify(fsRootTsNames)
      && fsRootTsNames.filter((n) => !baselineRoot.includes(n)).length === 0;
    if (!baselineNoNew) errors.push('sidecar root .ts set differs from baseline');
  }
  let sidecarAllTsSetMatchesRuntimeCommit = null;
  if (gitHistoryAvailable) {
    const runtimeSidecarTs = sortUtf8(gitLsTreeFiles(manifest.frozenRuntimeCommitSha)
      .filter((f) => f.startsWith('packages/memory-runtime/src/sidecar/') && f.endsWith('.ts')));
    sidecarAllTsSetMatchesRuntimeCommit = JSON.stringify(runtimeSidecarTs) === JSON.stringify(sortUtf8(fsSidecarAllTs));
    if (!sidecarAllTsSetMatchesRuntimeCommit) errors.push('sidecar .ts set differs from frozen runtime commit');
  }
  const ok = fsRootTsNames.length === 45
    && manifest.sidecarRootTsCount === 45
    && manifest.sidecarRootNewTsFilesCount === 0
    && JSON.stringify(manifest.sidecarRootTsNamesSorted) === JSON.stringify(fsRootTsNames)
    && manifest.sidecarRootTsNamesSha256 === namesSha
    && rootEntryShaOk
    && (baselineNoNew === null || baselineNoNew === true)
    && allTsMatch
    && sidecarDeviationIdentityOk
    && manifest.sidecarAllTsCount === 111
    && manifest.sidecarAllTsPathsSha256 === allPathsSha
    && (sidecarAllTsSetMatchesRuntimeCommit === null || sidecarAllTsSetMatchesRuntimeCommit === true)
    && manifest.computedCounts?.sidecarRootNewTsFilesCount === 0;
  check('sidecar-root-45-zero-new-ts-and-all-111-sidecar-ts-unchanged', ok, {
    sidecarRootTsCount: fsRootTsNames.length,
    sidecarRootNewTsFilesCount: manifest.sidecarRootNewTsFilesCount,
    sidecarRootTsNamesSha256: namesSha,
    rootEntrySetOk,
    rootEntryShaOk,
    sidecarDeviationIdentityOk,
    ledgerSidecarApprovedCount: postFreezeSidecarApproved.size,
    rootEntryPathsUniqueCount: new Set(rootEntryPaths).size,
    baselineNoNew,
    sidecarAllTsCount: fsSidecarAllTs.length,
    sidecarAllTsPathsSha256: allPathsSha,
    sidecarAllTsSetMatchesRuntimeCommit,
    gitHistoryAvailable,
  });
  if (!ok) errors.push('sidecar root 45 / 111 sidecar ts check failed');
}

// ---- Check 6/7: counts, formula family, dist inventory ----
{
  const cc = manifest.computedCounts ?? {};
  const distDir = path.join(ROOT, 'packages/memory-runtime/dist/sidecar');
  const distAll = walkFiles(distDir);
  const distJs = distAll.filter((f) => f.endsWith('.js'));
  const expectedDist = [];
  const sidecarRoot = path.join(ROOT, 'packages/memory-runtime/src/sidecar');
  const sidecarAllTsRel = walkFiles(sidecarRoot).filter((f) => f.endsWith('.ts'));
  for (const rel of sidecarAllTsRel) {
    const base = rel.replace(/\.ts$/u, '');
    expectedDist.push(`${base}.js`, `${base}.d.ts`, `${base}.d.ts.map`, `${base}.js.map`);
  }
  const distSetOk = JSON.stringify(distAll) === JSON.stringify(sortUtf8(expectedDist));
  const countsOk = cc.K === 25
    && cc.sourceCount86PlusK === 111
    && cc.derivedCount4Times86PlusK === 444
    && cc.actualSidecarTsCount === 111
    && cc.distSidecarJsCount === 111
    && cc.distAllFiles === 444
    && cc.baseSidecarTsCountWithoutLexicon === 86
    && cc.sidecarRootTsCount === 45
    && cc.sidecarRootNewTsFilesCount === 0
    && cc.sourceFormulaMatchesActual === true
    && cc.derivedFormulaMatchesActual === true
    && 86 + 25 === 111
    && 4 * (86 + 25) === 444
    && distAll.length === 444
    && distJs.length === 111
    && distSetOk
    && Array.isArray(cc.formulaFamilyEvolution)
    && cc.formulaFamilyEvolution.length >= 5;
  const familyOk = countsOk && cc.formulaFamilyEvolution.every((p) => p.sourceCount86PlusK === 86 + p.K && p.derivedCount4Times86PlusK === 4 * (86 + p.K) && p.sourceMatches === true && p.derivedMatches === true)
    && cc.formulaFamilyEvolution.some((p) => p.K === 13 && p.sourceCount86PlusK === 99 && p.derivedCount4Times86PlusK === 396)
    && cc.formulaFamilyEvolution.some((p) => p.K === 17 && p.sourceCount86PlusK === 103 && p.derivedCount4Times86PlusK === 412)
    && cc.formulaFamilyEvolution.some((p) => p.K === 18 && p.sourceCount86PlusK === 104 && p.derivedCount4Times86PlusK === 416)
    && cc.formulaFamilyEvolution.some((p) => p.K === 25 && p.sourceCount86PlusK === 111 && p.derivedCount4Times86PlusK === 444);
  check('computed-counts-k25-111-444-dist-444-root45-and-formula-family', familyOk && distSetOk, {
    computedCounts: {
      K: cc.K,
      sourceCount86PlusK: cc.sourceCount86PlusK,
      derivedCount4Times86PlusK: cc.derivedCount4Times86PlusK,
      actualSidecarTsCount: cc.actualSidecarTsCount,
      distSidecarJsCount: cc.distSidecarJsCount,
      distAllFiles: cc.distAllFiles,
      sidecarRootTsCount: cc.sidecarRootTsCount,
      sidecarRootNewTsFilesCount: cc.sidecarRootNewTsFilesCount,
    },
    actualDistJsCount: distJs.length,
    actualDistAllCount: distAll.length,
    distSetOk,
    formulaFamilyOk: familyOk,
  });
  if (!(familyOk && distSetOk)) errors.push('computed counts / dist inventory check failed');
}

// ---- Check 8: Jest suite shas and exact counts 272 / 15 ----
{
  const suiteMap = manifest.perJestSuiteFileSha256AtFrozenTree ?? {};
  const expected = manifest.expectedJestCounts ?? {};
  const jestCounts = manifest.jestCounts ?? {};
  const suites = expected.suites ?? [];
  const files = Object.keys(suiteMap).sort(utf8Compare);
  const total = suites.reduce((a, s) => a + s.expectedTests, 0);
  const byGroup = {};
  for (const s of suites) byGroup[s.group] = (byGroup[s.group] ?? 0) + s.expectedTests;
  const groupsOk = Object.entries(EXPECTED_GROUP_TOTALS).every(([k, v]) => byGroup[k] === v);
  const suitesOk = suites.length === 15 && files.length === 15
    && JSON.stringify(files) === JSON.stringify(suites.map((s) => s.file).sort(utf8Compare))
    && groupsOk && total === 272
    && expected.totalExpectedTests === 272 && expected.totalExpectedSuites === 15
    && jestCounts.totalExpectedTests === 272 && jestCounts.totalExpectedSuites === 15
    && typeof expected.countSemantics === 'string' && expected.countSemantics.length > 40;
  const fileShasOk = files.every((f) => {
    const actual = sha256File(f);
    const gitOk = gitHistoryAvailable ? sha256Buf(gitShow(manifest.frozenRuntimeCommitSha, f)) === suiteMap[f] : true;
    return actual === suiteMap[f] && gitOk;
  });
  const allJest = manifest.allJestTestFilesAtFrozenTree ?? {};
  const allJestOk = allJest.count === allJest.files?.length
    && allJest.sha256 === sha256Text(canonicalJsonStrict(allJest.files))
    && allJest.files.every((f) => sha256File(f.path) === f.sha256)
    && allJest.count >= 15;
  let allJestGitCount = null;
  if (gitHistoryAvailable) {
    const runtimeJest = sortUtf8(gitLsTreeFiles(manifest.frozenRuntimeCommitSha).filter((f) => /(^|\/)tests\/.*\.test\.(ts|mjs)$/u.test(f)));
    allJestGitCount = runtimeJest.length === allJest.count
      && JSON.stringify(runtimeJest) === JSON.stringify(allJest.files.map((f) => f.path));
    if (!allJestGitCount) errors.push('all Jest test file inventory mismatch vs frozen tree');
  }
  const ok = suitesOk && fileShasOk && allJestOk && (allJestGitCount === null || allJestGitCount === true);
  check('jest-15-evidence-suites-272-tests-sha-and-cross-platform-counts', ok, {
    totalExpectedTests: total,
    totalExpectedSuites: suites.length,
    groupTotals: byGroup,
    fileShasOk,
    allJestTestFilesCount: allJest.count,
    allJestTestFilesSha256: allJest.sha256,
    allJestGitCount,
    countSemantics: expected.countSemantics,
  });
  if (!ok) errors.push('Jest suite sha/count check failed');
}

// ---- Check 9: protected files, frozen docs, fixtures, pins, contract ----
{
  const protFiles = manifest.zeroChangeProtectedFiles ?? [];
  const protOk = protFiles.length === 10
    && JSON.stringify(protFiles.map((p) => [p.path, p.sha256])) === JSON.stringify(PROTECTED_PINS_SORTED_BY_PATH)
    && protFiles.every((p) => sha256File(p.path) === p.sha256);
  const root = sha256Text(canonicalJsonStrict(protFiles.map((p) => ({ path: p.path, sha256: p.sha256 }))));
  const ledgerSha = sha256File('scripts/evidence/zero-change-protected-files.json');
  const ledgerJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/evidence/zero-change-protected-files.json'), 'utf8'));
  const ledgerOk = ledgerSha === PROTECTED_LEDGER_SHA
    && Array.isArray(ledgerJson.files) && ledgerJson.files.length === 10
    && manifest.zeroChangeProtectedLedger?.sha256 === PROTECTED_LEDGER_SHA
    && manifest.zeroChangeProtectedLedger?.count === 10;
  const shasArrayOk = JSON.stringify(manifest.zeroChangeProtectedFilesSha256Array) === JSON.stringify(protFiles.map((p) => p.sha256));
  const rootOk = manifest.zeroChangeProtectedFilesCombinedRootSha256 === root
    && typeof manifest.zeroChangeProtectedFilesCombinedRootSha256Semantics === 'string';
  const docsOk = FROZEN_DOC_PINS.every(([rel, sha]) => sha256File(rel) === sha)
    && manifest.frozenDocs?.length === 4
    && manifest.frozenDocs.every((d) => sha256File(d.path) === d.sha256)
    && manifest.contractV4Sha256 === CONTRACT_SHA
    && fs.readFileSync(path.join(ROOT, FROZEN_DOC_PINS[0][0])).length === CONTRACT_BYTES;
  const fixturesOk = FIXTURE_PINS.every(([rel, sha]) => sha256File(rel) === sha);
  const pinsOk = PACKAGE_PINS.every(([rel, sha]) => sha256File(rel) === sha);
  const releaseGateOk = /B1_CAPABILITY_RELEASE_GATE\s*=\s*false/.test(fs.readFileSync(path.join(ROOT, 'packages/opencode-plugin/extraction-mode.js'), 'utf8'))
    && /B1_CAPABILITY_RELEASE_GATE\s*=\s*false/.test(fs.readFileSync(path.join(ROOT, 'packages/memory-runtime/src/sidecar/b1-release-gate.ts'), 'utf8'));
  const ok = protOk && ledgerOk && shasArrayOk && rootOk && docsOk && fixturesOk && pinsOk && releaseGateOk;
  check('protected-10-files-sha-root-contract-docs-fixtures-pins-unchanged', ok, {
    protectedCount: protFiles.length,
    protectedFilesShaOk: protOk,
    protectedLedgerSha256: ledgerSha,
    protectedLedgerOk: ledgerOk,
    protectedCombinedRootSha256: root,
    protectedCombinedRootMatchesManifest: rootOk,
    frozenDocsOk: docsOk,
    fixturesOk,
    packageAndCiPinsOk: pinsOk,
    releaseGateStillFalse: releaseGateOk,
  });
  if (!ok) errors.push('protected/frozen/pins check failed');
}

// ---- Check 10: N1 honest history 71/71 + mapping table + historical summary preserved ----
{
  const ledgerRel = N1_LEDGER_PATH;
  const summaryRel = N1_SUMMARY_PATH;
  const ledgerSha = sha256File(ledgerRel);
  const summarySha = sha256File(summaryRel);
  const mappingSha = sha256File(N1_MAPPING_PATH);
  const protectedManifestSha = sha256File(N1_PROTECTED_MANIFEST_PATH);
  const ledger = JSON.parse(fs.readFileSync(path.join(ROOT, ledgerRel), 'utf8'));
  const summary = JSON.parse(fs.readFileSync(path.join(ROOT, summaryRel), 'utf8'));
  const mapping = JSON.parse(fs.readFileSync(path.join(ROOT, N1_MAPPING_PATH), 'utf8'));
  const changed = ledger.changedFiles ?? [];
  let blobMatches = 0;
  const missing = [];
  if (n1TipAvailable) {
    for (const entry of changed) {
      try {
        const buf = gitShow(N1_TIP_COMMIT, entry.relativePath);
        if (sha256Buf(buf) === entry.sha256AfterN1) blobMatches += 1;
        else missing.push(entry.relativePath);
      } catch { missing.push(entry.relativePath); }
    }
  }
  const n1OracleOk = changed.length === 71 && blobMatches === 71 && missing.length === 0;
  const historicalOk = ledger.u2Refresh !== undefined && ledger.u3Refresh !== undefined
    && summary.u2Refresh !== undefined && summary.u3Refresh !== undefined
    && summary.nonGoalBoundaries !== undefined
    && summary.evidenceCommitSemantics?.codeCommitTestedByCleanArchive === 'f5ef8af6e6c00016d8758fb6391feecbd040c1ee'
    && summary.evidenceCommitSemantics?.verifyManifestCommit === '24d1f12e9696276070af88ed668aa9cbbcd3ce52'
    && summary.evidence?.cleanArchive?.commitSha === 'f5ef8af6e6c00016d8758fb6391feecbd040c1ee';
  const shasOk = ledgerSha === N1_LEDGER_SHA && summarySha === N1_SUMMARY_SHA && mappingSha === N1_MAPPING_SHA
    && protectedManifestSha === N1_PROTECTED_MANIFEST_SHA
    && manifest.pinMigrationLedgerSha256 === N1_LEDGER_SHA
    && manifest.pinMigrationLedgerPath === N1_LEDGER_PATH
    && manifest.namingMappingTableSha256 === N1_MAPPING_SHA
    && manifest.namingMappingTablePath === N1_MAPPING_PATH
    && manifest.pinMigrationLedger?.n1Completed === true
    && manifest.pinMigrationLedger?.changedFilesCount === 71
    && manifest.pinMigrationLedger?.honestN1BlobMatches === 71
    && manifest.n1HonestHistory?.changedFilesCount === 71
    && manifest.n1HonestHistory?.honestN1BlobMatches === 71;
  const mappingOk = mapping.summary?.totalDistinctSymbolsInventoried === 215
    && mapping.summary?.symbolsToRenameInN1 === 189
    && mapping.summary?.symbolsAlreadyGenericKeepName === 26
    && mapping.summary?.collisionsAmongNewNames === 0;
  const contractManifest = JSON.parse(fs.readFileSync(path.join(ROOT, FROZEN_DOC_PINS[1][0]), 'utf8'));
  const g0hPinOk = contractManifest.artifactDigests?.['G0-H/pin-migration-ledger.json']?.sha256 === G0H_PIN_LEDGER_SHA
    && manifest.pinMigrationLedger?.g0hExternalPinMigrationLedgerSha256FromContractManifest === G0H_PIN_LEDGER_SHA;
  const ok = n1OracleOk && historicalOk && shasOk && mappingOk && g0hPinOk;
  check('n1-honest-history-71-of-71-mapping-table-historical-semantics-preserved', ok, {
    n1TipCommit: N1_TIP_COMMIT,
    n1TipObjectAvailable: true,
    changedFiles: changed.length,
    n1BlobMatches: blobMatches,
    n1MissingPaths: missing.slice(0, 5),
    n1OracleOk,
    ledgerSha256: ledgerSha,
    summarySha256: summarySha,
    mappingTableSha256: mappingSha,
    n1ProtectedManifestSha256: protectedManifestSha,
    historicalOk,
    shasOk,
    mappingOk,
    g0hPinLedgerDigestOk: g0hPinOk,
  });
  if (!ok) errors.push('N1 honest history check failed');
}

// ---- Check 11: post-freeze runtime guard (no runtime/test content drift, 0 new runtime .ts) ----
{
  const runtimePaths = [
    'packages/memory-runtime/src',
    'packages/memory-runtime/tests',
    'tests/integration/memory-extraction-b1',
    'packages/opencode-plugin',
  ];
  let runtimeDiffWithinApprovedResign = null;
  let fullRepoDiffCovered = null;
  let runtimeTsCountMatches = null;
  if (gitHistoryAvailable) {
    const runtimeDiffOut = git(['diff', '--name-only', '--no-renames', '-z', manifest.frozenRuntimeCommitSha, '--', ...runtimePaths]);
    const runtimeUntrackedOut = git(['ls-files', '--others', '--exclude-standard', '-z', '--', ...runtimePaths]);
    const runtimeChanged = [...new Set([
      ...String(runtimeDiffOut).split('\0').filter(Boolean),
      ...String(runtimeUntrackedOut).split('\0').filter(Boolean),
    ])].sort(utf8Compare);
    const runtimeBad = runtimeChanged.filter((p) => !postFreezeLedger.allPaths.has(p) || !fs.existsSync(path.join(ROOT, p)));
    runtimeDiffWithinApprovedResign = runtimeBad.length === 0;
    if (!runtimeDiffWithinApprovedResign) errors.push(`runtime/test slice drift outside approved ledger: ${runtimeBad.slice(0, 5).join(',')}`);
    const postFreezeBase = 'fb48376c1fcbb18762c9ad9a709eb325eeeb1751';
    const fullDiffOut = git(['diff', '--name-only', '--no-renames', '-z', postFreezeBase]);
    const fullUntrackedOut = git(['ls-files', '--others', '--exclude-standard', '-z']);
    const allDiff = [...new Set([
      ...String(fullDiffOut).split('\0').filter(Boolean),
      ...String(fullUntrackedOut).split('\0').filter(Boolean),
    ])].sort(utf8Compare);
    const allowedCoverage = new Set([...postFreezeLedger.allPaths, 'scripts/release/verify-memory-extraction-b1.mjs', ...P0_OVERLAY_META_FILES]);
    const uncovered = allDiff.filter((p) => !fs.existsSync(path.join(ROOT, p)) || !allowedCoverage.has(p));
    fullRepoDiffCovered = uncovered.length === 0;
    if (!fullRepoDiffCovered) errors.push(`POST_FREEZE_UNLEDGERED_OR_DELETED_DIFF_PATH:${uncovered[0]}`);
    const runtimeTsNow = sortUtf8([
      ...walkFiles(path.join(ROOT, 'packages/memory-runtime/src')).filter((f) => f.endsWith('.ts')).map((f) => `packages/memory-runtime/src/${f}`),
      ...walkFiles(path.join(ROOT, 'packages/memory-runtime/tests')).filter((f) => f.endsWith('.ts')).map((f) => `packages/memory-runtime/tests/${f}`),
    ]);
    const runtimeTsAtCommit = sortUtf8(gitLsTreeFiles(manifest.frozenRuntimeCommitSha)
      .filter((f) => (f.startsWith('packages/memory-runtime/src/') || f.startsWith('packages/memory-runtime/tests/')) && f.endsWith('.ts')));
    runtimeTsCountMatches = runtimeTsNow.length === runtimeTsAtCommit.length
      && JSON.stringify(runtimeTsNow) === JSON.stringify(runtimeTsAtCommit);
    if (!runtimeTsCountMatches) errors.push('runtime/test .ts file set changed vs frozen runtime commit');
  }
  const guard = manifest.postFreezeRuntimeGuard ?? {};
  const guardFieldsOk = typeof guard.rule === 'string' && guard.rule.includes('in-place')
    && guard.frozenSidecarTsCount === 111
    && guard.frozenModuleManifestPath === MANIFEST_REL
    && typeof guard.frozenSidecarAllTsPathsSha256 === 'string';
  const ok = guardFieldsOk && guardFieldsOk
    && (gitHistoryAvailable
      ? (runtimeDiffWithinApprovedResign === true && fullRepoDiffCovered === true && runtimeTsCountMatches === true)
      : true);
  check('post-freeze-new-runtime-ts-modules-zero-and-runtime-slice-unchanged', ok, {
    gitHistoryAvailable,
    runtimeDiffWithinApprovedResign,
    fullRepoDiffCovered,
    ledgerModifiedEntryCount: postFreezeLedger.ledger.modifiedFiles.length,
    ledgerAddedEntryCount: postFreezeLedger.ledger.addedNonTsFiles.length,
    runtimeSliceDiffEmpty: runtimeDiffWithinApprovedResign,
    runtimeTsSetUnchanged: runtimeTsCountMatches,
    frozenSidecarTsCount: guard.frozenSidecarTsCount,
    frozenModuleManifestPath: guard.frozenModuleManifestPath,
    frozenModuleManifestFileSha256: manifestFileSha,
    frozenManifestSha256: manifest.manifestSha256,
    pr4InPlaceRule: guard.rule,
  });
  if (!ok) errors.push('post-freeze runtime guard failed');
}

// ---- Check 10: w2Rev8ResignInputs actual value pack completeness/consistency (all 8 items + external full deep compare) ----
{
  const w2 = manifest.w2Rev8ResignInputs ?? {};
  const cc = manifest.computedCounts ?? {};
  const W2_ITEM_KEYS = Object.freeze([
    'item1_finalFrozenCommitAndTree',
    'item2_frozenModulePathsAndHashes',
    'item3_sidecarRootProof',
    'item4_computedCounts',
    'item5_jestSuiteHashesAndExpectedCounts',
    'item6_zeroChangeProtectedFiles',
    'item7_contractV4',
    'item8_n1PinMigrationLedgerAndMappingTable',
  ]);
  const itemChecks = {
    item1: w2.item1_finalFrozenCommitAndTree?.finalFrozenBaseCommitSha === manifest.finalFrozenBaseCommitSha
      && w2.item1_finalFrozenCommitAndTree?.gitTreeSha === manifest.gitTreeSha
      && w2.item1_finalFrozenCommitAndTree?.frozenRuntimeCommitSha === manifest.frozenRuntimeCommitSha
      && w2.item1_finalFrozenCommitAndTree?.frozenRuntimeTreeSha === manifest.frozenRuntimeTreeSha,
    item2: JSON.stringify(w2.item2_frozenModulePathsAndHashes?.frozenModulePathsSorted) === JSON.stringify(manifest.frozenModulePathsSorted)
      && JSON.stringify(w2.item2_frozenModulePathsAndHashes?.frozenModuleFileSha256Array) === JSON.stringify(manifest.frozenModuleFileSha256Array)
      && w2.item2_frozenModulePathsAndHashes?.manifestSha256 === manifest.manifestSha256
      && w2.item2_frozenModulePathsAndHashes?.frozenModulePathsSha256 === manifest.frozenModulePathsSha256
      && w2.item2_frozenModulePathsAndHashes?.frozenModuleFilesSha256 === manifest.frozenModuleFilesSha256,
    item3: w2.item3_sidecarRootProof?.sidecarRootNewTsFilesCount === 0
      && w2.item3_sidecarRootProof?.sidecarRootTsCount === 45
      && w2.item3_sidecarRootProof?.sidecarRootTsNamesSha256 === manifest.sidecarRootTsNamesSha256
      && JSON.stringify(w2.item3_sidecarRootProof?.sidecarRootTsNamesSorted) === JSON.stringify(manifest.sidecarRootTsNamesSorted),
    item4: canonicalJsonStrict(w2.item4_computedCounts) === canonicalJsonStrict(cc),
    item5: canonicalJsonStrict(w2.item5_jestSuiteHashesAndExpectedCounts?.perJestSuiteFileSha256AtFrozenTree) === canonicalJsonStrict(manifest.perJestSuiteFileSha256AtFrozenTree)
      && w2.item5_jestSuiteHashesAndExpectedCounts?.expectedJestCounts?.totalExpectedTests === 272
      && w2.item5_jestSuiteHashesAndExpectedCounts?.expectedJestCounts?.totalExpectedSuites === 15
      && w2.item5_jestSuiteHashesAndExpectedCounts?.allJestTestFilesAtFrozenTreeSha256 === manifest.allJestTestFilesAtFrozenTree?.sha256,
    item6: JSON.stringify(w2.item6_zeroChangeProtectedFiles?.zeroChangeProtectedFilesSha256Array) === JSON.stringify(manifest.zeroChangeProtectedFilesSha256Array)
      && w2.item6_zeroChangeProtectedFiles?.zeroChangeProtectedFilesCombinedRootSha256 === manifest.zeroChangeProtectedFilesCombinedRootSha256,
    item7: w2.item7_contractV4?.contractV4Sha256 === manifest.contractV4Sha256
      && w2.item7_contractV4?.contractV4Bytes === CONTRACT_BYTES,
    item8: w2.item8_n1PinMigrationLedgerAndMappingTable?.pinMigrationLedgerSha256 === manifest.pinMigrationLedgerSha256
      && w2.item8_n1PinMigrationLedgerAndMappingTable?.namingMappingTableSha256 === manifest.namingMappingTableSha256,
  };
  const allItemsPresent = W2_ITEM_KEYS.every((k) => w2[k] !== undefined && w2[k] !== null && typeof w2[k] === 'object');
  const manifestItemsOk = allItemsPresent && Object.values(itemChecks).every(Boolean) && w2.manifestSha256 === manifest.manifestSha256;
  // External w2 convenience file must canonical-deep-equal the deterministic
  // derivation from the manifest (all 8 item* + every top-level field; no
  // headCommitAtGeneration and no extra fields allowed).
  const expectedExternal = {
    schemaVersion: 'w2-rev8-resign-inputs-v1',
    status: 'final-frozen-layout-v1',
    freezeDate: '2026-12-29',
    frozenModuleManifestPath: MANIFEST_REL,
    frozenModuleManifestFileSha256: manifestFileSha,
    manifestSha256: manifest.manifestSha256,
    manifestSha256Semantics: manifest.manifestSha256Semantics,
    generatedFromRuntimeCommitSha: manifest.frozenRuntimeCommitSha,
    generatedFromRuntimeTreeSha: manifest.frozenRuntimeTreeSha,
    ...w2,
  };
  const externalAbs = path.join(ROOT, W2_REL);
  let externalOk = false;
  let externalDetail = null;
  if (fs.existsSync(externalAbs)) {
    const extBytes = fs.readFileSync(externalAbs);
    let ext = null;
    try { ext = JSON.parse(extBytes.toString('utf8')); } catch { ext = null; }
    const actualCanonical = ext ? canonicalJsonStrict(ext) : null;
    const expectedCanonical = canonicalJsonStrict(expectedExternal);
    const canonicalEqual = actualCanonical !== null && actualCanonical === expectedCanonical;
    const itemDeepEqual = ext
      ? W2_ITEM_KEYS.every((k) => ext[k] !== undefined && canonicalJsonStrict(ext[k]) === canonicalJsonStrict(w2[k]))
      : false;
    const topLevelKeys = ext ? Object.keys(ext).sort(utf8Compare) : [];
    const expectedKeys = Object.keys(expectedExternal).sort(utf8Compare);
    const extraKeys = ext ? topLevelKeys.filter((k) => !expectedKeys.includes(k)) : [];
    const missingKeys = expectedKeys.filter((k) => !ext || !Object.prototype.hasOwnProperty.call(ext, k));
    externalOk = canonicalEqual && itemDeepEqual && extraKeys.length === 0 && missingKeys.length === 0 && extBytes.length > 0;
    externalDetail = {
      path: W2_REL,
      fileSha256: sha256Buf(extBytes),
      manifestFileSha256: ext?.frozenModuleManifestFileSha256 ?? null,
      manifestSha256: ext?.manifestSha256 ?? null,
      canonicalDeepEqual: canonicalEqual,
      itemDeepEqual,
      extraKeys,
      missingKeys,
      externalOk,
    };
  } else {
    externalDetail = { path: W2_REL, exists: false, externalOk: false };
  }
  const ok = manifestItemsOk && externalOk;
  check('w2-rev8-resign-inputs-complete-actual-value-pack-and-external-file', ok, {
    itemChecks,
    allItemsPresent,
    manifestItemsOk,
    externalDetail,
    frozenModuleManifestPath: MANIFEST_REL,
    frozenModuleManifestFileSha256: manifestFileSha,
    frozenModuleManifestSelfSha256: manifest.manifestSha256,
  });
  if (!ok) errors.push('w2Rev8ResignInputs completeness check failed');
}

// ---- Check 13: consistency with U3 historical layout/counts + historical temporary descriptions preserved ----
{
  const u3Layout = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u3/layout-verification.json'), 'utf8'));
  const u3Summary = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u3/u3-verification-summary.json'), 'utf8'));
  const u3Jest = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u3/jest-verification-summary.json'), 'utf8'));
  const u2Layout = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/design/0.4.0-unified-lexicon/u2/layout-verification.json'), 'utf8'));
  const u3LayoutCountsOk = u3Layout.pass === true
    && u3Layout.temporaryK === 25
    && u3Layout.lexiconModules?.length === 25
    && u3Layout.sidecarRootTsCount === 45
    && u3Layout.sidecarRootNewTsCount === 0
    && u3Layout.sidecarAllTsCount === 111
    && u3Layout.distJsCount === 111
    && u3Layout.distAllCount === 444
    && JSON.stringify(sortUtf8(u3Layout.lexiconModules ?? [])) === JSON.stringify(manifest.frozenModulePathsSorted.map((p) => p.split('/').pop()).sort(utf8Compare));
  const u2LayoutHistoricalOk = u2Layout.temporaryK === 25
    && u2Layout.sidecarRootTsCount === 45 && u2Layout.sidecarRootNewTsCount === 0
    && u2Layout.sidecarAllTsCount === 111 && typeof u2Layout.note === 'string' && /TEMPORARY K=25/u.test(u2Layout.note);
  const u3SummaryCountsOk = u3Summary.temporaryLayout?.lexiconModuleCountK === 25
    && u3Summary.temporaryLayout?.sidecarAllTsCount === 111
    && u3Summary.temporaryLayout?.sidecarRootNewTsCount === 0
    && u3Summary.temporaryLayout?.sidecarRootTsCount === 45
    && u3Summary.temporaryLayout?.status?.includes('TEMPORARY K=25')
    && u3Summary.jest?.totalTests === 272 && u3Summary.jest?.totalPassed === 272
    && u3Summary.notFinalFreeze === true;
  const u3JestSuites = [];
  for (const g of u3Jest.groups ?? []) for (const s of g.suites ?? []) u3JestSuites.push([s.file, s.total, s.passed]);
  const manifestSuites = manifest.expectedJestCounts.suites.map((s) => [s.file, s.expectedTests, s.expectedTests]);
  const u3JestOk = u3Jest.pass === true && u3Jest.totalTests === 272 && u3Jest.totalPassed === 272
    && u3JestSuites.length === 15
    && JSON.stringify(u3JestSuites.sort((a, b) => utf8Compare(a[0], b[0])))
      === JSON.stringify(manifestSuites.sort((a, b) => utf8Compare(a[0], b[0])));
  const u3LayoutHasFormalRef = (u3Layout.finalFrozenLayout?.path ?? u3Layout.finalFrozenLayout?.manifestPath) === MANIFEST_REL
    && u3Layout.finalFrozenLayout?.manifestFileSha256 === manifestFileSha
    && u3Layout.finalFrozenLayout?.manifestSha256 === manifest.manifestSha256
    && u3Layout.note?.includes('FREEZE-LAYOUT');
  const ok = u3LayoutCountsOk && u2LayoutHistoricalOk && u3SummaryCountsOk && u3JestOk && u3LayoutHasFormalRef;
  check('u3-layout-counts-consistent-with-final-manifest-historical-temporary-descriptions-preserved', ok, {
    u3LayoutCountsOk,
    u2LayoutHistoricalOk,
    u3SummaryCountsOk,
    u3JestOk,
    u3LayoutHasFormalRef,
    formalK: manifest.computedCounts?.K,
    formalSidecarAllTsCount: manifest.computedCounts?.actualSidecarTsCount,
    formalDistAllFiles: manifest.computedCounts?.distAllFiles,
    u3JestTotal: u3Jest.totalTests,
    u3SummaryNotFinalFreezeHistorical: u3Summary.notFinalFreeze,
  });
  if (!ok) errors.push('U3 consistency / historical temporary preservation check failed');
}

const report = {
  schemaVersion: 'freeze-layout-verification-v1',
  generatedAt: new Date().toISOString(),
  status: 'final-frozen-layout-v1',
  pass: checks.length > 0 && checks.every((c) => c.pass) && errors.length === 0,
  totalChecks: checks.length,
  passedChecks: checks.filter((c) => c.pass).length,
  failedChecks: checks.filter((c) => !c.pass),
  errors,
  frozenModuleManifestPath: MANIFEST_REL,
  frozenModuleManifestFileSha256: manifestFileSha,
  manifestSha256: manifest.manifestSha256,
  postFreezeContentResignLedgerFileSha256: postFreezeLedger.fileSha256,
  w2Rev8ResignInputsPath: W2_REL,
  w2Rev8ResignInputsFileSha256: fs.existsSync(path.join(ROOT, W2_REL)) ? sha256File(W2_REL) : null,
  frozenRuntimeCommitSha: manifest.frozenRuntimeCommitSha,
  frozenRuntimeTreeSha: manifest.frozenRuntimeTreeSha,
  finalFrozenBaseCommitSha: manifest.finalFrozenBaseCommitSha,
  gitTreeSha: manifest.gitTreeSha,
  computedCounts: manifest.computedCounts,
  frozenModulePathsSorted: manifest.frozenModulePathsSorted,
  sidecarRootTsNamesSha256: manifest.sidecarRootTsNamesSha256,
  contractV4Sha256: manifest.contractV4Sha256,
  pinMigrationLedgerSha256: manifest.pinMigrationLedgerSha256,
  namingMappingTableSha256: manifest.namingMappingTableSha256,
  zeroChangeProtectedFilesCombinedRootSha256: manifest.zeroChangeProtectedFilesCombinedRootSha256,
  expectedJestCounts: {
    totalExpectedTests: manifest.expectedJestCounts.totalExpectedTests,
    totalExpectedSuites: manifest.expectedJestCounts.totalExpectedSuites,
    groups: manifest.expectedJestCounts.groups,
  },
  u3LayoutCountsConsistency: checks.find((c) => String(c.id).startsWith('u3-layout-counts-consistent'))?.detail ?? null,
  previewManifestHistoricalOnly: true,
  previewManifestPath: 'scripts/evidence/frozen-module-manifest.preview.json',
  gitHistoryAvailable: true,
  n1HonestHistoryOracle: 'verified-71-of-71-vs-git-blobs-ca48adbe',
  evidenceCommitSemantics: manifest.evidenceCommitSemantics,
  checks,
  note: 'Independent FREEZE-LAYOUT verification from git objects/real tree; requires full git history (74d09bc7/5f55d1d3/ca48adbe) and fails closed when objects are missing. Formal manifest is the sole final layout authority (preview manifest remains historical input). Evidence commit SHA is reported separately because a commit cannot embed its own SHA. Default verify mode is read-only and fails closed on any mismatch with the committed verification JSON (except generatedAt); --write is the explicit author refresh mode.',
};

const stripVolatile = (obj) => {
  const copy = { ...obj };
  delete copy.generatedAt;
  return copy;
};
const reportContentSha256 = sha256Text(canonicalJsonStrict(stripVolatile(report)));
const committedAbs = path.join(ROOT, VERIFICATION_REL);
const isValidIsoTimestamp = (v) => typeof v === 'string' && v.length > 0 && Number.isFinite(Date.parse(v));

if (WRITE_MODE) {
  fs.mkdirSync(path.join(ROOT, FREEZE_DIR), { recursive: true });
  fs.writeFileSync(committedAbs, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    pass: report.pass,
    mode: 'write',
    totalChecks: report.totalChecks,
    passedChecks: report.passedChecks,
    failedChecks: report.failedChecks.map((c) => c.id),
    frozenModuleManifestPath: report.frozenModuleManifestPath,
    frozenModuleManifestFileSha256: report.frozenModuleManifestFileSha256,
    manifestSha256: report.manifestSha256,
    w2Rev8ResignInputsFileSha256: report.w2Rev8ResignInputsFileSha256,
    verificationContentSha256: reportContentSha256,
    report: VERIFICATION_REL,
  }, null, 2));
  process.exit(report.pass ? 0 : 1);
}

// Default verify mode: never overwrite the committed verification JSON. It
// must already exist and canonical-match the fresh recomputation excluding
// the volatile generatedAt timestamp. Any tamper/drift is fail-closed.
if (!fs.existsSync(committedAbs)) {
  process.stderr.write('freeze-layout-verify: committed verification file missing; run with --write to generate it (fail-closed)\n');
  process.exit(1);
}
let committed = null;
try { committed = JSON.parse(fs.readFileSync(committedAbs, 'utf8')); } catch (e) {
  process.stderr.write(`freeze-layout-verify: committed verification JSON invalid: ${String(e?.message ?? e)} (fail-closed)\n`);
  process.exit(1);
}
if (!isValidIsoTimestamp(committed.generatedAt)) {
  process.stderr.write('freeze-layout-verify: committed verification generatedAt is not a valid ISO timestamp (fail-closed)\n');
  process.exit(1);
}
if (!report.pass) {
  process.stderr.write(`${JSON.stringify({
    error: 'FREEZE_LAYOUT_VERIFICATION_FRESH_CHECK_FAILED',
    pass: report.pass,
    failedChecks: report.failedChecks,
    errors,
    committedVerificationFileUnchanged: true,
  }, null, 2)}\n`);
  process.exit(1);
}
const freshCanonical = canonicalJsonStrict(stripVolatile(report));
const committedCanonical = canonicalJsonStrict(stripVolatile(committed));
const committedContentSha256 = sha256Text(committedCanonical);
if (freshCanonical !== committedCanonical) {
  const committedObj = stripVolatile(committed);
  const freshObj = stripVolatile(report);
  const keys = [...new Set([...Object.keys(committedObj), ...Object.keys(freshObj)])].sort(utf8Compare);
  const differingTopLevelKeys = keys.filter((k) => canonicalJsonStrict(committedObj[k]) !== canonicalJsonStrict(freshObj[k]));
  process.stderr.write(`${JSON.stringify({
    error: 'FREEZE_LAYOUT_VERIFICATION_TAMPERED_OR_STALE',
    committedVerificationFileUnchanged: true,
    committedVerificationContentSha256: committedContentSha256,
    recomputedVerificationContentSha256: reportContentSha256,
    differingTopLevelKeys,
    detail: 'Default verify mode is read-only and fail-closed: committed verification JSON differs from fresh recomputation (excluding generatedAt). Use --write only for an explicit author refresh.',
  }, null, 2)}\n`);
  process.exit(1);
}
console.log(JSON.stringify({
  pass: true,
  mode: 'verify-existing',
  matchesCommittedVerification: true,
  totalChecks: report.totalChecks,
  passedChecks: report.passedChecks,
  failedChecks: [],
  frozenModuleManifestPath: report.frozenModuleManifestPath,
  frozenModuleManifestFileSha256: report.frozenModuleManifestFileSha256,
  manifestSha256: report.manifestSha256,
  w2Rev8ResignInputsFileSha256: report.w2Rev8ResignInputsFileSha256,
  verificationContentSha256: reportContentSha256,
  committedVerificationFileSha256: sha256Buf(fs.readFileSync(committedAbs)),
  committedVerificationFileUnchanged: true,
  report: VERIFICATION_REL,
}, null, 2));
process.exit(0);

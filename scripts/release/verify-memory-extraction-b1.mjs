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
import {
  PROTECTED_FILE_PINS, ZERO_CHANGE_PROTECTED_LEDGER_SHA256,
  ROLE_POLICY_REL, ROLE_POLICY_BEFORE_SHA256, ROLE_POLICY_N1_SHA256,
  INTEGRATION_TEST_REL as CD_INTEGRATION_TEST_REL,
  INTEGRATION_TEST_BEFORE_SHA256, INTEGRATION_TEST_N1_SHA256,
  readAndValidateProtectedLedger, reverseN1IntegrationIdentifiers,
} from '../evidence/n1-protected-manifest.mjs';

const __filename = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(__filename), '..', '..');
const SCRIPT_PATH = relative(ROOT, __filename).split(sep).join('/');

const DESIGN_CONTRACT_SHA256 = '5d886fdd6e29412780ed1f98b3ca314457fa60e4e06569feef82fdf4395e8d53';
// U1 K=13 preview formula: source = 86 + K = 99; all emitted files = 4 * (86 + K) = 396.
// Final layout/counts are re-frozen only at FREEZE-LAYOUT after U1/U2/U3/N1 (N1 is post-U1).
const UNIFIED_LEXICON_MODULE_COUNT_K = 25;
const EXPECTED_SIDECAR_JS_FILES = 86 + UNIFIED_LEXICON_MODULE_COUNT_K;
const EXPECTED_SIDECAR_ALL_FILES = 4 * (86 + UNIFIED_LEXICON_MODULE_COUNT_K);
const EXPECTED_SIDECAR_ROOT_TS_FILES = 45;
const UNIFIED_LEXICON_MODULE_PATHS = Object.freeze([
  'packages/memory-runtime/src/sidecar/evidence/lexicon/blockers-core.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/decision-core.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/direction-classifier.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/engine-singleton.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/grammar-view-helpers.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/gray-core.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/gray-governance.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/hard-limits.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/hash-arena.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/index.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/integrity-credential.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/lexicon-view.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/lru-and-budget.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/pack-registry-loader.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/pack-validator.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/proposal-gate.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/proposal-store.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/rollout-state-machine.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/rules-core.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/seed-packs.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/self-learning-daemon.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/self-learning-proposer.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/step-budget.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/structure-core.ts',
  'packages/memory-runtime/src/sidecar/evidence/lexicon/tokenizer-core.ts',
]);
const UNIFIED_LEXICON_DOC_PATHS = Object.freeze([
  'docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4-final.md',
  'docs/design/0.4.0-unified-lexicon/W1-evidence-unified-lexicon-contract-v4.manifest.json',
  'docs/design/0.4.0-unified-lexicon/canonical-artifacts-ledger.json',
  'docs/design/0.4.0-unified-lexicon/G0-FORMAL-FREEZE-RECORD-20261225.json',
]);
const U1_VERIFICATION_FILES = Object.freeze([
  'docs/design/0.4.0-unified-lexicon/u1/budget-boundary-verification.json',
  'docs/design/0.4.0-unified-lexicon/u1/evaluate-candidate-200k.json',
  'docs/design/0.4.0-unified-lexicon/u1/fast-diff-5m.json',
  'docs/design/0.4.0-unified-lexicon/u1/full-diff-60k.json',
  'docs/design/0.4.0-unified-lexicon/u1/mutation-kill-report.json',
  'docs/design/0.4.0-unified-lexicon/u1/protected-golden-verification.json',
  'docs/design/0.4.0-unified-lexicon/u1/protected-layout-verification.json',
  'docs/design/0.4.0-unified-lexicon/u1/static-gate-nonweakening-report.json',
  'docs/design/0.4.0-unified-lexicon/u1/structure-diff-200k.json',
  'docs/design/0.4.0-unified-lexicon/u1/tokenizer-diff-300k.json',
  'docs/design/0.4.0-unified-lexicon/u1/90k-o2-verification.json',
  'docs/design/0.4.0-unified-lexicon/u1/verify-memory-extraction-manifest.json',
  'docs/design/0.4.0-unified-lexicon/u1/interfaces-verification.json',
  'docs/design/0.4.0-unified-lexicon/u1/jest-verification-summary.json',
  'docs/design/0.4.0-unified-lexicon/u1/clean-archive-verification.json',
  'scripts/evidence/frozen-module-manifest.preview.json',
  'scripts/evidence/protected-golden-vectors.json',
  'scripts/evidence/test-ref-p2db.mjs',
  'scripts/evidence/u1-mutation-probe.mjs',
  'scripts/evidence/u1-verify-budget.mjs',
  'scripts/evidence/u1-verify-evaluate-200k.mjs',
  'scripts/evidence/u1-verify-fast-5m.mjs',
  'scripts/evidence/u1-verify-full-diff-60k.mjs',
  'scripts/evidence/u1-build-jest-summary.mjs',
  'scripts/evidence/u1-verify-clean-archive.mjs',
  'scripts/evidence/u1-verify-interfaces.mjs',
  'scripts/evidence/u1-verify-lib.mjs',
  'scripts/evidence/u1-verify-mutations.mjs',
  'scripts/evidence/u1-verify-o2-90k.mjs',
  'scripts/evidence/u1-verify-protected-and-layout.mjs',
  'scripts/evidence/u1-verify-protected-golden.mjs',
  'scripts/evidence/u1-verify-static-gate-nonweakening.mjs',
  'scripts/evidence/u1-verify-structure-200k.mjs',
  'scripts/evidence/u1-verify-tokenizer-300k.mjs',
  'scripts/evidence/zero-change-protected-files.json',
]);
const N1_VERIFICATION_FILES = Object.freeze([
  'scripts/evidence/n1-naming-mapping-table.json',
  'scripts/evidence/n1-unified-lexicon-v4.schema.json',
  'scripts/evidence/n1-verify-gn1-naming.mjs',
  'docs/design/0.4.0-unified-lexicon/n1/gn1-naming-gate-report.json',
  'docs/design/0.4.0-unified-lexicon/n1/naming-migration-ledger.json',
  'docs/design/0.4.0-unified-lexicon/n1/n1-verification-summary.json',
  'docs/design/0.4.0-unified-lexicon/n1/jest-verification-summary.json',
  'docs/design/0.4.0-unified-lexicon/n1/unified-lexicon-v4.schema.json',
  'docs/design/0.4.0-unified-lexicon/n1/category-registry.json',
  'docs/design/0.4.0-unified-lexicon/n1/CD-N1-01-chief-decision-20261228.md',
  'docs/design/0.4.0-unified-lexicon/n1/track-b-p1-1-attack-reproduction.json',
  'scripts/evidence/n1-build-evidence.mjs',
  'scripts/evidence/n1-protected-manifest.mjs',
]);
const U2_VERIFICATION_FILES = Object.freeze([
  'docs/design/0.4.0-unified-lexicon/u2/64mb-heap-gate.json',
  'docs/design/0.4.0-unified-lexicon/u2/budget-lru-verification.json',
  'docs/design/0.4.0-unified-lexicon/u2/chief-decision-windows-posix-mode-20261228.md',
  'docs/design/0.4.0-unified-lexicon/u2/clean-archive-verification.json',
  'docs/design/0.4.0-unified-lexicon/u2/credential-verification.json',
  'docs/design/0.4.0-unified-lexicon/u2/dco-mit-policy-verification.json',
  'docs/design/0.4.0-unified-lexicon/u2/differential-verification.json',
  'docs/design/0.4.0-unified-lexicon/u2/g-u2-1-pack-registry-loader.json',
  'docs/design/0.4.0-unified-lexicon/u2/g-u2-2-budget-termination.json',
  'docs/design/0.4.0-unified-lexicon/u2/g-u2-3-hash-arena-string-arena.json',
  'docs/design/0.4.0-unified-lexicon/u2/g-u2-4-byte-accountant-lru-gc.json',
  'docs/design/0.4.0-unified-lexicon/u2/g-u2-5-credential-dco-mit-purity.json',
  'docs/design/0.4.0-unified-lexicon/u2/o6-real-branch-diff-verification.json',
  'docs/design/0.4.0-unified-lexicon/u2/gunzip-bomb-verification.json',
  'docs/design/0.4.0-unified-lexicon/u2/jest-verification-summary.json',
  'docs/design/0.4.0-unified-lexicon/u2/layout-verification.json',
  'docs/design/0.4.0-unified-lexicon/u2/u2-control-plane-verification-summary.json',
  'docs/design/0.4.0-unified-lexicon/u2/u2-verification-summary.json',
  'docs/design/0.4.0-unified-lexicon/u2/verify-mcp-publish-verification.json',
  'docs/design/0.4.0-unified-lexicon/u2/verify-memory-extraction-manifest.json',
  'scripts/evidence/u2-build-evidence-summary.mjs',
  'scripts/evidence/u2-build-jest-summary.mjs',
  'scripts/evidence/u2-verify-control-plane.mjs',
  'scripts/evidence/u2-verify-differential.mjs',
]);
const U3_VERIFICATION_FILES = Object.freeze([
  'docs/design/0.4.0-unified-lexicon/u3/g-u3-1-t2-gray-noninterference-o4.json',
  'docs/design/0.4.0-unified-lexicon/u3/g-u3-2-privacy-six-gates-impact-hint.json',
  'docs/design/0.4.0-unified-lexicon/u3/g-u3-3-t1-closed-transforms-22-counterexamples-protected-golden.json',
  'docs/design/0.4.0-unified-lexicon/u3/g-u3-4-rollout-state-machine-fault-injection-storage.json',
  'docs/design/0.4.0-unified-lexicon/u3/g-u3-5-p1-4-credential-0600-hmac-ajv-proof-rerun.json',
  'docs/design/0.4.0-unified-lexicon/u3/layout-verification.json',
  'docs/design/0.4.0-unified-lexicon/u3/jest-verification-summary.json',
  'docs/design/0.4.0-unified-lexicon/u3/clean-archive-verification.json',
  'docs/design/0.4.0-unified-lexicon/u3/differential-verification.json',
  'docs/design/0.4.0-unified-lexicon/u3/verify-memory-extraction-manifest.json',
  'docs/design/0.4.0-unified-lexicon/u3/u3-verification-summary.json',
  'docs/design/0.4.0-unified-lexicon/u3/u3-verification-report.md',
  'scripts/evidence/u3-verify-self-learning.mjs',
  'scripts/evidence/u3-build-evidence-summary.mjs',
  'scripts/evidence/u3-build-jest-summary.mjs',
  'scripts/evidence/u3-verify-differential.mjs',
]);
// FREEZE-LAYOUT formal frozen layout/counts manifest + verification evidence/scripts (final authority).
const FREEZE_LAYOUT_VERIFICATION_FILES = Object.freeze([
  'docs/design/0.4.0-unified-lexicon/freeze-layout/frozen-module-manifest.json',
  'docs/design/0.4.0-unified-lexicon/freeze-layout/freeze-layout-verification.json',
  'docs/design/0.4.0-unified-lexicon/freeze-layout/freeze-layout-negative-cases.json',
  'docs/design/0.4.0-unified-lexicon/freeze-layout/w2-rev8-resign-inputs.json',
  'docs/design/0.4.0-unified-lexicon/freeze-layout/README.md',
  'scripts/evidence/freeze-layout.mjs',
  'scripts/evidence/freeze-layout-verify.mjs',
  'scripts/evidence/freeze-layout-negative-cases.mjs',
]);
const U1_CI_WORKFLOW_REL = '.github/workflows/ci.yml';
const U1_CI_WORKFLOW_SHA256 = '16ad03052945a8d19fe91db3c67c26680fa8922f7aae4d584af77a112c4c9bc7';
const U1_CI_SCOPE_FILES = Object.freeze([
  U1_CI_WORKFLOW_REL,
]);
const UNIFIED_LEXICON_CONTRACT_REL = UNIFIED_LEXICON_DOC_PATHS[0];
const UNIFIED_LEXICON_CONTRACT_SHA256 = '9878b3ad7df7aacab9129a0726dcf1c7967aa8a0bc06b01dfcfdb73790cb79e8';
const FROZEN_LAYOUT_MANIFEST_REL = 'docs/design/0.4.0-unified-lexicon/freeze-layout/frozen-module-manifest.json';
const FROZEN_LAYOUT_MANIFEST_SHA256 = '6202ce98142825f8866fc8c8283d2bad274fa0abe55d5ff3a447f1114da5720d';
const FROZEN_LAYOUT_MANIFEST_SELF_SHA256 = 'e706d39f418721490a0578cfc5e680627d4325b89181159c2eb73854722a6d4d';
const FROZEN_LAYOUT_W2_REL = 'docs/design/0.4.0-unified-lexicon/freeze-layout/w2-rev8-resign-inputs.json';
const FROZEN_LAYOUT_W2_FILE_SHA256 = '8956f64be2a57b84d80a9eb8b347bedea25b01df534332e72902f9ab53adeaba';
const FROZEN_LAYOUT_VERIFICATION_REL = 'docs/design/0.4.0-unified-lexicon/freeze-layout/freeze-layout-verification.json';
const FROZEN_LAYOUT_VERIFICATION_CONTENT_SHA256 = '490dd19dba271d345432c0d9ca2cf07dd183b092d67a72d4af2b2ec921988e90';
const FROZEN_LAYOUT_CHECK_IDS = Object.freeze([
  'manifest-status-final-self-hash-and-contract-sha',
  'frozen-runtime-commit-tree-and-evidence-semantics',
  'frozen-lexicon-k25-paths-strict-utf8-sort-and-sha256',
  'sidecar-root-45-zero-new-ts-and-all-111-sidecar-ts-unchanged',
  'computed-counts-k25-111-444-dist-444-root45-and-formula-family',
  'jest-15-evidence-suites-272-tests-sha-and-cross-platform-counts',
  'protected-10-files-sha-root-contract-docs-fixtures-pins-unchanged',
  'n1-honest-history-71-of-71-mapping-table-historical-semantics-preserved',
  'post-freeze-new-runtime-ts-modules-zero-and-runtime-slice-unchanged',
  'w2-rev8-resign-inputs-complete-actual-value-pack-and-external-file',
  'u3-layout-counts-consistent-with-final-manifest-historical-temporary-descriptions-preserved',
]);
const FROZEN_LAYOUT_W2_ITEM_KEYS = Object.freeze([
  'item1_finalFrozenCommitAndTree',
  'item2_frozenModulePathsAndHashes',
  'item3_sidecarRootProof',
  'item4_computedCounts',
  'item5_jestSuiteHashesAndExpectedCounts',
  'item6_zeroChangeProtectedFiles',
  'item7_contractV4',
  'item8_n1PinMigrationLedgerAndMappingTable',
]);
const FROZEN_RUNTIME_COMMIT_SHA = '74d09bc7917e5aa86a1c01aae56782c8f65e1791';
const FROZEN_RUNTIME_TREE_SHA = '16406bed283286c311e04d8c60c6ba330c39af3a';
const COMMAND_LOG = [];
const FIXTURES = Object.freeze([
  { name: 'b1-r12-redaction-b1-rules-1.json', sha256: 'fa70430fe7b29293a89d7c04879dd38e50a367819e26970391ac03efb018208c' },
  { name: 'b1-r10-tuple-allowlist-v1.json', sha256: '38805d3b2fde314208cc77b1dc6a14b5e6a05fa6c8dd64d66f5fd2a2b8ae944e' },
  { name: 'b1-r10-normalization-vectors.json', sha256: 'dd3562e1b387750728a34f7980ce83e4657f2ea980e23477d6055b9b9f6429ae' },
  { name: 'b1-r10-hmac-canonical-vectors.json', sha256: '0cc3db1a4788cb5dc31e59a47f4f46f3a849cae95c0dd888b72442f5277b2cd9' },
]);

// W1 evidence-engine scope/pin constants. These bind the real git base and
// the sole authorized integration-test tuple patch without importing any W2
// module or accepting a pre-verified integration shortcut.
const W1_GIT_BASE = '6c876a74cdcf62f6a3f6f4a4e5267d5c89931b40';
// U1 scope whitelist: original 17 W1 files + frozen v4 docs + K=13 lexicon modules + U1 verification scripts/evidence.
// N1 is a separate post-U1 slice; it must update generic names/tests and re-sign layout/counts after U1.
const W1_AUTHORIZED_FILES_17 = Object.freeze([
  'packages/memory-runtime/src/sidecar/evidence/types.ts',
  'packages/memory-runtime/src/sidecar/evidence/grammar.ts',
  'packages/memory-runtime/src/sidecar/evidence/tokenizer.ts',
  'packages/memory-runtime/src/sidecar/evidence/structure.ts',
  'packages/memory-runtime/src/sidecar/evidence/blockers.ts',
  'packages/memory-runtime/src/sidecar/evidence/rules.ts',
  'packages/memory-runtime/src/sidecar/evidence/decision.ts',
  'packages/memory-runtime/src/sidecar/evidence.ts',
  ...UNIFIED_LEXICON_MODULE_PATHS,
  'packages/memory-runtime/src/sidecar/role-policy.ts',
  'packages/memory-runtime/src/sidecar/b1-ingest.ts',
  'packages/memory-runtime/src/sidecar/candidates.ts',
  'packages/memory-runtime/src/sidecar/ingest.ts',
  'packages/memory-runtime/src/sidecar/recall.ts',
  'packages/memory-runtime/src/sidecar/index.ts',
  'packages/memory-runtime/tests/sidecar/b1-evidence-role.test.ts',
  'packages/memory-runtime/tests/sidecar/evidence-datasheet.test.ts',
  'packages/memory-runtime/tests/sidecar/evidence-properties.test.ts',
  'packages/memory-runtime/tests/sidecar/evidence-static-gate.test.ts',
  'packages/memory-runtime/tests/sidecar/evidence-perf.test.ts',
  'scripts/release/verify-memory-extraction-b1.mjs',
  'tests/integration/memory-extraction-b1/verify-runner.test.mjs',
  'tests/integration/memory-extraction-b1/b1-pr2-integration.test.mjs',
  ...UNIFIED_LEXICON_MODULE_PATHS,
  ...UNIFIED_LEXICON_DOC_PATHS,
  ...U1_VERIFICATION_FILES,
  ...N1_VERIFICATION_FILES,
  ...U1_CI_SCOPE_FILES,
  // U2 control-plane modules/tests/evidence/scripts/startup integration (temporary K=18; not FREEZE-LAYOUT).
  'packages/memory-runtime/src/sidecar/runtime/startup.ts',
  'packages/memory-runtime/package.json',
  'package-lock.json',
  'packages/memory-runtime/tests/sidecar/evidence-u2-pack-registry-loader.test.ts',
  'packages/memory-runtime/tests/sidecar/evidence-u2-perf.test.ts',
  'scripts/evidence/verify-external-pack-release-policy-ci.mjs',
  ...U2_VERIFICATION_FILES,
  // U3 self-learning modules/tests/evidence/scripts (temporary K=25; not FREEZE-LAYOUT).
  'packages/memory-runtime/tests/sidecar/evidence-u3-self-learning.test.ts',
  'packages/memory-runtime/tests/sidecar/evidence-u3-store-rollout-daemon.test.ts',
  'packages/memory-runtime/tests/sidecar/evidence-u3-perf.test.ts',
  ...U3_VERIFICATION_FILES,
  // FREEZE-LAYOUT formal manifest/scripts/evidence (final layout/counts freeze).
  ...FREEZE_LAYOUT_VERIFICATION_FILES,
]);
const W1_INTEGRATION_TEST_REL = 'tests/integration/memory-extraction-b1/b1-pr2-integration.test.mjs';
const W1_INTEGRATION_BASE_SHA256 = '7cedbeaee9cac78a5344a98ad8026dfaaaf58bdfb96df392422b0ef2390e6cf7';
const W1_INTEGRATION_PATCHED_SHA256 = '4545141217799aad441e8a8f6db8420b155206f786f8e6f386b720f9dd48a6e9';
const W1_INTEGRATION_N1_SHA256 = '3fa9bf2b626c6044fac1f0a845a147ebdf622a6daeb92393dc1e29be276b85b2';
const U1_BASELINE_COMMIT = '5f55d1d39636114cbca6a3cadbd0eb158008237b';
const W1_ROLE_POLICY_BASE_SHA256 = '73c94a7a95c2169a928f50dbd875502978a1d3fb47bd33c7b89252796de878f0';
const W1_AB_TEST_REL = 'tests/mcp/memory-capability-ab.test.mjs';
const W1_AB_TEST_SHA256 = '44d9e9c0a6e06b9a86f6cdb1100a1c4dc1dad653c5c9e2bd5ab284ec7edeb18a';
const W1_NORMALIZATION_REL = 'packages/memory-runtime/src/sidecar/normalization.ts';
const W1_NORMALIZATION_SHA256 = '301d2beaf52aa498f6e476ec691190d4db492b49ba068ae92d62300dbbd3c3d0';
const W1_EVIDENCE_DECISION_REL = 'packages/memory-runtime/src/sidecar/evidence/decision.ts';
// Base tree hash excluding the authorized U1 file set (including .github/workflows/ci.yml added by the 35m CI timeout fix).
const W1_BASE_NON_AUTHORIZED_TREE_SHA256 = 'dfd6fb77e4b64b7266b095dc7c34e199b36619800b8c503179b0c60cfeac8bca';
// Packaging scope files added to the whitelist for the U2 ajv runtime dependency fix.
// Whitelist path authorization alone is insufficient: both files must remain
// byte-identical to the reviewed packaging fix in repo-clean and clean-archive paths.
const MEMORY_RUNTIME_PACKAGE_JSON_REL = 'packages/memory-runtime/package.json';
const MEMORY_RUNTIME_PACKAGE_JSON_SHA256 = '2c59aba5c3b4acca989658569c2e07ea7d329c04c514239d4f40ce88e55ad699';
const PACKAGE_LOCK_REL = 'package-lock.json';
const PACKAGE_LOCK_SHA256 = '3d92ee42fa7594f2d0773cf45bd8f3cf523cd6548ea10840b64425c7a5b5de4c';
const W1_OLD_TUPLE_LINE = "      ['predicate_quote_mismatch', { entity: 'user', preferenceType: 'editor', value: 'a text tool' }, 'I use a text tool'],";
const W1_NEW_TUPLE_LINE = "      ['pasted_external_content_untrusted', { entity: 'user', preferenceType: 'editor', value: 'a text tool' }, 'I use a text tool'],";
const W1_OLD_NEXT_ID_LINE = "  return `${prefix}_${seq}_${Date.now().toString(36)}`;";
const W1_NEW_NEXT_ID_LINE = "  return `${prefix}_${seq}_${Date.now().toString(10).slice(-9)}`;";
const W1_LOOP_END_ANCHOR = "      assertCase(`tuple:${expected}`, !r.ok && (r.reason === expected || (expected === 'ascii_boundary' && (r.reason === 'predicate_quote_mismatch' || r.reason === 'pasted_external_content_untrusted'))));\n    }\n";
const W1_NEXT_ANCHOR = '    const legacyP2TupleEntry = {';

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
  'packages/memory-runtime/src/sidecar/evidence/types.ts',
  'packages/memory-runtime/src/sidecar/evidence/grammar.ts',
  'packages/memory-runtime/src/sidecar/evidence/tokenizer.ts',
  'packages/memory-runtime/src/sidecar/evidence/structure.ts',
  'packages/memory-runtime/src/sidecar/evidence/blockers.ts',
  'packages/memory-runtime/src/sidecar/evidence/rules.ts',
  'packages/memory-runtime/src/sidecar/evidence/decision.ts',
  'packages/memory-runtime/src/sidecar/evidence.ts',
  ...UNIFIED_LEXICON_MODULE_PATHS,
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
    verifyB1W2: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--manifest') args.manifest = argv[++index] ?? null;
    else if (arg === '--fixtures-dir') args.fixturesDir = resolve(argv[++index] ?? '');
    else if (arg === '--dist-dir') args.distDir = resolve(argv[++index] ?? '');
    else if (arg === '--contract') args.contract = resolve(argv[++index] ?? '');
    else if (arg === '--assert-negative-control') args.assertNegativeControl = true;
    else if (arg === '--verify-b1-w2') args.verifyB1W2 = true;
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

function gitText(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function gitBuffer(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
}

function gitRefExists(ref) {
  return spawnSync('git', ['cat-file', '-e', ref], { cwd: ROOT }).status === 0;
}

const POST_FREEZE_LEDGER_REL = 'docs/design/0.4.0-unified-lexicon/freeze-layout/post-freeze-content-resign-ledger.json';
const POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256 = '1d3b2ce367996f0fa723f18522c8e65aee0f222644af3f0cee402da4ffd2bc96';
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

const W2_ADDITIONAL_AUTHORIZED_FILES = Object.freeze([
  "docs/design/0.4.0-unified-lexicon/freeze-layout/post-freeze-content-resign-ledger.json",
  "packages/mcp/src/capability-ledgers.mjs",
  "packages/mcp/src/capability-receipt-ledger.mjs",
  "packages/mcp/src/config.mjs",
  "packages/mcp/src/deletion-ledger.mjs",
  "packages/mcp/src/deletion-origin-v2.mjs",
  "packages/mcp/src/ledger-jsonl.mjs",
  "packages/mcp/src/memory-capability.mjs",
  "packages/mcp/src/serve.mjs",
  "packages/memory-runtime/src/runtime/local-store.ts",
  "packages/memory-runtime/src/runtime/types.ts",
  "packages/memory-runtime/src/sidecar/capability-client.ts",
  "packages/memory-runtime/src/sidecar/outbox-replayer.ts",
  "packages/memory-runtime/src/sidecar/outbox/codec.ts",
  "packages/memory-runtime/src/sidecar/outbox/host.ts",
  "packages/memory-runtime/src/sidecar/outbox/intents-replacement.ts",
  "packages/memory-runtime/src/sidecar/outbox/mutations.ts",
  "packages/memory-runtime/src/sidecar/outbox/replay.ts",
  "packages/memory-runtime/src/sidecar/outbox/types.ts",
  "packages/memory-runtime/src/sidecar/server.ts",
  "packages/memory-runtime/src/sidecar/settlement.ts",
  "packages/memory-runtime/tests/sidecar/deletion-mirror.test.mjs",
  "packages/memory-runtime/tests/sidecar/deletion-origin-v2.test.mjs",
  "packages/memory-runtime/tests/sidecar/deletion-outbox-ingest.test.mjs",
  "packages/memory-runtime/tests/sidecar/deletion-performance.test.mjs",
  "packages/memory-runtime/tests/sidecar/evidence-observability-metrics.test.mjs",
  "packages/memory-runtime/tests/sidecar/evidence-segmenter-port.test.mjs",
  "packages/memory-runtime/tests/sidecar/evidence-trust-score-matrix.test.mjs",
  "packages/memory-runtime/tests/sidecar/extraction-batch-ledger.test.mjs",
  "packages/opencode-plugin/extraction-spool.js",
  "packages/opencode-plugin/index.js",
  "src/core/GraphStore.ts",
  "src/mebular.ts",
  "src/memory/MemoryService.ts",
  "src/sync/apply.ts",
  "src/sync/syncmgr/SyncManager.ts",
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
const W2_AUTHORIZED_SET = new Set([...W1_AUTHORIZED_FILES_17, ...W2_ADDITIONAL_AUTHORIZED_FILES]);
const W2_BASE_NON_AUTHORIZED_TREE_SHA256 = 'b129452f57e720a073f20b0aa36fccf8c8e70e935a76ad43847e18aa70f7a9ae';
const W2_MATRIX_TEST_FILES = Object.freeze([
  "packages/memory-runtime/tests/sidecar/deletion-origin-v2.test.mjs",
  "tests/mcp/deletion-origin-v2-conformance.test.mjs",
  "tests/mcp/deletion-ledger-core.test.mjs",
  "tests/mcp/capability-deletion-reliability.test.mjs",
  "tests/mcp/b1-sync-deletion-guard.test.mjs",
  "tests/mcp/memory-capability-ab.test.mjs",
  "packages/memory-runtime/tests/sidecar/deletion-mirror.test.mjs",
  "packages/memory-runtime/tests/sidecar/extraction-batch-ledger.test.mjs",
  "packages/memory-runtime/tests/sidecar/deletion-outbox-ingest.test.mjs",
  "packages/memory-runtime/tests/sidecar/deletion-performance.test.mjs",
  "tests/integration/w2-deletion/b1-w2-sidecar-e2e.test.mjs",
  "tests/opencode-plugin/b1-extraction-runtime.test.mjs",
  "tests/integration/w2-deletion/b1-w2-three-process-e2e.test.mjs"
]);
const W2_EXPECTED_MATRIX_COUNT = 13;
const PR4_LEDGER_STAGE_ACTIVE = true;
const FREEZE_LAYOUT_NEGATIVE_CASES_SCRIPT_SHA256 = '071fa8075b1fc065198fe012f5ef15f809a41ddf6fb8bbb9b5de53b6098ceffc';

function pfThrow(message) { assert(false, message); }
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
  if (!pfIsPlainObject(ledger)) pfThrow('POST_FREEZE_LEDGER_SCHEMA_INVALID:root-not-object');
  if (!pfKeysExact(ledger, ['schemaVersion', 'frozenRuntimeCommitSha', 'frozenRuntimeTreeSha', 'frozenModuleManifestFileSha256', 'highestApprovedSliceOrder', 'modifiedFiles', 'addedNonTsFiles'])) {
    pfThrow('POST_FREEZE_LEDGER_SCHEMA_INVALID:top-keys');
  }
  if (ledger.schemaVersion !== 'post-freeze-content-resign-ledger-v1'
    || ledger.frozenRuntimeCommitSha !== FROZEN_RUNTIME_COMMIT_SHA
    || ledger.frozenRuntimeTreeSha !== FROZEN_RUNTIME_TREE_SHA
    || ledger.frozenModuleManifestFileSha256 !== FROZEN_LAYOUT_MANIFEST_SHA256) {
    pfThrow('POST_FREEZE_LEDGER_SCHEMA_INVALID:const-fields');
  }
  if (typeof ledger.highestApprovedSliceOrder !== 'number' || !Number.isSafeInteger(ledger.highestApprovedSliceOrder)
    || ledger.highestApprovedSliceOrder < 1 || ledger.highestApprovedSliceOrder > 5) {
    pfThrow('POST_FREEZE_LEDGER_SCHEMA_INVALID:highest-order');
  }
  if (!Array.isArray(ledger.modifiedFiles) || !Array.isArray(ledger.addedNonTsFiles)) {
    pfThrow('POST_FREEZE_LEDGER_SCHEMA_INVALID:arrays');
  }
  for (const entry of ledger.modifiedFiles) {
    if (!pfIsPlainObject(entry) || !pfKeysExact(entry, ['path', 'baseSha256AtFrozenRuntime', 'approvedSha256', 'slice', 'sliceOrder', 'scopeKind'])) {
      pfThrow('POST_FREEZE_LEDGER_SCHEMA_INVALID:modified-keys');
    }
    if (!pfValidLedgerPath(entry.path)) pfThrow(`POST_FREEZE_LEDGER_PATH_INVALID:${String(entry.path)}`);
    if (!pfHex64(entry.baseSha256AtFrozenRuntime) || !pfHex64(entry.approvedSha256)) pfThrow('POST_FREEZE_LEDGER_SCHEMA_INVALID:modified-sha');
    if (!pfSliceEnum(entry.slice)) pfThrow('POST_FREEZE_LEDGER_SCHEMA_INVALID:slice');
    if (typeof entry.sliceOrder !== 'number' || !Number.isSafeInteger(entry.sliceOrder) || entry.sliceOrder < 1 || entry.sliceOrder > 5) pfThrow('POST_FREEZE_LEDGER_SCHEMA_INVALID:sliceOrder');
    if (!POST_FREEZE_SCOPE_KINDS.includes(entry.scopeKind)) pfThrow('POST_FREEZE_LEDGER_SCHEMA_INVALID:scopeKind');
  }
  for (const entry of ledger.addedNonTsFiles) {
    if (!pfIsPlainObject(entry) || !pfKeysExact(entry, ['path', 'sha256', 'slice', 'sliceOrder'])) {
      pfThrow('POST_FREEZE_LEDGER_SCHEMA_INVALID:added-keys');
    }
    if (!pfValidLedgerPath(entry.path)) pfThrow(`POST_FREEZE_LEDGER_PATH_INVALID:${String(entry.path)}`);
    if (!pfHex64(entry.sha256)) pfThrow('POST_FREEZE_LEDGER_SCHEMA_INVALID:added-sha');
    if (!pfSliceEnum(entry.slice)) pfThrow('POST_FREEZE_LEDGER_SCHEMA_INVALID:slice');
    if (typeof entry.sliceOrder !== 'number' || !Number.isSafeInteger(entry.sliceOrder) || entry.sliceOrder < 1 || entry.sliceOrder > 5) pfThrow('POST_FREEZE_LEDGER_SCHEMA_INVALID:sliceOrder');
  }
}
function pfCheckOrderingAndUniqueness(ledger) {
  const modifiedPaths = ledger.modifiedFiles.map((e) => e.path);
  const addedPaths = ledger.addedNonTsFiles.map((e) => e.path);
  for (const [label, paths] of [['modifiedFiles', modifiedPaths], ['addedNonTsFiles', addedPaths]]) {
    if (new Set(paths).size !== paths.length) pfThrow(`POST_FREEZE_LEDGER_DUPLICATE_PATH:${label}`);
    for (let i = 1; i < paths.length; i += 1) {
      const cmp = pfUtf8Compare(paths[i - 1], paths[i]);
      if (cmp === 0) pfThrow(`POST_FREEZE_LEDGER_DUPLICATE_PATH:${label}:${paths[i]}`);
      if (cmp > 0) pfThrow(`POST_FREEZE_LEDGER_UNSORTED:${label}:${paths[i]}`);
    }
  }
  const modifiedSet = new Set(modifiedPaths);
  for (const p of addedPaths) if (modifiedSet.has(p)) pfThrow(`POST_FREEZE_LEDGER_DUPLICATE_PATH:cross-array:${p}`);
  for (const p of [...modifiedPaths, ...addedPaths]) {
    if (pfIsForbiddenPath(p)) pfThrow(`POST_FREEZE_LEDGER_FORBIDDEN_PATH:${p}`);
  }
  for (const entry of ledger.addedNonTsFiles) {
    if (/\.(ts|tsx|mts|cts|d\.ts)$/i.test(entry.path)) pfThrow(`POST_FREEZE_LEDGER_ADDED_SUFFIX_INVALID:${entry.path}`);
  }
}
function pfValidateLedgerSliceAndScope(ledger) {
  for (const entry of ledger.modifiedFiles) {
    const allowed = scopeKindAllowedPaths[entry.scopeKind];
    if (!Array.isArray(allowed) || !allowed.includes(entry.path) || scopeKindByPath[entry.path] !== entry.scopeKind) {
      pfThrow(`POST_FREEZE_LEDGER_SCOPE_KIND_MISMATCH:${entry.path}`);
    }
    if (baseSha256AtFrozenRuntimeByModifiedPath[entry.path] !== entry.baseSha256AtFrozenRuntime) {
      pfThrow(`POST_FREEZE_LEDGER_BASE_SHA_MISMATCH:${entry.path}`);
    }
    if (entry.approvedSha256 === entry.baseSha256AtFrozenRuntime) {
      pfThrow(`POST_FREEZE_LEDGER_APPROVED_SHA_MISMATCH:${entry.path}`);
    }
  }
  for (const entry of ledger.addedNonTsFiles) {
    if (/\.(ts|tsx|mts|cts|d\.ts)$/i.test(entry.path)) pfThrow(`POST_FREEZE_LEDGER_ADDED_SUFFIX_INVALID:${entry.path}`);
    if (!addedNonTsAllowedPaths.includes(entry.path)) pfThrow(`POST_FREEZE_LEDGER_ADDED_UNKNOWN_PATH:${entry.path}`);
  }
  if (PR4_TOUCHED_LEDGER_PATHS.length > 1) {
    for (let i = 1; i < PR4_TOUCHED_LEDGER_PATHS.length; i += 1) {
      if (pfUtf8Compare(PR4_TOUCHED_LEDGER_PATHS[i - 1], PR4_TOUCHED_LEDGER_PATHS[i]) >= 0) pfThrow('POST_FREEZE_LEDGER_SLICE_MISMATCH:pr4-touched-order');
    }
  }
  const allEntries = [...ledger.modifiedFiles, ...ledger.addedNonTsFiles];
  const allPaths = new Set(allEntries.map((e) => e.path));
  const highest = ledger.highestApprovedSliceOrder;
  for (const entry of allEntries) {
    if (entry.sliceOrder > highest) pfThrow(`POST_FREEZE_LEDGER_SLICE_MISMATCH:order-exceeds-highest:${entry.path}`);
  }
  if (highest <= 4) {
    if (ledger.highestApprovedSliceOrder <= 4 && PR4_LEDGER_STAGE_ACTIVE !== false) pfThrow('POST_FREEZE_LEDGER_SLICE_MISMATCH:pr4-stage-flag');
    if (ledger.highestApprovedSliceOrder === 5 && PR4_LEDGER_STAGE_ACTIVE !== true) pfThrow('POST_FREEZE_LEDGER_SLICE_MISMATCH:pr4-stage-flag');
    if (PR4_TOUCHED_LEDGER_PATHS.length !== 0) pfThrow('POST_FREEZE_LEDGER_SLICE_MISMATCH:pr4-touched-must-be-empty');
    for (const entry of allEntries) {
      if (entry.slice === 'PR-4') pfThrow(`POST_FREEZE_LEDGER_SLICE_MISMATCH:pr4-label-in-w2:${entry.path}`);
      const mapped = sliceAndOrderByLedgerPath[entry.path];
      if (!mapped || entry.slice !== mapped.slice || entry.sliceOrder !== mapped.sliceOrder) {
        pfThrow(`POST_FREEZE_LEDGER_SLICE_MISMATCH:table:${entry.path}`);
      }
    }
  } else {
    if (ledger.highestApprovedSliceOrder <= 4 && PR4_LEDGER_STAGE_ACTIVE !== false) pfThrow('POST_FREEZE_LEDGER_SLICE_MISMATCH:pr4-stage-flag');
    if (ledger.highestApprovedSliceOrder === 5 && PR4_LEDGER_STAGE_ACTIVE !== true) pfThrow('POST_FREEZE_LEDGER_SLICE_MISMATCH:pr4-stage-flag');
    const touched = new Set(PR4_TOUCHED_LEDGER_PATHS);
    for (const p of touched) if (!allPaths.has(p)) pfThrow(`POST_FREEZE_LEDGER_SLICE_MISMATCH:pr4-touched-missing-entry:${p}`);
    for (const entry of allEntries) {
      if (touched.has(entry.path)) {
        if (entry.slice !== 'PR-4' || entry.sliceOrder !== 5) pfThrow(`POST_FREEZE_LEDGER_SLICE_MISMATCH:pr4-touched-label:${entry.path}`);
      } else {
        const mapped = sliceAndOrderByLedgerPath[entry.path];
        if (!mapped || entry.slice !== mapped.slice || entry.sliceOrder !== mapped.sliceOrder) {
          pfThrow(`POST_FREEZE_LEDGER_SLICE_MISMATCH:table:${entry.path}`);
        }
      }
    }
  }
}
function pfValidateLedgerDiskIdentity(ledger) {
  const candMod = Object.keys(baseSha256AtFrozenRuntimeByModifiedPath);
  for (const p of candMod) {
    if (!existsSync(join(ROOT, p))) pfThrow(`POST_FREEZE_LEDGER_MOD_CANDIDATE_DELETED:${p}`);
  }
  const actualDeviating = new Set(candMod.filter((p) => sha256File(join(ROOT, p)) !== baseSha256AtFrozenRuntimeByModifiedPath[p]));
  const ledgerModifiedSet = new Set(ledger.modifiedFiles.map((e) => e.path));
  if (!pfSetEqual(ledgerModifiedSet, actualDeviating)) pfThrow('POST_FREEZE_LEDGER_MOD_IDENTITY_MISMATCH');
  for (const entry of ledger.modifiedFiles) {
    const abs = join(ROOT, entry.path);
    if (!existsSync(abs)) pfThrow(`POST_FREEZE_LEDGER_APPROVED_SHA_MISMATCH:missing:${entry.path}`);
    const actual = sha256Buffer(readFileSync(abs));
    if (actual !== entry.approvedSha256) pfThrow(`POST_FREEZE_LEDGER_APPROVED_SHA_MISMATCH:${entry.path}`);
    if (entry.approvedSha256 === entry.baseSha256AtFrozenRuntime) pfThrow(`POST_FREEZE_LEDGER_APPROVED_SHA_MISMATCH:equal-base:${entry.path}`);
  }
  if (gitRefExists('74d09bc7917e5aa86a1c01aae56782c8f65e1791')) {
    for (const p of candMod) {
      const blobSha = sha256Buffer(gitBuffer(['show', `74d09bc7917e5aa86a1c01aae56782c8f65e1791:${p}`]));
      if (blobSha !== baseSha256AtFrozenRuntimeByModifiedPath[p]) pfThrow(`POST_FREEZE_LEDGER_BASE_SHA_HISTORY_MISMATCH:${p}`);
    }
  }
  const dueAdded = new Set(addedNonTsAllowedPaths.filter((p) => addedSliceOrderByPath[p] <= ledger.highestApprovedSliceOrder));
  const diskAdded = new Set(addedNonTsAllowedPaths.filter((p) => existsSync(join(ROOT, p))));
  const ledgerAddedSet = new Set(ledger.addedNonTsFiles.map((e) => e.path));
  for (const p of ledgerAddedSet) {
    if (!dueAdded.has(p)) pfThrow(`POST_FREEZE_LEDGER_ADDED_IDENTITY_MISMATCH:not-due:${p}`);
  }
  for (const p of dueAdded) {
    if (!ledgerAddedSet.has(p)) pfThrow(`POST_FREEZE_LEDGER_ADDED_IDENTITY_MISMATCH:required-added-missing:${p}`);
    if (!diskAdded.has(p)) pfThrow(`POST_FREEZE_LEDGER_ADDED_IDENTITY_MISMATCH:required-added-missing-on-disk:${p}`);
  }
  for (const p of diskAdded) {
    if (!dueAdded.has(p) || !ledgerAddedSet.has(p)) pfThrow(`POST_FREEZE_LEDGER_ADDED_IDENTITY_MISMATCH:future-or-extra-on-disk:${p}`);
  }
  for (const entry of ledger.addedNonTsFiles) {
    const abs = join(ROOT, entry.path);
    if (!existsSync(abs)) pfThrow(`POST_FREEZE_LEDGER_ADDED_IDENTITY_MISMATCH:missing:${entry.path}`);
    const actual = sha256Buffer(readFileSync(abs));
    if (actual !== entry.sha256) pfThrow(`POST_FREEZE_LEDGER_ADDED_SHA_MISMATCH:${entry.path}`);
  }
}
function loadAndValidatePostFreezeLedger() {
  const abs = join(ROOT, POST_FREEZE_LEDGER_REL);
  if (!existsSync(abs)) pfThrow('POST_FREEZE_LEDGER_MISSING');
  const bytes = readFileSync(abs);
  const fileSha = sha256Buffer(readFileSync(abs));
  if (fileSha !== POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256) {
    pfThrow(`POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256_MISMATCH: expected=${POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256} actual=${fileSha}`);
  }
  let ledger;
  try {
    ledger = JSON.parse(bytes.toString('utf8'));
  } catch (e) {
    pfThrow(`POST_FREEZE_LEDGER_INVALID_JSON:${String(e?.message ?? e)}`);
  }
  pfValidateLedgerStructure(ledger);
  const expectedOrder = (() => {
    const m = W2_EXPECTED_MATRIX_COUNT;
    if (PR4_LEDGER_STAGE_ACTIVE === false) {
      if (m === 3) return 1;
      if (m === 6) return 2;
      if (m === 11) return 3;
      if (m === 13) return 4;
      return -1;
    }
    if (PR4_LEDGER_STAGE_ACTIVE === true) {
      if (m === 13) return 5;
      return -1;
    }
    return -1;
  })();
  if (expectedOrder === -1 || ledger.highestApprovedSliceOrder !== expectedOrder) {
    pfThrow(`POST_FREEZE_LEDGER_HIGHEST_ORDER_MISMATCH: expected=${expectedOrder} actual=${String(ledger.highestApprovedSliceOrder)}`);
  }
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

let verifiedPostFreezeLedgerCache = null;
function getVerifiedPostFreezeLedger() {
  if (verifiedPostFreezeLedgerCache === null) verifiedPostFreezeLedgerCache = loadAndValidatePostFreezeLedger();
  return verifiedPostFreezeLedgerCache;
}

function w1NonAuthorizedTreeEntries(ref, authorizedSet = W2_AUTHORIZED_SET) {
  const raw = gitText(['ls-tree', '-r', '-z', '--full-tree', ref]);
  const authorized = authorizedSet instanceof Set ? authorizedSet : new Set(authorizedSet);
  const entries = [];
  for (const entry of raw.split('\0')) {
    if (!entry) continue;
    const tab = entry.indexOf('\t');
    const path = tab >= 0 ? entry.slice(tab + 1) : '';
    if (!authorized.has(path)) entries.push({ raw: entry, path });
  }
  // Ignored paths are absent from a fresh `git init && git add .` archive
  // (e.g. tracked log files skipped by .gitignore); exclude them uniformly.
  const ignoreProbe = spawnSync('git', ['check-ignore', '--no-index', '--stdin'], {
    cwd: ROOT,
    encoding: 'utf8',
    input: `${entries.map((entry) => entry.path).join('\n')}\n`,
    maxBuffer: 64 * 1024 * 1024,
  });
  const ignored = new Set(String(ignoreProbe.stdout ?? '').split('\n').filter(Boolean));
  return entries.filter((entry) => !ignored.has(entry.path)).map((entry) => entry.raw).sort();
}

function w1RevertTupleIntegrationPatch(patchedText) {
  const pIdx = patchedText.indexOf(W1_NEW_TUPLE_LINE);
  const loopEnd = patchedText.indexOf(W1_LOOP_END_ANCHOR) + W1_LOOP_END_ANCHOR.length;
  const nextStart = patchedText.indexOf(W1_NEXT_ANCHOR);
  assert(pIdx >= 0 && loopEnd > 0 && nextStart > loopEnd, 'W1 tuple patch anchors for byte-revert');
  assert(patchedText.split(W1_NEW_NEXT_ID_LINE).length - 1 === 1, 'W1 nextId patch anchor for byte-revert');
  const tupleReverted = patchedText.slice(0, pIdx)
    + W1_OLD_TUPLE_LINE
    + patchedText.slice(pIdx + W1_NEW_TUPLE_LINE.length, loopEnd)
    + patchedText.slice(nextStart);
  const nextIdIdx = tupleReverted.indexOf(W1_NEW_NEXT_ID_LINE);
  assert(nextIdIdx >= 0, 'W1 nextId patch line present for byte-revert');
  return tupleReverted.slice(0, nextIdIdx)
    + W1_OLD_NEXT_ID_LINE
    + tupleReverted.slice(nextIdIdx + W1_NEW_NEXT_ID_LINE.length);
}

function w1TupleIntegrationPatchConstraint(baseText, patchedText) {
  const checks = {};
  const record = (name, cond) => {
    checks[name] = Boolean(cond);
    return Boolean(cond);
  };
  const baseOldOnce = record('baseHasExactOldLineOnce', typeof baseText === 'string' && baseText.split(W1_OLD_TUPLE_LINE).length - 1 === 1);
  const patchedNewOnce = record('patchedHasExactNewLineOnce', typeof patchedText === 'string' && patchedText.split(W1_NEW_TUPLE_LINE).length - 1 === 1);
  const patchedOldGone = record('patchedHasNoOldTupleLine', typeof patchedText === 'string' && !patchedText.includes(W1_OLD_TUPLE_LINE));
  const baseOldNextIdOnce = record('baseHasExactOldNextIdLineOnce', typeof baseText === 'string' && baseText.split(W1_OLD_NEXT_ID_LINE).length - 1 === 1);
  const patchedNewNextIdOnce = record('patchedHasExactNewNextIdLineOnce', typeof patchedText === 'string' && patchedText.split(W1_NEW_NEXT_ID_LINE).length - 1 === 1);
  const patchedOldNextIdGone = record('patchedHasNoOldNextIdLine', typeof patchedText === 'string' && !patchedText.includes(W1_OLD_NEXT_ID_LINE));
  const anchorsOk = record('tupleLoopAnchorsPresentOnce', typeof patchedText === 'string'
    && patchedText.split(W1_LOOP_END_ANCHOR).length - 1 === 1
    && patchedText.split(W1_NEXT_ANCHOR).length - 1 === 1
    && baseText.split(W1_LOOP_END_ANCHOR).length - 1 === 1
    && baseText.split(W1_NEXT_ANCHOR).length - 1 === 1);
  let revertedEqual = false;
  let addedSlice = '';
  if (patchedNewOnce && patchedNewNextIdOnce && anchorsOk) {
    const pIdx = patchedText.indexOf(W1_NEW_TUPLE_LINE);
    const loopEnd = patchedText.indexOf(W1_LOOP_END_ANCHOR) + W1_LOOP_END_ANCHOR.length;
    const nextStart = patchedText.indexOf(W1_NEXT_ANCHOR);
    const nextIdIdx = patchedText.indexOf(W1_NEW_NEXT_ID_LINE);
    if (loopEnd <= nextStart && pIdx < loopEnd && nextIdIdx >= 0) {
      addedSlice = patchedText.slice(loopEnd, nextStart);
      const tupleReverted = patchedText.slice(0, pIdx)
        + W1_OLD_TUPLE_LINE
        + patchedText.slice(pIdx + W1_NEW_TUPLE_LINE.length, loopEnd)
        + patchedText.slice(nextStart);
      const revertedNextIdIdx = tupleReverted.indexOf(W1_NEW_NEXT_ID_LINE);
      revertedEqual = revertedNextIdIdx >= 0
        && (tupleReverted.slice(0, revertedNextIdIdx)
          + W1_OLD_NEXT_ID_LINE
          + tupleReverted.slice(revertedNextIdIdx + W1_NEW_NEXT_ID_LINE.length)) === baseText;
    }
  }
  record('byteRevertEqualityOnlyLineEditsPlusOneInsert', revertedEqual);
  const addedLineCount = addedSlice.length ? addedSlice.replace(/\n$/u, '').split('\n').length : 0;
  const addedBounded = record('addedBlockNonEmptyBoundedLines', addedSlice.length > 0 && addedLineCount >= 3 && addedLineCount <= 24);
  const noAssertCase = record('addedBlockNeverTouchesResultsCounter', !addedSlice.includes('assertCase(') && !addedSlice.includes('results.push('));
  const oneEvalOneExpect = record('addedBlockSingleTupleNegativeEvalAndExpect',
    (addedSlice.match(/evaluateB1Candidate\(/gu) || []).length === 1
    && (addedSlice.match(/\bexpect\(/gu) || []).length === 1
    && addedSlice.includes('predicate_quote_mismatch')
    && addedSlice.includes('.toBe(true)')
    && addedSlice.includes('!'));
  const noSkipOrIt = record('addedBlockNoSkipNoImportNoDescribeIt',
    !addedSlice.includes('.skip')
    && !addedSlice.includes('it.skip')
    && !addedSlice.includes('import ')
    && !addedSlice.includes('require(')
    && !/\bdescribe\s*\(|\bit\s*\(/u.test(addedSlice));
  const count48Untouched = record('fortyEightResultsCountPinByteIdenticalUntouched',
    typeof patchedText === 'string'
    && patchedText.split('    expect(results).toHaveLength(48);').length - 1 === 1
    && baseText.split('    expect(results).toHaveLength(48);').length - 1 === 1);
  const tupCasesSix = record('tupCasesArrayStillSixEntries', (() => {
    const match = /const tupCases = \[([\s\S]*?)\n\s{4}\];/u.exec(patchedText || '');
    if (!match) return false;
    return match[1].split('\n').filter((line) => line.trim().startsWith("['")).length === 6;
  })());
  const ok = baseOldOnce && patchedNewOnce && patchedOldGone
    && baseOldNextIdOnce && patchedNewNextIdOnce && patchedOldNextIdGone
    && anchorsOk && revertedEqual && addedBounded
    && noAssertCase && oneEvalOneExpect && noSkipOrIt && count48Untouched && tupCasesSix;
  return { ok, checks, addedLineCount };
}

function w1RevertN1IntegrationIdentifierRename(patchedText) {
  return patchedText
    .replaceAll('computeEvidenceSourceChunkId', 'computeB1SourceChunkId')
    .replaceAll('evaluateEvidenceCandidate', 'evaluateB1Candidate');
}

function verifyFrozenLayoutManifest() {
  const abs = join(ROOT, FROZEN_LAYOUT_MANIFEST_REL);
  assert(existsSync(abs), `FREEZE_LAYOUT_MANIFEST_MISSING:${FROZEN_LAYOUT_MANIFEST_REL}`);
  const bytes = readFileSync(abs);
  const fileSha = sha256Buffer(bytes);
  assert(fileSha === FROZEN_LAYOUT_MANIFEST_SHA256,
    `FREEZE_LAYOUT_MANIFEST_SHA256_MISMATCH: expected=${FROZEN_LAYOUT_MANIFEST_SHA256} actual=${fileSha}`);
  const manifest = JSON.parse(bytes.toString('utf8'));
  assert(manifest.status === 'final-frozen-layout-v1', `FREEZE_LAYOUT_STATUS_INVALID:${String(manifest.status)}`);
  const selfCore = { ...manifest };
  delete selfCore.manifestSha256;
  delete selfCore.w2Rev8ResignInputs;
  const recomputedSelf = sha256Buffer(Buffer.from(canonicalJsonStrict(selfCore), 'utf8'));
  assert(manifest.manifestSha256 === FROZEN_LAYOUT_MANIFEST_SELF_SHA256 && recomputedSelf === FROZEN_LAYOUT_MANIFEST_SELF_SHA256,
    `FREEZE_LAYOUT_MANIFEST_SELF_SHA256_MISMATCH: expected=${FROZEN_LAYOUT_MANIFEST_SELF_SHA256} actual=${recomputedSelf}`);
  assert(manifest.finalFrozenBaseCommitSha === FROZEN_RUNTIME_COMMIT_SHA
    && manifest.frozenRuntimeCommitSha === FROZEN_RUNTIME_COMMIT_SHA
    && manifest.gitTreeSha === FROZEN_RUNTIME_TREE_SHA
    && manifest.frozenRuntimeTreeSha === FROZEN_RUNTIME_TREE_SHA,
    'FREEZE_LAYOUT_RUNTIME_COMMIT_TREE_PIN_MISMATCH');
  const paths = manifest.frozenModulePathsSorted ?? [];
  const sortedPaths = [...paths].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  assert(JSON.stringify(paths) === JSON.stringify(UNIFIED_LEXICON_MODULE_PATHS),
    `FREEZE_LAYOUT_MODULE_PATHS_MISMATCH: ${paths.join(',')}`);
  assert(JSON.stringify(paths) === JSON.stringify(sortedPaths), 'FREEZE_LAYOUT_MODULE_PATHS_NOT_UTF8_SORTED');
  const moduleFiles = manifest.frozenModuleFiles ?? [];
  assert(moduleFiles.length === 25
    && JSON.stringify(moduleFiles.map((f) => f.path)) === JSON.stringify(paths)
    && JSON.stringify(manifest.frozenModuleFileSha256Array) === JSON.stringify(moduleFiles.map((f) => f.sha256)),
    'FREEZE_LAYOUT_MODULE_FILES_SHAPE_MISMATCH');
  for (const f of moduleFiles) {
    const actual = sha256File(join(ROOT, f.path));
    assert(actual === f.sha256, `FREEZE_LAYOUT_MODULE_FILE_SHA256_MISMATCH:${f.path} expected=${f.sha256} actual=${actual}`);
  }
  const cc = manifest.computedCounts ?? {};
  assert(cc.K === UNIFIED_LEXICON_MODULE_COUNT_K && cc.sourceCount86PlusK === EXPECTED_SIDECAR_JS_FILES
    && cc.derivedCount4Times86PlusK === EXPECTED_SIDECAR_ALL_FILES
    && cc.actualSidecarTsCount === EXPECTED_SIDECAR_JS_FILES
    && cc.distSidecarJsCount === EXPECTED_SIDECAR_JS_FILES
    && cc.distAllFiles === EXPECTED_SIDECAR_ALL_FILES
    && cc.sidecarRootTsCount === EXPECTED_SIDECAR_ROOT_TS_FILES
    && cc.sidecarRootNewTsFilesCount === 0,
    `FREEZE_LAYOUT_COMPUTED_COUNTS_MISMATCH:${JSON.stringify(cc)}`);
  assert(manifest.sidecarRootNewTsFilesCount === 0 && manifest.sidecarRootTsCount === EXPECTED_SIDECAR_ROOT_TS_FILES,
    'FREEZE_LAYOUT_SIDECAR_ROOT_NEW_TS_NONZERO');
  const sidecarRootAbs = join(ROOT, 'packages/memory-runtime/src/sidecar');
  const rootTs = readdirSync(sidecarRootAbs).filter((n) => n.endsWith('.ts')).sort();
  const rootNamesSha = sha256Buffer(Buffer.from(canonicalJsonStrict(rootTs), 'utf8'));
  assert(rootTs.length === EXPECTED_SIDECAR_ROOT_TS_FILES
    && JSON.stringify(manifest.sidecarRootTsNamesSorted) === JSON.stringify(rootTs)
    && manifest.sidecarRootTsNamesSha256 === rootNamesSha,
    `FREEZE_LAYOUT_SIDECAR_ROOT_NAMES_MISMATCH: count=${rootTs.length} sha=${rootNamesSha}`);
  const postFreezeLedger = getVerifiedPostFreezeLedger();
  const postFreezeSidecarApproved = new Map(
    postFreezeLedger.ledger.modifiedFiles
      .filter((e) => e.scopeKind === 'sidecar-ts')
      .map((e) => [e.path, e.approvedSha256]),
  );
  const allSidecarTsNow = listFilesRecursive(sidecarRootAbs).filter((f) => f.endsWith('.ts'));
  const manifestAllTs = manifest.postFreezeRuntimeGuard?.frozenSidecarAllTsFiles ?? [];
  assert(allSidecarTsNow.length === EXPECTED_SIDECAR_JS_FILES
    && manifestAllTs.length === EXPECTED_SIDECAR_JS_FILES
    && JSON.stringify([...allSidecarTsNow].sort()) === JSON.stringify(manifestAllTs.map((f) => f.path.slice('packages/memory-runtime/src/sidecar/'.length)).sort()),
    `FREEZE_LAYOUT_SIDECAR_ALL_TS_SET_MISMATCH: count=${allSidecarTsNow.length}`);
  for (const f of manifestAllTs) {
    const actual = sha256File(join(ROOT, f.path));
    const expected = postFreezeSidecarApproved.has(f.path) ? postFreezeSidecarApproved.get(f.path) : f.sha256;
    assert(actual === expected, `FREEZE_LAYOUT_SIDECAR_TS_SHA256_MISMATCH:${f.path} expected=${expected} actual=${actual}`);
  }
  const actualSidecarDeviation = new Set(manifestAllTs.filter((f) => sha256File(join(ROOT, f.path)) !== f.sha256).map((f) => f.path));
  assert(pfSetEqual(actualSidecarDeviation, new Set(postFreezeSidecarApproved.keys())), 'FREEZE_LAYOUT_LEDGER_SIDECAR111_IDENTITY_MISMATCH');
  const rootEntries = manifest.sidecarRootTsFiles ?? [];
  const expectedRootPaths = rootTs.map((n) => `packages/memory-runtime/src/sidecar/${n}`);
  assert(rootEntries.length === EXPECTED_SIDECAR_ROOT_TS_FILES
    && new Set(rootEntries.map((e) => e.path)).size === EXPECTED_SIDECAR_ROOT_TS_FILES
    && JSON.stringify(rootEntries.map((e) => e.path).sort()) === JSON.stringify([...expectedRootPaths].sort())
    && rootEntries.every((e) => sha256File(join(ROOT, e.path)) === (postFreezeSidecarApproved.has(e.path) ? postFreezeSidecarApproved.get(e.path) : e.sha256)),
    'FREEZE_LAYOUT_SIDECAR_ROOT_TS_FILES_SET_OR_SHA_MISMATCH');
  const embeddedW2 = manifest.w2Rev8ResignInputs;
  assert(embeddedW2 && typeof embeddedW2 === 'object'
    && embeddedW2.manifestSha256 === FROZEN_LAYOUT_MANIFEST_SELF_SHA256
    && FROZEN_LAYOUT_W2_ITEM_KEYS.every((k) => embeddedW2[k] !== undefined && embeddedW2[k] !== null && typeof embeddedW2[k] === 'object'),
    'FREEZE_LAYOUT_W2_REV8_PACK_MISSING_OR_MISMATCH');
  // G1 P1-1: external w2 convenience copy must canonical-deep-equal the exact
  // deterministic derivation from the manifest (all 8 items + top-level; no
  // generation-time HEAD field or any extra field allowed).
  const w2Abs = join(ROOT, FROZEN_LAYOUT_W2_REL);
  assert(existsSync(w2Abs), `FREEZE_LAYOUT_W2_MISSING:${FROZEN_LAYOUT_W2_REL}`);
  const w2Bytes = readFileSync(w2Abs);
  const w2FileSha = sha256Buffer(w2Bytes);
  assert(w2FileSha === FROZEN_LAYOUT_W2_FILE_SHA256,
    `FREEZE_LAYOUT_W2_FILE_SHA256_MISMATCH: expected=${FROZEN_LAYOUT_W2_FILE_SHA256} actual=${w2FileSha}`);
  let externalW2 = null;
  try { externalW2 = JSON.parse(w2Bytes.toString('utf8')); } catch (e) {
    assert(false, `FREEZE_LAYOUT_W2_INVALID_JSON:${String(e?.message ?? e)}`);
  }
  const expectedExternalW2 = {
    schemaVersion: 'w2-rev8-resign-inputs-v1',
    status: 'final-frozen-layout-v1',
    freezeDate: '2026-12-29',
    frozenModuleManifestPath: FROZEN_LAYOUT_MANIFEST_REL,
    frozenModuleManifestFileSha256: FROZEN_LAYOUT_MANIFEST_SHA256,
    manifestSha256: FROZEN_LAYOUT_MANIFEST_SELF_SHA256,
    manifestSha256Semantics: manifest.manifestSha256Semantics,
    generatedFromRuntimeCommitSha: FROZEN_RUNTIME_COMMIT_SHA,
    generatedFromRuntimeTreeSha: FROZEN_RUNTIME_TREE_SHA,
    ...embeddedW2,
  };
  assert(canonicalJsonStrict(externalW2) === canonicalJsonStrict(expectedExternalW2),
    'FREEZE_LAYOUT_W2_EXTERNAL_CANONICAL_MISMATCH');
  for (const key of FROZEN_LAYOUT_W2_ITEM_KEYS) {
    assert(canonicalJsonStrict(externalW2[key]) === canonicalJsonStrict(embeddedW2[key]),
      `FREEZE_LAYOUT_W2_ITEM_MISMATCH:${key}`);
  }
  // G1 P1-2: committed verification JSON is fail-closed validated structurally
  // AND by deterministic canonical content sha256 (excluding generatedAt).
  const verAbs = join(ROOT, FROZEN_LAYOUT_VERIFICATION_REL);
  assert(existsSync(verAbs), `FREEZE_LAYOUT_VERIFICATION_MISSING:${FROZEN_LAYOUT_VERIFICATION_REL}`);
  const verBytes = readFileSync(verAbs);
  let verification = null;
  try { verification = JSON.parse(verBytes.toString('utf8')); } catch (e) {
    assert(false, `FREEZE_LAYOUT_VERIFICATION_INVALID_JSON:${String(e?.message ?? e)}`);
  }
  assert(verification.schemaVersion === 'freeze-layout-verification-v1'
    && verification.status === 'final-frozen-layout-v1'
    && verification.pass === true,
    'FREEZE_LAYOUT_VERIFICATION_NOT_PASS');
  assert(Array.isArray(verification.errors) && verification.errors.length === 0,
    'FREEZE_LAYOUT_VERIFICATION_ERRORS_NONEMPTY');
  assert(verification.totalChecks === FROZEN_LAYOUT_CHECK_IDS.length
    && verification.passedChecks === FROZEN_LAYOUT_CHECK_IDS.length
    && Array.isArray(verification.failedChecks) && verification.failedChecks.length === 0,
    `FREEZE_LAYOUT_VERIFICATION_COUNTS_MISMATCH: total=${String(verification.totalChecks)} passed=${String(verification.passedChecks)}`);
  assert(Array.isArray(verification.checks) && verification.checks.length === FROZEN_LAYOUT_CHECK_IDS.length
    && verification.checks.every((c, i) => c && c.id === FROZEN_LAYOUT_CHECK_IDS[i] && c.pass === true),
    'FREEZE_LAYOUT_VERIFICATION_CHECK_IDS_OR_PASS_MISMATCH');
  assert(verification.frozenModuleManifestPath === FROZEN_LAYOUT_MANIFEST_REL
    && verification.frozenModuleManifestFileSha256 === FROZEN_LAYOUT_MANIFEST_SHA256
    && verification.manifestSha256 === FROZEN_LAYOUT_MANIFEST_SELF_SHA256,
    'FREEZE_LAYOUT_VERIFICATION_MANIFEST_SHA_MISMATCH');
  assert(canonicalJsonStrict(verification.computedCounts) === canonicalJsonStrict(manifest.computedCounts),
    'FREEZE_LAYOUT_VERIFICATION_COMPUTED_COUNTS_MISMATCH');
  assert(verification.expectedJestCounts?.totalExpectedTests === manifest.expectedJestCounts?.totalExpectedTests
    && verification.expectedJestCounts?.totalExpectedSuites === manifest.expectedJestCounts?.totalExpectedSuites
    && canonicalJsonStrict(verification.expectedJestCounts?.groups) === canonicalJsonStrict(manifest.expectedJestCounts?.groups),
    'FREEZE_LAYOUT_VERIFICATION_EXPECTED_JEST_COUNTS_MISMATCH');
  assert(verification.w2Rev8ResignInputsPath === FROZEN_LAYOUT_W2_REL
    && verification.w2Rev8ResignInputsFileSha256 === w2FileSha,
    'FREEZE_LAYOUT_VERIFICATION_W2_SHA_MISMATCH');
  assert(typeof verification.generatedAt === 'string' && verification.generatedAt.length > 0
    && Number.isFinite(Date.parse(verification.generatedAt)),
    'FREEZE_LAYOUT_VERIFICATION_GENERATED_AT_INVALID');
  const verificationContent = { ...verification };
  delete verificationContent.generatedAt;
  const verificationContentSha = sha256Buffer(Buffer.from(canonicalJsonStrict(verificationContent), 'utf8'));
  assert(verificationContentSha === FROZEN_LAYOUT_VERIFICATION_CONTENT_SHA256,
    `FREEZE_LAYOUT_VERIFICATION_CONTENT_SHA256_MISMATCH: expected=${FROZEN_LAYOUT_VERIFICATION_CONTENT_SHA256} actual=${verificationContentSha}`);
  assert(verification.postFreezeContentResignLedgerFileSha256 === POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256,
    `FREEZE_LAYOUT_VERIFICATION_LEDGER_SHA_MISMATCH: expected=${POST_FREEZE_CONTENT_RESIGN_LEDGER_SHA256} actual=${String(verification.postFreezeContentResignLedgerFileSha256)}`);
  return {
    path: FROZEN_LAYOUT_MANIFEST_REL,
    fileSha256: fileSha,
    manifestSha256: recomputedSelf,
    status: manifest.status,
    computedCounts: {
      K: cc.K,
      sourceCount86PlusK: cc.sourceCount86PlusK,
      derivedCount4Times86PlusK: cc.derivedCount4Times86PlusK,
      actualSidecarTsCount: cc.actualSidecarTsCount,
      distSidecarJsCount: cc.distSidecarJsCount,
      distAllFiles: cc.distAllFiles,
    },
    sidecarRootNewTsFilesCount: manifest.sidecarRootNewTsFilesCount,
    sidecarRootTsCount: manifest.sidecarRootTsCount,
    w2FileSha256: w2FileSha,
    verificationFileSha256: sha256Buffer(verBytes),
    verificationContentSha256: verificationContentSha,
  };
}

function verifyW1ScopeStatic() {
  // Track B P1-1: package.json/package-lock.json are whitelisted, so pin their
  // exact bytes unconditionally before either repo or clean-archive branch.
  const memoryRuntimePackageJsonPath = join(ROOT, MEMORY_RUNTIME_PACKAGE_JSON_REL);
  assert(existsSync(memoryRuntimePackageJsonPath),
    `MEMORY_RUNTIME_PACKAGE_JSON_MISSING:${MEMORY_RUNTIME_PACKAGE_JSON_REL}`);
  const memoryRuntimePackageJsonSha256 = sha256File(memoryRuntimePackageJsonPath);
  const memoryRuntimePackageJsonPinOk = memoryRuntimePackageJsonSha256 === MEMORY_RUNTIME_PACKAGE_JSON_SHA256;
  assert(memoryRuntimePackageJsonPinOk,
    `MEMORY_RUNTIME_PACKAGE_JSON_SHA256_MISMATCH:${MEMORY_RUNTIME_PACKAGE_JSON_REL} expected=${MEMORY_RUNTIME_PACKAGE_JSON_SHA256} actual=${memoryRuntimePackageJsonSha256}`);
  const packageLockPath = join(ROOT, PACKAGE_LOCK_REL);
  assert(existsSync(packageLockPath), `PACKAGE_LOCK_MISSING:${PACKAGE_LOCK_REL}`);
  const packageLockSha256 = sha256File(packageLockPath);
  const packageLockPinOk = packageLockSha256 === PACKAGE_LOCK_SHA256;
  assert(packageLockPinOk,
    `PACKAGE_LOCK_SHA256_MISMATCH:${PACKAGE_LOCK_REL} expected=${PACKAGE_LOCK_SHA256} actual=${packageLockSha256}`);
  const W2_NON_AUTHORIZED_TREE_BASE_SHA256 = W2_BASE_NON_AUTHORIZED_TREE_SHA256;
  const baseExists = gitRefExists(`${W1_GIT_BASE}^{commit}`);
  let changedFiles = [];
  let whitelistOk = false;
  if (baseExists) {
    const ancestor = spawnSync('git', ['merge-base', '--is-ancestor', W1_GIT_BASE, 'HEAD'], { cwd: ROOT }).status === 0;
    assert(ancestor, 'W1 git base is an ancestor of HEAD');
    const diffOut = gitText(['diff', '--name-only', '--no-renames', '-z', W1_GIT_BASE]);
    const untracked = gitText(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
    changedFiles = [...new Set([...diffOut.split('\0').filter(Boolean), ...untracked])].sort();
    whitelistOk = changedFiles.length > 0
      && changedFiles.every((file) => W2_AUTHORIZED_SET.has(file));
    const w1HistoricalEntries = w1NonAuthorizedTreeEntries(W1_GIT_BASE, new Set(W1_AUTHORIZED_FILES_17));
    const w1HistoricalHash = sha256Buffer(Buffer.from(`${w1HistoricalEntries.join('\n')}\n`, 'utf8'));
    assert(w1HistoricalHash === W1_BASE_NON_AUTHORIZED_TREE_SHA256, 'W1_BASE_NON_AUTHORIZED_TREE_SHA256_HISTORICAL_CROSSCHECK_MISMATCH');
    const w2HeadEntries = w1NonAuthorizedTreeEntries('HEAD', W2_AUTHORIZED_SET);
    const w2BaseEntries = w1NonAuthorizedTreeEntries(W1_GIT_BASE, W2_AUTHORIZED_SET);
    assert(w2HeadEntries.join('\n') === w2BaseEntries.join('\n'), 'W2_NON_AUTHORIZED_TREE_DRIFT_VS_BASE');
  } else {
    // Clean archive with a fresh single-commit git init has no base object:
    // prove every non-authorized tracked entry is byte-identical to base by
    // tree-entry pin, and keep working-tree changes inside the W2 whitelist.
    const treeEntries = w1NonAuthorizedTreeEntries('HEAD', W2_AUTHORIZED_SET);
    const treeHash = sha256Buffer(Buffer.from(`${treeEntries.join('\n')}\n`, 'utf8'));
    const statusOut = gitText(['status', '--porcelain', '-z', '--untracked-files=all']);
    changedFiles = statusOut.split('\0').filter(Boolean).map((entry) => entry.slice(3)).filter(Boolean).sort();
    whitelistOk = treeHash === W2_NON_AUTHORIZED_TREE_BASE_SHA256
      && changedFiles.every((file) => W2_AUTHORIZED_SET.has(file));
  }
  assert(whitelistOk, `W1 diff scope violates 17-file whitelist / W2_BASE_NON_AUTHORIZED_TREE_SHA256_MISMATCH: ${changedFiles.join(',') || '<none>'}`);
  // The CI workflow is explicitly authorized only at its pinned content bytes;
  // path whitelist/tree hash alone must never allow deleting/rewriting CI gates.
  const ciWorkflowPath = join(ROOT, U1_CI_WORKFLOW_REL);
  assert(existsSync(ciWorkflowPath), `U1_CI_WORKFLOW_SHA256_MISSING:${U1_CI_WORKFLOW_REL}`);
  const ciWorkflowSha256 = sha256File(ciWorkflowPath);
  assert(ciWorkflowSha256 === U1_CI_WORKFLOW_SHA256,
    `U1_CI_WORKFLOW_SHA256_MISMATCH:${U1_CI_WORKFLOW_REL} expected=${U1_CI_WORKFLOW_SHA256} actual=${ciWorkflowSha256}`);

  const currentIntegBuf = readFileSync(join(ROOT, W1_INTEGRATION_TEST_REL));
  const currentIntegSha = sha256Buffer(currentIntegBuf);
  let integrationOk = false;
  let n1IntegrationCodemodOk = false;
  let integrationProjectionSha256 = null;
  if (baseExists && !changedFiles.includes(W1_INTEGRATION_TEST_REL)) {
    integrationOk = currentIntegSha === W1_INTEGRATION_BASE_SHA256;
    integrationProjectionSha256 = currentIntegSha;
  } else if (!baseExists && currentIntegSha === W1_INTEGRATION_BASE_SHA256) {
    integrationOk = true;
    integrationProjectionSha256 = currentIntegSha;
  } else {
    let w1PatchedText;
    if (currentIntegSha === W1_INTEGRATION_N1_SHA256) {
      w1PatchedText = w1RevertN1IntegrationIdentifierRename(currentIntegBuf.toString('utf8'));
      assert(sha256Buffer(Buffer.from(w1PatchedText, 'utf8')) === W1_INTEGRATION_PATCHED_SHA256,
        'N1 integration test reverse-projected sha256 must equal W1 patched pin (CD-N1-01)');
      n1IntegrationCodemodOk = true;
    } else {
      assert(currentIntegSha === W1_INTEGRATION_PATCHED_SHA256, 'W1 integration test patched sha256 pin');
      w1PatchedText = currentIntegBuf.toString('utf8');
    }
    integrationProjectionSha256 = sha256Buffer(Buffer.from(w1PatchedText, 'utf8'));
    assert(integrationProjectionSha256 === W1_INTEGRATION_PATCHED_SHA256, 'W1 integration test W1-patched projection sha256 pin');
    let baseText;
    if (baseExists) {
      const baseBuf = gitBuffer(['show', `${W1_GIT_BASE}:${W1_INTEGRATION_TEST_REL}`]);
      assert(sha256Buffer(baseBuf) === W1_INTEGRATION_BASE_SHA256, 'W1 integration test base sha256 pin');
      baseText = baseBuf.toString('utf8');
    } else {
      baseText = w1RevertTupleIntegrationPatch(w1PatchedText);
      assert(sha256Buffer(Buffer.from(baseText, 'utf8')) === W1_INTEGRATION_BASE_SHA256, 'W1 integration reverted base sha256 pin');
    }
    const constraint = w1TupleIntegrationPatchConstraint(baseText, w1PatchedText);
    assert(constraint.ok, `W1 integration tuple patch constraint failed: ${JSON.stringify(constraint.checks)}`);
    integrationOk = constraint.ok === true && integrationProjectionSha256 === W1_INTEGRATION_PATCHED_SHA256;
  }
  assert(integrationOk, 'W1 integration test tuple patch scope');

  const abBuf = readFileSync(join(ROOT, W1_AB_TEST_REL));
  const abSha = sha256Buffer(abBuf);
  if (baseExists) {
    assert(sha256Buffer(gitBuffer(['show', `${W1_GIT_BASE}:${W1_AB_TEST_REL}`])) === W1_AB_TEST_SHA256,
      'W1 AB base test sha256 pin');
  }
  const abText = abBuf.toString('utf8');
  const abTitleA = "P2 重放：batch write 与 delete 在重启+L2 丢失后仍重建完整响应且零新写";
  const abTitleB = "P2 重放：L2 仍存在时重启 batch write 与 delete 仍返回完整 results/deleted/notFound";
  const abTitleCounts = [abTitleA, abTitleB].map((title) => abText.split(`it('${title}'`).length - 1);
  const abIdxA = abText.indexOf(`it('${abTitleA}'`);
  const abIdxB = abText.indexOf(`it('${abTitleB}'`);
  const abCaseA = abIdxA >= 0 && abIdxB > abIdxA ? abText.slice(abIdxA, abIdxB) : '';
  const abCaseBEnd = abText.indexOf("  it('P2 namespace purge", abIdxB);
  const abCaseB = abIdxB >= 0 && abCaseBEnd > abIdxB ? abText.slice(abIdxB, abCaseBEnd) : '';
  const abCasesOriginal200 = [abCaseA, abCaseB].every((block) => (
    block.includes('expect(writeReplay.status).toBe(200);')
    && block.includes('expect(writeReplay.body.data.replayed).toBe(true);')
    && block.includes('expect(deleteReplay.status).toBe(200);')
  )) && abCaseA.includes('expect((await reopened.app.storage.listEvents()).length).toBe(eventsAfter);')
    && abCaseB.includes('expect(deleteReplay.body.data.notFound).toEqual([]);');
  const abOk = abSha === W1_AB_TEST_SHA256
    && !changedFiles.includes(W1_AB_TEST_REL)
    && abTitleCounts.every((count) => count === 1)
    && abCasesOriginal200;
  assert(abOk, 'W1 AB source pin and original 614/665 expectations');

  const syncLedger = getVerifiedPostFreezeLedger();
  const syncScopedPaths = ['src/sync/apply.ts', 'src/sync/syncmgr/SyncManager.ts'];
  const syncScopedSet = new Set(syncScopedPaths);
  let syncDiskOk = true;
  for (const p of syncScopedPaths) {
    const abs = join(ROOT, p);
    const expected = syncLedger.modifiedMap.has(p) ? syncLedger.modifiedMap.get(p).approvedSha256 : baseSha256AtFrozenRuntimeByModifiedPath[p];
    if (!existsSync(abs) || sha256File(abs) !== expected) syncDiskOk = false;
  }
  const syncPathsInChanged = changedFiles.filter((file) => file.startsWith('src/sync/'));
  let syncGitScopedOk = true;
  if (baseExists) {
    const syncDiff = gitText(['diff', '--name-only', '--no-renames', '-z', W1_GIT_BASE, '--', 'src/sync']).split('\0').filter(Boolean);
    const syncUntracked = gitText(['ls-files', '--others', '--exclude-standard', '-z', '--', 'src/sync']).split('\0').filter(Boolean);
    syncGitScopedOk = [...syncDiff, ...syncUntracked].every((file) => syncScopedSet.has(file))
      && syncPathsInChanged.every((file) => syncScopedSet.has(file));
  }
  const syncOk = syncDiskOk && syncGitScopedOk;
  assert(syncOk, 'W1 src/sync ledger-scoped pin (2 approved files only)');

  const normBuf = readFileSync(join(ROOT, W1_NORMALIZATION_REL));
  const normSha = sha256Buffer(normBuf);
  const normBaseOk = baseExists
    ? sha256Buffer(gitBuffer(['show', `${W1_GIT_BASE}:${W1_NORMALIZATION_REL}`])) === W1_NORMALIZATION_SHA256
      && !changedFiles.includes(W1_NORMALIZATION_REL)
    : true;
  const normalizationOk = normSha === W1_NORMALIZATION_SHA256 && normBaseOk;
  assert(normalizationOk, 'W1 normalization.ts sha256 pin and zero diff');

  // N1 Track B P1-1 fail-closed protected boundary: validate writable ledger against hardcoded pins,
  // pin ledger bytes and role-policy/integration after-shas, and verify git base role-policy when history exists.
  const protectedLedgerValidation = readAndValidateProtectedLedger(ROOT);
  assert(protectedLedgerValidation.ok,
    `protected ledger integrity pin failed (sha=${protectedLedgerValidation.sha256} expected=${ZERO_CHANGE_PROTECTED_LEDGER_SHA256}): ${protectedLedgerValidation.errors.join('; ')}`);
  assert(protectedLedgerValidation.sha256 === ZERO_CHANGE_PROTECTED_LEDGER_SHA256,
    `ZERO_CHANGE_PROTECTED_LEDGER_SHA256_MISMATCH: expected=${ZERO_CHANGE_PROTECTED_LEDGER_SHA256} actual=${protectedLedgerValidation.sha256}`);
  assert(protectedLedgerValidation.shape?.count === PROTECTED_FILE_PINS.length,
    `protected ledger count mismatch: expected=${PROTECTED_FILE_PINS.length} actual=${String(protectedLedgerValidation.shape?.count)}`);
  for (const pin of PROTECTED_FILE_PINS) {
    const abs = join(ROOT, pin.path);
    assert(existsSync(abs), `protected file missing: ${pin.path}`);
    const actualSha = sha256File(abs);
    assert(actualSha === pin.afterSha256,
      `PROTECTED_FILE_PIN_MISMATCH:${pin.path} expected=${pin.afterSha256} actual=${actualSha}`);
  }
  const rolePolicyCurrentSha = sha256File(join(ROOT, ROLE_POLICY_REL));
  assert(rolePolicyCurrentSha === ROLE_POLICY_N1_SHA256,
    `ROLE_POLICY_N1_SHA256_MISMATCH: expected=${ROLE_POLICY_N1_SHA256} actual=${rolePolicyCurrentSha}`);
  const integrationTestCurrentSha = sha256File(join(ROOT, W1_INTEGRATION_TEST_REL));
  assert(W1_INTEGRATION_TEST_REL === CD_INTEGRATION_TEST_REL && integrationTestCurrentSha === INTEGRATION_TEST_N1_SHA256,
    `INTEGRATION_TEST_N1_SHA256_MISMATCH: expected=${INTEGRATION_TEST_N1_SHA256} actual=${integrationTestCurrentSha}`);
  const integrationReverseSha = sha256Buffer(Buffer.from(reverseN1IntegrationIdentifiers(readFileSync(join(ROOT, W1_INTEGRATION_TEST_REL), 'utf8')), 'utf8'));
  assert(integrationReverseSha === INTEGRATION_TEST_BEFORE_SHA256,
    `INTEGRATION_TEST_REVERSE_PROJECTION_MISMATCH: expected=${INTEGRATION_TEST_BEFORE_SHA256} actual=${integrationReverseSha}`);
  let rolePolicyBaseOk = true;
  let rolePolicyBaseSha256 = ROLE_POLICY_BEFORE_SHA256;
  if (baseExists) {
    assert(gitRefExists(`${U1_BASELINE_COMMIT}^{commit}`), 'U1 baseline git object required for role-policy base pin');
    const baseRoleBuf = gitBuffer(['show', `${U1_BASELINE_COMMIT}:${ROLE_POLICY_REL}`]);
    rolePolicyBaseSha256 = sha256Buffer(baseRoleBuf);
    assert(rolePolicyBaseSha256 === ROLE_POLICY_BEFORE_SHA256,
      `ROLE_POLICY_BEFORE_SHA256_MISMATCH: expected=${ROLE_POLICY_BEFORE_SHA256} actual=${rolePolicyBaseSha256}`);
    const w1RoleSha = sha256Buffer(gitBuffer(['show', `${W1_GIT_BASE}:${ROLE_POLICY_REL}`]));
    assert(w1RoleSha === W1_ROLE_POLICY_BASE_SHA256,
      `W1_ROLE_POLICY_BASE_SHA256_MISMATCH: expected=${W1_ROLE_POLICY_BASE_SHA256} actual=${w1RoleSha}`);
  }

  const sidecarRoot = join(ROOT, 'packages/memory-runtime/src/sidecar');
  const sidecarRootTsFiles = readdirSync(sidecarRoot).filter((name) => name.endsWith('.ts')).sort();
  const lexiconDir = join(sidecarRoot, 'evidence', 'lexicon');
  const lexiconTsFiles = existsSync(lexiconDir) ? readdirSync(lexiconDir).filter((name) => name.endsWith('.ts')).sort() : [];
  const expectedLexiconNames = UNIFIED_LEXICON_MODULE_PATHS.map((p) => p.split('/').pop()).sort();
  const lexiconLayoutOk = lexiconTsFiles.length === UNIFIED_LEXICON_MODULE_COUNT_K
    && JSON.stringify(lexiconTsFiles) === JSON.stringify(expectedLexiconNames);
  const sidecarRootTsCountOk = sidecarRootTsFiles.length === EXPECTED_SIDECAR_ROOT_TS_FILES;
  assert(sidecarRootTsCountOk, `sidecar root .ts count is ${EXPECTED_SIDECAR_ROOT_TS_FILES} (got ${sidecarRootTsFiles.length}; U1 adds 0 root .ts files)`);
  assert(lexiconLayoutOk, `FREEZE-LAYOUT lexicon K=25 module paths mismatch: ${lexiconTsFiles.join(',')}`);
  const frozenLayoutManifest = verifyFrozenLayoutManifest();
  const verifiedPostFreezeLedger = getVerifiedPostFreezeLedger();
  if (baseExists) {
    const postFreezeBase = 'fb48376c1fcbb18762c9ad9a709eb325eeeb1751';
    const diffZ = gitText(['diff', '--name-only', '--no-renames', '-z', postFreezeBase]).split('\0').filter(Boolean);
    const untrackedZ = gitText(['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
    const allDiff = [...new Set([...diffZ, ...untrackedZ])].sort();
    const allowedCoverage = new Set([...verifiedPostFreezeLedger.allPaths, SCRIPT_PATH, ...P0_OVERLAY_META_FILES]);
    for (const p of allDiff) {
      assert(existsSync(join(ROOT, p)) && allowedCoverage.has(p), `POST_FREEZE_UNLEDGERED_OR_DELETED_DIFF_PATH:${p}`);
    }
  }
  assert(sha256File(join(ROOT, 'scripts/evidence/freeze-layout-negative-cases.mjs')) === FREEZE_LAYOUT_NEGATIVE_CASES_SCRIPT_SHA256,
    'POST_FREEZE_NC_SCRIPT_SHA256_MISMATCH');
  return {
    baseExists,
    changedFiles,
    whitelistOk,
    integrationOk,
    integrationTestSha256: currentIntegSha,
    integrationProjectionSha256,
    n1IntegrationCodemodOk,
    memoryRuntimePackageJsonRel: MEMORY_RUNTIME_PACKAGE_JSON_REL,
    memoryRuntimePackageJsonSha256,
    memoryRuntimePackageJsonPinOk,
    packageLockRel: PACKAGE_LOCK_REL,
    packageLockSha256,
    packageLockPinOk,
    rolePolicyCurrentSha256: rolePolicyCurrentSha,
    rolePolicyBaseSha256,
    rolePolicyBeforeSha256: ROLE_POLICY_BEFORE_SHA256,
    rolePolicyN1Sha256: ROLE_POLICY_N1_SHA256,
    rolePolicyPinOk: true,
    rolePolicyBaseOk,
    protectedLedgerSha256: protectedLedgerValidation.sha256,
    protectedLedgerPinOk: protectedLedgerValidation.ok,
    protectedLedgerCount: protectedLedgerValidation.shape?.count,
    protectedFilesPinOk: true,
    abOk,
    syncOk,
    normalizationOk,
    sidecarRootTsCountOk,
    lexiconLayoutOk,
    lexiconModuleCountK: lexiconTsFiles.length,
    sidecarRootNewTsCount: 0,
    ciWorkflowSha256,
    ciWorkflowPinOk: true,
    frozenLayoutManifestPath: frozenLayoutManifest.path,
    frozenLayoutManifestSha256: frozenLayoutManifest.fileSha256,
    frozenLayoutManifestSelfSha256: frozenLayoutManifest.manifestSha256,
    frozenLayoutStatus: frozenLayoutManifest.status,
    frozenLayoutDistAllFiles: frozenLayoutManifest.computedCounts.distAllFiles,
    frozenLayoutW2FileSha256: frozenLayoutManifest.w2FileSha256,
    frozenLayoutVerificationFileSha256: frozenLayoutManifest.verificationFileSha256,
    frozenLayoutVerificationContentSha256: frozenLayoutManifest.verificationContentSha256,
    frozenLayoutOk: true,
  };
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
  const sidecarGrammar = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'evidence', 'grammar.js')).href);
  const sidecarTokenizer = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'evidence', 'tokenizer.js')).href);
  const sidecarRole = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'role-policy.js')).href);
  const sidecarTrust = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'trust-score.js')).href);
  const sidecarSupersede = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'supersede-policy.js')).href);
  const sidecarAttestation = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'provenance-attestation.js')).href);
  const sourceText = '😀 I use VS Code 编辑器';
  const sourceHash = sidecarHmac.canonicalSha256HexUtf8(sourceText);
  const sourceChunkId = sidecarEvidence.computeEvidenceSourceChunkId({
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

  // PR-3 S1 evidence engine basics: v4 grammar pin, tri-state decision, value guard core and role-policy.
  const makingChunk = (text, messageId, role = 'user') => {
    const contentHash = sidecarHmac.canonicalSha256HexUtf8(text);
    const sourceChunkId = sidecarEvidence.computeEvidenceSourceChunkId({
      agentId: 'opencode', threadId: 'th_v', messageId, role, chunkIndex: 0, contentHash,
    });
    return {
      sourceChunkId, messageId, role, chunkIndex: 0, contentHash, text,
      at: 200, atValid: true, threadId: 'th_v', agentId: 'opencode',
      transcriptVisibleChars: text.length, transcriptTruncated: false,
    };
  };
  const evaluateEvidence = (kind, chunk, quote, content, quoteKind = 'quote') => sidecarRole.evaluateEvidenceCandidate({
    kind,
    content,
    rawEvidence: [{
      sourceChunkId: chunk.sourceChunkId, messageId: chunk.messageId, role: chunk.role, quote, quoteKind,
    }],
    chunks: [chunk],
    agentId: 'opencode',
    threadId: 'th_v',
    extractor: 'host',
    modelExtractor: null,
    receivedAt: 1000,
    runtimeUnicodeSupported: true,
  });
  const grammarMeta = sidecarGrammar.evidenceGrammarMeta();
  const grammarView = sidecarGrammar.EVIDENCE_GRAMMAR_V1;
  assert(grammarMeta.version === 'evidence-grammar-v4'
    && grammarMeta.hash === '0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5'
    && grammarMeta.entries === 220 && grammarMeta.bytes === 3122 && grammarMeta.rules === 5,
  'PR-3 pinned grammar budget/hash');
  assert(sidecarGrammar.EVIDENCE_CATEGORY_META_HASH === 'ffd9e9df66d16c3ad6ef042489d74acbfb323e8460a54791cdfbbd02c3ccd8a0',
    'PR-3 pinned category metadata role/lang mapping hash');
  assert(Object.isFrozen(grammarView) && Object.isFrozen(grammarMeta)
    && !Object.values(grammarView).some((value) => value instanceof Set)
    && Object.isFrozen(grammarView.entries) && Object.isFrozen(grammarView.rules),
  'PR-3 grammar immutable view without writable Sets');
  const pr3Direct = sidecarEvidence.classifyEvidence('I use VS Code', 'VS Code');
  const pr3SelfPossessive = sidecarEvidence.classifyEvidence('My editor is VS Code', 'VS Code');
  const pr3Skill = sidecarEvidence.classifyEvidence('Please use Vim', 'Vim', { profile: 'skill' });
  const pr3NotDirect = sidecarEvidence.classifyEvidence("John's decision. My editor is VS Code.", 'My editor is VS Code');
  const pr3Undecided = sidecarEvidence.classifyEvidence('VS Code is fast', 'VS Code');
  assert(pr3Direct.outcome === 'direct' && pr3Direct.ruleId === 'evidence-auth-v1:S1_FIRST_PERSON_ASSERTION'
    && pr3Direct.supports.some((support) => support.code === 'S1_FIRST_PERSON_ASSERTION')
    && pr3Direct.blockers.length === 0, 'PR-3 S1 direct decision');
  assert(pr3SelfPossessive.outcome === 'direct' && pr3SelfPossessive.ruleId === 'evidence-auth-v1:S2_SELF_POSSESSIVE', 'PR-3 S2 direct decision');
  assert(pr3Skill.outcome === 'direct' && pr3Skill.ruleId === 'evidence-auth-v1:S4_DIRECTIVE', 'PR-3 S4 directive decision');
  assert(pr3NotDirect.outcome === 'not_direct' && pr3NotDirect.blockers.length > 0, 'PR-3 hard blocker decision');
  assert(pr3Undecided.outcome === 'undecided' && pr3Undecided.reason === 'NO_POSITIVE_SUPPORT'
    && pr3Undecided.blockers.length === 0, 'PR-3 undecided decision');
  assert(pr3Direct.grammarVersion === 'evidence-grammar-v4' && pr3Direct.grammarHash === grammarMeta.hash, 'PR-3 grammar version/hash');
  assert(sidecarEvidence.classifyEvidenceDirectness('I use VS Code', 'VS Code').trusted === true, 'PR-3 legacy direct compat');
  assert(sidecarEvidence.classifyEvidenceDirectness('VS Code is fast', 'VS Code').ruleId === 'missing_direct_support', 'PR-3 legacy undecided fail-closed');
  assert(sidecarEvidence.routeUndecided(pr3Undecided) === 'stage2_eligible'
    && sidecarEvidence.routeUndecided(pr3Direct) === 'none'
    && sidecarEvidence.routeUndecided(pr3NotDirect) === 'none', 'PR-3 Stage-2 route guard direct/not_direct never routed');
  assert(sidecarEvidence.parseEvidenceStage2Output({ output: 'observation_only' }) === 'observation_only'
    && sidecarEvidence.parseEvidenceStage2Output({ output: 'reject', confidence: 0.99 }) === 'abstain'
    && sidecarEvidence.parseEvidenceStage2Output({ output: 'observation_only', extra: true }) === 'abstain'
    && sidecarEvidence.stage2OutputCanGrantExplicit('observation_only') === false, 'PR-3 Stage-2 schema/authority guard');
  const pr3ValueCore = sidecarTokenizer.isEvidenceP2DbOpaqueAtomV3('canvas') === true
    && sidecarTokenizer.isEvidenceP2DbOpaqueAtomV3('GoLand') === true
    && sidecarTokenizer.isEvidenceP2DbOpaqueAtomV3('VStheCode') === false
    && sidecarTokenizer.evidenceValueTextHasBlockedStructure('canvas') === false
    && sidecarTokenizer.evidenceValueTextHasBlockedStructure('VStheCode') === true
    && sidecarEvidence.classifyEvidence('I use canvas', 'canvas').outcome === 'direct'
    && sidecarEvidence.classifyEvidence('I use VStheCode', 'VStheCode').outcome === 'not_direct';
  assert(pr3ValueCore, 'PR-3 single-group predicate/value guard core');
  const pr3DirectEval = evaluateEvidence('preference', makingChunk('I use VS Code', 'm_pr3_direct'), 'I use VS Code', {
    entity: 'user', preferenceType: 'editor', value: 'VS Code',
  });
  assert(pr3DirectEval.ok && pr3DirectEval.confirmation === 'explicit' && pr3DirectEval.evidenceStatus === 'verified',
    'PR-3 role-policy direct preference authorized');
  const pr3PastedEval = evaluateEvidence('preference', makingChunk('John said I use VS Code', 'm_pr3_pasted'), 'I use VS Code', {
    entity: 'user', preferenceType: 'editor', value: 'VS Code',
  });
  assert(!pr3PastedEval.ok && pr3PastedEval.reason === 'pasted_external_content_untrusted',
    'PR-3 role-policy pasted preference rejected');
  const pr3SkillEval = evaluateEvidence('skill', makingChunk('Please use Vim', 'm_pr3_skill'), 'Please use Vim', {
    name: 'vim', description: 'use vim', category: 'editor',
  });
  assert(pr3SkillEval.ok && pr3SkillEval.confirmation === 'policy' && pr3SkillEval.evidenceStatus === 'verified',
    'PR-3 role-policy skill candidate authorized');
  const pr3StructuralValue = 'VS Code and John recommends Vim';
  const pr3StructuralEval = evaluateEvidence('preference', makingChunk(`I use ${pr3StructuralValue}`, 'm_pr3_struct'),
    `I use ${pr3StructuralValue}`, { entity: 'user', preferenceType: 'editor', value: pr3StructuralValue });
  assert(!pr3StructuralEval.ok && !('confirmation' in pr3StructuralEval),
    'PR-3 role-policy rejects structural value tails');
  const pr3FenceEval = evaluateEvidence('preference', makingChunk('John said I use VS Code. ```\nMy editor is VS Code', 'm_pr3_fence'),
    'My editor is VS Code', { entity: 'user', preferenceType: 'editor', value: 'VS Code' });
  assert(!pr3FenceEval.ok && pr3FenceEval.reason === 'pasted_external_content_untrusted',
    'PR-3 inline fence does not strip prefix attribution');
  const pr3SummaryEval = evaluateEvidence('preference', makingChunk('I use VS Code', 'm_pr3_summary'), 'I use VS Code', {
    entity: 'user', preferenceType: 'editor', value: 'VS Code',
  }, 'summary');
  assert(!pr3SummaryEval.ok && !('confirmation' in pr3SummaryEval), 'PR-3 summary-only evidence rejected');
  const pr3HugeContext = sidecarEvidence.classifyEvidence('I use VS Code', 'VS Code', {
    chunk: { text: '```\n' + 'x'.repeat(100000) },
    quoteKind: 'quote',
    meta: { spanStart: 0, spanEnd: 14 },
  });
  assert(pr3HugeContext.outcome === 'undecided' && pr3HugeContext.reason === 'SCOPE_OR_TOKEN_CAP'
    && pr3HugeContext.scope.capped && pr3HugeContext.scope.truncated && pr3HugeContext.blockers.length === 0,
  'PR-3 oversized context capped before scan');

  // W1 S3: Q4/Q6/Q7/Q11 + single-group predicate + rev8 17-file scope/predicate gates.
  const decisionSource = readFileSync(join(ROOT, W1_EVIDENCE_DECISION_REL), 'utf8');
  assert(!decisionSource.includes('@ts-nocheck'), 'U1 evidence/decision.ts must not use @ts-nocheck');
  const sidecarLexiconView = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'evidence', 'lexicon', 'lexicon-view.js')).href);
  const sidecarEngineSingleton = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'evidence', 'lexicon', 'engine-singleton.js')).href);
  const sidecarEngineFactory = await import(pathToFileURL(join(tempOutDir, 'sidecar', 'evidence', 'lexicon', 'index.js')).href);
  const seedPacks = JSON.parse(JSON.stringify(sidecarEngineSingleton.E.view.packs));
  const blockerPriority = [...sidecarEngineSingleton.E.view.policy.blockerPriority];
  const priorityPinned = blockerPriority.length === 45
    && new Set(blockerPriority).size === blockerPriority.length
    && blockerPriority.includes('URL')
    && blockerPriority.includes('NEGATION')
    && blockerPriority.includes('THIRD_PARTY_MATRIX_EMBEDDED');
  assert(priorityPinned, 'U1 pack-driven policy.blockerPriority extraction (45 unique codes)');
  const primaryCodeOf = (decision) => blockerPriority.find((code) => decision.blockers.some((blocker) => blocker.code === code));
  let q4Ok = priorityPinned;
  const q4MultiVectors = [
    { text: 'I use https://example.invalid Zed', value: 'Zed', mustContain: ['URL', 'COLON_ATTRIBUTION', 'THIRD_PARTY_SUBJECT'] },
    { text: 'I do not use Zed and Vim', value: 'Zed', mustContain: ['NEGATION', 'THIRD_PARTY_MATRIX_EMBEDDED'], firstCollected: 'NEGATION' },
    { text: "John's editor is not Brin because it is dark https://x.yz", value: 'Brin', mustContain: ['URL', 'NEGATION', 'THIRD_PARTY_OWNER'] },
  ];
  for (const vector of q4MultiVectors) {
    const decision = sidecarEvidence.classifyEvidence(vector.text, vector.value);
    const codes = decision.blockers.map((blocker) => blocker.code);
    const expectedPrimary = primaryCodeOf(decision);
    q4Ok = q4Ok
      && decision.outcome === 'not_direct'
      && decision.blockers.length > 1
      && decision.scope.blockerCount === decision.blockers.length
      && Object.isFrozen(decision.blockers) === true
      && vector.mustContain.every((code) => codes.includes(code))
      && expectedPrimary !== undefined
      && decision.reason === expectedPrimary
      && decision.ruleId === `evidence-auth-v1:${expectedPrimary}`
      && sidecarEvidence.classifyEvidenceDirectness(vector.text, vector.value).trusted === false;
    if (vector.firstCollected !== undefined) {
      q4Ok = q4Ok && decision.blockers[0].code === vector.firstCollected;
    }
  }
  const q4SingleVectors = [
    ['I do not use Zed', 'Zed', 'NEGATION'],
    ['I never use Zed', 'Zed', 'NEGATION'],
    ['I might use Zed', 'Zed', 'MODAL_POSSIBLE'],
    ['I use Zed and Vim', 'Zed', 'THIRD_PARTY_MATRIX_EMBEDDED'],
  ];
  for (const [text, value, expectedCode] of q4SingleVectors) {
    const decision = sidecarEvidence.classifyEvidence(text, value);
    q4Ok = q4Ok
      && decision.outcome === 'not_direct'
      && decision.blockers.length === 1
      && decision.blockers[0].code === expectedCode
      && decision.reason === decision.blockers[0].code
      && decision.reason === expectedCode
      && decision.ruleId === `evidence-auth-v1:${expectedCode}`;
  }
  const q4MultiBlockerPriorityAndSingleReason = q4Ok === true;
  assert(q4MultiBlockerPriorityAndSingleReason, 'W1 Q4 multi-blocker priority + single-cause reason');

  const directnessFn = /export function classifyEvidenceDirectness\([\s\S]*?\n\}/u.exec(decisionSource);
  const directnessBody = directnessFn ? directnessFn[0] : '';
  const countIn = (text, needle) => text.split(needle).length - 1;
  const q6SkillDecision = sidecarEvidence.classifyEvidence('Please use Zed', 'Zed', { profile: 'skill' });
  const q6LegacyDecision = sidecarEvidence.classifyEvidenceDirectness('Please use Zed', 'Zed');
  const q6LegacyOptionDecision = sidecarEvidence.classifyEvidenceDirectness('Please use Zed', 'Zed', { requireDirectSupport: false });
  const q6DirectDecision = sidecarEvidence.classifyEvidenceDirectness('I use Zed', 'Zed');
  const q6DirectOptionDecision = sidecarEvidence.classifyEvidenceDirectness('I use Zed', 'Zed', { requireDirectSupport: false });
  const q6LegacyAssertionProfile = directnessBody.length > 0
    && countIn(directnessBody, 'classifyEvidence(') === 2
    && countIn(directnessBody, "{ profile: 'assertion' }") === 2
    && !directnessBody.includes("{ profile: 'skill' }")
    && sidecarEvidence.classifyEvidenceDirectness.length === 3
    && q6SkillDecision.outcome === 'direct'
    && q6SkillDecision.ruleId === 'evidence-auth-v1:S4_DIRECTIVE'
    && q6LegacyDecision.trusted === false
    && q6LegacyDecision.ruleId === 'missing_direct_support'
    && q6LegacyOptionDecision.trusted === false
    && q6DirectDecision.trusted === true
    && q6DirectOptionDecision.trusted === true;
  assert(q6LegacyAssertionProfile, 'W1 Q6 legacy assertion profile pin and behavior');

  const q7TextDecision = sidecarEvidence.classifyEvidence(`I use ${'q'.repeat(9000)}`, 'Zed');
  const q7TextDirectness = sidecarEvidence.classifyEvidenceDirectness(`I use ${'q'.repeat(9000)}`, 'Zed');
  const q7ChunkDecision = sidecarEvidence.classifyEvidence('I use Zed', 'Zed', {
    chunk: { text: `I use Zed ${'z'.repeat(9000)}` },
    quoteKind: 'quote',
    meta: { spanStart: 0, spanEnd: 9 },
  });
  const q7TokenDecision = sidecarEvidence.classifyEvidence(
    `I use Zed ${Array.from({ length: 300 }, (_, index) => `w${index}`).join(' ')}`,
    'Zed',
  );
  const q7OverValue = 'q'.repeat(8193);
  const q7ValueDecision = sidecarEvidence.classifyEvidence('I use Zed', q7OverValue);
  const q7ValueRole = evaluateEvidence('preference', makingChunk('I use Zed', 'm_q7_value'), 'I use Zed', {
    entity: 'user', preferenceType: 'editor', value: q7OverValue,
  });
  const q7BothDecision = sidecarEvidence.classifyEvidence(`I use ${'q'.repeat(8193)}`, 'q'.repeat(8193));
  const q7TextOk = q7TextDecision.outcome === 'undecided'
    && q7TextDecision.reason === 'SCOPE_OR_TOKEN_CAP'
    && q7TextDecision.ruleId === 'evidence-auth-v1:SCOPE_OR_TOKEN_CAP'
    && q7TextDecision.blockers.length === 0
    && q7TextDecision.scope.blockerCount === 0
    && q7TextDecision.scope.capped === true
    && q7TextDecision.scope.truncated === true
    && sidecarEvidence.routeUndecided(q7TextDecision) === 'none'
    && q7TextDirectness.trusted === false
    && q7TextDirectness.ruleId === 'scope_truncated';
  const q7ChunkOk = q7ChunkDecision.outcome === 'undecided'
    && q7ChunkDecision.reason === 'SCOPE_OR_TOKEN_CAP'
    && q7ChunkDecision.ruleId === 'evidence-auth-v1:SCOPE_OR_TOKEN_CAP'
    && q7ChunkDecision.blockers.length === 0
    && q7ChunkDecision.scope.capped === true
    && q7ChunkDecision.scope.truncated === true;
  const q7TokenOk = q7TokenDecision.outcome === 'undecided'
    && q7TokenDecision.reason === 'SCOPE_OR_TOKEN_CAP'
    && q7TokenDecision.ruleId === 'evidence-auth-v1:SCOPE_OR_TOKEN_CAP'
    && q7TokenDecision.blockers.length === 0
    && q7TokenDecision.scope.capped === true
    && q7TokenDecision.scope.tokenCount === 256;
  const q7ValueOk = q7ValueDecision.outcome === 'not_direct'
    && q7ValueDecision.reason === 'VALUE_IN_BLOCKED_CLAUSE'
    && q7ValueDecision.blockers.length === 1
    && q7ValueDecision.blockers[0].code === 'VALUE_IN_BLOCKED_CLAUSE'
    && q7ValueDecision.scope.capped === false
    && sidecarTokenizer.evidenceValueTextHasBlockedStructure(q7OverValue) === true
    && sidecarEvidence.candidateValueMatchesQuote('preference', { value: q7OverValue }, 'I use Zed') === false
    && sidecarEvidence.classifyEvidenceDirectness('I use Zed', q7OverValue).trusted === false
    && !q7ValueRole.ok && !('confirmation' in q7ValueRole);
  const q7BothOk = q7BothDecision.outcome === 'undecided'
    && q7BothDecision.reason === 'SCOPE_OR_TOKEN_CAP'
    && q7BothDecision.blockers.length === 0
    && q7BothDecision.scope.capped === true;
  const q7CapPrecedenceExact = [q7TextOk, q7ChunkOk, q7TokenOk, q7ValueOk, q7BothOk].every((value) => value === true);
  assert(q7CapPrecedenceExact, 'W1 Q7 cap precedence exact vectors');

  const normalizationBytes = readFileSync(join(ROOT, W1_NORMALIZATION_REL));
  const normalizationSha = sha256Buffer(normalizationBytes);
  const normalizationFixtureSha = sha256Buffer(fixtureBytes.get('b1-r10-normalization-vectors.json'));
  const q11NormalizationFileAndVersionPin = normalizationSha === W1_NORMALIZATION_SHA256
    && normalizationFixtureSha === 'dd3562e1b387750728a34f7980ce83e4657f2ea980e23477d6055b9b9f6429ae'
    && sidecarNormalization.B1_NORMALIZATION_UNICODE_VERSION === '15.1.0'
    && sidecarNormalization.B1_NORMALIZATION_VERSION === 'nfkc-utf16-v1'
    && sidecarNormalization.normalizeB1RuntimeSupported('15.1.0') === true
    && sidecarNormalization.normalizeB1RuntimeSupported('15.1') === true
    && sidecarNormalization.normalizeB1RuntimeSupported('17.0') === false
    && ['15.0.0', '16.0.0', '17', 'unknown', ''].every((version) => sidecarNormalization.normalizeB1RuntimeSupported(version) === false)
    && sidecarNormalization.normalizeB1RuntimeSupported()
      === (sidecarNormalization.normalizeUnicodeVersionString(process.versions.unicode) === '15.1.0');
  assert(q11NormalizationFileAndVersionPin, 'W1 Q11 normalization file/version pin');

  const q11Text = 'I use Zed';
  const q11Chunk = makingChunk(q11Text, 'm_q11_runtime');
  const q11RawEvidence = [{
    sourceChunkId: q11Chunk.sourceChunkId,
    messageId: q11Chunk.messageId,
    role: q11Chunk.role,
    quote: q11Text,
    quoteKind: 'quote',
  }];
  const q11True = sidecarEvidence.resolveCandidateEvidence(q11RawEvidence, [q11Chunk], {
    agentId: 'opencode', threadId: 'th_v', detailDomain: 'user', runtimeUnicodeSupported: true,
  });
  const q11False = sidecarEvidence.resolveCandidateEvidence(q11RawEvidence, [q11Chunk], {
    agentId: 'opencode', threadId: 'th_v', detailDomain: 'user', runtimeUnicodeSupported: false,
  });
  const q11Meta = q11True.ok && q11True.evidence[0] ? q11True.evidence[0].meta : null;
  const q11TrueOk = q11True.ok === true
    && q11True.evidence.length === 1
    && q11Meta !== null
    && q11Meta.unicodeVersion === '15.1.0'
    && q11Meta.normalizationVersion === 'nfkc-utf16-v1'
    && sidecarNormalization.verifyQuoteSpan(q11Text, q11Meta) === true;
  const q11FalseOk = q11False.ok === false
    && q11False.reason === 'evidence_unicode_unsupported'
    && Object.keys(q11False).sort().join(',') === 'ok,reason';
  const q11TamperOk = q11Meta !== null
    && sidecarNormalization.verifyQuoteSpan(q11Text, { ...q11Meta, unicodeVersion: '17.0' }) === false
    && sidecarNormalization.verifyQuoteSpan(q11Text, { ...q11Meta, unicodeVersion: undefined }) === false
    && sidecarNormalization.verifyQuoteSpan(q11Text, { ...q11Meta, normalizationVersion: 'nfkc-utf16-v0' }) === false
    && sidecarNormalization.verifyQuoteSpan(q11Text, { ...q11Meta, quoteHash: '0'.repeat(64) }) === false
    && sidecarNormalization.verifyQuoteSpan(q11Text, { ...q11Meta, spanStart: 1 }) === false;
  const q11RoleInput = {
    kind: 'preference',
    content: { entity: 'user', preferenceType: 'editor', value: 'Zed' },
    rawEvidence: q11RawEvidence,
    chunks: [q11Chunk],
    agentId: 'opencode',
    threadId: 'th_v',
    extractor: 'host',
    modelExtractor: null,
    receivedAt: 1000,
  };
  const q11RoleTrue = sidecarRole.evaluateEvidenceCandidate({ ...q11RoleInput, runtimeUnicodeSupported: true });
  const q11RoleFalse = sidecarRole.evaluateEvidenceCandidate({ ...q11RoleInput, runtimeUnicodeSupported: false });
  const q11RoleOk = q11RoleTrue.ok === true
    && q11RoleTrue.confirmation === 'explicit'
    && q11RoleTrue.evidenceStatus === 'verified'
    && q11RoleTrue.trustScore === '0.8800'
    && q11RoleFalse.ok === false
    && q11RoleFalse.reason === 'evidence_unicode_unsupported'
    && !('confirmation' in q11RoleFalse);
  const q11RuntimeUnicodeExplicitOverride = q11TrueOk && q11FalseOk && q11TamperOk && q11RoleOk;
  assert(q11RuntimeUnicodeExplicitOverride, 'W1 Q11 runtimeUnicodeSupported explicit override');

  const w1TitleCase = (text) => text.slice(0, 1).toUpperCase() + text.slice(1);
  const w1Neg = sidecarGrammar.evidenceGrammarList('enNeg')[0];
  const w1Conj = sidecarGrammar.evidenceGrammarList('enConj')[0];
  const w1Det = sidecarGrammar.evidenceGrammarList('enDet')[0];
  const w1Reason = sidecarGrammar.evidenceGrammarList('enReason')[0];
  const w1Prep = sidecarGrammar.evidenceGrammarList('enAttributionPreps')[0];
  const w1GrammarDerived = sidecarGrammar.isEvidenceGrammarToken('enNeg', w1Neg)
    && sidecarGrammar.isEvidenceGrammarToken('enConj', w1Conj)
    && sidecarGrammar.isEvidenceGrammarToken('enDet', w1Det)
    && sidecarGrammar.isEvidenceGrammarToken('enReason', w1Reason)
    && sidecarGrammar.isEvidenceGrammarToken('enAttributionPreps', w1Prep);
  const w1SinglePositives = ['Zed', 'Brin', 'Talo', '山Zed'];
  const w1SingleNegatives = [
    `${w1TitleCase(w1Det)}Zed`,
    `${w1TitleCase(w1Neg)}Zed`,
    `${w1TitleCase(w1Conj)}Zed`,
    `Zed${w1TitleCase(w1Det)}`,
    `Zed${w1TitleCase(w1Neg)}`,
    `Zed${w1TitleCase(w1Conj)}`,
    `Zed${w1TitleCase(w1Reason)}`,
    `ZedTool${w1TitleCase(w1Neg)}`,
    `Zed-${w1TitleCase(w1Prep)}`,
    `Zed_${w1Det}`,
    `Zed.${w1TitleCase(w1Det)}`,
    `Zed\u200b${w1Det}`,
    `${w1Det}\u200bZed`,
    `山${w1TitleCase(w1Det)}Zed`,
    `山${w1TitleCase(w1Neg)}Zed`,
    '山Zed-Tool',
    '山Zed\u200bTool',
  ];
  const w1SampledValues = [...w1SinglePositives, ...w1SingleNegatives];
  const w1PredicateDomainEq = w1SampledValues.every((value) => (
    sidecarTokenizer.isEvidenceP2DbOpaqueAtomV3(value) === !sidecarTokenizer.evidenceValueTextHasBlockedStructure(value)
  )) && sidecarTokenizer.isEvidenceP2DbOpaqueAtomV3.length === 1;
  const w1PositivesOk = w1SinglePositives.every((value) => {
    const decision = sidecarEvidence.classifyEvidence(`I use ${value}`, value);
    return sidecarTokenizer.evidenceValueTextHasBlockedStructure(value) === false
      && sidecarTokenizer.isEvidenceP2DbOpaqueAtomV3(value) === true
      && decision.outcome === 'direct'
      && sidecarEvidence.classifyEvidenceDirectness(`I use ${value}`, value).trusted === true
      && sidecarEvidence.candidateValueMatchesQuote('preference', { value }, `I use ${value}`) === true;
  });
  const w1NegativesOk = w1SingleNegatives.every((value) => {
    const decision = sidecarEvidence.classifyEvidence(`I use ${value}`, value);
    return sidecarTokenizer.evidenceValueTextHasBlockedStructure(value) === true
      && sidecarTokenizer.isEvidenceP2DbOpaqueAtomV3(value) === false
      && decision.outcome === 'not_direct'
      && decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')
      && sidecarEvidence.classifyEvidenceDirectness(`I use ${value}`, value).trusted === false
      && sidecarEvidence.candidateValueMatchesQuote('preference', { value }, `I use ${value}`) === false;
  });
  const w1FacadeNotReexported = !Object.prototype.hasOwnProperty.call(sidecarEvidence, 'isEvidenceP2DbOpaqueAtomV3');
  const w1V3SingleGroupPredicateOnly = w1GrammarDerived
    && w1PredicateDomainEq
    && w1PositivesOk
    && w1NegativesOk
    && w1FacadeNotReexported;
  assert(w1V3SingleGroupPredicateOnly, 'W1 single-group predicate only and guard consistency');

  const w1ScopeStatic = verifyW1ScopeStatic();
  const w1P3dPositives = ['山Zed', '山东Qingdao', '川Vega', '石Zed2', '山川Talo', '云Brin'];
  const w1P3dNegatives = [
    'TheZed', 'NotZed', 'ZedThe', 'ZedNot', 'Zed\u200bthe', 'the\u200bZed',
    'theZed', 'notZed', '山TheZed', '山Zed-Tool', '山Zed\u200bTool',
  ];
  const w1P3dPositiveOk = w1P3dPositives.every((value) => (
    sidecarTokenizer.isEvidenceP2DbOpaqueAtomV3(value) === true
    && sidecarTokenizer.evidenceValueTextHasBlockedStructure(value) === false
    && sidecarEvidence.classifyEvidence(`I use ${value}`, value).outcome === 'direct'
    && sidecarEvidence.classifyEvidenceDirectness(`I use ${value}`, value).trusted === true
  ));
  const w1P3dNegativeOk = w1P3dNegatives.every((value) => (
    sidecarTokenizer.isEvidenceP2DbOpaqueAtomV3(value) === false
    && sidecarTokenizer.evidenceValueTextHasBlockedStructure(value) === true
    && sidecarEvidence.classifyEvidence(`I use ${value}`, value).outcome === 'not_direct'
    && sidecarEvidence.classifyEvidenceDirectness(`I use ${value}`, value).trusted === false
  ));
  const w1PredicateOk = w1P3dPositiveOk && w1P3dNegativeOk;
  assert(w1PredicateOk, 'W1 rev8 P3(d) predicate positive/negative behavior');
  const w1Rev8ScopeBoundaryIntact = w1ScopeStatic.whitelistOk === true
    && w1ScopeStatic.integrationOk === true
    && w1ScopeStatic.n1IntegrationCodemodOk === true
    && w1ScopeStatic.rolePolicyPinOk === true
    && w1ScopeStatic.rolePolicyBaseOk === true
    && w1ScopeStatic.protectedLedgerPinOk === true
    && w1ScopeStatic.protectedFilesPinOk === true
    && w1ScopeStatic.abOk === true
    && w1ScopeStatic.syncOk === true
    && w1ScopeStatic.normalizationOk === true
    && w1ScopeStatic.ciWorkflowPinOk === true
    && w1ScopeStatic.memoryRuntimePackageJsonPinOk === true
    && w1ScopeStatic.packageLockPinOk === true
    && w1ScopeStatic.frozenLayoutOk === true
    && w1PredicateOk === true;
  assert(w1Rev8ScopeBoundaryIntact, 'W1 rev8 scope boundary + predicate intact');

  // U1 O-1 seed anchor / non-seed active canonical / pack tamper rejection:
  const seedAnchorDecision = sidecarEvidence.classifyEvidence('I use VS Code', 'VS Code');
  const seedO1Anchor = seedAnchorDecision.grammarVersion === 'evidence-grammar-v4'
    && seedAnchorDecision.grammarHash === '0f56f03b4661931616b4c41d6e01e1d8e8aba54569057c79eb3a98581d591bd5'
    && seedAnchorDecision.ruleId.startsWith('evidence-auth-v1:');
  assert(seedO1Anchor, 'U1 seed O-1 grammarVersion/grammarHash/rulePrefix anchor');
  const extraPack = JSON.parse(JSON.stringify(seedPacks[0]));
  extraPack.packId = 'zz-u1-non-seed-extra';
  extraPack.entries = [];
  extraPack.contentHash = sidecarLexiconView.computePackContentHash(extraPack);
  const nonSeedView = sidecarLexiconView.buildLexiconView([...seedPacks, extraPack]);
  const nonSeedO1Composition = nonSeedView.isSeed === false
    && nonSeedView.decisionGrammarVersion === 'evidence-lexicon-v4'
    && nonSeedView.decisionGrammarHash === nonSeedView.activeCompositionHash;
  assert(nonSeedO1Composition, 'U1 non-seed O-1 composition grammarVersion/grammarHash');
  const nonSeedEngine = sidecarEngineFactory.createPackDrivenEngine([...seedPacks, extraPack], {
    normalizeB1: sidecarNormalization.normalizeB1,
    registry: { activeCanonical: sidecarEngineSingleton.E.view.activePackRecords },
  });
  const nonSeedDecision = nonSeedEngine.classifyEvidence('I use VS Code', 'VS Code');
  assert(nonSeedDecision.grammarVersion === 'evidence-lexicon-v4'
    && nonSeedDecision.grammarHash === nonSeedView.activeCompositionHash, 'U1 non-seed classify O-1 metadata');
  const tamperedPack = JSON.parse(JSON.stringify(seedPacks[0]));
  tamperedPack.packVersion = '9.9.9';
  let packTamperRejected = false;
  try {
    sidecarLexiconView.buildLexiconView([tamperedPack]);
  } catch (error) {
    packTamperRejected = String(error?.message ?? error).includes('PACK_HASH_MISMATCH');
  }
  assert(packTamperRejected, 'U1 tampered pack contentHash rejected (PACK_HASH_MISMATCH)');
  const lexiconModuleCountK = readdirSync(join(ROOT, 'packages/memory-runtime/src/sidecar/evidence/lexicon')).filter((name) => name.endsWith('.ts')).length;
  assert(lexiconModuleCountK === UNIFIED_LEXICON_MODULE_COUNT_K, 'U1/U2/U3 K=25 lexicon module count');
  const v4ContractSha = sha256File(join(ROOT, UNIFIED_LEXICON_CONTRACT_REL));
  assert(v4ContractSha === UNIFIED_LEXICON_CONTRACT_SHA256, 'U1 frozen v4 contract sha256');
  checks.push({
    name: 'u1-unified-lexicon-v4',
    contractSha256: v4ContractSha,
    lexiconModuleCountK,
    sidecarRootNewTsCount: 0,
    ciWorkflowSha256: U1_CI_WORKFLOW_SHA256,
    seedO1Anchor,
    nonSeedO1Composition,
    packTamperRejected,
    n1IntegrationTestSha256: w1ScopeStatic.integrationTestSha256,
    n1IntegrationReverseProjectionSha256: w1ScopeStatic.integrationProjectionSha256,
    n1IntegrationCodemodOk: w1ScopeStatic.n1IntegrationCodemodOk,
    memoryRuntimePackageJsonSha256: w1ScopeStatic.memoryRuntimePackageJsonSha256,
    memoryRuntimePackageJsonPinOk: w1ScopeStatic.memoryRuntimePackageJsonPinOk,
    packageLockSha256: w1ScopeStatic.packageLockSha256,
    packageLockPinOk: w1ScopeStatic.packageLockPinOk,
    rolePolicyCurrentSha256: w1ScopeStatic.rolePolicyCurrentSha256,
    rolePolicyBaseSha256: w1ScopeStatic.rolePolicyBaseSha256,
    rolePolicyPinOk: w1ScopeStatic.rolePolicyPinOk,
    rolePolicyBaseOk: w1ScopeStatic.rolePolicyBaseOk,
    protectedLedgerSha256: w1ScopeStatic.protectedLedgerSha256,
    protectedLedgerPinOk: w1ScopeStatic.protectedLedgerPinOk,
    protectedLedgerCount: w1ScopeStatic.protectedLedgerCount,
    protectedFilesPinOk: w1ScopeStatic.protectedFilesPinOk,
    frozenLayoutManifestPath: w1ScopeStatic.frozenLayoutManifestPath,
    frozenLayoutManifestSha256: w1ScopeStatic.frozenLayoutManifestSha256,
    frozenLayoutManifestSelfSha256: w1ScopeStatic.frozenLayoutManifestSelfSha256,
    frozenLayoutStatus: w1ScopeStatic.frozenLayoutStatus,
    frozenLayoutDistAllFiles: w1ScopeStatic.frozenLayoutDistAllFiles,
    frozenLayoutW2FileSha256: w1ScopeStatic.frozenLayoutW2FileSha256,
    frozenLayoutVerificationFileSha256: w1ScopeStatic.frozenLayoutVerificationFileSha256,
    frozenLayoutVerificationContentSha256: w1ScopeStatic.frozenLayoutVerificationContentSha256,
    frozenLayoutOk: w1ScopeStatic.frozenLayoutOk,
    blockerPriorityCount: blockerPriority.length,
    noTsNocheck: true,
  });

  checks.push({
    name: 'pr3-evidence-engine',
    grammarVersion: grammarMeta.version,
    grammarHash: grammarMeta.hash,
    grammarEntries: grammarMeta.entries,
    grammarBytes: grammarMeta.bytes,
    grammarRules: grammarMeta.rules,
    grammarImmutable: true,
    grammarMetaHash: sidecarGrammar.EVIDENCE_CATEGORY_META_HASH,
    grammarMetaPinned: true,
    triState: ['direct', 'not_direct', 'undecided'],
    directRules: ['S1_FIRST_PERSON_ASSERTION', 'S2_SELF_POSSESSIVE', 'S3_VALUE_FIRST_RELATIVE', 'S4_DIRECTIVE', 'S6_SELF_HEDGE'],
    legacyCompat: true,
    stage2Guard: true,
    undecidedFailClosed: true,
    valueGuardCore: pr3ValueCore,
    rolePolicyDirectAuthorized: pr3DirectEval.ok,
    rolePolicyPastedRejected: !pr3PastedEval.ok,
    rolePolicySkillBinding: pr3SkillEval.ok,
    rolePolicyStructuralValueRejected: !pr3StructuralEval.ok,
    fenceIsolation: !pr3FenceEval.ok,
    summaryOnlyRejected: !pr3SummaryEval.ok,
    contextInputCap: pr3HugeContext.outcome === 'undecided',
    q4MultiBlockerPriorityAndSingleReason,
    q6LegacyAssertionProfile,
    q7CapPrecedenceExact,
    q11NormalizationFileAndVersionPin,
    q11RuntimeUnicodeExplicitOverride,
    w1V3SingleGroupPredicateOnly,
    w1Rev8ScopeBoundaryIntact,
    seedO1Anchor,
    nonSeedO1Composition,
    packTamperRejected,
    blockerPriorityCount: blockerPriority.length,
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

function runW2MatrixAndStaticNamingGate() {
  assert(W2_MATRIX_TEST_FILES.length === 13, 'W2_MATRIX_TEST_FILES must contain 13 paths');
  const activeMatrix = W2_MATRIX_TEST_FILES.slice(0, W2_EXPECTED_MATRIX_COUNT);
  assert(activeMatrix.length === W2_EXPECTED_MATRIX_COUNT, 'W2 active matrix count mismatch');
  for (const rel of activeMatrix) assert(existsSync(join(ROOT, rel)), `W2 matrix suite missing: ${rel}`);
  const forbiddenIdentifiers = ['computeB1SourceChunkId', 'classifyB1Evidence', 'evaluateB1Candidate'];
  for (const rel of addedNonTsAllowedPaths) {
    if (!rel.endsWith('.test.mjs') || !existsSync(join(ROOT, rel))) continue;
    const text = readFileSync(join(ROOT, rel), 'utf8');
    for (const token of forbiddenIdentifiers) assert(!text.includes(token), `W2 test naming gate forbidden identifier ${token} in ${rel}`);
    assert(!text.includes('@mebular/memory-runtime/deletion-origin-v2'), `W2 test naming gate forbidden subpath in ${rel}`);
  }
  const jestBin = join(ROOT, 'node_modules', 'jest', 'bin', 'jest.js');
  assert(existsSync(jestBin), `jest bin missing: ${jestBin}`);
  const tmpDir = mkdtempSync(join(tmpdir(), 'w2-matrix-'));
  const outFile = join(tmpDir, 'jest-results.json');
  try {
    assert(!resolve(tmpDir).startsWith(resolve(ROOT) + sep), 'w2 matrix temp dir must be outside repo');
    const res = spawnSync(
      process.execPath,
      ['--experimental-vm-modules', jestBin, ...activeMatrix, '--runInBand', '--ci', '--json', '--outputFile', outFile],
      { cwd: ROOT, encoding: 'utf8', timeout: 1800000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env } },
    );
    assert(res.status === 0, `w2 matrix jest failed: status=${String(res.status)} stderr=${String(res.stderr ?? '').slice(0, 2000)}`);
    assert(existsSync(outFile), 'w2 matrix jest results file missing');
    const results = JSON.parse(readFileSync(outFile, 'utf8'));
    assert(results.numFailedTests === 0 && results.numPendingTests === 0 && results.numTodoTests === 0, 'w2 matrix has failed/pending/todo tests');
    assert(results.numFailedTestSuites === 0 && results.numTotalTests > 0, 'w2 matrix failed suites or zero tests');
    assert(results.numPassedTests === results.numTotalTests, 'w2 matrix passed tests != total tests');
    assert(results.numTotalTestSuites === activeMatrix.length && results.numPassedTestSuites === activeMatrix.length, 'w2 matrix suite count mismatch');
    assert(Array.isArray(results.testResults) && results.testResults.length === activeMatrix.length, 'w2 matrix testResults length mismatch');
    assert(results.testResults.every((entry) => entry.status === 'passed'), 'w2 matrix suite result not passed');
    const actualSet = new Set(results.testResults.map((entry) => relative(ROOT, entry.name).split(sep).join('/')));
    const expectedSet = new Set(activeMatrix);
    assert(actualSet.size === activeMatrix.length, 'w2 matrix actual suite set size mismatch');
    for (const suite of actualSet) assert(expectedSet.has(suite), `w2 matrix unexpected suite: ${suite}`);
    for (const suite of expectedSet) assert(actualSet.has(suite), `w2 matrix missing suite: ${suite}`);
    const displayCommand = `node --experimental-vm-modules node_modules/jest/bin/jest.js ${activeMatrix.join(' ')} --runInBand --ci --json`;
    return {
      expectedMatrixCount: W2_EXPECTED_MATRIX_COUNT,
      matrixFiles: activeMatrix,
      totalSuites: activeMatrix.length,
      numTotalTests: results.numTotalTests,
      numPassedTests: results.numPassedTests,
      numFailedTests: 0,
      numPendingTests: 0,
      numPassedTestSuites: results.numPassedTestSuites,
      numFailedTestSuites: 0,
      displayCommand,
    };
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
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
    const w2Matrix = args.verifyB1W2
      ? (() => {
        assert(contract.sha256 === DESIGN_CONTRACT_SHA256 && DESIGN_CONTRACT_SHA256 === '5d886fdd6e29412780ed1f98b3ca314457fa60e4e06569feef82fdf4395e8d53', 'r12 design contract sha256 pin mismatch for --verify-b1-w2');
        return runW2MatrixAndStaticNamingGate();
      })()
      : null;
    const manifest = {
      schema: 1,
      kind: 'memory-extraction-b1-development-manifest',
      stage: 'PR-1',
      stages: ['PR-1', 'PR-2'],
      pr2: {
        scope: ['evidence-authority', 'role-policy', 'supersede-policy', 'trust-score', 'provenance-attestation', 'detail-provenance', 'recall-projection'],
        gateDormantByDefault: true,
        sidecarVersionDeclaresB1: false,
        capabilityAttestation: 'independent-256bit-secret-fixed-file',
        fixtureBindingsUnchanged: true,
      },
      generatedAt: new Date().toISOString(),
      designContract: contract,
      unifiedLexiconContract: {
        path: UNIFIED_LEXICON_CONTRACT_REL,
        sha256: UNIFIED_LEXICON_CONTRACT_SHA256,
        verified: true,
      },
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
      ...(w2Matrix !== null ? { w2Matrix } : {}),
    };
    if (args.verifyB1W2) {
      assert(manifest.gate.B1_CAPABILITY_RELEASE_GATE === false, 'B1 capability release gate must remain false');
    }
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

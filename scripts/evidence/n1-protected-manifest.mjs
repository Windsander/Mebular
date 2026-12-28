// Authoritative N1 protected-boundary manifest (CD-N1-01 + G0-H zero-change protected files).
// These pins are intentionally hardcoded; the writable repo ledger is validated against them.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const ZERO_CHANGE_PROTECTED_LEDGER_REL = 'scripts/evidence/zero-change-protected-files.json';
export const ZERO_CHANGE_PROTECTED_LEDGER_SHA256 = '82e6c0479b715028f803f43328377e33d992257dee17797cc762c8bd310c41ea';
export const ROLE_POLICY_REL = 'packages/memory-runtime/src/sidecar/role-policy.ts';
export const ROLE_POLICY_BEFORE_SHA256 = '1b1e3007d30e18a0d29a4ff29f24e07a652e3219f2bccc7e005ed45f51b9cc63';
export const ROLE_POLICY_N1_SHA256 = '29cf26ad45c99774b5b49e0925a58e1331012b4846e02ed4be6829d2247b5b34';
export const INTEGRATION_TEST_REL = 'tests/integration/memory-extraction-b1/b1-pr2-integration.test.mjs';
export const INTEGRATION_TEST_BEFORE_SHA256 = '4545141217799aad441e8a8f6db8420b155206f786f8e6f386b720f9dd48a6e9';
export const INTEGRATION_TEST_N1_SHA256 = '3fa9bf2b626c6044fac1f0a845a147ebdf622a6daeb92393dc1e29be276b85b2';

export const PROTECTED_FILE_PINS = Object.freeze([
  {
    path: ROLE_POLICY_REL,
    beforeSha256: ROLE_POLICY_BEFORE_SHA256,
    afterSha256: ROLE_POLICY_N1_SHA256,
    policy: 'identifier-only-rename-in-N1',
  },
  {
    path: 'packages/memory-runtime/src/sidecar/trust-score.ts',
    beforeSha256: 'c6ba06afefff5e4f3c9dfda2d6c7b91051525de1552756637c4143e143e1bb22',
    afterSha256: 'c6ba06afefff5e4f3c9dfda2d6c7b91051525de1552756637c4143e143e1bb22',
    policy: 'byte-identical-zero-diff-KEEP',
  },
  {
    path: 'packages/memory-runtime/src/sidecar/normalization.ts',
    beforeSha256: '301d2beaf52aa498f6e476ec691190d4db492b49ba068ae92d62300dbbd3c3d0',
    afterSha256: '301d2beaf52aa498f6e476ec691190d4db492b49ba068ae92d62300dbbd3c3d0',
    policy: 'byte-identical-zero-diff-KEEP',
  },
  {
    path: 'packages/memory-runtime/src/sidecar/model-tuple.ts',
    beforeSha256: '1fea0a3c899e4dc78181336c5f42c0700c4e01ea17d01d242f1d100619b3f767',
    afterSha256: '1fea0a3c899e4dc78181336c5f42c0700c4e01ea17d01d242f1d100619b3f767',
    policy: 'byte-identical-zero-diff-KEEP',
  },
  {
    path: 'packages/memory-runtime/src/sidecar/b1-release-gate.ts',
    beforeSha256: '1210a241b8a05f771f63eaebe23ba53e4368fa185f1dfb86c6f01e79bc4e26ba',
    afterSha256: '1210a241b8a05f771f63eaebe23ba53e4368fa185f1dfb86c6f01e79bc4e26ba',
    policy: 'byte-identical-zero-diff-KEEP',
  },
  {
    path: 'packages/memory-runtime/src/sidecar/supersede-policy.ts',
    beforeSha256: 'ec324fab93bd5882d23dbc4f7d2b9bb5ecd5dea51324a5238da54a73cf0e11e6',
    afterSha256: 'ec324fab93bd5882d23dbc4f7d2b9bb5ecd5dea51324a5238da54a73cf0e11e6',
    policy: 'byte-identical-zero-diff-KEEP',
  },
  {
    path: 'packages/memory-runtime/src/sidecar/provenance-attestation.ts',
    beforeSha256: '3c6310eb456484e4ff481d21ca25bf5fffea59e14ed9a2cba0ca28679296a025',
    afterSha256: '3c6310eb456484e4ff481d21ca25bf5fffea59e14ed9a2cba0ca28679296a025',
    policy: 'byte-identical-zero-diff-KEEP',
  },
  {
    path: 'packages/memory-runtime/src/sidecar/atomic-json.ts',
    beforeSha256: '087ba0b8c76332eb236a9bffa473a7187574e2c721950a8a3ed5bd4a75658764',
    afterSha256: '087ba0b8c76332eb236a9bffa473a7187574e2c721950a8a3ed5bd4a75658764',
    policy: 'byte-identical-zero-diff-KEEP',
  },
  {
    path: 'tests/mcp/memory-capability-ab.test.mjs',
    beforeSha256: '44d9e9c0a6e06b9a86f6cdb1100a1c4dc1dad653c5c9e2bd5ab284ec7edeb18a',
    afterSha256: '44d9e9c0a6e06b9a86f6cdb1100a1c4dc1dad653c5c9e2bd5ab284ec7edeb18a',
    policy: 'byte-identical-zero-diff-KEEP',
  },
  {
    path: INTEGRATION_TEST_REL,
    beforeSha256: INTEGRATION_TEST_BEFORE_SHA256,
    afterSha256: INTEGRATION_TEST_N1_SHA256,
    policy: 'identifier-only-rename-in-N1-per-CD-N1-01',
  },
]);

export const PROTECTED_FILE_PATHS = Object.freeze(PROTECTED_FILE_PINS.map((p) => p.path));

export function reverseN1IntegrationIdentifiers(text) {
  return text
    .replaceAll('computeEvidenceSourceChunkId', 'computeB1SourceChunkId')
    .replaceAll('evaluateEvidenceCandidate', 'evaluateB1Candidate');
}

export function validateProtectedLedgerShape(ledger) {
  const errors = [];
  if (!ledger || typeof ledger !== 'object' || !Array.isArray(ledger.files)) {
    return { ok: false, errors: ['ledger.files must be an array'], count: 0, paths: [] };
  }
  const files = ledger.files;
  if (files.length !== PROTECTED_FILE_PINS.length) errors.push(`ledger files length ${files.length} !== ${PROTECTED_FILE_PINS.length}`);
  const paths = files.map((f) => (f && typeof f === 'object' ? f.path : null));
  if (new Set(paths).size !== paths.length) errors.push('ledger contains duplicate paths');
  const expected = new Set(PROTECTED_FILE_PATHS);
  for (const p of paths) if (!expected.has(p)) errors.push(`ledger unexpected path: ${String(p)}`);
  for (const pin of PROTECTED_FILE_PINS) {
    const entry = files.find((f) => f && f.path === pin.path);
    if (!entry) { errors.push(`ledger missing path: ${pin.path}`); continue; }
    if (entry.sha256At5f55d1d3 !== pin.beforeSha256) errors.push(`ledger before-sha mismatch: ${pin.path}`);
    if (Object.prototype.hasOwnProperty.call(entry, 'sha256InN1') && entry.sha256InN1 !== pin.afterSha256) {
      errors.push(`ledger after-sha mismatch: ${pin.path}`);
    }
  }
  return { ok: errors.length === 0, errors, count: files.length, paths: paths.slice().sort() };
}

export function readAndValidateProtectedLedger(rootDir) {
  const abs = path.join(rootDir, ZERO_CHANGE_PROTECTED_LEDGER_REL);
  const errors = [];
  if (!fs.existsSync(abs)) return { ok: false, errors: ['ledger missing'], sha256: null, shape: { ok: false, errors: ['ledger missing'], count: 0, paths: [] }, ledger: null };
  const bytes = fs.readFileSync(abs);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== ZERO_CHANGE_PROTECTED_LEDGER_SHA256) errors.push(`ledger sha256 mismatch: expected ${ZERO_CHANGE_PROTECTED_LEDGER_SHA256} got ${sha256}`);
  let ledger = null;
  try { ledger = JSON.parse(bytes.toString('utf8')); } catch (e) { errors.push(`ledger invalid JSON: ${String(e?.message ?? e)}`); }
  const shape = validateProtectedLedgerShape(ledger);
  if (!shape.ok) errors.push(...shape.errors);
  return { ok: errors.length === 0, errors, sha256, shape, ledger };
}

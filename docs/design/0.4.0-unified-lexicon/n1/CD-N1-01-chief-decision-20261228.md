# Chief Decision CD-N1-01 — N1 protected integration test contract conflict

- Date: 2026-12-28 (UTC)
- Authority: Chief (`ses_def6755c2ffePLCmuZKJ9660RV`)
- Slice: 0.4.0 N1 generic naming cleanup (branch `feat/0.4-n1-naming-cleanup`, base `42e32824eb6d476cb510e02cbc1ac3dab1f45ecf`)
- Status: binding for N1; to be recorded in N1 evidence and reviewed by Track A/B independent delta review
- Frozen G0 v4 docs MUST NOT be modified (their bytes remain frozen)

## 1. Contract conflict

The frozen v4 contract contains two clauses that cannot both hold after N1:

1. §11.1 / G0-H `zero-change-protected-files.json` lists
   `tests/integration/memory-extraction-b1/b1-pr2-integration.test.mjs`
   (sha256 at `5f55d1d3` = `4545141217799aad441e8a8f6db8420b155206f786f8e6f386b720f9dd48a6e9`)
   with N1 policy `byte-identical-KEEP (v3.5 frozen integration pin 45451412…)`.
2. §12 / NC-2 and §12.3 require all N1-mapped `B1`/`b1` evidence exports to be renamed
   with `keepLegacyAlias=false` (no legacy export alias) and all v4 tests/runner to use
   the new generic names.

The protected integration test imports and calls:
- `computeB1SourceChunkId` from `evidence.ts` (N1 name `computeEvidenceSourceChunkId`)
- `evaluateB1Candidate` from `role-policy.ts` (N1 name `evaluateEvidenceCandidate`)

N1 implementation kept the protected file byte-identical and added no legacy aliases, so
the 12-test integration suite fails to load (`SyntaxError: ... does not provide an export named
'computeB1SourceChunkId'`), leaving 196/208 Jest tests passing. This is a genuine contract
contradiction, not an implementation defect; the G0 N1 preview only exercised the 175
evidence unit tests and did not run this integration test.

## 2. Decision

Authorize a **one-time, mechanical, identifier-only AST codemod** in
`tests/integration/memory-extraction-b1/b1-pr2-integration.test.mjs` limited to exactly
the two imported renamed symbols:

- `computeB1SourceChunkId` -> `computeEvidenceSourceChunkId`
- `evaluateB1Candidate` -> `evaluateEvidenceCandidate`

at import specifiers and identifier usage sites. The file path, filename, test titles,
assertions, expectations, strings, comments, ordering, and line count policy remain
unchanged; no test may be deleted, skipped, or weakened.

All of the following remain binding:
- No legacy B1/b1 export alias (`keepLegacyAlias=false`, NC-2 / G-N1 rule unchanged).
- No modification to any frozen G0 doc (contract, manifest, ledger, freeze record).
- `normalization.ts`, `trust-score.ts`, `model-tuple.ts`, `b1-release-gate.ts`,
  `supersede-policy.ts`, `provenance-attestation.ts`, `atomic-json.ts`, and
  `tests/mcp/memory-capability-ab.test.mjs` remain byte-identical to `5f55d1d3`.
- `role-policy.ts` remains only the already-authorized identifier-only N1 codemod
  (before `1b1e3007…`, after `29cf26ad…`).
- U1 commit `42e32824…` must contain the integration test byte-identical to `5f55d1d3`
  (verify directly from git).
- `B1_CAPABILITY_RELEASE_GATE=false`, all KEEP values (`b1-trust-v1`, `meta.b1`,
  `meta.b1Extraction`, `nfkc-utf16-v1`, `15.1.0`, sourceChunkId format, wire provenance
  field names), fixtures, and 0.3.x AB/outbox/sync/wire behavior are unchanged.

## 3. Required proof and gate updates

1. Pin the post-N1 integration test sha256 in N1 evidence. Prove the ONLY delta vs
   `5f55d1d3` is the two identifiers (plus the previously authorized W1 tuple/nextId
   patch): mechanically reverse the two identifiers in the N1 file and assert the
   resulting bytes have sha256
   `4545141217799aad441e8a8f6db8420b155206f786f8e6f386b720f9dd48a6e9`
   (exact W1-patched file), and keep the existing W1 tuple/nextId revert/constraint
   proof against `W1_GIT_BASE`.
2. Update `scripts/evidence/zero-change-protected-files.json` (repo copy only; G0-H
   original untouched) with an explicit N1 policy note for this file naming CD-N1-01 and
   the pinned after-sha256.
3. Update N1 verification scripts with an explicit pinned exception for this file:
   - `u1-verify-protected-and-layout.mjs`: verify U1/base sha and the exact pinned N1
     after sha; all other 8 non-role protected files byte-identical.
   - `n1-verify-gn1-naming.mjs` check 5: same explicit before/after pin; must remain
     10/10 PASS and must not weaken any check.
   - `n1-build-evidence.mjs`: record integration test before/after sha and policy
     `identifier-only-rename-in-N1-per-CD-N1-01`; remove the unresolved open item after
     passing.
   - `u1-build-jest-summary.mjs`: full Jest summary must be 208/208 pass, 0 blocked,
     `contractConflict: null`; remove the temporary blocked-suite accommodation.
4. Update `scripts/release/verify-memory-extraction-b1.mjs`:
   - Keep `W1_INTEGRATION_BASE_SHA256` and `W1_INTEGRATION_PATCHED_SHA256`
     (`45451412…`) pins intact.
   - Add the pinned N1 integration test sha256 and accept it only when reverse-applying
     the exact two-identifier rename yields bytes with sha256 `45451412…`; then run the
     existing W1 tuple/nextId patch constraint on that W1-patched projection.
   - No weakening of whitelist, CI workflow sha pin, tree hash, or negative controls;
     `tests/integration/memory-extraction-b1/verify-runner.test.mjs` must still pass 6/6.
5. Re-run the full N1 evidence matrix on the new final commit and refresh all manifests /
   clean-archive evidence / N1 ledger/summary / U1 refreshed evidence as required:
   build + lint clean, Jest 208/208 (175 evidence + 6 verify-runner + 27 integration),
   verify runner repo clean + clean archive exit 0 (99/396), G-N1 10/10, protected-layout
   29/29, 90k O-2 exact, 60k/300k/200k/5m/200k evaluate diffs 0, budget 88/88,
   mutations 15/15, ProtectedGolden 59/59, interfaces, static-gate A/B 6/6, perf/64MB
   6/6, fixtures 4/4, frozen G0 docs 4/4 unchanged, K=13 / sidecar root 0 new .ts,
   `B1_CAPABILITY_RELEASE_GATE=false`.
6. Record CD-N1-01 in N1 evidence (e.g., `docs/design/0.4.0-unified-lexicon/n1/`
   decision record and ledger) without modifying any frozen G0 doc. Push branch and
   report final fixed commit SHA + all evidence to Chief; Track A/B delta review is
   required before merge.

## 4. Rationale

The alternative choices are both worse/forbidden: keeping old exports as aliases
violates NC-2/G-N1; leaving the 12-test suite broken violates CI/full-Jest and loses
end-to-end coverage. A pinned, reversible two-identifier codemod preserves test
semantics and coverage while keeping all security/protection gates intact.

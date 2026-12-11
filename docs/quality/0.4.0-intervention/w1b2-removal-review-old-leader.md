# W1-B2 removal review — old leader

Date: 2026-12-11
Subject: removal commit `f0012894b1d189d62f5ef6f9b8b5d64578181bd8` (parent `643f1dc7bec53f3fee3f56b64cd0f39f900f869d`) on `feat/0.4-read-governance`
Decision under review: option A — keep `354c935ece3b4dbb80312c31e0c6c38b3cb33ed8` in history, add the removal commit; final product code has no candidate quality gate. The removal decision itself is not relitigated.

## VERDICT: PASS

P0 findings: none.
P1 findings: none.

## Evidence

### 1. Commit, scope and history

- HEAD is `f0012894`; parent is `643f1dc7`; the commit touches **10 files**, `+283 / −648`.
- `354c935e` (original W1-B2 commit) remains an ancestor of HEAD.
- Branch is **38 commits ahead of `origin/main`** (`ea6b3aa766deb7c8aaf63ddf673fa97229096397`, v0.3.9). There is no remote `feat/0.4-read-governance` branch, no PR, no merge/push, and the worktree was clean before this review file.
- `git diff --name-only 643f1dc7..f0012894` contains no B3/B4/w1b4 evidence path. B4 was not rerun.

### 2. Gate removed from product and tests

- `config.ts`: the `SidecarCandidateQualityGateSettings` type, `SidecarRecallSettings.candidateQualityGate`, defaults and normalization are removed.
- `collectConfigDeprecations` now emits `legacy_candidate_gate_ignored` for a direct `recall` key matching `^candidate.?quality.?gate$` (camelCase, snake_case and separator variants); `assertNoLegacyConfigKeys` does not reject it.
- `recall.ts`: `applyCandidateQualityGate`, its call before `eligible`, the `quality_gate` silence branch and the `candidate_quality_gate` warning are removed. `silenceReasonFor` no longer produces `quality_gate`.
- `git grep`/`rg` for `candidateQualityGate|CandidateQualityGate|candidate_quality_gate|quality_gate|applyCandidateQualityGate` in `src`, `packages` and `tests` returns **no matches**. Remaining mentions are docs, evidence and history only.
- Direct `loadSidecarConfig` check with both old camelCase and snake_case keys: warning `legacy_candidate_gate_ignored`, no throw, normalized `recall` contains no gate key. No re-enable path was found.

### 3. Planner, must_speak and conflict floor

- For enforced `/context` planner (`plannerWindowFull`), the gate call is gone and `rankCandidates(eligible)` receives the full eligible window before planning; final injection selection still applies the existing novelty/maxFragments rules after the decision.
- New W1-C `heuristic-must-speak` regression: a low-score fact whose final is in `[0.35, 0.5)` has no `filteredReason`, reaches the heuristic planner, produces `mustSpeak=true` / `reason=must_speak:*`, and is actually injected. The 5-test W1-C harness passes.
- Conflict candidates are no longer gate-filtered; existing conflict tests in the 50-suite matrix pass. No new dedicated conflict regression was added, but the removal is structural and the existing conflict coverage remains green.

### 4. W1-A/W1-B1 and public surface preserved

- W1-A `8ee93bee` and W1-B1 `4249b0ff` code is untouched; `low_score=0.35` remains (recall candidate filter).
- `tests/acceptance/w1a-lexical-score-e2e.test.mjs` and `tests/acceptance/w1b-provenance-merge-e2e.test.mjs` pass in the 50-suite run.
- `packages/mcp` is not in the diff; `check:surface-parity` passes 11/11 with 29 tools. Planner implementation, domain policy, lifecycle, sync and outbox files are not in the diff.

### 5. Tests actually run in this review

- `config.test.ts` + `recall.test.ts`: **2 suites / 71 tests passed**.
- `w1c-wiring-harness.test.mjs`: **1 suite / 5 tests passed**.
- `w1d-single-domain-acceptance.test.mjs`: **1 suite / 6 tests passed**.
- W1-F matrix (`tests/acceptance`, `packages/memory-runtime/tests/sidecar`, `tests/mcp/memory-capability-http.test.mjs`, `tests/memory/lexical-integration.test.ts`, `tests/hermes/HermesMemoryProvider.test.ts`): **50 suites / 709 tests passed** — exact match with the child report.
- `npm run build`: pass (architecture check, tsc core/memory-runtime/service/fleet).
- Targeted ESLint on the six changed source/test files: **0 problems**.
- `check:docs`: pass; `check:cleanliness`: **0 errors / 0 warnings**; `check:surface-parity`: **11/11**.

### 6. Boundary

- “Planner always sees the full eligible window” is true for the **enforced `/context` planner**. `off`, `shadow` and `/recall` retain their legacy pre-planner truncation by design; the removal commit does not change shadow semantics.
- B2/B3/B4 evidence is unchanged and was not rerun. B4 remains internal, non-official, one-run-per-arm, underpowered, **NO SIGNAL**.
- Historical docs (B0, W1-E, frozen B2/B3/B4 protocols) still mention the removed gate or `section 8.1`; they are dated/frozen records intentionally not edited. This is documentation history, not a product/test reference. A later doc-only note could qualify the removal record’s “always” wording and point frozen B4 readers to `431e7819` for section 8.1; no behavior gap.
- This review file is uncommitted and no product code was modified by the review.

## Conclusion

PASS. The commit matches option A and the stated scope: final code has no candidate quality gate, legacy keys are ignored with a stable warning, the enforced planner sees the full eligible window, the must_speak regression passes, W1-A/W1-B1 and the public MCP surface are preserved, and B3/B4 evidence is untouched. No P0/P1 findings.

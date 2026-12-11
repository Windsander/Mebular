# W1-B2 removal review — old leader

Date: 2026-12-11
Subject: final removal target `81a0d3a53f941debba6dd4ba2d43b64774f5b97c` (parent `ec91368c3ed3041db7cbfae43ac685e31d96f30b`) on `feat/0.4-read-governance`. This re-review supersedes the prior PASS targeting `f0012894b1d189d62f5ef6f9b8b5d64578181bd8` after the high advisor's P1.
Decision under review: option A — keep `354c935ece3b4dbb80312c31e0c6c38b3cb33ed8` in history, add the removal commit; final product code has no candidate quality gate. The removal decision itself is not relitigated.

## VERDICT: PASS

P0 findings: none.
P1 findings against `81a0d3a5`: none.
Closed P1: the high advisor's P1 against `f0012894` — a stale `candidate quality gate` comment at `recall.ts:1491` — is fixed by `81a0d3a5`.

## Evidence

### 1. Re-review target and scope

- `81a0d3a5` has parent `ec91368c`; it changes **1 file, 1 insertion / 1 deletion**, and the diff is comment-only:
  - `- * candidate quality gate 与默认公式共用同一事实来源。`
  - `+ * 默认公式与输出事实共用同一来源。`
- `git diff ec91368c..81a0d3a5` shows no other hunk. The `scoringFactsOf` implementation is unchanged.
- `ec91368c` only records the removal record and the two removal-review files; no product code.
- The substantive removal remains `f0012894` (10 files, `+283 / −648`); `354c935e` remains an ancestor. Branch is **40 commits ahead of `origin/main`** (`ea6b3aa7`), with no remote branch, no PR, no merge/push.

### 2. P1 closure and product-source cleanliness

- At `f0012894`, `git show f0012894:packages/memory-runtime/src/sidecar/recall.ts` matched the stale comment at line 1491. At `81a0d3a5` the same search returns **no matches**.
- Product-source search for `candidate quality gate|candidateQualityGate|quality_gate|candidate_quality_gate` in `src` and `packages` is clean.
- `git diff --check` is clean.
- The replacement comment accurately describes the unchanged fact source: the default formula and the output facts use the same source; the scoring snapshot is still read where required.

### 3. Removal behavior remains intact

- `config.ts`: gate type, default and normalization removed; legacy camelCase/snake_case keys emit only `legacy_candidate_gate_ignored`, with no throw and no re-enable. A direct `loadSidecarConfig` check confirmed the normalized config has no gate key.
- `recall.ts`: `applyCandidateQualityGate`, its call before `eligible`, the `quality_gate` silence branch and the `candidate_quality_gate` warning remain removed.
- Enforced `/context` planner receives the full eligible window. The W1-C `heuristic-must-speak` regression keeps a `[0.35, 0.5)` candidate unfiltered, reaches the planner with `mustSpeak=true`, and injects it.
- `low_score=0.35` remains. W1-A `8ee93bee` and W1-B1 `4249b0ff` behavior is untouched. `packages/mcp` is not in the diff; public surface parity passes 11/11 with 29 tools. Planner/domain/lifecycle/sync/outbox files are not in the diff.

### 4. Checks run for this re-review

- Targeted ESLint on `packages/memory-runtime/src/sidecar/recall.ts`: **0 problems**.
- `check:cleanliness`: **0 errors / 0 warnings**.
- `check:docs`: **7/7 PASS**.
- `config.test.ts` + `recall.test.ts`: **2 suites / 71 tests passed**.
- `git diff --check`: clean.

The earlier `f0012894` review evidence remains applicable because `81a0d3a5` is comment-only: W1-C **5/5**, W1-D **6/6**, W1-F matrix **50 suites / 709 tests passed**, build pass. These were not rerun on `81a0d3a5`; the only product change is the comment line.

### 5. B3/B4 and boundary

- `git diff --name-status f0012894..81a0d3a5` contains no B3/B4/w1b4 evidence path. B4 was not rerun.
- B4 remains internal, non-official, one-run-per-arm, underpowered, **NO SIGNAL**.
- “Planner always sees the full eligible window” is true for the enforced `/context` planner; `off`, `shadow` and `/recall` retain legacy pre-planner truncation by design.
- Historical docs and frozen B2/B3/B4 protocols still mention the removed gate or `section 8.1`; these are dated records, not product/test references.
- This review file is updated for `81a0d3a5` and uncommitted. No product code was modified by this review.

## Conclusion

PASS. `81a0d3a5` closes the high advisor's P1 with a comment-only change: the stale gate reference is gone, `scoringFactsOf` logic is unchanged, product-source search is clean, and the removal behavior, W1-A/W1-B1, public MCP surface and B3/B4 evidence remain intact. No P0/P1 findings against the final target.

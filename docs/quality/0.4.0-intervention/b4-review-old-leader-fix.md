# W1 B4 fix review — old leader

Date: 2026-12-10  
Subject: B4 P1 fix commit `f7b8d698` (fix-only re-review; no rerun)  
Scope: evidence/package fix only; no product/live edits, no B4 rerun, no scoring change. The original `b4-review-old-leader.md` is committed unchanged and was not rewritten.

## VERDICT: PASS

P1-1: **closed**. P1-2: **closed**. Remaining P0/P1: **none**. The B4 evidence package now passes from a clean archive, with the quality statement remaining **underpowered / unsupported**.

## P1-1 — clean-archive self-containment

- Commit `f7b8d698` rebuilds `SHA256SUMS` from tracked files only, relative paths, excluding `SHA256SUMS` itself.
- Evidence root: **106 tracked files**; `SHA256SUMS` has **105 entries**; the 12 ignored `*.log` entries are gone; **0 `.log` entries**.
- Clean `git archive f7b8d698` of the evidence root: **105/105 present**, `shasum -a 256 -c SHA256SUMS` exits **0**.
- `ARCHIVE-NOTE.md` is present and tracked; it documents the 12 local-only logs, why they are excluded, and that replay-critical evidence is tracked/hashed.
- Logs were not force-added. This closes the P1.

## P1-2 — underpowered / attempt-variance disclosure

The required statement is present in `README.md`, `provenance.json`, and `FREEZE-MANIFEST.json`, with the exact numbers:

- Attempt-1 baseline: **0.4210526** official passrate / **0.6127193** `avg_progress_score`.
- Attempt-2 baseline: **0.5789474** / **0.6846491**.
- Attempt-2 candidate: **0.5263158** / **0.6600877**.
- Baseline shift: **+0.1579** official / **+0.0719** progress; larger than the candidate−baseline difference (**−0.0526** / **−0.0246**).
- Text explicitly says **“B4 is underpowered for a quality statement. NO SIGNAL is not evidence of no effect,”** and requires a **powered repeated-run experiment with fresh/held-out tasks and a pre-registered design** before any quality claim.

This closes the P1.

## Result numbers unchanged

The fix did not touch result files. Recomputed from the raw `result.jsonl` files:

- baseline **44/71**, candidate **42/71**; delta **−2/71 = −0.028169**.
- Discordant: candidate-only **6**, baseline-only **8**, both pass **36**, both fail **21**.
- Exact two-sided McNemar **p = 0.79052734375** → **NO SIGNAL**.
- Official `overall_average_passrate`: **11/19** baseline vs **10/19** candidate (last-subtask-correct mean).
- Gate active: **7/71** `candidate_quality_gate` warning wraps vs **0/71** baseline.

## P0 / P1 remaining

None.

## P2 — non-blocking accuracy/transparency

1. **`avg_progress_score` is mislabeled.** `README.md` and `analysis.md` call it “mean per-task progress score.” The official `eval.py` defines it as the mean over papers of each paper’s progress score (`correct tasks / tasks in paper`) — i.e. the paper-macro task-pass rate. The values **0.684649** baseline / **0.660088** candidate are correct; the label is not. The per-task pass values are **0.619718 / 0.591549**. Correct the wording; no number changes.
2. **Freeze-record transparency.** `FREEZE-MANIFEST.frozenFiles` now records the post-fix `run-b4.sh`/`analyze-b4.mjs`/`finalize-b4.mjs` hashes. The frozen analysis/finalizer originals are still in `postRun`, but the pre-run `run-b4.sh` hash (`57118d92…`, commit `9fe37ec4`) is not. Add `frozenRunScriptSha256` / `currentRunScriptSha256` to `postRun`, and update `POST-RUN-PRESENTATION-NOTE.md` (it still says “two presentation/packaging changes” and does not mention the run-script manifest check/manifest copy). This is transparency only; the run, scoring and results are unchanged.

## Boundary

```text
B4 attempt-2 execution:            PASS (internal, one run per arm)
B4 NO SIGNAL:                      PASS / correct
B4 evidence package:               PASS (clean archive 105/105, exit 0, no .log)
B4 quality statement:              underpowered; not supported
Official / leaderboard:            not claimed
300 / 10k / default-on:            not claimed
B2b / threshold tuning:            NO
Live 0.3.7:                        untouched
Rerun / scoring / product change:  none
```

The fix closes both P1s. The result remains an internal NO SIGNAL snapshot; no quality benefit, harm, neutrality, official, scale or default-on claim is supported. The two P2s should be cleaned up before the report is cited further, but they do not block acceptance of the fix.

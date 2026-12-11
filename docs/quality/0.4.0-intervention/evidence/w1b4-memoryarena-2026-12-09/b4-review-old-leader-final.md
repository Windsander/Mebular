# B4 old-leader final review — 431e7819

Target commit: `431e7819157a064ea09fd4aa730f48aac1b3dbb9`  
Date: 2026-12-11  
Reviewer: old leader (independent, read-only)  
Scope: docs/evidence-only variance fix; diff `2f6b7c68..431e7819`

VERDICT: PASS

This PASS signs the final B4 docs-only variance fix `431e7819` only. It is not a retroactive sign of `9fe37ec4` or `2f6b7c68`; their prior verdicts stand.

## Verified independently

- Diff `2f6b7c68..431e7819`: 6 docs/evidence files only (`FREEZE-MANIFEST.json`, `POST-RUN-PRESENTATION-NOTE.md`, `README.md`, `SHA256SUMS`, `analysis.json`, `provenance.json`); no `all_results.json`, `result.jsonl`, `subset-eval.json`, product or live files changed.
- `README.md` no longer contains “The judge/model variance is therefore comparable to or larger than the effect being tested.” It keeps the observed attempt numbers and the observation that the baseline shift (+0.1579 official / +0.0719 progress) is larger than the attempt-2 candidate−baseline difference (−0.0526 / −0.0246), then states: “This is not a controlled variance estimate. The contributions of agent run variability, judge sampling and operational differences are unknown; estimate precision and cross-run stability are unknown.”
- `FREEZE-MANIFEST.json` and `provenance.json` carry the same `underpowered.varianceInterpretation` statement.
- `POST-RUN-PRESENTATION-NOTE.md` records the removal of the variance-magnitude inference.
- Gate wording is unchanged: 7/71 candidate wraps carried `candidate_quality_gate`; only 1 was fully `quality_gate`-silent (0 blocks / 0 fragments); the other 6 still produced 1–3 blocks; baseline 0/71.
- The “Requirements for any future quality claim” section and the archived reviews are unchanged.
- Clean `git archive 431e7819`: 106 tracked evidence files; 105 `SHA256SUMS` entries; 0 missing; `shasum -a 256 -c` exits 0; 0 `.log` entries.
- Results unchanged: baseline 44/71, candidate 42/71, delta −2/71 (−0.028169), exact two-sided McNemar p=0.7905273438, NO SIGNAL; quality underpowered/unsupported.
- No rerun, no scoring change, no official/default-on/300/10k claim; live 0.3.7 untouched.

## P0 / P1

- P0: none.
- P1: the variance-inference P1 is closed by `431e7819`.
- Remaining P0/P1: none.

## Boundary

```text
B4 final docs-only commit 431e7819: PASS
9fe37ec4 original commit:           BLOCKED (not retroactively signed)
2f6b7c68 prior final commit:        not retroactively changed
B4 attempt-2 execution:             PASS (internal, one run per arm)
B4 NO SIGNAL:                       PASS / correct
B4 evidence package:                PASS (clean archive 105/105, exit 0, no .log)
B4 quality statement:               underpowered; not supported
Official / leaderboard:             not claimed
300 / 10k / default-on:             not claimed
B2b / threshold tuning:             NO
Live 0.3.7:                         untouched
Rerun / scoring / product change:   none
```

VERDICT: PASS

# W1-B4 internal MemoryArena quality result

**Scope:** internal, non-official. No official MemoryArena, leaderboard, 300/10k or default-on claim.

**Task set:** existing pre-registered MemoryArena formal_reasoning_phys 71-task full-valid set (71 tasks, 19 papers).

**Official overall_average_passrate definition:** mean over 19 papers of `is_paper_correct`, where `is_paper_correct` is that paper's last-subtask correctness (baseline 11/19; candidate 10/19). It is not a mean of per-task pass rates. The per-task pass counts (44/71 vs 42/71) are the paired statistic used by McNemar.

| Arm | Official overall_average_passrate | Per-task pass | Pass | Fail | Gate-warning wraps | Blocks | Fragments |
|---|---:|---:|---:|---:|---:|---:|---:|
| baseline-auto | 0.5789473684210527 | 0.619718 | 44/71 | 27/71 | 0/71 | 75 | 75 |
| candidate-auto | 0.5263157894736842 | 0.591549 | 42/71 | 29/71 | 7/71 | 70 | 70 |

**Gate activity:** 7/71 candidate wraps carried the `candidate_quality_gate` warning; only 1 was fully `quality_gate`-silent (0 blocks / 0 fragments); the other 6 still produced 1–3 blocks. Baseline 0/71. This is gate-active, not seven fully filtered wraps.

**Paired task-level delta (candidate − baseline):** -0.028169

**Official overall_average_passrate delta (is_paper_correct means, descriptive):** -0.052632

**Discordant tasks:** candidate-only pass 6; baseline-only pass 8; both pass 36; both fail 21.

**Exact McNemar two-sided p:** 0.7905273438

**Signal:** no-signal (rule: p < 0.05 and delta != 0).

## Secondary (descriptive)

- avg_progress_score (paper-macro task-pass: mean over papers of each paper's correct tasks / tasks in that paper): baseline 0.6846491228070176; candidate 0.6600877192982456; delta -0.024561
- memory_length: baseline 841; candidate 889

## Limits

- The 71-task set is the existing internal full-valid set; it was used for the 0.3.9 none/host/bm25 runs and is not a fresh unseen holdout.
- Judge is deepseek-flash at temperature 1 via the official eval.py; the official leaderboard judge/credentials are unavailable. This is an internal judge, not an official score.
- Agent and judge are the same model family. One run per arm; no repeats.
- The local W1 0.3.9 build is used because the published 0.3.9 packages lack the candidate gate. No official/default-on claim.

## Evidence

- `baseline-auto/results/mebular/all_results.json`
- `candidate-auto/results/mebular/all_results.json`
- `baseline-auto/subset-eval.json`, `candidate-auto/subset-eval.json`
- `baseline-auto/subset-manifest.json`, `candidate-auto/subset-manifest.json`
- `FREEZE-MANIFEST.json`, `SHA256SUMS`

# W1-B4 internal MemoryArena quality result

**VERDICT: PASS (execution valid) — result: NO SIGNAL.**
**Scope: internal, non-official.** This is not an official MemoryArena score, leaderboard
entry, quality gate, 300/10k claim or default-on change. B2/B3 synthetic items were not used.

## What ran

- Task set: the existing pre-registered MemoryArena `formal_reasoning_phys` 71-task / 19-paper
  full-valid set (official test split, 71 primary valid tasks; 9 `valid_shared_context` and 6
  invalid excluded). No B4 tasks, prompts, access codes or expected answers were created.
- Runtime: local W1 0.3.9 build (product commit `7688a581…`, dist hashes in `FREEZE-MANIFEST.json`)
  because the published `@mebular/*@0.3.9` packages do not contain the candidate gate.
- Arms: `baseline-auto` (`candidateQualityGate.enabled=false`) and `candidate-auto`
  (`enabled=true`, shipped defaults `minFinal=0.5`, `minConfidence=0`, `graphOnlyMinFinal=0.55`).
  Both rerun fresh in attempt 2; identical config except the gate switch.
- 71 tasks per arm, one run per task, no task retries, no resume, no partial-run scoring.
  Both arms: 19/19 papers, 71/71 tasks, `resultSetComplete: true`, all harness checks passed.
- Attempt 1: candidate arm aborted on judge `openai.APIConnectionError` (14/19 papers, no
  `all_results.json`). Its partial data is archived under `attempt-1/` and is **not** used.
  Attempt 2 adds a declared judge transport retry (5 attempts, 1/2/4/8 s backoff) and a
  production-store attribution check, applied identically to both arms. One task/prompt/judge/
  dataset/manifest/threshold/scoring rule change: none.

## Scores on the same 71 tasks

| Arm | Official `overall_average_passrate` | Per-task pass | Pass | Fail | Gate-warning wraps |
|---|---:|---:|---:|---:|---:|
| `baseline-auto` | 0.5789473684210527 (11/19) | 0.619718 | 44/71 | 27/71 | 0/71 |
| `candidate-auto` | 0.5263157894736842 (10/19) | 0.591549 | 42/71 | 29/71 | 7/71 |

- **Official metric definition:** `overall_average_passrate` is the mean over the 19 papers of
  `is_paper_correct`, where `is_paper_correct` is the correctness of that paper's **last
  subtask** (baseline 11/19; candidate 10/19). It is **not** a mean of per-task pass rates.
  `avg_progress_score` is the mean over the 19 papers of each paper's progress score
  (correct tasks / tasks in that paper; baseline 0.684649; candidate 0.660088). The paired
  statistic used by McNemar is the per-task pass count (44/71 vs 42/71).
- **Paired task-level delta (candidate − baseline):** **−2/71 = −0.028169**.
- **Official `overall_average_passrate` delta (is_paper_correct means, descriptive):** −0.052632.
  The pre-registered paired statistic is the task-level delta.
- **Discordant tasks:** candidate-only pass 6; baseline-only pass 8; both pass 36; both fail 21.
- **Exact two-sided McNemar p:** **0.7905273438**.
- **Signal verdict:** **NO SIGNAL** (rule: p < 0.05 and paired delta ≠ 0).
- Secondary: `avg_progress_score` (paper-macro task-pass: mean over papers of each paper's
  correct tasks / tasks in that paper) baseline 0.684649, candidate 0.660088 (descriptive);
  `memory_length` baseline 841, candidate 889.
- The candidate gate was **active**: 7/71 candidate wraps carried the `candidate_quality_gate`
  warning; only 1 was fully `quality_gate`-silent (0 blocks / 0 fragments); the other 6 still
  produced 1–3 blocks. Baseline 0/71. The gate therefore affected contexts, but only one wrap was
  fully silenced; this is not seven fully filtered wraps.

## Underpowered / attempt variance — do not read NO SIGNAL as no effect

This is **one run per arm, no repeats**, on the existing 71-task set (not a fresh unseen
holdout), with a stochastic judge at temperature 1. The attempt-1 baseline was
**0.4210526** `overall_average_passrate` and **0.6127193** `avg_progress_score`; attempt-2
baseline was **0.5789474** and **0.6846491**; attempt-2 candidate was **0.5263158** and
**0.6600877**. The baseline moved by **+0.1579** on the official metric and **+0.0719** on
`avg_progress_score` between attempts — larger than the attempt-2 candidate−baseline difference
(−0.0526 and −0.0246). This is not a controlled variance estimate. The contributions of agent run
variability, judge sampling and operational differences are unknown; estimate precision and
cross-run stability are unknown.

**B4 is underpowered for a quality statement. NO SIGNAL is not evidence of no effect.** It means
this single paired snapshot did not meet the pre-registered significance rule. A powered
repeated-run experiment with fresh/held-out tasks and a pre-registered design is required before
any claim that the gate helps, harms, or is neutral.

## Requirements for any future quality claim

B4 cannot support a quality claim. Any future claim requires, at minimum:

- a pre-registered primary endpoint;
- pre-specified repeats;
- a declared MDE / power target;
- run-level and paper-cluster analysis;
- fixed agent/judge configuration;
- transport-failure handling;
- an independent holdout;
- pre-specified non-inferiority margins for any harm/equivalence claim.

"Not significant" cannot substitute for any of these. The current B4 result remains **NO SIGNAL**
and **underpowered**, not evidence of no effect.

## Judge identity and limits

- Judge: `deepseek-flash` at `https://api.deepseek.com/v1`, temperature 1, through the official
  MemoryArena env server, official judge prompt and official `eval.py`. The agent is also
  `deepseek-flash` (temperature 0).
- The official MemoryArena leaderboard judge/credentials are **not available**. This is an
  internal LLM judge, not the official judge; no official or leaderboard claim is made. Agent and
  judge are the same model family. One run per arm; the judge is stochastic.
- The 71-task set is the existing internal full-valid set. It was used for the 0.3.9
  none/host/bm25 runs and is **not a fresh unseen holdout**; it was not used to tune the
  candidate gate. No repeats, no post-hoc threshold changes, no B2b.
- The local W1 0.3.9 build is not a published release. The published 0.3.9 packages lack the gate.

## What this proves and does not prove

**Proves (internal, execution only):** the attempt-2 pipeline ran the existing 71-task
MemoryArena set end-to-end with the official judge path, both arms completed 71/71 tasks with all
checks, the candidate gate was wired and active (7/71 gate-warning wraps; 1 fully silent), and
the pre-registered paired analysis did not meet its signal rule. The effect was not statistically
resolved; estimate precision and cross-run stability are unknown. The attempt-2 execution and isolation checks are
valid; the live 0.3.7 app and production store were not written by either arm.

**Does not prove:** any quality benefit, harm or neutral effect from the gate. The experiment is
underpowered (one run per arm, stochastic judge, non-fresh set); the baseline moved more between
attempts than the candidate−baseline difference. It does not prove official MemoryArena
performance, general memory quality, default-on safety, 300/10k scale, `none`/`explicit` effects,
or generalisation beyond this set.

## Attempt-1 attribution

The attempt-1 candidate arm's production-store check failed because the live OpenChamber plugin
appended a `context_checkpoint` in namespace `task:ses_def6755c2ffePLCmuZKJ9660RV`
(`writerId: opencode`, `threadId: ses_def6755c2ffePLCmuZKJ9660RV`). The candidate runtime used
run id `immersive-mxg5km9z`, a run-scoped temp home and no `task:ma-…` writes. Full entry-level
attribution: `attempt-1/store-attribution.json`. This was a live-host write, not a
candidate-runtime write; the attempt-2 attribution check passes for both arms.

## Independent review and fix

The pre-fix independent review is committed unchanged at
`docs/quality/0.4.0-intervention/b4-review-old-leader.md`; the P1 fix re-review is committed
unchanged at `docs/quality/0.4.0-intervention/b4-review-old-leader-fix.md`; the high-advisor
review of the original commit is committed unchanged at
`docs/quality/0.4.0-intervention/b4-review-kimi.md`. It marked execution valid and
NO SIGNAL correct, but the evidence package BLOCKED by P1: `SHA256SUMS` included 12 ignored
`*.log` files that are absent from a clean archive. The review also required the underpowered
disclosure and the precise `overall_average_passrate` definition. This docs/evidence-only fix:

- rebuilt `SHA256SUMS` from tracked files only (104 entries after removing the 12 logs; 105 after
  including the required `ARCHIVE-NOTE.md`; no `.log` entries);
- added `ARCHIVE-NOTE.md`: the logs are local-only, ignored by `.gitignore`, not hashed, may
  contain host auth material, and are not required for replay;
- added the underpowered/attempt-variance section and the precise official metric definition;
- added a byte-identical copy of the pinned 71-task manifest and a hash/path replay note.

No rerun, scoring change, threshold change, product change or live 0.3.7 change.

## Evidence

```text
docs/quality/0.4.0-intervention/evidence/w1b4-memoryarena-2026-12-09/
  baseline-auto/                  # official results, logs, manifests, runtime artifacts
  candidate-auto/                 # official results, logs, manifests, runtime artifacts
  attempt-1/                      # archived aborted attempt (not used)
    baseline-auto/
    candidate-auto/
    README.md
    store-attribution.json
    b4-preflight-correction.md
  analysis.json
  analysis.md
  provenance.json
  FREEZE-MANIFEST.json
  live-app-check.json
  ARCHIVE-NOTE.md
  SHA256SUMS
```

Frozen protocol, run script, analysis and addendum:

```text
docs/quality/0.4.0-intervention/b4-frozen-2026-12-09/
  README.md
  protocol.json
  ATTEMPT-2-ADDENDUM.md
  run-b4.sh
  analyze-b4.mjs
  finalize-b4.mjs
  b4-attempt2-transport.patch
  full-valid-manifest.json        # byte-identical audit copy of the pinned manifest
```

The pinned 71-task manifest lives in the `bench-memoryarena` worktree at
`docs/quality/0.3.9-memoryarena/full-valid-manifest.json` with sha256
`5227fb7ede537019ed4ba9448be3159f946ef222bb0f46524c07bdf36986c87e`. A byte-identical copy is
committed at `b4-frozen-2026-12-09/full-valid-manifest.json`; `baseline-auto/subset-manifest.json`
and `candidate-auto/subset-manifest.json` record the 71 task selectors / 19 papers for the run.

Exact replay: `run-b4.sh`. It reads the DeepSeek key from the host credential store at run time
(never printed), applies the combined transport patch to the pinned official checkout, verifies
the pinned manifest hash, runs both arms, and leaves the evidence above. The exact
product/freeze commits and harness pins are in `FREEZE-MANIFEST.json` and `provenance.json`.
Local-only logs are excluded from `SHA256SUMS`; see `ARCHIVE-NOTE.md`.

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

| Arm | Official paper-macro passrate | Per-task pass | Pass | Fail | Gate-warning wraps |
|---|---:|---:|---:|---:|---:|
| `baseline-auto` | 0.5789473684210527 | 0.619718 | 44/71 | 27/71 | 0/71 |
| `candidate-auto` | 0.5263157894736842 | 0.591549 | 42/71 | 29/71 | 7/71 |

- **Paired task-level delta (candidate − baseline):** **−2/71 = −0.028169**.
- **Official paper-macro passrate delta (descriptive):** −0.052632. The official
  `overall_average_passrate` weights papers equally; the pre-registered paired statistic is the
  task-level delta.
- **Discordant tasks:** candidate-only pass 6; baseline-only pass 8; both pass 36; both fail 21.
- **Exact two-sided McNemar p:** **0.7905273438**.
- **Signal verdict:** **NO SIGNAL** (rule: p < 0.05 and paired delta ≠ 0).
- Secondary: `avg_progress_score` baseline 0.684649, candidate 0.660088 (descriptive);
  `memory_length` baseline 841, candidate 889.
- The candidate gate was **active**: `candidate_quality_gate` warnings on 7/71 wraps, 0/71 in
  baseline. The null result is therefore not a gate-off artifact; the gate changed some contexts
  but produced no statistically detectable answer-quality change on this set.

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

**Proves (internal):** under the existing 71-task MemoryArena set, the official judge path and the
same local W1 runtime/model, enabling the shipped candidate quality gate did not produce a
statistically detectable end-to-end answer-quality change. The gate was wired and active
(7/71 filtered wraps). The point estimate is slightly negative (−2 tasks), within noise. The
attempt-2 execution and isolation checks are valid; the live 0.3.7 app and production store were
not written by either arm.

**Does not prove:** official MemoryArena performance; general memory quality; a benefit or harm
from the gate; default-on safety; 300/10k scale; `none`/`explicit` effects; or that the gate
generalises beyond this set. This is one internal snapshot, not a statistical population result.

## Attempt-1 attribution

The attempt-1 candidate arm's production-store check failed because the live OpenChamber plugin
appended a `context_checkpoint` in namespace `task:ses_def6755c2ffePLCmuZKJ9660RV`
(`writerId: opencode`, `threadId: ses_def6755c2ffePLCmuZKJ9660RV`). The candidate runtime used
run id `immersive-mxg5km9z`, a run-scoped temp home and no `task:ma-…` writes. Full entry-level
attribution: `attempt-1/store-attribution.json`. This was a live-host write, not a
candidate-runtime write; the attempt-2 attribution check passes for both arms.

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
```

Exact replay: `run-b4.sh`. It reads the DeepSeek key from the host credential store at run time
(never printed), applies the combined transport patch to the pinned official checkout, runs both
arms, and leaves the evidence above. The exact product/freeze commits and harness pins are in
`FREEZE-MANIFEST.json` and `provenance.json`.

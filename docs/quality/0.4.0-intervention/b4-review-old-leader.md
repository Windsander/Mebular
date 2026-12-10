# W1 B4 independent review — old leader

Date: 2026-12-10  
Subject: B4 attempt-2 MemoryArena quality result, commit `9fe37ec4`  
Scope: independent read-only review; no product/evidence edits, no commit/push/rerun/B2b/default-on. The only write is this review file.

## VERDICT: BLOCKED

Execution validity: **PASS**. NO SIGNAL conclusion: **PASS / correct**. Evidence package: **BLOCKED by P1**. Any quality statement: **underpowered; not supported**.

## What I verified independently

- Commit `9fe37ec4` is docs/evidence only; it does not change product code or the live runtime.
- Both attempt-2 arms completed **19/19 papers, 71/71 tasks**, `resultSetComplete: true`, and **22/22 checks ok**; 0 invalid runs.
- Scores: baseline **44/71**, candidate **42/71** per task. Paired delta **−2/71 = −0.028169**. Discordant: candidate-only **6**, baseline-only **8**, both pass **36**, both fail **21**. Exact two-sided McNemar **p = 0.7905273438**.
- Pre-registered signal rule (`p < 0.05` and delta ≠ 0) is not met. **NO SIGNAL is the correct conclusion.**
- Candidate gate was active: `candidate_quality_gate` warnings on **7/71** wraps vs **0/71** baseline. Thresholds are the shipped defaults (`minFinal=0.5`, `minConfidence=0`, `graphOnlyMinFinal=0.55`); no threshold tuning and no B2b.
- No synthetic items and no B2/B3 fixtures: the run uses the existing MemoryArena `formal_reasoning_phys` 71-task/19-paper primary-valid set; `subset-manifest.json` contains **71 task selectors / 19 papers**, and no generated access codes are present.
- No expected-ID lookup: every `/memory/wrap_user_prompt` request has only `user_id`, `memory_system_name`, and `question`; ground truth is only in `result.jsonl` after evaluation. Memory is built from prior-task episodes; the first wrap has no memory.
- Attempt-1 candidate is a genuine infrastructure abort: status `failed`, **14/19 papers, 57 tasks**, no `all_results.json`; its partial data is not used. Attempt-2 reran both arms fresh with the declared 5-attempt judge transport retry and production-store attribution check applied identically.
- Production store was unchanged during attempt-2 arms: **440341 bytes before/after**, empty delta. Live **0.3.7** remained on **7331/7341**; the live store mtime/size matches the pre/post snapshots.
- Judge is internal `deepseek-flash` at temperature 1 via the official MemoryArena env server/`eval.py`; agent is `deepseek-flash` at temperature 0. It is **not** the official leaderboard judge; agent and judge are the same model family. The report states this.

## P0

None.

## P1 — must fix

1. **`SHA256SUMS` is not self-contained.** It lists **116** files, including **12 ignored `*.log` files** (6 under `attempt-1/`, 3 under `baseline-auto/`, 3 under `candidate-auto/`). A clean `git archive 9fe37ec4` contains only **104** of them; `shasum -a 256 -c SHA256SUMS` exits **1** with 12 missing/unreadable files. The local worktree check passes only because the ignored logs are still on disk. This is the same P1 pattern as B1a/B2/B3. Fix by either force-adding redacted logs, or removing the log entries from `SHA256SUMS`, rebuilding it, and adding an `ARCHIVE-NOTE.md`; no rerun is needed. The core result files (`all_results.json`, per-task `result.jsonl`, `analysis.json`, `provenance.json`) are tracked and verify.

2. **The main result does not make the underpowered/attempt-1 variance limitation explicit.** Attempt-1 baseline was **0.4210526** official passrate and **0.6127193** `avg_progress_score`; attempt-2 baseline was **0.5789474** and **0.6846491**. That is a **3/19-paper** swing on the official metric and a **+0.0719** progress swing, larger than the candidate−baseline difference. With one run per arm, no repeats, the existing (not fresh unseen) 71-task set, and a stochastic judge, this experiment is **underpowered** for any quality statement. The report says “one run per arm; no repeats” and “not a statistical population result,” but it must explicitly state that **NO SIGNAL is not evidence of no effect** and that a **powered repeated-run experiment with fresh/held-out tasks and a pre-registered design** is required before any quality claim. (Documentation P1; no rerun needed to close this review, but no quality statement until fixed.)

## P2 — non-blocking clarity

- The official `overall_average_passrate` is the mean of `is_paper_correct`, where `is_paper_correct` is the **last subtask’s** correctness: **11/19** baseline vs **10/19** candidate. It is not a macro average of all per-task pass rates. The paper-macro task-pass values are `avg_progress_score`: **0.684649** baseline vs **0.660088** candidate. Define the official metric and avoid using “paper-macro” without that definition.
- The pinned `docs/quality/0.3.9-memoryarena/full-valid-manifest.json` is not present in the B4 worktree/commit; the matching file (sha256 `5227fb7e…`) is in the `bench-memoryarena` worktree. `subset-manifest.json` carries the 71 selectors/19 papers, but a clean replay still depends on the bench worktree. Add a copy or an explicit hash/path note.
- `analyze-b4.mjs` and `finalize-b4.mjs` were changed after the run (frozen `65bb6b85…`/`a5a8f330…`; current `9b689792…`/`182cc238…`). The diff is presentation/packaging only, the scoring and signal rule are unchanged, and `POST-RUN-PRESENTATION-NOTE.md` documents it. Keep this as a transparency note.

## Boundary

```text
B4 attempt-2 execution:            PASS (internal, one run per arm)
B4 NO SIGNAL:                      PASS / correct
B4 evidence package:               BLOCKED (P1: SHA256SUMS references 12 ignored logs)
B4 quality statement:              underpowered; not supported
Official / leaderboard:            not claimed
300 / 10k / default-on:            not claimed
B2b / threshold tuning:            NO
Live 0.3.7:                        untouched
```

No P0. The core attempt-2 execution and the NO SIGNAL conclusion are valid; the evidence package and the underpowered-limitation disclosure must be fixed before B4 can be signed.

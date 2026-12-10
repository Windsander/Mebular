# B4 post-run presentation note

The pre-registered scoring and signal rule did **not** change after the run. This note records
the post-run presentation/packaging changes only.

## Analysis script

Frozen pre-run `analyze-b4.mjs`: sha256
`65bb6b85030a02e2696655ee387c058261b22a3d608b708b5a18dfc87dc9cd6e` (commit `d922a477`).

Current `analyze-b4.mjs`: sha256
`c77d4614d8381a9560bf1ad5fb3c6954fd66b14c6ac477bc236f193df2770933`.

Changes are presentation only:

- add the official `overall_average_passrate` delta as a descriptive field and define it
  precisely as the mean of `is_paper_correct` (last-subtask correctness); the pre-registered
  paired statistic remains the per-task delta and exact McNemar;
- define `avg_progress_score` as the paper-macro task-pass (mean over papers of each paper's
  correct tasks / tasks in that paper), correcting the earlier "mean per-task" wording;
- correct the gate-active description: 7/71 candidate wraps carried the
  `candidate_quality_gate` warning; only 1 was fully `quality_gate`-silent (0 blocks/0
  fragments); the other 6 still produced 1–3 blocks; baseline 0/71;
- remove the unsupported variance-magnitude inference from attempt-to-attempt observations and
  state that this is not a controlled variance estimate: the contributions of agent run
  variability, judge sampling and operational differences are unknown; the effect was not
  statistically resolved and estimate precision/cross-run stability are unknown;
- add the future-quality-claim requirements section;
- correct evidence path names (`subset-eval.json` / `subset-manifest.json`; the current harness
  does not emit `run-manifest.json`).

The pass/fail extraction, per-task delta, discordant counts, exact McNemar implementation and
signal rule (`p < 0.05 && delta != 0`) are byte-for-byte unchanged from the frozen script.

## Evidence packager

Frozen pre-run `finalize-b4.mjs`: sha256
`a5a8f33035a4e4a3a4ef8dc08a4354536b26837eecb6d38af5d42d1c88ad082f`.

Current `finalize-b4.mjs`: sha256
`36f819f2f8f83ddcc8752efc346bde625fa3020d651aba0696d9272d9d3b6125`.

The packager was updated to read the actual `subset-eval.json` / `subset-manifest.json` evidence
shape instead of the absent `run-manifest.json`, to carry the gate-activity breakdown into
provenance, and to build `SHA256SUMS` from tracked files only (`git ls-files`) so a clean archive
verifies. It still requires both arms `status=completed`, all harness checks `ok=true`, and
`resultSetComplete=true`, and it computes no score. The `all_results.json` and per-task
`result.jsonl` files are the official evidence.

## Replay script

Pre-run attempt-2 `run-b4.sh`: sha256
`57118d928ba85af74740bdb387aa7594a109d46b38e68d351229a449a758bb36` (commit `9fe37ec4`).

Current `run-b4.sh`: sha256
`0d017d82144c004e47cfb54672d6e6a492fd62228165c5c4004f542f49d74ad6`.

The current script adds a pinned-manifest SHA-256 verification (`5227fb7e…`) and a replay note
for the byte-identical local manifest copy. It does not change the run, task set, judge, scoring
or signal rule. The pre-run/current hashes are also in `FREEZE-MANIFEST.json` `postRun`
(`frozenRunScriptSha256` / `currentRunScriptSha256`).

## Evidence package and reviews

- `SHA256SUMS` is rebuilt from tracked files only; the 12 local-only `*.log` files are excluded
  and documented in `ARCHIVE-NOTE.md`.
- The pinned 71-task manifest has a byte-identical copy at
  `docs/quality/0.4.0-intervention/b4-frozen-2026-12-09/full-valid-manifest.json`
  (sha256 `5227fb7e…`).
- The old-leader review (`b4-review-old-leader.md`), fix re-review
  (`b4-review-old-leader-fix.md`) and high-advisor review (`b4-review-kimi.md`) are committed
  unchanged as review evidence. The high-advisor review targets `9fe37ec4` and does not
  retroactively sign it.

No task, prompt, judge, dataset, manifest, threshold, scoring or signal-rule change was made.

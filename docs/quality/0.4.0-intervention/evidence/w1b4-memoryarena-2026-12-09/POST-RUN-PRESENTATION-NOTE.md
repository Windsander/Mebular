# B4 post-run presentation note

The pre-registered scoring and signal rule did **not** change after the run. This note records
two presentation/packaging changes made only after both attempt-2 arms completed.

## Analysis script

Frozen pre-run `analyze-b4.mjs`: sha256
`65bb6b85030a02e2696655ee387c058261b22a3d608b708b5a18dfc87dc9cd6e` (commit `d922a477`).

Current `analyze-b4.mjs`: sha256
`e2a4092a5d01b3c720e9a7448e5a158997324509b886cd4a50df9cf96d41a9f9`.

The only changes are presentation:

- add the official `overall_average_passrate` delta as a descriptive field and define it
  precisely as the mean of `is_paper_correct` (last-subtask correctness); the pre-registered
  paired statistic remains the per-task delta and exact McNemar;
- correct evidence path names (`subset-eval.json` / `subset-manifest.json`; the current harness
  does not emit `run-manifest.json`);
- add the review-driven underpowered disclosure and manifest-copy replay note (docs only).

The pass/fail extraction, per-task delta, discordant counts, exact McNemar implementation and
signal rule (`p < 0.05 && delta != 0`) are byte-for-byte unchanged from the frozen script.

## Evidence packager

Frozen pre-run `finalize-b4.mjs`: sha256
`a5a8f33035a4e4a3a4ef8dc08a4354536b26837eecb6d38af5d42d1c88ad082f`.

Current `finalize-b4.mjs`: sha256 `139e8d79d0ad05fa090458cb4f3e777b760173a4cc5a5b121d30f28680d90815`.

The packager was updated to read the actual `subset-eval.json` / `subset-manifest.json` evidence
shape instead of the absent `run-manifest.json`. It still requires both arms `status=completed`,
all harness checks `ok=true`, and `resultSetComplete=true`, and it computes no score. The
`all_results.json` and per-task `result.jsonl` files are the official evidence.

No task, prompt, judge, dataset, manifest, threshold, scoring or signal-rule change was made.

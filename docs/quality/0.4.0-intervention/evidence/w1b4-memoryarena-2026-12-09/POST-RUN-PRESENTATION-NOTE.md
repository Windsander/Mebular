# B4 post-run presentation note

The pre-registered scoring and signal rule did **not** change after the run. This note records
two presentation/packaging changes made only after both attempt-2 arms completed.

## Analysis script

Frozen pre-run `analyze-b4.mjs`: sha256
`65bb6b85030a02e2696655ee387c058261b22a3d608b708b5a18dfc87dc9cd6e` (commit `d922a477`).

Current `analyze-b4.mjs`: sha256
`9b68979272e9328be8beabee6eb2adce124aefc396235522156b97ce5c9d4fa6`.

The only changes are presentation:

- add the official **paper-macro** passrate delta as a descriptive field (the pre-registered
  paired statistic remains the per-task delta and exact McNemar);
- correct evidence path names (`subset-eval.json` / `subset-manifest.json`; the current harness
  does not emit `run-manifest.json`).

The pass/fail extraction, per-task delta, discordant counts, exact McNemar implementation and
signal rule (`p < 0.05 && delta != 0`) are byte-for-byte unchanged from the frozen script.

## Evidence packager

Frozen pre-run `finalize-b4.mjs`: sha256
`a5a8f33035a4e4a3a4ef8dc08a4354536b26837eecb6d38af5d42d1c88ad082f`.

Current `finalize-b4.mjs`: sha256 `182cc23808909e356d1924a9c188f79c70bea7717ac49a312ac6f8635b781ef1`.

The packager was updated to read the actual `subset-eval.json` / `subset-manifest.json` evidence
shape instead of the absent `run-manifest.json`. It still requires both arms `status=completed`,
all harness checks `ok=true`, and `resultSetComplete=true`, and it computes no score. The
`all_results.json` and per-task `result.jsonl` files are the official evidence.

No task, prompt, judge, dataset, manifest, threshold, scoring or signal-rule change was made.

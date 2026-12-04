# MemoryArena 0.3.9 measurement prep

This directory holds pre-registered measurement artifacts for the 0.3.9 stage.
It is **not** a release, does not run the full benchmark, and does not claim an
official score.

| Artifact | Purpose |
|---|---|
| [`full-valid-manifest.md`](./full-valid-manifest.md) | Selection, paper-context, release-pin and fail-closed rules |
| [`full-valid-manifest.json`](./full-valid-manifest.json) | 71 primary tasks (18 task-local + 53 paper-shared), 9 `valid_shared_context` separate, 6 `invalid` excluded |

The manifest is projected from the committed
[`0.3.8.1 audit`](../0.3.8.1-memoryarena/audit.json) and pinned by
[`BENCHMARK_LOCK.json`](../../../bench/memoryarena/BENCHMARK_LOCK.json).
The context policy is pre-registered per task and applies equally to Mebular,
`none-control`, and BM25. Real full-valid runs require explicit
`--release-version 0.3.9` after that release is published; the unpublished
release is the current blocker. Partial, skipped, timed-out or mismatched paper
results fail the entire run and produce no usable eval summary.

Validate the plan without credentials, an official judge, an official repo or a
score:

```bash
node bench/memoryarena/scripts/subset-eval.mjs \
  --plan-only \
  --task-manifest docs/quality/0.3.9-memoryarena/full-valid-manifest.json
```

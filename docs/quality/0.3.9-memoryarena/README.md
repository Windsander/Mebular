# MemoryArena 0.3.9 measurement prep

This directory holds pre-registered measurement artifacts for the 0.3.9 stage
and the resulting internal run evidence. It is **not** a release, does not
claim an official score, and the completed run is `scope: internal` /
`official: false`.

The exact published 0.3.9 release has now been exercised end-to-end through the
installed CLI and sidecar: a 3-task smoke, the 71-task full-valid none arm, and
the 71-task full-valid `host` arm all completed. The two internal baseline
controls also ran the same 71-task manifest: `bm25-official-rag` completed and
produced an internal eval summary; `none-control` completed all 19 papers and
71 tasks but official `eval.py` failed before scoring because its identity
prompt semantics produce `memory_context=null`. See
[`0.3.9-internal-run.md`](./0.3.9-internal-run.md) for results, pins and
limitations. The none arm stored zero memory records and injected zero context
blocks; the host arm stored all 90 adds and injected 72 context blocks, so the
host arm is the memory-bearing run. All arms are `scope: internal` / `official:
false` and none is an official score.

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

# MemoryArena 0.3.9 measurement prep

This directory holds pre-registered measurement artifacts for the 0.3.9 stage.
It is **not** a release, does not run the full benchmark, and does not claim an
official score.

| Artifact | Purpose |
|---|---|
| [`full-valid-manifest.md`](./full-valid-manifest.md) | Rule, counts and limitations of the full-valid task selection |
| [`full-valid-manifest.json`](./full-valid-manifest.json) | Machine-readable manifest: 71 `valid`, 9 `valid_shared_context` kept separate, 6 `invalid` excluded |

The manifest is projected from the committed
[`0.3.8.1 audit`](../0.3.8.1-memoryarena/audit.json) and pinned by
[`BENCHMARK_LOCK.json`](../../../bench/memoryarena/BENCHMARK_LOCK.json).

Validate the plan without credentials, an official judge, an official repo or a
score:

```bash
node bench/memoryarena/scripts/subset-eval.mjs \
  --plan-only \
  --task-manifest docs/quality/0.3.9-memoryarena/full-valid-manifest.json
```

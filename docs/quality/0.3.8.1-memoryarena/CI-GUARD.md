# MemoryArena CI guard

**Status:** post-0.3.8 benchmark preparation. No `0.3.8.1` release exists.

This directory documents how the MemoryArena bench-only surface stays aligned
with the latest Mebular product code without changing that code.

## Product code: latest `main`

The benchmark branch is short-lived and based on current `main`. It must not be
merged from a stale branch. The repository should enforce:

- `Require branches to be up to date before merging` on `main`;
- required status checks, including `MemoryArena smoke (real runtime bridge)`;
- GitHub merge queue, so the check runs against the latest `main` before merge.

The `memoryarena-smoke` workflow runs on pull requests, `merge_group`, pushes
to `main` in the relevant paths, and nightly. It runs:

```text
npm ci
npm run build
npm test -- --runInBand tests/memoryarena
node bench/memoryarena/scripts/runtime-bridge-smoke.mjs
npm run check:docs
```

The smoke uses the real `mebular serve` daemon and real `mebular-memory-runtime`
sidecar with a temporary home. It does not use an external model, judge or
production store.

## Product boundary

For a bench-only branch whose head starts with `openchamber/memoryarena`, the
workflow fails if the PR diff contains `src/`, `packages/` or `apps/` paths.
This prevents a benchmark PR from silently changing Mebular behaviour.

Nightly `main` smoke catches the inverse problem: a product change that breaks
the benchmark bridge, without requiring a full benchmark run.

## Benchmark freeze for 0.3.9

`main` and product code should be latest; the benchmark harness must be frozen
for a comparison. Once the benchmark PR is merged, record its adapter and task
manifest hashes in the experiment evidence. 0.3.9 must not change the benchmark
in the same MR as the semantic experiment.

[`bench/memoryarena/BENCHMARK_LOCK.json`](../../../bench/memoryarena/BENCHMARK_LOCK.json)
records the adapter, scoring driver, validity-audit and minimal-manifest hashes.
`tests/memoryarena/benchmark-lock.test.mjs` fails if any locked file changes.
Changing the benchmark therefore requires an intentional lock update, a new
benchmark version and a rerun baseline.

If the benchmark must change:

1. open a separate benchmark PR;
2. increment the benchmark version/manifest;
3. rerun the baseline;
4. do not compare old and new benchmark results directly.

No `0.3.8.1` tag, npm version or GitHub Release is created by this preparation.

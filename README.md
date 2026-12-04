# Mebular MemoryArena benchmark

Standalone benchmark branch for evaluating **released Mebular packages**, not a
Mebular source checkout.

## Why this branch exists

The measurement side must not modify or depend on product implementation code.
This branch therefore contains only:

- `bench/memoryarena/**` — the MemoryArena adapter, official bridge and runners;
- `tests/memoryarena/**` — benchmark-side tests;
- `docs/quality/0.3.8-memoryarena/**` — earlier internal evidence;
- `docs/quality/0.3.8.1-memoryarena/**` — historical evidence and limitations;
- benchmark CI and release metadata.

It must not contain Mebular `src/`, `packages/` or `apps/` implementation. The
runtime under test is installed from npm into a temporary prefix:

```text
@mebular/core@<version>
@mebular/mcp@<version>
@mebular/memory-runtime@<version>
```

The bridge starts the installed `mebular` CLI and the installed real
`mebular-memory-runtime` sidecar. It never imports Mebular internals and never
falls back to a source worktree.

Public evidence uses `<internal-model>` and `<internal-endpoint>` placeholders;
internal model IDs and endpoints are supplied only through environment
variables at runtime and are not committed to this repository.

## Status

The runtime bridge now resolves an exact published release instead of a source
checkout. The `release-bridge-smoke.mjs` internal smoke passed against
`@mebular/core@0.3.8`, `@mebular/mcp@0.3.8` and
`@mebular/memory-runtime@0.3.8` (installed CLI + installed sidecar). This is an
internal transport check only: no dataset run, no judge, and no official score.

A bounded internal MemoryArena subset has now run through this release-target
path for `2507.7811` / subtasks `0,1,2`, in both `none` and `host` candidate
modes. The `host` run stored records and produced one memory block on the third
wrap; the `none` run did not store the official add chunks. Both use internal
internal model, remain `scope=internal`, `official=false`, and are **not** memory-quality
or leaderboard scores. See
[`docs/quality/0.3.8-memoryarena/release-target-subset.md`](docs/quality/0.3.8-memoryarena/release-target-subset.md).

The official MemoryArena full Phys run has **not** been re-run for this
release-target path.

## Quick checks

```bash
npm ci
npm test
npm run smoke:release -- --release-version 0.3.8
```

`--release-version` must be an exact published version. Release installation is
temporary by default and is not written into this repository. `--release-cache
DIR` reuses an external install cache; the cache must live outside this repo.

## Release-target runtime

The bridge resolves the target through `bench/memoryarena/src/release-target.mjs`:

1. reject ranges, `latest`, dist-tags and implicit versions;
2. install the three packages into a temporary npm prefix with
   `--save-exact --package-lock=true --no-audit --no-fund`;
3. verify every installed `@mebular/*` package is exactly the target version;
4. resolve the installed `@mebular/mcp/bin/mebular.mjs` and
   `@mebular/memory-runtime/bin/mebular-memory-runtime.mjs`;
5. start the installed CLI with its working directory in the release prefix and
   `MEBULAR_MEMORY_RUNTIME_BIN` pointing at the installed sidecar.

The bridge fails closed if any package, bin, lockfile or version check fails. A
runtime entry outside the verified install directory is rejected. There is no
source fallback.

## Non-goals

- No `0.3.8.1` release, tag or npm publication.
- No merge of PR #375.
- No Mebular product source, defaults, schemas, sync, timeouts or public tools
  changes.
- No model weights in this repository.
- No fake judge, fabricated score, hand-edited result or answer guidance.
- No official score claim without the official dataset, official task loop,
  official `eval.py` and official judge.

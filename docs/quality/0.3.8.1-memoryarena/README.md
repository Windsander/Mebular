# MemoryArena bench-only prep (post-0.3.8)

**Status:** internal benchmark preparation. This is **not** a 0.3.8.1 release.

`0.3.8.1` was the working label used while preparing the 0.3.9 measurement stage.
No `0.3.8.1` tag, npm version or GitHub Release exists. The published version
remains `0.3.8`, and the repository version is unchanged.

This branch only adds benchmark, test and evidence files under `bench/`,
`tests/` and `docs/`. It does not change `src/**`, `packages/**`, product
defaults, sidecar behavior, schemas, sync or the public MCP tools.

## What is here

| Area | Evidence |
|---|---|
| Immersive runtime bridge | [`runtime-bridge.md`](./runtime-bridge.md) |
| Phys task validity audit and frozen minimal set | [`valid-audit.md`](./valid-audit.md), [`audit.json`](./audit.json), [`minimal-manifest.json`](./minimal-manifest.json) |
| Full-valid manifest for 0.3.9 measurement prep | [`../0.3.9-memoryarena/full-valid-manifest.md`](../0.3.9-memoryarena/full-valid-manifest.md), [`../0.3.9-memoryarena/full-valid-manifest.json`](../0.3.9-memoryarena/full-valid-manifest.json) |
| Local model / thread preflight | [`model-ladder.md`](./model-ladder.md), [`model-ladder.json`](./model-ladder.json) |
| No-memory transport run | [`immersive-minimal/README.md`](./immersive-minimal/README.md) |
| Host-episode immersive run | [`immersive-minimal-host/README.md`](./immersive-minimal-host/README.md) |
| Latest-code / freeze guard | [`CI-GUARD.md`](./CI-GUARD.md) |
| Frozen benchmark contract | [`BENCHMARK_LOCK.json`](../../../bench/memoryarena/BENCHMARK_LOCK.json) |

## Result

The host-episode run is internal and unofficial:

```text
scope:             internal
official:          false
paper:             2507.7811
subtasks:          0,1,2
agent + judge:     <internal-model>
SR:                0.0
PS:                0.6666666666666666
subtasks correct:  2/3
```

This is evidence that the official dataset → task loop → official `eval.py`
path and the real immersive runtime bridge work. It is **not** a memory-quality
score, a leaderboard result or a baseline comparison.

The local model path was tested separately and did not meet the existing 30s
local extraction budget on this machine. The host-episode run uses the exact
official `/memory/add` chunk as a sidecar host episode candidate; it does not
summarize, rewrite or add answer hints.

## What remains for 0.3.9

- semantic and extraction/recall improvements, as a separate product change;
- full benchmark on the frozen valid set;
- official judge credentials where required;
- `none` / `bm25` baselines;
- old-leader/independent review of the final MR.

Do not treat this directory or its score as a released 0.3.8.1 result.

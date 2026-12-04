# 0.3.8 release-target subset runs

These runs exercise the **published** Mebular 0.3.8 packages through the
MemoryArena adapter and the official MemoryArena task loop:

- `@mebular/core@0.3.8`
- `@mebular/mcp@0.3.8`
- `@mebular/memory-runtime@0.3.8`
- transitive `@mebular/fleet@0.3.8`, `@mebular/service@0.3.8`

The install was resolved into an external temporary release cache. The bridge
started the installed `mebular serve` daemon and the installed immersive
sidecar; no Mebular source checkout was used.

## Scope and judge

| Field | Value |
|---|---|
| Scope | `internal`, `official: false` |
| Agent + judge | `<internal-model>` via internal UniGate |
| Official MemoryArena repo | `6cd9de14b71915e39ac742a20dc33785e14b6aab` |
| Subset | paper `2507.7811`, subtasks `0,1,2` |
| Official task loop | `run_math.py` |
| Scoring | official `env_systems/formal_reasoning_env/eval.py` |
| Release lockfile hash | `9982a9648f4321c1c8fc6027b25fcddb0222403c6efe260eb98d012aeefe3842` |

The internal model is **not** the official judge. These are internal,
non-official runs and must not be compared with the official MemoryArena
leaderboard. Public evidence redacts the model ID and endpoint as
`<internal-model>` / `<internal-endpoint>`; the runtime supplied them through
environment variables.

## Candidate mode `none`

Evidence: [`release-target-subset/`](release-target-subset/)

The bridge sends the official `add` chunks without a host episode candidate, so
the sidecar heuristic extractor runs.

| Field | Value |
|---|---|
| `storedCounts` | `[0, 0, 0, 0]` |
| `blockCounts` | `[0, 0, 0]` |
| `extractionKinds` | `["heuristic"]` |
| `SR` (`overall_average_passrate`) | `0.0` |
| `PS` (`avg_progress_score`) | `0.3333333333333333` |

This run is effectively a no-memory path for the official add chunks: the
heuristic extractor did not store a record and no memory block reached a wrap.
It still exercised the real transport and official scoring loop.

## Candidate mode `host`

Evidence: [`release-target-subset-host/`](release-target-subset-host/)

The bridge maps each official `add` chunk verbatim as a host episode candidate.
This is a transport/memory-path mode, not extraction quality and not answer
guidance.

| Field | Value |
|---|---|
| `storedCounts` | `[1, 1, 1, 1]` |
| `blockCounts` | `[0, 0, 1]` |
| `extractionKinds` | `["host"]` |
| `SR` (`overall_average_passrate`) | `0.0` |
| `PS` (`avg_progress_score`) | `0.3333333333333333` |
| `memory_length` (official summary) | `178` |

Only the third wrap received a memory block. The first two wraps had no block,
which is why the memory path is observable but not a memory-quality result.

In both runs, `SR 0.0` is the official **paper-level** passrate: the last
subtask was judged incorrect, so the paper did not count as solved. `PS
0.3333333333333333` is the separate progress score: 1 of the 3 subtasks was
judged correct. The two values are not contradictory; the first subtask was
correct, while the later subtasks were not.

## Commands

Replace the endpoint/model placeholders with the private environment values; the
runner has no internal defaults.

```bash
# none: heuristic path (no host candidate)
export UNIGATE_CLIENT_KEY=...
MEMORYARENA_AGENT_BASE_URL=<internal-endpoint> \
MEMORYARENA_AGENT_MODEL=<internal-model> \
MEMORYARENA_JUDGE_BASE_URL=<internal-endpoint> \
MEMORYARENA_JUDGE_MODEL=<internal-model> \
MEMORYARENA_PYTHON=/path/to/memoryarena-venv/bin/python \
node bench/memoryarena/scripts/subset-eval.mjs \
  --arm immersive-runtime \
  --release-version 0.3.8 \
  --release-cache /path/to/external-release-cache \
  --paper 2507.7811 \
  --max-subtasks 3 \
  --request-timeout 180 \
  --request-retries 2 \
  --evidence-dir docs/quality/0.3.8-memoryarena/release-target-subset

# host: explicit episode candidate path
export UNIGATE_CLIENT_KEY=...
MEMORYARENA_AGENT_BASE_URL=<internal-endpoint> \
MEMORYARENA_AGENT_MODEL=<internal-model> \
MEMORYARENA_JUDGE_BASE_URL=<internal-endpoint> \
MEMORYARENA_JUDGE_MODEL=<internal-model> \
MEMORYARENA_PYTHON=/path/to/memoryarena-venv/bin/python \
node bench/memoryarena/scripts/subset-eval.mjs \
  --arm immersive-runtime \
  --candidate-mode host \
  --release-version 0.3.8 \
  --release-cache /path/to/external-release-cache \
  --paper 2507.7811 \
  --max-subtasks 3 \
  --request-timeout 180 \
  --request-retries 2 \
  --evidence-dir docs/quality/0.3.8-memoryarena/release-target-subset-host
```

The Python venv only needs the official harness dependencies; it is external to
this repository. The subprocess receives only the relevant agent/judge
credential environment and never writes credentials into evidence.

## Interpretation limits

- Both runs use one paper and three subtasks; they are not the full 20-paper
  Phys benchmark.
- The judge is internal internal model, not the official judge.
- The `host` run proves that a real stored memory can reach a `wrap_user_prompt`
  block; it does not prove memory quality or a score benefit.
- The `none` run stores no official add chunks, so it is not a memory-system
  baseline in the ordinary sense.
- No `bm25` baseline, full valid set, or official judge run is claimed here.

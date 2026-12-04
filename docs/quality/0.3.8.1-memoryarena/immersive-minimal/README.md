# 0.3.8.1 immersive runtime minimal run

**Status:** completed internal subset, **not** an official score and **not** a
Mebular memory-quality score.

This is the 0.3.8.1 WP5 stage run: the official MemoryArena minimal subset over
the real immersive runtime bridge, with no mock, fake judge, custom prompt,
answer guidance, or local model.

| Role | Configuration |
|---|---|
| Scope | `internal` (`official: false`) |
| Memory arm | `immersive-runtime` |
| Memory path | official three endpoints → benchmark-only runtime adapter → real `mebular serve` → real `mebular-memory-runtime` sidecar |
| Extractor | `heuristic` (no model download) |
| Agent | `<internal-model>` (same fixed 0.3.8 configuration) |
| Judge | `<internal-model>` (same internal judge) |
| Paper | `2507.7811` (dataset index 1) |
| Subtasks | `0, 1, 2` |
| Scoring | official `run_math` task loop → official `eval.py` → `results/mebular/all_results.json` |
| Result | **SR 0.0 / PS 0.3333**, 1/3 subtasks correct |

The selected paper/subtasks come from the frozen WP4 manifest
(`minimal-manifest.json`, rule `0.3.8.1-wp4-v1`), not from post-hoc model
performance. `0000.0001` is **not** used.

## Result

The only score source is the verbatim official `all_results.json`:

```json
{
  "overall_average_passrate": 0.0,
  "avg_progress_score": 0.3333333333333333,
  "passrate_at_k": [1.0, 0.0, 0.0],
  "cummulative_passrate_at_k": [1.0, 0.5, 0.3333333333333333]
}
```

| Subtask | Correct | Wall time | Memory context |
|---|---|---:|---|
| 0 | yes | 100.7 s | `None` |
| 1 | no | 25.0 s | `None` |
| 2 | no | 180.5 s | `None` |

This is a real, low internal score. It is not a leaderboard result and must not
be presented as evidence that Mebular memory is good or bad.

## Runtime bridge evidence

The adapter URL came from the runtime adapter's real readiness line, and the
serve/sidecar endpoints came from the real sidecar discovery file:

- adapter: ephemeral `127.0.0.1` port (recorded in `subset-eval.json`)
- `mebular serve`: real HTTP MCP daemon, `state=ready`, `auth=none`
- sidecar: `state=ready`, `mode=immersive`, capabilities
  `ingest/recall/context/details/checkpoint/compact/self`
- temp `MEBULAR_HOME`, temp sidecar home, run-scoped namespace, child `HOME`
  pinned to the temp root
- `network.enabled=false`, `sync.autoSync=false`, `sync.pushOnWrite=false`,
  `semantic.enabled=false`, `memoryRuntime.enabled=true`
- production Mebular store unchanged (size and mtime identical before/after)

The runtime adapter served every official request:
`/memory/initialize` ×1, `/memory/add` ×4, `/memory/wrap_user_prompt` ×3. Each
add used the real `/ingest`; each wrap used the real `/context`. See
`runtime-adapter-artifacts/requests.jsonl`.

## Honest limitation: heuristic extraction produced no records

All three wraps returned zero context blocks. The request log shows why: the
heuristic extractor returned `stored: 0` with warning
`no_extractable_memory` for the official memory entries, whose text is a math
question plus a solution. It did not fail or degrade; it simply found nothing
extractable in that content. The bridge still stored and served the requests,
and the official eval ran normally.

This is a heuristic-extractor limitation on math-solution text, not a runtime
bridge failure. Do not add a custom extractor, custom prompt, answer hint, or
local model to make the retrieval look better in this stage run.

The sidecar rejects `/context` queries longer than 2000 characters. Paper
`2507.7811` subtask 0 has a 5993-character background, so the benchmark-only
bridge bounds only the retrieval query to its last 2000 characters, preserving
the official `### PROBLEM` section. The agent prompt itself is not truncated
and no product limit/schema/timeout is changed.

## Evidence

- `subset-eval.json` — arm, scope, runtime bridge, isolation, checks, score read
  back from the official file
- `subset-manifest.json` — exact paper/subtask subset and result line count
- `phys_subset.json` — sanitized official harness config for this run
- `results/mebular/2507.7811/result.jsonl` — official task-loop output, unmodified
- `results/mebular/all_results.json` — official `eval.py` output, unmodified; the
  only source of SR/PS
- `runtime-adapter-artifacts/runtime-startup.json` — real serve + sidecar
  discovery, temp home, isolation flags
- `runtime-adapter-artifacts/requests.jsonl` — every adapter request, bridge
  call, and response
- `subset-eval.log`, `env-server.log` — sanitized driver and judge-server logs

Evidence hygiene and token hygiene were checked by the driver: no local home or
temporary absolute paths, and no credentials or bearer values.

## Reproduction shape

```bash
export MEMORYARENA_PYTHON="$MEMORYARENA_VENV/bin/python"   # official deps
export MEMORYARENA_SCOPE=internal
export UNIGATE_CLIENT_KEY=...
export MEMORYARENA_AGENT_BASE_URL=<internal-endpoint>
export MEMORYARENA_JUDGE_BASE_URL=<internal-endpoint>
export MEMORYARENA_AGENT_MODEL=<internal-model>
export MEMORYARENA_JUDGE_MODEL=<internal-model>

node bench/memoryarena/scripts/subset-eval.mjs \
  --arm immersive-runtime \
  --repo <MemoryArena> \
  --paper 2507.7811 \
  --max-papers 1 \
  --max-subtasks 3 \
  --paper-timeout 1800 \
  --timeout-ms 2400000 \
  --request-timeout 180 \
  --request-retries 2 \
  --evidence-dir docs/quality/0.3.8.1-memoryarena/immersive-minimal
```

## Limitations

- One paper / three subtasks only; no full benchmark.
- Internal internal model judge; `official: false`.
- Heuristic extraction returned no records for the official math-solution
  entries, so every wrap had zero context blocks.
- No `none` / `bm25` baseline in this run.
- No Mebular product file, default config, timeout, schema, or sync behavior was
  changed. The only code changes are benchmark/test/docs.

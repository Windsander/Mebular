# 0.3.8.1 immersive runtime minimal run — host episode candidates

**Status:** completed internal subset, **not** an official score and **not** a
Mebular memory-quality score. This is the full-runtime memory path (real
`/ingest` → real `/context`), not the earlier no-memory transport check.

This run repeats the frozen WP5 subset with one benchmark-only transport change:
each official MemoryArena `/memory/add` chunk is also sent verbatim as a host
`episode` candidate, so the sidecar stores the official memory entry instead of
relying on heuristic fact extraction of math-solution text.

| Role | Configuration |
|---|---|
| Scope | `internal` (`official: false`) |
| Memory arm | `immersive-runtime` |
| Candidate mode | `episode` (host candidates) |
| Memory path | official three endpoints → benchmark runtime adapter → real `mebular serve` → real `mebular-memory-runtime` sidecar |
| Extractor | `host` (candidate transport; no model download) |
| Agent | `<internal-model>` (same fixed 0.3.8 configuration) |
| Judge | `<internal-model>` (same internal judge) |
| Paper | `2507.7811` (dataset index 1) |
| Subtasks | `0, 1, 2` |
| Scoring | official `run_math` task loop → official `eval.py` → `results/mebular/all_results.json` |
| Result | **SR 0.0 / PS 0.6667**, 2/3 subtasks correct |

The paper/subtasks are the same frozen WP4 set (`minimal-manifest.json`, rule
`0.3.8.1-wp4-v1`). `0000.0001` is not used.

## Result

The only score source is the verbatim official `all_results.json`:

```json
{
  "overall_average_passrate": 0.0,
  "avg_progress_score": 0.6666666666666666,
  "passrate_at_k": [1.0, 1.0, 0.0],
  "cummulative_passrate_at_k": [1.0, 1.0, 0.6666666666666666]
}
```

| Subtask | Correct | Wall time | Blocks | Silence reason |
|---|---|---:|---:|---|
| 0 | yes | 224.1 s | 0 | `no_hits` |
| 1 | yes | 76.8 s | 1 | — |
| 2 | no | 929.7 s | 0 | `no_hits` |

`overall_average_passrate` is paper-level: the official `eval.py` requires the
last subtask to be correct, so the paper passrate is 0 even though 2/3 subtasks
were correct. Progress score is 2/3.

## Ingestion and retrieval

Every official `/memory/add` was stored as a host episode:

| Add | Stored | Extractor | Source chunk |
|---|---:|---|---|
| 1 | 1 | `host` | `Initial result: Empty` |
| 2 | 1 | `host` | subtask 0 task + solution |
| 3 | 1 | `host` | subtask 1 task + solution |
| 4 | 1 | `host` | subtask 2 task + solution |

`storedCounts = [1, 1, 1, 1]`, `extractionKinds = ["host"]`,
`blockCounts = [0, 1, 0]`.

Why each wrap produced its block count:

- **Subtask 0 — 0 blocks, `no_hits`.** Only the official
  `Initial result: Empty` entry existed at that point. It has no content that
  matches the question, so recall correctly returned no hits.
- **Subtask 1 — 1 block (1838 chars).** The block is the exact prior official
  memory entry from subtask 0 (its task + solution), with
  `provenance=host;...;extractor=host`. This is a real immersive-runtime recall
  of a real ingested official memory entry.
- **Subtask 2 — 0 blocks, `no_hits`.** The stored episodes were subtask 0
  (vector lengths) and subtask 1 (separation in terms of `r`, `Theta^a`).
  The subtask 2 query asks for commutators `[D,H]`, `[D,K]`, `[K,H]`; it has no
  lexical/cue overlap, so recall returned no hits. This is recall behavior, not
  a rejected candidate or a bridge error.

No candidate was rejected: all four adds returned HTTP 200 with `stored: 1`.
No ingest warning was emitted.

## Candidate mapping (benchmark-only)

For each official add chunk `c`, the adapter sends the existing `chunks` entry
plus:

```json
{
  "kind": "episode",
  "content": { "episodeType": "task", "content": c },
  "confirmation": "explicit"
}
```

The content is the exact chunk: no summary, no answer hint, no custom prompt.
The sidecar validates it through its normal `normalizeCandidate` and routes it
to the current run-scoped task thread/domain. `extractor` is set to `host`.
This uses an existing sidecar input; no product file, schema, timeout, default
config, or sync behavior changed. The default candidate mode remains `none`.

## Runtime bridge evidence

The adapter URL came from the runtime adapter readiness line; serve/sidecar
metadata came from the real discovery file:

- `mebular serve`: real HTTP MCP daemon, `state=ready`, `auth=none`
- sidecar: `state=ready`, `mode=immersive`, capabilities
  `ingest/recall/context/details/checkpoint/compact/self`
- temp `MEBULAR_HOME` and temp sidecar home; run-scoped namespace; child `HOME`
  pinned to the temp root
- `network.enabled=false`, `sync.autoSync=false`, `sync.pushOnWrite=false`,
  `semantic.enabled=false`, `memoryRuntime.enabled=true`
- production Mebular store unchanged (size and mtime identical before/after)

The adapter served 9 requests: `/memory/initialize` ×1, `/memory/add` ×4,
`/memory/wrap_user_prompt` ×3. Each add used `/ingest` and each wrap used
`/context`. See `runtime-adapter-artifacts/requests.jsonl` and
`runtime-adapter-artifacts/runtime-startup.json`.

## Is this a valid full-runtime memory run?

**Yes, as a transport + memory-path run.** The official task loop ran end to
end, all official memory entries were stored through the real sidecar
`/ingest`, and at least one official wrap retrieved a real memory block through
the real sidecar `/context`. The zero-block wraps have explicit, inspectable
causes (`no_hits` with no matching prior entry or no relevant prior entry yet).

It is still a **limited internal** run: one paper, three subtasks, internal
judge, and no baseline. It is not an official leaderboard result.

The earlier `immersive-minimal/` run remains the heuristic-extraction transport
check: it stored 0 records and returned 0 blocks for every wrap. This
`immersive-minimal-host/` run supersedes it for the purpose of exercising the
memory path.

## Evidence

- `subset-eval.json` — arm, candidate mode, runtime bridge, isolation, memory
  flow, checks, score read back from the official file
- `subset-manifest.json` — exact paper/subtask subset and result line count
- `phys_subset.json` — sanitized official harness config
- `results/mebular/2507.7811/result.jsonl` — official task-loop output, unmodified
- `results/mebular/all_results.json` — official `eval.py` output, unmodified
- `runtime-adapter-artifacts/runtime-startup.json` — real serve + sidecar
  discovery, temp home, candidate mode, isolation flags
- `runtime-adapter-artifacts/requests.jsonl` — every adapter request, bridge
  call, stored count, block count, and response
- `subset-eval.log`, `env-server.log` — sanitized driver and judge-server logs

Path and token hygiene were checked by the driver: no local home or temporary
absolute paths, no credentials or bearer values.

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
  --candidate-mode episode \
  --repo <MemoryArena> \
  --paper 2507.7811 \
  --max-papers 1 \
  --max-subtasks 3 \
  --paper-timeout 1800 \
  --timeout-ms 2400000 \
  --request-timeout 180 \
  --request-retries 2 \
  --evidence-dir docs/quality/0.3.8.1-memoryarena/immersive-minimal-host
```

## Limitations

- One paper / three subtasks only; no full benchmark.
- Internal internal model judge; `official: false`.
- Recall is lexical/cue-based: 1 of 3 wraps hit, 2 returned `no_hits` for
  inspectable reasons; no custom prompt or answer hint was added to improve it.
- No `none` / `bm25` baseline in this run.
- No Mebular product file, default config, timeout, schema, or sync behavior was
  changed. The only code changes are benchmark/test/docs.

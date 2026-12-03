# 0.3.8 MemoryArena adapter evidence

Base: `c2bb763` (`feat(memory): lexical-first retrieval + RRF + failure-open (#363)`).
Adapter: `bench/memoryarena/`.

## Scope: official vs internal

The Phys runner has two explicit scopes:

- `official` (default): the official judge path. The endpoint comes only from
  `MEMORYARENA_OFFICIAL_BASE_URL` (default `https://api.openai.com/v1`);
  `OPENAI_BASE_URL` is rejected so a generic SDK override cannot label a
  gateway/MiMo run as official. Evidence goes to `official-phys-smoke/`.
- `internal`: an internal/unofficial OpenAI-compatible endpoint such as a local
  UniGate gateway in front of MiMo. It may fall back to `OPENAI_*`. Evidence
  goes to `internal-mimo/`, is labeled `scope: "internal"` / `official: false`,
  and can never be written into `official-phys-smoke/` (including via a
  symlinked path).

`OPENAI_API_KEY` is just the environment variable name read by the
OpenAI-compatible SDK; it does not mean the endpoint or judge is OpenAI.
Provider-neutral `MEMORYARENA_AGENT_*` / `MEMORYARENA_JUDGE_*` overrides are
rejected in official scope so an internal endpoint cannot be mislabeled.

Child-process isolation: the adapter, real Mebular runtime, git probes, and the
Python contract/probe get a credential-scrubbed environment with no model key at
all. `run_math.py` gets only the agent key/base; `env/env_server.py` gets only
the judge key/base.

## Synthetic smoke

```bash
npm ci
npm run build
node bench/memoryarena/scripts/synthetic-smoke.mjs
```

Result: **32/32 checks passed** against a real `mebular mcp` child process.
The run uses a temporary isolated home, `network.enabled=false`,
`sync.autoSync=false`, `semantic.enabled=false`, and a run-scoped namespace.
The real `store.jsonl` was scanned before shutdown: no embedding/vector payload.

Evidence:

- `synthetic-smoke/summary.json`
- `synthetic-smoke/adapter-artifacts/requests.jsonl`
- `synthetic-smoke/adapter-artifacts/runtime-startup.json`

## Official MemoryArena client contract

```bash
node bench/memoryarena/scripts/official-phys-smoke.mjs --repo /path/to/MemoryArena
```

Result: the unmodified official `memory/client.py` passes
`initialize → add → wrap_user_prompt` through the adapter and real runtime.
Official repo commit: `6cd9de14b71915e39ac742a20dc33785e14b6aab`.

Evidence:

- `official-phys-smoke/official-phys-smoke.json`
- `official-phys-smoke/adapter-artifacts/requests.jsonl`

## Internal MiMo / UniGate run

```bash
export MEMORYARENA_SCOPE=internal
export MEMORYARENA_AGENT_BASE_URL=http://127.0.0.1:8317/v1
export MEMORYARENA_AGENT_API_KEY=...
export MEMORYARENA_AGENT_MODEL=mimo-v2-flash
export MEMORYARENA_JUDGE_BASE_URL=http://127.0.0.1:8317/v1
export MEMORYARENA_JUDGE_API_KEY=...
export MEMORYARENA_JUDGE_MODEL=mimo-v2-flash
export MEMORYARENA_PYTHON=python3.11

node bench/memoryarena/scripts/official-phys-smoke.mjs \
  --scope internal \
  --repo /path/to/MemoryArena
```

The task agent (`run_math.py`) and judge (`env/env_server.py`) each get their own
base URL, model, and key; keys are never printed or written to evidence. If the
endpoint is a UniGate gateway, `MEMORYARENA_*_BASE_URL` is the gateway `/v1`
URL and the key is the UniGate key, not an upstream provider key.

Committed artifact `internal-mimo/internal-phys-smoke.json` is a labeling and
contract run, not a MiMo score: no credentials were present, so it records
`status: "blocked"`, `scope: "internal"`, `official: false`, and the blocker
list. Its agent/judge entries are the default model names because no MiMo
override was set. A real MiMo run uses the export block above and writes the
same file with `status: "completed"` only when the harness actually runs.

Evidence:

- `internal-mimo/internal-phys-smoke.json`
- `internal-mimo/adapter-artifacts/requests.jsonl`

Internal numbers are not official MemoryArena scores. They must not be compared
with the official leaderboard or copied into official evidence.

## Bounded internal subset run: real official eval

This is the first run in this repository that produces a score from the official
`eval.py` instead of a `blocked` artifact. It uses the real Mebular adapter, the
real official task loop, and the internal MiMo judge; it is bounded to a subset
so it fits a short window.

| Field | Value |
|---|---|
| Scope | `internal`, `official: false` |
| Model (agent + judge) | `xiaomi/mimo-v2.6-flash` |
| Official repo commit | `6cd9de14b71915e39ac742a20dc33785e14b6aab` |
| Memory arm | Mebular adapter over a real `mebular mcp` runtime |
| Papers | 1 (`0000.0001`, dataset index 0) |
| Subtasks | 3 (indices `[0, 1, 2]`) |
| `result.jsonl` lines | 3 |
| Official `all_results.json` keys | 11 |
| **SR** (`overall_average_passrate`) | **0.0** |
| **PS** (`avg_progress_score`) | **0.0** |
| Wall time | 338.5 s (338.2 s task loop + 0.3 s eval) |
| Avg task time | 338.19 s |
| Memory length (max) | 7952 tokens |
| MiMo compat patch SHA-256 | `d7b03f1d62ef…` (`bench/memoryarena/official/mimo_compat.patch`) |

Command:

```bash
export UNIGATE_CLIENT_KEY=...        # or ~/.config/unigate/client-key.txt
MEMORYARENA_PYTHON=/path/to/memoryarena-venv/bin/python \
node bench/memoryarena/scripts/subset-eval.mjs \
  --repo /path/to/MemoryArena \
  --model xiaomi/mimo-v2.6-flash \
  --judge-model xiaomi/mimo-v2.6-flash \
  --max-papers 1 --max-subtasks 3 \
  --paper-timeout 1800 --timeout-ms 2400000
```

Evidence:

- `internal-mimo/subset-eval/subset-eval.json` — status, subset ids, patch SHA,
  verbatim `evalSummary`
- `internal-mimo/subset-eval/subset-manifest.json` — the exact paper/subtask
  subset and per-paper status/timing
- `internal-mimo/subset-eval/results/mebular/0000.0001/result.jsonl` — official
  task-loop output (3 lines)
- `internal-mimo/subset-eval/results/mebular/all_results.json` — official
  `eval.py` output
- `internal-mimo/subset-eval/subset-eval.log` — driver + official eval log
- `internal-mimo/subset-eval/phys_subset.json` — the exact harness config
  (evidence-sanitized)

The score is `0.0` because the MiMo judge marked all three answers incorrect,
not because the scoring path was bypassed: each `result.jsonl` line has
`is_correct: false` and a real judge feedback string. The driver never computes
SR/PS; `subset-eval.json` copies the official `all_results.json` verbatim.

Residual limits: one paper is not the full Phys benchmark, MiMo is not the
official judge, and no `bm25`/`none` baseline was run. The old
`internal-phys-smoke/internal-phys-smoke.json` artifact remains a credential-free
labeling/contract run and is separate from this completed subset run.

## Official Phys full run: not run (no official score)

The full 20-paper official Phys run is still not run. The older
`official-phys-smoke/official-phys-smoke.json` and
`internal-mimo/internal-phys-smoke.json` artifacts are credential-free
labeling/contract runs; the latter records `blocked` with the default
interpreter, because that pass did not use the dedicated Python 3.11 venv or
the internal MiMo key.

In the current environment the formal-reasoning dependencies and internal
credentials are available, which is why the bounded subset run above completes
through the real official `eval.py`. The full run was skipped for time, not
replaced with a fake score. An **official** score still requires the official
judge configuration; no internal/MiMo number is labeled official.

Residual blockers for a full official run:

- no official judge credentials (`OPENAI_API_KEY` / official endpoint);
- full Phys is multi-hour and out of the current bounded budget;
- official memory-server baselines (`bm25`, `none`) are not wired yet.

## Tests

```bash
node --experimental-vm-modules node_modules/jest/bin/jest.js tests/memoryarena
npm run build
```

Coverage includes agent/judge independent base URL/model/key resolution,
fallbacks, `scope=internal`, rejection of internal overrides and
`OPENAI_BASE_URL` in official scope, internal evidence path isolation
(including symlink targets), key-free evidence labels, and spawned-child env
isolation (adapter has no model key; each role sees only its own key).

Subset coverage (`tests/memoryarena/subset-eval.test.mjs`) asserts that
`max_papers` / `max_subtasks` / explicit paper selectors really bound the
subset, that the score is read verbatim from official `all_results.json` (and is
`null` when missing), that the UniGate key is scrubbed from every child env and
redacted from evidence, and that the MiMo patch touches only agent/backend
transport files — never `eval.py`, `run_math.py`, or `math_env.py`.

## What the adapter uses

Only existing public Mebular runtime capabilities:

- `memory_status` — initialize/health verification
- `memory_write` — episode per MemoryArena `add`
- `memory_query` / `memory_search` — bounded lexical retrieval for
  `wrap_user_prompt`

No core sync/task/ACL code was changed. No vector index is enabled, so no
vector can enter the event log.

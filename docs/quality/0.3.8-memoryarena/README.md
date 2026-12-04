# 0.3.8 MemoryArena adapter evidence

Base: `c2bb763` (`feat(memory): lexical-first retrieval + RRF + failure-open (#363)`).
Adapter: `bench/memoryarena/`.

## Status at a glance

The 0.3.8 release covers a **bounded, internal** MemoryArena Phys run through the
**official scoring path**. It is **not** an official MemoryArena score and **not** a
Mebular memory-quality score:

| Field | Value |
|---|---|
| Scope | `internal`, `official: false` |
| Agent + judge | `<internal-model>`, internal UniGate endpoint |
| Subset | 1 paper (`0000.0001`), 3 subtasks (`[0, 1, 2]`) |
| Official `eval.py` result | **SR 0.0 / PS 0.0** |
| Full Phys | **not run** (20 papers / 701 tasks / 4,850 subtasks) |
| Official judge | unavailable |
| Baselines (`bm25`, `none`) | not implemented |

Read the 0.0 as "the internal judge marked these three answers incorrect", not as
"the memory system scored zero". The release target for the full benchmark and first-tier
work is **0.3.9**.

Primary evidence links:

- [`subset-eval/subset-eval.json`](internal-run/subset-eval/subset-eval.json) — driver
  status, scope, subset ids, patch SHA and the verbatim official `evalSummary`
- [`subset-eval/subset-manifest.json`](internal-run/subset-eval/subset-manifest.json) —
  exact paper/subtask subset, per-paper status and timing
- [`subset-eval/results/mebular/all_results.json`](internal-run/subset-eval/results/mebular/all_results.json)
  — official `eval.py` output; the only source of SR/PS
- [`subset-eval/results/mebular/0000.0001/result.jsonl`](internal-run/subset-eval/results/mebular/0000.0001/result.jsonl)
  — official task-loop output (3 lines)
- [`subset-eval/provenance.json`](internal-run/subset-eval/provenance.json) — Mebular
  commit, official repo commit, dataset revision, request timeout/retries and
  reasoning-effort labels
- [`0.3.8-release-readiness.md`](0.3.8-release-readiness.md) — release record,
  checks, blockers and the #371 follow-ups

The rest of this document describes the adapter, scopes, runs and their limits.

## Scope: official vs internal

The Phys runner has two explicit scopes:

- `official` (default): the official judge path. The endpoint comes only from
  `MEMORYARENA_OFFICIAL_BASE_URL` (default `https://api.openai.com/v1`);
  `OPENAI_BASE_URL` is rejected so a generic SDK override cannot label a
  gateway/internal run as official. Evidence goes to `official-phys-smoke/`.
- `internal`: an internal/unofficial OpenAI-compatible endpoint such as a local
  UniGate gateway in front of an internal model. It may fall back to `OPENAI_*`. Evidence
  goes to `internal-run/`, is labeled `scope: "internal"` / `official: false`,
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

## Internal model / UniGate run

```bash
export MEMORYARENA_SCOPE=internal
export MEMORYARENA_AGENT_BASE_URL=http://127.0.0.1:8317/v1
export MEMORYARENA_AGENT_API_KEY=...
export MEMORYARENA_AGENT_MODEL=<internal-model>
export MEMORYARENA_JUDGE_BASE_URL=http://127.0.0.1:8317/v1
export MEMORYARENA_JUDGE_API_KEY=...
export MEMORYARENA_JUDGE_MODEL=<internal-model>
export MEMORYARENA_PYTHON=python3.11

node bench/memoryarena/scripts/official-phys-smoke.mjs \
  --scope internal \
  --repo /path/to/MemoryArena
```

The task agent (`run_math.py`) and judge (`env/env_server.py`) each get their own
base URL, model, and key; keys are never printed or written to evidence. If the
endpoint is a UniGate gateway, `MEMORYARENA_*_BASE_URL` is the gateway `/v1`
URL and the key is the UniGate key, not an upstream provider key.

Committed artifact `internal-run/internal-phys-smoke.json` is a labeling and
contract run, not an internal-model score: no credentials were present, so it records
`status: "blocked"`, `scope: "internal"`, `official: false`, and the blocker
list. Its agent/judge entries are the default model names because no internal model
override was set. A real internal run uses the export block above and writes the
same file with `status: "completed"` only when the harness actually runs.

Evidence:

- `internal-run/internal-phys-smoke.json`
- `internal-run/adapter-artifacts/requests.jsonl`

Internal numbers are not official MemoryArena scores. They must not be compared
with the official leaderboard or copied into official evidence.

## Bounded internal subset run: real official eval

This is the first run in this repository that produces a score from the official
`eval.py` instead of a `blocked` artifact. It uses the real Mebular adapter, the
real official task loop, and the internal judge; it is bounded to a subset
so it fits a short window.

| Field | Value |
|---|---|
| Scope | `internal`, `official: false` |
| Model (agent + judge) | `<internal-model>` |
| Official repo commit | `6cd9de14b71915e39ac742a20dc33785e14b6aab` |
| Memory arm | Mebular adapter over a real `mebular mcp` runtime |
| Mebular runtime | version `0.3.7`; HEAD at run start `9fce095`; evidence committed in `efa8278` |
| Papers | 1 (`0000.0001`, dataset index 0) |
| Subtasks | 3 (indices `[0, 1, 2]`) |
| `result.jsonl` lines | 3 |
| Official `all_results.json` keys | 11 |
| **SR** (`overall_average_passrate`) | **0.0** |
| **PS** (`avg_progress_score`) | **0.0** |
| Dataset revision | `ZexueHe/memoryarena@da1a37c8b19280e18627ca01cf368195a5e1d92e` |
| Request timeout / retries | 180 s / 2 (driver defaults, not overridden) |
| Reasoning effort | agent `none`; judge unset (provider default) |
| Wall time | 338.5 s (338.2 s task loop + 0.3 s eval) |
| Avg task time | 338.19 s |
| Memory length (max) | 7952 tokens |
| Transport compat patch SHA-256 | `d2826ae98828…` (`bench/memoryarena/official/transport_compat.patch`) |

Command:

```bash
export UNIGATE_CLIENT_KEY=...        # or ~/.config/unigate/client-key.txt
MEMORYARENA_PYTHON=/path/to/memoryarena-venv/bin/python \
node bench/memoryarena/scripts/subset-eval.mjs \
  --repo /path/to/MemoryArena \
  --base-url <internal-endpoint> \
  --model <internal-model> \
  --judge-model <internal-model> \
  --max-papers 1 --max-subtasks 3 \
  --paper-timeout 1800 --timeout-ms 2400000 \
  --request-timeout 180 --request-retries 2
```

Evidence:

- `internal-run/subset-eval/subset-eval.json` — status, subset ids, patch SHA,
  verbatim `evalSummary`
- `internal-run/subset-eval/subset-manifest.json` — the exact paper/subtask
  subset and per-paper status/timing
- `internal-run/subset-eval/results/mebular/0000.0001/result.jsonl` — official
  task-loop output (3 lines)
- `internal-run/subset-eval/results/mebular/all_results.json` — official
  `eval.py` output
- `internal-run/subset-eval/subset-eval.log` — driver + official eval log
- `internal-run/subset-eval/phys_subset.json` — the sanitized harness config used by
  the run (models/endpoints and evidence paths). It is a record, not a directly
  runnable file: the adapter port and output paths were specific to that run. To
  reproduce, use `bench/memoryarena/official/phys_mebular.example.json` with the
  `subset-eval.mjs` command above, which rewrites the adapter URL and output paths.
- `internal-run/subset-eval/provenance.json` — Mebular commit, official repo commit,
  dataset revision, request timeout/retries and reasoning-effort labels

The score is `0.0` because the internal judge marked all three answers incorrect,
not because the scoring path was bypassed: each `result.jsonl` line has
`is_correct: false` and a real judge feedback string. The driver never computes
SR/PS; `subset-eval.json` copies the official `all_results.json` verbatim.

**Do not read 0.0 as a Mebular memory-quality result or a memory benefit.** It is
one bounded internal run with an internal judge. It is not comparable with the
official MemoryArena leaderboard.

Residual limits: one paper is not the full Phys benchmark, the internal model is not the
official judge, and no `bm25`/`none` baseline was run. The old
`internal-phys-smoke/internal-phys-smoke.json` artifact remains a credential-free
labeling/contract run and is separate from this completed subset run.

## Official Phys full run: not run (no official score)

The full 20-paper official Phys run is still not run. The older
`official-phys-smoke/official-phys-smoke.json` and
`internal-run/internal-phys-smoke.json` artifacts are credential-free
labeling/contract runs; the latter records `blocked` with the default
interpreter, because that pass did not use the dedicated Python 3.11 venv or
the internal-model key.

In the current environment the formal-reasoning dependencies and internal
credentials are available, which is why the bounded subset run above completes
through the real official `eval.py`. The full run was skipped for time, not
replaced with a fake score. An **official** score still requires the official
judge configuration; no internal-model number is labeled official.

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
redacted from evidence, and that the transport compatibility patch touches only
agent/backend transport files — never `eval.py`, `run_math.py`, or `math_env.py`.

A privacy regression (`tests/memoryarena/privacy-scrub.test.mjs`) scans the
benchmark code, evidence and release docs for the old internal endpoint, model
and artifact names, and checks that `subset-eval.mjs` fails closed without an
explicit endpoint and model.

## What the adapter uses

Only existing public Mebular runtime capabilities:

- `memory_status` — initialize/health verification
- `memory_write` — episode per MemoryArena `add`
- `memory_query` / `memory_search` — bounded lexical retrieval for
  `wrap_user_prompt`

No core sync/task/ACL code was changed. No vector index is enabled, so no
vector can enter the event log.

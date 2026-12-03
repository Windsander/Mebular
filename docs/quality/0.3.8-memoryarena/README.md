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

## Official Phys full run: blocked, no score

The full official Phys path was not run. The runner recorded these blockers:

- `python_too_old`: found Python 3.9.6 with the default `python3`; official
  formal-reasoning env targets 3.10. Python 3.11.16 is installed as
  `python3.11`, but see the next blocker.
- `python_modules_missing`: `aiohttp`, `datasets`, `dotenv`, `fastapi`, `openai`,
  `pydantic`, `rank_bm25`, `tiktoken`, `uvicorn`. These are not installed for
  either interpreter, and installing them is out of scope for this change.
- `model_credentials_missing`: no `OPENAI_API_KEY` for the task agent and the
  official judge (and no internal agent/judge keys).

No score was synthesized, and no internal/MiMo judge was substituted. The
internal artifact above uses the same real harness and runtime but is kept in a
separate directory and labeled unofficial.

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

## What the adapter uses

Only existing public Mebular runtime capabilities:

- `memory_status` — initialize/health verification
- `memory_write` — episode per MemoryArena `add`
- `memory_query` / `memory_search` — bounded lexical retrieval for
  `wrap_user_prompt`

No core sync/task/ACL code was changed. No vector index is enabled, so no
vector can enter the event log.

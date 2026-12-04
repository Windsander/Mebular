# MemoryArena adapter (real Mebular runtime)

Independent Node process implementing the official MemoryArena memory API:

- `POST /memory/initialize`
- `POST /memory/add`
- `POST /memory/wrap_user_prompt`

It is **not** a fake capability. The HTTP process owns a child `mebular mcp`
runtime from an exact published release over MCP stdio. Every initialize /
add / wrap request is served by that real installed process, which uses the real
`MemoryService`, `GraphStore`, `EventLog`, identity, and signatures.

```
official MemoryArena harness / MemoryClient
        │  JSON over HTTP (three endpoints)
        ▼
bench/memoryarena adapter (this directory)
        │  MCP stdio (initialize + tools/call)
        ▼
installed @mebular/mcp@<version> `mebular mcp`
        │  real MemoryService / GraphStore / EventLog
        ▼
isolated per-run home + per-user namespace
```

No product path imports a fake capability, a stub graph, or a synthetic judge.

## Release target (no source checkout)

This branch never starts a Mebular source checkout and never imports product
source. The runtime is installed into a temporary npm prefix (or an explicit
external cache) from exact published packages:

```text
@mebular/core@<version>
@mebular/mcp@<version>
@mebular/memory-runtime@<version>
```

`bench/memoryarena/src/release-target.mjs` rejects ranges, `latest`, dist-tags
and implicit versions, installs with
`--save-exact --package-lock=true --no-audit --no-fund`, verifies that **every**
installed `@mebular/*` package equals the target version, and resolves the
installed MCP CLI and sidecar. It records the release version, package versions
and lockfile hash and fails closed; there is no source fallback.

For the pre-registered 71-task manifest, the generic bounded-run default is not
sufficient: every real run must explicitly pass `--release-version 0.3.9`, and
0.3.8 or a missing pin is rejected before startup. That release is not yet
published, so the full-valid real run is currently blocked. Plan-only may omit
the pin. The lock's `productVersion` remains 0.3.8 until 0.3.9 exists.

## Requirements

- Node.js >= 20
- npm and network access to the published packages (the install happens when the
  adapter starts; there is no `npm run build` step)

## Start the adapter

```bash
# Official default port (memory server expects 8000)
node bench/memoryarena/bin/mebular-memoryarena-adapter.mjs --port 8000 --release-version 0.3.8

# Ephemeral port for tests; the process prints a readiness line
node bench/memoryarena/bin/mebular-memoryarena-adapter.mjs --port 0 --release-version 0.3.8
```

`--release-version` defaults to the current benchmark target (`0.3.8`) and must
be exact. `--release-cache DIR` reuses an external install cache; a cache inside
this repository is refused. `--runtime-entry` is test-only and must stay inside
the verified release install directory.

Readiness line (stdout, exactly once):

```text
MEMORYARENA_ADAPTER_READY {"url":"http://127.0.0.1:8000","runId":"run-...","runDir":"...","artifactDir":"...","pid":123}
```

All adapter/runtime diagnostics go to stderr. `GET /health` performs a real
`memory_status` call and reports runtime liveness, network state, and semantic
index state. `GET /openapi.json` exists so the official MemoryArena test helper
can detect the server.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `MEMORYARENA_HOST` | `127.0.0.1` | HTTP bind host |
| `MEMORYARENA_PORT` | `8000` | HTTP port (`0` = ephemeral) |
| `MEMORYARENA_RUN_ID` | generated | Run id; must match `[A-Za-z0-9._:-]` |
| `MEMORYARENA_RUN_ROOT` | OS temp `mebular-memoryarena` | Parent directory for the isolated runtime home |
| `MEMORYARENA_ARTIFACT_DIR` | `<repo>/.memoryarena/artifacts/<runId>` | Raw request/response evidence |
| `MEMORYARENA_RELEASE_VERSION` | `0.3.8` | Exact published `@mebular/*` release to install |
| `MEMORYARENA_RELEASE_CACHE` | unset | Optional external install cache (never inside the repo) |
| `MEMORYARENA_RUNTIME_ENTRY` | unset | Test-only; must live inside the release install |
| `MEMORYARENA_KEEP_DATA` | `false` | Keep the isolated runtime home after shutdown |
| `MEMORYARENA_RUNTIME_TIMEOUT_MS` | `30000` | Per-MCP-call timeout |
| `MEMORYARENA_MAX_MEMORIES` | `8` | Max memories injected by `wrap_user_prompt` |
| `MEMORYARENA_MAX_SEARCH_TERMS` | `8` | Bounded lexical fallback probes |
| `MEMORYARENA_SYSTEM_NAMES` | `mebular` | Comma-separated accepted `memory_system_name` values |
| `MEMORYARENA_LOG_REQUESTS` | `true` | Write raw requests to `requests.jsonl` |

These apply to the adapter process. The Phys smoke runner additionally accepts
the model/scope variables below.

| Variable | Default | Meaning |
|---|---|---|
| `MEMORYARENA_SCOPE` | `official` | `official` or `internal`; `internal` is an unofficial run |
| `MEMORYARENA_OFFICIAL_BASE_URL` | `https://api.openai.com/v1` | Official scope: explicit official endpoint |
| `MEMORYARENA_OFFICIAL_API_KEY` | `OPENAI_API_KEY` | Official scope: official judge/agent key (never written to evidence) |
| `MEMORYARENA_AGENT_BASE_URL` | `OPENAI_BASE_URL` | Internal scope: task-agent OpenAI-compatible endpoint |
| `MEMORYARENA_AGENT_API_KEY` | `OPENAI_API_KEY` | Internal scope: task-agent key (never written to evidence) |
| `MEMORYARENA_AGENT_MODEL` | `gpt-5-mini` | Task-agent model name |
| `MEMORYARENA_JUDGE_BASE_URL` | `OPENAI_BASE_URL` | Internal scope: judge OpenAI-compatible endpoint |
| `MEMORYARENA_JUDGE_API_KEY` | `OPENAI_API_KEY` | Internal scope: judge key (never written to evidence) |
| `MEMORYARENA_JUDGE_MODEL` | `gpt-5-mini` | Judge model name |
| `MEMORYARENA_PYTHON` | `python3` | Interpreter used for the official harness |

`OPENAI_API_KEY` is only the variable name the OpenAI-compatible SDK reads. It
does not imply that the endpoint or the judge is OpenAI. `MEMORYARENA_SCOPE`
decides whether a run may be labeled official:

- official scope reads the endpoint only from `MEMORYARENA_OFFICIAL_BASE_URL`
  (default `https://api.openai.com/v1`) and rejects `OPENAI_BASE_URL`, so a
  generic SDK override cannot turn a gateway/internal model into an official run;
- internal scope may fall back to `OPENAI_*` and rejects every provider-neutral
  role override while scope is official.

Every child process starts from a credential-scrubbed environment. The adapter,
real Mebular runtime, git probes, and the Python contract/probe receive no
model keys; `run_math.py` receives only the agent key/base and
`env/env_server.py` receives only the judge key/base.

CLI equivalents: `--host`, `--port`, `--run-id`, `--run-root`,
`--artifact-dir`, `--release-version`, `--release-cache`, `--runtime-entry`
(test-only), `--keep-data`; the Phys smoke adds `--repo`, `--evidence-dir`, and
`--scope`.

## Data paths and isolation

Each adapter process gets one run:

- runtime home: `<runRoot>/<runId>/runtime-home/`
- graph/event store: `<runRoot>/<runId>/runtime-home/store.jsonl`
- identity: `<store>.identity.json`, created fresh under the run home
- memories: namespace `memoryarena:<runId>:<user_id>`
- artifacts: `<artifactDir>/requests.jsonl` and `runtime-startup.json`

The child runtime is started with a generated config and environment:

```json
{
  "network": { "enabled": false },
  "sync": { "autoSync": false, "pushOnWrite": false },
  "semantic": { "enabled": false },
  "memoryRuntime": { "enabled": false }
}
```

Therefore:

- sync is not enabled and the runtime is not networked;
- the semantic/vector index is not enabled, and no vector is written to the
  event log;
- users are isolated by run-scoped namespace;
- the run home is deleted on graceful shutdown unless `--keep-data` is set;
- core sync/task/ACL semantics are not modified.

If you restart the adapter in the middle of one benchmark run, pass the same
`--run-id` so the per-user namespace stays stable; otherwise the new run gets a
new storage home and namespace.

## Runtime capability

No new Mebular runtime endpoint was needed. The adapter uses the existing public
MCP tools:

- `memory_status` — initialize/health verification;
- `memory_write` — one episode per `add`;
- `memory_query` / `memory_search` — bounded lexical retrieval for
  `wrap_user_prompt`.

If a future runtime removes or renames these tools, the adapter fails closed with
`runtime_unavailable`/`runtime_error` instead of falling back to a fake store.

The adapter never writes embeddings or vector payloads. The synthetic smoke
scans the real `store.jsonl` for vector/embedding keys before shutdown.

## Immersive runtime bridge (0.3.8.1 WP2)

The default adapter above uses the MCP episode baseline (`memory_write` /
`memory_query`). A separate benchmark-only bridge proves the same three
MemoryArena endpoints can be served by the **immersive** runtime instead:

```bash
node bench/memoryarena/scripts/runtime-bridge-smoke.mjs --release-version 0.3.8
```

It installs the exact release into a temporary prefix, starts the installed
`mebular serve` daemon on a temporary `MEBULAR_HOME`, sets
`MEBULAR_MEMORY_RUNTIME_BIN` to the installed sidecar, and maps:

- `initialize` → real sidecar `/health` + a temporary per-user
  thread/`task:<thread>` domain;
- `add` → `POST /memory-runtime/v1/ingest` with `extractor=heuristic`;
- `wrap_user_prompt` → `POST /memory-runtime/v1/context`, then a
  benchmark-only conversion of the returned blocks into `<memory_context>`.

The manual entry point is
`bench/memoryarena/bin/mebular-memoryarena-runtime-adapter.mjs`. It is a bridge
spike only: no full benchmark, no official score, no model download, no network
or sync, and no product change. See
`docs/quality/0.3.8.1-memoryarena/runtime-bridge.md`.

The same bridge is available as a subset-evaluation arm:

```bash
export UNIGATE_CLIENT_KEY=...
export MEMORYARENA_AGENT_BASE_URL=<internal-endpoint>
export MEMORYARENA_JUDGE_BASE_URL=<internal-endpoint>
export MEMORYARENA_AGENT_MODEL=<internal-model>
export MEMORYARENA_JUDGE_MODEL=<internal-model>

node bench/memoryarena/scripts/subset-eval.mjs \
  --arm immersive-runtime \
  --repo /path/to/MemoryArena \
  --paper 2507.7811 --max-subtasks 3 \
  --evidence-dir docs/quality/0.3.8.1-memoryarena/immersive-minimal
```

`--arm immersive-runtime` spawns the runtime adapter on an ephemeral port,
reads the adapter URL from its readiness/discovery line, and writes that URL
into the official `phys_subset.json` memory base. The driver still uses the
official `run_math` task loop and `eval.py`; only the memory server behind the
three endpoints changes. The default arm (`mcp`) keeps the MCP episode baseline.
The arm refuses unknown values instead of silently falling back.

The sidecar rejects `/context` queries longer than 2000 characters. The bridge
therefore bounds only the retrieval query to the last 2000 characters (keeping
the official `### PROBLEM` section); the agent prompt is never truncated and no
product limit is changed.

By default the bridge sends only `chunks`, so the sidecar's heuristic extractor
runs. For official MemoryArena `add` entries (already memory text, often a math
question plus a solution) that can return `no_extractable_memory`. The
benchmark-only `--candidate-mode episode` (or `host`) maps each official add
chunk verbatim as a host `episode` candidate alongside the original chunk:

```bash
export UNIGATE_CLIENT_KEY=...
export MEMORYARENA_AGENT_BASE_URL=<internal-endpoint>
export MEMORYARENA_JUDGE_BASE_URL=<internal-endpoint>
export MEMORYARENA_AGENT_MODEL=<internal-model>
export MEMORYARENA_JUDGE_MODEL=<internal-model>

node bench/memoryarena/scripts/subset-eval.mjs \
  --arm immersive-runtime \
  --candidate-mode episode \
  --repo /path/to/MemoryArena \
  --paper 2507.7811 --max-subtasks 3 \
  --evidence-dir docs/quality/0.3.8.1-memoryarena/immersive-minimal-host
```

This is a transport mapping, not extraction or answer guidance: the candidate
content is the exact `add` chunk, `extractor` becomes `host`, and the sidecar
validates it through its normal `normalizeCandidate` / domain routing. The
default remains `none`, so existing behavior and product code are unchanged.

## Official MemoryArena harness

1. Start the adapter on the port the official harness expects (it installs the
   exact release itself):

```bash
node bench/memoryarena/bin/mebular-memoryarena-adapter.mjs \
  --port 8000 --release-version 0.3.8
```

2. Copy `bench/memoryarena/official/phys_mebular.example.json` into the official
   repository's config directory and set:

- `memory.memory_system_name`: `mebular`
- `memory.base_url`: `http://127.0.0.1:8000`
- `agent.base_url` / `env.env_config.base_url`: your model endpoint
- `output.json_output_dir`: your evidence directory

3. Run the official harness as documented by MemoryArena:

```bash
python env/env_server.py          # terminal 1 (official env server)
python run_math.py -c configs/formal_reasoning_configs/phys_mebular.json
```

The adapter is the "memory server"; do **not** start the official
`memory/server.py` for `mebular`.

The official `MemoryClient` is exercised unchanged by:

```bash
node bench/memoryarena/scripts/official-phys-smoke.mjs --repo /path/to/MemoryArena
```

## Internal run with UniGate / internal model (unofficial)

The same real adapter, real runtime, and unmodified official harness can be run
against an OpenAI-compatible internal endpoint such as a local
[UniGate](https://github.com/Windsander/UniGate) gateway in front of internal model. This
produces a real, reproducible run, but it is **not** an official score.

```bash
export MEMORYARENA_SCOPE=internal
export MEMORYARENA_AGENT_BASE_URL=http://127.0.0.1:8317/v1
export MEMORYARENA_AGENT_API_KEY=...        # UniGate key, never written to evidence
export MEMORYARENA_AGENT_MODEL=<internal-model>
export MEMORYARENA_JUDGE_BASE_URL=http://127.0.0.1:8317/v1
export MEMORYARENA_JUDGE_API_KEY=...        # may be the same UniGate key
export MEMORYARENA_JUDGE_MODEL=<internal-model>
export MEMORYARENA_PYTHON=python3.11        # official deps must be installed

node bench/memoryarena/scripts/official-phys-smoke.mjs \
  --scope internal \
  --repo /path/to/MemoryArena
```

Behavior:

- `MEMORYARENA_SCOPE=internal` (or `--scope internal`) sets `scope: "internal"`
  and `official: false` in the evidence header, together with the agent/judge
  model, provider label, and credential-free endpoint.
- Evidence is written to
  `docs/quality/0.3.8-memoryarena/internal-model/internal-phys-smoke.json`;
  internal mode refuses to write into `official-phys-smoke/`.
- The task agent and judge can use different base URLs/models/keys. Each child
  process gets only its own role's key (`run_math.py` = agent,
  `env/env_server.py` = judge).
- Keys are never printed or serialized into evidence, `phys_mebular.json`, or
  logs.
- If any prerequisite is missing, the run records `blocked` and produces no
  score. It never synthesizes a score or substitutes a fake judge.

Internal results must not be reported as official MemoryArena numbers, compared
with official leaderboard scores, or copied into the official evidence
directory. An official score still requires the official judge configuration;
internal internal model output is a separate, clearly labeled data point.

## Bounded internal subset evaluation (real official eval)

### Release-target 0.3.8 runs

The approved release-target path has run `2507.7811` / subtasks `0,1,2` on the
installed `@mebular/*@0.3.8` packages in both candidate modes:

- `none`: `storedCounts [0,0,0,0]`, `blockCounts [0,0,0]`, internal
  `SR 0.0 / PS 0.3333`;
- `host`: `storedCounts [1,1,1,1]`, `blockCounts [0,0,1]`, internal
  `SR 0.0 / PS 0.3333`.

Both are `scope=internal`, `official=false`, and are not memory-quality or
leaderboard scores. See
[`docs/quality/0.3.8-memoryarena/release-target-subset.md`](../../docs/quality/0.3.8-memoryarena/release-target-subset.md)
and the evidence under
`docs/quality/0.3.8-memoryarena/release-target-subset*/`.

The full 20-paper Phys run takes hours. To validate the scoring path without
faking anything, `scripts/subset-eval.mjs` runs a bounded subset through the
**official** dataset, task loop, environment, and scoring code:

```bash
export UNIGATE_CLIENT_KEY=...        # or ~/.config/unigate/client-key.txt
export MEMORYARENA_PYTHON=/path/to/memoryarena-venv/bin/python

node bench/memoryarena/scripts/subset-eval.mjs \
  --repo /path/to/MemoryArena \
  --base-url <internal-endpoint> \
  --judge-base-url <internal-endpoint> \
  --model <internal-model> \
  --judge-model <internal-model> \
  --max-papers 1 \
  --max-subtasks 3 \
  --paper-timeout 1800 \
  --timeout-ms 2400000 \
  --request-timeout 180 \
  --request-retries 2
```

What it does and does not do:

- loads the official `ZexueHe/memoryarena` config/split and slices paper and
  subtask indices; `--max-papers`, `--max-subtasks`, `--paper <index|name>`,
  `--task <paper:subtask>`, `--subtasks <i,j,...>`,
  `--task-manifest <path>`, `--paper-timeout`, and `--timeout-ms` bound the run;
  explicit task/subtask selectors accept arbitrary indices, not only a prefix.
  Node validates and forwards `--task`/`--subtasks` to Python; unknown flags,
  missing values and malformed selectors are rejected rather than ignored;
- can run the pre-registered 71-task primary set
  (`docs/quality/0.3.9-memoryarena/full-valid-manifest.json`: 71 `valid` tasks,
  9 `valid_shared_context` kept separate, 6 `invalid` excluded) without merging
  buckets or reading answers. This set is not described as self-contained: 18
  tasks use their non-empty local background and 53 use the official
  paper-shared fallback under `0.3.9-paper-context-v1`; missing fallback context
  fails closed. The policy and per-task `contextSource`/`backgroundIndex`
  evidence are identical for Mebular, none-control and BM25;
- requires explicit `--release-version 0.3.9` for real full-valid runs (after
  publication), rejects a missing or 0.3.8 pin, and allows plan-only to omit it;
- supports `--plan-only --task-manifest <path>`, which validates the manifest
  against the committed audit and prints the plan **without** credentials, an
  official judge, an official repo, a task run or a score. Direct Python manifest
  runs perform the same audit/count/context/forbidden-field validation, including
  exact paper names, duplicate rejection, frozen-count drift and 71 distinct
  resolved tasks. All arms record manifest plus committed-audit SHA-256 in
  plan/runtime evidence;
- calls the official `run_math.run_task_with_memory_and_env` once per selected
  paper and then, **only if every planned paper completed with exactly one
  official result line per selected subtask**, calls official
  `env_systems/formal_reasoning_env/eval.py:eval_and_print_result`. Any error,
  timeout, skip, missing paper or result-line mismatch fails the whole run and
  no eval summary is exposed. Direct Python invalidates old run evidence and
  clears all stale summaries/results under the method-output directory before
  validation, including unplanned papers; early failures write a fresh failed
  manifest. Plan-only performs no output cleanup;
- **never** computes SR/PS or writes `result.jsonl` itself. The only score in
  evidence is the verbatim `all_results.json` produced by official `eval.py`;
- records the exact subset (paper names/indices and subtask indices), the
  dataset config/split, the models, and `scope: "internal"` / `official: false`;
  the committed evidence also carries a `provenance.json` with the Mebular and
  official repo commits, dataset revision, request timeout/retries and
  reasoning-effort labels;
- is internal-only. `--scope official` is rejected because no official judge is
  available in this environment;
- writes `subset-eval.json`, `subset-manifest.json`, the sanitized
  `phys_subset.json`, `subset-eval.log`, `env-server.log`, the official
  `results/<memory>/<paper>/result.jsonl`, and the official
  `results/<memory>/all_results.json` under
  `docs/quality/0.3.8-memoryarena/internal-model/subset-eval/`.

The committed `phys_subset.json` is a sanitized **record**, not a directly
runnable file: its adapter port and output paths belonged to that run. To
reproduce, use `official/phys_mebular.example.json` with the command above,
which rewrites the adapter URL and output paths. The committed
`provenance.json` records the Mebular commit, official repo commit, dataset
revision, request timeout/retries and reasoning-effort labels without touching
the generated score files.

### internal model compatibility patch

`official/internal_compat.patch` is applied by the driver to the official checkout
(idempotently; the applied state and SHA-256 are recorded in evidence). It only
touches request transport:

- `agent/math.py` — `reasoning_effort=none`, `message.content=None`, malformed /
  missing tool-call fields, client timeout and retry count;
- `env/env_systems/formal_reasoning_env/llm_backend.py` — the same
  `reasoning_effort` / `content=None` / timeout handling for the judge backend.

It does **not** touch `run_math.py`, `eval.py`, `math_env.py`, the judge prompt,
or any scoring formula. A test asserts the patch cannot list those files.

### Internal baseline controls

Two baseline arms are separate from Mebular, MCP and immersive-runtime:

- `none-control` (`memory_system_name=none`) is a **Mebular custom no-memory
  control**, not a pre-existing official baseline. Initialization succeeds,
  adds create no retrievable state, and `wrap_user_prompt(x)` returns exactly
  `x` with no `<memory_context>` wrapper or history effect. Its evidence says
  `isOfficialBaseline: false` and `semantics: bare-agent-no-memory`.
- `bm25-official-rag` (`memory_system_name=bm25`) uses the pinned official
  `memory/server.py` mapping to `RAGMemorySystem(retrieval_method="bm25")` in
  `memory/memory_systems/rag.py`. A minimal HTTP/lifecycle wrapper verifies the
  official commit and source hashes, imports that class, and passes no
  `max_tokens` or `top_k` overrides (`2048` and `3` remain the official defaults).
  Chunking, tokenization, ranking and prompt templates stay upstream and
  unmodified. Its evidence says `officialSource: true` and `wrapper: minimal`.

Select them with `--baseline <label>` or `--memory-arm <label>`; the default
`mcp` arm and its plan-only output are unchanged. Real baseline runs use
arm-specific default evidence directories and reject foreign-arm evidence.
`official memory/client.py` is hash-verified before either baseline smoke or
`run_math`. Both remain `scope=internal`, `official=false`, and no result is an
official baseline score. See
`docs/quality/0.3.9-memoryarena/baseline-controls.md` for source pins, exact
hashes, no-judge smoke commands and limitations.

## Evidence and smoke commands

```bash
# Synthetic three-endpoint smoke; starts the real runtime and writes raw
# HTTP + MCP evidence under docs/quality/0.3.8-memoryarena/synthetic-smoke/
node bench/memoryarena/scripts/synthetic-smoke.mjs

# Official client contract + full Phys attempt. Missing PyPI packages / model
# credentials produce a precise `blocked` artifact, never a fake score.
node bench/memoryarena/scripts/official-phys-smoke.mjs --repo /path/to/MemoryArena

# Released-package runtime bridge smoke: installs exact 0.3.8, starts the
# installed serve + sidecar, and exercises health/initialize/add/wrap.
node bench/memoryarena/scripts/release-bridge-smoke.mjs --release-version 0.3.8
```

Root aliases: `npm run bench:memoryarena`, `npm run bench:memoryarena:official`,
`npm run bench:memoryarena:internal`, `npm run bench:memoryarena:subset`.

Artifacts:

- `synthetic-smoke/summary.json` — checks and result
- `synthetic-smoke/adapter-artifacts/requests.jsonl` — raw request/response and
  the real MCP tool calls used for each HTTP request
- `synthetic-smoke/adapter-artifacts/runtime-startup.json` — child PID, protocol
  version, runtime status, isolation flags
- `release-bridge/summary.json` — installed-release smoke status
  (`scope: internal`, `official: false`) with release version, package versions
  and lockfile hash
- `release-bridge/adapter-artifacts/runtime-startup.json` — installed release
  metadata plus serve/sidecar discovery; never tokens or local paths
- `release-target-subset/` — internal `candidate-mode none` release-target subset
  evidence, including the official `all_results.json`
- `release-target-subset-host/` — internal `candidate-mode host` release-target
  subset evidence, including the official `all_results.json`
- `official-phys-smoke/official-phys-smoke.json` — official client contract and
  full-Phys status
- `official-phys-smoke/adapter-artifacts/requests.jsonl` — evidence from the
  official client run
- `internal-model/internal-phys-smoke.json` — internal/unofficial run status and
  key-free scope labels
- `internal-model/adapter-artifacts/requests.jsonl` — evidence from the internal
  client run (never official evidence)
- `internal-model/subset-eval/subset-eval.json` — bounded internal subset status,
  subset ids, patch SHA, and the official score read from `all_results.json`
- `internal-model/subset-eval/subset-manifest.json` — exact paper/subtask subset
- `internal-model/subset-eval/provenance.json` — Mebular/official repo commits,
  dataset revision, request timeout/retries and reasoning-effort labels
- `internal-model/subset-eval/results/mebular/<paper>/result.jsonl` — official
  task-loop output (unmodified)
- `internal-model/subset-eval/results/mebular/all_results.json` — official
  `eval.py` output; the only source of SR/PS

## How "blocked" is decided

The runner reports `blocked` only when the full Phys path cannot run. It checks,
without substituting another judge:

- official MemoryArena repository and commit are present;
- Python satisfies the official formal-reasoning environment (>= 3.10);
- required Python modules exist (`fastapi`, `uvicorn`, `datasets`, `openai`,
  `pydantic`, `tiktoken`, `rank_bm25`, `aiohttp`, `dotenv`, `numpy`, `requests`);
- credentials are present for the task agent **and** the judge. In official
  scope this means `OPENAI_API_KEY` for the official judge; in internal scope
  it means `MEMORYARENA_AGENT_API_KEY` / `MEMORYARENA_JUDGE_API_KEY` or a shared
  `OPENAI_API_KEY`.

If any check fails, the evidence file records `status: "blocked"` and the exact
blockers. No score is produced, and no internal/internal model judge is used as a
substitute for the official judge. If all prerequisites exist, the script
starts the official environment server and runs `run_math.py` against the
provided `phys_mebular.json`; only the harness output is reported, labeled by
scope.

## Deterministic error mapping

| Condition | HTTP | Stable code |
|---|---|---|
| malformed/invalid body | 400 | `invalid_request` |
| unsupported `memory_system_name` | 400 | `unsupported_memory_system` |
| user not initialized | 404 | `user_not_initialized` |
| same user, different system | 400 | `memory_system_mismatch` |
| runtime missing / exited | 503 | `runtime_unavailable` |
| runtime not built | 503 | `runtime_not_built` |
| runtime call timed out | 504 | `runtime_timeout` |
| Mebular input error | 400 | `runtime_invalid_input` |
| Mebular not-found | 404 | `runtime_not_found` |
| Mebular conflict | 409 | `runtime_conflict` |
| other runtime failure | 500 | `runtime_error` |
| unknown route / wrong method | 404 / 405 | `not_found` / `method_not_allowed` |

## Known limitations

- The full 20-paper official Phys run is **not** executed here. The official
  Python 3.11 virtualenv and internal internal model credentials are present, so the
  bounded subset path (1 paper × 3 subtasks) runs end-to-end through official
  `eval.py`; see `docs/quality/0.3.8-memoryarena/internal-model/subset-eval/`.
  Those numbers are internal (`official: false`), not an official score.
- The internal baseline controls have only synthetic official-`MemoryClient`
  smoke evidence in this prep. No baseline task set, official judge or official
  score has been run. `officialSource: true` on `bm25-official-rag` describes the
  retrieval implementation only, not the score or evaluation scope.
- `wrap_user_prompt` uses Mebular's real lexical `memory_query` plus a bounded
  substring-term fallback. It does not invent a second index or call an LLM.
- The adapter serializes a run into one runtime child. Per-user isolation is by
  namespace, not by separate process; this keeps the full benchmark from
  spawning hundreds of runtimes.
- internal model or any internal judge is absent from the product path and can only run
  with `MEMORYARENA_SCOPE=internal`. It is never labeled an official score.

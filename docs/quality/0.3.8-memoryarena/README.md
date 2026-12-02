# 0.3.8 MemoryArena adapter evidence

Base: `81a9eb4` (`fix(console): label legacy traces and clarify daemon status (#355)`).
Adapter: `bench/memoryarena/`.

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

## Official Phys full run: blocked, no score

The full official Phys path was not run. The runner recorded these blockers:

- `python_too_old`: found Python 3.9.6; official formal-reasoning env targets 3.10.
- `python_modules_missing`: `aiohttp`, `datasets`, `dotenv`, `fastapi`, `openai`,
  `pydantic`, `rank_bm25`, `tiktoken`, `uvicorn`.
- `model_credentials_missing`: no `OPENAI_API_KEY` for the task agent and the
  official judge.

No score was synthesized, and no internal/MiMo judge was substituted.

## What the adapter uses

Only existing public Mebular runtime capabilities:

- `memory_status` — initialize/health verification
- `memory_write` — episode per MemoryArena `add`
- `memory_query` / `memory_search` — bounded lexical retrieval for
  `wrap_user_prompt`

No core sync/task/ACL code was changed. No vector index is enabled, so no
vector can enter the event log.

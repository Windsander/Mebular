# MemoryArena internal baseline controls (0.3.9 prep)

Status: **implemented and synthetic-client-smoke tested; benchmark tasks not run**

- Scope: `internal`
- Official evaluation: `false`
- Primary task selection: **71-task primary set with pre-registered paper-context
  fallback** (`full-valid-manifest.json`: 18 task-local and 53 paper-shared)

These arms are separate from `mcp`, `immersive-runtime` and every other Mebular
arm. They are controls for future internal comparisons, **not official scores**.
No official judge was used and no benchmark task, agent generation or score was
run for this prep.

Both controls use the same `0.3.9-paper-context-v1` task tuples as Mebular:
prefer a non-empty local background, otherwise use the official paper-shared
background, and fail closed if none exists. In particular, `none-control`
removes retrievable memory, **not** official paper context. A real full-valid
run for any arm requires explicit `--release-version 0.3.9`; missing or 0.3.8
pins fail before task startup. All papers must complete with exact result-line
counts before any eval summary is exposed.

## 1. Advisor-fixed arm names and semantics

| Public arm label | Official config name | Source and semantics |
|---|---|---|
| `none-control` | `none` | Mebular custom bare-agent no-memory control; `isOfficialBaseline: false`, `semantics: bare-agent-no-memory`, `officialSource: false` |
| `bm25-official-rag` | `bm25` | Pinned official RAG implementation behind a minimal lifecycle/HTTP wrapper; `officialSource: true`, `wrapper: minimal` |

Use `--baseline <label>` or `--memory-arm <label>`. The existing default remains
`mcp`; `--arm immersive-runtime` and candidate-mode behavior are unchanged.
`--memory-system` is retained only as a consistency check and cannot contradict
the selected arm. Real baseline runs default to separate directories under
`docs/quality/0.3.9-memoryarena/baseline-runs/<arm>/`; an explicit evidence
directory that already belongs to another arm is rejected before repository or
model startup. Legacy Mebular evidence paths and plan-only output are unchanged.

Baseline evidence marks `taskManifest.selected: true` only when the frozen
manifest actually drives task selection. A legacy bounded run instead records
`taskManifest.selected: false` and keeps the 71-task hash under
`referenceTaskManifest`, so reference provenance cannot be mistaken for the set
that ran.

Both arms still use the official `memory/client.py` / `run_math` interface when
a real subset run is requested. The wrapper does not replace the official task
loop, environment, judge or scoring code.

## 2. `none-control`: custom no-memory control

`none-control` is deliberately **not** described as a pre-existing official
MemoryArena baseline. It has initialization state only:

- `initialize` succeeds for `memory_system_name=none`;
- `add` reports zero stored records and creates no retrievable state;
- `wrap_user_prompt(x)` returns `x` byte-for-byte unchanged;
- no `<memory_context>` envelope or `User:` prefix is added;
- prior adds and history cannot affect later prompts.

This is not `long_context`, an empty-memory RAG prompt, or Mebular candidate mode
`none`. Those are different semantics.

## 3. `bm25-official-rag`: pinned upstream implementation

The wrapper preserves the official path and mapping:

```text
memory/server.py
  -> RAGMemorySystem(retrieval_method="bm25")
  -> memory/memory_systems/rag.py
```

It imports the official class directly to avoid importing unrelated optional
memory systems. It does not copy or alter chunking, tokenization, ranking,
`top_k`, `max_tokens` or prompt templates. The constructor call passes only
`retrieval_method="bm25"`; `max_tokens` and `top_k` therefore use the upstream
defaults.

| Pin | Value |
|---|---|
| Official repository | `https://github.com/ZexueHe/MemoryArena.git` |
| Commit | `6cd9de14b71915e39ac742a20dc33785e14b6aab` |
| `memory/server.py` SHA-256 | `9afd21b346ba4b70f1f6a504260f2e4cd4707d918a9040f95e2c31fd00e97211` |
| `memory/memory_systems/rag.py` SHA-256 | `241c89a951ebd56d585b9e8ea3ccd261100f61da872a5472ebad415d4f3913f5` |
| `memory/client.py` SHA-256 | `9efc1c037c9b94d4b17e5d69c4ed80bd5ad7c7f982688b56903b7e0116d62bff` |
| `retrieval_method` | `bm25` |
| `max_tokens` | `2048` (official default used) |
| `top_k` | `3` (official default used) |

The wrapper fails closed on a commit or source-hash mismatch, including the
official `memory/client.py` used for transport. The smoke verifies the client
before importing it; real baseline runs verify it before `run_math` starts. The
wrapper's own exact SHA-256 and the statement that the pinned memory server, RAG
and client files are unchanged are recorded in each smoke artifact, in plan-only
baseline evidence, and in `bench/memoryarena/BENCHMARK_LOCK.json`.

## 4. Bounded no-judge smoke evidence

The smoke uses the official `MemoryClient`, two synthetic adds and two prompt
requests. It runs zero dataset tasks and starts no agent or judge.

- [`baseline-smoke/none-control.json`](./baseline-smoke/none-control.json)
- [`baseline-smoke/bm25-official-rag.json`](./baseline-smoke/bm25-official-rag.json)

Both artifacts contain `scope=internal`, `official=false`, the arm label,
implementation/source hashes, parameters, dataset and task-manifest hashes,
dependency versions, and `credentialsIncluded: false`.

Smoke dependency versions:

| Dependency | Version |
|---|---|
| Python | `3.11.16` |
| `requests` | `2.34.2` |
| `tiktoken` | `0.14.0` |
| `rank-bm25` | `0.2.2` |

Reproduce with an isolated Python environment containing only the client/RAG
dependencies and a checkout at the pinned official commit:

```bash
PYTHON=/path/to/memoryarena-baseline-venv/bin/python
OFFICIAL=/path/to/MemoryArena

$PYTHON bench/memoryarena/official/baseline_smoke.py \
  --repo "$OFFICIAL" \
  --baseline none \
  --output docs/quality/0.3.9-memoryarena/baseline-smoke/none-control.json

$PYTHON bench/memoryarena/official/baseline_smoke.py \
  --repo "$OFFICIAL" \
  --baseline bm25 \
  --output docs/quality/0.3.9-memoryarena/baseline-smoke/bm25-official-rag.json
```

Credential-free manifest planning also works for either label:

```bash
node bench/memoryarena/scripts/subset-eval.mjs \
  --plan-only \
  --baseline none-control \
  --task-manifest docs/quality/0.3.9-memoryarena/full-valid-manifest.json

node bench/memoryarena/scripts/subset-eval.mjs \
  --plan-only \
  --memory-arm bm25-official-rag \
  --task-manifest docs/quality/0.3.9-memoryarena/full-valid-manifest.json
```

## 5. Limitations and next step

- The full benchmark and the 71-task primary set were **not** run.
- The smoke is not a task evaluation and produces no SR/PS or other score.
- No official judge or official evaluation endpoint was used.
- `officialSource: true` identifies only the upstream BM25 implementation. It
  does not make this internal control, any future internal-judge result, or the
  wrapper an official baseline score.
- Runtime dependency versions must be captured again for every real run; the
  table above describes the committed synthetic smoke environment.
- Next step: with an approved internal model/judge configuration, run a bounded
  task smoke for each arm into separate evidence directories, verify the raw
  `run_math` path and evidence hygiene, and only then consider the pre-registered
  71-task primary set. Do not publish the results as official scores.

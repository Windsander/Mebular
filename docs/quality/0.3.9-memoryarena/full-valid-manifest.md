# MemoryArena Phys 71-task primary manifest with paper context (0.3.9 prep)

Status: **pre-registered, not yet run; waiting for the 0.3.9 release**
Scope: `ZexueHe/memoryarena` / `formal_reasoning_phys` / `test`
Artifact: [`full-valid-manifest.json`](./full-valid-manifest.json)
Source audit: [`../0.3.8.1-memoryarena/audit.json`](../0.3.8.1-memoryarena/audit.json)

This manifest expands the frozen 3-subtask minimal set into the **71-task
primary set**: every task that the read-only validity audit classifies as
`valid`. The historical `full-valid-manifest` filename, schema identifier and
`0.3.9-full-valid-v1` rule version are retained. The primary set is not called
“self-contained”: 53 selected tasks have an empty task-local background and
require the pre-registered official paper-context fallback below.

This is a measurement-selection and context-provenance artifact only. No
dataset file is changed, no `\label` or background text is invented, and no
model, judge or score is run to build it.

## 1. Selection rule fixed before any score

| Bucket | Rule | Count |
|---|---|---:|
| `primary_valid` | every task whose audit classification is `valid` | 71 |
| `valid_shared_context` | every task whose audit classification is `valid_shared_context`; kept separate and **never** merged into the primary set | 9 |
| `invalid_or_excluded` | every task whose audit classification is `invalid`; never used as a success set | 6 |
| Total | all audit tasks | 86 |

Ordering is ascending `paper_index`, then ascending `subtask`. The 71 primary
tasks form **19 planned papers**; paper 17 (`2004.01171`) has no primary task.
The dataset-level paper count remains 20.

| Metric | Count |
|---|---:|
| Papers in dataset | 20 |
| Tasks in dataset | 86 |
| `valid` / primary | 71 |
| `valid_shared_context` | 9 |
| `invalid` | 6 |

Forbidden selection inputs, before and after any run: answers, expected scores,
model performance, and post-hoc difficulty. The manifest contains no answer,
score, gold, reference-solution or expected-score field. Both Node and Python
validation fail closed if one appears.

## 2. Pre-registered context policy `0.3.9-paper-context-v1`

For every selected task, in every memory arm:

1. Use `backgrounds[subtask]` when that task-local background is non-empty.
2. Otherwise use the paper's first official non-empty shared background. In the
   pinned audit this is `backgrounds[0]` for every paper.
3. If an empty task-local background has no official non-empty shared fallback,
   **fail closed before running that task**. No exclusion is hidden in the
   runner and no replacement context is synthesized.
4. Resolve and verify the same policy for `mcp`, `immersive-runtime`,
   `none-control`, and `bm25-official-rag`. The no-memory control therefore
   receives the same official task prompt context; its no-memory semantics do
   not mean an empty paper background.

The committed audit fixes the expected provenance:

| Selected primary context | Count |
|---|---:|
| `task-local` | 18 |
| `paper-shared` | 53 |
| Total | 71 |

Each `primary_valid` entry records `contextSource` and `backgroundIndex`. Each
paper summary records the official `shared_background_subtasks` and its
local/shared primary counts. Node plan-only output and Python runtime evidence
carry per-paper `sharedBackgroundIndex`, `contextSources`, and
`contextSourceCounts`, plus the same per-task fields. On a real full-valid run,
Python compares the official dataset's resolved provenance with the manifest
and refuses to run on any mismatch.

This policy changes only the background argument placed into the official task
tuple. It does not rewrite the dataset, questions, answers, official task loop,
memory-arm semantics, judge, or scoring code.

The separate `valid_shared_context` bucket is unchanged: those 9 tasks have
unresolved task-local `\eqref` references and are not promoted merely because a
shared background exists.

## 3. Dataset and audit pins

| Field | Value |
|---|---|
| Dataset | `ZexueHe/memoryarena` |
| Config | `formal_reasoning_phys` |
| Split | `test` |
| Revision | `da1a37c8b19280e18627ca01cf368195a5e1d92e` |
| `data.jsonl` sha256 | `580862006af2ff2bfc8c5d2d2b9a60bf33a46cbb64f27d60a2bfe039aec61cf6` |
| Audit sha256 | `fa0d4ff37b6b18972a44c5095ce1fc8b4d12d092797343ec26f7531799e5b58f` |

If the revision, split or sha256 changes, this manifest is void until a new
audit and manifest are produced. Direct `subset_eval.py --task-manifest` now
runs the same full audit/count/context/forbidden-field validation as Node; a
schema-only check is not sufficient. Every row must match the audit's ordered
`paper_index`, `paper_name`, and `subtask`; duplicate or renamed rows are
rejected. Runtime planning separately requires exactly 71 distinct resolved
rows, preventing dictionary/deduplication collapse. The frozen 20/86/71/9/6,
18/53, and 19-paper invariants are enforced inside both validators, so changing
an audit and its matching manifest together still fails closed. Plan and
real-run evidence record both manifest SHA-256 and committed audit SHA-256 for
every arm, including Mebular.

## 4. Exact release pin and publication gate

A real run using this manifest requires an explicit:

```text
--release-version 0.3.9
```

Missing pins, the former `0.3.8` default, ranges and other versions fail closed
before task startup in both Node and Python. Plan-only may omit the pin.
`MEMORYARENA_RELEASE_VERSION=0.3.9` is an explicit equivalent for Node, but the
CLI flag is preferred for reproducibility.

The required value is **0.3.9 after publication**. The required
`@mebular/core`, `@mebular/mcp`, and `@mebular/memory-runtime` 0.3.9 packages
are not published at the time of this prep, so a real full-valid run remains
blocked even with the correct pin. `BENCHMARK_LOCK.json.productVersion` stays
`0.3.8` until that release exists; `requiredReleaseVersion` separately records
the future run requirement.

## 5. All-or-nothing completion and score availability

A run completes only when:

- every planned paper has a result entry;
- every paper has `status == "completed"`; and
- every paper's non-empty official `resultLines` count equals its selected
  subtask count.

Any error, timeout, skip, missing paper, missing result file, or line-count
mismatch marks the run failed. The driver does **not** call official eval, does
not attach `all_results.json`, and removes a stale summary from the configured
output location. Node independently checks the same invariant and withholds
the eval summary from its evidence on an incomplete run. There is no usable
score from a partial run.

Before any real-run validation can return, direct Python invalidates the prior
run manifest and removes every `all_results.json` and `result.jsonl*` beneath
the selected method-output directory, including unplanned and excluded papers.
Early config/release/manifest/planning failures write a fresh failed manifest
with no eval summary. This prevents official eval's whole-directory scan from
reusing stale results. Plan-only remains read-only and performs no cleanup.

When all papers are complete, the only eval summary is still the verbatim
output of official `eval.py`; this prep does not implement an official judge or
turn an internal result into an official score.

## 6. Planner and CLI support

`subset_plan.py` accepts explicit `paper:subtask` pairs, explicit subtask lists,
and the legacy prefix mode. `subset_eval.py` and `scripts/subset-eval.mjs`
support `--task`, `--subtasks`, and `--task-manifest`. Node validates and
forwards task selectors to Python instead of dropping them. Unknown flags,
missing values, malformed indices, and ambiguous `--task` + `--subtasks`
combinations are rejected. A full-valid manifest cannot be combined with
`--task`, `--subtasks`, or `--paper`, because its primary set must run exactly.

Plan-only validation needs no model credentials, official judge, official repo,
task run or score:

```bash
node bench/memoryarena/scripts/subset-eval.mjs \
  --plan-only \
  --task-manifest docs/quality/0.3.9-memoryarena/full-valid-manifest.json
```

After 0.3.9 is published and an approved internal model/judge is available, a
real run remains explicit and is still `scope=internal`, `official=false`:

```bash
node bench/memoryarena/scripts/subset-eval.mjs \
  --repo /path/to/MemoryArena \
  --task-manifest docs/quality/0.3.9-memoryarena/full-valid-manifest.json \
  --release-version 0.3.9 \
  --base-url <internal-endpoint> \
  --model <internal-model> \
  --evidence-dir docs/quality/0.3.9-memoryarena/full-valid-subset
```

## 7. Rebuild and validate offline

```bash
python3 bench/memoryarena/official/full_valid_manifest.py \
  --audit docs/quality/0.3.8.1-memoryarena/audit.json \
  --out docs/quality/0.3.9-memoryarena/full-valid-manifest.json \
  --expected-audit-sha256 fa0d4ff37b6b18972a44c5095ce1fc8b4d12d092797343ec26f7531799e5b58f

python3 bench/memoryarena/official/full_valid_manifest.py \
  --validate \
  --manifest docs/quality/0.3.9-memoryarena/full-valid-manifest.json \
  --audit docs/quality/0.3.8.1-memoryarena/audit.json
```

The committed `BENCHMARK_LOCK.json` hashes the manifest and all benchmark code
that selects, resolves context, runs and validates it.

## 8. What this does not do

- It does not merge the 9 shared-reference tasks or repair the 6 invalid tasks.
- It does not run the full benchmark, implement an official judge, or claim an
  official score.
- It does not change release-target runtime semantics or product code.
- It does not update `productVersion` to an unpublished release.

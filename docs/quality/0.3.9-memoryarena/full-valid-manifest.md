# MemoryArena Phys 71-task self-contained subset manifest (0.3.9 prep)

Status: **pre-registered, not yet run**
Scope: `ZexueHe/memoryarena` / `formal_reasoning_phys` / `test`
Artifact: [`full-valid-manifest.json`](./full-valid-manifest.json)
Source audit: [`../0.3.8.1-memoryarena/audit.json`](../0.3.8.1-memoryarena/audit.json)

This manifest expands the frozen 3-subtask minimal set into the **71-task
self-contained subset**: every task that the read-only validity audit classifies
as `valid`. The historical `full-valid-manifest` filename and schema identifier
are retained for compatibility. This is a measurement-selection artifact only:
no dataset file is changed, no `\label` is invented, and no model, judge or score
is run to build it.

## 1. Rule fixed before any score

| Bucket | Rule | Count |
|---|---|---:|
| `primary_valid` | every task whose audit classification is `valid` | 71 |
| `valid_shared_context` | every task whose audit classification is `valid_shared_context`; kept separate and **never** merged into the primary set | 9 |
| `invalid_or_excluded` | every task whose audit classification is `invalid`; never used as a success set | 6 |
| Total | all audit tasks | 86 |

Ordering is ascending `paper_index`, then ascending `subtask`. The counters must
equal the audit summary exactly:

| Metric | Count |
|---|---:|
| Papers | 20 |
| Tasks | 86 |
| `valid` | 71 |
| `valid_shared_context` | 9 |
| `invalid` | 6 |

Forbidden selection inputs, before and after any run: answers, expected scores,
model performance, and post-hoc difficulty. The manifest contains no answer,
score, gold, reference-solution or expected-score field. Validation fails closed
if one appears.

## 2. Dataset pin

| Field | Value |
|---|---|
| Dataset | `ZexueHe/memoryarena` |
| Config | `formal_reasoning_phys` |
| Split | `test` |
| Revision | `da1a37c8b19280e18627ca01cf368195a5e1d92e` |
| `data.jsonl` sha256 | `580862006af2ff2bfc8c5d2d2b9a60bf33a46cbb64f27d60a2bfe039aec61cf6` |
| Audit sha256 | `fa0d4ff37b6b18972a44c5095ce1fc8b4d12d092797343ec26f7531799e5b58f` |

If the revision, split or sha256 changes, this manifest is void until a new
audit and a new manifest are produced.

## 3. Excluded invalid tasks

| Paper | Index | Subtask | Missing label(s) |
|---|---:|---:|---|
| `0000.0001` | 0 | 0 | `eq:norm` |
| `2404.07704` | 5 | 2 | `eq:frechet-exp` |
| `0011047` | 12 | 2 | `eq:airy_form_pre` |
| `2004.01171` | 17 | 0, 2, 3 | `eq:Vprime_model` |

`0000.0001` subtask 0 remains the canonical exclusion: `eq:norm` has no
`\label` anywhere in the paper. The primary set for that paper is `1, 2`.

`2004.01171` has no primary task at all: every subtask is either invalid or
`valid_shared_context`. It therefore contributes no paper to the 71-task plan.

## 4. Shared-context policy and limitation

`valid_shared_context` tasks are not self-contained for a single-task prompt:
some `\eqref` target is absent from the task's own background + question and is
defined only in the paper's shared background or another subtask's question.

They are listed separately in the manifest and are **not** part of
`primary_valid`. A run that wants them must opt in with an explicit, separately
documented rule; the planner's manifest mode never promotes them silently.
This means the primary set is deliberately smaller and cleaner than "all 86
tasks", and it is not a claim about the full dataset's difficulty.

Empty per-subtask backgrounds remain dataset design, not a failure. The audit
and manifest record them without inventing context.

## 5. Planner support

`bench/memoryarena/official/subset_plan.py` now accepts:

- `task_selectors`: explicit `paper:subtask` pairs (arbitrary indices);
- `subtask_indices`: an explicit list for every selected paper, or a mapping of
  paper selector to indices;
- the legacy prefix mode (`range(max_subtasks)`), unchanged for backward
  compatibility.

`subset_eval.py` exposes `--task`, `--subtasks` and `--task-manifest`.
`scripts/subset-eval.mjs` exposes `--task-manifest` and `--plan-only`.

Plan-only validation needs no model credentials, no official judge and no
official repository, and it never runs a task or a score:

```bash
node bench/memoryarena/scripts/subset-eval.mjs \
  --plan-only \
  --task-manifest docs/quality/0.3.9-memoryarena/full-valid-manifest.json
```

A real run remains explicit and is still `scope=internal`, `official=false`:

```bash
node bench/memoryarena/scripts/subset-eval.mjs \
  --repo /path/to/MemoryArena \
  --task-manifest docs/quality/0.3.9-memoryarena/full-valid-manifest.json \
  --evidence-dir docs/quality/0.3.9-memoryarena/full-valid-subset
```

## 6. Rebuild and validate offline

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

The committed `BENCHMARK_LOCK.json` hashes both the manifest and the code that
selects from it.

## 7. What this does not do

- The `none-control` and `bm25-official-rag` arms live outside this selection
  artifact and are documented in [`baseline-controls.md`](./baseline-controls.md);
  they are internal controls, not official baseline scores.
- It does not implement or substitute the official judge.
- It does not run the full benchmark or claim any score.
- It does not change release-target runtime semantics or product code.
- It does not repair invalid tasks; it excludes them.

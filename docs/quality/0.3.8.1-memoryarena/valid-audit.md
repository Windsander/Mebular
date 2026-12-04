# MemoryArena Phys task validity audit (0.3.8.1 / WP4)

Status: **complete, not blocked**
Scope: `ZexueHe/memoryarena` / `formal_reasoning_phys` / `test`
Artifacts: [`audit.json`](./audit.json), [`minimal-manifest.json`](./minimal-manifest.json)

This audit is read-only. It does not modify the official dataset, does not add
`eq:norm`, does not read answers, and does not run a model, judge, or benchmark.
Its only product is evidence + a pre-registered, frozen minimal subset for the
0.3.8.1 full-capability run.

> **Superseding 0.3.9 prep note:** the pre-registered
> [`0.3.9-full-valid-v1`](../0.3.9-memoryarena/full-valid-manifest.md) rule
> extends this audit's original minimal-selection rule from one eligible paper
> to every audit-`valid` task (71 tasks), while preserving the separate
> `valid_shared_context` (9) and invalid/excluded (6) buckets. It is an
> extension fixed before any 0.3.9 run, not an after-the-fact selection based on
> answers, difficulty, model behavior or scores. It also adds the mandatory
> `0.3.9-paper-context-v1` execution policy: retain a non-empty task-local
> background, otherwise reuse the paper's official non-empty shared background,
> and fail closed if none exists. The old `minimal-manifest.json` remains frozen
> and intact; the historical “0.3.9+ may only use the minimal manifest” text in
> section 8 is superseded only by this explicitly documented extension.

## 1. Dataset pin

| Field | Value |
|---|---|
| Dataset | `ZexueHe/memoryarena` |
| Config | `formal_reasoning_phys` |
| Split | `test` |
| Revision | `da1a37c8b19280e18627ca01cf368195a5e1d92e` |
| `data.jsonl` sha256 | `580862006af2ff2bfc8c5d2d2b9a60bf33a46cbb64f27d60a2bfe039aec61cf6` |
| Papers | 20 |
| Tasks | 86 |

Reproduce the download (standard library only, hash-checked):

```bash
python3 bench/memoryarena/official/fetch_phys_data.py \
  --out "$TMPDIR/memoryarena-phys/data.jsonl"
```

## 2. Audit method

For every task `i`:

- `task_text = backgrounds[i] + "\n" + questions[i]`.
- `refs` = every `\eqref{...}` target in `task_text` (first-seen order, de-duplicated).
- `labels` = every `\label{...}` target in `task_text`.
- `missing_refs` = refs not defined by a label in the task's own text.
- `missing_refs_paper_backgrounds` = refs not defined anywhere in the union of
  **all backgrounds of the paper** (the “merge every background” check).
- `missing_refs_paper_text` = refs not defined in any background **or question**
  of the paper (a true dead reference).
- `background_empty` = the task's own background is empty.

Classification:

| Class | Meaning |
|---|---|
| `valid` | Every `\eqref` target is defined in the task's own background + question. |
| `valid_shared_context` | Some target is absent from the task-local text, but every target is defined somewhere else in the same paper (shared background or another subtask's question). Not self-contained for a single-task prompt; not used by the minimal set. |
| `invalid` | At least one target is absent from the whole paper. |

Empty backgrounds are **recorded, not auto-failed**. In this split every paper
carries exactly one non-empty background at subtask 0 and leaves subtasks 1..N
empty. That is dataset design: the paper-level background is the shared context.
The audit never treats `background_empty == true` as invalid by itself, and it
never invents context that is not in the dataset.

Answers are deliberately excluded from the method. `audit.json` also records
`method.ignores = ["answers"]`; there is no code path that reads them.

## 3. Counts

| Metric | Count |
|---|---:|
| Papers | 20 |
| Tasks | 86 |
| `valid` | 71 |
| `valid_shared_context` | 9 |
| `invalid` | 6 |
| Tasks with at least one `\eqref` | 18 |
| Tasks with empty own background | 66 |
| Papers with at least one invalid task | 4 |

## 4. Invalid tasks (hard missing)

| Paper | Index | Subtask | Missing label(s) | Note |
|---|---:|---:|---|---|
| `0000.0001` | 0 | 0 | `eq:norm` | Referenced by the question; no `\label{eq:norm}` anywhere in the paper. |
| `2404.07704` | 5 | 2 | `eq:frechet-exp` | Also absent from all backgrounds; no label anywhere in the paper. |
| `0011047` | 12 | 2 | `eq:airy_form_pre` | No label anywhere in the paper. |
| `2004.01171` | 17 | 0, 2, 3 | `eq:Vprime_model` | No label anywhere in the paper. |

`0000.0001` is the canonical case: the string `eq:norm` occurs exactly once in
the whole paper, inside `\eqref{eq:norm}`, and there are zero occurrences of
`\label{eq:norm}`. It is invalid and **must not be used as a success set** in
0.3.9 or any later run.

## 5. Labels missing after merging every background

These labels are absent from the union of all paper backgrounds. They are
listed separately because some are later defined in another subtask's question,
so they are not all “dead” references:

| Label | Paper | Resolution |
|---|---|---|
| `eq:norm` | `0000.0001` | Nowhere → invalid. |
| `eq:frechet-exp` | `2404.07704` | Nowhere → invalid. |
| `eq:exp-reduce` | `2404.07704` | Defined in subtask 0's question → shared context. |
| `eq:airy_form_pre` | `0011047` | Nowhere → invalid. |
| `eq:Vprime_model` | `2004.01171` | Nowhere → invalid. |
| `eq:Mpoly_form` | `2004.01171` | Defined in subtask 0's question; the paper is invalid for other reasons. |
| `eq:JDE` | `2010.06947` | Defined in subtask 1's question → shared context. |

The 9 `valid_shared_context` tasks are listed in
`audit.json → summary.shared_context_task_list`; they are not silently folded
into `valid`.

## 6. Pre-registered minimal set (frozen before any run)

Rule (`rule_version = 0.3.8.1-wp4-v1`), fixed before seeing any score:

1. Walk papers in dataset index order.
2. Require at least 3 subtasks.
3. Require each of the first 3 subtasks to have no unresolved `\eqref` target in
   its own background + question (`classification == valid`).
4. Require the paper to have a non-empty shared background as context; an empty
   per-subtask background is dataset design and is not by itself a failure.
5. Select the **first** paper that satisfies all conditions and take its first
   3 subtasks. If none matches, report `blocked` and select nothing.

Forbidden selection inputs: answers, expected scores, model performance, or
post-hoc difficulty.

Result:

| Field | Value |
|---|---|
| Status | `selected` |
| Paper | `2507.7811` (dataset index 1) |
| Subtasks | `0, 1, 2` |
| Paper task count | 12 |
| Shared background | subtask 0, 5993 characters |
| Selected task refs | `[]`, `[]`, `[]` |

Why not `0000.0001`: it has 3 subtasks, but subtask 0 references
`\eqref{eq:norm}`, which is not defined anywhere in the paper. It fails step 3
before any selection based on content or score could occur. `2507.7811` is the
first eligible paper.

Context sufficiency is assessed at the paper level because the split stores one
shared paper background at subtask 0 and deliberately leaves later per-task
backgrounds empty. Requiring a non-empty background on every subtask would block
all 20 papers and contradict the dataset's own design. The audit instead
requires that the shared background exists and that the pre-registered subtasks
have no unresolved references.

The selected paper's shared background defines the quantities used by
subtasks 1 and 2 (`r`, `\Theta^a`, `\mathbf{b}^a`, `\vdm`, `\vartheta`), and
none of the three pre-registered subtasks contains an `\eqref`, so the minimal
set has no unresolved references. Subtasks 1 and 2 have empty per-task
backgrounds, which is the split's design, not missing context.

`minimal-manifest.json` records the paper/index, subtask ids, dataset revision
and sha256, the frozen rule, the audit sha256
(`fa0d4ff37b6b18972a44c5095ce1fc8b4d12d092797343ec26f7531799e5b58f`), and the
explicit `known_invalid` entries.

## 7. Why this is not “patching answers”

- No dataset file is changed; the audit only reads `paper_name`, `questions`, and
  `backgrounds`.
- `eq:norm` is not added, and no `\label` is injected into any task.
- Answers are never read, so no task is selected because it looks easy or likely
  to score well.
- The invalid list is evidence, not a repair list. A future dataset revision may
  fix a reference; that requires a new audit and a new manifest.

## 8. Rule for 0.3.9+

0.3.9 and later full-capability runs may only use the frozen
`minimal-manifest.json` from this directory. Do not re-select papers by score,
by model behaviour, or by “what looks interesting” after a run. Do not use
`0000.0001` as a success set. If the dataset revision, split, or sha256 changes,
the manifest is void until a new audit is produced.

## 9. Reproduce the audit

```bash
python3 bench/memoryarena/official/fetch_phys_data.py --out "$TMPDIR/memoryarena-phys/data.jsonl"

python3 bench/memoryarena/official/valid_audit.py \
  --data "$TMPDIR/memoryarena-phys/data.jsonl" \
  --out-audit docs/quality/0.3.8.1-memoryarena/audit.json \
  --out-manifest docs/quality/0.3.8.1-memoryarena/minimal-manifest.json \
  --expected-sha256 580862006af2ff2bfc8c5d2d2b9a60bf33a46cbb64f27d60a2bfe039aec61cf6
```

The command is deterministic for a fixed input (no timestamps, stable JSON
ordering) and the manifest's `audit.sha256` matches the committed
`audit.json`.

# 0.3.8 post-release DeepSeek diagnostic

**Status:** completed post-release diagnostic, **not** an official score and **not** a
Mebular memory-quality score.

This run repeats the bounded 0.3.8 subset with a different task agent while keeping
the judge fixed:

| Role | Configuration |
|---|---|
| Scope | `internal` (`official: false`) |
| Agent | `deepseek-flash` (DeepSeek V4.1 Flash) |
| Judge | `xiaomi/mimo-v2.6-flash` (same judge as the 0.3.8 MiMo run) |
| Paper | `0000.0001` |
| Subtasks | `0, 1, 2` |
| Scoring | official `eval.py` -> `results/mebular/all_results.json` |
| Result | **SR 0.0 / PS 0.0**, 3/3 answers judged incorrect |

The run is evidence for the scoring path and the failure mode, not a leaderboard
result. It does not replace the published 0.3.8 MiMo evidence.

## Observation

All three DeepSeek answers recover the same `c_2, c_3` coefficients as the ground
truth, but the normalization constant `c_0` is wrong in every case:

| Subtask | Answer `c_0` | Ground-truth `c_0` |
|---|---:|---:|
| 0 | `-16/3` | `-16` |
| 1 | `-448/3` | `64/5` |
| 2 | `752/3` | `2704/55` |

Subtask 0 has no retrieved memory. It still chooses the `M(0,0)=0` normalization.
Subtasks 1 and 2 retrieve the prior episode, which also used `M(0,0)=0`. The task
prompt exposes locality constraints but not a normalization condition, so the model
has to guess `c_0`; the retrieved memory reinforces one particular guess.

This is the same pattern as the 0.3.8 MiMo run: the models get the locality-fixed
coefficients right and the normalization-dependent constant wrong. The 0.0 is
therefore dominated by an under-specified normalization, not by retrieval failure
or by the agent's inability to compute the subtraction. It must not be presented as
evidence that Mebular memory is poor or that DeepSeek is better/worse at memory.

### Dataset audit

A preliminary audit of the official `formal_reasoning_phys` test split found:

- 20 papers / 86 tasks in this config.
- 66/86 tasks have an empty `backgrounds` entry; later tasks in a paper rely on
  the memory path to carry the paper context.
- 15 tasks reference at least one `\eqref` label that is not defined in their own
  background + question.
- Even if every background in a paper is treated as available context, 7 tasks
  still reference undefined labels. `0000.0001` task 0 references `eq:norm`, which
  is defined nowhere in the paper row.

This is a data-integrity issue, not a Mebular retrieval result. Do not add the
missing normalization or the ground-truth `c_0` locally for scoring; either fix the
dataset upstream or exclude such tasks under a pre-registered validity audit.

## Limitations

- One paper / three subtasks only.
- Internal MiMo judge; no official judge credentials.
- No `none` / `bm25` baseline.
- No full Phys run.
- Token usage is not recorded by the official harness. A cost estimate for this
  bounded run is about USD 0.03-0.20 at DeepSeek Flash pricing; the exact billed
  amount needs the provider's usage records.
- This diagnostic is not part of the v0.3.8 release evidence and does not change
  the published tag or npm artifacts.

## Reproduction shape

The run used the internal-only subset driver with the official MemoryArena repo,
official task loop, and official `eval.py`:

```text
MEMORYARENA_SCOPE=internal
MEMORYARENA_AGENT_BASE_URL=https://api.deepseek.com/v1
MEMORYARENA_AGENT_MODEL=deepseek-flash
MEMORYARENA_JUDGE_BASE_URL=<UniGate OpenAI-compatible endpoint>
MEMORYARENA_JUDGE_MODEL=xiaomi/mimo-v2.6-flash
node bench/memoryarena/scripts/subset-eval.mjs \
  --scope internal \
  --paper 0000.0001 \
  --max-papers 1 \
  --max-subtasks 3
```

Evidence files:

- [`subset-eval/subset-eval.json`](subset-eval/subset-eval.json) — run configuration,
  checks and official eval summary.
- [`subset-eval/results/mebular/all_results.json`](subset-eval/results/mebular/all_results.json)
  — the verbatim official score summary.
- [`subset-eval/results/mebular/0000.0001/result.jsonl`](subset-eval/results/mebular/0000.0001/result.jsonl)
  — the three raw task results.
- [`provenance.json`](provenance.json) — dataset revision, commits and scope notes.

**Do not treat this directory as an official result or as a full benchmark.**

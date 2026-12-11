# W1-B4 frozen protocol — internal MemoryArena quality evaluation

Status: **frozen before execution**. This directory is the pre-registered B4 protocol.
It is internal and non-official. It is not a quality gate, an official MemoryArena result,
a leaderboard entry, a 300/10k scale claim, or a default-on change.

Frozen files:

```text
protocol.json  sha256 d4462f6ee4eef7d19a1076ca4644649b2078924b49812f4facf42adafe983088
```

The hash is filled in after the freeze commit; see `FREEZE-MANIFEST.json` in the evidence root.

## Why this task set

B2 and B3 used generated access-code facts. They are wiring/structural controls, not
memory-effect evidence. The correction to B4 explicitly excludes synthetic items and requires a
real, pre-existing, human-authored/real-world task set with a real fixed judge.

The only such set available in this repo is the existing internal MemoryArena
`formal_reasoning_phys` 71-task full-valid set:

- official repo `ZexueHe/MemoryArena` at `6cd9de14b71915e39ac742a20dc33785e14b6aab`;
- dataset `ZexueHe/memoryarena` / `formal_reasoning_phys` / `test`, revision
  `da1a37c8b19280e18627ca01cf368195a5e1d92e`, SHA-256
  `580862006af2ff2bfc8c5d2d2b9a60bf33a46cbb64f27d60a2bfe039aec61cf6`;
- pre-registered 71 primary valid tasks / 19 papers from
  `docs/quality/0.3.9-memoryarena/full-valid-manifest.json`, SHA-256
  `5227fb7ede537019ed4ba9448be3159f946ef222bb0f46524c07bdf36986c87e`.

No B4 tasks, prompts, access codes or expected answers are generated. B2/B3 items are not
reused. The 71-task manifest is the existing internal set; it was used for the 0.3.9
none/host/bm25 transport and memory runs, so it is **not a fresh unseen holdout**. It was not
used to select or tune the candidate-gate thresholds. That limitation is stated in every result.

## Judge

The official MemoryArena leaderboard judge and credentials are **not** available. The run uses
the same internal judge as the 0.3.9 internal MemoryArena runs: `deepseek-flash` at
`https://api.deepseek.com/v1`, through the official `run_math.py` task loop, official env server
and official `eval.py` scoring path. Judge temperature is 1; the judge prompt and scoring code
are unchanged. The agent and judge are the same model family; that is a limitation, not an
official result. No official score is claimed.

## Runtime

The published `@mebular/*@0.3.9` packages do **not** contain the W1 candidate quality gate. B4
therefore uses the local W1 0.3.9 build from the `feat/0.4-read-governance` worktree (product
commit `7688a581`, dist hashes in `protocol.json`), with the B3 core loader. This is the exact
runtime used by B2/B3 and the only runtime that contains the gate. It is **not a published
release**, and no official/default-on claim is made.

The benchmark harness is the existing MemoryArena subset harness on
`bench/b4-local-gate` at `5c6a4289` (base `78809cbc`). The only harness changes are:

1. accept a local W1 release target and a sidecar config for this B4 test;
2. record the local-runtime source and the gate config;
3. record context warnings/fragment counts;
4. omit the credential token-file path from evidence.

The official task loop, env server, `eval.py`, judge prompt, dataset and 71-task manifest are
unchanged. The internal model compatibility patch is the same transport-only patch
(`42f19286…`) and does not touch `run_math.py`, `eval.py` or scoring.

The MemoryArena harness is an agent loop, not the OpenCode 2.4.6 host. The original B4 note
asked for the OpenCode host; the correction allows the existing internal MemoryArena suite and
the only real pre-existing set available is this harness. The OpenCode-host B3 harness contains
only synthetic items, which the correction excludes. This deviation is explicit, not hidden.

## Arms

| Arm | Candidate quality gate | Everything else |
|---|---|---|
| `baseline-auto` | `enabled=false`, shipped defaults | same local W1 runtime, host-mode adapter, agent, judge, dataset, 71 tasks |
| `candidate-auto` | `enabled=true`, `minFinal=0.5`, `minConfidence=0`, `graphOnlyMinFinal=0.55` | identical to baseline-auto |

Only `enabled` flips. The thresholds are the documented shipped defaults from
`docs/design/0.4.0-memory-score-contract.md` section 8.1; they were not selected from B4 or B3
outcomes. No B2b threshold tuning and no post-hoc threshold change.

`none` is not rerun. The existing 0.3.9 full-valid none arm is cited only as historical context,
not as a paired B4 arm. `explicit` is not needed to interpret the gate effect and is not run.

## Run

- 71 tasks / 19 papers per arm, one run per task, no task repeats, no task retries.
- Transport request retries: 2. Request timeout 180 s, paper timeout 7200 s, total timeout
  21,600,000 ms.
- Same agent (`deepseek-flash`, temperature 0, max steps 10), same judge (`deepseek-flash`,
  temperature 1), same manifest, same context policy, same evidence checks.
- Baseline first, then candidate. Each arm uses a run-scoped temp home and a fresh sidecar;
  the next arm waits for the previous sidecar to release the default port.
- No prompt tuning, no seeding, no synthetic facts, no expected-ID lookup.

## Scoring and signal rule

Primary: official `all_results.json` `overall_average_passrate`, plus per-task `is_correct` from
the official `result.jsonl` files.

Paired statistic: candidate passrate − baseline passrate on the same 71 tasks. Exact two-sided
McNemar on discordant task outcomes.

Signal rule (frozen): an **internal directional signal** only if exact McNemar two-sided
`p < 0.05` and the passrate delta is non-zero; direction is the sign of the delta. Otherwise
report **no signal**. Secondary metrics (`avg_progress_score`, memory length, context blocks,
gate warnings) are descriptive and are not used to declare a signal.

No quality/official/300/10k/default-on claim. A positive or negative result is internal only.

## Evidence

```text
docs/quality/0.4.0-intervention/evidence/w1b4-memoryarena-2026-12-09/
  baseline-auto/...
  candidate-auto/...
  provenance.json
  analysis.json
  analysis.md
  SHA256SUMS
```

Each arm contains the official result files, `all_results.json` when completed, run/subset
manifests, logs, runtime artifacts and gate/context counts. The evidence hygiene check must pass;
no API key, token file or absolute local path is committed. Each arm removes its temp root; the
production Mebular store is checked before/after and must be unchanged. Live 0.3.7 is untouched.

## Exact replay

Use the frozen `run-b4.sh` in this directory. It reads the DeepSeek key from the host credential
store at run time, never prints it, and passes it only through the environment. The script
constructs the local release target and the two sidecar configs, runs baseline then candidate,
and leaves the evidence in the paths above. The exact commands and hashes are also recorded in
`provenance.json`.

## Boundary

```text
B4: internal MemoryArena 71-task quality evaluation only
official / leaderboard / 300 / 10k / defaultOn: not claimed
synthetic B4 tasks / generated codes / B2-B3 fixtures: not used
live app/runtime 0.3.7: unchanged
product merge/push: none
```

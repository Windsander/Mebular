# W1-B3 frozen protocol — four-arm structural validation

Status: **frozen before execution**. This directory is the pre-registered B3 protocol and harness.
It is internal and non-official. It is not a quality gate, benchmark, official result, 300/10k
scale claim, or default-on change.

Frozen files:

```text
protocol.json  sha256 6c86e7136a3e9e731ab921ae377ffea04e26bae59fe8d4771824c5aa4a473d0d
tasks.json     sha256 49eceb6d35f20c42f8b61e3178cfbce1096946652929a7637b2481b92e771650
```

## Question

On a new 12-task held-out set in the isolated W1 0.3.9 runtime and isolated OpenCode 2.4.6 host,
do the four arms (`none`, `baseline-auto`, `candidate-auto`, `explicit`) execute as structurally
defined, and what are their per-arm answer correctness, invalid-run, injection and retrieval
counts?

This is **structural validation only**. There is no quality threshold, no benefit claim, and no
comparison against a B2 or B2b threshold.

## Arms

| Arm | Auto recall | Candidate quality gate | Explicit memory tools | Everything else |
|---|---|---|---|---|
| `none` | off | off | none | no plugin, no MCP server, all host tools off, session deny-all |
| `baseline-auto` | on | off (shipped default) | none | plugin recall only; ingest/checkpoints/outcomes/self/checkpoint/other-agents off; no MCP; all host tools off |
| `candidate-auto` | on | on (`minFinal=0.5`, `minConfidence=0`, `graphOnlyMinFinal=0.55`) | none | identical to baseline-auto |
| `explicit` | off | off | `mebular_memory_query`, `mebular_memory_search` only | no plugin; MCP remote `/mcp`; all other host tools off |

The candidate arm flips only `enabled=true`. The thresholds are the documented shipped defaults
from `docs/design/0.4.0-memory-score-contract.md` section 8.1; they were not selected from B3
outcomes. The live app/runtime remains 0.3.7 and is not touched.

The `explicit` arm restricts the **host-visible and permitted** MCP tool surface to the two read
tools. The daemon MCP surface itself normally exposes the full memory/task tool set; this run does
not claim the MCP surface is read-only.

## Tasks

Exactly 12 tasks, frozen in `tasks.json`:

- 6 positive facts with unique generated access codes (`Alderfen`, `Brackenmere`, `Coppervale`,
  `Dunhollow`, `Emberwick`, `Feldspar`).
- 6 negative/control questions with no matching seeded fact (`Grayling`, `Heathermoor`,
  `Ivorydale`, `Junipercross`, `Kingsfold`, `Lanternwick`).
- No B2 task, project or code is reused.
- One fixed natural-language prompt per task, identical across all four arms; no prompt tuning
  after this freeze.
- Task order is interleaved: T01 positive, T02 negative, ... T12 negative.

The same six facts are seeded into every arm's isolated store, including `none`. The `none` arm
therefore proves the host cannot see memory that exists; the seeding is test scaffolding and is not
model access.

## Judge

Deterministic exact-match/normalized-answer judge, no model judge and no expected-ID lookup. The
final assistant message text is normalized (trim, unwrap one code fence, strip surrounding
backticks/quotes/emphasis, uppercase, strip one trailing period, collapse whitespace) and must
exactly equal the expected access code for positives or `NO_FACT` for negatives.

## Run and isolation

- Model: `deepseek/deepseek-flash`, default variant, on all four arms.
- Runtime: same W1 0.3.9 build and dist hashes on all four arms; separate isolated `MEBULAR_HOME`.
- Host: OpenCode 2.4.6, isolated `HOME`/`XDG`/`OPENCODE_CONFIG`, no unrelated MCP servers.
- Order: all four stacks start first; for each task in `tasks.json` order run `none`, then
  `baseline-auto`, then `candidate-auto`, then `explicit`.
- One run per arm per task. No repeats and no retries. Nondeterminism is acknowledged, not
  sampled; no post-hoc repeat is allowed.
- One prompt and one assistant turn per task, 180 s wait timeout.
- Auto/none arms: any tool part in the session DB or assistant content makes the run invalid.
  Explicit: only the two allowed MCP read tools are valid; any shell/curl/other retrieval makes
  the run invalid and is reported.
- `none` and `explicit` must show zero automatic `/context` requests. `baseline-auto` and
  `candidate-auto` must show a 200 `/context` response for each task.

## Preflight

A preflight with one synthetic non-task fact per arm checks plumbing only: `none` zero context and
zero tool parts; auto arms real injection; `explicit` MCP connected and read tools called. The
preflight is not counted and its roots are wiped and prepared again before the frozen run.

## Evidence

Raw evidence goes to:

```text
docs/quality/0.4.0-intervention/evidence/w1b3-four-arm-2026-12-09/
```

The runner records per-task raw API responses, final answers, all assistant tool parts and DB tool
rows, proxy `/context` entries, runtime traces, configs, effective configs, MCP status, seed and
cleanup responses, store inventories before/after runs, logs, a deterministic judge result, and
`SHA256SUMS`. Preflight evidence goes to
`docs/quality/0.4.0-intervention/evidence/w1b3-preflight-2026-12-09/` and is not counted.

## Boundary

```text
B3: internal four-arm structural validation only
quality / official / benchmark / 300 / 10k / defaultOn: not claimed
live app/runtime 0.3.7: unchanged
product merge/push: none
```

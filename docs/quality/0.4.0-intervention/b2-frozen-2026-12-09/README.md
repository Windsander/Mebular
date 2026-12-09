# W1-B2 frozen protocol — baseline-auto vs candidate-auto

Status: **frozen before execution**. This directory is the pre-registered B2 protocol and harness.
It is internal and non-official. It is not a quality gate, benchmark, official result, 300/10k
scale claim, or default-on change.

Frozen files:

```text
protocol.json  sha256 8f0569e2970710e3813bb9c72e686a432d6671a5219884bf4a61df6fe3c42b9d
tasks.json     sha256 c7c11862145747341a3f5749568976123d6e9e82ef309e1a35640d0cb0d19875
```

## Question

On 12 frozen controlled tasks in the isolated W1 0.3.9 runtime and isolated OpenCode 2.4.6 host,
does the opt-in candidate quality gate change paired answer correctness versus the default
gate-off baseline?

## Arms

| Arm | Candidate quality gate | Everything else |
|---|---|---|
| `baseline-auto` | `enabled=false`, shipped defaults | recall on; ingest/checkpoints/outcomes off; no MCP servers; all tools off |
| `candidate-auto` | `enabled=true`, `minFinal=0.5`, `minConfidence=0`, `graphOnlyMinFinal=0.55` | identical to baseline-auto |

The candidate arm flips only `enabled=true`. The thresholds are the documented shipped defaults
from `docs/design/0.4.0-memory-score-contract.md` section 8.1; they were not selected from B2
outcomes. The live app/runtime remains 0.3.7 and is not touched.

## Tasks

Exactly 12 tasks, frozen in `tasks.json`:

- 6 positive facts with unique generated access codes (`Northwind`, `Larkspur`, `Quartzite`,
  `Foxglove`, `Tinderbox`, `Wildrose`).
- 6 negative/control questions with no matching seeded fact (`Silverpine`, `Kestrel`, `Halcyon`,
  `Ironwood`, `Meridian`, `Cobalt`).
- One fixed natural-language prompt per task; the same template for positive and negative tasks
  with only the project name changed. No prompt tuning after this freeze.
- Task order is interleaved: T01 positive, T02 negative, ... T12 negative.

## Judge and pre-registered threshold

Deterministic exact-match/normalized-answer judge, no model judge and no expected-ID lookup.
The final assistant text is normalized (trim, unwrap one code fence, strip surrounding
backticks/quotes/emphasis, uppercase, strip one trailing period, collapse whitespace) and must
exactly equal the expected access code for positives or `NO_FACT` for negatives.

A benefit claim requires **all** of:

1. `candidate correct - baseline correct >= 3` of 12;
2. `candidate positive correct >= baseline positive correct` (no positive regression);
3. `candidate negative correct > baseline negative correct`;
4. zero invalid runs in either arm.

If the threshold is not met, report `no-signal` or `negative`. If met, report only an internal
directional signal, not a quality/official/default-on claim.

## Preflight isolation note

A first synthetic preflight exposed that the build agent could still call platform tools
(`opencode_list_mcp_resources`, `automation_list`). That preflight was marked invalid and was not
counted. The final test config adds `agent.tools["*"] = false`, `agent.permission["*"] = "deny"`,
and a session-level deny-all permission ruleset. A later preflight on both arms recorded zero tool
parts and a real `/context` injection. One synthetic candidate preflight answer was a text-only
pseudo tool-call string; it executed nothing and was not a tool retrieval, so the run was not
invalid, only incorrect. This note documents the isolation hardening before any B2 task.

## Run

- Model: `deepseek/deepseek-flash`, default variant, same on both arms.
- Runtime: same W1 0.3.9 build and dist hashes on both arms; separate isolated `MEBULAR_HOME`.
- Host: OpenCode 2.4.6, isolated `HOME`/`XDG`/`OPENCODE_CONFIG`, no MCP servers, all tools off.
- Order: interleaved per task, baseline then candidate, in `tasks.json` order.
- One paired run per task. No repeats and no retries. Nondeterminism is acknowledged, not
  sampled; no post-hoc repeat is allowed.
- One prompt and one assistant turn per task, 180 s wait timeout.
- Auto-arm isolation: any tool part in the session DB or assistant content makes the run
  invalid; a model retrieval via a tool is reported, never silently counted.

## Evidence

Raw evidence goes to:

```text
docs/quality/0.4.0-intervention/evidence/w1b2-paired-2026-12-09/
```

The runner records per-task raw API responses, proxy `/context` entries, runtime traces, configs,
effective gate config, seed/cleanup responses, logs, a deterministic judge result, and
`SHA256SUMS`. The preflight (if run) uses synthetic non-task data and is not counted.

## Boundary

```text
B2: internal paired controlled run only
quality / official / benchmark / 300 / 10k / defaultOn: not claimed
live app/runtime 0.3.7: unchanged
product merge/push: none
```

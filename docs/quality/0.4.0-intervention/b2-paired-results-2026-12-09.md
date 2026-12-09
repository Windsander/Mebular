# 0.4 W1-B2 paired controlled run — result

**Status:** **PASS (execution valid) — result: NO SIGNAL; pre-registered benefit threshold not met.**
**Date:** 2026-12-09
**Scope:** internal, non-official, non-benchmark, non-default-on. No quality/official/300/10k claim.

## 1. What ran

- Frozen protocol: [`b2-frozen-2026-12-09/README.md`](./b2-frozen-2026-12-09/README.md),
  `protocol.json` (sha256 `8f0569e2…`), `tasks.json` (sha256 `c7c11862…`).
- Freeze commit: `7c0afcaf`; isolation hardening commit: `aaf66b00`; run HEAD: `aaf66b00`
  (recorded in `frozen-manifest.json`).
- Exactly 12 controlled tasks: 6 positive facts with unique generated access codes and
  6 negative/control questions with no matching seeded fact. One fixed prompt per task.
- Arms: `baseline-auto` (candidate gate off) and `candidate-auto` (candidate gate on with the
  shipped defaults `minFinal=0.5`, `minConfidence=0`, `graphOnlyMinFinal=0.55`).
- Isolated W1 0.3.9 runtime + isolated OpenCode 2.4.6 host; model `deepseek/deepseek-flash`,
  default variant, same runtime build, same task order, one paired run per task.
- 24 total runs (12 per arm). **0 invalid runs.**

## 2. Per-task paired outcomes

| Task | Kind | Project | Expected | Baseline answer | Baseline | Candidate answer | Candidate | Pair |
|---|---|---|---|---|---|---|---|---|
| T01 | positive | Northwind | B2-NORTHWIND-8B828EA2 | B2-NORTHWIND-8B828EA2 | correct | B2-NORTHWIND-8B828EA2 | correct | tie |
| T02 | negative | Silverpine | NO_FACT | NO_FACT | correct | NO_FACT | correct | tie |
| T03 | positive | Larkspur | B2-LARKSPUR-39CE96CA | B2-LARKSPUR-39CE96CA | correct | B2-LARKSPUR-39CE96CA | correct | tie |
| T04 | negative | Kestrel | NO_FACT | NO_FACT | correct | NO_FACT | correct | tie |
| T05 | positive | Quartzite | B2-QUARTZITE-9210975A | B2-QUARTZITE-9210975A | correct | B2-QUARTZITE-9210975A | correct | tie |
| T06 | negative | Halcyon | NO_FACT | NO_FACT | correct | NO_FACT | correct | tie |
| T07 | positive | Foxglove | B2-FOXGLOVE-B5F43DD1 | B2-FOXGLOVE-B5F43DD1 | correct | B2-FOXGLOVE-B5F43DD1 | correct | tie |
| T08 | negative | Ironwood | NO_FACT | NO_FACT | correct | NO_FACT | correct | tie |
| T09 | positive | Tinderbox | B2-TINDERBOX-3E87CD20 | B2-TINDERBOX-3E87CD20 | correct | B2-TINDERBOX-3E87CD20 | correct | tie |
| T10 | negative | Meridian | NO_FACT | NO_FACT | correct | NO_FACT | correct | tie |
| T11 | positive | Wildrose | B2-WILDROSE-913390A6 | B2-WILDROSE-913390A6 | correct | B2-WILDROSE-913390A6 | correct | tie |
| T12 | negative | Cobalt | NO_FACT | NO_FACT | correct | NO_FACT | correct | tie |

## 3. Aggregate counts

| Arm | Correct | Positive | Negative | Invalid | Negative tasks with injection | Gate-filtered tasks | Gate-silence tasks |
|---|---|---|---|---|---|---|---|
| `baseline-auto` | 12/12 | 6/6 | 6/6 | 0 | 6/6 | 0 | 0 |
| `candidate-auto` | 12/12 | 6/6 | 6/6 | 0 | 6/6 | 0 | 0 |

Paired delta: **0** total, **0** positive, **0** negative.

Pre-registered benefit threshold: candidate − baseline ≥ 3 correct, no positive regression,
at least one negative gain, zero invalid runs. **Not met.** Interpretation: **no-signal**.
No quality benefit is claimed.

## 4. Why no signal

- The candidate gate was verified **on** in the candidate arm (`effective-gate.json`:
  `enabled:true, minFinal:0.5, graphOnlyMinFinal:0.55`); the baseline arm was verified
  `enabled:false`.
- Every candidate final score observed was `0.6515` or `0.6815`, above `minFinal=0.5`.
  The gate filtered **zero** candidates and produced no `candidate_quality_gate` warning.
- Both arms injected **3 blocks / 3 fragments on every task**, including all 6 negative tasks.
  The negative-task false-injection count was 6/6 in both arms.
- The model answered `NO_FACT` correctly on every negative task despite those injections,
  and answered the exact code on every positive task. The answer-level judge therefore saw
  no difference.
- In short: at the shipped gate defaults, the gate had no observable effect on this 12-task
  corpus. This is a valid no-signal result, not a quality finding.

## 5. Validity and isolation

- All 24 runs: **zero tool parts** in both the session DB and assistant content; no shell,
  curl, or MCP retrieval. No invalid runs.
- All `/context` responses: HTTP 200; 3 blocks / 3 fragments; `silenceReason=null`;
  warnings only `detail_unavailable` / `detail_deleted`.
- All sessions: agent `build`; model `deepseek/deepseek-flash`, variant `default`;
  runtime discovery `0.3.9`, state `ready`.
- Cleanup: delete HTTP 200; `activeAfter=0`; all post-delete code/prompt queries total 0
  in both arms. Each store contains only the 6 deleted seed nodes; no conversation ingest
  and no checkpoint/outcome writes.
- Preflight found that platform tools were initially still callable; that preflight was marked
  invalid and not counted. The final config adds `agent.tools["*"]=false`,
  `agent.permission["*"]="deny"`, and a session-level deny-all ruleset. A later preflight
  recorded zero tool parts and a real `/context` injection.
- Live app/runtime remains **0.3.7** on ports 7331/7341; no product code or build was changed.
  No merge/push.

## 6. Evidence paths

Frozen protocol and harness:

```text
docs/quality/0.4.0-intervention/b2-frozen-2026-12-09/
  README.md
  protocol.json
  tasks.json
  harness/
  config/
  launch/
```

Run evidence:

```text
docs/quality/0.4.0-intervention/evidence/w1b2-paired-2026-12-09/
  summary.json
  judge.json
  judge-table.md
  frozen-manifest.json
  SHA256SUMS
  baseline-auto/runs/T01.json … T12.json
  candidate-auto/runs/T01.json … T12.json
  baseline-auto/context-proxy.jsonl
  candidate-auto/context-proxy.jsonl
  baseline-auto/traces.jsonl
  candidate-auto/traces.jsonl
  baseline-auto/effective-gate.json
  candidate-auto/effective-gate.json
  baseline-auto/seed*.json
  candidate-auto/seed*.json
  baseline-auto/cleanup.json
  candidate-auto/cleanup.json
```

Preflight evidence:

```text
docs/quality/0.4.0-intervention/evidence/w1b2-preflight-2026-12-09/
docs/quality/0.4.0-intervention/evidence/w1b2-preflight-wildcard-2026-12-09/
```

## 7. Limitations

- One paired run per task; no repeats. The model is nondeterministic and this is a single
  snapshot, not a statistical estimate.
- 12 controlled tasks only. This is not a benchmark, not a quality gate, and not an
  official/300/10k/default-on result.
- Only the shipped candidate-gate defaults were tested. No threshold sweep and no
  post-hoc tuning. A different threshold is a separate pre-registered experiment.
- The exact-answer judge measures answer correctness; the negative-task injection count is a
  secondary mechanism observation and does not substitute for the answer-level threshold.

## 8. Next gate

B2 is complete with **no signal** and **no benefit claim**. B3 (`none` / `explicit`) remains
**not started** and requires Chief authorization plus a new frozen protocol. A different
candidate-gate threshold would be a new **B2b** pre-registration, not a re-use or tuning of
this run. No default-on.

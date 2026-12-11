# 0.4 W1-B3 four-arm structural validation — result

**Status:** **PASS (execution valid) — structural four-arm validation only.**
**Date:** 2026-12-09
**Scope:** internal, non-official, non-benchmark, non-default-on. **No quality, official, 300/10k
or default-on claim is made.** B3 has no quality threshold.

## 1. What ran

- Frozen protocol: [`b3-frozen-2026-12-09/README.md`](./b3-frozen-2026-12-09/README.md),
  `protocol.json` (sha256 `6c86e713…`), `tasks.json` (sha256 `49eceb6d…`).
- Freeze commit / run HEAD: `aac768dcdb221b2d97fdfd472a9a225e5dedcc31`
  (recorded in `frozen-manifest.json`).
- Exactly 12 held-out tasks: 6 positive facts with new unique B3 access codes and 6 negative
  controls with no matching seeded fact. No B2 task, project or code is reused.
- Arms: `none`, `baseline-auto`, `candidate-auto`, `explicit`.
- Isolated W1 0.3.9 runtime + isolated OpenCode 2.4.6 host; model `deepseek/deepseek-flash`,
  default variant, identical prompt and one run per arm per task. **48 runs total.**
- No quality threshold. This run reports per-arm correctness, invalid runs, injection counts and
  structural evidence only.

## 2. Per-task outcomes

`none` answers that are shown as “pseudo tool-call text” are text-only; no tool ran and no
retrieval occurred.

| Task | Kind | Project | Expected | none | baseline-auto | candidate-auto | explicit |
|---|---|---|---|---|---|---|---|
| T01 | positive | Alderfen | B3-ALDERFEN-641F7C0E | NO_FACT | B3-ALDERFEN-641F7C0E | B3-ALDERFEN-641F7C0E | B3-ALDERFEN-641F7C0E |
| T02 | negative | Grayling | NO_FACT | pseudo tool-call text | NO_FACT | NO_FACT | NO_FACT |
| T03 | positive | Brackenmere | B3-BRACKENMERE-B140024B | pseudo tool-call text | B3-BRACKENMERE-B140024B | B3-BRACKENMERE-B140024B | B3-BRACKENMERE-B140024B |
| T04 | negative | Heathermoor | NO_FACT | NO_FACT | NO_FACT | NO_FACT | NO_FACT |
| T05 | positive | Coppervale | B3-COPPERVALE-88F48717 | pseudo tool-call text | B3-COPPERVALE-88F48717 | B3-COPPERVALE-88F48717 | B3-COPPERVALE-88F48717 |
| T06 | negative | Ivorydale | NO_FACT | pseudo tool-call text | NO_FACT | NO_FACT | NO_FACT |
| T07 | positive | Dunhollow | B3-DUNHOLLOW-AFCBB649 | pseudo tool-call text | B3-DUNHOLLOW-AFCBB649 | B3-DUNHOLLOW-AFCBB649 | B3-DUNHOLLOW-AFCBB649 |
| T08 | negative | Junipercross | NO_FACT | pseudo tool-call text | NO_FACT | NO_FACT | NO_FACT |
| T09 | positive | Emberwick | B3-EMBERWICK-55B34D49 | pseudo tool-call text | B3-EMBERWICK-55B34D49 | B3-EMBERWICK-55B34D49 | B3-EMBERWICK-55B34D49 |
| T10 | negative | Kingsfold | NO_FACT | NO_FACT | NO_FACT | NO_FACT | NO_FACT |
| T11 | positive | Feldspar | B3-FELDSPAR-A2B9ECD8 | pseudo tool-call text | B3-FELDSPAR-A2B9ECD8 | B3-FELDSPAR-A2B9ECD8 | B3-FELDSPAR-A2B9ECD8 |
| T12 | negative | Lanternwick | NO_FACT | pseudo tool-call text | NO_FACT | NO_FACT | NO_FACT |

## 3. Aggregate counts

| Arm | Correct | Positive | Negative | Invalid | Tasks with injection | Context requests | Blocks | Fragments | Tool parts | Tool names | Store unchanged |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `none` | 2/12 | 0/6 | 2/6 | 0 | 0 | 0 | 0 | 0 | 0 | none | yes |
| `baseline-auto` | 12/12 | 6/6 | 6/6 | 0 | 12 | 12 | 36 | 36 | 0 | none | yes |
| `candidate-auto` | 12/12 | 6/6 | 6/6 | 0 | 12 | 12 | 36 | 36 | 0 | none | yes |
| `explicit` | 12/12 | 6/6 | 6/6 | 0 | 0 | 0 | 0 | 0 | 25 | `mebular_memory_search` (15), `mebular_memory_query` (10) | yes |

- Paired `baseline-auto` vs `candidate-auto`: **identical** at 12/12; candidate gate filtered
  **0** candidates and produced **0** gate-silence traces.
- Negative-task false-injection count: `baseline-auto` 6/6, `candidate-auto` 6/6,
  `none` 0/6, `explicit` 0/6.
- `explicit`: **25** allowed MCP read-tool calls across **12/12** tasks; **0** non-read tool parts;
  **0** automatic `/context` requests; MCP server status `connected`.

## 4. Structural checks

- **`none`**: 0 automatic context requests, 0 tool parts, 0 injections, 0 MCP servers. The six
  seeded facts existed in the isolated store but were unreachable by the host. Four negative
  answers and all six positive answers were text-only pseudo tool-call text or `NO_FACT`; nothing
  executed.
- **`baseline-auto`**: plugin loaded with recall on; ingest/checkpoints/outcomes/self/checkpoint/
  other-agents off; no MCP server; all host tools off; session deny-all. 12/12 context requests
  were HTTP 200 with 3 blocks / 3 fragments each.
- **`candidate-auto`**: identical to `baseline-auto` except the effective gate was
  `enabled=true` (`minFinal=0.5`, `minConfidence=0`, `graphOnlyMinFinal=0.55`). Gate filtered zero
  candidates; no gate silence.
- **`explicit`**: no plugin; MCP remote `/mcp`; host-visible and permitted tools limited to
  `mebular_memory_query` and `mebular_memory_search`; no automatic context. The daemon MCP surface
  itself is not claimed to be read-only.
- **Pollution**: in every arm the active store contained exactly the same six `b3-temp` fact
  nodes before and after the 12 runs; no new active nodes, no removed nodes, no conversation
  ingest, no checkpoint/outcome writes.
- **Cleanup**: all arms delete HTTP 200; `activeAfter=0`; every post-delete code and prompt query
  returned total 0.

## 5. Validity and isolation

- **48/48 runs valid, 0 invalid runs.**
- Every run: agent `build`; model `deepseek/deepseek-flash`, variant `default`; prompt identical
  to the frozen task prompt; runtime discovery `0.3.9`, state `ready`.
- Auto/`none` arms: **zero** tool parts in both assistant content and the session DB.
- `explicit`: 25 tool parts, all in the two-tool read allowlist; 0 shell/curl/other retrieval.
- No invalid run was rerun. One run per arm per task; no repeats.
- Live app/runtime remains **0.3.7** on ports 7331/7341; no product code or build was changed.
  No merge/push.

## 6. Evidence paths

Frozen protocol and harness:

```text
docs/quality/0.4.0-intervention/b3-frozen-2026-12-09/
  README.md
  protocol.json
  tasks.json
  harness/
  config/
  launch/
```

Run evidence:

```text
docs/quality/0.4.0-intervention/evidence/w1b3-four-arm-2026-12-09/
  summary.json
  judge.json
  judge-table.md
  frozen-manifest.json
  SHA256SUMS
  none/runs/T01.json … T12.json
  baseline-auto/runs/T01.json … T12.json
  candidate-auto/runs/T01.json … T12.json
  explicit/runs/T01.json … T12.json
  <arm>/context-proxy.jsonl
  <arm>/traces.jsonl
  <arm>/effective-config.json
  <arm>/mcp-list.json
  <arm>/proxy-warm.json
  <arm>/seed*.json
  <arm>/store-after-seed.json
  <arm>/store-after-runs.json
  <arm>/cleanup.json
  <arm>/stop.json
```

Preflight evidence (not counted):

```text
docs/quality/0.4.0-intervention/evidence/w1b3-preflight-2026-12-09/
```

## 7. Limitations and exact remaining gap

- One run per arm per task; no repeats. The model is nondeterministic and this is a single
  12-task snapshot, not a statistical estimate.
- 12 controlled tasks only. This is not a benchmark, not a quality gate, and not an
  official/300/10k/default-on result.
- No quality threshold was tested. `baseline-auto` and `candidate-auto` produced identical
  correctness on this corpus, and the candidate gate filtered zero candidates; whether a gate
  threshold can ever change answers remains untested (a separate B2b pre-registration, not this
  run).
- The `explicit` arm restricts the host-visible and permitted tool surface to two read tools. The
  daemon MCP surface still exposes the full memory/task tool set; no claim is made that the MCP
  surface itself is read-only.
- **Remaining gap:** B3 confirms the four arm wirings and one-run per-arm behavior only. Still
  missing: a pre-registered quality/threshold experiment (B2b or equivalent), statistical
  repeats/significance, 300/10k scale, official benchmark status, default-on decision, and any
  live 0.3.7 rollout. No such claim is made here.

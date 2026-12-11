# W0-E · independent code/document review

- **Baseline:** `origin/main@ea6b3aa766deb7c8aaf63ddf673fa97229096397`
- **Review mode:** read-only static review of the four W0 documents plus source/test inspection.
- **Tests/benchmarks run:** none. No product code, branch, PR, tag or fixture was changed.

## Verdict

**PASS for the W0 factual-baseline documents; BLOCKED for W1 four-arm/benchmark execution.**

The four documents are unusually honest about what is implemented, what is only designed, and what is unverified. They do **not** claim that the four benchmark arms already ran. In particular, `true-none-benchmark.md` explicitly marks `candidate-auto` and `explicit` as not executable in the current commit.

W1 should not be treated as ready for a four-arm run until the blockers below are implemented and validated. W1 may start only as a narrower implementation/fix workstream that does not publish four-arm results.

## Verified points

- `true-none-benchmark.md` defines the four arms as `none`, `baseline-auto`, `candidate-auto`, and `explicit`; `always-inject` is correctly separated as a diagnostic.
- `none` covers `none-independent` and `none-suppressed`; M0/T0/S0 are separated, and `none-suppressed` is explicitly not S0.
- `explicit` is defined as real Agent-driven read-only `memory_query` / `memory_search` use, not as an always-speak selector. Zero calls are explicitly legal and must be reported.
- `candidate-auto` and `explicit` are marked as lacking harnesses; the document says a four-arm-executable W0-E gate is blocked. That is consistent with the repository state.
- The documents correctly state that there is no `bench/memoryarena/**`, `none-control`, `memory_context`, or official `eval.py` implementation in this commit. The current 30-query summary is internal, non-official, and is not a new result on `ea6b3aa`.
- The W0-A/B/C high-priority gaps were spot-checked against source and are materially accurate:
  - `history()` does not filter lifecycle-inactive conversation episodes and ignores `includeHistory`.
  - Repeated `archive`/`unarchive` calls can emit fresh `node_updated` events.
  - An active finite `validTo` can be extended; the guards only block reopening an already-ended fact.
  - Supersede is fact-only; episode/observation correction is not a supported supersede path.
  - Structured writes are multi-event and not cross-object transactional; supersede metadata+validTo is one update, but the edge and any new record are separate.
  - `query()` is not lexical-only; `search()` retains legacy graph expansion and does not honor the core `graphFusion` constructor mode.
  - Lexical/search records can lack relevance; capability `recordView` then omits `score`, and sidecar applies channel-prior/keyword reranking.
  - `off`/shadow are not true-none; `off` still injects selected baseline fragments.
- I found no material “looks completed but was not verified” claim in the four documents. Explicitly unverified areas are labelled as such.

## Blockers for W1 four-arm execution

1. **No true-none product mode or none-adapter harness.** No `none-independent` / `none-suppressed` implementation exists; the design is not an executable arm.
2. **`candidate-auto` has no candidate-gate configuration or arm-owned harness.** The document correctly marks it blocked.
3. **`explicit` has no harness that disables automatic `/context`, exposes only real read-only memory tools, and audits real calls/results.** The tools exist, but the arm is not executable.
4. **The 71-task internal harness and artifacts are absent from this commit.** No 71-task manifest, result rows, official eval output or score can be cited.
5. **High-priority code gaps must be resolved or explicitly excluded from W1 scope:**
   - retired conversation episode leaking through `history()` (C-01/I-21);
   - active finite `validTo` extension (C-03/I-22);
   - non-fact supersede/lineage inconsistency (C-04);
   - multi-event/non-transactional create/update/supersede (C-05/I-23–I-27);
   - query/search score and channel semantics (C-06/C-07/C-08);
   - off/shadow baseline injection (C-09).
6. **Score/provenance semantics are not safe as an experiment baseline yet.** `recordView.why` is not real provenance, and the sidecar channel-prior path can differ from core ranking.

## Must fix before W1 experiments

- Implement and validate the true-none adapter(s), including final-request zero-leak audits and state/tool audits.
- Implement `candidate-auto` arm-owned gate/score/provenance configuration and prove single-variable isolation.
- Implement the `explicit` harness: automatic context suppression, read-only tool exposure, real call/result logging, zero-call reporting, and `memory_context` rendering.
- Freeze one explicit baseline choice for `history`, `validTo`, non-fact lineage, multi-event atomicity, and query/search score semantics, or mark those features out of W1 scope.
- Add direct regression tests for the high-priority gaps before using them in W1 claims.
- Generate the 71-task artifacts from the actual harness and pin model, judge, adapter, manifest and artifact hashes.

## Can remain deferred

- Full 20-paper / 701-task / 4,850-subtask MemoryArena run.
- Official judge/leaderboard and `bm25`/`none` baselines.
- 10k-scale and 300-concurrent-client claims.
- P1c-2/A5c capped promotion, P1b-2-2 sync, P1b-2-3 provenance/source semantics, record-level MERGE and observed-time public queries.
- 300 same-domain raw-edge stress evidence may be reported as a graph-noise test, but must not be blended with 300 concurrent clients.

## Remaining unverified

- No tests, fault injection, real host, real model, official eval or benchmark were run for this review.
- Line references were spot-checked against the baseline source; the documents themselves state that their checks were static, not runtime.
- W1 readiness depends on the Chief choosing a narrower scope or closing the blockers above.

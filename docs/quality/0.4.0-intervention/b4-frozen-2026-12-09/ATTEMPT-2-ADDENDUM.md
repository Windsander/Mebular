# B4 attempt 2 — pre-registered addendum

Status: **frozen before the attempt-2 run**. This addendum is part of the B4 protocol. It changes
only the operational transport/isolation handling described below. It does **not** change the
task set, prompts, judge model, judge prompt, dataset, manifest, thresholds, scoring or signal
rule. The existing B4 protocol and `analyze-b4.mjs` remain authoritative.

## Attempt-1 facts

- `baseline-auto` attempt 1 completed 19/19 papers, 71/71 tasks, all 22 checks passed; official
  internal passrate `0.42105263157894735`, progress `0.6127192982456141`. Archived at
  `evidence/w1b4-memoryarena-2026-12-09/attempt-1/baseline-auto/`.
- `candidate-auto` attempt 1 **failed as an infrastructure abort**, not a quality result:
  driver exit 2, 14/19 papers, 57 tasks, 5 papers in error, no `all_results.json`, official eval
  withheld. The env judge raised `openai.APIConnectionError` and `/env/step` returned HTTP 500.
  Partial candidate data is discarded and is not scored.
- The candidate attempt-1 production-store check failed because the **live OpenChamber plugin**
  appended a `context_checkpoint` in namespace `task:ses_def6755c2ffePLCmuZKJ9660RV` with
  `writerId: opencode` / `threadId: ses_def6755c2ffePLCmuZKJ9660RV`. The candidate runtime used
  run id `immersive-mxg5km9z`, a run-scoped temp home, and produced no `task:ma-…` delta. Full
  attribution is in `attempt-1/README.md`.
- Attempt-1 baseline is valid on its own but is **not paired** with attempt 2.

## Decision

Rerun **both** arms fresh under the same frozen task/judge/scoring rules. This makes the pair
comparable and applies the operational hardening identically to both arms. Attempt-1 evidence is
retained only for audit.

## Operational changes (identical on both arms)

1. **Judge transport retry.** The transport-only retry loop around the official env judge LLM
   call in `env/env_systems/formal_reasoning_env/llm_backend.py` is folded into the frozen
   `bench/memoryarena/official/internal_compat.patch`
   (sha256 `a85c8d5c339b3655c3919f2a6586c2168633a172d59bb416cdb2bc9517453071`): up to 5
   attempts, 1/2/4/8 s backoff. It does not change the judge prompt, model, temperature, max
   tokens, eval.py or scoring. The harness applies this combined transport patch identically to
   both arms through the existing `ensureCompatPatch` path. The standalone readable diff
   `b4-attempt2-transport.patch`
   (sha256 `1a878cd2ed8acd46092544cd4a1daa71e31f490221817c4e5779c11e6b540b4e`) is retained for
   review; it is not applied separately.
2. **Sidecar gate config path.** Harness commit
   `97af1672fed5c576601fb4426dea5da1ed7d82f6` writes the requested sidecar config to
   `<run-home>/memory-runtime/config.json`, the path the real sidecar reads, before
   `mebular serve` starts it. The B4 preflight correction is recorded in
   `b4-preflight-correction.md` (archived under `attempt-1/`). The attempt-1 baseline gate was
   off by product default and was therefore unaffected; both attempt-2 arms use the corrected
   path. This is wiring only; no task, prompt, judge, dataset, manifest or scoring change.
3. **Production-store attribution.** The harness check
   `production Mebular store was not written by the candidate runtime` now reads the JSONL delta
   after the pre-run snapshot and fails closed only on run-namespace writes (`task:ma-…`,
   `memoryarena:…`, or a namespace containing the arm run id). A live-host `task:ses_…`
   checkpoint is recorded as `productionStoreLiveHostOnly` with its namespace/writer, not treated
   as a candidate write. This changes no task execution and no score.

Harness commit for attempt 2:
`661bd26861bde5c31eee417b926694b237b5b4e0` (base `78809cbc8fc602f829dd5649af7a0d6506b4b1ca`),
diff sha256 `9b1e4f362d988e68073c50d59201fcd70ebd8e7dc04acae62bd94d9f9bd0bb13`.
The combined compat patch is applied to the official `6cd9de14…` checkout; the task loop,
env server and `eval.py` are unchanged.

## Attempt-2 run

- Same local W1 0.3.9 build, product commit and dist hashes as `protocol.json`.
- Same existing MemoryArena `formal_reasoning_phys` 71-task / 19-paper manifest and dataset pins.
- Same agent `deepseek-flash` temperature 0; same judge `deepseek-flash` temperature 1 through the
  official judge prompt and `eval.py`.
- `baseline-auto` (gate `enabled=false`) first, then `candidate-auto` (gate `enabled=true`); fresh
  run-scoped temp home per arm; no resume, no per-task retry, no partial-run scoring.
- 71 tasks per arm, one run per task; request timeout 180 s, paper timeout 7200 s, total
  21,600,000 ms; transport request retries 2 (unchanged).
- Analysis and signal rule: exactly `analysis.json` / `analyze-b4.mjs`; exact McNemar two-sided
  p < 0.05 with non-zero passrate delta = internal directional signal; otherwise no signal.
- No official/default-on/300/10k claim. No synthetic tasks, no B2/B3 fixtures, no B2b tuning.

## Evidence

Attempt-1 archive: `evidence/w1b4-memoryarena-2026-12-09/attempt-1/`.

Attempt-2 arms: `evidence/w1b4-memoryarena-2026-12-09/baseline-auto/` and
`.../candidate-auto/`, plus `analysis.json`, `analysis.md`, `provenance.json`, `SHA256SUMS`.
The exact replay is `run-b4.sh`; it applies the transport patch to the shared official checkout
before both arms.

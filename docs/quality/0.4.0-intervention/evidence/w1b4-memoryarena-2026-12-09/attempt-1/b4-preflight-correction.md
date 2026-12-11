# B4 preflight correction — sidecar gate config path

Status: **correction applied before the candidate-auto arm started**.
Scope: B4 harness wiring only; no task, prompt, judge, dataset, manifest or scoring change.

## Finding

The B4 harness patch at `5c6a4289` accepted `MEMORYARENA_SIDECAR_CONFIG_JSON` and
wrote it into `<run-home>/config.json` (the MCP daemon config). The real memory
sidecar reads `<run-home>/memory-runtime/config.json`, so the candidate gate
would have remained at its product default (`enabled=false`) in the
`candidate-auto` arm.

This was verified with a real, isolated wiring probe against the same W1 0.3.9
runtime and the same release target:

- gate off (`enabled=false`): one matching episode produced one injected block;
- gate on with a deliberately high `minFinal=0.99` (probe only): the same
  episode produced zero blocks, `silenceReason="quality_gate"`, and warning
  `candidate_quality_gate`.

The probe proves the sidecar config path is the effective control. It is not a
B4 task and is not used as quality evidence.

## Correction

Harness commit `97af1672` writes the requested `sidecarConfig` object to
`<run-home>/memory-runtime/config.json` before `mebular serve` starts the
sidecar. The MCP config write is unchanged. For the already-running
`baseline-auto` arm the gate was off by product default, which is identical to
the corrected gate-off config; the baseline arm is therefore unaffected. The
`candidate-auto` arm uses the corrected harness and the shipped gate defaults
`minFinal=0.5`, `minConfidence=0`, `graphOnlyMinFinal=0.55`.

## Boundary

This correction does not add tasks, expected answers, synthetic items, a new
judge, a new scoring rule, or a threshold change. It only makes the
pre-registered candidate gate effective. The official MemoryArena task loop,
env server, `eval.py`, judge prompt, dataset and 71-task manifest are unchanged.

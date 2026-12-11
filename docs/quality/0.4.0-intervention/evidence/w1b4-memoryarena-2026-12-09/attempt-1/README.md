# B4 attempt 1 — archived, not used for the verdict

This directory preserves attempt-1 evidence for audit. It is **not** the B4 verdict and its
candidate data is **not** scored or used in any comparison.

## Baseline-auto attempt 1

- Status: completed; 19/19 papers, 71/71 tasks; `resultSetComplete: true`; all 22 checks passed.
- Official internal eval summary: `overall_average_passrate = 0.42105263157894735`,
  `avg_progress_score = 0.6127192982456141`.
- Production store unchanged during this arm.
- Archived at `attempt-1/baseline-auto/`.

## Candidate-auto attempt 1

- Status: **failed / infrastructure abort**, not a quality result.
- Driver exit 2; 14/19 papers completed, 57 tasks; 5 papers in error:
  `0000.0003`, `2401.09908`, `1304.1806`, `2010.06947`, `0000.0000`.
- The env judge call raised `openai.APIConnectionError` and the env server returned HTTP 500 on
  `/env/step`; no `all_results.json` was produced and official eval was withheld.
- Partial candidate data is discarded and must not be used for a score or a gate-effect claim.
- Archived at `attempt-1/candidate-auto/`.

## Production-store check attribution

The candidate arm's `production Mebular store was not written` check failed because the live
OpenChamber plugin appended a checkpoint during the arm. Verified from the store delta:

- production store grew from 426,253 to 440,341 bytes (14,088 bytes, 4 JSONL entries);
- the `putNode` entries are `context_checkpoint` nodes in namespace
  `task:ses_def6755c2ffePLCmuZKJ9660RV`;
- the final node's `metadata.provenance` has `writerId: opencode`,
  `writerType: agent`, `threadId: ses_def6755c2ffePLCmuZKJ9660RV`;
- the candidate runtime's run id was `immersive-mxg5km9z`, its home and storage path were
  run-scoped temp paths, and the delta contains no `task:ma-…` / run-namespace writes.

Attribution: the delta is a live-host plugin checkpoint for the orchestrating session, not a
candidate-runtime write. The harness's original size/mtime check cannot distinguish the two;
attempt 2 refines that check to fail closed only on run-namespace writes (declared in the
attempt-2 addendum). This attribution does not excuse the candidate arm's transport failure.

## Why attempt 1 is not the pair

Attempt 2 reruns **both** arms fresh with the same transport hardening and the same refined
isolation check, so the pair is comparable and the hardening applies identically. The attempt-1
baseline is valid on its own but is not paired with attempt 2.

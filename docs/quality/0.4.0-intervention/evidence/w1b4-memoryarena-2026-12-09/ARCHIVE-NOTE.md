# B4 evidence archive note

`SHA256SUMS` is rebuilt from **tracked files only** under this directory, with relative paths
and excluding `SHA256SUMS` itself. A clean `git archive` of the result commit therefore verifies
with `shasum -a 256 -c SHA256SUMS`.

The following local-only logs are ignored by `.gitignore` / `*.log`, are **not tracked** and are
**not hashed**:

```text
attempt-1/baseline-auto/env-server.log
attempt-1/baseline-auto/runtime-adapter.log
attempt-1/baseline-auto/subset-eval.log
attempt-1/candidate-auto/env-server.log
attempt-1/candidate-auto/runtime-adapter.log
attempt-1/candidate-auto/subset-eval.log
baseline-auto/env-server.log
baseline-auto/runtime-adapter.log
baseline-auto/subset-eval.log
candidate-auto/env-server.log
candidate-auto/runtime-adapter.log
candidate-auto/subset-eval.log
```

They may contain host authentication material and are not required for replay. All replay-critical
evidence is tracked and hashed: official `all_results.json`, per-task `result.jsonl`, subset
manifests, runtime artifacts, analysis, provenance, freeze manifest, review record and this note.

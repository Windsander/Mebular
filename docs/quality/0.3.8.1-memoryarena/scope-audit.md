# 0.3.8.1 clean scope audit

**Status:** **GO** for Chief review.
**Work package:** WP0 — 0.3.8.1 clean scope audit and rebuild.
**Execution session:** A (implementation). Chief performs final acceptance and the MR.
**Date:** 2026-12-03.
**Branch:** `openchamber/0.3.8.1-clean`.
**Baseline:** `v0.3.7` = `efed5c399a1666cb5ad7bbf66f643f65200c5678`.
**Source range:** `v0.3.7..v0.3.8` (43 commits).
**Machine-readable manifest:** [`scope-manifest.json`](scope-manifest.json).

No PR, tag, npm publish or change to the published `v0.3.8` tag was performed.

---

## 1. Why the branch was rebuilt instead of trimmed

`v0.3.8` (`b1930be`) is not a clean child of `v0.3.7`:

```
v0.3.7
  └─ main (0.4 stack: #338..#348, mobile controllers, controller-grant, join helper)
       └─ release-prep/v0.3.8
            └─ v0.3.8
```

The release-prep branch was cut from `main` after the 0.4 mobile/fleet stack, so
`v0.3.8` inherits `apps/desktop/mobile.mjs`, `packages/console/mobile.js`,
`packages/fleet/src/controller-grant.ts`, `joinWithIssuedCertificate`, mobile deskop
IPC/wizard changes and 0.4 evidence docs. Deleting those files after the fact would not
prove that the remaining 0.3.8 behavior is independent of 0.4, and the commit history
would still record the 0.4 chain.

This branch therefore starts at `v0.3.7` and cherry-picks only the commits named by the
0.3.8 release record.

Method:

```bash
git checkout -b openchamber/0.3.8.1-clean v0.3.7
git cherry-pick -x <each included commit>
```

`git diff --name-status HEAD v0.3.8` lists 98 paths. They are the 0.4 mobile/desktop/
fleet implementation, 0.4 host evidence, and 0.3.7 documentation alignment. No path in
that delta is required by the 0.3.8 release record.

---

## 2. Included commits (10)

| Candidate | Source | PR | Area | Why |
|---|---|---|---|---|
| `7d5f29d` | `e00c77d` | #354 | long-recall | Bounded topic fallback for long recall queries. |
| `2f3388b` | `ea3765e` | #356 | console | Unsupported OpenCode hosts projected as automatic memory unavailable. |
| `9eb5e84` | `81a9eb4` | #355 | console | Legacy trace labels and daemon-status clarity. |
| `721fa5f` | `c2bb763` | #363 | P0 retrieval | Lexical-first BM25F candidates, RRF fusion, failure-open reads. |
| `9ff09bb` | `af86c41` | #364 | MemoryArena adapter | Real-runtime adapter for the three-endpoint contract (bench-only). |
| `1d07aa9` | `ae5faec` | #365 | P1 retrieval | Graph-aware one-hop expansion, `asOf`, per-result provenance. |
| `24817eb` | `9fce095` | #368 | MemoryArena scope | Explicit `official` / `internal` scope, key scrubbing, fail-closed writes. |
| `749ab17` | `efa8278` | #370 / #371 | Scoring path | Bounded subset through the official dataset, task loop and `eval.py`. |
| `bd9eac1` | `bc1b764` | release prep | Release record | 0.3.8 CHANGELOG, release readiness, version SSOT. |
| `fab39e9` | `b1930be` | release prep | Release record | Packaging dry-run status. |

All 10 commits apply without requiring 0.4 code. Only `bc1b764` needed conflict
resolution, and only in documentation.

### Conflict resolution for `bc1b764`

`README.md`, `README_CN.md`, `RELEASE.md`, `ROADMAP.md`, `ROADMAP_CN.md` and
`docs/operations/RELEASE.md` conflicted because `v0.3.7` still carried v0.3.5-era status
text while the release-prep commit was written against the later 0.3.7 documentation
alignment.

Resolution: kept the 0.3.8 release-prep text for those six files. The result contains the
0.3.8 release status, changelog and MemoryArena record, and contains no mobile/controller/
join-via-phone wording. Code changes, version files, locks and the new release record
applied cleanly.

---

## 3. Excluded commits (33)

| Commit | Category | Reason |
|---|---|---|
| `a1a4928` | release back-merge | Merge bookkeeping for v0.3.7 into main; not a 0.3.8 change. |
| `ab20ed6` | 0.4 docs/evidence | 0.4 W0.5 evidence, Stage 0 decision, MPS smoke (#338). |
| `e035989` | 0.4 tooling | Local intervention coverage report (#339). |
| `37f033b` | 0.4 host evidence | Real DSH/Hermes evidence (#340). |
| `ebbaef5` | 0.4 fleet/mobile | Reserved mobile task id idempotency (#341). |
| `836e540` | 0.4 fleet/mobile | `joinWithIssuedCertificate` helper (#342). |
| `ec6757f` | 0.4 mobile/controller | Controller grant and mobile access (#343). |
| `7511988` | 0.4 mobile/controller | Desktop mobile controllers and join via phone (#344). |
| `866d210` | CI stabilization | Fleet capability-card sync test stabilization (#345). |
| `5e50eff` | 0.4 mobile/controller | Signed pairing payload and controller-policy gaps (#346). |
| `a87a287` | CI stabilization | Timing-sensitive integration test stabilization (#347). |
| `f8485df` | 0.4 DSH host plan | Host-plan llm injection and idle wait. |
| `c3701dc` | 0.4 host evidence | OpenCode real host-model evidence. |
| `406ae99` | 0.4 DSH host plan | Host-plan llm injection test coverage. |
| `b7e6537` | 0.4 Hermes host plan | Read running host version for companion host plan. |
| `528e91b` | 0.4 DSH host plan | Host-plan llm injection and idle wait (#349). |
| `dfd5cc6` | 0.4 Hermes host plan | Host-plan planner budget. |
| `4d0f3c4` | 0.4 docs/evidence | OpenCode real host-model E2E (#348). |
| `b4e34e4` | 0.4 Hermes host plan | Disable Qwen thinking for host-plan planner. |
| `273b693` | 0.4 host evidence | Hermes real host-plan evidence. |
| `9f4f855` | 0.4 Hermes host plan | Host-plan generation on v0.21.7 (#350). |
| `19017b0` | 0.3.7 publication docs | 0.3.7 publication record. |
| `170ddd2` | 0.3.7 publication docs | Post-publication status references. |
| `8339d63` | 0.4 docs/evidence | Post-release host evidence and matrix. |
| `d95c9b4` | 0.3.7 publication docs | Publication wording follow-up. |
| `439a9f1` | 0.4 docs/evidence | Sanitized Desktop 403 evidence. |
| `347356c` | 0.3.7 publication docs | 0.3.7 publication and limitations (#351). |
| `130ff75` | 0.4 docs/evidence | Post-release host evidence (#352). |
| `ba32fa2` | 0.3.7 docs alignment | Docs alignment to published 0.3.7. |
| `eaf7fe5` | 0.3.7 docs alignment | 0.3.7 install/version docs sync. |
| `49d9454` | 0.3.7 docs alignment | 0.3.7 desktop/SOP docs sync. |
| `68212a3` | 0.3.7 docs alignment | 0.3.7 runtime operation examples. |
| `5907bb0` | 0.3.7 docs alignment | Merge of 0.3.7 docs alignment (#353). |

The 0.3.7 documentation-alignment commits are documentation-only but are not in the 0.3.8
release record. The release-prep commit supplies newer 0.3.8 status text, so they are not
needed for a coherent candidate. `check:docs` passes without them.

No commit is excluded because it failed to apply. All excluded commits were excluded by
scope, not by conflict or build failure.

---

## 4. File scope

- 113 changed paths relative to `v0.3.7`.
- Areas: `bench/memoryarena` (24), `docs` (23 + this audit), `packages` (22),
  `tests` (18), `src/memory` and `src/hermes` (10), desktop version files (3),
  locales (2), Hermes plugin manifests (2), root release files.
- No new 0.4-only path: no `mobile.mjs`, `mobile.js`, `controller-grant.ts`,
  `qrcode.js`, `deep-link.js`, `MOBILE.md`, `mobile-staging.mjs` or
  `report-intervention-coverage.mjs`.
- `packages/fleet` source is unchanged relative to `v0.3.7`; only its package version
  moves to `0.3.8`.
- `apps/desktop` changes are limited to the version bump and `APP_VERSION`.
- `tests-semantic` and semantic retrieval sources are unchanged relative to `v0.3.7`.

The full per-commit and per-file lists are in
[`scope-manifest.json`](scope-manifest.json).

---

## 5. Checks

| Check | Result | Detail |
|---|---|---|
| `npm ci` | passed | 631 packages; workspace prepare hook built. |
| `npm run build` | passed | `check-architecture` OK; tsc core, memory-runtime, service, fleet. |
| P0/P1 + adapter + subset tests | passed | 11 suites / 137 tests. |
| Declared console fixes | passed | 5 suites / 75 tests. |
| `npm run check:docs` | passed | 7/7 checks; no missing local links. |
| `npm run verify:release-version` | passed | 0.3.8 SSOT consistent across 8 packages. |
| Full MemoryArena benchmark | **not run** | Intentionally out of scope and budget. |

Retrieval/bench command:

```bash
npm test -- --runInBand \
  tests/memory/lexical.test.ts \
  tests/memory/lexical-integration.test.ts \
  tests/memory/fusion.test.ts \
  tests/memory/graph-retrieval.test.ts \
  tests/memory/vector-scope.test.ts \
  tests/memoryarena \
  packages/memory-runtime/tests/sidecar/recall.test.ts \
  packages/memory-runtime/tests/sidecar/acceptance-recall-quality.test.ts
```

Console/MCP command:

```bash
npm test -- --runInBand \
  tests/console/runtime-ui.test.mjs \
  tests/console/settings-layout.test.mjs \
  tests/console/assistant-unsupported.test.mjs \
  tests/mcp/clients.test.mjs \
  tests/mcp/memory-runtime-admin-proxy.test.mjs
```

---

## 6. Residual audit

| Probe | Result |
|---|---|
| 0.4 mobile/controller code markers | None in `src`, `packages`, `apps`, `bench`, `tests`. |
| 0.4-only paths added relative to `v0.3.7` | None. |
| `report:intervention:coverage` script | Present in `v0.3.8`, absent here. |
| 0.3.9 semantic / rerank changes | None; no `tests-semantic` or semantic source delta. |
| Added lines containing mobile/controller/pairing | None. |
| 13 paths also touched by excluded commits | Present only through included release-prep/console commits; no excluded mobile/controller content was imported. |
| 0.4.0 references in docs | Only roadmap/status links to existing 0.4.0-labelled 0.3.7 design records and the future 0.3.9/0.4.0 roadmap. No 0.4 implementation. |

This is a code-scope statement. The 0.3.8 release record still correctly says the bounded
MemoryArena run is internal, not an official score, and that full Phys is 0.3.9 work.

---

## 7. Go / No-Go

**GO**, with these bounds:

- The clean branch is reproducible from `v0.3.7` plus the 10 release-record commits.
- No 0.4 mobile/controller/fleet implementation is present.
- No 0.3.9 semantic change is present.
- Build, retrieval/bench tests, console tests, docs and version SSOT pass.
- No full benchmark was run, so no new performance or memory-quality claim is made.
- Chief still owns final acceptance and the MR.
- The execution session did not create a PR, tag or npm release, and did not modify
  `v0.3.8`.

A **No-Go** would apply only if Chief requires an artifact or behavior that is present in
the released `v0.3.8` tree but absent from this branch. The 98-path delta to `v0.3.8` is
exactly the 0.4 stack, 0.4 evidence and 0.3.7 doc alignment; none is in the 0.3.8 release
record.

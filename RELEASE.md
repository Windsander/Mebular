# Release

The release operations for this repository live under `docs/operations/`:

- [Release SOP](docs/operations/RELEASE.md) — npm eight packages, the `verify → preflight →
  desktop matrix → publish → publish-dsh → visibility → release` pipeline, the
  `release-prep → dry-run → release → back-merge` branch flow, checksums and rollback.
- [Desktop release](docs/operations/DESKTOP_RELEASE.md) — runtime packaging from release
  tarballs, installer asset names, unsigned install steps, and the signing/notarization plan.
- [Changelog](CHANGELOG.md) — release notes; the `## [vX.Y.Z]` section is the source of the
  GitHub Release body.

The current **published** release is **v0.3.8**: eight npm packages at `0.3.8`
(`core`, `service`, `skill`, `mcp`, `fleet`, `memory-runtime`, `opencode-plugin`,
`dsh-plugin`), GitHub Release assets and unsigned desktop installers for macOS, Windows
and Linux. The DSH plugin is an isolated adapter published by its own npm job, but it
follows the unified release train; no release ships the DSH plugin alone. The 0.3.8 line
contains lexical-first retrieval / RRF / failure-open (P0), graph-aware one-hop retrieval
with `asOf` and provenance (P1), the MemoryArena adapter, the internal model scope and a
bounded run through the official MemoryArena scoring path. That run is **internal**
(`official: false`) on 1 paper / 3 subtasks; its SR/PS of `0.0` is **not** a Mebular
memory-quality score, no baseline was run, and the full 20-paper / 701-task / 4,850-subtask
Phys run was the original **0.3.9** target, now deferred to **0.3.10/0.4.0**. The
benchmark harness and evidence are maintained on the
[`bench/memoryarena`](https://github.com/Windsander/Mebular/tree/bench/memoryarena)
branch, outside this product tree.

**v0.3.8** shipped on 2026-12-03 from tag `v0.3.8`; release workflow `47047656491`
succeeded, and the GitHub Release includes the macOS DMG, Windows NSIS, Linux AppImage
and deb, Hermes plugins, and `SHA256SUMS.txt`. Signing, notarization, and auto-update are
not part of this release.

**v0.3.9 is in release prep and has not been published.** Its scope is the
retrieval/memory-material patch, not the full MemoryArena benchmark release:
`memory_query` graph expansion becomes post-fusion evidence without displacing base
hits, write-side lifecycle dedupe/NOOP/supersede/retire adds a lifecycle-aware default
read surface, entity filters become scope/alias-aware, and repeated public writes become
content-hash idempotent. Canonical entity resolution remains behind an explicit internal
gate (default off). The full 20-paper / 701-task / 4,850-subtask run, the official judge
and the `bm25` / `none` baselines are **not** in 0.3.9. The release record is
[`docs/quality/0.3.9-retrieval/0.3.9-release-readiness.md`](docs/quality/0.3.9-retrieval/0.3.9-release-readiness.md).

The previous release line is **v0.3.7**: a single-version umbrella with the complete
Memory Intervention Policy implementation. Real API provider validation remains
**deferred**. Post-release host evidence includes real OpenCode and Hermes host plans and
DSH host-plan consumption (anti-repeat); OpenChamber Desktop remains blocked, and the
current matrix is **7/20**, not a 20/20 pass. See the
[post-release host status](docs/quality/0.4.0-intervention/0.4.0-postrelease-host-status.md)
and [0.3.7 release record](docs/quality/0.4.0-intervention/0.3.7-release-readiness.md).

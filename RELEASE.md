# Release

The release operations for this repository live under `docs/operations/`:

- [Release SOP](docs/operations/RELEASE.md) — npm eight packages, the `verify → preflight →
  desktop matrix → publish → publish-dsh → visibility → release` pipeline, the
  `release-prep → dry-run → release → back-merge` branch flow, checksums and rollback.
- [Desktop release](docs/operations/DESKTOP_RELEASE.md) — runtime packaging from release
  tarballs, installer asset names, unsigned install steps, and the signing/notarization plan.
- [Changelog](CHANGELOG.md) — release notes; the `## [vX.Y.Z]` section is the source of the
  GitHub Release body.

The current **release preparation** is **v0.3.8** on `release-prep/v0.3.8`: the eight
npm packages are at `0.3.8` and the version sources agree. The packaging dry-run must
pass before a `release/v0.3.8` branch is created; until the release workflow completes,
the latest **published** release remains **v0.3.7**. The 0.3.8 line contains lexical-first
retrieval / RRF / failure-open (P0), graph-aware one-hop retrieval with `asOf` and
provenance (P1), the MemoryArena adapter, the internal MiMo scope and a bounded run
through the official MemoryArena scoring path. That run is **internal**
(`official: false`) on 1 paper / 3 subtasks; its SR/PS of `0.0` is **not** a Mebular
memory-quality score, no baseline was run, and the full 20-paper / 701-task / 4,850-subtask
Phys run is the **0.3.9** target. See the
[0.3.8 release record](docs/quality/0.3.8-memoryarena/0.3.8-release-readiness.md)
and [MemoryArena evidence](docs/quality/0.3.8-memoryarena/README.md).

The current **published** release line is **v0.3.7**: a single-version umbrella with eight
npm packages at `0.3.7` (`core`, `service`, `skill`, `mcp`, `fleet`, `memory-runtime`,
`opencode-plugin`, `dsh-plugin`), and unsigned desktop installers for macOS, Windows and
Linux. The DSH plugin is an isolated adapter published by its own npm job, but it follows
the unified release train; no release ships the DSH plugin alone. `bump_version.sh` updates
all eight packages, and `verify:release-version` / the publish workflow enforce the same
version. Signing, notarization, and auto-update are not part of this release.

**v0.3.7** shipped on 2026-11-28 from tag `v0.3.7`; the GitHub Release and npm `latest`
are live, and release workflow `46117641858` succeeded. It contains the complete Memory
Intervention Policy implementation (previously designed under the 0.4.0 label). Real API
provider validation remains **deferred**. Post-release host evidence now includes real
OpenCode and Hermes host plans and DSH host-plan consumption (anti-repeat); OpenChamber
Desktop remains blocked, and the current matrix is **7/20**, not a 20/20 pass. See the
[post-release host status](docs/quality/0.4.0-intervention/0.4.0-postrelease-host-status.md)
and [0.3.7 release record](docs/quality/0.4.0-intervention/0.3.7-release-readiness.md).

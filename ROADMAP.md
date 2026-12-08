<!-- Canonical source for the pinned Roadmap Discussion. Keep asset and document URLs absolute so this file can be republished without rewriting. -->
# Mebular roadmap

[中文路线图](https://github.com/Windsander/Mebular/blob/main/ROADMAP_CN.md) · [Discussions](https://github.com/Windsander/Mebular/discussions) · [Live planning](https://github.com/Windsander/Mebular/projects)

> **Direction, not deadlines.** This roadmap records public product themes, not promised release dates. The text below is authoritative; the graphic is its visual summary. Issues and the public Project carry live task status.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/Windsander/Mebular/main/assets/roadmap-en-light.svg">
  <img src="https://raw.githubusercontent.com/Windsander/Mebular/main/assets/roadmap-en.svg" alt="Mebular constellation roadmap: released foundation, current stability hardening, trusted desktop distribution and controlled updates next, protocol lifecycle topics under exploration">
</picture>

## Released — v0.3.9

Current release: [v0.3.9](https://github.com/Windsander/Mebular/releases/tag/v0.3.9). The foundation below shipped across v0.3.0–v0.3.5.

- **v0.3.9 Retrieval and memory material** — published 2026-12-09. `memory_query` graph expansion is post-fusion evidence that does not displace base hits, write-side lifecycle dedupe/NOOP/supersede/retire adds a lifecycle-aware default read surface, entity filters are scope/alias-aware, and repeated public writes are content-hash idempotent. Internal, non-official evidence only; no benchmark score claim.
- **v0.3.8 Retrieval quality and MemoryArena evidence** — lexical-first retrieval with RRF and failure-open reads, graph-aware one-hop recall with `asOf` and provenance, the MemoryArena adapter, the internal model scope and a bounded official scoring-path run. The 0.0 internal subset result is documented as a scoring-path smoke, not a memory-quality score.
- **v0.3.7 Memory Intervention Policy** — the complete `when × how deep` intervention implementation; real host-plan evidence now covers OpenCode and Hermes, with DSH consumption and Desktop boundaries documented post-release.
- **v0.3.5 acceptance hardening** — Runtime page redesign plus DSH route authentication, home-path minimization, CLI help and test-isolation fixes. The 29-tool MCP surface, data formats and host adapters are unchanged.
- **Memory Runtime** — opt-in sidecar for automatic capture, recall, durable details, checkpoints and local extraction/summary.
- **Three host paths** — DSH, Hermes and OpenCode/OpenChamber adapters share one graph, event log and sync layer.
- **Local model supply** — explicit model/engine installation with fixed revisions, size and SHA-256 verification; no silent download.
- **Runtime stability contract** — lifecycle, local data, detail evidence, checkpoint revisions, host failure states and diagnostics now match the documented contract; Fleet black-box orchestration and a unified executor/adapter layer with the public OpenChamber runner shipped alongside.
- **Console settings v2** — a rebuilt settings shell (General, Security, Memory, Integrations, MCP, Advanced plus About device) with responsive layouts at 1440/1024/900/390, bilingual copy, accessible focus and reduced-motion behavior. No data, protocol or MCP-tool migration.

## v0.3.7 — Memory Intervention Policy

The 0.3.7 line is the **Memory Intervention Policy** — the main theme is moving memory
from recall to **timing**: when to bring a memory back, and how deep to bring it. It
shipped on 2026-11-28 and is the previous release. Real API provider validation
remains deferred; post-release evidence covers real OpenCode/Hermes host plans, DSH
host-plan consumption and the still-blocked Desktop boundary (7/20, not 20/20).

- **Memory Intervention Policy** — from recall to timing; `when × how deep`; `speak` /
  `defer` / `silent` and `gist` / `detail` / `quote`, with `must_speak` hard rules and
  default `off`.
- **Decision and outcome trace** — `decision` / `applied` / `outcome` on the existing
  local RecallTrace; outcome API and OpenCode attribution first.
- **Effective mode and canary** — production has one selector, `model.source`; a missing
  source stays `off`, `heuristic` runs local rules, and `local` / `host` / `api` / `auto`
  select the model planner. `shadow` is an internal diagnostic/canary state, not a
  user-selectable mode, and the old `intervention.mode` only emits a compatibility
  warning.
- **Console observability only** — decision/outcome/would* fields on Runtime traces and
  a confirmed local policy reset. 0.3.7 is the intervention mechanism, not a Console UI
  upgrade.
- **Model sources and adaptive** — local is assisted/shadow in 0.3.7 (authoritative local
  planning is a separate follow-up line); API is the only synchronous source; host consumes
  a session-prior plan. Per-domain adaptive thresholds apply only to `heuristic` decisions
  and default to the internal `shadow` stage.

Boundaries: default `off`; `self → checkpoint → compact/fragment` recovery semantics are
unchanged; no desktop pop-ups, no cross-device policy sync and no visible proactive
reminder UI in 0.3.7. Full design and limits (design file keeps its historical name):
[Intervention Policy](https://github.com/Windsander/Mebular/blob/main/docs/design/0.4.0-intervention-policy.md).

## v0.3.8 — Retrieval quality and MemoryArena evidence (released)

0.3.8 shipped on 2026-12-03 from tag `v0.3.8`; the release workflow and GitHub Release
assets are live. The line hardens the read path and adds benchmark plumbing:

- **P0 read path** — lexical-first field-weighted candidates, RRF fusion across lexical /
  vector / graph ranks, deterministic ties, and failure-open degradation when one signal
  fails.
- **P1 graph awareness** — bounded one-hop entity expansion over a relation whitelist,
  `asOf` current-fact filtering, and per-result `provenance`.
- **MemoryArena adapter and internal model scope** — a real-runtime adapter for the official
  three-endpoint contract, with `official` / `internal` scopes that cannot be mislabeled.
- **Bounded official-path evidence** — 1 paper / 3 subtasks on an internal model Flash agent
  and judge; official `eval.py` SR/PS `0.0` with `scope: internal` / `official: false`.
  That 0.0 is **not** a Mebular memory-quality score, no baseline was run, and the full
  20-paper / 701-task / 4,850-subtask run was the original 0.3.9 target; it is now
  deferred to 0.3.10/0.4.0.

## v0.3.9 — Retrieval and memory material (released)

0.3.9 shipped on 2026-12-09 from tag `v0.3.9`; release workflow `48119664988` succeeded,
and the GitHub Release includes unsigned desktop installers, Hermes plugins and checksums.
It is a patch release for retrieval and memory material, not the full MemoryArena benchmark
release.

- **Retrieval/memory material (0.3.9)** — `memory_query` graph expansion becomes
  post-fusion evidence that does not displace base hits (P1c-1 A5b); write-side lifecycle
  dedupe/NOOP, supersede and retire add a lifecycle-aware default read surface;
  entity filters become scope/alias-aware; repeated public writes become content-hash
  idempotent; capability `/retire` is added. Canonical entity resolution stays behind an
  explicit internal gate and is **off by default**.
- **Internal evidence only** — a 72-record / 30-query internal smoke fixture and an
  A4/A5a/A5b targeted ablation, both `scope: internal` / `official: false`. There is no
  quality hard gate and no net-benefit or official-score claim.
- **Explicitly not in 0.3.9** — the full 20-paper / 701-task / 4,850-subtask MemoryArena
  run, the official judge, `bm25` / `none` baselines, P1c-2/A5c capped promotion,
  P1b-2-2 sync, P1b-2-3 provenance, record-level MERGE, observed-time public queries and
  any 10k-scale / 300-concurrent-client claim. See the
  [0.3.9 release record](https://github.com/Windsander/Mebular/blob/main/docs/quality/0.3.9-retrieval/0.3.9-release-readiness.md).

## Next — v0.3.10 / v0.4.0 verification

The stabilization work after the 0.3.9 line. Priorities can move in response to
reproducible reports and first-run feedback; v0.3.10 and v0.4.0 are not yet released.

- **Full MemoryArena and first-tier work (0.3.10/0.4.0)** — run the full 20-paper /
  701-task / 4,850-subtask Phys benchmark, wire the official judge and `bm25`/`none`
  baselines, and pursue first-tier results without borrowing internal numbers.
- **Data lifecycle and privacy** — keep staging, settled details, host copies, retention and deletion boundaries explicit. Tracking: [#329](https://github.com/Windsander/Mebular/issues/329).
- **Lifecycle and recovery** — validate managed/attached/manual sidecars, offline queues, Compact/Checkpoint/SelfRecord and host fail-open behavior. Tracking: [#266](https://github.com/Windsander/Mebular/issues/266).
- **Evidence at real scale** — maintain the 1k/2k/10k audit, real-model canary, host E2E and upgrade/rollback evidence as release gates. Tracking: [#330](https://github.com/Windsander/Mebular/issues/330).
- **First-run and cross-platform guidance** — turn macOS, Windows and Linux first-run reports into fixes and clearer setup or recovery guidance. Tracking: [#265](https://github.com/Windsander/Mebular/issues/265).

## Candidate themes

Known follow-up work. These themes are **not** a committed v0.3.x scope or release schedule.

- **Trusted desktop distribution** — advance the existing desktop signing and notarization plan. Tracking: [#267](https://github.com/Windsander/Mebular/issues/267).
- **Controlled updates** — explore auto-update while preserving explicit consent, shared-runtime ownership and rollback. Tracking: [#268](https://github.com/Windsander/Mebular/issues/268).

## Exploring

Open problems only. Inclusion here does not commit to a design, version or date.

- **Key rotation and recovery** — investigate master-key rotation, re-anchoring and an in-product recovery path. Tracking: [#326](https://github.com/Windsander/Mebular/issues/326).
- **Domain lifecycle** — investigate safe deletion semantics for memory domains. Tracking: [#327](https://github.com/Windsander/Mebular/issues/327).
- **Mixed-version compatibility** — investigate upgrade windows instead of requiring every device to run the same version. Tracking: [#328](https://github.com/Windsander/Mebular/issues/328).

The current behavior and trade-offs behind these topics are documented in [Limitations](https://github.com/Windsander/Mebular/blob/main/docs/limitations/LIMITATIONS.md).

## Participate

- **Report a reproducible problem:** [Issues](https://github.com/Windsander/Mebular/issues)
- **Ask about installation or usage:** [Q&A](https://github.com/Windsander/Mebular/discussions/categories/q-a)
- **Propose a use case or direction:** [Ideas](https://github.com/Windsander/Mebular/discussions/categories/ideas)
- **Inspect live task status:** [GitHub Projects](https://github.com/Windsander/Mebular/projects)

Do not use roadmap comments for vulnerability reports; use [Private Vulnerability Reporting](https://github.com/Windsander/Mebular/security/advisories/new).

This roadmap is reviewed at release boundaries and when community feedback materially changes priorities. Update it through a pull request, then refresh the pinned Discussion and public Project instead of creating competing roadmap copies.

---

<sub>Canonical source: [ROADMAP.md](https://github.com/Windsander/Mebular/blob/main/ROADMAP.md) · [Contribute](https://github.com/Windsander/Mebular/blob/main/CONTRIBUTING.md)</sub>

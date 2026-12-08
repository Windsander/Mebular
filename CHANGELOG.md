# Changelog

All notable changes to Mebular are documented here.
Mebular uses a single-version umbrella: the eight npm packages (`core`, `service`, `skill`, `mcp`,
`fleet`, `memory-runtime`, `opencode-plugin`, `dsh-plugin`) share one release version.
`@mebular/dsh-plugin` is an isolated adapter published by its own npm job, and it follows the same
unified release train.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> Version headings carry the `v` prefix (`## [vX.Y.Z]`) because it is the release SSOT:
> the branch name (`release/vX.Y.Z`), the eight `package.json` versions, the locks, the MCP,
> sidecar and OpenCode plugin version sources, and the Git tag must all agree with this section.

The GitHub Release body is extracted from this file: everything between the release's
`## [vX.Y.Z]` heading and the next `## [` heading. Keep that section self-contained.

## [v0.3.9] - 2026-12-09

Retrieval and memory-material release. This patch changes how `memory_query` combines
graph expansion with direct hits, adds write-side lifecycle handling (dedupe/NOOP,
supersede and retire) with a lifecycle-aware default read surface, makes entity filters
scope-aware, and lands canonical entity/alias resolution behind an explicit internal gate.
It also settles permanent-failure replay states in the Memory Runtime sidecar.

This is **not** the MemoryArena benchmark release. The full 20-paper / 701-task /
4,850-subtask Phys run, the official judge and the `bm25` / `none` baselines are **not in
0.3.9**; they are deferred to 0.3.10/0.4.0. The 0.3.8 changelog described that full run as
the then-planned 0.3.9 target; this section supersedes that plan. 0.3.9 ships an internal,
non-official retrieval-quality smoke fixture only. The patch number is intentional:
existing 0.3.x feature patches set the precedent, and this release does change
user-visible behavior; it is not a drop-in, behavior-neutral patch.

### Added

- **Write lifecycle (P1b-1)** — core writes dedupe active `contentHash` inside per-
  namespace write locks and return the existing record for an equivalent write (NOOP).
  Facts and preferences can be superseded with explicit `lifecycleState` / `previousValidTo`
  / reason / actor audit metadata, and retired with idempotent events. Episode and
  observation content is immutable; corrections use a new record plus supersede/retire.
  Legacy `supersededBy` / `retiredAt` shapes are treated as inactive. `delete` is
  idempotent and `archive` shares the same namespace lifecycle lock.
- **Lifecycle-aware retire and read visibility (P1b-2-1)** — `memory_query`,
  `memory_search`, profile, skills, graph seeds and capability query/search record reads
  exclude lifecycle-inactive records by default; `includeHistory` opens historical
  evidence. `asOf` remains a valid-time query for facts/preferences, and can return a fact
  before its `retiredAt` / `supersededAt`; non-fact lifecycle state does not roll back by
  `asOf`.
- **Capability `/retire`** — an internal capability endpoint (not a public MCP tool) with
  the same governance permission as delete/archive, idempotent replay, bounded batch size
  and generation/drain handling. Views project `lifecycleState` (including legacy shapes)
  and `retiredAt`.
- **Scoped entity filters (P1a)** — `filters.entity` now matches normalized `subject` and
  `object` for facts, and alias/entityKey for eligible entities. Entity linking and alias
  resolution stay inside the readable namespace/domain set and fail closed when that set
  is empty.
- **Gated canonical entity resolution** — entity key normalization and alias preservation
  are shared between write and query paths. Canonical entity/alias resolution itself still
  runs only with the explicit internal switch
  `MEBULAR_MEMORY_CANONICAL_ENTITY_RESOLUTION=1`; it is **off by default**, and no public
  MCP parameter or schema was added.
- **Internal retrieval-quality fixture v2** — a test-only, evidence-aware baseline
  (`tests/memory/retrieval-quality`) with 72 synthetic records and 30 queries split into
  dev and new-holdout groups. It records `scope: internal`, `official: false`; it is a
  smoke/diagnostic baseline, not a quality gate or an official benchmark.

### Changed

- **`memory_query` graph fusion default (P1c-1 A5b)** — graph candidates no longer enter
  the base lexical/vector RRF list by default. Base results keep their order and scores;
  only true graph-only hits are appended after the base order, with `graph` provenance and
  an `expanded` marker and without fabricated relevance. Eligibility, ACL, namespace,
  archive and `asOf` are re-checked before graph ordering. `off` and `rrf` remain internal
  modes for A4/A5a ablation.
- **`memory_search` stays legacy** — it still performs one-hop graph expansion when there
  are direct hits; `includeRelations` continues to control only the returned relation
  list, not whether expansion runs. The tool description now says this explicitly. Public
  tool names, parameters and return shapes are unchanged.
- **Repeated public writes are content-hash idempotent** — `memory_write` and
  `memory_write_batch` return the existing record id/type/createdAt for an equivalent
  write in the same namespace instead of creating a second node or event. Historical
  records without `contentHash` are not backfilled and keep their old behavior.
- **Release SSOT is `0.3.9`** — the eight npm packages, root and desktop locks, desktop
  `APP_VERSION`, MCP/sidecar/OpenCode version sources and both Hermes `plugin.yaml` files
  move together.

### Fixed

- **Search eligibility before candidate limits** — `MemoryService.search` now applies
  `asOf`, namespace, lifecycle and other eligibility filters before lexical/graph
  candidate truncation, so expired high-scoring facts can no longer displace current
  valid facts.
- **Lifecycle read leaks** — superseded/retired facts and entities no longer appear in
  default query/search/profile/skills/canonical-resolver/graph-seed reads, including
  legacy records whose only lifecycle markers are `supersededBy` or `retiredAt`.
- **Memory Runtime replay settlement** — permanent mixed record/detail failures now
  settle as terminal `failed` / dead states with the original request id and idempotency
  key, instead of remaining indefinitely pending or prematurely splitting a batch.
  Unknown/malformed responses still stay retryable, and valid replay resets stale detail
  diagnostics.
- **Archived filter gap** — the final query filter now re-checks archived state after all
  candidate channels, so a graph or fallback path cannot leak archived records.

### Evidence

- Internal retrieval-quality fixture v2: 72 records / 30 queries, `scope: internal`,
  `official: false`; Hit@3 `0.50`, MRR@10 `0.4697`, SufficientEvidence@3 `0.50`,
  exact fidelity `1.0`, namespace-isolation violations `0`. This is a diagnostic smoke
  baseline, not a quality gate, net-benefit claim or leaderboard result.
- Targeted A4/A5a/A5b test on the same fixture asserts that A5b keeps the A4 base prefix
  and scores unchanged, appends graph-only candidates without relevance, and that the
  default constructor equals explicit `post-fusion`. It does not claim A5b beats A5a.
- Write-lifecycle tests cover concurrent same-namespace writes, duplicate events,
  out-of-order sync, legacy lifecycle shapes, immutable episode/observation content,
  delete idempotency, archive/cache races and capability replay.
- Release verification: `verify:release-version`, build, lint, the full Jest suite
  (4,136 passed / 1 skipped), surface-parity/docs/i18n/deps/cleanliness checks,
  package/MCP/OpenCode/Hermes/DSH smokes and onboarding are recorded in
  [`docs/quality/0.3.9-retrieval/0.3.9-release-readiness.md`](docs/quality/0.3.9-retrieval/0.3.9-release-readiness.md).

### Known limitations

- **No official MemoryArena result in 0.3.9.** There is no official judge, no `bm25` /
  `none` baseline, and no full 20-paper / 701-task / 4,850-subtask run. Do not cite 0.3.8's
  internal `0.0` or this release's smoke fixture as an official score or a memory benefit.
- **Canonical entity resolution is not default-on.** The code path is gated off; enabling
  it is an explicit internal experiment, not a supported default. `MERGE` and observed-time
  public queries remain deferred.
- **P1c-2 / A5c capped promotion is deferred.** 0.3.9 ships A5b no-displacement only;
  there is no capped top-k promotion and no claim that graph post-fusion improves quality.
- **P1b-2-2 sync and P1b-2-3 provenance are deferred.** `sourceIds` / `extractorVersion`
  semantics and cross-process/multi-writer atomicity are not completed; the namespace lock
  is single-process only.
- **No 10k-scale or 300-concurrent-client claim.** The manual lifecycle probe is
  single-process, single-writer evidence only. The 30-query fixture is a smoke, not a
  statistical quality gate.
- Desktop signing, notarization and auto-update are unchanged from 0.3.8.

## [v0.3.8] - 2026-12-03

Retrieval quality and MemoryArena evidence. This release hardens the read path with
lexical-first candidates, reciprocal rank fusion and failure-open behavior, then adds
graph-aware one-hop retrieval with `asOf` and per-result provenance. It also adds an
independent MemoryArena adapter, an explicit internal model scope, and a bounded subset
run through the official MemoryArena scoring path.

This is a retrieval/evidence release, **not** a MemoryArena score claim. The bounded run
is one paper / three subtasks with an internal model Flash agent and judge. The official
`eval.py` produced **SR 0.0 / PS 0.0** with `scope: internal`, `official: false`. That 0.0
is the internal judge's result on three answers in this subset. It is **not** a Mebular
memory-quality score, evidence of a memory benefit, an official leaderboard result, or a
baseline comparison. No official judge was available, the `bm25`/`none` baselines are not
implemented, and the full 20-paper / 701-task / 4,850-subtask Phys run was not run. The
full MemoryArena run and first-tier work are the **0.3.9** target.

### Added

- **Lexical-first retrieval (P0)** — deterministic field-weighted BM25F candidates with
  NFKC normalization, Latin word/number/path tokens, Chinese bigram and trigram terms,
  exact/quote/number/path intent boosts, clause-level negation, coverage gates and hard
  candidate limits. Long queries no longer depend on one full-string substring match.
- **RRF and failure-open** — reciprocal rank fusion combines lexical, vector and graph
  rankings without comparing BM25 and cosine scores directly; ties break deterministically.
  A failing lexical, vector or graph signal degrades to an honest empty path instead of
  failing the whole query.
- **Graph-aware one-hop retrieval (P1)** — facts expand to entities over an explicit
  relation whitelist, with bounded seeds/entities/edges/candidates and ACL/namespace/type/
  archived filtering after expansion. Truncation is surfaced instead of silently dropping
  results.
- **`asOf` and provenance** — `asOf` filters corrected facts to the state valid at that
  time; each result can carry `provenance` (`lexical` / `vector` / `graph`, reasons and an
  `expanded` marker) without a schema bump.
- **MemoryArena adapter** — an independent Node adapter for the official MemoryArena
  three-endpoint contract, backed by a real `mebular mcp` child process with an isolated
  per-run home and run-scoped namespace. Network, sync and semantic indexing are disabled;
  raw HTTP/MCP artifacts are recorded and no vector enters the event log.
- **Internal model scope** — `official` and `internal` scopes are explicit. Official scope
  accepts only `MEMORYARENA_OFFICIAL_BASE_URL`; internal scope is labeled
  `scope: internal` / `official: false` and cannot write into official evidence, including
  through symlinks. Model keys are role-scoped and scrubbed from child processes.
- **Official scoring path (bounded)** — a subset driver reuses the official dataset,
  `run_math` task loop and `eval.py`, records paper/subtask ids, and copies
  `all_results.json` verbatim. It never computes SR/PS and rejects `--scope official`
  when no official judge is available.
- **Also included** — bounded topic fallback for long recall queries, clearer legacy trace
  labels and daemon status, and unsupported OpenCode hosts marked as automatic memory
  unavailable.

### Changed

- Release SSOT moved to `0.3.8` for the eight npm packages, root and desktop locks,
  desktop `APP_VERSION`, MCP/sidecar/OpenCode version sources, and both Hermes
  `plugin.yaml` files.
- MemoryArena evidence now leads with its scope and 0.0 caliber, plus a provenance record
  for the Mebular commit, dataset revision, request timeout/retries and reasoning effort.

### Evidence

- 1 paper `0000.0001`, 3 subtasks `[0, 1, 2]`, agent + judge `<internal-model>`.
- Official `eval.py`: SR `0.0`, PS `0.0`; `scope: internal`, `official: false`.
- Mebular runtime `0.3.7` (HEAD `9fce095`; evidence committed in `efa8278`), official repo
  `6cd9de14b71915e39ac742a20dc33785e14b6aab`, dataset revision
  `da1a37c8b19280e18627ca01cf368195a5e1d92e`.
- Request timeout 180 s / 2 retries (driver defaults); agent `reasoning_effort=none`,
  judge unset (provider default).
- Evidence: maintained on the independent
  [`bench/memoryarena`](https://github.com/Windsander/Mebular/tree/bench/memoryarena)
  branch, outside the product tree.

### Known limitations

- The 0.0 is **not** a Mebular memory-quality score or a memory benefit; it is an internal
  judge result on three answers.
- No official judge, no `bm25`/`none` baseline, and no full 20-paper / 701-task /
  4,850-subtask Phys run.
- Release packaging and npm visibility are produced by the repository publish workflow
  after the packaging dry-run passes.
- Desktop signing, notarization and auto-update are unchanged from 0.3.7.

## [v0.3.7] - 2026-11-28

Memory Intervention Policy. This release ships the **complete implementation** that was
designed under the 0.4.0 label: immersive recall moves from “what to remember” to
**when and how deeply to bring it back**. The release number is 0.3.7, the default remains
`off`, and upgrading does not change existing recall behavior.

Release gates that still need real hosts are listed under
[Known limitations](#known-limitations): real API provider validation is **deferred**, and
DSH, Hermes, OpenChamber Desktop and real host-model evidence are still required before
the line can be declared fully verified. Nothing in this section treats a 6/20 matrix, a
simulated API or an adapter identity as a pass.

### Added

- **Adapter provisioning** — connecting an assistant now installs its adapter as well as
  the MCP server, so automatic recall/ingest no longer needs a manual npm install or JSON
  edit. OpenCode/OpenChamber get `@mebular/opencode-plugin` in the global `plugins` array,
  DSH gets `@mebular/dsh-plugin` through the official `dsh plugin ... add`, and Hermes gets
  the `mebular` MemoryProvider under `$HERMES_HOME/plugins/mebular` plus
  `memory.provider=mebular`. Packages ship with the App (version lockstep, no npm lookup);
  writes are idempotent, backed up and atomic; activation is `next-start` unless an
  App-owned reload/restart is injected. State and diagnostics live in
  `<home>/adapters.json` and `mebular adapter status|ensure|repair --json`; adapter failure
  never blocks MCP, and App startup/upgrade repairs already-connected hosts. MCP-only hosts
  (Claude Code, Claude Desktop, Cursor, generic) stay explicitly `unsupported`. No new
  public MCP tool and no Console/locale change.
- **Memory Intervention Policy** — one effective mode derived from `model.source`; the
  policy decides `speak` / `defer` / `silent` and `gist` / `detail` / `quote` for memory
  fragments only. `must_speak` is a hard rule and
  `self → checkpoint → compact/fragment` recovery is unchanged.
- **First-run immersive disclosure** — a truly empty home shows the one-time disclosure in
  the existing first-run Console page. Only an explicit Console acknowledgement with the
  matching disclosure version enables immersive; it seeds
  `memory-runtime/config.json` with `{"model":{"source":"auto"}}` only when that file does
  not exist. An existing home, a failed write or a missing acknowledgement stays `off`;
  no migration, no second persisted mode.
- **Local assisted planning** — when `model.source=local`, the sidecar prefetches a plan
  after the previous turn and consumes it on the next matching cue (60 s TTL, no model
  call on the `/context` decision path). Local is **assisted/shadow** in 0.3.7, not an
  authoritative planner.
- **API and host-plan sources** — `model.source=api` is the only synchronous model planner
  path (explicit `allowRemote`, no retries, 1500 ms cap); `model.source=host` consumes a
  session-prior host plan produced by the adapter after the previous turn (60 s TTL,
  identity and basis checks, no host call on `/context`). `auto` resolves
  host → fresh local → configured API → heuristic without implicit network access.
- **Decision, applied and outcome trace** — `/context` returns an additive `decision`;
  `RecallTrace` records `decision`, `applied`, `outcome` and bounded `outcomeHistory`
  without a schema bump.
- **Outcome binding** — `/context` returns an opaque, TTL-scoped `bindingToken` bound to
  one trace, agent, thread, turn and host app. `source=host` must present it; tampered,
  cross-trace, expired and rotated-token reports are rejected. Console writes use an
  independent MCP admin secret through `POST /admin/api/memory-runtime/outcome`; the
  browser never receives the host token.
- **Outcome API** — `POST /memory-runtime/v1/recall/:traceId/outcome` with
  `accepted / ignored / reasked / corrected / dismissed / missed / too_shallow /
  too_deep`; same trace + kind is idempotent, and new-protocol notes are rejected rather
  than storing user text.
- **OpenCode outcome attribution** — the plugin records every `/context` (including
  silent) and reports the next-turn signal: silent → `missed`, re-ask → `reasked`,
  correction → `corrected`, gist → `too_shallow`, detail/quote → `too_deep`,
  confirmation → `accepted`, idle → delayed `ignored`.
- **Console observability** — Runtime trace list/detail shows decision, applied,
  outcome, shadow `would*` markers and a confirmed local policy reset. This is
  observability only; there is no new page or intervention control panel.
- **Local policy statistics** — `<home>/memory-runtime/policy/state.json` stores
  aggregate counts per `(agentId, domain)`, written atomically with a 30-day TTL.
- **Bounded `/context`** — a single absolute deadline defaults to 1500 ms (configurable
  down to 200 ms), with response/trace reserves. The intervention planner runs in an
  independent queue (concurrency 1, max 8, drop-oldest); timeout or overflow falls back
  to heuristic without cancelling an already-started call.
- **Trace skip visibility** — if the deadline leaves no room to persist the trace, the
  response reports `tracePersisted=false`, `traceId=null` and `bindingToken=null`; hosts
  must not report an outcome for that turn.
- **Adaptive thresholds (heuristic only)** — per-domain adjustment (±0.03, clamped
  `[0.45, 0.80]`) applies only to `heuristic` decisions that actually took effect.
  `model`, diagnostic `shadow`, `off` and gate decisions keep diagnostic counts only.
  The internal stage defaults to `shadow` (learn and observe, do not apply); `canary` and
  `on` are explicit internal settings, not a Console control.

### Changed

- **`model.source` is the only production intervention selector.** Effective mode is
  derived from `memoryRuntime.enabled` plus `model.source`: missing source → `off`
  (`model_source_missing`), `heuristic` → rules, and `local` / `host` / `api` / `auto` →
  the model planner. The old `intervention.mode` value is kept in the file but ignored
  with the stable warning `legacy_intervention_mode_ignored`; diagnostic `shadow` remains
  internal-only. No second persisted mode field is added.
- `off` records a `v0-baseline` decision with `enforced:false`; old hosts, old traces and
  `trace=off` keep 0.3.x behavior. `off` changes no injection, but it **still persists the
  applied baseline spoken/silent counts** in the local policy store and traces; it does not
  apply policy advice or adapt thresholds.
- Outcome attribution uses `applied`, not the policy `decision`: a shadow `silent`
  advice with a baseline `speak` is never reported as `missed`. `defer` remains
  distinguishable from `silent` in `applied`, and reset clears policy statistics plus
  runtime streaks/last-decision only, never memory or traces.
- The former experimental framing is removed for 0.3.7: the local planner, API/host
  sources and adaptive thresholds are documented features with their stated defaults and
  boundaries. The **legacy experimental configuration keys remain compatibility input
  only**: old `adaptive.enabled` / `adaptive.shadow` values are not deleted or silently
  honoured; they emit `adaptive_experimental_ignored`.
- **Local-authoritative planning is not part of 0.3.7.** A local model never becomes the
  authoritative planner in this release; that remains a separate follow-up line.
- **Version handshake.** There is no wire/schema change in 0.3.7. The 0.3.7 sidecar
  accepts **only `0.3.x` MCP** (`minMcpVersion=0.3.0`, `maxMcpVersion=0.3.x`): a 0.3.7
  MCP and a 0.3.7 sidecar interoperate, and a `0.4.x` MCP is rejected. There is no
  forward-compatibility window for an unreleased 0.4 line. Upgrade both together; the
  supervisor reuses only compatible instances and reports `version_incompatible` or
  `orphaned_sidecar_alive` instead of terminating or replacing an older sidecar. Do not
  claim a released 0.4.0 line or automatic replacement.

### Known limitations

- **0.3.7 release gates are not all met.** The W7 real-evidence matrix passes 6 of 20
  host × source cells, and the remaining cells (real API, DSH, Hermes, OpenChamber
  Desktop, real host model) are `blocked_external`. **Real API provider validation is
  explicitly deferred** for this release. 6/20 is not a pass, a simulated API is not a
  pass, and no cell may be filled with a fake, stub or adapter identity. DSH, Hermes,
  Desktop and real host-model runs remain 0.3.7 release gates. See the
  [release-readiness report](docs/quality/0.4.0-intervention/0.3.7-release-readiness.md).
- **`must_speak` is not 100% speak.** With no candidate it degrades to
  checkpoint-only: `action=silent`, `reason=must_speak_unavailable`,
  `degraded:true`, while `self`/checkpoint still inject.
- **Model and adaptive quality are not yet proven.** They have fake-gateway/unit
  coverage plus the W7 local/host plumbing evidence; real-model quality smoke and a
  golden-set evaluation have not run. Keep adaptive at its default `shadow` stage.
- **The `alreadyInjectedIds` fragment-ID alias table is process-local.** Old `mf_…` IDs
  from before a sidecar restart may not resolve; source/record IDs stay valid.

### Documentation

- Added the [adapter provisioning design](docs/design/adapter-provisioning.md), the
  [verification report](docs/quality/adapter-provisioning/adapter-provisioning-verification.md)
  with a real OpenCode v2.4.1 E2E, and automatic-provisioning sections in the
  [Memory Runtime guide](docs/guides/MEMORY_RUNTIME.md),
  [OpenChamber](docs/integrations/OPENCHAMBER.md), [DSH](docs/integrations/DSH.md) and
  [Hermes](docs/integrations/HERMES.md) integration docs.
- Added the [intervention design](docs/design/0.4.0-intervention-policy.md) (design
  documents keep their historical `0.4.0` naming), the intervention section in the
  Memory Runtime guide, the
  [implementation verification report](docs/quality/0.4.0-intervention/0.4.0-verification.md),
  and the [0.3.7 release-readiness report](docs/quality/0.4.0-intervention/0.3.7-release-readiness.md)
  with the 6/20 coverage matrix, the deferred API validation and the external blockers.

### Verification

- `npm run build`, `npm run lint`, `npm run check:i18n` (32 checks), `npm run check:docs`
  (7 checks), `npm run check:architecture` and `npm run verify:release-version`
  (8 packages at `0.3.7`) all pass.
- `tests/release`: 3 suites / 17 tests passed.
- Memory Runtime / MCP / Console / OpenCode plugin / DSH / Hermes Jest: **160 suites /
  2226 tests, all passing**. Also `tests/release` + the fleet routing e2e: 4 suites /
  18 tests. (Earlier runs on a heavily loaded host showed 4 timing-bound failures that
  each pass standalone; they are not counted as passes or as regressions, and no budget
  or timeout threshold was changed.)
- Hermes Python: 109 tests passed. `verify:dsh-plugin`: 215 checks. `verify:console`
  (E1) passed; `verify:console:ui` was skipped because no Chrome/Chromium is present.
- Not run, and not filled with fakes: real API provider (deferred), DSH real host, Hermes
  real host, OpenChamber Desktop and real host-model runs. They remain `blocked_external`
  release gates; 6/20 is not a pass.

## [v0.3.5] - 2026-11-19

Runtime page and acceptance-hardening release. It redesigns the Console Runtime page
and closes the security, CLI and test-isolation gaps found during the v0.3.4 acceptance
pass. The 29-tool MCP surface, graph/event/sync formats, host adapters and stored data
are unchanged; there is no migration.

### Added

- **Runtime page redesign** — one four-cell status band (service / mode / model source /
  version), a single-column recall-trace ledger, and a stable section title with
  `aria-labelledby` and stable `aria-controls` ids for expanded trace details.
- **Cleaner page boundaries** — the duplicated memory timeline, filters, internal-object
  toggle, object detail, archive/delete actions and `/admin/api/memories` reads are removed
  from Runtime. Memory browsing stays on the Memories page.

### Changed

- Runtime now uses the same page shell as Memories and Audit: existing `h2`, toolbar,
  `.btn`/`.btn-crt`, `.crt-tag` and `.btn-small` primitives, with runtime-scoped CSS only.
- The Runtime warning line is shown only for degraded, failed, error or disabled states;
  deterministic empty/loading/error states replace the old timeline.
- Community documentation and roadmap links were refreshed for the v0.3.4 line.

### Security

- **DSH route authentication** — `GET /mebular/embed-info`,
  `POST /mebular/runtime/install` and `POST /mebular/runtime/upgrade` now apply DSH's
  native `ctx.connection.requestRejection()` after the loopback check. Host/Origin and the
  signed browser session are required; missing or broken connection guards fail closed and
  the routes are not registered.
- **Home-path minimization** — `service.unitPath` is no longer exposed in
  `/mebular/embed-info`; the existing documented `profile`, `provider`, `service` and
  `daemonUrl` fields remain.

### Fixed

- **`mebular serve --help`** — now prints the serve usage and exits 0 before reading
  config, writing heartbeat, taking the store lock or binding a port; `-h` behaves the
  same, including while another daemon holds the lock.
- **Acceptance test isolation** — the OpenCode plugin suite uses a hermetic temporary home
  and no longer reads the developer's real `~/.mebular`; the DSH `managed-cli-missing`
  scenario suppresses the host App provider with a test-only switch and uses a per-scenario
  `MEBULAR_SERVICE_HOME`, so it genuinely reaches `download_required`.
- **DSH version matrix** — `current` now tracks `0.2.2-rc.1`; the minimum remains
  `0.2.1-rc.2`.

### Verification

- Full Jest: **3416 passed, 1 skipped**.
- DSH E2E minimum and latest: **9/9 scenarios, 212/212 checks each**.
- DSH E2E negative control: passed; the intentionally broken plugin is still rejected.
- `verify:dsh-plugin`: **214/214 checks**.
- ESLint and `node --check` on the changed files: clean.
- The release branch reruns the same gate before publishing; desktop packages remain
  unsigned.

## [v0.3.4] - 2026-11-13

Console settings release. It refreshes the Console settings experience added around 0.3
without changing the 29-tool MCP surface, graph/event/sync formats, host adapters or stored
data. There is no migration.

### Added

- **Settings v2 shell** — a 760×720 settings modal (760×680 for About device) with a 160px
  left rail on desktop, a horizontal tab strip at 900px and below, and a full-screen layout
  on narrow screens. The six sections are General, Security, Memory, Integrations, MCP and
  Advanced; About device is a separate entry.
- **Memory and integration IA** — the Memory section now owns the memory mode, model source,
  runtime status and model status; Integrations owns Agent configuration. Memory mode is a
  compact segmented control, with long explanations kept out of the layout.
- **Consistent settings rows** — 40/58px row templates, a 150/1fr/68 field grid, 27px
  controls, grouped panels, three 114px security cards, always-visible configured/effective/
  reason warning rows, and an About device page with three groups and three folds.
- **Responsive, accessible and bilingual coverage** — layout baselines at 1440/1024/900/390,
  English and Chinese copy, reduced-motion behavior, settings deep links, fixed-position
  service menu, focus return, and expanded Console UI smoke assertions.
- **CI reliability** — Windows-only bounded test retries, a slower local sidecar health
  probe, a regression test for delayed health responses, and retry-safe Windows temp-file
  cleanup. These are test/infrastructure changes, not new product capabilities.

### Changed

- Settings tabs now use **集成 / Integrations** (formerly AI 助手 / Assistants) and
  **记忆 / Memory** (formerly 记忆运行时 / runtime), while the underlying agent and runtime
  configuration remains compatible.
- The settings shell no longer scrolls as a whole: the header and rail stay fixed and only
  the content column scrolls. Rows remain single-line at 900px and stack cleanly on mobile.
- Routine settings hints are carried by group/control `title` text; only actionable
  warnings, pending restarts and security exceptions stay visible in the layout.
- The public MCP tool count, CLI commands, graph/event/sync formats and data layout are
  unchanged. This is a Console-only release.

### Fixed

- **Settings tab overflow** — the expanded English tab set no longer overflows the settings
  strip by 5px at 1440/1024.
- **Truthful dormant states** — sidecar tests accept `mcp/degraded` when a clean drain cannot
  be confirmed, while still asserting no new writes, no outbox flush, `409 mode_mismatch`
  and correct resume behavior.
- **Slow-health false 503s** — a 200ms local health probe could mark a busy sidecar
  unavailable; the timeout is now 1000ms and covered by a 300ms regression test.
- **Windows cleanup races** — provisioning harness cleanup is bounded-retry and best-effort,
  so a transient file lock no longer fails the suite; Windows timing-sensitive tests retry
  at most twice while persistent failures still fail.
- **Settings smoke assertions** — aligned with the current IA (`Integrations`, `Add agent`,
  active tab order) and the updated security/about layout.

### Verification

- Main CI run `43376114600` passed Linux build/test/lint (including Console UI smoke),
  Windows build/test/lint, DSH E2E, desktop smoke, semantic recall and WAN NAT.
- Packaging dry-run run `43377170059` passed verify, the eight npm tarballs, Hermes bundle,
  macOS/Windows/Linux desktop builds and the full DSH E2E matrix. Publish, visibility and
  GitHub Release were correctly skipped; no registry or Release mutation occurred.
- `verify:console` passed; the headless Console UI smoke covers the settings v2 layout,
  security cards, About device, responsive breakpoints, bilingual copy and reduced motion.
- The formal `release/v0.3.4` run reruns the same gate before publishing. Desktop packages
  remain unsigned.

## [v0.3.2] - 2026-11-06

Memory Runtime stability release. It makes lifecycle, local data, detail evidence,
checkpoint revisions, host failure states and diagnostics match the documented contract.
It also includes Fleet black-box orchestration (capability/role cards, immutable plans,
routing, join/MR) and the unified executor/adapter layer with the public OpenChamber runner.
The public MCP surface stays at 29 tools, the graph/event/sync formats are unchanged, and
there is no new host, model source or public `runtime_*` tool.

### Fleet orchestration

Fleet black-box task orchestration (P1–P6). Internal capability/role cards and immutable plans
stay inside Fleet; the human Console and the 16 task methods keep their existing shape.

#### Added

- **Capability cards** — device-signed `agent_capability_card` internal nodes compiled from fleet config, executor registry and runtime, with tombstone/version monotonicity and an internal daemon write/read path (`/app/capability-cards`, `/app/nodes`).
- **Plan + materializer** — immutable, versioned `task_plan` internal nodes, deterministic root/step task IDs, DAG validation, idempotent materialization, restart recovery, and `task_status.plan` progress without new MCP methods or UI.
- **Route + policy + why** — hard filters (authorization, policy, executable, health, capability, payload, online, capacity), deterministic rendezvous tie-break, `NO_TARGET`/`blockedBy`, assign-only behavior, and an additive assigned-step route audit in `task_status.plan`.
- **Join + MR gate** — `join.mode="all"` only, subtree/acceptance completion, exactly one MR per root plan, v2 retry with explicit `reuse`, plan/step cancel cascades, and `PLAN_RETRY_REQUIRED` for plan-owned tasks.
- **Role cards (shadow)** — rule-first `agent_role_card` internal nodes with safety-tag allowlists, confidence/evidence refs, default shadow mode, and optional enabled soft ordering that never authorizes or hard-filters.
- **Daemon internal verified-card read path** — `GET /app/peers` exposes only sync-authenticated online peer public keys, so a daemon coordinator can verify remote capability-card signatures; old daemons keep the previous fail-closed behavior.
- **P6 acceptance script** — `npm run verify:fleet:p6` runs a five-node embedded loopback plan E2E (branches → join → pre-MR → MR → root) plus dual-daemon card sync/plan collaboration, with fault injection for duplicate delivery, restart, cancel and v2 retry.
- **Unified Fleet executor/adapter layer** — `BaseExecutor` + `ExecutorAdapter` now own concurrency, timeout/AbortSignal, env allowlist, output truncation, error normalization and optional health; `CommandAgent`, Hermes and the OpenChamber public runner use the same layer, and unknown agents still fail closed.
- **Public OpenChamber runner** — `kind=openchamber` now targets `OpenChamberRunnerAgent` and the loopback runner from `@mebular/opencode-plugin/fleet-runner` (`POST /v1/run-once`), discovered through `$MEBULAR_HOME/openchamber-runner.json`. The runner is disabled by default, binds loopback only, authenticates with a per-process bearer token, and exposes `GET /health`. The private bridge/seam implementation and its docs are removed. Real OpenChamber host E2E is now covered by `npm run verify:openchamber:runner` (real `opencode serve` + real runner plugin + fake OpenAI model).
- **Fresh-session invariant** — one Fleet task is one new session: resume/continue/attach flags are rejected in `baseArgs`/`promptArgs`, and the OpenChamber runner rejects a caller-supplied `sessionId` while creating a new session per request.
- **DSH, OpenCode and Claude Code adapters** — `DshHeadlessAgent` (`dsh --profile headless`, stdin by default), `OpenCodeAgent` (`opencode run`) and `ClaudeCodeAgent` (`claude -p`), each with argv/stdin prompt modes and a non-sensitive `<command> --version` health probe.
- **Agent auto-detection** — `fleet quickstart` / `fleet join` probe PATH in a fixed order (`hermes` → `dsh` → `opencode` → `claude`) and add OpenChamber only when `<MEBULAR_HOME>/openchamber-runner.json` already exists, falling back to `echo` only when nothing is found. Cursor and Claude Desktop are never auto-detected and remain dispatch-only.
- **Executable routing metadata** — Agent directories, capability cards, `task_targets`, and route hard filters now expose `executable` (boolean), `executionMode` (`cli|http|json-rpc|in-process`) and optional advisory `health`; explicit `executable=false` or `health.status="unavailable"` is rejected, while legacy records missing these fields stay compatible.

#### Security and reliability

- **Role-card read sanitization** — embedded, daemon and remote legacy cards rebuild `summary` on read; `agent` and `provenance` accept only safe tokens; direct summary providers must match the local device.
- **Superseded-version finalization** — old roots are finalized instead of dangling: missing roots are recreated with `SUPERSEDED_BY`, pending MRs are never withdrawn, and terminal MR receipts converge old/current roots deterministically.
- **MR/cancel semantics hardened** — pending MR cancel is covered, terminal MRs are never withdrawn, and concurrent materializers converge on one logical MR via deterministic event IDs.
- **No new human UI or MCP methods** — navigation/pages/settings are unchanged; plan/card/role stay out of memory lists, domain counts, search and the star-map fleet SSE.

#### Changed

- **`CommandAgent` prompt defaults** — a command agent now appends the prompt as the final argv element by default (`promptMode: "arg"`); `promptArgs` is treated as fixed arguments inserted before the prompt, and `promptMode: "stdin"` writes the prompt to stdin. The legacy function form of `promptArgs` still returns the full argument list. There is no `{prompt}` placeholder substitution and no config-level `env` field.
- **Plan owner/MR readiness** — `isPlanOwnerExecutableAgent` is now enforced before writing any plan/root: `echo`, `board` (including `kind=echo`) and a `command` agent without a command are rejected with `PLAN_POLICY` + `PLAN_OWNER_UNEXECUTABLE`. `fleet doctor` reports `plan owner 就绪` (WARN when only placeholders) and FAILs a `defaultAgent` that points at an unexecutable agent. Doctor readiness is static config validation; it does not run per-agent `--version` health probes.
- **Adapter health semantics** — `executable` is a static derivation from config/kind (not proof that a CLI is installed). `health` is an optional advisory snapshot; only an explicit `unavailable` is a route hard filter, and capability cards are not withdrawn automatically when a probe fails. The OpenChamber runner reports `GET /health`; when the discovery file is missing or stale it is `unavailable` and fails closed.

#### Fixed

- **DSH panel version label** — the panel header now shows the installed `@mebular/dsh-plugin` package version (`pluginVersion`) instead of the running Mebular runtime version, so updating the plugin updates the label. The runtime version remains available in the header tooltip when it differs.
- **OpenChamber runner host contract** — `fleet-runner.js` now exports the OpenCode V2 definition shape (`{ id, setup }`), reads plugin options from `ctx.options`, and adapts the host `ctx.session` service (`create`/`prompt`/`wait`/`context`/`interrupt`) instead of assuming an SDK `ctx.client`. The default export was previously rejected by the real host, and even with the correct shape it had no `client.session.*` to call. Each request still creates a new session and returns the final assistant text.
- **Stats count semantics** — `stats.count` now excludes internal objects, `memoryRecords` counts only known memory node types, and `internalObjects`/`internalKinds` expose internal-object totals separately.
- **Default MCP plan owner** — `task_submit.plan` now uses a plan-specific agent (`ctx.agent` / `config.defaultAgent` / first configured agent) for the default `board` placeholder owner, so the owner and MR executor are actually runnable. The final `planAgent` must be a real `config.agents[].name`; `defaultAgent` is validated against the agent list. Empty/ghost agent configurations fail closed with `PLAN_POLICY` + `PLAN_OWNER_UNEXECUTABLE` before writing plan/root; the same guard rejects `echo`/`board` and a `command` agent without a command as owner/MR. Ordinary task defaults remain `board`.
- **CR-003 internal endpoint whitelist** — the approved internal app endpoints (`/app/nodes`, `/app/capability-cards`, `/app/plans`, `/app/role-cards`, `/app/peers`) are documented as the only allowed internal HTTP surface; no public MCP/UI/TaskEvent changes. Capability-card writes now honor `writesEnabled` and reject non-object bodies; card runtime/provenance source are restricted to safe tokens.
- **`/app/nodes` internal-object guard** — the raw debug write path now rejects `metadata.internal=true`, `agent_capability_card`, `agent_role_card` and `task_plan` with `403 internal_object_write_forbidden`; internal objects must use their dedicated endpoint. `GET /app/nodes` still omits role-card originals.

#### Verification

- **OpenChamber runner real-host E2E** — `npm run verify:openchamber:runner` starts a real `opencode serve` in an isolated temp HOME/XDG/`MEBULAR_HOME`/`OPENCODE_CONFIG`, loads the real `@mebular/opencode-plugin/fleet-runner` plugin, creates a sentinel session with real `opencode run`, then executes one Fleet task through `OpenChamberRunnerAgent`. It asserts a new session id, the fake model reply, an unchanged sentinel context, 400 on `sessionId`, 401 without/with a wrong token, discovery `0600`, and fail-closed missing/wrong-token discovery. Verified on `opencode v2.0.29` and `v2.2.5`; the LLM is a fake OpenAI-compatible provider, not OpenChamber Desktop UI.
- **P6 evidence** — [0.3.0 Fleet orchestration P6 E2E and regression evidence](docs/quality/0.3.0-fleet-orchestration-e2e.md) records the 21/21 `verify:fleet:p6` run, full Jest results, Console UI smoke, daemon verified-card path and explicit known limits.

#### Notes

- **Real host smoke remains open** — DSH and Claude Code are not installed on the evidence machine, so their adapters have fake-CLI tests only; OpenCode has its real `opencode v2.0.29` `--version` health verified but no real `opencode run` task smoke. OpenChamber runner now has a real `opencode serve` host E2E (`verify:openchamber:runner`); that is not an OpenChamber Desktop UI test and does not touch real user sessions. Fake CLI/runner tests are not real host E2E and must not be reported as such.
- **P6 real-network scope** — the five-node P6 E2E uses in-process `InMemoryHub` loopback plus a deterministic event bridge to isolate orchestration from anti-entropy scheduling. Real libp2p evidence remains limited to `verify:fleet:tasks` (two nodes) and `verify:daemon:cluster` (dual daemon, two nodes); `routing-e2e` also uses embedded loopback and is not counted as real-libp2p evidence. This release does not claim a real three-plus-node plan E2E or five-node real-WAN performance.

### Added

- **Explicit dormant lifecycle** — managed, attached and manual sidecars now have separate ownership and disable semantics. Managed disable stops only the MCP-owned child; attached/manual disable revokes capability and detaches without killing or replacing the operator's process. Disable never flushes queued writes. A clean disable publishes `mode=mcp` / `state=stopped` and rejects new work with `409 mode_mismatch`; if dormancy cannot be confirmed, status is visibly `degraded` / `disable_incomplete`.
- **Detail lifecycle and evidence association** — settled details use `raw_chunk`, `message`, `tool_output` or `document_slice`, with role/detail-kind retention (`conversation` 30 d, `tool_output` 7 d, `document_slice` 90 d, explicit `pinned`). Multi-domain extraction links only the supporting evidence, and checkpoint graph references are validated for existence, expected type, live state and same domain. Bounded idle maintenance now covers staging, traces, cache, outbox and dead entries; cleanup is dependency-aware.
- **Checkpoint high-water and honest views** — checkpoint revisions remain monotonic after delete/expiry, GET exposes `highWater`/`latestRevision`, and pending vs last-committed views stay separate. A 202 checkpoint is `pending` with no committed revision; only graph confirmation can mark it committed. `includeSelf=true` consumes the current same-agent SelfRecord in `self → checkpoint → compact/fragment` order, with explicit degraded reasons for read/staleness failures and no fabricated empty success.
- **Host reliability alignment** — DSH now separates accepted/pending/queued/committed/partial states, honours 429 `Retry-After`, applies recall/write cooldown, orders checkpoint revisions and never treats 202 as committed. Hermes persists checkpoint pending in its existing durable spool, replays it after restart, treats `sync_max_attempts` as a real terminal bound, preserves mode-mismatch pending work, and keeps bounded `dead-pending`/orphan/quarantine diagnostics. OpenCode re-subscribes after event-stream disconnect with bounded deduplicated replay, distinguishes pending/queued/partial/committed, and keeps request-only injection and no durable host spool.
- **Operations surface** — sanitized JSONL logs under `<dataDir>/logs/runtime.jsonl`, `mebular memory-runtime logs`, `doctor` (recent errors, restart reason, capability/model state, staging/cache/outbox/dead counts and ages, disk use, conflicts and ambiguous operations) and `outbox list|show|rebuild|purge`. Diagnostics never contain tokens, message bodies or the real home path.
- **v0.3.2 verification artifacts** — a real graph/capability/sidecar count-audited scale harness (1k/2k/10k) with failure/interruption injection, and a concise [v0.3.2 verification matrix](docs/quality/0.3.2-verification.md) recording test counts, host boundaries, upgrade/rollback evidence and pending items.

### Changed

- **Transport success no longer implies settlement** — `accepted`, `pending`, `queued`, `committed`, `failed`, `dead` and `degraded` have separate meanings. HTTP 202 means only pending/queued; `queued:true` requires a durable record; HTTP 200 with `extraction.status:'failed'` is failed; partial record/detail writes are reported as partial. Retry acceptance and capability health never create committed state.
- **Disable and restart semantics** — disabling immersive stops admission, replay and model work without flushing; external attached/manual processes remain operator-owned. Re-enable requires fresh authorization/discovery and resumes idempotent replay only then. MCP restart no longer leaves a stale enabled snapshot or unlinks discovery from read-only status paths.
- **Checkpoint and detail boundaries** — `expiresAt=0` means no authoritative checkpoint expiry; `retention.checkpointDays` applies only to local cache. Checkpoint/detail deletion is online-only and does not cascade to related records. Deleting a graph object still is not physical erasure: event history, tombstoned nodes, peer snapshots, host copies and the idempotency ledger remain disclosed copies.
- **Host documentation and status vocabulary** — DSH/OpenCode no longer describe a 202 or a queued handoff as committed; Hermes no longer says auth/mode errors drop spool items. Lightweight mode is described as zero immersive side effects, not zero listeners or timers.

### Fixed

- **False committed states** — DSH, Hermes and OpenCode no longer turn a 202/pending/queued response into a committed record or checkpoint. Pending and last-committed checkpoint views no longer overwrite each other.
- **Offline recovery** — queued work keeps its stable idempotency key across restart; ambiguous timeouts remain outcome-unknown and require authoritative readback; staging expiry first fails dependent work instead of silently losing details. Offline Compact no longer commits a title-only placeholder; it fails or replays with a real body and source hashes.
- **Lifecycle leaks** — a sidecar can no longer keep accepting ingest/recall after capability or discovery revocation, create new outbox/staging work while draining, or be woken by a cached credential from the previous generation.
- **Graceful close drain** — MCP close no longer force-closes active HTTP connections before they can answer; an already-admitted config PATCH can return its contract `409` instead of a socket error, while over-budget sessions are still force-closed at the close deadline.
- **Detail association** — recall now queries all canonical detail kinds, so `tool_output` and `document_slice` details are expandable instead of incorrectly reporting `detail_pending_sync`; this fixes the P1 gap observed by the historical 1k benchmark.
- **Capability idempotency single-flight** — concurrent requests with the same composite idempotency key and body now join one in-flight execution instead of both writing; the same key with a different body returns `409 idempotency_conflict`, and failures release the in-flight entry for a later retry. This closes the timeout-retry duplicate-write race that produced 23 extra `MemoryRecord`s in the original 10k benchmark.
- **Host cleanup and bounds** — Hermes spool replay and dead/quarantine recovery are bounded and restart-safe; DSH and OpenCode drop interrupted non-durable work visibly; OpenCode event disconnect resumes with bounded backoff; outbox/dead cleanup and disk diagnostics run while alive and idle.

### Verification

- **Recorded integration test line (2026-11-06)** — `npm test -- --runInBand` passed 307 suites (1 skipped, 308 total) / 3,389 tests (1 skipped, 3,390 total), 0 failed, on `release-prep/v0.3.2` after the version bump (same product behaviour as merged `535f44f`). WP1 lifecycle/privacy: 177 tests. WP3A object/context: 147 tests. These counts are not copied from the historical 0.3.0 report.
- **Coverage** — `npm run test:coverage -- --runInBand` reproduced 307 suites / 3,389 tests at statements 89.16% / branches 77.92% / functions 90.26% / lines 92.20%. The first default-parallel coverage run had six resource-contention timeouts (including a CLI `degraded` case and ingest/perf); the serial rerun is the recorded result. Sidecar coverage: 27 suites / 327 tests, statements 78.31% / branches 68.61% / functions 83.13% / lines 81.87%.
- **Host and immersive** — all four host E2E suites exited 0: DSH 115, Hermes 57, OpenCode 41 and OpenCode checkpoint recovery 32 (plus DSH 330 adapter/unit, Hermes 94 Python behavior and OpenCode 106 plugin tests). The OpenCode host gate used a temporary-HOME `opencode v2.2.0` installed with the official V2 installer because the machine default 2.0.29 is below the plugin's `>=2.2.0` requirement; the gate ran through PATH and the user environment was not changed. Immersive journey: 84 passed, 0 failed, 0 defects. DSH memory runtime: 37 passed; DSH negative control passed.
- **DSH E2E and packaging** — the CI DSH matrix (minimum/latest/node22/memory-runtime/checkpoint-recovery) passed. On this macOS host the local minimum run was 8/9 scenarios / 200/211 checks; the only failure, `managed-cli-missing` (11 checks), is environment-blocked by the installed `/Applications/Mebular.app` 0.2.4 and is not counted as a pass. `verify:mcp:publish`, `verify:opencode:publish` (including the exported `fleet-runner.js`), `verify:hermes:package` and `verify:dsh-plugin` passed; the DSH packaging check passed 207/207.
- **Release dry-run** — `workflow_dispatch` run [42160944742](https://github.com/Windsander/Mebular/actions/runs/42160944742) on `release-prep/v0.3.2` (`379b338`) passed verify/SSOT/build/lint/coverage, the 8 npm tarballs, Hermes bundle, DSH matrix and macOS/Windows/Linux desktop builds. Publish, visibility and GitHub Release jobs were skipped; no npm or Release mutation occurred.
- **Published** — the formal release workflow [42168866032](https://github.com/Windsander/Mebular/actions/runs/42168866032) passed on `118028a`; all eight npm packages are visible at `0.3.2` and the [GitHub Release](https://github.com/Windsander/Mebular/releases/tag/v0.3.2) contains the macOS DMG, Windows NSIS, Linux AppImage/deb, Hermes bundle and `SHA256SUMS.txt`.
- **Scale** — the final 10k run passed on merged SHA `c37e74b` (includes the `ca2193e` idempotency single-flight fix): 10,000/10,000 records and details, 0 non-seed extras, 0 missing seed IDs, 200/200 reads, 100% detail-expand coverage and clean cleanup. Seed wall time was 4,759.8 s (2.10 records/s); batch p50/p95/p99 were 52.13/71.50/95.15 s; recall/context p95 were 148.62/152.72 ms and expand p95 was 7.56 ms. The 1k and 2k count audits also passed with 0 extras, and the post-fix race probe was `not-reproduced` (100/100 in both probes). 6/6 failure/interruption injection scenarios passed. See [the scale report](docs/quality/0.3.2-scale-benchmark.md).
- **Upgrade/rollback** — a sequential single-home v0.3.0 → v0.3.2 → v0.3.0 drill passed (11/11 seed, 30/30 upgrade, 25/27 rollback, 0 non-informational failures); old records, details, Compacts, checkpoints and self records remained readable and the graph/event log were not rewritten. This does not cover mixed versions or a 0.2.4 direct path. See the [verification matrix](docs/quality/0.3.2-verification.md).
- **Docs** — `npm run check:docs`, `npm run check:i18n` and `git diff --check` pass after this documentation change.
- **Real-model canary and remaining pending items** — the canary passed for Qwen3-4B Q4_K_M on macOS x64 with a test-only mirror base URL: 2,497,280,256 bytes downloaded, official size/SHA-256 verified, llama.cpp b12017 started, and extract/summarize/planQuery returned non-degraded results. It does not prove the default Hugging Face transport, other packs/platforms, model quality or real-host + real-model injection. Still pending: real-host + real-model prompt injection, recall-quality metrics, the DSH `managed-cli-missing` environment limitation, 0.2.4 direct upgrade/rollback and mixed-version concurrency. See [the model smoke report](docs/quality/0.3.2-model-smoke.md).

### Notes

- **No migration / same-version boundary** — 0.3.0 and 0.2 nodes, events, namespaces, tags and IDs keep their values and are not rewritten. Run the same version on every device; there is no compatibility layer or mixed-version window. The v0.3.2 drill covers only the sequential v0.3.0 → v0.3.2 → v0.3.0 path, not mixed-version concurrency or a direct 0.2.4 upgrade/rollback.
- **Stop before changing packages** — run `mebular memory-runtime stop` explicitly. Unsettled staging/outbox entries are device-local, are not migrated or guaranteed to settle, and are discarded with `<home>/memory-runtime/`. Settled details remain graph objects and synced peer copies remain subject to normal retention/deletion.
- **Erasure and host copies** — graph deletion is not physical content erasure. DSH's durable `session.v4.jsonl`, Hermes' `queue.jsonl`, model-provider logs and offline peer snapshots are outside Mebular's physical-erasure guarantee. Mebular only synchronizes cooperative tombstones.
- **Logical identity and strict evidence** — `agentId`, actor and task participation are assertions, not authentication. Checkpoint evidence must exist, have the expected type, be live and be in the same domain; cross-domain or dangling references fail rather than commit.
- **Scale/model honesty** — the 10k benchmark passed on `c37e74b` with 10,000/10,000 records/details and 200/200 reads; its single-host, non-idle timings are not an SLA. The v0.3.2 real-model canary passed only for Qwen3-4B Q4_K_M on macOS x64 with a test-only mirror base URL (2,497,280,256 bytes, official SHA-256 verified, llama.cpp b12017, non-degraded extract/summarize/planQuery); the default HF transport, other packs/platforms, model quality and real-host + real-model injection remain unverified. The historical 0.3.0 model smoke is not a 0.3.2 canary.

## [v0.3.0] - 2026-10-30

Memory Runtime release. Mebular can now run recall, extraction, compaction and task
checkpoints for a host while keeping the same graph, signed events, sync and cloud.
The MCP surface stays compatible at 29 tools; every runtime capability is opt-in.

### Added

- **Memory Runtime sidecar** — a separate `@mebular/memory-runtime` process exposes `/memory-runtime/v1` (status, ingest, recall, context, checkpoints, compaction, self records, trace feedback and model orchestration). All durable writes go through the internal MCP capability API (`/internal/memory/v1`) into the existing graph and event log; no new event type or sync wire protocol is introduced.
- **Two access modes** — lightweight `mcp` (default) and immersive `immersive` (opt-in). Mode is device-local. Switching changes processing only: it does not migrate, copy, rewrite or delete nodes. Lightweight mode starts no sidecar, opens no sidecar port and creates no sidecar files.
- **Runtime object model** — `MemoryRecord` reuses existing entity/fact/episode/skill nodes; `Compact` is a derived graph summary with source IDs and stale detection; `ContextCheckpoint` has revisions and leases and always goes through capability; `SelfRecord` is shared per logical agent and hidden from ordinary queries. An unsettled `RawChunk` is local staging under `<home>/memory-runtime/`; once settled it is a `DetailRecord` (`detailKind='raw_chunk'`) in the graph and event log and syncs by domain subscription during retention. `RecallTrace` remains local and never enters the graph, events or sync.
- **Four model sources** — built-in `heuristic` rules (default, offline), curated local Qwen packs, host-provided `CandidateRecord`s, and one explicitly allowed OpenAI-compatible API. The runtime never reads host credentials, calls a host model or switches providers on its own; failures fall back to heuristic with `degraded` status and warnings.
- **Curated local Qwen** — Qwen3 8B as the default pack, 30B-A3B for high-end MoE, 14B for high quality and 4B for low-memory devices. Packs are downloaded and selected explicitly, verified by manifest/checksum, run through a loopback `llama-server`, and are never installed or updated silently. `mebular models list|status|install|import|select|remove|start|stop|test` manage them from the CLI.
- **Model credentials and API safety** — API keys are stored only as `env:`, `keychain:` or `file:` references; plaintext keys never enter config, graph metadata, events, logs, Console or status. URLs reject non-HTTPS endpoints (loopback HTTP excepted), userinfo and cloud-metadata addresses; file keys must be private.
- **Console Memory Runtime settings** — Settings exposes memory mode and sidecar/model status; Advanced exposes model source plus curated local-pack download/selection/removal. It does not provide editors for API `baseUrl`/`model`/`keyRef`, raw capture or trace retention. Status, active model, degraded reasons and counts are exposed without secrets.
- **Internal-object governance** — `compact`, `context_checkpoint`, `self_record`, `detail_record` and defensive `raw_chunk`/`recall_trace` are hidden from default `memory_*` results, graph traversal and the Console memory list; `includeInternal=1` is admin-only. `memory_delete`/`memory_archive` reject internal objects and leave them to capability admin endpoints.
- **DSH Memory Runtime bridge** — discovery-following `memoryRuntime` with recall on the first step of a new human turn, batched event ingest with retries and idempotency, compaction checkpoints, optional tool hiding with a governance allowlist, and optional idle maintenance using the current DSH session model. Without usable sidecar discovery it sends no sidecar HTTP requests, but the installed plugin still has its ordinary MCP/panel timers and may keep bridge discovery/feature listeners to follow mode changes. On DSH 0.2.1-rc.2, model-visible recall leaves a source-tagged snapshot in durable `session.v4.jsonl`; Mebular retention/deletion does not erase that host-owned copy.
- **Hermes MemoryProvider and companion** — `integrations/hermes/mebular-memory` adds automatic recall and turn/compaction ingest to Hermes while leaving built-in `MEMORY.md`/`USER.md` active and untouched. The optional `mebular-companion` uses Hermes `ctx.llm` to submit host candidates, separately from the single external-provider slot. The GitHub Release also ships `mebular-hermes-plugins-<version>.tar.gz` with `install.sh` (no PyPI; provider installed as `plugins/mebular`, existing directories backed up).
- **OpenChamber / OpenCode integration** — Mebular's MCP path writes only the shared OpenCode `mcp.servers.mebular` entry and never OpenChamber's managed config. The opt-in `@mebular/opencode-plugin` adds request-only `<mebular_memory trust="untrusted">` recall, event ingest and compaction checkpoints for OpenCode >= 2.2; OpenChamber native memory is detected read-only and is never imported, replaced or dual-written.
- **Documentation** — new English/Chinese [Memory Runtime guide](docs/guides/MEMORY_RUNTIME.md) covering modes, model sources, sidecar discovery, local data, privacy, troubleshooting and the 0.2 upgrade path; Hermes and OpenChamber integration guides, and an updated DSH guide covering modes, model sources, tool surface and boundaries.

### Changed

- **Default behaviour is unchanged** — a fresh or upgraded install stays in lightweight MCP, uses heuristic rules, captures no raw conversation and calls no model. Existing MCP/CLI/Console read paths keep their 0.2 results.
- **MCP surface is frozen** — the 29 `memory_*` / `task_*` tools keep their names and semantics; no `runtime_*` MCP tools are added. Runtime capability is HTTP-only, and CLI `mebular tools` still reports the same surface.
- **Memory Runtime configuration is device-local** — MCP only owns `memoryRuntime.*` lifecycle keys; sidecar settings (model packs, API credentials, raw/trace retention) live in `<home>/memory-runtime/config.json` and do not enter shared memory or sync. SelfRecord and Checkpoint always go through capability with logical `agentId` filtering.
- **Internal objects are filtered by default** — default queries, graph traversal and the Console memory list skip `metadata.internal=true` and reserved `__*` namespaces. Older clients see ordinary 0.2 data.
- **OpenChamber reuse** — OpenChamber is treated as an OpenCode host: one global MCP entry, read-only native-memory detection, and no writes to `opencode.managed.json` or per-instance copies.
- **Release train** — all eight npm packages (including the isolated DSH plugin) and the desktop app are aligned at `0.3.0`.

### Fixed

- **OpenCode JSON-encoded content** — message text arrived as a JSON string (for example `"\"Remember ...\""`), so recall and heuristic extraction could miss ordinary memories. The plugin now unwraps the encoded content before building queries and ingest chunks.
- **Runtime credential and URL handling** — model base URLs are normalized and unsafe forms rejected before a request; key files with group/other read permission are refused; status reports only `configured`/`source`, never key material or model response bodies.
- **DSH runtime auth and delivery** — bearer 401/403 and retryable ingest failures are surfaced as warning/status instead of being silently dropped; retries reuse one `requestId`/`Idempotency-Key`, and dispose cancels pending backoff.
- **Internal-object leakage** — runtime nodes are defensively excluded from default memory queries, history, profile, skills, graph and Console lists even if they are written directly to the graph.

### Verification

- **Historical sidecar acceptance** — [0.3.0 Memory Runtime acceptance report](docs/quality/0.3.0-memory-runtime-acceptance.md) records a 2026-10-30 run at `c71e811` with a real sidecar and fake capability: heuristic only, no model, no external network, and no real MCP/core, host or cross-device sync. Its missing-detail fixtures do not redefine the final boundary: settled details are domain-shared graph objects. This is not a new result for the final release SHA.
- **Historical three-host E2E** — the recorded 2026-10-30 run is 83/83 DSH, 37/37 Hermes and 38/38 OpenCode checks, not a rerun at the final release SHA. DSH and OpenCode run real host processes/adapters against a real `/memory-runtime/v1`, capability API and graph; Hermes runs the real provider through the repository's `agent.memory_provider` stub, not a real Hermes process. DSH uses a deterministic test LLM and OpenCode a fake OpenAI-compatible provider; all use temporary homes and heuristic extraction, with no real LLM. See [`tests/integration/host-e2e/README.md`](tests/integration/host-e2e/README.md) for covered paths and explicit boundaries.
- **Historical real-model smoke** — [the model smoke report](docs/quality/0.3.0-model-smoke.md) covers only Qwen3-4B Q4_K_M with llama.cpp b12017 on macOS arm64, using real download/install/inference primitives and a test `node:https` transport. It does not cover other packs/platforms, the MCP/Console/host journey or cross-device sync, and was not rerun at the final release SHA.
- **Sidecar and host suites** — sidecar, inference, Console, DSH, Hermes and OpenChamber coverage lives in `packages/memory-runtime/tests`, `tests/mcp`, `tests/console`, `tests/dsh`, `tests/opencode-plugin` and `tests/integration/host-e2e`.
- **Eight-package release train** — seven lockstep packages (`core`, `service`, `skill`, `mcp`, `fleet`, `memory-runtime`, `opencode-plugin`) plus the isolated `dsh-plugin` job share `0.3.0`; verify produces eight npm tarballs plus the Hermes plugin tarball, and the visibility gate checks all eight npm packages and `dist-tags.latest`. `verify:hermes:package` installs the Hermes bundle into a temporary `HERMES_HOME`, checks both Python entry points, and verifies backup/rollback behaviour.
- **Docs** — `npm run check:docs`, `npm run check:i18n` and `npm run check:cleanliness` pass.

### Notes

- **No migration / same-version boundary** — 0.2 nodes, events, namespaces, tags and IDs are read as legacy data and are not rewritten. This data-retention statement is not mixed-version support: every device must run the same version, with no compatibility layer or mixed-version window.
- **Stop and downgrade scope** — explicitly run `mebular memory-runtime stop` before changing package versions or retiring immersive mode; disabling a host adapter alone does not stop the sidecar. Unsettled staging/outbox entries stay local, are not migrated or guaranteed to settle, and are discarded if `<home>/memory-runtime/` is deleted. Already-settled details remain graph objects, and copies already synced to peers remain subject to normal retention, deletion and tombstone sync. Keeping the graph and stored internal objects is not an accepted full 0.3-to-0.2 rollback path or permission to run mixed versions.
- **Scope limits** — 0.3 remains one cloud and one user. `agentId` is an assertion, not authentication; SelfRecord/Checkpoint isolation is logical, not cryptographic; `memory.read` is cloud-wide and namespace ACLs are not included. Deletion remains cooperative, so an already-synced copy on an offline peer may survive until reconnect.
- **No bundled model** — local Qwen packs are explicit downloads with their own licenses. No model or API key is shipped, and immersive conversation-detail collection/sync is off by default.

## [v0.2.4] - 2026-10-29

Agent adoption and Skill deployment release. All six npm packages and the desktop app
ship as `0.2.4`; no runtime protocol or data-format changes are included.

### Added

- **Skill as a deployment artifact** — `connectClient`, App initialization, daemon startup, `mebular init`, and the `fleet --daemon` service path now ensure `mebular-memory` and `mebular-tasks` for detected clients. Installs include the `mcp/` fragments and a managed manifest.
- **Settings · Common “Auto repair”** — one-click, confirmed repair of detected assistant MCP entries and Skills. Failures are reported per client with redacted, expandable details.
- **All folder-based Agent targets** — OpenChamber/OpenCode, Hermes, Claude Code, Cursor and DeepSeek Harness each get their own detected global Skill directory; Claude Desktop remains a zip/UI upload flow.
- **Agent routing hints** — all 29 MCP tools now start their descriptions with “何时用”, and the MCP server publishes global `instructions` for routing and memory/task discipline.
- **SETUP runtime detection** — the agent playbook recognizes `runtime.json` + `/healthz` first, so an App runtime without a PATH CLI is not treated as uninstalled.

### Changed

- User-modified or unmarked Skills are preserved by default; only an explicit “Auto repair” force-overwrites the managed client assets.
- The locked settings page no longer duplicates “New cloud / Join cloud”; those actions stay in the top bar, while the settings page keeps diagnostics and guidance.
- Dependency maintenance: electron-builder and `@modelcontextprotocol/server` bumps.

### Fixed

- Managed-Skill cleanup now rejects absolute paths, drive letters, backslashes, empty segments, and `.`/`..` segments, preventing force repair from deleting files outside the Skill directory.
- `repair-api` Windows CI uses a real `.cmd` test double; `runtime.json` parsing no longer depends on Node being on PATH.

### Verified

- PR #288 required checks: 8/8 passed, including Windows, build/test/lint, desktop smoke, WAN NAT, semantic recall, and real DSH E2E minimum/latest/Node 22.
- PR #290 required checks: 8/8 passed; target matrix covers OpenChamber/OpenCode, Hermes, Claude Code, Cursor and DSH.
- Local gates for the target matrix: `verify:mcp:skill`, `check:docs`, `check:i18n`, and the target-matrix Jest suites.
- Packaging dry-run [run 40829880252](https://github.com/Windsander/Mebular/actions/runs/40829880252) passed: verify + 6 tarballs, macOS/Windows/Linux installers, and real DSH E2E minimum/latest/Node 22.
- Real Agent E2E: OpenCode 2.0.29 with DeepSeek Flash loaded `mebular-memory`, called `memory_write` and stored a preference; a new session then called `memory_query`/`memory_profile` and recalled it. Temporary HOME only; real user data untouched.
- App 0.2.4 packaged runtime boots and reports `0.2.4`; auto-install requires an initialized cloud and was validated through the packaged runtime + OpenCode path.

## [v0.2.3] - 2026-10-28

Identity-focused maintenance release. All six npm packages and the desktop app
ship as `0.2.3`; no runtime protocol or data-format changes are included.

### Changed

- **Identity contract** — `<storagePath>.identity.json` is now the sole authority for `deviceId` / `deviceName`. New configs write neither field, and all CLI, App, DSH and fleet read paths resolve the device identity from the identity file.
- **Transparent legacy recovery** — a valid identity with legacy `config.deviceId` / `deviceName` values is backed up to `config.json.identity-legacy.bak`, the stale fields are removed atomically, and startup continues without user interaction.
- **Shared preflight** — `init`, provision create/restore/join, and runtime startup use the same `home-identity` contract. Invalid or inconsistent identity is reported as `identity_invalid` / `identity_store_occupied` instead of an opaque `unreachable`.
- **No new App/DSH UI** — the common repair path is automatic; only an invalid identity fails closed.

### Fixed

- **`mebular init` identity handling** — an existing identity wins; conflicting `--device-id` is rejected; a root identity with a missing or invalid user master key now fails with `IDENTITY_TRUST_ROOT_MISSING` / `MASTER_KEY_INVALID` before touching config. Delegated identities do not require a root key.
- **No silent rekey** — a missing identity over a non-empty store fails with `IDENTITY_STORE_OCCUPIED`; an existing identity with a missing trust root fails closed and never generates a new master key.
- **Join safety** — `provisionJoinInto` and `fleet.joinWithToken` refuse to issue a new identity over existing store data.
- **Fleet and status consistency** — profile, fleet, admin and CLI status paths derive device identity from the identity file instead of legacy config fields.

### Verified

- Full Jest — **210 suites / 2153 tests passed**.
- Runtime coexistence — **13 scenarios / 153 checks passed**.
- Real DSH E2E — minimum, latest and Node 22 minimum passed.
- `verify:console` / `verify:onboarding` / `verify:daemon` / `verify:config` passed.
- Packaging dry-run — [run 40649283781](https://github.com/Windsander/Mebular/actions/runs/40649283781) passed: verify + 6 tarballs, macOS/Windows/Linux installers, and real DSH E2E minimum/latest/Node 22 minimum.

## [v0.2.2] - 2026-10-27

Patch release focused on DeepSeek Harness Desktop integration. All six npm
packages and the desktop app ship as `0.2.2`; no runtime protocol or data format
changes are included.

### Changed

- **DSH panel header** — the header now matches the DSH 52px top strip, keeps a safe left inset, uses compact icon actions for Open Console/Refresh, and is a draggable window region with no-drag action buttons.
- **DSH cloud actions** — the embedded Console now exposes its cloud actions in a compact upper-right bar: New Cloud/Join Cloud while locked, then Join Cloud/Invite Device after initialization. The duplicated onboarding card is hidden in the embed.
- **DSH runtime hint** — the repeated keep-running row is removed from the plugin panel; shared-runtime service configuration remains in Console settings.

### Fixed

- **DSH Desktop Console white panel** — `?embed=dsh` now allows the exact `dsh-app://app` Desktop ancestor in addition to loopback HTTP ancestors; ordinary Console requests keep `frame-ancestors 'none'`.
- **DSH locked-state navigation overlap** — the redundant locked banner no longer covers the right-side Console navigation.
- **DSH collapsed-sidebar overlap** — the panel header reserves DSH's floating sidebar controls.
- **DSH action wrapping** — compact cloud-action buttons keep their normal height and never wrap at narrow panel widths.
- **DSH status alignment** — the status dot and header actions share the DSH top-strip vertical center.

### Verified

- PR #275 required checks: 8/8 passed, including build/test/lint, real DSH E2E minimum + latest, desktop smoke, Windows CI, and WAN NAT isolation.
- Relevant local Jest suites: 82/82 passed.
- `npm run check:docs`: 7/7 passed.
- `verify-dsh-plugin`: 176/176 passed.
- **Packaging dry-run** — [run 40526024891](https://github.com/Windsander/Mebular/actions/runs/40526024891) passed: verify + 6 tarballs, macOS Universal DMG, Windows NSIS, Linux AppImage/deb, and real DSH E2E minimum/latest/node22 all green.

## [v0.2.1] - 2026-10-27

### Fixed

- **First-run wizard module resolution** — the packaged desktop renderer now resolves the shared assistant-status module from `Resources/node_modules/@mebular/core` with a development fallback. This restores **Start deployment** and **Skip wizard** on macOS, Windows, and Linux (#270).
- **Windows service loading and provider startup** — desktop service loaders now use `file:` URLs, and `.cmd`/`.bat` runtime providers launch through the Windows shell (#272).
- **Custom-home service execution** — service descriptors now carry `ELECTRON_RUN_AS_NODE=1`, so custom-home service installation starts a Node daemon instead of another App instance (#272).
- **Standalone MCP asset resolution** — Console and locale assets now resolve correctly for both core-internal and standalone `@mebular/mcp` layouts, including the `fleet quickstart --daemon` path (#272).

### Verified

- **Full Jest** — 207 suites / 2113 tests passed.
- **Runtime coexistence** — 13 scenarios / 153 checks passed.
- **Real DSH E2E** — 9/9 scenarios, 210 checks passed on both DSH `0.2.1-rc.2` and npm `latest`; real Chrome, Console, and MCP calls included, including the daemon-down offline panel and the separate missing-runtime install guide.
- **Packaged and standalone smoke** — published runtime smoke (7 checks) and standalone MCP health/Console/locale/embed-info all passed.

## [v0.2.0] - 2026-10-27

v0.2.0 is the shared-runtime release. The Mebular App and the DSH Plugin are now
two equal entry points to **one local Mebular runtime**: one daemon, one
`mebular-serve`, one active profile/home and one data root. Runtime ownership,
provider discovery, current-version selection, service lifecycle, update checks
and upgrades live outside both entry points instead of being duplicated by the
desktop app and the DSH plugin.

All six npm packages and the desktop app ship as `0.2.0`. `@mebular/dsh-plugin`
still has its own npm publish job, but follows the same release train and reads
the pinned shared-runtime version from its own package version at runtime.

### Added

- **Shared Runtime Supervisor** — `@mebular/mcp` now owns one supervisor for
  profile/cloudRoot/home resolution, health and instance checks, `active.lock`,
  cross-entry start locks, provider discovery, service precedence, child
  ownership, `runtime resolve|ensure|status|supervise` and a stable JSON result
  contract. App and Plugin no longer start private daemons.
- **Provider registry** — non-sensitive App/CLI/shared runtime providers are
  recorded in `runtime-providers.json` with atomic writes and locking. App
  registration is exclusive for `kind:app`, so moving the App cannot leave a
  stale provider path.
- **Shared current pointer** — `runtime/current.json` records the installed
  shared runtime version/path/provider/owner. Provider discovery and service
  ownership prefer current; a missing/corrupt current falls back safely.
- **Shared service lifecycle** — one `mebular-serve` per home/cloudRoot, with
  runtime path/version/provider/owner metadata in the manifest. New CLI commands
  cover service install/status/restart/uninstall and shared current operations.
  Entry uninstall never removes the shared runtime, service, provider records or
  data.
- **Plugin-only bootstrap** — users can install a pinned shared runtime from the
  DSH panel with one explicit action: download → verify → atomic install →
  provider registration → init → start → Console onboarding. Retry, reinstall,
  copyable manual command and “check again” are available after failures; old
  runtimes are retained for rollback.
- **Update check and controlled upgrade** — fixed official npm stable source,
  24h check throttle, shared update/upgrade state and locks, prompted/skipped
  version sharing and user-visible `Update / Later / Skip` prompts in the App
  and DSH Plugin. No silent install or upgrade.
- **Coexistence E2E and docs** — `scripts/verify-runtime-coexistence.mjs`, the
  shared runtime ADR and the operator guide cover cold starts, single-daemon
  behaviour, install/current/provider atomicity, service ownership, update and
  upgrade locks, rollback and entry-uninstall preservation.

### Changed

- **DSH Plugin default remains attach** — installing the plugin still does not
  start or download Mebular. `managed`/`auto` are explicit opt-ins; managed
  startup now goes through `runtime supervise` instead of spawning
  `mebular serve` directly. The effective daemon URL is resolved from the
  shared runtime and used consistently by the Console iframe, MCP bridge and
  panel.
- **App runtime integration** — App daemon/service/quit/profile-switch paths
  route through the shared supervisor/service layer. The App main flow, wizard
  and tray are unchanged; the only new App interaction is the incremental
  runtime update prompt. App child and service upgrades stop/restart only what
  the App owns.
- **Service ownership** — cloud-switch, legacy service migration, Console
  service actions and update/upgrade use shared current/service descriptors
  instead of writing App descriptors over a shared service.
- **Plugin configuration** — `lifecycle: attach|managed|auto`,
  `runtime: auto|external`, `persistence: child|service` and
  `bootstrap: prompt|never` are supported. Explicit `daemonUrl` remains
  attach-only, and plugin-only installs are explicit.
- **Release engineering** — the Plugin derives its pinned runtime version from
  its own `package.json` at runtime; release bumps no longer require editing
  plugin source. Publish `@mebular/core` before `@mebular/dsh-plugin`.

### Fixed

- **Installed-core service resolution** — the installed `@mebular/core` now
  resolves its bundled `@mebular/service` when the separate npm package is not
  present, so plugin-only runtime service status is not misreported as
  `service_unknown`.
- **Provider path replacement** — App path changes atomically replace the old
  `kind:app` record instead of leaving a stale provider that could start an old
  runtime.
- **Supervise cleanup** — plugin disposal uses a full cleanup window covering
  the supervisor's child SIGTERM/SIGKILL budget and waits for cleanup; a failed
  reinstall restores the old runtime/provider and restarts the old owned daemon.
- **Update prompt semantics** — `/mebular/embed-info` is read-only; prompted is
  persisted only after the plugin panel actually renders the banner, so sidebar
  polling cannot suppress another entry's prompt.
- **Cross-platform CI contracts** — Windows test paths and file-mode
  expectations, plus DSH E2E contracts for the new `download_required` and
  update fields, are aligned.

### Breaking / migration notes

- DSH Plugin `managed` with an explicit `daemonUrl` is now attach-only; use the
  shared runtime configuration instead of mixing a pinned URL with managed
  startup.
- The old `managed_cli_missing` reason is replaced by `download_required`; the
  panel now offers the pinned shared-runtime install flow.
- Existing legacy `mebular-serve` manifests without runtime metadata are
  migrated only when safe; ambiguous legacy labels fail safe instead of being
  overwritten.
- App/CLI/service daemons that are already running are attached; the Plugin
  does not stop or upgrade an external daemon.

### Verified

- **All tests** — 206 Jest suites / 2105 tests.
- **Runtime coexistence E2E** — 13 scenarios / 153 checks, using real
  `mebular runtime` CLI processes, a real supervisor/service installer and fake
  HTTP daemons/npm.
- **DSH gates** — `verify:dsh-plugin` 175 checks; real DSH Web E2E minimum and
  latest rows in CI; docs and i18n checks.
- **CI** — macOS build/test/lint, Windows build/test/lint, desktop smoke, DSH
  E2E minimum/latest, WAN NAT isolation and semantic recall all pass on the
  feature PR CI; release packaging is checked again on the release branch.

### Desktop installers (unsigned)

- Rebuilt installers for macOS (Universal DMG), Windows (NSIS x64) and Linux
  (AppImage + deb x64). `SHA256SUMS.txt` is published with them; verify it before
  installing.
- v0.2.0 is **unsigned and not notarized**. On macOS, right-click the app and
  choose **Open** (or **System Settings → Privacy & Security → Open Anyway**).
  On Windows, choose **More info → Run anyway**.
- **No auto-update** in this release. Signing, notarization and auto-update
  remain follow-up work.

### Install

- Desktop: download from [GitHub Releases v0.2.0](https://github.com/Windsander/Mebular/releases/tag/v0.2.0).
- CLI and server: `npm install -g @mebular/core@0.2.0`.
- DSH plugin: `dsh plugin --profile web add @mebular/dsh-plugin@0.2.0`
  (attach if the App/CLI is running; otherwise use the panel's explicit
  shared-runtime install).

### 中文摘要

- **共享 runtime** —— App 与 DSH Plugin 现在是同一套本机 Mebular runtime 的两个入口：
  一个 daemon、一个 `mebular-serve`、一个当前 profile/home、一份数据。Supervisor、provider、
  current、启动锁、service、更新与升级都不再由两个入口各自维护。
- **Plugin-only 安装** —— DSH 面板可按需安装固定版本共享 runtime：下载 → 校验 → 原子安装 →
  provider → init → 启动 → Console onboarding，一次点击完成；失败可重试、重装、复制手动命令、
  重新检测，旧 runtime 保留。
- **更新** —— App 与 Plugin 启动时共享 24h 节流检查；只提示，不静默安装；`更新 / 稍后 /
  跳过此版本` 通过共享 update/upgrade 锁与状态去重。
- **服务所有权** —— `mebular-serve` 指向共享 current，manifest 记录 runtime/version/owner；
  卸载入口不删除 runtime、service、provider 或数据。
- **兼容性** —— Plugin 默认仍是 `attach`；`managed`/`auto` 才启动；显式 `daemonUrl` 只
  attach；旧 `managed_cli_missing` 改为 `download_required`；legacy service 迁移采取
  fail-safe。
- **验证** —— 206 suites / 2105 tests；runtime coexistence 153 checks；DSH E2E、Windows CI、
  WAN NAT、semantic recall 全部通过。桌面安装包仍为 unsigned，不含自动更新。

## [v0.1.2] - 2026-10-25

v0.1.2 is a DSH usability release on the v0.1.x line. It makes Mebular's availability
visible in the DSH sidebar and to the Agent, and documents the state contract shared by the
desktop app, Console, CLI, MCP clients and DSH. All six npm packages and the desktop app
ship as `0.1.2`; the DSH adapter stays code-isolated but follows the same release train, so
there is no DSH-only release. Desktop installers remain **unsigned**, and auto-update is
not part of this release.

### Added

- **DSH sidebar status dot** — the Mebular sidebar icon now carries a status dot even while
  the panel is closed: green when the daemon is connected, amber while starting or degraded,
  red when offline, and gray before the first check returns. Hover text states the current
  status; color is never the only signal.
- **Agent-visible daemon status in DSH** — the host registers one DSH system-prompt section,
  `mebular:status`. While the daemon is `up` its text is empty, so it adds no prompt tokens.
  When the daemon is `down`, the Agent is told that Mebular memory is unavailable, asked to
  start the Mebular app or run `mebular serve`, and told not to claim memory is available.
  `starting`, `managed_cli_missing` and `managed_start_failed` carry their own short recovery
  text. The hint is derived from the same lifecycle snapshot as the MCP bridge, not a second
  poller, and DSH is notified only when the text changes.
- **Shared surface state contract** — `docs/architecture/SURFACES.md` defines the shared
  status vocabulary, capabilities, stable reason codes and recovery paths, with a surface
  matrix for the Desktop App, Console, CLI, MCP clients and DSH. It records known gaps
  instead of adding new wire fields.

### Changed

- **One poll for the DSH icon and panel** — the DSH client keeps a module-level embed-info
  store; the sidebar icon and the panel read the same status and share one polling loop.
  The panel remains the detailed view, and both recover automatically when the daemon comes
  back.
- **Release engineering** — `scripts/bump_version.sh` now bumps all six release packages,
  both lockfiles, the desktop `APP_VERSION` and the single MCP version source in
  `packages/mcp/src/version.mjs`. `npm run verify:release-version` checks the same SSOT
  locally and in the publish workflow. The npm visibility gate polls all six packages and
  `dist-tags.latest` before creating a GitHub Release, and the release SOP is now
  `release-prep/vX.Y.Z` → packaging dry-run → `release/vX.Y.Z` → back-merge `main` →
  branch cleanup.
- **Single-version umbrella** — all six npm packages share one release version.
  `@mebular/dsh-plugin` keeps its code isolated in `packages/dsh-plugin` and is published by
  its own npm job, but it follows the unified release train; no release ships the DSH plugin
  alone.

### Verified

- **Real DSH Web session** — with the daemon up, the sidebar dot is green and the shared
  Console loads in the panel. Stopping the daemon turns the dot red and shows the offline
  panel guidance; starting it again returns the dot to green and remounts the MCP tools
  without restarting DSH. The `mebular:status` prompt is empty while the daemon is `up`,
  switches to the down guidance when it stops, and clears again after recovery.

### Desktop installers (unsigned)

- Rebuilt installers for macOS (Universal DMG), Windows (NSIS x64) and Linux (AppImage + deb
  x64). `SHA256SUMS.txt` is published with them; verify it before installing.
- v0.1.2 is **unsigned and not notarized**. On macOS, right-click the app and choose
  **Open** (or **System Settings → Privacy & Security → Open Anyway**). On Windows, choose
  **More info → Run anyway**.
- **No auto-update** in this release. Signing, notarization and auto-update remain follow-up
  work.

### Install

- Desktop: download from [GitHub Releases v0.1.2](https://github.com/Windsander/Mebular/releases/tag/v0.1.2).
- CLI and server: `npm install -g @mebular/core@0.1.2`.
- DSH plugin: `dsh plugin --profile web add @mebular/dsh-plugin@0.1.2` (keep the Mebular app
  or `mebular serve` running; the plugin uses HTTP MCP).

### 中文摘要

- **DSH 侧边栏状态点** —— 面板关闭时图标也带状态点：绿=已连接，琥珀=启动中/降级，
  红=未运行，灰=首次检查尚未返回；悬停显示当前状态，颜色不是唯一信息。
- **Agent 可见状态** —— DSH 注册唯一的 system prompt section `mebular:status`。daemon
  `up` 时文本为空，不增加 token；`down` 时明确告诉 Agent 记忆不可用、请用户启动 Mebular
  App 或运行 `mebular serve`，且不得声称记忆可用；`starting`、`managed_cli_missing`、
  `managed_start_failed` 各有简短恢复提示。提示复用 MCP bridge 的同一份生命周期快照，
  不新增轮询，只在文本变化时通知 DSH。
- **共享状态契约** —— 新增 `docs/architecture/SURFACES.md`，统一状态词汇、能力、稳定
  reason 码与恢复路径，并给出 Desktop App / Console / CLI / MCP / DSH 的 surface matrix；
  只记录已知缺口，不新增 wire 字段。
- **图标与面板共用一次轮询** —— DSH client 使用模块级 embed-info store，侧边栏图标与面板
  读取同一状态、共用同一个轮询；daemon 恢复后两者自动恢复。
- **真实 DSH Web 验证** —— daemon 运行时为绿点并加载共享 Console；停止 daemon 后变红点并
  显示离线引导；重新启动后恢复绿点，MCP 工具自动重挂，无需重启 DSH。system prompt 在
  `up` 时为空，掉线时切换为恢复提示，恢复后再次清空。
- **版本统一** —— 六个 npm 包与桌面 App 全部为 `0.1.2`。DSH 适配器代码隔离在
  `packages/dsh-plugin`、由独立 npm job 发布，但版本随统一 release train；不存在
  DSH-only release。
- **桌面安装包** —— 三平台 unsigned 安装包，附 `SHA256SUMS.txt`；未签名、未公证，也不包含
  自动更新。签名、公证与自动更新留待后续版本。


## [v0.1.1] - 2026-10-25

v0.1.1 is a maintenance release for the v0.1.0 line. It fixes the DSH attach MCP bridge
lifecycle, aligns the six published npm packages at `0.1.1`, and refreshes the install
documentation. The desktop installers are rebuilt and remain **unsigned**; code signing,
notarization and auto-update are not part of this release.

### Fixed

- **DSH attach MCP bridge** — the bridge now mounts only while the daemon health is `up`.
  When the daemon is down, no `mcp__mebular__*` tools are registered, so calls no longer
  wait silently or fail after a 60-second timeout. A daemon disconnect disposes the client
  fiber and unregisters its tools; when the daemon recovers, the bridge remounts
  automatically without restarting DSH. `managed` mode does not mount while the child is
  `starting`, and does not mount after `managed_start_failed` / `managed_cli_missing`.
  The panel and logs now state that MCP tools are temporarily unavailable and why.
- **CI `verify:daemon`** — removed a `JOIN_READY` race in the daemon verification, so the
  gate is deterministic. This is an internal test fix, not a user-facing feature.

### Changed

- **Six npm packages at `0.1.1`** — `@mebular/core`, `@mebular/service`, `@mebular/fleet`,
  `@mebular/mcp`, `@mebular/skill`, and `@mebular/dsh-plugin`. The five lockstep packages
  remain lockstep; the DSH plugin keeps its own version line and is aligned at `0.1.1` for
  this release.
- **Install documentation** — README, quickstart, DSH integration guide, desktop release
  guide and release SOP now point at `0.1.1` and the v0.1.1 installers.

### Desktop installers (unsigned)

- Rebuilt installers for macOS (Universal DMG), Windows (NSIS x64) and Linux (AppImage + deb
  x64). `SHA256SUMS.txt` is published with them; verify it before installing.
- v0.1.1 is **unsigned and not notarized**. On macOS, right-click the app and choose
  **Open** (or **System Settings → Privacy & Security → Open Anyway**). On Windows, choose
  **More info → Run anyway**.
- **No auto-update** in this release. Signing, notarization and auto-update remain follow-up
  work.

### Install

- Desktop: download from [GitHub Releases v0.1.1](https://github.com/Windsander/Mebular/releases/tag/v0.1.1).
- CLI and server: `npm install -g @mebular/core@0.1.1`.
- DSH plugin: `dsh plugin --profile web add @mebular/dsh-plugin@0.1.1` (keep the Mebular app
  or `mebular serve` running; the plugin uses HTTP MCP).

### 中文摘要

- **DSH attach MCP bridge 修复** —— 仅在 daemon 健康状态为 `up` 时挂载；daemon down 时不注册
  任何 `mcp__mebular__*` 工具，不会静默等待或 60s 超时。掉线时 dispose 并注销工具，daemon
  恢复后自动重挂，无需重启 DSH。`managed` 在 `starting`、`managed_start_failed`、
  `managed_cli_missing` 时不提前挂载；面板和日志会明确说明 MCP 工具暂不可用及原因。
- **六个 npm 包统一 `0.1.1`** —— 五个 lockstep 包加 `@mebular/dsh-plugin`；插件仍保留独立
  版本线。
- **安装文档已更新** —— README、快速上手、DSH 集成说明、桌面发布指南与发布 SOP 均指向
  `0.1.1`。
- **CI `verify:daemon`** —— 修复 `JOIN_READY` 竞态，仅为内部测试稳定性，不是用户功能。
- **桌面安装包** —— 三平台 unsigned 安装包重建，附 `SHA256SUMS.txt`；未签名、未公证，也不
  包含自动更新。

## [v0.1.0] - 2026-10-24

Initial release. Five lockstep packages at `0.1.0`: `@mebular/core`, `@mebular/service`,
`@mebular/fleet`, `@mebular/mcp`, `@mebular/skill`; the root bundle `@mebular/core`
provides both the `mebular` and `fleet` CLIs. `@mebular/dsh-plugin@0.1.0` ships on its own
version line. The release also includes unsigned desktop installers for macOS (Universal
DMG), Windows (NSIS x64) and Linux (AppImage + deb x64). Each installer bundles Electron and
a Mebular runtime installed from the same verified release tarballs, so it needs neither a
local Node.js install nor a repository checkout. `SHA256SUMS.txt` is published with the
installers.

### Highlights (EN)

- **Onboarding v2: one-click to a locked console** — in the desktop app, **Start deployment** starts the local daemon and connects the AI assistants already installed on the machine, then opens the locked main console. The first device creates a Cloud with a Cloud name + device name; later devices join an existing Cloud with a one-time token + device name. Initialization runs in the same daemon process and on the same page: no restart, no reload, and the console unlocks immediately. Once a Cloud is current, the top bar switches from **Create new Cloud / Join existing Cloud** to **Invite device / Join Cloud**.
- **MCP is reachable before setup** — the HTTP `/mcp` facade accepts `initialize`, `tools/list` and `prompts/list` while the instance is UNINITIALIZED. `tools/call` returns the stable `NOT_INITIALIZED` business error, and the same MCP session recovers after create/join without restarting the daemon or rewriting assistant configuration.
- **Graph memory with validity windows** — entity / fact / episode / skill / meta nodes, typed edges, and facts that know when they are true (`validFrom` / `validTo`), so recall can be filtered by time instead of returning a flat queue.
- **Verifiable, tamper-evident history** — every write is an Ed25519-signed, content-addressed event; who changed what is always auditable, and deletes are tombstones rather than silent erasure.
- **Offline-first incremental sync** — vector clocks exchange only what the peer is missing; devices converge on reconnect with no central service, and direct / relay / hole-punch transitions plus automatic bridges are handled for you.
- **One machine, one node, one daemon** — `mebular serve` is the sole holder of identity, network and trust; fleet and agents are local clients. Device enrollment uses a QR code or a short-lived single-use token, and trust is a bounded certificate chain to the user master key, so the master key can stay offline.
- **Back up the root key** — the user master key is the trust root and never leaves the device. Back up `~/.mebular/user-master-key.json` offline after the first setup. v0.1.0 has no master-key rotation or re-anchoring; if the key is lost or stolen, there is no in-product recovery path (see [`LIMITATIONS.md`](https://github.com/Windsander/Mebular/blob/main/docs/limitations/LIMITATIONS.md)).
- **Cloud and device names** — give the current Cloud and your own device readable names; changes sync as signed policy metadata to every admitted device, with blocked-author filtering and local duplicate-name warnings.
- **Compact invite panel** — QR, token, TTL and expiry in one small panel; regenerating invalidates the old token, and the panel closes with a top-right X.
- **In-app desktop confirmations** — regenerate, rollback and remove use the console's own confirmation dialog; quitting uses a CRT-styled window instead of a native dialog. Tray navigation switches the loaded console in place instead of reloading it.
- **MCP SDK 2.3.1 security upgrade** — the vulnerable 2.0.0 production dependency is replaced; `npm audit --omit=dev` is clean, and the real MCP client handshake is covered by tests.
- **One MCP surface for any assistant** — 29 tools (13 memory + 16 task) over stdio and Streamable HTTP, with OAuth / bearer hardening, per-tool scopes and the same registry behind the CLI and the console.
- **Fleet task collaboration across devices** — tasks are a DAG inside shared memory (`causedBy`, cycle-free): dispatch, claim, progress, result and negotiation (clarify / counter / accept / reject), with the memory channel as the only remote surface — no general remote RPC.
- **Distributed star-map console** — the main console shows every device in the Cloud, with shared-subscription base edges, hover task-domain lanes (blue = can send, gold = can receive, gray = unreachable), and live fleet traffic driven by real task events. Offline or no-shared-subscription devices stay gray dashed; online shared edges are subdued and emit a low-frequency sound-wave pulse that fades back into the base edge, so the stars remain the visual focus.
- **Assistant onboarding in one pass** — 7 built-in descriptors (OpenChamber, Hermes, OpenCode, Claude Code, Claude Desktop, Cursor, DSH) plus a custom snippet path; each goes through detect → apply → verify, and the desktop one-click flow can connect installed assistants before a Cloud exists.
- **DSH plugin on its own version line** — `@mebular/dsh-plugin` brings the same memory and task graph into DeepSeek Harness over HTTP MCP. Its sidebar Mebular panel loads the existing console in place through `?embed=dsh` (loopback only); it is not a second console. The host discovers the daemon by `daemonUrl > MEBULAR_HTTP_PORT > runtime.json > 7331`, and mounts the official MCP client against the same origin. The app stays the control plane; the plugin ships 0.1.0 alongside this release but outside the five-package lockstep.
- **Portable by design** — Canonical Memory Format (CMF) v1 with adapters for Obsidian, log journals, json-memo and Hermes, plus installable memory / task skills so the behaviour layer travels with the data.

### Desktop installers (unsigned)

- **Download** — from [GitHub Releases v0.1.0](https://github.com/Windsander/Mebular/releases/tag/v0.1.0):
  `Mebular-0.1.0-universal.dmg` (macOS), `Mebular-Setup-0.1.0.exe` (Windows x64),
  `Mebular-0.1.0-x86_64.AppImage` and `Mebular-0.1.0-amd64.deb` (Linux x64).
- **Verify first** — compare every file with `SHA256SUMS.txt` before installing
  (`shasum -a 256 -c SHA256SUMS.txt` on macOS, `sha256sum -c SHA256SUMS.txt` on Linux).
- **macOS Gatekeeper** — the DMG is unsigned. On first launch, right-click the app and choose
  **Open**, or use **System Settings → Privacy & Security → Open Anyway**.
- **Windows SmartScreen** — the NSIS installer is unsigned. Choose **More info → Run anyway**.
- **Self-contained runtime** — Electron and the Mebular runtime are inside the package; no
  Node.js or repository checkout is required. The five `@mebular/*` packages come from the
  same verified tarballs used for the npm release.
- **Scope** — signing, notarization and auto-update are not part of v0.1.0; they are planned
  for follow-up releases.

### 亮点（中文）

- **Onboarding v2：一键进入锁定控制台** —— 桌面 App 点「开始部署」后，启动本机守护、自动接入本机已装的 AI 助手，然后进入锁定主控制台。第一台设备填忆云名 + 设备名新建忆云；后续设备用一次性令牌 + 设备名加入已有忆云。初始化在同一个守护进程、同一个页面内完成：不重启、不刷新，控制台立即解锁。有当前忆云后，顶栏从「新建忆云 / 加入忆云」恢复为「邀请设备 / 加入忆云」。
- **未初始化也能连上 MCP** —— HTTP `/mcp` 在 UNINITIALIZED 阶段即可完成 `initialize`、`tools/list` 与 `prompts/list`；`tools/call` 返回稳定的 `NOT_INITIALIZED` 业务错误。建新 / 加入忆云后，同一个 MCP 会话自动恢复，不需要重启守护或重写助手配置。
- **带有效期窗口的图记忆** —— 实体 / 事实 / 情节 / 技能 / 元数据五类节点与带类型的边；事实自带生效区间（`validFrom` / `validTo`），召回可按时间过滤，而不是返回一个扁平队列。
- **可验证、抗篡改的历史** —— 每次写入都是 Ed25519 签名、内容寻址的事件；谁改了什么随时可审计，删除落墓碑而非静默抹除。
- **离线优先的增量同步** —— 向量时钟只交换对端缺失的部分；重连即收敛，不依赖中心服务；直连 / 中继 / 打洞的切换与自动当桥都由框架完成。
- **一机一节点一守护** —— `mebular serve` 是身份、网络与信任的唯一持有者，fleet 与 Agent 都是本机客户端；设备凭二维码或短时效一次性令牌入网，信任是链到用户主密钥的有界证书链，主密钥可以一直离线。
- **备份根密钥** —— 用户主密钥是信任根，且永不离开本机。首次 setup 后请离线备份 `~/.mebular/user-master-key.json`。v0.1.0 未实现主密钥轮换 / 换锚；丢失或被盗没有产品内恢复路径（见 [`LIMITATIONS.md`](https://github.com/Windsander/Mebular/blob/main/docs/limitations/LIMITATIONS.md)）。
- **忆云与设备名同步** —— 当前忆云和本人设备名可改为易读名称；名称作为签名策略元数据同步到所有已准入设备，过滤被移出作者，并在本机重名时给出提示。
- **精简邀请面板** —— 二维码、令牌、有效期和到期时间收进一个小面板；重新生成会作废旧令牌，右上角 X 关闭。
- **应用内桌面确认** —— 重新生成、回滚、移除使用控制台自己的确认弹框；退出改为 CRT 风格确认窗口，不再使用原生对话框。托盘导航在已加载的控制台内原地切换，不再刷新页面。
- **MCP SDK 2.3.1 安全升级** —— 替换存在漏洞的 2.0.0 生产依赖；`npm audit --omit=dev` 清零，真实 MCP client 握手纳入测试。
- **面向任意助手的统一 MCP 工具面** —— stdio 与 Streamable HTTP 两种接入，29 个工具（13 记忆 + 16 任务），带 OAuth / bearer 加固与逐工具 scope；CLI 与控制台共用同一份注册表。
- **跨设备 fleet 任务协作** —— 任务是共享记忆里的 DAG（`causedBy`，禁环）：派发、认领、进度、结果与协商（clarify / counter / accept / reject），唯一远程面就是记忆通道，不提供通用远程调用。
- **分布式星图控制台** —— 主控制台显示忆云内所有设备、共同订阅的基础边、悬停任务域航道（蓝 = 可发出、金 = 可接收、灰 = 不可达），以及真实任务事件驱动的实时 fleet 流量。离线或无共同订阅设备保持灰色虚线；在线共同订阅边压暗，并以低频声波脉冲提示，两端渐隐回基础线，让星体保持主视觉。
- **助手一键接入** —— 7 个内置描述符（OpenChamber、Hermes、OpenCode、Claude Code、Claude Desktop、Cursor、DSH）加自定义片段；统一走探测 → 写入 → 验证三步；桌面一键流程可以在忆云存在之前先接好已装助手。
- **DSH 插件，独立版本线** —— `@mebular/dsh-plugin` 通过 HTTP MCP 把同一张记忆与任务图接入 DeepSeek Harness。侧边栏 Mebular 面板用 `?embed=dsh`（仅 loopback）就地加载现有控制台，不是第二套 Console。host 按 `daemonUrl > MEBULAR_HTTP_PORT > runtime.json > 7331` 发现 daemon，并在同一个 origin 挂载官方 MCP client。App 仍是控制面；插件随本版发布 0.1.0，但不进入五包 lockstep。
- **可带走的设计** —— Canonical Memory Format（CMF）v1，配 Obsidian、日志型端、json-memo、Hermes 适配器；记忆 / 任务两个 Skill 可安装，行为层随数据一起迁移。

### 桌面安装包（unsigned）

- **下载** —— 从 [GitHub Releases v0.1.0](https://github.com/Windsander/Mebular/releases/tag/v0.1.0) 获取：
  `Mebular-0.1.0-universal.dmg`（macOS）、`Mebular-Setup-0.1.0.exe`（Windows x64）、
  `Mebular-0.1.0-x86_64.AppImage` 与 `Mebular-0.1.0-amd64.deb`（Linux x64）。
- **先校验** —— 安装前用 `SHA256SUMS.txt` 核对每个文件（macOS 用
  `shasum -a 256 -c SHA256SUMS.txt`，Linux 用 `sha256sum -c SHA256SUMS.txt`）。
- **macOS Gatekeeper** —— DMG 未签名。首次打开请右键 App 选择「打开」，或在
  「系统设置 → 隐私与安全性」中选「仍要打开」。
- **Windows SmartScreen** —— NSIS 安装包未签名。请选择「更多信息 → 仍要运行」。
- **自带运行时** —— Electron 与 Mebular runtime 都在安装包内，不需要本机 Node.js，也不依赖
  仓库源码；五个 `@mebular/*` 包来自与 npm 发布相同的已验证 tarball。
- **范围** —— v0.1.0 不做签名、公证与自动更新，留到后续版本。

[Unreleased]: https://github.com/Windsander/Mebular/compare/v0.2.0...HEAD
[v0.3.7]: https://github.com/Windsander/Mebular/compare/v0.3.5...v0.3.7
[v0.3.5]: https://github.com/Windsander/Mebular/releases/tag/v0.3.5
[v0.3.4]: https://github.com/Windsander/Mebular/releases/tag/v0.3.4
[v0.2.0]: https://github.com/Windsander/Mebular/releases/tag/v0.2.0
[v0.1.2]: https://github.com/Windsander/Mebular/releases/tag/v0.1.2
[v0.1.1]: https://github.com/Windsander/Mebular/releases/tag/v0.1.1
[v0.1.0]: https://github.com/Windsander/Mebular/releases/tag/v0.1.0

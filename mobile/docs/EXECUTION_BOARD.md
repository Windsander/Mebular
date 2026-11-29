# Mobile v1 Execution Board

Status: G2 code findings closed; fixed vectors 56/56; final MR withheld until real-device/store/2-node evidence and the core 0.4.0 manifest exist
Chief: current session
Integration branch: `mobile/v1`
Release branch: `mobile/release`
Final MR: `mobile/v1` → `mobile/release` (opened only after all gates)

## Branch topology

Git refs cannot have both `mobile` and `mobile/v1` (leaf/directory conflict), so:

- `mobile/release` — protected mobile release branch; final MR target.
- `mobile/v1` — long-lived mobile integration branch.
- `mobile/v1-<workstream>` — execution branches; PRs target `mobile/v1`.
- Main additive PR branches target `main`; they are not part of the mobile MR.

## Sessions

| ID | Role | Scope | Branch | Status |
|---|---|---|---|---|
| Chief | chief | contract, architecture, scope, gates, merges, final MR | `mobile/v1` | active |
| E1 | execution | protocol, crypto, schemas, vectors | `mobile/v1-protocol` | foundation committed |
| E2 | execution | MAS, access, approvals, dispatch, idempotency; main PR 1/2/3 | `mobile/v1-access` | merged `4ac7e9eb`; 41 MAS tests |
| E3 | execution | Expo/React Native app, P-256, QR, push, offline | `mobile/v1-app` | merged `f4e772d7`; 41 app tests + Expo export/prebuild |
| E4 | execution | ntfy/direct transport, push sidecar, access client, desktop PR 4 | `mobile/v1-infra` | merged `5ae1a6de`; 84 tests |
| E5 | execution | QA, real-device E2E, CI, store, evidence | `mobile/v1-qa` | merged `aea01f38`/`306dc008`; harness tests pass |
| M1 | execution | daemon controller grant + mobile access/privacy hardening (main) | `feat/mobile-controller-grant` | merged #343 (`ec6757fd`) |
| M2 | execution | joinWithIssuedCertificate (main) | `feat/mobile-join-helper` | merged #342 |
| M3 | execution | mobile task id idempotency (main) | `feat/mobile-task-id` | merged #341 |
| M4 | execution | desktop pairing/join UI (main) | `feat/mobile-desktop-mobile` | merged #344 (`75119885`) |
| M5 | execution | signed pairing payload + controller policy fail-closed (main) | `fix/mobile-pairing-signing` | merged #346 (`5e50eff5`) |
| G2P | execution | protocol hardening: unknown kind, NFC, grant shape, replay, base64, per-kind schema | `mobile/v1-g2-protocol` | merged `cc961a61` |
| G2A | execution | MAS/access-client hardening: capabilities, policy, relay, tier proof | `mobile/v1-g2-access` | merged `8e53607c` |
| G2V | execution | fixed vectors + protocol report classification | `mobile/v1-g2-vectors` | merged `a3baed86`; 56/56 protocol tests |
| G2S | execution | signed pairing payload verification in the app | `mobile/v1-pairing-sign` | merged `666104e8` |
| R1 | review | security: grant/approval/crypto/threat model | read-only | final G0 conditional, G2 No-Go; findings tracked |
| R2 | review | protocol/compatibility/schema/vectors | read-only | final G0 fail, G2 No-Go; findings tracked |
| U1 | design review | end-to-end mobile flow audit, step counts, friction | read-only | completed; P0/P1 implemented |
| U2 | design review | copy/information architecture | read-only | completed; copy fixes implemented |
| U3 | design review | visual hierarchy/touch/a11y | read-only | completed; P0/P1 partially implemented |
| R3 | review | app/UX: no device concepts, a11y, i18n, offline | read-only | pending |
| R4 | review | release/CI/signing/store/version | read-only | pending |
| R5 | review | final acceptance, no-mock audit | read-only | pending |
| A1 | assistant | contract/docs/decision log/board | docs only | pending |
| A2 | assistant | test vectors/harness/evidence | tests/docs | running (E5) |
| A3 | assistant | store metadata/privacy/runbooks | docs only | pending |

### Live session ids

- M1: `ses_dd868edd4ffeKemMCkIDqD8HnO`
- M2: `ses_dd867f423ffew7oPL58yixJcfX`
- M3: `ses_dd86836f4ffevlhgwL9Xxn6hzP`
- E2: `ses_dd868b1fdffefJ9XIuzqC7fVfB`
- E3: `ses_dd8688719ffeHBwsLhre6zQ3pX`
- E4: `ses_dd8689d95ffe6AaHTru0KA9tQE`
- E5: `ses_dd8671ef7ffeUrcFBzxvwTgWwZ`
- M4: `ses_dd863e092ffePhkP96DkvcEi95` (PR #344)
- R1: `ses_dd866c096ffd4hvniGv7eMq3Kw`
- R2: `ses_dd866c096ffePPOq1qAshB2686`
- U1: `ses_dd7e2d779ffemVKbj6m4oqsHUy`
- U2: `ses_dd7e2a09cffdAVmnkptXoizVKK`
- U3: `ses_dd7e2a09cffeqITs9Msqacf623`
- UX build: `ses_dd7da6899ffeBhBSsWFwnRG2RE` (commit `ab6f2141`, merged into `mobile/v1`)
- G2 protocol: `ses_dd7d225cfffec9xoIDZIohxGfh`
- G2 access: `ses_dd7d225ceffegQ5uTYGmEfND92`
- M3 PR: https://github.com/Windsander/Mebular/pull/341 (merged)
- M2 PR: https://github.com/Windsander/Mebular/pull/342 (merged)
- M1 PR: https://github.com/Windsander/Mebular/pull/343 (merged)
- M4 PR: https://github.com/Windsander/Mebular/pull/344 (merged)
- CI flake fix: https://github.com/Windsander/Mebular/pull/345
- M5 PR: https://github.com/Windsander/Mebular/pull/346 (merged)
- CI flake follow-up: https://github.com/Windsander/Mebular/pull/347 (merged `a87a2874`)

Do not poll these sessions; their final reports arrive in the Chief session. The Chief reviews, merges to `mobile/v1` (or `main` for M1–M4), and updates this board.

## Gates

| Gate | Required evidence | Owner |
|---|---|---|
| G0 contract | M0 docs frozen; R1/R2 sign-off; no open CR | Chief + R1 + R2 |
| G1 main | 4 additive main PRs + security follow-up #346 merged; main CI green; mobile branch merged main | E2/E4 + R1/R2/R4 |
| G2 access | code findings closed; fixed vectors 56/56; MAS + access client E2E with real daemon and 2-node MAN, relay capture still pending | E1/E2/E4 + R1/R2 |
| G3 app | real iOS/Android pairing, access approval low/medium/high, task submit/result; push killed app | E3 + R3 |
| G4 hardening | relay failover, LAN fallback, MAS failover, revocation, offline, 24h soak | E5 + R1/R5 |
| G5 release | TestFlight/Play internal install, store submission, manifest, Discussion anchor, final MR | E5 + R4 + Chief |

## Workstream briefs

See `mobile/docs/workstreams/`.

## Rules

- Execution sessions open PRs; review sessions review; only Chief merges.
- No self-merge. No scope change without a CR in `DECISIONS.md`.
- Every PR states contract section, tests, and gate impact.
- Gate evidence must use real devices/relays/push/store builds; test doubles are allowed only in unit tests.
- The app must never expose device/agent/MAS/relay selectors.
- If a main change beyond the approved 4 is needed, stop and record a CR; do not expand silently.

## Integration watchlist

These are cross-session contracts the Chief must verify before G1/G2. They are not optional polish.

- **PR1 / least privilege**: MAS holds only `mobile.access` + `task.write/task.read`, not `memory.admin`/`memory.read`; daemon `POST /admin/api/controllers/mobile-access` re-verifies the phone grant/approval and performs high-tier cosign + invite/join. MAS must not call generic security-approval or invite admin endpoints. `GET /admin/api/controllers/policy` provides level/admitted/controllerGrants/controllerRevokes.
- **PR1 / security approvals**: `op: join` accepts optional `initiator = joining device`; the approval event author and cosign approver are the local daemon. `deny` is allowed even when the initiator equals the local device. `/admin/api/security` must expose `controllerGrants`/`controllerRevokes` (or a real controller read endpoint); MAS must not call the non-existent `/admin/api/policy`.
- **PR1 / keys**: controller P-256 sign/enc keys are 65-byte uncompressed (0x04); validate before grant issuance; do not consume the pairing session when local identity/master key/chain preflight fails.
- **PR2 / access client**: use `joinWithIssuedCertificate` from `@mebular/fleet`; do not ship a second install implementation. Convert `AccessGranted.network.masterPublicKey` base64url → hex for the helper; forward `devicePrivateKeyPkcs8` and `securityApproval`.
- **PR3 / MAS**: MAS derives `mob-<32 hex>` with `mobileTaskId(networkId, clientRequestId)` and passes **`taskId`** plus `clientRequestId` to `task_submit`; only `taskId` dedupes.
- **E2 / E4 transport**: use the shared `Transport` in `mobile/packages/protocol/src/transport.ts` (start/publish(route)/stop/health); E4 provides the MAS adapter and topic-scoped client transport. Device response topics are dynamic; no single-topic assumption.
- **E2 / high tier**: create `security_approval(op:join)` with `initiator = joining device`, approve with the local daemon, and include initiator/nonce/cosign in `access.granted`.
- **E3 / protocol**: reuse protocol types/canonical vectors; P-256 for controller sign/enc and access response; no X25519.
- **E5 / evidence**: gate scripts must hit real endpoint shapes and never mark pending/fail as pass.

## Current blockers

- External: Apple/Google developer accounts, APNs/FCM credentials, test devices, relay domain/TLS. These block G5 (and parts of G3/G4), not E0/G0/G1/G2.
- Internal: none for E0.

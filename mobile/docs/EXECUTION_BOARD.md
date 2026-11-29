# Mobile v1 Execution Board

Status: E0 in progress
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
| E2 | execution | MAS, access, approvals, dispatch, idempotency; main PR 1/2/3 | `mobile/v1-access` | running |
| E3 | execution | Expo/React Native app, P-256, QR, push, offline | `mobile/v1-app` | running |
| E4 | execution | ntfy/direct transport, push sidecar, access client, desktop PR 4 | `mobile/v1-infra` | running |
| E5 | execution | QA, real-device E2E, CI, store, evidence | `mobile/v1-qa` | running |
| M1 | execution | daemon controller grant (main) | `feat/mobile-controller-grant` | running |
| M2 | execution | joinWithIssuedCertificate (main) | `feat/mobile-join-helper` | PR #342, checks running |
| M3 | execution | mobile task id idempotency (main) | `feat/mobile-task-id` | PR #341, checks running |
| M4 | execution | desktop pairing/join UI (main) | `feat/mobile-desktop-mobile` | running |
| R1 | review | security: grant/approval/crypto/threat model | read-only | pending |
| R2 | review | protocol/compatibility/schema/vectors | read-only | pending |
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
- M4: `ses_dd863e092ffePhkP96DkvcEi95`
- R1: `ses_dd866c096ffd4hvniGv7eMq3Kw`
- R2: `ses_dd866c096ffePPOq1qAshB2686`
- M3 PR: https://github.com/Windsander/Mebular/pull/341
- M2 PR: https://github.com/Windsander/Mebular/pull/342

Do not poll these sessions; their final reports arrive in the Chief session. The Chief reviews, merges to `mobile/v1` (or `main` for M1–M4), and updates this board.

## Gates

| Gate | Required evidence | Owner |
|---|---|---|
| G0 contract | M0 docs frozen; R1/R2 sign-off; no open CR | Chief + R1 + R2 |
| G1 main | 4 main PRs merged; main CI green; mobile branch merged main | E2/E4 + R1/R2/R4 |
| G2 access | protocol vectors; MAS + access client E2E with real daemon and 2-node MAN; relay capture clean | E1/E2/E4 + R1/R2 |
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

## Current blockers

- External: Apple/Google developer accounts, APNs/FCM credentials, test devices, relay domain/TLS. These block G5 (and parts of G3/G4), not E0/G0/G1/G2.
- Internal: none for E0.

# Mobile Workstream Briefs

Each execution session gets one brief. It may not change the contract or scope without a CR.

## E1 — Protocol and security

- Own: `mobile/packages/protocol`.
- Deliver: canonical JSON, encoding, envelope seal/open, pairing payload, grant types/verify, access payload/types, task types, error codes, test vectors.
- Depends: M0 contract.
- Gate: G2 (protocol vectors + cross-implementation).
- Do not: implement MAS/app UI; modify main.

## E2 — MAS, access, approvals, dispatch

- Own: `mobile/apps/access`, main additive PRs 1–3.
- Deliver: pairing session flow, grant verification, access request processing, high-tier approval via existing admin API, invite generation/redemption, access.granted delivery, network task dispatch, idempotency, audit, health.
- Depends: E1 protocol, M1/M2/M3 merged to main.
- Gate: G2.
- Do not: read memory; expose device targets; mint grants; modify app UI.

## E3 — Mobile app

- Own: `mobile/apps/app`.
- Deliver: Expo/React Native app, five areas (Networks/Home/Access/Tasks/Settings), P-256 native module, biometric/TOTP, QR scanner, push handling, encrypted cache, i18n/a11y, offline states.
- Depends: E1 protocol, E2 MAS for integration.
- Gate: G3.
- Do not: add device/agent/MAS/relay selectors; read memory; execute tasks.

## E4 — Infrastructure, transport, push, access client, desktop

- Own: `mobile/packages/transport-ntfy`, `mobile/packages/transport-direct`, `mobile/services/push`, `mobile/apps/access-client`, main additive PR 4.
- Deliver: ntfy multi-relay adapter, LAN direct, push sidecar (APNs/FCM generic), access client QR + cert install, desktop pairing/join UI and packaging.
- Depends: E1 protocol, M2/M4.
- Gate: G2 (transport/access client); G3 push.
- Do not: put content in push; expose relay UI in the app; modify main beyond PR 4.

## E5 — QA and release

- Own: `mobile/docs/quality`, CI workflows, store metadata, release manifest.
- Deliver: test harness, real-device E2E, relay capture, failover/offline/24h, TestFlight/Play, evidence pack, Discussion anchor, final release checklist.
- Depends: E1–E4.
- Gate: G4/G5.
- Do not: accept mocks/simulators/Expo Go as gate evidence; fake store builds.

## R1 — Security review

- Review: M0 threat model, grant/approval protocol, MAS verification, revocation, replay, key storage, relay/push leakage.
- Output: findings, severity, pass/fail. Can block.
- Read-only.

## R2 — Protocol/compatibility review

- Review: schemas, canonicalization, vectors, version negotiation, mixed-version behavior, error codes.
- Output: findings, pass/fail.
- Read-only.

## R3 — App/UX review

- Review: no device concepts, screen flows, offline/pending semantics, a11y, i18n, dark/light, store privacy.
- Output: findings, pass/fail.
- Read-only.

## R4 — Release/CI review

- Review: workflows, signing, secrets, version alignment, store metadata, rollback, Discussion anchor.
- Output: findings, pass/fail.
- Read-only.

## R5 — Final acceptance

- Run/verify the full acceptance matrix and evidence pack; audit for mocks; confirm all gates.
- Output: final pass/fail memo to Chief.
- Read-only.

## A1 — Contract/docs assistant

- Maintain contract/docs/decision log/board; collect review comments; no decisions.

## A2 — Test/evidence assistant

- Maintain test vectors/harness/evidence index; run scripts; no production code decisions.

## A3 — Store/release assistant

- Prepare store copy, screenshots, privacy/Data safety, runbooks; no signing secrets.

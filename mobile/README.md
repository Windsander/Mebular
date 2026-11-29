# Mebular Mobile v1

This directory is an isolated mobile product workspace. It is not part of the root npm workspaces and must not be built by the main branch CI.

- `apps/app` — iOS/Android accessor app (Expo/React Native).
- `apps/access` — Mobile Access Service (MAS), the network ingress/egress.
- `apps/access-client` — new-device access request QR + certificate installer.
- `packages/protocol` — wire contract, crypto, schemas, vectors.
- `packages/transport-ntfy` / `packages/transport-direct` — transport adapters.
- `services/push` — APNs/FCM generic push sidecar.
- `docs/` — contract, threat model, access layer, compatibility, execution board, decisions, workstreams.

Start here: `docs/MOBILE_CONTRACT.md`, `docs/EXECUTION_BOARD.md`, `docs/DECISIONS.md`.

Status: M0 contract frozen; implementation in progress on `mobile/v1`.

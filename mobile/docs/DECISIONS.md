# Mobile Decision Log

| ID | Date | Decision | Status |
|---|---|---|---|
| D-001 | 2026-11-29 | Mobile is a network accessor (approver + dispatcher), not a device controller. | locked |
| D-002 | 2026-11-29 | Mobile UI exposes only network, access request, task, controller grant. | locked |
| D-003 | 2026-11-29 | Controller key is P-256 in Secure Enclave/Keystore; device identity remains Ed25519. | locked |
| D-004 | 2026-11-29 | ControllerGrant is a signed capability token issued by an admitted device; phone is not a trust root. | locked |
| D-005 | 2026-11-29 | Full-chain approval: phone human authorization + MAS daemon `security_approval` cosign. | locked |
| D-006 | 2026-11-29 | Access primary flow: device request QR → phone scan → approve → cert delivered via E2E. | locked |
| D-007 | 2026-11-29 | Invite QR/link is a required fallback, not a simplified release. | locked |
| D-008 | 2026-11-29 | Task is submitted to the whole network; internal target selection is not an app concept. | locked |
| D-009 | 2026-11-29 | Task idempotency uses `clientRequestId` + reserved mobile task ID. | locked |
| D-010 | 2026-11-29 | Transport is ntfy-compatible, replaceable, self-hostable; multi-relay + LAN fallback. | locked |
| D-011 | 2026-11-29 | Push is APNs/FCM generic wake only; push provider is not a trust anchor. | locked |
| D-012 | 2026-11-29 | At least one MAS/daemon online is a physical boundary for WAN approvals/tasks. | locked |
| D-013 | 2026-11-29 | Mobile version follows the mainline major at release; no backfill if 0.4.0 is missed. | locked |
| D-014 | 2026-11-29 | Only 4 additive main PRs; no other main changes without a CR. | locked |
| D-015 | 2026-11-29 | Mobile code stays under `mobile/**`; root workspaces unchanged; no whole-branch merge to main. | locked |
| D-016 | 2026-11-29 | Git refs: `mobile/release` (protected) + `mobile/v1` (integration); no `mobile` leaf because it conflicts with `mobile/v1`. | locked |
| D-017 | 2026-11-29 | High-tier single-MAS join: `security_approval(op:join)` uses `initiator = joining device` and is cosigned by the local daemon; phone ControllerGrant authorizes the daemon. This avoids a hidden second-device requirement; network trust remains device-level. | locked |
| D-018 | 2026-11-29 | Contract rev 2: envelope AAD excludes the GCM tag; KDF uses `label|networkId` and `label|kind|from|to`; signature/base64 rules are field-specific; P-256 signatures are raw r||s. | locked |
| D-019 | 2026-11-29 | Access request carries a device-generated UUIDv4 `requestId`; mobile-joined `device.id = hex(sha256(devicePublicKey))`; requestHash excludes the request signature. | locked |
| D-020 | 2026-11-29 | Pairing requires a controller P-256 proof over `{sessionId,networkId,masId,controller}`; the daemon verifies it before issuing a grant. High-tier mobile join requires a phone approval proof re-verified by the daemon, not just MAS admin. | locked |
| D-021 | 2026-11-29 | All mobile response/transport keys are P-256 ECDH; X25519 is not used in v1. | locked |
| D-022 | 2026-11-29 | Additional MAS instances are pinned in `PairingPayload.additionalMas`; v1 does not trust `mas.announce` from arbitrary transport keys. | locked |
| D-023 | 2026-11-29 | M0 contract is version 1 rev 2 after R1/R2 review; new fields/kinds require a CR and a version bump. | locked |
| D-024 | 2026-11-29 | CR to D-014: one security follow-up main PR (#346) is allowed outside the four additive feature PRs, limited to signed pairing payload, controller-policy `deviceRevokes`, `GET /admin/api/controllers`, and empty-admitted fail-closed. No new user-facing feature. | locked |
| D-025 | 2026-11-29 | Pairing QR is signed by the issuing device over the canonical unsigned payload (network, MAS list, relay URLs, topic, session, issuer chain). A QR that keeps the real network fingerprint but swaps MAS/relay/topic is rejected; missing MAS context fails closed. | locked |
| D-026 | 2026-11-29 | `AccessGranted.tier` is required; the device enforces high-tier `securityApproval` (initiator = identity.deviceId, non-empty nonce and cosign). Missing tier or high-tier proof is a grant failure, not a warning. | locked |
| D-027 | 2026-11-29 | G0 contract follow-up: `TaskState`/`TaskListItem` are normative; old 0.3.x members may sync/task but only 0.4+ hosts a compatible MAS; five capabilities are required on both sides. | locked |
| D-028 | 2026-11-29 | R1/R2 final findings are blocking until closed: app/MAS capability parity, unknown-kind prototype bug, NFC, grant shape, replay commit, base64, task UUID case, unknown nested fields, per-kind schema, policy fail-closed/issuer revoke, relay allowlist, request-id collision, fixed vectors, and high-tier proof. Tracked on `mobile/v1-g2-*`. | locked |

## Change request template

- CR id:
- Contract section:
- Why the locked plan cannot meet the requirement:
- Impact: app / MAS / protocol / main / release / security
- Tests and gate impact:
- Reviewer(s):
- Chief decision:

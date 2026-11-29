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

## Change request template

- CR id:
- Contract section:
- Why the locked plan cannot meet the requirement:
- Impact: app / MAS / protocol / main / release / security
- Tests and gate impact:
- Reviewer(s):
- Chief decision:

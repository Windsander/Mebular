# Mobile Runbook

Status: v1.0.0 operations

## Pairing a phone

1. Start the Mebular daemon with join service enabled and at least one MAS running.
2. On the desktop/CLI, create a controller pairing session (`POST /admin/api/controllers/pairing`).
3. Display the `mebular://pair` QR with network fingerprint, MAS keys, relay URLs, topic.
4. Phone scans, verifies fingerprint, creates P-256 controller keys, confirms biometric.
5. Phone receives ControllerGrant; verify scope/expiry in Settings.
6. Revoke unused controllers from the desktop.

## Adding a device via phone

1. New device runs `access-client request`; it displays a `mebular://access` QR.
2. Phone scans; compare name/fingerprint with the device screen.
3. Approve (low tap / medium biometric / high biometric+TOTP).
4. MAS creates/approves security approval if high, generates one-time invite, redeems it, sends cert.
5. Device installs identity/config and starts; phone shows joined.
6. If denied/expired, generate a new QR; no certificate is issued.

## Relay / MAS outage

- App shows `degraded` or `unreachable`; commands queue with TTL.
- Switch to another configured relay/MAS automatically.
- If all MAS offline: approvals/tasks cannot be issued; do not retry blindly; show pending.
- When a MAS returns, drain queue by clientRequestId; no duplicate task.

## Lost phone

1. Desktop/another member revokes the controller grant (`POST /admin/api/controllers/revoke`).
2. Rotate the controller topic if re-pairing.
3. Confirm MAS instances reject the old grant; memory/tasks/master key unaffected.
4. Pair a new phone; old grant remains revoked.

## Push

- iOS: APNs key configured; push generic only.
- Android: FCM service account or UnifiedPush optional.
- If push is down, app still works foreground/relay; no content loss.
- Never put intent/result/name/device in push payload.

## Release

- Merge the core release tag into `mobile/v1`; build from that commit.
- Generate/verify `release-manifest.json`.
- TestFlight + Play internal install; run the acceptance matrix.
- Open the single `mobile/v1` → `mobile/release` MR with the evidence pack and Discussion anchor.
- Tag `mobile-v<version>` on `mobile/release`.

## Rollback

- App: previous store build stays installable; server protocol is additive within major.
- MAS: keep N-1 compatible with the same protocol major; roll back binary/config.
- Relay: switch to secondary; no data migration.
- Grant: revoke and re-pair; no memory/task rollback.

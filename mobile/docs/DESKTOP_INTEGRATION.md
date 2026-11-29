# Desktop / Console Integration (PR 4)

Status: scope for the additive desktop PR

The mobile app is complete without a desktop UI for day-to-day use, but the user needs a local trust-anchor action to start pairing and to add a device. This PR provides the minimum desktop surface; it does not add device control to the mobile app.

## Entry points

### Mobile controllers (Settings)

- List controllers from `GET /admin/api/controllers` (grantId, name, platform, scope, maxSecurityTier, issuedAt, expiresAt, lastSeen if known).
- Show revoked controllers separately.
- Actions:
  - **Pair phone**: call `POST /admin/api/controllers/pairing`, combine the returned session with the MAS sign/enc keys, relay URLs and topic, render `mebular://pair` QR + copy link; countdown.
  - **Revoke**: call `POST /admin/api/controllers/revoke` with confirmation; the grant/topic becomes invalid on all MAS instances.

### Join via phone (new device setup)

- On a new desktop install, choose **Join via phone**.
- Run the access-client `request` flow (bundled with the desktop app) to display `mebular://access` QR.
- The user scans with the phone; the phone approves; the access client receives the certificate and installs identity/config.
- Show progress: waiting → approved → installed → restart daemon.
- If denied/expired, allow a new request.

### Packaging

- Bundle the MAS and access client with the desktop release (major releases).
- Start the MAS as a managed child process with a local config (relay URLs/tokens, LAN port, daemon home).
- Do not expose the MAS admin/MCP credentials to the renderer or phone.
- Logs: IDs/types/decisions only; no secrets/content.

## Security

- Pairing session is created only by an explicit local action; one-time, short TTL.
- QR contains public keys + one-time secret; no master/private keys.
- Revoke requires local admin; writes `controller_revoke`.
- The desktop UI may show devices/controllers (admin plane); the mobile UI must not.
- No desktop UI is required for phone-only approval after pairing, as long as a MAS/daemon is online.

## Tests

- Pairing QR renders and expires; grant appears in the list; revoke removes it.
- Join via phone with low/medium/high; high cosign; deny/expiry.
- Desktop restart: MAS reconnects; controller grant still valid; access request state resumes/cleans up.
- Packaging smoke: MAS/access client present in the signed desktop build; no secrets in logs.

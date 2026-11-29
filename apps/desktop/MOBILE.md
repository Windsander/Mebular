# Desktop / Console · Mobile controllers and Join via phone

Status: Mobile v1.0.0, desktop/console slice (main PR 4). Integration with the in-progress
daemon controller endpoints is marked **pending G1** until PR1 lands on main.

## Entry points

| Entry | Where | What it does |
|---|---|---|
| Mobile controllers | Console → Settings → **Mobile**; tray → **Mobile controllers** | Lists controller grants, pairs a phone, revokes a grant. |
| Join via phone | Desktop wizard → **Join via phone**; console → Settings → Mobile → **Open desktop join helper** | Runs the bundled `access-client request --json`, shows the `mebular://access` QR, and mirrors its states. |

No device control is added to the phone in this PR. The desktop/console is the admin plane.

## Controller endpoint contract (owned by PR1)

The UI calls only these existing local-admin endpoints:

```text
GET  /admin/api/controllers
POST /admin/api/controllers/pairing
POST /admin/api/controllers/revoke
```

- Auth: existing loopback admin semantics (`/admin/api/*`), never MCP tokens.
- Writes use the existing CSRF double-submit token issued by `GET /console/`.
- The console never sends an admin/MCP credential to the renderer through a new IPC channel;
  Electron IPC exposes only fixed operations.

`GET /admin/api/controllers` may return either:

```json
{ "ok": true, "controllers": [{ "grant": { "...": "ControllerGrant" }, "lastSeen": 0 }], "revoked": [{ "grantId": "..." }] }
```

or the equivalent `grants` / `revokes` names. A missing endpoint (404/405) is shown as
**unavailable**; the console never renders a demo list.

`POST /admin/api/controllers/pairing` must return the one-time session and the MAS/network
context needed by `PairingPayload` (MOBILE_CONTRACT §6.1). If the endpoint only returns the
session, the desktop main process may attach the local public MAS context below. Without it,
the console reports `PAIRING_CONTEXT_INCOMPLETE` and generates no QR.

### Local MAS public context (optional bridge)

When the MAS runs as a separate managed process, it may publish its **public** pairing context
at `<home>/mobile-access/mas.json` (or `context.json`):

```json
{
  "v": 1,
  "network": {
    "id": "hex sha256(masterPublicKey)",
    "name": "network name",
    "masterPublicKey": "base64url Ed25519",
    "fingerprint": "display fingerprint"
  },
  "mas": {
    "id": "hex sha256(masSignPublicKey)",
    "signPublicKey": "base64url P-256",
    "encPublicKey": "base64url P-256",
    "relayUrls": ["https://relay.example"],
    "topicId": "opaque topic"
  }
}
```

Rules:

- file contains **public** fields only; any private/secret/token key rejects the whole file;
- the desktop main process reads it, never the renderer or the phone;
- no context → no QR (fail closed). This file is a bridge until the pairing endpoint returns
  the full payload, and is covered by the local HTTP fixture tests.

## Join via phone (access-client)

The wizard launches a fixed command; renderer parameters never become shell arguments:

```text
access-client request --json [--home <home>]
```

Expected JSON lines (Desktop adapter v1; additive, stdout only):

```json
{"type":"qr","uri":"mebular://access?d=..."}
{"type":"state","state":"waiting"}
{"type":"state","state":"approved"}
{"type":"state","state":"installed"}
{"type":"state","state":"restart-required"}
{"type":"error","code":"...","message":"..."}
```

- A bare `mebular://access?d=...` line is also accepted.
- `approved`, `installed`, and `restart-required` are shown only when the access client reports
  them. The desktop never synthesizes a certificate, invite, or install state.
- The restart action calls the existing daemon restart only after `restart-required`; the UI
  does not claim the daemon is healthy until the console/health probe says so.
- If the client is absent, the UI shows the command and can preview a pasted
  `mebular://access` link (public request payload) without claiming approval or installation.

Access-client resolution order (first existing file wins):

1. `MEBULAR_ACCESS_CLIENT` (absolute path configured by the deployment);
2. `<resources>/mobile/access-client/dist/access-client.mjs` (or `cli.mjs`, `index.mjs`);
3. `<resources>/mobile/access-client/bin/access-client.mjs`;
4. `<resources>/mobile/access-client/access-client[.exe]`;
5. development checkout `mobile/apps/access-client/{dist,bin}`.

## Packaging (major desktop releases)

`apps/desktop/scripts/prepare-build.mjs` always stages `apps/desktop/build/mobile/`:

```text
build/mobile/
  manifest.json      # version + which bundles are present (no secrets)
  README.md
  access-client/     # only if mobile/apps/access-client has a build artifact
  mas/               # only if mobile/services/mas has a build artifact
```

`electron-builder.yml` ships this directory as `<resources>/mobile`. The MAJOR desktop release
that first includes mobile must build both mobile artifacts before `prepare-build`; patch
releases may reuse the same compatible major artifacts. Missing artifacts are recorded as
`present: false` and are never faked.

The MAS is a separate managed process. Its admin token, MCP token, relay topic tokens and
private transport key must stay on the MAS host (0600); they are not packaged into the renderer,
the QR, or the phone. This PR does not start the MAS yet; it prepares the resource layout and
the controller/join surfaces so E2 can wire the managed child process.

## Security / tests

- Pairing sessions are created only by an explicit local click, one-time, TTL ≤ 10 minutes.
- QR contains public keys + one-time secret only; no master key, private key, admin/MCP token.
- Revoke requires local admin + CSRF and is written as `controller_revoke` by the daemon (PR1).
- Logs expose IDs/types/decisions only; pairing secrets and access-client stderr are redacted.
- Tests:
  - `tests/desktop/mobile.test.mjs` — local HTTP fixture for list/pair/revoke + CSRF, missing
    endpoint behavior, MAS context validation, access-client resolution/events, packaging
    staging, and no secret leakage.
  - `tests/console/mobile.test.mjs` — canonical payload/URI, countdown, grant partition/revoke
    body, access-link validation.
  - Integration with the real PR1 endpoints and a real access-client is **pending G1/G2**.

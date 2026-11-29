# Network Access Layer (MAS) v1

Status: M0 rev 2 (2026-11-29), pending R1/R2 re-review

## 1. Purpose

The Mobile Access Service (MAS) is the network's ingress/egress for the mobile accessor. It turns an E2E mobile envelope into local daemon/MCP calls and turns network state into E2E envelopes. It is not a central dispatcher, trust anchor, memory store, or task executor.

Multiple MAS instances may run on member devices. The app sees one logical network; the MAS pool is internal.

## 2. Responsibilities

- Terminate mobile E2E envelopes (P-256).
- Verify ControllerGrant, scope, tier, expiry, revocation.
- Pair phones (via daemon pairing session).
- Process access requests: verify device request + phone approval, create/approve security approval, generate/redeem invite, deliver certificate.
- Submit tasks to the network: resolve target via `task_targets`, call `task_submit`, map results.
- Redact device/agent/topology details from app-visible data.
- Maintain local audit records (command type, IDs, decisions, result status; no content).
- Publish push hints via the push sidecar.
- Health/reconnect/queue with TTL and idempotency.

## 3. Non-responsibilities

- No memory read/write, no graph sync, no libp2p node.
- No master key, no device private key, no controller private key.
- No certificate issuance itself; it calls the daemon's join service.
- No central task queue; tasks live in Fleet/graph.
- No central membership directory; policy comes from `__policy__`.
- No direct control over which device executes a task.

## 4. Local interfaces

| Need | Interface | Notes |
|---|---|---|
| Pairing session + grant | daemon `POST /admin/api/controllers/pairing` (desktop admin), `POST /admin/api/controllers/grant` (`mobile.access`, controllerProof) | new additive main PR; MAS cannot create sessions |
| Mobile access approval | daemon `POST /admin/api/controllers/mobile-access` (`mobile.access`) | daemon re-verifies phone approval, high-tier cosign, invite/join, returns identity/securityApproval |
| Policy snapshot | daemon `GET /admin/api/controllers/policy` (`mobile.access`) | level/admitted/controllerGrants/controllerRevokes; no memory read |
| Revoke grant | daemon `POST /admin/api/controllers/revoke` (desktop admin) | writes `controller_revoke` |
| Task tools | MCP `/mcp` with scoped bearer (`task.write`, `task.read`) | existing 29 tools |
| Health/version | `/healthz`, `/app/embed/info` | existing |

The MAS holds only a `mobile.access` token plus task MCP scopes. It does **not** hold `memory.admin` or `memory.read`, and cannot call the generic security-approval or invite admin endpoints. The daemon mobile endpoint performs the privileged approval/invite/join only after verifying the phone's ControllerGrant and AccessApproval proof. Neither the MAS admin nor the relay can mint a grant or self-approve a mobile join.

## 5. Runtime

- Node/TypeScript process, one per member device that enables mobile access.
- Outbound ntfy WebSocket/HTTP; optional LAN WebSocket listener.
- No inbound WAN port.
- Local state: SQLite or JSON at `<home>/mobile-access/` with 0600; contains controller grant cache (public), pending requests, task mappings, replay cache, audit log. No memory content.
- Pairing sessions are stored by the daemon, not the MAS.
- On startup: load config, connect relays and start health. Additional MAS keys come only from the pairing payload; v1 does not trust `mas.announce`.

## 6. Controllers

- One MAS can serve multiple controllers (phones).
- Each controller is identified by `controllerId` and grant ID.
- Grants are verified per request; a cache is allowed but must be invalidated on revocation/policy change.
- A controller's topic is per MAS/controller; rotating a topic requires a re-pair. `topic.rotate` is not a v1 envelope kind.

## 7. Access request handling

See `MOBILE_CONTRACT.md` §8. MAS steps:

1. verify device request signature/TTL/networkHint and the fail-closed phone approval (grant/requestHash/tier/namespace);
2. idempotency by requestId;
3. call the daemon `POST /admin/api/controllers/mobile-access` with the grant, request, approval, namespace and tier. The daemon re-verifies the phone proof; for high tier it creates `security_approval(op:join)` with `initiator = joining device` and cosigns; it generates/redeems the invite and returns identity/certificate/securityApproval;
4. publish `access.granted` to the device topic using an allowlisted relay and the MAS's own credential;
5. audit outcome (IDs/type/decision only).

The MAS does not call `/admin/api/security/approvals` or `/admin/api/invite` directly and does not hold `memory.admin`/`memory.read`. A compromised MAS cannot self-approve a high-tier join or mint a grant; the daemon verifies the phone's signatures.

If any step fails after the invite is generated but before delivery, the invite is consumed/expired; the phone retries with a new request. No certificate is left unaccounted.

## 8. Task handling

See `MOBILE_CONTRACT.md` §9. MAS steps:

1. verify grant;
2. `task_targets` → candidates;
3. filter by capability, permissions, online/capacity;
4. rank by role/status;
5. `task_submit` with derived reserved `taskId` + `clientRequestId` metadata (daemon dedupes by taskId);
6. return accepted or NO_TARGET;
7. poll/subscribe status; push updates;
8. redact device/agent/topology;
9. cancel/retry map to existing tools.

The MAS must not expose target IDs in errors. `NO_TARGET` is a network-level reason.

## 9. Availability

- At least one MAS/daemon online is required for approvals/tasks.
- Two relays recommended; MAS publishes/subscribes to all.
- LAN direct fallback.
- If all MAS offline: app shows unreachable; queued commands wait; no fake success.
- MAS restart: reload mappings; replay window; pending commands idempotent.

## 10. Observability

- Metrics: connected controllers, relay health, queue depth, command counts by kind/result, push failures, task latency.
- Logs: IDs, types, decisions, error codes; never intent/result/token/name/device IDs.
- Health endpoint for the app: `healthy | degraded | unreachable` + last sync; no topology.

## 11. Deployment

- Desktop app bundles/starts the MAS (recommended) or CLI/service on a NAS/mini PC.
- Config: relay URLs/tokens, LAN listen, daemon home, MCP token, log level.
- Secrets: relay topic tokens and the scoped `mobile.access` token; 0600; never in the app. No `memory.admin`/`memory.read` credential.
- Upgrade: version check with daemon/core; reject incompatible protocol; keep N-1 compatibility within a core major.

## 12. Failure modes

| Failure | Behavior |
|---|---|
| relay down | switch to next; LAN direct; queue |
| daemon down | MAS unhealthy; app pending; no approval/task |
| MAS down | app switches MAS; pending commands retried by clientRequestId |
| join service down | access request fails cleanly; no cert; phone sees error |
| invite consumed but delivery failed | request expires; user retries; no duplicate cert |
| policy stale | fail closed for approvals; show degraded |
| clock skew | reject envelopes outside window; show clock error |

## 13. Security review gates

- No plaintext content in logs/relay/push.
- Grant verification every request; revocation fail-closed.
- Pairing endpoint not a generic signing oracle.
- Admin/MCP credentials local only.
- Rate limits and queue bounds.
- Real-device E2E with relay capture.

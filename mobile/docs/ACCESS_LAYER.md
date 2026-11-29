# Network Access Layer (MAS) v1

Status: frozen for v1.0.0 (M0)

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
| Pairing session + grant | daemon `POST /admin/api/controllers/pairing`, `POST /admin/api/controllers/grant` | new additive main PR; loopback admin only |
| Revoke grant | daemon `POST /admin/api/controllers/revoke` | writes `controller_revoke` |
| Security approvals | `POST /admin/api/security/approvals`, `POST /admin/api/security/approvals/:id/approve` | existing; daemon signs cosign |
| Invite | `POST /admin/api/invite` | existing; endpoint override, approvalId |
| Join redeem | local `startJoinService` + `requestJoin` | existing; loopback |
| Task tools | MCP `/mcp` with scoped bearer (`task.write`, `task.read`) | existing 29 tools |
| Policy/roster | local daemon admin/MCP | read-only for member/agent routing |
| Health/version | `/healthz`, `/app/embed/info` | existing |

The MAS holds a local admin credential and a scoped MCP token. Neither is ever sent to the phone.

## 5. Runtime

- Node/TypeScript process, one per member device that enables mobile access.
- Outbound ntfy WebSocket/HTTP; optional LAN WebSocket listener.
- No inbound WAN port.
- Local state: SQLite or JSON at `<home>/mobile-access/` with 0600; contains controller grant cache (public), pending requests, task mappings, replay cache, audit log. No memory content.
- Pairing sessions are stored by the daemon, not the MAS.
- On startup: load config, connect relays, publish `mas.announce` if secondary, start health.

## 6. Controllers

- One MAS can serve multiple controllers (phones).
- Each controller is identified by `controllerId` and grant ID.
- Grants are verified per request; a cache is allowed but must be invalidated on revocation/policy change.
- A controller's topic is per MAS/controller; rotating a topic requires a re-pair or a signed `topic.rotate` message (v1: re-pair).

## 7. Access request handling

See `MOBILE_CONTRACT.md` §8. MAS steps:

1. verify device request signature/TTL/networkHint;
2. verify phone grant/approval;
3. idempotency by requestId;
4. high tier: create `security_approval(op:join)` with `initiator = joining device`, then approve it with the local daemon's device identity; the phone's ControllerGrant authorizes this action. The approval event author and cosign approver are the local daemon; the joining device's subscription uses the returned initiator/nonce/cosign. This is the single-MAS high-tier path, not a second-device requirement;
5. invite with approvalId;
6. redeem locally for the device public key;
7. publish access.granted to the device topic;
8. audit outcome.

If any step fails after the invite is generated but before delivery, the invite is consumed/expired; the phone retries with a new request. No certificate is left unaccounted.

## 8. Task handling

See `MOBILE_CONTRACT.md` §9. MAS steps:

1. verify grant;
2. `task_targets` → candidates;
3. filter by capability, permissions, online/capacity;
4. rank by role/status;
5. `task_submit` with clientRequestId (daemon derives mobile task ID);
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
- Secrets: relay topic tokens, local admin token; 0600; never in the app.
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

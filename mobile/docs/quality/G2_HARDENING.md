# G2 hardening evidence (0.4.0)

Status: code findings closed on `mobile/v1`; real-device/store/soak evidence remains
pending and is not claimed here.

Source: R1 security re-review and R2 protocol/compatibility re-review of `9454b949`.
The final verdicts were G0 conditional and G2 No-Go; the table below maps every
blocking item to the fix and its regression test. The signed-pairing/security
follow-up main PR #346 merged at `5e50eff5`; CI timing follow-up #347 merged at
`a87a2874`; `mobile/v1` merged both main commits.

| Finding | Fix | Evidence |
|---|---|---|
| App/MAS capability mismatch (`task.read.v1` vs `task.list.v1`) | shared `MOBILE_REQUIRED_CAPABILITIES`; app hello and MAS validation use the same five | `apps/app/test/client.test.ts`, `apps/access/test/service.test.ts` |
| Unknown envelope kind prototype bug (`kind in DIRECTIONS`) | `Object.prototype.hasOwnProperty.call` in protocol and app copies | `packages/protocol/test/envelope.test.ts`, `apps/app/test/envelope.test.ts` |
| Signed names not NFC | validators reject non-NFC network/device/controller names | `packages/protocol/test/pairing.test.ts`, `grant.test.ts` |
| Malformed grant throws TypeError | exported `validateControllerGrantShape`; `verifyControllerGrant` returns `{ok:false,reason}` | `packages/protocol/test/grant.test.ts` |
| `authorize.ts` accepted raw envelopes / no tests | requires `OpenedEnvelope`; positive + negative tests | `packages/protocol/test/authorize.test.ts` |
| `SequenceReplayGuard.commit` consumed nonce/seq before duplicate-id check | duplicate check before mutation; sender/entry caps | `packages/protocol/test/replay.test.ts` |
| Base64url accepted padding/`+`/`/`/trailing bits | strict round-trip decoder | `packages/protocol/test/canonical.test.ts` |
| Task idempotency differed for upper/lower UUID | lowercase `clientRequestId` before hashing | `packages/protocol/test/task.test.ts` |
| Unknown nested envelope fields accepted | `from`/`to`/`enc`/`auth` unknown-key rejection | `packages/protocol/test/envelope.test.ts` |
| `sealEnvelope` defaulted seq to 1 | explicit positive seq required | `packages/protocol/test/envelope.test.ts` |
| Replay committed before payload schema validation | `validatePayload` runs before commit; failure releases reservation | `packages/protocol/test/envelope.test.ts` |
| Per-kind payload schema missing | `validateEnvelopePayload` covers all 20 kinds | `packages/protocol/test/payload.test.ts` |
| MAS policy empty `admitted` allowed all issuers | empty list trusts only the network root issuer | `apps/access/test/grants.test.ts` |
| Issuer `device_revoke` did not invalidate grants | separate `revokedIssuerDeviceIds`; checked across the chain | `packages/protocol/test/grant.test.ts`, `apps/access/test/grants.test.ts`, `tests/fleet/controller-grant.test.ts` |
| Relay allowlist default allowed any https | no allowlist = loopback only; token requires allowlist | `apps/access/test/access.test.ts` |
| Global access `requestId` collision/DoS | store/inflight keyed by `(controllerId, requestId)` | `apps/access/test/access.test.ts` |
| High-tier grant had no tier signal / proof not enforced | required `AccessGranted.tier`; high requires initiator + nonce + cosign | `apps/access-client/test/access-client.test.ts`, `apps/access/test/access.test.ts` |
| Pairing QR could swap MAS/relay/topic while keeping fingerprint | daemon signs canonical payload with issuer chain; mobile verifies before confirmation | `tests/mcp/controller-grant.test.mjs`, `packages/protocol/test/pairing.test.ts`, `apps/app/test/pairing.test.ts` |
| Desktop `GET /admin/api/controllers` missing | implemented read-only endpoint | `tests/mcp/controller-grant.test.mjs` |
| `/policy` omitted `deviceRevokes` | endpoint returns them; MAS parses separately | `tests/mcp/controller-grant.test.mjs`, `apps/access/test/grants.test.ts` |
| Fixed vectors incomplete | envelope/grant/access/replay vectors under `packages/protocol/test/vectors/`; report requires them | `packages/protocol/test/vectors.test.ts`, `scripts/protocol-report.mjs` |

## Commands used locally

```text
mobile/: npm run typecheck
mobile/: npm test
mobile/: npm run test:protocol
mobile/: npm run quality:protocol
mobile/: npm run quality:no-mock
mobile/: npm run quality:matrix
root:   npm test -- tests/mcp/controller-grant.test.mjs tests/fleet/controller-grant.test.ts --runInBand
```

## Still pending (not claimed as pass)

- MAS + access client against a full `mebular serve` daemon and 2-node MAN.
- Relay capture containing no plaintext token/intent/result.
- Real iOS/Android installs, push, low/medium/high approval, task result.
- 24h soak, relay failover, LAN fallback, MAS failover, lost-phone revoke drill.
- TestFlight/Play internal builds and store metadata.
- Core 0.4.0 release commit/tag: the current core is 0.3.7, so
  `release-manifest.mjs generate --core-ref 75119885` rejects the manifest with
  `coreVersion 0.3.7 is below the mobile v1 minimum 0.4.0`. The final MR cannot
  carry a valid manifest until core 0.4.0 exists.

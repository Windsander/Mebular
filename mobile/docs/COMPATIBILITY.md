# Mobile Compatibility Matrix v1

Status: frozen for v1.0.0 (M0)

## 1. Version axes

| Axis | Value | Rule |
|---|---|---|
| Mobile marketing version | `0.4.0` if ready at core 0.4.0 release; otherwise next core major | follows mainline major |
| MAS version | same major as core (e.g. `0.4.0`) | follows mainline major |
| Protocol version | `1` | independent major; additive minors |
| Core compatibility | `>=0.4.0 <0.5.0` for the 0.4.0 mobile release | declared in app manifest |
| Build number | independent monotonically increasing integer | CI-owned |

If core 0.4.0 ships before mobile is ready, the first mobile release is the next core major (for example 0.5.0); do not backfill a 0.4.0 mobile release. If mobile is in store review while mainline is still 0.4.x, it may still release as 0.4.0. If 0.5.0 has shipped, it releases as 0.5.0.

## 2. Required core capabilities

The MAS host must run a core with:

- join token + join service + `security_approval` cosign (existing);
- controller pairing/grant/revoke endpoints (additive PR 1);
- `joinWithIssuedCertificate` helper (additive PR 2);
- `task_submit` optional reserved `taskId` (`mob-...`) + optional `clientRequestId` metadata + dedupe (additive PR 3);
- desktop mobile pairing/join UI (additive PR 4, for the desktop build).

Other member devices may run older 0.4.x cores; they only need the normal sync/task/policy behavior. The mobile app talks only to a compatible MAS.

## 3. Protocol negotiation

`session.hello` carries `protocolVersion`, `appVersion`, `platform`, `capabilities`, `networkId`.

- Different protocol major → `VERSION_UNSUPPORTED`; app blocks with update instructions.
- Same major, unknown optional capability → ignore; do not fail.
- Same major, missing required capability (e.g. `access.request.v1`) → fail with a clear message.
- MAS/app marketing version mismatch within the same protocol major → warn, allow if capabilities suffice.

## 4. Release manifest

Every mobile release includes `mobile/release-manifest.json`:

```json
{
  "mobileVersion": "0.4.0",
  "buildNumber": 1,
  "masVersion": "0.4.0",
  "protocolVersion": 1,
  "coreVersion": "0.4.0",
  "coreCommit": "<sha>",
  "ios": { "bundleId": "ai.mebular.app", "build": "1" },
  "android": { "applicationId": "ai.mebular.app", "versionCode": 1 },
  "compatibility": { "core": ">=0.4.0 <0.5.0", "protocol": "1.x" }
}
```

The final mobile MR must include the manifest generated from the actual release commit/tag.

## 5. Upgrade rules

- App update within a protocol major: backward compatible; no data migration beyond local cache schema.
- MAS update within a core major: protocol-compatible; controller grants remain valid.
- Core major update: mobile release follows; app declares the new compatibility range; re-pair not required unless the protocol major changes.
- Protocol major change: new grant/pairing; old app shows a blocking update message; no silent downgrade.
- Store builds: TestFlight/Play internal must install over the previous build; no dev-client dependency.

## 6. Mixed-version scenarios

| Scenario | Expected |
|---|---|
| App 0.4.0 + MAS 0.4.0 + core 0.4.0 | supported |
| App 0.4.0 + MAS 0.4.1 + core 0.4.1 | supported if protocol 1.x |
| App 0.4.0 + MAS 0.3.x | blocked: MAS lacks protocol 1 |
| App 0.4.0 + core 0.5.0 MAS without mobile support | blocked: no compatible MAS |
| Old member device (0.3.x) + mobile-controlled network | allowed; it just syncs/tasks normally, no mobile API |
| Two MAS instances, one stale policy | stale one fails closed for approvals; app can switch |

## 7. Test matrix

- protocol 1.0 vectors;
- app ↔ MAS 0.4.0;
- MAS 0.4.0 ↔ core 0.4.0 (and 0.4.x patch);
- mixed network with one old member;
- upgrade/downgrade/blocked messages;
- store build install/upgrade;
- clock skew, expired grant, revoked grant, protocol mismatch.

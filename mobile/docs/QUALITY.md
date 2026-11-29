# Mobile Quality and Evidence

Status: gate definitions for v1.0.0

No gate evidence may use a fake relay, fake push, fake MAS, fake join, fake task result, simulator-only run, or Expo Go. Test doubles are allowed in unit tests only.

R1/R2 finding-to-fix tracking is in `docs/quality/G2_HARDENING.md`. Code findings are closed; real-device/store/soak/2-node evidence is still pending and is not claimed.

## Evidence layout

```text
mobile/docs/quality/<version>/
  manifest.json                 # version/core/protocol/builds
  matrix.md                     # every row below with pass/fail + evidence link
  protocol/                     # test logs/vectors
  pairing/                      # real phone + desktop screenshots/logs
  access/                       # low/medium/high, LAN/WAN, deny/expiry
  tasks/                        # submit/status/result/cancel/retry/DAG
  push/                         # APNs/FCM killed-app evidence
  relay/                        # failover + capture (no plaintext)
  offline/                      # phone/MAS/relay offline
  revocation/                   # lost phone
  store/                        # TestFlight/Play build links
  soak/                         # 24h report
  security/                     # R1 findings + fixes
```

## Acceptance matrix

| # | Scenario | Pass criteria | Evidence |
|---|---|---|---|
| 1 | Phone pairing | Real QR, grant scope correct, no memory scope | pairing/ |
| 2 | Access low | Device QR → phone one tap → cert delivered → joined | access/ |
| 3 | Access medium | Biometric + tap → joined | access/ |
| 4 | Access high | Biometric + TOTP + tap; MAS cosign; peers verify | access/ |
| 5 | Deny/expiry | No certificate; clear state; retry possible | access/ |
| 6 | Invite fallback | Legacy/headless device joins via LAN/reachable endpoint; high cosign | access/ |
| 7 | Task dispatch | App submits intent to network; no device selector; explicit accepted/NO_TARGET | tasks/ |
| 8 | Task result | Real Fleet execution; status/result/failure; no device IDs | tasks/ |
| 9 | Push | Killed/background app; real APNs/FCM wake; generic payload; fetch/decrypt | push/ |
| 10 | Relay failover | Primary down; secondary; no lost approvals/tasks | relay/ |
| 11 | LAN fallback | All relays down; direct MAS works | relay/ |
| 12 | MAS failover | A down; B continues; same clientRequestId → one task | tasks/ |
| 13 | Offline | Phone/MAS/relay offline; pending; no fake success; recovery idempotent | offline/ |
| 14 | Revocation | Lost phone; all MAS reject old grant; memory/tasks unaffected | revocation/ |
| 15 | Relay capture | No plaintext token/intent/result; replay/tamper rejected | relay/ |
| 16 | Store build | TestFlight/Play internal install; not Expo Go; upgrade path | store/ |
| 17 | 24h soak | Weak network/reconnect/long task/background; no crash/leak | soak/ |
| 18 | Compatibility | App↔MAS↔core matrix; incompatible blocked clearly | manifest/matrix |

## Gate sign-off

- G0: R1 + R2 sign M0 contract.
- G1: 4 additive main PRs plus the security follow-up (#346) merged; main CI green; mobile branch merged main.
- G2: protocol vectors + MAS/access client E2E with real daemon + 2-node MAN; relay capture clean.
- G3: real iOS/Android pairing/access/task/push.
- G4: failover/offline/revocation/24h.
- G5: store builds + manifest + Discussion anchor + final MR.

## No-mock audit

E5/R5 must search for and reject:

- production code paths that return canned grant/cert/task/push responses;
- `TODO`/`FIXME`/`not implemented` in gate paths;
- fake transports enabled by default;
- tests that claim store/device evidence without links;
- app builds that require Expo Go/dev client for the gate.

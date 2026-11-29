# Mobile v1 Final MR Checklist

The final MR is the only mobile change the user reviews. It must be one MR from `mobile/v1` to `mobile/release`, authored by the Chief, after every gate passes.

## Preconditions

- [ ] G0 contract signed by R1/R2; no open critical/high findings.
- [ ] R1/R2 G2 findings in `docs/quality/G2_HARDENING.md` closed; fixed vectors pass.
- [ ] M1–M4 plus security follow-up M5 (#346) merged to `main`; main CI green.
- [ ] `mobile/v1` merged the exact core release tag/commit.
- [ ] All execution branches merged; no uncommitted work.
- [ ] `npm ci && npm test && npm run typecheck` green in `mobile/`.
- [ ] `npm run quality:protocol` shows 56+ tests and required `vectors` category pass.
- [ ] `mobile-ci.yml` green on the final commit.
- [ ] No production mock/fake/canned path; E5 no-mock audit clean.
- [ ] `release-manifest.json` generated from the final commit; core/protocol/build versions correct.
- [ ] iOS TestFlight and Android Play internal builds installed on real devices; store submission prepared.
- [ ] Acceptance matrix all pass with evidence links; no pending rows.
- [ ] Relay capture shows no plaintext token/intent/result.
- [ ] 24h soak report attached.
- [ ] Revocation/lost-phone drill passed.
- [ ] Discussion anchor created/updated with version matrix, store links, boundaries.
- [ ] Version rule verified: 0.4.0 if ready at 0.4.0 release; otherwise the next major; no backfill.
- [ ] No changes outside `mobile/**` and `.github/workflows/mobile-*.yml` (main PRs are separate).

## MR body template

```markdown
## Mobile v<version> (core <core>)

Single mobile accessor release: approver + dispatcher, no device control.

### Scope
- iOS + Android signed builds
- ControllerGrant pairing
- Access request QR + phone approval (low/medium/high)
- Invite fallback
- Network task dispatch + result/push
- Relay/LAN failover, offline, revocation

### Evidence
- Acceptance matrix: <link>
- Protocol vectors: <link>
- Real-device E2E: <link>
- Push: <link>
- Relay capture: <link>
- 24h soak: <link>
- Store builds: <links>
- Security review: <link>

### Compatibility
- App <version> / MAS <version> / protocol 1.x / core <range>
- Upgrade/rollback: <link>

### Boundaries
- At least one MAS/daemon online for WAN approvals/tasks.
- APNs/FCM are generic wake transports; content is E2E.
- Mobile does not read memory, execute tasks, or hold master keys.

### Release anchor
<Discussion link>
```

## Post-merge

- [ ] Tag `mobile-v<version>` on `mobile/release`.
- [ ] Publish store rollout per plan.
- [ ] Update Discussion anchor and README mobile section.
- [ ] Start the next major compatibility window; keep N-1 within the protocol major.

## Reject conditions

- Any gate pending/failed.
- Any fake relay/push/MAS/join/task result.
- Simulator/Expo Go used as final evidence.
- Device/agent selector in the app.
- Memory scope or task execution in the app.
- Version mismatch with the core release.
- Evidence missing or unverifiable.

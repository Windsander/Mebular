# Mobile Integration Plan (Chief)

Status: execution integration

## Merge order

1. **Main PRs**
   - M1 controller grant (includes security approval `initiator` override and controller read path)
   - M2 joinWithIssuedCertificate
   - M3 mobile task id
   - M4 desktop pairing/join UI
   - Merge only after required checks; record the Chief review comment.
2. **Core into mobile**
   - `mobile/v1` merges `origin/main` (including M1–M4).
   - Run `npm ci`, protocol tests, mobile CI.
3. **Workstream branches into `mobile/v1`**
   - E5 QA harness (low conflict; do first).
   - E2 MAS (transport interface, high-tier initiator, policy read path).
   - E4 transport/push/access client (shared transport, PR2 helper reuse).
   - E3 App (protocol types, P-256, no device concepts).
   - E1 protocol is already on `mobile/v1`; reconcile any remaining protocol changes.
4. **Lockfile**
   - After each workstream merge, run `npm install` at `mobile/` root, resolve workspace deps, commit the lockfile.
   - Do not merge a branch with a private lockfile or duplicate workspace package.
5. **Integration fixes**
   - Verify the watchlist in `EXECUTION_BOARD.md`.
   - Remove duplicate implementations (access-client install, transport interfaces).
   - Run the protocol vectors, MAS integration, app typecheck, no-mock audit.

## Conflict hot spots

- `mobile/package.json` / `mobile/package-lock.json`: multiple sessions add workspaces/deps.
- `mobile/tsconfig.json`: add references for new packages/apps.
- `.github/workflows/mobile-ci.yml`: E5 may extend; keep one workflow.
- `mobile/packages/protocol/src/index.ts`: E1/E3/E4 may add exports; union them.
- `mobile/apps/access/src/transport/types.ts`: must re-export the shared protocol `Transport`; do not keep a third definition.
- `mobile/apps/access-client/src/install.ts`: must use the main PR2 helper; do not ship the local duplicate.

## Verification after each merge

- `cd mobile && npm ci && npm run typecheck && npm test`
- `npm run check:architecture` (root, for M1–M4)
- Protocol vector report
- No-mock audit
- Build/start MAS with `--check` config
- App typecheck (native build blocked until Xcode/Android SDK/credentials)

## Final gate

- `mobile/v1` green on Mobile CI.
- All acceptance matrix rows pass with real evidence; none pending.
- Final MR `mobile/v1` → `mobile/release` includes:
  - `mobile/release-manifest.json`
  - evidence pack
  - store build links
  - Discussion anchor
  - rollback/runbook
- Chief opens the MR only when the above is true.

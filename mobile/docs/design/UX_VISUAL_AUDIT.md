# Mobile UX Visual/Interaction Audit (U3)

Status: review findings for the UX build session. Implement P0 first; keep the main flows at or below 3 user actions.

## P0

1. **Home action deck**
   - Current: three equal sections + "See all"; no filled primary action, no new-task entry; recent results show intent only and open a tab, not the item.
   - Change: compact header (eyebrow + network chip) + one 54pt filled `Scan access code` + 48pt outline `New task` + real counts (`awaiting network / running / results`) + at most one recent result; open the task detail directly; remove the footer about text.
   - Acceptance: 390×844 first screen shows network, primary action, task entry, and the first result without scrolling; one filled primary per screen.

2. **Pending semantics**
   - `submitted`/`approving` is "already approved, waiting for network", not "pending approval"; the badge must count only actionable requests. If there is no persistent inbound inbox, show no badge.
   - Split selectors: `actionableAccess` vs `awaitingAccess`; use the same wording in Home, tab, and Access.

3. **Access main flow is a protocol debugger**
   - Current: 3 scan entries, 2 sheets, nested deny dialog, full fingerprint, service id, tier/namespace in the main path.
   - Change: one ActionCard; one staged sheet (`scan → review`) with `Back` and a 54pt `Approve access`; deny inline; review shows requester, network, short safety code (expand for full), expiry; tier/namespace under `Advanced`; high TOTP only when needed.
   - Acceptance: Access tab → approve ≤3 UI steps, one sheet; default approval needs no typing; deny has no second modal.

4. **Tasks list first**
   - Current: full form at top, submit below the fold, 5-segment deadline, draft lost on tab switch.
   - Change: list + 54pt `New task`; creation in a full-screen sheet with intent autofocus, `More options` for tag/priority/deadline, sticky submit; date/time picker for custom deadline; keep tabs mounted so drafts survive.
   - Acceptance: Home → New task → submit ≤3 taps; existing tasks visible immediately.

5. **Truthful feedback**
   - Per-action busy (`approve`/`deny`/`scan`), not one `busy` that spins Approve during Deny.
   - Use `Sending…`, `Queued offline`, `Cancelling…`, `Awaiting network`, `Sent`, `Accepted` from the actual state + connection; never say "Queued offline" while online.
   - Clear `lastError` after a successful action; show errors in the sheet or a snackbar above the tab bar.
   - Cancel only when actionable; otherwise show "Cancel after the network accepts".

## P1

6. **Network context / IA**
   - NetworkBar opens `NetworkPicker`; show a network chip on Access/Tasks; remove duplicate Pair buttons; consider 4 tabs with Networks in Settings.
   - Network cards show name/connection/active/last sync only; fingerprint/grant/scope in a details sheet.

7. **44pt touch targets**
   - Segments ≥44; Banner action/dismiss 44; torch 44–48; whole ToggleRow pressable; primary decisions 54.

8. **Light contrast**
   - Light pill labels need darker text (success `#176B49`, warning `#6F4A00`, accent `#8A4A12`, danger `#9E3232`, info `#205B7A`) or normal text; badge larger/darker; stronger card border/shadow; QR overlay 70–75%.

9. **Dynamic Type / narrow**
   - Root screen titles 22–24/28, no subtitle on utility tabs; move right-side actions below the title at >1.3 font scale; allow body/status to grow; no fixed 1.5–1.8 caps.

10. **Accessibility**
    - Field label binds to input; tab badge reads "N awaiting"; cards have combined label + hint; decorative icons hidden; Modal focuses title and restores trigger; Segmented uses radio group semantics; errors announce.

11. **Internal data**
    - No full fingerprint/service id in lists or a11y labels; use a short 4×4 safety code with expand/copy; diagnostics under Advanced; Task detail result before metadata and show errorCode/summary.

12. **Pairing short flow**
    - Single sheet 3 stages: scan → confirm → done; paste folded under "Can't scan?"; remove service id; allow cancel; Done returns to the origin screen; one retry action; reset scanner lock on access errors.

13. **Settings IA**
    - Groups: Common / Security / About; diagnostics in a subpage; revoke near access; TOTP QR or "Manual setup" fold; per-action busy.

14. **Task detail**
    - state → intent → result → artifacts → collapsed details; show error summary; cancel limits; errors inside the sheet.

15. **Visual system**
    - Align tokens with the console (navy/cyan/amber, mono eyebrow) while keeping mobile 15/22 body and 44pt touch; use 11pt mono uppercase section labels; light cards get a subtle shadow, dark uses surfaceAlt + border; active network fixed 2px ring (no layout jump).

## Re-check

- 360×800 and 390×844; 100%/200% font; light/dark.
- Every touch target ≥44×44; primary 54.
- VoiceOver/TalkBack through the three main flows.
- State matrix: offline/queued/sent/submitted/issued/joined/denied/failed; no fake success; Deny never spins Approve.
- Step counts: Home→task ≤3; Access scan→approve ≤3; pairing ≤3.

# Mobile Threat Model v1

Status: M0 rev 2 (2026-11-29), pending R1/R2 re-review

## 1. Assets

- Network master public key and device certificate chains.
- Controller P-256 private key (phone hardware store).
- Device Ed25519 private key (daemon/access client).
- ControllerGrant and approval signatures.
- Task intents, statuses, results.
- Pairing secrets, relay topic secrets.
- Membership/policy state and revocation records.

Non-assets for mobile: user memory content, master private key, recovery shares, Fleet execution state.

## 2. Trust boundaries

| Component | Trust level | Can do | Cannot do |
|---|---|---|---|
| Phone app | user-controlled accessor | sign controller requests, approve access, submit tasks | read memory, execute tasks, mint grants, sign as a device |
| MAS | member-device process | verify grants, call local daemon, route tasks, sign responses with transport key | mint grants, decrypt phone private keys, read memory via the mobile API |
| daemon | member device | issue device certificates, sign security approvals, execute local policy | be controlled by relay/push |
| relay (ntfy) | untrusted transport | store/forward ciphertext, see topic/metadata | decrypt, authorize, forge, replay undetected |
| push provider | untrusted transport | wake the app with generic text | read content, authorize |
| pairing QR / access QR | one-time credential | establish pairing/access intent | be reused after TTL/consumption |
| access client | new device bootstrap | generate device key, display request, install certificate | issue its own certificate |

## 3. Threats and controls

### T1 Relay compromise

Controls: E2E P-256 ECDH + AES-256-GCM; signatures; opaque topics; no plaintext tokens/intents/results; replay cache; TTL. Residual: traffic analysis (topic/time/size). Mitigation: random topics, padding optional, no network names in topic.

### T2 Push provider compromise

Controls: generic payload only (opaque message ID); content fetched via E2E envelope; no access requester name, network name, task text, or device ID. Residual: timing/volume metadata.

### T3 Phone loss/theft

Controls: P-256 key in Secure Enclave/Keystore (hardware-backed; default signing does not require per-signature biometrics), explicit biometric authentication for medium/high approvals, TOTP for high, grant expiry, remote `controller_revoke`, app wipe. Low-tier approvals are one tap by design. Impact bounded to control plane; memory/master keys/tasks unaffected. Residual: an unlocked phone can approve low-tier requests until revocation propagates; a phone whose key was created with per-signature biometric protection requires re-pairing to use the one-tap low-tier path.

### T4 Malicious access requester

Controls: device signature over request; phone human approval; fingerprint comparison; TTL; rate limits; deny/block; high-tier TOTP; no certificate without approval. Residual: user approves a wrong fingerprint; mitigate with prominent fingerprint and name mismatch warnings.

### T5 Malicious/compromised MAS

Controls: MAS is already a member device under device-level trust; ControllerGrant limits mobile actions; scope/tier checks; audit; device revocation. The MAS holds only `mobile.access` + task scopes, not `memory.admin`/`memory.read`; grant issuance and high-tier join approval are performed by the daemon only after verifying the phone's controller proof/approval. Residual: a compromised member device can act as that device; mobile cannot extend trust beyond the device model. Detect via audit/health; revoke device.

High-tier single-MAS note: the daemon is both the approval event author and the cosign approver, while `initiator` is the joining device. This is intentional: the phone's ControllerGrant + AccessApproval authorize the daemon to cosign, and the network verifies the daemon's device signature. It does not create a new network trust root, but a compromised daemon can self-approve joins; this is within the existing device-compromise boundary.

### T6 ControllerGrant forgery/privilege escalation

Controls: grant signed by admitted device; chain to master key; scope/tier/expiry; subject binding; MAS re-verifies every request; no generic signing oracle (pairing-session-bound endpoint); revocation event. Residual: compromised issuer device can mint grants; same as device compromise.

### T7 Replay/tamper/out-of-order

Controls: envelope signature, AEAD AAD, nonce cache, seq high-water mark, timestamp window, message ID dedupe. Multi-relay duplicates are deduped. Residual: a message delayed within the window may arrive late; UI uses ts and state version.

### T8 Pairing QR theft

Controls: signed pairing payload (Ed25519 over the canonical payload, issuer device certificate chain to the network master), one-time secret, short TTL, consumption, network fingerprint display, user confirmation. A QR that keeps the real network fingerprint but swaps the MAS/relay/topic fails signature verification. Residual: someone who photographs the QR before pairing can race the user; TTL/consumption limit; desktop can revoke the resulting grant.

### T9 Access QR substitution / malicious MAS pin

Controls: signed pairing payload binds network, MAS list, relay URLs, topic and session; device signature on the access request; phone displays fingerprint and name, user compares with device screen, TTL; MAS re-verifies grant/approval. Residual: user ignores a fingerprint mismatch; an attacker who can replace both the QR and the screen the user compares against is outside the QR trust boundary.

### T10 Task result leakage / device topology leakage

Controls: MAS redacts device IDs/names/paths; E2E; app cache encrypted at rest; clear cache; no analytics. Residual: result content itself may contain sensitive data; user responsibility, retention limits.

### T11 Supply chain / build compromise

Controls: lockfiles, dependency review, signed store builds, CI secrets in Environments, no dynamic code download, reproducible as feasible. Residual: platform/toolchain compromise; out of scope for v1 but documented.

### T12 Denial of service

Controls: relay rate limits, topic ACL, MAS per-controller rate limits, request TTL, queue bounds, backoff. Residual: a network-level DoS can make the network unreachable; physical boundary acknowledged.

### T13 Revocation lag

Controls: revocation event propagates via policy sync; MAS checks local policy; phone stops on next ack; short grant TTL. Residual: a MAS that is offline and later comes online must sync before accepting; it fails closed if policy is stale beyond a threshold.

## 4. Security invariants

See `MOBILE_CONTRACT.md` §14. Any violation is a release blocker.

## 5. Out of scope

- Protecting memory content on a compromised member device.
- Preventing a user from approving a request they were socially engineered to approve.
- Hiding traffic metadata from a global passive adversary.
- iOS/Android platform compromise.
- Store operator compromise.

## 6. Review checklist

- Does any new field leak content/metadata to relay/push?
- Is every new message signed and bound to grant/scope/tier?
- Is replay/expiry enforced?
- Can the phone or MAS mint authority?
- Is revocation enforced fail-closed?
- Does the app expose a device/agent selector?
- Is the evidence real (no mock)?

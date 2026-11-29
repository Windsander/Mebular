# Mebular Mobile App (E3)

Expo + React Native + TypeScript accessor app for Mebular Mobile v1. It is a
network accessor only: **approve access** and **dispatch intent**. It has exactly
five areas:

1. **Networks** — paired networks, name/fingerprint, connection state, last sync, QR pairing.
2. **Home** — pending approvals, active tasks, recent results.
3. **Access requests** — scan/paste `mebular://access`, review name + key fingerprint + level, approve/deny, status.
4. **Tasks** — intent, optional capability, priority, deadline, list/detail/cancel/retry. No execution target selector.
5. **Settings** — grant scope/expiry, biometrics/TOTP, notifications, diagnostics, controller revoke, privacy.

There is no device, agent, service-instance, or relay selector anywhere in the UI
or string catalog. A unit test enforces this.

## Run

```bash
cd mobile
npm install
npm --workspace @mebular/mobile-app run typecheck
npm --workspace @mebular/mobile-app test
npm --workspace @mebular/mobile-app run start   # development only; not gate evidence
```

Native builds require the app's native modules (Secure Enclave / Android
Keystore) and must not be validated with Expo Go:

```bash
npm --workspace @mebular/mobile-app run prebuild
npm --workspace @mebular/mobile-app run ios
npm --workspace @mebular/mobile-app run android
```

## Structure

```
src/
  App.tsx, AppShell.tsx       app bootstrap + five-tab shell
  screens/                    Networks, Home, Access, Tasks, Settings, Pairing
  components/                 accessible UI primitives, QR scanner
  core/                       state machines, encrypted cache, outbox, replay,
                              links/validation adapters, TOTP, errors
  protocol/                   app-side envelope/grant/access client and strict
                              schemas over @mebular/mobile-protocol
  native/ (via module)        hardware P-256 key interface
  services/                   runtime, encrypted storage, hardware keys, transport
  state/                      runtime provider + locale
  push/                       generic notification handling, headless wake
  i18n/                       English + Chinese catalogs
  theme/                      light/dark tokens, dynamic-type friendly typography
modules/controller-keys/      local Expo module (Swift + Kotlin)
test/                         pure unit + protocol cross-tests
```

## Contract rev 2 / shared protocol

`@mebular/mobile-protocol` is consumed unchanged. The app follows the merged
`mobile/v1` contract rev 2:

- **P-256 ECDH** for every `encPublicKey`, envelope `enc.epk`, and access
  `response.publicKey`; no X25519 path.
- Pairing validation recomputes `network.id = sha256(masterPublicKey)`,
  `fingerprint`, and every `mas.id = sha256(mas.signPublicKey)`, including
  `additionalMas` (≤8, unique), `topicId`/`topicToken`, relay URL rules, TTL, and
  session secret length. The QR display fields are never trusted.
- `pair.request` carries `networkId`, `masId`, and a hardware P-256
  `controllerProof` over the protocol's canonical
  `{sessionId, networkId, masId, controller}` transcript. `pair.response.sessionId`
  must match.
- `access.request` carries `requestId`; `device.id` must equal
  `sha256(device.publicKey)` (core N1, bytes, not hex text). Decoding is async and
  verifies the requester's Ed25519 signature, TTL, P-256 response key, relay/topic
  rules, and topic token.
- Envelope open requires the **complete recipient PartyRef**, validates party
  ids against keys, role/kind direction, unknown fields/kinds, positive seq,
  nonce/tag/IV sizes, signature algorithm role, timestamp window, and per-sender
  seq high-water. Envelope id is recorded only after authentication; failed
  opens release the reservation. Relay duplicates are ignored.
- Pairing, access, task, list, status, and error payloads are parsed by strict
  app-side schemas; malformed payloads are rejected rather than partially used.
- `AccessApproval` is P-256 signed over the protocol's canonical
  `{requestHash, grantId, decision, tier, namespace, nonce, ts}`. The request hash
  excludes the request signature. `high` requires both biometric and TOTP
  authorization before signing; an internal authorization ticket binds
  requestHash/requester key/tier/namespace/nonce/timestamp and blocks reuse or
  tier/namespace substitution.

### Reused from the protocol package

Types (`Envelope`, `PairingPayload`, `PairRequest/Response`, `AccessRequest`,
`AccessApproval`, `ControllerGrant`, task/list/status types), canonical JSON,
base64url/hex helpers, `validateTaskSubmit`, grant signing bytes and certificate
canonicalization, access approval signing payload, pair request proof signing
payload, `ClientTransport`/transport types, URI decode helpers, and protocol
validators that are pure JavaScript (`assertP256PublicKey`, `assertSecret`,
`assertTtl`, `networkFingerprint`, relay/topic validators).

### Thin adapters (React Native has no Node/WebCrypto path)

- `src/core/hash.ts` uses `@noble/hashes` SHA-256; tests compare against protocol
  vectors.
- `src/core/links.ts` is the local Noble-hash/Noble-signature adapter for the
  shared validator semantics (the protocol's async decoders call WebCrypto).
  Tests cross-check valid/tampered payloads against the protocol package.
- `src/protocol/envelope.ts` uses Noble P-256/Ed25519 plus Noble AES-256-GCM/HKDF,
  with the exact protocol KDF/AAD and signing bytes. Tests cross-open/seal with
  the protocol implementation in both directions.
- `src/protocol/grant.ts` mirrors the protocol verifier without WebCrypto and is
  cross-tested against `verifyControllerGrant`.
- Randomness/uuid come from `expo-crypto` (`src/core/ids.ts`); controller signing
  and ECDH go through the native module.

Task IDs remain server-derived; the app never invents a terminal task state or a
successful result.

## Hardware keys

`modules/controller-keys` is a local Expo module:

- iOS: P-256 Secure Enclave keys created with Security.framework. Signing
  returns raw 64-byte `r||s`; ECDH returns the P-256 x-coordinate. The signing key
  can require biometric access; the encryption key is hardware-backed but does
  not prompt, so inbound envelopes can be opened in the background.
- Android: EC P-256 Android Keystore signing/agreement keys. Signing may require
  strong biometric authentication per use; ECDH uses `PURPOSE_AGREE_KEY`
  (Android 12+). Public keys are exported as uncompressed P-256 points.
- JS receives only public keys, signatures, and ECDH shared secrets. Private keys
  never enter JS. If the native module, Secure Enclave, or Keystore is
  unavailable, the app **fails closed**: pairing and signing are blocked; there
  is no software fallback in the production path. Unit tests use a software
  test double only.

## Transport integration (E4)

The app depends on the shared protocol `ClientTransport` shape
(`publish/subscribe/health/close`) plus two optional conveniences: `pull(topicId)`
for a generic push wake and `registerPushToken(token)`. It never displays
transport names, relays, or topics. Until E4 registers an adapter, the app is
honestly offline and queues commands.

E4 integration point (app startup, before the runtime creates a network client):

```ts
import { registerTransportFactory } from './src/services/transport';

registerTransportFactory((config) => createClientTransport({
  // config.mas: primary + additionalMas, each with topicId/topicToken
  // config.relayUrls, config.topicTokens
  // return an object implementing @mebular/mobile-protocol ClientTransport
}));
```

The client subscribes to every pinned service topic, publishes to the pool with
per-topic tokens, fails over across the pool, and verifies that a response comes
from one of the pinned service keys. `mas.announce` is not used as a trust root
in v1.

## Push

- `expo-notifications` requests permission only when the user enables
  notifications, obtains the APNs/FCM device token, and hands it to the transport
  adapter for network registration.
- Push payloads are generic and contain only an opaque `messageId`
  (`/^[A-Za-z0-9_-]{8,128}$/`). The app ignores any other content, pulls
  ciphertext through the transport, and decrypts locally.
- Notification taps handle cold start; `expo-task-manager` defines a background
  wake task that lazily creates the runtime when the React tree is not mounted.
  APNs/FCM credentials and the push sidecar remain E4/E5 responsibilities.

## Security and privacy

- No analytics, crash reporting, advertising SDK, or remote logging.
- Task intents/results, approvals, requester names, and the outbox are encrypted
  at rest with AES-256-GCM; the cache key is in SecureStore/Keystore-backed
  storage. Replay metadata contains only ids/nonces/timestamps.
- Network profiles (including topic tokens) are stored through the encrypted
  store. Settings contain no secrets.
- The app never reads or writes memory and never executes a task.
- One paired network is active at a time. Switching closes the previous transport
  and reconnects to the selected network; cached tasks/approvals stay per
  network. Generic pushes pull through the active network.
- No default screenshots/notifications contain task text, requester names, or
  network names.
- Dynamic type: text scales to 2×; touch targets ≥48 pt; status uses text + color;
  screen headings, buttons, tabs, and scanner have accessibility labels.

## Known contract limits / follow-ups

- Protocol v1 has **no controller-to-network revoke envelope**. “Revoke this
  controller” removes the grant and cached content on this phone immediately and
  stops all local use; remote revocation is a policy event confirmed by a network
  member. This is shown to the user.
- `AccessRequestPayload` does not carry a tier or namespace. The review screen
  shows the chosen level (bounded by the grant) and a namespace field (default
  `default`). The signed approval binds both. A future contract revision should
  carry the requested namespace/tier in the QR if the network must pre-commit it.
- The MAS returns `access.status`/`access.list.response`; the app does not invent
  an `access.granted` for the controller (that envelope is addressed to the
  requester).
- Large task result chunk download is not implemented in E3; the app displays the
  result/artifacts returned by the MAS and caches them under the configured TTL.
  Chunked blob retrieval belongs to the task-result transport follow-up.

## Verification (local, not gate evidence)

- `npm --workspace @mebular/mobile-app run typecheck` — passes (TS 6.0.3).
- `npm test` in `mobile/` — 67 tests pass (41 app + 26 protocol), including
  cross-implementation envelope seal/open, grant verification, pairing proof,
  access binding, replay/seq, encrypted cache, outbox, TOTP RFC vectors, i18n
  parity/no-device-concepts.
- `npx expo export --platform ios|android` — both JS bundles build.
- `npx expo-doctor` — 19/20; only the React Native Directory server check fails
  (network/external service).
- `npx expo prebuild --platform ios --no-install` — succeeds and autolinks
  `MebularControllerKeys`.

### Native/store blockers (not faked)

- **iOS native build blocked:** Xcode license has not been accepted on this
  machine (`pod install` / `swiftc` stop at the license gate). Real Secure Enclave
  behavior requires a physical device; the simulator has no Secure Enclave.
- **Android native build blocked:** this machine has Android SDK platforms only
  through API 31 while Expo 58 targets a newer compile SDK, and Gradle could not
  resolve the Kotlin `2.2.21` plugin from the plugin portal in this environment
  (Gradle 9.4.1 itself downloaded). Android Keystore ECDH also requires Android
  12+. The module is autolinked by prebuild, but the native compile is not
  claimed.
- **Store/push blocked externally:** Apple/Google developer accounts, APNs/FCM
  credentials, relay/TLS domain, physical iOS/Android devices, and store assets
  (icon/splash/EAS project binding) are not available here. No TestFlight/Play or
  real-device E2E claim is made.
- Expo Go was not used as evidence; only TypeScript/tests and Metro export were
  run.

## Scope boundaries

E3 does not implement the MAS, ntfy/direct adapters, push sidecar, access client,
desktop UI, protocol package changes, or main-branch changes. The merged
`mobile/v1` contract rev 2 and protocol package are unmodified by this app.

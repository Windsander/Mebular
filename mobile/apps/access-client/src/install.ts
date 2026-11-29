// Identity/config installation for a newly approved device.
//
// Two interfaces matter for high-tier joins:
//  - masterPublicKey is passed to joinWithIssuedCertificate as 32-byte HEX
//    (existing Mebular convention), while access.granted carries base64url.
//  - devicePrivateKeyPkcs8 and securityApproval are forwarded to the join helper
//    and to the optional subscription declarer; dropping the cosign would leave
//    a high-tier device unable to be admitted.

import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64,
  bytesToHex,
  hexToBytes,
} from '@mebular/mobile-protocol';
import {
  accessClientStateDir,
  installMarkerPath,
  subscriptionApprovalPath,
} from './store.js';
import type {
  AccessGrantedWithApproval,
  InstallAccessGrantOptions,
  InstallAccessGrantResult,
  JoinWithIssuedCertificate,
  JoinWithIssuedCertificateInput,
  JoinWithIssuedCertificateResult,
  SecurityApproval,
} from './types.js';
import { AccessClientError } from './types.js';
import { masterPublicKeyHex, verifyAccessGranted } from './verify.js';

async function readJson(path: string): Promise<unknown | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new AccessClientError('INSTALL_INVALID', `cannot read ${path}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new AccessClientError('INSTALL_INVALID', `${path} is not valid JSON`);
  }
}

async function writeJson(path: string, value: unknown, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf-8', mode });
  if (process.platform !== 'win32') await chmod(path, mode);
}

async function fileHasContent(path: string): Promise<boolean> {
  try {
    return (await stat(path)).size > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function classifyEndpoint(address: string): 'direct' | 'lan' | 'relay' {
  if (address.includes('/p2p-circuit')) return 'relay';
  const match = address.match(/\/(ip4|ip6|dns4|dns6|dns)\/([^/]+)/);
  const host = match?.[2] ?? address;
  if (host.endsWith('.local')) return 'lan';
  if (/^10\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return 'lan';
  if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return 'lan';
  return 'direct';
}

async function deriveEd25519PublicHex(pkcs8Base64: string): Promise<string> {
  const key = await globalThis.crypto.subtle.importKey(
    'pkcs8',
    base64ToBytes(pkcs8Base64) as BufferSource,
    { name: 'Ed25519' },
    true,
    ['sign'],
  );
  const jwk = await globalThis.crypto.subtle.exportKey('jwk', key) as { x?: string };
  if (typeof jwk.x !== 'string') throw new AccessClientError('INSTALL_INVALID', 'device private key is invalid');
  return bytesToHex(base64UrlToBytes(jwk.x));
}

function mergePeers(existing: unknown, deviceId: string, multiaddrs: string[], now: number): Array<Record<string, unknown>> {
  const peers = Array.isArray(existing)
    ? existing.filter((peer): peer is Record<string, unknown> => peer !== null && typeof peer === 'object')
    : [];
  const filtered = peers.filter((peer) => peer.device !== deviceId);
  const addresses = [...new Set(multiaddrs.filter((address) => typeof address === 'string' && address.length > 0))];
  filtered.push({
    device: deviceId,
    ...(addresses[0] !== undefined ? { addr: addresses[0] } : {}),
  });
  return filtered;
}

function mergeAddressBook(existing: unknown, deviceId: string, multiaddrs: string[], now: number): Record<string, unknown> {
  const book = record(existing);
  const current = Array.isArray(book[deviceId]) ? book[deviceId] as unknown[] : [];
  const byAddress = new Map<string, Record<string, unknown>>();
  for (const entry of current) {
    const candidate = record(entry);
    if (typeof candidate.address === 'string') byAddress.set(candidate.address, candidate);
  }
  for (const address of multiaddrs) {
    if (typeof address !== 'string' || address.length === 0 || byAddress.has(address)) continue;
    byAddress.set(address, {
      address,
      kind: classifyEndpoint(address),
      source: 'paired',
      addedAt: now,
    });
  }
  return {
    ...book,
    [deviceId]: [...byAddress.values()],
  };
}

/**
 * Local fallback for environments where main PR2 (`@mebular/fleet`'s
 * joinWithIssuedCertificate) is not present yet. It mirrors the file shape of a
 * normal Mebular token join, but it does NOT declare the high-tier subscription
 * itself; callers must use the fleet helper or a declareSubscription adapter.
 * This is a temporary G1 replacement item, not the final implementation.
 */
export async function localJoinWithIssuedCertificateFallback(
  input: JoinWithIssuedCertificateInput,
): Promise<JoinWithIssuedCertificateResult> {
  if (!/^[0-9a-f]{64}$/i.test(input.masterPublicKey)) {
    throw new AccessClientError('INSTALL_INVALID', 'masterPublicKey must be 32-byte hex');
  }
  if (typeof input.devicePrivateKeyPkcs8 !== 'string' || input.devicePrivateKeyPkcs8.length === 0) {
    throw new AccessClientError('INSTALL_INVALID', 'devicePrivateKeyPkcs8 is required');
  }
  const derivedPublic = await deriveEd25519PublicHex(input.devicePrivateKeyPkcs8);
  if (derivedPublic !== input.certificate.devicePublicKey || derivedPublic !== input.certificateChain[0]?.devicePublicKey) {
    throw new AccessClientError('INSTALL_INVALID', 'device private key does not match the issued certificate');
  }

  const storagePath = input.storagePath ?? join(input.dir, 'store.jsonl');
  const identityPath = `${storagePath}.identity.json`;
  const configPath = join(input.dir, 'config.json');
  const masterPublicKeyPath = join(input.dir, 'user-master-key.json');
  const peersPath = join(input.dir, 'net', 'peers.json');
  const expectedMaster = hexToBytes(input.masterPublicKey);
  if (expectedMaster.length !== 32) {
    throw new AccessClientError('INSTALL_INVALID', 'masterPublicKey must be 32-byte hex');
  }
  const inviterMultiaddrs = input.inviterMultiaddrs ?? [];
  const now = Date.now();

  let alreadyInstalled = false;
  const existingIdentity = await readJson(identityPath);
  if (existingIdentity !== null) {
    const existing = record(existingIdentity);
    if (typeof existing.deviceId !== 'string' || existing.deviceId !== input.device) {
      throw new AccessClientError('INSTALL_CONFLICT', 'an identity for another device already exists');
    }
    if (existing.publicKeyHex !== input.certificate.devicePublicKey) {
      throw new AccessClientError('INSTALL_CONFLICT', 'an identity with another device key already exists');
    }
    alreadyInstalled = record(existing.certificate).signature === input.certificate.signature;
  } else if (await fileHasContent(storagePath)) {
    throw new AccessClientError('INSTALL_CONFLICT', 'storage has events but no identity; refusing to overwrite');
  }

  const existingMaster = await readJson(masterPublicKeyPath);
  if (existingMaster !== null) {
    const existing = record(existingMaster);
    if (typeof existing.publicKey !== 'string') {
      throw new AccessClientError('INSTALL_INVALID', 'existing master public key file is invalid');
    }
    const existingBytes = base64ToBytes(existing.publicKey);
    if (bytesToHex(existingBytes) !== input.masterPublicKey.toLowerCase()) {
      throw new AccessClientError('INSTALL_TRUST_ROOT_CONFLICT', 'existing master public key does not match the grant');
    }
  }

  const existingConfig = await readJson(configPath);
  if (existingConfig !== null) {
    const existing = record(existingConfig);
    if (existing.deviceId !== undefined && existing.deviceId !== input.device) {
      throw new AccessClientError('INSTALL_CONFLICT', 'config belongs to another device');
    }
  }

  await mkdir(input.dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(input.dir, 0o700);
  await mkdir(dirname(identityPath), { recursive: true, mode: 0o700 });
  await mkdir(join(input.dir, 'net'), { recursive: true, mode: 0o700 });

  if (!alreadyInstalled) {
    const identity = {
      deviceId: input.device,
      deviceName: input.deviceName ?? input.device,
      publicKeyHex: input.certificate.devicePublicKey,
      certificate: input.certificate,
      certificateChain: input.certificateChain,
      createdAt: now,
      privateKeyPkcs8: input.devicePrivateKeyPkcs8,
    };
    await writeJson(identityPath, identity);
  }

  if (existingMaster === null) {
    await writeJson(masterPublicKeyPath, {
      v: 1,
      alg: 'Ed25519',
      publicKey: bytesToBase64(expectedMaster),
    });
  }

  const existingConfigRecord = record(existingConfig);
  const existingNetwork = record(existingConfigRecord.network);
  const existingLibp2p = record(existingNetwork.libp2p);
  const existingSync = record(existingConfigRecord.sync);
  const existingNamespaces = Array.isArray(existingSync.namespaces)
    ? existingSync.namespaces.filter((value): value is string => typeof value === 'string')
    : [];
  const peers = mergePeers(existingNetwork.peers, input.inviterDeviceId, inviterMultiaddrs, now);
  const listen = Array.isArray(existingLibp2p.listen) && existingLibp2p.listen.length > 0
    ? existingLibp2p.listen
    : ['/ip4/0.0.0.0/tcp/4001'];
  const config = {
    ...existingConfigRecord,
    v: existingConfigRecord.v ?? 1,
    storagePath,
    deviceId: input.device,
    identity: { ...record(existingConfigRecord.identity), mode: 'delegated' },
    encryption: {
      ...record(existingConfigRecord.encryption),
      level: 'none',
      userMasterPublicKeyFile: masterPublicKeyPath,
    },
    network: {
      ...existingNetwork,
      enabled: true,
      libp2p: { ...existingLibp2p, listen, peers },
    },
    sync: {
      ...existingSync,
      autoSync: existingSync.autoSync ?? true,
      pushOnWrite: existingSync.pushOnWrite ?? true,
      namespaces: [...new Set([...existingNamespaces, input.namespace])],
      antiEntropy: existingSync.antiEntropy ?? { enabled: true, intervalMs: 600_000, jitterRatio: 0.2 },
    },
  };
  await writeJson(configPath, config);

  const existingPeers = await readJson(peersPath);
  await writeJson(peersPath, mergeAddressBook(existingPeers, input.inviterDeviceId, inviterMultiaddrs, now));

  return {
    device: input.device,
    fingerprint: input.masterPublicKey.toLowerCase().match(/.{1,4}/g)?.join('-') ?? input.masterPublicKey,
    alreadyJoined: alreadyInstalled,
  };
}

async function writeSecurityApproval(
  dir: string,
  input: { deviceId: string; namespace: string; identityPath: string; securityApproval: SecurityApproval; now: number },
): Promise<string> {
  const path = subscriptionApprovalPath(dir);
  await writeJson(path, {
    v: 1,
    deviceId: input.deviceId,
    namespace: input.namespace,
    identityPath: input.identityPath,
    securityApproval: input.securityApproval,
    createdAt: input.now,
  });
  return path;
}

/**
 * Select the fleet/main-PR2 join helper from a module namespace. Supports both
 * a named export and a default export object/function.
 */
export function selectFleetJoinHelper(module: unknown): JoinWithIssuedCertificate | null {
  if (module === null || (typeof module !== 'object' && typeof module !== 'function')) return null;
  const record = module as Record<string, unknown>;
  if (typeof record.joinWithIssuedCertificate === 'function') {
    return record.joinWithIssuedCertificate as JoinWithIssuedCertificate;
  }
  const fallback = record.default;
  if (typeof fallback === 'function') return fallback as JoinWithIssuedCertificate;
  if (fallback !== null && typeof fallback === 'object') {
    const nested = (fallback as Record<string, unknown>).joinWithIssuedCertificate;
    if (typeof nested === 'function') return nested as JoinWithIssuedCertificate;
  }
  return null;
}

/** Attempt to load the main PR2 helper; absence is expected before G1. */
export async function loadFleetJoinHelper(specifier = '@mebular/fleet'): Promise<JoinWithIssuedCertificate | null> {
  try {
    const module = await import(specifier);
    return selectFleetJoinHelper(module);
  } catch {
    return null;
  }
}

export interface ResolvedJoinHelper {
  helper: JoinWithIssuedCertificate;
  source: 'fleet' | 'injected' | 'local-fallback';
}

/**
 * Resolution order: explicit injection → @mebular/fleet → local fallback.
 * The fallback is a G1 replacement item and must not silently claim to have
 * declared a high-tier subscription.
 */
export async function resolveJoinHelper(options: {
  joinWithIssuedCertificate?: JoinWithIssuedCertificate;
  fleetModule?: unknown;
  fleetSpecifier?: string;
} = {}): Promise<ResolvedJoinHelper> {
  if (options.joinWithIssuedCertificate !== undefined) {
    return { helper: options.joinWithIssuedCertificate, source: 'injected' };
  }
  const fleet = options.fleetModule !== undefined
    ? selectFleetJoinHelper(options.fleetModule)
    : await loadFleetJoinHelper(options.fleetSpecifier ?? '@mebular/fleet');
  if (fleet !== null) return { helper: fleet, source: 'fleet' };
  return { helper: localJoinWithIssuedCertificateFallback, source: 'local-fallback' };
}

/**
 * Verify, install files, and (when a declarer/helper is supplied) declare the
 * namespace subscription with the high-tier cosign proof.
 */
export async function installAccessGrant(
  options: InstallAccessGrantOptions,
): Promise<InstallAccessGrantResult> {
  const now = options.now ?? Date.now();
  const granted: AccessGrantedWithApproval = options.granted;
  const verified = await verifyAccessGranted(granted, options.pending, options.networkId, { now });
  const namespace = (options.namespace ?? granted.namespace).trim();
  if (namespace.length === 0) throw new AccessClientError('GRANT_INVALID', 'namespace is required');
  const storagePath = options.storagePath ?? join(options.dir, 'store.jsonl');
  const securityApproval = granted.securityApproval;
  const resolved = await resolveJoinHelper({
    ...(options.joinWithIssuedCertificate !== undefined
      ? { joinWithIssuedCertificate: options.joinWithIssuedCertificate }
      : {}),
    ...(options.fleetModule !== undefined ? { fleetModule: options.fleetModule } : {}),
    ...(options.fleetSpecifier !== undefined ? { fleetSpecifier: options.fleetSpecifier } : {}),
  });
  const joinHelper = resolved.helper;
  if (resolved.source !== 'local-fallback'
    && options.storagePath !== undefined
    && options.storagePath !== join(options.dir, 'store.jsonl')) {
    throw new AccessClientError(
      'USAGE',
      'custom storagePath is only supported by the local fallback; the fleet helper uses <dir>/store.jsonl',
    );
  }

  const joined = await joinHelper({
    dir: options.dir,
    device: options.pending.deviceId,
    deviceName: options.pending.deviceName,
    namespace,
    certificate: granted.identity.certificate,
    certificateChain: granted.identity.certificateChain,
    masterPublicKey: verified.masterPublicKeyHex,
    devicePrivateKeyPkcs8: options.pending.devicePrivateKeyPkcs8,
    inviterDeviceId: granted.inviter.deviceId,
    inviterMultiaddrs: granted.inviter.multiaddrs,
    ...(securityApproval !== undefined ? { securityApproval } : {}),
    storagePath,
  });
  const identityPath = `${storagePath}.identity.json`;
  const configPath = join(options.dir, 'config.json');
  const masterPublicKeyPath = join(options.dir, 'user-master-key.json');
  const peersPath = join(options.dir, 'net', 'peers.json');

  let securityApprovalStored = false;
  if (securityApproval !== undefined) {
    await writeSecurityApproval(options.dir, {
      deviceId: options.pending.deviceId,
      namespace,
      identityPath,
      securityApproval,
      now,
    });
    securityApprovalStored = true;
  } else {
    await rm(subscriptionApprovalPath(options.dir), { force: true });
  }

  let subscriptionDeclared = false;
  if (options.declareSubscription !== undefined) {
    await options.declareSubscription({
      dir: options.dir,
      deviceId: options.pending.deviceId,
      namespace,
      devicePrivateKeyPkcs8: options.pending.devicePrivateKeyPkcs8,
      ...(securityApproval !== undefined ? { securityApproval } : {}),
    });
    subscriptionDeclared = true;
  }

  const marker = installMarkerPath(options.dir);
  await writeJson(marker, {
    v: 1,
    deviceId: options.pending.deviceId,
    networkId: granted.network.id,
    networkName: granted.network.name,
    fingerprint: verified.fingerprint,
    namespace,
    storagePath,
    ...(securityApproval !== undefined
      ? {
        securityApproval: {
          approvalId: securityApproval.approvalId,
          nonce: securityApproval.nonce,
          ...(securityApproval.initiator !== undefined ? { initiator: securityApproval.initiator } : {}),
        },
      }
      : {}),
    installedAt: now,
  });
  options.logger?.({ type: 'install', file: identityPath });
  options.logger?.({ type: 'install', file: configPath });
  options.logger?.({ type: 'install', file: masterPublicKeyPath });
  options.logger?.({ type: 'install', file: peersPath });

  return {
    deviceId: options.pending.deviceId,
    networkId: granted.network.id,
    networkName: granted.network.name,
    fingerprint: verified.fingerprint,
    namespace,
    storagePath,
    identityPath,
    configPath,
    masterPublicKeyPath,
    peersPath,
    alreadyInstalled: joined.alreadyJoined === true,
    securityApprovalStored,
    subscriptionDeclared,
    joinHelper: resolved.source,
  };
}

export { accessClientStateDir };

#!/usr/bin/env node
// access-client CLI: request (QR) and install (verify + identity/config write).
//
// The QR carries the signed access request. The client subscribes to the
// response topic over ntfy; nothing plaintext is published by this command.

import { readFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { Envelope } from '@mebular/mobile-protocol';
import {
  assertRelayAllowed,
  createAccessRequest,
  describeRequest,
  verifyPendingRequest,
} from './request.js';
import {
  clearPendingRequest,
  installMarkerPath,
  loadPendingRequest,
  pendingStatePath,
  savePendingRequest,
  subscriptionApprovalPath,
} from './store.js';
import {
  decideAccessEnvelope,
  waitForAccessDecision,
} from './session.js';
import { installAccessGrant } from './install.js';
import { deviceFingerprint } from './keys.js';
import { readPairingContext } from './pairing.js';
import { renderQr } from './qr.js';
import type {
  DeclareSubscription,
  JoinWithIssuedCertificate,
  PendingAccessRequest,
} from './types.js';
import { AccessClientError } from './types.js';

const OPTIONS = {
  dir: { type: 'string' },
  device: { type: 'string' },
  name: { type: 'string' },
  platform: { type: 'string' },
  relay: { type: 'string' },
  'topic-token': { type: 'string' },
  'network-id': { type: 'string', multiple: true },
  'network-name': { type: 'string' },
  pairing: { type: 'string' },
  ttl: { type: 'string' },
  force: { type: 'boolean', default: false },
  json: { type: 'boolean', default: false },
  'no-qr': { type: 'boolean', default: false },
  grant: { type: 'string' },
  timeout: { type: 'string' },
  retry: { type: 'string' },
  storage: { type: 'string' },
  'join-helper': { type: 'string' },
  'declare-helper': { type: 'string' },
} as const;

interface CliValues {
  dir?: string;
  device?: string;
  name?: string;
  platform?: string;
  relay?: string;
  'topic-token'?: string;
  'network-id'?: string[];
  'network-name'?: string;
  pairing?: string;
  ttl?: string;
  force?: boolean;
  json?: boolean;
  'no-qr'?: boolean;
  grant?: string;
  timeout?: string;
  retry?: string;
  storage?: string;
  'join-helper'?: string;
  'declare-helper'?: string;
}

function usage(): string {
  return [
    'access-client <command> [options]',
    '',
    'Commands:',
    '  request   generate device/response keys, print mebular://access QR, save pending state',
    '  install   wait for access.granted (or read --grant <envelope.json>) and install identity/config',
    '  status    show the pending request without private keys',
    '',
    'Options:',
    '  --dir <home>             Mebular home (default $MEBULAR_HOME or ~/.mebular)',
    '  --device <name>          legacy display-name alias (device id is derived)',
    '  --name <name>            display name (default hostname)',
    '  --relay <url>            ntfy relay (default https://ntfy.sh)',
    '  --network-id <hex>       network id for access.granted KDF (repeatable)',
    '  --network-name <name>    optional network hint',
    '  --pairing <uri>          read network hint from a mebular://pair QR',
    '  --ttl <seconds>          request TTL (default 600)',
    '  --force                  replace an existing pending request',
    '  --grant <file>           install from a captured access.granted envelope',
    '  --timeout <seconds>      install wait timeout (default request TTL)',
    '  --retry <n>              response subscription retries (default 3)',
    '  --storage <path>         identity storage path (default <dir>/store.jsonl)',
    '  --join-helper <module>   main PR2 joinWithIssuedCertificate module',
    '  --declare-helper <module> module exporting declareSubscription',
    '  --json                   machine-readable output (never prints keys)',
    '  --no-qr                  do not render the terminal QR',
  ].join('\n');
}

function defaultDir(): string {
  return process.env.MEBULAR_HOME ?? join(homedir(), '.mebular');
}

function parseSeconds(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new AccessClientError('USAGE', `${name} must be a positive integer number of seconds`);
  }
  return parsed;
}

function networkIds(values: CliValues, pending?: PendingAccessRequest): string[] {
  const ids = [
    ...(values['network-id'] ?? []),
    ...(pending?.networkHint?.id !== undefined ? [pending.networkHint.id] : []),
    ...(process.env.MEBULAR_NETWORK_ID !== undefined ? [process.env.MEBULAR_NETWORK_ID] : []),
  ];
  return [...new Set(ids.map((value) => value.trim().toLowerCase()).filter((value) => value.length > 0))];
}

async function loadJoinHelper(specifier: string | undefined): Promise<JoinWithIssuedCertificate | undefined> {
  if (specifier === undefined) return undefined;
  const module = await import(specifier.startsWith('.') || specifier.startsWith('/') ? specifier : specifier) as {
    joinWithIssuedCertificate?: JoinWithIssuedCertificate;
    default?: JoinWithIssuedCertificate;
  };
  const helper = module.joinWithIssuedCertificate ?? module.default;
  if (typeof helper !== 'function') {
    throw new AccessClientError('USAGE', '--join-helper must export joinWithIssuedCertificate');
  }
  return helper;
}

async function loadDeclareHelper(specifier: string | undefined): Promise<DeclareSubscription | undefined> {
  if (specifier === undefined) return undefined;
  const module = await import(specifier.startsWith('.') || specifier.startsWith('/') ? specifier : specifier) as {
    declareSubscription?: DeclareSubscription;
    default?: DeclareSubscription;
  };
  const helper = module.declareSubscription ?? module.default;
  if (typeof helper !== 'function') {
    throw new AccessClientError('USAGE', '--declare-helper must export declareSubscription');
  }
  return helper;
}

async function readGrantEnvelope(path: string): Promise<Envelope> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf-8'));
  } catch {
    throw new AccessClientError('USAGE', `cannot read grant envelope: ${path}`);
  }
  const candidate = parsed !== null && typeof parsed === 'object' && 'envelope' in parsed
    ? (parsed as { envelope?: unknown }).envelope
    : parsed;
  if (
    candidate === null || typeof candidate !== 'object'
    || (candidate as Partial<Envelope>).v !== 1
    || typeof (candidate as Partial<Envelope>).kind !== 'string'
    || typeof (candidate as Partial<Envelope>).ciphertext !== 'string'
  ) {
    throw new AccessClientError('USAGE', 'grant file must contain a v1 envelope');
  }
  return candidate as Envelope;
}

async function printPendingHuman(dir: string, pending: PendingAccessRequest, qr: boolean): Promise<void> {
  const described = await describeRequest(pending.request);
  process.stdout.write(`Access request for ${pending.deviceName} (${pending.deviceId})\n`);
  process.stdout.write(`request: ${pending.requestId}\n`);
  process.stdout.write(`relay: ${pending.relayUrl}\n`);
  process.stdout.write(`topic: ${pending.topicId}\n`);
  process.stdout.write(`expires: ${new Date(pending.expiresAt).toISOString()}\n`);
  if (described.networkHint?.id !== undefined) {
    process.stdout.write(`network: ${described.networkHint.name ?? described.networkHint.id} (${described.networkHint.id})\n`);
  }
  process.stdout.write(`fingerprint: ${described.deviceFingerprint}\n`);
  process.stdout.write(`state: ${pendingStatePath(dir)}\n`);
  process.stdout.write(`uri: ${pending.uri}\n`);
  if (qr) await renderQr(pending.uri);
}

function allowedRelays(): string[] {
  const configured = process.env.MEBULAR_ACCESS_RELAYS ?? 'https://ntfy.sh';
  return configured.split(',').map((value) => value.trim()).filter((value) => value.length > 0);
}

async function commandRequest(values: CliValues): Promise<number> {
  const dir = values.dir ?? defaultDir();
  const relay = values.relay ?? process.env.MEBULAR_ACCESS_RELAY ?? allowedRelays()[0] ?? 'https://ntfy.sh';
  const ttlMs = parseSeconds(values.ttl, 600, '--ttl') * 1000;
  const ids = networkIds(values);
  const pairingHint = values.pairing !== undefined
    ? (await readPairingContext(values.pairing)).networkHint
    : undefined;
  const networkHint = ids.length > 0 || values['network-name'] !== undefined || pairingHint !== undefined
    ? {
      ...(ids[0] !== undefined ? { id: ids[0] } : pairingHint !== undefined ? { id: pairingHint.id } : {}),
      ...(values['network-name'] !== undefined
        ? { name: values['network-name'] }
        : pairingHint !== undefined
          ? { name: pairingHint.name }
          : {}),
    }
    : undefined;
  assertRelayAllowed(relay, allowedRelays());

  let pending = await loadPendingRequest(dir);
  if (pending !== null && values.force !== true && Date.now() < pending.expiresAt) {
    if (values.json === true) {
      process.stdout.write(`${JSON.stringify({ ok: true, reused: true, ...(await safePendingSummary(dir, pending)) }, null, 2)}\n`);
    } else {
      process.stdout.write('Reusing the pending access request (use --force to replace it).\n');
      await printPendingHuman(dir, pending, values['no-qr'] !== true);
    }
    return 0;
  }

  const created = await createAccessRequest({
    deviceName: values.name ?? values.device ?? hostname(),
    platform: values.platform ?? process.platform,
    relayUrl: relay,
    allowedRelayUrls: allowedRelays(),
    ...(values['topic-token'] !== undefined ? { topicToken: values['topic-token'] } : {}),
    ...(networkHint !== undefined ? { networkHint } : {}),
    ttlMs,
  });
  await savePendingRequest(dir, created.pending);
  pending = created.pending;

  if (values.json === true) {
    process.stdout.write(`${JSON.stringify({ ok: true, reused: false, ...(await safePendingSummary(dir, pending)) }, null, 2)}\n`);
    return 0;
  }
  await printPendingHuman(dir, pending, values['no-qr'] !== true);
  process.stdout.write('\nScan this QR with the Mebular app, then run: access-client install\n');
  return 0;
}

async function safePendingSummary(dir: string, pending: PendingAccessRequest): Promise<Record<string, unknown>> {
  await verifyPendingRequest(pending);
  const described = await describeRequest(pending.request);
  return {
    uri: pending.uri,
    requestId: pending.requestId,
    deviceId: pending.deviceId,
    deviceName: pending.deviceName,
    topicId: pending.topicId,
    relayUrl: pending.relayUrl,
    createdAt: pending.createdAt,
    expiresAt: pending.expiresAt,
    fingerprint: described.deviceFingerprint,
    ...(pending.networkHint !== undefined ? { networkHint: pending.networkHint } : {}),
    statePath: pendingStatePath(dir),
  };
}

async function commandStatus(values: CliValues): Promise<number> {
  const dir = values.dir ?? defaultDir();
  const pending = await loadPendingRequest(dir);
  if (pending === null) {
    process.stdout.write(`${JSON.stringify({ ok: false, code: 'NO_PENDING_REQUEST' })}\n`);
    return 2;
  }
  const summary = await safePendingSummary(dir, pending);
  process.stdout.write(`${JSON.stringify({
    ok: true,
    expired: Date.now() >= pending.expiresAt,
    ...summary,
  }, null, 2)}\n`);
  return 0;
}

async function commandInstall(values: CliValues): Promise<number> {
  const dir = values.dir ?? defaultDir();
  const pending = await loadPendingRequest(dir);
  if (pending === null) {
    throw new AccessClientError('NO_PENDING_REQUEST', 'no pending access request; run access-client request');
  }
  if (Date.now() >= pending.expiresAt && values.grant === undefined) {
    throw new AccessClientError('ACCESS_EXPIRED', 'access request expired; run access-client request --force');
  }
  const ids = networkIds(values, pending);
  if (ids.length === 0) {
    throw new AccessClientError(
      'NETWORK_UNKNOWN',
      'a network id is required to decrypt access.granted; pass --network-id or set networkHint.id',
    );
  }
  assertRelayAllowed(pending.relayUrl, allowedRelays());
  const now = Date.now();
  const decision = values.grant !== undefined
    ? await decideAccessEnvelope({ envelope: await readGrantEnvelope(values.grant), pending, networkIds: ids, now })
    : await waitForAccessDecision({
      pending,
      networkIds: ids,
      timeoutMs: parseSeconds(values.timeout, Math.max(1, Math.ceil((pending.expiresAt - now) / 1000)), '--timeout') * 1000,
      retries: parseSeconds(values.retry, 3, '--retry'),
    });
  if (decision === null) {
    throw new AccessClientError('GRANT_INVALID', 'grant envelope does not address this access request');
  }
  if (decision.kind === 'denied') {
    throw new AccessClientError('ACCESS_DENIED', `access denied: ${decision.denied.reason}`);
  }

  const joinHelper = await loadJoinHelper(values['join-helper']);
  const declareHelper = await loadDeclareHelper(values['declare-helper']);
  const result = await installAccessGrant({
    dir,
    pending,
    granted: decision.granted,
    networkId: decision.granted.network.id,
    ...(values.storage !== undefined ? { storagePath: values.storage } : {}),
    now,
    ...(joinHelper !== undefined ? { joinWithIssuedCertificate: joinHelper } : {}),
    ...(declareHelper !== undefined ? { declareSubscription: declareHelper } : {}),
  });
  await clearPendingRequest(dir);

  if (values.json === true) {
    process.stdout.write(`${JSON.stringify({ ok: true, ...result, installMarker: installMarkerPath(dir) }, null, 2)}\n`);
  } else {
    process.stdout.write(`Installed ${result.deviceId} into ${result.networkName} (${result.fingerprint}).\n`);
    process.stdout.write(`namespace: ${result.namespace}\nidentity: ${result.identityPath}\nconfig: ${result.configPath}\n`);
    process.stdout.write(`join-helper: ${result.joinHelper}\n`);
    if (result.alreadyInstalled) process.stdout.write('Identity already existed with the same key; files were left intact.\n');
    if (result.securityApprovalStored && result.joinHelper === 'local-fallback' && !result.subscriptionDeclared) {
      process.stderr.write(
        `high-tier securityApproval stored at ${subscriptionApprovalPath(dir)}; `
        + 'the local fallback does not declare the subscription. Install @mebular/fleet with joinWithIssuedCertificate '
        + 'or pass --declare-helper.\n',
      );
    }
  }
  return 0;
}

function errorCode(error: unknown): string {
  return error instanceof AccessClientError ? error.code : 'INTERNAL';
}

function exitCodeFor(error: unknown): number {
  if (!(error instanceof AccessClientError)) return 1;
  return ['USAGE', 'REQUEST_PENDING', 'NO_PENDING_REQUEST', 'NETWORK_UNKNOWN', 'ACCESS_EXPIRED', 'ACCESS_DENIED'].includes(error.code)
    ? 2
    : 1;
}

async function main(argv: string[]): Promise<number> {
  const command = argv[0];
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  let values: CliValues;
  try {
    const parsed = parseArgs({ args: argv.slice(1), options: OPTIONS, strict: true });
    values = parsed.values as CliValues;
  } catch {
    process.stderr.write(`${JSON.stringify({ ok: false, code: 'USAGE', message: 'invalid options' })}\n`);
    return 2;
  }
  if (command === 'request') return await commandRequest(values);
  if (command === 'install') return await commandInstall(values);
  if (command === 'status') return await commandStatus(values);
  process.stderr.write(`${JSON.stringify({ ok: false, code: 'USAGE', message: `unknown command ${command}` })}\n`);
  return 2;
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}).catch((error: unknown) => {
  const payload = {
    ok: false,
    code: errorCode(error),
    message: error instanceof Error ? error.message : 'access-client failed',
  };
  process.stderr.write(`${JSON.stringify(payload)}\n`);
  process.exitCode = exitCodeFor(error);
});

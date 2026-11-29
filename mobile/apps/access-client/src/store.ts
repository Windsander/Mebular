// Pending-request state. It contains device/response private keys until the
// install completes, so it is written 0600 inside a 0700 directory and removed
// after a successful install.

import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { PendingAccessRequest } from './types.js';
import { AccessClientError } from './types.js';
import { verifyPendingRequest } from './request.js';

export function accessClientStateDir(dir: string): string {
  return join(dir, 'access-client');
}

export function pendingStatePath(dir: string): string {
  return join(accessClientStateDir(dir), 'pending.json');
}

export function subscriptionApprovalPath(dir: string): string {
  return join(accessClientStateDir(dir), 'subscription-approval.json');
}

export function installMarkerPath(dir: string): string {
  return join(accessClientStateDir(dir), 'install.json');
}

export async function savePendingRequest(dir: string, pending: PendingAccessRequest): Promise<string> {
  await verifyPendingRequest(pending);
  const path = pendingStatePath(dir);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp-${process.pid}`;
  await writeFile(temp, `${JSON.stringify(pending, null, 2)}\n`, { encoding: 'utf-8', mode: 0o600 });
  if (process.platform === 'win32') await rm(path, { force: true });
  await rename(temp, path);
  if (process.platform !== 'win32') {
    await chmod(dirname(path), 0o700);
    await chmod(path, 0o600);
  }
  return path;
}

export async function loadPendingRequest(dir: string): Promise<PendingAccessRequest | null> {
  const path = pendingStatePath(dir);
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new AccessClientError('STATE_INVALID', 'pending request cannot be read');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AccessClientError('STATE_INVALID', 'pending request is not valid JSON');
  }
  const pending = parsed as PendingAccessRequest;
  await verifyPendingRequest(pending);
  return pending;
}

export async function clearPendingRequest(dir: string): Promise<void> {
  await rm(pendingStatePath(dir), { force: true });
}

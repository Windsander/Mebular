import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';

/** Create a private directory (0700 where the platform supports it). */
export async function ensurePrivateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(path, 0o700).catch(() => undefined);
}

/**
 * Cross-process exclusive lock implemented with O_EXCL. The lock is short-lived
 * and stale locks are reclaimed after 10s. Used for replay reservations so two
 * MAS processes sharing a state dir cannot both reserve the same nonce/seq.
 */
export async function withFileLock<T>(path: string, operation: () => Promise<T>, timeoutMs = 5_000): Promise<T> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const handle = await open(path, 'wx', 0o600);
      await handle.close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      try {
        const info = await stat(path);
        if (Date.now() - info.mtimeMs > 10_000) {
          await rm(path, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) throw new Error('timed out waiting for state lock');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  try {
    return await operation();
  } finally {
    await rm(path, { force: true });
  }
}

/** Read a JSON file; returns null when it does not exist. */
export async function readJsonFile<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf-8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Write JSON atomically (same-directory temp file + rename), 0600. */
export async function writeJsonFileAtomic(path: string, value: unknown, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode });
  if (process.platform !== 'win32') await chmod(tmp, mode).catch(() => undefined);
  await rename(tmp, path);
  if (process.platform !== 'win32') await chmod(path, mode).catch(() => undefined);
}

/** Append one JSON line, preserving 0600. */
export async function appendJsonLine(path: string, value: unknown, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify(value)}\n`, { mode, flag: 'a' });
  if (process.platform !== 'win32') await chmod(path, mode).catch(() => undefined);
}

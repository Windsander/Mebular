import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, open, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const mobileRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const protocolDir = join(mobileRoot, 'packages', 'protocol');
const protocolDist = join(protocolDir, 'dist', 'index.js');
const tsc = join(mobileRoot, 'node_modules', 'typescript', 'bin', 'tsc');
const lockPath = join(mobileRoot, 'node_modules', '.cache', 'mas-protocol-build.lock');

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Protocol package is a private workspace dependency with a built dist entry.
 * Build it once per test run; tests run in parallel child processes, so use an
 * exclusive lock. This mirrors a normal `npm run build` without changing the
 * root workspace configuration.
 */
export async function ensureProtocolBuild(): Promise<void> {
  if (existsSync(protocolDist)) return;
  await mkdir(dirname(lockPath), { recursive: true });
  let owned = false;
  try {
    const handle = await open(lockPath, 'wx');
    await handle.close();
    owned = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (existsSync(protocolDist)) return;
      await sleep(100);
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > 120_000) {
          await rm(lockPath, { force: true });
          return ensureProtocolBuild();
        }
      } catch {
        // lock released; retry acquisition
        return ensureProtocolBuild();
      }
    }
    throw new Error('timed out waiting for the protocol build lock');
  }
  if (!owned) return;
  try {
    execFileSync(process.execPath, [tsc, '-b', protocolDir], { stdio: 'inherit' });
  } finally {
    await rm(lockPath, { force: true });
  }
}

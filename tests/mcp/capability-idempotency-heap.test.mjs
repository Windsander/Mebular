// capped-heap 验收：128MiB 子进程运行真实 store/handler（不经过 Jest/ts-jest 的堆开销）。
import { describe, it, expect } from '@jest/globals';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, 'fixtures', 'idempotency-capped-heap.mjs');
const REQUIRE_SQLITE = process.env.MEBULAR_REQUIRE_SQLITE === '1';

function runFixture(heapMiB) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      `--max-old-space-size=${heapMiB}`,
      '--expose-gc',
      fixture,
    ], {
      cwd: join(here, '..', '..'),
      env: { ...process.env, MEBULAR_CAPABILITY_IDEMPOTENCY_STORE: 'auto' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`capped-heap fixture timed out\n${stderr.slice(-4000)}`));
    }, 120000);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) {
        const line = stdout.trim().split('\n').filter(Boolean).at(-1);
        resolve(JSON.parse(line));
        return;
      }
      reject(new Error(`capped-heap fixture failed (code=${code}, signal=${signal})\n${stderr.slice(-4000)}`));
    });
  });
}

describe('capability idempotency capped heap', () => {
  it('128MiB 内完成 5100 条容量压力 + 真实 write/重放，且 DB/WAL 无正文', async () => {
    const result = await runFixture(128);
    expect(result.ok).toBe(true);
    if (REQUIRE_SQLITE) expect(result.storeMode).toBe('sqlite');
    expect(result.l1Bytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(result.l2Rows).toBeLessThanOrEqual(5000);
    expect(result.l2Bytes).toBeLessThanOrEqual(32 * 1024 * 1024);
    if (REQUIRE_SQLITE) {
      expect(result.dbBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
      expect(result.walBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    }
    expect(result.heapAfterStore).toBeLessThan(96 * 1024 * 1024);
    expect(result.heapFinal).toBeLessThan(110 * 1024 * 1024);
  }, 130000);
});

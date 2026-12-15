// SQLite boot helper：独立受监控子进程，执行 RW WAL recovery 与 integrity_check。
// - 不持锁、不做 DDL/业务写；
// - 监听 IPC disconnect / parent death 立即关闭连接退出；
// - 仅接受与父进程 boot token hash 匹配的消息。

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const PROTOCOL = 1;
const parentPid = process.ppid;
const expectedTokenHash = process.env.MEBULAR_BOOT_TOKEN_HASH ?? '';
let db = null;
let closed = false;

function cleanup(code = 0) {
  if (closed) return;
  closed = true;
  try {
    db?.close();
  } catch {
    // ignore
  }
  db = null;
  process.exit(code);
}

function verifyToken(token) {
  if (typeof token !== 'string' || token.length === 0) return false;
  const digest = createHash('sha256').update(token, 'utf8').digest('hex');
  return digest === expectedTokenHash;
}

function reply(message) {
  try {
    process.send?.(message);
  } catch {
    // parent gone
    cleanup(0);
  }
}

async function handleMessage(message) {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'ping') {
    if (!verifyToken(message.token)) {
      reply({ ok: false, error: { code: 'helper_unauthorized', message: 'bad boot token' } });
      return;
    }
    reply({ ok: true, protocol: PROTOCOL });
    return;
  }
  if (message.type === 'run') {
    if (!verifyToken(message.token)) {
      reply({ ok: false, error: { code: 'helper_unauthorized', message: 'bad boot token' } });
      return;
    }
    try {
      const delayMs = Number(process.env.MEBULAR_SQLITE_BOOT_HELPER_DELAY_MS ?? '0');
      if (Number.isFinite(delayMs) && delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      if (process.env.MEBULAR_SQLITE_BOOT_HELPER_HANG === '1') {
        return; // hang intentionally (test fault injection)
      }
      if (process.env.MEBULAR_SQLITE_BOOT_HELPER_FAIL === 'corrupt') {
        reply({ ok: false, error: { code: 'sqlite_corrupt', message: 'injected corrupt' } });
        return;
      }
      if (process.env.MEBULAR_SQLITE_BOOT_HELPER_FAIL === 'unavailable') {
        reply({ ok: false, error: { code: 'storage_boot_helper_unavailable', message: 'injected unavailable' } });
        return;
      }
      const dbPath = String(message.dbPath ?? '');
      if (!dbPath) {
        reply({ ok: false, error: { code: 'validation_error', message: 'dbPath required' } });
        return;
      }
      db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout=5000;');
      db.exec('PRAGMA journal_mode=WAL;');
      db.exec('PRAGMA synchronous=FULL;');
      const rows = db.prepare('PRAGMA integrity_check').all();
      const values = rows.map((row) => Object.values(row)[0]);
      const integrity = values.length === 1 ? String(values[0]) : values.join(';');
      reply({ ok: integrity === 'ok', integrity, ...(integrity === 'ok' ? {} : { error: { code: 'sqlite_corrupt', message: `integrity_check: ${integrity}` } }) });
    } catch (error) {
      reply({
        ok: false,
        error: {
          code: typeof error?.code === 'string' ? error.code : 'sqlite_boot_helper_failed',
          message: String(error?.message ?? error),
          errcode: typeof error?.errcode === 'number' ? error.errcode : undefined,
        },
      });
    }
    return;
  }
  if (message.type === 'shutdown') {
    reply({ ok: true });
    cleanup(0);
  }
}

process.on('message', (message) => {
  void handleMessage(message);
});
process.on('disconnect', () => cleanup(0));
process.on('SIGHUP', () => cleanup(0));
process.on('SIGTERM', () => cleanup(0));
process.on('SIGINT', () => cleanup(0));
process.on('uncaughtException', (error) => {
  reply({ ok: false, error: { code: 'helper_crash', message: String(error?.message ?? error) } });
  cleanup(1);
});
process.on('unhandledRejection', (error) => {
  reply({ ok: false, error: { code: 'helper_crash', message: String(error?.message ?? error) } });
  cleanup(1);
});

const parentCheck = setInterval(() => {
  if (process.ppid !== parentPid) cleanup(0);
}, 100);
// interval keeps event loop alive between messages（unref 不适用：需要等父消息）
void parentCheck;
reply({ ok: true, protocol: PROTOCOL, ready: true });

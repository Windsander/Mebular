// `mebular-memory-runtime` 的进程入口与 CLI（兼容入口/薄编排）。
//
// 启动编排已迁移到 ./runtime/{types,errors,capability-probe,discovery,startup}.ts；
// 本文件保留 startSidecar/status/version/main 兼容导出与 start.lock 包装。
// 新增 C2/runtime 逻辑不得写入本文件（架构守卫见 tests/architecture 与 scripts/check-architecture.mjs）。

export {
  SidecarStartupError,
  isSidecarProcessAlive,
} from './runtime/types.js';
export type {
  SidecarStartupErrorCode,
  StartSidecarOptions,
  SidecarHandle,
  SidecarStatusResult,
  SidecarVersionResult,
} from './runtime/types.js';

import { SIDECAR_API_VERSION, SIDECAR_CAPABILITY_API_VERSION, SIDECAR_MAX_MCP_VERSION, SIDECAR_MIN_MCP_VERSION, SIDECAR_RUNTIME_VERSION, type SidecarPaths, resolveSidecarPaths } from './config.js';
import { DiagnosticLog } from './diagnostic-log.js';
import { isDiscoveryDead, isDiscoveryStale, readDiscovery } from './discovery.js';
import { startupFromUnknown } from './runtime/errors.js';
import { startSidecarProcess } from './runtime/startup.js';
import { type SidecarHandle, SidecarStartupError, type SidecarStatusResult, type SidecarVersionResult, type StartSidecarOptions, isProcessAlive } from './runtime/types.js';
import { acquireStartLock, isStartLockStale, readStartLock, releaseStartLock, updateStartLock } from './start-lock.js';

/**
 * 启动 sidecar；返回可停止的 handle（CLI、supervisor 与测试共用）。
 *
 * 单实例（contract §2.2）：先获取 `<dataDir>/start.lock`；已有存活实例时抛
 * `already_running`（exitCode 7），profile/忆云不匹配时抛 `lock_conflict`（exitCode 7）。
 * 陈旧锁自动清理后接管。停止时释放锁；SIGTERM/SIGINT 由 CLI main 触发同一条 stop 路径。
 */
export async function startSidecar(options: StartSidecarOptions = {}): Promise<SidecarHandle> {
  const env = options.env ?? process.env;
  let paths: SidecarPaths;
  try {
    paths = resolveSidecarPaths({ home: options.home, dataDir: options.dataDir, env });
  } catch (error) {
    throw startupFromUnknown(error);
  }
  const startedAt = options.startedAt ?? (options.now ?? Date.now)();

  try {
    await acquireStartLock({
      path: paths.startLockPath,
      pid: process.pid,
      startedAt,
      now: startedAt,
      command: 'serve',
      expectedCloudId: options.identity?.cloudId ?? null,
      expectedProfileId: options.identity?.profileId ?? null,
    });
  } catch (error) {
    throw startupFromUnknown(error);
  }

  let handle: SidecarHandle;
  try {
    // lock 与 discovery 必须属于同一实例身份；startedAt 只在这里生成一次。
    handle = await startSidecarProcess({ ...options, startedAt });
  } catch (error) {
    await releaseStartLock(paths.startLockPath, { pid: process.pid }).catch(() => false);
    throw error;
  }

  await updateStartLock(paths.startLockPath, {
    pid: process.pid,
    patch: {
      port: handle.discovery.port,
      cloudId: handle.discovery.cloudId,
      profileId: handle.discovery.profileId,
    },
  }).catch(() => false);

  const processStop = handle.stop;
  handle.stop = async (): Promise<void> => {
    try {
      await processStop();
    } finally {
      await releaseStartLock(paths.startLockPath, { pid: process.pid }).catch(() => false);
    }
  };
  return handle;
}

/** 只读 status：读取 discovery，不返回 token。 */
export async function getSidecarStatus({
  home,
  dataDir,
  env = process.env,
  now = Date.now(),
}: {
  home?: string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
} = {}): Promise<SidecarStatusResult> {
  const paths = resolveSidecarPaths({ home, dataDir, env });
  const lock = await readStartLock(paths.startLockPath);
  const lockView = lock === null
    ? null
    : { ...lock, stale: isStartLockStale(lock, { now, pidAlive: isProcessAlive }) };
  const discovery = await readDiscovery(paths.discoveryPath);
  if (!discovery) {
    return {
      ok: true,
      installed: true,
      discovered: false,
      state: 'stopped',
      stale: false,
      runtimeVersion: SIDECAR_RUNTIME_VERSION,
      apiVersion: SIDECAR_API_VERSION,
      capabilityApiVersion: SIDECAR_CAPABILITY_API_VERSION,
      discovery: null,
      lock: lockView,
    };
  }
  const alive = isProcessAlive(discovery.pid);
  const dead = !alive || isDiscoveryDead(discovery, now);
  const stale = dead || isDiscoveryStale(discovery, now);
  return {
    ok: true,
    installed: true,
    discovered: true,
    state: dead ? 'stopped' : discovery.state,
    stale,
    runtimeVersion: discovery.runtimeVersion,
    apiVersion: discovery.apiVersion,
    capabilityApiVersion: discovery.capabilityApiVersion,
    discovery,
    lock: lockView,
  };
}

export function getSidecarVersion(): SidecarVersionResult {
  return {
    ok: true,
    runtimeVersion: SIDECAR_RUNTIME_VERSION,
    apiVersion: SIDECAR_API_VERSION,
    capabilityApiVersion: SIDECAR_CAPABILITY_API_VERSION,
    minMcpVersion: SIDECAR_MIN_MCP_VERSION,
    maxMcpVersion: SIDECAR_MAX_MCP_VERSION,
    mode: 'immersive',
    nodeVersion: process.version,
    capabilities: {
      ingest: true,
      recall: true,
      context: true,
      feedback: true,
      traces: true,
      details: true,
      checkpoint: true,
      compact: true,
      self: true,
      models: {
        install: true,
        activate: true,
        catalog: true,
      },
      inference: {
        engine: true,
        sources: ['heuristic', 'host', 'local', 'api'],
      },
    },
    details: {
      stagingHours: 24,
      cacheDays: 30,
      quotaBytesPerDomain: 268_435_456,
      quotaBytesCloud: 1_073_741_824,
      retentionDays: { conversation: 30, tool_output: 7, document_slice: 90 },
    },
  };
}

const USAGE = `用法：
  mebular-memory-runtime serve [--home DIR] [--data-dir DIR] [--port N] [--host HOST] [--parent-pid PID]
  mebular-memory-runtime status [--home DIR] [--data-dir DIR]
  mebular-memory-runtime logs [--home DIR] [--data-dir DIR] [--limit N|--tail N]
  mebular-memory-runtime version

说明：serve 启动 Memory Runtime sidecar（/memory-runtime/v1）。轻量 MCP 模式不应启动它。`;

function cliValue(
  args: string[],
  index: number,
  inline: string | undefined,
  name: string,
): { value: string; next: number } {
  if (inline !== undefined) {
    if (inline.length === 0) {
      throw new SidecarStartupError('invalid_request', 1, `${name} 需要一个值`);
    }
    return { value: inline, next: index + 1 };
  }
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new SidecarStartupError('invalid_request', 1, `${name} 需要一个值`);
  }
  return { value, next: index + 2 };
}

function parseInteger(value: string, name: string, { min, max }: { min: number; max: number }): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new SidecarStartupError('invalid_request', 1, `${name} 必须是 ${min}–${max} 的整数`);
  }
  return parsed;
}

function parseServeArgs(args: string[]): StartSidecarOptions {
  const options: StartSidecarOptions = {};
  for (let index = 0; index < args.length;) {
    const arg = args[index]!;
    const equals = arg.indexOf('=');
    const name = equals >= 0 ? arg.slice(0, equals) : arg;
    const inline = equals >= 0 ? arg.slice(equals + 1) : undefined;
    if (name === '--home') {
      const { value, next } = cliValue(args, index, inline, name);
      options.home = value;
      index = next;
      continue;
    }
    if (name === '--data-dir') {
      const { value, next } = cliValue(args, index, inline, name);
      options.dataDir = value;
      index = next;
      continue;
    }
    if (name === '--port') {
      const { value, next } = cliValue(args, index, inline, name);
      options.port = parseInteger(value, name, { min: 0, max: 65_535 });
      index = next;
      continue;
    }
    if (name === '--host') {
      const { value, next } = cliValue(args, index, inline, name);
      options.host = value;
      index = next;
      continue;
    }
    if (name === '--parent-pid') {
      const { value, next } = cliValue(args, index, inline, name);
      options.parentPid = parseInteger(value, name, { min: 1, max: Number.MAX_SAFE_INTEGER });
      index = next;
      continue;
    }
    if (name === '--skip-handshake') {
      options.skipHandshake = true;
      index += 1;
      continue;
    }
    if (name === '--foreground' || name === '--json') {
      index += 1;
      continue;
    }
    throw new SidecarStartupError('invalid_request', 1, `未知参数：${name}`);
  }
  return options;
}

function parseStatusArgs(args: string[]): { home?: string; dataDir?: string } {
  const parsed = parseServeArgs(args.filter((arg) => arg !== '--json'));
  return { home: parsed.home, dataDir: parsed.dataDir };
}

function parseLogArgs(args: string[]): { home?: string; dataDir?: string; limit: number } {
  let home: string | undefined;
  let dataDir: string | undefined;
  let limit = 50;
  for (let index = 0; index < args.length;) {
    const arg = args[index]!;
    if (arg === '--json') {
      index += 1;
      continue;
    }
    const equals = arg.indexOf('=');
    const name = equals >= 0 ? arg.slice(0, equals) : arg;
    const inline = equals >= 0 ? arg.slice(equals + 1) : undefined;
    if (name === '--home' || name === '--data-dir' || name === '--limit' || name === '--tail') {
      const { value, next } = cliValue(args, index, inline, name);
      if (name === '--home') home = value;
      else if (name === '--data-dir') dataDir = value;
      else limit = parseInteger(value, name, { min: 1, max: 500 });
      index = next;
      continue;
    }
    throw new SidecarStartupError('invalid_request', 1, `未知参数：${name}`);
  }
  return { home, dataDir, limit };
}

/**
 * CLI 主入口；返回进程退出码。
 * 不在这里 process.exit，便于测试与嵌入。
 */
export async function main(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const command = argv[0] ?? 'help';
  try {
    if (command === 'serve') {
      const options = parseServeArgs(argv.slice(1));
      const handle = await startSidecar({ ...options, env });
      process.stdout.write(`${JSON.stringify({
        ok: true,
        command: 'serve',
        state: 'ready',
        pid: handle.pid,
        url: handle.url,
        healthUrl: handle.healthUrl,
        discoveryPath: handle.paths.discoveryPath,
        degraded: handle.server.degraded,
      })}\n`);

      const shutdown = (): void => {
        void handle.stop();
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      await handle.wait();
      process.removeListener('SIGINT', shutdown);
      process.removeListener('SIGTERM', shutdown);
      return 0;
    }

    if (command === 'status') {
      const options = parseStatusArgs(argv.slice(1));
      const status = await getSidecarStatus({ ...options, env });
      process.stdout.write(`${JSON.stringify(status)}\n`);
      return 0;
    }

    if (command === 'logs') {
      const options = parseLogArgs(argv.slice(1));
      const paths = resolveSidecarPaths({ home: options.home, dataDir: options.dataDir, env });
      const diagnostics = new DiagnosticLog({ dir: paths.logsDir });
      const [entries, stats] = await Promise.all([
        diagnostics.readRecent(options.limit),
        diagnostics.stats(),
      ]);
      process.stdout.write(`${JSON.stringify({
        ok: true,
        command: 'logs',
        count: entries.length,
        truncated: entries.length >= options.limit,
        log: stats,
        entries,
      })}\n`);
      return 0;
    }

    if (command === 'version') {
      process.stdout.write(`${JSON.stringify(getSidecarVersion())}\n`);
      return 0;
    }

    if (command === 'help' || command === '--help' || command === '-h') {
      process.stdout.write(`${USAGE}\n`);
      return 0;
    }

    throw new SidecarStartupError('invalid_request', 1, `未知命令：${command}`);
  } catch (error) {
    const startup = startupFromUnknown(error);
    process.stderr.write(`${JSON.stringify({
      ok: false,
      error: {
        code: startup.code,
        message: startup.message,
      },
    })}\n`);
    return startup.exitCode;
  }
}

// `mebular-memory-runtime` 的进程入口与 CLI。
//
// 命令：
//   mebular-memory-runtime serve [--home DIR] [--port N] [--parent-pid PID]
//   mebular-memory-runtime status [--home DIR] [--json]
//   mebular-memory-runtime version
//
// serve 的 W3a 职责：
// - 初始化本地 staging/Trace/detail cache/outbox；
// - 读取 capability token 并做版本握手（可 --skip-handshake 跳过，测试/排障）；
// - 生成 host token、监听 loopback、写 `<home>/memory-runtime.json`；
// - 心跳更新 discovery；SIGINT/SIGTERM/父进程退出时优雅停止。
//
// 不实现 ingest/recall/context/模型；不打开图/事件日志；不自动启动 MCP daemon。

import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  SIDECAR_API_VERSION,
  SIDECAR_CAPABILITY_API_VERSION,
  SIDECAR_MAX_MCP_VERSION,
  SIDECAR_MIN_MCP_VERSION,
  SIDECAR_RUNTIME_VERSION,
  SidecarConfigError,
  isCapabilityVersionCompatible,
  loadSidecarConfig,
  resolveCapabilityBaseUrl,
  resolveSidecarPaths,
  type SidecarConfig,
  type SidecarPaths,
} from './config.js';
import { isDiagnosticShadowEnabled } from './effective.js';
import {
  buildDiscovery,
  clearDiscovery,
  isDiscoveryDead,
  isDiscoveryStale,
  readDiscovery,
  touchDiscovery,
  writeDiscovery,
  type SidecarDiscovery,
  type SidecarMode,
  type SidecarState,
} from './discovery.js';
import {
  CapabilityClient,
  CapabilityClientError,
  type CapabilityIdentity,
  type CapabilityVersionInfo,
} from './capability-client.js';
import {
  SidecarLocalLayer,
  type SidecarLocalLayerOptions,
} from './local-layer.js';
import {
  createSidecarInferenceProvider,
  type SidecarInferenceProvider,
  type InferenceStatus,
} from './inference-provider.js';
import { ModelStore } from '../inference/store.js';
import {
  EngineInstaller,
  LlamaCppInferenceEngine,
  InferenceService,
} from './inference/index.js';
import { SettlementRuntime } from './settlement.js';
import { DiagnosticLog } from './diagnostic-log.js';
import { LifecycleGate } from './lifecycle-gate.js';
import {
  SidecarServer,
  SidecarServerError,
  type SidecarStatusCapability,
  type SidecarStatusIdentity,
  type SidecarStatusSnapshot,
} from './server.js';
import {
  TokenError,
  ensureHostToken,
  readCapabilityToken,
  refreshCapabilityToken,
  removeHostTokenIfMatches,
} from './token.js';
import {
  StartLockError,
  acquireStartLock,
  isStartLockStale,
  readStartLock,
  releaseStartLock,
  updateStartLock,
  type StartLockRecord,
} from './start-lock.js';

export type SidecarStartupErrorCode =
  | 'invalid_request'
  | 'config_invalid'
  | 'legacy_config_unsupported'
  | 'data_dir_forbidden'
  | 'bind_not_loopback'
  | 'bind_failed'
  | 'capability_token_missing'
  | 'capability_token_expired'
  | 'capability_token_invalid'
  | 'token_permissions_insecure'
  | 'capability_disabled'
  | 'version_incompatible'
  | 'storage_unavailable'
  | 'already_running'
  | 'lock_conflict'
  | 'internal';

export class SidecarStartupError extends Error {
  readonly code: SidecarStartupErrorCode;
  readonly exitCode: number;

  constructor(code: SidecarStartupErrorCode, exitCode: number, message: string) {
    super(message);
    this.name = 'SidecarStartupError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export interface StartSidecarOptions {
  home?: string;
  dataDir?: string;
  port?: number;
  host?: string;
  parentPid?: number;
  skipHandshake?: boolean;
  env?: NodeJS.ProcessEnv;
  /** 测试/嵌入用；正常 serve 由 ensureHostToken 生成。 */
  hostToken?: string;
  /**
   * MCP admin 代理持有的独立 secret；只用于 `source=console`。
   * 正常由 MCP supervisor 通过 env 注入；不落盘、不写 discovery。
   */
  adminToken?: string;
  identity?: Partial<SidecarStatusIdentity>;
  heartbeatMs?: number;
  parentCheckMs?: number;
  now?: () => number;
  startedAt?: number;
  /** 诊断用启动原因；不包含路径/凭据。 */
  restartReason?: string;
  /** 测试注入：discovery publish/touch 落盘前后故障点。 */
  discoveryFault?: (
    phase:
      | 'publish-before-write'
      | 'publish-after-write'
      | 'touch-before-write'
      | 'touch-after-write'
  ) => void | Promise<void>;
}

export interface SidecarHandle {
  pid: number;
  paths: SidecarPaths;
  config: SidecarConfig;
  local: SidecarLocalLayer;
  model: SidecarInferenceProvider;
  inferenceService: InferenceService;
  settlement: SettlementRuntime;
  diagnostics: DiagnosticLog;
  server: SidecarServer;
  discovery: SidecarDiscovery;
  capability: SidecarStatusCapability;
  capabilityVersionInfo: CapabilityVersionInfo | null;
  client: CapabilityClient | null;
  url: string;
  healthUrl: string;
  stop: () => Promise<void>;
  wait: () => Promise<void>;
}

export interface SidecarStatusResult {
  ok: true;
  installed: true;
  discovered: boolean;
  state: SidecarState;
  stale: boolean;
  runtimeVersion: string;
  apiVersion: number;
  capabilityApiVersion: number;
  discovery: SidecarDiscovery | null;
  lock: (StartLockRecord & { stale: boolean }) | null;
}

export interface SidecarVersionResult {
  ok: true;
  runtimeVersion: string;
  apiVersion: number;
  capabilityApiVersion: number;
  minMcpVersion: string;
  maxMcpVersion: string;
  mode: 'immersive';
  nodeVersion: string;
  capabilities: {
    ingest: boolean;
    recall: boolean;
    context: boolean;
    feedback: boolean;
    traces: boolean;
    details: boolean;
    checkpoint: boolean;
    compact: boolean;
    self: boolean;
    models: {
      install: boolean;
      activate: boolean;
      catalog: boolean;
    };
    inference: {
      engine: boolean;
      sources: string[];
    };
  };
  details: {
    stagingHours: number;
    cacheDays: number;
    quotaBytesPerDomain: number;
    quotaBytesCloud: number;
    retentionDays: { conversation: number; tool_output: number; document_slice: number };
  };
}

function hostIdForHome(home: string): string {
  return `h_${createHash('sha256').update(home).digest('hex').slice(0, 16)}`;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function isSidecarProcessAlive(pid: number): boolean {
  return isProcessAlive(pid);
}

const PROCESS_START_TIME = Math.floor(Date.now() - process.uptime() * 1000);
const PROCESS_START_TOLERANCE_MS = 5_000;

/** 跨进程身份判定：Windows/ps 探测失败返回 null 时保守视为仍活（绝不误删 live 实例临时文件）。 */
function processStartTimeOfPid(pid: number): number | null {
  if (pid === process.pid) return PROCESS_START_TIME;
  if (process.platform === 'win32') return null;
  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      timeout: 1_000,
    }).trim();
    if (output.length === 0) return null;
    const parsed = Date.parse(output);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readyTempFilename(
  discoveryPath: string,
  startedAt: number,
): string {
  // 文件名携带 pid + processStartTime + startedAt：PID 复用后旧代临时文件可区分清理，
  // 同进程其他 live 实例（同 pid/processStartTime、不同 startedAt）保持不动。
  return `${discoveryPath}.ready-${process.pid}-${PROCESS_START_TIME}-${startedAt}-${randomUUID()}.tmp`;
}

interface ReadyTempIdentity {
  pid: number;
  processStartTime: number | null;
  startedAt: number;
}

function parseReadyTempIdentity(rest: string): ReadyTempIdentity | null {
  const tokens = rest.split('-');
  if (tokens.length < 3) return null;
  const pid = Number(tokens[0]);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  // 新格式：<pid>-<processStartTime>-<startedAt>-<uuid 5 段>（总计 8 段）。
  if (tokens.length >= 8) {
    const processStartTime = Number(tokens[1]);
    const startedAt = Number(tokens[2]);
    if (Number.isFinite(processStartTime) && Number.isFinite(startedAt)) {
      return { pid, processStartTime, startedAt };
    }
  }
  // 旧格式：<pid>-<startedAt>-<suffix>（无 processStartTime，保守处理）。
  const startedAt = Number(tokens[1]);
  if (!Number.isFinite(startedAt)) return null;
  return { pid, processStartTime: null, startedAt };
}

function readyTempShouldRemove(
  identity: ReadyTempIdentity,
  currentStartedAt: number,
): boolean {
  const { pid, processStartTime, startedAt } = identity;
  if (pid === process.pid) {
    if (processStartTime === null) {
      // 旧格式无法区分 PID 复用与同进程其他 live 实例：只清理本实例。
      return startedAt === currentStartedAt;
    }
    // 同进程但不同 processStartTime：旧 PID 复用留下的死进程临时文件。
    if (Math.abs(processStartTime - PROCESS_START_TIME) > PROCESS_START_TOLERANCE_MS) return true;
    // 同进程同 processStartTime：仅清理当前 startedAt 本实例，保留其他 live 实例。
    return startedAt === currentStartedAt;
  }
  if (!isProcessAlive(pid)) return true;
  if (processStartTime === null) return false;
  const actual = processStartTimeOfPid(pid);
  if (actual === null) return false;
  // 活 PID 但启动时间不匹配：原 creator 已死且 PID 被复用，临时文件可清理。
  return Math.abs(actual - processStartTime) > PROCESS_START_TOLERANCE_MS;
}

/** 清理本实例或死 PID/PID 复用遗留的 staged ready discovery 临时文件。 */
async function cleanupStaleReadyDiscoveryTemps(
  discoveryPath: string,
  startedAt: number,
): Promise<void> {
  const dir = dirname(discoveryPath);
  const base = basename(discoveryPath);
  const prefix = `${base}.ready-`;
  const entries = await readdir(dir).catch(() => [] as string[]);
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    const identity = parseReadyTempIdentity(name.slice(prefix.length, -4));
    if (!identity) continue;
    if (readyTempShouldRemove(identity, startedAt)) {
      await rm(join(dir, name), { force: true }).catch(() => undefined);
    }
  }
}

function startupFromConfigError(error: SidecarConfigError): SidecarStartupError {
  switch (error.code) {
    case 'legacy_config_unsupported':
      return new SidecarStartupError('legacy_config_unsupported', 3, error.message);
    case 'bind_not_loopback':
      return new SidecarStartupError('bind_not_loopback', 4, error.message);
    case 'data_dir_forbidden':
      return new SidecarStartupError('data_dir_forbidden', 3, error.message);
    case 'capability_url_invalid':
      return new SidecarStartupError('config_invalid', 3, error.message);
    case 'config_invalid':
    default:
      return new SidecarStartupError('config_invalid', 3, error.message);
  }
}

function startupFromUnknown(error: unknown): SidecarStartupError {
  if (error instanceof SidecarStartupError) return error;
  if (error instanceof StartLockError) {
    return new SidecarStartupError(error.code, error.exitCode, error.message);
  }
  if (error instanceof SidecarConfigError) return startupFromConfigError(error);
  if (error instanceof TokenError) {
    return error.code === 'token_permissions_insecure'
      ? new SidecarStartupError('token_permissions_insecure', 5, error.message)
      : new SidecarStartupError('capability_token_invalid', 5, error.message);
  }
  if (error instanceof SidecarServerError) {
    return error.code === 'bind_not_loopback'
      ? new SidecarStartupError('bind_not_loopback', 4, error.message)
      : new SidecarStartupError('bind_failed', 4, error.message);
  }
  return new SidecarStartupError('internal', 1, (error as Error)?.message ?? 'sidecar 启动失败');
}

function isObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.then(() => true, () => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

interface CapabilityProbe {
  capability: SidecarStatusCapability;
  versionInfo: CapabilityVersionInfo | null;
  identity: CapabilityIdentity | null;
  detailQuota: { usedBytes: number | null; domainBytes: number | null; cloudBytes: number | null } | null;
  warnings: string[];
}

async function probeCapability(
  client: CapabilityClient,
  now: () => number,
): Promise<CapabilityProbe> {
  try {
    const version = await client.getVersion();
    if (!isCapabilityVersionCompatible(version.data)) {
      throw new SidecarStartupError(
        'version_incompatible',
        2,
        'capability API 版本与 sidecar 不兼容',
      );
    }
    let identity: CapabilityIdentity | null = null;
    let detailQuota: CapabilityProbe['detailQuota'] = null;
    try {
      const status = await client.getStatus({
        actor: JSON.stringify({ type: 'user' }),
        includeCounts: 'true',
      });
      identity = status.data?.identity ?? null;
      const quota = isObject(status.data?.detailQuota) ? status.data.detailQuota : {};
      const counts = isObject(status.data?.counts) ? status.data.counts : {};
      detailQuota = {
        usedBytes: typeof counts.detailBytes === 'number' ? counts.detailBytes : null,
        domainBytes: typeof quota.domainBytes === 'number' ? quota.domainBytes : null,
        cloudBytes: typeof quota.cloudBytes === 'number' ? quota.cloudBytes : null,
      };
    } catch {
      identity = null;
    }
    return {
      capability: {
        reachable: true,
        version: version.data.capabilityApiVersion,
        lastOkAt: now(),
        error: null,
      },
      versionInfo: version.data,
      identity,
      detailQuota,
      warnings: version.warnings,
    };
  } catch (error) {
    if (error instanceof SidecarStartupError) throw error;
    if (error instanceof CapabilityClientError) {
      if (error.code === 'capability_disabled' || error.code === 'capability_version_unsupported') {
        throw new SidecarStartupError(
          error.code === 'capability_disabled' ? 'capability_disabled' : 'version_incompatible',
          2,
          error.code === 'capability_disabled'
            ? 'MCP capability API 未启用（轻量模式不应启动 sidecar）'
            : 'capability API 版本不受支持',
        );
      }
      if (error.status === 401) {
        throw new SidecarStartupError('capability_token_invalid', 5, 'capability token 已失效');
      }
      if (error.status === 404) {
        throw new SidecarStartupError(
          'capability_disabled',
          2,
          'MCP capability API 不可用（0.2 或轻量模式）',
        );
      }
      // 网络/暂时不可用：失败开放，sidecar 以 degraded 状态启动，后续 W4 再接重试。
      return {
        capability: {
          reachable: false,
          version: null,
          lastOkAt: null,
          error: error.code,
        },
        versionInfo: null,
        identity: null,
        detailQuota: null,
        warnings: [error.code],
      };
    }
    throw startupFromUnknown(error);
  }
}

function mergeIdentity(
  home: string,
  explicit: Partial<SidecarStatusIdentity> | undefined,
  capability: CapabilityIdentity | null,
): SidecarStatusIdentity {
  return {
    cloudId: explicit?.cloudId ?? capability?.cloudId ?? null,
    profileId: explicit?.profileId ?? capability?.profileId ?? null,
    hostId: explicit?.hostId ?? capability?.hostId ?? hostIdForHome(home),
  };
}

/** 启动 sidecar 进程主体；外层 wrapper 负责 start.lock 的获取/释放。 */
async function startSidecarProcess(options: StartSidecarOptions = {}): Promise<SidecarHandle> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const startedAt = options.startedAt ?? now();
  const heartbeatMs = Math.max(50, Math.floor(options.heartbeatMs ?? 5000));

  let paths: SidecarPaths;
  try {
    paths = resolveSidecarPaths({ home: options.home, dataDir: options.dataDir, env });
  } catch (error) {
    throw startupFromUnknown(error);
  }

  const overrides: Record<string, unknown> = {};
  if (options.port !== undefined || options.host !== undefined) {
    overrides.http = {
      ...(options.port !== undefined ? { port: options.port } : {}),
      ...(options.host !== undefined ? { host: options.host } : {}),
    };
  }

  const diagnostics = new DiagnosticLog({ dir: paths.logsDir, now });
  await diagnostics.init().catch(() => undefined);
  await diagnostics.append('info', 'runtime_start', {
    reason: options.restartReason ?? 'startup',
    state: 'starting',
    runtimeVersion: SIDECAR_RUNTIME_VERSION,
  }).catch(() => undefined);

  let config: SidecarConfig;
  const configWarnings: string[] = [];
  try {
    config = await loadSidecarConfig({ paths, env, overrides, warnings: configWarnings });
  } catch (error) {
    throw startupFromUnknown(error);
  }

  // effective mode 只由 source presence/source 推导；旧 intervention.mode 仅产生稳定 warning。
  // shadow 只允许内部 diagnostic（配置文件或进程内 env），不因旧配置自动生效。
  // 推导本身在 RecallService/SidecarServer 中按当前 config 动态执行，支持 source 热切换。
  const diagnosticShadow = config.intervention.diagnosticShadow === true
    || isDiagnosticShadowEnabled(env.MEBULAR_INTERVENTION_DIAGNOSTIC_SHADOW);

  const lifecycle = new LifecycleGate();
  const localOptions: SidecarLocalLayerOptions = {
    root: paths.dataDir,
    stagingHours: config.detail.stagingHours,
    stagingBytes: config.detail.stagingBytes,
    traceRetentionDays: config.retention.traceDays,
    maxOutboxItems: config.limits.maxOutboxItems,
    maxOutboxBytes: config.limits.maxOutboxBytes,
    detailCacheDays: config.detail.cacheDays,
    detailCacheBytes: config.detail.cacheBytes,
    detailCacheMaxEntries: config.detail.cacheMaxEntries,
    lifecycle,
    // release gate 的 readerFloor 仅用于诊断；C1 rotation 一律要求显式 arm。
    outboxReaderFloor: env.MEBULAR_OUTBOX_READER_FLOOR === 'C1' ? 'C1' : null,
    outboxHostLockPaths: [
      join(paths.home, 'runtime', 'runtime-start.lock'),
      join(paths.dataDir, 'daemon.lock'),
    ],
    now,
  };
  const local = new SidecarLocalLayer(localOptions);
  try {
    await local.init();
  } catch (error) {
    throw new SidecarStartupError(
      'storage_unavailable',
      6,
      `sidecar 本地存储不可用（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
    );
  }

  let client: CapabilityClient | null = null;
  let capability: SidecarStatusCapability = {
    reachable: false,
    version: null,
    lastOkAt: null,
    error: null,
  };
  let capabilityVersionInfo: CapabilityVersionInfo | null = null;
  let capabilityIdentity: CapabilityIdentity | null = null;
  let capabilityDetailQuota: CapabilityProbe['detailQuota'] = null;
  let warnings: string[] = [];
  let lifecycleMode: SidecarMode = 'immersive';
  let recoveryBlockedStartup = local.recoveryBlocked;
  if (recoveryBlockedStartup) {
    lifecycleMode = 'mcp';
    lifecycle.beginDrain('outbox_recovery_blocked');
    lifecycle.finishDrain();
  }
  let dormantReason: string | null = null;
  let dormantIncomplete = false;
  let requestDormant: ((reason: string) => Promise<boolean>) | null = null;
  const credentialId = (token: string): string => createHash('sha256').update(token).digest('hex');
  let capabilityCredentialId: string | null = null;
  let dormantCredentialId: string | null = null;

  if (!options.skipHandshake) {
    let tokenRecord;
    try {
      tokenRecord = await readCapabilityToken({ dataDir: paths.dataDir, env, now: now() });
    } catch (error) {
      throw startupFromUnknown(error);
    }
    if (!tokenRecord) {
      throw new SidecarStartupError(
        'capability_token_missing',
        5,
        '找不到 capability token（MCP 未启用或未启动 sidecar）',
      );
    }
    if (tokenRecord.expired) {
      throw new SidecarStartupError('capability_token_expired', 5, 'capability token 已过期');
    }
    capabilityCredentialId = credentialId(tokenRecord.token);
    // 生产实例即使由 env 引导，只要存在 capability-token 文件，401 刷新就必须以文件为准。
    let capabilityTokenFilePresent = false;
    try {
      capabilityTokenFilePresent = await readCapabilityToken({
        dataDir: paths.dataDir,
        env: {},
        now: now(),
      }) !== null;
    } catch {
      capabilityTokenFilePresent = false;
    }

    let baseUrl: string;
    try {
      baseUrl = await resolveCapabilityBaseUrl({ home: paths.home, env, config });
    } catch (error) {
      throw startupFromUnknown(error);
    }

    try {
      client = new CapabilityClient({
        baseUrl,
        token: tokenRecord.token,
        readToken: async () => {
          const refreshed = await refreshCapabilityToken({
            dataDir: paths.dataDir,
            env,
            now: now(),
            // 从文件启动的生产实例：文件被撤销后不得回退到启动时的 stale env。
            allowEnvFallback: !capabilityTokenFilePresent,
          });
          const token = refreshed && !refreshed.expired ? refreshed.token : null;
          capabilityCredentialId = token ? credentialId(token) : null;
          return token;
        },
        onCapabilityRevoked: (error) => {
          Object.assign(capability, { reachable: false, error: error.code });
          if (requestDormant) void requestDormant(error.code);
        },
        lifecycle,
        timeoutMs: config.capability.timeoutMs,
      });
    } catch (error) {
      throw startupFromUnknown(error);
    }

    const probe = await probeCapability(client, now);
    capability = probe.capability;
    capabilityVersionInfo = probe.versionInfo;
    capabilityIdentity = probe.identity;
    capabilityDetailQuota = probe.detailQuota;
    warnings = [...probe.warnings];
    await diagnostics.append(capability.reachable ? 'info' : 'warn', 'capability_probe', {
      reachable: capability.reachable,
      version: capability.version,
      error: capability.error,
      warning: probe.warnings[0] ?? null,
    }).catch(() => undefined);
  }

  const identity = mergeIdentity(paths.home, options.identity, capabilityIdentity);

  const engineInstaller = new EngineInstaller({
    dataDir: paths.dataDir,
    platform: process.platform,
    arch: process.arch,
    now,
  });
  const engineAdapter = new LlamaCppInferenceEngine({
    env,
    now,
    binaryPathProvider: () => engineInstaller.binaryPath(),
    requireBinaryPath: true,
  });
  const inferenceHolder: { current: InferenceService | null } = { current: null };
  /** inference service 先于 settlement 创建；reconfigure 通过 holder 通知介入预取失效。 */
  const prefetchInvalidator: { current: (() => void) | null } = { current: null };
  const model = createSidecarInferenceProvider(config.model, {
    homeDir: paths.home,
    modelsDir: paths.modelsDir,
    env,
    now,
    localEngine: engineAdapter.asModelEngine(),
    createGateway: (options) => {
      if (!inferenceHolder.current) throw new Error('inference is not initialized');
      return inferenceHolder.current.createGateway(options);
    },
  });
  const inferenceService = new InferenceService({
    paths: {
      dataDir: paths.dataDir,
      modelsDir: paths.modelsDir,
      configPath: paths.configPath,
    },
    config,
    inference: model,
    store: new ModelStore({ rootDir: paths.modelsDir, now }),
    engineAdapter,
    engineInstaller,
    now,
    platform: process.platform,
    arch: process.arch,
    onReconfigure: () => prefetchInvalidator.current?.(),
  });
  inferenceHolder.current = inferenceService;
  try {
    await inferenceService.init();
  } catch {
    // inference 是可选能力；初始化失败只影响本地模型，不影响对话。
    configWarnings.push('inference_init_failed');
  }
  let modelStatus: InferenceStatus;
  try {
    modelStatus = await model.status();
  } catch {
    modelStatus = {
      configured: config.model.source,
      active: 'heuristic',
      degraded: true,
      reason: 'model_unavailable',
      warnings: ['model_unavailable'],
      credential: { configured: false, source: null },
      sources: ['heuristic', 'host'],
    };
  }

  let hostToken;
  try {
    hostToken = await ensureHostToken({
      tokenFile: paths.hostTokenPath,
      env,
      token: options.hostToken,
      now: startedAt,
    });
  } catch (error) {
    throw new SidecarStartupError(
      'storage_unavailable',
      6,
      `host token 写入失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
    );
  }

  // 独立 admin secret：只接受 MCP supervisor 的 env/显式注入；不落盘、
  // 不写入 discovery，宿主 adapter 不持有。缺省时 console 通道 fail closed。
  const envAdminToken = typeof env?.MEBULAR_MEMORY_RUNTIME_ADMIN_TOKEN === 'string'
    ? env.MEBULAR_MEMORY_RUNTIME_ADMIN_TOKEN.trim()
    : '';
  const adminToken = typeof options.adminToken === 'string' && options.adminToken.length > 0
    ? options.adminToken
    : envAdminToken.length > 0
      ? envAdminToken
      : undefined;

  let settlement: SettlementRuntime;
  let activeReplay: Promise<unknown> | null = null;
  try {
    settlement = new SettlementRuntime({
      config,
      local,
      client,
      identity,
      policyPath: paths.policyPath,
      policyStatePath: paths.policyStatePath,
      inference: model,
      diagnosticShadow,
      lifecycle,
      diagnostics,
      ...(recoveryBlockedStartup ? { autoStartReplayer: false } : {}),
      ...(options.restartReason ? { restartReason: options.restartReason } : {}),
      now,
    });
    prefetchInvalidator.current = () => settlement.recall.invalidateInterventionPrefetch();
    // main 拥有生命周期边界；不修改 replayer，也绝不为了等待而启动新 replay。
    const replayOnce = settlement.replayer.replayOnce.bind(settlement.replayer);
    settlement.replayer.replayOnce = () => {
      const run = replayOnce();
      activeReplay = run;
      const clear = () => {
        if (activeReplay === run) activeReplay = null;
      };
      void run.then(clear, clear);
      return run;
    };
    const recordAttempt = local.outbox.recordAttempt.bind(local.outbox);
    const deadLetter = local.outbox.deadLetter.bind(local.outbox);
    local.outbox.recordAttempt = async (id, attempt) => {
      // 已开始的 replay 可能在撤销后才收到响应；不得再增长 payload/元数据。
      if (lifecycleMode === 'mcp') return local.outbox.get(id);
      return recordAttempt(id, attempt);
    };
    local.outbox.deadLetter = async (id, errorCode) => {
      // dormant 不创造 dead 副本；保留活动项，待重新授权后按原键处理。
      if (lifecycleMode === 'mcp') return false;
      return deadLetter(id, errorCode);
    };
    const enqueueOutbox = local.outbox.enqueue.bind(local.outbox);
    local.outbox.enqueue = async (input) => {
      // 所有 ingest/object/detail 入队共用的最后一道生命周期门闩。
      lifecycle.assertAccepting('outbox.enqueue');
      return enqueueOutbox(input);
    };
    // WP1 合并点（不修改 local-layer）：completeReplay / completeReplay('dead') 必须在改写
    // outbox/dead 之前检查同一 lifecycle generation（gate.acceptsWork() + generation 未变）；
    // drain 后晚到的 replay 只能保持 pending，不能 deadLetter、删除或改 attempts。集成测试见
    // WP2 报告中的 completeReplay 负例清单。
    await settlement.init();
  } catch (error) {
    throw new SidecarStartupError(
      'storage_unavailable',
      6,
      `沉降本地层不可用（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
    );
  }

  const stopSettlementWithoutFlush = async (timeoutMs = 2000): Promise<boolean> => {
    let clean = true;
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const remaining = () => Math.max(0, deadline - Date.now());
    try {
      // 先落盘 write-behind 策略统计；失败只影响 degraded，不阻塞停止。
      if (!await settlement.flushPolicy()) clean = false;
      // draining 后再次 stop 会等待 waitForDrain；operator shutdown 必须受 timeoutMs 约束，
      // 否则 gated replay/unregister 会永久卡住 HTTP/discovery/token cleanup。
      const stopPromise = settlement.replayer.stop({ flushMs: 0 }).catch(() => {
        clean = false;
      });
      if (!await settleWithin(stopPromise, remaining())) clean = false;
    } catch {
      clean = false;
    }
    if (activeReplay && !await settleWithin(activeReplay, remaining())) clean = false;
    return clean;
  };

  const runtimeDegraded = () => dormantIncomplete
    || (!options.skipHandshake && !capability.reachable)
    || settlement.degraded
    || modelStatus.degraded
    || local.recoveryBlocked
    || lifecycle.lateAmbiguous;

  const statusSnapshot = async (): Promise<SidecarStatusSnapshot> => {
    try {
      modelStatus = await model.status();
    } catch {
      // 模型状态探测失败只影响展示，不阻塞 status；沿用最近一次不可用状态。
    }
    const mergedWarnings = [...configWarnings, ...warnings];
    if (dormantReason && !mergedWarnings.includes(dormantReason)) mergedWarnings.push(dormantReason);
    if (dormantIncomplete && !mergedWarnings.includes('dormant_incomplete')) mergedWarnings.push('dormant_incomplete');
    if (local.recoveryBlocked && !mergedWarnings.includes('outbox_recovery_blocked')) {
      mergedWarnings.push('outbox_recovery_blocked');
    }
    if (lifecycle.lateAmbiguous && !mergedWarnings.includes('replay_late_generation_ambiguous')) {
      mergedWarnings.push('replay_late_generation_ambiguous');
    }
    for (const warning of modelStatus.warnings) {
      if (!mergedWarnings.includes(warning)) mergedWarnings.push(warning);
    }
    const inferenceStatus = await inferenceService.status().catch(() => null);
    if (inferenceStatus) {
      for (const warning of inferenceStatus.warnings) {
        if (!mergedWarnings.includes(warning)) mergedWarnings.push(warning);
      }
    }
    return settlement.statusSnapshot({
      mode: lifecycleMode,
      identity: { ...identity },
      capability: { ...capability },
      model: modelStatus,
      ...(inferenceStatus ? { inference: inferenceStatus } : {}),
      limits: {
        maxChunkBytes: config.limits.maxChunkBytes,
        maxContextTokens: config.limits.maxContextTokens,
        maxRecall: config.limits.maxRecall,
      },
      details: {
        available: true,
        ...(capabilityDetailQuota
          ? {
            quota: {
              bytesPerDomain: capabilityDetailQuota.domainBytes ?? config.detail.quotaBytesPerDomain,
              bytesCloud: capabilityDetailQuota.cloudBytes ?? config.detail.quotaBytesCloud,
              usedBytes: capabilityDetailQuota.usedBytes,
              bytes: capabilityDetailQuota.cloudBytes,
            },
          }
          : {}),
      },
      warnings: mergedWarnings,
    });
  };

  const degraded = runtimeDegraded();
  const server = new SidecarServer({
    config,
    hostToken: hostToken.token,
    ...(adminToken ? { adminToken } : {}),
    identity,
    getStatus: statusSnapshot,
    getModelStatus: () => model.status(),
    diagnosticShadow,
    ingest: settlement,
    namespaces: settlement,
    recall: settlement,
    objects: settlement,
    intervention: settlement,
    inference: inferenceService,
    getDegraded: runtimeDegraded,
    state: 'starting',
    degraded: false,
    now,
    startedAt,
  });

  if (recoveryBlockedStartup) {
    await server.setMode('mcp', { timeoutMs: 0 });
    server.setState('degraded');
  }
  let listened;
  try {
    listened = await server.listen();
  } catch (error) {
    await stopSettlementWithoutFlush().catch(() => false);
    await removeHostTokenIfMatches(paths.hostTokenPath, hostToken.token).catch(() => undefined);
    throw startupFromUnknown(error);
  }

  let stopping = false;
  const discoveryCapabilities = (mode: SidecarMode) => ({
    ingest: mode === 'immersive',
    recall: mode === 'immersive',
    context: mode === 'immersive',
    details: mode === 'immersive',
    checkpoint: mode === 'immersive',
    compact: mode === 'immersive',
    self: mode === 'immersive',
    models: mode === 'immersive' ? modelStatus.sources : [],
  });
  const makeDiscovery = (mode: SidecarMode, state: SidecarState, isDegraded: boolean) => buildDiscovery({
    pid: process.pid,
    ...(options.parentPid !== undefined ? { parentPid: options.parentPid } : {}),
    host: listened.host,
    port: listened.port,
    tokenFile: paths.hostTokenPath,
    cloudId: identity.cloudId,
    profileId: identity.profileId,
    runtimeVersion: SIDECAR_RUNTIME_VERSION,
    apiVersion: SIDECAR_API_VERSION,
    capabilityApiVersion: SIDECAR_CAPABILITY_API_VERSION,
    minMcpVersion: SIDECAR_MIN_MCP_VERSION,
    maxMcpVersion: SIDECAR_MAX_MCP_VERSION,
    state,
    mode,
    degraded: isDegraded,
    startedAt,
    updatedAt: now(),
    capabilities: discoveryCapabilities(mode),
  });
  await cleanupStaleReadyDiscoveryTemps(paths.discoveryPath, startedAt).catch(() => undefined);
  let discovery: SidecarDiscovery;
  try {
    discovery = recoveryBlockedStartup
      ? makeDiscovery('mcp', 'degraded', true)
      : makeDiscovery('immersive', 'ready', degraded);
    await writeDiscovery(paths.discoveryPath, discovery);
  } catch (error) {
    await stopSettlementWithoutFlush().catch(() => false);
    await server.close().catch(() => undefined);
    await removeHostTokenIfMatches(paths.hostTokenPath, hostToken.token).catch(() => undefined);
    throw new SidecarStartupError(
      'storage_unavailable',
      6,
      `discovery 写入失败（${(error as NodeJS.ErrnoException)?.code ?? 'storage_error'}）`,
    );
  }

  const ownsDiscovery = (current: SidecarDiscovery | null) => current !== null
    && current.pid === process.pid
    && current.startedAt === startedAt;
  let discoveryEpoch = 0;
  let discoveryOwnRollbackSeq = 0;
  let discoveryTail: Promise<void> = Promise.resolve();
  const withDiscoveryLock = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = discoveryTail.then(operation, operation);
    discoveryTail = run.then(() => undefined, () => undefined);
    return run;
  };
  const rollbackOwnDiscovery = async (): Promise<boolean> => {
    const current = await readDiscovery(paths.discoveryPath).catch(() => null);
    if (current && ownsDiscovery(current)) {
      const cleared = await clearDiscovery(paths.discoveryPath, { pid: process.pid, startedAt })
        .catch(() => false);
      if (cleared) discoveryOwnRollbackSeq += 1;
      return cleared;
    }
    return false;
  };
  const publishDiscovery = async (
    mode: SidecarMode,
    state: SidecarState,
    isDegraded: boolean,
    { create = true }: { create?: boolean } = {},
  ): Promise<boolean> => {
    const epoch = discoveryEpoch;
    return await withDiscoveryLock(async () => {
      if (stopping || epoch !== discoveryEpoch) return false;
      const current = await readDiscovery(paths.discoveryPath);
      if (current && !ownsDiscovery(current)) return false;
      if (!current && !create) return false;
      const next = makeDiscovery(mode, state, isDegraded);
      await options.discoveryFault?.('publish-before-write');
      if (stopping || epoch !== discoveryEpoch) return false;
      // hook 可能在等待期间删除/替换 discovery：create:false 不得重建缺失文件。
      const beforeWrite = await readDiscovery(paths.discoveryPath).catch(() => null);
      if (beforeWrite && !ownsDiscovery(beforeWrite)) return false;
      if (!beforeWrite && !create) return false;
      let written = false;
      let committed = false;
      try {
        await writeDiscovery(paths.discoveryPath, next);
        written = true;
        await options.discoveryFault?.('publish-after-write');
        if (stopping || epoch !== discoveryEpoch) {
          // 晚到 ready write：停止/新代际已开始，finally rollback 撤销 owned discovery。
          return false;
        }
        // post-write hook 删除/替换了本实例 discovery：视为撤销/失配，不提交 ready。
        const afterWrite = await readDiscovery(paths.discoveryPath).catch(() => null);
        if (!afterWrite || !ownsDiscovery(afterWrite)) return false;
        Object.assign(discovery, next);
        committed = true;
        return true;
      } finally {
        // 包括 post-write hook 抛错/epoch 变化：未提交的 owned discovery 必须撤销。
        if (written && !committed) await rollbackOwnDiscovery();
      }
    });
  };
  /**
   * 为 immersive:ready 发布准备临时文件并运行 publish hooks/校验，但 commit 前不触碰真实
   * discovery（外部始终看到旧 mcp 基线或缺失）。commit 仅在 activate 成功后原子 rename。
   */
  const stageReadyDiscovery = async (
    isDegraded: boolean,
    { create }: { create: boolean },
  ): Promise<{
    commit: () => Promise<boolean>;
    abort: () => Promise<void>;
  } | null> => {
    const epoch = discoveryEpoch;
    const staged = await withDiscoveryLock(async () => {
      if (stopping || epoch !== discoveryEpoch) return null;
      const current = await readDiscovery(paths.discoveryPath).catch(() => null);
      if (current && !ownsDiscovery(current)) return null;
      if (!current && !create) return null;
      const initialOwned = current !== null;
      const next = makeDiscovery('immersive', 'ready', isDegraded);
      const tempPath = readyTempFilename(paths.discoveryPath, startedAt);
      let tempWritten = false;
      let keepTemp = false;
      try {
        await options.discoveryFault?.('publish-before-write');
        if (stopping || epoch !== discoveryEpoch) return null;
        // hook 可能在等待期间删除/替换 discovery：create:false 不得重建缺失文件。
        const beforeWrite = await readDiscovery(paths.discoveryPath).catch(() => null);
        if (beforeWrite && !ownsDiscovery(beforeWrite)) return null;
        if (!beforeWrite && !create) return null;
        await writeDiscovery(tempPath, next);
        tempWritten = true;
        await options.discoveryFault?.('publish-after-write');
        if (stopping || epoch !== discoveryEpoch) return null;
        // 真实 discovery 路径在 commit 前保持基线：缺失/被替换视为撤销/失配，不提交 ready。
        const afterWrite = await readDiscovery(paths.discoveryPath).catch(() => null);
        if (afterWrite) {
          if (!ownsDiscovery(afterWrite)) return null;
        } else if (initialOwned) {
          return null;
        }
        keepTemp = true;
        return { next, tempPath, initialOwned };
      } finally {
        if (tempWritten && !keepTemp) {
          await rm(tempPath, { force: true }).catch(() => undefined);
          // 与旧 publishDiscovery 失败回滚一致：未提交的 owned discovery 撤销为空。
          await rollbackOwnDiscovery().catch(() => false);
        }
      }
    });
    if (!staged) return null;
    let committed = false;
    let aborted = false;
    const abort = async (): Promise<void> => {
      if (committed || aborted) return;
      aborted = true;
      await rm(staged.tempPath, { force: true }).catch(() => undefined);
      await rollbackOwnDiscovery().catch(() => false);
    };
    const commit = async (): Promise<boolean> => {
      if (committed) return true;
      if (aborted) return false;
      const ok = await withDiscoveryLock(async () => {
        if (stopping || epoch !== discoveryEpoch) {
          await rm(staged.tempPath, { force: true }).catch(() => undefined);
          await rollbackOwnDiscovery().catch(() => false);
          return false;
        }
        const current = await readDiscovery(paths.discoveryPath).catch(() => null);
        if (current && !ownsDiscovery(current)) {
          await rm(staged.tempPath, { force: true }).catch(() => undefined);
          return false;
        }
        if (staged.initialOwned && (!current || !ownsDiscovery(current))) {
          await rm(staged.tempPath, { force: true }).catch(() => undefined);
          await rollbackOwnDiscovery().catch(() => false);
          return false;
        }
        try {
          await rename(staged.tempPath, paths.discoveryPath);
          committed = true;
          Object.assign(discovery, staged.next);
          return true;
        } catch {
          await rm(staged.tempPath, { force: true }).catch(() => undefined);
          await rollbackOwnDiscovery().catch(() => false);
          return false;
        }
      });
      if (!ok) aborted = true;
      return ok;
    };
    return { commit, abort };
  };
  const touchDiscoveryGuarded = async (
    touchOptions: Parameters<typeof touchDiscovery>[1],
  ): Promise<boolean> => {
    const epoch = discoveryEpoch;
    return await withDiscoveryLock(async () => {
      if (stopping || epoch !== discoveryEpoch) return false;
      await options.discoveryFault?.('touch-before-write');
      if (stopping || epoch !== discoveryEpoch) return false;
      let written = false;
      let committed = false;
      try {
        const touched = await touchDiscovery(paths.discoveryPath, touchOptions);
        written = touched;
        await options.discoveryFault?.('touch-after-write');
        if (stopping || epoch !== discoveryEpoch) return false;
        committed = true;
        return touched;
      } finally {
        if (written && !committed) await rollbackOwnDiscovery();
      }
    });
  };

  let resumingPromise: Promise<void> | null = null;
  let resumeEpoch = 0;
  let recoveryDiscoveryRolledBack = false;
  const REPLAYER_DRAIN_BUDGET_MS = 2000;

  /** 有界等待 replayer 完成 stop/drain，并确认处于可 start 状态；绝不无界 waitForDrain。 */
  const waitForReplayerAvailable = async (deadline: number): Promise<boolean> => {
    if (settlement.replayer.draining) {
      const remaining = Math.max(0, deadline - Date.now());
      if (remaining <= 0) return false;
      const drained = await settleWithin(
        settlement.replayer.waitForDrain().catch(() => undefined),
        remaining,
      );
      if (!drained) return false;
    }
    return settlement.replayer.startable;
  };

  /** 启动恢复失败后回到 mcp+dormant+degraded：停 replayer/reader，绝不残留 admission/replay。 */
  const closeStartupRecovery = async (reason: string): Promise<void> => {
    const deadline = Date.now() + REPLAYER_DRAIN_BUDGET_MS;
    const remaining = () => Math.max(0, deadline - Date.now());
    lifecycleMode = 'mcp';
    dormantReason = reason;
    dormantIncomplete = true;
    lifecycle.beginDrain(reason);
    lifecycle.finishDrain();
    server.setState('degraded');
    const idle = server.setMode('mcp', { timeoutMs: 0 }).catch(() => false);
    // stop 与 waitForDrain 共享同一绝对 deadline：整体清理严格 <= 2s，不能串行 2s+2s。
    await settleWithin(
      settlement.replayer.stop({ flushMs: 0 }).catch(() => undefined),
      remaining(),
    );
    if (settlement.replayer.draining && remaining() > 0) {
      await waitForReplayerAvailable(deadline);
    }
    await idle;
    if (!stopping) server.setState('degraded');
  };

  const finishStartupRecovery = async (): Promise<void> => {
    if (!recoveryBlockedStartup || stopping) return;
    const attempt = (async (): Promise<void> => {
      const rollbackSeqBefore = discoveryOwnRollbackSeq;
      const epochAtStart = resumeEpoch;
      let failureReason: string | null = null;
      let succeeded = false;
      let attemptedOpen = false;
      let stagedReady: { commit: () => Promise<boolean>; abort: () => Promise<void> } | null = null;
      try {
        // P1-2：恢复前确认 discovery 仍存在且属于本实例；缺失/被替换视为撤销/失配，
        // 不 create=true 重建 ready。仅当缺失去由是本实例自身 publish 回滚时才允许重试。
        const current = await readDiscovery(paths.discoveryPath).catch(() => null);
        if (stopping) return;
        if (!current) {
          if (!recoveryDiscoveryRolledBack) {
            dormantReason = 'discovery_missing';
            dormantIncomplete = true;
            server.setState('degraded');
            return;
          }
        } else if (!ownsDiscovery(current)) {
          dormantReason = 'discovery_mismatch';
          dormantIncomplete = true;
          server.setState('degraded');
          return;
        } else {
          recoveryDiscoveryRolledBack = false;
        }
        if (epochAtStart !== resumeEpoch) return;

        // P1-2：恢复前重新探测 capability 凭据/禁用状态，disabled/401 等不得进入 immersive。
        const reachable = client ? await refreshCapability() : options.skipHandshake === true;
        if (stopping) return;
        if (!reachable) {
          dormantReason = capability.error ?? 'capability_unavailable';
          dormantIncomplete = true;
          server.setState('degraded');
          await touchDiscoveryGuarded({
            pid: process.pid,
            startedAt,
            now: now(),
            state: 'degraded',
            mode: 'mcp',
            degraded: true,
            capabilities: discoveryCapabilities('mcp'),
          }).catch(() => false);
          return;
        }
        if (epochAtStart !== resumeEpoch) return;

        const recovered = await local.retryBlockedRecovery().catch(() => false);
        if (stopping) return;
        if (!recovered) {
          server.setState('degraded');
          return;
        }
        if (epochAtStart !== resumeEpoch) return;

        // 上次 ready publish-after-write 故障由本实例回滚删除了 discovery：重试时先恢复
        // 自己的 mcp/degraded 基线（仍 create:false 发布最终 ready，不覆盖外部替换）。
        if (recoveryDiscoveryRolledBack) {
          const restoreSeqBefore = discoveryOwnRollbackSeq;
          let restored = false;
          try {
            restored = await publishDiscovery('mcp', 'degraded', true, { create: true });
          } catch {
            restored = false;
          }
          // 仅本次 restore 自身 publish 回滚清掉了自己写出的 discovery 才保留重试权；
          // 外部 post-write 删除/替换或 restore 失败必须清标志，绝不 create:true 误重建。
          recoveryDiscoveryRolledBack = discoveryOwnRollbackSeq > restoreSeqBefore;
          if (!restored) {
            if (stopping) return;
            failureReason = 'discovery_missing';
            dormantReason = failureReason;
            dormantIncomplete = true;
            server.setState('degraded');
            return;
          }
          recoveryDiscoveryRolledBack = false;
        }
        if (epochAtStart !== resumeEpoch) return;

        // 上一轮 stop/drain 可能仍卡在 draining（reader/replay/unregister gate）：
        // 打开 admission/immersive 之前用绝对 deadline 有界等待，超时保持 mcp+dormant+degraded。
        if (!await waitForReplayerAvailable(Date.now() + REPLAYER_DRAIN_BUDGET_MS)) {
          if (stopping) return;
          failureReason = 'replay_drain_timeout';
          dormantReason = failureReason;
          dormantIncomplete = true;
          server.setState('degraded');
          return;
        }
        if (epochAtStart !== resumeEpoch) return;

        // prepared 预检：不启动任何 timer/reader，慢校验/慢 publish 期间 replayOnce 也 no-op。
        if (!settlement.replayer.start({ deferRuntime: true })) {
          if (stopping) return;
          failureReason = 'recovery_replayer_unavailable';
          dormantReason = failureReason;
          dormantIncomplete = true;
          server.setState('degraded');
          return;
        }

        attemptedOpen = true;
        try {
          // 收口需要 lifecycle gate 短暂 resume，但 lifecycleMode/server admission 仍保持
          // mcp+degraded，直到全部校验、activate 与 ready atomic commit 成功。
          lifecycle.resume();
          // P2：恢复后补齐启动期被跳过的 finalize 收口，再开放 ready/replay。
          await settlement.ingest.reconcileReplayFinalizations().catch(() => 0);
          if (stopping || epochAtStart !== resumeEpoch || !lifecycle.acceptsWork()) {
            failureReason = 'recovery_failed';
            return;
          }
          // 收口期间 capability 可能被撤销/禁用：进入 immersive 前再次校验凭据仍有效。
          const stillReachable = client ? await refreshCapability() : options.skipHandshake === true;
          if (stopping) return;
          if (!stillReachable) {
            dormantReason = capability.error ?? 'capability_unavailable';
            dormantIncomplete = true;
            server.setState('degraded');
            failureReason = dormantReason;
            return;
          }
          if (epochAtStart !== resumeEpoch || !lifecycle.acceptsWork()) {
            failureReason = 'recovery_failed';
            return;
          }
          // 校验完成后收回 lifecycle gate 为 dormant：admission/status/discovery 在 activate
          // 与 ready commit 前保持 mcp+degraded；prepared 不启动任何 timer/reader。
          lifecycle.beginDrain('recovery_prepare');
          lifecycle.finishDrain();
          if (stopping || epochAtStart !== resumeEpoch || lifecycleMode !== 'mcp') {
            failureReason = 'recovery_failed';
            return;
          }
          const nextDegraded = settlement.degraded
            || modelStatus.degraded
            || lifecycle.lateAmbiguous
            || (!options.skipHandshake && !capability.reachable);
          // 临时文件 + hooks/校验：commit 前真实 discovery 仍是 mcp 基线，慢 publish 期间
          // 外部看到非 ready、HTTP 仍 409、无 staging/outbox 副作用。
          stagedReady = await stageReadyDiscovery(nextDegraded, { create: false });
          if (!stagedReady) {
            if (stopping) return;
            failureReason = 'discovery_mismatch';
            return;
          }
          if (stopping || epochAtStart !== resumeEpoch) {
            failureReason = 'recovery_failed';
            return;
          }
          // activate 期间 admission/status 仍 mcp+degraded、gate dormant；慢注册限时且有界。
          const activated = await settlement.replayer.activate();
          if (!activated) {
            failureReason = 'recovery_activate_failed';
            return;
          }
          if (stopping || epochAtStart !== resumeEpoch) {
            failureReason = 'recovery_failed';
            return;
          }
          // ready 原子提交（rename）成功后才切 admission/lifecycleMode 并对外 ready。
          const committed = await stagedReady.commit();
          stagedReady = null;
          if (!committed) {
            if (stopping) return;
            failureReason = 'discovery_write_failed';
            return;
          }
          if (stopping || epochAtStart !== resumeEpoch) {
            failureReason = 'recovery_failed';
            await rollbackOwnDiscovery().catch(() => false);
            return;
          }
          lifecycleMode = 'immersive';
          lifecycle.resume();
          const idleMode = server.setMode('immersive');
          server.setState(nextDegraded ? 'degraded' : 'ready');
          await idleMode;
          if (stopping || epochAtStart !== resumeEpoch
            || lifecycleMode !== 'immersive' || !lifecycle.acceptsWork()) {
            failureReason = 'recovery_failed';
            await rollbackOwnDiscovery().catch(() => false);
            return;
          }
          recoveryBlockedStartup = false;
          recoveryDiscoveryRolledBack = false;
          dormantReason = null;
          dormantIncomplete = false;
          succeeded = true;
          void diagnostics.append('info', 'runtime_resume', {
            reason: 'outbox_recovery_recovered',
            degraded: nextDegraded,
          }).catch(() => undefined);
        } catch {
          failureReason = 'discovery_write_failed';
        }
      } catch {
        failureReason = 'recovery_failed';
      } finally {
        if (stagedReady) {
          const pendingStage = stagedReady;
          stagedReady = null;
          await pendingStage.abort().catch(() => undefined);
        }
        if (!succeeded && discoveryOwnRollbackSeq > rollbackSeqBefore) {
          recoveryDiscoveryRolledBack = true;
        }
        if (!succeeded && !stopping && attemptedOpen) {
          await closeStartupRecovery(failureReason ?? 'recovery_ready_failed');
        } else if (!succeeded && !stopping && failureReason && !attemptedOpen) {
          server.setState('degraded');
        }
      }
    })();
    const wrapped = attempt.finally(() => {
      if (resumingPromise === wrapped) resumingPromise = null;
    });
    resumingPromise = wrapped;
    await wrapped;
  };
  let heartbeatTask: Promise<void> = Promise.resolve();
  let heartbeatRunning = false;
  let dormantPromise: Promise<boolean> | null = null;
  const startDormant = (reason: string, { force = false }: { force?: boolean } = {}): Promise<boolean> => {
    if (stopping) return Promise.resolve(false);
    if (dormantPromise) return dormantPromise;
    if (!force && lifecycleMode === 'mcp') return Promise.resolve(!dormantIncomplete);
    const running = (async () => {
      resumeEpoch += 1;
      lifecycleMode = 'mcp';
      dormantReason = reason;
      dormantCredentialId = capabilityCredentialId;
      void diagnostics.append('warn', 'runtime_dormant', {
        reason,
        phase: 'draining',
      }).catch(() => undefined);
      // 同步撤销准入；后续 ingest/staging/model/capability 写与 outbox 入队立即 409。
      lifecycle.beginDrain(reason);
      // mcp+degraded 是 draining/incomplete；只有全部收尾后才发布 mcp+stopped。
      dormantIncomplete = true;
      server.setState('degraded');
      // setMode 同步撤销准入，再等待已接受请求；后续请求立即 409。
      const idle = server.setMode('mcp', { timeoutMs: 2000 });
      let clean = await stopSettlementWithoutFlush(2000);
      // 先让已接受的 host 请求结算，再清理模型引擎；否则新启动的引擎可能在停止后复活。
      if (!await idle) clean = false;
      try {
        const inference = await inferenceService.status();
        const install = inference.install;
        if (install && ['downloading', 'verifying', 'installing'].includes(install.state)) {
          await inferenceService.cancelInstall(install.jobId);
        }
        const packId = inference.engine.packId ?? inference.active.packId;
        if (packId && inference.engine.state !== 'stopped') {
          await inferenceService.stopEngine(packId);
        }
      } catch {
        clean = false;
      }
      // 晚到的成功结果不能被当作 clean 收尾：已失效的 capability 成功不是新提交证据。
      if (lifecycle.ambiguous) clean = false;
      dormantIncomplete = !clean;
      lifecycle.finishDrain();
      try {
        const current = await readDiscovery(paths.discoveryPath);
        if (current) {
          if (!ownsDiscovery(current)
            || !await publishDiscovery('mcp', clean ? 'stopped' : 'degraded', server.currentDegraded(), { create: false })) {
            clean = false;
            dormantIncomplete = true;
            server.setState('degraded');
          }
        }
      } catch {
        clean = false;
        dormantIncomplete = true;
      }
      server.setState(clean ? 'stopped' : 'degraded');
      void diagnostics.append(clean ? 'info' : 'warn', 'runtime_dormant', {
        reason,
        phase: clean ? 'stopped' : 'incomplete',
      }).catch(() => undefined);
      return clean;
    })().finally(() => {
      dormantPromise = null;
    });
    dormantPromise = running;
    return running;
  };
  requestDormant = (reason: string): Promise<boolean> => {
    if (stopping) return Promise.resolve(false);
    if (resumingPromise) {
      // 先标记待 drain/epoch 让进行中的 resume 在下一个 await 边界 abort，
      // 绝不能先让 resume publish/start 再 drain。
      resumeEpoch += 1;
      if (lifecycle.currentPhase === 'immersive') {
        lifecycle.beginDrain(reason);
        dormantReason = reason;
        dormantIncomplete = true;
        server.setState('degraded');
      }
      const pending = resumingPromise;
      return pending.then(() => startDormant(reason, { force: true }));
    }
    return startDormant(reason);
  };

  const refreshCapability = async (): Promise<boolean> => {
    if (!client) return false;
    const lastOkAt = capability.lastOkAt;
    try {
      const probe = await probeCapability(client, now);
      Object.assign(capability, probe.capability, {
        lastOkAt: probe.capability.reachable ? probe.capability.lastOkAt : lastOkAt,
      });
      capabilityVersionInfo = probe.versionInfo;
      capabilityDetailQuota = probe.detailQuota;
      warnings = [...probe.warnings];
      return probe.capability.reachable;
    } catch (error) {
      const code = error instanceof SidecarStartupError ? error.code : 'capability_unavailable';
      Object.assign(capability, {
        reachable: false,
        version: capability.version,
        lastOkAt,
        error: code,
      });
      warnings = [code];
      return false;
    }
  };

  const runHeartbeat = async (): Promise<void> => {
    if (stopping) return;
    if (recoveryBlockedStartup) {
      await finishStartupRecovery();
      return;
    }
    if (local.recoveryBlocked) {
      await local.retryBlockedRecovery().catch(() => false);
    }
    modelStatus = await model.status().catch(() => modelStatus);
    const current = await readDiscovery(paths.discoveryPath).catch(() => null);
    if (current && !ownsDiscovery(current)) {
      await requestDormant('discovery_mismatch');
      return;
    }
    // discovery 被 MCP 显式撤销是独立休眠信号；MCP listener 已关闭时同样有效。
    if (!current && lifecycleMode === 'immersive') {
      await requestDormant('discovery_missing');
    }
    const reachable = client ? await refreshCapability() : options.skipHandshake === true;
    if (stopping) return;
    if (reachable) {
      if (lifecycleMode === 'mcp') {
        // 只有完整 drain 结束后才允许恢复；进行中的 drain 不能被旧的正向探测抢先撤销。
        // 恢复还要求新的 capability 凭据代际：同一条仍有效的 token 不能自行把实例唤醒。
        if (dormantPromise
          || lifecycle.currentPhase !== 'dormant'
          || capabilityCredentialId === null
          || capabilityCredentialId === dormantCredentialId) {
          return;
        }
        const nextDegraded = settlement.degraded || modelStatus.degraded || lifecycle.lateAmbiguous;
        const resumeEpochAtStart = resumeEpoch;
        const resumeDrainDeadline = Date.now() + REPLAYER_DRAIN_BUDGET_MS;
        const resume = (async () => {
          let stagedReady: { commit: () => Promise<boolean>; abort: () => Promise<void> } | null = null;
          const abortStaged = async (): Promise<void> => {
            if (!stagedReady) return;
            const pendingStage = stagedReady;
            stagedReady = null;
            await pendingStage.abort().catch(() => undefined);
          };
          try {
            // 先有界等待上一次 stop/drain 收口（共享绝对 deadline）；期间 shutdown/drain
            // 不得被旧 resume 抢先发布 ready 或注册新 reader；超时保持 mcp+dormant+degraded。
            if (!await waitForReplayerAvailable(resumeDrainDeadline)) {
              if (stopping || resumeEpochAtStart !== resumeEpoch || lifecycleMode !== 'mcp') return;
              dormantReason = 'replay_drain_timeout';
              dormantIncomplete = true;
              server.setState('degraded');
              await touchDiscoveryGuarded({
                pid: process.pid,
                startedAt,
                now: now(),
                state: 'degraded',
                mode: 'mcp',
                degraded: true,
                capabilities: discoveryCapabilities('mcp'),
              }).catch(() => false);
              return;
            }
            if (stopping || resumeEpochAtStart !== resumeEpoch || lifecycleMode !== 'mcp') return;
            const preDiscovery = await readDiscovery(paths.discoveryPath).catch(() => null);
            if (preDiscovery && !ownsDiscovery(preDiscovery)) {
              dormantReason = 'discovery_mismatch';
              dormantIncomplete = true;
              lifecycle.beginDrain('resume_failed');
              return;
            }
            if (stopping || resumeEpochAtStart !== resumeEpoch || lifecycleMode !== 'mcp') return;
            // 收口需要 lifecycle gate 短暂 resume，但 lifecycleMode/server admission/discovery
            // 仍保持 mcp；校验完成后收回 gate dormant，直到 activate + ready commit 成功。
            lifecycle.resume();
            // 恢复后先收口 drain 期间保留的 finalize marker，再开放新请求/replay。
            await settlement.ingest.reconcileReplayFinalizations().catch(() => 0);
            if (stopping || resumeEpochAtStart !== resumeEpoch || !lifecycle.acceptsWork()) return;
            lifecycle.beginDrain('resume_prepare');
            lifecycle.finishDrain();
            if (stopping || resumeEpochAtStart !== resumeEpoch || lifecycleMode !== 'mcp') return;
            // prepared 预检：不启动 timer/reader；若 draining/不可 start 回到 mcp+dormant。
            if (settlement.replayer.draining || !settlement.replayer.startable
              || !settlement.replayer.start({ deferRuntime: true })) {
              if (stopping || resumeEpochAtStart !== resumeEpoch) return;
              dormantReason = 'replay_drain_timeout';
              dormantIncomplete = true;
              lifecycleMode = 'mcp';
              lifecycle.beginDrain('resume_failed');
              void server.setMode('mcp', { timeoutMs: 0 });
              server.setState('degraded');
              await startDormant('replay_drain_timeout', { force: true });
              return;
            }
            // 临时文件 + hooks/校验：commit 前真实 discovery 仍为 mcp，慢 publish 期间 HTTP
            // 保持 409、status/discovery 非 ready、无 staging/outbox 副作用。
            stagedReady = await stageReadyDiscovery(nextDegraded, { create: true });
            if (!stagedReady) {
              if (stopping || resumeEpochAtStart !== resumeEpoch) return;
              dormantReason = 'discovery_mismatch';
              dormantIncomplete = true;
              lifecycleMode = 'mcp';
              lifecycle.beginDrain('resume_failed');
              void server.setMode('mcp', { timeoutMs: 0 });
              server.setState('degraded');
              await startDormant('resume_failed', { force: true });
              return;
            }
            if (stopping || resumeEpochAtStart !== resumeEpoch) return;
            // activate 在 admission/status 仍 mcp 且 gate dormant 时完成 reader/timers 激活。
            const activated = await settlement.replayer.activate();
            if (!activated) {
              if (stopping || resumeEpochAtStart !== resumeEpoch) return;
              dormantReason = 'replay_activate_failed';
              dormantIncomplete = true;
              lifecycleMode = 'mcp';
              lifecycle.beginDrain('resume_failed');
              void server.setMode('mcp', { timeoutMs: 0 });
              server.setState('degraded');
              await abortStaged();
              await startDormant('replay_activate_failed', { force: true });
              return;
            }
            if (stopping || resumeEpochAtStart !== resumeEpoch) return;
            // ready 原子提交（rename）成功后才开放 admission/lifecycleMode 并对外 ready。
            const committed = await stagedReady.commit();
            stagedReady = null;
            if (!committed) {
              if (stopping || resumeEpochAtStart !== resumeEpoch) return;
              dormantReason = 'discovery_write_failed';
              dormantIncomplete = true;
              lifecycleMode = 'mcp';
              lifecycle.beginDrain('resume_failed');
              void server.setMode('mcp', { timeoutMs: 0 });
              server.setState('degraded');
              await startDormant('discovery_write_failed', { force: true });
              return;
            }
            if (stopping || resumeEpochAtStart !== resumeEpoch) {
              if (!stopping) await rollbackOwnDiscovery().catch(() => false);
              return;
            }
            dormantReason = null;
            dormantIncomplete = false;
            lifecycleMode = 'immersive';
            lifecycle.resume();
            const idleMode = server.setMode('immersive');
            server.setState(nextDegraded ? 'degraded' : 'ready');
            await idleMode;
            if (stopping || resumeEpochAtStart !== resumeEpoch || lifecycleMode !== 'immersive'
              || !lifecycle.acceptsWork()) {
              if (!stopping && resumeEpochAtStart === resumeEpoch) {
                await rollbackOwnDiscovery().catch(() => false);
              }
              return;
            }
            void diagnostics.append('info', 'runtime_resume', {
              reason: 'capability_recovered',
              degraded: nextDegraded,
            }).catch(() => undefined);
          } catch {
            await abortStaged();
            if (stopping || resumeEpochAtStart !== resumeEpoch) return;
            dormantReason = 'discovery_write_failed';
            dormantIncomplete = true;
            lifecycleMode = 'mcp';
            lifecycle.beginDrain('resume_failed');
            void server.setMode('mcp', { timeoutMs: 0 });
            server.setState('degraded');
            await startDormant('discovery_write_failed', { force: true });
          } finally {
            await abortStaged();
          }
        })();
        const wrapped = resume.finally(() => {
          if (resumingPromise === wrapped) resumingPromise = null;
        });
        resumingPromise = wrapped;
        await wrapped;
        return;
      }
      const touched = await touchDiscoveryGuarded({
        pid: process.pid,
        startedAt,
        now: now(),
        state: 'ready',
        mode: 'immersive',
        degraded: server.currentDegraded(),
        capabilities: discoveryCapabilities('immersive'),
      });
      if (!touched) await requestDormant('discovery_missing');
      return;
    }

    if ((capability.error === 'capability_disabled' || capability.error === 'mode_mismatch')
      && lifecycleMode === 'immersive') {
      await requestDormant(capability.error);
    }
    await touchDiscoveryGuarded({
      pid: process.pid,
      startedAt,
      now: now(),
      state: lifecycleMode === 'immersive' ? 'ready' : server.state,
      mode: lifecycleMode,
      degraded: true,
      capabilities: discoveryCapabilities(lifecycleMode),
    }).catch(() => false);
  };

  const heartbeat = setInterval(() => {
    if (stopping || heartbeatRunning) return;
    heartbeatRunning = true;
    heartbeatTask = runHeartbeat()
      .catch(() => {
        Object.assign(capability, { reachable: false, error: 'heartbeat_failed' });
        dormantIncomplete = true;
      })
      .finally(() => {
        heartbeatRunning = false;
      });
  }, heartbeatMs);
  heartbeat.unref?.();

  let resolveWait: (() => void) | null = null;
  const waitPromise = new Promise<void>((resolve) => {
    resolveWait = resolve;
  });

  let stopPromise: Promise<void> | null = null;
  let parentWatch: ReturnType<typeof setInterval> | null = null;
  const stop = (): Promise<void> => {
    if (!stopPromise) {
      stopPromise = (async () => {
        stopping = true;
        resumeEpoch += 1;
        discoveryEpoch += 1;
        lifecycleMode = 'mcp';
        lifecycle.beginDrain('stopping');
        void diagnostics.append('info', 'runtime_stop', {
          reason: 'operator_stop',
          state: 'stopping',
        }).catch(() => undefined);
        void server.setMode('mcp', { timeoutMs: 0 });
        clearInterval(heartbeat);
        if (parentWatch !== null) clearInterval(parentWatch);
        try {
          await settleWithin(heartbeatTask, 500);
          server.setState('stopping');
          // 每个故障独立隔离；任何 dispose 失败都不能跳过 HTTP/文件清理。
          await stopSettlementWithoutFlush(1500);
          await settleWithin(Promise.resolve().then(() => inferenceService.dispose()), 1500);
          await settleWithin(Promise.resolve().then(() => model.dispose()), 1500);
          await settleWithin(Promise.resolve().then(() => server.close()), 2500);
        } finally {
          await clearDiscovery(paths.discoveryPath, { pid: process.pid, startedAt }).catch(() => false);
          await cleanupStaleReadyDiscoveryTemps(paths.discoveryPath, startedAt).catch(() => undefined);
          await removeHostTokenIfMatches(paths.hostTokenPath, hostToken.token).catch(() => false);
          resolveWait?.();
        }
      })();
    }
    return stopPromise;
  };

  if (options.parentPid !== undefined) {
    const parentPid = options.parentPid;
    const parentCheckMs = Math.max(50, Math.floor(options.parentCheckMs ?? 2000));
    parentWatch = setInterval(() => {
      if (!isProcessAlive(parentPid)) {
        void stop();
      }
    }, parentCheckMs);
    parentWatch.unref?.();
  }

  return {
    pid: process.pid,
    paths,
    config,
    local,
    model,
    inferenceService,
    settlement,
    diagnostics,
    server,
    discovery,
    capability,
    capabilityVersionInfo,
    client,
    url: listened.url,
    healthUrl: listened.healthUrl,
    stop,
    wait: () => waitPromise,
  };
}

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

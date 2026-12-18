// Sidecar 启动公共类型/错误与进程身份辅助。
import { execFileSync } from 'node:child_process';
import { CapabilityClient, type CapabilityVersionInfo } from '../capability-client.js';
import { type SidecarConfig, type SidecarPaths } from '../config.js';
import { DiagnosticLog } from '../diagnostic-log.js';
import { type SidecarDiscovery, type SidecarState } from '../discovery.js';
import { type SidecarInferenceProvider } from '../inference-provider.js';
import { InferenceService } from '../inference/index.js';
import { SidecarLocalLayer } from '../local-layer.js';
import { SidecarServer, type SidecarStatusCapability, type SidecarStatusIdentity } from '../server.js';
import { SettlementRuntime } from '../settlement.js';
import { type StartLockRecord } from '../start-lock.js';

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
  /** Hidden code-level test/embedding dependencies (never config/env/UI). */
  dependencies?: {
    b1ReleaseGate?: boolean;
    releaseGate?: boolean;
    runtimeUnicodeSupported?: boolean;
    runtimeUnicodeVersion?: string;
    [key: string]: unknown;
  };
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

export function isProcessAlive(pid: number): boolean {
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

export const PROCESS_START_TIME = Math.floor(Date.now() - process.uptime() * 1000);

export const PROCESS_START_TOLERANCE_MS = 5_000;

/** 跨进程身份判定：Windows/ps 探测失败返回 null 时保守视为仍活（绝不误删 live 实例临时文件）。 */
export function processStartTimeOfPid(pid: number): number | null {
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

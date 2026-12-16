// Capability 版本/身份/配额探测与刷新。
import { createHash } from 'node:crypto';
import { CapabilityClient, CapabilityClientError, type CapabilityIdentity, type CapabilityVersionInfo } from '../capability-client.js';
import { isCapabilityVersionCompatible } from '../config.js';
import { type SidecarStatusCapability, type SidecarStatusIdentity } from '../server.js';
import { startupFromUnknown } from './errors.js';
import { SidecarStartupError } from './types.js';

export function hostIdForHome(home: string): string {
  return `h_${createHash('sha256').update(home).digest('hex').slice(0, 16)}`;
}

export function isObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export interface CapabilityProbe {
  capability: SidecarStatusCapability;
  versionInfo: CapabilityVersionInfo | null;
  identity: CapabilityIdentity | null;
  detailQuota: { usedBytes: number | null; domainBytes: number | null; cloudBytes: number | null } | null;
  warnings: string[];
  /** 准入就绪：/version 兼容且 /status.idempotency.ready === true（status 不可用=false）。 */
  ready: boolean;
}

const READINESS_WARNING = 'capability_not_ready';
const AUTHORITY_WARNING = 'idempotency_authority_unavailable';

function mergeWarnings(...groups: Array<readonly string[] | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const warning of group ?? []) {
      if (typeof warning !== 'string' || warning.length === 0 || seen.has(warning)) continue;
      seen.add(warning);
      out.push(warning);
    }
  }
  return out;
}

function notReadyProbe(
  versionInfo: CapabilityVersionInfo,
  versionWarnings: readonly string[],
  identity: CapabilityIdentity | null,
  detailQuota: CapabilityProbe['detailQuota'],
  reason: typeof READINESS_WARNING | typeof AUTHORITY_WARNING,
): CapabilityProbe {
  return {
    capability: {
      reachable: false,
      version: versionInfo.capabilityApiVersion,
      lastOkAt: null,
      error: reason,
    },
    versionInfo,
    identity,
    detailQuota,
    warnings: mergeWarnings(versionWarnings, [reason]),
    ready: false,
  };
}

export async function probeCapability(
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
    let status: Awaited<ReturnType<CapabilityClient['getStatus']>> | null = null;
    try {
      status = await client.getStatus({
        actor: JSON.stringify({ type: 'user' }),
        includeCounts: 'true',
      });
    } catch (error) {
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
      }
      // /status 不可用（网络/超时/503/畸形响应等）不能满足准入：交由 startSidecar
      // 保持 mcp+dormant+degraded 并经 heartbeat 重试，绝不把未就绪当普通 reachable。
      return notReadyProbe(
        version.data,
        version.warnings,
        null,
        null,
        AUTHORITY_WARNING,
      );
    }
    if (!status) {
      return notReadyProbe(version.data, version.warnings, null, null, AUTHORITY_WARNING);
    }
    const statusData = isObject(status.data) ? status.data : {};
    identity = isObject(statusData.identity) ? statusData.identity as CapabilityIdentity : null;
    const quota = isObject(statusData.detailQuota) ? statusData.detailQuota : {};
    const counts = isObject(statusData.counts) ? statusData.counts : {};
    detailQuota = {
      usedBytes: typeof counts.detailBytes === 'number' ? counts.detailBytes : null,
      domainBytes: typeof quota.domainBytes === 'number' ? quota.domainBytes : null,
      cloudBytes: typeof quota.cloudBytes === 'number' ? quota.cloudBytes : null,
    };
    const idempotency = isObject(statusData.idempotency) ? statusData.idempotency : null;
    if (idempotency?.ready !== true) {
      return notReadyProbe(
        version.data,
        version.warnings,
        identity,
        detailQuota,
        READINESS_WARNING,
      );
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
      warnings: mergeWarnings(version.warnings),
      ready: true,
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
      // 网络/暂时不可用：不作为准入就绪；startSidecar 保持 mcp+dormant+degraded 并重试。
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
        warnings: mergeWarnings([error.code], [READINESS_WARNING]),
        ready: false,
      };
    }
    throw startupFromUnknown(error);
  }
}

export function mergeIdentity(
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

export type CapabilityRefreshResult =
  | { probed: true; reachable: boolean; probe: CapabilityProbe }
  | { probed: false; reachable: false; errorCode: string | null };

/** 重新探测 capability 并更新状态；未就绪/失败返回不可准入（mcp+dormant+degraded 由调用方处理）。 */
export async function refreshCapability(
  client: CapabilityClient | null,
  now: () => number,
  capability: SidecarStatusCapability,
): Promise<CapabilityRefreshResult> {
  if (!client) return { probed: false, reachable: false, errorCode: null };
  const lastOkAt = capability.lastOkAt;
  try {
    const probe = await probeCapability(client, now);
    Object.assign(capability, probe.capability, {
      lastOkAt: probe.capability.reachable ? probe.capability.lastOkAt : lastOkAt,
    });
    return { probed: true, reachable: probe.ready && probe.capability.reachable, probe };
  } catch (error) {
    const code = error instanceof SidecarStartupError ? error.code : 'capability_unavailable';
    Object.assign(capability, {
      reachable: false,
      version: capability.version,
      lastOkAt,
      error: code,
    });
    return { probed: false, reachable: false, errorCode: code };
  }
}

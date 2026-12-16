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

/** 重新探测 capability 并更新状态；失败保持 fail-open degraded 语义。 */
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
    return { probed: true, reachable: probe.capability.reachable, probe };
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

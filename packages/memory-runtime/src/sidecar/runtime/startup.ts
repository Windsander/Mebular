// Sidecar 启动编排：配置/本地 init/结算 init/server listen/初始 discovery/staged ready。
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ModelStore } from '../../inference/store.js';
import { CapabilityClient, type CapabilityIdentity, type CapabilityVersionInfo } from '../capability-client.js';
import { SIDECAR_API_VERSION, SIDECAR_CAPABILITY_API_VERSION, SIDECAR_MAX_MCP_VERSION, SIDECAR_MIN_MCP_VERSION, SIDECAR_RUNTIME_VERSION, type SidecarConfig, type SidecarPaths, loadSidecarConfig, resolveCapabilityBaseUrl, resolveSidecarPaths } from '../config.js';
import { DiagnosticLog } from '../diagnostic-log.js';
import { type SidecarDiscovery, type SidecarMode, type SidecarState, buildDiscovery, clearDiscovery, readDiscovery, writeDiscovery } from '../discovery.js';
import { isDiagnosticShadowEnabled } from '../effective.js';
import { type InferenceStatus, createSidecarInferenceProvider } from '../inference-provider.js';
import { EngineInstaller, InferenceService, LlamaCppInferenceEngine } from '../inference/index.js';
import { LifecycleGate } from '../lifecycle-gate.js';
import { SidecarLocalLayer, type SidecarLocalLayerOptions } from '../local-layer.js';
import { SidecarServer, type SidecarStatusCapability, type SidecarStatusSnapshot } from '../server.js';
import { readProvenanceAttestationSecretFile, resolveProvenanceAttestationSecretPath } from '../provenance-attestation.js';
import { createLexiconRuntimeLifecycle } from '../evidence/lexicon/pack-registry-loader.js';
import { SettlementRuntime } from '../settlement.js';
import { ensureHostToken, readCapabilityToken, refreshCapabilityToken, removeHostTokenIfMatches } from '../token.js';
import { ADMISSION_BLOCK_ERROR_CODES, type CapabilityProbe, isAdmissionBlockErrorCode, mergeIdentity, probeCapability, refreshCapability as refreshCapabilityProbe } from './capability-probe.js';
import { cleanupStaleReadyDiscoveryTemps, createDiscoveryController } from './discovery.js';
import { startupFromUnknown } from './errors.js';
import { type SidecarHandle, SidecarStartupError, type StartSidecarOptions, isProcessAlive } from './types.js';

const READINESS_DORMANT_REASONS = new Set<string>(ADMISSION_BLOCK_ERROR_CODES);

/**
 * 仅显式 AB 准入/authority 未就绪码阻塞 admission；generic capability 不可达
 * （capability_unavailable/network_error/timeout 等）返回 null，保持离线 fail-open degraded。
 */
function readinessBlockReason(capability: SidecarStatusCapability): string | null {
  return isAdmissionBlockErrorCode(capability.error) ? capability.error : null;
}

export async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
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

/** 启动 sidecar 进程主体；外层 wrapper 负责 start.lock 的获取/释放。 */
export async function startSidecarProcess(options: StartSidecarOptions = {}): Promise<SidecarHandle> {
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

  // Unified Lexicon U2 control-plane lifecycle: validate registry/packs, compile HashArena/StringArena indexes
  // under the 32 MiB ByteAccountant budget, filter activeGray by injected clock + GC, and release on stop.
  // Default path with no local lexicon files is byte-equivalent to the U1/N1 seed canonical singleton.
  const lexiconRuntime = createLexiconRuntimeLifecycle({
    dataDir: join(paths.dataDir, 'lexicon'),
    now: () => now(),
  });
  try {
    lexiconRuntime.load();
  } catch {
    lexiconRuntime.rollbackToSeed();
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
  let effectiveDependencies = options.dependencies;
  let provenanceSecretUnavailable = false;
  // Hidden gate aliases (b1ReleaseGate / releaseGate) must behave identically
  // in capability-client, sidecar resolver and startup secret preflight.
  const gateRequested = effectiveDependencies?.b1ReleaseGate === true
    || effectiveDependencies?.releaseGate === true;
  if (gateRequested) {
    const secretCheck = await readProvenanceAttestationSecretFile(
      resolveProvenanceAttestationSecretPath(paths.dataDir),
    );
    if (!secretCheck.ok) {
      // Never downgrade to legacy gate=false (which would run legacy
      // auto-supersede); keep B1 gate requested and mark provenance
      // unavailable so ingest fails closed / waits.
      effectiveDependencies = {
        ...(effectiveDependencies ?? {}),
        b1ProvenanceSecretUnavailable: true,
      };
      provenanceSecretUnavailable = true;
    }
  }
  // 正常启动与 recovery/resume 统一：staged ready→activate→commit 前保持 mcp+dormant。
  let lifecycleMode: SidecarMode = 'mcp';
  let recoveryBlockedStartup = local.recoveryBlocked;
  const recoveryBlockWarning = (): string => {
    const reason = (local.outbox as unknown as { recoveryBlockedReason?: string }).recoveryBlockedReason;
    if (reason === 'maintenance_active' || reason === 'reconcile_hold'
      || reason === 'terminal_archive_full') {
      return reason;
    }
    if (reason === 'reintent_pending' || reason === 'outbox_reintent_pending') {
      return 'outbox_reintent_pending';
    }
    return 'outbox_recovery_blocked';
  };
  lifecycle.beginDrain(local.recoveryBlocked ? recoveryBlockWarning() : 'startup');
  lifecycle.finishDrain();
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
        dataDir: paths.dataDir,
        ...(effectiveDependencies ? { dependencies: effectiveDependencies } : {}),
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
    const admissionBlockReason = probe.admissionBlockReason ?? readinessBlockReason(capability);
    if (admissionBlockReason !== null) {
      // 仅显式 AB 准入阻断（/status.idempotency.ready !== true 或 authority/barrier 未就绪）：
      // 以 mcp+dormant+degraded 启动，不 stage ready / 不 activate / 不注册 reader / 不 replay。
      // generic capability 不可达不设置 recoveryBlockedStartup，继续 normal staged-ready degraded。
      recoveryBlockedStartup = true;
      dormantReason = admissionBlockReason;
      lifecycleMode = 'mcp';
      lifecycle.beginDrain(admissionBlockReason);
      lifecycle.finishDrain();
    }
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

  if (provenanceSecretUnavailable && !warnings.includes('provenance_attestation_secret_unavailable')) {
    warnings.push('provenance_attestation_secret_unavailable');
  }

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
      autoStartReplayer: false,
      deletionDataDir: paths.dataDir,
      ...(options.restartReason ? { restartReason: options.restartReason } : {}),
      ...(effectiveDependencies ? { dependencies: effectiveDependencies } : {}),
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
    if (local.recoveryBlocked) {
      const warning = recoveryBlockWarning();
      if (!mergedWarnings.includes(warning)) mergedWarnings.push(warning);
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

  // 所有路径在 staged ready commit 成功前保持 mcp+dormant+degraded。
  await server.setMode('mcp', { timeoutMs: 0 });
  server.setState('degraded');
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
  // 上一个实例被 SIGKILL/启动窗口强杀时可能留下 dead-pid discovery；新实例已持有 start.lock，
  // 必须清理该 stale discovery，否则 staged ready 的 ownsDiscovery 检查会把自身永久卡在 mismatch。
  const staleDiscovery = await readDiscovery(paths.discoveryPath).catch(() => null);
  if (staleDiscovery && !isProcessAlive(staleDiscovery.pid)) {
    await clearDiscovery(paths.discoveryPath, {
      pid: staleDiscovery.pid,
      startedAt: staleDiscovery.startedAt,
    }).catch(() => false);
  }
  // 正常启动不直接发布 immersive:ready：仅保留内存 mcp/degraded 基线，ready 在 §1.5 阶段 C
  // stageReadyDiscovery→activate→commit 成功后原子 rename 发布；阻断/未就绪路径直接写 mcp/degraded 基线。
  const discovery: SidecarDiscovery = makeDiscovery('mcp', 'degraded', true);
  if (recoveryBlockedStartup) {
    try {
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
  }

  let discoveryEpoch = 0;
  let discoveryOwnRollbackSeq = 0;
  const {
    ownsDiscovery,
    rollbackOwnDiscovery,
    publishDiscovery,
    stageReadyDiscovery,
    touchDiscoveryGuarded,
  } = createDiscoveryController({
    discoveryPath: paths.discoveryPath,
    startedAt,
    ...(options.discoveryFault ? { discoveryFault: options.discoveryFault } : {}),
    discovery,
    isStopping: () => stopping,
    getEpoch: () => discoveryEpoch,
    onOwnRollback: () => { discoveryOwnRollbackSeq += 1; },
    makeDiscovery,
  });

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
          dormantReason = readinessBlockReason(capability) ?? capability.error ?? 'capability_unavailable';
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
            dormantReason = readinessBlockReason(capability) ?? capability.error ?? 'capability_unavailable';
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
          // admission 成功开放（mode=immersive）时 server.state 固定 ready；degraded 仅通过独立 flag/status/discovery 表达。
          server.setState('ready');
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
      // 准入就绪失败必须显式保持 mcp+dormant+degraded（不发布 clean stopped）。
      if (READINESS_DORMANT_REASONS.has(reason)) clean = false;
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
    const result = await refreshCapabilityProbe(client, now, capability);
    if (result.probed) {
      capabilityVersionInfo = result.probe.versionInfo;
      capabilityDetailQuota = result.probe.detailQuota;
      warnings = [...result.probe.warnings];
    } else if (result.errorCode !== null) {
      warnings = [result.errorCode];
    }
    return result.reachable;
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
        const readinessDormant = dormantReason !== null && READINESS_DORMANT_REASONS.has(dormantReason);
        if (dormantPromise
          || lifecycle.currentPhase !== 'dormant'
          || capabilityCredentialId === null
          || (!readinessDormant && capabilityCredentialId === dormantCredentialId)) {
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
            // admission 成功开放（mode=immersive）时 server.state 固定 ready；degraded 仅通过独立 flag/status/discovery 表达。
            server.setState('ready');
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

    const readinessReason = readinessBlockReason(capability);
    if (readinessReason && lifecycleMode === 'immersive') {
      await requestDormant(readinessReason);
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


  /**
   * §1.5 阶段 C 正常启动统一序列：
   * start({deferRuntime}) -> stageReadyDiscovery(temp+hooks) -> replayer.activate() ->
   * stagedReady.commit() 原子 rename -> lifecycleMode=immersive/lifecycle.resume/server immersive。
   * 任意步骤失败保持 mcp+dormant+degraded、停止 replayer/清理 reader，交 heartbeat 走恢复重试。
   */
  const startNormalStagedReady = async (): Promise<void> => {
    if (recoveryBlockedStartup || stopping) return;
    const nextDegraded = settlement.degraded
      || modelStatus.degraded
      || lifecycle.lateAmbiguous
      || (!options.skipHandshake && !capability.reachable);
    let stagedReady: { commit: () => Promise<boolean>; abort: () => Promise<void> } | null = null;
    let failureReason = 'startup_ready_failed';
    try {
      if (!settlement.replayer.start({ deferRuntime: true })) {
        failureReason = 'startup_replayer_unavailable';
        throw new Error(failureReason);
      }
      stagedReady = await stageReadyDiscovery(nextDegraded, { create: true });
      if (!stagedReady) {
        failureReason = 'discovery_mismatch';
        throw new Error(failureReason);
      }
      // activate 期间 admission/status 仍 mcp+degraded、lifecycle gate dormant。
      const activated = await settlement.replayer.activate();
      if (!activated) {
        failureReason = 'startup_activate_failed';
        throw new Error(failureReason);
      }
      const committed = await stagedReady.commit();
      stagedReady = null;
      if (!committed) {
        failureReason = 'discovery_write_failed';
        throw new Error(failureReason);
      }
      lifecycleMode = 'immersive';
      lifecycle.resume();
      const idleMode = server.setMode('immersive');
      // admission 成功开放（mode=immersive）时 server.state 固定 ready；degraded 仅通过独立 flag/status/discovery 表达。
      server.setState('ready');
      await idleMode;
      dormantReason = null;
      dormantIncomplete = false;
    } catch {
      if (stagedReady) {
        await stagedReady.abort().catch(() => undefined);
        stagedReady = null;
      }
      if (stopping) return;
      await closeStartupRecovery(failureReason);
      // 让 heartbeat 通过既有 finishStartupRecovery 重试；优先保留/恢复 owned mcp 基线 discovery。
      recoveryBlockedStartup = true;
      const current = await readDiscovery(paths.discoveryPath).catch(() => null);
      if (!current) {
        try {
          const baseline = makeDiscovery('mcp', 'degraded', true);
          await writeDiscovery(paths.discoveryPath, baseline);
          Object.assign(discovery, baseline);
        } catch {
          // 基线写入失败保留 mcp+dormant+degraded，由 heartbeat/下一次启动重试。
        }
      }
    }
  };

  await startNormalStagedReady();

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
          await settleWithin(Promise.resolve().then(() => { lexiconRuntime.dispose(); }), 500);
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

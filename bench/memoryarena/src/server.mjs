// MemoryArena-compatible HTTP surface over a real Mebular runtime child.

import { createServer } from 'node:http';

import { ArtifactRecorder } from './artifacts.mjs';
import {
  AdapterError,
  invalidRequest,
  listenError,
  memorySystemMismatch,
  unsupportedMemorySystem,
  userNotInitialized,
} from './errors.mjs';
import {
  buildEpisodeWrite,
  buildQuery,
  buildSearch,
  formatWrappedPrompt,
  mergeMemories,
  searchTerms,
  userNamespace,
} from './mapping.mjs';
import { MebularRuntime } from './runtime.mjs';
import {
  assertRuntimeEntryWithinInstallDir,
  resolveReleaseTarget,
} from './release-target.mjs';

function jsonResponse(res, statusCode, body) {
  const payload = `${JSON.stringify(body)}\n`;
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function requestId(req, sequence) {
  const header = req.headers['x-request-id'];
  if (typeof header === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(header)) return header;
  return `ma-${sequence}-${Date.now().toString(36)}`;
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(new AdapterError(413, 'request_too_large', 'Request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (bytes === 0) {
        reject(invalidRequest('Request body must be a JSON object'));
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reject(invalidRequest('Request body must be valid JSON'));
        return;
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(invalidRequest('Request body must be a JSON object'));
        return;
      }
      resolve(parsed);
    });
    req.on('error', (error) => reject(invalidRequest(String(error?.message ?? error))));
  });
}

function requireString(body, field) {
  const value = body[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw invalidRequest(`${field} must be a non-empty string`);
  }
  return value;
}

function statusSummary(status) {
  if (!status || typeof status !== 'object') return null;
  return {
    deviceId: typeof status.deviceId === 'string' ? status.deviceId : null,
    running: status.running === true,
    semantic: status.semantic === true,
    nodeCount: typeof status.nodeCount === 'number' ? status.nodeCount : null,
    pendingEventCount: typeof status.pendingEventCount === 'number' ? status.pendingEventCount : null,
  };
}

const OPENAPI = {
  openapi: '3.1.0',
  info: { title: 'Mebular MemoryArena adapter', version: '0.1.0' },
  paths: {
    '/health': { get: { responses: { 200: { description: 'Adapter and runtime health' } } } },
    '/memory/initialize': { post: { responses: { 200: { description: 'Initialize a user' } } } },
    '/memory/add': { post: { responses: { 200: { description: 'Add a memory chunk' } } } },
    '/memory/wrap_user_prompt': { post: { responses: { 200: { description: 'Wrap a user prompt' } } } },
  },
};

export async function createMemoryArenaAdapter({
  config,
  env = process.env,
  logger = console,
  releaseTarget = undefined,
} = {}) {
  const artifacts = new ArtifactRecorder(config.artifactDir);
  await artifacts.init();

  const release = releaseTarget ?? await resolveReleaseTarget({
    version: config.releaseVersion,
    cacheRoot: config.releaseCache ?? null,
  });
  const runtimeEntry = config.runtimeEntry
    ? await assertRuntimeEntryWithinInstallDir(config.runtimeEntry, release.installDir)
    : await assertRuntimeEntryWithinInstallDir(release.runtimeEntry, release.installDir);

  const runtime = new MebularRuntime({
    config,
    env,
    releaseTarget: release,
    runtimeEntry,
    onStderr: (line) => logger.error(`[mebular-runtime] ${line}`),
  });
  const runtimeInfo = await runtime.start();
  await artifacts.writeJson('runtime-startup.json', {
    runId: config.runId,
    transport: 'installed mebular mcp (stdio)',
    release: {
      version: release.version,
      packages: release.packages,
      lockfileHash: release.lockfileHash,
      installDir: '<release-install>',
      cached: release.cached === true,
    },
    runtime: {
      pid: runtimeInfo.pid,
      serverInfo: runtimeInfo.serverInfo,
      protocolVersion: runtimeInfo.protocolVersion,
      status: statusSummary(runtimeInfo.status),
    },
    isolation: {
      networkEnabled: false,
      syncAutoSync: false,
      semanticEnabled: false,
      storage: 'per-run runtime home',
    },
  });

  const users = new Map();
  let sequence = 0;

  const server = createServer(async (req, res) => {
    const startedAt = Date.now();
    const id = requestId(req, ++sequence);
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    let requestBody = null;
    let responseBody = null;
    let statusCode = 200;
    let calls = [];

    try {
      if (method === 'GET' && url.pathname === '/health') {
        let health = runtime.health();
        let healthError = null;
        if (health.alive && health.initialized) {
          try {
            const statusCall = await runtime.callTool('memory_status', {}, { timeoutMs: 2_000 });
            calls = [statusCall.call];
            runtime.startupStatus = statusCall.data;
            health = runtime.health();
          } catch (error) {
            healthError = { code: error?.code ?? 'runtime_error', message: String(error?.message ?? error) };
            if (error?.call) calls = [error.call];
          }
        }
        const ok = health.alive && health.initialized && healthError === null;
        responseBody = {
          status: ok ? 'ok' : 'degraded',
          ok,
          service: 'mebular-memoryarena-adapter',
          version: '0.1.0',
          run_id: config.runId,
          runtime: {
            alive: health.alive,
            initialized: health.initialized,
            pid: health.pid,
            server: health.serverInfo,
            protocol_version: health.protocolVersion,
            status: statusSummary(health.status),
            ...(healthError ? { error: healthError } : {}),
          },
          isolation: {
            run_storage: true,
            namespace_prefix: `memoryarena:${config.runId}:`,
            network_enabled: false,
            sync_auto_sync: false,
            semantic_enabled: false,
          },
        };
        statusCode = responseBody.ok ? 200 : 503;
      } else if (method === 'GET' && url.pathname === '/version') {
        responseBody = { status: 'ok', service: 'mebular-memoryarena-adapter', version: '0.1.0' };
      } else if (method === 'GET' && url.pathname === '/openapi.json') {
        responseBody = OPENAPI;
      } else if (method === 'POST' && url.pathname === '/memory/initialize') {
        requestBody = await readJsonBody(req, config.maxBodyBytes);
        const userId = requireString(requestBody, 'user_id');
        const systemName = requireString(requestBody, 'memory_system_name');
        if (!config.supportedSystems.has(systemName)) throw unsupportedMemorySystem(systemName);

        const existing = users.get(userId);
        if (existing && existing.systemName !== systemName) throw memorySystemMismatch();

        const statusCall = await runtime.callTool('memory_status', {});
        calls = [statusCall.call];
        if (!existing) {
          users.set(userId, {
            systemName,
            namespace: userNamespace(config.runId, userId),
            initializedAt: Date.now(),
          });
        }
        responseBody = { status: 'ok', user_id: userId, memory_system_name: systemName };
      } else if (method === 'POST' && url.pathname === '/memory/add') {
        requestBody = await readJsonBody(req, config.maxBodyBytes);
        const userId = requireString(requestBody, 'user_id');
        const systemName = requireString(requestBody, 'memory_system_name');
        if (typeof requestBody.chunk !== 'string') throw invalidRequest('chunk must be a string');
        const user = users.get(userId);
        if (!user) throw userNotInitialized();
        if (user.systemName !== systemName) throw memorySystemMismatch();

        if (requestBody.chunk.trim().length === 0) {
          responseBody = {
            status: 'ok',
            user_id: userId,
            response: { stored: 0, record_ids: [], skipped: 'empty_chunk' },
          };
        } else {
          const write = await runtime.callTool(
            'memory_write',
            buildEpisodeWrite({ chunk: requestBody.chunk, namespace: user.namespace }),
          );
          calls = [write.call];
          const stored = Array.isArray(write.data?.stored) ? write.data.stored : [];
          if (stored.length !== 1 || typeof stored[0]?.id !== 'string') {
            throw new AdapterError(500, 'runtime_error', 'Mebular runtime did not return one stored record');
          }
          responseBody = {
            status: 'ok',
            user_id: userId,
            response: {
              stored: stored.length,
              record_ids: stored.map((entry) => entry.id),
            },
          };
        }
      } else if (method === 'POST' && url.pathname === '/memory/wrap_user_prompt') {
        requestBody = await readJsonBody(req, config.maxBodyBytes);
        const userId = requireString(requestBody, 'user_id');
        const systemName = requireString(requestBody, 'memory_system_name');
        if (typeof requestBody.question !== 'string') throw invalidRequest('question must be a string');
        const user = users.get(userId);
        if (!user) throw userNotInitialized();
        if (user.systemName !== systemName) throw memorySystemMismatch();

        const question = requestBody.question;
        const memories = [];
        if (question.trim().length > 0) {
          const queryCall = await runtime.callTool(
            'memory_query',
            buildQuery(question, user.namespace, config.maxMemories * 2),
          );
          calls.push(queryCall.call);
          memories.push(...(Array.isArray(queryCall.data?.memories) ? queryCall.data.memories : []));

          if (memories.length === 0) {
            for (const term of searchTerms(question, config.maxSearchTerms)) {
              const searchCall = await runtime.callTool(
                'memory_search',
                buildSearch(term, user.namespace, config.maxMemories),
              );
              calls.push(searchCall.call);
              memories.push(...(Array.isArray(searchCall.data?.memories) ? searchCall.data.memories : []));
              if (memories.length >= config.maxMemories) break;
            }
          }
        }

        responseBody = {
          status: 'ok',
          user_id: userId,
          prompt: formatWrappedPrompt(
            question,
            mergeMemories(memories).slice(0, config.maxMemories),
            config.maxPromptChars,
          ),
        };
      } else if (['/health', '/version', '/openapi.json', '/memory/initialize', '/memory/add', '/memory/wrap_user_prompt'].includes(url.pathname)) {
        throw new AdapterError(405, 'method_not_allowed', 'Method not allowed');
      } else {
        throw new AdapterError(404, 'not_found', 'Not found');
      }
    } catch (error) {
      if (error instanceof AdapterError) {
        statusCode = error.statusCode;
        responseBody = {
          status: 'error',
          code: error.code,
          message: error.message,
        };
        if (error.details !== undefined) responseBody.details = error.details;
      } else {
        statusCode = 500;
        responseBody = {
          status: 'error',
          code: 'internal_error',
          message: String(error?.message ?? error),
        };
      }
      if (error?.call) calls.push(error.call);
    }

    jsonResponse(res, statusCode, responseBody);
    if (config.logRequests) {
      await artifacts.record({
        request_id: id,
        method,
        path: url.pathname,
        request: requestBody,
        response: { status: statusCode, body: responseBody },
        runtime_calls: calls,
        duration_ms: Date.now() - startedAt,
      }).catch((error) => logger.error(`[artifact] ${error?.message ?? error}`));
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(listenError(String(error?.message ?? error)));
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(config.port, config.host);
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : config.port;
  const url = `http://${config.host}:${port}`;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    }).catch(() => undefined);
    await runtime.close().catch(() => undefined);
  };

  return {
    runId: config.runId,
    runDir: config.runDir,
    artifactDir: config.artifactDir,
    host: config.host,
    port,
    url,
    server,
    runtime,
    release: {
      version: release.version,
      packages: release.packages,
      lockfileHash: release.lockfileHash,
    },
    close,
  };
}

export function isRuntimeUnavailable(error) {
  return error instanceof AdapterError && error.code === 'runtime_unavailable';
}

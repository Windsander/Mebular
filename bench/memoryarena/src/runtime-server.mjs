// Benchmark-only MemoryArena HTTP surface over the real immersive runtime.
//
// This is the three-endpoint contract from the official MemoryArena
// `memory/server.py`, but initialize/add/wrap are backed by:
//
//   initialize -> verify `/health` on the real immersive sidecar and register
//                 a run-scoped agent/thread/domain;
//   add        -> POST /memory-runtime/v1/ingest (heuristic extractor);
//   wrap       -> POST /memory-runtime/v1/context, then wrap the returned
//                 blocks in `<memory_context>` via the benchmark-only mapping.
//
// It never imports @mebular/core and never changes a product prompt or config.
// The existing MCP-stdio adapter (`src/server.mjs`) remains the baseline.

import { createServer } from 'node:http';

import { ArtifactRecorder } from './artifacts.mjs';
import {
  AdapterError,
  invalidRequest,
  listenError,
  memorySystemMismatch,
  runtimeTimeout,
  runtimeUnavailable,
  unsupportedMemorySystem,
  userNotInitialized,
} from './errors.mjs';
import { userNamespace } from './mapping.mjs';
import {
  startImmersiveRuntime,
  threadIdFor,
  domainForThread,
} from './runtime-bridge.mjs';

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

function bridgeError(error) {
  if (error instanceof AdapterError) return error;
  const name = String(error?.name ?? '');
  const code = String(error?.code ?? '');
  if (name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return runtimeTimeout();
  }
  const message = String(error?.message ?? error);
  if (/fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|ENOTFOUND/i.test(message)) {
    return runtimeUnavailable();
  }
  return new AdapterError(500, 'runtime_error', message);
}

const OPENAPI = {
  openapi: '3.1.0',
  info: { title: 'Mebular MemoryArena immersive runtime adapter', version: '0.1.0' },
  paths: {
    '/health': { get: { responses: { 200: { description: 'Adapter and immersive runtime health' } } } },
    '/memory/initialize': { post: { responses: { 200: { description: 'Initialize a user' } } } },
    '/memory/add': { post: { responses: { 200: { description: 'Ingest a memory chunk' } } } },
    '/memory/wrap_user_prompt': { post: { responses: { 200: { description: 'Wrap a user prompt' } } } },
  },
};

function runtimeSummary(runtime) {
  return {
    transport: 'installed mebular serve -> installed memory-runtime sidecar HTTP',
    release: {
      version: runtime.release.version,
      packages: runtime.release.packages,
      lockfileHash: runtime.release.lockfileHash,
    },
    serve: runtime.serve,
    sidecar: runtime.sidecar,
  };
}

export async function createMemoryArenaRuntimeAdapter({
  config,
  env = process.env,
  logger = console,
  releaseTarget = undefined,
} = {}) {
  const artifacts = new ArtifactRecorder(config.artifactDir);
  await artifacts.init();

  const runtime = await startImmersiveRuntime({
    root: config.runDir,
    runId: config.runId,
    env,
    startupTimeoutMs: config.runtimeTimeoutMs,
    candidateMode: config.candidateMode ?? 'none',
    releaseTarget,
    releaseVersion: config.releaseVersion,
    releaseCache: config.releaseCache ?? null,
    runtimeEntry: config.runtimeEntry,
  });
  const startupHealth = await runtime.health();
  await artifacts.writeJson('runtime-startup.json', {
    runId: config.runId,
    transport: 'installed mebular serve -> installed real memory-runtime sidecar',
    candidateMode: runtime.candidateMode,
    release: {
      version: runtime.release.version,
      packages: runtime.release.packages,
      lockfileHash: runtime.release.lockfileHash,
      installDir: '<release-install>',
      cached: runtime.release.cached,
    },
    serve: runtime.serve,
    sidecar: runtime.sidecar,
    health: {
      status: startupHealth.status,
      ok: startupHealth.body?.ok ?? null,
      ready: startupHealth.body?.ready ?? null,
      mode: startupHealth.body?.mode ?? null,
    },
    isolation: {
      home: '<temp-home>',
      networkEnabled: false,
      syncAutoSync: false,
      semanticEnabled: false,
      extractor: runtime.candidateMode === 'episode' ? 'host' : 'heuristic',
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
    let bridgeCalls = [];

    try {
      if (method === 'GET' && url.pathname === '/health') {
        const health = await runtime.health();
        const status = await runtime.status();
        const ok = health.status === 200
          && health.body?.ok === true
          && health.body?.ready === true;
        bridgeCalls = [
          { transport: 'http', path: '/health', status: health.status, ok: health.body?.ok === true },
          { transport: 'http', path: '/status', status: status.status, ok: status.body?.ok === true },
        ];
        responseBody = {
          status: ok ? 'ok' : 'degraded',
          ok,
          service: 'mebular-memoryarena-runtime-adapter',
          version: '0.1.0',
          run_id: config.runId,
          runtime: {
            ...runtimeSummary(runtime),
            health: health.body,
            status: status.data,
          },
          isolation: {
            run_storage: true,
            namespace_prefix: `memoryarena:${config.runId}:`,
            per_user_thread: true,
            network_enabled: false,
            sync_auto_sync: false,
            semantic_enabled: false,
            extractor: runtime.candidateMode === 'episode' ? 'host' : 'heuristic',
            candidate_mode: runtime.candidateMode,
          },
        };
        statusCode = ok ? 200 : 503;
      } else if (method === 'GET' && url.pathname === '/version') {
        responseBody = {
          status: 'ok',
          service: 'mebular-memoryarena-runtime-adapter',
          version: '0.1.0',
          transport: 'immersive-runtime',
        };
      } else if (method === 'GET' && url.pathname === '/openapi.json') {
        responseBody = OPENAPI;
      } else if (method === 'POST' && url.pathname === '/memory/initialize') {
        requestBody = await readJsonBody(req, config.maxBodyBytes);
        const userId = requireString(requestBody, 'user_id');
        const systemName = requireString(requestBody, 'memory_system_name');
        if (!config.supportedSystems.has(systemName)) throw unsupportedMemorySystem(systemName);

        const existing = users.get(userId);
        if (existing && existing.systemName !== systemName) throw memorySystemMismatch();

        const health = await runtime.health();
        bridgeCalls = [{
          transport: 'http',
          path: '/health',
          status: health.status,
          ok: health.body?.ok === true,
        }];
        if (health.status !== 200 || health.body?.ready !== true) {
          throw runtimeUnavailable();
        }
        const threadId = threadIdFor(config.runId, userId);
        if (!existing) {
          users.set(userId, {
            systemName,
            namespace: userNamespace(config.runId, userId),
            threadId,
            domain: domainForThread(threadId),
            initializedAt: Date.now(),
          });
        }
        responseBody = {
          status: 'ok',
          user_id: userId,
          memory_system_name: systemName,
          transport: 'immersive-runtime',
          thread_id: threadId,
          domain: domainForThread(threadId),
        };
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
            response: { stored: 0, record_ids: [], detail_ids: [], skipped: 'empty_chunk' },
          };
        } else {
          const ingest = await runtime.ingest({ userId, chunk: requestBody.chunk });
          bridgeCalls = [{
            transport: 'http',
            path: '/ingest',
            status: ingest.status,
            ok: ingest.ok,
            accepted: ingest.data?.accepted ?? null,
          }];
          if (ingest.status !== 200 && ingest.status !== 202) {
            throw new AdapterError(
              502,
              'runtime_error',
              ingest.body?.error?.message ?? 'Immersive runtime rejected ingest',
            );
          }
          const records = Array.isArray(ingest.data?.records) ? ingest.data.records : [];
          responseBody = {
            status: 'ok',
            user_id: userId,
            response: {
              stored: records.length,
              record_ids: records.map((entry) => entry.id).filter((entry) => typeof entry === 'string'),
              detail_ids: Array.isArray(ingest.data?.detailIds) ? ingest.data.detailIds : [],
              queued: ingest.data?.queued === true,
              duplicate: ingest.data?.duplicate === true,
              degraded: ingest.data?.degraded === true,
              extraction: ingest.data?.extraction ?? null,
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

        const wrapped = await runtime.wrapUserPrompt({
          userId,
          question: requestBody.question,
          maxChars: config.maxPromptChars,
        });
        bridgeCalls = [{
          transport: 'http',
          path: '/context',
          status: wrapped.status,
          ok: wrapped.ok,
          blocks: Array.isArray(wrapped.blocks) ? wrapped.blocks.length : 0,
        }];
        if (wrapped.status !== 200) {
          throw new AdapterError(
            502,
            'runtime_error',
            wrapped.body?.error?.message ?? 'Immersive runtime rejected context',
          );
        }
        responseBody = {
          status: 'ok',
          user_id: userId,
          transport: 'immersive-runtime',
          prompt: wrapped.prompt,
          context: {
            blocks: wrapped.blocks.length,
            degraded: wrapped.data?.degraded ?? null,
            silence_reason: wrapped.data?.silenceReason ?? null,
          },
        };
      } else if (['/health', '/version', '/openapi.json', '/memory/initialize', '/memory/add', '/memory/wrap_user_prompt'].includes(url.pathname)) {
        throw new AdapterError(405, 'method_not_allowed', 'Method not allowed');
      } else {
        throw new AdapterError(404, 'not_found', 'Not found');
      }
    } catch (error) {
      const mapped = bridgeError(error);
      statusCode = mapped.statusCode;
      responseBody = {
        status: 'error',
        code: mapped.code,
        message: mapped.message,
      };
      if (mapped.details !== undefined) responseBody.details = mapped.details;
    }

    jsonResponse(res, statusCode, responseBody);
    if (config.logRequests) {
      await artifacts.record({
        request_id: id,
        method,
        path: url.pathname,
        request: requestBody,
        response: { status: statusCode, body: responseBody },
        bridge_calls: bridgeCalls,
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
    close,
  };
}

export function isImmersiveRuntimeAdapter(error) {
  return error instanceof AdapterError && error.code === 'runtime_unavailable';
}

// Isolated fixtures for the B0 memory-extraction design validation.
// These fakes never touch a real Mebular home, capability daemon, or model.

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
export const REPO_ROOT = resolve(here, '..', '..', '..');
export const SIDECAR_BIN = join(REPO_ROOT, 'packages', 'memory-runtime', 'bin', 'mebular-memory-runtime.mjs');

function sha256(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function ownerOf(domain) {
  if (domain === 'user') return { ownerType: 'user', ownerId: 'fixture_user' };
  if (domain.startsWith('agent:')) return { ownerType: 'agent', ownerId: domain.slice('agent:'.length) };
  return { ownerType: 'other', ownerId: 'fixture' };
}

function typeOf(kind) {
  return kind === 'preference' ? 'preference' : kind;
}

function envelope(data, warnings = [], degraded = false) {
  return { ok: true, requestId: 'req_fixture', capabilityVersion: 1, data, warnings, degraded };
}

function errorEnvelope(code, message, retryable = false, details) {
  return {
    ok: false,
    requestId: 'req_fixture',
    capabilityVersion: 1,
    error: {
      code,
      message,
      retryable: Boolean(retryable),
      ...(details !== undefined ? { details } : {}),
    },
  };
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString('utf8');
  return text.length === 0 ? null : JSON.parse(text);
}

export async function startFakeCapability() {
  const state = {
    nodes: [],
    details: [],
    checkpoints: [],
    writes: [],
    detailRequests: [],
    checkpointRequests: [],
    checkpointFailure: null,
    counter: 0,
  };

  const detailView = (detail, includeText = true) => ({
    id: detail.id,
    type: 'detail_record',
    kind: 'detail_record',
    detailKind: detail.detailKind,
    domain: detail.domain,
    ownerType: ownerOf(detail.domain).ownerType,
    ownerId: ownerOf(detail.domain).ownerId,
    recordIds: detail.recordIds,
    role: detail.role,
    ...(includeText ? { text: detail.text } : {}),
    mime: detail.mime,
    messageId: detail.messageId,
    chunkIndex: detail.chunkIndex,
    turn: detail.turn,
    contentHash: detail.contentHash,
    redaction: detail.redaction,
    retentionClass: detail.retentionClass,
    expiresAt: detail.expiresAt,
    deletedAt: detail.deletedAt ?? null,
    availability: ['available'],
    metadata: { internal: true },
    provenance: detail.provenance,
    createdAt: detail.createdAt,
    updatedAt: detail.updatedAt,
  });

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const path = url.pathname;
      const body = await readBody(req);
      const send = (status, payload) => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(payload));
      };

      if (path === '/internal/memory/v1/version') {
        send(200, envelope({
          capabilityApiVersion: 1,
          schemaVersion: 1,
          mcpVersion: '0.3.9',
          coreVersion: '0.3.9',
          features: { details: true },
          limits: {},
        }));
        return;
      }
      if (path === '/internal/memory/v1/status') {
        send(200, envelope({
          initialized: true,
          identity: { cloudId: 'cl_fixture', profileId: 'fixture', hostId: 'h_fixture', userId: 'fixture_user' },
          idempotency: { ready: true },
          detailQuota: { domainBytes: 268435456, cloudBytes: 1073741824 },
          counts: {},
        }));
        return;
      }
      if (path === '/internal/memory/v1/namespaces') {
        const domains = new Set(['user', 'default', 'task:th_fixture']);
        for (const node of state.nodes) domains.add(node.domain);
        for (const detail of state.details) domains.add(detail.domain);
        send(200, envelope({
          subscriptions: { mode: 'all', namespaces: [] },
          domains: [...domains].map((domain) => ({
            domain,
            ...ownerOf(domain),
            namespace: domain,
            count: 0,
            memoryRecords: 0,
            internalObjects: 0,
            subscribed: true,
            lastUpdatedAt: 0,
          })),
          legacyNamespaces: [],
          policyDomain: '__policy__',
        }));
        return;
      }
      if (path === '/internal/memory/v1/write') {
        state.writes.push(body);
        const items = Array.isArray(body?.items) ? body.items : [];
        const results = items.map((item) => {
          const owner = ownerOf(String(item.domain));
          const contentHash = sha256(canonicalJson({ kind: item.kind, content: item.content }));
          const existing = state.nodes.find((node) => node.clientItemId === item.clientItemId
            || (node.domain === item.domain && node.contentHash === contentHash));
          if (existing) {
            return {
              ...(item.clientItemId ? { clientItemId: item.clientItemId } : {}),
              status: 'duplicate',
              id: existing.id,
              type: existing.type,
              kind: existing.kind,
              domain: existing.domain,
              ...owner,
              duplicate: true,
            };
          }
          state.counter += 1;
          const node = {
            id: `01FAKE${String(state.counter).padStart(6, '0')}`,
            type: typeOf(String(item.kind)),
            kind: String(item.kind),
            domain: String(item.domain),
            ...owner,
            contentHash,
            clientItemId: typeof item.clientItemId === 'string' ? item.clientItemId : undefined,
            content: item.content,
            tags: Array.isArray(item.tags) ? item.tags : [],
            relatedTo: Array.isArray(item.relatedTo) ? item.relatedTo : [],
            provenance: { ...(item.provenance ?? {}), agentId: body?.actor?.agentId ?? null },
          };
          state.nodes.push(node);
          return {
            ...(item.clientItemId ? { clientItemId: item.clientItemId } : {}),
            status: 'created',
            id: node.id,
            type: node.type,
            kind: node.kind,
            domain: node.domain,
            ...owner,
          };
        });
        send(200, envelope({
          results,
          created: results.filter((entry) => entry.status === 'created').length,
          duplicates: results.filter((entry) => entry.status === 'duplicate').length,
          failed: 0,
          partial: false,
          replayed: false,
        }));
        return;
      }
      if (path === '/internal/memory/v1/detail') {
        state.detailRequests.push(body);
        const op = body?.op;
        const items = Array.isArray(body?.items) ? body.items : [];
        if (op === 'write') {
          const results = items.map((item) => {
            if (typeof item?.clientItemId !== 'string' || typeof item?.domain !== 'string') {
              return { clientItemId: item?.clientItemId, status: 'failed', code: 'validation_failed' };
            }
            const recordIds = Array.isArray(item.recordIds) ? item.recordIds : [];
            if (recordIds.length === 0) {
              return { clientItemId: item.clientItemId, status: 'failed', code: 'validation_failed' };
            }
            for (const recordId of recordIds) {
              const node = state.nodes.find((entry) => entry.id === recordId);
              if (!node || node.domain !== item.domain) {
                return { clientItemId: item.clientItemId, status: 'failed', code: 'validation_failed' };
              }
            }
            const contentHash = typeof item.contentHash === 'string' ? item.contentHash : `sha256:${sha256(item.text ?? '')}`;
            const existing = state.details.find((detail) => detail.domain === item.domain
              && detail.detailKind === (item.detailKind ?? 'raw_chunk')
              && detail.contentHash === contentHash
              && (detail.chunkIndex ?? -1) === (item.chunkIndex ?? -1));
            if (existing) {
              existing.recordIds = [...new Set([...existing.recordIds, ...recordIds])];
              return {
                clientItemId: item.clientItemId,
                status: 'duplicate',
                id: existing.id,
                domain: existing.domain,
                detailKind: existing.detailKind,
                contentHash: existing.contentHash,
                duplicate: true,
              };
            }
            state.counter += 1;
            const now = Date.now();
            const detail = {
              id: `01FAKED${String(state.counter).padStart(6, '0')}`,
              detailKind: typeof item.detailKind === 'string' ? item.detailKind : 'raw_chunk',
              domain: item.domain,
              recordIds,
              role: item.role,
              text: String(item.text ?? ''),
              mime: item.mime,
              messageId: item.messageId,
              chunkIndex: item.chunkIndex,
              turn: item.turn,
              contentHash,
              redaction: item.redaction ?? { applied: false, rules: [] },
              retentionClass: item.retentionClass,
              expiresAt: typeof item.expiresAt === 'number' ? item.expiresAt : 0,
              provenance: item.provenance ?? {},
              createdAt: now,
              updatedAt: now,
            };
            state.details.push(detail);
            return {
              clientItemId: item.clientItemId,
              status: 'created',
              id: detail.id,
              domain: detail.domain,
              detailKind: detail.detailKind,
              contentHash: detail.contentHash,
            };
          });
          send(200, envelope({
            results,
            created: results.filter((entry) => entry.status === 'created').length,
            duplicates: results.filter((entry) => entry.status === 'duplicate').length,
            failed: results.filter((entry) => entry.status === 'failed').length,
            partial: results.some((entry) => entry.status === 'failed'),
            evicted: [],
          }));
          return;
        }
        if (op === 'get') {
          const detail = state.details.find((entry) => entry.id === body?.id);
          if (!detail) {
            send(404, errorEnvelope('not_found', 'detail not found'));
            return;
          }
          send(200, envelope({ detail: detailView(detail, body?.includeText !== false) }));
          return;
        }
        if (op === 'list') {
          const listed = state.details
            .filter((detail) => !Array.isArray(body?.recordIds) || detail.recordIds.some((id) => body.recordIds.includes(id)))
            .map((detail) => detailView(detail, body?.includeText === true));
          send(200, envelope({ details: listed, total: listed.length, offset: 0, limit: listed.length, hasMore: false }));
          return;
        }
        send(200, envelope({ deleted: [], notFound: [], forbidden: [], partial: false }));
        return;
      }
      if (path === '/internal/memory/v1/query') {
        const records = state.nodes.map((node) => ({
          id: node.id,
          type: node.type,
          kind: node.kind,
          domain: node.domain,
          ...ownerOf(node.domain),
          namespace: node.domain,
          content: node.content,
          tags: node.tags,
          provenance: node.provenance,
          detailAvailable: state.details.some((detail) => detail.recordIds.includes(node.id)),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }));
        send(200, envelope({
          records,
          total: records.length,
          offset: 0,
          limit: records.length,
          hasMore: false,
          tookMs: 1,
          usedDomains: [],
        }));
        return;
      }
      if (path === '/internal/memory/v1/search' || path === '/internal/memory/v1/history') {
        send(200, envelope({ records: [], relations: [], episodes: [], total: 0, tookMs: 1 }));
        return;
      }
      if (path === '/internal/memory/v1/profile') {
        send(200, envelope({ userId: 'fixture_user', preferences: [], properties: {}, legacyCount: 0, updatedAt: 0 }));
        return;
      }
      if (path === '/internal/memory/v1/skills') {
        send(200, envelope({ skills: [], total: 0, usedDomains: [] }));
        return;
      }
      if (path === '/internal/memory/v1/internal-object') {
        if (body?.kind === 'context_checkpoint') {
          state.checkpointRequests.push(body);
          if (state.checkpointFailure) {
            const failure = state.checkpointFailure;
            send(failure.status ?? 400, errorEnvelope(failure.code ?? 'validation_failed', 'fixture checkpoint failure', failure.retryable === true));
            return;
          }
          if (body.op === 'get' || body.op === 'list') {
            send(200, envelope({ object: null, objects: [], total: 0, replayed: false }));
            return;
          }
          if (body.op === 'delete') {
            send(200, envelope({ deleted: true, count: 1, replayed: false }));
            return;
          }
          if (body.op === 'upsert') {
            const current = state.checkpoints.find((entry) => entry.agentId === body.agentId
              && entry.threadId === body.threadId && entry.domain === body.domain);
            if (current && typeof body.expectedRevision === 'number' && body.expectedRevision !== current.revision) {
              send(409, errorEnvelope('revision_mismatch', 'checkpoint revision mismatch', true));
              return;
            }
            state.counter += 1;
            const now = Date.now();
            const checkpoint = {
              id: `01FAKEP${String(state.counter).padStart(6, '0')}`,
              domain: String(body.domain ?? 'default'),
              agentId: body.agentId,
              threadId: body.threadId,
              revision: (current?.revision ?? 0) + 1,
              state: body.state ?? {},
              summary: typeof body.summary === 'string' ? body.summary : null,
              recordIds: Array.isArray(body.recordIds) ? body.recordIds : [],
              detailIds: Array.isArray(body.detailIds) ? body.detailIds : [],
              lease: { hostId: 'h_fixture', until: now + 60000 },
              expiresAt: typeof body.expiresAt === 'number' ? body.expiresAt : 0,
              provenance: body.provenance ?? {},
              createdAt: now,
              updatedAt: now,
            };
            state.checkpoints = state.checkpoints.filter((entry) => entry !== current);
            state.checkpoints.push(checkpoint);
            send(200, envelope({ object: checkpoint, conflict: null, replayed: false }));
            return;
          }
        }
        send(200, envelope({ object: null, replayed: false }));
        return;
      }
      send(404, errorEnvelope('not_found', 'not found'));
    })().catch((error) => {
      if (!res.writableEnded) {
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(errorEnvelope('internal', 'fixture error', true)));
      }
    });
  });

  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}/internal/memory/v1`,
    state,
    close: () => new Promise((resolvePromise) => server.close(() => resolvePromise())),
  };
}

export async function startFakeOpenAI({ apiKey, respond, delayMs = 0 }) {
  const calls = [];
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method !== 'POST' || url.pathname !== '/v1/chat/completions') {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not_found' }));
        return;
      }
      const body = await readBody(req);
      const authorized = req.headers.authorization === `Bearer ${apiKey}`;
      calls.push({
        authorized,
        model: body?.model ?? null,
        messages: body?.messages ?? [],
        responseFormat: body?.response_format ?? null,
      });
      if (!authorized) {
        res.statusCode = 401;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const userContent = Array.isArray(body?.messages)
        ? body.messages.filter((message) => message?.role === 'user').map((message) => String(message.content ?? '')).join('\n')
        : '';
      const candidates = await respond(userContent);
      if (delayMs > 0) await new Promise((resolvePromise) => setTimeout(resolvePromise, delayMs));
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        id: 'chatcmpl_fixture',
        object: 'chat.completion',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: JSON.stringify({ candidates }) },
          finish_reason: 'stop',
        }],
      }));
    })().catch(() => {
      if (!res.writableEnded) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: 'fixture' }));
      }
    });
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    calls,
    close: () => new Promise((resolvePromise) => server.close(() => resolvePromise())),
  };
}

export async function readToken(path) {
  try {
    const text = await readFile(path, 'utf8');
    const trimmed = text.trim();
    if (trimmed.startsWith('{')) {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed.token === 'string') return parsed.token;
    }
    return trimmed;
  } catch {
    return '';
  }
}

export async function startSidecar({ home, config, envExtra = {} }) {
  const dataDir = join(home, 'memory-runtime');
  await mkdir(dataDir, { recursive: true });
  await writeFile(join(dataDir, 'config.json'), JSON.stringify(config ?? { model: { source: 'heuristic' } }), { mode: 0o600 });
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? '',
    MEBULAR_HOME: home,
    MEBULAR_CAPABILITY_URL: envExtra.MEBULAR_CAPABILITY_URL,
    MEBULAR_CAPABILITY_TOKEN: envExtra.MEBULAR_CAPABILITY_TOKEN,
    MEBULAR_MEMORY_RUNTIME_TOKEN: envExtra.MEBULAR_MEMORY_RUNTIME_TOKEN,
    ...(envExtra.FIXTURE_API_KEY ? { FIXTURE_API_KEY: envExtra.FIXTURE_API_KEY } : {}),
  };
  const proc = spawn(process.execPath, [SIDECAR_BIN, 'serve', '--home', home, '--port', '0'], {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  let exited = false;
  proc.on('exit', () => { exited = true; });
  const discoveryPath = join(home, 'memory-runtime.json');
  const deadline = Date.now() + 20000;
  let discovery = null;
  while (Date.now() < deadline) {
    if (exited) throw new Error(`sidecar exited early: ${stderr || stdout}`);
    try {
      const parsed = JSON.parse(await readFile(discoveryPath, 'utf8'));
      if (parsed?.state === 'ready' && parsed?.mode === 'immersive' && typeof parsed?.url === 'string') {
        discovery = parsed;
        break;
      }
    } catch {
      // Not published yet.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  }
  if (!discovery) {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    throw new Error(`sidecar discovery timed out: stdout=${stdout.slice(0, 500)} stderr=${stderr.slice(0, 500)}`);
  }
  const token = await readToken(join(dataDir, 'host-token'));
  const stop = async () => {
    if (exited) return;
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    const until = Date.now() + 5000;
    while (!exited && Date.now() < until) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    }
    if (!exited) {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }
  };
  return {
    home,
    dataDir,
    url: discovery.url,
    discovery,
    token,
    proc,
    stop,
    logs: () => ({ stdout, stderr }),
  };
}

export async function requestSidecar(sidecar, path, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(`${sidecar.url}${path}`, {
    method,
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${sidecar.token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  return { status: response.status, body: payload, data: payload?.data ?? null };
}

#!/usr/bin/env node
// W2 S3 e2e helper: real opencode-plugin controller child process with real
// on-disk spool and HTTP delivery to a real sidecar (which talks to a real
// capability). No mock transport; stdin JSON commands drive enqueue/deliver.
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  return fallback;
}
const home = arg('home');
const runtimeUrl = arg('runtime-url');
const token = arg('token', 'w2-e2e-host-token');
const gate = arg('gate', 'true') !== 'false';
if (!home || !runtimeUrl) {
  process.stderr.write('w2-plugin-child: missing --home/--runtime-url\n');
  process.exit(2);
}
mkdirSync(home, { recursive: true, mode: 0o700 });

const { createController } = await import(pathToFileURL(join(ROOT, 'packages', 'opencode-plugin', 'index.js')).href);
const {
  B1_SPOOL_TTL_MS,
  computeBatchIdentity,
  enrichChunksWithSourceIds,
  prepareBatchChunks,
} = await import(pathToFileURL(join(ROOT, 'packages', 'opencode-plugin', 'extraction-spool.js')).href);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ctx = {
  app: { version: '2.2.0' },
  options: {},
  session: {
    hook: async () => ({ dispose: async () => {} }),
    generate: async () => ({ text: '[]' }),
    context: async () => [],
    prompt: async () => { throw new Error('no prompt'); },
    synthetic: async () => { throw new Error('no synthetic'); },
    instructions: { entry: { put: async () => { throw new Error('no instructions'); } } },
  },
  event: {
    subscribe: async () => ({
      async *[Symbol.asyncIterator]() {
        await sleep(60_000);
        yield undefined;
      },
    }),
  },
  tool: {
    transform: async () => ({ dispose: async () => {} }),
  },
};

const controller = createController({
  ctx,
  fetchImpl: globalThis.fetch,
  env: {},
  homeDir: home,
  config: { runtimeUrl, token, ingestTimeoutMs: 10000 },
  b1ReleaseGate: gate,
  runtimeUnicodeVersion: '15.1.0',
});
await controller.start();

function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function contentHashOf(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function buildEntry({
  threadId,
  text,
  messageId,
  originCreatedAt,
  agentId = 'opencode',
  ttlMs,
  state = 'buffered',
}) {
  const session = String(threadId);
  const nowMs = Date.now();
  const chunkAt = Number.isFinite(originCreatedAt) ? originCreatedAt : nowMs - 1000;
  const ttl = Number.isFinite(ttlMs) ? ttlMs : B1_SPOOL_TTL_MS;
  const raw = [{
    messageId: String(messageId),
    role: 'user',
    chunkIndex: 0,
    text: String(text),
    at: chunkAt,
  }];
  const enriched = enrichChunksWithSourceIds({ agentId, threadId: session, chunks: raw });
  const prepared = prepareBatchChunks({ agentId, threadId: session, chunks: enriched });
  if (!prepared.ok) throw new Error(`prepareBatchChunks failed: ${prepared.reason}`);
  const identity = computeBatchIdentity({ agentId, threadId: session, chunks: prepared.chunks });
  const chunks = prepared.chunks.map((chunk) => ({
    ...chunk,
    contentHash: chunk.contentHash || contentHashOf(chunk.text),
  }));
  const expiresAt = nowMs + ttl;
  return {
    schema: 1,
    batchId: identity.batchId,
    requestIdH: identity.requestIdH,
    requestIdFb: identity.requestIdFb,
    sessionKey: session,
    agentId,
    threadId: session,
    promptVersion: 'b1-prompt-v1',
    schemaVersion: 'b1',
    inputPolicyVersion: 'b1-input-v1',
    redactionPolicyVersion: 'b1-rules-1',
    createdAt: nowMs,
    expiresAt,
    cycleStartedAt: nowMs,
    cycleDeadlineAt: Math.min(expiresAt, nowMs + 35_000),
    cycleAttempts: 0,
    totalCycles: 0,
    state,
    attempts: 0,
    nextAttemptAt: null,
    fallbackReason: null,
    chunks,
    candidatesEncoding: null,
    candidatesJson: null,
    candidatesBase64: null,
    candidatesHash: null,
    decision: null,
    ...(Number.isFinite(originCreatedAt) ? { originCreatedAt } : {}),
  };
}

emit({
  event: 'ready',
  pid: process.pid,
  home,
  runtimeUrl,
  selectedSource: controller.getStatus().selectedSource,
});

let stdinBuffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdinBuffer += chunk;
  let index = stdinBuffer.indexOf('\n');
  while (index >= 0) {
    const line = stdinBuffer.slice(0, index).trim();
    stdinBuffer = stdinBuffer.slice(index + 1);
    if (line.length > 0) {
      void handleCommand(line);
    }
    index = stdinBuffer.indexOf('\n');
  }
});

async function handleCommand(line) {
  let command;
  try {
    command = JSON.parse(line);
  } catch {
    emit({ event: 'error', error: 'invalid_json' });
    return;
  }
  const op = command?.cmd ?? command?.command;
  if (op === 'enqueue') {
    try {
      const entry = buildEntry({
        threadId: command.threadId,
        text: command.text,
        messageId: command.messageId ?? 'm_plugin_child',
        originCreatedAt: Number.isFinite(command.originCreatedAt) ? command.originCreatedAt : undefined,
        agentId: typeof command.agentId === 'string' ? command.agentId : 'opencode',
        ttlMs: Number.isFinite(command.ttlMs) ? command.ttlMs : undefined,
        state: typeof command.state === 'string' ? command.state : 'buffered',
      });
      const write = controller.spool.writeEntry(entry, { now: Date.now() });
      emit({
        event: 'enqueue',
        ok: write.ok === true,
        batchId: entry.batchId,
        requestIdH: entry.requestIdH,
        ...(write.ok ? {} : { reason: write.reason ?? 'write_failed' }),
      });
    } catch (error) {
      emit({ event: 'enqueue', ok: false, error: String(error?.message ?? error) });
    }
    return;
  }
  if (op === 'store' || op === 'storeCandidates') {
    try {
      const entry = buildEntry({
        threadId: command.threadId,
        text: command.text,
        messageId: command.messageId ?? 'm_plugin_store',
        originCreatedAt: Number.isFinite(command.originCreatedAt) ? command.originCreatedAt : undefined,
        agentId: typeof command.agentId === 'string' ? command.agentId : 'opencode',
        state: 'generated',
      });
      const nowMs = Date.now();
      const write = controller.spool.writeEntry(entry, { now: nowMs });
      if (!write.ok) {
        emit({ event: 'store', ok: false, batchId: entry.batchId, reason: write.reason ?? 'write_failed' });
        return;
      }
      const candidates = Array.isArray(command.candidates)
        ? command.candidates
        : [{ kind: 'preference', domain: 'system', content: { subject: 'user', predicate: 'like', object: 'x' } }];
      const persisted = controller.spool.getEntry(entry.batchId);
      const stored = controller.spool.storeCandidates(persisted, candidates, { now: nowMs });
      emit({
        event: 'store',
        ok: stored.ok === true,
        batchId: entry.batchId,
        stored,
        entries: controller.spool.listEntries(),
      });
    } catch (error) {
      emit({ event: 'store', ok: false, error: String(error?.message ?? error) });
    }
    return;
  }
  if (op === 'capture') {
    try {
      const threadId = String(command.threadId ?? 'th_capture');
      const text = String(command.text ?? 'I prefer dark theme');
      const messageId = String(command.messageId ?? 'm_capture');
      await controller.handleContext({
        sessionID: threadId,
        agent: 'build',
        messages: [{ id: messageId, role: 'user', content: [{ type: 'text', text }] }],
        tools: {},
      });
      const finish = await controller.finalizeSession(threadId);
      emit({
        event: 'capture',
        finOk: finish?.ok === true,
        result: finish && typeof finish === 'object'
          ? { ok: finish.ok === true, status: finish.status ?? null, code: finish.code ?? null }
          : { ok: false, status: null, code: 'no_result' },
        status: controller.getStatus(),
      });
    } catch (error) {
      emit({ event: 'capture', finOk: false, error: String(error?.message ?? error) });
    }
    return;
  }
  if (op === 'deliver') {
    try {
      const summary = await controller.deliverSpool({
        ...(command.force === true ? { force: true } : {}),
        ...(command.includeAwaiting === true ? { includeAwaiting: true } : {}),
        ...(command.backoffBaseMs ? { backoffBaseMs: command.backoffBaseMs } : {}),
        ...(command.backoffMaxMs ? { backoffMaxMs: command.backoffMaxMs } : {}),
      });
      emit({
        event: 'deliver',
        summary,
        status: controller.getStatus(),
        entries: controller.spool.listEntries(),
        quarantine: controller.spool.listQuarantinedEntries(),
        audit: controller.spool.getDeadLetterAudit(),
      });
    } catch (error) {
      emit({ event: 'deliver', error: String(error?.message ?? error) });
    }
    return;
  }
  if (op === 'status') {
    emit({
      event: 'status',
      status: controller.getStatus(),
      entries: controller.spool.listEntries(),
      quarantine: controller.spool.listQuarantinedEntries(),
      audit: controller.spool.getDeadLetterAudit(),
    });
    return;
  }
  if (op === 'stop') {
    await controller.dispose().catch(() => undefined);
    emit({ event: 'stopped' });
    process.exit(0);
  }
  emit({ event: 'error', error: `unknown_command:${String(op)}` });
}

process.stdin.resume();
setInterval(() => undefined, 1_000_000);

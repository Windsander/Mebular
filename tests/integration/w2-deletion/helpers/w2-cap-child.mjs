#!/usr/bin/env node
// W2 S2 e2e helper: real MCP capability (Mebular + MemoryService + startHttpServer) child process.
// 使用真实磁盘/密钥/HTTP；仅通过 stdout 一行 JSON 报告 ready，无 mock。
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

const ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  if (index >= 0 && index + 1 < args.length) return args[index + 1];
  return fallback;
}
const home = arg('home');
const deviceId = arg('device', 'w2-e2e-cap');
if (!home) {
  process.stderr.write('w2-cap-child: missing --home\n');
  process.exit(2);
}
mkdirSync(home, { recursive: true, mode: 0o700 });
process.env.MEBULAR_CLOUD_ROOT = join(home, 'cloud');
process.env.MEBULAR_HOME = home;

const { IdentityManager, Mebular, MemoryService } = await import(pathToFileURL(join(ROOT, 'dist', 'index.js')).href);
const { startHttpServer } = await import(pathToFileURL(join(ROOT, 'packages', 'mcp', 'src', 'serve.mjs')).href);
const { readCapabilityToken } = await import(pathToFileURL(join(ROOT, 'packages', 'mcp', 'src', 'memory-runtime-token.mjs')).href);

const master = await new IdentityManager().generateUserMasterKey();
const app = new Mebular({
  storagePath: join(home, 'store.jsonl'),
  deviceId,
  encryption: { userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
  sync: { autoSync: false },
});
await app.initialize();
const service = new MemoryService(app);
const server = await startHttpServer({
  home,
  app,
  service,
  config: {
    deviceId,
    memoryRuntime: { enabled: true },
    sync: { namespaces: [] },
    mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none' } },
  },
  buildServer: () => ({ connect: async () => undefined, close: async () => undefined }),
  host: '127.0.0.1',
  port: 0,
  auth: 'none',
  manageMemoryRuntime: false,
});
// startHttpServer 首次启动会写 capability token；等待文件可见（有界）。
let token = null;
for (let i = 0; i < 50 && !token; i += 1) {
  const record = await readCapabilityToken({ home, env: process.env }).catch(() => null);
  token = record && !record.expired ? record.token : null;
  if (!token) await new Promise((resolve) => setTimeout(resolve, 20));
}
if (!token) {
  await server.close().catch(() => undefined);
  process.stderr.write('w2-cap-child: capability token missing\n');
  process.exit(3);
}
const baseUrl = `http://127.0.0.1:${server.port}`;
process.stdout.write(`${JSON.stringify({
  event: 'ready',
  pid: process.pid,
  home,
  deviceId,
  port: server.port,
  baseUrl,
  capabilityUrl: `${baseUrl}/internal/memory/v1`,
  token,
})}\n`);

const { getSharedDeletionGuardForDataDir } = await import(pathToFileURL(join(ROOT, 'packages', 'mcp', 'src', 'capability-ledgers.mjs')).href);
const { createEmptyGuardState, markNamespaceIncomplete } = await import(pathToFileURL(join(ROOT, 'packages', 'mcp', 'src', 'deletion-ledger.mjs')).href);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await server.close().catch(() => undefined);
  await app.shutdown().catch(() => undefined);
  process.exit(0);
}
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
process.stdin.setEncoding('utf8');
let stdinBuffer = '';
process.stdin.on('data', (chunk) => {
  stdinBuffer += chunk;
  let index = stdinBuffer.indexOf('\n');
  while (index >= 0) {
    const command = stdinBuffer.slice(0, index).trim();
    stdinBuffer = stdinBuffer.slice(index + 1);
    if (command === 'stop') {
      void shutdown();
      return;
    }
    if (command === 'incomplete') {
      try {
        const guard = getSharedDeletionGuardForDataDir(home);
        const ledger = guard.ledger;
        ledger.refreshIfFileChanged();
        if (ledger.missing) ledger.initialize(2);
        let state = createEmptyGuardState(0);
        for (const domain of ['default', 'user']) {
          state = markNamespaceIncomplete(state, {
            domain,
            reasonCode: 'scope_evidence_lost',
            now: Date.now() + 3_600_000,
            markedClock: { 'device-peer': 1 },
            unresolvedTombstoneIds: [],
            unresolvedScopeIds: [`sclost:e2e-domain-${domain}`],
          });
        }
        ledger.saveGuardState(state);
        process.stdout.write(`${JSON.stringify({ event: 'incomplete', ok: true, domains: ['default', 'user'] })}\n`);
      } catch (error) {
        process.stdout.write(`${JSON.stringify({ event: 'incomplete', ok: false, error: String(error?.message ?? error) })}\n`);
      }
    }
    index = stdinBuffer.indexOf('\n');
  }
});
process.stdin.resume();
// keep process alive
setInterval(() => undefined, 1_000_000);

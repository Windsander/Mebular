#!/usr/bin/env node
// W2 S2 e2e helper: real memory-runtime sidecar child process via startSidecar.
// 使用真实磁盘/MCP capability HTTP/outbox/staging/replayer；stdout ready 行 + stdin 控制命令。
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
const capabilityUrl = arg('cap-url');
const capabilityToken = arg('token');
const hostToken = arg('host-token', 'w2-e2e-host-token');
if (!home || !capabilityUrl || !capabilityToken) {
  process.stderr.write('w2-sidecar-child: missing --home/--cap-url/--token\n');
  process.exit(2);
}
mkdirSync(home, { recursive: true, mode: 0o700 });

const { startSidecar } = await import(pathToFileURL(join(ROOT, 'packages', 'memory-runtime', 'dist', 'sidecar', 'main.js')).href);

const handle = await startSidecar({
  home,
  port: 0,
  hostToken,
  heartbeatMs: 100,
  env: {
    ...process.env,
    MEBULAR_HOME: home,
    MEBULAR_CAPABILITY_URL: capabilityUrl,
    MEBULAR_CAPABILITY_TOKEN: capabilityToken,
  },
});

process.stdout.write(`${JSON.stringify({
  event: 'ready',
  pid: process.pid,
  home,
  url: handle.url,
  port: handle.server.listenedPort,
  dataDir: handle.paths.dataDir,
  hostToken,
  discovery: {
    port: handle.discovery.port,
    state: handle.discovery.state,
    mode: handle.discovery.mode,
  },
})}\n`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await handle.stop().catch(() => undefined);
  process.exit(0);
}
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (chunk) => {
  const commands = chunk.split('\n').map((line) => line.trim()).filter(Boolean);
  for (const command of commands) {
    if (command === 'stop') {
      await shutdown();
      return;
    }
    if (command === 'replay') {
      try {
        const summary = await handle.settlement.replayer.replayOnce();
        process.stdout.write(`${JSON.stringify({ event: 'replay', summary })}\n`);
      } catch (error) {
        process.stdout.write(`${JSON.stringify({ event: 'replay', error: String(error?.message ?? error) })}\n`);
      }
    }
    if (command === 'stats') {
      try {
        const outbox = await handle.local.outbox.stats();
        const staging = await handle.local.store.countStagingChunks({ includeExpired: true });
        process.stdout.write(`${JSON.stringify({ event: 'stats', outbox, staging })}\n`);
      } catch (error) {
        process.stdout.write(`${JSON.stringify({ event: 'stats', error: String(error?.message ?? error) })}\n`);
      }
    }
  }
});
process.stdin.resume();
setInterval(() => undefined, 1_000_000);

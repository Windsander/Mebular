#!/usr/bin/env node
// MemoryArena adapter process entry.
//
// Usage:
//   node bench/memoryarena/bin/mebular-memoryarena-adapter.mjs [--port 8000]
//
// The process prints exactly one readiness line to stdout:
//   MEMORYARENA_ADAPTER_READY {"url":"http://127.0.0.1:...","runId":"...",...}
// All runtime/build logs go to stderr.

import { createMemoryArenaAdapter } from '../src/server.mjs';
import { resolveConfig } from '../src/config.mjs';

function printHelp() {
  console.log([
    'Usage: mebular-memoryarena-adapter [options]',
    '',
    'Options:',
    '  --host HOST            bind host (default 127.0.0.1)',
    '  --port PORT            bind port (default 8000; 0 = ephemeral)',
    '  --run-id ID            run id (must match [A-Za-z0-9._:-], default generated)',
    '  --run-root DIR         root for per-run runtime homes (default OS temp)',
    '  --artifact-dir DIR     raw request/response artifact directory',
    '  --release-version V    exact published @mebular/* version (default 0.3.8)',
    '  --release-cache DIR    optional external install cache (never inside the repo)',
    '  --runtime-entry FILE   test-only; must live inside the release install',
    '  --keep-data            keep the isolated runtime home after shutdown',
    '',
    'Environment:',
    '  MEMORYARENA_PORT, MEMORYARENA_HOST, MEMORYARENA_RUN_ROOT, MEMORYARENA_RUN_ID,',
    '  MEMORYARENA_ARTIFACT_DIR, MEMORYARENA_RUNTIME_ENTRY, MEMORYARENA_KEEP_DATA,',
    '  MEMORYARENA_RUNTIME_TIMEOUT_MS, MEMORYARENA_MAX_MEMORIES, MEMORYARENA_SYSTEM_NAMES,',
    '  MEMORYARENA_RELEASE_VERSION, MEMORYARENA_RELEASE_CACHE',
  ].join('\n'));
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
    return;
  }

  let adapter;
  try {
    const config = resolveConfig({ argv });
    adapter = await createMemoryArenaAdapter({
      config,
      env: process.env,
      logger: console,
    });
  } catch (error) {
    console.error(JSON.stringify({
      status: 'error',
      code: error?.code ?? 'startup_failed',
      message: String(error?.message ?? error),
    }));
    process.exitCode = 1;
    return;
  }

  console.log(`MEMORYARENA_ADAPTER_READY ${JSON.stringify({
    url: adapter.url,
    runId: adapter.runId,
    runDir: adapter.runDir,
    artifactDir: adapter.artifactDir,
    pid: process.pid,
    release: adapter.release,
  })}`);

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.error(`[memoryarena-adapter] stopping (${signal})`);
    await adapter.close().catch((error) => {
      console.error(`[memoryarena-adapter] close failed: ${String(error?.message ?? error)}`);
    });
    process.exit(0);
  };

  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('uncaughtException', (error) => {
    console.error(`[memoryarena-adapter] uncaught: ${String(error?.message ?? error)}`);
    void stop('uncaughtException');
  });
  process.on('unhandledRejection', (error) => {
    console.error(`[memoryarena-adapter] unhandled rejection: ${String(error?.message ?? error)}`);
    void stop('unhandledRejection');
  });
}

await main();

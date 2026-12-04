#!/usr/bin/env node
// MemoryArena immersive-runtime adapter process entry.
//
// Usage:
//   node bench/memoryarena/bin/mebular-memoryarena-runtime-adapter.mjs [--port 8000]
//
// Starts the real `mebular serve` daemon and its real memory-runtime sidecar,
// then serves the official MemoryArena three endpoints over them. Prints one
// readiness line to stdout; all diagnostics go to stderr.

import { createMemoryArenaRuntimeAdapter } from '../src/runtime-server.mjs';
import { resolveConfig } from '../src/config.mjs';

function printHelp() {
  console.log([
    'Usage: mebular-memoryarena-runtime-adapter [options]',
    '',
    'Options:',
    '  --host HOST            bind host (default 127.0.0.1)',
    '  --port PORT            bind port (default 8000; 0 = ephemeral)',
    '  --run-id ID            run id (must match [A-Za-z0-9._:-], default generated)',
    '  --run-root DIR         root for the temp Mebular home',
    '  --artifact-dir DIR     raw request/response artifact directory',
    '  --candidate-mode MODE  none (default) | episode | host (benchmark transport)',
    '  --release-version V    exact published @mebular/* version (default 0.3.8)',
    '  --release-cache DIR    optional external install cache (never inside the repo)',
    '  --runtime-entry FILE   test-only; must live inside the release install',
    '',
    'Environment:',
    '  MEMORYARENA_PORT, MEMORYARENA_HOST, MEMORYARENA_RUN_ROOT, MEMORYARENA_RUN_ID,',
    '  MEMORYARENA_ARTIFACT_DIR, MEMORYARENA_SYSTEM_NAMES, MEMORYARENA_CANDIDATE_MODE,',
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
    adapter = await createMemoryArenaRuntimeAdapter({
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

  console.log(`MEMORYARENA_RUNTIME_ADAPTER_READY ${JSON.stringify({
    url: adapter.url,
    runId: adapter.runId,
    runDir: adapter.runDir,
    artifactDir: adapter.artifactDir,
    pid: process.pid,
    candidateMode: adapter.runtime.candidateMode,
    release: {
      version: adapter.runtime.release.version,
      packages: adapter.runtime.release.packages,
      lockfileHash: adapter.runtime.release.lockfileHash,
    },
    serve: adapter.runtime.serve,
    sidecar: adapter.runtime.sidecar,
  })}`);

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.error(`[memoryarena-runtime-adapter] stopping (${signal})`);
    await adapter.close().catch((error) => {
      console.error(`[memoryarena-runtime-adapter] close failed: ${String(error?.message ?? error)}`);
    });
    process.exit(0);
  };

  process.on('SIGINT', () => void stop('SIGINT'));
  process.on('SIGTERM', () => void stop('SIGTERM'));
  process.on('uncaughtException', (error) => {
    console.error(`[memoryarena-runtime-adapter] uncaught: ${String(error?.message ?? error)}`);
    void stop('uncaughtException');
  });
  process.on('unhandledRejection', (error) => {
    console.error(`[memoryarena-runtime-adapter] unhandled rejection: ${String(error?.message ?? error)}`);
    void stop('unhandledRejection');
  });
}

await main();

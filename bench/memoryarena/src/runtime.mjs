// Real Mebular runtime child process.
//
// The adapter product path never imports a fake capability. It spawns the
// installed `@mebular/mcp/bin/mebular.mjs mcp` entry from an exact published
// release prefix with an isolated home, disables networking/sync/semantic
// indexing, and talks MCP stdio. There is no source-checkout fallback.

import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { McpStdioClient } from './mcp-stdio-client.mjs';
import { runtimePaths } from './config.mjs';
import {
  runtimeBuildMissing,
  runtimeTimeout,
  runtimeToolError,
  runtimeUnavailable,
} from './errors.mjs';

function runtimeEnvironment(paths, runId, baseEnv) {
  return {
    ...baseEnv,
    MEBULAR_HOME: paths.runtimeHome,
    MEBULAR_CONFIG: paths.configPath,
    MEBULAR_STORAGE_PATH: paths.storagePath,
    MEBULAR_DEVICE_ID: `memoryarena-${runId}`.slice(0, 120),
    MEBULAR_DEVICE_NAME: 'memoryarena-adapter',
    MEBULAR_NETWORK_ENABLED: '0',
    MEBULAR_SEMANTIC_ENABLED: '0',
    MEBULAR_PUSH_ON_WRITE: '0',
    // Keep child diagnostics out of stdout (stdout is the JSON-RPC channel).
    MEBULAR_LOG_LEVEL: baseEnv.MEBULAR_LOG_LEVEL ?? 'warn',
  };
}

export class MebularRuntime {
  constructor({ config, env = process.env, onStderr, releaseTarget, runtimeEntry } = {}) {
    this.config = config;
    this.env = env;
    this.paths = runtimePaths(config.runDir);
    this.onStderr = onStderr ?? (() => {});
    this.client = null;
    this.startupStatus = null;
    this.startupError = null;
    this.stderrTail = [];
    this.releaseTarget = releaseTarget ?? null;
    this.runtimeEntry = runtimeEntry ?? releaseTarget?.runtimeEntry ?? null;
  }

  async prepare() {
    if (!this.runtimeEntry || !existsSync(this.runtimeEntry)) {
      throw runtimeBuildMissing(this.runtimeEntry ?? '<release entry not resolved>');
    }
    await mkdir(this.paths.runtimeHome, { recursive: true, mode: 0o700 });
    await writeFile(this.paths.configPath, `${JSON.stringify({
      storagePath: this.paths.storagePath,
      network: { enabled: false },
      sync: { autoSync: false, pushOnWrite: false },
      semantic: { enabled: false },
      memoryRuntime: { enabled: false },
    }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  }

  async start() {
    await this.prepare();
    this.client = new McpStdioClient({
      command: process.execPath,
      args: [this.runtimeEntry, 'mcp'],
      // Always run from the release prefix, never from a Mebular checkout.
      cwd: this.releaseTarget?.installDir ?? process.cwd(),
      env: runtimeEnvironment(this.paths, this.config.runId, this.env),
      timeoutMs: this.config.runtimeTimeoutMs,
      protocolVersion: this.config.protocolVersion,
      onStderr: (line) => {
        this.stderrTail.push(line);
        if (this.stderrTail.length > 80) this.stderrTail.shift();
        this.onStderr(line);
      },
    });
    try {
      await this.client.start();
      this.startupStatus = await this.client.callTool('memory_status', {});
      this.startupError = null;
    } catch (error) {
      this.startupError = error;
      await this.client.close({ timeoutMs: this.config.shutdownTimeoutMs }).catch(() => undefined);
      if (error?.code === 'runtime_timeout') throw runtimeTimeout();
      throw runtimeUnavailable(this.describeError(error));
    }
    return {
      pid: this.client.child?.pid ?? null,
      serverInfo: this.client.serverInfo,
      protocolVersion: this.client.protocolVersion,
      status: this.startupStatus,
    };
  }

  describeError(error) {
    const tail = this.stderrTail.at(-1);
    const base = String(error?.message ?? error);
    return tail ? `${base} (${tail.slice(0, 200)})` : base;
  }

  async ensure() {
    if (this.client?.alive && this.client.initialized) return;
    await this.start();
  }

  async callTool(name, args, options = {}) {
    const startedAt = Date.now();
    try {
      await this.ensure();
      const data = await this.client.callTool(name, args, options);
      return {
        data,
        call: {
          tool: name,
          arguments: args,
          ok: true,
          durationMs: Date.now() - startedAt,
          result: data,
        },
      };
    } catch (error) {
      const call = {
        tool: name,
        arguments: args,
        ok: false,
        durationMs: Date.now() - startedAt,
        error: { code: error?.code ?? 'runtime_error', message: String(error?.message ?? error) },
      };
      let mapped;
      if (error?.code === 'runtime_timeout') mapped = runtimeTimeout();
      else if (error?.code === 'runtime_exited' || error?.code === 'spawn_failed' || error?.code === 'runtime_unavailable') {
        mapped = runtimeUnavailable(this.describeError(error));
      } else if (error?.code?.startsWith('E_') || error?.code === 'rpc_error') {
        mapped = runtimeToolError(error.code, error.message);
      } else {
        mapped = runtimeToolError('E_INTERNAL', error?.message);
      }
      mapped.call = call;
      throw mapped;
    }
  }

  health() {
    return {
      alive: Boolean(this.client?.alive),
      initialized: Boolean(this.client?.initialized),
      pid: this.client?.child?.pid ?? null,
      serverInfo: this.client?.serverInfo ?? null,
      protocolVersion: this.client?.protocolVersion ?? null,
      status: this.startupStatus,
    };
  }

  async close() {
    if (this.client) await this.client.close({ timeoutMs: this.config.shutdownTimeoutMs });
    if (!this.config.keepData) {
      await rm(this.config.runDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

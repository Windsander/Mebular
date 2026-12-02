// Minimal MCP stdio client.
//
// The adapter only needs initialize + tools/call. Keeping the client in-tree
// avoids making the benchmark adapter depend on a dev-only MCP client package.
// Wire format: one JSON-RPC object per line on stdout/stdin (MCP stdio).

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export class McpStdioError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'McpStdioError';
    this.code = code;
  }
}

export class McpStdioClient {
  constructor({
    command,
    args = [],
    env = process.env,
    cwd,
    timeoutMs = 30_000,
    protocolVersion = '2024-11-05',
    onStderr = () => {},
  }) {
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.timeoutMs = timeoutMs;
    this.protocolVersionRequested = protocolVersion;
    this.onStderr = onStderr;
    this.child = null;
    this.lines = null;
    this.nextId = 1;
    this.pending = new Map();
    this.initialized = false;
    this.serverInfo = null;
    this.protocolVersion = null;
    this.closed = false;
  }

  get alive() {
    return Boolean(this.child && this.child.exitCode === null && !this.child.killed);
  }

  async start() {
    if (this.alive) {
      if (this.initialized) return this.serverInfo;
      await this.close({ timeoutMs: 1_000 });
    }
    this.closed = false;
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    child.on('error', (error) => {
      this.failAll(new McpStdioError('spawn_failed', String(error?.message ?? error)));
    });
    child.on('exit', (code, signal) => {
      this.initialized = false;
      if (!this.closed) {
        this.failAll(new McpStdioError(
          'runtime_exited',
          `Mebular runtime exited (code=${String(code)}, signal=${String(signal)})`,
        ));
      }
    });

    this.lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.lines.on('line', (line) => this.handleLine(line));

    const stderrLines = createInterface({ input: child.stderr, crlfDelay: Infinity });
    stderrLines.on('line', (line) => this.onStderr(line));

    const result = await this.request('initialize', {
      protocolVersion: this.protocolVersionRequested,
      capabilities: {},
      clientInfo: { name: 'mebular-memoryarena-adapter', version: '0.1.0' },
    });
    this.serverInfo = result?.serverInfo ?? null;
    this.protocolVersion = result?.protocolVersion ?? null;
    this.notify('notifications/initialized', {});
    this.initialized = true;
    return this.serverInfo;
  }

  handleLine(line) {
    const text = String(line ?? '').trim();
    if (text.length === 0) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      this.onStderr(`[non-json stdout] ${text.slice(0, 500)}`);
      return;
    }
    if (message && typeof message === 'object' && message.id !== undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(new McpStdioError(
          'rpc_error',
          String(message.error.message ?? 'MCP request failed'),
        ));
      } else {
        entry.resolve(message.result ?? null);
      }
      return;
    }
    // Server-initiated notifications (tools/list_changed, logging, ...) are
    // intentionally ignored: they do not change the three-endpoint contract.
  }

  request(method, params = {}, timeoutMs = this.timeoutMs) {
    if (!this.child || !this.child.stdin.writable) {
      return Promise.reject(new McpStdioError('runtime_unavailable', 'Mebular runtime stdin is closed'));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpStdioError('runtime_timeout', 'Mebular runtime request timed out'));
        // A hung runtime must not silently serve later requests.
        this.kill('SIGKILL');
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
      this.child.stdin.write(payload, (error) => {
        if (!error) return;
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new McpStdioError('runtime_unavailable', String(error.message ?? error)));
      });
    });
  }

  notify(method, params = {}) {
    if (!this.child || !this.child.stdin.writable) return;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async callTool(name, args = {}, { timeoutMs = this.timeoutMs } = {}) {
    if (!this.alive || !this.initialized) {
      await this.start();
    }
    const result = await this.request(
      'tools/call',
      { name, arguments: args },
      timeoutMs,
    );
    const structured = result?.structuredContent ?? null;
    if (result?.isError === true) {
      const error = structured?.error ?? {};
      throw new McpStdioError(
        typeof error.code === 'string' ? error.code : 'E_INTERNAL',
        String(error.message ?? result?.content?.[0]?.text ?? 'Mebular tool failed'),
      );
    }
    return structured;
  }

  failAll(error) {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  kill(signal = 'SIGTERM') {
    if (!this.child || this.child.exitCode !== null) return;
    try {
      this.child.kill(signal);
    } catch {
      // Process already gone.
    }
  }

  async close({ timeoutMs = 5_000 } = {}) {
    this.closed = true;
    const child = this.child;
    if (!child) return;
    this.lines?.close();
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (child.exitCode === null && !child.killed) {
      child.kill('SIGTERM');
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        resolve();
      }, timeoutMs);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.child = null;
    this.initialized = false;
  }
}

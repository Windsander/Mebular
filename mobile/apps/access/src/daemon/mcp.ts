import { MobileError } from '@mebular/mobile-protocol';
import { internal, networkUnreachable } from '../errors.js';

export interface McpClientOptions {
  url: string;
  token?: string;
  requestTimeoutMs?: number;
  protocolVersion?: string;
  clientVersion?: string;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

type ToolResult = Record<string, unknown>;

/**
 * Minimal Streamable HTTP MCP client. The MAS uses the existing 29-tool surface
 * (`task_targets`, `task_submit`, `task_status`, ...), not a new MCP surface.
 */
export class McpHttpClient {
  private readonly url: string;
  private readonly token?: string;
  private readonly timeoutMs: number;
  private readonly protocolVersion: string;
  private readonly clientVersion: string;
  private nextId = 1;
  private sessionId: string | null = null;
  private initialized: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: McpClientOptions) {
    this.url = options.url;
    this.token = options.token;
    this.timeoutMs = options.requestTimeoutMs ?? 15_000;
    this.protocolVersion = options.protocolVersion ?? '2024-11-05';
    this.clientVersion = options.clientVersion ?? '0.4.0';
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...(this.token !== undefined ? { authorization: `Bearer ${this.token}` } : {}),
      ...(this.sessionId !== null ? { 'mcp-session-id': this.sessionId } : {}),
      ...(this.sessionId !== null ? { 'mcp-protocol-version': this.protocolVersion } : {}),
      ...extra,
    };
  }

  private async post(body: Record<string, unknown>, retry = true): Promise<{ response: Response; parsed: JsonRpcResponse | null }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(this.url, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (response.status === 404 && this.sessionId !== null && retry) {
        this.sessionId = null;
        this.initialized = null;
        await this.ensureInitialized();
        return this.post(body, false);
      }
      if (response.status === 401 || response.status === 403) {
        throw internal('daemon MCP credential rejected', { details: { capability: 'mcp.auth', httpStatus: response.status } });
      }
      const session = response.headers.get('mcp-session-id');
      if (session !== null && session.length > 0) this.sessionId = session;
      const text = await response.text();
      if (response.status === 202 || text.trim() === '') return { response, parsed: null };
      if (!response.ok) {
        throw internal('daemon MCP request failed', { details: { capability: 'mcp', httpStatus: response.status } });
      }
      const parsed = this.parseBody(response.headers.get('content-type') ?? '', text);
      return { response, parsed };
    } catch (error) {
      if (error instanceof MobileError) throw error;
      if ((error as Error).name === 'AbortError') throw networkUnreachable('daemon MCP request timed out');
      throw networkUnreachable('daemon MCP endpoint unreachable');
    } finally {
      clearTimeout(timer);
    }
  }

  private parseBody(contentType: string, text: string): JsonRpcResponse | null {
    if (contentType.includes('text/event-stream')) {
      const data = text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trim())
        .filter((line) => line.length > 0);
      for (let i = data.length - 1; i >= 0; i -= 1) {
        try {
          const parsed = JSON.parse(data[i]!) as JsonRpcResponse;
          if (parsed.result !== undefined || parsed.error !== undefined) return parsed;
        } catch {
          // try the previous event
        }
      }
      return null;
    }
    try {
      return JSON.parse(text) as JsonRpcResponse;
    } catch {
      throw internal('daemon MCP returned an invalid response');
    }
  }

  private async initialize(): Promise<void> {
    const id = this.nextId++;
    const { parsed } = await this.post({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion: this.protocolVersion,
        capabilities: {},
        clientInfo: { name: 'mebular-mas', version: this.clientVersion },
      },
    });
    if (parsed?.error !== undefined) throw internal('daemon MCP initialize failed', { details: { capability: 'mcp.initialize' } });
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  async ensureInitialized(): Promise<void> {
    if (this.initialized === null) {
      this.initialized = this.initialize().catch((error) => {
        this.initialized = null;
        this.sessionId = null;
        throw error;
      });
    }
    await this.initialized;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.queue.then(operation, operation);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async callTool(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    return this.enqueue(async () => {
      await this.ensureInitialized();
      const id = this.nextId++;
      const { parsed } = await this.post({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      if (parsed === null) throw internal('daemon MCP returned no tool result', { details: { tool: name } });
      if (parsed.error !== undefined) {
        throw internal('daemon task tool failed', { details: { tool: name } });
      }
      const result = parsed.result as Record<string, unknown> | undefined;
      if (result === undefined || result === null) throw internal('daemon task tool returned no result', { details: { tool: name } });
      const structured = result.structuredContent;
      if (structured !== null && typeof structured === 'object' && !Array.isArray(structured)) {
        return structured as ToolResult;
      }
      const content = Array.isArray(result.content) ? result.content : [];
      const textPart = content.find((entry) => entry !== null && typeof entry === 'object' && (entry as Record<string, unknown>).type === 'text');
      if (textPart !== undefined) {
        const text = (textPart as Record<string, unknown>).text;
        if (typeof text === 'string') {
          try {
            return JSON.parse(text) as ToolResult;
          } catch {
            return { ok: false, content: text };
          }
        }
      }
      return result;
    });
  }

  async close(): Promise<void> {
    if (this.sessionId === null) return;
    const sessionId = this.sessionId;
    this.sessionId = null;
    this.initialized = null;
    try {
      await fetch(this.url, {
        method: 'DELETE',
        headers: {
          ...(this.token !== undefined ? { authorization: `Bearer ${this.token}` } : {}),
          'mcp-session-id': sessionId,
        },
      });
    } catch {
      // best effort
    }
  }
}

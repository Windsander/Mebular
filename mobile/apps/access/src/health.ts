import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface HealthView {
  status: 'healthy' | 'degraded' | 'unreachable';
  version: string;
  protocolVersion: number;
  lastSyncAt: number | null;
  controllers: number;
  queueDepth: number;
  transports: Array<{ name: string; status: string }>;
  daemon: { reachable: boolean; lastOkAt: number | null };
  checks: number;
}

export type HealthProvider = () => HealthView;

/** Minimal LAN health endpoint. It exposes no topology, names, IDs or secrets. */
export class HealthServer {
  private server: Server | null = null;
  private actualPort = 0;

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly provider: HealthProvider,
  ) {}

  get boundPort(): number {
    return this.actualPort;
  }

  async start(): Promise<void> {
    if (this.server !== null) return;
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen({ host: this.host, port: this.port }, () => resolve());
    });
    const address = this.server.address();
    this.actualPort = typeof address === 'object' && address !== null ? address.port : this.port;
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== 'GET' || (req.url !== '/healthz' && req.url !== '/readyz')) {
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    const view = this.provider();
    res.statusCode = view.status === 'unreachable' ? 503 : 200;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(JSON.stringify(view));
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

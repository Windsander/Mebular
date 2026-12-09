// Test-only reverse proxy for the isolated W1 0.3.9 runtime.
// It records every JSON request/response before forwarding.
import http from 'node:http';
import { appendFileSync } from 'node:fs';

const TARGET_HOST = process.env.TARGET_HOST || '127.0.0.1';
const TARGET_PORT = Number(process.env.TARGET_PORT || 7342);
const LISTEN_PORT = Number(process.env.LISTEN_PORT || 18342);
const LOG = process.env.LOG_PATH || '/tmp/context-proxy.jsonl';

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function asJson(buffer) {
  const text = buffer.toString('utf8');
  try { return JSON.parse(text); } catch { return text.slice(0, 20000); }
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const body = await readBody(req);
  const headers = { ...req.headers };
  delete headers.host;
  const upstream = http.request({
    host: TARGET_HOST,
    port: TARGET_PORT,
    method: req.method,
    path: req.url,
    headers,
    timeout: 15000,
  }, (up) => {
    const chunks = [];
    up.on('data', (c) => chunks.push(c));
    up.on('end', () => {
      const responseBody = Buffer.concat(chunks);
      const entry = {
        at: Date.now(),
        method: req.method,
        url: req.url,
        request: asJson(body),
        status: up.statusCode,
        response: asJson(responseBody),
        tookMs: Date.now() - started,
      };
      try { appendFileSync(LOG, JSON.stringify(entry) + '\n'); } catch {}
      res.writeHead(up.statusCode ?? 502, up.headers);
      res.end(responseBody);
    });
  });
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', (error) => {
    try { appendFileSync(LOG, JSON.stringify({ at: Date.now(), method: req.method, url: req.url, error: String(error) }) + '\n'); } catch {}
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: { code: 'proxy_error', message: String(error) } }));
  });
  if (body.length > 0) upstream.write(body);
  upstream.end();
});

server.listen(LISTEN_PORT, '127.0.0.1', () => {
  process.stdout.write(`context-proxy listening 127.0.0.1:${LISTEN_PORT} -> 127.0.0.1:${TARGET_PORT}\n`);
});

// Mobile v1 · desktop main-process bridge + packaging staging.
//
// The controller tests use a real local HTTP server (test fixture, not a production mock):
// it enforces the same CSRF double-submit shape as /console/ + /admin/api/*.

import { describe, it, expect, afterEach } from '@jest/globals';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  accessClientArgs,
  accessClientCommand,
  createJoinSession,
  createPairingViaApi,
  listControllersViaApi,
  normalizeMasContext,
  parseAccessClientEvent,
  readMasContext,
  redactAccessClientText,
  resolveAccessClient,
  revokeControllerViaApi,
  validateAccessUri,
} from '../../apps/desktop/src/main/mobile.mjs';
import { stageMobileBundles } from '../../apps/desktop/scripts/mobile-staging.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const tempDirs = [];

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function grant(id, extra = {}) {
  return {
    v: 1,
    grantId: id,
    subject: { id: 'a'.repeat(64), signPublicKey: 's', encPublicKey: 'e', platform: 'ios', name: 'iPhone' },
    scope: ['access.approve'],
    maxSecurityTier: 'high',
    issuedAt: 100,
    expiresAt: 9_999_999_999_999,
    ...extra,
  };
}

async function startFixture({ requireCsrf = true, denyCsrf = false, controllers = [grant('grant-1')], includePairingContext = false, disableControllers = false } = {}) {
  const calls = [];
  const revoked = [];
  const server = createServer((req, res) => {
    const bodyChunks = [];
    req.on('data', (chunk) => bodyChunks.push(chunk));
    req.on('end', () => {
      const bodyText = Buffer.concat(bodyChunks).toString('utf-8');
      const send = (status, data, headers = {}) => {
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
        res.end(JSON.stringify(data));
      };
      if (req.url === '/console/' && req.method === 'GET') {
        res.statusCode = 200;
        res.setHeader('content-type', 'text/html');
        res.setHeader('x-mebular-csrf', 'CSRF1');
        res.setHeader('set-cookie', 'mebular_csrf=CSRF1; Path=/; SameSite=Strict');
        res.end('<html></html>');
        return;
      }
      const csrfOk = !denyCsrf && (!requireCsrf || (
        req.headers['x-mebular-csrf'] === 'CSRF1'
        && String(req.headers.cookie ?? '').includes('mebular_csrf=CSRF1')
      ));
      if (req.url === '/admin/api/controllers' && req.method === 'GET') {
        if (disableControllers) { send(404, { error: 'not_found' }); return; }
        calls.push({ path: req.url, method: 'GET' });
        send(200, { ok: true, controllers: controllers.map((entry) => ({ grant: entry })), revoked });
        return;
      }
      if (req.url === '/admin/api/controllers/pairing' && req.method === 'POST') {
        calls.push({ path: req.url, method: 'POST', csrf: req.headers['x-mebular-csrf'] ?? null, body: bodyText });
        if (!csrfOk) { send(403, { error: 'forbidden' }); return; }
        send(201, {
          ok: true,
          sessionId: 'session-1',
          secret: 'one-time-secret',
          expiresAt: 2_000_000,
          ...(includePairingContext ? {
            network: { id: 'n'.repeat(64), name: 'Home', masterPublicKey: 'm', fingerprint: 'f' },
            mas: { id: 's'.repeat(64), signPublicKey: 'ss', encPublicKey: 'ee', relayUrls: ['https://relay'], topicId: 't' },
          } : {}),
        });
        return;
      }
      if (req.url === '/admin/api/controllers/revoke' && req.method === 'POST') {
        calls.push({ path: req.url, method: 'POST', csrf: req.headers['x-mebular-csrf'] ?? null, body: JSON.parse(bodyText || '{}') });
        if (!csrfOk) { send(403, { error: 'forbidden' }); return; }
        const parsed = JSON.parse(bodyText || '{}');
        revoked.push({ grantId: parsed.grantId });
        send(200, { ok: true, record: parsed });
        return;
      }
      send(404, { error: 'not_found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    port,
    http: { host: '127.0.0.1', port },
    calls,
    revoked,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe('controller API bridge (local HTTP fixture)', () => {
  it('GET list passes through; missing endpoint is a stable unavailable code', async () => {
    const fixture = await startFixture();
    try {
      const ok = await listControllersViaApi(fetch, fixture.http);
      expect(ok.ok).toBe(true);
      expect(ok.data.controllers[0].grant.grantId).toBe('grant-1');
      const missing = await startFixture({ disableControllers: true });
      try {
        const unavailable = await listControllersViaApi(fetch, missing.http);
        expect(unavailable).toMatchObject({ ok: false, status: 404, code: 'controllers_unavailable' });
      } finally {
        await missing.close();
      }
    } finally {
      await fixture.close();
    }
  });

  it('POST pairing prefetches CSRF from /console/ (header + cookie) and attaches local MAS context', async () => {
    const home = tempDir('mebular-mobile-home-');
    mkdirSync(join(home, 'mobile-access'), { recursive: true });
    writeFileSync(join(home, 'mobile-access', 'mas.json'), JSON.stringify({
      v: 1,
      network: { id: 'n'.repeat(64), name: 'Home', masterPublicKey: 'm', fingerprint: 'f' },
      mas: { id: 's'.repeat(64), signPublicKey: 'ss', encPublicKey: 'ee', relayUrls: ['https://relay'], topicId: 't' },
    }), 'utf-8');
    const fixture = await startFixture();
    try {
      const res = await createPairingViaApi(fetch, fixture.http, { home });
      expect(res.ok).toBe(true);
      expect(res.data.sessionId).toBe('session-1');
      expect(res.data.context).toMatchObject({ network: { name: 'Home' }, mas: { topicId: 't' } });
      const post = fixture.calls.find((call) => call.path.endsWith('/pairing'));
      expect(post.csrf).toBe('CSRF1');
    } finally {
      await fixture.close();
    }
  });

  it('POST revoke sends grantId + subject with CSRF; missing CSRF is rejected', async () => {
    const fixture = await startFixture();
    try {
      const res = await revokeControllerViaApi(fetch, fixture.http, 'grant-1', 'a'.repeat(64));
      expect(res.ok).toBe(true);
      const call = fixture.calls.find((entry) => entry.path.endsWith('/revoke'));
      expect(call.body).toEqual({ grantId: 'grant-1', subject: 'a'.repeat(64) });
      expect(fixture.revoked).toEqual([{ grantId: 'grant-1' }]);
    } finally {
      await fixture.close();
    }
    const strict = await startFixture({ denyCsrf: true });
    try {
      const bad = await revokeControllerViaApi(fetch, strict.http, 'grant-1', '');
      expect(bad.ok).toBe(false);
      expect(bad.status).toBe(403);
    } finally {
      await strict.close();
    }
  });

  it('rejects malformed grantId/subject before any HTTP call', async () => {
    const res = await revokeControllerViaApi(async () => { throw new Error('must not fetch'); }, { host: '127.0.0.1', port: 1 }, '../x', '');
    expect(res).toMatchObject({ ok: false, code: 'bad_request' });
    const badSubject = await revokeControllerViaApi(async () => { throw new Error('must not fetch'); }, { host: '127.0.0.1', port: 1 }, 'grant-1', 'not-hex');
    expect(badSubject).toMatchObject({ ok: false, code: 'bad_request' });
  });
});

describe('local MAS public context', () => {
  it('accepts only public allowlisted fields and refuses secret-bearing files', () => {
    const valid = normalizeMasContext({
      network: { id: 'n'.repeat(64), name: 'Home', masterPublicKey: 'm', fingerprint: 'f' },
      mas: { id: 's'.repeat(64), signPublicKey: 'ss', encPublicKey: 'ee', relayUrls: ['https://relay'], topicId: 't' },
    });
    expect(valid).toMatchObject({ v: 1, mas: { topicId: 't' } });
    expect(normalizeMasContext({ privateKey: 'x' })).toBeNull();
    expect(normalizeMasContext({ network: {}, mas: {} })).toBeNull();
    expect(normalizeMasContext({
      network: { id: 'n', name: 'Home', masterPublicKey: 'm', fingerprint: 'f' },
      mas: { id: 's', signPublicKey: 'ss', encPublicKey: 'ee', relayUrls: ['https://relay'], topicId: 't', relayToken: 'secret' },
    })).toBeNull();
  });

  it('reads <home>/mobile-access/mas.json; missing/invalid is null', () => {
    const home = tempDir('mebular-mobile-context-');
    expect(readMasContext({ home })).toBeNull();
    mkdirSync(join(home, 'mobile-access'), { recursive: true });
    writeFileSync(join(home, 'mobile-access', 'mas.json'), '{bad json', 'utf-8');
    expect(readMasContext({ home })).toBeNull();
  });
});

describe('access-client bridge (fixed args / real child process)', () => {
  it('resolves from env first and builds a fixed request command', () => {
    const dir = tempDir('mebular-access-client-');
    const file = join(dir, 'access-client.mjs');
    writeFileSync(file, '// fixture\n', 'utf-8');
    const resolved = resolveAccessClient({ env: { MEBULAR_ACCESS_CLIENT: file }, resourcesPath: '', repoRoot: '' });
    expect(resolved).toMatchObject({ available: true, path: file, kind: 'node', source: 'env' });
    expect(accessClientArgs({ client: resolved, home: '/h' })).toEqual([file, 'request', '--json', '--home', '/h']);
    expect(accessClientCommand({ home: '/h' })).toContain('access-client request --json');
  });

  it('parses adapter events and ignores noise / unknown states', () => {
    expect(parseAccessClientEvent('log line')).toBeNull();
    expect(parseAccessClientEvent('{"type":"state","state":"approved"}')).toEqual({ type: 'state', state: 'approved' });
    expect(parseAccessClientEvent('{"type":"state","state":"root"}')).toBeNull();
    expect(parseAccessClientEvent('{"event":"qr","uri":"mebular://access?d=abc"}')).toEqual({ type: 'qr', uri: 'mebular://access?d=abc' });
    expect(parseAccessClientEvent('mebular://access?d=abc')).toEqual({ type: 'qr', uri: 'mebular://access?d=abc' });
    expect(parseAccessClientEvent('{"type":"error","code":"X","message":"token=SECRET"}')).toMatchObject({ type: 'error', code: 'X' });
  });

  it('redacts tokens from access-client stderr', () => {
    const text = redactAccessClientText('Bearer abcdefghijkl token=SECRET123 /home/user');
    expect(text).not.toContain('abcdefghijkl');
    expect(text).not.toContain('SECRET123');
  });

  it('runs a fixture client, exposes waiting/approved/installed states, and never invents installed', async () => {
    const dir = tempDir('mebular-access-run-');
    const script = join(dir, 'access-client.mjs');
    writeFileSync(script, `
const write = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
write({ type: 'qr', uri: 'mebular://access?d=abc' });
write({ type: 'state', state: 'waiting' });
setTimeout(() => write({ type: 'state', state: 'approved' }), 20);
setTimeout(() => write({ type: 'state', state: 'installed' }), 40);
setTimeout(() => process.exit(0), 60);
`, 'utf-8');
    const client = { available: true, path: script, kind: 'node', source: 'development' };
    const session = createJoinSession({ client, home: '/h', spawnFn: spawn, env: process.env });
    try {
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && session.snapshot().status !== 'installed') {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const snapshot = session.snapshot();
      expect(snapshot).toMatchObject({ ok: true, status: 'installed', uri: 'mebular://access?d=abc' });
      expect(snapshot.qrSvg).toBeUndefined();
      expect(snapshot.error).toBeNull();
    } finally {
      session.cancel();
    }
  });

  it('validates access URIs before preview', () => {
    const payload = Buffer.from(JSON.stringify({ v: 1, type: 'access' }), 'utf-8').toString('base64url');
    expect(validateAccessUri(`mebular://access?d=${payload}`)).toMatchObject({ ok: true });
    expect(validateAccessUri('mebular://access?d=abc')).toMatchObject({ ok: false, code: 'BAD_URI' });
    expect(validateAccessUri('https://evil.example')).toMatchObject({ ok: false, code: 'BAD_URI' });
    expect(validateAccessUri('')).toMatchObject({ ok: false, code: 'BAD_URI' });
  });
});

describe('desktop packaging staging', () => {
  it('stages only build artifacts; missing mobile bundles are recorded, not fabricated', () => {
    const repo = tempDir('mebular-mobile-repo-');
    const build = tempDir('mebular-mobile-build-');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ version: '1.2.3' }), 'utf-8');
    mkdirSync(join(repo, 'mobile', 'apps', 'access-client', 'dist'), { recursive: true });
    const client = join(repo, 'mobile', 'apps', 'access-client', 'dist', 'access-client.mjs');
    writeFileSync(client, '// build\n', 'utf-8');
    writeFileSync(join(repo, 'mobile', 'apps', 'access-client', 'package.json'), '{"name":"access-client"}', 'utf-8');
    mkdirSync(join(repo, 'mobile', 'apps', 'access-client', 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(repo, 'mobile', 'apps', 'access-client', 'node_modules', 'x', 'index.js'), 'secret', 'utf-8');

    const manifest = stageMobileBundles({ repoRoot: repo, buildDir: build, now: new Date('2026-01-01T00:00:00Z') });
    expect(manifest.version).toBe('1.2.3');
    expect(manifest.bundles.find((bundle) => bundle.id === 'access-client')).toMatchObject({
      present: true,
      entry: 'access-client/dist/access-client.mjs',
      kind: 'node',
    });
    expect(manifest.bundles.find((bundle) => bundle.id === 'mas')).toMatchObject({ present: false });
    expect(readFileSync(join(build, 'mobile', 'access-client', 'dist', 'access-client.mjs'), 'utf-8')).toBe('// build\n');
    expect(() => readFileSync(join(build, 'mobile', 'access-client', 'node_modules', 'x', 'index.js'))).toThrow();
    expect(readFileSync(join(build, 'mobile', 'manifest.json'), 'utf-8')).not.toContain('secret');
  });

  it('always produces manifest + README even when mobile/ is absent', () => {
    const repo = tempDir('mebular-mobile-empty-');
    const build = tempDir('mebular-mobile-empty-build-');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ version: '0.0.0' }), 'utf-8');
    const manifest = stageMobileBundles({ repoRoot: repo, buildDir: build });
    expect(manifest.bundles.every((bundle) => bundle.present === false)).toBe(true);
    expect(readFileSync(join(build, 'mobile', 'README.md'), 'utf-8')).toContain('not bundled');
    expect(() => readFileSync(join(build, 'mobile', 'access-client'))).toThrow();
  });

  it('electron-builder ships <resources>/mobile and prepare-build always stages it', () => {
    const yaml = readFileSync(join(repoRoot, 'apps', 'desktop', 'electron-builder.yml'), 'utf-8');
    expect(yaml).toMatch(/-\s*from:\s*build\/mobile\s*\n\s*to:\s*mobile/);
    const prepare = readFileSync(join(repoRoot, 'apps', 'desktop', 'scripts', 'prepare-build.mjs'), 'utf-8');
    expect(prepare).toContain('stageMobileBundles');
    expect(prepare).toContain("join(here, '..', 'build')");
  });
});

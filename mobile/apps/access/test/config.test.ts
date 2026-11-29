import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureProtocolBuild } from './fixtures/build.js';

await ensureProtocolBuild();
const app = await import('../src/index.js');
const protocol = await import('@mebular/mobile-protocol');

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'mebular-mas-config-'));
}

test('config file + environment overrides, secrets stay out of summary', async () => {
  const root = await tempDir();
  try {
    const stateDir = join(root, 'state');
    const configFile = join(root, 'config.json');
    await writeFile(configFile, JSON.stringify({
      stateDir,
      daemon: { baseUrl: 'http://127.0.0.1:7000', accessToken: 'file-access-token' },
      mcp: { token: 'file-mcp-token' },
      relay: { urls: ['https://relay.file'] },
      lan: { enabled: false, port: 0 },
      access: { namespace: 'tasks' },
    }));
    const env = {
      HOME: root,
      MEBULAR_MAS_STATE_DIR: stateDir,
      MEBULAR_MAS_DAEMON_URL: 'http://127.0.0.1:7331',
      MEBULAR_MAS_MCP_TOKEN: 'env-mcp-token',
      MEBULAR_MAS_ACCESS_TOKEN: 'env-access-token',
      MEBULAR_MAS_RELAY_URLS: 'https://relay.one, https://relay.two',
      MEBULAR_MAS_NETWORK_NAME: 'Env Network',
    };
    const config = await app.loadMasConfig({ env, configFile });
    assert.equal(config.stateDir, stateDir);
    assert.equal(config.daemon.baseUrl, 'http://127.0.0.1:7331');
    assert.equal(config.daemon.accessToken, 'env-access-token');
    assert.equal(config.mcp.url, 'http://127.0.0.1:7331/mcp');
    assert.equal(config.mcp.token, 'env-mcp-token');
    assert.deepEqual(config.relay.urls, ['https://relay.one', 'https://relay.two']);
    assert.equal(config.network.name, 'Env Network');
    assert.equal(config.access.namespace, 'tasks');
    const summary = JSON.stringify(app.describeConfig(config));
    assert.doesNotMatch(summary, /env-mcp-token|env-access-token|file-access-token/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('network identity comes from the daemon public master-key file only', async () => {
  const root = await tempDir();
  try {
    const master = await protocol.generateEd25519KeyPair();
    const keyFile = join(root, 'user-master-key.json');
    await writeFile(keyFile, JSON.stringify({
      publicKey: Buffer.from(protocol.hexToBytes(master.publicKey)).toString('base64'),
      // A real root key file would also contain privateKeyPkcs8. The MAS must
      // only read `publicKey`, so including it here proves we ignore the rest.
      privateKeyPkcs8: 'not-used-by-mas',
    }));
    const config = await app.loadMasConfig({
      configFile: join(root, 'missing.json'),
      env: {
        HOME: root,
        MEBULAR_MAS_STATE_DIR: join(root, 'state'),
        MEBULAR_MAS_MASTER_KEY_FILE: keyFile,
        MEBULAR_MAS_NETWORK_NAME: 'Home',
      },
    });
    const network = await app.resolveNetworkIdentity(config);
    const expectedId = await protocol.sha256Hex(protocol.hexToBytes(master.publicKey));
    const expectedKey = protocol.bytesToBase64Url(protocol.hexToBytes(master.publicKey));
    assert.equal(network.id, expectedId);
    assert.equal(network.masterPublicKey, expectedKey);
    assert.equal(network.fingerprint, expectedId.slice(0, 32).match(/.{4}/g)!.join('-'));
    assert.equal(network.name, 'Home');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('MAS identity persists with private permissions and reuses the same keys', async () => {
  const root = await tempDir();
  try {
    const first = await app.loadOrCreateMasIdentity(root);
    const second = await app.loadOrCreateMasIdentity(root);
    assert.equal(first.id, second.id);
    assert.equal(first.signPublicKey, second.signPublicKey);
    assert.equal(first.encPublicKey, second.encPublicKey);
    assert.equal(app.isP256PublicKey(first.signPublicKey), true);
    assert.equal(app.isP256PublicKey(first.encPublicKey), true);
    if (process.platform !== 'win32') {
      const mode = (await stat(join(root, 'mas-identity.json'))).mode & 0o777;
      assert.equal(mode, 0o600);
    }
    const stored = JSON.parse(await readFile(join(root, 'mas-identity.json'), 'utf-8'));
    assert.equal(typeof stored.sign.privateKey.d, 'string');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('invalid configuration fails with a MobileError code', async () => {
  const root = await tempDir();
  try {
    const configFile = join(root, 'config.json');
    await writeFile(configFile, JSON.stringify({ access: { namespace: 'bad/namespace' } }));
    await assert.rejects(
      () => app.loadMasConfig({ configFile, env: { HOME: root, MEBULAR_MAS_STATE_DIR: join(root, 'state') } }),
      (error: unknown) => (error as { code?: string }).code === 'BAD_REQUEST',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

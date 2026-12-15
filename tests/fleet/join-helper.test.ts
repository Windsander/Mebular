// Mobile v1 PR 2：`joinWithIssuedCertificate` —— 用**已签发**证书安装身份（不兑换令牌）。
// 覆盖身份/主密钥/配置/权限/订阅/地址簿，以及已有身份、目录占用、无效证书链、私钥不匹配。
import { describe, it, expect, jest } from '@jest/globals';
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdentityManager, Mebular, bytesToHex, derivePeerIdHex, hexToBytes } from '@mebular/core';
import {
  fleetConfigPath,
  joinWithIssuedCertificate,
  loadFleetConfig,
  namespaceSubscriptions,
  offlineMebularOptions,
  onboardDevice,
  readMasterKeyFile,
  type JoinWithIssuedCertificateInput,
} from '../../packages/fleet/src/index.js';
import { installLegacyWriteCompat } from '../helpers/legacy-write-compat.js';
installLegacyWriteCompat();
jest.setTimeout(60000);

const AGENTS = [{ name: 'echo', kind: 'echo' as const }];
const INVITER_MULTIADDR = '/ip4/127.0.0.1/tcp/4001/p2p/inviter-peer';

interface InviterFixture {
  app: Mebular;
  masterPublicKey: string;
  dir: string;
}

interface IssuedFixture {
  input: Omit<JoinWithIssuedCertificateInput, 'dir'>;
  privateKeyPkcs8: string;
}

async function makeInviter(dir: string): Promise<InviterFixture> {
  await onboardDevice({ dir, device: 'device-A', agents: AGENTS });
  const config = await loadFleetConfig(fleetConfigPath(dir));
  const encryption = await readMasterKeyFile(config.masterKeyFile);
  const app = new Mebular(offlineMebularOptions(config, encryption) as never);
  await app.initialize();
  return { app, masterPublicKey: bytesToHex(encryption.userMasterKey), dir };
}

/** 预签发 B 设备的委派证书；私钥只在测试调用方与 helper 之间传递。 */
async function issueFor(
  inviter: InviterFixture,
  device = 'device-B',
): Promise<IssuedFixture> {
  const im = new IdentityManager();
  const deviceKey = await im.generateDeviceKey(device, device.toUpperCase());
  const issued = await inviter.app.identity.issueDelegatedCertificateFor(
    device,
    bytesToHex(deviceKey.publicKey),
    'device-A',
  );
  const privateKeyPkcs8 = await IdentityManager.exportPrivateKey(deviceKey.privateKey);
  return {
    privateKeyPkcs8,
    input: {
      device,
      deviceName: device.toUpperCase(),
      namespace: 'tasks',
      certificate: issued.certificate,
      certificateChain: issued.certificateChain,
      masterPublicKey: inviter.masterPublicKey,
      devicePrivateKeyPkcs8: privateKeyPkcs8,
      inviterDeviceId: 'device-A',
      inviterMultiaddrs: [INVITER_MULTIADDR],
      relaySeeds: ['/ip4/203.0.113.9/tcp/4001/p2p/relayZ'],
      agents: AGENTS,
      listen: '/ip4/127.0.0.1/tcp/0',
    },
  };
}

async function missing(...paths: string[]): Promise<void> {
  for (const path of paths) await expect(access(path)).rejects.toThrow();
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

describe('joinWithIssuedCertificate（已签发证书安装）', () => {
  it('落盘身份/主公钥/配置，权限 0600/0700，声明订阅并写地址簿 hints', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fleet-join-helper-'));
    let inviter: InviterFixture | undefined;
    try {
      inviter = await makeInviter(join(root, 'A'));
      const issued = await issueFor(inviter);
      const dir = join(root, 'B');

      const result = await joinWithIssuedCertificate({ dir, ...issued.input });
      expect(result).toMatchObject({
        device: 'device-B',
        dir,
        peer: 'device-A',
        namespace: 'tasks',
        alreadyJoined: false,
        inviterDeviceId: 'device-A',
      });
      expect(result.hinted).toBeGreaterThan(0);

      // 身份：叶证书 + A→B 链 + 设备私钥；但主密钥文件**无主私钥**。
      const identity = JSON.parse(await readFile(join(dir, 'store.jsonl.identity.json'), 'utf-8')) as {
        deviceId: string;
        deviceName: string;
        publicKeyHex: string;
        certificate: { deviceId: string; issuer?: { deviceId: string } };
        certificateChain: unknown[];
        privateKeyPkcs8?: string;
      };
      expect(identity.deviceId).toBe('device-B');
      expect(identity.deviceName).toBe('DEVICE-B');
      expect(identity.publicKeyHex).toBe(issued.input.certificate.devicePublicKey);
      expect(identity.certificate.deviceId).toBe('device-B');
      expect(identity.certificate.issuer?.deviceId).toBe('device-A');
      expect(identity.certificateChain).toEqual(issued.input.certificateChain);
      expect(identity.privateKeyPkcs8).toBe(issued.privateKeyPkcs8);

      const master = await readMasterKeyFile(join(dir, 'master-key.json'));
      expect(master.userMasterPrivateKey).toBeUndefined();
      expect(bytesToHex(master.userMasterKey)).toBe(inviter.masterPublicKey);

      const config = await loadFleetConfig(fleetConfigPath(dir));
      expect(config.device).toBe('device-B');
      expect(config.namespace).toBe('tasks');
      expect(config.peers).toEqual([{ device: 'device-A', addr: INVITER_MULTIADDR }]);

      // 订阅：与 joinWithToken 同一后半段（onboard + declare）。
      const subscriptions = await namespaceSubscriptions(dir);
      expect(subscriptions.active).toBe(true);
      expect(subscriptions.subscribers).toContain('device-B');

      // 地址簿：deviceId 键 + 由 inviter 公钥派生的 peerId 键 + relay seeds。
      const peers = JSON.parse(await readFile(join(dir, 'net', 'peers.json'), 'utf-8')) as Record<
        string,
        Array<{ address: string; source: string }>
      >;
      const inviterKey = issued.input.certificate.issuer?.publicKey;
      expect(inviterKey).toBeDefined();
      const derivedKey = derivePeerIdHex(hexToBytes(inviterKey!));
      expect(peers['device-A']?.[0]?.address).toBe(INVITER_MULTIADDR);
      expect(peers[derivedKey]?.[0]?.source).toBe('paired');
      expect(peers['__relay-seeds__']?.[0]?.address).toBe('/ip4/203.0.113.9/tcp/4001/p2p/relayZ');

      if (process.platform !== 'win32') {
        expect((await stat(dir)).mode & 0o777).toBe(0o700);
        expect((await stat(join(dir, 'store.jsonl.identity.json'))).mode & 0o777).toBe(0o600);
        expect((await stat(join(dir, 'master-key.json'))).mode & 0o777).toBe(0o600);
        expect((await stat(fleetConfigPath(dir))).mode & 0o777).toBe(0o600);
        expect((await stat(join(dir, 'net', 'peers.json'))).mode & 0o777).toBe(0o600);
      }

      // 返回值是摘要，不包含设备私钥或主公钥私钥材料。
      expect(JSON.stringify(result)).not.toContain(issued.privateKeyPkcs8);
      expect(JSON.stringify(result)).not.toContain('PRIVATE KEY');
    } finally {
      await inviter?.app.shutdown();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    }
  });

  it('已有配置：同设备幂等重跑不覆盖身份；不同设备拒绝占用', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fleet-join-helper-existing-'));
    let inviter: InviterFixture | undefined;
    try {
      inviter = await makeInviter(join(root, 'A'));
      const dir = join(root, 'B');
      const first = await issueFor(inviter);
      await joinWithIssuedCertificate({ dir, ...first.input });
      const identityPath = join(dir, 'store.jsonl.identity.json');
      const originalIdentity = await readFile(identityPath, 'utf-8');

      // 重复响应（甚至携带无效新证书）必须被忽略；身份文件逐字节不变。
      const duplicate = await issueFor(inviter);
      const tampered = {
        ...duplicate.input,
        certificate: { ...duplicate.input.certificate, signature: 'AAAA' },
        certificateChain: [
          { ...duplicate.input.certificateChain[0]!, signature: 'AAAA' },
          ...duplicate.input.certificateChain.slice(1),
        ],
      };
      const again = await joinWithIssuedCertificate({ dir, ...tampered });
      expect(again.alreadyJoined).toBe(true);
      expect(again.device).toBe('device-B');
      expect(await readFile(identityPath, 'utf-8')).toBe(originalIdentity);

      const occupied = await issueFor(inviter, 'device-X');
      await expect(joinWithIssuedCertificate({ dir, ...occupied.input })).rejects.toThrow(/已被设备 device-B/);
      expect(await readFile(identityPath, 'utf-8')).toBe(originalIdentity);
    } finally {
      await inviter?.app.shutdown();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    }
  });

  it('已有身份但无配置：同设备复用身份；不同设备 IDENTITY_MISMATCH', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fleet-join-helper-identity-'));
    let inviter: InviterFixture | undefined;
    try {
      inviter = await makeInviter(join(root, 'A'));
      const issued = await issueFor(inviter);

      const mismatchDir = join(root, 'mismatch');
      await mkdir(mismatchDir, { recursive: true });
      await writeFile(join(mismatchDir, 'store.jsonl.identity.json'), JSON.stringify({ deviceId: 'device-Y' }), { mode: 0o600 });
      await expect(joinWithIssuedCertificate({ dir: mismatchDir, ...issued.input })).rejects.toMatchObject({
        code: 'IDENTITY_MISMATCH',
      });
      await missing(
        join(mismatchDir, 'master-key.json'),
        fleetConfigPath(mismatchDir),
      );

      // 同设备：先完成一次安装，再删除 fleet.config → 复用已有身份补配置，绝不重写身份/主密钥。
      const reuseDir = join(root, 'reuse');
      await joinWithIssuedCertificate({ dir: reuseDir, ...issued.input });
      const reuseIdentity = await readFile(join(reuseDir, 'store.jsonl.identity.json'), 'utf-8');
      await rm(fleetConfigPath(reuseDir), { force: true });
      // 无效新证书在「复用身份」路径被忽略（已有身份是唯一权威）。
      await joinWithIssuedCertificate({
        dir: reuseDir,
        ...issued.input,
        certificate: { ...issued.input.certificate, signature: 'AAAA' },
        certificateChain: [
          { ...issued.input.certificateChain[0]!, signature: 'AAAA' },
          ...issued.input.certificateChain.slice(1),
        ],
      });
      expect(await readFile(join(reuseDir, 'store.jsonl.identity.json'), 'utf-8')).toBe(reuseIdentity);
      expect((await loadFleetConfig(fleetConfigPath(reuseDir))).device).toBe('device-B');
    } finally {
      await inviter?.app.shutdown();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    }
  });

  it('无效证书链：CERTIFICATE_CHAIN_INVALID，且不写身份/主密钥/配置', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fleet-join-helper-chain-'));
    let inviter: InviterFixture | undefined;
    try {
      inviter = await makeInviter(join(root, 'A'));
      const issued = await issueFor(inviter);
      const dir = join(root, 'B');
      const badLeaf = { ...issued.input.certificate, signature: 'AAAA' };
      const badInput: JoinWithIssuedCertificateInput = {
        dir,
        ...issued.input,
        certificate: badLeaf,
        certificateChain: [badLeaf, ...issued.input.certificateChain.slice(1)],
      };
      await expect(joinWithIssuedCertificate(badInput)).rejects.toMatchObject({
        code: 'CERTIFICATE_CHAIN_INVALID',
      });
      await missing(
        join(dir, 'store.jsonl.identity.json'),
        join(dir, 'master-key.json'),
        fleetConfigPath(dir),
        join(dir, 'net', 'peers.json'),
      );

      // 证书主体与 --device 不一致同样 fail closed。
      const mismatch = await issueFor(inviter, 'device-Z');
      await expect(joinWithIssuedCertificate({
        dir: join(root, 'C'),
        ...mismatch.input,
        device: 'device-C',
      })).rejects.toMatchObject({ code: 'CERTIFICATE_SUBJECT_MISMATCH' });
    } finally {
      await inviter?.app.shutdown();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    }
  });

  it('私钥与证书不匹配 / 缺少私钥：拒绝写身份', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fleet-join-helper-key-'));
    let inviter: InviterFixture | undefined;
    try {
      inviter = await makeInviter(join(root, 'A'));
      const issued = await issueFor(inviter);
      const other = await new IdentityManager().generateDeviceKey('device-B', 'other');
      const otherKey = await IdentityManager.exportPrivateKey(other.privateKey);

      const dir = join(root, 'B');
      await expect(joinWithIssuedCertificate({
        dir,
        ...issued.input,
        devicePrivateKeyPkcs8: otherKey,
      })).rejects.toMatchObject({ code: 'IDENTITY_PRIVATE_KEY_MISMATCH' });
      await missing(
        join(dir, 'store.jsonl.identity.json'),
        join(dir, 'master-key.json'),
        fleetConfigPath(dir),
      );

      const noKeyDir = join(root, 'C');
      await expect(joinWithIssuedCertificate({
        dir: noKeyDir,
        ...issued.input,
        devicePrivateKeyPkcs8: undefined,
      })).rejects.toMatchObject({ code: 'IDENTITY_PRIVATE_KEY_REQUIRED' });
      await missing(join(noKeyDir, 'store.jsonl.identity.json'), fleetConfigPath(noKeyDir));
    } finally {
      await inviter?.app.shutdown();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    }
  });

  it('daemon 选项：与令牌 join 相同的 delegated 守护 home', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fleet-join-helper-daemon-'));
    let inviter: InviterFixture | undefined;
    try {
      inviter = await makeInviter(join(root, 'A'));
      const issued = await issueFor(inviter);
      const dir = join(root, 'B');
      const daemonPort = await freePort();
      const joinPort = await freePort();
      const result = await joinWithIssuedCertificate({
        dir,
        ...issued.input,
        daemon: true,
        daemonPort,
        joinPort,
        installDaemon: async () => ({ installed: true }),
      });
      expect(result.daemon).toEqual({ endpoint: `http://127.0.0.1:${daemonPort}`, installed: true });

      const daemonConfig = JSON.parse(await readFile(join(dir, 'config.json'), 'utf-8')) as {
        identity: { mode: string };
        encryption: { userMasterPublicKeyFile: string };
        network: { peers: Array<{ device: string }> };
      };
      expect(daemonConfig.identity.mode).toBe('delegated');
      expect(daemonConfig.encryption.userMasterPublicKeyFile).toBe(join(dir, 'user-master-key.json'));
      expect(daemonConfig.network.peers[0]?.device).toBe('device-A');
      const publicOnly = JSON.parse(await readFile(join(dir, 'user-master-key.json'), 'utf-8')) as {
        privateKeyPkcs8?: string;
      };
      expect(publicOnly.privateKeyPkcs8).toBeUndefined();
    } finally {
      await inviter?.app.shutdown();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    }
  });

  it('目录冲突（dir 是文件）拒绝，不破坏原文件', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fleet-join-helper-conflict-'));
    let inviter: InviterFixture | undefined;
    try {
      inviter = await makeInviter(join(root, 'A'));
      const issued = await issueFor(inviter);
      const file = join(root, 'not-a-dir');
      await writeFile(file, 'keep-me', 'utf-8');
      await expect(joinWithIssuedCertificate({ dir: file, ...issued.input })).rejects.toThrow();
      expect(await readFile(file, 'utf-8')).toBe('keep-me');
    } finally {
      await inviter?.app.shutdown();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    }
  });
});

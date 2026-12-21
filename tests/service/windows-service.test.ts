// #416：Windows Task Scheduler XML / 编码 / 当前用户作用域 / 失败显式化 / 状态语义测试。
import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import {
  encodeWindowsTaskXml,
  manifestPath,
  installService,
  resolveWindowsUserId,
  runServiceCli,
  serviceStatus,
  unitFilePath,
  windowsRestartInterval,
  windowsTaskXml,
  writeHeartbeat,
  type RunCommand,
  type RunResult,
  type ServiceDescriptor,
  type UnitSpec,
} from '../../packages/service/src/index.js';

const TEST_USER = 'S-1-5-21-111-222-333-1001';
const spec: UnitSpec = {
  kind: 'mebular-serve',
  label: 'com.mebular.mebular-serve.test',
  execPath: 'C:\\Program Files\\Mebular\\node.exe',
  args: ['C:\\Users\\alice\\.mebular\\cli\\mebular.mjs', 'serve'],
  workingDir: 'C:\\Users\\alice',
  stdoutLog: 'C:\\Users\\alice\\.mebular\\services\\logs\\mebular-serve.out.log',
  stderrLog: 'C:\\Users\\alice\\.mebular\\services\\logs\\mebular-serve.err.log',
  sha: 's',
  autostart: true,
  windowsUserId: TEST_USER,
};

describe('Windows Task Scheduler XML（#416）', () => {
  it('RestartOnFailure interval 合法：最小 PT1M、按分钟取整、上限 31 天', () => {
    expect(windowsRestartInterval()).toBe('PT1M');
    expect(windowsRestartInterval(10)).toBe('PT1M');
    expect(windowsRestartInterval(0)).toBe('PT1M');
    expect(windowsRestartInterval(-5)).toBe('PT1M');
    expect(windowsRestartInterval(60)).toBe('PT1M');
    expect(windowsRestartInterval(90)).toBe('PT2M');
    expect(windowsRestartInterval(31 * 24 * 3600 * 2)).toBe('PT44640M');
    expect(windowsRestartInterval(Number.NaN)).toBe('PT1M');
  });

  it('XML 为当前用户作用域：LogonTrigger/Principal 均带 UserId，PT1M，no PT10S，缺失身份 fail-closed', () => {
    const xml = windowsTaskXml(spec);
    expect(xml).toContain('<LogonTrigger>');
    expect(xml).toContain(`<UserId>${TEST_USER}</UserId>`);
    expect(xml.match(new RegExp(`<UserId>${TEST_USER}</UserId>`, 'g'))).toHaveLength(2);
    expect(xml).toContain('<Interval>PT1M</Interval>');
    expect(xml).not.toContain('PT10S');
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>');
    expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>');

    const noAuto = windowsTaskXml({ ...spec, autostart: false });
    expect(noAuto).not.toContain('<LogonTrigger>');
    expect(noAuto).toContain(`<UserId>${TEST_USER}</UserId>`);
    expect(() => windowsTaskXml({ ...spec, windowsUserId: undefined })).toThrow(/windowsUserId/);

    const escaped = windowsTaskXml({ ...spec, windowsUserId: 'DOMAIN\\a&b<c>"d' });
    expect(escaped).toContain('<UserId>DOMAIN\\a&amp;b&lt;c&gt;&quot;d</UserId>');
  });

  it('execPath 含空格时 Arguments 仍正确（不残留引号）', () => {
    const xml = windowsTaskXml({
      ...spec,
      execPath: 'C:\\Program Files\\Mebular\\node.exe',
      args: ['C:\\test dir\\marker.mjs', 'serve'],
    });
    expect(xml).toContain('<Command>C:\\Program Files\\Mebular\\node.exe</Command>');
    expect(xml).toContain('<Arguments>&quot;C:\\test dir\\marker.mjs&quot; serve</Arguments>');
  });

  it('UTF-16LE BOM 编码：FF FE + 单个 BOM + UTF-16LE 内容', () => {
    const xml = windowsTaskXml(spec);
    const bytes = encodeWindowsTaskXml(xml);
    expect([...bytes.subarray(0, 4)]).toEqual([0xff, 0xfe, 0x3c, 0x00]);
    expect(bytes.subarray(2).toString('utf16le')).toBe(xml);
    // 已有 BOM 的输入不会写双 BOM
    const withBom = encodeWindowsTaskXml(`\uFEFF${xml}`);
    expect([...withBom.subarray(0, 4)]).toEqual([0xff, 0xfe, 0x3c, 0x00]);
    expect(withBom.length).toBe(bytes.length);
    expect(() => encodeWindowsTaskXml('')).toThrow(/non-empty/);
  });

  it('resolveWindowsUserId：显式优先；whoami CSV 解析 SID；环境 fallback', () => {
    expect(resolveWindowsUserId({ explicit: '  S-1-5-21-EXPLICIT  ' })).toBe('S-1-5-21-EXPLICIT');
    const sidRun: RunCommand = () => ({
      code: 0,
      stdout: '"TESTPC\\alice","S-1-5-21-9-8-7-1001"\r\n',
      stderr: '',
    });
    expect(resolveWindowsUserId({ run: sidRun })).toBe('S-1-5-21-9-8-7-1001');
    const failedRun: RunCommand = () => ({ code: 1, stdout: '', stderr: 'whoami failed' });
    expect(resolveWindowsUserId({
      env: { USERDOMAIN: 'TESTDOM', USERNAME: 'alice' } as NodeJS.ProcessEnv,
      run: failedRun,
    })).toBe('TESTDOM\\alice');
  });
});

describe('Windows install/status 行为（#416）', () => {
  let instanceHome: string;
  let serviceHome: string;
  let descriptor: ServiceDescriptor;

  beforeEach(async () => {
    instanceHome = await mkdtemp(join(os.tmpdir(), 'win-svc-instance-'));
    serviceHome = await mkdtemp(join(os.tmpdir(), 'win-svc-home-'));
    descriptor = {
      kind: 'mebular-serve',
      args: ['/opt/cli.js', 'serve'],
      heartbeatDir: instanceHome,
      workingDir: instanceHome,
    };
  });

  afterEach(async () => {
    await rm(instanceHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
    await rm(serviceHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 });
  });

  function makeRunner(options: {
    create?: RunResult;
    run?: RunResult;
    end?: RunResult;
    query?: RunResult;
    heartbeatOnRun?: boolean;
    whoami?: RunResult;
  } = {}) {
    const calls: string[][] = [];
    const run: RunCommand = (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === 'whoami') {
        return options.whoami ?? {
          code: 0,
          stdout: '"TESTPC\\alice","S-1-5-21-9-8-7-1001"\r\n',
          stderr: '',
        };
      }
      if (cmd === 'schtasks') {
        if (args[0] === '/Create') return options.create ?? { code: 0, stdout: 'SUCCESS', stderr: '' };
        if (args[0] === '/Run') {
          if (options.heartbeatOnRun) {
            writeHeartbeat(instanceHome, { role: 'mebular-serve', sha: 's', now: Date.now() + 10 });
          }
          return options.run ?? { code: 0, stdout: 'SUCCESS', stderr: '' };
        }
        if (args[0] === '/End') return options.end ?? { code: 0, stdout: 'SUCCESS', stderr: '' };
        if (args[0] === '/Query') return options.query ?? { code: 0, stdout: 'TaskName', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    return { calls, run };
  }

  async function installWith(run: RunCommand, extra: Record<string, unknown> = {}) {
    return installService(descriptor, {
      platform: 'win32',
      home: serviceHome,
      run,
      sha: 's',
      windowsUserId: TEST_USER,
      verifyTimeoutMs: 200,
      verifyIntervalMs: 5,
      ...extra,
    });
  }

  it('安装成功：写 UTF-16LE BOM XML 与 registration manifest；/Run 后新心跳 -> started:true', async () => {
    const rec = makeRunner({ heartbeatOnRun: true });
    const res = await installWith(rec.run);
    expect(res.ok).toBe(true);
    expect(res.registered).toBe(true);
    expect(res.started).toBe(true);
    const xmlBytes = await readFile(res.unitPath);
    expect([...xmlBytes.subarray(0, 2)]).toEqual([0xff, 0xfe]);
    const xml = xmlBytes.subarray(2).toString('utf16le');
    expect(xml).toContain(`<UserId>${TEST_USER}</UserId>`);
    expect(xml).toContain('<Interval>PT1M</Interval>');
    const manifest = JSON.parse(await readFile(res.manifestPath, 'utf-8'));
    expect(manifest.registration).toMatchObject({ backend: 'scheduled-task' });
    expect(typeof manifest.registration.verifiedAt).toBe('string');
    expect(rec.calls.some((c) => c[0] === 'schtasks' && c[1] === '/Create')).toBe(true);
    expect(rec.calls.some((c) => c[0] === 'schtasks' && c[1] === '/Run')).toBe(true);
  });

  it('/Create 失败：显式 ok:false/registered:false、真实 stderr、无 manifest/XML 残留；CLI exit 1', async () => {
    const rec = makeRunner({ create: { code: 1, stdout: '', stderr: 'ERROR: Access is denied.' } });
    const res = await installWith(rec.run);
    expect(res.ok).toBe(false);
    expect(res.registered).toBe(false);
    expect(res.started).toBe(false);
    expect(res.error).toBe('task_register_failed');
    expect(res.startError).toContain('Access is denied');
    expect(res.manual).toMatch(/Windows/);
    expect(existsSync(res.unitPath)).toBe(false);
    expect(existsSync(res.manifestPath)).toBe(false);

    const lines: string[] = [];
    const cliRun = makeRunner({ create: { code: 1, stdout: '', stderr: 'ERROR: Access is denied.' } }).run;
    const code = runServiceCli({
      descriptors: [descriptor],
      argv: ['install', 'mebular-serve', '--sha', 's'],
      home: serviceHome,
      platform: 'win32',
      run: cliRun,
      out: (line) => lines.push(line),
    });
    expect(code).toBe(1);
    const cliResult = JSON.parse(lines.join('\n'));
    expect(cliResult).toMatchObject({ ok: false, registered: false, error: 'task_register_failed' });
  });

  it('/Create 失败时恢复旧 XML 字节与旧 manifest（不产生半安装）', async () => {
    const xmlPath = unitFilePath('win32', spec, serviceHome);
    const manifestFile = manifestPath('mebular-serve', serviceHome);
    await mkdir(join(serviceHome, '.mebular', 'services', 'tasks'), { recursive: true });
    const oldXml = encodeWindowsTaskXml('<old/>');
    const oldManifest = '{"old":true}';
    await writeFile(xmlPath, oldXml);
    await writeFile(manifestFile, oldManifest);
    const rec = makeRunner({ create: { code: 1, stdout: '', stderr: 'Access denied' } });
    const res = await installWith(rec.run);
    expect(res.ok).toBe(false);
    expect(await readFile(xmlPath)).toEqual(oldXml);
    expect(await readFile(manifestFile, 'utf-8')).toBe(oldManifest);
  });

  it('/Create 成功但 /Run 失败或心跳超时：registered:true, started:false + startError，不谎报成功', async () => {
    const runFail = await installWith(makeRunner({
      run: { code: 1, stdout: '', stderr: 'ERROR: Run denied.' },
    }).run);
    expect(runFail.ok).toBe(true);
    expect(runFail.registered).toBe(true);
    expect(runFail.started).toBe(false);
    expect(runFail.startError).toContain('/Run');
    expect(runFail.startError).toContain('Run denied');
    expect(existsSync(runFail.manifestPath)).toBe(true);

    const timeout = await installWith(makeRunner({}).run);
    expect(timeout.ok).toBe(true);
    expect(timeout.registered).toBe(true);
    expect(timeout.started).toBe(false);
    expect(timeout.startError).toContain('心跳');
  });

  it('--no-autostart：注册后 /Run + /End（不等待心跳）', async () => {
    const rec = makeRunner({});
    const res = await installWith(rec.run, { autostart: false });
    expect(res.ok).toBe(true);
    expect(res.registered).toBe(true);
    expect(res.started).toBe(true);
    expect(rec.calls.some((c) => c[0] === 'schtasks' && c[1] === '/End')).toBe(true);
  });

  it('serviceStatus 区分 installed / registered / running；Windows running 看新鲜心跳', async () => {
    const rec = makeRunner({ query: { code: 1, stdout: '', stderr: 'ERROR: task not found' } });
    const noFiles = serviceStatus(descriptor, { platform: 'win32', home: serviceHome, run: rec.run });
    expect(noFiles).toMatchObject({ installed: false, registered: false, running: false });
    expect(noFiles.registration).toMatchObject({ mechanism: 'scheduled-task', verified: false });

    const installed = await installWith(makeRunner({ heartbeatOnRun: true }).run);
    // 模拟旧/失败残留：文件存在但任务查询失败 -> installed-not-registered
    const stale = serviceStatus(descriptor, { platform: 'win32', home: serviceHome, run: rec.run });
    expect(stale.installed).toBe(true);
    expect(stale.registered).toBe(false);
    expect(stale.running).toBe(true); // 心跳仍新鲜
    expect(stale.registration.error).toContain('task not found');

    // 清除心跳：服务已注册（query 0）但进程未活 -> registered_not_running
    await rm(join(instanceHome, 'service.heartbeat'), { force: true });
    const registeredNotRunning = serviceStatus(descriptor, {
      platform: 'win32',
      home: serviceHome,
      run: makeRunner({ query: { code: 0, stdout: 'TaskName', stderr: '' } }).run,
    });
    expect(registeredNotRunning.installed).toBe(true);
    expect(registeredNotRunning.registered).toBe(true);
    expect(registeredNotRunning.running).toBe(false);
    expect(registeredNotRunning.registration).toMatchObject({ mechanism: 'scheduled-task', verified: true });

    writeHeartbeat(instanceHome, { role: 'mebular-serve', sha: 's', now: Date.now() - 60_000 });
    const staleHeartbeat = serviceStatus(descriptor, {
      platform: 'win32',
      home: serviceHome,
      run: makeRunner({ query: { code: 0, stdout: 'TaskName', stderr: '' } }).run,
    });
    expect(staleHeartbeat.registered).toBe(true);
    expect(staleHeartbeat.running).toBe(false);
    expect(installed.unitPath).toBe(unitFilePath('win32', spec, serviceHome));
  });

  it('未知 fallback backend 在 W2 fail-closed（不误报已注册）', async () => {
    const installed = await installWith(makeRunner({ heartbeatOnRun: true }).run);
    const manifest = JSON.parse(await readFile(installed.manifestPath, 'utf-8'));
    manifest.registration = { backend: 'startup-shortcut', verifiedAt: new Date().toISOString() };
    await writeFile(installed.manifestPath, JSON.stringify(manifest, null, 2));
    const status = serviceStatus(descriptor, {
      platform: 'win32',
      home: serviceHome,
      run: makeRunner({ query: { code: 0, stdout: '', stderr: '' } }).run,
    });
    expect(status.registered).toBe(false);
    expect(status.registration).toMatchObject({ mechanism: 'startup-shortcut', verified: false });
    expect(status.registration.error).toContain('unsupported autostart backend');
  });
});

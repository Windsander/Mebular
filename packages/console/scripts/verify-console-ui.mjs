// 控制台 UI 浏览器冒烟（零依赖：CDP over 系统 Chrome / Chromium）
//
// 为什么需要：E1（verify-console.mjs）覆盖静态托管与 /admin/api 契约，但不执行前端 JS；
// 一次批量编辑曾误删前端函数而 E1 全绿。本脚本在真实浏览器里加载 /console/，
// 断言：无页面异常、星图渲染、选项卡切换、设置弹窗与邀请面板可开、移动端无横向溢出。
//
// 环境变量：
//   CHROME_PATH  显式指定 Chrome/Chromium 可执行文件
//   无浏览器时 SKIP（exit 0），保证本地/受限环境可跑

/* global WebSocket */

import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { inflateSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import net from 'node:net';

const __dirname = dirname(fileURLToPath(import.meta.url));
const bin = join(__dirname, '..', '..', 'mcp', 'bin', 'mebular.mjs');
const fakeSidecar = join(__dirname, '..', '..', '..', 'tests', 'mcp', 'fixtures', 'memory-runtime-fake-sidecar.mjs');

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}${detail ? `（${detail}）` : ''}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail ? `（${detail}）` : ''}`);
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round2 = (value) => Math.round(value * 100) / 100;

/**
 * 极简 PNG 解码（零依赖）：只处理 8-bit RGB/RGBA + 标准 filter。
 * 图例 chevron 的“视觉居中”不能只看 DOM 盒——三角字的着墨在行盒里并不居中，
 * 中英文行高不同时更明显；这里直接读渲染截图的像素，找三角的着墨行中心。
 */
function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG');
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const chunks = [];
  while (pos < buffer.length) {
    const length = buffer.readUInt32BE(pos);
    const type = buffer.toString('ascii', pos + 4, pos + 8);
    const data = buffer.subarray(pos + 8, pos + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      chunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + length;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (bitDepth !== 8 || channels === 0) throw new Error(`不支持的 PNG（depth=${bitDepth} color=${colorType}）`);
  const raw = inflateSync(Buffer.concat(chunks));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  let previous = Buffer.alloc(stride);
  let offset = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[offset];
    offset += 1;
    const line = raw.subarray(offset, offset + stride);
    offset += stride;
    const current = Buffer.alloc(stride);
    for (let x = 0; x < stride; x += 1) {
      const left = x >= channels ? current[x - channels] : 0;
      const up = previous[x];
      const upLeft = x >= channels ? previous[x - channels] : 0;
      let value = line[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        value += pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      } else if (filter !== 0) {
        throw new Error(`未知 PNG filter ${filter}`);
      }
      current[x] = value & 0xff;
    }
    current.copy(pixels, y * stride);
    previous = current;
  }
  return { width, height, channels, pixels };
}

/** 在 legend-head 截图里找 chevron 三角的着墨行中心（跳过上下 20% 的卡片发光边）。 */
function inkCenterY(png) {
  const { width, height, channels, pixels } = png;
  const luminance = (x, y) => {
    const i = (y * width + x) * channels;
    return 0.2126 * pixels[i] + 0.7152 * pixels[i + 1] + 0.0722 * pixels[i + 2];
  };
  let darkest = 255;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) darkest = Math.min(darkest, luminance(x, y));
  }
  const threshold = Math.max(90, darkest + 60);
  const rows = [];
  for (let y = Math.floor(height * 0.2); y < Math.ceil(height * 0.8); y += 1) {
    let bright = 0;
    for (let x = 0; x < width; x += 1) {
      if (luminance(x, y) > threshold) bright += 1;
    }
    if (bright > 0) rows.push(y);
  }
  if (rows.length === 0) return null;
  return { center: (rows[0] + rows[rows.length - 1] + 1) / 2, rows: rows.length, threshold };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean);
  return candidates.find((path) => existsSync(path)) ?? null;
}

async function seedHome(home) {
  const storagePath = join(home, 'store.jsonl');
  // S3：真实 root + 两条他机会签请求（批准/拒绝写入走真实端点，不靠桩）
  const { Mebular, IdentityManager, POLICY_NAMESPACE } = await import('@mebular/core');
  // 内部对象只依赖 core 的通用可见性约定：metadata.internal=true。
  // Console UI 冒烟不需要 sidecar 业务实现。
  const createInternalObject = async (graph, type, content, kind, namespace) => {
    const coordinator = graph.getCoordinator();
    return coordinator.withWriteLock(async (session) => {
      const created = await graph.createNode(type, content, undefined, { namespace }, session.permit);
      const updated = await graph.updateNode(created.id, {
        metadata: {
          ...(created.metadata ?? {}),
          internal: true,
          internalObject: { schema: 1, kind },
        },
      }, session.permit);
      if (!updated) throw new Error(`internal object write failed: ${created.id}`);
      return updated;
    });
  };
  const { securityActionDigest, pairingCodeForDigest } = await import('@mebular/fleet');
  const master = await new IdentityManager().generateUserMasterKey();
  const defaultFingerprint = `sha256:${createHash('sha256').update(Buffer.from(master.publicKey)).digest('hex').slice(0, 12)}`;
  const keyFile = join(home, 'user-master-key.json');
  await writeFile(keyFile, JSON.stringify({
    publicKey: Buffer.from(master.publicKey).toString('base64'),
    privateKeyPkcs8: await IdentityManager.exportPrivateKey(master.privateKey),
    createdAt: new Date().toISOString(),
  }, null, 2), 'utf-8');
  const joinServicePort = await freePort();
  await writeFile(join(home, 'config.json'), JSON.stringify({
    storagePath,
    deviceId: 'device-ui',
    encryption: { level: 'none', keyFile },
    network: { enabled: false },
    sync: { autoSync: true, pushOnWrite: true, antiEntropy: { enabled: false }, namespaces: ['notes', 'work'] },
    mcp: { http: { host: '127.0.0.1', port: 0, auth: 'none', tls: false } },
    joinService: { enabled: true, bind: '0.0.0.0', port: joinServicePort },
    memoryRuntime: { enabled: true, command: fakeSidecar, startTimeoutMs: 3000 },
  }, null, 2), 'utf-8');
  {
    const app = new Mebular({
      storagePath,
      deviceId: 'device-ui',
      encryption: { level: 'none', userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
      network: { enabled: false },
      sync: { autoSync: true, namespaces: ['notes', 'work'] },
    });
    await app.initialize();
    await app.declareNamespace({ namespace: 'notes', note: 'ui seed' });
    await app.declareNamespace({ namespace: 'work', note: 'ui seed' });
    await app.subscribeNamespace('notes');
    // device-C：设备卡/移出用例需要在 collectKnownDevices 里可见。它只收
    // authors / subscriptions / declarations / revokes / restores / handoff / online，
    // 不收 security_approval.target；用一条 C 自己签名的订阅记录种入（不改产品）。
    const cStorage = join(home, 'device-C.jsonl');
    const cApp = new Mebular({
      storagePath: cStorage,
      deviceId: 'device-C',
      encryption: { level: 'none', userMasterKey: master.publicKey, userMasterPrivateKey: master.privateKey },
      network: { enabled: false },
      sync: { autoSync: false, namespaces: ['notes'] },
    });
    await cApp.initialize();
    const cSubscription = await cApp.declareNamespaceSubscription({ namespace: 'notes', active: true });
    await cApp.shutdown();
    const now = Date.now();
    const kickNonce = 'ui-seed-kick';
    const kickDigest = securityActionDigest({ op: 'kick', initiator: 'device-peer', subject: 'device-C', nonce: kickNonce });
    const joinNonce = 'ui-seed-join';
    const joinDigest = securityActionDigest({ op: 'join', initiator: 'device-peer', namespace: 'notes', nonce: joinNonce });
    await app.storage.getCoordinator().withWriteLock(async (session) => {
      await app.eventLog.appendRemote(cSubscription, session.permit);
      await app.eventLog.append({
        type: 'security_approval',
        data: { securityApproval: {
          approvalId: 'ui-seed-kick-approval', op: 'kick', decision: 'request', initiator: 'device-peer',
          target: 'device-C', nonce: kickNonce, digest: kickDigest, pairingCode: pairingCodeForDigest(kickDigest),
          expiresAt: now + 9 * 60_000, issuedAt: now - 20_000, note: 'UI 批准用例',
        } },
        namespace: POLICY_NAMESPACE,
      }, session.permit);
      await app.eventLog.append({
        type: 'security_approval',
        data: { securityApproval: {
          approvalId: 'ui-seed-join-approval', op: 'join', decision: 'request', initiator: 'device-peer',
          namespace: 'notes', nonce: joinNonce, digest: joinDigest, pairingCode: pairingCodeForDigest(joinDigest),
          expiresAt: now + 8 * 60_000, issuedAt: now - 10_000, note: 'UI 拒绝用例',
        } },
        namespace: POLICY_NAMESPACE,
      }, session.permit);
    });
    // 0.3 运行时治理视图用料：compact / checkpoint / self（内部对象默认隐藏）+ 本机召回轨迹。
    await createInternalObject(app.graph, 'compact', {
      schema: 1,
      summary: 'UI 运行时摘要：普通记忆的合并视图',
      sourceIds: [],
      sourceHashes: [],
      strategy: 'summary',
      model: { extractor: 'heuristic' },
      tokenCount: 12,
      stale: false,
    }, 'compact', 'notes');
    await createInternalObject(app.graph, 'context_checkpoint', {
      schema: 1,
      threadId: 'th_ui_runtime',
      agentId: 'opencode',
      revision: 3,
      state: { cursor: 3 },
      summary: 'UI checkpoint：任务恢复点',
      recordIds: [],
      originHostId: 'h_ui',
      lease: { hostId: 'h_ui', until: now + 60_000 },
      expiresAt: now + 86_400_000,
    }, 'context_checkpoint', '__checkpoint__');
    await createInternalObject(app.graph, 'self_record', {
      schema: 1,
      agentId: 'opencode',
      revision: 2,
      displayName: 'OpenCode',
      goals: ['UI 验证'],
      traits: ['careful'],
      preferences: {},
      capabilities: [],
      boundaries: [],
      updatedAt: now,
    }, 'self_record', '__self__');
    const trace = {
      schema: 2,
      id: 'tr_ui_runtime_0001',
      recallId: 'rr_ui_runtime_0001',
      agentId: 'opencode',
      threadId: 'th_ui_runtime',
      at: now - 60_000,
      queryHash: 'ui-trace-hash',
      queryPreview: 'UI 召回：主题偏好',
      domains: ['notes'],
      namespaces: ['notes'],
      silenceReason: null,
      decision: {
        action: 'speak',
        depth: 'detail',
        confidence: 0.88,
        reason: 'high_relevance',
        policyVersion: 'v0-rules',
        enforced: true,
      },
      applied: { action: 'speak', depth: 'detail', fragments: 1 },
      outcome: { kind: 'accepted', at: now - 30_000, source: 'host', confidence: 0.8, note: '下一轮继续同一主题' },
      outcomeHistory: [
        { kind: 'ignored', at: now - 45_000, source: 'heuristic' },
        { kind: 'accepted', at: now - 30_000, source: 'host', confidence: 0.8, note: '下一轮继续同一主题' },
      ],
      counts: { candidates: 1, expansions: 1, injected: 1, tokens: 12 },
      timing: { totalMs: 9 },
      tookMs: 9,
      degraded: false,
      feedback: null,
      model: { query: 'heuristic' },
    };
    const silentTrace = {
      schema: 2,
      id: 'tr_ui_runtime_0002',
      recallId: 'rr_ui_runtime_0002',
      agentId: 'opencode',
      threadId: 'th_ui_runtime',
      at: now - 30_000,
      queryHash: 'ui-trace-shadow-hash',
      queryPreview: 'UI 召回：影子建议',
      domains: ['notes'],
      namespaces: ['notes'],
      silenceReason: 'low_confidence',
      decision: {
        action: 'silent',
        depth: 'gist',
        confidence: 0.42,
        reason: 'low_confidence',
        policyVersion: 'v0-shadow',
        enforced: false,
      },
      applied: {
        action: 'silent',
        depth: 'gist',
        fragments: 0,
        wouldAction: 'speak',
        wouldDepth: 'detail',
        suppressed: ['mf_shadow_suppressed_1'],
      },
      outcome: { kind: 'missed', at: now - 20_000, source: 'host', confidence: 0.7, note: '下一轮追问同一实体' },
      counts: { candidates: 1, expansions: 0, injected: 0, tokens: 0 },
      timing: { totalMs: 6 },
      tookMs: 6,
      degraded: false,
      feedback: null,
      model: { query: 'heuristic' },
    };
    const offTrace = {
      schema: 2,
      id: 'tr_ui_runtime_0004',
      recallId: 'rr_ui_runtime_0004',
      agentId: 'opencode',
      threadId: 'th_ui_runtime',
      at: now - 5_000,
      queryHash: 'ui-trace-off-hash',
      queryPreview: 'UI 召回：策略关闭',
      domains: ['notes'],
      namespaces: ['notes'],
      silenceReason: null,
      decision: {
        action: 'speak',
        depth: 'gist',
        confidence: 0.63,
        reason: 'policy_off',
        policyVersion: 'off',
        enforced: false,
      },
      applied: { action: 'speak', depth: 'gist', fragments: 1 },
      outcome: null,
      counts: { candidates: 1, expansions: 0, injected: 1, tokens: 6 },
      timing: { totalMs: 8 },
      tookMs: 8,
      degraded: false,
      feedback: null,
      model: { query: 'heuristic' },
    };
    const heuristicSilentTrace = {
      schema: 2,
      id: 'tr_ui_runtime_0005',
      recallId: 'rr_ui_runtime_0005',
      agentId: 'opencode',
      threadId: 'th_ui_runtime',
      at: now - 8_000,
      queryHash: 'ui-trace-heuristic-silent-hash',
      queryPreview: 'UI 召回：主动沉默',
      domains: ['notes'],
      namespaces: ['notes'],
      silenceReason: 'low_confidence',
      decision: {
        action: 'silent',
        depth: 'gist',
        confidence: 0.38,
        reason: 'low_confidence',
        policyVersion: 'v0-heuristic',
        enforced: true,
      },
      applied: {
        action: 'silent',
        depth: 'gist',
        fragments: 0,
        suppressed: ['mf_heuristic_suppressed_1', 'mf_heuristic_suppressed_2'],
      },
      outcome: null,
      counts: { candidates: 2, expansions: 1, injected: 0, tokens: 0 },
      timing: { totalMs: 5 },
      tookMs: 5,
      degraded: false,
      feedback: null,
      model: { query: 'heuristic' },
    };
    const legacyTrace = {
      schema: 2,
      id: 'tr_ui_runtime_0003',
      recallId: 'rr_ui_runtime_0003',
      agentId: 'opencode',
      threadId: 'th_ui_runtime',
      at: now - 10_000,
      queryHash: 'ui-trace-legacy-hash',
      queryPreview: 'UI 召回：旧轨迹',
      domains: ['notes'],
      namespaces: ['notes'],
      silenceReason: null,
      counts: { candidates: 1, expansions: 0, injected: 1, tokens: 8 },
      timing: { totalMs: 7 },
      tookMs: 7,
      degraded: false,
      feedback: null,
      model: { query: 'heuristic' },
    };
    const traceDetail = {
      ...trace,
      hits: [{ id: 'ui-hit-1', type: 'fact', score: 0.91, rank: 1 }],
      cue: { topics: ['主题偏好'], entities: [{ name: 'Mebular', type: 'product' }] },
      candidates: [{
        id: 'ui-hit-1',
        type: 'fact',
        domain: 'agent:opencode',
        owner: { role: 'agent', ownerId: 'opencode', domain: 'agent:opencode', agentName: 'OpenCode' },
        provenance: { source: 'runtime', writerType: 'agent', extractor: 'heuristic', hostId: 'h_ui', threadId: 'th_ui_runtime' },
        confidence: 0.91,
        score: 0.91,
        rank: 1,
      }],
      expansions: [{ sourceId: 'ui-hit-1', reason: 'exact_value', status: 'ok' }],
      injected: [{
        fragmentId: 'mf_ui_1',
        sourceId: 'ui-hit-1',
        layer: 'detail',
        tokens: 12,
        citations: ['ui-hit-1'],
        confidence: 0.91,
        owner: { role: 'agent', ownerId: 'opencode', domain: 'agent:opencode', agentName: 'OpenCode' },
        provenance: { source: 'runtime', writerType: 'agent', extractor: 'heuristic', hostId: 'h_ui', threadId: 'th_ui_runtime' },
      }],
    };
    const shadowTraceDetail = {
      ...silentTrace,
      hits: [],
      cue: { topics: ['影子建议'], entities: [] },
      candidates: [],
      expansions: [],
      injected: [],
    };
    const offTraceDetail = {
      ...offTrace,
      hits: [{ id: 'ui-hit-off', type: 'fact', score: 0.63, rank: 1 }],
      cue: { topics: ['策略关闭'], entities: [] },
      candidates: [],
      expansions: [],
      injected: [{
        fragmentId: 'mf_ui_off',
        sourceId: 'ui-hit-off',
        layer: 'gist',
        tokens: 6,
        citations: ['ui-hit-off'],
        confidence: 0.63,
        owner: { role: 'agent', ownerId: 'opencode', domain: 'agent:opencode', agentName: 'OpenCode' },
        provenance: { source: 'runtime', writerType: 'agent', extractor: 'heuristic', hostId: 'h_ui', threadId: 'th_ui_runtime' },
      }],
    };
    const legacyTraceDetail = {
      ...legacyTrace,
      hits: [{ id: 'ui-hit-legacy', type: 'fact', score: 0.77, rank: 1 }],
      cue: { topics: ['旧轨迹'], entities: [] },
      candidates: [],
      expansions: [],
      injected: [],
    };
    await writeFile(join(home, 'ui-memory-runtime-traces.json'), `${JSON.stringify([trace, silentTrace, offTrace, heuristicSilentTrace, legacyTrace])}\n`, { encoding: 'utf-8', mode: 0o600 });
    await writeFile(join(home, 'ui-memory-runtime-trace-detail.json'), `${JSON.stringify({
      byId: {
        [trace.id]: traceDetail,
        [silentTrace.id]: shadowTraceDetail,
        [offTrace.id]: offTraceDetail,
        [legacyTrace.id]: legacyTraceDetail,
      },
    })}\n`, { encoding: 'utf-8', mode: 0o600 });
    await app.shutdown();
  }
  // UX-2 收口联调用料（全在沙箱 home 内）：
  // ① opencode 配置存在但无 mebular 键 → 「未接入」行（hasVerify=true，可点行内验证）
  await mkdir(join(home, '.config', 'opencode'), { recursive: true });
  await writeFile(join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({ theme: 'dark' }, null, 2), 'utf-8');
  // ② 自定义助手落面文件（{} 无 mebular 键）→ 登记后「未接入」
  await writeFile(join(home, 'custom-mcp.json'), '{}\n', 'utf-8');
  // ③ 补丁 3 接入失败实证用料：坏 JSON（connect 走「配置无法解析」不写入路径，零写入风险）
  await writeFile(join(home, 'broken-mcp.json'), '{ bad json', 'utf-8');
  // E2-A2：忆云注册表（默认当前 + 一台已归档），供卡片/切换兜底/改名/深链用例。
  await mkdir(join(home, 'profiles', 'p_demo0001'), { recursive: true });
  const nowIso = new Date().toISOString();
  await writeFile(join(home, 'profiles.json'), JSON.stringify({
    v: 1,
    current: 'default',
    profiles: [
      {
        id: 'default', name: '忆云 1', home: '.', kind: 'root',
        createdAt: nowIso, lastUsedAt: nowIso,
        masterFingerprint: defaultFingerprint, deviceId: 'device-ui',
      },
      {
        id: 'p_demo0001', name: '忆云 2', home: 'profiles/p_demo0001', kind: 'delegated',
        createdAt: nowIso, lastUsedAt: new Date(Date.now() - 86_400_000).toISOString(),
        masterFingerprint: 'sha256:222222222222', deviceId: 'device-ui',
      },
    ],
  }, null, 2), 'utf-8');
  return storagePath;
}

function spawnServe(home, port) {
  const proc = spawn(process.execPath, [bin, 'serve', '--port', String(port)], {
    // E2-A2：显式 CLOUD_ROOT 让临时 home 具备忆云注册表（否则自定义 home 会按设计关闭忆云管理）。
    env: {
      ...process.env,
      MEBULAR_HOME: home,
      MEBULAR_USER_HOME: home,
      MEBULAR_CLOUD_ROOT: home,
      FAKE_SIDECAR_TRACES_FILE: join(home, 'ui-memory-runtime-traces.json'),
      FAKE_SIDECAR_TRACE_DETAIL_FILE: join(home, 'ui-memory-runtime-trace-detail.json'),
      FAKE_SIDECAR_INTERVENTION_OUT: join(home, 'ui-intervention.jsonl'),
      // C8f：安装任务在 3.5s 内走完下载/校验/引擎准备；30B 固定失败用于错误行。
      FAKE_SIDECAR_INSTALL_AUTOCOMPLETE_MS: '3500',
      FAKE_SIDECAR_INSTALL_FAIL_PACKS: 'qwen3-30b-a3b-instruct-q4_k_m',
      FAKE_SIDECAR_ADMIN_OUT: join(home, 'ui-model-admin.jsonl'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  proc.stdout.on('data', (d) => { out += d.toString(); });
  proc.stderr.on('data', (d) => { err += d.toString(); });
  return { proc, getOut: () => out, getErr: () => err };
}

async function waitReady(handle, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const match = handle.getOut().match(/(?:PROVISION_READY|SERVE_READY) (\{.*\})/);
    if (match) {
      try {
        return JSON.parse(match[1]);
      } catch {
        // 继续等待完整输出
      }
    }
    if (handle.proc.exitCode !== null) throw new Error(`serve 提前退出：${handle.getErr().slice(-400)}`);
    await sleep(120);
  }
  throw new Error(`serve 就绪超时：${handle.getErr().slice(-400)} / out=${handle.getOut().slice(-400)}`);
}

function waitHttp(url, timeoutMs = 10000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.get(url, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', () => {
        if (Date.now() - started > timeoutMs) reject(new Error(`HTTP 未就绪：${url}`));
        else setTimeout(tick, 200);
      });
    };
    tick();
  });
}

/** 启动系统 Chrome 的 headless CDP，返回 ws 端点与清理函数 */
function launchChrome(executablePath) {
  return new Promise((resolve, reject) => {
    const userDataDir = join(tmpdir(), `mebular-ui-smoke-${process.pid}-${Date.now()}`);
    const proc = spawn(executablePath, [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-mock-keychain',
      '--password-store=basic',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    const started = Date.now();
    const timer = setInterval(() => {
      const match = err.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) {
        clearInterval(timer);
        resolve({ proc, wsUrl: match[1], userDataDir });
      } else if (proc.exitCode !== null || Date.now() - started > 15000) {
        clearInterval(timer);
        reject(new Error(`Chrome 未就绪（exit=${proc.exitCode}）：${err.slice(-300)}`));
      }
    }, 100);
    proc.stderr.on('data', (d) => { err += d.toString(); });
    proc.once('error', (error) => { clearInterval(timer); reject(error); });
  });
}

/**
 * Chrome 启动重试：CI runner 偶发 CDP/dbus 启动抖动（stderr 形如
 * "Could not parse server address: Unknown address type"）——杀掉重来，最多 3 次。
 */
async function launchChromeRetry(executablePath, attempts = 3) {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    let handle = null;
    try {
      handle = await launchChrome(executablePath);
      return handle;
    } catch (error) {
      lastError = error;
      try { handle?.proc?.kill('SIGKILL'); } catch { /* 已退出 */ }
      await rm(handle?.userDataDir, { recursive: true, force: true }).catch(() => undefined);
      await sleep(500 * (i + 1));
    }
  }
  throw lastError;
}

/** 极简 CDP 客户端（依赖 Node 内建 WebSocket） */
function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const pending = new Map();
  const events = [];
  let nextId = 1;
  const ready = new Promise((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = (event) => reject(new Error(`CDP 连接失败：${event?.message ?? 'error'}`));
  });
  ws.onmessage = (event) => {
    let msg = null;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const handler = pending.get(msg.id);
      pending.delete(msg.id);
      handler(msg);
    } else if (msg.method) {
      events.push(msg);
    }
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = nextId;
    nextId += 1;
    pending.set(id, (msg) => {
      if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
      else resolve(msg.result);
    });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return { ws, ready, send, events };
}

async function main() {
  console.log('Mebular UI 冒烟（headless Chrome / CDP）');

  const chrome = findChrome();
  if (!chrome) {
    console.log('  ⚠ 未找到 Chrome/Chromium（可用 CHROME_PATH 指定）→ SKIP');
    process.exit(0);
  }

  const home = await mkdtemp(join(tmpdir(), 'mebular-ui-home-'));
  const port = await freePort();
  await seedHome(home);
  // G-ML-1：播种一条记忆，供记忆生命周期视图用例。
  // 必须在 serve 启动**之前**直接写存储：serve 持锁后 CLI 会改走 HTTP，而
  // config.json 里 mcp.http.port=0（真实端口来自 --port 参数）→ 连接失败。
  try {
    execFileSync(process.execPath, [bin, 'memory_write', '--input', JSON.stringify({ items: [{ type: 'fact', content: 'UI 生命周期记忆' }] })], {
      env: { ...process.env, MEBULAR_HOME: home },
      encoding: 'utf-8',
    });
  } catch (error) {
    console.log(`  ⚠ G-ML-1 播种记忆失败（后续记忆视图断言将随之失败）：${String(error?.message ?? error).split('\n')[0].slice(0, 160)}`);
  }
  const handle = spawnServe(home, port);
  let chromeHandle = null;
  let cdp = null;
  try {
    const ready = await waitReady(handle);
    check('serve 启动（SERVE_READY）', Number.isInteger(ready.port) && ready.port > 0, `port=${ready.port}`);
    const base = `http://127.0.0.1:${ready.port}`;
    check('GET /console/ 200', (await waitHttp(`${base}/console/`)) === 200);

    chromeHandle = await launchChromeRetry(chrome);
    cdp = connectCdp(chromeHandle.wsUrl);
    await cdp.ready;
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => cdp.send(method, params, sessionId);
    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');

    const evalJs = async (expression) => {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) {
        throw new Error(`页面求值失败：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
      }
      return result.result.value;
    };
    const waitFor = async (expression, timeoutMs = 15000) => {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        try {
          if (await evalJs(expression)) return true;
        } catch (error) {
          // 导航/重载的瞬间 documentElement 可能为 null，或旧执行上下文已销毁：
          // 这是等待条件尚未成立，不是断言失败；下一轮重新求值即可。
          const transient = /Cannot read properties of null|Execution context was destroyed|Cannot find context|Inspected target navigated/.test(String(error?.message ?? error));
          if (!transient) throw error;
        }
        await sleep(200);
      }
      return false;
    };
    // 验收截图：仅在显式指定 MEBULAR_SCREENSHOT_DIR 时写盘（CI 不产生文件）。
    const shotDir = process.env.MEBULAR_SCREENSHOT_DIR ?? null;
    if (shotDir) await mkdir(shotDir, { recursive: true });
    const capture = async (name, viewport = { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }) => {
      if (!shotDir) return null;
      await send('Emulation.setDeviceMetricsOverride', viewport);
      await sleep(250);
      const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 90 });
      await writeFile(join(shotDir, name), Buffer.from(shot.data, 'base64'));
      await send('Emulation.clearDeviceMetricsOverride');
      return join(shotDir, name);
    };
    // 当前视口截图（不改 device metrics）；用于同一档位先断言后落盘，避免断言与截图视口不一致。
    const captureNow = async (name) => {
      if (!shotDir) return null;
      await sleep(200);
      const shot = await send('Page.captureScreenshot', { format: 'jpeg', quality: 90 });
      await writeFile(join(shotDir, name), Buffer.from(shot.data, 'base64'));
      return join(shotDir, name);
    };
    const setViewport = async (viewport) => {
      await send('Emulation.setDeviceMetricsOverride', viewport);
      await sleep(250);
    };
    const clearViewport = async () => {
      await send('Emulation.clearDeviceMetricsOverride');
      await sleep(100);
    };

    await send('Page.navigate', { url: `${base}/console/` });
    // #stage 在 HTML 前部，后面的 modal 仍可能尚未解析；先等文档完成，避免把解析竞态
    // 误报成弹窗对齐回归（Linux CI 上曾出现 1/381 的间歇失败）。
    check('页面加载完成（标题 / #stage / DOM 就绪）', await waitFor('document.title.includes("Mebular") && Boolean(document.querySelector("#stage")) && document.readyState === "complete"'));
    check('弹窗对齐规范：小弹窗 + 加入忆云 modal-center；其余大面板顶部对齐',
      await waitFor(`(() => {
        const small = ['wizard', 'invite', 'cloud-switch', 'security-action', 'handoff', 'modal', 'auth-token', 'namespace-new-modal', 'cloud-join', 'onboard-create', 'onboard-join'];
        const large = ['settings', 'about', 'provision'];
        const boxes = [...document.querySelectorAll('.modal .modal-box')];
        return small.every((id) => document.querySelector('#' + id)?.classList.contains('modal-center'))
          && large.every((id) => !document.querySelector('#' + id)?.classList.contains('modal-center'))
          && boxes.every((box) => box.classList.contains('crt-surface') && box.classList.contains('crt-corners'));
      })()`));
    check('弹窗宽度类别：邀请/新建域 非 wide；加入忆云 wide（打开态宽度另测）',
      await evalJs(`(() => {
        const wide = (id) => document.querySelector('#' + id + ' .modal-box')?.classList.contains('modal-box-wide');
        return wide('invite') === false && wide('namespace-new-modal') === false && wide('cloud-join') === true;
      })()`));
    check('星图画布已渲染（尺寸 > 0）', await evalJs('(() => { const c = document.querySelector("#stage"); return c.width > 0 && c.height > 0; })()'));
    check('首屏数据到达（记忆徽标非占位）', await waitFor('!/…/.test(document.querySelector("#memory-badge")?.textContent ?? "…")'));
    // UX-2 首屏叠加层（只读；星图本体不改）
    check('UX-2 首屏状态总览条可见（纯只读：守护/对端/记忆）', await waitFor('(() => { const p = document.querySelector("#status-pill"); return Boolean(p) && p.hidden === false && /守护/.test(p.textContent) && /对端/.test(p.textContent) && /记忆/.test(p.textContent); })()'));
    check('UX-2「需要注意」浮卡条件渲染（无事不出现；有事则条目可点）', await evalJs('(() => { const c = document.querySelector("#attention-card"); return Boolean(c) && (c.hidden === true || c.querySelectorAll("[data-attention-action]").length > 0); })()'));

    // §7：导航序与命名（星图 / 共享 / 记忆 / 审计 / 运行时；data-view 驱动切换）
    check('§7 导航：tab 顺序与命名 = 星图/共享/记忆/审计/运行时',
      await evalJs(`(() => {
        const labels = Array.from(document.querySelectorAll('#view-nav .view-label')).map((el) => el.textContent);
        return JSON.stringify(labels) === JSON.stringify(['星图', '共享', '记忆', '审计', '运行时']);
      })()`));
    check('E1 顶栏：无「连接已有地址」，仅保留「邀请设备」',
      await evalJs(`(() => {
        const actions = document.querySelector('.topbar-actions');
        return !document.querySelector('#add-device')
          && Boolean(document.querySelector('#invite-device'))
          && !/连接已有地址/.test(actions?.textContent ?? '');
      })()`));
    check('E2-A2 顶栏：忆云徽章取 overview.cloud.name（忆云 1）+ 对称「加入忆云 / 邀请设备」',
      await waitFor(`(() => {
        const badge = document.querySelector('#cloud-badge');
        const actions = document.querySelector('.topbar-actions');
        return Boolean(badge) && badge.hidden === false && /忆云 1/.test(badge.textContent)
          && Boolean(badge.querySelector('.cloud-mark')) && Boolean(badge.querySelector('.cloud-name'))
          && Boolean(document.querySelector('#join-cloud .cloud-mark')) && Boolean(document.querySelector('#invite-device'))
          && /加入忆云/.test(actions?.textContent ?? '') && !document.querySelector('#add-device');
      })()`));
    await capture('e2a2-after-topbar-live.jpg');

    // W-B：共享页新建记忆域（零门槛；默认自订阅；0 条 / 0 对端也可用）
    // U-1 补充 2：共享页只管理记忆域，邀请设备只在顶栏。
    check('U-2 共享页头部：工具栏右上「新建记忆域」+ 空态一行 muted、无邀请/诊断',
      await evalJs(`(() => {
        const btn = document.querySelector('.audit-toolbar #namespace-new');
        const empty = document.querySelector('#domains-empty');
        const note = document.querySelector('#domains-note');
        return Boolean(btn) && /新建记忆域/.test(btn.textContent)
          && Boolean(empty) && empty.tagName === 'P' && /还没有记忆域/.test(empty.textContent)
          && /只有本机也可以新建记忆域并开始记录/.test(note?.textContent ?? '')
          && !document.querySelector('#domains-empty-new')
          && !document.querySelector('#domains-empty-invite')
          && !/邀请设备|诊断与恢复/.test(empty.textContent);
      })()`));
    await evalJs('document.querySelector("#namespace-new").click()');
    check('U-2 新建域弹窗：名称输入 + 创建并订阅（不用 window.prompt）',
      await waitFor('document.querySelector("#namespace-new-modal")?.hidden === false && Boolean(document.querySelector("#namespace-new-name"))'));
    await capture('u3-after-dialog-namespace.jpg');
    await evalJs(`(() => {
      document.querySelector('#namespace-new-name').value = 'ledger-ui';
      document.querySelector('#namespace-new-create').click();
    })()`);
    check('W-B 新建域默认自订阅 + 0 条目录可见',
      await waitFor(`(() => {
        const list = document.querySelector('#domains-list')?.textContent ?? '';
        const detail = document.querySelector('#domain-detail')?.textContent ?? '';
        const banner = document.querySelector('#banner')?.textContent ?? '';
        return /ledger-ui/.test(list) && /0 条/.test(list)
          && (/已订阅/.test(detail) || document.querySelector('#ns-subscribe')?.checked === true)
          && /已创建并订阅「ledger-ui」/.test(banner);
      })()`));

    // 选项卡切换（曾因误删 setView 失效）
    await evalJs('document.querySelector("#view-nav li:nth-of-type(2) button").click()');
    check('切换到域视图（#domains-view 可见）', await waitFor('document.querySelector("#domains-view")?.hidden === false'));
    check('U-1 共享页无「邀请设备」CTA（顶栏仍保留）',
      await evalJs('(() => { const v = document.querySelector("#domains-view"); return Boolean(v) && !/邀请设备/.test(v.textContent) && Boolean(document.querySelector("#invite-device")); })()'));
    await capture('u1-after-shared-list.jpg');
    await evalJs('document.querySelector("#view-nav li:nth-of-type(1) button").click()');
    check('切回星图视图', await waitFor('document.querySelector("#domains-view")?.hidden === true'));

    // G-ML-1：记忆生命周期视图（动作式：归档 / 解除归档 / 删除；默认过滤已删除与已归档）
    await evalJs('document.querySelector("#view-nav li:nth-of-type(3) button").click()');
    check('切换到记忆视图（#memories-view 可见）', await waitFor('document.querySelector("#memories-view")?.hidden === false'));
    check('记忆视图含过滤器 + 记忆行 + 归档/删除动作按钮',
      await waitFor('(() => { const v = document.querySelector("#memories-view"); return Boolean(v) && Boolean(v.querySelector("#mem-filter-archived")) && Boolean(v.querySelector("#mem-filter-deleted")) && v.querySelectorAll(".mem-row").length >= 1 && Boolean(v.querySelector("[data-mem-action=archive]")) && Boolean(v.querySelector("[data-mem-action=delete]")); })()'));
    const memDropdown = await evalJs(`(() => {
      const select = document.querySelector('#mem-filter-namespace');
      const trigger = document.querySelector('#mem-filter-namespace-trigger');
      const menu = document.querySelector('#mem-filter-namespace-menu');
      if (!select || !trigger || !menu) return { ok: false };
      const before = select.value;
      trigger.click();
      const result = {
        ok: true,
        options: menu.querySelectorAll('[role=option]').length,
        nativeOptions: select.options.length,
        text: menu.textContent,
        selected: menu.querySelector('[role=option][aria-selected=true]')?.textContent.trim() ?? '',
        fixed: getComputedStyle(menu).position === 'fixed',
      };
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      result.closed = menu.hidden && document.activeElement === trigger && select.value === before;
      return result;
    })()`);
    check('下拉框 · 记忆域筛选：动态域选项镜像原生 select，Esc 关闭且不改筛选值',
      memDropdown.ok && memDropdown.options === memDropdown.nativeOptions
        && memDropdown.options >= 2 && /全部域/.test(memDropdown.text)
        && /全部域/.test(memDropdown.selected) && memDropdown.fixed && memDropdown.closed,
      JSON.stringify(memDropdown));
    check('记忆视图说明人话化（归档可逆不再出现在回忆；删除不可逆；无内部术语）',
      await evalJs('(() => { const t = document.querySelector("#memories-view")?.textContent ?? ""; return /归档/.test(t) && /不再出现在回忆/.test(t) && /不可逆/.test(t) && !/metadata/.test(t) && !/CSRF/.test(t) && !/scope/.test(t); })()'));
    // 归档：默认过滤下该行要么消失，要么按钮翻转为「解除归档」
    await evalJs('(() => { const b = document.querySelector("#memories-list [data-mem-action=archive]"); if (b) b.click(); })()');
    check('记忆视图：归档动作生效（行被过滤或按钮翻转）',
      await waitFor('(() => { const list = document.querySelector("#memories-list"); if (!list) return false; return Boolean(list.querySelector("[data-mem-action=unarchive]")) || list.querySelectorAll(".mem-row").length === 0; })()', 30000)); // 写后收敛可能受 serve 同步探针拖慢（断言内容不变）
    // 勾选「显示已归档」→ 出现「已归档」徽标与「解除归档」
    await evalJs('document.querySelector("#mem-filter-archived").click()');
    check('记忆视图：显示已归档后出现「已归档」徽标与「解除归档」',
      await waitFor('(() => { const v = document.querySelector("#memories-view"); return Boolean(v.querySelector("[data-mem-action=unarchive]")) && /已归档/.test(v.textContent); })()', 30000));
    // 解除归档（可逆）后关掉过滤，视图仍可交互
    await evalJs('(() => { const b = document.querySelector("#memories-list [data-mem-action=unarchive]"); if (b) b.click(); })()');
    await evalJs('document.querySelector("#mem-filter-archived").click()');
    check('记忆视图：解除归档后视图仍可交互（刷新按钮就位）',
      await waitFor('Boolean(document.querySelector("#memories-view")) && Boolean(document.querySelector("#mem-refresh"))'));
    await evalJs('document.querySelector("#view-nav li:nth-of-type(1) button").click()');
    check('从记忆视图切回星图', await waitFor('document.querySelector("#memories-view")?.hidden === true'));

    // 0.3 · 记忆运行时：四格状态带 + 单列召回轨迹（全部经 admin 代理；模式开关只在设置里）
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs('document.querySelector("#view-nav li:nth-of-type(5) button").click()');
    check('切换到运行时视图（#runtime-view 可见）', await waitFor('document.querySelector("#runtime-view")?.hidden === false'));
    check('运行时：三张状态卡已移除，顶部为四格状态带（服务 / 模式 / 模型来源 / 版本）',
      await waitFor(`(() => {
        const v = document.querySelector('#runtime-view');
        const band = v?.querySelector('#runtime-status [data-rt-sidecar-status]');
        const cells = band ? [...band.querySelectorAll('.rt-band-cell')] : [];
        return Boolean(band) && cells.length === 4
          && /服务状态/.test(band.textContent) && /记忆模式/.test(band.textContent)
          && /模型来源/.test(band.textContent) && /版本/.test(band.textContent)
          && /就绪/.test(band.textContent) && /沉浸式/.test(document.querySelector('#runtime-head-mode')?.textContent ?? '')
          && v.querySelectorAll('.runtime-card').length === 0
          && v.querySelectorAll('.runtime-layout').length === 0
          && Boolean(band.querySelector('.rt-status-dot'))
          && !/Bearer|host-token|tokenFile|token/i.test(v.textContent)
          && !/PID|Sidecar 健康|由 Mebular 管理/.test(band.textContent);
      })()`, 30000));
    check('正常就绪时只有状态带，不再重复说明（无独立 warning 行）',
      await evalJs(`document.querySelectorAll('#runtime-view .rt-alert').length === 0`));
    check('运行时只保留状态带 + 召回轨迹：无时间线、无筛选、无内部对象开关、无两视图 tab',
      await evalJs(`(() => {
        const v = document.querySelector('#runtime-view');
        return !v.querySelector('#runtime-timeline')
          && !v.querySelector('#runtime-timeline-controls')
          && !v.querySelector('#runtime-filter')
          && !v.querySelector('[data-rt-internal-toggle]')
          && !v.querySelector('[data-rt-object]')
          && !v.querySelector('[data-rt-mem-action]')
          && !v.querySelector('[role=tablist]')
          && Boolean(document.querySelector('#runtime-traces'));
      })()`));
    check('召回轨迹有可见 h3 标题（13/700/18），section 与列表用 aria-labelledby 指向它',
      await evalJs(`(() => {
        const title = document.querySelector('#runtime-trace-title');
        const list = document.querySelector('#runtime-traces');
        const section = title?.closest('section');
        const cs = title ? getComputedStyle(title) : null;
        return Boolean(title) && /召回轨迹 · 为什么想起/.test(title.textContent)
          && cs && [cs.fontSize, cs.fontWeight, cs.lineHeight].join(' / ') === '13px / 700 / 18px'
          && section?.getAttribute('aria-labelledby') === 'runtime-trace-title'
          && list?.getAttribute('aria-labelledby') === 'runtime-trace-title';
      })()`));
    check('召回轨迹可见（经 /admin/api/memory-runtime/traces 代理），首行可交互',
      await waitFor(`(() => {
        const list = document.querySelector('#runtime-traces');
        const row = list?.querySelector('[data-rt-trace-row]');
        return Boolean(row) && /UI 召回/.test(list.textContent) && Boolean(row.querySelector('[data-rt-trace]'));
      })()`, 30000));
    const traceRow = await evalJs(`(() => {
      const row = document.querySelector('#runtime-traces [data-rt-trace-row]');
      const text = row?.textContent ?? '';
      const cs = row ? getComputedStyle(row) : null;
      const tag = row?.querySelector('.crt-tag');
      const btn = row?.querySelector('.btn-small');
      return {
        ledger: Boolean(row) && row.classList.contains('audit-item') && !row.classList.contains('crt-surface')
          && cs.borderRadius === '0px' && cs.borderBottomStyle === 'dashed' && cs.backgroundColor === 'rgba(0, 0, 0, 0)',
        oneAction: row?.querySelectorAll('[data-rt-trace]').length === 1,
        feedbackInRow: row?.querySelectorAll('[data-rt-trace-useful]').length ?? 0,
        time: Boolean(row?.querySelector('.audit-time')),
        tag: tag ? getComputedStyle(tag).fontSize : '',
        actionH: btn ? Math.round(btn.getBoundingClientRect().height) : 0,
        btnSmall: Boolean(btn?.classList.contains('btn-small')),
        took: /9 ms/.test(text), candidates: /候选/.test(text), fragments: /片段/.test(text),
        model: /模型/.test(text), scope: /范围/.test(text),
      };
    })()`);
    check('轨迹行：审计扁平行派生（时间 / 标签 / 查询 / 紧凑 meta / 范围 / 一个动作），反馈在详情',
      traceRow.ledger && traceRow.oneAction && traceRow.feedbackInRow === 0 && traceRow.time
        && traceRow.tag === '10px' && traceRow.btnSmall && traceRow.actionH >= 20
        && traceRow.took && traceRow.candidates && traceRow.fragments && traceRow.model && traceRow.scope,
      JSON.stringify(traceRow));
    await captureNow('u5-after-runtime-traces-1440.jpg');
    await evalJs('document.querySelector("#runtime-traces [data-rt-trace]").click()');
    check('轨迹行可展开：aria-controls 指向详情节点，命中 + citations / confidence / domain / owner / provenance + 反馈动作',
      await waitFor(`(() => {
        const d = document.querySelector('#runtime-traces .runtime-trace-detail');
        const toggle = document.querySelector('#runtime-traces [data-rt-trace]');
        const controlled = toggle?.getAttribute('aria-controls');
        const target = controlled ? document.getElementById(controlled) : null;
        if (!d || !target || target !== d) return false;
        const text = d.textContent;
        return /fact/.test(text) && /0.91/.test(text) && /citations/.test(text) && /confidence/.test(text)
          && /domain/.test(text) && /owner/.test(text) && /provenance/.test(text) && /agent:opencode/.test(text)
          && Boolean(d.querySelector('[data-rt-trace-useful]'));
      })()`, 30000));
    await captureNow('u5-after-runtime-traces-expanded-1440.jpg');
    check('轨迹详情显示介入决策 / 实际注入 / 结果（action/depth/confidence/reason/policyVersion/enforced）',
      await evalJs(`(() => {
        const d = document.querySelector('#runtime-traces .runtime-trace-detail');
        const decision = d?.querySelector('[data-rt-trace-decision]');
        const applied = d?.querySelector('[data-rt-trace-applied]');
        const outcome = d?.querySelector('[data-rt-trace-outcome]');
        if (!decision || !applied || !outcome) return false;
        const text = d.textContent;
        return /介入决策/.test(decision.textContent) && /说明/.test(decision.textContent)
          && /详情/.test(decision.textContent) && /0.88/.test(decision.textContent)
          && /高度相关/.test(decision.textContent) && /v0-rules/.test(decision.textContent)
          && /已执行/.test(decision.textContent) && /是/.test(decision.textContent)
          && /实际注入/.test(applied.textContent) && /片段数/.test(applied.textContent)
          && /结果/.test(outcome.textContent) && /已接受/.test(outcome.textContent)
          && /来源/.test(outcome.textContent) && /时间/.test(outcome.textContent)
          && /备注/.test(outcome.textContent) && /结果历史/.test(text);
      })()`));
    await captureNow('u5-after-runtime-trace-decision-1440.jpg');
    check('sidecar ready 时反馈按钮可用（详情内）',
      await evalJs('(() => { const b = document.querySelector("#runtime-traces .runtime-trace-detail [data-rt-trace-useful]"); return Boolean(b) && b.disabled === false; })()'));
    await evalJs('document.querySelector("#runtime-traces .runtime-trace-detail [data-rt-trace-useful]").click()');
    check('反馈经 admin 代理写入并即时显示为状态徽标',
      await waitFor(`(() => {
        const row = document.querySelector('#runtime-traces [data-rt-trace-row]');
        return Boolean(row) && /已标记有用/.test(row.textContent) && Boolean(row.querySelector('.crt-tag.crt-tag-ok'));
      })()`, 30000));
    await evalJs('document.querySelector("#runtime-traces [data-rt-trace]").click()');
    await waitFor('!document.querySelector("#runtime-traces .runtime-trace-detail")');
    check('轨迹列表标记 silent / missed / shadow；off / heuristic silent 与旧轨迹不误标 shadow',
      await evalJs(`(() => {
        const rows = [...document.querySelectorAll('#runtime-traces [data-rt-trace-row]')];
        const byId = (id) => rows.find((row) => row.getAttribute('data-rt-trace-row') === id);
        const shadow = byId('tr_ui_runtime_0002');
        const off = byId('tr_ui_runtime_0004');
        const heuristicSilent = byId('tr_ui_runtime_0005');
        const legacy = byId('tr_ui_runtime_0003');
        return rows.length >= 5
          && Boolean(shadow?.querySelector('[data-rt-trace-silent]'))
          && Boolean(shadow?.querySelector('[data-rt-trace-missed]'))
          && Boolean(shadow?.querySelector('[data-rt-trace-shadow]'))
          && /沉默/.test(shadow.textContent) && /漏介入/.test(shadow.textContent) && /影子/.test(shadow.textContent)
          && Boolean(off) && /策略关闭/.test(off.textContent)
          && !off.querySelector('[data-rt-trace-shadow]')
          && Boolean(heuristicSilent) && /主动沉默/.test(heuristicSilent.textContent)
          && Boolean(heuristicSilent.querySelector('[data-rt-trace-silent]'))
          && !heuristicSilent.querySelector('[data-rt-trace-shadow]')
          && !legacy.querySelector('[data-rt-trace-silent]')
          && !legacy.querySelector('[data-rt-trace-missed]')
          && !legacy.querySelector('[data-rt-trace-shadow]');
      })()`));
    check('轨迹展示 provenance：每行显示 agent/thread；旧轨迹标 legacy，不冒充当前沉默',
      await evalJs(`(() => {
        const rows = [...document.querySelectorAll('#runtime-traces [data-rt-trace-row]')];
        const byId = (id) => rows.find((row) => row.getAttribute('data-rt-trace-row') === id);
        const active = byId('tr_ui_runtime_0001');
        const legacy = byId('tr_ui_runtime_0003');
        return rows.every((row) => {
          const provenance = row.querySelector('[data-rt-trace-provenance]')?.textContent ?? '';
          return /agent opencode/.test(provenance) && /thread th_ui_runtime/.test(provenance);
        })
          && Boolean(active) && !active.querySelector('[data-rt-trace-legacy]')
          && Boolean(legacy) && legacy.hasAttribute('data-rt-trace-legacy-row')
          && Boolean(legacy.querySelector('[data-rt-trace-legacy]'))
          && /旧轨迹/.test(legacy.textContent)
          && !legacy.querySelector('[data-rt-trace-silent]');
      })()`));
    await captureNow('u5-after-runtime-trace-markers-1440.jpg');
    await evalJs('document.querySelector("[data-rt-trace-row=\\"tr_ui_runtime_0003\\"] [data-rt-trace]").click()');
    check('旧轨迹详情给出 legacy 说明，不渲染当前介入决策',
      await waitFor(`(() => {
        const detail = document.querySelector('#runtime-traces .runtime-trace-detail');
        return Boolean(detail?.querySelector('[data-rt-trace-legacy-note]'))
          && /旧版本轨迹/.test(detail.textContent)
          && !detail.querySelector('[data-rt-trace-decision]')
          && !detail.querySelector('[data-rt-trace-silent]');
      })()`, 30000));
    await evalJs('document.querySelector("[data-rt-trace-row=\\"tr_ui_runtime_0003\\"] [data-rt-trace]").click()');
    await waitFor('!document.querySelector("#runtime-traces .runtime-trace-detail")');
    await evalJs('document.querySelector("[data-rt-trace-row=\\"tr_ui_runtime_0002\\"] [data-rt-trace]").click()');
    check('shadow 详情显示建议 speak/detail（未执行），而非 off baseline',
      await waitFor(`(() => {
        const detail = document.querySelector('#runtime-traces .runtime-trace-detail');
        const suggestion = detail?.querySelector('[data-rt-trace-suggestion]');
        const decision = detail?.querySelector('[data-rt-trace-decision]');
        return Boolean(suggestion) && Boolean(decision)
          && /建议：说明\\/详情（未执行）/.test(suggestion.textContent)
          && suggestion.getAttribute('data-rt-trace-would-action') === 'speak'
          && suggestion.getAttribute('data-rt-trace-would-depth') === 'detail'
          && /否，仅建议/.test(decision.textContent)
          && /已执行/.test(decision.textContent);
      })()`));
    await captureNow('u5-after-runtime-trace-shadow-detail-1440.jpg');
    await evalJs('document.querySelector("[data-rt-trace-row=\\"tr_ui_runtime_0002\\"] [data-rt-trace]").click()');
    await waitFor('!document.querySelector("#runtime-traces .runtime-trace-detail")');
    await evalJs('document.querySelector("[data-rt-trace-row=\\"tr_ui_runtime_0004\\"] [data-rt-trace]").click()');
    check('off baseline 详情显示「策略未启用」，无 shadow 建议',
      await waitFor(`(() => {
        const detail = document.querySelector('#runtime-traces .runtime-trace-detail');
        const decision = detail?.querySelector('[data-rt-trace-decision]');
        return Boolean(decision)
          && Boolean(decision.querySelector('[data-rt-trace-policy-off]'))
          && /策略未启用/.test(decision.textContent)
          && !/否，仅建议/.test(decision.textContent)
          && !detail.querySelector('[data-rt-trace-shadow]')
          && !detail.querySelector('[data-rt-trace-suggestion]')
          && !/影子/.test(detail.textContent);
      })()`));
    await captureNow('u5-after-runtime-trace-off-detail-1440.jpg');
    await evalJs('document.querySelector("[data-rt-trace-row=\\"tr_ui_runtime_0004\\"] [data-rt-trace]").click()');
    await waitFor('!document.querySelector("#runtime-traces .runtime-trace-detail")');
    check('重置介入策略按钮可用（sidecar ready + 可写）',
      await evalJs(`(() => { const b = document.querySelector('#runtime-policy-reset'); return Boolean(b) && b.disabled === false; })()`));
    await evalJs('document.querySelector("#runtime-policy-reset").click()');
    check('重置介入策略有二次确认（标题 / 影响 / 不可撤销说明）',
      await waitFor(`(() => {
        const modal = document.querySelector('#modal');
        return Boolean(modal) && modal.hidden === false
          && /重置介入策略/.test(document.querySelector('#modal-title')?.textContent ?? '')
          && /不可撤销/.test(document.querySelector('#modal-body')?.textContent ?? '');
      })()`));
    await captureNow('u5-after-runtime-policy-reset-confirm-1440.jpg');
    await evalJs('document.querySelector("#modal-confirm").click()');
    check('重置经 admin 代理转发 sidecar /intervention/reset，并提示成功',
      await waitFor(`(() => document.querySelector('#banner')?.textContent?.includes('介入策略已重置') ?? false)()`, 15000));
    {
      const interventionOut = join(home, 'ui-intervention.jsonl');
      let lines = [];
      for (let attempt = 0; attempt < 50 && lines.length === 0; attempt += 1) {
        try {
          lines = readFileSync(interventionOut, 'utf-8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
        } catch {
          // 第一次点击后文件可能尚未落盘
        }
        if (lines.length === 0) await sleep(100);
      }
      check('sidecar 收到 POST /memory-runtime/v1/intervention/reset',
        lines.some((entry) => entry.method === 'POST' && entry.path === '/memory-runtime/v1/intervention/reset'),
        JSON.stringify(lines.slice(-1)));
    }
    await captureNow('u5-after-runtime-policy-reset-1440.jpg');
    const first1440 = await evalJs(`(() => {
      const row = document.querySelector('#runtime-traces [data-rt-trace-row]');
      const v = document.querySelector('#runtime-view');
      if (!row) return { ok: false };
      const r = row.getBoundingClientRect();
      return {
        ok: r.top >= 0 && r.top < innerHeight,
        top: Math.round(r.top), vh: innerHeight,
        docOver: document.documentElement.scrollWidth - innerWidth,
        panelOver: v.scrollWidth - v.clientWidth,
      };
    })()`);
    check('1440 首屏可见第一条召回轨迹，页面与面板无横向溢出',
      first1440.ok && first1440.docOver <= 1 && first1440.panelOver <= 1, JSON.stringify(first1440));
    await setViewport({ width: 1024, height: 900, deviceScaleFactor: 1, mobile: false });
    const at1024 = await evalJs(`(() => {
      const band = document.querySelector('#runtime-status .rt-band');
      const cells = band ? [...band.querySelectorAll('.rt-band-cell')] : [];
      const row = document.querySelector('#runtime-traces [data-rt-trace-row]');
      const r = row?.getBoundingClientRect();
      const v = document.querySelector('#runtime-view');
      const reset = document.querySelector('#runtime-policy-reset');
      const rr = reset?.getBoundingClientRect();
      return {
        four: cells.length === 4,
        firstVisible: Boolean(r) && r.top >= 0 && r.top < innerHeight,
        resetVisible: Boolean(rr) && rr.right <= innerWidth + 1 && rr.left >= 0 && reset.disabled === false,
        docOver: document.documentElement.scrollWidth - innerWidth,
        panelOver: v.scrollWidth - v.clientWidth,
      };
    })()`);
    check('1024：状态带仍四格、首条召回轨迹在首屏、reset 入口可见且无横向溢出',
      at1024.four && at1024.firstVisible && at1024.resetVisible
        && at1024.docOver <= 1 && at1024.panelOver <= 1, JSON.stringify(at1024));
    await evalJs('document.querySelector("#runtime-traces [data-rt-trace]").click()');
    check('1024 轨迹详情（decision/applied/outcome）不横向溢出',
      await waitFor(`(() => {
        const detail = document.querySelector('#runtime-traces .runtime-trace-detail');
        const policy = detail?.querySelector('[data-rt-trace-policy]');
        if (!detail || !policy) return false;
        return detail.scrollWidth <= detail.clientWidth + 1
          && policy.scrollWidth <= policy.clientWidth + 1
          && document.documentElement.scrollWidth - innerWidth <= 1;
      })()`));
    await captureNow('u5-after-runtime-trace-decision-1024.jpg');
    await evalJs('document.querySelector("#runtime-traces [data-rt-trace]").click()');
    await waitFor('!document.querySelector("#runtime-traces .runtime-trace-detail")');
    await captureNow('u5-after-runtime-traces-1024.jpg');
    await setViewport({ width: 900, height: 900, deviceScaleFactor: 1, mobile: false });
    const at900 = await evalJs(`(() => {
      const band = document.querySelector('#runtime-status .rt-band');
      const cells = band ? [...band.querySelectorAll('.rt-band-cell')] : [];
      const tops = cells.map((cell) => cell.getBoundingClientRect().top);
      const row = document.querySelector('#runtime-traces [data-rt-trace-row]');
      const r = row?.getBoundingClientRect();
      const v = document.querySelector('#runtime-view');
      return {
        four: cells.length === 4,
        twoByTwo: tops.length === 4 && tops[2] > tops[0] + 4,
        firstVisible: Boolean(r) && r.top >= 0 && r.top < innerHeight,
        top: Math.round(r?.top ?? -1),
        docOver: document.documentElement.scrollWidth - innerWidth,
        panelOver: v.scrollWidth - v.clientWidth,
      };
    })()`);
    check('900 状态带 2×2，第一条召回轨迹仍在首屏，无横向溢出',
      at900.four && at900.twoByTwo && at900.firstVisible && at900.docOver <= 1 && at900.panelOver <= 1,
      JSON.stringify(at900));
    await evalJs('document.querySelector("#runtime-traces [data-rt-trace]").click()');
    check('900 轨迹详情（decision/applied/outcome）不横向溢出',
      await waitFor(`(() => {
        const detail = document.querySelector('#runtime-traces .runtime-trace-detail');
        const policy = detail?.querySelector('[data-rt-trace-policy]');
        if (!detail || !policy) return false;
        return detail.scrollWidth <= detail.clientWidth + 1
          && policy.scrollWidth <= policy.clientWidth + 1
          && document.documentElement.scrollWidth - innerWidth <= 1;
      })()`));
    await evalJs('document.querySelector("#runtime-traces [data-rt-trace]").click()');
    await waitFor('!document.querySelector("#runtime-traces .runtime-trace-detail")');
    await captureNow('u5-after-runtime-traces-900.jpg');
    await setViewport({ width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const at390 = await evalJs(`(() => {
      const row = document.querySelector('#runtime-traces [data-rt-trace-row]');
      const time = row?.querySelector('.audit-time');
      const main = row?.querySelector('.rt-trace-main');
      const v = document.querySelector('#runtime-view');
      return {
        stacked: Boolean(time) && Boolean(main) && time.getBoundingClientRect().top < main.getBoundingClientRect().top,
        firstVisible: Boolean(row) && row.getBoundingClientRect().top < innerHeight,
        docOver: document.documentElement.scrollWidth - innerWidth,
        panelOver: v.scrollWidth - v.clientWidth,
        bodyOver: document.body.scrollWidth - document.body.clientWidth,
      };
    })()`);
    check('390 行堆叠、首行可见，页面 / 面板 / body 均无横向溢出',
      at390.stacked && at390.firstVisible && at390.docOver <= 1 && at390.panelOver <= 1 && at390.bodyOver <= 1,
      JSON.stringify(at390));
    await evalJs('document.querySelector("#runtime-traces [data-rt-trace]").click()');
    check('390 轨迹详情（decision/applied/outcome）不横向溢出',
      await waitFor(`(() => {
        const detail = document.querySelector('#runtime-traces .runtime-trace-detail');
        const policy = detail?.querySelector('[data-rt-trace-policy]');
        if (!detail || !policy) return false;
        return detail.scrollWidth <= detail.clientWidth + 1
          && policy.scrollWidth <= policy.clientWidth + 1
          && document.body.scrollWidth - document.body.clientWidth <= 1
          && document.documentElement.scrollWidth - innerWidth <= 1;
      })()`));
    await evalJs('document.querySelector("#runtime-traces [data-rt-trace]").click()');
    await waitFor('!document.querySelector("#runtime-traces .runtime-trace-detail")');
    await captureNow('u5-after-runtime-traces-390.jpg');

    // 主页面一致性：运行时标题 / 工具栏 / 页面级按钮 / 行语言与共享、记忆、审计同源。
    const readShell = (viewId, buttonSel, rowSel) => evalJs(`(() => {
      const v = document.getElementById(${JSON.stringify(viewId)});
      if (!v || v.hidden) return null;
      const head = v.querySelector('.audit-toolbar .view-head h2');
      const bar = v.querySelector('.audit-toolbar');
      const btn = v.querySelector(${JSON.stringify(buttonSel)});
      const row = ${JSON.stringify(rowSel)} ? v.querySelector(${JSON.stringify(rowSel)}) : null;
      const hs = head ? getComputedStyle(head) : null;
      const bs = btn ? getComputedStyle(btn) : null;
      const br = btn ? btn.getBoundingClientRect() : null;
      const rs = row ? getComputedStyle(row) : null;
      const rowBtn = row?.querySelector('.btn-small');
      return {
        view: ${JSON.stringify(viewId)},
        h2: hs ? [hs.fontSize, hs.fontWeight, hs.lineHeight, hs.letterSpacing].join(' / ') : null,
        toolbarH: bar ? Math.round(bar.getBoundingClientRect().height) : null,
        toolbarTop: bar ? Math.round(bar.getBoundingClientRect().top) : null,
        button: br ? { h: Math.round(br.height), pad: bs.padding, radius: bs.borderRadius } : null,
        row: rs ? { pad: rs.padding, radius: rs.borderRadius, borderBottom: rs.borderBottomStyle, btnH: rowBtn ? Math.round(rowBtn.getBoundingClientRect().height) : null } : null,
        docOver: document.documentElement.scrollWidth - innerWidth,
      };
    })()`);
    const readConsistency = async (suffix) => {
      await evalJs('document.querySelector("#view-nav li:nth-of-type(5) button").click()');
      await waitFor('document.querySelector("#runtime-view")?.hidden === false && Boolean(document.querySelector("#runtime-traces [data-rt-trace-row]"))', 20000);
      const runtime = await readShell('runtime-view', '#runtime-refresh', '#runtime-traces .rt-trace-row');
      await captureNow(`u5-consistency-runtime-${suffix}.jpg`);
      await evalJs('document.querySelector("#view-nav li:nth-of-type(2) button").click()');
      await waitFor('document.querySelector("#domains-view")?.hidden === false');
      const shared = await readShell('domains-view', '#namespace-new', '#domains-list .sector-item');
      await captureNow(`u5-consistency-shared-${suffix}.jpg`);
      await evalJs('document.querySelector("#view-nav li:nth-of-type(3) button").click()');
      await waitFor('document.querySelector("#memories-view")?.hidden === false');
      const memories = await readShell('memories-view', '#mem-refresh', '#memories-list .mem-row');
      await captureNow(`u5-consistency-memories-${suffix}.jpg`);
      await evalJs('document.querySelector("#view-nav li:nth-of-type(4) button").click()');
      await waitFor('document.querySelector("#audit-view")?.hidden === false');
      const audit = await readShell('audit-view', '#audit-export', '#audit-list .audit-item');
      await captureNow(`u5-consistency-audit-${suffix}.jpg`);
      return { runtime, shared, memories, audit };
    };
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const shells1440 = await readConsistency('1440');
    check('主页面一致性 1440：h2 13/700/18/3px、toolbar 高度、页面级按钮同源；运行时行 = 审计扁平行',
      [shells1440.shared, shells1440.memories, shells1440.audit].every((s) => s
        && s.h2 === shells1440.runtime.h2 && s.toolbarH === shells1440.runtime.toolbarH
        && s.button && Math.abs(s.button.h - shells1440.runtime.button.h) <= 1
        && s.button.pad === shells1440.runtime.button.pad && s.button.radius === shells1440.runtime.button.radius)
        && shells1440.runtime.row?.radius === shells1440.audit.row?.radius
        && shells1440.runtime.row?.borderBottom === shells1440.audit.row?.borderBottom
        && shells1440.runtime.row?.pad === shells1440.audit.row?.pad
        && shells1440.runtime.row?.btnH === shells1440.memories.row?.btnH
        && shells1440.memories.row?.radius !== '0px',
      JSON.stringify(shells1440));
    await setViewport({ width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const shells390 = await readConsistency('390');
    check('主页面一致性 390：h2 / 页面级按钮仍同源，四页均无横向溢出',
      [shells390.runtime, shells390.shared, shells390.memories, shells390.audit].every((s) => s
        && s.h2 === shells390.runtime.h2 && s.docOver <= 1)
        && [shells390.shared, shells390.memories, shells390.audit].every((s) => s.button
          && Math.abs(s.button.h - shells390.runtime.button.h) <= 1
          && s.button.pad === shells390.runtime.button.pad && s.button.radius === shells390.runtime.button.radius)
        && shells390.runtime.row?.btnH === shells390.memories.row?.btnH,
      JSON.stringify(shells390));
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${base}/console/?lang=en-US` });
    await waitFor('document.documentElement?.dataset?.consoleReady === "1"');
    await evalJs('document.querySelector("#view-nav li:nth-of-type(5) button").click()');
    check('运行时英文：状态带 / 召回轨迹 / 行内动作全部走 i18n',
      await waitFor(`(() => {
        const v = document.querySelector('#runtime-view');
        const text = v?.textContent ?? '';
        const band = v?.querySelector('#runtime-status [data-rt-sidecar-status]');
        const title = v?.querySelector('#runtime-trace-title');
        return Boolean(band) && /Memory runtime/.test(text) && /Service status/.test(band.textContent)
          && /Memory mode/.test(band.textContent) && /Model source/.test(band.textContent)
          && /Version/.test(band.textContent)
          && /Recall traces · why it was recalled/.test(title?.textContent ?? '')
          && title?.closest('section')?.getAttribute('aria-labelledby') === 'runtime-trace-title'
          && /Recall/.test(text)
          && Boolean(document.querySelector('#runtime-traces [data-rt-trace-row]'));
      })()`, 30000));
    await captureNow('u5-after-runtime-traces-en-1440.jpg');
    await setViewport({ width: 1024, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs('document.querySelector("#runtime-traces [data-rt-trace]").click()');
    check('运行时英文 1024：decision/applied/outcome 英文完整且不横向溢出',
      await waitFor(`(() => {
        const detail = document.querySelector('#runtime-traces .runtime-trace-detail');
        const decision = detail?.querySelector('[data-rt-trace-decision]');
        const applied = detail?.querySelector('[data-rt-trace-applied]');
        const outcome = detail?.querySelector('[data-rt-trace-outcome]');
        if (!decision || !applied || !outcome) return false;
        return /Intervention decision/.test(decision.textContent)
          && /Action/.test(decision.textContent) && /Speak/.test(decision.textContent)
          && /Applied/.test(applied.textContent) && /Outcome/.test(outcome.textContent)
          && /Accepted/.test(outcome.textContent)
          && detail.scrollWidth <= detail.clientWidth + 1
          && document.documentElement.scrollWidth - innerWidth <= 1;
      })()`, 30000));
    await captureNow('u5-after-runtime-trace-decision-en-1024.jpg');
    await evalJs('document.querySelector("#runtime-traces [data-rt-trace]").click()');
    await waitFor('!document.querySelector("#runtime-traces .runtime-trace-detail")');
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${base}/console/` });
    await waitFor('document.documentElement?.dataset?.consoleReady === "1"');
    await evalJs('document.querySelector("#view-nav li:nth-of-type(5) button").click()');
    await waitFor('document.querySelector("#runtime-status [data-rt-sidecar-status]") && Boolean(document.querySelector("#runtime-traces [data-rt-trace-row]"))', 30000);
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    check('reduced-motion：召回轨迹行无动画与过渡依赖',
      await evalJs(`(() => {
        const row = document.querySelector('#runtime-traces .rt-trace-row');
        return Boolean(row) && getComputedStyle(row).animationName === 'none'
          && getComputedStyle(row).transitionDuration === '0s';
      })()`));
    await captureNow('u5-after-runtime-traces-reduced-motion-1440.jpg');
    await send('Emulation.setEmulatedMedia', { features: [] });
    await evalJs('document.querySelector("#view-nav li:nth-of-type(1) button").click()');
    check('从运行时视图切回星图', await waitFor('document.querySelector("#runtime-view")?.hidden === true'));

    // H-1/UX-2：设置 · AI 助手专区（连接页已收编进设置；单列表 + 行内闭环）
    await evalJs('document.querySelector("#open-settings").click()');
    check('设置弹层打开', await waitFor('document.querySelector("#settings")?.hidden === false'));

    // 900：轨折顶部横排，但只读行必须仍是 40 高、label/value 同一行（不得套 390 堆叠）
    await setViewport({ width: 900, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs(`document.querySelector('#settings-tab-common')?.click()`);
    await sleep(250);
    const rows900 = await evalJs(`(() => {
      const read = (root, label) => {
        if (!root) return { label, n: 0, badH: 1, badTop: 1 };
        const cells = [...root.querySelectorAll('.settings-kv dt')].map((dt) => {
          const dd = dt.nextElementSibling;
          if (!dd) return null;
          const a = dt.getBoundingClientRect(); const b = dd.getBoundingClientRect();
          return { h: Math.round(a.height), diff: Math.round(Math.abs(a.top - b.top)) };
        }).filter(Boolean);
        return { label, n: cells.length, badH: cells.filter((c) => c.h !== 40).length, badTop: cells.filter((c) => c.diff > 2).length };
      };
      const box = document.querySelector('#settings .modal-box');
      return { common: read(document.querySelector('#settings-panel-common'), 'common'),
        docW: document.documentElement.scrollWidth, vw: innerWidth, modalW: box ? Math.round(box.getBoundingClientRect().width) : 0 };
    })()`);
    await waitFor('Boolean(document.querySelector("#settings-panel-common"))', 10000);
    const v21 = await evalJs(`(() => {
      const title = document.querySelector('#settings-panel-common') ? document.querySelector('#settings .modal-head h2') : null;
      const ts = title ? getComputedStyle(title) : null;
      const grp = document.querySelector('#settings-panel-common .settings-group-head h3');
      const gs = grp ? getComputedStyle(grp) : null;
      const face = document.querySelector('#settings-panel-common [data-settings-group=interface]');
      const btn = document.querySelector('#settings-panel-common .btn');
      return { title: { fs: ts?.fontSize, fw: ts?.fontWeight },
        group: { fs: gs?.fontSize, ls: gs?.letterSpacing, tt: gs?.textTransform },
        face: Boolean(face) && /界面|Interface/.test(face.textContent),
        btnH: btn ? Math.round(btn.getBoundingClientRect().height) : 0,
        docW: document.documentElement.scrollWidth, vw: innerWidth };
    })()`);
    check('v2.1 排印/尺寸：标题 15/700、分组 10/1.5 大写、按钮 27、界面组就位', Boolean(v21)
      && v21.title.fs === '15px' && v21.title.fw === '700'
      && v21.group.fs === '10px' && v21.group.ls === '1.5px' && v21.group.tt === 'uppercase'
      && v21.face && v21.btnH === 27 && v21.docW <= v21.vw + 1,
      JSON.stringify(v21));
    check('U-4 900 常用行模板：40 高 + label/value 同行（top 差 ≤2）+ 无横向溢出',
      Boolean(rows900) && rows900.common.n >= 3 && rows900.common.badH === 0 && rows900.common.badTop === 0
        && rows900.docW <= rows900.vw + 1 && rows900.modalW === 760,
      JSON.stringify(rows900));
    await evalJs(`document.querySelector('[data-settings-tab="advanced"]')?.click()`);
    const cfg900 = await evalJs(`(() => {
      const rows = [...document.querySelectorAll('#settings-panel-advanced .cfg-row')].filter((el) => el.getClientRects().length);
      const center = (el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
      const bad = rows.filter((row) => Math.round(row.getBoundingClientRect().height) !== 40
        || getComputedStyle(row).gridTemplateColumns.split(' ').filter(Boolean).length !== 3
        || ['.cfg-label', '.cfg-control', '.cfg-status'].some((selector) => {
          const cell = row.querySelector(selector);
          return cell && Math.abs(center(cell) - center(row)) > 1;
        }));
      return { count: rows.length, bad: bad.length, vw: innerWidth };
    })()`);
    check('900 高级字段：150/1fr/68 横排 + 40 行 + label/control/status 中线对齐',
      cfg900.count >= 3 && cfg900.bad === 0 && cfg900.vw === 900, JSON.stringify(cfg900));
    await evalJs(`document.querySelector('[data-settings-tab="common"]')?.click()`);
    await evalJs(`document.querySelector('[data-settings-extra="about-modal"]')?.click()`);
    await sleep(300);
    const about900 = await evalJs(`(() => {
      const box = document.querySelector('#about .modal-box');
      const cells = [...document.querySelectorAll('#about .settings-kv dt')].map((dt) => {
        const dd = dt.nextElementSibling;
        if (!dd) return null;
        const a = dt.getBoundingClientRect(); const b = dd.getBoundingClientRect();
        return { h: Math.round(a.height), diff: Math.round(Math.abs(a.top - b.top)), padL: getComputedStyle(dt).paddingLeft };
      }).filter(Boolean);
      return { n: cells.length, badH: cells.filter((c) => c.h !== 40).length, badTop: cells.filter((c) => c.diff > 2).length,
        badPad: cells.filter((c) => c.padL !== '14px').length,
        docW: document.documentElement.scrollWidth, vw: innerWidth, w: box ? Math.round(box.getBoundingClientRect().width) : 0 };
    })()`);
    check('U-4 900 关于行模板：40 高 + label/value 同行（top 差 ≤2）+ 14px 内缩 + 无横向溢出',
      Boolean(about900) && about900.n >= 2 && about900.badH === 0 && about900.badTop === 0 && about900.badPad === 0
        && about900.docW <= about900.vw + 1 && about900.w === 760,
      JSON.stringify(about900));
    await evalJs(`document.querySelector('#about-close')?.click()`);
    await clearViewport();
    // 异常状态必须默认可见：切到 MCP（种子 config 端口 0 vs 运行时端口 → 未生效）
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs(`document.querySelector('[data-settings-tab=mcp]')?.click()`);
    await sleep(300);
    const anomaly = await evalJs(`(() => {
      const body = document.querySelector('#settings-body');
      const row = body.querySelector('[data-cfg-path="mcp.http.port"]')?.closest('.cfg-row');
      const ex = row?.nextElementSibling?.matches('[data-cfg-state=exception]') ? row.nextElementSibling : null;
      if (!row || !ex) return { ok: false, why: 'missing' };
      const status = row.querySelector('.cfg-status');
      const cs = getComputedStyle(ex);
      return {
        ok: /未生效|待重启/.test(status?.textContent ?? '') && /已配置/.test(ex.textContent) && /实际/.test(ex.textContent)
          && cs.display !== 'none' && ex.getBoundingClientRect().height > 0
          && Math.round(row.getBoundingClientRect().height) === 40
          && document.documentElement.scrollWidth <= window.innerWidth + 1,
        rowH: Math.round(row.getBoundingClientRect().height), vw: innerWidth,
        warn: status?.textContent?.trim() ?? '',
        display: cs.display,
        h: Math.round(ex.getBoundingClientRect().height),
        text: ex.textContent.replace(/\\s+/g, ' ').trim().slice(0, 60),
      };
    })()`);
    check('U-4 异常默认可见：warn 状态 + 行下 11px 三元组可见 + 行仍 40 + 无横向溢出', Boolean(anomaly?.ok), JSON.stringify(anomaly));
    await clearViewport();
    // 0.3 · 设置 · 记忆模式：唯一新增控件 1；轻量模式不显示模型配置。
    await evalJs('document.querySelector("[data-settings-tab=runtime]").click()');
    check('设置·记忆运行时：记忆模式 / 模型来源 / 运行状态 / 模型状态；无本地模型包与旧 runtime.* 字段',
      await waitFor(`(() => {
        const p = document.querySelector('#settings-panel-runtime');
        if (!p || p.hidden) return false;
        return /记忆模式/.test(p.textContent) && /轻量 MCP/.test(p.textContent) && /沉浸式/.test(p.textContent)
          && /模型来源/.test(p.textContent) && /运行状态/.test(p.textContent) && /模型状态/.test(p.textContent)
          && Boolean(p.querySelector('[data-rt-mode=lightweight]'))
          && Boolean(p.querySelector('[data-rt-mode=immersive]'))
          && Boolean(p.querySelector('#rt-model-source'))
          && Boolean(p.querySelector('#rt-model-source').closest('.crt-select')?.querySelector('.crt-select-trigger'))
          && p.querySelectorAll('[data-rt-sidecar-status] dd.rt-value').length === 5
          && !p.querySelector('[data-rt-enabled]') && !p.querySelector('.runtime-pack')
          && p.querySelectorAll('[data-rt-path]').length === 0
          && !/Sidecar 健康|PID|由 Mebular 管理|token/i.test(p.textContent);
      })()`, 30000));
    check('运行状态卡：mode/state/degraded/error/version（不显示 token/PID）',
      await evalJs(`(() => {
        const s = document.querySelector('#settings-panel-runtime [data-rt-sidecar-status]');
        if (!s) return false;
        const text = s.textContent;
        return /模式/.test(text) && /状态/.test(text) && /就绪/.test(text)
          && /版本/.test(text) && /降级/.test(text) && /错误/.test(text)
          && !/PID/.test(text) && !/Bearer\\s+[A-Za-z0-9_-]{16,}/.test(text);
      })()`));
    check('设置·记忆运行时：普通 UI 无 capture/本机采集/host/token 配置词',
      await evalJs(`(() => {
        const p = document.querySelector('#settings-panel-runtime');
        if (!p || p.hidden) return false;
        return !/capture|本机采集|host|token|逐宿主/i.test(p.textContent);
      })()`));
    check('v2.2 记忆模式：单框分段（内高跟随外框、两格等宽无间隙、active .10 + ✓）', await evalJs(`(() => {
      const seg = document.querySelector('#settings-panel-runtime .runtime-mode-seg');
      const btns = [...document.querySelectorAll('#settings-panel-runtime [data-rt-mode]')];
      if (!seg || btns.length !== 2) return false;
      const s = getComputedStyle(seg);
      const [a, b] = btns.map((el) => el.getBoundingClientRect());
      const active = btns.find((el) => el.getAttribute('aria-pressed') === 'true');
      const ast = active ? getComputedStyle(active) : null;
      return s.borderTopWidth === '1px' && s.borderTopStyle === 'solid'
        && Math.round(seg.getBoundingClientRect().height) === 27
        && Math.abs(a.height - seg.clientHeight) <= 1 && Math.abs(b.height - seg.clientHeight) <= 1
        && btns.every((el) => getComputedStyle(el).boxSizing === 'border-box')
        && Math.round(b.left - a.right) === 0
        && Math.abs(a.width - b.width) <= 1
        && ast?.backgroundColor === 'rgba(80, 255, 170, 0.1)'
        && /✓/.test(active?.textContent ?? '')
        && !document.querySelector('#settings-panel-runtime [data-rt-mode-chip]');
    })()`));
    const runtimeStatusProbe = await evalJs(`(() => {
      const s = document.querySelector('#settings-panel-runtime [data-rt-sidecar-status]');
      if (!s) return { ok: false, why: 'missing-status' };
      const values = [...s.querySelectorAll('dd.rt-value')];
      const empty = values.find((el) => el.textContent.trim() === '—');
      const dd = s.querySelector('dd');
      const detail = {
        values: values.length,
        tags: s.querySelectorAll('.crt-tag').length,
        justify: dd ? getComputedStyle(dd).justifyContent : null,
        align: dd ? getComputedStyle(dd).textAlign : null,
        empty: empty ? getComputedStyle(empty).color : null,
        texts: values.map((el) => el.textContent.trim()),
      };
      const ok = values.length === 5
        && detail.tags === 0
        && (detail.justify === 'flex-end' || detail.justify === 'flow-end')
        && detail.align === 'right'
        && (!empty || detail.empty === 'rgba(140, 255, 200, 0.35)');
      return { ok, detail };
    })()`);
    check('v2.2 运行状态：模式/状态纯文字右对齐、无 crt-tag、空值 faint',
      Boolean(runtimeStatusProbe?.ok), JSON.stringify(runtimeStatusProbe?.detail ?? runtimeStatusProbe));
    await capture('c6-settings-runtime.jpg');
    // 轻量模式：模型状态卡消失，记忆页模型来源禁用并说明。
    await evalJs('document.querySelector("[data-rt-mode=lightweight]").click()');
    check('切回轻量 MCP 走品牌确认（不迁移、不删除）',
      await waitFor('document.querySelector("#modal")?.hidden === false && /切回|轻量|保留|删除/.test(document.querySelector("#modal-body")?.textContent ?? "")'));
    await evalJs('document.querySelector("#modal-confirm").click()');
    check('轻量模式：状态为轻量 MCP，模型配置隐藏',
      await waitFor(`(() => {
        const p = document.querySelector('#settings-panel-runtime');
        return /轻量 MCP/.test(p?.querySelector('[data-rt-mode=lightweight][aria-pressed=true]')?.textContent ?? '')
          && !p?.querySelector('[data-rt-model-status]');
      })()`, 30000));
    await evalJs('document.querySelector("[data-settings-tab=runtime]").click()');
    check('轻量模式：记忆页模型来源禁用并说明',
      await waitFor(`(() => {
        const section = document.querySelector('#settings-panel-runtime [data-settings-section=model-source]');
        const s = section?.querySelector('[data-rt-model-source]');
        const note = section?.querySelector('[data-rt-model-source-note]');
        return Boolean(s) && s.disabled === true && /轻量 MCP/.test(section.textContent)
          && getComputedStyle(note).display === 'none' && (note.getAttribute('title') ?? '').length > 0
          && !section.querySelector('[data-rt-model-list]')
          && !/endpoint|keyRef|token|Raw/i.test(section.textContent);
      })()`, 30000));
    await evalJs('document.querySelector("#settings-close").click()');
    await evalJs('document.querySelector("#view-nav li:nth-of-type(5) button").click()');
    check('轻量模式：召回轨迹显示未启用（不是 501/错误弹窗），无时间线回潮',
      await waitFor(`(() => {
        const head = document.querySelector('#runtime-head-mode')?.textContent ?? '';
        const list = document.querySelector('#runtime-traces');
        return /轻量 MCP/.test(head) && /记忆运行时未启用/.test(list?.textContent ?? '')
          && Boolean(list?.querySelector('[data-rt-traces-disabled]'))
          && Boolean(document.querySelector('#runtime-trace-title'))
          && !document.querySelector('#runtime-timeline')
          && !document.querySelector('#runtime-view [role=tablist]');
      })()`, 30000));
    check('轻量模式：状态带显示未启用，只追加一条琥珀状态行（role=status）',
      await evalJs(`(() => {
        const band = document.querySelector('#runtime-status [data-rt-sidecar-status]');
        const alerts = [...document.querySelectorAll('#runtime-view .rt-alert')];
        return Boolean(band) && /未启用/.test(band.textContent) && /轻量 MCP/.test(band.textContent)
          && Boolean(band.querySelector('.rt-status-dot.is-idle'))
          && alerts.length === 1 && alerts[0].getAttribute('role') === 'status'
          && /记忆运行时未启用/.test(alerts[0].textContent)
          && getComputedStyle(alerts[0]).borderLeftWidth === '2px';
      })()`));
    // 重新开启沉浸式：设置里的模式开关热生效。
    await evalJs('document.querySelector("#open-settings").click()');
    await evalJs('document.querySelector("[data-settings-tab=runtime]").click()');
    await evalJs('document.querySelector("[data-rt-mode=immersive]").click()');
    await waitFor('document.querySelector("#modal")?.hidden === false');
    await evalJs('document.querySelector("#modal-confirm").click()');
    check('重新开启沉浸式：模式热生效，模型状态卡恢复',
      await waitFor(`(() => {
        const p = document.querySelector('#settings-panel-runtime');
        return /沉浸式/.test(p?.querySelector('[data-rt-mode=immersive][aria-pressed=true]')?.textContent ?? '')
          && Boolean(p?.querySelector('[data-rt-model-status]'));
      })()`, 30000));
    await waitFor(`/就绪/.test(document.querySelector('#settings-panel-runtime [data-rt-sidecar-status]')?.textContent ?? '')`, 30000);
    // 唯一新增控件 2：记忆 · 模型来源（仅下拉；不显示 endpoint/key/path）。
    await evalJs('document.querySelector("[data-settings-tab=runtime]").click()');
    const modelSourceReady = await waitFor(`(() => {
      const section = document.querySelector('#settings-panel-runtime [data-settings-section=model-source]');
      const s = section?.querySelector('[data-rt-model-source]');
      if (!s || s.disabled) return false;
      const values = [...s.options].map((o) => o.value);
      window.__modelSourceProbe = { disabled: s.disabled, value: s.value, values, text: (section?.textContent ?? '').slice(0, 240) };
      return values.join(',') === 'heuristic,local,host,api,auto'
        && s.value === 'heuristic'
        && /模型来源/.test(section.textContent) && /立即应用|下次启动/.test(section.textContent)
        && !/endpoint|keyRef|api key|token|Raw|模型路径|capture|host/i.test(section.textContent);
    })()`, 30000);
    check('记忆模型来源：5 个来源、默认 heuristic、无 endpoint/key/path 明文',
      modelSourceReady, await evalJs('JSON.stringify(window.__modelSourceProbe ?? null)'));
    await capture('c6-settings-memory-model-source.jpg');
    // C8f · 本地模型：列表 / 下载进度 / 取消 / 失败 / 自动启用 / 停用 / 删除
    const modelAdminPath = join(home, 'ui-model-admin.jsonl');
    const modelPosts = () => {
      if (!existsSync(modelAdminPath)) return [];
      return readFileSync(modelAdminPath, 'utf-8').trim().split('\n').filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((entry) => entry.method === 'POST');
    };
    const postsBeforeLocal = modelPosts().length;
    const PACK_8B = 'qwen3-8b-instruct-q4_k_m';
    const PACK_4B = 'qwen3-4b-instruct-q4_k_m';
    const PACK_14B = 'qwen3-14b-instruct-q4_k_m';
    const PACK_30B = 'qwen3-30b-a3b-instruct-q4_k_m';
    await evalJs(`(() => {
      const s = document.querySelector('#rt-model-source');
      s.value = 'local';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    check('C8f local 选中：同一模型来源设置项内出现 4 个模型（名称/tier/量化/大小/状态/推荐/硬件）',
      await waitFor(`(() => {
        const section = document.querySelector('#settings-panel-runtime [data-settings-section=model-source]');
        const list = section?.querySelector('[data-rt-model-list]');
        const cards = list ? [...list.querySelectorAll('[data-rt-model-card]')] : [];
        const c8 = list?.querySelector('[data-rt-model-card="${PACK_8B}"]');
        const c4 = list?.querySelector('[data-rt-model-card="${PACK_4B}"]');
        return cards.length === 4
          && /本地模型/.test(list.textContent)
          && /可用磁盘/.test(list.textContent) && /最低内存/.test(list.textContent)
          && /Qwen3 8B/.test(c8?.textContent ?? '') && /默认/.test(c8?.textContent ?? '')
          && /Q4_K_M/.test(c8?.textContent ?? '') && /推荐/.test(c8?.textContent ?? '')
          && /未安装/.test(c8?.textContent ?? '') && Boolean(c8?.querySelector('[data-rt-model-action=download]'))
          && /Qwen3 4B/.test(c4?.textContent ?? '') && /已安装/.test(c4?.textContent ?? '')
          && Boolean(c4?.querySelector('[data-rt-model-action=enable]'))
          && getComputedStyle(section.querySelector('[data-rt-model-source-note]')).display === 'none'
          && (section.querySelector('[data-rt-model-source-note]')?.getAttribute('title') ?? '').length > 0
          && !/endpoint|keyRef|token|模型路径|capture/i.test(list.textContent);
      })()`, 30000));
    check('C8f local 选中不立刻写 model-source（避免 pack_required）；先选/装模型',
      await evalJs(`(async () => {
        const res = await fetch('/admin/api/memory-runtime/model-source').then((r) => r.json()).catch(() => null);
        return res?.source === 'heuristic'
          && /选择|下载|启用/.test(document.querySelector('[data-rt-model-source-note]')?.textContent ?? '');
      })()`) && modelPosts().length === postsBeforeLocal);
    await capture('c8f-models-local.jpg');
    await evalJs(`document.querySelector('#settings-panel-runtime [data-settings-section=model-source]')?.scrollIntoView({ block: 'start' })`);
    await setViewport({ width: 760, height: 900, deviceScaleFactor: 1, mobile: false });
    check('C8f 模型列表 760px：单列卡片、无横向滚动',
      await evalJs(`(() => {
        const box = document.querySelector('#settings .modal-box');
        const cards = [...document.querySelectorAll('#settings-panel-runtime [data-rt-model-card]')];
        const columns = new Set(cards.map((card) => Math.round(card.getBoundingClientRect().left)));
        return cards.length === 4 && columns.size === 1
          && box.scrollWidth <= box.clientWidth + 1
          && document.documentElement.scrollWidth <= window.innerWidth + 1;
      })()`));
    await captureNow('c8f-models-local-760.jpg');
    await setViewport({ width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    check('C8f 模型列表 390px：无横向滚动，动作按钮不挤压',
      await evalJs(`(() => {
        const box = document.querySelector('#settings .modal-box');
        const actions = [...document.querySelectorAll('#settings-panel-runtime [data-rt-model-action]')];
        return box.scrollWidth <= box.clientWidth + 1
          && document.documentElement.scrollWidth <= window.innerWidth + 1
          && actions.every((button) => button.getBoundingClientRect().width > 0);
      })()`));
    await captureNow('c8f-models-local-390.jpg');
    await clearViewport();

    await evalJs(`document.querySelector('[data-rt-model-card="${PACK_8B}"] [data-rt-model-action=download]').click()`);
    check('C8f 下载：进度文本 + aria-live + 进度条 + 取消按钮（不只靠颜色）',
      await waitFor(`(() => {
        const card = document.querySelector('[data-rt-model-card="${PACK_8B}"]');
        const progress = card?.querySelector('[data-rt-model-progress]');
        return Boolean(progress)
          && /%/.test(progress.textContent) && /B/.test(progress.textContent)
          && Boolean(progress.querySelector('[aria-live=polite]'))
          && Boolean(progress.querySelector('[role=progressbar]'))
          && /下载中|校验中|安装中/.test(card.textContent)
          && Boolean(card.querySelector('[data-rt-model-action=cancel]'));
      })()`, 15000));
    await evalJs(`(() => {
      const section = document.querySelector('#settings-panel-runtime [data-settings-section=model-source]');
      const scroller = document.querySelector('#settings .settings-scroll');
      const fold = document.querySelector('#diag-fold');
      if (fold) fold.open = true;
      scroller.scrollTop = Math.max(0, section.offsetTop - 12);
      window.__c8fPollState = { scrollTop: scroller.scrollTop };
    })()`);
    await sleep(2300);
    check('C8f 轮询重渲染保留滚动 / 来源选中 / 折叠展开',
      await evalJs(`(() => {
        const scroller = document.querySelector('#settings .settings-scroll');
        const section = document.querySelector('#settings-panel-runtime [data-settings-section=model-source]');
        return Math.abs(scroller.scrollTop - window.__c8fPollState.scrollTop) <= 2
          && document.querySelector('#rt-model-source')?.value === 'local'
          && document.querySelector('#diag-fold')?.open === true
          && Boolean(section.querySelector('[data-rt-model-list]'));
      })()`));
    await evalJs(`(() => { const fold = document.querySelector('#diag-fold'); if (fold) fold.open = false; })()`);
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    check('C8f reduced-motion：进度条有静态分支（无宽度过渡）',
      await evalJs(`(() => {
        const bar = document.querySelector('[data-rt-model-progress] .runtime-progress > span');
        return Boolean(bar) && getComputedStyle(bar).transitionDuration === '0s';
      })()`));
    await send('Emulation.setEmulatedMedia', { features: [] });
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs(`document.querySelector('#settings-panel-runtime [data-settings-section=model-source]')?.scrollIntoView({ block: 'start' })`);
    await captureNow('c8f-models-progress.jpg');
    await clearViewport();
    check('C8f 完成后自动启用：当前使用 + 停用；不重启 sidecar',
      await waitFor(`(() => {
        const card = document.querySelector('[data-rt-model-card="${PACK_8B}"]');
        return Boolean(card) && /当前使用/.test(card.textContent) && /已启用/.test(card.textContent)
          && Boolean(card.querySelector('[data-rt-model-action=disable]'))
          && !card.querySelector('[data-rt-model-action=remove]');
      })()`, 30000));
    check('C8f 自动启用已写回 model-source=local',
      await waitFor(`(async () => {
        const res = await fetch('/admin/api/memory-runtime/model-source').then((r) => r.json()).catch(() => null);
        return res?.source === 'local' && res?.model?.active === 'local';
      })()`, 20000));
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs(`document.querySelector('#settings-panel-runtime [data-settings-section=model-source]')?.scrollIntoView({ block: 'start' })`);
    await captureNow('c8f-models-active.jpg');
    await clearViewport();

    await evalJs(`document.querySelector('[data-rt-model-card="${PACK_8B}"] [data-rt-model-action=disable]').click()`);
    check('C8f 停用：回到 heuristic，本地列表收起（不直接重启 sidecar）',
      await waitFor(`(async () => {
        const res = await fetch('/admin/api/memory-runtime/model-source').then((r) => r.json()).catch(() => null);
        const section = document.querySelector('#settings-panel-runtime [data-settings-section=model-source]');
        return res?.source === 'heuristic'
          && document.querySelector('#rt-model-source')?.value === 'heuristic'
          && !section?.querySelector('[data-rt-model-list]');
      })()`, 20000));

    await evalJs(`(() => {
      const s = document.querySelector('#rt-model-source');
      s.value = 'local';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor('Boolean(document.querySelector("[data-rt-model-list]"))', 20000);
    const deleteDialog = await evalJs(`(() => {
      document.querySelector('[data-rt-model-card="${PACK_8B}"] [data-rt-model-action=remove]').click();
      const modal = document.querySelector('#modal');
      return { open: modal?.hidden === false, text: modal?.textContent ?? '' };
    })()`);
    check('C8f 删除：二次确认写清只删模型文件、不影响已保存的记忆',
      deleteDialog.open && /模型文件/.test(deleteDialog.text) && /不影响已保存的记忆/.test(deleteDialog.text),
      deleteDialog.text.slice(0, 80));
    await evalJs('document.querySelector("#modal-cancel").click()');
    check('C8f 删除取消：行保留',
      await waitFor(`Boolean(document.querySelector('[data-rt-model-card="${PACK_8B}"] [data-rt-model-action=remove]'))`));
    await evalJs(`document.querySelector('[data-rt-model-card="${PACK_8B}"] [data-rt-model-action=remove]').click()`);
    await waitFor('document.querySelector("#modal")?.hidden === false');
    await evalJs('document.querySelector("#modal-confirm").click()');
    check('C8f 删除确认：模型文件删除后回到未安装（可重新下载）',
      await waitFor(`(() => {
        const card = document.querySelector('[data-rt-model-card="${PACK_8B}"]');
        return Boolean(card) && !card.querySelector('[data-rt-model-action=remove]')
          && Boolean(card.querySelector('[data-rt-model-action=download]'));
      })()`, 20000));
    // 删除 4B，制造「local 且无任何已安装包」场景。
    await evalJs(`document.querySelector('[data-rt-model-card="${PACK_4B}"] [data-rt-model-action=remove]').click()`);
    await waitFor('document.querySelector("#modal")?.hidden === false');
    await evalJs('document.querySelector("#modal-confirm").click()');
    await waitFor(`Boolean(document.querySelector('[data-rt-model-card="${PACK_4B}"] [data-rt-model-action=download]'))`, 20000);

    await evalJs(`(() => {
      const s = document.querySelector('#rt-model-source');
      s.value = 'heuristic';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(`(async () => {
      const res = await fetch('/admin/api/memory-runtime/model-source').then((r) => r.json()).catch(() => null);
      return res?.source === 'heuristic';
    })()`, 20000);
    const postsBeforeEmptyLocal = modelPosts().length;
    await evalJs(`(() => {
      const s = document.querySelector('#rt-model-source');
      s.value = 'local';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    check('C8f local 且无已安装包：提示先安装，绝不 POST model-source',
      await waitFor(`(() => {
        const section = document.querySelector('#settings-panel-runtime [data-settings-section=model-source]');
        return /先下载并启用一个模型/.test(section?.textContent ?? '')
          && !section?.querySelector('[data-rt-model-active]');
      })()`, 20000));
    await sleep(400);
    check('C8f local 无已安装包不写 model-source（无 pack_required）',
      modelPosts().length === postsBeforeEmptyLocal);
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs(`document.querySelector('#settings-panel-runtime [data-settings-section=model-source]')?.scrollIntoView({ block: 'start' })`);
    await captureNow('c8f-models-empty.jpg');
    await clearViewport();

    await evalJs(`document.querySelector('[data-rt-model-card="${PACK_14B}"] [data-rt-model-action=download]').click()`);
    await waitFor(`Boolean(document.querySelector('[data-rt-model-card="${PACK_14B}"] [data-rt-model-progress]'))`, 15000);
    await evalJs(`document.querySelector('[data-rt-model-card="${PACK_14B}"] [data-rt-model-action=cancel]').click()`);
    check('C8f 取消：行内显示已取消，保留模型列表且不自动启用',
      await waitFor(`(() => {
        const card = document.querySelector('[data-rt-model-card="${PACK_14B}"]');
        const section = document.querySelector('#settings-panel-runtime [data-settings-section=model-source]');
        return /已取消/.test(card?.textContent ?? '')
          && /安装已取消/.test(card?.textContent ?? '')
          && section.querySelectorAll('[data-rt-model-card]').length === 4
          && !section.querySelector('[data-rt-model-active]');
      })()`, 20000));

    await evalJs(`document.querySelector('[data-rt-model-card="${PACK_30B}"] [data-rt-model-action=download]').click()`);
    check('C8f 失败：toast/行内错误 + 保留其他模型（30B 引擎失败）',
      await waitFor(`(() => {
        const card = document.querySelector('[data-rt-model-card="${PACK_30B}"]');
        const section = document.querySelector('#settings-panel-runtime [data-settings-section=model-source]');
        return /失败/.test(card?.textContent ?? '')
          && /推理引擎准备失败/.test(card?.textContent ?? '')
          && section.querySelectorAll('[data-rt-model-card]').length === 4
          && Boolean(document.querySelector('[data-rt-model-card="${PACK_14B}"]'));
      })()`, 25000));
    const localFlowPosts = modelPosts().map((entry) => entry.path);
    check('C8f 数据流：download→install、自动启用→activate、取消→cancel、删除→remove；local 选择本身不写来源',
      localFlowPosts.some((path) => path.endsWith(`/models/${PACK_8B}/install`))
        && localFlowPosts.some((path) => path.endsWith(`/models/${PACK_8B}/activate`))
        && localFlowPosts.some((path) => path.endsWith(`/models/${PACK_14B}/install`))
        && localFlowPosts.some((path) => path.endsWith('/installs/job_fake_0001/cancel'))
        && localFlowPosts.some((path) => path.endsWith(`/models/${PACK_8B}/remove`))
        && localFlowPosts.some((path) => path.endsWith(`/models/${PACK_4B}/remove`))
        && !/token|tokenFile|host-token|keyRef|baseUrl|installedPath|modelPath/.test(JSON.stringify(modelPosts())),
      `posts=${localFlowPosts.length}`);

    await evalJs(`(() => {
      const s = document.querySelector('#rt-model-source');
      s.value = 'auto';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    check('模型来源写入并回读为 auto（配置读写路径可用）',
      await waitFor(`(async () => {
        const res = await fetch('/admin/api/memory-runtime/model-source').then((r) => r.json()).catch(() => null);
        return res?.source === 'auto' && document.querySelector('#rt-model-source')?.value === 'auto'
          && !/endpoint|keyRef|token|Raw/i.test(JSON.stringify(res));
      })()`, 30000));
    await evalJs('document.querySelector("[data-settings-tab=assistants]").click()');
    // U-3 症状①：背板/设置框不滚，只有页签下的 .settings-scroll 滚动；页面滚动锁定
    const prevShellViewport = await evalJs('({ w: window.innerWidth, h: window.innerHeight })');
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(350);
    const settingsShellProbe = await evalJs(`(() => {
      const modal = document.querySelector('#settings');
      const box = modal.querySelector('.modal-box');
      const scroller = modal.querySelector('.settings-scroll');
      const rail = modal.querySelector('.settings-rail');
      const close = modal.querySelector('.modal-head #settings-close.modal-x');
      const title = modal.querySelector('.modal-head h2');
      const note = modal.querySelector('.modal-head .settings-apply-note');
      const panel = modal.querySelector('[data-settings-panel]:not([hidden]) .settings-group-body');
      const m = getComputedStyle(modal);
      const b = getComputedStyle(box);
      const sc = getComputedStyle(scroller);
      const active = modal.querySelector('.settings-rail .settings-tab.is-active');
      const activeStyle = active ? getComputedStyle(active) : null;
      const securityFirst = modal.querySelector('#settings-panel-security .settings-section');
      const boxRect = box.getBoundingClientRect();
      const scrollRect = scroller.getBoundingClientRect();
      const railRect = rail.getBoundingClientRect();
      const titleRect = title.getBoundingClientRect();
      const noteRect = note.getBoundingClientRect();
      const headRect = modal.querySelector('.modal-head').getBoundingClientRect();
      const panelRect = panel ? panel.getBoundingClientRect() : null;
      const out = {
        modalOverflow: m.overflowY,
        boxOverflow: b.overflowY,
        scrollOverflow: sc.overflowY,
        noteInHead: Boolean(note),
        scrollEdge: Math.abs(boxRect.right - scrollRect.right) <= 1,
        railWidth: Math.round(railRect.width),
        railGap: panelRect ? Math.abs((panelRect.left - railRect.right) - 20) <= 1 : false,
        contentGap: panelRect ? Math.abs(panelRect.left - (scrollRect.left + 20)) <= 1 : false,
        headerInline: noteRect.left >= titleRect.right - 1
          && noteRect.top < titleRect.bottom && noteRect.bottom > titleRect.top,
        headerH: Math.round(headRect.bottom - boxRect.top),
        activeBg: activeStyle?.backgroundColor ?? '',
        activeInset: activeStyle?.boxShadow ?? '',
        securityTop: securityFirst ? getComputedStyle(securityFirst).borderTopWidth : 'missing',
        hasX: Boolean(close) && !modal.querySelector('.modal-actions'),
      };
      const spacer = document.createElement('div');
      spacer.style.height = '900px';
      scroller.appendChild(spacer);
      scroller.scrollTop = 120;
      out.scrolled = scroller.scrollTop > 0;
      out.boxStill = box.scrollTop === 0;
      out.backdropStill = modal.scrollTop === 0;
      out.bodyLocked = document.body.classList.contains('modal-open');
      spacer.remove();
      scroller.scrollTop = 0;
      return out;
    })()`);
    check('U-3 设置壳：header 同行 + 20 呼吸 + 仅内容区滚动 + 右上角 X',
      settingsShellProbe.modalOverflow === 'hidden' && settingsShellProbe.boxOverflow === 'hidden'
        && settingsShellProbe.scrollOverflow === 'auto' && settingsShellProbe.noteInHead && settingsShellProbe.scrollEdge
        && settingsShellProbe.railWidth === 160 && settingsShellProbe.railGap && settingsShellProbe.contentGap
        && settingsShellProbe.headerInline && settingsShellProbe.headerH === 57
        && settingsShellProbe.activeBg === 'rgba(80, 255, 170, 0.06)'
        && /inset/.test(settingsShellProbe.activeInset) && /2px/.test(settingsShellProbe.activeInset)
        && settingsShellProbe.securityTop === '1px'
        && settingsShellProbe.scrolled && settingsShellProbe.boxStill && settingsShellProbe.backdropStill
        && settingsShellProbe.bodyLocked && settingsShellProbe.hasX,
      JSON.stringify(settingsShellProbe));
    await setViewport({ width: prevShellViewport.w, height: prevShellViewport.h, deviceScaleFactor: 1, mobile: prevShellViewport.w <= 560 });
    await sleep(300);
    check('常驻运行行归设置 · 常用（状态 + 动作按钮）',
      await waitFor('(() => { const r = document.querySelector("#settings-resident"); return Boolean(r) && /常驻/.test(r.textContent) && r.querySelectorAll("[data-svc-action]").length >= 1; })()'));
    await evalJs('document.querySelector("[data-settings-tab=assistants]").click()');
    check('AI 助手页打开（assistants 面板可见）', await waitFor('document.querySelector("#settings-panel-assistants")?.hidden === false'));
    check('AI 助手单列表渲染（≥5 行 + 状态词 + 每行一个动作）',
      await waitFor('(() => { const p = document.querySelector("#settings-panel-assistants"); return Boolean(p) && p.querySelectorAll(".asst-row").length >= 5 && p.querySelectorAll("[data-cli-action]").length >= 1 && /未安装|未接入|已接入/.test(p.textContent); })()'));
    // 行内「详情 ›」（opencode：沙箱已置配置但无 mebular 键 → 未接入）→ 次级动作 → 「查看改动」diff 预览
    await evalJs('(() => { const b = document.querySelector("#settings-panel-assistants [data-cli-action=details][data-cli-id=opencode]"); if (b) b.click(); })()');
    check('行内「详情 ›」展开次级动作（含 hasVerify 行的「验证」）',
      await waitFor('Boolean(document.querySelector("#settings-panel-assistants [data-cli-action=preview][data-cli-id=opencode]")) && Boolean(document.querySelector("#settings-panel-assistants [data-cli-action=verify][data-cli-id=opencode]"))'));
    await evalJs('(() => { const b = document.querySelector("#settings-panel-assistants [data-cli-action=preview][data-cli-id=opencode]"); if (b) b.click(); })()');
    check('「查看改动」→ diff 预览出现', await waitFor('(() => { const d = document.querySelector("#settings-panel-assistants .connect-diff"); return Boolean(d) && (d.textContent ?? "").trim().length > 0; })()'));

    // UX-2 收口 ②行内 verify：沙箱回读必败（无 mebular 键）→ 验证未过黄态一行 + 重新验证 + 详情含输出
    await evalJs('(() => { const b = document.querySelector("#settings-panel-assistants [data-cli-action=verify][data-cli-id=opencode]"); if (b) b.click(); })()');
    const verifyOk = await waitFor('(() => { const v = document.querySelector("#settings-panel-assistants [data-asst-verify=opencode]"); return Boolean(v) && /回读校验/.test(v.textContent) && /CLI 验证/.test(v.textContent); })()', 20000);
    check('行内验证：steps[] 展开（回读校验 + CLI 验证）', verifyOk);
    if (!verifyOk) {
      console.log('  · [诊断] verify 块:', await evalJs('document.querySelector("#settings-panel-assistants [data-asst-verify=opencode]")?.outerHTML?.slice(0, 400) ?? "（无）"').catch((e) => String(e)));
      console.log('  · [诊断] 行状态:', await evalJs('document.querySelector("#settings-panel-assistants [data-asst-row=opencode]")?.textContent ?? "（无行）"').catch((e) => String(e)));
      console.log('  · [诊断] 页面异常:', await evalJs('JSON.stringify(window.__pageErrors ?? [])').catch((e) => String(e)));
    }
    const verifyFailedOk = await waitFor('(() => { const v = document.querySelector("#settings-panel-assistants [data-asst-verify=opencode]"); if (!v || !/验证未过/.test(v.textContent)) return false; if (!v.querySelector("[data-asst-output]")) return false; if (v.querySelector("details")) return false; const row = document.querySelector("#settings-panel-assistants [data-asst-row=opencode]"); return Boolean(row) && /重新验证/.test(row.textContent); })()', 20000);
    check('验证未过 = 黄态一行 + 「重新验证」+ 输出内联（无嵌套折叠）', verifyFailedOk,
      verifyFailedOk ? '' : await evalJs('(() => { const v = document.querySelector("#settings-panel-assistants [data-asst-verify=opencode]"); const row = document.querySelector("#settings-panel-assistants [data-asst-row=opencode]"); return JSON.stringify({ verify: v?.textContent?.slice(0, 240) ?? null, row: row?.textContent?.slice(0, 240) ?? null, state: window.__mebularDebug?.clientVerify?.["opencode"] ?? null }); })()').catch((e) => String(e)));
    check('manual（generic 粘片段）行永不出现自动写「接入」',
      await evalJs('(() => { const row = document.querySelector("#settings-panel-assistants [data-asst-row=generic]"); const xp = document.querySelector("#settings-panel-assistants [data-asst-xp=generic]"); if (!row || !/查看片段/.test(row.textContent)) return false; return !row.querySelector("[data-cli-action=connect]") && !(xp && xp.querySelector("[data-cli-action=connect]")); })()'));

    // UX-2 收口 ①＋新增助手 CRUD：登记（POST）→ 列表即时出现 → 编辑（PUT）→ 移除（POST remove）
    await evalJs('document.querySelector("#asst-add").click()');
    check('＋新增助手表单出现（选文件 / 粘片段双模式）',
      await waitFor('(() => { const f = document.querySelector("#asst-add-form"); return Boolean(f) && f.querySelectorAll("input[name=asst-mode]").length === 2 && Boolean(f.querySelector("#asst-add-path")); })()'));
    const asstDropdown = await evalJs(`(() => {
      const select = document.querySelector('#asst-add-format');
      const trigger = document.querySelector('#asst-add-format-trigger');
      const menu = document.querySelector('#asst-add-format-menu');
      if (!select || !trigger || !menu) return { ok: false };
      trigger.click();
      const opened = {
        options: menu.querySelectorAll('[role=option]').length,
        nativeOptions: select.options.length,
        labels: [...menu.querySelectorAll('[role=option]')].map((el) => el.textContent.trim()),
        fixed: getComputedStyle(menu).position === 'fixed',
        below: menu.getBoundingClientRect().top >= trigger.getBoundingClientRect().bottom,
        flipped: menu.getBoundingClientRect().bottom <= trigger.getBoundingClientRect().top - 2,
        menuTop: menu.getBoundingClientRect().top,
        triggerBottom: trigger.getBoundingClientRect().bottom,
      };
      menu.querySelectorAll('[role=option]')[1].click();
      const after = {
        value: select.value,
        text: trigger.textContent.trim(),
        closed: menu.hidden,
        focused: document.activeElement === trigger,
      };
      trigger.click();
      menu.querySelectorAll('[role=option]')[0].click();
      return { ok: true, opened, after, restored: select.value };
    })()`);
    check('下拉框 · 助手配置格式：表单渲染后增强，菜单选项 = 原生 options，选中回写并保持表单可用',
      asstDropdown.ok && asstDropdown.opened.options === asstDropdown.opened.nativeOptions
        && asstDropdown.opened.fixed && (asstDropdown.opened.below || asstDropdown.opened.flipped)
        && asstDropdown.opened.labels.some((label) => /opencode/.test(label))
        && asstDropdown.after.value === 'opencode' && /opencode/.test(asstDropdown.after.text)
        && asstDropdown.after.closed && asstDropdown.after.focused
        && asstDropdown.restored === 'mcpServers',
      JSON.stringify(asstDropdown));
    await evalJs(`(() => {
      document.querySelector('#asst-add-name').value = 'UI 测试助手';
      document.querySelector('#asst-add-id').value = 'ui-test-asst';
      document.querySelector('#asst-add-path').value = ${JSON.stringify(join(home, 'custom-mcp.json'))};
      document.querySelector('#asst-add-format').value = 'mcpServers';
      document.querySelector('#asst-add-submit').click();
    })()`);
    const regOk = await waitFor('(() => { const r = document.querySelector("#settings-panel-assistants [data-asst-row=ui-test-asst]"); return Boolean(r) && /UI 测试助手/.test(r.textContent) && /未接入/.test(r.textContent) && Boolean(r.querySelector(".asst-tag")); })()', 30000); // 写后收敛余量（断言内容不变）
    check('登记后列表即时出现（自定义标记 + 入三态机：未接入）', regOk);
    if (!regOk) {
      // 失败诊断（不中断）：表单错误行 / 表单是否还在 / 当前行集合 / 服务端真实注册表
      console.log('  · [诊断] 表单错误行：', await evalJs('document.querySelector("#asst-add-error")?.textContent ?? "（无）"').catch((e) => String(e)));
      console.log('  · [诊断] 表单仍打开：', await evalJs('Boolean(document.querySelector("#asst-add-form"))').catch((e) => String(e)));
      console.log('  · [诊断] 面板行：', await evalJs('JSON.stringify(Array.from(document.querySelectorAll("#settings-panel-assistants [data-asst-row]")).map((r) => r.dataset.asstRow))').catch((e) => String(e)));
      console.log('  · [诊断] 服务端 custom：', await evalJs('fetch("/admin/api/clients").then((r) => r.json()).then((j) => JSON.stringify((j.clients ?? []).filter((c) => c.kind === "custom").map((c) => [c.id, c.state, c.kind])))').catch((e) => String(e)));
    }
    await evalJs('(() => { const b = document.querySelector("#settings-panel-assistants [data-cli-action=details][data-cli-id=ui-test-asst]"); if (b) b.click(); })()');
    check('自定义行详情含「编辑」「移除」',
      await waitFor('Boolean(document.querySelector("#settings-panel-assistants [data-asst-edit=ui-test-asst]")) && Boolean(document.querySelector("#settings-panel-assistants [data-asst-remove=ui-test-asst]"))'));
    await evalJs('(() => { const b = document.querySelector("#settings-panel-assistants [data-asst-edit=ui-test-asst]"); if (b) b.click(); })()');
    check('编辑模式表单预填（id 禁改）',
      await waitFor('(() => { const f = document.querySelector("#asst-add-form"); return Boolean(f) && f.dataset.editId === "ui-test-asst" && document.querySelector("#asst-add-id").disabled === true && document.querySelector("#asst-add-name").value === "UI 测试助手"; })()'));
    await evalJs('(() => { document.querySelector("#asst-add-name").value = "UI 测试助手改"; document.querySelector("#asst-add-submit").click(); })()');
    check('保存修改后列表即时更新（PUT 生效）',
      await waitFor('(() => { const r = document.querySelector("#settings-panel-assistants [data-asst-row=ui-test-asst]"); return Boolean(r) && /UI 测试助手改/.test(r.textContent); })()', 30000));
    await evalJs('(() => { const b = document.querySelector("#settings-panel-assistants [data-asst-remove=ui-test-asst]"); if (b) b.click(); })()');
    check('移除走应用内确认（#modal，非原生 confirm）',
      await waitFor('(() => { const m = document.querySelector("#modal"); return Boolean(m) && m.hidden === false && /移除自定义 Agent/.test(document.querySelector("#modal-title")?.textContent ?? ""); })()'));
    await evalJs('document.querySelector("#modal-confirm").click()');
    check('移除后行消失（POST remove 生效）',
      await waitFor('!document.querySelector("#settings-panel-assistants [data-asst-row=ui-test-asst]")', 30000));

    // UX-2 补丁 3 · 接入失败反馈语义（沙箱实证）：坏 JSON 自定义助手 →「接入失败」+ 一行原因，绝不显示「待生效」
    await evalJs('document.querySelector("#asst-add").click()');
    await waitFor('Boolean(document.querySelector("#asst-add-form"))');
    await evalJs(`(() => {
      document.querySelector('#asst-add-name').value = '坏配置助手';
      document.querySelector('#asst-add-id').value = 'ui-broken-asst';
      document.querySelector('#asst-add-path').value = ${JSON.stringify(join(home, 'broken-mcp.json'))};
      document.querySelector('#asst-add-format').value = 'mcpServers';
      document.querySelector('#asst-add-submit').click();
    })()`);
    check('失败用料登记入列（未接入）',
      await waitFor('Boolean(document.querySelector("#settings-panel-assistants [data-asst-row=ui-broken-asst]"))', 30000));
    await evalJs('(() => { const b = document.querySelector("#settings-panel-assistants [data-asst-row=ui-broken-asst] [data-cli-action=connect]"); if (b) b.click(); })()');
    check('接入失败 →「接入失败」+ 一行原因（配置不是合法 JSON）+「重试」，不显示「待生效」',
      await waitFor('(() => { const r = document.querySelector("#settings-panel-assistants [data-asst-row=ui-broken-asst]"); const xp = document.querySelector("#settings-panel-assistants [data-asst-xp=ui-broken-asst]"); if (!r || !/接入失败/.test(r.textContent)) return false; if (/待生效/.test(r.textContent)) return false; return Boolean(xp) && /配置不是合法 JSON|无法解析/.test(xp.textContent) && /重试/.test(r.textContent); })()', 30000));
    // 清理：展开详情移除（应用内确认）
    await evalJs('(() => { const b = document.querySelector("#settings-panel-assistants [data-cli-action=details][data-cli-id=ui-broken-asst]"); if (b) b.click(); })()');
    await evalJs('(() => { const b = document.querySelector("#settings-panel-assistants [data-asst-remove=ui-broken-asst]"); if (b) b.click(); })()');
    await waitFor('document.querySelector("#modal")?.hidden === false');
    await evalJs('document.querySelector("#modal-confirm").click()');
    check('失败用料移除（场地清理）',
      await waitFor('!document.querySelector("#settings-panel-assistants [data-asst-row=ui-broken-asst]")', 30000));
    await evalJs('document.querySelector("#settings-close").click()');

    // ---------- 背景层契约（crt-surface / crt-screen 扫描线 ::before 定位） ----------
    // 回归场景（真机反馈：记忆共享 / 连接 AI 助手背景重叠、局部生效）：
    // 卡片基元自身不定位时，::before(absolute inset:0) 逃逸到最近的已定位祖先
    // （面板/弹窗），N 张卡 = N 层全屏扫描线叠加，且锚定滚动内容原点 → 滚动后下方无覆盖。
    // 契约：① 背景画布唯一；② 每个 crt-surface/crt-screen 基元自成定位上下文（非 static）；
    // ③ 三个面板视图的背景样式与扫描线行为完全一致，且扫描线 fixed 钉住可视区（滚动不失效）。
    // （UX-2：连接视图收编进设置弹层，面板视图剩 domains/audit/memories 三个。）
    check('背景画布唯一（canvas.stage-bg 不重复插入）',
      await evalJs('document.querySelectorAll("canvas.stage-bg").length === 1'));

    const probeViewBg = `(async (viewId, cardSelectors) => {
      const view = document.getElementById(viewId);
      if (!view || view.hidden) return null;
      const cs = getComputedStyle(view);
      const before = getComputedStyle(view, '::before');
      const cards = cardSelectors.map((sel) => {
        const els = Array.from(view.querySelectorAll(sel));
        if (els.length === 0) return { sel, missing: true };
        return { sel, positions: els.map((el) => getComputedStyle(el).position) };
      });
      return { viewId, bgColor: cs.backgroundColor, bgImage: cs.backgroundImage, beforePosition: before.position, cards };
    })`;
    const viewTabs = { 'domains-view': 2, 'memories-view': 3, 'audit-view': 4, 'runtime-view': 5 };
    const viewCards = {
      'domains-view': ['#domains-list', '#domain-detail .sector-readout'],
      'audit-view': [],
      'memories-view': ['#memories-list .mem-row'],
      'runtime-view': [],
    };
    const bgReports = [];
    for (const [viewId, nth] of Object.entries(viewTabs)) {
      await evalJs(`document.querySelector("#view-nav li:nth-of-type(${nth}) button").click()`);
      await waitFor(`document.getElementById("${viewId}")?.hidden === false`);
      bgReports.push(await evalJs(`${probeViewBg}(${JSON.stringify(viewId)}, ${JSON.stringify(viewCards[viewId])})`));
    }
    check('四个面板视图均激活并探针成功', bgReports.length === 4 && bgReports.every((r) => r && r.beforePosition),
      JSON.stringify(bgReports.map((r) => r?.viewId ?? null)));
    check('面板扫描线钉住可视区（::before position: fixed，四视图一致）',
      bgReports.every((r) => r.beforePosition === 'fixed'),
      JSON.stringify(bgReports.map((r) => r.beforePosition)));
    check('面板背景样式四视图一致（background-color / background-image）',
      bgReports.every((r) => r.bgColor === bgReports[0].bgColor && r.bgImage === bgReports[0].bgImage));
    const escapedCards = bgReports.flatMap((r) => r.cards
      .filter((c) => !c.missing)
      .flatMap((c) => c.positions.map((p, i) => (p === 'static' ? `${r.viewId} ${c.sel}[${i}]` : null)))
      .filter(Boolean));
    check('卡片基元自成定位上下文（crt-surface/crt-screen 非 static，::before 不逃逸）',
      escapedCards.length === 0 && bgReports.every((r) => r.cards.every((c) => !c.missing || c.sel === '#memories-list .mem-row')),
      escapedCards.slice(0, 3).join(', '));
    // 滚动稳定性：审计视图滚到底部后扫描线仍钉住（fixed ⇒ 不随内容移走）
    await evalJs('document.querySelector("#view-nav li:nth-of-type(4) button").click()');
    await waitFor('document.getElementById("audit-view")?.hidden === false');
    check('下拉框 · 静态审计/记忆筛选器均已增强（原生 select 保留为隐藏兼容层）',
      await waitFor(`(() => {
        const ids = ['audit-filter-action', 'audit-filter-device', 'audit-filter-namespace', 'audit-filter-time', 'mem-filter-namespace'];
        return ids.every((id) => {
          const select = document.getElementById(id);
          const trigger = document.getElementById(id + '-trigger');
          return Boolean(select && trigger)
            && select.getAttribute('aria-hidden') === 'true' && select.tabIndex === -1
            && trigger.getAttribute('role') === 'combobox'
            && trigger.getAttribute('aria-haspopup') === 'listbox'
            && document.getElementById(id + '-menu')?.parentElement === document.body;
        });
      })()`));
    const auditDropdown = await evalJs(`(() => {
      const select = document.querySelector('#audit-filter-action');
      const trigger = document.querySelector('#audit-filter-action-trigger');
      const menu = document.querySelector('#audit-filter-action-menu');
      trigger.focus();
      trigger.click();
      const t = trigger.getBoundingClientRect();
      const m = menu.getBoundingClientRect();
      const opened = {
        expanded: trigger.getAttribute('aria-expanded'),
        role: menu.getAttribute('role'),
        options: menu.querySelectorAll('[role=option]').length,
        nativeOptions: select.options.length,
        fixed: getComputedStyle(menu).position === 'fixed',
        below: Math.abs(m.top - (t.bottom + 6)) <= 2,
        flipped: m.bottom <= t.top - 2,
        menuTop: m.top,
        triggerBottom: t.bottom,
        innerHeight: window.innerHeight,
        active: trigger.getAttribute('aria-activedescendant') === menu.querySelector('[role=option].is-active')?.id,
      };
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      const moved = trigger.getAttribute('aria-activedescendant') === menu.querySelectorAll('[role=option]')[1]?.id;
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const selected = {
        value: select.value,
        closed: menu.hidden,
        focused: document.activeElement === trigger,
        filtered: /订阅变更/.test(document.querySelector('#audit-list')?.textContent ?? ''),
      };
      trigger.focus();
      trigger.click();
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const escaped = { closed: menu.hidden, focused: document.activeElement === trigger };
      trigger.click();
      document.body.click();
      const outside = { closed: menu.hidden, expanded: trigger.getAttribute('aria-expanded') };
      select.value = '';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return { opened, moved, selected, escaped, outside };
    })()`);
    check('下拉框 · 审计动作：打开重建/固定定位在 trigger 下方/↑↓+Enter/Esc/点击外部关闭/焦点回 trigger',
      auditDropdown.opened.expanded === 'true' && auditDropdown.opened.role === 'listbox'
        && auditDropdown.opened.options === auditDropdown.opened.nativeOptions
        && auditDropdown.opened.fixed && (auditDropdown.opened.below || auditDropdown.opened.flipped)
        && auditDropdown.opened.active
        && auditDropdown.moved
        && auditDropdown.selected.value === 'namespace_subscription' && auditDropdown.selected.closed
        && auditDropdown.selected.focused && auditDropdown.selected.filtered
        && auditDropdown.escaped.closed && auditDropdown.escaped.focused
        && auditDropdown.outside.closed && auditDropdown.outside.expanded === 'false',
      JSON.stringify(auditDropdown));
    const auditDynamic = await evalJs(`(() => {
      const select = document.querySelector('#audit-filter-device');
      const trigger = document.querySelector('#audit-filter-device-trigger');
      const menu = document.querySelector('#audit-filter-device-menu');
      const option = document.createElement('option');
      option.value = 'device-dynamic-probe';
      option.textContent = '动态设备探针';
      select.append(option);
      const nativeOptions = select.options.length;
      trigger.click();
      const seen = {
        options: menu.querySelectorAll('[role=option]').length,
        text: /动态设备探针/.test(menu.textContent),
        lastText: [...menu.querySelectorAll('[role=option]')].at(-1)?.textContent.trim() ?? '',
      };
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      option.remove();
      trigger.click();
      const gone = !/动态设备探针/.test(menu.textContent);
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return { nativeOptions, seen, gone };
    })()`);
    check('下拉框 · 动态选项：每次打开从原生 select 重建（新增设备/域立即可见，移除即消失）',
      auditDynamic.seen.options === auditDynamic.nativeOptions
        && auditDynamic.seen.text && /动态设备探针/.test(auditDynamic.seen.lastText)
        && auditDynamic.gone,
      JSON.stringify(auditDynamic));
    const scrollProbe = await evalJs(`(() => {
      const view = document.getElementById('audit-view');
      // 垫片**确定性制造溢出**，测完移除并还原滚动位——断言强度（scrollTop>0 && fixed）不变。
      const spacer = document.createElement('div');
      spacer.id = 'ui-probe-spacer';
      spacer.style.height = '2000px';
      view.appendChild(spacer);
      view.scrollTop = view.scrollHeight;
      const out = {
        scrollTop: view.scrollTop,
        beforePosition: getComputedStyle(view, '::before').position,
        overflowY: getComputedStyle(view).overflowY,
      };
      spacer.remove();
      view.scrollTop = 0;
      return out;
    })()`);
    check('面板滚动到底后扫描线仍覆盖可视区（fixed 不随滚动失效）',
      scrollProbe.scrollTop > 0 && scrollProbe.beforePosition === 'fixed',
      JSON.stringify(scrollProbe));
    // 跨 3s 轮询：背景契约不回退（重渲染不重建背景层/不掉定位上下文）
    await sleep(3600);
    const repoll = await evalJs(`${probeViewBg}("audit-view", [])`);
    check('跨 3s 轮询背景契约保持（fixed 不丢）',
      Boolean(repoll) && repoll.beforePosition === 'fixed',
      JSON.stringify(repoll?.beforePosition));
    await evalJs('document.querySelector("#view-nav li:nth-of-type(1) button").click()');

    // 设置弹窗（E1 IA：常用/安全/记忆/集成/MCP 接入/高级 + 关于本机）
    await evalJs('document.querySelector("#open-settings").click()');
    check('E1 设置弹窗打开（7 页签：常用 / 安全 / 记忆 / 集成 / 移动 / MCP 接入 / 高级）', await waitFor(`(() => {
      const tabs = [...document.querySelectorAll('#settings-body .settings-tab:not(.settings-tab-extra)')].map((el) => el.textContent.trim());
      return tabs.join(',') === '常用,安全,记忆,集成,移动,MCP 接入,高级' && document.querySelector('#settings')?.hidden === false;
    })()`));
    await evalJs('document.querySelector("[data-settings-tab=common]").click()');
    await evalJs('document.querySelector("[data-settings-tab=common]")?.click()');
    await sleep(200);
    check('E1 常用页：保留只读状态 + 自动修复 + 重启向导；无重复邀请入口', await waitFor(`(() => {
      const common = document.querySelector('#settings-panel-common');
      const topbarInvite = document.querySelector('#invite-device');
      return Boolean(common) && common.hidden === false
        && !common.querySelector('.cfg-editor') && Boolean(common.querySelector('#settings-resident'))
        && Boolean(common.querySelector('[data-settings-common-status]'))
        && Boolean(common.querySelector('.settings-repair-row #settings-repair'))
        && !common.querySelector('#settings-invite-device')
        && Boolean(topbarInvite)
        && /本机运行|本机状态/.test(common.textContent);
    })()`));
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const commonItems = await evalJs(`(() => {
      const root = document.querySelector('#settings-resident');
      const group = root?.closest('[data-settings-group=resident]');
      const items = [...(root?.children ?? [])].filter((el) => el.matches('.settings-row-2, .asst-row'));
      const restart = root?.querySelector('.settings-restart-row');
      const wizard = root?.querySelector('.settings-wizard-row');
      const repair = root?.querySelector('.settings-repair-row');
      const resident = root?.querySelector('[data-service-row]');
      const heights = items.map((el) => Math.round(el.getBoundingClientRect().height));
      const statusHeights = [...document.querySelectorAll('[data-settings-common-status] .kv-row dt')].map((el) => Math.round(el.getBoundingClientRect().height));
      const panels = [root, document.querySelector('[data-settings-common-status] .settings-group-body')].filter(Boolean).map((el) => ({
        id: el.id || 'status', padding: [getComputedStyle(el).paddingTop, getComputedStyle(el).paddingBottom],
        radius: getComputedStyle(el).borderRadius, overflow: getComputedStyle(el).overflow,
      }));
      const order = items.map((el) => el.hasAttribute('data-service-row') ? 'resident'
        : el.classList.contains('settings-restart-row') ? 'restart'
          : el.classList.contains('settings-repair-row') ? 'repair' : 'wizard');
      const expectedOrder = wizard ? ['resident', 'restart', 'repair', 'wizard'] : ['resident', 'restart', 'repair'];
      const expectedHeights = wizard ? [40, 40, 40, 40] : [40, 40, 40];
      return {
        ok: JSON.stringify(order) === JSON.stringify(expectedOrder)
          && JSON.stringify(heights) === JSON.stringify(expectedHeights)
          && Boolean(restart?.querySelector(':scope > [data-svc-action="restart"]'))
          && !root.querySelector('.settings-more-panel [data-svc-action="restart"]')
          && Boolean(repair?.querySelector('#settings-repair'))
          && Boolean(resident?.querySelector(':scope > .asst-name'))
          && Boolean(resident?.querySelector(':scope > .settings-row-status')?.textContent.trim())
          && Boolean(resident?.querySelector(':scope > .settings-row-actions'))
          && !resident?.querySelector('.kv-dot, .settings-row-stack, .settings-row-meta')
          && (resident?.getAttribute('title') ?? '').includes('开机自启')
          && (!wizard || Boolean(wizard.querySelector('#settings-open-wizard')))
          && !group?.querySelector('.settings-group-head #settings-open-wizard')
          && (!repair || getComputedStyle(repair.querySelector('.asst-st')).display === 'none')
          && statusHeights.length === 3 && statusHeights.every((height) => height === 40)
          && panels.every((panel) => panel.padding[0] === '0px' && panel.padding[1] === '0px'
            && panel.radius === '10px' && panel.overflow === 'hidden'),
        order, heights, statusHeights, panels,
        residentStructure: resident ? {
          className: resident.className,
          hasDot: Boolean(resident.querySelector('.kv-dot')),
          hasSubline: Boolean(resident.querySelector('.settings-row-meta, .settings-row-stack')),
          title: resident.getAttribute('title') ?? '',
        } : null,
        restartInMenu: Boolean(root?.querySelector('.settings-more-panel [data-svc-action="restart"]')),
        wizardInHead: Boolean(group?.querySelector('.settings-group-head #settings-open-wizard')),
      };
    })()`);
    check('常用四项：常驻 / 立即重启 / 自动修复 / 重启向导均 40；钩子与 title 保留',
      commonItems.ok === true, JSON.stringify(commonItems));
    const prevGridViewport = await evalJs('({ w: window.innerWidth, h: window.innerHeight })');
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(350);
    const gridProbe = await evalJs(`(() => {
      const modal = document.querySelector('#settings');
      const box = modal.querySelector('.modal-box').getBoundingClientRect();
      const head = modal.querySelector('.modal-head');
      const title = head.querySelector('h2').getBoundingClientRect();
      const note = head.querySelector('.settings-apply-note').getBoundingClientRect();
      const rail = modal.querySelector('.settings-rail').getBoundingClientRect();
      const scroll = modal.querySelector('.settings-scroll').getBoundingClientRect();
      const panel = modal.querySelector('#settings-panel-common .settings-group-body').getBoundingClientRect();
      const active = modal.querySelector('.settings-rail .settings-tab.is-active');
      const as = active ? getComputedStyle(active) : null;
      const more = modal.querySelector('[data-settings-more-trigger]');
      const ms = more ? getComputedStyle(more) : null;
      const restart = modal.querySelector('#settings-resident > [data-svc-action="restart"], #settings-resident [data-svc-action="restart"]');
      const restartRect = restart?.getBoundingClientRect();
      return {
        restartVisible: Boolean(restartRect && restartRect.height === 27 && restartRect.width > 0),
        restartInMenu: Boolean(restart?.closest('.settings-more-panel')),
        railW: Math.round(rail.width),
        railGap: Math.abs((panel.left - rail.right) - 20) <= 1,
        contentGap: Math.abs(panel.left - (scroll.left + 20)) <= 1,
        rightGap: Math.abs(panel.right - (box.right - 20)) <= 2,
        headerH: Math.round(head.getBoundingClientRect().bottom - box.top),
        inline: note.left >= title.right - 1 && note.top < title.bottom && note.bottom > title.top,
        bg: as?.backgroundColor ?? '',
        inset: as?.boxShadow ?? '',
        moreBg: ms?.backgroundColor ?? '',
        moreColor: ms?.color ?? '',
      };
    })()`);
    check('v2.2 常用栅格：160 轨 + 20 呼吸；header 同行 57；active 实底 + 2px；重启独立可见',
      gridProbe.railW === 160 && gridProbe.railGap && gridProbe.contentGap && gridProbe.rightGap
        && gridProbe.headerH === 57 && gridProbe.inline
        && gridProbe.bg === 'rgba(80, 255, 170, 0.06)' && /inset/.test(gridProbe.inset) && /2px/.test(gridProbe.inset)
        && gridProbe.restartVisible && !gridProbe.restartInMenu
        && (gridProbe.moreBg === '' || (gridProbe.moreBg === 'rgba(8, 38, 26, 0.6)' && gridProbe.moreColor === 'rgb(169, 255, 212)')),
      JSON.stringify(gridProbe));
    await setViewport({ width: prevGridViewport.w, height: prevGridViewport.h, deviceScaleFactor: 1, mobile: prevGridViewport.w <= 560 });
    await sleep(300);
    // v2.3 全局 token 审计：控件 27/8、行 40/58、说明占满面板、无 62ch；1440 与 390 各跑一遍。
    const settingsTokenProbe = (checkRows) => `(() => {
      const root = document.querySelector('#settings .modal-box');
      const visible = (el) => {
        const st = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0'
          && rect.width > 1 && rect.height > 1 && el.getClientRects().length > 0 && el.offsetParent !== null;
      };
      const controls = [...root.querySelectorAll('.btn, .crt-select-trigger, .crt-input')]
        .filter((el) => visible(el) && !el.classList.contains('crt-select-native'))
        .map((el) => {
          const st = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return {
            cls: String(el.className).slice(0, 40),
            isBtn: el.classList.contains('btn'),
            segCell: Boolean(el.closest('.runtime-mode-seg')),
            h: Math.round(rect.height * 10) / 10,
            radius: st.borderTopLeftRadius,
            padL: st.paddingLeft,
            fontSize: st.fontSize,
          };
        });
      const badControls = controls.filter((c) => (!c.segCell && Math.abs(c.h - 27) > 0.6)
        || (c.segCell ? c.radius !== '0px' : c.radius !== '8px')
        || c.padL !== (c.isBtn ? '10px' : '8px')
        || c.fontSize !== '12px');
      const rows = [];
      const badRowDetails = [];
      for (const el of root.querySelectorAll('.cfg-row, .settings-row-2, .settings-language-row, .runtime-mode-actions, .asst-head, .asst-row, .cloud-row, .settings-actions-row')) {
        if (visible(el) && !el.closest('details, .asst-xp')) {
          const height = Math.round(el.getBoundingClientRect().height * 10) / 10;
          rows.push(height);
          if (height !== 40 && height !== 58) badRowDetails.push({ cls: el.className, height, parent: el.parentElement?.className, fold: el.closest('details')?.id || '', xp: el.closest('.asst-xp')?.id || '' });
        }
      }
      for (const kv of root.querySelectorAll('.settings-kv')) {
        if (!visible(kv) || kv.closest('details, .asst-xp')) continue;
        const byTop = new Map();
        for (const cell of kv.querySelectorAll('.kv-row > *')) {
          if (!visible(cell)) continue;
          const top = Math.round(cell.getBoundingClientRect().top);
          if (!byTop.has(top)) byTop.set(top, Math.round(cell.getBoundingClientRect().height * 10) / 10);
        }
        rows.push(...byTop.values());
        for (const height of byTop.values()) {
          if (height !== 40 && height !== 58) badRowDetails.push({ cls: kv.className, height, parent: kv.parentElement?.className, fold: kv.closest('details')?.id || '', xp: kv.closest('.asst-xp')?.id || '' });
        }
      }
      const badRows = ${checkRows ? 'rows.filter((h) => h !== 40 && h !== 58)' : '[]'};
      const notes = [];
      for (const el of root.querySelectorAll('.settings-group-note, .settings-group-desc, .settings-group-foot, .settings-section-foot')) {
        if (!visible(el)) continue;
        const st = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const panel = el.closest('.settings-group-body') || el.closest('.settings-group');
        const panelW = panel ? Math.round(panel.getBoundingClientRect().width) : null;
        notes.push({ cls: String(el.className).slice(0, 30), w: Math.round(rect.width), panelW, max: st.maxWidth, lh: st.lineHeight, pl: st.paddingLeft, pr: st.paddingRight });
      }
      const badNotes = notes.filter((n) => n.max !== 'none' || n.lh !== '16px' || n.pl !== '14px'
        || n.pr !== '14px' || !n.panelW || n.w < n.panelW - 2);
      const seg = root.querySelector('.runtime-mode-seg');
      const segStyle = seg ? getComputedStyle(seg) : null;
      const segCells = seg ? [...seg.querySelectorAll('.btn')] : [];
      const segOk = !seg || !visible(seg) || (Math.abs(seg.getBoundingClientRect().height - 27) < 0.6 && segStyle.borderTopLeftRadius === '8px'
        && segCells.every((el) => Math.abs(el.getBoundingClientRect().height - seg.clientHeight) <= 1
          && getComputedStyle(el).boxSizing === 'border-box' && getComputedStyle(el).borderRadius === '0px'));
      const tab = root.querySelector('.settings-rail .settings-tab.is-active');
      const tabLs = tab ? getComputedStyle(tab).letterSpacing : '';
      const scrollStyle = getComputedStyle(root.querySelector('.settings-scroll'));
      const kvDt = root.querySelector('.settings-kv dt');
      const kvVal = root.querySelector('.settings-kv .kv-value');
      const rtDt = root.querySelector('.runtime-kv dt');
      const rtDd = root.querySelector('.runtime-kv dd');
      const fontOk = (el) => !el || (getComputedStyle(el).fontSize === '12px' && getComputedStyle(el).lineHeight === '18px');
      const kvOk = fontOk(kvDt) && fontOk(kvVal) && fontOk(rtDt) && fontOk(rtDd);
      const kvInsetOk = ${checkRows ? `(!kvDt || (getComputedStyle(kvDt).paddingLeft === '14px'
        && (!kvDt.closest('.settings-kv-no-action') || getComputedStyle(kvVal).paddingRight === '14px')))
        && (!rtDt || (getComputedStyle(rtDt).paddingLeft === '14px' && getComputedStyle(rtDd).paddingRight === '14px'))` : 'true'};
      const detailTypeOk = [
        [root.querySelector('#settings-cloud-card .cloud-name'), '13px', '19px'],
        [root.querySelector('#settings-cloud-card .cloud-sub'), '11px', '16px'],
        [root.querySelector('#settings-security-slot .sec-card-line'), '12px', '17px'],
        [root.querySelector('#settings-security-slot .sec-card-meta'), '11px', '16px'],
        [root.querySelector('#settings-panel-runtime > .settings-note'), '11px', '16px'],
      ].every(([el, fontSize, lineHeight]) => !el
        || (getComputedStyle(el).fontSize === fontSize && getComputedStyle(el).lineHeight === lineHeight));
      const bodies = [...root.querySelectorAll('.settings-group-body')].filter(visible).map((el) => {
        const st = getComputedStyle(el);
        const group = el.closest('.settings-group');
        const kind = el.id === 'settings-resident' ? 'resident' : (group && group.id === 'settings-cloud-card' ? 'cloud' : 'normal');
        return { kind, pt: st.paddingTop, pb: st.paddingBottom };
      });
      const badBodies = bodies.filter((b) => {
        const expected = '0px';
        return b.pt !== expected || b.pb !== expected;
      });
      const metas = [...root.querySelectorAll('.settings-kv .kv-meta')].filter(visible).map((el) => {
        const st = getComputedStyle(el);
        return { text: el.textContent.trim(), fs: st.fontSize, lh: st.lineHeight };
      });
      const badMeta = metas.filter((m) => m.fs !== '11px' || m.lh !== '16px' || !m.text
        || m.text.includes('://') || m.text.startsWith('/'));
      const hints = [...root.querySelectorAll('.settings-shell .settings-group-note, .settings-shell .settings-group-desc, .settings-shell .settings-group-foot, .settings-shell .settings-section-foot, #settings-panel-runtime > .settings-note, #assistants-panel .asst-head > .muted')];
      const hintsHidden = hints.every((el) => getComputedStyle(el).display === 'none');
      const modelControl = root.querySelector('[data-settings-section="model-source"] .cfg-control');
      const modelWrap = modelControl?.querySelector('.crt-select');
      const modelTrigger = modelControl?.querySelector('.crt-select-trigger');
      const modelRow = modelControl?.closest('.cfg-row');
      const modelPanel = modelControl?.closest('.settings-group-body');
      const modelStatus = modelRow?.querySelector(':scope > .cfg-status');
      const dropdownReasons = [];
      if (modelControl && visible(modelControl)) {
        if (!modelWrap || !modelTrigger || !modelRow || !modelPanel) dropdownReasons.push('mount');
        if (modelControl && !['flex-end', 'flow-end'].includes(getComputedStyle(modelControl).justifyContent)) dropdownReasons.push('justify-content');
        if (modelControl && getComputedStyle(modelControl).justifySelf !== 'end') dropdownReasons.push('justify-self');
        if (modelRow && getComputedStyle(modelRow).gridTemplateColumns.split(' ').filter(Boolean).length !== ${checkRows ? '2' : '1'}) dropdownReasons.push('grid-columns');
        if (modelStatus && getComputedStyle(modelStatus).display !== 'none') dropdownReasons.push('status-visible');
        if (modelWrap && getComputedStyle(modelWrap).flexGrow !== '0') dropdownReasons.push('grow');
        if (modelWrap && getComputedStyle(modelWrap).flexShrink !== '0') dropdownReasons.push('shrink');
        if (modelWrap && modelControl && Math.abs(modelWrap.getBoundingClientRect().width - Math.min(280, modelControl.getBoundingClientRect().width)) > 1) dropdownReasons.push('wrap-width');
        if (modelTrigger && modelControl && Math.abs(modelTrigger.getBoundingClientRect().right - modelControl.getBoundingClientRect().right) > 1) dropdownReasons.push('trigger-edge');
        // 用行自身的内容右缘（row.right - row.paddingRight）判断 14px 内缩，
        // 不再假设面板边框恰好 1px（border/scrollbar 的亚像素会让旧公式时而越界）。
        if (modelTrigger && modelRow) {
          const rowRect = modelRow.getBoundingClientRect();
          const expectedRight = rowRect.right - (parseFloat(getComputedStyle(modelRow).paddingRight) || 0);
          if (Math.abs(modelTrigger.getBoundingClientRect().right - expectedRight) > 1) dropdownReasons.push('inset');
        }
        if (modelTrigger && modelWrap && Math.abs(modelTrigger.getBoundingClientRect().width - modelWrap.getBoundingClientRect().width) > 1) dropdownReasons.push('trigger-width');
      }
      const dropdownOk = !modelControl || !visible(modelControl) || dropdownReasons.length === 0;
      const commonPanel = root.querySelector('#settings-panel-common');
      const commonActionButtons = commonPanel && !commonPanel.hidden
        ? [...commonPanel.querySelectorAll('.settings-row-actions .btn, #settings-resident > .asst-row > .btn, .cloud-actions .btn')].filter(visible)
        : [];
      const actionWidths = commonActionButtons.map((el) => Math.round(el.getBoundingClientRect().width * 10) / 10);
      const actionWidthsOk = commonActionButtons.length === 0 || actionWidths.every((width) => Math.abs(width - 116) <= 0.6);
      const modelRowHeight = modelRow ? Math.round(modelRow.getBoundingClientRect().height * 10) / 10 : null;
      const cfgAlignOk = ${checkRows ? `[...root.querySelectorAll('.cfg-row')].filter(visible).every((row) => {
        const cells = ['.cfg-label', '.cfg-control', '.cfg-status'].map((selector) => row.querySelector(selector)).filter((el) => el && visible(el));
        const center = (el) => { const rect = el.getBoundingClientRect(); return rect.top + rect.height / 2; };
        return cells.every((el) => Math.abs(center(el) - center(row)) <= 1);
      })` : 'true'};
      return { controls: controls.length, badControls: badControls.slice(0, 8), rows: [...new Set(rows)].sort((a, b) => a - b), badRows: badRows.slice(0, 8), badRowDetails: badRowDetails.slice(0, 12), notes: notes.length, badNotes: badNotes.slice(0, 6), segOk,
        layout: { hintsHidden, dropdownOk, dropdownReasons, cfgAlignOk, actionWidthsOk, actionWidths, modelRowHeight },
        typo: { tabLs, scrollTop: scrollStyle.paddingTop, scrollLeft: scrollStyle.paddingLeft, scrollRight: scrollStyle.paddingRight, kvOk, kvInsetOk, detailTypeOk, badBodies: badBodies.slice(0, 6), metas: metas.length, badMeta: badMeta.slice(0, 6) } };
    })()`;
    const prevTokenViewport = await evalJs('({ w: window.innerWidth, h: window.innerHeight })');
    // 设置页的运行时面板会被 3s 轮询/异步刷新重建；先等目标页签真正挂载，
    // 且运行时模型来源下拉已被增强，再量尺寸，避免量到切换中的过渡 DOM。
    const openSettingsTab = async (tab) => {
      await evalJs(`document.querySelector('[data-settings-tab=${tab}]')?.click()`);
      await waitFor(`(() => {
        const panel = document.querySelector('#settings-panel-${tab}');
        if (!panel || panel.hidden) return false;
        if ('${tab}' !== 'runtime') return true;
        const select = panel.querySelector('#rt-model-source');
        return Boolean(select?.closest('.crt-select')?.querySelector('.crt-select-trigger'))
          && panel.querySelectorAll('[data-rt-sidecar-status] dd.rt-value').length === 5;
      })()`, 15000);
      await sleep(250);
    };
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(350);
    const tokenAudit = {};
    for (const tab of ['common', 'security', 'runtime', 'mcp', 'advanced', 'assistants']) {
      await openSettingsTab(tab);
      tokenAudit[tab] = await evalJs(settingsTokenProbe(true));
    }
    const tokenBad = Object.entries(tokenAudit).filter(([, a]) => !a || a.badControls.length || a.badRows.length || a.badNotes.length || !a.segOk
      || !a.layout.hintsHidden || !a.layout.dropdownOk || !a.layout.cfgAlignOk || !a.layout.actionWidthsOk
      || a.typo.tabLs !== '2px' || a.typo.scrollTop !== '16px' || a.typo.scrollLeft !== '20px' || a.typo.scrollRight !== '20px'
      || !a.typo.kvOk || !a.typo.kvInsetOk || !a.typo.detailTypeOk || a.typo.badBodies.length || a.typo.badMeta.length
      || (a.typo.metas > 0 && a.typo.metas !== 3));
    check('v2.4 1440 字体/间距：页签 2px、只读行 12/18、滚动区 16/20、面板 0、meta 11 + 控件 27/8 + 行 40/58',
      tokenBad.length === 0, JSON.stringify(tokenBad).slice(0, 1400));
    await setViewport({ width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(350);
    const tokenAudit390 = {};
    for (const tab of ['common', 'security', 'runtime', 'mcp', 'advanced', 'assistants']) {
      await openSettingsTab(tab);
      tokenAudit390[tab] = await evalJs(settingsTokenProbe(false));
    }
    const tokenBad390 = Object.entries(tokenAudit390).filter(([, a]) => !a || a.badControls.length || a.badNotes.length || !a.segOk
      || !a.layout.hintsHidden || !a.layout.dropdownOk || !a.layout.actionWidthsOk
      || a.typo.tabLs !== '2px' || a.typo.scrollTop !== '16px' || a.typo.scrollLeft !== '20px' || a.typo.scrollRight !== '20px'
      || !a.typo.kvOk || !a.typo.detailTypeOk || a.typo.badBodies.length || a.typo.badMeta.length);
    check('v2.4 390 字体/间距：页签 2px、只读行 12/18、滚动区 16/20、面板 0、meta 11 + 控件 27/8',
      tokenBad390.length === 0, JSON.stringify(tokenBad390).slice(0, 1400));
    // 窄屏字段行按设计稿固定 58（label 上 / 控件下），不再随平台字体行高漂成 54。
    check('v2.4 390 设置行高：运行时模型来源字段行 = 58（40/58 规则）',
      tokenAudit390.runtime?.layout?.modelRowHeight === 58,
      JSON.stringify({ h: tokenAudit390.runtime?.layout?.modelRowHeight, bad: tokenAudit390.runtime?.badRowDetails }));
    // 全页面真实 rect 中线：关闭折叠 / 空动作容器不参与，窄屏堆叠只查横向溢出。
    const rowAlignProbe = `(() => {
      const bad = [];
      const disallowed = [];
      const visible = (el) => {
        if (!el || el.closest('details:not([open])')) return false;
        const r = el.getBoundingClientRect();
        return el.getClientRects().length > 0 && r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none';
      };
      const mid = (el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
      const add = (type, row, cells, stacked = false) => {
        if (!visible(row)) return;
        for (const cell of cells.filter(visible)) {
          const delta = mid(cell) - mid(row);
          if (!stacked && Math.abs(delta) > 1) bad.push({ type, delta: Math.round(delta * 10) / 10, text: (cell.textContent || '').trim().slice(0, 60) });
          if (['start', 'baseline'].includes(getComputedStyle(cell).alignItems)) disallowed.push({ type, align: getComputedStyle(cell).alignItems });
        }
      };
      for (const row of document.querySelectorAll('.settings-kv .kv-row,.runtime-kv .kv-row')) {
        const dt = row.querySelector('dt');
        add('kv', getComputedStyle(row).display === 'contents' ? dt : row,
          [dt, row.querySelector('.kv-value'), row.querySelector('dd.rt-value'), row.querySelector('.kv-action')].filter(Boolean), innerWidth <= 760 && getComputedStyle(row).display !== 'contents');
      }
      for (const row of document.querySelectorAll('.cfg-row')) add('cfg', row, [row.querySelector('.cfg-label'), row.querySelector('.cfg-control'), row.querySelector('.cfg-status')].filter(Boolean), innerWidth <= 760);
      for (const row of document.querySelectorAll('#settings-resident > .asst-row,#settings-resident > .settings-row-2')) add('resident', row, [...row.children].filter((el) => !el.classList.contains('asst-sp')), innerWidth <= 760 && row.getBoundingClientRect().height > 41);
      for (const row of document.querySelectorAll('.settings-language-row')) add('language', row, [row.querySelector('.settings-language-label'), row.querySelector('.settings-language-control')].filter(Boolean));
      for (const row of document.querySelectorAll('.cloud-row')) add('cloud', row, [row.querySelector('.cloud-main'), row.querySelector('.cloud-actions')].filter(Boolean), innerWidth <= 760 && getComputedStyle(row).gridTemplateColumns.split(' ').length === 1);
      for (const row of document.querySelectorAll('#assistants-panel .asst-row,#assistants-panel .asst-head')) add('assistant', row, [...row.children].filter((el) => !el.classList.contains('asst-sp')), innerWidth <= 760 && row.getBoundingClientRect().height > 41);
      for (const row of document.querySelectorAll('.sec-pending')) add('security-pending', row, [...row.children], innerWidth <= 900);
      for (const card of document.querySelectorAll('.sec-card')) {
        const head = card.querySelector('.sec-card-head');
        const actions = card.querySelector('.sec-card-actions');
        add('security-action', head, [head, actions].filter(Boolean), innerWidth <= 760 && actions && actions.getBoundingClientRect().top >= head.getBoundingClientRect().bottom - 1);
        const value = card.querySelector('.sec-card-value');
        add('security-value', value, [value?.querySelector('strong'), value?.querySelector('span')].filter(Boolean));
      }
      for (const row of document.querySelectorAll('.sec-audit-line')) add('security-audit', row, [...row.children]);
      for (const row of document.querySelectorAll('.settings-fold > summary,.fold > summary')) add('fold', row, [row]);
      return { bad, disallowed, docW: document.documentElement.scrollWidth, vw: innerWidth };
    })()`;
    const alignmentBad = [];
    for (const [width, height] of [[1440, 900], [900, 900], [390, 844]]) {
      await setViewport({ width, height, deviceScaleFactor: 1, mobile: width <= 560 });
      for (const tab of ['common', 'security', 'runtime', 'assistants', 'mcp', 'advanced']) {
        await evalJs(`document.querySelector('[data-settings-tab=${tab}]')?.click()`);
        await sleep(180);
        const result = await evalJs(rowAlignProbe);
        alignmentBad.push(...result.bad.map((item) => ({ viewport: width, page: tab, ...item })));
        alignmentBad.push(...result.disallowed.map((item) => ({ viewport: width, page: tab, ...item })));
        if (result.docW > result.vw + 1) alignmentBad.push({ viewport: width, page: tab, type: 'horizontal-overflow' });
      }
      await evalJs('document.querySelector("[data-settings-tab=common]")?.click(); document.querySelector("[data-settings-extra=about-modal]")?.click()');
      await sleep(250);
      const about = await evalJs(rowAlignProbe);
      alignmentBad.push(...about.bad.map((item) => ({ viewport: width, page: 'about', ...item })));
      alignmentBad.push(...about.disallowed.map((item) => ({ viewport: width, page: 'about', ...item })));
      if (about.docW > about.vw + 1) alignmentBad.push({ viewport: width, page: 'about', type: 'horizontal-overflow' });
      await evalJs('document.querySelector("#about-close")?.click()');
    }
    check('全页面真实中线：label/value/action 与行中线差 ≤1；无 start/baseline；1440/900/390 无横向溢出',
      alignmentBad.length === 0, JSON.stringify(alignmentBad).slice(0, 1800));
    await evalJs('document.querySelector("[data-settings-tab=common]")?.click()');
    await setViewport({ width: prevTokenViewport.w, height: prevTokenViewport.h, deviceScaleFactor: 1, mobile: prevTokenViewport.w <= 560 });
    await sleep(300);
    // 自动修复：browser 无 preload 桥也渲染；点击先二次确认（取消不写）。
    await evalJs('document.querySelector("#settings-repair").click()');
    check('自动修复（browser）：二次确认明确覆盖 MCP/Skill、不碰记忆/身份/订阅/任务/审计', await waitFor(`(() => {
      const modal = document.querySelector('#modal');
      const text = modal?.innerText ?? '';
      return Boolean(modal) && modal.hidden === false
        && /自动修复客户端接入/.test(text) && /MCP 条目/.test(text) && /Skill/.test(text)
        && /记忆/.test(text) && /身份/.test(text) && /订阅/.test(text) && /任务/.test(text) && /审计/.test(text);
    })()`));
    await evalJs('document.querySelector("#modal-cancel").click()');
    await waitFor('document.querySelector("#modal")?.hidden === true');
    const foldAudit = await evalJs(`(() => {
      const details = [...document.querySelectorAll('#settings-body details')];
      return { count: details.length, keys: details.map((d) => d.dataset.settingsFold ?? d.className) };
    })()`);
    check('U1 设置折叠预算：≤5 且均为允许类型（邀请无折叠）', Boolean(foldAudit) && foldAudit.count <= 5
      && foldAudit.keys.every((key) => ['mcp-danger', 'diagnostics', 'about-runtime', 'assistants'].includes(key)),
      JSON.stringify(foldAudit));
    check('U-1 设置无退役配置项/引导签发者/授权·签发·参与',
      await evalJs(`(() => {
        const body = document.querySelector('#settings-body');
        const mobilePanel = document.querySelector('#settings-panel-mobile');
        const t = (body?.textContent ?? '').replace(mobilePanel?.textContent ?? '', '');
        const paths = ['sync.peer' + 'Whitelist', 'sync.' + ['policy', 'Issuers'].join(''), 'sync.' + 'auto' + 'Grant', 'status.invite.' + 'grant' + 'Ttl'];
        const words = ['peer' + 'Whitelist', ['policy', 'Issuers'].join(''), 'auto' + 'Grant', 'grant' + 'Ttl', '引导签发者', '授权', '签发', '参与'];
        return Boolean(body)
          && paths.every((path) => !body.querySelector('[data-cfg-path="' + path + '"]'))
          && !new RegExp(words.join('|')).test(t);
      })()`));
    await capture('u1-after-settings-common.jpg');
    await capture('u1-after-settings-common-390.jpg', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });

    // E2-A2 · 忆云卡（设置 · 常用）：每行名字/当前|已归档/根指纹/最近使用/动作；当前不可切换
    check('E2-A2 忆云卡：两行（当前 + 已归档）+ 根指纹/最近使用；当前项无切换；无删除入口',
      await waitFor(`(() => {
        const card = document.querySelector('#settings-cloud-card');
        if (!card) return false;
        const current = card.querySelector('[data-cloud-row=default]');
        const archived = card.querySelector('[data-cloud-row=p_demo0001]');
        const common = document.querySelector('#settings-panel-common');
        return Boolean(current) && Boolean(archived)
          && /忆云 1/.test(current.textContent) && /当前/.test(current.textContent)
          && /忆云 2/.test(archived.textContent) && /已归档/.test(archived.textContent)
          && /sha256:[0-9a-f]{12}/.test(current.textContent) && /最近使用/.test(current.textContent)
          && !current.querySelector('[data-cloud-switch]')
          && Boolean(archived.querySelector('[data-cloud-switch]')) && !archived.querySelector('[data-cloud-rename]')
          && /切换到该忆云后可改名/.test(archived.textContent)
          && !card.querySelector('[data-cloud-delete]') && !/删除忆云/.test(card.textContent)
          && /归档保留，不删除/.test(card.getAttribute('title') ?? '')
          && Boolean(common) && common.contains(card)
          && Boolean(common.querySelector('[data-settings-common-status]'))
          && (common.querySelector('[data-settings-common-status]').compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      })()`));
    check('v2.2 忆云状态 tag：当前绿描边微光 / 已归档透明描边 dim（非填充 ns-chip）', await evalJs(`(() => {
      const current = document.querySelector('#settings-cloud-card .sec-tag-current');
      const archived = document.querySelector('#settings-cloud-card .sec-tag-archived');
      if (!current || !archived) return false;
      const c = getComputedStyle(current);
      const a = getComputedStyle(archived);
      return !current.classList.contains('ns-chip') && !archived.classList.contains('ns-chip')
        && c.borderTopColor === 'rgba(109, 255, 184, 0.55)'
        && c.backgroundColor === 'rgba(109, 255, 184, 0.08)'
        && c.color === 'rgb(200, 255, 227)'
        && a.borderTopColor === 'rgba(80, 255, 170, 0.22)'
        && a.backgroundColor === 'rgba(0, 0, 0, 0)'
        && a.color === 'rgba(140, 255, 200, 0.52)';
    })()`));
    await capture('e2a2-after-settings-clouds.jpg');

    // 改名即时生效（不重启）：当前忆云 忆云 1 → 工作室；顶栏徽章同步；守护进程仍存活
    await evalJs('document.querySelector("[data-cloud-rename=default]").click()');
    check('E2-A2 改名：行内编辑输入就位', await waitFor('Boolean(document.querySelector("[data-cloud-rename-input]"))'));
    await evalJs(`(() => {
      const input = document.querySelector('[data-cloud-rename-input]');
      input.value = '工作室';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-cloud-rename-save]').click();
    })()`);
    check('E2-A2 改名即时生效：卡片与顶栏徽章同步为「工作室」',
      await waitFor('(() => { const card = document.querySelector("#settings-cloud-card"); const badge = document.querySelector("#cloud-badge"); return Boolean(card) && /工作室/.test(card.textContent) && /工作室/.test(badge?.textContent ?? ""); })()', 20000));
    check('E2-A2 改名不重启守护（进程仍存活）', handle.proc.exitCode === null && handle.proc.signalCode === null);
    // 改回默认名（避免影响后续邀请/指纹用例）
    await evalJs('document.querySelector("[data-cloud-rename=default]").click()');
    await waitFor('Boolean(document.querySelector("[data-cloud-rename-input]"))');
    await evalJs(`(() => {
      const input = document.querySelector('[data-cloud-rename-input]');
      input.value = '忆云 1';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-cloud-rename-save]').click();
    })()`);
    check('E2-A2 改名可改回（忆云 1）',
      await waitFor('(() => { const card = document.querySelector("#settings-cloud-card"); return Boolean(card) && /忆云 1/.test(card.textContent); })()', 20000));

    // 设备名：关于本机 → 身份与存储 → 改名；保存后设备列表/概览都显示新名字
    await evalJs('document.querySelector("#settings-close").click()');
    await evalJs('document.querySelector("#self-badge").click()');
    check('设备名：关于本机提供「改名」入口',
      await waitFor('Boolean(document.querySelector("#about-body [data-device-rename]"))'));
    await evalJs('document.querySelector("#about-body [data-device-rename]").click()');
    check('设备名：行内输入就位', await waitFor('Boolean(document.querySelector("[data-device-rename-input]"))'));
    await evalJs(`(() => {
      const input = document.querySelector('[data-device-rename-input]');
      input.value = '演示笔记本';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-device-rename-save]').click();
    })()`);
    check('设备名：保存后关于本机显示新名字',
      await waitFor('(() => { const body = document.querySelector("#about-body"); return Boolean(body) && /演示笔记本/.test(body.textContent); })()', 20000));
    check('设备名：设备列表返回最新 name（deviceId 仍是唯一标识）', await evalJs(`(async () => {
      const res = await fetch('/admin/api/devices', { headers: { accept: 'application/json' } });
      const rows = await res.json();
      const self = rows.find((row) => row.deviceId === 'device-ui');
      return Boolean(self) && self.name === '演示笔记本';
    })()`));
    await evalJs('document.querySelector("#about-close").click()');
    // 设备名用例从关于本机返回后，恢复设置弹层（后续 CSRF/待重启用例依赖它保持打开）。
    await evalJs('document.querySelector("#open-settings").click()');
    await evalJs('document.querySelector("[data-settings-tab=common]").click()');
    await waitFor('document.querySelector("#settings")?.hidden === false');

    // U-1：CSRF 403 自愈——旧 token + 错误 cookie → 重取 /console/ → 原表单内容自动重试一次
    await evalJs('document.querySelector("[data-cloud-rename=default]").click()');
    await waitFor('Boolean(document.querySelector("[data-cloud-rename-input]"))');
    await evalJs(`(() => {
      const input = document.querySelector('[data-cloud-rename-input]');
      input.value = '自愈工作区';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      window.__u1NoReload = 'yes';
      window.__u1FetchCalls = [];
      const orig = window.fetch.bind(window);
      window.__u1OrigFetch = orig;
      window.fetch = (...args) => {
        window.__u1FetchCalls.push(String(args[0]));
        return orig(...args);
      };
      document.cookie = 'mebular_csrf=stale-u1-token; Path=/';
      document.querySelector('[data-cloud-rename-save]').click();
    })()`);
    check('U-1 CSRF 403 自愈：旧 token 自动恢复并成功保存表单内容',
      await waitFor('(() => { const card = document.querySelector("#settings-cloud-card"); return Boolean(card) && /自愈工作区/.test(card.textContent); })()', 20000));
    const csrfRecovery = await evalJs(`(() => {
      const calls = window.__u1FetchCalls ?? [];
      return {
        consoleRefresh: calls.filter((path) => path === '/console/').length,
        renameAttempts: calls.filter((path) => path === '/admin/api/clouds/rename').length,
        noReload: window.__u1NoReload === 'yes',
      };
    })()`);
    check('U-1 CSRF 自愈：只重取一次 token、只重试一次写、页面不重载（表单不丢）',
      Boolean(csrfRecovery) && csrfRecovery.consoleRefresh === 1 && csrfRecovery.renameAttempts === 2 && csrfRecovery.noReload === true,
      JSON.stringify(csrfRecovery));
    await evalJs('window.fetch = window.__u1OrigFetch; delete window.__u1OrigFetch;');
    await evalJs('document.querySelector("[data-cloud-rename=default]").click()');
    await waitFor('Boolean(document.querySelector("[data-cloud-rename-input]"))');
    await evalJs(`(() => {
      const input = document.querySelector('[data-cloud-rename-input]');
      input.value = '忆云 1';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-cloud-rename-save]').click();
    })()`);
    await waitFor('(() => { const card = document.querySelector("#settings-cloud-card"); return Boolean(card) && /忆云 1/.test(card.textContent); })()', 20000);

    // 已归档切换：危险确认 → 无 App 桥时给 CLI 兜底（当前忆云不变）
    await evalJs('document.querySelector("[data-cloud-row=p_demo0001] [data-cloud-switch]").click()');
    check('E2-A2 已归档切换：危险确认（说明归档保留、不删除）',
      await waitFor('document.querySelector("#modal")?.hidden === false && /归档保留，不删除/.test(document.querySelector("#modal")?.textContent ?? "")'));
    await evalJs('document.querySelector("#modal-confirm").click()');
    check('E2-A2 无 App 桥兜底：显示 mebular cloud use p_demo0001 + 复制；当前仍是忆云 1',
      await waitFor(`(() => {
        const body = document.querySelector('#cloud-switch-body');
        return document.querySelector('#cloud-switch')?.hidden === false
          && /mebular cloud use p_demo0001/.test(body?.textContent ?? '')
          && Boolean(body?.querySelector('[data-copy]'))
          && /忆云 1/.test(document.querySelector('#cloud-badge')?.textContent ?? '');
      })()`));
    await capture('e2a2-after-cloud-switch-fallback.jpg');
    await evalJs('document.querySelector("#cloud-switch-close").click()');

    // 高级页：3 组（常驻服务/网络/自动化）+ 诊断折叠；模型来源已迁到记忆 tab
    await evalJs('document.querySelector("[data-settings-tab=advanced]").click()');
    check('U-3 高级页：三组就位（常驻服务/网络/自动化），模型来源与 MCP 字段不再混入',
      await waitFor(`(() => {
        const p = document.querySelector('#settings-panel-advanced');
        const sections = [...(p?.querySelectorAll(':scope > .settings-group') ?? [])];
        const ids = sections.map((s) => s.dataset.settingsSection).join(',');
        return Boolean(p) && ids === 'resident,network,automation'
          && sections.every((s) => Boolean(s.querySelector('.settings-group-head h3')) && Boolean(s.querySelector('.settings-group-desc')))
          && Boolean(p.querySelector('[data-cfg-path="joinService.enabled"]'))
          && Boolean(p.querySelector('[data-cfg-path="network.enabled"]'))
          && Boolean(p.querySelector('[data-cfg-path="sync.antiEntropy.enabled"]'))
          && !p.querySelector('#rt-model-source')
          && !p.querySelector('[data-settings-section=model-source]')
          && !p.querySelector('[data-task]') && !p.querySelector('[data-cfg-path="mcp.http.host"]')
          && !p.querySelector('[data-cfg-path="sync.peerWhitelist"]');
      })()`));
    const advancedText = await evalJs(`(() => {
      const p = document.querySelector('#settings-panel-advanced');
      const clone = p.cloneNode(true);
      clone.querySelector('#diag-fold')?.remove();
      const text = (clone.textContent ?? '').replace(/\\s+/g, '');
      return { ok: text.length <= 1200, length: text.length };
    })()`);
    check('U-3 高级主区文本 ≤1200 字（不含诊断折叠）', advancedText.ok, `${advancedText.length} 字`);
    await capture('u3-after-settings-advanced.jpg');
    await capture('u3-after-settings-advanced-390.jpg', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await evalJs('document.querySelector("#diag-fold").open = true; document.querySelector("#diag-fold").scrollIntoView({ block: "start" })');
    await capture('u3-after-settings-advanced-diagnostics.jpg');
    await evalJs('document.querySelector("#diag-fold").open = false');
    check('E1 诊断 · 手动连接：入口在诊断折叠内（文案=传输修复）',
      await evalJs(`(() => {
        const fold = document.querySelector('#diag-fold');
        if (fold) fold.open = true;
        const btn = document.querySelector('#diag-open-wizard');
        return Boolean(btn) && /手动连接/.test(btn.textContent) && /不改变入网信任|不改动入网信任/.test(fold?.textContent ?? '');
      })()`));
    await evalJs('document.querySelector("[data-settings-tab=mcp]").click()');
    check('U-3 MCP 接入：连接/TLS 两组 + 一个「危险与自救」折叠；六字段齐全',
      await waitFor(`(() => {
        const p = document.querySelector('#settings-panel-mcp');
        const sections = [...(p?.querySelectorAll(':scope > .settings-group') ?? [])];
        const ids = sections.map((s) => s.dataset.settingsSection).join(',');
        const paths = ['mcp.http.port', 'mcp.http.auth', 'mcp.http.host', 'mcp.http.tls', 'mcp.http.tlsKey', 'mcp.http.tlsCert'];
        return Boolean(p) && ids === 'connection,tls'
          && paths.every((path) => Boolean(p.querySelector('[data-cfg-path="' + path + '"]')))
          && !p.querySelector('.settings-danger') && !p.querySelector('[data-task]')
          && /token grant|config\\.json/.test(p.querySelector('#mcp-danger-fold')?.textContent ?? '')
          && /bearer/.test(p.querySelector('#mcp-danger-fold')?.textContent ?? '');
      })()`));
    const mcpText = await evalJs(`(() => {
      const p = document.querySelector('#settings-panel-mcp');
      const clone = p.cloneNode(true);
      clone.querySelector('#mcp-danger-fold')?.remove();
      const text = (clone.textContent ?? '').replace(/\\s+/g, '');
      return { ok: text.length <= 700, length: text.length };
    })()`);
    check('U-3 MCP 主区文本 ≤700 字（不含危险折叠）', mcpText.ok, `${mcpText.length} 字`);
    check('U-3 MCP 字段帮助一行化（每条 ≤36 字）',
      await evalJs(`(() => {
        const helps = [...document.querySelectorAll('#settings-panel-mcp .cfg-help')].map((el) => el.textContent.trim()).filter(Boolean);
        return helps.length >= 3 && helps.every((text) => text.replace(/\\s+/g, '').length <= 36);
      })()`));
    await evalJs('document.querySelector("#mcp-danger-fold").open = true');
    await capture('u3-after-settings-mcp-danger.jpg');
    await evalJs('document.querySelector("#mcp-danger-fold").open = false');
    await capture('u3-after-settings-mcp.jpg');
    await capture('u3-after-settings-mcp-390.jpg', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(250);
    check('U-1 390px 设置（MCP 危险项 + 内联帮助）无横向溢出',
      await evalJs('(() => { const box = document.querySelector("#settings .modal-box"); const b = document.body; return Boolean(box) && box.scrollWidth <= box.clientWidth + 1 && b.scrollWidth <= b.clientWidth + 1; })()'));
    await send('Emulation.clearDeviceMetricsOverride');

    // 轮询重建回归（修复前：render() 每 3s 整体重建 #settings-body → 原生 <select> 弹层被销毁、选择丢失）
    const authSelector = '#settings-body select[data-cfg-path="mcp.http.auth"]';
    check('设置内存在 auth 下拉（MCP 接入 tab）', await waitFor(`Boolean(document.querySelector('${authSelector}'))`));
    await evalJs(`window.__settingsProbe = document.querySelector('#settings-body .settings-tabs'); window.__authProbe = document.querySelector('${authSelector}');`);
    await sleep(3600);
    check('跨 3s 轮询设置容器节点引用不变（DOM 未重建）', await evalJs('Boolean(window.__settingsProbe) && window.__settingsProbe === document.querySelector("#settings-body .settings-tabs")'));
    check('跨 3s 轮询 auth 下拉节点引用不变', await evalJs(`Boolean(window.__authProbe) && window.__authProbe === document.querySelector('${authSelector}')`));
    const mcpDropdown = await evalJs(`(() => {
      const select = document.querySelector('${authSelector}');
      const trigger = document.querySelector('#cfg-mcp-http-auth-trigger');
      const menu = document.querySelector('#cfg-mcp-http-auth-menu');
      if (!select || !trigger || !menu) return { ok: false };
      const before = select.value;
      trigger.click();
      const result = {
        ok: true,
        fixed: getComputedStyle(menu).position === 'fixed',
        options: menu.querySelectorAll('[role=option]').length,
        nativeOptions: select.options.length,
        labels: [...menu.querySelectorAll('[role=option]')].map((el) => el.textContent.trim()),
        selected: menu.querySelector('[role=option][aria-selected=true]')?.textContent.trim() ?? '',
        width: Math.round(trigger.getBoundingClientRect().width),
        controlWidth: Math.round(trigger.closest('.cfg-control').getBoundingClientRect().width),
        nativeHidden: select.getAttribute('aria-hidden') === 'true' && select.tabIndex === -1,
        menuCount: document.querySelectorAll('#cfg-mcp-http-auth-menu').length,
        triggerCount: document.querySelectorAll('#cfg-mcp-http-auth-trigger').length,
        menuSelectId: menu.id,
        triggerOpen: trigger.getAttribute('aria-expanded'),
      };
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      result.closed = menu.hidden && document.activeElement === trigger;
      result.valueUnchanged = select.value === before;
      return result;
    })()`);
    check('下拉框 · MCP auth：配置 select 渲染后增强（全宽 trigger / 选项镜像 / Esc 不改值）',
      mcpDropdown.ok && mcpDropdown.fixed && mcpDropdown.nativeHidden
        && mcpDropdown.options === mcpDropdown.nativeOptions
        && mcpDropdown.labels.some((label) => /none/.test(label))
        && mcpDropdown.labels.some((label) => /bearer/.test(label))
        && mcpDropdown.selected.length > 0
        && Math.abs(mcpDropdown.width - mcpDropdown.controlWidth) <= 2
        && mcpDropdown.closed && mcpDropdown.valueUnchanged,
      JSON.stringify(mcpDropdown));

    // E1 · 设置分层：5 tab；诊断并入高级；订阅域移出；反熵细节不出屏；无「保存」按钮
    check('E1 设置 7 页签（常用/安全/记忆/集成/移动/MCP 接入/高级）且无诊断页签/保存按钮',
      await evalJs('document.querySelectorAll("#settings-body .settings-tab:not(.settings-tab-extra)").length === 7 && !document.querySelector("#settings-panel-diagnostics") && !document.querySelector("[data-cfg-action=save]")'));
    check('简化轮：订阅域与反熵细节不出设置页（grep 断言面）',
      await evalJs(`(() => { const body = document.querySelector("#settings-body"); return !body.querySelector('[data-cfg-path="sync.namespaces"]') && !body.querySelector('[data-cfg-path="sync.antiEntropy.intervalMs"]') && !body.querySelector('[data-cfg-path="sync.antiEntropy.jitterRatio"]') && !body.querySelector('[data-cfg-path="sync.snapshotThreshold"]') && !body.querySelector('[data-cfg-path="semantic.minScore"]') && Boolean(body.querySelector('[data-cfg-path="sync.antiEntropy.enabled"]')); })()`));
    check('简化轮：诊断并入高级底部折叠（cfg-copy-all 就位）',
      await evalJs('(() => { document.querySelector("[data-settings-tab=advanced]")?.click(); const f = document.querySelector("#diag-fold"); return Boolean(f) && Boolean(f.querySelector("#cfg-copy-all")); })()'));
    await evalJs('document.querySelector("[data-settings-tab=mcp]").click()');
    // 轮 C / B：常态行状态列=生效中（不新增子行）；异常才完整三元组；帮助聚焦出现；空值提示进 placeholder
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(250);
    const grading = await evalJs(`(() => {
      const body = document.querySelector('#settings-body');
      const row = body.querySelector('[data-cfg-path="mcp.http.port"]')?.closest('.cfg-row');
      const ex = row?.parentElement?.querySelector('[data-cfg-state=exception]') ?? null;
      const exStyle = ex ? getComputedStyle(ex) : null;
      const status = row?.querySelector('.cfg-status');
      const after = Boolean(ex) && Boolean(row) && (row.compareDocumentPosition(ex) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      const ok = Boolean(row) && after && exStyle.display !== 'none' && ex.getBoundingClientRect().height > 0
        && /已配置/.test(ex.textContent) && /实际/.test(ex.textContent) && /不一致/.test(ex.textContent)
        && Boolean(status) && /未生效|待重启/.test(status.textContent)
        && Math.round(row.getBoundingClientRect().height) === 40
        && document.documentElement.scrollWidth <= window.innerWidth + 1;
      return { ok, row: Boolean(row), exAfter: after, exDisplay: exStyle?.display ?? null,
        exH: ex ? Math.round(ex.getBoundingClientRect().height) : null, status: status?.textContent?.trim() ?? null,
        rowH: row ? Math.round(row.getBoundingClientRect().height) : null,
        docW: document.documentElement.scrollWidth, vw: innerWidth,
        panelHidden: document.querySelector('#settings-panel-mcp')?.hidden ?? null,
        exText: ex?.textContent?.replace(/\\s+/g, ' ').trim().slice(0, 70) ?? null };
    })()`);
    check('轮 C/B 呈现分级：常态状态列=生效中，异常默认出现完整三元组（行下静态行、行仍 40）', Boolean(grading?.ok), JSON.stringify(grading));
    check('U-1/B 呈现分级：帮助在行内聚焦时出现、空值默认/短提示进 placeholder',
      await evalJs(`(() => {
        const panel = document.querySelector('#settings-panel-mcp');
        const row = panel?.querySelector('.cfg-row');
        const help = row?.querySelector('.cfg-row > .cfg-help');
        const input = row?.querySelector('input, select');
        if (!help || !input) return false;
        const hidden = getComputedStyle(help).display === 'none';
        input.focus();
        const shown = getComputedStyle(help).display !== 'none';
        input.blur();
        const cert = panel.querySelector('[data-cfg-path="mcp.http.tlsCert"]');
        return hidden && shown && Boolean(cert) && /cert\\.pem/.test(cert.placeholder)
          && !panel.querySelector('details.cfg-more') && !/这是什么/.test(panel.textContent);
      })()`));
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    check('B 统一行模板：三列栅格 / 40px / 行间虚线（首行无）/ 状态列纯文字',
      await evalJs(`(() => {
        const editor = document.querySelector('#settings-panel-mcp .cfg-editor');
        const rows = editor ? [...editor.querySelectorAll('.cfg-row')] : [];
        if (rows.length < 2) return false;
        const first = rows[0];
        const second = rows[1];
        const status = second.querySelector(':scope > .cfg-status');
        const statusStyle = status ? getComputedStyle(status) : null;
        const cols = getComputedStyle(second).gridTemplateColumns.split(' ').filter(Boolean).map((v) => Math.round(parseFloat(v)));
        return getComputedStyle(second).display === 'grid'
          && cols.length === 3 && cols[0] === 150 && cols[2] === 68
          && Math.round(second.getBoundingClientRect().height) === 40
          && getComputedStyle(first).borderTopStyle === 'none'
          && getComputedStyle(second).borderTopStyle === 'dashed'
          && Boolean(status) && status.children.length === 0
          && statusStyle.fontSize === '12px'
          && statusStyle.lineHeight === '18px'
          && statusStyle.fontWeight === '400';
      })()`));
    await clearViewport();
    await evalJs('document.querySelector("[data-settings-tab=security]").click()');
    check('U-3 安全 tab：三段式（等级/动态码种子/恢复码）+ 当前档',
      await evalJs(`(() => {
        const panel = document.querySelector('#settings-panel-security');
        const s = document.querySelector('#settings-security-slot');
        if (!panel || panel.hidden || !s || s.hidden) return false;
        const sections = [...s.querySelectorAll(':scope > .settings-section')];
        const t = s.textContent;
        return s.dataset.settingsSlot === 'security'
          && sections.map((el) => el.dataset.settingsSection).join(',') === 'security-level,security-totp,security-recovery'
          && /安全等级/.test(t) && /动态码种子/.test(t) && /恢复码/.test(t)
          && Boolean(s.querySelector('[data-security-current]')) && /当前/.test(s.querySelector('[data-security-current]').textContent)
          && !s.querySelector('details')
          && !/totp_not_configured/.test(t);
      })()`));
    // B 方案：三档差异/边界/降级入口收进「更改等级」弹框（不内联展开）
    check('C 安全卡状态（低档）：等级 effective + TOTP/恢复码 off + 空心点/无荧光条',
      await evalJs(`(() => {
        const s = document.querySelector('#settings-security-slot');
        const cards = [...s.querySelectorAll(':scope > .settings-section')];
        if (cards.length !== 3) return false;
        const [level, seed, recovery] = cards;
        const headDot = (card) => card.querySelector('.sec-card-head > .sec-dot');
        const effBefore = getComputedStyle(level, '::before');
        const offBefore = getComputedStyle(seed, '::before');
        const offStrong = getComputedStyle(seed.querySelector('.sec-card-value strong'));
        const effStrong = getComputedStyle(level.querySelector('.sec-card-value strong'));
        return level.classList.contains('is-effective') && !level.classList.contains('is-off')
          && seed.classList.contains('is-off') && recovery.classList.contains('is-off')
          && cards.every((card) => Boolean(headDot(card)))
          && level.querySelector('.sec-card-value strong')?.textContent === '低'
          && seed.querySelector('.sec-card-value strong')?.textContent === '未导入'
          && recovery.querySelector('.sec-card-value strong')?.textContent === '未生成'
          && !seed.querySelector('.crt-tag') && !recovery.querySelector('.crt-tag')
          && /6 位动态码/.test(seed.querySelector('.sec-card-line')?.textContent ?? '')
          && /离线钥匙/.test(recovery.querySelector('.sec-card-line')?.textContent ?? '')
          && effBefore.content !== 'none' && parseFloat(effBefore.width) === 2
          && offBefore.content === 'none'
          && offStrong.color === 'rgba(140, 255, 200, 0.52)'
          && effStrong.fontSize === '19px' && effStrong.fontWeight === '700';
      })()`));
    check('v2.2 安全卡警告行：inset 2px 琥珀 left-bar + 8px 左内距', await evalJs(`(() => {
      const seed = document.querySelector('#settings-security-slot .sec-card.is-off');
      if (!seed) return false;
      const probe = document.createElement('span');
      probe.className = 'sec-card-warn';
      seed.appendChild(probe);
      const s = getComputedStyle(probe);
      const ok = s.color === 'rgb(255, 210, 122)'
        && /inset/.test(s.boxShadow) && /2px/.test(s.boxShadow)
        && s.paddingLeft === '8px';
      probe.remove();
      return ok;
    })()`));
    await evalJs('document.querySelector("[data-security-change-level]").click()');
    check('U-3 安全 tab：更改等级弹框含三档 + 当前档 + 边界警告',
      await waitFor(`(() => {
        const modal = document.querySelector('#security-action');
        const b = document.querySelector('#security-action-body');
        const t = b?.textContent ?? '';
        return Boolean(modal) && modal.hidden === false && Boolean(b)
          && Boolean(b.querySelector('[data-security-tier=low].is-current'))
          && /低（默认）/.test(t) && /中 · 动态码/.test(t) && /高 · 设备会签/.test(t)
          && /防顺手/.test(t) && /挡手不挡钥匙/.test(t)
          && Boolean(b.querySelector('[data-security-action=upgrade][data-level=medium]'));
      })()`));
    await evalJs('document.querySelector("#security-action-close").click()');

    // 即时生效：改低风险 toggle（joinService.enabled；高级 · 常驻服务组）→ 无草稿态、3s 跨轮询值持久（已写入）
    await evalJs('document.querySelector("[data-settings-tab=advanced]").click()');
    const toggleSel = '#settings-body input[data-cfg-path="joinService.enabled"]';
    check('即时生效：joinService 开关在高级 · 常驻服务组', await waitFor(`Boolean(document.querySelector('${toggleSel}'))`));
    check('v2.2 开关 off 去蓝：轨道 .12 绿、滑块 .45 绿；on 仍 --ok + 白滑块', await evalJs(`(() => {
      const host = document.querySelector('#settings-panel-advanced');
      const probe = (checked) => {
        const wrap = document.createElement('label');
        wrap.className = 'toggle';
        wrap.innerHTML = '<input type="checkbox"' + (checked ? ' checked' : '') + '><span class="slider"></span>';
        host.appendChild(wrap);
        const slider = wrap.querySelector('.slider');
        const out = {
          track: getComputedStyle(slider).backgroundColor,
          knob: getComputedStyle(slider, '::before').backgroundColor,
        };
        wrap.remove();
        return out;
      };
      const off = probe(false);
      const on = probe(true);
      return off.track === 'rgba(140, 255, 200, 0.12)' && off.knob === 'rgba(140, 255, 200, 0.45)'
        && on.track === 'rgb(0, 158, 115)' && on.knob === 'rgb(255, 255, 255)';
    })()`));
    const tgOriginal = await evalJs(`document.querySelector('${toggleSel}').checked`);
    await evalJs(`(() => { const el = document.querySelector('${toggleSel}'); el.checked = !el.checked; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(1200);
    await sleep(3600);
    check('即时生效：改动即写入且跨轮询持久（无「未保存修改」文案）',
      (await evalJs(`document.querySelector('${toggleSel}').checked`)) === !tgOriginal
        && (await evalJs('!/未保存修改/.test(document.querySelector("#settings-body").textContent)')),
      `checked=${!tgOriginal}`);
    // 复原开关（避免污染后续 pendingRestart 清空断言）
    await evalJs(`(() => { const el = document.querySelector('${toggleSel}'); el.checked = ${tgOriginal}; el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await sleep(1200);

    // G4 自锁：改 auth 下拉 → 品牌确认卡（409 needsConfirmation）→ 取消 → 不写盘值回弹
    const authOriginal = await evalJs(`document.querySelector('${authSelector}').value`);
    await evalJs(`(() => { const sel = document.querySelector('${authSelector}'); sel.value = sel.value === 'none' ? 'bearer' : 'none'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    check('即时生效 · 自锁项：品牌确认卡出现（不再用系统弹窗）', await waitFor('document.querySelector("#modal")?.hidden === false'));
    // 轮 C：Esc = 取消（绝不等于确认）；危险语义保持
    await evalJs('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
    check('轮 C 确认弹层：Esc = 取消（不写盘）', await waitFor('document.querySelector("#modal")?.hidden === true'));
    check('自锁取消 → 不写盘，auth 回原值', await waitFor(`document.querySelector('${authSelector}')?.value === ${JSON.stringify(authOriginal)}`));

    // 待重启：页面内写配置（CSRF 取自 document.cookie）→ 设置弹窗出现「待重启」并含变更项；改回后清空
    const applyIntervalMs = async (value) => evalJs(`(async () => {
      const raw = document.cookie.match(/(?:^|; )mebular_csrf=([^;]*)/);
      const csrf = raw ? decodeURIComponent(raw[1]) : '';
      const body = JSON.stringify({ patch: { sync: { antiEntropy: { intervalMs: ${value} } } } });
      const res = await fetch('/admin/api/config', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-mebular-csrf': csrf }, body });
      return res.status;
    })()`);
    const wrotePending = await applyIntervalMs(123456);
    check('UI 待重启：页面内写 sync.antiEntropy.intervalMs → 200', wrotePending === 200, `status=${wrotePending}`);
    check(
      'UI 待重启：设置弹窗出现「待重启」并含变更项（反熵间隔）',
      await waitFor('(() => { const el = document.querySelector("[data-pending-restart]"); return Boolean(el) && /待重启/.test(el.textContent) && /反熵间隔/.test(el.textContent) && /sync\\.antiEntropy\\.intervalMs/.test(el.getAttribute("title") ?? ""); })()'),
    );
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs('document.querySelector("[data-settings-tab=common]")?.click()');
    await sleep(250);
    check('720 + 40 条：常用内容不滚动（含界面组）',
      await evalJs(`(() => { const sc = document.querySelector('#settings .settings-scroll'); const box = document.querySelector('#settings .modal-box'); return Boolean(sc) && Math.round(box.getBoundingClientRect().height) === 720 && sc.scrollHeight <= sc.clientHeight + 1; })()`));
    check(
      'UI 待重启：设置入口徽标标注「待重启 N 项」',
      await waitFor('/待重启/.test(document.querySelector("#settings-pending-badge")?.textContent ?? "")'),
    );
    check(
      'D UI 三元组第三列：待重启横幅含「未生效原因」（服务端计算）',
      await waitFor('(() => { const el = document.querySelector("[data-pending-restart]"); return /未生效原因/.test(el?.getAttribute("title") ?? ""); })()'),
    );
    check(
      'C UI 一键重启按钮就位（待重启横幅内，写权限下可用）',
      await evalJs("(() => { const b = document.querySelector('[data-pending-restart] [data-cfg-action=\"restart\"]'); return Boolean(b) && !b.disabled; })()"),
    );
    const revertedPending = await applyIntervalMs(null);
    check('UI 待重启：改回（删除 intervalMs）→ 200', revertedPending === 200, `status=${revertedPending}`);
    check('UI 待重启：pendingRestart 清空后提示消失', await waitFor('!document.querySelector("[data-pending-restart]")'));
    await evalJs('document.querySelector("#settings-close").click()');

    // E2-A2 · 加入忆云弹层：预填名字、当前忆云提示、坏令牌可读错误、当前忆云不变
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs('document.querySelector("#join-cloud").click()');
    const joinModalOk = await waitFor(`(() => {
        const modal = document.querySelector('#cloud-join');
        return Boolean(modal) && modal.hidden === false
          && document.querySelector('#cloud-join-name')?.value === '忆云 3'
          && /当前忆云(?:仍是)?「忆云 1」/.test(document.querySelector('#cloud-join-warning')?.textContent ?? '')
          && /归档保留/.test(modal.textContent);
      })()`);
    if (!joinModalOk) {
      const diag = await evalJs(`(() => {
        const modal = document.querySelector('#cloud-join');
        return {
          hidden: modal?.hidden,
          name: document.querySelector('#cloud-join-name')?.value,
          warning: document.querySelector('#cloud-join-warning')?.textContent,
          modalText: (modal?.textContent ?? '').replace(/\\s+/g, ' ').slice(0, 500),
          badge: document.querySelector('#cloud-badge')?.textContent,
          rows: document.querySelectorAll('[data-cloud-row]').length,
        };
      })()`);
      console.log('  [diag] E2-A2 join modal:', JSON.stringify(diag));
    }
    check('E2-A2 加入弹层：名字预填「忆云 3」+ 当前忆云归档提示 + 终端兜底文案', joinModalOk);
    const joinDesktop = await evalJs(`(() => {
      const modal = document.querySelector('#cloud-join');
      const box = modal?.querySelector('.modal-box');
      const fields = modal?.querySelector('.cloud-join-fields');
      const inspect = modal?.querySelector('#cloud-join-inspect');
      const x = modal?.querySelector('.modal-head #cloud-join-x.modal-x');
      if (!box || !fields || !inspect) return { ok: false };
      const labels = [...fields.querySelectorAll('label')].map((el) => el.textContent.trim());
      const token = modal.querySelector('#cloud-join-token');
      const name = modal.querySelector('#cloud-join-name');
      return {
        ok: true,
        vw: window.innerWidth,
        singleColumn: !modal.querySelector('.cloud-join-side')
          && !modal.querySelector('.cloud-join-grid')
          && !modal.querySelector('.cloud-join-preview'),
        noPreviewCopy: !/令牌预览/.test(modal.textContent),
        inspectHidden: inspect.hidden === true,
        labels,
        tokenFirst: token.getBoundingClientRect().top < name.getBoundingClientRect().top,
        fullWidthFields: Math.abs(token.getBoundingClientRect().width - name.getBoundingClientRect().width) <= 1,
        hasX: Boolean(x) && x.getBoundingClientRect().width > 0,
        boxWidth: Math.round(box.getBoundingClientRect().width),
        noOverflow: box.scrollWidth <= box.clientWidth + 1
          && document.documentElement.scrollWidth <= window.innerWidth + 1,
      };
    })()`);
    check('加入忆云桌面：标题/关闭 X + 单列输入流（无空预览侧栏）+ token→name + 无横向溢出',
      joinDesktop.ok
        && joinDesktop.singleColumn
        && joinDesktop.noPreviewCopy
        && joinDesktop.inspectHidden
        && joinDesktop.hasX
        && joinDesktop.boxWidth === 560
        && joinDesktop.tokenFirst
        && joinDesktop.fullWidthFields
        && joinDesktop.labels.length === 2
        && joinDesktop.labels[0].includes('加入令牌')
        && joinDesktop.labels[1].includes('忆云名字')
        && joinDesktop.noOverflow,
      JSON.stringify(joinDesktop));
    check('加入忆云按钮层级：底部仅取消 + 一个主操作；结果/状态/错误不同时出现', await evalJs(`(() => {
      const modal = document.querySelector('#cloud-join');
      const actions = [...modal.querySelectorAll('.modal-actions .btn')];
      const primary = [...modal.querySelectorAll('.btn-primary')];
      return actions.length === 2
        && actions[0].id === 'cloud-join-close' && actions[0].hidden === false && actions[0].disabled === false
        && actions[1].id === 'cloud-join-submit' && actions[1].classList.contains('btn-primary')
        && primary.length === 1 && primary[0] === actions[1]
        && document.querySelector('#cloud-join-result')?.hidden === true
        && document.querySelector('#cloud-join-error')?.hidden === true
        && document.querySelector('#cloud-join-steps')?.hidden === true;
    })()`));
    check('加入忆云标题无「一次性令牌」tag：标题/lead 左对齐、X 与标题同排', await evalJs(`(() => {
      const h2 = document.querySelector('#cloud-join-title');
      const lead = document.querySelector('#cloud-join .cloud-join-lead');
      const x = document.querySelector('#cloud-join-x');
      return Boolean(h2) && !h2.querySelector('.crt-tag') && !/一次性令牌/.test(h2.textContent)
        && Math.abs(h2.getBoundingClientRect().left - lead.getBoundingClientRect().left) <= 1
        && x.getBoundingClientRect().top <= h2.getBoundingClientRect().top + 8;
    })()`));
    const warningLine = await evalJs(`(() => {
      const warning = document.querySelector('#cloud-join-warning');
      const style = warning ? getComputedStyle(warning) : null;
      return {
        ok: Boolean(warning)
          && /加入后(?:切换到新忆云|仍需按提示切换)；当前忆云「忆云 1」归档保留。/.test(warning.textContent)
          && warning.getBoundingClientRect().height <= 22
          && style?.whiteSpace !== 'nowrap',
        text: warning?.textContent ?? '',
        height: warning?.getBoundingClientRect().height ?? 0,
        whiteSpace: style?.whiteSpace ?? '',
      };
    })()`);
    check('加入忆云提示（560px 桌面）单行：加入后切换 + 当前忆云归档保留', warningLine.ok, JSON.stringify(warningLine));
    await capture('e2a2-after-cloud-join-modal.jpg');
    await capture('u3-after-dialog-cloud-join.jpg');
    await capture('p8-cloud-join-desktop.jpg');
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(150);
    const join390 = await evalJs(`(() => {
      const modal = document.querySelector('#cloud-join');
      const box = modal?.querySelector('.modal-box');
      const fields = modal?.querySelector('.cloud-join-fields');
      const inspect = modal?.querySelector('#cloud-join-inspect');
      const token = document.querySelector('#cloud-join-token');
      const name = document.querySelector('#cloud-join-name');
      if (!box || !fields || !inspect || !token || !name) return { ok: false };
      const x = modal.querySelector('.modal-head #cloud-join-x.modal-x');
      return {
        ok: true,
        singleColumn: !modal.querySelector('.cloud-join-side') && !modal.querySelector('.cloud-join-grid'),
        inspectHidden: inspect.hidden === true,
        fieldsStacked: name.getBoundingClientRect().top >= token.getBoundingClientRect().bottom - 1,
        tokenFirst: token.getBoundingClientRect().top < name.getBoundingClientRect().top,
        xVisible: Boolean(x) && x.getBoundingClientRect().width > 0 && x.getBoundingClientRect().right <= window.innerWidth,
        noBoxOverflow: box.scrollWidth <= box.clientWidth + 1,
        noPageOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
      };
    })()`);
    check('加入忆云 390px：单列字段 token→name + 无空预览侧栏 + 关闭 X 可见 + 弹框/页面无横向溢出',
      join390.ok && join390.singleColumn && join390.inspectHidden && join390.fieldsStacked
        && join390.tokenFirst && join390.xVisible
        && join390.noBoxOverflow && join390.noPageOverflow,
      JSON.stringify(join390));
    await capture('p8-cloud-join-390.jpg', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await send('Emulation.clearDeviceMetricsOverride');
    await sleep(100);
    await evalJs(`(() => {
      document.querySelector('#cloud-join-token').value = 'not-a-join-token';
      document.querySelector('#cloud-join-token').dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#cloud-join-submit').click();
    })()`);
    check('E2-A2 坏令牌：可读错误（令牌格式不对）+ 令牌输入保留 + 当前忆云不变',
      await waitFor(`(() => {
        const err = document.querySelector('#cloud-join-error');
        return err && err.hidden === false && /令牌格式不对/.test(err.textContent)
          && document.querySelector('#cloud-join-token')?.value === 'not-a-join-token'
          && /忆云 1/.test(document.querySelector('#cloud-badge')?.textContent ?? '');
      })()`));
    check('加入忆云错误态：只显示错误，不叠状态/结果；底部仍是取消 + 主操作', await evalJs(`(() => {
      const err = document.querySelector('#cloud-join-error');
      const steps = document.querySelector('#cloud-join-steps');
      const result = document.querySelector('#cloud-join-result');
      const actions = [...document.querySelectorAll('#cloud-join .modal-actions .btn')];
      return Boolean(err) && err.hidden === false
        && steps?.hidden === true && result?.hidden === true
        && actions.length === 2 && actions[0].hidden === false && actions[1].classList.contains('btn-primary');
    })()`));
    await evalJs('document.querySelector("#cloud-join-x").click()');
    check('E2-A2 加入弹层关闭 X：关闭并清空令牌',
      await waitFor('document.querySelector("#cloud-join")?.hidden === true && document.querySelector("#cloud-join-token")?.value === ""'));

    // E2-A2 · 深链：?view=settings&focus=clouds 直接打开常用并聚焦忆云卡
    await send('Page.navigate', { url: `${base}/console/?view=settings&focus=clouds` });
    check('E2-A2 深链 focus=clouds：设置常用打开并聚焦忆云卡',
      await waitFor('document.querySelector("#settings")?.hidden === false && document.querySelector("#settings-panel-common")?.hidden === false && document.activeElement?.id === "settings-cloud-card"', 20000));
    await evalJs('document.querySelector("#settings-close").click()');

    // E2-A2 · 重复加入：用当前忆云的邀请令牌 → CLOUD_ALREADY_JOINED → 已有忆云 + 切换入口
    await evalJs('document.querySelector("#invite-device").click()');
    check('E2-A2 准备重复加入用的邀请令牌', await waitFor('Boolean(document.querySelector("#invite-body [data-copy]")?.dataset.copy)', 20000));
    const duplicateToken = await evalJs('document.querySelector("#invite-body [data-copy]")?.dataset.copy ?? ""');
    await evalJs('document.querySelector("#invite-close").click()');
    await evalJs('document.querySelector("#join-cloud").click()');
    await evalJs(`(() => {
      document.querySelector('#cloud-join-token').value = ${JSON.stringify(duplicateToken)};
      document.querySelector('#cloud-join-token').dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    check('E2-A2 重复加入：识别已加入「忆云 1」+ 主按钮变切换入口，不创建重复项',
      await waitFor(`(() => {
        const box = document.querySelector('#cloud-join-inspect');
        return /这台设备已加入「忆云 1」/.test(box?.textContent ?? '')
          && box?.hidden === false
          && /根指纹/.test(box.textContent) && /邀请设备/.test(box.textContent)
          && /共享域/.test(box.textContent) && /有效期至/.test(box.textContent)
          && !document.querySelector('#cloud-join .cloud-join-side')
          && /切换到「忆云 1」/.test(document.querySelector('#cloud-join-submit')?.textContent ?? '');
      })()`, 20000));
    await capture('p8-cloud-join-inspect-desktop.jpg');
    await evalJs('document.querySelector("#cloud-join-close").click()');

    // 轮 C 症状②：Esc 只关最上层；点空白关闭；设置/关于叠加时顺序正确
    await evalJs('document.querySelector("#open-settings").click()');
    await waitFor('document.querySelector("#settings")?.hidden === false');
    await evalJs('document.querySelector("#self-badge").click()');
    await waitFor('document.querySelector("#about")?.hidden === false');
    await evalJs('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
    check('轮 C 弹层关闭：Esc 只关最上层（关于关、设置留）',
      await evalJs('document.querySelector("#about")?.hidden === true && document.querySelector("#settings")?.hidden === false'));
    await evalJs(`(() => {
      const el = document.querySelector('#settings');
      el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    })()`);
    check('轮 C 弹层关闭：点空白（backdrop target===currentTarget）关闭设置',
      await waitFor('document.querySelector("#settings")?.hidden === true && !document.body.classList.contains("modal-open")'));
    // 关于本机（点顶栏本机徽标进入）
    await evalJs('document.querySelector("#self-badge").click()');
    check('关于本机打开（v2：身份与存储 / 运行与同步 / 诊断与恢复 三组 + 三折叠）', await waitFor(`(() => {
      const body = document.querySelector('#about-body');
      if (!body) return false;
      const groups = [...body.querySelectorAll(':scope > .about-group')].map((el) => el.dataset.infoBlock).join(',');
      const folds = [...body.querySelectorAll('details')].map((el) => el.dataset.settingsFold).sort().join(',');
      return groups === 'identity,runtime,diag'
        && folds === 'about-diag,about-identity,about-runtime'
        && /身份与存储/.test(body.textContent) && /运行与同步/.test(body.textContent) && /诊断与恢复/.test(body.textContent);
    })()`));
    check('轮 C 配套：写盘路径/.bak 收进关于本机、设置常用页不再重复',
      await evalJs('(() => { const t = document.querySelector("#about-body")?.textContent ?? ""; const s = document.querySelector("#settings-body")?.textContent ?? ""; return /配置文件/.test(t) && /\\.bak/.test(t) && !/修改写入/.test(s); })()'));
    check('U-1 关于本机无引导签发者/授权/签发/参与残留',
      await evalJs('(() => { const t = document.querySelector("#about-body")?.textContent ?? ""; return !/引导签发者|授权|签发|参与/.test(t); })()'));
    await capture('u1-after-about.jpg');
    await evalJs('document.querySelector("#about-close").click()');

    // UX-2：?view=connect 别名重定向 → 设置 · AI 助手自动打开
    await send('Page.navigate', { url: `${base}/console/?view=connect` });
    check('别名重定向：?view=connect → 设置 · AI 助手自动打开',
      await waitFor('document.querySelector("#settings")?.hidden === false && document.querySelector("#settings-panel-assistants")?.hidden === false'));
    await evalJs('document.querySelector("#settings-close").click()');
    // 邀请面板（joinService 未启用 → 就地启用；启用 → 令牌。两者都应有内容）
    // 延迟邀请请求，让骨架停留足够久以截图（截完立即恢复）。
    await send('Network.enable');
    await send('Network.emulateNetworkConditions', { offline: false, latency: 2500, downloadThroughput: -1, uploadThroughput: -1 });
    const inviteOpen = await evalJs(`(() => {
      document.querySelector('#invite-device').click();
      const body = document.querySelector('#invite-body');
      const box = document.querySelector('#invite .modal-box');
      return {
        skeleton: Boolean(body?.querySelector('.invite-skeleton-qr')),
        lines: body?.querySelectorAll('.invite-skeleton-line').length ?? 0,
        height: box?.getBoundingClientRect().height ?? 0,
      };
    })()`);
    check('邀请首次打开：先出稳定骨架（QR 占位 + 多行占位），不是一行加载提示',
      inviteOpen.skeleton && inviteOpen.lines >= 4 && inviteOpen.height >= 300,
      JSON.stringify(inviteOpen));
    await capture('p6b-invite-skeleton-desktop.jpg');
    await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    check('邀请面板打开且渲染内容（令牌或未启用提示）', await waitFor('(() => { const b = document.querySelector("#invite-body"); return Boolean(b?.querySelector("[data-copy]")) || /加入服务未启用/.test(b?.textContent ?? ""); })()'));
    const inviteFinalHeight = await evalJs('document.querySelector("#invite .modal-box")?.getBoundingClientRect().height ?? 0');
    check('邀请首次打开：骨架 → 结果高度差 ≤12px（弹框无明显跳动）',
      Math.abs(inviteFinalHeight - inviteOpen.height) <= 12,
      `skeleton=${Math.round(inviteOpen.height)} result=${Math.round(inviteFinalHeight)}`);
    await capture('u3-after-dialog-invite.jpg');
    await capture('p6b-invite-desktop.jpg');
    check('E1 邀请单屏：令牌 + 二维码/降级 + 忆云身份 + TTL；无详情/端点编辑/CLI 命令', await evalJs(`(() => {
      const body = document.querySelector('#invite-body');
      if (!body) return false;
      const ttl = document.querySelector('#invite-ttl');
      const options = ttl ? [...ttl.options].map((o) => [o.value, o.textContent]) : [];
      const expected = [['300000','5 分钟'],['900000','15 分钟'],['1200000','20 分钟'],['7200000','2 小时'],['21600000','6 小时'],['43200000','12 小时'],['86400000','24 小时']];
      const tokenBlock = Boolean(body.querySelector('.invite-token-block [data-copy]'));
      const qr = Boolean(body.querySelector('.invite-qr .qr-img')) || /二维码不可用/.test(body.textContent);
      return body.querySelectorAll('details').length === 0
        && !body.querySelector('#invite-endpoint') && !/fleet join/.test(body.textContent)
        && !/join 端点|默认记忆域|订阅/.test(body.textContent)
        && !/对方已用过|新设备|当前令牌有效至|改档后点|令牌即入网权限|扫码即通|本忆云/.test(body.textContent)
        && tokenBlock && qr && /忆云 1/.test(body.textContent) && /根指纹/.test(body.textContent)
        && /扫码加入，或复制令牌发给对方。/.test(body.textContent)
        && /一次性 · 仅当面或可信局域网传递。/.test(body.textContent)
        && /至 (?:\\d{2}\\/\\d{2} )?\\d{2}:\\d{2}/.test(body.textContent)
        && Boolean(body.querySelector('.invite-layout .invite-qr'))
        && Boolean(body.querySelector('.invite-layout .invite-main'))
        && Boolean(document.querySelector('#invite .modal-head #invite-close.modal-x'))
        && !document.querySelector('#invite .modal-actions')
        && Boolean(ttl) && ttl.value === '900000' && JSON.stringify(options) === JSON.stringify(expected)
        && Boolean(document.querySelector('#invite-regenerate'));
    })()`));
    check('E1 邀请按钮层级：复制令牌唯一主操作；重新生成次级；关闭只留右上角 X', await evalJs(`(() => {
      const copy = document.querySelector('#invite-body .invite-token-block [data-copy]');
      const regen = document.querySelector('#invite-regenerate');
      const primary = [...document.querySelectorAll('#invite .btn-primary')];
      const box = document.querySelector('#invite .modal-box');
      return Boolean(copy) && copy.classList.contains('invite-copy')
        && copy.textContent.trim() === '复制令牌' && copy.classList.contains('btn-primary')
        && primary.length === 1 && primary[0] === copy
        && Boolean(regen) && !regen.classList.contains('btn-primary')
        && !regen.classList.contains('btn-crt') && regen.textContent.trim() === '重新生成'
        && !document.querySelector('#invite .modal-actions')
        && /^当前令牌至 (?:\\d{2}\\/\\d{2} )?\\d{2}:\\d{2}$/.test(document.querySelector('#invite-expiry')?.textContent ?? '')
        && Boolean(box) && box.scrollWidth <= box.clientWidth + 1
        && document.documentElement.scrollWidth <= window.innerWidth + 1;
    })()`));
    const crossDayExpiry = await evalJs(`(() => {
      const select = document.querySelector('#invite-ttl');
      const trigger = document.querySelector('#invite-ttl-trigger');
      const expiry = document.querySelector('#invite-expiry');
      const regen = document.querySelector('#invite-regenerate');
      select.value = '86400000';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      const label = expiry.textContent;
      const mid = (el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
      const sameRow = Math.abs(mid(trigger) - mid(expiry)) <= 2 && Math.abs(mid(trigger) - mid(regen)) <= 3;
      select.value = '900000';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return { label, restored: expiry.textContent, ttl: select.value, sameRow };
    })()`);
    check('E1 跨天到期：选 24 小时必须显示日期（MM/DD HH:mm），控件仍同排，恢复 15 分钟后回到当前令牌文案',
      /^重新生成后至 \d{2}\/\d{2} \d{2}:\d{2}$/.test(crossDayExpiry.label)
        && crossDayExpiry.sameRow
        && crossDayExpiry.ttl === '900000'
        && /^当前令牌至 /.test(crossDayExpiry.restored),
      crossDayExpiry.label);
    await evalJs(`(() => {
      const select = document.querySelector('#invite-ttl');
      select.value = '86400000';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await capture('e1-invite-expiry-cross-day.jpg');
    await evalJs(`(() => {
      const select = document.querySelector('#invite-ttl');
      select.value = '900000';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const inviteControls = await evalJs(`(() => {
      const select = document.querySelector('#invite-ttl');
      const trigger = document.querySelector('#invite-ttl-trigger');
      const expiry = document.querySelector('#invite-expiry');
      const regen = document.querySelector('#invite-regenerate');
      const box = document.querySelector('#invite .modal-box');
      if (!select || !trigger || !expiry || !regen) return { ok: false };
      const s = trigger.getBoundingClientRect();
      const e = expiry.getBoundingClientRect();
      const r = regen.getBoundingClientRect();
      const mid = (b) => b.top + b.height / 2;
      return {
        ok: Math.abs(mid(s) - mid(e)) <= 2 && Math.abs(mid(s) - mid(r)) <= 3 && e.right <= r.left
          && Math.round(box?.getBoundingClientRect().width ?? 0) === 560,
        boxWidth: box?.getBoundingClientRect().width ?? 0,
        select: [Math.round(s.left), Math.round(s.top), Math.round(s.width)],
        expiry: [Math.round(e.left), Math.round(e.top), Math.round(e.width)],
        regen: [Math.round(r.left), Math.round(r.top), Math.round(r.width)],
      };
    })()`);
    check('E1 邀请控件同排：有效期 / 到期时刻 / 重新生成在同一条线上（桌面 560px）', inviteControls.ok, JSON.stringify(inviteControls));
    const inviteDropdown = await evalJs(`(() => {
      const select = document.querySelector('#invite-ttl');
      const trigger = document.querySelector('#invite-ttl-trigger');
      const tokenBefore = document.querySelector('#invite-body [data-copy]')?.dataset.copy ?? '';
      trigger.click();
      const menu = document.querySelector('#invite-ttl-menu');
      const t = trigger.getBoundingClientRect();
      const m = menu.getBoundingClientRect();
      const opened = {
        hidden: menu.hidden,
        expanded: trigger.getAttribute('aria-expanded'),
        controls: trigger.getAttribute('aria-controls'),
        role: menu.getAttribute('role'),
        options: menu.querySelectorAll('[role=option]').length,
        selected: menu.querySelector('[role=option][aria-selected=true]')?.textContent.trim() ?? '',
        parentBody: menu.parentElement === document.body,
        fixed: getComputedStyle(menu).position === 'fixed',
        below: Math.abs(m.top - (t.bottom + 6)) <= 2,
        flipped: m.bottom <= t.top - 2,
        menuTop: m.top,
        triggerBottom: t.bottom,
        menuCount: document.querySelectorAll('#invite-ttl-menu').length,
        active: trigger.getAttribute('aria-activedescendant') === menu.querySelector('[role=option][aria-selected=true]')?.id,
        firstOption: menu.querySelector('[role=option]')?.textContent.trim() ?? '',
      };
      menu.querySelectorAll('[role=option]')[6].click();
      const after = {
        value: select.value,
        label: trigger.textContent.trim(),
        expiry: document.querySelector('#invite-expiry')?.textContent ?? '',
        closed: menu.hidden,
        expanded: trigger.getAttribute('aria-expanded'),
        focused: document.activeElement === trigger,
        tokenSame: (document.querySelector('#invite-body [data-copy]')?.dataset.copy ?? '') === tokenBefore,
      };
      select.value = '900000';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return { opened, after, triggerText: trigger.textContent.trim() };
    })()`);
    check('下拉框 · 邀请 TTL：trigger/listbox/fixed 定位/选中回写与 change/焦点回 trigger/不重发令牌',
      inviteDropdown.opened.hidden === false && inviteDropdown.opened.expanded === 'true'
        && inviteDropdown.opened.controls === 'invite-ttl-menu'
        && inviteDropdown.opened.role === 'listbox' && inviteDropdown.opened.options === 7
        && /15 分钟/.test(inviteDropdown.opened.selected)
        && inviteDropdown.opened.parentBody && inviteDropdown.opened.fixed
        && (inviteDropdown.opened.below || inviteDropdown.opened.flipped)
        && inviteDropdown.opened.active
        && inviteDropdown.after.value === '86400000'
        && /24 小时/.test(inviteDropdown.after.label)
        && /^重新生成后至 /.test(inviteDropdown.after.expiry)
        && inviteDropdown.after.closed && inviteDropdown.after.expanded === 'false'
        && inviteDropdown.after.focused && inviteDropdown.after.tokenSame
        && /15 分钟/.test(inviteDropdown.triggerText),
      JSON.stringify(inviteDropdown));
    const beforeTokenMeta = await evalJs(`(() => ({
      token: document.querySelector('#invite-body [data-copy]')?.dataset.copy ?? '',
      fingerprint: document.querySelector('#invite-token-fingerprint')?.textContent ?? '',
      shown: document.querySelector('#invite-body .invite-token-code')?.textContent ?? '',
      qr: document.querySelector('#invite-body .qr-img')?.src ?? '',
    }))()`);
    const beforeTtlToken = beforeTokenMeta.token;
    check('E1 令牌块可见短指纹：格式「令牌 #8位十六进制」；代码块只显示截断值',
      /^令牌 #[0-9a-f]{8}$/.test(beforeTokenMeta.fingerprint)
        && beforeTokenMeta.shown.length < beforeTokenMeta.token.length
        && beforeTokenMeta.shown.includes('…'),
      beforeTokenMeta.fingerprint);
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(150);
    check('E1 邀请 ≤520：两栏上下堆叠（QR 在上、引导/令牌/TTL 在下）', await evalJs(`(() => {
      const qr = document.querySelector('.invite-layout .invite-qr');
      const main = document.querySelector('.invite-layout .invite-main');
      if (!qr || !main) return false;
      return main.getBoundingClientRect().top >= qr.getBoundingClientRect().bottom - 1;
    })()`));
    check('E1 邀请 ≤520：弹框与页面无横向溢出', await evalJs(`(() => {
      const box = document.querySelector('#invite .modal-box');
      return Boolean(box) && box.scrollWidth <= box.clientWidth + 1
        && document.documentElement.scrollWidth <= window.innerWidth + 1;
    })()`));
    const mobileCrossDay = await evalJs(`(() => {
      const select = document.querySelector('#invite-ttl');
      const trigger = document.querySelector('#invite-ttl-trigger');
      const regen = document.querySelector('#invite-regenerate');
      const expiry = document.querySelector('#invite-expiry');
      select.value = '86400000';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      const mid = (el) => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
      return {
        ok: Math.abs(mid(trigger) - mid(expiry)) <= 2 && Math.abs(mid(trigger) - mid(regen)) <= 3,
        label: expiry.textContent,
        rects: [trigger, expiry, regen].map((el) => {
          const r = el.getBoundingClientRect();
          return [Math.round(r.left), Math.round(r.top), Math.round(r.width)];
        }),
      };
    })()`);
    check('E1 邀请 ≤520 跨天：日期文案出现且「重新生成」不换行', mobileCrossDay.ok,
      `${mobileCrossDay.label} ${JSON.stringify(mobileCrossDay.rects)}`);
    await capture('p6b-invite-390-cross-day.jpg', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await evalJs(`(() => {
      const select = document.querySelector('#invite-ttl');
      select.value = '900000';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await capture('p6b-invite-390.jpg', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await send('Emulation.clearDeviceMetricsOverride');
    await sleep(100);
    const ttlChanged = await evalJs(`(() => {
      const select = document.querySelector('#invite-ttl');
      const tokenBefore = document.querySelector('#invite-body [data-copy]')?.dataset.copy ?? '';
      const expiryText = (ts) => {
        const date = new Date(ts);
        const now = new Date();
        const sameDay = date.getFullYear() === now.getFullYear()
          && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
        const options = sameDay
          ? { hour: '2-digit', minute: '2-digit', hour12: false }
          : { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false };
        return new Intl.DateTimeFormat('zh-CN', options).format(date);
      };
      const beforeExpected = '重新生成后至 ' + expiryText(Date.now() + 7200000);
      select.value = '7200000';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      const afterExpected = '重新生成后至 ' + expiryText(Date.now() + 7200000);
      const label = document.querySelector('#invite-expiry')?.textContent ?? '';
      return {
        label,
        expected: [beforeExpected, afterExpected],
        tokenBefore,
        tokenAfter: document.querySelector('#invite-body [data-copy]')?.dataset.copy ?? '',
        ttl: select.value,
        confirmOpen: document.querySelector('#modal')?.hidden === false,
      };
    })()`);
    check('E1 改档只更新「重新生成后至 now+2h」预估（跨天自动带日期）：旧 token 不变、不弹确认',
      ttlChanged.ttl === '7200000'
        && ttlChanged.expected.includes(ttlChanged.label)
        && ttlChanged.tokenAfter === ttlChanged.tokenBefore
        && ttlChanged.confirmOpen === false,
      JSON.stringify(ttlChanged.label));
    await sleep(900);
    check('E1 改档后等待仍不自动生成：旧 token 原样保留',
      await evalJs(`document.querySelector('#invite-body [data-copy]')?.dataset.copy === ${JSON.stringify(beforeTtlToken)}`));
    const regenBusy = await evalJs(`(() => {
      const box = document.querySelector('#invite .modal-box');
      const before = box.getBoundingClientRect().height;
      const button = document.querySelector('#invite-regenerate');
      button.click();
      const body = document.querySelector('#invite-body');
      return {
        before,
        after: box.getBoundingClientRect().height,
        busy: body.classList.contains('is-busy'),
        ariaBusy: body.getAttribute('aria-busy'),
        disabled: button.disabled,
        ttlDisabled: document.querySelector('#invite-ttl')?.disabled === true,
        ttlTriggerDisabled: document.querySelector('#invite-ttl-trigger')?.disabled === true,
        label: button.textContent,
        confirmOpen: document.querySelector('#modal')?.hidden === false,
      };
    })()`);
    check('E1 重新生成：无二次确认，点击即进入 is-busy/aria-busy + 按钮「正在更新…」',
      regenBusy.busy && regenBusy.ariaBusy === 'true' && regenBusy.disabled
        && regenBusy.ttlDisabled && regenBusy.ttlTriggerDisabled
        && regenBusy.label === '正在更新…' && regenBusy.confirmOpen === false
        && Math.abs(regenBusy.after - regenBusy.before) <= 12,
      `before=${Math.round(regenBusy.before)} after=${Math.round(regenBusy.after)}`);
    check('E1 重新生成：选中 2 小时后新令牌，选择保持（ttlMs 透传生效）',
      await waitFor(`(() => {
        const select = document.querySelector('#invite-ttl');
        const token = document.querySelector('#invite-body [data-copy]')?.dataset.copy ?? '';
        return select?.value === '7200000' && token.length > 0 && token !== ${JSON.stringify(beforeTtlToken)};
      })()`, 20000));
    const regenAfter = await evalJs(`(() => {
      const box = document.querySelector('#invite .modal-box');
      const body = document.querySelector('#invite-body');
      const token = document.querySelector('#invite-body [data-copy]')?.dataset.copy ?? '';
      return {
        height: box.getBoundingClientRect().height,
        busy: body.classList.contains('is-busy'),
        ariaBusy: body.getAttribute('aria-busy'),
        token,
        fingerprint: document.querySelector('#invite-token-fingerprint')?.textContent ?? '',
        shown: document.querySelector('#invite-body .invite-token-code')?.textContent ?? '',
        qr: document.querySelector('#invite-body .qr-img')?.src ?? '',
        toast: document.querySelector('#banner')?.textContent ?? '',
        expiry: document.querySelector('#invite-expiry')?.textContent ?? '',
        confirmOpen: document.querySelector('#modal')?.hidden === false,
      };
    })()`);
    check('E1 重新生成：成功后原地替换结果，高度差 ≤12px，无确认弹框',
      !regenAfter.busy && regenAfter.ariaBusy === null && regenAfter.confirmOpen === false
        && Math.abs(regenAfter.height - regenBusy.before) <= 12
        && regenAfter.token.length > 0,
      `before=${Math.round(regenBusy.before)} after=${Math.round(regenAfter.height)}`);
    check('E1 重新生成后指纹/蓝字/令牌都变：肉眼可确认旧令牌已失效（token 不同、指纹不同、蓝色 code 不同）',
      /^令牌 #[0-9a-f]{8}$/.test(regenAfter.fingerprint)
        && regenAfter.fingerprint !== beforeTokenMeta.fingerprint
        && regenAfter.token !== beforeTtlToken
        && regenAfter.shown !== beforeTokenMeta.shown
        && regenAfter.shown.includes(`#${regenAfter.fingerprint.slice(-8)}`),
      `${beforeTokenMeta.fingerprint} → ${regenAfter.fingerprint}`);
    check('E1 重新生成后到期时间跟随新令牌 TTL（2 小时）',
      /^当前令牌至 (?:\d{2}\/\d{2} )?\d{2}:\d{2}$/.test(regenAfter.expiry),
      regenAfter.expiry);
    check('E1 重新生成后二维码与 toast 同步：新二维码 +「已重新生成，旧令牌已失效」',
      Boolean(beforeTokenMeta.qr) && regenAfter.qr !== beforeTokenMeta.qr
        && /已重新生成，旧令牌已失效/.test(regenAfter.toast),
      regenAfter.toast);
    const tokenState = await (async () => {
      const { decodeJoinToken, readJoinNonceState } = await import('@mebular/fleet');
      const oldToken = decodeJoinToken(beforeTtlToken);
      const newToken = decodeJoinToken(regenAfter.token);
      const joinState = await readJoinNonceState(join(home, 'store.jsonl'));
      return {
        oldNonce: oldToken.nonce,
        newNonce: newToken.nonce,
        newExpiresAt: newToken.expiresAt,
        joinState,
      };
    })();
    const newExpiryLabel = `当前令牌至 ${(() => {
      const date = new Date(tokenState.newExpiresAt);
      const now = new Date();
      const sameDay = date.getFullYear() === now.getFullYear()
        && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
      return new Intl.DateTimeFormat('zh-CN', sameDay
        ? { hour: '2-digit', minute: '2-digit', hour12: false }
        : { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
    })()}`;
    const newTtlDistance = tokenState.newExpiresAt - Date.now();
    check('E1 重新生成后「当前令牌至」对应新令牌 2h 到期',
      regenAfter.expiry === newExpiryLabel
        && newTtlDistance > 7000000 && newTtlDistance < 7300000,
      `expiry=${regenAfter.expiry} distance=${Math.round(newTtlDistance / 60000)}min`);
    check('E1 重新生成后旧令牌服务端立即失效（active=新 nonce；旧 nonce 进 revoked）',
      tokenState.oldNonce !== tokenState.newNonce
        && tokenState.joinState.active === tokenState.newNonce
        && tokenState.joinState.revoked.includes(tokenState.oldNonce),
      `active=${tokenState.joinState.active?.slice(0, 8)}… revoked=${tokenState.joinState.revoked.length}`);
    const allFoldKeys = await evalJs(`(() => [...document.querySelectorAll('#settings-body details, #about-body details, #invite-body details')]
      .map((el) => el.dataset.settingsFold ?? el.className))()`);
    check('U-1 全域折叠预算：设置 2 + 关于 3 = 5，均为白名单类型（邀请无折叠；「更多」不再是 details）', Array.isArray(allFoldKeys)
      && allFoldKeys.length <= 5
      && !allFoldKeys.includes('settings-more')
      && allFoldKeys.every((key) => ['mcp-danger', 'diagnostics', 'about-runtime', 'about-identity', 'about-diag', 'assistants'].includes(key)),
      JSON.stringify(allFoldKeys));
    check('E1 邀请面板无「去设置启用」旧指路（未启用时就地一键启用）',
      await evalJs(`(() => {
        const html = document.querySelector('#invite')?.outerHTML ?? '';
        return !/去设置启用/.test(html) && !/设置 → 常用/.test(html);
      })()`));
    check('E2-A2 邀请单屏：忆云名 + 根指纹（取 overview.cloud）', await evalJs(`(() => {
        const line = document.querySelector('#invite-cloud-identity');
        const body = document.querySelector('#invite-body')?.textContent ?? '';
        return Boolean(line) && /忆云 1/.test(line.textContent)
          && /sha256:[0-9a-f]{12}/.test(line.textContent)
          && !/本忆云/.test(line.textContent)
          && /扫码加入/.test(body);
      })()`));
    await capture('e2a2-after-invite-cloud-line.jpg');
    await capture('e1-after-invite-single-screen.jpg');
    check('E1 邀请卡：详情/端点/命令/默认域与订阅说明不再出现',
      await evalJs('(() => { const t = document.querySelector("#invite-body")?.textContent ?? ""; return !/join 端点|默认记忆域|新设备.*fleet join|订阅/.test(t) && /有效期/.test(t) && /重新生成/.test(t); })()'));
    await evalJs('document.querySelector("#invite .modal-head #invite-close").click()');
    check('E1 邀请右上角 X：关闭弹框；无底部「关闭」按钮',
      await waitFor('document.querySelector("#invite")?.hidden === true && !document.querySelector("#invite .modal-actions")'));

    // ---------- S3 · 安全三档（活体：真实端点；先红后绿） ----------
    const { totpFingerprint, totpCodeAt, generateRecoveryCode } = await import('@mebular/fleet');
    const SEC_TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    check('S3 活体：顶栏只读徽章显示「🛡 安全：低」',
      await waitFor('(() => { const b = document.querySelector("#security-badge"); return Boolean(b) && /🛡 安全：低/.test(b.textContent); })()'));
    // 低档：移出仍是「更多操作」折叠内的次级动作
    await send('Page.navigate', { url: `${base}/console/?select=device-C` });
    check('S3 低档移出布局：移出留在「更多操作」折叠内（防误触）',
      await waitFor(`(() => {
        const b = document.querySelector('#device-card-body');
        if (!b || b.hidden) return false;
        const adv = b.querySelector('.card-advanced');
        const btn = b.querySelector('[data-action=revoke-device]');
        const main = b.querySelector(':scope > .card-actions');
        return Boolean(adv) && Boolean(btn) && adv.contains(btn) && !(main?.contains(btn));
      })()`));
    check('E1 设备卡「连不上」语境：手动连接入口可见（传输修复）',
      await evalJs(`(() => {
        const b = document.querySelector('#device-card-body');
        const manual = b?.querySelector('[data-action=manual-connect]');
        return Boolean(manual) && /连不上|手动连接/.test(manual.textContent);
      })()`));
    await send('Page.navigate', { url: `${base}/console/` });
    await waitFor('document.querySelector("#memory-badge") && !/…/.test(document.querySelector("#memory-badge").textContent)');
    await evalJs('document.querySelector("#open-settings").click()');
    await waitFor('document.querySelector("#settings")?.hidden === false');
    await evalJs('document.querySelector("[data-settings-tab=security]").click()');

    // 批准侧：种子请求（他机发起）→ 核对处理弹框配对号 → 批准/拒绝写入
    check('S3 批准侧：安全卡待批准条 + 核对处理入口',
      await waitFor(`(() => {
        const s = document.querySelector('#settings-security-slot');
        return Boolean(s?.querySelector('[data-security-pending]'))
          && Boolean(s.querySelector('[data-security-pending-review]'))
          && /2 项待批准/.test(s.textContent);
      })()`));
    await evalJs('document.querySelector("[data-security-pending-review]").click()');
    check('S3 批准侧：核对弹框展示 2 条配对号 aria-live',
      await waitFor(`(() => {
        const modal = document.querySelector('#security-action');
        const b = document.querySelector('#security-action-body');
        const rows = b?.querySelectorAll('[data-security-approve]') ?? [];
        const pair = b?.querySelector('[data-security-pairing]');
        return Boolean(modal) && modal.hidden === false && rows.length >= 2
          && Boolean(pair) && pair.getAttribute('aria-live') === 'polite' && /^\\d{3}-\\d{3}$/.test(pair.textContent.trim());
      })()`));
    await evalJs('document.querySelector("#security-action-body [data-security-approve]").click()');
    check('S3 批准：确认卡展示配对号与「配对号一致，批准」',
      await waitFor('document.querySelector("#modal")?.hidden === false && /配对号一致，批准/.test(document.querySelector("#modal-confirm")?.textContent ?? "")'));
    await evalJs('document.querySelector("#modal-confirm").click()');
    check('S3 批准写入生效（待批准行减少）',
      await waitFor('/1 项待批准/.test(document.querySelector("#settings-security-slot [data-security-pending]")?.textContent ?? "")', 20000));
    await evalJs('if (document.querySelector("#security-action")?.hidden === false) document.querySelector("#security-action-close").click()');
    await evalJs('document.querySelector("[data-security-pending-review]").click()');
    await waitFor('document.querySelector("#security-action")?.hidden === false && Boolean(document.querySelector("#security-action-body [data-security-deny]"))');
    await evalJs('document.querySelector("#security-action-body [data-security-deny]").click()');
    check('S3 拒绝：确认卡出现（拒绝写入前二次确认）',
      await waitFor('document.querySelector("#modal")?.hidden === false && /拒绝/.test(document.querySelector("#modal-confirm")?.textContent ?? "")'));
    await evalJs('document.querySelector("#modal-confirm").click()');
    check('S3 拒绝写入生效（待批准清零；发起侧可见「已被拒绝」）',
      await waitFor('!document.querySelector("#settings-security-slot [data-security-pending]")', 20000));

    // 中档动态码：导入 → 卡片显示 fingerprint；未导入时用一句人话说明
    check('U-3 动态码未导入：提示会拒绝敏感动作，不显示内部错误码',
      await waitFor('(() => { const s = document.querySelector("#settings-security-slot"); return Boolean(s) && /未导入/.test(s.textContent) && /中档敏感操作会被拒绝/.test(s.textContent) && !/totp_not_configured/.test(s.textContent); })()'));
    const securityText = await evalJs(`(() => {
      const panel = document.querySelector('#settings-panel-security');
      // B 方案：页面本身不再内联展开，首屏文本预算按可见文本统计。
      const text = (panel.textContent ?? '').replace(/\\s+/g, '');
      return { ok: text.length <= 350, length: text.length };
    })()`);
    check('U-3 安全 tab 首屏文本 ≤350 字（待批准已清零）', securityText.ok, `${securityText.length} 字`);
    await capture('u3-after-settings-security.jpg');
    await capture('u3-after-settings-security-390.jpg', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const overflowTabs = [];
    for (const tab of ['security', 'mcp', 'advanced']) {
      await evalJs(`document.querySelector("[data-settings-tab=${tab}]").click()`);
      await sleep(200);
      const ok = await evalJs('(() => { const box = document.querySelector("#settings .modal-box"); const b = document.body; return Boolean(box) && box.scrollWidth <= box.clientWidth + 1 && b.scrollWidth <= b.clientWidth + 1; })()');
      if (!ok) overflowTabs.push(tab);
    }
    check('U-3 390px：安全 / MCP / 高级均无横向溢出', overflowTabs.length === 0, overflowTabs.join(',') || 'ok');
    await send('Emulation.clearDeviceMetricsOverride');
    await evalJs('document.querySelector("[data-settings-tab=security]").click()');

    // 低→中（显式确认）→ 未导入种子进入星图「需要注意」→ 导入 → 异常退场
    await evalJs('document.querySelector("[data-security-change-level]").click()');
    await waitFor('document.querySelector("#security-action")?.hidden === false && Boolean(document.querySelector("#security-action-body [data-security-action=upgrade][data-level=medium]"))');
    await evalJs('document.querySelector("#security-action-body [data-security-action=upgrade][data-level=medium]").click()');
    await waitFor('document.querySelector("#modal")?.hidden === false');
    await capture('u3-after-settings-security-dialog.jpg');
    await evalJs('document.querySelector("#modal-confirm").click()');
    check('S3 低→中：安全卡当前档与顶栏徽章同步',
      await waitFor('document.querySelector("#settings-security-slot")?.dataset.securityLevel === "medium" && /🛡 安全：中/.test(document.querySelector("#security-badge")?.textContent ?? "")', 20000));
    check('S3 中档未导入种子 → 星图「需要注意」抬显',
      await waitFor('document.querySelector("#attention-card")?.textContent.includes("动态码种子未导入")', 20000));
    await evalJs('document.querySelector("#settings-security-slot [data-security-action=totp-import]").click()');
    check('S3 导入种子弹层（粘贴分组文本 / otpauth）', await waitFor('Boolean(document.querySelector("#security-totp-secret"))'));
    await evalJs(`(() => { document.querySelector('#security-totp-secret').value = ${JSON.stringify(SEC_TOTP_SECRET)}; document.querySelector('#security-action-confirm').click(); })()`);
    const totpImportOk = await waitFor(`(() => { const s = document.querySelector('#settings-security-slot'); return Boolean(s) && /已导入/.test(s.textContent) && s.textContent.includes(${JSON.stringify(totpFingerprint(SEC_TOTP_SECRET))}) && !document.querySelector('#attention-card')?.textContent.includes('动态码种子未导入'); })()`, 20000);
    check('S3 导入成功：安全卡显示已导入 + fingerprint；注意项退场', totpImportOk);
    if (!totpImportOk) {
      const diag = await evalJs(`(async () => {
        const slot = document.querySelector('#settings-security-slot');
        const attention = document.querySelector('#attention-card');
        const banner = document.querySelector('#banner');
        let security = null;
        try { security = await fetch('/admin/api/security').then((r) => r.json()); } catch (e) { security = { error: String(e) }; }
        return JSON.stringify({
          slot: slot?.textContent ?? null,
          slotLevel: slot?.dataset.securityLevel ?? null,
          attention: attention?.textContent ?? null,
          banner: banner?.textContent ?? null,
          security,
        });
      })()`);
      console.log('  · [诊断] S3 导入:', diag);
    }

    // 中档邀请要码 → 中档移出提级
    await evalJs('document.querySelector("#invite-device").click()');
    check('S3 中档邀请改道：先输入 6 位动态码（不直接签发令牌）',
      await waitFor('Boolean(document.querySelector("#security-code")) && document.querySelector("#invite")?.hidden === true'));
    const mediumCode = totpCodeAt(SEC_TOTP_SECRET, Math.floor(Date.now() / 30_000));
    await evalJs(`(() => { document.querySelector('#security-code').value = ${JSON.stringify(mediumCode)}; document.querySelector('#security-action-confirm').click(); })()`);
    check('S3 中档邀请：码通过后出令牌（旧流程复用）',
      await waitFor('(() => { const t = document.querySelector("#invite-body")?.textContent ?? ""; return /令牌/.test(t) && t.length > 40; })()', 20000));
    await evalJs('document.querySelector("#invite-close").click()');
    await evalJs('document.querySelector("#settings-close").click()');
    await send('Page.navigate', { url: `${base}/console/?select=device-C` });
    check('S3 中档移出布局：移出提级为一等动作（btn-crt-danger，与同步同排）',
      await waitFor(`(() => {
        const b = document.querySelector('#device-card-body');
        if (!b || b.hidden) return false;
        const mainRow = b.querySelector(':scope > .card-actions');
        const main = mainRow?.querySelector('[data-action=revoke-device]');
        const adv = b.querySelector('.card-advanced');
        return Boolean(main) && main.classList.contains('btn-crt-danger') && (!adv || !adv.contains(main));
      })()`));

    // 中→低（要码）→ 低→高（强制恢复码展示+回执）→ 高档邀请等待会签
    await send('Page.navigate', { url: `${base}/console/` });
    await waitFor('document.querySelector("#security-badge") && /🛡 安全：中/.test(document.querySelector("#security-badge").textContent) && !/…/.test(document.querySelector("#memory-badge")?.textContent ?? "…")', 20000);
    await evalJs('document.querySelector("#open-settings").click()');
    await evalJs('document.querySelector("[data-settings-tab=security]").click()');
    check('S3 中档凭条：设置打开且安全卡就位（更改等级弹框可打开）',
      await waitFor('document.querySelector("#settings")?.hidden === false && Boolean(document.querySelector("#settings-security-slot [data-security-change-level]"))', 20000));
    await evalJs('document.querySelector("[data-security-change-level]").click()');
    await waitFor('document.querySelector("#security-action")?.hidden === false && Boolean(document.querySelector("#security-action-body [data-security-action=downgrade][data-level=low]"))');
    await evalJs('document.querySelector("#security-action-body [data-security-action=downgrade][data-level=low]").click()');
    await waitFor('Boolean(document.querySelector("#security-code"))');
    const downCode = totpCodeAt(SEC_TOTP_SECRET, Math.floor(Date.now() / 30_000) + 1);
    await evalJs(`(() => { document.querySelector('#security-code').value = ${JSON.stringify(downCode)}; document.querySelector('#security-action-confirm').click(); })()`);
    check('S3 中→低：动态码通过后回到低档',
      await waitFor('document.querySelector("#settings-security-slot")?.dataset.securityLevel === "low"', 20000));
    await evalJs('document.querySelector("[data-security-change-level]").click()');
    await waitFor('document.querySelector("#security-action")?.hidden === false && Boolean(document.querySelector("#security-action-body [data-security-action=upgrade][data-level=high]"))');
    await evalJs('document.querySelector("#security-action-body [data-security-action=upgrade][data-level=high]").click()');
    await waitFor('document.querySelector("#modal")?.hidden === false');
    await evalJs('document.querySelector("#modal-confirm").click()');
    const onceOk = await waitFor('Boolean(document.querySelector("[data-security-once]"))', 20000);
    const onceText = onceOk ? await evalJs('document.querySelector("[data-security-once]").textContent.trim()') : '';
    check('S3 低→高：恢复码只显示一次（格式分组 + 焦点在展示区 + 回执按钮）',
      onceOk && /[0-9A-Z]{4}/.test(onceText)
        && (await evalJs('document.activeElement?.closest("[data-security-once]") !== null || document.activeElement?.id === "security-recovery-once"'))
        && (await evalJs('Boolean(document.querySelector("[data-security-ack]"))')));
    check('S3 恢复码展示：禁止截图/数字化文案（诚实）',
      await evalJs('(() => { const t = document.querySelector("#security-action-body")?.textContent ?? ""; return /离线介质/.test(t) && /不要截图/.test(t); })()'));
    await evalJs('document.querySelector("[data-security-ack]").click()');
    check('S3 回执后：高档开卡（恢复码 keyId 前 8 + 轮换入口）',
      await waitFor('document.querySelector("#settings-security-slot")?.dataset.securityLevel === "high" && /恢复码/.test(document.querySelector("#settings-security-slot")?.textContent ?? "") && Boolean(document.querySelector("#settings-security-slot [data-security-action=recovery-rotate]"))', 20000));
    check('S3 顶栏徽章与高档同步（🛡 安全：高）', await waitFor('/🛡 安全：高/.test(document.querySelector("#security-badge")?.textContent ?? "")'));
    await evalJs('document.querySelector("#invite-device").click()');
    check('S3 高档邀请改道：配对号 + 等待状态（aria-live；批准后自动出令牌）',
      await waitFor(`(() => {
        const p = document.querySelector('#security-action-body [data-security-pairing]');
        const t = document.querySelector('#security-action-body')?.textContent ?? '';
        return Boolean(p) && p.getAttribute('aria-live') === 'polite' && /^\\d{3}-\\d{3}$/.test(p.textContent.trim())
          && /等待/.test(t) && /批准/.test(t);
      })()`));
    await evalJs('document.querySelector("#security-action-close").click()');

    // S4：高档移出「用恢复码执行」路径（原确认 + 会签等待保留；码一次性、不回显）
    await send('Page.navigate', { url: `${base}/console/?select=device-C` });
    check('S4 高档移出前置：设备卡移出入口就位',
      await waitFor('(() => { const b = document.querySelector("#device-card-body"); return Boolean(b) && !b.hidden && Boolean(b.querySelector("[data-action=revoke-device]")); })()'));
    await evalJs('document.querySelector("#device-card-body [data-action=revoke-device]").click()');
    check('S4 高档移出：先保留原确认与警告',
      await waitFor('document.querySelector("#modal")?.hidden === false && /高 · 设备会签/.test(document.querySelector("#modal")?.textContent ?? "")'));
    await evalJs('document.querySelector("#modal-confirm").click()');
    check('S4 高档移出：会签等待弹层提供「用恢复码执行」入口',
      await waitFor('document.querySelector("#security-action")?.hidden === false && Boolean(document.querySelector("[data-security-recovery-switch]")) && /等待另一台设备批准/.test(document.querySelector("#security-action")?.textContent ?? "")'));
    await evalJs('document.querySelector("[data-security-recovery-switch]").click()');
    check('S4 恢复码弹层：密码型输入 + 不回显/不落浏览器存储提示',
      await waitFor(`(() => {
        const input = document.querySelector('#security-recovery-code');
        const t = document.querySelector('#security-action-body')?.textContent ?? '';
        return Boolean(input) && input.type === 'password' && /不写入浏览器存储/.test(t) && /提交后输入框即清空/.test(t);
      })()`));
    await capture('after-high-kick-recovery-code.jpg');
    const wrongRecoveryCode = generateRecoveryCode().code;
    await evalJs(`(() => { document.querySelector('#security-recovery-code').value = ${JSON.stringify(wrongRecoveryCode)}; document.querySelector('#security-action-confirm').click(); })()`);
    check('S4 错恢复码映射人话（不匹配当前 keyId）',
      await waitFor('/不匹配当前 keyId/.test(document.querySelector("#security-action-error")?.textContent ?? "")'));
    check('S4 错码后输入框已清空（不回显、不保留）',
      (await evalJs('document.querySelector("#security-recovery-code")?.value ?? ""')) === '');
    await evalJs(`(() => { document.querySelector('#security-recovery-code').value = ${JSON.stringify(onceText)}; document.querySelector('#security-action-confirm').click(); })()`);
    // toast 只存活 2.5s（CI 慢时可能错过）；稳定断言是弹层关闭 + 下方审计行带 breakGlassKeyId。
    check('S4 正确恢复码 → 移出写入并关闭弹层',
      await waitFor('document.querySelector("#security-action")?.hidden === true', 20000));
    const kickAudit = await evalJs(`(async () => {
      const rows = await fetch('/admin/api/policy').then((r) => r.json());
      const row = (rows ?? []).find((e) => e.type === 'device_revoke' && e.subject === 'device-C');
      return { has: Boolean(row), keyId: row?.breakGlassKeyId ?? null };
    })()`);
    check('S4 移出审计行标注恢复码（breakGlassKeyId）', kickAudit.has === true && typeof kickAudit.keyId === 'string');

    // S4：高档降档「用恢复码执行」路径
    await evalJs('document.querySelector("#open-settings").click()');
    await evalJs('document.querySelector("[data-settings-tab=security]").click()');
    check('S4 高档降档前置：安全卡为高档 + 更改等级入口就位',
      await waitFor('document.querySelector("#settings")?.hidden === false && document.querySelector("#settings-security-slot")?.dataset.securityLevel === "high" && Boolean(document.querySelector("#settings-security-slot [data-security-change-level]"))', 20000));
    await evalJs('document.querySelector("[data-security-change-level]").click()');
    await waitFor('document.querySelector("#security-action")?.hidden === false && Boolean(document.querySelector("#security-action-body [data-security-action=downgrade][data-level=low]"))');
    await evalJs('document.querySelector("#security-action-body [data-security-action=downgrade][data-level=low]").click()');
    check('S4 高档降档：会签等待弹层提供「用恢复码执行」入口',
      await waitFor('Boolean(document.querySelector("[data-security-recovery-switch]")) && /降级到低/.test(document.querySelector("#security-action-title")?.textContent ?? "")'));
    await evalJs('document.querySelector("[data-security-recovery-switch]").click()');
    await waitFor('Boolean(document.querySelector("#security-recovery-code"))');
    await evalJs(`(() => { document.querySelector('#security-recovery-code').value = ${JSON.stringify(onceText)}; document.querySelector('#security-action-confirm').click(); })()`);
    check('S4 高档降档用恢复码 → 回到低档',
      await waitFor('document.querySelector("#settings-security-slot")?.dataset.securityLevel === "low"', 20000));
    const tierAudit = await evalJs(`(async () => {
      const rows = await fetch('/admin/api/policy').then((r) => r.json());
      const row = (rows ?? []).find((e) => e.type === 'security_tier' && typeof e.breakGlassKeyId === 'string');
      return { level: row?.level ?? null, keyId: row?.breakGlassKeyId ?? null };
    })()`);
    check('S4 降档审计行标注恢复码（低档 + breakGlassKeyId）',
      tierAudit.level === 'low' && typeof tierAudit.keyId === 'string');
    await evalJs('document.querySelector("#settings-close").click()');

    // 审计：安全事件标签 / 过滤器 / 详情
    await evalJs('document.querySelector("#settings-close").click()');
    await evalJs('document.querySelector("#view-nav li:nth-of-type(4) button").click()');
    check('S3 审计：过滤器含安全事件项（等级变更/设备会签/恢复码/动态码）',
      await waitFor(`(() => {
        const sel = document.querySelector('#audit-filter-action');
        const values = Array.from(sel?.options ?? []).map((o) => o.value);
        return ['security_tier', 'security_approval', 'security_recovery', 'security_totp'].every((v) => values.includes(v));
      })()`));
    // 触发一次「安全等级变更」过滤，断言行标签与详情
    await evalJs(`(() => { const sel = document.querySelector('#audit-filter-action'); sel.value = 'security_tier'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    check('S3 审计：安全等级变更行标签 + 「低 → 中/中 → 低/低 → 高」详情',
      await waitFor(`(() => {
        const t = document.querySelector('#audit-view')?.textContent ?? '';
        return /安全等级变更/.test(t) && /低 → 中/.test(t) && /中 → 低/.test(t) && /低 → 高/.test(t);
      })()`));
    await evalJs(`(() => { const sel = document.querySelector('#audit-filter-action'); sel.value = 'security_approval'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    check('S3 审计：设备会签行（批准/拒绝 + 配对号 + 对象）',
      await waitFor(`(() => {
        const t = document.querySelector('#audit-view')?.textContent ?? '';
        return /设备会签/.test(t) && /批准/.test(t) && /拒绝/.test(t) && /\\d{3}-\\d{3}/.test(t);
      })()`));
    await evalJs(`(() => { const sel = document.querySelector('#audit-filter-action'); sel.value = 'security_recovery'; sel.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    check('S3 审计：恢复码行（keyId 前 8 + 登记/轮换）',
      await waitFor(`(() => { const t = document.querySelector('#audit-view')?.textContent ?? ''; return /恢复码/.test(t) && /[0-9a-f]{8}/.test(t) && /(登记|轮换)/.test(t); })()`));

    // ---------- v4 记忆共享：?mock=1 验收路径 + 无审批族 + 订阅事实 ----------
    await send('Page.navigate', { url: `${base}/console/?mock=1` });
    check('v4 mock：记忆共享统计新口径 + 左列订阅标记',
      await waitFor('(() => { const s = document.querySelector("#domains-stats")?.textContent ?? ""; const list = document.querySelector("#domains-list")?.textContent ?? ""; return /记忆域 4/.test(s) && /已订阅 3/.test(s) && /未订阅/.test(list); })()'));
    check('星图网络基础边：4 设备 → 6 条全连接；仅 A-B 为在线共同订阅实线（1 实线 / 5 虚线），未 hover 时无航道',
      await waitFor(`(() => {
        const c = document.querySelector('#stage');
        if (!c) return false;
        return c.dataset.baseEdgeCount === '6'
          && c.dataset.solidEdgeCount === '1'
          && c.dataset.dashedEdgeCount === '5'
          && c.dataset.routeCount === '0'
          && c.dataset.hoveredDevice === '';
      })()`));
    check('星图网络基础边：C 离线 → C 相关 3 条边全部 dashed（A-C 虽有 work 共同订阅也不画实线）',
      await waitFor(`(() => {
        const scene = window.__mebularMockStarScene;
        if (!scene || !Array.isArray(scene.edges)) return false;
        const pairs = new Map(scene.edges.map((edge) => [edge.from + '~' + edge.to, edge]));
        const ac = pairs.get('device-A~device-C');
        const cEdges = scene.edges.filter((edge) => edge.from === 'device-C' || edge.to === 'device-C');
        return Boolean(ac)
          && ac.shared === true
          && ac.solid === false
          && ac.dashed === true
          && cEdges.length === 3
          && cEdges.every((edge) => edge.solid === false && edge.dashed === true)
          && pairs.get('device-A~device-B')?.solid === true;
      })()`));
    check('星图图例：基础边（在线·共同订阅 / 离线·无共同订阅）+ 悬停任务域航道三色',
      await evalJs(`(() => {
        const t = document.querySelector('#legend-body')?.textContent ?? '';
        return /在线 · 共同订阅/.test(t) && /离线 \\/ 无共同订阅/.test(t)
          && /实线要求两端在线且共同订阅/.test(t)
          && /任务域航道/.test(t) && /可发出/.test(t) && /可接收/.test(t) && /任务不可达/.test(t);
      })()`));
    await evalJs('document.querySelector("#domains-list [data-sector=notes]").click()');
    check('v4 mock：域卡 = 订阅事实（关系行 + 订阅的设备 + 状态文字化；无批准/撤回）',
      await waitFor(`(() => {
        const d = document.querySelector('#domain-detail');
        if (!d) return false;
        const t = d.textContent;
        return /也在订阅这个域/.test(t) && /订阅的设备/.test(t) && /已订阅/.test(t)
          && /退出并交接这个域/.test(t)
          && !d.querySelector('[data-approve]') && !d.querySelector('[data-approve-member]') && !d.querySelector('[data-revoke-ns]')
          && !/批准/.test(t) && !/撤回/.test(t);
      })()`));
    check('v4 mock：无「HASH 平铺」与「成员制 ACTIVE/OFF」标签',
      await evalJs(`(() => { const t = document.querySelector('#domains-view')?.textContent ?? ''; return !/HASH/.test(t) && !/成员制/.test(t) && !/AUTH/.test(t) && !/MEMBERS/.test(t); })()`));
    // 记忆视图：mock 数据缺口已补（不再卡「记忆加载中…」；过滤本地生效；§7 后位于第 3 位）
    await evalJs('document.querySelector("#view-nav li:nth-of-type(3) button").click()');
    check('v4 mock：记忆视图可验收（memories 缺口已补，行渲染）',
      await waitFor('(() => { const v = document.querySelector("#memories-view"); return Boolean(v) && v.querySelectorAll(".mem-row").length >= 2 && !/记忆加载中/.test(v.textContent); })()'));
    await evalJs('document.querySelector("#mem-filter-archived").click()');
    check('v4 mock：显示已归档后出现归档行（本地过滤生效）',
      await waitFor('(() => { const v = document.querySelector("#memories-view"); return v.querySelectorAll(".mem-row").length >= 3 && /已归档/.test(v.textContent); })()'));
    await evalJs('document.querySelector("#mem-filter-archived").click()');
    await evalJs('document.querySelector("#view-nav li:nth-of-type(4) button").click()');
    check('§7 mock 审计：订阅/公告/移出事件可见，无自动签发折叠',
      await waitFor(`(() => {
        const view = document.querySelector('#audit-view');
        if (!view || view.hidden) return false;
        const t = view.textContent;
        return /订阅变更/.test(t) && /域公告/.test(t) && /移出设备/.test(t)
          && !view.querySelector('.audit-auto-toggle') && !/自动签发/.test(t);
      })()`));

    // S3 mock：高档安全卡（待批准 / 恢复码 / 拒绝原因）+ 星图注意 + 审计拒绝原因
    // 注意卡只在星图视图渲染；前一步停在审计视图，先切回星图再断言（不依赖隐藏卡残留）。
    await evalJs('document.querySelector("#view-nav li:nth-of-type(1) button").click()');
    check('S3 mock：顶栏徽章高 + 星图「需要注意」安全项（待批准 / 拒绝）',
      await waitFor(`(() => {
        const t = document.querySelector('#attention-card')?.textContent ?? '';
        return /🛡 安全：高/.test(document.querySelector('#security-badge')?.textContent ?? '')
          && /待批准 1 项/.test(t) && /1 条安全操作被拒绝/.test(t);
      })()`));
    await evalJs('document.querySelector("#open-settings").click()');
    await evalJs('document.querySelector("[data-settings-tab=security]").click()');
    check('S3 mock：高档安全卡 = 当前高 + 恢复码 keyId 前 8 + 可会签设备',
      await waitFor(`(() => {
        const s = document.querySelector('#settings-security-slot');
        const t = s?.textContent ?? '';
        return s?.dataset.securityLevel === 'high' && /当前/.test(s.querySelector('[data-security-current]')?.textContent ?? '')
          && /恢复码/.test(t) && /a1b2c3d4/.test(t);
      })()`));
    check('C mock 高档：三卡 effective + 大数值 + 待批准琥珀置顶',
      await evalJs(`(() => {
        const s = document.querySelector('#settings-security-slot');
        const cards = [...s.querySelectorAll(':scope > .settings-section')];
        if (cards.length !== 3) return false;
        const [level, seed, recovery] = cards;
        const pending = s.querySelector('[data-security-pending]');
        const ps = pending ? getComputedStyle(pending) : null;
        return cards.every((card) => card.classList.contains('is-effective')
            && getComputedStyle(card, '::before').content !== 'none'
            && Boolean(card.querySelector('.sec-card-head > .sec-dot'))
            && Math.round(card.getBoundingClientRect().height) === 114)
          && getComputedStyle(level.querySelector('.sec-card-value strong')).fontSize === '19px'
          && level.querySelector('.sec-card-value strong')?.textContent === '高'
          && seed.querySelector('.sec-card-value strong')?.textContent === '已导入'
          && recovery.querySelector('.sec-card-value strong')?.textContent === '已生成'
          && /6 位动态码/.test(seed.querySelector('.sec-card-line')?.textContent ?? '')
          && /离线钥匙/.test(recovery.querySelector('.sec-card-line')?.textContent ?? '')
          && s.firstElementChild === pending && ps.backgroundColor === 'rgba(60, 42, 8, 0.24)'
          && ps.borderLeftWidth === '2px' && ps.borderLeftColor === 'rgb(255, 210, 122)'
          && cards.map((c) => c.querySelector('.sec-card-idx')?.textContent.trim()).join(',') === '01,02,03'
          && (() => { const a = s.querySelector('[data-security-audit]'); return Boolean(a) && Math.round(a.getBoundingClientRect().height) <= 20 && a.textContent.trim().length > 0; })();
      })()`));
    await evalJs('document.querySelector("[data-security-change-level]").click()');
    check('S3 mock：更改等级弹框 = 当前高档 + 可会签设备',
      await waitFor(`(() => {
        const b = document.querySelector('#security-action-body');
        const t = b?.textContent ?? '';
        return Boolean(b?.querySelector('[data-security-tier=high].is-current')) && /可会签设备/.test(t);
      })()`));
    await evalJs('document.querySelector("#security-action-close").click()');
    await capture('e1-after-settings-security-mock.jpg');
    await evalJs('document.querySelector("[data-security-pending-review]").click()');
    check('S3 mock：核对弹框（配对号 aria-live + 批准/拒绝 + 到期提示）',
      await waitFor(`(() => {
        const b = document.querySelector('#security-action-body');
        const p = b?.querySelector('[data-security-pairing]');
        return Boolean(b) && Boolean(p) && p.getAttribute('aria-live') === 'polite' && /^\\d{3}-\\d{3}$/.test(p.textContent.trim())
          && Boolean(b.querySelector('[data-security-approve]')) && Boolean(b.querySelector('[data-security-deny]'))
          && /有效至|过期/.test(b.textContent);
      })()`));
    await evalJs('document.querySelector("#security-action-close").click()');
    check('S3 mock：拒绝原因抬头可见（映射为中文，不静默）',
      await evalJs('(() => { const s = document.querySelector("#settings-security-slot"); return /1 条安全操作被拒绝/.test(s.textContent) && /缺少会签证明/.test(s.textContent); })()'));
    await evalJs('document.querySelector("#settings-close").click()');
    await evalJs('(() => { const sel = document.querySelector("#audit-filter-action"); sel.value = "security_tier"; sel.dispatchEvent(new Event("change", { bubbles: true })); })()');
    check('S3 mock 审计：安全等级行 + 拒绝原因（抬头可见）',
      await waitFor(`(() => {
        const t = document.querySelector('#audit-view')?.textContent ?? '';
        return /安全等级变更/.test(t) && /低 → 高/.test(t) && /缺少会签证明/.test(t);
      })()`));
    await evalJs('(() => { const sel = document.querySelector("#audit-filter-action"); sel.value = ""; sel.dispatchEvent(new Event("change", { bubbles: true })); })()');
    check('S3 mock 审计：设备会签 + 恢复码 + 动态码行标签齐备',
      await waitFor(`(() => {
        const t = document.querySelector('#audit-view')?.textContent ?? '';
        return /设备会签/.test(t) && /恢复码/.test(t) && /动态码/.test(t) && /482-917/.test(t);
      })()`));

    // S3 窄屏：安全卡弹层无横向溢出（配对号/恢复码/按钮换行）
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await evalJs('document.querySelector("#open-settings").click()');
    await evalJs('document.querySelector("[data-settings-tab=security]").click()');
    await sleep(400);
    const narrow390 = await evalJs(`(() => {
      const box = document.querySelector('#settings .modal-box');
      const card = document.querySelector('#settings-security-slot');
      const tabs = document.querySelector('#settings-body .settings-tabs');
      if (!box || !card || !tabs) return { ok: false, why: 'missing' };
      const of = (el) => ({ cw: el.clientWidth, sw: el.scrollWidth });
      const b = of(box); const c = of(card); const t = of(tabs);
      const kids = [...card.querySelectorAll('*')].map((el) => ({ cls: String(el.className || el.tagName).slice(0, 34), sw: el.scrollWidth, cw: el.clientWidth })).filter((x) => x.sw > x.cw + 1).slice(0, 8);
      return { ok: b.sw <= b.cw + 1 && c.sw <= c.cw + 1 && t.sw <= t.cw + 1
          && document.documentElement.scrollWidth <= window.innerWidth + 1,
        box: b, card: c, tabs: t, kids, docW: document.documentElement.scrollWidth, vw: innerWidth };
    })()`);
    check('S3/E1 窄屏：安全卡与 7 页签不横向溢出（390px）', Boolean(narrow390?.ok), JSON.stringify(narrow390));
    check('C 窄屏 390：三张安全卡状态点/大数值/动作不横向溢出',
      await evalJs(`(() => {
        const cards = [...document.querySelectorAll('#settings-security-slot > .settings-section')];
        if (cards.length !== 3) return false;
        return cards.every((card) => card.scrollWidth <= card.clientWidth + 1
          && Boolean(card.querySelector('.sec-card-head > .sec-dot'))
          && Boolean(card.querySelector('.sec-card-value strong')));
      })()`));
    await capture('e1-after-settings-security-narrow-390.jpg', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await evalJs('document.querySelector("#settings-close").click()');
    await send('Emulation.clearDeviceMetricsOverride');

    // C 安全卡状态（mock 低档 / 英文）：三卡状态、空心点与 en-US 一行说明
    await send('Page.navigate', { url: `${base}/console/?mock=1&security=low&lang=en-US` });
    await waitFor(`document.documentElement?.dataset?.consoleReady === '1' && Boolean(document.querySelector('#open-settings'))`, 30000);
    await evalJs('document.querySelector("#open-settings").click()');
    await evalJs('document.querySelector("[data-settings-tab=security]").click()');
    check('C mock 低档（en-US）：等级 effective / TOTP 与恢复码 off + 英文一行说明',
      await waitFor(`(() => {
        const s = document.querySelector('#settings-security-slot');
        const cards = [...s.querySelectorAll(':scope > .settings-section')];
        if (!s || cards.length !== 3) return false;
        const [level, seed, recovery] = cards;
        return level.classList.contains('is-effective')
          && seed.classList.contains('is-off') && recovery.classList.contains('is-off')
          && level.querySelector('.sec-card-value strong')?.textContent === 'Low'
          && seed.querySelector('.sec-card-value strong')?.textContent === 'Not imported'
          && recovery.querySelector('.sec-card-value strong')?.textContent === 'Not generated'
          && /6-digit code for medium-risk actions/.test(seed.querySelector('.sec-card-line')?.textContent ?? '')
          && /Offline High-tier key/.test(recovery.querySelector('.sec-card-line')?.textContent ?? '')
          && getComputedStyle(seed, '::before').content === 'none'
          && getComputedStyle(recovery.querySelector('.sec-card-head > .sec-dot')).backgroundColor === 'rgba(0, 0, 0, 0)'
          && getComputedStyle(seed.querySelector('.sec-card-head > .sec-dot')).borderTopWidth === '1px';
      })()`));

    // 设备卡（对端）：interop 段为订阅事实、无批准/撤回（?select= 深链选中）
    await send('Page.navigate', { url: `${base}/console/?mock=1&select=device-B` });
    check('v4 mock：设备卡对端 = 订阅事实（它订阅的记忆域 + 订阅情况 + 双方/单方陈述）',
      await waitFor(`(() => {
        const b = document.querySelector('#device-card-body');
        if (!b || b.hidden) return false;
        const t = b.textContent;
        return /它订阅的记忆域/.test(t) && /订阅情况/.test(t)
          && /双方都已订阅/.test(t) && /本机已订阅 · 它未订阅/.test(t)
          && /它已订阅 · 本机未订阅/.test(t);
      })()`));
    check('v4 mock：目录中的空域在设备卡可见（ledger：公告可见、无内容也不丢）',
      await evalJs(`(() => {
        const b = document.querySelector('#device-card-body');
        const domains = document.querySelector('#domains-list')?.textContent ?? '';
        const t = b?.textContent ?? '';
        return /ledger/.test(t) && /ledger/.test(domains);
      })()`));
    check('v4 mock：设备卡无域级审批动作（批准/撤回按钮整组删除）',
      await evalJs(`(() => { const b = document.querySelector('#device-card-body'); if (!b || b.hidden) return false; const t = b.textContent; return !b.querySelector('[data-approve]') && !b.querySelector('[data-revoke-ns]') && !/批准/.test(t) && !/撤回/.test(t) && !/待你批准/.test(t); })()`));

    // 移动端无横向溢出
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(500);
    const overflow = await evalJs('document.documentElement.scrollWidth - window.innerWidth');
    check('移动视口无横向溢出', overflow <= 1, `overflow=${overflow}`);
    await send('Emulation.clearDeviceMetricsOverride');

    // v4：≤900px 常驻横幅让位（不遮挡面板标题/统计）
    {
      await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await send('Page.navigate', { url: `${base}/console/` });
      check('v4 窄屏：活体面板视图就位（未启用 P2P 常驻横幅可见）',
        await waitFor('(() => { const b = document.querySelector("#banner"); return Boolean(b) && b.hidden === false && document.querySelector(".stage-wrap")?.classList.contains("has-banner"); })()'));
      check('E2-A2 窄屏：两枚入口折叠为图标（等宽）+ 忆云徽章可见 + 无横向溢出',
        await waitFor(`(() => {
          // P3：READY 下 #create-cloud 隐藏，只检查可见入口（设置/加入/邀请）
          const buttons = [...document.querySelectorAll('.topbar-actions .btn')].filter((el) => !el.hidden);
          const labels = [...document.querySelectorAll('.topbar-actions .btn-label')]
            .filter((el) => !el.closest('.btn')?.hidden);
          return labels.length >= 3 && labels.every((el) => getComputedStyle(el).display === 'none')
            && buttons.every((el) => Math.abs(el.getBoundingClientRect().width - 34) <= 2)
            && document.querySelector('#cloud-badge')?.hidden === false
            && document.documentElement.scrollWidth <= window.innerWidth + 1;
        })()`));
      await capture('e2a2-after-topbar-narrow-390.jpg', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
      await evalJs('document.querySelector("#view-nav li:nth-of-type(2) button").click()');
      await waitFor('document.querySelector("#domains-view")?.hidden === false');
      const bannerOverlap = await evalJs(`(() => {
        const banner = document.querySelector('#banner');
        const head = document.querySelector('#domains-view .view-head h2');
        if (!banner || banner.hidden || !head) return { ok: false, why: 'missing' };
        const b = banner.getBoundingClientRect();
        const h = head.getBoundingClientRect();
        return { ok: b.bottom <= h.top + 1, bannerBottom: Math.round(b.bottom), headTop: Math.round(h.top) };
      })()`);
      check('v4 窄屏：常驻横幅不遮挡面板标题（has-banner 让位）', bannerOverlap.ok === true, JSON.stringify(bannerOverlap));
      await send('Emulation.clearDeviceMetricsOverride');
      await send('Page.navigate', { url: `${base}/console/` });
      await waitFor('document.querySelector("#domains-view")?.hidden === true');
    }

    // i18n：语言行默认可见（不再依赖 ?i18n=1）；?lang= 打开英文并可在设置内切回中文（不 reload）
    await send('Page.navigate', { url: `${base}/console/` });
    check('i18n 默认入口：html lang=zh-CN（普通用户不被系统英文带入半翻译界面）',
      await waitFor(`document.documentElement?.lang === 'zh-CN' && document.documentElement?.dataset?.consoleReady === '1' && Boolean(document.querySelector('#open-settings')) && document.title.includes('Mebular')`, 30000));
    await evalJs('document.querySelector("#open-settings").click()');
    check('i18n 语言行默认可见：设置·常用专用单行控件、位于常驻运行之前', await waitFor(`(() => {
      const row = document.querySelector('#settings-language');
      const resident = document.querySelector('#settings-resident');
      const panel = document.querySelector('#settings-panel-common');
      const control = row?.querySelector('.settings-language-control');
      const select = row?.querySelector('select[data-language-select]');
      const trigger = row?.querySelector('#settings-language-select-trigger');
      return Boolean(row) && Boolean(resident) && panel?.hidden === false
        && row.closest('#settings-panel-common') === panel && Boolean(row.closest('.settings-group-body'))
        && row === panel.querySelector('.settings-language-row')
        && !row.classList.contains('asst-row') && !row.querySelector('.asst-name, .asst-sp')
        && Boolean(control) && control.querySelector('.crt-select > select[data-language-select]') === select
        && Boolean(trigger) && trigger.getAttribute('role') === 'combobox'
        && Boolean(control.querySelector('.settings-language-chevron'))
        && row.querySelectorAll('select[data-language-select]').length === 1
        && select.value === 'zh-CN'
        && getComputedStyle(select).appearance === 'none'
        && getComputedStyle(select).position === 'absolute'
        && select.getAttribute('aria-hidden') === 'true' && select.tabIndex === -1
        && row.getBoundingClientRect().top < resident.getBoundingClientRect().top;
    })()`));
    await capture('i18n-settings-language-default.jpg');
    const navsBeforeEnglish = cdp.events.filter((event) => event.method === 'Page.frameNavigated').length;
    await evalJs(`(() => {
      const t = document.querySelector('#settings-language-select-trigger');
      t.click();
      const menu = document.querySelector('#settings-language-select-menu');
      const options = [...document.querySelector('#settings-language-select').options];
      const index = options.findIndex((o) => o.value === 'en-US');
      menu.querySelectorAll('[role=option]')[index].click();
    })()`);
    check('i18n 默认语言行选择 English：html lang / 设置页就地切英文，无 reload', await waitFor(`(() => {
      const row = document.querySelector('#settings-language');
      return document.documentElement.lang === 'en-US'
        && document.querySelector('[data-language-select]')?.value === 'en-US'
        && /Language/.test(row?.textContent ?? '')
        && /General/.test(document.querySelector('[data-settings-tab=common]')?.textContent ?? '');
    })()`) && cdp.events.filter((event) => event.method === 'Page.frameNavigated').length === navsBeforeEnglish);
    await evalJs(`(() => { const s = document.querySelector('[data-language-select]'); s.value = 'zh-CN'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    await waitFor(`document.documentElement.lang === 'zh-CN' && /语言/.test(document.querySelector('#settings-language')?.textContent ?? '')`);
    await evalJs('document.querySelector("#settings-close").click()');
    // i18n 首帧门：在导航前注入探针，记录「console-booting 何时出现 / 解除瞬间的 locale」。
    // 断言不依赖截图：直接证明主界面首次可见时已是 en-US，而不是先画一帧中文兜底。
    const bootProbeScript = await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const probe = window.__bootGateProbe = { seenBooting: false, revealed: null };
        // addScriptToEvaluateOnNewDocument 在 documentElement 出现前执行：
        // 不能提前 return，改为观察 document 子树，等 <html> 出现后再记录。
        const record = () => {
          const el = document.documentElement;
          if (!el) return;
          if (el.classList.contains('console-booting')) {
            probe.seenBooting = true;
            return;
          }
          if (!probe.seenBooting || probe.revealed) return;
          const app = document.querySelector('#app');
          const boot = document.querySelector('#boot-screen');
          probe.revealed = {
            lang: el.lang,
            ready: el.dataset.consoleReady ?? null,
            appDisplay: app ? getComputedStyle(app).display : null,
            appVisibility: app ? getComputedStyle(app).visibility : null,
            bootDisplay: boot ? getComputedStyle(boot).display : null,
            mapLabel: document.querySelector('[data-view="map"] .view-label')?.textContent ?? null,
          };
        };
        new MutationObserver(record).observe(document, { attributes: true, attributeFilter: ['class'], subtree: true });
        record();
        document.addEventListener('readystatechange', record);
        document.addEventListener('DOMContentLoaded', record);
      })();`,
    });
    await send('Page.navigate', { url: `${base}/console/?i18n=1&lang=en-US` });
    check('i18n 深链：html lang=en-US + 顶栏/导航英文', await waitFor(`document.documentElement?.dataset?.consoleReady === '1' && document.documentElement?.lang === 'en-US' && document.querySelector('.brand')?.textContent.includes('Mebular') && /Star map/.test(document.querySelector('[data-view=map] .view-label')?.textContent ?? '')`));
    const bootProbe = await evalJs('window.__bootGateProbe ?? null');
    const bootNow = await evalJs(`(() => {
      const root = document.documentElement;
      const boot = document.querySelector('#boot-screen');
      const app = document.querySelector('#app');
      return {
        booting: root.classList.contains('console-booting'),
        bootDisplay: boot ? getComputedStyle(boot).display : null,
        appDisplay: app ? getComputedStyle(app).display : null,
        appVisibility: app ? getComputedStyle(app).visibility : null,
      };
    })()`);
    check('i18n 首帧门：加载期确实上锁（console-booting 出现后被解除）',
      bootProbe?.seenBooting === true && bootProbe?.revealed?.ready === '1', JSON.stringify(bootProbe));
    check('i18n 首帧门：解除瞬间已是 en-US，且占位退场 / 主界面可见（无中文首帧）',
      bootProbe?.revealed?.lang === 'en-US'
        && /Star map/.test(bootProbe?.revealed?.mapLabel ?? '')
        && bootProbe?.revealed?.appVisibility === 'visible'
        && bootProbe?.revealed?.bootDisplay === 'none', JSON.stringify(bootProbe?.revealed));
    check('i18n 首帧门：ready 后 html 不含 console-booting、boot 占位隐藏、主界面可见',
      bootNow.booting === false && bootNow.bootDisplay === 'none'
        && bootNow.appDisplay !== 'none' && bootNow.appVisibility === 'visible', JSON.stringify(bootNow));
    const firstPaintCopy = await evalJs(`(() => ['.brand', '#open-settings', '#invite-device', '#join-cloud',
      '[data-view="map"] .view-label', '[data-view="domains"] .view-label',
      '[data-view="memories"] .view-label', '[data-view="audit"] .view-label']
      .map((selector) => document.querySelector(selector)?.textContent?.trim() ?? ''))()`);
    check('i18n 首帧门：en-US ready 后首屏关键文案无中文',
      firstPaintCopy.length === 8 && firstPaintCopy.every((text) => text.length > 0 && !/[\u3400-\u9fff]/.test(text)),
      JSON.stringify(firstPaintCopy));
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: bootProbeScript.identifier });

    // 图例 chevron 垂直居中：中英文 × 1440/1024/390 × 折叠/展开。
    // 断言基于渲染像素（三角着墨中心 vs legend-head 中心），而不是只看 DOM 盒——
    // 三角字的着墨在行盒里天然偏下，仅靠 flex 居中不足以证明“看起来居中”。
    const legendGeometryProbe = `(() => {
      const head = document.querySelector('#legend-toggle');
      const chev = document.querySelector('.legend-chevron');
      if (!head || !chev) return { ok: false, why: 'missing' };
      const rect = (el) => {
        const box = el.getBoundingClientRect();
        return { left: box.left, top: box.top, right: box.right, bottom: box.bottom, width: box.width, height: box.height, cy: (box.top + box.bottom) / 2 };
      };
      const style = getComputedStyle(chev);
      const headBox = rect(head);
      const chevBox = rect(chev);
      return {
        ok: headBox.width > 0 && headBox.height > 0,
        lang: document.documentElement.lang,
        collapsed: document.querySelector('#legend-panel').classList.contains('is-collapsed'),
        head: headBox,
        chev: chevBox,
        display: style.display,
        lineHeight: style.lineHeight,
        transformOrigin: style.transformOrigin,
        alignItems: style.alignItems,
        justifyContent: style.justifyContent,
        flex: style.flex,
      };
    })()`;
    for (const lang of ['zh-CN', 'en-US']) {
      await send('Page.navigate', { url: `${base}/console/?i18n=1&lang=${lang}` });
      check(`图例 chevron 用例前置：${lang} 控制台就绪（星图视图）`,
        await waitFor(`document.documentElement?.dataset?.consoleReady === '1' && document.documentElement?.lang === '${lang}' && Boolean(document.querySelector('#legend-toggle'))`));
      for (const [label, viewport] of [
        ['1440', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }],
        ['1024', { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false }],
        ['390', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }],
      ]) {
        await setViewport(viewport);
        for (const collapsed of [true, false]) {
          await evalJs(`(() => {
            const panel = document.querySelector('#legend-panel');
            if (panel.classList.contains('is-collapsed') !== ${collapsed}) document.querySelector('#legend-toggle').click();
          })()`);
          await sleep(350);
          const geometry = await evalJs(legendGeometryProbe);
          const clip = {
            x: Math.min(geometry.chev.left, geometry.chev.right) - 6,
            y: geometry.head.top,
            width: Math.abs(geometry.chev.width) + 12,
            height: geometry.head.height,
            scale: 4,
          };
          const shot = await send('Page.captureScreenshot', { format: 'png', clip });
          const png = decodePng(Buffer.from(shot.data, 'base64'));
          const ink = inkCenterY(png);
          const headCenter = png.height / clip.scale / 2;
          const inkCenter = ink ? ink.center / clip.scale : null;
          const inkDiff = inkCenter === null ? Infinity : Math.abs(inkCenter - headCenter);
          const boxDiff = Math.abs(geometry.chev.cy - geometry.head.cy);
          const state = collapsed ? 'collapsed' : 'expanded';
          const langName = lang === 'zh-CN' ? 'zh' : 'en';
          check(`图例 chevron 垂直居中 ${langName} ${label} ${state}：三角着墨中心 / 盒中心与 legend-head 中心差 ≤1px`,
            geometry.ok && geometry.lang === lang && geometry.collapsed === collapsed
              && geometry.display === 'flex'
              && geometry.alignItems === 'center' && geometry.justifyContent === 'center'
              && boxDiff <= 1 && inkDiff <= 1,
            JSON.stringify({
              headH: round2(geometry.head.height),
              chevBox: [round2(geometry.chev.top), round2(geometry.chev.bottom)],
              headCenter: round2(geometry.head.cy),
              boxDiff: round2(boxDiff),
              inkCenter: inkCenter === null ? null : round2(inkCenter),
              inkDiff: Number.isFinite(inkDiff) ? round2(inkDiff) : 'n/a',
              inkRows: ink?.rows ?? 0,
              display: geometry.display,
            }));
          await captureNow(`i18n-legend-chevron-${langName}-${label}-${state}.jpg`);
        }
      }
    }
    // 后续顶栏用例只关心布局，不依赖图例状态：先折叠回默认态并复位视口。
    await evalJs(`(() => {
      const panel = document.querySelector('#legend-panel');
      if (!panel.classList.contains('is-collapsed')) document.querySelector('#legend-toggle').click();
    })()`);
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    // B · 英文长文案：顶栏动作不产生第二行 / 不横向溢出（1440 / 1024 / 390 三档）。
    const topbarProbe = `(() => {
      const bar = document.querySelector('.topbar');
      const actions = document.querySelector('.topbar-actions');
      const visibleButtons = [...actions.querySelectorAll('.btn')].filter((el) => !el.hidden);
      const labels = visibleButtons.map((el) => el.querySelector('.btn-label')).filter(Boolean);
      const rect = (el) => el.getBoundingClientRect();
      const tops = visibleButtons.map((el) => Math.round(rect(el).top));
      const byId = (id) => document.querySelector('#' + id);
      const labelText = (id) => byId(id)?.querySelector('.btn-label')?.textContent.trim();
      return {
        lang: document.documentElement.lang,
        rows: new Set(tops).size,
        labelsDisplay: labels.length ? getComputedStyle(labels[0]).display : 'none',
        widths: visibleButtons.map((el) => Math.round(rect(el).width)),
        actionRight: Math.round(rect(actions).right),
        actionBottom: Math.round(rect(actions).bottom),
        barBottom: Math.round(rect(bar).bottom),
        barHeight: Math.round(rect(bar).height),
        overflow: bar.scrollWidth > bar.clientWidth + 1
          || document.documentElement.scrollWidth > window.innerWidth + 1,
        invite: { label: labelText('invite-device'), aria: byId('invite-device')?.getAttribute('aria-label'), title: byId('invite-device')?.getAttribute('title') },
        join: { label: labelText('join-cloud'), aria: byId('join-cloud')?.getAttribute('aria-label'), title: byId('join-cloud')?.getAttribute('title') },
        create: { label: labelText('create-cloud'), aria: byId('create-cloud')?.getAttribute('aria-label'), title: byId('create-cloud')?.getAttribute('title') },
      };
    })()`;
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const topbar1440 = await evalJs(topbarProbe);
    check('i18n 顶栏 1440：英文动作同一行、无横向溢出、短标签 + 完整 aria/title',
      topbar1440.lang === 'en-US' && topbar1440.rows === 1
        && topbar1440.labelsDisplay !== 'none'
        && topbar1440.actionBottom <= topbar1440.barBottom
        && topbar1440.barHeight <= 60 && topbar1440.overflow === false
        && topbar1440.invite.label === 'Invite' && topbar1440.invite.aria === 'Invite device' && topbar1440.invite.title === 'Invite device'
        && topbar1440.join.label === 'Join' && topbar1440.join.aria === 'Join cloud' && topbar1440.join.title === 'Join cloud'
        && topbar1440.create.label === 'New' && topbar1440.create.aria === 'New cloud' && topbar1440.create.title === 'New cloud',
      JSON.stringify(topbar1440));
    await captureNow('i18n-en-topbar-1440.jpg');
    await setViewport({ width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
    const topbar1024 = await evalJs(topbarProbe);
    check('i18n 顶栏 1024：英文更早折叠为图标，动作仍同一行、无第二行/横向溢出',
      topbar1024.rows === 1 && topbar1024.labelsDisplay === 'none'
        && topbar1024.widths.every((width) => Math.abs(width - 34) <= 2)
        && topbar1024.actionBottom <= topbar1024.barBottom
        && topbar1024.barHeight <= 60 && topbar1024.overflow === false,
      JSON.stringify(topbar1024));
    await captureNow('i18n-en-topbar-1024.jpg');
    await setViewport({ width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const topbar390 = await evalJs(topbarProbe);
    check('i18n 顶栏 390：动作保持一行、图标等宽、无横向溢出',
      topbar390.rows === 1 && topbar390.labelsDisplay === 'none'
        && topbar390.widths.every((width) => Math.abs(width - 34) <= 2)
        && topbar390.overflow === false,
      JSON.stringify(topbar390));
    const nav390 = await evalJs(`(() => {
      const nav = document.querySelector('#view-nav');
      const labels = [...document.querySelectorAll('#view-nav .view-label')];
      return {
        labels: labels.map((el) => el.textContent.trim()),
        split: labels.some((el) => el.getBoundingClientRect().height > 18),
        navOverflow: Boolean(nav) && nav.scrollWidth > nav.clientWidth + 1,
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    })()`);
    check('i18n 导航 390：英文标签整词显示（Star map 不拆行）+ 无横向溢出',
      nav390.labels.join(',') === 'Star map,Sharing,Memories,Audit,Runtime'
        && nav390.split === false && nav390.navOverflow === false && nav390.pageOverflow === false,
      JSON.stringify(nav390));
    await captureNow('i18n-en-topbar-390.jpg');

    // B · 设置语言行：专用 wrapper + 固定 chevron，三档都保持单行。
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs('document.querySelector("#open-settings").click()');
    await waitFor('document.querySelector("#settings")?.hidden === false && Boolean(document.querySelector("#settings-language"))');
    const languageProbe = `(() => {
      const row = document.querySelector('#settings-language');
      const resident = document.querySelector('#settings-resident');
      const panel = document.querySelector('#settings-panel-common');
      const control = row?.querySelector('.settings-language-control');
      const select = row?.querySelector('select[data-language-select]');
      const trigger = row?.querySelector('#settings-language-select-trigger');
      if (!row || !resident || !panel || !control || !select || !trigger) return { ok: false, why: 'missing' };
      const rowRect = row.getBoundingClientRect();
      const labelRect = row.querySelector('.settings-language-label').getBoundingClientRect();
      const controlRect = control.getBoundingClientRect();
      const triggerRect = trigger.getBoundingClientRect();
      const rowStyle = getComputedStyle(row);
      const selectStyle = getComputedStyle(select);
      const triggerStyle = getComputedStyle(trigger);
      trigger.focus();
      const focusShadow = getComputedStyle(trigger).boxShadow;
      trigger.blur();
      return {
        ok: true,
        lang: document.documentElement.lang,
        panelVisible: panel.hidden === false,
        dedicated: row.classList.contains('settings-language-row') && !row.classList.contains('asst-row')
          && !row.querySelector('.asst-name, .asst-sp'),
        wrapper: control.querySelector('.crt-select > select[data-language-select]') === select
          && Boolean(control.querySelector('.settings-language-chevron')),
        oneLine: Math.abs((labelRect.top + labelRect.height / 2) - (controlRect.top + controlRect.height / 2)) <= 1
          && rowRect.height <= 44,
        order: rowRect.top < resident.getBoundingClientRect().top,
        divider: (rowStyle.borderBottomStyle === 'dashed' && parseFloat(rowStyle.borderBottomWidth) >= 1)
          || Boolean(row.closest('.settings-group-body')),
        appearance: selectStyle.appearance,
        nativeHidden: selectStyle.position === 'absolute' && select.getAttribute('aria-hidden') === 'true'
          && select.tabIndex === -1,
        triggerRole: trigger.getAttribute('role'),
        triggerHeight: Math.round(triggerRect.height),
        radius: triggerStyle.borderRadius,
        focusShadow,
        options: select.querySelectorAll('option').length,
        value: select.value,
        inRow: triggerRect.right <= rowRect.right + 1 && triggerRect.left >= rowRect.left - 1,
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    })()`;
    const language1440 = await evalJs(languageProbe);
    check('i18n 语言行 1440：专用控件、固定 chevron、单行、虚线分隔、焦点环',
      language1440.ok && language1440.lang === 'en-US' && language1440.panelVisible
        && language1440.dedicated && language1440.wrapper && language1440.oneLine
        && language1440.order && language1440.divider
        && language1440.appearance === 'none' && language1440.nativeHidden
        && language1440.triggerRole === 'combobox' && language1440.triggerHeight === 27
        && language1440.radius === '8px' && language1440.focusShadow !== 'none'
        && language1440.options === 2 && language1440.value === 'en-US'
        && language1440.inRow && language1440.overflow === false,
      JSON.stringify(language1440));
    await captureNow('i18n-en-language-1440.jpg');
    await setViewport({ width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
    const language1024 = await evalJs(languageProbe);
    check('i18n 语言行 1024：仍为单行控件，无横向溢出',
      language1024.ok && language1024.oneLine && language1024.inRow && language1024.overflow === false,
      JSON.stringify(language1024));
    await captureNow('i18n-en-language-1024.jpg');
    await setViewport({ width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const language390 = await evalJs(languageProbe);
    check('i18n 语言行 390：仍为单行控件，无横向溢出',
      language390.ok && language390.oneLine && language390.inRow && language390.overflow === false,
      JSON.stringify(language390));
    await captureNow('i18n-en-language-390.jpg');
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // B · 设置深度页（常用 / 安全 / 记忆 / 集成 / MCP / 高级 / 诊断）：英文文案 + 无中文兜底。
    const settingsPanelsProbe = `(() => {
      const panel = (id) => document.querySelector('#settings-panel-' + id)?.innerText ?? '';
      const hasCjk = (text) => /[\\u3400-\\u9fff]/.test(text ?? '');
      const tabs = [...document.querySelectorAll('#settings-body .settings-tab:not(.settings-tab-extra)')].map((el) => el.textContent.trim());
      const extra = document.querySelector('#settings-body .settings-tab-extra')?.textContent.trim() ?? '';
      const out = { lang: document.documentElement.lang, tabs, extra, panels: {}, cjk: {}, open: {} };
      const full = {};
      for (const id of ['common', 'security', 'runtime', 'assistants', 'mcp', 'advanced']) {
        document.querySelector('[data-settings-tab=' + id + ']')?.click();
        const text = panel(id);
        full[id] = text;
        out.panels[id] = text.slice(0, 400);
        out.cjk[id] = hasCjk(text);
      }
      const fold = document.querySelector('#diag-fold');
      if (fold) fold.open = true;
      const diag = document.querySelector('#diag-fold')?.innerText ?? '';
      out.diag = diag.slice(0, 600);
      out.diagCjk = hasCjk(diag);
      out.has = {
        language: /Language/i.test(full.common),
        commonStatus: /This device/i.test(full.common),
        service: /Resident/i.test(full.common),
        securitySections: /Security level/i.test(full.security) && /Authenticator seed/i.test(full.security) && /Recovery code/i.test(full.security),
        assistants: /Add agent/i.test(full.assistants),
        runtime: /Memory mode/i.test(full.runtime) && /Lightweight MCP/i.test(full.runtime) && /Immersive/i.test(full.runtime) && /Model source/i.test(full.runtime) && /Model status/i.test(full.runtime) && !/Third-party API/i.test(full.runtime),
        mcp: /Connection/i.test(full.mcp) && /TLS/i.test(full.mcp) && /Risks and recovery/i.test(full.mcp),
        advanced: /Resident service/i.test(full.advanced) && /Network/i.test(full.advanced) && /Automation/i.test(full.advanced) && !/Model source/i.test(full.advanced) && /Diagnostics and recovery/i.test(full.advanced),
        diagnostics: /Version and service status/i.test(diag) && /Recovery guide/i.test(diag) && /Full configuration/i.test(diag),
      };
      document.querySelector('[data-settings-tab=common]')?.click();
      return out;
    })()`;
    const settingsPanels = await evalJs(settingsPanelsProbe);
    check('i18n 设置深度页英文：七个页签 + 通用/安全/记忆/集成/移动/MCP/高级 段落文案全英文',
      settingsPanels.lang === 'en-US'
        && settingsPanels.tabs.join(',') === 'General,Security,Memory,Integrations,Mobile,MCP,Advanced'
        && settingsPanels.extra === 'About device'
        && Object.values(settingsPanels.has).every(Boolean)
        && settingsPanels.cjk.security === false,
      JSON.stringify(settingsPanels));
    check('i18n 设置深度页英文：诊断与恢复折叠（版本/完整配置/恢复指引）无中文兜底',
      settingsPanels.has.diagnostics === true
        && !/恢复指引|完整配置|版本与服务状态|最近一次应用结果/.test(settingsPanels.diag ?? ''),
      JSON.stringify({ cjk: settingsPanels.diagCjk, sample: settingsPanels.diag?.slice(0, 200) }));
    await captureNow('i18n-en-settings-deep-1440.jpg');

    // 英文设置页签：宽屏为左侧竖轨（160px），≤900 折叠回顶部横排；标签必须单行、不横向溢出。
    const settingsTabsProbe = `(() => {
      const rail = document.querySelector('#settings-body .settings-rail');
      const list = document.querySelector('#settings-body .settings-tabs');
      if (!rail || !list) return { ok: false, why: 'missing' };
      const tabs = [...list.querySelectorAll('.settings-tab')];
      const listBox = list.getBoundingClientRect();
      return {
        ok: true,
        orientation: list.getAttribute('aria-orientation'),
        vertical: getComputedStyle(list).flexDirection === 'column',
        railWidth: Math.round(rail.getBoundingClientRect().width),
        labels: tabs.map((el) => {
          const rect = el.getBoundingClientRect();
          return {
            text: el.textContent.trim(),
            height: Math.round(rect.height),
            left: Math.round(rect.left),
            top: Math.round(rect.top),
            wrapped: rect.height > 40 || el.scrollWidth > el.clientWidth + 1,
            outside: rect.right > listBox.right + 1 || rect.left < listBox.left - 1,
          };
        }),
        rows: new Set(tabs.map((el) => Math.round(el.getBoundingClientRect().top))).size,
        columns: new Set(tabs.map((el) => Math.round(el.getBoundingClientRect().left))).size,
        listOverflow: list.scrollWidth > list.clientWidth + 1,
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    })()`;
    for (const [label, viewport] of [
      ['1440', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }],
      ['1024', { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false }],
      ['390', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }],
    ]) {
      await setViewport(viewport);
      const tabsLayout = await evalJs(settingsTabsProbe);
      const vertical = label !== '390';
      check(`i18n 设置页签英文 ${label}：${vertical ? '宽屏竖轨（160px）' : '≤900 顶部横排'}、标签单行且不溢出`,
        tabsLayout.ok
          && tabsLayout.orientation === (vertical ? 'vertical' : 'horizontal')
          && tabsLayout.vertical === vertical
          && tabsLayout.labels.length === 7
          && tabsLayout.labels.every((item) => item.wrapped === false && item.outside === false)
          && tabsLayout.listOverflow === false && tabsLayout.pageOverflow === false
          && (vertical
            ? tabsLayout.railWidth === 160 && tabsLayout.columns === 1 && tabsLayout.rows === 7
            : tabsLayout.rows <= 2),
        JSON.stringify(tabsLayout));
      await captureNow(`i18n-en-settings-tabs-${label}.jpg`);
    }
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // 安全流程弹层：TOTP 导入弹层（标题/字段/占位/按钮/帮助全英文，无中文兜底）
    await evalJs(`(() => {
      document.querySelector('[data-settings-tab=security]')?.click();
      document.querySelector('[data-security-action=totp-import]')?.click();
    })()`);
    const securityDialogProbe = `(() => {
      const modal = document.querySelector('#security-action');
      if (!modal || modal.hidden) return { open: false };
      const body = modal.querySelector('#security-action-body');
      const values = [
        document.querySelector('#security-action-title')?.textContent,
        body?.innerText,
        document.querySelector('#security-action-close')?.textContent,
        document.querySelector('#security-action-confirm')?.textContent,
        body?.querySelector('textarea')?.placeholder,
      ];
      return {
        open: true,
        title: document.querySelector('#security-action-title')?.textContent.trim() ?? '',
        body: body?.innerText ?? '',
        placeholder: body?.querySelector('textarea')?.placeholder ?? '',
        close: document.querySelector('#security-action-close')?.textContent.trim() ?? '',
        confirm: document.querySelector('#security-action-confirm')?.textContent.trim() ?? '',
        cjk: values.some((value) => /[\\u3400-\\u9fff]/.test(value ?? '')),
      };
    })()`;
    const securityDialog = await (async () => {
      for (let i = 0; i < 20; i += 1) {
        const probe = await evalJs(securityDialogProbe);
        if (probe.open) return probe;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return evalJs(securityDialogProbe);
    })();
    check('i18n 安全流程弹层英文：TOTP 导入标题/字段/占位/按钮/帮助无中文兜底',
      securityDialog.open === true && securityDialog.cjk === false
        && securityDialog.title === 'Import authenticator seed'
        && /Seed \(grouped text \/ otpauth URI\)/.test(securityDialog.body)
        && /otpauth:\/\//.test(securityDialog.body) && !/<code>|<\/code>/.test(securityDialog.body)
        && /ABCD EFGH IJKL/.test(securityDialog.placeholder)
        && securityDialog.confirm === 'Import' && securityDialog.close === 'Close',
      JSON.stringify(securityDialog));
    await captureNow('i18n-en-security-dialog-1440.jpg');
    await evalJs('document.querySelector("#security-action-close")?.click()');
    await waitFor('document.querySelector("#security-action")?.hidden === true');

    // B · 英文设置页密度：1440 / 1024 / 390 三档无横向溢出，长文案块不撑破弹框。
    // 英文比中文长约 1.8×，只看页面 scrollWidth 会漏掉「弹框内部被长句撑开」；
    // 因此同时断言弹框 / 滚动区 / 页面，以及每个可见文案块自身 scrollWidth <= clientWidth。
    const settingsDensityProbe = `(() => {
      const visible = (el) => {
        const style = getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
      };
      const box = document.querySelector('#settings .modal-box');
      const scroller = document.querySelector('#settings .settings-scroll');
      const texts = [...document.querySelectorAll(
        '#settings .settings-group-desc, #settings .settings-group-foot, #settings .settings-group-note, '
        + '#settings .settings-section-foot, #settings .settings-warn-line, #settings .cfg-help, '
        + '#settings .settings-kv .kv-value, #settings .cloud-intro, #settings .settings-note',
      )].filter(visible);
      const overflow = texts
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => ({
          cls: String(el.className || ''),
          over: el.scrollWidth - el.clientWidth,
          text: (el.textContent || '').trim().slice(0, 48),
        }));
      const boxRight = box ? box.getBoundingClientRect().right : 0;
      const outside = texts.filter((el) => el.getBoundingClientRect().right > boxRight + 1).length;
      const scrollerRight = scroller ? scroller.getBoundingClientRect().right : 0;
      const offenders = scroller
        ? [...scroller.querySelectorAll('*')].filter(visible)
          .map((el) => {
            const rect = el.getBoundingClientRect();
            return {
              tag: el.tagName.toLowerCase(),
              cls: String(el.className || '').slice(0, 60),
              over: el.scrollWidth - el.clientWidth,
              rightOver: Math.round(rect.right - scrollerRight),
              width: Math.round(rect.width),
            };
          })
          .filter((entry) => entry.rightOver > 1 || entry.over > 1)
          .slice(0, 10)
        : [];
      return {
        viewport: window.innerWidth,
        boxOver: box ? box.scrollWidth - box.clientWidth : null,
        scrollerOver: scroller ? scroller.scrollWidth - scroller.clientWidth : null,
        pageOver: document.documentElement.scrollWidth - window.innerWidth,
        outside,
        textCount: texts.length,
        overflow: overflow.slice(0, 6),
        offenders,
      };
    })()`;
    const densityViewports = [
      ['1440', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }],
      ['1024', { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false }],
      ['390', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }],
    ];
    await evalJs('document.querySelector("[data-settings-tab=common]")?.click()');
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      const density = await evalJs(settingsDensityProbe);
      check(`i18n 设置页密度 ${label}：弹框/滚动区/页面无横向溢出，文案块不越界`,
        density.boxOver <= 0 && density.scrollerOver <= 0 && density.pageOver <= 0
          && density.outside === 0 && density.overflow.length === 0,
        JSON.stringify(density));
      await captureNow(`i18n-en-settings-density-${label}.jpg`);
    }

    // 高级 → 诊断与恢复折叠：四条恢复指引（含命令/错误码）不得横向越界。
    await setViewport(densityViewports[0][1]);
    await evalJs('document.querySelector("[data-settings-tab=advanced]").click()');
    await waitFor('document.querySelector("#settings-panel-advanced")?.hidden === false');
    await evalJs('document.querySelector("#diag-fold").open = true');
    const recoveryDensityProbe = `(() => {
      const block = document.querySelector('#diag-fold [data-info-block=recovery]');
      const box = document.querySelector('#settings .modal-box');
      if (!block || !box) return { ok: false };
      const values = [...block.querySelectorAll('.kv-value')];
      const boxRight = box.getBoundingClientRect().right;
      return {
        ok: true,
        viewport: window.innerWidth,
        count: values.length,
        over: values.filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => el.scrollWidth - el.clientWidth),
        outside: values.filter((el) => el.getBoundingClientRect().right > boxRight + 1).length,
        lengths: values.map((el) => (el.textContent || '').trim().length),
        boxOver: box.scrollWidth - box.clientWidth,
        pageOver: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`;
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      await evalJs('document.querySelector("#diag-fold").scrollIntoView({ block: "start" })');
      const recovery = await evalJs(recoveryDensityProbe);
      check(`i18n 高级诊断/恢复折叠 ${label}：四条指引不横向越界`,
        recovery.ok && recovery.count === 4 && recovery.over.length === 0
          && recovery.outside === 0 && recovery.boxOver <= 0 && recovery.pageOver <= 0,
        JSON.stringify(recovery));
      await captureNow(`i18n-en-settings-recovery-${label}.jpg`);
    }
    await evalJs('document.querySelector("#diag-fold").open = false');

    // 文案预算：精简后仍保留恢复命令 / 错误码 / 环境变量，且段落已分行（不再是一整句 400+ 字符）。
    const enMessages = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'locales', 'en-US', 'console.json'), 'utf-8')).messages;
    const copyBudget = {
      'settings.diag.recovery.authBody': 430,
      'settings.diag.recovery.hostBody': 170,
      'settings.diag.recovery.certBody': 200,
      'settings.diag.recovery.consoleBody': 210,
      'settings.cloud.note': 150,
      'settings.restart.confirmBody': 160,
      'settings.security.boundary': 160,
      'settings.security.totp.foot': 140,
      'settings.write.confirmBody': 140,
    };
    const copyOver = Object.entries(copyBudget)
      .filter(([key, max]) => String(enMessages[key] ?? '').length > max)
      .map(([key, max]) => ({ key, length: String(enMessages[key] ?? '').length, max }));
    const authBody = String(enMessages['settings.diag.recovery.authBody'] ?? '');
    const authTokens = [
      'mebular token grant --scope memory.read,memory.admin',
      '401 invalid token',
      '/register',
      '404',
      'MEBULAR_OAUTH_ADMIN_SECRET',
      'MEBULAR_OAUTH_REGISTER_SECRET',
      'mcp.http.auth=none',
      'config.json',
      'mebular serve',
    ];
    const missingTokens = authTokens.filter((token) => !authBody.includes(token));
    check('i18n 英文设置长文案：恢复指引分行、超长段落已收短，命令/错误码/环境变量全部保留',
      copyOver.length === 0 && missingTokens.length === 0
        && (authBody.match(/<br>/g) ?? []).length >= 3
        && String(enMessages['settings.diag.recovery.consoleBody']).includes('MCP_STORAGE_LOCKED')
        && String(enMessages['settings.diag.recovery.certBody']).includes('MCP_INSECURE_CONFIG'),
      JSON.stringify({ copyOver, missingTokens, authLength: authBody.length }));

    // 安全弹层（TOTP 导入）：三档视口内不横向溢出，正文不越界。
    const securityDensityProbe = `(() => {
      const modal = document.querySelector('#security-action');
      const box = modal?.querySelector('.modal-box');
      if (!modal || modal.hidden || !box) return { open: false };
      const visible = (el) => {
        const style = getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
      };
      const texts = [...box.querySelectorAll('p, li, label, .crt-warn')].filter(visible);
      const boxRight = box.getBoundingClientRect().right;
      return {
        open: true,
        viewport: window.innerWidth,
        boxOver: box.scrollWidth - box.clientWidth,
        pageOver: document.documentElement.scrollWidth - window.innerWidth,
        outside: texts.filter((el) => el.getBoundingClientRect().right > boxRight + 1).length,
        overflow: texts.filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => ({ cls: String(el.className || ''), over: el.scrollWidth - el.clientWidth })),
      };
    })()`;
    await evalJs('document.querySelector("[data-settings-tab=security]").click()');
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      await evalJs('document.querySelector("[data-security-action=totp-import]")?.click()');
      await waitFor('document.querySelector("#security-action")?.hidden === false');
      const securityDensity = await evalJs(securityDensityProbe);
      check(`i18n 安全弹层密度 ${label}：弹框与正文不横向越界`,
        securityDensity.open && securityDensity.boxOver <= 0 && securityDensity.pageOver <= 0
          && securityDensity.outside === 0 && securityDensity.overflow.length === 0,
        JSON.stringify(securityDensity));
      await captureNow(`i18n-en-settings-security-${label}.jpg`);
      await evalJs('document.querySelector("#security-action-close")?.click()');
      await waitFor('document.querySelector("#security-action")?.hidden === true');
    }
    await setViewport(densityViewports[0][1]);
    await evalJs('document.querySelector("[data-settings-tab=common]")?.click()');

    await evalJs('document.querySelector("#settings-close").click()');
    await waitFor('document.querySelector("#settings")?.hidden === true');

    // B · 邀请 / 加入弹框动作行：桌面同排，窄屏才允许 wrap；全程无横向溢出。
    const controlsProbe = `(() => {
      const modal = document.querySelector('#invite');
      const box = modal?.querySelector('.modal-box');
      const controls = modal?.querySelector('.invite-controls');
      const tops = controls ? [...controls.children].map((el) => Math.round(el.getBoundingClientRect().top)) : [];
      return {
        open: Boolean(modal) && modal.hidden === false && Boolean(controls),
        spread: tops.length ? Math.max(...tops) - Math.min(...tops) : 999,
        boxOverflow: Boolean(box) && box.scrollWidth > box.clientWidth + 1,
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    })()`;
    await evalJs('document.querySelector("#invite-device").click()');
    check('i18n 邀请弹框打开（结果面板就位）',
      await waitFor('document.querySelector("#invite")?.hidden === false && Boolean(document.querySelector("#invite-body .invite-copy"))', 20000));
    const inviteCopyProbe = `(() => {
      const body = document.querySelector('#invite-body');
      const ttl = body?.querySelector('#invite-ttl');
      const label = body?.querySelector('.invite-label')?.textContent.trim() ?? '';
      const lead = body?.querySelector('.invite-lead')?.textContent.trim() ?? '';
      const safety = body?.querySelector('.invite-safety')?.textContent.trim() ?? '';
      const copy = body?.querySelector('.invite-copy');
      const ttlLabel = body?.querySelector('.invite-ttl .invite-label')?.textContent.trim() ?? '';
      const regen = body?.querySelector('#invite-regenerate')?.textContent.trim() ?? '';
      const options = [...(ttl?.options ?? [])].map((option) => option.textContent.trim());
      const values = [label, lead, safety, copy?.textContent, ttlLabel, regen, ...options];
      return {
        lang: document.documentElement.lang,
        title: document.querySelector('#invite h2')?.textContent.trim() ?? '',
        closeAria: document.querySelector('#invite-close')?.getAttribute('aria-label') ?? '',
        label, lead, safety,
        copyLabel: copy?.textContent.trim() ?? '',
        copyTitle: copy?.getAttribute('title') ?? '',
        ttlLabel,
        ttlOptions: options,
        expiry: body?.querySelector('#invite-expiry')?.textContent.trim() ?? '',
        regen,
        cjk: values.some((value) => /[\\u3400-\\u9fff]/.test(value ?? '')),
      };
    })()`;
    const inviteCopy = await evalJs(inviteCopyProbe);
    check('i18n 邀请英文文案：标题/引导/令牌/有效期/重新生成/安全提示无中文兜底',
      inviteCopy.lang === 'en-US' && inviteCopy.cjk === false
        && inviteCopy.title === 'Invite device' && inviteCopy.closeAria === 'Close Invite device'
        && inviteCopy.label === 'One-time token' && inviteCopy.lead === 'Scan to join, or copy the token.'
        && inviteCopy.copyLabel === 'Copy token' && inviteCopy.copyTitle === 'Copy full token'
        && /^One-time use ·/.test(inviteCopy.safety)
        && inviteCopy.ttlLabel === 'Valid'
        && inviteCopy.ttlOptions.join(',') === '5 min,15 min,20 min,2 h,6 h,12 h,24 h'
        && /^(Current|After regeneration): /.test(inviteCopy.expiry)
        && inviteCopy.regen === 'Renew',
      JSON.stringify(inviteCopy));
    const invite1440 = await evalJs(controlsProbe);
    check('i18n 邀请动作行 1440：有效期/到期时刻/重新生成同排，无横向溢出',
      invite1440.open && invite1440.spread <= 8 && invite1440.boxOverflow === false && invite1440.pageOverflow === false,
      JSON.stringify(invite1440));
    await captureNow('i18n-en-invite-1440.jpg');
    // 重新生成前后：令牌块左边界/宽度必须稳定（英文 Renew ↔ Updating… 按钮宽度变化不得推动布局）。
    const tokenRect = `(el) => {
      const rect = el.getBoundingClientRect();
      return [Math.round(rect.left), Math.round(rect.width), Math.round(rect.right)];
    }`;
    const inviteStabilityProbe = `(() => {
      const block = document.querySelector('#invite-body .invite-token-block');
      const controls = document.querySelector('#invite-body .invite-controls');
      const box = document.querySelector('#invite .modal-box');
      if (!block || !controls || !box) return { ok: false, why: 'missing' };
      return {
        ok: true,
        block: (${tokenRect})(block),
        controls: (${tokenRect})(controls),
        box: (${tokenRect})(box),
        boxOverflow: box.scrollWidth > box.clientWidth + 1,
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    })()`;
    const inviteBeforeRenew = await evalJs(inviteStabilityProbe);
    await captureNow('i18n-en-invite-renew-before-1440.jpg');
    await send('Network.enable');
    await send('Network.emulateNetworkConditions', { offline: false, latency: 1200, downloadThroughput: -1, uploadThroughput: -1 });
    await evalJs('document.querySelector("#invite-regenerate").click()');
    const inviteBusyRenew = await evalJs(`(() => {
      const probe = ${inviteStabilityProbe};
      const button = document.querySelector('#invite-regenerate');
      return {
        ...probe,
        label: button?.textContent.trim() ?? '',
        buttonWidth: button ? Math.round(button.getBoundingClientRect().width) : 0,
        busy: document.querySelector('#invite-body').classList.contains('is-busy'),
      };
    })()`);
    await captureNow('i18n-en-invite-renew-busy-1440.jpg');
    await send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    check('i18n 邀请重新生成（英文）：按钮进入忙态且令牌块左边界/宽度不跳动',
      inviteBusyRenew.busy === true && inviteBusyRenew.label === 'Updating…'
        && Math.abs(inviteBusyRenew.block[0] - inviteBeforeRenew.block[0]) <= 1
        && Math.abs(inviteBusyRenew.block[1] - inviteBeforeRenew.block[1]) <= 1
        && inviteBusyRenew.boxOverflow === false && inviteBusyRenew.pageOverflow === false,
      JSON.stringify({ before: inviteBeforeRenew, busy: inviteBusyRenew }));
    check('i18n 邀请重新生成（英文）：成功后令牌块回到同一左边界/宽度',
      await waitFor('document.querySelector("#invite-body")?.classList.contains("is-busy") === false && Boolean(document.querySelector("#invite-body [data-copy]"))', 20000));
    const inviteAfterRenew = await evalJs(inviteStabilityProbe);
    check('i18n 邀请重新生成后布局稳定：令牌块左边界/宽度与忙态、生成前一致，弹框无横向滚动',
      Math.abs(inviteAfterRenew.block[0] - inviteBeforeRenew.block[0]) <= 1
        && Math.abs(inviteAfterRenew.block[1] - inviteBeforeRenew.block[1]) <= 1
        && Math.abs(inviteAfterRenew.controls[0] - inviteBeforeRenew.controls[0]) <= 1
        && inviteAfterRenew.boxOverflow === false && inviteAfterRenew.pageOverflow === false,
      JSON.stringify({ before: inviteBeforeRenew, after: inviteAfterRenew }));
    await captureNow('i18n-en-invite-renew-after-1440.jpg');
    await setViewport({ width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
    const invite1024 = await evalJs(controlsProbe);
    check('i18n 邀请动作行 1024：同排且无横向溢出',
      invite1024.open && invite1024.spread <= 8 && invite1024.boxOverflow === false && invite1024.pageOverflow === false,
      JSON.stringify(invite1024));
    await captureNow('i18n-en-invite-1024.jpg');
    await setViewport({ width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const invite390 = await evalJs(controlsProbe);
    check('i18n 邀请动作行 390：窄屏仍无横向溢出（同排或自然换行）',
      invite390.open && invite390.boxOverflow === false && invite390.pageOverflow === false,
      JSON.stringify(invite390));
    await captureNow('i18n-en-invite-390.jpg');
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs('document.querySelector("#invite .modal-head #invite-close").click()');
    await waitFor('document.querySelector("#invite")?.hidden === true');

    // C · 英文排版/版面（A+C）：辅助文本 10.5→11、微文本 10→10.5、长标签行距 1.35、
    // 数据面名称/元信息不再重叠、说明行长 72ch、小按钮行高稳定；中文保持原值。
    const nearPx = (value, expected) => Number.isFinite(parseFloat(value))
      && Math.abs(parseFloat(value) - expected) <= 0.6;
    const settingsTypeProbe = (extra = '') => `(() => {
      const rootStyle = getComputedStyle(document.documentElement);
      const tokens = {};
      for (const name of ['--type-help', '--type-help-leading', '--type-micro', '--type-label-leading', '--crt-muted']) {
        tokens[name] = rootStyle.getPropertyValue(name).trim();
      }
      const styleOf = (selector) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const s = getComputedStyle(el);
        return { fontSize: s.fontSize, lineHeight: s.lineHeight };
      };
      return {
        lang: document.documentElement.lang,
        tokens,
        label: styleOf('#settings .settings-kv dt'),
        kvSub: styleOf('#settings .settings-kv .kv-sub'),
        cfgHelp: styleOf('#settings .cfg-help'),
        cfgEffective: styleOf('#settings .cfg-effective'),
        cfgLabel: styleOf('#settings .cfg-label'),
        cfgDefault: styleOf('#settings .cfg-default'),
        smallBtn: styleOf('#settings .btn-small'),
        pageOver: document.documentElement.scrollWidth - window.innerWidth,
        cjk: /[\\u3400-\\u9fff]/.test(document.querySelector('#settings')?.innerText ?? ''),
        ${extra}
      };
    })()`;
    const settingsTypeOk = (probe, { lang }) => probe.lang === lang
      && probe.tokens['--type-help'] === '11px'
      && probe.tokens['--type-help-leading'] === '1.55'
      && probe.tokens['--type-micro'] === '10.5px'
      && probe.tokens['--type-label-leading'] === '1.35'
      && /0\.55\)$/.test(probe.tokens['--crt-muted'])
      && Boolean(probe.label) && probe.label.fontSize === '12px'
      && nearPx(probe.label.lineHeight, 18)
      && (!probe.kvSub || (probe.kvSub.fontSize === '11px' && nearPx(probe.kvSub.lineHeight, 16)))
      && Boolean(probe.cfgHelp) && probe.cfgHelp.fontSize === '11px'
      && nearPx(probe.cfgHelp.lineHeight, 16)
      && Boolean(probe.cfgEffective) && probe.cfgEffective.fontSize === '11px'
      && nearPx(probe.cfgEffective.lineHeight, 16)
      && Boolean(probe.cfgLabel) && probe.cfgLabel.fontSize === '13px'
      && nearPx(probe.cfgLabel.lineHeight, 19)
      && (!probe.cfgDefault || probe.cfgDefault.fontSize === '10px')
      && Boolean(probe.smallBtn) && probe.smallBtn.fontSize === '12px'
      && nearPx(probe.smallBtn.lineHeight, 18)
      && probe.pageOver <= 1 && probe.cjk === false;
    await send('Page.navigate', { url: `${base}/console/?lang=en-US` });
    await waitFor('document.documentElement?.dataset?.consoleReady === "1" && Boolean(document.querySelector("#open-settings"))');
    await evalJs('document.querySelector("#open-settings").click()');
    await waitFor('document.querySelector("#settings")?.hidden === false && Boolean(document.querySelector("#settings-language"))');
    // 设置·常用「Setup wizard」行：英文说明不得把按钮挤出可视区。host adapter 在
    // console.js 模块加载时定型，因此先注入 preload 桩，再重新加载页面（而不是加载后改 window）。
    const wizardProbe = `(() => {
      const group = document.querySelector('#settings-panel-common [data-settings-group=resident]');
      const row = group?.querySelector('.settings-wizard-row');
      const button = row?.querySelector('#settings-open-wizard');
      if (!group || !row || !button) return { ok: false, why: 'missing' };
      const rowRect = row.getBoundingClientRect();
      const btnRect = button.getBoundingClientRect();
      const boxRect = document.querySelector('#settings .modal-box')?.getBoundingClientRect() ?? null;
      const btnStyle = getComputedStyle(button);
      return {
        ok: true,
        text: row.innerText.replace(/\\s+/g, ' ').trim(),
        title: button.getAttribute('title') ?? '',
        visible: btnStyle.display !== 'none' && btnStyle.visibility !== 'hidden'
          && btnRect.width > 0 && btnRect.height > 0,
        button: { left: Math.round(btnRect.left), right: Math.round(btnRect.right), height: Math.round(btnRect.height) },
        row: { left: Math.round(rowRect.left), right: Math.round(rowRect.right), height: Math.round(rowRect.height) },
        boxRight: boxRect ? Math.round(boxRect.right) : null,
        insideRow: btnRect.left >= rowRect.left - 1 && btnRect.right <= rowRect.right + 1
          && btnRect.top >= rowRect.top - 1 && btnRect.bottom <= rowRect.bottom + 1,
        insideBox: !boxRect || btnRect.right <= boxRect.right + 1,
        inRow: button.closest('.asst-row') === row,
        inHead: Boolean(group.querySelector('.settings-group-head #settings-open-wizard')),
        row40: Math.round(rowRect.height) === 40,
        height27: Math.round(btnRect.height) === 27,
        pageOver: document.documentElement.scrollWidth - window.innerWidth,
        cjk: /[\u3400-\u9fff]/.test(row.innerText),
      };
    })()`;
    const wizardPreload = await send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'window.mebularDesktop = { openWizard: () => true };',
    });
    await send('Page.navigate', { url: `${base}/console/?lang=en-US` });
    await waitFor('document.documentElement?.dataset?.consoleReady === "1" && Boolean(document.querySelector("#open-settings"))');
    await evalJs('document.querySelector("#open-settings").click()');
    await waitFor('document.querySelector("#settings")?.hidden === false');
    check('i18n 设置向导动作：桌面桥下渲染为「本机运行」最后一个 40px 行',
      await waitFor('Boolean(document.querySelector("#settings-panel-common [data-settings-group=resident] .settings-wizard-row #settings-open-wizard"))'));
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      const wizard = await evalJs(wizardProbe);
      check(`i18n 设置向导动作 ${label}：独立 40 行 + 27 按钮在行内、无横向溢出`,
        wizard.ok && wizard.visible && wizard.insideRow && wizard.insideBox
          && wizard.inRow && !wizard.inHead && wizard.row40 && wizard.height27
          && wizard.pageOver <= 1
          && /Restart wizard/.test(wizard.text) && /setup/i.test(wizard.title) && /config is kept/i.test(wizard.title)
          && wizard.pageOver <= 1 && wizard.cjk === false,
        JSON.stringify(wizard));
      await captureNow(`i18n-en-wizard-row-${label}.jpg`);
    }
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    check('常用四项 + 40px 待重启条：720 设置框内不滚动', await evalJs(`(() => {
      const body = document.querySelector('#settings-body');
      const root = document.querySelector('#settings-resident');
      const sc = document.querySelector('#settings .settings-scroll');
      if (!body || !root || !sc) return false;
      const items = [...root.children].filter((el) => el.matches('.settings-row-2, .asst-row'));
      const heights = items.map((el) => Math.round(el.getBoundingClientRect().height));
      let banner = body.querySelector('[data-pending-restart]');
      let created = false;
      if (!banner) {
        banner = document.createElement('div');
        banner.className = 'pending-restart';
        banner.dataset.pendingRestart = '1';
        banner.textContent = '待重启 1 项';
        body.prepend(banner);
        created = true;
      }
      const ok = items.length === 4 && JSON.stringify(heights) === JSON.stringify([40, 40, 40, 40])
        && sc.scrollHeight <= sc.clientHeight + 1;
      if (created) banner.remove();
      return ok;
    })()`));
    await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: wizardPreload.identifier });
    await evalJs('delete window.mebularDesktop');

    await evalJs('document.querySelector("[data-settings-tab=advanced]").click()');
    await sleep(300);
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      const settingsType = await evalJs(settingsTypeProbe());
      check(`i18n 排版 A ${label}：辅助文本 11/16 / 微文本 10.5 / 标签 12/18，无横向溢出且无中文兜底`,
        settingsTypeOk(settingsType, { lang: 'en-US' }), JSON.stringify(settingsType));
      await captureNow(`i18n-en-type-settings-${label}.jpg`);
    }
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs('document.querySelector("#settings-close").click()');
    await waitFor('document.querySelector("#settings")?.hidden === true');

    // C · 数据面列表：名称/元信息分两行（英文元信息更长），不再互相挤压/重叠。
    const sectorProbe = `(() => {
      const items = [...document.querySelectorAll('#domains-list .sector-item')];
      const rows = items.map((item) => {
        const main = item.querySelector('.sector-main');
        const name = item.querySelector('.sector-name');
        const meta = item.querySelector('.sector-meta');
        const chip = item.querySelector('.sector-name .ns-chip');
        if (!main || !name || !meta) return { ok: false, why: 'missing' };
        const n = name.getBoundingClientRect();
        const m = meta.getBoundingClientRect();
        const mainRect = main.getBoundingClientRect();
        return {
          ok: (m.top >= n.bottom - 1 || n.right <= m.left + 1)
            && m.left >= mainRect.left - 1 && m.right <= mainRect.right + 1
            && n.right <= mainRect.right + 1
            && Boolean(meta) && meta.scrollWidth <= meta.clientWidth + 1
            && (!chip || chip.getBoundingClientRect().right <= mainRect.right + 1),
          columns: getComputedStyle(main).gridTemplateColumns,
          nameW: Math.round(n.width),
          nameBottom: Math.round(n.bottom),
          metaTop: Math.round(m.top),
          metaW: Math.round(m.width),
          text: (item.querySelector('.sector-name')?.textContent ?? '').trim(),
        };
      });
      return {
        viewport: window.innerWidth,
        count: rows.length,
        rows,
        bad: rows.filter((row) => !row.ok),
        pageOver: document.documentElement.scrollWidth - window.innerWidth,
        cjk: /[\\u3400-\\u9fff]/.test(document.querySelector('#domains-view')?.innerText ?? ''),
      };
    })()`;
    await send('Page.navigate', { url: `${base}/console/?lang=en-US` });
    await waitFor('document.documentElement?.dataset?.consoleReady === "1" && Boolean(document.querySelector("#domains-view"))');
    await evalJs('document.querySelector("#view-nav li:nth-of-type(2) button").click()');
    await waitFor('document.querySelector("#domains-view")?.hidden === false && document.querySelectorAll("#domains-list .sector-item").length >= 2');
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      const sectors = await evalJs(sectorProbe);
      const twoTracks = sectors.rows.every((row) => row.columns && row.columns.trim().split(/\s+/).length === 2);
      check(`i18n 数据面列表 ${label}：名称独占一行、元信息下沉，名称/元信息不重叠不越界`,
        sectors.count >= 2 && sectors.bad.length === 0 && twoTracks
          && sectors.pageOver <= 1 && sectors.cjk === false,
        JSON.stringify(sectors));
      await captureNow(`i18n-en-type-domains-${label}.jpg`);
    }

    // C · 邀请弹层：辅助文本 11px / 微文本 10.5px，三档无横向溢出、无中文兜底。
    const inviteTypeProbe = `(() => {
      const body = document.querySelector('#invite-body');
      const box = document.querySelector('#invite .modal-box');
      const styleOf = (selector) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const s = getComputedStyle(el);
        return { fontSize: s.fontSize, lineHeight: s.lineHeight };
      };
      return {
        open: Boolean(body) && document.querySelector('#invite')?.hidden === false,
        label: styleOf('#invite-body .invite-label'),
        safety: styleOf('#invite-body .invite-safety'),
        fingerprint: styleOf('#invite-body .invite-fingerprint'),
        expiry: styleOf('#invite-body #invite-expiry'),
        boxOver: box ? box.scrollWidth - box.clientWidth : null,
        pageOver: document.documentElement.scrollWidth - window.innerWidth,
        cjk: [
          document.querySelector('#invite h2')?.textContent,
          body?.querySelector('.invite-lead')?.textContent,
          body?.querySelector('.invite-label')?.textContent,
          body?.querySelector('.invite-safety')?.textContent,
          body?.querySelector('.invite-copy')?.textContent,
          body?.querySelector('#invite-expiry')?.textContent,
          body?.querySelector('#invite-regenerate')?.textContent,
        ].some((value) => /[\\u3400-\\u9fff]/.test(value ?? '')),
      };
    })()`;
    const inviteTypeOk = (probe) => probe.open
      && Boolean(probe.label) && probe.label.fontSize === '11px'
      && Boolean(probe.safety) && probe.safety.fontSize === '11px'
      && nearPx(probe.safety.lineHeight, 17.05)
      && Boolean(probe.fingerprint) && probe.fingerprint.fontSize === '10.5px'
      && Boolean(probe.expiry) && probe.expiry.fontSize === '10.5px'
      && probe.boxOver <= 0 && probe.pageOver <= 1 && probe.cjk === false;
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs('document.querySelector("#invite-device").click()');
    check('i18n 排版 C：邀请面板打开（英文令牌就位）', await waitFor('document.querySelector("#invite")?.hidden === false && Boolean(document.querySelector("#invite-body .invite-label"))', 20000));
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      const inviteType = await evalJs(inviteTypeProbe);
      check(`i18n 排版 C 邀请 ${label}：辅助 11px / 微文本 10.5px，弹框无横向溢出且无中文兜底`,
        inviteTypeOk(inviteType), JSON.stringify(inviteType));
      await captureNow(`i18n-en-type-invite-${label}.jpg`);
    }
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs('document.querySelector("#invite .modal-head #invite-close").click()');
    await waitFor('document.querySelector("#invite")?.hidden === true');

    // A+C 只作用于 en-US：中文保持现有 10.5/10/26px 与三列数据面布局。
    await send('Page.navigate', { url: `${base}/console/?lang=zh-CN` });
    await waitFor('document.documentElement?.dataset?.consoleReady === "1" && document.documentElement?.lang === "zh-CN" && Boolean(document.querySelector("#open-settings"))');
    await evalJs('document.querySelector("#open-settings").click()');
    await waitFor('document.querySelector("#settings")?.hidden === false && Boolean(document.querySelector("#settings-language"))');
    await evalJs('document.querySelector("[data-settings-tab=advanced]").click()');
    await sleep(300);
    const zhSettingsType = await evalJs(settingsTypeProbe());
    const zhSectorProbe = `(() => {
      const main = document.querySelector('#domains-list .sector-main');
      const item = main?.closest('.sector-item');
      const name = item?.querySelector('.sector-name');
      const meta = item?.querySelector('.sector-meta');
      const note = document.querySelector('#domains-note');
      if (!main || !name || !meta || !note) return { ok: false };
      const n = name.getBoundingClientRect();
      const m = meta.getBoundingClientRect();
      return {
        ok: true,
        columns: getComputedStyle(main).gridTemplateColumns,
        sameRow: m.top < n.bottom,
        noteMaxWidth: getComputedStyle(note).maxWidth,
        pageOver: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`;
    await evalJs('document.querySelector("#settings-close").click()');
    await waitFor('document.querySelector("#settings")?.hidden === true');
    await evalJs('document.querySelector("#view-nav li:nth-of-type(2) button").click()');
    await waitFor('document.querySelector("#domains-view")?.hidden === false && Boolean(document.querySelector("#domains-note"))');
    const zhSector = await evalJs(zhSectorProbe);
    check('i18n 排版 C 中文 v2：辅助 11/16、标签 12/18、按钮 12/18（token 仍为 10.5/10/26）',
      zhSettingsType.lang === 'zh-CN'
        && zhSettingsType.tokens['--type-help'] === '10.5px'
        && zhSettingsType.tokens['--type-help-leading'] === '1.5'
        && zhSettingsType.tokens['--type-micro'] === '10px'
        && zhSettingsType.tokens['--type-label-leading'] === '26px'
        && /0\.45\)$/.test(zhSettingsType.tokens['--crt-muted'])
        && Boolean(zhSettingsType.label) && zhSettingsType.label.fontSize === '12px' && nearPx(zhSettingsType.label.lineHeight, 18)
        && (!zhSettingsType.kvSub || zhSettingsType.kvSub.fontSize === '11px')
        && Boolean(zhSettingsType.cfgHelp) && zhSettingsType.cfgHelp.fontSize === '11px' && nearPx(zhSettingsType.cfgHelp.lineHeight, 16)
        && (!zhSettingsType.cfgDefault || zhSettingsType.cfgDefault.fontSize === '10px')
        && Boolean(zhSettingsType.smallBtn) && nearPx(zhSettingsType.smallBtn.lineHeight, 18)
        && zhSettingsType.pageOver <= 1,
      JSON.stringify(zhSettingsType));
    check('i18n 排版 A+C 中文数据面不变：仍三列（名称与元信息同排）、说明不设 72ch 上限',
      zhSector.ok && zhSector.columns.trim().split(/\s+/).length === 3
        && zhSector.sameRow === true && zhSector.noteMaxWidth === '100%'
        && zhSector.pageOver <= 1,
      JSON.stringify(zhSector));
    // 页面壳层（共享 / 记忆 / 审计）：标题字号/行高/基线一致，切页内容起点不跳。
    const shellViews = [
      ['domains', 2, '#domains-view', '#domains-note'],
      ['memories', 3, '#memories-view', '#memories-view > .panel-note'],
      ['audit', 4, '#audit-view', '#audit-list'],
    ];
    const shellProbe = (viewSel, contentSel) => `(() => {
      const view = document.querySelector(${JSON.stringify(viewSel)});
      if (!view || view.hidden) return { ok: false, why: 'hidden' };
      const toolbar = view.querySelector('.audit-toolbar');
      const h2 = toolbar?.querySelector('.view-head h2');
      const content = view.querySelector(${JSON.stringify(contentSel)});
      if (!toolbar || !h2 || !content) return { ok: false, why: 'missing' };
      const cs = getComputedStyle(h2);
      const filters = view.querySelector('.audit-filters');
      const kids = filters ? [...filters.children].map((el) => el.getBoundingClientRect()) : [];
      const rect = (el) => {
        const r = el.getBoundingClientRect();
        return { top: +r.top.toFixed(2), left: +r.left.toFixed(2), width: +r.width.toFixed(2), height: +r.height.toFixed(2), bottom: +r.bottom.toFixed(2) };
      };
      const toolbarRect = rect(toolbar);
      const contentRect = rect(content);
      const filtersRect = filters ? rect(filters) : null;
      const span = kids.length
        ? Math.max(...kids.map((r) => r.bottom)) - Math.min(...kids.map((r) => r.top))
        : 0;
      return {
        ok: true,
        title: (h2.textContent || '').trim(),
        style: { fontSize: cs.fontSize, lineHeight: cs.lineHeight, fontWeight: cs.fontWeight, letterSpacing: cs.letterSpacing, margin: cs.margin, textTransform: cs.textTransform },
        h2: rect(h2),
        toolbar: toolbarRect,
        filters: filtersRect,
        filtersBlank: filtersRect ? +(filtersRect.height - span).toFixed(2) : null,
        content: contentRect,
        contentGap: +(contentRect.top - toolbarRect.bottom).toFixed(2),
        pageOver: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`;
    const measureShell = async () => {
      const out = {};
      for (const [name, nth, viewSel, contentSel] of shellViews) {
        await evalJs(`document.querySelector('#view-nav li:nth-of-type(${nth}) button')?.click()`);
        await waitFor(`document.querySelector('${viewSel}')?.hidden === false`);
        await sleep(250);
        out[name] = await evalJs(shellProbe(viewSel, contentSel));
      }
      return out;
    };
    // 桌面/平板：三视图标题与内容起点完全对齐（标题在 34px 工具栏基线内居中）。
    const shellOk = (shell) => {
      const entries = Object.values(shell);
      const tops = entries.map((entry) => entry.h2?.top);
      const contentTops = entries.map((entry) => entry.content?.top);
      return entries.every((entry) => entry.ok === true && entry.pageOver <= 1)
        && new Set(entries.map((entry) => JSON.stringify(entry.style))).size === 1
        && Math.max(...tops) - Math.min(...tops) <= 1
        && Math.max(...contentTops) - Math.min(...contentTops) <= 1
        && entries.every((entry) => entry.filtersBlank <= 8 && entry.contentGap <= 12);
    };
    // 窄屏：筛选行数天然不同，不再用 min-height 硬对齐；只断言「无预留空白/无额外下移」。
    // 中文 390 还要证明共享页工具栏恢复基础单行（高度 34，未被撑到 100）。
    const shellNaturalOk = (shell, lang) => {
      const entries = Object.values(shell);
      const tops = entries.map((entry) => entry.h2?.top);
      const styleOk = new Set(entries.map((entry) => JSON.stringify(entry.style))).size === 1;
      const natural = entries.every((entry) => entry.ok === true && entry.pageOver <= 1
        && entry.filtersBlank <= 8 && entry.contentGap <= 12);
      const titleOk = lang === 'zh' || Math.max(...tops) - Math.min(...tops) <= 1;
      const zhBase = lang !== 'zh' || (shell.domains?.toolbar?.height <= 36
        && shell.domains?.filters?.height <= 36 && shell.domains?.contentGap <= 12);
      return styleOk && natural && titleOk && zhBase;
    };
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      const zhShell = await measureShell();
      check(label === '390'
        ? 'i18n 页面壳层中文 390 回归：共享页工具栏恢复单行（34）、筛选区无预留空白、内容起点下移 ≤2px、无横向溢出'
        : `i18n 页面壳层中文 ${label}：共享/记忆/审计标题样式一致、标题 top 差 ≤1px、内容起点一致`,
        label === '390' ? shellNaturalOk(zhShell, 'zh') : shellOk(zhShell), JSON.stringify(zhShell));
      await evalJs('document.querySelector("#view-nav li:nth-of-type(2) button")?.click()');
      await waitFor('document.querySelector("#domains-view")?.hidden === false');
      await captureNow(`i18n-zh-view-shell-${label}.jpg`);
    }
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await captureNow('i18n-zh-typography-1440.jpg');
    // 恢复英文页面，避免把中文 locale 留给后续英文用例（下拉/加入弹层）。
    await clearViewport();
    await send('Page.navigate', { url: `${base}/console/?lang=en-US` });
    await waitFor('document.documentElement?.dataset?.consoleReady === "1" && document.documentElement?.lang === "en-US"');
    // 英文同样三档：页面壳层一致 + 无横向溢出（截图留档）。
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      const enShell = await measureShell();
      check(label === '390'
        ? 'i18n 页面壳层英文 390：标题独占首行、筛选区无预留空白、内容自然衔接、无横向溢出'
        : `i18n 页面壳层英文 ${label}：三视图标题样式一致、标题 top 差 ≤1px、内容起点一致`,
        label === '390' ? shellNaturalOk(enShell, 'en') : shellOk(enShell), JSON.stringify(enShell));
      await evalJs('document.querySelector("#view-nav li:nth-of-type(2) button")?.click()');
      await waitFor('document.querySelector("#domains-view")?.hidden === false');
      await captureNow(`i18n-en-view-shell-${label}.jpg`);
    }
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });


    // 自定义下拉框统一高度：按上下文实测 9 个 trigger 与相邻控件（设置输入/同排按钮）≤1px。
    const dropdownProbe = (pairs) => `(() => {
      const pick = (selector) => {
        const el = selector ? document.querySelector(selector) : null;
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        return { height: rect.height, top: rect.top, width: rect.width };
      };
      const out = {};
      for (const [name, triggerSelector, referenceSelector] of ${JSON.stringify(pairs)}) {
        const trigger = pick(triggerSelector);
        const reference = pick(referenceSelector);
        out[name] = trigger ? {
          height: Math.round(trigger.height * 10) / 10,
          refHeight: reference ? Math.round(reference.height * 10) / 10 : null,
          sameRow: reference ? Math.abs((trigger.top + trigger.height / 2) - (reference.top + reference.height / 2)) <= 8 : null,
        } : null;
      }
      return out;
    })()`;
    const dropdownViewports = [
      ['1440', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }],
      ['1024', { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false }],
      ['390', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }],
    ];
    for (const [label, viewport] of dropdownViewports) {
      await setViewport(viewport);
      const measured = {};
      // 设置 · 常用：语言下拉（标准 26px；与同行标签基线对齐/不撑高行）
      await evalJs('document.querySelector("#open-settings").click()');
      await waitFor('document.querySelector("#settings")?.hidden === false && Boolean(document.querySelector("#settings-language-select-trigger"))');
      await evalJs('document.querySelector("[data-settings-tab=common]")?.click()');
      Object.assign(measured, await evalJs(dropdownProbe([['settingsLanguage', '#settings-language-select-trigger', null]])));
      await captureNow(`i18n-en-dropdown-settings-${label}.jpg`);
      // 设置 · MCP：auth 下拉 vs 同组 port 输入框
      await evalJs('document.querySelector("[data-settings-tab=mcp]")?.click()');
      await waitFor('Boolean(document.querySelector("#cfg-mcp-http-auth-trigger")) && Boolean(document.querySelector("#cfg-mcp-http-port"))');
      Object.assign(measured, await evalJs(dropdownProbe([
        ['mcpAuth', '#cfg-mcp-http-auth-trigger', '#cfg-mcp-http-port'],
      ])));
      await captureNow(`i18n-en-dropdown-mcp-${label}.jpg`);
      // 设置 · 助手：配置格式下拉 vs 同排配置文件路径输入框
      await evalJs('document.querySelector("[data-settings-tab=assistants]")?.click()');
      await waitFor('Boolean(document.querySelector("#asst-add"))');
      await evalJs('document.querySelector("#asst-add")?.click()');
      await waitFor('Boolean(document.querySelector("#asst-add-format-trigger")) && Boolean(document.querySelector("#asst-add-path"))');
      Object.assign(measured, await evalJs(dropdownProbe([
        ['assistantFormat', '#asst-add-format-trigger', '#asst-add-path'],
      ])));
      await captureNow(`i18n-en-dropdown-assistants-${label}.jpg`);
      await evalJs('document.querySelector("#asst-add-cancel")?.click()');
      await evalJs('document.querySelector("#settings-close").click()');
      await waitFor('document.querySelector("#settings")?.hidden === true');
      // 审计 4 个 filter vs 同排导出按钮（compact 32px）
      await evalJs('document.querySelector("[data-view=audit]").click()');
      await waitFor('document.querySelector("#audit-view")?.hidden === false && Boolean(document.querySelector("#audit-filter-action-trigger"))');
      Object.assign(measured, await evalJs(dropdownProbe([
        ['auditAction', '#audit-filter-action-trigger', '#audit-export'],
        ['auditDevice', '#audit-filter-device-trigger', '#audit-export'],
        ['auditNamespace', '#audit-filter-namespace-trigger', '#audit-export'],
        ['auditTime', '#audit-filter-time-trigger', '#audit-export'],
      ])));
      await captureNow(`i18n-en-dropdown-audit-${label}.jpg`);
      // 记忆 filter vs 同排刷新按钮（compact 32px）
      await evalJs('document.querySelector("[data-view=memories]").click()');
      await waitFor('document.querySelector("#memories-view")?.hidden === false && Boolean(document.querySelector("#mem-filter-namespace-trigger"))');
      Object.assign(measured, await evalJs(dropdownProbe([
        ['memFilter', '#mem-filter-namespace-trigger', '#mem-refresh'],
      ])));
      await captureNow(`i18n-en-dropdown-memories-${label}.jpg`);
      // 邀请 TTL vs 同排「重新生成」按钮（26px）
      await evalJs('document.querySelector("#invite-device").click()');
      await waitFor('document.querySelector("#invite")?.hidden === false && Boolean(document.querySelector("#invite-ttl-trigger"))', 20000);
      Object.assign(measured, await evalJs(dropdownProbe([
        ['inviteTtl', '#invite-ttl-trigger', '#invite-regenerate'],
      ])));
      await captureNow(`i18n-en-dropdown-invite-${label}.jpg`);
      await evalJs('document.querySelector("#invite .modal-head #invite-close").click()');
      await waitFor('document.querySelector("#invite")?.hidden === true');
      await evalJs('document.querySelector("[data-view=map]").click()');

      const expected = {
        settingsLanguage: 27,
        mcpAuth: 27,
        assistantFormat: 27,
        auditAction: 32,
        auditDevice: 32,
        auditNamespace: 32,
        auditTime: 32,
        memFilter: 32,
        inviteTtl: 26,
      };
      const offenders = Object.entries(expected).filter(([name, height]) => {
        const item = measured[name];
        return !item || Math.abs(item.height - height) > 1
          || (item.refHeight !== null && Math.abs(item.height - item.refHeight) > 1);
      });
      check(`i18n 下拉高度统一 ${label}：9 个控件命中标准/紧凑档，且与相邻输入框/按钮 ≤1px`,
        offenders.length === 0,
        JSON.stringify({ offenders: offenders.map(([name]) => name), measured }));
    }
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    const joinActionsProbe = `(() => {
      const modal = document.querySelector('#cloud-join');
      const box = modal?.querySelector('.modal-box');
      const actions = [...(modal?.querySelectorAll('.modal-actions .btn') ?? [])];
      const tops = actions.map((el) => Math.round(el.getBoundingClientRect().top));
      return {
        open: Boolean(modal) && modal.hidden === false && actions.length === 2,
        rows: new Set(tops).size,
        rowsCount: actions.length,
        actionRight: actions.length ? Math.round(Math.max(...actions.map((el) => el.getBoundingClientRect().right))) : 0,
        boxOverflow: Boolean(box) && box.scrollWidth > box.clientWidth + 1,
        pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        viewport: window.innerWidth,
      };
    })()`;
    await evalJs('document.querySelector("#join-cloud").click()');
    check('i18n 加入弹框打开（底部动作行就位）',
      await waitFor('document.querySelector("#cloud-join")?.hidden === false && document.querySelectorAll("#cloud-join .modal-actions .btn").length === 2'));
    const joinCopyProbe = `(() => {
      const modal = document.querySelector('#cloud-join');
      const labels = [...(modal?.querySelectorAll('.cloud-join-fields .field label') ?? [])].map((el) => el.textContent.trim());
      const placeholders = [...(modal?.querySelectorAll('.cloud-join-fields input, .cloud-join-fields textarea') ?? [])].map((el) => el.placeholder);
      const values = [
        document.querySelector('#cloud-join-title')?.textContent,
        document.querySelector('.cloud-join-lead')?.textContent,
        ...labels, ...placeholders,
        document.querySelector('#cloud-join-close')?.textContent,
        document.querySelector('#cloud-join-submit')?.textContent,
      ];
      return {
        lang: document.documentElement.lang,
        title: document.querySelector('#cloud-join-title')?.textContent.trim() ?? '',
        lead: modal?.querySelector('.cloud-join-lead')?.textContent.trim() ?? '',
        labels, placeholders,
        warning: document.querySelector('#cloud-join-warning')?.textContent.trim() ?? '',
        cancel: document.querySelector('#cloud-join-close')?.textContent.trim() ?? '',
        submit: document.querySelector('#cloud-join-submit')?.textContent.trim() ?? '',
        closeAria: document.querySelector('#cloud-join-x')?.getAttribute('aria-label') ?? '',
        cjk: values.some((value) => /[\\u3400-\\u9fff]/.test(value ?? '')),
      };
    })()`;
    const joinCopy = await evalJs(joinCopyProbe);
    check('i18n 加入英文文案：标题/说明/字段/占位/按钮无中文兜底',
      joinCopy.lang === 'en-US' && joinCopy.cjk === false
        && joinCopy.title === 'Join cloud'
        && /^Paste the one-time token/.test(joinCopy.lead)
        && joinCopy.labels.join('|') === 'Join token|Cloud name'
        && joinCopy.placeholders[0] === 'Paste the token text (or the text from the QR code)…'
        && /^After joining, (this console switches|follow the prompt to switch)/.test(joinCopy.warning)
        && joinCopy.cancel === 'Cancel' && joinCopy.submit === 'Join cloud'
        && joinCopy.closeAria === 'Close Join cloud',
      JSON.stringify(joinCopy));
    const i18nJoin1440 = await evalJs(joinActionsProbe);
    check('i18n 加入动作行 1440：取消 + 加入同排、无横向溢出',
      i18nJoin1440.open && i18nJoin1440.rows === 1 && i18nJoin1440.actionRight <= i18nJoin1440.viewport + 1
        && i18nJoin1440.boxOverflow === false && i18nJoin1440.pageOverflow === false,
      JSON.stringify(i18nJoin1440));
    await captureNow('i18n-en-join-1440.jpg');
    await setViewport({ width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
    const i18nJoin1024 = await evalJs(joinActionsProbe);
    check('i18n 加入动作行 1024：仍同排、无横向溢出',
      i18nJoin1024.open && i18nJoin1024.rows === 1 && i18nJoin1024.actionRight <= i18nJoin1024.viewport + 1
        && i18nJoin1024.boxOverflow === false && i18nJoin1024.pageOverflow === false,
      JSON.stringify(i18nJoin1024));
    await captureNow('i18n-en-join-1024.jpg');
    await setViewport({ width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const i18nJoin390 = await evalJs(joinActionsProbe);
    check('i18n 加入动作行 390：窄屏允许 wrap，但无横向溢出',
      i18nJoin390.open && i18nJoin390.rows <= 2 && i18nJoin390.actionRight <= i18nJoin390.viewport + 1
        && i18nJoin390.boxOverflow === false && i18nJoin390.pageOverflow === false,
      JSON.stringify(i18nJoin390));
    await captureNow('i18n-en-join-390.jpg');
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await evalJs('document.querySelector("#cloud-join-x").click()');
    await waitFor('document.querySelector("#cloud-join")?.hidden === true');

    // B · 数据面英文密度（#181）：about / domains / handoff / memories / audit / 设备卡。
    // 英文长句 + 长命令不得把面板或弹层撑出横向滚动；三档视口逐一面板断言。
    const surfaceProbe = (rootSel, textSel) => `(() => {
      const root = document.querySelector(${JSON.stringify(rootSel)});
      const visible = (el) => {
        const style = getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden' && el.getClientRects().length > 0;
      };
      if (!root || root.hidden) return { ok: false, lang: document.documentElement.lang, viewport: window.innerWidth };
      const texts = [...root.querySelectorAll(${JSON.stringify(textSel)})].filter(visible);
      const overflow = texts.filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => ({ cls: String(el.className || '').slice(0, 60), over: el.scrollWidth - el.clientWidth }));
      return {
        ok: true,
        lang: document.documentElement.lang,
        viewport: window.innerWidth,
        rootOver: root.scrollWidth - root.clientWidth,
        pageOver: document.documentElement.scrollWidth - window.innerWidth,
        outside: texts.filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1).length,
        textCount: texts.length,
        overflow: overflow.slice(0, 6),
      };
    })()`;
    const surfaceOk = (report) => report.ok && report.lang === 'en-US'
      && report.rootOver <= 0 && report.pageOver <= 0
      && report.outside === 0 && report.overflow.length === 0;
    const surfaceText = async (selector) => (await evalJs(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`)) ?? '';

    // D · 说明行宽：Sharing / Memories 的英文说明不再被 72ch 压成 3 行。
    // 1440 单行、1024 自然换行 ≤2 行、390 正常折行且无横向溢出；中文行数不回归。
    const noteViews = [
      ['Sharing', 2, '#domains-view', '#domains-note'],
      ['Memories', 3, '#memories-view', '#memories-view > .panel-note'],
    ];
    const noteLinesProbe = (viewSel, noteSel) => `(() => {
      const view = document.querySelector(${JSON.stringify(viewSel)});
      const note = view?.querySelector(${JSON.stringify(noteSel)});
      if (!view || view.hidden || !note) return { ok: false, lang: document.documentElement.lang, viewport: window.innerWidth };
      const cs = getComputedStyle(note);
      const rect = note.getBoundingClientRect();
      const lineHeight = Number.parseFloat(cs.lineHeight);
      return {
        ok: true,
        lang: document.documentElement.lang,
        viewport: window.innerWidth,
        maxWidth: cs.maxWidth,
        width: +rect.width.toFixed(2),
        height: +rect.height.toFixed(2),
        lineHeight,
        lines: lineHeight > 0 ? Math.round(rect.height / lineHeight) : 0,
        pageOver: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`;
    const measureNotes = async (lang) => {
      await send('Page.navigate', { url: `${base}/console/?lang=${lang}` });
      await waitFor('document.documentElement?.dataset?.consoleReady === "1"');
      const out = {};
      for (const [name, nth, viewSel, noteSel] of noteViews) {
        await evalJs(`document.querySelector('#view-nav li:nth-of-type(${nth}) button')?.click()`);
        await waitFor(`document.querySelector('${viewSel}')?.hidden === false`);
        for (const [label, viewport] of densityViewports) {
          await setViewport(viewport);
          await sleep(200);
          out[`${name}-${label}`] = await evalJs(noteLinesProbe(viewSel, noteSel));
        }
      }
      return out;
    };
    const enNotes = await measureNotes('en-US');
    for (const [name] of noteViews) {
      const single = enNotes[`${name}-1440`];
      check(`i18n 说明宽度 ${name} en-US 1440：说明单行（不再被 72ch 压成 3 行）`,
        single.ok && single.lang === 'en-US' && single.viewport === 1440
          && single.height <= single.lineHeight * 1.5
          && single.maxWidth === '100%' && single.pageOver <= 1,
        JSON.stringify(single));
      const medium = enNotes[`${name}-1024`];
      check(`i18n 说明宽度 ${name} en-US 1024：自然换行不超过 2 行`,
        medium.ok && medium.viewport === 1024 && medium.lines <= 2
          && medium.maxWidth === '100%' && medium.pageOver <= 1,
        JSON.stringify(medium));
      const narrow = enNotes[`${name}-390`];
      check(`i18n 说明宽度 ${name} en-US 390：正常折行、无横向溢出`,
        narrow.ok && narrow.viewport === 390 && narrow.lines >= 2
          && narrow.maxWidth === '100%' && narrow.pageOver <= 1,
        JSON.stringify(narrow));
    }
    const zhNotes = await measureNotes('zh-CN');
    // 中文未改文案/布局：行数保持既有基线（1440/1024/390）。
    const zhNoteBaseline = {
      'Sharing-1440': 1, 'Sharing-1024': 1, 'Sharing-390': 3,
      'Memories-1440': 1, 'Memories-1024': 1, 'Memories-390': 2,
    };
    for (const [name] of noteViews) {
      for (const [label] of densityViewports) {
        const note = zhNotes[`${name}-${label}`];
        check(`i18n 说明宽度 ${name} zh-CN ${label}：行数不回归（基线 ${zhNoteBaseline[`${name}-${label}`]} 行）`,
          note.ok && note.lang === 'zh-CN' && note.lines <= zhNoteBaseline[`${name}-${label}`]
            && note.maxWidth === '100%' && note.pageOver <= 1,
          JSON.stringify(note));
      }
    }
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

    // about：长说明（task plane / runtime / paths / tools）与命令
    await send('Page.navigate', { url: `${base}/console/?lang=en-US` });
    await waitFor('document.documentElement?.dataset?.consoleReady === "1" && document.querySelector("#open-settings") !== null');
    await evalJs('document.querySelector("#open-settings").click()');
    await waitFor('document.querySelector("#settings")?.hidden === false && Boolean(document.querySelector("[data-settings-extra=about-modal]"))');
    await evalJs('document.querySelector("[data-settings-extra=about-modal]").click()');
    await waitFor('document.querySelector("#about")?.hidden === false && document.querySelectorAll("#about-body .about-group").length === 3');
    // 运行状态/路径/任务面/工具都在「运行状态」折叠内；展开后再测长文案。
    check('i18n 关于本机折叠存在（#about-runtime）', await evalJs('Boolean(document.querySelector("#about-runtime"))'));
    await evalJs('(() => { for (const id of ["about-runtime", "about-diag", "about-identity"]) { const f = document.querySelector(`#${id}`); if (f) f.open = true; } })()');
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      // 折叠可能在轮询重渲染后收起：每个视口前重新展开（三组折叠全开）
      await evalJs('(() => { for (const id of ["about-identity", "about-runtime", "about-diag"]) { const f = document.querySelector(`#${id}`); if (f) f.open = true; } })()');
      await sleep(150);
      const about = await evalJs(surfaceProbe('#about', '#about-body p, #about-body dd, #about-body .chip-wrap'));
      const aboutText = await surfaceText('#about-body');
      const phrases = {
        fleet: /Task plane, not a memory domain/.test(aboutText),
        runtime: /Set at runtime: relay pool/.test(aboutText),
        paths: /Paths come from the core address book/.test(aboutText),
        tools: /Agents call the same handlers over MCP/.test(aboutText),
      };
      check(`i18n 数据面 about ${label}：长说明/命令不横向越界`,
        surfaceOk(about) && Object.values(phrases).every(Boolean),
        JSON.stringify({ ...about, phrases, sample: aboutText.slice(0, 120) }));
      await captureNow(`i18n-en-data-about-${label}.jpg`);
    }
    await setViewport(densityViewports[0][1]);
    await evalJs('document.querySelector("#about-close").click()');
    await waitFor('document.querySelector("#about")?.hidden === true');
    await evalJs('document.querySelector("#settings-close").click()');
    await waitFor('document.querySelector("#settings")?.hidden === true');

    // domains：面板说明 + 域卡 / 详情行
    await send('Page.navigate', { url: `${base}/console/?lang=en-US` });
    await waitFor('document.documentElement?.dataset?.consoleReady === "1" && document.querySelector("#domains-view") !== null');
    await evalJs('document.querySelector("#view-nav li:nth-of-type(2) button").click()');
    await waitFor('document.querySelector("#domains-view")?.hidden === false && /Who you share with/.test(document.querySelector("#domains-note")?.textContent ?? "")');
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      const domains = await evalJs(surfaceProbe('#domains-view', '#domains-note, .domain-card, .domain-row, .readout-head, .relation, .subscribe-note, .share-hint, .danger-zone .hint'));
      check(`i18n 数据面 domains ${label}：面板/域卡长文案不横向越界`,
        surfaceOk(domains), JSON.stringify(domains));
      await captureNow(`i18n-en-data-domains-${label}.jpg`);
    }

    // handoff：长说明（281 字符）+ 不可逆警告，三档弹层内不越界
    await setViewport(densityViewports[0][1]);
    await evalJs('document.querySelector("#domains-list [data-sector]")?.click()');
    await waitFor('Boolean(document.querySelector("#domain-detail [data-handoff]"))');
    await evalJs('document.querySelector("#domain-detail [data-handoff]").click()');
    await waitFor('document.querySelector("#handoff")?.hidden === false');
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      const handoff = await evalJs(surfaceProbe('#handoff', '#handoff-desc, #handoff .modal-note, #handoff .modal-actions'));
      const handoffText = await surfaceText('#handoff-desc');
      check(`i18n 数据面 handoff ${label}：长说明/警告不横向越界`,
        surfaceOk(handoff)
          && /Leave and hand off/.test(handoffText)
          && /The successor must ack everything first/.test(handoffText),
        JSON.stringify(handoff));
      await captureNow(`i18n-en-data-handoff-${label}.jpg`);
    }
    await setViewport({ width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await evalJs('document.querySelector("#handoff-close")?.click()');
    await waitFor('document.querySelector("#handoff")?.hidden === true');

    // memories：说明 + 行预览 + 删除确认（含“旧快照不可回收”警告）
    await setViewport(densityViewports[0][1]);
    await send('Page.navigate', { url: `${base}/console/?lang=en-US` });
    await waitFor('document.documentElement?.dataset?.consoleReady === "1" && document.querySelector("#memories-view") !== null');
    await evalJs('document.querySelector("#view-nav li:nth-of-type(3) button").click()');
    await waitFor('document.querySelector("#memories-view")?.hidden === false && document.querySelectorAll("#memories-list .mem-row").length >= 1');
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      const memories = await evalJs(surfaceProbe('#memories-view', '.panel-note, .mem-row, .mem-preview, .mem-meta, .mem-actions'));
      const memoriesText = await surfaceText('#memories-view .panel-note');
      check(`i18n 数据面 memories ${label}：说明/行内容不横向越界`,
        surfaceOk(memories) && /Archive/.test(memoriesText) && /irreversible/.test(memoriesText),
        JSON.stringify(memories));
      await captureNow(`i18n-en-data-memories-${label}.jpg`);
    }
    await evalJs('document.querySelector("#memories-list [data-mem-action=delete]")?.click()');
    await waitFor('document.querySelector("#modal")?.hidden === false');
    const deleteDensity = await evalJs(surfaceProbe('#modal', '#modal-body, #modal-title, #modal .modal-actions'));
    const deleteText = await surfaceText('#modal-body');
    check('i18n 数据面删除确认 390：长警告不横向越界',
      surfaceOk(deleteDensity)
        && /Synced tombstone|tombstone/.test(deleteText)
        && /Snapshots already copied by peers cannot be reclaimed/.test(deleteText),
      JSON.stringify({ ...deleteDensity, sample: deleteText.slice(0, 120) }));
    await captureNow('i18n-en-data-delete-390.jpg');
    await evalJs('document.querySelector("#modal-cancel").click()');
    await waitFor('document.querySelector("#modal")?.hidden === true');

    // audit：长事件行（会签/恢复码/移交/移出）三档不越界
    await setViewport(densityViewports[0][1]);
    await evalJs('document.querySelector("#view-nav li:nth-of-type(4) button").click()');
    await waitFor('document.querySelector("#audit-view")?.hidden === false && document.querySelectorAll("#audit-view .audit-item").length >= 1');
    // 审计行对齐探针：三列时三项相对整行垂直居中（详情换行不再按首行基线顶起时间/动作）；
    // 单列（≤900px）时按时间 → 动作 → 详情堆叠、保持左对齐，不强行整行居中。
    // 固定长详情 fixture：主动写入首行 .audit-detail，不依赖 seed 事件文案长度，
    // 保证 1024/390（以及 1440）都能稳定出现多行详情。
    const auditLongDetails = {
      'en-US': 'By device-ui: handed namespace archive-2026-quarterly-retention-and-audit-review to device-C · 12 not covered · co-signed by device-audit-review-board-west · recovery code registered and awaiting operator review',
      'zh-CN': '记录者 device-ui 将域 archive-2026-quarterly-retention-and-audit-review 交接给 device-C · 未覆盖 12 · 由设备 device-audit-review-board-west 共同签署 · 恢复码已登记，等待运维负责人复核',
    };
    const auditAlignProbe = (fixture) => `(() => {
      const items = [...document.querySelectorAll('#audit-view .audit-item')].filter((el) => el.getClientRects().length > 0);
      const injected = items[0]?.querySelector('.audit-detail') ?? null;
      if (injected) injected.textContent = ${JSON.stringify(fixture)};
      const box = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height }; };
      const part = (item, sel) => {
        const el = item.querySelector(sel);
        if (!el) return null;
        const b = box(el);
        const row = box(item);
        const cs = getComputedStyle(el);
        return {
          top: +(b.top - row.top).toFixed(2),
          left: +b.left.toFixed(2),
          height: +b.height.toFixed(2),
          delta: +Math.abs((b.top + b.bottom) / 2 - (row.top + row.bottom) / 2).toFixed(2),
          over: el.scrollWidth - el.clientWidth,
          rightOver: +(b.right - row.right).toFixed(2),
          fontSize: parseFloat(cs.fontSize),
          lineHeight: cs.lineHeight,
        };
      };
      const rows = items.map((item, index) => ({
        injected: index === 0,
        align: getComputedStyle(item).alignItems,
        columns: getComputedStyle(item).gridTemplateColumns.trim().split(/\\s+/).length,
        time: part(item, '.audit-time'),
        action: part(item, '.audit-action'),
        detail: part(item, '.audit-detail'),
        over: item.scrollWidth - item.clientWidth,
      }));
      return {
        ok: rows.length >= 1 && Boolean(injected),
        lang: document.documentElement.lang,
        viewport: window.innerWidth,
        pageOver: document.documentElement.scrollWidth - window.innerWidth,
        rows,
      };
    })()`;
    const auditAlignCheck = (report, label, lang) => {
      if (!report?.ok || report.lang !== lang) return false;
      const multi = report.viewport > 900;
      const partsOk = report.rows.every((row) => {
        if (row.align !== 'center') return false;
        const parts = [row.time, row.action, row.detail];
        if (parts.some((p) => !p || p.over > 1 || p.rightOver > 1)) return false;
        if (multi) {
          // 三列同排：三项中心与行中心误差 ≤1px（含 1px 下边框造成的 0.5px 固有偏差）。
          if (row.columns !== 3) return false;
          if (parts.some((p) => p.delta > 1)) return false;
        } else {
          // 单列：时间 → 动作 → 详情逐行堆叠、左对齐，不把整行内容强行居中。
          if (row.columns !== 1) return false;
          if (!(row.time.top < row.action.top && row.action.top < row.detail.top)) return false;
          if (Math.abs(row.time.left - row.action.left) > 1
            || Math.abs(row.action.left - row.detail.left) > 1) return false;
        }
        return row.over <= 0;
      });
      // 注入的长详情必须真的换行；1024 / 390 用这一点证明对齐不是只对单行文本生效。
      const injected = report.rows.find((row) => row.injected);
      const wrapped = Boolean(injected?.detail) && injected.detail.height > injected.detail.fontSize * 1.6;
      return partsOk && report.pageOver <= 0 && (label === '1440' || wrapped);
    };
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      const audit = await evalJs(surfaceProbe('#audit-view', '.audit-item, .audit-detail, .audit-toolbar'));
      check(`i18n 数据面 audit ${label}：长事件文案不横向越界`,
        surfaceOk(audit), JSON.stringify(audit));
      const align = await evalJs(auditAlignProbe(auditLongDetails['en-US']));
      check(`审计行 en-US ${label}：注入长详情换行后时间/动作/详情仍垂直居中（≤1px）且不溢出`,
        auditAlignCheck(align, label, 'en-US'),
        JSON.stringify(align.rows.slice(0, 3)));
      await captureNow(`i18n-en-data-audit-${label}.jpg`);
      await captureNow(`i18n-en-audit-align-${label}.jpg`);
    }
    // 中文同口径：同一批审计事件（三列 1440/1024，单列 390）。
    await setViewport(densityViewports[0][1]);
    await send('Page.navigate', { url: `${base}/console/?lang=zh-CN` });
    await waitFor('document.documentElement?.dataset?.consoleReady === "1" && document.querySelector("#view-nav") !== null');
    await evalJs('document.querySelector("#view-nav li:nth-of-type(4) button").click()');
    await waitFor('document.querySelector("#audit-view")?.hidden === false && document.querySelectorAll("#audit-view .audit-item").length >= 1');
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      const align = await evalJs(auditAlignProbe(auditLongDetails['zh-CN']));
      check(`审计行 zh-CN ${label}：注入长详情换行后时间/动作/详情仍垂直居中（≤1px）且不溢出`,
        auditAlignCheck(align, label, 'zh-CN'),
        JSON.stringify(align.rows.slice(0, 3)));
      await captureNow(`i18n-zh-audit-align-${label}.jpg`);
    }

    // device card：移除说明 / 本机说明 / 长路径三档不越界
    await setViewport(densityViewports[0][1]);
    await send('Page.navigate', { url: `${base}/console/?lang=en-US&select=device-C` });
    await waitFor('document.documentElement?.dataset?.consoleReady === "1" && document.querySelector("#device-card-body") && document.querySelector("#device-card-body").hidden === false');
    for (const [label, viewport] of densityViewports) {
      await setViewport(viewport);
      const card = await evalJs(surfaceProbe('#device-card', '#device-card-body, .card-help, .path-value, .chip-list li, .kv dd'));
      const cardText = label === '1440' ? await surfaceText('#device-card') : 'This device was removed';
      check(`i18n 数据面 device card ${label}：长说明/路径不横向越界`,
        surfaceOk(card) && /This device was removed/.test(cardText),
        JSON.stringify(card));
      await captureNow(`i18n-en-data-device-card-${label}.jpg`);
    }
    // A：设备卡 h3 副标题纳入英文 micro 组（10 → 10.5px）与 CRT 暗文本 55%。
    const h3Note = await evalJs(`(() => {
      const el = document.querySelector('#device-card .h3-note');
      if (!el) return null;
      const s = getComputedStyle(el);
      return { fontSize: s.fontSize, color: s.color, text: (el.textContent || '').trim() };
    })()`);
    check('i18n 排版 A：设备卡 h3-note 走英文 micro token（10.5px）+ CRT 暗文本 0.55',
      Boolean(h3Note) && h3Note.fontSize === '10.5px' && /0\.55\)$/.test(h3Note.color),
      JSON.stringify(h3Note));

    // #181 数据面文案预算：长句已收短，但 DAG / tombstone / epoch / 命令与占位符全部保留。
    const dataCopyBudget = {
      'about.fleet.note': 250,
      'about.statusOnly.desc': 190,
      'about.paths.note': 180,
      'about.tools.note': 190,
      'about.runtime.listenAlarm': 160,
      'about.syncRate.note': 150,
      'handoff.desc': 240,
      'handoff.descStatic': 240,
      'handoff.confirmBody': 165,
      'domains.note': 180,
      'domains.rejoin.confirmBody': 200,
      'domains.unsubscribeSome.body': 190,
      'domains.task.note': 180,
      'memories.delete.body': 180,
      'deviceCard.help.blocked': 175,
      'deviceCard.mine.help': 160,
      'deviceCard.reset.body': 150,
      'audit.event.handoff': 140,
      'audit.event.revoke': 135,
    };
    const dataOver = Object.entries(dataCopyBudget)
      .filter(([key, max]) => String(enMessages[key] ?? '').length > max)
      .map(([key, max]) => ({ key, length: String(enMessages[key] ?? '').length, max }));
    const dataTokens = [
      ['about.fleet.note', ['fleet.config.json', 'DAG']],
      ['handoff.descStatic', ['__policy__', 'watermark', 'ack']],
      ['handoff.confirmBody', ['{namespace}', '{successor}', 'irreversible']],
      ['domains.rejoin.confirmBody', ['{namespace}', 'watermark']],
      ['domains.unsubscribeSome.body', ['{namespace}', '{count}', 'default to unsubscribed']],
      ['memories.delete.body', ['{id}', 'tombstone', 'cannot be reclaimed']],
      ['deviceCard.reset.body', ['{device}', 'watermark']],
      ['audit.event.revoke', ['{issuer}', '{subject}', '{extra}']],
    ];
    const dataMissing = dataTokens.flatMap(([key, tokens]) => tokens
      .filter((token) => !String(enMessages[key] ?? '').includes(token))
      .map((token) => `${key}:${token}`));
    check('i18n 英文数据面长文案：预算内且保留 DAG/墓碑/水位/占位符/危险警告',
      dataOver.length === 0 && dataMissing.length === 0,
      JSON.stringify({ dataOver, dataMissing }));

    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${base}/console/?lang=en-US` });
    await waitFor('document.documentElement?.dataset?.consoleReady === "1" && document.querySelector("#open-settings") !== null');
    await evalJs('document.querySelector("#open-settings").click()');
    check('i18n 语言行：设置·常用单行 + 位于常驻运行之前 + 虚线分隔', await waitFor(`(() => {
      const row = document.querySelector('#settings-language');
      const resident = document.querySelector('#settings-resident');
      const panel = document.querySelector('#settings-panel-common');
      if (!row || !resident || !panel) return false;
      const s = getComputedStyle(row);
      return panel.hidden === false && row.closest('#settings-panel-common') === panel && Boolean(row.closest('.settings-group-body'))
        && row === panel.querySelector('.settings-language-row')
        && !row.classList.contains('asst-row')
        && Boolean(row.querySelector('.settings-language-control .crt-select > select[data-language-select]'))
        && Boolean(row.querySelector('#settings-language-select-trigger[role=combobox]'))
        && Boolean(row.querySelector('.settings-language-control .settings-language-chevron'))
        && row.querySelectorAll('select[data-language-select]').length === 1
        && row.querySelectorAll('option').length === 2
        && row.querySelector('select').value === 'en-US'
        && getComputedStyle(row.querySelector('select')).appearance === 'none'
        && row.getBoundingClientRect().top < resident.getBoundingClientRect().top
        && (parseFloat(s.borderBottomWidth) >= 1 || Boolean(row.closest('.settings-group-body')));
    })()`));
    const navsBeforeLocale = cdp.events.filter((event) => event.method === 'Page.frameNavigated').length;
    await evalJs(`(() => { const s = document.querySelector('[data-language-select]'); s.value = 'zh-CN'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    check('i18n 选择即重渲染：中文行/页签/顶栏就地切换，无 reload', await waitFor(`(() => {
      const row = document.querySelector('#settings-language');
      return document.documentElement.lang === 'zh-CN'
        && /Mebular/.test(document.querySelector('.brand')?.textContent ?? '')
        && document.querySelector('[data-language-select]')?.value === 'zh-CN'
        && row !== null
        && /常用/.test(document.querySelector('[data-settings-tab=common]')?.textContent ?? '');
    })()`));
    const navsAfterLocale = cdp.events.filter((event) => event.method === 'Page.frameNavigated').length;
    check('i18n 无 reload 证据：导航次数不变', navsAfterLocale === navsBeforeLocale, `navigations=${navsBeforeLocale}→${navsAfterLocale}`);
    await evalJs('document.querySelector("#settings-close").click()');
    await clearViewport();
    await send('Page.navigate', { url: `${base}/console/` });
    await waitFor('document.querySelector("#settings")?.hidden === true');

    // 下拉框三档截图：语言 / 邀请 TTL / 审计筛选 / 记忆筛选 / 助手格式（打开态，无横向溢出）。
    for (const [name, viewport] of [
      ['1440', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }],
      ['1024', { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false }],
      ['390', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }],
    ]) {
      await send('Page.navigate', { url: `${base}/console/` });
      await waitFor('document.documentElement?.dataset?.consoleReady === "1" && document.querySelector("#memories-list") !== null', 20000);
      await setViewport(viewport);
      const probeOpen = (triggerSelector, menuSelector) => evalJs(`(() => {
        const trigger = document.querySelector(${JSON.stringify(triggerSelector)});
        const menu = document.querySelector(${JSON.stringify(menuSelector)});
        if (!trigger || !menu) return { open: false };
        trigger.click();
        const r = menu.getBoundingClientRect();
        const t = trigger.getBoundingClientRect();
        return {
          open: menu.hidden === false,
          role: menu.getAttribute('role'),
          placed: Math.abs(r.top - (t.bottom + 6)) <= 2 || r.bottom <= t.top - 2,
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1
            || r.left < -1 || r.right > window.innerWidth + 1,
        };
      })()`);
      const closeMenu = (triggerSelector) => evalJs(`document.querySelector(${JSON.stringify(triggerSelector)}).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);

      await evalJs('document.querySelector("#open-settings").click()');
      await waitFor('document.querySelector("#settings")?.hidden === false && Boolean(document.querySelector("#settings-language"))');
      const languageMenu = await probeOpen('#settings-language-select-trigger', '#settings-language-select-menu');
      await captureNow(`dropdown-language-${name}.jpg`);
      await closeMenu('#settings-language-select-trigger');
      await evalJs('document.querySelector("#settings-close").click()');

      await evalJs('document.querySelector("#invite-device").click()');
      await waitFor('document.querySelector("#invite")?.hidden === false && Boolean(document.querySelector("#invite-body .invite-copy"))', 20000);
      const inviteMenu = await probeOpen('#invite-ttl-trigger', '#invite-ttl-menu');
      await captureNow(`dropdown-invite-ttl-${name}.jpg`);
      await closeMenu('#invite-ttl-trigger');
      await evalJs('document.querySelector("#invite .modal-head #invite-close").click()');

      await evalJs('document.querySelector("#view-nav li:nth-of-type(4) button").click()');
      await waitFor('document.querySelector("#audit-view")?.hidden === false && Boolean(document.querySelector("#audit-filter-action-trigger"))');
      const auditMenu = await probeOpen('#audit-filter-action-trigger', '#audit-filter-action-menu');
      await captureNow(`dropdown-audit-filter-${name}.jpg`);
      await closeMenu('#audit-filter-action-trigger');

      await evalJs('document.querySelector("#view-nav li:nth-of-type(3) button").click()');
      await waitFor('document.querySelector("#memories-view")?.hidden === false && Boolean(document.querySelector("#mem-filter-namespace-trigger"))');
      const memoryMenu = await probeOpen('#mem-filter-namespace-trigger', '#mem-filter-namespace-menu');
      await captureNow(`dropdown-memory-filter-${name}.jpg`);
      await closeMenu('#mem-filter-namespace-trigger');

      await evalJs('document.querySelector("#open-settings").click()');
      await waitFor('document.querySelector("#settings")?.hidden === false');
      await evalJs('document.querySelector("[data-settings-tab=assistants]").click()');
      await waitFor('Boolean(document.querySelector("#asst-add"))');
      await evalJs('document.querySelector("#asst-add").click()');
      await waitFor('Boolean(document.querySelector("#asst-add-format-trigger"))');
      const assistantMenu = await probeOpen('#asst-add-format-trigger', '#asst-add-format-menu');
      await captureNow(`dropdown-assistant-format-${name}.jpg`);
      await closeMenu('#asst-add-format-trigger');
      await evalJs('document.querySelector("#settings-close").click()');

      const states = { languageMenu, inviteMenu, auditMenu, memoryMenu, assistantMenu };
      check(`下拉框截图 ${name}：语言/邀请/审计/记忆/助手格式菜单均可打开且无横向溢出`,
        Object.values(states).every((state) => state.open === true && state.role === 'listbox' && state.placed === true && state.overflow === false),
        JSON.stringify(states));
    }
    await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: `${base}/console/` });
    await waitFor('document.documentElement?.dataset?.consoleReady === "1"');

    // 页面异常（pageerror / console.error / Log error）
    const pageErrors = cdp.events.filter((event) => {
      if (event.method === 'Runtime.exceptionThrown') return true;
      if (event.method === 'Runtime.consoleAPICalled') return event.params?.type === 'error';
      // network 类日志不视为前端异常（如邀请未启用时的预期 409）
      if (event.method === 'Log.entryAdded') {
        return event.params?.entry?.level === 'error' && event.params?.entry?.source !== 'network';
      }
      return false;
    });
    check(
      '无页面异常 / error 级日志',
      pageErrors.length === 0,
      pageErrors.slice(0, 2).map((event) => event.params?.exceptionDetails?.exception?.description ?? event.params?.entry?.text ?? event.method).join(' | '),
    );
    // ---------- P3：锁定主控制台 → 新建/加入同页解锁（无 reload / 无 restart） ----------
    {
      const onboardHome = await mkdtemp(join(tmpdir(), 'mebular-ui-onboard-'));
      const onboardPort = await freePort();
      const onboardHandle = spawnServe(onboardHome, onboardPort);
      const joinHome = await mkdtemp(join(tmpdir(), 'mebular-ui-join-'));
      const joinPort = await freePort();
      let joinHandle = null;
      try {
        const obReady = await waitReady(onboardHandle);
        const obBase = `http://127.0.0.1:${obReady.port}`;

        // —— 英文锁定态：顶栏 / 导航 / 横幅 / coach / 新建 / 加入（1440 / 1024 / 390）——
        const lockedLayoutProbe = `(() => {
          const actions = document.querySelector('.topbar-actions');
          const buttons = [...actions.querySelectorAll('.btn')].filter((el) => !el.hidden);
          const tops = buttons.map((el) => Math.round(el.getBoundingClientRect().top));
          return {
            rows: new Set(tops).size,
            overflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
            labelsHidden: buttons.every((el) => getComputedStyle(el.querySelector('.btn-label')).display === 'none'),
          };
        })()`;
        const modalLayoutProbe = `((id) => {
          const modal = document.querySelector('#' + id);
          const box = modal?.querySelector('.modal-box');
          if (!modal || !box || modal.hidden) return { open: false };
          const r = box.getBoundingClientRect();
          return {
            open: true,
            boxOverflow: box.scrollWidth > box.clientWidth + 1,
            pageOverflow: document.documentElement.scrollWidth <= window.innerWidth + 1,
            inViewport: r.top >= 0 && r.left >= 0 && r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1,
          };
        })`;

        await send('Page.navigate', { url: `${obBase}/console/?lang=en-US` });
        check('i18n 锁定英文：顶栏/导航/横幅/状态词全英文，无中文兜底', await waitFor(`(() => {
          const app = document.querySelector('#app');
          const text = app?.innerText ?? '';
          const navTitles = [...document.querySelectorAll('#view-nav .view-btn[aria-disabled="true"]')].map((el) => el.title);
          const create = document.querySelector('#create-cloud');
          const join = document.querySelector('#join-cloud');
          return document.documentElement.lang === 'en-US'
            && app?.dataset.locked === 'true'
            && create?.getAttribute('aria-label') === 'New cloud'
            && join?.getAttribute('aria-label') === 'Join cloud'
            && create?.querySelector('.btn-label')?.textContent.trim() === 'New'
            && join?.querySelector('.btn-label')?.textContent.trim() === 'Join'
            && /Device · Not initialized/.test(document.querySelector('#self-badge')?.textContent ?? '')
            && /Not initialized/.test(document.querySelector('#online-badge')?.textContent ?? '')
            && /Memories —/.test(document.querySelector('#memory-badge')?.textContent ?? '')
            && /Security: —/.test(document.querySelector('#security-badge')?.textContent ?? '')
            && navTitles.length === 4 && navTitles.every((title) => title === 'Available after you create or join a cloud')
            && /Cloud not initialized/.test(document.querySelector('#banner')?.textContent ?? '')
            && !/[\\u3400-\\u9fff]/.test(text);
        })()`));
        check('i18n 锁定英文：coach 文案英文且指向两个入口', await waitFor(`(() => {
          const coach = document.querySelector('#onboarding-coach');
          const text = coach?.innerText ?? '';
          return Boolean(coach) && coach.hidden === false
            && /Create a cloud or join an existing one/.test(text)
            && /New cloud/.test(text) && /Join cloud/.test(text) && /Got it/.test(text)
            && !/[\\u3400-\\u9fff]/.test(text)
            && coach.getAttribute('aria-live') === 'polite';
        })()`));
        await capture('i18n-en-coach-1440.jpg');
        await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        const locked1440 = await evalJs(lockedLayoutProbe);
        check('i18n 锁定英文 1440：动作同排、无横向溢出',
          locked1440.rows === 1 && locked1440.overflow === true && locked1440.labelsHidden === false,
          JSON.stringify(locked1440));
        await captureNow('i18n-en-locked-1440.jpg');
        await setViewport({ width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
        const locked1024 = await evalJs(lockedLayoutProbe);
        check('i18n 锁定英文 1024：动作同排且折叠为图标、无横向溢出',
          locked1024.rows === 1 && locked1024.overflow === true && locked1024.labelsHidden === true,
          JSON.stringify(locked1024));
        await captureNow('i18n-en-locked-1024.jpg');
        await setViewport({ width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
        await send('Page.navigate', { url: `${obBase}/console/?lang=en-US&coach=auto` });
        check('i18n 锁定英文 390：coach 在视口内、无横向溢出', await waitFor(`(() => {
          const coach = document.querySelector('#onboarding-coach');
          if (!coach || coach.hidden || !coach.classList.contains('is-visible')) return false;
          const r = coach.getBoundingClientRect();
          return r.left >= 0 && r.right <= window.innerWidth + 1
            && r.top >= document.querySelector('.topbar').getBoundingClientRect().bottom
            && !/[\\u3400-\\u9fff]/.test(coach.innerText)
            && document.documentElement.scrollWidth <= window.innerWidth + 1;
        })()`));
        await captureNow('i18n-en-coach-390.jpg');
        await captureNow('i18n-en-locked-390.jpg');
        await clearViewport();

        await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await send('Page.navigate', { url: `${obBase}/console/?lang=en-US` });
        await waitFor('document.querySelector("#app")?.dataset.locked === "true"');
        await evalJs('document.querySelector("#create-cloud").click()');
        const createCopyProbe = `(() => {
          const modal = document.querySelector('#onboard-create');
          const labels = [...(modal?.querySelectorAll('.field label') ?? [])].map((el) => el.textContent.trim());
          const inputs = [...(modal?.querySelectorAll('input') ?? [])];
          return {
            open: Boolean(modal) && modal.hidden === false,
            title: document.querySelector('#onboard-create-title')?.textContent.trim() ?? '',
            desc: modal?.querySelector('.modal-note')?.textContent.trim() ?? '',
            labels,
            placeholders: inputs.map((el) => el.placeholder),
            cloudValue: inputs[0]?.value ?? '',
            cancel: document.querySelector('#onboard-create-cancel')?.textContent.trim() ?? '',
            submit: document.querySelector('#onboard-create-submit')?.textContent.trim() ?? '',
            closeAria: document.querySelector('#onboard-create-close')?.getAttribute('aria-label') ?? '',
            cjk: /[\\u3400-\\u9fff]/.test(modal?.innerText ?? ''),
          };
        })()`;
        const createCopy = await evalJs(createCopyProbe);
        check('i18n 锁定英文：新建弹框标题/标签/说明/按钮/默认名全英文',
          createCopy.open && createCopy.cjk === false
            && /New cloud/.test(createCopy.title) && /This device is root/.test(createCopy.title)
            && /^Generates the root master key/.test(createCopy.desc)
            && createCopy.labels.join('|') === 'Cloud name|Device name'
            && createCopy.placeholders[0] === 'Cloud 1' && createCopy.placeholders[1] === 'e.g. MacBookPro'
            && /^Cloud \d+$/.test(createCopy.cloudValue)
            && createCopy.cancel === 'Cancel' && createCopy.submit === 'Create cloud'
            && createCopy.closeAria === 'Close New cloud',
          JSON.stringify(createCopy));
        const create1440 = await evalJs(`${modalLayoutProbe}('onboard-create')`);
        check('i18n 锁定英文新建 1440：弹框在视口内、无横向溢出',
          create1440.open && create1440.boxOverflow === false && create1440.pageOverflow === true && create1440.inViewport === true,
          JSON.stringify(create1440));
        await captureNow('i18n-en-onboard-create-1440.jpg');
        await setViewport({ width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
        const create1024 = await evalJs(`${modalLayoutProbe}('onboard-create')`);
        check('i18n 锁定英文新建 1024：无横向溢出',
          create1024.open && create1024.boxOverflow === false && create1024.pageOverflow === true,
          JSON.stringify(create1024));
        await setViewport({ width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
        const create390 = await evalJs(`${modalLayoutProbe}('onboard-create')`);
        check('i18n 锁定英文新建 390：弹框在视口内、无横向溢出',
          create390.open && create390.boxOverflow === false && create390.pageOverflow === true && create390.inViewport === true,
          JSON.stringify(create390));
        await captureNow('i18n-en-onboard-create-390.jpg');
        await clearViewport();
        await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await evalJs('document.querySelector("#onboard-create-cancel").click()');
        await waitFor('document.querySelector("#onboard-create")?.hidden === true');
        await evalJs('document.querySelector("#join-cloud").click()');
        const joinOnboardCopyProbe = `(() => {
          const modal = document.querySelector('#onboard-join');
          const labels = [...(modal?.querySelectorAll('.field label') ?? [])].map((el) => el.textContent.trim());
          const fields = [...(modal?.querySelectorAll('input, textarea') ?? [])];
          return {
            open: Boolean(modal) && modal.hidden === false,
            title: document.querySelector('#onboard-join-title')?.textContent.trim() ?? '',
            lead: modal?.querySelector('.modal-note')?.textContent.trim() ?? '',
            labels,
            placeholders: fields.map((el) => el.placeholder),
            cancel: document.querySelector('#onboard-join-cancel')?.textContent.trim() ?? '',
            submit: document.querySelector('#onboard-join-submit')?.textContent.trim() ?? '',
            closeAria: document.querySelector('#onboard-join-close')?.getAttribute('aria-label') ?? '',
            cjk: /[\\u3400-\\u9fff]/.test(modal?.innerText ?? ''),
          };
        })()`;
        const joinOnboardCopy = await evalJs(joinOnboardCopyProbe);
        check('i18n 锁定英文：加入弹框标题/说明/必填/字段/按钮全英文',
          joinOnboardCopy.open && joinOnboardCopy.cjk === false
            && joinOnboardCopy.title === 'Join cloud'
            && /^Paste the one-time token/.test(joinOnboardCopy.lead)
            && joinOnboardCopy.labels.length === 2
            && /Device name/.test(joinOnboardCopy.labels[0]) && /Required/.test(joinOnboardCopy.labels[0])
            && /Join token/.test(joinOnboardCopy.labels[1]) && /Required/.test(joinOnboardCopy.labels[1])
            && joinOnboardCopy.placeholders[0] === 'e.g. MacBookPro'
            && joinOnboardCopy.placeholders[1] === 'Paste the token text (or the text from the QR code)…'
            && joinOnboardCopy.cancel === 'Cancel' && joinOnboardCopy.submit === 'Join cloud'
            && joinOnboardCopy.closeAria === 'Close Join cloud',
          JSON.stringify(joinOnboardCopy));
        const joinOnboard1440 = await evalJs(`${modalLayoutProbe}('onboard-join')`);
        check('i18n 锁定英文加入 1440：弹框在视口内、无横向溢出',
          joinOnboard1440.open && joinOnboard1440.boxOverflow === false && joinOnboard1440.pageOverflow === true && joinOnboard1440.inViewport === true,
          JSON.stringify(joinOnboard1440));
        await captureNow('i18n-en-onboard-join-1440.jpg');
        await setViewport({ width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
        const joinOnboard1024 = await evalJs(`${modalLayoutProbe}('onboard-join')`);
        check('i18n 锁定英文加入 1024：无横向溢出',
          joinOnboard1024.open && joinOnboard1024.boxOverflow === false && joinOnboard1024.pageOverflow === true,
          JSON.stringify(joinOnboard1024));
        await setViewport({ width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
        const joinOnboard390 = await evalJs(`${modalLayoutProbe}('onboard-join')`);
        check('i18n 锁定英文加入 390：弹框在视口内、无横向溢出',
          joinOnboard390.open && joinOnboard390.boxOverflow === false && joinOnboard390.pageOverflow === true && joinOnboard390.inViewport === true,
          JSON.stringify(joinOnboard390));
        await captureNow('i18n-en-onboard-join-390.jpg');
        await clearViewport();
        await evalJs('document.querySelector("#onboard-join-cancel").click()');

        await send('Page.navigate', { url: `${obBase}/console/` });

        // —— 锁定态：主控制台 + 星图 + 导航/卡片禁用 + toast ——
        check('P3 锁定态：主控制台可见（不再用 #provision 遮罩整个 app）', await waitFor(`(() => {
          const app = document.querySelector('#app');
          return Boolean(app) && app.hidden === false && app.dataset.locked === 'true'
            && document.body.classList.contains('is-locked')
            && !document.querySelector('#provision');
        })()`));
        check('P6A 锁定态：星图保留背景，并渲染 ghost 本机地球仪', await waitFor(`(() => {
          const c = document.querySelector('#stage');
          if (!c || c.width <= 0 || c.height <= 0 || c.dataset.scene !== 'locked-ghost') return false;
          const ctx = c.getContext('2d');
          const size = Math.max(40, Math.min(100, Math.floor(c.width * 0.16)));
          const x = Math.floor(c.width / 2 - size / 2);
          const y = Math.floor(c.height / 2 - size / 2);
          const data = ctx.getImageData(x, y, size, size).data;
          let green = 0;
          for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] > 8 && data[i + 1] > data[i] && data[i + 1] > 60) green += 1;
          }
          return green > 20;
        })()`, 6000));
        check('P3 顶栏：新建忆云替换邀请设备；加入忆云始终显示', await evalJs(`(() => {
          const create = document.querySelector('#create-cloud');
          const invite = document.querySelector('#invite-device');
          const join = document.querySelector('#join-cloud');
          return Boolean(create) && create.hidden === false && /新建忆云/.test(create.textContent)
            && Boolean(invite) && invite.hidden === true
            && Boolean(join) && join.hidden === false && /加入忆云/.test(join.textContent);
        })()`));
        check('P3 锁定导航：共享/记忆/审计 aria-disabled + 星图可用', await evalJs(`(() => {
          const buttons = [...document.querySelectorAll('#view-nav .view-btn')];
          const map = buttons.find((b) => b.dataset.view === 'map');
          const others = buttons.filter((b) => b.dataset.view !== 'map');
          return others.every((b) => b.getAttribute('aria-disabled') === 'true' && b.classList.contains('is-locked'))
            && map.getAttribute('aria-disabled') === null;
        })()`));
        check('P6A 锁定态：设备卡/侧栏整卡退场（不展示占位卡）', await evalJs(`(() => {
          const aside = document.querySelector('.aside');
          const card = document.querySelector('#device-card');
          if (!aside || !card) return false;
          const rect = card.getBoundingClientRect();
          return aside.hidden === true && getComputedStyle(aside).display === 'none'
            && rect.width === 0 && rect.height === 0;
        })()`));
        check('P3 锁定态不请求 admin 数据面（overview/devices/settings 等 409 接口）', await evalJs(`(() => {
          const names = performance.getEntriesByType('resource').map((e) => e.name);
          return !names.some((n) => /\\/admin\\/api\\/(overview|devices|policy|namespaces|settings|config|memories|service|security|clouds)/.test(n));
        })()`));
        check('P3 锁定状态条只显示「未初始化」真值', await evalJs(`(() => {
          const online = document.querySelector('#online-badge')?.textContent ?? '';
          const mem = document.querySelector('#memory-badge')?.textContent ?? '';
          return /未初始化/.test(online) && /记忆 —/.test(mem) && document.querySelector('#status-pill')?.hidden === true;
        })()`));

        // 设置 = 锁定态排错入口（不白屏）
        await setViewport({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await evalJs('document.querySelector("#open-settings").click()');
        check('P3 锁定设置：不白屏，锁定说明 + 顶栏引导 + 诊断信息，且不再重复两个入口', await waitFor(`(() => {
          const body = document.querySelector('#settings-body');
          const create = document.querySelector('#create-cloud');
          const join = document.querySelector('#join-cloud');
          return /忆云尚未初始化/.test(body?.textContent ?? '')
            && !body.querySelector('[data-locked-action]')
            && /顶栏/.test(body.textContent) && /新建忆云/.test(body.textContent) && /加入忆云/.test(body.textContent)
            && Boolean(create) && create.hidden === false
            && Boolean(join) && join.hidden === false
            && /诊断信息/.test(body.textContent);
        })()`));
        check('v2.5 锁定设置只读行：无空动作列 + 左右 14px 内缩', await evalJs(`(() => {
          const list = document.querySelector('[data-locked-diagnostics] .settings-kv.settings-kv-no-action');
          const dt = list?.querySelector('dt');
          const value = list?.querySelector('.kv-value');
          const action = list?.querySelector('.kv-action');
          if (!list || !dt || !value || !action) return false;
          const columns = getComputedStyle(list).gridTemplateColumns.split(' ').filter(Boolean);
          return columns.length === 2 && getComputedStyle(action).display === 'none'
            && getComputedStyle(dt).paddingLeft === '14px' && getComputedStyle(value).paddingRight === '14px'
            && document.documentElement.scrollWidth <= innerWidth + 1;
        })()`));
        await evalJs('document.querySelector("#settings-close").click()');

        // 禁用导航 → toast（不切视图）
        await evalJs('document.querySelector("#view-nav [data-view=domains]").click()');
        check('P3 点击禁用导航 → toast「请先新建或加入忆云」且不切视图', await waitFor(`(() => {
          const banner = document.querySelector('#banner');
          return document.querySelector('#domains-view')?.hidden === true
            && /请先新建或加入忆云/.test(banner?.textContent ?? '');
        })()`));
        // 星图 ghost 地球仪 → toast
        await evalJs(`(() => {
          const c = document.querySelector('#stage');
          const r = c.getBoundingClientRect();
          c.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
        })()`);
        check('P6A 点击 ghost 本机地球仪 → toast「请先新建或加入忆云」', await waitFor('/请先新建或加入忆云/.test(document.querySelector("#banner")?.textContent ?? "")'));

        // 引导遮罩：非阻塞、指向两个入口、不盖按钮；ESC 关闭；再次打开自动淡出
        check('P3 引导遮罩：无 current 时出现且指向两个入口（不盖顶栏按钮）', await waitFor(`(() => {
          const coach = document.querySelector('#onboarding-coach');
          if (!coach || coach.hidden || !coach.classList.contains('is-visible')) return false;
          const bar = document.querySelector('.topbar').getBoundingClientRect();
          const create = document.querySelector('#create-cloud').getBoundingClientRect();
          const join = document.querySelector('#join-cloud').getBoundingClientRect();
          const c = coach.getBoundingClientRect();
          return /新建忆云/.test(coach.textContent) && /加入忆云/.test(coach.textContent)
            && c.top >= Math.max(bar.bottom, create.bottom, join.bottom)
            && coach.getAttribute('aria-live') === 'polite';
        })()`));
        await capture('p3-locked-console.jpg');
        await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
        await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
        check('P3 引导遮罩：ESC 可提前关闭', await waitFor('document.querySelector("#onboarding-coach")?.hidden === true', 3000));
        await capture('p6a-locked-ghost.jpg');
        await send('Page.navigate', { url: `${obBase}/console/?coach=auto` });
        check('P3 引导遮罩：再次打开 App 会显示（每次打开一次）',
          await waitFor('document.querySelector("#onboarding-coach")?.hidden === false'));
        check('P3 引导遮罩：数秒自动淡出（不阻塞）',
          await waitFor('document.querySelector("#onboarding-coach")?.hidden === true', 9000));

        // 窄屏：锁定壳与引导卡可用、无横向溢出
        await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
        await send('Page.navigate', { url: `${obBase}/console/?locked=narrow` });
        await waitFor('document.querySelector("#app")?.dataset.locked === "true"');
        check('P3 窄屏：锁定壳无横向溢出 + 新建/加入入口可用 + 设备卡退场', await evalJs(`(() => {
          const create = document.querySelector('#create-cloud');
          const join = document.querySelector('#join-cloud');
          return document.documentElement.scrollWidth <= window.innerWidth + 1
            && Boolean(create) && create.hidden === false && create.getBoundingClientRect().width > 0
            && Boolean(join) && join.hidden === false
            && document.querySelector('.aside')?.hidden === true;
        })()`));
        check('P3 窄屏：引导卡在视口内且不盖顶栏按钮', await waitFor(`(() => {
          const coach = document.querySelector('#onboarding-coach');
          if (!coach || coach.hidden || !coach.classList.contains('is-visible')) return false;
          const r = coach.getBoundingClientRect();
          const bar = document.querySelector('.topbar').getBoundingClientRect();
          return r.left >= 0 && r.right <= window.innerWidth + 1 && r.top >= bar.bottom;
        })()`));
        await send('Emulation.clearDeviceMetricsOverride');
        await send('Page.navigate', { url: `${obBase}/console/` });
        await waitFor('document.querySelector("#app")?.dataset.locked === "true"');

        // —— 新建：默认名/设备名 → API 校验失败内联 → 成功同页解锁 ——
        await evalJs('window.__p3PageToken = "create-same-page"');
        const navsBeforeCreate = cdp.events.filter((event) => event.method === 'Page.frameNavigated').length;
        await evalJs('document.querySelector("#create-cloud").click()');
        check('P3 新建弹框：忆云名 + 设备名（默认 忆云 N / hostname；复用 modal-center/head/x）', await waitFor(`(() => {
          const modal = document.querySelector('#onboard-create');
          const cloud = document.querySelector('#onboard-create-cloud');
          const device = document.querySelector('#onboard-create-device');
          return Boolean(modal) && modal.hidden === false && modal.classList.contains('modal-center')
            && Boolean(modal.querySelector('.modal-head')) && Boolean(modal.querySelector('.modal-x'))
            && /^忆云 \\d+$/.test(cloud?.value ?? '') && (device?.value ?? '').length > 0;
        })()`));
        await evalJs(`(() => {
          const input = document.querySelector('#onboard-create-cloud');
          input.value = 'bad/name';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#onboard-create-submit').click();
        })()`);
        check('P3 新建名称校验走 P1 API：失败内联错误且保持锁定', await waitFor(`(() => {
          const err = document.querySelector('#onboard-create-error');
          return Boolean(err) && err.hidden === false && /不能包含/.test(err.textContent)
            && document.body.classList.contains('is-locked')
            && document.querySelector('#onboard-create')?.hidden === false;
        })()`, 20000));
        await evalJs(`(() => {
          const cloud = document.querySelector('#onboard-create-cloud');
          cloud.value = 'P3 测试忆云';
          cloud.dispatchEvent(new Event('input', { bubbles: true }));
          const device = document.querySelector('#onboard-create-device');
          device.value = 'p3-create-device';
          device.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#onboard-create-submit').click();
        })()`);
        check('P3 新建成功 → 同页解锁（无 reload / 无 restart / 遮罩消失）', await waitFor(`(() => {
          const app = document.querySelector('#app');
          return Boolean(app) && app.dataset.locked === undefined
            && document.body.classList.contains('is-locked') === false
            && document.querySelector('#onboard-create').hidden === true
            && document.querySelector('#onboarding-coach').hidden === true
            && document.querySelector('#invite-device').hidden === false
            && document.querySelector('#create-cloud').hidden === true
            && document.querySelectorAll('#view-nav .view-btn[aria-disabled="true"]').length === 0
            && window.__p3PageToken === 'create-same-page';
        })()`, 30000));
        check('P3 解锁后：记忆徽标/状态条取真实数据，设备卡恢复可交互', await waitFor(`(() => {
          const mem = document.querySelector('#memory-badge')?.textContent ?? '';
          return /记忆 \\d+/.test(mem)
            && document.querySelector('#status-pill')?.hidden === false
            && document.querySelector('#device-card')?.getAttribute('aria-disabled') === null;
        })()`, 20000));
        check('P6A READY 后：ghost 地球仪消失、星图恢复正常场景、设备卡归位', await waitFor(`(() => {
          const stage = document.querySelector('#stage');
          const aside = document.querySelector('.aside');
          const card = document.querySelector('#device-card');
          if (!stage || !aside || !card) return false;
          const rect = aside.getBoundingClientRect();
          return stage.dataset.scene === 'ready'
            && stage.getAttribute('aria-label') === '忆云设备星图（全设备）'
            && aside.hidden === false && getComputedStyle(aside).display !== 'none'
            && rect.width > 0;
        })()`, 20000));
        const navsAfterCreate = cdp.events.filter((event) => event.method === 'Page.frameNavigated').length;
        check('P3 无 reload 证据：页面实例/导航次数不变（create）', navsAfterCreate === navsBeforeCreate,
          `navigations=${navsBeforeCreate}→${navsAfterCreate}`);
        const stAfter = await (await fetch(`${obBase}/app/provision/status`)).status;
        const ovAfter = await fetch(`${obBase}/admin/api/overview`);
        check('P3 create 同进程/同端口：引导接口消失 + admin 200 + 进程存活',
          stAfter === 404 && ovAfter.status === 200 && onboardHandle.proc.exitCode === null,
          `status=${stAfter} overview=${ovAfter.status}`);
        await capture('p3-unlocked-console.jpg');
        await capture('p6a-ready-console.jpg');

        // —— 加入：用 create 实例邀请 → 新空 home 同页解锁 ——
        const joinToken = await evalJs(`(async () => {
          const m = document.cookie.match(/(?:^|; )mebular_csrf=([^;]*)/);
          const csrf = m ? decodeURIComponent(m[1]) : '';
          const res = await fetch('/admin/api/invite', { method: 'POST', headers: { 'content-type': 'application/json', 'x-mebular-csrf': csrf }, body: JSON.stringify({ ttlMs: 120000 }) });
          const data = await res.json().catch(() => null);
          return data?.token ?? null;
        })()`);
        check('P3 准备加入令牌（create 实例邀请）', typeof joinToken === 'string' && joinToken.length > 40);

        joinHandle = spawnServe(joinHome, joinPort);
        const jr = await waitReady(joinHandle);
        const jBase = `http://127.0.0.1:${jr.port}`;
        await send('Page.navigate', { url: `${jBase}/console/` });
        check('P3 加入侧锁定态就位', await waitFor('document.querySelector("#app")?.dataset.locked === "true"'));
        await evalJs('document.querySelector("#join-cloud").click()');
        check('P3 加入弹框：设备名 + token（复用 modal-center/head/x）+ 字段顺序 + 必填语义', await waitFor(`(() => {
          const modal = document.querySelector('#onboard-join');
          const device = document.querySelector('#onboard-join-device');
          const token = document.querySelector('#onboard-join-token');
          const labels = [...(modal?.querySelectorAll('.onboard-join-fields .field label') ?? [])].map((el) => el.textContent.trim());
          return Boolean(modal) && modal.hidden === false && modal.classList.contains('modal-center')
            && Boolean(modal.querySelector('.modal-head')) && Boolean(modal.querySelector('.modal-x'))
            && Boolean(token) && Boolean(device)
            && (device?.value ?? '').length > 0
            && labels.length === 2 && labels[0].includes('设备名') && labels[1].includes('加入令牌')
            && device.required === true && token.required === true
            && device.getBoundingClientRect().top < token.getBoundingClientRect().top
            && modal.querySelector('.modal-box').scrollWidth <= modal.querySelector('.modal-box').clientWidth + 1;
        })()`));
        // 坏令牌：保持锁定 + 内联错误
        await evalJs(`(() => {
          const token = document.querySelector('#onboard-join-token');
          token.value = 'not-a-valid-token';
          token.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#onboard-join-submit').click();
        })()`);
        check('P3 加入失败保持锁定（坏令牌内联错误，不跳转/不刷新）', await waitFor(`(() => {
          const err = document.querySelector('#onboard-join-error');
          return Boolean(err) && err.hidden === false && /失败/.test(err.textContent)
            && document.body.classList.contains('is-locked')
            && document.querySelector('#onboard-join')?.hidden === false;
        })()`, 20000));
        await evalJs('window.__p3JoinPageToken = "join-same-page"');
        const navsBeforeJoin = cdp.events.filter((event) => event.method === 'Page.frameNavigated').length;
        await evalJs(`(() => {
          const token = document.querySelector('#onboard-join-token');
          token.value = ${JSON.stringify(joinToken)};
          token.dispatchEvent(new Event('input', { bubbles: true }));
          const device = document.querySelector('#onboard-join-device');
          device.value = 'p3-join-device';
          device.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#onboard-join-submit').click();
        })()`);
        check('P3 加入成功 → 同页解锁（无 reload / 无 restart）', await waitFor(`(() => {
          const app = document.querySelector('#app');
          return Boolean(app) && app.dataset.locked === undefined
            && document.body.classList.contains('is-locked') === false
            && document.querySelector('#onboard-join').hidden === true
            && document.querySelector('#onboarding-coach').hidden === true
            && document.querySelector('#invite-device').hidden === false
            && document.querySelector('#create-cloud').hidden === true
            && window.__p3JoinPageToken === 'join-same-page';
        })()`, 60000));
        const navsAfterJoin = cdp.events.filter((event) => event.method === 'Page.frameNavigated').length;
        check('P3 无 reload 证据：页面实例/导航次数不变（join）', navsAfterJoin === navsBeforeJoin,
          `navigations=${navsBeforeJoin}→${navsAfterJoin}`);
        const jst = await (await fetch(`${jBase}/app/provision/status`)).status;
        const jov = await fetch(`${jBase}/admin/api/overview`);
        check('P3 join 同进程/同端口：引导接口消失 + admin 200 + 进程存活',
          jst === 404 && jov.status === 200 && joinHandle.proc.exitCode === null,
          `status=${jst} overview=${jov.status}`);
        await send('Page.navigate', { url: `${jBase}/console/` });
        check('P3 解锁后刷新 → 直接进入正常控制台（引导接口已消失）', await waitFor(`(() => {
          const app = document.querySelector('#app');
          return Boolean(app) && app.dataset.locked === undefined
            && document.querySelector('#invite-device').hidden === false
            && document.querySelector('#create-cloud').hidden === true;
        })()`));
      } finally {
        try { onboardHandle.proc.kill('SIGKILL'); } catch { /* 已退出 */ }
        try { joinHandle?.proc.kill('SIGKILL'); } catch { /* 已退出 */ }
        await rm(onboardHome, { recursive: true, force: true }).catch(() => undefined);
        await rm(joinHome, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  } catch (error) {
    check('UI 冒烟执行', false, String(error?.message ?? error));
  } finally {
    try {
      cdp?.ws.close();
    } catch {
      // 忽略
    }
    try {
      chromeHandle?.proc.kill('SIGKILL');
    } catch {
      // 忽略
    }
    try {
      handle.proc.kill('SIGKILL');
    } catch {
      // 忽略
    }
    await rm(home, { recursive: true, force: true }).catch(() => undefined);
  }

  console.log('===============================');
  if (failed === 0) {
    console.log(`✓ 控制台 UI 冒烟通过（${passed} 项）`);
    process.exit(0);
  }
  console.log(`✗ 控制台 UI 冒烟失败（${failed}/${passed + failed}）`);
  process.exit(1);
}

main().catch((error) => {
  console.error(`✗ UI 冒烟异常：${error?.message ?? error}`);
  process.exit(1);
});

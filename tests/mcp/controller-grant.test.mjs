/* eslint-env jest */
// Mobile v1 · ControllerGrant admin 端点：pairing → grant → verify → revoke。
//
// 与 security-gate / clouds-api 同策略：原生 Node 子进程启动真实 HTTP handler，
// 避免 jest coverage 下的 serve.mjs ESM 桶链接问题；保留 CSRF/状态码语义。

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HARNESS = fileURLToPath(new URL('./fixtures/controller-grant-harness.mjs', import.meta.url));
const ROOT = fileURLToPath(new URL('../..', import.meta.url));

function runHarness() {
  const result = spawnSync(process.execPath, [HARNESS], {
    cwd: ROOT,
    encoding: 'utf-8',
    timeout: 120_000,
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  if (result.status !== 0) {
    throw new Error(`controller grant harness failed (exit ${result.status}):\n${result.stderr}\n${result.stdout}`);
  }
  const line = String(result.stdout).split('\n').find((entry) => entry.startsWith('CONTROLLER_GRANT_RESULT '));
  if (!line) throw new Error(`controller grant harness produced no result:\n${result.stdout}\n${result.stderr}`);
  return JSON.parse(line.slice('CONTROLLER_GRANT_RESULT '.length));
}

const result = runHarness();

describe('Mobile v1 ControllerGrant admin 端点', () => {
  test('pairing session 返回一次性 secret，文件 0600 且只存 sha256', () => {
    expect(result.pairing.status).toBe(201);
    expect(result.pairing.ok).toBe(true);
    expect(result.pairing.sessionIdLength).toBeGreaterThan(0);
    expect(result.pairing.secretLength).toBeGreaterThan(0);
    expect(result.pairing.expiresInMs).toBeGreaterThan(0);
    expect(result.pairing.expiresInMs).toBeLessThanOrEqual(10 * 60_000);
    expect(result.pairing.payloadPresent).toBe(true);
    expect(result.pairing.payloadSessionMatches).toBe(true);
    expect(result.pairing.payloadMasMatches).toBe(true);
    expect(result.pairing.payloadNetworkMatches).toBe(true);
    expect(result.pairing.payloadVerified).toBe(true);
    expect(result.pairing.payloadReason).toBeNull();
    expect(result.pairing.issuerMatches).toBe(true);
    // C-03：保留真实 network fingerprint、替换 MAS/relay 的二维码必须验签失败。
    expect(result.pairing.tamperedVerified).toBe(false);
    expect(result.pairing.tamperedReason).toBe('signature');
    expect(result.pairingFile.mode).toBe(0o600);
    expect(result.pairingFile.includesSecret).toBe(false);
    expect(result.pairingFile.storedSha256).toBe(result.pairingFile.expectedSha256);
  });

  test('grant 绑定 session+secret，签名/网络/scope/tier 可通过 fleet 校验', () => {
    expect(result.grant.status).toBe(201);
    expect(result.grant.ok).toBe(true);
    expect(result.grant.grantId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.grant.networkName).toBe('Harness Cloud');
    expect(result.grant.scope).toEqual([
      'access.approve',
      'access.invite',
      'task.submit',
      'task.read',
      'controller.self.revoke',
    ]);
    expect(result.grant.maxSecurityTier).toBe('high');
    expect(result.grant.subjectIdMatches).toBe(true);
    expect(result.grant.verifyOk).toBe(true);
    expect(result.grant.verifyReason).toBeNull();
    expect(result.grant.responseIncludesSecret).toBe(false);
    expect(result.grant.eventType).toBe('controller_grant');
    expect(result.grant.eventGrantId).toBe(result.grant.grantId);
  });

  test('controllerProof 绑定 session/network/MAS；缺失/错签/换 MAS 均拒绝且不消费', () => {
    expect(result.controllerProof.missingStatus).toBe(400);
    expect(result.controllerProof.missingError).toBe('bad_request');
    expect(result.controllerProof.wrongMasStatus).toBe(403);
    expect(result.controllerProof.wrongMasError).toBe('AUTH_INVALID');
    expect(result.controllerProof.wrongProofStatus).toBe(403);
    expect(result.controllerProof.wrongProofError).toBe('AUTH_INVALID');
    expect(result.controllerProof.retryStatus).toBe(201);
    expect(result.controllerProof.retryOk).toBe(true);
    expect(result.controllerProof.responseSessionId.length).toBeGreaterThan(0);
    expect(result.controllerProof.responseMasId).toMatch(/^[0-9a-f]{64}$/);
    expect(result.controllerProof.responseNetworkId).toMatch(/^[0-9a-f]{64}$/);
  });

  test('mobile-access（仅 mobile.access）验证手机 approval 后才 high-tier cosign + invite + join', () => {
    const r = result.mobileAccess;
    expect(r.tamperedStatus).toBe(403);
    expect(r.tamperedError).toBe('mobile_access_denied');
    expect(r.status).toBe(201);
    expect(r.ok).toBe(true);
    expect(r.approvalId).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.identityDeviceId).toMatch(/^[0-9a-f]{64}$/);
    expect(r.identityChainLength).toBeGreaterThan(0);
    expect(r.inviterDeviceId).toBe('device-A');
    expect(r.namespace).toBe('tasks');
    expect(r.securityApprovalInToken).toBe(true);
    expect(r.tokenNamespace).toBe('tasks');
    expect(r.tokenDigestMatches).toBe(true);
    expect(r.cosignDigestMatches).toBe(true);
    expect(r.cosignApprover).toBe('device-A');
    expect(r.cosignSignatureOk).toBe(true);
    expect(r.mobileProofPresent).toBe(true);
    expect(r.approvalEventCount).toBe(2);
  });

  test('revoke 后 mobile-access 拒绝（GRANT_REVOKED 路径）', () => {
    expect(result.revokedAccess.status).toBe(403);
    expect(result.revokedAccess.error).toBe('mobile_access_denied');
  });

  test('session 一次性、未知/过期拒绝、错误 secret 不消费', () => {
    expect(result.replay.status).toBe(409);
    expect(result.replay.error).toBe('PAIRING_CONSUMED');
    expect(result.unknown.status).toBe(410);
    expect(result.unknown.error).toBe('PAIRING_EXPIRED');
    expect(result.wrongSecret.status).toBe(403);
    expect(result.wrongSecret.error).toBe('PAIRING_SECRET_INVALID');
    expect(result.wrongSecret.leaksSecret).toBe(false);
    expect(result.wrongSecret.retryStatus).toBe(201);
    expect(result.wrongSecret.retryOk).toBe(true);
    expect(result.expired.status).toBe(410);
    expect(result.expired.error).toBe('PAIRING_EXPIRED');
  });

  test('本机身份/证书链暂不可用不消费 session；恢复后同一 session 可签发', () => {
    expect(result.identityPrecheck.unavailableStatus).toBe(409);
    expect(result.identityPrecheck.unavailableError).toBe('identity_unavailable');
    expect(result.identityPrecheck.chainInvalidStatus).toBe(409);
    expect(result.identityPrecheck.chainInvalidError).toBe('identity_unavailable');
    expect(result.identityPrecheck.retryStatus).toBe(201);
    expect(result.identityPrecheck.retryOk).toBe(true);
    expect(result.identityPrecheck.retryGrantId).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('忆云名读取失败不消费 session；恢复后同一 session 可签发', () => {
    expect(result.cloudPrecheck.unavailableStatus).toBe(409);
    expect(result.cloudPrecheck.unavailableError).toBe('cloud_name_unavailable');
    expect(result.cloudPrecheck.retryStatus).toBe(201);
    expect(result.cloudPrecheck.retryOk).toBe(true);
  });

  test('controller 公钥必须是 65 字节未压缩 P-256；错误不消费 session', () => {
    expect(result.keyValidation.shortStatus).toBe(400);
    expect(result.keyValidation.shortError).toBe('bad_request');
    expect(result.keyValidation.badPrefixStatus).toBe(400);
    expect(result.keyValidation.badPrefixError).toBe('bad_request');
    expect(result.keyValidation.retryStatus).toBe(201);
    expect(result.keyValidation.retryOk).toBe(true);
  });

  test('revoke 写 controller_revoke；无需显式 subject 时从 grant 事件解析', () => {
    expect(result.revoke.status).toBe(200);
    expect(result.revoke.ok).toBe(true);
    expect(result.revoke.subjectResolved).toBe(true);
    expect(result.revoke.eventType).toBe('controller_revoke');
    expect(result.revoke.revokedReason).toBe('revoked');
  });

  test('GET /admin/api/controllers/policy（mobile.access）读回 controllerGrants/controllerRevokes；撤销后校验 revoked', () => {
    expect(result.securityRead.status).toBe(200);
    expect(result.securityRead.grantsIsArray).toBe(true);
    expect(result.securityRead.grantsCount).toBeGreaterThan(0);
    expect(result.securityRead.grantPresent).toBe(true);
    expect(result.securityRead.revokesIsArray).toBe(true);
    expect(result.securityRead.revokesCount).toBeGreaterThan(0);
    expect(result.securityRead.revokedGrantRecordId).toBe(result.wrongSecret.retryGrantId);
    expect(result.securityRead.revokeSubject).toMatch(/^[0-9a-f]{64}$/);
    expect(result.securityRead.revokedReason).toBe('revoked');
    expect(result.securityRead.includesSecret).toBe(false);
  });

  test('GET /admin/api/controllers（memory.read）返回真实 grant 列表，不泄露 pairing secret', () => {
    expect(result.controllersRead.status).toBe(200);
    expect(result.controllersRead.ok).toBe(true);
    expect(result.controllersRead.isArray).toBe(true);
    expect(result.controllersRead.count).toBeGreaterThan(0);
    expect(result.controllersRead.firstGrantId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.controllersRead.revokedIsArray).toBe(true);
    expect(result.controllersRead.includesSecret).toBe(false);
  });

  test('policy 暴露 deviceRevokes；issuer device_revoke 使 grant 失效', () => {
    expect(result.deviceRevokePolicy.status).toBe(200);
    expect(result.deviceRevokePolicy.isArray).toBe(true);
    expect(result.deviceRevokePolicy.count).toBe(1);
    expect(result.deviceRevokePolicy.subject).toBe('device-B');
    expect(result.issuerRevoke.ok).toBe(false);
    expect(result.issuerRevoke.reason).toBe('revoked');
  });

  test('缺少 MAS 公共上下文时配对失败关闭，不生成未签名二维码', () => {
    expect(result.missingContext.status).toBe(409);
    expect(result.missingContext.error).toBe('PAIRING_CONTEXT_INCOMPLETE');
  });

  test('mobile.access 与 memory.admin 分离；缺 token 401；事件/文件不泄露 secret', () => {
    expect(result.auth.adminPolicyStatus).toBe(403);
    expect(result.auth.adminPolicyError).toBe('unauthorized');
    expect(result.auth.noTokenStatus).toBe(401);
    expect(result.auth.noTokenError).toBe('unauthorized');
    expect(result.leaks.secretInEvents).toBe(false);
    expect(result.leaks.fileHasWrongSecret).toBe(false);
  });
});

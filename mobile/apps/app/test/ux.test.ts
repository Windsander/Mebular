import assert from 'node:assert/strict';
import test from 'node:test';

import type { AccessRecord } from '../src/core/models';
import {
  accessStateLabel,
  accessUpdates,
  actionableAccess,
  awaitingAccess,
  taskStateLabel,
  taskStatusText,
} from '../src/core/labels';
import { DEFAULT_SETTINGS } from '../src/core/models';
import { pairingErrorText, t } from '../src/i18n';
import { normalizeSettings } from '../src/services/repositories';

function record(patch: Partial<AccessRecord>): AccessRecord {
  return {
    requestId: 'request-1',
    networkId: 'network-1',
    requesterName: 'Ada',
    fingerprint: '0000-0000-0000-0000',
    devicePublicKey: '00',
    nonce: '00',
    tier: 'medium',
    namespace: 'default',
    decision: 'approve',
    state: 'submitted',
    createdAt: 1,
    updatedAt: 1,
    expiresAt: 100,
    pendingSync: false,
    ...patch,
  };
}

test('pairing errors route to short, localized QR messages and never claim a queue', () => {
  assert.equal(
    pairingErrorText('zh', 'PAIRING_EXPIRED'),
    '二维码已过期，请在网络端重新生成后再扫描。',
  );
  assert.equal(pairingErrorText('zh', 'PAIRING_CONSUMED'), '二维码已被使用，请重新生成。');
  assert.equal(
    pairingErrorText('zh', 'PAIRING_SECRET_INVALID'),
    '二维码与网络不匹配，请确认来源后重新生成。',
  );
  assert.equal(pairingErrorText('zh', 'GRANT_INVALID'), '访问权限已失效，请重新配对。');
  assert.equal(pairingErrorText('en', 'GRANT_INVALID'), 'Access has expired. Pair the network again.');
  assert.equal(
    pairingErrorText('en', 'ACCESS_LINK'),
    'This is an access QR code. Handle it under Access requests.',
  );
  assert.equal(
    pairingErrorText('zh', 'NETWORK_UNREACHABLE'),
    '无法连接网络，请检查网络后重试。',
  );
  assert.doesNotMatch(pairingErrorText('zh', 'OFFLINE'), /排队/);
});

test('human error copy replaces protocol language on the main path', () => {
  assert.match(t('en', 'errors.AUTH_INVALID'), /verified/);
  assert.doesNotMatch(t('en', 'errors.AUTH_INVALID'), /signature/i);
  assert.doesNotMatch(t('en', 'errors.REPLAY'), /replay/i);
  assert.doesNotMatch(t('en', 'errors.KEY_UNAVAILABLE'), /hardware-backed/i);
  assert.doesNotMatch(t('en', 'errors.NO_TARGET'), /route/i);
  assert.doesNotMatch(t('en', 'errors.CLOCK_SKEW'), /window/i);
  assert.doesNotMatch(t('en', 'errors.TRANSPORT_UNAVAILABLE'), /transport/i);
  assert.match(t('zh', 'errors.OFFLINE'), /联网后发送/);
});

test('task and access state labels use explicit maps with a safe fallback', () => {
  assert.equal(taskStateLabel('zh', 'accepted'), '已受理');
  assert.equal(taskStateLabel('zh', 'running'), '执行中');
  assert.equal(taskStateLabel('zh', 'succeeded'), '已完成');
  assert.equal(taskStateLabel('zh', 'blocked'), '已暂停');
  assert.equal(taskStateLabel('en', 'running'), 'In progress');
  assert.equal(taskStateLabel('en', 'not-a-state'), 'Unknown');
  assert.equal(accessStateLabel('zh', 'submitted'), '待网络确认');
  assert.equal(accessStateLabel('en', 'issued'), 'Access granted');
  assert.equal(accessStateLabel('en', 'not-a-state'), 'Unknown');
});

test('pending semantics separate waiting-for-network from actionable requests', () => {
  const submitted = record({ requestId: 'submitted', state: 'submitted', updatedAt: 5 });
  const failed = record({ requestId: 'failed', state: 'failed', updatedAt: 7 });
  const expired = record({ requestId: 'expired', state: 'expired', updatedAt: 6 });
  const denied = record({ requestId: 'denied', decision: 'deny', state: 'denied', updatedAt: 8 });

  assert.deepEqual(actionableAccess([submitted, failed, expired]), []);
  assert.deepEqual(
    awaitingAccess([submitted, failed, expired]).map((item) => item.requestId),
    ['submitted'],
  );
  assert.deepEqual(
    accessUpdates([submitted, failed, expired, denied]).map((item) => item.requestId),
    ['failed', 'expired', 'submitted'],
  );
});

test('main-flow copy is explicit and free of protocol nouns', () => {
  assert.equal(t('zh', 'home.pendingTitle'), '等待网络确认');
  assert.equal(t('en', 'home.pendingEmpty'), 'No access requests in progress.');
  assert.equal(t('zh', 'access.emptyTitle'), '添加接入请求');
  assert.equal(t('en', 'access.scanAccess'), 'Scan QR code');
  assert.equal(t('zh', 'access.levelHint'), '批准后对方可加入，只批准认识的人。');
  assert.doesNotMatch(t('en', 'access.levelHint'), /namespace|TOTP/i);
  assert.equal(t('zh', 'tasks.intent'), '任务内容');
  assert.equal(t('en', 'tasks.submit'), 'Send task');
  assert.equal(t('zh', 'tasks.submittedMessage'), '任务已派发，等待网络受理。');
  assert.equal(t('en', 'tasks.capability'), 'Tag (optional)');
  assert.equal(t('zh', 'tasks.capabilityHint'), '一般不用填');
  assert.equal(t('en', 'access.denyTitle', { name: 'Ada' }), 'Deny access for Ada?');
  assert.equal(t('zh', 'access.denyAction'), '拒绝接入');
  assert.match(t('zh', 'access.denyBody'), /重新发起接入请求/);
  assert.equal(t('en', 'settings.revokeAction'), 'Remove here');
  assert.equal(t('zh', 'settings.revokeTitle', { name: 'Home' }), '移除 Home？');
  assert.doesNotMatch(t('en', 'settings.revokeNote'), /protocol|envelope/i);
});

test('low-risk auth defaults do not ask for biometrics or gate task actions', () => {
  assert.equal(DEFAULT_SETTINGS.biometricApprovals, false);
  assert.equal(DEFAULT_SETTINGS.biometricKeyProtection, false);
  assert.equal(normalizeSettings({}).biometricApprovals, false);
  assert.equal(normalizeSettings({}).biometricKeyProtection, false);
  assert.equal(normalizeSettings({ biometricApprovals: true }).biometricApprovals, true);
});

test('task status text never calls an online send offline', () => {
  const base = {
    localId: 'local-1',
    networkId: 'network-1',
    clientRequestId: 'client-1',
    intent: 'Ship it',
    state: 'submitted' as const,
    createdAt: 1,
    updatedAt: 1,
    pendingSync: false,
  };
  assert.equal(taskStatusText('en', base, 'healthy', 10), 'Awaiting network');
  assert.equal(
    taskStatusText('en', { ...base, pendingSync: true }, 'unreachable', 10),
    'Saved. Sends when online.',
  );
  assert.equal(
    taskStatusText('en', { ...base, pendingSync: true }, 'healthy', 10),
    'Sending…',
  );
});

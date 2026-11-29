// Strict per-kind envelope payload schemas. Unknown fields are rejected, not
// ignored, so a signed payload cannot smuggle alternate interpretations.
// See docs/MOBILE_CONTRACT.md §5.3, §8, §9 and §10.

import { MobileError } from './errors.js';
import { validateControllerGrantShape, validateDeviceCertificateShape } from './grant.js';
import { isNfcName } from './validation.js';
import type {
  AccessApproval,
  AccessListRequest,
  AccessListResponse,
  AccessRequestMessage,
  AccessRequestPayload,
  AccessStatus,
  ControllerGrant,
  EnvelopeKind,
  ErrorCode,
  MasAnnouncement,
  PairRequest,
  PairResponse,
  SecurityTier,
  SessionAck,
  SessionHello,
  TaskAccepted,
  TaskCancel,
  TaskListItem,
  TaskListRequest,
  TaskListResponse,
  TaskResult,
  TaskRetry,
  TaskState,
  TaskSubmit,
  TaskUpdate,
} from './types.js';

type JsonObject = Record<string, unknown>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/i;
const CAPABILITY_RE = /^[a-z][a-z0-9._-]{0,63}$/;

const TASK_STATES: ReadonlySet<string> = new Set<TaskState>([
  'submitted', 'accepted', 'running', 'blocked', 'succeeded', 'failed', 'cancelled',
]);
const ACCESS_STATES: ReadonlySet<string> = new Set<AccessStatus['state']>([
  'pending', 'approved', 'denied', 'issued', 'joined', 'failed',
]);
const ACCESS_DENIED_REASONS: ReadonlySet<string> = new Set(['user-denied', 'expired', 'policy']);
const SECURITY_TIERS: ReadonlySet<string> = new Set<SecurityTier>(['low', 'medium', 'high']);
const PRIORITIES: ReadonlySet<string> = new Set(['low', 'normal', 'high']);
const ERROR_CODES: ReadonlySet<string> = new Set<ErrorCode>([
  'BAD_REQUEST', 'VERSION_UNSUPPORTED', 'CAPABILITY_MISSING', 'AUTH_INVALID',
  'GRANT_INVALID', 'GRANT_EXPIRED', 'GRANT_REVOKED', 'SCOPE_DENIED', 'TIER_DENIED',
  'REPLAY', 'CLOCK_SKEW', 'PAIRING_EXPIRED', 'PAIRING_CONSUMED',
  'PAIRING_SECRET_INVALID', 'ACCESS_EXPIRED', 'ACCESS_DENIED', 'NO_TARGET',
  'NETWORK_UNREACHABLE', 'NOT_FOUND', 'INTERNAL',
]);

const SESSION_HELLO_FIELDS = new Set([
  'protocolVersion', 'appVersion', 'platform', 'capabilities', 'networkId', 'sentAt', 'serverTime',
]);
const SESSION_ACK_FIELDS = new Set(['ackId', 'inReplyTo']);
const PAIR_REQUEST_FIELDS = new Set([
  'sessionId', 'secret', 'networkId', 'masId', 'controller', 'controllerProof',
]);
const PAIR_CONTROLLER_FIELDS = new Set([
  'id', 'signPublicKey', 'encPublicKey', 'platform', 'name', 'appVersion', 'protocolVersion',
]);
const PAIR_PROOF_FIELDS = new Set(['sigAlg', 'signature']);
const PAIR_RESPONSE_FIELDS = new Set(['sessionId', 'grant']);
const ACCESS_REQUEST_MESSAGE_FIELDS = new Set(['request', 'approval']);
const ACCESS_REQUEST_FIELDS = new Set([
  'v', 'type', 'requestId', 'device', 'response', 'networkHint', 'nonce',
  'issuedAt', 'expiresAt', 'sigAlg', 'signature',
]);
const ACCESS_DEVICE_FIELDS = new Set(['id', 'publicKey', 'name', 'platform']);
const ACCESS_RESPONSE_FIELDS = new Set(['publicKey', 'relayUrl', 'topicId', 'topicToken']);
const ACCESS_NETWORK_HINT_FIELDS = new Set(['id', 'name']);
const ACCESS_APPROVAL_FIELDS = new Set([
  'grantId', 'requestHash', 'decision', 'tier', 'namespace', 'nonce', 'ts', 'sigAlg', 'signature',
]);
const ACCESS_GRANTED_FIELDS = new Set([
  'requestId', 'network', 'namespace', 'tier', 'identity', 'securityApproval', 'inviter', 'issuedAt',
]);
const ACCESS_NETWORK_FIELDS = new Set(['id', 'name', 'masterPublicKey']);
const ACCESS_IDENTITY_FIELDS = new Set(['deviceId', 'certificate', 'certificateChain']);
const ACCESS_SECURITY_APPROVAL_FIELDS = new Set(['approvalId', 'nonce', 'initiator', 'cosign']);
const JOIN_COSIGN_FIELDS = new Set([
  'v', 'op', 'approver', 'approverCertificateChain', 'approvalId', 'digest',
  'pairingCode', 'issuedAt', 'expiresAt', 'signature', 'nonce',
]);
const ACCESS_INVITER_FIELDS = new Set(['deviceId', 'multiaddrs']);
const ACCESS_DENIED_FIELDS = new Set(['requestId', 'reason']);
const ACCESS_STATUS_FIELDS = new Set(['requestId', 'state', 'reason', 'updatedAt']);
const ACCESS_LIST_FIELDS = new Set(['state', 'limit']);
const ACCESS_LIST_RESPONSE_FIELDS = new Set(['requests']);
const TASK_SUBMIT_FIELDS = new Set(['clientRequestId', 'intent', 'capability', 'priority', 'deadline']);
const TASK_ACCEPTED_FIELDS = new Set(['clientRequestId', 'taskId', 'deduped']);
const TASK_UPDATE_FIELDS = new Set(['taskId', 'state', 'summary', 'updatedAt']);
const TASK_RESULT_FIELDS = new Set(['taskId', 'state', 'result', 'artifacts', 'completedAt']);
const TASK_ARTIFACT_FIELDS = new Set(['name', 'mimeType', 'size', 'ref']);
const TASK_LIST_FIELDS = new Set(['state', 'since', 'limit']);
const TASK_LIST_RESPONSE_FIELDS = new Set(['tasks']);
const TASK_LIST_ITEM_FIELDS = new Set(['taskId', 'clientRequestId', 'state', 'intent', 'updatedAt']);
const TASK_CANCEL_FIELDS = new Set(['taskId', 'reason']);
const TASK_RETRY_FIELDS = new Set(['taskId', 'clientRequestId']);
const MAS_ANNOUNCE_FIELDS = new Set(['mas', 'issuedAt', 'signature']);
const MAS_REF_FIELDS = new Set(['id', 'signPublicKey', 'encPublicKey', 'relayUrls', 'topicId']);
const ERROR_FIELDS = new Set(['code', 'message', 'retryable', 'details']);

function isRecord(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

class Validator {
  constructor(private readonly kind: EnvelopeKind) {}

  fail(path: string, message: string): never {
    const where = path.length === 0 ? `${this.kind} payload` : `${this.kind} payload.${path}`;
    throw new MobileError('BAD_REQUEST', `${where} ${message}`);
  }

  record(value: unknown, path: string): JsonObject {
    if (!isRecord(value)) this.fail(path, 'must be an object');
    return value;
  }

  keys(value: JsonObject, allowed: ReadonlySet<string>, path: string): void {
    for (const key of Object.keys(value)) {
      if (!allowed.has(key)) this.fail(path, `has unknown field: ${key}`);
    }
  }

  string(
    value: unknown,
    path: string,
    options: { min?: number; max?: number; pattern?: RegExp; allowEmpty?: boolean } = {},
  ): string {
    if (typeof value !== 'string') this.fail(path, 'must be a string');
    const min = options.allowEmpty === true ? 0 : (options.min ?? 1);
    const max = options.max ?? 4096;
    if (value.length < min || value.length > max) this.fail(path, `must be ${min}-${max} chars`);
    if (options.pattern !== undefined && !options.pattern.test(value)) this.fail(path, 'has an invalid format');
    return value;
  }

  optionalString(
    value: unknown,
    path: string,
    options: { min?: number; max?: number; pattern?: RegExp; allowEmpty?: boolean } = {},
  ): string | undefined {
    if (value === undefined) return undefined;
    return this.string(value, path, options);
  }

  uuid(value: unknown, path: string): string {
    const text = this.string(value, path, { min: 36, max: 36 });
    if (!UUID_RE.test(text)) this.fail(path, 'must be a UUID v4');
    return text;
  }

  optionalUuid(value: unknown, path: string): string | undefined {
    if (value === undefined) return undefined;
    return this.uuid(value, path);
  }

  hex64(value: unknown, path: string): string {
    const text = this.string(value, path, { min: 64, max: 64 });
    if (!HEX64_RE.test(text)) this.fail(path, 'must be 64 hex chars');
    return text;
  }

  optionalHex64(value: unknown, path: string): string | undefined {
    if (value === undefined) return undefined;
    return this.hex64(value, path);
  }

  name(value: unknown, path: string): string {
    if (!isNfcName(value)) this.fail(path, 'must be an NFC string of 1-64 chars');
    return value;
  }

  optionalName(value: unknown, path: string): string | undefined {
    if (value === undefined) return undefined;
    return this.name(value, path);
  }

  integer(value: unknown, path: string, options: { min?: number; max?: number } = {}): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) this.fail(path, 'must be a safe integer');
    const min = options.min ?? 1;
    const max = options.max ?? Number.MAX_SAFE_INTEGER;
    if (value < min || value > max) this.fail(path, `must be ${min}-${max}`);
    return value;
  }

  optionalInteger(value: unknown, path: string, options: { min?: number; max?: number } = {}): number | undefined {
    if (value === undefined) return undefined;
    return this.integer(value, path, options);
  }

  boolean(value: unknown, path: string): boolean {
    if (typeof value !== 'boolean') this.fail(path, 'must be a boolean');
    return value;
  }

  optionalBoolean(value: unknown, path: string): boolean | undefined {
    if (value === undefined) return undefined;
    return this.boolean(value, path);
  }

  enum<T extends string>(value: unknown, allowed: ReadonlySet<string>, path: string): T {
    if (typeof value !== 'string' || !allowed.has(value)) this.fail(path, 'has an unsupported value');
    return value as T;
  }

  optionalEnum<T extends string>(value: unknown, allowed: ReadonlySet<string>, path: string): T | undefined {
    if (value === undefined) return undefined;
    return this.enum<T>(value, allowed, path);
  }

  array(value: unknown, path: string, max = 200): unknown[] {
    if (!Array.isArray(value)) this.fail(path, 'must be an array');
    if (value.length > max) this.fail(path, `must have at most ${max} entries`);
    return value;
  }

  object(value: unknown, allowed: ReadonlySet<string>, path: string): JsonObject {
    const record = this.record(value, path);
    this.keys(record, allowed, path);
    return record;
  }

  optionalObject(value: unknown, allowed: ReadonlySet<string>, path: string): JsonObject | undefined {
    if (value === undefined) return undefined;
    return this.object(value, allowed, path);
  }

  certificate(value: unknown, path: string): void {
    if (!validateDeviceCertificateShape(value)) this.fail(path, 'must be a valid device certificate');
  }

  certificateChain(value: unknown, path: string): void {
    const chain = this.array(value, path, 5);
    if (chain.length === 0) this.fail(path, 'must not be empty');
    chain.forEach((entry, index) => this.certificate(entry, `${path}[${index}]`));
  }

  grant(value: unknown, path: string): ControllerGrant {
    if (!validateControllerGrantShape(value)) this.fail(path, 'must be a valid ControllerGrant');
    return value;
  }
}

function sessionHello(v: Validator, payload: unknown): void {
  const o = v.object(payload, SESSION_HELLO_FIELDS, '');
  if (o.protocolVersion !== 1) v.fail('protocolVersion', 'must be 1');
  v.string(o.appVersion, 'appVersion', { max: 128 });
  v.enum(o.platform, new Set(['ios', 'android', 'mas']), 'platform');
  const capabilities = v.array(o.capabilities, 'capabilities', 64);
  capabilities.forEach((capability, index) => v.string(capability, `capabilities[${index}]`, { max: 64 }));
  v.hex64(o.networkId, 'networkId');
  v.integer(o.sentAt, 'sentAt');
  v.optionalInteger(o.serverTime, 'serverTime');
}

function sessionAck(v: Validator, payload: unknown): void {
  const o = v.object(payload, SESSION_ACK_FIELDS, '');
  v.string(o.ackId, 'ackId', { max: 128 });
  v.string(o.inReplyTo, 'inReplyTo', { max: 128 });
}

function pairRequest(v: Validator, payload: unknown): void {
  const o = v.object(payload, PAIR_REQUEST_FIELDS, '');
  v.uuid(o.sessionId, 'sessionId');
  v.string(o.secret, 'secret', { max: 128 });
  v.hex64(o.networkId, 'networkId');
  v.string(o.masId, 'masId', { max: 128 });
  const controller = v.object(o.controller, PAIR_CONTROLLER_FIELDS, 'controller');
  v.hex64(controller.id, 'controller.id');
  v.string(controller.signPublicKey, 'controller.signPublicKey');
  v.string(controller.encPublicKey, 'controller.encPublicKey');
  v.enum(controller.platform, new Set(['ios', 'android']), 'controller.platform');
  v.name(controller.name, 'controller.name');
  v.string(controller.appVersion, 'controller.appVersion', { max: 128 });
  if (controller.protocolVersion !== 1) v.fail('controller.protocolVersion', 'must be 1');
  const proof = v.object(o.controllerProof, PAIR_PROOF_FIELDS, 'controllerProof');
  if (proof.sigAlg !== 'P256-SHA256') v.fail('controllerProof.sigAlg', 'must be P256-SHA256');
  v.string(proof.signature, 'controllerProof.signature');
}

function pairResponse(v: Validator, payload: unknown): void {
  const o = v.object(payload, PAIR_RESPONSE_FIELDS, '');
  v.uuid(o.sessionId, 'sessionId');
  v.grant(o.grant, 'grant');
}

function accessRequestPayload(v: Validator, payload: unknown): AccessRequestPayload {
  const o = v.object(payload, ACCESS_REQUEST_FIELDS, 'request');
  if (o.v !== 1) v.fail('request.v', 'must be 1');
  if (o.type !== 'access') v.fail('request.type', 'must be access');
  v.uuid(o.requestId, 'request.requestId');
  const device = v.object(o.device, ACCESS_DEVICE_FIELDS, 'request.device');
  v.hex64(device.id, 'request.device.id');
  v.hex64(device.publicKey, 'request.device.publicKey');
  v.name(device.name, 'request.device.name');
  v.optionalString(device.platform, 'request.device.platform', { max: 64 });
  const response = v.object(o.response, ACCESS_RESPONSE_FIELDS, 'request.response');
  v.string(response.publicKey, 'request.response.publicKey');
  v.string(response.relayUrl, 'request.response.relayUrl', { max: 2048 });
  v.string(response.topicId, 'request.response.topicId', { max: 128 });
  if (response.topicToken !== undefined && (typeof response.topicToken !== 'string' || !/^[A-Za-z0-9._~-]{8,512}$/.test(response.topicToken))) {
    v.fail('request.response.topicToken', 'must be 8-512 safe characters');
  }
  const hint = v.optionalObject(o.networkHint, ACCESS_NETWORK_HINT_FIELDS, 'request.networkHint');
  if (hint !== undefined) {
    v.optionalHex64(hint.id, 'request.networkHint.id');
    v.optionalName(hint.name, 'request.networkHint.name');
  }
  v.string(o.nonce, 'request.nonce');
  v.integer(o.issuedAt, 'request.issuedAt');
  v.integer(o.expiresAt, 'request.expiresAt');
  if (o.sigAlg !== 'Ed25519') v.fail('request.sigAlg', 'must be Ed25519');
  v.string(o.signature, 'request.signature');
  return payload as AccessRequestPayload;
}

function accessApproval(v: Validator, payload: unknown): AccessApproval {
  const o = v.object(payload, ACCESS_APPROVAL_FIELDS, 'approval');
  v.string(o.grantId, 'approval.grantId', { max: 128 });
  v.hex64(o.requestHash, 'approval.requestHash');
  v.enum(o.decision, new Set(['approve', 'deny']), 'approval.decision');
  v.enum<SecurityTier>(o.tier, SECURITY_TIERS, 'approval.tier');
  v.string(o.namespace, 'approval.namespace', { max: 128 });
  v.string(o.nonce, 'approval.nonce');
  v.integer(o.ts, 'approval.ts');
  if (o.sigAlg !== 'P256-SHA256') v.fail('approval.sigAlg', 'must be P256-SHA256');
  v.string(o.signature, 'approval.signature');
  return payload as AccessApproval;
}

function accessRequest(v: Validator, payload: unknown): AccessRequestMessage {
  const o = v.object(payload, ACCESS_REQUEST_MESSAGE_FIELDS, '');
  accessRequestPayload(v, o.request);
  accessApproval(v, o.approval);
  return payload as AccessRequestMessage;
}

function accessGranted(v: Validator, payload: unknown): void {
  const o = v.object(payload, ACCESS_GRANTED_FIELDS, '');
  v.uuid(o.requestId, 'requestId');
  const network = v.object(o.network, ACCESS_NETWORK_FIELDS, 'network');
  v.hex64(network.id, 'network.id');
  v.name(network.name, 'network.name');
  v.string(network.masterPublicKey, 'network.masterPublicKey');
  v.string(o.namespace, 'namespace', { max: 128 });
  v.enum<SecurityTier>(o.tier, SECURITY_TIERS, 'tier');
  const identity = v.object(o.identity, ACCESS_IDENTITY_FIELDS, 'identity');
  v.hex64(identity.deviceId, 'identity.deviceId');
  v.certificate(identity.certificate, 'identity.certificate');
  v.certificateChain(identity.certificateChain, 'identity.certificateChain');
  const securityApproval = v.optionalObject(o.securityApproval, ACCESS_SECURITY_APPROVAL_FIELDS, 'securityApproval');
  if (securityApproval !== undefined) {
    v.string(securityApproval.approvalId, 'securityApproval.approvalId', { max: 128 });
    v.string(securityApproval.nonce, 'securityApproval.nonce');
    v.string(securityApproval.initiator, 'securityApproval.initiator');
    const cosign = v.optionalObject(securityApproval.cosign, JOIN_COSIGN_FIELDS, 'securityApproval.cosign');
    if (cosign !== undefined) {
      if (cosign.v !== 1) v.fail('securityApproval.cosign.v', 'must be 1');
      if (cosign.op !== 'join') v.fail('securityApproval.cosign.op', 'must be join');
      v.string(cosign.approver, 'securityApproval.cosign.approver');
      v.certificateChain(cosign.approverCertificateChain, 'securityApproval.cosign.approverCertificateChain');
      v.string(cosign.approvalId, 'securityApproval.cosign.approvalId', { max: 128 });
      v.string(cosign.digest, 'securityApproval.cosign.digest');
      v.string(cosign.pairingCode, 'securityApproval.cosign.pairingCode', { max: 128 });
      v.optionalString(cosign.nonce, 'securityApproval.cosign.nonce');
      v.integer(cosign.issuedAt, 'securityApproval.cosign.issuedAt');
      v.integer(cosign.expiresAt, 'securityApproval.cosign.expiresAt');
      v.string(cosign.signature, 'securityApproval.cosign.signature');
    }
  }
  const inviter = v.object(o.inviter, ACCESS_INVITER_FIELDS, 'inviter');
  v.string(inviter.deviceId, 'inviter.deviceId');
  const multiaddrs = v.array(inviter.multiaddrs, 'inviter.multiaddrs', 32);
  multiaddrs.forEach((entry, index) => v.string(entry, `inviter.multiaddrs[${index}]`, { max: 512 }));
  v.integer(o.issuedAt, 'issuedAt');
}

function accessDenied(v: Validator, payload: unknown): void {
  const o = v.object(payload, ACCESS_DENIED_FIELDS, '');
  v.uuid(o.requestId, 'requestId');
  v.enum(o.reason, ACCESS_DENIED_REASONS, 'reason');
}

function accessStatus(v: Validator, payload: unknown, path = ''): AccessStatus {
  const o = v.object(payload, ACCESS_STATUS_FIELDS, path);
  v.uuid(o.requestId, path.length === 0 ? 'requestId' : `${path}.requestId`);
  v.enum(o.state, ACCESS_STATES, path.length === 0 ? 'state' : `${path}.state`);
  v.optionalString(o.reason, path.length === 0 ? 'reason' : `${path}.reason`, { max: 512 });
  v.integer(o.updatedAt, path.length === 0 ? 'updatedAt' : `${path}.updatedAt`);
  return payload as AccessStatus;
}

function accessList(v: Validator, payload: unknown): AccessListRequest {
  const o = v.object(payload, ACCESS_LIST_FIELDS, '');
  v.optionalEnum(o.state, ACCESS_STATES, 'state');
  v.optionalInteger(o.limit, 'limit', { min: 1, max: 200 });
  return payload as AccessListRequest;
}

function accessListResponse(v: Validator, payload: unknown): AccessListResponse {
  const o = v.object(payload, ACCESS_LIST_RESPONSE_FIELDS, '');
  const requests = v.array(o.requests, 'requests', 200);
  requests.forEach((entry, index) => accessStatus(v, entry, `requests[${index}]`));
  return payload as AccessListResponse;
}

function taskSubmit(v: Validator, payload: unknown): TaskSubmit {
  const o = v.object(payload, TASK_SUBMIT_FIELDS, '');
  v.uuid(o.clientRequestId, 'clientRequestId');
  v.string(o.intent, 'intent', { max: 8000 });
  v.optionalString(o.capability, 'capability', { max: 64, pattern: CAPABILITY_RE });
  v.optionalEnum(o.priority, PRIORITIES, 'priority');
  v.optionalInteger(o.deadline, 'deadline');
  return payload as TaskSubmit;
}

function taskAccepted(v: Validator, payload: unknown): TaskAccepted {
  const o = v.object(payload, TASK_ACCEPTED_FIELDS, '');
  v.uuid(o.clientRequestId, 'clientRequestId');
  v.string(o.taskId, 'taskId', { max: 128 });
  v.optionalBoolean(o.deduped, 'deduped');
  return payload as TaskAccepted;
}

function taskUpdate(v: Validator, payload: unknown): TaskUpdate {
  const o = v.object(payload, TASK_UPDATE_FIELDS, '');
  v.string(o.taskId, 'taskId', { max: 128 });
  v.enum<TaskState>(o.state, TASK_STATES, 'state');
  v.optionalString(o.summary, 'summary', { max: 8000 });
  v.integer(o.updatedAt, 'updatedAt');
  return payload as TaskUpdate;
}

function taskResult(v: Validator, payload: unknown): TaskResult {
  const o = v.object(payload, TASK_RESULT_FIELDS, '');
  v.string(o.taskId, 'taskId', { max: 128 });
  v.enum<TaskState>(o.state, TASK_STATES, 'state');
  v.string(o.result, 'result', { allowEmpty: true, max: 100_000 });
  const artifacts = o.artifacts === undefined ? undefined : v.array(o.artifacts, 'artifacts', 64);
  artifacts?.forEach((entry, index) => {
    const artifact = v.object(entry, TASK_ARTIFACT_FIELDS, `artifacts[${index}]`);
    v.string(artifact.name, `artifacts[${index}].name`, { max: 256 });
    v.string(artifact.mimeType, `artifacts[${index}].mimeType`, { max: 256 });
    v.integer(artifact.size, `artifacts[${index}].size`, { min: 0 });
    v.string(artifact.ref, `artifacts[${index}].ref`, { max: 2048 });
  });
  v.integer(o.completedAt, 'completedAt');
  return payload as TaskResult;
}

function taskList(v: Validator, payload: unknown): TaskListRequest {
  const o = v.object(payload, TASK_LIST_FIELDS, '');
  v.optionalEnum(o.state, TASK_STATES, 'state');
  v.optionalInteger(o.since, 'since');
  v.optionalInteger(o.limit, 'limit', { min: 1, max: 200 });
  return payload as TaskListRequest;
}

function taskListResponse(v: Validator, payload: unknown): TaskListResponse {
  const o = v.object(payload, TASK_LIST_RESPONSE_FIELDS, '');
  const tasks = v.array(o.tasks, 'tasks', 200);
  tasks.forEach((entry, index) => {
    const path = `tasks[${index}]`;
    const item = v.object(entry, TASK_LIST_ITEM_FIELDS, path);
    v.string(item.taskId, `${path}.taskId`, { max: 128 });
    v.uuid(item.clientRequestId, `${path}.clientRequestId`);
    v.enum(item.state, TASK_STATES, `${path}.state`);
    v.string(item.intent, `${path}.intent`, { max: 8000 });
    v.integer(item.updatedAt, `${path}.updatedAt`);
  });
  return payload as TaskListResponse;
}

function taskCancel(v: Validator, payload: unknown): TaskCancel {
  const o = v.object(payload, TASK_CANCEL_FIELDS, '');
  v.string(o.taskId, 'taskId', { max: 128 });
  v.optionalString(o.reason, 'reason', { max: 8000 });
  return payload as TaskCancel;
}

function taskRetry(v: Validator, payload: unknown): TaskRetry {
  const o = v.object(payload, TASK_RETRY_FIELDS, '');
  v.string(o.taskId, 'taskId', { max: 128 });
  v.uuid(o.clientRequestId, 'clientRequestId');
  return payload as TaskRetry;
}

function masAnnounce(v: Validator, payload: unknown): MasAnnouncement {
  const o = v.object(payload, MAS_ANNOUNCE_FIELDS, '');
  const mas = v.object(o.mas, MAS_REF_FIELDS, 'mas');
  v.string(mas.id, 'mas.id');
  v.string(mas.signPublicKey, 'mas.signPublicKey');
  v.string(mas.encPublicKey, 'mas.encPublicKey');
  const relayUrls = v.array(mas.relayUrls, 'mas.relayUrls', 8);
  relayUrls.forEach((entry, index) => v.string(entry, `mas.relayUrls[${index}]`, { max: 2048 }));
  v.string(mas.topicId, 'mas.topicId', { max: 128 });
  v.integer(o.issuedAt, 'issuedAt');
  v.string(o.signature, 'signature');
  return payload as MasAnnouncement;
}

function errorPayload(v: Validator, payload: unknown): void {
  const o = v.object(payload, ERROR_FIELDS, '');
  v.enum(o.code, ERROR_CODES, 'code');
  v.string(o.message, 'message', { allowEmpty: true, max: 4096 });
  v.boolean(o.retryable, 'retryable');
  if (o.details !== undefined) v.record(o.details, 'details');
}

/**
 * Strict shape validation for an opened envelope payload. It intentionally does
 * not re-run authorization/TTL/signature rules: those belong to the protocol
 * handlers that have the session and policy context. Unknown keys are rejected
 * at every signed object level.
 */
export function validateEnvelopePayload(kind: EnvelopeKind, payload: unknown): void {
  try {
    const v = new Validator(kind);
    switch (kind) {
      case 'session.hello': sessionHello(v, payload); return;
      case 'session.ack': sessionAck(v, payload); return;
      case 'pair.request': pairRequest(v, payload); return;
      case 'pair.response': pairResponse(v, payload); return;
      case 'access.request': accessRequest(v, payload); return;
      case 'access.granted': accessGranted(v, payload); return;
      case 'access.denied': accessDenied(v, payload); return;
      case 'access.list': accessList(v, payload); return;
      case 'access.list.response': accessListResponse(v, payload); return;
      case 'access.status': accessStatus(v, payload); return;
      case 'task.submit': taskSubmit(v, payload); return;
      case 'task.accepted': taskAccepted(v, payload); return;
      case 'task.update': taskUpdate(v, payload); return;
      case 'task.result': taskResult(v, payload); return;
      case 'task.list': taskList(v, payload); return;
      case 'task.list.response': taskListResponse(v, payload); return;
      case 'task.cancel': taskCancel(v, payload); return;
      case 'task.retry': taskRetry(v, payload); return;
      case 'mas.announce': masAnnounce(v, payload); return;
      case 'error': errorPayload(v, payload); return;
      default:
        throw new MobileError('VERSION_UNSUPPORTED', 'unknown envelope kind');
    }
  } catch (error) {
    if (error instanceof MobileError) throw error;
    throw new MobileError('BAD_REQUEST', `${String(kind)} payload is invalid`);
  }
}

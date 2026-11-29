import type {
  AccessDenied,
  AccessGranted,
  AccessStatus,
  ControllerGrant,
  MobileErrorPayload,
  PairResponse,
  SessionHello,
  TaskAccepted,
  TaskListItem,
  TaskResult,
  TaskState,
  TaskUpdate,
} from '@mebular/mobile-protocol';

import { AppError } from '../core/errors';

const TASK_STATES: readonly TaskState[] = [
  'submitted',
  'accepted',
  'running',
  'blocked',
  'succeeded',
  'failed',
  'cancelled',
];

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AppError('BAD_REQUEST', `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new AppError('BAD_REQUEST', `${label} must be a non-empty string`);
  }
  return value;
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return string(value, label);
}

function integer(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new AppError('BAD_REQUEST', `${label} must be a safe integer`);
  }
  return value;
}

function taskState(value: unknown): TaskState {
  if (typeof value !== 'string' || !TASK_STATES.includes(value as TaskState)) {
    throw new AppError('BAD_REQUEST', 'Unknown task state');
  }
  return value as TaskState;
}

export function parsePairResponse(payload: unknown): PairResponse {
  const value = record(payload, 'Pair response');
  return {
    sessionId: string(value.sessionId, 'sessionId'),
    grant: parseControllerGrant(value.grant),
  };
}

export function parseControllerGrant(value: unknown): ControllerGrant {
  const grant = record(value, 'Controller grant');
  if (grant.v !== 1) throw new AppError('BAD_REQUEST', 'Unsupported controller grant version');
  const network = record(grant.network, 'Grant network');
  const subject = record(grant.subject, 'Grant subject');
  const issuer = record(grant.issuer, 'Grant issuer');
  if (!Array.isArray(issuer.certificateChain) || issuer.certificateChain.length === 0) {
    throw new AppError('BAD_REQUEST', 'Grant issuer chain is missing');
  }
  if (!Array.isArray(grant.scope) || grant.scope.some((entry) => typeof entry !== 'string')) {
    throw new AppError('BAD_REQUEST', 'Grant scope is invalid');
  }
  if (!['low', 'medium', 'high'].includes(String(grant.maxSecurityTier))) {
    throw new AppError('BAD_REQUEST', 'Grant security tier is invalid');
  }
  if (!['ios', 'android'].includes(String(subject.platform))) {
    throw new AppError('BAD_REQUEST', 'Grant subject platform is invalid');
  }
  return {
    v: 1,
    grantId: string(grant.grantId, 'Grant id'),
    network: {
      id: string(network.id, 'Network id'),
      name: string(network.name, 'Network name'),
      masterPublicKey: string(network.masterPublicKey, 'Network master key'),
    },
    subject: {
      id: string(subject.id, 'Subject id'),
      signPublicKey: string(subject.signPublicKey, 'Subject signing key'),
      encPublicKey: string(subject.encPublicKey, 'Subject encryption key'),
      platform: subject.platform as 'ios' | 'android',
      name: string(subject.name, 'Subject name'),
    },
    issuer: {
      deviceId: string(issuer.deviceId, 'Issuer id'),
      certificateChain: issuer.certificateChain as ControllerGrant['issuer']['certificateChain'],
    },
    scope: grant.scope as ControllerGrant['scope'],
    maxSecurityTier: grant.maxSecurityTier as ControllerGrant['maxSecurityTier'],
    issuedAt: integer(grant.issuedAt, 'Grant issuedAt'),
    expiresAt: integer(grant.expiresAt, 'Grant expiresAt'),
    nonce: string(grant.nonce, 'Grant nonce'),
    sigAlg: 'Ed25519',
    signature: string(grant.signature, 'Grant signature'),
  };
}

export function parseErrorPayload(payload: unknown): MobileErrorPayload {
  const value = record(payload, 'Error payload');
  const retryable = value.retryable;
  if (typeof retryable !== 'boolean') throw new AppError('BAD_REQUEST', 'Error retryable flag is invalid');
  return {
    code: string(value.code, 'Error code') as MobileErrorPayload['code'],
    message: string(value.message, 'Error message'),
    retryable,
    ...(value.details !== undefined ? { details: record(value.details, 'Error details') } : {}),
  };
}

export function parseTaskAccepted(payload: unknown): TaskAccepted {
  const value = record(payload, 'Task accepted');
  return {
    clientRequestId: string(value.clientRequestId, 'clientRequestId'),
    taskId: string(value.taskId, 'taskId'),
    ...(typeof value.deduped === 'boolean' ? { deduped: value.deduped } : {}),
  };
}

export function parseTaskUpdate(payload: unknown): TaskUpdate {
  const value = record(payload, 'Task update');
  return {
    taskId: string(value.taskId, 'taskId'),
    state: taskState(value.state),
    summary: optionalString(value.summary, 'summary'),
    updatedAt: integer(value.updatedAt, 'updatedAt'),
  };
}

export function parseTaskResult(payload: unknown): TaskResult {
  const value = record(payload, 'Task result');
  if (!Array.isArray(value.artifacts) && value.artifacts !== undefined) {
    throw new AppError('BAD_REQUEST', 'Task artifacts are invalid');
  }
  return {
    taskId: string(value.taskId, 'taskId'),
    state: taskState(value.state),
    result: typeof value.result === 'string' ? value.result : '',
    artifacts: value.artifacts as TaskResult['artifacts'],
    completedAt: integer(value.completedAt, 'completedAt'),
  };
}

export function parseTaskList(payload: unknown): TaskListItem[] {
  const value = record(payload, 'Task list');
  if (!Array.isArray(value.tasks)) throw new AppError('BAD_REQUEST', 'Task list items are missing');
  return value.tasks.map((entry) => {
    const item = record(entry, 'Task list item');
    return {
      taskId: string(item.taskId, 'taskId'),
      clientRequestId: string(item.clientRequestId, 'clientRequestId'),
      state: taskState(item.state),
      intent: string(item.intent, 'intent'),
      updatedAt: integer(item.updatedAt, 'updatedAt'),
    };
  });
}

export function parseAccessList(payload: unknown): AccessStatus[] {
  const value = record(payload, 'Access list');
  if (!Array.isArray(value.requests)) {
    throw new AppError('BAD_REQUEST', 'Access list requests are missing');
  }
  return value.requests.map((entry) => parseAccessStatus(entry));
}

export function parseAccessStatus(payload: unknown): AccessStatus {
  const value = record(payload, 'Access status');
  const state = String(value.state);
  if (!['pending', 'approved', 'denied', 'issued', 'joined', 'failed'].includes(state)) {
    throw new AppError('BAD_REQUEST', 'Unknown access state');
  }
  return {
    requestId: string(value.requestId, 'requestId'),
    state: state as AccessStatus['state'],
    reason: optionalString(value.reason, 'reason'),
    updatedAt: integer(value.updatedAt, 'updatedAt'),
  };
}

export function parseAccessDenied(payload: unknown): AccessDenied {
  const value = record(payload, 'Access denied');
  const reason = String(value.reason);
  if (!['user-denied', 'expired', 'policy'].includes(reason)) {
    throw new AppError('BAD_REQUEST', 'Unknown access denial reason');
  }
  return {
    requestId: string(value.requestId, 'requestId'),
    reason: reason as AccessDenied['reason'],
  };
}

export function parseAccessGranted(payload: unknown): AccessGranted {
  const value = record(payload, 'Access granted');
  string(value.requestId, 'requestId');
  return value as unknown as AccessGranted;
}

export function parseSessionHello(payload: unknown): SessionHello {
  const value = record(payload, 'Session hello');
  if (value.protocolVersion !== 1) throw new AppError('VERSION_UNSUPPORTED', 'Protocol version is unsupported');
  if (!Array.isArray(value.capabilities) || value.capabilities.some((entry) => typeof entry !== 'string')) {
    throw new AppError('BAD_REQUEST', 'Session capabilities are invalid');
  }
  return {
    protocolVersion: 1,
    appVersion: string(value.appVersion, 'appVersion'),
    platform: value.platform as SessionHello['platform'],
    capabilities: value.capabilities as string[],
    networkId: string(value.networkId, 'networkId'),
    sentAt: integer(value.sentAt, 'sentAt'),
    ...(value.serverTime !== undefined ? { serverTime: integer(value.serverTime, 'serverTime') } : {}),
  };
}

export function parseSessionAck(payload: unknown): { ackId: string; inReplyTo: string } {
  const value = record(payload, 'Session ack');
  return {
    ackId: string(value.ackId, 'ackId'),
    inReplyTo: string(value.inReplyTo, 'inReplyTo'),
  };
}

export function parseMasAnnounce(payload: unknown): {
  mas: { id: string; signPublicKey: string; encPublicKey: string; relayUrls: string[]; topicId: string };
  issuedAt: number;
  signature: string;
} {
  const value = record(payload, 'Network announcement');
  const mas = record(value.mas, 'Announced network service');
  if (!Array.isArray(mas.relayUrls) || mas.relayUrls.some((entry) => typeof entry !== 'string')) {
    throw new AppError('BAD_REQUEST', 'Announced relay list is invalid');
  }
  return {
    mas: {
      id: string(mas.id, 'Announced id'),
      signPublicKey: string(mas.signPublicKey, 'Announced signing key'),
      encPublicKey: string(mas.encPublicKey, 'Announced encryption key'),
      relayUrls: mas.relayUrls as string[],
      topicId: string(mas.topicId, 'Announced topic'),
    },
    issuedAt: integer(value.issuedAt, 'issuedAt'),
    signature: string(value.signature, 'signature'),
  };
}

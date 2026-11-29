import type {
  AccessApproval,
  AccessRequestPayload,
  AccessRequestMessage,
  EnvelopeKind,
  TaskSubmit,
} from '@mebular/mobile-protocol';

export type Command =
  | {
      type: 'access.request';
      request: AccessRequestPayload;
      approval: AccessApproval;
      requestId: string;
      expiresAt: number;
    }
  | { type: 'task.submit'; submit: TaskSubmit }
  | { type: 'task.cancel'; taskId: string }
  | { type: 'task.retry'; taskId: string; clientRequestId: string };

export function commandKey(command: Command): string {
  switch (command.type) {
    case 'access.request':
      return `access:${command.requestId}`;
    case 'task.submit':
      return `task:${command.submit.clientRequestId}`;
    case 'task.cancel':
      return `cancel:${command.taskId}`;
    case 'task.retry':
      return `retry:${command.clientRequestId}`;
    default:
      return 'unknown';
  }
}

export function commandKind(command: Command): EnvelopeKind {
  switch (command.type) {
    case 'access.request':
      return 'access.request';
    case 'task.submit':
      return 'task.submit';
    case 'task.cancel':
      return 'task.cancel';
    case 'task.retry':
      return 'task.retry';
    default:
      return 'error';
  }
}

export function commandPayload(command: Command): unknown {
  switch (command.type) {
    case 'access.request': {
      const message: AccessRequestMessage = {
        request: command.request,
        approval: command.approval,
      };
      return message;
    }
    case 'task.submit':
      return command.submit;
    case 'task.cancel':
      return { taskId: command.taskId };
    case 'task.retry':
      return { taskId: command.taskId, clientRequestId: command.clientRequestId };
    default:
      return {};
  }
}

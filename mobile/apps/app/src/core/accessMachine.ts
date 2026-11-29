import type { AppErrorCode } from './errors';
import type { AccessUiState } from './models';

export interface AccessFlowState {
  step: 'idle' | 'review' | 'authenticating' | 'submitted' | 'issued' | 'joined' | 'denied' | 'failed';
  requestId?: string;
  tier?: 'low' | 'medium' | 'high';
  pendingSync?: boolean;
  errorCode?: AppErrorCode;
}

export type AccessFlowEvent =
  | { type: 'review'; requestId: string; tier: 'low' | 'medium' | 'high' }
  | { type: 'authenticate' }
  | { type: 'submit' }
  | { type: 'submitted'; pendingSync: boolean }
  | { type: 'issued' }
  | { type: 'joined' }
  | { type: 'deny'; pendingSync: boolean }
  | { type: 'expire' }
  | { type: 'fail'; code: AppErrorCode }
  | { type: 'reset' };

export const initialAccessFlow: AccessFlowState = { step: 'idle' };

/** Contract §13: scanned -> approving -> submitted -> issued -> joined. */
export function reduceAccessFlow(current: AccessFlowState, event: AccessFlowEvent): AccessFlowState {
  switch (event.type) {
    case 'review':
      return { step: 'review', requestId: event.requestId, tier: event.tier };
    case 'authenticate':
      if (current.step !== 'review') return current;
      return { ...current, step: 'authenticating', errorCode: undefined };
    case 'submit':
      if (current.step !== 'authenticating') return current;
      return { ...current, step: 'submitted' };
    case 'submitted':
      if (current.step !== 'submitted') return current;
      return { ...current, pendingSync: event.pendingSync };
    case 'issued':
      if (current.step !== 'submitted') return current;
      return { ...current, step: 'issued' };
    case 'joined':
      if (current.step !== 'issued') return current;
      return { ...current, step: 'joined' };
    case 'deny':
      return { ...current, step: 'denied', pendingSync: event.pendingSync };
    case 'expire':
      return { ...current, step: 'failed', errorCode: 'ACCESS_EXPIRED' };
    case 'fail':
      return { ...current, step: 'failed', errorCode: event.code };
    case 'reset':
      return initialAccessFlow;
    default:
      return current;
  }
}

export function accessRecordStateToFlow(state: AccessUiState): AccessFlowState['step'] {
  switch (state) {
    case 'approving':
      return 'review';
    case 'submitted':
      return 'submitted';
    case 'issued':
      return 'issued';
    case 'joined':
      return 'joined';
    case 'denied':
      return 'denied';
    case 'network_unreachable':
      return 'submitted';
    case 'expired':
    case 'policy':
    case 'failed':
      return 'failed';
    default:
      return 'idle';
  }
}

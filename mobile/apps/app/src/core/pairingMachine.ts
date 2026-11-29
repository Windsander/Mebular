import type { PairingPayload } from '@mebular/mobile-protocol';

import type { AppErrorCode } from './errors';

export type PairingStep = 'idle' | 'scanning' | 'reviewing' | 'requesting' | 'granted' | 'paired' | 'failed';

export interface PairingState {
  step: PairingStep;
  payload?: PairingPayload;
  uri?: string;
  networkId?: string;
  errorCode?: AppErrorCode;
}

export type PairingEvent =
  | { type: 'scan' }
  | { type: 'review'; payload: PairingPayload; uri: string }
  | { type: 'request' }
  | { type: 'granted'; networkId: string }
  | { type: 'paired'; networkId: string }
  | { type: 'fail'; code: AppErrorCode }
  | { type: 'cancel' }
  | { type: 'reset' };

export const initialPairingState: PairingState = { step: 'idle' };

/**
 * Contract §13: idle -> scanning -> requesting -> granted -> paired.
 * `reviewing` is the explicit local confirmation step before any request is
 * sent; no pairing request leaves the phone without it.
 */
export function reducePairing(current: PairingState, event: PairingEvent): PairingState {
  switch (event.type) {
    case 'scan':
      return { step: 'scanning' };
    case 'review':
      if (current.step === 'requesting' || current.step === 'granted' || current.step === 'paired') {
        return current;
      }
      return { step: 'reviewing', payload: event.payload, uri: event.uri };
    case 'request':
      if (current.step !== 'reviewing' || current.payload === undefined) return current;
      return { ...current, step: 'requesting', errorCode: undefined };
    case 'granted':
      if (current.step !== 'requesting') return current;
      return { ...current, step: 'granted', networkId: event.networkId };
    case 'paired':
      if (current.step !== 'granted') return current;
      return { ...current, step: 'paired', networkId: event.networkId };
    case 'fail':
      return { ...current, step: 'failed', errorCode: event.code };
    case 'cancel':
      return { step: 'idle' };
    case 'reset':
      return initialPairingState;
    default:
      return current;
  }
}

export function isPairingBusy(state: PairingState): boolean {
  return state.step === 'requesting' || state.step === 'granted';
}

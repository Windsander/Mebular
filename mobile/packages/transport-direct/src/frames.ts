// LAN direct WebSocket frames. Envelopes travel as bare v1 envelope JSON so the
// same wire object is used by the relay and direct paths. Control frames are
// transport-only and never contain application content.

export const DIRECT_PROTOCOL_VERSION = 1 as const;

export interface DirectHelloFrame {
  type: 'hello';
  v: typeof DIRECT_PROTOCOL_VERSION;
  peerId: string;
  capabilities?: string[];
}

export interface DirectWelcomeFrame {
  type: 'welcome';
  v: typeof DIRECT_PROTOCOL_VERSION;
  serverId: string;
  ts: number;
  heartbeatMs?: number;
}

export interface DirectErrorFrame {
  type: 'error';
  code: string;
  message?: string;
}

export interface DirectPingFrame {
  type: 'ping';
  ts: number;
}

export interface DirectPongFrame {
  type: 'pong';
  ts: number;
}

export type DirectControlFrame =
  | DirectHelloFrame
  | DirectWelcomeFrame
  | DirectErrorFrame
  | DirectPingFrame
  | DirectPongFrame;

export function isControlFrame(value: unknown): value is DirectControlFrame {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const type = (value as { type?: unknown }).type;
  return type === 'hello' || type === 'welcome' || type === 'error' || type === 'ping' || type === 'pong';
}

export function parseJsonFrame(text: string): unknown | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

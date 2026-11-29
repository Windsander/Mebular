import type { PushMessage, PushProvider, PushSendResult, PushTarget } from '../types.js';

export interface FakeSent {
  target: PushTarget;
  message: PushMessage;
}

/** Test-only provider. Production factories never construct this by accident. */
export class FakePushProvider implements PushProvider {
  readonly name = 'fake';
  readonly sent: FakeSent[] = [];
  readonly failures = new Map<string, { error: string; retryable: boolean }>();

  fail(platform: 'ios' | 'android', error = 'FAKE_FAILURE', retryable = false): void {
    this.failures.set(platform, { error, retryable });
  }

  async send(target: PushTarget, message: PushMessage): Promise<PushSendResult> {
    this.sent.push({ target: { ...target }, message: { ...message } });
    const failure = this.failures.get(target.platform);
    if (failure !== undefined) {
      return {
        ok: false,
        provider: this.name,
        messageId: message.messageId,
        error: failure.error,
        retryable: failure.retryable,
      };
    }
    return { ok: true, provider: this.name, messageId: message.messageId };
  }
}

import type { PushMessage, PushProvider, PushSendResult, PushTarget } from '../../src/types.js';

export interface TestSent {
  target: PushTarget;
  message: PushMessage;
}

/** Test-only provider; never exported from src/. */
export class TestPushProvider implements PushProvider {
  readonly name = 'test';
  readonly sent: TestSent[] = [];
  readonly failures = new Map<string, { error: string; retryable: boolean }>();

  fail(platform: 'ios' | 'android', error = 'TEST_FAILURE', retryable = false): void {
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

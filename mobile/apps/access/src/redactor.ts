/**
 * Removes device/agent/topology/credential-shaped text from app-visible task
 * summaries/results. Task content itself is not logged; this is defence in depth
 * for summaries/results that may echo runtime details.
 */
export class Redactor {
  constructor(private readonly maxBytes = 64 * 1024) {}

  redact(value: unknown, secrets: readonly string[] = []): string {
    let text = typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value);
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
      if (secret.length < 3) continue;
      text = text.split(secret).join('[redacted]');
    }
    text = text
      .replace(/(?:\/Users|\/home|\/private|\/var|\/tmp|\/opt|\/etc|\/root)\/[^\s"'`]+/g, '[path]')
      .replace(/[A-Za-z]:\\[^\s"'`]+/g, '[path]')
      .replace(/\/(?:ip4|ip6|dns4|dns6|tcp|udp|p2p|ws|wss)\/[^\s"'`]+/g, '[topology]')
      .replace(/https?:\/\/[^\s"'`]+/g, '[url]')
      .replace(/\b[0-9a-fA-F]{64}\b/g, '[id]')
      .replace(/\b(?:device|agent)\s*[:=]\s*[A-Za-z0-9._:-]+/gi, '[topology]');
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > this.maxBytes) {
      const buffer = Buffer.from(text, 'utf8').subarray(0, this.maxBytes);
      text = `${buffer.toString('utf8').replace(/\uFFFD+$/g, '')}\n[result truncated]`;
    }
    return text;
  }

  summary(state: string, reason: unknown, secrets: readonly string[] = []): string {
    if (state === 'blocked') {
      const text = this.redact(reason ?? 'blocked', secrets).slice(0, 512);
      return text.length > 0 ? text : 'blocked';
    }
    return state;
  }
}

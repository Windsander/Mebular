#!/usr/bin/env node
// Push sidecar CLI. Reports a disabled sidecar explicitly when credentials are
// missing; never starts a simulated provider in production.

import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { describePushConfig, loadPushConfig } from './config.js';
import { startPushSidecar } from './sidecar.js';
import { PushTokenStore } from './store.js';
import type { PushPlatform } from './types.js';

async function readStdinToken(): Promise<string> {
  const rl = createInterface({ input, output });
  try {
    const answer = await rl.question('');
    return answer.trim();
  } finally {
    rl.close();
  }
}

function usage(): string {
  return [
    'mebular-mobile-push <command>',
    '',
    'Commands:',
    '  run            start the sidecar (HTTP hint API + optional ntfy subscription)',
    '  status         print redacted configuration and token count',
    '  add-token      register a push token (use --token-stdin)',
    '  remove-token   remove a push token (use --token-stdin)',
    '',
    'Environment: see services/push/src/config.ts (MEBULAR_PUSH_*).',
  ].join('\n');
}

async function main(argv: string[]): Promise<number> {
  const command = argv[0];
  if (command === undefined || command === '--help' || command === '-h') {
    output.write(`${usage()}\n`);
    return 0;
  }
  const config = loadPushConfig();

  if (command === 'status') {
    const store = new PushTokenStore({ path: config.storePath });
    try {
      await store.load();
      output.write(`${JSON.stringify({ ...describePushConfig(config), tokens: await store.size() }, null, 2)}\n`);
      return 0;
    } catch {
      output.write(`${JSON.stringify({ ...describePushConfig(config), tokens: null, error: 'store-invalid' }, null, 2)}\n`);
      return 2;
    }
  }

  if (command === 'run') {
    if (!config.enabled) {
      output.write(`${JSON.stringify({ enabled: false, reasons: config.reasons, config: describePushConfig(config) }, null, 2)}\n`);
      return 2;
    }
    const sidecar = await startPushSidecar(config);
    output.write(`${JSON.stringify({ event: 'push-sidecar', ...sidecar.status() }, null, 2)}\n`);
    if (!sidecar.enabled) return 2;
    await new Promise<void>((resolve) => {
      const stop = (): void => resolve();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    await sidecar.stop();
    return 0;
  }

  if (command === 'add-token' || command === 'remove-token') {
    const { values } = parseArgs({
      args: argv.slice(1),
      options: {
        topic: { type: 'string' },
        platform: { type: 'string' },
        'token-stdin': { type: 'boolean', default: false },
      },
      strict: true,
    });
    const topic = values.topic;
    if (topic === undefined) {
      output.write('missing --topic\n');
      return 2;
    }
    const token = await readStdinToken();
    if (token.length === 0) {
      output.write('empty token\n');
      return 2;
    }
    const store = new PushTokenStore({ path: config.storePath });
    try {
      if (command === 'add-token') {
        const platform = values.platform;
        if (platform !== 'ios' && platform !== 'android') {
          output.write('missing or invalid --platform (ios|android)\n');
          return 2;
        }
        await store.add({ topicId: topic, platform: platform as PushPlatform, token });
        output.write(`${JSON.stringify({ ok: true })}\n`);
      } else {
        const removed = await store.remove(topic, token);
        output.write(`${JSON.stringify({ ok: true, removed })}\n`);
      }
      return 0;
    } catch {
      output.write(`${JSON.stringify({ ok: false, error: 'store-error' })}\n`);
      return 2;
    }
  }

  output.write(`${usage()}\n`);
  return 2;
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}).catch(() => {
  output.write(`${JSON.stringify({ ok: false, error: 'push-sidecar-failed' })}\n`);
  process.exitCode = 2;
});

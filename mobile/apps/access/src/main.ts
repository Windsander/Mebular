#!/usr/bin/env node
import { describeConfig, loadMasConfig } from './config.js';
import { asMobileError } from './errors.js';
import { createAccessRuntime } from './runtime.js';

function log(event: string, fields: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify({ at: Date.now(), event, ...fields })}\n`);
}

function parseArgs(argv: string[]): { configFile?: string; check: boolean; help: boolean } {
  let configFile: string | undefined;
  let check = false;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--config' && argv[i + 1] !== undefined) {
      configFile = argv[++i];
    } else if (arg.startsWith('--config=')) {
      configFile = arg.slice('--config='.length);
    } else if (arg === '--check') {
      check = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    }
  }
  return { ...(configFile !== undefined ? { configFile } : {}), check, help };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(
      'mebular-mas [--config <file>] [--check]\n'
      + '\n'
      + '  --config  MAS config JSON (default: $MEBULAR_MAS_CONFIG or <stateDir>/config.json)\n'
      + '  --check   validate config/identity/network and exit without starting listeners\n',
    );
    return;
  }
  const config = await loadMasConfig({ ...(args.configFile !== undefined ? { configFile: args.configFile } : {}) });
  if (args.check) {
    const runtime = await createAccessRuntime(config, { logger: log });
    process.stdout.write(`${JSON.stringify({ ok: true, config: describeConfig(config), masId: runtime.identity.id, networkId: runtime.network.id })}\n`);
    return;
  }
  const runtime = await createAccessRuntime(config, { logger: log });
  await runtime.service.start();
  const health = runtime.service.health();
  log('mas.ready', {
    masId: runtime.identity.id,
    networkId: runtime.network.id,
    lanPort: runtime.service.lanPort,
    transports: health.transports.map((transport) => transport.name),
  });
  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log('mas.shutdown', { reason: signal });
    await runtime.service.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  const mobileError = asMobileError(error);
  process.stderr.write(`${JSON.stringify({ event: 'mas.failed', code: mobileError.code, message: mobileError.message })}\n`);
  process.exit(1);
});

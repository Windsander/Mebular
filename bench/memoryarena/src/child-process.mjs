// Child-process helper with a credential-scrubbed default environment.
//
// Every caller that does not pass an explicit env (git probes, the Python
// contract/probe) gets the sanitized base env, never process.env. Only the
// harness role children pass an explicit roleEnv.

import { spawn } from 'node:child_process';
import { sanitizedBaseEnv } from './smoke-config.mjs';

export function run(command, args, {
  cwd = process.cwd(),
  env = sanitizedBaseEnv(process.env),
  timeoutMs = 60_000,
} = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal, stdout, stderr, timedOut: false });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolvePromise({ code: null, signal: null, stdout, stderr: `${stderr}${String(error?.message ?? error)}`, error: String(error?.message ?? error) });
    });
  });
}

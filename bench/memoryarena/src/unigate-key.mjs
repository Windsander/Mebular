// Resolve a UniGate client key without ever logging or serializing it.
//
// Priority: explicit environment override, then the documented key file.
// The returned `source` is a credential-free label safe for evidence.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function unigateKeyPath({ env = process.env, home = homedir() } = {}) {
  const configHome = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim().length > 0
    ? env.XDG_CONFIG_HOME
    : join(home, '.config');
  return join(configHome, 'unigate', 'client-key.txt');
}

export function readUnigateKey({
  env = process.env,
  home = homedir(),
  readFile = readFileSync,
} = {}) {
  const direct = String(env.UNIGATE_CLIENT_KEY ?? '').trim();
  if (direct.length > 0) return { key: direct, source: 'UNIGATE_CLIENT_KEY' };
  try {
    const key = String(readFile(unigateKeyPath({ env, home }), 'utf8')).trim();
    if (key.length > 0) return { key, source: 'unigate-key-file' };
  } catch {
    // fall through to missing
  }
  return { key: '', source: null };
}

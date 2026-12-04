// Provider-neutral MemoryArena smoke configuration and scope labeling.

import { describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INTERNAL_EVIDENCE_DIR,
  OFFICIAL_EVIDENCE_DIR,
  adapterEnv,
  describeModel,
  roleEnv,
  safeEndpointLabel,
  sanitizedBaseEnv,
  scopeEvidence,
  resolveSmokeConfig,
} from '../../bench/memoryarena/src/smoke-config.mjs';
import { run } from '../../bench/memoryarena/src/child-process.mjs';
import { redactSecrets } from '../../bench/memoryarena/src/evidence.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');

const DUMP_ENV_SCRIPT = [
  'console.log(JSON.stringify({',
  '  keys: Object.keys(process.env).filter((key) => key.endsWith("_API_KEY")).sort(),',
  '  openai: process.env.OPENAI_API_KEY ?? null,',
  '  marker: process.env.UNRELATED_TOKEN ?? null,',
  '}))',
].join('');

function resolve(env = {}, argv = []) {
  return resolveSmokeConfig({ argv, env, repoRoot, cwd: repoRoot });
}

function apiKeysIn(env) {
  return Object.keys(env).filter((key) => key.endsWith('_API_KEY')).sort();
}

function spawnDump(env) {
  const result = spawnSync(process.execPath, ['-e', DUMP_ENV_SCRIPT], { env, encoding: 'utf8' });
  expect(result.status).toBe(0);
  return JSON.parse(result.stdout.trim());
}

describe('MemoryArena smoke config', () => {
  it('defaults to the official OpenAI path', () => {
    const config = resolve();
    expect(config.scope).toBe('official');
    expect(config.official).toBe(true);
    expect(config.agent).toMatchObject({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      model: 'gpt-5-mini',
    });
    expect(config.judge).toMatchObject({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      model: 'gpt-5-mini',
    });
    expect(config.evidenceDir).toBe(OFFICIAL_EVIDENCE_DIR);
    expect(config.evidenceFileName).toBe('official-phys-smoke.json');
  });

  it('inherits OPENAI_* only in internal scope', () => {
    const env = {
      MEMORYARENA_SCOPE: 'internal',
      OPENAI_API_KEY: 'sk-shared-secret',
      OPENAI_BASE_URL: 'https://gateway.example/v1',
      MEMORYARENA_AGENT_MODEL: 'agent-model',
      MEMORYARENA_JUDGE_MODEL: 'judge-model',
    };
    const config = resolve(env);
    expect(config.agent).toMatchObject({
      baseUrl: 'https://gateway.example/v1',
      apiKey: 'sk-shared-secret',
      model: 'agent-model',
    });
    expect(config.judge).toMatchObject({
      baseUrl: 'https://gateway.example/v1',
      apiKey: 'sk-shared-secret',
      model: 'judge-model',
    });
  });

  it('rejects OPENAI_BASE_URL in official scope', () => {
    expect(() => resolve({ OPENAI_BASE_URL: 'https://unigate.example/v1' }))
      .toThrow(/Official scope does not read OPENAI_BASE_URL/);
    expect(() => resolve({
      MEMORYARENA_OFFICIAL_BASE_URL: 'https://api.openai.com/v1',
      OPENAI_BASE_URL: 'https://unigate.example/v1',
    })).toThrow(/Official scope does not read OPENAI_BASE_URL/);
  });

  it('honors an explicit official endpoint and key', () => {
    const config = resolve({
      MEMORYARENA_OFFICIAL_BASE_URL: 'https://official-gateway.example/v1/',
      MEMORYARENA_OFFICIAL_API_KEY: 'sk-official-secret',
    });
    expect(config.scope).toBe('official');
    expect(config.official).toBe(true);
    expect(config.agent).toMatchObject({
      baseUrl: 'https://official-gateway.example/v1',
      apiKey: 'sk-official-secret',
    });
    expect(config.judge).toMatchObject({
      baseUrl: 'https://official-gateway.example/v1',
      apiKey: 'sk-official-secret',
    });
    expect(scopeEvidence(config).agent.endpoint).toBe('https://official-gateway.example/v1');
  });

  it('resolves independent agent and judge endpoints in internal scope', () => {
    const config = resolve({
      MEMORYARENA_SCOPE: 'internal',
      MEMORYARENA_AGENT_BASE_URL: 'https://unigate.example/agent/v1',
      MEMORYARENA_AGENT_API_KEY: 'sk-agent-secret',
      MEMORYARENA_AGENT_MODEL: 'agent-internal',
      MEMORYARENA_JUDGE_BASE_URL: 'https://unigate.example/judge/v1',
      MEMORYARENA_JUDGE_API_KEY: 'sk-judge-secret',
      MEMORYARENA_JUDGE_MODEL: 'judge-internal',
    });
    expect(config.scope).toBe('internal');
    expect(config.official).toBe(false);
    expect(config.agent).toMatchObject({
      baseUrl: 'https://unigate.example/agent/v1',
      apiKey: 'sk-agent-secret',
      model: 'agent-internal',
    });
    expect(config.judge).toMatchObject({
      baseUrl: 'https://unigate.example/judge/v1',
      apiKey: 'sk-judge-secret',
      model: 'judge-internal',
    });
    expect(config.evidenceDir).toBe(INTERNAL_EVIDENCE_DIR);
    expect(config.evidenceFileName).toBe('internal-phys-smoke.json');
  });

  it('prefers role-specific keys over the shared key', () => {
    const config = resolve({
      MEMORYARENA_SCOPE: 'internal',
      OPENAI_API_KEY: 'sk-shared',
      MEMORYARENA_AGENT_API_KEY: 'sk-agent',
      MEMORYARENA_JUDGE_API_KEY: 'sk-judge',
    });
    expect(config.agent.apiKey).toBe('sk-agent');
    expect(config.judge.apiKey).toBe('sk-judge');
  });

  it('accepts --scope and rejects unknown scopes', () => {
    expect(resolve({}, ['--scope', 'internal']).scope).toBe('internal');
    expect(resolve({}, ['--scope=internal']).scope).toBe('internal');
    expect(() => resolve({}, ['--scope', 'unofficial'])).toThrow(/Invalid MemoryArena scope/);
  });

  it('refuses provider-neutral overrides in official scope', () => {
    expect(() => resolve({ MEMORYARENA_JUDGE_BASE_URL: 'https://unigate.example/v1' }))
      .toThrow(/Official scope cannot use provider-neutral overrides/);
    expect(() => resolve({ MEMORYARENA_AGENT_API_KEY: 'sk-secret' }))
      .toThrow(/MEMORYARENA_AGENT_API_KEY/);
  });

  it('scrubs model credentials from adapter and role environments', () => {
    const base = {
      PATH: process.env.PATH,
      OPENAI_API_KEY: 'sk-openai-secret',
      MEMORYARENA_AGENT_API_KEY: 'sk-agent-secret',
      MEMORYARENA_JUDGE_API_KEY: 'sk-judge-secret',
      MEMORYARENA_OFFICIAL_API_KEY: 'sk-official-secret',
      MEMORYARENA_AGENT_BASE_URL: 'https://unigate.example/agent/v1',
      MEMORYARENA_JUDGE_BASE_URL: 'https://unigate.example/judge/v1',
      MEMORYARENA_SCOPE: 'internal',
      UNRELATED_TOKEN: 'keep-me',
    };
    const config = resolve(base);

    const adapter = adapterEnv(base, { MEMORYARENA_PORT: '0' });
    expect(apiKeysIn(adapter)).toEqual([]);
    expect(adapter.UNRELATED_TOKEN).toBe('keep-me');

    const agent = roleEnv(config, 'agent', base);
    const judge = roleEnv(config, 'judge', base);
    expect(apiKeysIn(agent)).toEqual(['OPENAI_API_KEY']);
    expect(apiKeysIn(judge)).toEqual(['OPENAI_API_KEY']);
    expect(agent.OPENAI_API_KEY).toBe('sk-agent-secret');
    expect(judge.OPENAI_API_KEY).toBe('sk-judge-secret');
    expect(agent.OPENAI_BASE_URL).toBe('https://unigate.example/agent/v1');
    expect(judge.OPENAI_BASE_URL).toBe('https://unigate.example/judge/v1');
    expect(agent).not.toHaveProperty('MEMORYARENA_JUDGE_API_KEY');
    expect(judge).not.toHaveProperty('MEMORYARENA_AGENT_API_KEY');
    expect(sanitizedBaseEnv(base).OPENAI_API_KEY).toBeUndefined();
  });

  it('spawned children receive no foreign model key', () => {
    const base = {
      PATH: process.env.PATH,
      OPENAI_API_KEY: 'sk-openai-secret',
      MEMORYARENA_AGENT_API_KEY: 'sk-agent-secret',
      MEMORYARENA_JUDGE_API_KEY: 'sk-judge-secret',
      MEMORYARENA_OFFICIAL_API_KEY: 'sk-official-secret',
      MEMORYARENA_SCOPE: 'internal',
    };
    const config = resolve(base);

    expect(spawnDump(adapterEnv(base))).toEqual({ keys: [], openai: null, marker: null });

    const agentDump = spawnDump(roleEnv(config, 'agent', base));
    expect(agentDump.keys).toEqual(['OPENAI_API_KEY']);
    expect(agentDump.openai).toBe('sk-agent-secret');

    const judgeDump = spawnDump(roleEnv(config, 'judge', base));
    expect(judgeDump.keys).toEqual(['OPENAI_API_KEY']);
    expect(judgeDump.openai).toBe('sk-judge-secret');
  });

  it('run() default env scrubs credentials for contract/probe/git', async () => {
    const saved = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      MEMORYARENA_AGENT_API_KEY: process.env.MEMORYARENA_AGENT_API_KEY,
      MEMORYARENA_JUDGE_API_KEY: process.env.MEMORYARENA_JUDGE_API_KEY,
      MEMORYARENA_OFFICIAL_API_KEY: process.env.MEMORYARENA_OFFICIAL_API_KEY,
      UNRELATED_TOKEN: process.env.UNRELATED_TOKEN,
    };
    Object.assign(process.env, {
      OPENAI_API_KEY: 'sk-openai-secret',
      MEMORYARENA_AGENT_API_KEY: 'sk-agent-secret',
      MEMORYARENA_JUDGE_API_KEY: 'sk-judge-secret',
      MEMORYARENA_OFFICIAL_API_KEY: 'sk-official-secret',
      UNRELATED_TOKEN: 'keep-me',
    });
    try {
      const result = await run(process.execPath, ['-e', DUMP_ENV_SCRIPT], { timeoutMs: 10_000 });
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toEqual({
        keys: [],
        openai: null,
        marker: 'keep-me',
      });
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('rejects internal evidence reached through a symlink to the official dir', () => {
    const root = mkdtempSync(join(tmpdir(), 'memoryarena-scope-'));
    const link = join(root, 'official-link');
    try {
      symlinkSync(OFFICIAL_EVIDENCE_DIR, link, 'dir');
      expect(() => resolve({
        MEMORYARENA_SCOPE: 'internal',
        MEMORYARENA_EVIDENCE_DIR: link,
      })).toThrow(/must not write into official evidence/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('never lets internal scope write into official evidence', () => {
    expect(() => resolve({
      MEMORYARENA_SCOPE: 'internal',
      MEMORYARENA_EVIDENCE_DIR: OFFICIAL_EVIDENCE_DIR,
    })).toThrow(/must not write into official evidence/);

    expect(() => resolve({
      MEMORYARENA_SCOPE: 'internal',
      MEMORYARENA_EVIDENCE_DIR: join(OFFICIAL_EVIDENCE_DIR, 'nested'),
    })).toThrow(/must not write into official evidence/);
  });

  it('allows a custom internal evidence directory', () => {
    const config = resolve(
      { MEMORYARENA_SCOPE: 'internal' },
      ['--evidence-dir', 'docs/quality/0.3.8-memoryarena/internal-run/run-1'],
    );
    expect(config.evidenceDir).toBe(join(repoRoot, 'docs', 'quality', '0.3.8-memoryarena', 'internal-run', 'run-1'));
  });

  it('labels internal evidence without leaking keys', () => {
    const config = resolve({
      MEMORYARENA_SCOPE: 'internal',
      MEMORYARENA_AGENT_BASE_URL: 'https://user:pass@unigate.example:9443/agent/v1?token=opaque',
      MEMORYARENA_AGENT_API_KEY: 'sk-agent-super-secret',
      MEMORYARENA_AGENT_MODEL: 'agent-internal',
      MEMORYARENA_JUDGE_BASE_URL: 'https://unigate.example:9443/judge/v1',
      MEMORYARENA_JUDGE_API_KEY: 'sk-judge-super-secret',
      MEMORYARENA_JUDGE_MODEL: 'judge-internal',
    });
    const evidence = scopeEvidence(config);
    expect(evidence).toMatchObject({
      scope: 'internal',
      official: false,
      agent: {
        model: 'agent-internal',
        provider: 'openai-compatible',
        endpoint: 'https://unigate.example:9443/agent/v1',
      },
      judge: {
        model: 'judge-internal',
        provider: 'openai-compatible',
        endpoint: 'https://unigate.example:9443/judge/v1',
      },
    });
    const serialized = JSON.stringify(evidence);
    expect(serialized).not.toContain('sk-agent-super-secret');
    expect(serialized).not.toContain('sk-judge-super-secret');
    expect(serialized).not.toContain('user:pass');
    expect(serialized).not.toContain('opaque');
  });

  it('describes the official endpoint as openai and drops credentials', () => {
    expect(describeModel({
      model: 'gpt-5-mini',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-secret',
    })).toEqual({
      model: 'gpt-5-mini',
      provider: 'openai',
      endpoint: 'https://api.openai.com/v1',
    });
    expect(safeEndpointLabel('not a url')).toBe('<invalid-base-url>');
  });

  it('redacts known secrets from evidence text', () => {
    const text = 'Authorization: Bearer sk-agent-secret\nkey=sk-judge-secret';
    expect(redactSecrets(text, ['sk-agent-secret', 'sk-judge-secret']))
      .toBe('Authorization: Bearer <redacted>\nkey=<redacted>');
    expect(redactSecrets('too-short', ['abc'])).toBe('too-short');
  });
});

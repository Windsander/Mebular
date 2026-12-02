// Provider-neutral MemoryArena smoke configuration and scope labeling.

import { describe, expect, it } from '@jest/globals';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INTERNAL_EVIDENCE_DIR,
  OFFICIAL_EVIDENCE_DIR,
  describeModel,
  safeEndpointLabel,
  scopeEvidence,
  resolveSmokeConfig,
} from '../../bench/memoryarena/src/smoke-config.mjs';
import { redactSecrets } from '../../bench/memoryarena/src/evidence.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');

function resolve(env = {}, argv = []) {
  return resolveSmokeConfig({ argv, env, repoRoot, cwd: repoRoot });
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

  it('inherits the legacy OPENAI_* variables in both scopes', () => {
    const env = {
      OPENAI_API_KEY: 'sk-shared-secret',
      OPENAI_BASE_URL: 'https://gateway.example/v1',
      MEMORYARENA_AGENT_MODEL: 'agent-model',
      MEMORYARENA_JUDGE_MODEL: 'judge-model',
    };
    for (const scope of ['official', 'internal']) {
      const config = resolve({ ...env, MEMORYARENA_SCOPE: scope });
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
    }
  });

  it('resolves independent agent and judge endpoints in internal scope', () => {
    const config = resolve({
      MEMORYARENA_SCOPE: 'internal',
      MEMORYARENA_AGENT_BASE_URL: 'https://unigate.example/agent/v1',
      MEMORYARENA_AGENT_API_KEY: 'sk-agent-secret',
      MEMORYARENA_AGENT_MODEL: 'agent-mimo',
      MEMORYARENA_JUDGE_BASE_URL: 'https://unigate.example/judge/v1',
      MEMORYARENA_JUDGE_API_KEY: 'sk-judge-secret',
      MEMORYARENA_JUDGE_MODEL: 'judge-mimo',
    });
    expect(config.scope).toBe('internal');
    expect(config.official).toBe(false);
    expect(config.agent).toMatchObject({
      baseUrl: 'https://unigate.example/agent/v1',
      apiKey: 'sk-agent-secret',
      model: 'agent-mimo',
    });
    expect(config.judge).toMatchObject({
      baseUrl: 'https://unigate.example/judge/v1',
      apiKey: 'sk-judge-secret',
      model: 'judge-mimo',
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
      ['--evidence-dir', 'docs/quality/0.3.8-memoryarena/internal-mimo/run-1'],
    );
    expect(config.evidenceDir).toBe(join(repoRoot, 'docs', 'quality', '0.3.8-memoryarena', 'internal-mimo', 'run-1'));
  });

  it('labels internal evidence without leaking keys', () => {
    const config = resolve({
      MEMORYARENA_SCOPE: 'internal',
      MEMORYARENA_AGENT_BASE_URL: 'https://user:pass@unigate.example:9443/agent/v1?token=opaque',
      MEMORYARENA_AGENT_API_KEY: 'sk-agent-super-secret',
      MEMORYARENA_AGENT_MODEL: 'agent-mimo',
      MEMORYARENA_JUDGE_BASE_URL: 'https://unigate.example:9443/judge/v1',
      MEMORYARENA_JUDGE_API_KEY: 'sk-judge-super-secret',
      MEMORYARENA_JUDGE_MODEL: 'judge-mimo',
    });
    const evidence = scopeEvidence(config);
    expect(evidence).toMatchObject({
      scope: 'internal',
      official: false,
      agent: {
        model: 'agent-mimo',
        provider: 'openai-compatible',
        endpoint: 'https://unigate.example:9443/agent/v1',
      },
      judge: {
        model: 'judge-mimo',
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

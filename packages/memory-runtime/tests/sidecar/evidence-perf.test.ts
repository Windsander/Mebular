// B1 PR-3 evidence performance: adversarial linear-time smoke and low-heap
// child-process plateau (no caching / cross-request state).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from '@jest/globals';
import {
  evidenceContentHashHex,
  candidateValueMatchesQuote,
  classifyEvidence,
  classifyEvidenceDirectness,
  computeEvidenceSourceChunkId,
} from '../../src/sidecar/evidence.js';
import { evaluateEvidenceCandidate } from '../../src/sidecar/role-policy.js';
import { evidenceValueTextHasBlockedStructure } from '../../src/sidecar/evidence/tokenizer.js';

// Load-insensitive CPU time measurement (microseconds -> ms): OS preemption by co-runners does not inflate CPU time.
function cpuMs(): number {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
}
const tempDirs: string[] = [];
afterAll(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('evidence/perf: adversarial linear-time and low-heap plateau', () => {
  it('scans adversarial long Latin/CJK/possessive/from-by inputs in bounded time', () => {
    const adversarial = [
      'from Acme by Vercel '.repeat(2000),
      "John's decision ".repeat(2000),
      `${'我'.repeat(12000)}张三推荐`,
      `${'from '.repeat(5000)}Acme`,
      'My editor is VS Code. '.repeat(1500),
      `${'我的'.repeat(5000)}编辑器`,
      "x's ".repeat(5000),
      `${'😀'.repeat(3000)}推荐 VS Code`,
      `${'e\u0301lodie '.repeat(3000)}VS Code`,
      '请记住以后使用 Vim 编辑'.repeat(900),
    ];
    const started = cpuMs();
    for (const sample of adversarial) {
      const decision = classifyEvidence(sample, 'VS Code');
      expect(decision.outcome).not.toBe('direct');
      expect(decision.blockers.length).toBeLessThanOrEqual(32);
      expect(decision.scope.end).toBe(sample.length);
      expect(classifyEvidenceDirectness(sample, 'VS Code').trusted).toBe(false);
    }
    expect(cpuMs() - started).toBeLessThan(4000);
  });

  it('caps long-token glue candidate scans and keeps 4096-length candidate values bounded', () => {
    const lengths = [500, 1000, 2000, 4096, 8000];
    const started = cpuMs();
    for (const length of lengths) {
      const token = 'a'.repeat(length);
      const step = cpuMs();
      expect(evidenceValueTextHasBlockedStructure(token)).toBe(false);
      expect(cpuMs() - step).toBeLessThan(250);
    }
    expect(cpuMs() - started).toBeLessThan(1500);

    const longValue = 'a'.repeat(4096);
    const classStarted = cpuMs();
    const decision = classifyEvidence('I use VS Code', longValue);
    expect(decision.outcome).not.toBe('direct');
    expect(classifyEvidenceDirectness('I use VS Code', longValue).trusted).toBe(false);
    expect(cpuMs() - classStarted).toBeLessThan(300);

    const text = 'I use VS Code';
    const contentHash = evidenceContentHashHex(text);
    const chunk = {
      sourceChunkId: computeEvidenceSourceChunkId({
        agentId: 'opencode', threadId: 'th_perf', messageId: 'm_long_value', role: 'user', chunkIndex: 0, contentHash,
      }),
      messageId: 'm_long_value',
      role: 'user' as const,
      chunkIndex: 0,
      contentHash,
      text,
      at: 200,
      atValid: true,
      threadId: 'th_perf',
      agentId: 'opencode',
      transcriptVisibleChars: text.length,
      transcriptTruncated: false,
    };
    const evalStarted = cpuMs();
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const result = evaluateEvidenceCandidate({
        kind: 'preference',
        content: { entity: 'user', preferenceType: 'editor', value: longValue },
        rawEvidence: [{ sourceChunkId: chunk.sourceChunkId, messageId: chunk.messageId, role: 'user', quote: 'VS Code', quoteKind: 'quote' }],
        chunks: [chunk],
        agentId: 'opencode',
        threadId: 'th_perf',
        extractor: 'host',
        modelExtractor: null,
        receivedAt: 1000,
        runtimeUnicodeSupported: true,
      });
      expect(result.ok).toBe(false);
    }
    expect(cpuMs() - evalStarted).toBeLessThan(2000);
  });

  it('keeps canonical cue scans linear and blocks values above 8192 immediately', () => {
    evidenceValueTextHasBlockedStructure('q'.repeat(1000));
    const tokenTime = (length: number): number => {
      const token = 'q'.repeat(length);
      const samples: number[] = [];
      for (let round = 0; round < 5; round += 1) {
        const started = cpuMs();
        for (let rep = 0; rep < 3; rep += 1) {
          expect(evidenceValueTextHasBlockedStructure(token)).toBe(false);
        }
        samples.push((cpuMs() - started) / 3);
      }
      samples.sort((left, right) => left - right);
      return samples[2]!;
    };
    const smallTokenMs = tokenTime(1000);
    const largeTokenMs = tokenTime(8000);
    expect(largeTokenMs).toBeLessThan(120);
    expect(largeTokenMs).toBeLessThan(Math.max(smallTokenMs * 12, 40));

    const multiTime = (count: number): number => {
      const value = Array.from({ length: count }, (_, index) => `q${index % 10}`).join(' ');
      const samples: number[] = [];
      for (let round = 0; round < 3; round += 1) {
        const started = cpuMs();
        expect(evidenceValueTextHasBlockedStructure(value)).toBe(false);
        samples.push(cpuMs() - started);
      }
      samples.sort((left, right) => left - right);
      return samples[1]!;
    };
    const smallMultiMs = multiTime(64);
    const largeMultiMs = multiTime(256);
    expect(largeMultiMs).toBeLessThan(250);
    expect(largeMultiMs).toBeLessThan(Math.max(smallMultiMs * 12, 120));

    const longTokenStarted = cpuMs();
    expect(evidenceValueTextHasBlockedStructure('a'.repeat(8000))).toBe(false);
    expect(cpuMs() - longTokenStarted).toBeLessThan(100);
    for (const length of [8193, 20000]) {
      const value = 'a'.repeat(length);
      const started = cpuMs();
      expect(evidenceValueTextHasBlockedStructure(value)).toBe(true);
      const decision = classifyEvidence('I use VS Code', value);
      expect(decision.outcome).toBe('not_direct');
      expect(decision.blockers.some((blocker) => blocker.code === 'VALUE_IN_BLOCKED_CLAUSE')).toBe(true);
      expect(classifyEvidenceDirectness('I use VS Code', value).trusted).toBe(false);
      expect(candidateValueMatchesQuote('preference', { value }, 'I use VS Code')).toBe(false);
      expect(cpuMs() - started).toBeLessThan(250);
    }
  });

  it('keeps 64/128/256-token multi-word classify and directness bounded with deterministic scope offsets', () => {
    const value = 'VS Code';
    const texts = new Map<number, string>();
    for (const count of [64, 128, 256]) {
      const words = Array.from({ length: count - 4 }, (_, index) => `w${index % 10}`).join(' ');
      texts.set(count, `I use VS Code ${words}`);
    }
    for (const text of texts.values()) {
      for (let warm = 0; warm < 5; warm += 1) classifyEvidence(text, value);
    }
    const medians = new Map<number, number>();
    for (const [count, text] of texts) {
      const samples: number[] = [];
      for (let round = 0; round < 5; round += 1) {
        const started = cpuMs();
        for (let rep = 0; rep < 10; rep += 1) {
          classifyEvidence(text, value);
        }
        samples.push((cpuMs() - started) / 10);
      }
      samples.sort((left, right) => left - right);
      medians.set(count, samples[2]!);
    }
    for (const count of [64, 128, 256]) {
      expect({ count, median: medians.get(count)! }).toEqual({ count, median: expect.any(Number) });
      expect(medians.get(count)!).toBeLessThan(80);
    }
    expect(medians.get(256)!).toBeLessThan(Math.max(medians.get(64)! * 12, 60));
    for (const count of [64, 128, 256]) {
      const text = texts.get(count)!;
      const first = classifyEvidence(text, value);
      const second = classifyEvidence(text, value);
      expect(second).toEqual(first);
      expect(first.scope.end).toBe(text.length);
      expect(first.blockers.length).toBeLessThanOrEqual(32);
      const direct = classifyEvidenceDirectness(text, value);
      expect(direct.trusted).toBe(first.outcome === 'direct');
      expect(classifyEvidenceDirectness(text, value)).toEqual(direct);
    }
  });

  it('fails closed on oversized context chunk in O(1) without scanning or OOM', () => {
    const hugeChunk = '```\n' + 'x'.repeat(2_000_000);
    const started = cpuMs();
    const decision = classifyEvidence('I use VS Code', 'VS Code', {
      chunk: { text: hugeChunk }, quoteKind: 'quote', meta: { spanStart: 0, spanEnd: 14 },
    });
    expect(decision).toMatchObject({ outcome: 'undecided', reason: 'SCOPE_OR_TOKEN_CAP', blockers: [] });
    expect(decision.scope).toMatchObject({ truncated: true, capped: true });
    expect(cpuMs() - started).toBeLessThan(500);
  });

  it('keeps heap plateau in a low-heap child process (64MB old space, no cache/state)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mebular-b1-evidence-perf-'));
    tempDirs.push(dir);
    const scriptPath = join(dir, 'child.cjs');
    const script = `
const fs = require('fs');
const path = require('path');
const ts = require(path.join(process.cwd(), 'node_modules', 'typescript'));
const crypto = require('crypto');
const dir = process.argv[2];
const cache = new Map();
function load(rel, fromDir) {
  const rawRel = path.posix.normalize(path.posix.join(fromDir || '.', rel));
  const normRel = rawRel.endsWith('.js') ? rawRel.replace(/\\.js$/, '.ts') : rawRel;
  const cached = cache.get(normRel);
  if (cached) return cached.exports;
  const src = fs.readFileSync(path.join(dir, normRel), 'utf8');
  const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
  const mod = { exports: {} };
  cache.set(normRel, mod);
  const req = (id) => {
    if (id === 'node:crypto') return crypto;
    if (id.startsWith('.') && id.endsWith('.js')) return load(id, path.posix.dirname(normRel));
    throw new Error('unexpected require: ' + id);
  };
  new Function('require', 'module', 'exports', js)(req, mod, mod.exports);
  return mod.exports;
}
const ev = load('./evidence.js', '.');
const values = ['zephyr-42', 'Ｖｉｍ', '😀', 'A\\u030Angela', 'John张三', '妈妈', 'x'.repeat(80), 'a\\u200bpple', 'VS Code no\\u200blonger John'];
const texts = [
  'I use VALUE', 'My editor is VALUE', 'The editor I recommend is VALUE',
  'My friend uses VALUE', 'John said I use VALUE', "I don't use VALUE",
  '我的编辑器是 VALUE', '张三说我喜欢使用 VALUE', '请记住以后使用 VALUE 编辑',
  'I use VALUE because John makes it easy', 'x'.repeat(320), '我'.repeat(320),
  "John's decision ".repeat(40),
];
const groups = [];
const multiTokenTexts = [64, 128, 256].map((count) => {
  const words = [];
  for (let i = 0; i < count - 4; i += 1) words.push('w' + (i % 10));
  return 'I use VS Code ' + words.join(' ');
});
for (let i = 0; i < values.length; i += 1) {
  const v = values[i];
  groups.push(texts.map((text) => text.split('VALUE').join(v).slice(0, 2200)));
}
function run(rounds) {
  let count = 0;
  for (let r = 0; r < rounds; r += 1) {
    for (let g = 0; g < groups.length; g += 1) {
      const v = values[g];
      for (const text of groups[g]) {
        const decision = ev.classifyEvidence(text, v);
        if (decision.blockers.length > 32) throw new Error('blocker cap violated');
        if (decision.scope.start !== 0 || decision.scope.end !== text.length) throw new Error('scope offset');
        count += 1;
      }
    }
    for (const text of multiTokenTexts) {
      const decision = ev.classifyEvidence(text, 'VS Code');
      if (decision.blockers.length > 32) throw new Error('multi-token blocker cap violated');
      if (decision.scope.start !== 0 || decision.scope.end !== text.length) throw new Error('multi-token scope offset');
      const direct = ev.classifyEvidenceDirectness(text, 'VS Code');
      if (typeof direct.trusted !== 'boolean' || direct.trusted) throw new Error('multi-token directness failed');
      count += 1;
    }
  }
  return count;
}
run(1);
global.gc();
const base = process.memoryUsage().heapUsed;
run(3);
global.gc();
const after1 = process.memoryUsage().heapUsed;
run(3);
global.gc();
const after2 = process.memoryUsage().heapUsed;
const hugeText = 'x'.repeat(500000);
const hugeDecision = ev.classifyEvidence(hugeText, 'VS Code');
if (hugeDecision.outcome !== 'undecided' || hugeDecision.reason !== 'SCOPE_OR_TOKEN_CAP'
  || !hugeDecision.scope.capped || hugeDecision.scope.end !== hugeText.length) {
  throw new Error('huge input budget failed');
}
const hugeChunk = 'x'.repeat(500000);
const hugeContext = ev.classifyEvidence('I use VS Code', 'VS Code', {
  chunk: { text: hugeChunk }, quoteKind: 'quote', meta: { spanStart: 0, spanEnd: 14 },
});
if (hugeContext.outcome !== 'undecided' || hugeContext.reason !== 'SCOPE_OR_TOKEN_CAP'
  || !hugeContext.scope.capped || !hugeContext.scope.truncated) {
  throw new Error('huge context budget failed');
}
const longToken = 'a'.repeat(8000);
for (let i = 0; i < 5; i += 1) {
  const longValueDecision = ev.classifyEvidence('I use VS Code', 'a'.repeat(4096));
  if (longValueDecision.outcome === 'direct') throw new Error('long value budget failed');
  const longTokenDecision = ev.classifyEvidence(longToken, 'VS Code');
  if (longTokenDecision.outcome === 'direct') throw new Error('long token budget failed');
}
const r6PhraseDecision = ev.classifyEvidence('I use VS Code no\\u200blonger John', 'VS Code no\\u200blonger John');
if (r6PhraseDecision.outcome === 'direct') throw new Error('r6 phrase split failed');
const r6OverDecision = ev.classifyEvidence('I use VS Code', 'a'.repeat(20000));
if (r6OverDecision.outcome !== 'not_direct') throw new Error('r6 over-limit value failed');
const r6DetDecision = ev.classifyEvidence('I use a\\u200bpple', 'a\\u200bpple');
if (r6DetDecision.outcome !== 'direct') throw new Error('r6 leading det positive failed');
process.stdout.write(JSON.stringify({
  base, after1, after2, delta: after2 - after1,
  hugeReason: hugeDecision.reason, hugeCapped: hugeDecision.scope.capped,
  hugeContextReason: hugeContext.reason, hugeContextCapped: hugeContext.scope.capped,
}));
`;
    writeFileSync(scriptPath, script, 'utf8');
    const result = spawnSync(
      process.execPath,
      ['--expose-gc', '--max-old-space-size=64', scriptPath, 'packages/memory-runtime/src/sidecar'],
      { cwd: process.cwd(), encoding: 'utf8', timeout: 120_000 },
    );
    expect({ status: result.status, stderr: result.stderr }).toMatchObject({ status: 0 });
    const metrics = JSON.parse(result.stdout) as {
      base: number; after1: number; after2: number; delta: number;
      hugeReason: string; hugeCapped: boolean;
      hugeContextReason: string; hugeContextCapped: boolean;
    };
    expect(metrics.after2).toBeLessThan(48 * 1024 * 1024);
    expect(Math.abs(metrics.delta)).toBeLessThan(8 * 1024 * 1024);
    expect(metrics.hugeReason).toBe('SCOPE_OR_TOKEN_CAP');
    expect(metrics.hugeCapped).toBe(true);
    expect(metrics.hugeContextReason).toBe('SCOPE_OR_TOKEN_CAP');
    expect(metrics.hugeContextCapped).toBe(true);
  });
});

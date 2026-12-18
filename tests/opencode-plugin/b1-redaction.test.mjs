import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from '@jest/globals';
import {
  B1_REDACTION_PLACEHOLDERS,
  B1_REDACTION_POLICY_VERSION,
  redactB1,
} from '../../packages/opencode-plugin/redaction.js';

const FIXTURE_PATH = fileURLToPath(
  new URL('../fixtures/memory-extraction-b1/b1-r12-redaction-b1-rules-1.json', import.meta.url),
);
const FIXTURE_SHA = 'fa70430fe7b29293a89d7c04879dd38e50a367819e26970391ac03efb018208c';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

describe('canonical redaction b1-rules-1 (PR-1)', () => {
  const raw = readFileSync(FIXTURE_PATH);
  const fixture = JSON.parse(raw.toString('utf8'));

  it('binds the frozen r12 fixture bytes and 112 vectors', () => {
    expect(sha256(raw)).toBe(FIXTURE_SHA);
    expect(fixture.version).toBe('b1-rules-1');
    expect(B1_REDACTION_POLICY_VERSION).toBe('b1-rules-1');
    expect(fixture.vectors).toHaveLength(112);
    expect(fixture.placeholders).toEqual([...B1_REDACTION_PLACEHOLDERS]);
  });

  it('matches all 112 vectors exactly and is a byte-level fixed point', () => {
    for (const vector of fixture.vectors) {
      const options = { injectedLiterals: vector.injectedLiterals ?? [] };
      const out = redactB1(vector.input, options).text;
      expect({ name: vector.name, out }).toEqual({ name: vector.name, out: vector.output });
      const twice = redactB1(out, options).text;
      expect(Buffer.compare(Buffer.from(twice, 'utf8'), Buffer.from(out, 'utf8'))).toBe(0);
    }
  });

  it('covers R4 sentence punctuation exclusions and internal weak separators', () => {
    expect(redactB1('Bearer abc123.').text).toBe('[redacted:bearer].');
    expect(redactB1('Bearer abcDEF.').text).toBe('[redacted:bearer].');
    expect(redactB1('Bearer ab.cd-12').text).toBe('[redacted:bearer]');
    expect(redactB1('Bearer ab.cd-ef').text).toBe('[redacted:bearer]');
    expect(redactB1('Bearer ab_cd').text).toBe('[redacted:bearer]');
    expect(redactB1('Bearer abc/def').text).toBe('[redacted:bearer]');
    for (const phrase of [
      'Bearer tokens.',
      'Bearer Token.',
      'Bearer authentication.',
      'Bearer token-based',
      'Bearer tokens,',
      'Bearer authentication is required.',
      'Bearer of good news',
      'Bearer authentication',
    ]) {
      expect(redactB1(phrase).text).toBe(phrase);
    }
  });

  it('covers strict standalone Basic positives and negatives without partial redaction', () => {
    for (const positive of [
      'Basic YTpi',
      'Basic dTpw',
      'Basic dXNlcjpwYXNz',
      'Basic dXNlcjpwYXNzMQ',
      'Basic dXNlcjpwYXNzMQ==',
      'Basic alice:secret123',
      'Basic svc1:letmein',
      'Basic user:p@ss',
    ]) {
      expect(redactB1(positive).text).toBe('[redacted:basic]');
    }
    for (const negative of [
      'Basic a:b',
      'Basic authentication:required',
      'Basic settings:abc',
      'Basic dXNlcjpwYXNz=',
      'Basic dXNlcjpwYXNzMQ=',
      'Basic dXNlcjpwYXNzMQ===',
      'Basic dXNlcjpwYXNzMR',
      'Basic dXNlcjo=',
      'Basic OnBhc3M=',
      'Basic QWJjZGVm',
      'Basic user:',
      'Basic authentication',
      'Basic authentication: required',
      'Basic settings',
    ]) {
      expect(redactB1(negative).text).toBe(negative);
    }
  });

  it('covers R8 prefix-aware keys, JSON/escaped values and ordinary text negatives', () => {
    expect(redactB1('OPENAI_API_KEY=value123').text).toBe('OPENAI_API_KEY=[redacted:assignment]');
    expect(redactB1('DB_PASSWORD=value123').text).toBe('DB_PASSWORD=[redacted:assignment]');
    expect(redactB1('oauthClientSecret=value123').text).toBe('oauthClientSecret=[redacted:assignment]');
    expect(redactB1('xAuthToken=value123').text).toBe('xAuthToken=[redacted:assignment]');
    expect(redactB1('{"OPENAI_API_KEY":"value123","xAuthToken":"value456"}').text)
      .toBe('{"OPENAI_API_KEY":[redacted:assignment],"xAuthToken":[redacted:assignment]}');
    expect(redactB1('password=abc,def').text).toBe('password=[redacted:assignment]');
    expect(redactB1('password=abc}def').text).toBe('password=[redacted:assignment]');
    expect(redactB1('password=abc, token=xyz').text)
      .toBe('password=[redacted:assignment], token=[redacted:assignment]');
    expect(redactB1('The monkey=banana and passwordless=true; authentication tokens are fine.').text)
      .toBe('The monkey=banana and passwordless=true; authentication tokens are fine.');
  });

  it('masks unclosed multi-line PEM through EOF and keeps idempotence', () => {
    const input = 'before\n-----BEGIN PRIVATE KEY-----\nMIIB\nSECRETBODY\nline4\n';
    expect(redactB1(input).text).toBe('before\n[redacted:pem]');
    expect(redactB1(redactB1(input).text).text).toBe('before\n[redacted:pem]');
  });

  it('removes raw synthetic secrets from nested tool/JSON strings (no raw leakage)', () => {
    const secrets = [
      'hosttoken-12345678',
      'correct horse battery',
      'hunter2',
      'alice@example.com',
      'AKIAIOSFODNN7EXAMPLE',
    ];
    const payload = JSON.stringify({
      tool_input: JSON.stringify({
        password: 'correct horse battery',
        secret: 'hunter2',
        note: 'use hosttoken-12345678',
        contact: 'alice@example.com',
        cloud: 'AKIAIOSFODNN7EXAMPLE',
      }),
      list: ['Authorization: Basic dXNlcjpwYXNz', 'Bearer abc123'],
    });
    const redacted = redactB1(payload, { injectedLiterals: [secrets[0]] }).text;
    for (const secret of secrets) expect(redacted).not.toContain(secret);
    expect(redacted).toContain('[redacted:token]');
    expect(redacted).toContain('[redacted:assignment]');
    expect(redacted).toContain('[redacted:secret]');
    expect(redacted).toContain('[redacted:email]');
    expect(redacted).toContain('[redacted:auth]');
    expect(redacted).toContain('[redacted:bearer]');
    expect(redactB1(redacted, { injectedLiterals: [secrets[0]] }).text).toBe(redacted);
  });

  it('R12 fast-path prevents catastrophic backtracking on long CJK while preserving address semantics', () => {
    for (const length of [16000, 70000, 230400]) {
      const text = '汉'.repeat(length);
      const started = performance.now();
      const out = redactB1(text).text;
      const elapsed = performance.now() - started;
      expect(out).toBe(text);
      expect(elapsed).toBeLessThan(length >= 200000 ? 4000 : 1500);
    }
    expect(redactB1('地址：北京市朝阳区建国路88号').text).toBe('地址：[redacted:address]');
    // Markers present but not in a valid bounded address pattern remain unchanged.
    const farApart = `${'汉'.repeat(500)}省${'汉'.repeat(500)}路${'汉'.repeat(500)}号`;
    const started = performance.now();
    expect(redactB1(farApart).text).toBe(farApart);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('R12 linear implementation matches old regex oracle on structured and 3000 random strings', () => {
    const oraclePattern = /(?:[\u4e00-\u9fa5]{2,}(?:省|市|区|县)){1,3}[\u4e00-\u9fa5A-Za-z0-9]{1,20}(?:路|街|大道|巷)[\u4e00-\u9fa5A-Za-z0-9]{0,20}(?:号|弄)/g;
    const oracle = (value) => value.replace(oraclePattern, '[redacted:address]');
    const admins = ['省', '市', '区', '县'];
    const roads = ['路', '街', '大道', '巷'];
    const suffixes = ['号', '弄'];
    const prefixes = ['', '汉汉', '汉汉汉', 'a汉汉', '汉a汉汉'];
    const mids = ['', 'x', 'x'.repeat(20), 'x'.repeat(21), 'a'.repeat(20), 'a'.repeat(21), '1'];
    const tails = ['', '1', 'a'.repeat(20), 'a'.repeat(21), '1'.repeat(20)];
    for (const admin of admins) {
      for (const road of roads) {
        for (const suffix of suffixes) {
          for (const prefix of prefixes) {
            for (const mid of mids) {
              for (const tail of tails) {
                const input = `${prefix}${admin}${mid}${road}${tail}${suffix}`;
                expect({ input, out: redactB1(input).text }).toEqual({ input, out: oracle(input) });
              }
            }
          }
        }
      }
    }
    for (const multi of [
      '北京市朝阳区建国路88号',
      '广东省深圳市南山区科技园大道100弄',
      '汉汉省汉市汉区汉县x路1号',
      '汉汉省市市市x路1号',
      '汉汉省汉市x巷2弄',
      '汉汉省市路号',
    ]) {
      expect(redactB1(multi).text).toBe(oracle(multi));
    }
    let seed = 0x12345678;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const alphabet = ['省', '市', '区', '县', '路', '街', '大', '道', '巷', '号', '弄', '汉', '京', '朝', '阳', 'a', 'Z', '1', ' ', '😀'];
    for (let index = 0; index < 3000; index += 1) {
      const length = Math.floor(random() * 16);
      let input = '';
      for (let pos = 0; pos < length; pos += 1) {
        input += alphabet[Math.floor(random() * alphabet.length)];
      }
      const expected = oracle(input);
      const actual = redactB1(input).text;
      expect({ input, out: actual }).toEqual({ input, out: expected });
      expect(redactB1(actual).text).toBe(actual);
    }
    // Placeholder/idempotent secondary input and emoji/ASCII boundaries.
    expect(redactB1('[redacted:address] 北京市朝阳区建国路88号 😀').text)
      .toBe('[redacted:address] [redacted:address] 😀');
  });

  it('R12 adversarial long-CJK counterexamples are linear and unchanged', () => {
    for (const length of [16000, 70000, 230400]) {
      const counterexample = `${'汉'.repeat(length)}省${'x'.repeat(25)}市x路1号`;
      const started = performance.now();
      const result = redactB1(counterexample);
      const elapsed = performance.now() - started;
      expect(result.text).toBe(counterexample);
      expect(result.rules).toEqual([]);
      expect(elapsed).toBeLessThan(length >= 200000 ? 4000 : 1500);

      // Multiple admin/road/suffix markers present but rejected by bounded
      // middle/prefix constraints (must stay fast and unchanged).
      for (const tail of [
        `省${'x'.repeat(25)}市x路1号`,
        `省${'x'.repeat(25)}市x街1弄`,
        `省${'x'.repeat(25)}市x大道1号`,
        `省市区县${'x'.repeat(25)}路1号`,
      ]) {
        const multiMarkers = `${'汉'.repeat(length)}${tail}`;
        const started2 = performance.now();
        const result2 = redactB1(multiMarkers);
        const elapsed2 = performance.now() - started2;
        expect(result2.text).toBe(multiMarkers);
        expect(result2.rules).toEqual([]);
        expect(elapsed2).toBeLessThan(length >= 200000 ? 4000 : 1500);
      }
    }
    const positive = '地址：北京市朝阳区建国路88号';
    expect(redactB1(positive).text).toBe('地址：[redacted:address]');
  });
});

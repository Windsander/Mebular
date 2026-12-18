// Canonical B1 redaction policy `b1-rules-1` (R1..R12, fixed order).
//
// Byte-for-byte mirror of `packages/opencode-plugin/redaction.js`. Both sides
// are verified against the frozen 112-vector conformance fixture. Legacy
// `redactText` in text.ts is unchanged for the pre-B1 heuristic path.

export const B1_REDACTION_POLICY_VERSION = 'b1-rules-1';

export const B1_REDACTION_PLACEHOLDERS: readonly string[] = Object.freeze([
  '[redacted:token]',
  '[redacted:path]',
  '[redacted:auth]',
  '[redacted:bearer]',
  '[redacted:basic]',
  '[redacted:secret]',
  '[redacted:pem]',
  '[redacted:assignment]',
  '[redacted:email]',
  '[redacted:phone]',
  '[redacted:id]',
  '[redacted:card]',
  '[redacted:address]',
]);

const R1_LONG_TOKEN_RE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g;
const R2_PATH_RE = /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)[^\s"'<>]{1,64}/g;
const R3_AUTH_RE = /(authorization\s*[:=]\s*(?:bearer|basic)\s+)[^\s,;"']+/gi;
const R4_BEARER_RE = /\bbearer[ \t]+((?:[A-Za-z0-9_~+/=]|[.-](?=[A-Za-z0-9_~+/=])){4,})(?![A-Za-z0-9_~+/=]|[.-](?=[A-Za-z0-9_~+/=]))/gi;
const R5_BASIC_RE = /\bbasic[ \t]+(?:[A-Za-z0-9._%+-]+:[^\s,;"']+|[A-Za-z0-9+/=]{4,})(?![A-Za-z0-9+/=])/gi;
const R6_SECRET_RE = /\b(?:sk|pk)-[A-Za-z0-9_-]{8,}\b|\bgh[pous]_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}\b|\bxox[baprs]-[A-Za-z0-9-]{10,}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const R7_PEM_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*/g;
const R8_ASSIGNMENT_RE = /((?:"|'|\\")?(?:(?<![A-Za-z0-9])|(?<=[a-z0-9])(?=[A-Z]))(?:(?:auth|api|access|refresh|id|session|bearer|secret|csrf|xsrf|oauth)[_-]?token|(?:auth|api|access|secret|private|session|signing|encryption|master)[_-]?key|(?:api|token|app|client|oauth|webhook|signing|jwt|session|encryption)[_-]?secret|credentials?|cookie|passphrase|password|passwd|secret|token)\b(?:"|'|\\")?\s*[:=]\s*)(?!\[redacted:)(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\\"(?:[^"\\\n]|\\.)*?\\"|(?:[,;}\]]*[^\s"';,}\]])+)/gi;
const R9_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const R10_PHONE_RE = /(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)|(?<![0-9A-Za-z])\+\d{1,3}[- ]?\d{6,12}(?![0-9A-Za-z])/g;
const R11_ID_RE = /(?<![0-9A-Za-z])\d{17}[0-9Xx](?![0-9A-Za-z])/g;
const R11_CARD_RE = /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g;
const R12_ADMIN_RE = /[省市区县]/u;
const R12_ROAD_RE = /(?:路|街|大道|巷)/u;
const R12_SUFFIX_RE = /[号弄]/u;

function r12IsCjk(char: string): boolean {
  const code = char.charCodeAt(0);
  return code >= 0x4e00 && code <= 0x9fa5;
}

function r12IsD(char: string): boolean {
  const code = char.charCodeAt(0);
  if (code >= 0x4e00 && code <= 0x9fa5) return true;
  if (code >= 48 && code <= 57) return true;
  if (code >= 65 && code <= 90) return true;
  if (code >= 97 && code <= 122) return true;
  return false;
}

function r12IsAdmin(char: string): boolean {
  return char === '省' || char === '市' || char === '区' || char === '县';
}

function r12IsSuffix(char: string): boolean {
  return char === '号' || char === '弄';
}

function r12RoadLength(text: string, index: number): number {
  const char = text.charAt(index);
  if (char === '路' || char === '街' || char === '巷') return 1;
  if (char === '大' && text.charAt(index + 1) === '道') return 2;
  return 0;
}

/**
 * Linear-time R12 address redaction. Replicates the frozen regex semantics
 * (leftmost + greedy P{1,3}/D{1,20}/D{0,20}, global resume) without running a
 * backtracking regex over unbounded text:
 * - precompute D-run ends, admin positions and deterministic completion(q) for
 *   M/R/T/S in bounded O(1) windows (max 20+2+20+1 chars);
 * - DP over at most 3 admin groups per C-run (suffix-best index arrays),
 *   O(admin positions) per run and O(n) overall;
 * - scan runs left-to-right, replacing exact greedy spans.
 */
function redactR12Text(text: string): string {
  const n = text.length;
  if (n === 0) return text;
  if (!R12_ADMIN_RE.test(text) || !R12_ROAD_RE.test(text) || !R12_SUFFIX_RE.test(text)) return text;
  const dRunEnd = new Int32Array(n + 1);
  dRunEnd[n] = n;
  for (let index = n - 1; index >= 0; index -= 1) {
    dRunEnd[index] = r12IsD(text.charAt(index)) ? (dRunEnd[index + 1] ?? n) : index;
  }
  const completionCache = new Int32Array(n + 1).fill(-1);
  const completion = (q: number): number | null => {
    if (q >= n) return null;
    const cached = completionCache[q] ?? -1;
    if (cached !== -1) return cached === 0 ? null : cached;
    const maxM = Math.min(20, (dRunEnd[q] ?? q) - q);
    let result = 0;
    for (let m = maxM; m >= 1 && result === 0; m -= 1) {
      const p = q + m;
      const roadLength = r12RoadLength(text, p);
      if (roadLength === 0) continue;
      const after = p + roadLength;
      const maxT = Math.min(20, (dRunEnd[after] ?? after) - after);
      for (let t = maxT; t >= 0; t -= 1) {
        if (r12IsSuffix(text.charAt(after + t))) {
          result = after + t + 1;
          break;
        }
      }
    }
    completionCache[q] = result;
    return result === 0 ? null : result;
  };
  const runs: Array<{ L: number; R: number; adminPositions: number[]; s1: Array<number | null> | null; maxI: number }> = [];
  let index = 0;
  while (index < n) {
    if (!r12IsCjk(text.charAt(index))) {
      index += 1;
      continue;
    }
    const L = index;
    while (index < n && r12IsCjk(text.charAt(index))) index += 1;
    const R = index;
    const adminPositions: number[] = [];
    for (let cursor = L; cursor < R; cursor += 1) {
      if (r12IsAdmin(text.charAt(cursor))) adminPositions.push(cursor);
    }
    const m = adminPositions.length;
    if (m === 0) {
      runs.push({ L, R, adminPositions, s1: null, maxI: -1 });
      continue;
    }
    const comp: Array<number | null> = new Array(m);
    for (let i = 0; i < m; i += 1) comp[i] = completion((adminPositions[i] ?? 0) + 1);
    const computeSuccess = (prev: Array<number | null>): Array<number | null> => {
      const suffixBest: number[] = new Array(m);
      let best = -1;
      for (let i = m - 1; i >= 0; i -= 1) {
        if (prev[i] !== null) best = i;
        suffixBest[i] = best;
      }
      const out: Array<number | null> = new Array(m);
      let lb = 0;
      for (let i = 0; i < m; i += 1) {
        const minPosition = (adminPositions[i] ?? 0) + 3;
        while (lb < m && (adminPositions[lb] ?? 0) < minPosition) lb += 1;
        const nextIndex = lb < m ? (suffixBest[lb] ?? -1) : -1;
        const nextValue = nextIndex !== -1 ? (prev[nextIndex] ?? null) : null;
        out[i] = nextValue ?? comp[i] ?? null;
      }
      return out;
    };
    const s2 = computeSuccess(comp);
    const s1 = computeSuccess(s2);
    let maxI = -1;
    for (let i = m - 1; i >= 0; i -= 1) {
      if (s1[i] !== null) {
        maxI = i;
        break;
      }
    }
    runs.push({ L, R, adminPositions, s1, maxI });
  }
  let output = '';
  let last = 0;
  let cursor = 0;
  for (const run of runs) {
    if (run.R <= cursor) continue;
    if (run.maxI !== -1 && run.s1 !== null) {
      while (run.maxI !== -1 && run.s1 !== null) {
        const start = Math.max(cursor, run.L);
        if (start >= run.R) break;
        const maxI = run.maxI;
        const finalAdmin = run.adminPositions[maxI] ?? -1;
        if (finalAdmin < start + 2) break;
        const matchEnd = run.s1[maxI] ?? null;
        if (matchEnd === null) break;
        output += `${text.slice(last, start)}[redacted:address]`;
        last = matchEnd;
        cursor = matchEnd;
      }
    }
    if (cursor < run.R) cursor = run.R;
  }
  output += text.slice(last);
  return output;
}
function countWeakSeparators(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === '.' || value[index] === '-') count += 1;
  }
  return count;
}

function validBearerToken(token: string): boolean {
  const core = token.replace(/[.-]+$/u, '');
  if (core.length < 4) return false;
  if (core.length >= 16) return true;
  if (/[0-9]/u.test(core)) return true;
  const upper = (core.match(/[A-Z]/gu) ?? []).length;
  const lower = (core.match(/[a-z]/gu) ?? []).length;
  if (upper >= 2 && lower >= 1) return true;
  if (/[_~+/=]/u.test(core)) return true;
  return countWeakSeparators(core) >= 2;
}

function validBasicPadded(token: string): boolean {
  if (token.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(token)) return false;
  const decoded = Buffer.from(token, 'base64');
  return decoded.toString('base64') === token;
}

function validBasicUnpadded(token: string): boolean {
  if (token.length % 4 === 1) return false;
  if (!/^[A-Za-z0-9+/]+$/u.test(token)) return false;
  const decoded = Buffer.from(token, 'base64');
  const canonical = decoded.toString('base64').replace(/=+$/u, '');
  return canonical === token;
}

function validBasicToken(match: string): boolean {
  const separator = match.search(/[ \t]/u);
  const token = match.slice(separator).trimStart();
  if (token.includes(':')) {
    const parts = token.split(':');
    const user = parts[0] ?? '';
    const pass = parts.slice(1).join(':');
    if (!user || !pass) return false;
    if (user.length + pass.length + 1 < 4) return false;
    const combined = `${user}${pass}`;
    return /[0-9]/u.test(combined) || /[^A-Za-z]/u.test(combined);
  }
  if (token.length < 4) return false;
  if (!/^[A-Za-z0-9+/=]+$/u.test(token)) return false;
  if (token.includes('=')) {
    if (!validBasicPadded(token)) return false;
  } else if (!validBasicUnpadded(token)) {
    return false;
  }
  const decoded = Buffer.from(token, 'base64');
  const colon = decoded.indexOf(0x3a);
  return colon > 0 && colon < decoded.length - 1;
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let value = digits.charCodeAt(index) - 48;
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

export interface B1RedactionResult {
  text: string;
  applied: boolean;
  rules: string[];
}

export interface B1RedactionOptions {
  injectedLiterals?: string[];
}

/** Apply canonical `b1-rules-1` redaction. */
export function redactB1(value: unknown, options: B1RedactionOptions = {}): B1RedactionResult {
  let text = String(value ?? '');
  const rules: string[] = [];
  if (!text) return { text, applied: false, rules };

  const apply = (rule: string, next: string): void => {
    if (next !== text) {
      text = next;
      if (!rules.includes(rule)) rules.push(rule);
    }
  };

  const literals = Array.isArray(options.injectedLiterals)
    ? options.injectedLiterals
      .filter((item): item is string => typeof item === 'string' && item.length >= 8)
      .slice()
      .sort((left, right) => right.length - left.length)
    : [];
  for (const literal of literals) {
    if (text.includes(literal)) apply('R1', text.split(literal).join('[redacted:token]'));
  }
  apply('R1', text.replace(R1_LONG_TOKEN_RE, '[redacted:token]'));
  apply('R2', text.replace(R2_PATH_RE, '[redacted:path]'));
  apply('R3', text.replace(R3_AUTH_RE, '$1[redacted:auth]'));
  apply('R4', text.replace(R4_BEARER_RE, (match: string, token: string) => (
    validBearerToken(token) ? '[redacted:bearer]' : match
  )));
  apply('R5', text.replace(R5_BASIC_RE, (match: string) => (
    validBasicToken(match) ? '[redacted:basic]' : match
  )));
  apply('R6', text.replace(R6_SECRET_RE, '[redacted:secret]'));
  apply('R7', text.replace(R7_PEM_RE, '[redacted:pem]'));
  apply('R8', text.replace(R8_ASSIGNMENT_RE, '$1[redacted:assignment]'));
  apply('R9', text.replace(R9_EMAIL_RE, '[redacted:email]'));
  apply('R10', text.replace(R10_PHONE_RE, '[redacted:phone]'));
  apply('R11', text.replace(R11_ID_RE, '[redacted:id]'));
  apply('R11', text.replace(R11_CARD_RE, (match: string) => (
    luhnValid(match.replace(/[^0-9]/gu, '')) ? '[redacted:card]' : match
  )));
  apply('R12', redactR12Text(text));
  return { text, applied: rules.length > 0, rules };
}

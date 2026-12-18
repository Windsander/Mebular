// Canonical B1 redaction policy `b1-rules-1` (R1..R12, fixed order).
//
// This module is pure/deterministic and byte-for-byte mirrored by the sidecar
// `packages/memory-runtime/src/sidecar/redaction.ts`. Both sides are verified
// against the frozen 112-vector conformance fixture. The legacy `redactText`
// in index.js stays untouched for the pre-B1 heuristic path so existing
// behavior and tests remain stable.

export const B1_REDACTION_POLICY_VERSION = 'b1-rules-1';

export const B1_REDACTION_PLACEHOLDERS = Object.freeze([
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
const R12_ADDRESS_RE = /(?:[\u4e00-\u9fa5]{2,}(?:省|市|区|县)){1,3}[\u4e00-\u9fa5A-Za-z0-9]{1,20}(?:路|街|大道|巷)[\u4e00-\u9fa5A-Za-z0-9]{0,20}(?:号|弄)/g;
// Linear-time required-marker prechecks: R12 cannot match without an admin
// marker + road marker + suffix marker in bounded proximity. This prevents
// catastrophic backtracking of the full R12 expression on long CJK text.
const R12_ADMIN_RE = /[省市区县]/u;
const R12_ROAD_RE = /(?:路|街|大道|巷)/u;
const R12_SUFFIX_RE = /[号弄]/u;
const R12_NEAR_RE = /[省市区县][\u4e00-\u9fa5A-Za-z0-9]{1,20}(?:路|街|大道|巷)[\u4e00-\u9fa5A-Za-z0-9]{0,20}[号弄]/u;

function redactR12Text(text) {
  if (!R12_ADMIN_RE.test(text) || !R12_ROAD_RE.test(text) || !R12_SUFFIX_RE.test(text)) return text;
  if (!R12_NEAR_RE.test(text)) return text;
  return text.replace(R12_ADDRESS_RE, '[redacted:address]');
}

function countWeakSeparators(value) {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === '.' || value[index] === '-') count += 1;
  }
  return count;
}

function validBearerToken(token) {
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

function validBasicPadded(token) {
  if (token.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(token)) return false;
  const decoded = Buffer.from(token, 'base64');
  return decoded.toString('base64') === token;
}

function validBasicUnpadded(token) {
  if (token.length % 4 === 1) return false;
  if (!/^[A-Za-z0-9+/]+$/u.test(token)) return false;
  const decoded = Buffer.from(token, 'base64');
  const canonical = decoded.toString('base64').replace(/=+$/u, '');
  return canonical === token;
}

function validBasicToken(match) {
  const separator = match.search(/[ \t]/u);
  const token = match.slice(separator).trimStart();
  if (token.includes(':')) {
    const [user, ...rest] = token.split(':');
    const pass = rest.join(':');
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
  if (colon <= 0 || colon >= decoded.length - 1) return false;
  return true;
}

function luhnValid(digits) {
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

/**
 * Apply canonical `b1-rules-1` redaction.
 *
 * @param {unknown} value
 * @param {{ injectedLiterals?: string[] }} [options]
 * @returns {{ text: string, applied: boolean, rules: string[] }}
 */
export function redactB1(value, options = {}) {
  let text = String(value ?? '');
  const rules = [];
  if (!text) return { text, applied: false, rules };

  const apply = (rule, next) => {
    if (next !== text) {
      text = next;
      if (!rules.includes(rule)) rules.push(rule);
    }
  };

  // R1: injected literals (longest first, len >= 8) then long opaque tokens.
  const literals = Array.isArray(options.injectedLiterals)
    ? options.injectedLiterals
      .filter((item) => typeof item === 'string' && item.length >= 8)
      .slice()
      .sort((left, right) => right.length - left.length)
    : [];
  for (const literal of literals) {
    if (text.includes(literal)) apply('R1', text.split(literal).join('[redacted:token]'));
  }
  apply('R1', text.replace(R1_LONG_TOKEN_RE, '[redacted:token]'));

  // R2: local user home/absolute path.
  apply('R2', text.replace(R2_PATH_RE, '[redacted:path]'));

  // R3: Authorization Basic/Bearer header prefix preserved.
  apply('R3', text.replace(R3_AUTH_RE, '$1[redacted:auth]'));

  // R4: standalone Bearer with strict token validation.
  apply('R4', text.replace(R4_BEARER_RE, (match, token) => (
    validBearerToken(token) ? '[redacted:bearer]' : match
  )));

  // R5: strict standalone Basic.
  apply('R5', text.replace(R5_BASIC_RE, (match) => (
    validBasicToken(match) ? '[redacted:basic]' : match
  )));

  // R6: API/JWT secrets.
  apply('R6', text.replace(R6_SECRET_RE, '[redacted:secret]'));

  // R7: PEM private keys; unclosed BEGIN runs to EOF (fail-closed).
  apply('R7', text.replace(R7_PEM_RE, '[redacted:pem]'));

  // R8: assignments with quoted/JSON/escaped values and prefix-aware keys.
  apply('R8', text.replace(R8_ASSIGNMENT_RE, '$1[redacted:assignment]'));

  // R9: email.
  apply('R9', text.replace(R9_EMAIL_RE, '[redacted:email]'));

  // R10: phone.
  apply('R10', text.replace(R10_PHONE_RE, '[redacted:phone]'));

  // R11: CN id then Luhn-valid card.
  apply('R11', text.replace(R11_ID_RE, '[redacted:id]'));
  apply('R11', text.replace(R11_CARD_RE, (match) => (
    luhnValid(match.replace(/[^0-9]/gu, '')) ? '[redacted:card]' : match
  )));

  // R12: high-confidence CN address.
  apply('R12', redactR12Text(text));

  return { text, applied: rules.length > 0, rules };
}

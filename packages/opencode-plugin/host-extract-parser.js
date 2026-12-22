// Host extraction output parser with explicit `empty_valid` vs `invalid` split.
//
// Legal `[]` / `{"candidates":[]}` (including fenced JSON) is an explicit
// abstention (`empty_valid`), never heuristic fallback. Empty/invalid JSON,
// timeout/error, or candidates that are all schema-invalid are `invalid`.

const CANDIDATE_KINDS = new Set(['fact', 'preference', 'episode', 'skill', 'observation', 'entity']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripFence(text) {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/iu.exec(trimmed);
  if (fenced) return fenced[1].trim();
  const fenceStart = trimmed.indexOf('```');
  if (fenceStart >= 0) {
    const rest = trimmed.slice(fenceStart);
    const match = /^```(?:json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```/iu.exec(rest);
    if (match && rest.replace(match[0], '').trim().length === 0) return match[1].trim();
  }
  return trimmed;
}

function normalizeParsedCandidate(value, options = {}) {
  if (!isObject(value)) return null;
  const kind = typeof value.kind === 'string' ? value.kind.trim() : '';
  if (!CANDIDATE_KINDS.has(kind)) return null;
  const data = isObject(value.data) ? value.data : isObject(value.content) ? value.content : null;
  if (!data) return null;
  if (Object.keys(data).length === 0) return null;
  const out = { kind, data };
  if (options.preserveEvidence === true && Array.isArray(value.evidence)) {
    out.evidence = value.evidence.filter((entry) => isObject(entry)).map((entry) => ({ ...entry }));
  }
  if (typeof value.domain === 'string' && value.domain.trim()) out.domain = value.domain.trim();
  if (Array.isArray(value.tags)) {
    out.tags = value.tags.filter((tag) => typeof tag === 'string' && tag.trim()).map((tag) => tag.trim());
  }
  if (Array.isArray(value.relatedTo)) {
    out.relatedTo = value.relatedTo.filter((tag) => typeof tag === 'string' && tag.trim()).map((tag) => tag.trim());
  }
  return out;
}

/**
 * @param {unknown} text
 * @returns {{kind:'empty_valid',candidates:[]}|{kind:'candidates_valid',candidates:object[]}|{kind:'invalid',reason:string}}
 */
export function parseHostExtractionOutput(text, options = {}) {
  if (typeof text !== 'string') return { kind: 'invalid', reason: 'empty_output' };
  const stripped = stripFence(text);
  if (stripped.length === 0) return { kind: 'invalid', reason: 'empty_output' };
  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    return { kind: 'invalid', reason: 'invalid_json' };
  }
  let list;
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (isObject(parsed) && Array.isArray(parsed.candidates)) {
    list = parsed.candidates;
  } else {
    return { kind: 'invalid', reason: 'invalid_schema' };
  }
  if (list.length === 0) return { kind: 'empty_valid', candidates: [] };
  const candidates = [];
  for (const item of list) {
    const candidate = normalizeParsedCandidate(item, options);
    if (candidate) candidates.push(candidate);
  }
  if (candidates.length === 0) return { kind: 'invalid', reason: 'all_candidates_invalid' };
  return { kind: 'candidates_valid', candidates };
}

export function hostExtractionErrorToInvalid(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (code === 'timeout') return { kind: 'invalid', reason: 'timeout' };
  if (code === 'aborted') return { kind: 'invalid', reason: 'aborted' };
  return { kind: 'invalid', reason: 'generate_error' };
}

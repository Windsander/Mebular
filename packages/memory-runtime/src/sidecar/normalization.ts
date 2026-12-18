// B1 normalization `nfkc-utf16-v1` with fixed Unicode/whitespace tables.
//
// Canonical steps (frozen in b1-r10-normalization-vectors.json):
//   1. NFKC by code point (base + combining-mark group)
//   2. remove U+FEFF/U+200B/U+2060, preserve U+200C/U+200D
//   3. map CRLF/CR/U+0085/U+2028/U+2029 to LF
//   4. collapse the fixed whitespace table to a single ASCII space and trim
//   5. map normalized UTF-16 indices back to original UTF-16 indices
//   6. strict unique substring match -> original slice span/quoteLength/hash
//
// No dependency on @mebular/core; pure deterministic functions.

import { createHash } from 'node:crypto';

export const B1_NORMALIZATION_VERSION = 'nfkc-utf16-v1' as const;
export const B1_NORMALIZATION_UNICODE_VERSION = '15.1.0' as const;

const ZERO_WIDTH_REMOVE = new Set(['\uFEFF', '\u200B', '\u2060']);
const NEWLINE_CHARS = new Set(['\r', '\u0085', '\u2028', '\u2029']);
const WHITESPACE_CODES = new Set([
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x0085, 0x00a0, 0x1680,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);
for (let code = 0x2000; code <= 0x200a; code += 1) WHITESPACE_CODES.add(code);

function isWhitespace(unit: string): boolean {
  if (unit.length !== 1) return false;
  return WHITESPACE_CODES.has(unit.charCodeAt(0));
}

function isCombiningMark(char: string): boolean {
  return /\p{M}/u.test(char);
}

interface MappedUnit {
  ch: string;
  start: number;
  end: number;
}

export interface B1NormalizedMappingUnit {
  start: number;
  end: number;
}

export interface B1NormalizedText {
  normalized: string;
  /** Parallel to normalized UTF-16 code units. */
  mapping: B1NormalizedMappingUnit[];
  normalizationVersion: typeof B1_NORMALIZATION_VERSION;
  unicodeVersion: typeof B1_NORMALIZATION_UNICODE_VERSION;
}

function nfkcWithMapping(input: string): MappedUnit[] {
  const raw: MappedUnit[] = [];
  let index = 0;
  while (index < input.length) {
    const cp = input.codePointAt(index);
    if (cp === undefined) break;
    let group = String.fromCodePoint(cp);
    let cursor = index + group.length;
    while (cursor < input.length) {
      const nextCp = input.codePointAt(cursor);
      if (nextCp === undefined) break;
      const next = String.fromCodePoint(nextCp);
      if (!isCombiningMark(next)) break;
      group += next;
      cursor += next.length;
    }
    const normalizedGroup = group.normalize('NFKC');
    for (let unitIndex = 0; unitIndex < normalizedGroup.length; unitIndex += 1) {
      raw.push({
        ch: normalizedGroup[unitIndex] ?? '',
        start: index,
        end: cursor,
      });
    }
    index = cursor;
  }
  return raw;
}

/** Normalize text and return the normalized UTF-16 index -> original UTF-16 span mapping. */
export function normalizeB1WithMapping(input: string): B1NormalizedText {
  const source = String(input ?? '');
  const raw = nfkcWithMapping(source);

  // Zero-width removal (preserve ZWNJ/ZWJ).
  const zeroFiltered: MappedUnit[] = [];
  for (const unit of raw) {
    if (ZERO_WIDTH_REMOVE.has(unit.ch)) continue;
    zeroFiltered.push(unit);
  }

  // Newline mapping.
  const newlineMapped: MappedUnit[] = [];
  for (let index = 0; index < zeroFiltered.length; index += 1) {
    const unit = zeroFiltered[index];
    if (!unit) continue;
    if (unit.ch === '\r') {
      const next = zeroFiltered[index + 1];
      if (next && next.ch === '\n') {
        newlineMapped.push({ ch: '\n', start: unit.start, end: next.end });
        index += 1;
        continue;
      }
      newlineMapped.push({ ch: '\n', start: unit.start, end: unit.end });
      continue;
    }
    if (NEWLINE_CHARS.has(unit.ch)) {
      newlineMapped.push({ ch: '\n', start: unit.start, end: unit.end });
      continue;
    }
    newlineMapped.push(unit);
  }

  // Whitespace collapse + trim.
  const collapsed: MappedUnit[] = [];
  let index = 0;
  while (index < newlineMapped.length) {
    const unit = newlineMapped[index];
    if (!unit) break;
    if (!isWhitespace(unit.ch)) {
      collapsed.push(unit);
      index += 1;
      continue;
    }
    let end = index;
    let lastEnd = unit.end;
    while (end < newlineMapped.length) {
      const runUnit = newlineMapped[end];
      if (!runUnit || !isWhitespace(runUnit.ch)) break;
      lastEnd = runUnit.end;
      end += 1;
    }
    const atStart = collapsed.length === 0;
    const atEnd = end >= newlineMapped.length;
    if (!atStart && !atEnd) {
      collapsed.push({ ch: ' ', start: unit.start, end: lastEnd });
    }
    index = end;
  }

  let normalized = '';
  const mapping: B1NormalizedMappingUnit[] = [];
  for (const unit of collapsed) {
    normalized += unit.ch;
    // Each mapped unit represents one UTF-16 code unit. Surrogate pairs were
    // split into two units with identical original span, which keeps mapping
    // indices aligned with JS string indices.
    mapping.push({ start: unit.start, end: unit.end });
  }
  return {
    normalized,
    mapping,
    normalizationVersion: B1_NORMALIZATION_VERSION,
    unicodeVersion: B1_NORMALIZATION_UNICODE_VERSION,
  };
}

export function normalizeB1(input: string): string {
  return normalizeB1WithMapping(input).normalized;
}

export interface B1QuoteSpan {
  spanStart: number;
  spanEnd: number;
  quoteLength: number;
  quoteHash: string;
  normalizationVersion: typeof B1_NORMALIZATION_VERSION;
  unicodeVersion: typeof B1_NORMALIZATION_UNICODE_VERSION;
}

export type B1QuoteSpanResult =
  | ({ ok: true } & B1QuoteSpan)
  | { ok: false; reason: 'quote_empty' | 'quote_not_found' | 'quote_ambiguous' | 'normalization_mismatch' };

export function sha256HexUtf8(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Strict unique substring match against normalized text; returns original
 * UTF-16 slice offsets/hash (server-computed, model offsets ignored).
 */
export function computeQuoteSpan(input: string, quote: string): B1QuoteSpanResult {
  const source = String(input ?? '');
  const normalizedQuote = normalizeB1(String(quote ?? ''));
  if (normalizedQuote.length === 0) return { ok: false, reason: 'quote_empty' };
  const { normalized, mapping } = normalizeB1WithMapping(source);
  if (normalized.length === 0) return { ok: false, reason: 'quote_not_found' };
  let found = -1;
  let count = 0;
  let from = 0;
  while (from <= normalized.length - normalizedQuote.length) {
    const index = normalized.indexOf(normalizedQuote, from);
    if (index < 0) break;
    count += 1;
    if (count > 1) return { ok: false, reason: 'quote_ambiguous' };
    found = index;
    from = index + 1;
  }
  if (count === 0 || found < 0) return { ok: false, reason: 'quote_not_found' };
  const startUnit = mapping[found];
  const endUnit = mapping[found + normalizedQuote.length - 1];
  if (!startUnit || !endUnit) return { ok: false, reason: 'normalization_mismatch' };
  const spanStart = startUnit.start;
  const spanEnd = endUnit.end;
  const originalSlice = source.slice(spanStart, spanEnd);
  if (normalizeB1(originalSlice) !== normalizedQuote) {
    return { ok: false, reason: 'normalization_mismatch' };
  }
  return {
    ok: true,
    spanStart,
    spanEnd,
    quoteLength: spanEnd - spanStart,
    quoteHash: sha256HexUtf8(originalSlice),
    normalizationVersion: B1_NORMALIZATION_VERSION,
    unicodeVersion: B1_NORMALIZATION_UNICODE_VERSION,
  };
}

/** Recompute a stored span and verify slice length/hash/version. */
export function verifyQuoteSpan(input: string, span: {
  spanStart: number;
  spanEnd: number;
  quoteLength: number;
  quoteHash: string;
  normalizationVersion?: string;
  unicodeVersion?: string;
}): boolean {
  const source = String(input ?? '');
  if (span.normalizationVersion !== undefined && span.normalizationVersion !== B1_NORMALIZATION_VERSION) return false;
  if (span.unicodeVersion !== undefined && span.unicodeVersion !== B1_NORMALIZATION_UNICODE_VERSION) return false;
  if (!Number.isInteger(span.spanStart) || !Number.isInteger(span.spanEnd)) return false;
  if (span.spanStart < 0 || span.spanEnd < span.spanStart || span.spanEnd > source.length) return false;
  const slice = source.slice(span.spanStart, span.spanEnd);
  if (slice.length !== span.quoteLength) return false;
  return sha256HexUtf8(slice) === span.quoteHash;
}

/** Runtime Unicode table check: mismatch/unverifiable must not enable B1 host. */
export function normalizeB1RuntimeSupported(): boolean {
  return process.versions.unicode === B1_NORMALIZATION_UNICODE_VERSION;
}

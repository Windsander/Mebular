// Generation record fingerprints, pending quarantine, capture/event role rules,
// and honest AbortSignal capability probing.
//
// Isolation boundaries (B1 contract §3.2/§3.3):
// - user capture/event filtering requires POSITIVE internal provenance
//   (explicit internal/source marker or host-bound internal messageId). Text
//   hashes / prompt markers must never suppress a real user paste.
// - assistant/tool/system/compaction captures and non-user events enter the
//   unified bounded Pending Quarantine until every active + late-guard/orphan
//   record for that session has settled. They are never ingested/replayed early.
// - quarantine limits: items per-record 64 / global 256, bytes per-record
//   256KiB / global 1MiB. Overflow is explicit degraded + bounded dead-letter;
//   overflowed items are neither replayed nor silently ingested.

import { createHash } from 'node:crypto';

export const GENERATION_TTL_MS = 10 * 60_000;
export const PENDING_QUARANTINE_MAX_ITEMS_PER_RECORD = 64;
export const PENDING_QUARANTINE_MAX_ITEMS_GLOBAL = 256;
export const PENDING_QUARANTINE_MAX_BYTES_PER_RECORD = 256 * 1024;
export const PENDING_QUARANTINE_MAX_BYTES_GLOBAL = 1024 * 1024;
export const PENDING_QUARANTINE_DEAD_LETTER_LIMIT = 128;

export const INTERNAL_SOURCE_KINDS = Object.freeze(new Set([
  'mebular-planner',
  'mebular-planner-message',
  'mebular-extract',
]));

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function sha256Hex(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

export function canonicalTextHashVariants(text) {
  const raw = String(text ?? '');
  const variants = new Set();
  if (!raw) return variants;
  variants.add(sha256Hex(raw));
  const trimmed = raw.trim();
  if (trimmed) variants.add(sha256Hex(trimmed));
  const fenced = /^```(?:json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/iu.exec(trimmed);
  if (fenced && fenced[1]) variants.add(sha256Hex(fenced[1].trim()));
  try {
    const parsed = JSON.parse(trimmed);
    variants.add(sha256Hex(stableCanonicalJson(parsed)));
  } catch {
    // Not JSON.
  }
  return variants;
}

function stableCanonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableCanonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableCanonicalJson(value[key])}`).join(',')}}`;
}

export function messageRoleOf(message) {
  if (!isObject(message)) return '';
  const role = typeof message.role === 'string' ? message.role : typeof message.type === 'string' ? message.type : '';
  return role.trim().toLowerCase();
}

export function messageIdOf(message) {
  if (!isObject(message)) return '';
  return String(
    message.id
    ?? message.messageID
    ?? message.info?.id
    ?? '',
  ).trim();
}

export function eventMessageId(event) {
  const data = isObject(event?.data) ? event.data : {};
  return String(
    data.assistantMessageID
    ?? data.messageID
    ?? (isObject(data.message) ? data.message.id : '')
    ?? data.id
    ?? '',
  ).trim();
}

export function messageTextOf(message) {
  if (!isObject(message)) return '';
  const extract = (value) => {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      return value.map((part) => {
        if (typeof part === 'string') return part;
        if (isObject(part) && typeof part.text === 'string') return part.text;
        return '';
      }).filter(Boolean).join('\n');
    }
    if (isObject(value)) {
      if (typeof value.text === 'string') return value.text;
      return extract(value.content ?? value.parts);
    }
    return '';
  };
  if (typeof message.text === 'string') return message.text;
  if (typeof message.content === 'string') return message.content;
  return extract(message.content ?? message.parts ?? '');
}

export function eventTextOf(event) {
  const data = isObject(event?.data) ? event.data : {};
  if (typeof data.text === 'string' && data.text) return data.text;
  if (typeof data.content === 'string' && data.content) return data.content;
  if (isObject(data.message)) return messageTextOf(data.message);
  return '';
}

export function isExplicitInternalSource(source) {
  return isObject(source) && typeof source.kind === 'string' && INTERNAL_SOURCE_KINDS.has(source.kind);
}

export function isExplicitInternalMessage(message) {
  if (!isObject(message)) return false;
  if (message.internal === true) return true;
  if (isExplicitInternalSource(message.source)) return true;
  if (isExplicitInternalSource(message.metadata?.source)) return true;
  return false;
}

export function isExplicitInternalEvent(event) {
  if (!isObject(event)) return false;
  if (event.internal === true) return true;
  if (isExplicitInternalSource(event.source)) return true;
  const data = isObject(event.data) ? event.data : {};
  if (data.internal === true) return true;
  if (isExplicitInternalSource(data.source)) return true;
  if (isExplicitInternalSource(data.message?.source)) return true;
  return false;
}

export function probeGenerateAbortSupport(ctx, explicitProbe) {
  if (typeof explicitProbe === 'boolean') return explicitProbe;
  try {
    const capabilities = isObject(ctx?.capabilities) ? ctx.capabilities : null;
    if (capabilities && typeof capabilities.generateSupportsAbort === 'boolean') {
      return capabilities.generateSupportsAbort;
    }
    if (capabilities && isObject(capabilities.generate) && typeof capabilities.generate.supportsAbort === 'boolean') {
      return capabilities.generate.supportsAbort;
    }
    const generate = ctx?.session?.generate;
    if (typeof generate?.supportsAbort === 'boolean') return generate.supportsAbort;
    if (typeof generate?.abortable === 'boolean') return generate.abortable;
    if (typeof ctx?.generateSupportsAbort === 'boolean') return ctx.generateSupportsAbort;
    if (isObject(ctx?.session) && typeof ctx.session.generateSupportsAbort === 'boolean') {
      return ctx.session.generateSupportsAbort;
    }
  } catch {
    return false;
  }
  return false;
}

export function createGenerationRecord(input = {}) {
  const now = Number.isFinite(input.now) ? input.now : Date.now();
  const ttlMs = Number.isFinite(input.ttlMs) ? input.ttlMs : GENERATION_TTL_MS;
  const prompt = String(input.prompt ?? '');
  const promptHash = prompt ? sha256Hex(prompt) : '';
  const promptMessageIds = new Set(
    (Array.isArray(input.promptMessageIds) ? input.promptMessageIds : [])
      .filter((id) => typeof id === 'string' && id.length > 0),
  );
  const messageIds = new Set([
    ...promptMessageIds,
    ...(Array.isArray(input.messageIds) ? input.messageIds : [])
      .filter((id) => typeof id === 'string' && id.length > 0),
  ]);
  const promptPrefixMarker = prompt ? prompt.slice(0, 48) : '';
  return {
    generationId: String(input.generationId ?? `gen_${sha256Hex(`${now}:${prompt}`).slice(0, 16)}`),
    kind: input.kind === 'host_plan' ? 'host_plan' : 'host_extract',
    ownerKind: typeof input.ownerKind === 'string' && input.ownerKind ? input.ownerKind : 'plugin',
    sessionKey: String(input.sessionKey ?? 'default'),
    promptHash,
    promptHashes: new Set(promptHash ? [promptHash] : []),
    transcriptHashes: new Set(input.transcriptHashes ?? []),
    outputHashes: new Set(),
    promptPrefixMarker,
    transcriptMarker: prompt.includes('<<<TRANSCRIPT') ? '<<<TRANSCRIPT' : '',
    messageIds,
    promptMessageIds,
    pendingQuarantine: Array.isArray(input.pendingQuarantine) ? input.pendingQuarantine : [],
    settled: false,
    flushing: false,
    startedAt: now,
    expiresAt: now + ttlMs,
    ttlMs,
    state: 'active',
    abortable: input.abortable === true,
    timedOutAt: null,
    cancelledAt: null,
    settledAt: null,
    isolationExpiresAt: null,
    orphan: false,
    lastErrorCode: null,
  };
}

export function attachGenerationOutput(record, output, extra = {}) {
  if (!record) return record;
  const value = isObject(output) && typeof output.text === 'string'
    ? output.text
    : typeof output === 'string'
      ? output
      : '';
  for (const hash of canonicalTextHashVariants(value)) record.outputHashes.add(hash);
  const resultId = isObject(output)
    ? String(output.id ?? output.messageID ?? output.assistantMessageID ?? '').trim()
    : '';
  if (resultId) record.messageIds.add(resultId);
  if (typeof extra.messageId === 'string' && extra.messageId.trim()) {
    record.messageIds.add(extra.messageId.trim());
  }
  return record;
}

export function recordContainsInternalText(record, text) {
  if (!record) return false;
  const raw = String(text ?? '');
  if (!raw) return false;
  for (const hash of canonicalTextHashVariants(raw)) {
    if (record.promptHashes.has(hash) || record.outputHashes.has(hash)) return true;
  }
  if (record.promptPrefixMarker && raw.includes(record.promptPrefixMarker)) return true;
  if (record.transcriptMarker && raw.includes(record.transcriptMarker)) return true;
  return false;
}

export function recordMatchesTextOrId(record, { text = '', messageId = '' } = {}) {
  if (!record) return false;
  if (messageId && (record.messageIds.has(messageId) || record.promptMessageIds.has(messageId))) return true;
  return recordContainsInternalText(record, text);
}

/**
 * Unified Pending Quarantine for capture snapshots and events.
 * Limits are shared across both sources.
 */
export class PendingQuarantine {
  constructor(options = {}) {
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.maxItemsPerRecord = options.maxItemsPerRecord ?? PENDING_QUARANTINE_MAX_ITEMS_PER_RECORD;
    this.maxItemsGlobal = options.maxItemsGlobal ?? PENDING_QUARANTINE_MAX_ITEMS_GLOBAL;
    this.maxBytesPerRecord = options.maxBytesPerRecord ?? PENDING_QUARANTINE_MAX_BYTES_PER_RECORD;
    this.maxBytesGlobal = options.maxBytesGlobal ?? PENDING_QUARANTINE_MAX_BYTES_GLOBAL;
    this.ttlMs = options.ttlMs ?? GENERATION_TTL_MS;
    this.onDeadLetter = typeof options.onDeadLetter === 'function' ? options.onDeadLetter : null;
    this.items = [];
    this.deadLetters = [];
    this.degraded = false;
    this.stats = {
      added: 0,
      suppressed: 0,
      replayed: 0,
      overflowItems: 0,
      overflowBytes: 0,
      unresolvedDeadLetters: 0,
      deadLetters: 0,
      items: 0,
      bytes: 0,
      pendingQuarantineOverflow: 0,
      pendingQuarantineUnresolved: 0,
    };
  }

  itemBytes(item) {
    const payload = item?.payload ?? item?.text ?? '';
    try {
      return Buffer.byteLength(JSON.stringify(payload), 'utf8');
    } catch {
      return Buffer.byteLength(String(item?.text ?? ''), 'utf8');
    }
  }

  ownerItems(ownerKey) {
    return this.items.filter((item) => item.ownerKey === ownerKey);
  }

  ownerBytes(ownerKey) {
    return this.ownerItems(ownerKey).reduce((sum, item) => sum + item.bytes, 0);
  }

  recordDeadLetter(summary) {
    const bounded = {
      at: this.now(),
      sessionKey: String(summary.sessionKey ?? ''),
      ownerKey: String(summary.ownerKey ?? ''),
      reason: String(summary.reason ?? 'unknown'),
      itemHash: String(summary.itemHash ?? ''),
      bytes: Number.isFinite(summary.bytes) ? summary.bytes : 0,
      items: Number.isFinite(summary.items) ? summary.items : 0,
    };
    this.deadLetters.push(bounded);
    while (this.deadLetters.length > PENDING_QUARANTINE_DEAD_LETTER_LIMIT) this.deadLetters.shift();
    this.stats.deadLetters += 1;
    try {
      this.onDeadLetter?.(bounded);
    } catch {
      // Dead-letter hook failures must not break capture/event handling.
    }
    return bounded;
  }

  add(item) {
    const ownerKey = String(item.ownerKey ?? item.sessionKey ?? 'default');
    const sessionKey = String(item.sessionKey ?? ownerKey);
    const payload = item.payload ?? item.text ?? '';
    let bytes;
    try {
      bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    } catch {
      bytes = Buffer.byteLength(String(item.text ?? ''), 'utf8');
    }
    const existingOwnerItems = this.ownerItems(ownerKey);
    const existingOwnerBytes = existingOwnerItems.reduce((sum, entry) => sum + entry.bytes, 0);
    const overflowReason = existingOwnerItems.length + 1 > this.maxItemsPerRecord
      ? 'quarantine_items_per_record'
      : this.items.length + 1 > this.maxItemsGlobal
        ? 'quarantine_items_global'
        : existingOwnerBytes + bytes > this.maxBytesPerRecord
          ? 'quarantine_bytes_per_record'
          : this.stats.bytes + bytes > this.maxBytesGlobal
            ? 'quarantine_bytes_global'
            : null;
    const itemHash = sha256Hex(`${String(item.messageId ?? '')}:${String(item.text ?? '')}`);
    if (overflowReason) {
      this.degraded = true;
      this.stats.pendingQuarantineOverflow += 1;
      if (overflowReason.includes('bytes')) this.stats.overflowBytes += 1;
      else this.stats.overflowItems += 1;
      const deadLetter = this.recordDeadLetter({
        sessionKey,
        ownerKey,
        reason: overflowReason,
        itemHash,
        bytes,
        items: 1,
      });
      return { ok: false, overflow: true, reason: overflowReason, deadLetter };
    }
    const createdAt = Number.isFinite(item.createdAt) ? item.createdAt : this.now();
    const entry = {
      id: `q_${this.items.length + 1}_${itemHash.slice(0, 8)}`,
      ownerKey,
      sessionKey,
      kind: item.kind === 'event' ? 'event' : 'capture',
      role: String(item.role ?? ''),
      messageId: String(item.messageId ?? ''),
      text: String(item.text ?? ''),
      payload,
      createdAt,
      expiresAt: createdAt + this.ttlMs,
      bytes,
      itemHash,
    };
    this.items.push(entry);
    this.stats.added += 1;
    this.stats.items = this.items.length;
    this.stats.bytes += bytes;
    return { ok: true, item: entry };
  }

  remove(entry) {
    const index = this.items.indexOf(entry);
    if (index < 0) return false;
    this.items.splice(index, 1);
    this.stats.items = this.items.length;
    this.stats.bytes = Math.max(0, this.stats.bytes - entry.bytes);
    return true;
  }

  itemsForSession(sessionKey) {
    return this.items.filter((item) => item.sessionKey === sessionKey);
  }

  /** Drop still-ambiguous items after TTL as bounded dead-letter (never ingest). */
  expireUnresolved(now = this.now(), sessionKey = null) {
    const dead = [];
    for (const item of this.items.slice()) {
      if (sessionKey !== null && item.sessionKey !== sessionKey) continue;
      if (now < item.expiresAt) continue;
      this.remove(item);
      this.stats.pendingQuarantineUnresolved += 1;
      dead.push(this.recordDeadLetter({
        sessionKey: item.sessionKey,
        ownerKey: item.ownerKey,
        reason: 'quarantine_unresolved_ttl',
        itemHash: item.itemHash,
        bytes: item.bytes,
        items: 1,
      }));
    }
    return dead;
  }

  snapshot() {
    return {
      items: this.items.length,
      bytes: this.stats.bytes,
      degraded: this.degraded,
      deadLetters: this.deadLetters.slice(),
      stats: { ...this.stats, items: this.items.length },
    };
  }
}

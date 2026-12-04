// MemoryArena request mapping and prompt formatting.
//
// Official contract (ZexueHe/MemoryArena memory/server.py):
//   initialize: { user_id, memory_system_name }
//   add:        { user_id, chunk, memory_system_name }
//   wrap:       { user_id, question, memory_system_name }
// wrap_user_prompt must return a string containing
//   <memory_context>...</memory_context>
//
// Mebular mapping:
//   initialize -> verify real runtime + register a per-user namespace
//   add        -> memory_write(episode, metadata.namespace = run/user namespace)
//   wrap       -> memory_query / memory_search within that namespace, then format

export function userNamespace(runId, userId) {
  return `memoryarena:${runId}:${userId}`;
}

export function buildEpisodeWrite({ chunk, namespace }) {
  return {
    items: [{
      type: 'episode',
      content: chunk,
      metadata: {
        episodeType: 'observation',
        namespace,
        source: 'memoryarena',
        tags: ['memoryarena'],
      },
    }],
  };
}

export function buildQuery(question, namespace, limit) {
  return {
    query: question,
    limit,
    filters: { namespace },
  };
}

export function buildSearch(term, namespace, limit) {
  return {
    query: term,
    limit,
    filters: { namespace },
  };
}

/**
 * Extract a bounded set of deterministic lexical probes. Mebular's public
 * memory_search is a case-insensitive substring baseline, so a long benchmark
 * question will usually miss; probing a few ASCII words / CJK bigrams keeps
 * wrap_user_prompt useful without inventing a second index.
 */
export function searchTerms(question, limit) {
  const text = String(question ?? '').normalize('NFKC');
  const terms = [];
  const seen = new Set();
  const push = (value) => {
    const term = value.trim();
    if (term.length < 2 || seen.has(term)) return;
    seen.add(term);
    terms.push(term);
  };

  for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9_.:/+-]{1,63}/g)) {
    push(match[0]);
  }

  for (const match of text.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const run = match[0];
    if (run.length <= 6) {
      push(run);
      continue;
    }
    for (let index = 0; index + 2 <= run.length; index += 1) {
      push(run.slice(index, index + 2));
      if (terms.length >= limit) break;
    }
    if (terms.length >= limit) break;
  }

  return terms.slice(0, limit);
}

function escapeXmlText(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function escapeXmlAttribute(value) {
  return escapeXmlText(value)
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function memoryText(memory) {
  if (typeof memory?.content === 'string') return memory.content;
  if (memory?.content && typeof memory.content === 'object') {
    const content = memory.content;
    return String(
      content.content
      ?? content.object
      ?? content.description
      ?? content.name
      ?? content.title
      ?? content.value
      ?? JSON.stringify(content),
    );
  }
  return '';
}

export function formatWrappedPrompt(question, memories, maxChars) {
  const lines = ['<memory_context>'];
  const seen = new Set();
  let used = 0;
  let count = 0;

  for (const memory of memories) {
    const text = memoryText(memory).trim();
    if (text.length === 0) continue;
    const key = `${memory?.type ?? 'memory'}:${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const remaining = maxChars - used;
    if (remaining <= 0) break;
    const clipped = text.length > remaining ? text.slice(0, remaining) : text;
    // Memory content is untrusted: escape every markup character so no raw
    // close tag (regardless of case, whitespace, or attributes) can terminate
    // the wrapper early. The type also enters an attribute, so quotes are
    // escaped there as well.
    lines.push(`<memory type="${escapeXmlAttribute(memory?.type ?? 'memory')}">${escapeXmlText(clipped)}</memory>`);
    used += clipped.length;
    count += 1;
  }

  if (count === 0) lines.push('None');
  lines.push('</memory_context>');
  lines.push(`User: ${String(question ?? '')}`);
  return lines.join('\n');
}

/**
 * Benchmark-only bridge: convert real immersive `/context` blocks into the
 * official MemoryArena `<memory_context>` envelope.
 *
 * This does not rewrite or re-interpret the blocks: each block's `content`
 * is inserted verbatim (XML-escaped), and the runtime's own untrusted-memory
 * notice remains part of the text. Product prompt logic is not imported.
 */
export function formatContextBlocks(question, blocks, maxChars) {
  const lines = ['<memory_context>'];
  const seen = new Set();
  let used = 0;
  let count = 0;

  for (const block of Array.isArray(blocks) ? blocks : []) {
    const text = typeof block?.content === 'string' ? block.content.trim() : '';
    if (text.length === 0) continue;
    const kind = typeof block?.kind === 'string' && block.kind.length > 0
      ? block.kind
      : 'fragment';
    const key = `${kind}:${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const remaining = maxChars - used;
    if (remaining <= 0) break;
    const clipped = text.length > remaining ? text.slice(0, remaining) : text;
    lines.push(`<memory type="${escapeXmlAttribute(kind)}">${escapeXmlText(clipped)}</memory>`);
    used += clipped.length;
    count += 1;
  }

  if (count === 0) lines.push('None');
  lines.push('</memory_context>');
  lines.push(`User: ${String(question ?? '')}`);
  return lines.join('\n');
}

export function mergeMemories(...groups) {
  const out = [];
  const seen = new Set();
  for (const group of groups) {
    for (const memory of Array.isArray(group) ? group : []) {
      const id = typeof memory?.id === 'string' ? memory.id : null;
      if (id !== null) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      out.push(memory);
    }
  }
  return out;
}

// D2/D3 conformance: shared vectors + 3,000 randomized/malformed inputs across MCP .mjs host and
// sidecar outbox/types.ts host (Jest moduleNameMapper resolves .js to .ts source).
import { describe, it, expect } from '@jest/globals';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import * as mjsHost from '../../packages/mcp/src/deletion-origin-v2.mjs';
import * as tsHost from '../../packages/memory-runtime/src/sidecar/outbox/types.js';

const VECTORS_PATH = join(process.cwd(), 'tests', 'deletion-conformance', 'deletion-origin-v2-vectors.json');
const vectorsFile = JSON.parse(fs.readFileSync(VECTORS_PATH, 'utf8'));

function callOutcome(fn) {
  try {
    const value = fn();
    return { ok: true, value: value === undefined ? null : value };
  } catch (error) {
    return {
      ok: false,
      error: {
        isError: true,
        status: error?.status ?? null,
        httpStatus: error?.httpStatus ?? null,
        code: error?.code ?? null,
      },
    };
  }
}

function buildIndex(host, views) {
  const index = host.createDeletionIndex();
  for (const view of Array.isArray(views) ? views : []) host.foldViewIntoIndex(index, view);
  return index;
}

function runOp(host, op, args) {
  switch (op) {
    case 'parseAdditiveDeletion': return host.parseAdditiveDeletion(args.data, args.namespace, args.deletionTime);
    case 'buildDeletionScopeV1': return host.buildDeletionScopeV1(args.input);
    case 'buildDeletionOriginV1': return host.buildDeletionOriginV1(args.input);
    case 'normalizeOrigin': return host.normalizeOrigin(args.raw);
    case 'normalizeEntryView': return host.normalizeEntryView(args.raw);
    case 'entryClassOf': return host.entryClassOf(args.entry);
    case 'matchEntryView': return host.matchEntryView(args.view, args.origin);
    case 'evaluateDeletion': {
      const index = buildIndex(host, args.views);
      return host.evaluateDeletion(index, args.origin, args.guardCtx);
    }
    case 'routeDecision': return host.routeDecision(args.evaluation, args.surface);
    case 'trustedFreshInIncomplete': return host.trustedFreshInIncomplete(args.origin, args.ns, args.ctx);
    case 'pendingViewsForIntent': return host.pendingViewsForIntent(args.intent, args.resolved);
    case 'classifyBatchMatch': {
      const index = buildIndex(host, args.views);
      return host.classifyBatchMatch(index, args.batchOrigin, args.items, args.guardCtx);
    }
    case 'validateWindowObservation': return host.validateWindowObservation(args.obs, args.expectedEpoch);
    case 'queryDeletionService': {
      const ctx = { ...(args.ctx ?? {}) };
      if (Array.isArray(ctx.views)) {
        const index = host.createDeletionIndex();
        for (const view of ctx.views) host.foldViewIntoIndex(index, view);
        ctx.index = index;
      }
      return host.queryDeletionService(args.query, ctx);
    }
    case 'filterViewsByQuery': return host.filterViewsByQuery(args.views, args.query);
    case 'collectNodeOrigin': return host.collectNodeOrigin(args.node, args.hint);
    case 'tombstoneIdForTarget': return host.tombstoneIdForTarget(args.operationId, args.targetType, args.targetId);
    case 'scopeTombstoneIdFor': return host.scopeTombstoneIdFor(args.scopeId, args.scope, args.domain, args.threadId);
    case 'computeTypedHash': return host.computeTypedHash(args.hashKind, args.input);
    case 'isTypedHashFormat': return host.isTypedHashFormat(args.hashKind, args.value);
    case 'encodeMalScopeItem': return host.encodeMalScopeItem(args.domain, args.data, args.event);
    case 'parseMalScopeItem': return host.parseMalScopeItem(args.id);
    case 'encodeV1ScopePlaceholder': return host.encodeV1ScopePlaceholder(args.scope, args.domain, args.threadId, args.deletedAt);
    case 'parseV1ScopePlaceholder': return host.parseV1ScopePlaceholder(args.id);
    case 'scopeEvidenceCoversV1Placeholder': return host.scopeEvidenceCoversV1Placeholder(args.placeholderId, args.scopeObj, args.deletionTime);
    case 'encodeScopeLossItem': return host.encodeScopeLossItem(args.domain, args.scope, args.threadId, args.scopeId, args.deletedAt);
    case 'parseScopeLossItem': return host.parseScopeLossItem(args.id);
    case 'maxClock': return host.maxClock(args.a, args.b);
    case 'deriveRealClockForDomain': {
      const verifyIds = new Set(args.verifyIds ?? []);
      return host.deriveRealClockForDomain(args.domain, args.namespaceClocks, args.markedClocks, args.events, (event) => verifyIds.has(event.id));
    }
    case 'computeDeletionRequireClock': return host.computeDeletionRequireClock(args.tombstoneClock, args.eventClock, args.fallback);
    case 'compareViews': return host.compareViews(args.a, args.b);
    case 'encodeCursor': return host.encodeCursor(args.offset);
    case 'decodeCursor': return host.decodeCursor(args.cursor);
    default: throw new Error(`unknown vector op: ${op}`);
  }
}

function normalizeJson(value) {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

describe('deletion-origin-v2 D2/D3 conformance (MCP .mjs vs sidecar outbox/types.ts)', () => {
  it('loads the official shared vectors and satisfies D2/D3 (mjs == ts == expected)', () => {
    expect(vectorsFile.schemaVersion).toBe('deletion-origin-v2-vectors-v1');
    expect(Array.isArray(vectorsFile.vectors)).toBe(true);
    expect(vectorsFile.vectors.length).toBe(vectorsFile.counts.total);
    expect(vectorsFile.counts.matching).toBeGreaterThanOrEqual(1000);
    expect(vectorsFile.counts.outer).toBeGreaterThan(0);
    let compared = 0;
    for (const vector of vectorsFile.vectors) {
      const mjsOutcome = callOutcome(() => runOp(mjsHost, vector.op, vector.args));
      const tsOutcome = callOutcome(() => runOp(tsHost, vector.op, vector.args));
      assert.deepStrictEqual(tsOutcome, mjsOutcome, `ts/mjs divergence for vector ${vector.id} (${vector.op})`);
      assert.deepStrictEqual(mjsOutcome, vector.expected, `vector expected mismatch for ${vector.id} (${vector.op})`);
      compared += 1;
    }
    expect(compared).toBe(vectorsFile.vectors.length);
    expect(vectorsFile.ids).toHaveLength(vectorsFile.vectors.length);
    expect(new Set(vectorsFile.vectors.map((v) => v.id)).size).toBe(vectorsFile.vectors.length);
  });

  it('D2 randomized 3,000+ malformed/prototype/undefined payloads: hosts return deepStrictEqual outputs', () => {
    let seed = 0x5eed1234;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const pick = (arr) => arr[Math.floor(rand() * arr.length)];
    const domains = ['user', 'work', 'agent:a1', 'bad domain', '', undefined, null, 'a'.repeat(129)];
    const times = [0, 1, 1000, 1001, -1, 1.5, '1000', null, undefined];
    const strings = ['a', 'ab', 'x'.repeat(160), 'x'.repeat(161), '', 123, null, undefined];
    const arrayOf = (n, gen) => Array.from({ length: n }, gen);

    function randomScopePayload() {
      const scope = pick(['domain', 'thread', 'record', 'batch', 'evil', undefined, 1]);
      const obj = {
        v: pick([1, 1, 1, 2, '1', 0, undefined, null]),
        scope,
        scopeId: pick(['s1', 's2', '', 'x'.repeat(161), 5, undefined]),
        domain: pick(domains),
        threadId: pick(['th1', 'th2', '', 'x'.repeat(161), undefined]),
        deletedAt: pick(times),
        extraKey: pick([undefined, true, 'x']),
      };
      for (const key of Object.keys(obj)) if (obj[key] === undefined && rand() < 0.5) delete obj[key];
      return obj;
    }

    function randomOriginPayload() {
      const obj = {
        v: pick([1, 1, 1, 2, '1', 0, null, undefined]),
        targetType: pick(['record', 'detail', 'other', undefined]),
        domain: pick(domains),
        threadId: pick(strings),
        clientItemId: pick(strings),
        sourceChunkIds: pick([[ 's1' ], ['s2', 's1', 123], [], 'notarray', arrayOf(65, () => `c${Math.floor(rand() * 9)}`), undefined]),
        batchIds: pick([[ 'b1' ], ['b2', 'b1', 7], [], 'notarray', arrayOf(33, () => `b${Math.floor(rand() * 9)}`), undefined]),
        requestIds: pick([[ 'q1' ], ['q2', 'q1', null], [], 'notarray', arrayOf(17, () => `r${Math.floor(rand() * 9)}`), undefined]),
        contentHash: pick([undefined, 'a'.repeat(64), 'sha256:' + 'b'.repeat(64), 'bad', 5]),
        hashKind: pick([undefined, 'chunk_text', 'detail_text', 'record_semantic', 'other']),
        reason: pick([undefined, 'user_requested', 'internal_object_deleted', 'bogus', 3]),
        deletionEpoch: pick([undefined, 0, 3, -1, 1.5, '2']),
        operationId: pick(strings),
        deleteRequestId: pick(strings),
        actor: pick([undefined, { type: 'user', userId: 'u1' }, { type: 'agent', agentId: 'a1' }, { type: 'bad' }, { type: 'user', extra: 1 }, 'x', null]),
        recordIds: pick([undefined, ['r1'], 'x']),
      };
      for (const key of Object.keys(obj)) if (obj[key] === undefined && rand() < 0.4) delete obj[key];
      return obj;
    }

    function randomPayload() {
      const mode = Math.floor(rand() * 6);
      if (mode === 0) return randomScopePayload();
      if (mode === 1) return randomOriginPayload();
      if (mode === 2) return { deletionScopeV1: randomScopePayload(), deletionOriginV1: randomOriginPayload() };
      if (mode === 3) {
        const nullProto = Object.create(null);
        nullProto.deletionScopeV1 = Object.assign(Object.create(null), randomScopePayload());
        nullProto.deletionOriginV1 = Object.assign(Object.create(null), randomOriginPayload());
        return nullProto;
      }
      if (mode === 4) return { deletionScopeV1: pick([null, 42, 'x', [], { v: 1, scope: 'domain', scopeId: 's', domain: 'user' }]), deletionOriginV1: pick([null, 'y', [], { v: 2, targetType: 'record', domain: 'user' }]) };
      return { deletionScopeV1: randomScopePayload(), deletionOriginV1: randomOriginPayload(), extraTop: { nested: [1, { a: null }] } };
    }

    function randomView() {
      const clsKind = Math.floor(rand() * 3);
      const domain = pick(['user', 'work', undefined, 'bad domain']);
      if (clsKind === 0) {
        return { cls: 'scope', scope: pick(['domain', 'thread', 'evil']), domain, threadId: pick(['th1', 'th2', undefined]), deletedAt: pick(times), targetRecordIds: [], targetDetailIds: [] };
      }
      if (clsKind === 1) {
        return {
          cls: 'batch', scope: pick(['batch', 'request']), domain, batchIds: pick([['b1'], ['b2'], []]), requestIds: pick([['q1'], ['q2'], []]),
          deletedAt: pick(times), targetRecordIds: [], targetDetailIds: [],
        };
      }
      return {
        cls: 'narrow', scope: pick(['record', 'detail']), domain, clientItemId: pick(['ci1', 'ci2', 'ci3', undefined]),
        sourceChunkIds: pick([['s1'], ['s2', 's3'], []]), targetRecordIds: pick([['r1'], ['r2'], []]),
        targetDetailIds: pick([['d1'], ['d2'], []]), batchIds: pick([['b1'], []]), requestIds: pick([['q1'], []]),
        tombstoneId: pick(['t1', 't2', 't3']), operationId: 'op', deletedAt: pick([10, 1000, undefined]), state: pick(['committed', 'pending_intent']),
        event: pick(['committed', 'delete_intent']), contentHash: pick([undefined, 'sha256:' + 'c'.repeat(64)]), hashKind: 'record_semantic',
      };
    }

    const opsSeen = new Set();
    for (let i = 0; i < 3000; i += 1) {
      const payload = randomPayload();
      const namespace = pick(domains);
      const deletionTime = pick(times);
      const inputs = [];
      inputs.push(['parseAdditiveDeletion', { data: payload, namespace, deletionTime }]);
      const parsedMjs = mjsHost.parseAdditiveDeletion(payload, namespace, deletionTime);
      const parsedTs = tsHost.parseAdditiveDeletion(payload, namespace, deletionTime);
      assert.deepStrictEqual(parsedTs, parsedMjs, `parse divergence at ${i}`);
      assert.deepStrictEqual(tsHost.omitUndefinedKeys(parsedTs), parsedTs);
      assert.deepStrictEqual(mjsHost.omitUndefinedKeys(parsedMjs), parsedMjs);
      for (const value of Object.values(parsedMjs)) assert.notStrictEqual(value, undefined);
      for (const key of ['hashPairStripped', 'ignoredVersionKeys', 'malformedOrigin', 'malformedScope', 'originDroppedFields', 'state']) {
        assert.ok(Object.prototype.hasOwnProperty.call(parsedMjs, key), `missing base key ${key}`);
      }

      const scopeInput = randomScopePayload();
      const originInput = randomOriginPayload();
      inputs.push(['buildDeletionScopeV1', { input: scopeInput }]);
      inputs.push(['buildDeletionOriginV1', { input: originInput }]);
      inputs.push(['normalizeOrigin', { raw: originInput }]);
      inputs.push(['entryClassOf', { entry: pick([payload, scopeInput, originInput, null, []]) }]);
      inputs.push(['normalizeEntryView', { raw: pick([payload, scopeInput, originInput, randomView()]) }]);

      const view = randomView();
      inputs.push(['matchEntryView', { view, origin: originInput }]);
      const views = arrayOf(1 + Math.floor(rand() * 3), randomView);
      const guardCtx = pick([
        { ledgerState: 'healthy' },
        { ledgerState: 'unavailable' },
        { parentRecordDeleted: true },
        { externalTombstoneViews: [randomView()] },
        { incompleteNs: { user: { domain: 'user', since: 100, markedClock: { A: 2 }, unresolvedScopeIds: [], unresolvedTombstoneIds: [], reasonCodes: ['malformed_scope_additive'] } }, proof: pick([{ mode: 'http', isReplay: false, serverFirstSeenAt: 100 }, { mode: 'http', isReplay: false, serverFirstSeenAt: 50 }, { mode: 'sync_event', signatureVerified: true, eventAlreadyHeld: false, eventAuthor: 'B', eventVectorClock: { A: 2, B: 2 }, eventKind: 'node_created', targetExistedLocally: false, clientItemSeenBefore: false, targetLocalDeleted: false, causalNewerThanLocal: false, clientItemMatchesLocalLive: false, isDetail: false, allParentsLive: true }]) },
        { ledgerState: 'incomplete', incompleteNs: { work: { domain: 'work', since: 5, markedClock: { B: 1 } } } },
      ]);
      inputs.push(['evaluateDeletion', { views, origin: originInput, guardCtx }]);
      const evaluation = mjsHost.evaluateDeletion(buildIndex(mjsHost, views), originInput, guardCtx);
      inputs.push(['routeDecision', { evaluation, surface: pick(['http_write', 'http_checkpoint', 'sync_event', 'sync_snapshot_live']) }]);
      inputs.push(['trustedFreshInIncomplete', { origin: originInput, ns: pick([{ domain: 'user', since: 100, markedClock: { A: 2 } }, { domain: 'user', since: 0, markedClock: {} }, { domain: 'user', since: 100, markedClock: { legacy: 0 } }]), ctx: pick([{ proof: { mode: 'http', isReplay: false, serverFirstSeenAt: 100 } }, { proof: guardCtx.proof }]) }]);
      const intent = { event: 'delete_intent', operationId: pick(['op1', '', undefined]), scope: pick(['domain', 'thread', 'record', undefined]), scopeId: pick(['s1', 'op1', undefined]), domain: pick(domains), threadId: pick(['th1', undefined]), requestedAt: pick([100, 0, undefined]), targets: pick([[], [{ targetType: 'record', targetId: 'r1', origin: originInput }], [{ targetType: 'detail', targetId: 'd1', origin: { domain: 'user', sourceChunkIds: ['s1'] } }]]) };
      inputs.push(['pendingViewsForIntent', { intent, resolved: pick([{}, { tombstoneIds: ['t1'] }, { targetKeys: ['record:r1'] }]) }]);
      inputs.push(['classifyBatchMatch', { views, batchOrigin: originInput, items: pick([[], [{ origin: originInput }], [{ targetType: 'detail', detailId: 'd1', parentRecordIds: ['r1'], origin: originInput }]]), guardCtx }]);
      const obs = { nonTerminalBatch: pick([0, 1]), activeOutbox: pick([0, 2]), activeStagingRefs: pick([0, 0]), inFlightWrites: pick([0, 0]), reconcileQueue: pick([0, 0]), activeOrUnreclaimedPins: pick([0, 0]), knownPeerCount: pick([0, 3, -1, '2']), unclosedPeerCount: pick([0, 0]), daemonEpoch: pick([1, 2]) };
      inputs.push(['validateWindowObservation', { obs, expectedEpoch: pick([1, undefined]) }]);
      inputs.push(['queryDeletionService', { query: pick([{ items: [{ recordId: 'r1', domain: 'user' }] }, { domain: 'user', limit: 2 }, { items: 'bad' }, { scope: 'bad' }, { onlyContentHash: true }]), ctx: { views, ledgerState: pick(['healthy', 'incomplete', 'origin_incomplete', 'unavailable']) } }]);
      inputs.push(['filterViewsByQuery', { views, query: pick([{ domain: 'user' }, { recordIds: ['r1'] }, { batchIds: ['b1'] }, { since: 100 }, { scope: 'bad' }]) }]);
      const node = pick([
        { id: 'n1', type: 'fact', namespace: pick(domains), createdAt: pick(times), content: { threadId: pick(['th1', undefined]) }, metadata: { clientItemId: pick(strings), provenance: { batchId: pick(strings), sourceChunkId: pick(strings) }, idempotency: { requestId: pick(strings) } } },
        { id: 'd1', type: 'detail_record', namespace: pick(domains), content: { text: pick(['hi', undefined]), recordIds: ['r1'] }, metadata: { internalObject: { kind: 'detail_record', recordId: 'r1' } } },
        { id: 'x', type: 'fact', namespace: 'user', metadata: { contentHash: pick(['a'.repeat(64), 'sha256:' + 'b'.repeat(64), 'bad']), hashKind: pick(['chunk_text', 'detail_text', 'record_semantic']) } },
      ]);
      inputs.push(['collectNodeOrigin', { node, hint: pick([undefined, { explicit: true, b1: true }, { domain: 'hint' }]) }]);
      for (const [op, args] of inputs) {
        opsSeen.add(op);
        const mjsOutcome = normalizeJson(callOutcome(() => runOp(mjsHost, op, args)));
        const tsOutcome = normalizeJson(callOutcome(() => runOp(tsHost, op, args)));
        assert.deepStrictEqual(tsOutcome, mjsOutcome, `random op divergence at ${i}: ${op}`);
        if (op === 'parseAdditiveDeletion' || op === 'normalizeOrigin' || op === 'normalizeEntryView' || op === 'buildDeletionScopeV1' || op === 'buildDeletionOriginV1' || op === 'collectNodeOrigin') {
          if (mjsOutcome.ok && mjsOutcome.value && typeof mjsOutcome.value === 'object' && !Array.isArray(mjsOutcome.value)) {
            for (const value of Object.values(mjsOutcome.value)) assert.notStrictEqual(value, undefined, `own undefined key in ${op} output`);
            assert.deepStrictEqual(mjsHost.omitUndefinedKeys(mjsOutcome.value), mjsOutcome.value);
          }
        }
      }
    }
    expect(opsSeen.size).toBeGreaterThanOrEqual(15);
  });

  it('D3 collectNodeOrigin matches src/sync/apply.ts collectSyncNodeOrigin when S1 export is present (field-list deep compare)', async () => {
    const applyModule = await import('../../src/sync/apply.js');
    const applyExports = applyModule.default && typeof applyModule.default === 'object'
      ? { ...applyModule.default, ...applyModule }
      : applyModule;
    const nodes = [
      {
        id: 'rec-sync-1', type: 'fact', namespace: 'user', createdAt: 100, validFrom: 50,
        content: { subject: 's', content: 'c', threadId: 'thC' },
        metadata: {
          clientItemId: '', idempotency: { clientItemId: 'ciIdem', requestId: 'req1', batchId: 'bIdem' },
          provenance: {
            evidenceVersion: 1, threadId: 'thP', batchId: 'bProv', requestId: 'rqP', sourceChunkId: 'cP',
            sourceChunkIds: ['c2', 'c1'], extraction: { batchId: 'bExt' }, evidence: [{ sourceChunkId: 'c3' }],
            spans: [{ sourceChunkId: 'c4' }], evidenceRefs: [{ sourceChunkId: 'c5' }], detailRef: { sourceChunkId: 'c6' },
          },
          internalObject: { kind: 'fact', threadId: 'thI' }, batchId: 'bMeta', requestId: 'rqMeta',
        },
      },
      {
        id: 'det-sync-1', type: 'detail_record', namespace: 'user', createdAt: 10,
        content: { text: 'detail text', recordIds: ['r2', 'r1'] },
        metadata: { internalObject: { kind: 'detail_record', recordIds: ['r3'], threadId: 'thD' }, clientItemId: 'ciD' },
      },
    ];
    for (const node of nodes) {
      const mjsOrigin = mjsHost.collectNodeOrigin(node);
      const tsOrigin = tsHost.collectNodeOrigin(node);
      assert.deepStrictEqual(tsOrigin, mjsOrigin);
      for (const key of ['domain', 'batchIds', 'requestIds', 'sourceChunkIds', 'explicit', 'b1']) {
        expect(Object.prototype.hasOwnProperty.call(mjsOrigin, key)).toBe(true);
      }
      if (typeof applyExports.collectSyncNodeOrigin === 'function') {
        const syncOrigin = applyExports.collectSyncNodeOrigin(node);
        assert.deepStrictEqual(syncOrigin, mjsOrigin, 'collectSyncNodeOrigin field-list drift vs collectNodeOrigin');
      }
    }
    if (typeof applyExports.collectSyncNodeOrigin !== 'function') {
      // S0 baseline: src/sync/apply.ts is 0 diff and does not yet host the S1 sync collector.
      expect(Object.prototype.hasOwnProperty.call(applyModule, 'collectSyncNodeOrigin')).toBe(false);
    }
  });

  it('D4 AST unique-host gate: dual-host declarations only in the two approved hosts (+ sync/sanitizer uniqueness)', () => {
    const repoRoot = process.cwd();
    const dualNames = new Set([
      'ADDITIVE_SCHEMA_V1', 'omitUndefinedKeys', 'buildDeletionScopeV1', 'buildDeletionOriginV1',
      'parseAdditiveDeletion', 'collectNodeOrigin', 'entryClassOf', 'matchEntryView', 'evaluateDeletion',
      'trustedFreshInIncomplete', 'routeDecision', 'queryDeletionService', 'validateWindowObservation',
      'classifyBatchMatch', 'pendingViewsForIntent', 'isB1AttestationPayload',
    ]);
    const hosts = new Set([
      'packages/mcp/src/deletion-origin-v2.mjs',
      'packages/memory-runtime/src/sidecar/outbox/types.ts',
    ]);
    const syncNames = new Set(['collectSyncNodeOrigin', 'buildSyncOriginAndNodeFromEvent', 'buildSyncEventGuardProof']);
    const walk = (dir, extFilter) => {
      const out = [];
      if (!fs.existsSync(dir)) return out;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(abs, extFilter));
        else if (entry.isFile() && extFilter(entry.name)) out.push(abs);
      }
      return out;
    };
    const files = [
      ...walk(join(repoRoot, 'packages', 'mcp', 'src'), (name) => name.endsWith('.mjs')),
      ...walk(join(repoRoot, 'packages', 'memory-runtime', 'src', 'sidecar'), (name) => name.endsWith('.ts')),
      ...walk(join(repoRoot, 'src'), (name) => name.endsWith('.ts')),
    ];
    const declarations = new Map();
    for (const abs of files) {
      const rel = relative(repoRoot, abs).split('\\').join('/');
      const text = fs.readFileSync(abs, 'utf8');
      const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, rel.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS);
      for (const st of sf.statements) {
        const record = (name) => {
          if (!declarations.has(name)) declarations.set(name, []);
          declarations.get(name).push(rel);
        };
        if (ts.isFunctionDeclaration(st) && st.name) record(st.name.text);
        if (ts.isVariableStatement(st)) {
          for (const decl of st.declarationList.declarations) {
            if (!ts.isIdentifier(decl.name)) continue;
            const init = decl.initializer;
            if (dualNames.has(decl.name.text) && decl.name.text === 'ADDITIVE_SCHEMA_V1') record(decl.name.text);
            else if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) record(decl.name.text);
          }
        }
      }
    }
    for (const name of dualNames) {
      const defs = declarations.get(name) ?? [];
      expect(new Set(defs)).toEqual(hosts);
      expect(defs.length).toBe(2);
    }
    for (const name of syncNames) {
      const defs = declarations.get(name) ?? [];
      for (const rel of defs) expect(rel).toBe('src/sync/apply.ts');
    }
    const sanitizerDefs = declarations.get('sanitizeNodeForSyncOrigin') ?? [];
    expect(sanitizerDefs.length).toBeGreaterThanOrEqual(1);
    for (const rel of sanitizerDefs) expect(rel).toBe('src/memory/provenance.ts');
    const pkg = JSON.parse(fs.readFileSync(join(repoRoot, 'packages', 'memory-runtime', 'package.json'), 'utf8'));
    expect(JSON.stringify(pkg.exports ?? {})).not.toContain('deletion-origin-v2');
  });
});

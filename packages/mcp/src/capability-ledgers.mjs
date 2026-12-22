// Thin runtime wiring for CapabilityReceiptLedger (+ DeletionLedger in PR-3b
// slice 3) used by memory-capability.mjs so the router stays thin.

import {
  CapabilityReceiptLedger,
  DurableLedgerError,
  ReceiptLedgerError,
} from './capability-receipt-ledger.mjs';

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function collectReceiptRefs(payload) {
  const clientItemIds = [];
  const batchIds = [];
  const push = (target, value) => {
    if (typeof value !== 'string' || value.length === 0 || value.length > 256) return;
    if (target.length >= 512 || target.includes(value)) return;
    target.push(value);
  };
  if (isObject(payload)) {
    push(batchIds, payload.batchId);
    if (isObject(payload.extraction)) push(batchIds, payload.extraction.batchId);
    push(clientItemIds, payload.clientItemId);
    if (isObject(payload.provenance)) {
      push(batchIds, payload.provenance.batchId);
      if (isObject(payload.provenance.extraction)) push(batchIds, payload.provenance.extraction.batchId);
    }
    if (Array.isArray(payload.items)) {
      for (const item of payload.items) {
        if (!isObject(item)) continue;
        push(clientItemIds, item.clientItemId);
        push(batchIds, item.batchId);
        if (isObject(item.extraction)) push(batchIds, item.extraction.batchId);
        if (isObject(item.provenance)) {
          push(batchIds, item.provenance.batchId);
          if (isObject(item.provenance.extraction)) push(batchIds, item.provenance.extraction.batchId);
        }
      }
    }
  }
  return { clientItemIds, batchIds };
}

function receiptActorLabel(payload) {
  const actor = isObject(payload) ? payload.actor : null;
  if (!isObject(actor)) return 'unknown';
  if (actor.type === 'agent' && typeof actor.agentId === 'string' && actor.agentId.length > 0) return `agent:${actor.agentId}`.slice(0, 160);
  if (actor.type === 'user') return 'user';
  if (actor.type === 'system') return 'system';
  return 'unknown';
}

export function createCapabilityReceiptRuntime({ dataDir, now = () => Date.now(), makeError }) {
  const ledger = typeof dataDir === 'string' && dataDir.length > 0
    ? new CapabilityReceiptLedger({ dataDir, now: () => now() })
    : null;
  const enabled = ledger !== null;
  const fail503 = (message, details) => makeError(503, 'receipt_ledger_unavailable', message, details, true);

  function assertScope(record, required) {
    if (!record || !Array.isArray(record.scopes)) return;
    if (!record.scopes.includes(required)) {
      throw makeError(403, 'forbidden_scope', `能力令牌缺少 ${required} scope`, { required }, false);
    }
  }

  return {
    enabled,
    ledger,
    getLedger() { return ledger; },
    status() { return ledger?.status() ?? null; },
    compact(options = {}) { return ledger?.compact(options); },
    async init() {
      if (ledger) await ledger.init().catch(() => undefined);
    },
    wrapRun(context, runInner) {
      if (!enabled || context.key === null) return runInner;
      const { key, route, payload, requestAttestation, sha256Hex, canonicalJson, stripTimeFields } = context;
      const at = () => now();
      const hashPayload = requestAttestation?.route === '/write'
        ? stripTimeFields(payload, '/write')
        : payload;
      const requestHash = sha256Hex(canonicalJson(hashPayload));
      const refs = collectReceiptRefs(payload);
      const actor = receiptActorLabel(payload);
      const capabilityMode = requestAttestation?.attested === true ? 'b1' : 'legacy';
      return async (session) => {
        try {
          await ledger.recordSeen({
            requestId: key,
            clientItemIds: refs.clientItemIds,
            batchIds: refs.batchIds,
            actor,
            route,
            bodyHash: requestHash,
            capabilityMode,
            now: at(),
          });
        } catch (error) {
          if (error instanceof ReceiptLedgerError || error instanceof DurableLedgerError) {
            throw fail503('CapabilityReceiptLedger 不可用，拒绝执行写入');
          }
          throw error;
        }
        const result = await runInner(session);
        try {
          await ledger.recordCommitted({
            requestId: key,
            clientItemIds: refs.clientItemIds,
            batchIds: refs.batchIds,
            actor,
            route,
            bodyHash: requestHash,
            capabilityMode,
            capabilityResultDigest: sha256Hex(canonicalJson({ route, requestId: key, requestHash })).slice(0, 64),
            now: at(),
          });
        } catch (error) {
          if (error instanceof ReceiptLedgerError || error instanceof DurableLedgerError) {
            throw fail503('receipt committed 写入失败，结果需对账');
          }
          throw error;
        }
        return result;
      };
    },
    async handleRoute({ route, isPost, record, requireObjectBody, sendOk }) {
      if (route !== 'receipts/query' && route !== 'receipts/pin') return false;
      if (!isPost) throw makeError(405, 'method_not_allowed', `${route} 仅接受 POST`, undefined, false);
      if (!ledger) {
        if (route === 'receipts/query') {
          sendOk({ status: 'unavailable', items: [], queryWindow: null, pins: [], pinnedUntil: null, ledgerState: 'unavailable' });
          return true;
        }
        throw fail503('CapabilityReceiptLedger 不可用');
      }
      if (route === 'receipts/query') {
        assertScope(record, 'memory.read');
        const payload = requireObjectBody();
        const result = await ledger.query(payload, { now: now() });
        sendOk(result);
        return true;
      }
      const payload = requireObjectBody();
      const action = typeof payload.action === 'string' ? payload.action : '';
      if (!['acquire', 'renew', 'release', 'query', 'reclaim'].includes(action)) {
        throw makeError(422, 'validation_failed', '未知 pin action', { field: 'action' }, false);
      }
      assertScope(record, action === 'query' ? 'memory.read' : 'memory.write');
      const result = await ledger.pin(payload, { now: now() });
      sendOk(result);
      return true;
    },
    mapError(error) {
      if (error instanceof ReceiptLedgerError) {
        return { status: error.status, code: error.code, message: error.message, details: error.details, retryable: error.retryable };
      }
      if (error instanceof DurableLedgerError) {
        return { status: 503, code: 'receipt_ledger_unavailable', message: 'CapabilityReceiptLedger 不可用', details: undefined, retryable: true };
      }
      return null;
    },
  };
}

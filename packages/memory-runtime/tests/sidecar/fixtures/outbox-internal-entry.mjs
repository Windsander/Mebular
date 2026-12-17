// Internal test entry (NOT a public CLI):
// env drives BoundedOutbox internal primitives so real SIGKILL matrix subprocesses
// never call `mebular memory-runtime outbox ...` or any public mutation surface.
//
// Required env:
//   MEBULAR_TEST_OUTBOX_HOME       temp home (outbox at <home>/outbox)
//   MEBULAR_TEST_OUTBOX_OP         enqueue | arm | rotate | replace | recover | resolve | cleanup | normalize
//   MEBULAR_TEST_OUTBOX_ARGS       JSON args for the operation
// Optional env:
//   MEBULAR_TEST_OUTBOX_PAUSE_PHASE  fault phase name to pause in (KILL target)
//   MEBULAR_TEST_OUTBOX_PAUSE_FILE   marker written when pause phase is reached
//   MEBULAR_TEST_OUTBOX_RESULT_FILE  JSON result written on normal completion
//   MEBULAR_TEST_OUTBOX_MODULE_URL   override dist local-layer.js URL (defaults to sibling dist)

import { rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const home = process.env.MEBULAR_TEST_OUTBOX_HOME;
if (!home) throw new Error('MEBULAR_TEST_OUTBOX_HOME is required');
const op = process.env.MEBULAR_TEST_OUTBOX_OP ?? 'enqueue';
const args = JSON.parse(process.env.MEBULAR_TEST_OUTBOX_ARGS ?? '{}');
const pausePhase = process.env.MEBULAR_TEST_OUTBOX_PAUSE_PHASE ?? null;
const pauseFile = process.env.MEBULAR_TEST_OUTBOX_PAUSE_FILE ?? null;
const resultFile = process.env.MEBULAR_TEST_OUTBOX_RESULT_FILE ?? null;
const moduleUrl = process.env.MEBULAR_TEST_OUTBOX_MODULE_URL
  ?? new URL('../../../dist/sidecar/local-layer.js', import.meta.url).href;
const { BoundedOutbox } = await import(moduleUrl);

let tmpCounter = 0;
const writeJsonAtomic = async (path, value) => {
  tmpCounter += 1;
  const tmp = `${path}.${process.pid}.${tmpCounter}.tmp`;
  await writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await rename(tmp, path);
};

const pauseAtPhase = async (phase) => {
  if (!pausePhase || phase !== pausePhase || !pauseFile) return;
  await writeJsonAtomic(pauseFile, { op, phase, pid: process.pid });
  // Keep the process alive at the paused durable boundary until the parent sends SIGKILL.
  setInterval(() => {}, 1_000);
  await new Promise(() => {});
};

const outbox = new BoundedOutbox({
  root: resolve(home, 'outbox'),
  deadRoot: resolve(home, 'outbox', 'dead'),
  now: () => Date.now(),
  rotationFault: pauseAtPhase,
  replacementFault: pauseAtPhase,
  replacementIoFault: pauseAtPhase,
  revivalFault: pauseAtPhase,
  normalizeFault: pauseAtPhase,
});
await outbox.init();

let result;
if (op === 'enqueue') {
  result = await outbox.enqueue(args.item);
} else if (op === 'arm') {
  result = await outbox.armRotation({ readersStopped: true });
} else if (op === 'rotate') {
  result = await outbox.rotateLineage({ ...args.input, maxLeaseWaitMs: 0 });
} else if (op === 'replace') {
  result = await outbox.replaceWithRetryChild(args.id, args.input, {
    error: args.error,
    failure: args.failure,
    ...(args.now !== undefined ? { now: args.now } : {}),
  });
} else if (op === 'recover') {
  await outbox.recoverRotations();
  result = { ok: true };
} else if (op === 'resolve') {
  result = await outbox.resolveAmbiguousNotCommitted(args.id);
} else if (op === 'cleanup') {
  result = await outbox.cleanup();
} else if (op === 'normalize') {
  result = await outbox.normalizeLineages({ ...(args.now !== undefined ? { now: args.now } : {}) });
} else {
  throw new Error(`unknown internal outbox test op: ${op}`);
}
if (resultFile) await writeJsonAtomic(resultFile, result ?? null);

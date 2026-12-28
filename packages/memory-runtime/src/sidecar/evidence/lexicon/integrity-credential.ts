// Unified Lexicon U2 P1-4 local machine integrity credential (HMAC-SHA256-LOCAL-0600-V1).
// Binds a seven-field tuple + deterministic structural proof rerun.
// Threat boundary (honest): protects against untrusted external/model pack replacement
// without reading the 0600 local key; NOT hardware/TPM remote attestation and NOT origin proof.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalJsonStrict } from './lexicon-view.js';
import {
  MACHINE_INTEGRITY_ALG,
  computeDeterministicStructuralProofHash,
  validateMachineIntegrityCredential,
  validateWithAjv,
} from './pack-validator.js';

export const MACHINE_INTEGRITY_BOUND_TUPLE_DOMAIN = 'evidence-machine-integrity-bound-tuple-v1\n';
export const MACHINE_INTEGRITY_HMAC_DOMAIN = 'evidence-machine-integrity-hmac-v1\n';
export const INTEGRITY_KEY_BYTES = 32;
export const INTEGRITY_KEY_DIR_MODE = 0o700;
export const INTEGRITY_KEY_FILE_MODE = 0o600;

export interface MachineIntegrityBoundTuple {
  readonly packHash: string;
  readonly parentHash: string | null;
  readonly parserSemanticsHash: string;
  readonly budgetPolicyHash: string;
  readonly rolloutPolicyHash: string;
  readonly validatorCodeVersion: string;
  readonly proofResultHash: string;
}

export interface MachineIntegrityCredential {
  readonly alg: typeof MACHINE_INTEGRITY_ALG;
  readonly keyId: string;
  readonly hmacSha256Hex: string;
  readonly boundTupleHash: string;
  readonly issuedAtEpochMs: number;
}

export interface LocalIntegrityKeyMaterial {
  readonly keyId: string;
  readonly keyBytes: Buffer;
  readonly keyPath: string;
}

export class IntegrityCredentialError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'IntegrityCredentialError';
    this.code = code;
  }
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function computeIntegrityKeyId(keyBytes: Uint8Array): string {
  if (!(keyBytes instanceof Uint8Array) || keyBytes.byteLength !== INTEGRITY_KEY_BYTES) {
    throw new IntegrityCredentialError('INTEGRITY_KEY_INVALID_LENGTH', `key must be ${INTEGRITY_KEY_BYTES} bytes`);
  }
  return createHash('sha256').update(Buffer.from(keyBytes)).digest('hex').slice(0, 32);
}

export function generateLocalIntegrityKey(options: { dir: string; keyBytes?: Uint8Array } = { dir: '' }): LocalIntegrityKeyMaterial {
  if (typeof options.dir !== 'string' || options.dir.length === 0) {
    throw new IntegrityCredentialError('INTEGRITY_KEY_DIR_REQUIRED', 'key directory is required');
  }
  mkdirSync(options.dir, { recursive: true, mode: INTEGRITY_KEY_DIR_MODE });
  try { chmodSync(options.dir, INTEGRITY_KEY_DIR_MODE); } catch { /* best effort on filesystems without chmod */ }
  const keyBytes = options.keyBytes ? Buffer.from(options.keyBytes) : randomBytes(INTEGRITY_KEY_BYTES);
  if (keyBytes.byteLength !== INTEGRITY_KEY_BYTES) {
    throw new IntegrityCredentialError('INTEGRITY_KEY_INVALID_LENGTH', `key must be ${INTEGRITY_KEY_BYTES} bytes`);
  }
  const keyId = computeIntegrityKeyId(keyBytes);
  const keyPath = join(options.dir, `${keyId}.key`);
  if (existsSync(keyPath)) {
    const existing = loadLocalIntegrityKey(keyPath);
    if (existing.keyId === keyId) return existing;
    throw new IntegrityCredentialError('INTEGRITY_KEY_PATH_CONFLICT', `key path exists with different keyId: ${keyPath}`);
  }
  writeFileSync(keyPath, keyBytes, { mode: INTEGRITY_KEY_FILE_MODE, flag: 'wx' });
  try { chmodSync(keyPath, INTEGRITY_KEY_FILE_MODE); } catch { /* best effort */ }
  return { keyId, keyBytes, keyPath };
}

export function loadLocalIntegrityKey(keyPath: string): LocalIntegrityKeyMaterial {
  let stat;
  try {
    stat = statSync(keyPath);
  } catch (error) {
    throw new IntegrityCredentialError('INTEGRITY_KEY_MISSING', `cannot stat key file: ${String((error as Error)?.message ?? error)}`);
  }
  if (!stat.isFile()) {
    throw new IntegrityCredentialError('INTEGRITY_KEY_NOT_REGULAR_FILE', 'key path must be a regular file');
  }
  const keyDir = dirname(keyPath);
  let dirStat;
  try {
    dirStat = statSync(keyDir);
  } catch (error) {
    throw new IntegrityCredentialError('INTEGRITY_KEY_DIR_MISSING', `cannot stat key directory: ${String((error as Error)?.message ?? error)}`);
  }
  if (!dirStat.isDirectory()) {
    throw new IntegrityCredentialError('INTEGRITY_KEY_DIR_NOT_DIRECTORY', 'key parent path must be a directory');
  }
  // Chief ruling 2026-12-28: POSIX (non-win32) strictly enforces key file 0600 + uid and parent dir 0700 + uid.
  // Windows NTFS has no POSIX mode/uid semantics: win32 skips POSIX mode/uid equality checks but still strictly
  // enforces file existence/regular-file/32-byte key/keyId/HMAC/Ajv/tuple/proof-rerun; threat boundary is the
  // local Windows user profile ACL rather than POSIX mode bits.
  if (process.platform !== 'win32') {
    const mode = stat.mode & 0o777;
    if (mode !== INTEGRITY_KEY_FILE_MODE) {
      throw new IntegrityCredentialError('INTEGRITY_KEY_MODE_NOT_0600', `key file mode must be 0600, got 0${mode.toString(8)}`);
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw new IntegrityCredentialError('INTEGRITY_KEY_UID_MISMATCH', `key file uid ${stat.uid} !== current uid ${process.getuid()}`);
    }
    const dirMode = dirStat.mode & 0o777;
    if (dirMode !== INTEGRITY_KEY_DIR_MODE) {
      throw new IntegrityCredentialError('INTEGRITY_KEY_DIR_MODE_NOT_0700', `key directory mode must be 0700, got 0${dirMode.toString(8)}`);
    }
    if (typeof process.getuid === 'function' && dirStat.uid !== process.getuid()) {
      throw new IntegrityCredentialError('INTEGRITY_KEY_DIR_UID_MISMATCH', `key directory uid ${dirStat.uid} !== current uid ${process.getuid()}`);
    }
  }
  const keyBytes = readFileSync(keyPath);
  if (keyBytes.byteLength !== INTEGRITY_KEY_BYTES) {
    throw new IntegrityCredentialError('INTEGRITY_KEY_INVALID_LENGTH', `key file must contain ${INTEGRITY_KEY_BYTES} bytes, got ${keyBytes.byteLength}`);
  }
  const keyId = computeIntegrityKeyId(keyBytes);
  return { keyId, keyBytes, keyPath };
}

export function computeBoundTupleHash(tuple: MachineIntegrityBoundTuple): string {
  const required: Array<keyof MachineIntegrityBoundTuple> = [
    'packHash', 'parentHash', 'parserSemanticsHash', 'budgetPolicyHash', 'rolloutPolicyHash',
    'validatorCodeVersion', 'proofResultHash',
  ];
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(tuple, key)) {
      throw new IntegrityCredentialError('BOUND_TUPLE_FIELD_MISSING', `missing field ${key}`);
    }
  }
  const canonicalTuple = {
    packHash: tuple.packHash,
    parentHash: tuple.parentHash,
    parserSemanticsHash: tuple.parserSemanticsHash,
    budgetPolicyHash: tuple.budgetPolicyHash,
    rolloutPolicyHash: tuple.rolloutPolicyHash,
    validatorCodeVersion: tuple.validatorCodeVersion,
    proofResultHash: tuple.proofResultHash,
  };
  return sha256Hex(`${MACHINE_INTEGRITY_BOUND_TUPLE_DOMAIN}${canonicalJsonStrict(canonicalTuple)}`);
}

export function computeCredentialHmacHex(keyBytes: Uint8Array, boundTupleHash: string): string {
  return createHmac('sha256', Buffer.from(keyBytes))
    .update(`${MACHINE_INTEGRITY_HMAC_DOMAIN}${boundTupleHash}`, 'utf8')
    .digest('hex');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || a.length % 2 !== 0) return false;
  if (!/^[0-9a-f]+$/.test(a) || !/^[0-9a-f]+$/.test(b)) return false;
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

interface TupleFieldsInput {
  readonly tuple?: Partial<MachineIntegrityBoundTuple>;
  readonly boundTuple?: Partial<MachineIntegrityBoundTuple>;
  readonly packHash?: string;
  readonly parentHash?: string | null;
  readonly parserSemanticsHash?: string;
  readonly budgetPolicyHash?: string;
  readonly rolloutPolicyHash?: string;
  readonly validatorCodeVersion?: string;
  readonly proofResultHash?: string;
}

function pickTupleField<K extends keyof MachineIntegrityBoundTuple>(input: TupleFieldsInput, key: K): MachineIntegrityBoundTuple[K] | undefined {
  const tupleSource = input.tuple ?? input.boundTuple;
  const fromTuple = tupleSource ? tupleSource[key] : undefined;
  const flat = (input as unknown as Record<string, unknown>)[key];
  return (fromTuple !== undefined ? fromTuple : flat) as MachineIntegrityBoundTuple[K] | undefined;
}

function buildTupleFromInput(input: TupleFieldsInput, fallbackProofResultHash?: string): { tuple: MachineIntegrityBoundTuple | null; missing: string[] } {
  const missing: string[] = [];
  const packHash = pickTupleField(input, 'packHash');
  const parentRaw = pickTupleField(input, 'parentHash');
  const parserSemanticsHash = pickTupleField(input, 'parserSemanticsHash');
  const budgetPolicyHash = pickTupleField(input, 'budgetPolicyHash');
  const rolloutPolicyHash = pickTupleField(input, 'rolloutPolicyHash');
  const validatorCodeVersion = pickTupleField(input, 'validatorCodeVersion');
  const proofResultHash = pickTupleField(input, 'proofResultHash') ?? fallbackProofResultHash;
  if (typeof packHash !== 'string' || packHash.length === 0) missing.push('packHash');
  if (parentRaw !== null && typeof parentRaw !== 'string') missing.push('parentHash');
  if (typeof parserSemanticsHash !== 'string' || parserSemanticsHash.length === 0) missing.push('parserSemanticsHash');
  if (typeof budgetPolicyHash !== 'string' || budgetPolicyHash.length === 0) missing.push('budgetPolicyHash');
  if (typeof rolloutPolicyHash !== 'string' || rolloutPolicyHash.length === 0) missing.push('rolloutPolicyHash');
  if (typeof validatorCodeVersion !== 'string' || validatorCodeVersion.length === 0) missing.push('validatorCodeVersion');
  if (typeof proofResultHash !== 'string' || proofResultHash.length === 0) missing.push('proofResultHash');
  if (missing.length > 0) return { tuple: null, missing };
  return {
    tuple: {
      packHash: packHash as string,
      parentHash: parentRaw === null ? null : (parentRaw as string),
      parserSemanticsHash: parserSemanticsHash as string,
      budgetPolicyHash: budgetPolicyHash as string,
      rolloutPolicyHash: rolloutPolicyHash as string,
      validatorCodeVersion: validatorCodeVersion as string,
      proofResultHash: proofResultHash as string,
    },
    missing: [],
  };
}

function resolveKeyMaterial(input: { keyBytes?: Uint8Array; keyPath?: string }): { keyBytes: Buffer; keyId: string; keyPath?: string } | { error: string } {
  if (input.keyBytes) {
    try {
      const keyBytes = Buffer.from(input.keyBytes);
      return { keyBytes, keyId: computeIntegrityKeyId(keyBytes) };
    } catch (error) {
      const err = error as { code?: string; message?: string };
      return { error: String(err?.code ?? err?.message ?? error) };
    }
  }
  if (input.keyPath) {
    try {
      const loaded = loadLocalIntegrityKey(input.keyPath);
      return { keyBytes: loaded.keyBytes, keyId: loaded.keyId, keyPath: loaded.keyPath };
    } catch (error) {
      const code = (error as { code?: string })?.code;
      const message = String((error as Error)?.message ?? error);
      return { error: code && !message.startsWith(code) ? `${code}:${message}` : message };
    }
  }
  return { error: 'MISSING_INTEGRITY_KEY' };
}

export interface CreateMachineIntegrityCredentialOptions extends TupleFieldsInput {
  readonly keyBytes?: Uint8Array;
  readonly keyPath?: string;
  readonly issuedAtEpochMs: number;
  readonly candidatePacks?: unknown;
  readonly context?: unknown;
  readonly recomputeProofHash?: (candidatePacks: unknown, context?: unknown) => unknown;
}

export function createMachineIntegrityCredential(options: CreateMachineIntegrityCredentialOptions): MachineIntegrityCredential {
  const key = resolveKeyMaterial(options);
  if ('error' in key) throw new IntegrityCredentialError('INTEGRITY_KEY_UNAVAILABLE', key.error);
  let proofResultHash = pickTupleField(options, 'proofResultHash');
  if (proofResultHash === undefined && typeof options.recomputeProofHash === 'function') {
    const computed = options.recomputeProofHash(options.candidatePacks, options.context);
    proofResultHash = typeof computed === 'string'
      ? computed
      : (computed && typeof computed === 'object' && typeof (computed as { proofResultHash?: unknown }).proofResultHash === 'string'
        ? (computed as { proofResultHash: string }).proofResultHash
        : undefined);
  }
  const built = buildTupleFromInput(options, proofResultHash);
  if (!built.tuple) {
    throw new IntegrityCredentialError('BOUND_TUPLE_FIELD_MISSING', built.missing.join(','));
  }
  const boundTupleHash = computeBoundTupleHash(built.tuple);
  const hmacSha256Hex = computeCredentialHmacHex(key.keyBytes, boundTupleHash);
  if (!Number.isSafeInteger(options.issuedAtEpochMs) || options.issuedAtEpochMs < 0) {
    throw new IntegrityCredentialError('INVALID_ISSUED_AT', 'issuedAtEpochMs must be a non-negative safe integer');
  }
  const credential: MachineIntegrityCredential = {
    alg: MACHINE_INTEGRITY_ALG,
    keyId: key.keyId,
    hmacSha256Hex,
    boundTupleHash,
    issuedAtEpochMs: options.issuedAtEpochMs,
  };
  const validation = validateMachineIntegrityCredential(credential);
  if (!validation.ok) {
    throw new IntegrityCredentialError('MACHINE_INTEGRITY_CREDENTIAL_SCHEMA_INVALID', validation.errors.join(';'));
  }
  return credential;
}

export interface VerifyMachineIntegrityCredentialOptions extends TupleFieldsInput {
  readonly credential: unknown;
  readonly keyBytes?: Uint8Array;
  readonly keyPath?: string;
  readonly candidatePacks?: unknown;
  readonly context?: unknown;
  readonly recomputeProofHash?: (candidatePacks: unknown, context?: unknown) => unknown;
  readonly ajvCredentialValidate?: (credential: unknown) => boolean;
  readonly expectedProofResultHash?: string;
}

export interface VerifyMachineIntegrityCredentialChecks {
  readonly schemaValid: boolean;
  readonly builtinSchemaValid: boolean;
  readonly externalAjvValid: boolean;
  readonly boundTupleValid: boolean;
  readonly hmacValid: boolean;
  readonly structuralProofRerunMatch: boolean;
  readonly keyIdValid: boolean;
  readonly keyValid: boolean;
  readonly keyFileValid: boolean;
}

export interface VerifyMachineIntegrityCredentialResult {
  readonly valid: boolean;
  readonly ok: boolean;
  readonly checks: VerifyMachineIntegrityCredentialChecks;
  readonly failures: readonly string[];
  readonly proofResultHash: string | null;
  readonly boundTupleHash: string | null;
}

export function verifyMachineIntegrityCredential(options: VerifyMachineIntegrityCredentialOptions): VerifyMachineIntegrityCredentialResult {
  const failures: string[] = [];
  const checks = {
    schemaValid: false,
    builtinSchemaValid: false,
    externalAjvValid: true,
    boundTupleValid: false,
    hmacValid: false,
    structuralProofRerunMatch: false,
    keyIdValid: false,
    keyValid: false,
    keyFileValid: false,
  };
  const credential = options.credential;

  // 1. Built-in Ajv schema validation is ALWAYS executed and cannot be bypassed by an external stub.
  const builtinErrors = validateWithAjv('machineIntegrityCredential', credential);
  const pureValidation = validateMachineIntegrityCredential(credential);
  checks.builtinSchemaValid = builtinErrors.length === 0 && pureValidation.ok;
  if (!checks.builtinSchemaValid) {
    failures.push('SCHEMA_INVALID');
    for (const err of builtinErrors) failures.push(err);
    for (const err of pureValidation.errors) if (!failures.includes(err)) failures.push(err);
  }
  if (typeof options.ajvCredentialValidate === 'function') {
    let externalValid = false;
    try { externalValid = options.ajvCredentialValidate(credential) === true; } catch { externalValid = false; }
    checks.externalAjvValid = externalValid;
    if (!externalValid) failures.push('SCHEMA_INVALID:EXTERNAL_AJV_VALIDATOR_REJECTED');
  }
  checks.schemaValid = checks.builtinSchemaValid && checks.externalAjvValid;

  const credRecord = credential && typeof credential === 'object' && !Array.isArray(credential)
    ? credential as Record<string, unknown>
    : null;

  // 2. Key material + mode/uid validation.
  const key = resolveKeyMaterial({ keyBytes: options.keyBytes, keyPath: options.keyPath });
  let keyBytes: Buffer | null = null;
  if ('error' in key) {
    failures.push(key.error);
  } else {
    keyBytes = key.keyBytes;
    checks.keyValid = true;
    checks.keyFileValid = options.keyPath !== undefined ? key.keyPath !== undefined : true;
    if (credRecord && typeof credRecord.keyId === 'string' && credRecord.keyId !== key.keyId) {
      failures.push(`KEY_ID_MISMATCH:${credRecord.keyId}!=${key.keyId}`);
    } else {
      checks.keyIdValid = true;
    }
  }

  // 3. Deterministic structural proof rerun (mandatory hook; missing fails closed).
  let proofResultHash: string | null = null;
  const expectedProof = pickTupleField(options, 'proofResultHash') ?? options.expectedProofResultHash;
  if (typeof options.recomputeProofHash !== 'function') {
    failures.push('MISSING_STRUCTURAL_PROOF_RERUN');
  } else {
    try {
      const rerun = options.recomputeProofHash(options.candidatePacks, options.context);
      let rerunHash: string | null = null;
      if (typeof rerun === 'string') rerunHash = rerun;
      else if (rerun && typeof rerun === 'object' && typeof (rerun as { proofResultHash?: unknown }).proofResultHash === 'string') {
        rerunHash = (rerun as { proofResultHash: string }).proofResultHash;
      }
      if (rerunHash === null || !/^[0-9a-f]{64}$/.test(rerunHash)) {
        failures.push('STRUCTURAL_PROOF_RERUN_FAILED');
      } else {
        proofResultHash = rerunHash;
        if (expectedProof !== undefined && expectedProof !== rerunHash) {
          failures.push(`STRUCTURAL_PROOF_RERUN_MISMATCH:expected=${expectedProof}:actual=${rerunHash}`);
        } else {
          checks.structuralProofRerunMatch = true;
        }
      }
    } catch (error) {
      failures.push(`STRUCTURAL_PROOF_RERUN_FAILED:${String((error as Error)?.message ?? error)}`);
    }
  }

  // 4. Seven-field bound tuple hash comparison (uses recomputed proofResultHash).
  const builtTuple = buildTupleFromInput(options, proofResultHash ?? undefined);
  let computedBoundTupleHash: string | null = null;
  if (!builtTuple.tuple) {
    failures.push(`MISSING_BOUND_TUPLE_FIELD:${builtTuple.missing.join(',')}`);
  } else {
    computedBoundTupleHash = computeBoundTupleHash(builtTuple.tuple);
    if (!credRecord || credRecord.boundTupleHash !== computedBoundTupleHash) {
      failures.push(`BOUND_TUPLE_HASH_MISMATCH:${String(credRecord?.boundTupleHash ?? '<missing>')}!=${computedBoundTupleHash}`);
    } else {
      checks.boundTupleValid = true;
    }
  }

  // 5. HMAC verification with timingSafeEqual.
  if (keyBytes && credRecord && typeof credRecord.boundTupleHash === 'string' && typeof credRecord.hmacSha256Hex === 'string') {
    const expectedHmac = computeCredentialHmacHex(keyBytes, credRecord.boundTupleHash);
    if (constantTimeHexEqual(expectedHmac, credRecord.hmacSha256Hex)) {
      checks.hmacValid = true;
    } else {
      failures.push('HMAC_MISMATCH');
    }
  } else if (keyBytes && credRecord) {
    failures.push('HMAC_INVALID_CREDENTIAL_FIELDS');
  }

  const valid = checks.schemaValid && checks.keyValid && checks.keyIdValid && checks.boundTupleValid
    && checks.hmacValid && checks.structuralProofRerunMatch && checks.keyFileValid;
  return {
    valid,
    ok: valid,
    checks,
    failures: [...new Set(failures)],
    proofResultHash,
    boundTupleHash: computedBoundTupleHash,
  };
}

// Convenience helper for tests/embedding: recompute deterministic structural proof hash for actual candidate packs.
export function recomputeStructuralProofHash(candidatePacks: unknown, context: unknown = null): string {
  return computeDeterministicStructuralProofHash(candidatePacks, context);
}

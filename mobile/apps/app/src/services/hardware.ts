import { Platform } from 'react-native';
import * as Crypto from 'expo-crypto';
import { base64UrlToBytes, bytesToBase64Url } from '@mebular/mobile-protocol';

import { getNativeControllerKeysModule, type NativeControllerKeyInfo } from 'mebular-controller-keys';

import { AppError, asAppError } from '../core/errors';
import { controllerIdFromSignKey } from '../core/encoding';
import type { AppSettings } from '../core/models';
import type { ControllerCrypto, ControllerPublicIdentity, KeyValueStore, RandomSource } from '../core/types';

export const expoRandomSource: RandomSource = {
  bytes(length: number): Uint8Array {
    return Crypto.getRandomBytes(length);
  },
};

export interface HardwareAvailability {
  available: boolean;
  hardwareBacked: boolean;
  biometricAvailable: boolean;
  reason?: string;
}

export async function probeControllerHardware(): Promise<HardwareAvailability> {
  const native = getNativeControllerKeysModule();
  if (native === null) {
    return {
      available: false,
      hardwareBacked: false,
      biometricAvailable: false,
      reason: 'Native controller key module is unavailable',
    };
  }
  try {
    return await native.isAvailable();
  } catch (error) {
    return {
      available: false,
      hardwareBacked: false,
      biometricAvailable: false,
      reason: asAppError(error).message,
    };
  }
}

/**
 * Production controller keys. There is deliberately no software fallback: if
 * the Secure Enclave / Android Keystore module is unavailable, pairing and all
 * signing fail closed.
 */
export class HardwareControllerCrypto implements ControllerCrypto {
  private constructor(
    readonly identity: ControllerPublicIdentity,
    private readonly native: NonNullable<ReturnType<typeof getNativeControllerKeysModule>>,
  ) {}

  static async create(
    settings: AppSettings,
    secrets: KeyValueStore,
  ): Promise<HardwareControllerCrypto> {
    const native = getNativeControllerKeysModule();
    if (native === null) {
      throw new AppError('KEY_UNAVAILABLE', 'Hardware-backed controller keys are unavailable');
    }
    const availability = await native.isAvailable();
    if (!availability.available) {
      throw new AppError(
        'KEY_UNAVAILABLE',
        availability.reason || 'Secure hardware is unavailable on this phone',
      );
    }
    if (Platform.OS !== 'ios' && Platform.OS !== 'android') {
      throw new AppError('KEY_UNAVAILABLE', 'Unsupported platform');
    }

    const keyId = await loadOrCreateKeyId(secrets);
    let info: NativeControllerKeyInfo;
    try {
      info = await native.getKeys(keyId);
    } catch (error) {
      const coded = asAppError(error);
      if (String(coded.code) !== 'KEY_NOT_FOUND') throw coded;
      info = await native.generate(keyId, settings.biometricKeyProtection);
    }
    validateNativeKeys(info);

    const name =
      settings.controllerName.trim() ||
      (Platform.OS === 'ios' ? 'Mebular iOS controller' : 'Mebular Android controller');

    return new HardwareControllerCrypto(
      {
        keyId,
        controllerId: controllerIdFromSignKey(info.signPublicKey),
        signPublicKey: info.signPublicKey,
        encPublicKey: info.encPublicKey,
        platform: Platform.OS,
        name,
        hardwareBacked: info.hardwareBacked,
        biometricProtected: info.signBiometricProtected,
      },
      native,
    );
  }

  async sign(data: Uint8Array, reason: string): Promise<Uint8Array> {
    try {
      const signature = await this.native.sign(
        this.identity.keyId,
        bytesToBase64Url(data),
        reason,
      );
      const bytes = base64UrlToBytes(signature);
      if (bytes.length !== 64) {
        throw new AppError('AUTH_INVALID', 'Hardware signer returned an invalid signature');
      }
      return bytes;
    } catch (error) {
      throw asAppError(error, 'KEY_UNAVAILABLE');
    }
  }

  async ecdh(peerPublicKey: string, reason: string): Promise<Uint8Array> {
    try {
      const secret = await this.native.ecdh(this.identity.keyId, peerPublicKey, reason);
      const bytes = base64UrlToBytes(secret);
      if (bytes.length !== 32) {
        throw new AppError('AUTH_INVALID', 'Hardware key agreement returned an invalid secret');
      }
      return bytes;
    } catch (error) {
      throw asAppError(error, 'KEY_UNAVAILABLE');
    }
  }

  async authenticate(reason: string): Promise<boolean> {
    try {
      return await this.native.authenticate(reason);
    } catch (error) {
      throw asAppError(error, 'BIOMETRIC_FAILED');
    }
  }
}

async function loadOrCreateKeyId(secrets: KeyValueStore): Promise<string> {
  const existing = await secrets.get('mebular.controller.keyId');
  if (existing !== null && /^[a-z0-9-]{16,64}$/.test(existing)) return existing;
  const bytes = Crypto.getRandomBytes(16);
  const keyId = Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  await secrets.set('mebular.controller.keyId', keyId);
  return keyId;
}

function validateNativeKeys(info: NativeControllerKeyInfo): void {
  if (
    typeof info.signPublicKey !== 'string' ||
    typeof info.encPublicKey !== 'string' ||
    typeof info.hardwareBacked !== 'boolean'
  ) {
    throw new AppError('KEY_UNAVAILABLE', 'Native controller keys are malformed');
  }
  if (base64UrlToBytes(info.signPublicKey).length !== 65) {
    throw new AppError('KEY_UNAVAILABLE', 'Signing key is not a P-256 key');
  }
  if (base64UrlToBytes(info.encPublicKey).length !== 65) {
    throw new AppError('KEY_UNAVAILABLE', 'Encryption key is not a P-256 key');
  }
}

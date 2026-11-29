import { requireNativeModule } from 'expo-modules-core';

export interface NativeControllerKeyInfo {
  keyId: string;
  signPublicKey: string;
  encPublicKey: string;
  signBiometricProtected: boolean;
  hardwareBacked: boolean;
}

export interface NativeAvailability {
  available: boolean;
  hardwareBacked: boolean;
  biometricAvailable: boolean;
  reason?: string;
}

export interface NativeControllerKeysModule {
  isAvailable(): Promise<NativeAvailability>;
  generate(keyId: string, requireBiometric: boolean): Promise<NativeControllerKeyInfo>;
  getKeys(keyId: string): Promise<NativeControllerKeyInfo>;
  sign(keyId: string, dataBase64Url: string, reason: string): Promise<string>;
  ecdh(keyId: string, peerPublicKeyBase64Url: string, reason: string): Promise<string>;
  authenticate(reason: string): Promise<boolean>;
  deleteKeys(keyId: string): Promise<void>;
}

let nativeModule: NativeControllerKeysModule | null = null;

export function getNativeControllerKeysModule(): NativeControllerKeysModule | null {
  if (nativeModule !== null) return nativeModule;
  try {
    nativeModule = requireNativeModule<NativeControllerKeysModule>('MebularControllerKeys');
    return nativeModule;
  } catch {
    // The native module is mandatory for the production path. Returning null
    // makes the JS layer fail closed; there is deliberately no software fallback.
    return null;
  }
}

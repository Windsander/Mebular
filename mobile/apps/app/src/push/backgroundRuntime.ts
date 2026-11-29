import { MobileRuntime } from '../services/runtime';

let runtimePromise: Promise<MobileRuntime> | null = null;

/**
 * Headless path for a killed/background app. Expo loads the task definition;
 * the React tree may not mount, so the task lazily creates the runtime here and
 * pulls ciphertext through the registered transport. No notification content is
 * read or displayed.
 */
export async function ensureBackgroundRuntime(): Promise<MobileRuntime> {
  if (runtimePromise === null) {
    runtimePromise = MobileRuntime.create();
  }
  return runtimePromise;
}

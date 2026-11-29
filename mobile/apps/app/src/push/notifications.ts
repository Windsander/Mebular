import * as Notifications from 'expo-notifications';
import * as TaskManager from 'expo-task-manager';
import { getLocales } from 'expo-localization';

import { AppError, asAppError } from '../core/errors';
import { catalogs, resolveLocale, type Locale } from '../i18n';
import { extractMessageId } from './payload';
import type { PushToken } from '../core/types';

export const PUSH_WAKE_TASK = 'mebular-push-wake';
const CHANNEL_ID = 'network-activity';

type WakeHandler = (messageId: string) => Promise<void>;

let wakeHandler: WakeHandler | null = null;
let responseSubscription: { remove(): void } | null = null;
let notificationLocale: Locale = resolveLocale(
  'system',
  getLocales()[0]?.languageCode ?? undefined,
);

export function setNotificationLocale(locale: Locale): void {
  if (notificationLocale === locale) return;
  notificationLocale = locale;
  void configureAndroidChannel().catch(() => undefined);
}

/**
 * Every notification is generic. Content, requester names, network names, task
 * text, and identifiers are never placed in the push payload; the app pulls
 * ciphertext envelopes through the transport after a wake.
 */
export function setPushWakeHandler(handler: WakeHandler): void {
  wakeHandler = handler;
}

export function installNotificationHandler(): void {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: false,
      shouldSetBadge: false,
    }),
  });

  if (responseSubscription === null) {
    responseSubscription = Notifications.addNotificationResponseReceivedListener((response) => {
      const messageId = extractMessageId(response.notification.request.content.data);
      if (messageId !== null && wakeHandler !== null) {
        void wakeHandler(messageId).catch(() => undefined);
      }
    });
  }
}

export async function configureAndroidChannel(): Promise<void> {
  if (NotificationChannelModuleAvailable()) {
    await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
      name: catalogs[notificationLocale]['notification.channelName'],
      importance: Notifications.AndroidImportance.DEFAULT,
      vibrationPattern: [0, 120],
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PRIVATE,
      showBadge: false,
    });
  }
}

export async function registerPushAsync(): Promise<PushToken> {
  try {
    await configureAndroidChannel();
    let permission = await Notifications.getPermissionsAsync();
    if (permission.status !== 'granted') {
      permission = await Notifications.requestPermissionsAsync();
    }
    if (permission.status !== 'granted') {
      throw new AppError('PUSH_DENIED', 'Notification permission was not granted');
    }
    const token = await Notifications.getDevicePushTokenAsync();
    if (token.type !== 'ios' && token.type !== 'android') {
      throw new AppError('PUSH_DENIED', 'Native push token is unavailable');
    }
    if (typeof token.data !== 'string' || token.data.length === 0) {
      throw new AppError('PUSH_DENIED', 'Native push token is empty');
    }
    await registerWakeTask();
    return {
      platform: token.type,
      kind: token.type === 'ios' ? 'apns' : 'fcm',
      token: token.data,
    };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('PUSH_DENIED', asAppError(error).message, { cause: error });
  }
}

export async function consumeInitialNotification(): Promise<string | null> {
  try {
    const response = await Notifications.getLastNotificationResponseAsync();
    if (response === null) return null;
    const messageId = extractMessageId(response.notification.request.content.data);
    await Notifications.clearLastNotificationResponseAsync().catch(() => undefined);
    return messageId;
  } catch {
    return null;
  }
}

async function registerWakeTask(): Promise<void> {
  try {
    const registered = await TaskManager.isTaskRegisteredAsync(PUSH_WAKE_TASK);
    if (!registered) await Notifications.registerTaskAsync(PUSH_WAKE_TASK);
  } catch {
    // Background delivery is an enhancement. Foreground notification taps and
    // manual refresh still pull ciphertext; registration failure is not fatal.
  }
}

function NotificationChannelModuleAvailable(): boolean {
  return typeof Notifications.setNotificationChannelAsync === 'function';
}

/**
 * Notification copy follows the app language and reuses the shared catalog.
 * It never names a person, network, or request.
 */
export function genericNotification(): { title: string; body: string } {
  return {
    title: catalogs[notificationLocale]['notification.genericTitle'],
    body: catalogs[notificationLocale]['notification.genericBody'],
  };
}

/**
 * The task must be defined in global scope. It runs in foreground, background,
 * and killed states (OS permitting) and only forwards the opaque message id.
 */
TaskManager.defineTask(PUSH_WAKE_TASK, async ({ data, error }) => {
  if (error) return;
  const messageId = extractMessageId((data as { data?: unknown } | undefined)?.data ?? data);
  if (messageId === null) return;
  try {
    if (wakeHandler === null) {
      const { ensureBackgroundRuntime } = await import('./backgroundRuntime');
      const runtime = await ensureBackgroundRuntime();
      wakeHandler = (id) => runtime.handlePushWake(id);
    }
    await wakeHandler(messageId);
  } catch {
    // The next app foreground or OS retry will pull again.
  }
});

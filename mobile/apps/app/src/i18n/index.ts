import { en } from './en';
import { zh } from './zh';

export type Locale = 'en' | 'zh';
export type MessageKey = keyof typeof en;
export type MessageParams = Record<string, string | number>;

export const catalogs: Record<Locale, Record<MessageKey, string>> = { en, zh };

export function resolveLocale(
  setting: 'system' | Locale,
  systemLanguage: string | undefined,
): Locale {
  if (setting === 'en' || setting === 'zh') return setting;
  return systemLanguage?.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

export function t(locale: Locale, key: MessageKey, params?: MessageParams): string {
  const template = catalogs[locale][key] ?? catalogs.en[key] ?? key;
  if (params === undefined) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

export function formatRelativeTime(locale: Locale, timestamp: number | undefined, now = Date.now()): string {
  if (timestamp === undefined) return t(locale, 'common.never');
  const delta = now - timestamp;
  if (delta < 0) {
    const ahead = Math.abs(delta);
    if (ahead < 60_000) return t(locale, 'time.now');
    if (ahead < 3_600_000) return t(locale, 'time.inMinutes', { count: Math.ceil(ahead / 60_000) });
    if (ahead < 86_400_000) return t(locale, 'time.inHours', { count: Math.ceil(ahead / 3_600_000) });
    return t(locale, 'time.inDays', { count: Math.ceil(ahead / 86_400_000) });
  }
  if (delta < 60_000) return t(locale, 'common.justNow');
  if (delta < 3_600_000) return t(locale, 'time.minutesAgo', { count: Math.floor(delta / 60_000) });
  if (delta < 86_400_000) return t(locale, 'time.hoursAgo', { count: Math.floor(delta / 3_600_000) });
  return t(locale, 'time.daysAgo', { count: Math.floor(delta / 86_400_000) });
}

export function formatDateTime(locale: Locale, timestamp: number | undefined): string {
  if (timestamp === undefined) return t(locale, 'common.never');
  try {
    return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(timestamp));
  } catch {
    return new Date(timestamp).toISOString();
  }
}

export function formatExpiry(locale: Locale, expiresAt: number | undefined, now = Date.now()): string {
  if (expiresAt === undefined) return t(locale, 'common.never');
  if (expiresAt <= now) return t(locale, 'common.expired');
  return formatRelativeTime(locale, expiresAt, now);
}

export function errorText(locale: Locale, code: string): string {
  const key = `errors.${code}` as MessageKey;
  const template = catalogs[locale][key] ?? catalogs.en[key];
  return template ?? t(locale, 'errors.UNKNOWN');
}

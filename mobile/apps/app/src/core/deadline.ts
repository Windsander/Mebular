export type DeadlinePreset = 'none' | '1h' | '24h' | '7d' | 'custom';

export function presetDeadline(preset: DeadlinePreset, now: number): number | undefined {
  switch (preset) {
    case '1h':
      return now + 60 * 60_000;
    case '24h':
      return now + 24 * 60 * 60_000;
    case '7d':
      return now + 7 * 24 * 60 * 60_000;
    default:
      return undefined;
  }
}

/** Parses a local YYYY-MM-DD HH:mm value. Returns null when invalid or past. */
export function parseCustomDeadline(value: string, now: number): number | null {
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(trimmed);
  if (match === null) return null;
  const [, year, month, day, hour, minute] = match;
  const timestamp = new Date(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    0,
    0,
  ).getTime();
  if (!Number.isFinite(timestamp) || timestamp <= now) return null;
  // Reject Date rollover (e.g. 2026-02-31).
  const date = new Date(timestamp);
  if (
    date.getFullYear() !== Number(year) ||
    date.getMonth() !== Number(month) - 1 ||
    date.getDate() !== Number(day) ||
    date.getHours() !== Number(hour) ||
    date.getMinutes() !== Number(minute)
  ) {
    return null;
  }
  return timestamp;
}

export function formatDeadline(timestamp: number | undefined, locale: 'en' | 'zh'): string {
  if (timestamp === undefined) return '';
  try {
    return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(timestamp));
  } catch {
    return new Date(timestamp).toISOString();
  }
}

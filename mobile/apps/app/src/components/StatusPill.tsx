import type { TaskState } from '@mebular/mobile-protocol';

import type { AccessUiState } from '../core/models';
import type { ConnectionSnapshot } from '../core/types';
import type { Locale, MessageKey } from '../i18n';
import { t } from '../i18n';
import { Pill, type PillTone } from './Pill';

export function ConnectionPill({ locale, connection }: { locale: Locale; connection: ConnectionSnapshot }) {
  const tone: PillTone =
    connection.state === 'healthy'
      ? 'success'
      : connection.state === 'degraded'
        ? 'warning'
        : connection.state === 'connecting'
          ? 'info'
          : 'danger';
  return (
    <Pill
      label={t(locale, `connection.${connection.state}` as MessageKey)}
      tone={tone}
      accessibilityLabel={t(locale, 'a11y.status', { status: t(locale, `connection.${connection.state}` as MessageKey) })}
    />
  );
}

export function TaskStatePill({ locale, state }: { locale: Locale; state: TaskState }) {
  const tone: PillTone =
    state === 'succeeded'
      ? 'success'
      : state === 'failed'
        ? 'danger'
        : state === 'cancelled'
          ? 'neutral'
          : state === 'blocked'
            ? 'warning'
            : state === 'running'
              ? 'info'
              : 'neutral';
  return <Pill label={t(locale, `taskState.${state}` as MessageKey)} tone={tone} />;
}

export function AccessStatePill({ locale, state }: { locale: Locale; state: AccessUiState }) {
  const tone: PillTone =
    state === 'joined' || state === 'issued'
      ? 'success'
      : state === 'denied' || state === 'policy' || state === 'failed'
        ? 'danger'
        : state === 'expired'
          ? 'neutral'
          : state === 'submitted'
            ? 'info'
            : 'accent';
  return <Pill label={t(locale, `accessState.${state}` as MessageKey)} tone={tone} />;
}

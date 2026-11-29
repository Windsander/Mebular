import { Ionicons } from '@expo/vector-icons';
import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { AppError, asAppError } from '../core/errors';
import { accessNeedsNewCode, accessUpdates, awaitingAccess, taskStatusText } from '../core/labels';
import { presetDeadline, type DeadlinePreset } from '../core/deadline';
import { activeTasks, recentResults } from '../core/taskState';
import { errorText, formatRelativeTime, t } from '../i18n';
import { useApp } from '../state/RuntimeProvider';
import type { ScreenNavigation } from '../state/navigation';
import { useTheme } from '../theme';
import { announce } from '../components/announce';
import { AnnouncementBanner } from './AnnouncementBanner';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { Card, Row } from '../components/Card';
import { EmptyState } from '../components/EmptyState';
import { Field } from '../components/Field';
import { NetworkBar } from '../components/NetworkBar';
import { NetworkPicker } from '../components/NetworkPicker';
import { Screen } from '../components/Screen';
import { Segmented } from '../components/Segmented';
import { AccessStatePill, TaskStatePill } from '../components/StatusPill';
import { AppText } from '../components/Text';

export function HomeScreen({
  onNavigate,
  onOpenPairing,
  onOpenTask,
  onScanAccess,
}: ScreenNavigation & { onOpenTask?: (localId: string) => void }) {
  const { runtime, snapshot, locale } = useApp();
  const theme = useTheme();
  const [pickerVisible, setPickerVisible] = useState(false);
  const [intent, setIntent] = useState('');
  const [capability, setCapability] = useState('');
  const [priority, setPriority] = useState<'low' | 'normal' | 'high'>('normal');
  const [deadlinePreset, setDeadlinePreset] = useState<DeadlinePreset>('none');
  const [moreOpen, setMoreOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);

  const pending = awaitingAccess(snapshot.access);
  const updates = accessUpdates(snapshot.access);
  const running = activeTasks(snapshot.tasks);
  const results = recentResults(snapshot.tasks);
  const latest = results[0];
  const connection = snapshot.connection;

  const submit = async () => {
    setError(null);
    if (intent.trim().length === 0) {
      setError(new AppError('BAD_REQUEST', t(locale, 'tasks.intentRequired')));
      return;
    }
    setBusy(true);
    try {
      const record = await runtime.submitTask({
        intent: intent.trim(),
        ...(capability.trim() ? { capability: capability.trim() } : {}),
        priority,
        ...(deadlinePreset !== 'none'
          ? { deadline: presetDeadline(deadlinePreset, Date.now()) }
          : {}),
      });
      runtime.dismissError();
      setIntent('');
      setCapability('');
      setPriority('normal');
      setDeadlinePreset('none');
      setMoreOpen(false);
      const live = runtime.snapshot();
      const liveConnection = live.connections[record.networkId] ?? live.connection;
      const message =
        record.pendingSync && liveConnection.state === 'unreachable'
          ? t(locale, 'tasks.queued')
          : t(locale, 'tasks.submittedMessage');
      announce(message);
      onOpenTask?.(record.localId);
    } catch (cause) {
      const appError = asAppError(cause);
      setError(appError);
      announce(errorText(locale, appError.code));
    } finally {
      setBusy(false);
    }
  };

  if (snapshot.activeNetwork === undefined) {
    return (
      <Screen title={t(locale, 'home.title')}>
        <AnnouncementBanner />
        <EmptyState
          icon="globe-outline"
          title={t(locale, 'home.pairFirst')}
          body={t(locale, 'networks.emptyBody')}
          action={
            <Button
              title={t(locale, 'networks.scanPairing')}
              icon="qr-code-outline"
              onPress={onOpenPairing}
            />
          }
        />
      </Screen>
    );
  }

  return (
    <Screen
      title={t(locale, 'home.title')}
      headerExtra={
        <NetworkBar
          locale={locale}
          network={snapshot.activeNetwork}
          connection={connection}
          networkCount={snapshot.networks.length}
          onPress={() => setPickerVisible(true)}
        />
      }
    >
      <AnnouncementBanner />
      {snapshot.biometricKeyProtected ? (
        <Banner tone="warning" body={t(locale, 'settings.legacyBiometricBody')} />
      ) : null}
      {connection.state === 'unreachable' ? (
        <Banner
          tone="warning"
          body={t(locale, 'connection.offlineBanner')}
          actionLabel={t(locale, 'common.retry')}
          onAction={() => void runtime.refresh().catch(() => undefined)}
        />
      ) : connection.state === 'degraded' ? (
        <Banner
          tone="warning"
          body={t(locale, 'connection.degradedBanner')}
          actionLabel={t(locale, 'common.retry')}
          onAction={() => void runtime.refresh().catch(() => undefined)}
        />
      ) : null}
      {connection.compatibility === 'unsupported' ? (
        <Banner
          tone="danger"
          title={t(locale, 'connection.updateRequired')}
          body={t(locale, 'connection.updateBody')}
        />
      ) : null}

      <View style={{ gap: theme.spacing(3) }}>
        <Button
          title={t(locale, 'home.scanAccess')}
          icon="scan-outline"
          size="lg"
          onPress={() => onScanAccess?.()}
        />
        <Card style={{ gap: theme.spacing(3) }}>
          <AppText variant="heading">{t(locale, 'home.actionTitle')}</AppText>
          <Field
            value={intent}
            onChangeText={setIntent}
            placeholder={t(locale, 'tasks.intentPlaceholder')}
            accessibilityLabel={t(locale, 'tasks.intent')}
          />
          <Pressable
            onPress={() => setMoreOpen((value) => !value)}
            accessibilityRole="button"
            accessibilityState={{ expanded: moreOpen }}
            style={styles.foldRow}
          >
            <AppText variant="label" color={theme.colors.primary}>
              {t(locale, moreOpen ? 'tasks.hideOptions' : 'tasks.moreOptions')}
            </AppText>
            <Ionicons
              name={moreOpen ? 'chevron-up' : 'chevron-down'}
              size={16}
              color={theme.colors.primary}
            />
          </Pressable>
          {moreOpen ? (
            <View style={{ gap: theme.spacing(3) }}>
              <Field
                label={t(locale, 'tasks.capability')}
                value={capability}
                onChangeText={setCapability}
                placeholder={t(locale, 'tasks.capabilityPlaceholder')}
                autoCapitalize="none"
                autoCorrect={false}
                hint={t(locale, 'tasks.capabilityHint')}
              />
              <View style={{ gap: 6 }}>
                <AppText variant="label" color={theme.colors.textMuted}>
                  {t(locale, 'tasks.priority')}
                </AppText>
                <Segmented
                  options={[
                    { value: 'low', label: t(locale, 'tasks.priorityLow') },
                    { value: 'normal', label: t(locale, 'tasks.priorityNormal') },
                    { value: 'high', label: t(locale, 'tasks.priorityHigh') },
                  ]}
                  value={priority}
                  onChange={setPriority}
                  accessibilityLabel={t(locale, 'tasks.priority')}
                />
              </View>
              <View style={{ gap: 6 }}>
                <AppText variant="label" color={theme.colors.textMuted}>
                  {t(locale, 'tasks.deadline')}
                </AppText>
                <Segmented
                  options={[
                    { value: 'none', label: t(locale, 'tasks.deadlineNone') },
                    { value: '1h', label: t(locale, 'tasks.deadlineHour') },
                    { value: '24h', label: t(locale, 'tasks.deadlineDay') },
                    { value: '7d', label: t(locale, 'tasks.deadlineWeek') },
                  ]}
                  value={deadlinePreset}
                  onChange={setDeadlinePreset}
                  accessibilityLabel={t(locale, 'tasks.deadline')}
                />
              </View>
            </View>
          ) : null}
          {error !== null ? (
            <Banner tone="danger" body={errorText(locale, error.code)} onDismiss={() => setError(null)} />
          ) : null}
          <Button
            title={busy ? t(locale, 'tasks.submitting') : t(locale, 'tasks.submit')}
            icon="send-outline"
            variant="secondary"
            onPress={() => void submit()}
            loading={busy}
            disabled={intent.trim().length === 0}
          />
        </Card>
      </View>

      <View style={styles.statsRow}>
        <Stat
          label={t(locale, 'home.awaitingNetwork')}
          value={pending.length}
          onPress={() => onNavigate('access')}
        />
        <Stat
          label={t(locale, 'home.running')}
          value={running.length}
          onPress={() => onNavigate('tasks')}
        />
        <Stat
          label={t(locale, 'home.results')}
          value={results.length}
          onPress={() => onNavigate('tasks')}
        />
      </View>

      <View style={{ gap: theme.spacing(2) }}>
        <AppText variant="heading">{t(locale, 'home.pendingTitle')}</AppText>
        {updates.length === 0 ? (
          <AppText variant="caption" color={theme.colors.textMuted}>
            {t(locale, 'home.pendingEmpty')}
          </AppText>
        ) : (
          updates.slice(0, 2).map((record) => {
            const needsCode = accessNeedsNewCode(record.state);
            return (
              <Card
                key={record.requestId}
                onPress={() =>
                  needsCode ? onScanAccess?.() : onNavigate('access')
                }
              >
                <Row>
                  <View style={styles.rowText}>
                    <AppText variant="body" numberOfLines={1}>
                      {record.requesterName}
                    </AppText>
                    <AppText variant="caption" color={theme.colors.textMuted}>
                      {t(locale, 'access.requestedAt')} {formatRelativeTime(locale, record.createdAt)}
                    </AppText>
                    {record.errorCode !== undefined ? (
                      <AppText variant="caption" color={theme.colors.danger}>
                        {errorText(locale, record.errorCode)}
                      </AppText>
                    ) : null}
                    {needsCode ? (
                      <AppText variant="caption" color={theme.colors.warning}>
                        {t(locale, 'access.retryOrNewCode')}
                      </AppText>
                    ) : null}
                  </View>
                  <AccessStatePill locale={locale} state={record.state} />
                </Row>
              </Card>
            );
          })
        )}
      </View>

      <View style={{ gap: theme.spacing(2) }}>
        <AppText variant="heading">{t(locale, 'home.recentTitle')}</AppText>
        {latest === undefined ? (
          <Card>
            <AppText variant="body" color={theme.colors.textMuted}>
              {t(locale, 'home.recentEmpty')}
            </AppText>
          </Card>
        ) : (
          <Card onPress={() => onOpenTask?.(latest.localId)}>
            <Row>
              <View style={styles.rowText}>
                <AppText variant="body" numberOfLines={2}>
                  {latest.intent}
                </AppText>
                <AppText variant="caption" color={theme.colors.textMuted}>
                  {taskStatusText(locale, latest, connection.state)}
                </AppText>
              </View>
              <TaskStatePill locale={locale} state={latest.state} />
            </Row>
          </Card>
        )}
      </View>

      <NetworkPicker
        visible={pickerVisible}
        networks={snapshot.networks}
        activeNetworkId={snapshot.activeNetworkId}
        connections={snapshot.connections}
        locale={locale}
        onSelect={(networkId) => {
          setPickerVisible(false);
          void runtime.selectNetwork(networkId).catch(() => undefined);
        }}
        onPair={() => {
          setPickerVisible(false);
          onOpenPairing();
        }}
        onClose={() => setPickerVisible(false)}
      />
    </Screen>
  );
}

function Stat({ label, value, onPress }: { label: string; value: number; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${label}: ${value}`}
      style={[
        styles.stat,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.border,
          borderRadius: theme.radius.md,
        },
      ]}
    >
      <AppText variant="title" color={theme.colors.primary}>
        {String(value)}
      </AppText>
      <AppText variant="caption" color={theme.colors.textMuted} numberOfLines={1}>
        {label}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  rowText: { flex: 1, gap: 3 },
  foldRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 44,
  },
  statsRow: { flexDirection: 'row', gap: 8 },
  stat: { flex: 1, borderWidth: 1, paddingVertical: 10, paddingHorizontal: 12, gap: 2, minHeight: 64 },
});

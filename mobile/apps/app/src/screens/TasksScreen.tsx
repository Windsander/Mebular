import { Ionicons } from '@expo/vector-icons';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';

import { AppError, asAppError } from '../core/errors';
import { formatDeadline, presetDeadline, type DeadlinePreset } from '../core/deadline';
import { shortTaskId, taskStateLabel, taskStatusText } from '../core/labels';
import type { TaskRecord } from '../core/models';
import { isTerminal, sortTasksNewest } from '../core/taskState';
import { errorText, formatDateTime, t } from '../i18n';
import { useApp } from '../state/RuntimeProvider';
import type { ScreenNavigation } from '../state/navigation';
import { useTheme } from '../theme';
import { announce } from '../components/announce';
import { AnnouncementBanner } from './AnnouncementBanner';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { Card, Divider, Row } from '../components/Card';
import { EmptyState } from '../components/EmptyState';
import { Field } from '../components/Field';
import { ModalSheet } from '../components/ModalSheet';
import { NetworkChip } from '../components/NetworkChip';
import { Screen } from '../components/Screen';
import { Segmented } from '../components/Segmented';
import { TaskStatePill } from '../components/StatusPill';
import { AppText } from '../components/Text';

type Busy = 'submit' | 'cancel' | 'retry' | null;

const TIME_OPTIONS = ['09:00', '12:00', '15:00', '18:00', '21:00'] as const;

export function TasksScreen({
  onOpenPairing,
  onOpenNetworkPicker,
  openTaskId,
  onOpenTaskHandled,
}: ScreenNavigation & {
  openTaskId?: string;
  onOpenTaskHandled?: () => void;
}) {
  const { runtime, snapshot, locale } = useApp();
  const theme = useTheme();
  const [composeVisible, setComposeVisible] = useState(false);
  const [intent, setIntent] = useState('');
  const [capability, setCapability] = useState('');
  const [priority, setPriority] = useState<'low' | 'normal' | 'high'>('normal');
  const [deadlinePreset, setDeadlinePreset] = useState<DeadlinePreset>('none');
  const [customDay, setCustomDay] = useState(0);
  const [customTime, setCustomTime] = useState<(typeof TIME_OPTIONS)[number]>('18:00');
  const [moreOpen, setMoreOpen] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<'cancel' | 'retry' | null>(null);
  const selected = snapshot.tasks.find((task) => task.localId === selectedId) ?? null;
  const tasks = sortTasksNewest(snapshot.tasks);

  useEffect(() => {
    if (openTaskId === undefined) return;
    setSelectedId(openTaskId);
    setConfirmAction(null);
    setError(null);
    onOpenTaskHandled?.();
  }, [openTaskId, onOpenTaskHandled]);

  const openCompose = () => {
    setError(null);
    setNotice(null);
    setMoreOpen(false);
    setComposeVisible(true);
  };

  const closeCompose = () => {
    if (busy === 'submit') return;
    setComposeVisible(false);
    setError(null);
  };

  const customDeadlineAt = (): number | undefined => {
    if (deadlinePreset !== 'custom') return undefined;
    const date = new Date();
    date.setDate(date.getDate() + customDay);
    const [hour, minute] = customTime.split(':').map(Number);
    date.setHours(hour ?? 18, minute ?? 0, 0, 0);
    return date.getTime();
  };

  const submit = async () => {
    setError(null);
    setNotice(null);
    if (intent.trim().length === 0) {
      setError(new AppError('BAD_REQUEST', t(locale, 'tasks.intentRequired')));
      return;
    }
    let deadline = presetDeadline(deadlinePreset, Date.now());
    if (deadlinePreset === 'custom') {
      deadline = customDeadlineAt();
      if (deadline === undefined || deadline <= Date.now()) {
        setError(new AppError('BAD_REQUEST', t(locale, 'tasks.deadlineInvalid')));
        return;
      }
    }
    setBusy('submit');
    try {
      const record = await runtime.submitTask({
        intent: intent.trim(),
        ...(capability.trim() ? { capability: capability.trim() } : {}),
        priority,
        ...(deadline !== undefined ? { deadline } : {}),
      });
      runtime.dismissError();
      setIntent('');
      setCapability('');
      setPriority('normal');
      setDeadlinePreset('none');
      setCustomDay(0);
      setCustomTime('18:00');
      setComposeVisible(false);
      setSelectedId(record.localId);
      setConfirmAction(null);
      const live = runtime.snapshot();
      const liveConnection = live.connections[record.networkId] ?? live.connection;
      const message =
        record.pendingSync && liveConnection.state === 'unreachable'
          ? t(locale, 'tasks.queued')
          : t(locale, 'tasks.submittedMessage');
      setNotice(message);
      announce(message);
    } catch (cause) {
      const appError = asAppError(cause);
      setError(appError);
      announce(errorText(locale, appError.code));
    } finally {
      setBusy(null);
    }
  };

  const cancel = async () => {
    if (selected === null) return;
    setBusy('cancel');
    setError(null);
    setConfirmAction(null);
    try {
      await runtime.cancelTask(selected.localId);
      runtime.dismissError();
      setNotice(t(locale, 'tasks.cancelRequested'));
      announce(t(locale, 'tasks.cancelRequested'));
    } catch (cause) {
      const appError = asAppError(cause);
      setError(appError);
      announce(errorText(locale, appError.code));
    } finally {
      setBusy(null);
    }
  };

  const retry = async () => {
    if (selected === null) return;
    setBusy('retry');
    setError(null);
    setConfirmAction(null);
    try {
      const next = await runtime.retryTask(selected.localId);
      runtime.dismissError();
      setSelectedId(next.localId);
      setNotice(t(locale, 'tasks.retriedMessage'));
      announce(t(locale, 'tasks.retriedMessage'));
    } catch (cause) {
      const appError = asAppError(cause);
      setError(appError);
      announce(errorText(locale, appError.code));
    } finally {
      setBusy(null);
    }
  };

  const activeNetwork = snapshot.activeNetwork;

  return (
    <Screen
      title={t(locale, 'tasks.title')}
      headerExtra={
        activeNetwork !== undefined ? (
          <NetworkChip
            locale={locale}
            network={activeNetwork}
            connection={snapshot.connections[activeNetwork.id] ?? snapshot.connection}
            onPress={() => onOpenNetworkPicker?.()}
          />
        ) : undefined
      }
    >
      <AnnouncementBanner />
      {notice !== null ? (
        <Banner tone="success" body={notice} onDismiss={() => setNotice(null)} />
      ) : null}
      {error !== null && !composeVisible && selected === null ? (
        <Banner tone="danger" body={errorText(locale, error.code)} onDismiss={() => setError(null)} />
      ) : null}

      {activeNetwork === undefined ? (
        <EmptyState
          icon="layers-outline"
          title={t(locale, 'home.pairFirst')}
          action={<Button title={t(locale, 'networks.scanPairing')} onPress={onOpenPairing} />}
        />
      ) : (
        <Button
          title={t(locale, 'tasks.newTitle')}
          icon="add"
          size="lg"
          onPress={openCompose}
        />
      )}

      <View style={{ gap: theme.spacing(2) }}>
        <AppText variant="heading">{t(locale, 'tasks.listTitle')}</AppText>
        {tasks.length === 0 ? (
          <Card>
            <AppText variant="body" color={theme.colors.textMuted}>
              {t(locale, 'tasks.listEmpty')}
            </AppText>
          </Card>
        ) : (
          tasks.map((task) => (
            <Card key={task.localId} onPress={() => setSelectedId(task.localId)}>
              <Row>
                <View style={styles.rowText}>
                  <AppText variant="body" numberOfLines={3}>
                    {task.intent}
                  </AppText>
                  <AppText variant="caption" color={theme.colors.textMuted}>
                    {taskStatusText(
                      locale,
                      task,
                      (snapshot.connections[task.networkId] ?? snapshot.connection).state,
                    )}
                    {task.capability !== undefined ? ` · ${task.capability}` : ''}
                  </AppText>
                </View>
                <TaskStatePill locale={locale} state={task.state} />
              </Row>
            </Card>
          ))
        )}
      </View>

      <ModalSheet
        visible={composeVisible}
        title={t(locale, 'tasks.newTitle')}
        onClose={closeCompose}
        fullScreen
        dismissible={busy !== 'submit'}
        footer={
          <Button
            title={busy === 'submit' ? t(locale, 'tasks.submitting') : t(locale, 'tasks.submit')}
            icon="send-outline"
            size="lg"
            onPress={() => void submit()}
            loading={busy === 'submit'}
            disabled={intent.trim().length === 0}
          />
        }
      >
        <Field
          label={t(locale, 'tasks.intent')}
          value={intent}
          onChangeText={setIntent}
          placeholder={t(locale, 'tasks.intentPlaceholder')}
          accessibilityLabel={t(locale, 'tasks.intent')}
          multiline
          autoFocus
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
                  { value: 'custom', label: t(locale, 'tasks.deadlineCustom') },
                ]}
                value={deadlinePreset}
                onChange={setDeadlinePreset}
                accessibilityLabel={t(locale, 'tasks.deadline')}
              />
              {deadlinePreset === 'custom' ? (
                <DeadlinePicker
                  locale={locale}
                  day={customDay}
                  time={customTime}
                  onDayChange={setCustomDay}
                  onTimeChange={setCustomTime}
                />
              ) : null}
            </View>
          </View>
        ) : null}
        {error !== null ? (
          <Banner tone="danger" body={errorText(locale, error.code)} onDismiss={() => setError(null)} />
        ) : null}
      </ModalSheet>

      <ModalSheet
        visible={selected !== null}
        title={t(locale, 'tasks.detailTitle')}
        onClose={() => {
          if (busy !== null) return;
          setSelectedId(null);
          setConfirmAction(null);
          setError(null);
        }}
        dismissible={busy === null}
        footer={
          selected !== null ? (
            <View style={{ gap: theme.spacing(2) }}>
              {confirmAction === 'cancel' ? (
                <View style={{ gap: theme.spacing(2) }}>
                  <Button
                    title={busy === 'cancel' ? t(locale, 'tasks.cancelling') : t(locale, 'tasks.cancel')}
                    variant="danger"
                    size="lg"
                    onPress={() => void cancel()}
                    loading={busy === 'cancel'}
                  />
                  <Button
                    title={t(locale, 'common.cancel')}
                    variant="ghost"
                    onPress={() => setConfirmAction(null)}
                    disabled={busy !== null}
                  />
                </View>
              ) : confirmAction === 'retry' ? (
                <View style={{ gap: theme.spacing(2) }}>
                  <Button
                    title={busy === 'retry' ? t(locale, 'tasks.retrying') : t(locale, 'tasks.retry')}
                    size="lg"
                    onPress={() => void retry()}
                    loading={busy === 'retry'}
                  />
                  <Button
                    title={t(locale, 'common.cancel')}
                    variant="ghost"
                    onPress={() => setConfirmAction(null)}
                    disabled={busy !== null}
                  />
                </View>
              ) : selected.state === 'submitted' ? (
                <Button
                  title={t(locale, 'tasks.cancel')}
                  variant="secondary"
                  onPress={() => undefined}
                  disabled
                />
              ) : !isTerminal(selected.state) ? (
                <Button
                  title={t(locale, 'tasks.cancel')}
                  variant="secondary"
                  icon="close-circle-outline"
                  onPress={() => setConfirmAction('cancel')}
                  disabled={busy !== null}
                />
              ) : selected.state === 'failed' || selected.state === 'cancelled' ? (
                <Button
                  title={t(locale, 'tasks.retry')}
                  icon="refresh-outline"
                  onPress={() => setConfirmAction('retry')}
                  disabled={busy !== null}
                />
              ) : null}
            </View>
          ) : undefined
        }
      >
        {selected !== null ? (
          <>
            {selected.state === 'submitted' ? (
              <Banner tone="info" body={t(locale, 'tasks.cancelUnavailable')} />
            ) : null}
            {confirmAction === 'cancel' ? (
              <Banner
                tone="warning"
                title={t(locale, 'tasks.cancelTitle')}
                body={t(locale, 'tasks.cancelBody')}
              />
            ) : null}
            {confirmAction === 'retry' ? (
              <Banner
                tone="warning"
                title={t(locale, 'tasks.retryTitle')}
                body={t(locale, 'tasks.retryBody')}
              />
            ) : null}
            {notice !== null ? (
              <Banner tone="success" body={notice} onDismiss={() => setNotice(null)} />
            ) : null}
            {error !== null ? (
              <Banner tone="danger" body={errorText(locale, error.code)} onDismiss={() => setError(null)} />
            ) : null}
            <TaskDetail
              task={selected}
              connectionState={(snapshot.connections[selected.networkId] ?? snapshot.connection).state}
            />
          </>
        ) : null}
      </ModalSheet>
    </Screen>
  );
}

function TaskDetail({
  task,
  connectionState,
}: {
  task: TaskRecord;
  connectionState: import('../core/types').ConnectionState;
}) {
  const { locale } = useApp();
  const theme = useTheme();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const terminal = isTerminal(task.state);
  const taskId = shortTaskId(task);
  const noResultCopy =
    task.state === 'failed' || task.state === 'cancelled'
      ? t(locale, 'tasks.noResultFailed')
      : t(locale, 'tasks.noResult');

  return (
    <View style={{ gap: theme.spacing(3) }}>
      <Row>
        <TaskStatePill locale={locale} state={task.state} />
        <AppText variant="caption" color={task.pendingSync ? theme.colors.warning : theme.colors.textMuted}>
          {taskStatusText(locale, task, connectionState)}
        </AppText>
      </Row>
      {taskId !== undefined ? (
        <AppText variant="caption" color={theme.colors.textMuted} mono>
          {t(locale, 'tasks.taskId')} {taskId}
        </AppText>
      ) : null}

      <View style={{ gap: 4 }}>
        <AppText variant="caption" color={theme.colors.textMuted}>
          {t(locale, 'tasks.intentLabel')}
        </AppText>
        <AppText variant="body" selectable>
          {task.intent}
        </AppText>
      </View>

      {task.errorCode !== undefined ? (
        <View style={{ gap: 4 }}>
          <AppText variant="caption" color={theme.colors.textMuted}>
            {t(locale, 'tasks.errorSummary')}
          </AppText>
          <AppText variant="body" color={theme.colors.danger}>
            {errorText(locale, task.errorCode)}
          </AppText>
        </View>
      ) : null}

      {task.summary !== undefined ? (
        <View style={{ gap: 4 }}>
          <AppText variant="caption" color={theme.colors.textMuted}>
            {t(locale, 'tasks.summary')}
          </AppText>
          <AppText variant="body" selectable>
            {task.summary}
          </AppText>
        </View>
      ) : null}

      <View style={{ gap: 4 }}>
        <AppText variant="caption" color={theme.colors.textMuted}>
          {t(locale, 'tasks.resultLabel')}
        </AppText>
        <AppText
          variant="body"
          selectable={task.result !== undefined}
          color={task.result === undefined ? theme.colors.textMuted : undefined}
        >
          {task.result ?? noResultCopy}
        </AppText>
      </View>

      {task.artifacts !== undefined && task.artifacts.length > 0 ? (
        <View style={{ gap: 6 }}>
          <AppText variant="caption" color={theme.colors.textMuted}>
            {t(locale, 'tasks.artifacts')}
          </AppText>
          {task.artifacts.map((artifact) => (
            <Row key={artifact.ref}>
              <Ionicons name="document-outline" size={16} color={theme.colors.textMuted} />
              <AppText variant="caption" style={{ flex: 1 }} numberOfLines={1}>
                {artifact.name}
              </AppText>
              <AppText variant="caption" color={theme.colors.textMuted}>
                {formatBytes(artifact.size)}
              </AppText>
            </Row>
          ))}
        </View>
      ) : null}

      <Divider />
      <Pressable
        onPress={() => setDetailsOpen((value) => !value)}
        accessibilityRole="button"
        accessibilityState={{ expanded: detailsOpen }}
        style={styles.foldRow}
      >
        <AppText variant="label" color={theme.colors.primary}>
          {t(locale, 'tasks.details')}
        </AppText>
        <Ionicons
          name={detailsOpen ? 'chevron-up' : 'chevron-down'}
          size={16}
          color={theme.colors.primary}
        />
      </Pressable>
      {detailsOpen ? (
        <View style={{ gap: 10 }}>
          {taskId !== undefined ? (
            <DetailLine label={t(locale, 'tasks.taskId')} value={taskId} mono />
          ) : null}
          {task.capability !== undefined ? (
            <DetailLine label={t(locale, 'tasks.capabilityTag')} value={task.capability} />
          ) : null}
          {task.deadline !== undefined ? (
            <DetailLine label={t(locale, 'tasks.deadline')} value={formatDeadline(task.deadline, locale)} />
          ) : null}
          {task.causedBy !== undefined ? (
            <DetailLine label={t(locale, 'tasks.source')} value={t(locale, 'tasks.retryAsNew')} />
          ) : null}
          <DetailLine label={t(locale, 'tasks.created')} value={formatDateTime(locale, task.createdAt)} />
          <DetailLine label={t(locale, 'tasks.updated')} value={formatDateTime(locale, task.updatedAt)} />
          {terminal && task.completedAt !== undefined ? (
            <DetailLine
              label={t(locale, 'tasks.completed')}
              value={formatDateTime(locale, task.completedAt)}
            />
          ) : null}
        </View>
      ) : null}
      <AppText variant="caption" color={theme.colors.textMuted}>
        {taskStateLabel(locale, task.state)}
      </AppText>
    </View>
  );
}

function DetailLine({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  const theme = useTheme();
  return (
    <Row style={{ gap: 12 }}>
      <AppText variant="caption" color={theme.colors.textMuted}>
        {label}
      </AppText>
      <AppText variant="caption" mono={mono} selectable style={{ flexShrink: 1, textAlign: 'right' }}>
        {value}
      </AppText>
    </Row>
  );
}

function DeadlinePicker({
  locale,
  day,
  time,
  onDayChange,
  onTimeChange,
}: {
  locale: 'en' | 'zh';
  day: number;
  time: (typeof TIME_OPTIONS)[number];
  onDayChange: (value: number) => void;
  onTimeChange: (value: (typeof TIME_OPTIONS)[number]) => void;
}) {
  const theme = useTheme();
  const today = new Date();
  const days = Array.from({ length: 14 }, (_, index) => {
    const date = new Date(today);
    date.setDate(today.getDate() + index);
    return date;
  });
  const dayLabel = (date: Date, index: number): string => {
    const name =
      index === 0
        ? t(locale, 'tasks.today')
        : index === 1
          ? t(locale, 'tasks.tomorrow')
          : new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', {
              weekday: 'short',
            }).format(date);
    const shortDate = new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', {
      month: 'numeric',
      day: 'numeric',
    }).format(date);
    return `${name} ${shortDate}`;
  };

  return (
    <View style={{ gap: 10 }}>
      <AppText variant="caption" color={theme.colors.textMuted}>
        {t(locale, 'tasks.chooseDate')}
      </AppText>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
        {days.map((date, index) => (
          <ChoiceChip
            key={date.toISOString()}
            label={dayLabel(date, index)}
            selected={index === day}
            onPress={() => onDayChange(index)}
          />
        ))}
      </ScrollView>
      <AppText variant="caption" color={theme.colors.textMuted}>
        {t(locale, 'tasks.chooseTime')}
      </AppText>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chipRow}>
        {TIME_OPTIONS.map((value) => (
          <ChoiceChip
            key={value}
            label={value}
            selected={value === time}
            onPress={() => onTimeChange(value)}
          />
        ))}
      </ScrollView>
    </View>
  );
}

function ChoiceChip({
  label,
  selected,
  onPress,
}: {
  label: string;
  selected: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="radio"
      accessibilityState={{ selected, checked: selected }}
      style={[
        styles.choice,
        {
          borderColor: selected ? theme.colors.primary : theme.colors.border,
          backgroundColor: selected ? `${theme.colors.primary}16` : theme.colors.surface,
          borderRadius: theme.radius.md,
        },
      ]}
    >
      <AppText variant="caption" color={selected ? theme.colors.primary : theme.colors.text}>
        {label}
      </AppText>
    </Pressable>
  );
}

function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

const styles = StyleSheet.create({
  rowText: { flex: 1, gap: 3 },
  foldRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 44,
  },
  chipRow: { gap: 8, paddingVertical: 2 },
  choice: { minHeight: 44, justifyContent: 'center', borderWidth: 1, paddingHorizontal: 12 },
});

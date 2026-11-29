import { Ionicons } from '@expo/vector-icons';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { AppError, asAppError } from '../core/errors';
import { formatDeadline, parseCustomDeadline, presetDeadline, type DeadlinePreset } from '../core/deadline';
import type { TaskRecord } from '../core/models';
import { isTerminal, sortTasksNewest } from '../core/taskState';
import { errorText, formatDateTime, formatRelativeTime, t } from '../i18n';
import { useApp } from '../state/RuntimeProvider';
import type { ScreenNavigation } from '../state/navigation';
import { useTheme } from '../theme';
import { announce } from '../components/announce';
import { AnnouncementBanner } from './AnnouncementBanner';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { Card, Divider, Row } from '../components/Card';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { Field } from '../components/Field';
import { ModalSheet } from '../components/ModalSheet';
import { Screen } from '../components/Screen';
import { Segmented } from '../components/Segmented';
import { TaskStatePill } from '../components/StatusPill';
import { AppText } from '../components/Text';

export function TasksScreen({ onOpenPairing }: ScreenNavigation) {
  const { runtime, snapshot, locale } = useApp();
  const theme = useTheme();
  const [intent, setIntent] = useState('');
  const [capability, setCapability] = useState('');
  const [priority, setPriority] = useState<'low' | 'normal' | 'high'>('normal');
  const [deadlinePreset, setDeadlinePreset] = useState<DeadlinePreset>('none');
  const [customDeadline, setCustomDeadline] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmRetry, setConfirmRetry] = useState(false);
  const selected = snapshot.tasks.find((task) => task.localId === selectedId) ?? null;
  const tasks = sortTasksNewest(snapshot.tasks);

  const submit = async () => {
    setError(null);
    setNotice(null);
    if (intent.trim().length === 0) {
      setError(new AppError('BAD_REQUEST', t(locale, 'tasks.intentRequired')));
      return;
    }
    let deadline = presetDeadline(deadlinePreset, Date.now());
    if (deadlinePreset === 'custom') {
      const parsed = parseCustomDeadline(customDeadline, Date.now());
      if (parsed === null) {
        setError(new AppError('BAD_REQUEST', t(locale, 'tasks.deadlineInvalid')));
        return;
      }
      deadline = parsed;
    }
    setBusy(true);
    try {
      await runtime.submitTask({
        intent: intent.trim(),
        ...(capability.trim() ? { capability: capability.trim() } : {}),
        priority,
        ...(deadline !== undefined ? { deadline } : {}),
      });
      setIntent('');
      setCapability('');
      setPriority('normal');
      setDeadlinePreset('none');
      setCustomDeadline('');
      const message =
        snapshot.connection.state === 'unreachable'
          ? t(locale, 'tasks.queued')
          : t(locale, 'tasks.submittedMessage');
      setNotice(message);
      announce(message);
    } catch (cause) {
      setError(asAppError(cause));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (selected === null) return;
    setConfirmCancel(false);
    setError(null);
    try {
      await runtime.cancelTask(selected.localId);
      announce(t(locale, 'taskState.cancelled'));
    } catch (cause) {
      setError(asAppError(cause));
    }
  };

  const retry = async () => {
    if (selected === null) return;
    setConfirmRetry(false);
    setError(null);
    try {
      const next = await runtime.retryTask(selected.localId);
      setSelectedId(next.localId);
      announce(t(locale, 'tasks.submittedMessage'));
    } catch (cause) {
      setError(asAppError(cause));
    }
  };

  return (
    <Screen title={t(locale, 'tasks.title')} subtitle={t(locale, 'tasks.subtitle')}>
      <AnnouncementBanner />
      {notice !== null ? <Banner tone="success" body={notice} onDismiss={() => setNotice(null)} /> : null}
      {error !== null ? (
        <Banner tone="danger" body={errorText(locale, error.code)} onDismiss={() => setError(null)} />
      ) : null}

      {snapshot.activeNetwork === undefined ? (
        <EmptyState
          icon="layers-outline"
          title={t(locale, 'home.pairFirst')}
          action={<Button title={t(locale, 'home.pairAction')} onPress={onOpenPairing} />}
        />
      ) : (
        <Card style={{ gap: theme.spacing(3) }}>
          <AppText variant="heading">{t(locale, 'tasks.newTitle')}</AppText>
          <Field
            label={t(locale, 'tasks.intent')}
            value={intent}
            onChangeText={setIntent}
            placeholder={t(locale, 'tasks.intentPlaceholder')}
            multiline
            accessibilityLabel={t(locale, 'tasks.intent')}
          />
          <Field
            label={t(locale, 'tasks.capability')}
            value={capability}
            onChangeText={setCapability}
            placeholder={t(locale, 'tasks.capabilityPlaceholder')}
            autoCapitalize="none"
            autoCorrect={false}
            hint={`${t(locale, 'common.optional')} · code, test, review…`}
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
              <Field
                value={customDeadline}
                onChangeText={setCustomDeadline}
                placeholder={t(locale, 'tasks.deadlinePlaceholder')}
                autoCapitalize="none"
                autoCorrect={false}
              />
            ) : null}
          </View>
          <Button
            title={t(locale, 'tasks.submit')}
            icon="send-outline"
            onPress={() => void submit()}
            loading={busy}
            disabled={intent.trim().length === 0}
          />
        </Card>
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
                    {task.pendingSync
                      ? t(locale, 'tasks.queued')
                      : formatRelativeTime(locale, task.updatedAt)}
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
        visible={selected !== null}
        title={t(locale, 'tasks.detailTitle')}
        onClose={() => setSelectedId(null)}
        footer={
          selected !== null ? (
            <View style={{ gap: theme.spacing(2) }}>
              {!isTerminal(selected.state) ? (
                <Button
                  title={t(locale, 'tasks.cancel')}
                  variant="secondary"
                  icon="close-circle-outline"
                  onPress={() => setConfirmCancel(true)}
                />
              ) : null}
              {selected.state === 'failed' || selected.state === 'cancelled' ? (
                <Button
                  title={t(locale, 'tasks.retry')}
                  icon="refresh-outline"
                  onPress={() => setConfirmRetry(true)}
                />
              ) : null}
            </View>
          ) : undefined
        }
      >
        {selected !== null ? <TaskDetail task={selected} /> : null}
      </ModalSheet>

      <ConfirmDialog
        visible={confirmCancel}
        title={t(locale, 'tasks.cancelTitle')}
        body={t(locale, 'tasks.cancelBody')}
        confirmLabel={t(locale, 'tasks.cancel')}
        cancelLabel={t(locale, 'common.close')}
        destructive
        onConfirm={() => void cancel()}
        onCancel={() => setConfirmCancel(false)}
      />
      <ConfirmDialog
        visible={confirmRetry}
        title={t(locale, 'tasks.retryTitle')}
        body={t(locale, 'tasks.retryBody')}
        confirmLabel={t(locale, 'tasks.retry')}
        cancelLabel={t(locale, 'common.close')}
        onConfirm={() => void retry()}
        onCancel={() => setConfirmRetry(false)}
      />
    </Screen>
  );
}

function TaskDetail({ task }: { task: TaskRecord }) {
  const { locale } = useApp();
  const theme = useTheme();
  return (
    <View style={{ gap: theme.spacing(3) }}>
      <Row>
        <TaskStatePill locale={locale} state={task.state} />
        {task.pendingSync ? (
          <AppText variant="caption" color={theme.colors.warning}>
            {t(locale, 'tasks.queued')}
          </AppText>
        ) : null}
      </Row>
      <View style={{ gap: 4 }}>
        <AppText variant="caption" color={theme.colors.textMuted}>
          {t(locale, 'tasks.intentLabel')}
        </AppText>
        <AppText variant="body" selectable>
          {task.intent}
        </AppText>
      </View>
      {task.capability !== undefined ? (
        <View style={{ gap: 2 }}>
          <AppText variant="caption" color={theme.colors.textMuted}>
            {t(locale, 'tasks.capabilityTag')}
          </AppText>
          <AppText variant="body" mono>
            {task.capability}
          </AppText>
        </View>
      ) : null}
      {task.deadline !== undefined ? (
        <AppText variant="caption" color={theme.colors.textMuted}>
          {t(locale, 'tasks.deadlineAt', { time: formatDeadline(task.deadline, locale) })}
        </AppText>
      ) : null}
      {task.causedBy !== undefined ? (
        <AppText variant="caption" color={theme.colors.textMuted}>
          {t(locale, 'tasks.retryOf')}
        </AppText>
      ) : null}
      <Divider />
      <Row>
        <View style={{ gap: 2 }}>
          <AppText variant="caption" color={theme.colors.textMuted}>
            {t(locale, 'tasks.created')}
          </AppText>
          <AppText variant="caption">{formatDateTime(locale, task.createdAt)}</AppText>
        </View>
        <View style={{ gap: 2, alignItems: 'flex-end' }}>
          <AppText variant="caption" color={theme.colors.textMuted}>
            {t(locale, 'tasks.updated')}
          </AppText>
          <AppText variant="caption">{formatDateTime(locale, task.updatedAt)}</AppText>
        </View>
      </Row>
      <Divider />
      <View style={{ gap: 4 }}>
        <AppText variant="caption" color={theme.colors.textMuted}>
          {t(locale, 'tasks.resultLabel')}
        </AppText>
        <AppText variant="body" selectable color={task.result === undefined ? theme.colors.textMuted : undefined}>
          {task.result ?? t(locale, 'tasks.noResult')}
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
    </View>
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
});

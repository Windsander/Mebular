import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, View } from 'react-native';

import { activeTasks, recentResults } from '../core/taskState';
import { formatRelativeTime, t } from '../i18n';
import { useApp } from '../state/RuntimeProvider';
import type { ScreenNavigation } from '../state/navigation';
import { useTheme } from '../theme';
import { AnnouncementBanner } from './AnnouncementBanner';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { Card, Row } from '../components/Card';
import { EmptyState } from '../components/EmptyState';
import { Screen } from '../components/Screen';
import { AccessStatePill, TaskStatePill } from '../components/StatusPill';
import { NetworkBar } from '../components/NetworkBar';
import { AppText } from '../components/Text';

export function HomeScreen({ onNavigate, onOpenPairing, onOpenNetworks }: ScreenNavigation) {
  const { runtime, snapshot, locale } = useApp();
  const theme = useTheme();
  const pending = snapshot.access.filter(
    (record) =>
      record.decision === 'approve' &&
      (record.state === 'submitted' || record.state === 'approving'),
  );
  const running = activeTasks(snapshot.tasks);
  const results = recentResults(snapshot.tasks, 3);
  const connection = snapshot.connection;

  if (snapshot.activeNetwork === undefined) {
    return (
      <Screen title={t(locale, 'home.title')} subtitle={t(locale, 'home.subtitle')}>
        <AnnouncementBanner />
        <EmptyState
          icon="globe-outline"
          title={t(locale, 'home.pairFirst')}
          body={t(locale, 'networks.emptyBody')}
          action={<Button title={t(locale, 'home.pairAction')} icon="qr-code-outline" onPress={onOpenPairing} />}
        />
      </Screen>
    );
  }

  return (
    <Screen
      title={t(locale, 'home.title')}
      subtitle={t(locale, 'home.subtitle')}
      headerExtra={
        snapshot.activeNetwork !== undefined ? (
          <NetworkBar
            locale={locale}
            network={snapshot.activeNetwork}
            connection={snapshot.connection}
            networkCount={snapshot.networks.length}
            onPress={onOpenNetworks}
          />
        ) : undefined
      }
    >
      <AnnouncementBanner />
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
        <Banner tone="danger" title={t(locale, 'connection.updateRequired')} body={t(locale, 'connection.updateBody')} />
      ) : null}

      <Section
        title={t(locale, 'home.pendingTitle')}
        action={pending.length > 0 ? t(locale, 'home.seeAll') : undefined}
        onAction={() => onNavigate('access')}
      >
        {pending.length === 0 ? (
          <Card>
            <AppText variant="body" color={theme.colors.textMuted}>
              {t(locale, 'home.pendingEmpty')}
            </AppText>
          </Card>
        ) : (
          <View style={{ gap: theme.spacing(2) }}>
            {pending.slice(0, 3).map((record) => (
              <Card key={record.requestId} onPress={() => onNavigate('access')}>
                <Row>
                  <View style={styles.rowText}>
                    <AppText variant="heading" numberOfLines={1}>
                      {record.requesterName}
                    </AppText>
                    <AppText variant="caption" color={theme.colors.textMuted}>
                      {t(locale, 'access.requestedAt')} {formatRelativeTime(locale, record.createdAt)}
                    </AppText>
                  </View>
                  <AccessStatePill locale={locale} state={record.state} />
                </Row>
              </Card>
            ))}
          </View>
        )}
      </Section>

      <Section
        title={t(locale, 'home.activeTitle')}
        action={running.length > 0 ? t(locale, 'home.seeAll') : undefined}
        onAction={() => onNavigate('tasks')}
      >
        {running.length === 0 ? (
          <Card>
            <AppText variant="body" color={theme.colors.textMuted}>
              {t(locale, 'home.activeEmpty')}
            </AppText>
          </Card>
        ) : (
          <View style={{ gap: theme.spacing(2) }}>
            {running.slice(0, 3).map((task) => (
              <Card key={task.localId} onPress={() => onNavigate('tasks')}>
                <Row>
                  <View style={styles.rowText}>
                    <AppText variant="body" numberOfLines={2}>
                      {task.intent}
                    </AppText>
                    <AppText variant="caption" color={theme.colors.textMuted}>
                      {task.pendingSync ? t(locale, 'tasks.queued') : formatRelativeTime(locale, task.updatedAt)}
                    </AppText>
                  </View>
                  <TaskStatePill locale={locale} state={task.state} />
                </Row>
              </Card>
            ))}
          </View>
        )}
      </Section>

      <Section
        title={t(locale, 'home.recentTitle')}
        action={results.length > 0 ? t(locale, 'home.seeAll') : undefined}
        onAction={() => onNavigate('tasks')}
      >
        {results.length === 0 ? (
          <Card>
            <AppText variant="body" color={theme.colors.textMuted}>
              {t(locale, 'home.recentEmpty')}
            </AppText>
          </Card>
        ) : (
          <View style={{ gap: theme.spacing(2) }}>
            {results.map((task) => (
              <Card key={task.localId} onPress={() => onNavigate('tasks')}>
                <Row>
                  <View style={styles.rowText}>
                    <AppText variant="body" numberOfLines={2}>
                      {task.intent}
                    </AppText>
                    <AppText variant="caption" color={theme.colors.textMuted}>
                      {formatRelativeTime(locale, task.completedAt ?? task.updatedAt)}
                    </AppText>
                  </View>
                  <TaskStatePill locale={locale} state={task.state} />
                </Row>
              </Card>
            ))}
          </View>
        )}
      </Section>

      <View style={[styles.footnote, { borderColor: theme.colors.border }]}>
        <Ionicons name="shield-checkmark-outline" size={16} color={theme.colors.textMuted} />
        <AppText variant="caption" color={theme.colors.textMuted} style={styles.footnoteText}>
          {t(locale, 'settings.aboutBody')}
        </AppText>
      </View>
    </Screen>
  );
}

function Section({
  title,
  action,
  onAction,
  children,
}: {
  title: string;
  action?: string;
  onAction?: () => void;
  children: React.ReactNode;
}) {
  const theme = useTheme();
  return (
    <View style={{ gap: theme.spacing(2) }}>
      <Row>
        <AppText variant="heading">{title}</AppText>
        {action !== undefined && onAction !== undefined ? (
          <Button title={action} variant="ghost" onPress={onAction} />
        ) : null}
      </Row>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  rowText: { flex: 1, gap: 3 },
  footnote: { flexDirection: 'row', gap: 8, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 12, marginTop: 4 },
  footnoteText: { flex: 1 },
});

import { Ionicons } from '@expo/vector-icons';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { AppError, asAppError } from '../core/errors';
import type { NetworkView } from '../core/models';
import { errorText, formatDateTime, formatExpiry, formatRelativeTime, t } from '../i18n';
import { useApp } from '../state/RuntimeProvider';
import type { ScreenNavigation } from '../state/navigation';
import { hasTransportFactory } from '../services/transport';
import { useTheme } from '../theme';
import { announce } from '../components/announce';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { Card, Divider, Row } from '../components/Card';
import { EmptyState } from '../components/EmptyState';
import { ModalSheet } from '../components/ModalSheet';
import { Screen } from '../components/Screen';
import { ConnectionPill } from '../components/StatusPill';
import { AppText } from '../components/Text';
import { Fingerprint } from '../components/Fingerprint';

export function NetworksScreen({ onOpenPairing }: ScreenNavigation) {
  const { runtime, snapshot, locale } = useApp();
  const theme = useTheme();
  const [error, setError] = useState<AppError | null>(null);
  const [switching, setSwitching] = useState<string | null>(null);
  const [details, setDetails] = useState<NetworkView | null>(null);
  const transportInstalled = hasTransportFactory();

  const select = async (network: NetworkView) => {
    setSwitching(network.id);
    setError(null);
    try {
      await runtime.selectNetwork(network.id);
      announce(t(locale, 'networks.active'));
    } catch (cause) {
      setError(asAppError(cause));
    } finally {
      setSwitching(null);
    }
  };

  return (
    <Screen title={t(locale, 'networks.title')}>
      {!transportInstalled ? <Banner tone="warning" body={t(locale, 'networks.transportOffline')} /> : null}
      {snapshot.hardwareError !== undefined ? (
        <Banner tone="danger" body={t(locale, 'networks.securityUnavailable')} />
      ) : null}
      {error !== null ? (
        <Banner tone="danger" body={errorText(locale, error.code)} onDismiss={() => setError(null)} />
      ) : null}

      {snapshot.networks.length === 0 ? (
        <EmptyState
          icon="globe-outline"
          title={t(locale, 'networks.emptyTitle')}
          body={t(locale, 'networks.emptyBody')}
          action={
            <Button
              title={t(locale, 'networks.scanPairing')}
              icon="qr-code-outline"
              onPress={onOpenPairing}
            />
          }
        />
      ) : (
        <View style={{ gap: theme.spacing(3) }}>
          {snapshot.networks.map((network) => {
            const active = network.id === snapshot.activeNetworkId;
            return (
              <NetworkCard
                key={network.id}
                network={network}
                active={active}
                connection={snapshot.connections[network.id] ?? { state: 'unreachable', compatibility: 'unknown' }}
                switching={switching === network.id}
                onSelect={() => void select(network)}
                onDetails={() => setDetails(network)}
              />
            );
          })}
          <Button
            title={t(locale, 'networks.pairAnother')}
            variant="secondary"
            icon="add"
            onPress={onOpenPairing}
          />
        </View>
      )}

      <ModalSheet
        visible={details !== null}
        title={t(locale, 'networks.details')}
        onClose={() => setDetails(null)}
      >
        {details !== null ? (
          <>
            <AppText variant="title">{details.name}</AppText>
            <View style={{ gap: 4 }}>
              <AppText variant="label" color={theme.colors.textMuted}>
                {t(locale, 'networks.fingerprint')}
              </AppText>
              <Fingerprint value={details.fingerprint} size="caption" />
            </View>
            <Divider />
            <Row>
              <View style={{ gap: 2 }}>
                <AppText variant="caption" color={theme.colors.textMuted}>
                  {t(locale, 'networks.pairedAt')}
                </AppText>
                <AppText variant="body">{formatDateTime(locale, details.pairedAt)}</AppText>
              </View>
              <View style={{ gap: 2, alignItems: 'flex-end' }}>
                <AppText variant="caption" color={theme.colors.textMuted}>
                  {t(locale, 'networks.grantExpires')}
                </AppText>
                <AppText variant="body">{formatExpiry(locale, details.grant.expiresAt)}</AppText>
              </View>
            </Row>
            <View style={styles.scopes}>
              {details.grant.scope.map((scope) => (
                <View key={scope} style={[styles.scope, { backgroundColor: theme.colors.surfaceAlt }]}>
                  <AppText variant="caption" color={theme.colors.textMuted}>
                    {t(locale, `scopes.${scope}` as 'scopes.access.approve')}
                  </AppText>
                </View>
              ))}
            </View>
          </>
        ) : null}
      </ModalSheet>
    </Screen>
  );
}

function NetworkCard({
  network,
  active,
  connection,
  switching,
  onSelect,
  onDetails,
}: {
  network: NetworkView;
  active: boolean;
  connection: import('../core/types').ConnectionSnapshot;
  switching: boolean;
  onSelect: () => void;
  onDetails: () => void;
}) {
  const { locale } = useApp();
  const theme = useTheme();
  return (
    <Card
      onPress={onSelect}
      accessibilityLabel={t(locale, 'a11y.networkCard', {
        name: network.name,
        state: t(locale, `connection.${connection.state}` as 'connection.healthy'),
      })}
      style={{
        borderColor: active ? theme.colors.primary : theme.colors.border,
        borderWidth: 2,
        gap: theme.spacing(3),
      }}
    >
      <Row>
        <View style={styles.titleBlock}>
          <AppText variant="heading" numberOfLines={2}>
            {network.name}
          </AppText>
          <AppText variant="caption" color={theme.colors.textMuted}>
            {t(locale, 'networks.lastSync')} {formatRelativeTime(locale, network.lastSyncAt)}
          </AppText>
        </View>
        <View style={styles.pills}>
          <ConnectionPill locale={locale} connection={connection} />
          {active ? (
            <View style={[styles.activeBadge, { backgroundColor: `${theme.colors.primary}20` }]}>
              <Ionicons name="checkmark-circle" size={15} color={theme.colors.primary} />
              <AppText variant="caption" color={theme.colors.primary}>
                {t(locale, 'networks.active')}
              </AppText>
            </View>
          ) : switching ? (
            <AppText variant="caption" color={theme.colors.textMuted}>
              {t(locale, 'common.loading')}
            </AppText>
          ) : null}
        </View>
      </Row>
      <Button
        title={t(locale, 'networks.details')}
        variant="ghost"
        onPress={onDetails}
        style={styles.detailsAction}
      />
    </Card>
  );
}

const styles = StyleSheet.create({
  titleBlock: { flex: 1, gap: 2 },
  pills: { alignItems: 'flex-end', gap: 4 },
  activeBadge: { flexDirection: 'row', alignItems: 'center', gap: 3, borderRadius: 999, paddingHorizontal: 7, paddingVertical: 2 },
  detailsAction: { alignSelf: 'flex-start', minHeight: 44 },
  scopes: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  scope: { borderRadius: 7, paddingHorizontal: 8, paddingVertical: 3 },
});

import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { useEffect, useMemo, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import type { SecurityTier } from '@mebular/mobile-protocol';

import { AppError, asAppError } from '../core/errors';
import type { AccessRecord, NetworkView } from '../core/models';
import type { AccessRequestView } from '../core/links';
import { formatExpiry, formatRelativeTime, errorText, t } from '../i18n';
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
import { Fingerprint } from '../components/Fingerprint';
import { ModalSheet } from '../components/ModalSheet';
import { QrScanner } from '../components/QrScanner';
import { Screen } from '../components/Screen';
import { Segmented } from '../components/Segmented';
import { AccessStatePill } from '../components/StatusPill';
import { AppText } from '../components/Text';

const TIER_OPTIONS: Array<{ value: SecurityTier; label: string }> = [
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
];

export function AccessScreen({ onOpenPairing }: ScreenNavigation) {
  const { runtime, snapshot, locale } = useApp();
  const theme = useTheme();
  const [scannerVisible, setScannerVisible] = useState(false);
  const [paste, setPaste] = useState('');
  const [review, setReview] = useState<AccessRequestView | null>(null);
  const [tier, setTier] = useState<SecurityTier>('low');
  const [namespace, setNamespace] = useState('default');
  const [totp, setTotp] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [denyVisible, setDenyVisible] = useState(false);
  const [, setTick] = useState(0);

  const activeNetwork = snapshot.activeNetwork;
  const targetNetwork = useMemo<NetworkView | undefined>(() => {
    if (review?.networkHint?.id !== undefined && review.networkHint.id !== '') {
      return snapshot.networks.find((network) => network.id === review.networkHint?.id);
    }
    return activeNetwork;
  }, [review, activeNetwork, snapshot.networks]);

  const maxTier = targetNetwork?.grant.maxSecurityTier ?? 'low';
  const canApprove = targetNetwork?.grant.scope.includes('access.approve') === true;
  const hintUnpaired =
    review?.networkHint?.id !== undefined &&
    review.networkHint.id !== '' &&
    targetNetwork === undefined;
  const expired = review !== null && review.expiresAt <= Date.now();

  useEffect(() => {
    if (review === null) return;
    const timer = setInterval(() => setTick((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [review]);

  const targetNetworkId = targetNetwork?.id;
  const targetTier = targetNetwork?.grant.maxSecurityTier;
  useEffect(() => {
    if (review === null) return;
    const max = targetTier ?? 'low';
    setTier(max === 'high' ? 'medium' : max);
    setNamespace('default');
    setTotp('');
    setError(null);
    setNotice(null);
  }, [review?.requestId, targetNetworkId, targetTier]);

  const handleLink = async (value: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (value.trim().startsWith('mebular://pair')) {
        throw new AppError('INVALID_LINK', 'Pairing link');
      }
      const next = await runtime.reviewAccessLink(value.trim());
      setReview(next);
      setScannerVisible(false);
    } catch (cause) {
      setError(asAppError(cause));
    } finally {
      setBusy(false);
    }
  };

  const pasteFromClipboard = async () => {
    const value = await Clipboard.getStringAsync();
    if (value.length > 0) {
      setPaste(value);
      await handleLink(value);
    }
  };

  const approve = async () => {
    if (review === null || targetNetwork === undefined) return;
    if (namespace.trim().length === 0) {
      setError(new AppError('BAD_REQUEST', t(locale, 'access.namespaceRequired')));
      return;
    }
    if (tier === 'high' && totp.trim().length === 0) {
      setError(new AppError('TOTP_REQUIRED', t(locale, 'access.totpRequired')));
      return;
    }
    if (expired) {
      setError(new AppError('ACCESS_EXPIRED', t(locale, 'access.reviewExpired')));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await runtime.approveAccess(
        review,
        tier,
        namespace.trim(),
        tier === 'high' ? totp.trim() : undefined,
        t(locale, 'access.authReason'),
      );
      setReview(null);
      const message =
        snapshot.connection.state === 'unreachable'
          ? t(locale, 'access.queued')
          : t(locale, 'access.approvedMessage');
      setNotice(message);
      announce(message);
    } catch (cause) {
      setError(asAppError(cause));
    } finally {
      setBusy(false);
    }
  };

  const deny = async () => {
    if (review === null) return;
    setDenyVisible(false);
    setBusy(true);
    setError(null);
    try {
      await runtime.denyAccess(review, namespace.trim() || 'default');
      setReview(null);
      setNotice(t(locale, 'access.deniedMessage'));
    } catch (cause) {
      setError(asAppError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen
      title={t(locale, 'access.title')}
      subtitle={t(locale, 'access.subtitle')}
      right={
        <Button
          title={t(locale, 'common.scan')}
          icon="scan-outline"
          variant="secondary"
          onPress={() => setScannerVisible(true)}
          style={styles.headerAction}
        />
      }
    >
      <AnnouncementBanner />
      {notice !== null ? (
        <Banner tone="success" body={notice} onDismiss={() => setNotice(null)} />
      ) : null}
      {error !== null ? (
        <Banner tone="danger" body={errorText(locale, error.code)} onDismiss={() => setError(null)} />
      ) : null}
      {snapshot.activeNetwork === undefined ? (
        <EmptyState
          icon="shield-checkmark-outline"
          title={t(locale, 'home.pairFirst')}
          body={t(locale, 'networks.emptyBody')}
          action={<Button title={t(locale, 'home.pairAction')} onPress={onOpenPairing} />}
        />
      ) : null}

      {snapshot.activeNetwork !== undefined ? (
        <Card style={{ gap: theme.spacing(3) }}>
          <Row>
            <View style={styles.cardTitle}>
              <AppText variant="heading">{t(locale, 'access.emptyTitle')}</AppText>
              <AppText variant="caption" color={theme.colors.textMuted}>
                {t(locale, 'access.emptyBody')}
              </AppText>
            </View>
            <Ionicons name="qr-code-outline" size={28} color={theme.colors.primary} />
          </Row>
          <View style={{ flexDirection: 'row', gap: theme.spacing(2) }}>
            <Button
              title={t(locale, 'access.scanAccess')}
              onPress={() => setScannerVisible(true)}
              style={{ flex: 1 }}
            />
            <Button
              title={t(locale, 'common.paste')}
              variant="secondary"
              onPress={() => void pasteFromClipboard()}
              style={{ flex: 1 }}
            />
          </View>
        </Card>
      ) : null}

      <View style={{ gap: theme.spacing(2) }}>
        <AppText variant="heading">{t(locale, 'access.statusTitle')}</AppText>
        {snapshot.access.length === 0 ? (
          <Card>
            <AppText variant="body" color={theme.colors.textMuted}>
              {t(locale, 'access.statusEmpty')}
            </AppText>
          </Card>
        ) : (
          snapshot.access.map((record) => <AccessRow key={record.requestId} record={record} />)
        )}
      </View>

      <ModalSheet
        visible={scannerVisible}
        title={t(locale, 'access.scanTitle')}
        onClose={() => setScannerVisible(false)}
      >
        {scannerVisible ? (
          <QrScanner
            active={scannerVisible}
            locale={locale}
            hint={t(locale, 'access.scanHint')}
            onScanned={(value) => void handleLink(value)}
          />
        ) : null}
        {error !== null ? (
          <Banner tone="danger" body={errorText(locale, error.code)} onDismiss={() => setError(null)} />
        ) : null}
        <View style={{ gap: theme.spacing(2) }}>
          <AppText variant="heading">{t(locale, 'access.pasteTitle')}</AppText>
          <Field
            value={paste}
            onChangeText={setPaste}
            placeholder={t(locale, 'common.pastePlaceholder')}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel={t(locale, 'common.paste')}
          />
          <Button
            title={t(locale, 'common.next')}
            onPress={() => void handleLink(paste)}
            disabled={paste.trim().length === 0}
            loading={busy}
          />
        </View>
      </ModalSheet>

      <ModalSheet
        visible={review !== null}
        title={t(locale, 'access.reviewTitle')}
        onClose={() => setReview(null)}
        footer={
          review !== null ? (
            <View style={{ gap: theme.spacing(2) }}>
              <Button
                title={t(locale, 'access.approve')}
                icon="shield-checkmark-outline"
                onPress={() => void approve()}
                loading={busy}
                disabled={hintUnpaired || !canApprove || expired || (tier === 'high' && !snapshot.totpConfigured)}
                accessibilityLabel={t(locale, 'a11y.approveButton', { name: review.requesterName })}
              />
              <Button
                title={t(locale, 'access.deny')}
                variant="secondary"
                onPress={() => setDenyVisible(true)}
                disabled={busy || expired || !canApprove || hintUnpaired}
                accessibilityLabel={t(locale, 'a11y.denyButton', { name: review.requesterName })}
              />
            </View>
          ) : undefined
        }
      >
        {review !== null ? (
          <>
            {hintUnpaired ? <Banner tone="danger" body={t(locale, 'access.networkUnknown')} /> : null}
            {canApprove === false && targetNetwork !== undefined ? (
              <Banner tone="warning" body={t(locale, 'access.noGrant')} />
            ) : null}
            {expired ? <Banner tone="warning" body={t(locale, 'access.reviewExpired')} /> : null}
            <Banner tone="info" body={t(locale, 'access.nameMismatch')} />
            <View style={{ gap: theme.spacing(3) }}>
              <View style={{ gap: 2 }}>
                <AppText variant="caption" color={theme.colors.textMuted}>
                  {t(locale, 'access.requester')}
                </AppText>
                <AppText variant="title">{review.requesterName}</AppText>
              </View>
              <View style={{ gap: 4 }}>
                <AppText variant="caption" color={theme.colors.textMuted}>
                  {t(locale, 'access.fingerprint')}
                </AppText>
                <Fingerprint value={review.fingerprint} />
              </View>
              <Row>
                <View style={{ gap: 2 }}>
                  <AppText variant="caption" color={theme.colors.textMuted}>
                    {t(locale, 'common.network')}
                  </AppText>
                  <AppText variant="body">{targetNetwork?.name ?? review.networkHint?.name ?? t(locale, 'common.unknown')}</AppText>
                </View>
                <View style={{ gap: 2, alignItems: 'flex-end' }}>
                  <AppText variant="caption" color={theme.colors.textMuted}>
                    {t(locale, 'access.expires')}
                  </AppText>
                  <AppText variant="body">{formatExpiry(locale, review.expiresAt)}</AppText>
                </View>
              </Row>
            </View>
            <Divider />
            <View style={{ gap: 6 }}>
              <AppText variant="label">{t(locale, 'access.level')}</AppText>
              <Segmented
                options={TIER_OPTIONS.map((option) => {
                  const allowedByGrant = tierAllowed(option.value, maxTier);
                  const totpBlocked = option.value === 'high' && !snapshot.totpConfigured;
                  return {
                    value: option.value,
                    label: t(locale, `tier.${option.value}` as 'tier.low'),
                    disabled: !allowedByGrant || totpBlocked,
                  };
                })}
                value={tier}
                onChange={setTier}
                accessibilityLabel={t(locale, 'access.level')}
              />
              <AppText variant="caption" color={theme.colors.textMuted}>
                {t(locale, `access.level${capitalize(tier)}` as 'access.levelLow')}
              </AppText>
              <AppText variant="caption" color={theme.colors.textMuted}>
                {t(locale, 'access.levelHint')}
              </AppText>
              {tier === 'high' && !snapshot.totpConfigured ? (
                <AppText variant="caption" color={theme.colors.warning}>
                  {t(locale, 'access.totpMissing')}
                </AppText>
              ) : null}
            </View>
            {tier === 'high' ? (
              <View style={{ gap: 4 }}>
                <AppText variant="label">{t(locale, 'access.totpTitle')}</AppText>
                <Field
                  value={totp}
                  onChangeText={setTotp}
                  keyboardType="number-pad"
                  maxLength={6}
                  placeholder={t(locale, 'access.totpPlaceholder')}
                  accessibilityLabel={t(locale, 'access.totpTitle')}
                  hint={t(locale, 'access.totpHint')}
                />
              </View>
            ) : null}
            <Field
              label={t(locale, 'access.namespace')}
              value={namespace}
              onChangeText={setNamespace}
              autoCapitalize="none"
              autoCorrect={false}
              hint={t(locale, 'access.namespaceHint')}
            />
            {error !== null ? <Banner tone="danger" body={errorText(locale, error.code)} /> : null}
          </>
        ) : null}
      </ModalSheet>

      <ConfirmDialog
        visible={denyVisible}
        title={t(locale, 'common.deny')}
        body={t(locale, 'access.deniedMessage')}
        confirmLabel={t(locale, 'common.deny')}
        cancelLabel={t(locale, 'common.cancel')}
        destructive
        onConfirm={() => void deny()}
        onCancel={() => setDenyVisible(false)}
      />
    </Screen>
  );
}

function AccessRow({ record }: { record: AccessRecord }) {
  const { locale } = useApp();
  const theme = useTheme();
  return (
    <Card style={{ gap: 8 }}>
      <Row>
        <View style={{ flex: 1, gap: 2 }}>
          <AppText variant="body" numberOfLines={1}>
            {record.requesterName}
          </AppText>
          <AppText variant="caption" color={theme.colors.textMuted}>
            {t(locale, `tier.${record.tier}` as 'tier.low')} · {formatRelativeTime(locale, record.updatedAt)}
            {record.pendingSync ? ` · ${t(locale, 'access.queued')}` : ''}
          </AppText>
        </View>
        <AccessStatePill locale={locale} state={record.state} />
      </Row>
      <Fingerprint value={record.fingerprint} size="caption" color={theme.colors.textMuted} />
    </Card>
  );
}

function tierAllowed(value: SecurityTier, max: SecurityTier): boolean {
  const rank = { low: 1, medium: 2, high: 3 } as const;
  return rank[value] <= rank[max];
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

const styles = StyleSheet.create({
  headerAction: { alignSelf: 'flex-start' },
  cardTitle: { flex: 1, gap: 3 },
});

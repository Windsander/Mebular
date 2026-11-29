import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import type { SecurityTier } from '@mebular/mobile-protocol';

import { AppError, asAppError } from '../core/errors';
import { accessRequestView, isPairingLink } from '../core/links';
import { accessNeedsNewCode } from '../core/labels';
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
import { EmptyState } from '../components/EmptyState';
import { Field } from '../components/Field';
import { ModalSheet } from '../components/ModalSheet';
import { NetworkChip } from '../components/NetworkChip';
import { QrScanner } from '../components/QrScanner';
import { SafetyCode } from '../components/SafetyCode';
import { Screen } from '../components/Screen';
import { Segmented } from '../components/Segmented';
import { AccessStatePill } from '../components/StatusPill';
import { AppText } from '../components/Text';

type Busy = 'scan' | 'approve' | 'deny' | null;
type Stage = 'scan' | 'review';

const TIER_OPTIONS: readonly SecurityTier[] = ['low', 'medium', 'high'];

export function AccessScreen({
  onOpenPairing,
  onOpenNetworkPicker,
  scanRequest,
  onScanRequestHandled,
}: ScreenNavigation & {
  scanRequest?: number;
  onScanRequestHandled?: () => void;
}) {
  const { runtime, snapshot, locale } = useApp();
  const theme = useTheme();
  const [sheetVisible, setSheetVisible] = useState(false);
  const [stage, setStage] = useState<Stage>('scan');
  const [pasteOpen, setPasteOpen] = useState(false);
  const [paste, setPaste] = useState('');
  const [review, setReview] = useState<AccessRequestView | null>(null);
  const [tier, setTier] = useState<SecurityTier>('medium');
  const [totp, setTotp] = useState('');
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [denyConfirming, setDenyConfirming] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [codeOpen, setCodeOpen] = useState(false);
  const [tierDenied, setTierDenied] = useState(false);
  const [preferredHigh, setPreferredHigh] = useState(false);
  const [scanKey, setScanKey] = useState(0);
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
  const targetConnection =
    targetNetwork === undefined
      ? snapshot.connection
      : snapshot.connections[targetNetwork.id] ?? snapshot.connection;
  const offline = targetConnection.state === 'unreachable';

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
    setTier(preferredHigh && max === 'high' ? 'high' : max === 'high' ? 'medium' : max);
    setPreferredHigh(false);
    setTotp('');
    setError(null);
    setDenyConfirming(false);
    setAdvancedOpen(false);
    setCodeOpen(false);
    setTierDenied(false);
  }, [review?.requestId, targetNetworkId, targetTier]);

  const openSheet = (withPaste: boolean) => {
    setStage('scan');
    setReview(null);
    setPasteOpen(withPaste);
    setPaste('');
    setError(null);
    setNotice(null);
    setDenyConfirming(false);
    setScanKey((value) => value + 1);
    setSheetVisible(true);
  };

  useEffect(() => {
    if (scanRequest === undefined || scanRequest <= 0) return;
    openSheet(false);
    onScanRequestHandled?.();
    // The request counter is the trigger; openSheet resets its own state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanRequest]);

  const closeSheet = () => {
    if (busy !== null) return;
    setSheetVisible(false);
    setReview(null);
    setStage('scan');
    setBusy(null);
    setError(null);
    setDenyConfirming(false);
  };

  const handleLink = async (value: string) => {
    if (value.trim().length === 0) return;
    setBusy('scan');
    setError(null);
    setNotice(null);
    try {
      if (isPairingLink(value)) {
        throw new AppError('PAIRING_LINK', 'Pairing link');
      }
      const next = await runtime.reviewAccessLink(value.trim());
      setReview(next);
      setStage('review');
      setPaste('');
    } catch (cause) {
      setError(asAppError(cause));
      setStage('scan');
      setScanKey((current) => current + 1);
    } finally {
      setBusy(null);
    }
  };

  const pasteFromClipboard = async () => {
    const value = await Clipboard.getStringAsync();
    if (value.length > 0) {
      setPaste(value);
      setPasteOpen(true);
      await handleLink(value);
    }
  };

  const approve = async () => {
    if (review === null || targetNetwork === undefined) return;
    if (expired) {
      setError(new AppError('ACCESS_EXPIRED', t(locale, 'access.reviewExpired')));
      return;
    }
    if (offline) {
      setError(new AppError('APPROVAL_OFFLINE', t(locale, 'access.offlineApproval')));
      return;
    }
    if (tier === 'high' && totp.trim().length === 0) {
      setError(new AppError('TOTP_REQUIRED', t(locale, 'access.totpRequired')));
      return;
    }
    setBusy('approve');
    setError(null);
    setTierDenied(false);
    try {
      const record = await runtime.approveAccess(
        review,
        tier,
        'default',
        tier === 'high' ? totp.trim() : undefined,
        t(locale, 'access.authReason'),
      );
      runtime.dismissError();
      setSheetVisible(false);
      setReview(null);
      const live = runtime.snapshot();
      const liveConnection = live.connections[targetNetwork.id] ?? live.connection;
      const message =
        record.pendingSync && liveConnection.state === 'unreachable'
          ? t(locale, 'access.queued')
          : t(locale, 'access.approvedMessage');
      setNotice(message);
      announce(message);
    } catch (cause) {
      const appError = asAppError(cause);
      if (appError.code === 'TIER_DENIED') {
        setTierDenied(true);
        setError(null);
      } else {
        setError(appError);
        announce(errorText(locale, appError.code));
      }
    } finally {
      setBusy(null);
    }
  };

  const deny = async () => {
    if (review === null) return;
    setBusy('deny');
    setError(null);
    try {
      const record = await runtime.denyAccess(review, 'default');
      runtime.dismissError();
      setSheetVisible(false);
      setReview(null);
      setDenyConfirming(false);
      const live = runtime.snapshot();
      const liveConnection =
        live.connections[record.networkId] ?? live.connection;
      const message =
        record.pendingSync && liveConnection.state === 'unreachable'
          ? t(locale, 'access.queued')
          : t(locale, 'access.deniedNotice');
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

  const retryWithHigh = () => {
    setTier('high');
    setTierDenied(false);
    setError(null);
    setAdvancedOpen(true);
  };

  const retryHighFromRecord = (record: AccessRecord) => {
    if (record.request === undefined || record.expiresAt <= Date.now()) {
      openSheet(false);
      return;
    }
    setPreferredHigh(true);
    setReview(accessRequestView(record.request));
    setStage('review');
    setSheetVisible(true);
    setTier('high');
    setAdvancedOpen(true);
    setTierDenied(false);
    setError(null);
    setDenyConfirming(false);
  };

  return (
    <Screen
      title={t(locale, 'access.title')}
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
      {error !== null && !sheetVisible ? (
        <Banner tone="danger" body={errorText(locale, error.code)} onDismiss={() => setError(null)} />
      ) : null}

      {snapshot.activeNetwork === undefined ? (
        <EmptyState
          icon="shield-checkmark-outline"
          title={t(locale, 'home.pairFirst')}
          body={t(locale, 'networks.emptyBody')}
          action={<Button title={t(locale, 'networks.scanPairing')} onPress={onOpenPairing} />}
        />
      ) : (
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
          <Button
            title={t(locale, 'access.scanAccess')}
            icon="scan-outline"
            size="lg"
            onPress={() => openSheet(false)}
          />
          <Button
            title={t(locale, 'common.paste')}
            variant="ghost"
            onPress={() => openSheet(true)}
          />
        </Card>
      )}

      <View style={{ gap: theme.spacing(2) }}>
        <AppText variant="heading">{t(locale, 'access.statusTitle')}</AppText>
        {snapshot.access.length === 0 ? (
          <Card>
            <AppText variant="body" color={theme.colors.textMuted}>
              {t(locale, 'access.statusEmpty')}
            </AppText>
          </Card>
        ) : (
          snapshot.access.map((record) => (
            <AccessRow
              key={record.requestId}
              record={record}
              onRetryHigh={() => retryHighFromRecord(record)}
            />
          ))
        )}
      </View>

      <ModalSheet
        visible={sheetVisible}
        title={t(locale, stage === 'scan' ? 'access.scanTitle' : 'access.reviewTitle')}
        onClose={closeSheet}
        dismissible={busy === null}
        footer={
          stage === 'review' && review !== null ? (
            denyConfirming ? (
              <View style={{ gap: theme.spacing(2) }}>
                <Button
                  title={t(locale, 'access.denyAction')}
                  variant="danger"
                  size="lg"
                  onPress={() => void deny()}
                  loading={busy === 'deny'}
                  disabled={busy !== null && busy !== 'deny'}
                />
                <Button
                  title={t(locale, 'common.cancel')}
                  variant="ghost"
                  onPress={() => setDenyConfirming(false)}
                  disabled={busy !== null}
                />
              </View>
            ) : (
              <View style={{ gap: theme.spacing(2) }}>
                <Button
                  title={t(locale, 'access.approve')}
                  icon="shield-checkmark-outline"
                  size="lg"
                  onPress={() => void approve()}
                  loading={busy === 'approve'}
                  disabled={
                    hintUnpaired ||
                    !canApprove ||
                    expired ||
                    offline ||
                    (busy !== null && busy !== 'approve') ||
                    (tier === 'high' && !snapshot.totpConfigured)
                  }
                  accessibilityLabel={t(locale, 'a11y.approveButton', { name: review.requesterName })}
                />
                <Button
                  title={t(locale, 'access.deny')}
                  variant="secondary"
                  onPress={() => setDenyConfirming(true)}
                  loading={busy === 'deny'}
                  disabled={busy !== null || expired || !canApprove || hintUnpaired}
                  accessibilityLabel={t(locale, 'a11y.denyButton', { name: review.requesterName })}
                />
              </View>
            )
          ) : undefined
        }
      >
        {stage === 'scan' ? (
          <>
            <QrScanner
              active={sheetVisible && stage === 'scan'}
              locale={locale}
              hint={t(locale, 'access.scanHint')}
              resetKey={scanKey}
              onScanned={(value) => void handleLink(value)}
            />
            <Pressable
              onPress={() => setPasteOpen((value) => !value)}
              accessibilityRole="button"
              accessibilityState={{ expanded: pasteOpen }}
              style={styles.pasteToggle}
            >
              <AppText variant="label" color={theme.colors.primary}>
                {t(locale, pasteOpen ? 'common.showLess' : 'pairing.cantScan')}
              </AppText>
              <Ionicons
                name={pasteOpen ? 'chevron-up' : 'chevron-down'}
                size={16}
                color={theme.colors.primary}
              />
            </Pressable>
            {pasteOpen ? (
              <View style={{ gap: theme.spacing(2) }}>
                <Field
                  value={paste}
                  onChangeText={setPaste}
                  placeholder={t(locale, 'common.pastePlaceholder')}
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoFocus
                  accessibilityLabel={t(locale, 'common.paste')}
                  right={
                    <Button
                      title={t(locale, 'common.paste')}
                      variant="ghost"
                      onPress={() => void pasteFromClipboard()}
                    />
                  }
                />
                <Button
                  title={t(locale, 'access.reviewAction')}
                  variant="secondary"
                  size="lg"
                  onPress={() => void handleLink(paste)}
                  disabled={paste.trim().length === 0}
                  loading={busy === 'scan'}
                />
              </View>
            ) : null}
            {error !== null ? (
              <Banner
                tone="danger"
                body={errorText(locale, error.code)}
                onDismiss={() => setError(null)}
              />
            ) : null}
          </>
        ) : null}

        {stage === 'review' && review !== null ? (
          <>
            <Pressable
              onPress={() => {
                setStage('scan');
                setReview(null);
                setDenyConfirming(false);
                setError(null);
                setScanKey((value) => value + 1);
              }}
              accessibilityRole="button"
              accessibilityLabel={t(locale, 'common.back')}
              style={styles.backRow}
            >
              <Ionicons name="chevron-back" size={18} color={theme.colors.primary} />
              <AppText variant="label" color={theme.colors.primary}>
                {t(locale, 'common.back')}
              </AppText>
            </Pressable>
            {hintUnpaired ? <Banner tone="danger" body={t(locale, 'access.networkUnknown')} /> : null}
            {canApprove === false && targetNetwork !== undefined ? (
              <Banner tone="warning" body={t(locale, 'access.noGrant')} />
            ) : null}
            {expired ? <Banner tone="warning" body={t(locale, 'access.reviewExpired')} /> : null}
            {offline ? <Banner tone="warning" body={t(locale, 'access.offlineApproval')} /> : null}
            {tierDenied ? (
              <Banner
                tone="warning"
                body={t(locale, 'access.tierDenied')}
                actionLabel={
                  tierAllowed('high', maxTier) ? t(locale, 'access.retryHigh') : undefined
                }
                onAction={tierAllowed('high', maxTier) ? retryWithHigh : undefined}
              />
            ) : null}
            <Banner tone="info" body={t(locale, 'access.nameMismatch')} />
            <View style={{ gap: theme.spacing(3) }}>
              <View style={{ gap: 2 }}>
                <AppText variant="caption" color={theme.colors.textMuted}>
                  {t(locale, 'access.requester')}
                </AppText>
                <AppText variant="title">{review.requesterName}</AppText>
              </View>
              <Row>
                <View style={{ gap: 2, flex: 1 }}>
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

            <Pressable
              onPress={() => setCodeOpen((value) => !value)}
              accessibilityRole="button"
              accessibilityState={{ expanded: codeOpen }}
              style={styles.foldRow}
            >
              <AppText variant="label" color={theme.colors.primary}>
                {t(locale, 'access.safetyCode')}
              </AppText>
              <Ionicons
                name={codeOpen ? 'chevron-up' : 'chevron-down'}
                size={16}
                color={theme.colors.primary}
              />
            </Pressable>
            {codeOpen ? <SafetyCode value={review.fingerprint} locale={locale} /> : null}

            <Divider />

            <Pressable
              onPress={() => setAdvancedOpen((value) => !value)}
              accessibilityRole="button"
              accessibilityState={{ expanded: advancedOpen }}
              style={styles.foldRow}
            >
              <AppText variant="label" color={theme.colors.primary}>
                {t(locale, 'access.advanced')}
              </AppText>
              <Ionicons
                name={advancedOpen ? 'chevron-up' : 'chevron-down'}
                size={16}
                color={theme.colors.primary}
              />
            </Pressable>
            {advancedOpen ? (
              <View style={{ gap: 8 }}>
                <AppText variant="label">{t(locale, 'access.level')}</AppText>
                <Segmented
                  options={TIER_OPTIONS.map((value) => {
                    const allowedByGrant = tierAllowed(value, maxTier);
                    const totpBlocked = value === 'high' && !snapshot.totpConfigured;
                    return {
                      value,
                      label: t(locale, `tier.${value}` as 'tier.low'),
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
                {maxTier !== 'high' ? (
                  <AppText variant="caption" color={theme.colors.textMuted}>
                    {t(locale, 'access.levelLocked', {
                      tier: t(locale, `tier.${maxTier}` as 'tier.low'),
                    })}
                  </AppText>
                ) : null}
                {!snapshot.totpConfigured && tierAllowed('high', maxTier) ? (
                  <AppText variant="caption" color={theme.colors.warning}>
                    {t(locale, 'access.totpMissing')}
                  </AppText>
                ) : null}
                {tier === 'high' ? (
                  <Field
                    label={t(locale, 'access.totpTitle')}
                    value={totp}
                    onChangeText={setTotp}
                    keyboardType="number-pad"
                    maxLength={6}
                    placeholder={t(locale, 'access.totpPlaceholder')}
                    accessibilityLabel={t(locale, 'access.totpTitle')}
                    hint={t(locale, 'access.totpHint')}
                  />
                ) : null}
              </View>
            ) : null}

            {denyConfirming ? (
              <Banner
                tone="warning"
                title={t(locale, 'access.denyTitle', { name: review.requesterName })}
                body={t(locale, 'access.denyBody')}
              />
            ) : null}
            {error !== null ? (
              <Banner
                tone="danger"
                body={errorText(locale, error.code)}
                onDismiss={() => setError(null)}
              />
            ) : null}
          </>
        ) : null}
      </ModalSheet>
    </Screen>
  );
}

function AccessRow({
  record,
  onRetryHigh,
}: {
  record: AccessRecord;
  onRetryHigh: () => void;
}) {
  const { locale, snapshot } = useApp();
  const theme = useTheme();
  const connection = snapshot.connections[record.networkId] ?? snapshot.connection;
  const syncText = record.pendingSync
    ? connection.state === 'unreachable'
      ? t(locale, 'access.queued')
      : t(locale, 'access.sending')
    : undefined;
  return (
    <Card style={{ gap: 8 }}>
      <Row>
        <View style={{ flex: 1, gap: 2 }}>
          <AppText variant="body" numberOfLines={1}>
            {record.requesterName}
          </AppText>
          <AppText variant="caption" color={theme.colors.textMuted}>
            {t(locale, `tier.${record.tier}` as 'tier.low')} · {formatRelativeTime(locale, record.updatedAt)}
            {syncText !== undefined ? ` · ${syncText}` : ''}
          </AppText>
        </View>
        <AccessStatePill locale={locale} state={record.state} />
      </Row>
      {record.errorCode !== undefined ? (
        <AppText variant="caption" color={theme.colors.danger}>
          {errorText(locale, record.errorCode)}
        </AppText>
      ) : null}
      {accessNeedsNewCode(record.state) ? (
        <AppText variant="caption" color={theme.colors.warning}>
          {t(locale, 'access.retryOrNewCode')}
        </AppText>
      ) : null}
      {record.errorCode === 'TIER_DENIED' &&
      record.request !== undefined &&
      record.expiresAt > Date.now() ? (
        <Button
          title={t(locale, 'access.retryHigh')}
          variant="secondary"
          onPress={onRetryHigh}
        />
      ) : null}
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
  cardTitle: { flex: 1, gap: 3 },
  pasteToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    minHeight: 44,
  },
  foldRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 44,
  },
  backRow: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 44 },
});

import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import type { PairingPayload } from '@mebular/mobile-protocol';

import { AppError, asAppError } from '../core/errors';
import { isAccessLink } from '../core/links';
import { formatExpiry, pairingErrorText, t } from '../i18n';
import { useApp } from '../state/RuntimeProvider';
import { useTheme } from '../theme';
import { announce } from '../components/announce';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { Field } from '../components/Field';
import { ModalSheet } from '../components/ModalSheet';
import { QrScanner } from '../components/QrScanner';
import { SafetyCode } from '../components/SafetyCode';
import { AppText } from '../components/Text';

type Stage = 'scan' | 'review' | 'pairing' | 'error';

export function PairingModal({
  visible,
  onClose,
  onPaired,
}: {
  visible: boolean;
  onClose: () => void;
  onPaired: () => void;
}) {
  const { runtime, locale, snapshot } = useApp();
  const theme = useTheme();
  const [stage, setStage] = useState<Stage>('scan');
  const [uri, setUri] = useState('');
  const [payload, setPayload] = useState<PairingPayload | null>(null);
  const [paste, setPaste] = useState('');
  const [pasteOpen, setPasteOpen] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);
  const [scanKey, setScanKey] = useState(0);

  useEffect(() => {
    if (visible) {
      setStage('scan');
      setUri('');
      setPayload(null);
      setPaste('');
      setPasteOpen(false);
      setError(null);
      setBusy(false);
      setScanKey((value) => value + 1);
    }
  }, [visible]);

  const reviewLink = async (value: string) => {
    if (value.trim().length === 0) return;
    setBusy(true);
    setError(null);
    try {
      if (isAccessLink(value)) {
        throw new AppError('ACCESS_LINK', 'That is an access code');
      }
      const next = await runtime.reviewPairingLink(value.trim());
      setPayload(next);
      setUri(value.trim());
      setStage('review');
    } catch (cause) {
      setError(asAppError(cause));
      setStage('error');
      setScanKey((value) => value + 1);
    } finally {
      setBusy(false);
    }
  };

  const pair = async () => {
    if (uri.length === 0) return;
    setStage('pairing');
    setError(null);
    try {
      const network = await runtime.pairWithLink(uri);
      runtime.dismissError();
      announce(t(locale, 'pairing.successBody', { name: network.name }));
      onPaired();
      onClose();
    } catch (cause) {
      setError(asAppError(cause));
      setStage('error');
      setScanKey((value) => value + 1);
      announce(t(locale, 'pairing.failedTitle'));
    }
  };

  const pasteFromClipboard = async () => {
    const value = await Clipboard.getStringAsync();
    if (value.length > 0) {
      setPaste(value);
      await reviewLink(value);
    }
  };

  const title =
    stage === 'scan'
      ? t(locale, 'pairing.scanTitle')
      : stage === 'review'
        ? t(locale, 'pairing.reviewTitle')
        : stage === 'error'
          ? t(locale, 'pairing.failedTitle')
          : t(locale, 'pairing.title');

  return (
    <ModalSheet
      visible={visible}
      title={title}
      onClose={onClose}
      dismissible={stage !== 'pairing'}
      footer={
        stage === 'review' ? (
          <View style={{ gap: theme.spacing(2) }}>
            <Button
              title={t(locale, 'pairing.action')}
              icon="link-outline"
              size="lg"
              onPress={() => void pair()}
            />
            <Button title={t(locale, 'common.back')} variant="ghost" onPress={() => setStage('scan')} />
          </View>
        ) : stage === 'error' ? (
          <Button
            title={t(locale, 'common.retry')}
            size="lg"
            onPress={() => {
              setError(null);
              setStage('scan');
              setScanKey((value) => value + 1);
            }}
          />
        ) : undefined
      }
    >
      {snapshot.hardwareError !== undefined ? (
        <Banner tone="danger" body={t(locale, 'networks.securityUnavailable')} />
      ) : null}
      {snapshot.biometricKeyProtected ? (
        <Banner tone="warning" body={t(locale, 'settings.legacyBiometricBody')} />
      ) : null}

      {stage === 'scan' ? (
        <>
          <QrScanner
            active={visible}
            locale={locale}
            hint={t(locale, 'pairing.scanHint')}
            resetKey={scanKey}
            onScanned={(value) => void reviewLink(value)}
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
              <AppText variant="heading">{t(locale, 'pairing.pasteTitle')}</AppText>
              <Field
                value={paste}
                onChangeText={setPaste}
                placeholder={t(locale, 'common.pastePlaceholder')}
                autoCapitalize="none"
                autoCorrect={false}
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
                title={t(locale, 'pairing.pasteButton')}
                variant="secondary"
                onPress={() => void reviewLink(paste)}
                disabled={paste.trim().length === 0}
                loading={busy}
              />
            </View>
          ) : null}
          {error !== null ? <Banner tone="danger" body={pairingErrorText(locale, error.code)} /> : null}
          <AppText variant="caption" color={theme.colors.textMuted}>
            {t(locale, 'pairing.securityNote')}
          </AppText>
        </>
      ) : null}

      {stage === 'review' && payload !== null ? (
        <>
          <Banner tone="info" body={t(locale, 'pairing.reviewBody')} />
          <View style={{ gap: theme.spacing(3) }}>
            <AppText variant="title">{payload.network.name}</AppText>
            <LabelValue label={t(locale, 'access.safetyCode')}>
              <SafetyCode value={payload.network.fingerprint} locale={locale} />
            </LabelValue>
            <LabelValue label={t(locale, 'pairing.expires')}>
              <AppText variant="body">{formatExpiry(locale, payload.session.expiresAt)}</AppText>
            </LabelValue>
          </View>
        </>
      ) : null}

      {stage === 'pairing' ? (
        <View style={styles.center}>
          <Ionicons name="sync-outline" size={32} color={theme.colors.primary} />
          <AppText variant="heading" center>
            {t(locale, 'pairing.pairing')}
          </AppText>
        </View>
      ) : null}

      {stage === 'error' ? (
        <Banner
          tone="danger"
          title={t(locale, 'pairing.failedTitle')}
          body={error === null ? t(locale, 'errors.UNKNOWN') : pairingErrorText(locale, error.code)}
        />
      ) : null}
    </ModalSheet>
  );
}

function LabelValue({ label, children }: { label: string; children: React.ReactNode }) {
  const theme = useTheme();
  return (
    <View style={{ gap: 4 }}>
      <AppText variant="label" color={theme.colors.textMuted}>
        {label}
      </AppText>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  center: { alignItems: 'center', gap: 12, paddingVertical: 24 },
  pasteToggle: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, minHeight: 44 },
});

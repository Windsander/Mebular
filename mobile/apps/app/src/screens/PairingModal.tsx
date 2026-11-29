import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { useEffect, useState, type ReactNode } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';

import type { PairingPayload } from '@mebular/mobile-protocol';

import { AppError, asAppError } from '../core/errors';
import { formatExpiry, errorText, t } from '../i18n';
import { useApp } from '../state/RuntimeProvider';
import { useTheme } from '../theme';
import { announce } from '../components/announce';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { Fingerprint } from '../components/Fingerprint';
import { Field } from '../components/Field';
import { ModalSheet } from '../components/ModalSheet';
import { QrScanner } from '../components/QrScanner';
import { AppText } from '../components/Text';

type Stage = 'scan' | 'review' | 'pairing' | 'success' | 'error';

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
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (visible) {
      setStage('scan');
      setUri('');
      setPayload(null);
      setPaste('');
      setError(null);
      setBusy(false);
    }
  }, [visible]);

  const reviewLink = async (value: string) => {
    if (value.trim().length === 0) return;
    setBusy(true);
    setError(null);
    try {
      if (value.trim().startsWith('mebular://access')) {
        throw new AppError('INVALID_LINK', 'That is an access code');
      }
      const next = await runtime.reviewPairingLink(value.trim());
      setPayload(next);
      setUri(value.trim());
      setStage('review');
    } catch (cause) {
      const appError = asAppError(cause);
      setError(
        appError.code === 'INVALID_LINK' && value.includes('mebular://access')
          ? new AppError('INVALID_LINK', t(locale, 'pairing.accessLink'))
          : appError,
      );
      setStage('error');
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
      announce(t(locale, 'pairing.successBody', { name: network.name }));
      setStage('success');
    } catch (cause) {
      setError(asAppError(cause));
      setStage('error');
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

  return (
    <ModalSheet
      visible={visible}
      title={t(locale, stage === 'review' ? 'pairing.reviewTitle' : 'pairing.title')}
      onClose={onClose}
      footer={
        stage === 'review' ? (
          <View style={{ gap: theme.spacing(2) }}>
            <Button
              title={t(locale, 'pairing.action')}
              icon="link-outline"
              onPress={() => void pair()}
              loading={busy}
            />
            <Button title={t(locale, 'common.back')} variant="ghost" onPress={() => setStage('scan')} />
          </View>
        ) : stage === 'success' ? (
          <Button
            title={t(locale, 'common.done')}
            onPress={() => {
              onPaired();
              onClose();
            }}
          />
        ) : stage === 'error' ? (
          <Button title={t(locale, 'common.retry')} onPress={() => setStage('scan')} />
        ) : undefined
      }
    >
      {snapshot.hardwareError !== undefined ? (
        <Banner tone="danger" body={t(locale, 'networks.securityUnavailable')} />
      ) : null}

      {stage === 'scan' ? (
        <>
          <QrScanner
            active={visible}
            locale={locale}
            hint={t(locale, 'pairing.scanHint')}
            onScanned={(value) => void reviewLink(value)}
          />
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
          {error !== null ? <Banner tone="danger" body={errorText(locale, error.code)} /> : null}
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
            <LabelValue label={t(locale, 'networks.fingerprint')}>
              <Fingerprint value={payload.network.fingerprint} />
            </LabelValue>
            <LabelValue label={t(locale, 'pairing.serviceId')}>
              <Fingerprint value={payload.mas.id} size="caption" color={theme.colors.textMuted} />
            </LabelValue>
            <LabelValue label={t(locale, 'pairing.expires')}>
              <AppText variant="body">{formatExpiry(locale, payload.session.expiresAt)}</AppText>
            </LabelValue>
          </View>
        </>
      ) : null}

      {stage === 'pairing' ? (
        <View style={styles.center}>
          <ActivityIndicator color={theme.colors.primary} />
          <AppText variant="heading" center>
            {t(locale, 'pairing.pairing')}
          </AppText>
        </View>
      ) : null}

      {stage === 'success' ? (
        <View style={styles.center}>
          <Ionicons name="checkmark-circle" size={48} color={theme.colors.success} />
          <AppText variant="title" center>
            {t(locale, 'pairing.successTitle')}
          </AppText>
          <AppText variant="body" center color={theme.colors.textMuted}>
            {t(locale, 'pairing.successBody', { name: payload?.network.name ?? '' })}
          </AppText>
        </View>
      ) : null}

      {stage === 'error' ? (
        <>
          <Banner
            tone="danger"
            title={t(locale, 'pairing.failedTitle')}
            body={error === null ? t(locale, 'errors.UNKNOWN') : errorText(locale, error.code)}
          />
          <Button
            title={t(locale, 'pairing.scanAgain')}
            variant="secondary"
            onPress={() => {
              setError(null);
              setStage('scan');
            }}
          />
        </>
      ) : null}
    </ModalSheet>
  );
}

function LabelValue({ label, children }: { label: string; children: ReactNode }) {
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
});

import * as Clipboard from 'expo-clipboard';
import { useEffect, useState } from 'react';
import { StyleSheet, Switch, View } from 'react-native';

import { AppError, asAppError } from '../core/errors';
import type { PushStatus } from '../core/models';
import type { TotpEnrollment } from '../core/totp';
import { errorText, formatExpiry, formatRelativeTime, t } from '../i18n';
import { useApp } from '../state/RuntimeProvider';
import type { ScreenNavigation } from '../state/navigation';
import { useTheme } from '../theme';
import { AnnouncementBanner } from './AnnouncementBanner';
import { Banner } from '../components/Banner';
import { Button } from '../components/Button';
import { Card, Divider, Row } from '../components/Card';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Field } from '../components/Field';
import { ModalSheet } from '../components/ModalSheet';
import { Screen } from '../components/Screen';
import { Segmented } from '../components/Segmented';
import { ConnectionPill } from '../components/StatusPill';
import { AppText } from '../components/Text';

export function SettingsScreen({ onOpenPairing }: ScreenNavigation) {
  const { runtime, snapshot, locale } = useApp();
  const theme = useTheme();
  const settings = snapshot.settings;
  const diagnostics = runtime.diagnostics();
  const [name, setName] = useState(settings.controllerName);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [totpVisible, setTotpVisible] = useState(false);
  const [enrollment, setEnrollment] = useState<TotpEnrollment | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [totpError, setTotpError] = useState<string | null>(null);
  const [confirmRemoveTotp, setConfirmRemoveTotp] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [confirmCache, setConfirmCache] = useState(false);

  useEffect(() => {
    setName(settings.controllerName);
  }, [settings.controllerName]);

  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await action();
      runtime.dismissError();
    } catch (cause) {
      setError(asAppError(cause));
    } finally {
      setBusy(null);
    }
  };

  const saveName = async () => {
    await run('name', async () => {
      await runtime.setSettings({ controllerName: name.trim() });
      setNotice(t(locale, 'settings.nameSaved'));
    });
  };

  const openTotp = async () => {
    setTotpError(null);
    setTotpCode('');
    try {
      const next = await runtime.beginTotpEnrollment();
      setEnrollment(next);
      setTotpVisible(true);
    } catch (cause) {
      setError(asAppError(cause));
    }
  };

  const confirmTotp = async () => {
    setTotpError(null);
    try {
      await runtime.confirmTotpEnrollment(totpCode.trim());
      setTotpVisible(false);
      setEnrollment(null);
      setNotice(t(locale, 'settings.totpConfigured'));
    } catch (cause) {
      setTotpError(errorText(locale, asAppError(cause).code));
    }
  };

  const activeNetwork = snapshot.activeNetwork;

  return (
    <Screen title={t(locale, 'settings.title')} subtitle={t(locale, 'settings.subtitle')}>
      <AnnouncementBanner />
      {notice !== null ? <Banner tone="success" body={notice} onDismiss={() => setNotice(null)} /> : null}
      {error !== null ? (
        <Banner tone="danger" body={errorText(locale, error.code)} onDismiss={() => setError(null)} />
      ) : null}
      {snapshot.hardwareError !== undefined ? (
        <Banner tone="danger" body={t(locale, 'networks.securityUnavailable')} />
      ) : null}
      {snapshot.biometricKeyProtected ? (
        <Banner tone="warning" body={t(locale, 'settings.legacyBiometricBody')} />
      ) : null}

      <SectionCard title={t(locale, 'settings.appearance')}>
        <View style={{ gap: 6 }}>
          <AppText variant="label" color={theme.colors.textMuted}>
            {t(locale, 'settings.language')}
          </AppText>
          <Segmented
            options={[
              { value: 'system', label: t(locale, 'settings.languageSystem') },
              { value: 'en', label: t(locale, 'settings.languageEnglish') },
              { value: 'zh', label: t(locale, 'settings.languageChinese') },
            ]}
            value={settings.language}
            onChange={(language) => void runtime.setSettings({ language })}
          />
        </View>
        <View style={{ gap: 6 }}>
          <AppText variant="label" color={theme.colors.textMuted}>
            {t(locale, 'settings.theme')}
          </AppText>
          <Segmented
            options={[
              { value: 'system', label: t(locale, 'settings.themeSystem') },
              { value: 'light', label: t(locale, 'settings.themeLight') },
              { value: 'dark', label: t(locale, 'settings.themeDark') },
            ]}
            value={settings.theme}
            onChange={(nextTheme) => void runtime.setSettings({ theme: nextTheme })}
          />
        </View>
      </SectionCard>

      <SectionCard title={t(locale, 'settings.controller')}>
        <Field
          label={t(locale, 'settings.controllerName')}
          value={name}
          onChangeText={setName}
          hint={t(locale, 'settings.controllerNameHint')}
          autoCapitalize="sentences"
        />
        <Button
          title={t(locale, 'settings.saveName')}
          variant="secondary"
          onPress={() => void saveName()}
          loading={busy === 'name'}
          disabled={name.trim() === settings.controllerName}
        />
        <Divider />
        <ToggleRow
          label={t(locale, 'settings.biometricApprovals')}
          hint={t(locale, 'settings.biometricApprovalsHint')}
          value={settings.biometricApprovals}
          onValueChange={(value) => void runtime.setSettings({ biometricApprovals: value })}
        />
        <ToggleRow
          label={t(locale, 'settings.biometricKeyProtection')}
          hint={`${t(locale, 'settings.biometricKeyProtectionHint')} ${t(locale, 'settings.keyProtectionNote')}`}
          value={settings.biometricKeyProtection}
          onValueChange={(value) => void runtime.setSettings({ biometricKeyProtection: value })}
        />
      </SectionCard>

      <SectionCard title={t(locale, 'settings.totp')}>
        <Row>
          <View style={{ flex: 1, gap: 2 }}>
            <AppText variant="body">{t(locale, 'settings.totp')}</AppText>
            <AppText variant="caption" color={theme.colors.textMuted}>
              {settings.totpConfigured ? t(locale, 'settings.totpConfigured') : t(locale, 'settings.totpNotConfigured')}
            </AppText>
          </View>
          <Button
            title={settings.totpConfigured ? t(locale, 'settings.totpDisable') : t(locale, 'settings.totpSetup')}
            variant={settings.totpConfigured ? 'secondary' : 'primary'}
            onPress={() => (settings.totpConfigured ? setConfirmRemoveTotp(true) : void openTotp())}
          />
        </Row>
        <AppText variant="caption" color={theme.colors.textMuted}>
          {t(locale, 'settings.totpRequiredForHigh')}
        </AppText>
      </SectionCard>

      <SectionCard title={t(locale, 'settings.notifications')}>
        <ToggleRow
          label={t(locale, 'settings.notificationsToggle')}
          hint={t(locale, 'settings.notificationsHint')}
          value={settings.notificationsEnabled}
          disabled={busy === 'push'}
          onValueChange={(value) =>
            void run('push', async () => {
              await runtime.setNotificationsEnabled(value);
              if (value) setNotice(t(locale, 'settings.pushRegistered'));
            }).catch(() => undefined)
          }
        />
        <Divider />
        <Row>
          <AppText variant="caption" color={theme.colors.textMuted}>
            {t(locale, 'settings.diagPush')}
          </AppText>
          <AppText variant="caption">{pushLabel(locale, snapshot.push)}</AppText>
        </Row>
        {snapshot.push.state === 'denied' ? (
          <Banner tone="warning" body={t(locale, 'settings.notificationsDenied')} />
        ) : null}
      </SectionCard>

      <SectionCard title={t(locale, 'settings.grants')}>
        {snapshot.networks.length === 0 ? (
          <>
            <AppText variant="body" color={theme.colors.textMuted}>
              {t(locale, 'settings.grantsEmpty')}
            </AppText>
            <Button title={t(locale, 'networks.pair')} variant="secondary" onPress={onOpenPairing} />
          </>
        ) : (
          snapshot.networks.map((network, index) => (
            <View key={network.id} style={{ gap: 8 }}>
              {index > 0 ? <Divider /> : null}
              <AppText variant="heading">{network.name}</AppText>
              <View style={styles.chips}>
                {network.grant.scope.map((scope) => (
                  <View key={scope} style={[styles.chip, { backgroundColor: theme.colors.surfaceAlt }]}>
                    <AppText variant="caption" color={theme.colors.textMuted}>
                      {t(locale, `scopes.${scope}` as 'scopes.access.approve')}
                    </AppText>
                  </View>
                ))}
              </View>
              <Row>
                <AppText variant="caption" color={theme.colors.textMuted}>
                  {t(locale, 'settings.grantExpiry')}: {formatExpiry(locale, network.grant.expiresAt)}
                </AppText>
                <AppText variant="caption" color={theme.colors.textMuted}>
                  {t(locale, 'settings.grantTier')}: {t(locale, `tier.${network.grant.maxSecurityTier}` as 'tier.low')}
                </AppText>
              </Row>
            </View>
          ))
        )}
      </SectionCard>

      <SectionCard title={t(locale, 'settings.diagnostics')}>
        <DiagnosticRow
          label={t(locale, 'settings.diagConnection')}
          value={<ConnectionPill locale={locale} connection={snapshot.connection} />}
        />
        <DiagnosticRow
          label={t(locale, 'settings.diagLastSync')}
          value={formatRelativeTime(locale, activeNetwork?.lastSyncAt)}
        />
        <DiagnosticRow label={t(locale, 'settings.diagAppVersion')} value={diagnostics.appVersion} />
        <DiagnosticRow label={t(locale, 'settings.diagBuild')} value={diagnostics.buildNumber} />
        <DiagnosticRow label={t(locale, 'settings.diagProtocol')} value={String(diagnostics.protocolVersion)} />
        <DiagnosticRow label={t(locale, 'settings.diagCore')} value={diagnostics.coreCompatibility} />
        <DiagnosticRow
          label={t(locale, 'settings.diagHardware')}
          value={
            diagnostics.hardwareKeyAvailable
              ? t(locale, 'settings.diagHardwareYes')
              : t(locale, 'settings.diagHardwareNo')
          }
        />
        <DiagnosticRow
          label={t(locale, 'settings.diagBiometric')}
          value={diagnostics.biometricAvailable ? t(locale, 'common.yes') : t(locale, 'common.no')}
        />
        <DiagnosticRow
          label={t(locale, 'settings.diagTotp')}
          value={diagnostics.totpConfigured ? t(locale, 'settings.totpConfiguredShort') : t(locale, 'settings.totpNotConfigured')}
        />
        {!diagnostics.hardwareKeyAvailable ? (
          <AppText variant="caption" color={theme.colors.danger}>
            {t(locale, 'settings.hardwareUnavailable')}
          </AppText>
        ) : null}
      </SectionCard>

      {activeNetwork !== undefined ? (
        <SectionCard title={t(locale, 'settings.revoke')}>
          <AppText variant="caption" color={theme.colors.textMuted}>
            {t(locale, 'settings.revokeNote')}
          </AppText>
          <Button
            title={t(locale, 'settings.revoke')}
            variant="danger"
            icon="trash-outline"
            onPress={() => setConfirmRevoke(true)}
          />
        </SectionCard>
      ) : null}

      <SectionCard title={t(locale, 'settings.privacy')}>
        <AppText variant="body" color={theme.colors.textMuted}>
          {t(locale, 'settings.privacyBody')}
        </AppText>
        <AppText variant="caption" color={theme.colors.textMuted}>
          {t(locale, 'settings.privacyLocalData')}
        </AppText>
        <Divider />
        <AppText variant="label">{t(locale, 'settings.clearCache')}</AppText>
        <AppText variant="caption" color={theme.colors.textMuted}>
          {t(locale, 'settings.clearCacheBody')}
        </AppText>
        <Button
          title={t(locale, 'settings.clearCache')}
          variant="secondary"
          onPress={() => setConfirmCache(true)}
          disabled={activeNetwork === undefined}
        />
      </SectionCard>

      <SectionCard title={t(locale, 'settings.about')}>
        <AppText variant="body" color={theme.colors.textMuted}>
          {t(locale, 'settings.aboutBody')}
        </AppText>
      </SectionCard>

      <ModalSheet
        visible={totpVisible}
        title={t(locale, 'settings.totpEnrollTitle')}
        onClose={() => {
          runtime.cancelTotpEnrollment();
          setTotpVisible(false);
          setEnrollment(null);
        }}
        footer={
          <Button
            title={t(locale, 'settings.totpConfirm')}
            onPress={() => void confirmTotp()}
            disabled={totpCode.trim().length !== 6}
          />
        }
      >
        <AppText variant="body" color={theme.colors.textMuted}>
          {t(locale, 'settings.totpSetupHint')}
        </AppText>
        {enrollment !== null ? (
          <>
            <View style={{ gap: 4 }}>
              <AppText variant="label" color={theme.colors.textMuted}>
                {t(locale, 'settings.totpSecret')}
              </AppText>
              <AppText variant="body" mono selectable>
                {enrollment.secretBase32}
              </AppText>
              <Button
                title={t(locale, 'common.copySecret')}
                variant="ghost"
                onPress={() => void Clipboard.setStringAsync(enrollment.secretBase32)}
              />
            </View>
            <View style={{ gap: 4 }}>
              <AppText variant="label" color={theme.colors.textMuted}>
                {t(locale, 'settings.totpUri')}
              </AppText>
              <AppText variant="caption" selectable numberOfLines={3}>
                {enrollment.uri}
              </AppText>
              <Button
                title={t(locale, 'settings.copyUri')}
                variant="ghost"
                onPress={() => void Clipboard.setStringAsync(enrollment.uri)}
              />
            </View>
          </>
        ) : null}
        <Field
          label={t(locale, 'settings.totpCode')}
          value={totpCode}
          onChangeText={setTotpCode}
          keyboardType="number-pad"
          maxLength={6}
          error={totpError ?? undefined}
        />
      </ModalSheet>

      <ConfirmDialog
        visible={confirmRemoveTotp}
        title={t(locale, 'settings.totpDisable')}
        body={t(locale, 'settings.totpRequiredForHigh')}
        confirmLabel={t(locale, 'common.remove')}
        cancelLabel={t(locale, 'common.cancel')}
        destructive
        onConfirm={() => {
          setConfirmRemoveTotp(false);
          void run('totp', async () => {
            await runtime.disableTotp();
            setNotice(t(locale, 'settings.totpNotConfigured'));
          });
        }}
        onCancel={() => setConfirmRemoveTotp(false)}
      />
      <ConfirmDialog
        visible={confirmRevoke}
        title={t(locale, 'settings.revokeTitle', { name: activeNetwork?.name ?? '' })}
        body={t(locale, 'settings.revokeBody')}
        confirmLabel={t(locale, 'settings.revokeAction')}
        cancelLabel={t(locale, 'common.cancel')}
        destructive
        onConfirm={() => {
          setConfirmRevoke(false);
          void run('revoke', async () => {
            await runtime.revokeActiveController();
            setNotice(t(locale, 'settings.revokeDone'));
          });
        }}
        onCancel={() => setConfirmRevoke(false)}
      />
      <ConfirmDialog
        visible={confirmCache}
        title={t(locale, 'settings.cacheClearTitle')}
        body={t(locale, 'settings.cacheClearConfirm')}
        confirmLabel={t(locale, 'common.clear')}
        cancelLabel={t(locale, 'common.cancel')}
        destructive
        onConfirm={() => {
          setConfirmCache(false);
          void run('cache', async () => {
            await runtime.clearCachedContent();
            setNotice(t(locale, 'settings.cacheCleared'));
          });
        }}
        onCancel={() => setConfirmCache(false)}
      />
    </Screen>
  );
}

function SectionCard({ title, children }: { title: string; children: React.ReactNode }) {
  const theme = useTheme();
  return (
    <Card style={{ gap: theme.spacing(3) }}>
      <AppText variant="heading">{title}</AppText>
      {children}
    </Card>
  );
}

function ToggleRow({
  label,
  hint,
  value,
  onValueChange,
  disabled = false,
}: {
  label: string;
  hint?: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  const theme = useTheme();
  return (
    <View style={styles.toggleRow}>
      <View style={{ flex: 1, gap: 2 }}>
        <AppText variant="body">{label}</AppText>
        {hint !== undefined ? (
          <AppText variant="caption" color={theme.colors.textMuted}>
            {hint}
          </AppText>
        ) : null}
      </View>
      <Switch
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
        accessibilityLabel={label}
        trackColor={{ false: theme.colors.border, true: `${theme.colors.primary}88` }}
        thumbColor={value ? theme.colors.primary : theme.colors.surface}
      />
    </View>
  );
}

function DiagnosticRow({ label, value }: { label: string; value: React.ReactNode }) {
  const theme = useTheme();
  return (
    <View style={styles.diagRow}>
      <AppText variant="caption" color={theme.colors.textMuted} style={{ flex: 1 }}>
        {label}
      </AppText>
      {typeof value === 'string' ? (
        <AppText variant="caption" selectable style={{ flexShrink: 1, textAlign: 'right' }}>
          {value}
        </AppText>
      ) : (
        value
      )}
    </View>
  );
}

function pushLabel(locale: 'en' | 'zh', push: PushStatus): string {
  switch (push.state) {
    case 'requesting':
      return t(locale, 'settings.pushRequesting');
    case 'denied':
      return t(locale, 'settings.pushDenied');
    case 'registered':
      return t(locale, 'settings.pushRegistered');
    case 'pending-network':
      return t(locale, 'settings.pushPendingNetwork');
    case 'error':
      return t(locale, 'settings.pushError');
    default:
      return t(locale, 'settings.pushIdle');
  }
}

const styles = StyleSheet.create({
  toggleRow: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 44 },
  diagRow: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 24 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { borderRadius: 7, paddingHorizontal: 8, paddingVertical: 3 },
});

import { Ionicons } from '@expo/vector-icons';
import { Pressable, StyleSheet, View } from 'react-native';

import { useApp } from '../state/RuntimeProvider';
import { t } from '../i18n';
import { useTheme } from '../theme';
import { AppText } from './Text';

export type BannerTone = 'info' | 'warning' | 'danger' | 'success';

export function Banner({
  tone = 'info',
  title,
  body,
  actionLabel,
  onAction,
  onDismiss,
}: {
  tone?: BannerTone;
  title?: string;
  body: string;
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
}) {
  const theme = useTheme();
  const { locale } = useApp();
  const color =
    tone === 'danger'
      ? theme.colors.danger
      : tone === 'warning'
        ? theme.colors.warning
        : tone === 'success'
          ? theme.colors.success
          : theme.colors.info;
  return (
    <View
      accessibilityLiveRegion={tone === 'danger' ? 'assertive' : 'polite'}
      style={[styles.root, { backgroundColor: `${color}18`, borderColor: `${color}55`, borderRadius: theme.radius.md }]}
    >
      <Ionicons
        name={tone === 'danger' ? 'alert-circle' : tone === 'success' ? 'checkmark-circle' : 'information-circle'}
        size={18}
        color={color}
        style={styles.icon}
      />
      <View style={styles.content}>
        {title !== undefined ? (
          <AppText variant="label" color={color}>
            {title}
          </AppText>
        ) : null}
        <AppText variant="caption" color={theme.colors.text}>
          {body}
        </AppText>
        {actionLabel !== undefined && onAction !== undefined ? (
          <Pressable onPress={onAction} accessibilityRole="button" style={styles.action}>
            <AppText variant="label" color={color}>
              {actionLabel}
            </AppText>
          </Pressable>
        ) : null}
      </View>
      {onDismiss !== undefined ? (
        <Pressable
          onPress={onDismiss}
          accessibilityRole="button"
          accessibilityLabel={t(locale, 'common.dismissError')}
          hitSlop={8}
          style={styles.dismiss}
        >
          <Ionicons name="close" size={16} color={theme.colors.textMuted} />
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flexDirection: 'row', gap: 10, borderWidth: 1, padding: 12 },
  icon: { marginTop: 1 },
  content: { flex: 1, gap: 4 },
  action: { minHeight: 44, justifyContent: 'center' },
  dismiss: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginTop: -8, marginRight: -8 },
});

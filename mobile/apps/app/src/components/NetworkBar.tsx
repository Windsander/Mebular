import { Ionicons } from '@expo/vector-icons';
import { Pressable, StyleSheet, View } from 'react-native';

import type { NetworkView } from '../core/models';
import type { ConnectionSnapshot } from '../core/types';
import { formatRelativeTime, t, type Locale, type MessageKey } from '../i18n';
import { useTheme } from '../theme';
import { AppText } from './Text';
import { ConnectionPill } from './StatusPill';

export function NetworkBar({
  locale,
  network,
  connection,
  networkCount,
  onPress,
}: {
  locale: Locale;
  network?: NetworkView;
  connection: ConnectionSnapshot;
  networkCount: number;
  onPress: () => void;
}) {
  const theme = useTheme();
  if (network === undefined) {
    return (
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={t(locale, 'networks.pair')}
        style={[styles.bar, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, borderRadius: theme.radius.md }]}
      >
        <Ionicons name="add-circle-outline" size={18} color={theme.colors.primary} />
        <AppText variant="label" color={theme.colors.primary} style={styles.name}>
          {t(locale, 'networks.pair')}
        </AppText>
      </Pressable>
    );
  }
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={t(locale, 'a11y.networkCard', {
        name: network.name,
        state: t(locale, `connection.${connection.state}` as MessageKey),
        fingerprint: network.fingerprint,
      })}
      style={[styles.bar, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, borderRadius: theme.radius.md }]}
    >
      <Ionicons name="globe-outline" size={18} color={theme.colors.primary} />
      <View style={styles.text}>
        <AppText variant="label" numberOfLines={1}>
          {network.name}
        </AppText>
        <AppText variant="caption" color={theme.colors.textMuted} numberOfLines={1}>
          {t(locale, 'connection.lastSync')}: {formatRelativeTime(locale, network.lastSyncAt)}
        </AppText>
      </View>
      <ConnectionPill locale={locale} connection={connection} />
      {networkCount > 1 ? <Ionicons name="chevron-down" size={16} color={theme.colors.textMuted} /> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  bar: { flexDirection: 'row', alignItems: 'center', gap: 9, borderWidth: 1, paddingHorizontal: 12, minHeight: 52 },
  text: { flex: 1, gap: 1 },
  name: { flex: 1 },
});

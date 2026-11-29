import { Ionicons } from '@expo/vector-icons';
import { Pressable, StyleSheet } from 'react-native';

import type { NetworkView } from '../core/models';
import type { ConnectionSnapshot } from '../core/types';
import { t, type Locale } from '../i18n';
import { useTheme } from '../theme';
import { AppText } from './Text';
import { ConnectionPill } from './StatusPill';

export function NetworkChip({
  locale,
  network,
  connection,
  onPress,
}: {
  locale: Locale;
  network: NetworkView;
  connection: ConnectionSnapshot;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={t(locale, 'a11y.networkCard', {
        name: network.name,
        state: t(locale, `connection.${connection.state}` as 'connection.healthy'),
      })}
      accessibilityHint={t(locale, 'a11y.networkPicker')}
      style={[
        styles.chip,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.border,
          borderRadius: theme.radius.pill,
        },
      ]}
    >
      <Ionicons name="globe-outline" size={15} color={theme.colors.primary} />
      <AppText variant="caption" numberOfLines={1} style={styles.name}>
        {network.name}
      </AppText>
      <ConnectionPill locale={locale} connection={connection} />
      <Ionicons name="chevron-down" size={14} color={theme.colors.textMuted} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 6,
    borderWidth: 1,
    paddingHorizontal: 10,
    minHeight: 44,
    maxWidth: '100%',
  },
  name: { flexShrink: 1, maxWidth: 170 },
});

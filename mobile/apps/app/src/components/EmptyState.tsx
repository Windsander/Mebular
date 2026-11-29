import { Ionicons } from '@expo/vector-icons';
import type { ComponentProps } from 'react';
import { StyleSheet, View } from 'react-native';

import { useTheme } from '../theme';
import { AppText } from './Text';

export function EmptyState({
  icon = 'sparkles-outline',
  title,
  body,
  action,
}: {
  icon?: ComponentProps<typeof Ionicons>['name'];
  title: string;
  body?: string;
  action?: React.ReactNode;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.root, { paddingVertical: theme.spacing(10), paddingHorizontal: theme.spacing(4) }]}>
      <View style={[styles.icon, { backgroundColor: theme.colors.surfaceAlt }]}>
        <Ionicons name={icon} size={24} color={theme.colors.primary} />
      </View>
      <AppText variant="heading" center>
        {title}
      </AppText>
      {body !== undefined ? (
        <AppText variant="body" color={theme.colors.textMuted} center style={styles.body}>
          {body}
        </AppText>
      ) : null}
      {action}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { alignItems: 'center', gap: 10 },
  icon: { width: 52, height: 52, borderRadius: 26, alignItems: 'center', justifyContent: 'center' },
  body: { maxWidth: 320, lineHeight: 21 },
});

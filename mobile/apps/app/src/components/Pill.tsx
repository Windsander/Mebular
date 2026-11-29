import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, View } from 'react-native';

import { useTheme } from '../theme';
import { AppText } from './Text';

export type PillTone = 'neutral' | 'success' | 'warning' | 'danger' | 'info' | 'accent';

export function Pill({
  label,
  tone = 'neutral',
  icon,
  accessibilityLabel,
}: {
  label: string;
  tone?: PillTone;
  icon?: React.ComponentProps<typeof Ionicons>['name'];
  accessibilityLabel?: string;
}) {
  const theme = useTheme();
  const colors = toneColors(tone, theme.colors);
  return (
    <View
      accessibilityLabel={accessibilityLabel ?? label}
      style={[styles.pill, { backgroundColor: colors.background, borderColor: colors.border }]}
    >
      {icon !== undefined ? <Ionicons name={icon} size={12} color={colors.text} /> : null}
      <View style={[styles.dot, { backgroundColor: colors.dot }]} />
      <AppText variant="caption" color={colors.text} style={styles.label} maxFontSizeMultiplier={1.6}>
        {label}
      </AppText>
    </View>
  );
}

function toneColors(tone: PillTone, colors: ReturnType<typeof useTheme>['colors']) {
  switch (tone) {
    case 'success':
      return { background: `${colors.success}22`, border: `${colors.success}55`, text: colors.success, dot: colors.success };
    case 'warning':
      return { background: `${colors.warning}22`, border: `${colors.warning}55`, text: colors.warning, dot: colors.warning };
    case 'danger':
      return { background: `${colors.danger}22`, border: `${colors.danger}55`, text: colors.danger, dot: colors.danger };
    case 'info':
      return { background: `${colors.info}22`, border: `${colors.info}55`, text: colors.info, dot: colors.info };
    case 'accent':
      return { background: `${colors.accent}22`, border: `${colors.accent}55`, text: colors.accent, dot: colors.accent };
    default:
      return { background: colors.surfaceAlt, border: colors.border, text: colors.textMuted, dot: colors.textMuted };
  }
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 3,
  },
  dot: { width: 5, height: 5, borderRadius: 3 },
  label: { fontSize: 11, lineHeight: 15, fontWeight: '600' },
});

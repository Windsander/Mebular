import { Ionicons } from '@expo/vector-icons';
import type { ComponentProps } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';

import { useTheme } from '../theme';
import { AppText } from './Text';

export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';
export type ButtonSize = 'md' | 'lg';

export interface ButtonProps {
  title: string;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: ComponentProps<typeof Ionicons>['name'];
  loading?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

export function Button({
  title,
  onPress,
  variant = 'primary',
  size = 'md',
  icon,
  loading = false,
  disabled = false,
  accessibilityLabel,
  accessibilityHint,
  style,
  testID,
}: ButtonProps) {
  const theme = useTheme();
  const inactive = disabled || loading;
  const palette = getPalette(variant, theme.mode, theme.colors);
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      disabled={inactive}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? title}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: inactive, busy: loading }}
      style={({ pressed }) => [
        styles.base,
        {
          minHeight: size === 'lg' ? 54 : 48,
          backgroundColor: palette.background,
          borderColor: palette.border,
          opacity: inactive ? 0.5 : pressed ? 0.82 : 1,
          paddingHorizontal: theme.spacing(5),
        },
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator color={palette.text} />
      ) : (
        <View style={styles.content}>
          {icon !== undefined ? <Ionicons name={icon} size={18} color={palette.text} /> : null}
          <AppText variant="label" color={palette.text} style={styles.label}>
            {title}
          </AppText>
        </View>
      )}
    </Pressable>
  );
}

function getPalette(variant: ButtonVariant, mode: 'light' | 'dark', colors: ReturnType<typeof useTheme>['colors']) {
  switch (variant) {
    case 'secondary':
      return { background: colors.surfaceAlt, border: colors.border, text: colors.text };
    case 'danger':
      return { background: colors.danger, border: colors.danger, text: mode === 'dark' ? '#260808' : '#FFFFFF' };
    case 'ghost':
      return { background: 'transparent', border: 'transparent', text: colors.primary };
    default:
      return { background: colors.primary, border: colors.primary, text: colors.onPrimary };
  }
}

const styles = StyleSheet.create({
  base: {
    borderRadius: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  content: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  label: {
    fontSize: 15,
  },
});

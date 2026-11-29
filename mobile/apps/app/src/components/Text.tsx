import type { ReactNode } from 'react';
import {
  Text,
  type StyleProp,
  type TextProps,
  type TextStyle,
} from 'react-native';

import { typography, useTheme } from '../theme';

export type TextVariant = keyof typeof typography;

export interface AppTextProps extends TextProps {
  variant?: TextVariant;
  color?: string;
  center?: boolean;
  mono?: boolean;
  children?: ReactNode;
  style?: StyleProp<TextStyle>;
}

export function AppText({
  variant = 'body',
  color,
  center = false,
  mono = false,
  style,
  children,
  maxFontSizeMultiplier = 2,
  ...rest
}: AppTextProps) {
  const theme = useTheme();
  const typographyStyle = typography[variant];
  return (
    <Text
      {...rest}
      maxFontSizeMultiplier={maxFontSizeMultiplier}
      allowFontScaling
      style={[
        typographyStyle,
        { color: color ?? theme.colors.text },
        mono ? { fontFamily: theme.fonts.mono } : null,
        center ? { textAlign: 'center' } : null,
        style,
      ]}
    >
      {children}
    </Text>
  );
}

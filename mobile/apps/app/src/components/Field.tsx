import { forwardRef, type ComponentRef, type ReactNode } from 'react';
import {
  StyleSheet,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type ViewStyle,
} from 'react-native';

import { useTheme } from '../theme';
import { AppText } from './Text';

export interface FieldProps extends Omit<TextInputProps, 'style'> {
  label?: string;
  hint?: string;
  error?: string;
  containerStyle?: StyleProp<ViewStyle>;
  right?: ReactNode;
}

export const Field = forwardRef<ComponentRef<typeof TextInput>, FieldProps>(function Field(
  { label, hint, error, containerStyle, right, ...inputProps },
  ref,
) {
  const theme = useTheme();
  return (
    <View style={[{ gap: 6 }, containerStyle]}>
      {label !== undefined ? (
        <AppText variant="label" color={theme.colors.textMuted}>
          {label}
        </AppText>
      ) : null}
      <View
        style={[
          styles.inputWrap,
          {
            backgroundColor: theme.colors.input,
            borderColor: error !== undefined ? theme.colors.danger : theme.colors.border,
            borderRadius: theme.radius.md,
          },
        ]}
      >
        <TextInput
          ref={ref}
          {...inputProps}
          accessibilityLabel={inputProps.accessibilityLabel ?? label}
          allowFontScaling
          maxFontSizeMultiplier={2}
          placeholderTextColor={theme.colors.textMuted}
          selectionColor={theme.colors.primary}
          style={[
            styles.input,
            {
              color: theme.colors.text,
              fontFamily: inputProps.multiline ? theme.fonts.regular : undefined,
            },
            inputProps.multiline ? styles.multiline : null,
          ]}
        />
        {right}
      </View>
      {error !== undefined ? (
        <AppText variant="caption" color={theme.colors.danger} accessibilityLiveRegion="polite">
          {error}
        </AppText>
      ) : hint !== undefined ? (
        <AppText variant="caption" color={theme.colors.textMuted}>
          {hint}
        </AppText>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  inputWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    paddingHorizontal: 12,
    minHeight: 48,
  },
  input: {
    flex: 1,
    paddingVertical: 12,
    fontSize: 15,
  },
  multiline: {
    minHeight: 104,
    textAlignVertical: 'top',
  },
});

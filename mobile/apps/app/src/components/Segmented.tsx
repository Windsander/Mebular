import { Pressable, ScrollView, StyleSheet, View } from 'react-native';

import { useTheme } from '../theme';
import { AppText } from './Text';

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  accessibilityLabel,
  compact = false,
}: {
  options: ReadonlyArray<SegmentOption<T>>;
  value: T;
  onChange: (value: T) => void;
  accessibilityLabel?: string;
  compact?: boolean;
}) {
  const theme = useTheme();
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      contentContainerStyle={[
        styles.row,
        {
          backgroundColor: theme.colors.surfaceAlt,
          borderRadius: theme.radius.md,
          padding: 3,
        },
      ]}
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="radiogroup"
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            onPress={() => onChange(option.value)}
            disabled={option.disabled}
            accessibilityRole="radio"
            accessibilityLabel={option.label}
            accessibilityState={{ selected, disabled: option.disabled === true, checked: selected }}
            style={[
              styles.segment,
              compact ? styles.compact : null,
              {
                backgroundColor: selected ? theme.colors.surface : 'transparent',
                borderRadius: theme.radius.sm,
                opacity: option.disabled ? 0.45 : 1,
              },
            ]}
          >
            <AppText
              variant="label"
              color={selected ? theme.colors.text : theme.colors.textMuted}
              maxFontSizeMultiplier={2}
            >
              {option.label}
            </AppText>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignSelf: 'flex-start', gap: 2 },
  segment: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 14 },
  compact: { minHeight: 44, paddingHorizontal: 11 },
});

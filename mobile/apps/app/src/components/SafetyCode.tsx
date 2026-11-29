import * as Clipboard from 'expo-clipboard';
import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';

import { t, type Locale } from '../i18n';
import { useTheme } from '../theme';
import { AppText } from './Text';

/**
 * Fingerprints are long internal values. The main path shows a short 4×4 code
 * so two people can compare it out loud; the full value stays available under
 * an explicit expand action.
 */
export function SafetyCode({
  value,
  locale,
  defaultExpanded = false,
}: {
  value: string;
  locale: Locale;
  defaultExpanded?: boolean;
}) {
  const theme = useTheme();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [copied, setCopied] = useState(false);
  const groups = value.toLowerCase().replace(/[^0-9a-f]/g, '').match(/.{1,4}/g) ?? [];
  const short = groups.slice(0, 4).join('-');
  const full = groups.slice(0, 8).join('-');

  const copy = async () => {
    await Clipboard.setStringAsync(full);
    setCopied(true);
  };

  return (
    <View style={{ gap: 6 }}>
      <AppText
        variant="body"
        mono
        selectable
        accessibilityLabel={`${t(locale, 'access.safetyCode')}: ${(expanded ? full : short)
          .split('-')
          .join(' ')}`}
      >
        {expanded ? full : short}
      </AppText>
      <View style={styles.actions}>
        <Pressable
          onPress={() => setExpanded((current) => !current)}
          accessibilityRole="button"
          accessibilityLabel={t(locale, expanded ? 'common.showLess' : 'access.showFullCode')}
          hitSlop={8}
          style={styles.action}
        >
          <AppText variant="caption" color={theme.colors.primary}>
            {t(locale, expanded ? 'common.showLess' : 'common.showFull')}
          </AppText>
        </Pressable>
        <Pressable
          onPress={() => void copy()}
          accessibilityRole="button"
          accessibilityLabel={t(locale, 'access.copyCode')}
          hitSlop={8}
          style={styles.action}
        >
          <AppText variant="caption" color={theme.colors.primary}>
            {t(locale, copied ? 'common.copied' : 'common.copy')}
          </AppText>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: 'row', gap: 20 },
  action: { minHeight: 44, justifyContent: 'center' },
});

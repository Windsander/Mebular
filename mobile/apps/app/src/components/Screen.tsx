import type { ReactNode } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useTheme } from '../theme';
import { AppText } from './Text';

export function Screen({
  title,
  subtitle,
  right,
  children,
  scroll = true,
  headerExtra,
  contentStyle,
}: {
  title: string;
  subtitle?: string;
  right?: ReactNode;
  children: ReactNode;
  scroll?: boolean;
  headerExtra?: ReactNode;
  contentStyle?: StyleProp<ViewStyle>;
}) {
  const theme = useTheme();
  const content = (
    <View style={{ gap: theme.spacing(4) }}>
      {headerExtra}
      {children}
    </View>
  );
  return (
    <SafeAreaView edges={['top']} style={[styles.safe, { backgroundColor: theme.colors.background }]}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={[styles.header, { paddingHorizontal: theme.spacing(5) }]}>
          <View style={styles.headerText}>
            <AppText variant="display" accessibilityRole="header">
              {title}
            </AppText>
            {subtitle !== undefined ? (
              <AppText variant="body" color={theme.colors.textMuted}>
                {subtitle}
              </AppText>
            ) : null}
          </View>
          {right}
        </View>
        {scroll ? (
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={[
              styles.content,
              {
                paddingHorizontal: theme.spacing(5),
                paddingBottom: theme.spacing(28),
              },
              contentStyle,
            ]}
            showsVerticalScrollIndicator={false}
          >
            {content}
          </ScrollView>
        ) : (
          <View style={[styles.flex, { paddingHorizontal: theme.spacing(5) }]}>{content}</View>
        )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1 },
  flex: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
    paddingTop: 10,
    paddingBottom: 18,
  },
  headerText: { flex: 1, gap: 4 },
  content: { gap: 16 },
});

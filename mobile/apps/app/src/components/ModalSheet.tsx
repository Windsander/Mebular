import { Ionicons } from '@expo/vector-icons';
import type { ReactNode } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { getLocales } from 'expo-localization';

import { resolveLocale, t } from '../i18n';
import { useTheme } from '../theme';
import { AppText } from './Text';

export function ModalSheet({
  visible,
  title,
  onClose,
  children,
  footer,
  accessibilityLabel,
}: {
  visible: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  accessibilityLabel?: string;
}) {
  const theme = useTheme();
  const locale = resolveLocale('system', getLocales()[0]?.languageCode ?? undefined);
  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent
      onRequestClose={onClose}
      accessibilityViewIsModal
    >
      <View style={[styles.root, { backgroundColor: theme.colors.overlay }]}>
        <Pressable style={styles.backdrop} onPress={onClose} accessibilityLabel={t(locale, 'a11y.close')} />
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={styles.keyboard}
        >
          <SafeAreaView
            edges={['bottom']}
            style={[
              styles.sheet,
              {
                backgroundColor: theme.colors.background,
                borderColor: theme.colors.border,
                borderTopLeftRadius: theme.radius.lg + 6,
                borderTopRightRadius: theme.radius.lg + 6,
              },
            ]}
            accessibilityLabel={accessibilityLabel}
          >
            <View style={[styles.handle, { backgroundColor: theme.colors.border }]} />
            <View style={[styles.header, { paddingHorizontal: theme.spacing(5) }]}>
              <AppText variant="title" accessibilityRole="header" style={styles.title}>
                {title}
              </AppText>
              <Pressable
                onPress={onClose}
                accessibilityRole="button"
                accessibilityLabel={t(locale, 'a11y.close')}
                hitSlop={10}
                style={[styles.close, { backgroundColor: theme.colors.surfaceAlt }]}
              >
                <Ionicons name="close" size={20} color={theme.colors.text} />
              </Pressable>
            </View>
            <ScrollView
              keyboardShouldPersistTaps="handled"
              contentContainerStyle={[
                styles.content,
                { paddingHorizontal: theme.spacing(5), paddingBottom: theme.spacing(8) },
              ]}
              showsVerticalScrollIndicator={false}
            >
              <View style={{ gap: theme.spacing(4) }}>{children}</View>
            </ScrollView>
            {footer !== undefined ? (
              <View style={[styles.footer, { borderColor: theme.colors.border, paddingHorizontal: theme.spacing(5) }]}>
                {footer}
              </View>
            ) : null}
          </SafeAreaView>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  backdrop: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  keyboard: { maxHeight: '92%' },
  sheet: { borderWidth: 1, borderBottomWidth: 0, maxHeight: '100%' },
  handle: { width: 38, height: 4, borderRadius: 2, alignSelf: 'center', marginTop: 8 },
  header: { flexDirection: 'row', alignItems: 'center', paddingTop: 14, paddingBottom: 12, gap: 10 },
  title: { flex: 1 },
  close: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  content: { paddingTop: 4 },
  footer: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 12, gap: 10 },
});

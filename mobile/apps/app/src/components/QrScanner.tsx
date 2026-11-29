import { Ionicons } from '@expo/vector-icons';
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from 'expo-camera';
import { useEffect, useState } from 'react';
import { Linking, Pressable, StyleSheet, View } from 'react-native';

import type { Locale } from '../i18n';
import { t } from '../i18n';
import { useTheme } from '../theme';
import { Button } from './Button';
import { AppText } from './Text';

export function QrScanner({
  active,
  onScanned,
  locale,
  hint,
  resetKey = 0,
}: {
  active: boolean;
  onScanned: (value: string) => void;
  locale: Locale;
  hint: string;
  resetKey?: number;
}) {
  const theme = useTheme();
  const [permission, requestPermission] = useCameraPermissions();
  const [torch, setTorch] = useState(false);
  const [locked, setLocked] = useState(false);

  useEffect(() => {
    if (active) setLocked(false);
  }, [active, resetKey]);

  if (permission === null) {
    return (
      <View style={[styles.placeholder, { backgroundColor: theme.colors.surfaceAlt }]}>
        <AppText variant="body" color={theme.colors.textMuted}>
          {t(locale, 'common.loading')}
        </AppText>
      </View>
    );
  }

  if (!permission.granted) {
    return (
      <View
        style={[
          styles.placeholder,
          { backgroundColor: theme.colors.surfaceAlt, borderColor: theme.colors.border },
        ]}
      >
        <Ionicons name="camera-outline" size={28} color={theme.colors.primary} />
        <AppText variant="heading" center>
          {t(locale, 'camera.deniedTitle')}
        </AppText>
        <AppText variant="body" color={theme.colors.textMuted} center>
          {t(locale, 'camera.deniedBody')}
        </AppText>
        {permission.canAskAgain ? (
          <Button title={t(locale, 'camera.permission')} onPress={() => void requestPermission()} />
        ) : (
          <Button title={t(locale, 'camera.permission')} onPress={() => void Linking.openSettings()} />
        )}
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <CameraView
        style={StyleSheet.absoluteFill}
        facing="back"
        enableTorch={torch}
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        onBarcodeScanned={
          active && !locked
            ? (result: BarcodeScanningResult) => {
                if (typeof result.data !== 'string' || result.data.length === 0) return;
                setLocked(true);
                onScanned(result.data);
              }
            : undefined
        }
        accessibilityLabel={t(locale, 'a11y.scanner')}
      />
      <View pointerEvents="none" style={styles.overlay}>
        <View style={[styles.frame, { borderColor: theme.colors.primary }]} />
        <View style={[styles.instruction, { backgroundColor: 'rgba(0,0,0,0.72)' }]}>
          <AppText variant="caption" color="#FFFFFF" center>
            {hint}
          </AppText>
        </View>
      </View>
      <Pressable
        onPress={() => setTorch((value) => !value)}
        accessibilityRole="button"
        accessibilityLabel={t(locale, 'a11y.torch')}
        accessibilityState={{ selected: torch }}
        style={[styles.torch, { backgroundColor: 'rgba(0,0,0,0.72)' }]}
      >
        <Ionicons name={torch ? 'flash' : 'flash-off'} size={18} color="#FFFFFF" />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    aspectRatio: 1,
    width: '100%',
    borderRadius: 20,
    overflow: 'hidden',
    backgroundColor: '#000000',
    justifyContent: 'center',
  },
  placeholder: {
    minHeight: 260,
    borderWidth: 1,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
    gap: 10,
  },
  overlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 16,
  },
  frame: { width: '62%', aspectRatio: 1, borderWidth: 2, borderRadius: 18 },
  instruction: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 10, maxWidth: '82%' },
  torch: {
    position: 'absolute',
    right: 12,
    bottom: 12,
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

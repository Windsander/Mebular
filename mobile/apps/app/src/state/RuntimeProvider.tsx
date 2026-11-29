import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { AppState, View } from 'react-native';
import { getLocales } from 'expo-localization';

import {
  installNotificationHandler,
  consumeInitialNotification,
  setNotificationLocale,
} from '../push/notifications';
import { MobileRuntime, type RuntimeSnapshot } from '../services/runtime';
import { ThemeProvider, useTheme } from '../theme';
import { AppText } from '../components/Text';
import { Button } from '../components/Button';
import { resolveLocale, t, type Locale } from '../i18n';

interface AppContextValue {
  runtime: MobileRuntime;
  snapshot: RuntimeSnapshot;
  locale: Locale;
  refresh: () => void;
}

const AppContext = createContext<AppContextValue | null>(null);

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (value === null) throw new Error('useApp must be used inside RuntimeProvider');
  return value;
}

export function RuntimeProvider({ children }: { children: ReactNode }) {
  const [runtime, setRuntime] = useState<MobileRuntime | null>(null);
  const [snapshot, setSnapshot] = useState<RuntimeSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    setError(null);
    setRuntime(null);
    setSnapshot(null);
    MobileRuntime.create()
      .then((created) => {
        if (cancelled) return;
        setRuntime(created);
        setSnapshot(created.snapshot());
        unsubscribe = created.subscribe(() => setSnapshot(created.snapshot()));
        installNotificationHandler();
        void consumeInitialNotification().then((messageId) => {
          if (messageId !== null) void created.handlePushWake(messageId);
        });
      })
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : 'Runtime initialization failed');
        }
      });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [reloadKey]);

  useEffect(() => {
    if (runtime === null) return;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void runtime.refresh().catch(() => undefined);
      }
    });
    return () => subscription.remove();
  }, [runtime]);

  const locale = useMemo<Locale>(() => {
    const systemLanguage = getLocales()[0]?.languageCode ?? undefined;
    return resolveLocale(snapshot?.settings.language ?? 'system', systemLanguage);
  }, [snapshot?.settings.language]);

  useEffect(() => {
    setNotificationLocale(locale);
  }, [locale]);

  if (error !== null) {
    return (
      <ThemeProvider setting="system">
        <FatalScreen message={error} onRetry={() => setReloadKey((value) => value + 1)} />
      </ThemeProvider>
    );
  }

  if (runtime === null || snapshot === null) {
    return (
      <ThemeProvider setting="system">
        <LoadingScreen />
      </ThemeProvider>
    );
  }

  return (
    <AppContext.Provider
      value={{
        runtime,
        snapshot,
        locale,
        refresh: () => setSnapshot(runtime.snapshot()),
      }}
    >
      <ThemeProvider setting={snapshot.settings.theme}>{children}</ThemeProvider>
    </AppContext.Provider>
  );
}

function LoadingScreen() {
  const theme = useTheme();
  const locale = resolveLocale('system', getLocales()[0]?.languageCode ?? undefined);
  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.background, alignItems: 'center', justifyContent: 'center', gap: 12 }}>
      <AppText variant="title">{t(locale, 'common.loading')}</AppText>
    </View>
  );
}

function FatalScreen({ message, onRetry }: { message: string; onRetry: () => void }) {
  const theme = useTheme();
  const locale = resolveLocale('system', getLocales()[0]?.languageCode ?? undefined);
  return (
    <View
      style={{
        flex: 1,
        backgroundColor: theme.colors.background,
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        gap: 12,
      }}
    >
      <AppText variant="title" center>
        {t(locale, 'fatal.title')}
      </AppText>
      <AppText variant="body" center color={theme.colors.textMuted}>
        {t(locale, 'fatal.body')}
      </AppText>
      <AppText variant="caption" center color={theme.colors.textMuted}>
        {message}
      </AppText>
      <Button title={t(locale, 'common.retry')} onPress={onRetry} />
    </View>
  );
}

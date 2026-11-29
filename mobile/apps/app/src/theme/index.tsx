import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { Platform, useColorScheme } from 'react-native';

import type { ThemeSetting } from '../core/models';

export type ThemeMode = 'light' | 'dark';

export interface Theme {
  mode: ThemeMode;
  colors: {
    background: string;
    surface: string;
    surfaceAlt: string;
    text: string;
    textMuted: string;
    border: string;
    primary: string;
    onPrimary: string;
    accent: string;
    success: string;
    warning: string;
    danger: string;
    info: string;
    overlay: string;
    input: string;
    tabBar: string;
  };
  radius: {
    sm: number;
    md: number;
    lg: number;
    pill: number;
  };
  spacing: (value: number) => number;
  fonts: {
    regular: string | undefined;
    mono: string | undefined;
  };
}

const light: Theme = {
  mode: 'light',
  colors: {
    background: '#F2F6F5',
    surface: '#FFFFFF',
    surfaceAlt: '#E8F0EE',
    text: '#10201E',
    textMuted: '#526863',
    border: '#C9D8D4',
    primary: '#0B6E69',
    onPrimary: '#FFFFFF',
    accent: '#8A4A12',
    success: '#176B49',
    warning: '#6F4A00',
    danger: '#9E3232',
    info: '#205B7A',
    overlay: 'rgba(8, 20, 18, 0.52)',
    input: '#F7FAF9',
    tabBar: '#FFFFFF',
  },
  radius: { sm: 8, md: 14, lg: 20, pill: 999 },
  spacing: (value) => value * 4,
  fonts: { regular: undefined, mono: Platform.select({ ios: 'Menlo', android: 'monospace' }) },
};

const dark: Theme = {
  mode: 'dark',
  colors: {
    background: '#07110F',
    surface: '#0E1A17',
    surfaceAlt: '#152521',
    text: '#E7F0ED',
    textMuted: '#9AAFAB',
    border: '#233630',
    primary: '#5AD3C8',
    onPrimary: '#04201D',
    accent: '#F0A45E',
    success: '#5BC89A',
    warning: '#E0B35C',
    danger: '#F07F7F',
    info: '#7EB8D9',
    overlay: 'rgba(0, 0, 0, 0.64)',
    input: '#0A1513',
    tabBar: '#0B1613',
  },
  radius: { sm: 8, md: 14, lg: 20, pill: 999 },
  spacing: (value) => value * 4,
  fonts: { regular: undefined, mono: Platform.select({ ios: 'Menlo', android: 'monospace' }) },
};

const ThemeContext = createContext<Theme>(light);

export function ThemeProvider({ setting, children }: { setting: ThemeSetting; children: ReactNode }) {
  const system = useColorScheme();
  const mode: ThemeMode =
    setting === 'light' ? 'light' : setting === 'dark' ? 'dark' : system === 'dark' ? 'dark' : 'light';
  const value = useMemo(() => (mode === 'dark' ? dark : light), [mode]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): Theme {
  return useContext(ThemeContext);
}

export const typography = {
  display: { fontSize: 28, lineHeight: 34, fontWeight: '700' as const },
  title: { fontSize: 21, lineHeight: 27, fontWeight: '700' as const },
  heading: { fontSize: 17, lineHeight: 23, fontWeight: '600' as const },
  body: { fontSize: 15, lineHeight: 22, fontWeight: '400' as const },
  label: { fontSize: 13, lineHeight: 18, fontWeight: '600' as const },
  caption: { fontSize: 12, lineHeight: 17, fontWeight: '400' as const },
  mono: { fontSize: 13, lineHeight: 20, fontWeight: '400' as const },
};

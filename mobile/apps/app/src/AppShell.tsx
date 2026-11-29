import { Ionicons } from '@expo/vector-icons';
import { useState, type ComponentProps } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { actionableAccess } from './core/labels';
import { activeTasks } from './core/taskState';
import { t } from './i18n';
import { useApp } from './state/RuntimeProvider';
import type { TabKey } from './state/navigation';
import { useTheme } from './theme';
import { AppText } from './components/Text';
import { NetworkPicker } from './components/NetworkPicker';
import { PairingModal } from './screens/PairingModal';
import { HomeScreen } from './screens/HomeScreen';
import { NetworksScreen } from './screens/NetworksScreen';
import { AccessScreen } from './screens/AccessScreen';
import { TasksScreen } from './screens/TasksScreen';
import { SettingsScreen } from './screens/SettingsScreen';

const TABS: Array<{
  key: TabKey;
  labelKey: 'nav.networks' | 'nav.home' | 'nav.accessShort' | 'nav.tasks' | 'nav.settings';
  icon: ComponentProps<typeof Ionicons>['name'];
  activeIcon: ComponentProps<typeof Ionicons>['name'];
}> = [
  { key: 'networks', labelKey: 'nav.networks', icon: 'globe-outline', activeIcon: 'globe' },
  { key: 'home', labelKey: 'nav.home', icon: 'home-outline', activeIcon: 'home' },
  { key: 'access', labelKey: 'nav.accessShort', icon: 'shield-checkmark-outline', activeIcon: 'shield-checkmark' },
  { key: 'tasks', labelKey: 'nav.tasks', icon: 'layers-outline', activeIcon: 'layers' },
  { key: 'settings', labelKey: 'nav.settings', icon: 'settings-outline', activeIcon: 'settings' },
];

export function AppShell() {
  const { runtime, snapshot, locale } = useApp();
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<TabKey>('home');
  const [pairingVisible, setPairingVisible] = useState(false);
  const [pickerVisible, setPickerVisible] = useState(false);
  const [accessScanRequest, setAccessScanRequest] = useState(0);
  const [taskToOpen, setTaskToOpen] = useState<string | undefined>(undefined);
  const pendingCount = actionableAccess(snapshot.access).length;
  const taskCount = activeTasks(snapshot.tasks).length;

  const navigation = {
    onNavigate: (next: TabKey) => setTab(next),
    onOpenPairing: () => setPairingVisible(true),
    onOpenNetworks: () => setTab('networks'),
    onOpenNetworkPicker: () => setPickerVisible(true),
    onScanAccess: () => {
      setTab('access');
      setAccessScanRequest((value) => value + 1);
    },
    onOpenTask: (localId: string) => {
      setTaskToOpen(localId);
      setTab('tasks');
    },
  };

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.background }]}>
      <StatusBar style={theme.mode === 'dark' ? 'light' : 'dark'} />
      <View style={styles.content}>
        <View style={[styles.screen, tab === 'networks' ? null : styles.hidden]}>
          <NetworksScreen {...navigation} />
        </View>
        <View style={[styles.screen, tab === 'home' ? null : styles.hidden]}>
          <HomeScreen {...navigation} />
        </View>
        <View style={[styles.screen, tab === 'access' ? null : styles.hidden]}>
          <AccessScreen
            {...navigation}
            scanRequest={accessScanRequest}
            onScanRequestHandled={() => undefined}
          />
        </View>
        <View style={[styles.screen, tab === 'tasks' ? null : styles.hidden]}>
          <TasksScreen
            {...navigation}
            openTaskId={taskToOpen}
            onOpenTaskHandled={() => setTaskToOpen(undefined)}
          />
        </View>
        <View style={[styles.screen, tab === 'settings' ? null : styles.hidden]}>
          <SettingsScreen {...navigation} />
        </View>
      </View>
      <View
        style={[
          styles.tabBar,
          {
            backgroundColor: theme.colors.tabBar,
            borderTopColor: theme.colors.border,
            paddingBottom: Math.max(insets.bottom, 8),
          },
        ]}
        accessibilityRole="tablist"
        accessibilityLabel={t(locale, 'a11y.tabBar')}
      >
        {TABS.map((item) => {
          const selected = tab === item.key;
          const badge =
            item.key === 'access' ? pendingCount : item.key === 'tasks' ? taskCount : 0;
          return (
            <Pressable
              key={item.key}
              onPress={() => setTab(item.key)}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              accessibilityLabel={
                badge > 0
                  ? `${t(locale, item.labelKey)} · ${t(locale, item.key === 'tasks' ? 'a11y.taskBadge' : 'a11y.pendingBadge', { count: badge })}`
                  : t(locale, item.labelKey)
              }
              style={styles.tab}
            >
              <View>
                <Ionicons
                  name={selected ? item.activeIcon : item.icon}
                  size={22}
                  color={selected ? theme.colors.primary : theme.colors.textMuted}
                />
                {badge > 0 ? (
                  <View style={[styles.badge, { backgroundColor: theme.colors.primary }]}>
                    <AppText
                      variant="caption"
                      color={theme.colors.onPrimary}
                      style={styles.badgeText}
                      maxFontSizeMultiplier={2}
                    >
                      {badge > 9 ? '9+' : String(badge)}
                    </AppText>
                  </View>
                ) : null}
              </View>
              <AppText
                variant="caption"
                color={selected ? theme.colors.primary : theme.colors.textMuted}
                maxFontSizeMultiplier={2}
                numberOfLines={1}
                style={styles.tabLabel}
              >
                {t(locale, item.labelKey)}
              </AppText>
            </Pressable>
          );
        })}
      </View>

      <NetworkPicker
        visible={pickerVisible}
        networks={snapshot.networks}
        activeNetworkId={snapshot.activeNetworkId}
        connections={snapshot.connections}
        locale={locale}
        onSelect={(networkId) => {
          setPickerVisible(false);
          void runtime.selectNetwork(networkId).catch(() => undefined);
        }}
        onPair={() => {
          setPickerVisible(false);
          setPairingVisible(true);
        }}
        onClose={() => setPickerVisible(false)}
      />

      <PairingModal
        visible={pairingVisible}
        onClose={() => setPairingVisible(false)}
        onPaired={() => {
          setTab('home');
          setPairingVisible(false);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  content: { flex: 1 },
  screen: { flex: 1 },
  hidden: { display: 'none' },
  tabBar: {
    flexDirection: 'row',
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 6,
    paddingHorizontal: 4,
  },
  tab: { flex: 1, alignItems: 'center', gap: 3, minHeight: 48, justifyContent: 'center' },
  tabLabel: { fontSize: 11, lineHeight: 14 },
  badge: {
    position: 'absolute',
    top: -4,
    right: -10,
    minWidth: 15,
    height: 15,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 3,
  },
  badgeText: { fontSize: 9, lineHeight: 11, fontWeight: '700' },
});

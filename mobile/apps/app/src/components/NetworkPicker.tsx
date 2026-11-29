import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, View } from 'react-native';

import type { NetworkView } from '../core/models';
import type { ConnectionSnapshot } from '../core/types';
import { t, type Locale } from '../i18n';
import { useTheme } from '../theme';
import { Button } from './Button';
import { ModalSheet } from './ModalSheet';
import { AppText } from './Text';
import { ConnectionPill } from './StatusPill';

export function NetworkPicker({
  visible,
  networks,
  activeNetworkId,
  connections,
  locale,
  onSelect,
  onPair,
  onClose,
}: {
  visible: boolean;
  networks: NetworkView[];
  activeNetworkId?: string;
  connections: Record<string, ConnectionSnapshot>;
  locale: Locale;
  onSelect: (networkId: string) => void;
  onPair: () => void;
  onClose: () => void;
}) {
  const theme = useTheme();
  return (
    <ModalSheet visible={visible} title={t(locale, 'nav.networks')} onClose={onClose}>
      <View style={{ gap: theme.spacing(3) }}>
        {networks.map((network) => {
          const active = network.id === activeNetworkId;
          return (
            <View
              key={network.id}
              style={[
                styles.row,
                {
                  borderColor: active ? theme.colors.primary : theme.colors.border,
                  backgroundColor: active ? `${theme.colors.primary}12` : theme.colors.surface,
                  borderRadius: theme.radius.md,
                },
              ]}
            >
              <View style={styles.text}>
                <AppText variant="heading" numberOfLines={1}>
                  {network.name}
                </AppText>
                <AppText variant="caption" color={theme.colors.textMuted} mono numberOfLines={1}>
                  {network.fingerprint}
                </AppText>
              </View>
              <ConnectionPill locale={locale} connection={connections[network.id] ?? { state: 'unreachable', compatibility: 'unknown' }} />
              {active ? (
                <Ionicons name="checkmark-circle" size={22} color={theme.colors.primary} />
              ) : (
                <Button
                  title={t(locale, 'networks.makeActive')}
                  variant="secondary"
                  onPress={() => onSelect(network.id)}
                />
              )}
            </View>
          );
        })}
      </View>
      <Button title={t(locale, 'networks.pairAnother')} variant="secondary" icon="add" onPress={onPair} />
    </ModalSheet>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, padding: 12, gap: 10 },
  text: { flex: 1, gap: 2 },
});

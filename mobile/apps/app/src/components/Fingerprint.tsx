import { StyleSheet } from 'react-native';

import { AppText } from './Text';

export function Fingerprint({
  value,
  size = 'body',
  color,
}: {
  value: string;
  size?: 'body' | 'caption';
  color?: string;
}) {
  return (
    <AppText mono selectable variant={size} color={color} style={styles.text}>
      {value}
    </AppText>
  );
}

const styles = StyleSheet.create({
  text: { letterSpacing: 0.7 },
});

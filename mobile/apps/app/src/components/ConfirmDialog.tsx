import { View } from 'react-native';

import { useTheme } from '../theme';
import { Button } from './Button';
import { ModalSheet } from './ModalSheet';
import { AppText } from './Text';

export function ConfirmDialog({
  visible,
  title,
  body,
  confirmLabel,
  cancelLabel,
  destructive = false,
  onConfirm,
  onCancel,
}: {
  visible: boolean;
  title: string;
  body: string;
  confirmLabel: string;
  cancelLabel: string;
  destructive?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const theme = useTheme();
  return (
    <ModalSheet
      visible={visible}
      title={title}
      onClose={onCancel}
      footer={
        <View style={{ flexDirection: 'row', gap: theme.spacing(3) }}>
          <Button title={cancelLabel} variant="secondary" onPress={onCancel} style={{ flex: 1 }} />
          <Button
            title={confirmLabel}
            variant={destructive ? 'danger' : 'primary'}
            onPress={onConfirm}
            style={{ flex: 1 }}
          />
        </View>
      }
    >
      <AppText variant="body" color={theme.colors.textMuted}>
        {body}
      </AppText>
    </ModalSheet>
  );
}

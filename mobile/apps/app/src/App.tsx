import { SafeAreaProvider } from 'react-native-safe-area-context';

import { AppShell } from './AppShell';
import { installNotificationHandler } from './push/notifications';
import { RuntimeProvider } from './state/RuntimeProvider';

// Defines the background notification task in global scope and installs the
// foreground handler. The app deliberately shows only generic notification
// text; content is pulled end-to-end encrypted.
installNotificationHandler();

export default function App() {
  return (
    <SafeAreaProvider>
      <RuntimeProvider>
        <AppShell />
      </RuntimeProvider>
    </SafeAreaProvider>
  );
}

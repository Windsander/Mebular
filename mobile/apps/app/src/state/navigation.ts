export type TabKey = 'networks' | 'home' | 'access' | 'tasks' | 'settings';

export interface ScreenNavigation {
  onNavigate: (tab: TabKey) => void;
  onOpenPairing: () => void;
  onOpenNetworks: () => void;
  onOpenNetworkPicker?: () => void;
  onScanAccess?: () => void;
  onOpenTask?: (localId: string) => void;
}

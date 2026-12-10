import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import type { HistoryReference } from '@/api/history';
import type { CreationAssetSaveRequest } from './creationAssetPanelModel';

export interface GlobalAssetPanelBridge {
  onHistoryReference: (items: HistoryReference[], placeOnCanvas?: boolean) => Promise<void>;
  onSubject?: (token: string) => void;
  saveRequest?: CreationAssetSaveRequest | null;
  onSaveRequestHandled?: (requestId: string) => void;
  openLibrary?: boolean;
  onCloseExtra?: () => void;
}

export interface ExternalAssetPanelHost {
  open: boolean;
  toggle: () => void;
}

interface AssetPanelContextValue {
  open: boolean;
  /** 当前界面（含画布自管实例）的资产库展开态，供顶栏与侧栏图标高亮同步。 */
  activeOpen: boolean;
  mountKey: number;
  setOpen: (next: boolean | ((current: boolean) => boolean)) => void;
  toggle: () => void;
  openPanel: (options?: { remount?: boolean }) => void;
  closePanel: () => void;
  bridge: GlobalAssetPanelBridge | null;
  registerBridge: (bridge: GlobalAssetPanelBridge | null) => void;
  registerExternalHost: (host: ExternalAssetPanelHost | null) => void;
}

const AssetPanelContext = createContext<AssetPanelContextValue | null>(null);

export function AssetPanelProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const [mountKey, setMountKey] = useState(0);
  const [bridge, setBridge] = useState<GlobalAssetPanelBridge | null>(null);
  const [externalHost, setExternalHost] = useState<ExternalAssetPanelHost | null>(null);

  const toggle = useCallback(() => {
    if (externalHost) {
      externalHost.toggle();
      return;
    }
    setOpen(current => !current);
  }, [externalHost]);

  const openPanel = useCallback((options?: { remount?: boolean }) => {
    if (options?.remount) setMountKey(current => current + 1);
    setOpen(true);
  }, []);

  const closePanel = useCallback(() => {
    setOpen(false);
  }, []);

  const registerBridge = useCallback((next: GlobalAssetPanelBridge | null) => {
    setBridge(next);
  }, []);

  const registerExternalHost = useCallback((next: ExternalAssetPanelHost | null) => {
    setExternalHost(next);
  }, []);

  const activeOpen = externalHost ? externalHost.open : open;

  const value = useMemo<AssetPanelContextValue>(
    () => ({ open, activeOpen, mountKey, setOpen, toggle, openPanel, closePanel, bridge, registerBridge, registerExternalHost }),
    [open, activeOpen, mountKey, toggle, openPanel, closePanel, bridge, registerBridge, registerExternalHost],
  );

  return <AssetPanelContext.Provider value={value}>{children}</AssetPanelContext.Provider>;
}

export function useGlobalAssetPanel() {
  return useContext(AssetPanelContext);
}

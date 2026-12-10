import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { AppIcon } from '@/components/ui/icons';

export interface ToolSidebarAction {
  id: string;
  label: string;
  hint: string;
  icon: AppIcon;
  active?: boolean;
  onClick: () => void;
}

export interface ToolSidebarMenuItem {
  id: string;
  label: string;
  icon?: AppIcon;
  destructive?: boolean;
  separatorBefore?: boolean;
  onSelect: () => void;
}

export interface ToolSidebarChrome {
  toolId: string;
  title: string;
  version?: string | null;
  originText?: string | null;
  onClearOrigin?: () => void;
  actions: readonly ToolSidebarAction[];
  menuItems?: readonly ToolSidebarMenuItem[];
  menuLabel?: string;
}

interface ToolChromeContextValue {
  chrome: ToolSidebarChrome | null;
  registerChrome: (chrome: ToolSidebarChrome) => void;
  clearChrome: (toolId: string) => void;
}

const ToolChromeContext = createContext<ToolChromeContextValue | null>(null);

export function ToolChromeProvider({ children }: { children: ReactNode }) {
  const [chrome, setChrome] = useState<ToolSidebarChrome | null>(null);

  const registerChrome = useCallback((next: ToolSidebarChrome) => {
    setChrome(next);
  }, []);

  const clearChrome = useCallback((toolId: string) => {
    setChrome(current => (current?.toolId === toolId ? null : current));
  }, []);

  const value = useMemo<ToolChromeContextValue>(
    () => ({ chrome, registerChrome, clearChrome }),
    [chrome, registerChrome, clearChrome],
  );

  return (
    <ToolChromeContext.Provider value={value}>
      {children}
    </ToolChromeContext.Provider>
  );
}

export function useToolChrome(): ToolSidebarChrome | null {
  return useContext(ToolChromeContext)?.chrome ?? null;
}

/** 专注布局工具在激活时将自身上下文操作注册到 56px 左侧窄轨；切离或卸载时自动注销。 */
export function useRegisterToolChrome(toolId: string, chrome: ToolSidebarChrome | null) {
  const ctx = useContext(ToolChromeContext);
  const registerChrome = ctx?.registerChrome;
  const clearChrome = ctx?.clearChrome;

  useEffect(() => {
    if (!registerChrome || !clearChrome) return;
    if (chrome) {
      registerChrome(chrome);
    } else {
      clearChrome(toolId);
    }
    return () => clearChrome(toolId);
  }, [toolId, chrome, registerChrome, clearChrome]);
}

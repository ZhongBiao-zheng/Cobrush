import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { loadUiPrefs, saveUiPref, UI_PREF_KEYS } from '@/lib/uiPrefs';

export type NavMode = 'top' | 'sidebar';

const LOCAL_STORAGE_KEY = 'atelier:nav-mode';
const DESKTOP_MEDIA_QUERY = '(min-width: 768px)';

/** 顶栏 / 侧边模式变更事件：通知资产面板边界、只读接管胶囊等独立浮层立即重算位置。 */
export const NAV_MODE_CHANGED = 'atelier:nav-mode-changed';

function isNavMode(value: unknown): value is NavMode {
  return value === 'top' || value === 'sidebar';
}

export function loadNavMode(): NavMode {
  if (typeof window === 'undefined') return 'top';
  try {
    const raw = window.localStorage.getItem(LOCAL_STORAGE_KEY);
    return isNavMode(raw) ? raw : 'top';
  } catch {
    return 'top';
  }
}

function saveNavModeLocal(mode: NavMode) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCAL_STORAGE_KEY, mode);
  } catch {
    // 隐私模式或存储受限时忽略本机镜像写入。
  }
}

function queryDesktopViewport(): boolean {
  if (typeof window === 'undefined') return true;
  if (typeof window.matchMedia === 'function') {
    const mql = window.matchMedia(DESKTOP_MEDIA_QUERY);
    // jsdom 的 stub 常见返回 matches=false 但 innerWidth>=768；仅当真实宽度与媒体查询一致或未 stub 时以宽度兜底。
    if (mql.matches) return true;
    return window.innerWidth >= 768;
  }
  return window.innerWidth >= 768;
}

/** 同步将当前生效导航模式写到 <html data-nav-mode>，使 tokens.css 与 body 下浮层共享布局变量。 */
export function applyNavModeAttribute(mode: NavMode) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (root.dataset.navMode !== mode) {
    root.dataset.navMode = mode;
    window.dispatchEvent(new Event(NAV_MODE_CHANGED));
  }
}

export interface UseNavModeOptions {
  /** 专注工具激活期间临时强制使用侧边模式，不改写用户持久化的首选模式。 */
  forceSidebar?: boolean;
}

export function useNavMode(options?: UseNavModeOptions) {
  const [preferredMode, setPreferredMode] = useState<NavMode>(() => loadNavMode());
  const [isDesktop, setIsDesktop] = useState<boolean>(() => queryDesktopViewport());
  const userTouchedRef = useRef(false);

  // 启动时从服务端界面偏好校准一次（避免多端口切换后 localStorage 与服务端漂移）。
  useEffect(() => {
    let active = true;
    void loadUiPrefs().then(prefs => {
      if (!active || userTouchedRef.current) return;
      const saved = prefs?.[UI_PREF_KEYS.navMode];
      if (isNavMode(saved)) {
        saveNavModeLocal(saved);
        setPreferredMode(saved);
      }
    });
    return () => { active = false; };
  }, []);

  // 监听桌面断点变化：< 768px 自动回退顶栏，不覆盖用户的持久化偏好。
  useEffect(() => {
    const sync = () => setIsDesktop(queryDesktopViewport());
    sync();
    window.addEventListener('resize', sync);
    const mql = typeof window.matchMedia === 'function' ? window.matchMedia(DESKTOP_MEDIA_QUERY) : null;
    mql?.addEventListener?.('change', sync);
    return () => {
      window.removeEventListener('resize', sync);
      mql?.removeEventListener?.('change', sync);
    };
  }, []);

  const forcedSidebar = Boolean(options?.forceSidebar) && isDesktop;
  const effectiveMode: NavMode = forcedSidebar ? 'sidebar' : (isDesktop ? preferredMode : 'top');

  useLayoutEffect(() => {
    applyNavModeAttribute(effectiveMode);
  }, [effectiveMode]);

  const setMode = useCallback((next: NavMode) => {
    userTouchedRef.current = true;
    setPreferredMode(next);
    saveNavModeLocal(next);
    void saveUiPref(UI_PREF_KEYS.navMode, next);
  }, []);

  const toggleMode = useCallback(() => {
    setPreferredMode(current => {
      const next: NavMode = current === 'top' ? 'sidebar' : 'top';
      userTouchedRef.current = true;
      saveNavModeLocal(next);
      void saveUiPref(UI_PREF_KEYS.navMode, next);
      return next;
    });
  }, []);

  return {
    mode: effectiveMode,
    preferredMode,
    canUseSidebar: isDesktop,
    forcedSidebar,
    setMode,
    toggleMode,
  };
}

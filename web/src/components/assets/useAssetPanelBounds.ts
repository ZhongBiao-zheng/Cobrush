import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { NAV_MODE_CHANGED } from '@/lib/navMode';
import { loadUiPrefs, saveUiPref } from '@/lib/uiPrefs';

export type ResizeEdge = 'left' | 'top' | 'bottom' | 'top-left' | 'bottom-left';
export type PanelDensity = 'narrow' | 'medium' | 'wide';

export interface AssetPanelBounds {
  width: number;
  top: number;
  bottom: number;
}

const PREF_KEY = 'asset-panel-bounds';
const MIN_WIDTH = 340;
const MIN_HEIGHT = 360;
const EDGE_MARGIN = 16;
const HEADER_GAP = 4;
const HEADER_SELECTOR = '[data-app-header], .canvas-editor-top';

export const DEFAULT_PANEL_BOUNDS: AssetPanelBounds = {
  width: 400,
  top: 84,
  bottom: 24,
};

function viewportSize() {
  if (typeof window === 'undefined') return { vw: 1440, vh: 900 };
  return { vw: window.innerWidth || 1440, vh: window.innerHeight || 900 };
}

/** 计算资产面板允许贴近的最高 top：存在全局顶栏时永远保持在其下方，不遮挡右上角操作按钮。 */
export function getMinPanelTop(): number {
  if (typeof document === 'undefined') return EDGE_MARGIN;
  const header = document.querySelector<HTMLElement>(HEADER_SELECTOR);
  if (!header) return EDGE_MARGIN;
  const rect = header.getBoundingClientRect();
  if (rect.height <= 0) return EDGE_MARGIN;
  return Math.max(EDGE_MARGIN, Math.ceil(rect.bottom) + HEADER_GAP);
}

export function clampBounds(
  input: Partial<AssetPanelBounds>,
  vw: number,
  vh: number,
  minTop = EDGE_MARGIN,
): AssetPanelBounds {
  const maxWidth = Math.max(MIN_WIDTH, Math.min(Math.floor(vw * 0.88), vw - EDGE_MARGIN * 2));
  const width = Math.round(Math.min(maxWidth, Math.max(MIN_WIDTH, Number(input.width) || DEFAULT_PANEL_BOUNDS.width)));
  const floorTop = Math.max(EDGE_MARGIN, minTop);
  let top = Math.round(Math.max(floorTop, Number(input.top) || Math.max(DEFAULT_PANEL_BOUNDS.top, floorTop)));
  let bottom = Math.round(Math.max(EDGE_MARGIN, Number(input.bottom) || DEFAULT_PANEL_BOUNDS.bottom));
  if (vh - top - bottom < MIN_HEIGHT) {
    const excess = MIN_HEIGHT - (vh - top - bottom);
    bottom = Math.max(EDGE_MARGIN, bottom - Math.ceil(excess / 2));
    top = Math.max(floorTop, Math.min(top, vh - bottom - MIN_HEIGHT));
  }
  return { width, top, bottom };
}

export function panelDensityFor(width: number): PanelDensity {
  if (width >= 820) return 'wide';
  if (width >= 520) return 'medium';
  return 'narrow';
}

export function panelGridColsFor(width: number): number {
  if (width >= 1040) return 5;
  if (width >= 820) return 4;
  if (width >= 600) return 3;
  return 2;
}

export function useAssetPanelBounds(containerRef: React.RefObject<HTMLElement | null>, pinnedLeft = false) {
  const initialPrefs = loadUiPrefs.peek?.() ?? null;
  const initialSaved = initialPrefs?.[PREF_KEY] as Partial<AssetPanelBounds> | undefined;
  const [bounds, setBounds] = useState<AssetPanelBounds>(() => {
    const { vw, vh } = viewportSize();
    return clampBounds(
      initialSaved && typeof initialSaved === 'object' ? initialSaved : DEFAULT_PANEL_BOUNDS,
      vw,
      vh,
      getMinPanelTop(),
    );
  });
  const [measuredWidth, setMeasuredWidth] = useState(bounds.width);
  const [activeEdge, setActiveEdge] = useState<ResizeEdge | null>(null);
  const [expanded, setExpanded] = useState(() => {
    const { vw } = viewportSize();
    return bounds.width >= Math.min(780, vw * 0.62);
  });
  const savedCompact = useRef<AssetPanelBounds | null>(null);
  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;
  const loadedRef = useRef(initialPrefs !== null);

  useEffect(() => {
    if (loadedRef.current) return;
    let active = true;
    void loadUiPrefs().then(prefs => {
      if (!active || loadedRef.current) return;
      loadedRef.current = true;
      const saved = prefs?.[PREF_KEY] as Partial<AssetPanelBounds> | undefined;
      if (saved && typeof saved === 'object') {
        const { vw, vh } = viewportSize();
        const next = clampBounds(saved, vw, vh, getMinPanelTop());
        setBounds(next);
        setExpanded(next.width >= Math.min(780, vw * 0.62));
      }
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let headerObserver: ResizeObserver | null = null;
    let lastMinTop = getMinPanelTop();
    const reclamp = () => {
      const { vw, vh } = viewportSize();
      const minTop = getMinPanelTop();
      setBounds(current => {
        // 顶栏移除（切入无顶栏侧边模式）且面板原本贴着顶栏默认上沿时，顺势上移对齐视口上边距。
        const adjusted = minTop < lastMinTop && current.top === lastMinTop ? { ...current, top: minTop } : current;
        const next = clampBounds(adjusted, vw, vh, minTop);
        if (next.width === current.width && next.top === current.top && next.bottom === current.bottom) return current;
        return next;
      });
      lastMinTop = minTop;
    };
    const bindHeaderObserver = () => {
      headerObserver?.disconnect();
      headerObserver = null;
      const header = typeof document !== 'undefined' ? document.querySelector<HTMLElement>(HEADER_SELECTOR) : null;
      if (header && typeof ResizeObserver !== 'undefined') {
        headerObserver = new ResizeObserver(reclamp);
        headerObserver.observe(header);
      }
    };
    const handleNavModeChange = () => {
      bindHeaderObserver();
      reclamp();
    };
    bindHeaderObserver();
    reclamp();
    window.addEventListener('resize', reclamp);
    window.addEventListener(NAV_MODE_CHANGED, handleNavModeChange);
    return () => {
      window.removeEventListener('resize', reclamp);
      window.removeEventListener(NAV_MODE_CHANGED, handleNavModeChange);
      headerObserver?.disconnect();
    };
  }, []);

  useEffect(() => {
    const node = containerRef.current;
    if (!node || typeof ResizeObserver === 'undefined') {
      setMeasuredWidth(bounds.width);
      return;
    }
    const observer = new ResizeObserver(entries => {
      const entry = entries[0];
      if (entry && entry.contentRect.width > 0) {
        setMeasuredWidth(Math.round(entry.contentRect.width));
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [containerRef, bounds.width]);

  const persist = useCallback((next: AssetPanelBounds) => {
    void saveUiPref(PREF_KEY, next);
  }, []);

  const startResize = useCallback((edge: ResizeEdge, event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startY = event.clientY;
    const initial = boundsRef.current;
    // 画布双侧面板会限制实际宽度和下沿，拖动从手柄所在的位置起算。
    const rect = containerRef.current?.getBoundingClientRect();
    const startWidth = rect?.width || initial.width;
    const startBottom = rect?.height ? window.innerHeight - rect.bottom : initial.bottom;
    const minTop = getMinPanelTop();
    setActiveEdge(edge);

    const onMove = (moveEvent: PointerEvent) => {
      const { vw, vh } = viewportSize();
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      let width = initial.width;
      let top = initial.top;
      let bottom = initial.bottom;

      if (edge === 'left' || edge === 'top-left' || edge === 'bottom-left') {
        // 右侧停靠时向左拖拉宽；宽屏左侧停靠时向右拖拉宽。
        width = pinnedLeft ? startWidth + dx : startWidth - dx;
      }
      if (edge === 'top' || edge === 'top-left') {
        top = initial.top + dy;
      }
      if (edge === 'bottom' || edge === 'bottom-left') {
        bottom = startBottom - dy;
      }

      const maxWidth = Math.max(MIN_WIDTH, Math.min(Math.floor(vw * 0.88), vw - EDGE_MARGIN * 2));
      width = Math.round(Math.min(maxWidth, Math.max(MIN_WIDTH, width)));
      if (edge === 'top' || edge === 'top-left') {
        top = Math.round(Math.max(minTop, Math.min(vh - bottom - MIN_HEIGHT, top)));
      }
      if (edge === 'bottom' || edge === 'bottom-left') {
        bottom = Math.round(Math.max(EDGE_MARGIN, Math.min(vh - top - MIN_HEIGHT, bottom)));
      }
      const next = { width, top, bottom };
      boundsRef.current = next;
      setBounds(next);
      setExpanded(next.width >= Math.min(780, vw * 0.62));
    };

    const onUp = () => {
      setActiveEdge(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      persist(boundsRef.current);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }, [containerRef, persist, pinnedLeft]);

  const toggleExpand = useCallback(() => {
    const { vw, vh } = viewportSize();
    const minTop = getMinPanelTop();
    if (expanded) {
      const restored = clampBounds(savedCompact.current ?? DEFAULT_PANEL_BOUNDS, vw, vh, minTop);
      setBounds(restored);
      setExpanded(false);
      persist(restored);
    } else {
      savedCompact.current = boundsRef.current;
      const wide = clampBounds({
        width: Math.min(1120, Math.max(840, Math.floor(vw * 0.76))),
        top: Math.max(24, minTop),
        bottom: 24,
      }, vw, vh, minTop);
      setBounds(wide);
      setExpanded(true);
      persist(wide);
    }
  }, [expanded, persist]);

  const resetBounds = useCallback(() => {
    const { vw, vh } = viewportSize();
    const next = clampBounds(DEFAULT_PANEL_BOUNDS, vw, vh, getMinPanelTop());
    setBounds(next);
    setExpanded(false);
    persist(next);
  }, [persist]);

  const effectiveWidth = measuredWidth || bounds.width;

  return {
    bounds,
    effectiveWidth,
    density: panelDensityFor(effectiveWidth),
    gridCols: panelGridColsFor(effectiveWidth),
    resizing: activeEdge !== null,
    activeEdge,
    expanded,
    startResize,
    toggleExpand,
    resetBounds,
  };
}

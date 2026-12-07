import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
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

export const DEFAULT_PANEL_BOUNDS: AssetPanelBounds = {
  width: 400,
  top: 84,
  bottom: 24,
};

function viewportSize() {
  if (typeof window === 'undefined') return { vw: 1440, vh: 900 };
  return { vw: window.innerWidth || 1440, vh: window.innerHeight || 900 };
}

export function clampBounds(input: Partial<AssetPanelBounds>, vw: number, vh: number): AssetPanelBounds {
  const maxWidth = Math.max(MIN_WIDTH, Math.min(Math.floor(vw * 0.88), vw - EDGE_MARGIN * 2));
  const width = Math.round(Math.min(maxWidth, Math.max(MIN_WIDTH, Number(input.width) || DEFAULT_PANEL_BOUNDS.width)));
  let top = Math.round(Math.max(EDGE_MARGIN, Number(input.top) || DEFAULT_PANEL_BOUNDS.top));
  let bottom = Math.round(Math.max(EDGE_MARGIN, Number(input.bottom) || DEFAULT_PANEL_BOUNDS.bottom));
  if (vh - top - bottom < MIN_HEIGHT) {
    const excess = MIN_HEIGHT - (vh - top - bottom);
    bottom = Math.max(EDGE_MARGIN, bottom - Math.ceil(excess / 2));
    top = Math.max(EDGE_MARGIN, Math.min(top, vh - bottom - MIN_HEIGHT));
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
  const [bounds, setBounds] = useState<AssetPanelBounds>(() => {
    const { vw, vh } = viewportSize();
    return clampBounds(DEFAULT_PANEL_BOUNDS, vw, vh);
  });
  const [measuredWidth, setMeasuredWidth] = useState(DEFAULT_PANEL_BOUNDS.width);
  const [activeEdge, setActiveEdge] = useState<ResizeEdge | null>(null);
  const [expanded, setExpanded] = useState(false);
  const savedCompact = useRef<AssetPanelBounds | null>(null);
  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;
  const loadedRef = useRef(false);

  useEffect(() => {
    let active = true;
    void loadUiPrefs().then(prefs => {
      if (!active || loadedRef.current) return;
      loadedRef.current = true;
      const saved = prefs?.[PREF_KEY] as Partial<AssetPanelBounds> | undefined;
      if (saved && typeof saved === 'object') {
        const { vw, vh } = viewportSize();
        const next = clampBounds(saved, vw, vh);
        setBounds(next);
        setExpanded(next.width >= Math.min(780, vw * 0.62));
      }
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const onResize = () => {
      const { vw, vh } = viewportSize();
      setBounds(current => clampBounds(current, vw, vh));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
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
        width = pinnedLeft ? initial.width + dx : initial.width - dx;
      }
      if (edge === 'top' || edge === 'top-left') {
        top = initial.top + dy;
      }
      if (edge === 'bottom' || edge === 'bottom-left') {
        bottom = initial.bottom - dy;
      }

      const maxWidth = Math.max(MIN_WIDTH, Math.min(Math.floor(vw * 0.88), vw - EDGE_MARGIN * 2));
      width = Math.round(Math.min(maxWidth, Math.max(MIN_WIDTH, width)));
      if (edge === 'top' || edge === 'top-left') {
        top = Math.round(Math.max(EDGE_MARGIN, Math.min(vh - bottom - MIN_HEIGHT, top)));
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
  }, [persist, pinnedLeft]);

  const toggleExpand = useCallback(() => {
    const { vw, vh } = viewportSize();
    if (expanded) {
      const restored = clampBounds(savedCompact.current ?? DEFAULT_PANEL_BOUNDS, vw, vh);
      setBounds(restored);
      setExpanded(false);
      persist(restored);
    } else {
      savedCompact.current = boundsRef.current;
      const wide = clampBounds({
        width: Math.min(1120, Math.max(840, Math.floor(vw * 0.76))),
        top: 24,
        bottom: 24,
      }, vw, vh);
      setBounds(wide);
      setExpanded(true);
      persist(wide);
    }
  }, [expanded, persist]);

  const resetBounds = useCallback(() => {
    const { vw, vh } = viewportSize();
    const next = clampBounds(DEFAULT_PANEL_BOUNDS, vw, vh);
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

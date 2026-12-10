import { useCallback, useRef, useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

export interface MediaSize { width: number; height: number; duration?: number }

export function mediaRatio(size?: { width?: number | null; height?: number | null }): number {
  const { width, height } = size ?? {};
  return width && height && width > 0 && height > 0 && Number.isFinite(width / height) ? width / height : 1;
}

/** 同宽 N 列：累计高宽比，下一项放入当前较短的一列。placed 给出已摆好的项所在列，这些项不再挪动。 */
export function distributeColumns<T>(
  items: T[],
  ratio: (item: T) => number,
  columnCount: number,
  placed?: (item: T) => number | undefined,
): T[][] {
  const count = Math.max(1, Math.min(6, Math.round(columnCount)));
  const columns: T[][] = Array.from({ length: count }, () => []);
  const heights = Array.from({ length: count }, () => 0);
  for (const item of items) {
    const fixed = placed?.(item);
    let column = fixed !== undefined && fixed >= 0 && fixed < count ? fixed : 0;
    if (fixed === undefined || fixed < 0 || fixed >= count) {
      let min = heights[0];
      for (let i = 1; i < count; i++) {
        if (heights[i] < min) {
          min = heights[i];
          column = i;
        }
      }
    }
    const value = ratio(item);
    columns[column].push(item);
    heights[column] += value > 0 && Number.isFinite(value) ? 1 / value : 1;
  }
  return columns;
}

/** 保留两列便捷签名供既有单测调用。 */
export function masonryColumns<T>(
  items: T[],
  ratio: (item: T) => number,
  placed?: (item: T) => 0 | 1 | undefined,
): [T[], T[]] {
  const [left, right] = distributeColumns(items, ratio, 2, placed);
  return [left, right];
}

function useStableColumns<T>(
  items: T[],
  itemKey: (item: T) => string,
  ratio: (item: T) => number,
  layoutKey: string,
  columnCount: number,
): T[][] {
  const count = Math.max(1, Math.min(6, Math.round(columnCount)));
  const effectiveKey = `${layoutKey}\0cols:${count}`;
  const placement = useRef<{ layoutKey: string; keys: string[]; columns: Map<string, number> }>({
    layoutKey: effectiveKey,
    keys: [],
    columns: new Map(),
  });
  const keys = items.map(itemKey);
  const previous = placement.current.layoutKey === effectiveKey
    ? placement.current
    : { layoutKey: effectiveKey, keys: [], columns: new Map<string, number>() };
  const present = new Set(keys);
  const survivors = previous.keys.filter(key => present.has(key));
  const kept = keys.filter(key => previous.columns.has(key));
  const sameOrder = kept.length === survivors.length && kept.every((key, index) => survivors[index] === key);
  const removedOnly = sameOrder && kept.length === keys.length;
  const addedOnly = sameOrder && survivors.length === previous.keys.length;
  const columnsOf = new Map<string, number>();
  if (removedOnly || addedOnly) {
    const heights = Array.from({ length: count }, () => 0);
    const height = (item: T) => { const value = ratio(item); return value > 0 && Number.isFinite(value) ? 1 / value : 1; };
    items.forEach((item, index) => {
      const column = previous.columns.get(keys[index]);
      if (column !== undefined && column < count) {
        columnsOf.set(keys[index], column);
        heights[column] += height(item);
      }
    });
    items.forEach((item, index) => {
      if (columnsOf.has(keys[index])) return;
      let target = 0;
      for (let i = 1; i < count; i++) {
        if (heights[i] < heights[target]) target = i;
      }
      columnsOf.set(keys[index], target);
      heights[target] += height(item);
    });
  }
  const columns = distributeColumns(items, ratio, count, item => columnsOf.get(itemKey(item)));
  const next = new Map<string, number>();
  columns.forEach((column, index) => column.forEach(item => next.set(itemKey(item), index)));
  placement.current = { layoutKey: effectiveKey, keys, columns: next };
  return columns;
}

const GRID_COLS_CLASS: Record<number, string> = {
  1: 'grid-cols-1',
  2: 'grid-cols-2',
  3: 'grid-cols-3',
  4: 'grid-cols-4',
  5: 'grid-cols-5',
  6: 'grid-cols-6',
};

export interface MasonryPlacement<T> {
  item: T;
  col: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface MasonryLayout<T> {
  items: MasonryPlacement<T>[];
  height: number;
}

/** 确定性瀑布流坐标计算：与 distributeColumns 使用相同的最短列贪心规则，供虚拟滚动按像素窗口裁剪。 */
export function computeMasonryLayout<T>(
  items: T[],
  ratio: (item: T) => number,
  columnCount: number,
  containerWidth: number,
  gap: number,
): MasonryLayout<T> {
  const count = Math.max(1, Math.min(6, Math.round(columnCount)));
  const colWidth = Math.max(1, (containerWidth - gap * (count - 1)) / count);
  const heights = Array.from({ length: count }, () => 0);
  const placed: MasonryPlacement<T>[] = new Array(items.length);
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    let col = 0;
    let min = heights[0];
    for (let c = 1; c < count; c++) {
      if (heights[c] < min) {
        min = heights[c];
        col = c;
      }
    }
    const r = ratio(item);
    const cardHeight = colWidth / (r > 0 && Number.isFinite(r) ? r : 1);
    const top = heights[col];
    placed[i] = {
      item,
      col,
      left: col * (colWidth + gap),
      top,
      width: colWidth,
      height: cardHeight,
    };
    heights[col] = top + cardHeight + gap;
  }
  let maxH = 0;
  for (let c = 0; c < count; c++) {
    const h = heights[c] > 0 ? heights[c] - gap : 0;
    if (h > maxH) maxH = h;
  }
  return { items: placed, height: maxH };
}

export function AssetMasonry<T>({
  items,
  itemKey,
  ratio,
  children,
  compact = false,
  columns = 2,
  layoutKey = '',
}: {
  compact?: boolean;
  columns?: number;
  layoutKey?: string;
  items: T[];
  itemKey: (item: T) => string;
  ratio: (item: T) => number;
  children: (item: T) => ReactNode;
}) {
  const count = Math.max(1, Math.min(6, Math.round(columns)));
  const cols = useStableColumns(items, itemKey, ratio, layoutKey, count);
  return (
    <div key={`masonry-${count}`} className={cn('grid items-start', GRID_COLS_CLASS[count] ?? 'grid-cols-2', compact ? 'gap-2' : 'gap-2.5')}>
      {cols.map((col, idx) => (
        <div key={idx} className={compact ? 'min-w-0 space-y-2' : 'min-w-0 space-y-2.5'}>
          {col.map(item => (
            <div key={itemKey(item)}>
              {children(item)}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function useMediaSizes() {
  const [sizes, setSizes] = useState<Record<string, MediaSize>>({});
  const measure = useCallback((key: string, size: MediaSize) => {
    setSizes(current => {
      const previous = current[key];
      if (previous?.width === size.width && previous.height === size.height && previous.duration === size.duration) return current;
      return { ...current, [key]: size };
    });
  }, []);
  return { sizes, measure };
}

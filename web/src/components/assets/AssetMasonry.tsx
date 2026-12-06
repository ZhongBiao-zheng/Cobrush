import { useCallback, useRef, useState, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { MOTION_SPRING } from '@/lib/motion';

export interface MediaSize { width: number; height: number; duration?: number }

export function mediaRatio(size?: { width?: number | null; height?: number | null }): number {
  const { width, height } = size ?? {};
  return width && height && width > 0 && height > 0 && Number.isFinite(width / height) ? width / height : 1;
}

type Column = 0 | 1;

/** 同宽两列：累计高宽比，下一项放入当前较短的一列。placed 给出已摆好的项所在列，这些项不再挪动。 */
export function masonryColumns<T>(items: T[], ratio: (item: T) => number, placed?: (item: T) => Column | undefined): [T[], T[]] {
  const columns: [T[], T[]] = [[], []];
  const heights = [0, 0];
  for (const item of items) {
    const column = placed?.(item) ?? (heights[0] <= heights[1] ? 0 : 1);
    const value = ratio(item);
    columns[column].push(item);
    heights[column] += value > 0 && Number.isFinite(value) ? 1 / value : 1;
  }
  return columns;
}

/** 已摆好的卡片留在原列：尺寸后到、往后追加、插到前面（新结果）、中间插回（撤销删除）、删掉其中几项都不换列；
 *  只有列表本身换了才整体重排：换了筛选（layoutKey 变了——筛到原列表的子集时光看 key 分不清是删了几项还是换了筛选），
 *  或同时有增有删、已有项换了顺序。跨列移动在 React 里必然重挂，所以只在内容整体换掉时重排。
 *  新出现的项按两列当前总高度放进较短的一列。 */
function useStableColumns<T>(items: T[], itemKey: (item: T) => string, ratio: (item: T) => number, layoutKey: string): [T[], T[]] {
  const placement = useRef<{ layoutKey: string; keys: string[]; columns: Map<string, Column> }>({ layoutKey, keys: [], columns: new Map() });
  const keys = items.map(itemKey);
  const previous = placement.current.layoutKey === layoutKey
    ? placement.current
    : { layoutKey, keys: [], columns: new Map<string, Column>() };
  const present = new Set(keys);
  const survivors = previous.keys.filter(key => present.has(key));
  const kept = keys.filter(key => previous.columns.has(key));
  const sameOrder = kept.length === survivors.length && kept.every((key, index) => survivors[index] === key);
  const removedOnly = sameOrder && kept.length === keys.length;
  const addedOnly = sameOrder && survivors.length === previous.keys.length;
  const columnsOf = new Map<string, Column>();
  if (removedOnly || addedOnly) {
    const heights = [0, 0];
    const height = (item: T) => { const value = ratio(item); return value > 0 && Number.isFinite(value) ? 1 / value : 1; };
    items.forEach((item, index) => {
      const column = previous.columns.get(keys[index]);
      if (column !== undefined) { columnsOf.set(keys[index], column); heights[column] += height(item); }
    });
    items.forEach((item, index) => {
      if (columnsOf.has(keys[index])) return;
      const column: Column = heights[0] <= heights[1] ? 0 : 1;
      columnsOf.set(keys[index], column);
      heights[column] += height(item);
    });
  }
  const columns = masonryColumns(items, ratio, item => columnsOf.get(itemKey(item)));
  // 同样的输入算出同样的结果，渲染期写入可重入（StrictMode 双渲染不会摆出两种布局）。
  const next = new Map<string, Column>();
  columns.forEach((column, index) => column.forEach(item => next.set(itemKey(item), index as Column)));
  placement.current = { layoutKey, keys, columns: next };
  return columns;
}

/** 新卡片插到列顶时，被顶下去的卡片在列内平移（snappy），不瞬移。 */
const CARD_SHIFT = { layout: MOTION_SPRING.snappy };

export function AssetMasonry<T>({ items, itemKey, ratio, children, compact = false, layoutKey = '' }: {
  compact?: boolean;
  /** 列表属于哪一个筛选：变了就按新内容整体重排；同一筛选下的删除、撤销、头部插入保列。 */
  layoutKey?: string;
  items: T[];
  itemKey: (item: T) => string;
  ratio: (item: T) => number;
  children: (item: T) => ReactNode;
}) {
  const [left, right] = useStableColumns(items, itemKey, ratio, layoutKey);
  const leftDep = left.map(itemKey).join('\0');
  const rightDep = right.map(itemKey).join('\0');
  return <div className={compact ? 'grid grid-cols-2 items-start gap-1' : 'grid grid-cols-2 items-start gap-2'}>
    <div className={compact ? 'min-w-0 space-y-1' : 'min-w-0 space-y-2'}>
      {left.map(item => <motion.div key={itemKey(item)} layout="position" layoutDependency={leftDep} transition={CARD_SHIFT}>{children(item)}</motion.div>)}
    </div>
    <div className={compact ? 'min-w-0 space-y-1' : 'min-w-0 space-y-2'}>
      {right.map(item => <motion.div key={itemKey(item)} layout="position" layoutDependency={rightDep} transition={CARD_SHIFT}>{children(item)}</motion.div>)}
    </div>
  </div>;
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

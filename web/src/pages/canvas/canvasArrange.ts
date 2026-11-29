import { CANVAS_NODE_PLACEMENT_GAP } from '@/pages/canvasEditorModel';
import type { CanvasDocument, CanvasNode, CanvasPoint } from '@/schema/canvas';

/** 节点在画布坐标里的外框。分组成员与分组都存绝对坐标，不需要换算。 */
export interface CanvasArrangeBox {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type CanvasAlignCommand =
  | 'align-left' | 'align-center-x' | 'align-right'
  | 'align-top' | 'align-center-y' | 'align-bottom';
export type CanvasDistributeCommand = 'distribute-x' | 'distribute-y';
export type CanvasArrangeCommand = CanvasAlignCommand | CanvasDistributeCommand | 'tidy';

/** 对齐、整理至少两个，分布至少三个（首尾不动，中间才有东西可排）。 */
export function canvasArrangeAvailable(command: CanvasArrangeCommand, count: number): boolean {
  return count >= (command.startsWith('distribute') ? 3 : 2);
}

/** 按选区外框对齐 / 等距分布 / 整理为网格，只返回位置真的变了的节点。 */
export function arrangeCanvasBoxes(
  boxes: readonly CanvasArrangeBox[],
  command: CanvasArrangeCommand,
): Map<string, CanvasPoint> {
  if (command === 'tidy') return tidyCanvasBoxes(boxes, CANVAS_NODE_PLACEMENT_GAP);
  const moved = new Map<string, CanvasPoint>();
  if (!canvasArrangeAvailable(command, boxes.length)) return moved;
  const place = (box: CanvasArrangeBox, x: number, y: number) => {
    if (x !== box.x || y !== box.y) moved.set(box.id, { x, y });
  };
  if (command === 'distribute-x' || command === 'distribute-y') {
    const horizontal = command === 'distribute-x';
    const start = (box: CanvasArrangeBox) => horizontal ? box.x : box.y;
    const extent = (box: CanvasArrangeBox) => horizontal ? box.width : box.height;
    const sorted = [...boxes].sort((a, b) => start(a) - start(b) || a.id.localeCompare(b.id));
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const occupied = sorted.reduce((sum, box) => sum + extent(box), 0);
    const gap = (start(last) + extent(last) - start(first) - occupied) / (sorted.length - 1);
    let cursor = start(first) + extent(first) + gap;
    for (const box of sorted.slice(1, -1)) {
      if (horizontal) place(box, cursor, box.y);
      else place(box, box.x, cursor);
      cursor += extent(box) + gap;
    }
    return moved;
  }
  const bounds = canvasArrangeBounds(boxes)!;
  for (const box of boxes) {
    switch (command) {
      case 'align-left': place(box, bounds.x, box.y); break;
      case 'align-center-x': place(box, bounds.x + (bounds.width - box.width) / 2, box.y); break;
      case 'align-right': place(box, bounds.x + bounds.width - box.width, box.y); break;
      case 'align-top': place(box, box.x, bounds.y); break;
      case 'align-center-y': place(box, box.x, bounds.y + (bounds.height - box.height) / 2); break;
      case 'align-bottom': place(box, box.x, bounds.y + bounds.height - box.height); break;
    }
  }
  return moved;
}

/** 按视觉顺序分行：从最靠上的节点起一行，行内维护所有成员纵向区间的交集；新节点与交集重叠不少于
 *  两者较矮者的一半才归入这一行，交集为空或重叠不足就另起一行。行内按 x 排。
 *  按重叠而不按中心判断：同一行顶端对齐、高矮差很多的节点（179 与 569）中心相距很远，也该算同一行；
 *  用交集而不只比行首：左边一张高卡旁上下叠着两张短卡时，两张短卡不会都并进高卡那一行。 */
function canvasVisualRows(boxes: readonly CanvasArrangeBox[]): CanvasArrangeBox[][] {
  const sorted = [...boxes].sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id));
  const rows: Array<{ members: CanvasArrangeBox[]; top: number; bottom: number }> = [];
  for (const box of sorted) {
    const row = rows.at(-1);
    const bottom = box.y + box.height;
    const overlap = row ? Math.min(bottom, row.bottom) - Math.max(box.y, row.top) : 0;
    if (row && overlap > 0 && overlap >= Math.min(box.height, row.bottom - row.top) / 2) {
      row.members.push(box);
      row.top = Math.max(row.top, box.y);
      row.bottom = Math.min(row.bottom, bottom);
    } else {
      rows.push({ members: [box], top: box.y, bottom });
    }
  }
  return rows.map(row => row.members.sort((a, b) => a.x - b.x || a.id.localeCompare(b.id)));
}

/** 整理为网格（Figma Tidy up）：按视觉顺序排进网格，列数沿用当前最长的一行；
 *  只有一行或每行一个且节点不少于 4 个时视为散乱，改用 ⌈√n⌉ 列。
 *  列宽取该列最宽、行高取该行最高，节点在格子里左上对齐，以原包围盒左上角为锚点。 */
export function tidyCanvasBoxes(boxes: readonly CanvasArrangeBox[], gap: number): Map<string, CanvasPoint> {
  const moved = new Map<string, CanvasPoint>();
  if (!canvasArrangeAvailable('tidy', boxes.length)) return moved;
  const rows = canvasVisualRows(boxes);
  const sequence = rows.flat();
  const longest = Math.max(...rows.map(row => row.length));
  const scattered = sequence.length >= 4 && (rows.length === 1 || longest === 1);
  const columns = scattered ? Math.ceil(Math.sqrt(sequence.length)) : longest;
  const columnWidths: number[] = [];
  const rowHeights: number[] = [];
  sequence.forEach((box, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    columnWidths[column] = Math.max(columnWidths[column] ?? 0, box.width);
    rowHeights[row] = Math.max(rowHeights[row] ?? 0, box.height);
  });
  const offsets = (sizes: readonly number[]) => {
    let cursor = 0;
    return sizes.map(size => {
      const start = cursor;
      cursor += size + gap;
      return start;
    });
  };
  const columnStarts = offsets(columnWidths);
  const rowStarts = offsets(rowHeights);
  const anchor = canvasArrangeBounds(boxes)!;
  sequence.forEach((box, index) => {
    const x = anchor.x + columnStarts[index % columns];
    const y = anchor.y + rowStarts[Math.floor(index / columns)];
    if (x !== box.x || y !== box.y) moved.set(box.id, { x, y });
  });
  return moved;
}

/** 一组外框的包围盒；空数组返回 null。 */
export function canvasArrangeBounds(boxes: readonly CanvasArrangeBox[]) {
  if (!boxes.length) return null;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const box of boxes) {
    left = Math.min(left, box.x);
    top = Math.min(top, box.y);
    right = Math.max(right, box.x + box.width);
    bottom = Math.max(bottom, box.y + box.height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** 选中里真正要动的节点：去掉锁定的（结果组成员跟着封面走），分组也选中时去掉它的成员（跟着分组走）。 */
export function canvasArrangeTargets(
  nodes: readonly CanvasNode[],
  selectedIds: ReadonlySet<string>,
  locked: (id: string) => boolean,
): CanvasNode[] {
  const selected = nodes.filter(node => selectedIds.has(node.id) && !locked(node.id));
  const carried = new Set(selected.flatMap(node => node.type === 'group' ? node.data.member_node_ids : []));
  return selected.filter(node => !carried.has(node.id));
}

/** 把节点移到新位置；分组移动时它的成员（没单独给位置的）跟着平移，与拖动分组一致。
 *  immovable 里的节点（锁定的、含锁定成员的结果组封面）原地不动。 */
export function moveCanvasNodes(
  document: CanvasDocument,
  positions: ReadonlyMap<string, CanvasPoint>,
  immovable?: ReadonlySet<string>,
): CanvasDocument {
  if (!positions.size) return document;
  const byId = new Map(document.nodes.map(node => [node.id, node]));
  const next = new Map(positions);
  for (const [id, position] of positions) {
    const group = byId.get(id);
    if (group?.type !== 'group') continue;
    const dx = position.x - group.position.x;
    const dy = position.y - group.position.y;
    for (const memberId of group.data.member_node_ids) {
      const member = byId.get(memberId);
      if (member && !next.has(memberId) && !immovable?.has(memberId)) next.set(memberId, { x: member.position.x + dx, y: member.position.y + dy });
    }
  }
  immovable?.forEach(id => next.delete(id));
  return {
    ...document,
    nodes: document.nodes.map(node => {
      const position = next.get(node.id);
      return position ? { ...node, position } : node;
    }),
  };
}

const ALIGN_KEYS: Record<string, CanvasAlignCommand> = {
  KeyA: 'align-left', KeyH: 'align-center-x', KeyD: 'align-right',
  KeyW: 'align-top', KeyV: 'align-center-y', KeyS: 'align-bottom',
};
const DISTRIBUTE_KEYS: Record<string, CanvasDistributeCommand> = { KeyH: 'distribute-x', KeyV: 'distribute-y' };

/** Figma 同款：⌥A/H/D 左中右、⌥W/V/S 上中下、⌥⇧H/V 分布、⌃⌥T 整理（Windows Ctrl+Alt+T）。
 *  macOS 下 ⌥+字母的 key 是特殊字符，按 code 判。 */
export function canvasArrangeCommandForKey(
  event: Pick<KeyboardEvent, 'code' | 'altKey' | 'shiftKey' | 'metaKey' | 'ctrlKey'> & Partial<Pick<KeyboardEvent, 'getModifierState'>>,
): CanvasArrangeCommand | null {
  if (!event.altKey || event.metaKey) return null;
  // Windows 部分键盘布局的 AltGr 会同时报 Ctrl + Alt，按 AltGr 打字符时不能当成排列快捷键。
  if (event.getModifierState?.('AltGraph')) return null;
  if (event.ctrlKey) return !event.shiftKey && event.code === 'KeyT' ? 'tidy' : null;
  return (event.shiftKey ? DISTRIBUTE_KEYS[event.code] : ALIGN_KEYS[event.code]) ?? null;
}

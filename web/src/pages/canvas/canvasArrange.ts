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
export type CanvasArrangeCommand = CanvasAlignCommand | CanvasDistributeCommand;

/** 对齐至少两个，分布至少三个（首尾不动，中间才有东西可排）。 */
export function canvasArrangeAvailable(command: CanvasArrangeCommand, count: number): boolean {
  return count >= (command.startsWith('distribute') ? 3 : 2);
}

/** 按选区外框对齐 / 等距分布，只返回位置真的变了的节点。 */
export function arrangeCanvasBoxes(
  boxes: readonly CanvasArrangeBox[],
  command: CanvasArrangeCommand,
): Map<string, CanvasPoint> {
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

/** 把节点移到新位置；分组移动时它的成员（没单独给位置的）跟着平移，与拖动分组一致。 */
export function moveCanvasNodes(document: CanvasDocument, positions: ReadonlyMap<string, CanvasPoint>): CanvasDocument {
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
      if (member && !next.has(memberId)) next.set(memberId, { x: member.position.x + dx, y: member.position.y + dy });
    }
  }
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

/** Figma 同款：⌥A/H/D 左中右、⌥W/V/S 上中下、⌥⇧H/V 分布。macOS 下 ⌥+字母的 key 是特殊字符，按 code 判。 */
export function canvasArrangeCommandForKey(event: Pick<KeyboardEvent, 'code' | 'altKey' | 'shiftKey' | 'metaKey' | 'ctrlKey'>): CanvasArrangeCommand | null {
  if (!event.altKey || event.metaKey || event.ctrlKey) return null;
  return (event.shiftKey ? DISTRIBUTE_KEYS[event.code] : ALIGN_KEYS[event.code]) ?? null;
}

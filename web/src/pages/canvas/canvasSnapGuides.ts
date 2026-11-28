import type { InternalNode, Node, NodeChange, XYPosition } from '@xyflow/react';
import type { CanvasNode } from '@/schema/canvas';

/** 拖动吸附：被拖集合的外框（左中右 / 上中下）贴近其他节点的同类线时吸过去，并画参考线。 */

export interface SnapRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 一条候选线：value 是所在轴的坐标，from / to 是同坐标全部节点在另一轴上覆盖的范围。 */
interface SnapLine {
  value: number;
  from: number;
  to: number;
}

/** 按 value 升序排好、同坐标已合并的候选线；x 是竖线（左、中、右），y 是横线（上、中、下）。 */
export interface SnapCandidates {
  x: SnapLine[];
  y: SnapLine[];
}

/** axis 为 x 时是一条 x = at 的竖线，从 y = from 画到 y = to；y 同理。画布坐标。 */
export interface SnapGuide {
  axis: 'x' | 'y';
  at: number;
  from: number;
  to: number;
}

export interface SnapResult {
  dx: number;
  dy: number;
  guides: SnapGuide[];
}

/** 吸附距离，屏幕像素。 */
export const SNAP_THRESHOLD_PX = 6;
const ALIGNED_EPSILON = 0.01;

function intersects(a: SnapRect, b: SnapRect): boolean {
  return a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y;
}

/** 排序后把同坐标的线并成一条，逐帧每条移动线最多读到一条候选。 */
function mergeAligned(lines: SnapLine[]): SnapLine[] {
  lines.sort((a, b) => a.value - b.value);
  const merged: SnapLine[] = [];
  for (const line of lines) {
    const last = merged.at(-1);
    if (last && line.value - last.value <= ALIGNED_EPSILON) {
      last.from = Math.min(last.from, line.from);
      last.to = Math.max(last.to, line.to);
    } else {
      merged.push({ ...line });
    }
  }
  return merged;
}

/** 只收进 bounds 范围里的矩形；排序合并一次，拖动时二分查找。O(m log m)。 */
export function buildSnapCandidates(rects: Iterable<SnapRect>, bounds: SnapRect): SnapCandidates {
  const x: SnapLine[] = [];
  const y: SnapLine[] = [];
  for (const rect of rects) {
    if (!intersects(rect, bounds)) continue;
    const right = rect.x + rect.width;
    const bottom = rect.y + rect.height;
    for (const value of [rect.x, rect.x + rect.width / 2, right]) x.push({ value, from: rect.y, to: bottom });
    for (const value of [rect.y, rect.y + rect.height / 2, bottom]) y.push({ value, from: rect.x, to: right });
  }
  return { x: mergeAligned(x), y: mergeAligned(y) };
}

/** 第一条 value >= target 的下标。 */
function lowerBound(lines: readonly SnapLine[], target: number): number {
  let low = 0;
  let high = lines.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (lines[mid].value < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** 三条移动线里离候选最近的那一段位移；超过阈值返回 null。O(log m)。 */
function nearestOffset(lines: readonly SnapLine[], moving: readonly number[], threshold: number): number | null {
  let best: number | null = null;
  for (const value of moving) {
    const index = lowerBound(lines, value);
    for (const candidate of [lines[index - 1], lines[index]]) {
      if (!candidate) continue;
      const offset = candidate.value - value;
      if (Math.abs(offset) <= threshold && (best === null || Math.abs(offset) < Math.abs(best))) best = offset;
    }
  }
  return best;
}

/** 吸附后与某条移动线重合的全部候选，合成一条参考线，覆盖候选与被拖外框。 */
function guidesOnAxis(
  axis: SnapGuide['axis'],
  lines: readonly SnapLine[],
  moving: readonly number[],
  movingFrom: number,
  movingTo: number,
): SnapGuide[] {
  const guides: SnapGuide[] = [];
  for (const value of moving) {
    let from = movingFrom;
    let to = movingTo;
    let aligned = false;
    for (let index = lowerBound(lines, value - ALIGNED_EPSILON); index < lines.length; index += 1) {
      const line = lines[index];
      if (line.value > value + ALIGNED_EPSILON) break;
      aligned = true;
      from = Math.min(from, line.from);
      to = Math.max(to, line.to);
    }
    if (aligned) guides.push({ axis, at: value, from, to });
  }
  return guides;
}

/** 给定被拖外框，求两个方向各自的吸附位移与参考线。threshold 用画布坐标。 */
export function snapMovingRect(rect: SnapRect, candidates: SnapCandidates, threshold: number): SnapResult {
  const xs = [rect.x, rect.x + rect.width / 2, rect.x + rect.width];
  const ys = [rect.y, rect.y + rect.height / 2, rect.y + rect.height];
  const snapX = nearestOffset(candidates.x, xs, threshold);
  const snapY = nearestOffset(candidates.y, ys, threshold);
  const dx = snapX ?? 0;
  const dy = snapY ?? 0;
  const top = rect.y + dy;
  const left = rect.x + dx;
  return {
    dx,
    dy,
    guides: [
      ...(snapX === null ? [] : guidesOnAxis('x', candidates.x, xs.map(value => value + dx), top, top + rect.height)),
      ...(snapY === null ? [] : guidesOnAxis('y', candidates.y, ys.map(value => value + dy), left, left + rect.width)),
    ],
  };
}

/**
 * 跟着被拖节点一起动的节点不能当候选，否则会吸到自己身上。逐层收：
 * 分组成员 → 成员里结果组封面的成员 → ……
 */
export function canvasSnapFollowerIds(nodes: readonly CanvasNode[], draggedIds: ReadonlySet<string>): Set<string> {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const followers = new Set<string>();
  const pending = [...draggedIds];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    const node = byId.get(id);
    const members = node?.type === 'group'
      ? node.data.member_node_ids
      : node?.type === 'image' ? node.data.result_stack?.member_node_ids ?? [] : [];
    for (const member of members) {
      if (draggedIds.has(member) || followers.has(member)) continue;
      followers.add(member);
      pending.push(member);
    }
  }
  return followers;
}

function sizeOf(node: InternalNode<Node>): { width: number; height: number } | null {
  const styleWidth = node.style?.width;
  const styleHeight = node.style?.height;
  const width = node.measured?.width ?? node.width ?? (typeof styleWidth === 'number' ? styleWidth : undefined);
  const height = node.measured?.height ?? node.height ?? (typeof styleHeight === 'number' ? styleHeight : undefined);
  return width && height ? { width, height } : null;
}

function rectOf(node: InternalNode<Node>): SnapRect | null {
  const size = sizeOf(node);
  return size ? { ...node.internals.positionAbsolute, ...size } : null;
}

function sameGuides(a: readonly SnapGuide[], b: readonly SnapGuide[]): boolean {
  return a.length === b.length && a.every((guide, index) => (
    guide.axis === b[index].axis && guide.at === b[index].at
    && guide.from === b[index].from && guide.to === b[index].to
  ));
}

export interface SnapFlowState {
  nodeLookup: ReadonlyMap<string, InternalNode<Node>>;
  transform: [number, number, number];
  width: number;
  height: number;
}

interface SnapSession {
  starts: Map<string, XYPosition>;
  startRect: SnapRect;
  candidates: SnapCandidates;
  threshold: number;
  disabled: boolean;
  dispose: () => void;
}

const NO_GUIDES: readonly SnapGuide[] = [];
const NO_OFFSET: XYPosition = { x: 0, y: 0 };

/**
 * 一次拖动的吸附会话。拖动开始建候选，onNodesChange 里改写拖动中的位置，结束时清掉。
 * 参考线放在自己的小 store 里，只有参考线组件订阅，拖动不会让别处重渲染。
 */
export function createCanvasSnapController() {
  let session: SnapSession | null = null;
  let guides: readonly SnapGuide[] = NO_GUIDES;
  let offset = NO_OFFSET;
  const listeners = new Set<() => void>();

  const setGuides = (next: readonly SnapGuide[]) => {
    if (sameGuides(guides, next)) return;
    guides = next.length ? next : NO_GUIDES;
    for (const listener of listeners) listener();
  };

  const end = () => {
    session?.dispose();
    session = null;
    offset = NO_OFFSET;
    setGuides(NO_GUIDES);
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getGuides: () => guides,
    /** 候选只取视口及四周各一屏内、可见的画布节点；被拖节点和跟着动的节点不参与。 */
    begin(state: SnapFlowState, draggedIds: readonly string[], followerIds: ReadonlySet<string>, altKey: boolean) {
      end();
      const dragged = new Set(draggedIds);
      const starts = new Map<string, XYPosition>();
      let left = Infinity;
      let top = Infinity;
      let right = -Infinity;
      let bottom = -Infinity;
      for (const id of dragged) {
        const node = state.nodeLookup.get(id);
        const rect = node && rectOf(node);
        if (!node || !rect) continue;
        starts.set(id, node.position);
        left = Math.min(left, rect.x);
        top = Math.min(top, rect.y);
        right = Math.max(right, rect.x + rect.width);
        bottom = Math.max(bottom, rect.y + rect.height);
      }
      if (!starts.size) return;
      const [tx, ty, zoom] = state.transform;
      const viewWidth = state.width / zoom;
      const viewHeight = state.height / zoom;
      const bounds = { x: -tx / zoom - viewWidth, y: -ty / zoom - viewHeight, width: viewWidth * 3, height: viewHeight * 3 };
      const rects: SnapRect[] = [];
      for (const node of state.nodeLookup.values()) {
        if (node.type !== 'canvasNode' || node.hidden || dragged.has(node.id) || followerIds.has(node.id)) continue;
        const rect = rectOf(node);
        if (rect) rects.push(rect);
      }
      const onKey = (event: KeyboardEvent) => {
        if (event.key !== 'Alt' || !session) return;
        event.preventDefault();
        session.disabled = event.type === 'keydown';
        if (session.disabled) setGuides(NO_GUIDES);
      };
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('keyup', onKey, true);
      session = {
        starts,
        startRect: { x: left, y: top, width: right - left, height: bottom - top },
        candidates: buildSnapCandidates(rects, bounds),
        threshold: SNAP_THRESHOLD_PX / zoom,
        disabled: altKey,
        dispose: () => {
          window.removeEventListener('keydown', onKey, true);
          window.removeEventListener('keyup', onKey, true);
        },
      };
    },
    /** 把这批 position change 里被拖节点的位置整体平移到吸附位；其他 change 原样返回。 */
    adjust<T extends Node>(changes: NodeChange<T>[]): NodeChange<T>[] {
      const current = session;
      if (!current) return changes;
      const anchor = changes.find(change => (
        change.type === 'position' && change.position && current.starts.has(change.id)
      ));
      if (anchor?.type !== 'position' || !anchor.position) return changes;
      const start = current.starts.get(anchor.id)!;
      const rect = {
        ...current.startRect,
        x: current.startRect.x + anchor.position.x - start.x,
        y: current.startRect.y + anchor.position.y - start.y,
      };
      const result = current.disabled
        ? { dx: 0, dy: 0, guides: NO_GUIDES }
        : snapMovingRect(rect, current.candidates, current.threshold);
      setGuides(anchor.dragging ? result.guides : NO_GUIDES);
      offset = { x: result.dx, y: result.dy };
      if (!result.dx && !result.dy) return changes;
      return changes.map(change => (
        change.type === 'position' && change.position && current.starts.has(change.id)
          ? { ...change, position: { x: change.position.x + result.dx, y: change.position.y + result.dy } }
          : change
      ));
    },
    /** 套上最近一次吸附的位移：协作广播和文档用同一份吸附结果。 */
    snapped(position: XYPosition): XYPosition {
      return { x: position.x + offset.x, y: position.y + offset.y };
    },
    end,
  };
}

export type CanvasSnapController = ReturnType<typeof createCanvasSnapController>;

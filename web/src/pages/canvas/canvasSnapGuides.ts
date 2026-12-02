import type { InternalNode, Node, NodeChange, XYPosition } from '@xyflow/react';
import type { CanvasNode } from '@/schema/canvas';
import {
  buildSpacingCandidates, snapSpacing, spacingMarks,
  type SnapSpacing, type SpacingCandidates, type SpacingHit,
} from '@/pages/canvas/canvasSpacingSnap';

export type { SnapSpacing } from '@/pages/canvas/canvasSpacingSnap';

/**
 * 拖动吸附：被拖集合的外框（左中右 / 上中下）贴近其他节点的同类线时吸过去，并画参考线；
 * 与同行 / 同列邻居的间距接近相等时吸到等距，并标出每段间距。
 */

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

/** 按 value 升序排好、同坐标已合并的候选线；x 是竖线（左、中、右），y 是横线（上、中、下）。spacing 是等距吸附的行列索引。 */
export interface SnapCandidates {
  x: SnapLine[];
  y: SnapLine[];
  spacing: SpacingCandidates;
}

/** axis 为 x 时是一条 x = at 的竖线，从 y = from 画到 y = to；y 同理。画布坐标。 */
export interface SnapGuide {
  axis: 'x' | 'y';
  at: number;
  from: number;
  to: number;
}

/** 一条轴最终吸到了什么：边缘 / 中线、等距，或没吸附。 */
export type SnapKind = 'edge' | 'spacing' | null;

/** 上一帧两条轴各自的吸附类型；hysteresis 是换类型前另一方要多近出的距离，画布坐标。 */
export interface SnapPrevious {
  x: SnapKind;
  y: SnapKind;
  hysteresis: number;
}

export interface SnapResult {
  dx: number;
  dy: number;
  guides: SnapGuide[];
  spacings: SnapSpacing[];
  kinds: { x: SnapKind; y: SnapKind };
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
  const inside: SnapRect[] = [];
  for (const rect of rects) {
    if (!intersects(rect, bounds)) continue;
    inside.push(rect);
    const right = rect.x + rect.width;
    const bottom = rect.y + rect.height;
    for (const value of [rect.x, rect.x + rect.width / 2, right]) x.push({ value, from: rect.y, to: bottom });
    for (const value of [rect.y, rect.y + rect.height / 2, bottom]) y.push({ value, from: rect.x, to: right });
  }
  return { x: mergeAligned(x), y: mergeAligned(y), spacing: buildSpacingCandidates(inside) };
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

interface AxisChoice {
  offset: number;
  edge: boolean;
  spacing: SpacingHit | null;
}

/**
 * 同一轴上边缘 / 中线与等距都命中时取位移小的，相等时边缘优先；两者落在同一位置就都标出来。
 * 带迟滞：上一帧吸的是哪一种，另一种要再近出 hysteresis 才换过去，两者只差一两像素时不来回跳。
 */
function kindOf(choice: AxisChoice): SnapKind {
  return choice.edge ? 'edge' : choice.spacing ? 'spacing' : null;
}

function chooseOnAxis(
  edge: number | null,
  spacing: SpacingHit | null,
  previous: SnapKind = null,
  hysteresis = 0,
): AxisChoice {
  if (spacing === null) return { offset: edge ?? 0, edge: edge !== null, spacing: null };
  const margin = previous === 'spacing' ? -hysteresis
    : previous === 'edge' ? Math.max(hysteresis, ALIGNED_EPSILON) : ALIGNED_EPSILON;
  if (edge === null || Math.abs(spacing.offset) < Math.abs(edge) - margin) {
    return { offset: spacing.offset, edge: false, spacing };
  }
  return { offset: edge, edge: true, spacing: Math.abs(spacing.offset - edge) <= ALIGNED_EPSILON ? spacing : null };
}

/**
 * 给定被拖外框，求两个方向各自的吸附位移、参考线与间距标注。threshold 用画布坐标。
 * 等距按另一轴的最终位移复核：吸附后已不在同一行（列）、标不出两段相等间距的，退回边缘 / 中线吸附。
 * lockedAxis 是 Shift 锁住不动的那一轴：该轴不吸附、不出参考线与间距标注。
 * previous 是上一帧的吸附类型，用于边缘与等距之间的迟滞。
 * 逐帧：边缘 / 中线 O(log m)，等距 O(log m + k log m)，k 为与外框同行（列）的候选数。
 */
export function snapMovingRect(
  rect: SnapRect,
  candidates: SnapCandidates,
  threshold: number,
  lockedAxis: SnapGuide['axis'] | null = null,
  previous: SnapPrevious | null = null,
): SnapResult {
  const xs = [rect.x, rect.x + rect.width / 2, rect.x + rect.width];
  const ys = [rect.y, rect.y + rect.height / 2, rect.y + rect.height];
  const edgeX = lockedAxis === 'x' ? null : nearestOffset(candidates.x, xs, threshold);
  const edgeY = lockedAxis === 'y' ? null : nearestOffset(candidates.y, ys, threshold);
  const hysteresis = previous?.hysteresis ?? 0;
  let choiceX = chooseOnAxis(edgeX, lockedAxis === 'x' ? null : snapSpacing(candidates.spacing, 'x', rect, threshold),
    previous?.x, hysteresis);
  let choiceY = chooseOnAxis(edgeY, lockedAxis === 'y' ? null : snapSpacing(candidates.spacing, 'y', rect, threshold),
    previous?.y, hysteresis);
  let snapped = rect;
  let spacingsX: SnapSpacing[] = [];
  let spacingsY: SnapSpacing[] = [];
  // 每轮最多撤掉一条轴的等距，撤掉后另一轴的交叉位置会变，再复核一轮；至多三轮。
  for (;;) {
    snapped = { ...rect, x: rect.x + choiceX.offset, y: rect.y + choiceY.offset };
    spacingsX = choiceX.spacing ? spacingMarks(candidates.spacing, 'x', snapped, choiceX.spacing.gap) : [];
    spacingsY = choiceY.spacing ? spacingMarks(candidates.spacing, 'y', snapped, choiceY.spacing.gap) : [];
    if (choiceX.spacing && !spacingsX.length) choiceX = chooseOnAxis(edgeX, null);
    else if (choiceY.spacing && !spacingsY.length) choiceY = chooseOnAxis(edgeY, null);
    else break;
  }
  const dx = choiceX.offset;
  const dy = choiceY.offset;
  return {
    dx,
    dy,
    guides: [
      ...(choiceX.edge ? guidesOnAxis('x', candidates.x, xs.map(value => value + dx), snapped.y, snapped.y + rect.height) : []),
      ...(choiceY.edge ? guidesOnAxis('y', candidates.y, ys.map(value => value + dy), snapped.x, snapped.x + rect.width) : []),
    ],
    spacings: [...spacingsX, ...spacingsY],
    kinds: { x: kindOf(choiceX), y: kindOf(choiceY) },
  };
}

/**
 * 跟着被拖节点一起动的节点不能当候选，否则会吸到自己身上。逐层收：
 * 分组成员 → 成员里结果组封面的成员 → ……
 */
export function canvasSnapFollowerIds(
  nodes: readonly CanvasNode[],
  draggedIds: ReadonlySet<string>,
  immovable?: ReadonlySet<string>,
): Set<string> {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const followers = new Set<string>();
  const pending = [...draggedIds];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    const node = byId.get(id);
    const members = node?.type === 'group'
      ? node.data.member_node_ids
      : node?.type === 'image' ? node.data.result_stack?.member_node_ids ?? [] : [];
    for (const member of members) {
      if (draggedIds.has(member) || followers.has(member) || immovable?.has(member)) continue;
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

/** 一帧要画的参考线与间距标注。 */
export interface SnapMarks {
  guides: readonly SnapGuide[];
  spacings: readonly SnapSpacing[];
}

function sameSegments<T extends SnapGuide>(a: readonly T[], b: readonly T[]): boolean {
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
  /** 按住 Shift：位移只保留一轴。 */
  axisLock: boolean;
  /**
   * 锁住的轴：按下 Shift 时按当时的位移定，按着 Shift 起拖则等位移首次超过 AXIS_LOCK_PX 再定；
   * 按住期间不再改，松开清掉，下次按下重新定。
   */
  lockedAxis: SnapGuide['axis'] | null;
  /** 锚点相对起点的最近一次原始位移。 */
  lastMove: XYPosition;
  /** AXIS_LOCK_PX 换算成画布坐标。 */
  lockDistance: number;
  /** 最近一批拖动中的原始 position change；切换 Shift 时用它就地重算，不等下一次鼠标移动。 */
  lastChanges: NodeChange<Node>[] | null;
  /** 上一帧的吸附类型，边缘与等距之间的迟滞用。 */
  previous: SnapPrevious;
  /** 鼠标已松开：之后的按键不再重算（拖动结束事件若丢失，会话不该靠按 Shift 反复重放旧位移）。 */
  released: boolean;
  dispose: () => void;
}

const NO_MARKS: SnapMarks = { guides: [], spacings: [] };
const NO_OFFSET: XYPosition = { x: 0, y: 0 };

/** 边缘与等距之间换吸附类型前，另一方要再近出的距离，屏幕像素。 */
const SNAP_HYSTERESIS_PX = 1.5;
/** 候选范围：视口四周各外扩的屏数。外扩太多，放大时会吸到看不见的远处节点。 */
const CANDIDATE_MARGIN_SCREENS = 0.2;

/** 锁轴前要先移出的距离，屏幕像素；太近时还看不出方向。 */
const AXIS_LOCK_PX = 4;

/** 锁轴：|dx| 与 |dy| 里较小的那一轴被锁回起点；相等时保留水平。位移还不到 distance 时不定轴。 */
function lockedAxisOf(move: XYPosition, distance: number): SnapGuide['axis'] | null {
  if (Math.max(Math.abs(move.x), Math.abs(move.y)) <= distance) return null;
  return Math.abs(move.x) >= Math.abs(move.y) ? 'y' : 'x';
}

/**
 * 一次拖动的吸附会话。拖动开始建候选，onNodesChange 里改写拖动中的位置，结束时清掉。
 * 参考线放在自己的小 store 里，只有参考线组件订阅，拖动不会让别处重渲染。
 */
export function createCanvasSnapController() {
  let session: SnapSession | null = null;
  let marks = NO_MARKS;
  let offset = NO_OFFSET;
  const listeners = new Set<() => void>();

  const setMarks = (next: SnapMarks) => {
    if (sameSegments(marks.guides, next.guides) && sameSegments(marks.spacings, next.spacings)) return;
    marks = next.guides.length || next.spacings.length ? next : NO_MARKS;
    for (const listener of listeners) listener();
  };

  const end = () => {
    session?.dispose();
    session = null;
    offset = NO_OFFSET;
    setMarks(NO_MARKS);
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getMarks: () => marks,
    /**
     * 候选只取视口及四周外扩 CANDIDATE_MARGIN_SCREENS 屏内、可见的画布节点；被拖节点和跟着动的节点不参与。
     * apply 把按键前最近一批原始 change 再送一遍（经 onNodesChange 重算）：拖动中按下 / 松开 Shift、Alt 时立即生效。
     */
    begin(
      state: SnapFlowState,
      draggedIds: readonly string[],
      followerIds: ReadonlySet<string>,
      keys: { altKey: boolean; shiftKey: boolean },
      apply: (changes: NodeChange<Node>[]) => void,
    ) {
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
      const marginX = viewWidth * CANDIDATE_MARGIN_SCREENS;
      const marginY = viewHeight * CANDIDATE_MARGIN_SCREENS;
      const bounds = {
        x: -tx / zoom - marginX, y: -ty / zoom - marginY, width: viewWidth + marginX * 2, height: viewHeight + marginY * 2,
      };
      const rects: SnapRect[] = [];
      for (const node of state.nodeLookup.values()) {
        if (node.type !== 'canvasNode' || node.hidden || dragged.has(node.id) || followerIds.has(node.id)) continue;
        const rect = rectOf(node);
        if (rect) rects.push(rect);
      }
      const onKey = (event: KeyboardEvent) => {
        if (!session) return;
        if (session.released) {
          end();
          return;
        }
        if (event.key === 'Shift') {
          const axisLock = event.type === 'keydown';
          if (session.axisLock === axisLock) return;
          session.axisLock = axisLock;
          session.lockedAxis = axisLock ? lockedAxisOf(session.lastMove, session.lockDistance) : null;
          if (session.lastChanges) apply(session.lastChanges);
          return;
        }
        if (event.key !== 'Alt') return;
        event.preventDefault();
        const disabled = event.type === 'keydown';
        if (session.disabled === disabled) return;
        session.disabled = disabled;
        if (session.lastChanges) apply(session.lastChanges);
        else if (disabled) setMarks(NO_MARKS);
      };
      const onRelease = () => {
        if (session) session.released = true;
      };
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('keyup', onKey, true);
      window.addEventListener('pointerup', onRelease, true);
      window.addEventListener('blur', onRelease);
      session = {
        starts,
        startRect: { x: left, y: top, width: right - left, height: bottom - top },
        candidates: buildSnapCandidates(rects, bounds),
        threshold: SNAP_THRESHOLD_PX / zoom,
        disabled: keys.altKey,
        axisLock: keys.shiftKey,
        lockedAxis: null,
        lastMove: NO_OFFSET,
        lockDistance: AXIS_LOCK_PX / zoom,
        lastChanges: null,
        previous: { x: null, y: null, hysteresis: SNAP_HYSTERESIS_PX / zoom },
        released: false,
        dispose: () => {
          window.removeEventListener('keydown', onKey, true);
          window.removeEventListener('keyup', onKey, true);
          window.removeEventListener('pointerup', onRelease, true);
          window.removeEventListener('blur', onRelease);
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
      current.lastChanges = anchor.dragging
        ? changes.filter(change => change.type === 'position' && current.starts.has(change.id)) as NodeChange<Node>[]
        : null;
      const start = current.starts.get(anchor.id)!;
      const moveX = anchor.position.x - start.x;
      const moveY = anchor.position.y - start.y;
      current.lastMove = { x: moveX, y: moveY };
      if (current.axisLock && !current.lockedAxis) {
        current.lockedAxis = lockedAxisOf(current.lastMove, current.lockDistance);
      }
      const lockedAxis = current.axisLock ? current.lockedAxis : null;
      // 锁住的轴整体退回起点：被拖节点一起平移，所以按锚点算出的回退量对每个节点都一样。
      const lockX = lockedAxis === 'x' ? -moveX : 0;
      const lockY = lockedAxis === 'y' ? -moveY : 0;
      const rect = {
        ...current.startRect,
        x: current.startRect.x + moveX + lockX,
        y: current.startRect.y + moveY + lockY,
      };
      const result = current.disabled
        ? { dx: 0, dy: 0, ...NO_MARKS, kinds: { x: null, y: null } }
        : snapMovingRect(rect, current.candidates, current.threshold, lockedAxis, current.previous);
      current.previous = { ...current.previous, ...result.kinds };
      setMarks(anchor.dragging ? { guides: result.guides, spacings: result.spacings } : NO_MARKS);
      const dx = result.dx + lockX;
      const dy = result.dy + lockY;
      offset = { x: dx, y: dy };
      if (!dx && !dy) return changes;
      return changes.map(change => (
        change.type === 'position' && change.position && current.starts.has(change.id)
          ? { ...change, position: { x: change.position.x + dx, y: change.position.y + dy } }
          : change
      ));
    },
    /** 套上最近一次锁轴与吸附的位移：协作广播和文档用同一份结果。 */
    snapped(position: XYPosition): XYPosition {
      return { x: position.x + offset.x, y: position.y + offset.y };
    },
    end,
  };
}

export type CanvasSnapController = ReturnType<typeof createCanvasSnapController>;

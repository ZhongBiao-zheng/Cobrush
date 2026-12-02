import type { SnapRect } from '@/pages/canvas/canvasSnapGuides';

/**
 * 等距吸附：被拖外框与同一行（或同一列）左右相邻节点的间距吸到相等，
 * 或延续相邻两节点已有的间距。按轴各算一份，x 轴量水平间距、y 轴量垂直间距。
 */

/** 一条轴上的矩形：a 是被量间距的主轴，b 是判断「同一行 / 列」的交叉轴。 */
interface Span {
  a0: number;
  a1: number;
  b0: number;
  b1: number;
}

/**
 * 一条轴的交叉轴区间索引：spans 按 b0 升序，maxEnd 是其上的最大 b1 线段树（叶子从 size 起）。
 * 查「交叉轴与某区间重叠」时，b0 前缀二分截断，再只下探 maxEnd 超过下界的子树。
 * beforeOf / afterOf 缓存静态节点自己那一行的前后邻居：候选在一次拖动里不变，查过一次就复用。
 */
interface AxisIndex {
  spans: Span[];
  size: number;
  maxEnd: Float64Array;
  beforeOf: Map<Span, Span | null>;
  afterOf: Map<Span, Span | null>;
}

export interface SpacingCandidates {
  x: AxisIndex;
  y: AxisIndex;
}

/**
 * 一段相等间距。axis 为 x 时是水平一段：x 从 from 到 to，画在 y = at；y 同理。画布坐标。
 * outer 是两个节点在交叉轴上的最远边（x 轴时是两者底边里更靠下的那条），窄缝放不下数字时标签挪到它外侧。
 */
export interface SnapSpacing {
  axis: 'x' | 'y';
  at: number;
  from: number;
  to: number;
  gap: number;
  outer: number;
}

/** 一条轴的等距吸附命中：offset 是主轴位移，gap 是吸附后两侧要相等的间距。 */
export interface SpacingHit {
  offset: number;
  gap: number;
}

interface RowNeighbors {
  before: Span | null;
  after: Span | null;
}

/** 已有间距判相等的容差，画布坐标。 */
const SPACING_EPSILON = 0.5;
/** 被拖外框每一侧最多标出的段数，超出的不画，逐帧开销与链长无关。 */
const MAX_SIDE_MARKS = 6;

function spanOf(rect: SnapRect, axis: SnapSpacing['axis']): Span {
  return axis === 'x'
    ? { a0: rect.x, a1: rect.x + rect.width, b0: rect.y, b1: rect.y + rect.height }
    : { a0: rect.y, a1: rect.y + rect.height, b0: rect.x, b1: rect.x + rect.width };
}

/** [0, count) 里第一个 passes 为真的位置；passes 须单调（先假后真）。 */
function firstPassing(count: number, passes: (position: number) => boolean): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (passes(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}

/** 排序加建树，O(m log m)。 */
function buildAxis(rects: readonly SnapRect[], axis: SnapSpacing['axis']): AxisIndex {
  const spans = rects.map(rect => spanOf(rect, axis)).sort((a, b) => a.b0 - b.b0);
  let size = 1;
  while (size < spans.length) size *= 2;
  const maxEnd = new Float64Array(size * 2).fill(-Infinity);
  spans.forEach((span, index) => { maxEnd[size + index] = span.b1; });
  for (let node = size - 1; node >= 1; node -= 1) maxEnd[node] = Math.max(maxEnd[node * 2], maxEnd[node * 2 + 1]);
  return { spans, size, maxEnd, beforeOf: new Map(), afterOf: new Map() };
}

export function buildSpacingCandidates(rects: readonly SnapRect[]): SpacingCandidates {
  return { x: buildAxis(rects, 'x'), y: buildAxis(rects, 'y') };
}

/**
 * 交叉轴与 span 重叠（长度 > 0，只碰边不算）的候选里，主轴前后最近的一个。
 * O(log m + k log m)，k 为同一行的候选数；span 自身与自己主轴重叠，不会被当成邻居。
 */
function rowNeighbors(index: AxisIndex, span: Span): RowNeighbors {
  const { spans, size, maxEnd } = index;
  const end = firstPassing(spans.length, position => spans[position].b0 >= span.b1);
  let before: Span | null = null;
  let after: Span | null = null;
  const walk = (node: number, left: number, right: number) => {
    if (left >= end || maxEnd[node] <= span.b0) return;
    if (right - left === 1) {
      const other = spans[left];
      if (other.a1 <= span.a0) {
        if (!before || other.a1 > before.a1) before = other;
      } else if (other.a0 >= span.a1) {
        if (!after || other.a0 < after.a0) after = other;
      }
      return;
    }
    const middle = (left + right) >>> 1;
    walk(node * 2, left, middle);
    walk(node * 2 + 1, middle, right);
  };
  walk(1, 0, size);
  return { before, after };
}

/** 静态节点在自己那一行主轴前（或后）最近的邻居，拖动会话内缓存。 */
function staticNeighbor(index: AxisIndex, span: Span, side: keyof RowNeighbors): Span | null {
  const cache = side === 'before' ? index.beforeOf : index.afterOf;
  let neighbor = cache.get(span);
  if (neighbor === undefined) {
    neighbor = rowNeighbors(index, span)[side];
    cache.set(span, neighbor);
  }
  return neighbor;
}

/** 链上交叉轴的共同重叠区间；为空（长度 <= 0）返回 null。 */
function commonCross(band: Pick<Span, 'b0' | 'b1'>, span: Span): Pick<Span, 'b0' | 'b1'> | null {
  const b0 = Math.max(band.b0, span.b0);
  const b1 = Math.min(band.b1, span.b1);
  return b1 > b0 ? { b0, b1 } : null;
}

/**
 * 外框与邻居起，沿一侧逐个取静态邻居，直到间距不等、交叉轴失去整条链的共同重叠、或达到段数上限。
 * 返回链上依次的节点（不含被拖外框）。
 */
function chainFrom(
  index: AxisIndex,
  moving: Span,
  first: Span,
  side: keyof RowNeighbors,
  limit: number,
  accepts: (gap: number) => boolean,
): Span[] {
  const chain = [first];
  let band = commonCross(moving, first);
  while (band && chain.length < limit) {
    const current = chain[chain.length - 1];
    const next = staticNeighbor(index, current, side);
    if (!next) break;
    const nextBand = commonCross(band, next);
    if (!nextBand || !accepts(side === 'before' ? current.a0 - next.a1 : next.a0 - current.a1)) break;
    chain.push(next);
    band = nextBand;
  }
  return chain;
}

/**
 * 被拖外框在一条轴上的等距吸附：两侧等距、延续前邻居左侧的间距、延续后邻居右侧的间距，取位移最小的。
 * 最多三次行查询，O(log m + k log m)。
 */
export function snapSpacing(
  candidates: SpacingCandidates,
  axis: SnapSpacing['axis'],
  rect: SnapRect,
  threshold: number,
): SpacingHit | null {
  const index = candidates[axis];
  const moving = spanOf(rect, axis);
  const { before, after } = rowNeighbors(index, moving);
  const hits: SpacingHit[] = [];
  const gapBefore = before ? moving.a0 - before.a1 : null;
  const gapAfter = after ? after.a0 - moving.a1 : null;
  if (gapBefore !== null && gapAfter !== null) {
    hits.push({ offset: (gapAfter - gapBefore) / 2, gap: (gapBefore + gapAfter) / 2 });
  }
  const outer = before && chainFrom(index, moving, before, 'before', 2, () => true)[1];
  if (before && outer && gapBefore !== null) {
    const gap = before.a0 - outer.a1;
    hits.push({ offset: gap - gapBefore, gap });
  }
  const far = after && chainFrom(index, moving, after, 'after', 2, () => true)[1];
  if (after && far && gapAfter !== null) {
    const gap = far.a0 - after.a1;
    hits.push({ offset: gapAfter - gap, gap });
  }
  let best: SpacingHit | null = null;
  for (const hit of hits) {
    if (hit.gap <= SPACING_EPSILON || Math.abs(hit.offset) > threshold) continue;
    if (!best || Math.abs(hit.offset) < Math.abs(best.offset)) best = hit;
  }
  return best;
}

/** 两个矩形之间的一段间距标注，画在交叉轴重叠区的正中。 */
function mark(axis: SnapSpacing['axis'], first: Span, second: Span): SnapSpacing {
  const at = (Math.max(first.b0, second.b0) + Math.min(first.b1, second.b1)) / 2;
  return { axis, at, from: first.a1, to: second.a0, gap: second.a0 - first.a1, outer: Math.max(first.b1, second.b1) };
}

/**
 * 按吸附后的最终外框（两条轴的位移都已套上）重新取同一行的邻居，标出所有等于 gap 的间距：
 * 外框两侧，再沿邻居链向外延伸，每侧最多 MAX_SIDE_MARKS 段，链上节点须有共同的交叉轴重叠。
 * 少于两段不算等距，返回空——调用方据此放弃这次等距吸附。
 * 一次行查询加至多 2 × MAX_SIDE_MARKS 次缓存查找，O(log m + k log m)。
 */
export function spacingMarks(
  candidates: SpacingCandidates,
  axis: SnapSpacing['axis'],
  rect: SnapRect,
  gap: number,
): SnapSpacing[] {
  const index = candidates[axis];
  const moving = spanOf(rect, axis);
  const equal = (value: number) => Math.abs(value - gap) <= SPACING_EPSILON;
  const { before, after } = rowNeighbors(index, moving);
  const marks: SnapSpacing[] = [];
  if (before && equal(moving.a0 - before.a1)) {
    const chain = chainFrom(index, moving, before, 'before', MAX_SIDE_MARKS, equal);
    marks.push(mark(axis, before, moving));
    for (let step = 1; step < chain.length; step += 1) marks.push(mark(axis, chain[step], chain[step - 1]));
  }
  if (after && equal(after.a0 - moving.a1)) {
    const chain = chainFrom(index, moving, after, 'after', MAX_SIDE_MARKS, equal);
    marks.push(mark(axis, moving, after));
    for (let step = 1; step < chain.length; step += 1) marks.push(mark(axis, chain[step - 1], chain[step]));
  }
  return marks.length >= 2 ? marks : [];
}

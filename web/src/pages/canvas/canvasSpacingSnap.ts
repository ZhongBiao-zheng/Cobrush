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

/** 一条轴的索引：spans 按 b0 升序；before / after 是每个矩形在自己那一行里主轴前后最近的邻居下标，-1 表示没有。 */
interface AxisIndex {
  spans: Span[];
  maxCross: number;
  before: Int32Array;
  after: Int32Array;
}

export interface SpacingCandidates {
  x: AxisIndex;
  y: AxisIndex;
}

/** 一段相等间距。axis 为 x 时是水平一段：x 从 from 到 to，画在 y = at；y 同理。画布坐标。 */
export interface SnapSpacing {
  axis: 'x' | 'y';
  at: number;
  from: number;
  to: number;
  gap: number;
}

/** 一条轴的等距吸附命中：offset 是主轴位移，before / after 是被拖外框两侧的邻居，gap 是吸附后要标的间距。 */
export interface SpacingHit {
  offset: number;
  gap: number;
  before: number;
  after: number;
}

/** 已有间距判相等的容差，画布坐标。 */
const SPACING_EPSILON = 0.5;

function spanOf(rect: SnapRect, axis: SnapSpacing['axis']): Span {
  return axis === 'x'
    ? { a0: rect.x, a1: rect.x + rect.width, b0: rect.y, b1: rect.y + rect.height }
    : { a0: rect.y, a1: rect.y + rect.height, b0: rect.x, b1: rect.x + rect.width };
}

function crossOverlaps(a: Span, b: Span): boolean {
  return a.b0 < b.b1 && a.b1 > b.b0;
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

/**
 * 每个矩形找同一行里前后最近的邻居：按 a1 / a0 排好后二分定位，再往外走到第一个交叉轴重叠的。
 * 一般 O(m log m)，整屏都错开成不同行时最坏 O(m²)，只在拖动开始做一次。
 */
function buildAxis(rects: readonly SnapRect[], axis: SnapSpacing['axis']): AxisIndex {
  const spans = rects.map(rect => spanOf(rect, axis)).sort((a, b) => a.b0 - b.b0);
  const count = spans.length;
  const byEnd = Array.from({ length: count }, (_, index) => index).sort((a, b) => spans[a].a1 - spans[b].a1);
  const byStart = Array.from({ length: count }, (_, index) => index).sort((a, b) => spans[a].a0 - spans[b].a0);
  const before = new Int32Array(count).fill(-1);
  const after = new Int32Array(count).fill(-1);
  let maxCross = 0;
  for (let index = 0; index < count; index += 1) {
    const span = spans[index];
    maxCross = Math.max(maxCross, span.b1 - span.b0);
    for (let k = firstPassing(count, position => spans[byEnd[position]].a1 > span.a0) - 1; k >= 0; k -= 1) {
      if (crossOverlaps(spans[byEnd[k]], span)) { before[index] = byEnd[k]; break; }
    }
    for (let k = firstPassing(count, position => spans[byStart[position]].a0 >= span.a1); k < count; k += 1) {
      if (crossOverlaps(spans[byStart[k]], span)) { after[index] = byStart[k]; break; }
    }
  }
  return { spans, maxCross, before, after };
}

export function buildSpacingCandidates(rects: readonly SnapRect[]): SpacingCandidates {
  return { x: buildAxis(rects, 'x'), y: buildAxis(rects, 'y') };
}

/**
 * 被拖外框在一条轴上的等距吸附。二分找到交叉轴可能重叠的一段，只扫这一段（k 个）找前后邻居，
 * 再比三种候选：两侧等距、延续前邻居左侧的间距、延续后邻居右侧的间距。O(log m + k)。
 */
export function snapSpacing(
  candidates: SpacingCandidates,
  axis: SnapSpacing['axis'],
  rect: SnapRect,
  threshold: number,
): SpacingHit | null {
  const index = candidates[axis];
  const { spans } = index;
  const moving = spanOf(rect, axis);
  let before = -1;
  let after = -1;
  const start = firstPassing(spans.length, position => spans[position].b0 >= moving.b0 - index.maxCross);
  for (let k = start; k < spans.length && spans[k].b0 < moving.b1; k += 1) {
    const span = spans[k];
    if (span.b1 <= moving.b0) continue;
    if (span.a1 <= moving.a0) {
      if (before === -1 || span.a1 > spans[before].a1) before = k;
    } else if (span.a0 >= moving.a1) {
      if (after === -1 || span.a0 < spans[after].a0) after = k;
    }
  }
  let best: SpacingHit | null = null;
  const consider = (offset: number, gap: number) => {
    if (gap <= SPACING_EPSILON || Math.abs(offset) > threshold) return;
    if (best === null || Math.abs(offset) < Math.abs(best.offset)) best = { offset, gap, before, after };
  };
  const gapBefore = before === -1 ? null : moving.a0 - spans[before].a1;
  const gapAfter = after === -1 ? null : spans[after].a0 - moving.a1;
  if (gapBefore !== null && gapAfter !== null && Math.abs(gapAfter - gapBefore) <= threshold) {
    consider((gapAfter - gapBefore) / 2, (gapBefore + gapAfter) / 2);
  }
  if (gapBefore !== null && index.before[before] !== -1) {
    const gap = spans[before].a0 - spans[index.before[before]].a1;
    consider(gap - gapBefore, gap);
  }
  if (gapAfter !== null && index.after[after] !== -1) {
    const gap = spans[index.after[after]].a0 - spans[after].a1;
    consider(gapAfter - gap, gap);
  }
  return best;
}

/** 两个矩形之间的一段间距标注，画在交叉轴重叠区的正中。 */
function mark(axis: SnapSpacing['axis'], first: Span, second: Span): SnapSpacing {
  const at = (Math.max(first.b0, second.b0) + Math.min(first.b1, second.b1)) / 2;
  return { axis, at, from: first.a1, to: second.a0, gap: second.a0 - first.a1 };
}

/**
 * 吸附后（rect 已是最终位置）标出所有等于 gap 的间距：被拖外框两侧，再沿邻居链向外延伸。
 * 链上每步主轴严格后退，必然终止；O(k)，k 为标出的段数。少于两段不算等距，返回空。
 */
export function spacingMarks(
  candidates: SpacingCandidates,
  axis: SnapSpacing['axis'],
  rect: SnapRect,
  hit: SpacingHit,
): SnapSpacing[] {
  const index = candidates[axis];
  const { spans } = index;
  const moving = spanOf(rect, axis);
  const equal = (gap: number) => Math.abs(gap - hit.gap) <= SPACING_EPSILON;
  const marks: SnapSpacing[] = [];
  if (hit.before !== -1 && equal(moving.a0 - spans[hit.before].a1)) {
    marks.push(mark(axis, spans[hit.before], moving));
    for (let current = hit.before, next = index.before[current]; next !== -1; current = next, next = index.before[current]) {
      if (!equal(spans[current].a0 - spans[next].a1)) break;
      marks.push(mark(axis, spans[next], spans[current]));
    }
  }
  if (hit.after !== -1 && equal(spans[hit.after].a0 - moving.a1)) {
    marks.push(mark(axis, moving, spans[hit.after]));
    for (let current = hit.after, next = index.after[current]; next !== -1; current = next, next = index.after[current]) {
      if (!equal(spans[next].a0 - spans[current].a1)) break;
      marks.push(mark(axis, spans[current], spans[next]));
    }
  }
  return marks.length >= 2 ? marks : [];
}

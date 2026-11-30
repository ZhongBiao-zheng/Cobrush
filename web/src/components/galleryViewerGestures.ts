/** 作品大图（GalleryViewer）跟手手势用到的纯计算：越界阻尼、松手速度、读元素当前的视觉位置。 */

/** 越界阻尼的系数：越拉越沉，渐近于 dimension，拉多远都拉不出一整屏空白（iOS 同款曲线）。 */
const RUBBER_BAND = 0.55;

/** 越过边界 overshoot 像素时实际跟手的距离（渐近，不是线性折半）。 */
export function rubberBand(overshoot: number, dimension: number) {
  if (!dimension) return 0;
  const sign = Math.sign(overshoot);
  const distance = Math.abs(overshoot);
  return sign * (1 - 1 / ((distance * RUBBER_BAND) / dimension + 1)) * dimension;
}

/** 把 value 收进 [-limit, limit]，超出部分按阻尼跟手。 */
export function rubberClamp(value: number, limit: number, dimension: number) {
  if (value > limit) return limit + rubberBand(value - limit, dimension);
  if (value < -limit) return -limit + rubberBand(value + limit, dimension);
  return value;
}

export const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

type Sample = { t: number; x: number; y: number };

/** 松手速度只看最后一小段（默认 60ms）：慢拖之后快甩照样算快，停住再松手算 0。单位 px/ms。 */
export function releaseVelocity(samples: readonly Sample[], now: number, windowMs = 60) {
  const last = samples[samples.length - 1];
  if (!last || now - last.t > windowMs) return { x: 0, y: 0 };
  const anchor = samples.find(sample => sample.t >= last.t - windowMs) ?? last;
  const dt = last.t - anchor.t;
  if (dt <= 0) return { x: 0, y: 0 };
  return { x: (last.x - anchor.x) / dt, y: (last.y - anchor.y) / dt };
}

/** 采样只留最近一段，拖很久也不攒内存。 */
export function pushSample(samples: Sample[], sample: Sample, keepMs = 120) {
  samples.push(sample);
  while (samples.length > 2 && sample.t - samples[0].t > keepMs) samples.shift();
}

/** 元素此刻的平移与等比缩放（动画进行中也是当前帧的值）；computed transform 是 matrix() 或 matrix3d()。 */
export function readTransform(element: HTMLElement | null) {
  if (!element || typeof getComputedStyle !== 'function') return null;
  const value = getComputedStyle(element).transform;
  if (!value || value === 'none') return { x: 0, y: 0, scale: 1 };
  const n = value.slice(value.indexOf('(') + 1, -1).split(',').map(Number);
  if (n.length === 6) return { scale: n[0], x: n[4], y: n[5] };
  if (n.length === 16) return { scale: n[0], x: n[12], y: n[13] };
  return null;
}

export type ZoomView = { scale: number; x: number; y: number };
type Vector = { x: number; y: number };

/** 以缩放层中心为原点：缩放到 scale 时让 anchor 处的画面落到 target（滚轮、双击时两者相同；捏合时 target 跟着两指中点走）。
 *  平移按 limits 夹住；缩回 1 就归位。 */
export function zoomAround(view: ZoomView, scale: number, anchor: Vector, target: Vector, limits: Vector): ZoomView {
  if (scale <= 1 + 1e-3) return { scale: 1, x: 0, y: 0 };
  const factor = scale / view.scale;
  return {
    scale,
    x: clamp(target.x - factor * (anchor.x - view.x), -limits.x, limits.x),
    y: clamp(target.y - factor * (anchor.y - view.y), -limits.y, limits.y),
  };
}

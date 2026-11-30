import { useEffect, useRef } from 'react';

import { motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { cn } from '@/lib/utils';

/**
 * 生成中的流动波点：方格点阵，点的大小随几团缓慢游走的浓度场变化，点色取主题四色
 * （--primary、--brand-2/3/4）流动混合。只表示「正在生成」，不表达进度。
 *
 * 性能（2026-11-30 原型实测，20 张 252×448 卡同屏、DPR 2）：逐点浓度用可分离高斯（每行每列各算一次），
 * 颜色画在十几像素宽的小画布上（实心圆 + 模糊）再放大套进点阵，每帧脚本约 6ms；WebGL 每卡一个上下文，20 张时丢了 4 个，不用。
 * 所有实例共用一个 30fps 的循环；不在视口内的不画，页面隐藏时浏览器自动停；减弱动态效果时只画一帧静止图。
 */

const STEP_PX = 8;
const MIN_RADIUS_PX = 0.55;
const MAX_RADIUS_PX = 3.3;
const MAX_DPR = 2;
const FRAME_MS = 1000 / 30;
const COLOR_REFRESH_MS = 1000;
const TINT_BLUR_PX = 3;
const COLOR_VARS = ['--primary', '--brand-2', '--brand-3', '--brand-4'] as const;
/** 浓度分档：低于 below 的点用这一档的不透明度。 */
const TIERS = [
  { below: 0.22, alpha: 0.32 },
  { below: 0.55, alpha: 0.68 },
  { below: Infinity, alpha: 1 },
] as const;
/** 浓度团块：中心沿李萨如曲线游走（归一化坐标），sigma 为团块半径。 */
const BLOBS = [
  { ax: 0.38, ay: 0.34, fx: 0.23, fy: 0.17, phase: 0, sigma: 0.26, weight: 1 },
  { ax: 0.34, ay: 0.4, fx: 0.15, fy: 0.21, phase: 2.1, sigma: 0.2, weight: 0.85 },
  { ax: 0.42, ay: 0.3, fx: 0.19, fy: 0.13, phase: 4.2, sigma: 0.16, weight: 0.7 },
] as const;

interface Instance {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  tint: HTMLCanvasElement;
  tintCtx: CanvasRenderingContext2D;
  width: number;
  height: number;
  dpr: number;
  visible: boolean;
  seed: number;
}

const instances = new Set<Instance>();
let frame = 0;
let lastDraw = 0;
let palette: { at: number; colors: string[] } | null = null;

/** 主题四色原样交给画布（hex、oklch 都行）；变量为空的那色跳过。 */
function themeColors(from: Element, now: number): string[] {
  if (palette && now - palette.at < COLOR_REFRESH_MS) return palette.colors;
  const style = getComputedStyle(from);
  palette = { at: now, colors: COLOR_VARS.map(name => style.getPropertyValue(name).trim()).filter(Boolean) };
  return palette.colors;
}

function draw(instance: Instance, seconds: number, colors: string[]) {
  const { ctx, tint, tintCtx, width, height, dpr } = instance;
  if (width <= 0 || height <= 0) return;
  const t = seconds + instance.seed;
  const cols = Math.ceil(width / STEP_PX);
  const rows = Math.ceil(height / STEP_PX);
  const span = Math.max(width, height);
  // 可分离高斯：g(x, y) = gx(x)·gy(y)，每个团块每列、每行各算一次 exp，逐点只剩乘加。
  const gx = BLOBS.map(blob => {
    const cx = (0.5 + blob.ax * Math.sin(t * blob.fx + blob.phase)) * width / span;
    const k = 1 / (2 * blob.sigma * blob.sigma);
    return Float32Array.from({ length: cols }, (_, i) => {
      const d = ((i + 0.5) * STEP_PX) / span - cx;
      return blob.weight * Math.exp(-d * d * k);
    });
  });
  const gy = BLOBS.map(blob => {
    const cy = (0.5 + blob.ay * Math.cos(t * blob.fy + blob.phase * 1.3)) * height / span;
    const k = 1 / (2 * blob.sigma * blob.sigma);
    return Float32Array.from({ length: rows }, (_, j) => {
      const d = ((j + 0.5) * STEP_PX) / span - cy;
      return Math.exp(-d * d * k);
    });
  });
  const ripple = Float32Array.from({ length: cols }, (_, i) => 0.06 * Math.sin(i * 0.45 + t * 0.9));

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.clearRect(0, 0, width, height);
  // 点按浓度分三档透明度，各一条路径：稀处的小点淡下去，团块更显眼，每帧仍只有三次填充。
  const paths = TIERS.map(() => new Path2D());
  for (let j = 0; j < rows; j++) {
    const y = (j + 0.5) * STEP_PX;
    for (let i = 0; i < cols; i++) {
      let density = ripple[i];
      for (let b = 0; b < BLOBS.length; b++) density += gx[b][i] * gy[b][j];
      density = density < 0 ? 0 : density > 1 ? 1 : density;
      const radius = MIN_RADIUS_PX + (MAX_RADIUS_PX - MIN_RADIUS_PX) * density * density * (3 - 2 * density);
      const x = (i + 0.5) * STEP_PX;
      const path = paths[density < TIERS[0].below ? 0 : density < TIERS[1].below ? 1 : 2];
      path.moveTo(x + radius, y);
      path.arc(x, y, radius, 0, Math.PI * 2);
    }
  }
  // 这一层只当遮罩用（下面 source-in 只取它的不透明度），颜色不会显示出来。
  ctx.fillStyle = 'white';
  TIERS.forEach((tier, k) => {
    ctx.globalAlpha = tier.alpha;
    ctx.fill(paths[k]);
  });
  ctx.globalAlpha = 1;

  // 流光：四色光斑各自游走，在小画布上画实心圆再模糊，放大后套进点阵。
  if (colors.length === 0) return;
  const tw = tint.width;
  const th = tint.height;
  tintCtx.filter = 'none';
  tintCtx.fillStyle = colors[Math.min(1, colors.length - 1)];
  tintCtx.fillRect(0, 0, tw, th);
  tintCtx.filter = `blur(${TINT_BLUR_PX}px)`;
  colors.forEach((color, k) => {
    tintCtx.fillStyle = color;
    tintCtx.beginPath();
    tintCtx.arc(
      tw * (0.5 + 0.45 * Math.sin(t * 0.21 + k * 1.7)),
      th * (0.5 + 0.45 * Math.cos(t * 0.17 + k * 2.3)),
      Math.max(tw, th) * 0.28,
      0,
      Math.PI * 2,
    );
    tintCtx.fill();
  });
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = 'source-in';
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(tint, 0, 0, instance.canvas.width, instance.canvas.height);
}

function tick(now: number) {
  frame = 0;
  if (instances.size === 0) return;
  frame = requestAnimationFrame(tick);
  if (now - lastDraw < FRAME_MS - 1) return;
  lastDraw = now;
  const first = instances.values().next().value as Instance;
  const colors = themeColors(first.canvas, now);
  for (const instance of instances) if (instance.visible) draw(instance, now / 1000, colors);
}

function resize(instance: Instance, width: number, height: number) {
  instance.width = width;
  instance.height = height;
  instance.dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
  instance.canvas.width = Math.max(1, Math.round(width * instance.dpr));
  instance.canvas.height = Math.max(1, Math.round(height * instance.dpr));
  instance.tint.width = 16;
  instance.tint.height = Math.max(4, Math.min(48, Math.round((16 * height) / Math.max(1, width))));
}

/** 挂上一块波点画布，返回卸载函数。jsdom（无 matchMedia）里什么都不做。 */
function mountDotFlow(canvas: HTMLCanvasElement): () => void {
  if (!motionAvailable()) return () => {};
  const ctx = canvas.getContext('2d');
  const tint = document.createElement('canvas');
  const tintCtx = tint.getContext('2d');
  if (!ctx || !tintCtx) return () => {};
  const instance: Instance = {
    canvas, ctx, tint, tintCtx, width: 0, height: 0, dpr: 1, visible: true, seed: Math.random() * 100,
  };
  const still = prefersReducedMotion();
  const drawStill = () => draw(instance, 0, themeColors(canvas, performance.now()));
  const sizeObserver = new ResizeObserver(([entry]) => {
    resize(instance, entry.contentRect.width, entry.contentRect.height);
    if (still || instance.visible) drawStill();
  });
  sizeObserver.observe(canvas);
  const viewObserver = typeof IntersectionObserver === 'undefined'
    ? null
    : new IntersectionObserver(([entry]) => { instance.visible = entry.isIntersecting; });
  viewObserver?.observe(canvas);
  if (!still) {
    instances.add(instance);
    if (!frame) frame = requestAnimationFrame(tick);
  }
  return () => {
    sizeObserver.disconnect();
    viewObserver?.disconnect();
    instances.delete(instance);
    if (instances.size === 0 && frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
  };
}

/** 铺满父元素（父元素需 relative）。 */
export function DotFlow({ className }: { className?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => (ref.current ? mountDotFlow(ref.current) : undefined), []);
  return (
    <canvas
      ref={ref}
      aria-hidden="true"
      data-dot-flow="true"
      className={cn('pointer-events-none absolute inset-0 size-full', className)}
    />
  );
}

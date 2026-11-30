import { useEffect, useRef } from 'react';

import { motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { cn } from '@/lib/utils';

/**
 * 生成中的流动波点：方格点阵，点的大小随一两团游走的浓度场变化，团块下垫一层淡淡的雾；
 * 点色取主题四色（--dot-flow-1..4，浅色主题压暗保证对白底的对比）流动混合。只表示「正在生成」，不表达进度。
 *
 * 形态按参考逐帧测量（.scratch/motion-polish/compare-report.md）：团块 σ 约 0.12 卡宽、移动约 0.16 卡宽/s，
 * 团外的点小而淡但看得见。
 * 性能（2026-11-30 原型实测，20 张 252×448 卡同屏、DPR 2）：逐点浓度用可分离高斯（每行每列各算一次），
 * 颜色画在十几像素宽的小画布上（实心圆 + 模糊）再放大套进点阵，每帧脚本约 6ms；WebGL 每卡一个上下文，20 张时丢了 4 个，不用。
 * 所有实例共用一个循环：同屏不多于 6 块时 60fps，更多时降到 30fps；不在视口内的不画，页面隐藏时浏览器自动停；
 * 减弱动态效果时只画一帧静止图。
 */

const STEP_PX = 8;
const MIN_RADIUS_RATIO = 0.07;
const MAX_RADIUS_RATIO = 0.43;
const MAX_DPR = 2;
const SMOOTH_FRAME_MS = 1000 / 60;
const BUSY_FRAME_MS = 1000 / 30;
const SMOOTH_LIMIT = 6;
const COLOR_REFRESH_MS = 1000;
const TINT_BLUR_PX = 3;
const TINT_WIDTH_PX = 16;
const FOG_ALPHA = 0.16;
const COLOR_COUNT = 4;
/** 浓度分档：低于 below 的点用这一档的不透明度。 */
const TIERS = [
  { below: 0.2, alpha: 0.38 },
  { below: 0.5, alpha: 0.7 },
  { below: Infinity, alpha: 1 },
] as const;
/** 浓度团块：中心沿李萨如曲线游走，坐标与 sigma 以卡宽为单位。 */
const BLOBS = [
  { ax: 0.36, ay: 0.32, fx: 0.46, fy: 0.37, phase: 0, sigma: 0.13, weight: 1 },
  { ax: 0.3, ay: 0.36, fx: 0.33, fy: 0.49, phase: 2.6, sigma: 0.1, weight: 0.8 },
] as const;

interface Instance {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  tint: HTMLCanvasElement;
  tintCtx: CanvasRenderingContext2D;
  fog: HTMLCanvasElement;
  fogCtx: CanvasRenderingContext2D;
  width: number;
  height: number;
  dpr: number;
  step: number;
  visible: boolean;
  seed: number;
}

const instances = new Set<Instance>();
let frame = 0;
let lastDraw = 0;
let palette: { at: number; colors: string[] } | null = null;
let probe: HTMLSpanElement | null = null;

/** 主题色：用一个隐藏元素按 CSS 变量解析成具体颜色（浅色主题的压暗也在 CSS 里算好），原样交给画布。 */
function themeColors(now: number): string[] {
  if (palette && now - palette.at < COLOR_REFRESH_MS) return palette.colors;
  if (!probe) {
    probe = document.createElement('span');
    probe.hidden = true;
    probe.className = 'dot-flow-palette';
    document.body.appendChild(probe);
  }
  const colors: string[] = [];
  for (let k = 1; k <= COLOR_COUNT; k++) {
    probe.style.color = `var(--dot-flow-${k})`;
    const color = getComputedStyle(probe).color;
    if (color) colors.push(color);
  }
  palette = { at: now, colors };
  return colors;
}

function axis(count: number, step: number, unit: number, center: number, sigma: number, weight: number) {
  const k = 1 / (2 * sigma * sigma);
  return Float32Array.from({ length: count }, (_, i) => {
    const d = ((i + 0.5) * step) / unit - center;
    return weight * Math.exp(-d * d * k);
  });
}

function draw(instance: Instance, seconds: number, colors: string[]) {
  const { ctx, tint, tintCtx, fog, fogCtx, width, height, dpr, step } = instance;
  if (width <= 0 || height <= 0) return;
  const t = seconds + instance.seed;
  const cols = Math.ceil(width / step);
  const rows = Math.ceil(height / step);
  const aspect = height / width;
  // 可分离高斯：g(x, y) = gx(x)·gy(y)，每个团块每列、每行各算一次 exp，逐点只剩乘加。
  const gx = BLOBS.map(blob => axis(cols, step, width, 0.5 + blob.ax * Math.sin(t * blob.fx + blob.phase), blob.sigma, blob.weight));
  const gy = BLOBS.map(blob => axis(rows, step, width,
    aspect * (0.5 + blob.ay * Math.cos(t * blob.fy + blob.phase * 1.3)), blob.sigma, 1));
  const density = (i: number, j: number) => {
    let value = 0;
    for (let b = 0; b < BLOBS.length; b++) value += gx[b][i] * gy[b][j];
    return value > 1 ? 1 : value;
  };

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.clearRect(0, 0, width, height);
  // 点按浓度分三档透明度，各一条路径：团外的小点淡下去，团块更显眼，每帧仍只有三次填充。
  const paths = TIERS.map(() => new Path2D());
  const minRadius = step * MIN_RADIUS_RATIO;
  const maxRadius = step * MAX_RADIUS_RATIO;
  for (let j = 0; j < rows; j++) {
    const y = (j + 0.5) * step;
    for (let i = 0; i < cols; i++) {
      const value = density(i, j);
      const radius = minRadius + (maxRadius - minRadius) * value * value * (3 - 2 * value);
      const x = (i + 0.5) * step;
      const path = paths[value < TIERS[0].below ? 0 : value < TIERS[1].below ? 1 : 2];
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
  if (colors.length === 0) return;

  // 流光：四色光斑各自游走，在小画布上画实心圆再模糊，放大后套进点阵。
  const tw = tint.width;
  const th = tint.height;
  tintCtx.filter = 'none';
  tintCtx.fillStyle = colors[Math.min(1, colors.length - 1)];
  tintCtx.fillRect(0, 0, tw, th);
  tintCtx.filter = `blur(${TINT_BLUR_PX}px)`;
  colors.forEach((color, k) => {
    tintCtx.fillStyle = color;
    tintCtx.beginPath();
    tintCtx.arc(tw * (0.5 + 0.45 * Math.sin(t * 0.35 + k * 1.7)), th * (0.5 + 0.45 * Math.cos(t * 0.29 + k * 2.3)),
      Math.max(tw, th) * 0.28, 0, Math.PI * 2);
    tintCtx.fill();
  });
  tintCtx.filter = 'none';
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalCompositeOperation = 'source-in';
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(tint, 0, 0, instance.canvas.width, instance.canvas.height);

  // 团块下的雾：低分辨率的浓度图当透明度，染上同样的流光，垫在点阵下面。
  const fw = fog.width;
  const fh = fog.height;
  const pixels = fogCtx.createImageData(fw, fh);
  for (let y = 0; y < fh; y++) {
    const j = Math.min(rows - 1, Math.floor(((y + 0.5) / fh) * rows));
    for (let x = 0; x < fw; x++) {
      const i = Math.min(cols - 1, Math.floor(((x + 0.5) / fw) * cols));
      const offset = (y * fw + x) * 4;
      pixels.data[offset] = pixels.data[offset + 1] = pixels.data[offset + 2] = 255;
      pixels.data[offset + 3] = Math.round(255 * FOG_ALPHA * density(i, j));
    }
  }
  fogCtx.globalCompositeOperation = 'source-over';
  fogCtx.putImageData(pixels, 0, 0);
  fogCtx.globalCompositeOperation = 'source-in';
  fogCtx.drawImage(tint, 0, 0, fw, fh);
  ctx.globalCompositeOperation = 'destination-over';
  ctx.drawImage(fog, 0, 0, instance.canvas.width, instance.canvas.height);
  ctx.globalCompositeOperation = 'source-over';
}

function tick(now: number) {
  frame = 0;
  if (instances.size === 0) return;
  frame = requestAnimationFrame(tick);
  let visible = 0;
  for (const instance of instances) if (instance.visible) visible++;
  if (now - lastDraw < (visible > SMOOTH_LIMIT ? BUSY_FRAME_MS : SMOOTH_FRAME_MS) - 1) return;
  lastDraw = now;
  const colors = themeColors(now);
  for (const instance of instances) if (instance.visible) draw(instance, now / 1000, colors);
}

function resize(instance: Instance, width: number, height: number) {
  instance.width = width;
  instance.height = height;
  instance.dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
  instance.canvas.width = Math.max(1, Math.round(width * instance.dpr));
  instance.canvas.height = Math.max(1, Math.round(height * instance.dpr));
  instance.tint.width = TINT_WIDTH_PX;
  instance.tint.height = Math.max(4, Math.min(48, Math.round((TINT_WIDTH_PX * height) / Math.max(1, width))));
  instance.fog.width = Math.max(2, Math.ceil(width / (instance.step * 2)));
  instance.fog.height = Math.max(2, Math.ceil(height / (instance.step * 2)));
}

/** 挂上一块波点画布，返回卸载函数。jsdom（无 matchMedia）里什么都不做。 */
function mountDotFlow(canvas: HTMLCanvasElement, step: number): () => void {
  if (!motionAvailable()) return () => {};
  const ctx = canvas.getContext('2d');
  const tint = document.createElement('canvas');
  const tintCtx = tint.getContext('2d');
  const fog = document.createElement('canvas');
  const fogCtx = fog.getContext('2d');
  if (!ctx || !tintCtx || !fogCtx) return () => {};
  const instance: Instance = {
    canvas, ctx, tint, tintCtx, fog, fogCtx, width: 0, height: 0, dpr: 1, step, visible: true, seed: Math.random() * 100,
  };
  const still = prefersReducedMotion();
  const drawStill = () => draw(instance, 0, themeColors(performance.now()));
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

/** 铺满父元素（父元素需 relative）。step 是点距（px），小尺寸（状态胶囊里的小图标）用更密的点距。 */
export function DotFlow({ className, step = STEP_PX }: { className?: string; step?: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => (ref.current ? mountDotFlow(ref.current, step) : undefined), [step]);
  return (
    <canvas
      ref={ref}
      aria-hidden="true"
      data-dot-flow="true"
      className={cn('pointer-events-none absolute inset-0 size-full', className)}
    />
  );
}

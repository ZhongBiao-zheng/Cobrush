import { useLayoutEffect, useRef } from 'react';

import { motionAvailable } from '@/lib/motion';
import { cn } from '@/lib/utils';

/**
 * 生成中的流动波点：方格点阵，点的大小随一两团游走的浓度场变化，团块下垫一层淡淡的雾；
 * 点色取主题四色（--dot-flow-1..4，浅色主题压暗保证对白底的对比）流动混合。只表示「正在生成」，不表达进度。
 *
 * 形态按参考逐帧测量（.scratch/motion-polish/compare-report.md）：团块 σ 约 0.12 卡宽、移动约 0.16 卡宽/s，
 * 团外的点小而淡但看得见；点的不透明度压在成品图之下（多卡并排时不抢已出的图）。
 * 性能（2026-11-30 原型实测，20 张 252×448 卡同屏、DPR 2）：逐点浓度用可分离高斯（每行每列各算一次），
 * 颜色画在十几像素宽的小画布上（实心圆 + 模糊）再放大套进点阵，每帧脚本约 6ms；WebGL 每卡一个上下文，20 张时丢了 4 个，不用。
 * 所有实例共用一个循环：同屏不多于 6 块时 60fps，更多时降到 30fps；不在视口内的不画，一块都看不见时循环停掉，
 * 页面隐藏时浏览器自动停。点距随面积放大，单块不超过 2500 个点（画布上拉到 1200×1200 的节点也是）。
 * 主题与主题色切换时（<html> 的 class / style 变化）所有实例立即按新颜色重画。
 * 减弱动态效果时照样流动，放慢到三分之一、30fps：表示进行中的指示不能停（DESIGN「减弱动态效果」）。
 * 时间轴是全局的 performance.now()：同一个 seedKey 的两块（占位卡与它的完成交接层）画面连续，不重置。
 */

const STEP_PX = 8;
const MAX_DOTS = 2500;
const MIN_RADIUS_RATIO = 0.07;
const MAX_RADIUS_RATIO = 0.43;
const MAX_DPR = 2;
const SMOOTH_FRAME_MS = 1000 / 60;
const BUSY_FRAME_MS = 1000 / 30;
const SMOOTH_LIMIT = 6;
const REDUCED_SPEED = 1 / 3;
const TINT_BLUR_PX = 3;
const TINT_WIDTH_PX = 16;
/** 窄于这个宽度（状态胶囊里的小图标）不画雾：几个像素的雾只会糊成一团。 */
const FOG_MIN_WIDTH_PX = 48;
const FOG_ALPHA = 0.1;
const COLOR_COUNT = 4;
const SEED_RANGE = 100;
/** 浓度分档：低于 below 的点用这一档的不透明度。 */
const TIERS = [
  { below: 0.2, alpha: 0.2 },
  { below: 0.5, alpha: 0.5 },
  { below: Infinity, alpha: 0.82 },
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
  fogPixels: ImageData | null;
  width: number;
  height: number;
  dpr: number;
  /** 调用方给的最小点距；实际点距按面积放大。 */
  baseStep: number;
  step: number;
  visible: boolean;
  seed: number;
}

const instances = new Set<Instance>();
let frame = 0;
let lastDraw = 0;
let palette: string[] | null = null;
let probe: HTMLSpanElement | null = null;
let themeObserver: MutationObserver | null = null;
let reducedQuery: MediaQueryList | null = null;

/** 主题色：用一个隐藏元素按 CSS 变量解析成具体颜色（浅色主题的压暗也在 CSS 里算好），原样交给画布。
 *  结果缓存到主题变化为止（themeObserver 清掉缓存）。 */
function themeColors(): string[] {
  if (palette) return palette;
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
  palette = colors;
  return colors;
}

const reduced = () => reducedQuery?.matches ?? false;
/** 全局时间轴（秒）。减弱动态效果时整体放慢。 */
const clock = (now: number) => (now / 1000) * (reduced() ? REDUCED_SPEED : 1);

/** 同一个 key 得到同一个 seed（FNV-1a）：占位卡与接替它的交接层画同一团波点。 */
function seedFor(key: string | undefined): number {
  if (key === undefined) return Math.random() * SEED_RANGE;
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
  return ((hash >>> 0) / 0x100000000) * SEED_RANGE;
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

  // 团块下的雾：低分辨率的浓度图当透明度，染上同样的流光，垫在点阵下面。小图标不画。
  const pixels = instance.fogPixels;
  if (pixels) {
    const fw = fog.width;
    const fh = fog.height;
    for (let y = 0; y < fh; y++) {
      const j = Math.min(rows - 1, Math.floor(((y + 0.5) / fh) * rows));
      for (let x = 0; x < fw; x++) {
        const i = Math.min(cols - 1, Math.floor(((x + 0.5) / fw) * cols));
        pixels.data[(y * fw + x) * 4 + 3] = Math.round(255 * FOG_ALPHA * density(i, j));
      }
    }
    fogCtx.globalCompositeOperation = 'source-over';
    fogCtx.putImageData(pixels, 0, 0);
    fogCtx.globalCompositeOperation = 'source-in';
    fogCtx.drawImage(tint, 0, 0, fw, fh);
    ctx.globalCompositeOperation = 'destination-over';
    ctx.drawImage(fog, 0, 0, instance.canvas.width, instance.canvas.height);
  }
  ctx.globalCompositeOperation = 'source-over';
}

function drawNow(instance: Instance) {
  draw(instance, clock(performance.now()), themeColors());
}

function visibleCount() {
  let visible = 0;
  for (const instance of instances) if (instance.visible) visible++;
  return visible;
}

function tick(now: number) {
  frame = 0;
  const visible = visibleCount();
  // 一块都看不见（全在视口外、或都卸载了）就停：回到视口时 IntersectionObserver 再起循环。
  if (visible === 0) return;
  frame = requestAnimationFrame(tick);
  const interval = visible > SMOOTH_LIMIT || reduced() ? BUSY_FRAME_MS : SMOOTH_FRAME_MS;
  if (now - lastDraw < interval - 1) return;
  lastDraw = now;
  const colors = themeColors();
  const seconds = clock(now);
  for (const instance of instances) if (instance.visible) draw(instance, seconds, colors);
}

function startLoop() {
  if (!frame && visibleCount() > 0) frame = requestAnimationFrame(tick);
}

/** 主题（<html> 的 class）或主题色（<html> 的内联变量）变了：作废缓存，所有看得见的实例当场按新颜色重画。 */
function watchTheme() {
  if (themeObserver) return;
  themeObserver = new MutationObserver(() => {
    palette = null;
    for (const instance of instances) if (instance.visible) drawNow(instance);
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
  reducedQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
}

/** 最后一个实例卸载：停止观察，同时作废取色缓存——不观察期间切了主题也没人知道，下一次挂载的首帧重新取色。 */
function unwatchTheme() {
  themeObserver?.disconnect();
  themeObserver = null;
  palette = null;
}

/** 点距：至少 baseStep，面积大时放大到点数不超过 MAX_DOTS。 */
function stepFor(width: number, height: number, baseStep: number) {
  let step = Math.max(baseStep, Math.sqrt((width * height) / MAX_DOTS));
  while (Math.ceil(width / step) * Math.ceil(height / step) > MAX_DOTS) step += 1;
  return step;
}

/** 量尺寸；没变就返回 false（改 canvas.width 会清空画面，不必要时不动）。 */
function resize(instance: Instance, width: number, height: number): boolean {
  const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
  if (width === instance.width && height === instance.height && dpr === instance.dpr) return false;
  instance.width = width;
  instance.height = height;
  instance.dpr = dpr;
  instance.step = stepFor(width, height, instance.baseStep);
  instance.canvas.width = Math.max(1, Math.round(width * dpr));
  instance.canvas.height = Math.max(1, Math.round(height * dpr));
  instance.tint.width = TINT_WIDTH_PX;
  instance.tint.height = Math.max(4, Math.min(48, Math.round((TINT_WIDTH_PX * height) / Math.max(1, width))));
  if (width < FOG_MIN_WIDTH_PX) {
    instance.fogPixels = null;
    return true;
  }
  instance.fog.width = Math.max(2, Math.ceil(width / (instance.step * 2)));
  instance.fog.height = Math.max(2, Math.ceil(height / (instance.step * 2)));
  // 雾的像素缓冲按尺寸缓存复用：RGB 恒为白，每帧只改透明度。
  const pixels = instance.fogCtx.createImageData(instance.fog.width, instance.fog.height);
  pixels.data.fill(255);
  instance.fogPixels = pixels;
  return true;
}

/** 挂上一块波点画布，返回卸载函数。jsdom（无 matchMedia）里什么都不做。 */
function mountDotFlow(canvas: HTMLCanvasElement, step: number, seedKey: string | undefined): () => void {
  if (!motionAvailable()) return () => {};
  const ctx = canvas.getContext('2d');
  const tint = document.createElement('canvas');
  const tintCtx = tint.getContext('2d');
  const fog = document.createElement('canvas');
  const fogCtx = fog.getContext('2d');
  if (!ctx || !tintCtx || !fogCtx) return () => {};
  watchTheme();
  const instance: Instance = {
    canvas, ctx, tint, tintCtx, fog, fogCtx, fogPixels: null,
    width: 0, height: 0, dpr: 0, baseStep: step, step, visible: true, seed: seedFor(seedKey),
  };
  // 挂上当刻同步量尺寸、按当前时间画第一帧：不留空白帧，第二帧也不从 t=0 跳过去。
  resize(instance, canvas.clientWidth, canvas.clientHeight);
  drawNow(instance);
  const sizeObserver = new ResizeObserver(([entry]) => {
    // 尺寸变化会清空画布：按当前时间补画这一帧（不回到 t=0）。
    if (resize(instance, entry.contentRect.width, entry.contentRect.height) && instance.visible) drawNow(instance);
  });
  sizeObserver.observe(canvas);
  const viewObserver = typeof IntersectionObserver === 'undefined'
    ? null
    : new IntersectionObserver(([entry]) => {
      instance.visible = entry.isIntersecting;
      if (instance.visible) startLoop();
    });
  viewObserver?.observe(canvas);
  instances.add(instance);
  startLoop();
  return () => {
    sizeObserver.disconnect();
    viewObserver?.disconnect();
    instances.delete(instance);
    if (instances.size > 0) return;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    unwatchTheme();
  };
}

/** 铺满父元素（父元素需 relative）。step 是最小点距（px），小尺寸（状态胶囊里的小图标）用更密的点距。
 *  seedKey：同一个 key 画同一团波点，占位交接到结果层时接着流、不重置（创作台传轮次 key，画布传任务或节点 id）。 */
export function DotFlow({ className, step = STEP_PX, seedKey }: { className?: string; step?: number; seedKey?: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  // layout effect：首帧在浏览器绘制前画好。
  useLayoutEffect(() => (ref.current ? mountDotFlow(ref.current, step, seedKey) : undefined), [step, seedKey]);
  return (
    <canvas
      ref={ref}
      aria-hidden="true"
      data-dot-flow="true"
      className={cn('pointer-events-none absolute inset-0 size-full', className)}
    />
  );
}

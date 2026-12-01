import { useLayoutEffect, useRef } from 'react';

import { motionAvailable } from '@/lib/motion';
import { cn } from '@/lib/utils';

/**
 * 生成中的「弥散渐变 + 半色调波点」：只表示「正在生成」，不表达进度。
 *
 * - 波点：方格点阵铺满整块（照 2026-12-01 飙哥给的参考录屏）。一条宽亮带斜着慢慢扫过、再加一团游走的亮斑，
 *   亮处的点大而实、暗处小而淡但看得见（半色调）。
 * - 颜色：弥散渐变（mesh gradient）——五个色点（--dot-flow-1..5：珊瑚、杏黄、粉、长春花蓝、藏青，取自参考图）
 *   各自慢慢游走；每个像素按到五个色点的距离加权（高斯权重归一），在 OKLab 里混色，再把彩度拉回各色彩度加权平均的 85%
 *   （同 React Bits DotField 的混色）——交界处过渡到中间色相、不发灰发脏（半透明径向渐变叠起来会在交界处变泥色）。点阵按所在位置取色；同一张渐变再以 --dot-flow-bg 的不透明度垫在点阵下面。
 * - 性能：渐变逐像素算在 32px 宽的小画布上（不超过 32×64 个像素，每像素五个权重）再平滑放大；逐点亮度用可分离的波与高斯（每行每列各算一次）；
 *   点按亮度分三档透明度，各一条路径，每帧三次填充。所有实例共用一个循环：同屏不多于 6 块时 60fps，更多时 30fps；
 *   不在视口内的不画，一块都看不见时循环停掉。点距随面积放大，单块不超过 2500 个点。
 * - 主题切换（<html> 的 class / style 变化）时重读颜色并立即重画。
 * - 减弱动态效果时照样流动，放慢到三分之一、30fps：表示进行中的指示不能停（DESIGN「减弱动态效果」）。
 * - 时间轴是全局的 performance.now()：同一个 seedKey 的两块（占位卡与它的完成交接层）画面连续，不重置。
 */

const STEP_PX = 8;
const MAX_DOTS = 2500;
const MIN_RADIUS_RATIO = 0.1;
const MAX_RADIUS_RATIO = 0.46;
const MAX_DPR = 2;
const SMOOTH_FRAME_MS = 1000 / 60;
const BUSY_FRAME_MS = 1000 / 30;
const SMOOTH_LIMIT = 6;
const REDUCED_SPEED = 1 / 3;
const TINT_WIDTH_PX = 32;
const TINT_MAX_HEIGHT_PX = 64;
const COLOR_COUNT = 5;
/** 混色后彩度拉回各色加权平均的这个比例：1 时珊瑚与蓝之间会穿过一道很艳的品红，参考图里那段过渡更柔 */
const CHROMA_KEEP = 0.85;
const SEED_RANGE = 100;
/** 亮度分档：低于 below 的点用这一档的不透明度。 */
const TIERS = [
  { below: 0.3, alpha: 0.4 },
  { below: 0.6, alpha: 0.72 },
  { below: Infinity, alpha: 1 },
] as const;
/** 亮度场：斜向亮带（波长约 1.6 个卡宽，约 7s 扫过一轮）+ 一团游走的亮斑；坐标以卡宽为单位。 */
const BAND = { kx: 2.6, ky: 2.0, speed: 0.9, weight: 0.45 };
const SPOT = { ax: 0.32, ay: 0.3, fx: 0.31, fy: 0.23, sigma: 0.28, weight: 0.6 };
const BASE_LIGHT = 0.12;
/** 弥散渐变的五个色点：按参考图的构图摆（左上珊瑚、中间杏黄、右下粉、右上蓝、左下藏青），各自小幅游走。
 *  x / y 以卡宽卡高为单位，sigma（高斯权重的宽度）以较长边为单位。顺序对应 --dot-flow-1..5。 */
const MESH = [
  { x: 0.2, y: 0.16, ax: 0.14, ay: 0.1, fx: 0.23, fy: 0.31, phase: 0, sigma: 0.21 },
  { x: 0.58, y: 0.55, ax: 0.12, ay: 0.12, fx: 0.19, fy: 0.27, phase: 1.7, sigma: 0.2 },
  { x: 0.92, y: 0.9, ax: 0.1, ay: 0.1, fx: 0.29, fy: 0.21, phase: 3.1, sigma: 0.19 },
  { x: 0.88, y: 0.1, ax: 0.1, ay: 0.12, fx: 0.25, fy: 0.33, phase: 4.4, sigma: 0.21 },
  { x: 0.1, y: 0.88, ax: 0.12, ay: 0.1, fx: 0.21, fy: 0.17, phase: 5.6, sigma: 0.18 },
] as const;

interface Palette {
  /** 五个色点的 OKLab 值 */
  labs: Lab[];
  /** 渐变垫底的不透明度 */
  bgAlpha: number;
}

interface Instance {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  tint: HTMLCanvasElement;
  tintCtx: CanvasRenderingContext2D;
  /** 渐变小画布的像素缓冲（按尺寸复用） */
  tintPixels: ImageData | null;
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
let palette: Palette | null = null;
let probe: HTMLSpanElement | null = null;
let themeObserver: MutationObserver | null = null;
let reducedQuery: MediaQueryList | null = null;

/** 计算样式里的颜色串 → 0–255 的 [r, g, b]；解析不了返回 null。 */
function channels(color: string): [number, number, number] | null {
  const match = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(color);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

type Lab = [number, number, number];

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

/** 0–255 sRGB → OKLab */
function toLab([r8, g8, b8]: [number, number, number]): Lab {
  const r = toLinear(r8 / 255);
  const g = toLinear(g8 / 255);
  const b = toLinear(b8 / 255);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** OKLab → 0–255 sRGB（越界的通道夹到范围内），写进像素缓冲 */
function writeLab(data: Uint8ClampedArray, offset: number, L: number, A: number, B: number) {
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const b = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  data[offset] = 255 * toGamma(Math.min(1, Math.max(0, r)));
  data[offset + 1] = 255 * toGamma(Math.min(1, Math.max(0, g)));
  data[offset + 2] = 255 * toGamma(Math.min(1, Math.max(0, b)));
  data[offset + 3] = 255;
}

/** 主题颜色：用一个隐藏元素按 CSS 变量解析成具体颜色，结果缓存到主题变化为止（themeObserver 清掉缓存）。 */
function themePalette(): Palette {
  if (palette) return palette;
  if (!probe) {
    probe = document.createElement('span');
    probe.hidden = true;
    probe.className = 'dot-flow-palette';
    document.body.appendChild(probe);
  }
  const labs: Lab[] = [];
  for (let k = 1; k <= COLOR_COUNT; k++) {
    probe.style.color = `var(--dot-flow-${k})`;
    const rgb = channels(getComputedStyle(probe).color);
    if (rgb) labs.push(toLab(rgb));
  }
  const bgAlpha = Number.parseFloat(getComputedStyle(probe).getPropertyValue('--dot-flow-bg')) || 0;
  palette = { labs, bgAlpha };
  return palette;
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

/** 弥散渐变：每个像素按到各色点的高斯权重归一，在 OKLab 里加权平均。 */
function paintMesh(instance: Instance, t: number, labs: Lab[]) {
  const { tint, tintCtx } = instance;
  const w = tint.width;
  const h = tint.height;
  if (!instance.tintPixels || instance.tintPixels.width !== w || instance.tintPixels.height !== h) {
    instance.tintPixels = tintCtx.createImageData(w, h);
  }
  const data = instance.tintPixels.data;
  const reach = Math.max(w, h);
  const count = Math.min(labs.length, MESH.length);
  const px = new Float32Array(count);
  const py = new Float32Array(count);
  const inv = new Float32Array(count);
  const chroma = new Float32Array(count);
  for (let k = 0; k < count; k++) {
    const point = MESH[k];
    px[k] = w * (point.x + point.ax * Math.sin(t * point.fx + point.phase));
    py[k] = h * (point.y + point.ay * Math.cos(t * point.fy + point.phase * 1.3));
    const sigma = point.sigma * reach;
    inv[k] = 1 / (2 * sigma * sigma);
    chroma[k] = Math.hypot(labs[k][1], labs[k][2]);
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let total = 1e-6;
      let L = 0;
      let A = 0;
      let B = 0;
      let C = 0;
      for (let k = 0; k < count; k++) {
        const dx = x + 0.5 - px[k];
        const dy = y + 0.5 - py[k];
        const weight = Math.exp(-(dx * dx + dy * dy) * inv[k]);
        total += weight;
        L += weight * labs[k][0];
        A += weight * labs[k][1];
        B += weight * labs[k][2];
        C += weight * chroma[k];
      }
      // 平均后的 a/b 方向是混出来的色相，长度拉回加权平均彩度，免得对冲色相混成灰
      const length = Math.hypot(A, B);
      const scale = length > 1e-6 ? (CHROMA_KEEP * C) / length : 0;
      writeLab(data, (y * w + x) * 4, L / total, A * scale, B * scale);
    }
  }
  tintCtx.putImageData(instance.tintPixels, 0, 0);
}

function draw(instance: Instance, seconds: number, colors: Palette) {
  const { ctx, tint, width, height, dpr, step } = instance;
  if (width <= 0 || height <= 0) return;
  const t = seconds + instance.seed;
  const cols = Math.ceil(width / step);
  const rows = Math.ceil(height / step);
  const aspect = height / width;
  // 亮度场按行列拆开：亮带 sin(a + b) = sin a·cos b + cos a·sin b，亮斑是可分离高斯；逐点只剩乘加。
  const phase = t * BAND.speed;
  const colA = new Float32Array(cols);
  const colB = new Float32Array(cols);
  const colG = new Float32Array(cols);
  const rowA = new Float32Array(rows);
  const rowB = new Float32Array(rows);
  const rowG = new Float32Array(rows);
  const spotX = 0.5 + SPOT.ax * Math.sin(t * SPOT.fx);
  const spotY = aspect * (0.5 + SPOT.ay * Math.cos(t * SPOT.fy + 1.1));
  const k = 1 / (2 * SPOT.sigma * SPOT.sigma);
  for (let i = 0; i < cols; i++) {
    const u = ((i + 0.5) * step) / width;
    colA[i] = Math.sin(BAND.kx * u - phase);
    colB[i] = Math.cos(BAND.kx * u - phase);
    colG[i] = Math.exp(-(u - spotX) * (u - spotX) * k);
  }
  for (let j = 0; j < rows; j++) {
    const v = ((j + 0.5) * step) / width;
    rowA[j] = Math.cos(BAND.ky * v);
    rowB[j] = Math.sin(BAND.ky * v);
    rowG[j] = Math.exp(-(v - spotY) * (v - spotY) * k);
  }

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.clearRect(0, 0, width, height);
  const paths = TIERS.map(() => new Path2D());
  const minRadius = step * MIN_RADIUS_RATIO;
  const maxRadius = step * MAX_RADIUS_RATIO;
  for (let j = 0; j < rows; j++) {
    const y = (j + 0.5) * step;
    for (let i = 0; i < cols; i++) {
      const band = 0.5 + 0.5 * (colA[i] * rowA[j] + colB[i] * rowB[j]);
      let value = BASE_LIGHT + BAND.weight * band + SPOT.weight * colG[i] * rowG[j];
      if (value > 1) value = 1;
      const eased = value * value * (3 - 2 * value);
      const radius = minRadius + (maxRadius - minRadius) * eased;
      const x = (i + 0.5) * step;
      const path = paths[value < TIERS[0].below ? 0 : value < TIERS[1].below ? 1 : 2];
      path.moveTo(x + radius, y);
      path.arc(x, y, radius, 0, Math.PI * 2);
    }
  }
  // 这一层只当遮罩用（下面 source-in 只取它的不透明度），颜色不会显示出来。
  ctx.fillStyle = 'white';
  TIERS.forEach((tier, n) => {
    ctx.globalAlpha = tier.alpha;
    ctx.fill(paths[n]);
  });
  ctx.globalAlpha = 1;
  if (colors.labs.length === 0) return;

  paintMesh(instance, t, colors.labs);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  // 点阵按位置取渐变色
  ctx.globalCompositeOperation = 'source-in';
  ctx.drawImage(tint, 0, 0, instance.canvas.width, instance.canvas.height);
  // 同一张渐变淡淡地垫在点阵下面
  if (colors.bgAlpha > 0) {
    ctx.globalCompositeOperation = 'destination-over';
    ctx.globalAlpha = colors.bgAlpha;
    ctx.drawImage(tint, 0, 0, instance.canvas.width, instance.canvas.height);
    ctx.globalAlpha = 1;
  }
  ctx.globalCompositeOperation = 'source-over';
}

function drawNow(instance: Instance) {
  draw(instance, clock(performance.now()), themePalette());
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
  const colors = themePalette();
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
  instance.tint.height = Math.max(4, Math.min(TINT_MAX_HEIGHT_PX, Math.round((TINT_WIDTH_PX * height) / Math.max(1, width))));
  return true;
}

/** 挂上一块波点画布，返回卸载函数。jsdom（无 matchMedia）里什么都不做。 */
function mountDotFlow(canvas: HTMLCanvasElement, step: number, seedKey: string | undefined): () => void {
  if (!motionAvailable()) return () => {};
  const ctx = canvas.getContext('2d');
  const tint = document.createElement('canvas');
  const tintCtx = tint.getContext('2d');
  if (!ctx || !tintCtx) return () => {};
  watchTheme();
  const instance: Instance = {
    canvas, ctx, tint, tintCtx, tintPixels: null,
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

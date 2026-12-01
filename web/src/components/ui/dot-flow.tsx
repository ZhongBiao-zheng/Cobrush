import { useLayoutEffect, useRef } from 'react';

import { cubicBezier } from 'motion/react';

import { MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { cn } from '@/lib/utils';

/**
 * 生成中的半色调波点：只表示「正在生成」，不表达进度。
 *
 * - 波点：方格点阵铺满整块并居中（四边留同样的边距，最外圈的点不被裁），点距约 12px，照 2026-12-01 飙哥给的参考录屏；
 *   卡片内部不垫背景（占位与交接层都是页面底色）。一条宽亮带斜着慢慢扫过、再加一团游走的亮斑，
 *   点的大小与不透明度沿同一条平滑曲线变化，从暗处的小淡点连续过渡到亮处的大实点，没有台阶（半色调）。
 * - 颜色克制（照即梦一类）：大部分点是中性的黑白灰（--dot-flow-neutral，深色主题浅灰、浅色主题深灰）；
 *   只有亮斑处和另一团游走的色团带颜色，取主题主色与第二色降彩度后的柔和版本（--dot-flow-1/2，随主题变）。
 *   逐像素在 OKLab 里从中性混向色团颜色（两个色团之间按权重混色相），交界柔和、不发灰发脏。
 * - 小图标（窄于 SMALL_PX：状态胶囊、任务托盘里的小圆点）不画点：几个点只会像一颗花珠子，改成两色主题渐变慢慢流动。
 * - 完成交接：revealFromDotFlow 从亮斑此刻的位置揭开——结果从这里圆形长大到盖满（in），
 *   或波点层从这里开洞直到全透（out）；slow + out 曲线，边缘带柔边（tokens.css 的 .dot-reveal-in/out）。减弱动态效果时不做。
 * - 性能：颜色逐像素算在 32px 宽的小画布上（不超过 32×64 个像素，每像素两个权重）再平滑放大；逐点亮度用可分离的波与高斯
 *   （每行每列各算一次）；点按亮度分 12 档透明度，各一条路径，每帧 12 次填充。所有实例共用一个循环：同屏不多于 6 块时 60fps，
 *   更多时 30fps；不在视口内的不画，一块都看不见时循环停掉。点距随面积放大，单块不超过 2500 个点。
 * - 主题或主题色切换（<html> 的 class / style 变化）时重读颜色并立即重画。
 * - 减弱动态效果时照样流动，放慢到三分之一、30fps：表示进行中的指示不能停（DESIGN「减弱动态效果」）。
 * - 时间轴是全局的 performance.now()：同一个 seedKey 的两块（占位卡与它的完成交接层）画面连续，不重置。
 */

/** 点距与点的大小照参考录屏量：点距约 12px，最大的点直径约为点距的一半，暗处只剩一个小点 */
const STEP_PX = 12;
const MAX_DOTS = 2500;
const MIN_RADIUS_RATIO = 0.05;
const MAX_RADIUS_RATIO = 0.26;
const MAX_DPR = 2;
const SMOOTH_FRAME_MS = 1000 / 60;
const BUSY_FRAME_MS = 1000 / 30;
const SMOOTH_LIMIT = 6;
const REDUCED_SPEED = 1 / 3;
const TINT_WIDTH_PX = 32;
const TINT_MAX_HEIGHT_PX = 64;
/** 窄于这个宽度的画布不画点，只画流动的两色渐变 */
const SMALL_PX = 32;
const SEED_RANGE = 100;
/** 不透明度分 12 档（按亮度均匀切），每档一条路径：档位够细，相邻点之间看不出台阶（3 档时交界处有一道硬边）。 */
const ALPHA_LEVELS = 12;
const MIN_ALPHA = 0.14;
const MAX_ALPHA = 1;
/** 亮度场：斜向亮带（波长约 1.6 个卡宽，约 7s 扫过一轮）+ 一团游走的亮斑；坐标以卡宽为单位。 */
const BAND = { kx: 2.6, ky: 2.0, speed: 0.9, weight: 0.45 };
const SPOT = { ax: 0.3, ay: 0.3, fx: 0.31, fy: 0.23, sigma: 0.28, weight: 0.6 };
const BASE_LIGHT = 0.12;
/** 色团：第一团跟着亮斑走（重要的地方才有颜色），第二团另走一条路；sigma 以较长边为单位，weight 是最大着色比例。 */
const HUES = [
  { sigma: 0.2, weight: 0.85 },
  { ax: 0.34, ay: 0.32, fx: 0.17, fy: 0.27, phase: 2.4, sigma: 0.17, weight: 0.6 },
] as const;

type Lab = [number, number, number];

interface Palette {
  neutral: Lab;
  hues: Lab[];
}

interface Instance {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  tint: HTMLCanvasElement;
  tintCtx: CanvasRenderingContext2D;
  /** 颜色小画布的像素缓冲（按尺寸复用） */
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
let readback: CanvasRenderingContext2D | null = null;
let themeObserver: MutationObserver | null = null;
let reducedQuery: MediaQueryList | null = null;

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

/** 任意 CSS 颜色（主题里用 oklch / color-mix）→ 0–255 sRGB：画到 1×1 画布上读像素。 */
function readRgb(color: string): [number, number, number] | null {
  if (!readback) readback = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!readback) return null;
  readback.clearRect(0, 0, 1, 1);
  readback.fillStyle = color;
  readback.fillRect(0, 0, 1, 1);
  const [r, g, b] = readback.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

/** 主题颜色：用一个隐藏元素按 CSS 变量解析成具体颜色，结果缓存到主题变化为止（themeObserver 清掉缓存）。 */
function themePalette(): Palette | null {
  if (palette) return palette;
  if (!probe) {
    probe = document.createElement('span');
    probe.hidden = true;
    probe.className = 'dot-flow-palette';
    document.body.appendChild(probe);
  }
  const read = (name: string) => {
    probe!.style.color = `var(${name})`;
    const rgb = readRgb(getComputedStyle(probe!).color);
    return rgb ? toLab(rgb) : null;
  };
  const neutral = read('--dot-flow-neutral');
  const hues = [read('--dot-flow-1'), read('--dot-flow-2')].filter((lab): lab is Lab => lab !== null);
  if (!neutral || hues.length === 0) return null;
  palette = { neutral, hues };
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

/** 亮斑中心（相对卡宽、卡高，0–1） */
function spotAt(t: number) {
  return { x: 0.5 + SPOT.ax * Math.sin(t * SPOT.fx), y: 0.5 + SPOT.ay * Math.cos(t * SPOT.fy + 1.1) };
}

/** 第二个色团中心（相对卡宽、卡高） */
function hueAt(t: number) {
  const hue = HUES[1];
  return { x: 0.5 + hue.ax * Math.sin(t * hue.fx + hue.phase), y: 0.5 + hue.ay * Math.cos(t * hue.fy + hue.phase * 1.3) };
}

/** 同一个 seedKey 的波点此刻亮斑在哪（相对卡宽、卡高，0–1）：完成交接从这里揭开。没有 key 时取中心。 */
export function dotFlowFocus(seedKey: string | undefined): { x: number; y: number } {
  if (seedKey === undefined) return { x: 0.5, y: 0.5 };
  return spotAt(clock(performance.now()) + seedFor(seedKey));
}

/**
 * 从波点亮斑处揭开：in 给新出现的结果（从亮斑处长大到盖满），out 给退场的波点层（从亮斑处开洞到全透）。
 * 返回取消函数（停动画、摘掉遮罩）。减弱动态效果或 jsdom 下什么都不做、立即 onDone。
 * 结果还在解码时先用 hideForDotFlowReveal 藏好，免得揭开前先露出半透明的一帧。
 */
const revealEase = cubicBezier(...MOTION_EASE.out);

export function revealFromDotFlow(
  element: HTMLElement | null,
  seedKey: string | undefined,
  direction: 'in' | 'out',
  onDone?: () => void,
  /** 等多久再开始揭（秒）；起点遮罩立即挂上 */
  delay = 0,
): () => void {
  if (!element || !motionAvailable() || prefersReducedMotion()) {
    onDone?.();
    return () => {};
  }
  const className = direction === 'in' ? 'dot-reveal-in' : 'dot-reveal-out';
  const focus = dotFlowFocus(seedKey);
  const clear = () => {
    element.classList.remove(className);
    for (const name of ['--reveal', '--reveal-x', '--reveal-y']) element.style.removeProperty(name);
  };
  element.style.setProperty('--reveal-x', `${(focus.x * 100).toFixed(1)}%`);
  element.style.setProperty('--reveal-y', `${(focus.y * 100).toFixed(1)}%`);
  element.style.setProperty('--reveal', '0');
  element.classList.add(className);
  // 自己跑一段 rAF 补间（slow + out 曲线）：只改一个 CSS 变量，时长与收尾完全可控。
  let frame = 0;
  let start = 0;
  const step = (now: number) => {
    if (!start) start = now;
    const t = Math.min(1, (now - start) / (MOTION_DURATION.slow * 1000));
    element.style.setProperty('--reveal', String(revealEase(t)));
    if (t < 1) {
      frame = requestAnimationFrame(step);
      return;
    }
    frame = 0;
    clear();
    onDone?.();
  };
  const timer = window.setTimeout(() => { frame = requestAnimationFrame(step); }, delay * 1000);
  return () => {
    window.clearTimeout(timer);
    if (frame) cancelAnimationFrame(frame);
    clear();
  };
}

/** 结果还没解码好时先挂上 in 的起始遮罩（完全看不见），等 revealFromDotFlow 接着播。减弱动态效果时不挂。 */
export function hideForDotFlowReveal(element: HTMLElement | null) {
  if (!element || !motionAvailable() || prefersReducedMotion()) return;
  element.style.setProperty('--reveal', '0');
  element.classList.add('dot-reveal-in');
}

/** 颜色层：每个像素从中性色混向两个色团。full 时（小图标）不留中性，整块是两色渐变。 */
function paintTint(instance: Instance, t: number, colors: Palette, full: boolean) {
  const { tint, tintCtx } = instance;
  const w = tint.width;
  const h = tint.height;
  if (!instance.tintPixels || instance.tintPixels.width !== w || instance.tintPixels.height !== h) {
    instance.tintPixels = tintCtx.createImageData(w, h);
  }
  const data = instance.tintPixels.data;
  const reach = Math.max(w, h);
  const centers = [spotAt(t), hueAt(t)];
  const [first, second] = colors.hues;
  const hues = [first, second ?? first];
  const inv = HUES.map(hue => 1 / (2 * (hue.sigma * reach) ** 2));
  const [nL, nA, nB] = colors.neutral;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let total = 1e-6;
      let L = 0;
      let A = 0;
      let B = 0;
      let cover = 0;
      for (let k = 0; k < 2; k++) {
        const dx = x + 0.5 - centers[k].x * w;
        const dy = y + 0.5 - centers[k].y * h;
        const g = Math.exp(-(dx * dx + dy * dy) * inv[k]);
        total += g;
        L += g * hues[k][0];
        A += g * hues[k][1];
        B += g * hues[k][2];
        cover = Math.max(cover, g * HUES[k].weight);
      }
      const amount = full ? 1 : cover;
      writeLab(
        data,
        (y * w + x) * 4,
        nL + (L / total - nL) * amount,
        nA + (A / total - nA) * amount,
        nB + (B / total - nB) * amount,
      );
    }
  }
  tintCtx.putImageData(instance.tintPixels, 0, 0);
}

function paintDots(instance: Instance, t: number) {
  const { ctx, width, height, step } = instance;
  // 点阵居中：列行数向下取整，四边留同样的边距（不少于半个点距），最外一圈的点不会被卡片边裁掉。
  const cols = Math.max(1, Math.floor(width / step));
  const rows = Math.max(1, Math.floor(height / step));
  const originX = (width - (cols - 1) * step) / 2;
  const originY = (height - (rows - 1) * step) / 2;
  // 亮度场按行列拆开：亮带 sin(a + b) = sin a·cos b + cos a·sin b，亮斑是可分离高斯；逐点只剩乘加。
  const phase = t * BAND.speed;
  const colA = new Float32Array(cols);
  const colB = new Float32Array(cols);
  const colG = new Float32Array(cols);
  const rowA = new Float32Array(rows);
  const rowB = new Float32Array(rows);
  const rowG = new Float32Array(rows);
  const spot = spotAt(t);
  const spotY = (spot.y * height) / width;
  const k = 1 / (2 * SPOT.sigma * SPOT.sigma);
  for (let i = 0; i < cols; i++) {
    const u = (originX + i * step) / width;
    colA[i] = Math.sin(BAND.kx * u - phase);
    colB[i] = Math.cos(BAND.kx * u - phase);
    colG[i] = Math.exp(-(u - spot.x) * (u - spot.x) * k);
  }
  for (let j = 0; j < rows; j++) {
    const v = (originY + j * step) / width;
    rowA[j] = Math.cos(BAND.ky * v);
    rowB[j] = Math.sin(BAND.ky * v);
    rowG[j] = Math.exp(-(v - spotY) * (v - spotY) * k);
  }
  const paths = Array.from({ length: ALPHA_LEVELS }, () => new Path2D());
  const minRadius = step * MIN_RADIUS_RATIO;
  const maxRadius = step * MAX_RADIUS_RATIO;
  for (let j = 0; j < rows; j++) {
    const y = originY + j * step;
    for (let i = 0; i < cols; i++) {
      const band = 0.5 + 0.5 * (colA[i] * rowA[j] + colB[i] * rowB[j]);
      let value = BASE_LIGHT + BAND.weight * band + SPOT.weight * colG[i] * rowG[j];
      if (value > 1) value = 1;
      // 大小与亮度都走同一条平滑曲线（smoothstep），从暗处的小淡点连续过渡到亮处的大实点
      const eased = value * value * (3 - 2 * value);
      const radius = minRadius + (maxRadius - minRadius) * eased;
      const x = originX + i * step;
      const path = paths[Math.min(ALPHA_LEVELS - 1, Math.floor(eased * ALPHA_LEVELS))];
      path.moveTo(x + radius, y);
      path.arc(x, y, radius, 0, Math.PI * 2);
    }
  }
  // 这一层只当遮罩用（下面 source-in 只取它的不透明度），颜色不会显示出来。
  ctx.fillStyle = 'white';
  paths.forEach((path, level) => {
    ctx.globalAlpha = MIN_ALPHA + (MAX_ALPHA - MIN_ALPHA) * ((level + 0.5) / ALPHA_LEVELS);
    ctx.fill(path);
  });
  ctx.globalAlpha = 1;
}

function draw(instance: Instance, seconds: number, colors: Palette | null) {
  const { ctx, tint, width, height, dpr } = instance;
  if (width <= 0 || height <= 0 || !colors) return;
  const t = seconds + instance.seed;
  const small = width < SMALL_PX;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalCompositeOperation = 'source-over';
  ctx.clearRect(0, 0, width, height);
  if (!small) paintDots(instance, t);
  paintTint(instance, t, colors, small);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  // 小图标直接铺颜色层；其余按点阵遮罩取色（source-in），卡片内部不垫底。
  ctx.globalCompositeOperation = small ? 'source-over' : 'source-in';
  ctx.drawImage(tint, 0, 0, instance.canvas.width, instance.canvas.height);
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

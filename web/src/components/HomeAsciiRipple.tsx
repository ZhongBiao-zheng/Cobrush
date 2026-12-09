import { useEffect, useMemo, useRef, useState } from 'react';

/**
 * 浅色主题主页点阵字符波纹背景（Canvas 2D + Float32Array 强度场）。
 *
 * 参考 bonjour.bio/2026 的双峰高斯环波纹模型：
 *   - 默认搭载 Cobrush 已接入的旗舰图像 / 视频 / 音频模型热榜词带（17 列斜向错行）：
 *     波纹外缘按强度依次过渡为 `.` / `·` / `:`，进入波峰主带后完整显出模型名，并叠加空间透明度衰减；
 *     传入空词表 `words={[]}` 时自动回退为 7 阶纯符号点阵（` .·:-=+`）。
 *   - 鼠标移动按双条件节流发射速度耦合轨迹波；点击发射更宽更快的扩散波；静止满 1.8s 后在视口上 65%
 *     留白带低频冒泡。
 *   - 看大图（paused）或切后台标签页（document.hidden）时取消 rAF 与空闲定时器真正停帧；恢复时清理
 *     过期波纹并重置时钟，避免时间跳变。
 *   - 只在可悬停精细指针设备且未开启减弱动态效果时渲染。
 */

/** Cobrush 当前已接入的旗舰图像 / 视频 / 音频模型热榜（按热度排序，英文短名以保持等宽网格对齐）。 */
export const FEATURED_CREATIVE_MODELS: readonly string[] = [
  'Nano Banana 3',
  'Seedance 2.5',
  'Seedream 5.5',
  'Kling 4.0',
  'GPT Image 2.6',
  'Vidu Q4',
  'FLUX 3',
  'Midjourney V8.2',
  'Seed Audio 1.5',
  'Niji 8',
  'MiniMax H3',
  'Gemini Omni',
  'HappyHorse 1.1',
  'Grok Imagine 2.0',
  'MiniMax Speech 2.8',
  'HappyWan',
] as const;

export const GLYPH_RAMP = ' .·:-=+';
export const WORD_FRINGE_RAMP = ' .·:';
export const WORD_SEPARATOR = '   ·   ';
export const CELL_W = 8;
export const CELL_H = 15;
export const FONT_SIZE = 11;

export const SPEED = 84;
export const WIDTH = 30;
export const SECOND_LAG = 48;
export const SECOND_GAIN = 0.42;
export const MAX_RIPPLES = 48;

export const TRAIL_MIN_DIST = 34;
export const TRAIL_MIN_DT = 120;
export const TRAIL_LIFE = 2.6;

export const CLICK_STRENGTH = 0.92;
export const CLICK_LIFE = 2.4;
export const CLICK_SPEED = 128;
export const CLICK_WIDTH = 38;

export const IDLE_DELAY_MS = 1800;
export const AMBIENT_MIN_MS = 1600;
export const AMBIENT_MAX_MS = 3400;
export const AMBIENT_LIFE = 2.2;
export const AMBIENT_BASE_STRENGTH = 0.62;

export const WORD_THRESHOLD = 0.34;
const FINE_POINTER_QUERY = '(hover: hover) and (pointer: fine)';
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

export interface Ripple {
  x: number;
  y: number;
  bornAt: number;
  strength: number;
  life: number;
  speed: number;
  width: number;
  hold?: boolean;
}

export interface HomeAsciiRippleProps {
  paused?: boolean;
  /** 模型或关键词词带；缺省使用 Cobrush 旗舰模型热榜，传空数组回退纯符号点阵。 */
  words?: readonly string[];
  className?: string;
}

/** 单波纹双峰高斯环强度（主峰 + 滞后次级尾波）。 */
export function evalRipple(
  dist: number,
  age: number,
  strength: number,
  life: number,
  speed: number,
  width: number,
  hold = false,
): number {
  if (age < 0 || age > life || life <= 0 || width <= 0) return 0;
  const radius = age * speed;
  const progress = age / life;
  const decay = hold ? 1 - progress ** 4 : (1 - progress) ** 2;
  const secondGap = (width / WIDTH) * SECOND_LAG;
  const primary = Math.exp(-(((dist - radius) / width) ** 2));
  const secondary =
    radius > secondGap
      ? SECOND_GAIN * Math.exp(-(((dist - radius + secondGap) / width) ** 2))
      : 0;
  return strength * decay * (primary + secondary);
}

/** 将归一化强度映射到纯符号 7 阶字符阶梯。 */
export function rippleGlyph(intensity: number): string {
  const index = Math.floor(Math.max(0, Math.min(0.999, intensity)) * GLYPH_RAMP.length);
  return GLYPH_RAMP[index];
}

/** 将可选词表拼接为循环字符串带。 */
export function buildWordTape(words?: readonly string[]): string {
  if (!words || words.length === 0) return '';
  const cleaned = words.map(word => word.trim()).filter(Boolean);
  return cleaned.length > 0 ? `${cleaned.join(WORD_SEPARATOR)}${WORD_SEPARATOR}` : '';
}

/** 结合强度与词带决定单个网格单元字符：有词带时边缘仅用极简 `. · :`，达阈值显字。 */
export function selectCellGlyph(intensity: number, col: number, row: number, wordTape: string): string {
  if (wordTape.length > 0) {
    if (intensity >= WORD_THRESHOLD) {
      return wordTape[(col + row * 17) % wordTape.length];
    }
    const normalized = Math.max(0, Math.min(0.999, intensity / WORD_THRESHOLD));
    const fringeIndex = Math.floor(normalized * WORD_FRINGE_RAMP.length);
    return WORD_FRINGE_RAMP[fringeIndex];
  }
  return rippleGlyph(intensity);
}

/** 按网格强度平滑调制单字透明度，使边缘到波峰柔和过渡。 */
export function computeCellAlpha(intensity: number): number {
  return Math.max(0, Math.min(1, 0.45 + intensity * 0.65));
}

/** 根据移动位移与间隔计算速度耦合轨迹波强度。 */
export function computeTrailStrength(dist: number, dtMs: number): number {
  const velocity = dist / Math.max(16, dtMs);
  return Math.min(1, 0.45 + velocity * 0.55);
}

/** 向波纹队列追加新波纹；超限时优先淘汰最早的非 hold 波纹。 */
export function pushRipple(ripples: Ripple[], next: Ripple, maxRipples = MAX_RIPPLES): void {
  if (ripples.length >= maxRipples) {
    const evictIndex = ripples.findIndex(item => !item.hold);
    if (evictIndex >= 0) {
      ripples.splice(evictIndex, 1);
    } else {
      ripples.shift();
    }
  }
  ripples.push(next);
}

/** 清理已超出生命周期（或时钟异常提前）的波纹。 */
export function pruneRipples(ripples: readonly Ripple[], nowSec: number): Ripple[] {
  return ripples.filter(ripple => {
    const age = nowSec - ripple.bornAt;
    return age >= 0 && age <= ripple.life;
  });
}

/** 仅遍历单波纹包围盒半径 reach = radius + width * 3 内的网格，线性累加到强度场。 */
export function accumulateRipple(
  field: Float32Array,
  cols: number,
  rows: number,
  ripple: Ripple,
  age: number,
): void {
  if (age < 0 || age > ripple.life || ripple.life <= 0 || ripple.width <= 0) return;
  const radius = age * ripple.speed;
  const reach = radius + ripple.width * 3;
  const reachSq = reach * reach;
  const minCol = Math.max(0, Math.floor((ripple.x - reach) / CELL_W));
  const maxCol = Math.min(cols - 1, Math.ceil((ripple.x + reach) / CELL_W));
  const minRow = Math.max(0, Math.floor((ripple.y - reach) / CELL_H));
  const maxRow = Math.min(rows - 1, Math.ceil((ripple.y + reach) / CELL_H));
  if (minCol > maxCol || minRow > maxRow) return;

  const progress = age / ripple.life;
  const decay = ripple.hold ? 1 - progress ** 4 : (1 - progress) ** 2;
  const gain = ripple.strength * decay;
  if (gain <= 0) return;

  const invWidth = 1 / ripple.width;
  const secondGap = (ripple.width / WIDTH) * SECOND_LAG;
  const hasSecondary = radius > secondGap;
  const secondRadius = radius - secondGap;

  for (let row = minRow; row <= maxRow; row++) {
    const dy = row * CELL_H + CELL_H * 0.5 - ripple.y;
    const dySq = dy * dy;
    const rowOffset = row * cols;
    for (let col = minCol; col <= maxCol; col++) {
      const dx = col * CELL_W + CELL_W * 0.5 - ripple.x;
      const distSq = dx * dx + dySq;
      if (distSq > reachSq) continue;
      const dist = Math.sqrt(distSq);
      const primaryArg = (dist - radius) * invWidth;
      let wave = Math.exp(-(primaryArg * primaryArg));
      if (hasSecondary) {
        const secondaryArg = (dist - secondRadius) * invWidth;
        wave += SECOND_GAIN * Math.exp(-(secondaryArg * secondaryArg));
      }
      field[rowOffset + col] += gain * wave;
    }
  }
}

function matchQuery(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia(query)?.matches ?? false;
}

function useMediaMatch(query: string): boolean {
  const [matches, setMatches] = useState(() => matchQuery(query));
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined;
    const media = window.matchMedia(query);
    if (!media) return undefined;
    setMatches(media.matches);
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    media.addEventListener?.('change', onChange);
    return () => {
      media.removeEventListener?.('change', onChange);
    };
  }, [query]);
  return matches;
}

function randomAmbientInterval(): number {
  return AMBIENT_MIN_MS + Math.random() * (AMBIENT_MAX_MS - AMBIENT_MIN_MS);
}

export function HomeAsciiRipple({
  paused = false,
  words = FEATURED_CREATIVE_MODELS,
  className,
}: HomeAsciiRippleProps) {
  const hover = useMediaMatch(FINE_POINTER_QUERY);
  const reduced = useMediaMatch(REDUCED_MOTION_QUERY);
  const enabled = hover && !reduced;

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pausedRef = useRef(paused);
  const syncActivityRef = useRef<() => void>(() => {});
  const wordTape = useMemo(() => buildWordTape(words), [words]);
  const wordTapeRef = useRef(wordTape);
  wordTapeRef.current = wordTape;

  useEffect(() => {
    pausedRef.current = paused;
    syncActivityRef.current();
  }, [paused]);

  useEffect(() => {
    if (!enabled) return undefined;
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    let cssW = 0;
    let cssH = 0;
    let dpr = Math.min(2, window.devicePixelRatio || 1);
    let cols = 0;
    let rows = 0;
    let field = new Float32Array(0);
    let inkColor = 'black';
    let monoFont = `${FONT_SIZE}px monospace`;

    let ripples: Ripple[] = [];
    let rafId = 0;
    let ambientTimer = 0;
    let inactive = pausedRef.current || document.hidden;
    let lastMoveAt = performance.now();
    let lastSpawn: { x: number; y: number; at: number } | null = null;

    const clearCanvas = () => {
      if (cssW <= 0 || cssH <= 0) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssW, cssH);
    };

    const readStyle = () => {
      const canvasStyle = getComputedStyle(canvas);
      const color = canvasStyle.color.trim();
      if (color) inkColor = color;
      const mono =
        canvasStyle.getPropertyValue('--font-mono').trim() ||
        getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() ||
        'monospace';
      monoFont = `${FONT_SIZE}px ${mono}`;
    };

    const stopLoop = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const clearAmbientTimer = () => {
      if (ambientTimer) {
        window.clearTimeout(ambientTimer);
        ambientTimer = 0;
      }
    };

    const renderFrame = () => {
      rafId = 0;
      if (inactive) return;

      const nowSec = performance.now() / 1000;
      ripples = pruneRipples(ripples, nowSec);

      clearCanvas();
      if (ripples.length === 0 || cols === 0 || rows === 0) return;

      field.fill(0);
      for (let i = 0; i < ripples.length; i++) {
        const ripple = ripples[i];
        accumulateRipple(field, cols, rows, ripple, nowSec - ripple.bornAt);
      }

      const tape = wordTapeRef.current;
      ctx.font = monoFont;
      ctx.textBaseline = 'top';
      ctx.fillStyle = inkColor;

      for (let row = 0; row < rows; row++) {
        const rowOffset = row * cols;
        const y = row * CELL_H;
        for (let col = 0; col < cols; col++) {
          const intensity = field[rowOffset + col];
          if (intensity <= 0) continue;
          const glyph = selectCellGlyph(intensity, col, row, tape);
          if (glyph === ' ') continue;
          ctx.globalAlpha = computeCellAlpha(intensity);
          ctx.fillText(glyph, col * CELL_W, y);
        }
      }
      ctx.globalAlpha = 1;

      rafId = requestAnimationFrame(renderFrame);
    };

    const startLoop = () => {
      if (inactive || rafId || ripples.length === 0) return;
      rafId = requestAnimationFrame(renderFrame);
    };

    const scheduleAmbient = (delayMs: number) => {
      clearAmbientTimer();
      if (inactive) return;
      ambientTimer = window.setTimeout(() => {
        ambientTimer = 0;
        if (inactive) return;
        const now = performance.now();
        const idleElapsed = now - lastMoveAt;
        if (idleElapsed < IDLE_DELAY_MS) {
          scheduleAmbient(IDLE_DELAY_MS - idleElapsed);
          return;
        }
        if (cssW > 0 && cssH > 0) {
          const rect = canvas.getBoundingClientRect();
          const visibleH = Math.min(cssH, Math.max(120, window.innerHeight - Math.max(0, rect.top)));
          const x = cssW * (0.08 + Math.random() * 0.84);
          const y = visibleH * (0.06 + Math.random() * 0.59);
          pushRipple(ripples, {
            x,
            y,
            bornAt: now / 1000,
            strength: AMBIENT_BASE_STRENGTH * (0.8 + Math.random() * 0.4),
            life: AMBIENT_LIFE,
            speed: SPEED,
            width: WIDTH,
          });
          startLoop();
        }
        scheduleAmbient(randomAmbientInterval());
      }, Math.max(0, delayMs));
    };

    const syncSize = () => {
      const host = canvas.parentElement ?? canvas;
      const rect = host.getBoundingClientRect();
      const nextW = Math.max(0, Math.round(rect.width || host.clientWidth));
      const nextH = Math.max(0, Math.round(rect.height || host.clientHeight));
      const nextDpr = Math.min(2, window.devicePixelRatio || 1);

      cssW = nextW;
      cssH = nextH;
      dpr = nextDpr;

      if (cssW <= 0 || cssH <= 0) {
        cols = 0;
        rows = 0;
        field = new Float32Array(0);
        return;
      }

      const pixelW = Math.round(cssW * dpr);
      const pixelH = Math.round(cssH * dpr);
      if (canvas.width !== pixelW || canvas.height !== pixelH) {
        canvas.width = pixelW;
        canvas.height = pixelH;
      }

      cols = Math.ceil(cssW / CELL_W);
      rows = Math.ceil(cssH / CELL_H);
      if (field.length !== cols * rows) {
        field = new Float32Array(cols * rows);
      }

      if (!inactive && ripples.length > 0) startLoop();
    };

    const syncActivity = () => {
      const nextInactive = pausedRef.current || document.hidden;
      if (nextInactive === inactive) return;
      inactive = nextInactive;

      if (inactive) {
        stopLoop();
        clearAmbientTimer();
        return;
      }

      const now = performance.now();
      ripples = pruneRipples(ripples, now / 1000);
      lastMoveAt = now;
      lastSpawn = null;

      if (ripples.length > 0) {
        startLoop();
      } else {
        clearCanvas();
      }
      scheduleAmbient(IDLE_DELAY_MS);
    };

    syncActivityRef.current = syncActivity;

    const toLocalPoint = (event: PointerEvent): { x: number; y: number } | null => {
      if (event.pointerType === 'touch') return null;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      if (x < 0 || x > rect.width || y < 0 || y > rect.height) return null;
      return { x, y };
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (inactive) return;
      const point = toLocalPoint(event);
      if (!point) return;

      const now = performance.now();
      lastMoveAt = now;
      scheduleAmbient(IDLE_DELAY_MS);

      if (lastSpawn) {
        const dist = Math.hypot(point.x - lastSpawn.x, point.y - lastSpawn.y);
        const dt = now - lastSpawn.at;
        if (dist < TRAIL_MIN_DIST && dt < TRAIL_MIN_DT) return;
        pushRipple(ripples, {
          x: point.x,
          y: point.y,
          bornAt: now / 1000,
          strength: computeTrailStrength(dist, dt),
          life: TRAIL_LIFE,
          speed: SPEED,
          width: WIDTH,
        });
      } else {
        pushRipple(ripples, {
          x: point.x,
          y: point.y,
          bornAt: now / 1000,
          strength: computeTrailStrength(0, TRAIL_MIN_DT),
          life: TRAIL_LIFE,
          speed: SPEED,
          width: WIDTH,
        });
      }

      lastSpawn = { x: point.x, y: point.y, at: now };
      startLoop();
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (inactive) return;
      const point = toLocalPoint(event);
      if (!point) return;

      const now = performance.now();
      lastMoveAt = now;
      scheduleAmbient(IDLE_DELAY_MS);

      pushRipple(ripples, {
        x: point.x,
        y: point.y,
        bornAt: now / 1000,
        strength: CLICK_STRENGTH,
        life: CLICK_LIFE,
        speed: CLICK_SPEED,
        width: CLICK_WIDTH,
      });
      startLoop();
    };

    const handleVisibilityChange = () => {
      syncActivity();
    };

    readStyle();
    syncSize();

    const host = canvas.parentElement ?? canvas;
    const resizeObserver = new ResizeObserver(syncSize);
    resizeObserver.observe(host);

    const styleObserver = new MutationObserver(readStyle);
    styleObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style'],
    });

    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    window.addEventListener('pointerdown', handlePointerDown, { passive: true });
    window.addEventListener('resize', syncSize, { passive: true });
    document.addEventListener('visibilitychange', handleVisibilityChange);

    if (!inactive) {
      scheduleAmbient(IDLE_DELAY_MS);
    }

    return () => {
      syncActivityRef.current = () => {};
      stopLoop();
      clearAmbientTimer();
      resizeObserver.disconnect();
      styleObserver.disconnect();
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('resize', syncSize);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [enabled]);

  if (!enabled) return null;

  return (
    <canvas
      ref={canvasRef}
      data-testid="home-ascii-ripple"
      aria-hidden
      className={['home-ascii-ripple block h-full w-full', className].filter(Boolean).join(' ')}
    />
  );
}

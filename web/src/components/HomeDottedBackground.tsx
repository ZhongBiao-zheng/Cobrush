import { useEffect, useRef, useState } from 'react';
import DotGrid from '@/components/reactbits/DotGrid';
import { HomeDotGhost } from '@/components/HomeDotGhost';

/**
 * 首页波点背景：React Bits 官方 DotGrid（WebGL2），用法照 reactbits.dev 首页 Hero
 * （src/components/landingnew/Hero/Hero.jsx）：
 *   - 静止的点就是页面底色，平时看不见；鼠标一动，光标附近的点被推开、拉成短条、按弹簧回弹，
 *     以淡淡的中性灰显出来；点击一下扩散一圈。鼠标停下 2.6s（IDLE_MS）后关掉跟随，点回到看不见。
 *   - 激活色用官网的 dotTint：从底色混向前景色，只走固定的一小段亮度（深色 54、浅色 48，0–255）。
 *   - 鼠标停着时（含刚打开页面）另有一块大而柔的光斑（HomeDotGhost，移植官网 GhostReveal）淡淡透出点阵、
 *     慢慢游走；鼠标一动光斑淡出，交给 DotGrid 跟手。
 *   - 只在可悬停的精细指针设备上挂（官网同样）；触屏不显示。
 *
 * - 只铺一屏：外层随页面铺满（overflow-clip，不另起滚动容器），里面一层 sticky 贴住滚动区顶部。
 *   DotGrid 每个点都在 CPU 上逐帧积分，铺满长页会到上万个点；一屏约两千个，停下后自己停帧。
 * - 颜色读主题：`.home-dot-grid-palette` 给出底色与染色源，读出转 hex；换主题或主题色时重读。
 * - 看大图时停帧、光斑收起。减弱动态效果：DotGrid 自己不位移、不拉伸、不扩散；游走光斑不显示。
 */

/** reactbits.dev 首页 Hero 的取值 */
const DOT = { size: 2.6, gap: 22, radius: 360, strength: 0.264 };
const IDLE_MS = 2600;

interface DotColors {
  base: string;
  active: string;
}

type Rgb = [number, number, number];

/** 任意 CSS 颜色 → 0–255 的 rgb：画到 1×1 画布上读像素，oklch / color-mix 都能解析。 */
function toRgb(color: string, ctx: CanvasRenderingContext2D): Rgb {
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return [r, g, b];
}

const toHex = (rgb: Rgb) => `#${rgb.map(v => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
const luminance = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** 官网 dotTint：底色往染色源走一段，亮度差固定在深色 54 / 浅色 48，至少走 15%。 */
function dotTint(base: Rgb, wave: Rgb, light: boolean): Rgb {
  const delta = Math.abs(luminance(wave) - luminance(base)) || 1;
  const t = Math.min(1, Math.max(0.15, (light ? 48 : 54) / delta));
  return base.map((channel, i) => channel + (wave[i] - channel) * t) as Rgb;
}

function readColors(): DotColors | null {
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  const probe = document.createElement('span');
  probe.hidden = true;
  probe.className = 'home-dot-grid-palette';
  document.body.appendChild(probe);
  const read = (name: string) => {
    probe.style.color = `var(${name})`;
    return toRgb(getComputedStyle(probe).color, ctx);
  };
  const base = read('--home-dot-base');
  const wave = read('--home-dot-wave');
  probe.remove();
  const light = document.documentElement.classList.contains('light');
  return { base: toHex(base), active: toHex(dotTint(base, wave, light)) };
}

function useDotColors(): DotColors | null {
  const [colors, setColors] = useState<DotColors | null>(null);
  useEffect(() => {
    setColors(readColors());
    const observer = new MutationObserver(() => setColors(readColors()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] });
    return () => observer.disconnect();
  }, []);
  return colors;
}

/** 官网的空闲判定：鼠标动一下就醒，停满 IDLE_MS 才睡；只在状态翻转时触发渲染。同时记下光标最后的位置。 */
function useIdle() {
  const [idle, setIdle] = useState(true);
  const idleRef = useRef(true);
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    let timer = 0;
    const move = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      pointerRef.current = { x: event.clientX, y: event.clientY };
      if (idleRef.current) {
        idleRef.current = false;
        setIdle(false);
      }
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        idleRef.current = true;
        setIdle(true);
      }, IDLE_MS);
    };
    window.addEventListener('pointermove', move, { passive: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pointermove', move);
    };
  }, []);
  return { idle, pointerRef };
}

export function HomeDottedBackground({ className, paused = false }: { className?: string; paused?: boolean }) {
  const colors = useDotColors();
  const { idle, pointerRef } = useIdle();
  const [hover] = useState(() => window.matchMedia?.('(hover: hover) and (pointer: fine)').matches ?? false);
  const [reduced] = useState(() => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);

  return (
    <div
      aria-hidden
      className={['pointer-events-none absolute inset-0 overflow-clip', className].filter(Boolean).join(' ')}
    >
      <div className="sticky top-0 h-dvh w-full">
        {colors && hover && (
          <DotGrid
            dpr={Math.min(window.devicePixelRatio || 1, 1.5)}
            dotSize={DOT.size}
            gap={DOT.gap}
            baseColor={colors.base}
            activeColor={colors.active}
            proximity={DOT.radius}
            strength={1.15}
            bounce={0.7}
            tension={0.35}
            swell={1.4}
            stretch={0.5}
            glow={0.15}
            opacity={0.55}
            shockRadius={380}
            shockStrength={4}
            intro={false}
            mouseInteraction={!idle}
            paused={paused}
          />
        )}
        {colors && hover && (
          <HomeDotGhost active={idle && !paused && !reduced} start={pointerRef} color={colors.active} dot={DOT} />
        )}
      </div>
    </div>
  );
}

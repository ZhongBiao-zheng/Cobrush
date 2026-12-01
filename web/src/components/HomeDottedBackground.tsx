import { useEffect, useState } from 'react';
import DotGrid from '@/components/reactbits/DotGrid';

/**
 * 首页波点背景：React Bits 官方 DotGrid（WebGL2），参数照 reactbits.dev 首页那一份。
 * 光标划过时点被推开、拉成短条、按弹簧回弹，点击一下扩散一圈冲击波。
 *
 * - 只铺一屏：外层随页面铺满（overflow-clip，不另起滚动容器），里面一层 sticky 贴住滚动区顶部。
 *   DotGrid 每个点都在 CPU 上逐帧积分，铺满长页会到上万个点；一屏约两千个，停下后自己停帧。
 * - 颜色读主题：`.home-dot-grid-palette` 在 CSS 里把底点 / 激活色混好，这里读出来转成 DotGrid 要的 hex；
 *   换主题或主题色（<html> 的 class / 内联变量）时重读。
 * - 触屏（没有悬停）只留静态网格：不跟手、不点击扩散，画一帧就停。
 * - 减弱动态效果由 DotGrid 自己处理（不位移、不拉伸、不扩散）。
 */

/** reactbits.dev 首页 Hero 的取值（src/components/landingnew/Hero/Hero.jsx 的 DOT 与 DotGrid props） */
const DOT = { size: 2.6, gap: 22, radius: 360 };

interface DotColors {
  base: string;
  active: string;
}

/** 任意 CSS 颜色 → #rrggbb：画到 1×1 画布上读像素，oklch / color-mix 都能解析。 */
function toHex(color: string, ctx: CanvasRenderingContext2D): string {
  ctx.clearRect(0, 0, 1, 1);
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map(v => v.toString(16).padStart(2, '0')).join('')}`;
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
    return toHex(getComputedStyle(probe).color, ctx);
  };
  const colors = { base: read('--home-dot-base'), active: read('--home-dot-active') };
  probe.remove();
  return colors;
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

export function HomeDottedBackground({ className, paused = false }: { className?: string; paused?: boolean }) {
  const colors = useDotColors();
  const [hover] = useState(() => window.matchMedia?.('(hover: hover) and (pointer: fine)').matches ?? false);

  return (
    <div
      aria-hidden
      className={['pointer-events-none absolute inset-0 overflow-clip', className].filter(Boolean).join(' ')}
    >
      <div className="sticky top-0 h-dvh w-full">
        {colors && (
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
            mouseInteraction={hover}
            clickShock={hover}
            paused={paused}
          />
        )}
      </div>
    </div>
  );
}

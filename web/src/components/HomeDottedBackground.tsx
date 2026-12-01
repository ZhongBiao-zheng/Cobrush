import { useEffect, useRef, useState } from 'react';
import DotField from '@/components/reactbits/DotField';

/**
 * 首页波点背景：React Bits 官方 DotField（WebGL2，点阵全在 GPU 上算）。
 * 照 reactbits.dev 首页的用法：平时看不到，鼠标一动，光标周围的点被透镜放大并点亮（按住加深）；
 * 停下 2.6s（同官网 IDLE_MS）后光晕收起，点阵隐回背景。点阵按主题色渐变。
 *
 * - 只铺一屏：外层随页面铺满（overflow-clip，不另起滚动容器），里面一层 sticky 贴住滚动区顶部，
 *   内容从点阵上滑过；点数与画布像素都按一屏算。
 * - 颜色读主题：`.home-dot-grid-palette` 给出渐变两端与光晕色，这里读出来转成 DotField 认的 hex；
 *   浅色主题打开 lightMode（组件自己把点压成墨色）。换主题或主题色（<html> 的 class / 内联变量）时重读。
 * - 触屏（没有悬停）不显示：没有光标就没有可揭示的东西（官网同样只在可悬停设备上挂）；看大图时透镜收起。
 * - 不播入场聚焦：首页是反复回来的地方，每次 1.8s 的聚焦太慢。
 * - 减弱动态效果：透镜不再挤开点（bulgeStrength 0），只留跟着光标的光晕；DotField 自己也不走波动与闪烁。
 */

interface DotColors {
  from: string;
  to: string;
  glow: string;
  light: boolean;
}

/** 鼠标停下多久后收起光晕（reactbits.dev 首页 Hero 的 IDLE_MS） */
const IDLE_MS = 2600;

/** 指针最近 IDLE_MS 内动过：动一下就亮，停下满 IDLE_MS 才熄；只在状态翻转时触发渲染。 */
function usePointerActive(enabled: boolean): boolean {
  const [active, setActive] = useState(false);
  const timerRef = useRef(0);
  useEffect(() => {
    if (!enabled) {
      setActive(false);
      return;
    }
    const onMove = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      setActive(true);
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setActive(false), IDLE_MS);
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.clearTimeout(timerRef.current);
    };
  }, [enabled]);
  return active;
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
  const colors = {
    from: read('--home-dot-from'),
    to: read('--home-dot-to'),
    glow: read('--home-dot-glow'),
    light: document.documentElement.classList.contains('light'),
  };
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
  const [reduced] = useState(() => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
  const active = usePointerActive(hover && !paused);

  return (
    <div
      aria-hidden
      className={['pointer-events-none absolute inset-0 overflow-clip', className].filter(Boolean).join(' ')}
    >
      <div className="sticky top-0 h-dvh w-full">
        {colors && hover && (
          <DotField
            gradientFrom={colors.from}
            gradientTo={colors.to}
            glowColor={colors.glow}
            lightMode={colors.light}
            dotRadius={1.5}
            dotSpacing={14}
            cursorRadius={240}
            bulgeStrength={reduced ? 0 : 0.6}
            glowRadius={240}
            baseOpacity={0}
            interactive={active}
            intro={false}
          />
        )}
      </div>
    </div>
  );
}

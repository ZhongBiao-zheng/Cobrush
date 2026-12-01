import { useEffect, useRef, type CSSProperties, type RefObject } from 'react';

/**
 * 首页波点的「空闲光斑」：移植自 reactbits.dev 首页 Hero 的 GhostReveal
 * （github.com/DavidHDev/react-bits  src/components/landingnew/Hero/Hero.jsx 与 HeroFrame.css，
 *  Copyright (c) 2026 David Haz，MIT + Commons Clause）。
 *
 * 鼠标停下（DotGrid 不再跟手）时，一块半径 = DotGrid 作用半径、边缘十段柔和衰减的光斑淡入（1.6s 到 26%），
 * 透出一层与 DotGrid 网格对齐的静态点；光斑从光标停下的位置出发，3.2s 内平滑接到一条慢速游走的路径上。
 * 鼠标一动光斑 0.7s 淡出，交回 DotGrid。只动两层 transform，不重排。
 * 减弱动态效果时不显示（调用方控制 active）。
 */

export interface GhostDot {
  size: number;
  gap: number;
  radius: number;
  strength: number;
}

const smootherstep = (t: number) => {
  const x = Math.min(1, Math.max(0, t));
  return x * x * x * (x * (x * 6 - 15) + 10);
};

interface Props {
  active: boolean;
  /** 光标最后的视口坐标；光斑从这里出发 */
  start: RefObject<{ x: number; y: number } | null>;
  color: string;
  dot: GhostDot;
}

export function HomeDotGhost({ active, start, color, dot }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const spotRef = useRef<HTMLDivElement>(null);
  const dotsRef = useRef<HTMLDivElement>(null);
  const grid = useRef({ width: 0, height: 0, originX: 0, originY: 0 });

  // 网格原点与 DotGrid 的排布公式一致（列行数取整后居中），静态点与 DotGrid 的点重合。
  useEffect(() => {
    const host = ref.current?.parentElement;
    if (!host) return undefined;
    const layout = () => {
      const cell = dot.size + dot.gap;
      const width = host.clientWidth;
      const height = host.clientHeight;
      const cols = Math.max(1, Math.floor((width + dot.gap) / cell));
      const rows = Math.max(1, Math.floor((height + dot.gap) / cell));
      const startX = (width - (cols * cell - dot.gap)) / 2 + dot.size / 2;
      const startY = (height - (rows * cell - dot.gap)) / 2 + dot.size / 2;
      grid.current = { width, height, originX: startX - cell / 2, originY: startY - cell / 2 };
    };
    const observer = new ResizeObserver(layout);
    observer.observe(host);
    layout();
    return () => observer.disconnect();
  }, [dot.size, dot.gap]);

  useEffect(() => {
    const node = ref.current;
    const host = node?.parentElement;
    const spot = spotRef.current;
    const dots = dotsRef.current;
    if (!node || !host || !spot || !dots || !active) return undefined;
    const cell = dot.size + dot.gap;
    const wrap = (value: number) => ((value % cell) + cell) % cell;
    const bounds = host.getBoundingClientRect();
    // 官网让光斑在舞台上方那一带游走；这里取一屏的上 60%（提示词区所在）。
    const band = Math.max(240, grid.current.height * 0.6);
    const pointer = start.current;
    const from =
      pointer && pointer.y - bounds.top < band + dot.radius * 0.5
        ? { x: pointer.x - bounds.left, y: pointer.y - bounds.top }
        : null;
    const began = performance.now();
    let frame = 0;
    const tick = (now: number) => {
      const t = (now - began) / 1000;
      const { width, originX, originY } = grid.current;
      const x = width * 0.58 + width * 0.36 * (0.62 * Math.sin(t * 0.16 + 0.4) + 0.38 * Math.sin(t * 0.07 + 2.2));
      const y = band * 0.52 + band * 0.3 * (0.6 * Math.sin(t * 0.12 + 1.1) + 0.4 * Math.sin(t * 0.05 + 0.3));
      const blend = from ? smootherstep(t / 3.2) : 1;
      const left = (from ? from.x + (x - from.x) * blend : x) - dot.radius;
      const top = (from ? from.y + (y - from.y) * blend : y) - dot.radius;
      spot.style.transform = `translate3d(${left.toFixed(1)}px, ${top.toFixed(1)}px, 0)`;
      dots.style.transform = `translate3d(${(wrap(originX - left) - cell).toFixed(1)}px, ${(wrap(originY - top) - cell).toFixed(1)}px, 0)`;
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [active, start, dot.size, dot.gap, dot.radius]);

  return (
    <div
      ref={ref}
      className="home-dot-ghost"
      data-on={active ? '' : undefined}
      aria-hidden
      style={{
        '--ghost-color': color,
        '--ghost-dot': `${dot.size / 2 + 0.15}px`,
        '--ghost-radius': `${dot.radius}px`,
        '--ghost-cell': `${dot.size + dot.gap}px`,
        '--ghost-strength': dot.strength,
      } as CSSProperties}
    >
      <div ref={spotRef} className="home-dot-ghost-spot">
        <div ref={dotsRef} className="home-dot-ghost-dots" />
      </div>
    </div>
  );
}

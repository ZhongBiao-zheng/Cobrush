import { useLayoutEffect, useRef } from 'react';

import { animate, MOTION_SPRING, prefersReducedMotion, type AnimationPlaybackControls } from '@/lib/motion';
import { cn } from '@/lib/utils';

const SELECTED = '[aria-selected="true"], [aria-pressed="true"], [aria-checked="true"], [aria-current="page"], [aria-current="true"]';
const UNDERLINE_HEIGHT = 2;

interface RectVars {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 单选组的选中指示。放进组容器（容器需 relative isolate），跟随带 aria-selected / pressed / checked / current
 *  的子项，换选中时从旧位置滑到新位置；子项自身不再画选中底色。
 *  variant="fill" 是铺满选中项的底色；"underline" 是贴在选中项底边的 2px 下划线（线型页签）。
 *  位置用 offset 链而不是 getBoundingClientRect：画布缩放的 transform 不会让指示错位。 */
export function SelectionHighlight({ className, variant = 'fill' }: { className?: string; variant?: 'fill' | 'underline' }) {
  const ref = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const highlight = ref.current;
    const group = highlight?.parentElement;
    if (!highlight || !group) return;
    let placed = false;
    let lastTarget: HTMLElement | null = null;
    let lastRect: RectVars | null = null;
    let running: AnimationPlaybackControls | null = null;

    const applyInstant = (vars: RectVars | null) => {
      running?.stop();
      running = null;
      if (!vars) {
        highlight.style.opacity = '0';
        return;
      }
      highlight.style.transform = `translate3d(${vars.x}px, ${vars.y}px, 0)`;
      highlight.style.width = `${vars.width}px`;
      highlight.style.height = `${vars.height}px`;
      highlight.style.opacity = '1';
    };

    // 只有真正换到另一个选中项时才播弹簧；容器尺寸变化、断点文案变化（同一目标重排）全部同帧直接对齐，零滞后。
    const place = (allowGlide: boolean) => {
      const target = group.querySelector<HTMLElement>(SELECTED);
      const offset = target ? offsetWithin(target, group) : null;
      if (!target || !offset) {
        applyInstant(null);
        placed = false;
        lastTarget = null;
        lastRect = null;
        return;
      }
      const underline = variant === 'underline';
      const vars: RectVars = {
        x: offset.x,
        y: underline ? offset.y + target.offsetHeight - UNDERLINE_HEIGHT : offset.y,
        width: target.offsetWidth,
        height: underline ? UNDERLINE_HEIGHT : target.offsetHeight,
      };
      const targetChanged = lastTarget !== null && target !== lastTarget;
      const sameRect = lastRect !== null
        && vars.x === lastRect.x && vars.y === lastRect.y
        && vars.width === lastRect.width && vars.height === lastRect.height;
      // 兄弟分组展开/收起触发 ResizeObserver 时，若当前选中项位置未变，不打断正在滑向它的弹簧过渡。
      if (!allowGlide && sameRect && running) return;
      const shouldGlide = placed && allowGlide && targetChanged && !prefersReducedMotion();

      if (!shouldGlide) {
        applyInstant(vars);
      } else {
        const from = lastRect ?? vars;
        running = animate(
          highlight,
          {
            x: [from.x, vars.x],
            y: [from.y, vars.y],
            width: [from.width, vars.width],
            height: [from.height, vars.height],
            opacity: 1,
          },
          MOTION_SPRING.snappy,
        );
      }
      placed = true;
      lastTarget = target;
      lastRect = vars;
    };

    place(false);
    // 组本身与直接子块的尺寸变化（拖动缩放、面板展开、分组异步变化）直接同帧对齐，不追着跑。
    const resizes = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => place(false));
    // 只接新出现的子块：重复 observe 同一元素会立刻再报一次尺寸，把正在滑的指示打断成瞬移。
    const observed = new WeakSet<Element>();
    const observeSizes = () => {
      for (const element of [group, ...Array.from(group.children)]) {
        if (element === highlight || observed.has(element)) continue;
        observed.add(element);
        resizes?.observe(element);
      }
    };
    observeSizes();
    const mutations = new MutationObserver(() => { observeSizes(); place(true); });
    mutations.observe(group, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['aria-selected', 'aria-pressed', 'aria-checked', 'aria-current'],
    });
    return () => {
      mutations.disconnect();
      resizes?.disconnect();
      running?.stop();
    };
  }, [variant]);

  return (
    <span
      ref={ref}
      aria-hidden="true"
      className={cn(
        'pointer-events-none absolute left-0 top-0 -z-10 opacity-0',
        variant === 'underline' ? 'rounded-full bg-primary' : 'rounded-md bg-secondary ring-1 ring-inset ring-primary/60',
        className,
      )}
    />
  );
}

function offsetWithin(element: HTMLElement, container: HTMLElement) {
  let x = 0;
  let y = 0;
  let node: HTMLElement | null = element;
  while (node && node !== container) {
    x += node.offsetLeft;
    y += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  return node === container ? { x, y } : null;
}

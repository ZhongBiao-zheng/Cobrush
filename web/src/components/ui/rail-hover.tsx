import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import {
  animate, motionAvailable, MOTION_DURATION, MOTION_EASE, MOTION_SPRING, prefersReducedMotion, type AnimationPlaybackControls,
} from '@/lib/motion';

/**
 * 竖排工具栏的悬停：一块底色跟着指针在按钮间滑动，右侧提示是一个跟着平移的窗口，
 * 窗口里所有按钮名竖排成一条，换按钮时整条滚到对应那一行，窗宽随名字长短变化。
 * 滑动用全站统一的 MOTION_SPRING.snappy（高频扫过要快）。
 * 提示窗是深色小窗（随主题的弹层色 + 描边），跟工具栏同一层次，不用全站反相的 Hint 外观。
 *
 * 用法：放进包住全部按钮的工具栏容器里（容器或它的定位祖先需 relative isolate），按钮带 data-rail-label
 * （可选 data-rail-shortcut），按钮自己不画悬停底色、不再挂 Hint。键盘 Tab 聚焦时同样显示。
 * 提示窗的节奏与 Hint 一致：停 300ms 才出、从触发器一侧滑入 4px；收起后 300ms 内回到工具栏直接出；
 * 指针经过按钮间的空隙、分隔线不收；工具栏滚动时立即收（提示窗是 fixed，跟不上滚动）。
 */

const ITEM = '[data-rail-label]';
const ROW_PX = 28;
const GAP_PX = 8;
const HIDE_DELAY_MS = 80;
const TOOLTIP_DELAY_MS = 300;
/** 与 TooltipProvider 的 skipDelayDuration 同值。 */
const TOOLTIP_SKIP_MS = 300;
/** 与 .popover-in[data-side='right'] 的位移同值。 */
const TIP_SHIFT_PX = 4;

interface Tip {
  labels: { label: string; shortcut?: string }[];
  index: number;
  left: number;
  top: number;
}

/** suppressTip：工具栏旁开着自己的菜单（添加节点）时不出提示窗，免得压住菜单；悬停底色照常。 */
export function RailHover({ suppressTip = false }: { suppressTip?: boolean }) {
  const highlightRef = useRef<HTMLSpanElement>(null);
  const [tip, setTip] = useState<Tip | null>(null);
  const [tipShown, setTipShown] = useState(false);
  const hovering = useRef(false);
  const suppressed = useRef(suppressTip);
  const closeTipRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const highlight = highlightRef.current;
    const container = highlight?.parentElement;
    if (!highlight || !container) return;
    let current: HTMLElement | null = null;
    let running: AnimationPlaybackControls | null = null;
    let hideTimer = 0;
    let tipTimer = 0;
    let tipOpen = false;
    let tipClosedAt = -Infinity;

    const items = () => Array.from(container.querySelectorAll<HTMLElement>(ITEM))
      .filter(item => item.offsetParent !== null);

    const placeTip = (item: HTMLElement) => {
      const list = items();
      const rail = ((highlight.offsetParent as HTMLElement | null) ?? container).getBoundingClientRect();
      const rect = item.getBoundingClientRect();
      setTip({
        labels: list.map(entry => ({ label: entry.dataset.railLabel ?? '', shortcut: entry.dataset.railShortcut })),
        index: Math.max(0, list.indexOf(item)),
        left: rail.right + GAP_PX,
        top: rect.top + rect.height / 2 - ROW_PX / 2,
      });
    };

    const openTip = () => {
      window.clearTimeout(tipTimer);
      tipOpen = true;
      setTipShown(true);
    };
    const closeTip = () => {
      window.clearTimeout(tipTimer);
      if (tipOpen) tipClosedAt = performance.now();
      tipOpen = false;
      setTipShown(false);
    };
    closeTipRef.current = closeTip;

    const show = (item: HTMLElement) => {
      window.clearTimeout(hideTimer);
      if (item === current) return;
      const origin = highlight.offsetParent as HTMLElement | null;
      const offset = origin ? offsetWithin(item, origin) : null;
      if (!offset) return;
      const glide = current !== null && !prefersReducedMotion();
      current = item;
      hovering.current = true;
      const box = { x: offset.x, y: offset.y, width: item.offsetWidth, height: item.offsetHeight };
      // 不先 stop：新动画接管同一组值时沿用正在跑的速度，快速扫过时不顿。
      if (glide) running = animate(highlight, { ...box, opacity: 1 }, MOTION_SPRING.snappy);
      else {
        animate(highlight, box, { duration: 0 });
        running = animate(highlight, { opacity: 1 }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle });
      }

      placeTip(item);
      if (tipOpen || suppressed.current) return;
      window.clearTimeout(tipTimer);
      // 刚收起又回到工具栏：跳过等待直接出（与 Hint 的 skipDelay 一致）。
      if (performance.now() - tipClosedAt < TOOLTIP_SKIP_MS) openTip();
      else tipTimer = window.setTimeout(openTip, TOOLTIP_DELAY_MS);
    };

    const clear = () => {
      window.clearTimeout(hideTimer);
      closeTip();
      current = null;
      hovering.current = false;
      running = animate(highlight, { opacity: 0 }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle });
    };
    const hide = () => {
      window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(clear, HIDE_DELAY_MS);
    };

    const onOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const item = (event.target as Element).closest<HTMLElement>(ITEM);
      if (!item || !container.contains(item)) return; // 按钮间的空隙、分隔线：留在上一个按钮上，离开整条工具栏才收。
      if ((item as HTMLButtonElement).disabled) hide();
      else show(item);
    };
    const onFocus = (event: FocusEvent) => {
      const item = (event.target as Element).closest<HTMLElement>(ITEM);
      if (item?.matches(':focus-visible')) show(item);
    };
    // 焦点被点出去的菜单、文件框接走时，指针还停在按钮上就不收底色。
    const onBlur = () => {
      if (!container.matches(':hover')) hide();
    };
    // 点下去以后收起提示（与 Hint 一致），底色留着；按钮名可能随点击换了（「添加节点」→「关闭添加菜单」），重读一遍。
    let refreshFrame = 0;
    const onClick = () => {
      closeTip();
      cancelAnimationFrame(refreshFrame);
      refreshFrame = requestAnimationFrame(() => { if (current) placeTip(current); });
    };
    // 滚动的是工具栏本身或它的祖先（窄屏真正滚动的是外层竖条）：提示窗是 fixed，立即收。
    const onScroll = (event: Event) => {
      if (current && event.target instanceof Node && event.target.contains(highlight)) clear();
    };
    container.addEventListener('pointerover', onOver);
    container.addEventListener('pointerleave', hide);
    container.addEventListener('focusin', onFocus);
    container.addEventListener('focusout', onBlur);
    container.addEventListener('click', onClick);
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      window.clearTimeout(hideTimer);
      window.clearTimeout(tipTimer);
      cancelAnimationFrame(refreshFrame);
      running?.stop();
      closeTipRef.current = null;
      container.removeEventListener('pointerover', onOver);
      container.removeEventListener('pointerleave', hide);
      container.removeEventListener('focusin', onFocus);
      container.removeEventListener('focusout', onBlur);
      container.removeEventListener('click', onClick);
      document.removeEventListener('scroll', onScroll, { capture: true });
    };
  }, []);

  useLayoutEffect(() => {
    suppressed.current = suppressTip;
    if (suppressTip) closeTipRef.current?.();
  }, [suppressTip]);

  return (
    <>
      <span
        ref={highlightRef}
        aria-hidden="true"
        className="pointer-events-none absolute left-0 top-0 -z-10 rounded-full bg-secondary opacity-0"
      />
      {tip && createPortal(
        <RailTip tip={tip} shown={tipShown} onHidden={() => { if (!hovering.current) setTip(null); }} />,
        document.body,
      )}
    </>
  );
}

function RailTip({ tip, shown, onHidden }: { tip: Tip; shown: boolean; onHidden: () => void }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const rowsRef = useRef<HTMLDivElement>(null);
  const visible = useRef(false);
  const latestOnHidden = useRef(onHidden);
  latestOnHidden.current = onHidden;
  const labelsKey = tip.labels.map(entry => entry.label).join('\n');

  useLayoutEffect(() => {
    const box = boxRef.current;
    const rows = rowsRef.current;
    if (!box || !rows) return;
    const fade = { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle };
    if (!shown) {
      if (!visible.current) return;
      visible.current = false;
      // 淡出播完再从 DOM 摘掉；中途又出现就不摘。
      void animate(box, { opacity: 0 }, fade).finished.then(() => {
        if (!visible.current) latestOnHidden.current();
      });
      return;
    }
    const width = (rows.children[tip.index] as HTMLElement | undefined)?.offsetWidth ?? 0;
    const rowsY = -tip.index * ROW_PX;
    const still = prefersReducedMotion() || !motionAvailable();
    if (visible.current && !still) {
      // 已经显示着：换按钮时整窗平移、按钮名整条滚动，同一条弹簧。
      animate(box, { x: tip.left, y: tip.top, width }, MOTION_SPRING.snappy);
      animate(rows, { y: rowsY }, MOTION_SPRING.snappy);
    } else {
      animate(rows, { y: rowsY }, { duration: 0 });
      animate(box, { y: tip.top, width }, { duration: 0 });
      // 第一次出现：直接落在目标行，从工具栏一侧滑入 4px（减弱动态效果时只淡入）。
      if (!visible.current && !still) animate(box, { x: [tip.left - TIP_SHIFT_PX, tip.left], opacity: 1 }, fade);
      else {
        animate(box, { x: tip.left }, { duration: 0 });
        animate(box, { opacity: 1 }, fade);
      }
    }
    visible.current = true;
  }, [shown, tip.left, tip.top, tip.index, labelsKey]);

  return (
    <div
      ref={boxRef}
      role="tooltip"
      aria-hidden={!shown}
      className="pointer-events-none fixed left-0 top-0 z-50 box-content h-7 overflow-hidden rounded-md border border-border bg-popover text-xs text-popover-foreground opacity-0 shell-glow"
    >
      <div ref={rowsRef} className="flex w-max flex-col">
        {tip.labels.map((entry, index) => (
          <div key={`${index}:${entry.label}`} className="flex h-7 w-max items-center gap-2 whitespace-nowrap px-3">
            {entry.label}
            {entry.shortcut && (
              <kbd className="rounded border border-border px-1 font-sans text-xs leading-4 text-muted-foreground">
                {entry.shortcut}
              </kbd>
            )}
          </div>
        ))}
      </div>
    </div>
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

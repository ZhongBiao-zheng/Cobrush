import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'motion/react';

import { animate, MOTION_DURATION, MOTION_EASE, MOTION_SPRING, prefersReducedMotion, type AnimationPlaybackControls } from '@/lib/motion';

/**
 * 竖排工具栏的悬停：一块底色跟着指针在按钮间滑动，右侧提示是一个跟着平移的窗口，
 * 窗口里所有按钮名竖排成一条，换按钮时整条滚到对应那一行，窗宽随名字长短变化。
 * 对标参考逐帧拟合（.scratch/motion-polish/compare-report.md）：95% 约 350ms、无过冲 → MOTION_SPRING.glide。
 * 提示窗是深色小窗（随主题的弹层色 + 描边），跟工具栏同一层次，不用全站反相的 Hint 外观。
 *
 * 用法：放进工具栏容器里（容器需 relative isolate），按钮带 data-rail-label（可选 data-rail-shortcut），
 * 按钮自己不画悬停底色、不再挂 Hint。键盘 Tab 聚焦时同样显示。
 */

const ITEM = '[data-rail-label]';
const ROW_PX = 28;
const GAP_PX = 8;
const HIDE_DELAY_MS = 80;
const TOOLTIP_DELAY_MS = 300;

interface Tip {
  labels: { label: string; shortcut?: string }[];
  index: number;
  left: number;
  top: number;
}

export function RailHover() {
  const highlightRef = useRef<HTMLSpanElement>(null);
  const [tip, setTip] = useState<Tip | null>(null);
  const [tipShown, setTipShown] = useState(false);

  useLayoutEffect(() => {
    const highlight = highlightRef.current;
    const container = highlight?.parentElement;
    if (!highlight || !container) return;
    let current: HTMLElement | null = null;
    let running: AnimationPlaybackControls | null = null;
    let hideTimer = 0;
    let tipTimer = 0;
    let tipOpen = false;

    const items = () => Array.from(container.querySelectorAll<HTMLElement>(ITEM))
      .filter(item => item.offsetParent !== null);

    const show = (item: HTMLElement) => {
      window.clearTimeout(hideTimer);
      if (item === current) return;
      const origin = highlight.offsetParent as HTMLElement | null;
      const offset = origin ? offsetWithin(item, origin) : null;
      if (!offset) return;
      const glide = current !== null && !prefersReducedMotion();
      current = item;
      const box = { x: offset.x, y: offset.y, width: item.offsetWidth, height: item.offsetHeight };
      // 不先 stop：新动画接管同一组值时沿用正在跑的速度，快速扫过时不顿。
      if (glide) running = animate(highlight, { ...box, opacity: 1 }, MOTION_SPRING.glide);
      else {
        animate(highlight, box, { duration: 0 });
        running = animate(highlight, { opacity: [0, 1] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle });
      }

      const list = items();
      const rail = (origin ?? container).getBoundingClientRect();
      const rect = item.getBoundingClientRect();
      setTip({
        labels: list.map(entry => ({ label: entry.dataset.railLabel ?? '', shortcut: entry.dataset.railShortcut })),
        index: Math.max(0, list.indexOf(item)),
        left: rail.right + GAP_PX,
        top: rect.top + rect.height / 2 - ROW_PX / 2,
      });
      if (tipOpen) return;
      window.clearTimeout(tipTimer);
      tipTimer = window.setTimeout(() => { tipOpen = true; setTipShown(true); }, TOOLTIP_DELAY_MS);
    };

    const hide = () => {
      window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => {
        window.clearTimeout(tipTimer);
        current = null;
        tipOpen = false;
        setTipShown(false);
        running = animate(highlight, { opacity: 0 }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle });
      }, HIDE_DELAY_MS);
    };

    const onOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const item = (event.target as Element).closest<HTMLElement>(ITEM);
      if (item && container.contains(item) && !(item as HTMLButtonElement).disabled) show(item);
      else if (current) hide();
    };
    const onFocus = (event: FocusEvent) => {
      const item = (event.target as Element).closest<HTMLElement>(ITEM);
      if (item?.matches(':focus-visible')) show(item);
    };
    // 点下去以后收起提示（与 Hint 一致），底色留着。
    const onClick = () => {
      window.clearTimeout(tipTimer);
      tipOpen = false;
      setTipShown(false);
    };
    container.addEventListener('pointerover', onOver);
    container.addEventListener('pointerleave', hide);
    container.addEventListener('focusin', onFocus);
    container.addEventListener('focusout', hide);
    container.addEventListener('click', onClick);
    container.addEventListener('scroll', hide, { passive: true });
    return () => {
      window.clearTimeout(hideTimer);
      window.clearTimeout(tipTimer);
      running?.stop();
      container.removeEventListener('pointerover', onOver);
      container.removeEventListener('pointerleave', hide);
      container.removeEventListener('focusin', onFocus);
      container.removeEventListener('focusout', hide);
      container.removeEventListener('click', onClick);
      container.removeEventListener('scroll', hide);
    };
  }, []);

  return (
    <>
      <span
        ref={highlightRef}
        aria-hidden="true"
        className="pointer-events-none absolute left-0 top-0 -z-10 rounded-full bg-secondary opacity-0"
      />
      {tip && createPortal(<RailTip tip={tip} shown={tipShown} />, document.body)}
    </>
  );
}

function RailTip({ tip, shown }: { tip: Tip; shown: boolean }) {
  const rowsRef = useRef<HTMLDivElement>(null);
  const [widths, setWidths] = useState<number[]>([]);
  const wasShown = useRef(false);
  const labelsKey = tip.labels.map(entry => entry.label).join('\n');
  useLayoutEffect(() => {
    const rows = rowsRef.current;
    if (rows) setWidths(Array.from(rows.children, row => (row as HTMLElement).offsetWidth));
  }, [labelsKey]);
  // 第一次出现直接停在目标行，之后换按钮才滑；收起后再出现也不从旧位置滑过来。
  const glide = wasShown.current && shown && !prefersReducedMotion();
  useEffect(() => { wasShown.current = shown; }, [shown]);
  const move = glide ? MOTION_SPRING.glide : { duration: 0 };
  const fade = { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle };

  return (
    <motion.div
      role="tooltip"
      aria-hidden={!shown}
      initial={false}
      animate={{ x: tip.left, y: tip.top, width: widths[tip.index] ?? 'auto', opacity: shown ? 1 : 0 }}
      transition={{ ...move, opacity: fade }}
      className="pointer-events-none fixed left-0 top-0 z-50 box-content h-7 overflow-hidden rounded-md border border-border bg-popover text-xs text-popover-foreground shell-glow"
    >
      <motion.div
        ref={rowsRef}
        initial={false}
        animate={{ y: -tip.index * ROW_PX }}
        transition={move}
        className="flex w-max flex-col"
      >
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
      </motion.div>
    </motion.div>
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

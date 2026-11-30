import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { motion } from 'motion/react';

import { Button } from '@/components/ui/button';
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, DownloadIcon } from '@/components/ui/icons';
import { Hint } from '@/components/ui/tooltip';
import { animate, MOTION_DURATION, MOTION_EASE, MOTION_SPRING, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { cn } from '@/lib/utils';

/**
 * 作品墙的大图浏览（对标参考实测，见 .scratch/motion-polish/timings.md）：
 * - 打开：缩略图从墙上的原位放大到中央（共享元素，MOTION_SPRING.zoom），背景与其余控件淡入；
 * - 浏览：中央一张，左右邻图露出一截；底部胶片条标出当前张，点邻图、胶片条或 ← → 翻页，整条横向滑动；
 * - 关闭：当前这张缩回它在墙上的位置（墙上那张不在视口里就原地淡出），背景淡出露出作品墙。
 * 减弱动态效果时只淡入淡出。portal 到 body：祖先的 backdrop-filter 会给 fixed 后代造 containing block。
 */

export interface GalleryViewerItem {
  key: string;
  src: string;
  title: string;
}

const GAP_PX = 24;
const SLOT_RATIO = 0.72;
const NEIGHBORS = 2;
const ARROW_CLASS = 'absolute top-1/2 z-10 size-10 -translate-y-1/2 rounded-full bg-scrim text-white hover:border-transparent hover:bg-scrim-strong hover:text-white disabled:opacity-0 [&_svg]:size-5';
const ACTION_CLASS = 'size-9 rounded-full';

function neighborSlides(stage: HTMLElement | null): HTMLElement[] {
  return Array.from(stage?.querySelectorAll<HTMLElement>('[data-gallery-slide="neighbor"]') ?? []);
}

export function GalleryViewer({ items, index, onIndexChange, onClose, sourceRect, actions, downloadName }: {
  items: GalleryViewerItem[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  /** 某张图在作品墙上的位置（打开时从这里放大、关闭时缩回这里）；不在页面上返回 null。 */
  sourceRect: (key: string) => DOMRect | null;
  actions?: ReactNode;
  downloadName?: string;
}) {
  const item = items[index];
  const stageRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const chromeRefs = useRef(new Set<HTMLElement>());
  const heroRef = useRef<HTMLImageElement | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  const closing = useRef(false);
  const [stage, setStage] = useState<{ width: number; height: number } | null>(null);
  const animated = motionAvailable();
  const reduced = prefersReducedMotion();

  useLayoutEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const measure = () => setStage({ width: element.clientWidth, height: element.clientHeight });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const previous = document.activeElement;
    dialogRef.current?.focus({ preventScroll: true });
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true }); };
  }, []);

  const chrome = useCallback((element: HTMLElement | null) => {
    if (element) chromeRefs.current.add(element);
  }, []);

  /** 中央这张就绪（缓存命中时挂载即就绪）：从墙上的位置放大到这里，其余控件淡入。 */
  const open = useCallback((image: HTMLImageElement) => {
    if (opened.current || !animated) return;
    opened.current = true;
    const fade = { duration: MOTION_DURATION.base, ease: MOTION_EASE.out };
    if (backdropRef.current) animate(backdropRef.current, { opacity: [0, 1] }, fade);
    chromeRefs.current.forEach(element => animate(element, { opacity: [0, 1] }, { ...fade, delay: 0.08 }));
    neighborSlides(stageRef.current).forEach(element => animate(element, { opacity: [0, 1] }, { ...fade, delay: 0.08 }));
    const from = sourceRect(item.key);
    const to = image.getBoundingClientRect();
    if (!from || reduced || !to.width || !to.height) {
      animate(image, { opacity: [0, 1] }, fade);
      return;
    }
    image.style.transformOrigin = '0 0';
    animate(image, {
      opacity: [1, 1],
      x: [from.left - to.left, 0],
      y: [from.top - to.top, 0],
      scaleX: [from.width / to.width, 1],
      scaleY: [from.height / to.height, 1],
    }, MOTION_SPRING.zoom);
  }, [animated, item.key, reduced, sourceRect]);

  const heroCallback = useCallback((image: HTMLImageElement | null) => {
    heroRef.current = image;
    if (image?.complete && image.naturalWidth) open(image);
  }, [open]);

  const close = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    const image = heroRef.current;
    if (!animated || !image) {
      onClose();
      return;
    }
    const fade = { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle };
    if (backdropRef.current) animate(backdropRef.current, { opacity: 0 }, { duration: MOTION_DURATION.base, ease: MOTION_EASE.subtle });
    chromeRefs.current.forEach(element => animate(element, { opacity: 0 }, fade));
    neighborSlides(stageRef.current).forEach(element => animate(element, { opacity: 0 }, fade));
    const to = sourceRect(item.key);
    const from = image.getBoundingClientRect();
    const visible = to && to.bottom > 0 && to.top < window.innerHeight && to.width > 0;
    if (!visible || reduced || !from.width) {
      void animate(image, { opacity: 0 }, fade).then(onClose);
      return;
    }
    image.style.transformOrigin = '0 0';
    void animate(image, {
      x: to.left - from.left,
      y: to.top - from.top,
      scaleX: to.width / from.width,
      scaleY: to.height / from.height,
    }, MOTION_SPRING.zoom).then(onClose);
  }, [animated, item.key, onClose, reduced, sourceRect]);

  const go = useCallback((next: number) => {
    if (closing.current || next < 0 || next >= items.length) return;
    onIndexChange(next);
  }, [items.length, onIndexChange]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); go(index - 1); }
      else if (event.key === 'ArrowRight') { event.preventDefault(); go(index + 1); }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [close, go, index]);

  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const current = stripRef.current?.querySelector<HTMLElement>('[aria-current="true"]');
    current?.scrollIntoView?.({ inline: 'center', block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
  }, [index, reduced]);

  const slot = stage ? Math.min(stage.width * SLOT_RATIO, stage.width - 160) : 0;
  const step = slot + GAP_PX;
  const hidden = animated ? { opacity: 0 } : undefined;

  return createPortal(
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="作品大图" tabIndex={-1}
      className="fixed inset-0 z-50 flex flex-col outline-none">
      <div ref={backdropRef} style={hidden} className="absolute inset-0 bg-background" onClick={close} />
      <div ref={chrome} style={hidden} className="relative z-10 flex items-center justify-between gap-3 px-4 py-3">
        <span className="text-xs tabular-nums text-muted-foreground">{index + 1} / {items.length}</span>
        <div className="flex items-center gap-2">
          {actions}
          {downloadName && (
            <Hint label="下载"><Button asChild variant="ghost" size="icon" className={ACTION_CLASS}>
              <a href={item.src} download={downloadName} aria-label="下载"><DownloadIcon aria-hidden="true" /></a>
            </Button></Hint>
          )}
          <Hint label="关闭"><Button variant="ghost" size="icon" className={ACTION_CLASS} aria-label="关闭" onClick={close}>
            <CloseIcon aria-hidden="true" />
          </Button></Hint>
        </div>
      </div>
      <div ref={stageRef} className="pointer-events-none relative min-h-0 flex-1">
        {stage && (
          <motion.div
            initial={false}
            animate={{ x: -index * step }}
            transition={reduced ? { duration: 0 } : MOTION_SPRING.snappy}
            className="absolute inset-y-0 left-0"
            style={{ width: stage.width }}
          >
            {items.map((entry, i) => Math.abs(i - index) > NEIGHBORS ? null : (
              <div
                key={entry.key}
                data-gallery-slide={i === index ? 'current' : 'neighbor'}
                style={{ left: (stage.width - slot) / 2 + i * step, width: slot, ...(i !== index && !opened.current ? hidden : undefined) }}
                className="pointer-events-auto absolute inset-y-0 flex items-center justify-center"
                onClick={i === index ? undefined : () => go(i)}
              >
                <img
                  ref={i === index ? heroCallback : undefined}
                  src={entry.src}
                  alt={entry.title}
                  draggable={false}
                  onLoad={i === index ? event => open(event.currentTarget) : undefined}
                  style={i === index && !opened.current ? hidden : undefined}
                  className={cn('max-h-full max-w-full rounded-lg object-contain', i !== index && 'cursor-pointer')}
                />
              </div>
            ))}
          </motion.div>
        )}
        <Button variant="ghost" size="icon" aria-label="上一张" disabled={index === 0}
          className={cn(ARROW_CLASS, 'pointer-events-auto left-4')} onClick={() => go(index - 1)}>
          <ChevronLeftIcon aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="icon" aria-label="下一张" disabled={index === items.length - 1}
          className={cn(ARROW_CLASS, 'pointer-events-auto right-4')} onClick={() => go(index + 1)}>
          <ChevronRightIcon aria-hidden="true" />
        </Button>
      </div>
      <div ref={chrome} style={hidden} className="relative z-10 flex flex-col items-center gap-2 px-4 pb-4 pt-3">
        <p className="max-w-full truncate text-xs text-muted-foreground">{item.title}</p>
        <div ref={stripRef} className="no-scrollbar flex max-w-full gap-1.5 overflow-x-auto px-1 py-1">
          {items.map((entry, i) => (
            <Button
              key={entry.key}
              variant="ghost"
              size="icon"
              type="button"
              aria-label={`第 ${i + 1} 张`}
              aria-current={i === index}
              onClick={() => go(i)}
              className={cn(
                'size-10 shrink-0 overflow-hidden rounded-md p-0 opacity-60 transition-opacity hover:opacity-100',
                i === index && 'opacity-100 ring-2 ring-primary',
              )}
            >
              <img src={entry.src} alt="" loading="lazy" draggable={false} className="size-full object-cover" />
            </Button>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}

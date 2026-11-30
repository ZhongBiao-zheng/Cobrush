import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { Button } from '@/components/ui/button';
import { AddIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, DownloadIcon, FitScreenIcon, MinusIcon } from '@/components/ui/icons';
import { Hint } from '@/components/ui/tooltip';
import {
  animate, MOTION_DURATION, MOTION_EASE, MOTION_SPRING, motionAvailable, prefersReducedMotion,
  type AnimationPlaybackControls,
} from '@/lib/motion';
import { cn } from '@/lib/utils';

/**
 * 作品墙的大图浏览（对标参考逐帧实测，见 .scratch/motion-polish/compare-report.md）：
 * - 打开：缩略图从墙上的原位放大到中央（MOTION_SPRING.zoom，95% 约 180ms），邻图随即淡入，背景盖住作品墙；
 * - 浏览：所有图同高横排、间距固定，左右邻图露出；拖拽横扫、点邻图、胶片条或 ← → 翻页；放大后拖拽是平移；
 * - 关闭：顶栏与胶片条先淡出，当前这张缩回墙上的位置，作品墙随之显出（墙上那张不在视口里就原地淡出）。
 * 打开、关闭的起止都按图片的布局框算（不含它自己的 transform），中途打断也落在正确位置。
 * 减弱动态效果时只淡入淡出。portal 到 body：祖先的 backdrop-filter 会给 fixed 后代造 containing block。
 */

export interface GalleryViewerItem {
  key: string;
  src: string;
  /** 说明行：提示词，没有就用文件名。 */
  caption: string;
}

const GAP_PX = 20;
const MAX_WIDTH_RATIO = 0.78;
const RENDER_MARGIN = 0.6;
const SWIPE_DISTANCE_PX = 60;
const SWIPE_VELOCITY = 0.4;
const CLICK_SLOP_PX = 5;
const ZOOM_STEP = 1.25;
const ZOOM_MAX = 4;
const ARROW_CLASS = 'absolute top-1/2 z-10 size-10 -translate-y-1/2 rounded-full bg-scrim text-white hover:border-transparent hover:bg-scrim-strong hover:text-white disabled:opacity-0 [&_svg]:size-5';
const ACTION_CLASS = 'size-9 rounded-full';

type Size = { width: number; height: number };

function neighborSlides(stage: HTMLElement | null): HTMLElement[] {
  return Array.from(stage?.querySelectorAll<HTMLElement>('[data-gallery-slide="neighbor"]') ?? []);
}

/** 当前这张的布局框：图片外两层格子不受图片自身动画影响，只随轨道移动。 */
function layoutBox(image: HTMLImageElement | null): DOMRect | null {
  return image?.parentElement?.parentElement?.getBoundingClientRect() ?? null;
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
  const trackRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const chromeRefs = useRef(new Set<HTMLElement>());
  const heroRef = useRef<HTMLImageElement | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const trackAnimation = useRef<AnimationPlaybackControls | null>(null);
  const trackX = useRef(0);
  const opened = useRef(false);
  const closing = useRef(false);
  const [stage, setStage] = useState<Size | null>(null);
  const [sizes, setSizes] = useState<Record<string, Size>>({});
  const [zoom, setZoom] = useState(1);
  const pan = useRef({ x: 0, y: 0 });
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

  // 附近几张的原始尺寸（作品墙上多半已缓存）：决定每张的宽度与位置。
  useEffect(() => {
    items.slice(Math.max(0, index - 3), index + 4).forEach(entry => {
      if (sizes[entry.key]) return;
      const probe = new Image();
      probe.onload = () => setSizes(current => current[entry.key] ? current : {
        ...current, [entry.key]: { width: probe.naturalWidth, height: probe.naturalHeight },
      });
      probe.src = entry.src;
    });
  }, [index, items, sizes]);

  // 布局：每张按自身比例、同高排开（太宽的按最大宽度收），相邻间距固定。
  const boxes = items.map(entry => {
    if (!stage) return { width: 0, height: 0 };
    const size = sizes[entry.key];
    const ratio = size && size.height ? size.width / size.height : 1;
    const width = Math.min(stage.height * ratio, stage.width * MAX_WIDTH_RATIO);
    return { width, height: width / ratio };
  });
  const lefts: number[] = [];
  boxes.reduce((left, box, i) => { lefts[i] = left; return left + box.width + GAP_PX; }, 0);
  const targetX = stage ? stage.width / 2 - (lefts[index] + boxes[index].width / 2) : 0;

  const moveTrack = useCallback((x: number, glide: boolean) => {
    const track = trackRef.current;
    // 关闭开始后轨道不再动：之后才到的图片尺寸会重排，不能把正在飞回的图一起拖走。
    if (!track || closing.current) return;
    trackX.current = x;
    trackAnimation.current?.stop();
    if (glide && !reduced) {
      trackAnimation.current = animate(track, { x }, MOTION_SPRING.snappy);
      return;
    }
    // 不播动画时当场写进样式：紧接着的打开动画要按排好的位置算起点。
    trackAnimation.current = animate(track, { x }, { duration: 0 });
    track.style.transform = `translateX(${x}px)`;
  }, [reduced]);

  // 轨道对准当前张：只有换张时滑过去；尺寸到达、舞台变化只是重排，当场到位（当前张在屏上不动）。
  const placedIndex = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!stage) return;
    moveTrack(targetX, placedIndex.current !== null && placedIndex.current !== index);
    placedIndex.current = index;
  }, [stage, targetX, index, moveTrack]);

  // 换张时放大复位。
  useEffect(() => {
    setZoom(1);
    pan.current = { x: 0, y: 0 };
  }, [index]);
  useEffect(() => {
    const element = zoomRef.current;
    if (!element) return;
    if (zoom === 1) pan.current = { x: 0, y: 0 };
    animate(element, { scale: zoom, ...pan.current }, reduced ? { duration: 0 } : MOTION_SPRING.snappy);
  }, [zoom, reduced]);

  const chrome = useCallback((element: HTMLElement | null) => {
    if (element) chromeRefs.current.add(element);
  }, []);

  /** 中央这张就绪：从墙上的位置放大到这里，邻图与其余控件淡入。 */
  const open = useCallback((image: HTMLImageElement) => {
    if (opened.current || !animated) return;
    opened.current = true;
    const fadeIn = { duration: MOTION_DURATION.base, ease: MOTION_EASE.out };
    if (backdropRef.current) animate(backdropRef.current, { opacity: [0, 1] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.out });
    chromeRefs.current.forEach(element => animate(element, { opacity: [0, 1] }, { ...fadeIn, delay: 0.06 }));
    neighborSlides(stageRef.current).forEach(element => animate(element, { opacity: [0, 1] }, { duration: 0.13, ease: MOTION_EASE.out, delay: 0.02 }));
    const from = sourceRect(item.key);
    const to = layoutBox(image);
    if (!from || !to || reduced || !to.width || !to.height) {
      animate(image, { opacity: [0, 1] }, fadeIn);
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

  // 当前这张就绪（缓存命中时挂载即就绪）：先记下真实尺寸，等布局按它排好再放大，进场途中不再变形。
  const [heroReady, setHeroReady] = useState(false);
  const markReady = useCallback((image: HTMLImageElement) => {
    const key = image.dataset.galleryKey;
    if (!key || !image.naturalWidth) return;
    setSizes(current => current[key] ? current : { ...current, [key]: { width: image.naturalWidth, height: image.naturalHeight } });
    setHeroReady(true);
  }, []);
  const heroCallback = useCallback((image: HTMLImageElement | null) => {
    heroRef.current = image;
    if (image?.complete) markReady(image);
  }, [markReady]);
  useLayoutEffect(() => {
    if (heroReady && stage && sizes[item.key] && heroRef.current && !opened.current) open(heroRef.current);
  }, [heroReady, stage, sizes, item.key, open]);

  const close = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    const image = heroRef.current;
    if (!animated || !image) {
      onClose();
      return;
    }
    // 轨道停在原地、放大复位，再按布局框算落点：打开或翻页中途关闭也落在墙上的正确位置。
    trackAnimation.current?.stop();
    if (zoomRef.current) animate(zoomRef.current, { scale: 1, x: 0, y: 0 }, { duration: 0 });
    const fade = { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle };
    chromeRefs.current.forEach(element => animate(element, { opacity: 0 }, fade));
    neighborSlides(stageRef.current).forEach(element => animate(element, { opacity: 0 }, fade));
    if (backdropRef.current) animate(backdropRef.current, { opacity: 0 }, { duration: 0.25, ease: MOTION_EASE.subtle });
    const to = sourceRect(item.key);
    const layout = layoutBox(image);
    const visible = to && to.bottom > 0 && to.top < window.innerHeight && to.width > 0;
    if (!visible || reduced || !layout?.width) {
      void animate(image, { opacity: 0 }, fade).then(onClose);
      return;
    }
    image.style.transformOrigin = '0 0';
    void animate(image, {
      x: to.left - layout.left,
      y: to.top - layout.top,
      scaleX: to.width / layout.width,
      scaleY: to.height / layout.height,
    }, MOTION_SPRING.zoom).then(onClose);
  }, [animated, item.key, onClose, reduced, sourceRect]);

  const go = useCallback((next: number) => {
    if (closing.current || next < 0 || next >= items.length) return;
    onIndexChange(next);
  }, [items.length, onIndexChange]);

  const zoomBy = useCallback((factor: number | null) => {
    setZoom(current => factor === null ? 1 : Math.min(ZOOM_MAX, Math.max(1, current * factor)));
  }, []);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      else if (event.key === 'ArrowLeft') { event.preventDefault(); go(index - 1); }
      else if (event.key === 'ArrowRight') { event.preventDefault(); go(index + 1); }
      else if (event.key === '+' || event.key === '=') { event.preventDefault(); zoomBy(ZOOM_STEP); }
      else if (event.key === '-') { event.preventDefault(); zoomBy(1 / ZOOM_STEP); }
      else if (event.key === '0') { event.preventDefault(); zoomBy(null); }
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, [close, go, index, zoomBy]);

  // 拖拽：未放大时横扫翻页（到头有阻尼），放大后平移；位移很小算点击（点邻图翻到那张）。
  const drag = useRef<{ x: number; y: number; t: number; startTrack: number; startPan: { x: number; y: number }; moved: boolean } | null>(null);
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || closing.current || (event.target as Element).closest('button')) return;
    trackAnimation.current?.stop();
    drag.current = { x: event.clientX, y: event.clientY, t: performance.now(), startTrack: trackX.current, startPan: { ...pan.current }, moved: false };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state) return;
    const dx = event.clientX - state.x;
    const dy = event.clientY - state.y;
    if (Math.hypot(dx, dy) > CLICK_SLOP_PX) state.moved = true;
    if (!state.moved) return;
    if (zoom > 1 && zoomRef.current) {
      pan.current = { x: state.startPan.x + dx, y: state.startPan.y + dy };
      animate(zoomRef.current, pan.current, { duration: 0 });
      return;
    }
    const atEdge = (dx > 0 && index === 0) || (dx < 0 && index === items.length - 1);
    moveTrack(state.startTrack + (atEdge ? dx / 3 : dx), false);
  };
  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    drag.current = null;
    if (!state) return;
    const dx = event.clientX - state.x;
    if (!state.moved) {
      const slide = (event.target as Element).closest<HTMLElement>('[data-gallery-index]');
      // 点空白处关闭（与点背景一致）；点邻图翻到那张。
      if (!slide || !(event.target as Element).closest('img')) close();
      else if (Number(slide.dataset.galleryIndex) !== index) go(Number(slide.dataset.galleryIndex));
      return;
    }
    if (zoom > 1) return;
    const velocity = dx / Math.max(1, performance.now() - state.t);
    const next = dx < -SWIPE_DISTANCE_PX || velocity < -SWIPE_VELOCITY ? index + 1
      : dx > SWIPE_DISTANCE_PX || velocity > SWIPE_VELOCITY ? index - 1 : index;
    if (next !== index && next >= 0 && next < items.length) go(next);
    else moveTrack(targetX, true);
  };

  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const current = stripRef.current?.querySelector<HTMLElement>('[aria-current="true"]');
    current?.scrollIntoView?.({ inline: 'center', block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
  }, [index, reduced]);

  const hidden = animated ? { opacity: 0 } : undefined;
  const visibleRange = stage ? { min: -stage.width * RENDER_MARGIN, max: stage.width * (1 + RENDER_MARGIN) } : null;

  return createPortal(
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="作品大图" tabIndex={-1}
      className="fixed inset-0 z-50 flex flex-col outline-none">
      <div ref={backdropRef} style={hidden} className="absolute inset-0 bg-background" onClick={close} />
      <div ref={chrome} style={hidden} className="relative z-10 flex items-center justify-between gap-3 px-4 py-3">
        <span className="text-xs tabular-nums text-muted-foreground">{index + 1} / {items.length}</span>
        <div className="flex items-center gap-2">
          {actions}
          <Hint label="适应"><Button variant="ghost" size="icon" className={ACTION_CLASS} aria-label="适应" disabled={zoom === 1} onClick={() => zoomBy(null)}>
            <FitScreenIcon aria-hidden="true" />
          </Button></Hint>
          <Hint label="缩小"><Button variant="ghost" size="icon" className={ACTION_CLASS} aria-label="缩小" disabled={zoom === 1} onClick={() => zoomBy(1 / ZOOM_STEP)}>
            <MinusIcon aria-hidden="true" />
          </Button></Hint>
          <Hint label="放大"><Button variant="ghost" size="icon" className={ACTION_CLASS} aria-label="放大" disabled={zoom >= ZOOM_MAX} onClick={() => zoomBy(ZOOM_STEP)}>
            <AddIcon aria-hidden="true" />
          </Button></Hint>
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
      <div
        ref={stageRef}
        className={cn('relative min-h-0 flex-1 touch-none select-none', zoom > 1 ? 'cursor-move' : 'cursor-grab active:cursor-grabbing')}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        {stage && (
          <div ref={trackRef} className="absolute inset-y-0 left-0">
            {items.map((entry, i) => {
              const left = lefts[i];
              const box = boxes[i];
              const screenLeft = left + targetX;
              const near = Math.abs(i - index) <= 1;
              if (!near && visibleRange && (screenLeft + box.width < visibleRange.min || screenLeft > visibleRange.max)) return null;
              const current = i === index;
              return (
                <div
                  key={entry.key}
                  data-gallery-slide={current ? 'current' : 'neighbor'}
                  data-gallery-index={i}
                  style={{ left, width: box.width, ...(!current && !opened.current ? hidden : undefined) }}
                  className="absolute inset-y-0 flex items-center"
                >
                  <div style={{ width: box.width, height: box.height }} className="relative">
                    <div ref={current ? zoomRef : undefined} className="size-full">
                      <img
                        ref={current ? heroCallback : undefined}
                        src={entry.src}
                        alt={entry.caption}
                        draggable={false}
                        data-gallery-key={entry.key}
                        onLoad={current ? event => markReady(event.currentTarget) : undefined}
                        style={current && !opened.current ? hidden : undefined}
                        className="size-full rounded-md object-contain"
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <Button variant="ghost" size="icon" aria-label="上一张" disabled={index === 0}
          className={cn(ARROW_CLASS, 'left-4')} onClick={() => go(index - 1)}>
          <ChevronLeftIcon aria-hidden="true" />
        </Button>
        <Button variant="ghost" size="icon" aria-label="下一张" disabled={index === items.length - 1}
          className={cn(ARROW_CLASS, 'right-4')} onClick={() => go(index + 1)}>
          <ChevronRightIcon aria-hidden="true" />
        </Button>
      </div>
      <div ref={chrome} style={hidden} className="relative z-10 flex flex-col items-center gap-2.5 px-4 pb-4 pt-3">
        <p className="max-w-2xl truncate text-xs text-muted-foreground">{item.caption}</p>
        <div ref={stripRef} className="no-scrollbar flex max-w-full gap-2 overflow-x-auto px-1 py-1">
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
                'size-14 shrink-0 overflow-hidden rounded-md p-0 opacity-60 transition-opacity hover:opacity-100',
                i === index && 'opacity-100 ring-2 ring-foreground',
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

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

import { ModelBrandIcon } from '@/components/ModelBrandIcon';
import { Button } from '@/components/ui/button';
import { ChevronLeftIcon, ChevronRightIcon } from '@/components/ui/icons';
import type { Announcement } from '@/lib/announcements';
import { modelBrand } from '@/lib/modelCatalog';
import { animate, MOTION_DURATION, MOTION_EASE, MOTION_SPRING, motionAvailable, prefersReducedMotion, type AnimationPlaybackControls } from '@/lib/motion';

/** 触控板横滑累计到这么远翻一页；一次横滑（含惯性）只翻一页，停 200ms 才算下一次。 */
const SWIPE_DISTANCE_PX = 60;
const WHEEL_IDLE_MS = 200;
/** 手指横向拖过这么远（或甩得够快，px/ms）才翻页，不够就弹回。 */
const DRAG_DISTANCE_PX = 48;
const DRAG_VELOCITY = 0.4;
/** 手指移动超过这么远才判定横拖还是竖滚。 */
const DRAG_AXIS_SLOP_PX = 6;

/** 封面和标题也能点开详情（鼠标顺手）；键盘与读屏走底行的「查看详情」。手指横拖时指针被视口捕获，松手的 click 落在视口上，不会误开。 */
function Slide({ announcement, current, onOpen }: { announcement: Announcement; current: boolean; onOpen: () => void }) {
  const [imageFailed, setImageFailed] = useState(false);
  return (
    <article
      aria-roledescription="slide"
      aria-hidden={!current}
      className="flex w-full shrink-0 flex-col"
      data-testid="changelog-announcement"
    >
      {/* 图挂不了（外链被墙）时留同尺寸占位、居中放模型品牌图标：各页一样高，翻页时下面的版本列表不跳 */}
      <div className="media-edge flex aspect-video w-full cursor-pointer items-center justify-center overflow-hidden rounded-md bg-secondary text-muted-foreground" onClick={onOpen}>
        {imageFailed ? <ModelBrandIcon brand={modelBrand(announcement.models[0]?.ids[0] ?? '')} size="xl" /> : (
          <img
            src={announcement.imageUrl}
            alt=""
            draggable={false}
            className="size-full select-none object-cover"
            onError={() => setImageFailed(true)}
          />
        )}
      </div>
      <time className="mt-3 text-xs text-muted-foreground" dateTime={announcement.date}>
        {announcement.date}
      </time>
      <h3 className="mt-1 cursor-pointer truncate font-display text-base text-foreground hover:underline" onClick={onOpen}>{announcement.title}</h3>
      {/* 固定两行高，理由同上 */}
      <p className="mt-1 line-clamp-2 min-h-[2lh] text-sm text-muted-foreground">{announcement.summary}</p>
    </article>
  );
}

/** 更新日志顶部的模型公告：一次一条，箭头、触控板横滑、手指拖动、← →（焦点在这一区时）切换。
 *  轨道整体平移（snappy 弹簧，中途再翻带速度接上）；减弱动态效果时直接到位、内容 150ms 淡入。 */
export function ChangelogAnnouncements({
  announcements,
  onOpen,
}: {
  announcements: readonly Announcement[];
  onOpen: (announcement: Announcement) => void;
}) {
  const [index, setIndex] = useState(0);
  const viewportRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const animation = useRef<AnimationPlaybackControls | null>(null);
  const shownIndex = useRef(0);
  const drag = useRef<{ id: number; startX: number; startY: number; startTime: number; offset: number; axis: 'x' | 'y' | null } | null>(null);
  const wheel = useRef({ dx: 0, locked: false, timer: 0 });
  const count = announcements.length;
  const current = Math.max(0, Math.min(index, count - 1));

  const go = (next: number) => setIndex(Math.max(0, Math.min(count - 1, next)));
  const goRef = useRef(go);
  goRef.current = go;
  const currentRef = useRef(current);
  currentRef.current = current;

  /** 把轨道放到第 current 页；velocity 是拖动松手时的速度（px/s），弹回时接上。 */
  const settle = (velocity?: number) => {
    const track = trackRef.current;
    const viewport = viewportRef.current;
    if (!track || !viewport) return;
    const x = -current * viewport.clientWidth;
    const paged = shownIndex.current !== current;
    shownIndex.current = current;
    if (!motionAvailable()) {
      track.style.transform = `translateX(${x}px)`;
      return;
    }
    if (prefersReducedMotion()) {
      animation.current?.stop();
      animation.current = animate(track, { x }, { duration: 0 });
      if (paged) animate(track, { opacity: [0, 1] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle });
      return;
    }
    animation.current = animate(track, { x }, velocity === undefined ? MOTION_SPRING.snappy : { ...MOTION_SPRING.snappy, velocity });
  };

  useLayoutEffect(() => {
    settle();
    // settle 每次渲染都是新函数，只在页码变化时跑
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  // 面板宽度变化（窄窗口下 max-w 生效）时直接对齐，不播动画。
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const track = trackRef.current;
      if (!track || drag.current) return;
      animation.current?.stop();
      track.style.transform = `translateX(${-currentRef.current * viewport.clientWidth}px)`;
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  // 触控板横滑。竖向为主的滚动照常交给版本列表。
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const state = wheel.current;
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
      event.preventDefault();
      window.clearTimeout(state.timer);
      state.timer = window.setTimeout(() => { state.dx = 0; state.locked = false; }, WHEEL_IDLE_MS);
      if (state.locked) return;
      state.dx += event.deltaX * (event.deltaMode === 1 ? 16 : 1);
      if (Math.abs(state.dx) < SWIPE_DISTANCE_PX) return;
      state.locked = true;
      goRef.current(currentRef.current + Math.sign(state.dx));
    };
    viewport.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      viewport.removeEventListener('wheel', onWheel);
      window.clearTimeout(state.timer);
    };
  }, []);

  useEffect(() => () => animation.current?.stop(), []);

  // 手指 / 笔拖动跟手；鼠标用箭头，免得和选中文字打架。
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' || count < 2) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    animation.current?.stop();
    drag.current = { id: event.pointerId, startX: event.clientX, startY: event.clientY, startTime: event.timeStamp, offset: -current * viewport.clientWidth, axis: null };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    const track = trackRef.current;
    if (!state || state.id !== event.pointerId || !track) return;
    const dx = event.clientX - state.startX;
    if (state.axis === null) {
      const dy = event.clientY - state.startY;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < DRAG_AXIS_SLOP_PX) return;
      state.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
      if (state.axis === 'x') event.currentTarget.setPointerCapture(event.pointerId);
    }
    if (state.axis !== 'x') return;
    // 到头的一侧只跟三分之一，提示没有下一条
    const atEdge = (dx > 0 && current === 0) || (dx < 0 && current === count - 1);
    track.style.transform = `translateX(${state.offset + (atEdge ? dx / 3 : dx)}px)`;
  };
  const onPointerEnd = (event: PointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    if (!state || state.id !== event.pointerId) return;
    drag.current = null;
    if (state.axis !== 'x') return;
    const dx = event.clientX - state.startX;
    const velocity = dx / Math.max(1, event.timeStamp - state.startTime);
    const step = Math.abs(dx) > DRAG_DISTANCE_PX || Math.abs(velocity) > DRAG_VELOCITY ? -Math.sign(dx) : 0;
    const next = Math.max(0, Math.min(count - 1, current + step));
    if (next === current) settle(velocity * 1000);
    else setIndex(next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    go(current + (event.key === 'ArrowRight' ? 1 : -1));
  };

  const shown = announcements[current];
  if (!shown) return null;

  return (
    <section
      aria-roledescription="carousel"
      aria-label="模型公告"
      className="flex flex-col"
      data-testid="changelog-announcements"
      onKeyDown={onKeyDown}
    >
      <div
        ref={viewportRef}
        className="touch-pan-y overflow-hidden overscroll-x-contain"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
      >
        <div ref={trackRef} className="flex items-start">
          {announcements.map((item, position) => (
            <Slide key={item.id} announcement={item} current={position === current} onOpen={() => onOpen(item)} />
          ))}
        </div>
      </div>
      <div className="mt-2 flex h-8 items-center justify-between gap-3">
        {count > 1 ? (
          // 到头的一侧用 aria-disabled 而不是 disabled：原生 disabled 会把焦点丢回 body，连按方向键就断了
          <div className="-ml-2 flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
            <Button variant="ghost" size="icon" className="size-8 aria-disabled:pointer-events-none aria-disabled:opacity-40"
              aria-label="上一条公告" aria-disabled={current === 0 || undefined} onClick={() => go(current - 1)}>
              <ChevronLeftIcon aria-hidden="true" />
            </Button>
            <span aria-live="polite">{current + 1} / {count}</span>
            <Button variant="ghost" size="icon" className="size-8 aria-disabled:pointer-events-none aria-disabled:opacity-40"
              aria-label="下一条公告" aria-disabled={current === count - 1 || undefined} onClick={() => go(current + 1)}>
              <ChevronRightIcon aria-hidden="true" />
            </Button>
          </div>
        ) : <span />}
        <Button
          variant="bare"
          type="button"
          onClick={() => onOpen(shown)}
          className="rounded-sm text-xs text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          查看详情
        </Button>
      </div>
    </section>
  );
}

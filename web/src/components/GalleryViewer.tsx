import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';

import { Button } from '@/components/ui/button';
import { ChevronLeftIcon, ChevronRightIcon } from '@/components/ui/icons';
import { wheelGestureZooms } from '@/lib/canvasTrackpad';
import {
  animate, MOTION_DURATION, MOTION_EASE, MOTION_SPRING, MOTION_STAGGER, motionAvailable, prefersReducedMotion,
  SKELETON_DELAY_MS, type AnimationPlaybackControls,
} from '@/lib/motion';
import { cn } from '@/lib/utils';
import { clamp, pushSample, readTransform, releaseVelocity, rubberBand, rubberClamp, zoomAround, type ZoomView } from './galleryViewerGestures';
import { GalleryViewerSlide } from './galleryViewerSlide';
import { GalleryViewerTopBar, type GalleryViewerAction } from './galleryViewerTopBar';
import { trapTabFocus } from './lightboxFocusTrap';
import { LIGHTBOX_ZOOM_STEP } from './useLightboxZoom';

/**
 * 作品墙的大图浏览：
 * - 打开：背景与控件挂载即淡入（不等图片）；当前这张就绪后从墙上的原位放大到中央（MOTION_SPRING.snappy），邻图随即淡入。
 *   图片慢就在中央延迟显示「加载中…」，失败显示失败占位，任何时候都能关。
 * - 浏览：所有图同高横排、间距固定，左右邻图露出；拖拽横扫、触控板双指横滑、点邻图、胶片条、← → / Home / End 翻页。
 *   滚轮 / 捏合朝指针缩放，双击在适应 ↔ 2× 之间切换；放大后拖拽是平移，越界有阻尼、松手弹回边界。未放大时下拉跟手关闭。
 * - 关闭：控件与邻图 fast 淡出，当前这张从此刻的样子（含放大）缩回墙上的位置；放大后超出视口、或墙上那张不在视口里，就原地淡出。
 * 起止都按布局框现取（不含元素自己正在播的 transform）；新动画直接接管同一组值，不先 stop，带速度接上。
 * 减弱动态效果时只淡入淡出（≤150ms）。portal 到 body：祖先的 backdrop-filter 会给 fixed 后代造 containing block。
 */

export type { GalleryViewerAction };

export interface GalleryViewerItem {
  key: string;
  src: string;
  /** 说明行（提示词）；没有就留空。 */
  caption: string;
}

const GAP_PX = 20;
const MAX_WIDTH_RATIO = 0.78;
const NARROW_MAX_WIDTH_RATIO = 0.92;
const NARROW_PX = 640;
const RENDER_MARGIN = 0.6;
const SWIPE_DISTANCE_PX = 60;
/** px/ms */
const SWIPE_VELOCITY = 0.4;
const CLICK_SLOP_PX = 5;
const TOUCH_CLICK_SLOP_PX = 10;
const ZOOM_STEP = 1.25;
const ZOOM_MAX = 4;
const DOUBLE_CLICK_ZOOM = 2;
const DISMISS_DISTANCE_PX = 100;
/** px/ms */
const DISMISS_VELOCITY = 0.5;
const DISMISS_MIN_SCALE = 0.85;
/** 触控板一次横滑（含惯性）结束的判据：这么久没有新的 wheel 事件。 */
const WHEEL_IDLE_MS = 200;
const ZOOM_EPSILON = 1e-3;
const ARROW_CLASS = 'pointer-events-auto absolute top-1/2 size-10 -translate-y-1/2 rounded-full transition-[color,background-color,border-color,opacity,scale] duration-150 disabled:pointer-events-none disabled:opacity-0 [&_svg]:size-5';
const HIDDEN_STYLE = { opacity: 0 } as const;
const FAST_FADE = { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } as const;

type Size = { width: number; height: number };
type Point = { x: number; y: number };
type View = ZoomView;
type DragState = {
  id: number;
  touch: boolean;
  x: number;
  y: number;
  startTrack: number;
  /** 按下时的横坐标：翻页与否按整段手势的位移判断；接管时重设的 x 只用来算轨道位置。 */
  originX: number;
  startView: View;
  samples: { t: number; x: number; y: number }[];
  axis: null | 'x' | 'down' | 'pan' | 'none';
  /** 按下时命中的那张图（按身份）；按在空白处为 null。按下就捕获了指针，松手时的 target 只会是舞台，命中只能在这里记。 */
  hitKey: string | null;
};
type PinchState = { distance: number; mid: Point; view: View; center: Point };

/** 当前这张的布局框：媒体外两层（缩放层、尺寸格）不受媒体自身动画影响，只随轨道移动。 */
function layoutBox(media: HTMLElement | null): DOMRect | null {
  return media?.parentElement?.parentElement?.getBoundingClientRect() ?? null;
}

function onScreen(rect: DOMRect) {
  return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0
    && rect.top < window.innerHeight && rect.left < window.innerWidth;
}

function insideViewport(rect: DOMRect) {
  return rect.left >= -1 && rect.top >= -1 && rect.right <= window.innerWidth + 1 && rect.bottom <= window.innerHeight + 1;
}

function seedSizes(items: GalleryViewerItem[], sourceImage: (key: string) => HTMLImageElement | null) {
  const seeded: Record<string, Size> = {};
  for (const entry of items) {
    const image = sourceImage(entry.key);
    if (image?.naturalWidth) seeded[entry.key] = { width: image.naturalWidth, height: image.naturalHeight };
  }
  return seeded;
}

export function GalleryViewer({ items, index, onIndexChange, onClose, sourceImage, actions, downloadName }: {
  items: GalleryViewerItem[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  /** 某张图在作品墙上的 <img>（打开时从它的位置放大、关闭时缩回去，并借它已载入的原始尺寸排版）；不在页面上返回 null。 */
  sourceImage: (key: string) => HTMLImageElement | null;
  actions?: GalleryViewerAction[];
  downloadName?: string;
}) {
  const item = items[index];
  const animated = motionAvailable();
  const reduced = prefersReducedMotion();
  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const topBarRef = useRef<HTMLDivElement>(null);
  const bottomBarRef = useRef<HTMLDivElement>(null);
  const arrowsRef = useRef<HTMLDivElement>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const slideEls = useRef(new Map<string, HTMLDivElement>());
  const slideRefs = useRef(new Map<string, (element: HTMLDivElement | null) => void>());
  const imageRefs = useRef(new Map<string, (element: HTMLImageElement | null) => void>());
  const trackAnimation = useRef<AnimationPlaybackControls | null>(null);
  const trackGliding = useRef(false);
  const trackX = useRef(0);
  const releaseSpeed = useRef<number | undefined>();
  const heroAnimation = useRef<AnimationPlaybackControls | null>(null);
  const zoomAnimation = useRef<AnimationPlaybackControls | null>(null);
  const opened = useRef(false);
  const closing = useRef(false);
  const mounted = useRef(true);
  const pendingRemoval = useRef<(() => void) | null>(null);
  const view = useRef<View>({ scale: 1, x: 0, y: 0 });
  const drag = useRef<DragState | null>(null);
  /** 上一下轻点落在哪张图上（只记当前这张）。 */
  const tappedKey = useRef<string | null>(null);
  const touches = useRef(new Map<number, Point>());
  const pinch = useRef<PinchState | null>(null);
  const wheelSwipe = useRef({ dx: 0, locked: false, timer: 0 });
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [stage, setStage] = useState<Size | null>(null);
  const [sizes, setSizes] = useState(() => seedSizes(items, sourceImage));
  const [loaded, setLoaded] = useState<Record<string, true>>({});
  const [failed, setFailed] = useState<Record<string, true>>({});
  const [revealed, setRevealed] = useState(!animated);
  const [slow, setSlow] = useState(false);
  const [zoomState, setZoomState] = useState<'fit' | 'zoomed' | 'max'>('fit');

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

  // 背景与控件挂载即淡入，不等图片：图慢或坏了也看得见、关得掉，不会只剩一层透明的东西盖着页面。
  useLayoutEffect(() => {
    if (!animated) return;
    const fadeIn = { duration: reduced ? MOTION_DURATION.fast : MOTION_DURATION.base, ease: MOTION_EASE.subtle };
    if (backdropRef.current) animate(backdropRef.current, { opacity: 1 }, fadeIn);
    for (const element of [topBarRef.current, bottomBarRef.current, arrowsRef.current]) {
      if (element) animate(element, { opacity: 1 }, { ...fadeIn, delay: reduced ? 0 : MOTION_STAGGER });
    }
  }, [animated, reduced]);

  useEffect(() => {
    mounted.current = true;
    const swipe = wheelSwipe.current;
    return () => {
      mounted.current = false;
      heroAnimation.current?.stop();
      trackAnimation.current?.stop();
      zoomAnimation.current?.stop();
      window.clearTimeout(swipe.timer);
      const removal = pendingRemoval.current;
      pendingRemoval.current = null;
      removal?.();
    };
  }, []);

  const noteImage = (key: string, image: HTMLImageElement | null | undefined) => {
    if (!image) return;
    if (image.naturalWidth > 0) {
      const size = { width: image.naturalWidth, height: image.naturalHeight };
      setSizes(current => current[key]?.width === size.width && current[key]?.height === size.height ? current : { ...current, [key]: size });
      setLoaded(current => current[key] ? current : { ...current, [key]: true });
    } else setFailed(current => current[key] ? current : { ...current, [key]: true });
  };

  // 附近几张的原始尺寸：决定每张的宽度与位置（作品墙上已载入的在打开时就排对了）。
  useEffect(() => {
    const probes = items.slice(Math.max(0, index - 3), index + 4)
      .filter(entry => !sizes[entry.key] && !failed[entry.key])
      .map(entry => {
        const probe = new Image();
        probe.onload = () => {
          if (!probe.naturalWidth) return;
          setSizes(current => current[entry.key] ? current : { ...current, [entry.key]: { width: probe.naturalWidth, height: probe.naturalHeight } });
        };
        probe.onerror = () => setFailed(current => current[entry.key] ? current : { ...current, [entry.key]: true });
        probe.src = entry.src;
        return probe;
      });
    return () => probes.forEach(probe => { probe.onload = null; probe.onerror = null; });
  }, [index, items, sizes, failed]);

  // 布局：每张按自身比例、同高排开（太宽的按最大宽度收），相邻间距固定。窄屏放宽最大宽度。
  const narrow = !stage || stage.width < NARROW_PX;
  const widthRatio = narrow ? NARROW_MAX_WIDTH_RATIO : MAX_WIDTH_RATIO;
  const boxes = items.map(entry => {
    if (!stage) return { width: 0, height: 0 };
    const size = sizes[entry.key];
    const ratio = size && size.height ? size.width / size.height : 1;
    const width = Math.min(stage.height * ratio, stage.width * widthRatio);
    return { width, height: width / ratio };
  });
  const lefts: number[] = [];
  boxes.reduce((left, box, i) => { lefts[i] = left; return left + box.width + GAP_PX; }, 0);
  const targetX = stage ? stage.width / 2 - (lefts[index] + boxes[index].width / 2) : 0;

  const slideOf = (key: string) => slideEls.current.get(key) ?? null;
  const mediaOf = (key: string) => slideOf(key)?.querySelector<HTMLElement>('[data-gallery-media]') ?? null;
  const zoomOf = (key: string) => slideOf(key)?.querySelector<HTMLElement>('[data-gallery-zoom]') ?? null;
  const chromeEls = () => [backdropRef.current, topBarRef.current, bottomBarRef.current, arrowsRef.current]
    .filter((element): element is HTMLDivElement => element !== null);
  const neighbourEls = (key: string) => Array.from(slideEls.current).filter(([slideKey]) => slideKey !== key).map(([, element]) => element);

  const slideRef = (key: string) => {
    let callback = slideRefs.current.get(key);
    if (!callback) {
      callback = element => {
        if (!element) { slideEls.current.delete(key); return; }
        slideEls.current.set(key, element);
        // 打开前挂上的都先藏着：当前这张等就绪后放大，邻图随它淡入；之后才进入范围的直接显示（图片自己解码后淡入）。
        if (animated && !opened.current) element.style.opacity = '0';
      };
      slideRefs.current.set(key, callback);
    }
    return callback;
  };
  const imageRef = (key: string) => {
    let callback = imageRefs.current.get(key);
    if (!callback) {
      // 缓存命中时挂载即就绪：当场记下，不多等一帧。
      callback = element => { if (element?.complete && element.naturalWidth > 0) noteImage(key, element); };
      imageRefs.current.set(key, callback);
    }
    return callback;
  };

  const flushRemoval = () => {
    const removal = pendingRemoval.current;
    pendingRemoval.current = null;
    removal?.();
  };
  /** 待移除的那张等轨道停稳、手也松开才真正拿掉：轨道结束与手势结束都来问一次，谁后到谁执行。 */
  const settleRemoval = () => {
    if (!drag.current && !pinch.current && !trackGliding.current) flushRemoval();
  };

  const moveTrack = (x: number, glide: boolean, velocity?: number) => {
    const track = trackRef.current;
    // 关闭开始后轨道不再动：之后才到的图片尺寸会重排，不能把正在飞回的图一起拖走。
    if (!track || closing.current) return;
    trackX.current = x;
    if (glide && animated && !reduced) {
      // 不先 stop：新动画接管 x，沿用正在跑的速度。
      const controls = animate(track, { x }, velocity === undefined ? MOTION_SPRING.snappy : { ...MOTION_SPRING.snappy, velocity });
      trackAnimation.current = controls;
      trackGliding.current = true;
      void controls.finished.then(() => {
        if (trackAnimation.current !== controls) return;
        trackGliding.current = false;
        settleRemoval();
      });
      return;
    }
    // 不播动画时当场写进样式：紧接着的打开动画要按排好的位置算起点。
    trackAnimation.current = animate(track, { x }, { duration: 0 });
    trackGliding.current = false;
    track.style.transform = `translateX(${x}px)`;
    settleRemoval();
  };

  const settleMedia = (media: HTMLElement, controls: AnimationPlaybackControls) => {
    void controls.finished.then(() => {
      if (heroAnimation.current !== controls) return;
      heroAnimation.current = null;
      media.style.removeProperty('transform');
      media.style.removeProperty('transform-origin');
    });
  };

  /** 当前这张就绪（或失败）：从墙上的位置放大到这里，邻图淡入。 */
  const open = () => {
    if (opened.current || closing.current) return;
    opened.current = true;
    setRevealed(true);
    if (!animated) return;
    const key = item.key;
    for (const element of neighbourEls(key)) animate(element, { opacity: 1 }, FAST_FADE);
    const slide = slideOf(key);
    const media = mediaOf(key);
    if (!slide || !media) return;
    const from = sourceImage(key)?.getBoundingClientRect();
    const to = layoutBox(media);
    if (reduced || !from || !onScreen(from) || !to?.width || !to.height) {
      animate(slide, { opacity: 1 }, { duration: reduced ? MOTION_DURATION.fast : MOTION_DURATION.base, ease: MOTION_EASE.subtle });
      return;
    }
    const start = { x: from.left - to.left, y: from.top - to.top, scaleX: from.width / to.width, scaleY: from.height / to.height };
    // 先把起点写进样式再显示：动画下一帧才开始跑，这一帧不能先在中央闪一下。
    media.style.transformOrigin = '0 0';
    media.style.transform = `translate(${start.x}px, ${start.y}px) scale(${start.scaleX}, ${start.scaleY})`;
    slide.style.opacity = '1';
    const controls = animate(media, {
      x: [start.x, 0], y: [start.y, 0], scaleX: [start.scaleX, 1], scaleY: [start.scaleY, 1],
    }, MOTION_SPRING.snappy);
    heroAnimation.current = controls;
    settleMedia(media, controls);
  };

  const finishClose = () => {
    if (mounted.current) onCloseRef.current();
    flushRemoval();
  };

  const close = ({ inPlace = false }: { inPlace?: boolean } = {}) => {
    if (closing.current) return;
    closing.current = true;
    drag.current = null;
    pinch.current = null;
    // 遮罩淡出后图片还在飞回：这段时间照样拦着页面的点击，直到卸载。放开的话，趁飞回点了另一张，
    // 这次关闭的回调落地时会把刚打开的那张一起清掉。
    if (!animated) { finishClose(); return; }
    // 轨道停在原地，按布局框算落点：打开或翻页中途关闭也落在墙上的正确位置。
    trackAnimation.current?.stop();
    // 淡出中的顶栏、箭头、胶片条不再响应（链接与下载点不中）；全屏层本身照样拦着页面。
    for (const element of chromeEls()) element.inert = true;
    for (const element of [...chromeEls(), ...neighbourEls(item.key)]) animate(element, { opacity: 0 }, FAST_FADE);
    const slide = slideOf(item.key);
    const media = mediaOf(item.key);
    const layout = layoutBox(media);
    const target = inPlace || !opened.current ? null : sourceImage(item.key)?.getBoundingClientRect();
    const visual = media?.getBoundingClientRect();
    const clipped = view.current.scale > 1 + ZOOM_EPSILON && visual !== undefined && !insideViewport(visual);
    if (reduced || !slide || !media || !layout?.width || !layout.height || !target || !onScreen(target) || clipped) {
      if (!slide) { finishClose(); return; }
      void animate(slide, { opacity: 0 }, FAST_FADE).finished.then(finishClose);
      return;
    }
    // 放大着关闭：缩放层与图片一起各自收回，从此刻的样子连续缩回墙上，不先跳回适应大小。
    const zoom = zoomOf(item.key);
    if (zoom) zoomAnimation.current = animate(zoom, { scale: 1, x: 0, y: 0 }, MOTION_SPRING.snappy);
    media.style.transformOrigin = '0 0';
    const controls = animate(media, {
      x: target.left - layout.left,
      y: target.top - layout.top,
      scaleX: target.width / layout.width,
      scaleY: target.height / layout.height,
    }, MOTION_SPRING.snappy);
    heroAnimation.current = controls;
    void controls.finished.then(finishClose);
  };

  const go = (next: number) => {
    if (closing.current || next < 0 || next >= items.length || next === index) return;
    onIndexChange(next);
  };

  /** 把当前这张拿掉：有邻图先翻过去（它原地淡出），轨道停稳再真正移除；没有邻图就原地淡出关闭。 */
  const removeCurrent = (run?: () => void) => {
    if (!run || closing.current || pendingRemoval.current) return;
    pendingRemoval.current = run;
    const neighbour = index + 1 < items.length ? index + 1 : index - 1;
    if (neighbour < 0) { close({ inPlace: true }); return; }
    const slide = slideOf(item.key);
    if (slide && animated) animate(slide, { opacity: 0 }, FAST_FADE);
    go(neighbour);
  };

  // ---- 缩放与平移（作用在当前这张的缩放层上，以布局框中心为原点）----
  const zoomLimits = (scale: number) => {
    const box = layoutBox(mediaOf(item.key));
    const bounds = stageRef.current?.getBoundingClientRect();
    if (!box || !bounds) return { x: 0, y: 0 };
    return { x: Math.max(0, (box.width * scale - bounds.width) / 2), y: Math.max(0, (box.height * scale - bounds.height) / 2) };
  };
  const applyView = (smooth: boolean) => {
    const element = zoomOf(item.key);
    if (!element) return;
    const { scale, x, y } = view.current;
    zoomAnimation.current = animate(element, { scale, x, y }, smooth && animated && !reduced ? MOTION_SPRING.snappy : { duration: 0 });
    setZoomState(scale >= ZOOM_MAX - ZOOM_EPSILON ? 'max' : scale > 1 + ZOOM_EPSILON ? 'zoomed' : 'fit');
  };
  /** 弹簧还在跑时从画面此刻的位置接上，不先跳到上一个目标。 */
  const syncView = () => {
    if (!animated) return;
    const visual = readTransform(zoomOf(item.key));
    if (visual) view.current = visual;
  };
  const zoomTo = (scale: number, point?: Point, smooth = true) => {
    const box = layoutBox(mediaOf(item.key));
    if (!box) return;
    const next = clamp(scale, 1, ZOOM_MAX);
    const anchor = point ? { x: point.x - (box.left + box.width / 2), y: point.y - (box.top + box.height / 2) } : { x: 0, y: 0 };
    view.current = zoomAround(view.current, next, anchor, anchor, zoomLimits(next));
    applyView(smooth);
  };
  const zoomBy = (factor: number) => {
    syncView();
    zoomTo(view.current.scale * factor);
  };


  // 换张：离开的那张若放大着，跟着滑走时收回适应大小；新的一张从适应大小开始。
  const previousKey = useRef(item.key);
  useLayoutEffect(() => {
    if (previousKey.current === item.key) return;
    const leaving = slideEls.current.get(previousKey.current)?.querySelector<HTMLElement>('[data-gallery-zoom]');
    previousKey.current = item.key;
    if (leaving && view.current.scale !== 1) animate(leaving, { scale: 1, x: 0, y: 0 }, animated && !reduced ? MOTION_SPRING.snappy : { duration: 0 });
    view.current = { scale: 1, x: 0, y: 0 };
    setZoomState('fit');
  }, [item.key, animated, reduced]);

  const latest = useRef({ open, close, go, moveTrack, zoomBy, zoomTo, applyView, syncView, zoomLimits, index, count: items.length });
  latest.current = { open, close, go, moveTrack, zoomBy, zoomTo, applyView, syncView, zoomLimits, index, count: items.length };

  // 舞台或当前这张的布局框变了（窗口缩窄、尺寸晚到）：已放大的平移按新边界收回，不把图留在舞台外面。
  const currentBox = boxes[index];
  useLayoutEffect(() => {
    if (closing.current || view.current.scale <= 1 + ZOOM_EPSILON || drag.current?.axis === 'pan' || pinch.current) return;
    const { x, y, scale } = view.current;
    const limits = latest.current.zoomLimits(scale);
    const next = { scale, x: clamp(x, -limits.x, limits.x), y: clamp(y, -limits.y, limits.y) };
    if (next.x === x && next.y === y) return;
    view.current = next;
    latest.current.applyView(false);
  }, [stage, currentBox?.width, currentBox?.height]);

  // 轨道对准当前张：换了一张（按身份，不按下标）才滑过去；尺寸到达、舞台变化、前面插入或移除只是重排，当场到位。
  const placedKey = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!stage || drag.current?.axis === 'x') return;
    const changed = placedKey.current !== null && placedKey.current !== item.key;
    const velocity = releaseSpeed.current;
    releaseSpeed.current = undefined;
    latest.current.moveTrack(targetX, changed || trackGliding.current, changed ? velocity : undefined);
    placedKey.current = item.key;
  }, [stage, targetX, item.key]);

  // 列表变了（移除、撤销放回）而当前这张没换：其余各张从屏上的旧位置滑到新位置，不当帧跳。
  const screenLefts = useRef(new Map<string, number>());
  const flipItems = useRef(items);
  useLayoutEffect(() => {
    const next = new Map(items.map((entry, i) => [entry.key, lefts[i] + targetX]));
    if (flipItems.current !== items && stage && animated && !reduced && !trackGliding.current) {
      for (const [key, element] of slideEls.current) {
        const before = screenLefts.current.get(key);
        const after = next.get(key);
        if (key === item.key || before === undefined || after === undefined || Math.abs(before - after) < 0.5) continue;
        animate(element, { x: [before - after, 0] }, MOTION_SPRING.snappy);
      }
    }
    flipItems.current = items;
    screenLefts.current = next;
  });

  const heroSettled = Boolean(loaded[item.key] || failed[item.key]);
  useLayoutEffect(() => {
    if (stage && heroSettled && !opened.current) latest.current.open();
  }, [stage, heroSettled, item.key]);

  // 图慢：过一会儿才在中央说「加载中…」，本机多半在这之前就到了。
  useEffect(() => {
    if (revealed) return;
    const timer = window.setTimeout(() => setSlow(true), SKELETON_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [revealed]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (trapTabFocus(event, dialogRef.current)) return;
      if (closing.current) return;
      const actions = latest.current;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); actions.close(); return; }
      // ⌘ / Ctrl / Alt 组合键留给系统与浏览器（⌘+ 缩放页面、⌘← 后退等）。
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const run = ({
        ArrowLeft: () => actions.go(actions.index - 1),
        ArrowRight: () => actions.go(actions.index + 1),
        Home: () => actions.go(0),
        End: () => actions.go(actions.count - 1),
        '+': () => actions.zoomBy(LIGHTBOX_ZOOM_STEP),
        '=': () => actions.zoomBy(LIGHTBOX_ZOOM_STEP),
        '-': () => actions.zoomBy(1 / LIGHTBOX_ZOOM_STEP),
        '0': () => actions.zoomTo(1),
      } as Record<string, () => void>)[event.key];
      if (!run) return;
      event.preventDefault();
      run();
    };
    window.addEventListener('keydown', handler, true);
    return () => window.removeEventListener('keydown', handler, true);
  }, []);

  // 滚轮与触控板：捏合 / 鼠标滚轮朝指针缩放；放大后双指滑动平移；未放大时双指横滑翻页（一次滑动只翻一张）。
  useEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const swipe = wheelSwipe.current;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (closing.current || drag.current || pinch.current) return;
      const actions = latest.current;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
      if (wheelGestureZooms(event)) {
        if (!event.deltaY) return;
        const delta = event.deltaY * unit;
        actions.syncView();
        actions.zoomTo(view.current.scale * (event.ctrlKey ? Math.exp(-delta / 100) : LIGHTBOX_ZOOM_STEP ** (-delta / 100)),
          { x: event.clientX, y: event.clientY }, false);
        return;
      }
      if (view.current.scale > 1 + ZOOM_EPSILON) {
        actions.syncView();
        const limits = actions.zoomLimits(view.current.scale);
        view.current = {
          ...view.current,
          x: clamp(view.current.x - event.deltaX * unit, -limits.x, limits.x),
          y: clamp(view.current.y - event.deltaY * unit, -limits.y, limits.y),
        };
        actions.applyView(false);
        return;
      }
      window.clearTimeout(swipe.timer);
      swipe.timer = window.setTimeout(() => { swipe.dx = 0; swipe.locked = false; }, WHEEL_IDLE_MS);
      if (swipe.locked || Math.abs(event.deltaX) <= Math.abs(event.deltaY)) return;
      swipe.dx += event.deltaX * unit;
      if (Math.abs(swipe.dx) < SWIPE_DISTANCE_PX) return;
      swipe.locked = true;
      actions.go(actions.index + Math.sign(swipe.dx));
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, []);

  // ---- 指针：未放大时横扫翻页（到头有渐近阻尼）、下拉关闭；放大后平移；两指捏合缩放；位移很小算点击 ----
  const dismissFollow = (dx: number, dy: number) => {
    const media = mediaOf(item.key);
    const box = layoutBox(media);
    if (!media || !box || !stage) return;
    const progress = clamp(dy / stage.height, 0, 1);
    const scale = 1 - progress * (1 - DISMISS_MIN_SCALE);
    media.style.transformOrigin = '0 0';
    heroAnimation.current = animate(media, {
      x: dx + (1 - scale) * box.width / 2, y: dy + (1 - scale) * box.height / 2, scaleX: scale, scaleY: scale,
    }, { duration: 0 });
    for (const element of [...chromeEls(), ...neighbourEls(item.key)]) animate(element, { opacity: 1 - progress }, { duration: 0 });
  };
  const dismissCancel = () => {
    const media = mediaOf(item.key);
    if (media) {
      const controls = animate(media, { x: 0, y: 0, scaleX: 1, scaleY: 1 }, reduced ? { duration: 0 } : MOTION_SPRING.snappy);
      heroAnimation.current = controls;
      settleMedia(media, controls);
    }
    for (const element of [...chromeEls(), ...neighbourEls(item.key)]) animate(element, { opacity: 1 }, FAST_FADE);
  };

  const startPinch = () => {
    const [a, b] = Array.from(touches.current.values());
    const box = layoutBox(mediaOf(item.key));
    if (!a || !b || !box) return;
    syncView();
    pinch.current = {
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      view: { ...view.current },
      center: { x: box.left + box.width / 2, y: box.top + box.height / 2 },
    };
  };
  const movePinch = () => {
    const state = pinch.current;
    const [a, b] = Array.from(touches.current.values());
    if (!state || !a || !b) return;
    const scale = clamp(state.view.scale * Math.hypot(a.x - b.x, a.y - b.y) / state.distance, 1, ZOOM_MAX);
    const mid = { x: (a.x + b.x) / 2 - state.center.x, y: (a.y + b.y) / 2 - state.center.y };
    const anchor = { x: state.mid.x - state.center.x, y: state.mid.y - state.center.y };
    view.current = zoomAround(state.view, scale, anchor, mid, zoomLimits(scale));
    applyView(false);
  };

  const cancelDrag = (state: DragState) => {
    if (state.axis === 'x') moveTrack(targetX, true);
    else if (state.axis === 'down') dismissCancel();
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (closing.current || (event.target as Element).closest('button, a')) return;
    if (event.pointerType === 'touch') {
      touches.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      // 第二根手指：转为捏合，正在进行的拖动收回原位。
      if (touches.current.size === 2 && opened.current && !pinch.current) {
        const current = drag.current;
        drag.current = null;
        if (current) cancelDrag(current);
        startPinch();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        return;
      }
    } else if (event.button !== 0) return;
    // 只认第一根手指 / 主键：其余指针不打断正在进行的拖动。
    if (drag.current || pinch.current) return;
    syncView();
    const target = event.target as Element;
    const slide = target.closest('[data-gallery-media]') ? target.closest<HTMLElement>('[data-gallery-index]') : null;
    tappedKey.current = null;
    drag.current = {
      id: event.pointerId,
      touch: event.pointerType === 'touch',
      x: event.clientX,
      y: event.clientY,
      startTrack: trackX.current,
      originX: event.clientX,
      startView: { ...view.current },
      samples: [{ t: event.timeStamp, x: event.clientX, y: event.clientY }],
      axis: null,
      hitKey: slide ? items[Number(slide.dataset.galleryIndex)]?.key ?? null : null,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (touches.current.has(event.pointerId)) touches.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pinch.current) { movePinch(); return; }
    const state = drag.current;
    if (!state || state.id !== event.pointerId || !stage) return;
    let dx = event.clientX - state.x;
    let dy = event.clientY - state.y;
    pushSample(state.samples, { t: event.timeStamp, x: event.clientX, y: event.clientY });
    if (!state.axis) {
      if (Math.hypot(dx, dy) <= (state.touch ? TOUCH_CLICK_SLOP_PX : CLICK_SLOP_PX)) return;
      state.axis = view.current.scale > 1 + ZOOM_EPSILON ? 'pan'
        : Math.abs(dx) >= Math.abs(dy) ? 'x'
          : dy > 0 && opened.current ? 'down' : 'none';
      // 从这一帧起跟手：轨道或缩放层可能还在滑，按它此刻的位置和此刻的指针重新起算，不跳回按下时的位置。
      if (state.axis === 'x' || state.axis === 'pan') {
        const track = readTransform(trackRef.current);
        if (state.axis === 'x') state.startTrack = animated && track ? track.x : trackX.current;
        else { syncView(); state.startView = { ...view.current }; }
        state.x = event.clientX;
        state.y = event.clientY;
        dx = 0;
        dy = 0;
      }
    }
    if (state.axis === 'pan') {
      const limits = zoomLimits(state.startView.scale);
      view.current = {
        scale: state.startView.scale,
        x: rubberClamp(state.startView.x + dx, limits.x, stage.width),
        y: rubberClamp(state.startView.y + dy, limits.y, stage.height),
      };
      applyView(false);
    } else if (state.axis === 'x') {
      const atEdge = (dx > 0 && index === 0) || (dx < 0 && index === items.length - 1);
      moveTrack(state.startTrack + (atEdge ? rubberBand(dx, stage.width) : dx), false);
    } else if (state.axis === 'down') {
      dismissFollow(dx, dy);
    }
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    touches.current.delete(event.pointerId);
    if (pinch.current) {
      if (touches.current.size >= 2) return;
      pinch.current = null;
      if (view.current.scale <= 1 + ZOOM_EPSILON) zoomTo(1);
      else {
        // 捏合期间舞台可能变了尺寸：松手时按此刻的边界收回平移。
        const limits = zoomLimits(view.current.scale);
        view.current = { ...view.current, x: clamp(view.current.x, -limits.x, limits.x), y: clamp(view.current.y, -limits.y, limits.y) };
        applyView(true);
      }
      settleRemoval();
      return;
    }
    const state = drag.current;
    if (!state || state.id !== event.pointerId) return;
    drag.current = null;
    const cancelled = event.type === 'pointercancel';
    if (!state.axis) {
      // 点空白处关闭（与点背景一致）；点邻图翻到那张；点当前这张记下来，给双击缩放认。
      const hit = state.hitKey === null ? -1 : items.findIndex(entry => entry.key === state.hitKey);
      if (!cancelled && state.hitKey === null) { close(); return; }
      if (!cancelled && hit >= 0 && hit !== index) { go(hit); return; }
      if (!cancelled && hit === index) tappedKey.current = state.hitKey;
      settleRemoval();
      return;
    }
    const velocity = releaseVelocity(state.samples, event.timeStamp);
    const dy = event.clientY - state.y;
    if (state.axis === 'pan') {
      const limits = zoomLimits(view.current.scale);
      view.current = { ...view.current, x: clamp(view.current.x, -limits.x, limits.x), y: clamp(view.current.y, -limits.y, limits.y) };
      applyView(true);
      settleRemoval();
    } else if (state.axis === 'x') {
      // 松手后轨道要么滑回、要么翻页：待移除的动作等它停稳，由轨道那一端执行。
      const swipe = event.clientX - state.originX;
      const next = cancelled ? index
        : swipe < -SWIPE_DISTANCE_PX || velocity.x < -SWIPE_VELOCITY ? index + 1
          : swipe > SWIPE_DISTANCE_PX || velocity.x > SWIPE_VELOCITY ? index - 1 : index;
      if (next !== index && next >= 0 && next < items.length) {
        releaseSpeed.current = velocity.x * 1000;
        go(next);
      } else moveTrack(targetX, true, velocity.x * 1000);
    } else if (state.axis === 'down') {
      if (!cancelled && (dy > DISMISS_DISTANCE_PX || velocity.y > DISMISS_VELOCITY)) close();
      else { dismissCancel(); settleRemoval(); }
    } else settleRemoval();
  };

  // dblclick 的 target 同样被捕获成舞台：认的是第二下轻点按在了当前这张上。
  const onDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (closing.current || tappedKey.current !== item.key) return;
    syncView();
    if (view.current.scale > 1 + ZOOM_EPSILON) zoomTo(1);
    else zoomTo(DOUBLE_CLICK_ZOOM, { x: event.clientX, y: event.clientY });
  };

  // 胶片条跟着当前张滚：打开时直接定位，之后翻页才平滑滚过去（不和放大动画抢注意力）。
  const stripPlaced = useRef(false);
  useEffect(() => {
    const current = stripRef.current?.querySelector<HTMLElement>('[aria-current="true"]');
    current?.scrollIntoView?.({ inline: 'center', block: 'nearest', behavior: reduced || !stripPlaced.current ? 'auto' : 'smooth' });
    stripPlaced.current = true;
  }, [item.key, reduced]);

  const hidden = animated ? HIDDEN_STYLE : undefined;
  const visibleRange = stage ? { min: -stage.width * RENDER_MARGIN, max: stage.width * (1 + RENDER_MARGIN) } : null;

  return createPortal(
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="作品大图" tabIndex={-1}
      className="fixed inset-0 z-50 flex flex-col outline-none">
      <div ref={backdropRef} style={hidden} className="absolute inset-0 bg-background" onClick={() => close()} />
      <GalleryViewerTopBar
        ref={topBarRef}
        style={hidden}
        counter={items.length > 1 ? `${index + 1} / ${items.length}` : null}
        narrow={narrow}
        actions={actions}
        onAction={action => (action.removesCurrent ? removeCurrent(action.onSelect) : action.onSelect?.())}
        zoomState={zoomState}
        onFit={() => zoomTo(1)}
        onZoomOut={() => zoomBy(1 / ZOOM_STEP)}
        onZoomIn={() => zoomBy(ZOOM_STEP)}
        downloadHref={item.src}
        downloadName={downloadName}
        onClose={() => close()}
      />
      <div
        ref={stageRef}
        className={cn('relative min-h-0 flex-1 touch-none select-none', zoomState === 'fit' ? 'cursor-grab active:cursor-grabbing' : 'cursor-move')}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={onDoubleClick}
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
                <GalleryViewerSlide
                  key={entry.key}
                  ref={slideRef(entry.key)}
                  index={i}
                  current={current}
                  left={left}
                  width={box.width}
                  height={box.height}
                  src={entry.src}
                  alt={entry.caption || `第 ${i + 1} 张`}
                  failed={Boolean(failed[entry.key])}
                  instant={current && !opened.current}
                  imageRef={imageRef(entry.key)}
                  onReady={() => noteImage(entry.key, slideOf(entry.key)?.querySelector('img'))}
                />
              );
            })}
          </div>
        )}
        {slow && !revealed && (
          <p className="content-swap-in pointer-events-none absolute inset-0 grid place-items-center text-sm text-muted-foreground">加载中…</p>
        )}
        <div ref={arrowsRef} style={hidden} className="pointer-events-none absolute inset-0 z-10 max-sm:hidden">
          <Button variant="outline" size="icon" aria-label="上一张" disabled={index === 0}
            className={cn(ARROW_CLASS, 'left-4')} onClick={() => go(index - 1)}>
            <ChevronLeftIcon aria-hidden="true" />
          </Button>
          <Button variant="outline" size="icon" aria-label="下一张" disabled={index === items.length - 1}
            className={cn(ARROW_CLASS, 'right-4')} onClick={() => go(index + 1)}>
            <ChevronRightIcon aria-hidden="true" />
          </Button>
        </div>
      </div>
      <div ref={bottomBarRef} style={hidden} className="relative z-10 flex flex-col items-center gap-2.5 px-4 pb-4 pt-3">
        <p key={item.key} className="content-swap-in h-4 w-full max-w-2xl truncate text-center text-xs leading-4 text-muted-foreground">{item.caption}</p>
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

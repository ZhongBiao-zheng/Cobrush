import { useCallback, useEffect, useRef, type RefObject } from 'react';
import {
  animate, motionAvailable, MOTION_DURATION, MOTION_EASE, MOTION_SPRING, prefersReducedMotion,
  type AnimationPlaybackControls,
} from '@/lib/motion';

/** 缩略图的位置：传函数时在开合那一刻现取（缩略图在大图开着时可能移了位）。 */
export type LightboxSourceRect = DOMRect | null | undefined | (() => DOMRect | null | undefined);

function visible(rect?: DOMRect | null): rect is DOMRect {
  return Boolean(rect && rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
    rect.left < window.innerWidth && rect.top < window.innerHeight);
}

type Running = {
  element: HTMLElement;
  /** 飞行副本的布局框（大图那一端）；原地缩放时为空。 */
  box: DOMRect | null;
  closing: boolean;
  animation: AnimationPlaybackControls;
  /** 这一段（含掉头后的关闭）播完或被取消时兑现：被打断的动画 motion 不兑现 finished，等它会卡住关闭。 */
  done: Promise<void>;
  resolve: () => void;
  cleanup: () => void;
};

/** 缩略图 ↔ 大图的共享元素过渡：一份图片副本挂在 body 上飞（能越过缩放视口的裁切），与首页大图同一条 snappy 弹簧。
 *  打开中途关闭时同一份副本直接掉头，带着速度飞回；关闭飞回落地，不在半空淡出。
 *  打开时缩略图不在视口里就从 96% 原地放大；关闭时原位已不在视口里、或大图放大后被视口裁切，就随遮罩原地淡出，不缩放。
 *  返回的 Promise 在这一段播完或被取消时兑现。 */
export function useLightboxTransition(image: RefObject<HTMLImageElement>, viewport: RefObject<HTMLDivElement>, sourceRect: LightboxSourceRect, src: string) {
  const source = useRef(sourceRect);
  source.current = sourceRect;
  const active = useRef<Running | null>(null);
  const cancel = useCallback(() => {
    const running = active.current;
    if (!running) return;
    active.current = null;
    running.animation.stop();
    running.cleanup();
    running.resolve();
  }, []);
  useEffect(() => cancel, [cancel, src]);

  const track = useCallback((running: Running) => {
    const animation = running.animation;
    void animation.finished.then(() => {
      if (active.current !== running || running.animation !== animation) return;
      // 关闭落地后副本留在缩略图上，由卸载收走；打开落地后交还真图。
      if (!running.closing) {
        running.cleanup();
        active.current = null;
      }
      running.resolve();
    });
  }, []);

  const start = useCallback((element: HTMLElement, box: DOMRect | null, closing: boolean, animation: AnimationPlaybackControls, cleanup: () => void) => {
    let resolve = () => {};
    const done = new Promise<void>(settle => { resolve = settle; });
    const running: Running = { element, box, closing, animation, done, resolve, cleanup };
    active.current = running;
    track(running);
    return done;
  }, [track]);

  const transition = useCallback((closing: boolean): Promise<void> => {
    const img = image.current;
    if (!img || !motionAvailable() || prefersReducedMotion()) {
      cancel();
      return Promise.resolve();
    }
    const origin = typeof source.current === 'function' ? source.current() : source.current;
    const running = active.current;
    // 打开还在飞：同一份副本掉头飞回，motion 接着当前的位置与速度走，不先停。
    if (closing && running?.box && !running.closing && visible(origin)) {
      const box = running.box;
      running.closing = true;
      running.animation = animate(running.element, {
        x: origin.left - box.left, y: origin.top - box.top,
        scaleX: origin.width / box.width, scaleY: origin.height / box.height,
      }, MOTION_SPRING.snappy);
      track(running);
      return running.done;
    }
    cancel();
    const target = img.getBoundingClientRect();
    const stage = closing ? viewport.current?.getBoundingClientRect() : null;
    // A body-level copy would reveal the pixels currently clipped by the stage.
    const clipped = closing && (!stage || target.left < stage.left || target.right > stage.right ||
      target.top < stage.top || target.bottom > stage.bottom);
    // 关闭时原位不在视口里（或大图被裁切）：不缩放，随遮罩原地 fast 淡出（scrim-fade 管整层透明度）。
    if (closing && (clipped || !visible(origin) || !visible(target))) return Promise.resolve();
    if (!visible(origin) || !visible(target)) {
      const animation = animate(img, { scale: [.96, 1] }, { duration: MOTION_DURATION.base, ease: MOTION_EASE.out });
      return start(img, null, closing, animation, () => { img.style.removeProperty('transform'); });
    }
    // 副本的布局框始终是大图那一端：打开从缩略图的偏移收回 0，关闭从 0 飞到缩略图的偏移。
    const box = target;
    const offset = { x: origin.left - box.left, y: origin.top - box.top, scaleX: origin.width / box.width, scaleY: origin.height / box.height };
    const copy = img.cloneNode(false) as HTMLImageElement;
    copy.alt = '';
    copy.setAttribute('aria-hidden', 'true');
    copy.className = 'media-checker pointer-events-none fixed z-[60] max-w-none rounded-lg';
    Object.assign(copy.style, {
      left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`, transformOrigin: 'top left',
      // 动画下一帧才开始跑：打开的起点先写进样式，这一帧不在大图位置闪一下。
      transform: closing ? 'none' : `translate(${offset.x}px, ${offset.y}px) scale(${offset.scaleX}, ${offset.scaleY})`,
    });
    document.body.append(copy);
    img.style.visibility = 'hidden';
    const animation = animate(copy, closing
      ? { x: offset.x, y: offset.y, scaleX: offset.scaleX, scaleY: offset.scaleY }
      : { x: [offset.x, 0], y: [offset.y, 0], scaleX: [offset.scaleX, 1], scaleY: [offset.scaleY, 1] },
    MOTION_SPRING.snappy);
    return start(copy, box, closing, animation, () => { copy.remove(); img.style.removeProperty('visibility'); });
  }, [image, viewport, cancel, track, start]);

  return { transition, cancel };
}

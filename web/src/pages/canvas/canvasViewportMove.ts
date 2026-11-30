import { cubicBezier } from 'motion/react';

import { MOTION_DURATION, MOTION_EASE, viewportMotionMs } from '@/lib/motion';

/** 屏上 A→B 的视口平移用 in-out 曲线（与 --ease-atelier-in-out 同值）。 */
export const CANVAS_VIEWPORT_EASE_IN_OUT = cubicBezier(...MOTION_EASE.inOut);

/** 视口从 A 到 B 的时长与曲线，所有视口调用走这里（主画布与共享画布同一套）：
 *  - step：原地缩放一档（缩放栏 ±、⌘±、实际大小）——fast；
 *  - travel：会走一段路的移动（适应全部 / 选中、点小地图、定位节点、展开分组、面板与菜单避让）——slow。
 *  跳得越远越不该最快；一律 in-out。减弱动态效果时直接到位。 */
export function canvasViewportMove(kind: 'step' | 'travel') {
  return {
    duration: viewportMotionMs(kind === 'step' ? MOTION_DURATION.fast : MOTION_DURATION.slow),
    ease: CANVAS_VIEWPORT_EASE_IN_OUT,
  };
}

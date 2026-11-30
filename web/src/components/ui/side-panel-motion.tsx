import { useEffect, useRef, type ReactNode } from 'react';
import { motion } from 'motion/react';

import { MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { cn } from '@/lib/utils';

/** 右侧浮动面板（创作资产、画布资产库、画布 Agent）的进出场：从右侧 16px 滑入并淡入 200ms，收起 150ms 淡出。
 *  放在 AnimatePresence 里用。面板本身是 fixed 定位，外层铺满视口：带 transform 的祖先会成为 fixed 的定位参照，
 *  铺满才不改面板位置。外层不接事件，只有面板本身接。减弱动态效果时只淡变。
 *  hidden：同一位置被另一个面板盖住时 150ms 淡出后藏起（不卸载，状态不丢），再淡回来；藏起期间 inert。 */
export function SidePanelMotion({ children, hidden = false }: { children: ReactNode; hidden?: boolean }) {
  const animated = motionAvailable();
  const reduced = prefersReducedMotion();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.inert = hidden;
  }, [hidden]);
  const fade = { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle };
  return (
    <motion.div
      ref={ref}
      className={cn('pointer-events-none fixed inset-0 z-40', !hidden && '[&>*]:pointer-events-auto')}
      initial={animated ? { opacity: 0, x: reduced ? 0 : 16 } : false}
      animate={hidden
        ? { opacity: 0, transition: fade, transitionEnd: { visibility: 'hidden' } }
        : { opacity: 1, x: 0, visibility: 'visible', transition: { duration: MOTION_DURATION.base, ease: MOTION_EASE.out } }}
      exit={animated ? { opacity: 0, transition: fade } : undefined}
    >
      {children}
    </motion.div>
  );
}

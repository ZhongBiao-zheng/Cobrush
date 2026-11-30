import { useRef } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { DotFlow } from '@/components/ui/dot-flow';
import { WarningIcon } from '@/components/ui/icons';
import { SwapIcon } from '@/components/ui/swap-icon';
import { Hint } from '@/components/ui/tooltip';
import { MOTION_DURATION, MOTION_EASE, motionAvailable, shakeOnError, useAnimateOnChange } from '@/lib/motion';
import { cn } from '@/lib/utils';
import type { CanvasNode } from '@/schema/canvas';

/** 共享生成的进度胶囊：迷你波点 + 「生成中…」，发起人与错误原因放进 Hint。完成后淡出，结果节点自己的进场接住反馈。
 *  生成中 → 失败 / 中断：图标原位换成警示、颜色过渡，胶囊微抖一次（与主画布节点失败同一种反馈）。 */
export function SharedGenerationStatus({ run }: { run: CanvasNode['collab_run'] }) {
  const shown = run && run.status !== 'done' ? run : null;
  const fade = { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle };
  const capsuleRef = useRef<HTMLSpanElement>(null);
  useAnimateOnChange(shown?.status ?? null, (status, previous) => {
    if (previous === 'pending' && (status === 'failed' || status === 'interrupted')) shakeOnError(capsuleRef.current);
  });
  return <AnimatePresence initial={false}>
    {shown && <motion.span ref={capsuleRef} key="collab-run" role="status"
      initial={motionAvailable() ? { opacity: 0 } : false} animate={{ opacity: 1, transition: fade }}
      exit={motionAvailable() ? { opacity: 0, transition: fade } : undefined}
      className={cn('absolute bottom-2 left-2 z-20 flex max-w-[calc(100%-1rem)] items-center gap-1.5 rounded-md border bg-card/95 px-2 py-1.5 text-xs transition-colors',
        shown.status === 'pending'
          ? 'border-[color:var(--status-running)]/30 text-[color:var(--status-running)]'
          : 'border-[color:var(--status-failed)]/30 text-[color:var(--status-failed)]')}>
      <SwapIcon swapKey={shown.status === 'pending'}>{shown.status === 'pending'
        ? <span className="relative block size-5 shrink-0 overflow-hidden rounded-full" aria-hidden="true"><DotFlow step={4} seedKey={shown.run_id} /></span>
        : <WarningIcon size="sm" aria-hidden="true" />}</SwapIcon>
      <Hint label={[`由${shown.initiated_by}发起`, shown.error].filter(Boolean).join('：')}>
        <span tabIndex={0} className="truncate">
          {shown.status === 'pending' ? '生成中…' : shown.status === 'interrupted' ? '生成中断' : '生成失败'}
          <span className="sr-only">，由{shown.initiated_by}发起{shown.error && '：' + shown.error}</span>
        </span>
      </Hint>
    </motion.span>}
  </AnimatePresence>;
}

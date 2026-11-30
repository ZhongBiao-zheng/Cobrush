import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { CheckIcon, CopyIcon, EditIcon, ThinkingIcon } from '@/components/ui/icons';
import { SwapIcon } from '@/components/ui/swap-icon';
import { Hint } from '@/components/ui/tooltip';
import { animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, MOTION_STAGGER, prefersReducedMotion, useAnimateOnChange } from '@/lib/motion';
import { useCopyFeedback } from '@/lib/useCopyFeedback';
import { cn } from '@/lib/utils';

/** 一轮用时：5s、1m 05s。 */
export function formatAgentElapsed(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, '0')}s`;
}

/** 两个时间之间的秒数；任一读不出就是 null（不显示用时）。 */
export function elapsedBetween(start: string | undefined, end: string | number | undefined): number | null {
  const from = start ? Date.parse(start) : NaN;
  const to = typeof end === 'number' ? end : end ? Date.parse(end) : NaN;
  return Number.isFinite(from) && Number.isFinite(to) ? Math.max(0, (to - from) / 1000) : null;
}

/** 运行中每秒刷新一次的当前时间。 */
function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** 进行中的说法：还没有文字时是「思考中」，文字开始流出后是「输出中」。 */
export function agentWorkingPhase(streaming: boolean): { label: string; icon: ReactNode } {
  return streaming
    ? { label: '输出中', icon: <EditIcon size="sm" /> }
    : { label: '思考中', icon: <ThinkingIcon size="sm" /> };
}

/** 处理中：图标 + 状态字（带一道扫光，减弱动态效果时静止）+ 走的秒数。 */
export function AgentWorkingLabel({ label = '处理中', icon, since, className }: {
  label?: string;
  icon?: ReactNode;
  since?: string;
  className?: string;
}) {
  const seconds = elapsedBetween(since, useNow());
  return (
    <span className={cn('inline-flex items-center gap-1.5', className)}>
      {icon}
      <span className="agent-shimmer">{label}</span>
      {seconds !== null && <span className="tabular-nums text-muted-foreground/70">{formatAgentElapsed(seconds)}</span>}
    </span>
  );
}

/** 一轮结束后的操作行：复制本轮回复（成功后图标换成勾），可附一段用时。挂载时依次淡入。 */
export function AgentReplyActions({ text, elapsed, className }: {
  text: string;
  /** 本轮用时（秒）；不给就不显示。 */
  elapsed?: number | null;
  className?: string;
}) {
  const [copyState, copy] = useCopyFeedback();
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = ref.current;
    if (!row || prefersReducedMotion()) return;
    Array.from(row.children).forEach((child, index) => {
      const element = child as HTMLElement;
      clearOnFinish(animate(element, { opacity: [0, 1], y: [2, 0] }, {
        duration: MOTION_DURATION.base,
        ease: MOTION_EASE.out,
        delay: index * MOTION_STAGGER,
      }), element);
    });
  }, []);
  return (
    <div ref={ref} className={cn('flex items-center gap-1 text-xs text-muted-foreground', className)}>
      {text && (
        <Hint label={copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="-ml-1.5 size-7"
            aria-label="复制回复"
            onClick={() => copy(text)}
          >
            <SwapIcon swapKey={copyState === 'copied'} variant="pop">
              {copyState === 'copied' ? <CheckIcon size="sm" /> : <CopyIcon size="sm" />}
            </SwapIcon>
          </Button>
        </Hint>
      )}
      {elapsed !== undefined && elapsed !== null && (
        <span className="flex items-center gap-1 tabular-nums">
          <CheckIcon size="sm" aria-hidden="true" />用时 {formatAgentElapsed(elapsed)}
        </span>
      )}
    </div>
  );
}

/** 状态换段（思考中 → 输出中 → 已完成）：新内容由模糊、透明到清晰（约 150ms），其中带 data-draw 的勾按笔画描出。
 *  首次挂载不播（打开历史会话时不动）。 */
export function AgentStatusSwap({ swapKey, children, className }: {
  swapKey: string;
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useAnimateOnChange(swapKey, (_value, _previous, reduced) => {
    const element = ref.current;
    if (!element) return;
    clearOnFinish(animate(element, { opacity: [0, 1], filter: ['blur(4px)', 'blur(0px)'] }, {
      duration: MOTION_DURATION.fast, ease: MOTION_EASE.out,
    }), element, ['opacity', 'filter']);
    if (reduced) return;
    element.querySelectorAll<SVGPathElement>('[data-draw] path').forEach(path => {
      const length = path.getTotalLength?.() ?? 0;
      if (!length) return;
      path.style.strokeDasharray = `${length}`;
      void animate(path, { strokeDashoffset: [length, 0] }, { duration: 0.2, delay: 0.05, ease: MOTION_EASE.out }).then(() => {
        path.style.strokeDasharray = '';
        path.style.strokeDashoffset = '';
      });
    });
  }, { keepWhenReduced: true });
  return <span ref={ref} className={cn('inline-flex items-center gap-1.5', className)}>{children}</span>;
}

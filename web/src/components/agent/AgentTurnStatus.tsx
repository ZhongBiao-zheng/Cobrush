import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { CheckIcon, CopyIcon, EditIcon, ErrorIcon, ImageIcon, ThinkingIcon } from '@/components/ui/icons';
import { SwapIcon } from '@/components/ui/swap-icon';
import { Hint } from '@/components/ui/tooltip';
import { animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, MOTION_STAGGER, motionAvailable, prefersReducedMotion, shakeOnError, useAnimateOnChange } from '@/lib/motion';
import { notify } from '@/lib/notify';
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

/** 进行中的说法：文字开始流出后是「输出中…」（静止，视线交给正文）；等待生成任务完成时是「生成中…」；其余是「思考中…」（均带扫光）。 */
export function agentWorkingPhase(streaming: boolean, generating = false): { label: string; icon: ReactNode; shimmer: boolean } {
  if (streaming) return { label: '输出中…', icon: <EditIcon size="sm" />, shimmer: false };
  if (generating) return { label: '生成中…', icon: <ImageIcon size="sm" />, shimmer: true };
  return { label: '思考中…', icon: <ThinkingIcon size="sm" />, shimmer: true };
}

/** 处理中：图标 + 状态字（shimmer 时带一道扫光，减弱动态效果时静止）+ 走的秒数（同色副信息，靠间距分开）。 */
export function AgentWorkingLabel({ label = '处理中…', icon, since, shimmer = true, className }: {
  label?: string;
  icon?: ReactNode;
  since?: string;
  shimmer?: boolean;
  className?: string;
}) {
  const seconds = elapsedBetween(since, useNow());
  return (
    <span className={cn('inline-flex items-center gap-1.5', className)}>
      {icon}
      <span className={shimmer ? 'agent-shimmer' : undefined}>{label}</span>
      {seconds !== null && <span className="tabular-nums">{formatAgentElapsed(seconds)}</span>}
    </span>
  );
}

/** 已结束一轮的说法：「已完成 · 5s」（两端同一句；读不出用时就只写「已完成」）。 */
export function agentDoneLabel(elapsed: number | null | undefined): string {
  return elapsed === undefined || elapsed === null ? '已完成' : `已完成 · ${formatAgentElapsed(elapsed)}`;
}

/** 一轮结束后的操作行：复制本轮回复（成功图标原位弹成勾；失败换警示图标、按钮微抖并提示），可附「已完成 · 用时」。
 *  appear：只有刚结束的那一轮挂载时依次淡入（fast + subtle，上移 4px；减弱动态效果时只淡入）；
 *  打开历史、切会话、加载更早的记录时直接在位。 */
export function AgentReplyActions({ text, elapsed, cost, appear = false, className }: {
  text: string;
  /** 本轮用时（秒）；不给就不显示。 */
  elapsed?: number | null;
  /** 本轮合并花费（对话 + 生成）；不给或 null 就不显示。 */
  cost?: { text: string; detail: string } | null;
  appear?: boolean;
  className?: string;
}) {
  const [copyState, copy] = useCopyFeedback();
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const appearOnMount = useRef(appear);
  useLayoutEffect(() => {
    const row = ref.current;
    if (!appearOnMount.current || !row || !motionAvailable()) return;
    const reduced = prefersReducedMotion();
    Array.from(row.children).forEach((child, index) => {
      const element = child as HTMLElement;
      clearOnFinish(animate(element, reduced ? { opacity: [0, 1] } : { opacity: [0, 1], y: [4, 0] }, {
        duration: MOTION_DURATION.fast,
        ease: MOTION_EASE.subtle,
        delay: reduced ? 0 : index * MOTION_STAGGER,
      }), element);
    });
  }, []);
  useEffect(() => {
    if (copyState !== 'failed') return;
    shakeOnError(buttonRef.current);
    notify.error('复制失败');
  }, [copyState]);
  return (
    <div ref={ref} className={cn('flex items-center gap-1 text-xs text-muted-foreground', className)}>
      {text && (
        <Hint label={copyState === 'copied' ? '已复制' : copyState === 'failed' ? '复制失败' : '复制'}>
          <Button
            ref={buttonRef}
            type="button"
            variant="ghost"
            size="icon"
            className={cn('-ml-1.5 size-7', copyState === 'failed' && 'text-destructive hover:text-destructive')}
            aria-label="复制回复"
            onClick={() => copy(text)}
          >
            <SwapIcon swapKey={copyState} variant={copyState === 'copied' ? 'pop' : 'subtle'}>
              {copyState === 'copied' ? <CheckIcon size="sm" /> : copyState === 'failed' ? <ErrorIcon size="sm" /> : <CopyIcon size="sm" />}
            </SwapIcon>
          </Button>
        </Hint>
      )}
      {elapsed !== undefined && elapsed !== null && (
        <span className="flex items-center gap-1 tabular-nums">
          <CheckIcon size="sm" aria-hidden="true" />{agentDoneLabel(elapsed)}
        </span>
      )}
      {cost && (
        <Hint label={cost.detail}>
          <span className="cursor-default tabular-nums">· {cost.text}</span>
        </Hint>
      )}
    </div>
  );
}

/** 状态换段（思考中… → 输出中… → 已完成 · 用时）：新内容原位淡入（fast + subtle，与 SwapLabel 同一种换字；减弱动态效果时也只是透明度）。
 *  首次挂载不播（打开历史会话时不动）。 */
export function AgentStatusSwap({ swapKey, children, className }: {
  swapKey: string;
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  useAnimateOnChange(swapKey, () => {
    const element = ref.current;
    if (!element) return;
    clearOnFinish(animate(element, { opacity: [0, 1] }, {
      duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle,
    }), element, ['opacity']);
  }, { keepWhenReduced: true });
  return <span ref={ref} className={cn('inline-flex items-center gap-1.5', className)}>{children}</span>;
}

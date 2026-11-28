import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';

import { Button } from '@/components/ui/button';
import { CheckIcon, ErrorIcon, LoadingIcon, StopIcon } from '@/components/ui/icons';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SwapIcon } from '@/components/ui/swap-icon';
import { Hint } from '@/components/ui/tooltip';
import {
  animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion, useAnimateOnChange,
} from '@/lib/motion';
import { modelDisplayName } from '@/lib/modelCatalog';
import { cn } from '@/lib/utils';
import { formatTrayElapsed, type CanvasTrayTask } from '@/pages/canvas/canvasTaskTray';
import type { CanvasTaskTrayModel } from '@/pages/canvas/useCanvasTaskTray';

type Providers = readonly { models: readonly { id: string; name?: string | null }[] }[];

/** 清单弹层的开关：任务清空（完成 / 隐藏）时复位，下一次生成不会自己弹开；关掉失败清单算看过。 */
function useTrayPopover(tray: CanvasTaskTrayModel) {
  const [open, setOpen] = useState(false);
  const listable = tray.phase === 'active' || tray.phase === 'issues';
  if (open && !listable) setOpen(false);
  return {
    open: open && listable,
    onOpenChange: (next: boolean) => {
      setOpen(next);
      if (!next && tray.phase === 'issues') tray.dismissIssues();
    },
    // 点行跳转：只关弹层，不算看过，能回来接着点下一条。
    close: () => setOpen(false),
  };
}

/** 画布右下角的任务托盘：「N 个生成中」胶囊，点开逐项定位 / 停止。
 *  最后一个结束时换成勾停一下再淡出；有失败或部分完成时常驻，点开逐条跳转，关掉清单才清除。 */
export function CanvasTaskTray({ tray, providers, onJump }: {
  tray: CanvasTaskTrayModel;
  providers: Providers;
  onJump: (nodeId: string) => void;
}) {
  const popover = useTrayPopover(tray);
  const { phase, summary } = tray;
  const labelRef = useRef<HTMLSpanElement>(null);
  // 数字或状态变了，新文案 150ms 淡入（与节点角标换态同一写法）。
  useAnimateOnChange(phase === 'hidden' ? null : summary, value => {
    const element = labelRef.current;
    if (!value || !element) return;
    clearOnFinish(animate(element, { opacity: [0, 1] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }), element, ['opacity']);
  }, { keepWhenReduced: true });

  const animated = motionAvailable();
  const y = prefersReducedMotion() ? 0 : 4;
  const icon = phase === 'done' ? <CheckIcon size="sm" className="text-status-done" />
    : phase === 'issues' ? <ErrorIcon size="sm" />
      : <LoadingIcon size="sm" className="animate-spin" />;
  const capsule = (
    <>
      <SwapIcon swapKey={phase} variant={phase === 'done' ? 'pop' : 'subtle'}>{icon}</SwapIcon>
      <span ref={labelRef} className="tabular-nums">{summary}</span>
    </>
  );

  return (
    <AnimatePresence initial={false}>
      {phase !== 'hidden' && (
        <motion.div
          key="canvas-task-tray"
          className="pointer-events-auto flex items-center rounded-full border border-border bg-glass p-1.5 backdrop-blur-glass shell-glow"
          initial={animated ? { opacity: 0, y } : false}
          animate={{ opacity: 1, y: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
          exit={animated ? { opacity: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } } : undefined}
        >
          {phase === 'done' ? (
            <span role="status" className="flex h-8 items-center gap-2 px-3 text-xs text-foreground">{capsule}</span>
          ) : (
            <Popover open={popover.open} onOpenChange={popover.onOpenChange}>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="sm"
                  className={cn('h-8 gap-2 rounded-full px-3 text-xs font-normal', phase === 'issues' && 'text-destructive hover:text-destructive')}>
                  {capsule}
                </Button>
              </PopoverTrigger>
              <PopoverContent side="top" align="end" className="w-80 p-1">
                <CanvasTaskList tray={tray} providers={providers} onJump={nodeId => { popover.close(); onJump(nodeId); }} />
              </PopoverContent>
            </Popover>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** 窄屏工具栏里的同一份清单：只在有任务或有没看过的失败时出现。 */
export function CanvasTaskRailButton({ tray, providers, onJump }: {
  tray: CanvasTaskTrayModel;
  providers: Providers;
  onJump: (nodeId: string) => void;
}) {
  const popover = useTrayPopover(tray);
  if (tray.phase !== 'active' && tray.phase !== 'issues') return null;
  const count = tray.phase === 'active' ? tray.tasks.length : tray.issues.length;
  const label = tray.phase === 'active' ? `任务（${count}）` : tray.summary;
  return (
    <Popover open={popover.open} onOpenChange={popover.onOpenChange}>
      <Hint label={label}>
        <PopoverTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={label}
            className={cn('relative size-10 rounded-full text-muted-foreground', tray.phase === 'issues' && 'text-destructive hover:text-destructive')}>
            {tray.phase === 'active' ? <LoadingIcon className="animate-spin" /> : <ErrorIcon />}
            <span aria-hidden="true" className="absolute right-0.5 top-0.5 min-w-4 rounded-full bg-secondary px-1 text-xs leading-4 tabular-nums text-foreground">{count}</span>
          </Button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent side="right" align="center" className="w-72 p-1">
        <CanvasTaskList tray={tray} providers={providers} onJump={nodeId => { popover.close(); onJump(nodeId); }} />
      </PopoverContent>
    </Popover>
  );
}

function CanvasTaskList({ tray, providers, onJump }: {
  tray: CanvasTaskTrayModel;
  providers: Providers;
  onJump: (nodeId: string) => void;
}) {
  const active = tray.phase === 'active';
  // 已用时每秒走一次，只在清单打开时走（清单随弹层挂载）。
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  const modelName = (model: string | null) => {
    if (!model) return null;
    for (const key of providers) {
      const found = key.models.find(item => item.id === model);
      if (found) return modelDisplayName(found);
    }
    return modelDisplayName({ id: model });
  };
  if (!active) {
    return (
      <div role="list" aria-label="未完成的任务" className="max-h-72 overflow-y-auto">
        {tray.issues.map(issue => (
          <TrayRow key={issue.runId} title={issue.title} model={modelName(issue.model)}
            status={issue.succeeded ? `${issue.succeeded}/${issue.succeeded + issue.failed + issue.stopped} 成功` : '生成失败'} failed
            onJump={() => onJump(issue.nodeId)} />
        ))}
      </div>
    );
  }
  return (
    <>
      <div role="list" aria-label="生成任务" className="max-h-72 overflow-y-auto">
        {tray.tasks.map(task => (
          <TrayRow key={task.key} title={task.title} model={modelName(task.model)} status={taskStatus(task, now)}
            onJump={() => onJump(task.nodeId)}
            stop={task.stop && (
              <Hint label={task.stopping ? '停止中…' : task.stop.kind === 'group' ? '停止整组' : task.stop.kind === 'submission' && task.queued ? '撤回' : '停止'}>
                <Button variant="ghost" size="icon" className="size-8 shrink-0"
                  aria-label={task.stop.kind === 'group' ? `停止 ${task.title} 所在的整组执行` : `停止 ${task.title} 的生成`}
                  disabled={task.stopping} onClick={() => tray.stop(task.stop!)}>
                  <SwapIcon swapKey={task.stopping}>{task.stopping ? <LoadingIcon size="sm" className="animate-spin" /> : <StopIcon size="sm" />}</SwapIcon>
                </Button>
              </Hint>
            )} />
        ))}
      </div>
      <div className="mt-1 border-t border-border pt-1">
        <Button variant="ghost" size="sm" className="h-8 w-full justify-center text-destructive hover:text-destructive"
          onClick={tray.stopAll}>全部停止</Button>
      </div>
    </>
  );
}

function taskStatus(task: CanvasTrayTask, now: number) {
  if (task.queued || task.stopping) return task.label;
  const elapsed = formatTrayElapsed(task.startedAt, now);
  return elapsed ? `${task.label.replace(/…$/, '')} ${elapsed}` : task.label;
}

function TrayRow({ title, model, status, failed = false, onJump, stop = null }: {
  title: string;
  model: string | null;
  status: string;
  failed?: boolean;
  onJump: () => void;
  stop?: ReactNode;
}) {
  return (
    <div role="listitem" className="flex h-9 items-center gap-1 rounded-md hover:bg-secondary/60">
      <Button variant="ghost" size="sm" className="h-9 min-w-0 flex-1 justify-start gap-2 px-2 font-normal hover:bg-transparent"
        onClick={onJump}>
        <span className="min-w-0 flex-1 truncate text-left">{title}</span>
        {model && <span className="min-w-0 max-w-24 truncate text-xs text-muted-foreground">{model}</span>}
        <span className={cn('shrink-0 text-xs tabular-nums', failed ? 'text-status-failed' : 'text-muted-foreground')}>{status}</span>
      </Button>
      {stop}
    </div>
  );
}

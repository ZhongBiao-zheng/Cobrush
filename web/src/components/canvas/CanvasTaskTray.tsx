import { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';

import { Button } from '@/components/ui/button';
import { DotFlow } from '@/components/ui/dot-flow';
import { CheckIcon, ErrorIcon, LoadingIcon, StopIcon } from '@/components/ui/icons';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { SwapIcon } from '@/components/ui/swap-icon';
import { Hint } from '@/components/ui/tooltip';
import {
  animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, MOTION_SPRING, motionAvailable, prefersReducedMotion, useAnimateOnChange,
} from '@/lib/motion';
import { modelDisplayName } from '@/lib/modelCatalog';
import { cn } from '@/lib/utils';
import {
  canvasTraySummary, canvasTrayTasks, formatTrayElapsed, type CanvasTrayTask,
} from '@/pages/canvas/canvasTaskTray';
import type { CanvasNode } from '@/schema/canvas';
import type { Job } from '@/schema/jobs';

/** 全部完成的勾停多久再淡出：与组整体执行完成的 .group-run-finished（停 1 秒再 fast 淡出）一致。 */
const TRAY_DONE_HOLD_MS = 1000;

interface TrayFailure {
  runId: string;
  nodeId: string;
  title: string;
  model: string | null;
}

type TrayPhase = 'active' | 'failed' | 'done' | 'hidden';

/** 画布右下角的任务托盘：「N 个生成中」胶囊，点开逐项定位 / 停止。
 *  最后一个结束时换成勾停一下再淡出；本轮有失败时换成「N 个失败」常驻，点开逐条跳转，关掉托盘才清除。 */
export function CanvasTaskTray({
  nodes, runningNodeIds, queuedNodeIds, jobsByRunId, jobsByResultNodeId, providers,
  onJump, onStop, onStopAll, onAskAgent,
}: {
  nodes: readonly CanvasNode[];
  runningNodeIds: readonly string[];
  queuedNodeIds: ReadonlySet<string>;
  jobsByRunId: ReadonlyMap<string, Job>;
  jobsByResultNodeId: ReadonlyMap<string, Job[]>;
  providers: readonly { models: readonly { id: string; name?: string | null }[] }[];
  onJump: (nodeId: string) => void;
  onStop: (runId: string) => void;
  onStopAll: () => void;
  onAskAgent?: (nodeId: string, job: Job | undefined) => void;
}) {
  const tasks = useMemo(
    () => canvasTrayTasks(nodes, runningNodeIds, queuedNodeIds, jobsByRunId, jobsByResultNodeId),
    [nodes, runningNodeIds, queuedNodeIds, jobsByRunId, jobsByResultNodeId],
  );
  const [failures, setFailures] = useState<TrayFailure[]>([]);
  const [done, setDone] = useState(false);
  const [open, setOpen] = useState(false);

  // 盯住出现过的 run：离开进行中时按任务终态归类。只有这一轮里确有完成的才打勾，全部停止的直接淡出。
  const tracked = useRef(new Map<string, Omit<TrayFailure, 'runId'>>());
  const completedThisRound = useRef(false);
  const hadTasks = useRef(false);
  useEffect(() => {
    const active = new Set(tasks.flatMap(task => task.runId ? [task.runId] : []));
    const failed: TrayFailure[] = [];
    for (const [runId, info] of tracked.current) {
      if (active.has(runId)) continue;
      tracked.current.delete(runId);
      const status = jobsByRunId.get(runId)?.status;
      // 部分成功也有落空的候选，按失败列出，不打「已全部完成」的勾。
      if (status === 'failed' || status === 'partial') failed.push({ runId, ...info });
      else if (status === 'done') completedThisRound.current = true;
    }
    for (const task of tasks) {
      if (task.runId) tracked.current.set(task.runId, { nodeId: task.nodeId, title: task.title, model: task.model });
    }
    if (failed.length) setFailures(current => [...current, ...failed]);
    if (tasks.length) {
      hadTasks.current = true;
      setDone(false);
    } else if (hadTasks.current) {
      hadTasks.current = false;
      if (completedThisRound.current && !failed.length) setDone(true);
      completedThisRound.current = false;
    }
  }, [tasks, jobsByRunId]);

  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(false), TRAY_DONE_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [done]);

  const phase: TrayPhase = tasks.length ? 'active' : failures.length ? 'failed' : done ? 'done' : 'hidden';
  const popoverOpen = open && (phase === 'active' || phase === 'failed');
  // 托盘收起（全部结束或淡出）时复位，下一轮任务出现时列表不会自己弹开。
  useEffect(() => {
    if (phase === 'done' || phase === 'hidden') setOpen(false);
  }, [phase]);

  // 已用时每秒走一次，只在列表打开时走。
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!popoverOpen || phase !== 'active') return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [popoverOpen, phase]);

  const modelName = (model: string | null) => {
    if (!model) return null;
    for (const key of providers) {
      const found = key.models.find(item => item.id === model);
      if (found) return modelDisplayName(found);
    }
    return modelDisplayName({ id: model });
  };

  const summary = phase === 'active' ? canvasTraySummary(tasks)
    : phase === 'failed' ? `${failures.length} 个失败`
      : '已全部完成';
  const labelRef = useRef<HTMLSpanElement>(null);
  // 数字或状态变了，新文案 150ms 淡入（与节点角标换态同一写法）。
  useAnimateOnChange(phase === 'hidden' ? null : summary, value => {
    const element = labelRef.current;
    if (!value || !element) return;
    clearOnFinish(animate(element, { opacity: [0, 1] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }), element, ['opacity']);
  }, { keepWhenReduced: true });

  const animated = motionAvailable();
  const y = prefersReducedMotion() ? 0 : 4;
  // 生成中与节点状态胶囊里的小图标同一种画法（迷你波点），一屏上「生成中」只有一种样子。
  const icon = phase === 'done' ? <CheckIcon size="sm" className="text-status-done" />
    : phase === 'failed' ? <ErrorIcon size="sm" />
      : <span className="relative block size-4 overflow-hidden rounded-full" aria-hidden="true"><DotFlow step={4} /></span>;

  return (
    <AnimatePresence initial={false}>
      {phase !== 'hidden' && (
        <motion.div
          key="canvas-task-tray"
          className="pointer-events-auto flex items-center rounded-full border border-border bg-glass p-1.5 backdrop-blur-glass shell-glow"
          // 文案长短变了（「3 个生成中 · 2 个排队」↔「已全部完成」）宽度用 snappy 接住，不硬跳。
          layout={!prefersReducedMotion()}
          initial={animated ? { opacity: 0, y } : false}
          animate={{ opacity: 1, y: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
          exit={animated ? { opacity: 0, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } } : undefined}
          transition={{ layout: MOTION_SPRING.snappy }}
        >
          <span role="status" className="sr-only">{phase === 'done' ? '已全部完成' : ''}</span>
          {/* 「全部完成」也留在同一个按钮里：图标在原位换成勾才播得出 pop，外壳不重挂。 */}
          <Popover open={popoverOpen} onOpenChange={next => {
            if (phase === 'done') return;
            setOpen(next);
            // 失败清单看过、关掉托盘就算处理了；点行跳转不经过这里，可以回来接着点下一条。
            if (!next && phase === 'failed') setFailures([]);
          }}>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="sm"
                  aria-disabled={phase === 'done' || undefined}
                  tabIndex={phase === 'done' ? -1 : undefined}
                  data-press={phase === 'done' ? 'none' : undefined}
                  className={cn(
                    'h-8 gap-2 rounded-full px-3 text-xs font-normal',
                    phase === 'failed' && 'text-destructive hover:text-destructive',
                    phase === 'done' && 'cursor-default text-foreground hover:bg-transparent',
                  )}>
                  <motion.span layout={!prefersReducedMotion() && 'position'} className="flex items-center gap-2">
                    <SwapIcon swapKey={phase} variant={phase === 'done' ? 'pop' : 'subtle'}>{icon}</SwapIcon>
                    <span ref={labelRef} className="tabular-nums">{summary}</span>
                  </motion.span>
                </Button>
              </PopoverTrigger>
              <PopoverContent side="top" align="end" className="w-80 p-1">
                {phase === 'active' ? (
                  <>
                    <div role="list" aria-label="生成任务" className="max-h-72 overflow-y-auto">
                      {tasks.map(task => (
                        <TrayRow key={task.nodeId} title={task.title} model={modelName(task.model)}
                          status={taskStatus(task, now)}
                          onJump={() => { setOpen(false); onJump(task.nodeId); }}
                          stop={task.runId ? { stopping: task.stopping, run: () => onStop(task.runId!) } : null} />
                      ))}
                    </div>
                    <div className="mt-1 border-t border-border pt-1">
                      <Button variant="ghost" size="sm" className="h-8 w-full justify-center text-destructive hover:text-destructive"
                        onClick={onStopAll}>全部停止</Button>
                    </div>
                  </>
                ) : (
                  <div role="list" aria-label="失败的任务" className="max-h-72 overflow-y-auto">
                    {failures.map(failure => (
                      <TrayRow key={failure.runId} title={failure.title} model={modelName(failure.model)}
                        status="生成失败" failed
                        onJump={() => { setOpen(false); onJump(failure.nodeId); }}
                        onAskAgent={onAskAgent ? () => { setOpen(false); onAskAgent(failure.nodeId, jobsByRunId.get(failure.runId)); } : undefined}
                        stop={null} />
                    ))}
                  </div>
                )}
              </PopoverContent>
          </Popover>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function taskStatus(task: CanvasTrayTask, now: number) {
  if (task.queued || task.stopping) return task.label;
  const elapsed = formatTrayElapsed(task.startedAt, now);
  return elapsed ? `${task.label.replace(/…$/, '')} ${elapsed}` : task.label;
}

function TrayRow({ title, model, status, failed = false, onJump, onAskAgent, stop }: {
  title: string;
  model: string | null;
  status: string;
  failed?: boolean;
  onJump: () => void;
  onAskAgent?: () => void;
  stop: { stopping: boolean; run: () => void } | null;
}) {
  return (
    <div role="listitem" className="flex h-9 items-center gap-1 rounded-md hover:bg-secondary/60">
      <Button variant="ghost" size="sm" className="h-9 min-w-0 flex-1 justify-start gap-2 px-2 font-normal hover:bg-transparent"
        onClick={onJump}>
        <span className="min-w-0 flex-1 truncate text-left">{title}</span>
        {model && <span className="min-w-0 max-w-24 truncate text-xs text-muted-foreground">{model}</span>}
        <span className={cn('shrink-0 text-xs tabular-nums', failed ? 'text-status-failed' : 'text-muted-foreground')}>{status}</span>
      </Button>
      {onAskAgent && (
        <Button variant="ghost" size="sm" className="h-7 shrink-0 px-2 text-xs text-primary"
          onClick={onAskAgent}>
          让 Agent 排查
        </Button>
      )}
      {stop && (
        <Hint label={stop.stopping ? '停止中…' : '停止'}>
          <Button variant="ghost" size="icon" className="size-8 shrink-0" aria-label={`停止 ${title} 的生成`}
            disabled={stop.stopping} onClick={stop.run}>
            <SwapIcon swapKey={stop.stopping}>{stop.stopping ? <LoadingIcon size="sm" className="animate-spin" /> : <StopIcon size="sm" />}</SwapIcon>
          </Button>
        </Hint>
      )}
    </div>
  );
}

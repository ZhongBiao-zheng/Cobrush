import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { updateGroupRun, type GroupRun } from '@/api/canvasGroupRuns';
import type { CanvasNode } from '@/schema/canvas';
import type { Job } from '@/schema/jobs';

import {
  canvasJobOutcome, canvasTrayIssueSummary, canvasTraySummary, canvasTrayTasks,
  type CanvasQueuedSubmission, type CanvasTrayIssue, type CanvasTrayStop, type CanvasTrayTask,
} from './canvasTaskTray';

/** 全部完成的勾停多久再淡出：与组整体执行完成的 .group-run-finished（停 1 秒再 fast 淡出）一致。 */
const TRAY_DONE_HOLD_MS = 1000;

export type CanvasTrayPhase = 'active' | 'issues' | 'done' | 'hidden';

export interface CanvasTaskTrayModel {
  phase: CanvasTrayPhase;
  summary: string;
  tasks: readonly CanvasTrayTask[];
  issues: readonly CanvasTrayIssue[];
  stop: (stop: CanvasTrayStop) => void;
  stopAll: () => void;
  /** 用户看过并关掉了失败清单。 */
  dismissIssues: () => void;
}

const isActiveJob = (job: Job) => job.status === 'pending' || job.status === 'pending_confirm';

/** 画布任务托盘的数据与动作，挂在编辑器层：托盘本身随取材模式卸载时，没看过的失败不丢。
 *  任务只从现有状态派生（不另轮询）；结束的 run 按终态归类，失败或部分完成留到用户看过为止。 */
export function useCanvasTaskTray({
  projectId, nodes, runningNodeIds, queuedSubmissions, groupRuns, jobsByRunId, jobsByResultNodeId,
  refreshGroupRuns, cancelRun, cancelQueuedSubmissions, withdrawQueuedSubmission, stopInFlightOnReceipt, reportError,
}: {
  projectId: string;
  nodes: readonly CanvasNode[];
  runningNodeIds: readonly string[];
  queuedSubmissions: readonly CanvasQueuedSubmission[];
  groupRuns: ReadonlyMap<string, GroupRun> | undefined;
  jobsByRunId: ReadonlyMap<string, Job>;
  jobsByResultNodeId: ReadonlyMap<string, Job[]>;
  refreshGroupRuns: () => unknown;
  cancelRun: (runId: string) => Promise<void>;
  cancelQueuedSubmissions: () => void;
  withdrawQueuedSubmission: (id: number) => void;
  /** 已发出、回执未到的那次提交：回执一到就停。 */
  stopInFlightOnReceipt: () => void;
  reportError: (message: string) => void;
}): CanvasTaskTrayModel {
  const tasks = useMemo(
    () => canvasTrayTasks(nodes, runningNodeIds, queuedSubmissions, groupRuns, jobsByRunId, jobsByResultNodeId),
    [nodes, runningNodeIds, queuedSubmissions, groupRuns, jobsByRunId, jobsByResultNodeId],
  );
  const [issues, setIssues] = useState<CanvasTrayIssue[]>([]);
  /** 失败清单还没看时，期间成功了几张（「3 成功 · 1 失败」）。 */
  const [succeeded, setSucceeded] = useState(0);
  const [done, setDone] = useState(false);

  // 盯住出现过的 run：离开进行中时按任务终态归类。一轮里确有完成、且没有失败的才打勾；全被停掉的直接淡出。
  const tracked = useRef(new Map<string, { nodeId: string; title: string; model: string | null }>());
  const roundSucceeded = useRef(0);
  const roundHadIssue = useRef(false);
  const hadTasks = useRef(false);
  useEffect(() => {
    const active = new Set(tasks.flatMap(task => task.stop?.kind === 'run' ? [task.stop.runId] : []));
    const ended: CanvasTrayIssue[] = [];
    let ok = 0;
    for (const [runId, info] of tracked.current) {
      if (active.has(runId)) continue;
      tracked.current.delete(runId);
      const job = jobsByRunId.get(runId);
      if (!job) continue;
      const outcome = canvasJobOutcome(job);
      if (job.status === 'failed' || job.status === 'partial') {
        ended.push({ runId, ...info, partial: job.status === 'partial', ...outcome });
      } else ok += outcome.succeeded;
    }
    for (const task of tasks) {
      if (task.stop?.kind === 'run') {
        tracked.current.set(task.stop.runId, { nodeId: task.nodeId, title: task.title, model: task.model });
      }
    }
    if (ended.length) {
      roundHadIssue.current = true;
      setIssues(current => [...current, ...ended]);
    }
    roundSucceeded.current += ok;
    if (ok) setSucceeded(current => current + ok);
    if (tasks.length) {
      hadTasks.current = true;
      setDone(false);
      return;
    }
    if (!hadTasks.current) return;
    hadTasks.current = false;
    if (roundSucceeded.current && !roundHadIssue.current) setDone(true);
    roundSucceeded.current = 0;
    roundHadIssue.current = false;
  }, [tasks, jobsByRunId]);

  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(false), TRAY_DONE_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [done]);

  // 删掉的节点不再列（撤销删除后回来）。
  const visibleIssues = useMemo(() => {
    const ids = new Set(nodes.map(node => node.id));
    return issues.filter(issue => ids.has(issue.nodeId));
  }, [issues, nodes]);

  const phase: CanvasTrayPhase = tasks.length ? 'active' : visibleIssues.length ? 'issues' : done ? 'done' : 'hidden';
  // 没有失败可看时，期间攒的成功数不留到下一次。
  useEffect(() => {
    if (phase === 'hidden' || phase === 'done') setSucceeded(0);
  }, [phase]);

  const summary = phase === 'active' ? canvasTraySummary(tasks)
    : phase === 'issues' ? canvasTrayIssueSummary(visibleIssues, succeeded)
      : '已全部完成';

  // 「全部停止」时组调度器可能刚提交了下一步、任务还没同步过来：记下任务 id，一出现就停。
  const stopJobIds = useRef(new Set<string>());
  useEffect(() => {
    if (!stopJobIds.current.size) return;
    for (const job of jobsByRunId.values()) {
      if (!stopJobIds.current.delete(job.job_id)) continue;
      if (isActiveJob(job) && !job.cancel_requested_at && job.canvas_run) void cancelRun(job.canvas_run.run_id);
    }
  }, [cancelRun, jobsByRunId]);

  const stopGroup = useCallback(async (groupRunId: string) => {
    try {
      const run = await updateGroupRun(projectId, groupRunId, 'cancel');
      for (const step of run.steps) if (step.status === 'pending' && step.job_id) stopJobIds.current.add(step.job_id);
    } catch (error) {
      reportError((error as Error).message);
    } finally {
      void refreshGroupRuns();
    }
  }, [projectId, refreshGroupRuns, reportError]);

  const latest = useRef({ jobsByRunId, groupRuns });
  latest.current = { jobsByRunId, groupRuns };
  const stopAll = useCallback(() => {
    cancelQueuedSubmissions();
    stopInFlightOnReceipt();
    // 先停整组（与组调度器提交同一把锁），之后不会再提交下一步；再停所有进行中的 run（按 run 去重）。
    const groups = [...latest.current.groupRuns?.values() ?? []].filter(run => run.status === 'running');
    void Promise.allSettled(groups.map(run => stopGroup(run.run_id))).then(() => {
      for (const job of latest.current.jobsByRunId.values()) {
        if (isActiveJob(job) && !job.cancel_requested_at && job.canvas_run) void cancelRun(job.canvas_run.run_id);
      }
    });
  }, [cancelQueuedSubmissions, cancelRun, stopGroup, stopInFlightOnReceipt]);

  const stop = useCallback((target: CanvasTrayStop) => {
    if (target.kind === 'run') void cancelRun(target.runId);
    else if (target.kind === 'queued') withdrawQueuedSubmission(target.submissionId);
    else void stopGroup(target.groupRunId);
  }, [cancelRun, stopGroup, withdrawQueuedSubmission]);

  const dismissIssues = useCallback(() => {
    setIssues([]);
    setSucceeded(0);
  }, []);

  return { phase, summary, tasks, issues: visibleIssues, stop, stopAll, dismissIssues };
}

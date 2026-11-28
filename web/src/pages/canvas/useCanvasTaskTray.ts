import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { updateGroupRun, type GroupRun } from '@/api/canvasGroupRuns';
import type { CanvasNode } from '@/schema/canvas';
import type { Job } from '@/schema/jobs';

import {
  canvasJobOutcome, canvasTrayIssueSummary, canvasTraySummary, canvasTrayTasks,
  type CanvasJobOutcome, type CanvasSubmission, type CanvasTrayIssue, type CanvasTrayStop, type CanvasTrayTask,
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

/** 失败清单没看之前结束的全部任务：有失败的逐条留着，成功与停止只计数（摘要用）。 */
interface TrayOutcome {
  issues: readonly CanvasTrayIssue[];
  totals: CanvasJobOutcome;
}

const NO_OUTCOME: TrayOutcome = { issues: [], totals: { succeeded: 0, failed: 0, stopped: 0 } };
const isActiveJob = (job: Job) => job.status === 'pending' || job.status === 'pending_confirm';
const addOutcome = (a: CanvasJobOutcome, b: CanvasJobOutcome): CanvasJobOutcome => ({
  succeeded: a.succeeded + b.succeeded, failed: a.failed + b.failed, stopped: a.stopped + b.stopped,
});

/** 画布任务托盘的数据与动作，挂在编辑器层：托盘本身随取材模式卸载时，没看过的失败不丢。
 *  任务只从现有状态派生（不另轮询）。一轮（从有任务到清空）结束时一次结算：
 *  有失败就留「N 个失败」/「3 成功 · 1 失败」到用户看过；全部成功才打勾；有手动停止的不打勾，直接淡出。 */
export function useCanvasTaskTray({
  projectId, nodes, runningNodeIds, submissions, groupRuns, jobsByRunId, jobsByResultNodeId,
  refreshGroupRuns, cancelRun, stopSubmission, stopAllSubmissions, reportError,
}: {
  projectId: string;
  nodes: readonly CanvasNode[];
  runningNodeIds: readonly string[];
  submissions: readonly CanvasSubmission[];
  groupRuns: ReadonlyMap<string, GroupRun> | undefined;
  jobsByRunId: ReadonlyMap<string, Job>;
  jobsByResultNodeId: ReadonlyMap<string, Job[]>;
  refreshGroupRuns: () => unknown;
  cancelRun: (runId: string) => Promise<void>;
  stopSubmission: (id: number) => void;
  /** 停掉所有还没拿到 run 的提交：排队的不再发，在途的回执一到就停。 */
  stopAllSubmissions: () => void;
  reportError: (message: string) => void;
}): CanvasTaskTrayModel {
  const tasks = useMemo(
    () => canvasTrayTasks(nodes, runningNodeIds, submissions, groupRuns, jobsByRunId, jobsByResultNodeId),
    [nodes, runningNodeIds, submissions, groupRuns, jobsByRunId, jobsByResultNodeId],
  );
  const [outcome, setOutcome] = useState<TrayOutcome>(NO_OUTCOME);
  const [done, setDone] = useState(false);

  const tracked = useRef(new Map<string, { nodeId: string; title: string; model: string | null }>());
  const round = useRef<TrayOutcome>(NO_OUTCOME);
  const hadTasks = useRef(false);
  useEffect(() => {
    const active = new Set(tasks.flatMap(task => task.stop?.kind === 'run' ? [task.stop.runId] : []));
    for (const [runId, info] of tracked.current) {
      if (active.has(runId)) continue;
      tracked.current.delete(runId);
      const job = jobsByRunId.get(runId);
      if (!job) continue;
      const result = canvasJobOutcome(job);
      round.current = {
        issues: result.failed ? [...round.current.issues, { runId, ...info, ...result }] : round.current.issues,
        totals: addOutcome(round.current.totals, result),
      };
    }
    for (const task of tasks) {
      if (task.stop?.kind === 'run') {
        tracked.current.set(task.stop.runId, { nodeId: task.nodeId, title: task.title, model: task.model });
      }
    }
    if (tasks.length) {
      hadTasks.current = true;
      setDone(false);
      return;
    }
    if (!hadTasks.current) return;
    hadTasks.current = false;
    const settled = round.current;
    round.current = NO_OUTCOME;
    // 整轮在这里一次结算，不在中途显示半截结果。
    setOutcome(current => {
      if (!settled.issues.length && !current.issues.length) return current;
      return { issues: [...current.issues, ...settled.issues], totals: addOutcome(current.totals, settled.totals) };
    });
    const { succeeded, failed, stopped } = settled.totals;
    if (succeeded && !failed && !stopped) setDone(true);
  }, [tasks, jobsByRunId]);

  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(false), TRAY_DONE_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [done]);

  // 失败节点删掉了，记录一起删（撤销删除也不再冒出来）；计数里扣掉它那份。
  useEffect(() => {
    const ids = new Set(nodes.map(node => node.id));
    setOutcome(current => {
      const removed = current.issues.filter(issue => !ids.has(issue.nodeId));
      if (!removed.length) return current;
      const issues = current.issues.filter(issue => ids.has(issue.nodeId));
      if (!issues.length) return NO_OUTCOME;
      const totals = removed.reduce((sum, issue) => ({
        succeeded: sum.succeeded - issue.succeeded, failed: sum.failed - issue.failed, stopped: sum.stopped - issue.stopped,
      }), current.totals);
      return { issues, totals };
    });
  }, [nodes]);

  const phase: CanvasTrayPhase = tasks.length ? 'active' : outcome.issues.length ? 'issues' : done ? 'done' : 'hidden';
  const summary = phase === 'active' ? canvasTraySummary(tasks)
    : phase === 'issues' ? canvasTrayIssueSummary(outcome.totals)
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
    stopAllSubmissions();
    // 点击这一刻已有的 run 记下来，等组取消回来后只停它们，不误停之后新发起的任务。
    const runIds = [...latest.current.jobsByRunId.values()]
      .filter(job => isActiveJob(job) && !job.cancel_requested_at && job.canvas_run)
      .map(job => job.canvas_run!.run_id);
    // 先停整组（与组调度器提交同一把锁），之后不会再提交下一步；再停进行中的 run（按 run 去重）。
    const groups = [...latest.current.groupRuns?.values() ?? []].filter(run => run.status === 'running');
    void Promise.allSettled(groups.map(run => stopGroup(run.run_id))).then(() => {
      for (const runId of new Set(runIds)) void cancelRun(runId);
    });
  }, [cancelRun, stopAllSubmissions, stopGroup]);

  const stop = useCallback((target: CanvasTrayStop) => {
    if (target.kind === 'run') void cancelRun(target.runId);
    else if (target.kind === 'submission') stopSubmission(target.submissionId);
    else void stopGroup(target.groupRunId);
  }, [cancelRun, stopGroup, stopSubmission]);

  const dismissIssues = useCallback(() => setOutcome(NO_OUTCOME), []);

  return { phase, summary, tasks, issues: outcome.issues, stop, stopAll, dismissIssues };
}

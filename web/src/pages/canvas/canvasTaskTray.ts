import type { GroupRun } from '@/api/canvasGroupRuns';
import { canvasNodeRunState } from '@/components/canvas/CanvasNodeRunStatus';
import type { CanvasNode } from '@/schema/canvas';
import type { Job } from '@/schema/jobs';

/** 前端提交队列里还没发出的一项：各有提交 id，能逐项撤回。 */
export interface CanvasQueuedSubmission {
  id: number;
  nodeId: string;
}

/** 这一行怎么停：服务端 run、撤回前端排队项、或停掉整组执行（组内还没提交的步骤）。 */
export type CanvasTrayStop =
  | { kind: 'run'; runId: string }
  | { kind: 'queued'; submissionId: number }
  | { kind: 'group'; groupRunId: string };

/** 任务托盘里的一行：一个生成中或排队中的任务。只从现有状态派生，不另存。 */
export interface CanvasTrayTask {
  key: string;
  /** 点行跳到的节点：有结果节点时优先结果节点。 */
  nodeId: string;
  title: string;
  model: string | null;
  /** 与节点角标同一张表（排队第 N 位 / 生成中… / 停止中…）；前端队列项为「排队中」。 */
  label: string;
  queued: boolean;
  stopping: boolean;
  /** 计时起点：开始执行的时间，没有就用提交时间。 */
  startedAt: string | null;
  stop: CanvasTrayStop | null;
}

/** 结束时没全成的任务：失败或部分完成。留在托盘里直到用户看过。 */
export interface CanvasTrayIssue {
  runId: string;
  nodeId: string;
  title: string;
  model: string | null;
  partial: boolean;
  succeeded: number;
  failed: number;
}

const NODE_TYPE_LABELS: Record<string, string> = {
  text: '文本', image: '图片', video: '视频', audio: '音频', image_edit: '图片编辑',
};

export function canvasTrayNodeTitle(node: CanvasNode | undefined): string {
  if (!node) return '已删除的节点';
  return node.title.trim() || NODE_TYPE_LABELS[node.type] || '节点';
}

/** 生成中的排前面（按开始时间），排队的排后面（按队位）。同一个 run（局部修改的编辑节点与结果图）只算一行。 */
export function canvasTrayTasks(
  nodes: readonly CanvasNode[],
  runningNodeIds: readonly string[],
  queuedSubmissions: readonly CanvasQueuedSubmission[],
  groupRuns: ReadonlyMap<string, GroupRun> | undefined,
  jobsByRunId: ReadonlyMap<string, Job>,
  jobsByResultNodeId: ReadonlyMap<string, Job[]>,
): CanvasTrayTask[] {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const tasks = new Map<string, CanvasTrayTask>();
  for (const nodeId of runningNodeIds) {
    const node = byId.get(nodeId);
    if (!node) continue;
    const state = canvasNodeRunState(node, jobsByRunId, jobsByResultNodeId);
    const job = state.job;
    const runId = job?.canvas_run?.run_id ?? null;
    const key = runId ? `run:${runId}` : `node:${nodeId}`;
    const resultId = job?.canvas_run?.result_node_id;
    const target = resultId && byId.has(resultId) ? resultId : nodeId;
    if (tasks.has(key)) continue;
    tasks.set(key, {
      key,
      nodeId: target,
      title: canvasTrayNodeTitle(byId.get(target)),
      model: job?.model || null,
      label: state.label,
      queued: Boolean(job?.progress_phase?.startsWith('queued:')),
      stopping: Boolean(job?.cancel_requested_at),
      startedAt: job?.runner_started_at ?? job?.submitted_at ?? null,
      stop: runId ? { kind: 'run', runId } : null,
    });
  }
  for (const entry of queuedSubmissions) {
    const node = byId.get(entry.nodeId);
    if (!node) continue;
    const key = `queued:${entry.id}`;
    tasks.set(key, {
      key, nodeId: entry.nodeId, title: canvasTrayNodeTitle(node), model: null,
      label: '排队中', queued: true, stopping: false, startedAt: null,
      stop: { kind: 'queued', submissionId: entry.id },
    });
  }
  // 整体执行里还没轮到的步骤（尚未提交，没有任务）：停这一行就是停整组。
  for (const run of groupRuns?.values() ?? []) {
    if (run.status !== 'running') continue;
    for (const step of run.steps) {
      if (step.status !== 'pending' || step.job_id) continue;
      const node = byId.get(step.node_id);
      if (!node) continue;
      const key = `group:${run.run_id}:${step.node_id}`;
      tasks.set(key, {
        key, nodeId: step.node_id, title: canvasTrayNodeTitle(node), model: null,
        label: '组内排队', queued: true, stopping: false, startedAt: null,
        stop: { kind: 'group', groupRunId: run.run_id },
      });
    }
  }
  return [...tasks.values()].sort((a, b) => Number(a.queued) - Number(b.queued)
    || queueOrder(a) - queueOrder(b)
    || (a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
}

function queueOrder(task: CanvasTrayTask) {
  const position = /^排队第 (\d+) 位$/.exec(task.label)?.[1];
  return position ? Number(position) : task.queued ? Number.MAX_SAFE_INTEGER : 0;
}

/** 一个结束的任务成功、失败各几张（按候选计；没有候选的按一条算）。 */
export function canvasJobOutcome(job: Job): { succeeded: number; failed: number } {
  const candidates = job.canvas_run?.candidates ?? [];
  const succeeded = candidates.filter(candidate => candidate.status === 'succeeded').length;
  const failed = candidates.filter(candidate => candidate.status === 'failed').length;
  if (job.status === 'done') return { succeeded: succeeded || 1, failed: 0 };
  if (job.status === 'failed') return { succeeded, failed: failed || 1 };
  if (job.status === 'partial') return { succeeded, failed: failed || 1 };
  return { succeeded: 0, failed: 0 };
}

/** 托盘胶囊上的摘要：「N 个生成中」，有排队时补「· M 个排队」；只有排队时只说排队。 */
export function canvasTraySummary(tasks: readonly CanvasTrayTask[]): string {
  const queued = tasks.filter(task => task.queued).length;
  const running = tasks.length - queued;
  if (!running) return `${queued} 个排队`;
  return queued ? `${running} 个生成中 · ${queued} 个排队` : `${running} 个生成中`;
}

/** 有没全成的任务时的摘要：全失败「N 个失败」，有成功的「3 成功 · 1 失败」。 */
export function canvasTrayIssueSummary(issues: readonly CanvasTrayIssue[], succeeded: number): string {
  const failed = issues.reduce((sum, issue) => sum + issue.failed, 0);
  const ok = succeeded + issues.reduce((sum, issue) => sum + issue.succeeded, 0);
  return ok ? `${ok} 成功 · ${failed} 失败` : `${failed} 个失败`;
}

/** 已用时 mm:ss，超过一小时 h:mm:ss。 */
export function formatTrayElapsed(startedAt: string | null, now: number): string | null {
  const start = startedAt ? Date.parse(startedAt) : Number.NaN;
  if (Number.isNaN(start)) return null;
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  const pad = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  const clock = `${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
  return hours ? `${hours}:${clock}` : clock;
}

import type { GroupRun } from '@/api/canvasGroupRuns';
import { canvasNodeRunState } from '@/components/canvas/CanvasNodeRunStatus';
import type { CanvasNode } from '@/schema/canvas';
import type { Job } from '@/schema/jobs';

/** 还没拿到 run 的一次提交：排队等前一项落地，或正在保存 / 发送。各有提交 id，能逐项停止。 */
export interface CanvasSubmission {
  id: number;
  nodeId: string;
  phase: 'queued' | 'sending';
  stopped: boolean;
}

/** 这一行怎么停：服务端 run、停一次还没拿到 run 的提交、或停掉整组执行（组内还没提交的步骤）。 */
export type CanvasTrayStop =
  | { kind: 'run'; runId: string }
  | { kind: 'submission'; submissionId: number }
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

/** 一个结束的任务成功、失败、停止各几张。 */
export interface CanvasJobOutcome {
  succeeded: number;
  failed: number;
  stopped: number;
}

/** 结束时有失败的任务（整个失败，或部分失败）。留在托盘里直到用户看过。 */
export interface CanvasTrayIssue extends CanvasJobOutcome {
  runId: string;
  nodeId: string;
  title: string;
  model: string | null;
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
  submissions: readonly CanvasSubmission[],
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
  // 回执刚到、凭据还没收起的那一刻，同一节点已经有服务端任务行：交接给它，不重复列。
  const running = new Set(runningNodeIds);
  for (const entry of submissions) {
    const node = byId.get(entry.nodeId);
    if (!node || (entry.phase === 'sending' && running.has(entry.nodeId))) continue;
    const key = `submission:${entry.id}`;
    const queued = entry.phase === 'queued';
    tasks.set(key, {
      key, nodeId: entry.nodeId, title: canvasTrayNodeTitle(node), model: null,
      label: entry.stopped ? '停止中…' : queued ? '排队中' : '提交中…', queued, stopping: entry.stopped, startedAt: null,
      stop: { kind: 'submission', submissionId: entry.id },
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

/** 一个结束的任务成功、失败、停止各几张：按候选计；没有候选的整条按终态算一张。 */
export function canvasJobOutcome(job: Job): CanvasJobOutcome {
  const candidates = job.canvas_run?.candidates ?? [];
  const count = (status: string) => candidates.filter(candidate => candidate.status === status).length;
  // 任务已结束还挂着的候选，随整条任务的终态算：失败的算失败，停止的算停止。
  const unsettled = count('pending');
  const failedJob = job.status === 'failed' || job.status === 'partial';
  if (candidates.length) {
    return {
      succeeded: count('succeeded'),
      failed: count('failed') + (failedJob ? unsettled : 0),
      stopped: count('canceled') + (job.status === 'canceled' ? unsettled : 0),
    };
  }
  if (job.status === 'done' || job.status === 'partial') return { succeeded: 1, failed: 0, stopped: 0 };
  if (job.status === 'failed') return { succeeded: 0, failed: 1, stopped: 0 };
  return { succeeded: 0, failed: 0, stopped: 1 };
}

/** 托盘胶囊上的摘要：「N 个生成中」，有排队时补「· M 个排队」；只有排队时只说排队。 */
export function canvasTraySummary(tasks: readonly CanvasTrayTask[]): string {
  const queued = tasks.filter(task => task.queued).length;
  const running = tasks.length - queued;
  if (!running) return `${queued} 个排队`;
  return queued ? `${running} 个生成中 · ${queued} 个排队` : `${running} 个生成中`;
}

/** 有失败时的摘要（totals 是失败清单没看之前结束的全部任务）：只有失败「N 个失败」，
 *  否则逐项列「3 成功 · 1 失败」，有手动停止的再补「· 1 已停止」。 */
export function canvasTrayIssueSummary(totals: CanvasJobOutcome): string {
  if (!totals.succeeded && !totals.stopped) return `${totals.failed} 个失败`;
  return [
    totals.succeeded ? `${totals.succeeded} 成功` : '',
    `${totals.failed} 失败`,
    totals.stopped ? `${totals.stopped} 已停止` : '',
  ].filter(Boolean).join(' · ');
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

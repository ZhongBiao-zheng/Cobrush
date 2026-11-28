import { canvasNodeRunState } from '@/components/canvas/CanvasNodeRunStatus';
import type { CanvasNode } from '@/schema/canvas';
import type { Job } from '@/schema/jobs';

/** 任务托盘里的一行：一个生成中或排队中的节点。只从现有状态派生，不另存。 */
export interface CanvasTrayTask {
  nodeId: string;
  title: string;
  /** 服务端 run；前端提交队列里还没发出的项没有。 */
  runId: string | null;
  model: string | null;
  /** 与节点角标同一张表（排队第 N 位 / 生成中… / 停止中…）；前端队列项为「排队中」。 */
  label: string;
  queued: boolean;
  stopping: boolean;
  /** 计时起点：开始执行的时间，没有就用提交时间。 */
  startedAt: string | null;
}

const NODE_TYPE_LABELS: Record<string, string> = {
  text: '文本', image: '图片', video: '视频', audio: '音频', image_edit: '图片编辑',
};

export function canvasTrayNodeTitle(node: CanvasNode | undefined): string {
  if (!node) return '已删除的节点';
  return node.title.trim() || NODE_TYPE_LABELS[node.type] || '节点';
}

/** 生成中的排前面（按开始时间），排队的排后面（按队位）。 */
export function canvasTrayTasks(
  nodes: readonly CanvasNode[],
  runningNodeIds: readonly string[],
  queuedNodeIds: ReadonlySet<string>,
  jobsByRunId: ReadonlyMap<string, Job>,
  jobsByResultNodeId: ReadonlyMap<string, Job[]>,
): CanvasTrayTask[] {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const tasks: CanvasTrayTask[] = [];
  for (const nodeId of runningNodeIds) {
    const node = byId.get(nodeId);
    if (!node) continue;
    const state = canvasNodeRunState(node, jobsByRunId, jobsByResultNodeId);
    const job = state.job;
    tasks.push({
      nodeId,
      title: canvasTrayNodeTitle(node),
      runId: job?.canvas_run?.run_id ?? null,
      model: job?.model || null,
      label: state.label,
      queued: Boolean(job?.progress_phase?.startsWith('queued:')),
      stopping: Boolean(job?.cancel_requested_at),
      startedAt: job?.runner_started_at ?? job?.submitted_at ?? null,
    });
  }
  const running = new Set(runningNodeIds);
  for (const nodeId of queuedNodeIds) {
    if (running.has(nodeId)) continue;
    const node = byId.get(nodeId);
    if (!node) continue;
    tasks.push({
      nodeId, title: canvasTrayNodeTitle(node), runId: null, model: null,
      label: '排队中', queued: true, stopping: false, startedAt: null,
    });
  }
  return tasks.sort((a, b) => Number(a.queued) - Number(b.queued)
    || queueOrder(a) - queueOrder(b)
    || (a.startedAt ?? '').localeCompare(b.startedAt ?? ''));
}

function queueOrder(task: CanvasTrayTask) {
  const position = /^排队第 (\d+) 位$/.exec(task.label)?.[1];
  return position ? Number(position) : task.queued ? Number.MAX_SAFE_INTEGER : 0;
}

/** 托盘胶囊上的摘要：「N 个生成中」，有排队时补「· M 个排队」；只有排队时只说排队。 */
export function canvasTraySummary(tasks: readonly CanvasTrayTask[]): string {
  const queued = tasks.filter(task => task.queued).length;
  const running = tasks.length - queued;
  if (!running) return `${queued} 个排队`;
  return queued ? `${running} 个生成中 · ${queued} 个排队` : `${running} 个生成中`;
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

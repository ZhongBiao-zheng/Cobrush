import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { getCanvasDocument, listCanvasJobs } from '@/api/canvas';
import { HISTORY_CHANGED } from '@/api/history';
import { useSSE, type CanvasAgentEventPayload } from '@/hooks/useSSE';
import { acceptCanvasJobs, upsertCanvasJob } from '@/pages/canvasEditorModel';
import type { CanvasDocument } from '@/schema/canvas';
import type { Job } from '@/schema/jobs';

export interface CanvasJobSync {
  jobs: Job[];
  /** 服务端全量列表并进本地：首屏加载和兜底轮询都走它。 */
  acceptJobs: (remote: Job[]) => void;
  /** 本地刚提交 / 刚改过的一条 job，立刻可见，且让随后才回来的轮询结果不许把它盖回去。 */
  applyLocalJob: (job: Job) => void;
  /** 切项目时清掉「哪些 run / 候选已经并过文档」的记账。 */
  reset: () => void;
}

/** 画布出图记录的同步：SSE 通知 + 兜底轮询 + 出图结果并回文档。
 *
 *  抽出来的边界是「谁写 jobs」：epoch、已同步 run 的记账、轮询与 SSE 订阅，只有这里会碰。
 *  `mergeRunDocument` 反过来只写 document，由调用方给——所以这个 hook 不需要拿到画布文档的
 *  任何 state 或 ref。 */
export function useCanvasJobSync({
  projectId,
  mergeRunDocument,
  onError,
  onDocumentChanged,
  onLocksChanged,
  onCanvasAgent,
  refreshGroupRuns,
}: {
  projectId: string;
  mergeRunDocument: (remote: CanvasDocument, runIds: ReadonlySet<string>, nodeIds?: ReadonlySet<string>, groupResultIds?: ReadonlySet<string>) => void;
  onError: (message: string) => void;
  /** 本项目的画布文档在服务端落盘（含 Agent 改动）→ 带上新 revision；由编辑器决定重载还是提示。 */
  onDocumentChanged?: (revision: number | null) => void;
  /** 本画布的锁定变了（SSE canvas-locks-changed），以及 SSE 重连后补一次。 */
  onLocksChanged?: () => void;
  refreshGroupRuns?: () => void;
  /** 本项目画布 Agent 的会话事件；借这条常驻连接给 Agent 按钮的状态点用，不再另开一条 SSE。 */
  onCanvasAgent?: (data: CanvasAgentEventPayload) => void;
}): CanvasJobSync {
  const onCanvasAgentRef = useRef(onCanvasAgent);
  onCanvasAgentRef.current = onCanvasAgent;
  const onDocumentChangedRef = useRef(onDocumentChanged);
  onDocumentChangedRef.current = onDocumentChanged;
  const onLocksChangedRef = useRef(onLocksChanged);
  onLocksChangedRef.current = onLocksChanged;
  const [jobs, setJobs] = useState<Job[]>([]);
  // 每一次本地乐观写入都推进 epoch。轮询在发请求前拍下 epoch，响应落地时若 epoch 变了，
  // 说明这份列表已经落后于本地，只能并进去，不能整体赋值。见 acceptCanvasJobs。
  const jobsEpoch = useRef(0);
  const syncedTerminalRuns = useRef(new Set<string>());
  const syncedCandidateVersionIds = useRef(new Set<string>());

  const acceptJobs = useCallback((remote: Job[]) => {
    setJobs(current => acceptCanvasJobs(current, remote));
  }, []);

  const applyLocalJob = useCallback((job: Job) => {
    jobsEpoch.current += 1;
    setJobs(current => upsertCanvasJob(current, job));
  }, []);

  const reset = useCallback(() => {
    syncedTerminalRuns.current.clear();
    syncedCandidateVersionIds.current.clear();
  }, []);

  const hasRunningJobs = jobs.some(job => (
    job.namespace === 'canvas'
    && (job.status === 'pending' || job.status === 'pending_confirm')
  ));

  // 出图完成的通知走 SSE，轮询退成兜底。
  //
  // 画布 job 和角色 / Studio 的 job 在同一个 .runtime/jobs 目录下，watcher 早就在广播
  // job-changed 了，画布只是一直没订阅：以前最坏要等 1.2 秒才看见出图完成。
  // 轮询不能砍（#18 的教训，见 Studio 里那段注释）：系统代理的 TUN / 全局模式会把
  // 127.0.0.1 的流式响应整条缓冲，心跳也被憋住，浏览器永不 onerror、永不重连，SSE 成为
  // 唯一命脉时就是卡住不动。所以保留 pending 期间的定时全量拉取，只把间隔从 1.2s 放到 4s，
  // 与 Studio 一致。
  const requestJobSync = useRef<() => void>(() => undefined);

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      try {
        const epoch = jobsEpoch.current;
        const canvasJobs = await listCanvasJobs(projectId);
        if (cancelled) return;
        const completedRuns = canvasJobs.filter(job => (
          job.canvas_run
          && job.status !== 'pending'
          && job.status !== 'pending_confirm'
          && !syncedTerminalRuns.current.has(job.canvas_run.run_id)
        ));
        const jobsWithNewCandidateVersions = canvasJobs.filter(job => (
          job.canvas_run?.candidates.some(candidate => (
            candidate.status === 'succeeded'
            && candidate.version_id
            && !syncedCandidateVersionIds.current.has(candidate.version_id)
          ))
        ));
        const newCandidateVersionIds = jobsWithNewCandidateVersions.flatMap(job => (
          job.canvas_run?.candidates.flatMap(candidate => (
            candidate.status === 'succeeded'
            && candidate.version_id
            && !syncedCandidateVersionIds.current.has(candidate.version_id)
              ? [candidate.version_id]
              : []
          )) ?? []
        ));
        const runIdsToSync = new Set([
          ...completedRuns.map(job => job.canvas_run!.run_id),
          ...jobsWithNewCandidateVersions.map(job => job.canvas_run!.run_id),
        ]);
        if (hasRunningJobs && (completedRuns.length || newCandidateVersionIds.length)) {
          const remote = await getCanvasDocument(projectId);
          if (cancelled) return;
          // Multi-text slots keep their node IDs and have no active_run_id. Match
          // their new versions to the actual Job outputs, not unrelated idle nodes.
          const syncedJobs = [...completedRuns, ...jobsWithNewCandidateVersions];
          const syncedJobIds = new Set(syncedJobs.map(job => job.job_id));
          const outputVersionIds = new Set(newCandidateVersionIds);
          // 图层栈节点没有 current_version_id，产物挂在 base_version_id / layers 上，
          // 只能按 result_node_id 认领；普通节点仍按新版本匹配，不动既有合并语义。
          const layerStackResultNodeIds = syncedJobs
            .filter(job => job.params.layer_decomposition)
            .map(job => job.canvas_run!.result_node_id);
          // 副产物节点（分轨音轨、成品视频、字幕）由后端 finalize 直接建成普通节点，
          // 没有 active_run_id，也不在 candidates 里，按 version.origin.job_id 认领。
          const secondaryOutputNodeIds = remote.nodes.flatMap(node => {
            if (!('current_version_id' in node.data) || !node.data.current_version_id) return [];
            const version = remote.content_versions[node.data.current_version_id];
            return version?.origin.kind === 'job_output' && syncedJobIds.has(version.origin.job_id)
              ? [node.id]
              : [];
          });
          const resultNodeIds = new Set([
            ...layerStackResultNodeIds,
            ...secondaryOutputNodeIds,
            ...remote.nodes.flatMap(node => (
              'current_version_id' in node.data && outputVersionIds.has(node.data.current_version_id ?? '')
                ? [node.id] : []
            )),
          ]);
          const groupResultIds = new Set(syncedJobs
            .flatMap(job => job.canvas_run?.snapshot?.normalized_params?.group_run ? [job.canvas_run.result_node_id] : []));
          mergeRunDocument(remote, runIdsToSync, resultNodeIds, groupResultIds);
          for (const job of completedRuns) syncedTerminalRuns.current.add(job.canvas_run!.run_id);
          for (const versionId of newCandidateVersionIds) syncedCandidateVersionIds.current.add(versionId);
        }
        setJobs(current => (
          jobsEpoch.current === epoch ? canvasJobs : acceptCanvasJobs(current, canvasJobs)
        ));
      } catch (pollError) {
        if (!cancelled) onError((pollError as Error).message);
      }
    };
    // SSE 会成串地推（每写一个候选就是一次），这里合并：在跑就记一笔，跑完再补一次。
    let inFlight = false;
    let queued = false;
    const sync = async () => {
      if (inFlight) {
        queued = true;
        return;
      }
      inFlight = true;
      try {
        await poll();
      } finally {
        inFlight = false;
        if (queued && !cancelled) {
          queued = false;
          void sync();
        }
      }
    };
    // Idle canvases only refresh on an explicit history deletion or undo.
    window.addEventListener(HISTORY_CHANGED, sync);
    let timer: number | undefined;
    if (hasRunningJobs) {
      requestJobSync.current = sync;
      timer = window.setInterval(sync, 4000);
      void sync();
    }
    return () => {
      cancelled = true;
      requestJobSync.current = () => undefined;
      window.removeEventListener(HISTORY_CHANGED, sync);
      window.clearInterval(timer);
    };
  }, [hasRunningJobs, mergeRunDocument, onError, projectId]);

  const canvasJobIds = useMemo(
    () => new Set(jobs.filter(job => job.namespace === 'canvas').map(job => job.job_id)),
    [jobs],
  );

  // useSSE 每次 render 都把回调换到 ref 上，所以这里直接闭包捕获就是最新的一份。
  useSSE({
    // 常驻建连：Agent 经 MCP 改画布不经过浏览器，只有 canvas-document-changed 能让本页看见（#92）。
    enabled: true,
    onCanvasDocumentChanged: data => {
      if (data.project_id !== projectId) return;
      onDocumentChangedRef.current?.(typeof data.revision === 'number' ? data.revision : null);
      // Agent / MCP 在服务端发起的生成本页不认识它的 job：上面的 job-changed 会被跳过，没有在跑的
      // job 时轮询也没开，节点就一直不进「生成中」。发起生成必定改画布，借这个事件补拉一次列表，
      // 拉到新的 pending job 后 hasRunningJobs 变真，常规轮询接手。
      if (hasRunningJobs) {
        requestJobSync.current();
        return;
      }
      const epoch = jobsEpoch.current;
      listCanvasJobs(projectId).then(canvasJobs => {
        if (jobsEpoch.current !== epoch) return;
        setJobs(current => acceptCanvasJobs(current, canvasJobs));
      }, () => undefined);
    },
    onCanvasLocksChanged: data => {
      if (data.project_id === projectId) onLocksChangedRef.current?.();
    },
    onCanvasAgent: data => {
      if (data.project_id === projectId) onCanvasAgentRef.current?.(data);
    },
    onJobChanged: data => {
      // job-changed 是全局广播，角色出图和 Studio 出图也会进来。认得的才拉。
      if (data.job_id && !canvasJobIds.has(data.job_id)) return;
      requestJobSync.current();
    },
    // 重连后全量补一次：断连期间 / 队列满丢掉的事件靠这一下补齐。
    onGroupRunChanged: id => { if (id === projectId) refreshGroupRuns?.(); },
    onConnect: () => { requestJobSync.current(); refreshGroupRuns?.(); onLocksChangedRef.current?.(); },
  });

  return { jobs, acceptJobs, applyLocalJob, reset };
}

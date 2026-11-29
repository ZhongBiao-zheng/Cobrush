import { useEffect, useRef, useState } from 'react';
import { connectionFetch, useConnectionState } from '@/api/connection';
import { readServerEvents } from '@/api/sse';
import type { StudioAgentStep } from '@/schema/canvas';
import type { GatewayTask } from '@/api/gateway';
import type { TeamLibraryChangeEvent } from '@/schema/teamLibrary';

export interface JobChangedPayload {
  job_id?: string;
  status?: string;
}

export interface CanvasDocumentChangedPayload {
  project_id?: string;
  revision?: number | null;
}

/** 画布内置 Agent：delta=流式文字片段，tool=开始调用某个工具（text 为工具名），session=会话已落盘、应重新读取。 */
export interface CanvasAgentEventPayload {
  project_id?: string;
  session_id?: string;
  turn_id?: string;
  step?: StudioAgentStep;
  kind?: 'delta' | 'tool' | 'session' | 'plan' | 'step';
  text?: string;
}

interface UseSSEOptions {
  onGatewayTask?: (data: GatewayTask) => void;
  /** false 时整个 hook 不建连（compact 模式 / 不需要推送的页面）。 */
  enabled?: boolean;
  /** job-changed 事件携带 {job_id, status}（watcher 已在广播），定向更新用，不再扔掉 payload。 */
  onJobChanged?: (data: JobChangedPayload) => void;
  onGroupRunChanged?: (projectId: string) => void;
  /** 画布文档落盘（浏览器保存、Agent 经 MCP 改动都算）→ {project_id, revision}；只发回调，不触发全局刷新信号。 */
  onCanvasDocumentChanged?: (data: CanvasDocumentChangedPayload) => void;
  /** 画布锁定（locks.json）变化 → {project_id}；只发回调。 */
  onCanvasLocksChanged?: (data: { project_id?: string }) => void;
  /** 团队库索引有条目增删改（watcher 重扫后按 diff 逐条广播）；只发回调，不触发全局刷新信号。 */
  onTeamLibraryChanged?: (event: TeamLibraryChangeEvent) => void;
  /** 画布 Agent 会话的流式文字与落盘通知；只发回调，不触发全局刷新信号。 */
  onStudioAgent?: (data: CanvasAgentEventPayload) => void;
  onCanvasAgent?: (data: CanvasAgentEventPayload) => void;
  /** 连接（含重连）成功时回调 —— 全量刷新兜底，覆盖断连期间丢失的事件。 */
  onConnect?: (reconnected?: boolean) => void;
}

export function useSSE(options?: UseSSEOptions): number {
  const connection = useConnectionState();
  const [signal, setSignal] = useState(0);
  const enabled = options?.enabled ?? true;
  // 回调走 ref：每次 render 更新引用，effect 只建一次连接，不随回调变化重连。
  const onJobChangedRef = useRef(options?.onJobChanged);
  onJobChangedRef.current = options?.onJobChanged;
  const onCanvasDocumentChangedRef = useRef(options?.onCanvasDocumentChanged);
  onCanvasDocumentChangedRef.current = options?.onCanvasDocumentChanged;
  const onCanvasLocksChangedRef = useRef(options?.onCanvasLocksChanged);
  onCanvasLocksChangedRef.current = options?.onCanvasLocksChanged;
  const onTeamLibraryChangedRef = useRef(options?.onTeamLibraryChanged);
  onTeamLibraryChangedRef.current = options?.onTeamLibraryChanged;
  const onStudioAgentRef = useRef(options?.onStudioAgent);
  onStudioAgentRef.current = options?.onStudioAgent;
  const onCanvasAgentRef = useRef(options?.onCanvasAgent);
  onCanvasAgentRef.current = options?.onCanvasAgent;
  const onGatewayTaskRef = useRef(options?.onGatewayTask);
  onGatewayTaskRef.current = options?.onGatewayTask;
  const groupChanged = useRef(options?.onGroupRunChanged);
  groupChanged.current = options?.onGroupRunChanged;
  const needsResync = useRef(false);
  const onConnectRef = useRef(options?.onConnect);
  onConnectRef.current = options?.onConnect;

  useEffect(() => {
    if (!enabled || connection.phase !== 'ready') return;
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();

    async function connect() {
      if (closed) return;
      const bump = () => setSignal(s => s + 1);
      try {
        const response = await connectionFetch('/events', {
          headers: { Accept: 'text/event-stream' }, signal: controller.signal,
        });
        if (!response.ok || !response.body || !response.headers.get('Content-Type')?.startsWith('text/event-stream')) {
          throw new Error('事件连接不可用。');
        }
        if (closed) return;
        bump();
        onConnectRef.current?.(needsResync.current);
        needsResync.current = true;
        await readServerEvents(response.body, ({ event, data }) => {
          if (closed) return;
          if (['job-changed', 'image-added'].includes(event)) bump();
          if (event === 'gateway_task') {
            try { onGatewayTaskRef.current?.(JSON.parse(data) as GatewayTask); } catch { /* Polling resyncs. */ }
          }
          if (event === 'job-changed') {
            try { onJobChangedRef.current?.(JSON.parse(data) as JobChangedPayload); } catch { /* Index invalidation already ran. */ }
          }
          if (event === 'canvas-group-run-changed') {
            try { groupChanged.current?.(JSON.parse(data).project_id); } catch { /* Resync on reconnect. */ }
          }
          if (event === 'canvas-document-changed') {
            try { onCanvasDocumentChangedRef.current?.(JSON.parse(data) as CanvasDocumentChangedPayload); } catch { /* Malformed payload: the next save or reload resyncs. */ }
          }
          if (event === 'canvas-locks-changed') {
            try { onCanvasLocksChangedRef.current?.(JSON.parse(data) as { project_id?: string }); } catch { /* Resync on reconnect. */ }
          }
          if (event === 'studio-agent') {
            try { onStudioAgentRef.current?.(JSON.parse(data)); } catch { /* Polling resyncs. */ }
          }
          if (event === 'canvas-agent') {
            try { onCanvasAgentRef.current?.(JSON.parse(data) as CanvasAgentEventPayload); } catch { /* Malformed payload: polling while running resyncs. */ }
          }
          if (event === 'team-library-changed') {
            try { onTeamLibraryChangedRef.current?.(JSON.parse(data) as TeamLibraryChangeEvent); } catch { /* Malformed payload: a missed reminder is harmless. */ }
          }
        }, controller.signal);
      } catch { /* Reconnect only while this connection generation remains mounted. */ }
      if (!closed) {
        needsResync.current = true;
        timer = setTimeout(() => { void connect(); }, 3000);
      }
    }

    void connect();
    return () => { closed = true; clearTimeout(timer); controller.abort(); };
  }, [enabled, connection.phase, connection.generation]);

  return signal;
}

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

interface SSESubscriber {
  optionsRef: { current: UseSSEOptions | undefined };
  seenConnectRef: { current: boolean };
  bump: () => void;
  removed: boolean;
}

/**
 * 模块级单连接 SSE 多路复用中心：
 * 浏览器对本地 HTTP/1.1 同源只允许 6 条并发连接，首页/创作台保活、画布与 Agent 若各自建连，
 * 单标签就会占掉 3–4 条并发槽（多标签还会触发服务端 4 条上限 429）。
 * 这里把所有活跃的 useSSE 订阅者复用到唯一一条 `/events` 长连接上，最后一个订阅者卸载或连接代次变化时立即断开。
 */
const subscribers = new Set<SSESubscriber>();
let activeGeneration: number | null = null;
let activeController: AbortController | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let streamConnected = false;
let streamToken = 0;

function stopSharedStream() {
  streamToken += 1;
  streamConnected = false;
  activeGeneration = null;
  if (reconnectTimer !== undefined) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  if (activeController) {
    const controller = activeController;
    activeController = null;
    controller.abort();
  }
}

function dispatchSharedEvent(event: string, data: string) {
  const shouldBump = event === 'job-changed' || event === 'image-added';
  let parsed: unknown = null;
  let parseAttempted = false;
  let parseOk = false;
  const parsePayload = () => {
    if (!parseAttempted) {
      parseAttempted = true;
      try {
        parsed = JSON.parse(data);
        parseOk = true;
      } catch {
        parseOk = false;
      }
    }
    return parseOk ? parsed : undefined;
  };

  for (const sub of Array.from(subscribers)) {
    if (sub.removed) continue;
    const opts = sub.optionsRef.current;
    if (shouldBump) sub.bump();
    if (event === 'gateway_task' && opts?.onGatewayTask) {
      const payload = parsePayload();
      if (payload !== undefined) opts.onGatewayTask(payload as GatewayTask);
    } else if (event === 'job-changed' && opts?.onJobChanged) {
      const payload = parsePayload();
      if (payload !== undefined) opts.onJobChanged(payload as JobChangedPayload);
    } else if (event === 'canvas-group-run-changed' && opts?.onGroupRunChanged) {
      const payload = parsePayload() as { project_id?: string } | undefined;
      if (payload?.project_id !== undefined) opts.onGroupRunChanged(payload.project_id);
    } else if (event === 'canvas-document-changed' && opts?.onCanvasDocumentChanged) {
      const payload = parsePayload();
      if (payload !== undefined) opts.onCanvasDocumentChanged(payload as CanvasDocumentChangedPayload);
    } else if (event === 'canvas-locks-changed' && opts?.onCanvasLocksChanged) {
      const payload = parsePayload();
      if (payload !== undefined) opts.onCanvasLocksChanged(payload as { project_id?: string });
    } else if (event === 'studio-agent' && opts?.onStudioAgent) {
      const payload = parsePayload();
      if (payload !== undefined) opts.onStudioAgent(payload as CanvasAgentEventPayload);
    } else if (event === 'canvas-agent' && opts?.onCanvasAgent) {
      const payload = parsePayload();
      if (payload !== undefined) opts.onCanvasAgent(payload as CanvasAgentEventPayload);
    } else if (event === 'team-library-changed' && opts?.onTeamLibraryChanged) {
      const payload = parsePayload();
      if (payload !== undefined) opts.onTeamLibraryChanged(payload as TeamLibraryChangeEvent);
    }
  }
}

function startSharedStream(generation: number) {
  stopSharedStream();
  activeGeneration = generation;
  const token = streamToken;

  async function connect() {
    if (token !== streamToken || subscribers.size === 0) return;
    const controller = new AbortController();
    activeController = controller;
    try {
      const response = await connectionFetch('/events', {
        headers: { Accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (!response.ok || !response.body || !response.headers.get('Content-Type')?.startsWith('text/event-stream')) {
        throw new Error('事件连接不可用。');
      }
      if (token !== streamToken || subscribers.size === 0) return;
      streamConnected = true;
      for (const sub of Array.from(subscribers)) {
        if (sub.removed) continue;
        const reconnected = sub.seenConnectRef.current;
        sub.seenConnectRef.current = true;
        sub.bump();
        sub.optionsRef.current?.onConnect?.(reconnected);
      }
      await readServerEvents(response.body, ({ event, data }) => {
        if (token !== streamToken) return;
        dispatchSharedEvent(event, data);
      }, controller.signal);
    } catch {
      /* Reconnect only while this shared stream token remains active. */
    }
    if (activeController === controller) activeController = null;
    streamConnected = false;
    if (token === streamToken && subscribers.size > 0) {
      for (const sub of subscribers) {
        sub.seenConnectRef.current = true;
      }
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        void connect();
      }, 3000);
    }
  }

  void connect();
}

export function useSSE(options?: UseSSEOptions): number {
  const connection = useConnectionState();
  const [signal, setSignal] = useState(0);
  const enabled = options?.enabled ?? true;
  // 回调与重连状态走 ref：每次 render 更新引用，共享连接不随回调变化重建，
  // 且 connection.generation 递增重连时保留 seenConnectRef，确保 onConnect(true) 正常补刷。
  const optionsRef = useRef<UseSSEOptions | undefined>(options);
  optionsRef.current = options;
  const seenConnectRef = useRef(false);

  useEffect(() => {
    if (!enabled || connection.phase !== 'ready') {
      if (connection.phase !== 'ready' && subscribers.size === 0) {
        stopSharedStream();
      }
      return;
    }

    const sub: SSESubscriber = {
      optionsRef,
      seenConnectRef,
      bump: () => setSignal(s => s + 1),
      removed: false,
    };
    subscribers.add(sub);

    if (activeGeneration !== connection.generation) {
      startSharedStream(connection.generation);
    } else if (streamConnected) {
      // 后加入的订阅者复用已就绪长连接时，补发一次初始 onConnect。
      queueMicrotask(() => {
        if (sub.removed || !streamConnected) return;
        const reconnected = sub.seenConnectRef.current;
        sub.seenConnectRef.current = true;
        sub.bump();
        sub.optionsRef.current?.onConnect?.(reconnected);
      });
    }

    return () => {
      sub.removed = true;
      subscribers.delete(sub);
      if (subscribers.size === 0) {
        stopSharedStream();
      }
    };
  }, [enabled, connection.phase, connection.generation]);

  return signal;
}

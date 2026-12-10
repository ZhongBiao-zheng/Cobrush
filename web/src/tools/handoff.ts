import { useSyncExternalStore } from 'react';
import type { ToolHandoffOrigin, ToolHandoffPayload } from './registry';

export interface ToolSessionState {
  docCount: number;
  hasUnsaved: boolean;
}

export interface ToolsWorkspaceState {
  activeToolId: string | null;
  mountedToolIds: readonly string[];
  pendingByTool: Readonly<Record<string, readonly ToolHandoffPayload[]>>;
  originByTool: Readonly<Record<string, ToolHandoffOrigin | null>>;
  sessionByTool: Readonly<Record<string, ToolSessionState>>;
  lastCanvasProjectId: string | null;
}

const LAST_CANVAS_KEY = 'atelier:tools:last-canvas-project';

function readStoredCanvasProjectId(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage.getItem(LAST_CANVAS_KEY) || null;
  } catch {
    return null;
  }
}

function writeStoredCanvasProjectId(projectId: string | null) {
  if (typeof window === 'undefined') return;
  try {
    if (projectId) window.sessionStorage.setItem(LAST_CANVAS_KEY, projectId);
    else window.sessionStorage.removeItem(LAST_CANVAS_KEY);
  } catch {
    // 隐私模式或存储受限时忽略。
  }
}

let state: ToolsWorkspaceState = {
  activeToolId: null,
  mountedToolIds: [],
  pendingByTool: {},
  originByTool: {},
  sessionByTool: {},
  lastCanvasProjectId: readStoredCanvasProjectId(),
};

const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

function setState(updater: (current: ToolsWorkspaceState) => ToolsWorkspaceState) {
  const next = updater(state);
  if (next === state) return;
  state = next;
  emit();
}

export function getToolsWorkspaceState(): ToolsWorkspaceState {
  return state;
}

export function subscribeToolsWorkspace(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useToolsWorkspaceState(): ToolsWorkspaceState {
  return useSyncExternalStore(subscribeToolsWorkspace, getToolsWorkspaceState, getToolsWorkspaceState);
}

export function mountTool(toolId: string) {
  setState(current => {
    const alreadyMounted = current.mountedToolIds.includes(toolId);
    if (alreadyMounted && current.activeToolId === toolId) return current;
    return {
      ...current,
      activeToolId: toolId,
      mountedToolIds: alreadyMounted ? current.mountedToolIds : [...current.mountedToolIds, toolId],
    };
  });
}

export function setActiveToolId(toolId: string | null) {
  setState(current => (current.activeToolId === toolId ? current : { ...current, activeToolId: toolId }));
}

export function unmountTool(toolId: string) {
  setState(current => {
    const remaining = current.mountedToolIds.filter(id => id !== toolId);
    const nextPending = { ...current.pendingByTool };
    delete nextPending[toolId];
    const nextOrigins = { ...current.originByTool };
    delete nextOrigins[toolId];
    const nextSessions = { ...current.sessionByTool };
    delete nextSessions[toolId];
    return {
      ...current,
      activeToolId: current.activeToolId === toolId ? (remaining[0] ?? null) : current.activeToolId,
      mountedToolIds: remaining,
      pendingByTool: nextPending,
      originByTool: nextOrigins,
      sessionByTool: nextSessions,
    };
  });
}

export function setToolOrigin(toolId: string, origin: ToolHandoffOrigin | null) {
  setState(current => ({
    ...current,
    originByTool: { ...current.originByTool, [toolId]: origin },
  }));
}

export function setToolSessionState(toolId: string, session: ToolSessionState) {
  const normalized: ToolSessionState = {
    docCount: Math.max(0, Math.floor(session.docCount)),
    hasUnsaved: Boolean(session.hasUnsaved),
  };
  setState(current => {
    const prev = current.sessionByTool[toolId];
    if (prev && prev.docCount === normalized.docCount && prev.hasUnsaved === normalized.hasUnsaved) {
      return current;
    }
    return {
      ...current,
      sessionByTool: { ...current.sessionByTool, [toolId]: normalized },
    };
  });
}

export function hasToolActiveDocument(toolId: string): boolean {
  return (state.sessionByTool[toolId]?.docCount ?? 0) > 0;
}

export function enqueueToolHandoff(
  toolId: string,
  payload: Omit<ToolHandoffPayload, 'id'>,
): string {
  const id = `handoff_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const entry: ToolHandoffPayload = { ...payload, id };
  setState(current => {
    const existing = current.pendingByTool[toolId] ?? [];
    const mounted = current.mountedToolIds.includes(toolId)
      ? current.mountedToolIds
      : [...current.mountedToolIds, toolId];
    const canvasProjectId = payload.origin.kind === 'canvas-image' || payload.origin.kind === 'canvas-layer-stack'
      ? payload.origin.projectId
      : current.lastCanvasProjectId;
    if (canvasProjectId !== current.lastCanvasProjectId) {
      writeStoredCanvasProjectId(canvasProjectId);
    }
    const existingOrigin = current.originByTool[toolId] ?? null;
    const nextOrigin = payload.mode === 'place' && existingOrigin ? existingOrigin : payload.origin;
    return {
      ...current,
      activeToolId: toolId,
      mountedToolIds: mounted,
      pendingByTool: { ...current.pendingByTool, [toolId]: [...existing, entry] },
      originByTool: { ...current.originByTool, [toolId]: nextOrigin },
      lastCanvasProjectId: canvasProjectId,
    };
  });
  return id;
}

export function takeToolHandoffs(toolId: string): ToolHandoffPayload[] {
  const queued = state.pendingByTool[toolId];
  if (!queued || queued.length === 0) return [];
  const items = [...queued];
  setState(current => {
    const nextPending = { ...current.pendingByTool };
    delete nextPending[toolId];
    return { ...current, pendingByTool: nextPending };
  });
  return items;
}

export function rememberLastCanvasProject(projectId: string | null) {
  if (!projectId) return;
  writeStoredCanvasProjectId(projectId);
  setState(current => (current.lastCanvasProjectId === projectId ? current : { ...current, lastCanvasProjectId: projectId }));
}

export function isToolMounted(toolId: string): boolean {
  return state.mountedToolIds.includes(toolId);
}

/** 测试隔离用：重置内存态。 */
export function resetToolsWorkspaceStateForTests() {
  state = {
    activeToolId: null,
    mountedToolIds: [],
    pendingByTool: {},
    originByTool: {},
    sessionByTool: {},
    lastCanvasProjectId: null,
  };
  emit();
}

import { requestJson } from './http';

export interface UpdateState {
  runtime_mode: 'source' | 'bundle' | 'legacy_bundle';
  current: string;
  status: 'idle' | 'checking' | 'preparing' | 'downloading' | 'verifying' | 'ready' | 'blocked' | 'error';
  to?: string;
  reason?: string;
  bytes?: number;
  /** 安装包总字节数（下载开始后才知道）与最近 2.5s 滑动窗口的下载速度（字节/秒）。 */
  total?: number;
  rate?: number;
  checked_at?: number;
  /** 已下好、可以切换的最新版。出了更新的版本后旧的不再提供，所以它和下载中的版本不会同时出现。 */
  ready?: string | null;
  /** 下载器确认过能下载的最新版。 */
  latest?: string;
  /** 最近丢弃的旧版本下载或已下好的旧版本，排障用。 */
  discarded?: { version: string; what: string; reason: string; at: number }[];
  maintenance: boolean;
  waiting: number;
  waiting_counts?: { jobs?: number; agents?: number; approvals?: number; gateway?: number };
  phase: 'idle' | 'waiting' | 'restarting';
  update_id?: string;
  restart_started_at?: number;
  service_mode: boolean;
  initializing?: boolean;
}
export interface UpdateResult {
  update_id: string;
  status: 'succeeded' | 'failed' | 'cancelled';
  from: string;
  to: string;
  reason: string;
  finished_at: string;
}
export interface UpdateNoteChange {
  kind: 'feat' | 'fix';
  text: string;
}
export interface UpdateNoteEntry {
  version: string;
  date: string;
  headline: string;
  changes: UpdateNoteChange[];
}
export interface UpdateNotes {
  available: boolean;
  from: string;
  to: string | null;
  total_versions: number;
  shown_versions: number;
  entries: UpdateNoteEntry[];
}
export const fetchUpdateState = () => requestJson<UpdateState>('/api/update/state', '读取更新状态', { signal: AbortSignal.timeout(5000) });
export const fetchUpdateNotes = (to?: string | null) => requestJson<UpdateNotes>(
  to ? `/api/update/notes?to=${encodeURIComponent(to)}` : '/api/update/notes',
  '读取更新内容',
  { signal: AbortSignal.timeout(5000) },
);
export const checkUpdate = () => requestJson<UpdateState>('/api/update/check', '检查更新', { method: 'POST' });
/** `to` 是用户在确认框里看到的版本；服务端已就绪的版本变了会回 409，不替用户换版本。 */
export const applyUpdate = (to: string) => requestJson<{ update_id: string; to: string }>('/api/update/apply', '更新', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to }),
});
export const cancelUpdate = () => requestJson<{ status: 'cancelled' }>('/api/update/cancel', '取消更新', { method: 'POST' });
export const fetchUpdateResult = (id: string) => requestJson<UpdateResult | null>(`/api/update/result?id=${encodeURIComponent(id)}`, '读取更新结果', { signal: AbortSignal.timeout(5000) });

/** Public identity probe must remain usable after the old session cookie expires. */
export async function probeUpdateInstance(): Promise<string> {
  const response = await fetch('/api/connection/status', {
    credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw new Error('服务尚未恢复');
  const status = await response.json();
  if (status.service !== 'game-atelier' || typeof status.instance_id !== 'string') throw new Error('服务尚未恢复');
  return status.instance_id;
}
export const updateNavigation = { reload: () => window.location.reload() };

const STORAGE_KEY = 'atelier:pending-update';
export interface PendingUpdate { id: string; instance: string; to: string; restartAt: number | null; service: boolean }
export function readPendingUpdate(): PendingUpdate | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null');
    return saved && typeof saved.id === 'string' && typeof saved.instance === 'string'
      && typeof saved.to === 'string' && (saved.restartAt === null || typeof saved.restartAt === 'number')
      ? saved : null;
  } catch { return null; }
}
export function savePendingUpdate(value: PendingUpdate | null) {
  if (value) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  else sessionStorage.removeItem(STORAGE_KEY);
}
export function updateRecoveryExpired(value: PendingUpdate): boolean {
  return value.restartAt !== null && Date.now() - value.restartAt > (value.service ? 7 : 5) * 60_000;
}

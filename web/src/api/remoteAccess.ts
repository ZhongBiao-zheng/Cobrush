import { requestJson } from './http';

/** Tailscale 远程访问（ADR-0051）：detected 表示本机已运行 Tailscale；url 只在监听器运行时给出。 */
export interface RemoteAccess {
  detected?: boolean;
  enabled: boolean;
  url: string | null;
  error: string | null;
}

export function fetchRemoteAccess(): Promise<RemoteAccess> {
  return requestJson<RemoteAccess>('/api/remote-access', '读取远程访问设置');
}

export function updateRemoteAccess(enabled: boolean): Promise<RemoteAccess> {
  return requestJson<RemoteAccess>('/api/remote-access', '保存远程访问设置', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
}

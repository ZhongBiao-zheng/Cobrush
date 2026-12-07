import { requestJson } from './http';

export type PermissionKind = 'path' | 'host';
export type PermissionAccess = 'read' | 'write' | 'network';

export interface PendingPermission {
  id: string;
  kind: PermissionKind;
  target: string;
  access: PermissionAccess;
  reason: string;
  requested_by: string;
  created_at: string;
}

export interface PermissionGrant {
  id: string;
  kind: PermissionKind;
  target: string;
  access: PermissionAccess;
  reason: string;
  approved_at: string;
}

export interface SecurityEvent {
  time: string;
  event: string;
  step: string;
  code: string;
  source_file: string;
}

export interface AgentPermissionsState {
  pending: PendingPermission[];
  grants: PermissionGrant[];
  recent_events: SecurityEvent[];
}

const base = '/api/agent-permissions';
const json = { 'Content-Type': 'application/json' };

export const fetchAgentPermissions = () =>
  requestJson<AgentPermissionsState>(base, '读取权限状态');

export const approveAgentPermission = (requestId: string) =>
  requestJson<AgentPermissionsState>(`${base}/pending/${encodeURIComponent(requestId)}/approve`, '批准权限', {
    method: 'POST',
    headers: json,
    body: '{}',
  });

export const denyAgentPermission = (requestId: string) =>
  requestJson<AgentPermissionsState>(`${base}/pending/${encodeURIComponent(requestId)}/deny`, '拒绝权限', {
    method: 'POST',
    headers: json,
    body: '{}',
  });

export const revokeAgentPermission = (grantId: string) =>
  requestJson<AgentPermissionsState>(`${base}/grants/${encodeURIComponent(grantId)}`, '撤销权限', {
    method: 'DELETE',
    headers: json,
  });

export function permissionAccessLabel(kind: PermissionKind, access: PermissionAccess): string {
  if (kind === 'host') return '外部域名';
  return access === 'write' ? '目录写入' : '目录读取';
}

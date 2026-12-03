import type { GatewayKeyCreate } from '@/schema/gatewayShares';
import { requestJson } from './http';
import type { KeyModel } from './keys';
import { publishGatewayConnected } from './gatewayEvents';

// gateway_keys.py: TOKEN_PREFIX + token_urlsafe(32).
export const GATEWAY_TOKEN_LENGTH = 47;

/** 局域网共享（ADR-0025）：本机作为网关的设置、网关密钥与用量；接入端测试连接与同步模型。 */
/** 额度周期按主机本机时区；每周从周一起算；none 不重置，从设额度起累计（第 7 批）。 */
export type QuotaPeriod = 'day' | 'week' | 'month' | 'none';
export interface GatewayQuota { cap_cny: number; period: QuotaPeriod; since?: string | null }
export interface QuotaStatus {
  period: QuotaPeriod;
  cap_cny: number;
  used_cny: number;
  reserved_cny: number;
  left_cny: number;
  resets_at: string | null;
}
/** 范围里的一个供应商：models 为 null 时是它的全部模型（含以后新增）。 */
export interface ScopeEntry { alias: string; models: string[] | null }
export interface GatewayKeyInput {
  name: string;
  role?: 'member' | 'admin';
  quota: GatewayQuota | null;
  /** null = 全部模型（所有供应商，含以后新增）。 */
  scope: ScopeEntry[] | null;
}
export interface GatewayKey extends GatewayKeyInput {
  id: string;
  created_at: string;
  revoked_at: string | null;
  quota_status: QuotaStatus | null;
  month_charged_cny: number;
  month_calls: number;
  last_used_at: string | null;
}
/** 旧主机（第 7 批前）的 /me 只回 limits；新主机两个都回。 */
export interface LegacyLimitStatus extends Omit<QuotaStatus, 'period' | 'resets_at'> {
  period: 'day' | 'week' | 'month';
  resets_at: string;
}
export interface GatewayMe {
  id?: string;
  role?: 'member' | 'admin';
  name: string;
  quota?: QuotaStatus | null;
  limits: LegacyLimitStatus[];
  month_charged_cny: number;
  month_calls: number;
}
export interface ScopeProviderModel {
  id: string; name: string; modality: 'image' | 'video' | 'audio' | 'text'; route_id: string | null;
}
export interface ScopeProvider { alias: string; display_name?: string | null; provider: string; enabled: boolean; models: ScopeProviderModel[] }
/** 旧主机回 {models, aliases}，没有 providers：界面据此提示先更新主机。 */
export interface GatewayOptions { providers?: ScopeProvider[] }

export interface GatewayState {
  enabled: boolean;
  port: number;
  name: string;
  default_name: string;
  keys: GatewayKey[];
  status: { running: boolean; port: number | null; error: string | null; addresses: string[] };
  /** gateway.json 读不出时的原因；此时 enabled=false、keys 为空，网关保持关闭。远程管理代理不返回。 */
  config_error?: string | null;
  /** 损坏后被移到 .runtime/gateway/quarantine/ 的任务文件数。 */
  quarantined_tasks?: number;
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function parseState(value: unknown): GatewayState {
  const state = value as Partial<GatewayState> | null;
  if (typeof state?.enabled !== 'boolean' || !Array.isArray(state.keys) || typeof state.status !== 'object') {
    throw new Error('读取团队网关失败：返回格式不对，重启本机服务后再试');
  }
  return state as GatewayState;
}

export function adminBase(alias: string) { return `/api/gateway/providers/${encodeURIComponent(alias)}/admin`; }
function gatewayBase(alias?: string) { return alias ? adminBase(alias) : '/api/gateway'; }

export async function fetchGateway(alias?: string): Promise<GatewayState> {
  if (alias) {
    const data = await requestJson<{ keys: GatewayKey[] }>(`${adminBase(alias)}/keys`, '读取中转成员');
    return { enabled: true, port: 0, name: alias, default_name: alias, keys: data.keys, status: { running: true, port: null, error: null, addresses: [] } };
  }
  return parseState(await requestJson<unknown>('/api/gateway', '读取团队网关'));
}

export type GatewayService = { state: 'unsupported' | 'not_installed' | 'needs_credentials' | 'installed' | 'unknown'; install_command: string | null };

export async function fetchGatewayService(): Promise<GatewayService> {
  return requestJson<GatewayService>('/api/gateway/service', '读取常驻服务状态');
}

/** 拉起提权 PowerShell 安装常驻服务（Windows，会弹 UAC）。 */
export async function installGatewayService(): Promise<void> {
  await requestJson<{ started: boolean }>('/api/gateway/service/install', '安装常驻服务', { method: 'POST' });
}

export async function updateGateway(patch: { enabled?: boolean; port?: number; name?: string }) {
  const state = parseState(await requestJson<unknown>('/api/gateway', '保存团队网关', {
    method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(patch),
  }));
  publishGatewayConnected();
  return state;
}

export async function createGatewayKey(payload: Omit<GatewayKeyCreate, 'role'> & { role?: GatewayKeyCreate['role'] }, alias?: string) {
  return requestJson<{ key: GatewayKey; token: string }>(`${gatewayBase(alias)}/keys`, '新建网关密钥', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(payload),
  });
}

export async function updateGatewayKey(id: string, patch: Partial<GatewayKeyInput>, alias?: string) {
  return requestJson<GatewayKey>(`${gatewayBase(alias)}/keys/${encodeURIComponent(id)}`, '修改网关密钥', {
    method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify(patch),
  });
}

/** Plaintext is available only on this machine, never through remote admin proxies. */
export async function revealGatewayKey(id: string) {
  return requestJson<{ token: string }>(`/api/gateway/keys/${encodeURIComponent(id)}/token`, '读取网关密钥');
}

export async function fetchGatewayOptions(alias?: string) {
  return requestJson<GatewayOptions>(`${gatewayBase(alias)}/options`, '读取网关模型与供应商');
}

export async function revokeGatewayKey(id: string, alias?: string) {
  return requestJson<GatewayKey>(`${gatewayBase(alias)}/keys/${encodeURIComponent(id)}/revoke`, '撤销网关密钥', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({}),
  });
}

export interface GatewayCheckResult {
  info: { name: string; version: string; protocol: number };
  models: KeyModel[];
}

/** 接入端：测试连接并取回网关的模型（带 via）。编辑已存的网关供应商时不填密钥、传 alias。 */
export async function checkGateway(payload: { base_url: string; access_key?: string; alias?: string }) {
  return requestJson<GatewayCheckResult>('/api/gateway/check', '连接团队网关', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(payload),
  });
}

export async function syncGatewayProvider(alias: string) {
  return requestJson<{ models: KeyModel[] }>(`/api/gateway/providers/${encodeURIComponent(alias)}/sync`, '同步网关模型', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({}),
  });
}


export interface GatewayTask {
  task_id: string; kind: 'image' | 'image_edit' | 'layer_split' | 'video' | 'audio' | 'text'; key_name: string; route_id: string;
  member_alias: string | null; member_trail: string[]; phase: string | null;
  status: 'pending' | 'running' | 'done' | 'failed' | 'canceled';
  created_at: string; updated_at: string; prompt: string | null; n: number;
  outputs: number; output_types: string[]; error: string | null; workflow_name?: string | null;
  /** 按幂等键取消、主机没收到提交时记的占位：没有路由、提示词与用量。旧主机不回这个字段。 */
  placeholder?: boolean;
}
export type GatewayMembers = import('@/schema/modelRouteStatus').ModelRouteMemberStatusResponse;
export async function fetchGatewayTasks(scope: 'active' | 'recent', alias?: string) {
  const body = await requestJson<{ tasks: GatewayTask[] }>(`${gatewayBase(alias)}/tasks?scope=${scope}`, '读取网关任务');
  return body.tasks;
}
export function gatewayOutputUrl(id: string, index: number) {
  return `/api/gateway/tasks/${encodeURIComponent(id)}/outputs/${index}`;
}
export function fetchGatewayMembers() {
  return requestJson<GatewayMembers>('/api/model-routes/member-status', '读取供应商状态');
}
export function restoreGatewayMember(modality: string, alias: string) {
  return requestJson<GatewayMembers>('/api/model-routes/member-status/restore', '恢复供应商', {
    method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ modality, alias }),
  });
}
export async function fetchGatewayProviderMe(alias: string): Promise<GatewayMe | null> {
  try { return await requestJson<GatewayMe | null>(`/api/gateway/providers/${encodeURIComponent(alias)}/me`, '读取额度'); }
  catch { return null; }
}

export const resetGatewayKey = (id: string, alias?: string) => requestJson<{key: GatewayKey; token: string}>(
  `${gatewayBase(alias)}/keys/${encodeURIComponent(id)}/reset`, '重置网关密钥', { method: 'POST' });

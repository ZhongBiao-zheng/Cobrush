import { rememberJimengModels } from '@/lib/jimengModelCaps';
import { ApiError, request, requestJson } from './http';
import type { ModelRouteMember } from './models';
export type ApiModality = 'image' | 'video' | 'audio' | 'llm' | string;
export type ModelModality = 'text' | 'image' | 'video' | 'audio';
export type ModelInputModality = 'text' | 'image' | 'video' | 'audio';

export interface KeyView {
  web_site?: string | null;
  alias: string;
  enabled?: boolean;
  is_default?: boolean;
  provider: string;
  cli_edition?: 'cn' | 'intl' | null;
  auth_mode?: 'key' | 'account' | null;
  auth_source?: 'codex-cli' | 'dreamina-cli' | null;
  base_url: string | null;
  billing_group?: string | null;
  access_key: string; // masked
  secret_key: null;
  capabilities: string[];
  models: KeyModel[];
  homepage_url?: string | null;
  docs_url?: string | null;
  api_key_url?: string | null;
  modalities?: ApiModality[];
  notes: string;
  created_at: string;
  /** 手动选的对话接口（ADR-0044）；没有 = 自动。 */
  text_protocol?: string | null;
  /** 自定义图标（I1）：`brand:<id>` 或 `file:<sha256>`；没有 = 按默认规则。 */
  icon?: string | null;
  /** 用户改的显示名；没有 = 显示 alias（alias 是身份键，不随改名变）。 */
  display_name?: string | null;
  /** 火山引擎费用中心只读 IAM Access Key ID 脱敏提示；未绑定时不存在。 */
  billing_access_key_hint?: string | null;
}

export interface KeyCreatePayload {
  alias: string;
  enabled?: boolean;
  provider: string;
  cli_edition?: 'cn' | 'intl' | null;
  auth_mode?: 'key' | 'account' | null;
  auth_source?: 'codex-cli' | 'dreamina-cli' | null;
  base_url?: string | null;
  billing_group?: string | null;
  access_key: string;
  secret_key?: string | null;
  capabilities: string[];
  models?: KeyModel[];
  homepage_url?: string | null;
  docs_url?: string | null;
  api_key_url?: string | null;
  modalities?: ApiModality[];
  notes?: string;
  /** 手动选的对话接口；null = 自动。只有自定义供应商可以选。 */
  text_protocol?: string | null;
  /** 自定义图标；PATCH 传 null = 恢复默认。 */
  icon?: string | null;
  /** 只用于 PATCH：显示名，null = 显示 alias。 */
  display_name?: string | null;
}

export interface KeyModel {
  max_n?: number;
  min_refs?: number;
  max_refs?: number;
  price_label?: string;
  reasoning_levels?: string[];
  workflow_inputs?: WorkflowInput[] | null;
  name: string;
  id: string;
  /** 模型级生成模态；缺省时按 key 级 modalities 兜底（见 modelModality）。 */
  modality?: ModelModality | null;
  /** 调用协议 id —— 四模态均由后端解析；不可解析时 null。 */
  protocol?: string | null;
  /** 模型可理解的输入模态；多模态文本能力只认明确声明。 */
  input_modalities?: ModelInputModality[];
  /** 只出现在「自动」虚拟供应商上：该模型路由组的成员，按出图顺序。 */
  members?: ModelRouteMember[];
  /** 只出现在局域网 Atelier 供应商上：网关那边该模型的成员快照，能力取交集、估价取第一个。 */
  via?: ModelRouteMember[];
  /** 服务端读盘标记：原来绑定的自定义接口已删除，模型不可用（只读，保存供应商时丢弃）。 */
  retired_interface?: boolean;
  /** 主机手设的每次调用价格（元 / 次）：没有同步价时用于估价与网关扣费。 */
  per_call_cny?: number | null;
  per_second_cny?: number | null;
  /** 文本模型的手设单价（元 / 百万 token，输入、输出各一个，两个都填才生效）：没有同步价时用。 */
  input_cny_per_m?: number | null;
  output_cny_per_m?: number | null;
  /** 视频没有可展示的每秒价，或其他模态缺少同步价时为 true。 */
  unpriced?: boolean;
  /** 服务端算出的只读标记：当前使用参考估算价（标 ≈），可由手填单价或上游精确同步价覆盖。 */
  price_approximate?: boolean;
  /** 服务端算出的只读标记：文本模型的协议调不了（ADR-0044）。只在为 true 时出现；前端不另抄协议表。 */
  text_unsupported?: boolean;
  /** 服务端给的只读标记：经中转站走 Gemini 格式、工具调用未经验证，不进 Agent（判据在后端 detect 一处）。 */
  agent_unverified?: boolean;
}

export interface WorkflowInput {
  id: string;
  label: string;
  type: 'prompt' | 'text' | 'int' | 'float' | 'boolean' | 'select' | 'seed' | 'image' | 'mask';
  node_id: string;
  class_type: string;
  field: string;
  default: string | number | boolean | null;
  min?: number | null;
  max?: number | null;
  step?: number | null;
  options: { value: string | number | boolean; label: string }[];
  required: boolean;
}

/** 模型分类的统一判定：模型级标注优先，未标注按 key 级 modalities 兜底。 */
export function modelModality(
  model: Pick<KeyModel, 'modality'> | undefined,
  key: { modalities?: ApiModality[] } | undefined,
): ModelModality {
  if (model?.modality) return model.modality;
  const km = key?.modalities ?? [];
  if (km.length === 1 && km[0] === 'video') return 'video';
  if (km.length === 1 && km[0] === 'audio') return 'audio';
  if (km.length === 1 && km[0] === 'llm') return 'text';
  return 'image';
}

/** 生成入口可选的供应商：已启用，且去掉原来绑定自定义接口、接口已删除的模型行。 */
export function generationKeys(keys: KeyView[]): KeyView[] {
  return keys.filter(key => key.enabled !== false).map(key => (
    key.models.some(model => model.retired_interface)
      ? { ...key, models: key.models.filter(model => !model.retired_interface) } : key));
}

// 控制台导航、网关状态和正文同时挂载。只合并同一轮同步读取，写入或重连后的刷新必须重新请求。
let keysRequest: Promise<{ keys: KeyView[] }> | null = null;
export function listKeys(): Promise<{ keys: KeyView[] }> {
  if (!keysRequest) {
    keysRequest = fetchKeys();
    queueMicrotask(() => { keysRequest = null; });
  }
  return keysRequest;
}

async function fetchKeys(): Promise<{ keys: KeyView[] }> {
  const data = await requestJson<{ keys: KeyView[] }>('/api/keys', '读取供应商列表');
  rememberJimengModels(data.keys);
  return data;
}

export function createAgyProvider() {
  return createKey({ alias: 'Gemini CLI（Antigravity）', provider: 'agy_cli', access_key: '', capabilities: [], modalities: ['llm'] });
}

export function createPippitProvider() {
  return createKey({ alias: '小云雀 CLI', provider: 'pippit_cli', access_key: '', capabilities: [], modalities: ['image', 'video'] });
}

export function createJimengProvider(intl = false) {
  return createKey({ alias: intl ? 'Dreamina 海外 CLI' : '即梦 CLI', ...(intl ? { cli_edition: 'intl' as const } : {}), provider: 'jimeng_cli', auth_source: 'dreamina-cli',
    access_key: '', capabilities: [], modalities: ['image', 'video'] });
}

export async function createKey(payload: KeyCreatePayload): Promise<{ alias: string }> {
  return requestJson<{ alias: string }>('/api/keys', `添加供应商「${payload.alias}」`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export async function patchKey(alias: string, patch: Partial<KeyCreatePayload>): Promise<void> {
  await request(`/api/keys/${encodeURIComponent(alias)}`, `修改供应商「${alias}」`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

export async function deleteKey(alias: string): Promise<void> {
  await request(`/api/keys/${encodeURIComponent(alias)}`, `删除供应商「${alias}」`, { method: 'DELETE' });
}

/** 供应商最近一次调用或测试连接的结果（`.runtime/provider-health.json`，SPEC A4）。 */
export interface ProviderHealth {
  at: string;
  ok: boolean;
  source: 'job' | 'test';
  error: string | null;
}

export function fetchKeyHealth(): Promise<Record<string, ProviderHealth>> {
  return requestJson<Record<string, ProviderHealth>>('/api/keys/health', '读取供应商状态');
}

export async function reportKeyHealth(alias: string, result: { ok: boolean; error: string | null }): Promise<void> {
  await request(`/api/keys/${encodeURIComponent(alias)}/health`, '记录检测结果', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(result),
  });
}

/** 额度查询（SPEC A3）：不支持或查询失败时 value 为 null。 */
export interface KeyBalance {
  value: number | null;
  unit: 'credits' | 'usd' | 'cny' | null;
  detail: string | null;
  at: string;
}

export function fetchKeyBalance(alias: string, refresh = false, signal?: AbortSignal): Promise<KeyBalance> {
  return requestJson<KeyBalance>(`/api/keys/${encodeURIComponent(alias)}/balance${refresh ? '?refresh=1' : ''}`, '查询额度',
    { cache: 'no-store', signal });
}

export interface VolcengineBillingResult {
  billing_access_key_hint: string | null;
  balance?: KeyBalance;
}

export function saveVolcengineBilling(
  alias: string,
  payload: { access_key_id: string; secret_access_key: string } | { reuse_jimeng: true },
): Promise<VolcengineBillingResult> {
  return requestJson<VolcengineBillingResult>(
    `/api/keys/${encodeURIComponent(alias)}/volcengine-billing`,
    '绑定火山余额密钥',
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
  );
}

export function deleteVolcengineBilling(alias: string): Promise<VolcengineBillingResult> {
  return requestJson<VolcengineBillingResult>(
    `/api/keys/${encodeURIComponent(alias)}/volcengine-billing`,
    '解绑火山余额密钥',
    { method: 'DELETE' },
  );
}

/** 按需取某个已存密钥的明文（编辑表单查看用）；列表/创建接口仍只回掩码。 */
export async function revealKey(alias: string): Promise<{ access_key: string }> {
  return requestJson<{ access_key: string }>(
    `/api/keys/${encodeURIComponent(alias)}/reveal`,
    `查看密钥「${alias}」明文`,
  );
}

/** 上游模型分类（后端 _classify_model 的瀑布结果）：
 * - `text` / `image` / `video` / `audio`：能直接当 modality 用
 * - `unknown`：认不出（协议词汇各厂自造，词表追不完）——**不等于垃圾**，要画师自己确认
 * - `3d`：3D 生成模型；当前不支持生成，只读显示，不能写进已启用模型
 * - `excluded`：明确不能生成上述内容，默认不返回，只在 include_all 逃生舱下出现 */
export type ModelCategory = 'text' | 'image' | 'video' | 'audio' | '3d' | 'unknown' | 'excluded';

/** 上游模型列表条目（/api/keys/models-preview 归一化结果）；modality null = 分类未定（见 category）。 */
export interface RemoteModel {
  id: string;
  name: string;
  modality: ModelModality | null;
  category: ModelCategory;
  protocol: string | null;
  input_modalities: ModelInputModality[];
}

export interface ModelsPreview {
  models: RemoteModel[];
  /** 上游去重后的模型总数（含被过滤掉的那些）。 */
  total: number;
  /** 判定为「不可生成」而未返回的条数；include_all 下恒为 0。 */
  excluded: number;
  /** 自定义供应商、对话接口为自动时的识别结果（ADR-0044 第 3 批）；不存进 KEY。 */
  detected?: { protocol: string | null; family: string; label: string | null; site_name?: string | null };
}

export async function previewModels(payload: {
  ollama?: boolean;
  alias?: string | null;
  provider?: string | null;
  base_url?: string | null;
  access_key?: string | null;
  /** 逃生舱：连判定为不可生成的模型也一并返回。 */
  include_all?: boolean;
  /** 表单上当前选的对话接口：Anthropic 按它的鉴权头列模型。 */
  text_protocol?: string | null;
}): Promise<ModelsPreview> {
  try {
    return await requestJson<ModelsPreview>('/api/keys/models-preview', '拉取模型列表', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    // 代理用 502 转述上游状态；本机找不到供应商别名也会返回 404，要保留它自己的原因。
    if (error instanceof ApiError && error.status === 502 && /^(?:上游|目录) (?:404|405)[:：]/.test(error.reason ?? '')) {
      throw new ApiError('这个供应商不提供模型列表，请手动添加', error);
    }
    throw error;
  }
}

export interface ChatGPTSubscriptionStatus {
  available: boolean;
  email: string | null;
  plan: string | null;
}

export interface ChatGPTSubscriptionTestResult extends ChatGPTSubscriptionStatus {
  ok: boolean;
  latency_ms: number | null;
  error: string | null;
  detail: string | null;
}

export function getChatGPTSubscription(): Promise<ChatGPTSubscriptionStatus> {
  return requestJson<ChatGPTSubscriptionStatus>('/api/subscriptions/chatgpt', '读取 Codex 登录状态', {
    cache: 'no-store',
  });
}

export function refreshChatGPTModels(alias: string) {
  return requestJson<{ count: number; hint: string | null }>(
    `/api/subscriptions/chatgpt/${encodeURIComponent(alias)}/models`, '刷新模型', { method: 'POST' },
  );
}

export function testChatGPTSubscription(): Promise<ChatGPTSubscriptionTestResult> {
  return requestJson<ChatGPTSubscriptionTestResult>('/api/subscriptions/chatgpt/test', '测试 ChatGPT 订阅连接', {
    method: 'POST',
    cache: 'no-store',
  });
}

export function refreshWorkBuddyModels(alias: string) {
  return requestJson<{ count: number }>(`/api/subscriptions/workbuddy/${encodeURIComponent(alias)}/models`, '测试 WorkBuddy 连接', { method: 'POST' });
}

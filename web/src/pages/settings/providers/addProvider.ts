/** 添加供应商的「验证并添加」（SPEC C1）：测试连接 → 拉模型 → 保存 → 写健康记录。验证失败不保存。 */
import { createKey, testChatGPTSubscription, reportKeyHealth, type KeyCreatePayload, type KeyModel, type ModelsPreview } from '@/api/keys';
import { probeKey } from '@/api/onboarding';
import { defaultIconUrl, fetchProviderIcon } from '@/api/providerIcons';
import { isLocalNetworkUrl } from '@/lib/localNetwork';
import { modelCatalog } from '@/lib/modelCatalog';
import { testProviderConnection } from '@/lib/providerConnectionTest';
import { defaultAliasBase, newProviderAlias, nextFreeAlias, reservedName, type FormIssue } from '../keyFormNaming';
import type { ProviderPreset } from '../providerPresets';
import { derivedModalities, rememberPreview, withTextInput } from './modelStore';

/** 新建时预选的模型：预置自带的照预置的写法选上；其余只预选认识的图片、视频模型。
 *  自己填地址的供应商不替用户预选（同名模型不代表同一套接口），返回 null。没有可选的也返回 null。 */
export function presetModelsFromPreview(preset: ProviderPreset, remote: ModelsPreview): KeyModel[] | null {
  if (preset.id === 'ollama') return remote.models.filter(model => model.modality === 'text').map(model => ({ ...model, modality: 'text' }));
  if (['gemini', 'xai', 'minimax', 'qwen', 'dashscope-intl', 'agnes', 'modelscope', 'modelscope-global'].includes(preset.id)) return preset.defaultModels;
  if (preset.id === 'custom') return null;
  const own = new Map(preset.defaultModels.map(model => [model.id, model]));
  const picked = remote.models.filter(model => own.has(model.id)
    || ((model.modality === 'image' || model.modality === 'video') && modelCatalog(model.id) !== undefined));
  if (!picked.length) return null;
  return picked.map((model): KeyModel => {
    const builtIn = own.get(model.id);
    return builtIn?.modality === 'text' || (preset.id === 'seedream' && builtIn?.protocol === 'seedance') ? { ...builtIn }
      : { name: model.name, id: model.id, modality: model.modality, protocol: model.protocol, input_modalities: model.input_modalities };
  });
}

export class VerifyError extends Error {
  constructor(readonly issue: FormIssue) { super(issue.message); }
}
function fail(message: string, raw: string | null = null): never {
  throw new VerifyError({ message, raw, code: null });
}

export interface AddRequest {
  preset: ProviderPreset;
  baseUrl: string;
  accessKey: string;
  /** 已有供应商的 alias 与显示名：默认名据此递增编号。 */
  taken: ReadonlySet<string>;
}

/** 验证通过才保存；返回新供应商的 alias。 */
export async function verifyAndCreate({ preset, baseUrl, accessKey, taken }: AddRequest): Promise<string> {
  const url = baseUrl.trim();
  const key = accessKey.trim();
  const subscription = preset.value === 'chatgpt';
  const comfy = preset.value === 'comfyui';
  let models: KeyModel[] = [];
  let preview: ModelsPreview | null = null;
  // null = 没法验证（未支持的预置大多没有免费探针），不写健康记录，状态留「未检测」。
  let healthy: boolean | null = true;

  if (subscription) {
    const result = await testChatGPTSubscription();
    if (!result.available) fail(result.error ?? '请先在 Codex 里用 ChatGPT 登录');
    if (!result.ok) fail(result.error ?? '无法连接 ChatGPT，请检查网络或代理设置', result.detail);
    models = preset.defaultModels;
  } else if (preset.id === 'workbuddy-key') {
    if (!key) fail('填写密钥');
  } else if (preset.id === 'doubao-speech') {
    // 官方语音服务不提供 OpenAI 模型目录，合成会计费。添加时保留未检测状态。
    if (!key) fail('填写密钥');
    models = preset.defaultModels;
    healthy = null;
  } else if (preset.executable === false) {
    // 未支持的预置只存配置（SPEC C2）：不拉模型；能免费验密钥的验一下。
    if (!key) fail('填写密钥');
    const result = await probeKey(preset.id, key, url);
    if (result === 'invalid') fail('密钥无效');
    healthy = result === 'ok' ? true : null;
  } else {
    const ollama = preset.id === 'ollama' && isLocalNetworkUrl(url);
    if (!ollama && !comfy && !key) fail('填写密钥');
    const result = await testProviderConnection({ provider: preset.value, baseUrl: url, accessKey: comfy ? null : key,
      ...(ollama ? { ollama: true } : {}), textProtocol: preset.textProtocol ?? null });
    if (!result.ok) fail(result.message, result.raw);
    preview = result.ok ? result.preview : null;
    models = (preview && presetModelsFromPreview(preset, preview)) ?? (comfy ? [] : preset.defaultModels);
  }

  const name = nextFreeAlias(defaultAliasBase({ presetId: preset.id, presetLabel: preset.label, baseUrl: url,
    siteName: preview?.detected?.site_name }), taken, reservedName(preset.value, preset.label));
  const alias = newProviderAlias(name, preset.value, preset.label, taken);
  // 自己填地址的中转：站点 logo 作图标（同编辑表单的自动取图标），取不到就用默认。
  const icon = preset.id === 'custom'
    ? await fetchProviderIcon(defaultIconUrl(null, url)).then(result => result.icon, () => null) : null;
  // 预置里的空占位行（给完整表单手填用）不写进 KEY，同 KeyForm。
  const stored = models.filter(model => model.id.trim()).map((model): KeyModel => {
    const modality = model.modality ?? 'image';
    return { name: model.name.trim() || model.id, id: model.id, modality, protocol: model.protocol ?? null,
      input_modalities: withTextInput(modality, model.input_modalities) };
  });
  const payload: KeyCreatePayload = {
    alias,
    provider: preset.value,
    enabled: true,
    base_url: url || null,
    billing_group: preset.billingGroup ?? null,
    access_key: subscription || comfy ? '' : key,
    ...(subscription ? { auth_source: 'codex-cli' as const } : {}),
    ...(preset.id === 'workbuddy-key' ? { auth_mode: 'key' as const } : {}),
    secret_key: null,
    capabilities: ['portrait', 'promo', 'turnaround'],
    models: stored,
    homepage_url: preset.homepageUrl ?? null,
    docs_url: preset.docsUrl ?? null,
    api_key_url: preset.apiKeyUrl ?? null,
    modalities: preset.id === 'ollama' ? ['llm'] : derivedModalities(stored),
    notes: '',
    ...(preset.textProtocol ? { text_protocol: preset.textProtocol } : {}),
    ...(icon ? { icon } : {}),
  };
  const created = (await createKey(payload))?.alias ?? alias;
  // 详情页直接用这次拉到的列表，不再重拉。
  if (preview) rememberPreview(created, preview);
  if (healthy) await reportKeyHealth(created, { ok: true, error: null }).catch(() => undefined);
  return created;
}

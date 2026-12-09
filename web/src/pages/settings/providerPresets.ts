import { isLocalNetworkUrl } from '@/lib/localNetwork';
import type { KeyCreatePayload, KeyModel } from '@/api/keys';

export type ProviderKind = 'official' | 'relay' | 'custom' | 'team' | 'subscription' | 'local' | 'web';
type ApiModality = 'image' | 'video' | 'audio' | 'llm';

/** 渠道名：添加目录、编辑表单与列表第二行共用。 */
export const PROVIDER_KIND_LABELS: Record<ProviderKind, string> = {
  official: '官方',
  relay: '中转',
  custom: '自定义',
  team: '团队网关',
  subscription: '订阅',
  local: '本机',
  web: '网页账号',
};

/** One identity rule for presets, settings and generation controls. */
export function providerPresetId(key?: { provider?: string; web_site?: string | null; cli_edition?: string | null; auth_mode?: string | null; base_url?: string | null; homepage_url?: string | null } | null): string {
  if (key?.provider === 'web_account' && key.web_site) return 'web-' + key.web_site;
  if (key?.provider === 'workbuddy') return key.auth_mode === 'account' ? 'workbuddy-account' : 'workbuddy-key';
  if (key?.provider === 'jimeng_cli' && key.cli_edition === 'intl') return 'dreamina-intl';
  if (key?.provider && key.provider !== 'custom') return key.provider;
  try {
    const url = new URL(key?.base_url || '');
    const host = url.hostname;
    if ((url.port === '11434' || key?.homepage_url === 'https://ollama.com') && isLocalNetworkUrl(url.href)) return 'ollama';
    for (const [domain, id] of [['tu-zi.com', 'tuzi'], ['openai-hk.com', 'openai-hk'], ['api.anthropic.com', 'anthropic'],
      ['generativelanguage.googleapis.com', 'gemini'], ['api.deepseek.com', 'deepseek'], ['api.moonshot.cn', 'kimi'],
      ['api.moonshot.ai', 'kimi'], ['open.bigmodel.cn', 'zhipu'], ['dashscope.aliyuncs.com', 'qwen'], ['dashscope-intl.aliyuncs.com', 'dashscope-intl'],
      ['api.siliconflow.cn', 'siliconflow'], ['seedance.nz', 'zhenzhen'], ['klingai.com', 'kling'], ['vidu.cn', 'vidu'],
      ['vidu.com', 'vidu'], ['minimax.cn', 'minimax'], ['minimaxi.com', 'minimax'], ['minimax.io', 'minimax'],
      ['bfl.ai', 'bfl'], ['runwayml.com', 'runway'], ['lumalabs.ai', 'luma'], ['pixverse.ai', 'pixverse'],
      ['ideogram.ai', 'ideogram'], ['recraft.ai', 'recraft'], ['elevenlabs.io', 'elevenlabs'], ['fish.audio', 'fishaudio'],
      ['x.ai', 'xai'], ['tencentmaas.com', 'hunyuan'], ['fal.run', 'fal'], ['replicate.com', 'replicate'],
      ['302.ai', '302ai'], ['kie.ai', 'kie'], ['piapi.ai', 'piapi'], ['together.ai', 'together'], ['together.xyz', 'together'],
      ['runninghub.ai', 'runninghub'], ['runninghub.cn', 'runninghub-cn'], ['modelscope.cn', 'modelscope'],
      ['modelscope.ai', 'modelscope-global'], ['apihub.agnes-ai.com', 'agnes'], ['openspeech.bytedance.com', 'doubao-speech'],
      ['ppio.com', 'ppio'], ['moark.com', 'giteeai'], ['dmxapi.cn', 'dmxapi'], ['dmxapi.com', 'dmxapi']]) {
      if (host === domain || host.endsWith(`.${domain}`)) return id;
    }
  } catch { /* An unconfigured or invalid address is a custom provider. */ }
  return 'custom';
}


export interface ProviderPreset {
  webSite?: string;
  id: string;
  value: string;
  label: string;
  kind: ProviderKind;
  modalities: ApiModality[];
  homepageUrl?: string;
  docsUrl?: string;
  apiKeyUrl?: string;
  defaultBaseUrl?: string | null;
  defaultModels: KeyModel[];
  /** 对话接口固定的预置（ADR-0044）；不写 = 自动。 */
  textProtocol?: string;
  /** 聚合商的计费分组：不填就不计价，预置按首启引导里让用户选的分组预先填上。 */
  billingGroup?: string;
  /** 目录搜索额外认的词（中文名、产品名），不显示。 */
  searchAliases?: string[];
  /** 仓库里还没有这家的调用代码：可以保存密钥，不能拉模型、不能生成（目录标「未支持」）。缺省为可生成。 */
  executable?: boolean;
}

const dashscopeModels: KeyModel[] = [
  { id: 'qwen-plus', name: 'Qwen Plus', modality: 'text', protocol: 'openai-chat', input_modalities: ['text'] },
  { id: 'qwen-image-3.0', name: 'Qwen Image 3.0', modality: 'image', protocol: 'dashscope-image', input_modalities: ['text', 'image'] },
  { id: 'qwen-image-3.0-pro', name: 'Qwen Image 3.0 Pro', modality: 'image', protocol: 'dashscope-image', input_modalities: ['text', 'image'] },
  { id: 'wan2.7-image', name: '万相 2.7 Image', modality: 'image', protocol: 'dashscope-image', input_modalities: ['text', 'image'] },
  { id: 'qwen-audio-3.1-tts-flash', name: 'Qwen Audio 3.1 TTS Flash', modality: 'audio', protocol: 'dashscope-tts', input_modalities: ['text'] },
  { id: 'cosyvoice-v3.5-flash', name: 'CosyVoice 3.5 Flash', modality: 'audio', protocol: 'dashscope-tts', input_modalities: ['text'] },
];

const modelscopeModels: KeyModel[] = [
  { id: 'Qwen/Qwen-Image', name: 'Qwen-Image', modality: 'image', protocol: 'modelscope-image', input_modalities: ['text'] },
  { id: 'Tongyi-MAI/Z-Image-Turbo', name: 'Z-Image-Turbo', modality: 'image', protocol: 'modelscope-image', input_modalities: ['text'] },
  { id: 'black-forest-labs/FLUX.2-klein-4B', name: 'FLUX.2 Klein 4B', modality: 'image', protocol: 'modelscope-image', input_modalities: ['text', 'image'] },
  { id: 'Qwen/Qwen3.5-35B-A3B', name: 'Qwen3.5-35B-A3B', modality: 'text', protocol: 'openai-chat', input_modalities: ['text', 'image'] },
];

export const PROVIDER_PRESETS: ProviderPreset[] = [
  { id: 'runninghub', value: 'custom', label: 'RunningHub', kind: 'relay', modalities: ['image', 'video', 'llm'], homepageUrl: 'https://www.runninghub.ai', docsUrl: 'https://www.runninghub.ai/runninghub-api-doc-en/llms.txt', defaultBaseUrl: 'https://www.runninghub.ai', defaultModels: [] },
  { id: 'runninghub-cn', value: 'custom', label: 'RunningHub 国内站', kind: 'relay', modalities: ['image', 'video'], homepageUrl: 'https://www.runninghub.cn', defaultBaseUrl: 'https://www.runninghub.cn', defaultModels: [] },
  { id: 'modelscope', value: 'custom', label: 'ModelScope', kind: 'relay', modalities: ['image', 'video', 'llm'], textProtocol: 'openai-chat', homepageUrl: 'https://www.modelscope.cn', docsUrl: 'https://www.modelscope.cn/docs/model-service/API-Inference/intro.md', apiKeyUrl: 'https://modelscope.cn/my/myaccesstoken', defaultBaseUrl: 'https://api-inference.modelscope.cn', defaultModels: modelscopeModels },
  { id: 'modelscope-global', value: 'custom', label: 'ModelScope Global', kind: 'relay', modalities: ['image', 'video', 'llm'], textProtocol: 'openai-chat', docsUrl: 'https://www.modelscope.ai/docs/model-service/API-Inference/intro', defaultBaseUrl: 'https://api-inference.modelscope.ai', defaultModels: modelscopeModels },
  { id: 'agnes', value: 'custom', label: 'Agnes AI', kind: 'official', modalities: ['image', 'video', 'llm'], textProtocol: 'openai-chat', docsUrl: 'https://wiki.agnes-ai.com/llms.txt', defaultBaseUrl: 'https://apihub.agnes-ai.com/v1', defaultModels: [
    { id: 'agnes-image-2.5-flash', name: 'Agnes Image 2.5 Flash', modality: 'image', protocol: 'agnes-image', input_modalities: ['text', 'image'] },
    { id: 'agnes-video-2.5-flash', name: 'Agnes Video 2.5 Flash', modality: 'video', protocol: 'agnes-video', input_modalities: ['text', 'image', 'audio'] },
    { id: 'agnes-3.0-flash', name: 'Agnes 3.0 Flash', modality: 'text', protocol: 'openai-chat', input_modalities: ['text'] },
  ] },
  { id: 'doubao-speech', value: 'custom', label: '豆包语音', kind: 'official', modalities: ['audio'], docsUrl: 'https://docs.volcengine.com/docs/6561/1598757', defaultBaseUrl: 'https://openspeech.bytedance.com', defaultModels: [{ name: 'Seed TTS 2.0', id: 'seed-tts-2.0', modality: 'audio', protocol: 'ark-tts', input_modalities: ['text'] }] },
  { id: 'ollama', value: 'custom', label: 'Ollama', kind: 'local', modalities: ['llm'], textProtocol: 'openai-chat', homepageUrl: 'https://ollama.com', docsUrl: 'https://docs.ollama.com', defaultBaseUrl: 'http://127.0.0.1:11434/v1', defaultModels: [] },
  { id: 'comfyui', value: 'comfyui', label: 'ComfyUI', kind: 'local', modalities: ['image'], defaultBaseUrl: 'http://127.0.0.1:8188', defaultModels: [] },
  { id: 'openai', value: 'openai', label: 'OpenAI', kind: 'official', modalities: ['image', 'llm'], homepageUrl: 'https://platform.openai.com', docsUrl: 'https://platform.openai.com/docs', apiKeyUrl: 'https://platform.openai.com/api-keys', defaultBaseUrl: 'https://api.openai.com/v1', defaultModels: [{ name: 'GPT Image 1', id: 'gpt-image-1' }, { name: 'GPT 5', id: 'gpt-5', modality: 'text', protocol: 'openai-responses', input_modalities: ['text'] }] },
  { id: 'anthropic', value: 'custom', label: 'Anthropic', kind: 'official', modalities: ['llm'], homepageUrl: 'https://www.anthropic.com', docsUrl: 'https://platform.claude.com/docs', apiKeyUrl: 'https://platform.claude.com/settings/keys', defaultBaseUrl: 'https://api.anthropic.com', textProtocol: 'anthropic-messages', defaultModels: [{ name: 'Claude Sonnet 5.5', id: 'claude-sonnet-5-5', modality: 'text', protocol: 'anthropic-messages', input_modalities: ['text', 'image'] }] },
  // 第 3 批（ADR-0044）的六家对话模型预置：只给地址、鉴权方式与申请链接，默认模型留空（没用真实密钥核对过的 id
  // 不写死，「测试连接」拉真实列表）。通义没有模型列表接口，保留官方文档点名支持工具调用的 qwen-plus。
  { id: 'gemini', value: 'custom', label: 'Google Gemini', kind: 'official', modalities: ['llm', 'image', 'video'], homepageUrl: 'https://ai.google.dev', docsUrl: 'https://aistudio.google.com/docs/openai', apiKeyUrl: 'https://aistudio.google.com/apikey', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', defaultModels: [
    { name: 'Nano Banana 3', id: 'gemini-nano-banana-3', modality: 'image', protocol: 'gemini-interactions', input_modalities: ['text', 'image'] },
    { name: 'Gemini 3.1 Flash Image', id: 'gemini-3.1-flash-image', modality: 'image', protocol: 'gemini-interactions', input_modalities: ['text', 'image'] },
    { name: 'Gemini 3 Pro Image', id: 'gemini-3-pro-image', modality: 'image', protocol: 'gemini-interactions', input_modalities: ['text', 'image'] },
    { name: 'Nano Banana 2.1', id: 'gemini-nano-banana-2.1', modality: 'image', protocol: 'gemini-interactions', input_modalities: ['text', 'image'] },
    { name: 'Gemini Omni 1.2 Flash', id: 'gemini-omni-1.2-flash', modality: 'video', protocol: 'gemini-omni', input_modalities: ['text', 'image'] },
  ] },
  { id: 'deepseek', value: 'custom', label: 'DeepSeek', kind: 'official', modalities: ['llm'], docsUrl: 'https://api-docs.deepseek.com', apiKeyUrl: 'https://platform.deepseek.com/api_keys', defaultBaseUrl: 'https://api.deepseek.com', defaultModels: [] },
  { id: 'kimi', value: 'custom', label: 'Kimi', kind: 'official', modalities: ['llm'], docsUrl: 'https://platform.kimi.com/docs', apiKeyUrl: 'https://platform.kimi.com/console/api-keys', defaultBaseUrl: 'https://api.moonshot.cn/v1', defaultModels: [] },
  { id: 'zhipu', value: 'custom', label: '智谱', kind: 'official', modalities: ['llm'], homepageUrl: 'https://bigmodel.cn', docsUrl: 'https://docs.bigmodel.cn/cn/guide/start/quick-start', apiKeyUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys', defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4', defaultModels: [] },
  { id: 'qwen', value: 'custom', label: '阿里云百炼', searchAliases: ['通义', '百炼', 'DashScope', 'Qwen'], kind: 'official', modalities: ['llm', 'image', 'audio'], docsUrl: 'https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope', apiKeyUrl: 'https://bailian.console.aliyun.com/model/settings/api-key', defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', defaultModels: dashscopeModels },
  { id: 'dashscope-intl', value: 'custom', label: '阿里云百炼（新加坡）', searchAliases: ['通义', '百炼', 'DashScope', 'Qwen'], kind: 'official', modalities: ['llm', 'image', 'audio'], docsUrl: 'https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope', apiKeyUrl: 'https://bailian.console.aliyun.com/model/settings/api-key', defaultBaseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', defaultModels: dashscopeModels },
  { id: 'siliconflow', value: 'custom', label: '硅基流动', kind: 'relay', modalities: ['llm'], docsUrl: 'https://docs.siliconflow.cn/cn/userguide/quickstart', apiKeyUrl: 'https://cloud.siliconflow.cn/account/ak', defaultBaseUrl: 'https://api.siliconflow.cn/v1', defaultModels: [] },
  { id: 'seedream', value: 'seedream', label: 'Volcengine Ark', kind: 'official', modalities: ['image', 'video', 'audio', 'llm'], searchAliases: ['火山方舟', '火山引擎', '豆包'], homepageUrl: 'https://www.volcengine.com', docsUrl: 'https://www.volcengine.com/docs/82379/1399008', apiKeyUrl: 'https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey', defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3', defaultModels: [{ name: '图片 5.0', id: 'doubao-seedream-5-0-260128' }, { name: 'Seedance 2.0', id: 'doubao-seedance-2-0-260128', modality: 'video', protocol: 'seedance', input_modalities: ['text', 'image', 'video', 'audio'] }, { name: 'Seed Audio 1.5', id: 'doubao-seed-audio-1-5-261128', modality: 'audio', protocol: 'ark-audio' }, { name: '豆包 Seed 1.8', id: 'doubao-seed-1-8-251228', modality: 'text', protocol: 'openai-chat', input_modalities: ['text'] }] },
  // 12-03 起扩充的官方预置：地址与鉴权照 .scratch 核实表（官方文档 + 免费探针）。
  // executable: false 的这几家，现有 caller 只接中转站或完全没有，接入时按 docs/agents/model-onboarding.md 单独做。
  { id: 'kling', value: 'custom', label: '可灵', kind: 'official', modalities: ['video', 'image', 'audio'], executable: false, homepageUrl: 'https://klingai.com', docsUrl: 'https://klingai.com/document-api', apiKeyUrl: 'https://klingai.com/dev/api-key', defaultBaseUrl: 'https://api-beijing.klingai.com', defaultModels: [] },
  { id: 'vidu', value: 'custom', label: 'Vidu', kind: 'official', modalities: ['video', 'image', 'audio'], executable: false, homepageUrl: 'https://www.vidu.cn', docsUrl: 'https://platform.vidu.cn/docs', defaultBaseUrl: 'https://api.vidu.cn/ent/v2', defaultModels: [] },
  { id: 'minimax', value: 'custom', label: 'MiniMax', kind: 'official', modalities: ['llm', 'image', 'video', 'audio'], docsUrl: 'https://platform.minimax.cn/docs', apiKeyUrl: 'https://platform.minimax.cn/user-center/basic-information/interface-key', defaultBaseUrl: 'https://api.minimax.cn/v1', defaultModels: [
    { id: 'MiniMax-H3-Image', name: 'MiniMax H3 Image', modality: 'image', protocol: 'minimax-image', input_modalities: ['text', 'image'] },
    { id: 'MiniMax-H3', name: 'MiniMax H3', modality: 'video', protocol: 'minimax-video', input_modalities: ['text', 'image'] },
    { id: 'MiniMax-H3-Lite', name: 'MiniMax H3 Lite', modality: 'video', protocol: 'minimax-video', input_modalities: ['text', 'image'] },
    { id: 'speech-2.8-hd', name: 'MiniMax Speech 2.8 HD', modality: 'audio', protocol: 'minimax-t2a', input_modalities: ['text'] },
  ] },
  { id: 'xai', value: 'custom', label: 'xAI', kind: 'official', modalities: ['llm', 'image', 'video'], homepageUrl: 'https://x.ai', docsUrl: 'https://docs.x.ai', apiKeyUrl: 'https://console.x.ai/team/default/api-keys', defaultBaseUrl: 'https://api.x.ai/v1', defaultModels: [
    { id: 'grok-imagine-image-2.0', name: 'Grok Imagine Image 2.0', modality: 'image', protocol: 'xai-image', input_modalities: ['text', 'image'] },
    { id: 'grok-imagine-video-1.5', name: 'Grok Imagine Video 1.5', modality: 'video', protocol: 'xai-video', input_modalities: ['text', 'image'] },
    { id: 'grok-imagine-video-1.5-lite', name: 'Grok Imagine Video 1.5 Lite', modality: 'video', protocol: 'xai-video', input_modalities: ['text', 'image'] },
  ] },
  { id: 'hunyuan', value: 'custom', label: '腾讯混元', kind: 'official', modalities: ['llm'], homepageUrl: 'https://hunyuan.tencent.com', docsUrl: 'https://cloud.tencent.com/document/product/1823', apiKeyUrl: 'https://console.cloud.tencent.com/tokenhub/apikey', defaultBaseUrl: 'https://tokenhub.tencentmaas.com/v1', defaultModels: [] },
  { id: 'bfl', value: 'custom', label: 'Black Forest Labs', kind: 'official', modalities: ['image', 'video'], executable: false, homepageUrl: 'https://bfl.ai', docsUrl: 'https://docs.bfl.ai', defaultBaseUrl: 'https://api.bfl.ai/v1', defaultModels: [] },
  { id: 'runway', value: 'custom', label: 'Runway', kind: 'official', modalities: ['video', 'image', 'audio'], executable: false, homepageUrl: 'https://runway.com', docsUrl: 'https://docs.dev.runwayml.com', apiKeyUrl: 'https://dev.runway.com', defaultBaseUrl: 'https://api.dev.runwayml.com/v1', defaultModels: [] },
  { id: 'luma', value: 'custom', label: 'Luma AI', kind: 'official', modalities: ['image', 'video'], executable: false, homepageUrl: 'https://lumalabs.ai', docsUrl: 'https://docs.lumalabs.ai', apiKeyUrl: 'https://platform.lumalabs.ai', defaultBaseUrl: 'https://api.lumalabs.ai/dream-machine/v1', defaultModels: [] },
  { id: 'pixverse', value: 'custom', label: 'PixVerse', kind: 'official', modalities: ['video', 'image', 'audio'], executable: false, homepageUrl: 'https://pixverse.ai', docsUrl: 'https://docs.platform.pixverse.ai', apiKeyUrl: 'https://platform.pixverse.ai', defaultBaseUrl: 'https://app-api.pixverse.ai', defaultModels: [] },
  { id: 'ideogram', value: 'custom', label: 'Ideogram', kind: 'official', modalities: ['image', 'video'], executable: false, homepageUrl: 'https://ideogram.ai', docsUrl: 'https://developer.ideogram.ai', defaultBaseUrl: 'https://api.ideogram.ai', defaultModels: [] },
  { id: 'recraft', value: 'custom', label: 'Recraft', kind: 'official', modalities: ['image'], executable: false, homepageUrl: 'https://www.recraft.ai', docsUrl: 'https://www.recraft.ai/docs', apiKeyUrl: 'https://www.recraft.ai/app/api/api-keys', defaultBaseUrl: 'https://external.api.recraft.ai/v1', defaultModels: [] },
  { id: 'elevenlabs', value: 'custom', label: 'ElevenLabs', kind: 'official', modalities: ['audio'], executable: false, homepageUrl: 'https://elevenlabs.io', docsUrl: 'https://elevenlabs.io/docs', apiKeyUrl: 'https://elevenlabs.io/app/developers/api-keys', defaultBaseUrl: 'https://api.elevenlabs.io/v1', defaultModels: [] },
  { id: 'fishaudio', value: 'custom', label: 'Fish Audio', kind: 'official', modalities: ['audio'], executable: false, homepageUrl: 'https://fish.audio', docsUrl: 'https://docs.fish.audio', apiKeyUrl: 'https://fish.audio/app/api-keys/', defaultBaseUrl: 'https://api.fish.audio', defaultModels: [] },
  { id: 'tokendance', value: 'tokendance', label: 'TokenDance', kind: 'relay', modalities: ['image', 'video'], homepageUrl: 'https://tokendance.space', docsUrl: 'https://tokendance.space/docs/quickstart', apiKeyUrl: 'https://tokendance.space/keys', defaultBaseUrl: 'https://tokendance.space/gateway/v1', defaultModels: [{ name: 'Seedream 5.0 Lite', id: 'seedream-5.0-lite', modality: 'image', protocol: 'openai' }, { name: 'Seedream 5.0 Pro', id: 'seedream-5.0-pro', modality: 'image', protocol: 'ark' }, { name: 'Seedance 2.0', id: 'seedance-2.0', modality: 'video', protocol: 'seedance' }] },
  { id: 'openrouter', value: 'openrouter', label: 'OpenRouter', kind: 'relay', modalities: ['image', 'video'], homepageUrl: 'https://openrouter.ai', docsUrl: 'https://openrouter.ai/docs/quickstart', apiKeyUrl: 'https://openrouter.ai/settings/keys', defaultBaseUrl: 'https://openrouter.ai/api/v1', defaultModels: [{ name: 'GPT Image 2', id: 'openai/gpt-image-2', modality: 'image' }, { name: 'Google: Veo 3.1', id: 'google/veo-3.1', modality: 'video' }] },
  { id: 'evolink', value: 'evolink', label: 'EvoLink', kind: 'relay', modalities: ['image'], homepageUrl: 'https://evolink.ai', docsUrl: 'https://docs.evolink.ai', defaultBaseUrl: 'https://api.evolink.ai/v1', defaultModels: [{ name: 'Midjourney V8.2', id: 'mj-v8.2', modality: 'image', protocol: 'evolink' }, { name: 'Nano Banana 3', id: 'gemini-nano-banana-3', modality: 'image', protocol: 'evolink', input_modalities: ['text', 'image'] }] },
  { id: 'tuzi', value: 'custom', label: 'Tuzi', kind: 'relay', modalities: ['image', 'video', 'llm'], homepageUrl: 'https://tu-zi.com', apiKeyUrl: 'https://api.tu-zi.com', defaultBaseUrl: 'https://api.tu-zi.com', billingGroup: 'default', defaultModels: [{ name: 'GPT Image 2', id: 'gpt-image-2', modality: 'image' }, { name: 'Midjourney', id: 'mj_imagine', modality: 'image' }, { name: 'Gemini 3.1 Flash Lite', id: 'gemini-3.1-flash-lite', modality: 'text', protocol: 'openai-chat', input_modalities: ['text', 'image'] }] },
  { id: 'openai-hk', value: 'custom', label: 'OpenAI-HK', kind: 'relay', modalities: ['image', 'video', 'llm'], homepageUrl: 'https://www.openai-hk.com', apiKeyUrl: 'https://www.openai-hk.com/v3/ai', defaultBaseUrl: 'https://api.openai-hk.com', defaultModels: [{ name: 'GPT Image 2', id: 'gpt-image-2', modality: 'image' }] },
  // 贞贞工坊：New API 站点（12-03 /api/status 实测站名 ZhenZhen AI），和 Tuzi 一样走自定义 + 域名识别。
  { id: 'zhenzhen', value: 'custom', label: '贞贞工坊', kind: 'relay', modalities: ['image', 'video', 'audio', 'llm'], defaultBaseUrl: 'https://api.seedance.nz', defaultModels: [] },
  // DMXAPI：New API 站点（12-04 /api/status 实测 quota_per_unit 500000）。
  { id: 'dmxapi', value: 'custom', label: 'DMXAPI', kind: 'relay', modalities: ['llm', 'image', 'video', 'audio'], homepageUrl: 'https://www.dmxapi.cn', docsUrl: 'https://doc.dmxapi.cn', defaultBaseUrl: 'https://www.dmxapi.cn', defaultModels: [] },
  { id: '302ai', value: 'custom', label: '302.AI', kind: 'relay', modalities: ['llm'], homepageUrl: 'https://302.ai', docsUrl: 'https://doc.302.ai', defaultBaseUrl: 'https://api.302.ai/v1', defaultModels: [] },
  { id: 'together', value: 'custom', label: 'Together AI', kind: 'relay', modalities: ['llm'], homepageUrl: 'https://www.together.ai', docsUrl: 'https://docs.together.ai', apiKeyUrl: 'https://api.together.ai/settings/projects/~current/api-keys', defaultBaseUrl: 'https://api.together.ai/v1', defaultModels: [] },
  { id: 'ppio', value: 'custom', label: '派欧云', kind: 'relay', modalities: ['llm'], homepageUrl: 'https://ppio.com', docsUrl: 'https://ppio.com/docs', apiKeyUrl: 'https://ppio.com/settings/key-management', defaultBaseUrl: 'https://api.ppio.com/openai/v1', defaultModels: [] },
  { id: 'giteeai', value: 'custom', label: '模力方舟', kind: 'relay', modalities: ['llm'], homepageUrl: 'https://moark.com', docsUrl: 'https://moark.com/docs', apiKeyUrl: 'https://moark.com/dashboard/tokens', defaultBaseUrl: 'https://api.moark.com/v1', defaultModels: [] },
  { id: 'fal', value: 'custom', label: 'fal.ai', kind: 'relay', modalities: ['image', 'video', 'audio'], executable: false, homepageUrl: 'https://fal.ai', docsUrl: 'https://fal.ai/docs', apiKeyUrl: 'https://fal.ai/dashboard/keys', defaultBaseUrl: 'https://queue.fal.run', defaultModels: [] },
  { id: 'replicate', value: 'custom', label: 'Replicate', kind: 'relay', modalities: ['image', 'video', 'audio', 'llm'], executable: false, homepageUrl: 'https://replicate.com', docsUrl: 'https://replicate.com/docs', apiKeyUrl: 'https://replicate.com/account/api-tokens', defaultBaseUrl: 'https://api.replicate.com/v1', defaultModels: [] },
  { id: 'kie', value: 'custom', label: 'Kie.ai', kind: 'relay', modalities: ['image', 'video', 'audio', 'llm'], executable: false, homepageUrl: 'https://kie.ai', docsUrl: 'https://docs.kie.ai', apiKeyUrl: 'https://kie.ai/api-key', defaultBaseUrl: 'https://api.kie.ai', defaultModels: [] },
  { id: 'piapi', value: 'custom', label: 'PiAPI', kind: 'relay', modalities: ['image', 'video', 'audio', 'llm'], executable: false, homepageUrl: 'https://piapi.ai', docsUrl: 'https://piapi.ai/docs', apiKeyUrl: 'https://app.piapi.ai', defaultBaseUrl: 'https://api.piapi.ai', defaultModels: [] },
  { id: 'jimeng_cli', value: 'jimeng_cli', label: '即梦 CLI', kind: 'local', modalities: ['image', 'video'], defaultModels: [] },
  { id: 'agy_cli', value: 'agy_cli', label: 'Gemini CLI（Antigravity）', kind: 'local', modalities: ['llm'], defaultModels: [] },
  { id: 'pippit_cli', value: 'pippit_cli', label: '小云雀 CLI', kind: 'local', modalities: ['image', 'video'], defaultModels: [] },
  { id: 'dreamina-intl', value: 'jimeng_cli', label: 'Dreamina 海外 CLI', kind: 'local', modalities: ['image', 'video'], defaultModels: [] },
  { id: 'workbuddy-account', value: 'workbuddy', label: 'WorkBuddy 个人账号', kind: 'subscription', modalities: ['llm'], executable: false, defaultModels: [] },
  { id: 'workbuddy-key', value: 'workbuddy', label: 'WorkBuddy（Key / Token）', kind: 'subscription', modalities: ['llm'], defaultModels: [] },
  { id: 'chatgpt', value: 'chatgpt', label: 'ChatGPT（Codex 登录）', kind: 'subscription', modalities: ['image', 'llm'], defaultModels: [{ name: 'GPT Image', id: 'gpt-image-2', modality: 'image' }] },
  { id: 'custom', value: 'custom', label: '自定义', kind: 'custom', modalities: ['image'], defaultBaseUrl: '', defaultModels: [{ name: '', id: '' }] },
  // 局域网里另一台开了团队网关的 Atelier（ADR-0025）：模型由网关决定，连接后自动带回。
  { id: 'atelier', value: 'atelier', label: '团队网关', kind: 'team', modalities: ['image'], defaultBaseUrl: '', defaultModels: [] },
];

/** 从预设打开新建表单时的初始值（添加页与首启引导共用）。 */
export function presetInitial(preset: ProviderPreset, baseUrl = preset.defaultBaseUrl): Partial<KeyCreatePayload> {
  return {
    provider: preset.value, alias: preset.kind === 'custom' ? '' : preset.label,
    base_url: baseUrl, models: preset.defaultModels, modalities: preset.modalities,
    homepage_url: preset.homepageUrl, docs_url: preset.docsUrl, api_key_url: preset.apiKeyUrl,
    ...(preset.textProtocol ? { text_protocol: preset.textProtocol } : {}),
    ...(preset.billingGroup ? { billing_group: preset.billingGroup } : {}),
  };
}

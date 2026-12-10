import { modelModality, type KeyView } from '@/api/keys';
import type { CanvasModelChoice } from '@/components/canvas/CanvasGenerationControls';
import type { ThinkingLevel } from '@/lib/imageControlCaps';
import { imageSizeOptions } from '@/lib/imageSizeCatalog';

/** 与后端 openai_image._is_tokendance_gateway 同判据：只看 host，不看路径。 */
function isTokendanceGateway(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) return false;
  try {
    return new URL(baseUrl.trim()).host.toLowerCase().includes('tokendance');
  } catch {
    return false;
  }
}

function isGoogleGeminiHost(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) return false;
  try {
    return new URL(baseUrl.trim()).hostname.toLowerCase() === 'generativelanguage.googleapis.com';
  } catch {
    return false;
  }
}

function isModelScopeHost(baseUrl: string | null | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl.trim()).hostname.toLowerCase();
    return host === 'modelscope.cn' || host.endsWith('.modelscope.cn')
      || host === 'modelscope.ai' || host.endsWith('.modelscope.ai');
  } catch {
    return false;
  }
}

/** 支持图层拆分的 Seedream 模型族（归一化 id 子串）；与后端 openai_image.LAYER_DECOMPOSITION_FAMILIES 同步。 */
export const LAYER_DECOMPOSITION_FAMILIES = ['seedream-5-0-pro', 'seedream-5-0-flash', 'seedream-5-5'] as const;

/** 能设「最多图层」（Ark layer_decomposition_options.max_images）的模型族；与后端 LAYER_MAX_IMAGES_FAMILIES 同步。 */
const LAYER_MAX_IMAGES_FAMILIES = ['seedream-5-5'] as const;

/** 支持提示词驱动多图层输出的 Nano Banana 3 模型 id（归一后尾段）；与后端 NB3_LAYER_MODELS 同步。 */
const NB3_LAYER_MODELS = new Set(['gemini-nano-banana-3', 'nano-banana-3']);
const NB3_RELAY_PROVIDERS = new Set(['custom', 'openai', 'tokendance']);
const NB3_RELAY_PROTOCOLS = new Set<string | null | undefined>([null, undefined, 'openai', 'gemini-generate-content']);

/** 「最多图层」的可选值（含底图的总张数）；不选即厂商默认 30。 */
export const LAYER_MAX_IMAGES_OPTIONS = [10, 30, 60, 100] as const;
export const LAYER_MAX_IMAGES_DEFAULT = 30;

export type LayerDecompositionResolution = 'auto' | '1K' | '1.5K' | '2K' | '4K';

/** Nano Banana 3 图层拆分可选比例：默认 'auto'（跟随原图），其余与 NB3 原生 14 档比例一致。 */
export const LAYER_DECOMPOSITION_NB3_RATIOS: readonly string[] = [
  'auto',
  ...imageSizeOptions('gemini-nano-banana-3', 'custom', 'https://generativelanguage.googleapis.com').ratios,
];

/** Nano Banana 3 图层拆分思考等级：默认高（high），保持拆图精度不变。 */
export const LAYER_DECOMPOSITION_THINKING_LEVELS: readonly ThinkingLevel[] = ['minimal', 'medium', 'high'];
export const LAYER_DECOMPOSITION_DEFAULT_THINKING_LEVEL: ThinkingLevel = 'high';

function normalizedLayerModelId(modelId: string | null | undefined): string {
  return (modelId ?? '').split('/').pop()!.toLowerCase().replace(/[._]/g, '-');
}

export function isNanoBananaLayerModel(modelId: string | null | undefined): boolean {
  return NB3_LAYER_MODELS.has(normalizedLayerModelId(modelId));
}

export function supportsLayerMaxImages(modelId: string | null | undefined): boolean {
  const normalized = normalizedLayerModelId(modelId);
  return LAYER_MAX_IMAGES_FAMILIES.some(family => normalized.includes(family));
}

/** 该模型单次拆分最多输出几张（含底图）：Seedream 5.5 为 100，Nano Banana 3 为 6，Seedream 5.0 Pro / Flash 为 17。 */
export function layerDecompositionMaxOutputs(modelId: string | null | undefined): number {
  if (supportsLayerMaxImages(modelId)) return 100;
  if (isNanoBananaLayerModel(modelId)) return 6;
  return 17;
}

/** 拆分图层可选分辨率档位：Nano Banana 3 支持智能(2K)/1K/2K/4K；Seedream 支持智能/1K/1.5K/2K。 */
export function layerDecompositionResolutions(
  modelId: string | null | undefined,
): ReadonlyArray<LayerDecompositionResolution> {
  return isNanoBananaLayerModel(modelId) ? ['auto', '1K', '2K', '4K'] : ['auto', '1K', '1.5K', '2K'];
}

/** 图层拆分模型判据的 TS 版；Python 版是 openai_image.supports_layer_decomposition，改一边必须改另一边。
 *
 * 1) Seedream 5.0 Pro / Flash / 5.5 且实际走 Ark 协议（火山直连、已登记 protocol=ark，或词元跳动网关）；
 * 2) Nano Banana 3：Google 直连（gemini-interactions / generativelanguage.googleapis.com）、
 *    EvoLink（evolink）、OpenRouter（chat/completions 多图）、以及支持 Gemini generateContent 的中转渠道（如 Tuzi）。 */
export function supportsLayerDecomposition(
  key: Pick<KeyView, 'provider' | 'base_url'>,
  model: Pick<KeyView['models'][number], 'id' | 'protocol' | 'via'>,
): boolean {
  if (key.provider === 'atelier') {
    return Boolean(model.via?.length) && model.via!.every(member => supportsLayerDecomposition(
      { provider: member.provider, base_url: member.base_url },
      { id: member.model_id, protocol: member.protocol },
    ));
  }
  if (isNanoBananaLayerModel(model.id)) {
    if (key.provider === 'evolink') return !model.protocol || model.protocol === 'evolink';
    if (key.provider === 'openrouter') return !model.protocol || model.protocol === 'openrouter' || model.protocol === 'openai';
    if (model.protocol === 'gemini-interactions' || isGoogleGeminiHost(key.base_url)) return true;
    return NB3_RELAY_PROVIDERS.has(key.provider)
      && Boolean(key.base_url?.trim())
      && !isModelScopeHost(key.base_url)
      && NB3_RELAY_PROTOCOLS.has(model.protocol);
  }
  if (key.provider === 'openrouter') return false;
  const normalized = normalizedLayerModelId(model.id);
  if (!LAYER_DECOMPOSITION_FAMILIES.some(family => normalized.includes(family))) return false;
  if (key.provider === 'seedream') return true;
  const protocol = model.protocol
    ?? ((key.provider === 'tokendance' || isTokendanceGateway(key.base_url)) ? 'ark' : null);
  return protocol === 'ark';
}

export function layerDecompositionModelChoices(keys: KeyView[]): CanvasModelChoice[] {
  return keys.flatMap(key => key.models
    .filter(model => modelModality(model, key) === 'image' && supportsLayerDecomposition(key, model))
    .map(model => ({ key, model })));
}

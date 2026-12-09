import { modelModality, type KeyView } from '@/api/keys';
import type { CanvasModelChoice } from '@/components/canvas/CanvasGenerationControls';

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

/** 支持图层拆分的 Seedream 模型族（归一化 id 子串）；与后端 openai_image.LAYER_DECOMPOSITION_FAMILIES 同步。 */
export const LAYER_DECOMPOSITION_FAMILIES = ['seedream-5-0-pro', 'seedream-5-0-flash', 'seedream-5-5'] as const;

/** 能设「最多图层」（Ark layer_decomposition_options.max_images）的模型族；与后端 LAYER_MAX_IMAGES_FAMILIES 同步。 */
const LAYER_MAX_IMAGES_FAMILIES = ['seedream-5-5'] as const;

/** 「最多图层」的可选值（含底图的总张数）；不选即厂商默认 30。 */
export const LAYER_MAX_IMAGES_OPTIONS = [10, 30, 60, 100] as const;
export const LAYER_MAX_IMAGES_DEFAULT = 30;

function normalizedLayerModelId(modelId: string | null | undefined): string {
  return (modelId ?? '').split('/').pop()!.toLowerCase().replace(/[._]/g, '-');
}

export function isNanoBananaLayerModel(modelId: string | null | undefined): boolean {
  return normalizedLayerModelId(modelId) === 'gemini-nano-banana-3';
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

/** 拆分图层可选分辨率档位：Nano Banana 3 无 1.5K 档（后端把智能与 1.5K 映射到 2K）。 */
export function layerDecompositionResolutions(
  modelId: string | null | undefined,
): ReadonlyArray<'auto' | '1K' | '1.5K' | '2K'> {
  return isNanoBananaLayerModel(modelId) ? ['auto', '1K', '2K'] : ['auto', '1K', '1.5K', '2K'];
}

/** 图层拆分模型判据的 TS 版；Python 版是 openai_image.supports_layer_decomposition，改一边必须改另一边。
 *
 * 1) Seedream 5.0 Pro / Flash / 5.5 且实际走 Ark 协议（火山直连、已登记 protocol=ark，或词元跳动网关）；
 * 2) Nano Banana 3 且走 Google 直连（gemini-interactions / generativelanguage.googleapis.com）或 EvoLink（evolink）；
 *    OpenRouter 仅单图输出，不支持图层拆分。 */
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
    if (key.provider === 'openrouter') return false;
    if (key.provider === 'evolink') return !model.protocol || model.protocol === 'evolink';
    return model.protocol === 'gemini-interactions' || isGoogleGeminiHost(key.base_url);
  }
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

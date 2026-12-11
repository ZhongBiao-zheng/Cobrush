import catalog from '../../../src/character_workflow/image_size_catalog.json';
import { normalizedModelId } from './modelFamily';
import type { Resolution } from './studioSize';

export function dashscopeImageSpec(id?: string | null) {
  return (catalog.dashscope as Record<string, { count: number; refs: number }>)[id ?? ''];
}

export interface EvolinkImageSpec {
  ratios: string[];
  resolutions: Resolution[];
  refs: number;
  count: number;
}

export function evolinkImageSpec(id?: string | null): EvolinkImageSpec | undefined {
  const table = (catalog as { evolink_image?: Record<string, EvolinkImageSpec> }).evolink_image;
  return table?.[id ?? ''];
}

export interface ImageSizeOptions {
  ratios: string[];
  resolutions: Resolution[];
}

/** Sizing only: do not infer reference limits, quality or transport from Gemini aliases. */
export function isNanoImageSizeModel(model?: string | null): boolean {
  const id = normalizedModelId(model).replace(/\./g, '-');
  return id.includes('nano-banana') || /^gemini-.*-image(?:-|$)/.test(id);
}

export function imageSizeOptions(model?: string | null, provider?: string | null, baseUrl?: string | null): ImageSizeOptions {
  if (provider === 'openrouter') {
    const options = (catalog.openrouter as Record<string, ImageSizeOptions>)[model ?? ''];
    return options ?? { ratios: catalog.legacy_ratios, resolutions: [] };
  }
  if (provider === 'evolink') {
    const spec = evolinkImageSpec(model);
    if (spec) return { ratios: spec.ratios, resolutions: spec.resolutions };
  }
  let host = '';
  try { host = new URL(baseUrl ?? '').hostname.toLowerCase(); } catch { /* Unconfigured channel. */ }
  if (host === 'api.x.ai' && /^grok-imagine-image(?:-2\.0)?$/.test(model ?? '')) return { ratios: [], resolutions: [] };
  if (provider === 'custom' && /^minimax-h3-image(?:-highspeed)?$/i.test(model ?? '')) {
    return { ratios: catalog.common_ratios, resolutions: ['1K', '2K', '4K'] };
  }
  if (['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'].includes(host) && dashscopeImageSpec(model)) {
    return { ratios: Object.keys(catalog.wan26_sizes), resolutions: model === 'wan2.6-t2i' ? ['1K'] : ['2K'] };
  }
  if (host === 'apihub.agnes-ai.com' && /^agnes-image-2\.(0|1|5)-flash$/.test(model ?? '')) return catalog.agnes as ImageSizeOptions;
  if (host === 'generativelanguage.googleapis.com') {
    const native = (catalog.gemini_native as Record<string, ImageSizeOptions>)[(model ?? '').replace(/^models\//, '')];
    if (native) return native;
  }
  const normalized = normalizedModelId(model).replace(/\./g, '-');
  if ((host === 'tu-zi.com' || host.endsWith('.tu-zi.com')
    || host === 'openai-hk.com' || host.endsWith('.openai-hk.com'))
    && (normalized === 'gemini-nano-banana-3' || normalized === 'nano-banana-3')) {
    return (catalog.gemini_native as Record<string, ImageSizeOptions>)['gemini-nano-banana-3'];
  }
  const hk = host === 'openai-hk.com' || host.endsWith('.openai-hk.com');
  return { ratios: hk && isNanoImageSizeModel(model) ? catalog.hk_nano_ratios : catalog.common_ratios, resolutions: [] };
}

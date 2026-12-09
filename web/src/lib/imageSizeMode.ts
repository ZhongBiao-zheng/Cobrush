import type { JobParams } from '@/schema/jobs';
import { imageControlCaps, type ImageControlCaps } from './imageControlCaps';
import { imageFamily } from './modelFamily';
import { defaultResolution, normalizeImagePixelSize, studioSizeFor, type Resolution } from './studioSize';

export function imageSizeMode(params: JobParams): 'auto' | 'ratio' | 'custom' {
  return params.size_mode ?? (params.size === 'auto' ? 'auto' : 'ratio');
}

/** Missing sizing fields mean a fresh draft, not a saved ratio selection. */
export function hasImageSizeSelection(params: JobParams): boolean {
  return [params.size_mode, params.size, params.ratio, params.resolution, params.custom_size]
    .some(value => value != null);
}

export function imageSizeSummary(params: JobParams): string {
  const mode = imageSizeMode(params);
  return mode === 'auto' ? 'AUTO' : mode === 'custom'
    ? (params.size || params.custom_size || '').replace('x', '×') : params.ratio || '1:1';
}

export function imageSizeError(params: JobParams, model?: string): string | null {
  if (imageSizeMode(params) !== 'custom') return null;
  const match = /^(\d+)x(\d+)$/.exec(params.size ?? '');
  if (match && imageFamily(model) === 'gpt-image') {
    const w = Number(match[1]), h = Number(match[2]);
    if (w > 0 && h > 0 && Math.max(w / h, h / w) > 3) return '该模型的长短边比例不能超过 3:1';
  }
  return match && match.slice(1).every(value => Number.isSafeInteger(Number(value)) && Number(value) > 0 && Number(value) <= 100_000)
    ? null : '宽高请输入 1–100000 的整数';
}

/** Validate and prepare the effective rule before uploads or paid submission. */
export function prepareImageSizeSubmission(
  model: string, provider: string | null | undefined, baseUrl: string | null | undefined,
  draft: JobParams,
  caps?: ImageControlCaps,
): { params: JobParams; error?: never } | { params?: never; error: string } {
  const effectiveCaps = caps ?? imageControlCaps(model, provider, baseUrl);
  if (effectiveCaps.sizeKind === 'none' && !effectiveCaps.ratios.length) return { params: normalizeImageSizeParams(model, provider, baseUrl, draft, effectiveCaps) };
  const error = imageSizeError(draft, model);
  if (error) return { error };
  const params = normalizeImageSizeParams(model, provider, baseUrl, draft, caps);
  const mode = imageSizeMode(params);
  if (hasImageSizeSelection(draft) && mode !== imageSizeMode(draft)) return { error: '当前模型不支持原尺寸模式，请重新选择' };
  if (mode === 'custom' && params.size) params.size = normalizeImagePixelSize(params.size, model, baseUrl);
  if (mode !== 'ratio') {
    delete params.ratio;
    if (!(mode === 'auto' && effectiveCaps.resolutionInAuto)) {
      delete params.resolution;
    }
  }
  delete params.custom_size;
  return { params };
}

/** Drafts retain inactive choices; the server freezes only the active sizing rule.
 *  `caps` 由「自动」传入路由组的能力交集；不传时按该渠道自己的能力。 */
/** 提交时真正写进 job.params 的 2.6 字段：按 caps 过滤，带参考图时 GIF 不发（官方只在文生图支持）。
 *  `source` 可以是当前 sizeParams，也可以是「再次生成」带来的 RoundConfig（字段名相同）。 */
export function gptImage26JobParams(
  caps: ImageControlCaps,
  source: Pick<JobParams, 'complexity' | 'output_format' | 'frame_count' | 'frame_duration_ms' | 'background' | 'thinking_level'>,
  hasReferences: boolean,
): Pick<JobParams, 'complexity' | 'output_format' | 'frame_count' | 'frame_duration_ms' | 'background' | 'thinking_level'> {
  const kept = withoutUnsupportedGptImage26Params({
    complexity: source.complexity, output_format: source.output_format,
    frame_count: source.frame_count, frame_duration_ms: source.frame_duration_ms,
    background: source.background, thinking_level: source.thinking_level,
  }, caps);
  if (hasReferences) {
    delete kept.output_format;
    delete kept.frame_count;
    delete kept.frame_duration_ms;
  }
  return kept;
}

/** 模型专属字段（GPT Image 2.6 的规划 / GIF、透明背景、思考等级）只在支持的模型上保留；
 *  换到别的模型就丢掉，不带着旧值出图。 */
export function withoutUnsupportedGptImage26Params(current: JobParams, caps: ImageControlCaps): JobParams {
  const { complexity, output_format, frame_count, frame_duration_ms, background, thinking_level, ...rest } = current;
  const params: JobParams = rest;
  if (caps.transparentBackground && background === 'transparent') params.background = 'transparent';
  if (caps.thinkingLevels && thinking_level && caps.thinkingLevels.includes(thinking_level)) {
    params.thinking_level = thinking_level;
  }
  if (caps.complexities && complexity) params.complexity = complexity;
  if (caps.gifOutput && output_format === 'gif') {
    params.output_format = 'gif';
    if (frame_count != null) params.frame_count = frame_count;
    if (frame_duration_ms != null) params.frame_duration_ms = frame_duration_ms;
  }
  return params;
}

export function normalizeImageSizeParams(
  model: string, provider: string | null | undefined, baseUrl: string | null | undefined,
  current: JobParams,
  capsOverride?: ImageControlCaps,
): JobParams {
  const caps = capsOverride ?? imageControlCaps(model, provider, baseUrl);
  current = withoutUnsupportedGptImage26Params(current, caps);
  if (caps.sizeKind === 'none' && !caps.ratios.length) {
    const params = { ...current, n: Math.min(current.n ?? 1, caps.maxCount ?? 4) };
    delete params.size;
    delete params.size_mode;
    delete params.ratio;
    delete params.resolution;
    delete params.custom_size;
    delete params.quality;
    return params;
  }
  const { size: _size, resolution: _resolution, ...retained } = current;
  let mode = !hasImageSizeSelection(current) && caps.showAutoSize ? 'auto' as const : imageSizeMode(current);
  if ((mode === 'auto' && !caps.showAutoSize) || (mode === 'custom' && !caps.showCustomSize)) mode = 'ratio';
  const ratio = caps.ratios.includes(current.ratio ?? '') ? current.ratio! : caps.ratios[0];
  const resolution = caps.resolutions.includes(current.resolution as Resolution)
    ? current.resolution as Resolution : defaultResolution(caps.resolutions);
  const params: JobParams = { ...retained, size_mode: mode, ratio };
  const keepOptionalProviderTier = provider === 'openrouter' || provider === 'evolink';
  if (caps.showResolution && (!keepOptionalProviderTier || caps.resolutions.includes(current.resolution as Resolution))) {
    params.resolution = resolution;
  }
  if (mode === 'auto') return { ...params, size: 'auto' };
  if (mode === 'custom') {
    // Preserve in-progress input. Blur/submit normalize legal pixels, never each keystroke.
    const size = current.size ?? current.custom_size ?? studioSizeFor(ratio, resolution, model);
    return { ...params, size, custom_size: size };
  }
  if (caps.sizeKind === 'ratio') params.size = ratio;
  else if (caps.sizeKind === 'pixels') {
    const size = /^\d+x\d+$/.test(current.size ?? '') && imageSizeMode(current) === 'ratio'
      ? current.size! : studioSizeFor(ratio, resolution, model);
    params.size = normalizeImagePixelSize(size, model, baseUrl);
  }
  return params;
}

import { modelModality, type KeyView } from '@/api/keys';
import { normalizedModelId } from '@/lib/modelFamily';
import type { CanvasUpscaleEngine, CanvasUpscaleTarget } from '@/schema/canvas';
import type { Job } from '@/schema/jobs';

export { isSmartUpscaleModel, SMART_UPSCALE_MODEL_ID } from '@/lib/smartUpscaleModel';

/** 即梦智能超清 ↔ 服务端 `lib/smart_upscale.py`（档位、输入比例）。 */
export const SMART_UPSCALE_TARGETS: ReadonlyArray<{ id: CanvasUpscaleTarget; longEdge: number }> = [
  { id: '4K', longEdge: 4096 },
  { id: '8K', longEdge: 8192 },
];

/** Nano Banana 3 原生超分 ↔ 服务端 `lib/smart_upscale.py`（按总像素分档）。 */
export const NB3_UPSCALE_TARGETS: ReadonlyArray<{ id: CanvasUpscaleTarget; minPixels: number }> = [
  { id: '2K', minPixels: 3_900_000 },
  { id: '4K', minPixels: 15_500_000 },
  { id: '8K', minPixels: 62_000_000 },
];

export const SMART_UPSCALE_DEFAULT_DETAIL = 50;
/** 上次选的档位、细节程度与引擎，存在数据目录（lib/uiPrefs）。 */
export const SMART_UPSCALE_PREF_KEY = 'canvas-smart-upscale';

export interface UpscaleEngineOption {
  id: string;
  engine: CanvasUpscaleEngine;
  alias?: string;
  label: string;
}

export interface SmartUpscaleChoice {
  target: CanvasUpscaleTarget;
  detail: number;
  engine?: CanvasUpscaleEngine;
  alias?: string;
}

export type UpscaleTargetStatus =
  | { allowed: true }
  | { allowed: false; reason: 'reached' | 'requires_2k' | 'unsupported_ratio' };

function hostOf(baseUrl?: string | null): string {
  try { return new URL((baseUrl ?? '').trim()).hostname.toLowerCase(); } catch { return ''; }
}

/** 列出当前可用于画布超清的引擎（即梦密钥 + 已配 Nano Banana 3 的 Google 直连 + 已启用的 EvoLink）。 */
export function upscaleEngineOptions(
  keys: readonly KeyView[],
  jimengConfigured: boolean,
): UpscaleEngineOption[] {
  const options: UpscaleEngineOption[] = [];
  if (jimengConfigured) {
    options.push({ id: 'jimeng', engine: 'jimeng', label: '即梦智能超清' });
  }
  for (const key of keys) {
    if (key.enabled === false) continue;
    const isGoogle = hostOf(key.base_url) === 'generativelanguage.googleapis.com';
    const hasNb3 = (key.models ?? []).some(model =>
      !model.retired_interface
      && modelModality(model, key) === 'image'
      && normalizedModelId(model.id).replace(/\./g, '-') === 'gemini-nano-banana-3'
      && (isGoogle || model.protocol === 'gemini-interactions'),
    );
    if (key.provider !== 'openrouter' && key.provider !== 'evolink' && hasNb3) {
      options.push({
        id: `gemini:${key.alias}`,
        engine: 'gemini',
        alias: key.alias,
        label: key.alias === 'Google Gemini' ? 'Nano Banana 3（Google）' : `Nano Banana 3（${key.alias}）`,
      });
    }
    if (key.provider === 'evolink') {
      options.push({
        id: `evolink:${key.alias}`,
        engine: 'evolink',
        alias: key.alias,
        label: key.alias === 'EvoLink' ? 'Nano Banana 3（EvoLink）' : `Nano Banana 3（${key.alias}）`,
      });
    }
  }
  return options;
}

/** 即梦接口只收宽高比 1:3 – 3:1 的原图。 */
export function smartUpscaleAspectSupported(width: number, height: number): boolean {
  return Math.min(width, height) > 0 && Math.max(width, height) <= 3 * Math.min(width, height);
}

/** Nano Banana 3 超分输入限制：边长 16–16384px，总像素 ≤ 8192²，宽高比 1:8 – 8:1。 */
export function nb3UpscaleDimensionsSupported(width: number, height: number): boolean {
  const minEdge = Math.min(width, height);
  const maxEdge = Math.max(width, height);
  return minEdge >= 16 && maxEdge <= 16_384 && width * height <= 8192 * 8192 && maxEdge <= 8 * minEdge;
}

/** Nano Banana 3 超分到 8K 至少需要 2K 级原图（> 2048 个 32×32 patch 或长边 ≥ 4096px）。 */
export function nb3Upscale8kInputSupported(width: number, height: number): boolean {
  return Math.ceil(width / 32) * Math.ceil(height / 32) > 2048 || Math.max(width, height) >= 4096;
}

export function nb3UpscaleNeeded(width: number, height: number, target: CanvasUpscaleTarget): boolean {
  const threshold = NB3_UPSCALE_TARGETS.find(item => item.id === target)?.minPixels;
  return threshold != null && width * height < threshold;
}

export function upscaleTargetsForEngine(engine: CanvasUpscaleEngine): readonly CanvasUpscaleTarget[] {
  return engine === 'jimeng' ? ['4K', '8K'] : ['2K', '4K', '8K'];
}

export function upscaleAspectSupportedForEngine(
  engine: CanvasUpscaleEngine,
  width: number,
  height: number,
): boolean {
  return engine === 'jimeng'
    ? smartUpscaleAspectSupported(width, height)
    : nb3UpscaleDimensionsSupported(width, height);
}

export function upscaleTargetStatus(
  engine: CanvasUpscaleEngine,
  target: CanvasUpscaleTarget,
  width: number,
  height: number,
): UpscaleTargetStatus {
  if (!upscaleAspectSupportedForEngine(engine, width, height)) {
    return { allowed: false, reason: 'unsupported_ratio' };
  }
  if (engine === 'jimeng') {
    const longEdge = SMART_UPSCALE_TARGETS.find(item => item.id === target)?.longEdge ?? 0;
    return Math.max(width, height) < longEdge
      ? { allowed: true }
      : { allowed: false, reason: 'reached' };
  }
  if (!nb3UpscaleNeeded(width, height, target)) {
    return { allowed: false, reason: 'reached' };
  }
  if (target === '8K' && !nb3Upscale8kInputSupported(width, height)) {
    return { allowed: false, reason: 'requires_2k' };
  }
  return { allowed: true };
}

function parseEngine(value: unknown): CanvasUpscaleEngine | undefined {
  return value === 'jimeng' || value === 'gemini' || value === 'evolink' ? value : undefined;
}

/** 读回的偏好不可信：档位、细节或引擎不合法就退回默认。 */
export function parseSmartUpscaleChoice(
  value: unknown,
  fallbackEngine: CanvasUpscaleEngine = 'jimeng',
): SmartUpscaleChoice {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const storedEngine = parseEngine(raw.engine);
  const effectiveEngine = storedEngine ?? fallbackEngine;
  const targets = upscaleTargetsForEngine(effectiveEngine);
  const fallbackTarget: CanvasUpscaleTarget = effectiveEngine === 'jimeng' ? '4K' : '2K';
  const target = targets.includes(raw.target as CanvasUpscaleTarget)
    ? raw.target as CanvasUpscaleTarget
    : fallbackTarget;
  const detail = typeof raw.detail === 'number' && Number.isInteger(raw.detail) && raw.detail >= 0 && raw.detail <= 100
    ? raw.detail
    : SMART_UPSCALE_DEFAULT_DETAIL;
  const alias = typeof raw.alias === 'string' && raw.alias.trim() ? raw.alias.trim() : undefined;
  return {
    target,
    detail,
    ...(storedEngine && storedEngine !== 'jimeng' ? { engine: storedEngine } : {}),
    ...(storedEngine && storedEngine !== 'jimeng' && alias ? { alias } : {}),
  };
}

/** 失败的超清任务按原引擎、档位与细节重提（快照里记着）；不是超清任务返回 null。 */
export function smartUpscaleRetryChoice(job: Job): SmartUpscaleChoice | null {
  const params = job.canvas_run?.snapshot.normalized_params;
  if (params?.preset_id !== 'canvas.smart_upscale') return null;
  const engine = parseEngine(params.upscale_engine) ?? 'jimeng';
  const target = params.upscale_target;
  if (!upscaleTargetsForEngine(engine).includes(target as CanvasUpscaleTarget)) return null;
  return parseSmartUpscaleChoice({
    target,
    detail: params.smart_upscale_detail,
    engine,
    alias: params.upscale_alias,
  }, engine);
}

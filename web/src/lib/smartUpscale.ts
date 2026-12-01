import { estimateGenerationCost } from '@/lib/generationCost';
import { SMART_UPSCALE_MODEL_ID } from '@/lib/smartUpscaleModel';
import type { CanvasUpscaleTarget } from '@/schema/canvas';
import type { Job } from '@/schema/jobs';

export { isSmartUpscaleModel, SMART_UPSCALE_MODEL_ID } from '@/lib/smartUpscaleModel';

/** 即梦智能超清 ↔ 服务端 `lib/smart_upscale.py`（入口、档位、输入比例）。 */
export const SMART_UPSCALE_BASE_URL = 'https://visual.volcengineapi.com';
export const SMART_UPSCALE_TARGETS: ReadonlyArray<{ id: CanvasUpscaleTarget; longEdge: number }> = [
  { id: '4K', longEdge: 4096 },
  { id: '8K', longEdge: 8192 },
];
export const SMART_UPSCALE_DEFAULT_DETAIL = 50;
/** 上次选的档位与细节程度，存在数据目录（lib/uiPrefs）。 */
export const SMART_UPSCALE_PREF_KEY = 'canvas-smart-upscale';

export interface SmartUpscaleChoice {
  target: CanvasUpscaleTarget;
  detail: number;
}

/** 接口只收宽高比 1:3 – 3:1 的原图。 */
export function smartUpscaleAspectSupported(width: number, height: number): boolean {
  return Math.min(width, height) > 0 && Math.max(width, height) <= 3 * Math.min(width, height);
}

/** 每张的价格（4K / 8K 同价），与服务端 generation_pricing 同一张价表。 */
export function smartUpscaleCost(): number | null {
  return estimateGenerationCost({
    provider: { provider: 'custom', baseUrl: SMART_UPSCALE_BASE_URL },
    model: { id: SMART_UPSCALE_MODEL_ID },
    kind: 'image',
    count: 1,
  });
}

/** 读回的偏好不可信：档位或细节不合法就退回默认。 */
export function parseSmartUpscaleChoice(value: unknown): SmartUpscaleChoice {
  const raw = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const target = SMART_UPSCALE_TARGETS.some(item => item.id === raw.target) ? raw.target as CanvasUpscaleTarget : '4K';
  const detail = typeof raw.detail === 'number' && Number.isInteger(raw.detail) && raw.detail >= 0 && raw.detail <= 100
    ? raw.detail
    : SMART_UPSCALE_DEFAULT_DETAIL;
  return { target, detail };
}

/** 失败的智能超清任务按原档位与细节重提（快照里记着）；不是智能超清任务返回 null。 */
export function smartUpscaleRetryChoice(job: Job): SmartUpscaleChoice | null {
  const params = job.canvas_run?.snapshot.normalized_params;
  if (params?.preset_id !== 'canvas.smart_upscale') return null;
  const target = params.upscale_target;
  if (!SMART_UPSCALE_TARGETS.some(item => item.id === target)) return null;
  return parseSmartUpscaleChoice({ target, detail: params.smart_upscale_detail });
}

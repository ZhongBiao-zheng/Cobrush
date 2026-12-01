import type { KeyView } from '@/api/keys';
import { estimateGenerationCost } from '@/lib/generationCost';
import { isSmartUpscaleModel } from '@/lib/smartUpscaleModel';
import type { CanvasUpscaleTarget } from '@/schema/canvas';

export { isSmartUpscaleModel, SMART_UPSCALE_MODEL_ID } from '@/lib/smartUpscaleModel';

/** 即梦智能超清 ↔ 服务端 `lib/smart_upscale.py`（入口、档位、输入比例）。 */
export const SMART_UPSCALE_BASE_URL = 'https://openapi.cv.volces.com';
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

/** 服务端同一规则：第一把启用、带智能超清模型的自定义供应商（默认 Key 由服务端排在前面）。 */
export function smartUpscaleKey(keys: readonly KeyView[]) {
  for (const key of keys) {
    if (key.enabled === false || key.provider !== 'custom') continue;
    const model = key.models.find(item => isSmartUpscaleModel(item.id));
    if (model) return { key, model };
  }
  return null;
}

export function smartUpscaleCost(choice: ReturnType<typeof smartUpscaleKey>): number | null {
  if (!choice) return null;
  return estimateGenerationCost({
    provider: { provider: choice.key.provider, baseUrl: choice.key.base_url, billingGroup: choice.key.billing_group },
    model: { id: choice.model.id, protocol: choice.model.protocol },
    kind: 'image',
    count: 1,
  }) ?? choice.model.per_call_cny ?? null;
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

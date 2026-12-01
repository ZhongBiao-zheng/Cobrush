import { describe, expect, it } from 'vitest';

import type { Job } from '@/schema/jobs';
import { estimateGenerationCost } from './generationCost';
import { parseSmartUpscaleChoice, smartUpscaleAspectSupported, SMART_UPSCALE_MODEL_ID, smartUpscaleRetryChoice } from './smartUpscale';

describe('smart upscale', () => {
  // 界面不显示价格，但价表仍按每张 0.4 元（与服务端 generation_pricing 一致）。
  it('prices one image from the shared price table', () => {
    expect(estimateGenerationCost({
      provider: { provider: 'custom', baseUrl: 'https://visual.volcengineapi.com' },
      model: { id: SMART_UPSCALE_MODEL_ID },
      kind: 'image',
      count: 1,
    })).toBe(0.4);
  });

  it('accepts only 1:3 – 3:1 sources', () => {
    expect(smartUpscaleAspectSupported(1200, 400)).toBe(true);
    expect(smartUpscaleAspectSupported(1201, 400)).toBe(false);
  });

  it('falls back to defaults for an untrusted saved choice', () => {
    expect(parseSmartUpscaleChoice({ target: '8K', detail: 80 })).toEqual({ target: '8K', detail: 80 });
    expect(parseSmartUpscaleChoice({ target: '2K', detail: 101 })).toEqual({ target: '4K', detail: 50 });
  });

  it('retries a failed run with its frozen resolution and detail', () => {
    const job = (params: Record<string, unknown>) => ({ canvas_run: { snapshot: { normalized_params: params } } }) as unknown as Job;
    expect(smartUpscaleRetryChoice(job({ preset_id: 'canvas.smart_upscale', upscale_target: '8K', smart_upscale_detail: 30 })))
      .toEqual({ target: '8K', detail: 30 });
    expect(smartUpscaleRetryChoice(job({ preset_id: 'canvas.upscale', upscale_target: '4K' }))).toBeNull();
  });
});

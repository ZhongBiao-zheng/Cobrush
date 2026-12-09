import { describe, expect, it } from 'vitest';

import type { KeyView } from '@/api/keys';
import type { Job } from '@/schema/jobs';
import { estimateGenerationCost } from './generationCost';
import {
  nb3Upscale8kInputSupported,
  nb3UpscaleDimensionsSupported,
  parseSmartUpscaleChoice,
  smartUpscaleAspectSupported,
  SMART_UPSCALE_MODEL_ID,
  smartUpscaleRetryChoice,
  upscaleEngineOptions,
  upscaleTargetStatus,
} from './smartUpscale';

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

  it('validates Nano Banana 3 upscale bounds and 8K 2K-input gate', () => {
    expect(nb3UpscaleDimensionsSupported(2400, 300)).toBe(true);
    expect(nb3UpscaleDimensionsSupported(2401, 300)).toBe(false);
    expect(nb3Upscale8kInputSupported(1024, 1024)).toBe(false);
    expect(nb3Upscale8kInputSupported(2048, 2048)).toBe(true);
    expect(nb3Upscale8kInputSupported(4096, 512)).toBe(true);
    expect(upscaleTargetStatus('gemini', '2K', 1024, 1024)).toEqual({ allowed: true });
    expect(upscaleTargetStatus('gemini', '8K', 1024, 1024)).toEqual({ allowed: false, reason: 'requires_2k' });
    expect(upscaleTargetStatus('gemini', '2K', 2048, 2048)).toEqual({ allowed: false, reason: 'reached' });
    expect(upscaleTargetStatus('gemini', '8K', 2048, 2048)).toEqual({ allowed: true });
  });

  it('discovers jimeng, Google direct NB3, and EvoLink upscale engines', () => {
    const keys: KeyView[] = [
      {
        alias: 'Google Gemini', provider: 'custom', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai',
        access_key: '***', secret_key: null, capabilities: [], notes: '', created_at: '',
        models: [{ id: 'gemini-nano-banana-3', name: 'Nano Banana 3', modality: 'image', protocol: 'gemini-interactions' }],
      },
      {
        alias: 'EvoLink', provider: 'evolink', base_url: 'https://api.evolink.ai/v1',
        access_key: '***', secret_key: null, capabilities: [], notes: '', created_at: '',
        models: [{ id: 'mj-v8.2', name: 'Midjourney V8.2', modality: 'image', protocol: 'evolink' }],
      },
      {
        alias: 'OpenRouter', provider: 'openrouter', base_url: 'https://openrouter.ai/api/v1',
        access_key: '***', secret_key: null, capabilities: [], notes: '', created_at: '',
        models: [{ id: 'google/gemini-nano-banana-3', name: 'Nano Banana 3', modality: 'image' }],
      },
    ];
    expect(upscaleEngineOptions(keys, true).map(option => option.engine)).toEqual(['jimeng', 'gemini', 'evolink']);
    expect(upscaleEngineOptions(keys, false).map(option => option.engine)).toEqual(['gemini', 'evolink']);
  });

  it('falls back to defaults for an untrusted saved choice', () => {
    expect(parseSmartUpscaleChoice({ target: '8K', detail: 80 })).toEqual({ target: '8K', detail: 80 });
    expect(parseSmartUpscaleChoice({ target: '2K', detail: 101 })).toEqual({ target: '4K', detail: 50 });
    expect(parseSmartUpscaleChoice({ target: '2K', detail: 50, engine: 'gemini', alias: 'Google Gemini' }))
      .toEqual({ target: '2K', detail: 50, engine: 'gemini', alias: 'Google Gemini' });
  });

  it('retries a failed run with its frozen engine, resolution, and detail', () => {
    const job = (params: Record<string, unknown>) => ({ canvas_run: { snapshot: { normalized_params: params } } }) as unknown as Job;
    expect(smartUpscaleRetryChoice(job({ preset_id: 'canvas.smart_upscale', upscale_target: '8K', smart_upscale_detail: 30 })))
      .toEqual({ target: '8K', detail: 30 });
    expect(smartUpscaleRetryChoice(job({
      preset_id: 'canvas.smart_upscale', upscale_target: '2K', upscale_engine: 'evolink', upscale_alias: 'EvoLink',
    }))).toEqual({ target: '2K', detail: 50, engine: 'evolink', alias: 'EvoLink' });
    expect(smartUpscaleRetryChoice(job({ preset_id: 'canvas.upscale', upscale_target: '4K' }))).toBeNull();
  });
});

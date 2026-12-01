import { describe, expect, it } from 'vitest';

import { modelModality, storedModelModality, type KeyView } from '@/api/keys';
import { parseSmartUpscaleChoice, smartUpscaleAspectSupported, smartUpscaleCost, smartUpscaleKey } from './smartUpscale';

const jimeng: KeyView = {
  alias: '即梦', provider: 'custom', base_url: 'https://openapi.cv.volces.com', access_key: '', secret_key: null,
  capabilities: [], created_at: '', notes: '',
  models: [{ id: 'jimeng_i2i_seed3_tilesr_cvtob', name: '智能超清', modality: 'image' }],
};

describe('smart upscale', () => {
  it('keeps the tool model out of generation lists but stores it as an image model', () => {
    expect(modelModality(jimeng.models[0], jimeng)).toBe('tool');
    expect(storedModelModality(jimeng.models[0], jimeng)).toBe('image');
  });

  it('finds the enabled 即梦 key and prices one image', () => {
    expect(smartUpscaleCost(smartUpscaleKey([jimeng]))).toBe(0.4);
    expect(smartUpscaleKey([{ ...jimeng, enabled: false }])).toBeNull();
  });

  it('accepts only 1:3 – 3:1 sources', () => {
    expect(smartUpscaleAspectSupported(1200, 400)).toBe(true);
    expect(smartUpscaleAspectSupported(1201, 400)).toBe(false);
  });

  it('falls back to defaults for an untrusted saved choice', () => {
    expect(parseSmartUpscaleChoice({ target: '8K', detail: 80 })).toEqual({ target: '8K', detail: 80 });
    expect(parseSmartUpscaleChoice({ target: '2K', detail: 101 })).toEqual({ target: '4K', detail: 50 });
  });
});

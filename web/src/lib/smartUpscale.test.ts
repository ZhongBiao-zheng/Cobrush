import { describe, expect, it } from 'vitest';

import { parseSmartUpscaleChoice, smartUpscaleAspectSupported, smartUpscaleCost } from './smartUpscale';

describe('smart upscale', () => {
  it('prices one image from the shared price table', () => {
    expect(smartUpscaleCost()).toBe(0.4);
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

import { describe, expect, it } from 'vitest';

import {
  layerDecompositionMaxOutputs,
  layerDecompositionResolutions,
  supportsLayerDecomposition,
  supportsLayerMaxImages,
} from './canvasLayerDecomposition';

describe('supportsLayerDecomposition', () => {
  const volcano = { provider: 'seedream', base_url: null };
  const google = { provider: 'custom', base_url: 'https://generativelanguage.googleapis.com/v1beta/openai' };
  const evolink = { provider: 'evolink', base_url: 'https://api.evolink.ai/v1' };
  const openrouter = { provider: 'openrouter', base_url: 'https://openrouter.ai/api/v1' };

  it.each([
    ['doubao-seedream-5-0-pro-260628', true],
    ['doubao-seedream-5-0-flash-260915', true],
    ['doubao-seedream-5-5-261028', true],
    ['doubao-seedream-5-0-lite-260128', false],
  ])('%s → %s', (id, expected) => {
    expect(supportsLayerDecomposition(volcano, { id, protocol: null, via: undefined })).toBe(expected);
  });

  it('allows Nano Banana 3 on Google direct and EvoLink, and rejects OpenRouter', () => {
    expect(supportsLayerDecomposition(google, { id: 'gemini-nano-banana-3', protocol: 'gemini-interactions', via: undefined })).toBe(true);
    expect(supportsLayerDecomposition(evolink, { id: 'gemini-nano-banana-3', protocol: 'evolink', via: undefined })).toBe(true);
    expect(supportsLayerDecomposition(openrouter, { id: 'google/gemini-nano-banana-3', protocol: null, via: undefined })).toBe(false);
    expect(supportsLayerDecomposition(google, { id: 'gemini-nano-banana-2.1', protocol: 'gemini-interactions', via: undefined })).toBe(false);
  });
});

describe('supportsLayerMaxImages', () => {
  it('只给 Seedream 5.5 开「最多图层」，5.0 上限 17 张、Nano Banana 3 上限 6 张且无 1.5K', () => {
    expect(supportsLayerMaxImages('doubao-seedream-5-5-261028')).toBe(true);
    expect(supportsLayerMaxImages('seedream-5.5')).toBe(true);
    expect(supportsLayerMaxImages('doubao-seedream-5-0-pro-260628')).toBe(false);
    expect(supportsLayerMaxImages('gemini-nano-banana-3')).toBe(false);
    expect(layerDecompositionMaxOutputs('seedream-5.5')).toBe(100);
    expect(layerDecompositionMaxOutputs('seedream-5.0-pro')).toBe(17);
    expect(layerDecompositionMaxOutputs('gemini-nano-banana-3')).toBe(6);
    expect(layerDecompositionResolutions('gemini-nano-banana-3')).toEqual(['auto', '1K', '2K']);
    expect(layerDecompositionResolutions('seedream-5.5')).toEqual(['auto', '1K', '1.5K', '2K']);
  });
});

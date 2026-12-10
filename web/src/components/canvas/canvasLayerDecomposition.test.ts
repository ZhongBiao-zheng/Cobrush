import { describe, expect, it } from 'vitest';

import {
  LAYER_DECOMPOSITION_DEFAULT_THINKING_LEVEL,
  LAYER_DECOMPOSITION_NB3_RATIOS,
  LAYER_DECOMPOSITION_THINKING_LEVELS,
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
  const tuzi = { provider: 'custom', base_url: 'https://api.tu-zi.com' };
  const relay = { provider: 'custom', base_url: 'https://relay.example/v1' };
  const modelscope = { provider: 'custom', base_url: 'https://api-inference.modelscope.cn' };

  it.each([
    ['doubao-seedream-5-0-pro-260628', true],
    ['doubao-seedream-5-0-flash-260915', true],
    ['doubao-seedream-5-5-261028', true],
    ['doubao-seedream-5-0-lite-260128', false],
  ])('%s → %s', (id, expected) => {
    expect(supportsLayerDecomposition(volcano, { id, protocol: null, via: undefined })).toBe(expected);
  });

  it('allows Nano Banana 3 on Google direct, EvoLink, OpenRouter, Tuzi, relays, and team gateway', () => {
    expect(supportsLayerDecomposition(google, { id: 'gemini-nano-banana-3', protocol: 'gemini-interactions', via: undefined })).toBe(true);
    expect(supportsLayerDecomposition(google, { id: 'models/gemini-nano-banana-3', protocol: null, via: undefined })).toBe(true);
    expect(supportsLayerDecomposition(evolink, { id: 'gemini-nano-banana-3', protocol: 'evolink', via: undefined })).toBe(true);
    expect(supportsLayerDecomposition(openrouter, { id: 'google/gemini-nano-banana-3', protocol: null, via: undefined })).toBe(true);
    expect(supportsLayerDecomposition(tuzi, { id: 'gemini-nano-banana-3', protocol: null, via: undefined })).toBe(true);
    expect(supportsLayerDecomposition(tuzi, { id: 'nano-banana-3', protocol: null, via: undefined })).toBe(true);
    expect(supportsLayerDecomposition(relay, { id: 'gemini-nano-banana-3', protocol: null, via: undefined })).toBe(true);
    expect(supportsLayerDecomposition(relay, { id: 'gemini-nano-banana-3', protocol: 'gemini-generate-content', via: undefined })).toBe(true);
    expect(supportsLayerDecomposition(
      { provider: 'atelier', base_url: 'http://192.168.0.11:5180' },
      {
        id: 'route-nb3',
        protocol: null,
        via: [
          { alias: 'Tuzi', provider: 'custom', base_url: 'https://api.tu-zi.com', model_id: 'gemini-nano-banana-3', name: 'NB3', protocol: null },
          { alias: 'OpenRouter', provider: 'openrouter', base_url: 'https://openrouter.ai/api/v1', model_id: 'google/gemini-nano-banana-3', name: 'NB3', protocol: null },
        ],
      },
    )).toBe(true);
  });

  it('rejects incompatible models, protocols, or channels', () => {
    expect(supportsLayerDecomposition(google, { id: 'gemini-nano-banana-2.1', protocol: 'gemini-interactions', via: undefined })).toBe(false);
    expect(supportsLayerDecomposition(evolink, { id: 'gemini-nano-banana-3-upscale', protocol: 'evolink', via: undefined })).toBe(false);
    expect(supportsLayerDecomposition(relay, { id: 'gemini-nano-banana-3', protocol: 'ark', via: undefined })).toBe(false);
    expect(supportsLayerDecomposition({ provider: 'custom', base_url: '' }, { id: 'gemini-nano-banana-3', protocol: null, via: undefined })).toBe(false);
    expect(supportsLayerDecomposition(modelscope, { id: 'gemini-nano-banana-3', protocol: null, via: undefined })).toBe(false);
    expect(supportsLayerDecomposition(openrouter, { id: 'bytedance-seed/seedream-5-5', protocol: null, via: undefined })).toBe(false);
    expect(supportsLayerDecomposition(openrouter, { id: 'google/gemini-nano-banana-3', protocol: 'gemini-interactions', via: undefined })).toBe(false);
    expect(supportsLayerDecomposition({ provider: 'jimeng_cli', base_url: null }, { id: 'gemini-nano-banana-3', protocol: null, via: undefined })).toBe(false);
  });
});

describe('supportsLayerMaxImages', () => {
  it('只给 Seedream 5.5 开「最多图层」，5.0 上限 17 张、Nano Banana 3 上限 6 张且支持 4K / 14 档比例 / 思考等级', () => {
    expect(supportsLayerMaxImages('doubao-seedream-5-5-261028')).toBe(true);
    expect(supportsLayerMaxImages('seedream-5.5')).toBe(true);
    expect(supportsLayerMaxImages('doubao-seedream-5-0-pro-260628')).toBe(false);
    expect(supportsLayerMaxImages('gemini-nano-banana-3')).toBe(false);
    expect(layerDecompositionMaxOutputs('seedream-5.5')).toBe(100);
    expect(layerDecompositionMaxOutputs('seedream-5.0-pro')).toBe(17);
    expect(layerDecompositionMaxOutputs('gemini-nano-banana-3')).toBe(6);
    expect(layerDecompositionResolutions('gemini-nano-banana-3')).toEqual(['auto', '1K', '2K', '4K']);
    expect(layerDecompositionResolutions('seedream-5.5')).toEqual(['auto', '1K', '1.5K', '2K']);
    expect(LAYER_DECOMPOSITION_NB3_RATIOS[0]).toBe('auto');
    expect(LAYER_DECOMPOSITION_NB3_RATIOS).toContain('8:1');
    expect(LAYER_DECOMPOSITION_NB3_RATIOS).toHaveLength(15);
    expect(LAYER_DECOMPOSITION_THINKING_LEVELS).toEqual(['minimal', 'medium', 'high']);
    expect(LAYER_DECOMPOSITION_DEFAULT_THINKING_LEVEL).toBe('high');
  });
});

import { describe, expect, it } from 'vitest';
import { estimateGenerationCost } from './generationCost';
import { imageControlCaps } from './imageControlCaps';
import { normalizeImageSizeParams } from './imageSizeMode';
import { modelDisplayName } from './modelCatalog';
import { videoControlCaps, videoFrameDurationError } from './videoControlCaps';

describe('Google 官方生成控件', () => {
  const caps = (id: string) => imageControlCaps(id, 'custom', 'https://generativelanguage.googleapis.com/v1beta/openai');
  it('随型号切换分辨率和超宽画幅', () => {
    expect(caps('gemini-nano-banana-3')).toMatchObject({
      resolutions: ['1K', '2K', '4K', '8K'],
      transparentBackground: true,
      thinkingLevels: ['minimal', 'medium', 'high'],
      maxRefImages: 14,
    });
    expect(caps('gemini-nano-banana-3').ratios).toContain('8:1');
    expect(caps('gemini-3.1-flash-image').resolutions).toEqual(['512', '1K', '2K', '4K']);
    expect(caps('gemini-nano-banana-2.1').ratios).toContain('8:1');
    expect(caps('gemini-nano-banana-2.1').thinkingLevels).toEqual(['minimal', 'medium', 'high']);
    expect(caps('gemini-nano-banana-2.1').transparentBackground).toBe(false);
    expect(caps('gemini-3-pro-image').ratios).not.toContain('8:1');
    expect(caps('gemini-3.1-flash-lite-image').resolutions).toEqual(['1K']);
    expect(caps('other').ratios).not.toContain('8:1');
  });
  it('Nano Banana 3 在 OpenRouter、EvoLink 与 OpenAI-HK 上按各自协议暴露能力，换到旧模型清掉专属字段', () => {
    const orCaps = imageControlCaps('google/gemini-nano-banana-3', 'openrouter', 'https://openrouter.ai/api/v1');
    expect(orCaps).toMatchObject({
      resolutions: ['1K', '2K', '4K', '8K'],
      transparentBackground: true,
      thinkingLevels: null,
    });
    const hkCaps = imageControlCaps('gemini-nano-banana-3', 'custom', 'https://api.openai-hk.com/v1');
    expect(hkCaps).toMatchObject({
      resolutions: ['1K', '2K', '4K', '8K'],
      transparentBackground: true,
      thinkingLevels: ['minimal', 'medium', 'high'],
      qualities: null,
    });
    const evoCaps = imageControlCaps('gemini-nano-banana-3', 'evolink', 'https://api.evolink.ai/v1');
    expect(evoCaps).toMatchObject({
      resolutions: ['1K', '2K', '4K', '8K'],
      showAutoSize: true,
      maxCount: 1,
      maxRefImages: 14,
      transparentBackground: true,
      thinkingLevels: ['minimal', 'medium', 'high'],
    });
    const kept = normalizeImageSizeParams(
      'gemini-nano-banana-3', 'custom', 'https://generativelanguage.googleapis.com/v1beta/openai',
      { size_mode: 'ratio', ratio: '16:9', resolution: '8K', background: 'transparent', thinking_level: 'high' },
    );
    expect(kept).toMatchObject({ resolution: '8K', background: 'transparent', thinking_level: 'high' });
    const cleared = normalizeImageSizeParams(
      'gemini-2.5-flash-image', 'custom', 'https://generativelanguage.googleapis.com/v1beta/openai',
      kept,
    );
    expect(cleared.background).toBeUndefined();
    expect(cleared.thinking_level).toBeUndefined();
    expect(cleared.resolution).toBe('1K');
  });
  it('Omni 允许 6 张普通参考图，双帧插值限 10 秒', () => {
    expect(videoControlCaps('gemini-omni-1.2-flash', 'gemini-omni')).toMatchObject({ maxFrames: 2, maxRefImages: 6 });
    expect(videoFrameDurationError('gemini-omni', true, 12)).toContain('10 秒');
    expect(videoFrameDurationError('gemini-omni', false, 12)).toBeNull();
  });

  it('兼容已落盘带 models/ 前缀与空协议的 Google 直连配置', () => {
    expect(caps('models/gemini-nano-banana-3')).toMatchObject({
      resolutions: ['1K', '2K', '4K', '8K'],
      qualities: null,
      transparentBackground: true,
      thinkingLevels: ['minimal', 'medium', 'high'],
      maxRefImages: 14,
    });
    expect(estimateGenerationCost({
      kind: 'image',
      provider: { provider: 'custom', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
      model: { id: 'models/gemini-nano-banana-3', protocol: null },
      resolution: '2K',
      count: 1,
    })).toBeCloseTo(0.3528, 4);
    expect(modelDisplayName({ id: 'models/gemini-3.8-flash', name: 'models/gemini-3.8-flash' })).toBe('gemini-3.8-flash');
    expect(modelDisplayName({ id: 'models/gemini-nano-banana-3', name: 'models/gemini-nano-banana-3' })).toBe('Nano Banana 3');
    expect(modelDisplayName({ id: 'gemini-nano-banana-3', name: 'models/gemini-nano-banana-3' })).toBe('Nano Banana 3');
    expect(modelDisplayName({ id: 'gemini-3-pro-image', name: 'models/gemini-3-pro-image' })).toBe('Nano Banana Pro');
  });
});

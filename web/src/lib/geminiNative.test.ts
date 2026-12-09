import { describe, expect, it } from 'vitest';
import { imageControlCaps } from './imageControlCaps';
import { normalizeImageSizeParams } from './imageSizeMode';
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
  it('Nano Banana 3 在 OpenRouter 与 EvoLink 上按各自协议暴露能力，换到旧模型清掉专属字段', () => {
    const orCaps = imageControlCaps('google/gemini-nano-banana-3', 'openrouter', 'https://openrouter.ai/api/v1');
    expect(orCaps).toMatchObject({
      resolutions: ['1K', '2K', '4K'],
      transparentBackground: false,
      thinkingLevels: null,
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
});

import { describe, expect, it } from 'vitest';
import { imageControlCaps } from './imageControlCaps';
import { videoControlCaps, videoFrameDurationError } from './videoControlCaps';

describe('Google 官方生成控件', () => {
  const caps = (id: string) => imageControlCaps(id, 'custom', 'https://generativelanguage.googleapis.com/v1beta/openai');
  it('随型号切换分辨率和超宽画幅', () => {
    expect(caps('gemini-3.1-flash-image').resolutions).toEqual(['512', '1K', '2K', '4K']);
    expect(caps('gemini-nano-banana-2.1').ratios).toContain('8:1');
    expect(caps('gemini-3-pro-image').ratios).not.toContain('8:1');
    expect(caps('gemini-3.1-flash-lite-image').resolutions).toEqual(['1K']);
    expect(caps('other').ratios).not.toContain('8:1');
  });
  it('Omni 允许 6 张普通参考图，双帧插值限 10 秒', () => {
    expect(videoControlCaps('gemini-omni-1.2-flash', 'gemini-omni')).toMatchObject({ maxFrames: 2, maxRefImages: 6 });
    expect(videoFrameDurationError('gemini-omni', true, 12)).toContain('10 秒');
    expect(videoFrameDurationError('gemini-omni', false, 12)).toBeNull();
  });
});

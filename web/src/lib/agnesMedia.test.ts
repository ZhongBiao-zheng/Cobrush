import { expect, it } from 'vitest';
import { PROVIDER_PRESETS } from '@/pages/settings/providerPresets';
import { imageControlCaps } from './imageControlCaps';
import { agnesInputError, videoControlCaps } from './videoControlCaps';

it('Agnes 预置保留对话及两种媒体协议，图片使用 K 档', () => {
  const preset = PROVIDER_PRESETS.find(p => p.id === 'agnes')!;
  expect(preset.textProtocol).toBe('openai-chat');
  expect(preset.defaultModels.map(m => m.protocol)).toEqual(['agnes-image', 'agnes-video', 'openai-chat']);
  expect(imageControlCaps(preset.defaultModels[0].id, preset.value, preset.defaultBaseUrl))
    .toMatchObject({ maxCount: 1, resolutions: ['1K', '2K', '3K', '4K'], sizeKind: 'ratio', showCustomSize: false });
});

it('Agnes Flash 限定 720P，首尾帧与图音参考互斥', () => {
  expect(videoControlCaps('agnes-video-2.5-flash', 'agnes-video')).toMatchObject({
    modes: ['firstlast', 'omni'], resolutions: ['720P'], maxRefImages: 5, maxRefAudios: 3,
    durations: [4, 5, 6, 7, 8, 9, 10, 11, 12], maxFrames: 2,
  });
  expect(agnesInputError('agnes-video', true, 1, 1, 0)).toBeTruthy();
  expect(agnesInputError('agnes-video', false, 5, 3, 0)).toBeNull();
});

it('标准版从模型目录添加，可选 720P、1080P、1K 和 2K', () => {
  const preset = PROVIDER_PRESETS.find(p => p.id === 'agnes')!;
  expect(preset.defaultModels.map(m => m.id)).not.toContain('agnes-video-2.5');
  expect(videoControlCaps('agnes-video-2.5', 'agnes-video').resolutions).toEqual(['720P', '1080P', '1K', '2K']);
});

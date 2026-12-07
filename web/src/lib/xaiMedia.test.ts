import { expect, it } from 'vitest';
import { PROVIDER_PRESETS } from '@/pages/settings/providerPresets';
import { imageControlCaps } from './imageControlCaps';
import { videoControlCaps } from './videoControlCaps';

it('xAI 预置按图片和视频协议分别登记，保留对话入口', () => {
  const preset = PROVIDER_PRESETS.find(item => item.id === 'xai')!;
  expect(preset.modalities).toContain('llm');
  expect(preset.defaultModels.map(m => [m.id, m.protocol])).toEqual([
    ['grok-imagine-image-2.0', 'xai-image'], ['grok-imagine-video-1.5', 'xai-video'],
    ['grok-imagine-video-1.5-lite', 'xai-video'],
  ]);
  expect(imageControlCaps(preset.defaultModels[0].id, preset.value, preset.defaultBaseUrl))
    .toMatchObject({ maxRefImages: 1, maxCount: 1, sizeKind: 'none', ratios: [] });
});

it('xAI 视频按型号切换清晰度和尾帧', () => {
  const caps = (model: string) => videoControlCaps(model, 'xai-video');
  expect(caps('grok-imagine-video-1.5')).toMatchObject({ maxFrames: 2, modes: ['firstlast'], supportsAudio: true });
  expect(caps('grok-imagine-video-1.5').durations).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
  expect(caps('grok-imagine-video-1.5-lite')).toMatchObject({ maxFrames: 1, resolutions: ['480p', '720p', '1080p'] });
  expect(caps('grok-imagine-video').resolutions).toEqual(['480p', '720p']);
});

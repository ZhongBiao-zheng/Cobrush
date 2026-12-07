import { expect, it } from 'vitest';
import { PROVIDER_PRESETS } from '@/pages/settings/providerPresets';
import { AUDIO_CAPS } from './audioCaps';
import { imageControlCaps } from './imageControlCaps';
import { videoControlCaps } from './videoControlCaps';

it('MiniMax H3 图片控件支持 16 张参考，编辑提示词增强可见', () => {
  const preset = PROVIDER_PRESETS.find(p => p.id === 'minimax')!;
  expect(preset.defaultModels.map(m => m.id)).toEqual(['MiniMax-H3-Image', 'MiniMax-H3', 'MiniMax-H3-Lite', 'speech-2.8-hd']);
  expect(AUDIO_CAPS['minimax-t2a'].officialModelIds).toEqual(['speech-2.8-hd', 'speech-2.8-turbo']);
  expect(imageControlCaps('MiniMax-H3-Image', 'custom', preset.defaultBaseUrl)).toMatchObject({
    maxRefImages: 16, resolutions: ['1K', '2K', '4K'], showCustomSize: false, editPromptNotice: 'MiniMax 会增强编辑提示词',
  });
});

it.each([
  ['MiniMax-H3', 4, ['768p', '2K']], ['MiniMax-H3-Highspeed', 4, ['480p', '768p']],
  ['MiniMax-H3-Lite', 4, ['480p', '768p']], ['MiniMax-H3-Max', 5, ['480p', '768p']],
] as const)('按型号开放 %s 的分辨率和时长', (id, min, resolutions) => {
  const caps = videoControlCaps(id, 'minimax-video');
  expect(caps.resolutions).toEqual(resolutions);
  expect(caps.durations).toEqual(Array.from({ length: 16 - min }, (_, i) => min + i));
  expect(caps.maxRefImages).toBe(9);
});

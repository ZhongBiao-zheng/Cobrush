import { expect, it } from 'vitest';
import { audioCapsOf } from './audioCaps';
import { imageControlCaps } from './imageControlCaps';
import { studioSizeFor } from './studioSize';
import { PROVIDER_PRESETS, providerPresetId } from '@/pages/settings/providerPresets';

it.each(['qwen', 'dashscope-intl'])('recognizes the region and its media models: %s', id => {
  const preset = PROVIDER_PRESETS.find(item => item.id === id)!;
  expect(providerPresetId({ provider: 'custom', base_url: preset.defaultBaseUrl })).toBe(id);
  expect(preset.defaultModels.filter(model => model.modality === 'audio').map(model => model.id))
    .toEqual(['qwen-audio-3.1-tts-flash', 'cosyvoice-v3.5-flash']);
  expect(imageControlCaps('z-image-turbo', 'custom', preset.defaultBaseUrl)).toMatchObject({ maxCount: 1, maxRefImages: 0 });
  expect(imageControlCaps('qwen-image-3.0', 'custom', preset.defaultBaseUrl)).toMatchObject({ maxCount: 6, maxRefImages: 3, resolutions: ['2K'] });
  expect(studioSizeFor('1:1', '1K', 'wan2.6-t2i')).toBe('1280x1280');
});

it('keeps system voices, mandatory custom voices and supported controls model-specific', () => {
  const qwen = audioCapsOf('qwen-audio-3.1-tts-flash', 'custom', 'dashscope-tts')!;
  const cosy = audioCapsOf('cosyvoice-v3.5-flash', 'custom', 'dashscope-tts')!;
  expect(qwen.defaultVoice).toBe('longanhuan_v3.1');
  expect(qwen.controls.has('speed')).toBe(false);
  expect(cosy).toMatchObject({ voices: [], defaultVoice: '', customVoice: true });
});

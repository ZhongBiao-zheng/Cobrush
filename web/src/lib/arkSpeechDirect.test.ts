import { expect, it } from 'vitest';
import { PROVIDER_PRESETS } from '@/pages/settings/providerPresets';
import { audioCapsOf } from './audioCaps';

it('官方语音按模型版本列出音色并保留单独预置', () => {
  const direct = PROVIDER_PRESETS.find(preset => preset.id === 'doubao-speech')!;
  expect(direct.executable).not.toBe(false);
  expect(direct.defaultModels[0]).toMatchObject({ id: 'seed-tts-2.0', protocol: 'ark-tts', modality: 'audio' });
  const caps = (id: string) => audioCapsOf(id, 'custom', 'ark-tts')!;
  expect(caps('seed-tts-1.0').defaultVoice).toBe('zh_female_cancan_mars_bigtts');
  expect(caps('seed-tts-2.0').voices.every(voice => voice.id.endsWith('_uranus_bigtts'))).toBe(true);
  expect(caps('seed-tts-2.0').customVoice).toBe(false);
  const ark = PROVIDER_PRESETS.find(preset => preset.id === 'seedream')!;
  expect(ark.modalities).toContain('video');
  expect(ark.defaultModels).toContainEqual(expect.objectContaining({ id: 'doubao-seedance-2-0-260128', protocol: 'seedance' }));
});

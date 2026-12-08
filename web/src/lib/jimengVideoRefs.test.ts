import { describe, expect, it } from 'vitest';
import type { KeyView } from '@/api/keys';
import { rememberJimengModels } from './jimengModelCaps';
import { videoControlCaps } from './videoControlCaps';

const key = (models: Array<{ id: string; name: string }>) =>
  ({ provider: 'jimeng_cli', models }) as unknown as KeyView;

describe('即梦 CLI 视频参考', () => {
  it('按能力表给出视频、音频参考上限', () => {
    rememberJimengModels([key([{ id: 'dreamina_happywan', name: 'HappyWan' }, { id: 'happyhorse_1.1', name: 'HappyHorse 1.1' }])]);
    const wan = videoControlCaps('dreamina_happywan', 'jimeng_cli');
    expect([wan.supportsReferenceVideo, wan.supportsReferenceAudio]).toEqual([true, true]);
    expect([wan.maxRefImages, wan.maxRefVideos, wan.maxRefAudios]).toEqual([50, 10, 10]);
    expect(wan.durations.at(-1)).toBe(45);
    const horse = videoControlCaps('happyhorse_1.1', 'jimeng_cli');
    expect([horse.supportsReferenceVideo, horse.supportsReferenceAudio, horse.maxRefImages]).toEqual([false, false, 9]);
    expect(horse.maxFrames).toBe(1); // model ls 的首尾帧模式只收首帧
  });

  it('能力表没有的模型不开放视频、音频参考', () => {
    rememberJimengModels([key([{ id: 'unknown', name: '新模型' }])]);
    const caps = videoControlCaps('unknown', 'jimeng_cli');
    expect([caps.supportsReferenceVideo, caps.supportsReferenceAudio, caps.maxRefImages]).toEqual([false, false, undefined]);
  });
});

import { describe, expect, it } from 'vitest';
import { videoRateLabel, videoRateRows, type VideoRate } from './videoRates';

const rate = (overrides: Partial<VideoRate>): VideoRate => ({
  default_resolution: '720p', per_second: 0.48, per_second_sound: false,
  by_resolution: [{ resolution: '720p', silent: 0.48, sound: 0.72 }], source: 'synced', ...overrides,
});

describe('videoRateLabel', () => {
  it.each([
    [rate({}), '0.48¥/秒'],
    [rate({ default_resolution: '768p', per_second: 0.425 }), '0.43¥/秒 · 768P'],
    [rate({ per_second: 0.72, per_second_sound: true }), '0.72¥/秒 · 含声'],
    [rate({ default_resolution: '2k', per_second: 1.2, per_second_sound: true }), '1.2¥/秒 · 2K · 含声'],
    [rate({ per_second: 0.588, approximate: true }), '≈0.59¥/秒'],
    [rate({ default_resolution: '1080p', per_second: 4.9, approximate: true }), '≈4.9¥/秒 · 1080P'],
  ])('%j → %s', (value, label) => {
    expect(videoRateLabel(value)).toBe(label);
  });
});

it('videoRateRows 列出各分辨率无声 / 有声，缺价写「—」', () => {
  expect(videoRateRows(rate({ by_resolution: [{ resolution: '720p', silent: 0.48, sound: 0.72 },
    { resolution: '4k', silent: 1.6, sound: null }] }))).toEqual([
    { resolution: '720P', silent: '0.48¥/秒', sound: '0.72¥/秒' },
    { resolution: '4K', silent: '1.6¥/秒', sound: '—' },
  ]);
});

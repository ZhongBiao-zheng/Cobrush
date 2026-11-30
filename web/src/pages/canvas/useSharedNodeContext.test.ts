import { describe, expect, it } from 'vitest';
import type { KeyView } from '@/api/keys';
import { hostProviders, pickChannel } from './useSharedNodeContext';

const key = (alias: string, models: string[]): KeyView => ({
  alias, provider: 'openai', base_url: null, access_key: '***', secret_key: null, capabilities: [], notes: '', created_at: '',
  models: models.map(id => ({ id, name: id, modality: 'image' as const })),
});

describe('shared guest channels', () => {
  it('groups host models per channel and keeps aliases unique', () => {
    const { keys, channels } = hostProviders([
      { channel_id: 'a'.repeat(32), model: 'm1', name: 'M1', mode: 'image', provider: 'tuzi', provider_label: 'Tuzi' },
      { channel_id: 'a'.repeat(32), model: 'm2', name: 'M2', mode: 'image', provider: 'tuzi', provider_label: 'Tuzi' },
      { channel_id: 'b'.repeat(32), model: 'm1', name: 'M1', mode: 'image', provider: 'tuzi', provider_label: 'Tuzi' },
    ], '小明');
    expect(keys.map(item => [item.alias, item.models.map(model => model.id)])).toEqual([
      ['小明 · Tuzi', ['m1', 'm2']], ['小明 · Tuzi 2', ['m1']],
    ]);
    expect(channels.get('小明 · Tuzi 2')).toBe('b'.repeat(32));
  });

  it('defaults to my provider, falls back to the host, and keeps a remembered choice', () => {
    const mine = [key('我的', ['m1'])];
    const host = [key('房主 · Tuzi', ['m1', 'm2'])];
    expect(pickChannel('m1', undefined, mine, host)).toBe('我的');
    expect(pickChannel('m2', undefined, mine, host)).toBe('房主 · Tuzi');
    expect(pickChannel('m1', '房主 · Tuzi', mine, host)).toBe('房主 · Tuzi');
    expect(pickChannel('m2', '我的', mine, host)).toBe('房主 · Tuzi');
    expect(pickChannel('m3', undefined, mine, host)).toBeNull();
  });
});

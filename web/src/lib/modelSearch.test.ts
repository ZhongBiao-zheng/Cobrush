import { describe, expect, it } from 'vitest';
import type { KeyView } from '@/api/keys';
import { filterAndRankModels, keyboardEditDistance, type SearchableModelChoice } from './modelSearch';

function makeKey(alias: string, models: KeyView['models']): KeyView {
  return {
    alias,
    provider: 'custom',
    base_url: 'https://api.example.com',
    access_key: '',
    secret_key: null,
    capabilities: [],
    notes: '',
    created_at: '',
    models,
  };
}

const CATALOG_MODELS: { id: string; modality: 'image' | 'video' | 'audio' }[] = [
  { id: 'gpt-image-2.6-sunburst', modality: 'image' },
  { id: 'gpt-image-2.6-flare', modality: 'image' },
  { id: 'gpt-image-2', modality: 'image' },
  { id: 'nano-banana-2.1', modality: 'image' },
  { id: 'nano-banana-pro', modality: 'image' },
  { id: 'doubao-seedream-5-5-261028', modality: 'image' },
  { id: 'doubao-seedream-5-0-pro-260628', modality: 'image' },
  { id: 'mj_imagine', modality: 'image' },
  { id: 'flux-3-image', modality: 'image' },
  { id: 'qwen-image-3.0-pro', modality: 'image' },
  { id: 'wan2.7-image', modality: 'image' },
  { id: 'grok-imagine-image-2.0', modality: 'image' },
  { id: 'grok-imagine-video-1.5', modality: 'video' },
  { id: 'doubao-seedance-2-5-261028', modality: 'video' },
  { id: 'doubao-seedance-2-0-fast', modality: 'video' },
  { id: 'kling-4.0', modality: 'video' },
  { id: 'kling-3.0-omni', modality: 'video' },
  { id: 'sora-2-pro', modality: 'video' },
  { id: 'veo-3.1', modality: 'video' },
  { id: 'viduq4-preview', modality: 'video' },
  { id: 'happyhorse-1.1', modality: 'video' },
  { id: 'minimax-h3-max', modality: 'video' },
  { id: 'seed-audio-1.5', modality: 'audio' },
];

const key = makeKey('Tuzi', CATALOG_MODELS.map(m => ({ id: m.id, name: m.id, modality: m.modality })));
const ALL_CHOICES: SearchableModelChoice[] = key.models.map((model, i) => ({
  key,
  model,
  modality: CATALOG_MODELS[i].modality,
}));

function topIds(query: string, n = 3): string[] {
  return filterAndRankModels(ALL_CHOICES, query).slice(0, n).map(c => c.model.id);
}

describe('modelSearch QWERTY-weighted fuzzy matcher', () => {
  it('scores QWERTY adjacent key typos much closer than unrelated substitutions', () => {
    expect(keyboardEditDistance('goy', 'gpt')).toBeLessThan(1.0);
    expect(keyboardEditDistance('goy', 'veo')).toBeGreaterThan(2.0);
  });

  it('recovers common adjacent-key, missing-letter, and transposition typos', () => {
    // 核心例子：gpt 输成 goy
    expect(topIds('goy', 3)).toEqual(expect.arrayContaining(['gpt-image-2.6-sunburst', 'gpt-image-2']));
    // 换位：gtp → gpt，pgt → gpt，首字母邻键 hpt → gpt
    expect(topIds('gtp', 1)[0]).toContain('gpt-image');
    expect(topIds('pgt', 1)[0]).toContain('gpt-image');
    expect(topIds('hpt', 1)[0]).toContain('gpt-image');
    // 漏字/错字：vidu → vidi / midjourney → midjorney
    expect(topIds('vidi', 1)).toEqual(['viduq4-preview']);
    expect(topIds('midjorney', 1)).toEqual(['mj_imagine']);
    // 漏字：banan → Nano Banana
    expect(topIds('banan', 2)[0]).toContain('nano-banana');
    // 邻键错字：banama → Nano Banana
    expect(topIds('banama', 2)[0]).toContain('nano-banana');
    // 漏双写字母：sedance → Seedance
    expect(topIds('sedance', 2)[0]).toContain('seedance');
    // 邻键错字：seedreem / sedream → Seedream
    expect(topIds('seedreem', 2)[0]).toContain('seedream');
    expect(topIds('sedream', 2)[0]).toContain('seedream');
    // 换位：klnig → Kling
    expect(topIds('klnig', 2)[0]).toContain('kling');
    // 邻键错字：spra → Sora
    expect(topIds('spra', 1)).toEqual(['sora-2-pro']);
    // 邻键错字：vep → Veo
    expect(topIds('vep', 1)).toEqual(['veo-3.1']);
    // 漏字/错字：flx / flix → FLUX
    expect(topIds('flix', 1)).toEqual(['flux-3-image']);
    // 邻键：grol → Grok
    expect(topIds('grol', 1)).toEqual(['grok-imagine-image-2.0']);
  });

  it('supports abbreviations, multi-token queries, and Chinese aliases/descriptions', () => {
    expect(topIds('nbp', 1)).toEqual(['nano-banana-pro']);
    expect(topIds('goy 2.6', 2)).toEqual(['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare']);
    expect(topIds('可灵', 2)[0]).toContain('kling');
    expect(topIds('香蕉', 2)[0]).toContain('nano-banana');
    expect(topIds('首帧', 3)).toContain('grok-imagine-video-1.5');
    expect(filterAndRankModels(ALL_CHOICES, 'GIF').map(c => c.model.id)).toEqual([
      'gpt-image-2.6-sunburst',
      'gpt-image-2.6-flare',
    ]);
    expect(topIds('万相', 1)).toEqual(['wan2.7-image']);
  });

  it('finds GIF by channel capability even when multiple gateways list the same model', () => {
    const models = ['gpt-image-2.6-flare', 'gpt-image-2.6-1k'].map(id => ({ id, name: id, modality: 'image' as const }));
    const tuzi = { ...makeKey('内测', models), base_url: 'https://api.tu-zi.com/v1' };
    const hk = { ...makeKey('直连', [models[0]]), base_url: 'https://api.openai-hk.com/v1' };
    const choices = [tuzi, hk].flatMap(key => key.models.map(model => ({ key, model, modality: 'image' })));
    for (const query of ['GIF', '动图']) {
      expect(filterAndRankModels(choices, query).map(c => [c.key.alias, c.model.id])).toEqual([
        ['内测', 'gpt-image-2.6-1k'], ['直连', 'gpt-image-2.6-flare'],
      ]);
    }
  });

  it('does not cross-bleed sibling product lines under the same brand', () => {
    const sedanceIds = filterAndRankModels(ALL_CHOICES, 'sedance').map(c => c.model.id);
    expect(sedanceIds.every(id => id.includes('seedance'))).toBe(true);
    const soraIds = filterAndRankModels(ALL_CHOICES, 'sora').map(c => c.model.id);
    expect(soraIds).toEqual(['sora-2-pro']);
  });

  it('rejects unrelated gibberish without noisy false positives', () => {
    expect(filterAndRankModels(ALL_CHOICES, 'xyz')).toEqual([]);
    expect(filterAndRankModels(ALL_CHOICES, 'qwertyuiop')).toEqual([]);
    expect(filterAndRankModels(ALL_CHOICES, '不存在的模型')).toEqual([]);
  });
});

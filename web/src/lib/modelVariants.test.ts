import { describe, expect, it } from 'vitest';

import { groupModelVariants, modelPickerName } from './modelVariants';

const labels = (ids: string[]) => groupModelVariants(ids).map(series => ({
  key: series.key, labels: series.variants.map(variant => variant.label),
}));

describe('groupModelVariants', () => {
  it('groups resolution and tier suffixes into one series', () => {
    const base = 'gemini-3-pro-image-preview';
    const [series, ...rest] = groupModelVariants(
      [`${base}-vip`, `${base}-4k-vip`, base, `${base}-2k`, `${base}-4k`, `${base}-2k-vip`],
    );
    expect(rest).toEqual([]);
    expect(series.variants.map(variant => variant.label)).toEqual(['默认', '2K', '2K · VIP', '4K', '4K · VIP', 'VIP']);
    expect(series.variants.filter(variant => variant.isDefault).map(variant => variant.id)).toEqual([base]);
  });

  it('keeps separate catalog entries apart and files :save under its own model', () => {
    const series = groupModelVariants(['seedance-2.0-fast:save', 'seedance-2.0', 'seedance-2.0-fast']);
    expect(series.map(item => item.key)).toEqual(['seedance-2.0', 'seedance-2.0-fast']);
    expect(series[1]).toMatchObject({ name: 'Seedance 2.0 Fast', brand: 'bytedance' });
    expect(series[1].variants).toEqual([
      { id: 'seedance-2.0-fast', label: '默认', isDefault: true },
      { id: 'seedance-2.0-fast:save', label: 'save', isDefault: false },
    ]);
  });

  it('labels capability-direction suffixes', () => {
    expect(labels(['happyhorse-1.0-video-edit', 'happyhorse-1.0-r2v', 'happyhorse-1.0-t2v', 'happyhorse-1.0-i2v']))
      .toEqual([{ key: 'happyhorse-1.0', labels: ['图生', '文生', '参考图', '编辑'] }]);
  });

  it('does not strip words that name a different model', () => {
    expect(groupModelVariants(['qwen-image-3.0', 'qwen-image-3.0-pro']).map(series => series.key))
      .toEqual(['qwen-image-3.0', 'qwen-image-3.0-pro']);
  });

  it('matches the catalog after stripping suffixes the catalog does not know', () => {
    const [series] = groupModelVariants(['gpt-image-2.5-1k']);
    expect(series).toMatchObject({ key: 'gpt-image-2.5', name: 'GPT Image 2.5', brand: 'openai' });
    expect(series.variants).toEqual([{ id: 'gpt-image-2.5-1k', label: '1K', isDefault: true }]);
  });

  it('prefers -latest / -preview over suffixed variants when no plain id exists', () => {
    expect(labels(['foo-model-latest-4k', 'foo-model-latest'])).toEqual([
      { key: 'foo-model-latest', labels: ['默认', '4K'] },
    ]);
  });

  it('labels the differing part when one catalog entry covers several ids', () => {
    const [series] = groupModelVariants(['kling-v3-std', 'kling-v3']);
    expect(series.key).toBe('kling-3.0');
    expect(series.variants.map(variant => variant.label)).toEqual(['默认', 'std']);
  });

  it('orders catalog series by rank before uncatalogued ones by name', () => {
    expect(groupModelVariants(['zeta-model', 'alpha-model', 'seedance-2.0', 'gpt-image-2']).map(series => series.key))
      .toEqual(['gpt-image-2', 'seedance-2.0', 'alpha-model', 'zeta-model']);
  });
});

describe('modelPickerName', () => {
  const preview = 'gemini-3-pro-image-preview';
  const siblings = [preview, `${preview}-2k`, 'gpt-image-2.5', 'gpt-image-2.5-1k'];

  it.each([
    [preview, 'Nano Banana Pro'],
    [`${preview}-2k`, 'Nano Banana Pro · 2K'],
    ['gpt-image-2.5', 'GPT Image 2.5'],
    ['gpt-image-2.5-1k', 'GPT Image 2.5 · 1K'],
  ])('%s is %s', (id, name) => {
    expect(modelPickerName({ id }, siblings)).toBe(name);
  });

  it('labels a sized model even when it is the only one of its series', () => {
    expect(modelPickerName({ id: `${preview}-4k` }, [`${preview}-4k`])).toBe('Nano Banana Pro · 4K');
  });

  it('leaves models outside the catalog and names that already carry the label alone', () => {
    expect(modelPickerName({ id: 'hidream-i1-full-2k' }, ['hidream-i1-full', 'hidream-i1-full-2k'])).toBe('hidream-i1-full-2k');
    expect(modelPickerName({ id: `${preview}-2k`, name: 'Nano Banana Pro 2K' }, siblings)).toBe('Nano Banana Pro 2K');
  });
});

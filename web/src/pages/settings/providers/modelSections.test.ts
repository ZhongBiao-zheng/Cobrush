import { describe, expect, it } from 'vitest';
import type { KeyModel, RemoteModel } from '@/api/keys';
import { buildSections, groupSeries, modelEntries, type ModelGroup } from './modelSections';

const remote = (id: string): RemoteModel =>
  ({ id, name: id, category: 'image', modality: 'image', protocol: null, input_modalities: [] });
const stored = (id: string): KeyModel => ({ id, name: id, modality: 'image', protocol: null, input_modalities: [] });
const sections = (ids: string[], enabled: string[] = [], query = '', onlyEnabled = false) =>
  buildSections(modelEntries(enabled.map(stored), ids.map(remote), false), 'image', query, onlyEnabled);
const shape = (groups: ModelGroup[]) => groups.map(group => group.kind === 'series'
  ? group.key : `${group.key}[${group.family.members.map(view => view.full.key).join(',')}]`);

describe('buildSections 家族', () => {
  it('GPT Image 2.6 的三个系列归一个家族，家族按成员里最靠前的排名排', () => {
    const { disabled } = sections(['gpt-image-2', 'gpt-image-2.6', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']);
    expect(shape(disabled)).toEqual(['family:gpt-image-2.6[gpt-image-2.6-sunburst,gpt-image-2.6-flare,gpt-image-2.6]', 'gpt-image-2']);
  });

  it('Nano Banana Pro 和 Nano Banana 2 归一个家族，尺寸变体留在系列里', () => {
    const [family] = sections(['nano-banana-pro', 'nano-banana-pro-2k', 'nano-banana-2']).disabled;
    expect(shape([family])).toEqual(['family:nano-banana[nano-banana-pro,nano-banana-2]']);
    expect(groupSeries([family])[0].full.variants.map(variant => variant.id)).toEqual(['nano-banana-pro', 'nano-banana-pro-2k']);
  });

  it('家族在这家供应商只有一个系列时不出家族行；目录外的不进家族', () => {
    expect(shape(sections(['seedream-5.5', 'seedream-5.5-2k', 'hidream-i1-full', 'hidream-i1-full-2k']).disabled))
      .toEqual(['seedream-5.5', 'hidream-i1-full']);
  });

  it('家族里有一个系列启用就进已启用段，展开后仍列出全部系列；计数按系列', () => {
    const { enabled, disabled } = sections(['gpt-image-2.6', 'gpt-image-2.6-flare', 'gpt-image-2.6-flare-2k'],
      ['gpt-image-2.6-flare-2k']);
    expect(disabled).toEqual([]);
    const [group] = enabled;
    expect(group.kind === 'family' && [group.family.enabledSeries, group.family.all.length, group.family.members.length])
      .toEqual([1, 2, 2]);
  });

  it('搜家族名保留整个家族、不自动展开；搜系列名只留命中的系列并自动展开家族', () => {
    const ids = ['gpt-image-2.6', 'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst'];
    const [whole] = sections(ids, [], 'gpt image 2.6').disabled;
    expect(whole.kind === 'family' && [whole.family.members.length, whole.family.autoOpen]).toEqual([3, false]);
    const [hit] = sections(ids, [], 'flare').disabled;
    expect(shape([hit])).toEqual(['family:gpt-image-2.6[gpt-image-2.6-flare]']);
    expect(hit.kind === 'family' && [hit.family.all.length, hit.family.autoOpen]).toEqual([3, true]);
  });

  it('「仅看已启用」只留启用的系列并自动展开家族', () => {
    const [group] = sections(['gpt-image-2.6', 'gpt-image-2.6-flare'], ['gpt-image-2.6-flare'], '', true).enabled;
    expect(shape([group])).toEqual(['family:gpt-image-2.6[gpt-image-2.6-flare]']);
    expect(group.kind === 'family' && group.family.autoOpen).toBe(true);
  });
});

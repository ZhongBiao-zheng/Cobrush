/** 详情页模型区的纯数据整理（SPEC B3）：按页签分类、归系列、分成「已启用 / 推荐 / 其他」三段。 */
import type { KeyModel, RemoteModel } from '@/api/keys';
import { modelDisplayName } from '@/lib/modelCatalog';
import { groupModelVariants, type ModelSeries } from '@/lib/modelVariants';

export type ModelTab = 'image' | 'video' | 'audio' | 'text' | '3d' | 'unknown';
export const TAB_ORDER: readonly ModelTab[] = ['image', 'video', 'audio', 'text', '3d', 'unknown'];
export const TAB_LABELS: Record<ModelTab, string> = { image: '图片', video: '视频', audio: '音频', text: '对话', '3d': '3D', unknown: '未识别' };

/** 一个模型 id 在模型区里的样子：上游有就带 remote，已启用就带 enabled（手动添加的只有 enabled）。 */
export interface ModelEntry { id: string; tab: ModelTab; remote?: RemoteModel; enabled?: KeyModel }

const remoteTab = (model: RemoteModel): ModelTab =>
  model.category === 'unknown' || model.category === 'excluded' ? 'unknown' : model.category;

/** 合并上游列表与已启用模型；已启用模型按它存的类型归页签。未识别的只在「显示不支持的模型」时出现。 */
export function modelEntries(enabled: readonly KeyModel[], remote: readonly RemoteModel[], showUnsupported: boolean): ModelEntry[] {
  const byId = new Map<string, ModelEntry>();
  for (const model of remote) {
    const tab = remoteTab(model);
    if (tab === 'unknown' && !showUnsupported) continue;
    byId.set(model.id, { id: model.id, tab, remote: model });
  }
  for (const model of enabled) {
    byId.set(model.id, { ...byId.get(model.id), id: model.id, tab: model.modality ?? 'image', enabled: model });
  }
  return [...byId.values()];
}

/** 被藏起来的上游模型数：服务端过滤掉的，加上没打开「显示不支持的模型」时的未识别。 */
export function hiddenCount(remote: readonly RemoteModel[], excluded: number, showUnsupported: boolean) {
  return showUnsupported ? 0 : excluded + remote.filter(model => remoteTab(model) === 'unknown').length;
}

export function tabCounts(entries: readonly ModelEntry[]) {
  const counts = Object.fromEntries(TAB_ORDER.map(tab => [tab, 0])) as Record<ModelTab, number>;
  for (const entry of entries) counts[entry.tab] += 1;
  return counts;
}

/** 默认页签：已启用模型最多的那一类；都没启用时取第一个有模型的。 */
export function defaultTab(entries: readonly ModelEntry[]): ModelTab {
  const counts = tabCounts(entries);
  const enabled = tabCounts(entries.filter(entry => entry.enabled));
  const visible = TAB_ORDER.filter(tab => counts[tab] > 0);
  return visible.reduce<ModelTab | null>((best, tab) => best === null || enabled[tab] > enabled[best] ? tab : best, null) ?? 'image';
}

export interface SeriesView {
  /** 搜索、「仅看已启用」过滤后要显示的变体。 */
  series: ModelSeries;
  /** 完整系列：系列开关、计数按它算。 */
  full: ModelSeries;
  entries: Record<string, ModelEntry>;
  enabledCount: number;
}
export interface ModelSections { enabled: SeriesView[]; recommended: SeriesView[]; other: SeriesView[] }

/** 一个页签的三段：已启用（至少一个变体启用）、推荐（命中目录且未启用，按排名）、其他（都没命中）。
 *  搜索匹配系列名、显示名和原始 id：系列名命中保留全部变体，否则只留命中的变体。 */
export function buildSections(entries: readonly ModelEntry[], tab: ModelTab, query: string, onlyEnabled: boolean): ModelSections {
  const inTab = entries.filter(entry => entry.tab === tab);
  const byId = Object.fromEntries(inTab.map(entry => [entry.id, entry]));
  const needle = query.trim().toLowerCase();
  const matches = (entry: ModelEntry) => !needle || entry.id.toLowerCase().includes(needle)
    || (entry.enabled ? modelDisplayName(entry.enabled) : entry.remote?.name ?? '').toLowerCase().includes(needle);
  const sections: ModelSections = { enabled: [], recommended: [], other: [] };
  for (const series of groupModelVariants(inTab.map(entry => entry.id))) {
    const whole = !needle || series.name.toLowerCase().includes(needle);
    const variants = series.variants.filter(variant => (whole || matches(byId[variant.id]))
      && (!onlyEnabled || byId[variant.id].enabled));
    if (!variants.length) continue;
    const view: SeriesView = {
      series: variants.length === series.variants.length ? series : { ...series, variants },
      full: series,
      entries: Object.fromEntries(series.variants.map(variant => [variant.id, byId[variant.id]])),
      enabledCount: series.variants.filter(variant => byId[variant.id].enabled).length,
    };
    if (view.enabledCount > 0) sections.enabled.push(view);
    else if (series.rank !== undefined) sections.recommended.push(view);
    else sections.other.push(view);
  }
  return sections;
}

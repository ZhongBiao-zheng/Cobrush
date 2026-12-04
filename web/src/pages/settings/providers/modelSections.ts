/** 详情页模型区的纯数据整理（SPEC B3）：按页签分类、归「家族 → 系列 → 变体」、分成「已启用 / 未启用」两段。 */
import type { KeyModel, RemoteModel } from '@/api/keys';
import { modelDisplayName, modelFamily, type ModelBrand } from '@/lib/modelCatalog';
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
export interface FamilyView {
  key: string;
  name: string;
  brand?: ModelBrand;
  /** 搜索、「仅看已启用」过滤后要显示的系列。 */
  members: SeriesView[];
  /** 当前供应商在这个家族下的全部系列：计数、批量勾选按它算。 */
  all: SeriesView[];
  /** 至少启用一个变体的系列数。 */
  enabledSeries: number;
  /** 搜索或「仅看已启用」时，没命中家族名：自动展开，命中的系列看得见。 */
  autoOpen: boolean;
}
/** 一段里的一行：家族行（当前供应商在该家族下至少两个系列）或单独的系列行。key 用于展开状态，家族带 `family:` 前缀。 */
export type ModelGroup =
  | { kind: 'series'; key: string; view: SeriesView }
  | { kind: 'family'; key: string; family: FamilyView };
export interface ModelSections { enabled: ModelGroup[]; disabled: ModelGroup[] }

/** 上游明确标为不能生成的模型（embedding、rerank 等，只在「显示不支持的模型」时出现）：不能启用、不能勾选。 */
export const variantUnusable = (entries: SeriesView['entries'], id: string) =>
  entries[id]?.remote?.category === 'excluded' && !entries[id]?.enabled;
export const seriesUnusable = (view: SeriesView) => view.full.variants.every(variant => variantUnusable(view.entries, variant.id));

/** 家族行里的系列短名：去掉开头的家族名（「GPT Image 2.6 Flare」→「Flare」），去完为空叫「标准」；不以家族名开头的原样保留。 */
export function familyShortName(name: string, familyName: string) {
  if (!name.toLowerCase().startsWith(familyName.toLowerCase())) return name;
  const rest = name.slice(familyName.length);
  if (rest && !/^[\s·\-_:]/.test(rest)) return name;
  return rest.replace(/^[\s·\-_:]+/, '').trim() || '标准';
}

/** 一组行里的全部系列（家族展开成它要显示的系列）。 */
export function groupSeries(groups: readonly ModelGroup[]): SeriesView[] {
  return groups.flatMap(group => group.kind === 'series' ? [group.view] : group.family.members);
}

/** 一个页签的两段：已启用（系列至少一个变体启用；家族至少一个系列启用）、未启用。目录条目按排名在前，其余按名称；
 *  家族排在它排名最靠前的系列的位置。当前供应商在某家族下只有一个系列时不出家族行。
 *  搜索匹配家族名、系列名、显示名和原始 id：家族名命中保留整个家族，系列名命中保留全部变体，否则只留命中的变体。
 *  pinned：行 key → 是否在已启用段。给了就按它放（页面上开关后行不在两段之间跳），没给的行按启用状态算。 */
export function buildSections(entries: readonly ModelEntry[], tab: ModelTab, query: string, onlyEnabled: boolean,
  pinned?: ReadonlyMap<string, boolean>): ModelSections {
  const inTab = entries.filter(entry => entry.tab === tab);
  const byId = Object.fromEntries(inTab.map(entry => [entry.id, entry]));
  const needle = query.trim().toLowerCase();
  const filtering = needle !== '' || onlyEnabled;
  const matches = (entry: ModelEntry) => !needle || entry.id.toLowerCase().includes(needle)
    || (entry.enabled ? modelDisplayName(entry.enabled) : entry.remote?.name ?? '').toLowerCase().includes(needle);
  const viewOf = (series: ModelSeries, full: ModelSeries): SeriesView => ({
    series, full,
    entries: Object.fromEntries(full.variants.map(variant => [variant.id, byId[variant.id]])),
    enabledCount: full.variants.filter(variant => byId[variant.id].enabled).length,
  });
  const all = groupModelVariants(inTab.map(entry => entry.id));
  const familySize = new Map<string, number>();
  for (const series of all) if (series.family) familySize.set(series.family, (familySize.get(series.family) ?? 0) + 1);

  const ordered: ModelGroup[] = [];
  const families = new Map<string, FamilyView>();
  for (const series of all) {
    const family = (familySize.get(series.family ?? '') ?? 0) > 1 ? modelFamily(series.family) : undefined;
    const familyHit = Boolean(needle && family?.name.toLowerCase().includes(needle));
    const whole = !needle || familyHit || series.name.toLowerCase().includes(needle);
    const variants = series.variants.filter(variant => (whole || matches(byId[variant.id]))
      && (!onlyEnabled || byId[variant.id].enabled));
    const shown = variants.length ? viewOf(variants.length === series.variants.length ? series : { ...series, variants }, series) : null;
    if (!family) {
      if (shown) ordered.push({ kind: 'series', key: series.key, view: shown });
      continue;
    }
    let view = families.get(family.key);
    if (!view) {
      view = { ...family, members: [], all: [], enabledSeries: 0, autoOpen: false };
      families.set(family.key, view);
      ordered.push({ kind: 'family', key: `family:${family.key}`, family: view });
    }
    const full = viewOf(series, series);
    view.all.push(full);
    if (full.enabledCount > 0) view.enabledSeries += 1;
    if (shown) {
      view.members.push(shown);
      if (filtering && !familyHit) view.autoOpen = true;
    }
  }
  const sections: ModelSections = { enabled: [], disabled: [] };
  for (const group of ordered) {
    if (group.kind === 'family' && !group.family.members.length) continue;
    const on = pinned?.get(group.key)
      ?? (group.kind === 'series' ? group.view.enabledCount > 0 : group.family.enabledSeries > 0);
    (on ? sections.enabled : sections.disabled).push(group);
  }
  return sections;
}

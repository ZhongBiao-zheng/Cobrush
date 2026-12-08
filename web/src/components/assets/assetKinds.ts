import type { HistoryItem, HistoryKind } from '@/api/history';

/** 资产分类统一展示顺序：文本 → 图片 → 视频 → 音频（后续接入 3D 时在此注册表追加）。 */
export const ASSET_KIND_ORDER: readonly HistoryKind[] = ['text', 'image', 'video', 'audio'];

export type AssetKindFilter = 'all' | HistoryKind;

export const ASSET_FILTER_ORDER: readonly AssetKindFilter[] = ['all', ...ASSET_KIND_ORDER];

/** 生成历史仅保留媒体产物（图片 / 视频 / 音频），不含文本。 */
export type HistoryKindFilter = 'all' | 'image' | 'video' | 'audio';

export const HISTORY_FILTER_ORDER: readonly HistoryKindFilter[] = ['all', 'image', 'video', 'audio'];

export const ASSET_KIND_LABELS: Record<AssetKindFilter, string> = {
  all: '全部',
  text: '文本',
  image: '图片',
  video: '视频',
  audio: '音频',
};

/** 各媒介在网格视图下的专属排版模式。 */
export type SubtypeGridLayout = 'text-cards' | 'image-masonry' | 'video-grid' | 'audio-rows';

export const SUBTYPE_GRID_LAYOUT: Record<HistoryKind, SubtypeGridLayout> = {
  text: 'text-cards',
  image: 'image-masonry',
  video: 'video-grid',
  audio: 'audio-rows',
};

/** 按统一类型顺序把条目分组，仅保留当前非空的类型分区。 */
export function groupItemsByKind(items: readonly HistoryItem[]): [HistoryKind, HistoryItem[]][] {
  const buckets = new Map<HistoryKind, HistoryItem[]>();
  for (const item of items) {
    const bucket = buckets.get(item.kind);
    if (bucket) bucket.push(item);
    else buckets.set(item.kind, [item]);
  }
  const ordered: [HistoryKind, HistoryItem[]][] = [];
  for (const kind of ASSET_KIND_ORDER) {
    const rows = buckets.get(kind);
    if (rows?.length) {
      ordered.push([kind, rows]);
      buckets.delete(kind);
    }
  }
  // 兜底保留注册表外的新增类型，避免旧前端静默吞掉数据
  for (const [kind, rows] of buckets) {
    if (rows.length) ordered.push([kind, rows]);
  }
  return ordered;
}

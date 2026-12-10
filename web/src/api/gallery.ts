import { HISTORY_CHANGED } from './history';
import { requestJson } from './http';
export interface GalleryItem {
  /** studio / canvas 来源的图无角色归属，两字段为 null。 */
  character_id: string | null;
  /** 角色所属游戏项目；Studio 或未分类角色为 null。 */
  project_id?: string | null;
  asset_slot: 'portrait' | 'promo' | 'turnaround' | null;
  source?: 'character' | 'studio' | 'canvas';
  /** canvas 来源：图所在的画布项目与节点（首页「打开所在位置」定位用）。 */
  canvas_project_id?: string;
  canvas_node_id?: string;
  filename: string;
  path: string;
  job_id: string | null;
  mtime: number;
  /** 文件版本指纹（mtime_ns-size），拼入媒体查询串即可启用 immutable 浏览器强缓存。 */
  v?: string;
  /** 服务端文件头探测到的真实像素宽高，用于瀑布流首帧零跳动占位。 */
  width?: number;
  height?: number;
  rating?: number;
  /** 来源任务的主体提示词（大图说明行）；找不到任务为空串。 */
  prompt?: string;
}

/** 首页瀑布流缩略图地址（WebP 缓存 + immutable 强缓存）。 */
export function galleryThumbUrl(item: Pick<GalleryItem, 'path' | 'v'>, width = 512): string {
  const base = `/api/gallery/image?path=${encodeURIComponent(item.path)}&w=${width}`;
  return item.v ? `${base}&v=${encodeURIComponent(item.v)}` : base;
}

/** 大图查看 / 原件下载地址（保留原分辨率 + immutable 强缓存）。 */
export function galleryFullUrl(item: Pick<GalleryItem, 'path' | 'v'>): string {
  const base = `/api/gallery/image?path=${encodeURIComponent(item.path)}`;
  return item.v ? `${base}&v=${encodeURIComponent(item.v)}` : base;
}

/** 首页作品展示的全部图片（已按喜欢、评分排好）；首页按滚动分批渲染。 */
export async function fetchGalleryRecent(): Promise<GalleryItem[]> {
  const data = await requestJson<{ items?: GalleryItem[] }>(
    '/api/gallery/recent',
    '读取最近作品',
  );
  return Array.isArray(data.items) ? data.items : [];
}

export async function fetchGalleryHidden(): Promise<string[]> {
  const data = await requestJson<{ paths?: unknown }>('/api/gallery/hidden', '读取隐藏清单');
  return Array.isArray(data.paths) ? data.paths.filter((p): p is string => typeof p === 'string') : [];
}

export async function fetchHiddenCanvasProjects(): Promise<string[]> {
  const data = await requestJson<{ canvas_project_ids?: unknown }>('/api/gallery/hidden', '读取隐藏画布清单');
  return Array.isArray(data.canvas_project_ids)
    ? data.canvas_project_ids.filter((id): id is string => typeof id === 'string')
    : [];
}

export async function setGalleryHidden(path: string, hidden: boolean): Promise<string[]> {
  const data = await requestJson<{ paths: string[] }>(
    '/api/gallery/hidden',
    hidden ? '隐藏这张图' : '取消隐藏',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, hidden }),
    },
  );
  window.dispatchEvent(new Event(HISTORY_CHANGED));
  return data.paths;
}

export async function setCanvasProjectGalleryHidden(canvasProjectId: string, hidden: boolean): Promise<string[]> {
  const data = await requestJson<{ canvas_project_ids?: string[] }>(
    '/api/gallery/hidden',
    hidden ? '在首页隐藏画布作品' : '在首页展示画布作品',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ canvas_project_id: canvasProjectId, hidden }),
    },
  );
  window.dispatchEvent(new Event(HISTORY_CHANGED));
  return Array.isArray(data.canvas_project_ids) ? data.canvas_project_ids : [];
}

/** sidecar 存相对路径、job.output_paths 是绝对路径——后缀比对两态通吃。 */
export function isGalleryHidden(path: string, hiddenPaths: string[]): boolean {
  return hiddenPaths.some((h) => path === h || path.endsWith(`/${h}`));
}

/** 收藏清单（data_root 相对路径）。仅作标记 + 筛选，不影响首页作品展示。 */
export async function fetchGalleryFavorites(): Promise<string[]> {
  const data = await requestJson<{ paths?: unknown }>('/api/gallery/favorites', '读取收藏清单');
  return Array.isArray(data.paths) ? data.paths.filter((p): p is string => typeof p === 'string') : [];
}

export async function setGalleryFavorite(path: string, favorite: boolean): Promise<string[]> {
  const data = await requestJson<{ paths: string[] }>(
    '/api/gallery/favorites',
    favorite ? '收藏这张图' : '取消收藏',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, favorite }),
    },
  );
  return data.paths;
}

/** sidecar 存相对路径、job.output_paths 是绝对路径——后缀比对两态通吃（同 isGalleryHidden）。 */
export function isGalleryFavorited(path: string, favoritePaths: string[]): boolean {
  return favoritePaths.some((f) => path === f || path.endsWith(`/${f}`));
}

/** 评分清单（data_root 相对路径 → 0.5~5.0）。驱动首页高分优先排序 + 详情页展示。 */
export async function fetchGalleryRatings(): Promise<Record<string, number>> {
  const data = await requestJson<{ ratings?: unknown }>('/api/gallery/ratings', '读取评分');
  return isRatingMap(data.ratings) ? data.ratings : {};
}

export async function setGalleryRating(path: string, rating: number): Promise<Record<string, number>> {
  const data = await requestJson<{ ratings: Record<string, number> }>(
    '/api/gallery/ratings',
    '保存评分',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, rating }),
    },
  );
  return data.ratings;
}

/** sidecar 存相对路径、job.output_paths 是绝对路径——后缀比对两态通吃（同 isGalleryFavorited）。 */
export function getGalleryRating(path: string, ratings: Record<string, number>): number {
  for (const [k, v] of Object.entries(ratings)) {
    if (path === k || path.endsWith(`/${k}`)) return v;
  }
  return 0;
}

function isRatingMap(x: unknown): x is Record<string, number> {
  return typeof x === 'object' && x !== null && !Array.isArray(x)
    && Object.values(x).every((v) => typeof v === 'number');
}

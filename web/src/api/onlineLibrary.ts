import { request, requestJson } from './http';
import type { HistoryReference } from './history';
import { LIBRARY_CHANGED, type LibraryItem } from './library';

export type OnlineCategory = 'all' | 'character' | 'costume' | 'pose' | 'voice';
export type OnlineAssetCategory = Exclude<OnlineCategory, 'all'>;
export type OnlineMediaKind = 'image' | 'audio';

export interface OnlineSourceInfo {
  id: string;
  name: string;
  url: string;
  license: string;
  categories: OnlineAssetCategory[];
  count: number;
}

export interface OnlineCostumeSourceFacet {
  id: string;
  label: string;
}

export interface OnlineVoiceLanguageFacet {
  code: string;
  name: string;
  label: string;
  count: number;
}

export interface OnlineLibraryFacets {
  character_subcategories: string[];
  character_hair_lengths: string[];
  costume_subcategories: string[];
  costume_sources: OnlineCostumeSourceFacet[];
  pose_subcategories: string[];
  pose_systems: string[];
  pose_angles: string[];
  voice_languages: OnlineVoiceLanguageFacet[];
  voice_genders: string[];
  voice_types: string[];
}

export interface OnlineLibraryCounts {
  all: number;
  character: number;
  costume: number;
  pose: number;
  voice: number;
}

export interface OnlineLibraryStatus {
  synced: boolean;
  synced_at: string | null;
  counts: OnlineLibraryCounts;
  downloaded_count: number;
  downloaded_bytes: number;
  sources: OnlineSourceInfo[];
  facets: OnlineLibraryFacets;
}

export interface OnlineSyncResponse extends OnlineLibraryStatus {
  warnings: string[];
}

export interface OnlineAssetItem {
  id: string;
  provider: string;
  category: OnlineAssetCategory;
  media_kind: OnlineMediaKind;
  title: string;
  subtitle: string;
  subcategory: string;
  tags: string[];
  width: number | null;
  height: number | null;
  bytes: number | null;
  duration_seconds: number | null;
  sample_rate: number | null;
  language: string | null;
  language_code: string | null;
  language_label: string | null;
  gender: string | null;
  voice_type: string | null;
  pose_group_id: string | null;
  pose_code: string | null;
  pose_angle: string | null;
  pose_system: string | null;
  hair_length: string | null;
  costume_source: string | null;
  source_label: string;
  source_url: string;
  downloaded: boolean;
  cached_bytes: number | null;
  thumb_url: string | null;
  content_url: string;
}

export interface OnlinePoseGroup {
  group_id: string;
  title: string;
  subcategory: string;
  pose_system: string;
  pose_code: string;
  cover_item: OnlineAssetItem;
  variants: OnlineAssetItem[];
}

export interface OnlineItemsResponse {
  total: number;
  offset: number;
  limit: number;
  has_more: boolean;
  grouped: boolean;
  items: OnlineAssetItem[];
  groups: OnlinePoseGroup[];
}

export interface OnlineItemsQuery {
  category?: OnlineCategory;
  q?: string;
  subcategory?: string;
  subfilter?: string;
  angle?: string;
  group_poses?: boolean;
  language?: string;
  gender?: string;
  voice_type?: string;
  downloaded_only?: boolean;
  offset?: number;
  limit?: number;
}

export interface OnlineItemFailure {
  item_id: string;
  error: string;
}

export interface OnlineDownloadResponse {
  downloaded: string[];
  already_cached: string[];
  failed: OnlineItemFailure[];
  total_bytes: number;
}

export interface OnlineSaveResponse {
  saved: LibraryItem[];
  failed: OnlineItemFailure[];
}

export function getOnlineLibraryStatus(signal?: AbortSignal) {
  return requestJson<OnlineLibraryStatus>('/api/online-library/status', '读取在线资产库状态', { signal });
}

export function syncOnlineLibrary() {
  return requestJson<OnlineSyncResponse>('/api/online-library/sync', '同步在线资产目录', { method: 'POST' });
}

export function listOnlineLibraryItems(query: OnlineItemsQuery, signal?: AbortSignal) {
  const params = new URLSearchParams();
  if (query.category) params.set('category', query.category);
  if (query.q) params.set('q', query.q);
  if (query.subcategory) params.set('subcategory', query.subcategory);
  if (query.subfilter) params.set('subfilter', query.subfilter);
  if (query.angle) params.set('angle', query.angle);
  if (query.group_poses) params.set('group_poses', 'true');
  if (query.language) params.set('language', query.language);
  if (query.gender) params.set('gender', query.gender);
  if (query.voice_type) params.set('voice_type', query.voice_type);
  if (query.downloaded_only) params.set('downloaded_only', 'true');
  if (query.offset) params.set('offset', String(query.offset));
  if (query.limit) params.set('limit', String(query.limit));
  return requestJson<OnlineItemsResponse>(`/api/online-library/items?${params}`, '读取在线资产', { signal });
}

export function downloadOnlineAssets(itemIds: string[]) {
  return requestJson<OnlineDownloadResponse>('/api/online-library/items/download', '下载在线资产', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ item_ids: itemIds }),
  });
}

export async function saveOnlineAssets(itemIds: string[], target: string) {
  const result = await requestJson<OnlineSaveResponse>('/api/online-library/items/save', '收藏到我的资产库', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ item_ids: itemIds, target }),
  });
  if (result.saved.length > 0) {
    window.dispatchEvent(new Event(LIBRARY_CHANGED));
  }
  return result;
}

function extensionFromMime(mime: string, fallback: string) {
  if (mime.includes('webp')) return '.webp';
  if (mime.includes('png')) return '.png';
  if (mime.includes('jpeg') || mime.includes('jpg')) return '.jpg';
  if (mime.includes('wav')) return '.wav';
  if (mime.includes('mpeg') || mime.includes('mp3')) return '.mp3';
  return fallback;
}

function safeFilename(title: string, ext: string) {
  const cleaned = title.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim() || 'online-asset';
  return cleaned.toLowerCase().endsWith(ext) ? cleaned : cleaned + ext;
}

export function onlineItemToReference(item: OnlineAssetItem): HistoryReference {
  return {
    kind: item.media_kind,
    read: async () => {
      const response = await request(item.content_url, '读取在线资产');
      const blob = await response.blob();
      const mime = blob.type || (item.media_kind === 'audio' ? 'audio/wav' : 'image/webp');
      const ext = extensionFromMime(mime, item.media_kind === 'audio' ? '.wav' : '.webp');
      return new File([blob], safeFilename(item.title, ext), { type: mime });
    },
  };
}

export function formatOnlineBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatVoiceGender(gender: string | null | undefined): string {
  if (gender === 'female') return '女声';
  if (gender === 'male') return '男声';
  return '未标注';
}

export function formatVoiceType(type: string | null | undefined): string {
  if (type === 'native') return '原生';
  if (type === 'english_accent') return '英语口音';
  return type || '';
}

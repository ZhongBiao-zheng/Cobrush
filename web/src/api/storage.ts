import { requestJson } from './http';

export type StorageCategoryId = 'canvases' | 'studio' | 'library' | 'uploads' | 'trash' | 'models' | 'cache' | 'other';

export interface StorageUsage {
  data_root: string;
  total_bytes: number;
  /** 各项相加等于 total_bytes；`cache` 只含能按需重新生成、可一键清理的缩略图。 */
  categories: { id: StorageCategoryId; bytes: number }[];
  free_bytes: number | null;
}

export function fetchStorage(): Promise<StorageUsage> {
  return requestJson<StorageUsage>('/api/storage', '读取存储占用');
}

export function clearStorageCache(): Promise<StorageUsage & { freed_bytes: number }> {
  return requestJson('/api/storage/clear-cache', '清理缓存', { method: 'POST' });
}

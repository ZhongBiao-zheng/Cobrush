/**
 * 顶层页面轻量内存预热缓存：
 * - 首屏空闲时预拉画布列表、默认创作台任务与首页隐藏清单，消除首次切页 API 等待；
 * - 所有写入点与 SSE 任务完成事件主动失效，仅做秒级 SWR 首帧渲染，绝不阻断后台刷新。
 */
import { listCanvasProjects, listStudioAgentJobs } from '@/api/canvas';
import { fetchGalleryRecent, fetchHiddenCanvasProjects, type GalleryItem } from '@/api/gallery';
import type { CanvasProjectSummary } from '@/schema/canvas';
import type { Job } from '@/schema/jobs';

const CACHE_TTL_MS = 15_000;
let cacheEnabled = import.meta.env.MODE !== 'test';

export function setPageCacheEnabledForTest(enabled: boolean): void {
  cacheEnabled = enabled;
}

interface CacheBox<T> {
  value: T;
  at: number;
}

let galleryCache: CacheBox<GalleryItem[]> | null = null;
let canvasProjectsCache: CacheBox<{ projects: CanvasProjectSummary[]; hiddenIds: string[] }> | null = null;
const studioJobsCache = new Map<string, CacheBox<Job[]>>();
let prefetchScheduled = false;

function isFresh<T>(box: CacheBox<T> | null | undefined): box is CacheBox<T> {
  return Boolean(cacheEnabled && box && Date.now() - box.at <= CACHE_TTL_MS);
}

export function readCachedGalleryRecent(): GalleryItem[] | null {
  return isFresh(galleryCache) ? galleryCache.value : null;
}

export function writeCachedGalleryRecent(items: GalleryItem[]): void {
  galleryCache = { value: items, at: Date.now() };
}

export function invalidateGalleryRecentCache(): void {
  galleryCache = null;
}

export function readCachedCanvasProjects(): { projects: CanvasProjectSummary[]; hiddenIds: string[] } | null {
  return isFresh(canvasProjectsCache) ? canvasProjectsCache.value : null;
}

export function writeCachedCanvasProjects(projects: CanvasProjectSummary[], hiddenIds: string[]): void {
  canvasProjectsCache = { value: { projects, hiddenIds }, at: Date.now() };
}

export function invalidateCanvasProjectsCache(): void {
  canvasProjectsCache = null;
}

export function readCachedStudioJobs(sessionId: string): Job[] | null {
  const box = studioJobsCache.get(sessionId);
  return isFresh(box) ? box.value : null;
}

export function writeCachedStudioJobs(sessionId: string, jobs: Job[]): void {
  studioJobsCache.set(sessionId, { value: jobs, at: Date.now() });
}

export function invalidateStudioJobsCache(sessionId?: string): void {
  if (sessionId) studioJobsCache.delete(sessionId);
  else studioJobsCache.clear();
}

export function clearPrimaryPageCaches(): void {
  galleryCache = null;
  canvasProjectsCache = null;
  studioJobsCache.clear();
  prefetchScheduled = false;
}

/**
 * 浏览器真实运行时在首屏绘制完成后的空闲窗口预热相邻顶层标签数据；
 * 单元测试（Vitest MODE=test）下不发后台预热请求，避免干扰单测 fetch mock 断言。
 */
export function schedulePrimaryTabPrefetch(
  currentPath: string,
  defaultStudioSessionId: string,
): void {
  if (prefetchScheduled || typeof window === 'undefined' || import.meta.env.MODE === 'test') {
    return;
  }
  prefetchScheduled = true;
  const run = () => {
    if (currentPath !== '/' && !isFresh(galleryCache)) {
      void fetchGalleryRecent().then(writeCachedGalleryRecent).catch(() => undefined);
    }
    if (currentPath !== '/canvas' && !isFresh(canvasProjectsCache)) {
      void Promise.all([
        listCanvasProjects(),
        fetchHiddenCanvasProjects().catch(() => [] as string[]),
      ])
        .then(([projects, hiddenIds]) => writeCachedCanvasProjects(projects, hiddenIds))
        .catch(() => undefined);
    }
    if (currentPath !== '/studio' && !isFresh(studioJobsCache.get(defaultStudioSessionId))) {
      void listStudioAgentJobs(defaultStudioSessionId)
        .then(({ jobs }) => writeCachedStudioJobs(defaultStudioSessionId, jobs))
        .catch(() => undefined);
    }
  };
  const win = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  };
  if (typeof win.requestIdleCallback === 'function') {
    win.requestIdleCallback(run, { timeout: 600 });
  } else {
    window.setTimeout(run, 180);
  }
}

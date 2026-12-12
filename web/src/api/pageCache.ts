import { listCanvasProjects, listStudioAgentJobs } from '@/api/canvas';
import { fetchGalleryRecent, fetchHiddenCanvasProjects } from '@/api/gallery';
import type { Job } from '@/schema/jobs';

const CACHE_TTL_MS = 15_000;

/** 首次打开时复用导航预取；已有快照仅供首帧显示，挂载后仍校验。失效前发出的请求不能写回缓存。 */
function pageResource<T>(fetchData: () => Promise<T>) {
  let snapshot: { value: T; at: number } | null = null;
  let prefetched: Promise<T> | null = null;
  let generation = 0;
  let opened = false;
  const read = () => snapshot && Date.now() - snapshot.at <= CACHE_TTL_MS ? snapshot.value : null;
  async function refresh() {
    const request = ++generation;
    const value = await fetchData();
    if (request === generation && import.meta.env.MODE !== 'test') snapshot = { value, at: Date.now() };
    return value;
  }
  return {
    read,
    load() {
      opened = true;
      // 只复用尚在途的预取。提交、导入、重连触发的主动刷新不能拿到写入前的响应。
      const pending = prefetched;
      prefetched = null;
      return pending ?? refresh();
    },
    prefetch() {
      // 保活页自己判断回到前台时是否要刷新，预取不能替它把旧页面标为最新。
      if (opened || prefetched || read()) return;
      const request = refresh();
      prefetched = request;
      void request.catch(() => undefined).finally(() => {
        if (prefetched === request) prefetched = null;
      });
    },
    invalidate() {
      generation++;
      snapshot = null;
      prefetched = null;
    },
  };
}

export const galleryRecent = pageResource(fetchGalleryRecent);
export const canvasProjects = pageResource(async () => {
  const [projects, hiddenIds] = await Promise.all([
    listCanvasProjects(),
    fetchHiddenCanvasProjects().catch(() => [] as string[]),
  ]);
  return { projects, hiddenIds };
});

const studioSessions = new Map<string, ReturnType<typeof pageResource<Job[]>>>();
export function studioJobs(sessionId: string) {
  let resource = studioSessions.get(sessionId);
  if (!resource) {
    resource = pageResource(async () => (await listStudioAgentJobs(sessionId)).jobs);
    studioSessions.set(sessionId, resource);
  }
  return resource;
}

export function invalidateStudioJobsCache() {
  studioSessions.forEach(resource => resource.invalidate());
}

export function prefetchPrimaryTab(path: string, sessionId: string | null) {
  if (path === '/') galleryRecent.prefetch();
  if (path === '/canvas') canvasProjects.prefetch();
  if (path === '/studio' && sessionId) studioJobs(sessionId).prefetch();
}

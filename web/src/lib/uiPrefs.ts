import { requestJson } from '@/api/http';

/** 界面偏好与已读记录，存在数据目录的 `.config/ui-prefs.json`（服务端 `/api/ui-prefs`）。
 *
 * 不放 localStorage：5174 被占时服务顺延到别的端口，网页 origin 一变 localStorage 就整个换一份，
 * 公告重弹、更新日志已读丢失。键名用短横线小写（`announcements-seen`）。
 */
export type UiPrefs = Record<string, unknown>;

export const UI_PREF_KEYS = {
  announcementsSeen: 'announcements-seen',
  changelogSeen: 'changelog-seen',
  navMode: 'nav-mode',
} as const;

let cachedPrefs: UiPrefs | null = null;
let inflightLoad: Promise<UiPrefs | null> | null = null;

type LoadUiPrefs = (() => Promise<UiPrefs | null>) & {
  /** 返回当前进程内已加载过的界面偏好快照；尚未加载过返回 null。 */
  peek?: () => UiPrefs | null;
};

/** 读不到时返回 null：调用方据此「什么都不做」，不能把读失败当成首次使用。
 *  并发的同帧读取复用同一个在途请求，解析后同步刷新内存快照供后续同步读取。 */
export const loadUiPrefs: LoadUiPrefs = Object.assign(
  function loadUiPrefs(): Promise<UiPrefs | null> {
    if (inflightLoad) return inflightLoad;
    const req = requestJson<{ prefs?: unknown }>('/api/ui-prefs', '读取界面偏好')
      .then(body => {
        const next = body?.prefs && typeof body.prefs === 'object' && !Array.isArray(body.prefs)
          ? body.prefs as UiPrefs
          : {};
        cachedPrefs = next;
        return next;
      })
      .catch(() => null)
      .finally(() => {
        if (inflightLoad === req) inflightLoad = null;
      });
    inflightLoad = req;
    return req;
  },
  {
    peek: (): UiPrefs | null => cachedPrefs,
  },
);

/** 写一个键；失败只少记一次已读，不打断界面。 */
export function saveUiPref(key: string, value: unknown): Promise<void> {
  if (cachedPrefs) cachedPrefs = { ...cachedPrefs, [key]: value };
  return requestJson(`/api/ui-prefs/${encodeURIComponent(key)}`, '保存界面偏好', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ value }),
  }).then(() => undefined, () => undefined);
}

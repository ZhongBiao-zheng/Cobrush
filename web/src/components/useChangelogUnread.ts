import { useEffect, useState } from 'react';

import { CURRENT_VERSION, hasUnreadChangelog } from '@/lib/changelogVersion';
import { loadUiPrefs, saveUiPref, UI_PREF_KEYS } from '@/lib/uiPrefs';

/** 已读版本存在数据目录（lib/uiPrefs），端口顺延换了 origin 也不丢。 */
export const SEEN_EVENT = 'cobrush:changelog-seen';

export function saveSeenVersion(version: string) {
  void saveUiPref(UI_PREF_KEYS.changelogSeen, version);
  window.dispatchEvent(new Event(SEEN_EVENT));
}

/** 是否有未读更新：顶栏齿轮和「关于」里的更新日志共用。
 *
 * 首次使用静默标已读（新用户不该被历史更新拦住），只有「读过旧版本后升级」才算未读；打开日志即标已读。
 */
export function useChangelogUnread() {
  const [unread, setUnread] = useState(false);
  useEffect(() => {
    let active = true;
    void loadUiPrefs().then(prefs => {
      if (!active || !prefs) return;
      const stored = prefs[UI_PREF_KEYS.changelogSeen];
      const seen = typeof stored === 'string' ? stored : null;
      setUnread(hasUnreadChangelog(seen));
      if (seen === null) void saveUiPref(UI_PREF_KEYS.changelogSeen, CURRENT_VERSION);
    });
    const onSeen = () => setUnread(false);
    window.addEventListener(SEEN_EVENT, onSeen);
    return () => { active = false; window.removeEventListener(SEEN_EVENT, onSeen); };
  }, []);
  return unread;
}

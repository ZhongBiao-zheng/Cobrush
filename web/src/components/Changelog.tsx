import { useEffect, useState } from 'react';

import { GitHubIcon } from '@/components/GitHubIcon';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import {
  CHANGELOG,
  CHANGE_KIND_LABEL,
  CURRENT_VERSION,
  PROJECT_GITHUB_URL,
  groupChanges,
  hasUnreadChangelog,
  type ChangelogEntry,
} from '@/lib/changelog';
import { OPEN_ANNOUNCEMENT_EVENT, pinnedAnnouncements, useAnnouncements } from '@/lib/announcements';
import { ChangelogAnnouncements } from '@/components/ChangelogAnnouncements';
import { loadUiPrefs, saveUiPref, UI_PREF_KEYS } from '@/lib/uiPrefs';
import { Button } from '@/components/ui/button';
import { useScrollFade } from '@/components/ui/scroll-fade';


function VersionBlock({
  entry,
  isFirst,
  isNew,
}: {
  entry: ChangelogEntry;
  isFirst: boolean;
  isNew: boolean;
}) {
  return (
    <section className={isFirst ? '' : 'border-t border-border pt-6'}>
      {/* 版本号与日期紧邻左对齐：它们是一个语义单元（哪一版、什么时候）。
          日期右对齐会把这对信息拆成两栏，视线要横跨整个面板才配得上。 */}
      <div className="flex items-baseline gap-2">
        {/* 未读时版本号转黄铜色：不额外加「新」标签，省一个元素也省一次阅读 */}
        <span
          className={['tabular-nums text-xs', isNew ? 'text-primary' : 'text-muted-foreground'].join(
            ' ',
          )}
        >
          v{entry.version}
        </span>
        <span aria-hidden className="text-xs text-muted-foreground/40">
          ·
        </span>
        <time className="text-xs text-muted-foreground" dateTime={entry.date}>
          {entry.date}
        </time>
      </div>
      {/* headline 用 serif：本仓把衬线留给「作品的名字」（空状态、角色名），
          每版的主题句用同一手法，日志读起来像画廊展签而不是发版公告 */}
      <h3 className="mt-1 font-display text-base text-foreground">{entry.headline}</h3>

      <div className="mt-4 flex flex-col gap-4">
        {groupChanges(entry.changes).map(([kind, list]) => (
          <div key={kind}>
            <h4
              className={[
                'text-xs',
                kind === 'feat' ? 'text-primary' : 'text-muted-foreground',
              ].join(' ')}
            >
              {CHANGE_KIND_LABEL[kind]}
            </h4>
            <ul className="mt-2 flex flex-col gap-2">
              {list.map((c, i) => (
                <li key={i} className="flex gap-2">
                  {/* 发丝圆点：条目常换行到两三行，没有行首标记时上一条的末行会和下一条黏在一起 */}
                  <span
                    aria-hidden
                    className="mt-2 size-1 shrink-0 rounded-full bg-muted-foreground/40"
                  />
                  <span className="text-sm text-muted-foreground">{c.text}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

/** 已读版本存在数据目录（lib/uiPrefs），端口顺延换了 origin 也不丢。 */
const SEEN_EVENT = 'cobrush:changelog-seen';
function saveSeenVersion(version: string) {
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

/** 设置 → 通用 → 关于 里的「更新日志」一行，点「打开」弹出全部版本。 */
export function ChangelogRow() {
  const [open, setOpen] = useState(false);
  const unread = useChangelogUnread();
  /** 正文上下边缘渐隐，明示上下还有版本；宽度随滚动连续收放，到头不跳。 */
  const fadeRef = useScrollFade<HTMLDivElement>();
  const pinned = pinnedAnnouncements(useAnnouncements());

  function openLog() {
    saveSeenVersion(CURRENT_VERSION);
    setOpen(true);
  }

  return (
    <div className="flex items-center justify-between gap-3 px-4.5 py-3.5">
      <span className="relative text-sm">
        更新日志
        {unread && (
          <span aria-label="有未读更新" data-testid="changelog-unread-dot"
            className="absolute -right-2.5 top-0.5 size-1.5 rounded-full bg-primary" />
        )}
      </span>
      <Button variant="ghost" size="sm" type="button" data-testid="changelog-trigger" onClick={openLog}>打开</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent aria-describedby={undefined} data-testid="changelog-panel"
          // 密集文本不用玻璃：透底会让正文难读（DESIGN.md 组件配方同「选项弹窗」一条）
          className="flex max-h-[80dvh] max-w-xl flex-col gap-0 overflow-hidden p-0">
          {/* 标题栏不跟着滚：滚到第三个版本时仍要知道自己在读什么、当前是哪一版 */}
          <div className="flex shrink-0 items-baseline gap-2 border-b border-border px-5 pb-4 pt-5 pr-12">
            <DialogTitle className="text-base font-medium text-foreground">更新日志</DialogTitle>
            <span className="tabular-nums text-xs text-muted-foreground">当前 v{CURRENT_VERSION}</span>
          </div>
          <div
            ref={fadeRef}
            data-testid="changelog-body"
            className="scroll-fade-y flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto stable-scroll px-5 pb-5 pt-4"
          >
            {pinned.length > 0 && (
              <ChangelogAnnouncements
                announcements={pinned}
                onOpen={announcement => {
                  setOpen(false);
                  window.dispatchEvent(new CustomEvent(OPEN_ANNOUNCEMENT_EVENT, { detail: announcement.id }));
                }}
              />
            )}
            {CHANGELOG.map((entry, index) => (
              <VersionBlock
                key={entry.version}
                entry={entry}
                isFirst={index === 0 && pinned.length === 0}
                isNew={unread && index === 0}
              />
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** 「关于」里的项目仓库入口。 */
export function GitHubRow() {
  return (
    <div className="flex items-center justify-between gap-3 px-4.5 py-3.5">
      <span className="text-sm">GitHub</span>
      <a
        href={PROJECT_GITHUB_URL}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="GitHub 项目仓库（新标签页打开）"
        className="inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-sm text-muted-foreground transition-colors hover:bg-secondary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
      >
        <GitHubIcon />打开
      </a>
    </div>
  );
}

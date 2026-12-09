import { useEffect, useRef, useState } from 'react';
import { AddIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, LoadingIcon } from '@/components/ui/icons';

import { ConnectionInterrupted } from '@/api/connection';
import { listKeys, patchKey, previewModels, type KeyView } from '@/api/keys';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import { SwapLabel } from '@/components/ui/swap-label';
import { SwapIcon } from '@/components/ui/swap-icon';
import { RevealImage } from '@/components/ui/reveal-image';
import { useRetained } from '@/components/ui/retained';
import {
  KEYS_CHANGED_EVENT,
  OPEN_ANNOUNCEMENT_EVENT,
  announcementsInSameRelease,
  findCandidates,
  latestUnseenAnnouncement,
  loadAnnouncements,
  loadSeenAnnouncements,
  markAnnouncementsSeen,
  pinnedAnnouncements,
  useAnnouncements,
  withAddedModels,
  type Announcement,
  type ModelCandidate,
} from '@/lib/announcements';
import { keyName, providerLabel } from '@/lib/providerLabels';
import { PROVIDER_PRESETS, providerPresetId } from '@/pages/settings/providerPresets';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';

interface KeyScan {
  key: KeyView;
  candidates: ModelCandidate[];
}

type Step =
  | { kind: 'intro' }
  | { kind: 'scanning' }
  | { kind: 'confirm'; scans: KeyScan[] }
  | { kind: 'done'; count: number };

const selectionKey = (alias: string, modelId: string) => `${alias}\u0000${modelId}`;

/** 团队网关、本机工具、订阅、网页账号不提供常规 `/models` 拉取。 */
const NON_PREVIEW_PROVIDERS = new Set(['atelier', 'chatgpt', 'comfyui', 'jimeng_cli', 'pippit_cli', 'web_account', 'agy_cli']);
const RUNNINGHUB_HOSTS = new Set(['https://www.runninghub.ai', 'https://www.runninghub.cn']);
/** 限制同源并发数，给浏览器 HTTP/1.1 6 连接池留出 SSE 与连接心跳的槽位。 */
const SCAN_CONCURRENCY = 3;

function canScanKey(key: KeyView): boolean {
  if (key.enabled === false) return false;
  if (NON_PREVIEW_PROVIDERS.has(key.provider)) return false;
  if (key.provider === 'workbuddy') return key.auth_mode === 'key';
  const base = (key.base_url ?? '').trim().replace(/\/$/, '');
  if (!base || RUNNINGHUB_HOSTS.has(base)) return false;
  const preset = PROVIDER_PRESETS.find(item => item.id === providerPresetId(key));
  return preset?.executable !== false;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let fatal: unknown = null;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (fatal === null) {
      const index = next++;
      if (index >= items.length) return;
      try {
        results[index] = await worker(items[index]);
      } catch (err) {
        fatal = err;
        return;
      }
    }
  });
  await Promise.all(runners);
  if (fatal !== null) throw fatal;
  return results;
}

/** 只列出拉取成功且匹配到候选模型的供应商；失败和未开通的不展示。 */
const visibleScans = (scans: KeyScan[]) => scans.filter(item => item.candidates.length > 0);

/** 启动时弹出最新一条未读公告；关掉即记为已读。更新日志顶部的公告区按 id 通过事件再次打开，这时可翻那一区的全部公告。
 *  第一次运行（没有已读记录）把现有公告全部静默记为已读；一个供应商都没有时也不弹：
 *  新用户刚进来，公告只会挡住输入框。 */
export function AnnouncementHost() {
  const announcements = useAnnouncements();
  // undefined = 还没人操作，按「最新一条未读」自动弹；null = 已关闭；字符串 = 当前显示的公告 id。
  const [openedId, setOpenedId] = useState<string | null | undefined>(undefined);
  // 从更新日志点开的：翻页范围和更新日志顶部的公告区一致；启动自动弹出的只翻同一批。
  const [fromChangelog, setFromChangelog] = useState(false);
  // null = 还没读到（或读失败）已读记录与供应商列表：这时不自动弹。
  const [seen, setSeen] = useState<string[] | null>(null);
  const [hasKeys, setHasKeys] = useState(false);
  useEffect(() => {
    let active = true;
    void Promise.all([
      loadSeenAnnouncements(), listKeys().then(body => Array.isArray(body?.keys) && body.keys.length > 0).catch(() => false), loadAnnouncements(),
    ]).then(([stored, keys, items]) => {
      if (!active || stored === null) return;
      setHasKeys(keys);
      // 第一次运行：现有公告（可能为空）全部记为已读，之后发的新公告才会弹。
      setSeen(stored === undefined ? markAnnouncementsSeen(items, []) : stored);
    });
    return () => { active = false; };
  }, []);
  const announcement = openedId === undefined
    ? (seen && hasKeys ? latestUnseenAnnouncement(announcements, seen) : null)
    : announcements.find(item => item.id === openedId) ?? null;

  useEffect(() => {
    const open = (event: Event) => {
      const id = (event as CustomEvent<string | undefined>).detail;
      setFromChangelog(true);
      setOpenedId(announcements.find(item => item.id === id)?.id ?? announcements[0]?.id ?? null);
    };
    window.addEventListener(OPEN_ANNOUNCEMENT_EVENT, open);
    return () => window.removeEventListener(OPEN_ANNOUNCEMENT_EVENT, open);
  }, [announcements]);

  // 关闭后沿用最后一条公告的内容，让退场动画带着原内容播完。
  const shown = useRetained(announcement);
  if (!shown) return null;
  const siblings = fromChangelog ? pinnedAnnouncements(announcements) : announcementsInSameRelease(shown, announcements);
  const index = siblings.findIndex(item => item.id === shown.id);
  const step = (offset: -1 | 1) => {
    const target = siblings[index + offset];
    return target ? () => setOpenedId(target.id) : undefined;
  };
  return (
    <AnnouncementDialog
      open={Boolean(announcement)}
      announcement={shown}
      pager={siblings.length > 1 ? { index, total: siblings.length, onPrevious: step(-1), onNext: step(1) } : undefined}
      onClose={() => {
        if (seen) setSeen(markAnnouncementsSeen(announcements, seen));
        setOpenedId(null);
      }}
    />
  );
}

/** 同一次发版有多条公告时的翻页；到头的一侧不给回调，箭头置灰。 */
export interface AnnouncementPager {
  index: number;
  total: number;
  onPrevious?: () => void;
  onNext?: () => void;
}

/** 公告弹窗。翻页只换内容区（按公告 id 重挂、淡入），弹窗与遮罩不动，翻页时遮罩不会亮一下。 */
export function AnnouncementDialog({ open = true, announcement, pager, onClose }: {
  open?: boolean;
  announcement: Announcement;
  pager?: AnnouncementPager;
  onClose: () => void;
}) {
  const paged = useRef(false);
  const firstId = useRef(announcement.id);
  if (announcement.id !== firstId.current) paged.current = true;
  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent hideClose className="max-w-md gap-0 overflow-hidden p-0">
        <DialogClose
          aria-label="关闭"
          className="absolute right-5 top-5 z-10 grid size-8 place-items-center rounded-full bg-scrim text-white backdrop-blur-glass transition-colors hover:bg-scrim/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
        >
          <CloseIcon aria-hidden="true" />
        </DialogClose>
        <AnnouncementBody key={announcement.id} announcement={announcement} pager={pager} onClose={onClose}
          className={paged.current ? 'content-swap-in' : undefined} />
      </DialogContent>
    </Dialog>
  );
}

function AnnouncementBody({ announcement, pager, onClose, className }: {
  announcement: Announcement;
  pager?: AnnouncementPager;
  onClose: () => void;
  className?: string;
}) {
  const [step, setStep] = useState<Step>({ kind: 'intro' });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [imageFailed, setImageFailed] = useState(false);

  async function scan() {
    setStep({ kind: 'scanning' });
    setError(null);
    try {
      const { keys } = await listKeys();
      const scannable = keys.filter(canScanKey);
      const rawScans = await mapWithConcurrency(scannable, SCAN_CONCURRENCY, async (key): Promise<KeyScan | null> => {
        try {
          const { models } = await previewModels({ alias: key.alias });
          const candidates = findCandidates(models, announcement.models, key.models);
          return candidates.length > 0 ? { key, candidates } : null;
        } catch (scanError) {
          if (scanError instanceof ConnectionInterrupted) throw scanError;
          return null;
        }
      });
      const scans = rawScans.filter((item): item is KeyScan => item !== null);
      setSelected(new Set(scans.flatMap(item => item.candidates
        .filter(candidate => candidate.kind === 'exact' && !candidate.added)
        .map(candidate => selectionKey(item.key.alias, candidate.model.id)))));
      setStep({ kind: 'confirm', scans });
    } catch (scanError) {
      setError((scanError as Error).message);
      setStep({ kind: 'intro' });
    }
  }

  async function save(scans: KeyScan[]) {
    setSaving(true);
    setError(null);
    let count = 0;
    try {
      for (const item of scans) {
        const picked = item.candidates
          .filter(candidate => !candidate.added && selected.has(selectionKey(item.key.alias, candidate.model.id)))
          .map(candidate => candidate.model);
        if (!picked.length) continue;
        await patchKey(item.key.alias, { models: withAddedModels(item.key, picked) });
        count += picked.length;
      }
      window.dispatchEvent(new Event(KEYS_CHANGED_EVENT));
      setStep({ kind: 'done', count });
    } catch (saveError) {
      setError((saveError as Error).message);
    } finally {
      setSaving(false);
    }
  }

  function toggle(key: string) {
    setSelected(current => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  return (
      <div className={className}>
        {(step.kind === 'intro' || step.kind === 'scanning') && (
          <>
            {/* 卡片式（Mobbin：Perplexity / Recraft）：图片铺满顶部，圆角交给外框 overflow-hidden 裁。 */}
            {!imageFailed && (
              <RevealImage
                src={announcement.imageUrl}
                alt=""
                className="aspect-video w-full bg-secondary object-cover"
                onError={() => setImageFailed(true)}
              />
            )}
            <div className="space-y-2 p-5">
              <DialogTitle className="font-semibold leading-snug">{announcement.title}</DialogTitle>
              <DialogDescription>{announcement.summary}</DialogDescription>
              {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
              {/* 模型标签、翻页与快速添加同一排：标签就是「快速添加」要加的东西，放一起不另起一行。 */}
              <div className="flex items-center gap-1 pt-2">
                <ul className="mr-auto flex min-w-0 flex-1 flex-wrap gap-1.5">
                  {announcement.models.map(model => (
                    <li key={model.name} className="rounded-md border border-border px-2 py-0.5 text-xs text-muted-foreground">
                      {model.name}
                    </li>
                  ))}
                </ul>
                {pager && (
                  <div className="flex shrink-0 items-center gap-1 text-xs tabular-nums text-muted-foreground">
                    <Button variant="ghost" size="icon" className="size-8" aria-label="上一条公告" disabled={!pager.onPrevious} onClick={pager.onPrevious}>
                      <ChevronLeftIcon aria-hidden="true" />
                    </Button>
                    <span>{pager.index + 1} / {pager.total}</span>
                    <Button variant="ghost" size="icon" className="size-8" aria-label="下一条公告" disabled={!pager.onNext} onClick={pager.onNext}>
                      <ChevronRightIcon aria-hidden="true" />
                    </Button>
                  </div>
                )}
                <Button size="sm" className="shrink-0" disabled={step.kind === 'scanning'} onClick={() => void scan()}>
                  <SwapIcon swapKey={step.kind === 'scanning'}>
                    {step.kind === 'scanning' ? <LoadingIcon className="animate-spin" aria-hidden="true" /> : <AddIcon aria-hidden="true" />}
                  </SwapIcon>
                  <SwapLabel active={step.kind === 'scanning'} on="查找中…" off="快速添加" />
                </Button>
              </div>
            </div>
          </>
        )}

        {step.kind === 'confirm' && (
          <div className="space-y-4 p-5">
            <DialogTitle>添加到供应商</DialogTitle>
            <DialogDescription className="sr-only">勾选要加入各供应商模型列表的模型</DialogDescription>
            <div className="max-h-80 space-y-4 overflow-y-auto">
              {!visibleScans(step.scans).length && <p className="text-sm text-muted-foreground">暂无供应商开通</p>}
              {visibleScans(step.scans).map(item => (
                <section key={item.key.alias} className="space-y-1.5">
                  <h3 className="text-xs text-muted-foreground">
                    {keyName(item.key)} · {providerLabel(item.key.provider, item.key.alias)}
                  </h3>
                  {item.candidates.map(candidate => {
                    const key = selectionKey(item.key.alias, candidate.model.id);
                    return (
                      <Label key={candidate.model.id} className="flex items-center gap-2 rounded-md px-1 py-1 text-sm hover:bg-secondary/40">
                        <Checkbox
                          disabled={candidate.added}
                          checked={candidate.added || selected.has(key)}
                          onCheckedChange={() => toggle(key)}
                        />
                        <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{candidate.model.id}</span>
                      </Label>
                    );
                  })}
                </section>
              ))}
            </div>
            {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
            <DialogFooter>
              <Button variant="outline" size="sm" disabled={saving} onClick={() => setStep({ kind: 'intro' })}>返回</Button>
              <Button size="sm" disabled={saving || selected.size === 0} onClick={() => void save(step.scans)}>
                <SwapLabel active={saving} on="添加中…" off={`添加 ${selected.size} 个`} />
              </Button>
            </DialogFooter>
          </div>
        )}

        {step.kind === 'done' && (
          <div className="space-y-4 p-5">
            <DialogTitle>{step.count ? `已添加 ${step.count} 个模型` : '没有需要添加的模型'}</DialogTitle>
            <DialogDescription className="sr-only">添加结果</DialogDescription>
            <DialogFooter>
              <Button size="sm" onClick={onClose}>完成</Button>
            </DialogFooter>
          </div>
        )}
      </div>
  );
}

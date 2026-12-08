import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { HistoryReference } from '@/api/history';
import {
  downloadOnlineAssets,
  formatOnlineBytes,
  formatVoiceGender,
  formatVoiceType,
  getOnlineLibraryStatus,
  listOnlineLibraryItems,
  onlineItemToReference,
  saveOnlineAssets,
  syncOnlineLibrary,
  type OnlineAssetItem,
  type OnlineCategory,
  type OnlineLibraryStatus,
  type OnlinePoseGroup,
} from '@/api/onlineLibrary';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  AddImageIcon,
  BookmarkIcon,
  CanvasIcon,
  CloseIcon,
  DownloadIcon,
  InfoIcon,
  LoadingIcon,
  RetryIcon,
  SearchIcon,
} from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Segmented, SegmentedItem } from '@/components/ui/segmented';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';
import { FolderPicker } from './FolderPicker';
import {
  OnlineImageCard,
  OnlinePoseGroupCard,
  OnlinePreviewDialog,
  OnlineSourcesDialog,
  OnlineVoiceCard,
  type OnlineCardActions,
} from './OnlineAssetCards';

const ALL_VALUE = '__all__';
const PAGE_SIZE = 48;

const CATEGORY_TABS: { value: OnlineCategory; label: string }[] = [
  { value: 'all', label: '全部素材' },
  { value: 'character', label: '角色' },
  { value: 'costume', label: '服装' },
  { value: 'pose', label: '姿势' },
  { value: 'voice', label: '音色' },
];

const POSE_ANGLES = ['正面', '斜侧', '侧面', '俯视', '仰视'];

function formatSyncTime(iso: string | null): string {
  if (!iso) return '未同步';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '已同步';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
}

export function OnlineAssetLibraryView({
  onReference,
  onCanvas,
  onDone,
  panelWidth = 960,
}: {
  onReference: (items: HistoryReference[]) => Promise<void>;
  onCanvas?: (items: HistoryReference[]) => Promise<void>;
  onDone?: () => void;
  panelWidth?: number;
}) {
  const [status, setStatus] = useState<OnlineLibraryStatus | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [statusError, setStatusError] = useState('');

  // 筛选状态
  const [category, setCategory] = useState<OnlineCategory>('character');
  const [queryInput, setQueryInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [subcategory, setSubcategory] = useState('');
  const [subfilter, setSubfilter] = useState('');
  const [angle, setAngle] = useState('');
  const [groupPoses, setGroupPoses] = useState(false);
  const [language, setLanguage] = useState('');
  const [gender, setGender] = useState('');
  const [voiceType, setVoiceType] = useState('');
  const [downloadedOnly, setDownloadedOnly] = useState(false);

  // 列表与分页状态
  const [items, setItems] = useState<OnlineAssetItem[]>([]);
  const [groups, setGroups] = useState<OnlinePoseGroup[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState('');

  // 交互状态
  const [selectedMap, setSelectedMap] = useState<Record<string, OnlineAssetItem>>({});
  const [downloadingIds, setDownloadingIds] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [saveTargets, setSaveTargets] = useState<OnlineAssetItem[] | null>(null);
  const [previewTarget, setPreviewTarget] = useState<{ item: OnlineAssetItem; group?: OnlinePoseGroup } | null>(null);
  const [sourcesOpen, setSourcesOpen] = useState(false);

  // 音色试听（全局单音频）
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [audioState, setAudioState] = useState<{
    itemId: string | null;
    playing: boolean;
    loading: boolean;
    progress: number;
  }>({ itemId: null, playing: false, loading: false, progress: 0 });

  const autoSyncedRef = useRef(false);
  const requestSeqRef = useRef(0);

  // 搜索词防抖
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(queryInput.trim()), 240);
    return () => window.clearTimeout(timer);
  }, [queryInput]);

  // 卸载时停掉正在试听的音频
  useEffect(() => {
    return () => {
      if (audioRef.current) {
        audioRef.current.pause();
        audioRef.current.src = '';
      }
    };
  }, []);

  const runSync = useCallback(async (silent = false) => {
    setSyncing(true);
    setStatusError('');
    try {
      const next = await syncOnlineLibrary();
      setStatus(next);
      if (!silent) {
        if (next.warnings.length > 0) {
          notify.info(`目录已同步（${next.counts.all} 项），部分源跳过：${next.warnings[0]}`);
        } else {
          notify.info(`在线目录已同步，共 ${next.counts.all} 项素材`);
        }
      }
    } catch (e) {
      const msg = errorText(e);
      setStatusError(msg);
      if (!silent) notify.error(msg);
    } finally {
      setSyncing(false);
    }
  }, []);

  // 初次读取状态；未同步时自动同步一次
  useEffect(() => {
    const controller = new AbortController();
    getOnlineLibraryStatus(controller.signal)
      .then(result => {
        if (controller.signal.aborted) return;
        setStatus(result);
        setStatusError('');
        if (!result.synced && !autoSyncedRef.current) {
          autoSyncedRef.current = true;
          void runSync(true);
        }
      })
      .catch(e => {
        if (!controller.signal.aborted) setStatusError(errorText(e));
      });
    return () => controller.abort();
  }, [runSync]);

  const queryParams = useMemo(
    () => ({
      category,
      q: debouncedQuery || undefined,
      subcategory: subcategory || undefined,
      subfilter: subfilter || undefined,
      angle: category === 'pose' && !groupPoses && angle ? angle : undefined,
      group_poses: category === 'pose' && groupPoses,
      language: category === 'voice' && language ? language : undefined,
      gender: category === 'voice' && gender ? gender : undefined,
      voice_type: category === 'voice' && voiceType ? voiceType : undefined,
      downloaded_only: downloadedOnly || undefined,
      limit: PAGE_SIZE,
    }),
    [category, debouncedQuery, subcategory, subfilter, angle, groupPoses, language, gender, voiceType, downloadedOnly],
  );

  const loadPage = useCallback(
    async (offset: number, append: boolean) => {
      if (!status?.synced) return;
      const seq = ++requestSeqRef.current;
      if (append) setLoadingMore(true);
      else setLoading(true);
      setListError('');
      try {
        const res = await listOnlineLibraryItems({ ...queryParams, offset });
        if (seq !== requestSeqRef.current) return;
        setTotal(res.total);
        setHasMore(res.has_more);
        if (res.grouped) {
          setItems([]);
          setGroups(current => (append ? [...current, ...res.groups] : res.groups));
        } else {
          setGroups([]);
          setItems(current => (append ? [...current, ...res.items] : res.items));
        }
      } catch (e) {
        if (seq === requestSeqRef.current) setListError(errorText(e));
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [queryParams, status?.synced],
  );

  useEffect(() => {
    if (status?.synced) void loadPage(0, false);
  }, [loadPage, status?.synced, status?.synced_at]);

  const switchCategory = (next: OnlineCategory) => {
    setCategory(next);
    setSubcategory('');
    setSubfilter('');
    setAngle('');
    setLanguage('');
    setGender('');
    setVoiceType('');
    if (next !== 'pose') setGroupPoses(false);
  };

  const markDownloaded = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    setItems(current => current.map(item => (idSet.has(item.id) ? { ...item, downloaded: true } : item)));
    setGroups(current =>
      current.map(group => ({
        ...group,
        cover_item: idSet.has(group.cover_item.id) ? { ...group.cover_item, downloaded: true } : group.cover_item,
        variants: group.variants.map(v => (idSet.has(v.id) ? { ...v, downloaded: true } : v)),
      })),
    );
    setSelectedMap(current => {
      const next = { ...current };
      for (const id of ids) {
        if (next[id]) next[id] = { ...next[id], downloaded: true };
      }
      return next;
    });
    setPreviewTarget(current => {
      if (!current) return null;
      return {
        item: idSet.has(current.item.id) ? { ...current.item, downloaded: true } : current.item,
        group: current.group
          ? {
              ...current.group,
              cover_item: idSet.has(current.group.cover_item.id)
                ? { ...current.group.cover_item, downloaded: true }
                : current.group.cover_item,
              variants: current.group.variants.map(v => (idSet.has(v.id) ? { ...v, downloaded: true } : v)),
            }
          : undefined,
      };
    });
  }, []);

  const handleToggleItem = useCallback((item: OnlineAssetItem) => {
    setSelectedMap(current => {
      if (current[item.id]) {
        const next = { ...current };
        delete next[item.id];
        return next;
      }
      return { ...current, [item.id]: item };
    });
  }, []);

  const handleDownload = useCallback(
    async (targets: OnlineAssetItem[]) => {
      if (targets.length === 0) return;
      const ids = targets.map(t => t.id);
      setDownloadingIds(current => new Set([...current, ...ids]));
      try {
        const res = await downloadOnlineAssets(ids);
        const okIds = [...res.downloaded, ...res.already_cached];
        markDownloaded(okIds);
        if (res.failed.length > 0) {
          notify.error(`部分下载失败（${res.failed.length} 项）：${res.failed[0].error}`);
        } else if (res.downloaded.length > 0) {
          const sizeText = formatOnlineBytes(res.total_bytes);
          notify.info(`已下载 ${res.downloaded.length} 项到本地缓存${sizeText ? `（${sizeText}）` : ''}`);
        } else {
          notify.info('所选素材已在本地缓存中');
        }
      } catch (e) {
        notify.error(errorText(e));
      } finally {
        setDownloadingIds(current => {
          const next = new Set(current);
          ids.forEach(id => next.delete(id));
          return next;
        });
      }
    },
    [markDownloaded],
  );

  const handleSend = useCallback(
    async (targets: OnlineAssetItem[]) => {
      if (targets.length === 0 || busy) return;
      setBusy(true);
      try {
        const refs = targets.map(onlineItemToReference);
        if (onCanvas) {
          await onCanvas(refs);
        } else {
          await onReference(refs);
        }
        markDownloaded(targets.map(t => t.id));
        onDone?.();
      } catch (e) {
        notify.error(errorText(e));
      } finally {
        setBusy(false);
      }
    },
    [busy, markDownloaded, onCanvas, onDone, onReference],
  );

  const handleVoiceToggle = useCallback(
    (item: OnlineAssetItem) => {
      if (!audioRef.current) {
        audioRef.current = new Audio();
      }
      const audio = audioRef.current;

      if (audioState.itemId === item.id && audioState.playing) {
        audio.pause();
        setAudioState(current => ({ ...current, playing: false }));
        return;
      }

      audio.pause();
      audio.onended = null;
      audio.ontimeupdate = null;
      audio.onerror = null;

      setAudioState({ itemId: item.id, playing: false, loading: true, progress: 0 });
      audio.src = item.content_url;
      audio.ontimeupdate = () => {
        if (audio.duration > 0) {
          setAudioState(current =>
            current.itemId === item.id
              ? { ...current, progress: Math.min(1, audio.currentTime / audio.duration) }
              : current,
          );
        }
      };
      audio.onended = () => {
        setAudioState({ itemId: item.id, playing: false, loading: false, progress: 0 });
      };
      audio.onerror = () => {
        setAudioState({ itemId: null, playing: false, loading: false, progress: 0 });
        notify.error('音色试听失败，请稍后重试');
      };
      void audio
        .play()
        .then(() => {
          setAudioState({ itemId: item.id, playing: true, loading: false, progress: 0 });
          markDownloaded([item.id]);
        })
        .catch(() => {
          setAudioState({ itemId: null, playing: false, loading: false, progress: 0 });
          notify.error('音色试听失败，请稍后重试');
        });
    },
    [audioState.itemId, audioState.playing, markDownloaded],
  );

  const selectedItems = useMemo(() => Object.values(selectedMap), [selectedMap]);
  const selectedIds = useMemo(() => new Set(Object.keys(selectedMap)), [selectedMap]);
  const selectedBytes = useMemo(
    () => selectedItems.reduce((sum, item) => sum + (item.cached_bytes ?? item.bytes ?? 0), 0),
    [selectedItems],
  );

  const visibleSelectableItems = useMemo(
    () => (category === 'pose' && groupPoses ? groups.map(g => g.cover_item) : items),
    [category, groupPoses, groups, items],
  );
  const allVisibleSelected =
    visibleSelectableItems.length > 0 && visibleSelectableItems.every(item => selectedIds.has(item.id));

  const toggleSelectLoaded = () => {
    if (allVisibleSelected) {
      setSelectedMap(current => {
        const next = { ...current };
        visibleSelectableItems.forEach(item => delete next[item.id]);
        return next;
      });
    } else {
      setSelectedMap(current => {
        const next = { ...current };
        visibleSelectableItems.forEach(item => {
          next[item.id] = item;
        });
        return next;
      });
    }
  };

  const cardActions: OnlineCardActions = useMemo(
    () => ({
      selectedIds,
      downloadingIds,
      busy,
      hasCanvas: Boolean(onCanvas),
      onToggle: handleToggleItem,
      onDownload: targetItems => void handleDownload(targetItems),
      onSave: targetItems => setSaveTargets(targetItems),
      onSend: targetItems => void handleSend(targetItems),
      onPreview: (item, group) => setPreviewTarget({ item, group }),
    }),
    [busy, downloadingIds, handleDownload, handleSend, handleToggleItem, onCanvas, selectedIds],
  );

  const facets = status?.facets;
  const loadedCount = category === 'pose' && groupPoses ? groups.length : items.length;
  const unitLabel = category === 'pose' && groupPoses ? '组' : '项';
  const sendLabel = onCanvas ? '发送到画布' : '用作参考';
  const SendIcon = onCanvas ? CanvasIcon : AddImageIcon;

  const compact = panelWidth < 640;
  const mediaGridClass = panelWidth >= 960
    ? 'grid grid-cols-4 gap-3'
    : panelWidth >= 660
      ? 'grid grid-cols-3 gap-3'
      : 'grid grid-cols-2 gap-2.5';
  const voiceGridClass = panelWidth >= 900
    ? 'grid grid-cols-3 gap-3'
    : panelWidth >= 560
      ? 'grid grid-cols-2 gap-2.5'
      : 'grid grid-cols-1 gap-2';

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* 顶栏：分类 + 同步与来源 */}
      <div className={compact ? 'space-y-2 border-b border-border px-3 py-2.5' : 'space-y-2.5 border-b border-border px-5 py-3'}>
        <div className="flex flex-wrap items-center gap-2">
          <Segmented aria-label="素材大类" className={compact ? 'w-full grid-cols-5' : 'grid-cols-5'}>
            {CATEGORY_TABS.map(tab => (
              <SegmentedItem
                key={tab.value}
                value={tab.value}
                selected={category === tab.value}
                onSelect={() => switchCategory(tab.value)}
                className={compact ? 'px-1.5 text-xs' : 'px-3 text-xs'}
              >
                {compact && tab.value === 'all' ? '全部' : tab.label}
              </SegmentedItem>
            ))}
          </Segmented>

          <div className="relative min-w-36 flex-1">
            <SearchIcon
              size="sm"
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              aria-label="搜索在线素材"
              placeholder="搜索名称、标签、姿势…"
              value={queryInput}
              onChange={e => setQueryInput(e.target.value)}
              className="h-8 rounded-full bg-card/60 pl-8 pr-7 text-xs"
            />
            {queryInput && (
              <Button
                variant="ghost"
                size="icon"
                aria-label="清空搜索"
                onClick={() => setQueryInput('')}
                className="absolute right-1 top-1/2 size-6 -translate-y-1/2 rounded-full"
              >
                <CloseIcon size="sm" />
              </Button>
            )}
          </div>

          <Button variant="outline" size="sm" className="h-8 px-2.5 text-xs" onClick={() => setSourcesOpen(true)}>
            <InfoIcon size="sm" />
            {!compact && '素材来源'}
          </Button>
          <Button variant="outline" size="sm" className="h-8 px-2.5 text-xs" disabled={syncing} onClick={() => void runSync(false)}>
            {syncing ? <LoadingIcon size="sm" className="animate-spin" /> : <RetryIcon size="sm" />}
            {syncing ? '同步中…' : compact ? '同步' : '同步在线目录'}
          </Button>
        </div>

        {/* 二级条件行 */}
        <div className="flex flex-wrap items-center gap-2">
          {category === 'character' && facets && (
            <>
              <Select value={subcategory || ALL_VALUE} onValueChange={v => setSubcategory(v === ALL_VALUE ? '' : v)}>
                <SelectTrigger aria-label="角色分区" className="h-8 w-36 text-xs">
                  <SelectValue placeholder="全部分区" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_VALUE}>全部分区</SelectItem>
                  {facets.character_subcategories.map(opt => (
                    <SelectItem key={opt} value={opt}>{opt}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={subfilter || ALL_VALUE} onValueChange={v => setSubfilter(v === ALL_VALUE ? '' : v)}>
                <SelectTrigger aria-label="发长" className="h-8 w-32 text-xs">
                  <SelectValue placeholder="全部发长" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_VALUE}>全部发长</SelectItem>
                  {facets.character_hair_lengths.map(opt => (
                    <SelectItem key={opt} value={opt}>{opt}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          )}

          {category === 'costume' && facets && (
            <>
              <Select value={subfilter || ALL_VALUE} onValueChange={v => setSubfilter(v === ALL_VALUE ? '' : v)}>
                <SelectTrigger aria-label="服装来源" className="h-8 w-36 text-xs">
                  <SelectValue placeholder="全部风格" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_VALUE}>全部风格</SelectItem>
                  {facets.costume_sources.map(opt => (
                    <SelectItem key={opt.id} value={opt.id}>{opt.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={subcategory || ALL_VALUE} onValueChange={v => setSubcategory(v === ALL_VALUE ? '' : v)}>
                <SelectTrigger aria-label="服装分类" className="h-8 w-36 text-xs">
                  <SelectValue placeholder="全部分类" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_VALUE}>全部分类</SelectItem>
                  {facets.costume_subcategories.map(opt => (
                    <SelectItem key={opt} value={opt}>{opt}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          )}

          {category === 'pose' && facets && (
            <>
              <Segmented aria-label="姿势浏览方式" className="grid-cols-2">
                <SegmentedItem
                  value="grouped"
                  selected={groupPoses}
                  onSelect={() => {
                    setGroupPoses(true);
                    setAngle('');
                  }}
                  className="px-2.5 text-xs"
                >
                  按姿势分组
                </SegmentedItem>
                <SegmentedItem
                  value="single"
                  selected={!groupPoses}
                  onSelect={() => setGroupPoses(false)}
                  className="px-2.5 text-xs"
                >
                  按单张浏览
                </SegmentedItem>
              </Segmented>

              {!groupPoses && (
                <Segmented aria-label="姿势角度" className="grid-cols-6">
                  <SegmentedItem
                    value="all"
                    selected={!angle}
                    onSelect={() => setAngle('')}
                    className="px-2 text-xs"
                  >
                    全部角度
                  </SegmentedItem>
                  {(facets.pose_angles.length > 0 ? facets.pose_angles : POSE_ANGLES).map(a => (
                    <SegmentedItem
                      key={a}
                      value={a}
                      selected={angle === a}
                      onSelect={() => setAngle(a)}
                      className="px-2 text-xs"
                    >
                      {a}
                    </SegmentedItem>
                  ))}
                </Segmented>
              )}

              <Select value={subfilter || ALL_VALUE} onValueChange={v => setSubfilter(v === ALL_VALUE ? '' : v)}>
                <SelectTrigger aria-label="姿势体系" className="h-8 w-40 text-xs">
                  <SelectValue placeholder="全部体系" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_VALUE}>全部体系</SelectItem>
                  {facets.pose_systems.map(opt => (
                    <SelectItem key={opt} value={opt}>{opt}</SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <Select value={subcategory || ALL_VALUE} onValueChange={v => setSubcategory(v === ALL_VALUE ? '' : v)}>
                <SelectTrigger aria-label="姿势分类" className="h-8 w-32 text-xs">
                  <SelectValue placeholder="全部分类" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_VALUE}>全部分类</SelectItem>
                  {facets.pose_subcategories.map(opt => (
                    <SelectItem key={opt} value={opt}>{opt}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          )}

          {category === 'voice' && facets && (
            <>
              <Select value={language || ALL_VALUE} onValueChange={v => setLanguage(v === ALL_VALUE ? '' : v)}>
                <SelectTrigger aria-label="音色语种" className="h-8 w-40 text-xs">
                  <SelectValue placeholder="全部语种" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_VALUE}>全部语种</SelectItem>
                  {facets.voice_languages.map(lang => (
                    <SelectItem key={lang.code + ':' + lang.name} value={lang.code}>
                      {lang.label} ({lang.count})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <Select value={gender || ALL_VALUE} onValueChange={v => setGender(v === ALL_VALUE ? '' : v)}>
                <SelectTrigger aria-label="音色性别" className="h-8 w-28 text-xs">
                  <SelectValue placeholder="全部性别" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_VALUE}>全部性别</SelectItem>
                  {facets.voice_genders.map(g => (
                    <SelectItem key={g} value={g}>{formatVoiceGender(g)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>

              <Select value={voiceType || ALL_VALUE} onValueChange={v => setVoiceType(v === ALL_VALUE ? '' : v)}>
                <SelectTrigger aria-label="音色类型" className="h-8 w-32 text-xs">
                  <SelectValue placeholder="全部类型" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={ALL_VALUE}>全部类型</SelectItem>
                  {facets.voice_types.map(t => (
                    <SelectItem key={t} value={t}>{formatVoiceType(t)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          )}

          <div className="ml-auto flex items-center gap-2">
            <Checkbox
              id="online-downloaded-only"
              checked={downloadedOnly}
              onCheckedChange={checked => setDownloadedOnly(Boolean(checked))}
            />
            <Label htmlFor="online-downloaded-only" className="cursor-pointer text-xs text-muted-foreground">
              仅已下载
            </Label>
          </div>
        </div>
      </div>

      {/* 统计与批量操作栏 */}
      <div className={compact ? 'flex flex-wrap items-center gap-2 border-b border-border bg-panel px-3 py-2' : 'flex flex-wrap items-center gap-2 border-b border-border bg-panel px-5 py-2'}>
        <span className="text-xs text-muted-foreground tabular-nums">
          {status?.synced
            ? loading
              ? '加载中…'
              : `${total} ${unitLabel} · 已加载 ${loadedCount} ${unitLabel} · 同步于 ${formatSyncTime(status.synced_at)}`
            : syncing
              ? '同步在线目录中…'
              : '尚未同步在线目录'}
        </span>

        <div className="ml-auto flex flex-wrap items-center gap-1.5">
          {selectedItems.length > 0 && (
            <>
              <span className="text-xs text-foreground tabular-nums">已勾选 {selectedItems.length} 项</span>
              <Button variant="ghost" size="sm" onClick={() => setSelectedMap({})}>
                清空勾选
              </Button>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => setSaveTargets(selectedItems)}>
                <BookmarkIcon />
                收藏到资产库
              </Button>
              <Button size="sm" disabled={busy} onClick={() => void handleSend(selectedItems)}>
                <SendIcon />
                {sendLabel}
              </Button>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void handleDownload(selectedItems)}>
                <DownloadIcon />
                下载所选 {selectedItems.length}
                {selectedBytes > 0 ? ` · ${formatOnlineBytes(selectedBytes)}` : ''}
              </Button>
            </>
          )}
          {visibleSelectableItems.length > 0 && (
            <Button variant="ghost" size="sm" onClick={toggleSelectLoaded}>
              {allVisibleSelected ? '取消已加载' : '选择已加载'}
            </Button>
          )}
        </div>
      </div>

      {/* 列表主区 */}
      <div className={compact ? 'min-h-0 flex-1 overflow-y-auto px-3 py-3' : 'min-h-0 flex-1 overflow-y-auto px-5 py-4'}>
        {statusError && (
          <div role="alert" className="mb-4 flex items-center justify-between rounded-lg border border-border bg-panel px-4 py-3 text-sm">
            <span>{statusError}</span>
            <Button variant="outline" size="sm" disabled={syncing} onClick={() => void runSync(false)}>
              重试同步
            </Button>
          </div>
        )}

        {listError && (
          <div role="alert" className="mb-4 flex items-center justify-between rounded-lg border border-border bg-panel px-4 py-3 text-sm">
            <span>{listError}</span>
            <Button variant="outline" size="sm" onClick={() => void loadPage(0, false)}>
              重试
            </Button>
          </div>
        )}

        {syncing && !status?.synced ? (
          <div className="flex h-64 flex-col items-center justify-center gap-3 text-center">
            <LoadingIcon size="xl" className="animate-spin text-muted-foreground" />
            <p className="text-sm text-muted-foreground">正在拉取开源参考目录（角色、服装、姿势、音色）…</p>
          </div>
        ) : !status?.synced ? (
          <div className="flex h-64 flex-col items-center justify-center gap-3 text-center">
            <p className="font-display text-display italic text-foreground/70">在线目录未就绪</p>
            <p className="text-sm text-muted-foreground">点击同步拉取开源角色、服装、姿势与音色目录，素材按需下载。</p>
            <Button size="sm" onClick={() => void runSync(false)}>
              同步在线目录
            </Button>
          </div>
        ) : loading && loadedCount === 0 ? (
          <div className="flex h-64 items-center justify-center gap-2 text-sm text-muted-foreground">
            <LoadingIcon className="animate-spin" />
            <span>加载中…</span>
          </div>
        ) : loadedCount === 0 ? (
          <div className="flex h-64 flex-col items-center justify-center gap-2 text-center">
            <p className="font-display text-display italic text-foreground/70">没有匹配的素材</p>
            <p className="text-sm text-muted-foreground">调整筛选条件或关键词试试。</p>
          </div>
        ) : category === 'pose' && groupPoses ? (
          <div className={mediaGridClass}>
            {groups.map(group => (
              <OnlinePoseGroupCard key={group.group_id} group={group} actions={cardActions} />
            ))}
          </div>
        ) : category === 'voice' ? (
          <div className={voiceGridClass}>
            {items.map(item => (
              <OnlineVoiceCard
                key={item.id}
                item={item}
                playing={audioState.itemId === item.id && audioState.playing}
                loading={audioState.itemId === item.id && audioState.loading}
                progress={audioState.itemId === item.id ? audioState.progress : 0}
                onPlayToggle={handleVoiceToggle}
                actions={cardActions}
              />
            ))}
          </div>
        ) : (
          <div className={mediaGridClass}>
            {items.map(item =>
              item.media_kind === 'audio' ? (
                <OnlineVoiceCard
                  key={item.id}
                  item={item}
                  playing={audioState.itemId === item.id && audioState.playing}
                  loading={audioState.itemId === item.id && audioState.loading}
                  progress={audioState.itemId === item.id ? audioState.progress : 0}
                  onPlayToggle={handleVoiceToggle}
                  actions={cardActions}
                />
              ) : (
                <OnlineImageCard key={item.id} item={item} actions={cardActions} />
              ),
            )}
          </div>
        )}

        {hasMore && (
          <div className="mt-6 flex justify-center">
            <Button
              variant="outline"
              size="sm"
              disabled={loadingMore}
              onClick={() => void loadPage(loadedCount, true)}
            >
              {loadingMore ? (
                <>
                  <LoadingIcon className="animate-spin" />
                  加载中…
                </>
              ) : (
                `加载更多（剩余 ${Math.max(0, total - loadedCount)} ${unitLabel}）`
              )}
            </Button>
          </div>
        )}
      </div>

      {/* 收藏目标资产库选择器 */}
      <FolderPicker
        open={Boolean(saveTargets)}
        includeFavorites
        onClose={() => setSaveTargets(null)}
        onChoose={async folder => {
          const targets = saveTargets ?? [];
          if (targets.length === 0) return;
          const res = await saveOnlineAssets(
            targets.map(t => t.id),
            folder.id,
          );
          markDownloaded(targets.map(t => t.id));
          if (res.failed.length > 0 && res.saved.length === 0) {
            notify.error(`收藏失败：${res.failed[0].error}`);
          } else if (res.failed.length > 0) {
            notify.info(`已收藏 ${res.saved.length} 项到「${folder.name}」，${res.failed.length} 项失败`);
          } else {
            notify.info(`已收藏 ${res.saved.length} 项到「${folder.name}」`);
          }
        }}
      />

      {/* 大图 / 姿势多角度预览 */}
      <OnlinePreviewDialog
        target={previewTarget}
        onClose={() => setPreviewTarget(null)}
        onSwitchItem={nextItem =>
          setPreviewTarget(current => (current ? { ...current, item: nextItem } : null))
        }
        actions={cardActions}
      />

      {/* 素材来源说明 */}
      <OnlineSourcesDialog
        open={sourcesOpen}
        onClose={() => setSourcesOpen(false)}
        sources={status?.sources ?? []}
      />
    </div>
  );
}

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { deleteHistoryOutputs, HISTORY_CHANGED, HISTORY_JOB_FINISHED, HISTORY_RECONNECTED, downloadHistory, historyKey, type HistoryItem, type HistoryKind, type HistoryReference } from '@/api/history';
import { downloadLibrary, libraryWrite, LIBRARY_CHANGED, OPEN_FOLDER, type LibraryFolder } from '@/api/library';
import { AudioIcon, CanvasIcon, ChevronRightIcon, EditIcon, ImageIcon, MoveIcon, CopyIcon, TextIcon, VideoIcon } from '@/components/ui/icons';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { FolderPicker } from './FolderPicker';
import { useMenuCloseAction } from './useMenuCloseAction';
import { request } from '@/api/http';
import { restoreTrash } from '@/api/trash';
import { useRetained } from '@/components/ui/retained';
import { SelectionHighlight } from '@/components/ui/selection-highlight';
import { isImeKeyEvent, useImeGuard } from '@/lib/ime';
import { Lightbox } from '@/components/Lightbox';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { CloseIcon, LoadingIcon, RetryIcon, SearchIcon } from '@/components/ui/icons';
import { Hint } from '@/components/ui/tooltip';
import { Input } from '@/components/ui/input';
import { errorText } from '@/lib/errorText';
import { MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { notify } from '@/lib/notify';
import { loadUiPrefs, saveUiPref } from '@/lib/uiPrefs';
import { AssetMasonry, computeMasonryLayout } from './AssetMasonry';
import { ASSET_KIND_LABELS, HISTORY_FILTER_ORDER, SUBTYPE_GRID_LAYOUT, groupItemsByKind, type AssetKindFilter, type HistoryKindFilter } from './assetKinds';
import { FolderAudioRow, FolderTextCard, HistoryCard, HistoryListRow, historyActions, historyRatio, type HistoryAction } from './HistoryCard';
import { readTeamMedia } from './teamAssetUse';
import { useHistoryPages } from './useHistoryPages';
import { useDelayedFlag } from '@/pages/settings/usage/useDelayedFlag';
import { cn } from '@/lib/utils';

type Kind = AssetKindFilter;
type Position = { kind: Kind; q: string; top: number };

function KindSectionIcon({ kind }: { kind: HistoryKind }) {
  const Icon = kind === 'text' ? TextIcon : kind === 'video' ? VideoIcon : kind === 'audio' ? AudioIcon : ImageIcon;
  return <Icon size="sm" className="text-muted-foreground" />;
}
type Reference = (items: HistoryReference[]) => Promise<void>;
const positionKey = 'asset-panel-position';
let lastWrite = Promise.resolve();
const DAY_HEADER_HEIGHT = 32;
const SECTION_MARGIN = 12;
const MASONRY_GAP = 8;
const LIST_ROW_HEIGHT = 58;
const LIST_ROW_GAP = 4;
const VIRTUAL_OVERSCAN = 320;
const SCROLL_BUCKET = 80;

function positionFromPrefs(prefs: Record<string, unknown> | null): Position {
  const saved = prefs?.[positionKey] as Partial<Position> | null;
  const savedKind = saved?.kind;
  const validKind: HistoryKindFilter = savedKind && (HISTORY_FILTER_ORDER as readonly string[]).includes(savedKind)
    ? savedKind as HistoryKindFilter
    : 'all';
  return {
    kind: validKind,
    q: typeof saved?.q === 'string' ? saved.q : '',
    top: Math.max(0, Number(saved?.top) || 0),
  };
}

export function dayLabel(value: string, now = new Date()) {
  const date = new Date(value);
  if (date.toDateString() === now.toDateString()) return '今天';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return '昨天';
  const year = date.getFullYear() === now.getFullYear() ? '' : `${date.getFullYear()}年`;
  return `${year}${date.getMonth() + 1}月${date.getDate()}日`;
}

export function HistoryPanel({
  onReference,
  onCanvas,
  columns = 2,
  viewMode = 'grid',
}: {
  onReference: Reference;
  onCanvas?: Reference;
  columns?: number;
  viewMode?: 'grid' | 'list';
}) {
  const cachedPrefs = loadUiPrefs.peek?.() ?? null;
  const initialPosition = cachedPrefs ? positionFromPrefs(cachedPrefs) : null;
  const [position, setPosition] = useState<Position | null>(initialPosition);
  const [draft, setDraft] = useState(initialPosition?.q ?? '');
  const [composing, setComposing] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const ime = useImeGuard();
  const latest = useRef<Position | null>(initialPosition);
  const dirty = useRef(false);

  useEffect(() => {
    let active = true;
    if (!cachedPrefs) {
      void lastWrite.then(loadUiPrefs).then(prefs => {
        if (!active) return;
        const value = positionFromPrefs(prefs);
        latest.current = value;
        setPosition(value);
        setDraft(value.q);
      });
    }
    return () => {
      active = false;
      const saved = latest.current;
      if (dirty.current && saved) lastWrite = lastWrite.then(() => saveUiPref(positionKey, saved));
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  function update(kind: Kind, q: string) {
    dirty.current = true;
    latest.current = { kind, q, top: 0 };
    setPosition(latest.current);
  }

  useEffect(() => {
    if (!position || composing || draft === position.q) return;
    const timer = window.setTimeout(() => update(position.kind, draft), 220);
    return () => window.clearTimeout(timer);
  }, [draft, position, composing]);

  if (!position) return null;

  return (
    <>
      <div className="shrink-0 space-y-2.5 px-3 pb-2.5 pt-2">
        {/* 横向胶囊类型筛选 + 右侧「选择」开关（对照参考图 1） */}
        <div className="flex items-center justify-between gap-2">
          <div role="radiogroup" aria-label="类型筛选" className="relative isolate flex min-w-0 items-center gap-0.5 overflow-x-auto no-scrollbar">
            <SelectionHighlight className="rounded-full bg-secondary ring-0" />
            {HISTORY_FILTER_ORDER.map(value => {
              const label = ASSET_KIND_LABELS[value];
              const active = position.kind === value;
              return (
                <Button
                  key={value}
                  type="button"
                  role="radio"
                  data-press="none"
                  aria-checked={active}
                  variant="ghost"
                  size="sm"
                  onClick={() => update(value, position.q)}
                  className={cn(
                    'relative h-7 shrink-0 rounded-full border-0 px-2.5 text-xs font-medium hover:border-transparent hover:bg-transparent hover:backdrop-blur-none',
                    active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {label}
                </Button>
              );
            })}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={cn('h-7 shrink-0 px-2 text-xs', selectMode ? 'text-primary' : 'text-muted-foreground')}
            onClick={() => setSelectMode(current => !current)}
          >
            {selectMode ? '取消' : '选择'}
          </Button>
        </div>

        {/* 常驻圆角搜索栏 */}
        <div className="relative">
          <SearchIcon size="sm" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label="按提示词搜索"
            placeholder="搜索历史"
            value={draft}
            onCompositionStart={() => { ime.compositionProps.onCompositionStart(); setComposing(true); }}
            onCompositionEnd={event => { ime.compositionProps.onCompositionEnd(); setDraft(event.currentTarget.value); setComposing(false); }}
            className="h-8 rounded-full bg-card/60 pl-8 pr-8 text-xs"
            onChange={event => setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Escape' || ime.isComposing(event)) return;
              event.preventDefault();
              event.stopPropagation();
              setDraft('');
              if (position.q) update(position.kind, '');
            }}
          />
          {draft && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="清空搜索"
              className="absolute right-1 top-1/2 size-6 -translate-y-1/2 rounded-full"
              onClick={() => {
                setDraft('');
                if (position.q) update(position.kind, '');
              }}
            >
              <CloseIcon size="sm" />
            </Button>
          )}
        </div>
      </div>

      <HistoryList
        onCanvas={onCanvas}
        position={position}
        columns={columns}
        viewMode={viewMode}
        selectMode={selectMode}
        onSelectModeChange={setSelectMode}
        onReference={onReference}
        onScrollTop={top => { dirty.current = true; latest.current = { ...position, top }; }}
      />
    </>
  );
}

function HistoryList({
  position, onReference, onScrollTop, onCanvas, columns, viewMode, selectMode, onSelectModeChange,
}: {
  position: Position;
  onReference: Reference;
  onCanvas?: Reference;
  columns: number;
  viewMode: 'grid' | 'list';
  selectMode: boolean;
  onSelectModeChange: (next: boolean) => void;
  onScrollTop: (top: number) => void;
}) {
  const pages = useHistoryPages(position.kind, position.q);
  return (
    <AssetItemList
      onCanvas={onCanvas}
      pages={pages}
      position={position}
      columns={columns}
      viewMode={viewMode}
      selectMode={selectMode}
      onSelectModeChange={onSelectModeChange}
      onReference={onReference}
      onScrollTop={onScrollTop}
    />
  );
}

type AssetPages = Omit<ReturnType<typeof useHistoryPages>, 'refreshHead' | 'refreshing'> & { refreshHead?: () => void; refreshing?: boolean };

export function AssetItemList({
  pages, position, onReference, onScrollTop, onCanvas, library = false,
  columns = 2, viewMode = 'grid', selectMode = false, onSelectModeChange,
  onSelectKind, hasSubfolders = false,
}: {
  pages: AssetPages;
  position: Position;
  onReference: Reference;
  onScrollTop: (n: number) => void;
  onCanvas?: Reference;
  library?: boolean;
  columns?: number;
  viewMode?: 'grid' | 'list';
  selectMode?: boolean;
  onSelectModeChange?: (next: boolean) => void;
  onSelectKind?: (kind: HistoryKind) => void;
  hasSubfolders?: boolean;
}) {
  const { items, more, reload, refreshHead, removeOutputs, loading, error, hasMore } = pages;
  const stale = useDelayedFlag(Boolean(pages.refreshing));
  const filterKey = `${position.kind}\n${position.q}`;
  const layoutFilter = useRef({ filter: filterKey, items });
  if (layoutFilter.current.items !== items) layoutFilter.current = { filter: filterKey, items };
  const [moving, setMoving] = useState<HistoryItem | null>(null);
  const [renaming, setRenaming] = useState<HistoryItem | null>(null);
  const renameMenu = useMenuCloseAction();
  const titleField = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!renaming) return;
    titleField.current?.focus();
    titleField.current?.select();
  }, [renaming]);
  const [newTitle, setNewTitle] = useState('');
  const [pickRows, setPickRows] = useState<HistoryItem[] | null>(null);
  const [selection, setSelection] = useState(new Set<string>());
  const [preview, setPreview] = useState<HistoryItem | null>(null);
  const [text, setText] = useState('');
  const shownPreview = useRetained(preview?.kind === 'image' ? null : preview);
  const [removing, setRemoving] = useState(new Set<string>());
  const [lightboxDeleting, setLightboxDeleting] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [playingAudioKey, setPlayingAudioKey] = useState<string | null>(null);
  const [audioProgress, setAudioProgress] = useState(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const anchor = useRef<string>();
  const list = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ height: 0, contentWidth: 0 });
  const [scrollTop, setScrollTop] = useState(0);
  const lastScrollTop = useRef(0);

  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    const measure = () => {
      const nextH = el.clientHeight;
      const nextW = Math.max(0, el.clientWidth - 24);
      setViewport(current => (current.height === nextH && current.contentWidth === nextW
        ? current
        : { height: nextH, contentWidth: nextW }));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const selecting = selectMode || selection.size > 0;

  function stopAudio() {
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.ontimeupdate = null;
      audio.onended = null;
      audio.onerror = null;
    }
    setPlayingAudioKey(null);
    setAudioProgress(0);
  }

  function toggleAudio(item: HistoryItem) {
    const key = historyKey(item);
    if (playingAudioKey === key) {
      stopAudio();
      return;
    }
    if (!audioRef.current) audioRef.current = new Audio();
    const audio = audioRef.current;
    stopAudio();
    audio.src = item.url;
    audio.ontimeupdate = () => {
      if (audio.duration > 0) setAudioProgress(Math.min(1, audio.currentTime / audio.duration));
    };
    audio.onended = () => {
      setPlayingAudioKey(null);
      setAudioProgress(0);
    };
    audio.onerror = () => {
      setPlayingAudioKey(null);
      setAudioProgress(0);
      notify.error('音频播放失败');
    };
    setPlayingAudioKey(key);
    setAudioProgress(0);
    void audio.play().catch(() => {
      setPlayingAudioKey(null);
      setAudioProgress(0);
      notify.error('音频播放失败');
    });
  }

  useEffect(() => () => {
    audioRef.current?.pause();
  }, []);

  useEffect(() => {
    if (!selectMode && selection.size > 0) {
      // 用户点顶部「取消」时同步清空已选
      setSelection(new Set());
      selectedRecords.current.clear();
      anchor.current = undefined;
    }
  }, [selectMode]); // eslint-disable-line react-hooks/exhaustive-deps

  const thumbnailRect = (row: HistoryItem) => {
    const root = list.current;
    const card = root?.querySelector<HTMLElement>(`[data-history-key="${CSS.escape(historyKey(row))}"] > div > div`);
    if (!root || !card) return null;
    const rect = card.getBoundingClientRect();
    const view = root.getBoundingClientRect();
    const shown = rect.height > 0 && rect.bottom > view.top && rect.top < view.bottom && rect.right > view.left && rect.left < view.right;
    return shown ? rect : null;
  };
  const restore = useRef(position.top);
  const selectRequest = useRef(0);
  const arrivedAfter = useRef(Infinity);
  const latestItems = useRef(items);
  latestItems.current = items;
  const [restored, setRestored] = useState<ReadonlySet<string>>(new Set());
  const revealedRestore = useRef(false);
  const restoreTimer = useRef<number>();
  useEffect(() => () => window.clearTimeout(restoreTimer.current), []);
  const selectedRecords = useRef(new Map<string, HistoryItem>());
  const remember = (rows: readonly HistoryItem[]) => { for (const row of rows) selectedRecords.current.set(historyKey(row), row); };
  const selected = [...selection].flatMap(key => {
    const row = selectedRecords.current.get(key);
    return row ? [row] : [];
  });
  const kindSections = useMemo(
    () => (library && position.kind === 'all' ? groupItemsByKind(items) : []),
    [items, library, position.kind],
  );
  const visibleItems = useMemo(() => {
    if (!library) return items;
    if (position.kind === 'all') return kindSections.flatMap(([, rows]) => rows);
    return items.filter(item => item.kind === position.kind);
  }, [items, kindSections, library, position.kind]);
  const groups = useMemo(() => {
    if (library) return [];
    const days = new Map<string, HistoryItem[]>();
    for (const item of items) {
      const label = dayLabel(item.submitted_at);
      if (!days.has(label)) days.set(label, []);
      days.get(label)!.push(item);
    }
    return Array.from(days);
  }, [items, library]);

  const canVirtualize = !library && viewport.height > 0 && viewport.contentWidth > 0;
  const virtualSections = useMemo(() => {
    if (!canVirtualize) return null;
    let cursorY = 0;
    return groups.map(([label, rows]) => {
      const headerHeight = label ? DAY_HEADER_HEIGHT : 0;
      const startY = cursorY;
      const bodyStartY = startY + headerHeight;
      if (viewMode === 'list') {
        const stride = LIST_ROW_HEIGHT + LIST_ROW_GAP;
        const bodyHeight = rows.length > 0 ? rows.length * stride - LIST_ROW_GAP : 0;
        cursorY = bodyStartY + bodyHeight + SECTION_MARGIN;
        return {
          label,
          mode: 'list' as const,
          rows,
          startY,
          bodyStartY,
          bodyHeight,
          endY: bodyStartY + bodyHeight,
          totalHeight: headerHeight + bodyHeight + SECTION_MARGIN,
          layout: null,
        };
      }
      const layout = computeMasonryLayout(rows, historyRatio, columns, viewport.contentWidth, MASONRY_GAP);
      cursorY = bodyStartY + layout.height + SECTION_MARGIN;
      return {
        label,
        mode: 'grid' as const,
        rows,
        startY,
        bodyStartY,
        bodyHeight: layout.height,
        endY: bodyStartY + layout.height,
        totalHeight: headerHeight + layout.height + SECTION_MARGIN,
        layout,
      };
    });
  }, [canVirtualize, groups, viewMode, columns, viewport.contentWidth]);

  useEffect(() => {
    clear();
    stopAudio();
    restore.current = position.top;
    lastScrollTop.current = 0;
    setScrollTop(0);
    if (list.current) list.current.scrollTop = 0;
  }, [position]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const refresh = (event: Event) => {
      if (event instanceof CustomEvent && event.detail === list) return;
      restore.current = list.current?.scrollTop ?? 0;
      clear();
      reload();
    };
    const arrive = () => {
      if (!refreshHead) return;
      arrivedAfter.current = latestItems.current.reduce((newest, item) => Math.max(newest, Date.parse(item.submitted_at) || 0), 0);
      refreshHead();
    };
    const reconnect = () => {
      if (!refreshHead) return;
      restore.current = list.current?.scrollTop ?? 0;
      reload();
    };
    window.addEventListener(HISTORY_CHANGED, refresh);
    window.addEventListener(HISTORY_JOB_FINISHED, arrive);
    window.addEventListener(HISTORY_RECONNECTED, reconnect);
    return () => {
      window.removeEventListener(HISTORY_CHANGED, refresh);
      window.removeEventListener(HISTORY_JOB_FINISHED, arrive);
      window.removeEventListener(HISTORY_RECONNECTED, reconnect);
    };
  }, [reload, refreshHead]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!restored.size || revealedRestore.current) return;
    const first = items.find(item => restored.has(historyKey(item)));
    if (!first) return;
    revealedRestore.current = true;
    list.current?.querySelector(`[data-history-key="${CSS.escape(historyKey(first))}"]`)?.scrollIntoView({ block: 'nearest' });
    window.clearTimeout(restoreTimer.current);
    restoreTimer.current = window.setTimeout(() => setRestored(new Set()), 1500);
  }, [items, restored]);

  useLayoutEffect(() => {
    const el = list.current;
    if (!el || loading || error || !el.clientHeight) return;
    if (restore.current) {
      el.scrollTop = restore.current;
      lastScrollTop.current = el.scrollTop;
      setScrollTop(el.scrollTop);
      if (hasMore && el.scrollTop + 1 < restore.current) { void more().catch(() => {}); return; }
      restore.current = 0;
    }
    if (hasMore && el.scrollHeight <= el.clientHeight) void more().catch(() => {});
  }, [items, loading, error, hasMore, more]);

  useEffect(() => {
    if (preview?.kind !== 'text') return;
    const controller = new AbortController();
    setText(preview.text_preview ?? '');
    void request(preview.url, '读取文本', { signal: controller.signal }).then(r => r.text()).then(value => {
      if (!controller.signal.aborted) setText(value);
    }).catch(err => { if (!controller.signal.aborted) notify.error(errorText(err)); });
    return () => controller.abort();
  }, [preview]);

  function clear() {
    selectRequest.current++;
    anchor.current = undefined;
    selectedRecords.current.clear();
    setSelection(new Set());
    onSelectModeChange?.(false);
  }

  useEffect(() => {
    if (!selecting) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) {
        event.preventDefault(); event.stopPropagation(); clear();
      }
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [selecting, busy]); // eslint-disable-line react-hooks/exhaustive-deps

  function toggle(item: HistoryItem, range: boolean) {
    if (busy) return;
    selectRequest.current++;
    const key = historyKey(item);
    const start = visibleItems.findIndex(row => historyKey(row) === anchor.current);
    const end = visibleItems.indexOf(item);
    remember(range && start >= 0 ? visibleItems.slice(Math.min(start, end), Math.max(start, end) + 1) : [item]);
    setSelection(current => {
      const next = new Set(current);
      if (range && start >= 0) {
        for (const row of visibleItems.slice(Math.min(start, end), Math.max(start, end) + 1)) next.add(historyKey(row));
      } else if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    if (!range || start < 0) anchor.current = key;
    list.current?.focus({ preventScroll: true });
  }

  async function action(key: HistoryAction | 'canvas', rows: HistoryItem[], accepted?: (ok: boolean) => void) {
    if (busy || !rows.length) { accepted?.(false); return; }
    setBusy(true);
    try {
      if (key === 'delete') { await remove(rows, accepted); return; }
      if (key === 'folder') { setPickRows(rows); return; }
      if (key === 'favorite') { await addTo(rows, { id: 'favorites', name: '收藏' }); return; }
      if (key === 'download') {
        if (library) await downloadLibrary(rows.map(r => r.job_id), rows.length === 1 ? rows[0].filename : '素材');
        else await downloadHistory(rows);
      } else {
        await (key === 'canvas' && onCanvas ? onCanvas : onReference)(rows.map(row => ({
          kind: row.kind, read: () => readTeamMedia(row.url, { title: row.filename, mime_type: null }),
        })));
      }
      clear();
    } catch (err) { notify.error(errorText(err)); }
    finally { setBusy(false); }
  }

  async function addTo(rows: HistoryItem[], folder: Pick<LibraryFolder, 'id' | 'name'>) {
    for (const row of rows) {
      if (library) await libraryWrite(row.job_id + '/copy', { target: folder.id });
      else await libraryWrite(folder.id + '/history', { job_id: row.job_id, output_index: row.output_index });
    }
    clear();
    notify.info('已加入 ' + folder.name, {
      action: { label: '打开', onClick: () => window.dispatchEvent(new CustomEvent(OPEN_FOLDER, { detail: folder.id })) },
    });
  }

  async function remove(rows: HistoryItem[], accepted?: (ok: boolean) => void) {
    const jobs = new Map<string, number[]>();
    for (const row of rows) {
      if (!jobs.has(row.job_id)) jobs.set(row.job_id, []);
      jobs.get(row.job_id)!.push(row.output_index);
    }
    const trashIds: string[] = [];
    const done = new Set<string>();
    try {
      for (const [id, slots] of jobs) {
        const result = library ? await libraryWrite<{ trash_id: string }>(id, undefined, 'DELETE', false) : await deleteHistoryOutputs(id, slots);
        trashIds.push(result.trash_id);
        for (const slot of slots) done.add(`${id}/${slot}`);
      }
    } catch (err) { notify.error(errorText(err)); }
    accepted?.(done.size > 0);
    if (!done.size) return;
    setRemoving(done);
    await new Promise(resolve => setTimeout(resolve, MOTION_DURATION.slow * 1000));
    removeOutputs(done);
    setSelection(current => new Set([...current].filter(key => !done.has(key))));
    setRemoving(new Set());
    window.dispatchEvent(new CustomEvent(library ? LIBRARY_CHANGED : HISTORY_CHANGED, { detail: list }));
    notify.undo(`已删除 ${done.size} 项`, () => {
      void Promise.allSettled(trashIds.map(id => restoreTrash(id))).then(results => {
        if (results.some(result => result.status === 'fulfilled')) {
          revealedRestore.current = false;
          setRestored(new Set(done));
        }
        window.dispatchEvent(new Event(library ? LIBRARY_CHANGED : HISTORY_CHANGED));
        const failure = results.find(result => result.status === 'rejected');
        if (failure?.status === 'rejected') notify.error(errorText(failure.reason));
      });
    });
  }

  function cardProps(row: HistoryItem) {
    return {
      showTitle: library,
      canvasMenu: onCanvas && <DropdownMenuItem onSelect={() => void action('canvas', [row])}><CanvasIcon />添加到画布</DropdownMenuItem>,
      extraMenu: library ? { onCloseAutoFocus: renameMenu.onCloseAutoFocus, items: (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => renameMenu.afterClose(() => { setNewTitle(row.filename); setRenaming(row); })}><EditIcon />重命名</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setMoving(row)}><MoveIcon />移动到…</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => { void libraryWrite(row.job_id + '/copy', {}).catch(e => notify.error(errorText(e))); }}><CopyIcon />创建副本</DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      ) } : undefined,
      item: row,
      selecting,
      checked: selection.has(historyKey(row)),
      busy,
      removing: removing.has(historyKey(row)),
      onToggle: (range: boolean) => toggle(row, range),
      arrived: Date.parse(row.submitted_at) > arrivedAfter.current,
      highlighted: restored.has(historyKey(row)),
      onPreview: () => setPreview(row),
      onAction: (key: HistoryAction) => void action(key, [row]),
    };
  }

  function renderSubtypeGrid(kind: HistoryKind, rows: HistoryItem[], sectionKey: string) {
    const layout = SUBTYPE_GRID_LAYOUT[kind];
    if (layout === 'text-cards') {
      const textCols = columns >= 5 ? 'grid-cols-3 gap-2.5' : columns >= 3 ? 'grid-cols-2 gap-2.5' : 'grid-cols-1 gap-2';
      return (
        <div data-subtype-layout="text-cards" className={cn('grid', textCols)}>
          {rows.map(row => <FolderTextCard key={historyKey(row)} {...cardProps(row)} />)}
        </div>
      );
    }
    if (layout === 'video-grid') {
      const videoCols = columns >= 4 ? 'grid-cols-4' : columns === 3 ? 'grid-cols-3' : 'grid-cols-2';
      return (
        <div data-subtype-layout="video-grid" className={cn('grid gap-2', videoCols)}>
          {rows.map(row => <HistoryCard key={historyKey(row)} {...cardProps(row)} aspectRatio={16 / 9} />)}
        </div>
      );
    }
    if (layout === 'audio-rows') {
      const audioCols = columns >= 3 ? 'grid-cols-2' : 'grid-cols-1';
      return (
        <div data-subtype-layout="audio-rows" className={cn('grid gap-2', audioCols)}>
          {rows.map(row => {
            const key = historyKey(row);
            return (
              <FolderAudioRow
                key={key}
                {...cardProps(row)}
                playing={playingAudioKey === key}
                progress={playingAudioKey === key ? audioProgress : 0}
                onPlayToggle={() => toggleAudio(row)}
              />
            );
          })}
        </div>
      );
    }
    return (
      <div data-subtype-layout="image-masonry">
        <AssetMasonry compact columns={columns} layoutKey={`${layoutFilter.current.filter}\0${sectionKey}`} items={rows} itemKey={historyKey} ratio={historyRatio}>
          {row => <HistoryCard {...cardProps(row)} />}
        </AssetMasonry>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {/* 内联素材重命名条（留在面板内部，不弹外置 Dialog） */}
      <Collapse open={!!renaming}>
        <div className="border-b border-border/60 bg-card/50 px-3 py-2">
          <form
            autoComplete="off"
            className="flex items-center gap-1.5"
            onSubmit={e => {
              e.preventDefault();
              if (renaming && newTitle.trim()) {
                void libraryWrite(renaming.job_id, { title: newTitle.trim() }, 'PATCH')
                  .then(() => setRenaming(null))
                  .catch(err => notify.error(errorText(err)));
              }
            }}
          >
            <Input
              ref={titleField}
              value={newTitle}
              maxLength={160}
              aria-label="素材名称"
              placeholder="输入新名称…"
              className="h-8 min-w-0 flex-1 text-xs"
              onChange={e => setNewTitle(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Escape' && !isImeKeyEvent(e)) {
                  e.preventDefault();
                  e.stopPropagation();
                  setRenaming(null);
                }
              }}
            />
            <Button type="submit" size="sm" className="h-8 px-2.5 text-xs" disabled={!newTitle.trim()}>保存</Button>
            <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs" onClick={() => setRenaming(null)}>取消</Button>
          </form>
        </div>
      </Collapse>

      <div
        ref={list}
        tabIndex={0}
        role="region"
        aria-label={library ? '素材' : '生成历史'}
        aria-hidden={Boolean(moving || pickRows !== null)}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-b-xl px-3 pb-16 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        onScroll={event => {
          const el = event.currentTarget;
          const nextTop = el.scrollTop;
          if (!restore.current) onScrollTop(nextTop);
          if (
            canVirtualize
            && (Math.abs(nextTop - lastScrollTop.current) >= SCROLL_BUCKET
              || nextTop === 0
              || el.scrollHeight - nextTop - el.clientHeight < 220)
          ) {
            lastScrollTop.current = nextTop;
            setScrollTop(nextTop);
          }
          if (!error && hasMore && el.scrollHeight - nextTop - el.clientHeight < 180) void more().catch(() => {});
        }}
        onKeyDown={event => {
          if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'a' || busy) return;
          event.preventDefault(); event.stopPropagation();
          if (library) {
            remember(visibleItems);
            setSelection(new Set(visibleItems.map(historyKey)));
            return;
          }
          const id = ++selectRequest.current;
          void more(true).then(rows => {
            if (id !== selectRequest.current) return;
            remember(rows);
            setSelection(new Set(rows.map(historyKey)));
          }).catch(() => {});
        }}
      >
        {library ? (
          position.kind === 'all' ? (
            kindSections.map(([kind, rows]) => (
              <section key={kind} aria-label={ASSET_KIND_LABELS[kind]} className={cn('mb-4 transition-opacity', stale && 'opacity-60')}>
                <div className="sticky top-0 z-10 flex items-center justify-between gap-2 bg-panel py-2">
                  <h3 className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <KindSectionIcon kind={kind} />
                    <span>{ASSET_KIND_LABELS[kind]}</span>
                    <span className="tabular-nums text-muted-foreground">{rows.length}</span>
                  </h3>
                  {kindSections.length > 1 && onSelectKind && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 gap-0.5 rounded-md border-0 px-1.5 text-xs font-normal text-muted-foreground hover:border-transparent hover:bg-transparent hover:text-foreground hover:backdrop-blur-none"
                      onClick={() => onSelectKind(kind)}
                    >
                      查看全部
                      <ChevronRightIcon size="sm" />
                    </Button>
                  )}
                </div>
                {viewMode === 'list' ? (
                  <div className="space-y-1">
                    {rows.map(row => <HistoryListRow key={historyKey(row)} {...cardProps(row)} />)}
                  </div>
                ) : (
                  renderSubtypeGrid(kind, rows, kind)
                )}
              </section>
            ))
          ) : visibleItems.length > 0 ? (
            <section aria-label={ASSET_KIND_LABELS[position.kind]} className={cn('mb-3 pt-2 transition-opacity', stale && 'opacity-60')}>
              {viewMode === 'list' ? (
                <div className="space-y-1">
                  {visibleItems.map(row => <HistoryListRow key={historyKey(row)} {...cardProps(row)} />)}
                </div>
              ) : (
                renderSubtypeGrid(position.kind, visibleItems, position.kind)
              )}
            </section>
          ) : null
        ) : virtualSections ? (
          virtualSections.map(section => {
            const winTop = scrollTop - VIRTUAL_OVERSCAN;
            const winBottom = scrollTop + viewport.height + VIRTUAL_OVERSCAN;
            const hasRestored = restored.size > 0 && section.rows.some(row => restored.has(historyKey(row)));
            if (!hasRestored && (section.endY < winTop || section.startY > winBottom)) {
              return <div key={section.label} aria-hidden="true" style={{ height: section.totalHeight }} />;
            }
            if (section.mode === 'list') {
              const stride = LIST_ROW_HEIGHT + LIST_ROW_GAP;
              const firstIdx = Math.max(0, Math.floor((winTop - section.bodyStartY) / stride));
              const lastIdx = Math.min(section.rows.length - 1, Math.ceil((winBottom - section.bodyStartY) / stride));
              const visibleRows: { row: HistoryItem; index: number }[] = [];
              for (let i = 0; i < section.rows.length; i++) {
                const row = section.rows[i];
                if ((i >= firstIdx && i <= lastIdx) || restored.has(historyKey(row))) {
                  visibleRows.push({ row, index: i });
                }
              }
              return (
                <section key={section.label} className={cn('mb-3 transition-opacity', stale && 'opacity-60')}>
                  {section.label && (
                    <h3 className="sticky top-0 z-10 bg-panel py-2 text-xs font-medium text-muted-foreground tabular-nums">
                      {section.label}
                    </h3>
                  )}
                  <div className="relative" style={{ height: section.bodyHeight }}>
                    {visibleRows.map(({ row, index }) => (
                      <div
                        key={historyKey(row)}
                        style={{ position: 'absolute', left: 0, right: 0, top: index * stride }}
                      >
                        <HistoryListRow {...cardProps(row)} />
                      </div>
                    ))}
                  </div>
                </section>
              );
            }
            const layout = section.layout!;
            const visibleCards = layout.items.filter(card => {
              const absTop = section.bodyStartY + card.top;
              const absBottom = absTop + card.height;
              return (absBottom >= winTop && absTop <= winBottom) || restored.has(historyKey(card.item));
            });
            return (
              <section key={section.label} className={cn('mb-3 transition-opacity', stale && 'opacity-60')}>
                {section.label && (
                  <h3 className="sticky top-0 z-10 bg-panel py-2 text-xs font-medium text-muted-foreground tabular-nums">
                    {section.label}
                  </h3>
                )}
                <div className="relative" style={{ height: section.bodyHeight }}>
                  {visibleCards.map(card => {
                    const absTop = section.bodyStartY + card.top;
                    const absBottom = absTop + card.height;
                    const eager = absBottom >= scrollTop - 120 && absTop <= scrollTop + viewport.height + 120;
                    return (
                      <div
                        key={historyKey(card.item)}
                        style={{
                          position: 'absolute',
                          left: card.left,
                          top: card.top,
                          width: card.width,
                        }}
                      >
                        <HistoryCard {...cardProps(card.item)} eager={eager} />
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })
        ) : (
          groups.map(([label, rows]) => (
            <section key={label} className={cn('mb-3 transition-opacity', stale && 'opacity-60')}>
              {label && (
                <h3 className="sticky top-0 z-10 bg-panel py-2 text-xs font-medium text-muted-foreground tabular-nums">
                  {label}
                </h3>
              )}
              {viewMode === 'list' ? (
                <div className="space-y-1">
                  {rows.map(row => <HistoryListRow key={historyKey(row)} {...cardProps(row)} />)}
                </div>
              ) : (
                <AssetMasonry compact columns={columns} layoutKey={layoutFilter.current.filter} items={rows} itemKey={historyKey} ratio={historyRatio}>
                  {row => <HistoryCard {...cardProps(row)} />}
                </AssetMasonry>
              )}
            </section>
          ))
        )}
        {loading && <div className="delayed-reveal my-4 flex justify-center"><LoadingIcon aria-label="加载中" className="animate-spin text-muted-foreground" /></div>}
        {error && <div role="alert" className="p-3 text-sm">{error}<Button variant="ghost" size="icon" aria-label="重试" onClick={() => void more().catch(() => {})}><RetryIcon /></Button></div>}
        {!loading && !error && !visibleItems.length && !(library && position.kind === 'all' && hasSubfolders) && (
          <p className="py-10 text-center text-sm text-muted-foreground">
            {library
              ? position.kind !== 'all'
                ? `当前文件夹还没有${ASSET_KIND_LABELS[position.kind]}素材`
                : '还没有素材'
              : position.kind !== 'all' || position.q.trim()
                ? '没有匹配的记录'
                : '还没有生成记录'}
          </p>
        )}
      </div>

      <AnimatePresence>
        {selection.size > 0 && (
          <motion.div
            className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex justify-center"
            initial={motionAvailable() ? { opacity: 0, y: prefersReducedMotion() ? 0 : 8 } : false}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: prefersReducedMotion() ? 0 : 8, transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
            transition={{ duration: MOTION_DURATION.base, ease: MOTION_EASE.out }}
          >
            <div role="toolbar" aria-label="多选操作" className="pointer-events-auto flex items-center gap-0.5 rounded-full border border-border bg-popover px-2 py-1 shell-glow">
              <span className="px-2 text-xs tabular-nums">已选 {selection.size} 项</span>
              {historyActions.map(({ key, label, Icon }) => (
                <Hint key={key} label={label}>
                  <Button variant="ghost" size="icon" className="size-8 rounded-full" disabled={busy} aria-label={label} onClick={() => void action(key, selected)}>
                    <Icon />
                  </Button>
                </Hint>
              ))}
              <Button variant="ghost" size="icon" className="size-8 rounded-full" aria-label="退出多选" disabled={busy} onClick={clear}><CloseIcon /></Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <FolderPicker title="移动到文件夹" open={!!moving} onClose={() => setMoving(null)} onChoose={async f => {
        if (moving) await libraryWrite(moving.job_id + '/move', { target: f.id });
      }} />
      <FolderPicker title="加入文件夹" open={pickRows !== null} onClose={() => setPickRows(null)} onChoose={f => addTo(pickRows || [], f)} />
      {preview?.kind === 'image' && (
        <HistoryLightbox
          item={preview}
          items={visibleItems}
          sourceRect={() => thumbnailRect(preview)}
          onNavigate={setPreview}
          onClose={() => setPreview(null)}
          deleting={busy}
          excluded={new Set([...lightboxDeleting, ...removing])}
          onReference={row => void action('reference', [row])}
          onDelete={row => new Promise<boolean>(resolve => {
            const key = historyKey(row);
            setLightboxDeleting(current => new Set(current).add(key));
            void action('delete', [row], ok => {
              setLightboxDeleting(current => new Set([...current].filter(item => item !== key)));
              resolve(ok);
            });
          })}
        />
      )}
      {shownPreview && (
        <Dialog open={Boolean(preview && preview.kind !== 'image')} onOpenChange={open => { if (!open) setPreview(null); }}>
          <DialogContent>
            <DialogTitle>{shownPreview.filename}</DialogTitle>
            {shownPreview.kind === 'video' ? <video controls autoPlay playsInline src={shownPreview.url} className="max-h-[70vh] w-full" />
              : shownPreview.kind === 'audio' ? <audio controls src={shownPreview.url} className="w-full" />
              : <pre className="max-h-[65vh] overflow-y-auto whitespace-pre-wrap font-sans text-sm">{text}</pre>}
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

function HistoryLightbox({
  item, items, sourceRect, deleting, excluded, onNavigate, onClose, onReference, onDelete,
}: {
  item: HistoryItem;
  items: HistoryItem[];
  sourceRect: () => DOMRect | null;
  deleting: boolean;
  excluded: ReadonlySet<string>;
  onNavigate: (item: HistoryItem) => void;
  onClose: () => void;
  onReference: (item: HistoryItem) => void;
  onDelete: (item: HistoryItem) => Promise<boolean>;
}) {
  const images = items.filter(row => row.kind === 'image' && (!excluded.has(historyKey(row)) || historyKey(row) === historyKey(item)));
  const index = images.findIndex(row => historyKey(row) === historyKey(item));
  const previous = index > 0 ? images[index - 1] : undefined;
  const next = index >= 0 ? images[index + 1] : undefined;
  return (
    <Lightbox
      src={item.url}
      sourceRect={sourceRect}
      meta={{ prompt: item.prompt }}
      downloadName={item.filename}
      preloadSrcs={[previous, next].flatMap(row => row ? [row.url] : [])}
      onPrevious={previous ? () => onNavigate(previous) : undefined}
      onNext={next ? () => onNavigate(next) : undefined}
      onUseAsReference={() => onReference(item)}
      onDelete={() => onDelete(item)}
      deleting={deleting}
      onClose={onClose}
    />
  );
}

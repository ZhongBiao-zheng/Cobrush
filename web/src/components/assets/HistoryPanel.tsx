import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { deleteHistoryOutputs, HISTORY_CHANGED, HISTORY_JOB_FINISHED, HISTORY_RECONNECTED, downloadHistory, historyKey, type HistoryItem, type HistoryReference } from '@/api/history';
import { downloadLibrary, libraryWrite, LIBRARY_CHANGED, OPEN_FOLDER, type LibraryFolder } from '@/api/library';
import { CanvasIcon, EditIcon, MoveIcon, CopyIcon } from '@/components/ui/icons';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { FolderPicker } from './FolderPicker';
import { request } from '@/api/http';
import { restoreTrash } from '@/api/trash';
import { useRetained } from '@/components/ui/retained';
import { useImeGuard } from '@/lib/ime';
import { Lightbox } from '@/components/Lightbox';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { CloseIcon, LoadingIcon, RetryIcon, SearchIcon } from '@/components/ui/icons';
import { Hint } from '@/components/ui/tooltip';
import { Input } from '@/components/ui/input';
import { errorText } from '@/lib/errorText';
import { MOTION_DURATION, MOTION_EASE, MOTION_SPRING, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { notify } from '@/lib/notify';
import { loadUiPrefs, saveUiPref } from '@/lib/uiPrefs';
import { AssetMasonry } from './AssetMasonry';
import { HistoryCard, HistoryListRow, historyActions, historyRatio, type HistoryAction } from './HistoryCard';
import { readTeamMedia } from './teamAssetUse';
import { useHistoryPages } from './useHistoryPages';
import { useDelayedFlag } from '@/pages/settings/usage/useDelayedFlag';
import { cn } from '@/lib/utils';

const labels = { all: '全部', image: '图片', video: '视频', audio: '音频', text: '文本' } as const;
type Kind = keyof typeof labels;
type Position = { kind: Kind; q: string; top: number };
type Reference = (items: HistoryReference[]) => Promise<void>;
const positionKey = 'asset-panel-position';
let lastWrite = Promise.resolve();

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
  const [position, setPosition] = useState<Position | null>(null);
  const [draft, setDraft] = useState('');
  const [composing, setComposing] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const ime = useImeGuard();
  const latest = useRef<Position | null>(null);
  const dirty = useRef(false);

  useEffect(() => {
    let active = true;
    void lastWrite.then(loadUiPrefs).then(prefs => {
      if (!active) return;
      const saved = prefs?.[positionKey] as Partial<Position> | null;
      const value = {
        kind: saved?.kind && Object.hasOwn(labels, saved.kind) ? saved.kind : 'all' as const,
        q: typeof saved?.q === 'string' ? saved.q : '',
        top: Math.max(0, Number(saved?.top) || 0),
      };
      latest.current = value;
      setPosition(value);
      setDraft(value.q);
    });
    return () => {
      active = false;
      const saved = latest.current;
      if (dirty.current && saved) lastWrite = lastWrite.then(() => saveUiPref(positionKey, saved));
    };
  }, []);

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
          <div role="radiogroup" aria-label="类型筛选" className="flex min-w-0 items-center gap-0.5 overflow-x-auto no-scrollbar">
            {(Object.entries(labels) as [Kind, string][]).map(([value, label]) => {
              const active = position.kind === value;
              return (
                <Button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  variant="ghost"
                  size="sm"
                  onClick={() => update(value, position.q)}
                  className={cn(
                    'relative isolate h-7 shrink-0 rounded-full px-2.5 text-xs font-medium hover:bg-transparent',
                    active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {active && (
                    <motion.span
                      layoutId="history-kind-pill"
                      aria-hidden="true"
                      transition={MOTION_SPRING.snappy}
                      className="absolute inset-0 -z-10 rounded-full bg-secondary"
                    />
                  )}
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
}) {
  const { items, more, reload, refreshHead, removeOutputs, loading, error, hasMore } = pages;
  const stale = useDelayedFlag(Boolean(pages.refreshing));
  const filterKey = `${position.kind}\n${position.q}`;
  const layoutFilter = useRef({ filter: filterKey, items });
  if (layoutFilter.current.items !== items) layoutFilter.current = { filter: filterKey, items };
  const [moving, setMoving] = useState<HistoryItem | null>(null);
  const [renaming, setRenaming] = useState<HistoryItem | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [pickRows, setPickRows] = useState<HistoryItem[] | null>(null);
  const [selection, setSelection] = useState(new Set<string>());
  const [preview, setPreview] = useState<HistoryItem | null>(null);
  const [text, setText] = useState('');
  const shownPreview = useRetained(preview?.kind === 'image' ? null : preview);
  const [removing, setRemoving] = useState(new Set<string>());
  const [lightboxDeleting, setLightboxDeleting] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const anchor = useRef<string>();
  const list = useRef<HTMLDivElement>(null);

  const selecting = selectMode || selection.size > 0;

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
  const groups = useMemo(() => {
    if (library) return [['', items]] as [string, HistoryItem[]][];
    const days = new Map<string, HistoryItem[]>();
    for (const item of items) {
      const label = dayLabel(item.submitted_at);
      if (!days.has(label)) days.set(label, []);
      days.get(label)!.push(item);
    }
    return Array.from(days);
  }, [items, library]);

  useEffect(() => {
    clear();
    restore.current = position.top;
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
    const start = items.findIndex(row => historyKey(row) === anchor.current);
    const end = items.indexOf(item);
    remember(range && start >= 0 ? items.slice(Math.min(start, end), Math.max(start, end) + 1) : [item]);
    setSelection(current => {
      const next = new Set(current);
      if (range && start >= 0) {
        for (const row of items.slice(Math.min(start, end), Math.max(start, end) + 1)) next.add(historyKey(row));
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
      extraMenu: library && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => { setNewTitle(row.filename); setRenaming(row); }}><EditIcon />重命名</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setMoving(row)}><MoveIcon />移动到…</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => { void libraryWrite(row.job_id + '/copy', {}).catch(e => notify.error(errorText(e))); }}><CopyIcon />创建副本</DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      ),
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

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <motion.div
        ref={list}
        layoutScroll
        tabIndex={0}
        role="region"
        aria-label={library ? '素材' : '生成历史'}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain rounded-b-xl px-3 pb-16 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        onScroll={event => {
          const el = event.currentTarget;
          if (!restore.current) onScrollTop(el.scrollTop);
          if (!error && hasMore && el.scrollHeight - el.scrollTop - el.clientHeight < 180) void more().catch(() => {});
        }}
        onKeyDown={event => {
          if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'a' || busy) return;
          event.preventDefault(); event.stopPropagation();
          const id = ++selectRequest.current;
          void more(true).then(rows => {
            if (id !== selectRequest.current) return;
            remember(rows);
            setSelection(new Set(rows.map(historyKey)));
          }).catch(() => {});
        }}
      >
        {groups.map(([label, rows]) => (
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
        ))}
        {loading && <div className="delayed-reveal my-4 flex justify-center"><LoadingIcon aria-label="加载中" className="animate-spin text-muted-foreground" /></div>}
        {error && <div role="alert" className="p-3 text-sm">{error}<Button variant="ghost" size="icon" aria-label="重试" onClick={() => void more().catch(() => {})}><RetryIcon /></Button></div>}
        {!loading && !error && !items.length && (
          <p className="py-10 text-center text-sm text-muted-foreground">
            {library ? '还没有素材' : position.kind !== 'all' || position.q.trim() ? '没有匹配的记录' : '还没有生成记录'}
          </p>
        )}
      </motion.div>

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

      <FolderPicker open={!!moving} onClose={() => setMoving(null)} onChoose={async f => {
        if (moving) await libraryWrite(moving.job_id + '/move', { target: f.id });
      }} />
      <Dialog open={!!renaming} onOpenChange={v => { if (!v) setRenaming(null); }}>
        <DialogContent>
          <DialogTitle>重命名</DialogTitle>
          <form autoComplete="off" className="grid gap-3" onSubmit={e => {
            e.preventDefault();
            if (renaming) void libraryWrite(renaming.job_id, { title: newTitle }, 'PATCH').then(() => setRenaming(null)).catch(err => notify.error(errorText(err)));
          }}>
            <Input autoFocus value={newTitle} maxLength={160} aria-label="素材名称" onChange={e => setNewTitle(e.target.value)} />
            <Button disabled={!newTitle.trim()}>保存</Button>
          </form>
        </DialogContent>
      </Dialog>
      <FolderPicker open={pickRows !== null} onClose={() => setPickRows(null)} onChoose={f => addTo(pickRows || [], f)} />
      {preview?.kind === 'image' && (
        <HistoryLightbox
          item={preview}
          items={items}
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

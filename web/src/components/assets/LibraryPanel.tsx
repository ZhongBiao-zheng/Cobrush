import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useMenuCloseAction } from './useMenuCloseAction';
import { AnimatePresence, motion } from 'motion/react';
import type { HistoryReference } from '@/api/history';
import {
  downloadLibrary,
  importLibraryZip,
  itemCard,
  itemThumb,
  libraryWrite,
  LIBRARY_CHANGED,
  listLibrary,
  subjectToken,
  type LibraryCatalog,
  type LibraryFolder,
  type LibrarySubject,
} from '@/api/library';
import { restoreTrash } from '@/api/trash';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { FileInput } from '@/components/ui/file-input';
import {
  AddIcon,
  ArchiveFileIcon,
  BackIcon,
  CloseIcon,
  FolderIcon,
  MoreIcon,
  SearchIcon,
  ShareIcon,
  StarIcon,
  SubjectIcon,
} from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { useRetainedSession } from '@/components/ui/retained';
import { SelectionHighlight } from '@/components/ui/selection-highlight';
import { errorText } from '@/lib/errorText';
import { isImeKeyEvent } from '@/lib/ime';
import { MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { notify } from '@/lib/notify';
import { cn } from '@/lib/utils';
import { ASSET_FILTER_ORDER, ASSET_KIND_LABELS, type AssetKindFilter } from './assetKinds';
import { FolderCardGraphic } from './FolderCardGraphic';
import { FolderPicker } from './FolderPicker';
import { AssetItemList } from './HistoryPanel';
import { LibrarySourcePicker, saveSource, type Source } from './LibrarySourcePicker';
import { SubjectSheet } from './SubjectSheet';

type Group = LibraryFolder | LibrarySubject;
type Action = 'open' | 'edit' | 'move' | 'copy' | 'download' | 'delete';
const SUBJECTS_VIEW = '__subjects__';
const SHARED_VIEW = '__shared__';
const noop = () => {};

const GRID_COLS_CLASS: Record<number, string> = {
  2: 'grid-cols-2',
  3: 'grid-cols-3',
  4: 'grid-cols-4',
  5: 'grid-cols-5',
};

export function LibraryPanel({
  target,
  onTarget,
  onReference,
  onCanvas,
  onSubject,
  columns = 2,
  panelWidth = 400,
  viewMode = 'grid',
}: {
  onCanvas?: (items: HistoryReference[]) => Promise<void>;
  onSubject?: (token: string) => void;
  target: string | null;
  onTarget: (id: string | null) => void;
  onReference: (items: HistoryReference[]) => Promise<void>;
  columns?: number;
  panelWidth?: number;
  viewMode?: 'grid' | 'list';
}) {
  const [data, setData] = useState<LibraryCatalog | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [landed, setLanded] = useState('');
  const [direction, setDirection] = useState(1);
  const [editor, setEditor] = useState<{ subject?: LibrarySubject } | null>(null);
  const retained = useRetainedSession(editor);
  const [form, setForm] = useState<{ id?: string; parent?: string } | null>(null);
  const folderMenu = useMenuCloseAction();
  const nameField = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (!form) return;
    nameField.current?.focus();
    nameField.current?.select();
  }, [form]);
  const [name, setName] = useState('');
  const [move, setMove] = useState<LibraryFolder | null>(null);
  const [source, setSource] = useState<'history' | 'canvas' | null>(null);
  const [folderKind, setFolderKind] = useState<AssetKindFilter>('all');
  const [folderSelectMode, setFolderSelectMode] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const zipInput = useRef<HTMLInputElement>(null);
  const generation = useRef(0);

  const reload = useCallback(() => {
    const n = ++generation.current;
    listLibrary()
      .then(result => {
        if (n === generation.current) {
          setData(result);
          setError('');
        }
      })
      .catch(e => {
        if (n === generation.current) setError(errorText(e));
      });
  }, []);

  useEffect(() => {
    reload();
    window.addEventListener(LIBRARY_CHANGED, reload);
    return () => { window.removeEventListener(LIBRARY_CHANGED, reload); };
  }, [reload]);

  useEffect(() => {
    if (!landed) return;
    const id = setTimeout(() => setLanded(''), 1500);
    return () => clearTimeout(id);
  }, [landed]);

  const folders = useMemo(() => data?.folders ?? [], [data]);
  const subjects = useMemo(() => data?.subjects ?? [], [data]);
  const favoritesFolder = useMemo(() => folders.find(f => f.system), [folders]);
  const rootFolders = useMemo(() => folders.filter(f => !f.system && !f.parent_id), [folders]);
  const isSubjectsView = target === SUBJECTS_VIEW;
  const isSharedView = target === SHARED_VIEW;
  const group = !isSubjectsView && !isSharedView
    ? folders.find(f => f.id === target) || subjects.find(s => s.id === target)
    : undefined;

  useEffect(() => {
    setFolderKind('all');
    setFolderSelectMode(false);
  }, [group?.id]);

  const folderPosition = useMemo(() => ({ top: 0, kind: folderKind, q: '' }), [folderKind]);

  const items = useMemo(
    () => (group && data ? group.item_ids.filter(id => Boolean(data.items[id])).map(id => itemCard(data.items[id])) : []),
    [data, group],
  );

  const normalizedQuery = query.trim().toLowerCase();
  const filteredFolders = useMemo(() => {
    const base = folders.filter(f => !f.system && (f.parent_id || null) === (group?.id || null));
    if (!normalizedQuery) return base;
    return base.filter(f => f.name.toLowerCase().includes(normalizedQuery));
  }, [folders, group, normalizedQuery]);

  const filteredSubjects = useMemo(() => {
    if (!normalizedQuery) return subjects;
    return subjects.filter(s => s.name.toLowerCase().includes(normalizedQuery) || s.handle.toLowerCase().includes(normalizedQuery));
  }, [subjects, normalizedQuery]);

  const removeOutputs = useCallback((keys: Set<string>) => {
    setData(current => current && { ...current, folders: current.folders.map(trim), subjects: current.subjects.map(trim) });
    function trim<T extends Group>(owner: T): T {
      return { ...owner, item_ids: owner.item_ids.filter(id => !keys.has(id + '/0')) };
    }
  }, []);

  const pages = useMemo(
    () => ({ items, more: async () => items, reload, removeOutputs, error, loading: !data, hasMore: false }),
    [items, reload, removeOutputs, error, data],
  );

  const wide = panelWidth >= 820;
  const effectiveCols = wide ? Math.max(3, columns - 1) : columns;
  const gridClass = GRID_COLS_CLASS[Math.min(5, Math.max(2, effectiveCols))] ?? 'grid-cols-2';
  const subjectGridClass = wide ? gridClass : 'grid-cols-3';
  const reduced = prefersReducedMotion();

  const navigate = (id: string | null, back = false) => {
    setDirection(back ? -1 : 1);
    onTarget(id);
  };
  const openForm = (id?: string, parent?: string, initial = '') => {
    setName(initial);
    setForm({ id, parent });
  };

  async function perform(fn: () => Promise<unknown>) {
    try { await fn(); } catch (e) { notify.error(errorText(e)); }
  }

  async function action(key: Action, targetGroup: Group) {
    if (key === 'open') navigate(targetGroup.id);
    if (key === 'edit') {
      if ('handle' in targetGroup) setEditor({ subject: targetGroup });
      else openForm(targetGroup.id, undefined, targetGroup.name);
    }
    if (key === 'move' && 'parent_id' in targetGroup) setMove(targetGroup);
    if (key === 'copy') setLanded((await libraryWrite<Group>(targetGroup.id + '/copy', {})).id);
    if (key === 'download') await downloadLibrary([targetGroup.id], targetGroup.name);
    if (key === 'delete') {
      const result = await libraryWrite<{ trash_id: string }>(targetGroup.id, undefined, 'DELETE');
      notify.undo('已删除 ' + targetGroup.name, () => void perform(async () => {
        await restoreTrash(result.trash_id);
        reload();
      }));
    }
  }

  async function createFolder() {
    if (!form || !name.trim()) return;
    const row = form.id
      ? await libraryWrite<Group>(form.id, { name: name.trim() }, 'PATCH')
      : await libraryWrite<Group>('folders', { name: name.trim(), parent_id: form.parent });
    setForm(null);
    setLanded(row.id);
  }

  async function add(s: Source) {
    if (group) await saveSource(group.id, s);
  }

  function folderCoverUrl(folder: LibraryFolder): string | null {
    if (!data) return null;
    for (let i = folder.item_ids.length - 1; i >= 0; i--) {
      const id = folder.item_ids[i];
      if (data.items[id]?.kind === 'image') return itemThumb(id);
    }
    return null;
  }

  function renderFolderCard(folder: LibraryFolder) {
    const cover = folderCoverUrl(folder);
    const highlighted = landed === folder.id;
    return (
      <FolderCardItem
        key={folder.id}
        folder={folder}
        cover={cover}
        highlighted={highlighted}
        listMode={viewMode === 'list'}
        onOpen={() => navigate(folder.id)}
        onAction={key => void perform(() => action(key, folder))}
      />
    );
  }

  function renderSubjectCard(subject: LibrarySubject) {
    const hasImage = Boolean(subject.cover_item_id && data?.items[subject.cover_item_id]?.kind === 'image');
    const highlighted = landed === subject.id;
    return (
      <div key={subject.id} className="group min-w-0">
        <div
          className={cn(
            'relative aspect-square overflow-hidden rounded-lg border border-border bg-card media-edge transition-colors duration-150 group-hover:border-input',
            highlighted && 'ring-1 ring-primary',
          )}
        >
          <Button
            type="button"
            variant="ghost"
            data-press="none"
            aria-label={subject.name}
            className="grid size-full place-items-center overflow-hidden rounded-lg border-0 p-0 hover:border-transparent hover:bg-transparent hover:backdrop-blur-none [&_svg]:size-auto"
            onClick={() => navigate(subject.id)}
          >
            {hasImage && subject.cover_item_id ? (
              <img
                src={itemThumb(subject.cover_item_id)}
                alt=""
                loading="lazy"
                className="size-full object-cover transition-transform duration-200 ease-out group-hover:scale-[1.03]"
              />
            ) : (
              <SubjectIcon size="lg" className="text-muted-foreground" />
            )}
          </Button>
          <div className="absolute right-1.5 top-1.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
            <FolderMenu group={subject} onAction={key => void perform(() => action(key, subject))} />
          </div>
        </div>
        <p className="mt-1.5 truncate px-0.5 text-xs font-medium text-foreground">{subject.name}</p>
        <p className="truncate px-0.5 font-mono text-xs text-muted-foreground">@{subject.handle}</p>
      </div>
    );
  }

  const mainContent = (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      {error && (
        <p role="alert" className="p-3 text-sm">
          {error}
          <Button variant="ghost" onClick={reload}>重试</Button>
        </p>
      )}

      {/* 内联文件夹新建 / 重命名输入条（不再弹面板外 Dialog） */}
      <Collapse open={!!form}>
        <div className="shrink-0 border-b border-border/60 bg-card/50 px-3 py-2">
          <form
            autoComplete="off"
            className="flex items-center gap-1.5"
            onSubmit={e => { e.preventDefault(); void perform(createFolder); }}
          >
            <Input
              ref={nameField}
              aria-label="文件夹名称"
              placeholder={form?.id ? '输入新文件夹名称…' : form?.parent ? '输入子文件夹名称…' : '输入文件夹名称…'}
              value={name}
              maxLength={160}
              className="h-8 min-w-0 flex-1 text-xs"
              onChange={e => setName(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Escape' && !isImeKeyEvent(e)) {
                  e.preventDefault();
                  e.stopPropagation();
                  setForm(null);
                }
              }}
            />
            <Button type="submit" size="sm" className="h-8 px-2.5 text-xs" disabled={!name.trim()}>保存</Button>
            <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs" onClick={() => setForm(null)}>取消</Button>
          </form>
        </div>
      </Collapse>

      {/* 父子文件夹切换时新旧视图会并存，旧视图退出不能清掉上传入口的 ref。 */}
      {group && (
        <FileInput
          ref={input}
          multiple
          onChange={e => {
            const files = Array.from(e.target.files || []);
            e.target.value = '';
            void perform(async () => {
              for (const file of files) await add({ type: 'upload', file });
            });
          }}
        />
      )}
      <div aria-hidden={Boolean(move || editor || source)} className="relative min-h-0 flex-1 overflow-hidden">
      <AnimatePresence initial={false}>
        <motion.div
          key={group?.id || (isSubjectsView ? SUBJECTS_VIEW : isSharedView ? SHARED_VIEW : 'home')}
          initial={motionAvailable() ? { opacity: 0, x: reduced ? 0 : direction * 14 } : false}
          animate={{ opacity: 1, x: 0, pointerEvents: 'auto' }}
          exit={{ opacity: 0, pointerEvents: 'none', transition: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
          transition={{ duration: MOTION_DURATION.base, ease: MOTION_EASE.out }}
          className="absolute inset-0 flex min-h-0 flex-col bg-panel"
        >
          {group ? (
            <>
              <div className="flex shrink-0 items-center gap-1 border-b border-border/60 px-2 py-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="返回"
                  className="size-8"
                  onClick={() => navigate('parent_id' in group ? group.parent_id : ('handle' in group ? SUBJECTS_VIEW : null), true)}
                >
                  <BackIcon />
                </Button>
                <nav aria-label="素材库路径" className="flex min-w-0 items-center gap-1 text-sm">
                  <Button type="button" variant="ghost" size="sm" className="h-7 shrink-0 px-1.5 text-muted-foreground" onClick={() => navigate(null, true)}>
                    素材库
                  </Button>
                  <span className="text-muted-foreground">/</span>
                  {'parent_id' in group && group.parent_id && (
                    <>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 min-w-0 truncate px-1.5 text-muted-foreground"
                        onClick={() => navigate(group.parent_id, true)}
                      >
                        {folders.find(f => f.id === group.parent_id)?.name}
                      </Button>
                      <span className="text-muted-foreground">/</span>
                    </>
                  )}
                  <span className="truncate font-medium text-foreground">{group.name}</span>
                </nav>
                <div className="ml-auto flex shrink-0 items-center gap-1">
                  {'handle' in group && onSubject && (
                    <Button type="button" variant="secondary" size="sm" className="h-7 text-xs" onClick={() => onSubject(subjectToken(group))}>
                      用作参考
                    </Button>
                  )}
                  {'handle' in group && (
                    <Button type="button" variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setEditor({ subject: group })}>
                      编辑
                    </Button>
                  )}
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button aria-label="添加素材" variant="ghost" size="icon" className="size-8"><AddIcon /></Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" onCloseAutoFocus={folderMenu.onCloseAutoFocus}>
                      <DropdownMenuItem onSelect={() => input.current?.click()}>本地上传</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setSource('history')}>从历史选</DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => setSource('canvas')}>从画布选</DropdownMenuItem>
                      {'parent_id' in group && !group.parent_id && !group.system && (
                        <DropdownMenuItem onSelect={() => folderMenu.afterClose(() => openForm(undefined, group.id))}>新建子文件夹</DropdownMenuItem>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>

              {/* 文件夹内固定 5 项类型筛选（文本 → 图片 → 视频 → 音频）+ 多选开关 */}
              <div className="flex shrink-0 items-center justify-between gap-2 px-3 pb-1.5 pt-2">
                <div role="radiogroup" aria-label="素材类型筛选" className="relative isolate flex min-w-0 items-center gap-0.5 overflow-x-auto no-scrollbar">
                  <SelectionHighlight className="rounded-full bg-secondary ring-0" />
                  {ASSET_FILTER_ORDER.map(value => {
                    const active = folderKind === value;
                    return (
                      <Button
                        key={value}
                        type="button"
                        role="radio"
                        data-press="none"
                        aria-checked={active}
                        variant="ghost"
                        size="sm"
                        onClick={() => setFolderKind(value)}
                        className={cn(
                          'relative h-7 shrink-0 rounded-full border-0 px-2.5 text-xs font-medium hover:border-transparent hover:bg-transparent hover:backdrop-blur-none',
                          active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                        )}
                      >
                        {ASSET_KIND_LABELS[value]}
                      </Button>
                    );
                  })}
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={cn('h-7 shrink-0 px-2 text-xs', folderSelectMode ? 'text-primary' : 'text-muted-foreground')}
                  onClick={() => setFolderSelectMode(current => !current)}
                >
                  {folderSelectMode ? '取消' : '选择'}
                </Button>
              </div>

              {folderKind === 'all' && filteredFolders.length > 0 && (
                <div className={cn('shrink-0 px-3 pt-2', viewMode === 'list' ? 'space-y-1' : `grid gap-2.5 ${gridClass}`)}>
                  {filteredFolders.map(renderFolderCard)}
                </div>
              )}

              <AssetItemList
                onCanvas={onCanvas}
                library
                columns={effectiveCols}
                viewMode={viewMode}
                pages={pages}
                position={folderPosition}
                selectMode={folderSelectMode}
                onSelectModeChange={setFolderSelectMode}
                onSelectKind={setFolderKind}
                hasSubfolders={folderKind === 'all' && filteredFolders.length > 0}
                onScrollTop={noop}
                onReference={onReference}
              />
            </>
          ) : isSubjectsView ? (
            <>
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
                <div className="flex items-center gap-1">
                  <Button type="button" variant="ghost" size="icon" aria-label="返回" className="size-8" onClick={() => navigate(null, true)}>
                    <BackIcon />
                  </Button>
                  <span className="text-sm font-medium">主体</span>
                  <span className="text-xs tabular-nums text-muted-foreground">{subjects.length}</span>
                </div>
                <Button type="button" variant="secondary" size="sm" className="h-7 gap-1 text-xs" onClick={() => setEditor({})}>
                  <AddIcon size="sm" />新建主体
                </Button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-3">
                {filteredSubjects.length === 0 ? (
                  <div className="space-y-2 py-10 text-center">
                    <p className="text-sm text-muted-foreground">还没有主体</p>
                    <Button type="button" variant="outline" size="sm" onClick={() => setEditor({})}>
                      <AddIcon />新建主体
                    </Button>
                  </div>
                ) : (
                  <div className={cn('grid gap-2.5', subjectGridClass)}>
                    {filteredSubjects.map(renderSubjectCard)}
                  </div>
                )}
              </div>
            </>
          ) : isSharedView ? (
            <>
              <div className="flex shrink-0 items-center gap-1 border-b border-border/60 px-2 py-1.5">
                <Button type="button" variant="ghost" size="icon" aria-label="返回" className="size-8" onClick={() => navigate(null, true)}>
                  <BackIcon />
                </Button>
                <span className="text-sm font-medium">团队共享</span>
              </div>
              <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
                <ShareIcon size="xl" className="mb-2 text-muted-foreground" />
                <p className="text-sm text-muted-foreground">暂无团队共享素材</p>
              </div>
            </>
          ) : (
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
              {/* 搜索 + 右侧紧凑「+」按钮 */}
              <div className="flex items-center gap-2">
                <div className="relative min-w-0 flex-1">
                  <SearchIcon size="sm" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    aria-label="搜索素材库"
                    placeholder="搜索"
                    value={query}
                    className="h-8 rounded-full bg-card/60 pl-8 pr-8 text-xs"
                    onChange={e => setQuery(e.target.value)}
                  />
                  {query && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label="清空搜索"
                      className="absolute right-1 top-1/2 size-6 -translate-y-1/2 rounded-full"
                      onClick={() => setQuery('')}
                    >
                      <CloseIcon size="sm" />
                    </Button>
                  )}
                </div>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      variant="secondary"
                      size="icon"
                      aria-label="新建或导入"
                      className="size-8 shrink-0 rounded-md"
                    >
                      <AddIcon />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" onCloseAutoFocus={folderMenu.onCloseAutoFocus}>
                    <DropdownMenuItem onSelect={() => folderMenu.afterClose(() => openForm())}><FolderIcon />新建文件夹</DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => setEditor({})}><SubjectIcon />新建主体</DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => zipInput.current?.click()}><ArchiveFileIcon />导入 ZIP 素材包</DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
                <FileInput
                  ref={zipInput}
                  accept=".zip,application/zip"
                  onChange={e => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (!file) return;
                    void perform(async () => {
                      const imported = await importLibraryZip(file);
                      reload();
                      notify.info(`已导入 ${imported.imported} 项素材`);
                    });
                  }}
                />
              </div>

              {/* 顶部单行 3 列紧凑系统入口：收藏 / 主体 / 团队共享（平衡视觉重量，把我的文件夹提进首屏） */}
              {!normalizedQuery && (
                <div className={cn(viewMode === 'list' ? 'space-y-1' : 'grid grid-cols-3 gap-2')}>
                  <SmartEntryCard
                    label="收藏"
                    count={favoritesFolder?.item_ids.length ?? 0}
                    icon={<StarIcon size="md" className="text-muted-foreground transition-colors duration-150 group-hover:text-foreground" />}
                    listMode={viewMode === 'list'}
                    onClick={() => navigate('favorites')}
                  />
                  <SmartEntryCard
                    label="主体"
                    count={subjects.length}
                    icon={<SubjectIcon size="md" className="text-muted-foreground transition-colors duration-150 group-hover:text-foreground" />}
                    listMode={viewMode === 'list'}
                    onClick={() => navigate(SUBJECTS_VIEW)}
                  />
                  <SmartEntryCard
                    label="团队共享"
                    count={0}
                    icon={<ShareIcon size="md" className="text-muted-foreground transition-colors duration-150 group-hover:text-foreground" />}
                    listMode={viewMode === 'list'}
                    onClick={() => navigate(SHARED_VIEW)}
                  />
                </div>
              )}

              {/* 我的文件夹（2 列横向紧凑卡，宽视图自动增列） */}
              <section aria-label="我的文件夹" className="space-y-2">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-medium text-muted-foreground">我的文件夹</h3>
                  <Button type="button" variant="ghost" size="sm" className="h-6 px-1.5 text-xs text-muted-foreground" onClick={() => openForm()}>
                    <AddIcon size="sm" />新建
                  </Button>
                </div>
                {filteredFolders.length === 0 ? (
                  <p className="py-6 text-center text-xs text-muted-foreground">
                    {normalizedQuery ? '没有匹配的文件夹' : '还没有文件夹，点右上角 + 新建'}
                  </p>
                ) : (
                  <div className={cn(viewMode === 'list' ? 'space-y-1' : `grid gap-2.5 ${gridClass}`)}>
                    <AnimatePresence initial={false}>
                      {filteredFolders.map(renderFolderCard)}
                    </AnimatePresence>
                  </div>
                )}
              </section>
            </div>
          )}
        </motion.div>
      </AnimatePresence>
      </div>

      {/* 所有二级操作统一内联覆盖在资产面板内，不再跳出面板外 */}
      <FolderPicker
        title="移动到文件夹"
        open={!!move}
        root
        onClose={() => setMove(null)}
        allowed={f => !f.parent_id && f.id !== move?.id && !folders.some(c => c.parent_id === move?.id)}
        onChoose={async f => {
          if (move) await libraryWrite(move.id, { parent_id: f.id || null }, 'PATCH');
        }}
      />

      {retained && (
        <SubjectSheet
          items={data?.items || {}}
          key={retained.session}
          open={!!editor}
          subject={retained.value.subject}
          onClose={() => setEditor(null)}
          onSaved={setLanded}
        />
      )}

      <LibrarySourcePicker
        open={!!source}
        initial={source || 'history'}
        onClose={() => setSource(null)}
        limit={group && 'handle' in group ? 20 - group.item_ids.length : undefined}
        onChoose={rows => void perform(async () => { for (const item of rows) await add(item); })}
      />
    </div>
  );

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      {/* 宽屏（>= 820px）自动展开左侧目录树 */}
      {wide && (
        <aside aria-label="素材目录" className="flex w-48 shrink-0 flex-col border-r border-border/80 bg-panel p-2.5">
          <div className="space-y-0.5">
            <TreeButton active={!target} label="全部目录" onClick={() => navigate(null, true)} />
            <TreeButton active={target === 'favorites'} label="收藏" count={favoritesFolder?.item_ids.length ?? 0} onClick={() => navigate('favorites')} />
            <TreeButton active={isSubjectsView} label="主体" count={subjects.length} onClick={() => navigate(SUBJECTS_VIEW)} />
            <TreeButton active={isSharedView} label="团队共享" onClick={() => navigate(SHARED_VIEW)} />
          </div>
          <div className="mt-4 flex items-center justify-between px-2">
            <span className="text-xs font-medium text-muted-foreground">我的文件夹</span>
            <Button type="button" variant="ghost" size="icon" aria-label="新建文件夹" className="size-6" onClick={() => openForm()}>
              <AddIcon size="sm" />
            </Button>
          </div>
          <div className="mt-1 min-h-0 flex-1 space-y-0.5 overflow-y-auto">
            {rootFolders.map(folder => (
              <TreeButton
                key={folder.id}
                active={target === folder.id}
                label={folder.name}
                count={folder.item_ids.length}
                onClick={() => navigate(folder.id)}
              />
            ))}
          </div>
        </aside>
      )}

      {mainContent}
    </div>
  );
}

function SmartEntryCard({
  label,
  count,
  icon,
  listMode,
  onClick,
}: {
  label: string;
  count: number;
  icon: React.ReactNode;
  listMode: boolean;
  onClick: () => void;
}) {
  if (listMode) {
    return (
      <Button
        type="button"
        variant="ghost"
        data-press="none"
        className="flex h-9 w-full items-center justify-start gap-2.5 rounded-lg border-0 px-2 text-xs font-medium hover:border-transparent hover:bg-secondary/60 hover:backdrop-blur-none"
        onClick={onClick}
      >
        <span className="grid size-6 place-items-center rounded-md border border-border bg-card">{icon}</span>
        <span className="truncate">{label}</span>
        {count > 0 && <span className="ml-auto text-xs tabular-nums text-muted-foreground">{count}</span>}
      </Button>
    );
  }
  return (
    <Button
      type="button"
      variant="ghost"
      data-press="none"
      aria-label={label}
      onClick={onClick}
      className="group flex h-auto min-w-0 flex-col items-start justify-between gap-2 rounded-lg border border-border bg-card px-2.5 py-2.5 text-left font-normal transition-colors duration-150 hover:border-input hover:bg-secondary/40 hover:backdrop-blur-none"
    >
      <span className="flex w-full items-center justify-between gap-1">
        {icon}
        {count > 0 && (
          <span className="text-xs tabular-nums text-muted-foreground">{count}</span>
        )}
      </span>
      <span className="w-full truncate text-xs font-medium text-foreground">{label}</span>
    </Button>
  );
}

function TreeButton({ active, label, count, onClick }: { active: boolean; label: string; count?: number; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-press="none"
      onClick={onClick}
      className={cn(
        'flex h-8 w-full items-center justify-between gap-2 rounded-md px-2 text-xs font-medium',
        active ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground',
      )}
    >
      <span className="truncate">{label}</span>
      {count !== undefined && count > 0 && <span className="shrink-0 tabular-nums text-muted-foreground">{count}</span>}
    </Button>
  );
}

function FolderCardItem({
  folder,
  cover,
  highlighted,
  listMode,
  onOpen,
  onAction,
}: {
  folder: LibraryFolder;
  cover: string | null;
  highlighted: boolean;
  listMode: boolean;
  onOpen: () => void;
  onAction: (key: Action) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);

  if (listMode) {
    return (
      <div
        onContextMenu={e => { e.preventDefault(); setMenuOpen(true); }}
        className={cn(
          'group flex items-center gap-2.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-secondary/60',
          highlighted && 'bg-primary/15',
        )}
      >
        <Button
          type="button"
          variant="ghost"
          data-press="none"
          aria-label={folder.name}
          className="flex h-auto min-w-0 flex-1 items-center justify-start gap-2.5 border-0 p-0 text-left font-normal hover:border-transparent hover:bg-transparent hover:backdrop-blur-none"
          onClick={onOpen}
        >
          <FolderIcon size="md" className="shrink-0 text-muted-foreground" />
          <span className="truncate text-sm text-foreground">{folder.name}</span>
          <span className="ml-auto text-xs tabular-nums text-muted-foreground">{folder.item_ids.length}</span>
        </Button>
        <FolderMenu group={folder} open={menuOpen} onOpenChange={setMenuOpen} onAction={onAction} />
      </div>
    );
  }

  return (
    <motion.div
      exit={{ opacity: 0, scale: 0.96 }}
      transition={{ duration: MOTION_DURATION.base, ease: MOTION_EASE.out }}
      className="group min-w-0"
      onContextMenu={e => { e.preventDefault(); setMenuOpen(true); }}
    >
      <div
        className={cn(
          'relative aspect-[16/10] overflow-hidden rounded-lg border border-border bg-card transition-colors duration-150 group-hover:border-input group-hover:bg-secondary/40',
          highlighted && 'ring-1 ring-primary',
        )}
      >
        <Button
          type="button"
          variant="ghost"
          data-press="none"
          aria-label={folder.name}
          className="grid size-full place-items-center rounded-lg border-0 p-0 hover:border-transparent hover:bg-transparent hover:backdrop-blur-none [&_svg]:size-auto"
          onClick={onOpen}
        >
          <FolderCardGraphic coverUrl={cover} hasItems={folder.item_ids.length > 0} />
        </Button>
        <div className="absolute right-1.5 top-1.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 data-[open=true]:opacity-100 [@media(hover:none)]:opacity-100" data-open={menuOpen || undefined}>
          <FolderMenu group={folder} open={menuOpen} onOpenChange={setMenuOpen} onAction={onAction} />
        </div>
        {folder.item_ids.length > 0 && (
          <span className="pointer-events-none absolute bottom-1.5 right-2 text-xs tabular-nums text-muted-foreground">
            {folder.item_ids.length}
          </span>
        )}
      </div>
      <p className="mt-1.5 truncate px-0.5 text-xs font-medium text-foreground">{folder.name}</p>
    </motion.div>
  );
}

function FolderMenu({
  group,
  open,
  onOpenChange,
  onAction,
}: {
  group: Group;
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
  onAction: (key: Action) => void;
}) {
  const isSubject = 'handle' in group;
  const editMenu = useMenuCloseAction();
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button aria-label={group.name + ' 更多操作'} variant="ghost" size="icon" className="size-7 rounded-full">
          <MoreIcon size="sm" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" onCloseAutoFocus={editMenu.onCloseAutoFocus}>
        <DropdownMenuItem onSelect={() => onAction('open')}>打开</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => editMenu.afterClose(() => onAction('edit'))}>{isSubject ? '编辑' : '重命名'}</DropdownMenuItem>
        {!isSubject && <DropdownMenuItem onSelect={() => onAction('move')}>移动到…</DropdownMenuItem>}
        <DropdownMenuItem onSelect={() => onAction('copy')}>创建副本</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled>共享给团队</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onAction('download')}>下载</DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem destructive onSelect={() => onAction('delete')}>删除</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

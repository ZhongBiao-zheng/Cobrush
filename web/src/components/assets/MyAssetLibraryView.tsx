import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { request } from '@/api/http';
import type { HistoryReference } from '@/api/history';
import {
  downloadLibrary,
  importLibraryZip,
  itemThumb,
  itemUrl,
  LIBRARY_CHANGED,
  libraryWrite,
  listLibrary,
  subjectToken,
  uploadItem,
  type LibraryCatalog,
  type LibraryFolder,
  type LibraryItem,
  type LibrarySubject,
} from '@/api/library';
import { restoreTrash } from '@/api/trash';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { FileInput } from '@/components/ui/file-input';
import {
  AddIcon,
  AddImageIcon,
  ArchiveFileIcon,
  AudioFileIcon,
  BackIcon,
  CanvasIcon,
  CloseIcon,
  DeleteIcon,
  DownloadIcon,
  EditIcon,
  ExportFileIcon,
  FavoriteIcon,
  FolderIcon,
  MoreIcon,
  SearchIcon,
  TextFileIcon,
  UploadIcon,
} from '@/components/ui/icons';
import { Input } from '@/components/ui/input';
import { RevealImage } from '@/components/ui/reveal-image';
import { Segmented, SegmentedItem } from '@/components/ui/segmented';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Hint } from '@/components/ui/tooltip';
import { useRetained } from '@/components/ui/retained';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';
import { cn } from '@/lib/utils';

type SortKey = 'updated' | 'name';
type ScopeKey = 'all' | 'mine' | 'shared';
type ActiveGroup = LibraryFolder | LibrarySubject;

function formatShortDate(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getMonth() + 1}月${date.getDate()}日`;
}

function libraryItemToReference(item: LibraryItem): HistoryReference {
  return {
    kind: item.kind,
    read: async () => {
      const response = await request(itemUrl(item.id), '读取素材');
      const blob = await response.blob();
      return new File([blob], item.title || item.file, { type: blob.type || undefined });
    },
  };
}

function folderItemIdsRecursive(folder: LibraryFolder, allFolders: LibraryFolder[]): string[] {
  const children = allFolders.filter(f => f.parent_id === folder.id);
  return [...folder.item_ids, ...children.flatMap(c => c.item_ids)];
}

export function MyAssetLibraryView({
  onReference,
  onCanvas,
  onSubject,
  onDone,
}: {
  onReference: (items: HistoryReference[]) => Promise<void>;
  onCanvas?: (items: HistoryReference[]) => Promise<void>;
  onSubject?: (token: string) => void;
  onDone?: () => void;
}) {
  const [catalog, setCatalog] = useState<LibraryCatalog | null>(null);
  const [error, setError] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('updated');
  const [scope, setScope] = useState<ScopeKey>('all');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [folderDialog, setFolderDialog] = useState<{ id?: string; parentId?: string | null; name: string } | null>(null);
  const shownFolderDialog = useRetained(folderDialog);
  const [previewItem, setPreviewItem] = useState<LibraryItem | null>(null);
  const shownPreview = useRetained(previewItem);

  const zipInputRef = useRef<HTMLInputElement>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const generation = useRef(0);

  const reload = useCallback(() => {
    const seq = ++generation.current;
    listLibrary()
      .then(result => {
        if (seq === generation.current) {
          setCatalog(result);
          setError('');
        }
      })
      .catch(e => {
        if (seq === generation.current) setError(errorText(e));
      });
  }, []);

  useEffect(() => {
    reload();
    window.addEventListener(LIBRARY_CHANGED, reload);
    return () => window.removeEventListener(LIBRARY_CHANGED, reload);
  }, [reload]);

  const folders = useMemo(() => catalog?.folders ?? [], [catalog]);
  const subjects = useMemo(() => catalog?.subjects ?? [], [catalog]);
  const itemsById = useMemo(() => catalog?.items ?? {}, [catalog]);
  const favoritesFolder = useMemo(() => folders.find(f => f.system === 'favorites'), [folders]);

  const activeGroup: ActiveGroup | undefined = useMemo(() => {
    if (!activeId) return undefined;
    return folders.find(f => f.id === activeId) ?? subjects.find(s => s.id === activeId);
  }, [activeId, folders, subjects]);

  const topFolders = useMemo(() => {
    const list = folders.filter(f => !f.system && !f.parent_id);
    const trimmed = query.trim().toLowerCase();
    const filtered = trimmed ? list.filter(f => f.name.toLowerCase().includes(trimmed)) : list;
    return [...filtered].sort((a, b) => {
      if (sort === 'name') return a.name.localeCompare(b.name, 'zh-CN');
      const ta = a.updated_at ?? a.created_at ?? '';
      const tb = b.updated_at ?? b.created_at ?? '';
      return tb.localeCompare(ta) || a.name.localeCompare(b.name, 'zh-CN');
    });
  }, [folders, query, sort]);

  const childFolders = useMemo(() => {
    if (!activeGroup || !('parent_id' in activeGroup)) return [];
    return folders.filter(f => !f.system && f.parent_id === activeGroup.id);
  }, [activeGroup, folders]);

  const activeItems = useMemo(() => {
    if (!activeGroup) return [];
    const list = activeGroup.item_ids.map(id => itemsById[id]).filter((item): item is LibraryItem => Boolean(item));
    const trimmed = query.trim().toLowerCase();
    return trimmed ? list.filter(item => item.title.toLowerCase().includes(trimmed)) : list;
  }, [activeGroup, itemsById, query]);

  const toggleSelect = (id: string) => {
    setSelectedIds(current => (current.includes(id) ? current.filter(x => x !== id) : [...current, id]));
  };

  const navigate = (nextId: string | null) => {
    setActiveId(nextId);
    setSelectedIds([]);
    setQuery('');
  };

  async function runTask(fn: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      notify.error(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function submitFolderDialog() {
    if (!folderDialog || !folderDialog.name.trim()) return;
    const trimmed = folderDialog.name.trim();
    await runTask(async () => {
      if (folderDialog.id) {
        await libraryWrite(folderDialog.id, { name: trimmed }, 'PATCH');
        notify.info('已更新资产库名称');
      } else {
        await libraryWrite('folders', { name: trimmed, parent_id: folderDialog.parentId ?? null });
        notify.info(folderDialog.parentId ? '已新建子文件夹' : '已新建资产库');
      }
      setFolderDialog(null);
    });
  }

  async function handleZipImport(file: File) {
    await runTask(async () => {
      const result = await importLibraryZip(file);
      const skippedText = result.skipped > 0 ? `，跳过 ${result.skipped} 个不支持的文件` : '';
      notify.info(`已导入「${result.folder.name}」（${result.imported} 项${skippedText}）`);
    });
  }

  async function handleBatchExport() {
    const ids = selectedIds.length > 0 ? selectedIds : activeGroup ? [activeGroup.id] : topFolders.map(f => f.id);
    if (ids.length === 0) {
      notify.info('还没有可导出的资产库');
      return;
    }
    const archiveName =
      ids.length === 1 && activeGroup && ids[0] === activeGroup.id
        ? activeGroup.name
        : ids.length === 1
          ? folders.find(f => f.id === ids[0])?.name ?? itemsById[ids[0]]?.title ?? '资产包'
          : '我的资产库';
    await runTask(async () => {
      await downloadLibrary(ids, archiveName);
    });
  }

  async function handleDeleteGroup(group: ActiveGroup) {
    await runTask(async () => {
      const result = await libraryWrite<{ trash_id: string }>(group.id, undefined, 'DELETE');
      setSelectedIds(current => current.filter(id => id !== group.id));
      if (activeId === group.id) setActiveId(null);
      notify.undo(`已删除 ${group.name}`, () => {
        void runTask(async () => {
          await restoreTrash(result.trash_id);
          reload();
        });
      });
    });
  }

  async function handleDeleteItems(ids: string[]) {
    if (ids.length === 0) return;
    await runTask(async () => {
      const trashes: string[] = [];
      for (const id of ids) {
        const res = await libraryWrite<{ trash_id: string }>(id, undefined, 'DELETE');
        trashes.push(res.trash_id);
      }
      setSelectedIds(current => current.filter(id => !ids.includes(id)));
      notify.undo(`已删除 ${ids.length} 项素材`, () => {
        void runTask(async () => {
          for (const trashId of trashes) await restoreTrash(trashId);
          reload();
        });
      });
    });
  }

  async function sendItems(items: LibraryItem[], toCanvas: boolean) {
    if (items.length === 0) return;
    await runTask(async () => {
      const refs = items.map(libraryItemToReference);
      if (toCanvas && onCanvas) {
        await onCanvas(refs);
      } else {
        await onReference(refs);
      }
      setSelectedIds([]);
      onDone?.();
    });
  }

  const sendLabel = onCanvas ? '发送到画布' : '用作参考';
  const SendIcon = onCanvas ? CanvasIcon : AddImageIcon;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <FileInput
        ref={zipInputRef}
        accept=".zip,application/zip"
        onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void handleZipImport(file);
        }}
      />
      <FileInput
        ref={uploadInputRef}
        multiple
        onChange={event => {
          const files = Array.from(event.target.files ?? []);
          event.target.value = '';
          if (!activeGroup || files.length === 0) return;
          void runTask(async () => {
            for (const file of files) await uploadItem(activeGroup.id, file);
            notify.info(`已上传 ${files.length} 项素材`);
          });
        }}
      />

      {/* 顶部工具栏 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-5 py-3">
        {activeGroup ? (
          <div className="flex min-w-0 items-center gap-1.5">
            <Button
              variant="ghost"
              size="icon"
              aria-label="返回我的资产库"
              onClick={() => navigate('parent_id' in activeGroup ? activeGroup.parent_id : null)}
            >
              <BackIcon />
            </Button>
            <Button variant="ghost" size="sm" onClick={() => navigate(null)}>
              我的资产库
            </Button>
            {'parent_id' in activeGroup && activeGroup.parent_id && (
              <>
                <span className="text-xs text-muted-foreground">/</span>
                <Button variant="ghost" size="sm" onClick={() => navigate(activeGroup.parent_id)}>
                  {folders.find(f => f.id === activeGroup.parent_id)?.name}
                </Button>
              </>
            )}
            <span className="text-xs text-muted-foreground">/</span>
            <span className="truncate text-sm font-medium text-foreground">{activeGroup.name}</span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" disabled={busy} onClick={() => zipInputRef.current?.click()}>
              <ArchiveFileIcon />
              导入分享包
            </Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void handleBatchExport()}>
              <ExportFileIcon />
              {selectedIds.length > 0 ? `导出所选 (${selectedIds.length})` : '批量导出'}
            </Button>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => setFolderDialog({ name: '', parentId: null })}
            >
              <AddIcon />
              新建资产库
            </Button>
          </div>
        )}

        <div className="ml-auto flex flex-wrap items-center gap-2">
          {activeGroup && (
            <>
              {'handle' in activeGroup && onSubject && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    onSubject(subjectToken(activeGroup));
                    onDone?.();
                  }}
                >
                  引用主体
                </Button>
              )}
              {'parent_id' in activeGroup && !activeGroup.parent_id && !activeGroup.system && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => setFolderDialog({ name: '', parentId: activeGroup.id })}
                >
                  <FolderIcon />
                  新建子文件夹
                </Button>
              )}
              <Button size="sm" disabled={busy} onClick={() => uploadInputRef.current?.click()}>
                <UploadIcon />
                上传素材
              </Button>
            </>
          )}

          <div className="relative w-52">
            <SearchIcon size="sm" className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label={activeGroup ? '搜索包内素材' : '搜索资产库'}
              placeholder={activeGroup ? '搜索包内素材…' : '搜索资产库…'}
              value={query}
              onChange={e => setQuery(e.target.value)}
              className="h-8 pl-8 pr-7 text-sm"
            />
            {query && (
              <Button
                variant="ghost"
                size="icon"
                aria-label="清空搜索"
                onClick={() => setQuery('')}
                className="absolute right-1 top-1/2 size-6 -translate-y-1/2"
              >
                <CloseIcon size="sm" />
              </Button>
            )}
          </div>

          {!activeGroup && (
            <Select value={sort} onValueChange={v => setSort(v as SortKey)}>
              <SelectTrigger aria-label="排序方式" className="h-8 w-32 text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="updated">最近更新</SelectItem>
                <SelectItem value="name">按名称</SelectItem>
              </SelectContent>
            </Select>
          )}
        </div>
      </div>

      {/* 包内多选操作条 */}
      {activeGroup && selectedIds.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-b border-border bg-panel px-5 py-2">
          <span className="text-xs text-muted-foreground tabular-nums">已勾选 {selectedIds.length} 项</span>
          <Button variant="ghost" size="sm" onClick={() => setSelectedIds([])}>
            清空
          </Button>
          <div className="ml-auto flex items-center gap-2">
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                void sendItems(
                  selectedIds.map(id => itemsById[id]).filter((x): x is LibraryItem => Boolean(x)),
                  Boolean(onCanvas),
                )
              }
            >
              <SendIcon />
              {sendLabel}
            </Button>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void handleBatchExport()}>
              <DownloadIcon />
              导出所选
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void handleDeleteItems(selectedIds)}
            >
              <DeleteIcon />
              删除
            </Button>
          </div>
        </div>
      )}

      {/* 主内容区 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {error && (
          <div role="alert" className="mb-4 flex items-center justify-between rounded-lg border border-border bg-panel px-4 py-3 text-sm">
            <span>{error}</span>
            <Button variant="outline" size="sm" onClick={reload}>
              重试
            </Button>
          </div>
        )}

        {!activeGroup ? (
          scope === 'shared' ? (
            <div className="flex h-64 flex-col items-center justify-center gap-2 text-center">
              <p className="font-display text-display italic text-foreground/70">暂无团队共享</p>
              <p className="text-sm text-muted-foreground">在控制台「团队素材库」挂载共享库后，协作资产会出现在这里。</p>
            </div>
          ) : (
            <div className="space-y-6">
              {/* 资产库（顶层文件夹）网格 */}
              <section className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs text-muted-foreground">资产库 · {topFolders.length}</h3>
                  {selectedIds.length > 0 && (
                    <Button variant="ghost" size="sm" onClick={() => setSelectedIds([])}>
                      取消勾选 ({selectedIds.length})
                    </Button>
                  )}
                </div>
                {topFolders.length === 0 ? (
                  <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border py-12 text-center">
                    <p className="font-display text-display italic text-foreground/70">还没有资产库</p>
                    <p className="text-sm text-muted-foreground">新建资产库或导入分享包，也可以从在线资产库直接收藏。</p>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                    {topFolders.map(folder => {
                      const allIds = folderItemIdsRecursive(folder, folders);
                      const thumbs = allIds
                        .map(id => itemsById[id])
                        .filter((item): item is LibraryItem => Boolean(item && item.kind === 'image'))
                        .slice(0, 4);
                      const checked = selectedIds.includes(folder.id);
                      const childCount = folders.filter(f => f.parent_id === folder.id).length;
                      return (
                        <div
                          key={folder.id}
                          className={cn(
                            'group relative flex flex-col overflow-hidden rounded-lg border bg-panel transition-colors',
                            checked ? 'border-primary' : 'border-border hover:border-input',
                          )}
                        >
                          <div className="relative aspect-[4/3] w-full overflow-hidden bg-secondary media-edge">
                            <Button
                              variant="ghost"
                              data-press="none"
                              aria-label={`打开资产库 ${folder.name}`}
                              onClick={() => navigate(folder.id)}
                              className="h-full w-full rounded-none p-0 hover:bg-transparent"
                            >
                              {thumbs.length === 0 ? (
                                <span className="grid size-full place-items-center text-muted-foreground">
                                  <FolderIcon size="xl" />
                                </span>
                              ) : thumbs.length === 1 ? (
                                <RevealImage
                                  alt=""
                                  src={itemThumb(thumbs[0].id)}
                                  className="size-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
                                />
                              ) : (
                                <span className="grid size-full grid-cols-2 grid-rows-2 gap-0.5 bg-border">
                                  {Array.from({ length: 4 }, (_, idx) => {
                                    const img = thumbs[idx];
                                    return img ? (
                                      <RevealImage key={img.id} alt="" src={itemThumb(img.id)} className="size-full object-cover" />
                                    ) : (
                                      <span key={idx} className="bg-secondary" />
                                    );
                                  })}
                                </span>
                              )}
                            </Button>

                            <div
                              className={cn(
                                'absolute left-2 top-2 transition-opacity duration-150',
                                !checked && 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100',
                              )}
                            >
                              <Checkbox
                                aria-label={`选择资产库 ${folder.name}`}
                                checked={checked}
                                onCheckedChange={() => toggleSelect(folder.id)}
                                className="bg-card"
                              />
                            </div>

                            <div className="absolute right-2 top-2 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button
                                    variant="secondary"
                                    size="icon"
                                    aria-label={`${folder.name} 更多操作`}
                                    className="size-7 rounded-full"
                                  >
                                    <MoreIcon size="sm" />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  <DropdownMenuItem onSelect={() => navigate(folder.id)}>打开</DropdownMenuItem>
                                  <DropdownMenuItem onSelect={() => setFolderDialog({ id: folder.id, name: folder.name })}>
                                    <EditIcon />
                                    重命名
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    onSelect={() => void runTask(() => downloadLibrary([folder.id], folder.name))}
                                  >
                                    <DownloadIcon />
                                    导出分享包
                                  </DropdownMenuItem>
                                  <DropdownMenuSeparator />
                                  <DropdownMenuItem destructive onSelect={() => void handleDeleteGroup(folder)}>
                                    <DeleteIcon />
                                    删除
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </div>
                          </div>

                          <div className="flex flex-col gap-0.5 p-3">
                            <span className="truncate text-sm font-medium text-foreground">{folder.name}</span>
                            <span className="text-xs text-muted-foreground tabular-nums">
                              {allIds.length} 项素材
                              {childCount > 0 ? ` · ${childCount} 个子文件夹` : ''}
                              {formatShortDate(folder.updated_at ?? folder.created_at)
                                ? ` · ${formatShortDate(folder.updated_at ?? folder.created_at)}`
                                : ''}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              {/* 收藏与主体快速入口 */}
              {(favoritesFolder || subjects.length > 0) && (
                <section className="space-y-3 border-t border-border pt-4">
                  <h3 className="text-xs text-muted-foreground">收藏与主体</h3>
                  <div className="flex flex-wrap gap-2">
                    {favoritesFolder && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => navigate(favoritesFolder.id)}
                        className="gap-2"
                      >
                        <FavoriteIcon size="sm" />
                        <span>收藏</span>
                        <span className="text-xs text-muted-foreground tabular-nums">{favoritesFolder.item_ids.length}</span>
                      </Button>
                    )}
                    {subjects.map(subject => (
                      <Button
                        key={subject.id}
                        variant="outline"
                        size="sm"
                        onClick={() => navigate(subject.id)}
                        className="gap-2"
                      >
                        {subject.cover_item_id && itemsById[subject.cover_item_id]?.kind === 'image' && (
                          <img
                            alt=""
                            src={itemThumb(subject.cover_item_id)}
                            className="size-4 rounded-sm object-cover"
                          />
                        )}
                        <span className="max-w-32 truncate">{subject.name}</span>
                        <span className="text-xs text-muted-foreground tabular-nums">{subject.item_ids.length}</span>
                      </Button>
                    ))}
                  </div>
                </section>
              )}
            </div>
          )
        ) : (
          <div className="space-y-5">
            {/* 子文件夹行 */}
            {childFolders.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {childFolders.map(child => (
                  <Button
                    key={child.id}
                    variant="outline"
                    size="sm"
                    onClick={() => navigate(child.id)}
                    className="gap-2"
                  >
                    <FolderIcon size="sm" />
                    <span>{child.name}</span>
                    <span className="text-xs text-muted-foreground tabular-nums">{child.item_ids.length}</span>
                  </Button>
                ))}
              </div>
            )}

            {/* 包内素材网格 */}
            {activeItems.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border py-14 text-center">
                <p className="font-display text-display italic text-foreground/70">这个资产库还是空的</p>
                <p className="text-sm text-muted-foreground">上传本地文件，或去在线资产库挑选并收藏到这里。</p>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                {activeItems.map(item => {
                  const checked = selectedIds.includes(item.id);
                  return (
                    <div
                      key={item.id}
                      className={cn(
                        'group flex flex-col overflow-hidden rounded-lg border bg-panel transition-colors',
                        checked ? 'border-primary' : 'border-border hover:border-input',
                      )}
                    >
                      <div className="relative aspect-[3/4] w-full overflow-hidden bg-secondary media-edge">
                        <Button
                          variant="ghost"
                          data-press="none"
                          aria-label={`预览 ${item.title}`}
                          onClick={() => setPreviewItem(item)}
                          className="h-full w-full rounded-none p-0 hover:bg-transparent"
                        >
                          {item.kind === 'image' ? (
                            <RevealImage
                              alt=""
                              loading="lazy"
                              src={`${itemUrl(item.id)}?width=320`}
                              className="size-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
                            />
                          ) : item.kind === 'video' ? (
                            <video src={itemUrl(item.id)} muted playsInline preload="metadata" className="size-full object-cover" />
                          ) : item.kind === 'audio' ? (
                            <span className="flex flex-col items-center gap-2 text-muted-foreground">
                              <AudioFileIcon size="xl" />
                              <span className="text-xs">音频素材</span>
                            </span>
                          ) : (
                            <span className="line-clamp-5 px-3 text-left text-xs text-muted-foreground">
                              {item.text_preview || item.title}
                            </span>
                          )}
                        </Button>
                        <div className="absolute left-2 top-2">
                          <Checkbox
                            aria-label={`选择 ${item.title}`}
                            checked={checked}
                            onCheckedChange={() => toggleSelect(item.id)}
                            className="bg-card"
                          />
                        </div>
                      </div>
                      <div className="flex items-center gap-1 px-3 py-2">
                        <span className="min-w-0 flex-1 truncate text-xs text-foreground">{item.title}</span>
                        <Hint label={sendLabel}>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={sendLabel}
                            disabled={busy}
                            className="size-7 shrink-0"
                            onClick={() => void sendItems([item], Boolean(onCanvas))}
                          >
                            <SendIcon size="sm" />
                          </Button>
                        </Hint>
                        <Hint label="下载">
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label="下载"
                            disabled={busy}
                            className="size-7 shrink-0"
                            onClick={() => void runTask(() => downloadLibrary([item.id], item.title))}
                          >
                            <DownloadIcon size="sm" />
                          </Button>
                        </Hint>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 底部范围栏（根目录显示） */}
      {!activeGroup && (
        <div className="flex items-center justify-between border-t border-border px-5 py-2.5">
          <span className="text-xs text-muted-foreground">按归属筛选资产库</span>
          <Segmented aria-label="资产库范围" className="grid-cols-3">
            <SegmentedItem value="all" selected={scope === 'all'} onSelect={() => setScope('all')} className="px-3 text-xs">
              全部 {topFolders.length}
            </SegmentedItem>
            <SegmentedItem value="mine" selected={scope === 'mine'} onSelect={() => setScope('mine')} className="px-3 text-xs">
              我的 {topFolders.length}
            </SegmentedItem>
            <SegmentedItem value="shared" selected={scope === 'shared'} onSelect={() => setScope('shared')} className="px-3 text-xs">
              与我共享 0
            </SegmentedItem>
          </Segmented>
        </div>
      )}

      {/* 新建 / 重命名资产库弹窗 */}
      <Dialog open={Boolean(folderDialog)} onOpenChange={open => { if (!open) setFolderDialog(null); }}>
        <DialogContent>
          <DialogTitle>
            {shownFolderDialog?.id
              ? '重命名资产库'
              : shownFolderDialog?.parentId
                ? '新建子文件夹'
                : '新建资产库'}
          </DialogTitle>
          <form
            autoComplete="off"
            className="grid gap-4"
            onSubmit={event => {
              event.preventDefault();
              void submitFolderDialog();
            }}
          >
            <Input
              autoFocus
              aria-label="名称"
              placeholder="例如：古风角色参考、短片分镜音色…"
              maxLength={160}
              value={folderDialog?.name ?? ''}
              onChange={event =>
                setFolderDialog(current => (current ? { ...current, name: event.target.value } : null))
              }
            />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setFolderDialog(null)}>
                取消
              </Button>
              <Button type="submit" disabled={busy || !(folderDialog?.name.trim())}>
                保存
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      {/* 素材详情预览弹窗 */}
      <Dialog open={Boolean(previewItem)} onOpenChange={open => { if (!open) setPreviewItem(null); }}>
        <DialogContent className="max-w-2xl">
          <DialogTitle className="truncate pr-8">{shownPreview?.title ?? '素材预览'}</DialogTitle>
          {shownPreview && (
            <div className="space-y-4">
              <div className="flex max-h-[60vh] items-center justify-center overflow-hidden rounded-lg border border-border bg-secondary">
                {shownPreview.kind === 'image' ? (
                  <img alt={shownPreview.title} src={itemUrl(shownPreview.id)} className="max-h-[60vh] w-auto object-contain" />
                ) : shownPreview.kind === 'video' ? (
                  <video controls src={itemUrl(shownPreview.id)} className="max-h-[60vh] w-full" />
                ) : shownPreview.kind === 'audio' ? (
                  <div className="w-full p-6">
                    <audio controls src={itemUrl(shownPreview.id)} className="w-full" />
                  </div>
                ) : (
                  <div className="flex items-start gap-2 p-4 text-sm text-foreground">
                    <TextFileIcon className="mt-0.5 shrink-0 text-muted-foreground" />
                    <pre className="whitespace-pre-wrap break-words font-sans">{shownPreview.text_preview}</pre>
                  </div>
                )}
              </div>
              <div className="flex items-center justify-end gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void runTask(() => downloadLibrary([shownPreview.id], shownPreview.title))}
                >
                  <DownloadIcon />
                  下载
                </Button>
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => void sendItems([shownPreview], Boolean(onCanvas))}
                >
                  <SendIcon />
                  {sendLabel}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

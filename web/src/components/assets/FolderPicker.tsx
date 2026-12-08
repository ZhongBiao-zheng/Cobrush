import { useEffect, useMemo, useState } from 'react';
import { motion } from 'motion/react';
import { itemThumb, listLibrary, libraryWrite, type LibraryCatalog, type LibraryFolder } from '@/api/library';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Input } from '@/components/ui/input';
import { AddIcon, BackIcon, FavoriteIcon } from '@/components/ui/icons';
import { errorText } from '@/lib/errorText';
import { isImeKeyEvent } from '@/lib/ime';
import { MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { notify } from '@/lib/notify';
import { cn } from '@/lib/utils';
import { FolderCardGraphic } from './FolderCardGraphic';

/** 内联在资产面板内部的目标文件夹选择器（不再弹出面板外 Dialog）。 */
export function FolderPicker({
  open,
  onClose,
  onChoose,
  allowed,
  root = false,
  includeFavorites = false,
  title = '选择文件夹',
}: {
  open: boolean;
  onClose: () => void;
  onChoose: (folder: LibraryFolder) => Promise<void>;
  allowed?: (folder: LibraryFolder) => boolean;
  root?: boolean;
  includeFavorites?: boolean;
  title?: string;
}) {
  const [catalog, setCatalog] = useState<LibraryCatalog | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const reduced = prefersReducedMotion();

  useEffect(() => {
    if (!open) return;
    let active = true;
    setCreating(false);
    setName('');
    listLibrary()
      .then(data => { if (active) setCatalog(data); })
      .catch(e => notify.error(errorText(e)));
    return () => { active = false; };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || busy || isImeKeyEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (creating) {
        setCreating(false);
        setName('');
      } else {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, busy, creating, onClose]);

  const folders = useMemo(() => catalog?.folders ?? [], [catalog]);
  const items = catalog?.items ?? {};
  const favoritesFolder = includeFavorites ? folders.find(f => f.system === 'favorites') : undefined;
  const folderById = useMemo(() => new Map(folders.map(f => [f.id, f])), [folders]);

  const visibleFolders = useMemo(
    () => folders
      .filter(f => !f.system && !f.parent_id)
      .flatMap(parent => [parent, ...folders.filter(f => f.parent_id === parent.id)])
      .filter(f => !allowed || allowed(f)),
    [folders, allowed],
  );

  function folderCoverUrl(folder: LibraryFolder): string | null {
    for (let i = folder.item_ids.length - 1; i >= 0; i -= 1) {
      const id = folder.item_ids[i];
      if (items[id]?.kind === 'image') return itemThumb(id);
    }
    return null;
  }

  async function select(folder?: LibraryFolder) {
    if (busy) return;
    setBusy(true);
    try {
      const chosen = folder ?? await libraryWrite<LibraryFolder>('folders', { name: name.trim() });
      if (!folder) {
        setCatalog(current => current ? { ...current, folders: [...current.folders, chosen] } : current);
        setCreating(false);
        setName('');
      }
      await onChoose(chosen);
      onClose();
    } catch (e) { notify.error(errorText(e)); }
    finally { setBusy(false); }
  }

  if (!open) return null;

  return (
    <motion.div
      role="region"
      aria-label={title}
      initial={motionAvailable() ? { opacity: 0, x: reduced ? 0 : 14 } : false}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: MOTION_DURATION.base, ease: MOTION_EASE.out }}
      className="absolute inset-0 z-30 flex min-h-0 flex-col bg-panel"
    >
      {/* 顶栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
        <div className="flex items-center gap-1">
          <Button type="button" variant="ghost" size="icon" aria-label="返回" disabled={busy} className="size-8" onClick={onClose}>
            <BackIcon />
          </Button>
          <h3 className="text-sm font-medium text-foreground">{title}</h3>
        </div>
        {!creating && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            className="h-7 gap-1 px-2 text-xs text-muted-foreground"
            onClick={() => setCreating(true)}
          >
            <AddIcon size="sm" />新建
          </Button>
        )}
      </div>

      {/* 内联新建文件夹输入条 */}
      <Collapse open={creating}>
        <div className="border-b border-border/60 px-3 py-2">
          <form
            autoComplete="off"
            className="flex items-center gap-1.5"
            onSubmit={event => { event.preventDefault(); if (name.trim()) void select(); }}
          >
            <Input
              autoFocus
              aria-label="文件夹名称"
              placeholder="输入文件夹名称…"
              value={name}
              onChange={e => setName(e.target.value)}
              maxLength={160}
              className="h-8 min-w-0 flex-1 text-xs"
            />
            <Button type="submit" size="sm" className="h-8 px-2.5 text-xs" disabled={busy || !name.trim()}>创建</Button>
            <Button type="button" variant="ghost" size="sm" className="h-8 px-2 text-xs" disabled={busy} onClick={() => { setCreating(false); setName(''); }}>
              取消
            </Button>
          </form>
        </div>
      </Collapse>

      {/* 紧凑 2 列横向文件夹网格 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        <div className="grid grid-cols-2 gap-2.5">
          {favoritesFolder && (
            <Button
              type="button"
              variant="ghost"
              data-press="none"
              disabled={busy}
              aria-label="收藏"
              onClick={() => void select(favoritesFolder)}
              className="group relative flex aspect-[16/10] h-auto flex-col items-center justify-center gap-1.5 rounded-lg border border-border bg-card p-2.5 text-center font-normal transition-colors hover:border-input hover:bg-secondary/40 hover:backdrop-blur-none"
            >
              <span className="flex size-9 items-center justify-center rounded-md bg-secondary/60 text-primary">
                <FavoriteIcon size="md" aria-hidden />
              </span>
              <span className="w-full truncate text-xs font-medium text-foreground">收藏</span>
              {favoritesFolder.item_ids.length > 0 && (
                <span className="pointer-events-none absolute right-2 top-1.5 text-xs tabular-nums text-muted-foreground">
                  {favoritesFolder.item_ids.length}
                </span>
              )}
            </Button>
          )}

          {root && (
            <Button
              type="button"
              variant="ghost"
              data-press="none"
              disabled={busy}
              aria-label="我的文件夹"
              onClick={() => void select({ id: '', name: '我的文件夹', item_ids: [], parent_id: null })}
              className="group flex aspect-[16/10] h-auto flex-col items-center justify-center gap-1 rounded-lg border border-border bg-card p-2 text-center font-normal transition-colors hover:border-input hover:bg-secondary/40 hover:backdrop-blur-none [&_svg]:size-auto"
            >
              <FolderCardGraphic hasItems={visibleFolders.length > 0} />
              <span className="w-full truncate text-xs font-medium text-foreground">我的文件夹</span>
            </Button>
          )}

          {visibleFolders.map(folder => {
            const parent = folder.parent_id ? folderById.get(folder.parent_id) : undefined;
            const cover = folderCoverUrl(folder);
            return (
              <Button
                key={folder.id}
                type="button"
                variant="ghost"
                data-press="none"
                disabled={busy}
                aria-label={folder.name}
                onClick={() => void select(folder)}
                className={cn(
                  'group relative flex aspect-[16/10] h-auto flex-col items-center justify-center gap-1 rounded-lg border border-border bg-card p-2 text-center font-normal transition-colors hover:border-input hover:bg-secondary/40 hover:backdrop-blur-none [&_svg]:size-auto',
                )}
              >
                {folder.item_ids.length > 0 && (
                  <span className="pointer-events-none absolute right-2 top-1.5 text-xs tabular-nums text-muted-foreground">
                    {folder.item_ids.length}
                  </span>
                )}
                <FolderCardGraphic coverUrl={cover} hasItems={folder.item_ids.length > 0} />
                <span className="w-full min-w-0">
                  {parent && (
                    <span className="block truncate text-xs text-muted-foreground">{parent.name} /</span>
                  )}
                  <span className="block truncate text-xs font-medium text-foreground">{folder.name}</span>
                </span>
              </Button>
            );
          })}

          {!creating && (
            <Button
              type="button"
              variant="ghost"
              data-press="none"
              disabled={busy}
              aria-label="新建文件夹"
              onClick={() => setCreating(true)}
              className="group flex aspect-[16/10] h-auto flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-border bg-transparent p-2.5 text-center font-normal text-muted-foreground transition-colors hover:border-input hover:bg-secondary/30 hover:text-foreground hover:backdrop-blur-none"
            >
              <span className="flex size-8 items-center justify-center rounded-full border border-border bg-secondary/40 transition-colors group-hover:bg-secondary">
                <AddIcon size="md" aria-hidden />
              </span>
              <span className="text-xs font-medium">新建文件夹</span>
            </Button>
          )}
        </div>
      </div>
    </motion.div>
  );
}

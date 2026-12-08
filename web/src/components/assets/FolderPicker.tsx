import { useEffect, useMemo, useState } from 'react';
import { itemThumb, listLibrary, libraryWrite, type LibraryCatalog, type LibraryFolder } from '@/api/library';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { AddIcon, FavoriteIcon } from '@/components/ui/icons';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';
import { cn } from '@/lib/utils';
import { FolderCardGraphic } from './FolderCardGraphic';

export function FolderPicker({ open, onClose, onChoose, allowed, root = false, includeFavorites = false }: {
  open: boolean; onClose: () => void; onChoose: (folder: LibraryFolder) => Promise<void>;
  allowed?: (folder: LibraryFolder) => boolean; root?: boolean; includeFavorites?: boolean;
}) {
  const [catalog, setCatalog] = useState<LibraryCatalog | null>(null);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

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

  return (
    <Dialog open={open} onOpenChange={v => { if (!v && !busy) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogTitle>选择文件夹</DialogTitle>
        {/* 留出 p-1 让卡片聚焦环完整显示，不被 overflow-y-auto 裁掉四角。 */}
        <div className="max-h-[58vh] overflow-y-auto p-1">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {favoritesFolder && (
              <Button
                type="button"
                variant="ghost"
                data-press="none"
                disabled={busy}
                aria-label="收藏"
                onClick={() => void select(favoritesFolder)}
                className="group flex h-auto flex-col items-center gap-2 rounded-lg border border-border bg-card p-3 text-center font-normal transition-colors hover:border-input hover:bg-secondary/40 hover:backdrop-blur-none"
              >
                <span className="relative flex h-14 w-16 items-center justify-center rounded-md bg-secondary/60 text-primary">
                  <FavoriteIcon size="xl" aria-hidden />
                  {favoritesFolder.item_ids.length > 0 && (
                    <span className="pointer-events-none absolute -bottom-1 -right-1 rounded-sm bg-popover px-1 text-xs tabular-nums text-muted-foreground">
                      {favoritesFolder.item_ids.length}
                    </span>
                  )}
                </span>
                <span className="w-full truncate text-xs font-medium text-foreground">收藏</span>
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
                className="group flex h-auto flex-col items-center gap-2 rounded-lg border border-border bg-card p-3 text-center font-normal transition-colors hover:border-input hover:bg-secondary/40 hover:backdrop-blur-none [&_svg]:size-auto"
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
                    'group relative flex h-auto flex-col items-center gap-2 rounded-lg border border-border bg-card p-3 text-center font-normal transition-colors hover:border-input hover:bg-secondary/40 hover:backdrop-blur-none [&_svg]:size-auto',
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
                className="group flex h-auto min-h-28 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-transparent p-3 text-center font-normal text-muted-foreground transition-colors hover:border-input hover:bg-secondary/30 hover:text-foreground hover:backdrop-blur-none"
              >
                <span className="flex size-10 items-center justify-center rounded-full border border-border bg-secondary/40 transition-colors group-hover:bg-secondary">
                  <AddIcon size="lg" aria-hidden />
                </span>
                <span className="text-xs font-medium">新建文件夹</span>
              </Button>
            )}
          </div>
        </div>

        {creating && (
          <form
            autoComplete="off"
            className="flex items-center gap-2 border-t border-border pt-3"
            onSubmit={event => { event.preventDefault(); if (name.trim()) void select(); }}
          >
            <Input
              autoFocus
              aria-label="文件夹名称"
              placeholder="输入文件夹名称…"
              value={name}
              onChange={e => setName(e.target.value)}
              maxLength={160}
              className="min-w-0 flex-1"
            />
            <Button type="button" variant="ghost" disabled={busy} onClick={() => { setCreating(false); setName(''); }}>
              取消
            </Button>
            <Button type="submit" disabled={busy || !name.trim()}>创建</Button>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

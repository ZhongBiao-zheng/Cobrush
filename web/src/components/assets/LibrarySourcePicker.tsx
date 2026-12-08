import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { canvasMediaUrl, getCanvasDocument, listCanvasProjects } from '@/api/canvas';
import type { HistoryItem } from '@/api/history';
import { type LibraryItem, type LibraryCatalog, uploadItem, libraryWrite, listLibrary, itemThumb } from '@/api/library';
import { BackIcon, CheckIcon, FolderIcon } from '@/components/ui/icons';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { SelectionHighlight } from '@/components/ui/selection-highlight';
import { errorText } from '@/lib/errorText';
import { isImeKeyEvent } from '@/lib/ime';
import { MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { cn } from '@/lib/utils';
import type { CanvasProject } from '@/schema/canvas';
import { useHistoryPages } from './useHistoryPages';

export type Source = { type: 'history'; row: HistoryItem } |
  { type: 'canvas'; project: string; version: string; title: string; url: string; kind: string; text?: string } |
  { type: 'library'; item: LibraryItem } |
  { type: 'upload'; file: File; url?: string };

export function sourceTitle(s: Source) {
  if (s.type === 'library') return s.item.title;
  return s.type === 'history' ? (s.row.title || s.row.prompt || s.row.filename) : s.type === 'upload' ? s.file.name : s.title;
}

export function sourceThumb(s: Source) {
  if (s.type === 'library') return s.item.kind === 'image' ? itemThumb(s.item.id) : undefined;
  if (s.type === 'history') return s.row.kind === 'image' ? s.row.thumbnail_url : undefined;
  if (s.type === 'upload') return s.file.type.startsWith('image/') ? s.url : undefined;
  return s.kind === 'image' ? s.url : undefined;
}

export function saveSource(owner: string, s: Source) {
  if (s.type === 'library') return libraryWrite<LibraryItem>(s.item.id + '/copy', { target: owner });
  if (s.type === 'upload') return uploadItem(owner, s.file);
  return s.type === 'history' ? libraryWrite<LibraryItem>(owner + '/history', { job_id: s.row.job_id, output_index: s.row.output_index })
    : libraryWrite<LibraryItem>(owner + '/canvas', { project_id: s.project, version_id: s.version });
}

type Tab = 'history' | 'canvas';
type SourceTab = Tab | 'library';

const SOURCE_TABS: { value: SourceTab; label: string }[] = [
  { value: 'history', label: '历史' },
  { value: 'canvas', label: '画布' },
  { value: 'library', label: '我的文件夹' },
];

function sourceKey(s: Source) {
  if (s.type === 'history') return 'history/' + s.row.job_id + '/' + s.row.output_index;
  if (s.type === 'canvas') return 'canvas/' + s.project + '/' + s.version;
  return s.type === 'library' ? s.item.id : s.url;
}

interface Selection {
  onChoose: (s: Source) => void;
  selected: Source[];
}

function SourceTile({ item, selected, onChoose }: Selection & { item: Source }) {
  const thumb = sourceThumb(item);
  const text = item.type === 'history' ? item.row.text_preview : item.type === 'library' ? item.item.text_preview :
    item.type === 'canvas' ? item.text : undefined;
  const checked = selected.some(s => sourceKey(s) === sourceKey(item));

  return (
    <Button
      type="button"
      variant="ghost"
      data-press="none"
      aria-pressed={checked}
      aria-label={sourceTitle(item)}
      className="group grid h-auto min-w-0 grid-cols-1 content-start gap-1 rounded-md border-0 p-0 text-left font-normal hover:border-transparent hover:bg-transparent hover:backdrop-blur-none"
      onClick={() => onChoose(item)}
    >
      <span
        className={cn(
          'relative grid aspect-square w-full place-items-center overflow-hidden rounded-md bg-card media-edge transition-colors',
          checked && 'ring-2 ring-primary',
        )}
      >
        {thumb ? (
          <img src={thumb} alt="" loading="lazy" className="absolute inset-0 size-full object-cover transition-transform duration-200 group-hover:scale-[1.03]" />
        ) : (
          <span className="line-clamp-3 whitespace-pre-line px-2 text-xs text-muted-foreground">{text || sourceTitle(item)}</span>
        )}
        {checked && (
          <span aria-hidden className="absolute right-1.5 top-1.5 grid size-5 place-items-center rounded-full bg-primary text-primary-foreground">
            <CheckIcon size="sm" />
          </span>
        )}
      </span>
      <span className="w-full truncate px-0.5 text-xs text-muted-foreground group-hover:text-foreground">
        {sourceTitle(item)}
      </span>
    </Button>
  );
}

/** 内联在资产面板内的素材选择器（支持从生成历史 / 画布 / 我的文件夹多选）。 */
export function LibrarySourcePicker({ open, initial, onClose, onChoose, limit }: {
  open: boolean; initial: Tab; onClose: () => void; onChoose: (items: Source[]) => void; limit?: number;
}) {
  const [selected, setSelected] = useState<Source[]>([]);
  const [source, setSource] = useState<SourceTab>(initial);
  const reduced = prefersReducedMotion();

  useEffect(() => {
    if (open) {
      setSource(initial);
      setSelected([]);
    }
  }, [open, initial]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImeKeyEvent(event)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  const choose = (s: Source) => setSelected(current => current.some(item => sourceKey(item) === sourceKey(s))
    ? current.filter(item => sourceKey(item) !== sourceKey(s))
    : [...current, s]);

  if (!open) return null;

  const overLimit = limit !== undefined && selected.length > limit;

  return (
    <motion.div
      role="region"
      aria-label="选择素材"
      initial={motionAvailable() ? { opacity: 0, x: reduced ? 0 : 14 } : false}
      animate={{ opacity: 1, x: 0 }}
      transition={{ duration: MOTION_DURATION.base, ease: MOTION_EASE.out }}
      className="absolute inset-0 z-30 flex min-h-0 flex-col bg-panel"
    >
      {/* 顶栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/60 px-2 py-1.5">
        <div className="flex items-center gap-1">
          <Button type="button" variant="ghost" size="icon" aria-label="返回" className="size-8" onClick={onClose}>
            <BackIcon />
          </Button>
          <h3 className="text-sm font-medium text-foreground">选择素材</h3>
        </div>
        {limit !== undefined && (
          <span className={cn('pr-1 text-xs tabular-nums', overLimit ? 'text-destructive' : 'text-muted-foreground')}>
            {selected.length}/{limit}
          </span>
        )}
      </div>

      {/* 单行来源胶囊切换（历史 / 画布 / 我的文件夹） */}
      <div className="shrink-0 border-b border-border/60 px-3 py-2">
        <div role="radiogroup" aria-label="素材来源" className="relative isolate flex items-center gap-0.5">
          <SelectionHighlight className="rounded-full bg-secondary ring-0" />
          {SOURCE_TABS.map(tab => {
            const active = source === tab.value;
            return (
              <Button
                key={tab.value}
                type="button"
                role="radio"
                data-press="none"
                aria-checked={active}
                variant="ghost"
                size="sm"
                onClick={() => setSource(tab.value)}
                className={cn(
                  'relative h-7 shrink-0 rounded-full border-0 px-2.5 text-xs font-medium hover:border-transparent hover:bg-transparent hover:backdrop-blur-none',
                  active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {tab.label}
              </Button>
            );
          })}
        </div>
      </div>

      {/* 内容列表 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
        {source === 'library' ? (
          <FolderSources onChoose={choose} selected={selected} />
        ) : (
          <SourceList tab={source} onChoose={choose} selected={selected} />
        )}
      </div>

      {/* 底部确认栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-panel px-3 py-2.5">
        <div className="min-w-0 text-xs">
          {overLimit ? (
            <span className="text-destructive">最多可选 {limit} 项</span>
          ) : selected.length > 0 ? (
            <Button type="button" variant="ghost" size="sm" className="h-7 px-1.5 text-xs text-muted-foreground" onClick={() => setSelected([])}>
              清空已选
            </Button>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button type="button" variant="ghost" size="sm" className="h-8 text-xs" onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            className="h-8 px-3 text-xs"
            disabled={!selected.length || overLimit}
            onClick={() => { onChoose(selected); onClose(); }}
          >
            添加 {selected.length} 项
          </Button>
        </div>
      </div>
    </motion.div>
  );
}

function FolderSources({ onChoose, selected }: Selection) {
  const [catalog, setCatalog] = useState<LibraryCatalog | null>(null);
  const [folder, setFolder] = useState<string | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    listLibrary(controller.signal).then(setCatalog).catch(e => { if (!controller.signal.aborted) setError(errorText(e)); });
    return () => controller.abort();
  }, []);

  const current = catalog?.folders.find(f => f.id === folder);
  const childFolders = catalog?.folders.filter(f => (f.parent_id || null) === folder && !f.system) ?? [];

  return (
    <div className="space-y-2.5">
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {current && (
        <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-1.5 text-xs text-muted-foreground" onClick={() => setFolder(current.parent_id)}>
          <BackIcon size="sm" />{current.name}
        </Button>
      )}
      {childFolders.length > 0 && (
        <div className="grid grid-cols-2 gap-2">
          {childFolders.map(f => (
            <Button
              key={f.id}
              type="button"
              variant="ghost"
              data-press="none"
              className="flex h-10 items-center justify-start gap-2 rounded-lg border border-border bg-card px-2.5 text-left text-xs font-medium text-foreground hover:border-input hover:bg-secondary/40 hover:backdrop-blur-none"
              onClick={() => setFolder(f.id)}
            >
              <FolderIcon size="sm" className="shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{f.name}</span>
              {f.item_ids.length > 0 && (
                <span className="shrink-0 tabular-nums text-muted-foreground">{f.item_ids.length}</span>
              )}
            </Button>
          ))}
        </div>
      )}
      {current && current.item_ids.length > 0 && (
        <div className="grid grid-cols-3 gap-2">
          {current.item_ids
            .filter(id => Boolean(catalog?.items[id]))
            .map(id => <SourceTile key={id} item={{ type: 'library', item: catalog!.items[id] }} selected={selected} onChoose={onChoose} />)}
        </div>
      )}
      {current && current.item_ids.length === 0 && childFolders.length === 0 && (
        <p className="py-8 text-center text-xs text-muted-foreground">当前文件夹还没有素材</p>
      )}
    </div>
  );
}

function SourceList({ tab, onChoose, selected }: Selection & { tab: Tab }) {
  const history = useHistoryPages('all', '');
  const [projects, setProjects] = useState<CanvasProject[]>([]);
  const [project, setProject] = useState('');
  const [versions, setVersions] = useState<Source[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    if (tab !== 'canvas') return;
    let active = true;
    listCanvasProjects(true).then(rows => { if (active) { setProjects(rows); setProject(p => p || rows[0]?.project_id || ''); } })
      .catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [tab]);

  useEffect(() => {
    if (!project || tab !== 'canvas') return;
    let active = true;
    setVersions([]); setError('');
    getCanvasDocument(project).then(doc => {
      if (!active) return;
      setVersions(doc.nodes.flatMap(node => {
        const id = 'current_version_id' in node.data && node.data.current_version_id;
        const v = id && doc.content_versions[id];
        if (!v) return [];
        return [{ type: 'canvas' as const, project, version: v.version_id, kind: v.kind, title: node.title,
          text: v.kind === 'text' ? v.text : undefined, url: canvasMediaUrl(project, v.version_id, 128) }];
      }));
    }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [project, tab]);

  const rows: Source[] = tab === 'history' ? history.items.map(row => ({ type: 'history', row })) : versions;

  return (
    <div className="space-y-2.5">
      {tab === 'canvas' && projects.length > 0 && (
        <Select value={project} onValueChange={setProject}>
          <SelectTrigger aria-label="画布项目" className="h-8 text-xs"><SelectValue /></SelectTrigger>
          <SelectContent>
            {projects.map(p => <SelectItem key={p.project_id} value={p.project_id}>{p.name}</SelectItem>)}
          </SelectContent>
        </Select>
      )}
      {(error || history.error) && <p role="alert" className="text-xs text-destructive">{error || history.error}</p>}
      <div className="grid grid-cols-3 gap-2">
        {rows.map(s => <SourceTile key={sourceKey(s)} item={s} selected={selected} onChoose={onChoose} />)}
        {!rows.length && !error && !history.error && (
          <p className="col-span-3 py-8 text-center text-xs text-muted-foreground">
            {tab === 'canvas' ? '当前画布还没有内容' : '还没有生成记录'}
          </p>
        )}
      </div>
      {tab === 'history' && history.hasMore && (
        <div className="flex justify-center pt-1">
          <Button type="button" variant="ghost" size="sm" className="h-7 text-xs" onClick={() => void history.more().catch(() => {})}>
            加载更多
          </Button>
        </div>
      )}
    </div>
  );
}

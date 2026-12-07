import { Fragment, useState } from 'react';
import { canvasThumbnailWidth } from '@/api/canvas';
import { historyKey, type HistoryItem } from '@/api/history';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { RevealImage } from '@/components/ui/reveal-image';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import {
  AddImageIcon, AudioIcon, DeleteIcon, DownloadIcon, FavoriteIcon, FolderIcon,
  ImageIcon, MoreIcon, PlayIcon, TextIcon, VideoIcon,
} from '@/components/ui/icons';
import { useWaveform } from '@/components/canvas/CanvasAudioPlayer';
import { prefersReducedMotion } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { mediaRatio } from './AssetMasonry';

export const historyActions = [
  { key: 'reference', label: '用作参考', Icon: AddImageIcon },
  { key: 'folder', label: '加入文件夹', Icon: FolderIcon },
  { key: 'favorite', label: '收藏', Icon: FavoriteIcon },
  { key: 'download', label: '下载', Icon: DownloadIcon },
  { key: 'delete', label: '删除', Icon: DeleteIcon },
] as const;
export type HistoryAction = typeof historyActions[number]['key'];

export function historyRatio(item: HistoryItem) {
  return item.kind === 'text' || item.kind === 'audio' ? 1.5 : mediaRatio(item);
}

function KindBadge({ kind }: { kind: HistoryItem['kind'] }) {
  const Icon = kind === 'video' ? VideoIcon : kind === 'audio' ? AudioIcon : kind === 'text' ? TextIcon : ImageIcon;
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none grid size-6 place-items-center rounded-sm bg-scrim text-white"
    >
      <Icon size="sm" />
    </span>
  );
}

function Waveform({ url }: { url: string }) {
  const wave = useWaveform(url);
  return (
    <span aria-hidden className="flex h-10 w-full items-center justify-center gap-0.5 px-3">
      {Array.from({ length: 28 }, (_, i) => {
        const peak = wave?.peaks[Math.floor(i * wave.peaks.length / 28)] ?? 0;
        return <span key={i} className="min-h-px w-1 rounded-full bg-muted-foreground" style={{ height: `${Math.max(12, peak * 100)}%` }} />;
      })}
    </span>
  );
}

function formatDuration(seconds: number) {
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}

export interface HistoryCardProps {
  extraMenu?: React.ReactNode;
  canvasMenu?: React.ReactNode;
  showTitle?: boolean;
  item: HistoryItem;
  selecting: boolean;
  checked: boolean;
  removing: boolean;
  arrived?: boolean;
  highlighted?: boolean;
  busy: boolean;
  onToggle: (range: boolean) => void;
  onPreview: (sourceRect: DOMRect) => void;
  onAction: (action: HistoryAction) => void;
}

/** arrived：任务刚出结果、出现在顶部的新卡片，挂载时淡入。highlighted：撤销删除后回到原位的卡片，描边约 1.5 秒。 */
export function HistoryCard({
  item, selecting, checked, removing, arrived = false, highlighted = false, busy,
  onToggle, onPreview, onAction, canvasMenu, extraMenu, showTitle,
}: HistoryCardProps) {
  const [menu, setMenu] = useState(false);
  const [duration, setDuration] = useState(item.duration);
  const reduced = prefersReducedMotion();

  return (
    <div
      data-history-key={historyKey(item)}
      className={cn(
        'grid transition-[grid-template-rows,opacity] duration-300 ease-in-out',
        arrived && 'content-swap-in',
        removing ? 'opacity-0' : 'opacity-100',
        removing && !reduced ? 'grid-rows-[0fr]' : 'grid-rows-[1fr]',
      )}
    >
      <div className="min-h-0 overflow-hidden">
        <div
          className={cn(
            'group relative isolate overflow-hidden rounded-lg bg-card media-edge outline -outline-offset-2 transition-[outline-color]',
            checked || highlighted ? 'outline-primary' : 'outline-transparent',
          )}
          onContextMenu={e => { e.preventDefault(); if (!selecting) setMenu(true); }}
          style={{ aspectRatio: historyRatio(item) }}
        >
          <Button
            variant="ghost"
            data-press="none"
            aria-label={item.prompt || item.filename}
            className="grid size-full place-items-center overflow-hidden whitespace-normal rounded-lg border-0 p-0 text-left font-normal hover:bg-transparent hover:backdrop-blur-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
            onClick={event => selecting || event.shiftKey ? onToggle(event.shiftKey) : onPreview(event.currentTarget.getBoundingClientRect())}
          >
            {item.kind === 'image' && (
              <RevealImage
                alt=""
                loading="lazy"
                src={`${item.thumbnail_url}&width=${canvasThumbnailWidth(260)}`}
                className="size-full object-cover transition-transform duration-200 ease-out group-hover:scale-[1.02]"
              />
            )}
            {item.kind === 'video' && (
              <>
                <video
                  src={item.thumbnail_url}
                  muted
                  playsInline
                  preload="metadata"
                  className="size-full object-cover transition-transform duration-200 ease-out group-hover:scale-[1.02]"
                  onLoadedMetadata={event => {
                    if (Number.isFinite(event.currentTarget.duration)) setDuration(event.currentTarget.duration);
                  }}
                />
                <span className="absolute grid size-7 place-items-center rounded-full bg-scrim text-white">
                  <PlayIcon className="fill-current" />
                </span>
              </>
            )}
            {item.kind === 'text' && (
              <span className="mx-3 mt-8 line-clamp-3 self-start justify-self-start whitespace-pre-line break-words text-sm text-foreground">
                {item.text_preview}
              </span>
            )}
            {item.kind === 'audio' && <Waveform url={item.url} />}
            {(item.kind === 'audio' || item.kind === 'video') && duration != null && (
              <span className="absolute bottom-2 right-2 rounded-sm bg-scrim px-1.5 py-0.5 text-xs tabular-nums text-white">
                {formatDuration(duration)}
              </span>
            )}
          </Button>

          {/* 静态右上角极简媒体类型图标（对照参考图 1），悬停弹出更多菜单时自动淡出让位 */}
          {!selecting && (
            <div className={cn(
              'pointer-events-none absolute right-2 top-2 transition-opacity duration-150',
              menu ? 'opacity-0' : 'opacity-100 group-hover:opacity-0 group-focus-within:opacity-0',
            )}>
              <KindBadge kind={item.kind} />
            </div>
          )}

          {showTitle && (
            <span className="pointer-events-none absolute inset-x-0 bottom-0 truncate bg-scrim px-2.5 py-1.5 text-xs text-white opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
              {item.filename}
            </span>
          )}

          <div
            className={cn(
              'pointer-events-none absolute inset-x-2 top-2 flex items-start justify-between transition-opacity duration-150',
              !selecting && !menu && 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100',
            )}
          >
            <Checkbox
              aria-label={`选择 ${item.filename}`}
              checked={checked}
              disabled={busy}
              className="pointer-events-auto size-5 border-muted-foreground bg-popover history-checkbox"
              onClick={event => onToggle(event.shiftKey)}
            />
            {!selecting && (
              <DropdownMenu open={menu} onOpenChange={setMenu}>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label="更多操作"
                    className="pointer-events-auto size-6 rounded-full border-0 bg-scrim text-white hover:bg-scrim-strong hover:text-white"
                  >
                    <MoreIcon size="sm" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {canvasMenu}
                  {historyActions.map(({ key, label, Icon }) => (
                    <Fragment key={key}>
                      {key === 'folder' && extraMenu}
                      {key === 'delete' && <DropdownMenuSeparator />}
                      <DropdownMenuItem destructive={key === 'delete'} disabled={busy} onSelect={() => onAction(key)}>
                        <Icon />{label}
                      </DropdownMenuItem>
                    </Fragment>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 列表模式下的精简横向条目（点击顶部列表/网格切换后展示）。 */
export function HistoryListRow({
  item, selecting, checked, removing, busy, onToggle, onPreview, onAction, canvasMenu, extraMenu,
}: HistoryCardProps) {
  const [menu, setMenu] = useState(false);
  const reduced = prefersReducedMotion();
  const title = item.prompt?.trim() || item.filename;
  const kindText = item.kind === 'video' ? '视频' : item.kind === 'audio' ? '音频' : item.kind === 'text' ? '文本' : '图片';

  return (
    <div
      data-history-key={historyKey(item)}
      className={cn(
        'grid transition-[grid-template-rows,opacity] duration-300 ease-in-out',
        removing ? 'opacity-0' : 'opacity-100',
        removing && !reduced ? 'grid-rows-[0fr]' : 'grid-rows-[1fr]',
      )}
    >
      <div className="min-h-0 overflow-hidden">
        <div
          className={cn(
            'group flex items-center gap-2.5 rounded-lg border border-transparent px-2 py-1.5 transition-colors hover:bg-secondary/60',
            checked && 'border-primary/50 bg-secondary/70',
          )}
          onContextMenu={e => { e.preventDefault(); if (!selecting) setMenu(true); }}
        >
          {selecting && (
            <Checkbox
              aria-label={`选择 ${item.filename}`}
              checked={checked}
              disabled={busy}
              className="size-4 shrink-0"
              onClick={event => onToggle(event.shiftKey)}
            />
          )}
          <Button
            variant="ghost"
            data-press="none"
            aria-label={title}
            className="flex h-auto min-w-0 flex-1 items-center justify-start gap-2.5 p-0 text-left font-normal hover:bg-transparent"
            onClick={event => selecting || event.shiftKey ? onToggle(event.shiftKey) : onPreview(event.currentTarget.getBoundingClientRect())}
          >
            <span className="relative grid size-11 shrink-0 place-items-center overflow-hidden rounded-md bg-card media-edge">
              {item.kind === 'image' && (
                <RevealImage alt="" loading="lazy" src={`${item.thumbnail_url}&width=${canvasThumbnailWidth(96)}`} className="size-full object-cover" />
              )}
              {item.kind === 'video' && (
                <video src={item.thumbnail_url} muted playsInline preload="metadata" className="size-full object-cover" />
              )}
              {item.kind === 'audio' && <AudioIcon size="md" className="text-muted-foreground" />}
              {item.kind === 'text' && <TextIcon size="md" className="text-muted-foreground" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm text-foreground">{title}</span>
              <span className="mt-0.5 block text-xs text-muted-foreground tabular-nums">
                {kindText}
                {item.duration != null ? ` · ${formatDuration(item.duration)}` : ''}
              </span>
            </span>
          </Button>
          {!selecting && (
            <DropdownMenu open={menu} onOpenChange={setMenu}>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="更多操作" className="size-7 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                  <MoreIcon size="sm" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {canvasMenu}
                {historyActions.map(({ key, label, Icon }) => (
                  <Fragment key={key}>
                    {key === 'folder' && extraMenu}
                    {key === 'delete' && <DropdownMenuSeparator />}
                    <DropdownMenuItem destructive={key === 'delete'} disabled={busy} onSelect={() => onAction(key)}>
                      <Icon />{label}
                    </DropdownMenuItem>
                  </Fragment>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>
    </div>
  );
}

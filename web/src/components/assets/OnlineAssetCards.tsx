import { useState } from 'react';
import {
  formatOnlineBytes,
  formatVoiceGender,
  formatVoiceType,
  type OnlineAssetItem,
  type OnlinePoseGroup,
  type OnlineSourceInfo,
} from '@/api/onlineLibrary';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import {
  AddImageIcon,
  AudioIcon,
  BookmarkIcon,
  CanvasIcon,
  CheckIcon,
  DownloadIcon,
  ExternalLinkIcon,
  LoadingIcon,
  PauseIcon,
  PlayIcon,
} from '@/components/ui/icons';
import { RevealImage } from '@/components/ui/reveal-image';
import { Hint } from '@/components/ui/tooltip';
import { useRetained } from '@/components/ui/retained';
import { cn } from '@/lib/utils';

const ANGLE_SHORT: Record<string, string> = {
  正面: '正',
  斜侧: '斜',
  侧面: '侧',
  俯视: '俯',
  仰视: '仰',
};

const WAVE_BARS = [32, 58, 44, 78, 92, 64, 48, 84, 70, 38, 60, 88, 72, 46, 82, 54, 68, 90, 42, 56, 74, 40, 62, 48];

export interface OnlineCardActions {
  selectedIds: Set<string>;
  downloadingIds: Set<string>;
  busy: boolean;
  hasCanvas: boolean;
  onToggle: (item: OnlineAssetItem) => void;
  onDownload: (items: OnlineAssetItem[]) => void;
  onSave: (items: OnlineAssetItem[]) => void;
  onSend: (items: OnlineAssetItem[]) => void;
  onPreview: (item: OnlineAssetItem, group?: OnlinePoseGroup) => void;
}

export function OnlineImageCard({
  item,
  actions,
}: {
  item: OnlineAssetItem;
  actions: OnlineCardActions;
}) {
  const checked = actions.selectedIds.has(item.id);
  const downloading = actions.downloadingIds.has(item.id);
  const sendLabel = actions.hasCanvas ? '发送到画布' : '用作参考';
  const SendIcon = actions.hasCanvas ? CanvasIcon : AddImageIcon;

  return (
    <div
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
          onClick={() => actions.onPreview(item)}
          className="h-full w-full rounded-t-lg border-0 p-0 hover:border-transparent hover:bg-transparent hover:backdrop-blur-none"
        >
          {item.thumb_url && (
            <RevealImage
              alt={item.title}
              loading="lazy"
              src={item.thumb_url}
              className="size-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
            />
          )}
        </Button>

        {item.downloaded && (
          <span className="pointer-events-none absolute right-2 top-2 inline-flex items-center gap-1 rounded-full bg-scrim px-2 py-0.5 text-xs text-white">
            <CheckIcon size="sm" />
            已缓存
          </span>
        )}
      </div>

      <div className="flex flex-col gap-2 p-3">
        <div className="min-w-0 space-y-0.5">
          <p className="truncate text-xs text-muted-foreground">{item.subtitle || item.subcategory}</p>
          <p className="truncate text-sm font-medium text-foreground">{item.title}</p>
        </div>

        <div className="flex items-center gap-1 border-t border-border pt-2">
          <div className="flex items-center gap-1.5 pl-1">
            <Checkbox
              id={`select-${item.id}`}
              aria-label={`选择 ${item.title}`}
              checked={checked}
              onCheckedChange={() => actions.onToggle(item)}
            />
            <Label htmlFor={`select-${item.id}`} className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
              选择
            </Label>
          </div>

          <div className="ml-auto flex items-center gap-0.5">
            <Hint label={item.downloaded ? '已下载到本地缓存' : '下载到本地缓存'}>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`下载 ${item.title}`}
                disabled={downloading || actions.busy}
                className={cn('size-7', item.downloaded && 'text-primary')}
                onClick={() => actions.onDownload([item])}
              >
                {downloading ? (
                  <LoadingIcon size="sm" className="animate-spin" />
                ) : item.downloaded ? (
                  <CheckIcon size="sm" />
                ) : (
                  <DownloadIcon size="sm" />
                )}
              </Button>
            </Hint>

            <Hint label="收藏到我的资产库">
              <Button
                variant="ghost"
                size="icon"
                aria-label={`收藏 ${item.title}`}
                disabled={actions.busy}
                className="size-7"
                onClick={() => actions.onSave([item])}
              >
                <BookmarkIcon size="sm" />
              </Button>
            </Hint>

            <Hint label={sendLabel}>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`${sendLabel} ${item.title}`}
                disabled={actions.busy}
                className="size-7"
                onClick={() => actions.onSend([item])}
              >
                <SendIcon size="sm" />
              </Button>
            </Hint>
          </div>
        </div>
      </div>
    </div>
  );
}

export function OnlinePoseGroupCard({
  group,
  actions,
}: {
  group: OnlinePoseGroup;
  actions: OnlineCardActions;
}) {
  const [activeId, setActiveId] = useState(group.cover_item.id);
  const current = group.variants.find(v => v.id === activeId) ?? group.cover_item;
  const checkedCount = group.variants.filter(v => actions.selectedIds.has(v.id)).length;
  const allChecked = checkedCount === group.variants.length && group.variants.length > 0;
  const downloading = actions.downloadingIds.has(current.id);
  const sendLabel = actions.hasCanvas ? '发送到画布' : '用作参考';
  const SendIcon = actions.hasCanvas ? CanvasIcon : AddImageIcon;

  return (
    <div
      className={cn(
        'group flex flex-col overflow-hidden rounded-lg border bg-panel transition-colors',
        checkedCount > 0 ? 'border-primary' : 'border-border hover:border-input',
      )}
    >
      <div className="relative aspect-[3/4] w-full overflow-hidden bg-secondary media-edge">
        <Button
          variant="ghost"
          data-press="none"
          aria-label={`预览姿势组 ${group.title}`}
          onClick={() => actions.onPreview(current, group)}
          className="h-full w-full rounded-t-lg border-0 p-0 hover:border-transparent hover:bg-transparent hover:backdrop-blur-none"
        >
          {current.thumb_url && (
            <RevealImage
              alt={current.title}
              loading="lazy"
              src={current.thumb_url}
              className="size-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
            />
          )}
        </Button>

        <span className="pointer-events-none absolute right-2 top-2 rounded-full bg-scrim px-2 py-0.5 text-xs text-white tabular-nums">
          {group.variants.length} 角度
        </span>
      </div>

      <div className="flex flex-col gap-2 p-3">
        <div className="min-w-0 space-y-0.5">
          <p className="truncate text-xs text-muted-foreground">
            {group.pose_system} · {group.subcategory}
          </p>
          <p className="truncate text-sm font-medium text-foreground">{group.title}</p>
        </div>

        {/* 角度切换条 */}
        <div className="flex flex-wrap gap-1">
          {group.variants.map(variant => {
            const angle = variant.pose_angle || '其他';
            const isCurrent = variant.id === current.id;
            const isSelected = actions.selectedIds.has(variant.id);
            return (
              <Button
                key={variant.id}
                variant={isCurrent ? 'secondary' : 'ghost'}
                size="sm"
                onClick={() => setActiveId(variant.id)}
                className={cn(
                  'h-6 px-2 text-xs',
                  isSelected && 'ring-1 ring-inset ring-primary',
                )}
              >
                {ANGLE_SHORT[angle] ?? angle}
              </Button>
            );
          })}
        </div>

        <div className="flex items-center gap-1 border-t border-border pt-2">
          <div className="flex items-center gap-1.5 pl-1">
            <Checkbox
              id={`select-group-${group.group_id}`}
              aria-label={`选择 ${current.title}`}
              checked={actions.selectedIds.has(current.id)}
              onCheckedChange={() => actions.onToggle(current)}
            />
            <Label htmlFor={`select-group-${group.group_id}`} className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
              {checkedCount > 0 ? `已选 ${checkedCount}` : '选当前'}
            </Label>
          </div>

          {group.variants.length > 1 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                const target = allChecked ? group.variants : group.variants.filter(v => !actions.selectedIds.has(v.id));
                target.forEach(v => actions.onToggle(v));
              }}
              className="h-7 px-1.5 text-xs text-muted-foreground hover:text-foreground"
            >
              {allChecked ? '取消整组' : '全选组'}
            </Button>
          )}

          <div className="ml-auto flex items-center gap-0.5">
            <Hint label="下载当前角度">
              <Button
                variant="ghost"
                size="icon"
                aria-label={`下载 ${current.title}`}
                disabled={downloading || actions.busy}
                className={cn('size-7', current.downloaded && 'text-primary')}
                onClick={() => actions.onDownload([current])}
              >
                {downloading ? (
                  <LoadingIcon size="sm" className="animate-spin" />
                ) : current.downloaded ? (
                  <CheckIcon size="sm" />
                ) : (
                  <DownloadIcon size="sm" />
                )}
              </Button>
            </Hint>
            <Hint label="收藏当前角度到我的资产库">
              <Button
                variant="ghost"
                size="icon"
                aria-label={`收藏 ${current.title}`}
                disabled={actions.busy}
                className="size-7"
                onClick={() => actions.onSave([current])}
              >
                <BookmarkIcon size="sm" />
              </Button>
            </Hint>
            <Hint label={sendLabel}>
              <Button
                variant="ghost"
                size="icon"
                aria-label={`${sendLabel} ${current.title}`}
                disabled={actions.busy}
                className="size-7"
                onClick={() => actions.onSend([current])}
              >
                <SendIcon size="sm" />
              </Button>
            </Hint>
          </div>
        </div>
      </div>
    </div>
  );
}

export function OnlineVoiceCard({
  item,
  playing,
  loading,
  progress,
  onPlayToggle,
  actions,
}: {
  item: OnlineAssetItem;
  playing: boolean;
  loading: boolean;
  progress: number;
  onPlayToggle: (item: OnlineAssetItem) => void;
  actions: OnlineCardActions;
}) {
  const checked = actions.selectedIds.has(item.id);
  const downloading = actions.downloadingIds.has(item.id);
  const sendLabel = actions.hasCanvas ? '发送到画布' : '用作参考';
  const SendIcon = actions.hasCanvas ? CanvasIcon : AddImageIcon;
  const durationLabel =
    item.duration_seconds != null ? `${item.duration_seconds.toFixed(1)}s` : '';

  return (
    <div
      className={cn(
        'flex flex-col gap-3 rounded-lg border bg-panel p-3.5 transition-colors',
        checked ? 'border-primary' : 'border-border hover:border-input',
      )}
    >
      <div className="flex items-start gap-2.5">
        <span className="grid size-9 shrink-0 place-items-center rounded-md bg-secondary text-muted-foreground">
          <AudioIcon />
        </span>
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="truncate text-sm font-medium text-foreground">{item.title}</p>
          <p className="truncate text-xs text-muted-foreground tabular-nums">
            {[
              item.language_label || item.language,
              formatVoiceGender(item.gender),
              formatVoiceType(item.voice_type),
              durationLabel,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </div>
        {item.downloaded && (
          <Badge variant="outline" className="shrink-0 text-xs">
            已缓存
          </Badge>
        )}
      </div>

      {/* 试听波形条 */}
      <div className="flex items-center gap-2.5 rounded-md bg-secondary px-2.5 py-2">
        <Button
          variant={playing ? 'default' : 'outline'}
          size="icon"
          aria-label={playing ? `暂停试听 ${item.title}` : `试听 ${item.title}`}
          disabled={loading}
          className="size-7 shrink-0 rounded-full"
          onClick={() => onPlayToggle(item)}
        >
          {loading ? (
            <LoadingIcon size="sm" className="animate-spin" />
          ) : playing ? (
            <PauseIcon size="sm" />
          ) : (
            <PlayIcon size="sm" />
          )}
        </Button>

        <div aria-hidden className="flex h-7 flex-1 items-center gap-0.5">
          {WAVE_BARS.map((height, idx) => {
            const filled = playing && idx / WAVE_BARS.length <= progress;
            return (
              <span
                key={idx}
                className={cn(
                  'flex-1 rounded-full transition-colors duration-150',
                  filled ? 'bg-primary' : 'bg-muted-foreground/40',
                )}
                style={{ height: `${height}%` }}
              />
            );
          })}
        </div>

        <span className="shrink-0 text-xs text-muted-foreground">
          {loading ? '加载中…' : playing ? '播放中' : '试听'}
        </span>
      </div>

      <div className="flex items-center gap-1 border-t border-border pt-2">
        <div className="flex items-center gap-1.5 pl-1">
          <Checkbox
            id={`select-voice-${item.id}`}
            aria-label={`选择 ${item.title}`}
            checked={checked}
            onCheckedChange={() => actions.onToggle(item)}
          />
          <Label htmlFor={`select-voice-${item.id}`} className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
            选择
          </Label>
        </div>

        <div className="ml-auto flex items-center gap-0.5">
          <Hint label={item.downloaded ? '已下载到本地缓存' : '下载到本地缓存'}>
            <Button
              variant="ghost"
              size="icon"
              aria-label={`下载 ${item.title}`}
              disabled={downloading || actions.busy}
              className={cn('size-7', item.downloaded && 'text-primary')}
              onClick={() => actions.onDownload([item])}
            >
              {downloading ? (
                <LoadingIcon size="sm" className="animate-spin" />
              ) : item.downloaded ? (
                <CheckIcon size="sm" />
              ) : (
                <DownloadIcon size="sm" />
              )}
            </Button>
          </Hint>

          <Hint label="收藏到我的资产库">
            <Button
              variant="ghost"
              size="icon"
              aria-label={`收藏 ${item.title}`}
              disabled={actions.busy}
              className="size-7"
              onClick={() => actions.onSave([item])}
            >
              <BookmarkIcon size="sm" />
            </Button>
          </Hint>

          <Hint label={sendLabel}>
            <Button
              variant="ghost"
              size="icon"
              aria-label={`${sendLabel} ${item.title}`}
              disabled={actions.busy}
              className="size-7"
              onClick={() => actions.onSend([item])}
            >
              <SendIcon size="sm" />
            </Button>
          </Hint>
        </div>
      </div>
    </div>
  );
}

export function OnlinePreviewDialog({
  target,
  onClose,
  onSwitchItem,
  actions,
}: {
  target: { item: OnlineAssetItem; group?: OnlinePoseGroup } | null;
  onClose: () => void;
  onSwitchItem: (item: OnlineAssetItem) => void;
  actions: OnlineCardActions;
}) {
  const shown = useRetained(target);
  const item = shown?.item;
  const group = shown?.group;
  const sendLabel = actions.hasCanvas ? '发送到画布' : '用作参考';
  const SendIcon = actions.hasCanvas ? CanvasIcon : AddImageIcon;

  return (
    <Dialog open={Boolean(target)} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogContent className="max-w-3xl">
        <DialogTitle className="truncate pr-8">{item?.title ?? '素材预览'}</DialogTitle>
        {item && (
          <div className="space-y-4">
            <div className="flex max-h-[58vh] items-center justify-center overflow-hidden rounded-lg border border-border bg-secondary">
              <img
                alt={item.title}
                src={item.content_url}
                className="max-h-[58vh] w-auto object-contain"
              />
            </div>

            {group && group.variants.length > 1 && (
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">多角度切换</span>
                {group.variants.map(variant => (
                  <Button
                    key={variant.id}
                    variant={variant.id === item.id ? 'default' : 'outline'}
                    size="sm"
                    onClick={() => onSwitchItem(variant)}
                  >
                    {variant.pose_angle || '其他'}
                  </Button>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {item.tags.slice(0, 8).map(tag => (
                  <Badge key={tag} variant="secondary" className="text-xs">
                    {tag}
                  </Badge>
                ))}
                {(item.cached_bytes || item.bytes) && (
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {formatOnlineBytes(item.cached_bytes ?? item.bytes)}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={actions.busy}
                  onClick={() => actions.onDownload([item])}
                >
                  <DownloadIcon />
                  {item.downloaded ? '已缓存' : '下载缓存'}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={actions.busy}
                  onClick={() => actions.onSave([item])}
                >
                  <BookmarkIcon />
                  收藏到资产库
                </Button>
                <Button
                  size="sm"
                  disabled={actions.busy}
                  onClick={() => {
                    actions.onSend([item]);
                    onClose();
                  }}
                >
                  <SendIcon />
                  {sendLabel}
                </Button>
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function OnlineSourcesDialog({
  open,
  onClose,
  sources,
}: {
  open: boolean;
  onClose: () => void;
  sources: OnlineSourceInfo[];
}) {
  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
      <DialogContent className="max-w-lg">
        <DialogTitle>在线素材来源与协议</DialogTitle>
        <div className="space-y-3">
          <p className="text-xs text-muted-foreground">
            以下开源素材由 Cobrush 在使用时按需拉取至本地缓存，不随安装包分发。使用前请遵守各自开源与版权协议。
          </p>
          {sources.map(source => (
            <div key={source.id} className="space-y-1.5 rounded-lg border border-border bg-panel p-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-foreground">{source.name}</span>
                <span className="text-xs text-muted-foreground tabular-nums">{source.count} 项</span>
              </div>
              <p className="text-xs text-muted-foreground">{source.license}</p>
              <a
                href={source.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
              >
                <span>{source.url}</span>
                <ExternalLinkIcon size="sm" />
              </a>
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}

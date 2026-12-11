import { useState, type DragEvent, type WheelEvent } from 'react';
import {
  DownloadIcon, DragHandleIcon, EditIcon, HideIcon, LockIcon, MoreIcon, ShowIcon, UnlockIcon,
} from '@/components/ui/icons';
import { canvasDownloadUrl, canvasMediaUrl, downloadCanvasLayers } from '@/api/canvas';
import { Button } from '@/components/ui/button';
import { Toggle } from '@/components/ui/toggle';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import type { CanvasLayerStackNode } from '@/schema/canvas';
import { cn } from '@/lib/utils';
import {
  hasLayerPixelTransform,
  hasLayerTransform,
  moveLayerStackPart,
  orderedLayerStackParts,
  resetLayerStackPartTransform,
  updateLayerStackPart,
} from './canvasLayerOrder';
import type { CanvasNodeContextValue } from './CanvasEditorViews';
import { SwapIcon } from '@/components/ui/swap-icon';
import { Hint } from '@/components/ui/tooltip';

/**
 * 智能滚轮透传：
 * - 双指捏合缩放（ctrlKey）或横向平移分量大于纵向时，始终放行给 React Flow；
 * - 列表未纵向溢出，或已滚到顶/底边界时，放行给 React Flow，避免悬停右侧面板卡死画布移动；
 * - 仅在列表本身确实处于纵向可滚动区间内时阻止冒泡。
 */
function handleSmartWheel(event: WheelEvent<HTMLDivElement>) {
  if (event.ctrlKey || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
  const el = event.currentTarget;
  if (el.scrollHeight <= el.clientHeight + 1) return;
  const scrollingUp = event.deltaY < 0;
  const atTop = el.scrollTop <= 0;
  const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
  if ((scrollingUp && atTop) || (!scrollingUp && atBottom)) return;
  event.stopPropagation();
}

export function CanvasLayerStackList({ node, context, disabled, onVisibility, onHover, onOpenEditor }: {
  node: CanvasLayerStackNode;
  context: CanvasNodeContextValue;
  disabled: boolean;
  onVisibility: (layerId: string | null, visible: boolean) => void;
  onHover: (layerId: string | null) => void;
  onOpenEditor?: () => void;
}) {
  const [dragged, setDragged] = useState<string | null>(null);
  const [target, setTarget] = useState<{ key: string; after: boolean } | null>(null);
  const parts = orderedLayerStackParts(node).reverse();
  const visibleCount = parts.filter(part => part.visible).length;

  function resetDrag() { setDragged(null); setTarget(null); }

  function move(sourceKey: string, targetKey: string, after: boolean) {
    if (disabled || moveLayerStackPart(node, sourceKey, targetKey, after) === node) return;
    context.recordHistory();
    context.updateNode(node.id, current => current.type === 'layer_stack'
      ? moveLayerStackPart(current, sourceKey, targetKey, after) : current);
  }

  function toggleLock(partKey: string, locked: boolean) {
    if (disabled) return;
    context.recordHistory();
    context.updateNode(node.id, current => current.type === 'layer_stack'
      ? updateLayerStackPart(current, partKey, { locked }) : current);
  }

  function resetTransform(partKey: string) {
    if (disabled) return;
    context.recordHistory();
    context.updateNode(node.id, current => current.type === 'layer_stack'
      ? resetLayerStackPartTransform(current, partKey) : current);
  }

  function hit(event: DragEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return event.clientY >= rect.top + rect.height / 2;
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-card/50">
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-border/80 px-2.5">
        <span className="truncate text-xs tabular-nums text-muted-foreground">
          图层 · {visibleCount}/{parts.length}
        </span>
        {onOpenEditor && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onPointerDown={event => event.stopPropagation()}
            onClick={event => {
              event.stopPropagation();
              onOpenEditor();
            }}
            className="nodrag h-6 gap-1 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground"
          >
            <EditIcon size="sm" aria-hidden="true" />
            <span>编辑</span>
          </Button>
        )}
      </div>

      {/* 不挂 nowheel：通过 onWheel 智能判断边界，确保悬停在右侧列表时双指移动/缩放画布始终顺畅。 */}
      <div
        role="list"
        aria-label="图层列表"
        className="nodrag nopan thin-scrollbar min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5"
        onWheel={handleSmartWheel}
        onPointerDown={event => event.stopPropagation()}
        onDragOver={event => {
          event.preventDefault(); event.stopPropagation();
          if (!dragged || disabled) return;
          const rect = event.currentTarget.getBoundingClientRect();
          const edge = Math.min(32, rect.height / 4);
          if (event.clientY < rect.top + edge) event.currentTarget.scrollTop -= 16;
          else if (event.clientY > rect.bottom - edge) event.currentTarget.scrollTop += 16;
        }}
        onDragLeave={event => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setTarget(null);
        }}
        onDrop={event => { event.preventDefault(); event.stopPropagation(); resetDrag(); }}
      >
        {parts.map((part, index) => {
          const transformed = hasLayerTransform(part);
          const pixelTransformed = hasLayerPixelTransform(part);
          return (
            <Hint key={part.key} label={part.layer?.description || part.name}>
              <div
                role="listitem"
                data-layer-row={part.key}
                aria-label={part.name}
                draggable={!disabled}
                className={cn(
                  'group relative flex items-center gap-1 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-secondary/70 focus-within:bg-secondary/70',
                  !disabled && 'cursor-grab',
                  dragged === part.key && 'opacity-50',
                  !part.visible && 'opacity-55',
                )}
                onMouseEnter={() => onHover(part.layer?.id ?? null)}
                onMouseLeave={() => onHover(null)}
                onFocus={() => onHover(part.layer?.id ?? null)}
                onBlur={() => onHover(null)}
                onDragStart={event => {
                  event.stopPropagation();
                  if (disabled || (event.target as HTMLElement).closest('button,a')) { event.preventDefault(); return; }
                  event.dataTransfer.setData('application/x-atelier-layer', part.key);
                  event.dataTransfer.effectAllowed = 'move';
                  setDragged(part.key);
                }}
                onDragEnd={resetDrag}
                onDragOver={event => {
                  if (!dragged || disabled) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setTarget({ key: part.key, after: hit(event) });
                }}
                onDrop={event => {
                  event.preventDefault(); event.stopPropagation();
                  if (dragged) move(dragged, part.key, hit(event));
                  resetDrag();
                }}
              >
                {target?.key === part.key && dragged !== part.key && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      'pointer-events-none absolute inset-x-2 border-t-2 border-primary',
                      target.after ? 'bottom-0' : 'top-0',
                    )}
                  />
                )}
                <DragHandleIcon size="sm" aria-hidden="true" className="shrink-0 text-subtle-foreground" />
                <div className="media-checker relative size-8 shrink-0 overflow-hidden rounded-md border border-border/70">
                  <img
                    src={context.mediaUrl ? context.mediaUrl(part.versionId, 128) : canvasMediaUrl(context.projectId, part.versionId, 128)}
                    alt=""
                    draggable={false}
                    decoding="async"
                    className="size-full object-contain"
                  />
                  {transformed && (
                    <span
                      aria-hidden="true"
                      className="absolute bottom-0.5 right-0.5 size-1.5 rounded-full bg-primary"
                    />
                  )}
                </div>
                <span className="min-w-0 flex-1 truncate pl-0.5 text-xs font-medium text-foreground">
                  {part.name}
                </span>
                <div className="flex shrink-0 items-center">
                  {pixelTransformed ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label={`下载${part.name}`}
                      disabled={disabled}
                      onClick={event => {
                        event.stopPropagation();
                        const run = () => downloadCanvasLayers(context.projectId, node.id, 'png', [part.key]);
                        void (context.savePendingEdits ? context.savePendingEdits().then(run) : run())
                          .catch(error => context.reportError?.((error as Error).message));
                      }}
                      className="size-6 rounded-md text-muted-foreground hover:text-foreground"
                    >
                      <DownloadIcon size="sm" />
                    </Button>
                  ) : (
                    <a
                      href={context.downloadUrl ? context.downloadUrl(part.versionId) : canvasDownloadUrl(context.projectId, part.versionId)}
                      download
                      draggable={false}
                      aria-label={`下载${part.name}`}
                      onClick={event => event.stopPropagation()}
                      className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <DownloadIcon size="sm" />
                    </a>
                  )}
                  <Toggle
                    size="sm"
                    className={cn(
                      'size-6 shrink-0 rounded-md px-0 data-[state=on]:bg-transparent',
                      part.locked ? 'text-primary' : 'text-muted-foreground',
                    )}
                    disabled={disabled}
                    aria-label={`${part.locked ? '解锁' : '锁定'}${part.name}`}
                    pressed={part.locked}
                    onClick={event => event.stopPropagation()}
                    onPressedChange={locked => toggleLock(part.key, locked)}
                  >
                    <SwapIcon swapKey={part.locked}>
                      {part.locked ? <LockIcon size="sm" /> : <UnlockIcon size="sm" />}
                    </SwapIcon>
                  </Toggle>
                  <Toggle
                    size="sm"
                    className="size-6 shrink-0 rounded-md px-0 data-[state=on]:bg-transparent"
                    aria-label={`${part.visible ? '隐藏' : '显示'}${part.name}`}
                    pressed={Boolean(part.visible)}
                    onClick={event => event.stopPropagation()}
                    onPressedChange={visible => onVisibility(part.layer?.id ?? null, visible)}
                  >
                    <SwapIcon swapKey={Boolean(part.visible)}>
                      {part.visible ? <ShowIcon size="sm" /> : <HideIcon size="sm" />}
                    </SwapIcon>
                  </Toggle>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-6 shrink-0 rounded-md text-muted-foreground"
                        disabled={disabled}
                        aria-label={`${part.name}图层排序`}
                        onClick={event => event.stopPropagation()}
                      >
                        <MoreIcon size="sm" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent onPointerDown={event => event.stopPropagation()}>
                      <DropdownMenuItem
                        disabled={disabled || index === 0}
                        onSelect={() => move(part.key, parts[index - 1].key, false)}
                      >
                        上移一层
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        disabled={disabled || index === parts.length - 1}
                        onSelect={() => move(part.key, parts[index + 1].key, true)}
                      >
                        下移一层
                      </DropdownMenuItem>
                      {transformed && (
                        <>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            disabled={disabled}
                            onSelect={() => resetTransform(part.key)}
                          >
                            重置位置与变换
                          </DropdownMenuItem>
                        </>
                      )}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>
            </Hint>
          );
        })}
      </div>
    </div>
  );
}

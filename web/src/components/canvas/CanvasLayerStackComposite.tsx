import { useCallback, useEffect, useRef, useState, type PointerEvent } from 'react';
import { canvasMediaUrl } from '@/api/canvas';
import { ExchangeIcon, LockIcon } from '@/components/ui/icons';
import { cn } from '@/lib/utils';
import type { CanvasContentVersion, CanvasLayerStackNode } from '@/schema/canvas';
import { orderedLayerStackParts, type LayerStackPart } from './canvasLayerOrder';

export interface LayerCompositeProps {
  node: CanvasLayerStackNode;
  projectId: string;
  resolveVersion: (id: string | null | undefined) => CanvasContentVersion | undefined;
  mediaUrl?: (versionId: string, displayWidth?: number) => string;
  /** 合成预览缩略图档位（节点卡默认 1024，迷你 PS 编辑窗用 1600）；传 null 表示强制原图。 */
  displayWidth?: number | null;
  hoveredLayerId?: string | null;
  selectedKey?: string | null;
  /** 仅看某一个单独图层（传入 key 时其它层暂隐）。 */
  soloKey?: string | null;
  interactive?: boolean;
  onSelectPart?: (key: string) => void;
  onDragOffset?: (key: string, offsetX: number, offsetY: number, commit: boolean) => void;
  /** 开启与原图的分屏滑杆对比。 */
  compareOriginal?: boolean;
  comparePosition?: number;
  onComparePositionChange?: (percent: number) => void;
  /** 按住快速查看原图。 */
  holdOriginal?: boolean;
}

interface DragState {
  pointerId: number;
  key: string;
  startClientX: number;
  startClientY: number;
  startOffsetX: number;
  startOffsetY: number;
  scaleX: number;
  scaleY: number;
  moved: boolean;
  lastX: number;
  lastY: number;
}

function layerBoxStyle(part: LayerStackPart, width: number, height: number) {
  const [left, top, right, bottom] = part.layer?.bounding_box.absolute ?? [0, 0, width, height];
  const boxW = Math.max(1, right - left);
  const boxH = Math.max(1, bottom - top);
  const transforms: string[] = [];
  if (part.rotation % 360 !== 0) transforms.push(`rotate(${part.rotation}deg)`);
  if (part.flipX || part.flipY) transforms.push(`scale(${part.flipX ? -1 : 1}, ${part.flipY ? -1 : 1})`);
  return {
    left: `${((left + part.offsetX) / width) * 100}%`,
    top: `${((top + part.offsetY) / height) * 100}%`,
    width: `${(boxW / width) * 100}%`,
    height: `${(boxH / height) * 100}%`,
    transform: transforms.length > 0 ? transforms.join(' ') : undefined,
    transformOrigin: 'center center',
  };
}

/**
 * 画布节点与迷你 PS 编辑窗共用的图层合成层：
 * - 按显示尺寸走 RGBA WebP 缩略图缓存（?w=1024 / 1600），彻底消除全尺寸 PNG 阻塞与黑框；
 * - 图层解码期间以轻量原图兜底，首帧即可见；
 * - HTML/CSS GPU 合成支持实时拖拽位移、旋转、水平/垂直镜像、锁定与分屏原图对比，变换公式与后端 PSD 烘焙完全一致。
 */
export function CanvasLayerStackComposite({
  node,
  projectId,
  resolveVersion,
  mediaUrl,
  displayWidth = 1024,
  hoveredLayerId,
  selectedKey,
  soloKey = null,
  interactive = false,
  onSelectPart,
  onDragOffset,
  compareOriginal = false,
  comparePosition = 50,
  onComparePositionChange,
  holdOriginal = false,
}: LayerCompositeProps) {
  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const dividerDragRef = useRef<number | null>(null);
  const [failedVersions, setFailedVersions] = useState<Set<string>>(() => new Set());
  const [loadedVersions, setLoadedVersions] = useState<Set<string>>(() => new Set());
  const [draggingKey, setDraggingKey] = useState<string | null>(null);

  const base = resolveVersion(node.data.base_version_id);
  const source = resolveVersion(node.data.source_version_id);
  const width = node.data.layout_size?.width ?? (base?.kind === 'image' ? base.width : undefined);
  const height = node.data.layout_size?.height ?? (base?.kind === 'image' ? base.height : undefined);

  const resolveSrc = useCallback(
    (versionId: string, w: number | null | undefined) => {
      const targetWidth = w ?? undefined;
      return mediaUrl ? mediaUrl(versionId, targetWidth) : canvasMediaUrl(projectId, versionId, targetWidth);
    },
    [mediaUrl, projectId],
  );

  // 节点切换时清空瞬态错误与加载集合。
  useEffect(() => {
    setFailedVersions(new Set());
    setLoadedVersions(new Set());
  }, [node.id]);

  if (!width || !height) {
    return <p role="status" className="p-4 text-sm text-muted-foreground">图片不可用</p>;
  }

  const allParts = orderedLayerStackParts(node);
  const visibleParts = allParts.filter(part => {
    if (soloKey !== null) return part.key === soloKey;
    return part.visible;
  });
  const renderableParts = visibleParts.filter(part => resolveVersion(part.versionId)?.kind === 'image');
  const incomplete = visibleParts.some(
    part => resolveVersion(part.versionId)?.kind !== 'image' || failedVersions.has(part.versionId),
  );
  const allLoaded = renderableParts.length > 0 && renderableParts.every(part => loadedVersions.has(part.versionId));
  const sourceImage = source?.kind === 'image' ? source : null;

  function beginLayerDrag(part: LayerStackPart, event: PointerEvent<HTMLDivElement>) {
    if (!interactive || compareOriginal || holdOriginal) return;
    if (event.button !== 0) return;
    event.stopPropagation();
    onSelectPart?.(part.key);
    if (part.locked || !onDragOffset || !stageRef.current) return;
    const rect = stageRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || !width || !height) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      key: part.key,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startOffsetX: part.offsetX,
      startOffsetY: part.offsetY,
      scaleX: width / rect.width,
      scaleY: height / rect.height,
      moved: false,
      lastX: part.offsetX,
      lastY: part.offsetY,
    };
    setDraggingKey(part.key);
  }

  function moveLayerDrag(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    const dx = (event.clientX - drag.startClientX) * drag.scaleX;
    const dy = (event.clientY - drag.startClientY) * drag.scaleY;
    if (!drag.moved && Math.hypot(event.clientX - drag.startClientX, event.clientY - drag.startClientY) < 2) {
      return;
    }
    drag.moved = true;
    const nextX = Math.round((drag.startOffsetX + dx) * 10) / 10;
    const nextY = Math.round((drag.startOffsetY + dy) * 10) / 10;
    drag.lastX = nextX;
    drag.lastY = nextY;
    onDragOffset?.(drag.key, nextX, nextY, false);
  }

  function endLayerDrag(event: PointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.stopPropagation();
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    dragRef.current = null;
    setDraggingKey(null);
    if (drag.moved) {
      onDragOffset?.(drag.key, drag.lastX, drag.lastY, true);
    }
  }

  function updateCompareFromClientX(clientX: number) {
    if (!stageRef.current || !onComparePositionChange) return;
    const rect = stageRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = Math.max(0, Math.min(100, ((clientX - rect.left) / rect.width) * 100));
    onComparePositionChange(Math.round(pct * 10) / 10);
  }

  const activeSelectedPart = selectedKey
    ? renderableParts.find(part => part.key === selectedKey) ?? null
    : null;

  return (
    <div className="relative flex h-full w-full items-center justify-center">
      <div
        ref={stageRef}
        role="img"
        aria-label={`${node.title} 合成预览`}
        data-layer-stack-stage="true"
        data-canvas-width={width}
        data-canvas-height={height}
        className="media-checker relative max-h-full max-w-full overflow-hidden rounded-md border border-border/70 select-none"
        style={{
          aspectRatio: `${width} / ${height}`,
          width: width >= height ? '100%' : 'auto',
          height: height > width ? '100%' : 'auto',
        }}
      >
        {/* 首帧兜底：图层解码前先显示轻量原图缩略图，避免出现空白灰框。 */}
        {sourceImage && !allLoaded && !holdOriginal && (
          <img
            src={resolveSrc(sourceImage.version_id, 512)}
            alt=""
            aria-hidden="true"
            draggable={false}
            decoding="async"
            className="pointer-events-none absolute inset-0 size-full object-contain opacity-45"
          />
        )}

        {/* 图层栈（按 z_index 从底到顶合成） */}
        {renderableParts.map(part => {
          const partId = part.layer?.id ?? 'base';
          const style = layerBoxStyle(part, width, height);
          const isSelected = selectedKey === part.key;
          const isHovered = Boolean(hoveredLayerId && part.layer?.id === hoveredLayerId);
          const isInteractiveTarget = interactive && !compareOriginal && !holdOriginal;
          return (
            <div
              key={part.key}
              data-layer-stack-wrapper={partId}
              className={cn(
                'absolute',
                isInteractiveTarget && !part.locked && (draggingKey === part.key ? 'cursor-grabbing' : 'cursor-grab'),
                isInteractiveTarget && part.locked && 'cursor-not-allowed',
                !isInteractiveTarget && 'pointer-events-none',
              )}
              style={style}
              onPointerDown={event => beginLayerDrag(part, event)}
              onPointerMove={moveLayerDrag}
              onPointerUp={endLayerDrag}
              onPointerCancel={endLayerDrag}
            >
              <img
                data-layer-stack-part={partId}
                src={resolveSrc(part.versionId, displayWidth)}
                alt=""
                draggable={false}
                decoding="async"
                className="pointer-events-none size-full object-contain"
                onError={() => {
                  setFailedVersions(current => (current.has(part.versionId) ? current : new Set(current).add(part.versionId)));
                }}
                onLoad={() => {
                  setLoadedVersions(current => (current.has(part.versionId) ? current : new Set(current).add(part.versionId)));
                  setFailedVersions(current => {
                    if (!current.has(part.versionId)) return current;
                    const next = new Set(current);
                    next.delete(part.versionId);
                    return next;
                  });
                }}
              />
              {isHovered && !isSelected && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 ring-2 ring-primary/80"
                />
              )}
              {isSelected && interactive && !compareOriginal && !holdOriginal && (
                <div
                  aria-hidden="true"
                  data-testid="layer-selection-box"
                  className={cn(
                    'pointer-events-none absolute inset-0 ring-2',
                    part.locked ? 'ring-muted-foreground/70 ring-dashed' : 'ring-primary',
                  )}
                >
                  {!part.locked && (
                    <>
                      <span className="absolute -left-1 -top-1 size-2 rounded-xs border border-primary bg-background" />
                      <span className="absolute -right-1 -top-1 size-2 rounded-xs border border-primary bg-background" />
                      <span className="absolute -bottom-1 -left-1 size-2 rounded-xs border border-primary bg-background" />
                      <span className="absolute -bottom-1 -right-1 size-2 rounded-xs border border-primary bg-background" />
                    </>
                  )}
                  {part.locked && (
                    <span className="absolute right-1 top-1 inline-flex items-center gap-1 rounded bg-popover/90 px-1.5 py-0.5 text-xs text-muted-foreground">
                      <LockIcon size="sm" />
                      已锁定
                    </span>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {/* 按住快速看原图 */}
        {holdOriginal && sourceImage && (
          <div className="pointer-events-none absolute inset-0 z-20 bg-card">
            <img
              src={resolveSrc(sourceImage.version_id, displayWidth)}
              alt="原图对比"
              draggable={false}
              className="size-full object-contain"
            />
            <span className="absolute left-3 top-3 rounded-full border border-border bg-popover/90 px-2.5 py-1 text-xs font-medium text-foreground">
              原图
            </span>
          </div>
        )}

        {/* 与原图分屏滑杆对比 */}
        {compareOriginal && !holdOriginal && sourceImage && (
          <div
            data-testid="layer-compare-overlay"
            className="absolute inset-0 z-20 cursor-ew-resize"
            onPointerDown={event => {
              event.stopPropagation();
              event.currentTarget.setPointerCapture?.(event.pointerId);
              dividerDragRef.current = event.pointerId;
              updateCompareFromClientX(event.clientX);
            }}
            onPointerMove={event => {
              if (dividerDragRef.current !== event.pointerId) return;
              event.stopPropagation();
              updateCompareFromClientX(event.clientX);
            }}
            onPointerUp={event => {
              if (dividerDragRef.current !== event.pointerId) return;
              event.stopPropagation();
              event.currentTarget.releasePointerCapture?.(event.pointerId);
              dividerDragRef.current = null;
            }}
            onPointerCancel={event => {
              if (dividerDragRef.current !== event.pointerId) return;
              dividerDragRef.current = null;
            }}
          >
            <div
              className="pointer-events-none absolute inset-0 overflow-hidden"
              style={{ clipPath: `inset(0 ${100 - comparePosition}% 0 0)` }}
            >
              <img
                src={resolveSrc(sourceImage.version_id, displayWidth)}
                alt="原图对比"
                draggable={false}
                className="size-full bg-card object-contain"
              />
            </div>
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 w-px bg-primary"
              style={{ left: `${comparePosition}%` }}
            >
              <span className="absolute left-1/2 top-1/2 grid size-8 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full border border-primary bg-popover text-primary">
                <ExchangeIcon size="sm" />
              </span>
            </div>
            <span className="pointer-events-none absolute left-3 top-3 rounded-full border border-border bg-popover/90 px-2.5 py-0.5 text-xs font-medium text-foreground">
              原图
            </span>
            <span className="pointer-events-none absolute right-3 top-3 rounded-full border border-border bg-popover/90 px-2.5 py-0.5 text-xs font-medium text-foreground">
              合成
            </span>
          </div>
        )}

        {/* 选中层坐标读数浮签（拖拽期间实时显示） */}
        {draggingKey && activeSelectedPart && (
          <div className="pointer-events-none absolute bottom-2 left-1/2 z-30 -translate-x-1/2 rounded-full border border-border bg-popover/95 px-2.5 py-0.5 text-xs tabular-nums text-foreground">
            X {Math.round(activeSelectedPart.offsetX)} · Y {Math.round(activeSelectedPart.offsetY)} px
          </div>
        )}

        {incomplete && (
          <p role="status" className="absolute inset-x-2 bottom-2 z-30 rounded-md bg-popover px-3 py-2 text-center text-sm text-muted-foreground">
            部分图层不可用
          </p>
        )}
      </div>
    </div>
  );
}

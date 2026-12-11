import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import {
  AddIcon,
  CompareIcon,
  DownloadIcon,
  DragHandleIcon,
  ExportFileIcon,
  ExternalLinkIcon,
  FlipHorizontalIcon,
  FlipVerticalIcon,
  HideIcon,
  LayersIcon,
  LoadingIcon,
  LockIcon,
  MinusIcon,
  ResetIcon,
  RotateCcwIcon,
  RotateCwIcon,
  ShowIcon,
  ToolsIcon,
  UnlockIcon,
} from '@/components/ui/icons';
import { canvasDownloadUrl, canvasMediaUrl, downloadCanvasLayers } from '@/api/canvas';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { NumberInput } from '@/components/ui/number-input';
import { Slider } from '@/components/ui/slider';
import { SwapIcon } from '@/components/ui/swap-icon';
import { Toggle } from '@/components/ui/toggle';
import { Hint } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { CanvasContentVersion, CanvasLayerStackNode } from '@/schema/canvas';
import { CanvasLayerStackComposite } from './CanvasLayerStackComposite';
import {
  hasLayerPixelTransform,
  hasLayerTransform,
  moveLayerStackPart,
  normalizeLayerRotation,
  orderedLayerStackParts,
  resetLayerStackPartTransform,
  updateLayerStackPart,
  type LayerStackPart,
  type LayerStackPartPatch,
} from './canvasLayerOrder';

export { CanvasLayerStackComposite };

interface LayerPreviewProps {
  node: CanvasLayerStackNode;
  projectId: string;
  resolveVersion: (id: string | null | undefined) => CanvasContentVersion | undefined;
  mediaUrl?: (versionId: string, displayWidth?: number) => string;
  downloadUrl?: (versionId: string) => string;
  /** 可写模式回调（主画布传入，访客只读模式不传）。 */
  onUpdateNode?: (updater: (current: CanvasLayerStackNode) => CanvasLayerStackNode) => void;
  onRecordHistory?: () => void;
  onSavePendingEdits?: () => Promise<void>;
  onOpenInPhotoCraft?: (node: CanvasLayerStackNode) => void;
  onOpenInPhotoshop?: (node: CanvasLayerStackNode) => void;
  canOpenInPhotoshop?: boolean;
  onReportError?: (message: string) => void;
  onClose?: () => void;
  onCloseAutoFocus: (event: Event) => void;
}

function transformSummary(part: LayerStackPart): string | null {
  const tokens: string[] = [];
  if (part.offsetX !== 0 || part.offsetY !== 0) {
    tokens.push(`${part.offsetX >= 0 ? '+' : ''}${Math.round(part.offsetX)},${part.offsetY >= 0 ? '+' : ''}${Math.round(part.offsetY)}`);
  }
  if (part.rotation % 360 !== 0) tokens.push(`${Math.round(part.rotation)}°`);
  if (part.flipX && part.flipY) tokens.push('双向镜像');
  else if (part.flipX) tokens.push('水平镜像');
  else if (part.flipY) tokens.push('垂直镜像');
  return tokens.length > 0 ? tokens.join(' · ') : null;
}

export function CanvasLayerStackPreview({
  node,
  projectId,
  resolveVersion,
  mediaUrl,
  downloadUrl,
  onUpdateNode,
  onRecordHistory,
  onSavePendingEdits,
  onOpenInPhotoCraft,
  onOpenInPhotoshop,
  canOpenInPhotoshop = false,
  onReportError,
  onClose,
  onCloseAutoFocus,
}: LayerPreviewProps) {
  const parts = useMemo(() => orderedLayerStackParts(node).reverse(), [node]);
  const hasComposite = Boolean(node.data.base_version_id);
  const editable = Boolean(onUpdateNode && hasComposite && !node.data.active_run_id);

  const [selectedKey, setSelectedKey] = useState<string | null>(() => parts[0]?.key ?? null);
  const [soloKey, setSoloKey] = useState<string | null>(null);
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(() => new Set());
  const [compareOriginal, setCompareOriginal] = useState(false);
  const [comparePosition, setComparePosition] = useState(50);
  const [holdOriginal, setHoldOriginal] = useState(false);
  const [zoom, setZoom] = useState(100);
  const [failedVersion, setFailedVersion] = useState<string | null>(null);
  const [exporting, setExporting] = useState<'zip' | 'psd' | 'png' | null>(null);
  const [draggedKey, setDraggedKey] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ key: string; after: boolean } | null>(null);
  const dragHistoryRecordedRef = useRef(false);

  // 确保选中 key 在图层增删后依然有效。
  useEffect(() => {
    if (selectedKey && parts.some(part => part.key === selectedKey)) return;
    setSelectedKey(parts[0]?.key ?? null);
  }, [parts, selectedKey]);

  const selectedPart = useMemo(
    () => parts.find(part => part.key === selectedKey) ?? null,
    [parts, selectedKey],
  );

  const base = resolveVersion(node.data.base_version_id);
  const sourceVersion = resolveVersion(node.data.source_version_id);
  const sourceImage = sourceVersion?.kind === 'image' ? sourceVersion : null;
  const fallbackVersion = resolveVersion(hasComposite ? null : node.data.source_version_id);
  const fallbackImage = fallbackVersion?.kind === 'image' ? fallbackVersion : null;
  const width = node.data.layout_size?.width ?? (base?.kind === 'image' ? base.width : fallbackImage?.width);
  const height = node.data.layout_size?.height ?? (base?.kind === 'image' ? base.height : fallbackImage?.height);

  const applyPatch = useCallback(
    (partKey: string, patch: LayerStackPartPatch, record = true) => {
      if (!onUpdateNode) return;
      if (record) onRecordHistory?.();
      onUpdateNode(current => updateLayerStackPart(current, partKey, patch));
    },
    [onRecordHistory, onUpdateNode],
  );

  const handleDragOffset = useCallback(
    (partKey: string, offsetX: number, offsetY: number, commit: boolean) => {
      if (!onUpdateNode) return;
      if (!dragHistoryRecordedRef.current) {
        onRecordHistory?.();
        dragHistoryRecordedRef.current = true;
      }
      onUpdateNode(current => updateLayerStackPart(current, partKey, { offsetX, offsetY }));
      if (commit) {
        dragHistoryRecordedRef.current = false;
      }
    },
    [onRecordHistory, onUpdateNode],
  );

  const handleReorder = useCallback(
    (sourceKey: string, targetKey: string, after: boolean) => {
      if (!editable || !onUpdateNode || moveLayerStackPart(node, sourceKey, targetKey, after) === node) return;
      onRecordHistory?.();
      onUpdateNode(current => moveLayerStackPart(current, sourceKey, targetKey, after));
    },
    [editable, node, onRecordHistory, onUpdateNode],
  );

  const handleResetPart = useCallback(
    (partKey: string) => {
      if (!editable || !onUpdateNode) return;
      onRecordHistory?.();
      onUpdateNode(current => resetLayerStackPartTransform(current, partKey));
    },
    [editable, onRecordHistory, onUpdateNode],
  );

  const handleShowAll = useCallback(() => {
    if (!editable || !onUpdateNode) return;
    setSoloKey(null);
    onRecordHistory?.();
    onUpdateNode(current => ({
      ...current,
      data: {
        ...current.data,
        base_visible: true,
        layers: current.data.layers.map(layer => ({ ...layer, visible: true })),
      },
    }));
  }, [editable, onRecordHistory, onUpdateNode]);

  // 键盘方向键微调当前选中且未锁定图层位置（1px / Shift 10px）。
  useEffect(() => {
    if (!editable || !selectedPart || selectedPart.locked || compareOriginal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }
      const step = event.shiftKey ? 10 : 1;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        applyPatch(selectedPart.key, { offsetX: selectedPart.offsetX - step });
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        applyPatch(selectedPart.key, { offsetX: selectedPart.offsetX + step });
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        applyPatch(selectedPart.key, { offsetY: selectedPart.offsetY - step });
      } else if (event.key === 'ArrowDown') {
        event.preventDefault();
        applyPatch(selectedPart.key, { offsetY: selectedPart.offsetY + step });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [applyPatch, compareOriginal, editable, selectedPart]);

  const runExport = useCallback(
    async (format: 'zip' | 'psd' | 'png', keys?: readonly string[]) => {
      if (exporting) return;
      setExporting(format);
      try {
        await onSavePendingEdits?.();
        await downloadCanvasLayers(projectId, node.id, format, keys);
      } catch (error) {
        onReportError?.((error as Error).message);
      } finally {
        setExporting(null);
      }
    },
    [exporting, node.id, onReportError, onSavePendingEdits, projectId],
  );

  const toggleChecked = (key: string, checked: boolean) => {
    setCheckedKeys(current => {
      const next = new Set(current);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const allChecked = parts.length > 0 && parts.every(part => checkedKeys.has(part.key));
  const someChecked = checkedKeys.size > 0 && !allChecked;
  const checkedList = parts.filter(part => checkedKeys.has(part.key)).map(part => part.key);
  const anyHidden = parts.some(part => !part.visible) || soloKey !== null;

  function hitHalf(event: DragEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    return event.clientY >= rect.top + rect.height / 2;
  }

  return (
    <DialogContent
      className="flex h-[90dvh] max-w-[min(94vw,84rem)] flex-col gap-0 overflow-hidden p-0"
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {/* 顶栏：标题元信息 + 原图对比 + PSD / PhotoCraft / 本机 Photoshop 联动 */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-panel px-4 py-2.5 pr-12">
        <div className="flex min-w-0 items-center gap-2.5">
          <LayersIcon size="md" className="shrink-0 text-primary" />
          <div className="min-w-0">
            <DialogTitle className="truncate text-sm font-medium">{node.title}</DialogTitle>
            <DialogDescription className="text-xs tabular-nums text-muted-foreground">
              {parts.length > 0 ? `${parts.length} 个图层` : '尚未拆分'}
              {width && height ? ` · ${width} × ${height}` : ''}
            </DialogDescription>
          </div>
        </div>

        {hasComposite && (
          <div className="flex flex-wrap items-center gap-1.5">
            {sourceImage && (
              <>
                <Button
                  type="button"
                  variant={compareOriginal ? 'secondary' : 'ghost'}
                  size="sm"
                  aria-pressed={compareOriginal}
                  onClick={() => {
                    setCompareOriginal(value => !value);
                    setHoldOriginal(false);
                  }}
                  className={cn('h-8 gap-1.5 px-2.5 text-xs', compareOriginal && 'text-foreground')}
                >
                  <CompareIcon size="sm" />
                  <span>对比原图</span>
                </Button>
                {!compareOriginal && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onPointerDown={() => setHoldOriginal(true)}
                    onPointerUp={() => setHoldOriginal(false)}
                    onPointerLeave={() => setHoldOriginal(false)}
                    onPointerCancel={() => setHoldOriginal(false)}
                    onBlur={() => setHoldOriginal(false)}
                    className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
                  >
                    <ShowIcon size="sm" />
                    <span>按住看原图</span>
                  </Button>
                )}
              </>
            )}

            <span aria-hidden className="mx-0.5 h-4 w-px bg-border" />

            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={exporting !== null}
              onClick={() => void runExport('psd')}
              className="h-8 gap-1.5 px-2.5 text-xs"
            >
              {exporting === 'psd' ? <LoadingIcon size="sm" className="animate-spin" /> : <ExportFileIcon size="sm" />}
              <span>导出 PSD</span>
            </Button>

            {onOpenInPhotoCraft && (
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  onClose?.();
                  onOpenInPhotoCraft(node);
                }}
                className="h-8 gap-1.5 px-3 text-xs"
              >
                <ToolsIcon size="sm" />
                <span>在 PhotoCraft 中编辑</span>
              </Button>
            )}

            {canOpenInPhotoshop && onOpenInPhotoshop && (
              <Hint label="将当前图层烘焙为 PSD 并用本机 Adobe Photoshop 打开">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenInPhotoshop(node)}
                  className="h-8 gap-1.5 px-2.5 text-xs"
                >
                  <ExternalLinkIcon size="sm" />
                  <span>Photoshop</span>
                </Button>
              </Hint>
            )}
          </div>
        )}
      </header>

      {/* 主工作区：左侧迷你 PS 交互画布 + 底部变换条；右侧图层管理与批量导出 */}
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
          {/* 交互合成舞台 */}
          <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4">
            {hasComposite ? (
              <div
                className="flex h-full w-full items-center justify-center transition-transform duration-150"
                style={{ transform: zoom === 100 ? undefined : `scale(${zoom / 100})` }}
              >
                <CanvasLayerStackComposite
                  node={node}
                  projectId={projectId}
                  resolveVersion={resolveVersion}
                  mediaUrl={mediaUrl}
                  displayWidth={1600}
                  selectedKey={selectedKey}
                  soloKey={soloKey}
                  interactive={editable}
                  onSelectPart={setSelectedKey}
                  onDragOffset={handleDragOffset}
                  compareOriginal={compareOriginal}
                  comparePosition={comparePosition}
                  onComparePositionChange={setComparePosition}
                  holdOriginal={holdOriginal}
                />
              </div>
            ) : fallbackImage && failedVersion !== fallbackImage.version_id ? (
              <img
                key={fallbackImage.version_id}
                src={mediaUrl ? mediaUrl(fallbackImage.version_id) : canvasMediaUrl(projectId, fallbackImage.version_id)}
                alt="原图"
                onError={() => setFailedVersion(fallbackImage.version_id)}
                className="h-full w-full object-contain"
              />
            ) : (
              <p role="status" className="p-4 text-sm text-muted-foreground">图片不可用</p>
            )}

            {/* 右下角缩放浮条 */}
            {hasComposite && (
              <div className="absolute bottom-3 right-3 z-20 flex items-center gap-0.5 rounded-full border border-border bg-popover/90 p-0.5 backdrop-blur-glass">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="缩小画布"
                  disabled={zoom <= 50}
                  onClick={() => setZoom(current => Math.max(50, current - 25))}
                  className="size-7 rounded-full"
                >
                  <MinusIcon size="sm" />
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  aria-label="重置缩放"
                  onClick={() => setZoom(100)}
                  className="h-7 rounded-full px-2 text-xs tabular-nums text-muted-foreground hover:text-foreground"
                >
                  {zoom}%
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="放大画布"
                  disabled={zoom >= 250}
                  onClick={() => setZoom(current => Math.min(250, current + 25))}
                  className="size-7 rounded-full"
                >
                  <AddIcon size="sm" />
                </Button>
              </div>
            )}
          </div>

          {/* 底部迷你 PS 图层变换工具条 */}
          {editable && selectedPart && (
            <div
              data-testid="layer-transform-bar"
              className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t border-border bg-panel px-4 py-2.5"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="max-w-32 truncate text-xs font-medium text-foreground">
                  {selectedPart.name}
                </span>
                {selectedPart.locked && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => applyPatch(selectedPart.key, { locked: false })}
                    className="h-7 gap-1 px-2 text-xs"
                  >
                    <UnlockIcon size="sm" />
                    <span>解锁以编辑</span>
                  </Button>
                )}
              </div>

              {!selectedPart.locked && (
                <>
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs text-muted-foreground">X</span>
                    <NumberInput
                      aria-label="水平位移"
                      value={Math.round(selectedPart.offsetX)}
                      min={-4096}
                      max={4096}
                      step={1}
                      stepper={false}
                      unit="px"
                      onValueChange={val => applyPatch(selectedPart.key, { offsetX: val })}
                      className="h-7 w-20"
                    />
                    <span className="ml-1 text-xs text-muted-foreground">Y</span>
                    <NumberInput
                      aria-label="垂直位移"
                      value={Math.round(selectedPart.offsetY)}
                      min={-4096}
                      max={4096}
                      step={1}
                      stepper={false}
                      unit="px"
                      onValueChange={val => applyPatch(selectedPart.key, { offsetY: val })}
                      className="h-7 w-20"
                    />
                  </div>

                  <span aria-hidden className="hidden h-4 w-px bg-border sm:inline-block" />

                  <div className="flex items-center gap-1.5">
                    <Hint label="逆时针旋转 90°">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label="逆时针旋转 90°"
                        onClick={() => applyPatch(selectedPart.key, { rotation: normalizeLayerRotation(selectedPart.rotation - 90) })}
                        className="size-7 rounded-md"
                      >
                        <RotateCcwIcon size="sm" />
                      </Button>
                    </Hint>
                    <div className="w-24">
                      <Slider
                        aria-label="旋转角度"
                        min={-180}
                        max={180}
                        step={1}
                        value={[Math.round(selectedPart.rotation)]}
                        onValueChange={([angle]) => applyPatch(selectedPart.key, { rotation: angle }, false)}
                        onValueCommit={([angle]) => applyPatch(selectedPart.key, { rotation: angle }, true)}
                      />
                    </div>
                    <NumberInput
                      aria-label="旋转角度数值"
                      value={Math.round(selectedPart.rotation)}
                      min={-180}
                      max={180}
                      step={1}
                      stepper={false}
                      unit="°"
                      onValueChange={val => applyPatch(selectedPart.key, { rotation: val })}
                      className="h-7 w-16"
                    />
                    <Hint label="顺时针旋转 90°">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label="顺时针旋转 90°"
                        onClick={() => applyPatch(selectedPart.key, { rotation: normalizeLayerRotation(selectedPart.rotation + 90) })}
                        className="size-7 rounded-md"
                      >
                        <RotateCwIcon size="sm" />
                      </Button>
                    </Hint>
                  </div>

                  <span aria-hidden className="hidden h-4 w-px bg-border sm:inline-block" />

                  <div className="flex items-center gap-1">
                    <Hint label="水平镜像">
                      <Toggle
                        size="sm"
                        aria-label="水平镜像"
                        pressed={selectedPart.flipX}
                        onPressedChange={flipX => applyPatch(selectedPart.key, { flipX })}
                        className="size-7 rounded-md px-0"
                      >
                        <FlipHorizontalIcon size="sm" />
                      </Toggle>
                    </Hint>
                    <Hint label="垂直镜像">
                      <Toggle
                        size="sm"
                        aria-label="垂直镜像"
                        pressed={selectedPart.flipY}
                        onPressedChange={flipY => applyPatch(selectedPart.key, { flipY })}
                        className="size-7 rounded-md px-0"
                      >
                        <FlipVerticalIcon size="sm" />
                      </Toggle>
                    </Hint>
                    {hasLayerTransform(selectedPart) && (
                      <Hint label="重置当前图层位置与变换">
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => handleResetPart(selectedPart.key)}
                          className="h-7 gap-1 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground"
                        >
                          <ResetIcon size="sm" />
                          <span>重置</span>
                        </Button>
                      </Hint>
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {/* 尚未拆分时的原图信息栏 */}
          {!hasComposite && fallbackImage && (
            <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border bg-panel px-4 py-2.5">
              <div className="min-w-0">
                <p className="text-xs font-medium text-foreground">原图</p>
                {width && height ? (
                  <p className="text-xs tabular-nums text-muted-foreground">{width} × {height}</p>
                ) : null}
              </div>
              <Button asChild variant="outline" size="sm" className="h-8 text-xs">
                <a href={downloadUrl ? downloadUrl(fallbackImage.version_id) : canvasDownloadUrl(projectId, fallbackImage.version_id)} download>
                  <DownloadIcon size="sm" aria-hidden="true" />下载原图
                </a>
              </Button>
            </div>
          )}
        </div>

        {/* 右侧：PS 风格图层管理侧栏 + 多选导出 + 拆分提示词 */}
        <aside className="flex max-h-72 w-full shrink-0 flex-col border-t border-border bg-panel md:max-h-none md:w-88 md:border-l md:border-t-0">
          {parts.length > 0 && (
            <>
              <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
                <div className="flex items-center gap-2">
                  <Checkbox
                    aria-label="全选图层"
                    checked={allChecked ? true : someChecked ? 'indeterminate' : false}
                    onCheckedChange={value => {
                      if (value === true) setCheckedKeys(new Set(parts.map(part => part.key)));
                      else setCheckedKeys(new Set());
                    }}
                  />
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {checkedKeys.size > 0 ? `已选 ${checkedKeys.size}/${parts.length} 层` : `全部图层 (${parts.length})`}
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  {soloKey && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => setSoloKey(null)}
                      className="h-6 px-2 text-xs text-primary"
                    >
                      退出独显
                    </Button>
                  )}
                  {editable && anyHidden && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={handleShowAll}
                      className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                    >
                      全部显示
                    </Button>
                  )}
                </div>
              </div>

              <div
                role="list"
                aria-label="详情图层列表"
                className="thin-scrollbar min-h-0 flex-1 space-y-1 overflow-y-auto p-2"
                onDragLeave={event => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(null);
                }}
                onDrop={event => {
                  event.preventDefault();
                  setDraggedKey(null);
                  setDropTarget(null);
                }}
              >
                {parts.map(part => {
                  const isSelected = selectedKey === part.key;
                  const isChecked = checkedKeys.has(part.key);
                  const summary = transformSummary(part);
                  const pixelTransformed = hasLayerPixelTransform(part);
                  const dimmed = !part.visible || (soloKey !== null && soloKey !== part.key);
                  return (
                    <div
                      key={part.key}
                      role="listitem"
                      data-editor-layer-row={part.key}
                      draggable={editable}
                      onDragStart={event => {
                        if (!editable || (event.target as HTMLElement).closest('button,a,[role="checkbox"]')) {
                          event.preventDefault();
                          return;
                        }
                        event.dataTransfer.setData('application/x-atelier-editor-layer', part.key);
                        event.dataTransfer.effectAllowed = 'move';
                        setDraggedKey(part.key);
                      }}
                      onDragEnd={() => {
                        setDraggedKey(null);
                        setDropTarget(null);
                      }}
                      onDragOver={event => {
                        if (!draggedKey || !editable) return;
                        event.preventDefault();
                        event.dataTransfer.dropEffect = 'move';
                        setDropTarget({ key: part.key, after: hitHalf(event) });
                      }}
                      onDrop={event => {
                        event.preventDefault();
                        event.stopPropagation();
                        if (draggedKey) handleReorder(draggedKey, part.key, hitHalf(event));
                        setDraggedKey(null);
                        setDropTarget(null);
                      }}
                      onClick={() => setSelectedKey(part.key)}
                      className={cn(
                        'relative flex items-center gap-2 rounded-lg border px-2 py-1.5 transition-colors',
                        isSelected
                          ? 'border-primary/50 bg-secondary/80'
                          : 'border-transparent hover:bg-secondary/50',
                        editable && 'cursor-pointer',
                        draggedKey === part.key && 'opacity-50',
                        dimmed && 'opacity-60',
                      )}
                    >
                      {dropTarget?.key === part.key && draggedKey !== part.key && (
                        <span
                          aria-hidden="true"
                          className={cn(
                            'pointer-events-none absolute inset-x-2 border-t-2 border-primary',
                            dropTarget.after ? 'bottom-0' : 'top-0',
                          )}
                        />
                      )}

                      <Checkbox
                        aria-label={`选择图层 ${part.name}`}
                        checked={isChecked}
                        onClick={event => event.stopPropagation()}
                        onCheckedChange={value => toggleChecked(part.key, value === true)}
                      />

                      {editable && (
                        <DragHandleIcon size="sm" aria-hidden="true" className="shrink-0 cursor-grab text-subtle-foreground" />
                      )}

                      <div className="media-checker size-10 shrink-0 overflow-hidden rounded-md border border-border/70">
                        <img
                          src={mediaUrl ? mediaUrl(part.versionId, 128) : canvasMediaUrl(projectId, part.versionId, 128)}
                          alt=""
                          loading="lazy"
                          decoding="async"
                          draggable={false}
                          className="size-full object-contain"
                        />
                      </div>

                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-medium text-foreground">{part.name}</p>
                        {summary ? (
                          <p className="truncate text-xs tabular-nums text-primary">{summary}</p>
                        ) : part.layer?.description ? (
                          <p className="truncate text-xs text-muted-foreground">{part.layer.description}</p>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 items-center gap-0.5">
                        <Hint label="仅查看此图层">
                          <Toggle
                            size="sm"
                            aria-label={`独显${part.name}`}
                            pressed={soloKey === part.key}
                            onClick={event => event.stopPropagation()}
                            onPressedChange={pressed => setSoloKey(pressed ? part.key : null)}
                            className="size-6 rounded-md px-0 text-xs font-mono"
                          >
                            S
                          </Toggle>
                        </Hint>

                        {editable && (
                          <Hint label={part.locked ? '解锁图层' : '锁定图层'}>
                            <Toggle
                              size="sm"
                              aria-label={`${part.locked ? '解锁' : '锁定'}${part.name}`}
                              pressed={part.locked}
                              onClick={event => event.stopPropagation()}
                              onPressedChange={locked => applyPatch(part.key, { locked })}
                              className={cn(
                                'size-6 rounded-md px-0 data-[state=on]:bg-transparent',
                                part.locked ? 'text-primary' : 'text-muted-foreground',
                              )}
                            >
                              <SwapIcon swapKey={part.locked}>
                                {part.locked ? <LockIcon size="sm" /> : <UnlockIcon size="sm" />}
                              </SwapIcon>
                            </Toggle>
                          </Hint>
                        )}

                        {editable ? (
                          <Hint label={part.visible ? '隐藏图层' : '显示图层'}>
                            <Toggle
                              size="sm"
                              aria-label={`${part.visible ? '隐藏' : '显示'}${part.name}`}
                              pressed={part.visible}
                              onClick={event => event.stopPropagation()}
                              onPressedChange={visible => applyPatch(part.key, { visible })}
                              className="size-6 rounded-md px-0 data-[state=on]:bg-transparent"
                            >
                              <SwapIcon swapKey={part.visible}>
                                {part.visible ? <ShowIcon size="sm" /> : <HideIcon size="sm" />}
                              </SwapIcon>
                            </Toggle>
                          </Hint>
                        ) : !part.visible ? (
                          <HideIcon size="sm" aria-label="画布中已隐藏" className="text-muted-foreground" />
                        ) : null}

                        <Hint label={`导出 ${part.name} (PNG)`}>
                          {pixelTransformed || !downloadUrl ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              aria-label={`导出${part.name}`}
                              disabled={exporting !== null}
                              onClick={event => {
                                event.stopPropagation();
                                void runExport('png', [part.key]);
                              }}
                              className="size-6 rounded-md text-muted-foreground hover:text-foreground"
                            >
                              <DownloadIcon size="sm" />
                            </Button>
                          ) : (
                            <a
                              href={downloadUrl(part.versionId)}
                              download
                              aria-label={`导出${part.name}`}
                              onClick={event => event.stopPropagation()}
                              className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
                            >
                              <DownloadIcon size="sm" />
                            </a>
                          )}
                        </Hint>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* 底部导出栏：单选直出 PNG / 多选打包 ZIP 或 PSD / 未选导出全部 */}
              <div className="flex shrink-0 items-center gap-2 border-t border-border p-2.5">
                {checkedList.length === 1 ? (
                  <Button
                    type="button"
                    size="sm"
                    disabled={exporting !== null}
                    onClick={() => void runExport('png', checkedList)}
                    className="h-8 flex-1 gap-1.5 text-xs"
                  >
                    {exporting === 'png' ? <LoadingIcon size="sm" className="animate-spin" /> : <DownloadIcon size="sm" />}
                    <span>导出已选 PNG</span>
                  </Button>
                ) : checkedList.length > 1 ? (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      disabled={exporting !== null}
                      onClick={() => void runExport('zip', checkedList)}
                      className="h-8 flex-1 gap-1.5 text-xs"
                    >
                      {exporting === 'zip' ? <LoadingIcon size="sm" className="animate-spin" /> : <DownloadIcon size="sm" />}
                      <span>导出已选 ({checkedList.length})</span>
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={exporting !== null}
                      onClick={() => void runExport('psd', checkedList)}
                      className="h-8 gap-1 px-2.5 text-xs"
                    >
                      <ExportFileIcon size="sm" />
                      <span>已选 PSD</span>
                    </Button>
                  </>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={exporting !== null}
                    onClick={() => void runExport('zip')}
                    className="h-8 flex-1 gap-1.5 text-xs"
                  >
                    {exporting === 'zip' ? <LoadingIcon size="sm" className="animate-spin" /> : <DownloadIcon size="sm" />}
                    <span>打包下载全部图层</span>
                  </Button>
                )}
              </div>
            </>
          )}

          {/* 拆分提示词只读区 */}
          <section className="min-w-0 shrink-0 space-y-1 border-t border-border px-3 py-2.5" aria-label="提示词">
            <p className="text-xs text-muted-foreground">提示词</p>
            <p
              aria-label="拆分提示词"
              tabIndex={0}
              className="max-h-20 overflow-y-auto whitespace-pre-wrap break-words text-pretty text-xs leading-relaxed text-muted-foreground select-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {node.data.prompt.trim() ? node.data.prompt : '未填写提示词'}
            </p>
          </section>
        </aside>
      </div>
    </DialogContent>
  );
}

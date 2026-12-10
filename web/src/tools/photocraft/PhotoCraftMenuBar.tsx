import { Fragment, useCallback, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  AiIcon,
  BackIcon,
  CanvasIcon,
  ChevronDownIcon,
  CloseIcon,
  CollapseIcon,
  DownloadIcon,
  ExportFileIcon,
  FitScreenIcon,
  HelpIcon,
  LayersIcon,
  LibraryIcon,
  LoadingIcon,
  MoreIcon,
  RedoIcon,
  RetryIcon,
  SaveAssetIcon,
  UndoIcon,
} from '@/components/ui/icons';
import { Hint } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import type { CanvasProject } from '@/schema/canvas';
import type { ToolHandoffOrigin } from '@/tools/registry';
import {
  DEFAULT_PHOTOCRAFT_MENUS,
  formatShortcutForPlatform,
  type PhotoCraftMenuNode,
  type PhotoCraftSessionState,
  type PhotoCraftTopMenu,
} from './photocraftProtocol';

export type PhotoCraftBusyAction =
  | null
  | 'psd'
  | 'save-origin'
  | 'insert-near'
  | 'send-canvas'
  | 'save-asset'
  | 'send-studio'
  | 'export-png';

export interface PhotoCraftMenuBarProps {
  menus: readonly PhotoCraftTopMenu[];
  iframeReady: boolean;
  version: string | null;
  session: PhotoCraftSessionState;
  origin: ToolHandoffOrigin | null;
  originText: string | null;
  canvasProjects: readonly CanvasProject[];
  assetPanelOpen: boolean;
  canOpenAssetPanel: boolean;
  busyAction: PhotoCraftBusyAction;
  desktopShell: boolean;
  isFullscreen: boolean;
  interceptExports: boolean;
  webglFallback: boolean;
  onOpenCatalog: () => void;
  onClearOrigin: () => void;
  onRunCommand: (id: string, params?: unknown) => void;
  onFocusCanvas: () => void;
  onToggleAssetPanel: () => void;
  onRefreshCanvasProjects: () => void;
  onExportPsd: () => void;
  onSaveToOrigin: () => void;
  onInsertNearOrigin: () => void;
  onSendToCanvasProject: (project: CanvasProject) => void;
  onSaveToAssetLibrary: () => void;
  onSendToStudio: () => void;
  onExportPngLocal: () => void;
  onToggleFullscreen: () => void;
  onOpenShortcutGuide: () => void;
  onToggleInterceptExports: () => void;
  onToggleWebglFallback: () => void;
  onReload: () => void;
  onCloseTool: () => void;
}

export function PhotoCraftMenuBar({
  menus,
  iframeReady,
  version,
  session,
  origin,
  originText,
  canvasProjects,
  assetPanelOpen,
  canOpenAssetPanel,
  busyAction,
  desktopShell,
  isFullscreen,
  interceptExports,
  webglFallback,
  onOpenCatalog,
  onClearOrigin,
  onRunCommand,
  onFocusCanvas,
  onToggleAssetPanel,
  onRefreshCanvasProjects,
  onExportPsd,
  onSaveToOrigin,
  onInsertNearOrigin,
  onSendToCanvasProject,
  onSaveToAssetLibrary,
  onSendToStudio,
  onExportPngLocal,
  onToggleFullscreen,
  onOpenShortcutGuide,
  onToggleInterceptExports,
  onToggleWebglFallback,
  onReload,
  onCloseTool,
}: PhotoCraftMenuBarProps) {
  const [openMenuIndex, setOpenMenuIndex] = useState<number | null>(null);
  const displayedMenus = menus.length > 0 ? menus : DEFAULT_PHOTOCRAFT_MENUS;
  const menusLoaded = iframeReady && menus.length > 0;
  const hasDoc = iframeReady && session.docCount > 0;
  const busy = busyAction !== null;
  const hasCanvasOrigin = origin?.kind === 'canvas-image' || origin?.kind === 'canvas-layer-stack';

  const handleCloseAutoFocus = useCallback(
    (event: Event) => {
      event.preventDefault();
      onFocusCanvas();
    },
    [onFocusCanvas],
  );

  const handleSelectCommand = useCallback(
    (id: string, params?: unknown) => {
      setOpenMenuIndex(null);
      onRunCommand(id, params);
      onFocusCanvas();
    },
    [onRunCommand, onFocusCanvas],
  );

  const renderNodes = useCallback(
    (nodes: readonly PhotoCraftMenuNode[], keyPrefix: string): React.ReactNode => (
      nodes.map((node, index) => {
        const key = `${keyPrefix}-${index}`;
        if (node.kind === 'separator') {
          return <DropdownMenuSeparator key={key} />;
        }
        if (node.kind === 'heading') {
          return (
            <DropdownMenuLabel key={key} className="py-1 text-xs">
              {node.label}
            </DropdownMenuLabel>
          );
        }
        if (node.kind === 'submenu') {
          return (
            <DropdownMenuSub key={key}>
              <DropdownMenuSubTrigger
                disabled={!node.enabled}
                className="py-1.5 text-xs data-[disabled]:pointer-events-none data-[disabled]:opacity-40"
              >
                <span className="truncate">{node.label}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="max-h-96 min-w-48 overflow-y-auto">
                {renderNodes(node.children, key)}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          );
        }
        const shortcut = formatShortcutForPlatform(node.shortcut);
        if (typeof node.checked === 'boolean') {
          return (
            <DropdownMenuCheckboxItem
              key={key}
              checked={node.checked}
              disabled={!node.enabled}
              onSelect={() => handleSelectCommand(node.id, node.params)}
              className="gap-4 py-1.5 text-xs data-[disabled]:pointer-events-none data-[disabled]:opacity-40"
            >
              <span className="truncate">{node.label}</span>
              {shortcut && (
                <kbd className="ml-auto shrink-0 font-mono text-xs text-muted-foreground">
                  {shortcut}
                </kbd>
              )}
            </DropdownMenuCheckboxItem>
          );
        }
        return (
          <DropdownMenuItem
            key={key}
            disabled={!node.enabled}
            onSelect={() => handleSelectCommand(node.id, node.params)}
            className="justify-between gap-4 py-1.5 text-xs"
          >
            <span className="truncate">{node.label}</span>
            {shortcut && (
              <kbd className="ml-auto shrink-0 font-mono text-xs text-muted-foreground">
                {shortcut}
              </kbd>
            )}
          </DropdownMenuItem>
        );
      })
    ),
    [handleSelectCommand],
  );

  const undoHint = useMemo(
    () => (session.undoLabel ? `撤销：${session.undoLabel}` : '撤销'),
    [session.undoLabel],
  );
  const redoHint = useMemo(
    () => (session.redoLabel ? `重做：${session.redoLabel}` : '重做'),
    [session.redoLabel],
  );

  return (
    <header
      data-testid="photocraft-menubar"
      className="flex h-10 shrink-0 select-none items-center justify-between gap-2 border-b border-border bg-panel px-2.5"
    >
      {/* 左侧：返回目录 + PhotoCraft 10 项动态菜单 + 宽屏版本/来源元信息 */}
      <div className="flex min-w-0 items-center gap-1">
        <Hint label={session.docCount > 0 ? '全部工具（画布将在后台保持状态）' : '全部工具'}>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="全部工具"
            onClick={onOpenCatalog}
            className="h-7 w-7 shrink-0 rounded-md text-muted-foreground hover:text-foreground"
          >
            <BackIcon size="sm" />
          </Button>
        </Hint>

        <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-border" />

        <nav aria-label="PhotoCraft 菜单栏" role="menubar" className="flex min-w-0 items-center gap-0.5">
          {displayedMenus.map((menu, index) => {
            const isOpen = openMenuIndex === index;
            return (
              <DropdownMenu
                key={`${menu.english}-${index}`}
                open={isOpen}
                onOpenChange={nextOpen => {
                  setOpenMenuIndex(nextOpen ? index : current => (current === index ? null : current));
                }}
              >
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    role="menuitem"
                    variant="ghost"
                    size="sm"
                    disabled={!menusLoaded}
                    onPointerEnter={() => {
                      if (openMenuIndex !== null && openMenuIndex !== index && menusLoaded) {
                        setOpenMenuIndex(index);
                      }
                    }}
                    className={cn(
                      'h-7 shrink-0 rounded-md px-2 text-xs font-medium text-muted-foreground hover:text-foreground',
                      isOpen && 'bg-secondary text-foreground',
                    )}
                  >
                    {menu.title}
                  </Button>
                </DropdownMenuTrigger>
                {menusLoaded && (
                  <DropdownMenuContent
                    align="start"
                    sideOffset={4}
                    onCloseAutoFocus={handleCloseAutoFocus}
                    className="max-h-[75dvh] min-w-52 overflow-y-auto"
                  >
                    {renderNodes(menu.children, menu.english)}
                  </DropdownMenuContent>
                )}
              </DropdownMenu>
            );
          })}
        </nav>

        {version && (
          <span className="ml-2 hidden shrink-0 items-center text-xs tabular-nums text-subtle-foreground xl:inline-flex">
            PhotoCraft v{version}
          </span>
        )}

        {originText && (
          <span className="ml-1.5 hidden max-w-44 shrink-0 items-center gap-1 rounded-full border border-border bg-secondary/50 pl-2 pr-1 text-xs text-muted-foreground 2xl:inline-flex">
            <span className="truncate">{originText}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="解除来源关联"
              onClick={onClearOrigin}
              className="size-4 rounded-full p-0 text-muted-foreground hover:text-foreground"
            >
              <CloseIcon size="sm" />
            </Button>
          </span>
        )}
      </div>

      {/* 右侧：画布/资产 · 撤销/重做 · ↓ PSD · 主保存 CTA · 更多 */}
      <div className="flex shrink-0 items-center gap-1">
        {canOpenAssetPanel && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-pressed={assetPanelOpen}
            onClick={onToggleAssetPanel}
            className={cn(
              'h-7 gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground',
              assetPanelOpen && 'bg-secondary text-foreground',
            )}
          >
            <LibraryIcon size="sm" />
            <span className="hidden lg:inline">画布 / 资产</span>
          </Button>
        )}

        <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-border" />

        <Hint label={undoHint}>
          <span className="inline-flex">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="撤销"
              disabled={!iframeReady || !session.canUndo}
              onClick={() => handleSelectCommand('edit.undo')}
              className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"
            >
              <UndoIcon size="sm" />
            </Button>
          </span>
        </Hint>
        <Hint label={redoHint}>
          <span className="inline-flex">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="重做"
              disabled={!iframeReady || !session.canRedo}
              onClick={() => handleSelectCommand('edit.redo')}
              className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"
            >
              <RedoIcon size="sm" />
            </Button>
          </span>
        </Hint>

        <Hint label="导出无损 PSD 文件">
          <span className="inline-flex">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={!hasDoc || busy}
              onClick={onExportPsd}
              className="h-7 gap-1 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              {busyAction === 'psd' ? <LoadingIcon size="sm" className="animate-spin" /> : <DownloadIcon size="sm" />}
              <span>PSD</span>
            </Button>
          </span>
        </Hint>

        {hasCanvasOrigin ? (
          <div className="inline-flex shrink-0 items-center">
            <Button
              type="button"
              size="sm"
              disabled={!hasDoc || busy}
              onClick={onSaveToOrigin}
              className="h-7 gap-1.5 rounded-l-md rounded-r-none px-2.5 text-xs"
            >
              {busyAction === 'save-origin'
                ? <LoadingIcon size="sm" className="animate-spin" />
                : origin.kind === 'canvas-layer-stack'
                  ? <LayersIcon size="sm" />
                  : <CanvasIcon size="sm" />}
              <span>保存到画布</span>
            </Button>
            <DropdownMenu onOpenChange={open => { if (open) onRefreshCanvasProjects(); }}>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  size="sm"
                  aria-label="更多保存去向"
                  disabled={!hasDoc || busy}
                  className="h-7 w-6 rounded-l-none rounded-r-md border-l border-primary-foreground/20 px-0"
                >
                  <ChevronDownIcon size="sm" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" sideOffset={4} onCloseAutoFocus={handleCloseAutoFocus} className="min-w-48">
                <DropdownMenuItem disabled={busy} onSelect={onSaveToOrigin} className="text-xs">
                  {origin.kind === 'canvas-layer-stack' ? <LayersIcon size="sm" /> : <CanvasIcon size="sm" />}
                  <span>{origin.kind === 'canvas-layer-stack' ? '更新原图层节点（PSD）' : '替换原画布节点'}</span>
                </DropdownMenuItem>
                {origin.kind === 'canvas-image' && (
                  <DropdownMenuItem disabled={busy} onSelect={onInsertNearOrigin} className="text-xs">
                    <CanvasIcon size="sm" />
                    <span>在来源节点旁新建</span>
                  </DropdownMenuItem>
                )}
                {canvasProjects.length > 0 && (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger className="py-1.5 text-xs">
                      <span>发送到其他画布</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="max-h-64 min-w-44 overflow-y-auto">
                      {canvasProjects.map(project => (
                        <DropdownMenuItem
                          key={project.project_id}
                          disabled={busy}
                          onSelect={() => onSendToCanvasProject(project)}
                          className="text-xs"
                        >
                          <span className="truncate">{project.name}</span>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={busy} onSelect={onSaveToAssetLibrary} className="text-xs">
                  <SaveAssetIcon size="sm" />
                  <span>保存到资产库</span>
                </DropdownMenuItem>
                <DropdownMenuItem disabled={busy} onSelect={onSendToStudio} className="text-xs">
                  <AiIcon size="sm" />
                  <span>发到创作台</span>
                </DropdownMenuItem>
                <DropdownMenuItem disabled={busy} onSelect={onExportPngLocal} className="text-xs">
                  <DownloadIcon size="sm" />
                  <span>导出 PNG 到本地</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        ) : (
          <DropdownMenu onOpenChange={open => { if (open) onRefreshCanvasProjects(); }}>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                size="sm"
                disabled={!hasDoc || busy}
                className="h-7 gap-1.5 rounded-md px-2.5 text-xs"
              >
                {busyAction === 'send-canvas' || busyAction === 'save-asset' || busyAction === 'send-studio' || busyAction === 'export-png'
                  ? <LoadingIcon size="sm" className="animate-spin" />
                  : <CanvasIcon size="sm" />}
                <span>发送到画布</span>
                <ChevronDownIcon size="sm" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={4} onCloseAutoFocus={handleCloseAutoFocus} className="max-h-80 min-w-52 overflow-y-auto">
              <DropdownMenuLabel className="py-1 text-xs">发送到画布项目</DropdownMenuLabel>
              {canvasProjects.length > 0 ? (
                canvasProjects.map(project => (
                  <DropdownMenuItem
                    key={project.project_id}
                    disabled={busy}
                    onSelect={() => onSendToCanvasProject(project)}
                    className="text-xs"
                  >
                    <CanvasIcon size="sm" />
                    <span className="truncate">{project.name}</span>
                  </DropdownMenuItem>
                ))
              ) : (
                <DropdownMenuItem disabled className="text-xs">
                  <span>暂无可用画布项目</span>
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={busy} onSelect={onSaveToAssetLibrary} className="text-xs">
                <SaveAssetIcon size="sm" />
                <span>保存到资产库</span>
              </DropdownMenuItem>
              <DropdownMenuItem disabled={busy} onSelect={onSendToStudio} className="text-xs">
                <AiIcon size="sm" />
                <span>发到创作台</span>
              </DropdownMenuItem>
              <DropdownMenuItem disabled={busy} onSelect={onExportPngLocal} className="text-xs">
                <DownloadIcon size="sm" />
                <span>导出 PNG 到本地</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="PhotoCraft 更多选项"
              className="h-7 w-7 rounded-md text-muted-foreground hover:text-foreground"
            >
              <MoreIcon size="sm" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" sideOffset={4} onCloseAutoFocus={handleCloseAutoFocus} className="min-w-48">
            {!desktopShell && (
              <Fragment>
                <DropdownMenuItem onSelect={onToggleFullscreen} className="text-xs">
                  {isFullscreen ? <CollapseIcon size="sm" /> : <FitScreenIcon size="sm" />}
                  <span>{isFullscreen ? '退出全屏模式' : '进入全屏模式'}</span>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onOpenShortcutGuide} className="text-xs">
                  <HelpIcon size="sm" />
                  <span>快捷键冲突说明</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
              </Fragment>
            )}
            <DropdownMenuItem onSelect={onToggleInterceptExports} className="text-xs">
              {interceptExports ? <ExportFileIcon size="sm" /> : <DownloadIcon size="sm" />}
              <span>{interceptExports ? '导出回传：Cobrush 接管' : '导出回传：直接下载'}</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onToggleWebglFallback} className="text-xs">
              <RetryIcon size="sm" />
              <span>{webglFallback ? '切回自动渲染（WebGPU 优先）' : '切换 WebGL2 兼容模式'}</span>
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onReload} className="text-xs">
              <RetryIcon size="sm" />
              <span>重新加载</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem destructive onSelect={onCloseTool} className="text-xs">
              <CloseIcon size="sm" />
              <span>关闭并释放内存</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation } from 'wouter';
import type { HistoryReference } from '@/api/history';
import { useGlobalAssetPanel } from '@/components/assets/AssetPanelContext';
import type { CreationAssetSaveRequest } from '@/components/assets/creationAssetPanelModel';
import { notify } from '@/lib/notify';
import { cn } from '@/lib/utils';
import {
  enqueueToolHandoff,
  mountTool,
  useToolsWorkspaceState,
} from './handoff';
import { PhotoCraftWorkbench } from './photocraft/PhotoCraftWorkbench';
import { findTool } from './registry';
import { ToolsIndexPage } from './ToolsIndexPage';

/**
 * 与 AppShell `<Switch>` 同级挂载的常驻工具宿主：
 * - 首次进入工具时才懒挂载；
 * - 切离 `/tools` 时保留非零盒尺寸并用 visibility:hidden + inert 隐藏，确保 WebGPU/WebGL2 不因 0×0 塌缩丢状态。
 */
export function ToolsWorkspaceHost({ location }: { location: string }) {
  const [, setLocation] = useLocation();
  const assetPanel = useGlobalAssetPanel();
  const workspace = useToolsWorkspaceState();
  const [saveRequest, setSaveRequest] = useState<CreationAssetSaveRequest | null>(null);
  const [showCatalog, setShowCatalog] = useState(false);

  const onToolsRoot = location === '/tools';
  const toolIdMatch = /^\/tools\/([^/?#]+)$/.exec(location);
  const routeToolId = toolIdMatch ? decodeURIComponent(toolIdMatch[1]) : null;
  const routeTool = findTool(routeToolId);
  const onTools = onToolsRoot || routeTool !== undefined;

  // 若从外部点击一级导航「工具」（/tools）且后台工具已打开文档，直接回到该工具（除非主动点了「全部工具」）。
  useEffect(() => {
    if (routeTool) {
      setShowCatalog(false);
      mountTool(routeTool.id);
    } else if (
      onToolsRoot &&
      !showCatalog &&
      workspace.activeToolId &&
      workspace.mountedToolIds.includes(workspace.activeToolId) &&
      (workspace.sessionByTool[workspace.activeToolId]?.docCount ?? 0) > 0
    ) {
      setLocation(`/tools/${encodeURIComponent(workspace.activeToolId)}`, { replace: true });
    }
  }, [onToolsRoot, routeTool, setLocation, showCatalog, workspace.activeToolId, workspace.mountedToolIds, workspace.sessionByTool]);

  const activeToolId = onTools && !showCatalog ? (routeTool?.id ?? null) : null;
  const registerBridge = assetPanel?.registerBridge;
  const openAssetPanel = assetPanel?.openPanel;

  const handleOpenCatalog = useCallback(() => {
    setShowCatalog(true);
    setLocation('/tools');
  }, [setLocation]);

  const handleSaveToAssetLibrary = useCallback((file: File, title: string) => {
    setSaveRequest({
      requestId: `pc_save_${Date.now()}`,
      kind: 'media',
      title,
      file,
      mediaKind: 'image',
    });
    openAssetPanel?.();
  }, [openAssetPanel]);

  // 位于 PhotoCraft 时向全局资产库面板注册双向桥接：从历史/素材库点选图片直接导入或置入。
  useEffect(() => {
    if (!registerBridge) return;
    if (activeToolId !== 'photocraft') {
      if (saveRequest) setSaveRequest(null);
      return;
    }
    registerBridge({
      saveRequest,
      onSaveRequestHandled: id => setSaveRequest(current => (current?.requestId === id ? null : current)),
      onHistoryReference: async (items: HistoryReference[], placeOnCanvas) => {
        const images = items.filter(item => item.kind === 'image');
        if (images.length === 0) {
          notify.info('PhotoCraft 仅支持导入图片素材');
          return;
        }
        for (const item of images) {
          const file = await item.read();
          const filename = file.name || 'image.png';
          const mime = file.type || 'image/png';
          const bytes = await file.arrayBuffer();
          enqueueToolHandoff('photocraft', {
            mode: placeOnCanvas ? 'place' : 'open',
            filename,
            mime,
            origin: { kind: 'library', itemId: filename, title: filename.replace(/\.[^.]+$/, '') || '素材' },
            loadBytes: async () => bytes,
          });
        }
        notify.info(placeOnCanvas ? '已置入当前 PhotoCraft 文档' : '已在 PhotoCraft 中打开');
      },
    });
    return () => registerBridge(null);
  }, [activeToolId, registerBridge, saveRequest]);

  // 使用 inert 阻止隐藏态下的 Tab 键盘焦点落入后台工具 iframe。
  const toolContainerRefs = useRef<Record<string, HTMLDivElement | null>>({});
  useEffect(() => {
    for (const id of workspace.mountedToolIds) {
      const el = toolContainerRefs.current[id];
      if (!el) continue;
      const isVisible = activeToolId === id;
      if (isVisible) el.removeAttribute('inert');
      else el.setAttribute('inert', '');
    }
  }, [activeToolId, workspace.mountedToolIds]);

  const showCatalogView = onTools && (!activeToolId || showCatalog);

  if (!onTools && workspace.mountedToolIds.length === 0) {
    return null;
  }

  return (
    <>
      {showCatalogView && (
        <div className="absolute inset-0 z-10 bg-background">
          <ToolsIndexPage />
        </div>
      )}

      {workspace.mountedToolIds.map(toolId => {
        const tool = findTool(toolId);
        if (!tool) return null;
        const visible = activeToolId === toolId;
        const NativeComponent = tool.Component;
        return (
          <div
            key={toolId}
            ref={node => { toolContainerRefs.current[toolId] = node; }}
            data-testid={`tool-keepalive-${toolId}`}
            data-tool-visible={visible ? 'true' : 'false'}
            aria-hidden={!visible}
            className={cn(
              'absolute inset-0 bg-background',
              visible ? 'visible z-10 pointer-events-auto' : 'invisible -z-10 pointer-events-none',
            )}
          >
            {tool.id === 'photocraft' ? (
              <PhotoCraftWorkbench
                active={visible}
                onSaveToAssetLibrary={handleSaveToAssetLibrary}
                onOpenCatalog={handleOpenCatalog}
              />
            ) : NativeComponent ? (
              <NativeComponent active={visible} />
            ) : null}
          </div>
        );
      })}
    </>
  );
}

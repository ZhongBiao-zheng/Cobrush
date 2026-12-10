import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'wouter';
import { markUnsavedChanges } from '@/api/connection';
import { fetchBuiltinToolsStatus, type BuiltinToolStatusItem } from '@/api/tools';
import { useGlobalAssetPanel } from '@/components/assets/AssetPanelContext';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import {
  BackIcon,
  CloseIcon,
  CollapseIcon,
  DownloadIcon,
  ExportFileIcon,
  FitScreenIcon,
  HelpIcon,
  LayersIcon,
  LoadingIcon,
  RetryIcon,
  WarningIcon,
} from '@/components/ui/icons';
import { isDesktopShell } from '@/lib/desktopShell';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';
import { useRegisterToolChrome, type ToolSidebarChrome, type ToolSidebarMenuItem } from '@/tools/ToolChromeContext';
import {
  setToolOrigin,
  setToolSessionState,
  takeToolHandoffs,
  unmountTool,
  useToolsWorkspaceState,
} from '@/tools/handoff';
import type { ToolHandoffOrigin, ToolHandoffPayload } from '@/tools/registry';
import {
  buildPhotoCraftThemePayload,
  watchTheme,
  type PhotoCraftHostThemePayload,
} from './cobrushToolTheme';
import {
  PhotoCraftExportBar,
  type CapturedPhotoCraftExport,
} from './PhotoCraftExportBar';
import { createBlankCanvasPng, type BlankCanvasFill } from './blankCanvas';
import { PhotoCraftQuickStart } from './PhotoCraftQuickStart';
import { PhotoCraftShortcutGuideDialog } from './PhotoCraftShortcutGuideDialog';

const WEBGL_PREF_KEY = 'atelier:photocraft:webgl';
const LARGE_FILE_WARN_BYTES = 30 * 1024 * 1024;

type HostWindow = Window & {
  __cobrushBuildPhotoCraftTheme?: () => PhotoCraftHostThemePayload;
};

function readWebglPref(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(WEBGL_PREF_KEY) === '1';
  } catch {
    return false;
  }
}

function writeWebglPref(enabled: boolean) {
  if (typeof window === 'undefined') return;
  try {
    if (enabled) window.localStorage.setItem(WEBGL_PREF_KEY, '1');
    else window.localStorage.removeItem(WEBGL_PREF_KEY);
  } catch {
    // 忽略受限存储环境。
  }
}

function originLabel(origin: ToolHandoffOrigin | null): string | null {
  if (!origin) return null;
  switch (origin.kind) {
    case 'canvas-image':
      return `画布节点 · ${origin.title}`;
    case 'canvas-layer-stack':
      return `图层节点 · ${origin.title}`;
    case 'studio':
      return `创作台 · ${origin.title}`;
    case 'library':
      return `资产库 · ${origin.title}`;
    case 'local':
      return origin.title ?? null;
  }
}

export interface PhotoCraftWorkbenchProps {
  active: boolean;
  onSaveToAssetLibrary: (file: File, title: string) => void;
  onOpenCatalog: () => void;
}

export function PhotoCraftWorkbench({
  active,
  onSaveToAssetLibrary,
  onOpenCatalog,
}: PhotoCraftWorkbenchProps) {
  const [, setLocation] = useLocation();
  const assetPanel = useGlobalAssetPanel();
  const workspace = useToolsWorkspaceState();
  const origin = workspace.originByTool.photocraft ?? null;
  const pendingCount = workspace.pendingByTool.photocraft?.length ?? 0;

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const readyRef = useRef(false);
  const prevDocCountRef = useRef(0);
  const [status, setStatus] = useState<BuiltinToolStatusItem | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusTick, setStatusTick] = useState(0);
  const [reloadKey, setReloadKey] = useState(0);
  const [webglFallback, setWebglFallback] = useState<boolean>(() => readWebglPref());
  const [interceptExports, setInterceptExports] = useState(true);
  const [iframeReady, setIframeReady] = useState(false);
  const [docCount, setDocCount] = useState(0);
  const [hasUnsaved, setHasUnsaved] = useState(false);
  const [emptyCardDismissed, setEmptyCardDismissed] = useState(false);
  const [quickActionBusy, setQuickActionBusy] = useState(false);
  const [stoppedDetail, setStoppedDetail] = useState<string | null>(null);
  const [captured, setCaptured] = useState<CapturedPhotoCraftExport | null>(null);
  const [confirmAction, setConfirmAction] = useState<'close' | 'reload' | null>(null);
  const [shortcutGuideOpen, setShortcutGuideOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(() => (
    typeof document !== 'undefined' && Boolean(document.fullscreenElement)
  ));
  const desktopShell = isDesktopShell();

  // 同步预写入当前 Cobrush 主题到 sessionStorage 并向同源 iframe 暴露构建器，消除首次启动闪烁。
  const syncThemeToFrame = useCallback(() => {
    const payload = buildPhotoCraftThemePayload();
    const frameWindow = iframeRef.current?.contentWindow;
    if (frameWindow) {
      frameWindow.postMessage(
        {
          type: 'cobrush:set-theme',
          dark: payload.dark,
          themeJson: payload.themeJson,
          cssVars: payload.cssVars,
        },
        window.location.origin,
      );
    }
  }, []);

  useEffect(() => {
    const host = window as HostWindow;
    host.__cobrushBuildPhotoCraftTheme = buildPhotoCraftThemePayload;
    buildPhotoCraftThemePayload();
    const stopWatch = watchTheme(() => {
      syncThemeToFrame();
    });
    return () => {
      stopWatch();
      if (host.__cobrushBuildPhotoCraftTheme === buildPhotoCraftThemePayload) {
        delete host.__cobrushBuildPhotoCraftTheme;
      }
    };
  }, [syncThemeToFrame]);

  const iframeSrc = useMemo(() => {
    const params = new URLSearchParams({ embed: 'cobrush' });
    if (webglFallback) params.set('webgl', '1');
    return `/builtin-tools/photocraft/?${params.toString()}`;
  }, [webglFallback]);

  useEffect(() => {
    const controller = new AbortController();
    setStatusError(null);
    void fetchBuiltinToolsStatus(controller.signal)
      .then(res => {
        if (!controller.signal.aborted) setStatus(res.tools.photocraft ?? null);
      })
      .catch(error => {
        if (!controller.signal.aborted) setStatusError(errorText(error));
      });
    return () => controller.abort();
  }, [statusTick]);

  // 仅当存在未保存画布改动时，通知连接层阻止热重启自动刷新；卸载或清空文档后立即解除。
  useEffect(() => {
    markUnsavedChanges('tool:photocraft', hasUnsaved);
    return () => markUnsavedChanges('tool:photocraft', false);
  }, [hasUnsaved]);

  // 同步文档数与未保存态到工具工作区状态（仅 docCount > 0 时在目录页显示「运行中」）。
  useEffect(() => {
    setToolSessionState('photocraft', { docCount, hasUnsaved });
  }, [docCount, hasUnsaved]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (typeof document === 'undefined') return;
    if (document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => {
        notify.error('退出全屏失败');
      });
      return;
    }
    const target = document.documentElement;
    if (typeof target.requestFullscreen !== 'function') {
      notify.info('当前浏览器环境不支持全屏切换');
      return;
    }
    void target.requestFullscreen().catch(() => {
      notify.error('进入全屏失败，请检查浏览器权限');
    });
  }, []);

  // 切离工具页时主动释放 iframe 焦点，避免后台截取画布或创作台快捷键。
  useEffect(() => {
    if (!active) {
      iframeRef.current?.blur();
    }
  }, [active]);

  const postOpenFileToFrame = useCallback(
    (name: string, mime: string, bytes: ArrayBuffer, nextOrigin?: ToolHandoffOrigin) => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow) return;
      if (bytes.byteLength >= LARGE_FILE_WARN_BYTES) {
        notify.info('图片体积较大，浏览器端编辑可能占用较多内存');
      }
      if (nextOrigin) setToolOrigin('photocraft', nextOrigin);
      frameWindow.postMessage(
        {
          type: 'cobrush:open-file',
          requestId: `quick_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          mode: 'open',
          name,
          mime,
          bytes,
        },
        window.location.origin,
        [bytes],
      );
    },
    [],
  );

  const handleQuickCreateBlank = useCallback(
    async (width: number, height: number, fill: BlankCanvasFill) => {
      if (quickActionBusy) return;
      setQuickActionBusy(true);
      try {
        const bytes = await createBlankCanvasPng(width, height, fill);
        postOpenFileToFrame(
          `未命名画布-${width}x${height}.png`,
          'image/png',
          bytes,
          { kind: 'local', title: `${width}×${height}` },
        );
      } catch (error) {
        notify.error(errorText(error, '新建空白画布失败'));
      } finally {
        setQuickActionBusy(false);
      }
    },
    [postOpenFileToFrame, quickActionBusy],
  );

  const handleQuickOpenLocalFile = useCallback(
    async (file: File) => {
      if (quickActionBusy) return;
      setQuickActionBusy(true);
      try {
        const bytes = await file.arrayBuffer();
        postOpenFileToFrame(
          file.name || 'image.png',
          file.type || 'application/octet-stream',
          bytes,
          { kind: 'local', title: file.name || '本地文件' },
        );
      } catch (error) {
        notify.error(errorText(error, `打开文件失败：${file.name}`));
      } finally {
        setQuickActionBusy(false);
      }
    },
    [postOpenFileToFrame, quickActionBusy],
  );

  const handleQuickPasteClipboard = useCallback(async () => {
    if (quickActionBusy) return;
    if (typeof navigator === 'undefined' || !navigator.clipboard?.read) {
      notify.info('当前浏览器不支持直接读取剪贴板，请使用 ⌘V / Ctrl+V 粘贴');
      return;
    }
    setQuickActionBusy(true);
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imgType = item.types.find(t => t.startsWith('image/'));
        if (!imgType) continue;
        const blob = await item.getType(imgType);
        const bytes = await blob.arrayBuffer();
        const ext = (imgType.split('/')[1] || 'png').replace('jpeg', 'jpg');
        postOpenFileToFrame(
          `剪贴板图像.${ext}`,
          imgType,
          bytes,
          { kind: 'local', title: '剪贴板图像' },
        );
        return;
      }
      notify.info('剪贴板中没有可用图片');
    } catch (error) {
      notify.error(errorText(error, '读取剪贴板失败，请检查权限或直接使用 ⌘V / Ctrl+V'));
    } finally {
      setQuickActionBusy(false);
    }
  }, [postOpenFileToFrame, quickActionBusy]);

  const sendHandoffToFrame = useCallback(async (item: ToolHandoffPayload) => {
    const frameWindow = iframeRef.current?.contentWindow;
    if (!frameWindow) return;
    try {
      const bytes = await item.loadBytes();
      if (bytes.byteLength >= LARGE_FILE_WARN_BYTES) {
        notify.info('图片体积较大，浏览器端编辑可能占用较多内存');
      }
      frameWindow.postMessage(
        {
          type: 'cobrush:open-file',
          requestId: item.id,
          mode: item.mode,
          name: item.filename,
          mime: item.mime,
          bytes,
        },
        window.location.origin,
        [bytes],
      );
    } catch (error) {
      notify.error(errorText(error, `发送到 PhotoCraft 失败：${item.filename}`));
    }
  }, []);

  const flushPending = useCallback(() => {
    if (!readyRef.current || !iframeRef.current?.contentWindow) return;
    const queued = takeToolHandoffs('photocraft');
    for (const item of queued) {
      void sendHandoffToFrame(item);
    }
  }, [sendHandoffToFrame]);

  useEffect(() => {
    if (pendingCount > 0 && iframeReady) {
      flushPending();
    }
  }, [pendingCount, iframeReady, flushPending]);

  useEffect(() => {
    const frameWindow = iframeRef.current?.contentWindow;
    if (frameWindow && iframeReady) {
      frameWindow.postMessage({ type: 'cobrush:set-intercept', enabled: interceptExports }, window.location.origin);
    }
  }, [interceptExports, iframeReady]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'photocraft:ready') {
        readyRef.current = true;
        setIframeReady(true);
        setStoppedDetail(null);
        iframeRef.current?.contentWindow?.postMessage(
          { type: 'cobrush:set-intercept', enabled: interceptExports },
          window.location.origin,
        );
        syncThemeToFrame();
        flushPending();
      } else if (data.type === 'photocraft:session-state') {
        const nextDocs = typeof data.docCount === 'number' && Number.isFinite(data.docCount)
          ? Math.max(0, Math.floor(data.docCount))
          : 0;
        const nextUnsaved = Boolean(data.hasUnsaved);
        if (prevDocCountRef.current > 0 && nextDocs === 0) {
          setEmptyCardDismissed(false);
        }
        prevDocCountRef.current = nextDocs;
        setDocCount(nextDocs);
        setHasUnsaved(nextUnsaved);
      } else if (data.type === 'photocraft:user-interact') {
        setEmptyCardDismissed(true);
      } else if (data.type === 'photocraft:stopped') {
        setStoppedDetail(typeof data.detail === 'string' && data.detail.trim() ? data.detail : 'WebAssembly 模块意外中止');
      } else if (data.type === 'photocraft:export' && data.bytes instanceof ArrayBuffer) {
        setCaptured({
          id: `exp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          name: typeof data.name === 'string' && data.name ? data.name : 'export.png',
          mime: typeof data.mime === 'string' && data.mime ? data.mime : 'application/octet-stream',
          size: typeof data.size === 'number' ? data.size : data.bytes.byteLength,
          bytes: data.bytes,
        });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [flushPending, interceptExports, syncThemeToFrame]);

  const doReload = useCallback((nextWebgl?: boolean) => {
    readyRef.current = false;
    prevDocCountRef.current = 0;
    setIframeReady(false);
    setStoppedDetail(null);
    setDocCount(0);
    setHasUnsaved(false);
    setEmptyCardDismissed(false);
    setToolSessionState('photocraft', { docCount: 0, hasUnsaved: false });
    setCaptured(null);
    if (typeof nextWebgl === 'boolean') {
      setWebglFallback(nextWebgl);
      writeWebglPref(nextWebgl);
    }
    setReloadKey(k => k + 1);
  }, []);

  const requestReload = useCallback(() => {
    if (hasUnsaved) setConfirmAction('reload');
    else doReload();
  }, [hasUnsaved, doReload]);

  const requestClose = useCallback(() => {
    if (hasUnsaved) setConfirmAction('close');
    else {
      markUnsavedChanges('tool:photocraft', false);
      unmountTool('photocraft');
      setLocation('/tools');
    }
  }, [hasUnsaved, setLocation]);

  const handleConfirm = () => {
    const action = confirmAction;
    setConfirmAction(null);
    if (action === 'reload') {
      doReload();
    } else if (action === 'close') {
      markUnsavedChanges('tool:photocraft', false);
      unmountTool('photocraft');
      setLocation('/tools');
    }
  };

  const originText = originLabel(origin);

  const sidebarChrome = useMemo<ToolSidebarChrome>(() => {
    const webOnlyItems: ToolSidebarMenuItem[] = desktopShell
      ? []
      : [
          {
            id: 'fullscreen',
            label: isFullscreen ? '退出全屏模式' : '进入全屏模式',
            icon: isFullscreen ? CollapseIcon : FitScreenIcon,
            onSelect: toggleFullscreen,
          },
          {
            id: 'shortcut-guide',
            label: '快捷键冲突说明',
            icon: HelpIcon,
            onSelect: () => setShortcutGuideOpen(true),
          },
        ];

    return {
      toolId: 'photocraft',
      title: 'PhotoCraft',
      version: status?.version ?? null,
      originText,
      onClearOrigin: originText ? () => setToolOrigin('photocraft', null) : undefined,
      actions: [
        {
          id: 'back-catalog',
          label: '全部工具',
          hint: docCount > 0 ? '返回全部工具（当前画布会在后台保持状态）' : '返回全部工具',
          icon: BackIcon,
          onClick: onOpenCatalog,
        },
        {
          id: 'export-mode',
          label: interceptExports ? '导出到 Cobrush' : '直接下载',
          hint: interceptExports
            ? '导出时由 Cobrush 接管回传画布/资产'
            : '导出时直接保存到本机下载目录',
          icon: interceptExports ? ExportFileIcon : DownloadIcon,
          active: interceptExports,
          onClick: () => setInterceptExports(prev => !prev),
        },
      ],
      menuLabel: 'PhotoCraft 更多选项',
      menuItems: [
        ...webOnlyItems,
        {
          id: 'render-mode',
          label: webglFallback ? '切回自动渲染（WebGPU 优先）' : '切换 WebGL2 兼容模式',
          separatorBefore: webOnlyItems.length > 0,
          onSelect: () => doReload(!webglFallback),
        },
        {
          id: 'reload',
          label: '重新加载',
          icon: RetryIcon,
          onSelect: requestReload,
        },
        {
          id: 'close',
          label: '关闭并释放内存',
          icon: CloseIcon,
          destructive: true,
          separatorBefore: true,
          onSelect: requestClose,
        },
      ],
    };
  }, [
    desktopShell,
    docCount,
    doReload,
    interceptExports,
    isFullscreen,
    onOpenCatalog,
    originText,
    requestClose,
    requestReload,
    status?.version,
    toggleFullscreen,
    webglFallback,
  ]);

  useRegisterToolChrome('photocraft', active ? sidebarChrome : null);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="photocraft-workbench">
      {captured && (
        <PhotoCraftExportBar
          captured={captured}
          origin={origin}
          lastCanvasProjectId={workspace.lastCanvasProjectId}
          onSaveToAssetLibrary={onSaveToAssetLibrary}
          onDismiss={() => setCaptured(null)}
        />
      )}

      <div className="relative min-h-0 flex-1 bg-background">
        {statusError && (
          <div className="flex h-full items-center justify-center p-6">
            <div className="flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-card p-6 text-center">
              <span className="inline-flex size-10 items-center justify-center rounded-lg bg-secondary text-destructive">
                <WarningIcon />
              </span>
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">读取内置工具状态失败</p>
                <p className="text-xs text-muted-foreground">{statusError}</p>
              </div>
              <Button size="sm" variant="outline" onClick={() => setStatusTick(t => t + 1)}>
                <RetryIcon />
                重试
              </Button>
            </div>
          </div>
        )}

        {!statusError && status && !status.ready && (
          <div className="flex h-full items-center justify-center p-6">
            <div className="flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-card p-6 text-center">
              <span className="inline-flex size-10 items-center justify-center rounded-lg bg-secondary text-muted-foreground">
                <LayersIcon />
              </span>
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">内置 PhotoCraft 资源尚未就绪</p>
                <p className="text-xs text-muted-foreground">
                  {status.missing_reason || '请运行 scripts/sync_builtin_tools.py 同步内置工具包后重试。'}
                </p>
              </div>
              <Button size="sm" variant="outline" onClick={() => setStatusTick(t => t + 1)}>
                <RetryIcon />
                重新检测
              </Button>
            </div>
          </div>
        )}

        {!statusError && !status && (
          <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
            <LoadingIcon className="animate-spin" />
            加载中…
          </div>
        )}

        {!statusError && status?.ready && (
          <>
            <iframe
              key={`${reloadKey}:${webglFallback ? 'webgl' : 'auto'}`}
              ref={iframeRef}
              src={iframeSrc}
              title="PhotoCraft"
              onLoad={syncThemeToFrame}
              allow="fullscreen; clipboard-read; clipboard-write"
              className="block h-full w-full border-0 bg-background"
            />
            {iframeReady && docCount === 0 && !stoppedDetail && (
              <PhotoCraftQuickStart
                dismissed={emptyCardDismissed}
                busy={quickActionBusy}
                canOpenAssetLibrary={Boolean(assetPanel)}
                onDismiss={() => setEmptyCardDismissed(true)}
                onRestore={() => setEmptyCardDismissed(false)}
                onCreateBlank={(w, h, fill) => void handleQuickCreateBlank(w, h, fill)}
                onOpenLocalFile={file => void handleQuickOpenLocalFile(file)}
                onOpenAssetLibrary={() => assetPanel?.openPanel()}
                onPasteClipboard={() => void handleQuickPasteClipboard()}
              />
            )}
            {stoppedDetail && (
              <div
                role="alert"
                className="absolute inset-0 z-20 flex items-center justify-center bg-scrim p-6 backdrop-blur-glass"
              >
                <div className="flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-card p-6 text-center">
                  <span className="inline-flex size-10 items-center justify-center rounded-lg bg-secondary text-destructive">
                    <WarningIcon />
                  </span>
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-foreground">PhotoCraft 运行中止</p>
                    <p className="text-xs text-muted-foreground">{stoppedDetail}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    {!webglFallback && (
                      <Button size="sm" onClick={() => doReload(true)}>
                        切到 WebGL2 重载
                      </Button>
                    )}
                    <Button size="sm" variant="outline" onClick={() => doReload()}>
                      <RetryIcon />
                      重新加载
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      <ConfirmDialog
        open={confirmAction !== null}
        variant="destructive"
        title={confirmAction === 'close' ? '关闭 PhotoCraft？' : '重新加载 PhotoCraft？'}
        message="未导出的图层与编辑进度将会丢失。"
        confirmText={confirmAction === 'close' ? '关闭并释放' : '重新加载'}
        onConfirm={handleConfirm}
        onCancel={() => setConfirmAction(null)}
      />

      {!desktopShell && (
        <PhotoCraftShortcutGuideDialog
          open={shortcutGuideOpen}
          onOpenChange={setShortcutGuideOpen}
          isFullscreen={isFullscreen}
          onToggleFullscreen={toggleFullscreen}
        />
      )}
    </div>
  );
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'wouter';
import { markUnsavedChanges } from '@/api/connection';
import { fetchBuiltinToolsStatus, type BuiltinToolStatusItem } from '@/api/tools';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import {
  BackIcon,
  CloseIcon,
  DownloadIcon,
  ExportFileIcon,
  LayersIcon,
  LoadingIcon,
  RetryIcon,
  WarningIcon,
} from '@/components/ui/icons';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';
import { useRegisterToolChrome, type ToolSidebarChrome } from '@/tools/ToolChromeContext';
import {
  setToolOrigin,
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
  const workspace = useToolsWorkspaceState();
  const origin = workspace.originByTool.photocraft ?? null;
  const pendingCount = workspace.pendingByTool.photocraft?.length ?? 0;

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const readyRef = useRef(false);
  const [status, setStatus] = useState<BuiltinToolStatusItem | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusTick, setStatusTick] = useState(0);
  const [reloadKey, setReloadKey] = useState(0);
  const [webglFallback, setWebglFallback] = useState<boolean>(() => readWebglPref());
  const [interceptExports, setInterceptExports] = useState(true);
  const [iframeReady, setIframeReady] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [stoppedDetail, setStoppedDetail] = useState<string | null>(null);
  const [captured, setCaptured] = useState<CapturedPhotoCraftExport | null>(null);
  const [confirmAction, setConfirmAction] = useState<'close' | 'reload' | null>(null);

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

  // 防服务热重启自动刷新清空未保存的 PhotoCraft 文档。
  useEffect(() => {
    markUnsavedChanges('tool:photocraft', dirty);
    return () => markUnsavedChanges('tool:photocraft', false);
  }, [dirty]);

  // 切离工具页时主动释放 iframe 焦点，避免后台截取画布或创作台快捷键。
  useEffect(() => {
    if (!active) {
      iframeRef.current?.blur();
    }
  }, [active]);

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
      setDirty(true);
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
      } else if (data.type === 'photocraft:activity') {
        setDirty(true);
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
    setIframeReady(false);
    setStoppedDetail(null);
    setDirty(false);
    setCaptured(null);
    if (typeof nextWebgl === 'boolean') {
      setWebglFallback(nextWebgl);
      writeWebglPref(nextWebgl);
    }
    setReloadKey(k => k + 1);
  }, []);

  const requestReload = useCallback(() => {
    if (dirty) setConfirmAction('reload');
    else doReload();
  }, [dirty, doReload]);

  const requestClose = useCallback(() => {
    if (dirty) setConfirmAction('close');
    else {
      unmountTool('photocraft');
      setLocation('/tools');
    }
  }, [dirty, setLocation]);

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

  const sidebarChrome = useMemo<ToolSidebarChrome>(() => ({
    toolId: 'photocraft',
    title: 'PhotoCraft',
    version: status?.version ?? null,
    originText,
    onClearOrigin: originText ? () => setToolOrigin('photocraft', null) : undefined,
    actions: [
      {
        id: 'back-catalog',
        label: '全部工具',
        hint: '返回全部工具（保持当前编辑在后台运行）',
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
      {
        id: 'render-mode',
        label: webglFallback ? '切回自动渲染（WebGPU 优先）' : '切换 WebGL2 兼容模式',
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
  }), [
    doReload,
    interceptExports,
    onOpenCatalog,
    originText,
    requestClose,
    requestReload,
    status?.version,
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
    </div>
  );
}

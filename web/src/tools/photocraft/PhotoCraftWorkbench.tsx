import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'wouter';
import { markUnsavedChanges } from '@/api/connection';
import { fetchBuiltinToolsStatus, type BuiltinToolStatusItem } from '@/api/tools';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  BackIcon,
  CloseIcon,
  DownloadIcon,
  ExportFileIcon,
  LayersIcon,
  LoadingIcon,
  MoreIcon,
  RetryIcon,
  WarningIcon,
} from '@/components/ui/icons';
import { Hint } from '@/components/ui/tooltip';
import { errorText } from '@/lib/errorText';
import { notify } from '@/lib/notify';
import {
  setToolOrigin,
  takeToolHandoffs,
  unmountTool,
  useToolsWorkspaceState,
} from '@/tools/handoff';
import type { ToolHandoffOrigin, ToolHandoffPayload } from '@/tools/registry';
import {
  PhotoCraftExportBar,
  type CapturedPhotoCraftExport,
} from './PhotoCraftExportBar';

const WEBGL_PREF_KEY = 'atelier:photocraft:webgl';
const LARGE_FILE_WARN_BYTES = 30 * 1024 * 1024;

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

  const iframeSrc = useMemo(() => {
    const query = webglFallback ? '?webgl' : '';
    return `/builtin-tools/photocraft/${query}`;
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
  }, [flushPending, interceptExports]);

  const doReload = (nextWebgl?: boolean) => {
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
  };

  const requestReload = () => {
    if (dirty) setConfirmAction('reload');
    else doReload();
  };

  const requestClose = () => {
    if (dirty) setConfirmAction('close');
    else {
      unmountTool('photocraft');
      setLocation('/tools');
    }
  };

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

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="photocraft-workbench">
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border bg-card px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Hint label="返回全部工具（保持当前编辑在后台运行）">
            <Button
              variant="ghost"
              size="sm"
              type="button"
              onClick={onOpenCatalog}
              className="gap-1.5 text-muted-foreground hover:text-foreground"
            >
              <BackIcon />
              全部工具
            </Button>
          </Hint>
          <span aria-hidden="true" className="h-4 w-px bg-border" />
          <div className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
            <LayersIcon size="sm" className="shrink-0 text-primary" />
            <span className="truncate">PhotoCraft</span>
            {status?.version && (
              <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 font-mono text-xs font-normal text-muted-foreground">
                v{status.version}
              </span>
            )}
          </div>
          {originText && (
            <div className="hidden min-w-0 items-center gap-1 rounded-full border border-border bg-secondary/70 px-2.5 py-0.5 text-xs text-muted-foreground sm:inline-flex">
              <span className="truncate">{originText}</span>
              <Button
                variant="ghost"
                size="icon"
                type="button"
                aria-label="清除来源关联"
                className="size-4 p-0 text-muted-foreground hover:text-foreground"
                onClick={() => setToolOrigin('photocraft', null)}
              >
                <CloseIcon size="sm" />
              </Button>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <Hint label={interceptExports ? 'PhotoCraft 导出时由 Cobrush 接管回传画布/资产' : 'PhotoCraft 导出时直接保存到本机下载目录'}>
            <Button
              variant="outline"
              size="sm"
              type="button"
              onClick={() => setInterceptExports(prev => !prev)}
              className="gap-1.5 text-xs"
            >
              {interceptExports ? <ExportFileIcon size="sm" /> : <DownloadIcon size="sm" />}
              {interceptExports ? '导出到 Cobrush' : '直接下载'}
            </Button>
          </Hint>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                type="button"
                aria-label="PhotoCraft 更多选项"
                className="size-8 text-muted-foreground hover:text-foreground"
              >
                <MoreIcon />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-44">
              <DropdownMenuItem onSelect={() => doReload(!webglFallback)}>
                {webglFallback ? '切回自动渲染（WebGPU 优先）' : '切换 WebGL2 兼容模式'}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={requestReload}>
                <RetryIcon />
                重新加载
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem destructive onSelect={requestClose}>
                <CloseIcon />
                关闭并释放内存
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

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
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <WarningIcon className="text-destructive" />
            <p className="text-sm text-foreground">读取内置工具状态失败</p>
            <p className="max-w-md text-xs text-muted-foreground">{statusError}</p>
            <Button size="sm" variant="outline" onClick={() => setStatusTick(t => t + 1)}>
              <RetryIcon />
              重试
            </Button>
          </div>
        )}

        {!statusError && status && !status.ready && (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <LayersIcon className="text-muted-foreground" />
            <p className="text-sm font-medium text-foreground">内置 PhotoCraft 资源尚未就绪</p>
            <p className="max-w-md text-xs text-muted-foreground">
              {status.missing_reason || '请运行 scripts/sync_builtin_tools.py 同步内置工具包后重试。'}
            </p>
            <Button size="sm" variant="outline" onClick={() => setStatusTick(t => t + 1)}>
              <RetryIcon />
              重新检测
            </Button>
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
              allow="fullscreen; clipboard-read; clipboard-write"
              className="block h-full w-full border-0"
            />
            {stoppedDetail && (
              <div
                role="alert"
                className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-background/95 p-6 text-center"
              >
                <WarningIcon className="text-destructive" />
                <p className="text-sm font-medium text-foreground">PhotoCraft 运行中止</p>
                <p className="max-w-md text-xs text-muted-foreground">{stoppedDetail}</p>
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

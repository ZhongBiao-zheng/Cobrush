import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'wouter';
import { listCanvasProjects } from '@/api/canvas';
import { markUnsavedChanges } from '@/api/connection';
import { fetchBuiltinToolsStatus, importCanvasPsd, type BuiltinToolStatusItem } from '@/api/tools';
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
import { setSharedStudioInput } from '@/pages/sharedStudioInput';
import type { CanvasProject } from '@/schema/canvas';
import { addImageFileToCanvasProject, replaceImageOnCanvasNode } from '@/tools/canvasTransfer';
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
import { PhotoCraftMenuBar, type PhotoCraftBusyAction } from './PhotoCraftMenuBar';
import {
  EMPTY_PHOTOCRAFT_SESSION,
  parseMenuTreeJson,
  parseSessionState,
  type PhotoCraftRpcResult,
  type PhotoCraftSessionState,
  type PhotoCraftTopMenu,
} from './photocraftProtocol';
import { PhotoCraftQuickStart } from './PhotoCraftQuickStart';
import { PhotoCraftShortcutGuideDialog } from './PhotoCraftShortcutGuideDialog';

const WEBGL_PREF_KEY = 'atelier:photocraft:webgl';
const LARGE_FILE_WARN_BYTES = 30 * 1024 * 1024;
const RPC_TIMEOUT_MS = 15_000;

type HostWindow = Window & {
  __cobrushBuildPhotoCraftTheme?: () => PhotoCraftHostThemePayload;
};

interface PendingRpc {
  resolve: (result: PhotoCraftRpcResult) => void;
  reject: (error: Error) => void;
  timer: number;
}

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

function stripExtension(name: string): string {
  return name.replace(/\.[^.]+$/, '').trim() || name;
}

function triggerFileDownload(file: File) {
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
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
  const rpcSeqRef = useRef(0);
  const rpcPendingRef = useRef<Map<string, PendingRpc>>(new Map());
  const [status, setStatus] = useState<BuiltinToolStatusItem | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusTick, setStatusTick] = useState(0);
  const [reloadKey, setReloadKey] = useState(0);
  const [webglFallback, setWebglFallback] = useState<boolean>(() => readWebglPref());
  const [interceptExports, setInterceptExports] = useState(true);
  const [iframeReady, setIframeReady] = useState(false);
  const [session, setSession] = useState<PhotoCraftSessionState>(EMPTY_PHOTOCRAFT_SESSION);
  const [menus, setMenus] = useState<PhotoCraftTopMenu[]>([]);
  const [canvasProjects, setCanvasProjects] = useState<CanvasProject[]>([]);
  const [quickActionBusy, setQuickActionBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<PhotoCraftBusyAction>(null);
  const [stoppedDetail, setStoppedDetail] = useState<string | null>(null);
  const [captured, setCaptured] = useState<CapturedPhotoCraftExport | null>(null);
  const [confirmAction, setConfirmAction] = useState<'close' | 'reload' | null>(null);
  const [shortcutGuideOpen, setShortcutGuideOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(() => (
    typeof document !== 'undefined' && Boolean(document.fullscreenElement)
  ));
  const desktopShell = isDesktopShell();

  const rejectAllPendingRpcs = useCallback((reason: string) => {
    for (const [, entry] of rpcPendingRef.current) {
      window.clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    rpcPendingRef.current.clear();
  }, []);

  useEffect(() => () => rejectAllPendingRpcs('PhotoCraft 已卸载'), [rejectAllPendingRpcs]);

  const callRpc = useCallback(
    (
      action: string,
      payload: Record<string, unknown> = {},
      transfer?: Transferable[],
    ): Promise<PhotoCraftRpcResult> => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow) {
        return Promise.reject(new Error('PhotoCraft 尚未就绪'));
      }
      const requestId = `rpc_${Date.now()}_${++rpcSeqRef.current}`;
      return new Promise<PhotoCraftRpcResult>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          rpcPendingRef.current.delete(requestId);
          reject(new Error(`PhotoCraft 操作超时（${action}）`));
        }, RPC_TIMEOUT_MS);
        rpcPendingRef.current.set(requestId, { resolve, reject, timer });
        const message = { type: 'cobrush:rpc', requestId, action, ...payload };
        if (transfer && transfer.length > 0) {
          frameWindow.postMessage(message, window.location.origin, transfer);
        } else {
          frameWindow.postMessage(message, window.location.origin);
        }
      });
    },
    [],
  );

  const focusCanvas = useCallback(() => {
    iframeRef.current?.focus();
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'cobrush:focus-canvas' },
      window.location.origin,
    );
  }, []);

  const runCommand = useCallback(
    (id: string, params?: unknown) => {
      const payload: Record<string, unknown> = { id };
      if (params !== undefined && params !== null) {
        payload.paramsJson = JSON.stringify(params);
      }
      void callRpc('run-command', payload).catch(() => {
        // 菜单命令本身会在 WASM 帧循环执行；忽略旧版无回执场景的超时噪音。
      });
    },
    [callRpc],
  );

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
    const params = new URLSearchParams({ embed: 'cobrush', host_menu: '1' });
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

  const refreshCanvasProjects = useCallback(() => {
    void listCanvasProjects(true)
      .then(list => { if (Array.isArray(list)) setCanvasProjects(list); })
      .catch(() => { /* 保持已有列表 */ });
  }, []);

  useEffect(() => {
    if (active && session.docCount > 0) {
      refreshCanvasProjects();
    }
  }, [active, session.docCount, refreshCanvasProjects]);

  const orderedCanvasProjects = useMemo(() => {
    const lastId = workspace.lastCanvasProjectId;
    if (!lastId) return canvasProjects;
    const preferred = canvasProjects.find(p => p.project_id === lastId);
    if (!preferred) return canvasProjects;
    return [preferred, ...canvasProjects.filter(p => p.project_id !== lastId)];
  }, [canvasProjects, workspace.lastCanvasProjectId]);

  // 仅当存在未保存画布改动时，通知连接层阻止热重启自动刷新；卸载或清空文档后立即解除。
  useEffect(() => {
    markUnsavedChanges('tool:photocraft', session.hasUnsaved);
    return () => markUnsavedChanges('tool:photocraft', false);
  }, [session.hasUnsaved]);

  // 同步文档数与未保存态到工具工作区状态（仅 docCount > 0 时在目录页显示「运行中」）。
  useEffect(() => {
    setToolSessionState('photocraft', {
      docCount: session.docCount,
      hasUnsaved: session.hasUnsaved,
    });
  }, [session.docCount, session.hasUnsaved]);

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

  const handleQuickNewDocument = useCallback(() => {
    runCommand('file.new');
    focusCanvas();
  }, [runCommand, focusCanvas]);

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
      runCommand('file.newFromClipboard');
      focusCanvas();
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
  }, [focusCanvas, postOpenFileToFrame, quickActionBusy, runCommand]);

  const exportFromPhotoCraft = useCallback(
    async (kind: 'png' | 'psd'): Promise<File> => {
      const action = kind === 'psd' ? 'export-psd' : 'export-snapshot';
      const result = await callRpc(action);
      if (!(result.bytes instanceof ArrayBuffer)) {
        throw new Error(result.error || '未能从 PhotoCraft 获取导出字节');
      }
      const fallbackName = `${session.activeDocName || 'photocraft'}.${kind}`;
      const filename = result.name || fallbackName;
      const mime = result.mime || (kind === 'psd' ? 'image/vnd.adobe.photoshop' : 'image/png');
      return new File([result.bytes], filename, { type: mime });
    },
    [callRpc, session.activeDocName],
  );

  const runBusyExport = useCallback(
    async (key: Exclude<PhotoCraftBusyAction, null>, fn: () => Promise<void>) => {
      if (busyAction !== null) return;
      setBusyAction(key);
      try {
        await fn();
      } catch (error) {
        notify.error(errorText(error));
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction],
  );

  const handleExportPsdDirect = useCallback(() => {
    void runBusyExport('psd', async () => {
      const file = await exportFromPhotoCraft('psd');
      triggerFileDownload(file);
      notify.info(`已导出 ${file.name}`);
    });
  }, [exportFromPhotoCraft, runBusyExport]);

  const handleSaveToOriginDirect = useCallback(() => {
    if (origin?.kind === 'canvas-layer-stack') {
      void runBusyExport('save-origin', async () => {
        const file = await exportFromPhotoCraft('psd');
        await importCanvasPsd(origin.projectId, file, { replaceNodeId: origin.nodeId });
        notify.info(`已更新图层节点「${origin.title}」与无损 PSD`);
      });
      return;
    }
    if (origin?.kind === 'canvas-image') {
      void runBusyExport('save-origin', async () => {
        const file = await exportFromPhotoCraft('png');
        await replaceImageOnCanvasNode(origin.projectId, origin.nodeId, file);
        notify.info(`已替换画布节点「${origin.title}」`);
      });
    }
  }, [exportFromPhotoCraft, origin, runBusyExport]);

  const handleInsertNearOriginDirect = useCallback(() => {
    if (origin?.kind !== 'canvas-image') return;
    void runBusyExport('insert-near', async () => {
      const file = await exportFromPhotoCraft('png');
      await addImageFileToCanvasProject(origin.projectId, file, {
        title: stripExtension(file.name),
        nearNodeId: origin.nodeId,
      });
      notify.info('已在来源节点旁新建图片节点');
    });
  }, [exportFromPhotoCraft, origin, runBusyExport]);

  const handleSendToCanvasProjectDirect = useCallback(
    (project: CanvasProject) => {
      void runBusyExport('send-canvas', async () => {
        const file = await exportFromPhotoCraft('png');
        await addImageFileToCanvasProject(project.project_id, file, {
          title: stripExtension(file.name),
        });
        notify.info(`已发送到画布「${project.name}」`);
      });
    },
    [exportFromPhotoCraft, runBusyExport],
  );

  const handleSaveToAssetLibraryDirect = useCallback(() => {
    void runBusyExport('save-asset', async () => {
      const file = await exportFromPhotoCraft('png');
      onSaveToAssetLibrary(file, stripExtension(file.name));
    });
  }, [exportFromPhotoCraft, onSaveToAssetLibrary, runBusyExport]);

  const handleSendToStudioDirect = useCallback(() => {
    void runBusyExport('send-studio', async () => {
      const file = await exportFromPhotoCraft('png');
      setSharedStudioInput({
        kind: 'reference',
        file,
        title: stripExtension(file.name),
      });
      notify.info('已将图片发到创作台参考槽');
      setLocation('/studio');
    });
  }, [exportFromPhotoCraft, runBusyExport, setLocation]);

  const handleExportPngLocalDirect = useCallback(() => {
    void runBusyExport('export-png', async () => {
      const file = await exportFromPhotoCraft('png');
      triggerFileDownload(file);
      notify.info(`已开始下载 ${file.name}`);
    });
  }, [exportFromPhotoCraft, runBusyExport]);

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
        void callRpc('get-menus').catch(() => { /* 旧包或自动推送场景忽略 */ });
      } else if (data.type === 'photocraft:session-state') {
        setSession(parseSessionState(data as Record<string, unknown>));
      } else if (data.type === 'photocraft:menu-tree') {
        const parsed = parseMenuTreeJson((data as Record<string, unknown>).menusJson);
        if (parsed.length > 0) {
          setMenus(parsed);
        }
      } else if (data.type === 'photocraft:rpc-result') {
        const requestId = typeof data.requestId === 'string' ? data.requestId : '';
        const pending = rpcPendingRef.current.get(requestId);
        if (!pending) return;
        rpcPendingRef.current.delete(requestId);
        window.clearTimeout(pending.timer);
        if (data.ok) {
          pending.resolve({
            ok: true,
            name: typeof data.name === 'string' ? data.name : undefined,
            mime: typeof data.mime === 'string' ? data.mime : undefined,
            size: typeof data.size === 'number' ? data.size : undefined,
            bytes: data.bytes instanceof ArrayBuffer ? data.bytes : undefined,
          });
        } else {
          pending.reject(new Error(typeof data.error === 'string' && data.error ? data.error : 'PhotoCraft 操作失败'));
        }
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
  }, [callRpc, flushPending, interceptExports, syncThemeToFrame]);

  const doReload = useCallback((nextWebgl?: boolean) => {
    readyRef.current = false;
    rejectAllPendingRpcs('PhotoCraft 正在重新加载');
    setIframeReady(false);
    setStoppedDetail(null);
    setSession(EMPTY_PHOTOCRAFT_SESSION);
    setMenus([]);
    setToolSessionState('photocraft', { docCount: 0, hasUnsaved: false });
    setCaptured(null);
    if (typeof nextWebgl === 'boolean') {
      setWebglFallback(nextWebgl);
      writeWebglPref(nextWebgl);
    }
    setReloadKey(k => k + 1);
  }, [rejectAllPendingRpcs]);

  const requestReload = useCallback(() => {
    if (session.hasUnsaved) setConfirmAction('reload');
    else doReload();
  }, [session.hasUnsaved, doReload]);

  const requestClose = useCallback(() => {
    if (session.hasUnsaved) setConfirmAction('close');
    else {
      markUnsavedChanges('tool:photocraft', false);
      unmountTool('photocraft');
      setLocation('/tools');
    }
  }, [session.hasUnsaved, setLocation]);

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
          hint: session.docCount > 0 ? '返回全部工具（当前画布会在后台保持状态）' : '返回全部工具',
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
    doReload,
    interceptExports,
    isFullscreen,
    onOpenCatalog,
    originText,
    requestClose,
    requestReload,
    session.docCount,
    status?.version,
    toggleFullscreen,
    webglFallback,
  ]);

  useRegisterToolChrome('photocraft', active ? sidebarChrome : null);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="photocraft-workbench">
      {!statusError && status?.ready && (
        <PhotoCraftMenuBar
          menus={menus}
          iframeReady={iframeReady}
          version={status.version}
          session={session}
          origin={origin}
          originText={originText}
          canvasProjects={orderedCanvasProjects}
          assetPanelOpen={assetPanel?.activeOpen ?? false}
          canOpenAssetPanel={Boolean(assetPanel)}
          busyAction={busyAction}
          desktopShell={desktopShell}
          isFullscreen={isFullscreen}
          interceptExports={interceptExports}
          webglFallback={webglFallback}
          onOpenCatalog={onOpenCatalog}
          onClearOrigin={() => setToolOrigin('photocraft', null)}
          onRunCommand={runCommand}
          onFocusCanvas={focusCanvas}
          onToggleAssetPanel={() => assetPanel?.toggle()}
          onRefreshCanvasProjects={refreshCanvasProjects}
          onExportPsd={handleExportPsdDirect}
          onSaveToOrigin={handleSaveToOriginDirect}
          onInsertNearOrigin={handleInsertNearOriginDirect}
          onSendToCanvasProject={handleSendToCanvasProjectDirect}
          onSaveToAssetLibrary={handleSaveToAssetLibraryDirect}
          onSendToStudio={handleSendToStudioDirect}
          onExportPngLocal={handleExportPngLocalDirect}
          onToggleFullscreen={toggleFullscreen}
          onOpenShortcutGuide={() => setShortcutGuideOpen(true)}
          onToggleInterceptExports={() => setInterceptExports(prev => !prev)}
          onToggleWebglFallback={() => doReload(!webglFallback)}
          onReload={requestReload}
          onCloseTool={requestClose}
        />
      )}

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
            {iframeReady && session.docCount === 0 && !session.modalOpen && !stoppedDetail && (
              <PhotoCraftQuickStart
                busy={quickActionBusy}
                canOpenAssetLibrary={Boolean(assetPanel)}
                onNewDocument={handleQuickNewDocument}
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

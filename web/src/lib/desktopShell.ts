/**
 * 桌面外壳（docs/contracts/desktop-shell.md）。外壳在页面加载前给 <html> 写 data-shell /
 * data-titlebar，并只向本页主框架提供 window.atelierShell.setTheme。拖动窗口由 tokens.css 的
 * app-region 声明交给系统。浏览器里全部是空操作。
 */
import type { Theme } from './theme';

/** 外壳的系统菜单「设置…」等入口：detail.path 是站内路径。 */
export const DESKTOP_NAVIGATE_EVENT = 'atelier:navigate';

/** 交给外壳拖出的文件：页面自己取回的内容（外壳主进程请求本机服务会被同源校验拒绝）。 */
export interface ShellDragFile { name: string; type: string; data: ArrayBuffer }

/** 设置 → 存储里外壳负责的部分：下载目录与客户端内核缓存。 */
export interface ShellStorageInfo {
  downloadDir: string;
  /** 用户改过下载目录且它现在能用。 */
  downloadDirCustom: boolean;
  /** 改过的下载目录不存在或不可写，正回落到系统「下载」。 */
  downloadDirMissing: boolean;
  /** 客户端网页缓存字节数；读不到时 null。 */
  cacheBytes: number | null;
}

/** 外壳的存储接口；新外壳才有，旧外壳与浏览器里设置不显示「存储」页。 */
export interface ShellStorage {
  storage: () => Promise<ShellStorageInfo>;
  chooseFolder: (title: string) => Promise<string | null>;
  chooseDownloadDir: () => Promise<ShellStorageInfo>;
  resetDownloadDir: () => Promise<ShellStorageInfo>;
  /** 清网页缓存、着色器、Service Worker 与 Cache Storage，返回清掉的字节数。 */
  clearCache: () => Promise<number>;
  /** 在访达 / 资源管理器里打开数据目录、项目目录（数据目录下的 canvases）或下载目录；路径由外壳自己解析。 */
  revealFolder: (kind: 'data' | 'projects' | 'downloads') => Promise<boolean>;
}

type ShellBridge = {
  setTheme: (theme: Theme) => void;
  openLog?: () => void;
  showDownload?: (id: string) => void;
  startDrag?: (file: ShellDragFile) => void;
} & Partial<ShellStorage>;

function shell(): ShellBridge | null {
  if (typeof document === 'undefined' || !document.documentElement.dataset.shell) return null;
  return (window as unknown as { atelierShell?: ShellBridge }).atelierShell ?? null;
}

/** 当前是否运行在 Cobrush Electron 桌面壳内（浏览器标签页返回 false）。 */
export function isDesktopShell(): boolean {
  return typeof document !== 'undefined' && Boolean(document.documentElement.dataset.shell);
}

/** 外壳记下页面的深浅色，下次启动的窗口底色与加载页跟着走，浅色用户不再先闪一下暗色。 */
export function syncShellTheme(theme: Theme) {
  shell()?.setTheme(theme);
}

/** 桌面版打开服务日志；浏览器里与旧外壳没有这个接口，返回 null（调用方据此不显示按钮）。 */
export function shellLogOpener(): (() => void) | null {
  const open = shell()?.openLog;
  return open ? () => open() : null;
}

/** 桌面版在访达 / 资源管理器里定位存进「下载」的文件（id 来自下载事件）；浏览器与旧外壳返回 null。 */
export function shellDownloadRevealer(): ((id: string) => void) | null {
  const show = shell()?.showDownload;
  return show ? (id) => show(id) : null;
}

/** 桌面版把文件拖到其他应用（外壳写临时文件后交给系统拖动）；浏览器与旧外壳返回 null。 */
export function shellFileDragger(): ((file: ShellDragFile) => void) | null {
  const start = shell()?.startDrag;
  return start ? (file) => start(file) : null;
}

/** 桌面版的存储接口；浏览器与旧外壳返回 null（设置里不出现「存储」页）。 */
export function shellStorage(): ShellStorage | null {
  const bridge = shell();
  if (!bridge?.storage || !bridge.chooseFolder || !bridge.chooseDownloadDir || !bridge.resetDownloadDir
      || !bridge.clearCache || !bridge.revealFolder) return null;
  return bridge as ShellStorage;
}

/** 只接受站内路径，避免事件被用来导航到别处。 */
export function desktopNavigatePath(event: Event): string | null {
  const path = (event as CustomEvent<{ path?: unknown }>).detail?.path;
  return typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') ? path : null;
}

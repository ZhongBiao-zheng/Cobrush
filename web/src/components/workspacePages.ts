import { prefetchPrimaryTab } from '@/api/pageCache';
import { readStudioView } from '@/pages/studioDraft';

export const loadHome = () => import('@/pages/Home').then(m => ({ default: m.Home }));
export const loadStudio = () => import('@/pages/Studio').then(m => ({ default: m.Studio }));
export const loadCanvasProjectIndex = () => import('@/pages/CanvasProjectIndex').then(m => ({ default: m.CanvasProjectIndex }));
export const loadCanvasEditor = () => import('@/pages/CanvasEditor').then(m => ({ default: m.CanvasEditor }));
export const loadConsoleLayout = () => import('@/pages/settings/ConsoleLayout').then(m => ({ default: m.ConsoleLayout }));
export const loadToolsWorkspaceHost = () => import('@/tools/ToolsWorkspaceHost').then(m => ({ default: m.ToolsWorkspaceHost }));

/** 握手期间只加载目标页代码。带用户数据的请求等连接和引导完成后再发。 */
export function preloadPage(path: string) {
  const load = path === '/' ? loadHome
    : path === '/studio' ? loadStudio
    : path === '/canvas' ? loadCanvasProjectIndex
    : path.startsWith('/canvas/') ? loadCanvasEditor
    : path === '/tools' || path.startsWith('/tools/') ? loadToolsWorkspaceHost
    : path === '/settings' || path.startsWith('/settings/') ? loadConsoleLayout
    : null;
  if (load) void load().catch(() => undefined);
  if (path === '/studio') void import('@/components/studio/RoundList').catch(() => undefined);
}

/** 顶栏与侧栏共用，按指针进入或键盘聚焦的目标预取。 */
export function navigationPrefetch(path: string) {
  const prepare = () => {
    if (import.meta.env.MODE === 'test' || window.location.pathname === path) return;
    preloadPage(path);
    prefetchPrimaryTab(path, path === '/studio' ? readStudioView().activeSessionId : null);
  };
  return { onPointerEnter: prepare, onFocus: prepare };
}

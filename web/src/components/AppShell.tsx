import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, LayoutGroup, motion } from 'motion/react';
import { animate, clearOnFinish, MOTION_DURATION, MOTION_EASE, MOTION_SPRING, motionAvailable, prefersReducedMotion, useAnimateOnChange } from '@/lib/motion';
import { Link, Redirect, Route, Switch, useLocation } from 'wouter';
import { AiIcon, CanvasIcon, DarkModeIcon, HomeIcon, LibraryIcon, LightModeIcon, SettingsIcon, SidebarLeftIcon, ToolsIcon } from '@/components/ui/icons';
import { ToolChromeProvider, useToolChrome } from '@/tools/ToolChromeContext';
import { findTool, focusedToolForLocation } from '@/tools/registry';
import { rememberLastCanvasProject } from '@/tools/handoff';
import { AssetPanelProvider, useGlobalAssetPanel } from '@/components/assets/AssetPanelContext';
import { AppSidebar, SHELL_MODE_SPRING, SIDEBAR_COLLAPSED_WIDTH } from '@/components/AppSidebar';
import { SidePanelMotion } from '@/components/ui/side-panel-motion';
import { notify } from '@/lib/notify';
import { useNavMode } from '@/lib/navMode';
import { cn } from '@/lib/utils';

import { AtelierMark } from '@/components/AtelierMark';
import { TeamShareReminder, type TeamShareReminderHandle } from '@/components/team/TeamShareReminder';
import { DesktopDownloadNotice } from '@/components/DesktopDownloadNotice';
import { Toaster } from '@/components/ui/sonner';
import { useSSE } from '@/hooks/useSSE';
import { HISTORY_JOB_FINISHED, HISTORY_RECONNECTED } from '@/api/history';
import { canvasProjects, galleryRecent, invalidateStudioJobsCache } from '@/api/pageCache';
import { publishGatewayTask, publishGatewayConnected } from '@/api/gatewayEvents';
import { loadCanvasEditor, loadCanvasProjectIndex, loadConsoleLayout, loadHome, loadStudio, loadToolsWorkspaceHost, navigationPrefetch } from './workspacePages';
import { remoteCanvasTransport } from '@/pages/canvas/canvasTransport';
import { rememberCreativeLocation } from '@/pages/settings/creativeLocation';
import { setTheme, useTheme, type Theme } from '@/lib/theme';
import { SwapIcon } from '@/components/ui/swap-icon';
import { AnnouncementHost } from '@/components/AnnouncementDialog';
import { OnboardingHost } from '@/components/OnboardingHost';
import { UpdateButton, UpdateProvider } from '@/components/UpdateControl';
import { Button } from '@/components/ui/button';
import { Hint } from '@/components/ui/tooltip';
import { DESKTOP_NAVIGATE_EVENT, desktopNavigatePath } from '@/lib/desktopShell';

const loadAssetPanel = () => import('@/components/assets/AssetPanel').then(m => ({ default: m.AssetPanel }));

const Home = lazy(loadHome);
const Studio = lazy(loadStudio);
const CanvasProjectIndex = lazy(loadCanvasProjectIndex);
const CanvasEditor = lazy(loadCanvasEditor);
const ConsoleLayout = lazy(loadConsoleLayout);
const ToolsWorkspaceHost = lazy(loadToolsWorkspaceHost);
const AssetPanel = lazy(loadAssetPanel);

// 组件样例页只在 dev 存在，生产构建整段摇掉
const Kit = import.meta.env.DEV ? lazy(() => import('@/pages/Kit').then(m => ({ default: m.Kit }))) : null;

/** 深浅主题切换：图标显示目的地（暗色显太阳 = 点了去浅色） */
function ThemeToggle() {
  const theme = useTheme();
  const next: Theme = theme === 'dark' ? 'light' : 'dark';
  const label = next === 'light' ? '切换到浅色主题' : '切换到深色主题';
  return (
    <Hint label={label}><Button variant="bare"
      type="button"
      aria-label={label}
      onClick={() => setTheme(next)}
      className="inline-flex h-10 w-10 items-center justify-center rounded-full bg-glass backdrop-blur-glass text-muted-foreground transition-colors hover:bg-secondary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      <SwapIcon swapKey={theme}>{theme === 'dark' ? <LightModeIcon size="lg" aria-hidden /> : <DarkModeIcon size="lg" aria-hidden />}</SwapIcon>
    </Button></Hint>
  );
}

const NAV_TABS: { to: string; label: string; icon: typeof HomeIcon }[] = [
  { to: '/', label: '主页', icon: HomeIcon },
  { to: '/studio', label: '创作台', icon: AiIcon },
  { to: '/canvas', label: '画布', icon: CanvasIcon },
  { to: '/tools', label: '工具', icon: ToolsIcon },
];

/** 选中药丸：tab 之间靠 layoutId 滑动；进出控制台（没有选中项）时淡入、150ms 淡出。
 *  custom = 这一刻是否没有任何选中项：只有「全部取消选中」才淡出，换 tab 时旧药丸直接交给新药丸滑走。 */
const PILL_VARIANTS = {
  hidden: { opacity: 0 },
  shown: { opacity: 1 },
  gone: (noneActive: boolean) => ({ opacity: 0, transition: { duration: noneActive ? MOTION_DURATION.fast : 0, ease: MOTION_EASE.subtle } }),
};

function useDesktopTitlebarOverlay(): boolean {
  const read = () => typeof document !== 'undefined' && document.documentElement.dataset.titlebar === 'overlay';
  const [overlay, setOverlay] = useState(read);
  useEffect(() => {
    setOverlay(read());
    if (typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(() => setOverlay(read()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-titlebar', 'data-shell'] });
    return () => observer.disconnect();
  }, []);
  return overlay;
}

function NavTab({ to, label, isActive, fromNone, noneActive, icon: Icon, badge = 0, navSpring, enteringFromSidebar = false }: { to: string; label: string; isActive: boolean; fromNone: boolean; noneActive: boolean; icon: typeof HomeIcon; badge?: number; navSpring: typeof MOTION_SPRING.snappy | typeof SHELL_MODE_SPRING; enteringFromSidebar?: boolean }) {
  const animated = motionAvailable() && !prefersReducedMotion();
  // 锁定挂载瞬间的「来自侧边栏」标志：避免飞行中途触发重渲染把延迟过渡提前打断成 0ms 硬闪。
  const fromSidebarRef = useRef(enteringFromSidebar);
  const revealLabel = animated && fromSidebarRef.current;
  return (
    <Link
      href={to}
      {...navigationPrefetch(to)}
      aria-current={isActive ? 'page' : undefined}
      aria-label={badge > 0 ? `${label}，${badge} 个待批准` : undefined}
      className={[
        // 透明壳 + isolate 自成层叠上下文：选中态玻璃药丸是底层 motion 元素，文字常驻其上
        'relative isolate h-9 md:h-10 inline-flex shrink-0 items-center gap-1.5 md:gap-2 rounded-full px-2 sm:px-3 md:px-5 text-xs md:text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
        isActive ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
      ].join(' ')}
    >
      <AnimatePresence custom={noneActive}>
      {isActive && (
        // magic-move：共享 layoutId 的药丸在 tab 间切换与顶栏↔侧栏切换时由 motion 自动 FLIP 移动；
        // 玻璃质感 + 锥形金属环（.nav-active-ring）随药丸一起移动
        <motion.span
          key="pill"
          layoutId="nav-active-pill"
          aria-hidden
          data-testid="nav-active-indicator"
          // 定位走 className：framer-motion 会吞掉 style 里的 position/inset（它自管 layout 元素的盒定位），
          // 但不碰 className；.nav-active-ring 已去掉 position，absolute 不再被覆盖，稳定铺满整颗 tab
          className="absolute inset-0 -z-10 rounded-full border border-input bg-glass nav-tab-glass nav-active-ring backdrop-blur-glass"
          variants={PILL_VARIANTS}
          initial={fromNone ? 'hidden' : false}
          animate="shown"
          exit="gone"
          transition={{ ...navSpring, opacity: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
        />
      )}
      </AnimatePresence>
      <motion.span
        layoutId={animated ? `nav-icon-${to}` : undefined}
        layout={animated ? 'position' : false}
        transition={SHELL_MODE_SPRING}
        className="inline-flex shrink-0 items-center justify-center"
      >
        <Icon size="lg" />
      </motion.span>
      <motion.span
        data-testid={`nav-label-${to}`}
        initial={revealLabel ? { opacity: 0, x: -6 } : false}
        animate={{ opacity: 1, x: 0 }}
        transition={revealLabel ? { delay: 0.14, duration: MOTION_DURATION.base, ease: MOTION_EASE.out } : { duration: 0 }}
        className="inline-flex items-center gap-1 whitespace-nowrap"
      >
        {label}
        {badge > 0 && <span aria-hidden className="ml-0.5 rounded-full bg-primary px-1.5 text-xs leading-4 text-primary-foreground">{badge}</span>}
      </motion.span>
    </Link>
  );
}

export function AppShell({ latestRelease = null, runtimeMode = 'source' }: { latestRelease?: string | null; runtimeMode?: 'source' | 'bundle' }) {
  return (
    <UpdateProvider latestRelease={latestRelease} runtimeMode={runtimeMode}>
      <AssetPanelProvider>
        <ToolChromeProvider>
          <AppShellContent />
        </ToolChromeProvider>
      </AssetPanelProvider>
    </UpdateProvider>
  );
}

function AppShellContent() {
  const [path, setLocation] = useLocation();
  // wouter 匹配时忽略大小写和尾斜线，保活页面的显隐判断也要一致。动态的项目 ID 和供应商别名保持原样。
  const loc = path.startsWith('//') ? '/' : path.replace(/\/+$/, '')
    .replace(/^\/(?:studio|canvas|(?:settings|tools)(?:\/[^/]+)?)(?=\/|$)/i, part => part.toLowerCase()) || '/';
  // useLocation 已做过 URL 解码。损坏的转义或字面量 % 不能再解码一次。
  const localProjectId = /^\/canvas\/([a-z0-9-]+)$/.exec(loc)?.[1];
  const assetPanel = useGlobalAssetPanel();
  const toolChrome = useToolChrome();
  const focusedTool = focusedToolForLocation(loc);
  const { mode: navMode, preferredMode, canUseSidebar, forcedSidebar, toggleMode } = useNavMode({
    forceSidebar: focusedTool !== null,
  });
  const desktopTitlebarOverlay = useDesktopTitlebarOverlay();
  const sidebarMode = navMode === 'sidebar';
  const sidebarDesktopTitlebar = sidebarMode && desktopTitlebarOverlay;
  // 只有用户从顶栏手动切入侧边模式时，才在挂载首拍抑制悬停立刻弹开（指针正停在左上角切换钮上）。
  const switchedByUserRef = useRef(false);
  const prevNavModeRef = useRef(navMode);
  const justChangedNavMode = prevNavModeRef.current !== navMode;
  useEffect(() => { prevNavModeRef.current = navMode; }, [navMode]);
  const handleToggleNavMode = () => {
    if (forcedSidebar) return;
    switchedByUserRef.current = navMode === 'top';
    toggleMode();
  };
  useEffect(() => {
    if (!sidebarMode) switchedByUserRef.current = false;
  }, [sidebarMode]);
  const onStudio = loc === '/studio';
  const onCanvas = loc.startsWith('/canvas');
  const onCanvasIndex = loc === '/canvas';
  const onTools = loc === '/tools' || loc.startsWith('/tools/');
  const onHome = loc === '/';
  // 顶层高频工作区懒挂载 + 后台保活（同 ToolsWorkspaceHost 机制），再次切页 0ms 零卸载重绘。
  const [visitedTabs, setVisitedTabs] = useState(() => ({
    home: onHome,
    studio: onStudio,
    canvas: onCanvasIndex,
    tools: onTools,
  }));
  useEffect(() => {
    setVisitedTabs(prev => {
      const home = prev.home || onHome;
      const studio = prev.studio || onStudio;
      const canvas = prev.canvas || onCanvasIndex;
      const tools = prev.tools || onTools;
      if (home === prev.home && studio === prev.studio && canvas === prev.canvas && tools === prev.tools) return prev;
      return { home, studio, canvas, tools };
    });
  }, [onHome, onStudio, onCanvasIndex, onTools]);
  const handleOpenCanvasProject = useCallback(
    (projectId: string) => {
      canvasProjects.invalidate();
      setLocation(`/canvas/${encodeURIComponent(projectId)}`);
    },
    [setLocation],
  );
  const homePaneRef = useRef<HTMLDivElement>(null);
  const studioPaneRef = useRef<HTMLDivElement>(null);
  const canvasPaneRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const toggleInert = (el: HTMLDivElement | null, visible: boolean) => {
      if (!el) return;
      if (visible) el.removeAttribute('inert');
      else el.setAttribute('inert', '');
    };
    toggleInert(homePaneRef.current, onHome);
    toggleInert(studioPaneRef.current, onStudio);
    toggleInert(canvasPaneRef.current, onCanvasIndex);
  }, [onHome, onStudio, onCanvasIndex, visitedTabs]);
  useEffect(() => {
    rememberCreativeLocation(loc + window.location.search);
    if (localProjectId && localProjectId !== 'shared') {
      rememberLastCanvasProject(localProjectId);
    }
  }, [loc, localProjectId]);
  useEffect(() => {
    const navigate = (event: Event) => {
      const path = desktopNavigatePath(event);
      if (path) setLocation(path);
    };
    window.addEventListener(DESKTOP_NAVIGATE_EVENT, navigate);
    return () => window.removeEventListener(DESKTOP_NAVIGATE_EVENT, navigate);
  }, [setLocation]);
  useEffect(() => {
    // 桌面版窗口失焦：<html> 写 data-window-inactive，顶栏降对比度（tokens.css）。焦点进了插件 iframe 不算失焦，
    // blur 之后等一拍用 document.hasFocus() 判。浏览器里没有 data-shell，不监听。
    const root = document.documentElement;
    if (!root.dataset.shell) return;
    let timer: number | undefined;
    const sync = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => root.toggleAttribute('data-window-inactive', !document.hasFocus()), 0);
    };
    window.addEventListener('blur', sync);
    window.addEventListener('focus', sync);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('blur', sync);
      window.removeEventListener('focus', sync);
      root.removeAttribute('data-window-inactive');
    };
  }, []);
  const onSettings = loc.startsWith('/settings');
  const immersiveCanvas = /^\/canvas\/(?:shared\/[^/]+\/)?[^/]+$/.test(loc);
  // 首页、创作台、画布列表与工具均在各自保活容器内滚动；外层仅控制台需要独立滚动槽。
  const pageOwnsScroll = onHome || onStudio || onCanvasIndex || onTools;
  const activeIndex = onHome ? 0 : onStudio ? 1 : onCanvas ? 2 : onTools ? 3 : -1;
  // 从「没有选中项」（控制台）回到某个 tab：药丸淡入，而不是凭空出现。
  const previousActive = useRef(activeIndex);
  const fromNone = previousActive.current === -1 && activeIndex !== -1;
  useEffect(() => { previousActive.current = activeIndex; }, [activeIndex]);
  const reminderRef = useRef<TeamShareReminderHandle>(null);
  // 全壳唯一一条 SSE（服务端每会话限 4 条）：顺带把团队库变更交给分享提醒，重连时让它重取显示名。
  useSSE({
    onTeamLibraryChanged: event => reminderRef.current?.notify(event),
    // 生成历史开着时，画布或创作台刚出的结果要直接出现在顶部。
    onJobChanged: ({ status }) => {
      if (status === 'done' || status === 'partial') {
        galleryRecent.invalidate();
        invalidateStudioJobsCache();
        window.dispatchEvent(new Event(HISTORY_JOB_FINISHED));
      }
    },
    onGatewayTask: publishGatewayTask,
    onConnect: reconnected => {
      reminderRef.current?.refreshProfile();
      publishGatewayConnected();
      // 断线期间完成的任务收不到事件：重连后让历史面板整表重载。
      if (reconnected) {
        galleryRecent.invalidate();
        invalidateStudioJobsCache();
        window.dispatchEvent(new Event(HISTORY_RECONNECTED));
      }
    },
  });

  const ContentTag = onSettings ? 'div' : 'main';
  // 顶层工作区（主页 / 创作台 / 画布列表 / 工具）之间走零延迟单帧切换；仅进出沉浸式画布或设置页保留 150ms 柔和淡入。
  const contentRef = useRef<HTMLElement>(null);
  const area = immersiveCanvas ? 'immersive' : onSettings ? 'settings' : 'workspace';
  useAnimateOnChange(area, () => {
    const content = contentRef.current;
    if (content) clearOnFinish(animate(content, { opacity: [0, 1] }, { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle }), content, ['opacity']);
  }, { keepWhenReduced: true });
  const toastTopOffset = sidebarMode && !immersiveCanvas ? (sidebarDesktopTitlebar ? 52 : 16) : 96;
  const useInsetFrame = sidebarMode && !onSettings;
  const animatedShell = motionAvailable() && !prefersReducedMotion();
  const shellTransition = animatedShell ? SHELL_MODE_SPRING : { duration: 0 };
  const navPillSpring = justChangedNavMode ? SHELL_MODE_SPRING : MOTION_SPRING.snappy;
  const topTrackHeight = immersiveCanvas
    ? (sidebarDesktopTitlebar ? 40 : 0)
    : sidebarMode
      ? (sidebarDesktopTitlebar ? 40 : 0)
      : canUseSidebar
        ? 80
        : 'auto';
  return (
    <LayoutGroup id="app-shell-nav">
    <div
      data-nav-mode={navMode}
      className={cn(
        'flex h-screen flex-col overflow-hidden text-foreground transition-[background-color] duration-300 ease-out',
        sidebarMode ? 'app-rail-surface' : 'bg-background',
      )}
    >
      {/* 顶栏高度轨道：桌面端切换顶栏↔侧边时 80px ↔ 0px（或 40px）平滑折展，消除内容区单帧 80px 上下硬跳。 */}
      <motion.div
        initial={false}
        animate={{ height: topTrackHeight }}
        transition={shellTransition}
        className={cn(
          'relative z-30 shrink-0',
          sidebarMode && !sidebarDesktopTitlebar && 'pointer-events-none overflow-hidden',
        )}
      >
        {!sidebarMode && !immersiveCanvas && <header data-app-header="" className="sticky top-0 z-30 shrink-0">
          {/* 桌面版隐藏了系统标题栏：顶栏空白处拖动窗口、双击缩放（tokens.css 的 app-region）；浏览器里没有作用。
              md 起单行 80px（控制台侧栏按这个高度算）：md–lg 导航夹在品牌与右侧按钮之间，lg 起整页居中。
              左内边距锁定 8px（pl-2）+ 40×40px 切换钮，与侧边栏顶行（x=8, y=20, 40×40px）严丝合缝，切换零位移。 */}
          <div className="app-titlebar mx-auto grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 px-3 py-2 md:h-20 md:grid-cols-[auto_minmax(0,1fr)_auto] md:pl-2 md:pr-4 md:py-0 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] lg:gap-4 lg:pl-2 lg:pr-8">
            <div className="flex shrink-0 items-center gap-2 justify-self-start">
              {canUseSidebar && (
                <motion.span
                  layoutId={animatedShell ? 'shell-nav-toggle' : undefined}
                  layout={animatedShell ? 'position' : false}
                  transition={SHELL_MODE_SPRING}
                  className="hidden shrink-0 md:inline-flex"
                >
                  <Hint label="切换到侧边模式">
                    <Button
                      variant="ghost"
                      size="icon"
                      type="button"
                      data-testid="nav-mode-toggle"
                      aria-label="切换到侧边模式"
                      aria-pressed="false"
                      onClick={handleToggleNavMode}
                      className="inline-flex size-10 shrink-0 items-center justify-center rounded-md border-0 text-muted-foreground transition-colors hover:border-transparent hover:bg-secondary/60 hover:text-foreground hover:backdrop-blur-none"
                    >
                      <SidebarLeftIcon size="md" aria-hidden />
                    </Button>
                  </Hint>
                </motion.span>
              )}
              <motion.div
                initial={animatedShell && justChangedNavMode ? { opacity: 0, x: -6 } : false}
                animate={{ opacity: 1, x: 0 }}
                transition={{ delay: animatedShell && justChangedNavMode ? 0.08 : 0, duration: MOTION_DURATION.base, ease: MOTION_EASE.out }}
              >
                <Link href="/" {...navigationPrefetch('/')} className="flex shrink-0 items-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary rounded-sm">
                  <AtelierMark />
                  <span className="brand-wordmark font-display text-2xl">Cobrush</span>
                </Link>
              </motion.div>
            </div>
            <nav className="order-last col-span-2 flex min-w-0 items-center justify-center gap-1 max-md:overflow-x-auto no-scrollbar px-2 md:order-none md:col-span-1 md:overflow-visible lg:gap-3 lg:px-3">
              {NAV_TABS.map((t, i) => (
                <NavTab key={t.to} to={t.to} label={t.label} isActive={activeIndex === i} fromNone={fromNone} noneActive={activeIndex === -1} icon={t.icon} navSpring={navPillSpring} enteringFromSidebar={animatedShell && justChangedNavMode} />
              ))}
            </nav>
            <motion.div
              initial={animatedShell && justChangedNavMode ? { opacity: 0, y: -4 } : false}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: animatedShell && justChangedNavMode ? 0.08 : 0, duration: MOTION_DURATION.base, ease: MOTION_EASE.out }}
              className="flex min-w-0 shrink-0 items-center justify-end gap-1 sm:gap-2"
            >
              <UpdateButton />
              {assetPanel && (
                <Hint label="资产库">
                  <Button
                    variant="ghost"
                    type="button"
                    aria-label="打开创作资产"
                    aria-expanded={assetPanel.activeOpen}
                    onClick={assetPanel.toggle}
                    className={[
                      'h-10 w-10 rounded-full bg-glass p-0 backdrop-blur-glass transition-[color,background-color,box-shadow] hover:bg-secondary/60 hover:text-foreground',
                      assetPanel.activeOpen ? 'text-foreground ring-1 ring-border' : 'text-muted-foreground',
                    ].join(' ')}
                  >
                    <LibraryIcon size="lg" aria-hidden />
                  </Button>
                </Hint>
              )}
              <ThemeToggle />
              <Hint label="设置"><Link
                href="/settings/providers"
                {...navigationPrefetch('/settings/providers')}
                aria-label="设置"
                className={[
                  'relative inline-flex h-10 w-10 items-center justify-center rounded-full bg-glass backdrop-blur-glass transition-[color,background-color,box-shadow] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                  onSettings ? 'text-foreground ring-1 ring-border' : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground',
                ].join(' ')}
              >
                <SettingsIcon size="lg" aria-hidden />
              </Link></Hint>
            </motion.div>
          </div>
          <UpdateButton mobile />
        </header>}

        {/* 桌面壳侧边模式：保留 40px 极窄标题拖动条承载系统红绿灯 / Windows 窗口按钮与切换入口。 */}
        {sidebarDesktopTitlebar && (
          <header data-app-header="" className="app-rail-surface sticky top-0 z-30 shrink-0">
            <div className="app-titlebar app-sidebar-titlebar flex h-10 items-center gap-2 px-3">
              <motion.span
                layoutId={animatedShell ? 'shell-nav-toggle' : undefined}
                layout={animatedShell ? 'position' : false}
                transition={SHELL_MODE_SPRING}
                className="inline-flex shrink-0"
              >
                <Hint label={forcedSidebar ? (preferredMode === 'top' ? '专注工具期间保持侧边模式，离开后恢复顶栏' : '专注工具期间保持侧边模式') : '切换到顶栏模式'}>
                  <span className="inline-flex">
                    <Button
                      variant="ghost"
                      size="icon"
                      type="button"
                      data-testid="nav-mode-toggle"
                      aria-label={forcedSidebar ? '专注工具期间保持侧边模式' : '切换到顶栏模式'}
                      aria-pressed="true"
                      disabled={forcedSidebar}
                      onClick={handleToggleNavMode}
                      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border-0 text-foreground hover:border-transparent hover:bg-secondary/60 hover:backdrop-blur-none disabled:opacity-50"
                    >
                      <SidebarLeftIcon size="md" aria-hidden />
                    </Button>
                  </span>
                </Hint>
              </motion.span>
              <Link href="/" {...navigationPrefetch('/')} className="flex shrink-0 items-center gap-1.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
                <AtelierMark size="sm" />
                <span className="font-display text-base">Cobrush</span>
              </Link>
            </div>
          </header>
        )}
      </motion.div>

      {/* 不在此层写 overflow-hidden（由最外层 h-screen 统一裁切视口边界），避免顶栏↔侧栏跨区飞行的 layoutId 图标在交界处被裁断。 */}
      <div className="relative flex min-h-0 flex-1">
        {/* 左轨平滑占位：顶栏 ↔ 侧边切换时 0px ↔ 56px 连续滑动，侧栏悬停展开时保持恒定 56px 确保 0px 重排。 */}
        <motion.div
          aria-hidden
          initial={false}
          animate={{ width: sidebarMode ? SIDEBAR_COLLAPSED_WIDTH : 0 }}
          transition={shellTransition}
          className="shrink-0"
        />
        {sidebarMode && (
          <AppSidebar
            items={NAV_TABS}
            activeIndex={activeIndex}
            onSettings={onSettings}
            hasDesktopTitlebar={sidebarDesktopTitlebar}
            insetFrame={useInsetFrame}
            initialLocked={switchedByUserRef.current}
            navModeLocked={forcedSidebar}
            preferredNavMode={preferredMode}
            toolChrome={toolChrome}
            onToggleMode={handleToggleNavMode}
            assetPanelOpen={assetPanel?.activeOpen ?? false}
            onToggleAssetPanel={assetPanel?.toggle}
          />
        )}

        {/* stable-scroll：本壳是首页/工坊的真·滚动容器，固定滚动槽避免滚动条增删改内宽 → 列宽 → w-full 图高 → 墙高的自激抽搐环（见 scrollbar-gutter-feedback-loop memory）。
            侧边圆角画框模式下左缘及左上/左下圆角由 AppSidebar 动态内凹圆角统一绘制，本容器只画上/右/下边框与右侧圆角，杜绝双层半透明叠加与展开直角割裂。 */}
        <ContentTag
          ref={contentRef as React.RefObject<HTMLDivElement>}
          data-testid="app-content-frame"
          className={cn(
            'relative min-w-0 flex-1 min-h-0 transition-[margin,border-radius,border-color] duration-300 ease-out',
            immersiveCanvas || pageOwnsScroll ? 'overflow-hidden' : 'overflow-y-auto stable-scroll',
            useInsetFrame
              ? cn('m-2 ml-0 rounded-r-xl border-y border-r border-border bg-background', sidebarDesktopTitlebar && 'mt-0')
              : 'm-0 rounded-none border-0',
          )}
        >
          <Switch>
            {/* Redirect 只在挂载时执行。规范化后仍可能是无效链接，要让目标路由自己的跳转重新挂载。 */}
            {path !== loc && <Route key={path}><Redirect to={loc + window.location.search + window.location.hash} replace /></Route>}
            <Route path="/">{() => null}</Route>
            <Route path="/studio">{() => null}</Route>
            <Route path="/canvas/shared/:peerKey/:projectId">{params => (
              <Suspense fallback={null}>
                <CanvasEditor key={params.peerKey + '/' + params.projectId} projectId={params.projectId}
                  transport={remoteCanvasTransport(params.peerKey)}
                  onBack={() => setLocation('/canvas?view=shared')}
                  onSwitchProject={projectId => setLocation(`/canvas/${encodeURIComponent(projectId)}`)} />
              </Suspense>
            )}</Route>
            <Route path="/canvas/:projectId">{() => !localProjectId ? <Redirect to="/canvas" replace /> : (
              <Suspense fallback={null}>
                <CanvasEditor
                  key={localProjectId}
                  projectId={localProjectId}
                  onBack={() => setLocation('/canvas')}
                  onSwitchProject={projectId => setLocation(`/canvas/${encodeURIComponent(projectId)}`)}
                />
              </Suspense>
            )}</Route>
            <Route path="/canvas">{() => null}</Route>
            <Route path="/tools">{() => null}</Route>
            <Route path="/tools/:toolId">{params => findTool(params.toolId) ? null : <Redirect to="/tools" replace />}</Route>
            <Route path="/settings">{() => <Redirect to="/settings/providers" replace />}</Route>
            <Route path="/settings/:page">{() => <Suspense fallback={null}><ConsoleLayout /></Suspense>}</Route>
            <Route path="/settings/providers/:alias">{() => <Suspense fallback={null}><ConsoleLayout /></Suspense>}</Route>
            {Kit && <Route path="/kit">{() => <Suspense fallback={null}><Kit /></Suspense>}</Route>}
            <Route>
              <Redirect to="/" replace />
            </Route>
          </Switch>
          {(onHome || visitedTabs.home) && (
            <div
              ref={homePaneRef}
              aria-hidden={!onHome}
              className={onHome
                ? 'stable-scroll relative h-full w-full overflow-y-auto'
                : 'pointer-events-none invisible absolute inset-0 -z-10 overflow-hidden'}
            >
              <Suspense fallback={null}><Home active={onHome} /></Suspense>
            </div>
          )}
          {(onStudio || visitedTabs.studio) && (
            <div
              ref={studioPaneRef}
              aria-hidden={!onStudio}
              className={onStudio
                ? 'relative h-full w-full overflow-hidden'
                : 'pointer-events-none invisible absolute inset-0 -z-10 overflow-hidden'}
            >
              <Suspense fallback={null}><Studio active={onStudio} /></Suspense>
            </div>
          )}
          {(onCanvasIndex || visitedTabs.canvas) && (
            <div
              ref={canvasPaneRef}
              aria-hidden={!onCanvasIndex}
              className={onCanvasIndex
                ? 'relative h-full w-full overflow-hidden'
                : 'pointer-events-none invisible absolute inset-0 -z-10 overflow-hidden'}
            >
              <Suspense fallback={null}>
                <CanvasProjectIndex
                  active={onCanvasIndex}
                  onOpenProject={handleOpenCanvasProject}
                />
              </Suspense>
            </div>
          )}
          {(onTools || visitedTabs.tools) && (
            <Suspense fallback={null}>
              <ToolsWorkspaceHost location={loc} />
            </Suspense>
          )}
        </ContentTag>
      </div>
      {/* 全局资产库侧边栏：首页、画布列表、设置页由 AppShell 托管；创作台与沉浸式画布使用带上下文回填的实例。 */}
      <AnimatePresence>
        {/* 首页分包还没注册参考图接收器时，保留打开意图，避免「用作参考」落到空处理器。 */}
        {!immersiveCanvas && !onStudio && assetPanel?.open && (!onHome || assetPanel.bridge) && (
          <SidePanelMotion key="global-assets">
            <Suspense fallback={null}>
              <AssetPanel
                key={assetPanel.mountKey}
                openLibrary={assetPanel.bridge?.openLibrary}
                saveRequest={assetPanel.bridge?.saveRequest}
                onSaveRequestHandled={assetPanel.bridge?.onSaveRequestHandled}
                onSubject={assetPanel.bridge?.onSubject}
                onClose={() => {
                  assetPanel.closePanel();
                  assetPanel.bridge?.onCloseExtra?.();
                }}
                onHistoryReference={assetPanel.bridge?.onHistoryReference ?? (async () => {
                  notify.info('请进入首页、创作台、画布或工具使用素材');
                })}
              />
            </Suspense>
          </SidePanelMotion>
        )}
      </AnimatePresence>
      {/* 窗口按钮旁的拖动把手，只在桌面版显示（沉浸式画布没有顶栏时靠它移动窗口）。 */}
      <div aria-hidden className="desktop-window-handle" />
      <Toaster topOffset={toastTopOffset} />
      <TeamShareReminder ref={reminderRef} />
      <DesktopDownloadNotice />
      <AnnouncementHost />
      <OnboardingHost />
    </div>
    </LayoutGroup>
  );
}

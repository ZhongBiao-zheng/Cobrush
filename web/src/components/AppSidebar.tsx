import { Fragment, useCallback, useEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent } from 'react';
import { animate, motion, useMotionValue, useTransform } from 'motion/react';
import { Link } from 'wouter';
import {
  CloseIcon,
  DarkModeIcon,
  LayersIcon,
  LibraryIcon,
  LightModeIcon,
  MoreIcon,
  SettingsIcon,
  SidebarLeftIcon,
  type AppIcon,
} from '@/components/ui/icons';
import { AtelierMark } from '@/components/AtelierMark';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { SwapIcon } from '@/components/ui/swap-icon';
import { Hint } from '@/components/ui/tooltip';
import { UpdateButton } from '@/components/UpdateControl';
import { MOTION_DURATION, MOTION_EASE, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import type { NavMode } from '@/lib/navMode';
import { setTheme, useTheme, type Theme } from '@/lib/theme';
import { cn } from '@/lib/utils';
import type { ToolSidebarChrome } from '@/tools/ToolChromeContext';

export const SIDEBAR_COLLAPSED_WIDTH = 56;
export const SIDEBAR_EXPANDED_WIDTH = 224;
const SIDEBAR_TRAVEL_PX = SIDEBAR_EXPANDED_WIDTH - SIDEBAR_COLLAPSED_WIDTH;
/** 经阶段 0 画布工具栏横扫实测确定：80ms 可拦截 40ms 快速经过，同时刻意悬停保持跟手。 */
export const SIDEBAR_HOVER_ENTRY_MS = 80;
export const SIDEBAR_HOVER_EXIT_MS = 120;
/** 点击导航项收起后的冷却期，防止展开宽度缩回经过指针坐标时意外触发二次展开。 */
export const SIDEBAR_CLICK_COOLDOWN_MS = 300;

/** 苹果级无回弹流体弹簧：展开柔和长收尾，收起略利落，中途反向自然承接当前速度。 */
export const SIDEBAR_OPEN_SPRING = { type: 'spring', visualDuration: 0.34, bounce: 0 } as const;
export const SIDEBAR_CLOSE_SPRING = { type: 'spring', visualDuration: 0.28, bounce: 0 } as const;
/** 顶栏 ↔ 侧边整壳切换弹簧：大跨度空间变换用 360ms 无回弹弹簧，让视线稳定追踪元素落位。 */
export const SHELL_MODE_SPRING = { type: 'spring', visualDuration: 0.36, bounce: 0 } as const;

/** 与 rounded-xl（--radius-xl = 20px）一致的动态内凹圆角过渡块：
 *  随抽屉右缘同步 GPU 平移，无缝连接上下外框与内容画框发丝边，展开/收起全程不产生 90° 直角与 T 字接缝。 */
function ConcaveCornerFillet({ position }: { position: 'top' | 'bottom' }) {
  const isTop = position === 'top';
  // 向左、向外各多出 1px 覆盖，避免非整数缩放（如 1.125x / 1.25x）出现亚像素亮缝。
  const fillPath = isTop
    ? 'M -1 -1 L 20 -1 L 20 0.5 A 19.5 19.5 0 0 0 0.5 20 L -1 20 Z'
    : 'M -1 21 L 20 21 L 20 19.5 A 19.5 19.5 0 0 1 0.5 0 L -1 0 Z';
  const strokePath = isTop
    ? 'M 20 0.5 A 19.5 19.5 0 0 0 0.5 20'
    : 'M 0.5 0 A 19.5 19.5 0 0 0 20 19.5';
  return (
    <svg
      aria-hidden
      width="20"
      height="20"
      viewBox="0 0 20 20"
      overflow="visible"
      className="app-rail-surface-fill pointer-events-none block shrink-0"
    >
      <path d={fillPath} fill="currentColor" />
      <path d={strokePath} fill="none" stroke="var(--border)" strokeWidth="1" />
    </svg>
  );
}

export interface SidebarNavItem {
  to: string;
  label: string;
  icon: AppIcon;
  badge?: number;
}

export interface AppSidebarProps {
  items: readonly SidebarNavItem[];
  activeIndex: number;
  onSettings: boolean;
  changelogUnread: boolean;
  /** 桌面壳 overlay 模式下，切换钮与品牌名位于顶部 40px 极窄标题条，侧栏不再重复渲染顶部切换行。 */
  hasDesktopTitlebar: boolean;
  /** 内容区是否使用圆角内嵌画框（首页 / 创作台 / 画布为 true；控制台自带内层圆角面板为 false）。 */
  insetFrame: boolean;
  /** 从顶栏刚切入侧边模式时设为 true，指针移出侧栏前抑制立刻弹开，并放开飞行裁剪。 */
  initialLocked?: boolean;
  /** 专注工具激活期间临时锁定侧边模式，离开工具后自动恢复用户原模式。 */
  navModeLocked?: boolean;
  preferredNavMode?: NavMode;
  /** 当前专注工具向左侧窄轨注册的上下文操作（0px 额外副顶栏）。 */
  toolChrome?: ToolSidebarChrome | null;
  onToggleMode: () => void;
  assetPanelOpen?: boolean;
  onToggleAssetPanel?: () => void;
}

export function AppSidebar({
  items,
  activeIndex,
  onSettings,
  changelogUnread,
  hasDesktopTitlebar,
  insetFrame,
  initialLocked = false,
  navModeLocked = false,
  preferredNavMode = 'sidebar',
  toolChrome = null,
  onToggleMode,
  assetPanelOpen = false,
  onToggleAssetPanel,
}: AppSidebarProps) {
  const theme = useTheme();
  const nextTheme: Theme = theme === 'dark' ? 'light' : 'dark';
  const themeLabel = nextTheme === 'light' ? '切换到浅色主题' : '切换到深色主题';
  const settingsHref = changelogUnread ? '/settings/preferences#updates' : '/settings/providers';
  const settingsLabel = changelogUnread ? '设置（有未读更新日志）' : '设置';

  const [expanded, setExpanded] = useState(false);
  const [toolMenuOpen, setToolMenuOpen] = useState(false);

  const asideRef = useRef<HTMLElement>(null);
  const pointerInsideRef = useRef(false);
  const toolMenuOpenRef = useRef(false);
  const pointerLockedRef = useRef(initialLocked);
  const cooldownUntilRef = useRef(initialLocked ? Date.now() + SIDEBAR_CLICK_COOLDOWN_MS : 0);
  const entryTimerRef = useRef<number | undefined>();
  const exitTimerRef = useRef<number | undefined>();

  useEffect(() => {
    toolMenuOpenRef.current = toolMenuOpen;
  }, [toolMenuOpen]);

  // 切离专注工具时确保浮层菜单关闭。
  useEffect(() => {
    if (!toolChrome) setToolMenuOpen(false);
  }, [toolChrome]);

  // 单一进度源（0 收起 ↔ 1 展开）：同时驱动抽屉 GPU 位移、动态内凹圆角、行宽同步与文字微移淡入，零相位漂移。
  const progress = useMotionValue(0);
  const railWidth = useTransform(progress, [0, 1], [SIDEBAR_COLLAPSED_WIDTH, SIDEBAR_EXPANDED_WIDTH]);
  const slabX = useTransform(progress, [0, 1], [0, SIDEBAR_TRAVEL_PX]);
  const labelOpacity = useTransform(progress, [0.24, 0.78], [0, 1]);
  const labelX = useTransform(progress, [0.16, 0.86], [-8, 0]);

  const animated = motionAvailable() && !prefersReducedMotion();

  useEffect(() => {
    if (!animated) {
      progress.jump(expanded ? 1 : 0);
      return;
    }
    const controls = animate(
      progress,
      expanded ? 1 : 0,
      expanded ? SIDEBAR_OPEN_SPRING : SIDEBAR_CLOSE_SPRING,
    );
    return () => controls.stop();
  }, [animated, expanded, progress]);

  const clearTimers = useCallback(() => {
    window.clearTimeout(entryTimerRef.current);
    window.clearTimeout(exitTimerRef.current);
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  const collapseWithLock = useCallback(() => {
    clearTimers();
    pointerLockedRef.current = true;
    cooldownUntilRef.current = Date.now() + SIDEBAR_CLICK_COOLDOWN_MS;
    setExpanded(false);
  }, [clearTimers]);

  const handlePointerEnter = useCallback((event: PointerEvent<HTMLElement>) => {
    if (event.pointerType === 'touch') return;
    pointerInsideRef.current = true;
    window.clearTimeout(exitTimerRef.current);
    if (pointerLockedRef.current || Date.now() < cooldownUntilRef.current) return;
    window.clearTimeout(entryTimerRef.current);
    entryTimerRef.current = window.setTimeout(() => {
      if (pointerInsideRef.current && !pointerLockedRef.current) {
        setExpanded(true);
      }
    }, SIDEBAR_HOVER_ENTRY_MS);
  }, []);

  const handlePointerLeave = useCallback((event: PointerEvent<HTMLElement>) => {
    if (event.pointerType === 'touch') return;
    pointerInsideRef.current = false;
    pointerLockedRef.current = false;
    window.clearTimeout(entryTimerRef.current);
    if (toolMenuOpenRef.current) return;
    const active = document.activeElement;
    if (active && asideRef.current?.contains(active) && active.matches?.(':focus-visible')) {
      return;
    }
    window.clearTimeout(exitTimerRef.current);
    exitTimerRef.current = window.setTimeout(() => {
      if (!pointerInsideRef.current && !toolMenuOpenRef.current) setExpanded(false);
    }, SIDEBAR_HOVER_EXIT_MS);
  }, []);

  const handleToolMenuOpenChange = useCallback((open: boolean) => {
    toolMenuOpenRef.current = open;
    setToolMenuOpen(open);
    if (!open && !pointerInsideRef.current) {
      window.clearTimeout(exitTimerRef.current);
      exitTimerRef.current = window.setTimeout(() => {
        if (!pointerInsideRef.current && !toolMenuOpenRef.current) setExpanded(false);
      }, SIDEBAR_HOVER_EXIT_MS);
    }
  }, []);

  const handleFocus = useCallback((event: FocusEvent<HTMLElement>) => {
    const target = event.target as HTMLElement | null;
    if (!target?.matches?.(':focus-visible')) return;
    window.clearTimeout(exitTimerRef.current);
    setExpanded(true);
  }, []);

  const handleBlur = useCallback((event: FocusEvent<HTMLElement>) => {
    const next = event.relatedTarget as Node | null;
    if (next && asideRef.current?.contains(next)) return;
    if (pointerInsideRef.current) return;
    window.clearTimeout(entryTimerRef.current);
    setExpanded(false);
  }, []);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || !expanded) return;
    event.stopPropagation();
    collapseWithLock();
  }, [collapseWithLock, expanded]);

  // 内嵌画框模式下，顶部外框在浏览器端为 8px（top-2）、桌面壳由 40px 极窄标题条承接故为 0px（top-0）；底框恒为 8px（bottom-2）。
  const filletTopClass = hasDesktopTitlebar ? 'top-0' : 'top-2';
  const labelStyle = { opacity: labelOpacity, x: labelX };
  const labelBaseClass = cn(
    'min-w-0 flex-1 overflow-hidden whitespace-nowrap text-left',
    !expanded && 'pointer-events-none',
  );

  return (
    <motion.aside
      ref={asideRef}
      data-testid="app-sidebar"
      data-expanded={expanded ? 'true' : 'false'}
      aria-label="主侧栏"
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onKeyDown={handleKeyDown}
      style={{ width: railWidth }}
      className={cn(
        'absolute inset-y-0 left-0 z-30 flex flex-col pb-3',
        // 无桌面独立标题条时顶边距 20px（pt-5），使 40×40px 切换钮落在 (x=8, y=20)，与 80px 顶栏完全重合。
        hasDesktopTitlebar ? 'pt-3' : 'pt-5',
      )}
    >
      {/* GPU 合成抽屉表面 + 右缘动态内凹圆角：通过 translateX 平移，展开与收起全程保持完整内圆角。 */}
      <motion.div
        aria-hidden
        data-testid="app-sidebar-slab"
        initial={animated && initialLocked ? { opacity: 0 } : false}
        animate={{ opacity: 1 }}
        transition={{ duration: MOTION_DURATION.base, ease: MOTION_EASE.out }}
        style={{ x: slabX, width: SIDEBAR_EXPANDED_WIDTH, left: -SIDEBAR_TRAVEL_PX }}
        className="app-rail-surface pointer-events-none absolute inset-y-0 -z-10"
      >
        {insetFrame ? (
          <>
            <div className={cn('pointer-events-none absolute left-full', filletTopClass)} data-testid="sidebar-fillet-top">
              <ConcaveCornerFillet position="top" />
            </div>
            {/* 竖向发丝边严格起止于上下 20px 内凹圆角切点之间，绝不劈穿顶部与底部 8px 壳层外框。 */}
            <div
              className={cn(
                'pointer-events-none absolute left-full w-px bg-border',
                hasDesktopTitlebar ? 'top-5 bottom-7' : 'top-7 bottom-7',
              )}
            />
            <div className="pointer-events-none absolute bottom-2 left-full" data-testid="sidebar-fillet-bottom">
              <ConcaveCornerFillet position="bottom" />
            </div>
          </>
        ) : (
          <div className="pointer-events-none absolute inset-y-0 right-0 w-px bg-border" />
        )}
      </motion.div>

      {/* 不给外层加 overflow-hidden，让跨区飞行的 layoutId 图标自由飞越视口；每行保持 rounded-md 与 8px 左右留白。 */}
      <div className="flex min-h-0 w-full flex-1 flex-col">
        {!hasDesktopTitlebar && (
          <div className="mb-3 flex h-10 shrink-0 items-center px-2">
            <motion.span
              layoutId={animated ? 'shell-nav-toggle' : undefined}
              layout={animated ? 'position' : false}
              transition={SHELL_MODE_SPRING}
              className="inline-flex shrink-0"
            >
              <Hint
                label={navModeLocked
                  ? (preferredNavMode === 'top' ? '专注工具期间保持侧边模式，离开后恢复顶栏' : '专注工具期间保持侧边模式')
                  : (expanded ? '' : '切换到顶栏模式')}
                side="right"
              >
                <span className="inline-flex">
                  <Button
                    variant="ghost"
                    size="icon"
                    type="button"
                    data-testid="nav-mode-toggle"
                    aria-label={navModeLocked ? '专注工具期间保持侧边模式' : '切换到顶栏模式'}
                    aria-pressed="true"
                    disabled={navModeLocked}
                    onClick={() => {
                      if (navModeLocked) return;
                      clearTimers();
                      onToggleMode();
                    }}
                    className="flex size-10 shrink-0 items-center justify-center rounded-md border-0 text-foreground hover:border-transparent hover:bg-secondary/60 hover:backdrop-blur-none disabled:opacity-50"
                  >
                    <SidebarLeftIcon size="md" aria-hidden />
                  </Button>
                </span>
              </Hint>
            </motion.span>
            <motion.div style={labelStyle} className={cn('ml-1 flex min-w-0 flex-1', !expanded && 'pointer-events-none')}>
              <Link
                href="/"
                tabIndex={expanded ? 0 : -1}
                onClick={collapseWithLock}
                className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden whitespace-nowrap rounded-md px-1.5 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              >
                <AtelierMark size="md" />
                <span className="font-display text-base">Cobrush</span>
              </Link>
            </motion.div>
          </div>
        )}

        <nav aria-label="主导航" className="flex shrink-0 flex-col gap-1.5 px-2">
          {items.map((item, index) => {
            const isActive = activeIndex === index;
            const Icon = item.icon;
            const badge = item.badge ?? 0;
            return (
              <Link
                key={item.to}
                href={item.to}
                aria-current={isActive ? 'page' : undefined}
                aria-label={badge > 0 ? `${item.label}，${badge} 个待批准` : item.label}
                onClick={collapseWithLock}
                className={cn(
                  'relative isolate flex h-10 w-full shrink-0 items-center rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
                  isActive ? 'text-foreground' : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground',
                )}
              >
                {isActive && (
                  <motion.span
                    key="pill"
                    layoutId="nav-active-pill"
                    aria-hidden
                    data-testid="nav-active-indicator"
                    transition={{ ...SHELL_MODE_SPRING, opacity: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
                    className="absolute inset-0 -z-10 rounded-md bg-popover"
                  />
                )}
                <span className="flex size-10 shrink-0 items-center justify-center">
                  <motion.span
                    layoutId={animated ? `nav-icon-${item.to}` : undefined}
                    layout={animated ? 'position' : false}
                    transition={SHELL_MODE_SPRING}
                    data-testid={`sidebar-nav-icon-${index}`}
                    className={cn(
                      'flex size-6 shrink-0 items-center justify-center rounded-sm transition-colors',
                      isActive ? 'bg-primary text-primary-foreground' : 'text-muted-foreground',
                    )}
                  >
                    <Icon size="sm" aria-hidden />
                  </motion.span>
                </span>
                <motion.span style={labelStyle} className={labelBaseClass}>
                  {item.label}
                </motion.span>
                {badge > 0 && expanded && (
                  <span aria-hidden className="mr-2 rounded-full bg-primary px-1.5 text-xs leading-4 text-primary-foreground">
                    {badge}
                  </span>
                )}
              </Link>
            );
          })}
        </nav>

        {toolChrome && (
          <div
            data-testid="sidebar-tool-actions"
            aria-label={`${toolChrome.title} 操作`}
            className="mt-2 flex shrink-0 flex-col gap-1 border-t border-border px-2 pt-2"
          >
            {toolChrome.originText && (
              <div className="flex h-8 w-full shrink-0 items-center rounded-md bg-secondary/50 text-xs text-muted-foreground">
                <Hint label={expanded ? '' : toolChrome.originText} side="right">
                  <span className="flex size-10 shrink-0 items-center justify-center text-primary">
                    <LayersIcon size="sm" aria-hidden />
                  </span>
                </Hint>
                <motion.span style={labelStyle} className={cn(labelBaseClass, 'truncate text-xs text-foreground')}>
                  {toolChrome.originText}
                </motion.span>
                {toolChrome.onClearOrigin && expanded && (
                  <Button
                    variant="ghost"
                    size="icon"
                    type="button"
                    aria-label="清除来源关联"
                    onClick={toolChrome.onClearOrigin}
                    className="mr-1 size-6 shrink-0 border-0 p-0 text-muted-foreground hover:border-transparent hover:bg-secondary hover:text-foreground hover:backdrop-blur-none"
                  >
                    <CloseIcon size="sm" aria-hidden />
                  </Button>
                )}
              </div>
            )}

            {toolChrome.actions.map(action => {
              const ActionIcon = action.icon;
              return (
                <Hint key={action.id} label={expanded ? action.hint : `${action.label} · ${action.hint}`} side="right">
                  <Button
                    variant="ghost"
                    type="button"
                    aria-label={action.label}
                    aria-pressed={action.active}
                    onClick={() => {
                      action.onClick();
                      if (action.id === 'back-catalog') collapseWithLock();
                    }}
                    className={cn(
                      'flex h-10 w-full shrink-0 items-center justify-start gap-0 rounded-md border-0 p-0 text-sm font-medium transition-colors hover:border-transparent hover:bg-secondary/60 hover:text-foreground hover:backdrop-blur-none',
                      action.active ? 'text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    <span className="relative flex size-10 shrink-0 items-center justify-center">
                      <ActionIcon size="md" aria-hidden />
                      {action.active && (
                        <span aria-hidden className="absolute right-2 top-2 size-1.5 rounded-full bg-primary ring-2 ring-background" />
                      )}
                    </span>
                    <motion.span style={labelStyle} className={labelBaseClass}>
                      {action.label}
                    </motion.span>
                  </Button>
                </Hint>
              );
            })}

            {toolChrome.menuItems && toolChrome.menuItems.length > 0 && (
              <DropdownMenu open={toolMenuOpen} onOpenChange={handleToolMenuOpenChange}>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    type="button"
                    aria-label={toolChrome.menuLabel ?? `${toolChrome.title} 更多选项`}
                    className={cn(
                      'flex h-10 w-full shrink-0 items-center justify-start gap-0 rounded-md border-0 p-0 text-sm font-medium transition-colors hover:border-transparent hover:bg-secondary/60 hover:text-foreground hover:backdrop-blur-none',
                      toolMenuOpen ? 'bg-popover text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    <span className="flex size-10 shrink-0 items-center justify-center">
                      <MoreIcon size="md" aria-hidden />
                    </span>
                    <motion.span style={labelStyle} className={labelBaseClass}>
                      更多选项
                    </motion.span>
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent side="right" align="start" sideOffset={8} className="min-w-48">
                  <DropdownMenuLabel className="flex items-center justify-between gap-2 text-xs font-medium text-foreground">
                    <span>{toolChrome.title}</span>
                    {toolChrome.version && (
                      <span className="font-mono font-normal text-muted-foreground">v{toolChrome.version}</span>
                    )}
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  {toolChrome.menuItems.map(item => {
                    const ItemIcon = item.icon;
                    return (
                      <Fragment key={item.id}>
                        {item.separatorBefore && <DropdownMenuSeparator />}
                        <DropdownMenuItem
                          destructive={item.destructive}
                          onSelect={() => {
                            collapseWithLock();
                            item.onSelect();
                          }}
                        >
                          {ItemIcon && <ItemIcon aria-hidden />}
                          {item.label}
                        </DropdownMenuItem>
                      </Fragment>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )}

        <div aria-hidden className="min-h-2 flex-1" />

        <motion.div
          initial={animated && initialLocked ? { opacity: 0, y: 6 } : false}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: MOTION_DURATION.base, ease: MOTION_EASE.out }}
          className="mt-auto flex shrink-0 flex-col gap-1 px-2 pt-2"
        >
          <UpdateButton variant="rail" expanded={expanded} />
          {onToggleAssetPanel && (
            <Button
              variant="ghost"
              type="button"
              aria-label="打开创作资产"
              aria-expanded={assetPanelOpen}
              onClick={() => {
                collapseWithLock();
                onToggleAssetPanel();
              }}
              className={cn(
                'flex h-10 w-full shrink-0 items-center justify-start gap-0 rounded-md border-0 p-0 text-sm font-medium transition-colors hover:border-transparent hover:bg-secondary/60 hover:text-foreground hover:backdrop-blur-none',
                assetPanelOpen ? 'bg-popover text-foreground' : 'text-muted-foreground',
              )}
            >
              <span className="flex size-10 shrink-0 items-center justify-center">
                <LibraryIcon size="md" aria-hidden />
              </span>
              <motion.span style={labelStyle} className={labelBaseClass}>资产库</motion.span>
            </Button>
          )}
          <Button
            variant="ghost"
            type="button"
            aria-label={themeLabel}
            onClick={() => setTheme(nextTheme)}
            className="flex h-10 w-full shrink-0 items-center justify-start gap-0 rounded-md border-0 p-0 text-sm font-medium text-muted-foreground transition-colors hover:border-transparent hover:bg-secondary/60 hover:text-foreground hover:backdrop-blur-none"
          >
            <span className="flex size-10 shrink-0 items-center justify-center">
              <SwapIcon swapKey={theme}>
                {theme === 'dark' ? <LightModeIcon size="md" aria-hidden /> : <DarkModeIcon size="md" aria-hidden />}
              </SwapIcon>
            </span>
            <motion.span style={labelStyle} className={labelBaseClass}>
              {theme === 'dark' ? '浅色主题' : '深色主题'}
            </motion.span>
          </Button>
          <Link
            href={settingsHref}
            aria-label={settingsLabel}
            onClick={collapseWithLock}
            className={cn(
              'relative flex h-10 w-full shrink-0 items-center rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
              onSettings ? 'bg-popover text-foreground' : 'text-muted-foreground hover:bg-secondary/60 hover:text-foreground',
            )}
          >
            <span className="relative flex size-10 shrink-0 items-center justify-center">
              <SettingsIcon size="md" aria-hidden />
              {changelogUnread && (
                <span
                  aria-hidden
                  data-testid="changelog-unread-dot"
                  className="absolute right-2 top-2 size-1.5 rounded-full bg-primary ring-2 ring-background"
                />
              )}
            </span>
            <motion.span style={labelStyle} className={labelBaseClass}>设置</motion.span>
          </Link>
        </motion.div>
      </div>
    </motion.aside>
  );
}

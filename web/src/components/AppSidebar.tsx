import { useCallback, useEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type PointerEvent } from 'react';
import { motion } from 'motion/react';
import { Link } from 'wouter';
import {
  DarkModeIcon,
  LibraryIcon,
  LightModeIcon,
  SettingsIcon,
  SidebarLeftIcon,
  type AppIcon,
} from '@/components/ui/icons';
import { AtelierMark } from '@/components/AtelierMark';
import { Button } from '@/components/ui/button';
import { SwapIcon } from '@/components/ui/swap-icon';
import { Hint } from '@/components/ui/tooltip';
import { UpdateButton } from '@/components/UpdateControl';
import { MOTION_DURATION, MOTION_EASE, MOTION_SPRING, motionAvailable, prefersReducedMotion } from '@/lib/motion';
import { setTheme, useTheme, type Theme } from '@/lib/theme';
import { cn } from '@/lib/utils';

export const SIDEBAR_COLLAPSED_WIDTH = 56;
export const SIDEBAR_EXPANDED_WIDTH = 224;
/** 经阶段 0 画布工具栏横扫实测确定：80ms 可拦截 40ms 快速经过，同时刻意悬停保持跟手。 */
export const SIDEBAR_HOVER_ENTRY_MS = 80;
export const SIDEBAR_HOVER_EXIT_MS = 120;
/** 点击导航项收起后的冷却期，防止展开宽度缩回经过指针坐标时意外触发二次展开。 */
export const SIDEBAR_CLICK_COOLDOWN_MS = 300;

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
  /** 控制台等紧贴无外框二级侧栏的页面，在收起态也保留右缘发丝边区分层级。 */
  showCollapsedBorder?: boolean;
  /** 从顶栏刚切入侧边模式时设为 true，指针移出侧栏前抑制立刻弹开。 */
  initialLocked?: boolean;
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
  showCollapsedBorder = false,
  initialLocked = false,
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
  const asideRef = useRef<HTMLElement>(null);
  const pointerInsideRef = useRef(false);
  const pointerLockedRef = useRef(initialLocked);
  const cooldownUntilRef = useRef(initialLocked ? Date.now() + SIDEBAR_CLICK_COOLDOWN_MS : 0);
  const entryTimerRef = useRef<number | undefined>();
  const exitTimerRef = useRef<number | undefined>();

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
    const active = document.activeElement;
    if (active && asideRef.current?.contains(active) && active.matches?.(':focus-visible')) {
      return;
    }
    window.clearTimeout(exitTimerRef.current);
    exitTimerRef.current = window.setTimeout(() => {
      if (!pointerInsideRef.current) setExpanded(false);
    }, SIDEBAR_HOVER_EXIT_MS);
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

  const animated = motionAvailable() && !prefersReducedMotion();
  const widthTransition = animated ? MOTION_SPRING.snappy : { duration: 0 };
  const labelClass = cn(
    'min-w-0 flex-1 overflow-hidden whitespace-nowrap text-left transition-opacity duration-150',
    expanded ? 'opacity-100' : 'pointer-events-none opacity-0',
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
      initial={false}
      animate={{ width: expanded ? SIDEBAR_EXPANDED_WIDTH : SIDEBAR_COLLAPSED_WIDTH }}
      transition={widthTransition}
      className="absolute inset-y-0 left-0 z-30 flex flex-col py-3"
    >
      {/* 背景层独立绘制，不给外层 <aside> 加 overflow-hidden，保证顶栏↔侧栏切换时 layoutId 图标自由飞越视口不裁切。 */}
      <div
        aria-hidden
        className={cn(
          'app-rail-surface pointer-events-none absolute inset-0 -z-10 border-r transition-[border-color] duration-150',
          expanded || showCollapsedBorder ? 'border-border' : 'border-transparent',
        )}
      />

      {!hasDesktopTitlebar && (
        <div className="mb-3 flex h-10 shrink-0 items-center px-2">
          <Hint label={expanded ? '' : '切换到顶栏模式'} side="right">
            <Button
              variant="ghost"
              size="icon"
              type="button"
              data-testid="nav-mode-toggle"
              aria-label="切换到顶栏模式"
              aria-pressed="true"
              onClick={() => {
                clearTimers();
                onToggleMode();
              }}
              className="flex size-10 shrink-0 items-center justify-center rounded-md border-0 text-foreground hover:border-transparent hover:bg-secondary/60 hover:backdrop-blur-none"
            >
              <SidebarLeftIcon size="md" aria-hidden />
            </Button>
          </Hint>
          <Link
            href="/"
            tabIndex={expanded ? 0 : -1}
            onClick={collapseWithLock}
            className={cn(
              'ml-1 flex min-w-0 flex-1 items-center gap-2 overflow-hidden whitespace-nowrap rounded-md px-1.5 py-1 transition-opacity duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary',
              expanded ? 'opacity-100' : 'pointer-events-none opacity-0',
            )}
          >
            <AtelierMark size="md" />
            <span className="font-display text-base">Cobrush</span>
          </Link>
        </div>
      )}

      <nav aria-label="主导航" className="flex min-h-0 flex-1 flex-col gap-1.5 px-2">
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
                  transition={{ ...MOTION_SPRING.snappy, opacity: { duration: MOTION_DURATION.fast, ease: MOTION_EASE.subtle } }}
                  className="absolute inset-0 -z-10 rounded-md bg-popover"
                />
              )}
              <span className="flex size-10 shrink-0 items-center justify-center">
                <motion.span
                  layoutId={animated ? `nav-icon-${item.to}` : undefined}
                  layout={animated ? 'position' : false}
                  transition={MOTION_SPRING.snappy}
                  data-testid={`sidebar-nav-icon-${index}`}
                  className={cn(
                    'flex size-6 shrink-0 items-center justify-center rounded-sm transition-colors',
                    isActive ? 'bg-primary text-primary-foreground' : 'text-muted-foreground',
                  )}
                >
                  <Icon size="sm" aria-hidden />
                </motion.span>
              </span>
              <span className={labelClass}>{item.label}</span>
              {badge > 0 && expanded && (
                <span aria-hidden className="mr-2 rounded-full bg-primary px-1.5 text-xs leading-4 text-primary-foreground">
                  {badge}
                </span>
              )}
            </Link>
          );
        })}
      </nav>

      <div className="mt-auto flex shrink-0 flex-col gap-1 px-2 pt-2">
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
            <span className={labelClass}>资产库</span>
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
          <span className={labelClass}>{theme === 'dark' ? '浅色主题' : '深色主题'}</span>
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
          <span className={labelClass}>设置</span>
        </Link>
      </div>
    </motion.aside>
  );
}

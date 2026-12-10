import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';

import { AiIcon, BackIcon, CanvasIcon, ExportFileIcon, HomeIcon, RetryIcon } from '@/components/ui/icons';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  AppSidebar,
  SIDEBAR_CLICK_COOLDOWN_MS,
  SIDEBAR_HOVER_ENTRY_MS,
  SIDEBAR_HOVER_EXIT_MS,
  type AppSidebarProps,
} from './AppSidebar';

const ITEMS = [
  { to: '/', label: '主页', icon: HomeIcon },
  { to: '/studio', label: '创作台', icon: AiIcon },
  { to: '/canvas', label: '画布', icon: CanvasIcon },
];

function renderSidebar(overrides: Partial<AppSidebarProps> = {}) {
  const { hook } = memoryLocation({ path: '/', static: true });
  const props: AppSidebarProps = {
    items: ITEMS,
    activeIndex: 0,
    onSettings: false,
    changelogUnread: false,
    hasDesktopTitlebar: false,
    insetFrame: true,
    onToggleMode: vi.fn(),
    onToggleAssetPanel: vi.fn(),
    ...overrides,
  };
  return {
    ...render(
      <TooltipProvider>
        <Router hook={hook}>
          <AppSidebar {...props} />
        </Router>
      </TooltipProvider>,
    ),
    props,
  };
}

describe('AppSidebar', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    window.localStorage.removeItem('atelier:theme');
    document.documentElement.classList.remove('light');
  });

  it('stays collapsed on fast sweep (< entry delay) and expands on intentional hover', () => {
    renderSidebar();
    const aside = screen.getByTestId('app-sidebar');
    expect(aside).toHaveAttribute('data-expanded', 'false');

    // 40ms 快速扫过窄轨去点画布工具栏：不应误触展开。
    fireEvent.pointerEnter(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(40); });
    fireEvent.pointerLeave(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_HOVER_ENTRY_MS); });
    expect(aside).toHaveAttribute('data-expanded', 'false');

    // 刻意悬停满 80ms：展开为完整浮层。
    fireEvent.pointerEnter(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_HOVER_ENTRY_MS); });
    expect(aside).toHaveAttribute('data-expanded', 'true');

    // 离开后在宽容期内回到侧栏：保持展开。
    fireEvent.pointerLeave(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_HOVER_EXIT_MS - 30); });
    fireEvent.pointerEnter(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_HOVER_EXIT_MS); });
    expect(aside).toHaveAttribute('data-expanded', 'true');

    // 真正离开满宽容期：自动收起。
    fireEvent.pointerLeave(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_HOVER_EXIT_MS); });
    expect(aside).toHaveAttribute('data-expanded', 'false');
  });

  it('collapses immediately on nav click and locks re-expansion until pointer leaves and cooldown passes', () => {
    renderSidebar();
    const aside = screen.getByTestId('app-sidebar');

    fireEvent.pointerEnter(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_HOVER_ENTRY_MS); });
    expect(aside).toHaveAttribute('data-expanded', 'true');

    // 点击导航项后立刻收起。
    fireEvent.click(screen.getByRole('link', { name: '创作台' }));
    expect(aside).toHaveAttribute('data-expanded', 'false');

    // 未移出轨内再次触发 pointerEnter：锁定期间不重新展开。
    fireEvent.pointerEnter(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_HOVER_ENTRY_MS); });
    expect(aside).toHaveAttribute('data-expanded', 'false');

    // 冷却期内即使移出再移入，也不因收拢动画掠过指针而误重展。
    fireEvent.pointerLeave(aside, { pointerType: 'mouse' });
    fireEvent.pointerEnter(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_HOVER_ENTRY_MS); });
    expect(aside).toHaveAttribute('data-expanded', 'false');

    // 冷却结束且移出后重新移入：正常展开。
    fireEvent.pointerLeave(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_CLICK_COOLDOWN_MS); });
    fireEvent.pointerEnter(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_HOVER_ENTRY_MS); });
    expect(aside).toHaveAttribute('data-expanded', 'true');
  });

  it('suppresses immediate hover expansion when mounted with initialLocked=true', () => {
    renderSidebar({ initialLocked: true });
    const aside = screen.getByTestId('app-sidebar');

    fireEvent.pointerEnter(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_HOVER_ENTRY_MS); });
    expect(aside).toHaveAttribute('data-expanded', 'false');

    fireEvent.pointerLeave(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_CLICK_COOLDOWN_MS); });
    fireEvent.pointerEnter(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_HOVER_ENTRY_MS); });
    expect(aside).toHaveAttribute('data-expanded', 'true');
  });

  it('ignores touch pointer events and collapses on Escape', () => {
    renderSidebar();
    const aside = screen.getByTestId('app-sidebar');

    // jsdom 无原生 PointerEvent 构造器，补齐 pointerType='touch' 以覆盖真实触屏分支。
    const touchEnter = new MouseEvent('pointerover', { bubbles: true });
    Object.defineProperty(touchEnter, 'pointerType', { value: 'touch' });
    fireEvent(aside, touchEnter);
    act(() => { vi.advanceTimersByTime(SIDEBAR_HOVER_ENTRY_MS); });
    expect(aside).toHaveAttribute('data-expanded', 'false');

    // 鼠标展开后按 Esc 立即收起。
    fireEvent.pointerEnter(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_HOVER_ENTRY_MS); });
    expect(aside).toHaveAttribute('data-expanded', 'true');

    fireEvent.keyDown(aside, { key: 'Escape' });
    expect(aside).toHaveAttribute('data-expanded', 'false');
  });

  it('hides rail top toggle when desktop titlebar owns it, and wires utility actions', () => {
    const onToggleAssetPanel = vi.fn();
    renderSidebar({ hasDesktopTitlebar: true, onSettings: true, changelogUnread: true, onToggleAssetPanel });

    expect(screen.queryByTestId('nav-mode-toggle')).toBeNull();
    expect(screen.getByTestId('changelog-unread-dot')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '设置（有未读更新日志）' }).className).toContain('bg-popover');

    fireEvent.click(screen.getByRole('button', { name: '打开创作资产' }));
    expect(onToggleAssetPanel).toHaveBeenCalledOnce();
  });

  it('renders top and bottom concave corner fillets for inset frames and straight hairline for console', () => {
    const { unmount } = renderSidebar({ insetFrame: true });
    expect(screen.getByTestId('sidebar-fillet-top')).toBeInTheDocument();
    expect(screen.getByTestId('sidebar-fillet-bottom')).toBeInTheDocument();
    unmount();

    renderSidebar({ insetFrame: false });
    expect(screen.queryByTestId('sidebar-fillet-top')).toBeNull();
    expect(screen.queryByTestId('sidebar-fillet-bottom')).toBeNull();
  });

  it('renders contextual tool actions, locks nav toggle during focused mode, and clears origin', () => {
    const onBack = vi.fn();
    const onToggleExport = vi.fn();
    const onClearOrigin = vi.fn();
    const onReload = vi.fn();
    renderSidebar({
      navModeLocked: true,
      preferredNavMode: 'top',
      toolChrome: {
        toolId: 'photocraft',
        title: 'PhotoCraft',
        version: '0.24.4',
        originText: '画布节点 · 角色立绘',
        onClearOrigin,
        actions: [
          { id: 'back-catalog', label: '全部工具', hint: '返回目录', icon: BackIcon, onClick: onBack },
          { id: 'export-mode', label: '导出到 Cobrush', hint: '回传模式', icon: ExportFileIcon, active: true, onClick: onToggleExport },
        ],
        menuLabel: 'PhotoCraft 更多选项',
        menuItems: [
          { id: 'reload', label: '重新加载', icon: RetryIcon, onSelect: onReload },
        ],
      },
    });

    const toggle = screen.getByTestId('nav-mode-toggle');
    expect(toggle).toBeDisabled();
    expect(screen.getByTestId('sidebar-tool-actions')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '导出到 Cobrush' }));
    expect(onToggleExport).toHaveBeenCalledOnce();

    // 悬停展开后可见来源关联与清除按钮。
    const aside = screen.getByTestId('app-sidebar');
    fireEvent.pointerEnter(aside, { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(SIDEBAR_HOVER_ENTRY_MS); });
    expect(screen.getByText('画布节点 · 角色立绘')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '清除来源关联' }));
    expect(onClearOrigin).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole('button', { name: '全部工具' }));
    expect(onBack).toHaveBeenCalledOnce();
    expect(aside).toHaveAttribute('data-expanded', 'false');
  });
});

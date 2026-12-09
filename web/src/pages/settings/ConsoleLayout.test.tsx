import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { hoverHint } from '@/test/hint';
import { listKeys } from '@/api/keys';
import { fetchGatewayProviderMe, fetchGateway, type GatewayState } from '@/api/gateway';
import { publishGatewayConnected } from '@/api/gatewayEvents';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';
import { CONSOLE_NAV, ConsoleLayout, rememberCreativeLocation } from './ConsoleLayout';

vi.mock('@/api/gateway', () => ({ fetchGateway: vi.fn(), fetchGatewayProviderMe: vi.fn() }));
const gateway: GatewayState = { enabled: true, port: 5180, name: '', default_name: 'mac', keys: [],
  status: { running: true, port: 5180, addresses: [], error: null } };
beforeEach(() => { vi.mocked(listKeys).mockResolvedValue({ keys: [] } as never); vi.mocked(fetchGatewayProviderMe).mockResolvedValue(null); vi.mocked(fetchGateway).mockReset().mockResolvedValue({ ...gateway, enabled: false }); });
afterEach(() => { window.history.replaceState({}, '', '/'); });

vi.mock('@/api/keys', () => ({ listKeys: vi.fn().mockResolvedValue({ keys: [] }) }));
vi.mock('./ProvidersPage', () => ({ ProvidersPage: () => <><h1>供应商</h1><p>providers-content</p></> }));
vi.mock('./GatewayPage', () => ({ GatewayPage: () => <p>gateway-content</p> }));
vi.mock('./usage/UsagePage', () => ({ UsagePage: () => <p>usage-content</p> }));
vi.mock('./LibrariesPage', () => ({ LibrariesPage: () => <p>libraries-content</p> }));
vi.mock('./AgentPage', () => ({ AgentPage: () => <p>agent-content</p> }));
vi.mock('./PreferencesPage', () => ({ PreferencesPage: () => <p>preferences-content</p> }));
vi.mock('./ToolsPage', () => ({ ToolsPage: () => <p>tools-content</p> }));
vi.mock('./PluginsPage', () => ({ PluginsPage: () => <p>plugins-content</p> }));
vi.mock('./TrashPage', () => ({ TrashPage: () => <p>trash-content</p> }));
vi.mock('./StoragePage', () => ({ StoragePage: () => <p>storage-content</p> }));

/** 新外壳：页面拿得到存储接口。 */
function withDesktopShell() {
  document.documentElement.dataset.shell = 'macos';
  const call = vi.fn();
  Object.assign(window, { atelierShell: { setTheme: call, storage: call, chooseFolder: call, chooseDownloadDir: call,
    resetDownloadDir: call, clearCache: call, revealFolder: call } });
  return () => {
    delete document.documentElement.dataset.shell;
    delete (window as { atelierShell?: unknown }).atelierShell;
  };
}

describe('控制台路由', () => {
  it.each(CONSOLE_NAV.flatMap(group => group.items).filter(item => item.path !== '/settings/relay-admin'))('$path 渲染对应页和选中态', item => {
    const restore = item.desktopOnly ? withDesktopShell() : () => {};
    const { hook } = memoryLocation({ path: item.path });
    render(<Router hook={hook}><ConsoleLayout /></Router>);
    expect(screen.getByRole('heading', { level: 1, name: item.label })).toBeInTheDocument();
    expect(screen.getByText(`${item.path.split('/').pop()}-content`)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: item.label })).toHaveAttribute('aria-current', 'page');
    restore();
  });
  it('浏览器与旧外壳里没有「存储」，直接访问跳回供应商', () => {
    const { hook } = memoryLocation({ path: '/settings/storage' });
    render(<Router hook={hook}><ConsoleLayout /></Router>);
    expect(screen.getByRole('heading', { name: '供应商' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: '存储' })).not.toBeInTheDocument();
  });
  it.each(['/settings', '/settings/unknown'])('%s 重定向到供应商', path => {
    const location = memoryLocation({ path });
    render(<Router hook={location.hook}><ConsoleLayout /></Router>);
    expect(screen.getByRole('heading', { name: '供应商' })).toBeInTheDocument();
  });
  it('返回最后创作地址并保留查询参数', () => {
    rememberCreativeLocation('/canvas/demo?view=detail');
    rememberCreativeLocation('/settings/routes');
    const { hook } = memoryLocation({ path: '/settings/providers' });
    render(<Router hook={hook}><ConsoleLayout /></Router>);
    expect(screen.getByRole('link', { name: '返回创作' })).toHaveAttribute('href', '/canvas/demo?view=detail');
    rememberCreativeLocation('/');
  });
  it('应用调用方没有旧地址或锚点', () => {
    const sources = import.meta.glob('/src/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true });
    for (const [path, content] of Object.entries(sources)) {
      if (path.includes('.test.')) continue;
      expect(String(content), path).not.toMatch(/section=|["'`]\/settings\/keys|#settings-/);
    }
  });
});


it('设置展开分组锚点，并跟随hash选中', async () => {
  window.history.replaceState({}, '', '/settings/preferences#general');
  const { hook } = memoryLocation({ path: '/settings/preferences' });
  render(<Router hook={hook}><ConsoleLayout /></Router>);
  expect(screen.getByRole('link', { name: '常规' })).toHaveAttribute('aria-current', 'location');
  expect(screen.getByRole('link', { name: '外观' })).toHaveAttribute('href', '#appearance');
  expect(screen.getByRole('link', { name: '连接与排查' })).toHaveAttribute('href', '#network');
  fireEvent.click(screen.getByRole('link', { name: '连接与排查' }));
  expect(screen.getByRole('link', { name: '连接与排查' })).toHaveAttribute('aria-current', 'location');
  act(() => { window.history.replaceState({}, '', '/settings/preferences#appearance'); window.dispatchEvent(new HashChangeEvent('hashchange')); });
  expect(screen.getByRole('link', { name: '外观' })).toHaveAttribute('aria-current', 'location');
  await waitFor(() => expect(fetchGateway).toHaveBeenCalledTimes(1));
});

it.each(['/settings/preferences', '/settings/storage', '/settings/tools'])('%s 使用居中定宽容器，与标题对齐', path => {
  const restore = path === '/settings/storage' ? withDesktopShell() : () => {};
  const { hook } = memoryLocation({ path });
  render(<Router hook={hook}><ConsoleLayout /></Router>);
  const heading = screen.getByRole('heading', { level: 1 });
  const container = heading.parentElement?.parentElement;
  expect(container?.className).toContain('mx-auto');
  expect(container?.className).toContain('max-w-[760px]');
  restore();
});

it('非设置页不展开分组，未开启不显示本机网关行', async () => {
  const { hook } = memoryLocation({ path: '/settings/providers' });
  render(<Router hook={hook}><ConsoleLayout /></Router>);
  await waitFor(() => expect(fetchGateway).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('link', { name: '外观' })).not.toBeInTheDocument();
  expect(screen.queryByText(/局域网共享 ·/)).not.toBeInTheDocument();
});

it('本机网关响应事件刷新且旧慢响应不能覆盖更新状态', async () => {
  let resolveOld!: (value: GatewayState) => void;
  vi.mocked(fetchGateway).mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
  const { hook } = memoryLocation({ path: '/settings/providers' });
  render(<Router hook={hook}><ConsoleLayout /></Router>);
  vi.mocked(fetchGateway).mockResolvedValue(gateway);
  act(() => publishGatewayConnected());
  expect(await screen.findByRole('link', { name: '网关 · 运行中' })).toHaveAttribute('href', '/settings/gateway');
  await act(async () => resolveOld({ ...gateway, enabled: false }));
  expect(screen.getByText('网关 · 运行中')).toBeInTheDocument();
  vi.mocked(fetchGateway).mockResolvedValue({ ...gateway, status: { ...gateway.status, running: false, error: '端口占用' } });
  act(() => publishGatewayConnected());
  expect(await hoverHint(await screen.findByRole('link', { name: '网关 · 启动失败' }))).toHaveTextContent('端口占用');
  expect(screen.queryByText('网关 · 运行中')).not.toBeInTheDocument();
  vi.mocked(fetchGateway).mockRejectedValue(new Error('offline'));
  act(() => publishGatewayConnected());
  await waitFor(() => expect(screen.queryByText(/局域网共享 ·/)).not.toBeInTheDocument());
});


it('仅管理员连接显示团队网关管理，降级后隐藏', async () => {
  vi.mocked(listKeys).mockResolvedValue({ keys: [{ alias: 'relay', provider: 'atelier', enabled: true }] } as never);
  vi.mocked(fetchGatewayProviderMe).mockResolvedValue({ role: 'member', limits: [] } as never);
  const { hook } = memoryLocation({ path: '/settings/providers' });
  render(<Router hook={hook}><ConsoleLayout /></Router>);
  await waitFor(() => expect(fetchGatewayProviderMe).toHaveBeenCalledWith('relay'));
  expect(screen.queryByRole('link', { name: '团队网关管理' })).not.toBeInTheDocument();
  vi.mocked(fetchGatewayProviderMe).mockResolvedValue({ role: 'admin', limits: [] } as never);
  act(() => publishGatewayConnected());
  expect(await screen.findByRole('link', { name: '团队网关管理' })).toBeInTheDocument();
  vi.mocked(fetchGatewayProviderMe).mockResolvedValue({ role: 'member', limits: [] } as never);
  act(() => publishGatewayConnected());
  await waitFor(() => expect(screen.queryByRole('link', { name: '团队网关管理' })).not.toBeInTheDocument());
});

it('网关运行时左下角直接写局域网地址，排在「通用」下面', async () => {
  vi.mocked(fetchGateway).mockResolvedValue({ ...gateway, status: { ...gateway.status, addresses: ['192.168.1.8'] } });
  const { hook } = memoryLocation({ path: '/settings/providers' });
  render(<Router hook={hook}><ConsoleLayout /></Router>);
  const status = await screen.findByRole('link', { name: '网关 192.168.1.8:5180' });
  const general = screen.getByRole('link', { name: '通用' });
  expect(general.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('通用子项展开在「通用」上方，支持再次点击手动折叠与切回自动展开', async () => {
  const { hook } = memoryLocation({ path: '/settings/providers' });
  render(<Router hook={hook}><ConsoleLayout /></Router>);
  const general = screen.getByRole('link', { name: '通用' });
  expect(general).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('link', { name: '外观' })).not.toBeInTheDocument();

  // 从其他页点击「通用」：跳到通用页并在「通用」上方展开子项列表
  fireEvent.click(general);
  const appearance = await screen.findByRole('link', { name: '外观' });
  expect(general).toHaveAttribute('aria-current', 'page');
  expect(general).toHaveAttribute('aria-expanded', 'true');
  expect(appearance.compareDocumentPosition(general) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  // 停留在通用页再次点击「通用」：手动折叠子项列表，保持在通用页
  fireEvent.click(general);
  expect(general).toHaveAttribute('aria-current', 'page');
  expect(general).toHaveAttribute('aria-expanded', 'false');
  await waitFor(() => expect(screen.queryByRole('link', { name: '外观' })).not.toBeInTheDocument());

  // 第三次点击「通用」：重新展开子项列表
  fireEvent.click(general);
  expect(general).toHaveAttribute('aria-expanded', 'true');
  expect(await screen.findByRole('link', { name: '外观' })).toBeInTheDocument();

  // 切到其他页收起，再点回「通用」自动展开
  fireEvent.click(screen.getByRole('link', { name: '供应商' }));
  await waitFor(() => expect(screen.queryByRole('link', { name: '外观' })).not.toBeInTheDocument());
  fireEvent.click(general);
  expect(general).toHaveAttribute('aria-expanded', 'true');
  expect(await screen.findByRole('link', { name: '外观' })).toBeInTheDocument();
});

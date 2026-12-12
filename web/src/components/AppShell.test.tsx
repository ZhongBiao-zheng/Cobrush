import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { hoverHint } from '@/test/hint';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';

import type { useSSE as UseSSE } from '@/hooks/useSSE';
import { AppShell } from './AppShell';
import { resetToolsWorkspaceStateForTests } from '@/tools/handoff';
import { updateStudioView } from '@/pages/studioDraft';
import type { UpdateState } from '@/api/update';

type SSEOptions = NonNullable<Parameters<typeof UseSSE>[0]>;
const sseCalls = vi.hoisted(() => [] as Array<SSEOptions | undefined>);
const connection = vi.hoisted(() => ({ forceReady: false }));

// 默认沿用 test/setup 的连接 mock；个别用例把连接态强制成 ready，让 useSSE 真的去连 /events。
vi.mock('@/api/connection', async importOriginal => {
  const actual = await importOriginal<typeof import('@/api/connection')>();
  return {
    ...actual,
    connectionFetch: (input: string, init?: RequestInit) => init ? fetch(input, init) : fetch(input),
    useConnectionState: () => {
      const state = actual.useConnectionState();
      return connection.forceReady ? { ...state, phase: 'ready' as const, generation: 1 } : state;
    },
  };
});

vi.mock('@/hooks/useSSE', async importOriginal => {
  const actual = await importOriginal<typeof import('@/hooks/useSSE')>();
  return {
    ...actual,
    useSSE: (options?: SSEOptions) => {
      sseCalls.push(options);
      return actual.useSSE(options);
    },
  };
});

// These page tests exercise shell/settings behavior; gateway interactions have their own suite.
vi.mock('@/api/gateway', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/gateway')>(),
  fetchGatewayTasks: async () => [],
  fetchGatewayMembers: async () => ({ members: [], unavailable_routes: [] }),
}));

beforeEach(() => {
  // 首页输入框默认 Agent 会拉对话模型；这里固定成图片模式。
  // 创作台挂载后会拉默认会话的任务与会话列表，回包晚到时可能落进下一条用例：桩里带上这两个列表。
  updateStudioView({ inputMode: 'image' });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ jobs: [], sessions: [] }),
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetToolsWorkspaceStateForTests();
  sseCalls.splice(0);
  connection.forceReady = false;
  window.localStorage.removeItem('atelier:team-reminded');
  window.localStorage.removeItem('atelier:theme');
  window.localStorage.removeItem('atelier:nav-mode');
  window.localStorage.removeItem('atelier:changelog-seen');
  window.localStorage.removeItem('atelier:announcements-seen');
  document.documentElement.classList.remove('light');
  delete document.documentElement.dataset.navMode;
  delete document.documentElement.dataset.titlebar;
  delete document.documentElement.dataset.shell;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 });
});

function renderAt(path: string) {
  const { hook } = memoryLocation({ path, static: true });
  return render(
    <Router hook={hook}>
      <AppShell />
    </Router>,
  );
}

describe('AppShell', () => {
  it('renders the provider page with the add-provider dialog inside the console', async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: true, json: async () => ({ keys: [], protocols: [] }) } as Response);
    renderAt('/settings/providers');
    fireEvent.click(await screen.findByRole('button', { name: '添加供应商' }, { timeout: 5000 }));
    expect(screen.getByRole('link', { name: '供应商', hidden: true })).toHaveAttribute('aria-current', 'page');
    expect(await screen.findByRole('region', { name: '添加供应商' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Tuzi/ })).toBeInTheDocument();
  });
  it('renders Cobrush logo on every route', () => {
    renderAt('/studio');
    expect(screen.getByText('Cobrush')).toBeInTheDocument();
  });

  it('highlights 创作台 tab on /studio', () => {
    renderAt('/studio');
    expect(screen.getByRole('link', { name: '创作台' })).toHaveAttribute('aria-current', 'page');
  });

  it('shows only current navigation and highlights 画布', () => {
    renderAt('/canvas');
    const nav = screen.getByRole('navigation');
    const labels = within(nav).getAllByRole('link').map(link => link.textContent);
    expect(labels).toEqual(['主页', '创作台', '画布', '工具']);
    expect(screen.getByRole('link', { name: '画布' })).toHaveAttribute('aria-current', 'page');
  });

  it('does not highlight either tab on /', () => {
    renderAt('/');
    expect(screen.getByRole('link', { name: '创作台' })).not.toHaveAttribute('aria-current');
    expect(screen.queryByText('工坊')).toBeNull();
    expect(screen.getByRole('link', { name: '主页' })).toHaveAttribute('aria-current', 'page');
  });

  it('active tab keeps size; the sliding pill carries the liquid glass', () => {
    renderAt('/');
    const tab = screen.getByRole('link', { name: '主页' });
    expect(tab.className).toContain('h-10');
    expect(tab.className).toContain('rounded-full');
    // 玻璃质感移到 magic-move 滑动药丸：active tab 内渲染共享 layoutId 的玻璃元素
    const pill = screen.getByTestId('nav-active-indicator');
    expect(pill.className).toContain('bg-glass');
    expect(pill.className).toContain('backdrop-blur-glass');
    expect(pill.className).toContain('border-input');
    expect(pill.className).toContain('nav-active-ring');
  });

  it('settings icon is selected with neutral color on /settings', () => {
    renderAt('/settings');
    const link = screen.getByLabelText('设置');
    expect(link.className).toContain('text-foreground');
  });

  it('theme toggle sits left of settings and flips html class + localStorage', () => {
    // 点击会 flush 微任务，Home 的 gallery fetch 必须给到合法形状（{} 会让 items.length 炸）
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => ({
      ok: true,
      json: async () => (String(url).startsWith('/api/gallery/recent') ? { items: [] } : {}),
    })));
    renderAt('/');
    const toggle = screen.getByLabelText('切换到浅色主题');
    const settings = screen.getByLabelText('设置');
    expect(toggle.compareDocumentPosition(settings) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(toggle);
    expect(document.documentElement.classList.contains('light')).toBe(true);
    expect(window.localStorage.getItem('atelier:theme')).toBe('light');

    fireEvent.click(screen.getByLabelText('切换到深色主题'));
    expect(document.documentElement.classList.contains('light')).toBe(false);
    expect(window.localStorage.getItem('atelier:theme')).toBe('dark');
  });

  it('hosts the team share reminder on the shell SSE connection', async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => ({
      ok: true,
      json: async () => (String(url) === '/api/gateway'
        ? { enabled: true, port: 5180, keys: [], status: { running: false, addresses: [] } }
        : String(url) === '/api/gateway/options' ? { providers: [] }
        : String(url) === '/api/gateway-shares' ? { libraries: [], size_bytes: 0 }
        : String(url) === '/api/profile' ? { display_name: '我' } : {}),
    }));
    vi.stubGlobal('fetch', fetchMock);
    renderAt('/settings/gateway');
    await waitFor(
      () => expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/gateway')).toBe(true),
      { timeout: 5000 },
    );
    const profileCalls = () => fetchMock.mock.calls.filter(([url]) => String(url) === '/api/profile').length;
    await waitFor(() => expect(profileCalls()).toBeGreaterThan(0));

    const hosts = sseCalls.filter(options => options?.onTeamLibraryChanged);
    expect(hosts.length).toBeGreaterThan(0);
    const shell = hosts.at(-1)!;
    expect(shell.onConnect).toBeInstanceOf(Function);
    act(() => shell.onGatewayTask?.({
      task_id: 'gateway-live', kind: 'text', key_name: '网关同事', route_id: 'text-model',
      member_alias: 'Local', member_trail: ['Local'], phase: null, status: 'running',
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
      prompt: null, n: 0, outputs: 0, output_types: [], error: null,
    }));
    expect(screen.getByText('网关同事')).toBeInTheDocument();

    act(() => {
      shell.onTeamLibraryChanged?.({
        library_id: 'lib_a', asset_id: 'ta_1', kind: 'generation', author: '阿岚',
        change: 'added', title: '雨夜城门', status: 'ready', mime_type: 'image/png',
      });
    });
    expect(await screen.findByText('雨夜城门')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复刻' })).toBeInTheDocument();

    const before = profileCalls();
    act(() => { shell.onConnect?.(); });
    await waitFor(() => expect(profileCalls()).toBe(before + 1));
  });

  it('opens exactly one /events stream for the whole shell', async () => {
    connection.forceReady = true;
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url) === '/events') {
        return new Response(new ReadableStream({ start() {} }), { headers: { 'Content-Type': 'text/event-stream' } });
      }
      return { ok: true, json: async () => (String(url) === '/api/profile' ? { display_name: '我' } : {}) };
    });
    vi.stubGlobal('fetch', fetchMock);
    const view = renderAt('/settings');
    const eventStreams = () => fetchMock.mock.calls.filter(([url]) => String(url) === '/events').length;

    await waitFor(() => expect(eventStreams()).toBe(1));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(eventStreams()).toBe(1);
    view.unmount();
  });

  it('imports history images from the global asset panel directly into the home composer', async () => {
    (URL as unknown as { createObjectURL?: unknown }).createObjectURL ??= vi.fn(() => 'blob:shell-test');
    (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL ??= vi.fn();
    const historyItem = {
      job_id: 'hist-1',
      output_index: 0,
      kind: 'image',
      filename: 'home-ref.png',
      prompt: '首页测试图',
      url: '/api/raw/home-ref.png',
      thumbnail_url: '/api/thumb/home-ref.png',
      width: 512,
      height: 512,
      duration: null,
      text_preview: null,
      submitted_at: '2026-12-08T10:00:00Z',
    };
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s === '/api/raw/home-ref.png') {
        return new Response(new Blob(['png-bytes'], { type: 'image/png' }), {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }
      if (s.startsWith('/api/history')) {
        return { ok: true, json: async () => ({ items: [historyItem], next_cursor: null }) };
      }
      if (s.startsWith('/api/gallery/recent')) {
        return { ok: true, json: async () => ({ items: [] }) };
      }
      if (s.startsWith('/api/keys')) {
        return { ok: true, json: async () => ({ keys: [], default_alias: null }) };
      }
      if (s.startsWith('/api/ui-prefs')) {
        return { ok: true, json: async () => ({}) };
      }
      return { ok: true, json: async () => ({ jobs: [], sessions: [], items: [] }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    renderAt('/');
    fireEvent.click(screen.getByLabelText('打开创作资产'));

    const panel = await screen.findByRole('complementary', { name: '创作资产' });
    fireEvent.click(await within(panel).findByRole('checkbox', { name: '选择 home-ref.png' }));
    fireEvent.click(within(panel).getByRole('button', { name: '用作参考' }));

    expect(await screen.findAllByTestId('reference-stack-item')).toHaveLength(1);
    expect(screen.getByText('已加入参考图')).toBeInTheDocument();
    expect(screen.queryByText(/请进入.*使用素材/)).toBeNull();
  });
});

// The updater owns one polling loop across shell and settings, including reload recovery.
describe('in-app update controls', () => {
  const readyUpdate: UpdateState = { runtime_mode: 'bundle', current: '5.129.0', status: 'ready', to: '5.130.0', ready: '5.130.0',
    maintenance: false, waiting: 0, phase: 'idle', service_mode: false };
  const downloading: UpdateState = { ...readyUpdate, status: 'downloading', to: '5.131.0', ready: null,
    bytes: 42 * 1024 * 1024, total: 100 * 1024 * 1024, rate: 100 * 1024 };
  beforeEach(() => {
    sessionStorage.removeItem('atelier:pending-update');
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    sessionStorage.removeItem('atelier:pending-update');
    vi.restoreAllMocks();
  });
  function updateServer({ state = readyUpdate, applyStatus = 202, result = null as unknown, notes = {
    available: false, from: '5.129.0', to: '5.130.0', total_versions: 0, shown_versions: 0, entries: [],
  } as unknown } = {}) {
    const network = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/connection/status') return new Response(JSON.stringify({ service: 'game-atelier', instance_id: 'old' }));
      if (input.startsWith('/api/update/notes')) return new Response(JSON.stringify(notes));
      if (input === '/api/update/apply') return new Response(JSON.stringify(applyStatus === 202 ? { update_id: 'update-one' } : { detail: '正在更新' }), { status: applyStatus });
      if (input.startsWith('/api/update/result')) return new Response(JSON.stringify(result));
      if (input === '/api/update/cancel') return new Response(JSON.stringify({ status: 'cancelled' }));
      if (input === '/api/update/check' && init?.method === 'POST') return new Response(JSON.stringify({ ...state, status: 'checking' }));
      return new Response(JSON.stringify(state));
    });
    vi.stubGlobal('fetch', network);
    return network;
  }
  async function renderUpdater(mode: 'source' | 'bundle' = 'bundle', latest: string | null = null) {
    const { UpdateProvider, UpdateButton, AboutSection } = await import('./UpdateControl');
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(<UpdateProvider runtimeMode={mode} latestRelease={latest}><UpdateButton /><AboutSection /></UpdateProvider>); });
    return view;
  }
  async function startUpdate() {
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: '更新' })[0]); });
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '重启以更新' })); });
  }
  it('places the update button to the left of the assets button in the top bar', async () => {
    const network = vi.fn(async (input: string) => {
      if (input === '/api/update/state') return new Response(JSON.stringify(readyUpdate));
      if (input.startsWith('/api/gallery/recent')) return new Response(JSON.stringify({ items: [] }));
      return new Response(JSON.stringify({ keys: [], jobs: [], sessions: [] }));
    });
    vi.stubGlobal('fetch', network);
    const { hook } = memoryLocation({ path: '/', static: true });
    await act(async () => {
      render(<Router hook={hook}><AppShell runtimeMode="bundle" /></Router>);
    });
    const updateBtn = screen.getByRole('button', { name: '更新' });
    const assetsBtn = screen.getByRole('button', { name: '打开创作资产' });
    expect(updateBtn.compareDocumentPosition(assetsBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it('shows the ready bundle button and preserves the legacy release link', async () => {
    updateServer();
    const view = await renderUpdater();
    expect(await hoverHint(screen.getAllByRole('button', { name: '更新' })[0])).toHaveTextContent('查看 v5.130.0 更新内容并更新');
    view.unmount();
    updateServer({ state: { ...readyUpdate, runtime_mode: 'legacy_bundle' } });
    await renderUpdater('bundle', '5.130.0');
    expect(screen.getByRole('link', { name: '有新版本 5.130.0' })).toHaveAttribute('href', 'https://github.com/ZhongBiao-zheng/Cobrush-releases/releases/tag/v5.130.0');
  });
  it('shows preparing, downloading with live speed, and verifying stages before ready', async () => {
    updateServer({ state: { ...readyUpdate, status: 'preparing', to: '5.131.0', ready: null } });
    const prepView = await renderUpdater();
    expect(screen.queryByRole('button', { name: '更新' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('准备下载');
    expect(screen.getByText('准备下载 5.131.0')).toBeInTheDocument();
    prepView.unmount();

    updateServer({ state: downloading });
    const dlView = await renderUpdater();
    const pill = screen.getByRole('status');
    expect(pill).toHaveTextContent('下载中');
    expect(pill).toHaveTextContent('100 KB/s');
    expect(await hoverHint(pill)).toHaveTextContent('下载 5.131.0 · 42% · 剩约 10 分钟');
    expect(screen.getByText('下载中 5.131.0 · 100 KB/s · 42% · 剩约 10 分钟')).toBeInTheDocument();
    dlView.unmount();

    updateServer({ state: { ...readyUpdate, status: 'verifying', to: '5.131.0', ready: null } });
    await renderUpdater();
    expect(screen.getByRole('status')).toHaveTextContent('校验中…');
    expect(screen.getByText('校验 5.131.0 中…')).toBeInTheDocument();
  });
  it('opens the update notes dialog before restarting even for patch updates', async () => {
    const patchReady: UpdateState = { ...readyUpdate, current: '5.129.0', to: '5.129.1', ready: '5.129.1' };
    const network = updateServer({ state: patchReady });
    await renderUpdater();
    const btn = screen.getAllByRole('button', { name: '更新' })[0];
    expect(await hoverHint(btn)).toHaveTextContent('查看 v5.129.1 更新内容并更新');
    await act(async () => { fireEvent.click(btn); });
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('更新到 v5.129.1')).toBeInTheDocument();
    expect(network.mock.calls.some(([path]) => path === '/api/update/apply')).toBe(false);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: '重启以更新' })); });
    const applyCall = network.mock.calls.find(([path]) => path === '/api/update/apply');
    expect(JSON.parse(String(applyCall?.[1]?.body))).toEqual({ to: '5.129.1' });
  });
  it('describes only the latest version once it is ready', async () => {
    updateServer();
    await renderUpdater();
    const buttons = screen.getAllByRole('button', { name: '更新' });
    expect(buttons).toHaveLength(2);
    expect(await hoverHint(buttons[0])).toHaveTextContent('查看 v5.130.0 更新内容并更新');
    expect(screen.getByText('5.129.0')).toBeInTheDocument();
    expect(screen.getByText('5.130.0 已就绪')).toBeInTheDocument();
    expect(screen.queryByText(/下载中/)).not.toBeInTheDocument();
    expect(buttons[1]).toBeEnabled();
  });
  it('source mode links to the new release notes without starting an update', async () => {
    const network = updateServer({ state: { ...readyUpdate, runtime_mode: 'source' } });
    await renderUpdater('source', '5.130.0');
    expect(screen.getByRole('link', { name: '新版本 5.130.0' })).toHaveAttribute('href', 'https://github.com/ZhongBiao-zheng/Cobrush-releases/releases/tag/v5.130.0');
    expect(network.mock.calls.some(([path]) => path === '/api/update/apply')).toBe(false);
  });
  it('shows aggregated release notes in the update dialog and falls back to GitHub link when unavailable', async () => {
    updateServer({
      state: { ...readyUpdate, current: '5.128.0', ready: '5.130.0', to: '5.130.0' },
      notes: {
        available: true,
        from: '5.128.0',
        to: '5.130.0',
        total_versions: 2,
        shown_versions: 2,
        entries: [
          {
            version: '5.130.0',
            date: '2026-12-04',
            headline: '新版',
            changes: [
              { kind: 'feat', text: '支持更新弹窗内直接查看更新内容。' },
              { kind: 'fix', text: '修复连接测试状态同步。' },
            ],
          },
          {
            version: '5.129.0',
            date: '2026-12-03',
            headline: '旧版',
            changes: [{ kind: 'feat', text: '供应商改名生效。' }],
          },
        ],
      },
    });
    const view = await renderUpdater();
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: '更新' })[0]); });
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('更新到 v5.130.0')).toBeInTheDocument();
    expect(within(dialog).getByText('自 v5.128.0 以来的更新内容')).toBeInTheDocument();
    expect(within(dialog).getByText('2 个版本 · v5.129.0 – v5.130.0')).toBeInTheDocument();
    expect(within(dialog).getByRole('heading', { name: '新增' })).toBeInTheDocument();
    expect(within(dialog).getByRole('heading', { name: '修复' })).toBeInTheDocument();
    expect(within(dialog).getByText(/支持更新弹窗内直接查看更新内容/)).toBeInTheDocument();
    expect(within(dialog).getByText(/供应商改名生效/)).toBeInTheDocument();
    expect(within(dialog).queryByRole('link', { name: /GitHub/ })).not.toBeInTheDocument();
    view.unmount();

    updateServer();
    await renderUpdater();
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: '更新' })[0]); });
    expect(within(screen.getByRole('dialog')).getByRole('link', { name: /在 GitHub 查看更新内容/ }))
      .toHaveAttribute('href', 'https://github.com/ZhongBiao-zheng/Cobrush-releases/releases/tag/v5.130.0');
  });
  it('shows a 409 reason without entering recovery', async () => {
    updateServer({ applyStatus: 409 });
    await renderUpdater();
    await startUpdate();
    expect(screen.getByRole('alert')).toHaveTextContent('正在更新');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(sessionStorage.getItem('atelier:pending-update')).toBeNull();
  });
  it('waits after 202, allows cancellation, and does not include job waiting in the restart budget', async () => {
    updateServer({ state: { ...readyUpdate, waiting: 2, waiting_counts: { jobs: 1, approvals: 1 } } });
    await renderUpdater();
    await startUpdate();
    const applyCall = vi.mocked(fetch).mock.calls.find(([path]) => path === '/api/update/apply');
    expect(JSON.parse(String(applyCall?.[1]?.body))).toEqual({ to: '5.130.0' });
    // 等任务期间不挡界面：底部状态胶囊，没有模态。
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText(/等待 2 个任务/)).toBeInTheDocument();
    expect(screen.getByText('1 个 Agent 操作待确认')).toBeInTheDocument();
    expect(JSON.parse(sessionStorage.getItem('atelier:pending-update')!).restartAt).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60_000); });
    expect(screen.getByText(/等待 2 个任务/)).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '取消更新' })); });
    expect(sessionStorage.getItem('atelier:pending-update')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.queryByText(/等待 2 个任务/)).not.toBeInTheDocument();
  });
  it('restores cancellation when a transient probe failure resolves to the same waiting transaction', async () => {
    const network = updateServer({ state: { ...readyUpdate, update_id: 'update-one', phase: 'waiting',
      maintenance: true, waiting: 1, waiting_counts: { approvals: 1 } } });
    await renderUpdater();
    await startUpdate();
    const respond = network.getMockImplementation()!;
    let failProbe = true;
    network.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/connection/status' && failProbe) {
        failProbe = false;
        throw new Error('temporary timeout');
      }
      return respond(path, init);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByRole('dialog')).toHaveTextContent('重启中');
    expect(screen.queryByRole('button', { name: '取消更新' })).not.toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByText('1 个 Agent 操作待确认')).toBeInTheDocument();
    expect(JSON.parse(sessionStorage.getItem('atelier:pending-update')!).restartAt).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(6 * 60_000); });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '取消更新' })); });
    expect(sessionStorage.getItem('atelier:pending-update')).toBeNull();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
  it('reloads on a new instance without requiring an observed disconnect, then waits for its result', async () => {
    const { updateNavigation } = await import('@/api/update');
    const reload = vi.spyOn(updateNavigation, 'reload').mockImplementation(() => {});
    const network = updateServer();
    const view = await renderUpdater();
    await startUpdate();
    network.mockImplementation(async (path: string) => new Response(JSON.stringify(path === '/api/connection/status'
      ? { service: 'game-atelier', instance_id: 'new' }
      : path.startsWith('/api/update/result') ? null : readyUpdate)));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(reload).toHaveBeenCalledOnce();
    expect(JSON.parse(sessionStorage.getItem('atelier:pending-update')!).instance).toBe('new');
    view.unmount();
    await renderUpdater();
    expect(screen.getByRole('dialog')).toHaveTextContent('重启中');
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    network.mockImplementation(async (path: string) => new Response(JSON.stringify(path === '/api/connection/status'
      ? { service: 'game-atelier', instance_id: 'new' }
      : path.startsWith('/api/update/result') ? { update_id: 'update-one', status: 'failed', reason: '新版未启动，已恢复旧版' } : readyUpdate)));
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByRole('alert')).toHaveTextContent('新版未启动，已恢复旧版');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(reload).toHaveBeenCalledOnce();
  });
  it('shows blocked reason and supports an explicit recheck', async () => {
    const network = updateServer({ state: { ...readyUpdate, status: 'blocked', ready: null, reason: '系统拒绝运行新版' } });
    await renderUpdater();
    expect(screen.queryByRole('button', { name: '更新' })).not.toBeInTheDocument();
    expect(screen.getByText('系统拒绝运行新版')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '检查' })); });
    expect(network.mock.calls.some(([path, init]) => path === '/api/update/check' && init?.method === 'POST')).toBe(true);
    expect(screen.getByText('检查中…')).toBeInTheDocument();
  });
  it.each([false, true])('uses the %s service-mode restart budget, then clears persisted progress', async service => {
    updateServer();
    sessionStorage.setItem('atelier:pending-update', JSON.stringify({ id: 'update-one', instance: 'old', to: '5.130.0', service,
      restartAt: Date.now() - (service ? 6 : 4) * 60_000 }));
    await renderUpdater();
    expect(screen.getByRole('dialog')).toHaveTextContent('重启中');
    await act(async () => { await vi.advanceTimersByTimeAsync(62_000); });
    expect(screen.getByRole('alert')).toHaveTextContent('Cobrush 没有自动恢复，请重新打开 Cobrush');
    expect(sessionStorage.getItem('atelier:pending-update')).toBeNull();
  });
  it('clears successful results silently after page reload', async () => {
    updateServer({ result: { update_id: 'update-one', status: 'succeeded' } });
    sessionStorage.setItem('atelier:pending-update', JSON.stringify({ id: 'update-one', instance: 'old', to: '5.130.0', service: false, restartAt: Date.now() }));
    await renderUpdater();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(sessionStorage.getItem('atelier:pending-update')).toBeNull();
  });
});

describe('sidebar navigation mode', () => {
  function mockShellFetch(prefs: Record<string, unknown> = {}) {
    const mock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/ui-prefs') return new Response(JSON.stringify({ prefs }));
      if (url.startsWith('/api/ui-prefs/')) return new Response(JSON.stringify({ ok: true }));
      if (url.startsWith('/api/gallery/recent')) return new Response(JSON.stringify({ items: [] }));
      if (url.startsWith('/api/canvas/projects/')) return new Response(JSON.stringify({ detail: 'not found' }), { status: 404 });
      if (url.startsWith('/api/canvas/projects')) return new Response(JSON.stringify({ projects: [] }));
      if (url.startsWith('/api/canvas/ui-preferences')) {
        return new Response(JSON.stringify({
          revision: 1,
          image_toolbar: { visible_actions: [] },
          generation_defaults: { text: {}, image: {}, video: {}, audio: {} },
        }));
      }
      if (url.includes('/assets')) return new Response(JSON.stringify({ assets: [] }));
      return new Response(JSON.stringify({ keys: [], jobs: [], sessions: [], items: [], assets: [] }));
    });
    vi.stubGlobal('fetch', mock);
    return mock;
  }

  it('toggles between top bar and sidebar mode and persists preference to server and localStorage', async () => {
    const fetchMock = mockShellFetch();
    renderAt('/');

    expect(document.documentElement.dataset.navMode).toBe('top');
    expect(screen.queryByTestId('app-sidebar')).toBeNull();

    fireEvent.click(screen.getByTestId('nav-mode-toggle'));

    expect(document.documentElement.dataset.navMode).toBe('sidebar');
    expect(screen.getByTestId('app-sidebar')).toBeInTheDocument();
    expect(window.localStorage.getItem('atelier:nav-mode')).toBe('sidebar');
    await waitFor(() => {
      const putCall = fetchMock.mock.calls.find(([url, init]) => String(url) === '/api/ui-prefs/nav-mode' && init?.method === 'PUT');
      expect(putCall).toBeDefined();
      expect(JSON.parse(String(putCall?.[1]?.body))).toEqual({ value: 'sidebar' });
    });

    fireEvent.click(screen.getByTestId('nav-mode-toggle'));
    expect(document.documentElement.dataset.navMode).toBe('top');
    expect(screen.queryByTestId('app-sidebar')).toBeNull();
    expect(window.localStorage.getItem('atelier:nav-mode')).toBe('top');
  });

  it('hydrates sidebar mode from /api/ui-prefs on load', async () => {
    mockShellFetch({ 'nav-mode': 'sidebar' });
    renderAt('/');
    expect(await screen.findByTestId('app-sidebar')).toBeInTheDocument();
    expect(document.documentElement.dataset.navMode).toBe('sidebar');
  });

  it('falls back to top bar below 768px without overwriting stored sidebar preference', () => {
    window.localStorage.setItem('atelier:nav-mode', 'sidebar');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 375 });
    mockShellFetch();
    renderAt('/');

    expect(document.documentElement.dataset.navMode).toBe('top');
    expect(screen.queryByTestId('app-sidebar')).toBeNull();
    expect(window.localStorage.getItem('atelier:nav-mode')).toBe('sidebar');
  });

  it.each([
    ['/Canvas/', '/canvas', '画布项目'],
    ['/canvas/%E0%A4%A', '/canvas', '画布项目'],
    ['/tools/%25', '/tools', 'PhotoCraft'],
    ['/tools/%E0%A4%A', '/tools', 'PhotoCraft'],
    ['/TOOLS/Removed/', '/tools', 'PhotoCraft'],
    ['/tools/missing', '/tools', 'PhotoCraft'],
  ])('keeps a usable workspace for %s', async (path, expected, heading) => {
    mockShellFetch();
    const loc = memoryLocation({ path, record: true });
    render(<Router hook={loc.hook}><AppShell /></Router>);
    expect(await screen.findByRole('heading', { name: heading })).toBeVisible();
    expect(loc.history).toEqual([expected]);
  });

  it('keeps the narrow sidebar rail on immersive canvas while hiding top bar in top mode', () => {
    mockShellFetch();
    const { unmount } = renderAt('/canvas/demo-project');
    expect(document.querySelector('[data-app-header]')).toBeNull();
    expect(screen.queryByTestId('app-sidebar')).toBeNull();
    unmount();

    window.localStorage.setItem('atelier:nav-mode', 'sidebar');
    renderAt('/canvas/demo-project');
    expect(screen.getByTestId('app-sidebar')).toBeInTheDocument();
  });

  it('renders a thin desktop titlebar in sidebar mode under data-titlebar="overlay" without duplicating toggle', () => {
    window.localStorage.setItem('atelier:nav-mode', 'sidebar');
    document.documentElement.dataset.shell = 'macos';
    document.documentElement.dataset.titlebar = 'overlay';
    mockShellFetch();
    renderAt('/');

    const header = document.querySelector('[data-app-header]');
    expect(header).not.toBeNull();
    expect(header?.querySelector('.app-sidebar-titlebar')).not.toBeNull();
    expect(screen.getAllByTestId('nav-mode-toggle')).toHaveLength(1);
    expect(within(screen.getByTestId('app-sidebar')).queryByTestId('nav-mode-toggle')).toBeNull();
  });

  it('renders rail-variant update button inside AppSidebar when a bundle update is ready', async () => {
    window.localStorage.setItem('atelier:nav-mode', 'sidebar');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/update/state') {
        return new Response(JSON.stringify({
          runtime_mode: 'bundle', current: '5.156.0', status: 'ready', to: '5.157.0', ready: '5.157.0',
          maintenance: false, waiting: 0, phase: 'idle', service_mode: false,
        }));
      }
      if (url === '/api/ui-prefs') return new Response(JSON.stringify({ prefs: { 'nav-mode': 'sidebar' } }));
      if (url.startsWith('/api/gallery/recent')) return new Response(JSON.stringify({ items: [] }));
      return new Response(JSON.stringify({ keys: [], jobs: [], sessions: [], items: [] }));
    }));
    const { hook } = memoryLocation({ path: '/', static: true });
    await act(async () => {
      render(<Router hook={hook}><AppShell runtimeMode="bundle" /></Router>);
    });
    const sidebar = screen.getByTestId('app-sidebar');
    expect(within(sidebar).getByRole('button', { name: '更新' })).toBeInTheDocument();
  });

  it('auto-switches into focused sidebar on /tools/photocraft without mutating stored top preference and restores top on leave', async () => {
    window.localStorage.setItem('atelier:nav-mode', 'top');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/tools/status') {
        return new Response(JSON.stringify({ tools: { photocraft: { ready: true, version: '0.24.4', missing_reason: null } } }));
      }
      if (url === '/api/ui-prefs') return new Response(JSON.stringify({ prefs: { 'nav-mode': 'top' } }));
      if (url.startsWith('/api/gallery/recent')) return new Response(JSON.stringify({ items: [] }));
      return new Response(JSON.stringify({ keys: [], jobs: [], sessions: [], items: [] }));
    }));

    const loc = memoryLocation({ path: '/', record: true });
    render(<Router hook={loc.hook}><AppShell /></Router>);

    // Initially in user-preferred top bar mode.
    expect(document.documentElement.dataset.navMode).toBe('top');
    expect(screen.queryByTestId('app-sidebar')).toBeNull();

    // Enter focused tool route: auto-activates 56px sidebar + contextual actions without writing localStorage.
    act(() => { loc.navigate('/tools/photocraft'); });
    const sidebar = await screen.findByTestId('app-sidebar');
    expect(document.documentElement.dataset.navMode).toBe('sidebar');
    expect(document.querySelector('[data-app-header]')).toBeNull();
    expect(window.localStorage.getItem('atelier:nav-mode')).toBe('top');
    expect(within(sidebar).getByTestId('nav-mode-toggle')).toBeDisabled();

    const toolActions = await within(sidebar).findByTestId('sidebar-tool-actions');
    expect(within(toolActions).getByRole('button', { name: '全部工具' })).toBeInTheDocument();
    expect(within(toolActions).getByRole('button', { name: '导出到 Cobrush' })).toBeInTheDocument();
    expect(within(toolActions).getByRole('button', { name: 'PhotoCraft 更多选项' })).toBeInTheDocument();

    // Leaving back to Home restores original top bar mode seamlessly.
    act(() => { loc.navigate('/'); });
    await waitFor(() => {
      expect(document.documentElement.dataset.navMode).toBe('top');
      expect(screen.queryByTestId('app-sidebar')).toBeNull();
    });
    expect(window.localStorage.getItem('atelier:nav-mode')).toBe('top');
  });

  it('keeps thin 40px overlay titlebar when entering /tools/photocraft under Electron overlay mode', async () => {
    window.localStorage.setItem('atelier:nav-mode', 'top');
    document.documentElement.dataset.shell = 'macos';
    document.documentElement.dataset.titlebar = 'overlay';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/tools/status') {
        return new Response(JSON.stringify({ tools: { photocraft: { ready: true, version: '0.24.4', missing_reason: null } } }));
      }
      if (url === '/api/ui-prefs') return new Response(JSON.stringify({ prefs: { 'nav-mode': 'top' } }));
      return new Response(JSON.stringify({ keys: [], jobs: [], sessions: [], items: [] }));
    }));

    renderAt('/tools/photocraft');
    expect(await screen.findByTestId('app-sidebar')).toBeInTheDocument();
    const header = document.querySelector('[data-app-header]');
    expect(header).not.toBeNull();
    expect(header?.querySelector('.app-sidebar-titlebar')).not.toBeNull();
    expect(within(header as HTMLElement).getByTestId('nav-mode-toggle')).toBeDisabled();
  });

  it('keeps nav-mode-toggle geometry aligned (40x40 at x=8, y=20) between top bar and sidebar modes', () => {
    window.localStorage.setItem('atelier:nav-mode', 'top');
    mockShellFetch();
    renderAt('/');

    const topHeader = document.querySelector('[data-app-header] .app-titlebar');
    expect(topHeader).toHaveClass('md:pl-2', 'lg:pl-2');
    const topToggle = screen.getByTestId('nav-mode-toggle');
    expect(topToggle).toHaveClass('size-10');

    fireEvent.click(topToggle);
    const sidebar = screen.getByTestId('app-sidebar');
    expect(sidebar).toHaveClass('pt-5');
    const sidebarToggle = within(sidebar).getByTestId('nav-mode-toggle');
    expect(sidebarToggle).toHaveClass('size-10');

    // Returning to top bar renders animated label wrappers on all primary nav tabs.
    fireEvent.click(sidebarToggle);
    expect(screen.getByTestId('nav-label-/')).toHaveTextContent('主页');
    expect(screen.getByTestId('nav-label-/studio')).toHaveTextContent('创作台');
    expect(screen.getByTestId('nav-label-/canvas')).toHaveTextContent('画布');
    expect(screen.getByTestId('nav-label-/tools')).toHaveTextContent('工具');
  });

  it('keeps visited primary tabs mounted and inert in background for instant repeat switches', async () => {
    window.localStorage.setItem('atelier:nav-mode', 'top');
    mockShellFetch();
    const loc = memoryLocation({ path: '/', record: true });
    render(<Router hook={loc.hook}><AppShell /></Router>);

    expect(screen.getByLabelText('作品集首页')).toBeInTheDocument();

    act(() => { loc.navigate('/canvas'); });
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '画布项目' })).toBeInTheDocument();
    });
    // Home stays mounted in background with inert + aria-hidden so switching back is instant.
    const homePane = screen.getByLabelText('作品集首页').parentElement;
    expect(homePane).toHaveAttribute('aria-hidden', 'true');
    expect(homePane).toHaveAttribute('inert');

    act(() => { loc.navigate('/'); });
    expect(homePane).toHaveAttribute('aria-hidden', 'false');
    expect(homePane).not.toHaveAttribute('inert');
  });
});

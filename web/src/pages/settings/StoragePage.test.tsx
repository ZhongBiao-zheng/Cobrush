import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StoragePage, storageNavigation } from './StoragePage';

const MB = 1024 ** 2;
const usage = (cache = 3 * MB) => ({
  data_root: '/Users/a/game-atelier', total_bytes: 20 * MB + cache, free_bytes: 100 * 1024 ** 3,
  categories: [
    { id: 'canvases', bytes: 12 * MB }, { id: 'studio', bytes: 0 }, { id: 'library', bytes: 0 },
    { id: 'uploads', bytes: 8 * MB }, { id: 'trash', bytes: 0 }, { id: 'cache', bytes: cache }, { id: 'other', bytes: 0 },
  ],
});

function server(fail?: { status: number; detail: string }) {
  const network = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/storage') return new Response(JSON.stringify(usage()));
    if (url === '/api/storage/clear-cache') return new Response(JSON.stringify({ ...usage(0), freed_bytes: 3 * MB }));
    if (url === '/api/data-root' && init?.method === 'POST') {
      if (fail) return new Response(JSON.stringify({ detail: fail.detail }), { status: fail.status });
      return new Response(JSON.stringify({ data_root: '/Volumes/D/Cobrush', move: { phase: 'done', mode: 'fresh' } }));
    }
    throw new Error(`unexpected ${url}`);
  });
  vi.stubGlobal('fetch', network);
  return network;
}

function desktopShell() {
  let cacheBytes = MB;
  const info = { downloadDir: '/Users/a/Downloads', downloadDirCustom: false, downloadDirMissing: false, cacheBytes };
  const shell = {
    setTheme: vi.fn(),
    storage: vi.fn(async () => ({ ...info, cacheBytes })),
    chooseFolder: vi.fn(async () => '/Volumes/D/Cobrush'),
    chooseDownloadDir: vi.fn(async () => ({ ...info, downloadDir: '/Users/a/Pictures', downloadDirCustom: true })),
    resetDownloadDir: vi.fn(async () => info),
    clearCache: vi.fn(async () => { const freed = cacheBytes; cacheBytes = 0; return freed; }),
    revealFolder: vi.fn(async () => true),
  };
  document.documentElement.dataset.shell = 'macos';
  Object.assign(window, { atelierShell: shell });
  return shell;
}

beforeEach(() => { vi.spyOn(storageNavigation, 'reload').mockImplementation(() => {}); });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete document.documentElement.dataset.shell;
  delete (window as { atelierShell?: unknown }).atelierShell;
});

describe('设置 → 存储', () => {
  it('浏览器里不渲染', () => {
    const { container } = render(<StoragePage />);
    expect(container).toBeEmptyDOMElement();
  });

  it('显示数据目录、下载目录、项目位置与分类占用，缓存合计服务端与客户端', async () => {
    server();
    desktopShell();
    render(<StoragePage />);
    expect(await screen.findByText('/Users/a/game-atelier')).toBeInTheDocument();
    expect(await screen.findByText('/Users/a/Downloads')).toBeInTheDocument();
    expect(screen.getByText('/Users/a/game-atelier/canvases')).toBeInTheDocument();
    expect(screen.getByText('上传的参考图').nextSibling).toHaveTextContent('8.0 MB');
    expect(await screen.findByText('4.0 MB')).toBeInTheDocument();
  });

  it('更换数据目录先确认，再不复制地切换并重新加载', async () => {
    const network = server();
    const shell = desktopShell();
    render(<StoragePage />);
    await screen.findByText('/Users/a/game-atelier');
    fireEvent.click(screen.getByRole('button', { name: '更换' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(shell.chooseFolder).toHaveBeenCalled();
    expect(within(dialog).getByText('/Volumes/D/Cobrush')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '切换' }));
    await waitFor(() => expect(storageNavigation.reload).toHaveBeenCalledOnce());
    const call = network.mock.calls.find(([url]) => url === '/api/data-root');
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ path: '/Volumes/D/Cobrush', copy_data: false });
  });

  it('更换被拒时就地显示原因、不重新加载', async () => {
    server({ status: 409, detail: '有 2 个生成正在进行，完成后再更换数据目录' });
    desktopShell();
    render(<StoragePage />);
    await screen.findByText('/Users/a/game-atelier');
    fireEvent.click(screen.getByRole('button', { name: '更换' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '切换' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('有 2 个生成正在进行');
    expect(storageNavigation.reload).not.toHaveBeenCalled();
  });

  it('清理缓存确认后同时清服务端与客户端', async () => {
    server();
    const shell = desktopShell();
    render(<StoragePage />);
    await screen.findByText('4.0 MB');
    fireEvent.click(screen.getByRole('button', { name: '清理' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '清理' }));
    await waitFor(() => expect(shell.clearCache).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole('button', { name: '清理' })).toBeDisabled());
  });

  it('改下载目录用外壳的选择框，改过后可恢复默认', async () => {
    server();
    const shell = desktopShell();
    render(<StoragePage />);
    await screen.findByText('/Users/a/Downloads');
    fireEvent.click(screen.getByRole('button', { name: '更改' }));
    expect(await screen.findByText('/Users/a/Pictures')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
    await waitFor(() => expect(shell.resetDownloadDir).toHaveBeenCalledOnce());
  });
});

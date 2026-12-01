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

function server({ fail, kind = 'empty' }: { fail?: { status: number; detail: string }; kind?: string } = {}) {
  let polls = 0;
  const network = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/storage') return new Response(JSON.stringify(usage()));
    if (url === '/api/storage/clear-cache') return new Response(JSON.stringify({ ...usage(0), freed_bytes: 3 * MB }));
    if (url === '/api/data-root/check') {
      if (fail) return new Response(JSON.stringify({ detail: fail.detail }), { status: fail.status });
      return new Response(JSON.stringify({ kind, path: '/Volumes/D/Cobrush', current: '/Users/a/game-atelier' }));
    }
    if (url === '/api/data-root' && init?.method === 'POST') {
      const copy = JSON.parse(String(init.body)).copy_data;
      return new Response(JSON.stringify({ data_root: '/Users/a/game-atelier',
        move: copy ? { phase: 'copying', mode: 'copy', copied_bytes: 0, total_bytes: 10 * MB } : { phase: 'done', mode: 'fresh' } }));
    }
    if (url === '/api/data-root') {
      polls += 1;
      return new Response(JSON.stringify({ data_root: '/Volumes/D/Cobrush', move: polls > 1
        ? { phase: 'done', mode: 'copy' } : { phase: 'copying', mode: 'copy', copied_bytes: 5 * MB, total_bytes: 10 * MB } }));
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
    expect(screen.getByText('实时自动保存，无需手动')).toBeInTheDocument();
    // 大的在前、空的分类不列。
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(['画布项目12.0 MB', '参考图8.0 MB']);
    expect(await screen.findByText('4.0 MB')).toBeInTheDocument();
  });

  const body = (network: ReturnType<typeof server>) =>
    JSON.parse(String(network.mock.calls.find(([url, init]) => url === '/api/data-root' && init?.method === 'POST')?.[1]?.body));

  it('选到空文件夹：确认框给出两条路，默认从空白开始，不复制', async () => {
    const network = server();
    const shell = desktopShell();
    render(<StoragePage />);
    await screen.findByText('/Users/a/game-atelier');
    fireEvent.click(screen.getByRole('button', { name: '切换' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(shell.chooseFolder).toHaveBeenCalled();
    expect(within(dialog).getByText('/Volumes/D/Cobrush')).toBeInTheDocument();
    expect(within(dialog).getByText('/Users/a/game-atelier')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: '复制当前数据过去' })).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '从空白开始' }));
    await waitFor(() => expect(storageNavigation.reload).toHaveBeenCalledOnce());
    expect(body(network)).toEqual({ path: '/Volumes/D/Cobrush', copy_data: false });
  });

  it('复制当前数据过去：显示进度，完成后重新加载', async () => {
    const network = server();
    desktopShell();
    render(<StoragePage />);
    await screen.findByText('/Users/a/game-atelier');
    fireEvent.click(screen.getByRole('button', { name: '切换' }));
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: '复制当前数据过去' }));
    expect(await screen.findByText(/迁移中/)).toBeInTheDocument();
    await waitFor(() => expect(storageNavigation.reload).toHaveBeenCalledOnce(), { timeout: 3000 });
    expect(body(network)).toEqual({ path: '/Volumes/D/Cobrush', copy_data: true });
  });

  it('选到已有 Cobrush 数据的文件夹：只有切换，没有复制', async () => {
    server({ kind: 'existing' });
    desktopShell();
    render(<StoragePage />);
    await screen.findByText('/Users/a/game-atelier');
    fireEvent.click(screen.getByRole('button', { name: '切换' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).queryByRole('button', { name: '复制当前数据过去' })).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: '切换' }));
    await waitFor(() => expect(storageNavigation.reload).toHaveBeenCalledOnce());
  });

  it('不能用的文件夹：在数据目录那一行显示原因，不弹确认框', async () => {
    server({ fail: { status: 409, detail: '这个文件夹不是空的，请在里面新建一个子文件夹再选' } });
    desktopShell();
    render(<StoragePage />);
    await screen.findByText('/Users/a/game-atelier');
    fireEvent.click(screen.getByRole('button', { name: '切换' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('这个文件夹不是空的');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(storageNavigation.reload).not.toHaveBeenCalled();
  });

  it('清理缓存直接执行，同时清服务端与客户端', async () => {
    server();
    const shell = desktopShell();
    render(<StoragePage />);
    await screen.findByText('4.0 MB');
    fireEvent.click(screen.getByRole('button', { name: '清理' }));
    await waitFor(() => expect(shell.clearCache).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole('button', { name: '清理' })).toBeDisabled());
  });

  it('打开按钮只告诉外壳种类', async () => {
    server();
    const shell = desktopShell();
    render(<StoragePage />);
    await screen.findByText('/Users/a/Downloads');
    for (const button of screen.getAllByRole('button', { name: '打开' })) fireEvent.click(button);
    expect(shell.revealFolder.mock.calls).toEqual([['data'], ['downloads'], ['projects']]);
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

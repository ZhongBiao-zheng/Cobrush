import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AssetPanel } from './AssetPanel';
import { loadUiPrefs, saveUiPref } from '@/lib/uiPrefs';

vi.mock('@/lib/uiPrefs', () => ({ loadUiPrefs: vi.fn(), saveUiPref: vi.fn() }));
vi.mock('@/api/history', async importOriginal => ({
  ...await importOriginal<typeof import('@/api/history')>(),
  listHistory: vi.fn(async () => ({ items: [], next_cursor: null })),
}));
vi.mock('./LibraryPanel', () => ({ LibraryPanel: () => <div>我的文件夹</div> }));
vi.mock('./OnlineAssetLibraryView', () => ({ OnlineAssetLibraryView: () => <div>在线参考目录</div> }));
const props = { onHistoryReference: vi.fn(), onClose: vi.fn() };

it('opens history by default and remembers the library tab', async () => {
  vi.mocked(loadUiPrefs).mockResolvedValue({});
  render(<AssetPanel {...props} />);
  expect(await screen.findByText('还没有生成记录')).toBeVisible();
  fireEvent.mouseDown(screen.getByRole('tab', { name: '素材库' }));
  await waitFor(() => expect(screen.getByText('我的文件夹')).toBeVisible());
  expect(saveUiPref).toHaveBeenCalledWith('asset-panel', 'library');
});

it('restores the tab and keeps direct save operations in the library', async () => {
  vi.mocked(loadUiPrefs).mockResolvedValue({ 'asset-panel': 'library' });
  const view = render(<AssetPanel {...props} />);
  await waitFor(() => expect(screen.getByRole('tab', { name: '素材库' })).toHaveAttribute('aria-selected', 'true'));
  view.unmount();
  vi.mocked(loadUiPrefs).mockResolvedValue({ 'asset-panel': 'history' });
  render(<AssetPanel {...props} openLibrary />);
  expect(screen.getByRole('tab', { name: '素材库' })).toHaveAttribute('aria-selected', 'true');
});

it('switches inline between 我的资产 and 在线素材 without opening a separate modal and exposes 5 resize handles', async () => {
  vi.mocked(loadUiPrefs).mockResolvedValue({});
  render(<AssetPanel {...props} />);
  expect(screen.getByRole('separator', { name: '调整资产库宽度' })).toBeInTheDocument();
  expect(screen.getByRole('separator', { name: '调整资产库上边缘' })).toBeInTheDocument();
  expect(screen.getByRole('separator', { name: '调整资产库下边缘' })).toBeInTheDocument();
  expect(screen.getByLabelText('拖动左上角调整资产库大小')).toBeInTheDocument();
  expect(screen.getByLabelText('拖动左下角调整资产库大小')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('tab', { name: '在线素材' }));
  await waitFor(() => expect(screen.getByText('在线参考目录')).toBeVisible());
  expect(screen.queryByRole('dialog')).toBeNull();
});

it.each(['app', 'canvas'])('keeps persisted and expanded bounds below the %s header', async mode => {
  const header = document.createElement('header');
  if (mode === 'canvas') header.className = 'canvas-editor-top';
  else header.setAttribute('data-app-header', '');
  header.getBoundingClientRect = () => ({
    top: 0, left: 0, right: 1440, bottom: 80, width: 1440, height: 80, x: 0, y: 0, toJSON: () => ({}),
  });
  document.body.appendChild(header);
  try {
    // 模拟历史持久化存盘里越界贴顶的 top: 16
    vi.mocked(loadUiPrefs).mockResolvedValue({ 'asset-panel-bounds': { width: 420, top: 16, bottom: 24 } });
    render(<AssetPanel {...props} />);
    const aside = screen.getByRole('complementary', { name: '创作资产' });
    await waitFor(() => expect(aside.style.top).toBe('84px'));

    // 点击「展开资产库」也不越过顶栏
    fireEvent.click(screen.getByRole('button', { name: '展开资产库' }));
    expect(aside.style.top).toBe('84px');
  } finally {
    header.remove();
  }
});

it('styles secondary tabs with rounded focus ring and without ghost square hover borders', async () => {
  vi.mocked(loadUiPrefs).mockResolvedValue({});
  render(<AssetPanel {...props} openLibrary />);
  const historyTab = await screen.findByRole('tab', { name: '生成历史' });
  const libraryTab = screen.getByRole('tab', { name: '素材库' });
  const templatesTab = screen.getByRole('tab', { name: '模板' });
  for (const tab of [historyTab, libraryTab, templatesTab]) {
    expect(tab.className).not.toContain('rounded-none');
    expect(tab.className).toContain('rounded-md');
    expect(tab.className).toContain('border-0');
    expect(tab.className).toContain('hover:border-transparent');
    expect(tab.className).toContain('hover:backdrop-blur-none');
  }
});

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

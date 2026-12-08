import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { deleteHistoryOutputs, downloadHistory, listHistory, type HistoryItem, type HistoryReference } from '@/api/history';
import { HistoryPanel, dayLabel } from './HistoryPanel';
import { readTeamMedia } from './teamAssetUse';

vi.mock('@/api/history', async original => ({
  ...await original<typeof import('@/api/history')>(), listHistory: vi.fn(), downloadHistory: vi.fn(), deleteHistoryOutputs: vi.fn(),
}));
vi.mock('@/lib/uiPrefs', () => ({ loadUiPrefs: async () => ({}), saveUiPref: vi.fn() }));
vi.mock('./teamAssetUse', () => ({ readTeamMedia: vi.fn() }));
const row = (id: string): HistoryItem => ({
  job_id: id, output_index: 0, kind: 'image', filename: id + '.png', prompt: id, url: '/' + id,
  width: 120, height: 90, duration: null, text_preview: null, thumbnail_url: '/thumb/' + id,
  submitted_at: '2026-11-26T10:00:00',
});
const rows = ['a', 'b', 'c'].map(row);
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listHistory).mockImplementation(async (_kind, q, cursor) => q ? { items: [], next_cursor: null }
    : cursor ? { items: [row('d')], next_cursor: null } : { items: rows, next_cursor: 'page-2' });
});

it('groups by local calendar dates across a year boundary', () => {
  const now = new Date(2026, 0, 1, 10);
  expect(dayLabel('2026-01-01T00:01:00', now)).toBe('今天');
  expect(dayLabel('2025-12-31T23:50:00', now)).toBe('昨天');
  expect(dayLabel('2025-12-30T09:00:00', now)).toBe('2025年12月30日');
});

it('selects a range in output order, downloads it, and selects later pages only from list focus', async () => {
  render(<HistoryPanel onReference={vi.fn()} />);
  fireEvent.click(await screen.findByRole('checkbox', { name: '选择 a.png' }));
  fireEvent.click(screen.getByRole('button', { name: 'c' }), { shiftKey: true });
  fireEvent.click(within(screen.getByRole('toolbar')).getByRole('button', { name: '下载' }));
  await waitFor(() => expect(downloadHistory).toHaveBeenCalledWith(rows));
  const list = screen.getByRole('region', { name: '生成历史' });
  fireEvent.keyDown(document.body, { key: 'a', ctrlKey: true });
  expect(listHistory).toHaveBeenCalledTimes(1);
  list.focus();
  fireEvent.keyDown(list, { key: 'a', metaKey: true });
  await waitFor(() => expect(screen.getByRole('toolbar')).toHaveTextContent('已选 4 项'));
  fireEvent.keyDown(list, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('toolbar')).toBeNull());
});

it('clears selection on search and routes the selected files in history order', async () => {
  const files: File[] = [];
  const onReference = vi.fn(async (items: HistoryReference[]) => {
    for (const item of items) files.push(await item.read());
  });
  vi.mocked(readTeamMedia).mockImplementation(async (_url, entry) => new File(['img'], entry.title));
  render(<HistoryPanel onReference={onReference} />);
  fireEvent.click(await screen.findByRole('checkbox', { name: '选择 a.png' }));
  fireEvent.click(screen.getByRole('checkbox', { name: '选择 b.png' }));
  fireEvent.click(within(screen.getByRole('toolbar')).getByRole('button', { name: '用作参考' }));
  await waitFor(() => expect(onReference).toHaveBeenCalledOnce());
  await waitFor(() => expect(files.map(file => file.name)).toEqual(['a.png', 'b.png']));
  fireEvent.change(screen.getByRole('textbox', { name: '按提示词搜索' }), { target: { value: '海边' } });
  expect(await screen.findByText('没有匹配的记录')).toBeVisible();
});

it('deletes selected slots in one job without confirmation', async () => {
  vi.mocked(listHistory).mockResolvedValue({ items: [rows[0], { ...rows[0], output_index: 1 }, rows[1]], next_cursor: null });
  vi.mocked(deleteHistoryOutputs).mockResolvedValue({ trash_id: 'entry' });
  render(<HistoryPanel onReference={vi.fn()} />);
  const checks = await screen.findAllByRole('checkbox', { name: '选择 a.png' });
  checks.forEach(check => fireEvent.click(check));
  fireEvent.click(within(screen.getByRole('toolbar')).getByRole('button', { name: '删除' }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(deleteHistoryOutputs).toHaveBeenCalledWith('a', [0, 1]);
  await waitFor(() => expect(screen.queryAllByRole('checkbox', { name: '选择 a.png' })).toHaveLength(0));
  expect(deleteHistoryOutputs).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('checkbox', { name: '选择 b.png' })).toBeInTheDocument();
});

it('waits for composition and keeps the previous page visible until search finishes', async () => {
  let finish!: (value: { items: HistoryItem[]; next_cursor: null }) => void;
  vi.mocked(listHistory).mockImplementation(async (_kind, q) => q
    ? new Promise(resolve => { finish = resolve; }) : { items: rows, next_cursor: null });
  render(<HistoryPanel onReference={vi.fn()} />);
  await screen.findByRole('button', { name: 'a' });
  const input = screen.getByRole('textbox', { name: '按提示词搜索' });
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: 'shan' } });
  await new Promise(resolve => setTimeout(resolve, 300));
  expect(listHistory).toHaveBeenCalledTimes(1);
  fireEvent.change(input, { target: { value: '山' } });
  fireEvent.compositionEnd(input);
  expect(listHistory).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(listHistory).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('button', { name: 'a' })).toBeVisible();
  finish({ items: [row('山')], next_cursor: null });
  expect(await screen.findByRole('button', { name: '山' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'a' })).toBeNull();
});

it('renders history kind filter pills without 文本 and falls back cleanly on stale saved text filter', async () => {
  render(<HistoryPanel onReference={vi.fn()} />);
  const group = await screen.findByRole('radiogroup', { name: '类型筛选' });
  const radios = within(group).getAllByRole('radio');
  expect(radios.map(radio => radio.textContent)).toEqual(['全部', '图片', '视频', '音频']);
  expect(within(group).queryByRole('radio', { name: '文本' })).toBeNull();
  for (const radio of radios) {
    expect(radio.className).toContain('border-0');
    expect(radio.className).toContain('hover:border-transparent');
  }
});

it('reloads history immediately when HISTORY_CHANGED fires after hiding content', async () => {
  render(<HistoryPanel onReference={vi.fn()} />);
  expect(await screen.findByRole('button', { name: 'a' })).toBeVisible();
  vi.mocked(listHistory).mockResolvedValueOnce({ items: [row('b'), row('c')], next_cursor: null });
  window.dispatchEvent(new Event('atelier:history-changed'));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'a' })).toBeNull());
  expect(screen.getByRole('button', { name: 'b' })).toBeVisible();
});

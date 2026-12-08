import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { KeyView } from '@/api/keys';
import { ModelPickerList } from './ModelPickerList';

const metrics = vi.hoisted(() => ({ prices: {} as Record<string, number | null> }));
vi.mock('@/lib/useModelPickerMetrics', () => ({ useModelPickerMetrics: () => ({ durations: {}, prices: metrics.prices }) }));

function key(alias: string, models: KeyView['models']): KeyView {
  return { alias, provider: 'custom', base_url: 'https://api.example.com', access_key: '', secret_key: null,
    capabilities: [], notes: '', created_at: '', models };
}

it('shows audio unit prices per thousand characters or per song', () => {
  const td: KeyView = { ...key('TD', [
    { id: 'minimax-speech-2.8-turbo', name: 'Speech', modality: 'audio', protocol: 'minimax-t2a' },
    { id: 'yc-song-4.0', name: 'Song', modality: 'audio', protocol: 'yinchao-song' },
  ]), provider: 'tokendance' };
  metrics.prices = { 'TD:minimax-speech-2.8-turbo': 0.16, 'TD:yc-song-4.0': 0.22 };
  render(<ModelPickerList selected="" onSelect={vi.fn()} choices={td.models.map(model => ({ key: td, model }))} />);
  expect(within(screen.getByRole('option', { name: 'Speech' })).getByText('0.16¥/千字')).toBeInTheDocument();
  expect(within(screen.getByRole('option', { name: 'Song' })).getByText('0.22¥/首')).toBeInTheDocument();
  metrics.prices = {};
});

it('shows video prices as per-second rates while preserving free trial labels', () => {
  const td: KeyView = { ...key('TD', [
    { id: 'doubao-seedance-2-5-261028', name: 'Seedance 2.5', modality: 'video' },
    { id: 'doubao-seedance-2-0-260128', name: 'Seedance 2.0', modality: 'video' },
    { id: 'agnes-video-2.5-flash', name: 'Agnes Video 2.5 Flash', modality: 'video', protocol: 'agnes-video' },
  ]), provider: 'tokendance' };
  metrics.prices = {
    'TD:doubao-seedance-2-5-261028': 7.56,
    'TD:doubao-seedance-2-0-260128': 4.97,
    'TD:agnes-video-2.5-flash': 0,
  };
  render(<ModelPickerList selected="" params={{ video: { duration: 5 } }} onSelect={vi.fn()} choices={td.models.map(model => ({ key: td, model }))} />);
  expect(within(screen.getByRole('option', { name: 'Seedance 2.5' })).getByText('1.51¥/s')).toBeInTheDocument();
  expect(within(screen.getByRole('option', { name: 'Seedance 2.0' })).getByText('0.99¥/s')).toBeInTheDocument();
  expect(within(screen.getByRole('option', { name: 'Agnes Video 2.5 Flash' })).getByText('免费')).toBeInTheDocument();
  metrics.prices = {};
});

it('lists every model a guided key preselected', () => {
  const images = ['gpt-image-2', 'gpt-image-2.5', 'gpt-image-2.6', 'nano-banana-2', 'nano-banana-pro',
    'doubao-seedream-5-0-lite-260128', 'doubao-seedream-5-0-pro-260628', 'doubao-seedream-5-5-261028',
    'doubao-seedream-4-5-251128', 'mj_imagine', 'flux-3-image'];
  const videos = ['doubao-seedance-2-0-260128', 'doubao-seedance-2-5-260628', 'sora-2-pro', 'kling-4.0', 'happyhorse-1.1'];
  const tuzi = key('Tuzi', [
    ...images.map(id => ({ id, name: id, modality: 'image' as const })),
    ...videos.map(id => ({ id, name: id, modality: 'video' as const })),
  ]);
  const onSelect = vi.fn();
  render(<ModelPickerList selected="" sections initialKind="image" onSelect={onSelect} choices={tuzi.models.map(model => ({ key: tuzi, model }))} />);
  const options = screen.getAllByRole('option');
  expect(options).toHaveLength(images.length + videos.length);
  expect(new Set(options.map(option => option.textContent)).size).toBe(options.length);
});

it('tells size variants apart and labels sections in Chinese', () => {
  const tuzi = key('Tuzi', [
    { id: 'gemini-3-pro-image-preview', name: 'gemini-3-pro-image-preview', modality: 'image' },
    { id: 'gemini-3-pro-image-preview-2k', name: 'gemini-3-pro-image-preview-2k', modality: 'image' },
    { id: 'sora-2', name: 'sora-2', modality: 'video' },
  ]);
  render(<ModelPickerList selected="" sections initialKind="image" onSelect={vi.fn()} choices={tuzi.models.map(model => ({ key: tuzi, model }))} />);
  expect(screen.getByRole('option', { name: 'Nano Banana Pro' })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: 'Nano Banana Pro · 2K' })).toBeInTheDocument();
  expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['图片', '视频']);
  expect(screen.queryByText('Image')).toBeNull();
});

it('fuzzy-searches across image and video tabs, tolerates typos, and supports keyboard selection', () => {
  const tuzi = key('Tuzi', [
    { id: 'gpt-image-2.6-sunburst', name: 'GPT Image 2.6 Sunburst', modality: 'image' },
    { id: 'nano-banana-pro', name: 'Nano Banana Pro', modality: 'image' },
    { id: 'doubao-seedance-2-5-261028', name: 'Seedance 2.5', modality: 'video' },
  ]);
  const onSelect = vi.fn();
  render(<ModelPickerList selected="" sections initialKind="image" onSelect={onSelect} choices={tuzi.models.map(model => ({ key: tuzi, model }))} />);

  const input = screen.getByRole('textbox', { name: '搜索模型' });
  // 输错成 goy 依然匹配 GPT Image
  fireEvent.change(input, { target: { value: 'goy' } });
  expect(screen.getByRole('option', { name: 'GPT Image 2.6 Sunburst' })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: 'Seedance 2.5' })).toBeNull();

  // 停在图片 Tab 时搜错拼视频模型 sedance，跨全量命中视频分组并支持 Enter 直接选中
  fireEvent.change(input, { target: { value: 'sedance' } });
  expect(screen.getByRole('option', { name: 'Seedance 2.5' })).toBeInTheDocument();
  expect(screen.getByRole('tab', { name: '视频' })).toHaveAttribute('aria-selected', 'true');
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ model: expect.objectContaining({ id: 'doubao-seedance-2-5-261028' }) }));

  // 有搜索词时 Esc 先清空搜索词，不关弹层
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(input).toHaveValue('');
  expect(screen.getAllByRole('option')).toHaveLength(3);
});

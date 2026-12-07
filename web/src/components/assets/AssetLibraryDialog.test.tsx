import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetLibraryDialog } from './AssetLibraryDialog';
import {
  downloadOnlineAssets,
  getOnlineLibraryStatus,
  listOnlineLibraryItems,
  saveOnlineAssets,
  syncOnlineLibrary,
  type OnlineAssetItem,
  type OnlineLibraryStatus,
} from '@/api/onlineLibrary';
import { listLibrary, libraryWrite, type LibraryCatalog } from '@/api/library';

vi.mock('@/api/onlineLibrary', async original => ({
  ...await original<typeof import('@/api/onlineLibrary')>(),
  getOnlineLibraryStatus: vi.fn(),
  syncOnlineLibrary: vi.fn(),
  listOnlineLibraryItems: vi.fn(),
  downloadOnlineAssets: vi.fn(),
  saveOnlineAssets: vi.fn(),
}));

vi.mock('@/api/library', async original => ({
  ...await original<typeof import('@/api/library')>(),
  listLibrary: vi.fn(),
  libraryWrite: vi.fn(),
}));

const sampleCatalog: LibraryCatalog = {
  folders: [
    { id: 'favorites', name: '收藏', system: 'favorites', parent_id: null, item_ids: [] },
    { id: 'fld_pack1', name: '角色参考包', parent_id: null, item_ids: [], updated_at: '2026-12-07T04:00:00+00:00' },
  ],
  subjects: [],
  items: {},
};

const sampleStatus: OnlineLibraryStatus = {
  synced: true,
  synced_at: '2026-12-07T04:00:00+00:00',
  counts: { all: 3, character: 1, costume: 0, pose: 1, voice: 1 },
  downloaded_count: 0,
  downloaded_bytes: 0,
  sources: [
    {
      id: 'ai-pose-gallery-zh',
      name: 'AI Pose Gallery 中文版',
      url: 'https://github.com/anhao/ai-pose-gallery-zh',
      license: '代码 MIT；上游图片仅限非商用参考',
      categories: ['character', 'costume', 'pose'],
      count: 2,
    },
    {
      id: 'open-swara',
      name: 'Open Swara 开源人声库',
      url: 'https://github.com/jaymunshi/open-swara',
      license: 'CC-BY-SA 4.0',
      categories: ['voice'],
      count: 1,
    },
  ],
  facets: {
    character_subcategories: ['正脸参考'],
    character_hair_lengths: ['短发'],
    costume_subcategories: [],
    costume_sources: [],
    pose_subcategories: ['站姿'],
    pose_systems: ['全身单人・性感系'],
    pose_angles: ['正面', '斜侧'],
    voice_languages: [{ code: 'zh', name: 'chinese', label: '中文', count: 1 }],
    voice_genders: ['female'],
    voice_types: ['native'],
  },
};

const sampleCharacter: OnlineAssetItem = {
  id: 'character:f001',
  provider: 'ai-pose-gallery-zh',
  category: 'character',
  media_kind: 'image',
  title: '短发・标准款',
  subtitle: '正脸参考 · 短发',
  subcategory: '正脸参考',
  tags: ['正脸参考', '短发'],
  width: 1122,
  height: 1402,
  bytes: 120000,
  duration_seconds: null,
  sample_rate: null,
  language: null,
  language_code: null,
  language_label: null,
  gender: null,
  voice_type: null,
  pose_group_id: null,
  pose_code: null,
  pose_angle: null,
  pose_system: null,
  hair_length: '短发',
  costume_source: null,
  source_label: 'AI Pose Gallery 中文版',
  source_url: 'https://github.com/anhao/ai-pose-gallery-zh',
  downloaded: false,
  cached_bytes: null,
  thumb_url: '/api/online-library/items/character%3Af001/thumb',
  content_url: '/api/online-library/items/character%3Af001/content',
};

const samplePoseFront: OnlineAssetItem = {
  ...sampleCharacter,
  id: 'pose:p001_front',
  category: 'pose',
  title: 'S形站姿 · 正面',
  subtitle: '全身单人・性感系 · 站姿',
  subcategory: '站姿',
  pose_group_id: '全身单人・性感系::P001',
  pose_code: 'P001',
  pose_angle: '正面',
  pose_system: '全身单人・性感系',
  hair_length: null,
  thumb_url: '/api/online-library/items/pose%3Ap001_front/thumb',
  content_url: '/api/online-library/items/pose%3Ap001_front/content',
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listLibrary).mockResolvedValue(sampleCatalog);
  vi.mocked(getOnlineLibraryStatus).mockResolvedValue(sampleStatus);
  vi.mocked(syncOnlineLibrary).mockResolvedValue({ ...sampleStatus, warnings: [] });
  vi.mocked(listOnlineLibraryItems).mockResolvedValue({
    total: 1,
    offset: 0,
    limit: 48,
    has_more: false,
    grouped: false,
    items: [sampleCharacter],
    groups: [],
  });
});

describe('AssetLibraryDialog', () => {
  it('renders personal asset packs and creates a new pack', async () => {
    vi.mocked(libraryWrite).mockResolvedValue({
      id: 'fld_new',
      name: '古风角色',
      parent_id: null,
      item_ids: [],
    });

    render(
      <AssetLibraryDialog
        open
        initialTab="mine"
        onClose={vi.fn()}
        onReference={vi.fn()}
      />,
    );

    expect(await screen.findByText('角色参考包')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '新建资产库' }));
    const input = await screen.findByRole('textbox', { name: '名称' });
    fireEvent.change(input, { target: { value: '古风角色' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() =>
      expect(libraryWrite).toHaveBeenCalledWith('folders', { name: '古风角色', parent_id: null }),
    );
  });

  it('auto-syncs when online catalog is empty and supports selection, download, and saving', async () => {
    vi.mocked(getOnlineLibraryStatus).mockResolvedValue({
      ...sampleStatus,
      synced: false,
      synced_at: null,
      counts: { all: 0, character: 0, costume: 0, pose: 0, voice: 0 },
    });
    vi.mocked(downloadOnlineAssets).mockResolvedValue({
      downloaded: ['character:f001'],
      already_cached: [],
      failed: [],
      total_bytes: 120000,
    });
    vi.mocked(saveOnlineAssets).mockResolvedValue({
      saved: [
        {
          id: 'itm_1',
          title: '短发・标准款',
          kind: 'image',
          created_at: '2026-12-07T04:00:00+00:00',
          revision: 1,
          file: 'abc.webp',
        },
      ],
      failed: [],
    });

    render(
      <AssetLibraryDialog
        open
        initialTab="online"
        onClose={vi.fn()}
        onReference={vi.fn()}
        onCanvas={vi.fn()}
      />,
    );

    await waitFor(() => expect(syncOnlineLibrary).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('短发・标准款')).toBeVisible();

    fireEvent.click(screen.getByRole('checkbox', { name: '选择 短发・标准款' }));
    expect(await screen.findByText('已勾选 1 项')).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: /下载所选 1/ }));
    await waitFor(() => expect(downloadOnlineAssets).toHaveBeenCalledWith(['character:f001']));

    fireEvent.click(screen.getByRole('button', { name: '收藏到资产库' }));
    const folderBtn = await screen.findByRole('button', { name: '角色参考包' });
    fireEvent.click(folderBtn);
    await waitFor(() => expect(saveOnlineAssets).toHaveBeenCalledWith(['character:f001'], 'fld_pack1'));
  });

  it('switches to pose grouped view and requests grouped pose data', async () => {
    vi.mocked(listOnlineLibraryItems).mockImplementation(async query => {
      if (query.category === 'pose' && query.group_poses) {
        return {
          total: 1,
          offset: 0,
          limit: 48,
          has_more: false,
          grouped: true,
          items: [],
          groups: [
            {
              group_id: '全身单人・性感系::P001',
              title: 'S形站姿',
              subcategory: '站姿',
              pose_system: '全身单人・性感系',
              pose_code: 'P001',
              cover_item: samplePoseFront,
              variants: [samplePoseFront],
            },
          ],
        };
      }
      return {
        total: 1,
        offset: 0,
        limit: 48,
        has_more: false,
        grouped: false,
        items: [sampleCharacter],
        groups: [],
      };
    });

    render(
      <AssetLibraryDialog
        open
        initialTab="online"
        onClose={vi.fn()}
        onReference={vi.fn()}
      />,
    );

    expect(await screen.findByText('短发・标准款')).toBeVisible();
    fireEvent.click(screen.getByRole('radio', { name: '姿势' }));
    fireEvent.click(await screen.findByRole('radio', { name: '按姿势分组' }));

    await waitFor(() =>
      expect(listOnlineLibraryItems).toHaveBeenCalledWith(
        expect.objectContaining({ category: 'pose', group_poses: true }),
      ),
    );
    expect(await screen.findByText('S形站姿')).toBeVisible();
  });
});

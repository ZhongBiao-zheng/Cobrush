import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LibraryPanel } from './LibraryPanel';
import { listLibrary, libraryWrite, type LibraryCatalog } from '@/api/library';

vi.mock('@/api/library', async original => ({
  ...await original<typeof import('@/api/library')>(), listLibrary: vi.fn(), libraryWrite: vi.fn(),
}));
const catalog: LibraryCatalog = { folders: [
  { id: 'favorites', name: '收藏', system: 'favorites', parent_id: null, item_ids: [] },
  { id: 'fld_1', name: '包装终稿', parent_id: null, item_ids: ['itm_img', 'itm_txt', 'itm_aud'] },
], subjects: [], items: {
  itm_img: {
    id: 'itm_img', title: '森林猫头鹰.png', kind: 'image', created_at: '2026-12-08T10:00:00',
    revision: 1, width: 800, height: 1000, file: 'owl.png',
  },
  itm_txt: {
    id: 'itm_txt', title: '3D角色提示词', kind: 'text', created_at: '2026-12-08T10:01:00',
    revision: 1, file: 'prompt.txt', text_preview: '保持角色构图不变，改成 3D 写实风格',
  },
  itm_aud: {
    id: 'itm_aud', title: '森林环境音.mp3', kind: 'audio', created_at: '2026-12-08T10:02:00',
    revision: 1, file: 'forest.mp3',
  },
} };
describe('素材库', () => {
  it('父子文件夹切换时保留上传入口，退出动画结束后仍能选文件', async () => {
    vi.mocked(listLibrary).mockResolvedValue({
      ...catalog,
      folders: [...catalog.folders, { id: 'fld_2', name: '分镜原图', parent_id: 'fld_1', item_ids: [] }],
    });
    const onTarget = vi.fn();
    const { container, rerender } = render(<LibraryPanel target="fld_1" onTarget={onTarget} onReference={vi.fn()} />);
    await screen.findByRole('button', { name: '分镜原图' });
    const picker = container.querySelector<HTMLInputElement>('input[type=file][multiple]')!;
    const select = vi.spyOn(picker, 'click');
    rerender(<LibraryPanel target="fld_2" onTarget={onTarget} onReference={vi.fn()} />);
    await waitFor(() => expect(screen.queryByRole('button', { name: '分镜原图' })).toBeNull());
    fireEvent.keyDown(screen.getByRole('button', { name: '添加素材' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '本地上传' }));
    expect(select).toHaveBeenCalledOnce();
  });

  it.each([
    [null, '包装终稿', '文件夹名称'],
    ['fld_1', '3D角色提示词', '素材名称'],
    ['fld_1', '森林猫头鹰.png', '素材名称'],
    ['fld_1', '森林环境音.mp3', '素材名称'],
  ] as const)('菜单退出后选中原名称，支持直接输入或按 Escape 取消（%s / %s）', async (target, name, field) => {
    vi.mocked(listLibrary).mockResolvedValue(catalog);
    render(<LibraryPanel target={target} onTarget={vi.fn()} onReference={vi.fn()} />);
    fireEvent.contextMenu(await screen.findByRole('button', { name }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '重命名' }));
    const input = await screen.findByRole<HTMLInputElement>('textbox', { name: field });
    await waitFor(() => expect(input).toHaveFocus());
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, name.length]);
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('textbox', { name: field })).toBeNull());
  });

  it('opens a folder and uses the same actions from its context menu', async () => {
    vi.mocked(listLibrary).mockResolvedValue(catalog);
    const open = vi.fn();
    render(<LibraryPanel target={null} onTarget={open} onReference={vi.fn()} />);
    const folder = await screen.findByRole('button', { name: '包装终稿' });
    fireEvent.click(folder);
    expect(open).toHaveBeenCalledWith('fld_1');
    fireEvent.contextMenu(folder);
    const copy = await screen.findByRole('menuitem', { name: '创建副本' });
    vi.mocked(libraryWrite).mockResolvedValue({ id: 'fld_2' });
    fireEvent.click(copy);
    await waitFor(() => expect(libraryWrite).toHaveBeenCalledWith('fld_1/copy', {}));
  });

  it('groups folder items by subtype in 文本→图片→视频→音频 order with dedicated layouts and empty-kind feedback', async () => {
    vi.mocked(listLibrary).mockResolvedValue(catalog);
    render(<LibraryPanel target="fld_1" onTarget={vi.fn()} onReference={vi.fn()} />);

    // 顶部筛选栏固定显示 5 项且顺序为 全部 / 文本 / 图片 / 视频 / 音频
    const filterGroup = await screen.findByRole('radiogroup', { name: '素材类型筛选' });
    const radios = within(filterGroup).getAllByRole('radio');
    expect(radios.map(r => r.textContent)).toEqual(['全部', '文本', '图片', '视频', '音频']);

    // 「全部」下仅渲染实际存在的类型分区，且严格按 文本 → 图片 → 音频 顺序排列（跳过空分区「视频」）
    const region = screen.getByRole('region', { name: '素材' });
    const sections = Array.from(region.querySelectorAll('section'));
    expect(sections.map(s => s.getAttribute('aria-label'))).toEqual(['文本', '图片', '音频']);

    // 各子类型使用对应专属布局容器
    expect(sections[0].querySelector('[data-subtype-layout="text-cards"]')).not.toBeNull();
    expect(sections[1].querySelector('[data-subtype-layout="image-masonry"]')).not.toBeNull();
    expect(sections[2].querySelector('[data-subtype-layout="audio-rows"]')).not.toBeNull();
    expect(within(sections[2]).getByRole('button', { name: '播放 森林环境音.mp3' })).toBeInTheDocument();

    // 点击「文本」分区的「查看全部」直接切换到单类视图
    fireEvent.click(within(sections[0]).getByRole('button', { name: '查看全部' }));
    expect(within(filterGroup).getByRole('radio', { name: '文本' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('保持角色构图不变，改成 3D 写实风格')).toBeVisible();
    expect(screen.queryByRole('button', { name: '播放 森林环境音.mp3' })).toBeNull();

    // 切到该文件夹没有的「视频」类型，显示对应空态提示
    fireEvent.click(within(filterGroup).getByRole('radio', { name: '视频' }));
    expect(screen.getByText('当前文件夹还没有视频素材')).toBeVisible();
  });

  it('uses 16:9 video grid when folder contains videos and selects only visible items on Cmd+A', async () => {
    const videoCatalog: LibraryCatalog = {
      ...catalog,
      folders: [{ id: 'fld_1', name: '包装终稿', parent_id: null, item_ids: ['itm_vid', 'itm_txt'] }],
      items: {
        ...catalog.items,
        itm_vid: {
          id: 'itm_vid', title: '开场镜头.mp4', kind: 'video', created_at: '2026-12-08T10:03:00',
          revision: 1, width: 1920, height: 1080, file: 'intro.mp4',
        },
      },
    };
    vi.mocked(listLibrary).mockResolvedValue(videoCatalog);
    render(<LibraryPanel target="fld_1" onTarget={vi.fn()} onReference={vi.fn()} />);

    const filterGroup = await screen.findByRole('radiogroup', { name: '素材类型筛选' });
    fireEvent.click(within(filterGroup).getByRole('radio', { name: '视频' }));
    const region = screen.getByRole('region', { name: '素材' });
    expect(region.querySelector('[data-subtype-layout="video-grid"]')).not.toBeNull();

    // Cmd+A 只选中当前「视频」分类可见的 1 项，不误选隐藏的文本项
    region.focus();
    fireEvent.keyDown(region, { key: 'a', metaKey: true });
    await waitFor(() => expect(screen.getByRole('toolbar')).toHaveTextContent('已选 1 项'));
  });

  it('keeps subject creation and folder creation inline inside the panel without external dialogs, with compact balanced cards', async () => {
    vi.mocked(listLibrary).mockResolvedValue(catalog);
    const { container } = render(<LibraryPanel target={null} onTarget={vi.fn()} onReference={vi.fn()} />);

    const favorites = await screen.findByRole('button', { name: '收藏' });
    // 顶部三项系统入口并排在单行 3 列网格内
    expect(favorites.parentElement?.className).toContain('grid-cols-3');
    // 文件夹卡片使用 16:10 横向紧凑比例，不再是 1:1 大方块
    const folderBtn = screen.getByRole('button', { name: '包装终稿' });
    expect(folderBtn.parentElement?.className).toContain('aspect-[16/10]');

    // 内联新建文件夹不弹外置 Dialog
    fireEvent.click(screen.getByRole('button', { name: '新建' }));
    expect(await screen.findByRole('textbox', { name: '文件夹名称' })).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    // 切到主体页后新建主体也在面板内部展开，不弹外部抽屉或弹窗
    const subjectView = render(<LibraryPanel target="__subjects__" onTarget={vi.fn()} onReference={vi.fn()} />);
    fireEvent.click((await subjectView.findAllByRole('button', { name: '新建主体' }))[0]);
    expect(await subjectView.findByRole('region', { name: '新建主体' })).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(container).toBeTruthy();
  });
});
